// Pure helpers (no network) for carrying yesterday's crews onto today's
// report on the phone. Reports start empty and the supervisor adds today's
// activities one at a time, so crews are carried per activity: the first
// time an activity shows up on today's report, the crews logged on it in
// the prior report are copied over once. The once-only marker is kept per
// report in localStorage as the list of activity (schedule task) ids that
// were already handled.

// Read the stored marker. Older builds stored one word for the whole
// report: "done" means crews were already carried (never carry again);
// "none" / "error" were set before any activity existed, so they count as
// nothing handled yet.
export function parseCarryGuard(raw) {
  if (!raw) return { all: false, tasks: [] };
  if (raw === "done") return { all: true, tasks: [] };
  try {
    const v = JSON.parse(raw);
    if (v && Array.isArray(v.tasks)) return { all: !!v.all, tasks: v.tasks.filter(Boolean).map(String) };
  } catch { /* old one-word value */ }
  return { all: false, tasks: [] };
}

export function stringifyCarryGuard(guard) {
  return JSON.stringify({ all: !!guard.all, tasks: [...new Set(guard.tasks || [])] });
}

// Which activities still need a carry-forward check, given today's
// activities (schedule task ids), today's crews and the marker.
// An activity that already has a crew today counts as handled.
export function tasksToCarry(todayTaskIds, todayPresence, guard) {
  if (guard.all) return [];
  const done = new Set(guard.tasks || []);
  const withCrew = new Set((todayPresence || []).map((p) => p && p.schedule_activity_id).filter(Boolean).map(String));
  return [...new Set((todayTaskIds || []).filter(Boolean).map(String))]
    .filter((t) => !done.has(t) && !withCrew.has(t));
}

// The prior report's crews to copy for these activities.
export function carryRowsFor(taskIds, priorPresence) {
  const want = new Set((taskIds || []).map(String));
  return (Array.isArray(priorPresence) ? priorPresence : [])
    .filter((p) => p && p.schedule_activity_id && want.has(String(p.schedule_activity_id)));
}

// Whole calendar days from `fromIso` to `toIso` (YYYY-MM-DD), or NaN.
export function dayGap(fromIso, toIso) {
  const dayNum = (iso) => {
    const [y, m, d] = String(iso || "").slice(0, 10).split("-").map(Number);
    return (y && m && d) ? Date.UTC(y, m - 1, d) / 86400000 : NaN;
  };
  return dayNum(toIso) - dayNum(fromIso);
}
