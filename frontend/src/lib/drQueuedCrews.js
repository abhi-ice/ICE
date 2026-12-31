// Crews changed while offline (12/10/2026).
//
// A crew added, changed or removed with no connection is saved in the
// offline request queue (lib/drOfflineSync) and sent when the connection is
// back. Until then the report screens read the copy of the report saved on
// this device, which still shows the old crews. These helpers read the
// queue and lay this report's waiting crew changes on top of that copy, so
// the screen shows what the person actually did:
//   - a crew added offline shows as "waiting to sync" (never twice, and
//     not at all once the server has it, even when the save's answer was
//     lost on the way back),
//   - a crew removed offline disappears,
//   - a crew changed offline shows its new company, trade, workers and hours.
// The phone and the desktop report screens share them. Pure functions: no
// storage, no network (the caller passes the queue in).
import { lockedSaveErrorText } from "./drPermissions";

const pathOf = (url) => String(url || "").split(/[?#]/)[0].replace(/\/+$/, "");
const isObj = (x) => !!x && typeof x === "object" && !Array.isArray(x);

/**
 * This report's crew changes waiting in the offline queue.
 * Returns { added: [crew], removedIds: Set, edits: {crewId: fields} }.
 *  - added: queued POST /daily-reports/{reportId}/presence bodies, each
 *    given the queue entry's id and `_queued: true`.
 *  - removedIds: crews with a queued DELETE /daily-presence/{crewId}.
 *  - edits: queued PATCH /daily-presence/{crewId} bodies, merged in order.
 * Never throws; a broken queue gives no changes.
 */
export function queuedCrewChanges(queue, reportId) {
  const out = { added: [], removedIds: new Set(), edits: {} };
  if (!Array.isArray(queue)) return out;
  const addPath = reportId ? `/daily-reports/${reportId}/presence` : null;
  for (const r of queue) {
    try {
      if (!r || r.held) continue;
      const method = String(r.method || "").toUpperCase();
      const path = pathOf(r.url);
      if (method === "POST" && addPath && path.endsWith(addPath) && isObj(r.data)) {
        out.added.push({ ...r.data, id: r.id, _queued: true, ...(r.createdAt ? { _queuedAt: r.createdAt } : {}) });
        continue;
      }
      const m = /\/daily-presence\/([^/?#]+)$/.exec(path);
      if (!m) continue;
      const crewId = decodeURIComponent(m[1]);
      if (method === "DELETE") {
        out.removedIds.add(crewId);
        delete out.edits[crewId];
      } else if (method === "PATCH" && isObj(r.data)) {
        out.edits[crewId] = { ...(out.edits[crewId] || {}), ...r.data };
      }
    } catch { /* skip a broken entry */ }
  }
  return out;
}

/** The crew row with a waiting change applied. A change of workers or
 *  hours replaces the old figures entirely (simple hours clear the old
 *  rows of different hours, and the total is worked out again). */
export function applyCrewEdit(row, fields) {
  if (!isObj(fields)) return row;
  const next = { ...row };
  for (const [k, v] of Object.entries(fields)) {
    if (k === "edit_reason" || k === "add_reason" || k === "reason") continue;
    next[k] = v;
  }
  const sizeChanged = "headcount" in fields || "hours_per_person" in fields || "hour_groups" in fields;
  if (sizeChanged) {
    if (!("hour_groups" in fields)) next.hour_groups = null;
    next.total_hours = null;
  }
  next._queuedEdit = true;
  return next;
}

/**
 * The crews to show: the saved crews minus the ones removed (offline or
 * already gone on the server), with waiting changes applied, followed by
 * the crews added offline.
 *  presence  - the crews in the report copy on screen
 *  changes   - queuedCrewChanges(...) result (may be null)
 *  goneIds   - optional ids known to be removed already (Set or array)
 */
export function applyQueuedCrews(presence, changes, goneIds = null) {
  const gone = goneIds instanceof Set ? goneIds : new Set(goneIds || []);
  const ch = changes || { added: [], removedIds: new Set(), edits: {} };
  const removed = ch.removedIds instanceof Set ? ch.removedIds : new Set(ch.removedIds || []);
  const saved = (Array.isArray(presence) ? presence : [])
    .filter((p) => p && !removed.has(p.id) && !gone.has(p.id))
    .map((p) => (ch.edits && ch.edits[p.id] ? applyCrewEdit(p, ch.edits[p.id]) : p));
  const savedIds = new Set(saved.map((p) => p.id));
  // A queued add whose save the server already stored (the answer was lost
  // on the way back) shows once, as the saved crew. Each saved crew stands
  // for at most one queued add, so two real identical crews still show.
  // Display only: the queue keeps the entry, and its replay is answered
  // from the first save (duplicate-save key), so nothing is made twice.
  const claimed = new Set();
  const added = (ch.added || []).filter((p) => {
    if (!p || savedIds.has(p.id)) return false;
    const twin = saved.find((s) => !claimed.has(s.id) && !s._queuedEdit && isSavedCopyOfQueuedAdd(s, p));
    if (twin) { claimed.add(twin.id); return false; }
    return true;
  });
  return [...saved, ...added];
}

/**
 * True when a crew add that went into the offline queue (requestId: the
 * queue entry id the save was answered with) is in fact already saved on
 * the server: the server's crew list holds it, by the same match the crew
 * list uses to hide a "waiting to sync" chip (applyQueuedCrews). This is
 * the case where the server saved the crew but its answer was lost on the
 * way back (regression 12/31/2026: the phone kept saying "Saved offline").
 *  savedRows   - the server's crews for the report
 *  queue       - the offline queue (getQueue())
 *  queuedAdd   - the crew body that was sent, used when the entry has
 *                already left the queue (its replay went through)
 * Never throws; anything unclear gives false (the message stays).
 */
export function isQueuedCrewAddSaved(savedRows, queue, reportId, requestId, queuedAdd = null) {
  try {
    if (!requestId || !Array.isArray(savedRows)) return false;
    const changes = queuedCrewChanges(queue, reportId);
    if (!changes.added.some((a) => a.id === requestId)) {
      if (!isObj(queuedAdd)) return false;
      changes.added.push({ ...queuedAdd, id: requestId, _queued: true });
    }
    const shown = applyQueuedCrews(savedRows, changes);
    return !shown.some((p) => p && p._queued && p.id === requestId);
  } catch {
    return false;
  }
}

// How far apart (either way, to allow for device clock drift) the server's
// save time and the time the add was queued may be for the two to count as
// one save whose answer was lost.
export const LOST_ANSWER_WINDOW_MS = 15 * 60 * 1000;

const norm = (v) => String(v ?? "").trim().toLowerCase().replace(/\s+/g, " ");
const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
};
const groupsKey = (g) => (Array.isArray(g) && g.length
  ? g.map((x) => `${num(x?.workers)}x${num(x?.hours)}`).sort().join(",")
  : "");
const namesKey = (n) => (Array.isArray(n)
  ? n.map(norm).filter(Boolean).join("|")
  : norm(n));
const timeOf = (v) => {
  if (!v) return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
};

/**
 * True when a saved crew is the server's copy of a crew add still waiting
 * in the queue: the same company, trade, task, shift, workers, hours and
 * names, saved close to when the add was queued. Saved crew rows carry no
 * duplicate-save key, so the crew's own details are the signal. A queued
 * add with no queue time (older queues) is matched on details alone.
 */
export function isSavedCopyOfQueuedAdd(savedCrew, queuedAdd) {
  if (!isObj(savedCrew) || !isObj(queuedAdd)) return false;
  const q = queuedAdd;
  const s = savedCrew;
  if (norm(q.trade) !== norm(s.trade)) return false;
  const qCompany = norm(q.company_name || q.sub_name);
  const sCompany = norm(s.company_name || s.sub_name);
  if (qCompany !== sCompany) return false;
  if (norm(q.sub_id) !== norm(s.sub_id)) return false;
  if (norm(q.schedule_activity_id) !== norm(s.schedule_activity_id)) return false;
  if (q.shift && s.shift && norm(q.shift) !== norm(s.shift)) return false;
  const qGroups = groupsKey(q.hour_groups);
  const sGroups = groupsKey(s.hour_groups);
  if (qGroups || sGroups) {
    if (qGroups !== sGroups) return false;
  } else {
    if (num(q.headcount) !== num(s.headcount)) return false;
    const qHours = q.hours_per_person == null ? 8 : q.hours_per_person;
    if (num(qHours) !== num(s.hours_per_person)) return false;
  }
  // Names are compared only when both sides list them as names (the server
  // tidies other shapes, so those cannot be compared reliably).
  if (Array.isArray(q.worker_names) && Array.isArray(s.worker_names)
      && namesKey(q.worker_names) && namesKey(s.worker_names)
      && namesKey(q.worker_names) !== namesKey(s.worker_names)) return false;
  const qAt = timeOf(q._queuedAt);
  const sAt = timeOf(s.created_at);
  if (qAt !== null && sAt !== null && Math.abs(qAt - sAt) > LOST_ANSWER_WINDOW_MS) return false;
  return true;
}

/** True when a crew removal was answered "not found": the crew is already
 *  gone (removed in another tab, or by an offline removal that synced). */
export function isCrewAlreadyGone(err) {
  return err?.response?.status === 404;
}

// Server wording meant for developers (field names, data-check phrases).
const DEV_WORDING = /\b[a-z]+_[a-z_]+\b|Input should|String should|field required|not a valid|value is not|Presence row|row not found/i;

/**
 * A crew save or removal refusal in plain words. For a change to a saved
 * crew (existing: true, the default) "not found" means the crew was already
 * removed; for an add it does not. Developer wording from the server is
 * never shown.
 */
export function crewSaveErrorText(err, what = "The crew change", { existing = true } = {}) {
  if (existing && isCrewAlreadyGone(err)) {
    return "This crew was already removed. The list now shows the latest crews.";
  }
  const d = err?.response?.data?.detail;
  const devText = (typeof d === "string" && DEV_WORDING.test(d))
    || (isObj(d) && typeof d.message === "string" && DEV_WORDING.test(d.message));
  if (devText) {
    const status = err?.response?.status;
    return lockedSaveErrorText({ response: { status, data: {} } }, what);
  }
  return lockedSaveErrorText(err, what);
}
