// Date helpers — keep "today" in the user's local timezone.
//
// `new Date().toISOString().slice(0, 10)` returns the UTC calendar date.
// At ~8 PM Eastern that's already tomorrow's UTC date, so resolved_date
// fields filled from this default ended up one day ahead of what the
// user typed. Use `localTodayISO()` instead — it formats the local date
// from the user's wall clock.
export function localTodayISO() {
  const d = new Date();
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

// Tomorrow's local date (YYYY-MM-DD): the latest date a daily report may
// be started for (the server refuses anything later).
export function localTomorrowISO() {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  return localISODate(d);
}

// Default "when" (YYYY-MM-DDTHH:MM, for a datetime-local input) for
// something logged on a daily report: the report's own date at the current
// time of day, so a back-dated report doesn't record today (2026-11-30).
// Falls back to today when no report date is known.
export function whenOnReportDay(reportDate, now = new Date()) {
  const day = /^\d{4}-\d{2}-\d{2}$/.test(String(reportDate || "").slice(0, 10))
    ? String(reportDate).slice(0, 10) : localISODate(now);
  const hh = String(now.getHours()).padStart(2, "0");
  const mm = String(now.getMinutes()).padStart(2, "0");
  return `${day}T${hh}:${mm}`;
}

// Same idea for an arbitrary Date object — local YYYY-MM-DD, not UTC.
export function localISODate(d) {
  if (!(d instanceof Date)) return "";
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

// The reverse: "YYYY-MM-DD" (or a longer ISO string) -> a Date at LOCAL
// midnight of that calendar day (2026-11-30). `new Date("2026-12-02")` is
// read as midnight in universal time, which is still 12/01 in every US time
// zone, so anything that counted days from it landed one day early.
// Returns null for empty or malformed input.
export function parseLocalDate(iso) {
  if (!iso) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso));
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isNaN(d.getTime()) ? null : d;
}

// CPM Part F (2026-05-15) -- single display-format point for date
// columns app-wide. Every visible date string (Tasks, Lookahead,
// Daily Reports, RFIs, Deliveries, Delays, QC, Safety, Photos,
// Weekly Reports, Approvals, Drawings, Dashboard) routes through
// this one helper so the format can be flipped in one place.
//
// CPM Part G (2026-05-15) -- format flipped from ISO pass-through
// to MM/DD/YYYY (US construction industry convention; matches the
// hand-written display format on field forms, RFI letterhead, and
// daily-report PDFs). STORAGE LAYER unchanged: every Mongo write,
// API payload, CSV export, and <input type="date"> still uses
// ISO YYYY-MM-DD; this helper is display-only.
//
// Input contract:
//     YYYY-MM-DD             -> MM/DD/YYYY
//     YYYY-MM-DDTHH:MM:SS    -> MM/DD/YYYY (time portion discarded)
//     null / "" / undefined  -> "—" (em-dash)
//     unrecognized format    -> pass-through (defense-in-depth so
//                                a future date column with an
//                                already-formatted string doesn't
//                                render as "—" or break)
//
// Output is intentionally a fixed-length 10-char string so it
// aligns in tabular-num columns (Tasks page Impacted Start /
// Finish, Lookahead Plan start / Plan finish, etc.). 4-digit year
// per the updated Part G spec (not 2-digit "YY") -- a 10-char
// MM/DD/YYYY string still fits the existing column widths and
// avoids the 19xx/20xx ambiguity that 2-digit years introduce.
export function formatDateDisplay(iso) {
  if (!iso) return "—";
  // Take the first 10 chars in case the input is an ISO datetime
  // string with a time portion (e.g., "2026-05-15T13:00:00Z").
  const s = String(iso).slice(0, 10);
  // Strict YYYY-MM-DD shape. Anything else falls through untouched
  // (defensive -- a caller that already passes "05/15/2026" shouldn't
  // get "—").
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return s;
  const [, yyyy, mm, dd] = m;
  return `${mm}/${dd}/${yyyy}`;
}

// Date and time for display (2026-11-30): "MM/DD/YYYY h:mm AM".
//   "2026-11-24T14:30"            -> "11/24/2026 2:30 PM" (a local time as typed)
//   "2026-11-24T19:30:00+00:00"   -> shown in the viewer's local time
//   "2026-11-24" (no time)        -> "11/24/2026"
//   null / ""                     -> "—"
export function formatDateTimeDisplay(v) {
  if (!v) return "—";
  const s = String(v);
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/.exec(s);
  if (!m) return formatDateDisplay(s);
  let y = m[1], mo = m[2], d = m[3], h = Number(m[4]), mi = m[5];
  if (/(Z|[+-]\d{2}:?\d{2})$/.test(s)) {
    const dt = new Date(s);
    if (!Number.isNaN(dt.getTime())) {
      y = String(dt.getFullYear());
      mo = String(dt.getMonth() + 1).padStart(2, "0");
      d = String(dt.getDate()).padStart(2, "0");
      h = dt.getHours();
      mi = String(dt.getMinutes()).padStart(2, "0");
    }
  }
  const ampm = h >= 12 ? "PM" : "AM";
  const h12 = h % 12 || 12;
  return `${mo}/${d}/${y} ${h12}:${mi} ${ampm}`;
}

// CPM Part A frontend follow-up (2026-05-15) -- predecessor display
// formatter. Migration 018 (Part A) converted tasks.predecessors from
// a List[str] of bare activity codes ("1.5") to a List[Dict] with
// the shape {code, type, lag_days} so PDM relationships (FS / SS /
// FF / SF) and lag/lead can be stored. The frontend now receives
// EITHER shape:
//
//     bare string         -- legacy task that has not been touched
//                            since pre-018 OR a brand-new task whose
//                            edit-form save flow split a comma-
//                            separated input back into bare strings
//     dict { code, type, lag_days }
//                         -- post-018 canonical shape
//
// Without this helper, the Tasks page / ScheduleProposals diff
// rendered dict entries as "[object Object]" via the bare
// .join(", ") on a List[Dict]. This helper is DISPLAY-ONLY -- it
// does not parse back to dict on save, so any edit-form input that
// uses formatPredecessors to PRE-FILL the input would lose dict
// info on round-trip. Display-only call sites (table columns, diff
// renderers) are safe.
//
// Format contract (5 cases per Part-A frontend spec):
//
//     "1.5"                                   -> "1.5"
//     {code:"1.5", type:"FS", lag_days:0}     -> "1.5"
//     {code:"22",  type:"FS", lag_days:-3}    -> "22FS-3d"
//     {code:"13",  type:"SS", lag_days:2}     -> "13SS+2d"
//     {code:"5",   type:"FF", lag_days:7}     -> "5FF+7d"
//
// FS+0 entries collapse to bare code (matches the legacy display).
// Non-FS or non-zero-lag entries render the full {code}{type}{sign}{lag}d
// shorthand familiar from MS Project / Primavera P6.
export function formatPredecessor(p) {
  if (typeof p === "string") return p;        // legacy bare string
  if (!p || typeof p !== "object") return ""; // null / undefined / weird
  const code = p.code || "";
  const type = p.type || "FS";
  const lag = p.lag_days || 0;
  if (type === "FS" && lag === 0) return code; // common case
  const sign = lag >= 0 ? "+" : "";
  return `${code}${type}${sign}${lag}d`;
}

export function formatPredecessors(preds) {
  if (!Array.isArray(preds)) return "—";
  if (preds.length === 0) return "—";
  return preds.map(formatPredecessor).join(", ");
}


// CPM Step 1 (2026-05-17) -- federal-holiday calendar, JS MIRROR of
// backend/services/working_days.py::FEDERAL_HOLIDAYS. MUST be kept
// in sync with that set. Observed dates (a Saturday holiday observes
// on the preceding Friday, a Sunday holiday on the following Monday).
// Stored as "YYYY-MM-DD" strings for O(1) membership from a Date.
// Range 2025-2028; outside that, weekends still skip but the holiday
// filter is inert (graceful degradation -- same as the backend).
const FEDERAL_HOLIDAYS = new Set([
  // 2025
  "2025-01-01", "2025-01-20", "2025-02-17", "2025-05-26", "2025-06-19",
  "2025-07-04", "2025-09-01", "2025-10-13", "2025-11-11", "2025-11-27",
  "2025-12-25",
  // 2026
  "2026-01-01", "2026-01-19", "2026-02-16", "2026-05-25", "2026-06-19",
  "2026-07-03", "2026-09-07", "2026-10-12", "2026-11-11", "2026-11-26",
  "2026-12-25",
  // 2027
  "2027-01-01", "2027-01-18", "2027-02-15", "2027-05-31", "2027-06-18",
  "2027-07-05", "2027-09-06", "2027-10-11", "2027-11-11", "2027-11-25",
  "2027-12-24", "2027-12-31",
  // 2028
  "2028-01-17", "2028-02-21", "2028-05-29", "2028-06-19", "2028-07-04",
  "2028-09-04", "2028-10-09", "2028-11-10", "2028-11-23", "2028-12-25",
]);

// Local YYYY-MM-DD string for a Date (uses the Date's local fields,
// matching how the Date objects below are constructed at T00:00:00).
function _isoKey(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${dd}`;
}

// CPM Bug 3.B (2026-05-16) -- working-day helpers, JS mirror of
// backend/services/working_days.py. Slip / float scalars must be
// WORKING-DAY counts, consistent with the working-day Impacted dates
// (Part L) and the working-day impact values supers enter.
//
// CPM Step 1 (2026-05-17) -- now also FEDERAL-HOLIDAY-AWARE: a
// business day is Mon-Fri AND not a federal holiday. This keeps the
// frontend Slip computation in sync with the holiday-aware backend.
//
// JS Date.getDay(): Sun=0, Mon=1, ..., Fri=5, Sat=6.
export function isBusinessDay(d) {
  const wd = d.getDay();
  if (wd < 1 || wd > 5) return false;       // weekend
  return !FEDERAL_HOLIDAYS.has(_isoKey(d));  // federal holiday
}

// Count of working days from `startIso` (inclusive) to `endIso`
// (exclusive). Negative when end < start. Mirrors the Python
// working_days_between() semantics exactly:
//   between(Mon, Mon)      == 0
//   between(Mon, Tue)      == 1   (Mon is the only WD in range)
//   between(Fri, next Mon) == 1   (Fri only; Sat/Sun skipped)
//   between(Mon, next Mon) == 5   (Mon..Fri)
// Defensive: parse failure / missing input -> 0.
export function workingDaysBetween(startIso, endIso) {
  if (!startIso || !endIso) return 0;
  try {
    const start = new Date(String(startIso).slice(0, 10) + "T00:00:00");
    const end = new Date(String(endIso).slice(0, 10) + "T00:00:00");
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
      return 0;
    }
    if (start > end) {
      return -workingDaysBetween(endIso, startIso);
    }
    let count = 0;
    const cur = new Date(start);
    while (cur < end) {
      if (isBusinessDay(cur)) count += 1;
      cur.setDate(cur.getDate() + 1);
    }
    return count;
  } catch {
    return 0;
  }
}

// CPM Part F (2026-05-15) -- slip between planned_finish and
// projected_finish_date.
//
// CPM Bug 3.B (2026-05-16) -- slip is now a WORKING-DAY count, not
// calendar. Pre-Bug-3.B this returned (projected - planned) in
// whole calendar days, so a 5-working-day delay whose Impacted
// Finish landed the following Friday showed Slip "+7" -- two
// phantom weekend days the super never entered. Now slip ==
// working_days_between(planned_finish, projected_finish), which
// equals the working-day impact the super logged.
//
// Returns 0 when either input is missing OR when the projection
// equals planned (no slip) OR when the projection is BEFORE planned
// (acceleration -- not a slip). Callers render "—" when this
// returns 0 and "+N" when > 0. Defensive: parse error -> 0.
export function slipDays(plannedIso, projectedIso) {
  if (!plannedIso || !projectedIso) return 0;
  const diff = workingDaysBetween(plannedIso, projectedIso);
  return diff > 0 ? diff : 0;
}

// Slip for a task row. The server stores slip_days next to the
// projected dates, counted on the project's own calendar (its holidays
// and no-work days). The browser only knows the federal holidays, so a
// project holiday inside the slip window would show one day too many.
// Use the stored number when the row has a projected finish; recompute
// only when an older row has no stored value.
export function taskSlipDays(t) {
  if (!t || !t.planned_finish || !t.projected_finish_date) return 0;
  const stored = t.slip_days;
  if (typeof stored === "number" && Number.isFinite(stored)) {
    return stored > 0 ? Math.round(stored) : 0;
  }
  return slipDays(t.planned_finish, t.projected_finish_date);
}
