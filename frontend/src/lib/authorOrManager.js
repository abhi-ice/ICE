// Who may edit or delete a record someone added by hand (knowledge base
// entries, marketplace postings; regression 12/31/2026): the person who
// added it, or a manager (admin, project manager or project executive) of
// the same company. Never the read-only viewer. The server checks the same
// rule (backend routers/iter7_router.load_changeable_record); this only
// decides which buttons to show.
import { isManager, isReadOnlyRole } from "./rolePermissions";

export function canChangeAuthoredRecord(row, authorField, user) {
  if (!row || !user || isReadOnlyRole(user)) return false;
  if (isManager(user)) return true;
  return !!user.id && row[authorField] === user.id;
}

/** Only the fields whose value differs from the stored record. */
export function changedFields(before, after) {
  const out = {};
  for (const [k, v] of Object.entries(after || {})) {
    const old = before?.[k];
    const same = Array.isArray(v) || Array.isArray(old)
      ? JSON.stringify(v ?? []) === JSON.stringify(old ?? [])
      : String(v ?? "") === String(old ?? "");
    if (!same) out[k] = v;
  }
  return out;
}
