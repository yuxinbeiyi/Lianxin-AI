import time
import unittest
from unittest.mock import patch

from brain.video_call_vision import VideoCallVisionSession


class VideoCallTest(unittest.TestCase):
    def setUp(self):
        self.call = VideoCallVisionSession()
        with patch('threading.Thread.start'):
            self.call.start()
        self.addCleanup(self.call.stop)

    @patch("brain.observation.analyze_frame_bytes")
    def test_followup_rechecks_new_frame_inside_throttle(self, analyze):
        analyze.side_effect = lambda data, *args, **kwargs: data.decode()
        self.call.ingest_frame(b"apple")
        self.assertIn("apple", self.call.context("手里是什么", True))
        self.call.ingest_frame(b"phone")
        answer = self.call.context("现在呢？", False)
        self.assertIn("phone", answer)
        self.assertNotIn("apple", answer)
        self.assertIn("phone", self.call.context("刚才呢", False))

    @patch("brain.observation.analyze_frame_bytes", return_value="old")
    def test_expired_frame(self, analyze):
        self.call.ingest_frame(b"old", time.time() - 12)
        self.assertIn("尚未收到", self.call.context("看看我", True))

    @patch("brain.observation.analyze_frame_bytes", return_value="old")
    def test_redial(self, analyze):
        old = self.call.snapshot()["sessionId"]
        self.call.stop()
        with patch('threading.Thread.start'):
            self.call.start()
        item = {"sessionId": old, "raw": b"old", "capturedAt": time.time()}
        self.call._analyze(item)
        self.call._set_error(item, "old error")
        self.assertIsNone(self.call.snapshot()["latestObservation"])
        self.assertFalse(self.call.snapshot()["error"])

    def test_motion_accelerates_sampling(self):
        import numpy as np

        dark = np.zeros((64, 96, 3), dtype=np.uint8)
        with patch("brain.video_call_vision.time.time", return_value=100) as clock:
            self.assertTrue(self.call.ingest_frame(b"a", frame=dark)["accepted"])
            clock.return_value = 101.1
            self.assertFalse(self.call.ingest_frame(b"b", frame=dark)["accepted"])
            clock.return_value = 101.5
            self.assertTrue(self.call.ingest_frame(b"c", frame=255-dark)["accepted"])

    @patch("brain.scene_memory.get_scene_memory")
    @patch("brain.observation.analyze_frame_bytes", return_value="正在看书")
    def test_slow_result_is_history_only(self, analyze, memory):
        snap = self.call.snapshot()
        self.call._analyze({"sessionId": snap["sessionId"], "raw": b"book",
                            "capturedAt": time.time() - 12})
        self.assertGreaterEqual(self.call.snapshot()["latestObservation"]["ageSeconds"], 12)
        self.assertNotIn("正在看书", self.call.context("你好", False))
        self.assertIn("正在看书", self.call.context("刚才呢", False))

    @patch("brain.observation.analyze_frame_bytes", return_value="先暗后亮")
    def test_replay_uses_ordered_samples_and_clears_on_stop(self, analyze):
        import cv2
        import numpy as np

        now = time.time()
        for offset, level in [(4, 20), (3, 220), (1, 70)]:
            frame = np.full((60, 80, 3), level, dtype=np.uint8)
            self.call.ingest_frame(cv2.imencode(".jpg", frame)[1].tobytes(), now-offset)
        self.assertIn("先暗后亮", self.call.context("刚才干了什么", True))
        sheet = cv2.imdecode(np.frombuffer(analyze.call_args.args[0], np.uint8), 1)
        self.assertEqual(sheet.shape, (640, 896, 3))
        self.assertLess(sheet[50, 50, 0], sheet[50, 490, 0])
        self.assertLess(sheet[350, 50, 0], sheet[50, 490, 0])
        self.call.stop()
        self.assertFalse(self.call._samples)

    @patch("brain.observation.analyze_frame_bytes")
    def test_redial_during_live_question(self, analyze):
        def redial(*args, **kwargs):
            self.call.stop()
            with patch("threading.Thread.start"):
                self.call.start()
            return "旧画面"
        analyze.side_effect = redial
        self.call.ingest_frame(b"apple")
        self.assertNotIn("旧画面", self.call.context("看看我", True))


class StreamIsolationTest(unittest.TestCase):
    def test_cancel_queued_call_without_interrupting_active_chat(self):
        import threading
        from unittest.mock import Mock
        from api_server import LianxinBridge

        bridge = LianxinBridge.__new__(LianxinBridge)
        bridge._chat_lock = threading.Lock()
        bridge._stream_lock = threading.Lock()
        bridge._pending_streams = {}
        bridge._active_stream = "other"
        bridge.agent = Mock()
        bridge._proactive_user_activity = Mock()
        with bridge._chat_lock, patch("api_server._image_flow_log"):
            events = bridge.chat_stream("看看我")
            stream_id = next(events)["streamId"]
            self.assertTrue(bridge.cancel_chat(stream_id)["cancelled"])
            bridge.agent.return_value.cancel_active_request.assert_not_called()
        self.assertEqual(list(events), [])
        bridge.agent.return_value.chat.assert_not_called()
        self.assertFalse(bridge.cancel_chat(stream_id)["cancelled"])


class CompanionTest(unittest.TestCase):
    def test_headphone_interrupt_retains_first_utterance(self):
        from brain.voice_duplex import VoiceDuplexManager
        from unittest.mock import Mock

        stop = Mock()
        voice = VoiceDuplexManager(on_interrupt_tts=stop)
        stop.side_effect = voice.resume_vad
        voice.pause_vad()
        voice._on_voice_start()
        stop.assert_not_called()
        voice.set_headphone_mode(True)
        voice.set_muted(True)
        voice._on_voice_start()
        stop.assert_not_called()
        voice.set_muted(False)
        voice._on_voice_start()
        stop.assert_called_once()
        voice._on_voice_end(b"hello")
        self.assertEqual(voice._audio_queue.get_nowait(), b"hello")

    def test_only_explicit_gestures_when_enabled(self):
        from api_server import LianxinBridge
        from unittest.mock import Mock

        bridge = LianxinBridge.__new__(LianxinBridge)
        bridge.video_call_session = lambda: dict(cameraOn=True, sessionId="call")
        bridge.voice_state = bridge.tts_state = lambda: {}
        bridge._call_activity = bridge._video_call_last_proactive = 0
        bridge._call_speaker = bridge._busy = False
        bridge._video_call_vision_event = Mock()
        observe = bridge._video_call_vision_observation
        observe(dict(sessionId="call", text="挥手"))
        bridge._call_proactive = True
        observe(dict(sessionId="call", text="坐着看书"))
        observe(dict(sessionId="old", text="挥手"))
        bridge._video_call_vision_event.assert_not_called()
        observe(dict(sessionId="call", text="正在挥手"))
        observe(dict(sessionId="call", text="再次挥手"))
        bridge._video_call_vision_event.assert_called_once()
