import threading
import unittest
from unittest.mock import Mock, patch

from api_server import LianxinBridge
from brain.vad_webrtc import WebRTCVADWorker
from brain.voice_duplex import VoiceDuplexManager


class VideoConnectionTests(unittest.TestCase):
    def setUp(self):
        self.bridge = bridge = LianxinBridge.__new__(LianxinBridge)
        bridge._voice_lock = threading.RLock()
        bridge._voice_events = []
        bridge._voice = None
        bridge.stop_speaking = Mock()
        bridge.start_call_sound = Mock()
        bridge.stop_call_sound = Mock()

    @patch.object(VoiceDuplexManager, "start", return_value=True)
    def test_late_callback_cannot_connect_next_call(self, start):
        b = self.bridge
        b.start_voice()
        previous = b._voice
        previous._on_stt_progress("加载模型", 60)
        self.assertEqual(b.voice_events()["voice"]["stage"], "加载模型")
        b.stop_voice()
        b.start_voice()
        b.stop_call_sound.reset_mock()
        previous._on_stt_progress("旧进度", 90)
        self.assertEqual(b.voice_state()["stage"], "")
        previous._on_stt_ready(True)
        b.stop_call_sound.assert_not_called()
        self.assertFalse(b.voice_events()["voice"]["ready"])
        b.set_voice_mic(True, True)
        b._voice._on_stt_ready(True)
        b.stop_call_sound.assert_called_once()
        self.assertTrue(b.voice_events()["voice"]["ready"])
        self.assertTrue(b._voice._muted)
        self.assertTrue(b._voice._headphone_mode)
        b.start_voice()
        self.assertEqual(b.start_call_sound.call_count, 2)

    @patch.object(VoiceDuplexManager, "start", return_value=True)
    def test_failure_stops_ringing_and_allows_retry(self, start):
        b = self.bridge
        b.start_voice()
        b._voice._on_stt_ready(False)
        self.assertTrue(b.voice_state()["error"])
        b.stop_call_sound.assert_called_once()
        self.assertFalse(b.start_voice()["ready"])
        self.assertEqual(start.call_count, 2)

    def test_open_failure_does_not_report_ready(self):
        import sys
        audio = Mock()
        audio.PyAudio.return_value.open.side_effect = OSError("no mic")
        worker = WebRTCVADWorker()
        with patch.dict(sys.modules, {"pyaudio": audio}), patch.object(worker, "_load_vad", return_value=True):
            worker.run()
        self.assertTrue(worker.open_finished.is_set())
        self.assertFalse(worker.opened)
        audio.PyAudio.return_value.terminate.assert_called_once()

    def test_dialing_discards_waiting_tone(self):
        manager = VoiceDuplexManager()
        manager.connecting = True
        manager._on_voice_end(b"ring")
        self.assertTrue(manager._audio_queue.empty())


class VisionPreparationTests(unittest.TestCase):
    def test_prepare_without_camera_and_cancel_question(self):
        from brain.video_call_vision import VideoCallVisionSession
        session = VideoCallVisionSession()
        gate = threading.Event()
        def warm(cfg):
            gate.wait(2)
            return {"modelLoaded": True, "status": "ready"}
        with patch("config.get_siliconflow_config", return_value={"provider":"ollama"}), patch("brain.ollama_local.warmup", side_effect=warm) as load:
            session.prepare()
            session.prepare()
            self.assertFalse(session.snapshot()["cameraOn"])
            session.start()
            result = []
            thread = threading.Thread(target=lambda: result.append(session.wait_question(True)))
            thread.start()
            for _ in range(100):
                if session.snapshot()["waitingQuestion"]:
                    break
                threading.Event().wait(.01)
            self.assertTrue(session.snapshot()["waitingQuestion"])
            session.wait_question(False)
            thread.join(1)
            self.assertTrue(result[0])
            session.stop()
            session.finish()
            gate.set()
            load.assert_called_once()
            self.assertEqual(session.snapshot()["modelState"], "idle")

    def test_ready_requires_fresh_frame_and_retry(self):
        from brain.video_call_vision import VideoCallVisionSession
        import time
        session = VideoCallVisionSession()
        session.start()
        try:
            with patch("config.get_siliconflow_config", return_value={"provider":"ollama"}), patch(
                    "brain.ollama_local.warmup", side_effect=[{}, {"status":"already_warm","modelLoaded":True}]):
                for expected in ("failed", "ready"):
                    session.prepare()
                    for _ in range(100):
                        if session.snapshot()["modelState"] != "loading":
                            break
                        time.sleep(.01)
                    self.assertEqual(session.snapshot()["modelState"], expected)
            self.assertIsNone(session.snapshot()["latestObservation"])
            self.assertTrue(session.wait_question(True, timeout=0))
            session._frame = (b"frame", time.time())
            self.assertEqual(session.wait_question(True), "")
        finally:
            session.stop()

    def test_remote_does_not_start_local(self):
        from brain.video_call_vision import VideoCallVisionSession
        with patch("config.get_siliconflow_config", return_value={"provider":"api"}), patch("brain.ollama_local.warmup") as load:
            self.assertEqual(VideoCallVisionSession().prepare()["modelState"], "remote")
            load.assert_not_called()


class CallLatencyTests(unittest.TestCase):
    def test_resident_context_is_reused(self):
        from brain import ollama_local, vision
        cfg = {"provider":"ollama", "ollama_model":"qwen3vl:2b", "ollama_num_ctx":2048}
        state = {"ready":True, "modelLoaded":True, "vramActual":{"contextLength":4096}}
        with patch.object(ollama_local, "ensure_started", return_value=state), patch.object(
                ollama_local, "_load_model", side_effect=AssertionError("unexpected reload")):
            self.assertEqual(ollama_local.warmup(cfg)["status"], "already_warm")
            self.assertEqual(vision._resolve_backend(cfg)[1], cfg["ollama_model"])

    def test_stopped_session_does_not_infer(self):
        from brain.video_call_vision import VideoCallVisionSession
        session = VideoCallVisionSession()
        with patch("brain.observation.analyze_frame_bytes") as analyze:
            session._analyze({"sessionId":"old", "raw":b"old"})
            analyze.assert_not_called()

    def test_slow_audio_stop_does_not_block_status(self):
        bridge = LianxinBridge.__new__(LianxinBridge)
        bridge._tts_lock = threading.RLock()
        bridge._tts_generation = 0
        bridge._prepared_tts = {}
        bridge._voice = None
        bridge._tts_worker = Mock()
        entered, release = threading.Event(), threading.Event()
        bridge._tts_worker.stop.side_effect = lambda: (entered.set(), release.wait(3))
        with patch("skills.语音合成.tools.stop_voice_playback"):
            worker = threading.Thread(target=bridge.stop_speaking)
            worker.start()
            try:
                self.assertTrue(entered.wait(1))
                self.assertTrue(bridge._tts_lock.acquire(timeout=.1))
                bridge._tts_lock.release()
            finally:
                release.set()
                worker.join(2)

    def test_first_sentence_is_not_repeated(self):
        b = LianxinBridge.__new__(LianxinBridge)
        b._voice, b._call_speaker, b._tts_generation, b._voice_events = object(), True, 3, []
        def chat(text, voice_manager, on_chunk):
            on_chunk("我看见你了。")
            return {"message":{"content":"我看见你了。你在看书。"}}
        b.chat = chat
        b.prepare_speech = Mock(return_value={"id":"first"})
        b.play_prepared_speech = Mock(return_value={"played":True})
        b.speak = Mock()
        b._voice_chat("看看我", b._voice)
        b.prepare_speech.assert_called_once_with("我看见你了。", 3)
        b.speak.assert_called_once_with("你在看书。", generation=3)

    def test_voice_stream_first_token(self):
        from types import SimpleNamespace as NS
        from brain.agent import AgentCore
        agent = AgentCore.__new__(AgentCore)
        agent._active_stream_lock = threading.Lock()
        agent._cancel_event = threading.Event()
        agent._hidden_context = "【语音通话】"
        chunk = NS(choices=[NS(delta=NS(content="你好"), finish_reason="stop")])
        self.assertEqual(agent._collect_stream([chunk])[0], "你好")

    def test_console_congestion_does_not_block_log(self):
        from utils import bridge_log
        import io, queue
        mirror = queue.Queue(1)
        mirror.put("full")
        output = io.StringIO()
        console = Mock()
        with patch.object(bridge_log, "_CONSOLE", mirror):
            bridge_log._TeeWriter(output, console).write("hello")
        console.write.assert_not_called()
        self.assertEqual(output.getvalue(), "hello")

    def test_explicit_reload_still_applies_settings(self):
        from brain import ollama_local
        state = {"ready":True, "modelLoaded":True}
        cfg = {"ollama_model":"qwen3vl:2b"}
        with patch.object(ollama_local, "ensure_started", return_value=state), patch.object(
                ollama_local, "status", return_value=state), patch.object(
                ollama_local, "_load_model", return_value={"status":"loaded"}) as load:
            ollama_local.warmup(cfg, force=True)
            load.assert_called_once_with(cfg, force=True)

    def test_background_yields_to_foreground(self):
        from brain.video_call_vision import VideoCallVisionSession
        session = VideoCallVisionSession()
        with patch("threading.Thread.start"):
            sid = session.start()["sessionId"]
        with session._inference, patch("brain.observation.analyze_frame_bytes") as analyze:
            session._analyze({"sessionId":sid, "raw":b"frame", "capturedAt":1})
            analyze.assert_not_called()
        session.stop()


class CallRoutingTests(unittest.TestCase):
    def test_three_camera_questions(self):
        from brain.video_call_vision import VideoCallVisionSession
        import time
        session = VideoCallVisionSession()
        with patch("threading.Thread.start"):
            sid = session.start()["sessionId"]
        with patch("brain.observation.analyze_frame_bytes", return_value="正在坐着") as analyze:
            for question in ("我现在穿着什么？", "我现在是什么姿势？", "办公室灯现在开着还是管着？"):
                session.ingest_frame(b"new", time.time())
                self.assertIn("正在坐着", session.decision_context(sid, question))
                self.assertEqual(analyze.call_args.kwargs["question"], question)
            session.stop()
            self.assertNotIn("正在坐着", session.decision_context(sid, "我现在是什么姿势？"))
            self.assertEqual(analyze.call_count, 3)

    def test_screen_requires_explicit_request(self):
        from brain.request_tool_policy import call_screen_requested
        for q in ("我现在是什么姿势？", "看看屏幕前的我", "不是让你截屏，是看看我", "不要截图", "截图是什么", "我没让你截屏"):
            self.assertFalse(call_screen_requested(q))
        self.assertTrue(call_screen_requested("帮我看看电脑屏幕上是什么"))

    def test_local_asr_skips_stale_service(self):
        from brain import stt_funasr as stt
        with patch.object(stt, "_model", object()), patch.object(stt, "_service_endpoint", return_value=None) as endpoint:
            self.assertIsNone(stt._transcribe_via_service(b"x", "auto"))
            endpoint.assert_not_called()

    def test_sovits_keeps_local_voice_and_protects_memory(self):
        from brain import tts_engine as engine
        with patch("utils.model_resource_manager.get_model_resource_manager") as manager, patch(
                "utils.memory_guard.get_memory_status") as memory, patch.object(engine, "_retry_resources_at", 0):
            manager.return_value.acquire.return_value.granted = False
            memory.return_value = {"available_mb":5000}
            env = {}
            engine._admit_sovits(env, 2048)
            self.assertEqual(env["CUDA_VISIBLE_DEVICES"], "-1")
            memory.return_value = {"available_mb":328}
            with self.assertRaises(RuntimeError):
                engine._admit_sovits({}, 2048)
            with self.assertRaises(RuntimeError):
                engine._admit_sovits({}, 2048)
            self.assertEqual(manager.return_value.acquire.call_count, 2)

    def test_redial_workers_exit(self):
        from brain.video_call_vision import VideoCallVisionSession
        session = VideoCallVisionSession()
        workers = []
        for _ in range(10):
            session.start()
            workers.append(session._worker)
            session.stop()
        for worker in workers:
            worker.join(2)
            self.assertFalse(worker.is_alive())

    def test_recent_questions_use_focused_observation(self):
        from brain.video_call_vision import VideoCallVisionSession
        session = VideoCallVisionSession()
        b = LianxinBridge.__new__(LianxinBridge)
        b.video_call_vision = lambda: session
        with patch("threading.Thread.start"):
            sid = session.start()["sessionId"]
        with patch("brain.observation.analyze_frame_bytes", return_value="正在坐着") as analyze:
            for q in ("我现在穿着什么？", "我现在是什么姿势？", "办公室灯现在开着还是管着？"):
                session.ingest_frame(b"camera")
                self.assertEqual(b._call_context_id(q), (sid, True))
                self.assertIn("正在坐着", b._video_call_context_block(q))
                self.assertEqual(analyze.call_args.kwargs["question"], q)
            self.assertEqual(analyze.call_count, 3)
        session.stop()

    def test_uncertain_frame_retries_new_frame(self):
        from brain.video_call_vision import VideoCallVisionSession
        import time
        session = VideoCallVisionSession()
        with patch("threading.Thread.start"):
            sid = session.start()["sessionId"]
        session.ingest_frame(b"old")
        def analyze(raw, *args, **kwargs):
            if raw == b"old":
                time.sleep(.002)
                session.ingest_frame(b"new", time.time())
                return "不确定。"
            return "坐在椅子上，拿着蓝色水杯"
        with patch("brain.observation.analyze_frame_bytes", side_effect=analyze) as infer:
            self.assertIn("蓝色水杯", session.decision_context(sid, "我手里拿什么"))
            self.assertEqual(infer.call_count, 2)
        session.stop()

    def test_duplicate_start_preserves_existing_log(self):
        with patch("api_server._existing_backend_running", return_value=True), patch(
                "api_server.bridge_log.install") as install:
            self.assertEqual(__import__("api_server").main(), 1)
            install.assert_not_called()
