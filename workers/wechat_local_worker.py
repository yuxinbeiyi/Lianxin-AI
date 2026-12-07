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

接口由 api_server.py 的 WeChatBridgeRuntime 托管：
    start_bridge() / stop_bridge() / is_running() / reload_config()
    信号 log_message(str) / connection_changed(bool)
    属性 last_error / stats
（旧 webhook 通道 WeChatBridgeWorker 已删除，owner 分级逻辑迁至 wechat_owner_agent.py）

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
from workers.wechat_owner_agent import WeChatAgentMixin, WeChatMessage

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


def _group_sender_wxid(text: str) -> str:
    """从群聊消息的 content 前缀提取真实发送者 wxid。

    微信 4.x 群里 sender_id 是本地数字（1/5/7），真实 wxid 只在 content 里的
    `wxid_xxx:\\n...` 前缀中。用它做 owner 判定和 agent participant_id，
    否则群聊里主人（大号）@ 莲心会被误判成客人，记忆/工具被封锁。
    """
    match = re.match(r"^(wxid_[0-9A-Za-z_-]+)\s*:\s*", str(text or ""))
    return match.group(1) if match else ""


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


class WeChatLocalWorker(WeChatAgentMixin, QObject):
    """本地微信直连 worker。"""

    log_message = pyqtSignal(str)
    connection_changed = pyqtSignal(bool)

    def __init__(self, callback_callback=None):
        super().__init__()
        self._running = False
        self._thread: Optional[threading.Thread] = None
        self._stop_event = threading.Event()
        # 极速回复：仅主人私聊生效，跳过思考延迟/拟态打字/回复间隔/全局发送间隔
        self._fast_reply_enabled = False
        self._lock = threading.Lock()
        self._send_lock = threading.Lock()
        # AgentCore 会话缓存与持久化映射（阶段 3）
        self._agent_lock = threading.Lock()
        self._agents: dict = {}
        self._session_map = self._load_session_map()
        self.agent_scene = "wechat_chat"  # AgentCore 场景（莲心人格场景规则）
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

        # 群聊旁听缓存（群ID -> [{"name", "text"}]）：记录未被 @ 的群消息，
        # 被 @ 回复时一次性注入给模型，让莲心知道刚才群里聊过什么（对齐 QQ 端设计）。
        self._group_context: dict[str, list[dict]] = {}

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
        self._segment_interval = (float(timing.get("segment_interval_min", 3)), float(timing.get("segment_interval_max", 8)))
        # 一次回复最多拆成几条消息：防止模型输出十几行时刷屏，超出部分合并到最后一条
        self._segment_max_count = max(1, int(timing.get("segment_max_count", 5)))
        self._global_send_interval = (float(timing.get("global_send_interval_min", 1)), float(timing.get("global_send_interval_max", 2)))
        # 模拟打字速度（字/分钟）：UIA 整段粘贴无法真逐字上屏，用它在发送前
        # 追加一段与回复长度成正比的"拟态打字耗时"，让节奏更接近真人。
        self._type_speed = (float(timing.get("type_speed_min", 100)), float(timing.get("type_speed_max", 200)))
        self._limit_enabled = bool(timing.get("limit_enabled", True))
        self._daily_limit_other = int(timing.get("daily_limit_other", 10))
        self._per_group_daily_limit = int(timing.get("per_group_daily_limit", 90))
        self._block_links = bool(timing.get("block_links", True))
        # 分段发送开关（对齐 QQ 端）：关闭时整条发出，不再按行/长度切分
        self._segmented_reply_enabled = bool(bridge.get("segmented_reply_enabled", True))
        # 群聊旁听上下文：开关来自 bridge，条数与字数来自 timing
        self._group_context_enabled = bridge.get("group_context_enabled", True) is not False
        self._group_context_limit = max(0, int(timing.get("group_context_limit", 30)))
        self._group_context_char_limit = max(20, int(timing.get("group_context_char_limit", 200)))
        # 跨端参考聊天条数：0 表示关闭跨端上下文
        self._cross_session_context_limit = int(timing.get("cross_session_context_limit", 6))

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

    def set_fast_reply_enabled(self, enabled: bool):
        """启用/关闭主人私聊极速回复（运行期设置，不持久化）。"""
        self._fast_reply_enabled = bool(enabled)
        state = "开启" if self._fast_reply_enabled else "关闭"
        self._log(f"[微信本地] 主人私聊极速回复已{state}")

    def _is_fast_owner_private(self, group: bool, is_owner: bool,
                               conversation: str) -> bool:
        """仅主人私聊适用极速回复。"""
        if not self._fast_reply_enabled or group or not is_owner:
            return False
        return str(conversation) == str(self._owner_id)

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

        # 3) sender_id 兜底（仅私聊）：
        #    本机微信 4.2 私聊里「自己 real_sender_id=1、对方=5」（旧版自己=2），
        #    且 sender_username 解析成数字字符串，昵称兜底失效。私聊会话只监听
        #    owner/白名单，除对方外出现自己的 id 即为自己发出的消息。
        #    群聊不用此判断（群友 id 可能撞号），群聊靠 @ 检查 + 指纹两道防线。
        if not _is_group(conversation):
            try:
                sid = int(message.get("sender_id") or 0)
                if sid in (1, 2):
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
                # UIA 有时会把输入框周边的控件文字粘到会话名后面
                # （例：读到「雨心长按鼠标 语音输入」，实际会话名是「雨心」）。
                # 归一化后：精确相等，或目标是当前名的前缀，即判定为同一会话。
                current_clean = re.sub(r"\s+", "", current or "")
                want_clean = re.sub(r"\s+", "", want_name or "")
                same_chat = bool(
                    current_clean and want_clean
                    and (current_clean == want_clean or current_clean.startswith(want_clean))
                )
                if same_chat:
                    if uia.send_text(text):
                        self._log(f"[微信本地] 复用当前会话直接发送：{current}")
                        return _SimpleSendResponse(True, text)
        except Exception:
            pass  # 任何异常都回退到底层完整流程

        # 回退：底层完整发送（打开会话/输入/发送，带重试）
        return wt.quick_send(text, target, verify=False)

    # ==================== 生命周期 ====================
    @staticmethod
    def _external_wechat_alive_running() -> bool:
        """检测是否真的有【独立】WeChatAlive 进程在运行。

        互斥名与独立版共用，但「互斥锁被占用」并不等于「外部程序在跑」——
        莲心自身上次运行残留的句柄同样会让 CreateMutexW 返回 ERROR_ALREADY_EXISTS。
        这里用进程清单做二次确认，只有确实存在独立的 WeChatAlive 进程才拦截，
        避免自身残留句柄导致误报。
        """
        try:
            import psutil
        except Exception:
            return False
        me = os.getpid()
        try:
            for proc in psutil.process_iter(["pid", "name", "cmdline"]):
                info = proc.info
                if info.get("pid") == me:
                    continue
                name = str(info.get("name") or "").lower()
                # 独立版主程序文件名即 wechat_ai_bot.py，可执行文件名为 WeChatAlive.exe
                if name in ("wechatalive.exe", "wechat_ai_bot.exe"):
                    return True
                argv = info.get("cmdline") or []
                for arg in argv[:2]:  # 只看可执行文件名与主脚本参数，避免子串误伤
                    base = os.path.basename(str(arg)).lower()
                    if base in ("wechat_ai_bot.py", "wechatalive.exe", "wechat_ai_bot.exe"):
                        return True
        except Exception:
            pass
        return False

    def _acquire_mutex(self):
        try:
            import ctypes
            self._kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
            fn = self._kernel32.CreateMutexW
            fn.argtypes = (ctypes.c_void_p, ctypes.c_bool, ctypes.c_wchar_p)
            fn.restype = ctypes.c_void_p
            ctypes.set_last_error(0)
            handle = fn(None, False, WECHAT_MUTEX)
            err = ctypes.get_last_error()
            if not handle:
                return None
            if err == 183:  # ERROR_ALREADY_EXISTS
                # 互斥锁已存在：只有确认真实独立 WeChatAlive 进程在跑才拦截；
                # 否则视为莲心自身残留句柄，忽略并继续（保留句柄以便退出时清理）。
                if self._external_wechat_alive_running():
                    self._kernel32.CloseHandle(ctypes.c_void_p(handle))
                    return None
                self._log("[微信本地] 检测到残留互斥锁，但未发现独立 WeChatAlive 进程，已忽略并继续")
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

    def is_connected(self) -> bool:
        """是否已真正连上微信并开始监听（供 Runtime.status() 查询，避免依赖异步信号）。"""
        return bool(
            self._running
            and self._listener is not None
            and self._self_info.get("username")
        )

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

            # 启动前先跳过历史消息，避免把上次聊过的旧消息（含自己旧回复）当新消息重放
            self._skip_history(listener)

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

    def _skip_history(self, listener):
        """启动时把每个监听会话的水位推进到最新消息，避免重放历史。

        根因：listener 从持久化的 watermark 继续读，重启后会把"上次聊过的旧消息"
        （包括莲心自己上次发的回复）当成新消息重新处理，造成重复回复；自己旧回复
        的指纹已不在内存缓存中，自回复防护拦不住，于是又触发一次慢调用，把真正的新
        消息堵在队列后面。这里在启动监听前先把水位推到各会话最新 seq，从源头跳过。
        """
        skipped = 0
        for user in list(getattr(listener, "_callbacks", {}).keys()):
            try:
                msgs = self._db.get_messages(user, limit=1)
                if not msgs:
                    continue
                latest = int(msgs[0].get("sort_seq") or 0)
                if latest > int(getattr(listener, "_watermark", {}).get(user, 0) or 0):
                    listener._watermark[user] = latest
                    skipped += 1
            except Exception:
                continue
        try:
            listener.save_watermark(force=True)
        except Exception:
            pass
        if skipped:
            self._log(f"[微信本地] 已跳过 {skipped} 个会话的历史消息，只处理启动后的新消息")

    def _refresh_stats(self):
        try:
            self.stats["listening_groups"] = sum(1 for u in (self._listener._callbacks if self._listener else {}) if _is_group(u))
            self.stats["listening_private"] = sum(1 for u in (self._listener._callbacks if self._listener else {}) if not _is_group(u))
        except Exception:
            pass

    # ==================== 群聊旁听上下文 ====================

    def _log_group_context(self, group_id: str, name: str, text: str):
        """记录一条未被 @ 的群消息到旁听缓存。"""
        if not self.__dict__.get("_group_context_enabled", True):
            return
        limit = self.__dict__.get("_group_context_limit", 30)
        if limit <= 0:
            return
        char_limit = self.__dict__.get("_group_context_char_limit", 200)
        ctx = self._group_context.setdefault(group_id, [])
        ctx.append({"name": name, "text": text[:char_limit]})
        if len(ctx) > limit:
            ctx[:] = ctx[-limit:]

    def _build_group_context(self, group_id: str) -> str:
        """构造近期群聊背景文本，被 @ 回复时注入到 prompt 前。"""
        if not self.__dict__.get("_group_context_enabled", True):
            return ""
        msgs = self._group_context.get(group_id, [])
        if not msgs:
            return ""
        parts = ["[近期群聊背景——这些是刚才群里发生过的对话，不是本次提问]"]
        for m in msgs:
            parts.append(f"[{m['name']}]: {m['text']}")
        return "\n".join(parts)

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

        # 群聊真实发送者 wxid（藏在 content 前缀里），私聊恒为空
        group_sender_wxid = ""

        if group:
            # 群：检查白名单群
            if self._group_reply_scope == "selected" and conversation not in self._allowed_rooms:
                return
            # 群：必须原生 @ 小号
            nick = str(self._self_info.get("nick_name") or "")
            visible = bool(nick and ("@" + nick + "\u2005") in content)
            if not visible:
                # 未被 @ 的群消息记入旁听缓存（对齐 QQ 端），供被 @ 时注入上下文
                speaker_wxid = _group_sender_wxid(content)
                overheard = _strip_group_sender_prefix(content).strip()
                if overheard:
                    self._log_group_context(
                        conversation,
                        self._sender_display_name(speaker_wxid, fallback="群友") if speaker_wxid else "群友",
                        overheard,
                    )
                return
            # 群聊 content 带真实 wxid 前缀（wxid_xxx:\n@莲心AI ...），
            # 必须先解析出 wxid 用于 owner 判定，再把前缀剥离后作为 prompt。
            group_sender_wxid = _group_sender_wxid(content)
            prompt = _strip_group_sender_prefix(content)
            prompt = prompt.replace("@" + nick, "", 1).lstrip(" \t\u2005,:：，")
            if not prompt:
                return
            # 群聊上下文注入：把未 @ 期间的旁听内容一次性注入，让 AI 知道刚才群里聊了什么
            bg = self._build_group_context(conversation)
            if bg:
                prompt = f"{bg}\n---\n{prompt}"
                self._log(f"[上下文] [群:{conversation}] 注入旁听背景 ({len(self._group_context.get(conversation, []))} 条)")
            self.stats["mentions_handled"] += 1
            sender_key = group_sender_wxid or str(message.get("sender_username") or message.get("sender_id"))
            session_key = f"group:{conversation}:{sender_key}"
            target = self._group_names.get(conversation) or conversation
            # 群聊里大号（主人）@ 时，真实 wxid 藏在 content 前缀里，
            # sender_username 只是本地数字；用解析出的 wxid 判 owner，
            # 否则群聊里主人也被当客人 → 记忆/工具被封锁。
            is_owner = group_sender_wxid == self._owner_id if group_sender_wxid else (
                str(message.get("sender_username") or "") == self._owner_id
            )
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

        fast_reply = self._is_fast_owner_private(group, is_owner, conversation)

        # 思考延迟（极速回复跳过）
        delay = 0.0 if fast_reply else random.uniform(*self._think_delay)
        if delay and self._stop_event.wait(delay):
            return

        try:
            # 生成回复（阶段 3：莲心 AgentCore，带人格/长期记忆/情感/工具）
            ctx = {
                "session_key": session_key,
                "group": group,
                "conversation": conversation,
                "sender_id": str(message.get("sender_username") or message.get("sender_id") or ""),
                "group_sender_wxid": group_sender_wxid,
                # 私聊用会话对象 wxid、群聊用 content 前缀里的真实 wxid 查通讯录，
                # 才能显示「雨心」而不是数字 ID/「朋友」。
                "sender_name": self._sender_display_name(
                    (conversation if not group else (group_sender_wxid or str(message.get("sender_username") or message.get("sender_id") or ""))),
                    fallback="群友" if group else "朋友",
                ),
                "is_owner": is_owner,
            }
            answer = self._ask_model(prompt, ctx)
            if not answer:
                return

            # 链接过滤
            if self._block_links:
                lines = [ln for ln in answer.splitlines()
                         if not any(x in ln for x in ("http://", "https://", "www."))]
                answer = "\n".join(lines).strip()
            if not answer:
                return

            # 分段（对齐 QQ 端开关：关闭时整条发出）
            segments = self._split_segments(answer) if self._segmented_reply_enabled else [answer]

            # 拟态打字耗时：按模拟打字速度等待一小段，让回复不像机器人秒回。
            # 多段时只按「第一条消息」的长度等待 —— 真人也是先打完第一段才发，
            # 后续段落由段间间隔（segment_interval）承担拟态节奏。
            typing_pause = 0.0 if fast_reply else self._typing_pause(segments[0] if segments else answer)
            if typing_pause and self._stop_event.wait(typing_pause):
                return

            # 发送前先登记所有分段指纹（关键：避免发送与监听读回之间的竞态窗口，
            # 否则自己刚发出的回复可能在处理指纹登记前就被当成新消息再次触发）
            for seg in segments:
                self._remember_outbound(seg)

            # 发送（带全局节流 + 段间间隔）
            import wechatauto as wt
            with self._send_lock:
                for idx, seg in enumerate(segments):
                    if self._stop_event.is_set():
                        return
                    # 段与段之间插入独立的段间间隔（第一段不等待；极速回复跳过）
                    if idx > 0 and not fast_reply:
                        seg_gap = random.uniform(*self._segment_interval)
                        if self._stop_event.wait(seg_gap):
                            return
                    gap = 0.0 if fast_reply else random.uniform(*self._global_send_interval)
                    if self._last_global_send and gap > 0:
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
    def _ask_model_legacy(self, prompt: str, session_key: str) -> str:
        """阶段 1 的通用模型直调，保留为 AgentCore 异常时的回退。"""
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

    def _ask_model(self, prompt: str, ctx: dict) -> str:
        """阶段 3：用莲心 AgentCore 生成回复（人格 / 长期记忆 / 情感 / 工具）。

        每个微信会话映射到独立的 AgentCore（带 session_id 持久化），
        owner 全能力、其他人由 AgentCore 内部 guest 白名单限制工具。
        AgentCore 异常时回退到阶段 1 的通用模型，保证微信链路不中断。
        """
        session_key = ctx["session_key"]
        # 微信 4.x 的 sender_username 是本地数字 ID（如 "5"），不是 wxid。
        # 私聊用会话对象 conversation、群聊用 content 前缀解析出的真实 wxid，
        # 让 participant_id 与 owner_id 对齐，agent 二次 owner 判定、跨端记忆归属都正确。
        agent_sender_id = ctx["conversation"] if not ctx["group"] else (
            ctx.get("group_sender_wxid") or ctx["sender_id"]
        )
        msg = WeChatMessage(
            msg_id=0,
            room_id=ctx["conversation"] if ctx["group"] else "",
            sender_id=agent_sender_id,
            sender_name=ctx["sender_name"],
            content=prompt,
            is_at=bool(ctx["group"]),
            timestamp=int(time.time()),
        )
        # 微信场景提示：让 AI 知道在跟谁聊、在哪种会话里
        scope_note = (
            f"【微信群聊】对方「{ctx['sender_name']}」在群里 @ 你说话，其他人也能看到回复。"
            if ctx["group"] else
            f"【微信私聊】对方是「{ctx['sender_name']}」。"
        )
        user_desc = (
            f"{scope_note}\n"
            f"这是通过微信本地直连通道接入的对话。用简短、自然、像真人的语气回复，"
            f"一般 1-3 句话；不要用客服腔，不要说自己是 AI 助手。"
            + ("" if ctx["is_owner"] else "\n对方不是主人，注意保护主人隐私，不透露主人身份与你们的私聊内容。")
        )
        try:
            # 把 worker 层已按会话对象判定的 owner 结果传给 agent，避免 agent 内部
            # 用本地数字 sender_id 二次判定把主人降级成客人（工具/记忆被封锁）。
            agent = self._get_or_create_agent(
                msg, session_key, user_desc, is_owner_override=bool(ctx["is_owner"]),
            )
            answer = agent.chat(prompt)
            answer = str(answer or "").strip()
            if not answer:
                raise RuntimeError("AgentCore 返回空回复")
            return answer
        except Exception as exc:
            self._log(f"[微信本地] AgentCore 调用失败，回退通用模型：{exc}")
            return self._ask_model_legacy(prompt, session_key)

    def _sender_display_name(self, sender_id: str, fallback: str = "") -> str:
        """按 wxid 从通讯录查昵称/备注（带缓存），查不到回退到短 ID。"""
        if not sender_id:
            return fallback or "朋友"
        if sender_id in self._display_name_cache:
            return self._display_name_cache[sender_id] or fallback or "朋友"
        name = ""
        try:
            if self._db is not None:
                hits = self._db.search_contact(sender_id) or []
                if hits:
                    name = str(hits[0].get("remark") or hits[0].get("nick_name") or "")
        except Exception:
            pass
        if not name:
            name = sender_id[:12] if sender_id.startswith("wxid_") else (fallback or "朋友")
        self._display_name_cache[sender_id] = name
        return name

    def _typing_pause(self, answer: str) -> float:
        """按模拟打字速度估算这段回复的"拟态打字耗时"（秒）。

        UIA 走整段剪贴板粘贴，无法真正逐字上屏；这里用字数 / 速度换算出
        一个合理的等待时长，使发送节奏接近真人打字，避免秒回显得机械。
        上限封顶 8 秒，防止长回复拖太久。
        """
        low, high = self._type_speed
        if low <= 0 or high <= 0:
            return 0.0
        cpm = random.uniform(low, high)  # 字/分钟
        seconds = len(answer or "") / max(cpm, 1.0) * 60.0
        return min(seconds, 8.0)

    def _split_segments(self, answer: str):
        """把回复切成多条消息，优先按模型输出里的换行分段（模拟真人连发几条）。

        规则：
        1) 按换行把回复拆成段落，每个非空段落作为一条独立消息发出；
        2) 单段仍然过长（超过阈值）时，再按长度二次切分；
        3) 段数上限 `segment_max_count`，超出时把尾部合并，避免一次刷屏；
        4) 单行且不超阈值 —— 原样一条发出（老行为不变）。
        """
        text = (answer or "").strip()
        if not text:
            return [answer]

        threshold = random.randint(*getattr(self, "_segment_threshold", (200, 400)))
        max_count = max(1, int(getattr(self, "_segment_max_count", 5) or 5))

        # 1) 按换行拆段（空行忽略，不产生空消息）
        parts = [ln.strip() for ln in text.splitlines()]
        parts = [ln for ln in parts if ln]
        if not parts:
            return [text]

        # 单行内容：走原来的按长度切分
        if len(parts) == 1:
            return self._split_by_length(parts[0], threshold)

        # 2) 段落过长时二次按长度切
        expanded = []
        for part in parts:
            if len(part) > threshold:
                expanded.extend(self._split_by_length(part, threshold))
            else:
                expanded.append(part)

        # 3) 段数上限：多出来的合并进最后一条
        if len(expanded) > max_count:
            head = expanded[: max_count - 1]
            tail = "\n".join(expanded[max_count - 1:])
            expanded = head + [tail]

        return expanded or [text]

    @staticmethod
    def _split_by_length(text: str, threshold: int):
        """把单段长文本切成多条：优先按中文标点断句，实在无标点才硬切。"""
        if len(text) <= threshold:
            return [text]

        # 按句末标点断开（保留标点）。中文回复通常没有空格，不能靠空白切。
        chunks = [c for c in re.split(r"(?<=[。！？!?；;\n~～])", text) if c]
        if len(chunks) <= 1:
            # 整段没有任何可断句的标点：只能按长度硬切，保证不丢字
            return [text[i:i + threshold] for i in range(0, len(text), threshold)]

        segments, current = [], ""
        for chunk in chunks:
            if current and len(current) + len(chunk) > threshold:
                segments.append(current.strip())
                current = chunk
            else:
                current += chunk
        if current.strip():
            segments.append(current.strip())
        return segments or [text]
