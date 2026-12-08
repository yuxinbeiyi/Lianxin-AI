"""环境感知（视觉理解）用的本地 Ollama 进程托管。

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
from urllib.request import ProxyHandler, Request, build_opener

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


def _loaded_models_detail(base: str):
    """返回 /api/ps 中驻留模型的详细信息（名称、大小、实际上下文长度）。"""
    try:
        opener = build_opener(ProxyHandler({}))
        with opener.open(base + "/api/ps", timeout=1.2) as response:
            payload = json.loads(response.read().decode("utf-8", "replace"))
        return [
            {
                "name": str(item.get("name") or ""),
                "size": int(item.get("size") or 0),
                "contextLength": int(item.get("context_length") or 0),
            }
            for item in payload.get("models", [])
        ]
    except Exception:
        return []


def _loaded_models(base: str):
    """返回当前驻留在显存中的模型名列表（/api/ps）；不可达时返回空列表。

    注意与 _probe(/api/tags) 的区别：tags 只列磁盘上已导入的模型，不代表已加载
    进 GPU。模型默认是按需加载的，首次推理或显式预热后才会出现在 ps 里。
    """
    return [item["name"] for item in _loaded_models_detail(base)]


def vision_options(config: dict):
    """从配置构造原生 API 的 options 与 keep_alive，附带范围兜底。

    面板已有校验，这里再兜一层，避免旧配置或手改 JSON 传入越界值导致 Ollama
    直接拒绝加载。num_gpu=-1 表示全部层驻留 GPU。
    """
    cfg = config or {}

    def _int(key: str, default: int, minimum: int, maximum: int) -> int:
        try:
            value = int(cfg.get(key, default))
        except (TypeError, ValueError):
            value = default
        return max(minimum, min(maximum, value))

    keep_alive = str(cfg.get("ollama_keep_alive") or "5m").strip() or "5m"
    if keep_alive not in {"0", "-1"}:
        suffix = keep_alive[-1:]
        if suffix not in {"s", "m", "h"} or not keep_alive[:-1].isdigit():
            keep_alive = "5m"
    options = {
        "num_ctx": _int("ollama_num_ctx", 2048, 512, 262144),
        "num_gpu": _int("ollama_num_gpu", -1, -1, 256),
    }
    return options, keep_alive


def _server_env(config: dict, env: dict) -> dict:
    """把服务级显存变量写入托管进程的 env。

    KV cache 类型与 Flash Attention 属于 Ollama 服务启动参数，无法在单次请求里
    覆盖；外部实例不受影响，状态里会明确提示。
    """
    cfg = config or {}
    kv_type = str(cfg.get("ollama_kv_cache_type") or "f16").strip().lower()
    if kv_type in {"q8_0", "q4_0"}:
        env["OLLAMA_KV_CACHE_TYPE"] = kv_type
        env["OLLAMA_FLASH_ATTENTION"] = "1"  # KV 量化需 Flash Attention 支撑
    elif bool(cfg.get("ollama_flash_attention")):
        env["OLLAMA_FLASH_ATTENTION"] = "1"
    return env


def _model_matches(model: str, names: list[str]) -> bool:
    """配置模型名是否出现在给定模型列表中（兼容 :tag 与带路径的名字）。"""
    model = (model or "").strip()
    return bool(model and any(model == name or model in name for name in names))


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
        detail = _loaded_models_detail(base) if names is not None else []
        loaded = [item["name"] for item in detail]
        options, keep_alive = vision_options(config)
        kv_type = str((config or {}).get("ollama_kv_cache_type") or "f16").strip().lower()
        active = next((item for item in detail if _model_matches(model, [item["name"]])), None)
        return {
            "status": "ready" if names is not None else "stopped",
            "ready": names is not None,
            "managed": managed,               # True = 由莲心启动，stop() 才会结束它
            "pid": int(_process.pid) if managed else None,
            "modelPresent": bool(names is not None and _model_matches(model, names or [])),
            "modelLoaded": bool(active),      # 已驻留 GPU 显存
            "loadedModels": loaded[:20],
            "models": (names or [])[:20],
            "endpoint": endpoint(config),
            # 显存相关：配置值与当前实际加载值分开报告，便于用户判断是否需要重载
            "vramConfig": {**options, "keepAlive": keep_alive,
                           "kvCacheType": kv_type if kv_type in {"f16", "q8_0", "q4_0"} else "f16",
                           "flashAttention": bool((config or {}).get("ollama_flash_attention")) or kv_type in {"q8_0", "q4_0"},
                           "serverEnvEffective": managed},
            "vramActual": {"contextLength": active["contextLength"] if active else 0,
                           "loadedBytes": active["size"] if active else 0},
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
        _server_env(config, env)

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


def _post_generate(config: dict, payload: dict, timeout: int = 120) -> dict:
    """向原生 /api/generate 发送请求；返回 (body, error_text)。"""
    base = base_url(config)
    data = json.dumps(payload).encode("utf-8")
    opener = build_opener(ProxyHandler({}))
    with opener.open(
        Request(base + "/api/generate", data=data,
                headers={"Content-Type": "application/json"}, method="POST"),
        timeout=timeout,
    ) as response:
        body = json.loads(response.read().decode("utf-8", "replace"))
    return body


def _load_model(config: dict, *, force: bool) -> dict:
    """按配置的 num_ctx/num_gpu 加载模型。

    force=True 时先用 keep_alive=0 卸载旧实例，确保新 options 生效——Ollama 对
    已驻留的同名模型会复用原实例并忽略新的 options，不卸载就无法改显存参数。
    """
    model = str((config or {}).get("ollama_model") or "").strip()
    if not model:
        return {"status": "model_not_configured"}
    options, keep_alive = vision_options(config)
    base = base_url(config)
    if force and _model_matches(model, _loaded_models(base)):
        try:
            _post_generate(config, {"model": model, "prompt": "", "keep_alive": 0, "stream": False})
        except Exception:
            pass  # 卸载失败不应阻止重载尝试
    payload = {
        "model": model, "prompt": "", "keep_alive": keep_alive,
        "stream": False, "options": options,
    }
    try:
        body = _post_generate(config, payload)
        if body.get("error"):
            return {"status": "warmup_failed", "warmup": str(body["error"])}
    except Exception as exc:
        return {"status": "warmup_failed",
                "warmup": f"{type(exc).__name__}: {exc}"}
    return {"status": "loaded", "warmup": "loaded"}


def warmup(config: dict, *, force: bool = False) -> dict:
    """把配置的视觉模型按显存参数加载进 GPU 并驻留。

    Ollama 默认按需加载：/api/tags 只列磁盘模型，首次推理才载入权重。用户点
    「启动 / 刷新状态」期望看到 GPU 真正拉起，因此这里用一次空 prompt 的
    /api/generate 请求触发加载并附带 options。已驻留且参数一致时不重复预热；
    点「按新参数重载」时 force=True，先卸载再加载。
    """
    with _lock:
        state = ensure_started(config)  # RLock 可重入；ensure_started 内部也会拿锁
        if not state.get("ready"):
            return state
        model = str((config or {}).get("ollama_model") or "").strip()
        if not model:
            return {**state, "status": "model_not_configured"}
        expected, _ = vision_options(config)
        actual = state.get("vramActual") or {}
        matched = (
            state.get("modelLoaded")
            and actual.get("contextLength") == expected["num_ctx"]
        )
        if matched and not force:
            return {**state, "status": "already_warm", "warmup": "already_loaded"}

        loaded = _load_model(config, force=force or matched)
        refreshed = status(config)
        if loaded["status"] != "loaded":
            return {**refreshed, **loaded}
        return {**refreshed, "status": "ready",
                "warmup": "loaded" if refreshed.get("modelLoaded") else "load_unconfirmed"}


def unload(config: dict) -> dict:
    """通过 keep_alive=0 立即释放模型占用的显存（不影响 Ollama 服务本身）。"""
    with _lock:
        state = status(config)
        if not state.get("ready"):
            return state
        model = str((config or {}).get("ollama_model") or "").strip()
        if not model:
            return {**state, "status": "model_not_configured"}
        try:
            body = _post_generate(config, {
                "model": model, "prompt": "", "keep_alive": 0, "stream": False,
            }, timeout=30)
            if body.get("error"):
                return {**state, "status": "unload_failed", "warmup": str(body["error"])}
        except Exception as exc:
            return {**state, "status": "unload_failed",
                    "warmup": f"{type(exc).__name__}: {exc}"}
        refreshed = status(config)
        return {**refreshed, "status": "ready", "warmup": "unloaded"}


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
