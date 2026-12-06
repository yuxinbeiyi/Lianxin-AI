"""对话话题 → Live2D 表情反馈（cue）规则层。

只生成结构化 cue，不直接操作播放器。后端保证：
- 白名单内的 reaction / bubble 名称；
- 否决词优先于一切正向信号；
- 强/中信号分档限频；
- 同一标签连续两轮不重复。

cue 只在进程内流转，不持久化对话原文，也不写入数据库。
"""

from __future__ import annotations

import random
import re
import threading
import time
from typing import Optional

# ── 强信号：直接夸奖 / 亲密表达 ─────────────────────────────
_STRONG_PATTERNS: tuple[tuple[str, str, str, tuple[str, ...], str], ...] = (
    # (label, source, 正则, reactions, bubble)
    (
        "delighted", "user",
        r"(?:真棒|厉害|聪明|靠谱|做得好|太好了|了不起|佩服)",
        ("shysmile",), "heart",
    ),
    (
        "affectionate", "user",
        r"(?:喜欢你|爱你|想你|好可爱|太萌了)",
        ("shy", "blush"), "heart",
    ),
)

# 模型情绪标签从回复文本里读取；agent.py 已把标签从正文剥离后重新拼回末尾。
_TAG_PATTERN = re.compile(r"【表情[:：]\s*夸奖害羞\s*】")

# ── 中信号：调侃 / 被记得 / 感谢 / 个人分享 / 问候 ────────────
_MEDIUM_PATTERNS: tuple[tuple[str, str, str, tuple[str, ...], str], ...] = (
    (
        "embarrassed", "user",
        r"(?:哈哈|hhh|嘿嘿|开玩笑|逗你的|笨蛋|坏蛋|哼)",
        ("blush", "shyaction"), "sweat",
    ),
    (
        "affectionate", "user",
        r"(?:还记得|上次你说|你记得|以前我们)",
        ("shy", "blush"), "heart",
    ),
    (
        "delighted", "user",
        r"(?:谢谢|感谢|多谢|辛苦了)",
        ("giggle", "blush"), "sparkle",
    ),
    (
        "affectionate", "user",
        r"(?:其实我|最近我|我有点|跟你说件事)",
        ("blush", "nod"), "heart",
    ),
    (
        "delighted", "user",
        r"(?:早安|晚安|早上好|晚上好)",
        ("blush",), "heart",
    ),
)

# ── 否决信号 ──────────────────────────────────────────────
_VETO_PATTERN = re.compile(
    r"(?:废物|垃圾|蠢货|没用的东西|恶心|去死|别自作多情|你不过是个|只是个AI|又没当真"
    r"|难过|焦虑|崩溃|想哭|怎么办)",
    re.IGNORECASE,
)
_TECH_PATTERN = re.compile(
    r"(?:API|代码|报错|配置|部署|数据库|函数|参数|服务器|模型|训练|推理)",
    re.IGNORECASE,
)
_STRONG_HINT = re.compile(
    r"(?:真棒|厉害|聪明|靠谱|做得好|太好了|了不起|佩服|喜欢你|爱你|想你|好可爱|太萌了)",
)

REACTION_WHITELIST = frozenset({
    "blush", "halfblush", "shysmile", "shyaction", "shy", "giggle", "nod", "tilt",
})
BUBBLE_WHITELIST = frozenset({
    "dots", "heart", "alert", "question", "rage", "sweat", "zzz", "sparkle", "scribble",
})

CUE_COOLDOWN_SEC = {"strong": 8.0, "medium": 15.0}
MEDIUM_HIT_RATE = 0.35

# ── 进程内限频状态 ─────────────────────────────────────────
_CUE_LOCK = threading.Lock()
_LAST_EMITTED_AT = 0.0
_LAST_EMITTED_LEVEL = ""
_LAST_EMITTED_LABEL = ""


def reset_cue_state() -> None:
    """清空限频状态，供设置变更与单元测试使用。"""
    global _LAST_EMITTED_AT, _LAST_EMITTED_LEVEL, _LAST_EMITTED_LABEL
    with _CUE_LOCK:
        _LAST_EMITTED_AT = 0.0
        _LAST_EMITTED_LEVEL = ""
        _LAST_EMITTED_LABEL = ""


def _vetoed(user_text: str, reply_text: str) -> bool:
    combined = f"{user_text}\n{reply_text}"
    if _VETO_PATTERN.search(combined):
        return True
    # 技术讨论没有正向情感信号时不参与脸红/害羞反馈。
    if _TECH_PATTERN.search(user_text) and not _STRONG_HINT.search(user_text):
        return True
    return False


def _pick_signal(user_text: str, reply_text: str):
    """返回 (label, source, reactions, bubble, level) 或 None。"""
    for label, source, pattern, reactions, bubble in _STRONG_PATTERNS:
        if re.search(pattern, user_text):
            return label, source, list(reactions), bubble, "strong"
    if _TAG_PATTERN.search(reply_text):
        return "delighted", "tag", ["shysmile"], "sparkle", "strong"

    mediums = [
        (label, source, reactions, bubble)
        for label, source, pattern, reactions, bubble in _MEDIUM_PATTERNS
        if re.search(pattern, user_text)
    ]
    if mediums and random.random() < MEDIUM_HIT_RATE:
        label, source, reactions, bubble = mediums[0]
        return label, source, list(reactions), bubble, "medium"
    return None


def _allowed(reactions: list[str], bubble: str) -> bool:
    return all(item in REACTION_WHITELIST for item in reactions) and (
        not bubble or bubble in BUBBLE_WHITELIST
    )


def build_live2d_cue(user_text: str, reply_text: str) -> Optional[dict]:
    """根据一轮对话的用户消息与回复生成 cue；不满足条件时返回 None。"""
    user = str(user_text or "")
    reply = str(reply_text or "")
    if not user.strip() and not reply.strip():
        return None
    if _vetoed(user, reply):
        return None

    signal = _pick_signal(user, reply)
    if not signal:
        return None
    label, source, reactions, bubble, level = signal
    if not _allowed(reactions, bubble):
        return None

    now = time.monotonic()
    with _CUE_LOCK:
        global _LAST_EMITTED_AT, _LAST_EMITTED_LEVEL, _LAST_EMITTED_LABEL
        cooldown = CUE_COOLDOWN_SEC.get(level, 8.0)
        if _LAST_EMITTED_AT and now - _LAST_EMITTED_AT < cooldown:
            return None
        if label == _LAST_EMITTED_LABEL:
            return None
        _LAST_EMITTED_AT = now
        _LAST_EMITTED_LEVEL = level
        _LAST_EMITTED_LABEL = label

    return {
        "id": f"{int(now * 1000)}-{label}",
        "label": label,
        "level": level,
        "source": source,
        "phase": "on_reply",
        "reactions": reactions,
        "bubble": bubble,
        "suppressEmotion": True,
    }
