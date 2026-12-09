"""视频通话摄像头的异步观察会话。

设计约束（2026-12-09 定稿，2026-12-09 晚更新）：
- 摄像头由后端 vision_runtime 单一采集源持有，环境感知与视频通话通过
  api_server 的摄像头租约共用同一路画面。本模块不再要求前端 getUserMedia，
  帧由 vision_runtime._on_frame 直接内存投递（ingest_frame），零 HTTP 往返。
- submit_frame 保留为兼容入口（旧前端 data URL 上传），新前端不再使用。
- 观察能力复用 brain.scene_memory 单例（analyze_frame_bytes + 语义去重 + 窗口），
  本模块只负责会话生命周期、有界队列与事件分发，不再自建一套 Qwen 分析逻辑。
- 帧只在内存中传递：解码后立即入队，分析完丢弃，磁盘不落任何图片文件。
- 单后台线程分析，失败或超时不阻塞语音聊天；原始帧用后即销毁。
"""

from __future__ import annotations

import base64
import binascii
import queue
import threading
import time
import uuid
from typing import Callable

from brain.observation import text_similarity

_FRAME_LIMIT = 1_500_000
_POLL_TIMEOUT = 0.5
_SIMILARITY_THRESHOLD = 0.72
_FRAME_INTERVAL = 3.0  # 与前端原 3 秒采样一致：后端投帧节流，避免 Qwen 过载


class VideoCallVisionSession:
    """一次视频通话中的摄像头观察会话（进程级单例）。"""

    def __init__(self) -> None:
        self._lock = threading.RLock()
        self._queue: "queue.Queue[dict]" = queue.Queue(maxsize=1)
        self._stop = threading.Event()
        self._worker: threading.Thread | None = None
        self._session_id = ""
        self._camera_on = False
        self._error = ""
        self._latest: dict | None = None
        self._on_event: Callable[[dict], None] | None = None
        self._on_observation: Callable[[dict], None] | None = None
        self._last_ingest_at = 0.0

    def configure(self, on_event=None, on_observation=None) -> None:
        if on_event is not None:
            self._on_event = on_event
        if on_observation is not None:
            self._on_observation = on_observation

    def _emit(self, event_type: str, state: str, **extra) -> None:
        callback = self._on_event
        if callback is None:
            return
        payload = {"type": event_type, "state": state, "sessionId": self._session_id}
        payload.update(extra)
        try:
            callback(payload)
        except Exception:
            pass

    def start(self) -> dict:
        with self._lock:
            if self._camera_on:
                return self.snapshot()
            self._session_id = uuid.uuid4().hex[:12]
            self._camera_on = True
            self._error = ""
            self._latest = None
            self._last_ingest_at = 0.0
            self._stop.clear()
            while not self._queue.empty():
                try:
                    self._queue.get_nowait()
                except queue.Empty:
                    break
            worker = threading.Thread(
                target=self._run, name="lianxin-video-vision", daemon=True
            )
            self._worker = worker
        worker.start()
        self._emit("video.camera", "on")
        return self.snapshot()

    def stop(self) -> dict:
        with self._lock:
            was_on = self._camera_on
            self._camera_on = False
            self._stop.set()
            self._worker = None
            while not self._queue.empty():
                try:
                    self._queue.get_nowait()
                except queue.Empty:
                    break
        if was_on:
            self._emit("video.camera", "off")
        return {"active": False, "sessionId": self._session_id}

    def ingest_frame(self, raw: bytes, captured_at=None) -> dict:
        """接收后端共享摄像头帧（vision_runtime 直投，无 HTTP / base64）。

        以 3 秒为间隔节流：与旧前端采样频率一致，避免把 30fps 的摄像头帧
        全部灌给 Qwen。仅在会话开启时入队；帧只以内存字节存在，用后即弃。
        """
        now = time.time()
        with self._lock:
            if not self._camera_on:
                return {"accepted": False, "error": "摄像头会话已结束"}
            if not raw or len(raw) > _FRAME_LIMIT:
                return {"accepted": False, "error": "帧为空或超过大小限制"}
            if self._last_ingest_at and now - self._last_ingest_at < _FRAME_INTERVAL:
                return {"accepted": False, "throttled": True}
            self._last_ingest_at = now
            try:
                captured = float(captured_at)
            except (TypeError, ValueError):
                captured = now
            item = {"raw": bytes(raw), "capturedAt": captured}
            try:
                self._queue.put_nowait(item)
                queued = True
            except queue.Full:
                try:
                    self._queue.get_nowait()
                except queue.Empty:
                    pass
                self._queue.put_nowait(item)
                queued = False
        return {"accepted": True, "queued": queued, "sessionId": self._session_id}

    def submit_frame(self, session_id: str, image: str, captured_at) -> dict:
        with self._lock:
            if not self._camera_on or str(session_id or "") != self._session_id:
                return {"accepted": False, "error": "摄像头会话已结束"}
            if not isinstance(image, str) or ";base64," not in image:
                return {"accepted": False, "error": "帧格式无效"}
            header, encoded = image.split(";base64,", 1)
            if not header.startswith("data:image/") or "image/svg" in header:
                return {"accepted": False, "error": "仅支持 JPEG/PNG 帧"}
            try:
                raw = base64.b64decode(encoded, validate=True)
            except (binascii.Error, ValueError):
                return {"accepted": False, "error": "帧数据无法解码"}
            if not raw or len(raw) > _FRAME_LIMIT:
                return {"accepted": False, "error": "帧为空或超过大小限制"}
            try:
                captured = float(captured_at)
            except (TypeError, ValueError):
                captured = time.time()
            # 帧只以内存字节入队，不写磁盘；环境感知共用同一条分析链路。
            item = {"raw": raw, "capturedAt": captured}
            try:
                self._queue.put_nowait(item)
                queued = True
            except queue.Full:
                try:
                    self._queue.get_nowait()
                except queue.Empty:
                    pass
                self._queue.put_nowait(item)
                queued = False
        return {"accepted": True, "queued": queued, "sessionId": self._session_id}

    def _run(self) -> None:
        while not self._stop.wait(_POLL_TIMEOUT):
            try:
                item = self._queue.get(timeout=_POLL_TIMEOUT)
            except queue.Empty:
                continue
            try:
                self._analyze(item)
            except Exception as exc:
                self._set_error(f"视觉分析异常：{exc}")

    def _set_error(self, message: str) -> None:
        with self._lock:
            self._error = str(message or "视觉分析失败")
        self._emit("video.observation", "error", error=self._error)

    def _analyze(self, item: dict) -> None:
        # 复用环境感知单例：同一 analyze_frame_bytes + 语义去重 + 窗口逻辑。
        from brain.scene_memory import get_scene_memory

        result = get_scene_memory().observe_external_frame(
            bytes(item.get("raw") or b""), "视频通话摄像头"
        )
        if not result.get("ok"):
            self._set_error(str(result.get("error") or "视觉分析失败")[:400])
            return

        text = str(result.get("text") or "").strip()
        if not text:
            self._set_error("视觉模型未返回观察内容")
            return

        with self._lock:
            if not self._camera_on:
                return
            previous = self._latest
            observation = {
                "id": uuid.uuid4().hex[:10],
                "text": text[:1200],
                "ts": time.time(),
                "capturedAt": float(item.get("capturedAt") or time.time()),
                "sessionId": self._session_id,
            }
            self._latest = observation
            self._error = ""

        self._emit(
            "video.observation", "ok",
            content=observation["text"],
            ts=observation["ts"],
        )
        old_text = (previous or {}).get("text", "")
        if text_similarity(observation["text"], old_text) < _SIMILARITY_THRESHOLD:
            callback = self._on_observation
            if callback is not None:
                try:
                    callback(observation)
                except Exception:
                    pass

    def snapshot(self) -> dict:
        with self._lock:
            latest = dict(self._latest) if self._latest else None
            if latest:
                latest["ageSeconds"] = max(0, round(time.time() - latest["ts"]))
            return {
                "sessionId": self._session_id,
                "cameraOn": bool(self._camera_on),
                "status": "active" if self._camera_on else "idle",
                "error": self._error,
                "latestObservation": latest,
            }


_SESSION: VideoCallVisionSession | None = None


def get_video_call_session(on_event=None, on_observation=None) -> VideoCallVisionSession:
    global _SESSION
    if _SESSION is None:
        _SESSION = VideoCallVisionSession()
    _SESSION.configure(on_event=on_event, on_observation=on_observation)
    return _SESSION
