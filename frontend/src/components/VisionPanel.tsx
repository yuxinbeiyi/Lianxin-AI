import { useEffect, useRef, useState, type ReactNode } from "react";
import { Maximize2, Minimize2, X, ChevronDown } from "lucide-react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  lianxinApi,
  type VisionEvent,
  type VisionState,
  type SceneMemoryState,
  type SceneEvent,
  type SceneConfig,
} from "../services/lianxinApi";

const VISION_FRAME_URL = "http://127.0.0.1:8766/api/vision/frame";
const VISION_TRACKING_FRAME_URL = "http://127.0.0.1:8766/api/vision/tracking/frame";

const EVENT_MERGE_WINDOW_SEC = 10;
const EVENT_HISTORY_LIMIT = 50;

type AggregatedEvent = {
  id: number;
  message: string;
  latest: number;
  count: number;
};

type TabKey = "feed" | "prompt" | "settings";

function formatVisionDuration(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds || 0));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

function timeAgo(ts: number): string {
  if (!ts) return "-";
  const seconds = Math.max(0, Math.floor(Date.now() / 1000 - ts));
  if (seconds < 60) return `${seconds} 秒前`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} 分钟前`;
  return `${Math.floor(seconds / 3600)} 小时前`;
}

// 同一文案在 10 秒窗口内合并计数，避免高频事件刷屏。
function mergeEvents(current: AggregatedEvent[], incoming: VisionEvent[]): { items: AggregatedEvent[]; added: number; changed: boolean } {
  const items = current.slice();
  let added = 0;
  let changed = false;
  for (const event of incoming) {
    const index = items.findIndex((item) => item.message === event.message && event.timestamp - item.latest <= EVENT_MERGE_WINDOW_SEC);
    if (index >= 0) {
      const updated = { ...items[index], latest: event.timestamp, count: items[index].count + 1 };
      if (index > 0) {
        items.splice(index, 1);
        items.unshift(updated);
      } else {
        items[0] = updated;
      }
      changed = true;
    } else {
      items.unshift({ id: event.id, message: event.message, latest: event.timestamp, count: 1 });
      added += 1;
      changed = true;
    }
  }
  return { items: items.slice(0, EVENT_HISTORY_LIMIT), added, changed };
}

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  try {
    const payload = JSON.parse(message);
    if (typeof payload?.error === "string") return payload.error;
  } catch { /* 非 JSON 响应，直接显示原文 */ }
  if (/Failed to fetch|NetworkError|ECONNREFUSED/i.test(message)) {
    return "连不上莲心后端，请确认后端已启动后再操作";
  }
  return message || "操作失败，请重试";
}

function Section({ title, hint, children }: { title: string; hint?: string; children: ReactNode }) {
  return (
    <section className="vision-card">
      <header className="vision-card-head">
        <strong>{title}</strong>
        {hint ? <span>{hint}</span> : null}
      </header>
      <div className="vision-card-body">{children}</div>
    </section>
  );
}

export function VisionPanel() {
  const [state, setState] = useState<VisionState | null>(null);
  const [scene, setScene] = useState<SceneMemoryState | null>(null);
  const [events, setEvents] = useState<AggregatedEvent[]>([]);
  const [sceneEvents, setSceneEvents] = useState<SceneEvent[]>([]);
  const [logOpen, setLogOpen] = useState(false);
  const [unread, setUnread] = useState(0);
  const [highlight, setHighlight] = useState(false);
  const [tab, setTab] = useState<TabKey>("feed");
  const eventsRef = useRef<AggregatedEvent[]>([]);
  const logOpenRef = useRef(false);
  const highlightTimer = useRef<number | null>(null);
  const flyoutRef = useRef<HTMLDivElement>(null);
  const capsuleRef = useRef<HTMLButtonElement>(null);
  const [enrollName, setEnrollName] = useState("");
  const [cooldownDraft, setCooldownDraft] = useState<number | null>(null);
  const [sceneDraft, setSceneDraft] = useState<Partial<SceneConfig> | null>(null);
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState("");
  const [feedKey, setFeedKey] = useState(0);
  const [trackingFeedKey, setTrackingFeedKey] = useState(0);
  const cursor = useRef(0);
  const sceneCursor = useRef(0);

  // 视觉状态轮询
  useEffect(() => {
    let alive = true;
    const sync = () =>
      void lianxinApi.visionState()
        .then((next) => { if (alive) setState(next); })
        .catch(() => undefined);
    sync();
    const timer = window.setInterval(sync, 1000);
    return () => { alive = false; window.clearInterval(timer); };
  }, []);

  // 情景记忆状态轮询（含首帧惰性恢复）
  useEffect(() => {
    let alive = true;
    const sync = () => {
      if (!alive) return;
      void lianxinApi.sceneMemoryState().then((next) => { if (alive) setScene(next); }).catch(() => undefined);
    };
    sync();
    const timer = window.setInterval(sync, 1200);
    return () => { alive = false; window.clearInterval(timer); };
  }, []);

  useEffect(() => { logOpenRef.current = logOpen; }, [logOpen]);

  // 传统视觉事件（用户进出/手势/陌生人等）
  useEffect(() => {
    let alive = true;
    const poll = () =>
      void lianxinApi
        .visionEvents(cursor.current)
        .then((result) => {
          if (!alive || !result.items.length) return;
          cursor.current = result.latest;
          const merged = mergeEvents(eventsRef.current, result.items);
          eventsRef.current = merged.items;
          setEvents(merged.items);
          if (merged.changed && !logOpenRef.current) {
            if (merged.added > 0) setUnread((n) => Math.min(99, n + merged.added));
            setHighlight(true);
            if (highlightTimer.current) window.clearTimeout(highlightTimer.current);
            highlightTimer.current = window.setTimeout(() => setHighlight(false), 2000);
          }
        })
        .catch(() => undefined);
    poll();
    const timer = window.setInterval(poll, 700);
    return () => {
      alive = false;
      window.clearInterval(timer);
      if (highlightTimer.current) window.clearTimeout(highlightTimer.current);
    };
  }, []);

  // 情景记忆事件（观察入窗/主动发言等）
  useEffect(() => {
    let alive = true;
    const poll = () =>
      void lianxinApi
        .sceneMemoryEvents(sceneCursor.current)
        .then((result) => {
          if (!alive || !result.items.length) return;
          sceneCursor.current = result.latest;
          setSceneEvents((current) => [...current, ...result.items].slice(-50));
        })
        .catch(() => undefined);
    poll();
    const timer = window.setInterval(poll, 900);
    return () => { alive = false; window.clearInterval(timer); };
  }, []);

  // 浮层展开时，点击外部或按 Esc 收起
  useEffect(() => {
    if (!logOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (flyoutRef.current?.contains(target) || capsuleRef.current?.contains(target)) return;
      setLogOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === "Escape") setLogOpen(false); };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [logOpen]);

  // 面板关闭时停止摄像头与追踪
  useEffect(() => () => {
    void lianxinApi.visionTracking("off").catch(() => undefined);
    void lianxinApi.visionStop().catch(() => undefined);
  }, []);

  const toggleLog = () => {
    if (!logOpen) setUnread(0);
    setLogOpen(!logOpen);
  };

  const applyState = (label: string, task: Promise<VisionState>) => {
    setNotice("");
    setBusy(label);
    void task
      .then((next) => { setState(next); setBusy(""); })
      .catch((error) => { setBusy(""); setNotice(errorMessage(error)); });
  };

  const applyScene = (label: string, task: Promise<SceneMemoryState>) => {
    setNotice("");
    setBusy(label);
    void task
      .then((next) => { setScene(next); setBusy(""); setNotice(""); })
      .catch((error) => { setBusy(""); setNotice(errorMessage(error)); });
  };

  const applyTracking = (mode: "esp32" | "simulate" | "off") => {
    applyState(mode === "off" ? "正在关闭肩载追踪…" : "正在启动肩载追踪…", lianxinApi.visionTracking(mode));
  };

  const stopCamera = () => {
    setNotice("");
    setBusy("正在关闭摄像头与追踪…");
    void lianxinApi
      .visionTracking("off")
      .catch(() => undefined)
      .then(() => lianxinApi.visionStop())
      .then((next) => { setState(next); setBusy(""); })
      .catch((error) => { setBusy(""); setNotice(errorMessage(error)); });
  };

  const toggleCamera = () => {
    if (Boolean(tracking?.active)) {
      stopCamera();
      return;
    }
    if (running || loading) {
      applyState("正在关闭摄像头…", lianxinApi.visionStop());
    } else {
      applyState("正在开启摄像头并加载感知模型…", lianxinApi.visionStart());
    }
  };

  const refreshScene = () =>
    void lianxinApi.sceneMemoryState().then(setScene).catch(() => undefined);

  const running = Boolean(state?.running);
  const loading = Boolean(state?.loading);
  const tracking = state?.tracking;
  const cooldown = cooldownDraft ?? state?.cooldown ?? 7;
  const statusPhase = state?.phase === "error" ? state?.error : loading ? "正在加载感知模型…" : "摄像头尚未启动";
  const sceneEnabled = Boolean(scene?.enabled);
  const sceneDefaults: SceneConfig = {
    sample_interval: 8, window_seconds: 90, window_max: 12,
    proactive_speak: false, speak_cooldown: 60, salience_threshold: 0.7,
  };
  const sceneConfig: SceneConfig = { ...sceneDefaults, ...(scene?.config ?? {}), ...(sceneDraft ?? {}) };

  const patchSceneConfig = (key: keyof SceneConfig, value: number) => {
    setSceneDraft({ ...sceneConfig, [key]: value });
  };
  const commitSceneConfig = () => {
    if (!sceneDraft) return;
    applyScene("正在保存 Qwen 环境感知设置…", lianxinApi.sceneMemoryConfig(sceneDraft));
    setSceneDraft(null);
  };

  const statusItems = [
    { label: "摄像头", value: running ? (loading ? "启动中" : "已开启") : "已关闭", tone: running ? "ok" : "off" },
    { label: "Qwen 感知", value: sceneEnabled ? (scene?.error ? "待摄像头" : "已开启") : "已关闭", tone: sceneEnabled ? (scene?.error ? "warn" : "ok") : "off" },
    { label: "画面模型", value: state?.provider === "ollama" ? "本机 Qwen" : state?.provider === "api" ? "云端" : "未配置", tone: "plain" },
  ] as const;

  return (
    <div className="vision-panel">
      <div className="panel-heading">
        <div>
          <span className="eyebrow">能力与感知</span>
          <h2>环境感知</h2>
        </div>
        {(busy || notice) && (
          <div className={`vision-feedback ${busy ? "is-busy" : ""}`} role="status">
            {busy || notice}
          </div>
        )}
      </div>

      {/* 状态条 + Qwen 总开关 */}
      <div className="vision-topbar">
        <div className="vision-status-strip">
          {statusItems.map((item) => (
            <span className="vision-status-chip" key={item.label}>
              <i className={`vision-status-dot is-${item.tone}`} />
              <span className="vision-status-label">{item.label}</span>
              <strong>{item.value}</strong>
            </span>
          ))}
        </div>
        <div className="vision-master-switches">
          <button
            className={`vision-master-toggle ${running ? "is-on" : ""}`}
            disabled={Boolean(busy)}
            onClick={toggleCamera}
            aria-pressed={running}
          >
            <span className="vision-master-track"><span className="vision-master-thumb" /></span>
            <span className="vision-master-text">
              <strong>摄像头</strong>
              <small>{loading ? "正在启动…" : running ? "正在采集画面" : "开启后本地识别与 Qwen 共用"}</small>
            </span>
          </button>
          <button
            className={`vision-master-toggle ${sceneEnabled ? "is-on" : ""}`}
            disabled={Boolean(busy)}
            onClick={() => applyScene(
              sceneEnabled ? "正在关闭 Qwen 环境感知…" : "正在开启 Qwen 环境感知…",
              lianxinApi.sceneMemoryToggle(!sceneEnabled),
            )}
            aria-pressed={sceneEnabled}
          >
            <span className="vision-master-track"><span className="vision-master-thumb" /></span>
            <span className="vision-master-text">
              <strong>Qwen 环境感知</strong>
              <small>{sceneEnabled ? "正在后台观察画面" : "开启后每 8 秒看一眼画面"}</small>
            </span>
          </button>
        </div>
      </div>

      {/* 三标签页 */}
      <nav className="vision-tabs" aria-label="环境感知分区">
        <button className={tab === "feed" ? "is-active" : ""} onClick={() => setTab("feed")} aria-current={tab === "feed" ? "page" : undefined}>动态</button>
        <button className={tab === "prompt" ? "is-active" : ""} onClick={() => setTab("prompt")} aria-current={tab === "prompt" ? "page" : undefined}>提示词</button>
        <button className={tab === "settings" ? "is-active" : ""} onClick={() => setTab("settings")} aria-current={tab === "settings" ? "page" : undefined}>设置</button>
      </nav>

      <div className="vision-tabbody">
        {/* ── 动态：摄像头画面 + 观察流 ── */}
        {tab === "feed" && (
          <div className="vision-layout vision-feed-layout">
            <div className="vision-center">
              <div className="vision-stage">
                {running ? (
                  <img
                    className="vision-feed"
                    key={feedKey}
                    src={VISION_FRAME_URL}
                    alt="视觉感知画面"
                    onError={() => { if (running) window.setTimeout(() => setFeedKey((value) => value + 1), 1500); }}
                  />
                ) : (
                  <div className="vision-placeholder">{statusPhase}</div>
                )}
              </div>
              {tracking?.active ? (
                <div className="vision-stage vision-tracking-stage">
                  <img
                    className="vision-feed"
                    key={trackingFeedKey}
                    src={VISION_TRACKING_FRAME_URL}
                    alt="肩载人脸追踪画面"
                    onError={() => { if (tracking.active) window.setTimeout(() => setTrackingFeedKey((value) => value + 1), 1500); }}
                  />
                </div>
              ) : null}
              {logOpen ? (
                <div className="vision-event-flyout" ref={flyoutRef}>
                  <div className="vision-event-flyout-head">
                    <strong>实时事件</strong>
                    <span>共 {events.length} 条</span>
                    <button type="button" onClick={() => setLogOpen(false)}>收起</button>
                  </div>
                  <div className="vision-event-list">
                    {events.length === 0 ? (
                      <span className="muted-copy">感知事件会显示在这里，例如：用户进入、离开、手势识别、陌生人提醒。</span>
                    ) : events.map((event) => (
                      <div className="vision-event-row" key={event.id}>
                        <time>{new Date(event.latest * 1000).toLocaleTimeString()}</time>
                        <span>{event.message}{event.count > 1 ? <em> ×{event.count}</em> : null}</span>
                      </div>
                    ))}
                  </div>
                </div>
              ) : (
                <button
                  type="button"
                  ref={capsuleRef}
                  className={`vision-event-capsule ${highlight ? "is-highlight" : ""}`}
                  onClick={toggleLog}
                  title="展开完整事件日志"
                >
                  <span className="vision-event-dot" />
                  <span className="vision-event-text">
                    {events.length === 0
                      ? "暂无动态，开启摄像头后开始感知"
                      : `最新：${events[0].message}${events[0].count > 1 ? ` ×${events[0].count}` : ""}`}
                  </span>
                  {unread > 0 ? <span className="vision-event-badge">{unread > 99 ? "99+" : unread}</span> : null}
                </button>
              )}
            </div>

            <div className="vision-observe-stream">
              <div className="vision-observe-head">
                <strong>Qwen 观察流</strong>
                <span>{scene?.observations?.length ?? 0} / {sceneConfig.window_max} 条关键帧</span>
              </div>
              {!sceneEnabled ? (
                <p className="muted-copy vision-stream-empty">Qwen 环境感知尚未开启。开启后，画面里值得记住的变化会逐条出现在这里。</p>
              ) : scene?.error && !scene.observations?.length ? (
                <p className="vision-stream-warn">{scene.error}</p>
              ) : scene?.observations?.length ? (
                <div className="vision-observe-list">
                  {[...scene.observations].reverse().map((obs) => (
                    <div className="vision-observe-item" key={obs.id}>
                      <div className="vision-observe-meta">
                        <time>{timeAgo(obs.timestamp)}</time>
                        <span className="vision-observe-salience" title="显著性">显著 {Math.round(obs.salience * 100)}%</span>
                      </div>
                      <p>{obs.text}</p>
                      {obs.tags?.length ? (
                        <div className="vision-observe-tags">
                          {obs.tags.map((tag) => <em key={tag}>{tag}</em>)}
                        </div>
                      ) : null}
                    </div>
                  ))}
                </div>
              ) : (
                <p className="muted-copy vision-stream-empty">正在观察画面，第一条关键帧稍后出现…</p>
              )}
              {sceneEvents.length > 0 ? (
                <div className="vision-scene-events">
                  <span className="vision-scene-events-title">最近动态</span>
                  {sceneEvents.slice(-4).reverse().map((event) => (
                    <span key={event.id} className={`vision-scene-event is-${event.state}`}>
                      {event.state === "triggered" ? "主动发言" : event.state === "manual" ? "手动发言" : event.state === "added" ? "记录画面" : event.state}
                      {event.message ? ` · ${event.message.slice(0, 22)}` : ""}
                    </span>
                  ))}
                </div>
              ) : null}
            </div>
          </div>
        )}

        {/* ── 提示词：当前注入主 LLM 的环境提示词 ── */}
        {tab === "prompt" && (
          <div className="vision-prompt-wrap">
            <div className="vision-prompt-card">
              <div className="vision-prompt-head">
                <div>
                  <strong>当前环境感知提示词</strong>
                  <span>这段内容会在你说话时提供给莲心，帮助它理解此刻的画面。</span>
                </div>
                {scene?.promptAt ? <time>{timeAgo(scene.promptAt)}更新</time> : null}
              </div>
              {scene?.prompt ? (
                <pre className="vision-prompt-text">{scene.prompt}</pre>
              ) : (
                <p className="muted-copy vision-prompt-empty">
                  {sceneEnabled ? "还没有生成提示词。开启摄像头并等待第一次观察即可。" : "Qwen 环境感知关闭时不会生成提示词。"}
                </p>
              )}
              <div className="vision-prompt-actions">
                <button className="secondary-button" onClick={() => {
                  if (!scene?.prompt) { setNotice("还没有可复制的提示词"); return; }
                  void navigator.clipboard.writeText(scene.prompt).then(
                    () => setNotice("已复制提示词"),
                    () => setNotice("复制失败，请手动选择文本"),
                  );
                }}>复制提示词</button>
                <button className="secondary-button" disabled={Boolean(busy) || !scene?.prompt} onClick={() => {
                  setNotice(""); setBusy("正在让莲心说说…");
                  void lianxinApi.sceneMemorySpeak()
                    .then((result) => { setBusy(""); setNotice(result.message); refreshScene(); })
                    .catch((error) => { setBusy(""); setNotice(errorMessage(error)); });
                }}>让莲心说说</button>
              </div>
            </div>
            <Section title="最近记住的画面" hint="仅在内存中保留最近 3 条，关闭程序即消失">
              {scene?.recentSummaries?.length ? (
                <ol className="vision-summary-list">
                  {scene.recentSummaries.map((summary, index) => <li key={index}>{summary}</li>)}
                </ol>
              ) : (
                <p className="muted-copy">暂无摘要。</p>
              )}
            </Section>
          </div>
        )}

        {/* ── 设置 ── */}
        {tab === "settings" && (
          <div className="vision-settings-wrap">
            <Section title="摄像头" hint="开关在面板顶部；画面由本地视觉采集，Qwen 与本地识别共用，不会二次占用">
              <div className="vision-kv">
                <span>帧率</span><strong>{state?.fps ? `${state.fps} fps` : "-"}</strong>
                <span>视频时长</span><strong>{formatVisionDuration(state?.videoDuration ?? 0)}</strong>
                <span>今日陪伴</span><strong>{formatVisionDuration(state?.todayPresence ?? 0)}</strong>
              </div>
            </Section>

            <Section title="本地识别" hint="帧级识别，快速、低耗，不依赖 Qwen">
              <div className="vision-setting-rows">
                {([
                  ["face", "人脸识别", "识别本人 / 陌生人，驱动陪伴事件"],
                  ["gesture", "手势识别", "OK、点赞、挥手会触发莲心回应"],
                  ["companion", "陪伴检测", "离开、返回与久坐提醒"],
                ] as const).map(([name, label, description]) => {
                  const enabled = Boolean(state?.features?.[name]);
                  return (
                    <div className="setting-row" key={name}>
                      <div>
                        <strong>{label}</strong>
                        <span>{description}</span>
                      </div>
                      <button
                        className={`toggle ${enabled ? "is-on" : ""}`}
                        onClick={() => applyState(`${enabled ? "正在关闭" : "正在开启"}${label}…`, lianxinApi.visionFeature(name, !enabled))}
                        aria-label={`切换${label}`}
                      >
                        <span />
                      </button>
                    </div>
                  );
                })}
              </div>
              <label className="vision-field">
                人脸推理设备
                <select value={state?.device || "CPU"} onChange={(event) => applyState("正在切换人脸推理设备…", lianxinApi.visionDevice(event.target.value))}>
                  <option value="CPU">CPU</option>
                  <option value="GPU">GPU</option>
                </select>
              </label>
              <label className="vision-field">
                手势冷却
                <span className="vision-slider">
                  <input type="range" min={3} max={30} value={cooldown}
                    onChange={(event) => setCooldownDraft(Number(event.target.value))}
                    onPointerUp={() => {
                      if (cooldownDraft !== null) {
                        applyState("正在保存手势冷却…", lianxinApi.visionCooldown(cooldownDraft));
                        setCooldownDraft(null);
                      }
                    }}
                  />
                  <span>{cooldown} 秒</span>
                </span>
              </label>
              <div className="vision-enroll">
                <input value={enrollName} disabled={!running} placeholder="输入你的称呼（例如：雨心）" onChange={(event) => setEnrollName(event.target.value)} />
                <button className="secondary-button" disabled={!running || !enrollName.trim()} onClick={() => {
                  const name = enrollName.trim();
                  setNotice("");
                  void lianxinApi.visionEnroll(name)
                    .then(() => { setEnrollName(""); setNotice(`开始录入：${name}（请正对摄像头保持 15 帧）`); })
                    .catch((error) => { setNotice(errorMessage(error)); });
                }}>录入本人</button>
              </div>
            </Section>

            <Section title="Qwen 环境感知" hint="语义理解层，默认关闭；与本地识别互不干扰">
              <div className="vision-setting-rows">
                <div className="setting-row">
                  <div>
                    <strong>持续观察</strong>
                    <span>开启后按间隔抓取关键帧，生成环境提示词</span>
                  </div>
                  <button
                    className={`toggle ${sceneEnabled ? "is-on" : ""}`}
                    disabled={Boolean(busy)}
                    onClick={() => applyScene(
                      sceneEnabled ? "正在关闭 Qwen 环境感知…" : "正在开启 Qwen 环境感知…",
                      lianxinApi.sceneMemoryToggle(!sceneEnabled),
                    )}
                    aria-label="切换 Qwen 环境感知"
                  ><span /></button>
                </div>
              </div>
              {!running ? <p className="vision-field-hint">需要先在上方开启摄像头，Qwen 才能读取画面。</p> : null}
              <label className="vision-field">
                采样间隔
                <span className="vision-slider">
                  <input type="range" min={3} max={60} value={sceneConfig.sample_interval}
                    onChange={(event) => patchSceneConfig("sample_interval", Number(event.target.value))}
                    onPointerUp={commitSceneConfig}
                  />
                  <span>{sceneConfig.sample_interval} 秒</span>
                </span>
              </label>
              <label className="vision-field">
                关键帧窗口时长
                <span className="vision-slider">
                  <input type="range" min={30} max={600} step={10} value={sceneConfig.window_seconds}
                    onChange={(event) => patchSceneConfig("window_seconds", Number(event.target.value))}
                    onPointerUp={commitSceneConfig}
                  />
                  <span>{sceneConfig.window_seconds} 秒</span>
                </span>
              </label>
              <p className="vision-field-hint">莲心不会主动开口，只在你问她时结合画面回答；需要她主动说一句，可用「提示词 → 让莲心说说」。</p>
            </Section>

            <Section title="肩载人脸追踪" hint="可选硬件；停止会同时关闭环境感知摄像头">
              <div className="vision-actions">
                <button className={`secondary-button ${tracking?.active && !tracking.simulated ? "is-active" : ""}`} onClick={() => applyTracking("esp32")}>ESP32 追踪</button>
                <button className={`secondary-button ${tracking?.active && tracking.simulated ? "is-active" : ""}`} onClick={() => applyTracking("simulate")}>本机模拟</button>
                <button className="secondary-button" disabled={!tracking?.active && !running && !loading} title="停止肩载追踪，并关闭环境感知摄像头" onClick={stopCamera}>停止追踪并关闭摄像头</button>
              </div>
              {tracking?.message ? <span className="vision-notice">{tracking.message}</span> : null}
              {tracking?.status ? <span className="muted-copy">{tracking.status}</span> : null}
            </Section>

            <details className="vision-details">
              <summary><ChevronDown size={14} />模型与显存</summary>
              <div className="vision-details-body">
                <p className="muted-copy">
                  识图模型与显存占用在「API Key → 环境感知」里设置：可选本机 Qwen 或云端识别，并按需选择省显存 / 更快 / 最少占用。此处不重复放置这些参数，避免两处配置不一致。
                </p>
                <div className="vision-kv">
                  <span>当前方式</span><strong>{state?.provider === "ollama" ? "本机 Qwen" : state?.provider === "api" ? "云端识别" : "未配置"}</strong>
                </div>
              </div>
            </details>

            <details className="vision-details">
              <summary><ChevronDown size={14} />隐私与数据</summary>
              <div className="vision-details-body">
                <p className="muted-copy">
                  关键帧图片在分析后立即删除，不写入硬盘；提示词与最近 3 条摘要只保存在内存中，关闭程序即消失。清空后需要重新观察才会生成提示词。
                </p>
                <div className="vision-actions">
                  <button className="secondary-button" disabled={Boolean(busy)} onClick={() => applyScene("正在清空…", lianxinApi.sceneMemoryClear())}>清空当前记忆</button>
                </div>
              </div>
            </details>

            {notice ? <span className="vision-notice">{notice}</span> : null}
          </div>
        )}
      </div>
    </div>
  );
}

export const RESIZE_DIRECTIONS = {
  n: "North",
  s: "South",
  e: "East",
  w: "West",
  ne: "NorthEast",
  nw: "NorthWest",
  se: "SouthEast",
  sw: "SouthWest",
} as const;

export function VisionWindow() {
  useEffect(() => {
    document.documentElement.classList.add("vision-window-mode");
    return () => document.documentElement.classList.remove("vision-window-mode");
  }, []);
  const desktopWindow = "__TAURI_INTERNALS__" in window ? getCurrentWindow() : null;
  const startDragging = () => {
    if (desktopWindow) void desktopWindow.startDragging().catch(() => undefined);
  };
  const minimize = () => {
    if (desktopWindow) void desktopWindow.minimize().catch(() => undefined);
  };
  const toggleMaximize = () => {
    if (desktopWindow) void desktopWindow.toggleMaximize().catch(() => undefined);
  };
  const close = () => {
    const release = Promise.allSettled([
      lianxinApi.visionTracking("off"),
      lianxinApi.visionStop(),
    ]);
    void release.finally(() => {
      if (desktopWindow) void desktopWindow.close().catch(() => undefined);
    });
  };
  const startResize = (direction: keyof typeof RESIZE_DIRECTIONS) => {
    if (desktopWindow) void desktopWindow.startResizeDragging(RESIZE_DIRECTIONS[direction]).catch(() => undefined);
  };
  return (
    <main className="vision-window">
      <header
        className="vision-titlebar"
        onMouseDown={(event) => {
          if (event.button === 0) startDragging();
        }}
        onDoubleClick={toggleMaximize}
      >
        <span className="vision-titlebar-title">环境感知</span>
        <span className="vision-titlebar-hint">莲心 · 环境感知</span>
        <div className="vision-titlebar-actions">
          <button type="button" title="最小化" onMouseDown={(event) => event.stopPropagation()} onClick={minimize}>
            <Minimize2 size={15} />
          </button>
          <button type="button" title="最大化" onMouseDown={(event) => event.stopPropagation()} onClick={toggleMaximize}>
            <Maximize2 size={15} />
          </button>
          <button type="button" className="is-close" title="关闭" onMouseDown={(event) => event.stopPropagation()} onClick={close}>
            <X size={15} />
          </button>
        </div>
      </header>
      <div className="vision-window-body">
        <VisionPanel />
      </div>
      {(Object.keys(RESIZE_DIRECTIONS) as Array<keyof typeof RESIZE_DIRECTIONS>).map((direction) => (
        <div
          key={direction}
          className={`vision-resize-edge is-${direction}`}
          onPointerDown={(event) => {
            event.preventDefault();
            event.stopPropagation();
            startResize(direction);
          }}
        />
      ))}
    </main>
  );
}
