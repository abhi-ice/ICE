// Shows a page only to the roles that can use it (lib/rolePermissions
// PAGE_RULES); everyone else gets a plain message instead of a page that
// fails quietly or shows a misleading empty state (2026-11-30).
import { ShieldCheck } from "lucide-react";
import { useCurrentUser } from "../lib/drPermissions";
import { canSeePage, pageAccessMessage } from "../lib/rolePermissions";

export default function RoleGate({ path, children }) {
  const user = useCurrentUser();
  if (canSeePage(path, user)) return children;
  return (
    <div data-testid="role-gate-message"
      className="max-w-xl rounded-lg border border-slate-200 bg-slate-50 p-4 text-sm text-slate-700 flex items-start gap-2">
      <ShieldCheck className="h-4 w-4 mt-0.5 shrink-0 text-slate-500" />
      <span>{pageAccessMessage(path)}</span>
    </div>
  );
}
