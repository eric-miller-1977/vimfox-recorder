(() => {
  "use strict";
  if (window.__vimfoxRecorderLoaded) return;
  window.__vimfoxRecorderLoaded = true;

  const HOTKEYS_STORAGE_KEY = "vfHotkeys";
  const HOTKEY_DEFAULTS = Object.assign({
    enabled: true,
    action: "KeyR",
    hintsOnly: "",
    cancel: "Escape",
    hintKeys: "1234567890",
    ignoreInInputs: true
  }, window.VIMFOX_HOTKEYS || {});
  const BINDING_CODE = /^(Key[A-Z]|Digit[0-9]|Numpad[0-9]|F([1-9]|1[0-2])|Escape|Space|Enter|Tab|Backspace|Delete|Insert|Home|End|PageUp|PageDown|ArrowUp|ArrowDown|ArrowLeft|ArrowRight|Minus|Equal|BracketLeft|BracketRight|Backslash|Semicolon|Quote|Comma|Period|Slash|Backquote|NumpadAdd|NumpadSubtract|NumpadMultiply|NumpadDivide|NumpadDecimal)$/;
  let hotkeys = normalizeHotkeys(HOTKEY_DEFAULTS);
  let HINT_KEYS = hotkeys.hintKeys;
  const STORAGE_KEY = "vfSettings";
  const KEEPALIVE_MS = 15000;
  const SAVE_TIMEOUT_MS = 600000;
  const PRESETS = {
    auto: { bpp: 0.14, cap: 24000000 },
    max: { bpp: 0.30, cap: 50000000 },
    high: { bpp: 0.20, cap: 32000000 },
    medium: { bpp: 0.11, cap: 16000000 },
    low: { bpp: 0.06, cap: 8000000 },
    custom: { bpp: 0, cap: 0 }
  };
  const DEFAULT_SETTINGS = {
    preset: "high", videoMbps: 12, audioKbps: 192, codec: "auto",
    contentHint: "detail", limitGb: 8, showStats: true, autoPause: true
  };

  let settings = Object.assign({}, DEFAULT_SETTINGS);
  let selectedVideo = null, savedOutline = null, hintItems = [], hintBuf = "";
  let recorder = null, stream = null;
  let recording = false, finishing = false, waitingForPlay = false;
  let recordingPaused = false, startingRecording = false, observedVideo = null;
  let sessionId = null, chunkIndex = 0, pendingChunks = [], keepAliveTimer = null;
  const pendingSaves = new Map();
  let overlayHost = null, shadow = null, statusNode = null, statsNode = null;
  let repositionScheduled = false, statsTimer = null;
  let statsBytes = 0, statsMs = 0, statsTick = 0, statsTarget = 0;

  const CSS = `
    :host{--ink:#0b0d12;--surface:#141821;--line:#2a3242;--text:#eef1f7;--muted:#93a0b4;--amber:#ffb020;--red:#ff3b47;--green:#2fd07a;--blue:#3d9bff}
    [hidden]{display:none!important}
    .hint{position:fixed;transform:translate(-50%,-50%);min-width:22px;height:22px;padding:0 5px;display:grid;place-items:center;color:#14100a;background:linear-gradient(160deg,#ffd166,var(--amber));border:2px solid #14100a;border-radius:5px;font:bold 13px ui-monospace,monospace;box-shadow:0 2px 10px #000a;pointer-events:none;animation:vf-in .14s ease-out}
    @keyframes vf-in{from{transform:translate(-50%,-50%) scale(.6);opacity:0}to{transform:translate(-50%,-50%) scale(1);opacity:1}}
    #status{position:fixed;right:16px;bottom:16px;max-width:min(430px,calc(100vw - 32px));padding:10px 13px;border-radius:9px;color:var(--text);background:#141821f2;border:1px solid var(--line);border-left:3px solid var(--amber);font:13px/1.45 system-ui,sans-serif;box-shadow:0 8px 28px #000a;white-space:pre-wrap;pointer-events:none}
    #status.recording{border-left-color:var(--red)}
    #status.recording::before{content:"";display:inline-block;width:8px;height:8px;border-radius:50%;background:var(--red);margin-right:8px;box-shadow:0 0 10px var(--red);animation:vf-pulse 1.2s ease-in-out infinite}
    #status.waiting{border-left-color:var(--blue)}
    @keyframes vf-pulse{0%,100%{opacity:1}50%{opacity:.25}}
    #stats{position:fixed;left:16px;bottom:16px;padding:7px 11px;border-radius:8px;background:#0b0d12e6;border:1px solid var(--line);color:var(--muted);font:12px/1.3 ui-monospace,monospace;box-shadow:0 6px 20px #0009;white-space:nowrap;pointer-events:none;max-width:calc(100vw - 32px);overflow:hidden;text-overflow:ellipsis}
    #stats.good{color:var(--green);border-color:#2fd07a55}
    #stats.warn{color:var(--amber);border-color:#ffb02055}
    #stats.bad{color:var(--red);border-color:#ff3b4755}
    #stats.paused{color:var(--blue);border-color:#3d9bff55}
  `;

  const clamp = (v, a, b) => Math.min(Math.max(v, a), b);

  function normalizeSettings(raw) {
    const next = Object.assign({}, DEFAULT_SETTINGS, raw && typeof raw === "object" ? raw : {});
    if (!PRESETS[next.preset]) next.preset = DEFAULT_SETTINGS.preset;
    next.videoMbps = clamp(Number(next.videoMbps) || 12, 1, 50);
    next.audioKbps = clamp(Number(next.audioKbps) || 192, 96, 320);
    next.limitGb = clamp(Number(next.limitGb) || 8, 1, 16);
    if (!["auto", "vp9", "vp8"].includes(next.codec)) next.codec = "auto";
    if (!["auto", "detail", "motion", "text"].includes(next.contentHint)) next.contentHint = "detail";
    next.showStats = !!next.showStats;
    next.autoPause = !!next.autoPause;
    return next;
  }

  function parseBinding(value) {
    const parts = String(value || "").split("+").map((p) => p.trim()).filter(Boolean);
    if (!parts.length) return null;
    const code = parts[parts.length - 1];
    if (!BINDING_CODE.test(code)) return null;
    const mods = parts.slice(0, -1).map((p) => p.toLowerCase());
    if (mods.some((m) => !["ctrl", "alt", "shift", "meta"].includes(m))) return null;
    return {
      ctrl: mods.includes("ctrl"),
      alt: mods.includes("alt"),
      shift: mods.includes("shift"),
      meta: mods.includes("meta"),
      code
    };
  }

  function normalizeBinding(value) {
    const binding = parseBinding(value);
    if (!binding) return "";
    const mods = [];
    if (binding.ctrl) mods.push("Ctrl");
    if (binding.alt) mods.push("Alt");
    if (binding.shift) mods.push("Shift");
    if (binding.meta) mods.push("Meta");
    mods.push(binding.code);
    return mods.join("+");
  }

  function matchesBinding(event, binding) {
    return !!binding && event.code === binding.code &&
      event.ctrlKey === binding.ctrl && event.altKey === binding.alt &&
      event.shiftKey === binding.shift && event.metaKey === binding.meta;
  }

  function bindingChar(binding) {
    if (!binding || binding.ctrl || binding.alt || binding.meta || binding.shift) return "";
    const letter = /^Key([A-Z])$/.exec(binding.code);
    if (letter) return letter[1].toLowerCase();
    const digit = /^Digit([0-9])$/.exec(binding.code);
    return digit ? digit[1] : "";
  }

  function sanitizeAlphabet(raw, blocked) {
    const seen = new Set();
    let out = "";
    for (const ch of String(raw || "").toLowerCase()) {
      if (!/[a-z0-9]/.test(ch)) continue;
      if (blocked.indexOf(ch) >= 0 || seen.has(ch)) continue;
      seen.add(ch);
      out += ch;
      if (out.length >= 32) break;
    }
    return out;
  }

  function normalizeHotkeys(raw) {
    const src = Object.assign({}, HOTKEY_DEFAULTS, raw && typeof raw === "object" ? raw : {});
    const action = normalizeBinding(src.action) || normalizeBinding(HOTKEY_DEFAULTS.action) || "KeyR";
    const hintsOnly = normalizeBinding(src.hintsOnly);
    let cancel = normalizeBinding(src.cancel) || "Escape";
    if (cancel === action) cancel = action === "Escape" ? "Backspace" : "Escape";
    const blocked = [action, hintsOnly, cancel].map((v) => bindingChar(parseBinding(v))).filter(Boolean);
    let alphabet = sanitizeAlphabet(src.hintKeys, blocked);
    if (!alphabet) alphabet = sanitizeAlphabet(HOTKEY_DEFAULTS.hintKeys, blocked);
    if (!alphabet) alphabet = sanitizeAlphabet("abcdefghijklmnopqrstuvwxyz0123456789", blocked);
    if (alphabet.length < 2) alphabet = sanitizeAlphabet("1234567890abcdefghijklmnopqrstuvwxyz", blocked);
    return {
      enabled: src.enabled !== false,
      action,
      hintsOnly: hintsOnly === action || hintsOnly === cancel ? "" : hintsOnly,
      cancel,
      hintKeys: alphabet,
      ignoreInInputs: src.ignoreInInputs !== false
    };
  }

  function keyLabel(value) {
    const binding = parseBinding(value);
    if (!binding) return "—";
    const mods = [];
    if (binding.ctrl) mods.push("Ctrl");
    if (binding.alt) mods.push("Alt");
    if (binding.shift) mods.push("Shift");
    if (binding.meta) mods.push("Meta");
    let name = binding.code;
    const letter = /^Key([A-Z])$/.exec(binding.code);
    const digit = /^Digit([0-9])$/.exec(binding.code);
    const numpad = /^Numpad([0-9])$/.exec(binding.code);
    if (letter) name = letter[1];
    else if (digit) name = digit[1];
    else if (numpad) name = "Num" + numpad[1];
    else if (binding.code === "Escape") name = "Esc";
    mods.push(name);
    return mods.join("+");
  }

  function applyHotkeys(raw) {
    hotkeys = normalizeHotkeys(raw);
    HINT_KEYS = hotkeys.hintKeys;
    clearHints();
  }

  function loadHotkeys() {
    return browser.storage.local.get(HOTKEYS_STORAGE_KEY)
      .then((res) => applyHotkeys(res && res[HOTKEYS_STORAGE_KEY]))
      .catch(() => {});
  }

  browser.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes[HOTKEYS_STORAGE_KEY]) {
      applyHotkeys(changes[HOTKEYS_STORAGE_KEY].newValue);
    }
  });

  // Одноразовый перенос настроек MiniVideo Recorder (mvr* -> vf*).
  async function migrateLegacyStorage() {
    try {
      const data = await browser.storage.local.get(["mvrSettings", "mvrHotkeys", "vfSettings", "vfHotkeys"]);
      const patch = {};
      if (data.vfSettings === undefined && data.mvrSettings !== undefined) patch.vfSettings = data.mvrSettings;
      if (data.vfHotkeys === undefined && data.mvrHotkeys !== undefined) {
        const legacy = Object.assign({}, data.mvrHotkeys);
        // старый буквенный алфавит по умолчанию меняем на цифровой; кастомный не трогаем
        if (legacy.hintKeys === "asdfghjklqwetyuiopzxcvbnm") legacy.hintKeys = "1234567890";
        patch.vfHotkeys = legacy;
      }
      if (Object.keys(patch).length) await browser.storage.local.set(patch);
      if (data.mvrSettings !== undefined || data.mvrHotkeys !== undefined) {
        await browser.storage.local.remove(["mvrSettings", "mvrHotkeys"]);
      }
    } catch (_) {}
  }

  function loadSettings() {
    return browser.storage.local.get(STORAGE_KEY).then((res) => {
      settings = normalizeSettings(res && res[STORAGE_KEY]);
      renderStats();
    }).catch(() => {});
  }

  browser.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes[STORAGE_KEY]) {
      settings = normalizeSettings(changes[STORAGE_KEY].newValue);
      renderStats();
      if (recording || finishing || waitingForPlay) showStatus("Настройки качества сохранены. Применятся со следующей записи.", 2200);
    }
  });

  function ensureOverlay() {
    if (overlayHost && overlayHost.isConnected) return;
    if (!overlayHost) {
      overlayHost = document.createElement("div");
      overlayHost.id = "vimfox-recorder-overlay";
      Object.assign(overlayHost.style, { position: "fixed", inset: "0", zIndex: "2147483647", pointerEvents: "none" });
      shadow = overlayHost.attachShadow({ mode: "open" });
      const style = document.createElement("style");
      style.textContent = CSS;
      statusNode = document.createElement("div");
      statusNode.id = "status";
      statusNode.hidden = true;
      statsNode = document.createElement("div");
      statsNode.id = "stats";
      statsNode.hidden = true;
      shadow.append(style, statsNode, statusNode);
    }
    (document.body || document.documentElement).appendChild(overlayHost);
  }

  function showStatus(message, timeout = 3500) {
    ensureOverlay();
    statusNode.textContent = message;
    statusNode.classList.toggle("recording", (recording && !recordingPaused) || finishing);
    statusNode.classList.toggle("waiting", waitingForPlay || recordingPaused);
    statusNode.hidden = false;
    if (showStatus.timer) clearTimeout(showStatus.timer);
    if (timeout > 0) {
      showStatus.timer = setTimeout(() => {
        if (!recording && !finishing && !waitingForPlay && pendingSaves.size === 0) statusNode.hidden = true;
      }, timeout);
    }
  }

  function collectVideos(root, depth, out) {
    if (depth > 6 || out.length >= 200) return;
    for (const video of root.querySelectorAll("video")) out.push(video);
    for (const el of root.querySelectorAll("*")) {
      if (el.shadowRoot && el !== overlayHost) collectVideos(el.shadowRoot, depth + 1, out);
      if (out.length >= 200) return;
    }
  }

  function visibleVideos() {
    const all = [];
    collectVideos(document, 0, all);
    return all.filter((video) => {
      const rect = video.getBoundingClientRect();
      if (rect.width < 80 || rect.height < 60) return false;
      if (rect.bottom <= 0 || rect.right <= 0 || rect.top >= innerHeight || rect.left >= innerWidth) return false;
      const style = getComputedStyle(video);
      return style.display !== "none" && style.visibility !== "hidden" && Number(style.opacity) > 0 && video.getClientRects().length > 0;
    });
  }

  function positionHint(el, video) {
    const rect = video.getBoundingClientRect();
    el.style.left = Math.max(24, rect.left + 24) + "px";
    el.style.top = Math.max(16, rect.top + 16) + "px";
  }

  // Метки как в Vimfox: одинаковая длина, основание = алфавит, младший разряд справа.
  function makeHintLabel(index, length) {
    if (HINT_KEYS.length < 2) return HINT_KEYS[0].repeat(index + 1);
    let label = "";
    for (let i = 0; i < length; i++) {
      label = HINT_KEYS[index % HINT_KEYS.length] + label;
      index = Math.floor(index / HINT_KEYS.length);
    }
    return label;
  }

  function showHintsFor(videos) {
    ensureOverlay();
    clearHints();
    const length = HINT_KEYS.length > 1
      ? Math.max(1, Math.ceil(Math.log(Math.max(1, videos.length)) / Math.log(HINT_KEYS.length)))
      : 1;
    videos.forEach((video, index) => {
      const el = document.createElement("div");
      el.className = "hint";
      el.textContent = makeHintLabel(index, length);
      positionHint(el, video);
      shadow.appendChild(el);
      hintItems.push({ video, el, label: el.textContent });
    });
    showStatus("Выбери видео: набери метку · " + keyLabel(hotkeys.cancel) + " — отмена.", 0);
  }

  function enterHintMode() {
    const videos = visibleVideos();
    if (!videos.length) showStatus("На странице не найдено видимых HTML5-видеоплееров.");
    else showHintsFor(videos);
  }

  function clearHints() {
    for (const item of hintItems) item.el.remove();
    hintItems = [];
    hintBuf = "";
  }

  function scheduleReposition() {
    if (!hintItems.length || repositionScheduled) return;
    repositionScheduled = true;
    requestAnimationFrame(() => {
      repositionScheduled = false;
      for (const item of hintItems) positionHint(item.el, item.video);
    });
  }

  function setSelection(video) {
    clearSelection();
    selectedVideo = video;
    savedOutline = { outline: video.style.outline, outlineOffset: video.style.outlineOffset };
    video.style.outline = "3px solid #2fd07a";
    video.style.outlineOffset = "3px";
  }

  function clearSelection() {
    if (selectedVideo && savedOutline) {
      selectedVideo.style.outline = savedOutline.outline;
      selectedVideo.style.outlineOffset = savedOutline.outlineOffset;
    }
    selectedVideo = null;
    savedOutline = null;
  }

  function selectVideoItem(item) {
    clearHints();
    setSelection(item.video);
    const src = item.video.currentSrc || item.video.src || "(источник не указан)";
    const size = item.video.videoWidth ? item.video.videoWidth + "×" + item.video.videoHeight : "разрешение ещё неизвестно";
    showStatus("Выбран видеоплеер · " + size + "\nИсточник: " + src.slice(0, 150) + "\n" + keyLabel(hotkeys.action) + " — запись. Качество — иконка расширения.");
  }

  // Поведение один в один как hintKey в Vimfox: фильтр по префиксу,
  // точное совпадение — выбор, тупик или клавиша вне алфавита — отмена.
  function hintKey(ch) {
    if (HINT_KEYS.indexOf(ch) < 0) { clearHints(); return; }
    hintBuf += ch;
    for (const item of hintItems) {
      if (!item.label.startsWith(hintBuf)) item.el.style.display = "none";
    }
    const hit = hintItems.find((item) => item.label === hintBuf);
    if (hit) { selectVideoItem(hit); return; }
    if (!hintItems.some((item) => item.label.startsWith(hintBuf))) clearHints();
  }

  function currentVideoInfo() {
    let width = 0, height = 0, frameRate = 0;
    if (stream) {
      const track = stream.getVideoTracks()[0];
      if (track) {
        const s = track.getSettings();
        width = s.width || 0;
        height = s.height || 0;
        frameRate = s.frameRate || 0;
      }
    }
    if (!width && selectedVideo) {
      width = selectedVideo.videoWidth || 0;
      height = selectedVideo.videoHeight || 0;
    }
    const known = width > 0 && height > 0;
    return { width: known ? width : 1920, height: known ? height : 1080, frameRate: frameRate || 30, known };
  }

  function computeVideoBitrate() {
    const info = currentVideoInfo();
    if (settings.preset === "custom") return Math.round(clamp(Number(settings.videoMbps) || 12, 1, 50) * 1000000);
    const preset = PRESETS[settings.preset] || PRESETS.high;
    const fps = clamp(info.frameRate || 30, 15, 60);
    return clamp(Math.round(info.width * info.height * fps * preset.bpp), 2500000, preset.cap);
  }

  function pickMimeType() {
    if (typeof MediaRecorder === "undefined") return "";
    const vp9 = ["video/webm;codecs=vp9,opus", "video/webm;codecs=vp9"];
    const vp8 = ["video/webm;codecs=vp8,opus", "video/webm;codecs=vp8"];
    const order = settings.codec === "vp8" ? vp8.concat(vp9) : vp9.concat(vp8);
    return order.concat(["video/webm"]).find((type) => MediaRecorder.isTypeSupported(type)) || "";
  }

  function shortCodec(mime) {
    const value = String(mime || "");
    if (/vp9/i.test(value)) return "VP9";
    if (/vp8/i.test(value)) return "VP8";
    if (/av01|av1/i.test(value)) return "AV1";
    return "WebM";
  }

  function makeSessionId() {
    if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    return hex.slice(0, 8) + "-" + hex.slice(8, 12) + "-" + hex.slice(12, 16) + "-" + hex.slice(16, 20) + "-" + hex.slice(20);
  }

  function fmtTime(ms) {
    const total = Math.floor(ms / 1000);
    return String(Math.floor(total / 60)).padStart(2, "0") + ":" + String(total % 60).padStart(2, "0");
  }

  function startStatsLoop(targetBps) {
    statsBytes = 0;
    statsMs = 0;
    statsTarget = targetBps;
    statsTick = performance.now();
    if (statsTimer) clearInterval(statsTimer);
    statsTimer = setInterval(() => {
      const now = performance.now();
      if (recorder && recorder.state === "recording") statsMs += now - statsTick;
      statsTick = now;
      renderStats();
    }, 500);
    renderStats();
  }

  function stopStatsLoop() {
    if (statsTimer) clearInterval(statsTimer);
    statsTimer = null;
    if (statsNode) statsNode.hidden = true;
  }

  function renderStats() {
    if (!statsNode) return;
    if (!settings.showStats || (!recording && !finishing)) {
      statsNode.hidden = true;
      return;
    }
    const info = currentVideoInfo();
    const seconds = statsMs / 1000;
    const actual = seconds > 0.75 ? (statsBytes * 8) / seconds : 0;
    const ratio = statsTarget > 0 ? actual / statsTarget : 0;
    statsNode.className = recordingPaused ? "paused" : (ratio >= 0.7 ? "good" : ratio >= 0.4 ? "warn" : "bad");
    statsNode.textContent = fmtTime(statsMs) + " · " + info.width + "×" + info.height + "@" + Math.round(info.frameRate) +
      " · " + shortCodec(recorder && recorder.mimeType) + " · " + (actual / 1000000).toFixed(1) + " / " +
      (statsTarget / 1000000).toFixed(1) + " Мбит/с · " + (statsBytes / 1048576).toFixed(0) + " МБ" +
      (recordingPaused ? " · ПАУЗА" : "");
    statsNode.hidden = false;
  }

  function attachVideoObservers(video) {
    if (!video || observedVideo === video) return;
    detachVideoObservers();
    observedVideo = video;
    video.addEventListener("playing", handleVideoPlaying);
    video.addEventListener("pause", handleVideoPause);
    video.addEventListener("waiting", handleVideoPause);
    video.addEventListener("ended", handleVideoEnded);
    video.addEventListener("error", handleVideoError);
    video.addEventListener("emptied", handleVideoEmptied);
  }

  function detachVideoObservers() {
    if (!observedVideo) return;
    const video = observedVideo;
    observedVideo = null;
    video.removeEventListener("playing", handleVideoPlaying);
    video.removeEventListener("pause", handleVideoPause);
    video.removeEventListener("waiting", handleVideoPause);
    video.removeEventListener("ended", handleVideoEnded);
    video.removeEventListener("error", handleVideoError);
    video.removeEventListener("emptied", handleVideoEmptied);
  }

  function handleVideoPlaying() {
    if (finishing) return;
    if (waitingForPlay) {
      beginActualRecording();
      return;
    }
    if (recorder && recorder.state === "paused") {
      try {
        recorder.resume();
        recordingPaused = false;
        showStatus("Запись возобновлена.", 2000);
        renderStats();
      } catch (error) {
        showStatus("Не удалось возобновить запись: " + error.message, 0);
      }
    } else if (recorder && recordingPaused) {
      recordingPaused = false;
      renderStats();
    }
  }

  function handleVideoPause() {
    if (finishing || !settings.autoPause) return;
    if (waitingForPlay) {
      showStatus("Видео на паузе. Жду Play — запись начнётся автоматически.\n" + keyLabel(hotkeys.action) + " или " + keyLabel(hotkeys.cancel) + " — отменить ожидание.", 0);
      return;
    }
    if (recorder && recorder.state === "recording") {
      if (typeof recorder.pause !== "function") {
        stopRecording("Рекордер не поддерживает паузу — завершаю запись.");
        return;
      }
      try {
        recorder.pause();
        recordingPaused = true;
        showStatus("Пауза — запись приостановлена. Жду продолжения воспроизведения.", 0);
        renderStats();
      } catch (error) {
        showStatus("Не удалось приостановить запись: " + error.message, 0);
      }
    }
  }

  function handleVideoEnded() {
    if (finishing) return;
    if (waitingForPlay) {
      cancelWaiting("Видео завершилось до начала записи. Перемотай в начало и повтори.");
      return;
    }
    if (recorder && recorder.state !== "inactive") stopRecording("Видео завершилось — завершаю и сохраняю запись.");
    else if (recording) abortRecording();
  }

  function handleVideoError() {
    if (finishing) return;
    if (waitingForPlay) cancelWaiting("Ошибка видео — ожидание отменено.");
    else if (recording) {
      showStatus("Ошибка видео — прерываю запись.", 0);
      abortRecording();
    }
  }

  function handleVideoEmptied() {
    if (finishing) return;
    if (waitingForPlay) cancelWaiting("Источник видео очищен — ожидание отменено.");
    else if (recorder && recorder.state !== "inactive") stopRecording("Источник видео изменился — сохраняю записанное.");
  }

  function stopStreamTracks() {
    if (stream) {
      for (const track of stream.getTracks()) track.stop();
      stream = null;
    }
  }

  function resetRecordingState() {
    detachVideoObservers();
    stopStreamTracks();
    stopStatsLoop();
    recorder = null;
    recording = false;
    finishing = false;
    waitingForPlay = false;
    recordingPaused = false;
    startingRecording = false;
    sessionId = null;
    chunkIndex = 0;
    pendingChunks = [];
    statsBytes = 0;
    statsMs = 0;
    statsTarget = 0;
    maybeStopKeepAlive();
  }

  function abortRecording(keepSelection = false) {
    const sid = sessionId;
    if (recorder) {
      recorder.onstop = null;
      recorder.ondataavailable = null;
      recorder.onerror = null;
      if (recorder.state !== "inactive") {
        try { recorder.stop(); } catch (_) {}
      }
    }
    resetRecordingState();
    if (!keepSelection) clearSelection();
    if (sid) browser.runtime.sendMessage({ type: "VIMFOX_CANCEL", sessionId: sid }).catch(() => {});
  }

  function cancelWaiting(message) {
    if (startingRecording) {
      showStatus("Запускаю запись…", 0);
      return;
    }
    waitingForPlay = false;
    detachVideoObservers();
    showStatus(message || "Ожидание отменено.");
  }

  async function startRecording() {
    if (!selectedVideo) return showStatus("Сначала нажми " + keyLabel(hotkeys.action) + " и выбери видеоплеер.");
    if (selectedVideo.ended) return showStatus("Видео уже закончилось. Перемотай в начало и запусти воспроизведение.");
    const capture = selectedVideo.captureStream || selectedVideo.mozCaptureStream;
    if (!capture) return showStatus("Этот Firefox не поддерживает захват потока через captureStream().");
    if (!pickMimeType()) return showStatus("MediaRecorder не нашёл поддерживаемый формат WebM.");
    ensureOverlay();
    attachVideoObservers(selectedVideo);
    if (selectedVideo.paused && settings.autoPause) {
      waitingForPlay = true;
      recordingPaused = false;
      showStatus("Видео на паузе. Жду Play — запись начнётся автоматически.\n" + keyLabel(hotkeys.action) + " или " + keyLabel(hotkeys.cancel) + " — отменить ожидание.", 0);
      return;
    }
    await beginActualRecording();
  }

  async function beginActualRecording() {
    if (startingRecording || recording || finishing) return;
    if (!selectedVideo) return;
    if (selectedVideo.ended) {
      cancelWaiting("Видео уже закончилось. Перемотай в начало и запусти воспроизведение.");
      return;
    }
    const capture = selectedVideo.captureStream || selectedVideo.mozCaptureStream;
    const mimeType = pickMimeType();
    if (!capture || !mimeType) {
      showStatus("Не удалось подготовить захват: нет captureStream() или поддерживаемого WebM.", 0);
      resetRecordingState();
      return;
    }
    startingRecording = true;
    try {
      attachVideoObservers(selectedVideo);
      try {
        stream = capture.call(selectedVideo);
      } catch (error) {
        if (error.name === "SecurityError") {
          showStatus("Видео загружено с другого домена без CORS-разрешения — браузер запрещает его захват. Это ограничение безопасности, расширение его не обходит.", 0);
        } else if (error.name === "InvalidStateError") {
          showStatus("Видео ещё не загрузило данные. Дождись начала воспроизведения и повтори.", 0);
        } else {
          showStatus("Не удалось получить медиапоток: " + error.message, 0);
        }
        abortRecording(true);
        return;
      }
      const videoTrack = stream.getVideoTracks()[0];
      if (!videoTrack) {
        showStatus("Видеодорожка недоступна для записи.", 0);
        abortRecording(true);
        return;
      }
      if (settings.contentHint !== "auto") {
        try { videoTrack.contentHint = settings.contentHint; } catch (_) {}
      }
      const info = currentVideoInfo();
      const videoBps = computeVideoBitrate();
      const audioBps = Math.round(settings.audioKbps * 1000);
      sessionId = makeSessionId();
      chunkIndex = 0;
      pendingChunks = [];
      const started = await browser.runtime.sendMessage({
        type: "VIMFOX_START", sessionId, mimeType, videoBps,
        limitGb: settings.limitGb, title: document.title || "video"
      });
      if (!started || !started.ok) throw new Error((started && started.error) || "фон не принял сессию");
      if (selectedVideo.ended) {
        abortRecording(true);
        showStatus("Видео завершилось до старта записи.", 0);
        return;
      }
      startKeepAlive();
      recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: videoBps, audioBitsPerSecond: audioBps });
      recorder.ondataavailable = (event) => {
        if (!event.data || event.data.size === 0) return;
        statsBytes += event.data.size;
        const sid = sessionId;
        const index = chunkIndex++;
        const task = browser.runtime.sendMessage({ type: "VIMFOX_CHUNK", sessionId: sid, index, chunk: event.data })
          .then((result) => {
            if (result && !result.ok) {
              showStatus("Фрагмент не принят: " + (result.error || "неизвестная ошибка"), 0);
              if (result.fatal && !finishing) stopRecording();
            }
          })
          .catch((error) => showStatus("Ошибка передачи фрагмента: " + error.message, 0));
        pendingChunks.push(task);
        task.finally(() => {
          const i = pendingChunks.indexOf(task);
          if (i >= 0) pendingChunks.splice(i, 1);
        });
      };
      recorder.onerror = (event) => {
        showStatus("Ошибка записи: " + ((event.error && event.error.message) || "неизвестная ошибка"), 0);
        if (recorder && recorder.state !== "inactive") {
          try { recorder.stop(); } catch (_) { abortRecording(); }
        } else abortRecording();
      };
      recorder.onstop = finalizeRecording;
      recorder.start(1000);
      recording = true;
      waitingForPlay = false;
      recordingPaused = false;
      const actualTarget = recorder.videoBitsPerSecond || videoBps;
      startStatsLoop(actualTarget);
      if (selectedVideo.paused && settings.autoPause) {
        if (typeof recorder.pause === "function") {
          try { recorder.pause(); recordingPaused = true; } catch (_) {}
        }
        showStatus("Пауза — запись приостановлена. Жду продолжения воспроизведения.", 0);
      } else {
        showStatus("Идёт запись · " + info.width + "×" + info.height + " · " + (actualTarget / 1000000).toFixed(1) + " Мбит/с\n" + keyLabel(hotkeys.action) + " — завершить. Качество — иконка расширения.", 0);
      }
    } catch (error) {
      showStatus("Не удалось начать запись: " + error.message, 0);
      abortRecording(true);
    } finally {
      startingRecording = false;
    }
  }

  function stopRecording(statusMessage) {
    // Не допускаем повторный stop -> abort, пока finalizeRecording ждёт последние чанки.
    if (finishing) return;
    if (waitingForPlay) {
      cancelWaiting(statusMessage || "Ожидание отменено.");
      return;
    }
    if (recorder && recorder.state !== "inactive") {
      finishing = true;
      startKeepAlive();
      try {
        recorder.stop();
        showStatus(statusMessage || "Завершаю запись…", 0);
        renderStats();
      } catch (_) {
        abortRecording();
      }
    } else if (recording || finishing) abortRecording();
  }

  async function finalizeRecording() {
    const sid = sessionId;
    startKeepAlive();
    try {
      await Promise.allSettled(pendingChunks);
      const result = await browser.runtime.sendMessage({ type: "VIMFOX_FINISH", sessionId: sid });
      if (result && result.ok) {
        pendingSaves.set(sid, Date.now() + SAVE_TIMEOUT_MS);
        showStatus(result.warning ? "Сохранение открыто. " + result.warning : "Запись завершена. Firefox открыл диалог сохранения.", 0);
      } else {
        showStatus("Не удалось сохранить запись: " + ((result && result.error) || "неизвестная ошибка"), 0);
      }
    } catch (error) {
      showStatus("Ошибка передачи записи: " + error.message, 0);
    } finally {
      resetRecordingState();
      clearSelection();
    }
  }

  function startKeepAlive() {
    if (keepAliveTimer) return;
    keepAliveTimer = setInterval(() => {
      const pingId = sessionId || (pendingSaves.size ? pendingSaves.keys().next().value : null);
      browser.runtime.sendMessage({ type: "VIMFOX_PING", sessionId: pingId }).catch(() => {});
      const now = Date.now();
      for (const [sid, deadline] of pendingSaves) {
        if (now > deadline) {
          pendingSaves.delete(sid);
          showStatus("Не дождались подтверждения сохранения. Запись осталась в IndexedDB.", 0);
        }
      }
      maybeStopKeepAlive();
    }, KEEPALIVE_MS);
  }

  function maybeStopKeepAlive() {
    if (keepAliveTimer && !recording && !finishing && pendingSaves.size === 0) {
      clearInterval(keepAliveTimer);
      keepAliveTimer = null;
    }
  }

  // Не async: иначе слушатель отвечал бы на каждое сообщение и мешал другим фреймам.
  browser.runtime.onMessage.addListener((message) => {
    if (!message || typeof message.type !== "string") return;
    if (message.type === "VIMFOX_TOGGLE_HINTS") {
      if (recording || finishing || waitingForPlay) {
        showStatus(waitingForPlay ? "Видео на паузе. Жду Play — запись начнётся автоматически.\n" + keyLabel(hotkeys.action) + " или " + keyLabel(hotkeys.cancel) + " — отменить ожидание." : (recordingPaused ? "Пауза — запись приостановлена." : "Идёт запись. Нажми " + keyLabel(hotkeys.action) + ", чтобы завершить."), 0);
        return Promise.resolve({ ok: true });
      }
      const videos = visibleVideos();
      if (videos.length) showHintsFor(videos);
      else if (window === window.top) showStatus("На странице не найдено видимых HTML5-видеоплееров.");
      return Promise.resolve({ ok: true });
    }
    if (message.type === "VIMFOX_GET_STATE") {
      const state = { ok: true, selected: !!selectedVideo, recording, finishing, waiting: waitingForPlay, paused: recordingPaused, info: currentVideoInfo() };
      if (selectedVideo || recording || finishing || waitingForPlay) return Promise.resolve(state);
      if (window !== window.top) return; // неактивный подфрейм не отвечает
      // Неактивный верхний фрейм отвечает с задержкой, чтобы активный iframe успел первым.
      return new Promise((resolve) => setTimeout(() => resolve(state), 300));
    }
    if (message.type === "VIMFOX_RECOVERY") {
      showStatus("Найдена несохранённая запись — Firefox снова открыл диалог сохранения.", 0);
      return Promise.resolve({ ok: true });
    }
    if (message.type === "VIMFOX_DOWNLOAD_DONE") {
      pendingSaves.delete(message.sessionId);
      maybeStopKeepAlive();
      const text = message.ok ? "Файл сохранён."
        : message.canceled ? "Сохранение отменено — запись удалена."
        : "Сохранение прервано: " + (message.error || "неизвестная ошибка") +
          ". Запись осталась в IndexedDB и будет предложена при следующем запуске браузера.";
      showStatus(text);
      return Promise.resolve({ ok: true });
    }
  });

  function isEditable(element) {
    if (!element || element.nodeType !== Node.ELEMENT_NODE) return false;
    return element.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(element.tagName) ||
      (element.getAttribute && element.getAttribute("role") === "textbox");
  }

  function codeToLetter(code) {
    const letter = /^Key([A-Z])$/.exec(code || "");
    if (letter) return letter[1].toLowerCase();
    const digit = /^Digit([0-9])$/.exec(code || "");
    if (digit) return digit[1];
    const numpad = /^Numpad([0-9])$/.exec(code || "");
    return numpad ? numpad[1] : null;
  }

  document.addEventListener("keydown", (event) => {
    if (!hotkeys || !hotkeys.enabled || event.defaultPrevented || event.repeat) return;
    if (hotkeys.ignoreInInputs && isEditable(event.composedPath()[0] || event.target)) return;

    const consume = () => {
      event.preventDefault();
      event.stopImmediatePropagation();
    };

    if (matchesBinding(event, parseBinding(hotkeys.cancel))) {
      if (hintItems.length) {
        clearHints();
        showStatus("Выбор отменён.");
        consume();
      } else if (waitingForPlay) {
        cancelWaiting("Ожидание отменено.");
        clearSelection();
        consume();
      } else if (selectedVideo && !recording && !finishing) {
        clearSelection();
        showStatus("Выбор видео снят.");
        consume();
      }
      return;
    }

    if (hintItems.length && !event.ctrlKey && !event.altKey && !event.metaKey) {
      const ch = codeToLetter(event.code);
      if (ch) {
        consume();
        hintKey(ch);
        return;
      }
    }

    if (hotkeys.hintsOnly && matchesBinding(event, parseBinding(hotkeys.hintsOnly))) {
      if (!recording && !finishing && !waitingForPlay) {
        consume();
        enterHintMode();
      }
      return;
    }

    if (matchesBinding(event, parseBinding(hotkeys.action))) {
      consume();
      if (finishing) return;
      if (recording) {
        stopRecording();
        return;
      }
      if (waitingForPlay) {
        cancelWaiting();
        return;
      }
      if (hintItems.length) {
        enterHintMode();
        return;
      }
      if (selectedVideo) {
        startRecording();
        return;
      }
      enterHintMode();
    }
  }, true);

  window.addEventListener("scroll", scheduleReposition, true);
  window.addEventListener("resize", scheduleReposition);
  window.addEventListener("pagehide", () => {
    const sid = sessionId;
    const wasRecording = recording || finishing;
    if (statsTimer) clearInterval(statsTimer);
    if (keepAliveTimer) clearInterval(keepAliveTimer);
    if (recorder && recorder.state !== "inactive") {
      try { recorder.stop(); } catch (_) {}
    }
    // Чанки уже лежат в фоне — просим сохранить, а не удалить.
    // Худший случай: теряется последний незакоммиченный чанк (~1 с).
    const type = wasRecording ? "VIMFOX_FINISH" : "VIMFOX_CANCEL";
    if (sid) browser.runtime.sendMessage({ type, sessionId: sid }).catch(() => {});
  });

  migrateLegacyStorage().then(() => {
    loadSettings();
    loadHotkeys();
  });
})();