"""微信通道共用资产：消息数据类 + owner 分级 Agent 创建逻辑。

这部分原本在旧 wechat_bridge_worker.py（AstrBot webhook 通道）里。旧通道删除后，
把它抽出来单独保留，原因有二：
  1. tests/test_memory_privacy.py 依赖它做隐私边界测试；
  2. 阶段 3 接入 AgentCore 时，本地直连 worker 直接复用这套 owner 分级 + 会话映射。

本模块不含任何 webhook / Flask / AstrBot 依赖，是纯逻辑资产。
"""
import json
from dataclasses import dataclass
from pathlib import Path

from config import get_wechat_bridge_config

_SESSION_MAP_PATH = Path(__file__).resolve().parent.parent / "memory" / "wechat_session_map.json"


@dataclass
class WeChatMessage:
    msg_id: int
    room_id: str       # 群 ID，私聊为 ""
    sender_id: str     # 发送者 ID
    sender_name: str   # 发送者昵称
    content: str       # 文本内容
    is_at: bool        # 是否被 @
    timestamp: int


class WeChatAgentMixin:
    """owner 分级 + 会话映射 + Agent 缓存的共用逻辑。

    宿主需提供：self._lock / self._agents / self._session_map / self._is_owner() / self._log()。
    """
    SESSION_MAP_PATH = _SESSION_MAP_PATH

    def _is_owner(self, sender_id: str) -> bool:
        """判断是否主人：owner_id 或白名单成员视为 owner。"""
        cfg = get_wechat_bridge_config()
        owner = str(cfg.get("owner_id") or "")
        allowed = {str(x) for x in (cfg.get("allowed_senders") or [])}
        return sender_id == owner or sender_id in allowed

    def _get_session_key(self, msg: WeChatMessage) -> str:
        """会话 key：群聊为 room_id + sender_id，私聊为 sender_id。"""
        if msg.room_id:
            return f"{msg.room_id}:{msg.sender_id}"
        return f"private:{msg.sender_id}"

    def _load_session_map(self) -> dict:
        try:
            if self.SESSION_MAP_PATH.exists():
                data = json.loads(self.SESSION_MAP_PATH.read_text(encoding="utf-8"))
                return {str(k): int(v) for k, v in data.items()}
        except Exception:
            pass
        return {}

    def _save_session_map(self) -> None:
        try:
            self.SESSION_MAP_PATH.parent.mkdir(parents=True, exist_ok=True)
            self.SESSION_MAP_PATH.write_text(
                json.dumps(self._session_map, ensure_ascii=False, indent=2),
                encoding="utf-8",
            )
        except Exception:
            pass

    def _get_or_create_agent(self, msg: WeChatMessage, session_key: str, prompt_extra: str,
                             is_owner_override: "bool | None" = None):
        from brain.agent import AgentCore
        # 用独立锁管理 agent 缓存，避免与 worker 的去重/统计锁互相拖累
        agent_lock = getattr(self, "_agent_lock", None) or getattr(self, "_lock")
        with agent_lock:
            # 优先采用调用方（worker）已按会话对象判定的权威 owner 结果。
            # 微信 4.x 私聊消息里的 sender_username 是本地数字 ID（如 "5"），
            # 与配置里的 owner_id(wxid) 不同；若在这里二次判定，会把主人误判成客人，
            # 触发 AgentCore 的工具拦截 + 主人记忆隐私边界 + 轻聊天路由降级。
            if is_owner_override is not None:
                is_owner = bool(is_owner_override)
            else:
                is_owner = self._is_owner(msg.sender_id)
            if session_key in self._agents:
                cached_agent = self._agents[session_key]
                if bool(getattr(cached_agent, "_owner_scope", False)) == is_owner:
                    return cached_agent
                self._log(
                    f"[微信本地] 会话身份权限已变化，重建 Agent: {session_key} "
                    f"(owner_scope={is_owner})"
                )
                del self._agents[session_key]
            source_channel = "wechat_group" if msg.room_id else "wechat_private"
            kwargs = dict(
                user_desc=prompt_extra,
                disable_tools=not is_owner,
                track_emotion=is_owner,
                source_channel=source_channel,
                participant_id=msg.sender_id,
                owner_scope=is_owner,
                scene=getattr(self, "agent_scene", "main_chat"),
            )
            session_id = self._session_map.get(session_key)
            if session_id is not None:
                agent = AgentCore(session_id=session_id, **kwargs)
            else:
                agent = AgentCore(**kwargs)
                self._session_map[session_key] = agent._session_id
                self._save_session_map()
            self._agents[session_key] = agent
            return agent
