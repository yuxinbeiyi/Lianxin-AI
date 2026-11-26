(async function () {
  "use strict";

  const host = (window.parent && window.parent !== window) ? window.parent : null;
  let canvas = document.getElementById("stage");
  const errorBox = document.getElementById("error");

  const MASK_FAST_INTERVAL = 250;
  const MASK_FAST_SAMPLES = 6;
  const MASK_SLOW_INTERVAL = 4000;

  // 帧率上限：待机 30fps、交互/说话 60fps，按屏幕 60Hz 分别是每 2 帧 / 每帧绘制。
  // mesh-avatar 的 advance(sec, fps) 内部是 round(sec * fps) 次 tick，而每次 tick
  // 都会完整形变并绘制一遍，因此必须让它每帧只 tick 一次（fps = 1/dt）。
  const IDLE_FPS = 30;
  const ACTIVE_FPS = 60;
  const ACTIVE_WINDOW_MS = 4000;

  function postToHost(message) {
    if (!host) return;
    try { host.postMessage(Object.assign({ source: "lianxin-live2d" }, message), "*"); } catch (_) { /* ignore */ }
  }

  let lastError = "";
  function fail(error) {
    const text = String(error && error.message ? error.message : error);
    lastError = text;
    if (errorBox) errorBox.textContent = "MeshAvatar 加载失败：" + text;
    console.error("LIANXIN_MESH_ERROR:" + text);
    postToHost({ type: "error", message: text });
    reportDiag("error");
  }

  let avatar = null;
  let ready = false;
  let disposed = false;
  let visible = true;
  let state = "idle";
  let thinking = false;
  let expression = "neutral";
  let expressionUntil = 0;
  let lastAppliedExpression = null;
  let lastAction = -Infinity;
  let motionBusyUntil = 0;
  let motionPriority = 0;
  let blushUntil = 0;
  let lastBlush = -1;
  let speechSchedule = null;
  let speechStartedAt = 0;
  let raf = 0;
  let lastFrame = performance.now();
  let lastInteraction = 0;
  let time = 0;
  let frames = 0;
  let draws = 0;
  let frameErrors = 0;
  let maskTimer = null;
  let maskScratch = null;
  let maskDebounce = null;
  let maskOpaque = -1;
  let overrideApplied = false;
  let diagTimer1 = null;
  let diagTimer2 = null;
  const tracking = { x: 0, y: 0 };
  const controls = { gazeX: 0, gazeY: 0, angleX: 0, angleY: 0 };

  // MeshAvatar 的 setExpression 只接受 OVERLAY_EXPRESSIONS 的键：
  // neutral / smile / shy / surprise / halfLidded / angry / sad / wink
  const expressionMap = {
    normal: "neutral", neutral: "neutral",
    smile: "smile", happy: "smile",
    sad: "sad", angry: "angry",
    surprised: "surprise", surprise: "surprise",
    shy: "shy", jito: "halfLidded", halfLidded: "halfLidded", wink: "wink",
  };
  const actionMap = { nod: "nod", shake: "no", headpat: "nod", tap: "nod", think: "think" };
  // 用户动作可打断自动动作，回复预览不打断正在播放的用户动作。
  const motionMs = { nod: 1700, no: 1900, think: 3600 };

  function react(name, priority) {
    if (!ready || disposed) return false;
    const key = String(name || "").toLowerCase();
    const now = performance.now();
    lastInteraction = now;

    if (key === "blush") {
      blushUntil = now + 2600;
      return true;
    }
    if (expressionMap[key]) {
      expression = expressionMap[key];
      expressionUntil = expression === "neutral" ? 0 : now + 4500;
      return true;
    }
    if (!actionMap[key] || now - lastAction < 800) return false;
    const level = Number(priority) || 1;
    if (now < motionBusyUntil && level < motionPriority) return false;
    lastAction = now;
    motionBusyUntil = now + (motionMs[actionMap[key]] || 2000);
    motionPriority = level;
    if (key === "headpat" || key === "tap") {
      expression = key === "headpat" ? "smile" : "surprise";
      expressionUntil = now + 2600;
    }
    if (avatar && typeof avatar.play === "function") avatar.play(actionMap[key]);
    return true;
  }

  function setTracking(x, y) {
    const nextX = Math.max(-1, Math.min(1, Number(x) || 0));
    const nextY = Math.max(-1, Math.min(1, Number(y) || 0));
    if (Math.abs(nextX - tracking.x) > 0.005 || Math.abs(nextY - tracking.y) > 0.005) {
      lastInteraction = performance.now();
    }
    tracking.x = nextX;
    tracking.y = nextY;
  }

  function setThinking(active) {
    thinking = Boolean(active);
    if (thinking) lastInteraction = performance.now();
  }

  // TTS 在 Python 侧整段播放，没有可读的实时电平；用回复文本估算音节包络，
  // 再交给运行时的 setVoiceLevel 生成嘴型（现有 speakKana 只支持假名）。
  const SPEECH_PAUSE = /[，。！？、；：,.!?;:…]/;
  function setSpeech(text) {
    const source = String(text || "").trim();
    const parts = [];
    let at = 0;
    for (const ch of Array.from(source)) {
      if (SPEECH_PAUSE.test(ch)) { at += 0.32; continue; }
      if (/\s/.test(ch)) { at += 0.08; continue; }
      parts.push({ at: at, dur: 0.16 + Math.random() * 0.1, amp: 0.45 + Math.random() * 0.45 });
      at += 0.19;
    }
    speechSchedule = parts.length ? parts : null;
    speechStartedAt = performance.now();
  }

  function speechLevel(now) {
    if (!speechSchedule) return 0.25 + 0.2 * Math.sin((now - speechStartedAt) / 90);
    const duration = speechSchedule[speechSchedule.length - 1].at + 0.5;
    const t = ((now - speechStartedAt) / 1000) % duration;
    let level = 0;
    for (let i = 0; i < speechSchedule.length; i += 1) {
      const part = speechSchedule[i];
      if (t < part.at) break;
      if (t < part.at + part.dur) level = part.amp * Math.sin(((t - part.at) / part.dur) * Math.PI);
    }
    return level;
  }

  function setState(nextState, isVisible) {
    const wasTalking = state === "talking";
    state = nextState === "talking" ? "talking" : "idle";
    visible = Boolean(isVisible);
    lastInteraction = performance.now();
    if (state === "talking" && !wasTalking) speechStartedAt = performance.now();
    if (!ready || disposed || !avatar) return;
    if (typeof avatar.setSpeaking === "function") avatar.setSpeaking(state === "talking");
    if (!visible) {
      if (raf) { cancelAnimationFrame(raf); raf = 0; }
      stopMaskSampling();
    } else if (!raf) {
      lastFrame = performance.now();
      raf = requestAnimationFrame(frame);
      startMaskSampling(false);
    }
  }

  function reportDiag(reason) {
    try {
      const payload = {
        reason: reason,
        ready: ready,
        frames: frames,
        draws: draws,
        fpsTarget: targetFps(performance.now()),
        elapsed: Math.round(performance.now() / 1000),
        hidden: document.hidden,
        visibility: document.visibilityState,
        frameErrors: frameErrors,
        maskOpaque: maskOpaque,
        dpr: window.devicePixelRatio || 1,
        css: canvas ? [canvas.clientWidth, canvas.clientHeight] : null,
        px: canvas ? [canvas.width, canvas.height] : null,
        error: lastError || null,
      };
      const url = "/api/live2d/mesh/diag?data=" + encodeURIComponent(JSON.stringify(payload));
      fetch(url, { cache: "no-store" }).catch(function () { /* diagnostics are best-effort */ });
    } catch (_) { /* ignore */ }
  }

  function diagnostics() {
    const expressionState = avatar && typeof avatar.getExpression === "function" ? avatar.getExpression() : null;
    return {
      ready: ready,
      disposed: disposed,
      state: state,
      visible: visible,
      thinking: thinking,
      expression: expression,
      appliedExpression: lastAppliedExpression,
      runtimeExpression: expressionState,
      parameters: avatar && typeof avatar.getParameters === "function" ? avatar.getParameters() : null,
      tracking: Object.assign({}, tracking),
      controls: Object.assign({}, controls),
      time: time,
      frames: frames,
      draws: draws,
      frameErrors: frameErrors,
      maskOpaque: maskOpaque,
    };
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    if (raf) { cancelAnimationFrame(raf); raf = 0; }
    if (maskTimer) { clearTimeout(maskTimer); maskTimer = null; }
    if (maskDebounce) { clearTimeout(maskDebounce); maskDebounce = null; }
    if (diagTimer1) { clearTimeout(diagTimer1); diagTimer1 = null; }
    if (diagTimer2) { clearTimeout(diagTimer2); diagTimer2 = null; }
    window.removeEventListener("resize", onResize);
    document.removeEventListener("visibilitychange", onVisibility);
    if (avatar && typeof avatar.destroy === "function") avatar.destroy();
    avatar = null;
  }

  window.lianxinLive2D = {
    react: react,
    setTracking: setTracking,
    setThinking: setThinking,
    setSpeech: setSpeech,
    setState: setState,
    // 宿主缩放窗口后会立刻索取一帧 mask，避免"尺寸已变、mask 还是旧的"空窗期。
    maskNow: function () { startMaskSampling(true); },
    diagnostics: diagnostics,
    dispose: dispose,
  };

  if (host) {
    window.addEventListener("message", function (event) {
      if (event.source !== host) return;
      const data = event.data || {};
      if (data.source !== "lianxin-live2d-host") return;
      const api = window.lianxinLive2D;
      if (!api) return;
      try {
        if (data.type === "react") api.react(String(data.name || ""), Number(data.priority) || 1);
        else if (data.type === "speech") api.setSpeech(String(data.text || ""));
        else if (data.type === "tracking") api.setTracking(Number(data.x) || 0, Number(data.y) || 0);
        else if (data.type === "thinking") api.setThinking(Boolean(data.active));
        else if (data.type === "state") api.setState(String(data.state || "idle"), Boolean(data.visible));
        else if (data.type === "mask-now" && typeof api.maskNow === "function") api.maskNow();
        else if (data.type === "dispose") api.dispose();
      } catch (error) {
        console.warn("LIANXIN_MESH_HOST_ERROR:" + String(error));
      }
    });
  }

  function targetFps(now) {
    const interactive = state === "talking"
      || thinking
      || Math.abs(tracking.x) > 0.005
      || Math.abs(tracking.y) > 0.005
      || expression !== "neutral"
      || (now - lastInteraction) < ACTIVE_WINDOW_MS;
    return interactive ? ACTIVE_FPS : IDLE_FPS;
  }

  function frame(now) {
    if (disposed || !avatar) return;
    // 帧率节流：不足最小间隔时只续帧，不做形变与绘制。
    if (now - lastFrame < (1000 / targetFps(now)) - 1) {
      raf = requestAnimationFrame(frame);
      return;
    }
    try {
      const elapsed = Math.max(0, now - lastFrame);
      lastFrame = now;
      const dt = Math.min(0.1, elapsed / 1000);
      time += dt;

      if (expression !== "neutral" && now > expressionUntil) expression = "neutral";
      const effective = thinking && state !== "talking" ? "halfLidded" : expression;
      if (effective !== lastAppliedExpression && typeof avatar.setExpression === "function") {
        avatar.setExpression(effective);
        lastAppliedExpression = effective;
      }

      // 只在鼠标确实在附近时才接管 gaze/angle；否则把参数交还给运行时，
      // 让待机呼吸、眨眼与头部微摆继续生效（setParameters 是整体替换语义）。
      const hasTracking = Math.abs(tracking.x) > 0.005 || Math.abs(tracking.y) > 0.005;
      // 参数覆盖 blush，压掉动作自带的待机脸红；只有点击触发的 blushUntil 才为 1。
      const blush = now < blushUntil ? 1 : 0;
      // setParameters 的 weight=1 会绕过运行时弹簧，而宿主每 100ms 才更新一次视线；
      // 这里按 dt 做指数平滑，避免视线与转头每 100ms 硬跳一格。
      const ease = 1 - Math.exp(-dt * (hasTracking ? 30 : 15));
      controls.gazeX += (tracking.x * 1.0 - controls.gazeX) * ease;
      controls.gazeY += (tracking.y * 1.0 - controls.gazeY) * ease;
      controls.angleX += (tracking.x * 24 - controls.angleX) * ease;
      controls.angleY += (tracking.y * 16 - controls.angleY) * ease;
      const settled = !hasTracking
        && Math.abs(controls.gazeX) < 0.01 && Math.abs(controls.gazeY) < 0.01
        && Math.abs(controls.angleX) < 0.05 && Math.abs(controls.angleY) < 0.05;
      if (hasTracking || (overrideApplied && !settled)) {
        avatar.setParameters({ ...controls, blush });
        overrideApplied = true;
        lastBlush = blush;
      } else if (overrideApplied || blush !== lastBlush) {
        avatar.setParameters({ blush });
        overrideApplied = false;
        lastBlush = blush;
      }

      if (typeof avatar.setVoiceLevel === "function") {
        avatar.setVoiceLevel(state === "talking" ? speechLevel(now) : 0);
      }

      // 单步推进：fps = 1/dt 时 round(dt * fps) === 1，恰好一次 tick / 一次绘制。
      // 传固定 60 会在每帧 tick 2～3 次，是此前 GPU 接近满载的直接原因。
      if (dt > 0) {
        avatar.advance(dt, 1 / dt);
        draws += 1;
      }
      frames += 1;
    } catch (error) {
      frameErrors += 1;
      if (frameErrors <= 3) console.warn("LIANXIN_MESH_FRAME_ERROR:" + String(error));
      if (frameErrors === 30) fail(new Error("渲染循环异常：" + String(error && error.message ? error.message : error)));
    }
    // 始终续帧，避免单次异常让渲染永久停住。
    raf = requestAnimationFrame(frame);
  }

  function sampleMaskOnce() {
    if (disposed || !ready || !canvas || !canvas.width || !canvas.height) return;
    try {
      const width = 64;
      const height = 96;
      if (!maskScratch) {
        maskScratch = document.createElement("canvas");
        maskScratch.width = width;
        maskScratch.height = height;
      }
      const scratch = maskScratch;
      const context = scratch.getContext("2d", { willReadFrequently: true });
      if (!context) return;
      context.clearRect(0, 0, width, height);
      context.drawImage(canvas, 0, 0, width, height);
      const pixels = context.getImageData(0, 0, width, height).data;
      const values = [];
      let opaque = 0;
      for (let index = 0; index < width * height; index += 1) {
        const solid = pixels[index * 4 + 3] > 24 ? 1 : 0;
        values.push(solid);
        opaque += solid;
      }
      maskOpaque = opaque;
      // 附带画布 CSS 尺寸：宿主按它把光标物理像素换算成 mask 网格坐标。
      postToHost({
        type: "mask",
        width: width,
        height: height,
        values: values,
        css: [canvas.clientWidth, canvas.clientHeight],
      });
    } catch (error) {
      console.warn("LIANXIN_MESH_MASK_ERROR:" + String(error));
    }
  }

  // 持续采样：首帧采样经常早于第一次绘制，一次性 5 次采样会留下全零 mask，
  // 导致宿主判定整窗透明、点击穿透，表现为无法点击/拖拽/缩放。
  function maskSamplingAllowed() {
    return !disposed && ready && !document.hidden && visible && Boolean(host);
  }

  function stopMaskSampling() {
    if (maskTimer) { clearTimeout(maskTimer); maskTimer = null; }
  }

  function startMaskSampling(reset) {
    if (!host || disposed) return;
    stopMaskSampling();
    if (reset) postToHost({ type: "mask-reset" });
    if (!maskSamplingAllowed()) return;
    let count = 0;
    const step = function () {
      maskTimer = null;
      if (!maskSamplingAllowed()) return;
      sampleMaskOnce();
      count += 1;
      maskTimer = setTimeout(step, count < MASK_FAST_SAMPLES ? MASK_FAST_INTERVAL : MASK_SLOW_INTERVAL);
    };
    step();
  }

  function scheduleMaskSampling() {
    if (!host) return;
    if (maskDebounce) clearTimeout(maskDebounce);
    maskDebounce = setTimeout(function () { maskDebounce = null; startMaskSampling(false); }, 320);
  }

  function onResize() {
    scheduleMaskSampling();
  }

  // Tauri 侧对桌宠窗口关闭了 backgroundThrottling，最小化后 rAF 仍会持续运行，
  // 因此这里自行按页面可见性暂停渲染与 mask 采样，避免后台常驻占满 GPU。
  function onVisibility() {
    if (document.hidden) {
      if (raf) { cancelAnimationFrame(raf); raf = 0; }
      stopMaskSampling();
      return;
    }
    if (!ready || disposed || !visible || raf) return;
    lastFrame = performance.now();
    raf = requestAnimationFrame(frame);
    startMaskSampling(false);
  }

  try {
    const config = window.lianxinMeshConfig || {};
    if (!config.rig || !config.assets) throw new Error("MeshAvatar 配置缺失");
    canvas = document.getElementById("stage");
    if (!canvas) throw new Error("找不到 canvas#stage");
    if (!window.MeshAvatar || typeof window.MeshAvatar.createMeshAvatar !== "function") {
      throw new Error("MeshAvatar 运行时未加载");
    }

    const rigResponse = await fetch(config.rig);
    if (!rigResponse.ok) throw new Error("读取 rig.json 失败：" + rigResponse.status);
    const rig = await rigResponse.json();
    let workspace = null;
    try {
      const workspaceResponse = await fetch(config.workspace);
      if (workspaceResponse.ok) workspace = await workspaceResponse.json();
    } catch (_) { /* workspace is optional for rendering */ }

    avatar = await window.MeshAvatar.createMeshAvatar(canvas, {
      rig: rig,
      assetsBase: config.assets,
      manual: true,
      padTop: rig.view && typeof rig.view.padTop === "number" ? rig.view.padTop : undefined,
      padSide: rig.view && typeof rig.view.padSide === "number" ? rig.view.padSide : undefined,
    });

    if (typeof avatar.setAutoIdle === "function") avatar.setAutoIdle(true);
    if (typeof avatar.setAutoMotion === "function") avatar.setAutoMotion(true);
    if (typeof avatar.play === "function") {
      avatar.play("greet");
      motionBusyUntil = performance.now() + 2600;
      motionPriority = 0;
    }
    if (typeof avatar.setSpeaking === "function") avatar.setSpeaking(state === "talking");

    window.addEventListener("resize", onResize);
    document.addEventListener("visibilitychange", onVisibility);
    ready = true;
    lastFrame = performance.now();
    raf = requestAnimationFrame(frame);
    postToHost({ type: "ready" });
    startMaskSampling(true);
    console.info("LIANXIN_MESH_READY");
    diagTimer1 = setTimeout(function () { reportDiag("t+1.5s"); }, 1500);
    diagTimer2 = setTimeout(function () {
      reportDiag("t+8s");
      // 画面长期无输出时不再静默：宿主会显示错误条，避免出现“看不见也点不动”的窗口。
      if (maskOpaque <= 0) {
        fail(new Error("渲染无输出：画布 8 秒内没有任何不透明像素，请检查 WebGL2 是否可用"));
      }
    }, 8000);
  } catch (error) {
    fail(error);
  }
})();
