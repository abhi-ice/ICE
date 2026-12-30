// Back-dated report, desktop guided view: the message shown after a
// progress save that only records history (a later report already set the
// activity's current progress).
//
// 12/30/2026 (regression 12/23, "two different 'later report' dates"): the
// message named the server's task_progress_kept_from (the LATEST later
// report that set progress) while the note under the slider names the later
// report that limits the slider (the lowest later percent, or a later draft
// that would go backwards). Both are later reports that set this activity's
// progress, so the message now names the same report the note does, and
// only falls back to the server's date when the row carries no later-report
// limit at all. One activity, one date.
import { reportDay, progressLimitsOf, laterDraftWarning } from "../../lib/progressLimits";

/** The later report's date (YYYY-MM-DD) the progress messages should name. */
export function laterReportFrom(row, value, serverKeptFrom) {
  const r = row || {};
  const { ceiling, ceilingFrom } = progressLimitsOf(r);
  const draftFrom = r.progress_later_draft_from || null;
  const v = Number(value);
  // The note under the slider names the ceiling report when the slider is
  // at the ceiling, otherwise the later draft when it warns about it.
  if (ceilingFrom && Number.isFinite(v) && v >= ceiling) return ceilingFrom;
  if (draftFrom && laterDraftWarning(r, v)) return draftFrom;
  return ceilingFrom || draftFrom || serverKeptFrom || null;
}

/** The plain message, or "" when the save was not history only. */
export function keptFromMessage(row, value, serverKeptFrom) {
  if (!serverKeptFrom) return "";
  const from = laterReportFrom(row, value, serverKeptFrom);
  return `A later report (${reportDay(from)}) already set this activity's progress; this report records history only.`;
}
