"use strict";

const DB_NAME = "vimfox-recorder";
const DB_VERSION = 1;
const IDLE_MS = 180000;
const READY_TTL_MS = 86400000;
const ALARM = "vimfox-cleanup";
const MAX_CHUNK_BYTES = 67108864;
const MAX_CHUNK_INDEX = 1000000;
const DEFAULT_LIMIT_GB = 8;

const PENDING_KEY = "vfPendingDownloads";
// Отмена диалога сохранения удаляет запись; технический сбой оставляет её для восстановления.
const DELETE_ON_USER_CANCEL = true;

async function loadPending() {
  const stored = await browser.storage.session.get(PENDING_KEY);
  return stored[PENDING_KEY] || {};
}

async function rememberDownload(id, info) {
  const map = await loadPending();
  map[String(id)] = info;
  await browser.storage.session.set({ [PENDING_KEY]: map });
}

async function takeDownload(id) {
  const map = await loadPending();
  const info = map[String(id)];
  if (info) {
    delete map[String(id)];
    await browser.storage.session.set({ [PENDING_KEY]: map });
  }
  return info;
}

let dbPromise = null;

function openDB() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains("sessions")) db.createObjectStore("sessions", { keyPath: "sessionId" });
      if (!db.objectStoreNames.contains("chunks")) {
        const store = db.createObjectStore("chunks", { keyPath: ["sessionId", "index"] });
        store.createIndex("bySession", "sessionId", { unique: false });
      }
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => { db.close(); dbPromise = null; };
      db.onclose = () => { dbPromise = null; };
      resolve(db);
    };
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error("База данных заблокирована другим контекстом расширения."));
  });
}

function getDB() {
  if (!dbPromise) dbPromise = openDB();
  return dbPromise;
}

function asPromise(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function withTransaction(storeNames, mode, work) {
  const db = await getDB();
  const tx = db.transaction(storeNames, mode);
  const done = new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error("IndexedDB transaction error"));
    tx.onabort = () => reject(tx.error || new Error("IndexedDB transaction aborted"));
  });
  done.catch(() => {});
  let result;
  try {
    result = await work(tx);
  } catch (error) {
    try { tx.abort(); } catch (_) {}
    throw error;
  }
  await done;
  return result;
}

async function getSession(id) {
  return withTransaction(["sessions"], "readonly", (tx) => asPromise(tx.objectStore("sessions").get(id)));
}

async function putSession(session) {
  await withTransaction(["sessions"], "readwrite", (tx) => asPromise(tx.objectStore("sessions").put(session)));
}

async function getAllSessions() {
  return withTransaction(["sessions"], "readonly", (tx) => asPromise(tx.objectStore("sessions").getAll()));
}

async function deleteSessionData(id) {
  await withTransaction(["sessions", "chunks"], "readwrite", async (tx) => {
    const chunks = tx.objectStore("chunks");
    const keys = await asPromise(chunks.index("bySession").getAllKeys(IDBKeyRange.only(id)));
    for (const key of keys) await asPromise(chunks.delete(key));
    await asPromise(tx.objectStore("sessions").delete(id));
  });
}

browser.runtime.onMessage.addListener(async (message, sender) => {
  if (!message || typeof message.type !== "string") return;
  try {
    switch (message.type) {
      case "VIMFOX_START": return await startSession(message, sender);
      case "VIMFOX_CHUNK": return await acceptChunk(message);
      case "VIMFOX_FINISH": return await finishSession(message);
      case "VIMFOX_CANCEL": return await cancelSession(message);
      case "VIMFOX_PING": return await touchSession(message.sessionId);
      default: return;
    }
  } catch (error) {
    return { ok: false, error: String((error && error.message) || error) };
  }
});

function resolveLimitGb(value) {
  const gb = Number(value);
  if (!Number.isFinite(gb) || gb <= 0) return DEFAULT_LIMIT_GB;
  return Math.min(Math.max(gb, 1), 16);
}

async function startSession(message, sender) {
  if (typeof message.sessionId !== "string" || !message.sessionId) return { ok: false, error: "Invalid session id." };
  const limitGb = resolveLimitGb(message.limitGb);
  const now = Date.now();
  await putSession({
    sessionId: message.sessionId,
    mimeType: typeof message.mimeType === "string" ? message.mimeType : "video/webm",
    title: typeof message.title === "string" ? message.title : "video",
    tabId: sender.tab && sender.tab.id,
    frameId: typeof sender.frameId === "number" ? sender.frameId : 0,
    state: "recording",
    bytes: 0,
    chunkCount: 0,
    limitGb,
    maxBytes: limitGb * 1073741824,
    videoBps: Number(message.videoBps) || 0,
    createdAt: now,
    lastActivity: now
  });
  ensureCleanupAlarm();
  return { ok: true, limitGb };
}

async function acceptChunk(message) {
  if (typeof message.sessionId !== "string" || !message.sessionId) return { ok: false, error: "Invalid session id.", fatal: true };
  if (!Number.isInteger(message.index) || message.index < 0 || message.index >= MAX_CHUNK_INDEX) return { ok: false, error: "Invalid chunk index." };
  const blob = message.chunk instanceof Blob ? message.chunk : (message.chunk instanceof ArrayBuffer ? new Blob([message.chunk]) : null);
  if (!blob || blob.size === 0) return { ok: false, error: "Invalid chunk payload." };
  if (blob.size > MAX_CHUNK_BYTES) return { ok: false, error: "Chunk is too large.", fatal: true };

  return withTransaction(["sessions", "chunks"], "readwrite", async (tx) => {
    const sessions = tx.objectStore("sessions");
    const session = await asPromise(sessions.get(message.sessionId));
    if (!session || session.state !== "recording") return { ok: false, error: "Recording session not found.", fatal: true };
    const chunks = tx.objectStore("chunks");
    const key = [message.sessionId, message.index];
    if (await asPromise(chunks.getKey(key)) !== undefined) return { ok: true };
    const maxBytes = session.maxBytes || DEFAULT_LIMIT_GB * 1073741824;
    if (session.bytes + blob.size > maxBytes) {
      return { ok: false, error: "Достигнут лимит размера записи (" + (session.limitGb || DEFAULT_LIMIT_GB) + " ГБ).", fatal: true };
    }
    await asPromise(chunks.put({ sessionId: message.sessionId, index: message.index, blob }));
    session.bytes += blob.size;
    session.chunkCount += 1;
    session.lastActivity = Date.now();
    await asPromise(sessions.put(session));
    return { ok: true };
  });
}

async function finishSession(message) {
  if (typeof message.sessionId !== "string" || !message.sessionId) return { ok: false, error: "Invalid session id." };
  const session = await getSession(message.sessionId);
  if (!session) return { ok: false, error: "Recording session not found." };
  if (session.state !== "recording" && session.state !== "ready") return { ok: false, error: "Recording session is not finishable." };
  if (session.chunkCount === 0) {
    await deleteSessionData(session.sessionId);
    return { ok: false, error: "No video data was captured." };
  }
  session.state = "ready";
  session.recovered = false;
  session.lastActivity = Date.now();
  await putSession(session);
  return offerDownload(session);
}

async function offerDownload(session) {
  const records = await withTransaction(["chunks"], "readonly", (tx) =>
    asPromise(tx.objectStore("chunks").index("bySession").getAll(IDBKeyRange.only(session.sessionId))));
  records.sort((a, b) => a.index - b.index);
  const parts = [];
  let missing = 0;
  let expected = 0;
  for (const record of records) {
    while (expected < record.index) { missing++; expected++; }
    parts.push(record.blob);
    expected = record.index + 1;
  }
  if (!parts.length) return { ok: false, error: "No video data was captured." };

  const blob = new Blob(parts, { type: session.mimeType });
  const objectUrl = URL.createObjectURL(blob);
  const filename = sanitizeFilename(session.title) + "-" + timestamp() + ".webm";
  session.state = "saving";
  session.lastActivity = Date.now();
  await putSession(session);

  try {
    const downloadId = await browser.downloads.download({ url: objectUrl, filename, saveAs: true, conflictAction: "uniquify" });
    await rememberDownload(downloadId, { url: objectUrl, sessionId: session.sessionId, tabId: session.tabId, frameId: session.frameId });
    const notes = [];
    if (missing) notes.push("Потеряно фрагментов: " + missing + ".");
    notes.push("Размер: " + Math.round(blob.size / 1048576) + " МБ.");
    return { ok: true, downloadId, warning: notes.join(" ") };
  } catch (error) {
    URL.revokeObjectURL(objectUrl);
    session.state = "ready";
    session.recovered = false;
    session.lastActivity = Date.now();
    await putSession(session);
    return { ok: false, error: String((error && error.message) || error) };
  }
}

async function cancelSession(message) {
  await deleteSessionData(message.sessionId);
  maybeClearCleanupAlarm();
  return { ok: true };
}

// Вкладка закрыта/перезагружена или пинги пропали, а запись шла.
// Данные уже в IndexedDB — спасаем их, а не выбрасываем.
async function rescueSession(session) {
  if (!session.chunkCount) {
    await deleteSessionData(session.sessionId);
    return { ok: false, error: "No video data was captured." };
  }
  session.state = "ready";
  session.lastActivity = Date.now();
  await putSession(session);
  return offerDownload(session);
}

async function touchSession(id) {
  if (typeof id !== "string" || !id) return { ok: true };
  const session = await getSession(id);
  if (session) {
    session.lastActivity = Date.now();
    await putSession(session);
  }
  return { ok: true };
}

browser.downloads.onChanged.addListener((delta) => {
  const state = delta.state && delta.state.current;
  if (state !== "complete" && state !== "interrupted") return;
  (async () => {
    const info = await takeDownload(delta.id);
    if (!info) return;
    try { URL.revokeObjectURL(info.url); } catch (_) {}

    const error = delta.error && delta.error.current;
    // USER_SHUTDOWN is not an explicit user cancellation: keep the recording for startup recovery.
    const userCanceled = error === "USER_CANCELED";
    const dropped = state === "complete" || (userCanceled && DELETE_ON_USER_CANCEL);

    if (dropped) {
      await deleteSessionData(info.sessionId);
    } else {
      const session = await getSession(info.sessionId);
      if (session) {
        session.state = "ready";
        session.recovered = false;
        session.lastActivity = Date.now();
        await putSession(session);
      }
    }
    await maybeClearCleanupAlarm();
    notifyTab(info.tabId, info.frameId, {
      type: "VIMFOX_DOWNLOAD_DONE",
      sessionId: info.sessionId,
      ok: state === "complete",
      canceled: userCanceled && DELETE_ON_USER_CANCEL,
      recoverable: !dropped,
      error
    });
  })().catch(() => {});
});

function notifyTab(tabId, frameId, message) {
  if (typeof tabId !== "number") return;
  const options = typeof frameId === "number" ? { frameId } : undefined;
  browser.tabs.sendMessage(tabId, message, options).catch(() => {});
}

browser.tabs.onRemoved.addListener((tabId) => {
  (async () => {
    const all = await getAllSessions();
    for (const session of all) {
      if (session.tabId === tabId && session.state === "recording") await rescueSession(session);
    }
    maybeClearCleanupAlarm();
  })().catch(() => {});
});

browser.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== ALARM) return;
  (async () => {
    await cleanupSessions();
    maybeClearCleanupAlarm();
  })().catch(() => {});
});

async function cleanupSessions() {
  const now = Date.now();
  const all = await getAllSessions();
  for (const session of all) {
    const idle = now - session.lastActivity;
    if (session.state === "recording" && idle > IDLE_MS) await rescueSession(session);
    else if ((session.state === "ready" || session.state === "saving") && now - session.createdAt > READY_TTL_MS) await deleteSessionData(session.sessionId);
  }
}

const LEGACY_DB_NAME = "minivideo-recorder";
const MIGRATED_FLAG = "vfDbMigrated";

function openLegacyDB() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(LEGACY_DB_NAME, DB_VERSION);
    let created = false;
    request.onupgradeneeded = (event) => {
      created = event.oldVersion === 0;
      const db = request.result;
      if (!db.objectStoreNames.contains("sessions")) db.createObjectStore("sessions", { keyPath: "sessionId" });
      if (!db.objectStoreNames.contains("chunks")) {
        const store = db.createObjectStore("chunks", { keyPath: ["sessionId", "index"] });
        store.createIndex("bySession", "sessionId", { unique: false });
      }
    };
    request.onsuccess = () => resolve({ db: request.result, created });
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error("Legacy database is blocked."));
  });
}

function legacyGetAll(db, storeName, query) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction([storeName], "readonly");
    const store = tx.objectStore(storeName);
    const request = query ? store.index("bySession").getAll(query) : store.getAll();
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

// Одноразовый перенос записей из базы MiniVideo Recorder в базу Vimfox Recorder.
async function migrateLegacyDB() {
  try {
    const stored = await browser.storage.local.get(MIGRATED_FLAG);
    if (stored[MIGRATED_FLAG]) return;
    const { db, created } = await openLegacyDB();
    if (created) { // старой базы не было — удаляем пустышку и запоминаем это
      db.close();
      indexedDB.deleteDatabase(LEGACY_DB_NAME);
      await browser.storage.local.set({ [MIGRATED_FLAG]: true });
      return;
    }
    const sessions = await legacyGetAll(db, "sessions");
    for (const session of sessions) {
      const chunks = await legacyGetAll(db, "chunks", IDBKeyRange.only(session.sessionId));
      await withTransaction(["sessions", "chunks"], "readwrite", async (tx) => {
        await asPromise(tx.objectStore("sessions").put(session));
        for (const chunk of chunks) await asPromise(tx.objectStore("chunks").put(chunk));
      });
    }
    db.close();
    indexedDB.deleteDatabase(LEGACY_DB_NAME);
    await browser.storage.local.set({ [MIGRATED_FLAG]: true });
  } catch (_) {}
}


function ensureCleanupAlarm() {
  browser.alarms.create(ALARM, { periodInMinutes: 1 });
}

// Alarm нужен не только активным записям: TTL для ready/saving иначе не отрабатывает.
async function maybeClearCleanupAlarm() {
  try {
    const all = await getAllSessions();
    if (!all.length) await browser.alarms.clear(ALARM);
    else ensureCleanupAlarm();
  } catch (_) {}
}

function timestamp() {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

function sanitizeFilename(value) {
  let name = String(value == null ? "" : value)
    .replace(/[\u0000-\u001F\u007F]/g, "")
    .replace(/[\\/:*?"<>|]/g, "_")
    .replace(/\s+/g, " ")
    .replace(/^[. ]+|[. ]+$/g, "");
  name = Array.from(name).slice(0, 100).join("").replace(/[. ]+$/g, "");
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(name)) name = "_" + name;
  return name || "video";
}

browser.alarms.clear("minivideo-cleanup").catch(() => {});

// Event page просыпается по любому сообщению. Диалоги восстановления показываем
// только при старте браузера/установке и один раз на каждую попытку восстановления.
async function runRecovery() {
  await cleanupSessions();
  // storage.session intentionally survives event-page suspension, but is cleared
  // when the browser exits. A saving session without a pending download is recoverable.
  const pending = await loadPending();
  const pendingSessionIds = new Set(
    Object.values(pending).map((item) => item && item.sessionId).filter(Boolean)
  );
  const all = await getAllSessions();
  for (const session of all) {
    if (session.state !== "ready" && session.state !== "saving") continue;
    if (session.state === "saving" && !pendingSessionIds.has(session.sessionId)) session.recovered = false;
    if (session.recovered) continue;
    session.recovered = true;
    session.lastActivity = Date.now();
    await putSession(session);
    await offerDownload(session);
  }
  await maybeClearCleanupAlarm();
}

const ready = migrateLegacyDB().catch(() => {});
browser.runtime.onStartup.addListener(() => { ready.then(runRecovery).catch(() => {}); });
browser.runtime.onInstalled.addListener(() => { ready.then(runRecovery).catch(() => {}); });
ready.then(() => maybeClearCleanupAlarm()).catch(() => {});
