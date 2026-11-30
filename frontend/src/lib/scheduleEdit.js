// Schedule activity editing helpers (2026-11-30 staging regression).
//
// 1. Predecessor text box. The edit dialog used to fill the box with
//    (t.predecessors || []).join(", "), which printed "[object Object]" for
//    every link saved as {code, type, lag_days}; saving then replaced every
//    real link with a code literally named "[object Object]". The box is now
//    filled with the same text the list shows (formatPredecessors) and read
//    back here with the link type and lag kept:
//
//        "F150"        -> {code: "F150", type: "FS", lag_days: 0}
//        "A100SS+2d"   -> {code: "A100", type: "SS", lag_days: 2}
//        "22FS-3d"     -> {code: "22",   type: "FS", lag_days: -3}
//        "A100 SS +2"  -> spaces and a missing "d" are accepted too
//        "A100 SS"     -> {code: "A100", type: "SS", lag_days: 0}
//
//    Link types: FS finish-to-start, SS start-to-start, FF finish-to-finish,
//    SF start-to-finish. Lag is in working days; a minus sign is a lead.
//
// 2. Who may change the schedule. Mirrors backend/auth.py
//    role_can_write_schedule: admin, project manager (pm), the older "pe"
//    role and scheduling engineer. Everyone else (viewer, superintendent,
//    foreman, submittal technician, ...) sees the schedule read-only.
import { formatPredecessors, formatDateDisplay } from "./dateUtil";

const LINK_TYPES = "FS|SS|FF|SF";
// code, then a link type, then an optional signed lag with optional "d".
const WITH_LAG = new RegExp(`^(.+?)\\s*(${LINK_TYPES})\\s*([+-])\\s*(\\d+)\\s*d?$`, "i");
const TYPE_ONLY = new RegExp(`^(.+?)\\s+(${LINK_TYPES})$`, "i");

/** Text for the predecessor box: the same text the list column shows. */
export function predecessorsToText(preds) {
  if (!Array.isArray(preds) || preds.length === 0) return "";
  return formatPredecessors(preds);
}

/** Read one entry such as "A100SS+2d" back into {code, type, lag_days}. */
export function parsePredecessor(raw) {
  const s = String(raw || "").trim();
  if (!s) return null;
  let m = s.match(WITH_LAG);
  if (m) {
    const lag = parseInt(m[4], 10) * (m[3] === "-" ? -1 : 1);
    return { code: m[1].trim(), type: m[2].toUpperCase(), lag_days: lag };
  }
  m = s.match(TYPE_ONLY);
  if (m) return { code: m[1].trim(), type: m[2].toUpperCase(), lag_days: 0 };
  return { code: s, type: "FS", lag_days: 0 };
}

/** Read the whole comma-separated box back into a list of links. */
export function parsePredecessorsText(text) {
  return String(text || "")
    .split(",")
    .map(parsePredecessor)
    .filter(Boolean);
}

const SCHEDULE_WRITER_ROLES = new Set(["admin", "pm", "pe", "scheduling_engineer"]);

export const SCHEDULE_VIEW_ONLY_TEXT =
  "View only — only an admin, project manager or scheduling engineer can change the schedule.";

export function canWriteSchedule(role) {
  return SCHEDULE_WRITER_ROLES.has(String(role || "").trim().toLowerCase());
}

/** Float text for a linked activity on the delay page: the remaining float
 *  (the figure the Tasks and look-ahead pages show), or the original float
 *  clearly labelled when the remaining float has not been worked out. */
export function nowFloatText(t) {
  if (t && t.remaining_float_days != null) return `remaining float ${t.remaining_float_days}d`;
  if (t && t.total_float_days != null) return `original float ${t.total_float_days}d`;
  return "float —";
}

/** Success message after "Recompute CPM": finish date as MM/DD/YYYY. */
export function recomputeSuccessText(data) {
  const n = data?.critical_count ?? 0;
  const finish = data?.project_finish ? ` Finish: ${formatDateDisplay(data.project_finish)}` : "";
  return `Critical path updated. ${n} on critical path.${finish}`;
}

/** Error message for a recompute result that carries {error}. */
export function recomputeErrorText(data) {
  if (data?.error === "cycle_detected") {
    const loop = Array.isArray(data.cycle) && data.cycle.length ? data.cycle.join(" → ") : "";
    return loop
      ? `The predecessor links make a loop (${loop}), so the critical path can't be worked out. Remove one of those links and try again.`
      : "The predecessor links make a loop, so the critical path can't be worked out. Remove the loop and try again.";
  }
  return `Could not recompute the critical path (${data?.error || "unknown error"}).`;
}

/** Plain text from a refused request: the server's own sentence when it
 *  sent one, otherwise the fallback. Never raw JSON. */
export function apiErrorText(e, fallback) {
  const detail = e?.response?.data?.detail;
  if (typeof detail === "string" && detail.trim()) return detail;
  if (Array.isArray(detail) && detail.length) {
    const msgs = detail.map((d) => (d && typeof d.msg === "string" ? d.msg : "")).filter(Boolean);
    if (msgs.length) return `${fallback} ${msgs.join("; ")}`;
  }
  if (detail && typeof detail === "object" && typeof detail.message === "string") return detail.message;
  return fallback;
}
