import os
import random
import shutil
import time
from pathlib import Path
from typing import Optional

EMOTION_BASE_PATH = Path(__file__).resolve().parent.parent / "表情包"
# 情绪标签与文件夹名的映射（文件夹名必须与标签完全一致）
EMOTION_FOLDER_MAP = {
    # 直接对应
    "开心": "开心高兴",
    "伤心": "伤心",
    "好奇吃惊": "好奇吃惊",
    "生气不满": "生气不满",
    "默认": "默认",

    # 需要合并映射
    "夸奖害羞": "得意夸奖",      # 夸奖害羞 → 得意夸奖文件夹
    "得意": "得意夸奖",          # 得意 → 得意夸奖文件夹

    # 新增标签映射
    "抱歉": "抱歉",              # 如果你希望 LLM 能输出「抱歉」
    "开玩笑": "开玩笑",          # 如果你希望 LLM 能输出「开玩笑」
    "思考认真": "思考认真",      # 如果你希望 LLM 能输出「思考认真」
    "调用工具": "调用工具",      # 如果你希望 LLM 能输出「调用工具」

    # 负面情绪映射（无独立文件夹时回退到同类文件夹）
    "无聊": "默认",              # 暂无专用表情包，用默认替代
    "疲惫": "默认",
    "懒惰": "默认",
    "发脾气": "生气不满",        # 发脾气 → 生气不满文件夹
}

def _scan_emotion_folder(emotion: str) -> list:
    """扫描指定情绪对应的文件夹，返回所有图片路径"""
    folder_name = EMOTION_FOLDER_MAP.get(emotion)
    if not folder_name:
        return []
    folder_path = EMOTION_BASE_PATH / folder_name
    if not folder_path.exists():
        return []
    # 支持 jpg, jpeg, png, gif
    extensions = [".jpg", ".jpeg", ".png", ".gif"]
    files = []
    for ext in extensions:
        files.extend(folder_path.glob(f"*{ext}"))
        files.extend(folder_path.glob(f"*{ext.upper()}"))
    # 返回相对路径或绝对路径字符串，方便后续读取
    return [str(f.absolute()) for f in files]

def get_random_emotion_image(emotion: str) -> Optional[str]:
    """根据情绪标签实时扫描文件夹，随机返回一张图片路径，没有则返回 None"""
    image_list = _scan_emotion_folder(emotion)
    if not image_list:
        # 尝试使用"默认"表情包
        image_list = _scan_emotion_folder("默认")
    return random.choice(image_list) if image_list else None

def parse_emotion_tag(text: str) -> tuple:
    """
    从文本中解析情绪标签，返回 (cleaned_text, emotion)
    例如: "你好呀【表情：开心】" -> ("你好呀", "开心")
    兼容: "你好呀**表情：开心**" -> ("你好呀", "开心")
    如果没有标签，返回 (text, None)
    """
    import re
    # 兼容【表情：XXX】、**表情：XXX**、[表情：XXX] 等格式
    pattern = r"(?:[【［\[]|\*\*)表情[：:]\s*([^】\]］\]\*]+)(?:[】\]］\]]|\*\*)?"
    match = re.search(pattern, text)
    if match:
        emotion = match.group(1).strip()
        cleaned = text.replace(match.group(0), "").strip()
        cleaned = re.sub(r'\n\s*\n', '\n', cleaned).strip()
        return cleaned, emotion
    # 二次兜底：移除所有残留的表情标签格式
    cleaned = re.sub(r"(?:[【［\[]|\*\*)表情[：:]\s*[^】\]］\]\*]*(?:[】\]］\]]|\*\*)?", "", text).strip()
    cleaned = re.sub(r'\n\s*\n', '\n', cleaned).strip()
    return cleaned, None


def infer_emotion_from_text(text: str) -> Optional[str]:
    """当 LLM 未输出【表情：XXX】标签时，根据回复文本内容推断情绪。
    返回情绪标签字符串，或 None 表示无法判断。
    优先级：越具体的情绪越靠前，避免被泛化关键词误匹配。
    """
    if not text:
        return None

    # ── 道歉（最具体，优先匹配） ──
    sorry_kw = ["抱歉", "对不起", "我的错", "我错了", "说错了", "搞错了", "疏忽了"]
    if any(kw in text for kw in sorry_kw):
        return "抱歉"

    # ── 工具调用（只有明确的动作报告才匹配，不匹配闲聊中提到的"工具"） ──
    tool_kw = ["成功调用", "已打开", "正在打开", "已获取", "已查询到", "搜索结果",
               "已读取", "已发送", "已为您", "已停止"]
    if any(kw in text for kw in tool_kw):
        return "调用工具"

    # ── 夸奖/害羞/感谢 ──
    praise_kw = ["谢谢", "感谢", "夸奖", "过奖", "害羞", "被夸", "被认可", "太客气了"]
    if any(kw in text for kw in praise_kw):
        return "夸奖害羞"

    # ── 得意/自信 ──
    proud_kw = ["小意思", "交给我", "拿手", "基本功", "放心吧", "包在我身上",
                "轻而易举", "不在话下"]
    if any(kw in text for kw in proud_kw):
        return "得意"

    # ── 思考/分析 ──
    think_kw = ["让我想想", "让我看看", "我看看", "我查查", "我确认", "想了一下",
                "分析", "确认一下"]
    if any(kw in text for kw in think_kw):
        return "思考认真"

    # ── 好奇/吃惊 ──
    curious_kw = ["好奇", "惊讶", "吃惊", "真的吗", "不会吧", "居然", "竟然",
                  "没想到", "好神奇"]
    if any(kw in text for kw in curious_kw):
        return "好奇吃惊"

    # ── 开玩笑 ──
    joke_kw = ["开玩笑", "逗你", "搞笑", "笑话", "调侃"]
    if any(kw in text for kw in joke_kw):
        return "开玩笑"

    # ── 伤心/难过 ──
    sad_kw = ["难过", "伤心", "悲伤", "失落", "不开心", "难受", "心痛", "遗憾"]
    if any(kw in text for kw in sad_kw):
        return "伤心"

    # ── 生气/不满 ──
    angry_kw = ["生气", "不满", "烦", "郁闷", "可恶", "讨厌", "气死", "受不了"]
    if any(kw in text for kw in angry_kw):
        return "生气不满"

    # ── 无聊/厌倦 ──
    bored_kw = ["无聊", "没意思", "乏味", "好闲", "闷死了", "无趣"]
    if any(kw in text for kw in bored_kw):
        return "无聊"

    # ── 疲惫/状态差 ──
    tired_kw = ["累了", "好累", "疲惫", "困了", "没精神", "不想动", "状态不好", "没劲"]
    if any(kw in text for kw in tired_kw):
        return "疲惫"

    # ── 懒惰/不想干 ──
    lazy_kw = ["懒得", "懒", "不想干", "不想做", "好懒", "摆烂"]
    if any(kw in text for kw in lazy_kw):
        return "懒惰"

    # ── 发脾气（比"生气"程度更重） ──
    tantrum_kw = ["烦死了", "别烦我", "滚", "够了", "忍不了", "火大", "别惹我"]
    if any(kw in text for kw in tantrum_kw):
        return "发脾气"

    # ── 开心/高兴（放在靠后避免被中性词"好"误配） ──
    happy_kw = ["开心", "高兴", "哈哈", "嘻嘻", "好呀", "太好", "真棒",
                "真不错", "真好", "喜欢", "幸福", "快乐"]
    if any(kw in text for kw in happy_kw):
        return "开心"

    # ── 以上都不匹配 → 默认 ──
    return "默认"


def _fit_emotion_frame(frame, size: int):
    """裁掉透明留白，再等比缩放至最大边不超过 size（小图会放大到上限）。"""
    from PIL import Image, ImageOps

    bbox = frame.getchannel("A").getbbox()
    if bbox:
        frame = frame.crop(bbox)
    return ImageOps.contain(frame, (int(size), int(size)), Image.Resampling.LANCZOS)


def compress_emotion_image(image_path: str, size: int = 100) -> Optional[str]:
    """把表情包压缩为最大边 100px 的紧致 PNG，存入前端可加载的托管目录。

    先裁掉素材自带的透明留白，再等比缩放（小图适度放大到上限），输出尺寸
    就是表情可见内容尺寸，前端气泡可自动贴合，不再出现大框套小图。
    GIF 取首帧转为静态 PNG；原始素材不会被修改或删除，副本数量受限。
    """
    try:
        from PIL import Image

        src = Path(str(image_path or ""))
        if not src.is_file():
            return None
        root = Path.home() / ".lianxin" / "images"
        root.mkdir(parents=True, exist_ok=True)
        dst = root / f"emote_{time.time_ns()}.png"
        with Image.open(src) as raw:
            frame = _fit_emotion_frame(raw.convert("RGBA"), size)
            frame.save(dst, "PNG", optimize=True)
        files = sorted(
            root.glob("emote_*.png"),
            key=lambda path: path.stat().st_mtime,
            reverse=True,
        )
        for old in files[30:]:
            try:
                old.unlink()
            except OSError:
                pass
        return str(dst)
    except Exception:
        return None


def normalize_emotion_thumbnail(image_path: str, size: int = 100) -> bool:
    """把旧版带透明画布的 emote_*.png 就地改为紧致尺寸，供历史消息复用。

    仅在检测到透明留白时重写文件，采用临时文件 + 原子替换，避免与并发读取冲突。
    """
    try:
        from PIL import Image

        target = Path(str(image_path or ""))
        if not target.is_file():
            return False
        with Image.open(target) as raw:
            frame = raw.convert("RGBA")
            bbox = frame.getchannel("A").getbbox()
            if not bbox or bbox == (0, 0, frame.width, frame.height):
                return False
            tight = _fit_emotion_frame(frame, size)
            tmp = target.with_name(f"{target.stem}_norm.png")
            tight.save(tmp, "PNG", optimize=True)
        os.replace(tmp, target)
        return True
    except Exception:
        try:
            tmp.unlink()
        except Exception:
            pass
        return False


def pick_emotion_image(emotion: Optional[str] = None, agent=None) -> Optional[str]:
    """按全局概率配置，为当前情绪抽取一张表情包。

    桌面端与 QQ 桥接共用此入口，保证“表情图片发送概率”在两条渠道一致生效。
    未触发概率、无情绪或无素材时返回 None。
    """
    if not emotion and agent is not None:
        emotion = getattr(agent, "_last_emotion", None)
    if not emotion:
        return None
    try:
        from utils.settings import get_settings
        prob = float(get_settings().emotion_probability)
    except Exception:
        prob = 0.6
    try:
        threshold = max(0.0, min(1.0, prob))
    except (TypeError, ValueError):
        threshold = 0.6
    if random.random() >= threshold:
        return None
    image = get_random_emotion_image(emotion)
    if not image:
        return None
    # 发送前统一压缩为 100×100，桌面端与 QQ 端共用同一份缩略图
    return compress_emotion_image(image) or image


def stage_emotion_image(image_path: str, keep: int = 30) -> Optional[str]:
    """把表情包复制到前端可加载的托管目录，返回新路径。

    /api/attachments 只放行 ~/.lianxin/{images,files,observations}，
    项目内的“表情包/”目录不在白名单，必须先复制才能被界面加载。
    只复制、不删除用户素材，并限制副本数量避免无限增长。
    """
    try:
        src = Path(str(image_path or ""))
        if not src.is_file():
            return None
        managed = Path.home() / ".lianxin"
        resolved = src.resolve()
        for name in ("images", "files", "observations"):
            allowed = (managed / name).resolve()
            if resolved == allowed or allowed in resolved.parents:
                return str(resolved)
        root = managed / "observations"
        root.mkdir(parents=True, exist_ok=True)
        suffix = src.suffix or ".png"
        dst = root / f"emote_{time.time_ns()}{suffix}"
        shutil.copy2(src, dst)
        files = sorted(
            root.glob("emote_*"),
            key=lambda path: path.stat().st_mtime,
            reverse=True,
        )
        for old in files[max(0, int(keep)):]:
            try:
                old.unlink()
            except OSError:
                pass
        return str(dst)
    except Exception:
        return None