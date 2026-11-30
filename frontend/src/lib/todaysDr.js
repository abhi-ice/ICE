// Bucket D Fix G -- shared helper to resolve "today's DR" for a project.
//
// Used by every gallery "+ New" button to route the user to today's
// DR with a createEvent param so the DR page scrolls to the right
// inline-create panel. Backend POST /daily-reports is idempotent on
// (project, date) -- returns the existing DR if today's already exists,
// or creates a fresh one. Locked DRs (status=submitted/approved) flip
// the caller into the supplement flow.
//
// 2026-11-30: starting a NEW report is checked against the project first.
// A project marked complete or cancelled gets no new report (the server
// refuses with a plain message). A report dated before the project's
// notice to proceed asks the person to confirm before it is created; if
// they say no, the call throws a ReportStartCancelled error that callers
// ignore quietly (isReportStartCancelled).
import api from "./api";
import { localTodayISO } from "./dateUtil";
import { createDrOffline } from "./drOfflineCreate";
import { confirmAction } from "./confirmAction";

export const BEFORE_NTP_CODE = "before_notice_to_proceed";

export class ReportStartCancelled extends Error {
  constructor() {
    super("Report not started.");
    this.name = "ReportStartCancelled";
    this.cancelled = true;
  }
}

export function isReportStartCancelled(e) {
  return !!(e && e.cancelled === true);
}

// Local wall-clock date, NOT toISOString().slice (which is the UTC day and,
// at ~8 PM Pacific, is already tomorrow -> the "+ New" button would open
// tomorrow's DR). See lib/dateUtil.js.
function isoToday() { return localTodayISO(); }

function refusalCode(e) {
  const d = e?.response?.data?.detail;
  return e?.response?.status === 409 && d && typeof d === "object" ? d.code : null;
}

// A structured refusal ({code, message}) turned into the plain
// `response.data.detail` string every page already shows in its toast.
function withPlainDetail(e) {
  const d = e?.response?.data?.detail;
  if (d && typeof d === "object" && typeof d.message === "string") {
    e.response.data = { ...e.response.data, detail: d.message, code: d.code };
  }
  return e;
}

/**
 * POST /daily-reports for one project and date, asking the person to
 * confirm when the date is before the project's notice to proceed.
 * Resolves to the report (existing or new). Throws ReportStartCancelled
 * when the person says no, and the server's error (with a plain
 * `response.data.detail`) otherwise. `confirmFn` is for tests.
 */
export async function createReportForDate(projectId, reportDate, confirmFn = confirmAction) {
  try {
    const { data } = await api.post("/daily-reports", {
      project_id: projectId, report_date: reportDate, confirm_before_start: false,
    });
    return data;
  } catch (e) {
    if (refusalCode(e) !== BEFORE_NTP_CODE) throw withPlainDetail(e);
    const ok = await confirmFn({
      title: "Project hasn't started yet",
      message: e.response.data.detail.message,
      confirmText: "Start report anyway",
      danger: false,
    });
    if (!ok) throw new ReportStartCancelled();
    try {
      const { data } = await api.post("/daily-reports", {
        project_id: projectId, report_date: reportDate, confirm_before_start: true,
      });
      return data;
    } catch (e2) {
      throw withPlainDetail(e2);
    }
  }
}

export async function resolveTodaysDr(projectId) {
  if (!projectId) throw new Error("projectId required");
  const today = isoToday();
  try {
    return await createReportForDate(projectId, today);
  } catch (e) {
    // Offline (no response at all): open a PROVISIONAL report instead of
    // erroring — the queued create syncs + id-remaps on reconnect.
    if (!isReportStartCancelled(e) && !e?.response) return createDrOffline(projectId, today);
    throw e;
  }
}

// Convenience wrapper: resolve today's DR + return the navigation URL
// the gallery should push the user to. If the DR is locked, the caller
// should open SupplementWizard instead (caller checks the returned
// `locked` flag).
export async function navigateToTodaysDrForCreate(projectId, createEvent) {
  const dr = await resolveTodaysDr(projectId);
  const locked = dr.status === "submitted" || dr.status === "approved";
  return {
    dr, locked,
    url: locked
      ? null   // caller should open SupplementWizard instead
      : `/daily-reports?openId=${dr.id}&createEvent=${createEvent}`,
  };
}
