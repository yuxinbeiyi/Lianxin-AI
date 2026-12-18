"""临时 TTS 可观测埋点（诊断用，不改变任何业务行为）。

所有埋点统一走 emit()，写入 logs/tts_obs.log（追加写、跨重启保留），
并在 debug.log 留一行镜像。撤销方式：删除本文件并移除各调用点即可。
"""

from __future__ import annotations

import threading
import time
from pathlib import Path

_ROOT = Path(__file__).resolve().parents[1]
_PATH = _ROOT / "logs" / "tts_obs.log"
_LOCK = threading.Lock()


def _fmt(value) -> str:
    if value is None:
        return "-"
    text = str(value)
    if len(text) > 120:
        return text[:117] + "..."
    return text.replace("\n", "\\n").replace("\r", "")


def emit(event: str, **fields) -> None:
    """写一条观测记录；任何异常都吞掉，绝不影响语音链路。"""
    detail = " ".join(f"{key}={_fmt(value)}" for key, value in fields.items())
    line = f"{time.strftime('%Y-%m-%d %H:%M:%S')} {event} {detail}\n"
    try:
        with _LOCK:
            _PATH.parent.mkdir(parents=True, exist_ok=True)
            with _PATH.open("a", encoding="utf-8") as handle:
                handle.write(line)
    except Exception:
        pass
    try:
        from utils import bridge_log
        bridge_log.log("语音观测", f"{event} {detail}", console=False)
    except Exception:
        pass


def caller(depth: int = 3) -> str:
    """返回调用栈上游帧，用来定位是谁触发了 stop_speaking / generation 抬升。"""
    try:
        import traceback
        stack = traceback.extract_stack()
        frames = stack[-depth - 1:-1]
        return " <- ".join(
            f"{Path(frame.filename).name}:{frame.lineno}:{frame.name}" for frame in frames
        )
    except Exception:
        return "-"


def log_path() -> Path:
    return _PATH
