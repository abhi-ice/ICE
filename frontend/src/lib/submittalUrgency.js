// 2026-11-30: a finished submittal (approved, approved as noted, rejected
// or closed) or a superseded one has nothing left to approve, so it is never
// shown as urgent, even when its stored flag is older than that rule.
// Mirrors backend services/submittal_sla.py is_urgent.
const URGENCY_DONE_STATUSES = new Set(["approved", "approved_as_noted", "rejected", "closed"]);

export function isUrgentSubmittal(s) {
  return !!s?.urgency_flag && !URGENCY_DONE_STATUSES.has(s.status) && !s.superseded_by;
}
