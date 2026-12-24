import asyncio
import threading
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from utils.live2d_interaction import InteractionGate, interaction_prompt

EVENT = dict(part="head", gesture="tap", reaction="shake", count=2)


class InteractionTests(unittest.TestCase):
    def test_validation(self):
        self.assertIn("头", interaction_prompt(EVENT))
        for field in EVENT:
            with self.assertRaises(ValueError):
                interaction_prompt({**EVENT, field: "invalid"})

    def test_busy_and_cooldown(self):
        gate = InteractionGate()
        async def reply():
            return "你好"
        self.assertEqual(gate.run(lambda: True, reply), "")
        self.assertEqual(gate.run(lambda: False, reply), "你好")
        self.assertEqual(gate.run(lambda: False, reply), "")

    def test_preempt(self):
        gate = InteractionGate()
        started = threading.Event()
        result = []
        async def slow():
            started.set()
            await asyncio.sleep(10)
            return "late"
        worker = threading.Thread(target=lambda: result.append(gate.run(lambda: False, slow)))
        worker.start()
        self.assertTrue(started.wait(1))
        gate.interrupt()
        worker.join(1)
        self.assertEqual(result, [""])
        self.assertEqual(gate.run(lambda: False, slow), "")

    def test_bridge_only_generates_when_idle(self):
        from api_server import LianxinBridge
        from utils.settings import SettingsManager

        bridge = LianxinBridge.__new__(LianxinBridge)
        bridge._agent = SimpleNamespace(history=[])
        bridge._chat_lock = threading.Lock()
        bridge._pending_streams = {}
        bridge._busy = False
        bridge._voice = bridge._tts_worker = None
        camera = {"cameraOn": False}
        bridge.video_call_session = lambda: camera
        settings = SettingsManager.__new__(SettingsManager)
        settings._settings = {}
        with patch("utils.settings.get_settings", return_value=settings), patch.object(settings, "save"), \
                patch("utils.live2d_interaction.generate", new_callable=AsyncMock, return_value="怎么啦？") as model:
            self.assertFalse(bridge.pet_settings_state()["values"]["live2dInteractionLanguage"])
            self.assertFalse(bridge.live2d_interaction(EVENT)["text"])
            state = bridge.save_pet_settings({"values": {"live2dInteractionLanguage": True}})
            self.assertTrue(state["values"]["live2dInteractionLanguage"])
            for attr in ("_busy", "_voice", "_tts_worker", "_pending_streams"):
                with patch.object(bridge, attr, True):
                    self.assertFalse(bridge.live2d_interaction(EVENT)["text"])
            camera["cameraOn"] = True
            self.assertFalse(bridge.live2d_interaction(EVENT)["text"])
            camera["cameraOn"] = False
            model.assert_not_called()
            self.assertEqual(bridge.live2d_interaction(EVENT)["text"], "怎么啦？")
            model.assert_awaited_once()
            self.assertEqual(bridge._agent.history, [])

    def test_late_result_after_cancel_is_dropped(self):
        gate = InteractionGate()
        async def ignores_cancel():
            gate.interrupt()
            try:
                await asyncio.sleep(0.1)
            except asyncio.CancelledError:
                return "过期"
        self.assertEqual(gate.run(lambda: False, ignores_cancel), "")
