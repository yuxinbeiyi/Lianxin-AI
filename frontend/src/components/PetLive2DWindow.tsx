import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type WheelEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { emit, listen } from "@tauri-apps/api/event";
import { CheckMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu } from "@tauri-apps/api/menu";
import {
  currentMonitor, cursorPosition, getCurrentWindow, LogicalSize, PhysicalPosition, primaryMonitor,
} from "@tauri-apps/api/window";
import { API_ROOT, lianxinApi, type Live2DCue, type PetSettingsState, type PetSettingsValues } from "../services/lianxinApi";
import { gridMask, hitTestMask, type AlphaMask } from "../utils/petMask";
import { PET_LABELS } from "../utils/petWindows";
import "../styles/pet.css";

type Layout = { width: number; height: number };
type PetStatePayload = {
  kind?: "thinking" | "speaking" | "streaming" | "emotion" | "base" | "live2d-cue";
  state?: string;
  emotion?: string;
  active?: boolean;
  cue?: Live2DCue;
  suppressEmotion?: boolean;
};
type PlayerMessage = Record<string, unknown> & { source?: string; type?: string };
// cue 执行白名单：与后端 REACTION_WHITELIST 保持一致，防止非法名称进入播放器。
const CUE_REACTION_WHITELIST = new Set([
  "blush", "halfblush", "shysmile", "shyaction", "shy", "giggle", "nod", "tilt",
]);
const CUE_BUBBLE_WHITELIST = new Set([
  "dots", "heart", "alert", "question", "rage", "sweat", "zzz", "sparkle", "scribble",
]);
// 大幅动作：说话期间先挂起，等 TTS 结束后再播。
const CUE_DEFERRED_REACTIONS = new Set(["shyaction"]);
const CUE_DEFER_TIMEOUT_MS = 6000;
type MaskMessage = { width: number; height: number; values: number[]; css?: [number, number] };
type MaskBox = { x0: number; y0: number; x1: number; y1: number };
// 拖拽判定阈值：低于此位移视为点击或手抖，避免触控板轻微漂移误触发拖窗动作。
const DRAG_THRESHOLD_PX = 10;
// 鼠标追踪距离默认值：窗口边缘向外 420px，与原硬编码行为一致。
const DEFAULT_TRACKING_RANGE_PX = 420;

/** 播放器画布按 CSS 像素布局，光标是物理像素，换算必须用 devicePixelRatio。 */
function windowDevicePixelRatio(): number {
  const dpr = globalThis.devicePixelRatio;
  return typeof dpr === "number" && dpr > 0 ? dpr : 1;
}

const GESTURE_REACTIONS: Array<[string, string]> = [
  ["点头", "nod"], ["摇头", "shake"], ["摸摸头", "headpat"], ["歪头", "tilt"],
  ["轻笑", "giggle"], ["打招呼", "greet"], ["眨左眼", "winklaction"], ["眨右眼", "winkaction"],
  ["害羞（动作）", "shyaction"], ["惊讶（动作）", "surpriseaction"],
];
const IDLE_REACTIONS: Array<[string, string]> = [
  ["左右张望", "lookaround"], ["侧瞥", "glance"], ["轻轻摇晃", "sway"],
  ["踮脚尖", "tiptoe"], ["叹气", "sigh"], ["打瞌睡", "doze"],
  ["伸懒腰", "stretch"], ["凑近看看", "lean"], ["哼歌", "hum"],
  ["低头轻敲", "tapping"], ["原地等待", "waiting"], ["低头看稿", "readnote"], ["发呆", "spaceout"],
  ["左歪头看右上", "tiltleftlookrightup"], ["右歪头看左上", "tiltrightlookleftup"],
  ["连眨四下", "quadblink"],
];
const EXPRESSION_REACTIONS: Array<[string, string]> = [
  ["微笑", "smile"], ["眨眼表情", "wink"], ["害羞表情", "shy"], ["半眯眼", "halfLidded"],
  ["难过", "sad"], ["生气", "angry"], ["惊讶", "surprised"], ["恢复自然", "normal"],
];
const TALK_EXPRESSION_REACTIONS: Array<[string, string]> = [
  ["开心说话", "happytalk"], ["放松说话", "relaxtalk"], ["惊讶说话", "surprisedtalk"],
];
// 参数级组合表情（app.js 逐帧 setParameters 覆盖，不经 vendor 表情表）。
const POSE_REACTIONS: Array<[string, string]> = [
  ["委屈", "wronged"], ["得意", "smug"], ["困困", "sleepy"], ["害羞笑", "shysmile"],
];
// 头顶情绪气泡：只保留九张符号气泡，既可手动展示也可随动作/情绪自动出现。
const BUBBLE_REACTIONS: Array<[string, string]> = [
  ["省略号", "dots"], ["爱心", "heart"], ["感叹号", "alert"],
  ["问号", "question"], ["愤怒", "rage"], ["汗滴", "sweat"],
  ["瞌睡", "zzz"], ["闪光", "sparkle"], ["涂鸦", "scribble"],
];

// 聊天窗把情绪名称和动作状态一起发来；表情只做映射，不再走 pet/behavior 二次解释。
const EMOTION_REACTIONS: Record<string, string> = {
  开心: "smile", 生气: "angry", 伤心: "sad", 惊讶: "surprised",
  疑惑: "halfLidded", 害羞: "shy", 撒娇: "shy", 疲惫: "halfLidded", 默认: "normal",
};
// 情绪再带一个短动作，避免只有表情在换、身体一直不动。
const EMOTION_ACTIONS: Record<string, string> = {
  开心: "giggle", 生气: "shake", 伤心: "sigh", 惊讶: "surpriseaction",
  害羞: "shyaction", 撒娇: "shyaction", 疲惫: "doze", 疑惑: "lookaround",
};
const STATE_REACTIONS: Record<string, string> = { happy: "smile", think: "halfLidded", sleep: "halfLidded" };
// 气泡跟随情绪：只映射到九张符号气泡，仅在气泡开关打开时由播放器显示。
const EMOTION_BUBBLES: Record<string, string> = {
  开心: "sparkle", 生气: "rage", 伤心: "sweat", 惊讶: "alert",
  疑惑: "question", 害羞: "heart", 撒娇: "heart", 疲惫: "zzz", 默认: "",
};
// 说话期间改用「说话表情」：眼保持半开、嘴型带情绪，比闭眼笑更适合整句流式输出。
// 没有专属说话脸的用放松脸兜底；生气/伤心复用已有的 angryTalk/sadTalk。
const EMOTION_TALK_REACTIONS: Record<string, string> = {
  开心: "happytalk", 害羞: "happytalk", 撒娇: "happytalk",
  生气: "angry", 伤心: "sad", 惊讶: "surprisedtalk",
  疑惑: "relaxtalk", 疲惫: "relaxtalk", 默认: "relaxtalk",
};
const STATE_TALK_REACTIONS: Record<string, string> = { happy: "happytalk", think: "relaxtalk", sleep: "relaxtalk" };

// 点击头部（头顶/头发区域）随机触发：歪头 / 摇头 / 微笑 / 单眨眼。
// 单眨眼再随机左右两只眼睛，与「点具体某只眼睛眨那只」并存。
const HEAD_TAP_REACTIONS = ["tilt", "shake", "smile", "winklaction", "winkaction"];

// 点击胸部/大腿两侧随机冒出的符号气泡；马尾随机触发的动作。
const CHEST_THIGH_BUBBLES = ["scribble", "sweat", "alert"];
const PONYTAIL_ACTIONS = ["sway", "nod", "shake"];
const pickChestThighBubble = () =>
  CHEST_THIGH_BUBBLES[Math.floor(Math.random() * CHEST_THIGH_BUBBLES.length)];
const pickPonytailAction = () =>
  PONYTAIL_ACTIONS[Math.floor(Math.random() * PONYTAIL_ACTIONS.length)];

// 点击嘴：三选一 —— 惊讶+感叹号、摇头、闭眼3秒再睁开+脸红。
const MOUTH_REACTIONS = ["surpriseaction", "shake", "eyesclosed"];
const pickMouthReaction = () =>
  MOUTH_REACTIONS[Math.floor(Math.random() * MOUTH_REACTIONS.length)];

// 点击肚子：气泡在涂鸦/汗滴间随机，动作在左右摇晃/摇头间随机。
const BELLY_BUBBLES = ["scribble", "sweat"];
const BELLY_ACTIONS = ["sway", "shake"];
const pickBellyBubble = () => BELLY_BUBBLES[Math.floor(Math.random() * BELLY_BUBBLES.length)];
const pickBellyAction = () => BELLY_ACTIONS[Math.floor(Math.random() * BELLY_ACTIONS.length)];

export function PetLive2DWindow() {
  const windowRef = useRef(getCurrentWindow());
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const layoutRef = useRef<Layout>({ width: 370, height: 660 });
  const scaleFactorRef = useRef(1);
  const originRef = useRef<{ x: number; y: number } | null>(null);
  const maskRef = useRef<AlphaMask | null>(null);
  const maskBoxRef = useRef<MaskBox | null>(null);
  const maskCssRef = useRef<{ w: number; h: number } | null>(null);
  const ignoreRef = useRef(false);
  const metricsRef = useRef(0);
  const draggingRef = useRef(false);
  const pressRef = useRef<{ x: number; y: number; at: number } | null>(null);
  const lastClickRef = useRef<{ x: number; y: number; at: number } | null>(null);
  const clickTimesRef = useRef<{ at: number; id: string }[]>([]);
  const touchQueue = useRef(Promise.resolve());
  const holdRef = useRef<{ waking: boolean; thinking: boolean } | null>(null);
  const talkExpressionRef = useRef("");
  const lastInteractionRef = useRef(0);
  const readyRef = useRef(false);
  const speakingRef = useRef(false);
  const streamingRef = useRef(false);
  const thinkingRef = useRef(false);
  const talkingRef = useRef(false);
  const dozeUntil = useRef(0);
  const visibleRef = useRef(true);
  const trackingEnabledRef = useRef(true);
  const trackingRangeRef = useRef(DEFAULT_TRACKING_RANGE_PX);
  const faceTrackingRef = useRef(false);
  const autoRotateRef = useRef(true);
  const bubblesRef = useRef(true);
  const chatFeedbackRef = useRef(true);
  const pendingCuesRef = useRef<Array<{ cue: Live2DCue; queuedAt: number }>>([]);
  const cueTimerRef = useRef<number | null>(null);
  const cueHandledRef = useRef("");
  const previewUntilRef = useRef(0);
  const previewTimerRef = useRef<number | null>(null);
  const lastTrackingRef = useRef({ x: 0, y: 0, near: false });
  const lastCursorRef = useRef<{ x: number; y: number; at: number; nearby: boolean } | null>(null);
  const petTimerRef = useRef<number | null>(null);
  const pettingRef = useRef(false);
  const readyTimerRef = useRef<number | null>(null);
  const lastMovedRef = useRef(0);
  const positionedRef = useRef(false);
  const settingsRef = useRef<PetSettingsValues | null>(null);

  const [ready, setReady] = useState(false);
  const [error, setError] = useState("");
  const [settings, setSettings] = useState<PetSettingsValues | null>(null);
  const [wheelScale, setWheelScale] = useState<number | null>(null);
  const [trackingEnabled, setTrackingEnabled] = useState(true);
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    document.documentElement.classList.add("pet-host");
    return () => document.documentElement.classList.remove("pet-host");
  }, []);

  // WebView2 默认拒绝 getUserMedia，只给 pet-live2d 窗口放行摄像头。
  useEffect(() => { void invoke("allow_camera_permission").catch(() => undefined); }, []);

  useEffect(() => { trackingEnabledRef.current = trackingEnabled; }, [trackingEnabled]);

  const sendToPlayer = useCallback((message: PlayerMessage) => {
    iframeRef.current?.contentWindow?.postMessage({ source: "lianxin-live2d-host", ...message }, "*");
  }, []);

  const stopPetting = useCallback(() => {
    if (petTimerRef.current !== null) {
      clearTimeout(petTimerRef.current);
      petTimerRef.current = null;
    }
    if (pettingRef.current) {
      pettingRef.current = false;
      sendToPlayer({ type: "petting", active: false });
    }
  }, [sendToPlayer]);

  // 真正把 cue 发给播放器：逐条白名单过滤，气泡受总开关约束。
  const flushCue = useCallback((cue: Live2DCue) => {
    if (cueHandledRef.current === cue.id) return;
    if (!chatFeedbackRef.current) return;
    cueHandledRef.current = cue.id;
    for (const name of cue.reactions || []) {
      if (CUE_REACTION_WHITELIST.has(name)) {
        sendToPlayer({ type: "react", name, priority: 2 });
      }
    }
    if (cue.bubble && CUE_BUBBLE_WHITELIST.has(cue.bubble) && bubblesRef.current) {
      sendToPlayer({ type: "bubble", name: cue.bubble });
    }
  }, [sendToPlayer]);

  // 收到 cue 后的调度：说话期间的大幅动作挂起到 TTS 结束，其余立即执行。
  const drainPendingCues = useCallback(() => {
    if (cueTimerRef.current !== null) { clearTimeout(cueTimerRef.current); cueTimerRef.current = null; }
    const pending = pendingCuesRef.current;
    pendingCuesRef.current = [];
    for (const item of pending) flushCue(item.cue);
  }, [flushCue]);

  const applyCue = useCallback((cue: Live2DCue | undefined) => {
    if (!cue || !chatFeedbackRef.current) return;
    if (cueHandledRef.current === cue.id || pendingCuesRef.current.some((item) => item.cue.id === cue.id)) return;
    const deferred = (cue.reactions || []).some((name) => CUE_DEFERRED_REACTIONS.has(name));
    if (talkingRef.current && deferred) {
      // 用队列而非单槽：同一回复被两路事件重复送达时，后来的 cue 不能吞掉先挂起的那个。
      pendingCuesRef.current.push({ cue, queuedAt: Date.now() });
      if (cueTimerRef.current !== null) clearTimeout(cueTimerRef.current);
      cueTimerRef.current = window.setTimeout(() => {
        cueTimerRef.current = null;
        drainPendingCues();
      }, CUE_DEFER_TIMEOUT_MS);
      return;
    }
    flushCue(cue);
  }, [flushCue, drainPendingCues]);

  const updateTalking = useCallback(() => {
    const talking = speakingRef.current || streamingRef.current || Date.now() < previewUntilRef.current;
    if (talking === talkingRef.current) return;
    talkingRef.current = talking;
    sendToPlayer({ type: "state", state: talking ? "talking" : "idle", visible: visibleRef.current });
    if (!talking && pendingCuesRef.current.length) drainPendingCues();
  }, [sendToPlayer, drainPendingCues]);

  const startPreview = useCallback((milliseconds: number) => {
    previewUntilRef.current = Date.now() + milliseconds;
    updateTalking();
    if (previewTimerRef.current) clearTimeout(previewTimerRef.current);
    previewTimerRef.current = setTimeout(() => {
      previewTimerRef.current = null;
      updateTalking();
    }, milliseconds);
  }, [updateTalking]);

  const emitMoved = useCallback(async () => {
    const now = Date.now();
    if (now - lastMovedRef.current < 100) return;
    lastMovedRef.current = now;
    try {
      const [position, size] = await Promise.all([windowRef.current.outerPosition(), windowRef.current.outerSize()]);
      originRef.current = { x: position.x, y: position.y };
      await emit("pet-moved", { label: PET_LABELS.live2d, x: position.x, y: position.y, width: size.width, height: size.height });
    } catch {
      // ignore while closing.
    }
  }, []);

  const applyLayout = useCallback(async (nextScale: number) => {
    const window = windowRef.current;
    const factor = await window.scaleFactor().catch(() => 1);
    scaleFactorRef.current = factor;
    const monitor = await currentMonitor().catch(() => null) ?? await primaryMonitor().catch(() => null);
    const area = monitor?.workArea;
    const maxHeight = area ? Math.max(200, Math.round(area.size.height / factor - 70)) : 620;
    const height = Math.max(200, Math.min(Math.round(620 * nextScale), maxHeight));
    const width = Math.max(110, Math.round(height * 0.56));
    const next: Layout = { width, height };
    layoutRef.current = next;
    maskRef.current = null;
    maskBoxRef.current = null;
    maskCssRef.current = null;
    if (!positionedRef.current) {
      await window.setSize(new LogicalSize(width, height)).catch(() => undefined);
      if (area) {
        const x = Math.max(area.position.x, area.position.x + area.size.width - width * factor - 40 * factor);
        const y = Math.max(area.position.y, area.position.y + area.size.height - height * factor - 60 * factor);
        await window.setPosition(new PhysicalPosition(Math.round(x), Math.round(y))).catch(() => undefined);
      }
      positionedRef.current = true;
    } else {
      const [position, outer] = await Promise.all([window.outerPosition(), window.outerSize()]);
      const physicalWidth = width * factor;
      const physicalHeight = height * factor;
      await window.setSize(new LogicalSize(width, height)).catch(() => undefined);
      await window.setPosition(new PhysicalPosition(
        Math.round(position.x + (outer.width - physicalWidth) / 2),
        Math.round(position.y + (outer.height - physicalHeight)),
      )).catch(() => undefined);
    }
    void emitMoved();
    // 尺寸变化后立刻要一帧新 mask，否则在 mask 到达前窗口会短暂判为“全透明”。
    sendToPlayer({ type: "mask-now" });
  }, [emitMoved, sendToPlayer]);

  const loadSettings = useCallback(async () => {
    try {
      const state: PetSettingsState = await lianxinApi.petSettings();
      setSettings(state.values);
      settingsRef.current = state.values;
      // 追踪距离以设置为唯一来源；旧配置缺字段时退回原默认值 420px。
      const range = Number(state.values.live2dTrackingRange);
      trackingRangeRef.current = Number.isFinite(range) ? Math.max(0, Math.min(3000, range)) : DEFAULT_TRACKING_RANGE_PX;
      // 气泡与对话反馈开关以设置为唯一来源：右键菜单切换后保存设置，再由这里同步回来。
      bubblesRef.current = state.values.live2dBubbles !== false;
      chatFeedbackRef.current = state.values.live2dChatFeedback !== false;
      if (!chatFeedbackRef.current) {
        pendingCuesRef.current = [];
        if (cueTimerRef.current !== null) { clearTimeout(cueTimerRef.current); cueTimerRef.current = null; }
      }
      sendToPlayer({ type: "bubbles", active: bubblesRef.current });
    } catch (cause) {
      setError(`设置读取失败：${String(cause)}`);
    }
  }, [sendToPlayer]);
  useEffect(() => { void loadSettings(); }, [loadSettings]);

  useEffect(() => {
    sendToPlayer({ type: "face-delegate", value: settings?.faceDelegate ?? "cpu" });
    sendToPlayer({ type: "face-gain", value: settings?.faceMimicGain ?? 150 });
  }, [settings?.faceDelegate, settings?.faceMimicGain, sendToPlayer]);

  useEffect(() => {
    const percent = settings?.spriteScale ?? 100;
    const next = wheelScale ?? Math.max(0.4, Math.min(3, percent / 100));
    void applyLayout(next);
  }, [settings?.spriteScale, wheelScale, applyLayout]);

  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      const frame = iframeRef.current;
      if (!frame || event.source !== frame.contentWindow) return;
      const data = event.data as PlayerMessage | null;
      if (!data || data.source !== "lianxin-live2d") return;
      if (data.type === "doze") {
        dozeUntil.current = Date.now() + Number(data.duration);
        return;
      }
      if (data.type === "ready") {
        readyRef.current = true;
        setReady(true);
        setError("");
        if (readyTimerRef.current) { clearTimeout(readyTimerRef.current); readyTimerRef.current = null; }
        sendToPlayer({ type: "state", state: "idle", visible: visibleRef.current });
        sendToPlayer({ type: "thinking", active: thinkingRef.current && !speakingRef.current });
        sendToPlayer({ type: "auto-rotate", active: autoRotateRef.current });
        sendToPlayer({ type: "bubbles", active: bubblesRef.current });
        sendToPlayer({ type: "face-delegate", value: settingsRef.current?.faceDelegate ?? "cpu" });
        sendToPlayer({ type: "face-gain", value: settingsRef.current?.faceMimicGain ?? 150 });
        // 页面重载后摄像头已释放，若之前开着就重新打开。
        if (faceTrackingRef.current) sendToPlayer({ type: "face", active: true });
        return;
      }
      if (data.type === "error") {
        setError(String(data.message || "Live2D 加载失败"));
        return;
      }
      if (data.type === "face-status") {
        const state = String(data.state || "");
        if (state === "error") setError(`摄像头面部追踪失败：${String(data.message || "未知原因")}`);
        // delegate 是 GPU 不可用/过慢时的正常回退提示，不弹错误、不影响追踪开关。
        if (state === "off" || state === "error") faceTrackingRef.current = false;
        return;
      }
      if (data.type === "mask-reset") {
        maskRef.current = null;
        maskBoxRef.current = null;
        return;
      }
      if (data.type === "mask") {
        const payload = data as PlayerMessage & MaskMessage;
        const next = gridMask(Number(payload.width) || 0, Number(payload.height) || 0, Array.isArray(payload.values) ? payload.values : []);
        // 只用最新一帧：此前的 OR 累积会让 mask 越滚越大，掩盖真实轮廓。
        maskRef.current = next;
        if (Array.isArray(payload.css) && payload.css.length === 2) {
          const cw = Number(payload.css[0]) || 0;
          const ch = Number(payload.css[1]) || 0;
          if (cw > 0 && ch > 0) maskCssRef.current = { w: cw, h: ch };
        }
        let x0 = next.width, y0 = next.height, x1 = -1, y1 = -1;
        for (let y = 0; y < next.height; y += 1) {
          for (let x = 0; x < next.width; x += 1) {
            if (!next.data[y * next.width + x]) continue;
            if (x < x0) x0 = x;
            if (x > x1) x1 = x;
            if (y < y0) y0 = y;
            if (y > y1) y1 = y;
          }
        }
        maskBoxRef.current = x1 < 0 ? null : { x0, y0, x1, y1 };
        return;
      }
    };
    window.addEventListener("message", handleMessage);
    return () => window.removeEventListener("message", handleMessage);
  }, [sendToPlayer]);

  // 指针在元素外抬起或窗口失焦时，React 的 onPointerUp 不会到达，pressRef 会残留旧坐标，
  // 下一次鼠标单纯掠过就会被误判为拖拽（tilt → question 气泡）。这里做全局兜底清理。
  useEffect(() => {
    const clearPress = () => {
      pressRef.current = null;
      draggingRef.current = false;
      stopPetting();
    };
    window.addEventListener("pointerup", clearPress);
    window.addEventListener("pointercancel", clearPress);
    window.addEventListener("blur", clearPress);
    return () => {
      window.removeEventListener("pointerup", clearPress);
      window.removeEventListener("pointercancel", clearPress);
      window.removeEventListener("blur", clearPress);
    };
  }, [stopPetting]);

  useEffect(() => {
    if (readyTimerRef.current) clearTimeout(readyTimerRef.current);
    readyTimerRef.current = setTimeout(() => {
      readyTimerRef.current = null;
      if (!readyRef.current) setError("Live2D 加载超时，请检查 Live2D/ 资源与后端日志");
    }, 15000);
    return () => { if (readyTimerRef.current) { clearTimeout(readyTimerRef.current); readyTimerRef.current = null; } };
  }, [reloadKey]);

  useEffect(() => {
    let disposed = false;
    let movedUnlisten: (() => void) | undefined;
    const window = windowRef.current;
    void window.onMoved(({ payload }) => {
      originRef.current = { x: payload.x, y: payload.y };
      void emitMoved();
    }).then((unlisten) => { if (disposed) unlisten(); else movedUnlisten = unlisten; }).catch(() => undefined);
    window.outerPosition().then((position) => { originRef.current = { x: position.x, y: position.y }; }).catch(() => undefined);
    return () => { disposed = true; movedUnlisten?.(); };
  }, [emitMoved, sendToPlayer]);

  useEffect(() => {
    let disposed = false;
    const window = windowRef.current;
    // 30Hz 采样：100ms 采样叠加平滑会带来约 250ms 的滞后，鼠标换边时像慢半拍。
    // 上一轮采样未返回时跳过本次，避免慢 IPC 把请求堆起来。
    let trackingBusy = false;
    const trackingTimer = setInterval(async () => {
      if (disposed || trackingBusy) return;
      trackingBusy = true;
      try {
        const frame = iframeRef.current;
        if (!frame || !readyRef.current) return;
        if (!visibleRef.current || !trackingEnabledRef.current || draggingRef.current) {
          lastCursorRef.current = null;
          if (lastTrackingRef.current.x !== 0 || lastTrackingRef.current.y !== 0 || lastTrackingRef.current.near) {
            lastTrackingRef.current = { x: 0, y: 0, near: false };
            sendToPlayer({ type: "tracking", x: 0, y: 0, near: false, active: false });
          }
          return;
        }
        const cursor = await cursorPosition();
        let origin = originRef.current;
        if (!origin) {
          const position = await window.outerPosition();
          origin = { x: position.x, y: position.y };
          originRef.current = origin;
        }
        const x = (cursor.x - origin.x) / scaleFactorRef.current;
        const y = (cursor.y - origin.y) / scaleFactorRef.current;
        const { width, height } = layoutRef.current;
        const margin = trackingRangeRef.current;
        const nearby = x > -margin && x < width + margin && y > -margin && y < height + margin;
        // 快速离开：上一帧还在范围内、这一帧出界且速度 >1500px/s（“别走”）。
        const at = Date.now();
        const previousCursor = lastCursorRef.current;
        const moved = previousCursor ? Math.hypot(x - previousCursor.x, y - previousCursor.y) : 0;
        const speed = previousCursor ? moved / Math.max(1, at - previousCursor.at) * 1000 : 0;
        const fastLeave = Boolean(previousCursor?.nearby) && !nearby && speed > 1500;
        lastCursorRef.current = { x, y, at, nearby };
        // 近身：光标距窗口边缘 120px 以内；app.js 用它抬头直视并微张嘴。
        const edgeX = Math.max(-x, 0, x - width);
        const edgeY = Math.max(-y, 0, y - height);
        const near = Math.hypot(edgeX, edgeY) <= 120;
        const nextX = nearby ? Math.max(-1, Math.min(1, (x - width / 2) / Math.max(1, width * 0.62))) : 0;
        const nextY = nearby ? Math.max(-1, Math.min(1, (height * 0.30 - y) / Math.max(1, height * 0.55))) : 0;
        const previous = lastTrackingRef.current;
        if (Math.abs(nextX - previous.x) > 0.005 || Math.abs(nextY - previous.y) > 0.005 || near !== previous.near) {
          lastTrackingRef.current = { x: nextX, y: nextY, near };
          sendToPlayer({ type: "tracking", x: nextX, y: nextY, near, active: true, leave: fastLeave });
        }
      } catch {
        // Cursor lookups are best-effort.
      } finally {
        trackingBusy = false;
      }
    }, 33);
    const visibilityTimer = setInterval(async () => {
      if (disposed) return;
      try {
        const visible = await window.isVisible();
        if (visible !== visibleRef.current) {
          visibleRef.current = visible;
          sendToPlayer({ type: "state", state: talkingRef.current ? "talking" : "idle", visible });
        }
      } catch {
        // ignore.
      }
    }, 500);
    return () => { disposed = true; clearInterval(trackingTimer); clearInterval(visibilityTimer); };
  }, [sendToPlayer]);

  useEffect(() => {
    if (!ready) return;
    let disposed = false;
    const window = windowRef.current;
    const applyIgnore = async (ignore: boolean) => {
      if (ignore === ignoreRef.current) return;
      ignoreRef.current = ignore;
      await window.setIgnoreCursorEvents(ignore).catch(() => { ignoreRef.current = !ignore; });
    };
    // 「物理像素 / CSS 像素」的实测比例：窗口 outerSize 是物理像素，innerWidth 是 CSS 像素。
    // 直接用它换算，避免 dpr 与实际缩放不一致导致命中点整体偏移。
    const measure = async () => {
      try {
        const size = await window.outerSize();
        const innerW = globalThis.innerWidth || 0;
        if (innerW > 0 && size.width > 0) {
          const per = size.width / innerW;
          if (per > 0.2 && per < 8) metricsRef.current = per;
        }
      } catch {
        // 保持上一次的换算比例。
      }
    };
    void measure();
    const metricsTimer = setInterval(() => void measure(), 2000);
    const tick = async () => {
      if (disposed) return;
      if (!visibleRef.current) return;
      const mask = maskRef.current;
      // 没有 mask 时必须保持可交互：以前在这里直接 return，会把上一次的
      // ignore=true 永久留在窗口上，表现为整块无法点击、拖拽、缩放。
      if (!mask) {
        await applyIgnore(false);
        return;
      }
      try {
        const cursor = await cursorPosition();
        let origin = originRef.current;
        if (!origin) {
          const position = await window.outerPosition();
          origin = { x: position.x, y: position.y };
          originRef.current = origin;
        }
        const per = metricsRef.current || windowDevicePixelRatio();
        const css = maskCssRef.current ?? { w: layoutRef.current.width, h: layoutRef.current.height };
        const x = (cursor.x - origin.x) / per;
        const y = (cursor.y - origin.y) / per;
        const gridX = (x / Math.max(1, css.w)) * mask.width;
        const gridY = (y / Math.max(1, css.h)) * mask.height;
        const box = maskBoxRef.current;
        const inBox = Boolean(box) && gridX >= box!.x0 - 3 && gridX <= box!.x1 + 3
          && gridY >= box!.y0 - 3 && gridY <= box!.y1 + 3;
        // 角色轮廓 ±3 格内都算可交互，保证边缘也能抓住；其余区域才穿透到桌面。
        const inside = inBox || hitTestMask(mask, gridX, gridY, 2);
        await applyIgnore(!inside);
      } catch {
        if (ignoreRef.current) {
          ignoreRef.current = false;
          await window.setIgnoreCursorEvents(false).catch(() => undefined);
        }
      }
    };
    const timer = setInterval(() => void tick(), 50);
    return () => { disposed = true; clearInterval(timer); clearInterval(metricsTimer); };
  }, [ready]);

  useEffect(() => {
    let disposed = false;
    const unlisteners: Array<() => void> = [];
    const add = (promise: Promise<() => void>) => {
      void promise.then((unlisten) => { if (disposed) unlisten(); else unlisteners.push(unlisten); }).catch(() => undefined);
    };
    add(listen<PetStatePayload>("pet-state", (event) => {
      const payload = event.payload;
      if (!payload) return;
      if (payload.kind === "thinking") {
        thinkingRef.current = Boolean(payload.active);
        sendToPlayer({ type: "thinking", active: thinkingRef.current && !speakingRef.current });
      } else if (payload.kind === "speaking") {
        speakingRef.current = Boolean(payload.active);
        if (speakingRef.current) {
          thinkingRef.current = false;
          sendToPlayer({ type: "thinking", active: false });
          // 打字结束到 TTS 开始之间可能有一小段 idle，这里补回本轮说话脸。
          if (talkExpressionRef.current) {
            sendToPlayer({ type: "react", name: talkExpressionRef.current, priority: 1 });
          }
        }
        updateTalking();
      } else if (payload.kind === "streaming") {
        streamingRef.current = Boolean(payload.active);
        if (!streamingRef.current) {
          previewUntilRef.current = 0;
          if (previewTimerRef.current) {
            clearTimeout(previewTimerRef.current);
            previewTimerRef.current = null;
          }
        }
        updateTalking();
      } else if (payload.kind === "live2d-cue") {
        applyCue(payload.cue);
      } else if (payload.kind === "emotion" || payload.kind === "base") {
        const talking = streamingRef.current || speakingRef.current;
        const talkName = (payload.emotion && EMOTION_TALK_REACTIONS[payload.emotion])
          || (payload.state && STATE_TALK_REACTIONS[payload.state]) || "";
        const name = talking
          ? talkName
          : (payload.emotion && EMOTION_REACTIONS[payload.emotion])
            || (payload.state && STATE_REACTIONS[payload.state]);
        talkExpressionRef.current = talking ? talkName : "";
        // 本轮已被 cue 接管时只保留说话脸，避免 EMOTION_ACTIONS 与 cue 叠成双触发。
        const suppressed = payload.suppressEmotion === true;
        if (!suppressed) {
          const action = payload.emotion && EMOTION_ACTIONS[payload.emotion];
          if (action) sendToPlayer({ type: "react", name: action, priority: 1 });
        }
        // 被 cue 接管时跳过普通情绪表情，只保留说话脸（talking 时 name 即 talkName），
        // 否则 cue 的 shysmile 会被紧随其后的 smile/happytalk 覆盖，表现为表情闪一下就变。
        if (name && (!suppressed || talking)) sendToPlayer({ type: "react", name, priority: 1 });
        // 情绪气泡单独发：说话期间也要保持；被 cue 接管时让位给 cue 指定的气泡。
        if (!suppressed) {
          const bubble = (payload.emotion && EMOTION_BUBBLES[payload.emotion])
            || (payload.state === "sleep" ? "zzz" : "");
          if (bubble && bubblesRef.current) sendToPlayer({ type: "bubble", name: bubble });
        }
      }
    }));
    add(listen<{ text?: string }>("pet-preview", (event) => {
      const text = String(event.payload?.text || "").trim();
      if (!text) return;
      sendToPlayer({ type: "speech", text });
      if (speakingRef.current) return;
      sendToPlayer({ type: "react", name: "nod", priority: 1 });
      if (!streamingRef.current) startPreview(Math.max(1500, Math.min(14000, text.length * 60)));
    }));
    add(listen("pet-exit", () => { void windowRef.current.destroy(); }));
    add(listen<{ visible?: boolean }>("pet-set-visible", (event) => {
      if (!event.payload?.visible) { stopPetting(); draggingRef.current = false; }
      const window = windowRef.current;
      if (event.payload?.visible) void window.show().catch(() => undefined);
      else void window.hide().catch(() => undefined);
    }));
    add(listen("pet-settings-updated", () => { setWheelScale(null); void loadSettings(); }));
    return () => { disposed = true; unlisteners.forEach((unlisten) => unlisten()); };
  }, [loadSettings, sendToPlayer, startPreview, updateTalking, stopPetting, applyCue]);

  useEffect(() => {
    const window = windowRef.current;
    return () => {
      clearTimeout(previewTimerRef.current ?? undefined);
      if (cueTimerRef.current !== null) clearTimeout(cueTimerRef.current);
      pendingCuesRef.current = [];
      sendToPlayer({ type: "dispose" });
    };
  }, [sendToPlayer]);

  // noBubble：动作照常播放，但不带出自动气泡（拖拽时屏蔽「歪头 → 问号」）。
  const reaction = (name: string, priority = 2, noBubble = false) => {
    sendToPlayer({ type: "react", name, priority, noBubble });
  };

  // 摄像头追踪走在 Live2D 页面里（它才能直接拿到 getUserMedia），宿主只管开关。
  const toggleFaceTracking = useCallback(() => {
    const next = !faceTrackingRef.current;
    faceTrackingRef.current = next;
    sendToPlayer({ type: "face", active: next });
  }, [sendToPlayer]);

  const toggleAutoRotate = useCallback(() => {
    const next = !autoRotateRef.current;
    autoRotateRef.current = next;
    sendToPlayer({ type: "auto-rotate", active: next });
  }, [sendToPlayer]);

  const toggleBubbles = useCallback(() => {
    const next = !bubblesRef.current;
    bubblesRef.current = next;
    sendToPlayer({ type: "bubbles", active: next });
    // 写回设置，让设置面板与右键菜单双向同步；事件回来后 loadSettings 会再确认一次。
    void lianxinApi.savePetSettings({ values: { live2dBubbles: next } })
      .then((state) => {
        settingsRef.current = state.values;
        setSettings(state.values);
      })
      .catch(() => undefined);
  }, [sendToPlayer]);

  const toggleChatFeedback = useCallback(() => {
    const next = !chatFeedbackRef.current;
    chatFeedbackRef.current = next;
    if (!next) {
      pendingCuesRef.current = [];
      if (cueTimerRef.current !== null) { clearTimeout(cueTimerRef.current); cueTimerRef.current = null; }
    }
    void lianxinApi.savePetSettings({ values: { live2dChatFeedback: next } })
      .then((state) => {
        settingsRef.current = state.values;
        setSettings(state.values);
      })
      .catch(() => undefined);
  }, []);

  const showMenu = async () => {
    const item = ([label, name]: [string, string]) => MenuItem.new({ text: label, action: () => reaction(name) });
    const gestureItems = await Promise.all(GESTURE_REACTIONS.map(item));
    const idleItems = await Promise.all(IDLE_REACTIONS.map(item));
    const expressionItems = await Promise.all(EXPRESSION_REACTIONS.map(item));
    const talkItems = await Promise.all(TALK_EXPRESSION_REACTIONS.map(item));
    const poseItems = await Promise.all(POSE_REACTIONS.map(item));
    const bubbleItems = await Promise.all(BUBBLE_REACTIONS.map(([label, name]) =>
      MenuItem.new({ text: label, action: () => sendToPlayer({ type: "bubble", name }) }),
    ));
    const reactionMenu = await Submenu.new({
      text: "互动动作与表情",
      items: [
        await Submenu.new({ text: "主动作", items: gestureItems }),
        await Submenu.new({ text: "待机动作", items: idleItems }),
        await Submenu.new({ text: "表情", items: expressionItems }),
        await Submenu.new({ text: "说话表情", items: talkItems }),
        await Submenu.new({ text: "组合表情", items: poseItems }),
        await Submenu.new({ text: "情绪气泡", items: bubbleItems }),
      ],
    });
    const tracking = await CheckMenuItem.new({
      text: "视线跟随鼠标（附近）",
      checked: trackingEnabledRef.current,
      action: () => setTrackingEnabled((value) => !value),
    });
    const autoRotate = await CheckMenuItem.new({
      text: "待机动作轮播",
      checked: autoRotateRef.current,
      action: () => toggleAutoRotate(),
    });
    const face = await CheckMenuItem.new({
      text: "摄像头直播模式（面部追踪）",
      checked: faceTrackingRef.current,
      action: () => toggleFaceTracking(),
    });
    const bubbles = await CheckMenuItem.new({
      text: "情绪气泡（随动作/情绪显示）",
      checked: bubblesRef.current,
      action: () => toggleBubbles(),
    });
    const chatFeedback = await CheckMenuItem.new({
      text: "对话时表情反馈",
      checked: chatFeedbackRef.current,
      action: () => toggleChatFeedback(),
    });
    const items: Array<MenuItem | PredefinedMenuItem | CheckMenuItem | Submenu> = [
      reactionMenu,
      tracking,
      autoRotate,
      face,
      bubbles,
      chatFeedback,
      await CheckMenuItem.new({
        text: "交互反馈语言",
        checked: !!settingsRef.current?.live2dInteractionLanguage,
        action: () => {
          const enabled = !settingsRef.current?.live2dInteractionLanguage;
          void lianxinApi.savePetSettings({ values: { live2dInteractionLanguage: enabled } })
            .then(({ values }) => {
              settingsRef.current = values;
              setSettings(values);
              return emit("live2d-language-changed", values.live2dInteractionLanguage);
            }).catch(() => undefined);
        },
      }),
      await PredefinedMenuItem.new({ item: "Separator" }),
      await MenuItem.new({ text: "试播说话动作", action: () => { sendToPlayer({ type: "react", name: "nod", priority: 2 }); startPreview(12000); } }),
      await MenuItem.new({ text: "停止试播", action: () => { previewUntilRef.current = 0; updateTalking(); } }),
      await MenuItem.new({ text: "隐藏/显示对话窗口", action: () => { void emit("pet-toggle-chat"); } }),
      await MenuItem.new({ text: "退出 Live2D 模式", action: () => { void emit("pet-exit"); void windowRef.current.destroy(); } }),
    ];
    const menu = await Menu.new({ items });
    await menu.popup().catch(() => undefined);
  };

  // 把点击位置换算到人物包围盒内的归一化坐标，供多个敏感区域复用。
  const normalizedHit = (x: number, y: number) => {
    const mask = maskRef.current;
    const css = maskCssRef.current;
    const box = maskBoxRef.current;
    if (!mask || !css || !box) return null;
    const gx = (x / css.w) * mask.width;
    const gy = (y / css.h) * mask.height;
    return {
      rx: (gx - box.x0) / Math.max(1, box.x1 - box.x0),
      ry: (gy - box.y0) / Math.max(1, box.y1 - box.y0),
    };
  };

  // 源图包围盒约 (100,9)-(901,1535)。下列区域由 rig.json 的五官/耳朵坐标归一化得到。
  // 眼睛：eyeA (465,359) 为画面左眼、eyeB (585,362) 为画面右眼，中心 rx≈0.46/0.61、ry≈0.23。
  // 点哪只眨哪只：左眼用 winklaction（eyeOpen），右眼用 winkaction（eyeOpenL）。
  const isLeftEyeClick = (x: number, y: number) => {
    const hit = normalizedHit(x, y);
    return !!hit && hit.ry >= 0.20 && hit.ry <= 0.26 && hit.rx >= 0.41 && hit.rx <= 0.51;
  };
  const isRightEyeClick = (x: number, y: number) => {
    const hit = normalizedHit(x, y);
    return !!hit && hit.ry >= 0.20 && hit.ry <= 0.26 && hit.rx >= 0.56 && hit.rx <= 0.66;
  };

  // 嘴巴：mouth (516,425)，中心 rx≈0.52、ry≈0.27。放在眼睛之后判定，避免边缘重叠误判。
  const isMouthClick = (x: number, y: number) => {
    const hit = normalizedHit(x, y);
    return !!hit && hit.ry >= 0.265 && hit.ry <= 0.30 && hit.rx >= 0.47 && hit.rx <= 0.57;
  };

  // 耳朵：earL (405,361) / earR (645,361)，中心 rx≈0.39/0.69、ry≈0.23。
  const isEarClick = (x: number, y: number) => {
    const hit = normalizedHit(x, y);
    return !!hit && hit.ry >= 0.19 && hit.ry <= 0.27
      && ((hit.rx >= 0.35 && hit.rx <= 0.43) || (hit.rx >= 0.65 && hit.rx <= 0.73));
  };

  // 胸腹区域：普通脸红。
  const isBlushClick = (x: number, y: number) => {
    const hit = normalizedHit(x, y);
    return !!hit && hit.ry >= 0.30 && hit.ry <= 0.62 && Math.abs(hit.rx - 0.47) <= 0.24;
  };

  // 大腿中间（含原「大腿内侧」）：源图包围盒约 (100,9)-(901,1535)，
  // 归一化 rx 0.43-0.59、ry 0.72-1.0。单击统一走踮脚尖 + 脸红 + 愤怒气泡。
  const isThighClick = (x: number, y: number) => {
    const hit = normalizedHit(x, y);
    return !!hit && hit.ry >= 0.72 && hit.ry <= 1.0 && hit.rx >= 0.43 && hit.rx <= 0.59;
  };

  // 肚子：胸口下方到腰带之间，源图 img x 0.42-0.58 / y 0.58-0.70，
  // 换算 rig rx 0.41-0.62、ry 0.58-0.70。判定放在胸腹脸红与腰侧之前，避免被抢。
  const isBellyClick = (x: number, y: number) => {
    const hit = normalizedHit(x, y);
    return !!hit && hit.ry >= 0.58 && hit.ry <= 0.70 && hit.rx >= 0.41 && hit.rx <= 0.62;
  };

  // 腰侧（胸腹外侧到胯部）：伸懒腰。比中间脸红区更靠外，避免抢走胸腹点击。
  const isStretchClick = (x: number, y: number) => {
    const hit = normalizedHit(x, y);
    return !!hit && hit.ry >= 0.63 && hit.ry <= 0.80
      && ((hit.rx >= 0.17 && hit.rx <= 0.36) || (hit.rx >= 0.58 && hit.rx <= 0.77));
  };

  // 领带：源图红色领带约 img(0.47-0.58, 0.34-0.50) → rig rx 0.46-0.60、ry 0.34-0.51。
  // 它落在胸腹脸红区内，必须比 isBlushClick 先判定，避免误触发脸红。
  const isTieClick = (x: number, y: number) => {
    const hit = normalizedHit(x, y);
    return !!hit && hit.ry >= 0.34 && hit.ry <= 0.51 && hit.rx >= 0.46 && hit.rx <= 0.60;
  };

  // 胸部：领带两侧的胸口区域（黑马甲上部），rig ry 0.40-0.60、rx 0.30-0.70。
  // 与领带区互斥，判定在领带之后。
  const isChestClick = (x: number, y: number) => {
    const hit = normalizedHit(x, y);
    return !!hit && hit.ry >= 0.40 && hit.ry <= 0.60
      && hit.rx >= 0.30 && hit.rx <= 0.70 && !isTieClick(x, y);
  };

  // 单马尾：源图左侧银白发束，从 img(≈0.42,0.05) 斜垂到 img(≈0.14,0.60)。
  // 换算成 rig 是一条斜带，用「给定 ry 时的中心 rx ± 容差」判定。
  const isPonytailClick = (x: number, y: number) => {
    const hit = normalizedHit(x, y);
    if (!hit || hit.ry < 0.06 || hit.ry > 0.62) return false;
    // 上段靠右（rx≈0.42），下段靠左（rx≈0.06），近似线性。
    const centerRx = 0.42 - (hit.ry - 0.06) * (0.36 / 0.56);
    return Math.abs(hit.rx - centerRx) <= 0.09;
  };

  // 手：左手 img≈(0.16,0.94) → rig rx≈0.08；右手 img≈(0.84,0.92) → rig rx≈0.95。
  // 都在 ry 0.84 以下、画面最两侧，与腰侧 stretch 区不重叠。
  const isHandClick = (x: number, y: number) => {
    const hit = normalizedHit(x, y);
    return !!hit && hit.ry >= 0.84
      && ((hit.rx >= 0.02 && hit.rx <= 0.16) || (hit.rx >= 0.87 && hit.rx <= 1.02));
  };

  // 大腿（不含两腿之间的私处）：ry 0.80 以下、左右两腿，排除 isThighClick 的中间区。
  // 下限 0.80 与腰侧 stretch 区（ry 到 0.80）错开，互不抢点击。
  const isThighSideClick = (x: number, y: number) => {
    const hit = normalizedHit(x, y);
    return !!hit && hit.ry >= 0.80 && hit.ry <= 1.0
      && ((hit.rx >= 0.26 && hit.rx <= 0.43) || (hit.rx >= 0.59 && hit.rx <= 0.76));
  };

  function partAt(x: number, y: number) {
    if (isThighClick(x, y)) return "inner";
    if (isEarClick(x, y)) return "ear";
    if (isLeftEyeClick(x, y)) return "leftEye";
    if (isRightEyeClick(x, y)) return "rightEye";
    if (isMouthClick(x, y)) return "mouth";
    if (isTieClick(x, y)) return "tie";
    if (isPonytailClick(x, y)) return "ponytail";
    if (isBellyClick(x, y)) return "belly";
    if (isChestClick(x, y)) return "chest";
    if (isHandClick(x, y)) return (normalizedHit(x, y)?.rx ?? 0) < 0.5 ? "leftHand" : "rightHand";
    if (isStretchClick(x, y)) return "waist";
    if (isBlushClick(x, y)) return "torso";
    if (isThighSideClick(x, y)) return "leg";
    return y < layoutRef.current.height * 0.38 ? "head" : "body";
  }

  function feedback(part: string, gesture: string, reaction: string, count: number,
                    id: string, replaces: string[] = [], duration = 0) {
    const hold = gesture === "hold" ? holdRef.current : null;
    const waking = hold?.waking ?? (Date.now() < dozeUntil.current);
    dozeUntil.current = 0;
    const thinking = !!hold?.thinking || thinkingRef.current;
    const event = { id, part, gesture, reaction, count, waking };
    const settings = settingsRef.current;
    if (settings?.live2dTouchMemory || settings?.live2dTouchStats) {
      // Preserve arrival order so a double/rapid gesture can replace preceding taps.
      touchQueue.current = touchQueue.current.then(async () => {
        await lianxinApi.recordTouch({ ...event, replaces, duration, thinking });
      }).catch(() => undefined);
    }
    if (reaction === "none" || !settings?.live2dInteractionLanguage || thinking ||
        speakingRef.current || streamingRef.current) return;
    void emit("live2d-interaction", event).catch(() => undefined);
  }

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button === 0) {
      pressRef.current = { x: event.clientX, y: event.clientY, at: Date.now() };
      draggingRef.current = false;
      // 捕获指针：即使抬起时已经移出立绘或落在 iframe 上，pointerup 也会回到本元素。
      try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* WebView 可能不支持 */ }
      // 按住头顶/头发 600ms 进入摸头状态；移动超过 10px 会按拖动取消。
      const hit = normalizedHit(event.clientX, event.clientY);
      if (hit && hit.ry <= 0.23 && partAt(event.clientX, event.clientY) === "head") {
        petTimerRef.current = window.setTimeout(() => {
          petTimerRef.current = null;
          pettingRef.current = true;
          holdRef.current = { waking: Date.now() < dozeUntil.current, thinking: thinkingRef.current };
          sendToPlayer({ type: "petting", active: true });
        }, 600);
      }
    } else if (event.button === 1) {
      // 中键：隐藏/显示对话窗口（原右键功能）。
      event.preventDefault();
      void emit("pet-toggle-chat");
    }
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const press = pressRef.current;
    if (!press) return;
    if (!draggingRef.current && Math.hypot(event.clientX - press.x, event.clientY - press.y) > DRAG_THRESHOLD_PX) {
      draggingRef.current = true;
      setTimeout(() => { draggingRef.current = false; }, 1500);
      stopPetting();
      // 拖拽只用 tilt：surprise 会开 A 型嘴，拖拽时不开嘴。
      // 屏蔽自动气泡：拖窗是布局操作，不该弹「疑惑」问号。
      reaction("tilt", 2, true);
      void windowRef.current.startDragging().catch(() => undefined);
    }
  };

  const onPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    } catch { /* ignore */ }
    const press = pressRef.current;
    const wasPetting = pettingRef.current;
    const wasDragging = draggingRef.current;
    pressRef.current = null;
    stopPetting();
    if (press && wasPetting && !wasDragging && event.button === 0) {
      feedback("head", "hold", "petting", 1, crypto.randomUUID(), [], Math.max(0, Date.now() - press.at));
      holdRef.current = null;
    }
    if (!press || wasDragging || event.button !== 0 || wasPetting) {
      draggingRef.current = false;
      return;
    }
    const elapsed = Date.now() - press.at;
    const distance = Math.hypot(event.clientX - press.x, event.clientY - press.y);
    if (elapsed < 800 && distance <= DRAG_THRESHOLD_PX) {
      const now = Date.now();
      // 快速连戳：2.5s 内第 4 下直接生气，不受 800ms 单击冷却限制。
      const id = crypto.randomUUID();
      const taps = clickTimesRef.current.filter((tap) => now - tap.at <= 2500);
      taps.push({ at: now, id });
      clickTimesRef.current = taps;
      const part = partAt(event.clientX, event.clientY);
      if (taps.length >= 4) {
        feedback(part, "rapid", "angry", 4, id, taps.slice(0, -1).map((tap) => tap.id));
        clickTimesRef.current = [];
        lastClickRef.current = null;
        lastInteractionRef.current = now;
        draggingRef.current = false;
        reaction("angry", 3);
        reaction("shake", 3);
        return;
      }
      const prev = lastClickRef.current;
      // 双击按部位区分；priority=3 可打断第一次单击刚触发的动作。
      const isDouble = !!prev && now - prev.at <= 350
        && Math.hypot(event.clientX - prev.x, event.clientY - prev.y) <= 20;
      if (!isDouble && now - lastInteractionRef.current < 800) {
        feedback(part, "tap", "none", taps.length, id);
        lastClickRef.current = { x: event.clientX, y: event.clientY, at: now };
        return;
      }
      lastInteractionRef.current = now;
      lastClickRef.current = isDouble ? null : { x: event.clientX, y: event.clientY, at: now };
      let action = "tap";
      let bubble = "";
      if (isDouble) {
        if (part === "leftEye") action = "winklaction";
        else if (part === "rightEye") action = "winkaction";
        else if (part === "ear") action = "shyaction";
        else if (part === "mouth") action = "surpriseaction";
        else if (isBlushClick(event.clientX, event.clientY)) action = "halfblush";
        else if (part === "inner") { action = "giggle"; bubble = "rage"; }
        else action = event.clientY < layoutRef.current.height * 0.38 ? "headpat" : "giggle";
      } else {
        switch (part) {
          case "inner": action = "tiptoe"; bubble = "rage"; break;
          case "ear": action = "shyaction"; break;
          case "leftEye": action = "winklaction"; break;
          case "rightEye": action = "winkaction"; break;
          case "mouth": action = pickMouthReaction(); break;
          case "tie": action = "stretch"; bubble = "sparkle"; break;
          case "ponytail": action = pickPonytailAction(); break;
          case "belly": action = pickBellyAction(); bubble = pickBellyBubble(); break;
          case "chest": reaction("blush"); action = "shake"; bubble = pickChestThighBubble(); break;
          case "leftHand": action = "lookdownleft"; bubble = "alert"; break;
          case "rightHand": action = "lookdownright"; bubble = "alert"; break;
          case "waist": action = "stretch"; break;
          case "torso": action = "blush"; break;
          case "leg": bubble = pickChestThighBubble(); break;
          case "head": action = HEAD_TAP_REACTIONS[Math.floor(Math.random() * HEAD_TAP_REACTIONS.length)]; break;
        }
      }
      reaction(action, isDouble ? 3 : 2);
      if (action === "tiptoe") reaction("blush");
      if (bubble && bubblesRef.current) sendToPlayer({ type: "bubble", name: bubble });
      feedback(part, isDouble ? "double" : "tap", action, taps.length, id, isDouble ? [taps[taps.length - 2].id] : []);
    }
    draggingRef.current = false;
  };

  const onWheel = (event: WheelEvent) => {
    event.preventDefault();
    const current = wheelScale ?? Math.max(0.4, Math.min(3, (settingsRef.current?.spriteScale ?? 100) / 100));
    const next = Math.max(0.4, Math.min(3, current * (event.deltaY < 0 ? 1.06 : 1 / 1.06)));
    setWheelScale(next);
  };

  return (
    <div
      className="pet-stage"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={() => { pressRef.current = null; draggingRef.current = false; stopPetting(); }}
      onContextMenu={(event) => { event.preventDefault(); void showMenu(); }}
      onWheel={onWheel}
    >
      <iframe
        key={reloadKey}
        ref={iframeRef}
        className="pet-live2d-frame"
        src={`${API_ROOT}/live2d/html`}
        title="莲心 Live2D"
        allow="camera"
        onLoad={() => {
          if (readyRef.current) return;
          if (readyTimerRef.current) clearTimeout(readyTimerRef.current);
          readyTimerRef.current = setTimeout(() => {
            readyTimerRef.current = null;
            if (!readyRef.current) setError("Live2D 加载超时，请检查 Live2D/ 资源与后端日志");
          }, 12000);
        }}
      />
      <div className="pet-live2d-overlay" />
      {error && (
        <div className="pet-error" role="alert">
          {error}
          <button
            type="button"
            style={{ marginLeft: 8, color: "#ffe1e1", background: "transparent", border: "1px solid rgba(255,180,180,.5)", borderRadius: 6, padding: "2px 8px", cursor: "pointer", fontSize: 11 }}
            onClick={() => { setError(""); setReady(false); readyRef.current = false; setReloadKey((key) => key + 1); }}
          >
            重试
          </button>
        </div>
      )}
    </div>
  );
}
