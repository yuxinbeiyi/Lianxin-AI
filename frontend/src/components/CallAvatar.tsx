import { useEffect, useRef, useState } from "react";
import { LogicalSize } from "@tauri-apps/api/dpi";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { API_ROOT, lianxinApi } from "../services/lianxinApi";

const origin = new URL(API_ROOT).origin;

export function CallAvatar({ thinking, speaking, reply, fallback }: {
  thinking: boolean; speaking: boolean; reply: string; fallback: () => void;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [ready, setReady] = useState(false);
  const [audio, setAudio] = useState(false);
  function send(data: object) {
    frame.current?.contentWindow?.postMessage({ source: "lianxin-live2d-host", ...data }, origin);
  }
  useEffect(() => {
    const timeout = window.setTimeout(fallback, 15000);
    function receive(e: MessageEvent) {
      if (e.origin !== origin || e.source !== frame.current?.contentWindow || e.data?.source !== "lianxin-live2d") return;
      if (e.data.type === "ready") {
        clearTimeout(timeout);
        setReady(true);
      }
    }
    window.addEventListener("message", receive);
    return () => { clearTimeout(timeout); window.removeEventListener("message", receive); };
  }, []);
  useEffect(() => {
    let closed = false;
    let timer = 0;
    async function poll() {
      const status = await lianxinApi.ttsStatus().catch(() => null);
      if (closed) return;
      setAudio(!!status?.speaking);
      timer = window.setTimeout(poll, 350);
    }
    void poll();
    return () => { closed = true; clearTimeout(timer); };
  }, []);
  useEffect(() => {
    if (!ready) return;
    const talking = speaking || audio;
    send({ type: "state", state: talking ? "talking" : "idle", visible: true });
    send({ type: "thinking", active: thinking && !talking });
  }, [ready, speaking, audio, thinking]);
  useEffect(() => {
    if (!ready || !reply) return;
    send({ type: "speech", text: reply });
    send({ type: "react", name: /[?？]$/.test(reply) ? "tilt" : /哈哈|开心|喜欢/.test(reply) ? "smile" : "nod", noBubble: true });
  }, [ready, reply]);
  return <div className="call-avatar" onPointerMove={e => {
    const rect = e.currentTarget.getBoundingClientRect();
    send({ type: "tracking", x: 2*(e.clientX-rect.left)/rect.width-1,
      y: 2*(e.clientY-rect.top)/rect.height-1, near: true, active: true });
  }} onPointerLeave={() => send({ type: "tracking", active: false })}>
    {!ready && <span>正在加载莲心…</span>}
    <iframe ref={frame} title="莲心 Live2D" src={API_ROOT + "/live2d/html"} />
  </div>;
}

export function useCompactCall(report: (error: string) => void) {
  const restore = useRef<null | (() => Promise<void>)>(null);
  const [compact, setCompact] = useState(false);
  const [resizing, setResizing] = useState(false);
  useEffect(() => () => { void restore.current?.(); }, []);
  async function toggleCompact() {
    if (resizing) return;
    setResizing(true);
    try {
      if (restore.current) {
        await restore.current();
        restore.current = null;
        setCompact(false);
        return;
      }
      const win = getCurrentWindow();
      const [size, position, pinned, maximized] = await Promise.all([
        win.innerSize(), win.outerPosition(), win.isAlwaysOnTop(), win.isMaximized()
      ]);
      restore.current = async () => {
        await win.setAlwaysOnTop(pinned);
        await win.setMinSize(new LogicalSize(900, 600));
        await win.setSize(size);
        await win.setPosition(position);
        if (maximized) await win.maximize();
      };
      if (maximized) await win.unmaximize();
      await win.setMinSize(new LogicalSize(380, 480));
      await win.setSize(new LogicalSize(440, 610));
      await win.setAlwaysOnTop(true);
      setCompact(true);
    } catch {
      await restore.current?.().catch(() => undefined);
      restore.current = null;
      setCompact(false);
      report("无法调整窗口，请使用桌面版并检查窗口权限");
    } finally { setResizing(false); }
  }
  return { compact, toggleCompact, resizing };
}
