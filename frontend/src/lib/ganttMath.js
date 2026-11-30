// Look-ahead Gantt arithmetic (2026-11-30), kept apart from the page so it
// can be tested.
//
// Every date is a calendar day in the viewer's LOCAL time. Reading
// "YYYY-MM-DD" with `new Date(iso)` gives universal-time midnight, which is
// the previous evening in US time zones: bars were drawn one day early and
// a 2-day drag saved only 1 day. parseLocalDate avoids that.
import { parseLocalDate, localISODate } from "./dateUtil";

const DAY_MS = 86400000;

// Whole days from the window's first day (a local-midnight Date) to `iso`.
// Rounded, so a daylight-saving change inside the window (a 23- or 25-hour
// day) does not shift anything. Missing or malformed dates -> 0.
export function dayIndex(iso, windowStart) {
  const d = parseLocalDate(iso);
  if (!d) return 0;
  return Math.round((d.getTime() - windowStart.getTime()) / DAY_MS);
}

// `iso` moved by `delta` calendar days, as "YYYY-MM-DD" (local).
export function shiftIsoDate(iso, delta) {
  const d = parseLocalDate(iso);
  if (!d) return iso;
  d.setDate(d.getDate() + delta);
  return localISODate(d);
}

// Where to draw an activity's bar, in pixels from the left edge of the row
// (the activity-name column is `labelW` wide). Bars are clipped to the day
// columns: a bar that starts before the window starts at the first day
// column instead of covering the activity name, and one that runs past the
// window stops at the last column. Returns null when the bar is entirely
// outside the window. `clippedStart` / `clippedEnd` say which ends were cut.
export function barGeometry({ startIdx, finishIdx, totalDays, dayPx, labelW }) {
  const s = Math.min(startIdx, finishIdx);
  const f = Math.max(startIdx, finishIdx);
  if (f < 0 || s > totalDays - 1) return null;
  const from = Math.max(0, s);
  const to = Math.min(totalDays - 1, f);
  return {
    left: labelW + from * dayPx,
    width: (to - from + 1) * dayPx,
    clippedStart: s < 0,
    clippedEnd: f > totalDays - 1,
  };
}
