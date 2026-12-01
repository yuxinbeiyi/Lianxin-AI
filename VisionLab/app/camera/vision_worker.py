import queue
import time

import cv2

from PyQt5.QtCore import QObject, pyqtSignal, pyqtSlot

from .camera_manager import CameraManager
from ..features.gesture_feature import GestureFeature
from ..features.face_feature import FaceFeature
from ..features.companion_feature import CompanionFeature
from ..features.pose_feature import PoseFeature
from pathlib import Path
from ..storage.vision_database import VisionDatabase


class VisionWorker(QObject):
    TARGET_FPS = 15          # 视觉帧率上限（原 30fps，积压易耗尽内存）
    DISPLAY_WIDTH = 960     # 发往 UI 的降采样宽度
    frame_ready = pyqtSignal(object)
    status_ready = pyqtSignal(dict)
    event_ready = pyqtSignal(str)
    started = pyqtSignal(bool, str)
    stopped = pyqtSignal()

    def __init__(self):
        super().__init__()
        self.camera = CameraManager()
        self.enabled = {"face": False, "gesture": False, "companion": False}
        self.gesture = GestureFeature()
        self.face_device = "CPU"
        self.face = FaceFeature(self.face_device)
        self.companion = CompanionFeature()
        self.pose = PoseFeature()
        self.database = VisionDatabase(Path(__file__).resolve().parents[2] / "data" / "vision.db")
        self._stop = False
        self._video_started_at = None
        # 控制器（api_server / 界面）与阻塞的采集循环不在同一线程，
        # 重操作通过命令队列交给循环执行，避免并发操作模型和摄像头。
        self._commands = queue.Queue()

    @pyqtSlot()
    def run(self):
        print("[VisionWorker] run entered", flush=True)
        if not self.camera.start():
            print(f"[VisionWorker] camera start failed: {self.camera.error}", flush=True)
            self.started.emit(False, self.camera.error)
            self.stopped.emit()
            return
        print(f"[VisionWorker] camera started: {self.camera.width}x{self.camera.height}", flush=True)
        self.database.open()
        self._video_started_at = time.monotonic()
        if self.enabled["gesture"] and not self.gesture.start():
            self.event_ready.emit(f"手势识别不可用：{self.gesture.error}")
            self.enabled["gesture"] = False
        if self.enabled["face"] and not self.face.start():
            self.event_ready.emit(f"人脸识别不可用：{self.face.error}")
            self.enabled["face"] = False
        elif self.enabled["face"]:
            self.event_ready.emit(f"人脸推理设备：{self.face.provider or 'CPU'}")
        if self.enabled["companion"] and not self.pose.start():
            self.event_ready.emit(f"姿态检测不可用：{self.pose.error}")
            self.enabled["companion"] = False
        # 不要在这里重置 _stop：stop() 可能在模型/摄像头初始化期间被调用，
        # 重置会把停止请求吞掉，导致摄像头继续占用。
        self.started.emit(True, "")
        print("[VisionWorker] camera loop started", flush=True)
        consecutive_errors = 0
        while not self._stop:
            self._drain_commands()
            try:
                started = time.monotonic()
                frame = self.camera.read()
                if frame is None:
                    time.sleep(0.05)
                    continue
                gesture_status = {"gesture": "NONE", "gesture_confidence": 0.0,
                                  "hands": 0, "gesture_state": "READY"}
                face_status = {"face": "未启用", "face_count": 0,
                               "face_confidence": 0.0, "identity": "UNKNOWN"}
                companion_state = "未启用"
                pose_status = {"pose_present": False, "pose_confidence": 0.0}
                if self.enabled["face"] and self.face.initialized:
                    frame, face_status = self.face.process(frame)
                if self.enabled["face"] or self.enabled["companion"]:
                    if self.enabled["companion"] and self.pose.initialized:
                        frame, pose_status = self.pose.process(frame)
                    if self.enabled["face"] and self.face.initialized:
                        # 人脸识别优先，避免未更新的状态或姿态误判身份。
                        present = face_status.get("identity") == "USER"
                        identity = face_status.get("identity", "UNKNOWN")
                    else:
                        # 未启用人脸时，姿态只能表达有人在场，不能确认身份。
                        present = bool(pose_status.get("pose_present", False))
                        identity = "USER" if present else "UNKNOWN"
                    companion_state, events, work_duration = self.companion.update(
                        1 if present else 0, identity)
                    for event in events:
                        # USER_RETURN 携带失陪秒数（USER_RETURN|秒），供 UI 分级反馈
                        emit_event = (
                            f"USER_RETURN|{self.companion.last_absence_seconds:.0f}"
                            if event == "USER_RETURN" else event
                        )
                        self.event_ready.emit(emit_event)
                        self.database.record_event(emit_event)
                        if event in ("USER_ENTER", "USER_RETURN"):
                            self.database.add_presence_time(0, session_started=True)
                        elif event == "USER_LEAVE":
                            self.database.add_presence_time(work_duration, left_at=None)
                else:
                    work_duration = 0.0
                if self.enabled["gesture"] and self.gesture.initialized:
                    frame, gesture_status = self.gesture.process(frame)
                    # 手势事件触发：检查 should_trigger 标志
                    if gesture_status.get("should_trigger", False) and gesture_status["gesture"] != "NONE":
                        event = f"GESTURE_{gesture_status['gesture']}"
                        self.event_ready.emit(event)
                        self.database.record_event(event)
                # 降采样后再发往 UI，减轻主线程缩放负担与信号队列内存积压
                display = frame
                if frame.shape[1] > self.DISPLAY_WIDTH:
                    scale = self.DISPLAY_WIDTH / frame.shape[1]
                    display = cv2.resize(frame, (self.DISPLAY_WIDTH, max(1, int(frame.shape[0] * scale))))
                self.frame_ready.emit(display)
                status = {
                    "camera": f"{self.camera.width}x{self.camera.height}",
                    "fps": round(self.camera.fps, 1),
                    "initializing": False,
                    "provider": self.face.provider if self.face.initialized else "",
                    "face": "未启用" if not self.enabled["face"] else "待接入",
                    "gesture": "未启用" if not self.enabled["gesture"] else gesture_status["gesture"],
                    "gesture_confidence": gesture_status["gesture_confidence"],
                    "hands": gesture_status["hands"],
                    "gesture_state": gesture_status["gesture_state"],
                    "face": face_status["face"],
                    "face_count": face_status["face_count"],
                    "face_confidence": face_status["face_confidence"],
                    "companion": companion_state,
                    "video_duration": round(
                        max(0.0, time.monotonic() - self._video_started_at)
                        if self._video_started_at is not None else 0.0
                    ),
                    "pose_confidence": pose_status["pose_confidence"],
                }
                summary = self.database.today_summary()
                status["today_presence"] = round(
                    summary["total_seconds"] + self.companion.current_duration()
                )
                status["today_sessions"] = summary["session_count"]
                self.status_ready.emit(status)
                remaining = 1 / self.TARGET_FPS - (time.monotonic() - started)
                if remaining > 0:
                    time.sleep(remaining)
                consecutive_errors = 0
            except Exception as exc:
                # 单帧异常（如 cv2 分配失败）不允许打崩整个视觉线程：
                # 记录后短暂休眠继续；连续失败则自动停止，避免反复崩溃。
                consecutive_errors += 1
                print(f"[VisionWorker] 视觉处理异常(第{consecutive_errors}次): {exc}", flush=True)
                if consecutive_errors >= 5:
                    self.event_ready.emit(f"视觉识别异常，已自动停止：{exc}")
                    break
                time.sleep(0.2)
        print("[VisionWorker] stopping resources", flush=True)
        try:
            pending_presence = self.companion.flush_session()
            if pending_presence > 0:
                self.database.add_presence_time(pending_presence, left_at=None)
        except Exception as exc:
            print(f"[VisionWorker] presence cleanup failed: {exc}", flush=True)

        self._video_started_at = None
        cleanup_steps = (
            ("camera", self.camera.stop),
            ("gesture", self.gesture.stop),
            ("face", self.face.stop),
            ("database", self.database.close),
            ("pose", self.pose.stop),
        )
        for name, cleanup in cleanup_steps:
            try:
                cleanup()
            except Exception as exc:
                print(f"[VisionWorker] {name} cleanup failed: {exc}", flush=True)
        print("[VisionWorker] resources stopped", flush=True)
        self.stopped.emit()

    def submit_command(self, name, *args):
        """线程安全地把控制命令排给采集循环执行。"""
        self._commands.put((name, args))

    def _drain_commands(self):
        while True:
            try:
                name, args = self._commands.get_nowait()
            except queue.Empty:
                return
            try:
                getattr(self, name)(*args)
            except Exception as exc:
                self.event_ready.emit(f"视觉命令执行失败：{exc}")

    @pyqtSlot()
    def stop(self):
        self._stop = True

    @pyqtSlot(int)
    def set_gesture_cooldown(self, seconds: int):
        """设置手势冷却时间"""
        if hasattr(self.gesture, 'state') and self.gesture.state:
            self.gesture.state.cooldown = float(seconds)
            print(f"[VisionWorker] 手势冷却时间已设置为 {seconds} 秒")

    @pyqtSlot(str, bool)
    def set_feature_enabled(self, name, enabled):
        if name not in self.enabled:
            return

        self.enabled[name] = enabled

        if not self.camera.running:
            return

        # 启用功能
        if enabled:
            if name == "gesture":
                if not self.gesture.start():
                    self.event_ready.emit(f"手势识别启动失败：{self.gesture.error}")
                else:
                    self.event_ready.emit("✅ 手势识别已启用")
            elif name == "face":
                if not self.face.start():
                    self.event_ready.emit(f"人脸识别启动失败：{self.face.error}")
                else:
                    self.event_ready.emit(f"✅ 人脸识别已启用（{self.face.provider or 'CPU'}）")
            elif name == "companion":
                if not self.pose.start():
                    self.event_ready.emit(f"姿态检测启动失败：{self.pose.error}")
                else:
                    self.event_ready.emit("✅ 陪伴检测已启用")
        # 停用功能
        else:
            if name == "gesture":
                self.gesture.stop()
                self.event_ready.emit("⏸️ 手势识别已停用")
            elif name == "face":
                self.face.stop()
                self.event_ready.emit("⏸️ 人脸识别已停用")
            elif name == "companion":
                self.companion.reset()
                self.pose.stop()
                self.event_ready.emit("⏸️ 陪伴检测已停用")

    @pyqtSlot(str)
    def set_face_device(self, device):
        self.face_device = device.upper()
        self.face.set_device(self.face_device)
        if self.enabled["face"] and self.camera.running:
            if self.face.start():
                self.event_ready.emit(f"人脸推理设备：{self.face.provider or 'CPUExecutionProvider'}")
            else:
                self.event_ready.emit(f"人脸设备切换失败：{self.face.error}")

    @pyqtSlot(str)
    def begin_face_enrollment(self, name):
        if not self.enabled["face"]:
            self.enabled["face"] = self.face.start()
        if self.enabled["face"] and self.face.begin_enrollment(name):
            self.event_ready.emit(f"开始录入本人：{name}")
        else:
            self.event_ready.emit(f"无法开始录入本人：{self.face.error or '请先启动并启用人脸识别'}")
