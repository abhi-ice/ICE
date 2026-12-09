// Small rules used by the daily report screens (desktop and phone), kept
// here so they can be tested on their own (drScreenRules.test.js).

/** True when an activity row moved forward TODAY: its end-of-day percent is
 *  above its start-of-day percent, or it was marked complete today (it was
 *  not already at 100% at the start of the day). An activity that is simply
 *  "in progress" from earlier days, with the slider left where it was, is
 *  not progress today (12/08/2026 finding 45: submit was refused with "No
 *  crew is listed, but activities show progress" for 63% -> 63%). */
export function rowShowsProgressToday(r) {
  if (!r) return false;
  const sod = Number(r.pct_complete_start_of_day ?? 0) || 0;
  const eod = r.pct_complete_end_of_day == null ? sod : (Number(r.pct_complete_end_of_day) || 0);
  if (eod > sod) return true;
  return r.status_at_end_of_day === "complete" && sod < 100;
}

/** Activity picker badge for one schedule activity, judged on the dates the
 *  picker SHOWS (the forecast when there is one, else the plan):
 *   "late"   - the shown finish is before the report date and the activity
 *              is not complete;
 *   "behind" - the shown dates are still ahead, but the forecast finish is
 *              later than the planned finish;
 *   null     - neither.
 *  (12/08/2026 finding 64: every item said "Late" next to future dates
 *  because the badge used the original planned finish.) */
export function pickerTimingBadge(task, reportDate) {
  if (!task) return null;
  const day = (v) => (v ? String(v).slice(0, 10) : "");
  const planned = day(task.planned_finish);
  const shown = day(task.projected_finish_date) || planned;
  const today = day(reportDate);
  const done = task.status === "complete" || Number(task.pct_complete || 0) >= 100;
  if (done) return null;
  if (shown && today && shown < today) return "late";
  if (planned && shown && shown > planned) return "behind";
  return null;
}

/** Plain message for a refused daily report create. The server's
 *  validation reply is a list or a "report_date: Value error, ..." text;
 *  people should never see that. */
export function reportCreateErrorText(err) {
  const resp = err?.response;
  const d = resp?.data?.detail;
  const text = Array.isArray(d)
    ? d.map((x) => `${x?.msg || ""} ${(x?.loc || []).join(".")}`).join(" ")
    : (typeof d === "string" ? d : (d?.message || ""));
  if (/future/i.test(text)) return "A daily report can't be dated more than one day ahead.";
  if (resp?.status === 422) return "That date can't be used for a daily report. Pick another date.";
  if (typeof d === "string" && d.length < 200 && !/</.test(d) && !/Value error|validation/i.test(d)) return d;
  return "The daily report couldn't be opened. Try again in a moment.";
}
