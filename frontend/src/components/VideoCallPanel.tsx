import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Camera, CameraOff, LoaderCircle, Mic, MicOff, PhoneOff, Volume2, VolumeX, X } from "lucide-react";
import { invoke } from "@tauri-apps/api/core";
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
const FRAME_INTERVAL_MS = 3000;
const states: Record<string, string> = {
  CONNECTING: "莲心等待中…", LISTENING: "可以直接说话", PROCESSING: "莲心思考中…",
  SPEAKING: "莲心正在说话", USER_SPEAKING: "莲心倾听中…", ERROR: "语音识别暂不可用",
  STOPPED: "通话已结束", ENDED: "通话已结束",
};
const asset = (name: string) => `${API}${encodeURIComponent(name)}`;

export function VideoCallPanel({ onClose, userAvatar }: { onClose: () => void; userAvatar?: string }) {
  const [active, setActive] = useState(false);
  const [mic, setMic] = useState(true);
  const [speaker, setSpeaker] = useState(true);
  const [subtitles, setSubtitles] = useState(true);
  const [state, setState] = useState("CONNECTING");
  const [sttReady, setSttReady] = useState(false);
  const [sttStage, setSttStage] = useState("正在检查 FunASR 依赖与模型");
  const [sttProgress, setSttProgress] = useState<number | null>(null);
  const [sttFailed, setSttFailed] = useState(false);
  const [events, setEvents] = useState<VoiceEvent[]>([]);
  const [error, setError] = useState("");
  const [seconds, setSeconds] = useState(0);
  const [wave, setWave] = useState(false);
  const [videoName, setVideoName] = useState("startup.mp4");
  const [cameraOn, setCameraOn] = useState(false);
  const [cameraBusy, setCameraBusy] = useState(false);
  const [cameraError, setCameraError] = useState("");
  const [observation, setObservation] = useState("");

  const mediaRef = useRef<HTMLVideoElement>(null);
  const previewRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const frameTimerRef = useRef<number | null>(null);
  const sessionRef = useRef("");
  const mountedRef = useRef(true);
  // sttStatus 查询成功过就不再用历史事件覆盖，避免旧 error 事件把新状态改回去。
  const sttStatusResolvedRef = useRef(false);

  const latest = useMemo(
    () => [...events].reverse().find((item) => item.type === "voice.reply" || item.type === "voice.transcript"),
    [events],
  );
  // 连接层只表达"STT 未就绪"；视频循环切源属于正常播放，不应重新弹出连接态。
  const videoVisible = sttReady && !sttFailed;

  const resetStt = useCallback(() => {
    setSttReady(false);
    setSttFailed(false);
    setSttStage("正在检查 FunASR 依赖与模型");
    setSttProgress(null);
  }, []);

  const startVoice = useCallback(async () => {
    resetStt();
    try {
      await lianxinApi.startCallSound();
      const result = await lianxinApi.startVoice();
      if (mountedRef.current) {
        setActive(true);
        setState(result.state || "LISTENING");
      }
    } catch (exc) {
      if (mountedRef.current) {
        setState("ERROR");
        setError(String(exc));
        await lianxinApi.stopCallSound().catch(() => undefined);
      }
    }
  }, [resetStt]);

  const retry = useCallback(async () => {
    setError("");
    await lianxinApi.stopVoice().catch(() => undefined);
    await startVoice();
  }, [startVoice]);

  const captureFrame = useCallback(() => {
    const preview = previewRef.current;
    const sessionId = sessionRef.current;
    if (!preview || !sessionId || !preview.videoWidth || preview.readyState < 2) return;
    const canvas = document.createElement("canvas");
    canvas.width = 640;
    canvas.height = Math.max(1, Math.round((preview.videoHeight || 480) * 640 / preview.videoWidth));
    const context = canvas.getContext("2d");
    if (!context) return;
    context.drawImage(preview, 0, 0, canvas.width, canvas.height);
    const image = canvas.toDataURL("image/jpeg", 0.7);
    void lianxinApi.uploadVideoCallFrame(sessionId, image, Date.now()).catch(() => undefined);
  }, []);

  const stopCamera = useCallback(() => {
    if (frameTimerRef.current !== null) {
      window.clearInterval(frameTimerRef.current);
      frameTimerRef.current = null;
    }
    const stream = streamRef.current;
    streamRef.current = null;
    if (stream) stream.getTracks().forEach((track) => track.stop());
    if (previewRef.current) previewRef.current.srcObject = null;
    const sessionId = sessionRef.current;
    sessionRef.current = "";
    if (sessionId) void lianxinApi.stopVideoCallCamera().catch(() => undefined);
    if (mountedRef.current) {
      setCameraOn(false);
      setObservation("");
      setCameraError("");
    }
  }, []);

  const startCamera = useCallback(async () => {
    setCameraBusy(true);
    setCameraError("");
    try {
      // WebView2 默认拒绝摄像头权限，必须在 getUserMedia 之前注册放行回调。
      try { await invoke("allow_camera_permission"); } catch { /* 浏览器预览环境忽略 */ }
      if (!navigator.mediaDevices?.getUserMedia) throw new Error("当前环境不支持摄像头");
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: "user", width: { ideal: 640 }, height: { ideal: 480 } },
        audio: false,
      });
      if (!mountedRef.current) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      streamRef.current = stream;
      const session = await lianxinApi.startVideoCallCamera();
      sessionRef.current = session.sessionId;
      const preview = previewRef.current;
      if (preview) {
        preview.srcObject = stream;
        await preview.play().catch(() => undefined);
      }
      setCameraOn(true);
      if (frameTimerRef.current !== null) window.clearInterval(frameTimerRef.current);
      frameTimerRef.current = window.setInterval(() => { void captureFrame(); }, FRAME_INTERVAL_MS);
      void captureFrame();
    } catch (exc) {
      setCameraError(exc instanceof Error ? exc.message : String(exc));
    } finally {
      setCameraBusy(false);
    }
  }, [captureFrame]);

  useEffect(() => {
    let cursor: number | null = null;
    let disposed = false;
    const poll = async () => {
      try {
        const result = await lianxinApi.voiceEvents(cursor ?? 0);
        if (disposed) return;
        // 首次只对齐字幕游标，但从历史事件恢复 STT 状态：
        // 若模型已常驻（本例 voice.stt=ready），即使 stt/status 接口不可用（旧后端），
        // 也必须知道就绪，否则画面会永远卡在“正在检查 FunASR 依赖与模型”。
        if (cursor === null) {
          cursor = result.latest;
          if (!sttStatusResolvedRef.current) {
            const sttEvent = [...result.items].reverse().find((item) => item.type === "voice.stt");
            if (sttEvent) {
              const ready = sttEvent.state === "ready";
              setSttReady(ready);
              setSttFailed(!ready);
              setSttStage(ready ? "FunASR 已就绪" : "FunASR 加载失败");
              setSttProgress(ready ? 100 : null);
              if (ready) void lianxinApi.stopCallSound().catch(() => undefined);
            }
          }
          return;
        }
        if (!result.items.length) return;
        cursor = result.latest;
        setEvents((current) => [...current, ...result.items].slice(-30));
        result.items.forEach((item) => {
          if (item.type === "voice.state" && item.state) setState(item.state);
          if (item.type === "voice.transcript") setWave(true);
          if (item.type === "voice.stt.progress") {
            const percent = typeof item.progress === "number" ? item.progress : null;
            setSttStage(item.state || "正在初始化 FunASR…");
            setSttProgress(percent !== null && percent >= 0 ? percent : null);
            setSttFailed(percent === -1);
          }
          if (item.type === "voice.stt") {
            const ready = item.state === "ready";
            setSttReady(ready);
            setSttFailed(!ready);
            if (ready) { setSttStage("FunASR 已就绪"); setSttProgress(100); }
            else {
              setSttStage("FunASR 加载失败");
              setError(item.error || "FunASR 加载失败，语音识别暂不可用");
              setState("ERROR");
            }
            void lianxinApi.stopCallSound().catch(() => undefined);
          }
          if (item.type === "voice.tts" && item.state) {
            setState(item.state === "speaking" ? "SPEAKING" : "LISTENING");
            setWave(item.state === "speaking");
          }
          if (item.type === "voice.error") {
            setState("ERROR");
            setError(item.error || "语音通话发生错误");
          }
          if (item.type === "video.camera" && item.state === "off") setCameraOn(false);
          if (item.type === "video.observation") {
            if (item.state === "ok") setObservation(item.content || "");
            else setCameraError(item.error || "视觉分析暂不可用");
          }
        });
      } catch (exc) {
        if (!disposed) setError(String(exc));
      }
    };
    const initialize = async () => {
      void lianxinApi.videoCallSession()
        .then((session) => { if (session.cameraOn) void lianxinApi.stopVideoCallCamera().catch(() => undefined); })
        .catch(() => undefined);
      try {
        const status = await lianxinApi.voiceStatus();
        if (disposed) return;
        if (status.active) {
          setActive(true);
          setState(status.state || "LISTENING");
          // stt/status 是新增接口；旧后端会 404。它的失败不能冒泡到外层
          // 触发 startVoice() → resetStt()，否则刚恢复的就绪态又被清空。
          try {
            const stt = await lianxinApi.sttStatus();
            if (!disposed && stt.ready) {
              sttStatusResolvedRef.current = true;
              setSttReady(true);
              setSttFailed(false);
              setSttStage("FunASR 已就绪");
              setSttProgress(100);
            }
          } catch { /* 旧版本后端无此接口，交给历史事件恢复 */ }
        } else if (!disposed) {
          await startVoice();
        }
      } catch {
        if (!disposed) await startVoice();
      }
    };
    void initialize();
    const timer = window.setInterval(() => void poll(), 350);
    void poll();
    return () => {
      disposed = true;
      window.clearInterval(timer);
      void lianxinApi.stopCallSound().catch(() => undefined);
    };
  }, [startVoice]);

  useEffect(() => {
    const video = mediaRef.current;
    if (!video || !sttReady) return;
    video.load();
    void video.play().catch(() => undefined);
  }, [videoName, sttReady]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      setSeconds((value) => value + (active ? 1 : 0));
      if (state !== "SPEAKING" && state !== "USER_SPEAKING") setWave(false);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [active, state]);

  useEffect(() => () => {
    mountedRef.current = false;
    stopCamera();
    void lianxinApi.stopVoice().catch(() => undefined);
  }, [stopCamera]);

  const toggle = () => {
    setError("");
    if (active) {
      void lianxinApi.stopVoice().then((result) => {
        setActive(false);
        setState(result.state);
      }).catch((exc) => setError(String(exc)));
    } else {
      void startVoice();
    }
  };
  const toggleMic = () => {
    const next = !mic;
    setMic(next);
    void lianxinApi.setVoiceMic(!next).catch((exc) => { setMic(!next); setError(String(exc)); });
  };
  const toggleSpeaker = () => {
    const next = !speaker;
    setSpeaker(next);
    if (!next) void lianxinApi.stopSpeaking().catch(() => undefined);
  };
  const hangup = () => {
    stopCamera();
    void lianxinApi.stopVoice().finally(() => {
      setActive(false);
      setState("ENDED");
      onClose();
    });
  };
  const time = `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;

  return (
    <div className="video-call-overlay">
      <section className="video-call-legacy">
        <div className="video-call-media">
          <div className="video-call-blur" />
          <video
            ref={mediaRef}
            className="video-call-portrait"
            poster={asset("lianxin-poster.jpg")}
            src={sttReady ? asset(videoName) : undefined}
            autoPlay
            muted
            playsInline
            onError={() => setError("莲心视频资源加载失败，请检查后端资源接口")}
            onEnded={() => setVideoName(`waiting-${1 + Math.floor(Math.random() * 3)}.mp4`)}
          />
          {!videoVisible && (
            <div className="video-call-connecting" role="status">
              <div className="video-call-connecting-bg" style={{ backgroundImage: `url(${asset("lianxin-poster.jpg")})` }} />
              <div className="video-call-connecting-body">
                <LoaderCircle size={26} className="video-call-spin" />
                <strong>{sttFailed || (state === "ERROR" && !active) ? "莲心的视频暂时无法连接" : "莲心的视频网络正在尝试连接…"}</strong>
                <span>{sttStage || "正在初始化 FunASR…"}{sttProgress !== null ? ` ${sttProgress}%` : ""}</span>
                {(sttFailed || (state === "ERROR" && !active)) && <button className="video-call-retry" onClick={() => void retry()}>重试连接</button>}
              </div>
            </div>
          )}
          <div className="video-call-top">
            <strong>莲心 AI 视频聊天</strong>
            <span>语音通话&nbsp;&nbsp;{time}</span>
            <em>{states[state] || state}</em>
          </div>
          <div className="video-call-user">
            <div
              className="video-call-user-image"
              style={cameraOn ? undefined : {
                backgroundImage: userAvatar ? `url(${userAvatar})` : `url(${asset("user-avatar.jpg")})`,
              }}
            />
            <video ref={previewRef} className="video-call-camera-preview" style={{ display: cameraOn ? "block" : "none" }} autoPlay muted playsInline />
            <span>{wave ? (state === "SPEAKING" ? "🔊 莲心 · 正在说话" : "🎙 用户 · 正在说话") : (cameraOn ? "🎙 用户 · 摄像头已开启" : "🎙 用户 · 仅语音")}</span>
            <button
              className={`video-call-camera-toggle ${cameraOn ? "is-on" : ""}`}
              onClick={() => void (cameraOn ? stopCamera() : startCamera())}
              disabled={cameraBusy}
            >
              {cameraOn ? <CameraOff size={14} /> : <Camera size={14} />}
              <span>{cameraBusy ? "连接中" : cameraOn ? "关闭摄像头" : "开启摄像头"}</span>
            </button>
            {cameraOn && observation && <span className="video-call-observation" title={observation}>莲心正在观察画面</span>}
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
          {(error || cameraError) && <p className="video-call-error">{error || cameraError}</p>}
        </div>
        <div className="video-call-legacy-controls">
          <button onClick={toggleMic} className={!mic ? "is-off" : ""}>
            {mic ? <Mic size={19} /> : <MicOff size={19} />}<span>{mic ? "麦克风" : "已静音"}</span>
          </button>
          <button onClick={toggleSpeaker} className={!speaker ? "" : "is-off"}>
            {speaker ? <Volume2 size={19} /> : <VolumeX size={19} />}<span>{speaker ? "扬声器" : "已静音"}</span>
          </button>
          <button onClick={() => setSubtitles((value) => !value)} className={!subtitles ? "is-off" : ""}>
            <span>{subtitles ? "字幕" : "字幕关"}</span>
          </button>
          <button className="call-hangup" onClick={active ? hangup : toggle}>
            {active ? <PhoneOff size={21} /> : <Mic size={21} />}
            <span>{active ? "挂断" : (sttReady ? "开始通话" : "连接中")}</span>
          </button>
          <button onClick={hangup}><X size={19} /><span>关闭</span></button>
        </div>
      </section>
    </div>
  );
}
