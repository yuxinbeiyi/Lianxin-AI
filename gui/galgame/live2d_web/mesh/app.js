(async function () {
  "use strict";

  const host = (window.parent && window.parent !== window) ? window.parent : null;
  let canvas = document.getElementById("stage");
  const errorBox = document.getElementById("error");
  const bubbleElement = document.getElementById("bubble");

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
  // 待机大动作轮播：vendor 里所有 idle 动作都接进来，间隔缩短让空档不那么长。
  const IDLE_ROTATION = [
    "lookAround", "glance", "tiltLeftLookRightUp", "tiltRightLookLeftUp", "quadBlink",
    "sway", "sigh", "stretch", "lean", "hum", "tap", "readNote", "waiting", "spaceOut",
  ];
  const IDLE_ROTATE_MS = 14000;
  // 两种歪头对视动作有时一前一后播放：左歪头看完右上方，接着右歪头看左上方（反之亦然）。
  const IDLE_TILT_PAIR = {
    tiltleftlookrightup: "tiltRightLookLeftUp",
    tiltrightlookleftup: "tiltLeftLookRightUp",
  };
  let idleFollowUpId = "", idleFollowUpAt = 0;
  // 微动作：1~2 秒的参数级小动画，插在大动作空档里，幅度偏大以求明显。
  // 目标值按 vendor PARAMS 的范围取；每帧用包络从默认值插值到目标再回弹。
  const MICRO_DEFAULTS = {
    angleX: 0, angleY: 0, angleZ: 0, bodyAngleX: 0, bodyAngleZ: 0,
    breath: 0, eyeLOpen: 1, eyeROpen: 1, eyeSmile: 0,
    gazeX: 0, gazeY: 0, browY: 0, browAngle: 0,
    mouthOpen: 0, mouthForm: 0, blush: 0, handAngle: 0, fingerTap: 0,
  };
  const MICRO_MOTIONS = [
    { ms: 1800, params: { angleZ: 20, angleY: 12, bodyAngleZ: -3, browY: 0.15 } },                       // 歪头
    { ms: 1300, params: { browY: 0.75, browAngle: -0.4, eyeLOpen: 1.15, eyeROpen: 1.15, mouthOpen: 0.1 } }, // 挑眉
    { ms: 2000, params: { breath: 0.95, bodyAngleX: -2.5, browY: 0.25, eyeSmile: 0.2 } },                  // 深呼吸
    { ms: 1500, params: () => { const dir = Math.random() < 0.5 ? -1 : 1; return { gazeX: 0.85 * dir, gazeY: 0.4, angleY: 13 * dir }; } }, // 眼神飘
    { ms: 1400, params: { mouthForm: 0.7, mouthOpen: 0.28, browY: -0.25, browAngle: 0.2 } },                // 无声嘟囔
    { ms: 1200, params: { eyeLOpen: 0.3, eyeROpen: 0.3, eyeSmile: 0.6, blush: 0.15 } },                     // 眯眼
    { ms: 1600, params: { blush: 0.6, eyeSmile: 0.45, mouthForm: -0.35, angleY: -5 } },                     // 脸红一闪
    { ms: 1100, params: { fingerTap: 0.9, handAngle: 5, angleZ: -6 } },                                    // 手指轻点
  ];
  const MICRO_GAP_MIN = 3200;
  const MICRO_GAP_MAX = 7000;
  let microStart = 0, microUntil = 0, microParams = null, nextMicroAt = 0, lastMicroIndex = -1;
  // 闲置 25 分钟打一次瞌睡。用独立的“用户交互”时间戳，避免自动轮播刷新 lastInteraction
  // 后永不触发；鼠标移动、点击、说话/思考状态变化才算交互。
  const IDLE_DOZE_MS = 25 * 60 * 1000;
  let lastUserInteraction = 0;
  let lastIdleDozeAt = 0;
  let autoRotate = true;
  let idleRotationIndex = 0;
  let nextAutoRotate = 0;
  let blushUntil = 0;
  let dozeUntil = 0;
  let lastBlush = -1;
  // 踮脚尖：由 setEditorView(panY) 驱动整体上抬/落下，tiptoeUntil 到期后归零。
  let tiptoeUntil = 0;
  let tiptoeStart = 0;
  // 参数级组合表情：不改 vendor，逐帧用 setParameters 覆盖，到期后自动释放。
  const POSE_MS = 5000;
  const POSES = {
    wronged: { eyeLOpen: 0.8, eyeROpen: 0.8, browAngle: -0.8, mouthForm: 0.3, mouthOpen: 0.06, angleY: -3 },
    smug: { eyeLOpen: 0.85, eyeROpen: 0.85, eyeSmile: 0.55, browY: 0.35, angleY: 7, bodyAngleX: -1.5 },
    sleepy: { eyeLOpen: 0.5, eyeROpen: 0.5, angleY: -10, mouthOpen: 0.18, browY: -0.2 },
    shysmile: { eyeLOpen: 0.8, eyeROpen: 0.8, eyeSmile: 0.5, blush: 0.85, browY: 0.1 },
    // 点击嘴三选一：闭眼 3 秒再睁开 + 脸红。POSE_MS 固定 5000，这里单独计时 3000。
    eyesclosed: { eyeLOpen: 0.04, eyeROpen: 0.04, blush: 0.9, eyeSmile: 0.35, mouthOpen: 0.04 },
    // 点击左手/右手：向左/右低头看。angleX 取 vendor 上限 ±30，gazeX 取满 ±1，
    // 相对普通侧瞥（angleY±13 / gazeX±0.85）幅度约翻倍，形成明显的转头低头。
    lookdownleft: { angleX: -30, angleY: -12, gazeX: -1, gazeY: -0.5, eyeLOpen: 0.75, eyeROpen: 0.75 },
    lookdownright: { angleX: 30, angleY: -12, gazeX: 1, gazeY: -0.5, eyeLOpen: 0.75, eyeROpen: 0.75 },
  };
  const POSE_MS_BY_KEY = { eyesclosed: 3000, lookdownleft: 2600, lookdownright: 2600 };
  let poseUntil = 0;
  let poseParams = null;
  // 近身直视：光标进入角色 120px 内时抬头、微张嘴。
  let trackingNear = false;
  // 「别走」：快速离开跟随范围时朝最后方向看 1.6s 并微张嘴。
  const PLEAD_MS = 1600;
  let pleadUntil = 0, pleadX = 0, pleadY = 0;
  let lastTrackMag = 0, lastTrackX = 0, lastTrackY = 0;
  // 长按摸头：petMix 渐入渐出，避免和表情计时那套混在一起。
  let petting = false;
  let petMix = 0;
  const TIPTOE_MS = 325;      // 应激式单次弹跳：650ms 再提速 2 倍（原 2600ms 的 1/8）
  const TIPTOE_LIFTS = 1;     // 只踮一下
  const TIPTOE_RISE = 0.3;    // 前 30% 弹起，后 70% 落地，形成应激感
  const TIPTOE_PX = 14;       // 每下上抬像素（画布 CSS 像素）
  // 情绪气泡：独立 DOM 层，不进 canvas，不参与 mask 采样与点击命中。
  // 九个气泡槽位里，dots 槽位由 thinking.gif 接管；其余八个仍用 PNG。
  // 动作/情绪都映射到符号，不再使用气泡脸素材。
  const BUBBLE_ROOT = "/api/live2d/mesh/asset/emotes/";
  const BUBBLE_MS = 2600;
  const BUBBLE_FOR = {
    // 开心 / 害羞 / 得意 → 闪光、爱心
    smile: "sparkle", happy: "sparkle", giggle: "sparkle", greet: "sparkle", headpat: "sparkle",
    shy: "heart", shyaction: "heart", shysmile: "heart",
    smug: "sparkle",
    // 生气 / 委屈 / 难过 → 愤怒、汗滴、省略号
    angry: "rage", shake: "rage",
    wronged: "sweat", sad: "sweat", sigh: "sweat",
    // 惊讶 / 疑惑 → 感叹号、问号
    surprised: "alert", surprise: "alert", surpriseaction: "alert",
    puzzled: "question", think: "question", tilt: "question", lookaround: "question",
    tiltleftlookrightup: "question", tiltrightlookleftup: "question",
    quadblink: "heart",
    // 困倦 → 瞌睡
    sleepy: "zzz", doze: "zzz", halflidded: "zzz", jito: "zzz",
    // 其余符号动作
    nod: "dots", tap: "alert",
    wink: "heart", winkaction: "heart", winklaction: "heart", winkraction: "heart",
    tiptoe: "sparkle", stretch: "zzz", spaceout: "scribble", readnote: "scribble",
    // 闭眼 3 秒 + 脸红：爱心；左右低头看：爱心（宿主会显式发 alert 覆盖）。
    eyesclosed: "heart", lookdownleft: "heart", lookdownright: "heart",
    // 摇头/摇晃在肚子场景由宿主显式发 scribble/sweat 覆盖；纯菜单触发仍按 shake→rage。
  };
  const BUBBLE_NAMES = [
    "dots", "heart", "alert", "question", "rage", "sweat", "zzz", "sparkle", "scribble",
  ];
  // 思考气泡是独立 GIF：思考期间常驻循环；dots 也复用它，但走普通气泡的定时隐藏。
  const THINKING_BUBBLE = "thinking";
  function bubbleAssetUrl(name) {
    const key = String(name || "").toLowerCase();
    if (key === "dots" || key === THINKING_BUBBLE) return BUBBLE_ROOT + THINKING_BUBBLE + ".gif";
    return BUBBLE_ROOT + key + ".png";
  }
  const bubblePreloads = [];
  let bubbleEnabled = true;
  let bubbleName = "";
  let bubbleUntil = 0;
  let bubbleTimer = null;
  let bubbleEl = null;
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
    shy: "shy", jito: "halfLidded", halflidded: "halfLidded", wink: "wink",
    happytalk: "happyTalk", relaxtalk: "relaxedTalk", surprisedtalk: "surprisedTalk",
  };
  // key 一律小写；带 Action 后缀的别名用于把「有同名表情的动作」区分开。
  // shy / wink 既是表情也是动作，菜单里分别用 shyaction / winkaction 触发动作。
  // 单眨眼分左右：winkaction / winkraction 为画面右眼（eyeOpenL），winklaction 为画面左眼（eyeOpen）。
  const actionMap = {
    nod: "nod", shake: "no", headpat: "nod", tap: "nod", think: "think",
    tilt: "tilt", giggle: "giggle", winkaction: "wink", winkraction: "wink", winklaction: "winkL", shyaction: "shy",
    greet: "greet", surpriseaction: "surprise", tiptoe: "tiptoe",
    lookaround: "lookAround", glance: "glance", sway: "sway",
    tiltleftlookrightup: "tiltLeftLookRightUp", tiltrightlookleftup: "tiltRightLookLeftUp",
    quadblink: "quadBlink",
    sigh: "sigh", doze: "doze",
    stretch: "stretch", lean: "lean", hum: "hum", readnote: "readNote",
    waiting: "waiting", spaceout: "spaceOut", tapping: "tap",
  };
  // 用户动作可打断自动动作，回复预览不打断正在播放的用户动作。
  const motionMs = {
    nod: 850, no: 1900, think: 3600, tilt: 2600, giggle: 2200,
    wink: 2000, winkL: 2000, shy: 3200, greet: 2600, surprise: 2000, tiptoe: 325,
    lookAround: 5200, glance: 4600, sway: 4600, sigh: 5600, doze: 7200,
    tiltLeftLookRightUp: 4200, tiltRightLookLeftUp: 4200, quadBlink: 2600,
    stretch: 6200, lean: 4800, hum: 5600, readNote: 2600,
    waiting: 6400, spaceOut: 7400, tap: 5000,
  };
  // 动作配一层表情：单张立绘对手部不敏感，眉眼/腮红才是主要观感来源。
  const actionExpression = {
    headpat: "smile", tap: "surprise", giggle: "smile", shyaction: "shy",
    winkaction: "wink", winkraction: "wink", winklaction: "winkL", greet: "smile", doze: "halfLidded", sigh: "sad",
    surpriseaction: "surprise",
  };

  // 播放动作的统一入口：同时维护冷却、打断优先级和配套表情。
  function playAction(id, level, now, expressionName) {
    if (!avatar || typeof avatar.play !== "function") return false;
    const duration = motionMs[id] || 2000;
    if (id === "doze") dozeUntil = now + duration;
    else dozeUntil = 0;
    postToHost({ type: "doze", duration: Math.max(0, dozeUntil - now) });
    lastAction = now;
    lastInteraction = now;
    motionBusyUntil = now + duration;
    motionPriority = level;
    // 用户动作优先：取消正在跑的微动作，并把下次触发推后。
    microUntil = 0;
    microParams = null;
    nextMicroAt = now + MICRO_GAP_MIN;
    if (expressionName) {
      expression = expressionName;
      expressionUntil = now + Math.min(4500, duration + 800);
    }
    avatar.play(id);
    return true;
  }

  // 气泡是 DOM 覆盖层：只改 img 的 src/class，不触碰 canvas 像素，
  // 因此 mask 采样、点击穿透与拖拽命中都不受影响。
  function showBubble(name, durationMs) {
    if (!bubbleEl || !bubbleEnabled || disposed) return false;
    const key = String(name || "").toLowerCase();
    const isThinking = key === THINKING_BUBBLE;
    // 思考中只允许思考气泡占据头顶，普通符号气泡不能顶掉它。
    if (thinking && !isThinking) return false;
    if (!isThinking && BUBBLE_NAMES.indexOf(key) < 0) return false;
    const sameBubble = bubbleName === key && bubbleEl.classList.contains("show");
    if (bubbleTimer) { clearTimeout(bubbleTimer); bubbleTimer = null; }
    bubbleName = key;
    // 思考气泡常驻，不设自动隐藏定时器；GIF 由浏览器循环播放。
    bubbleUntil = isThinking ? 0 : performance.now() + Math.max(600, Number(durationMs) || BUBBLE_MS);
    const src = bubbleAssetUrl(key);
    // 同一个气泡续时不要重设 src，否则思考 GIF 会被打断从头播放。
    if (!sameBubble) bubbleEl.src = src;
    bubbleEl.classList.add("show");
    if (!isThinking) {
      bubbleTimer = setTimeout(function () {
        bubbleTimer = null;
        if (bubbleEl) bubbleEl.classList.remove("show");
        bubbleName = "";
        bubbleUntil = 0;
      }, bubbleUntil - performance.now());
    }
    return true;
  }

  function hideBubble() {
    if (bubbleTimer) { clearTimeout(bubbleTimer); bubbleTimer = null; }
    bubbleName = "";
    bubbleUntil = 0;
    if (bubbleEl) bubbleEl.classList.remove("show");
  }

  function setBubbles(active) {
    bubbleEnabled = Boolean(active);
    if (!bubbleEnabled) hideBubble();
    else if (thinking && bubbleName !== THINKING_BUBBLE) showBubble(THINKING_BUBBLE);
    return bubbleEnabled;
  }

  function reactImpl(name, priority) {
    if (!ready || disposed) return false;
    const key = String(name || "").toLowerCase();
    const now = performance.now();
    lastInteraction = now;
    lastUserInteraction = now;

    // 瞌睡中任意点击都先唤醒：停掉瞌睡动作自带的闭眼曲线，再走本次点击的反应。
    if (now < dozeUntil) {
      dozeUntil = 0;
      expression = "neutral";
      expressionUntil = 0;
      lastAction = -Infinity;
      motionBusyUntil = 0;
      motionPriority = 0;
      if (avatar && typeof avatar.play === "function") avatar.play("surprise");
    }

    // 除组合表情本身外，任何新反应都让位给新状态，避免 5s 的覆盖脸和动作打架。
    if (!POSES[key]) {
      poseUntil = 0;
      poseParams = null;
    }
    if (POSES[key]) {
      poseParams = POSES[key];
      poseUntil = now + (POSE_MS_BY_KEY[key] || POSE_MS);
      expression = "neutral";
      expressionUntil = 0;
      blushUntil = 0;
      return true;
    }
    if (key === "blush") {
      blushUntil = now + 2600;
      return true;
    }
    // 大腿之间：半睁眼 + 脸红，时长比普通脸红略长，便于看清。
    if (key === "halfblush") {
      blushUntil = now + 3200;
      expression = "halfLidded";
      expressionUntil = now + 3200;
      return true;
    }
    // 踮脚尖：启动上抬位移时间窗，动作走常规 actionMap 播放；只半睁眼，不脸红。
    if (key === "tiptoe") {
      tiptoeStart = now;
      tiptoeUntil = now + TIPTOE_MS;
      expression = "halfLidded";
      expressionUntil = now + TIPTOE_MS;
    }
    // 动作先于表情判断：tilt/giggle 等没有同名表情不受影响，
    // shyaction/winkaction 则用来区分「害羞/眨眼」的动作和表情。
    if (actionMap[key]) {
      const level = Number(priority) || 1;
      // 高优先级（如双击打招呼）可以打断 800ms 冷却，正常点击仍受冷却保护。
      const force = level >= 3;
      if (!force && now - lastAction < 800) return false;
      if (!force && now < motionBusyUntil && level < motionPriority) return false;
      // 伸懒腰不脸红：点击领带走 stretch，清掉可能残留的点击脸红计时器。
      // 待机轮播的 stretch 本就不带脸红，这里清除无副作用。
      if (actionMap[key] === "stretch") blushUntil = 0;
      return playAction(actionMap[key], level, now, actionExpression[key]);
    }
    if (expressionMap[key]) {
      expression = expressionMap[key];
      expressionUntil = expression === "neutral" ? 0 : now + 4500;
      return true;
    }
    return false;
  }

  // 包装原 react：任一动作/表情被成功触发后，按名字自动带出对应气泡。
  function react(name, priority, suppressBubble) {
    const applied = reactImpl(name, priority);
    if (applied && bubbleEnabled && !suppressBubble) {
      const bubble = BUBBLE_FOR[String(name || "").toLowerCase()];
      if (bubble) showBubble(bubble);
    }
    return applied;
  }

  function setPetting(on) {
    petting = Boolean(on);
    if (petting) {
      lastInteraction = performance.now();
      lastUserInteraction = lastInteraction;
    }
    // 瞌睡中摸头直接唤醒，避免闭着眼持续半分钟。
    if (petting && performance.now() < dozeUntil) {
      dozeUntil = 0;
      if (avatar && typeof avatar.play === "function") avatar.play("surprise");
    }
  }

  function setTracking(x, y, near, active, leave) {
    const nextX = Math.max(-1, Math.min(1, Number(x) || 0));
    const nextY = Math.max(-1, Math.min(1, Number(y) || 0));
    const at = performance.now();
    const mag = Math.hypot(nextX, nextY);
    // 宿主判定为「快速离开」时回头看一眼并微张嘴；方向取最后一个仍在范围内的采样。
    if (active !== false && leave) {
      pleadUntil = at + PLEAD_MS;
      const dist = Math.max(0.001, lastTrackMag);
      pleadX = Math.max(-1, Math.min(1, lastTrackX / dist));
      pleadY = Math.max(-1, Math.min(1, lastTrackY / dist));
    }
    lastTrackMag = mag;
    lastTrackX = nextX;
    lastTrackY = nextY;
    trackingNear = Boolean(near);
    if (Math.abs(nextX - tracking.x) > 0.005 || Math.abs(nextY - tracking.y) > 0.005) {
      lastInteraction = at;
      lastUserInteraction = at;
    }
    tracking.x = nextX;
    tracking.y = nextY;
  }

  // ---- 摄像头面部追踪（复用 RuiC-2D 的 MediaPipe FaceLandmarker worker）----
  // 中键开启时才懒加载 ~13MB 的 wasm/模型；关窗口/隐藏窗口立刻 stop track 释放摄像头。
  const FACE_ASSET = "/api/live2d/mesh/asset/mediapipe";
  const FACE_MIRROR = -1; // 与 RuiC-2D 的 mirror 默认一致；若左右反了改成 1
  const FACE_DEFAULTS = {
    angleX: 0, angleY: 0, angleZ: 0, bodyAngleX: 0, bodyAngleZ: 0, gazeX: 0, gazeY: 0,
    eyeLOpen: 1, eyeROpen: 1, mouthOpen: 0, mouthForm: 0, browY: 0,
  };
  let faceGain = 1.5; // 摄像头模仿幅度（倍数，1.5=设置里的 150%）
  const face = {
    mode: "off", worker: null, stream: null, video: null, timer: null,
    delegate: "CPU", busy: false, weight: 0, seenAt: -1e9, zero: null, recent: [], target: {}, out: {},
  };
  const faceFilter = {
    x: oneEuro(0.5, 0.05), y: oneEuro(0.5, 0.05), z: oneEuro(0.5, 0.05),
    gx: oneEuro(1.5, 0.5), gy: oneEuro(1.5, 0.5), brow: oneEuro(1, 0.5),
  };

  // RuiC-2D 用的 One Euro 滤波：压住静止抖动，又不拖慢快速转头。
  function oneEuro(minCutoff, beta) {
    let value = null;
    let speed = 0;
    return {
      reset: function () { value = null; speed = 0; },
      filter: function (input, dt) {
        if (value === null || !(dt > 0)) { value = input; return value; }
        const alpha = function (cutoff) {
          const w = 2 * Math.PI * cutoff * dt;
          return w / (w + 1);
        };
        speed += ((input - value) / dt - speed) * alpha(1);
        value += (input - value) * alpha(minCutoff + beta * Math.abs(speed));
        return value;
      },
    };
  }

  function clampNumber(value, low, high) {
    const number = Number(value);
    return Number.isFinite(number) ? Math.min(high, Math.max(low, number)) : low;
  }

  function medianOf(rows, key) {
    const sorted = rows.map(function (row) { return row[key]; }).sort(function (a, b) { return a - b; });
    return sorted[sorted.length >> 1];
  }

  function stddevOf(rows, key) {
    const mean = rows.reduce(function (sum, row) { return sum + row[key]; }, 0) / rows.length;
    return Math.sqrt(rows.reduce(function (sum, row) { return sum + (row[key] - mean) ** 2; }, 0) / rows.length);
  }

  function postFaceStatus(state, message) {
    postToHost({ type: "face-status", state: state, message: message || "" });
  }

  function faceRead(result, now) {
    const shapes = result && result.faceBlendshapes && result.faceBlendshapes[0];
    const categories = shapes && shapes.categories;
    const matrix = result && result.facialTransformationMatrixes
      && result.facialTransformationMatrixes[0] && result.facialTransformationMatrixes[0].data;
    if (!categories || !categories.length || !matrix) return;
    const score = {};
    for (const category of categories) score[category.categoryName] = category.score;

    const gap = (now - face.seenAt) / 1000;
    if (!(gap > 0) || gap > 0.4) {
      for (const key of Object.keys(faceFilter)) faceFilter[key].reset();
    }
    face.seenAt = now;
    const dt = gap > 0 && gap <= 0.4 ? gap : 0;

    const yaw = Math.atan2(-matrix[2], Math.hypot(matrix[6], matrix[10]));
    const pitch = Math.atan2(matrix[6], matrix[10]);
    const roll = Math.atan2(matrix[1], matrix[0]);
    const raw = {
      x: FACE_MIRROR * (yaw * 180 / Math.PI) * 1.3,
      y: -(pitch * 180 / Math.PI) * 1.3 - 4,
      z: FACE_MIRROR * (roll * 180 / Math.PI),
      bl: score.eyeBlinkLeft || 0,
      br: score.eyeBlinkRight || 0,
    };

    face.recent.push(raw);
    if (face.recent.length > 30) face.recent.shift();
    // 静止 20 帧（约 0.7s）自动取零位，让“正对屏幕”对应莲心正脸。
    if (!face.zero && face.recent.length >= 20) {
      const sample = face.recent.slice(-20);
      if (stddevOf(sample, "x") < 1.5 && stddevOf(sample, "y") < 1.5) {
        face.zero = {
          x: medianOf(sample, "x"), y: medianOf(sample, "y"), z: medianOf(sample, "z"),
          bl: clampNumber(medianOf(sample, "bl"), 0, 0.5),
          br: clampNumber(medianOf(sample, "br"), 0, 0.5),
        };
        postFaceStatus("calibrated");
      }
    }
    const zero = face.zero || { x: 0, y: 0, z: 0, bl: 0, br: 0 };
    const h = faceFilter.x.filter(raw.x, dt) - zero.x;
    const z = zero.z - faceFilter.z.filter(raw.z, dt);

    const openAmount = function (blink, rest) {
      const low = clampNumber(rest + 0.06, 0.15, 0.5);
      const high = Math.max(0.65, low + 0.4);
      return clampNumber(1 - (blink - low) / (high - low), 0, 1);
    };
    const gazeLeft = ((score.eyeLookOutLeft || 0) + (score.eyeLookInRight || 0)) / 2;
    const gazeRight = ((score.eyeLookInLeft || 0) + (score.eyeLookOutRight || 0)) / 2;
    const gazeUp = ((score.eyeLookUpLeft || 0) + (score.eyeLookUpRight || 0)) / 2;
    const gazeDown = ((score.eyeLookDownLeft || 0) + (score.eyeLookDownRight || 0)) / 2;
    const browUp = (score.browInnerUp || 0) * 0.6
      + ((score.browOuterUpLeft || 0) + (score.browOuterUpRight || 0)) * 0.2;
    const browDown = ((score.browDownLeft || 0) + (score.browDownRight || 0)) / 2;
    const smile = clampNumber(
      (((score.mouthSmileLeft || 0) + (score.mouthSmileRight || 0)) / 2 - 0.35) * 2.5, 0, 1,
    );

    face.target = {
      angleX: clampNumber(h * faceGain, -45, 45),
      // nod (pitch): extra 1.8x, so it can exceed the built-in nod range (52deg).
      angleY: clampNumber((faceFilter.y.filter(raw.y, dt) - zero.y) * faceGain * 1.8, -60, 60),
      angleZ: clampNumber(-z * faceGain, -45, 45),
      bodyAngleX: clampNumber(h * 0.12 * faceGain, -6, 6),
      bodyAngleZ: clampNumber(-z * 0.35 * faceGain, -8, 8),
      gazeX: clampNumber(faceFilter.gx.filter((gazeRight - gazeLeft) * 2.2, dt) * faceGain, -1, 1),
      gazeY: clampNumber(faceFilter.gy.filter((gazeUp - gazeDown) * 2.2, dt) * faceGain, -1, 1),
      eyeLOpen: openAmount(score.eyeBlinkRight || 0, zero.br),
      eyeROpen: openAmount(score.eyeBlinkLeft || 0, zero.bl),
      mouthOpen: clampNumber(Math.max(((score.jawOpen || 0) - 0.04) * 2.2, 0), 0, 1),
      mouthForm: -0.8 * smile,
      browY: clampNumber(faceFilter.brow.filter((browUp - browDown * 0.8) * 2.4, dt), -1, 1),
    };
  }

  function startFaceFrames() {
    if (face.timer) return;
    face.timer = setInterval(function () {
      if (face.mode !== "on" || face.busy || document.hidden) return;
      const video = face.video;
      if (!video || video.readyState < 2) return;
      face.busy = true;
      createImageBitmap(video).then(function (bitmap) {
        if (!face.worker || face.mode !== "on") { bitmap.close(); face.busy = false; return; }
        face.worker.postMessage({ type: "frame", frame: bitmap, timestamp: performance.now() }, [bitmap]);
      }).catch(function () { face.busy = false; });
    }, 32);
  }

  function startFaceWorker() {
    if (face.worker) return;
    const worker = new Worker(FACE_ASSET + "/tracking-worker.js");
    face.worker = worker;
    worker.onmessage = function (event) {
      const data = event.data || {};
      if (data.type === "ready") {
        // ready 中的 delegate 是 worker 实际生效的后端（GPU 初始化失败时已回退 CPU）。
        face.delegate = String(data.delegate || "").toUpperCase() === "GPU" ? "GPU" : "CPU";
        postFaceStatus("ready", data.delegate);
        startFaceFrames();
      } else if (data.type === "result") {
        faceRead(data.result, performance.now());
      } else if (data.type === "consumed") {
        face.busy = false;
      } else if (data.type === "delegate") {
        // worker 在 GPU 初始化失败或推理过慢时会回退到 CPU，同步实际生效的后端。
        const actual = String(data.delegate || "").toUpperCase() === "GPU" ? "GPU" : "CPU";
        face.delegate = actual;
        postFaceStatus("delegate", actual);
      } else if (data.type === "error") {
        // 必须释放摄像头并复位状态机：否则设备指示灯持续占用、且无法重试。
        disableFace(true);
        postFaceStatus("error", "人脸模型推理失败");
      }
    };
    worker.onerror = function (event) {
      disableFace(true);
      postFaceStatus("error", String((event && event.message) || "worker 加载失败"));
    };
    worker.postMessage({ type: "init", delegate: face.delegate });
  }

  async function enableFace() {
    if (face.mode !== "off") return face.mode === "on";
    face.mode = "starting";
    postFaceStatus("starting");
    try {
      if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== "function") {
        throw new Error("当前窗口不支持摄像头访问");
      }
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { width: 640, height: 480, frameRate: { ideal: 30 }, facingMode: "user" },
      });
      // 等授权期间又被关掉时，必须把刚拿到的流立刻释放。
      if (face.mode !== "starting") {
        for (const track of stream.getTracks()) track.stop();
        return false;
      }
      face.stream = stream;
      const video = document.createElement("video");
      video.muted = true;
      video.autoplay = true;
      video.playsInline = true;
      video.srcObject = stream;
      // 不用 display:none：保留布局才持续解码视频帧。
      video.style.cssText = "position:fixed;left:0;bottom:0;width:2px;height:2px;opacity:0;pointer-events:none";
      document.body.appendChild(video);
      face.video = video;
      await video.play();
      if (face.mode !== "starting") { disableFace(false); return false; }
      face.mode = "on";
      startFaceWorker();
      postFaceStatus("on");
      return true;
    } catch (error) {
      // 启动失败也要补一条 off，宿主才会把中键开关同步回关。
      disableFace(true);
      postFaceStatus("error", String((error && error.message) || error));
      return false;
    }
  }

  function disableFace(notify) {
    face.mode = "off";
    face.busy = false;
    if (face.timer) { clearInterval(face.timer); face.timer = null; }
    if (face.worker) { face.worker.terminate(); face.worker = null; }
    if (face.video) { face.video.srcObject = null; face.video.remove(); face.video = null; }
    // 必须 stop track，否则摄像头指示灯和占用会一直挂着。
    if (face.stream) {
      for (const track of face.stream.getTracks()) track.stop();
      face.stream = null;
    }
    face.weight = 0;
    face.zero = null;
    face.recent = [];
    face.seenAt = -1e9;
    face.target = {};
    face.out = {};
    if (notify) postFaceStatus("off");
  }

  function setFace(active) {
    lastUserInteraction = performance.now();
    if (active) { void enableFace(); return true; }
    disableFace(true);
    return false;
  }

  function setFaceDelegate(value) {
    const next = String(value || "").toLowerCase() === "gpu" ? "GPU" : "CPU";
    if (next === face.delegate) return;
    face.delegate = next;
    // 换后端要重建 worker 与模型，摄像头一起重启最省事；不需重载整个 Live2D。
    if (face.mode === "on" || face.mode === "starting") {
      disableFace(false);
      void enableFace();
    }
  }

  // 摄像头模仿幅度（百分比 50~300）：只放大头部/身体姿态与视线，不动睁眼与嘴型。
  function setFaceGain(value) {
    faceGain = clampNumber(value, 50, 300) / 100;
  }

  // 说话时嘴巴交给 TTS（mesh-avatar 的 lipSync 会取 max），这里只负责权重淡入淡出。
  function updateFaceWeight(now, dt) {
    if (face.mode === "on" && now - face.seenAt < 400) {
      face.weight = Math.min(1, face.weight + dt / 0.3);
    } else {
      face.weight = Math.max(0, face.weight - dt / 0.5);
    }
    if (face.weight > 0.001) {
      const ease = 1 - Math.exp(-dt * 30);
      for (const key of Object.keys(face.target)) {
        const value = face.target[key];
        face.out[key] = face.out[key] === undefined ? value : face.out[key] + (value - face.out[key]) * ease;
      }
    } else if (face.weight === 0) {
      face.out = {};
    }
    return face.weight;
  }

  function setThinking(active) {
    const wasThinking = thinking;
    thinking = Boolean(active);
    if (thinking) {
      lastInteraction = performance.now();
      lastUserInteraction = lastInteraction;
      // 思考一开始就把常驻 GIF 顶到头顶；重复下发不会重启动画。
      if (!wasThinking || bubbleName !== THINKING_BUBBLE) showBubble(THINKING_BUBBLE);
    } else if (wasThinking && bubbleName === THINKING_BUBBLE) {
      hideBubble();
    }
  }

  // 待机动作轮播开关：菜单关掉后仍保留运行时的随机 idle，只是不再按序主动播。
  function setAutoRotate(active) {
    autoRotate = Boolean(active);
    const now = performance.now();
    nextAutoRotate = now + 5000;
    nextMicroAt = now + MICRO_GAP_MIN;
    microUntil = 0;
    microParams = null;
    lastInteraction = now;
    lastUserInteraction = lastInteraction;
    return autoRotate;
  }

  // TTS 在 Python 侧整段播放，没有可读的实时电平；用回复文本估算音节包络，
  // 再交给运行时的 setVoiceLevel 生成嘴型（现有 speakKana 只支持假名）。
  // 嘴型节奏原本约 316 字/分钟，比 TTS 吐字偏快；统一放慢一倍（所有时间 ×2）。
  const MOUTH_TIME_SCALE = 2;
  const SPEECH_PAUSE = /[，。！？、；：,.!?;:…]/;
  function setSpeech(text) {
    const source = String(text || "").trim();
    const parts = [];
    let at = 0;
    for (const ch of Array.from(source)) {
      if (SPEECH_PAUSE.test(ch)) { at += 0.32 * MOUTH_TIME_SCALE; continue; }
      if (/\s/.test(ch)) { at += 0.08 * MOUTH_TIME_SCALE; continue; }
      parts.push({ at: at, dur: (0.16 + Math.random() * 0.1) * MOUTH_TIME_SCALE, amp: 0.45 + Math.random() * 0.45 });
      at += 0.19 * MOUTH_TIME_SCALE;
    }
    speechSchedule = parts.length ? parts : null;
    speechStartedAt = performance.now();
  }

  function speechLevel(now) {
    if (!speechSchedule) return 0.25 + 0.2 * Math.sin((now - speechStartedAt) / (90 * MOUTH_TIME_SCALE));
    const duration = speechSchedule[speechSchedule.length - 1].at + 0.5 * MOUTH_TIME_SCALE;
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
    const now = performance.now();
    state = nextState === "talking" ? "talking" : "idle";
    visible = Boolean(isVisible);
    lastInteraction = now;
    lastUserInteraction = now;
    if (state === "talking" && !wasTalking) {
      speechStartedAt = now;
      // 正式开口时补一个短动作；预览消息已经发过 nod，800ms 冷却会自动跳过，避免重复。
      if (ready && !disposed && avatar && now - lastAction >= 800) {
        playAction(Math.random() < 0.7 ? "nod" : "giggle", 1, now, null);
      }
    }
    if (!ready || disposed || !avatar) return;
    if (typeof avatar.setSpeaking === "function") avatar.setSpeaking(state === "talking");
    // 窗口隐藏会清掉气泡；重新显示时只要还在思考就立即恢复常驻 GIF。
    if (visible && thinking && bubbleEnabled && bubbleName !== THINKING_BUBBLE) showBubble(THINKING_BUBBLE);
    if (!visible) {
      petting = false;
      petMix = 0;
      microUntil = 0;
      microParams = null;
      hideBubble();
      if (raf) { cancelAnimationFrame(raf); raf = 0; }
      stopMaskSampling();
      disableFace(true);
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
      autoRotate: autoRotate,
      idleMs: Math.round(performance.now() - lastUserInteraction),
      idleDozeAt: Math.round(lastIdleDozeAt),
      tiptoeMs: Math.max(0, Math.round(tiptoeUntil - performance.now())),
      microMs: Math.max(0, Math.round(microUntil - performance.now())),
      microKeys: microParams ? Object.keys(microParams) : [],
      bubbleEnabled: bubbleEnabled,
      bubble: bubbleName,
      bubbleMs: Math.max(0, Math.round(bubbleUntil - performance.now())),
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
    if (diagTimer2) { clearTimeout(diagTimer2); diagTimer2 = null; }
    hideBubble();
    disableFace(false);
    window.removeEventListener("resize", onResize);
    document.removeEventListener("visibilitychange", onVisibility);
    if (avatar && typeof avatar.setEditorView === "function") avatar.setEditorView({ zoom: 1, panX: 0, panY: 0 });
    if (avatar && typeof avatar.destroy === "function") avatar.destroy();
    avatar = null;
  }

  window.lianxinLive2D = {
    react: react,
    setTracking: setTracking,
    setThinking: setThinking,
    setSpeech: setSpeech,
    setState: setState,
    setFace: setFace,
    setFaceDelegate: setFaceDelegate,
    setFaceGain: setFaceGain,
    setAutoRotate: setAutoRotate,
    setPetting: setPetting,
    setBubbles: setBubbles,
    showBubble: showBubble,
    hideBubble: hideBubble,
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
        if (data.type === "react") api.react(String(data.name || ""), Number(data.priority) || 1, Boolean(data.noBubble));
        else if (data.type === "speech") api.setSpeech(String(data.text || ""));
        else if (data.type === "tracking") api.setTracking(Number(data.x) || 0, Number(data.y) || 0, Boolean(data.near), data.active !== false, Boolean(data.leave));
        else if (data.type === "thinking") api.setThinking(Boolean(data.active));
        else if (data.type === "state") api.setState(String(data.state || "idle"), Boolean(data.visible));
        else if (data.type === "face") api.setFace(Boolean(data.active));
        else if (data.type === "face-delegate") api.setFaceDelegate(String(data.value || "cpu"));
        else if (data.type === "face-gain") api.setFaceGain(Number(data.value));
        else if (data.type === "auto-rotate") api.setAutoRotate(Boolean(data.active));
        else if (data.type === "petting") api.setPetting(Boolean(data.active));
        else if (data.type === "bubbles") api.setBubbles(Boolean(data.active));
        else if (data.type === "bubble") api.showBubble(String(data.name || ""), Number(data.duration));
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
      || face.weight > 0.001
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

      // 说话期间表情保持到本轮结束（情绪说话脸不会在句中被 4.5s 定时清掉）。
      const holdExpression = state === "talking";
      if (expression !== "neutral" && !holdExpression && now > expressionUntil) expression = "neutral";
      const effective = expression;
      if (effective !== lastAppliedExpression && typeof avatar.setExpression === "function") {
        avatar.setExpression(effective);
        lastAppliedExpression = effective;
      }

      // 闲置 25 分钟打瞌睡：只按“真实交互”计时，自动轮播播动作不算交互。
      // 说话、思考、摄像头追踪、页面隐藏时跳过，避免打断实时链路。
      if (state !== "talking" && !thinking && face.weight < 0.001 && !document.hidden
          && now >= motionBusyUntil
          && now - lastUserInteraction >= IDLE_DOZE_MS && now - lastIdleDozeAt >= IDLE_DOZE_MS) {
        lastIdleDozeAt = now;
        lastUserInteraction = now;
        playAction("doze", 0, now, "halfLidded");
        // 让打瞌睡播完，不被紧随其后的自动轮播覆盖。
        nextAutoRotate = Math.max(nextAutoRotate, now + (motionMs.doze || 7200) + 2000);
      }

      // 平时待机轮播：不依赖运行时的随机 idle，按顺序把「看得见」的动作轮一遍。
      // 说话、思考、摄像头追踪时跳过，避免和实时参数覆盖或情绪动作打架。
      if (autoRotate && state !== "talking" && !thinking && face.weight < 0.001
          && now >= motionBusyUntil && !document.hidden) {
        // 上一次歪头排队的“反向歪头”：隔一个短间隔接着播，形成一前一后的组合。
        if (idleFollowUpId && now >= idleFollowUpAt) {
          const followUp = idleFollowUpId;
          idleFollowUpId = "";
          idleFollowUpAt = 0;
          playAction(followUp, 0, now, null);
          nextAutoRotate = Math.max(nextAutoRotate, now + (motionMs[followUp] || 4200) + 1200);
        } else if (now >= nextAutoRotate) {
          const id = IDLE_ROTATION[idleRotationIndex % IDLE_ROTATION.length];
          idleRotationIndex += 1;
          playAction(id, 0, now, null);
          // 两种歪头有 45% 概率接上反向的那个；其余动作不排队。
          const pair = IDLE_TILT_PAIR[id.toLowerCase()];
          if (pair && Math.random() < 0.45) {
            idleFollowUpId = pair;
            idleFollowUpAt = now + (motionMs[id] || 4200) + 350;
          }
          nextAutoRotate = now + IDLE_ROTATE_MS + Math.random() * 4000;
        }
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
      controls.angleX += (tracking.x * 30 - controls.angleX) * ease;
      controls.angleY += (tracking.y * 22 - controls.angleY) * ease;
      const settled = !hasTracking
        && Math.abs(controls.gazeX) < 0.01 && Math.abs(controls.gazeY) < 0.01
        && Math.abs(controls.angleX) < 0.05 && Math.abs(controls.angleY) < 0.05;
      // 摄像头追踪优先于鼠标视线；weight 负责淡入淡出，避免开关瞬间抽搐。
      const faceWeight = updateFaceWeight(now, dt);
      const faceActive = faceWeight > 0.001;
      const extra = {};
      let extraActive = false;

      // 微动作：只在大动作/组合表情/摸头/追踪/说话/摄像头都空闲的间隙触发，
      // 每帧从默认值插值到目标再回弹（快进、保持、缓出），到期立即释放给运行时。
      // 鼠标或摄像头一介入就取消，避免和实时视线/头部参数抢同一批键。
      if (hasTracking || faceActive) { microUntil = 0; microParams = null; }
      if (!autoRotate || state === "talking" || thinking || document.hidden
          || now < motionBusyUntil || now < poseUntil || now < dozeUntil
          || petMix > 0.01 || trackingNear || now < pleadUntil || hasTracking || faceActive) {
        microUntil = 0;
        microParams = null;
      } else if (now >= nextMicroAt) {
        let index = Math.floor(Math.random() * MICRO_MOTIONS.length);
        if (index === lastMicroIndex) index = (index + 1) % MICRO_MOTIONS.length;
        lastMicroIndex = index;
        const motion = MICRO_MOTIONS[index];
        microStart = now;
        microUntil = now + motion.ms;
        microParams = typeof motion.params === "function" ? motion.params() : motion.params;
        nextMicroAt = microUntil + MICRO_GAP_MIN + Math.random() * (MICRO_GAP_MAX - MICRO_GAP_MIN);
      }
      if (now < microUntil && microParams) {
        const p = (now - microStart) / (microUntil - microStart);
        const rise = Math.min(1, p / 0.18), fall = Math.min(1, (1 - p) / 0.42);
        const smooth = (t) => t * t * (3 - 2 * t);
        const env = Math.min(smooth(rise), smooth(fall));
        for (const key of Object.keys(microParams)) {
          const def = MICRO_DEFAULTS[key] === undefined ? 0 : MICRO_DEFAULTS[key];
          extra[key] = def + (microParams[key] - def) * env;
        }
        extraActive = true;
      } else {
        microUntil = 0;
        microParams = null;
      }

      // 「别走」：短暂朝离开方向看，张嘴。
      if (now < pleadUntil) {
        const k = (pleadUntil - now) / PLEAD_MS;
        extra.gazeX = pleadX * k;
        extra.gazeY = pleadY * k;
        extra.mouthOpen = 0.16 * k;
        extra.angleY = controls.angleY + 3 * k;
        extraActive = true;
      }
      // 近身：抬头直视 + 微张嘴。
      if (trackingNear) {
        extra.angleY = (extra.angleY ?? controls.angleY) + 6;
        extra.mouthOpen = Math.max(extra.mouthOpen ?? 0, 0.12);
        extraActive = true;
      }
      if (now < poseUntil && poseParams) {
        Object.assign(extra, poseParams);
        extraActive = true;
      }
      // 摸头：与说话/瞌睡互斥，眼睛半闭、腮红渐入、呼吸加快。
      const petAllowed = petting && state !== "talking" && !document.hidden && now >= dozeUntil;
      petMix += ((petAllowed ? 1 : 0) - petMix) * (1 - Math.exp(-dt * (petAllowed ? 5 : 3)));
      if (petMix > 0.01) {
        const fastBreath = 0.5 + 0.5 * Math.sin(now / 1800 * Math.PI * 2);
        extra.eyeLOpen = 1 - 0.45 * petMix;
        extra.eyeROpen = 1 - 0.45 * petMix;
        extra.eyeSmile = Math.max(extra.eyeSmile ?? 0, 0.9 * petMix);
        extra.blush = Math.max(extra.blush ?? 0, 0.65 * petMix);
        extra.browY = Math.max(extra.browY ?? 0, 0.15 * petMix);
        extra.mouthForm = (extra.mouthForm ?? 0) - 0.3 * petMix;
        extra.breath = (1 - petMix) * 0.45 + petMix * (0.25 + 0.6 * fastBreath);
        extraActive = true;
      }
      const params = { ...controls, blush, ...extra };
      if (faceActive) {
        const blend = faceWeight * faceWeight * (3 - 2 * faceWeight);
        for (const key of Object.keys(face.out)) {
          const base = FACE_DEFAULTS[key] === undefined ? 0 : FACE_DEFAULTS[key];
          params[key] = base + (face.out[key] - base) * blend;
        }
      }
      if (hasTracking || faceActive || extraActive || (overrideApplied && !settled)) {
        avatar.setParameters(params);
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

      // 踮脚尖：应激式单次弹跳，总时长 325ms。前 30% 快速弹起（ease-out），
      // 后 70% 带重力感落地（ease-in），比原来的 sin 半波更急促。
      // 位移走渲染器 setEditorView(panY)，mask 从 canvas 采样会自然跟随。
      if (typeof avatar.setEditorView === "function") {
        if (now < tiptoeUntil) {
          const progress = Math.min(1, (now - tiptoeStart) / TIPTOE_MS);
          const wave = progress * TIPTOE_LIFTS;
          const phase = wave - Math.floor(wave);
          const envelope = TIPTOE_LIFTS === 1
            ? (phase < TIPTOE_RISE
              ? 1 - Math.pow(1 - phase / TIPTOE_RISE, 3)
              : Math.max(0, 1 - Math.pow((phase - TIPTOE_RISE) / (1 - TIPTOE_RISE), 2)))
            : Math.sin(phase * Math.PI);
          const lift = envelope * TIPTOE_PX;
          avatar.setEditorView({ zoom: 1, panX: 0, panY: -lift });
        } else if (tiptoeUntil > 0) {
          avatar.setEditorView({ zoom: 1, panX: 0, panY: 0 });
          tiptoeUntil = 0;
        }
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
    bubbleEl = bubbleElement;
    // 首帧预热九个槽位：dots 与 thinking 共用 thinking.gif，避免 404 和首次空框。
    for (const name of BUBBLE_NAMES) {
      const img = new Image();
      img.src = bubbleAssetUrl(name);
      bubblePreloads.push(img);
    }
    // 思考 GIF 再显式预热一次，确保常驻思考气泡独立可用。
    const thinkingPreload = new Image();
    thinkingPreload.src = bubbleAssetUrl(THINKING_BUBBLE);
    bubblePreloads.push(thinkingPreload);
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
    lastUserInteraction = performance.now();
    nextAutoRotate = performance.now() + 9000;
    nextMicroAt = performance.now() + 6000;
    lastFrame = performance.now();
    raf = requestAnimationFrame(frame);
    postToHost({ type: "ready" });
    startMaskSampling(true);
    console.info("LIANXIN_MESH_READY");
    // 启动自检只保留“渲染无输出”的错误检测，不再定时上报诊断到 debug.log。
    diagTimer2 = setTimeout(function () {
      // 画面长期无输出时不再静默：宿主会显示错误条，避免出现“看不见也点不动”的窗口。
      if (maskOpaque <= 0) {
        fail(new Error("渲染无输出：画布 8 秒内没有任何不透明像素，请检查 WebGL2 是否可用"));
      }
    }, 8000);
  } catch (error) {
    fail(error);
  }
})();
