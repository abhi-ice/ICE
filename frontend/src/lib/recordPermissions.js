// Who may add, change or delete field issues, change orders and deliveries
// (2026-11-30). Mirrors backend/services/record_roles.py, which refuses
// everyone else with 403 "role_read_only"; the pages use this to hide the
// Add, Edit and Delete buttons up front.
//
//  * Field issues and deliveries: the daily field-work roles -- admin,
//    project manager (pm), project executive (px), superintendent (super),
//    professional engineer (pe) and foreman. Viewer, submittal technician
//    and scheduling engineer only read.
//  * Change orders: admin or project manager (px counts as a project
//    manager).
import { canWriteDailyReports } from "./drPermissions";

const CHANGE_ORDER_WRITER_ROLES = new Set(["admin", "pm", "px"]);

function roleOf(user) {
  return String(user?.role || "").trim().toLowerCase();
}

/** May this user add, change or delete records of this list kind? Kinds
 *  without a rule here are left as they were (true). */
export function canWriteRecordKind(kind, user) {
  const role = roleOf(user);
  if (kind === "change-orders") return CHANGE_ORDER_WRITER_ROLES.has(role);
  if (kind === "work-items" || kind === "deliveries") return canWriteDailyReports(role);
  return true;
}

/** Short note shown on a list the user can only read. */
export function readOnlyNote(kind) {
  if (kind === "change-orders") {
    return "View only — only an admin or a project manager can add or change change orders.";
  }
  return "View only — your role can't add or change these records.";
}
