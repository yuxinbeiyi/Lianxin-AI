"""
微信本地直连 worker —— 莲心微信通道（阶段 1：私聊 + 群聊收发）。

架构：
    PC 微信客户端（小号）
       ↓ 只读解密本地数据库 / UIA 发送
    wechatauto 通道层（顶层包 wechatauto）
       ↓ 新消息事件
    WeChatLocalWorker（本文件）
       ↓ 触发判定 / 去重 / 风控 / 节奏
    通用模型（阶段 1）/ 莲心 AgentCore（阶段 3）
       ↓ 回复文本
    wechatauto.quick_send → 微信窗口

接口与 WeChatBridgeWorker 保持一致，便于 api_server.py 的 WeChatBridgeRuntime 托管：
    start_bridge() / stop_bridge() / is_running() / reload_config()
    信号 log_message(str) / connection_changed(bool)
    属性 last_error / stats

阶段 1 状态：群聊原生 @ 触发 + 私聊（按 private_scope 开关），纯文本，
             通用模型调用；去重、基础风控、节奏已接线。阶段 2/3 继续增强。
"""

import hashlib
import json
import logging
import os
import random
import re
import threading
import time
import urllib.error
import urllib.request
from collections import defaultdict, deque
from pathlib import Path
from typing import Optional

from PyQt5.QtCore import QObject, pyqtSignal

from config import get_wechat_timing_config, get_wechat_bridge_config, get_api_config

logger = logging.getLogger("WeChatLocal")

ROOT = Path(__file__).resolve().parent.parent
RUNTIME_DIR = ROOT / ".wechat-local"
SESSION_MAP_PATH = ROOT / "memory" / "wechat_session_map.json"

# UIA 单实例互斥名（与独立 WeChatAlive 共用，防止两进程抢微信窗口）
WECHAT_MUTEX = "Local\\WeChatAliveBot_f7b91d2c"


# -------------------- 工具函数 --------------------

def _text(value) -> str:
    if isinstance(value, bytes):
        return value.decode("utf-8", errors="ignore")
    return value if isinstance(value, str) else ""


def _strip_group_sender_prefix(text: str) -> str:
    return re.sub(r"^(?:wxid_[0-9A-Za-z_-]+|[^:\r\n]+@chatroom):\s*", "", text, count=1)


def _is_group(username: str) -> bool:
    return bool(username) and username.endswith("@chatroom")


def _normalize_base_url(url: str) -> str:
    """规范化 OpenAI 兼容接口地址，确保以 /v1 结尾。"""
    url = (url or "").strip().rstrip("/")
    if not url:
        return ""
    if url.endswith("/v1") or url.endswith("/chat/completions"):
        return url
    return url + "/v1"


def _atomic_write_json(path: Path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
    os.replace(tmp, path)


def _answer_fingerprint(text: str) -> str:
    """回复内容的稳定指纹（忽略首尾空白与换行差异），用于识别自己发出的消息。"""
    normalized = re.sub(r"\s+", "", text or "")
    return hashlib.sha256(normalized.encode("utf-8", errors="ignore")).hexdigest()


class _SimpleSendResponse:
    """轻量发送结果，兼容底层 WxResponse 的 .is_success / .get() 用法。"""
    def __init__(self, ok: bool, text: str = "", message: str = ""):
        self.is_success = bool(ok)
        self._text = text or ""
        self._message = message or ("消息已发送" if ok else "发送失败")

    def get(self, key, default=None):
        if key == "content":
            return self._text
        if key in ("message", "msg", "error"):
            return self._message
        return default


def _read_json(path: Path, default):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return default


class _AllGroupListenerBase:
    """占位基类：实际在运行时替换为 wechatauto.db.Listener。"""
    pass


def _make_group_listener_class(base):
    """工厂：基于 wechatauto.db.Listener 生成带群发现能力的监听器类。"""
    class _AllGroupListener(base):
        def __init__(self, db, cb, names, **kw):
            super().__init__(db, **kw)
            self._cb = cb
            self._names = names
            self._next_discovery = 0.0

        def discover_groups(self):
            candidates = {}
            for read in (self.db.get_groups, lambda: self.db.get_sessions(limit=500), self.db.list_message_chats):
                try:
                    rows = read()
                except Exception:
                    continue
                for row in rows:
                    username = str(row.get("username") or "")
                    if not _is_group(username):
                        continue
                    name = str(row.get("name") or "")
                    candidates[username] = name or candidates.get(username, "")
            for username, name in candidates.items():
                if name and not name.endswith("@chatroom"):
                    self._names[username] = name
                if username not in self._callbacks:
                    try:
                        self.add_listener(username, self._cb)
                    except Exception:
                        try:
                            self.remove_listener(username, self._cb)
                        except Exception:
                            pass

        def _poll_once(self):
            now = time.monotonic()
            if now >= self._next_discovery:
                self._next_discovery = now + 5.0
                self.discover_groups()
            super()._poll_once()

    return _AllGroupListener


class WeChatLocalWorker(QObject):
    """本地微信直连 worker。"""

    log_message = pyqtSignal(str)
    connection_changed = pyqtSignal(bool)

    def __init__(self, callback_callback=None):
        super().__init__()
        self._running = False
        self._thread: Optional[threading.Thread] = None
        self._stop_event = threading.Event()
        self._lock = threading.Lock()
        self._send_lock = threading.Lock()
        self.last_error = ""
        self._callback = callback_callback

        # 底层对象
        self._db = None
        self._listener = None
        self._self_info: dict = {}
        self._group_names: dict = {}
        self._kernel32 = None
        self._mutex_handle = None

        # 状态统计
        self.stats = {
            "listening_groups": 0, "listening_private": 0,
            "messages_seen": 0, "mentions_handled": 0,
            "replies_sent": 0, "errors": 0,
        }

        # 去重
        self._claimed_path = RUNTIME_DIR / "claimed_messages.json"
        self._outbound_path = RUNTIME_DIR / "sent_answer_fingerprints.json"
        self._claimed = set(_read_json(self._claimed_path, []))
        # 自己已发送回复的内容指纹 -> 时间戳。用于拦截"自己发的消息被当成新消息"
        # （微信 4.x 私聊里自己 sender_id=1 而非旧版的 2，仅靠 sender_id 判断不可靠）
        self._outbound: dict = {}
        try:
            _saved = _read_json(self._outbound_path, {})
            if isinstance(_saved, dict):
                self._outbound = {str(k): float(v) for k, v in _saved.items()}
        except Exception:
            self._outbound = {}

        # 会话历史（短期上下文）
        self._histories = defaultdict(lambda: deque(maxlen=8))
        self._context_rounds = 4
        # wxid -> 显示昵称缓存（智能发送时判断是否当前会话，避免重复查库）
        self._display_name_cache: dict = {}

        # 计数/频率
        self._daily_counts: dict = {}
        self._group_daily_counts: dict = {}
        self._daily_date = time.localtime().tm_yday
        self._last_reply: dict = {}
        self._last_global_send = 0.0

        self.reload_config()

    def _log(self, msg: str):
        logger.info(msg)
        try:
            self.log_message.emit(msg)
        except Exception:
            pass

    # ==================== 配置 ====================
    def reload_config(self):
        """重新加载配置（面板保存后调用）。"""
        try:
            timing = get_wechat_timing_config()
            bridge = get_wechat_bridge_config()
            api = get_api_config()
        except Exception as exc:
            self._log(f"[微信本地] 读取配置失败：{exc}")
            return

        self._think_delay = (float(timing.get("think_delay_min", 1)), float(timing.get("think_delay_max", 3)))
        self._min_reply_interval = float(timing.get("min_reply_interval", 1))
        self._segment_threshold = (int(timing.get("segment_threshold_min", 200)), int(timing.get("segment_threshold_max", 400)))
        self._global_send_interval = (float(timing.get("global_send_interval_min", 1)), float(timing.get("global_send_interval_max", 2)))
        self._limit_enabled = bool(timing.get("limit_enabled", True))
        self._daily_limit_other = int(timing.get("daily_limit_other", 10))
        self._per_group_daily_limit = int(timing.get("per_group_daily_limit", 90))
        self._block_links = bool(timing.get("block_links", True))

        self._owner_id = str(bridge.get("owner_id", "") or "")
        self._allowed = set(bridge.get("allowed_senders", []) or [])
        self._allowed_rooms = set(bridge.get("allowed_rooms", []) or [])
        self._private_scope = str(bridge.get("private_scope", "whitelist") or "whitelist")
        self._group_reply_scope = str(bridge.get("group_reply_scope", "all_groups") or "all_groups")

        # 通用模型（阶段 1）；base_url 规范化补 /v1
        self._api_key = str(api.get("api_key", "") or "")
        self._api_base = _normalize_base_url(str(api.get("base_url", "") or ""))
        self._model = str(api.get("model", "") or "")

        # owner 始终在私聊允许集合内
        if self._owner_id:
            self._allowed.add(self._owner_id)

        self._log("[微信本地] 配置已加载")

    # ==================== 自己发送消息的识别 ====================
    def _is_own_message(self, conversation: str, content: str, message: dict) -> bool:
        """判断一条新消息是否是我方（莲心）自己发出的。

        微信 4.x 的 real_sender_id 语义与旧版不同：本机私聊/群里自己=1、
        大号=5、其他人=6/7，旧的 `sender_id==2` 判断完全失效。
        这里用两层可靠信号，不依赖 sender_id 的具体数字：

          1) outbound 内容指纹：发送回复前登记，收到相同内容即判定为自己发的；
          2) sender_username/昵称兜底：若解析出的发送者 nickname 就是自己昵称。
        """
        # 1) 内容指纹命中（最可靠，覆盖私聊与群聊）
        fp = _answer_fingerprint(content)
        now = time.time()
        with self._lock:
            ts = self._outbound.get(fp)
            if ts is not None and now - ts < 600:  # 10 分钟内有效
                return True

        # 2) 昵称兜底：发送者昵称等于自己昵称
        self_nick = str(self._self_info.get("nick_name") or "")
        sender_name = str(message.get("sender_username") or "")
        if self_nick and sender_name and sender_name == self_nick:
            return True

        # 3) 兼容旧版：sender_id==2 仍是自己（旧微信）
        try:
            if int(message.get("sender_id") or 0) == 2:
                return True
        except (TypeError, ValueError):
            pass

        return False

    def _remember_outbound(self, text: str):
        """发送成功后登记回复指纹，防止自己的回复被当成新消息再次处理。"""
        fp = _answer_fingerprint(text)
        now = time.time()
        with self._lock:
            # 清理 10 分钟前的旧指纹
            expired = [k for k, v in self._outbound.items() if now - v >= 600]
            for k in expired:
                self._outbound.pop(k, None)
            self._outbound[fp] = now
            snapshot = dict(self._outbound)
        try:
            _atomic_write_json(self._outbound_path, snapshot)
        except Exception:
            pass

    def _smart_send(self, text: str, target: str):
        """智能发送：当前微信窗口已是目标会话时，跳过搜索直接输入发送。

        背景：底层 `quick_send()` 每次新建 WeChatGUI 实例，`_current_chat` 永远
        为 None，导致每发一条都要重新走「搜索栏→点选联系人→点输入框」的完整
        流程，非常冗余。这里在发送前先读取微信当前会话昵称，与目标比对：
          - 一致（例如连续私聊同一个人）：用 UIA 直接粘贴+回车，只操作输入框；
          - 不一致（换了会话/群聊/读不到）：回退到底层完整 quick_send 流程。

        Args:
            text: 要发送的文本
            target: 目标会话标识（私聊是 wxid，群聊是群名）
        Returns:
            带 .is_success 与 .get('message') 的响应对象（兼容底层用法）
        """
        import wechatauto as wt
        try:
            from wechatauto.uia_driver import WeChatUIA

            # 目标显示名：群聊直接是群名；私聊 wxid 需解析为昵称/备注
            want_name = str(target or "")
            if want_name and not _is_group(want_name) and want_name.startswith("wxid_"):
                cached = self._display_name_cache.get(want_name)
                if not cached:
                    try:
                        if self._db is not None:
                            hits = self._db.search_contact(want_name)
                            if hits:
                                cached = (hits[0].get("remark") or hits[0].get("nick_name") or "")
                    except Exception:
                        cached = ""
                    self._display_name_cache[want_name] = cached or want_name
                want_name = cached or want_name

            uia = WeChatUIA()
            if uia.ensure_window():
                current = uia.current_chat()
                # 当前会话就是目标：只操作输入框，不搜索、不重开会话
                if current and want_name and (current == want_name or want_name in current or current in want_name):
                    if uia.send_text(text):
                        self._log(f"[微信本地] 复用当前会话直接发送：{current}")
                        return _SimpleSendResponse(True, text)
        except Exception:
            pass  # 任何异常都回退到底层完整流程

        # 回退：底层完整发送（打开会话/输入/发送，带重试）
        return wt.quick_send(text, target, verify=False)

    # ==================== 生命周期 ====================
    def _acquire_mutex(self):
        try:
            import ctypes
            self._kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
            fn = self._kernel32.CreateMutexW
            fn.argtypes = (ctypes.c_void_p, ctypes.c_bool, ctypes.c_wchar_p)
            fn.restype = ctypes.c_void_p
            handle = fn(None, False, WECHAT_MUTEX)
            if not handle or ctypes.get_last_error() == 183:
                if handle:
                    self._kernel32.CloseHandle(ctypes.c_void_p(handle))
                return None
            return handle
        except Exception as exc:
            self._log(f"[微信本地] 互斥检测跳过：{exc}")
            return None

    def _release_mutex(self):
        if self._mutex_handle and self._kernel32:
            try:
                self._kernel32.CloseHandle(ctypes.c_void_p(self._mutex_handle))
            except Exception:
                pass
            self._mutex_handle = None

    def start_bridge(self):
        with self._lock:
            if self._running:
                self._log("[微信本地] 已经在运行了")
                return
            self.last_error = ""
            self._mutex_handle = self._acquire_mutex()
            if self._mutex_handle is None:
                msg = "检测到独立 WeChatAlive 正在运行（抢占微信窗口），请先停止它再启动莲心微信通道"
                self.last_error = msg
                self._log(f"[微信本地] {msg}")
                self.connection_changed.emit(False)
                return
            self._running = True
            self._stop_event.clear()
            self._thread = threading.Thread(target=self._run, daemon=True, name="wechat-local-worker")
            self._thread.start()
        self._log("[微信本地] 正在连接微信客户端…")

    def stop_bridge(self):
        with self._lock:
            self._running = False
            self._stop_event.set()
            thread = self._thread
            listener = self._listener
        if listener:
            try:
                listener.stop()
            except Exception:
                pass
        if thread and thread.is_alive():
            thread.join(timeout=8.0)
        self._release_mutex()
        with self._lock:
            self._thread = None
            self._listener = None
        self.connection_changed.emit(False)
        self._log("[微信本地] 已停止")

    def is_running(self) -> bool:
        return self._running

    # ==================== 主循环 ====================
    def _run(self):
        try:
            import wechatauto as wt
            from wechatauto.db import WeChatDB, Listener as BaseListener

            # 构建数据库
            key_dir = RUNTIME_DIR / "keys"
            key_dir.mkdir(parents=True, exist_ok=True)
            os.environ["WECHATAUTO_KEYS_DIR"] = str(key_dir)
            self._db = WeChatDB(
                workdir=str(RUNTIME_DIR / "db-cache"),
                keys_file=str(RUNTIME_DIR / "db-cache" / "keys.json"),
            )
            self._self_info = self._db.get_self_info()
            wxid = self._self_info.get("username", "")
            nick = self._self_info.get("nick_name", "") or "莲心"
            self._log(f"[微信本地] 已连接：{nick}（{wxid or '未知 wxid'}）")

            # 群监听（原生 @ 触发）
            GroupListener = _make_group_listener_class(BaseListener)
            listener = GroupListener(
                self._db, self._on_message, self._group_names,
                interval=1.0,
                watermark_file=str(RUNTIME_DIR / "listener_watermark.json"),
                max_retries=0,
            )
            listener.discover_groups()

            # 私聊监听：owner + 白名单联系人
            private_targets = set(self._allowed)
            for target in private_targets:
                if target and not _is_group(target):
                    try:
                        listener.add_listener(target, self._on_message)
                    except Exception as exc:
                        self._log(f"[微信本地] 私聊监听添加失败 {target}: {exc}")

            # 启动底层轮询线程（关键：不调用 start() 则 _poll_once 永不执行，收不到任何消息）
            listener.start()

            self._listener = listener
            self.connection_changed.emit(True)
            self._refresh_stats()
            self._log(f"[微信本地] 监听已启动：{self.stats['listening_groups']} 群 / {self.stats['listening_private']} 私聊")

            while not self._stop_event.wait(1.0):
                self._refresh_stats()

        except Exception as exc:
            self.last_error = str(exc)[:300]
            self.stats["errors"] += 1
            self._log(f"[微信本地] 运行异常：{exc}")
        finally:
            with self._lock:
                self._running = False
            self.connection_changed.emit(False)

    def _refresh_stats(self):
        try:
            self.stats["listening_groups"] = sum(1 for u in (self._listener._callbacks if self._listener else {}) if _is_group(u))
            self.stats["listening_private"] = sum(1 for u in (self._listener._callbacks if self._listener else {}) if not _is_group(u))
        except Exception:
            pass

    # ==================== 消息处理 ====================
    def _on_message(self, message: dict, _listener):
        conversation = str(message.get("username") or "")
        group = _is_group(conversation)
        if not conversation:
            return

        # 只处理文本
        if message.get("type") not in (None, "文本", "Text"):
            return

        content = _text(message.get("content")).strip()
        if not content:
            return

        # 忽略自己发的消息（微信 4.x 私聊里自己 sender_id=1，不能只看 ==2）
        if self._is_own_message(conversation, content, message):
            return

        self.stats["messages_seen"] += 1

        if group:
            # 群：检查白名单群
            if self._group_reply_scope == "selected" and conversation not in self._allowed_rooms:
                return
            # 群：必须原生 @ 小号
            nick = str(self._self_info.get("nick_name") or "")
            visible = bool(nick and ("@" + nick + "\u2005") in content)
            if not visible:
                return
            prompt = content.replace("@" + nick, "", 1).lstrip(" \t\u2005,:：，")
            if not prompt:
                return
            self.stats["mentions_handled"] += 1
            session_key = f"group:{conversation}:{message.get('sender_username') or message.get('sender_id')}"
            target = self._group_names.get(conversation) or conversation
            is_owner = str(message.get("sender_username") or "") == self._owner_id
        else:
            # 私聊：按 private_scope 判定
            if self._private_scope == "whitelist" and conversation not in self._allowed:
                return
            prompt = content
            session_key = f"private:{conversation}"
            target = conversation
            is_owner = conversation == self._owner_id

        # 去重
        identity = "|".join([conversation, str(message.get("sender_username") or ""),
                             str(message.get("create_time") or ""), str(message.get("sort_seq") or ""), prompt])
        fingerprint = hashlib.sha256(identity.encode("utf-8", errors="ignore")).hexdigest()
        with self._lock:
            if fingerprint in self._claimed:
                return
            self._claimed.add(fingerprint)
            if len(self._claimed) > 1000:
                self._claimed = set(list(self._claimed)[-1000:])
            try:
                _atomic_write_json(self._claimed_path, list(self._claimed))
            except Exception:
                pass  # 持久化失败不影响内存去重

        # 频率限制（owner 豁免）
        if not is_owner:
            if self._limit_enabled:
                count = self._daily_counts.get(session_key, 0)
                if count >= self._daily_limit_other:
                    return
            if group and self._group_daily_counts.get(conversation, 0) >= self._per_group_daily_limit:
                return
            last = self._last_reply.get(session_key, 0.0)
            if time.time() - last < self._min_reply_interval:
                return

        # 思考延迟
        delay = random.uniform(*self._think_delay)
        if self._stop_event.wait(delay):
            return

        try:
            # 调用模型（阶段 1 通用模型，阶段 3 换 AgentCore）
            answer = self._ask_model(prompt, session_key)
            if not answer:
                return

            # 链接过滤
            if self._block_links:
                lines = [ln for ln in answer.splitlines()
                         if not any(x in ln for x in ("http://", "https://", "www."))]
                answer = "\n".join(lines).strip()
            if not answer:
                return

            # 分段
            segments = self._split_segments(answer)

            # 发送前先登记所有分段指纹（关键：避免发送与监听读回之间的竞态窗口，
            # 否则自己刚发出的回复可能在处理指纹登记前就被当成新消息再次触发）
            for seg in segments:
                self._remember_outbound(seg)

            # 发送（带全局节流）
            import wechatauto as wt
            with self._send_lock:
                for seg in segments:
                    if self._stop_event.is_set():
                        return
                    gap = random.uniform(*self._global_send_interval)
                    if self._last_global_send:
                        elapsed = time.time() - self._last_global_send
                        if elapsed < gap:
                            self._stop_event.wait(gap - elapsed)
                    # 智能发送：当前窗口已是目标会话时只点输入框，不再重新搜索
                    result = self._smart_send(seg, target)
                    self._last_global_send = time.time()
                    if not result.is_success:
                        raise RuntimeError(f"发送失败：{result.get('message')}")
                    # 登记自己发出的每段回复指纹：微信 4.x 私聊里自己 sender_id=1，
                    # 监听会把自己的回复当新消息推回，靠指纹拦截避免无限自回复
                    self._remember_outbound(seg)

            # 更新计数
            self._daily_counts[session_key] = self._daily_counts.get(session_key, 0) + 1
            if group:
                self._group_daily_counts[conversation] = self._group_daily_counts.get(conversation, 0) + 1
            self._last_reply[session_key] = time.time()
            self._histories[session_key].append({"role": "user", "content": prompt})
            self._histories[session_key].append({"role": "assistant", "content": answer})
            self.stats["replies_sent"] += 1
            self._log(f"[微信本地] 已回复{'群' if group else '私聊'}：{target}")

        except Exception as exc:
            self.stats["errors"] += 1
            self._log(f"[微信本地] 处理消息失败：{exc}")

    # ==================== 模型调用 ====================
    def _ask_model(self, prompt: str, session_key: str) -> str:
        if not self._api_key or not self._api_base or not self._model:
            raise RuntimeError("聊天 API 未配置（api_key/base_url/model）")
        messages = [
            {"role": "system", "content": "你是微信里的小助手莲心。说话简短、自然、友好，像熟人聊天。一般不超过两三句话，不用客服腔，不说自己是AI助手。"},
        ]
        messages.extend(list(self._histories.get(session_key, [])))
        messages.append({"role": "user", "content": prompt})
        body = json.dumps({
            "model": self._model,
            "messages": messages,
            "temperature": 0.7,
        }, ensure_ascii=False).encode("utf-8")
        req = urllib.request.Request(
            self._api_base.rstrip("/") + "/chat/completions",
            data=body, method="POST",
            headers={"Authorization": "Bearer " + self._api_key, "Content-Type": "application/json"},
        )
        try:
            with urllib.request.urlopen(req, timeout=60) as resp:
                payload = json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            detail = exc.read().decode("utf-8", errors="replace")[:200]
            raise RuntimeError(f"模型接口 HTTP {exc.code}: {detail}") from exc
        return str(payload["choices"][0]["message"]["content"]).strip()

    def _split_segments(self, answer: str):
        threshold = random.randint(*self._segment_threshold)
        if len(answer) <= threshold:
            return [answer]
        segments, current = [], ""
        for token in re.split(r"(\s+)", answer):
            if len(current) + len(token) > threshold and current.strip():
                segments.append(current.strip())
                current = ""
            current += token
        if current.strip():
            segments.append(current.strip())
        return segments or [answer]
