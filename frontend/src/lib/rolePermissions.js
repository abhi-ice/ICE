// Who may change what, and who may open the admin pages (2026-11-30).
//
// Mirrors the server checks (backend/auth.py, services/edit_permissions.py,
// services/project_access.py) so screens hide buttons the server would
// refuse anyway:
//   * field records (delays, safety events, quality issues, RFIs,
//     coordination items, deliveries, field issues, change orders): the roles
//     that may write daily reports (lib/drPermissions canWriteDailyReports);
//     the read-only viewer, submittal technician and scheduling engineer only
//     read them;
//   * deleting a field record: whoever logged it (or the author of the daily
//     report it is filed on), an admin or a project manager;
//   * the company subcontractor and supplier list, and a project's floors,
//     locations, drawings and specifications: admin, project manager (pm) or
//     project executive (px);
//   * anything else: every role except the read-only viewer;
//   * admin pages: see PAGE_RULES below.
import { canWriteDailyReports, useCurrentUser } from "./drPermissions";

const MANAGER_ROLES = new Set(["admin", "pm", "px"]);
const PRIVILEGED_ROLES = new Set(["admin", "pm"]);

export function roleOf(user) {
  return String(user?.role || "").trim().toLowerCase();
}

/** Admin, project manager or project executive. */
export function isManager(user) {
  return MANAGER_ROLES.has(roleOf(user));
}

/** May add or change field records (same roles as daily reports). */
export function canWriteFieldRecords(user) {
  return canWriteDailyReports(roleOf(user));
}

/** The read-only viewer, who may change nothing. */
export function isReadOnlyRole(user) {
  return roleOf(user) === "viewer";
}

/** An admin with access to every project (the company-wide admin pages). */
export function isFullAdmin(user) {
  return roleOf(user) === "admin" && String(user?.access_scope || "all").toLowerCase() !== "assigned";
}

// Fields that record who logged a record (they differ by record type).
const CREATOR_FIELDS = ["reported_by", "created_by", "created_by_user_id", "opened_by"]; // opened_by: field issues

/** May the user delete this field record? `reportAuthorId` is optional: the
 *  author of the daily report the record is filed on, when the page knows. */
export function canDeleteFieldRecord(row, user, reportAuthorId = null) {
  if (!canWriteFieldRecords(user)) return false;
  if (MANAGER_ROLES.has(roleOf(user))) return true;
  const me = user?.id;
  if (!me) return false;
  if (CREATOR_FIELDS.some((k) => row?.[k] === me)) return true;
  return !!reportAuthorId && reportAuthorId === me;
}

/** Delete on the company subcontractor / supplier list: admin or project
 *  manager only (the server's rule). */
export function canDeleteCompanyListEntry(user) {
  return PRIVILEGED_ROLES.has(roleOf(user));
}

// Pages only some roles can use. Anyone else gets the message instead of a
// page that quietly shows nothing (or a red error), and the menu hides them.
export const PAGE_RULES = {
  "/audit-log": { allow: isFullAdmin, message: "Only admins can see this page." },
  "/compliance": { allow: isFullAdmin, message: "Only admins can see this page." },
  "/settings": { allow: isFullAdmin, message: "Only admins can see this page." },
  "/project-access": {
    allow: (u) => PRIVILEGED_ROLES.has(roleOf(u)),
    message: "Only admins and project managers can see this page.",
  },
  "/schedule-review": {
    allow: (u) => ["admin", "pm", "pe", "scheduling_engineer"].includes(roleOf(u)),
    message: "Only admins, project managers, professional engineers and scheduling engineers can see this page.",
  },
};

/** May this user open the page at `path`? Pages without a rule: yes. */
export function canSeePage(path, user) {
  const rule = PAGE_RULES[path];
  return !rule || !!rule.allow(user);
}

export function pageAccessMessage(path) {
  return PAGE_RULES[path]?.message || "You don't have access to this page.";
}

/** The signed-in user's record permissions, re-read when the role changes. */
export function useRolePermissions() {
  const user = useCurrentUser();
  return {
    user,
    isManager: isManager(user),
    isReadOnly: isReadOnlyRole(user),
    canWriteFieldRecords: canWriteFieldRecords(user),
    canDeleteFieldRecord: (row, reportAuthorId) => canDeleteFieldRecord(row, user, reportAuthorId),
    canDeleteCompanyListEntry: canDeleteCompanyListEntry(user),
  };
}
