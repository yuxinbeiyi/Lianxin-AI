"""视觉理解用的本地 Ollama 进程托管。

所有权原则（很重要）：
    只有本模块用 Popen 拉起的 Ollama 才会被 stop() 结束。
    绝不按命令行/端口扫描 PID，也绝不 taskkill ollama.exe——用户自己启动的服务
    只会被「借用」，切回 API 或退出莲心时都不会被动到。
"""

from __future__ import annotations

import atexit
import json
import os
import shutil
import subprocess
import threading
import time
from pathlib import Path
from urllib.parse import urlparse
from urllib.request import ProxyHandler, build_opener

_lock = threading.RLock()
_process = None
_generation = 0
_log_path = Path(__file__).resolve().parent.parent / "logs" / "ollama_local.log"

_DEFAULT_BASE = "http://127.0.0.1:11434/v1"
_DEFAULT_EXE = Path(os.environ.get("LOCALAPPDATA", "")) / "Programs" / "Ollama" / "ollama.exe"


def base_url(config: dict) -> str:
    """原生 API 根地址（不带 /v1），用于 /api/tags 探测。"""
    raw = str((config or {}).get("ollama_base_url") or _DEFAULT_BASE).strip().rstrip("/")
    return raw[:-3] if raw.endswith("/v1") else raw


def endpoint(config: dict) -> str:
    """OpenAI 兼容端点，供 brain/vision.py 的 OpenAI SDK 使用。"""
    base = base_url(config)
    return base if base.endswith("/v1") else base + "/v1"


def _probe(base: str):
    """返回模型名列表；服务不可达时返回 None（区别于「可达但没模型」的空列表）。"""
    try:
        opener = build_opener(ProxyHandler({}))  # 绕过系统代理，127.0.0.1 不该走代理
        with opener.open(base + "/api/tags", timeout=0.8) as response:
            payload = json.loads(response.read().decode("utf-8", "replace"))
        return [str(item.get("name") or "") for item in payload.get("models", [])]
    except Exception:
        return None


def _find_exe(config: dict) -> str:
    configured = str((config or {}).get("ollama_exe") or "").strip()
    if configured and Path(configured).is_file():
        return configured
    located = shutil.which("ollama")
    if located:
        return located
    return str(_DEFAULT_EXE) if _DEFAULT_EXE.is_file() else ""


def status(config: dict) -> dict:
    with _lock:
        managed = bool(_process is not None and _process.poll() is None)
        base = base_url(config)
        names = _probe(base)
        model = str((config or {}).get("ollama_model") or "").strip()
        return {
            "status": "ready" if names is not None else "stopped",
            "ready": names is not None,
            "managed": managed,               # True = 由莲心启动，stop() 才会结束它
            "pid": int(_process.pid) if managed else None,
            "modelPresent": bool(names is not None and model and any(model in name for name in names)),
            "models": (names or [])[:20],
            "endpoint": endpoint(config),
        }


def ensure_started(config: dict) -> dict:
    """需要识图时确认本地服务可用；外部已有服务则只借用，不接管、不结束。"""
    global _process, _generation
    with _lock:
        state = status(config)
        if state["ready"]:
            return state
        if not bool((config or {}).get("ollama_auto_start", True)):
            return {**state, "status": "auto_start_disabled"}
        exe = _find_exe(config)
        if not exe:
            return {**state, "status": "executable_not_found"}

        base = base_url(config)
        parsed = urlparse(base)
        env = os.environ.copy()
        env["OLLAMA_HOST"] = f"{parsed.hostname or '127.0.0.1'}:{parsed.port or 11434}"
        models_dir = str((config or {}).get("ollama_models_dir") or "").strip()
        if models_dir:
            env["OLLAMA_MODELS"] = models_dir

        _generation += 1
        log_handle = None
        try:
            _log_path.parent.mkdir(parents=True, exist_ok=True)
            log_handle = _log_path.open("ab")
        except Exception:
            log_handle = subprocess.DEVNULL
        try:
            _process = subprocess.Popen(
                [exe, "serve"],
                env=env,
                stdin=subprocess.DEVNULL,
                stdout=log_handle,
                stderr=log_handle,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
        except Exception as exc:
            return {**state, "status": f"start_failed: {type(exc).__name__}: {exc}"}
        finally:
            if log_handle is not None and log_handle is not subprocess.DEVNULL:
                try:
                    log_handle.close()
                except Exception:
                    pass

        # Windows Job：莲心被强杀/崩溃时系统一并清理，避免孤儿进程。
        try:
            from utils.child_kill_job import assign_pid_to_kill_job
            assign_pid_to_kill_job(_process.pid)
        except Exception:
            pass

        for _ in range(24):  # 最多 12 秒
            if _process.poll() is not None:
                break
            if _probe(base) is not None:
                break
            time.sleep(0.5)
        return status(config)


def stop() -> dict:
    """只结束由莲心启动的实例；外部服务完全不受影响。幂等。"""
    global _process, _generation
    with _lock:
        _generation += 1  # 让在途请求知道托管代际已变
        process = _process
        _process = None
        if process is None or process.poll() is not None:
            return {"status": "stopped", "managed": False, "pid": None, "stopped": False}
        pid = int(process.pid)
        try:
            process.terminate()
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait(timeout=2)
        except Exception:
            pass
        return {"status": "stopped", "managed": False, "pid": pid, "stopped": True}


@atexit.register
def _atexit_stop() -> None:
    try:
        stop()
    except Exception:
        pass
