"""视频通话摄像头的异步观察会话。

设计约束（2026-12-01）：
- 摄像头画面由前端 getUserMedia 采集，后端只接收定时 JPEG 采样帧；不二次占用摄像头。
- 分析复用 brain.vision 的全局配置（管理中心 → API key → 视觉理解），不另建配置。
- 有界队列 + 单后台线程，分析失败或超时不阻塞语音聊天。
- 原始帧分析后立即删除，只保留文本观察记录。
"""

from __future__ import annotations

import base64
import binascii
import queue
import threading
import time
import uuid
from difflib import SequenceMatcher
from pathlib import Path
from typing import Callable

from brain.observation_quality import is_vision_failure

_FRAME_ROOT = Path.home() / ".lianxin" / "video_call_frames"
_FRAME_LIMIT = 1_500_000
_POLL_TIMEOUT = 0.5
_SIMILARITY_THRESHOLD = 0.72


def _significant_change(new_text: str, old_text: str) -> bool:
    if not old_text:
        return False
    try:
        return SequenceMatcher(None, new_text, old_text).ratio() < _SIMILARITY_THRESHOLD
    except Exception:
        return False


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
                    item = self._queue.get_nowait()
                except queue.Empty:
                    break
                self._unlink(item.get("path"))
        if was_on:
            self._emit("video.camera", "off")
        return {"active": False, "sessionId": self._session_id}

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
            extension = ".jpg" if "jpeg" in header or "jpg" in header else ".png"
            try:
                _FRAME_ROOT.mkdir(parents=True, exist_ok=True)
                path = _FRAME_ROOT / f"frame-{uuid.uuid4().hex}{extension}"
                path.write_bytes(raw)
            except Exception as exc:
                return {"accepted": False, "error": f"帧无法保存：{exc}"}
            try:
                captured = float(captured_at)
            except (TypeError, ValueError):
                captured = time.time()
            item = {"path": str(path), "capturedAt": captured}
            try:
                self._queue.put_nowait(item)
                queued = True
            except queue.Full:
                stale = self._queue.get_nowait()
                self._unlink(stale.get("path"))
                self._queue.put_nowait(item)
                queued = False
        return {"accepted": True, "queued": queued, "sessionId": self._session_id}

    @staticmethod
    def _unlink(path) -> None:
        if not path:
            return
        try:
            Path(str(path)).unlink(missing_ok=True)
        except Exception:
            pass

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
            finally:
                self._unlink(item.get("path"))

    def _set_error(self, message: str) -> None:
        with self._lock:
            self._error = str(message or "视觉分析失败")
        self._emit("video.observation", "error", error=self._error)

    def _analyze(self, item: dict) -> None:
        from brain.observation import analyze_observation
        from brain import observation_store

        text = str(analyze_observation(str(item.get("path") or ""), "视频通话摄像头") or "").strip()
        if not text:
            self._set_error("视觉模型未返回观察内容")
            return
        if is_vision_failure(text):
            self._set_error(text[:400])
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

        try:
            observation_store.add(
                observation["text"],
                tags=["video_call"],
                chain_id=self._session_id,
            )
        except Exception:
            pass
        self._emit(
            "video.observation", "ok",
            content=observation["text"],
            ts=observation["ts"],
        )
        if _significant_change(observation["text"], (previous or {}).get("text", "")):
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
