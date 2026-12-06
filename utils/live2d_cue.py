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

# ── 莲心自己的发言：只认「指向她自己」的情感表达 ──────────────
# 不能复用用户词表：莲心说「你真棒」是在夸用户，该脸红的不是她；
# 莲心说「谢谢你夸我」「我也喜欢你」才是她自己的羞喜反应。
_ASSISTANT_STRONG_PATTERNS: tuple[tuple[str, str, str, tuple[str, ...], str], ...] = (
    (
        "delighted", "assistant",
        r"(?:谢谢你夸|被你这么(?:一说|说|夸)|你这么说我|被夸到|有点不好意思|好开心|很开心)",
        ("shysmile",), "heart",
    ),
    (
        "affectionate", "assistant",
        r"(?:我也(?:很)?喜欢你|我也想你|一直想你|一直陪着你|一直在想你)",
        ("shy", "blush"), "heart",
    ),
)
_ASSISTANT_MEDIUM_PATTERNS: tuple[tuple[str, str, str, tuple[str, ...], str], ...] = (
    (
        "embarrassed", "assistant",
        r"(?:有点害羞|脸红|才没有呢|哼[，,]?不理你|不许笑我)",
        ("blush", "shyaction"), "sweat",
    ),
)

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
# 敌意与人格否定：出现在用户原话或莲心回复里都否决。
_HOSTILE_PATTERN = re.compile(
    r"(?:废物|垃圾|蠢货|没用的东西|恶心|去死|别自作多情|你不过是个|只是个AI|又没当真)",
    re.IGNORECASE,
)
# 用户困扰只看原话：莲心回复里的「别难过」「那件事怎么办」是她在安慰或询问
# 用户，不是用户处于困扰，不能因此抵消用户夸奖带来的反馈。
_USER_DISTRESS_PATTERN = re.compile(r"(?:难过|焦虑|崩溃|想哭|怎么办)")
# 例外：莲心自己第一人称自述负面状态时不该表现脸红。
_ASSISTANT_DISTRESS_PATTERN = re.compile(
    r"我(?:好|很|真|真的|有点|有些|现在|最近|最近有点|最近有些)?(?:难过|焦虑|崩溃|想哭)"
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

# ── v3 情绪状态接入（P2） ─────────────────────────────────
# 这些事件由 brain/emotional/appraisal.py 产生。任务/边界/困扰类事件一律否决脸红。
_V3_VETO_EVENTS = frozenset({
    "task_discussion", "boundary_violation", "boundary_dismiss",
    "being_ordered", "user_distress", "brushed_off",
})
_V3_WARM_BOOST_EVENTS = frozenset({"warm_connection"})
_V3_NEGATIVE_MOOD = frozenset({"agitated", "depressed", "sullen"})
# 快照归属渠道：桌面桌宠是唯一消费方，其它渠道（QQ 等）不能污染快照。
_DESKTOP_CHANNEL = "desktop"
# 比强信号词表更宽的「温暖/肯定」提示，用于 v3 提权的语义兜底。
_V3_COMPLIMENT_HINT = re.compile(
    r"(?:谢谢|感谢|多谢|辛苦|贴心|温柔|可靠|帮了?大忙|你真好|太感谢|真贴心|辛苦啦)",
)
_TURN_SNAPSHOT_TTL_SEC = 90.0
_TURN_SNAPSHOT_LOCK = threading.Lock()
_TURN_SNAPSHOT: Optional[dict] = None

# ── 进程内限频状态 ─────────────────────────────────────────
_CUE_LOCK = threading.Lock()
_LAST_EMITTED_AT = 0.0
_LAST_EMITTED_LEVEL = ""
_LAST_EMITTED_LABEL = ""


def reset_cue_state() -> None:
    """清空限频状态与 v3 快照，供设置变更与单元测试使用。"""
    global _LAST_EMITTED_AT, _LAST_EMITTED_LEVEL, _LAST_EMITTED_LABEL, _TURN_SNAPSHOT
    with _CUE_LOCK:
        _LAST_EMITTED_AT = 0.0
        _LAST_EMITTED_LEVEL = ""
        _LAST_EMITTED_LABEL = ""
    with _TURN_SNAPSHOT_LOCK:
        _TURN_SNAPSHOT = None


def note_turn_affect(
    user_text: str, affect: Optional[dict], mood_cluster: str = "",
    source_channel: str = _DESKTOP_CHANNEL,
) -> None:
    """记录本轮 v3 情绪评估结果，供紧随其后的 cue 请求一次性消费。

    只在进程内流转，不落库、不写对话原文；只保留 event_type / confidence /
    mood_cluster 等判定所需字段。快照是全局单例，只有桌面桌宠消费，因此
    其它渠道（QQ 等）的评估不写入，避免跨渠道串扰。
    """
    global _TURN_SNAPSHOT
    if str(source_channel or "") != _DESKTOP_CHANNEL:
        return
    source = dict(affect or {})
    snapshot = {
        "user_text": str(user_text or "")[:500],
        "event_type": str(source.get("event_type") or ""),
        "confidence": float(source.get("confidence") or 0.0),
        "mood_cluster": str(mood_cluster or ""),
        "source_channel": _DESKTOP_CHANNEL,
        "created_at": time.monotonic(),
    }
    with _TURN_SNAPSHOT_LOCK:
        _TURN_SNAPSHOT = snapshot


def take_turn_affect(user_text: str) -> Optional[dict]:
    """一次性消费本轮 v3 快照；文本不匹配或超时则返回 None（安全降级为 P0 规则）。

    不匹配时不消费快照，避免一次误调用破坏真实轮次的 v3 状态。
    """
    global _TURN_SNAPSHOT
    incoming = str(user_text or "").strip()
    # 没有用户原话时不能用 v3 快照：无法确认对应的评估轮次。
    if not incoming:
        return None
    with _TURN_SNAPSHOT_LOCK:
        snapshot = _TURN_SNAPSHOT
        if not snapshot:
            return None
        recorded = str(snapshot.get("user_text") or "").strip()
        if not recorded or (incoming not in recorded and recorded not in incoming):
            return None
        if time.monotonic() - float(snapshot.get("created_at", 0)) > _TURN_SNAPSHOT_TTL_SEC:
            _TURN_SNAPSHOT = None
            return None
        _TURN_SNAPSHOT = None
    return {
        "event_type": snapshot.get("event_type", ""),
        "confidence": snapshot.get("confidence", 0.0),
        "mood_cluster": snapshot.get("mood_cluster", ""),
    }


def _vetoed(user_text: str, reply_text: str, affect: Optional[dict] = None) -> bool:
    # 敌意词扫双方；困扰词只扫用户原话，避免莲心的安慰措辞误伤用户夸奖。
    if _HOSTILE_PATTERN.search(user_text) or _HOSTILE_PATTERN.search(reply_text):
        return True
    if _USER_DISTRESS_PATTERN.search(user_text):
        return True
    if _ASSISTANT_DISTRESS_PATTERN.search(reply_text):
        return True
    # 技术讨论没有正向情感信号时不参与脸红/害羞反馈。
    if _TECH_PATTERN.search(user_text) and not _STRONG_HINT.search(user_text):
        return True
    # v3 硬否决：任务讨论、边界侵犯、被命令、用户困扰等都不应触发脸红。
    meta = affect or {}
    if str(meta.get("event_type") or "") in _V3_VETO_EVENTS:
        return True
    # v3 负向心境下，除非有直接夸奖/亲密表达，否则不触发正向脸红。
    mood = str(meta.get("mood_cluster") or "")
    if mood in _V3_NEGATIVE_MOOD and not _STRONG_HINT.search(user_text):
        return True
    return False


def _v3_boosted(user_text: str, affect: Optional[dict]) -> bool:
    """warm_connection + 肯定/感谢语境 + 足够置信度 → 中信号提权为强信号。"""
    meta = affect or {}
    if str(meta.get("event_type") or "") not in _V3_WARM_BOOST_EVENTS:
        return False
    if float(meta.get("confidence") or 0.0) < 0.7:
        return False
    return bool(_V3_COMPLIMENT_HINT.search(user_text)) or bool(_STRONG_HINT.search(user_text))


def _pick_signal(user_text: str, reply_text: str, affect: Optional[dict] = None):
    """返回 (label, source, reactions, bubble, level) 或 None。"""
    for label, source, pattern, reactions, bubble in _STRONG_PATTERNS:
        if re.search(pattern, user_text):
            return label, source, list(reactions), bubble, "strong"
    if _TAG_PATTERN.search(reply_text):
        return "delighted", "tag", ["shysmile"], "sparkle", "strong"

    # 莲心自己的发言：只认指向她自身的情感表达，避免把「你真棒」误判成她脸红。
    for label, source, pattern, reactions, bubble in _ASSISTANT_STRONG_PATTERNS:
        if re.search(pattern, reply_text):
            return label, source, list(reactions), bubble, "strong"
    assistant_mediums = [
        (label, source, reactions, bubble)
        for label, source, pattern, reactions, bubble in _ASSISTANT_MEDIUM_PATTERNS
        if re.search(pattern, reply_text)
    ]
    if assistant_mediums and random.random() < MEDIUM_HIT_RATE:
        label, source, reactions, bubble = assistant_mediums[0]
        return label, source, list(reactions), bubble, "medium"

    boosted = _v3_boosted(user_text, affect)
    mediums = [
        (label, source, reactions, bubble)
        for label, source, pattern, reactions, bubble in _MEDIUM_PATTERNS
        if re.search(pattern, user_text)
    ]
    if mediums:
        if boosted or random.random() < MEDIUM_HIT_RATE:
            label, source, reactions, bubble = mediums[0]
            return label, source, list(reactions), bubble, "strong" if boosted else "medium"
    # v3 提权且规则词表未命中时，用「温暖肯定」语义兜底生成一次轻度脸红。
    if boosted:
        return "delighted", "v3", ["blush"], "heart", "strong"
    return None


def _allowed(reactions: list[str], bubble: str) -> bool:
    return all(item in REACTION_WHITELIST for item in reactions) and (
        not bubble or bubble in BUBBLE_WHITELIST
    )


def build_live2d_cue(
    user_text: str, reply_text: str, affect: Optional[dict] = None
) -> Optional[dict]:
    """根据一轮对话的用户消息与回复生成 cue；不满足条件时返回 None。

    ``affect`` 为本轮 v3 情绪快照（来自 note/take_turn_affect）。不传时行为
    与 P0 规则版完全一致，保证 v3 关闭或快照缺失时安全降级。
    """
    user = str(user_text or "")
    reply = str(reply_text or "")
    if not user.strip() and not reply.strip():
        return None
    if _vetoed(user, reply, affect):
        return None

    signal = _pick_signal(user, reply, affect)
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
