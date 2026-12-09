// Who may change daily reports (2026-11-16).
//
// Mirrors backend/auth.py role_can_write_field_events: admin, project
// manager (pm), project executive (px), superintendent (super),
// professional engineer (pe) and foreman may change daily reports and
// everything filed on them. Viewer, submittal technician and scheduling
// engineer can open and read reports but not change them; the server
// refuses their saves with 403 and code "role_read_only". The screens use
// this to hide or disable the edit controls up front.
//
// Report ownership (12/09/2026): every role that may write daily reports
// (admin, pm, px, super, pe, foreman) may change ANY daily report on a
// project they can open - a draft, a submitted or an approved report, of any
// age - fully. There is no author-only rule and no edit window. A submitted
// or approved report still needs one short reason (10 to 500 characters),
// stays submitted / approved, and every change is logged to its history.
// Deleting a whole submitted or approved report stays with an admin or
// project manager.
//
// The role is read from the copy of the user saved on this device. lib/api.js
// refreshes that copy from /auth/me on load, on focus, on reconnect and when
// a save is refused with "role_read_only", and fires USER_CHANGED_EVENT, so
// a role change shows without signing out (useDailyReportPermissions).
import { useEffect, useState } from "react";
import { getUser, USER_CHANGED_EVENT } from "./auth";
import { formatDateDisplay } from "./dateUtil";

const DR_WRITER_ROLES = new Set(["admin", "pm", "px", "super", "pe", "foreman"]);
const PRIVILEGED_ROLES = new Set(["admin", "pm"]);
const LOCKED_STATUSES = new Set(["submitted", "approved"]);

export const DR_VIEW_ONLY_TEXT = "View only — your role can't change daily reports.";

/** Shown if the server ever answers "edit_request_required" (it no longer
 *  does since 12/07/2026: the author may change their own report at any
 *  time, with a reason). */
export const EDIT_REQUEST_NEEDED_TEXT =
  "You can't change this report right now. Ask an admin or project manager to approve an edit request.";

/** Banner text for a draft someone else started. */
export function notAuthorText(name) {
  const who = name ? `Started by ${name}` : "Started by someone else";
  return `${who} — only they, an admin or a project manager can change it.`;
}

/** Banner text for a submitted or approved report someone else submitted. */
export function notSubmitterText(name, status) {
  const verb = status === "approved" ? "Approved report" : "Submitted report";
  const who = name ? `${verb}, submitted by ${name}` : `${verb}, submitted by someone else`;
  return `${who} — only they, an admin or a project manager can change it.`;
}

function roleOf(user) {
  return String(user?.role || "").trim().toLowerCase();
}

function currentUser() {
  try { return getUser(); } catch { return null; }
}

export function canWriteDailyReports(role) {
  return DR_WRITER_ROLES.has(String(role || "").trim().toLowerCase());
}

/** True when the signed-in user may only read daily reports. */
export function isDailyReportViewOnly(user = currentUser()) {
  return !canWriteDailyReports(roleOf(user));
}

/** Who started the report (prepared_by, or created_by on older reports). */
export function reportAuthorIds(report) {
  return [report?.prepared_by, report?.created_by].filter(Boolean);
}

/** May the user change this report while it is a draft? Every daily
 *  report writer may (12/09/2026: no author-only rule). */
export function canChangeDraft(report, user = currentUser()) {
  if (!report || LOCKED_STATUSES.has(report.status)) return true;
  return canWriteDailyReports(roleOf(user));
}

/** May the user change this report once it is submitted or approved?
 *  Every daily report writer may, at any time, with a reason (12/09/2026:
 *  no author-only rule, no age limit). Always true for a draft
 *  (canChangeDraft decides those). */
export function canChangeLockedReport(report, user = currentUser()) {
  if (!report || !LOCKED_STATUSES.has(report.status)) return true;
  return canWriteDailyReports(roleOf(user));
}

/** Plain text for the "Changed after approval" note (12/08/2026). The
 *  author may change an approved report (with a reason) and it stays
 *  approved; the server sends a summary from the audit log
 *  (bundle.changed_after_approval). Shown to everyone who may change it. Returns null when there is nothing to show or the user may not
 *  see it. */
export function changedAfterApprovalText(summary, report, user = currentUser()) {
  if (!summary || !summary.count || !report || report.status !== "approved") return null;
  if (!canChangeLockedReport(report, user)) return null;
  const n = Number(summary.count) || 0;
  const parts = [`${n} change${n === 1 ? "" : "s"} since it was approved`];
  if (summary.last_changed_at) {
    const who = summary.last_changed_by_name ? ` by ${summary.last_changed_by_name}` : "";
    parts.push(`last on ${localDateText(summary.last_changed_at)}${who}`);
  }
  let text = `Changed after approval: ${parts.join(", ")}.`;
  if (summary.last_reason) text += ` Reason: ${summary.last_reason}`;
  return text;
}

/** MM/DD/YYYY of a stored timestamp, on the viewer's own calendar day: the
 *  audit log stores UTC, so a change made at 8:30 PM Eastern is stored as
 *  the next day and must not be shown as that day. A plain date
 *  (YYYY-MM-DD, no time) is shown as is. */
export function localDateText(iso) {
  if (!iso) return "";
  const s = String(iso);
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return formatDateDisplay(s);
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return formatDateDisplay(s);
  const p = (n) => String(n).padStart(2, "0");
  return `${p(d.getMonth() + 1)}/${p(d.getDate())}/${d.getFullYear()}`;
}

/** How a record filed on `report` is removed (12/08/2026): "plain" on a
 *  draft (or no report), "reason" on a submitted / approved report the user
 *  may change (the server needs a reason), "refuse" when they may not. */
export function lockedDeleteMode(report, user = currentUser()) {
  if (!report || !LOCKED_STATUSES.has(report.status)) return "plain";
  return canChangeLockedReport(report, user) ? "reason" : "refuse";
}

export const LOCKED_CHANGE_REFUSED_TEXT =
  "Your role can't change daily reports.";

/** The message for a save refused on a submitted or approved report,
 *  in plain words (never a developer error). */
export function lockedSaveErrorText(e, what = "This change") {
  const status = e?.response?.status;
  const d = e?.response?.data?.detail;
  const plain = (x) => typeof x === "string" && x.length > 0 && x.length < 240 && !/</.test(x);
  if (status === 403) {
    return plain(d) ? d : "You don't have permission to change this report.";
  }
  if (status === 422 && plain(d)) return `${what} wasn't saved: ${d}`;
  if (plain(d)) return `${what} wasn't saved: ${d}`;
  if (plain(d?.message)) return `${what} wasn't saved: ${d.message}`;
  if (status === 422 || (status >= 400 && status < 500)) {
    // A field check refused it (for example a reason over 500 characters):
    // trying again as is will not help.
    return `${what} wasn't saved: please check the reason (10 to 500 characters) and the values entered.`;
  }
  return `${what} wasn't saved. Please try again in a moment.`;
}

/** May the user approve submitted reports? Admin or project manager only,
 *  the same rule the server applies. */
export function canApproveReports(user = currentUser()) {
  return PRIVILEGED_ROLES.has(roleOf(user));
}

/** May the user delete this report? Mirrors backend ensure_can_delete_report:
 *  submitted or approved - admin or project manager only. Draft - its author
 *  (or any writer when no author is recorded), an admin or a project
 *  manager. Changing a report is open to every writer; throwing away someone
 *  else's report is not. */
export function canDeleteReport(report, user = currentUser()) {
  if (!canWriteDailyReports(roleOf(user))) return false;
  if (PRIVILEGED_ROLES.has(roleOf(user))) return true;
  if (report && LOCKED_STATUSES.has(report.status)) return false;
  const authors = reportAuthorIds(report);
  if (!authors.length) return true;
  return !!user?.id && authors.includes(user.id);
}

/** The signed-in user, re-read whenever lib/api.js refreshes it. */
export function useCurrentUser() {
  const [user, setUser] = useState(currentUser);
  useEffect(() => {
    const onChange = () => setUser(currentUser());
    try { window.addEventListener(USER_CHANGED_EVENT, onChange); } catch { /* non-window env */ }
    return () => { try { window.removeEventListener(USER_CHANGED_EVENT, onChange); } catch { /* ignore */ } };
  }, []);
  return user;
}

/**
 * What the signed-in user may do on a report screen.
 *  viewOnly    - every edit control hidden or disabled (a read-only role
 *                only; since 12/09/2026 every writer may change every
 *                report, so authorship never makes a report view only).
 *  roleViewOnly- same as viewOnly.
 *  notAuthor / notSubmitter - always false; kept so older screens that
 *                read them keep working.
 *  canApprove  - whether to offer Approve (admin or project manager).
 *  bannerText  - plain text for the view-only banner (null when editable).
 *  canDelete   - whether to show Delete report.
 */
export function reportPermissions(report, user) {
  const roleViewOnly = isDailyReportViewOnly(user);
  return {
    user,
    roleViewOnly,
    notAuthor: false,
    notSubmitter: false,
    viewOnly: roleViewOnly,
    bannerText: roleViewOnly ? DR_VIEW_ONLY_TEXT : null,
    canApprove: canApproveReports(user),
    canDelete: !!report && canDeleteReport(report, user),
  };
}

export function useDailyReportPermissions(report) {
  const user = useCurrentUser();
  return reportPermissions(report, user);
}
