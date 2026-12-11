/**
 * Offline request queue for Daily Report mutations.
 *
 * 2026-05-25 — Phase A of the multi-modal DR voice intake feature.
 *
 * When the browser loses connectivity, any PATCH/POST/DELETE that the
 * DR detail page issues to /daily-reports/*, /daily-presence/*, or the
 * inline-event create endpoints fails with a TypeError ("Network
 * Error" / no axios response). Rather than nuke the user's hard-won
 * 30-minute walk-the-site form, we capture the request in localStorage
 * and replay it the moment we hear an `online` event.
 *
 * Constraints
 *  - Only methods that don't depend on returning an id are safe to
 *    queue (PATCH on existing records, POST that we're happy to fire-
 *    and-forget such as adding rows to an already-existing grid). For
 *    new record creates that the UI needs the id of (e.g. presence
 *    row that the form references), we still toast an error; the
 *    super can re-create the row when connectivity returns.
 *  - We do NOT queue GETs — read traffic is allowed to fail loudly.
 *
 * Queue format (localStorage key "ice-dr-offline-queue"):
 *   [
 *     {
 *       id: "req_<ts>_<rand>",
 *       method: "PATCH",
 *       url: "/daily-reports/<id>",
 *       data: {...},
 *       createdAt: ISO,
 *       retryCount: 0,
 *       lastError: null,
 *       owner: { userId, tenantId } | null,
 *       idemKey: "<key>"   // POST only: sent as Idempotency-Key on every
 *                          // replay, so a save the server already stored
 *                          // is answered from the first copy, not made twice
 *     },
 *     ...
 *   ]
 */
import { getQueueOwner } from "./auth";

// Duplicate-save guard (regression 12/08/2026, #12/#85). The server
// (backend/services/idempotency.py) answers a repeated POST that carries the
// same Idempotency-Key with the first answer instead of making a second
// record. A save that is queued keeps the key it was first sent with; a
// queued POST with no key uses its own queue id, the same on every replay.
// The server never refuses a save over a key: an unknown key runs as usual.
export const IDEMPOTENCY_HEADER = "Idempotency-Key";

export function newIdempotencyKey() {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
  } catch { /* fall through */ }
  return `k_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}${Math.random().toString(36).slice(2, 12)}`;
}

// Read a header from an axios config (plain object or AxiosHeaders).
export function headerOf(cfg, name) {
  const h = cfg?.headers;
  if (!h) return null;
  try {
    if (typeof h.get === "function") {
      const v = h.get(name);
      if (v) return String(v);
    }
  } catch { /* fall through */ }
  const lower = name.toLowerCase();
  for (const k of Object.keys(h)) {
    if (k.toLowerCase() === lower && h[k]) return String(h[k]);
  }
  return null;
}

// Headers for replaying one queued entry.
export function replayHeaders(entry) {
  const headers = { "X-Drain-Replay": "1" };
  if ((entry?.method || "").toUpperCase() === "POST") {
    headers[IDEMPOTENCY_HEADER] = entry.idemKey || entry.id;
  }
  return headers;
}

const QUEUE_KEY = "ice-dr-offline-queue";
const MAX_QUEUE_SIZE = 200;

// URL-pattern allow-list. Only requests whose URL starts with one of
// these prefixes are queued; everything else surfaces the error
// normally.
const QUEUEABLE_PREFIXES = [
  "/daily-reports/",       // PATCH report body, POST grid rows, presence &
                           // daily-presence aliases, unplanned-activity, etc.
  "/daily-presence/",      // PATCH/DELETE an existing presence row (id in URL)
  "/daily-presence",       // POST top-level create alias (daily_report_id in body,
                           // no trailing slash) — must precede id-less create match
  "/daily-report-activities/", // v7 guided flow: PATCH EOD% / DELETE a grid row
  // Event endpoints — BARE, no trailing slash (2026-07-06 field fix): the
  // create POSTs go to "/delays", "/rfis", ... and `url.includes("/delays/")`
  // does NOT match them, so every offline issue log died with "Network
  // Error" while only id-suffixed edits were queueable. Bare prefixes match
  // both the create POST and /xxx/{id} mutations.
  "/delays",
  "/safety-events",
  "/qc-issues",
  "/rfis",
  "/deliveries",
  "/coordination-events",
  "/photo-tags",           // v7 guided flow: POST tag/pin a photo to an activity,
                           // DELETE /photo-tags/{id}. (Offline photo CAPTURE is
                           // owned end-to-end by lib/drPhotoQueue; this only
                           // catches tag mutations on already-uploaded photos.)
  "/photo-tray/attach-to-dr", // attach an already-uploaded tray photo to the DR
  // NOT queued: /photo-tray/review — that's the AI analysis run, which the
  // offline spec explicitly scopes out ("everything except AI analysis").
  // Queueing it would silently spend AI budget on reconnect; it fails
  // loudly instead and the super can re-run it online.
  // NOT queued: multipart uploads (/photo-tray, /voice/annotate,
  // /daily-reports/{id}/voice/transcribe-and-extract) — FormData can't
  // round-trip through localStorage JSON; lib/drPhotoQueue.js and
  // lib/drVoiceQueue.js own those end-to-end in IndexedDB.
];

function readQueue() {
  try {
    const raw = localStorage.getItem(QUEUE_KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

function writeQueue(arr) {
  // Cap the queue, but NEVER evict a DR create (offlineCreate): it is by
  // construction the OLDEST entry for a provisional report, and slicing it
  // away would orphan every queued child that references its temp id.
  // Creates stay at the front, preserving the create-before-children order.
  let out = arr;
  if (arr.length > MAX_QUEUE_SIZE) {
    const creates = arr.filter((r) => r.offlineCreate);
    const rest = arr.filter((r) => !r.offlineCreate);
    out = [...creates, ...rest.slice(-(MAX_QUEUE_SIZE - creates.length))];
  }
  try { localStorage.setItem(QUEUE_KEY, JSON.stringify(out)); }
  catch { /* quota or private-mode; nothing we can do */ }
  // v7 (2026-07-05): let the flow landing's "N items will sync" chip
  // live-update instead of polling. Same event name as the photo/voice
  // queues (lib/drPhotoQueue.js, lib/drVoiceQueue.js).
  try {
    window.dispatchEvent(new CustomEvent("ice-offline-queue-changed", {
      detail: { source: "requests" },
    }));
  } catch { /* non-window env */ }
}

// Day-1 fix (2026-10-25, findings 10/11): report STATE CHANGES are never
// queued. A queued submit used to come back as a fake success, so the super
// was told "submitted and locked" while the server still had a draft. With
// this deny-list the request fails as a normal network error and the page
// tells the super the report is NOT submitted yet. Checked on the URL
// suffix because the allow-list matches "/daily-reports/" anywhere.
const STATE_TRANSITION_RE =
  /\/daily-reports\/[^/?#]+\/(submit|approve|reopen|unlock|reject)\/?(?:[?#]|$)/;

/**
 * The url with axios-style `params` folded into its query string, so a
 * queued request replays exactly what was asked for. Plain values only
 * (string / number / boolean); null and undefined are left out, arrays
 * repeat the key. Never throws.
 */
export function urlWithParams(url, params) {
  if (!url || !params || typeof params !== "object") return url;
  const parts = [];
  const add = (k, v) => {
    if (v === null || v === undefined) return;
    if (typeof v === "object") return; // nested objects are not sent by the app
    parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
  };
  try {
    for (const [k, v] of Object.entries(params)) {
      if (Array.isArray(v)) v.forEach((x) => add(k, x));
      else add(k, v);
    }
  } catch { return url; }
  if (!parts.length) return url;
  const hashAt = url.indexOf("#");
  const base = hashAt >= 0 ? url.slice(0, hashAt) : url;
  const hash = hashAt >= 0 ? url.slice(hashAt) : "";
  return `${base}${base.includes("?") ? "&" : "?"}${parts.join("&")}${hash}`;
}

export function isQueueable(method, url) {
  const m = (method || "").toUpperCase();
  if (!["PATCH", "POST", "DELETE", "PUT"].includes(m)) return false;
  if (!url) return false;
  if (STATE_TRANSITION_RE.test(url)) return false;
  return QUEUEABLE_PREFIXES.some((p) => url.includes(p));
}

/**
 * Day-1 fix (2026-10-25, finding 35): true ONLY for a genuine rejection from
 * the app itself — a 4xx whose body is the app's JSON `{detail: ...}`.
 * Everything else is TRANSIENT and must be kept for a later retry:
 *  - no response (offline), any 5xx (Cloudflare 520 pages included)
 *  - 401/403 (auth comes back after re-login), except a 403 with code
 *    "role_read_only": that role can never make the change, so it drops
 *  - 408/425/429 (timeout / too early / rate limited)
 *  - any non-JSON response, e.g. the HTML 404 a sleeping or restarting
 *    backend answers with — that is NOT the app saying "no".
 * Every app error carries `detail` (FastAPI HTTPException + the 422
 * handler in server.py), so a 4xx without one did not come from the app.
 */
export function isPermanentRejection(err) {
  const resp = err?.response;
  if (!resp) return false;
  const status = resp.status;
  if (!(status >= 400 && status < 500)) return false;
  // The one 403 that never clears: the signed-in role may read daily reports
  // but not change them (code "role_read_only"). Signing in again does not
  // help, so the save is dropped instead of retried every minute forever.
  if (isRoleReadOnlyRejection(err)) return true;
  if ([401, 403, 408, 425, 429].includes(status)) return false;
  let ct = "";
  try {
    const h = resp.headers || {};
    ct = String((typeof h.get === "function" ? h.get("content-type") : null)
      || h["content-type"] || h["Content-Type"] || "");
  } catch { ct = ""; }
  if (ct && !/json/i.test(ct)) return false;
  const d = resp.data;
  if (!d || typeof d !== "object" || d.detail == null) return false;
  // AI not available right now (no AI key on the server, code
  // "ai_unavailable", 2026-11-16): not a rejection of this save. Keep it
  // (e.g. a queued voice clip) and retry once AI is back.
  if (d.code === AI_UNAVAILABLE_CODE) return false;
  // The report was started by someone else, or is no longer a draft
  // (codes "not_report_author" / "report_not_draft"): the save is HELD on
  // the phone and shown to the user, never dropped (see rejectionAction).
  if (HELD_CODES.includes(d.code)) return false;
  // The framework's own route-miss replies ({"detail": "Not Found"} /
  // "Method Not Allowed") mean the server we reached does not have the
  // route right now — a half-started or mid-deploy backend — not that the
  // app rejected this record. No app handler raises these exact texts on a
  // queueable route, so keep the save and retry.
  if ((status === 404 && d.detail === "Not Found")
      || (status === 405 && d.detail === "Method Not Allowed")) return false;
  return true;
}

// Role refusal (2026-11-16). The server answers a read-only role (viewer,
// submittal technician, scheduling engineer) with
//   403 {"detail": "Your role can view daily reports but not change them.",
//        "code": "role_read_only"}
// Unlike a sign-in 403, this one is permanent for that person.
export const ROLE_READ_ONLY_CODE = "role_read_only";
// Server code for "AI isn't available right now" (services/ai_unavailable.py).
export const AI_UNAVAILABLE_CODE = "ai_unavailable";
export const ROLE_READ_ONLY_DROP_EVENT = "ice-offline-role-read-only";
// Report ownership (2026-11-16, services/edit_permissions.py): only the
// person who started a draft, an admin or a project manager may change it.
export const NOT_REPORT_AUTHOR_CODE = "not_report_author";
// The report was submitted before a queued voice memo reached it
// (routers/dr_voice_router.py).
export const REPORT_NOT_DRAFT_CODE = "report_not_draft";
const HELD_CODES = [NOT_REPORT_AUTHOR_CODE, REPORT_NOT_DRAFT_CODE];
export const HELD_EVENT = "ice-offline-held";
export const RELEASE_HELD_EVENT = "ice-offline-release-held";

// Missing edit reason (12/11/2026). A save added to a submitted or approved
// report needs a reason of at least 10 characters; the server refuses one
// without it with
//   422 {"detail": "Give a reason of at least 10 characters for adding to a
//        submitted report."}
// (or a validation error on the add_reason field). Retrying the same save
// never helps, but it is not lost either: the photo queue holds it on the
// device until the person opens the report and gives a reason
// (lib/drPhotoQueue sendHeldPhotosWithReason).
export const REASON_REQUIRED_CODES = ["edit_reason_required", "reason_required"];
const REASON_REQUIRED_RE = /^give a reason of at least \d+ characters/i;
const REASON_FIELDS = ["add_reason", "edit_reason", "reason"];

export function isReasonRequiredRejection(err) {
  const resp = err?.response;
  if (!resp || resp.status !== 422) return false;
  const d = resp.data;
  if (!d || typeof d !== "object") return false;
  if (REASON_REQUIRED_CODES.includes(d.code)) return true;
  if (typeof d.detail === "string" && REASON_REQUIRED_RE.test(d.detail.trim())) return true;
  const errs = Array.isArray(d.errors) ? d.errors : (Array.isArray(d.detail) ? d.detail : []);
  return errs.some((x) => Array.isArray(x?.loc) && x.loc.some((l) => REASON_FIELDS.includes(l)));
}

// A queued photo request (POST /photo-tags or /photo-tray/attach-to-dr)
// refused for a missing reason is held in this queue with this code, the
// same code the photo queue uses (lib/drPhotoQueue NEEDS_REASON_CODE), and
// the page is told with the photo queue's event, so the report screen's
// "give a reason" banner sends both kinds (12/11/2026 review: the file had
// reached the server but its tag request was dropped).
export const NEEDS_REASON_HELD_CODE = "needs_reason";
export const PHOTOS_NEED_REASON_EVENT = "ice-offline-photos-need-reason";
const PHOTO_LANDING_RE = /\/photo-(tags|tray\/attach-to-dr)\/?(\?|$)/;

/** True for a queued request that puts a photo on a daily report. */
export function isPhotoLandingRequest(req) {
  return String(req?.method || "").toUpperCase() === "POST"
    && PHOTO_LANDING_RE.test(String(req?.url || ""));
}

function heldCodeOf(r) {
  return r?.held && typeof r.held === "object" ? r.held.code || null : null;
}

function requestReportId(r) {
  const d = r?.data;
  const id = d && typeof d === "object" ? d.daily_report_id : null;
  return typeof id === "string" ? resolveOfflineId(id) : null;
}

export function isRoleReadOnlyRejection(err) {
  const resp = err?.response;
  const d = resp?.data;
  return !!resp && resp.status === 403 && !!d && typeof d === "object"
    && d.code === ROLE_READ_ONLY_CODE;
}

/** Call where a queue drops a save: when the reason is the role refusal,
 * tell the page (lib/api.js shows one plain message) so the drop is never
 * silent. Never throws. */
export function announceRoleReadOnlyDrop(err) {
  if (!isRoleReadOnlyRejection(err)) return;
  try {
    window.dispatchEvent(new CustomEvent(ROLE_READ_ONLY_DROP_EVENT, {
      detail: { message: err.response.data.detail },
    }));
  } catch { /* non-window env */ }
}

// A save kept on this device was refused by the server for good (a
// validation reply with a plain message). The page shows that message so the
// loss is never silent (lib/api.js).
export const REFUSED_DROP_EVENT = "ice-offline-save-refused";

/** Tell the page a queued save was refused for good. Never throws. */
export function announceRefusedDrop(err, req = null) {
  try {
    const d = err?.response?.data?.detail;
    const message = typeof d === "string" && d.length < 300 && !/</.test(d) ? d : null;
    window.dispatchEvent(new CustomEvent(REFUSED_DROP_EVENT, {
      detail: { message, method: req?.method || null, url: req?.url || null },
    }));
  } catch { /* non-window env */ }
}

function errorCode(err) {
  const d = err?.response?.data;
  return d && typeof d === "object" ? d.code || null : null;
}

// Progress lock (2026-11-16, services/progress_ratchet.py): a queued
// progress save that lands outside what the submitted reports allow (below
// an earlier submitted report, or above a later one) is refused with
//   422 {"detail": <plain message>, "code": "progress_out_of_range", ...}
// That never clears by retrying. The drain stops retrying it: the other
// fields of the same save (hours, notes, crew) are still sent without the
// percent, and the user is told once what happened.
export const PROGRESS_OUT_OF_RANGE_CODE = "progress_out_of_range";
export const PROGRESS_DROP_EVENT = "ice-offline-progress-refused";
// Fields of an activity save that only carry or imply the end-of-day percent
// (or control it); what is left over is still worth sending.
const PROGRESS_ONLY_FIELDS = ["pct_complete_end_of_day", "status_at_end_of_day",
  "slider_gate_override_reason", "task_last_modified_at", "edit_reason"];

export function isProgressOutOfRangeRejection(err) {
  const resp = err?.response;
  return !!resp && resp.status === 422 && errorCode(err) === PROGRESS_OUT_OF_RANGE_CODE;
}

/** Call where a queue gives up on a save's percent because of the progress
 * lock: tell the page (lib/api.js shows one plain message) and, with the
 * report row's id, let an open report screen put that row's slider back to
 * the saved value. Never throws. */
export function announceProgressDrop(err, rowId = null) {
  if (!isProgressOutOfRangeRejection(err)) return;
  try {
    window.dispatchEvent(new CustomEvent(PROGRESS_DROP_EVENT, {
      detail: { message: err.response.data.detail, rowId: rowId || null },
    }));
  } catch { /* non-window env */ }
}

/** The same activity save without its percent, or null when nothing else
 * was in it. */
export function withoutProgress(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const rest = { ...data };
  for (const k of PROGRESS_ONLY_FIELDS) delete rest[k];
  const left = Object.keys(rest).filter((k) => rest[k] !== undefined);
  if (!left.length) return null;
  // A locked report still needs its edit reason on the remaining fields.
  if (data.edit_reason) rest.edit_reason = data.edit_reason;
  return rest;
}

/**
 * What a queue does with a save the server refused (2026-11-16). One rule
 * for the request, photo, voice and note queues:
 *  "retry" - keep it and try again on the next drain (offline, server
 *            waking up, sign-in 403 ...).
 *  "wait"  - keep it unchanged (no retry counted) and stop draining this
 *            queue for now. Used for a role_read_only refusal of a save with
 *            NO owner stamp: it may belong to someone else who used this
 *            phone earlier (for example a superintendent's progress saved
 *            before owner stamps existed), so a viewer signing in must never
 *            make it disappear. It syncs when a person who may change daily
 *            reports signs in.
 *  "hold"  - keep it, stop retrying it automatically and tell the user: the
 *            report was started by someone else ("not_report_author") or was
 *            already submitted ("report_not_draft"). Signing in again does not
 *            change that, so retrying every minute would never succeed. The
 *            user can retry held saves after an admin or project manager hands
 *            them the report (releaseHeldSaves).
 *  "drop"  - a definitive rejection (see isPermanentRejection), including
 *            role_read_only for a save stamped with the signed-in user.
 */
export function rejectionAction(err, entry, owner = queueOwnerStamp()) {
  if (isRoleReadOnlyRejection(err)) {
    const o = entry?.owner;
    return o && o.userId && owner && sameOwner(o, owner) ? "drop" : "wait";
  }
  if (HELD_CODES.includes(errorCode(err))) return "hold";
  return isPermanentRejection(err) ? "drop" : "retry";
}

/** Tell the page (lib/api.js shows one plain message with a Retry button)
 *  that a save is held on this phone. Never throws. */
export function announceHeld(err) {
  try {
    window.dispatchEvent(new CustomEvent(HELD_EVENT, {
      detail: { message: err?.response?.data?.detail || "", code: errorCode(err) },
    }));
  } catch { /* non-window env */ }
}

/** The held saves of the signed-in user in the request queue. */
export function getHeldRequests() {
  const owner = queueOwnerStamp();
  return readQueue().filter((r) => r.held && belongsToCurrentUser(r, owner));
}

/** Put the signed-in user's held saves (every queue) back into the normal
 *  retry flow, for example after an admin or project manager handed them
 *  the report. The photo, voice and note queues clear their own held marks
 *  on RELEASE_HELD_EVENT. */
export function releaseHeldSaves() {
  const owner = queueOwnerStamp();
  const q = readQueue();
  let changed = false;
  const out = q.map((r) => {
    // Photos waiting for a reason stay held: sending them again without one
    // is refused again (they go with releaseRequestsWithReason).
    if (r.held && belongsToCurrentUser(r, owner) && heldCodeOf(r) !== NEEDS_REASON_HELD_CODE) {
      changed = true;
      const rest = { ...r };
      delete rest.held;
      return rest;
    }
    return r;
  });
  if (changed) writeQueue(out);
  try { window.dispatchEvent(new Event(RELEASE_HELD_EVENT)); } catch { /* non-window env */ }
}

/** The signed-in user's queued photo requests held for a missing reason,
 *  optionally for one daily report. */
export function getRequestsNeedingReason(dailyReportId = null) {
  const want = dailyReportId ? resolveOfflineId(dailyReportId) : null;
  return getHeldRequests().filter((r) => heldCodeOf(r) === NEEDS_REASON_HELD_CODE
    && (!want || requestReportId(r) === want));
}

/**
 * Put the reason the person just gave on their queued photo requests held
 * for a missing reason (one report, or all when no id), release them and,
 * with `api`, send them. Waits for a drain already running first: that
 * drain writes back its own copy of the queue, which would put the hold
 * back. Returns { released, sent, left } (left = still held after sending).
 */
export async function releaseRequestsWithReason(dailyReportId, reason, api = null) {
  const r0 = typeof reason === "string" ? reason.trim().slice(0, 500) : "";
  if (!r0) return { released: 0, sent: 0, left: 0 };
  if (!getRequestsNeedingReason(dailyReportId).length) return { released: 0, sent: 0, left: 0 };
  while (_drainInFlight) {
    try { await _drainInFlight; } catch { /* ignore */ }
  }
  // From here to drainOfflineQueue below nothing awaits, so no other drain
  // can start with the old (held) copy of these entries.
  const ids = new Set(getRequestsNeedingReason(dailyReportId).map((r) => r.id));
  if (!ids.size) return { released: 0, sent: 0, left: 0 };
  const q = readQueue().map((r) => {
    if (!ids.has(r.id)) return r;
    const rest = { ...r };
    delete rest.held;
    delete rest.nextTryAt;
    rest.data = { ...(r.data && typeof r.data === "object" ? r.data : {}), add_reason: r0 };
    return rest;
  });
  writeQueue(q);
  if (!api) return { released: ids.size, sent: 0, left: 0 };
  try { await drainOfflineQueue(api); } catch { /* counted below */ }
  const after = readQueue().filter((r) => ids.has(r.id));
  const left = after.filter((r) => heldCodeOf(r) === NEEDS_REASON_HELD_CODE).length;
  return { released: ids.size, sent: ids.size - after.length, left };
}

// ---------------------------------------------------------------------------
// Queue ownership (2026-11-16). One phone can be shared: if a second person
// signs in before the first person's saves have synced, replaying those saves
// with the second person's sign-in would file them under the wrong account
// (or get them rejected and dropped). Every queued save — here and in the
// photo, voice and note queues — is stamped with its owner (user id + tenant
// id), and a drain only replays the signed-in owner's saves. Other owners'
// saves are kept exactly as they are until their owner signs in again.
// Saves with NO stamp (queued before this change, or while no user was
// signed in) sync for whoever is signed in, as they always did.
// ---------------------------------------------------------------------------
export { getQueueOwner };

/** Owner stamp for a new queued save; null when no user is known. */
export function queueOwnerStamp() {
  try { return getQueueOwner() || null; } catch { return null; }
}

function sameOwner(a, b) {
  const ua = a?.userId || null;
  const ub = b?.userId || null;
  if (!ua || !ub) return !ua && !ub;
  return ua === ub && (a.tenantId || null) === (b.tenantId || null);
}

/** True when the signed-in user may sync this queued save: it is theirs, or
 *  it carries no owner stamp. `owner` defaults to the signed-in user. */
export function belongsToCurrentUser(entry, owner = queueOwnerStamp()) {
  const o = entry?.owner;
  if (!o || !o.userId) return true;
  if (!owner || !owner.userId) return false;
  return sameOwner(o, owner);
}

// Progress PATCH on one activity row (EOD%, hours, notes...).
const ACTIVITY_PATCH_RE = /^\/daily-report-activities\/[^/?#]+\/?$/;

// Ids of the entries the drain currently in flight is replaying. Coalescing
// must never merge into one of them (the drain works from its own snapshot,
// so the merged fields would be lost when it finishes).
let _drainingIds = null;

export function enqueueRequest({ method, url, data, offlineCreate = null, idempotencyKey = null }) {
  const q = readQueue();
  // Never refuses a save: with no known user the stamp is simply null.
  const owner = queueOwnerStamp();
  // Offline DR create (2026-07-06): deterministic dedupe — a double-tap on
  // "+ New" while offline must not queue two creates for the same
  // (url, tempId). The backend create is idempotent anyway; this just keeps
  // the queue clean.
  if (offlineCreate?.tempId) {
    const dup = q.find((r) => r.offlineCreate?.tempId === offlineCreate.tempId
      && sameOwner(r.owner, owner));
    if (dup) return dup.id;
  }
  // Day-1 fix (2026-10-25, finding 8): coalesce progress PATCHes to the same
  // activity row. Every slider release sends a PATCH carrying the SAME
  // stale-write token from the cached report; queued separately, the second
  // one replayed into a 409 and was dropped, losing the super's final value.
  // Merge into the latest queued entry for that URL instead (newest fields
  // win, the OLD token is kept) — only when that entry is a PATCH (never
  // across a later DELETE) and is not being replayed right now.
  const m = (method || "").toUpperCase();
  if (m === "PATCH" && !offlineCreate && ACTIVITY_PATCH_RE.test(url || "")
      && data && typeof data === "object" && !Array.isArray(data)) {
    let last = null;
    for (let i = q.length - 1; i >= 0; i -= 1) {
      // Only merge into a save this user may sync: their own, or an
      // unstamped one (queued before owner stamps existed). Skipping the
      // unstamped one would bring back the 409 drop described above for a
      // slider moved again right after this update reaches the phone.
      if (q[i].url === url && belongsToCurrentUser(q[i], owner)) { last = q[i]; break; }
    }
    if (last && last.method === "PATCH" && !last.offlineCreate
        && !(_drainingIds && _drainingIds.has(last.id))
        && last.data && typeof last.data === "object" && !Array.isArray(last.data)) {
      const merged = { ...last.data, ...data };
      if ("task_last_modified_at" in last.data) {
        merged.task_last_modified_at = last.data.task_last_modified_at;
      }
      last.data = merged;
      writeQueue(q);
      return last.id;
    }
  }
  const id = `req_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const upper = (method || "").toUpperCase();
  // The very same save (same key, address and body) is already queued: it
  // was sent twice. Keep one entry. A different body is a different save
  // and is queued as usual.
  if (upper === "POST" && idempotencyKey) {
    let body = null;
    try { body = JSON.stringify(data ?? null); } catch { body = null; }
    const same = body !== null && q.find((r) => r.idemKey === idempotencyKey
      && r.url === url && sameOwner(r.owner, owner)
      && (() => { try { return JSON.stringify(r.data ?? null) === body; } catch { return false; } })());
    if (same) return same.id;
  }
  q.push({
    id,
    method: upper,
    url,
    data: data ?? null,
    createdAt: new Date().toISOString(),
    retryCount: 0,
    lastError: null,
    owner,
    ...(upper === "POST" ? { idemKey: idempotencyKey || id } : {}),
    ...(offlineCreate ? { offlineCreate } : {}),
  });
  writeQueue(q);
  return id;
}

// ---------------------------------------------------------------------------
// Offline-created record id remap (2026-07-06). A DR created offline gets a
// provisional id ("offline-dr-<project>-<date>"); every queued child mutation
// references it. When the queued create replays, the server returns the REAL
// id — the map below lets the drain (and the photo/voice IndexedDB queues)
// rewrite provisional ids before replaying. Persisted so a partially-drained
// queue survives a reload between drains.
// ---------------------------------------------------------------------------
const REMAP_KEY = "ice-offline-id-remap";

function readRemap() {
  try { return JSON.parse(localStorage.getItem(REMAP_KEY) || "{}") || {}; }
  catch { return {}; }
}

function saveRemap(map) {
  try { localStorage.setItem(REMAP_KEY, JSON.stringify(map)); } catch { /* ignore */ }
}

/** Resolve a possibly-provisional id to its synced real id (or itself). */
export function resolveOfflineId(id) {
  if (!id || typeof id !== "string" || !id.startsWith("offline-")) return id;
  const map = readRemap();
  return map[id] || id;
}

/** True when `id` is a provisional offline id with no server mapping yet. */
export function isUnresolvedOfflineId(id) {
  return typeof id === "string" && id.startsWith("offline-")
    && resolveOfflineId(id) === id;
}

function applyRemapToRequest(req, map) {
  const entries = Object.entries(map);
  if (!entries.length) return req;
  let { url, data } = req;
  for (const [tempId, realId] of entries) {
    if (url && url.includes(tempId)) url = url.split(tempId).join(realId);
    if (data != null) {
      try {
        const s = JSON.stringify(data);
        if (s.includes(tempId)) data = JSON.parse(s.split(tempId).join(realId));
      } catch { /* leave data as-is */ }
    }
  }
  return { ...req, url, data };
}

// Counts and lists below cover only the signed-in user's saves (plus
// unstamped ones) — another person's pending saves are not theirs to see.
// Held saves (see rejectionAction) are not "waiting to sync": they are
// counted separately (getHeldRequests) so the sync chip can clear.
export function getQueueSize() {
  const owner = queueOwnerStamp();
  return readQueue().filter((r) => !r.held && belongsToCurrentUser(r, owner)).length;
}

/**
 * v7 (2026-07-05) — combined pending-sync counts for the flow landing's
 * "N items will sync" chip (spec F.6: photos + voice + requests).
 * Each source is best-effort; a broken IndexedDB never breaks the chip.
 * Returns { requests, photos, voice, total }.
 */
export async function getPendingSyncCounts(dailyReportId = null) {
  const counts = { requests: 0, photos: 0, voice: 0, total: 0 };
  counts.requests = getQueueSize();
  try {
    const { listPendingPhotos } = await import("./drPhotoQueue");
    counts.photos = (await listPendingPhotos(dailyReportId)).filter((r) => !r.held).length;
  } catch { /* ignore */ }
  try {
    const { listPending } = await import("./drVoiceQueue");
    counts.voice = (await listPending(dailyReportId)).filter((r) => !r.held).length;
  } catch { /* ignore */ }
  counts.total = counts.requests + counts.photos + counts.voice;
  // Held saves of every queue (kept on this device, not sent on their own):
  // the top bar says "not sent" for these instead of "all saved".
  try {
    const { listPendingPhotos } = await import("./drPhotoQueue");
    counts.heldPhotos = (await listPendingPhotos(dailyReportId)).filter((r) => r.held).length;
  } catch { counts.heldPhotos = 0; }
  return counts;
}

export function getQueue() {
  const owner = queueOwnerStamp();
  return readQueue().filter((r) => belongsToCurrentUser(r, owner));
}

export function clearQueue() {
  writeQueue([]);
}

/**
 * Drain the queue in insertion order. The caller supplies their
 * authenticated axios `api` instance so we don't re-implement auth.
 *
 * Returns { synced, failed, remaining }.
 */
// MUTEX (round 4 review blocker): the drain now has FOUR triggers — the
// 'online' listener, the post-load sweep, the 60s heartbeat, and the manual
// "Sync now" button. Without a shared in-flight promise, two overlapping
// drains read the SAME queue snapshot and replay every non-idempotent POST
// twice (duplicate delays/crew rows server-side). Mirrors drPhotoQueue.
let _drainInFlight = null;
export function drainOfflineQueue(api) {
  if (_drainInFlight) return _drainInFlight;
  _drainInFlight = _drainQueueOnce(api).finally(() => {
    _drainInFlight = null;
    _drainingIds = null;
  });
  return _drainInFlight;
}

async function _drainQueueOnce(api) {
  if (!navigator.onLine) {
    return { synced: 0, failed: 0, remaining: -1 };
  }
  const q = readQueue();
  // Replay only the signed-in user's saves (and unstamped ones). Everyone
  // else's stay in the queue untouched, in place, until they sign in.
  const owner = queueOwnerStamp();
  const isMine = (r) => belongsToCurrentUser(r, owner);
  const mine = q.filter((r) => isMine(r) && !r.held);
  if (!mine.length) return { synced: 0, failed: 0, remaining: 0 };
  _drainingIds = new Set(mine.map((r) => r.id));
  let synced = 0;
  let failed = 0;
  // Offline-create remap (2026-07-06): start from any persisted mappings
  // (a previous partial drain), rewrite every request's provisional ids
  // before replaying, and capture new mappings as creates land. FIFO order
  // guarantees a DR create replays before its children.
  const remap = readRemap();
  let remapGrew = false;
  // Temp ids whose CREATE was permanently rejected: their children can never
  // succeed (the report will never exist) — drop them instead of replaying
  // orphan writes or wedging the queue.
  const deadTempIds = new Set();
  const referencesDeadId = (req) => {
    if (!deadTempIds.size) return false;
    try {
      const hay = `${req.url || ""}|${req.data != null ? JSON.stringify(req.data) : ""}`;
      return [...deadTempIds].some((t) => hay.includes(t));
    } catch { return false; }
  };
  // Provisional GRID-ROW resolution (round 3, 2026-07-06): rows synthesized
  // for an offline-created report carry ids "offline-row-<tempDr>__<taskId>".
  // The server generates its own row ids when the queued create replays, so
  // requests referencing a provisional row (EOD% PATCH, photo tags) are
  // rewritten by matching the real grid's schedule_activity_id. Grid fetched
  // once per report per drain; unresolvable yet -> kept for the next drain.
  const gridCache = {};
  // Temp DR ids whose create still sits in this queue — a row token whose
  // DR is neither mapped nor pending can never resolve (orphan -> drop).
  const pendingCreates = new Set(
    mine.filter((r) => r.offlineCreate?.tempId).map((r) => r.offlineCreate.tempId),
  );
  const resolveRowIds = async (req) => {
    const hay = `${req.url || ""}|${req.data != null ? JSON.stringify(req.data) : ""}`;
    const tokens = [...new Set(hay.match(/offline-row-[A-Za-z0-9_-]+/g) || [])];
    if (!tokens.length) return { status: "ok", req };
    const subs = {};
    for (const token of tokens) {
      const body = token.slice("offline-row-".length);
      const cut = body.lastIndexOf("__");
      if (cut < 0) return { status: "drop" };
      const tempDr = body.slice(0, cut);
      const taskId = body.slice(cut + 2);
      // The DR-id slot may ALREADY hold the real id: applyRemapToRequest
      // blindly rewrites the temp DR id substring INSIDE this token (review
      // blocker, 2026-07-06) — so a non-"offline-" value here IS the real
      // id. This also heals queue entries persisted with rewritten tokens.
      const realDr = remap[tempDr]
        || (tempDr.startsWith("offline-") ? null : tempDr);
      if (!realDr) {
        // Still provisional: defer while its create is pending in this
        // queue; if the create is GONE (dropped/evicted), the row can never
        // resolve — drop instead of deferring forever.
        return pendingCreates.has(tempDr)
          ? { status: "defer" }
          : { status: "drop" };
      }
      if (!(realDr in gridCache)) {
        try {
          const g = await api.get(`/daily-reports/${realDr}/grid`,
            { headers: { "X-Drain-Replay": "1" } });
          gridCache[realDr] = Array.isArray(g.data) ? g.data : [];
        } catch { gridCache[realDr] = null; }
      }
      const rows = gridCache[realDr];
      if (rows === null) return { status: "defer" }; // grid unreadable — retry later
      const row = rows.find((r) => r && r.schedule_activity_id === taskId);
      if (!row) return { status: "drop" }; // task no longer on that day's grid
      subs[token] = row.id;
    }
    let { url, data } = req;
    for (const [t, real] of Object.entries(subs)) {
      if (url && url.includes(t)) url = url.split(t).join(real);
      if (data != null) {
        try {
          const s = JSON.stringify(data);
          if (s.includes(t)) data = JSON.parse(s.split(t).join(real));
        } catch { /* leave data as-is */ }
      }
    }
    return { status: "ok", req: { ...req, url, data } };
  };

  const keep = [];
  // Photo requests held this drain for a missing reason, per report.
  const needReason = new Map();
  // Set when an unowned save got a role_read_only refusal ("wait"): the
  // rest of the queue is kept as it is for someone who may change reports.
  let stopDrain = false;
  for (const raw of q) {
    if (!isMine(raw)) { keep.push(raw); continue; } // another owner's: untouched
    if (raw.held || stopDrain) { keep.push(raw); continue; } // held / waiting: untouched
    // Someone else signed in while this drain was running: stop replaying
    // (the next request would go out under THEIR sign-in) and keep the rest
    // exactly as queued for the next drain.
    if (!sameOwner(queueOwnerStamp(), owner)) { keep.push(raw); continue; }
    let req = applyRemapToRequest(raw, remap);
    if (referencesDeadId(req)) { failed += 1; continue; } // dropped with its create
    const rowRes = await resolveRowIds(req);
    if (rowRes.status === "drop") { failed += 1; continue; }
    if (rowRes.status === "defer") {
      // Waiting on its DR create / a readable grid — NOT a failure of this
      // request, so do NOT burn its retry budget (a slow sync must never
      // silently discard EOD data). The orphan case above bounds this.
      keep.push({
        ...req, id: raw.id,
        ...(raw.offlineCreate ? { offlineCreate: raw.offlineCreate } : {}),
        retryCount: raw.retryCount || 0,
        lastError: "waiting for the synced report's grid rows",
      });
      continue;
    }
    req = rowRes.req;
    try {
      const resp = await api.request({
        method: req.method,
        url: req.url,
        data: req.data,
        // mark so the interceptor skips re-queueing on a second
        // network failure during drain; POSTs carry their saved key.
        headers: replayHeaders(raw),
      });
      if (raw.offlineCreate?.tempId && resp?.data?.id) {
        remap[raw.offlineCreate.tempId] = resp.data.id;
        remapGrew = true;
        saveRemap(remap); // persist immediately — children may fail later
      }
      synced += 1;
    } catch (e0) {
      let e = e0;
      let staleOverride = false;
      // Day-1 fix (2026-10-25, finding 8): a progress PATCH recorded on site
      // that hits the stale-write check (the schedule row was touched after
      // the report was cached — often by our OWN earlier replay or a delay
      // logged on the same activity) is resent ONCE without the token: the
      // value the super entered in the field wins. Never dropped silently.
      if (req.method === "PATCH"
          && /\/daily-report-activities\//.test(req.url || "")
          && e?.response?.status === 409
          && e?.response?.data?.detail?.error === "stale_write") {
        staleOverride = true;
        const rest = { ...(req.data || {}) };
        delete rest.task_last_modified_at;
        req = { ...req, data: rest };
        try {
          // eslint-disable-next-line no-console
          console.warn("[offline-sync] schedule changed while offline; saving the field value", req.url);
          window.dispatchEvent(new CustomEvent("ice-offline-conflict", {
            detail: { url: req.url, taskId: e.response.data.detail.task_id || null },
          }));
        } catch { /* non-window env */ }
        try {
          await api.request({
            method: req.method,
            url: req.url,
            data: req.data,
            headers: replayHeaders(raw),
          });
          synced += 1;
          continue;
        } catch (e2) {
          e = e2; // fall through to the normal keep/drop policy below
        }
      }
      failed += 1;
      const status = e?.response?.status;
      // Retryable: anything that is not a genuine JSON rejection from the
      // app — network-only, 5xx ("server waking up" is a known transient),
      // 401/403 (auth comes back after re-login), 408/425/429, and non-JSON
      // replies such as the HTML 404 of a sleeping backend (finding 35). A
      // queued field record is NEVER dropped for these — with the 60s drain
      // heartbeat (round 4) a capped retry budget would burn through ~5
      // minutes of downtime or a logged-out tab and silently lose a day's
      // records. retryCount is informational only (mirrors drPhotoQueue's
      // policy); only a DEFINITIVE server rejection drops.
      // 12/11/2026: a photo's tag (or attach) refused because the report
      // was submitted and no reason came with it. Retrying never helps and
      // dropping it leaves the photo off the report: hold it until the
      // person gives a reason on the report screen.
      if (isReasonRequiredRejection(e) && isPhotoLandingRequest(req)) {
        keep.push({
          ...req, id: raw.id,
          retryCount: (raw.retryCount || 0) + 1,
          lastError: e?.response?.data?.detail || "reason needed",
          held: { code: NEEDS_REASON_HELD_CODE, at: new Date().toISOString() },
        });
        const key = requestReportId(req) || "";
        needReason.set(key, (needReason.get(key) || 0) + 1);
        continue;
      }
      const action = rejectionAction(e, raw, owner);
      if (action === "wait") {
        // Unowned save refused for the signed-in read-only role: keep it
        // and everything after it exactly as queued (see rejectionAction).
        failed -= 1;
        keep.push(raw);
        stopDrain = true;
        continue;
      }
      // Auth failures don't even bump the informational counter — a tab
      // idling on /login must leave the queue byte-identical (no churn).
      const authWait = (status === 401 || status === 403) && action === "retry";
      const next = {
        ...req, // keep the REMAPPED url/data so a later drain needs no map
        id: raw.id,
        ...(raw.offlineCreate ? { offlineCreate: raw.offlineCreate } : {}),
        retryCount: authWait ? (raw.retryCount || 0) : (raw.retryCount || 0) + 1,
        lastError: staleOverride
          ? "The schedule changed while you were offline. Your field entry will be saved on the next sync."
          : (e?.response?.data?.detail || e.message || "unknown"),
      };
      if (isProgressOutOfRangeRejection(e)) {
        // Progress lock: the percent can never be saved by retrying. Say so
        // once, and keep only the rest of the save (hours, notes, crew),
        // without the percent, for the next drain.
        const rowMatch = /\/daily-report-activities\/([^/?#]+)/.exec(req.url || "");
        announceProgressDrop(e, rowMatch ? decodeURIComponent(rowMatch[1]) : null);
        const rest = req.method === "PATCH" && rowMatch
          ? withoutProgress(req.data) : null;
        if (rest) keep.push({ ...next, data: rest });
        continue;
      }
      if (action === "hold") {
        // Kept on the phone, no automatic retries, and the user is told.
        keep.push({ ...next, held: { code: errorCode(e), at: new Date().toISOString() } });
        announceHeld(e);
      } else if (action === "retry") {
        keep.push(next);
      } else if (raw.offlineCreate?.tempId) {
        // The CREATE itself is permanently rejected (validation/404/409):
        // everything referencing its temp id is unsyncable — mark it dead.
        deadTempIds.add(raw.offlineCreate.tempId);
      }
      // other permanent 4xx (validation / 404 / 409) -- drop it, and say so
      // (12/09/2026: a refused save was dropped with no message at all).
      if (action === "drop") {
        if (isRoleReadOnlyRejection(e)) announceRoleReadOnlyDrop(e);
        // A removal answered 404 means it is already gone: nothing was lost.
        else if (!(String(req?.method || "").toUpperCase() === "DELETE" && e?.response?.status === 404)) {
          announceRefusedDrop(e, req);
        }
      }
    }
  }
  // Skip the rewrite + event when the queue is byte-identical (e.g. every
  // entry deferred or auth-waited) — otherwise the 60s heartbeat would
  // dispatch ice-offline-queue-changed every minute and cycle the DR list
  // reload + chip recount for no reason.
  // Saves queued WHILE this drain was running (a request that failed offline
  // mid-drain) are not in our snapshot — append them after the kept entries
  // so writing the queue back can never wipe them out.
  const snapshotIds = new Set(q.map((r) => r.id));
  const addedDuringDrain = readQueue().filter((r) => !snapshotIds.has(r.id));
  const finalQueue = [...keep, ...addedDuringDrain]
    .map((r) => (isMine(r) ? applyRemapToRequest(r, remap) : r));
  try {
    if (JSON.stringify(finalQueue) !== JSON.stringify(q)) writeQueue(finalQueue);
  } catch {
    writeQueue(finalQueue);
  }
  if (needReason.size) {
    try {
      const dailyReportIds = [...needReason.keys()].filter(Boolean);
      const count = [...needReason.values()].reduce((a, b) => a + b, 0);
      window.dispatchEvent(new CustomEvent(PHOTOS_NEED_REASON_EVENT, {
        detail: { dailyReportIds, count },
      }));
    } catch { /* non-window env */ }
  }
  if (remapGrew) {
    // Wake the photo/voice IndexedDB queues — they may hold rows keyed to a
    // provisional DR id that just became resolvable.
    try { window.dispatchEvent(new Event("ice-offline-remap-ready")); }
    catch { /* non-window env */ }
  }
  return { synced, failed, remaining: keep.filter((r) => isMine(r) && !r.held).length };
}

/**
 * Install an axios response interceptor that captures network-only
 * failures (no err.response) for queueable URLs and queues them
 * instead of bubbling the error. Returns the resolved request id so
 * the caller can react with a success-like toast.
 *
 * Idempotent: safe to call multiple times.
 */
let _installed = false;
export function installOfflineInterceptor(apiClient) {
  if (_installed) return;
  _installed = true;
  apiClient.interceptors.response.use(
    (r) => r,
    (err) => {
      // Network-only failure: err.response is undefined.
      if (!err.response && err.config) {
        const cfg = err.config;
        const isDrain = cfg.headers?.["X-Drain-Replay"] === "1";
        // Multipart bodies can't survive a localStorage JSON round-trip —
        // e.g. /daily-reports/{id}/voice/transcribe-and-extract matches the
        // /daily-reports/ prefix but posts FormData. Those belong to the
        // IndexedDB queues (drVoiceQueue / drPhotoQueue); queueing a
        // stringified FormData here would replay as an empty body.
        const isMultipart = typeof FormData !== "undefined" && cfg.data instanceof FormData;
        if (!isDrain && !isMultipart && isQueueable(cfg.method, cfg.url || "")) {
          const id = enqueueRequest({
            method: cfg.method,
            // Query params (e.g. ?reason= on a crew or photo removal from a
            // submitted report) go INTO the queued url — the queue stores
            // the url only, so they used to be dropped and the replay was
            // refused (12/09/2026).
            url: urlWithParams(cfg.url, cfg.params),
            data: cfg.data
              ? (typeof cfg.data === "string" ? JSON.parse(cfg.data) : cfg.data)
              : null,
            // The key this save was sent with online: if the server did
            // store it before the connection dropped, the replay is
            // answered from that first save instead of making a second one.
            idempotencyKey: headerOf(cfg, IDEMPOTENCY_HEADER),
          });
          // Resolve with a synthetic "queued" response so the caller
          // doesn't see a thrown error.
          return Promise.resolve({
            status: 202,
            statusText: "Queued offline",
            data: { queued: true, request_id: id, _offline: true },
            config: cfg,
            headers: {},
          });
        }
      }
      return Promise.reject(err);
    }
  );

  // Auto-drain on reconnect.
  window.addEventListener("online", () => {
    drainOfflineQueue(apiClient).catch(() => { /* swallow */ });
  });
  // 12/11/2026 (m4): a save queued by a short network blip while the
  // browser stayed online used to wait for the 60-second heartbeat or the
  // next page load. Retry sooner: every 30 seconds while something is
  // waiting, and when the person comes back to the tab.
  const drainIfWaiting = () => {
    try {
      if (typeof navigator !== "undefined" && !navigator.onLine) return;
      if (getQueueSize() > 0) drainOfflineQueue(apiClient).catch(() => {});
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
}
