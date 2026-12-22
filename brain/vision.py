"""
环境感知（视觉理解）模块：通过 SiliconFlow API 调用视觉大模型理解图片内容。

超时预算（关键）：
    单次 HTTP 50s × 最多 2 次应用层尝试，且显式关闭 OpenAI SDK 自带重试。
    SDK 默认 max_retries=2 会把一次超时放大成 3 次；此前本模块 timeout=120
    再叠加 SDK 重试与应用层重试，最坏可达 12 分钟，必然撞上 brain/agent.py 的
    TOOL_TIMEOUT(120s)，工具结果被丢弃、截图白做。现在最坏约 101.5s。
"""

import base64
import threading
import time
from pathlib import Path

import httpx
from openai import OpenAI

from config import get_siliconflow_config

VISION_TIMEOUT = 50.0     # 单次请求超时；SiliconFlow 排队时实测 18~35s，30s 会频繁超时
VISION_ATTEMPTS = 2       # 应用层尝试次数
VISION_MAX_RETRIES = 0    # 关闭 SDK 自带重试，避免超时被成倍放大

# 熔断：连续失败达到阈值后，在冷却窗口内不再真实调用，直接快速失败。
# 目的：视觉服务挂掉时，用户每次"看看我的屏幕"不必再干等 30~60s。
CIRCUIT_FAIL_THRESHOLD = 3
CIRCUIT_COOLDOWN_SECONDS = 300.0
_CIRCUIT_USER_HINT = "视觉服务连续失败，已暂时熔断，约 5 分钟后自动恢复"

_circuit_lock = threading.Lock()
_circuit_fails = 0
_circuit_opened_at = 0.0


def _resolve_backend(cfg: dict):
    """返回 (base_url, model, api_key, provider, fallback_to_api, error)。"""
    provider = str(cfg.get("provider") or "api").strip().lower()
    if provider == "ollama":
        from brain import ollama_local

        state = ollama_local.ensure_started(cfg)
        if not state.get("ready"):
            reason = {
                "auto_start_disabled": "Ollama 未运行，且未开启「需要时由莲心启动」",
                "executable_not_found": "未找到 ollama.exe，请在视觉设置里填写路径或先安装 Ollama",
            }.get(str(state.get("status")), f"本地 Ollama 未就绪：{state.get('status')}")
            return None, None, None, provider, False, reason
        model = str(cfg.get("ollama_model") or "").strip()
        if not model:
            return None, None, None, provider, False, "未配置 Ollama 视觉模型名"

        if not state.get("modelLoaded"):
            state = ollama_local.warmup(cfg)
            if state.get("status") == "warmup_failed":
                return None, None, None, provider, False, "本地视觉模型加载失败"
        return (
            ollama_local.endpoint(cfg), model, "ollama", provider,
            bool(cfg.get("ollama_fallback_to_api", True)), "",
        )
    if not cfg.get("api_key"):
        return None, None, None, provider, False, "未配置 SiliconFlow API Key，请在 API 设置中填写或切换到 Ollama"
    return (
        str(cfg.get("base_url") or "").strip(),
        str(cfg.get("vision_model") or "").strip(),
        str(cfg["api_key"]), provider, False, "",
    )


def _chat_once(client, model: str, data_url: str, prompt: str, *, realtime=False, local=False) -> str:
    response = client.chat.completions.create(
        model=model,
        messages=[
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": prompt},
                    {"type": "image_url", "image_url": {"url": data_url}},
                ],
            }
        ],
        max_tokens=(72 if local else 128) if realtime else 2048,
        extra_body={"think": False} if realtime and local else None,
        timeout=12.0 if realtime else VISION_TIMEOUT,
    )
    return (response.choices[0].message.content or "").strip()


def describe_image(image_path: str, prompt: str = "请详细描述这张图片里的内容。", *, realtime=False) -> str:
    """分析图片内容并返回自然语言描述。

    失败时返回以"图片理解失败："开头的原因文本，且一定打印日志。
    历史上失败被静默吞成空串，导致莲心"看不到画面却照常评论"且日志无迹可查。
    """
    request_started = time.monotonic()
    cfg = get_siliconflow_config()
    base, model, key, provider, fallback, error = _resolve_backend(cfg)
    if error:
        return _fail(error)

    if not str(image_path or "").strip() or not Path(str(image_path)).is_file():
        return _fail(f"图片不存在或不可读：{image_path}")

    try:
        data_url = _encode_image_to_data_url(image_path, 640 if realtime and provider == "ollama" else 1024)
    except Exception as e:
        return _fail(f"无法读取图片（{type(e).__name__}: {e}）")

    blocked = _circuit_blocking_reason()
    if blocked:
        return _fail(blocked)

    options = {}
    if provider == "ollama":
        options["http_client"] = httpx.Client(trust_env=False)
    with OpenAI(api_key=key, base_url=base, max_retries=VISION_MAX_RETRIES, **options) as client:
        last_error = ""
        attempts = 1 if realtime else VISION_ATTEMPTS
        for attempt in range(1, attempts + 1):
            started = time.monotonic()
            try:
                content = _chat_once(client, model, data_url, prompt, realtime=realtime, local=provider == "ollama")
                elapsed = time.monotonic() - started
                if not content:
                    last_error = f"{model} 返回了空内容"
                    print(
                        f"[视觉] 第 {attempt}/{VISION_ATTEMPTS} 次返回空内容（{elapsed:.1f}s）",
                        flush=True,
                    )
                else:
                    print(
                        f"[视觉] 识图完成（{provider}/{model}）{elapsed:.1f}s 总耗时={time.monotonic()-request_started:.1f}s: "
                        f"{content[:200]}{'…' if len(content) > 200 else ''}",
                        flush=True,
                    )
                    _record_success()
                    return content
            except Exception as e:
                last_error = f"{type(e).__name__}: {e}"
                print(
                    f"[视觉] 第 {attempt}/{VISION_ATTEMPTS} 次调用失败"
                    f"（{time.monotonic() - started:.1f}s）: {last_error}",
                    flush=True,
                )
            if attempt < attempts:
                time.sleep(1.5)

    _record_failure()
    return _fail(last_error or "未知错误")


def vision_circuit_state() -> dict:
    """返回熔断状态（供设置界面/诊断显示）。"""
    with _circuit_lock:
        opened_at = _circuit_opened_at
        fails = _circuit_fails
    if not opened_at:
        return {"open": False, "consecutive_failures": fails, "remaining_seconds": 0.0}
    remaining = CIRCUIT_COOLDOWN_SECONDS - (time.monotonic() - opened_at)
    return {
        "open": remaining > 0,
        "consecutive_failures": fails,
        "remaining_seconds": max(0.0, round(remaining, 1)),
    }


def reset_vision_circuit() -> None:
    """清除熔断状态（用户在处理后手动重试时调用）。"""
    global _circuit_fails, _circuit_opened_at
    with _circuit_lock:
        _circuit_fails = 0
        _circuit_opened_at = 0.0


def _circuit_blocking_reason() -> str:
    global _circuit_fails, _circuit_opened_at
    with _circuit_lock:
        if not _circuit_opened_at:
            return ""
        remaining = CIRCUIT_COOLDOWN_SECONDS - (time.monotonic() - _circuit_opened_at)
        if remaining > 0:
            return f"{_CIRCUIT_USER_HINT}（还需约 {int(remaining)} 秒）"
        _circuit_fails = 0
        _circuit_opened_at = 0.0
        return ""


def _record_success() -> None:
    global _circuit_fails, _circuit_opened_at
    with _circuit_lock:
        _circuit_fails = 0
        _circuit_opened_at = 0.0


def _record_failure() -> None:
    global _circuit_fails, _circuit_opened_at
    with _circuit_lock:
        _circuit_fails += 1
        if _circuit_fails >= CIRCUIT_FAIL_THRESHOLD and not _circuit_opened_at:
            _circuit_opened_at = time.monotonic()
            print(
                f"[视觉] 连续失败 {_circuit_fails} 次，熔断 "
                f"{int(CIRCUIT_COOLDOWN_SECONDS)}s：{_CIRCUIT_USER_HINT}",
                flush=True,
            )


def _fail(reason: str) -> str:
    print(f"[视觉] 识图失败: {reason}", flush=True)
    return f"图片理解失败：{reason}"


def _encode_image_to_data_url(image_path: str, limit=1024) -> str:
    """读取图片、压缩到合理尺寸、转为 base64 data URL。"""
    from io import BytesIO

    try:
        from PIL import Image
    except ImportError:
        raise RuntimeError("缺少 Pillow 库，请执行：pip install Pillow")

    img = Image.open(image_path)
    fmt = img.format or "PNG"
    mime = f"image/{fmt.lower()}"

    longest = max(img.size)
    if longest > limit:
        ratio = limit / longest
        new_size = (int(img.size[0] * ratio), int(img.size[1] * ratio))
        img = img.resize(new_size, Image.LANCZOS)

    buf = BytesIO()
    img.save(buf, format=fmt)
    b64 = base64.b64encode(buf.getvalue()).decode("ascii")

    return f"data:{mime};base64,{b64}"


def get_vision_model() -> str:
    """返回当前生效后端对应的视觉模型名称，供 UI 显示等使用。"""
    cfg = get_siliconflow_config()
    if str(cfg.get("provider") or "api").strip().lower() == "ollama":
        return str(cfg.get("ollama_model") or "")
    return str(cfg.get("vision_model") or "Qwen/Qwen3-VL-30B-A3B-Instruct")
