// Crews changed while offline (12/10/2026).
//
// A crew added, changed or removed with no connection is saved in the
// offline request queue (lib/drOfflineSync) and sent when the connection is
// back. Until then the report screens read the copy of the report saved on
// this device, which still shows the old crews. These helpers read the
// queue and lay this report's waiting crew changes on top of that copy, so
// the screen shows what the person actually did:
//   - a crew added offline shows as "waiting to sync" (never twice),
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
        out.added.push({ ...r.data, id: r.id, _queued: true });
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
  const added = (ch.added || []).filter((p) => p && !savedIds.has(p.id));
  return [...saved, ...added];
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
