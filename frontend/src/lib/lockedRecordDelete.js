// Removing a record (delay, delivery, safety event ...) that is filed on a
// daily report (12/08/2026). On a submitted or approved report the server
// needs a reason (10-500 characters); every role that may write daily
// reports may do it (12/09/2026). This asks for the reason up front, or says
// plainly that a read-only role may not remove it, instead of failing
// afterwards.
import api from "./api";
import { confirmAction } from "./confirmAction";
import { toast } from "../components/ui/sonner";
import { lockedDeleteMode, LOCKED_CHANGE_REFUSED_TEXT } from "./drPermissions";

/** The daily report a record is filed on, if any. */
export function recordReportId(row) {
  return row?.daily_report_id || row?.linked_daily_report_id || null;
}

/**
 * Ask to confirm the removal. Resolves to null when cancelled or refused,
 * else to the axios config to send with the DELETE ({} or {params:{reason}}).
 */
export async function confirmRecordDelete(row, { title, message, confirmText } = {}) {
  let report = null;
  const rid = recordReportId(row);
  if (rid) {
    try { report = (await api.get(`/daily-reports/${rid}`)).data; } catch { report = null; }
  }
  const mode = lockedDeleteMode(report);
  if (mode === "refuse") {
    toast.error(LOCKED_CHANGE_REFUSED_TEXT);
    return null;
  }
  if (mode === "reason") {
    const reason = await confirmAction({
      title, confirmText, icon: "trash",
      message: `${message ? `${message} ` : ""}It is on a report that was already ${report.status === "approved" ? "approved" : "submitted"}, so a reason is needed. The report keeps its status.`,
      requireReason: { label: "Why is this being removed?", min: 10, max: 500,
        placeholder: "For example: logged twice by mistake" },
    });
    if (!reason) return null;
    return { params: { reason } };
  }
  const ok = await confirmAction({ title, message, confirmText, icon: "trash" });
  return ok ? {} : null;
}
