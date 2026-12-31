/**
 * IndexedDB photo-upload queue for offline Daily Report intake.
 *
 * 2026-07-05 — Part of the v7 full-offline Daily Report layer (spec F.4).
 * Mirrors the structure of lib/drVoiceQueue.js.
 *
 * When a photo capture/upload happens offline (or navigator.onLine is false),
 * the guided flow calls queuePhoto(...) to stash the raw bytes locally and
 * shows the thumbnail with a "will upload" badge. On the next 'online' event
 * (or an explicit drainQueue call) the clips are re-uploaded through the
 * EXISTING photo endpoints and, if the caller supplied a task, tagged to that
 * activity — exactly the online path:
 *
 *     POST /photo-tray            (multipart: file, project_id, capture_source)
 *       -> returns { id: tray_id }
 *     then EITHER (activityRowId set):
 *       POST /photo-tags          (tray_photo_id, daily_report_id,
 *                                  daily_report_activity_id, photo_class,
 *                                  tag_caption) — one photos row that both
 *                                  shows on the DR and links the activity
 *     OR (no activity, or the tag was rejected):
 *       POST /photo-tray/attach-to-dr  (tray_ids, daily_report_id)
 *                                  — plain DR-level attach
 *
 * AI analysis is server-side and out of scope: it simply runs after the tray
 * upload lands, nothing offline needs to happen for it.
 *
 * Storage layout
 *   DB:    ice-dr-photos
 *   Store: pendingPhotos  (keyPath: "id")
 *   Row:   { id, blob, mimeType, dailyReportId, projectId,
 *            activityRowId, taskId, caption, photoClass, editReason,
 *            eventType, createdAt, retryCount, lastError, owner,
 *            held, heldCode, nextTryAt, trayId, alreadyUploaded,
 *            captureSource }
 *   `captureSource` — "mobile_camera" or "manual_upload" (desktop file
 *   picker), sent to the tray. Older rows may carry `addReason` instead of
 *   `editReason`; both are sent as add_reason.
 *   `nextTryAt` (12/11/2026 review) — after a failed try, the automatic
 *   drains (heartbeat, 30-second timer, tab shown again) leave the photo
 *   alone until then: 30 seconds, then 1, 2, 4, 8 and at most 10 minutes
 *   (retryDelayMs). Coming back online, a reason given, or a held photo
 *   released sends it straight away.
 *   `trayId` — the tray entry an earlier try already uploaded. Later tries
 *   only redo the tag, not the upload of the whole file.
 *   `editReason` (12/11/2026) — the reason typed for adding to a submitted or
 *   approved report. Sent as add_reason on the tag and attach calls; without
 *   it the server refuses the photo. A photo refused for a missing reason is
 *   HELD on the device (heldCode "needs_reason"), never dropped, until the
 *   person gives a reason (sendHeldPhotosWithReason).
 *   `eventType` — the "What was happening in the photos?" answer, sent as
 *   event_type on the tag call.
 *   `owner` ({ userId, tenantId } or null) — only that signed-in user's
 *   drain uploads the photo; rows without it upload for whoever is signed
 *   in (see "Queue ownership" in lib/drOfflineSync).
 */

// Offline-created DRs (2026-07-06): a photo queued against a provisional
// "offline-dr-*" id can only upload after the request queue's drain has
// created the real report and recorded the id mapping.
import {
  resolveOfflineId, isUnresolvedOfflineId, isPermanentRejection, announceRoleReadOnlyDrop,
  queueOwnerStamp, belongsToCurrentUser, rejectionAction, announceHeld, RELEASE_HELD_EVENT,
  isReasonRequiredRejection, announceRefusedDrop,
  NEEDS_REASON_HELD_CODE, PHOTOS_NEED_REASON_EVENT,
  getRequestsNeedingReason, releaseRequestsWithReason,
} from "./drOfflineSync";
import { tidyReason, splitReason } from "./photoBatch";

// A queued photo the server refused because the report is submitted or
// approved and no edit reason came with it (12/11/2026, QA M1). Kept on the
// device with this held code until the person gives a reason.
export const NEEDS_REASON_CODE = NEEDS_REASON_HELD_CODE;
// Fired after a drain holds photos for a reason: detail
// { dailyReportIds: [...], count, message }. lib/drPhotoQueue's own
// listener shows one plain message; report screens show a banner with a
// reason box (pages/DailyReports.jsx HeldPhotosBanner).
export const NEEDS_REASON_EVENT = PHOTOS_NEED_REASON_EVENT;
// The server's limit on add_reason (models.PhotoTagCreate).
const REASON_MAX_LEN = 500;

/** Plain message for photos kept on the device until a reason is given. */
export function needsReasonMessage(count) {
  const n = Math.max(1, Number(count) || 1);
  return `${n} photo${n === 1 ? " is" : "s are"} waiting: this report was submitted. `
    + "Open the report and give a reason to send "
    + (n === 1 ? "it." : "them.");
}

const DB_NAME = "ice-dr-photos";
const DB_VERSION = 1;
const STORE = "pendingPhotos";
const MAX_BLOB_BYTES = 25 * 1024 * 1024; // matches backend /photo-tray 25MB cap

// Queue/remove dispatch this event so the flow landing's "N items will
// sync" chip can live-update without polling.
function notifyQueueChanged() {
  try {
    window.dispatchEvent(new CustomEvent("ice-offline-queue-changed", {
      detail: { source: "photos" },
    }));
  } catch { /* non-window env */ }
}

// Field fix (2026-07-06, "Photo upload failed: Network Error" offline):
// iOS Safari's IndexedDB server is known to refuse the FIRST open right
// after a network flip / app switch / cold start. The old openDb had no
// retry and no cached connection, so that one flake rejected queuePhoto and
// the flow fell through to its hard-error toast. Now:
//   - the connection is CACHED (one open per session, like offlineCache)
//   - a failed open is retried once after a short beat
//   - a connection Safari closes out from under us drops the cache so the
//     next call reopens cleanly
function openDbOnce() {
  return new Promise((resolve, reject) => {
    let req;
    try {
      req = indexedDB.open(DB_NAME, DB_VERSION);
    } catch (e) {
      return reject(e);
    }
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        const s = db.createObjectStore(STORE, { keyPath: "id" });
        s.createIndex("by_dr", "dailyReportId", { unique: false });
        s.createIndex("by_created", "createdAt", { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

let _dbPromise = null;
function openDb() {
  if (_dbPromise) return _dbPromise;
  const p = openDbOnce().catch(
    () => new Promise((r) => setTimeout(r, 300)).then(() => openDbOnce()),
  );
  _dbPromise = p;
  p.then((db) => {
    try {
      // Identity-guarded resets: only clear the cache if it still holds
      // THIS promise — a stale handler must never wipe a newer healthy
      // connection (that caused reopen churn).
      db.onclose = () => { if (_dbPromise === p) _dbPromise = null; };
      db.onversionchange = () => {
        try { db.close(); } catch { /* already closing */ }
        if (_dbPromise === p) _dbPromise = null;
      };
    } catch { /* older engines */ }
  }).catch(() => { if (_dbPromise === p) _dbPromise = null; });
  return p;
}

// Drop the cached connection so the next call reopens fresh. Used by every
// operation's failure path — Safari can kill a connection WITHOUT firing
// onclose, and a read path that kept trusting the dead handle would make the
// queue silently invisible (chip shows 0, drains upload nothing).
function healDb() { _dbPromise = null; }

// LAST-RESORT memory queue: when IndexedDB is truly unusable (private tab,
// storage pressure), queued records live here for the session — they still
// upload on reconnect, they just don't survive a full page reload. A field
// photo is NEVER refused below the byte cap; past it we fail HONESTLY
// (uncapped RAM blobs would get the tab jetsam-killed on iOS, losing
// everything at once — strictly worse than refusing the Nth photo).
const _memPending = [];
const MEM_MAX_BYTES = 150 * 1024 * 1024;
let _memBytes = 0;

async function _idbPut(record) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, "readwrite");
    tx.objectStore(STORE).put(record);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error("tx aborted"));
  });
}

/**
 * Queue a photo for later upload.
 * @param {Object} p
 * @param {Blob}   p.blob            required image bytes
 * @param {string} p.mimeType        e.g. "image/jpeg"
 * @param {string} p.dailyReportId   the DR this photo belongs to
 * @param {string} [p.projectId]     required to re-upload to the tray
 * @param {string} [p.activityRowId] daily_report_activity_id to tag to (optional)
 * @param {string} [p.taskId]        alias accepted; activityRowId preferred
 * @param {string} [p.caption]       tag caption
 * @param {string} [p.photoClass]    defaults to "progress"
 * @param {string} [p.editReason]    12/11/2026: the reason given for adding to a
 *                                   submitted or approved report (sent as
 *                                   add_reason). Pass it whenever the report is
 *                                   locked; leave it out on a draft.
 * @param {string} [p.addReason]     the same reason under its other name (some
 *                                   screens pass addReason); either one is
 *                                   stored as editReason.
 * @param {string} [p.eventType]     12/11/2026: the "What was happening in the
 *                                   photos?" answer (sent as event_type).
 * @param {string} [p.captureSource] "mobile_camera" (default) or
 *                                   "manual_upload" (a file picked on desktop)
 * @returns the stored record (its `id` is a stable local handle for the thumb).
 */
export async function queuePhoto({
  blob,
  mimeType,
  dailyReportId,
  projectId = null,
  activityRowId = null,
  taskId = null,
  caption = null,
  photoClass = "progress",
  editReason = null,
  addReason = null,
  eventType = null,
  captureSource = "mobile_camera",
}) {
  if (!blob || !(blob instanceof Blob)) throw new Error("blob required");
  if (blob.size > MAX_BLOB_BYTES) {
    throw new Error(
      `photo too large (${blob.size} > ${MAX_BLOB_BYTES}); use a photo under 25MB`,
    );
  }
  const id = `photo_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const size = blob.size || 0;
  // iOS FIX (round 6, 2026-07-06): the real cause of "Photo upload failed"
  // offline. iOS Safari refuses to structured-clone certain camera File
  // objects into IndexedDB — HEIC especially (the iPhone default format,
  // which compressImage deliberately skips), and disk-backed Files after a
  // network flip. Storing raw BYTES (ArrayBuffer) clones reliably on every
  // engine; we rebuild a Blob at drain time (uploadOne). Legacy records that
  // still carry `.blob` keep working.
  let bytes = null;
  try {
    bytes = await blob.arrayBuffer();
  } catch {
    bytes = null; // fall back to storing the Blob (old behavior)
  }
  const record = {
    id,
    bytes,                       // ArrayBuffer — the reliable primary
    blob: bytes ? null : blob,   // only when arrayBuffer() failed
    _size: size,                 // memory-accounting (bytes has no .size)
    mimeType: mimeType || blob.type || "image/jpeg",
    dailyReportId: dailyReportId || null,
    projectId,
    activityRowId: activityRowId || null,
    taskId: taskId || null,
    caption: caption || null,
    photoClass: photoClass || "progress",
    // One field for the reason, whichever name the caller used.
    editReason: cleanReason(editReason) || cleanReason(addReason),
    eventType: (typeof eventType === "string" && eventType.trim()) ? eventType.trim() : null,
    captureSource: captureSource === "manual_upload" ? "manual_upload" : "mobile_camera",
    createdAt: new Date().toISOString(),
    retryCount: 0,
    lastError: null,
    owner: queueOwnerStamp(), // null when no user is known — never refuses
  };
  try {
    await _idbPut(record);
  } catch {
    // Heal a dead cached connection and retry once on a fresh handle
    // (Safari closes IndexedDB connections behind our back).
    healDb();
    try {
      await _idbPut(record);
    } catch {
      // IndexedDB unusable: memory fallback — never refuse a field photo
      // (bounded; past the cap fail with the real reason, not "Network Error").
      if (_memBytes + size > MEM_MAX_BYTES) {
        throw new Error(
          "offline storage is unavailable and session memory is full — reconnect to upload photos",
        );
      }
      record._memoryOnly = true;
      _memPending.push(record);
      _memBytes += size;
    }
  }
  notifyQueueChanged();
  return record;
}

function cleanReason(r) {
  if (typeof r !== "string") return null;
  const t = r.trim();
  return t ? t.slice(0, REASON_MAX_LEN) : null;
}

/** List pending photos, optionally filtered to one daily report.
 *  Exported both as listPending (drVoiceQueue parity) and as the
 *  explicit listPendingPhotos alias the DR flow imports. */
async function _idbList(dailyReportId) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, "readonly");
    const store = tx.objectStore(STORE);
    const req = dailyReportId
      ? store.index("by_dr").getAll(IDBKeyRange.only(dailyReportId))
      : store.getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
}

export async function listPending(dailyReportId = null) {
  let rows = [];
  try {
    rows = await _idbList(dailyReportId);
  } catch {
    // Heal-and-retry: a dead cached connection here would make the queue
    // silently INVISIBLE (chip 0, drain uploads nothing) until a write
    // happened to heal it.
    healDb();
    try { rows = await _idbList(dailyReportId); } catch { rows = []; }
  }
  const mem = dailyReportId
    ? _memPending.filter((r) => r.dailyReportId === dailyReportId)
    : [..._memPending];
  // Only the signed-in user's photos (plus unstamped ones): the drain and the
  // "will sync" counts never touch another person's queued photos.
  const owner = queueOwnerStamp();
  return [...rows, ...mem].filter((r) => belongsToCurrentUser(r, owner));
}

/** Remove a queued photo (after a successful upload, or a user discard). */
async function _idbDelete(id) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, "readwrite");
    tx.objectStore(STORE).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function removePhoto(id) {
  const i = _memPending.findIndex((r) => r.id === id);
  if (i >= 0) {
    _memBytes -= _memPending[i]._size || (_memPending[i].blob && _memPending[i].blob.size) || 0;
    if (_memBytes < 0) _memBytes = 0;
    _memPending.splice(i, 1);
  }
  try {
    await _idbDelete(id);
  } catch {
    // Heal + retry: a swallowed delete would re-upload this photo on every
    // later drain (server dedup is the only backstop).
    healDb();
    try { await _idbDelete(id); } catch { /* memory-only entry or IDB dead */ }
  }
  notifyQueueChanged();
}

/** How long the automatic drains wait before trying a photo again after
 *  its `retryCount`-th failure: 30 s, 1, 2, 4, 8, then 10 minutes. */
export function retryDelayMs(retryCount) {
  const n = Math.max(1, Number(retryCount) || 1);
  return Math.min(30000 * (2 ** Math.min(n - 1, 10)), 10 * 60 * 1000);
}

/** True when an automatic drain may try this photo now. */
export function isRetryDue(r, now = Date.now()) {
  if (!r || !r.nextTryAt) return true;
  const t = Date.parse(r.nextTryAt);
  return !Number.isFinite(t) || t <= now;
}

/** Mark a queued photo failed: bump retryCount, record the error and set
 *  when the automatic drains may try it again (opts.noBackoff: right away,
 *  for a sign-in refusal that clears on signing in).
 *  opts.held = true holds it (no automatic retries; see
 *  drOfflineSync.rejectionAction); opts.held = false releases it. */
export async function markFailed(id, errMsg, opts = {}) {
  return patchRecord(id, (r) => {
    if (opts.held === undefined) {
      r.retryCount = (r.retryCount || 0) + 1;
      r.lastError = String(errMsg || "").slice(0, 500);
      if (opts.noBackoff) delete r.nextTryAt;
      else r.nextTryAt = new Date(Date.now() + retryDelayMs(r.retryCount)).toISOString();
    } else if (opts.held) {
      r.held = true;
      r.lastError = String(errMsg || "").slice(0, 500);
      if (opts.code) r.heldCode = opts.code;
    } else {
      delete r.held;
      delete r.heldCode;
      delete r.nextTryAt;
    }
    if (opts.editReason) r.editReason = opts.editReason;
  });
}

/** Change one queued photo in place (IndexedDB or the memory fallback). */
async function patchRecord(id, apply) {
  const mem = _memPending.find((r) => r.id === id);
  if (mem) {
    apply(mem);
    return;
  }
  try {
    const db = await openDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, "readwrite");
      const store = tx.objectStore(STORE);
      const getReq = store.get(id);
      getReq.onsuccess = () => {
        const r = getReq.result;
        if (!r) return;
        apply(r);
        store.put(r);
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    healDb(); // bookkeeping only — but heal so the NEXT operation recovers
  }
}

/** One queued photo as it is now: the record, null when it has left the
 *  queue, or undefined when the device store can't be read. */
async function readRecord(id) {
  const mem = _memPending.find((r) => r.id === id);
  if (mem) return mem;
  try {
    const db = await openDb();
    return await new Promise((resolve, reject) => {
      const req = db.transaction(STORE, "readonly").objectStore(STORE).get(id);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
  } catch {
    healDb();
    return undefined;
  }
}

/**
 * Only one browser tab sends a given photo (12/15/2026): every open tab
 * works through the same queue when the connection returns, and each used
 * to upload every photo. `send` gets the photo as it is now, so a photo
 * another tab has finished is not sent again.
 *   wait = false: skip the photo while another tab is sending it.
 * Returns { done: true, value } or { done: false, gone } (gone: it left the
 * queue; otherwise another tab has it). Browsers without tab locks send
 * directly; the server then matches the copy.
 */
async function withPhotoLock(photo, send, { wait = false } = {}) {
  const run = async () => {
    const now = await readRecord(photo.id);
    if (now === null) return { done: false, gone: true };
    return { done: true, value: await send(now || photo) };
  };
  const locks = typeof navigator !== "undefined" ? navigator.locks : null;
  if (!locks || typeof locks.request !== "function") return run();
  const name = `ice-photo-upload-${photo.id}`;
  if (wait) return locks.request(name, run);
  return locks.request(name, { ifAvailable: true },
    (lock) => (lock ? run() : { done: false, gone: false }));
}

/** Explicit alias — the guided flow calls listPendingPhotos(drId). */
export const listPendingPhotos = listPending;

/** Count pending photos (for the "N items will sync" chip). */
export async function pendingCount(dailyReportId = null) {
  return (await listPending(dailyReportId)).length;
}

function extForMime(mime) {
  const m = (mime || "").toLowerCase();
  if (m.includes("png")) return "png";
  if (m.includes("webp")) return "webp";
  if (m.includes("heic")) return "heic";
  if (m.includes("heif")) return "heif";
  if (m.includes("gif")) return "gif";
  return "jpg";
}

/**
 * Re-upload one queued photo through the existing endpoints. Throws on any
 * failure so drainQueue can record it and keep the row for a later retry.
 * Returns { trayId, alreadyUploaded, photoId }: alreadyUploaded is the
 * server saying the same photo was uploaded before; photoId is the report
 * photo row the tag or attach landed on (when known).
 */
async function uploadOne(api, photo) {
  if (!photo.projectId) {
    // Without a project we can't reach the tray; treat as a permanent failure
    // so it doesn't wedge the queue forever.
    throw Object.assign(new Error("missing projectId"), { permanent: true });
  }
  // An earlier try already uploaded the file (only the tag failed): tag
  // that tray entry instead of sending the whole file again (12/11/2026
  // review: phone data). If that entry is gone ("not found"), upload again.
  if (photo.trayId) {
    try {
      return await landOnReport(api, photo, photo.trayId, !!photo.alreadyUploaded);
    } catch (e) {
      if (!(e?.response?.status === 404 && isPermanentRejection(e))) throw e;
      await patchRecord(photo.id, (r) => { delete r.trayId; delete r.alreadyUploaded; }).catch(() => {});
    }
  }
  const { trayId, alreadyUploaded } = await uploadToTray(api, photo);
  await patchRecord(photo.id, (r) => {
    r.trayId = trayId;
    if (alreadyUploaded) r.alreadyUploaded = true;
  }).catch(() => {});
  return landOnReport(api, photo, trayId, alreadyUploaded);
}

async function uploadToTray(api, photo) {
  // 1) Upload bytes to the tray. Rebuild a Blob from the stored ArrayBuffer
  //    (round 6); legacy records that still carry a Blob upload as-is.
  const fd = new FormData();
  const filename = `dr_${photo.id}.${extForMime(photo.mimeType)}`;
  const body = photo.bytes
    ? new Blob([photo.bytes], { type: photo.mimeType || "image/jpeg" })
    : photo.blob;
  fd.append("file", body, filename);
  fd.append("project_id", photo.projectId);
  fd.append("capture_source", photo.captureSource || "mobile_camera");
  const trayResp = await api.post("/photo-tray", fd, {
    headers: { "Content-Type": "multipart/form-data" },
    timeout: 120000,
  });
  const trayId = trayResp?.data?.id;
  if (!trayId) throw new Error("tray upload returned no id");
  // The server matched this file to a photo uploaded before.
  const alreadyUploaded = !!(trayResp?.data?.already_uploaded || trayResp?.data?.deduplicated);
  return { trayId, alreadyUploaded };
}

async function landOnReport(api, photo, trayId, alreadyUploaded = false) {
  let photoId = null;
  let alreadyTagged = false;
  // True when the tag (or attach) request was kept on this device by the
  // offline layer: the photo is uploaded but not on the report yet.
  let tagWaiting = false;
  // The reason for adding to a submitted or approved report. Older queued
  // photos stored it as addReason; newer ones as editReason.
  const reason = photo.editReason || photo.addReason || null;
  // 2) Land the photo on the daily report. ORDER MATTERS: when an activity
  //    was named we tag FIRST — the /photo-tags row carries daily_report_id,
  //    so it both shows on the DR and links the activity in ONE photos row.
  //    Calling attach-to-dr first and photo-tags second would create TWO
  //    rows for the same image (the Bug #30 "Tagged to (2)" duplicate),
  //    because the tag dedup only matches on the same event-ref field.
  let activityId = photo.activityRowId || null;
  // Provisional grid row (offline-created report): the server generated its
  // own row ids when the queued create synced — match the real row by the
  // STABLE schedule task id (photo.taskId). No match -> plain DR attach.
  if (activityId && activityId.startsWith("offline-row-")) {
    activityId = null;
    if (photo.taskId && photo.dailyReportId) {
      try {
        const g = await api.get(`/daily-reports/${photo.dailyReportId}/grid`,
          { headers: { "X-Drain-Replay": "1" } });
        const row = (Array.isArray(g.data) ? g.data : [])
          .find((r) => r && r.schedule_activity_id === photo.taskId);
        if (row) activityId = row.id;
      } catch { /* fall through to plain attach */ }
    }
  }
  let tagged = false;
  if (activityId && photo.dailyReportId) {
    const tagPayload = {
      tray_photo_id: trayId,
      daily_report_id: photo.dailyReportId,
      photo_class: photo.photoClass || "progress",
      tag_caption: photo.caption || null,
      // XOR: exactly one event ref set (same payload TagWizard sends).
      daily_report_activity_id: activityId,
      delay_id: null,
      rfi_id: null,
      qc_issue_id: null,
      safety_event_id: null,
      coordination_event_id: null,
      delivery_id: null,
      drawing_pin_id: null,
      created_via_ai_suggestion: false,
      ai_suggestion_id: null,
      ai_confidence_at_tag_time: null,
    };
    // 12/11/2026 (QA M1/M3/m9): the edit reason for a submitted report, and
    // the "What was happening?" answer, travel with the queued photo.
    if (reason) tagPayload.add_reason = reason;
    if (photo.eventType) tagPayload.event_type = photo.eventType;
    // Retry the TAG (not the whole upload) on a transient failure so a
    // momentary network blip or a server waking up doesn't silently DROP the
    // activity link and downgrade this to a plain DR attach. Only a genuine
    // 4xx reject — the activity was deleted while we were offline (404/409/
    // 422) — falls through to the plain attach so the photo still lands.
    for (let attempt = 0; attempt < 2 && !tagged; attempt++) {
      try {
        const tagResp = await api.post("/photo-tags", tagPayload);
        photoId = tagResp?.data?.id || null;
        alreadyTagged = !!tagResp?.data?.already_tagged;
        // The connection dropped after the upload: the offline layer kept
        // the tag request on this device and answered for it. The photo is
        // uploaded but not on the report yet; say so instead of "added".
        if (tagResp?.data?._offline) tagWaiting = true;
        tagged = true;
      } catch (e) {
        // A server that does not take event_type yet: send without it
        // rather than lose the photo (the answer is optional).
        if (tagPayload.event_type && isUnknownFieldRejection(e, "event_type")) {
          delete tagPayload.event_type;
          attempt -= 1;
          continue;
        }
        // Missing edit reason: never downgrade to a plain attach (that is
        // refused for the same reason). The drain holds the photo.
        if (isReasonRequiredRejection(e)) throw e;
        // Transient = anything but a genuine JSON rejection from the app
        // (finding 35): an HTML 404 from a sleeping backend must not
        // downgrade the photo to a plain attach and lose its activity link.
        const transient = !isPermanentRejection(e);
        if (transient && attempt === 0) {
          await new Promise((res) => setTimeout(res, 700));
          continue;
        }
        if (transient) {
          // Still failing on a transient error after the retry — keep the
          // whole photo queued (throw) rather than lose the activity tag by
          // downgrading to a plain attach. The next drain retries the tag.
          throw e;
        }
        // Deterministic reject (activity gone): fall through to plain attach.
        break;
      }
    }
  }
  if (!tagged && photo.dailyReportId) {
    // Plain DR-level attach (idempotent server-side: an existing photos row
    // for this tray+DR — tagged or not — makes this a no-op).
    const attachResp = await api.post("/photo-tray/attach-to-dr", {
      tray_ids: [trayId],
      daily_report_id: photo.dailyReportId,
      ...(reason ? { add_reason: reason } : {}),
    });
    if (attachResp?.data?._offline) tagWaiting = true;
  }
  return { trayId, alreadyUploaded, photoId, alreadyTagged, tagWaiting };
}

/**
 * Upload ONE photo that was just put in the queue, right now (12/08/2026
 * finding 36). The online screens queue every picked photo first, so a
 * refresh or the phone reloading the tab in the middle of the upload never
 * loses it: the queue still holds it and the next drain sends it. The entry
 * leaves the queue only after the photo is on the report.
 *
 * Shares the drain's lock, so the same photo is never sent twice at once.
 * Resolves to one of:
 *   { status: "uploaded", trayId, alreadyUploaded, photoId, alreadyTagged,
 *     tagWaiting }        - tagWaiting: the photo is uploaded but its link to
 *                           the report waits on this device for a connection
 *   { status: "synced" }   - a drain already sent it meanwhile
 *   { status: "queued" }   - offline or the server is busy: kept, sent later
 *   { status: "held" }     - kept and shown to the user (drOfflineSync);
 *                            needsReason + error when the server asked for
 *                            a (valid) reason for a submitted report
 * Rejects only when the server refused the photo for good (the entry is
 * removed, as the drain would); the caller shows that error.
 */
export async function uploadQueuedPhotoNow(api, id) {
  let rec = null;
  for (;;) {
    while (_drainInFlight) {
      try { await _drainInFlight; } catch { /* the drain records its own errors */ }
    }
    rec = (await listPending()).find((r) => r.id === id);
    if (!rec) return { status: "synced" };
    // A drain may have started while the list was read: wait for it, then
    // look again (it may have sent this photo). The lock below is taken
    // with no wait in between, so the two can never overlap.
    if (!_drainInFlight) break;
  }
  const run = (async () => {
    try {
      const sent = await withPhotoLock(rec, async (now) => {
        const r = await uploadOne(api, { ...now, dailyReportId: resolveOfflineId(now.dailyReportId) });
        await removePhoto(id);
        return r;
      }, { wait: true });
      if (!sent.done) return { status: "synced" };
      return { status: "uploaded", ...sent.value };
    } catch (e) {
      const msg = e?.response?.data?.detail || e?.message;
      // Submitted or approved report and no (valid) reason: keep the photo
      // on the device until a reason is given, the same as the drain does.
      if (!e?.permanent && isReasonRequiredRejection(e)) {
        await markFailed(id, typeof msg === "string" ? msg : "reason needed",
          { held: true, code: NEEDS_REASON_CODE }).catch(() => {});
        announceNeedsReason(new Map([[rec.dailyReportId || "", 1]]));
        // needsReason + error let a batch stop here with the server's own
        // message: every other photo would be refused the same way.
        return { status: "held", needsReason: true, error: e };
      }
      const action = e?.permanent ? "drop" : rejectionAction(e, rec);
      if (action === "hold") {
        await markFailed(id, msg, { held: true }).catch(() => {});
        announceHeld(e);
        return { status: "held" };
      }
      if (action === "drop") {
        announceRoleReadOnlyDrop(e);
        await removePhoto(id).catch(() => {});
        throw e;
      }
      // Kept for the drain. No wait on this first failure: the next drain
      // (timer, heartbeat, page load or reconnect) sends it; failures in the
      // drain itself start the growing wait (retryDelayMs).
      await markFailed(id, msg, { noBackoff: true }).catch(() => {});
      return { status: "queued" };
    }
  })();
  // Hold the drain lock while this upload runs (drainQueue callers get an
  // empty result and try again later; a forced drain runs right after it).
  const lock = run.then(() => ({ synced: 0, failed: 0, remaining: -1 }),
    () => ({ synced: 0, failed: 0, remaining: -1 }));
  _drainInFlight = lock;
  lock.finally(() => { if (_drainInFlight === lock) _drainInFlight = null; });
  return run;
}

// True when the server refused the request only because it does not know
// `field` (a strict payload model answering 422 "extra_forbidden").
function isUnknownFieldRejection(err, field) {
  const resp = err?.response;
  if (!resp || resp.status !== 422) return false;
  const d = resp.data;
  const errs = Array.isArray(d?.errors) ? d.errors : (Array.isArray(d?.detail) ? d.detail : []);
  return errs.some((x) => /extra/i.test(String(x?.type || ""))
    && Array.isArray(x?.loc) && x.loc.includes(field));
}

/**
 * Drain the photo queue. Caller passes their authenticated axios `api`.
 *
 * Failure policy — a queued site photo is a construction RECORD, so we only
 * ever drop a row the server has definitively rejected:
 *   - network error (no response): keep it AND stop draining (we're still
 *     offline; hammering the rest of the queue is pointless).
 *   - 401/403: keep it (auth comes back after re-login) and keep going.
 *   - a genuine JSON 4xx rejection from the app (validation / 404 / 413,
 *     see isPermanentRejection) or a structurally-broken row (missing
 *     projectId): permanent — drop so it can't wedge the queue.
 *   - 5xx, 408/425/429, or any non-JSON reply (e.g. the HTML 404 of a
 *     sleeping backend): keep it with an incremented retryCount ("server
 *     waking up" is a known transient in this deployment).
 *
 * MUTEX-GUARDED: the global 'online' listener and any page-level "sync now"
 * call share one in-flight drain, so a photo can never upload twice
 * concurrently (server-side SHA-256/pHash dedup is the second belt).
 *
 * Returns { synced, failed, remaining }.
 */
let _drainInFlight = null;
// opts.force: try every photo now, ignoring the wait after a failed try
// (coming back online, a reason given, held photos released). Without it
// (heartbeat, timer, page load) photos still waiting out nextTryAt are
// skipped. A forced call made while a drain runs goes again after it, so
// photos that drain skipped are not left for the next timer tick.
export function drainQueue(api, opts = {}) {
  const force = !!opts.force;
  if (_drainInFlight) {
    if (!force) return _drainInFlight;
    return _drainInFlight.catch(() => {}).then(() => drainQueue(api, { force: true }));
  }
  _drainInFlight = _drainAll(api, force).finally(() => { _drainInFlight = null; });
  return _drainInFlight;
}

async function _drainAll(api, force = false) {
  if (!navigator.onLine) return { synced: 0, failed: 0, remaining: -1 };
  const pending = await listPending();
  let synced = 0;
  let failed = 0;
  const needReason = new Map(); // dailyReportId -> count held this drain
  for (const photo of pending) {
    // Provisional DR id with no server mapping yet: leave it queued (its
    // create is still in the request queue) — a remap-ready event or the
    // next 'online' drain picks it up once the mapping exists.
    if (isUnresolvedOfflineId(photo.dailyReportId)) continue;
    // A different person signed in mid-drain: leave the rest for its owner.
    if (!belongsToCurrentUser(photo)) break;
    // Held (report started by someone else): no automatic retries.
    if (photo.held) continue;
    // Still waiting after a failed try (automatic drains only).
    if (!force && !isRetryDue(photo)) continue;
    try {
      const sent = await withPhotoLock(photo, async (now) => {
        if (now.held) return false; // another tab has just held it
        await uploadOne(api, { ...now, dailyReportId: resolveOfflineId(now.dailyReportId) });
        await removePhoto(photo.id);
        return true;
      });
      if (sent.done && sent.value) synced += 1;
    } catch (e) {
      // Day-1 fix (2026-10-25, finding 35): only a genuine JSON rejection
      // from the app drops the photo. 5xx, 401/403, 408/425/429 and non-JSON
      // replies (the HTML 404 of a sleeping backend) keep it for a retry.
      // 2026-11-16: see drOfflineSync.rejectionAction for "wait" and "hold".
      const msg = e?.response?.data?.detail || e?.message;
      // 12/11/2026 (QA M1): the report is submitted or approved and the
      // photo has no (valid) edit reason. Used to be dropped silently. Hold
      // it on the device and ask for a reason instead.
      if (!e?.permanent && isReasonRequiredRejection(e)) {
        failed += 1;
        await markFailed(photo.id, typeof msg === "string" ? msg : "reason needed",
          { held: true, code: NEEDS_REASON_CODE }).catch(() => {});
        const key = photo.dailyReportId || "";
        needReason.set(key, (needReason.get(key) || 0) + 1);
        continue;
      }
      const action = e?.permanent ? "drop" : rejectionAction(e, photo);
      if (action === "wait") break; // unowned photo, read-only role: keep as is
      failed += 1;
      if (action === "hold") {
        await markFailed(photo.id, msg, { held: true }).catch(() => {});
        announceHeld(e);
        continue;
      }
      // A sign-in refusal clears on signing in: no wait for that one.
      const st = e?.response?.status;
      await markFailed(photo.id, msg, { noBackoff: st === 401 || st === 403 }).catch(() => {});
      if (!e?.response && !e?.permanent) {
        // Network-only failure: still offline — keep everything, bail out.
        break;
      }
      if (action === "drop") {
        // Say why it was dropped: the read-only role, or the server's own
        // words for any other definitive refusal (never a silent loss).
        if (e?.response?.status === 403) announceRoleReadOnlyDrop(e);
        else announceRefusedDrop(e, { method: "POST", url: "/photo-tags" });
        await removePhoto(photo.id).catch(() => {});
      }
    }
  }
  const remaining = (await listPending()).filter((r) => !r.held).length;
  if (synced > 0 || needReason.size > 0) notifyQueueChanged();
  if (needReason.size > 0) announceNeedsReason(needReason);
  return { synced, failed, remaining };
}

function announceNeedsReason(byReport) {
  try {
    const dailyReportIds = [...byReport.keys()].filter(Boolean);
    const count = [...byReport.values()].reduce((a, b) => a + b, 0);
    window.dispatchEvent(new CustomEvent(NEEDS_REASON_EVENT, {
      detail: { dailyReportIds, count, message: needsReasonMessage(count) },
    }));
  } catch { /* non-window env */ }
}

/** The signed-in user's photos kept on this device until a reason is
 *  given, optionally for one report. */
export async function listPhotosNeedingReason(dailyReportId = null) {
  const photos = (await listPending(dailyReportId))
    .filter((r) => r.held && r.heldCode === NEEDS_REASON_CODE);
  // Photos whose file reached the server but whose tag request was kept in
  // the request queue (a network blip) and then refused for the reason.
  let requests = [];
  try {
    requests = getRequestsNeedingReason(dailyReportId).map((r) => ({
      id: r.id, held: true, heldCode: NEEDS_REASON_CODE, fromRequestQueue: true,
      dailyReportId: r.data?.daily_report_id || null,
    }));
  } catch { requests = []; }
  return [...photos, ...requests];
}

/**
 * Send the photos held for a missing reason, with the reason the person
 * just gave (at least 10 characters; the server checks it again). Puts the
 * reason on each held photo of that report, releases them and drains.
 * A photo refused again stays held. Returns the drain result, with
 * `released` = how many photos were put back in line.
 */
export async function sendHeldPhotosWithReason({ dailyReportId, editReason, api = null }) {
  const reason = cleanReason(editReason);
  if (!reason) throw new Error("Give a reason to send the photos.");
  const held = (await listPhotosNeedingReason(dailyReportId || null))
    .filter((r) => !r.fromRequestQueue);
  for (const r of held) {
    await markFailed(r.id, null, { held: false, editReason: reason });
  }
  const client = api || _wiredApi;
  // Tag requests kept in the request queue for the same report.
  let reqRes = { released: 0, sent: 0, left: 0 };
  try {
    reqRes = await releaseRequestsWithReason(dailyReportId || null, reason, client);
  } catch { /* the photo queue below still goes */ }
  notifyQueueChanged();
  const released = held.length + reqRes.released;
  if (!client) return { synced: 0, failed: 0, remaining: released, released };
  // Forced: a drain already running took its snapshot before the release,
  // so a forced call runs again right after it (12/11/2026 review).
  let res = held.length ? await drainQueue(client, { force: true }) : { synced: 0, failed: 0, remaining: 0 };
  let synced = res?.synced || 0;
  // Belt and braces: any released photo still waiting (not held again)
  // goes in one more pass while online.
  if (held.length && (typeof navigator === "undefined" || navigator.onLine !== false)) {
    const ids = new Set(held.map((r) => r.id));
    const still = (await listPending(dailyReportId || null))
      .filter((r) => ids.has(r.id) && !r.held && !r.nextTryAt);
    if (still.length) {
      res = await drainQueue(client, { force: true });
      synced += res?.synced || 0;
    }
  }
  return { ...(res || {}), synced: synced + reqRes.sent, released };
}

// Auto-drain on reconnect. Registered once at module load; the api instance is
// resolved lazily to avoid an import cycle (api.js -> nothing here, but keep it
// decoupled). The flow also calls drainQueue directly after recording online.
let _wired = false;
let _wiredApi = null;
export function wireAutoDrain(api) {
  if (_wired) return;
  _wired = true;
  _wiredApi = api;
  // 12/11/2026 (QA m4): a photo left waiting by a short network blip while
  // the browser stayed online is retried every 30 seconds (only when one
  // is waiting) and when the person comes back to the tab, not only on the
  // next page load or 'online' event.
  const drainIfWaiting = async () => {
    try {
      if (typeof navigator !== "undefined" && !navigator.onLine) return;
      const rows = await listPending();
      if (rows.some((r) => !r.held && isRetryDue(r) && !isUnresolvedOfflineId(r.dailyReportId))) {
        await drainQueue(api);
      }
    } catch { /* ignore */ }
  };
  try {
    const t = setInterval(drainIfWaiting, 30000);
    if (t && typeof t.unref === "function") t.unref();
  } catch { /* ignore */ }
  try {
    if (typeof document !== "undefined" && document.addEventListener) {
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible") drainIfWaiting();
      });
    }
  } catch { /* no document */ }
  // One plain message per burst when photos are held for a reason (phone
  // and desktop alike; the report screen also shows a banner to send them).
  let lastNeedsReasonToast = 0;
  window.addEventListener(NEEDS_REASON_EVENT, (ev) => {
    const now = Date.now();
    if (now - lastNeedsReasonToast < 10000) return;
    lastNeedsReasonToast = now;
    const message = ev?.detail?.message || needsReasonMessage(ev?.detail?.count);
    import("../components/ui/sonner").then(({ toast }) => {
      toast.error(message, { duration: 20000 });
    }).catch(() => {});
  });
  window.addEventListener("online", () => {
    drainQueue(api, { force: true }).catch(() => {});
  });
  // Re-drain when the request queue resolves offline-created DR ids: rows
  // skipped as "unresolved" above become uploadable the moment the map lands.
  // Chained twice: if a drain is already in flight (the mutex returns its
  // promise), the second pass runs AFTER it with the fresh remap — otherwise
  // the event would be swallowed by the stale in-flight drain.
  window.addEventListener("ice-offline-remap-ready", () => {
    drainQueue(api).then(() => drainQueue(api, { force: true })).catch(() => {});
  });
  // The user chose to retry held photos (drOfflineSync.releaseHeldSaves).
  window.addEventListener(RELEASE_HELD_EVENT, () => {
    listPending().then(async (rows) => {
      // Photos waiting for a reason stay held: sent again without one they
      // are refused again (the report screen's reason box sends them).
      for (const r of rows) {
        if (r.held && r.heldCode !== NEEDS_REASON_CODE) await markFailed(r.id, null, { held: false });
      }
    }).then(() => drainQueue(api, { force: true })).catch(() => {});
  });
}

// ---------------------------------------------------------------------------
// Honest batch message (12/11/2026, QA M2/m1/m4/m7). Shared by the phone
// and desktop "add photos" paths so both count the same way:
//   added       - photos that are now new on the report
//   duplicates  - files the server matched to a photo already on this
//                 report row, or to another photo in the same batch
//                 (POST /photo-tray "deduplicated", POST /photo-tags
//                 "already_tagged", or a tray id seen twice in the batch)
//   waiting     - kept on this device while ONLINE (a short network blip):
//                 retried automatically in a moment
//   savedOffline- kept on this device while OFFLINE: upload on reconnect
//   memoryOnly  - kept in this session only (device storage unavailable)
//   failed      - [{ name, reason }] refused or failed; every file is named
//                 (the first three, then "and N more")
// Returns { tone: "success" | "info" | "error", text }.
// ---------------------------------------------------------------------------
const _n = (k, one, many) => `${k} ${k === 1 ? one : many}`;

// 12/30/2026: the queue uploads each photo under its own internal name
// (dr_<queue id>.<ext>, see uploadToTray) and the server's refusal quotes
// the name it received, so the message read 'regtest.jpg ("dr_photo_17…jpg"
// is not a photo …)'. The person's own file name is always shown in front
// of the reason, so the reason drops whatever file name the server quoted
// at its start ('"x.jpg" is …' or 'This file is …' becomes 'it is …') and
// any internal upload name left inside it becomes 'this file'.
const _INTERNAL_UPLOAD_NAME = /["\u201c]?\bdr_[A-Za-z0-9_-]+\.[A-Za-z0-9]{2,5}\b["\u201d]?/g;
export function photoRefusalText(reason) {
  let s = String(reason == null ? "" : reason).trim();
  if (!s) return s;
  s = s.replace(/^(?:["\u201c][^"\u201d]{1,300}["\u201d]|this file)\s+(?=(?:is|was|has|could|can|looks|seems|appears)\b)/i, "it ");
  s = s.replace(_INTERNAL_UPLOAD_NAME, "this file");
  // 12/31/2026: "is not a photo. It could not be opened as an image." said
  // the same thing twice; the repeat is dropped (see tidyReason).
  return tidyReason(s);
}

export function describePhotoBatchResult({
  added = 0, duplicates = 0, waiting = 0, savedOffline = 0, memoryOnly = 0, failed = [],
} = {}) {
  const parts = [];
  if (added > 0) parts.push(`${_n(added, "photo", "photos")} added.`);
  if (duplicates > 0) {
    parts.push(`${duplicates} ${duplicates === 1 ? "was" : "were"} already on this report`
      + " or the same as another photo, so "
      + (duplicates === 1 ? "it was not added again." : "they were not added again."));
  }
  if (waiting > 0) {
    parts.push(`${_n(waiting, "photo is", "photos are")} waiting to send and will be sent automatically.`);
  }
  if (savedOffline > 0) {
    parts.push(`${_n(savedOffline, "photo", "photos")} saved on this device; `
      + `${savedOffline === 1 ? "it" : "they"} will upload when you reconnect.`);
  }
  if (memoryOnly > 0) {
    parts.push(`${_n(memoryOnly, "photo is", "photos are")} kept for this session only: `
      + "keep the app open until you reconnect.");
  }
  const f = Array.isArray(failed) ? failed : [];
  if (f.length > 0) {
    // 12/31/2026: only the first sentence of a reason goes in the
    // parentheses; any advice after it ("Pick a JPEG ... photo.") follows
    // the list once, so no parentheses hold two sentences.
    const advice = [];
    const shown = f.slice(0, 3).map((x) => {
      const name = String(x?.name || "a photo");
      const { head, rest } = splitReason(photoRefusalText(x?.reason));
      if (rest && !advice.includes(rest)) advice.push(rest);
      return head ? `${name} (${head})` : name;
    });
    const more = f.length > 3 ? `, and ${f.length - 3} more` : "";
    parts.push(`${_n(f.length, "photo", "photos")} could not be added: ${shown.join(", ")}${more}.`
      + (advice.length ? ` ${advice.join(" ")}` : ""));
  }
  if (!parts.length) return { tone: "info", text: "No photos were added." };
  const tone = (f.length > 0 || memoryOnly > 0) ? "error"
    : (added > 0 ? "success" : "info");
  return { tone, text: parts.join(" ") };
}
