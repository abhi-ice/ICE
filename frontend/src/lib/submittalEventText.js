// Plain wording for submittal review events (regression 12/31/2026).
//
// The server stores event types and statuses as codes, and older
// automatic notes were written in developer form, for example
//   "Status transition via PATCH /submittals/9d564cc5: not_yet_submitted -> closed".
// Stored data is never changed; these helpers only reword on display.
// Notes typed by people (and anything we do not recognise) are shown
// as they are.

import { formatDateDisplay, formatDateTimeDisplay } from "./dateUtil";

const STATUS_LABELS = {
  not_yet_submitted: "Not yet submitted",
  submitted: "Submitted",
  in_review: "In review",
  approved: "Approved",
  approved_as_noted: "Approved as noted",
  rejected: "Rejected",
  revise_resubmit: "Revise and resubmit",
  closed: "Closed",
};

const EVENT_TYPE_LABELS = {
  submitted_to_ae: "Sent to architect/engineer",
  ae_review_started: "Architect/engineer review started",
  ae_review_completed: "Architect/engineer review completed",
  forwarded_to_sub: "Forwarded to subcontractor",
  returned_from_sub: "Returned by subcontractor",
  sla_breached: "Review deadline passed",
  supplement_filed: "Supplement filed",
  approved: "Approved",
  approved_as_noted: "Approved as noted",
  rejected: "Rejected",
  revise_resubmit: "Revise and resubmit",
  closed: "Closed",
};

// Submittal type codes -> plain labels (regression 12/31/2026: the Type
// list read "o m manual", "mock up"). Stored values are unchanged.
const TYPE_LABELS = {
  product_data: "Product data",
  shop_drawing: "Shop drawing",
  sample: "Sample",
  mock_up: "Mock-up",
  certifications: "Certifications",
  test_reports: "Test reports",
  o_m_manual: "Operation and maintenance manual",
  as_built: "As-built",
  closeout: "Closeout",
  other: "Other",
};

function humanizeCode(code) {
  const s = String(code ?? "").trim().replace(/_/g, " ");
  if (!s) return "";
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** "in_review" -> "In review"; unknown codes become sentence case. */
export function submittalStatusLabel(code) {
  if (code == null || code === "") return "";
  return STATUS_LABELS[code] || humanizeCode(code);
}

/** "o_m_manual" -> "Operation and maintenance manual"; unknown codes
 *  become sentence case. */
export function submittalTypeLabel(code) {
  if (code == null || code === "") return "";
  return TYPE_LABELS[code] || humanizeCode(code);
}

/** "ae_review_started" -> "Architect/engineer review started". */
export function reviewEventTypeLabel(code) {
  if (code == null || code === "") return "";
  return EVENT_TYPE_LABELS[code] || humanizeCode(code);
}

const TRANSITION_RE =
  /^\s*Status transition via [A-Z]+ \/\S*:\s*([a-z0-9_]*)\s*->\s*([a-z0-9_]+)\s*$/;
const PAUSED_RE = /^\s*SLA paused:\s*([\s\S]*)$/;
const BREACH_RE =
  /^\s*Auto-detected breach at (\S+?);?\s+overdue by (\d+) day\(s\)\s*$/;

/** The date of a stored time, read the same way as the event's own time
 *  (reviewEventWhen): a time with a zone ("2026-12-19T00:44:00+00:00") is
 *  shown on the viewer's local date, so the note and the event time never
 *  disagree (regression 12/31/2026: 7:44 PM on 12/18 in New York was
 *  written as 12/19 in the note). A plain date is shown as it is. */
export function noteDateDisplay(value) {
  const full = formatDateTimeDisplay(value);
  const m = /^(\d{2}\/\d{2}\/\d{4})(?:\s|$)/.exec(full);
  return m ? m[1] : formatDateDisplay(value);
}

/** Reword an event note for display. Old automatic notes become plain
 *  sentences; everything else is returned unchanged. */
export function reviewEventNoteText(note) {
  if (note == null) return "";
  const s = String(note);
  let m = TRANSITION_RE.exec(s);
  if (m) {
    const before = submittalStatusLabel(m[1]);
    const after = submittalStatusLabel(m[2]);
    return before
      ? `Status changed from ${before} to ${after}`
      : `Status changed to ${after}`;
  }
  m = PAUSED_RE.exec(s);
  if (m) {
    const reason = m[1].trim();
    return reason ? `Review clock paused: ${reason}` : "Review clock paused";
  }
  m = BREACH_RE.exec(s);
  if (m) {
    const when = noteDateDisplay(m[1]);
    const n = Number(m[2]);
    // Whole days only: a breach found within the first day is stored as
    // "0 day(s)", which read as "overdue by 0 days" (regression 12/31/2026).
    const overdue = n > 0
      ? `overdue by ${n} ${n === 1 ? "day" : "days"}`
      : "less than a day overdue";
    return `Found past the review deadline on ${when}; ${overdue}`;
  }
  return s;
}

/** "Δ 3d cal / 2wd" -> "3 calendar days, 2 working days". */
export function elapsedDaysText(calendarDays, workingDays) {
  if (calendarDays == null) return "";
  const c = Number(calendarDays) || 0;
  const w = Number(workingDays ?? 0) || 0;
  return `${c} calendar ${c === 1 ? "day" : "days"}, ${w} working ${w === 1 ? "day" : "days"}`;
}

/** Event time as MM/DD/YYYY h:mm AM. */
export function reviewEventWhen(performedAt) {
  return formatDateTimeDisplay(performedAt);
}
