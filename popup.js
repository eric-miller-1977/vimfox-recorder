"use strict";

const STORAGE_KEY = "vfSettings";
const HOTKEYS_KEY = "vfHotkeys";
const PRESETS = {
  auto: { bpp: 0.14, cap: 24000000 }, max: { bpp: 0.30, cap: 50000000 },
  high: { bpp: 0.20, cap: 32000000 }, medium: { bpp: 0.11, cap: 16000000 },
  low: { bpp: 0.06, cap: 8000000 }, custom: { bpp: 0, cap: 0 }
};
const DEFAULT_SETTINGS = {
  preset: "high", videoMbps: 12, audioKbps: 192, codec: "auto",
  contentHint: "detail", limitGb: 8, showStats: true, autoPause: true
};
const HK_DEFAULTS = Object.assign({
  enabled: true, action: "KeyR", hintsOnly: "", cancel: "Escape",
  hintKeys: "1234567890", ignoreInInputs: true
}, window.VIMFOX_HOTKEYS || {});
const CODE_RE = /^(Key[A-Z]|Digit[0-9]|Numpad[0-9]|F([1-9]|1[0-2])|Escape|Space|Enter|Tab|Backspace|Delete|Insert|Home|End|PageUp|PageDown|ArrowUp|ArrowDown|ArrowLeft|ArrowRight|Minus|Equal|BracketLeft|BracketRight|Backslash|Semicolon|Quote|Comma|Period|Slash|Backquote|NumpadAdd|NumpadSubtract|NumpadMultiply|NumpadDivide|NumpadDecimal)$/;

let settings = Object.assign({}, DEFAULT_SETTINGS);
let hk = Object.assign({}, HK_DEFAULTS);
let activeTab = null;
let tabState = null;
let savedTimer = null;

const el = (id) => document.getElementById(id);
const clamp = (v, a, b) => Math.min(Math.max(v, a), b);

function parseBinding(value) {
  const parts = String(value || "").split("+").map((p) => p.trim()).filter(Boolean);
  if (!parts.length) return null;
  const code = parts[parts.length - 1];
  if (!CODE_RE.test(code)) return null;
  const mods = parts.slice(0, -1).map((p) => p.toLowerCase());
  if (mods.some((m) => !["ctrl", "alt", "shift", "meta"].includes(m))) return null;
  return { ctrl: mods.includes("ctrl"), alt: mods.includes("alt"), shift: mods.includes("shift"), meta: mods.includes("meta"), code };
}

function normBinding(value) {
  const b = parseBinding(value);
  if (!b) return "";
  const mods = [];
  if (b.ctrl) mods.push("Ctrl");
  if (b.alt) mods.push("Alt");
  if (b.shift) mods.push("Shift");
  if (b.meta) mods.push("Meta");
  mods.push(b.code);
  return mods.join("+");
}

function bindingChar(value) {
  const b = parseBinding(value);
  if (!b || b.ctrl || b.alt || b.meta || b.shift) return "";
  const letter = /^Key([A-Z])$/.exec(b.code);
  if (letter) return letter[1].toLowerCase();
  const digit = /^Digit([0-9])$/.exec(b.code);
  return digit ? digit[1] : "";
}

function sanitizeAlphabet(raw, blocked) {
  const seen = new Set();
  let out = "";
  for (const ch of String(raw || "").toLowerCase()) {
    if (!/[a-z0-9]/.test(ch) || blocked.indexOf(ch) >= 0 || seen.has(ch)) continue;
    seen.add(ch);
    out += ch;
    if (out.length >= 32) break;
  }
  return out;
}

function normalizeHotkeys(raw) {
  const src = Object.assign({}, HK_DEFAULTS, raw && typeof raw === "object" ? raw : {});
  const action = normBinding(src.action) || normBinding(HK_DEFAULTS.action) || "KeyR";
  const hintsOnly = normBinding(src.hintsOnly);
  let cancel = normBinding(src.cancel) || "Escape";
  if (cancel === action) cancel = action === "Escape" ? "Backspace" : "Escape";
  const blocked = [action, hintsOnly, cancel].map(bindingChar).filter(Boolean);
  let alphabet = sanitizeAlphabet(src.hintKeys, blocked);
  if (!alphabet) alphabet = sanitizeAlphabet(HK_DEFAULTS.hintKeys, blocked);
  if (!alphabet) alphabet = sanitizeAlphabet("abcdefghijklmnopqrstuvwxyz0123456789", blocked);
  if (alphabet.length < 2) alphabet = sanitizeAlphabet("1234567890abcdefghijklmnopqrstuvwxyz", blocked);
  return {
    enabled: src.enabled !== false, action,
    hintsOnly: hintsOnly === action || hintsOnly === cancel ? "" : hintsOnly,
    cancel, hintKeys: alphabet, ignoreInInputs: src.ignoreInInputs !== false
  };
}

function keyLabel(value) {
  const b = parseBinding(value);
  if (!b) return "—";
  const mods = [];
  if (b.ctrl) mods.push("Ctrl");
  if (b.alt) mods.push("Alt");
  if (b.shift) mods.push("Shift");
  if (b.meta) mods.push("Meta");
  let name = b.code;
  const letter = /^Key([A-Z])$/.exec(b.code);
  const digit = /^Digit([0-9])$/.exec(b.code);
  const numpad = /^Numpad([0-9])$/.exec(b.code);
  if (letter) name = letter[1];
  else if (digit) name = digit[1];
  else if (numpad) name = "Num" + numpad[1];
  else if (b.code === "Escape") name = "Esc";
  mods.push(name);
  return mods.join("+");
}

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

function computeVideoBitrate(info) {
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
  return order.concat(["video/webm"]).find((t) => MediaRecorder.isTypeSupported(t)) || "";
}

function shortCodec(mime) {
  const v = String(mime || "");
  if (/vp9/i.test(v)) return "VP9";
  if (/vp8/i.test(v)) return "VP8";
  return "WebM";
}

function currentInfo() {
  if (tabState && tabState.info && tabState.info.known) return tabState.info;
  return { width: 1920, height: 1080, frameRate: 30, known: false };
}

function flashSaved(text) {
  const node = el("saved");
  node.textContent = text || "Сохранено";
  node.classList.add("show");
  if (savedTimer) clearTimeout(savedTimer);
  savedTimer = setTimeout(() => node.classList.remove("show"), 1400);
}

function showError(message) {
  el("error").textContent = message || "";
  el("error").hidden = !message;
}

function hkError(message) {
  el("hk-error").textContent = message || "";
  el("hk-error").hidden = !message;
}

async function saveSettings() {
  const payload = {};
  payload[STORAGE_KEY] = settings;
  await browser.storage.local.set(payload);
  flashSaved();
}

function renderFlow() {
  const key = keyLabel(hk.action);
  const alpha = hk.hintKeys.toUpperCase();
  const range = alpha.length > 1 ? alpha[0] + "…" + alpha[alpha.length - 1] : (alpha[0] || "A");
  const stage = tabState && tabState.recording ? 3 : (tabState && tabState.selected ? 2 : (tabState && tabState.waiting ? 1 : 0));
  const steps = [
    { key, cap: "метки", on: stage === 0, rec: false },
    { key: range, cap: "выбор", on: stage === 1, rec: false },
    { key, cap: "запись", on: stage === 2, rec: true },
    { key, cap: "стоп", on: stage === 3, rec: true }
  ];
  el("flow").innerHTML = steps.map((s, i) =>
    (i ? '<span class="flow-arrow">→</span>' : "") +
    '<div class="flow-step' + (s.rec ? " rec" : "") + (s.on ? " on" : "") + '">' +
    '<span class="flow-key">' + s.key + '</span><span class="flow-cap">' + s.cap + '</span></div>'
  ).join("");
  el("keys-line").textContent = key + " метки/запись · " + keyLabel(hk.cancel) + " отмена" + (hk.enabled ? "" : " · выключено");
}

function renderHotkeys() {
  el("hk-action").value = hk.action;
  el("hk-hints").value = hk.hintsOnly;
  el("hk-cancel").value = hk.cancel;
  el("hk-alphabet").value = hk.hintKeys;
  el("hk-enabled").checked = hk.enabled;
  el("hk-inputs").checked = hk.ignoreInInputs;
  renderFlow();
}

function renderReadout() {
  const info = currentInfo();
  const target = computeVideoBitrate(info);
  const mime = pickMimeType();
  const perMinute = (target + settings.audioKbps * 1000) / 8 * 60 / 1048576;
  const source = info.known ? "<b>" + info.width + "×" + info.height + "</b> @ " + Math.round(info.frameRate) + " fps" : "оценка для <b>1920×1080</b> @ 30 fps";
  el("readout").innerHTML =
    "<div>Источник: " + source + "</div>" +
    "<div>Целевой битрейт: <b class='" + (target >= 8000000 ? "hi" : "lo") + "'>" + (target / 1000000).toFixed(1) + " Мбит/с</b></div>" +
    "<div>Контейнер: <b>" + (mime ? shortCodec(mime) + " / Opus" : "не поддерживается") + "</b></div>" +
    "<div>Расход: ~<b>" + perMinute.toFixed(0) + " МБ/мин</b> · лимит " + settings.limitGb + " ГБ</div>" +
    (info.known && info.height < 600 ? "<div class='lo'>Источник ниже 600p — подними качество в самом плеере.</div>" : "");
}

function renderState() {
  const title = el("state-title");
  const sub = el("state-sub");
  const pick = el("pick");
  const key = keyLabel(hk.action);
  const locked = !!(tabState && (tabState.recording || tabState.finishing));
  ["preset", "video", "audio", "codec", "hint", "limit"].forEach((id) => { el(id).disabled = locked; });
  el("lock").hidden = !locked;
  if (tabState && tabState.recording) {
    title.textContent = tabState.paused ? "Идёт запись · пауза" : "Идёт запись";
    sub.textContent = key + " — остановить и сохранить";
    pick.textContent = "Показать метки";
  } else if (tabState && tabState.waiting) {
    title.textContent = "Жду Play";
    sub.textContent = "Запись начнётся автоматически · " + key + " — отмена";
    pick.textContent = "Показать метки";
  } else if (tabState && tabState.selected) {
    title.textContent = "Видео выбрано";
    sub.textContent = (tabState.info && tabState.info.known ? tabState.info.width + "×" + tabState.info.height + " · " : "") + key + " — начать запись";
    pick.textContent = "Сменить видео";
  } else {
    title.textContent = "Видео не выбрано";
    sub.textContent = "Нажми " + key + " или кнопку справа";
    pick.textContent = "Показать метки";
  }
  renderFlow();
}

function renderQuality() {
  const info = currentInfo();
  const target = computeVideoBitrate(info);
  const shown = settings.preset === "custom" ? settings.videoMbps * 1000000 : target;
  el("preset").value = settings.preset;
  el("video").value = String(clamp(shown / 1000000, 1, 50));
  el("video-out").textContent = (shown / 1000000).toFixed(1);
  el("audio").value = String(settings.audioKbps);
  el("codec").value = settings.codec;
  el("hint").value = settings.contentHint;
  el("limit").value = String(settings.limitGb);
  el("stats").checked = settings.showStats;
  el("autopause").checked = settings.autoPause;
  renderReadout();
}

function render() {
  renderQuality();
  renderHotkeys();
  renderState();
}

async function refreshTabState() {
  if (!activeTab) return;
  try {
    // Без frameId: спрашиваем все фреймы; ответит тот, где есть выбор/запись.
    const result = await browser.tabs.sendMessage(activeTab.id, { type: "VIMFOX_GET_STATE" });
    if (result && result.ok) {
      tabState = result;
      renderState();
      renderReadout();
    }
  } catch (_) {}
}

async function hkCommit(candidate, note) {
  if (!parseBinding(candidate.action)) {
    hkError("Не понял главную клавишу. Пример: KeyR или Alt+KeyR.");
    renderHotkeys();
    return;
  }
  const next = normalizeHotkeys(candidate);
  hkError("");
  hk = next;
  const payload = {};
  payload[HOTKEYS_KEY] = hk;
  await browser.storage.local.set(payload);
  renderHotkeys();
  renderState();
  flashSaved(note || "Клавиши сохранены");
}

function hkFromEvent(event) {
  if (!CODE_RE.test(event.code)) return "";
  const mods = [];
  if (event.ctrlKey) mods.push("Ctrl");
  if (event.altKey) mods.push("Alt");
  if (event.shiftKey) mods.push("Shift");
  if (event.metaKey) mods.push("Meta");
  mods.push(event.code);
  return mods.join("+");
}

function bindHotkeyField(id, field, optional) {
  const node = el(id);
  node.addEventListener("focus", () => node.classList.add("capturing"));
  node.addEventListener("blur", () => {
    node.classList.remove("capturing");
    const next = Object.assign({}, hk);
    next[field] = optional ? normBinding(node.value) : (normBinding(node.value) || hk[field]);
    hkCommit(next);
  });
  node.addEventListener("keydown", (event) => {
    if (event.key === "Tab") return;
    event.preventDefault();
    event.stopPropagation();
    if (optional && (event.code === "Backspace" || event.code === "Delete") && !event.ctrlKey && !event.altKey) {
      const next = Object.assign({}, hk);
      next[field] = "";
      hkCommit(next, "Клавиша отключена");
      node.blur();
      return;
    }
    if (event.code === "Escape" && !event.ctrlKey && !event.altKey && !event.shiftKey && !event.metaKey) {
      if (field === "cancel") {
        const next = Object.assign({}, hk);
        next.cancel = "Escape";
        hkCommit(next);
      }
      node.blur();
      return;
    }
    const combo = hkFromEvent(event);
    if (!combo) return;
    const next = Object.assign({}, hk);
    next[field] = combo;
    hkCommit(next);
  });
}

async function exportAll() {
  const payload = { version: browser.runtime.getManifest().version, quality: settings, hotkeys: hk };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  try {
    await browser.downloads.download({ url, filename: "vimfox-settings.json", saveAs: true, conflictAction: "uniquify" });
    flashSaved("Экспортировано");
  } catch (error) {
    showError("Не удалось выгрузить настройки: " + error.message);
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }
}

function bindEvents() {
  el("preset").addEventListener("change", async () => {
    settings.preset = el("preset").value;
    if (settings.preset === "custom") settings.videoMbps = Number(el("video").value) || 12;
    await saveSettings(); renderQuality();
  });
  el("video").addEventListener("input", async () => {
    settings.preset = "custom";
    settings.videoMbps = clamp(Number(el("video").value), 1, 50);
    await saveSettings(); renderQuality();
  });
  el("audio").addEventListener("change", async () => { settings.audioKbps = Number(el("audio").value); await saveSettings(); renderQuality(); });
  el("codec").addEventListener("change", async () => { settings.codec = el("codec").value; await saveSettings(); renderQuality(); });
  el("hint").addEventListener("change", async () => { settings.contentHint = el("hint").value; await saveSettings(); renderQuality(); });
  el("limit").addEventListener("change", async () => { settings.limitGb = Number(el("limit").value); await saveSettings(); renderQuality(); });
  el("stats").addEventListener("change", async () => { settings.showStats = el("stats").checked; await saveSettings(); });
  el("autopause").addEventListener("change", async () => { settings.autoPause = el("autopause").checked; await saveSettings(); });

  bindHotkeyField("hk-action", "action", false);
  bindHotkeyField("hk-hints", "hintsOnly", true);
  bindHotkeyField("hk-cancel", "cancel", false);
  el("hk-alphabet").addEventListener("change", () => {
    const next = Object.assign({}, hk);
    next.hintKeys = el("hk-alphabet").value;
    hkCommit(next);
  });
  el("hk-enabled").addEventListener("change", () => {
    const next = Object.assign({}, hk);
    next.enabled = el("hk-enabled").checked;
    hkCommit(next, next.enabled ? "Клавиши включены" : "Клавиши отключены");
  });
  el("hk-inputs").addEventListener("change", () => {
    const next = Object.assign({}, hk);
    next.ignoreInInputs = el("hk-inputs").checked;
    hkCommit(next);
  });
  el("hk-reset").addEventListener("click", () => hkCommit(normalizeHotkeys(HK_DEFAULTS), "Клавиши сброшены"));

  el("pick").addEventListener("click", async () => {
    if (!activeTab) return;
    showError("");
    try {
      await browser.tabs.sendMessage(activeTab.id, { type: "VIMFOX_TOGGLE_HINTS" });
      window.close();
    } catch (_) {
      showError("Не удалось связаться со страницей. Обнови вкладку и попробуй снова.");
    }
  });
  el("reset").addEventListener("click", async () => {
    settings = normalizeSettings(DEFAULT_SETTINGS);
    await saveSettings(); renderQuality(); flashSaved("Качество сброшено");
  });
  el("export").addEventListener("click", exportAll);
  el("done").addEventListener("click", () => window.close());
  el("close").addEventListener("click", () => window.close());
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !event.target.classList.contains("hk-input")) window.close();
  });
}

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

async function init() {
  const tabs = await browser.tabs.query({ active: true, currentWindow: true });
  activeTab = tabs && tabs[0];
  await migrateLegacyStorage();
  const stored = await browser.storage.local.get([STORAGE_KEY, HOTKEYS_KEY]);
  settings = normalizeSettings(stored && stored[STORAGE_KEY]);
  hk = normalizeHotkeys(stored && stored[HOTKEYS_KEY]);
  bindEvents();
  render();
  await refreshTabState();
  setInterval(refreshTabState, 1200);
}

init().catch((error) => showError("Ошибка инициализации: " + error.message));