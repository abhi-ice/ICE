// Resource leveling: who may refresh (recompute) the numbers, and the plain
// message when the server refuses (regression 12/31/2026: Refresh was shown
// to viewers, and the refusal showed "Role 'viewer' cannot trigger recompute
// (scheduling_engineer / pm / pe / admin only)").
import { roleOf } from "./rolePermissions";
import { serverReason } from "./serverReason";

// Mirrors backend routers/resource_leveling_router.py ROLE_RECOMPUTE.
const RECOMPUTE_ROLES = new Set(["admin", "pm", "px", "pe", "scheduling_engineer"]);

export const RECOMPUTE_ROLE_TEXT =
  "Only an admin, a project manager, a project executive, a professional engineer or a scheduling engineer can refresh resource leveling.";

/** May this user press Refresh (POST /resource-leveling/recompute)? */
export function canRecomputeResourceLeveling(user) {
  return RECOMPUTE_ROLES.has(roleOf(user));
}

/** The message to show when a refresh fails. The server's own reason, except
 *  its role refusal, which names role codes, gets the plain sentence. */
export function recomputeErrorText(err) {
  const reason = serverReason(err, "");
  if (err?.response?.status === 403 && /cannot trigger recompute/i.test(reason)) {
    return RECOMPUTE_ROLE_TEXT;
  }
  return reason || "Resource leveling could not be refreshed. Try again.";
}
