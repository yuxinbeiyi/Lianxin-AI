import { MessageContent } from "./MessageContent";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Camera, CameraOff, Mic, MicOff, PhoneOff, Volume2, VolumeX, X } from "lucide-react";
import "./VideoCallPanel.css";
import { CallAvatar, useCompactCall } from "./CallAvatar";
import { lianxinApi } from "../services/lianxinApi";

type VoiceEvent = {
  id: number;
  type: string;
  state?: string;
  content?: string;
  error?: string;
  progress?: number | null;
  ts?: number;
  sessionId?: string;
};

const API = "http://127.0.0.1:8766/api/video-call/assets/";
// 摄像头画面复用环境感知的后端单一采集源；前端不再 getUserMedia。
const VISION_FRAME_URL = "http://127.0.0.1:8766/api/vision/frame";
const states: Record<string, string> = {
  CONNECTING: "莲心等待中…", LISTENING: "可以直接说话", PROCESSING: "莲心思考中…",
  SPEAKING: "莲心正在说话", USER_SPEAKING: "莲心倾听中…", ERROR: "语音识别暂不可用",
  STOPPED: "通话已结束", ENDED: "通话已结束",
};
const asset = (name: string) => `${API}${encodeURIComponent(name)}`;

// Keep a late stop from a previous panel ahead of the next dial.
let visionQueue = Promise.resolve();
function queueVision(action: () => Promise<void>) {
  visionQueue = visionQueue.then(action, action);
  return visionQueue;
}
let voiceQueue = Promise.resolve();
function queueVoice(action: () => Promise<unknown>) {
  const result = voiceQueue.then(action);
  voiceQueue = result.then(() => undefined, () => undefined);
  return result;
}

export function VideoCallPanel({ onClose, userAvatar, ttsNotice }: { ttsNotice?: string; onClose: () => void; userAvatar?: string }) {
  const [animated, setAnimated] = useState(false);
  const [headphones, setHeadphones] = useState(false);
  const [proactive, setProactive] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const micRef = useRef(true);
  const [mic, setMic] = useState(true);
  const [speaker, setSpeaker] = useState(true);
  const [subtitles, setSubtitles] = useState(true);
  const [state, setState] = useState("CONNECTING");
  const [stage, setStage] = useState("");
  const [elapsed, setElapsed] = useState(0);
  const [waitingVoice, setWaitingVoice] = useState(false);
  const [sttReady, setSttReady] = useState(false);
  const [sttFailed, setSttFailed] = useState(false);
  const [events, setEvents] = useState<VoiceEvent[]>([]);
  const [error, setError] = useState("");
  const { compact, toggleCompact, resizing } = useCompactCall(setError);
  const [seconds, setSeconds] = useState(0);
  const [wave, setWave] = useState(false);
  const [videoName, setVideoName] = useState("startup.mp4");
  const [cameraOn, setCameraOn] = useState(false);
  const [modelState, setModelState] = useState("loading");
  const [waitingQuestion, setWaitingQuestion] = useState(false);
  const [cameraBusy, setCameraBusy] = useState(false);
  const [cameraError, setCameraError] = useState("");
  const [observation, setObservation] = useState("");


  // 预览改为后端 MJPEG 帧流（与环境感知同源），无需前端 MediaStream。
  const [previewTick, setPreviewTick] = useState(0);
  const sessionRef = useRef("");
  const mountedRef = useRef(true);
  const latest = useMemo(
    () => [...events].reverse().find((item) => item.type === "voice.reply" || item.type === "voice.transcript"),
    [events],
  );
  const [draft, setDraft] = useState("");
  const [partial, setPartial] = useState("");
  const [sending, setSending] = useState(false);
  const [chatOpen, setChatOpen] = useState(true);
  const [readAloud, setReadAloud] = useState(false);
  const audioEnabled = useRef(false);
  audioEnabled.current = speaker && readAloud;
  const [age, setAge] = useState<number | null>(null);
  const log = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (log.current) log.current.scrollTop = log.current.scrollHeight;
  }, [events, chatOpen, sending, partial]);

  const prepareVision = () => {
    setModelState("loading");
    setCameraError("");
    void queueVision(lianxinApi.prepareCallVision).catch(() => setModelState("failed"));
  };
  useEffect(() => {
    let active = true;
    queueMicrotask(() => { if (active) prepareVision(); });
    return () => {
      active = false;
      void queueVision(lianxinApi.finishCallVision).catch(() => undefined);
    };
  }, []);
  useEffect(() => {
    if (!cameraOn && modelState !== "loading") return;
    let disposed = false;
    let timer = 0;
    async function refresh() {
      try {
        const info = await lianxinApi.videoCallSession();
        if (disposed) return;
        setWaitingVoice(!!info.waitingVoice);
        if (!cameraOn) {
          if (info.modelState && info.modelState !== "idle") setModelState(info.modelState);
        } else if (!info.cameraOn || info.sessionId !== sessionRef.current) {
          sessionRef.current = "";
          setCameraOn(false);
          setCameraError("视频会话已结束，请重新开启摄像头");
          return;
        } else {
          setModelState(info.modelState);
          setWaitingQuestion(info.waitingQuestion);
          setCameraError(info.error || "");
          setAge(info.latestObservation?.ageSeconds ?? null);
          setObservation(info.latestObservation?.text || "");
        }
      } catch {
        if (!disposed && cameraOn) setCameraError("视觉状态暂不可用");
      }
      if (!disposed) timer = window.setTimeout(refresh, cameraOn ? 1500 : 800);
    }
    void refresh();
    return () => { disposed = true; window.clearTimeout(timer); };
  }, [cameraOn, modelState]);

  const stream = useRef<AbortController | null>(null);


  async function send() {
    const text = draft.trim();
    if (!text || sending) return;
    setSending(true);
    setDraft("");
    const append = (type: string, content: string) =>
      setEvents(rows => [...rows, { id: Date.now(), type, content }].slice(-150));
    append("user", text);
    const controller = new AbortController();
    stream.current = controller;
    let answer = "";
    let completed = false;
    try {
      for await (const event of lianxinApi.streamChat(text, [], {}, undefined, undefined, controller.signal)) {
        if (controller.signal.aborted || !mountedRef.current) return;
        if (event.type === "started" && event.streamId) {
          const id = event.streamId;
          controller.signal.addEventListener("abort", () => {
            void lianxinApi.cancelChat(id).catch(() => undefined);
          }, { once: true });
        }
        if (event.type === "error") throw new Error(event.error || "回复失败");
        if (event.type === "stream_round_start") answer = "";
        if (event.type === "delta") answer += event.content || "";
        if (event.type === "completed") {
          answer = (event.message?.content ?? answer).trim();
          completed = true;
          break;
        }
        setPartial(answer);
      }
      if (controller.signal.aborted || !mountedRef.current) return;
      if (!completed) throw new Error("回复连接中断");
      if (!answer) throw new Error("没有收到回复");
      append("assistant", answer);
      if (audioEnabled.current) void lianxinApi.speak(answer).catch(() => setError("朗读失败"));
    } catch (exc) {
      if (controller.signal.aborted) {
        if (mountedRef.current) append("assistant", answer + "（已停止接收）");
        return;
      }
      append("error", "发送失败：" + String(exc));
      setDraft(value => value || text);
    } finally {
      stream.current = null;
      setPartial("");
      setSending(false);
    }
  }

  const retry = () => {
    setError("");
    setSttFailed(false);
    setStage("");
    setElapsed(0);
    setState("CONNECTING");
    setVideoName("startup.mp4");
    setAnimated(false);
    setAttempt(n => n + 1);
  };

  const stopCamera = useCallback(() => {
    const sessionId = sessionRef.current;
    sessionRef.current = "";
    if (sessionId) void lianxinApi.stopVideoCallCamera().catch(() => undefined);
    if (mountedRef.current) {
      setCameraOn(false);
      setWaitingQuestion(false);
      setObservation("");
      setAge(null);
      setCameraError("");
    }
  }, []);

  const startCamera = useCallback(async () => {
    setCameraBusy(true);
    setCameraError("");
    try {
      // 不再调用 getUserMedia：后端 camera_acquire("video-call") 会拉起或复用
      // 环境感知的单一摄像头采集源，帧由 vision_runtime 直接投递给观察会话。
      const session = await lianxinApi.startVideoCallCamera(proactive);
      if (!mountedRef.current) {
        void lianxinApi.stopVideoCallCamera().catch(() => undefined);
        return;
      }
      sessionRef.current = session.sessionId;
      setCameraOn(true);
      // 刷新 <img> key，确保重新订阅 MJPEG 流（避免复用旧连接缓存）。
      setPreviewTick((value) => value + 1);
    } catch (exc) {
      setCameraError(exc instanceof Error ? exc.message : String(exc));
    } finally {
      setCameraBusy(false);
    }
  }, [proactive]);

  useEffect(() => {
    let cursor = 0;
    let disposed = false;
    let polling = false;
    let connected = false;
    let started = false;
    let timer: number | undefined;
    const fail = (message: string) => {
      if (disposed) return;
      disposed = true;
      window.clearInterval(timer);
      window.clearTimeout(timeout);
      setSttFailed(true);
      setSttReady(false);
      setError(message);
      void queueVoice(() => lianxinApi.stopVoice()).catch(exc => setError(String(exc)));
    };
    const timeout = window.setTimeout(() => fail("接听超时，请重试或继续发消息"), 60000);
    const poll = async () => {
      if (polling || disposed) return;
      polling = true;
      try {
        const result = await lianxinApi.voiceEvents(cursor);
        if (disposed) return;
        const voice = result.voice;
        if (!voice?.active || voice.error) return fail(voice?.error || "语音服务已停止");
        if (!connected) setStage(voice.stage || "");
        if (!connected && voice.ready) {
          connected = true;
          window.clearTimeout(timeout);
          setState(voice.state);
          setSttReady(true);
        }
        cursor = result.latest;
        if (!result.items.length) return;
        setEvents((current) => [...current, ...result.items.filter(item =>
          (!item.sessionId || item.sessionId === sessionRef.current) &&
          (item.type === "voice.reply" || item.type === "voice.transcript"))].slice(-150));
        result.items.forEach((item) => {
          if (item.type === "voice.state" && item.state) setState(item.state);
          if (item.type === "voice.transcript") setWave(true);
          if (item.type === "voice.tts" && item.state) {
            setState(item.state === "speaking" ? "SPEAKING" : "LISTENING");
            setWave(item.state === "speaking");
          }
          if (item.type === "voice.error") {
            setState("ERROR");
            setError(item.error || "语音通话发生错误");
          }
        });
      } catch (exc) {
        if (!disposed) setError(String(exc));
      } finally { polling = false; }
    };
    void queueVoice(async () => {
      if (disposed) return;
      cursor = (await lianxinApi.voiceEvents(0)).latest;
      if (disposed) return;
      started = true;
      await lianxinApi.startVoice(headphones);
      if (disposed) return;
      await lianxinApi.setVoiceMic(!micRef.current, headphones);
      if (!speaker) await lianxinApi.setCallSpeaker(false);
      if (disposed) return;
      timer = window.setInterval(() => void poll(), 350);
      void poll();
    }).catch(exc => fail(String(exc)));
    return () => {
      window.clearTimeout(timeout);
      window.clearInterval(timer);
      if (started && !disposed) void queueVoice(() => lianxinApi.stopVoice());
      disposed = true;
    };
  }, [attempt]);

  useEffect(() => {
    if (!sttReady) return;
    const start = Date.now();
    setSeconds(0);
    const timer = window.setInterval(() => setSeconds(Math.floor((Date.now() - start) / 1000)), 1000);
    return () => window.clearInterval(timer);
  }, [sttReady]);

  useEffect(() => {
    if (state !== "SPEAKING" && state !== "USER_SPEAKING") setWave(false);
  }, [state]);

  // StrictMode 下 effect 会经历 mount → cleanup → mount 两轮。
  // 过去这里只有 cleanup（把 mountedRef 永久置 false），二次 mount 后没有复位，
  // startCamera 拿到流后会误判组件已卸载而立即 stop，表现就是摄像头亮一下就灭。
  // setup/cleanup 必须成对：setup 复位为 true，cleanup 才置 false。
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      stream.current?.abort();
      stopCamera();
    };
  }, [stopCamera]);

  const changeInput = (next: boolean, headset: boolean) => {
    micRef.current = next;
    setMic(next);
    setHeadphones(headset);
    void queueVoice(() => lianxinApi.setVoiceMic(!next, headset)).catch(exc => {
      micRef.current = mic;
      setMic(mic);
      setHeadphones(headphones);
      setError(String(exc));
    });
  };
  const toggleSpeaker = () => {
    const next = !speaker;
    setSpeaker(next);
    void lianxinApi.setCallSpeaker(next).catch(exc => { setSpeaker(!next); setError(String(exc)); });
  };
  const hangup = () => {
    mountedRef.current = false;
    stream.current?.abort();
    void lianxinApi.stopSpeaking().catch(() => undefined);
    stopCamera();
    onClose();
  };
  useEffect(() => {
    if (sttReady || sttFailed) return;
    const start = Date.now();
    const timer = window.setInterval(() => setElapsed(Math.floor((Date.now() - start) / 1000)), 1000);
    return () => window.clearInterval(timer);
  }, [sttReady, sttFailed, attempt]);

  const speechLabel = !stage ? "正在连接麦克风" : stage.includes("已下载") ? "正在加载语音模型" :
    stage.includes("下载") ? "正在下载语音模型" : stage.includes("回退") ? "切换到 CPU 加载" :
    stage.includes("已就绪") ? "正在接通" : stage.includes("加载") ? "正在加载语音模型" :
    stage.includes("检查") ? "正在检查语音模型" : "正在准备识别环境";
  const modelLabel = modelState === "ready" ? "模型已就绪" : modelState === "remote" ? "使用云端识别" :
    modelState === "failed" ? "暂不可用，可先通话" : waitingVoice ? "等待语音优先加载" : "正在准备视觉模型";
  const visionLabel = waitingQuestion ? "画面连接中，稍后自动回答" :
    modelState === "loading" ? "视觉连接中…" :
    modelState === "failed" || cameraError ? "视觉暂不可用" :
    age === null ? "正在获取画面…" : age > 6 ? "等待新画面" : "画面已连接 · " + age + " 秒前";
  const time = `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;

  return (
    <div className={"video-call-overlay" + (compact ? " call-compact" : "")}>
      <div className="call-layout">
      <section className="video-call-legacy">
        <div className="video-call-media">
          <div className="video-call-blur" />
          {!sttReady ? <div className="call-dial" role="status">
            <div className="dial-rings"><img src={asset("lianxin-poster.jpg")} alt="" /></div>
            <strong>莲心</strong>
            {sttFailed ? <button onClick={retry}>未能接通 · 重试</button>
              : <>
                <span>等待莲心接听 <time aria-live="off">{elapsed} 秒</time></span>
                <div className="dial-progress">
                  <div><Mic size={15} />语音 <b>{speechLabel}</b></div>
                  <div><Camera size={15} />视觉 <b>{modelLabel}</b></div>
                </div>
                <small>{elapsed >= 15 ? "首次加载可能需要一点时间，等待时也可以发消息" : "语音准备好就接通，不用等视觉加载"}</small>
              </>}
          </div> : animated ? <CallAvatar thinking={sending || state === "PROCESSING"}
            speaking={state === "SPEAKING"} reply={events.filter(e => e.type === "assistant" || e.type === "voice.reply").at(-1)?.content || ""}
            fallback={() => { setAnimated(false); setError("角色加载失败，已切回视频"); }} /> : <video
            className="video-call-portrait"
            poster={asset("lianxin-poster.jpg")}
            src={asset(videoName)}
            autoPlay
            muted
            playsInline
            onError={() => setError("莲心视频资源加载失败，请检查后端资源接口")}
            onEnded={() => setVideoName(name => name === "waiting-3.mp4" ? "waiting-1.mp4" : name === "waiting-1.mp4" ? "waiting-2.mp4" : "waiting-3.mp4")}
          />}
          <div className="video-call-top">
            <strong data-tauri-drag-region>莲心 AI 视频聊天</strong>
            <button disabled={resizing} onClick={toggleCompact}>{compact ? "还原" : "置顶小窗"}</button>
            <button disabled={!sttReady} onClick={() => setAnimated(v => !v)}>{animated ? "切回视频" : "Live2D"}</button>
            <span>{sttReady ? "视频通话　" + time : sttFailed ? "文字模式" : "正在呼叫…"}</span>
            {sttReady && !cameraOn && modelState === "loading" && <em>视觉正在后台准备，可以先聊天</em>}
            {sttReady && <em>{mic ? states[state] || state : "麦克风已静音"}</em>}
          </div>
          <div className="video-call-user">
            {!cameraOn && (
              <div
                className="video-call-user-image"
                style={{
                  backgroundImage: userAvatar ? `url(${userAvatar})` : `url(${asset("user-avatar.jpg")})`,
                }}
              />
            )}
            {cameraOn && (
              <img
                key={previewTick}
                className="video-call-camera-preview"
                src={`${VISION_FRAME_URL}?t=${previewTick}`}
                alt="实时摄像头画面"
                onError={() => {
                  // 后端帧流可能正在加载模型，短暂失败后重试订阅。
                  if (cameraOn && mountedRef.current) {
                    window.setTimeout(() => {
                      if (mountedRef.current) setPreviewTick((value) => value + 1);
                    }, 1500);
                  }
                }}
              />
            )}
            <span>{wave ? (state === "SPEAKING" ? "🔊 莲心 · 正在说话" : "🎙 用户 · 正在说话") : (cameraOn ? "🎙 用户 · 摄像头已开启" : "🎙 用户 · 摄像头关闭")}</span>
            <button
              className={`video-call-camera-toggle ${cameraOn ? "is-on" : ""}`}
              onClick={() => void (cameraOn ? stopCamera() : startCamera())}
              disabled={cameraBusy}
            >
              {cameraOn ? <CameraOff size={14} /> : <Camera size={14} />}
              <span>{cameraBusy ? "连接中" : cameraOn ? "关闭摄像头" : "开启摄像头"}</span>
            </button>
            {cameraOn && <span className="video-call-observation" title={observation}>
              {visionLabel}
              {(modelState === "failed" || cameraError) && <button onClick={prepareVision}>重试</button>}
            </span>}
          </div>
          {subtitles && latest?.content && (
            <div className={`video-call-subtitle ${latest.type === "voice.transcript" ? "is-user" : ""}`}>
              {latest.type === "voice.transcript" ? `用户：${latest.content}` : `莲心：${latest.content}`}
            </div>
          )}
          <div className={`video-call-volume-wave ${wave ? "is-active" : ""}`}>
            {[.34, .58, .86, .58, .34].map((height, index) => (
              <i key={index} style={{ height: `${wave ? height * (45 + ((seconds * 3 + index * 11) % 34)) : height * 8}px` }} />
            ))}
          </div>
          {(error || cameraError || ttsNotice) && <p role="status" className="video-call-error">{error || cameraError || ttsNotice}</p>}
        </div>
        <div className="video-call-legacy-controls">
          <button disabled={sttFailed} onClick={() => changeInput(!mic, headphones)} className={!mic ? "is-off" : ""}>
            {mic && !sttFailed ? <Mic size={19} /> : <MicOff size={19} />}<span>{sttFailed ? "不可用" : mic ? "麦克风" : "已静音"}</span>
          </button>
          <button onClick={toggleSpeaker} className={!speaker ? "" : "is-off"}>
            {speaker ? <Volume2 size={19} /> : <VolumeX size={19} />}<span>{speaker ? "扬声器" : "已静音"}</span>
          </button>
          <button onClick={() => setSubtitles((value) => !value)} className={!subtitles ? "is-off" : ""}>
            <span>{subtitles ? "字幕" : "字幕关"}</span>
          </button>
          <button className="call-hangup" onClick={hangup}>
            <PhoneOff size={21} /><span>挂断</span>
          </button>
          <button onClick={() => { if (compact) { toggleCompact(); setChatOpen(true); } else setChatOpen(v => !v); }} aria-expanded={chatOpen}>{chatOpen && !compact ? "收起" : "消息"}</button>
          <button aria-label="关闭" onClick={hangup}><X size={19} /><span>关闭</span></button>
        </div>
      </section>
      {chatOpen && !compact && <section className="call-chat">
        <strong>与莲心的对话</strong>
        {cameraOn && <details>
          <summary>{visionLabel}</summary>
          {cameraError || observation || "尚无观察结果"}
        </details>}
        <div role="log" ref={log}>
          {!events.length && <p>打开摄像头后，可以打字问我「我手里拿着什么？」</p>}
          {events.map((e,i) => e.type === "assistant" || e.type === "voice.reply"
            ? <div className="call-message" key={i}><MessageContent text={e.content || ""} /></div>
            : <p key={i} className={e.type === "user" || e.type === "voice.transcript" ? "mine" : ""}>{e.content}</p>)}
          {sending && (partial ? <MessageContent text={partial} /> : <span role="status">{waitingQuestion ? "等画面连上，我就帮你看。" : "莲心正在思考…"}</span>)}
        </div>
        <div className="call-options">
          <label><input type="checkbox" disabled={cameraOn || cameraBusy} checked={proactive} onChange={e => setProactive(e.target.checked)} /> 主动搭话（开镜头前选择）</label>
          <label><input type="checkbox" checked={headphones} onChange={e => changeInput(mic, e.target.checked)} /> 耳机语音打断</label>
        </div>
        <label><input type="checkbox" checked={readAloud} onChange={e => setReadAloud(e.target.checked)} /> 朗读文字回复</label>
        <form onSubmit={e => { e.preventDefault(); void send(); }}>
          <textarea aria-label="给莲心发消息" placeholder="给莲心发消息…" rows={2} value={draft}
            onChange={e => setDraft(e.target.value)}
            onKeyDown={e => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault(); void send();
              }
            }} />
          {sending
            ? <button type="button" onClick={() => stream.current?.abort()}>停止接收</button>
            : <button disabled={!draft.trim()}>发送</button>}
        </form>
      </section>}
      </div>
    </div>
  );
}
