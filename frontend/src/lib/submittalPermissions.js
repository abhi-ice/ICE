// Who may do what on the Submittals page (regression 12/08/2026 #23).
//
// Mirrors the server so the page hides buttons the server would refuse:
//   * create a submittal or change its fields (backend auth.py
//     role_can_write_submittals): admin, project manager (pm), submittal
//     technician (submittal_tech);
//   * submit to the architect/engineer or record a review event
//     (routers/submittal_sla_router.py _ROLE_RECORD): admin, pm,
//     superintendent (super), submittal_tech;
//   * pause or resume the review clock, assign a reviewer (_ROLE_PAUSE_ASSIGN):
//     admin, pm, submittal_tech.
// Everyone else (viewer, project executive, engineer, foreman, scheduling
// engineer) only reads: they still see the list and each submittal's
// timeline.

const WRITE_ROLES = new Set(["admin", "pm", "submittal_tech"]);
const RECORD_ROLES = new Set(["admin", "pm", "super", "submittal_tech"]);
const PAUSE_ASSIGN_ROLES = new Set(["admin", "pm", "submittal_tech"]);

export function submittalPermissions(role) {
  const r = String(role || "").trim().toLowerCase();
  const canEditFields = WRITE_ROLES.has(r);
  const canRecordEvent = RECORD_ROLES.has(r);
  const canPauseOrAssign = PAUSE_ASSIGN_ROLES.has(r);
  return {
    canCreate: canEditFields,
    canEditFields,
    canRecordEvent,
    canSubmitToAe: canRecordEvent,
    canPauseOrAssign,
    canChangeAnything: canEditFields || canRecordEvent || canPauseOrAssign,
  };
}

export const SUBMITTALS_VIEW_ONLY_TEXT =
  "View only — your role can't add or change submittals.";
