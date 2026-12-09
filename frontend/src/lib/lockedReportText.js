// Plain-language messages for changing a daily report that is already
// submitted or approved (regression 12/08/2026 #17, #31, #97).
//
// Since 12/09/2026 every role that writes daily reports (admin, project
// manager, project executive, superintendent, project engineer, foreman)
// can change any report on its project at any time. A submitted or
// approved report only asks for a reason. These strings say exactly that:
// no time window, no "author only", no acronyms.

export const LOCKED_REASON_MIN = 10;

/** Why the save button is off / the toast when the reason is too short. */
export function lockedReasonText(min = LOCKED_REASON_MIN, extra = "") {
  const base = `This report is already submitted. Type a reason of at least ${min} characters.`;
  return extra ? `${base} ${extra}` : base;
}

/** Added to lockedReasonText when only a status change is exempt. */
export const STATUS_ONLY_NO_REASON = "Changing only the status does not need a reason.";
/** Same, for coordination events whose "status" is the outcome. */
export const OUTCOME_ONLY_NO_REASON = "Changing only the outcome does not need a reason.";

/** Banner shown above the edit form for an item on a submitted report. */
export const LOCKED_EDIT_BANNER =
  "This report is already submitted. Anyone who writes daily reports on this "
  + "project can still change it, with a reason. The report keeps its status "
  + "and the change is kept in the report's history. To add something that was "
  + "missed (a delay, RFI, quality or safety item, delivery, photo or activity "
  + "row), use the add button on that section.";

/** Description on the Edit requests page. */
export const EDIT_REQUESTS_PAGE_TEXT =
  "Anyone who writes daily reports can change any report on their project at "
  + "any time, with a reason, so new requests are rarely needed. Approving a "
  + "request records it.";

/** Toast after approving an edit request. */
export const EDIT_REQUEST_APPROVED_TEXT = "Request approved and recorded.";
