import unittest
import tempfile
from pathlib import Path
from datetime import datetime, timedelta
import json
import csv

from gui.achievement.service import AchievementService
from utils.live2d_memory import TouchMemory


class TouchTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        root = Path(directory.name)
        self.db = AchievementService(root / "stats.db", root / "events.db")
        self.db.data_dir = root
        self.memory = TouchMemory(lambda: self.db)
        self.addCleanup(self.memory.clear_all)
        self.now = datetime.now().replace(hour=10, minute=0, second=0, microsecond=0)

    def record(self, n, gesture="tap", seconds=0, **extra):
        event = dict(id=str(n), part="head", gesture=gesture, reaction="shake", count=1,
                     duration=0, waking=False)
        self.memory.record({**event, **extra}, True, True, self.now + timedelta(seconds=seconds))

    def test_merge_and_episodes(self):
        self.record(1)
        self.record(2, "double", replaces=["1"])
        self.record(3)
        self.record(4, "rapid", replaces=["1","2","3"])
        self.record(4, "rapid")
        self.record(5, "hold", 45, duration=3200, thinking=True)
        self.record(6, seconds=110)
        self.memory.flush()
        summary = self.db.touch_summary()["1"]
        self.assertEqual((summary["total"],summary["episodes"],summary["duration"]), (3,2,3200))
        self.assertEqual(summary["gestures"], {"rapid":1,"hold":1,"tap":1})
        self.assertEqual(summary["clicks"], 5)
        self.assertIn("思考",self.memory.context("刚才我摸你哪里了", self.now + timedelta(minutes=3)))
        self.assertFalse(self.memory.context("帮我查天气", self.now))
        self.assertFalse(self.memory.context("我刚才摸你了吗",self.now+timedelta(minutes=34)))

    def test_isolation(self):
        self.record(1)
        self.memory.flush()
        self.assertEqual(self.db.state()["metrics"]["touch_count"],1)
        self.assertEqual(self.db.journey_page(categories=["live2d"])["total"],1)
        self.db.clear_touches()
        self.assertEqual(self.db.touch_summary()["1"]["total"],0)
        self.assertEqual(self.db.journey_page(categories=["live2d"])["total"],0)

    def test_daily_rollup_retention_export_and_clear(self):
        for n in range(8):
            self.record(n, seconds=-86400*(7-n))
        self.memory.flush()
        stats = self.db.state()
        self.assertEqual(stats["metrics"]["touch_streak"], 8)
        self.assertEqual(stats["live2d"]["7"]["total"], 7)
        self.assertEqual(stats["live2d"]["30"]["total"], 8)
        with self.db._connection() as conn:
            self.db._increment(conn,self.now.date().isoformat(),chat_turns=3)
            conn.execute("UPDATE live2d_events SET at='2000-01-01' WHERE id='0'")
            conn.execute("UPDATE live2d_episodes SET end='2000-01-01' WHERE start=(SELECT min(start) FROM live2d_episodes)")
        self.assertEqual(self.db.touch_summary()["30"]["total"],7)
        with open(self.db.export_metrics("csv"),encoding="utf-8-sig") as f:
            self.assertEqual(sum(int(r["touch_count"]) for r in csv.DictReader(f)),8)
        report=json.loads(Path(self.db.export_metrics()).read_text("utf8"))
        self.assertEqual(sum(r["touch_count"] for r in report["metrics"]),8)
        self.memory.clear_all()
        self.assertEqual(self.db._daily_rows()[0]["chat_turns"],3)
        self.assertFalse(any(x["id"].startswith("live2d_") and x["unlocked_at"] for x in self.db.state()["achievements"]))

    def test_independent_switches_and_private_replies(self):
        event=dict(id="memory",part="ear",gesture="tap",reaction="shyaction",count=1)
        self.memory.record(event,True,False,self.now)
        self.memory.remember_reply("memory","刚说过的话")
        self.assertIn("刚说过的话",self.memory.context(now=self.now,exclude="next"))
        self.assertNotIn("刚说过的话",self.memory.context("我刚才碰哪里",self.now))
        self.assertFalse(self.memory.context("帮我写一个鼠标双击检测脚本",self.now))
        self.assertFalse(self.memory.context("帮我设计一个互动网站",self.now))
        self.assertIn("耳朵",self.memory.context("我刚才在你思考的时候做了什么？",self.now))
        self.memory.flush()
        self.assertEqual(self.db.touch_summary()["1"]["total"],0)
        self.memory.clear_memory()
        self.memory.record({**event,"id":"stats"},False,True,self.now)
        self.assertFalse(self.memory.context("我刚才摸你了吗",self.now))
        self.memory.flush()
        self.assertEqual(self.db.touch_summary()["1"]["total"],1)

    def test_busy_touch_and_controls(self):
        from api_server import LianxinBridge
        from utils.settings import SettingsManager
        from unittest.mock import patch
        bridge = LianxinBridge.__new__(LianxinBridge)
        bridge._touches = self.memory
        bridge._busy = True
        settings = SettingsManager.__new__(SettingsManager)
        settings._settings = {}
        with patch("utils.settings.get_settings", return_value=settings), patch.object(settings, "save"):
            bridge.record_live2d_touch(dict(id="busy",part="head",gesture="hold",duration=3500,
                                           reaction="petting",count=1))
            self.assertIn("思考",bridge._touch_context("刚才我摸了你几次头"))
            self.assertNotIn("_interaction",vars(bridge))
            bridge.save_pet_settings({"values":{"live2dTouchMemory":False}})
            self.assertEqual(bridge._touch_context("刚才我摸了你几次头"),"")
            self.memory.flush()
            self.assertEqual(self.db.touch_summary()["1"]["duration"],3500)
            bridge.save_pet_settings({"values":{"live2dTouchStats":False}})
            bridge.record_live2d_touch(dict(id="off",part="head",gesture="tap",reaction="shake",count=1))
            self.assertFalse(self.memory.pending)

    def test_clear_cancels_pending_and_dupes(self):
        self.record(1)
        self.memory.clear_all()
        self.memory.flush()
        self.assertFalse(self.memory.context("我刚才干什么",self.now))
        self.assertFalse(self.db._daily_rows())
        with self.assertRaises(ValueError):
            self.record(3, "hold",duration=-100)
        with self.assertRaises(ValueError):
            self.record(4,part="bogus")

    def test_out_of_order_never_reverses_a_segment(self):
        self.record(1,seconds=120)
        self.memory.flush()
        self.record(2,seconds=0)
        self.memory.flush()
        recent = self.db.touch_summary()["1"]["recent"]
        self.assertEqual(len(recent),2)
        self.assertTrue(all(e["end"] >= e["start"] for e in recent))
