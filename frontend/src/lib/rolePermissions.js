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

/** Create a project or change its settings: admin or project manager
 *  (backend projects_router create_project / update_project use
 *  can_manage_project_members). */
export function canManageProjects(user) {
  return PRIVILEGED_ROLES.has(roleOf(user));
}

/** Delete a project: admin only (backend delete_project). */
export function canDeleteProject(user) {
  return roleOf(user) === "admin";
}

/** Invite new people to the company (Team page): an admin with access to
 *  every project (backend require_full_admin). */
export function canInviteTeammates(user) {
  return isFullAdmin(user);
}

/** The "before you switch it on" per-project access report: an admin with
 *  access to every project (backend project_access_report). */
export function canSeeAccessReport(user) {
  return isFullAdmin(user);
}

// Page actions the server limits by role (regression 12/23 and 12/30/2026:
// these buttons were shown to every role and the server then refused them).
// Each one mirrors the server check named beside it.

/** Generate a time impact analysis: every role but the viewer
 *  (backend tia_router kick_off_generation, ensure_not_read_only). */
export function canGenerateTimeImpactAnalysis(user) {
  return !isReadOnlyRole(user);
}

/** Ask for recovery suggestions: every role but the viewer
 *  (backend system_router ai_recovery, ensure_not_read_only). */
export function canAskRecoverySuggestions(user) {
  return !isReadOnlyRole(user);
}

/** Apply a recovery suggestion to the schedule: the roles that may change
 *  the schedule (backend iter6_router apply_recovery,
 *  auth.role_can_write_schedule). */
export function canApplyRecoverySuggestion(user) {
  return ["admin", "pm", "pe", "scheduling_engineer"].includes(roleOf(user));
}

/** Add a knowledge base entry: every role but the viewer
 *  (backend iter7_router kb_create, ensure_not_read_only). */
export function canAddKnowledgeBaseEntry(user) {
  return !isReadOnlyRole(user);
}

/** Bring past records into the knowledge base: admin, project manager or
 *  project executive (backend iter7_router kb_ingest_historical,
 *  role_required(["pm", "px"]) which always lets an admin through). */
export function canImportKnowledgeBaseHistory(user) {
  return isManager(user);
}

/** Change a project's master doc: admin, project manager or project
 *  executive (backend iter7_router upsert_master_doc, ensure_manager). */
export function canEditMasterDoc(user) {
  return isManager(user);
}

/** Export the photo evidence pack: admin or project manager only
 *  (backend exhibit_exports_router _ROLE_EXPORT). */
export function canExportEvidencePack(user) {
  return PRIVILEGED_ROLES.has(roleOf(user));
}

/** May the user add, remove or change the members of one project? Mirrors
 *  backend project_members_router._enforce_manage: an all-projects admin
 *  always; an admin limited to specific projects when assigned to this one;
 *  a project manager only when they are the project manager on this one.
 *  `members` is the project's member list (rows with user_id and
 *  role_on_project). */
export function canManageMembersOf(user, members) {
  const role = roleOf(user);
  if (!PRIVILEGED_ROLES.has(role)) return false;
  if (isFullAdmin(user)) return true;
  const me = user?.id;
  if (!me) return false;
  const mine = (Array.isArray(members) ? members : []).filter((m) => m?.user_id === me);
  if (role === "admin") return mine.length > 0;
  return mine.some((m) => String(m?.role_on_project || "").toLowerCase() === "pm");
}

// Plain names for role codes, for anywhere a role is shown to people.
export const ROLE_NAMES = {
  admin: "Admin",
  pm: "Project manager",
  px: "Project executive",
  super: "Superintendent",
  foreman: "Foreman",
  pe: "Professional engineer",
  viewer: "Viewer",
  submittal_tech: "Submittal technician",
  scheduling_engineer: "Scheduling engineer",
};

/** The plain name for a role code ("submittal_tech" -> "Submittal
 *  technician"). An unknown code is shown with its underscores as spaces. */
export function roleName(role) {
  const key = String(role || "").trim().toLowerCase();
  if (!key) return "";
  if (ROLE_NAMES[key]) return ROLE_NAMES[key];
  const words = key.replace(/[_-]+/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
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
    canManageProjects: canManageProjects(user),
    canDeleteProject: canDeleteProject(user),
    canGenerateTimeImpactAnalysis: canGenerateTimeImpactAnalysis(user),
    canAskRecoverySuggestions: canAskRecoverySuggestions(user),
    canApplyRecoverySuggestion: canApplyRecoverySuggestion(user),
    canAddKnowledgeBaseEntry: canAddKnowledgeBaseEntry(user),
    canImportKnowledgeBaseHistory: canImportKnowledgeBaseHistory(user),
    canEditMasterDoc: canEditMasterDoc(user),
    canExportEvidencePack: canExportEvidencePack(user),
  };
}
