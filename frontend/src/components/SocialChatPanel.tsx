import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronRight, RefreshCw, X } from "lucide-react";
import { lianxinApi, type SocialChatChannel, type SocialChatSettings, type SocialChatState, type SocialChatStatus } from "../services/lianxinApi";
import { confirmConfigAction } from "../utils/nativeConfig";
import "../styles/global-settings.css";
import '../styles/social-chat.css';

const labels: Record<string, string> = {
  auto_start: "莲心启动时自动连接", fast_reply: "极速回复（主人私聊）", owner_id: "主人微信 ID（wxid）",
  private_scope: "私聊范围", group_reply_scope: "群聊范围", allowed_senders: "私聊白名单（wxid，逗号分隔）", allowed_rooms: "指定群聊（群 ID，逗号分隔）",
  think_delay_min: "思考延迟 · 最短", think_delay_max: "思考延迟 · 最长", type_speed_min: "模拟打字速度 · 最慢", type_speed_max: "模拟打字速度 · 最快",
  min_reply_interval: "最短回复间隔", segment_threshold_min: "分段字数阈值 · 最少", segment_threshold_max: "分段字数阈值 · 最多",
  segment_interval_min: "段间间隔 · 最短", segment_interval_max: "段间间隔 · 最长", global_send_interval_min: "全局发送间隔 · 最短", global_send_interval_max: "全局发送间隔 · 最长",
  limit_enabled: "启用聊天次数限制", daily_limit_owner: "主人每日上限（当前机制不限制主人）", daily_limit_other: "其它用户每日上限", per_group_daily_limit: "单群每日上限",
  block_links: "过滤所有链接", cross_session_context_limit: "跨端参考聊天条数", voice_reply_enabled: "语音回复", segmented_reply_enabled: "启用分段发送",
  group_context_enabled: "启用群聊上下文旁听", group_context_limit: "群聊旁听缓存条数", group_context_char_limit: "旁听单条字数上限",
  segment_max_count: "单条回复最多分段数",
  qq_face_emojis_enabled: "启用QQ黄脸表情",
  qq_face_mirror_probability: "镜像表情概率（用户发黄脸时）", qq_face_emotion_probability: "情绪表情概率（未命中镜像时）",
  poke_enabled: "开启拍一拍回应", poke_llm: "使用 LLM 生成回应（失败时用萌语兜底）", poke_cooldown_seconds: "拍一拍冷却时间",
};
const units: Record<string, string> = {
  think_delay_min: "秒", think_delay_max: "秒", type_speed_min: "字/分钟", type_speed_max: "字/分钟", min_reply_interval: "秒",
  segment_threshold_min: "字", segment_threshold_max: "字", segment_interval_min: "秒", segment_interval_max: "秒",
  global_send_interval_min: "秒", global_send_interval_max: "秒", daily_limit_owner: "条/日", daily_limit_other: "条/日", per_group_daily_limit: "条/日",
  cross_session_context_limit: "条（0=关闭）", group_context_limit: "条（0=关闭）", group_context_char_limit: "字", segment_max_count: "段", poke_cooldown_seconds: "秒",
  qq_face_mirror_probability: "%", qq_face_emotion_probability: "%",
};
const ranges: Record<string, [number, number, number]> = {
  think_delay_min: [.5, 30, .5], think_delay_max: [.5, 30, .5], type_speed_min: [10, 2000, 10], type_speed_max: [10, 2000, 10],
  min_reply_interval: [0, 60, .5], segment_threshold_min: [20, 500, 10], segment_threshold_max: [20, 500, 10],
  segment_interval_min: [1, 60, .5], segment_interval_max: [1, 60, .5], global_send_interval_min: [0, 120, .5], global_send_interval_max: [0, 120, .5],
  daily_limit_owner: [5, 500, 1], daily_limit_other: [1, 999, 1], per_group_daily_limit: [5, 200, 1], cross_session_context_limit: [0, 50, 1],
  group_context_limit: [0, 100, 1], group_context_char_limit: [20, 2000, 10], segment_max_count: [1, 20, 1],
  poke_cooldown_seconds: [0, 600, 1],
  qq_face_mirror_probability: [0, 100, 5], qq_face_emotion_probability: [0, 100, 5],
};
const groups: Record<SocialChatChannel, Array<[string, string]>> = {
  qq: [["bridge", "桥接与即时控制"], ["timing", "回复节奏"], ["limits", "发送限制"], ["context", "上下文"], ["interaction", "互动与语音"]],
  wechat: [["bridge", "连接与会话范围"], ["timing", "回复节奏"], ["segments", "分段发送"], ["context", "上下文"], ["limits", "风控限制"]],
};
const fields: Record<SocialChatChannel, Record<string, Array<["timing" | "bridge", string]>>> = {
  qq: {
    bridge: [["bridge", "auto_start"]],
    timing: ["think_delay_min", "think_delay_max", "type_speed_min", "type_speed_max", "min_reply_interval"].map(key => ["timing", key]),
    limits: ["global_send_interval_min", "global_send_interval_max", "limit_enabled", "daily_limit_other"].map(key => ["timing", key]),
    context: [["bridge", "group_context_enabled"], ["timing", "group_context_limit"], ["timing", "group_context_char_limit"], ["timing", "cross_session_context_limit"]],
    interaction: ["voice_reply_enabled", "segmented_reply_enabled", "qq_face_emojis_enabled", "qq_face_mirror_probability", "qq_face_emotion_probability", "poke_enabled", "poke_llm", "poke_cooldown_seconds"].map(key => ["bridge", key]),
  },
  wechat: {
    bridge: [["bridge", "auto_start"], ["bridge", "owner_id"], ["bridge", "private_scope"], ["bridge", "allowed_senders"], ["bridge", "group_reply_scope"], ["bridge", "allowed_rooms"], ["bridge", "voice_reply_enabled"]],
    timing: ["think_delay_min", "think_delay_max", "type_speed_min", "type_speed_max", "min_reply_interval"].map(key => ["timing", key]),
    segments: [["bridge", "segmented_reply_enabled"], ["timing", "segment_max_count"], ...["segment_threshold_min", "segment_threshold_max", "segment_interval_min", "segment_interval_max"].map(key => ["timing", key] as ["timing", string])],
    context: [["bridge", "group_context_enabled"], ["timing", "group_context_limit"], ["timing", "group_context_char_limit"], ["timing", "cross_session_context_limit"]],
    limits: ["global_send_interval_min", "global_send_interval_max", "daily_limit_owner", "limit_enabled", "daily_limit_other", "per_group_daily_limit", "block_links"].map(key => ["timing", key]),
  },
};

function message(error: unknown) {
  if (!(error instanceof Error)) return "设置操作未完成";
  try { return JSON.parse(error.message).error || error.message; } catch { return error.message; }
}
function clone(settings: SocialChatSettings): SocialChatSettings {
  return { timing: { ...settings.timing }, bridge: { ...settings.bridge } };
}
function Toggle({ label, checked, disabled, onChange }: { label: string; checked: boolean; disabled: boolean; onChange: (value: boolean) => void }) {
  return <label className="global-settings-toggle"><span><strong>{label}</strong></span><input type="checkbox" checked={checked} disabled={disabled} onChange={event => onChange(event.target.checked)} /><i /></label>;
}

export function SocialChatPanel({ channel, onClose }: { channel: SocialChatChannel; onClose: () => void }) {
  const title = channel === "qq" ? "QQ 聊天" : "微信聊天";
  const [remote, setRemote] = useState<SocialChatState | null>(null);
  const [draft, setDraft] = useState<SocialChatSettings | null>(null);
  const [saved, setSaved] = useState<SocialChatSettings | null>(null);
  const [active, setActive] = useState("bridge");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("正在读取桥接与聊天设置…");
  const busyRef = useRef(false);
  const dirty = useMemo(() => JSON.stringify(draft) !== JSON.stringify(saved), [draft, saved]);
  const accept = useCallback((state: SocialChatState) => {
    setRemote(state);
    setDraft(clone(state.settings));
    setSaved(clone(state.settings));
  }, []);
  const reload = useCallback(async () => {
    if (dirty && !await confirmConfigAction("重新加载会放弃未保存的草稿，是否继续？")) return;
    accept(await lianxinApi.socialChatState(channel));
    setError("");
    setNotice("已重新读取当前配置与运行状态");
  }, [accept, channel, dirty]);
  const refreshStatus = async () => {
    const state = await lianxinApi.socialChatState(channel);
    setRemote(current => current ? { ...current, status: state.status } : state);
    setError("");
    setNotice("运行状态已刷新，未保存草稿保持不变");
  };
  useEffect(() => {
    let live = true;
    void lianxinApi.socialChatState(channel).then(state => {
      if (live) { accept(state); setNotice("自动连接与 QQ 极速回复即时生效；其它设置点击立即生效后保存"); }
    }).catch(cause => { if (live) { setError(message(cause)); setNotice("无法读取配置，请确认 Python 核心已启动"); } });
    const timer = window.setInterval(() => {
      if (busyRef.current) return;
      void lianxinApi.socialChatState(channel).then(state => { if (live) setRemote(current => current ? { ...current, status: state.status } : state); }).catch(() => undefined);
    }, 3000);
    return () => { live = false; window.clearInterval(timer); };
  }, [accept, channel]);

  const run = async (action: () => Promise<void>) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError("");
    try { await action(); }
    catch (cause) { setError(message(cause)); setNotice("操作未完成；请核对状态后重试"); }
    finally { busyRef.current = false; setBusy(false); }
  };
  const patch = (section: "timing" | "bridge", key: string, value: string | number | boolean | string[]) => {
    setDraft(current => current ? { ...current, [section]: { ...current[section], [key]: value } } : current);
  };
  const immediate = (key: string, value: boolean) => void run(async () => {
    if (channel === "qq" && key === "auto_start") {
      const result = await lianxinApi.socialChatAction(channel, "auto-start", { enabled: value }) as { enabled: boolean };
      setDraft(current => current ? { ...current, bridge: { ...current.bridge, auto_start: result.enabled } } : current);
      setSaved(current => current ? { ...current, bridge: { ...current.bridge, auto_start: result.enabled } } : current);
    } else {
      const status = await lianxinApi.socialChatAction(channel, "fast-reply", { enabled: value }) as unknown as SocialChatStatus;
      setRemote(current => current ? { ...current, status } : current);
    }
    setNotice(`${labels[key]}已即时${value ? "开启" : "关闭"}`);
  });
  const bridgeAction = (action: "connect" | "disconnect" | "retry") => void run(async () => {
    const status = await lianxinApi.socialChatAction(channel, action) as unknown as SocialChatStatus;
    setRemote(current => current ? { ...current, status } : current);
    setNotice(action === "disconnect" ? "已提交断开请求" : action === "retry" ? "已提交重连请求" : "已提交连接请求");
  });
  const restoreDefaults = () => void run(async () => {
    if (!remote || !draft) return;
    const next = clone(remote.defaults);
    if (channel === "qq") next.bridge.auto_start = draft.bridge.auto_start;
    setDraft(next);
    setNotice("已恢复默认草稿；点击立即生效后保存");
  });
  const save = () => void run(async () => {
    if (!remote || !draft) return;
    const settings = clone(draft);
    if (channel === "qq") {
      delete settings.timing.profile_version;
      delete settings.timing.segment_interval_min;
      delete settings.timing.segment_interval_max;
      delete settings.bridge.auto_start;
      delete settings.bridge.fast_reply;
    }
    const state = await lianxinApi.saveSocialChat(channel, { revision: remote.revision, settings });
    accept(state);
    setNotice(channel === "wechat" && state.status.running ? "配置已保存；本地微信通道已按新参数重载" : "配置已立即生效");
  });
  const close = () => void run(async () => {
    if (dirty && !await confirmConfigAction("有未保存的设置，确定放弃并关闭？自动连接和 QQ 极速回复等即时动作不会撤销。")) return;
    onClose();
  });

  const status = remote?.status;
  const statusLabel = channel === "qq"
    ? status?.connected ? "QQ 已连接" : status?.state === "connecting" ? "正在连接 QQ" : status?.state === "error" ? "连接失败" : status?.running ? "桥接运行中，等待连接" : "未连接"
    : status?.state === "error" ? "本地微信通道异常"
      : status?.connected
        ? `本地微信已连接 · 监听 ${status.stats?.listening_groups ?? 0} 个群 / ${status.stats?.listening_private ?? 0} 个私聊`
        : status?.state === "starting" || status?.running ? "正在连接本地微信客户端…" : "未连接";
  const statusTone = status?.connected ? "is-online" : status?.state === "error" ? "is-error" : status?.running ? "is-pending" : "is-offline";
  const sectionList = groups[channel];
  const activeLabel = sectionList.find(([id]) => id === active)?.[1] ?? sectionList[0][1];

  const renderField = (section: "timing" | "bridge", key: string) => {
    const value = draft?.[section][key];
    if (typeof value === "boolean") {
      const immediateToggle = key === "fast_reply"
        || (channel === "qq" && key === "auto_start");
      const onChange = immediateToggle
        ? (next: boolean) => immediate(key, next)
        : (next: boolean) => patch(section, key, next);
      // 语音回复：底层不支持，明确禁用并提示
      const unsupported = channel === "wechat" && key === "voice_reply_enabled";
      return <div key={key}>
        <Toggle label={labels[key] || key} checked={unsupported ? false : (key === "fast_reply" ? Boolean(status?.fastReplyEnabled) : value)} disabled={busy || unsupported} onChange={onChange} />
        {unsupported && <small className="social-chat-muted">当前本地微信通道仅支持文本消息，语音回复暂未支持。</small>}
      </div>;
    }
    // 枚举下拉：私聊范围 / 群聊范围
    if (key === "private_scope" || key === "group_reply_scope") {
      const options = key === "private_scope"
        ? [["whitelist", "仅白名单（推荐）"], ["all", "所有人（成本/隐私风险）"]]
        : [["all_groups", "所有群"], ["selected", "仅指定群"]];
      const risk = key === "private_scope" && String(value) === "all";
      return <div key={key}>
        <label className="global-settings-field"><span>{labels[key] || key}</span><span className="social-chat-input-wrap">
          <select aria-label={labels[key] || key} value={String(value ?? "")} disabled={busy} onChange={event => patch(section, key, event.target.value)}>
            {options.map(([opt, text]) => <option key={opt} value={opt}>{text}</option>)}
          </select>
        </span></label>
        {risk && <small className="social-chat-warn">任何人私聊小号都会消耗 API，且陌生人也能使唤莲心，请谨慎。</small>}
      </div>;
    }
    // 数组字段：逗号分隔文本 ↔ 字符串数组
    if (Array.isArray(value)) {
      const gated = (key === "allowed_senders" && draft?.bridge.private_scope !== "whitelist")
        || (key === "allowed_rooms" && draft?.bridge.group_reply_scope !== "selected");
      return <label key={key} className="global-settings-field"><span>{labels[key] || key}</span><span className="social-chat-input-wrap">
        <input aria-label={labels[key] || key} type="text" maxLength={4000} disabled={busy || gated} value={(value as string[]).join(", ")} placeholder={gated ? "当前范围未启用此项" : "多个用英文逗号分隔"} onChange={event => patch(section, key, event.target.value.split(",").map(x => x.trim()).filter(Boolean))} />
      </span></label>;
    }
    const range = key === "min_reply_interval"
      ? channel === "qq" ? [0, 30, .5] : [.5, 60, .5]
      : key.startsWith("global_send_interval_") && channel === "wechat"
        ? [1, 120, .5]
        : key.startsWith("type_speed_") && channel === "wechat"
          ? [10, 999, 10]
          : ranges[key];
    return <label key={key} className="global-settings-field"><span>{labels[key] || key}</span><span className="social-chat-input-wrap"><input aria-label={labels[key] || key} type={typeof value === "number" ? "number" : "text"} min={range?.[0]} max={range?.[1]} step={range?.[2]} maxLength={256} value={String(value ?? "")} disabled={busy || key === "daily_limit_owner"} onChange={event => patch(section, key, typeof value === "number" ? Number(event.target.value) : event.target.value)} />{units[key] && <small>{units[key]}</small>}</span></label>;
  };

  return <div className="global-settings-overlay social-chat-overlay"><div className="global-settings-shell social-chat-shell">
    <header className="global-settings-header"><div><div className="eyebrow">SOCIAL CHAT / BRIDGE</div><h2>{title}</h2><p>保留原有桥接控制、回复节奏和风控配置；即时动作与草稿保存分开处理。</p></div><button data-settings-close className="global-settings-close" aria-label={`关闭${title}`} onClick={close}><X size={18} /></button></header>
    <div className="global-settings-body"><nav className="global-settings-nav" aria-label={`${title}分组`}>{sectionList.map(([id, label]) => <button key={id} className={active === id ? "is-active" : ""} aria-current={active === id ? "page" : undefined} onClick={() => { setActive(id); const content = document.querySelector<HTMLElement>(".social-chat-content"); if (content) content.scrollTop = 0; }}><strong>{label}</strong><ChevronRight size={14} /></button>)}</nav>
      <main className="global-settings-content social-chat-content">
        {error && <p role="alert" className="global-settings-error">{error}</p>}
        {!draft || !remote ? <p role="status">{notice}</p> : active === "bridge" ? <section className="global-settings-card social-chat-status-card"><header><h3>{channel === "wechat" ? "本地微信连接状态" : "桥接运行状态"}</h3><p>{channel === "wechat" ? "直连本机微信客户端：需先在电脑端登录小号并保持在线；最小化到任务栏不影响监听。" : "连接状态来自现有 QQ 桥接运行时。"}</p></header><div className={`social-chat-status ${statusTone}`} role="status"><span />{statusLabel}</div>{status?.error && <p role="alert" className="global-settings-error">{status.error}</p>}{status?.disconnectReason && <small className="social-chat-muted">断开原因：{status.disconnectReason}</small>}<div className="social-chat-actions"><button type="button" disabled={busy || Boolean(status?.running && status?.state !== "error")} onClick={() => bridgeAction(channel === "qq" && status?.state === "error" ? "retry" : "connect")}>{status?.state === "error" ? <><RefreshCw size={14} />重试</> : "连接"}</button><button type="button" className="secondary" disabled={busy || !status?.running} onClick={() => bridgeAction("disconnect")}>断开</button><button type="button" className="secondary" disabled={busy} onClick={() => void run(refreshStatus)}>刷新状态</button></div>{fields[channel].bridge.map(([section, key]) => renderField(section, key))}<Toggle label={labels.fast_reply} checked={Boolean(status?.fastReplyEnabled)} disabled={busy} onChange={value => immediate("fast_reply", value)} />{channel === "wechat" && <small className="social-chat-muted">开启后仅主人私聊跳过思考延迟、拟态打字与发送间隔；群聊仍按正常节奏发送。</small>}</section> : <section className="global-settings-card"><header><h3>{activeLabel}</h3><p>{active === "context" ? "群聊旁听：未被 @ 的群消息先缓存，被 @ 时一次性注入；跨端参考：设备切换时带上一端的近期对话。" : channel === "qq" && active === "interaction" ? "QQ 分段间隔沿用旧版固定的 0.1–0.4 秒；其余选项保留草稿至保存。" : "数值边界与原版控件一致，范围上下限在保存时自动排序。"}</p></header>{fields[channel][active].map(([section, key]) => renderField(section, key))}{active === "context" && <small className="social-chat-muted">「启用群聊上下文旁听」关闭后，不再记录群内非 @ 消息，回复时也不会注入背景。缓存条数设为 0 等效关闭；跨端参考条数设为 0 等效关闭跨端上下文。仅在主人自己的会话中生效，客人会话不会注入跨端内容。</small>}{channel === "qq" && active === "interaction" && <small className="social-chat-muted">开启后采用独立双门：用户发黄脸时按「镜像表情概率」回同款；未命中时按「情绪表情概率」附一个内置黄脸表情（斜眼笑 / 捂脸 / doge 狗头）。两道门互不嵌套，无明确情绪映射则不发表情，也不再发送本地表情包图片。</small>}</section>}
      </main>
    </div>
    <footer className="global-settings-footer"><div className="social-chat-feedback" role="status"><p>{busy ? "正在处理，请稍候…" : notice || (dirty ? "有未保存的修改" : "配置与当前后端一致")}</p><small>{dirty ? "仍有未保存草稿" : "当前草稿已与保存配置同步"}</small></div><button type="button" className="secondary" disabled={busy || !remote} onClick={restoreDefaults}>恢复默认</button><button type="button" className="secondary" disabled={busy || !remote} onClick={() => void run(reload)}>重新加载</button><button type="button" className="secondary" disabled={busy} onClick={close}>取消</button><button type="button" className="primary" disabled={busy || !draft || !remote || !dirty} onClick={save}>立即生效</button></footer>
  </div></div>;
}
