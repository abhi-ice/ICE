// Display helpers for the Audit log and Compliance pages (11/30/2026
// staging regression fixes). Pure functions so they can be unit tested.
import { formatDateDisplay, localISODate } from "./dateUtil";

// "2026-11-30T13:05:00.123456+00:00" -> "11/30/2026 8:05 AM" in the
// viewer's own time zone. Dates are MM/DD/YYYY like the rest of the app.
export function formatAuditWhen(iso) {
  if (!iso) return "—";
  // Keep at most 3 decimal places: not every browser reads 6.
  const s = String(iso).replace(/(\.\d{3})\d+/, "$1");
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return String(iso);
  const time = d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })
    .replace(/\s/g, " ");   // some browsers put a narrow no-break space before AM/PM
  return `${formatDateDisplay(localISODate(d))} ${time}`;
}

const ID_LIKE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Who made the change. The server adds actor_name for the company's own
// users; an ID it could not match (a removed user) is not shown as a raw
// number.
export function actorLabel(row) {
  if (!row) return "—";
  if (row.actor_name) return row.actor_name;
  if (!row.actor_id) return "—";
  if (ID_LIKE.test(String(row.actor_id))) return "Unknown user";
  return String(row.actor_id);
}

export const AUDIT_ADMIN_ONLY_TEXT =
  "Only company admins with access to all projects can see the audit log and check its integrity.";

// Plain message for a failed request. A refusal (403) gets the admin-only
// message instead of looking like an empty log.
export function auditErrorMessage(err) {
  const status = err?.response?.status;
  if (status === 403) return AUDIT_ADMIN_ONLY_TEXT;
  if (status === 401) return "Your session has ended. Please sign in again.";
  const detail = err?.response?.data?.detail;
  if (typeof detail === "string" && detail) return detail;
  return "Could not reach the server. Please try again.";
}

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

// Turn a chain-check result (from /audit-log/verify or
// /audit-log/verify-chain) into what the page shows.
// tone: "ok" | "notes" | "broken" | "empty".
export function describeChainCheck(res) {
  if (!res) return null;
  const checked = res.entries_checked ?? res.rows_examined ?? 0;
  const status = res.status
    || (res.valid === false || res.ok === false ? "broken" : checked ? "ok" : "empty");
  const notes = Array.isArray(res.notes) ? res.notes : [];
  if (status === "broken") {
    const at = res.broken_at_created_at ? ` recorded ${formatAuditWhen(res.broken_at_created_at)}` : "";
    const id = res.broken_at ? ` (entry ${String(res.broken_at).slice(0, 8)})` : "";
    return {
      tone: "broken",
      headline: `Chain broken at the entry${at}${id}. ${plural(checked, "entry", "entries")} before it checked out.`,
      notes,
    };
  }
  if (status === "empty") {
    return { tone: "empty", headline: "There are no entries to check yet.", notes };
  }
  const from = res.first_entry_at ? ` from ${formatAuditWhen(res.first_entry_at)}` : "";
  if (status === "ok_with_notes") {
    return {
      tone: "notes",
      headline: `Chain intact${from}, with notes. Checked ${plural(checked, "entry", "entries")}.`,
      notes,
    };
  }
  return { tone: "ok", headline: `Chain intact. Checked ${plural(checked, "entry", "entries")}${from}.`, notes };
}
