// Progress lock (2026-11-16).
//
// Once a daily report is submitted (or approved), the progress it shows for
// an activity is locked: a later report can go further but not back, and a
// back-dated report can't claim more than a later submitted one. Going back
// means editing the report that recorded the higher value.
//
// The server stamps every grid row with the allowed range (GET grid and the
// report bundle): progress_floor / progress_floor_from (report date,
// YYYY-MM-DD) and progress_ceiling / progress_ceiling_from. A save outside
// it is refused with 422 and code "progress_out_of_range". These helpers
// let both screens (desktop and phone) stop the slider at the limits and
// say why in plain words.

export const PROGRESS_OUT_OF_RANGE_CODE = "progress_out_of_range";

/** "2026-11-16" -> "11/16/2026" (dates read MM/DD/YYYY everywhere). */
export function reportDay(iso) {
  const parts = String(iso || "").slice(0, 10).split("-");
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) return String(iso || "");
  return `${parts[1].padStart(2, "0")}/${parts[2].padStart(2, "0")}/${parts[0]}`;
}

/** The row's allowed range: {floor, floorFrom, ceiling, ceilingFrom}. */
export function progressLimitsOf(row) {
  const r = row || {};
  const floorFrom = r.progress_floor_from || null;
  const ceilingFrom = r.progress_ceiling_from || null;
  const floor = floorFrom && typeof r.progress_floor === "number" ? r.progress_floor : 0;
  const ceiling = ceilingFrom && typeof r.progress_ceiling === "number" ? r.progress_ceiling : 100;
  return { floor, floorFrom, ceiling, ceilingFrom };
}

/** `n` moved into the allowed range. */
export function clampToProgressLimits(row, n) {
  const { floor, ceiling } = progressLimitsOf(row);
  let v = Number(n);
  if (!Number.isFinite(v)) v = 0;
  if (v < floor) v = floor;
  if (v > ceiling) v = ceiling;
  return v;
}

/** Warning when `value` is above what a LATER report that is still a
 *  draft shows for this activity (progress would go backwards on that
 *  day), else "". The server only refuses it when that later report is
 *  submitted, so this is the early warning (2026-11-30). */
export function laterDraftWarning(row, value) {
  const r = row || {};
  const from = r.progress_later_draft_from || null;
  const later = typeof r.progress_later_draft === "number" ? r.progress_later_draft : null;
  const v = Number(value);
  if (!from || later == null || !Number.isFinite(v) || v <= later) return "";
  const day = reportDay(from);
  return `The ${day} report (not submitted yet) shows ${later}% for this activity, so progress would go backwards that day. Lower this, or raise the ${day} report.`;
}

/** Plain note for under the slider: why it stops at a limit, or the
 *  later-draft warning; else "". `step` is the slider's step: the note
 *  also shows when the value is within one step of a limit (the next step
 *  would pass it), so a coarse slider never stops short without saying
 *  why. */
export function progressLimitNote(row, value, step = 0) {
  return progressStopNote(row, value, step) || laterDraftWarning(row, value);
}

const offGrid = (n, step) => Number.isFinite(n) && step > 1 && Math.round(n) % step !== 0;

/** The step for a progress slider (12/31/2026). Normally `preferred`
 *  (5 on the desktop); 1 when a limit set by another report, or the value
 *  itself, is not a multiple of it, so the slider can reach the exact
 *  limit (a ceiling of 6% is reachable, not stuck at 5%). */
export function progressSliderStep(row, value, preferred = 5) {
  const { floor, floorFrom, ceiling, ceilingFrom } = progressLimitsOf(row);
  const v = Number(value);
  if ((floorFrom && offGrid(floor, preferred))
      || (ceilingFrom && offGrid(ceiling, preferred))
      || offGrid(v, preferred)) return 1;
  return preferred;
}

/** Plain note for under the slider when it sits at (or within one step
 *  of) a limit, else "". */
function progressStopNote(row, value, step = 0) {
  const { floor, floorFrom, ceiling, ceilingFrom } = progressLimitsOf(row);
  const v = Number(value);
  const near = Number(step) > 0 ? Number(step) : 0;
  if (floorFrom && floor > 0 && (v <= floor || (near && v - near < floor))) {
    return `Can't go below ${floor}% — set on the ${reportDay(floorFrom)} report. Edit that report to lower it.`;
  }
  if (ceilingFrom && ceiling < 100 && (v >= ceiling || (near && v + near > ceiling))) {
    return `Can't go above ${ceiling}% — set on the ${reportDay(ceilingFrom)} report. Edit that report first to raise it here.`;
  }
  return "";
}

/** True when a failed request was refused by the progress lock. */
export function isProgressOutOfRange(err) {
  const d = err?.response?.data;
  return err?.response?.status === 422 && d && d.code === PROGRESS_OUT_OF_RANGE_CODE;
}

/** The server's plain message for that refusal. */
export function progressOutOfRangeMessage(err) {
  const d = err?.response?.data || {};
  return (typeof d.detail === "string" && d.detail)
    || "That progress is outside what the submitted reports allow.";
}
