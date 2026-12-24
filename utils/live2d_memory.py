"""Short-lived, desktop-only touch facts. Never persist dialogue text."""
from collections import Counter, deque
from datetime import datetime, timedelta
import re
import logging
from threading import Lock, RLock, Timer

from utils.live2d_interaction import GESTURES, PARTS, REACTIONS, interaction_prompt

QUERY = re.compile(
    r"(?:刚才|刚刚|方才).{0,22}(?:做|干|哪|什么|几次|多久)|"
    r"(?:摸|戳|碰|拍|捏|拽|点|逗|欺负).{0,5}(?:你|莲心|头|手|马尾|耳朵|眼睛|领带|几次|多久)|"
    r"(?:我|你|莲心)(?:刚才|刚刚|一直|又|有没有|是不是|被我|刚)?(?:摸|戳|碰|互动)|为什么生气"
)


class TouchMemory:
    def __init__(self, storage):
        self.storage = storage
        self.lock = RLock()
        self.writer = Lock()
        self.expiry = None
        self.recent = deque(maxlen=300)
        self.pending = {}
        self.seen = deque(maxlen=600)
        self.timer = None

    def record(self, event, remember, stats, now=None):
        interaction_prompt(event)
        uid, duration = event.get("id"), event.get("duration", 0)
        replaces = event.get("replaces", [])
        if (event["gesture"] == "hold" and (event["part"] != "head" or duration == 0)
                or not isinstance(uid, str) or not re.fullmatch(r"[a-zA-Z0-9-]{1,64}", uid)
                or type(duration) is not int or not 0 <= duration <= 86400000
                or not isinstance(replaces, list) or len(replaces) > {"tap":0, "hold":0, "double":1, "rapid":3}[event["gesture"]]
                or not all(isinstance(i, str) and len(i) <= 64 for i in replaces)):
            raise ValueError("无效的 Live2D 互动")
        now = now or datetime.now()
        item = {k: event[k] for k in ("id", "part", "gesture", "reaction")}
        item.update(at=now, duration=duration if item["gesture"] == "hold" else 0,
                    thinking=event.get("thinking") is True, waking=event.get("waking") is True)
        with self.lock:
            if not (remember or stats) or uid in self.seen:
                return
            self.seen.append(uid)
            for key in replaces:
                old = self.pending.pop(key, None)
                if old:
                    item["waking"] |= old["waking"]
                    item["thinking"] |= old["thinking"]
            if remember:
                self._expire(now)
                for old in list(self.recent)[-4:]:
                    if old["id"] in replaces:
                        item["waking"] |= old["waking"]
                        item["thinking"] |= old["thinking"]
                        self.recent.remove(old)
                self.recent.append(item)
                if not self.expiry:
                    self._schedule_expiry()
            if stats:
                self.pending[uid] = dict(item)
                # Wait out the 2.5 s rapid-tap window before committing single clicks.
                if self.timer is None:
                    self._schedule()

    def _schedule_expiry(self):
        delay = (self.recent[0]["at"] + timedelta(minutes=30) - datetime.now()).total_seconds()
        self.expiry = Timer(max(1, delay), self._expire_idle)
        self.expiry.daemon = True
        self.expiry.start()

    def _expire_idle(self):
        with self.lock:
            self._expire(datetime.now())
            self.expiry = None
            if self.recent:
                self._schedule_expiry()

    def _schedule(self):
        self.timer = Timer(2.7, self.flush, args=(False,))
        self.timer.daemon = True
        self.timer.start()

    def flush(self, force=True):
        # Never hold the chat memory lock while SQLite is waiting on another writer.
        with self.writer:
            with self.lock:
                if self.timer:
                    self.timer.cancel()
                    self.timer = None
                cutoff = datetime.now() - timedelta(seconds=2.5)
                ready = [e for e in self.pending.values() if force or e["at"] <= cutoff]
                for e in ready:
                    self.pending.pop(e["id"], None)
                if self.pending and not force:
                    self._schedule()
            if ready:
                try:
                    self.storage().record_touches(ready)
                except Exception:
                    logging.exception("Live2D 互动统计写入失败")
                    if force:
                        raise
                    with self.lock:
                        self.pending = {**{e["id"]: e for e in ready}, **self.pending}
                        if self.timer is None:
                            self._schedule()

    def clear_memory(self):
        with self.lock:
            self.recent.clear()
            if self.expiry:
                self.expiry.cancel()
                self.expiry = None

    def clear_all(self):
        with self.writer, self.lock:
            if self.timer:
                self.timer.cancel()
                self.timer = None
            self.pending.clear()
            self.clear_memory()
            self.storage().clear_touches()

    def _expire(self, now):
        while self.recent and now - self.recent[0]["at"] >= timedelta(minutes=30):
            self.recent.popleft()

    def remember_reply(self, uid, text):
        with self.lock:
            for e in reversed(self.recent):
                if e["id"] == uid:
                    e["reply"] = text
                    break

    def context(self, question="", now=None, *, exclude=None):
        if exclude is None and (not QUERY.search(question) or re.search(r"脚本|源代码|编程|写代码|接口文档", question)):
            return ""
        now = now or datetime.now()
        with self.lock:
            self._expire(now)
            events = [dict(e) for e in self.recent if e["id"] != exclude]
        if exclude is not None:
            events = [e for e in events if now - e["at"] < timedelta(minutes=5)]
        if not events:
            return ""
        counts = Counter(PARTS[e["part"]] for e in events)
        lines = ["【近期 Live2D 鼠标互动】仅限桌面角色，不是摄像头观察。按部位合计：" +
                 "、".join(f"{part}{n}次" for part, n in counts.items())]
        fast = sum(now - e["at"] <= timedelta(seconds=10) for e in events)
        if fast:
            lines.append(f"最近10秒内有{fast}次有效互动。")
        for e in events[-10:]:
            detail = f"{e['at']:%H:%M:%S} 用户{GESTURES[e['gesture']]}{PARTS[e['part']]}"
            if e["duration"]:
                detail += f"{e['duration']/1000:.1f}秒"
            if e["thinking"]:
                detail += "（莲心正在思考）"
            if e["waking"]:
                detail += "（刚被唤醒）"
            lines.append(detail + "，反应：" + REACTIONS[e["reaction"]])
        if exclude is not None:
            replies = [e["reply"] for e in events if e.get("reply")][-5:]
            if replies:
                lines.append("避免复述刚说过的话：" + " / ".join(replies))
        return "\n".join(lines)
