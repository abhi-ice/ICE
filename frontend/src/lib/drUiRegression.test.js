// Daily report screen fixes from the 11/30/2026 staging check.
import { reportPermissions, canChangeLockedReport, canApproveReports } from "./drPermissions";
import { laterDraftWarning, progressLimitNote } from "./progressLimits";
import { weatherProblem, weatherHint, weatherIsAutomatic, weatherKind } from "./weather";
import { formatDateTimeDisplay, whenOnReportDay, localTomorrowISO, localTodayISO } from "./dateUtil";
import { createReportForDate, isReportStartCancelled, BEFORE_NTP_CODE } from "./todaysDr";
import api from "./api";

jest.mock("./api", () => ({ __esModule: true, default: { post: jest.fn() } }));
jest.mock("./drOfflineCreate", () => ({ createDrOffline: jest.fn() }));
jest.mock("./confirmAction", () => ({ confirmAction: jest.fn() }));

const sam = { id: "sam", role: "super" };
const jo = { id: "jo", role: "super" };
const pm = { id: "pat", role: "pm" };
const viewer = { id: "vic", role: "viewer" };

describe("who may approve or change a submitted report", () => {
  const submitted = { status: "submitted", prepared_by: "sam", submitted_by: "sam", submitted_by_name: "Sam Lee" };
  test("only an admin or project manager is offered Approve", () => {
    expect(canApproveReports(pm)).toBe(true);
    expect(canApproveReports({ role: "admin" })).toBe(true);
    expect(canApproveReports(sam)).toBe(false);
    expect(reportPermissions(submitted, sam).canApprove).toBe(false);
  });
  test("someone else's submitted report is editable by every writer role (12/09/2026)", () => {
    const p = reportPermissions(submitted, jo);
    expect(p.viewOnly).toBe(false);
    expect(p.notSubmitter).toBe(false);
    expect(p.bannerText).toBeNull();
    expect(reportPermissions(submitted, viewer).viewOnly).toBe(true);
  });
  test("the submitter and a project manager may still change it", () => {
    expect(reportPermissions(submitted, sam).viewOnly).toBe(false);
    expect(reportPermissions(submitted, pm).viewOnly).toBe(false);
    expect(canChangeLockedReport({ status: "approved", submitted_by: "sam" }, jo)).toBe(true);
    expect(canChangeLockedReport({ status: "draft", prepared_by: "sam" }, jo)).toBe(true);
  });
  test("the author may change their own approved report, however old (12/07/2026)", () => {
    const old = { status: "approved", submitted_by: "sam", submitted_at: "2026-01-01T00:00:00Z" };
    expect(canChangeLockedReport(old, sam)).toBe(true);
    expect(reportPermissions(old, sam).viewOnly).toBe(false);
    expect(canChangeLockedReport({ status: "approved", prepared_by: "sam" }, sam)).toBe(true);
    expect(canChangeLockedReport(old, jo)).toBe(true);
  });
  test("read-only roles keep the role message", () => {
    expect(reportPermissions(submitted, viewer).bannerText).toMatch(/your role/);
  });
  test("someone else's draft is editable by every writer role (12/09/2026)", () => {
    const p = reportPermissions({ status: "draft", prepared_by: "sam", prepared_by_name: "Sam Lee" }, jo);
    expect(p.notAuthor).toBe(false);
    expect(p.viewOnly).toBe(false);
    expect(p.bannerText).toBeNull();
  });
});

describe("warning when a later draft shows less progress", () => {
  const row = { progress_later_draft: 22, progress_later_draft_from: "2026-11-30" };
  test("warns above the later draft only", () => {
    expect(laterDraftWarning(row, 61)).toMatch(/11\/30\/2026 report \(not submitted yet\) shows 22%/);
    expect(laterDraftWarning(row, 22)).toBe("");
    expect(laterDraftWarning({}, 90)).toBe("");
    expect(progressLimitNote(row, 61)).toMatch(/backwards/);
  });
  test("a hard limit note still comes first", () => {
    const r = { ...row, progress_ceiling: 40, progress_ceiling_from: "2026-11-28" };
    expect(progressLimitNote(r, 40)).toMatch(/Can't go above 40%/);
  });
});

describe("weather card", () => {
  test("range checks", () => {
    expect(weatherProblem({ hi: "40", lo: "70" })).toMatch(/high temperature can't be lower/);
    expect(weatherProblem({ pr: "-2" })).toMatch(/Rain/);
    expect(weatherProblem({ wi: -1 })).toMatch(/Wind/);
    expect(weatherProblem({ hi: 500 })).toMatch(/between/);
    expect(weatherProblem({ hi: "68", lo: "52", pr: "0", wi: "" })).toBe("");
  });
  test("no automatic-fill claim after a hand edit, no prompt when set", () => {
    const auto = { weather_conditions: "Rain", weather_fetched_at: "2026-11-30T13:00:00Z", weather_source: "auto" };
    const hand = { ...auto, weather_conditions: "Sunny", weather_source: "manual" };
    expect(weatherIsAutomatic(auto)).toBe(true);
    expect(weatherIsAutomatic(hand)).toBe(false);
    expect(weatherHint(hand, "8:17 AM", true)).toBe("Entered by hand.");
    expect(weatherHint(auto, "8:17 AM", true)).toMatch(/Filled in automatically at 8:17 AM/);
    expect(weatherHint({}, null, true)).toMatch(/Not filled in yet/);
    expect(weatherHint({}, null, false)).toBe("No weather recorded yet.");
  });
  test("icon follows the conditions", () => {
    expect(weatherKind("Sunny")).toBe("sun");
    expect(weatherKind("Partly cloudy")).toBe("sun");
    expect(weatherKind("Overcast")).toBe("cloud");
    expect(weatherKind("Light rain")).toBe("rain");
    expect(weatherKind("Snow showers")).toBe("snow");
  });
});

describe("dates", () => {
  test("date and time as MM/DD/YYYY h:mm AM", () => {
    expect(formatDateTimeDisplay("2026-11-24T14:30")).toBe("11/24/2026 2:30 PM");
    expect(formatDateTimeDisplay("2026-11-24T00:05")).toBe("11/24/2026 12:05 AM");
    expect(formatDateTimeDisplay("2026-11-24")).toBe("11/24/2026");
    expect(formatDateTimeDisplay(null)).toBe("—");
  });
  test("coordination 'when' defaults to the report's day", () => {
    const now = new Date(2026, 10, 30, 8, 24);
    expect(whenOnReportDay("2026-09-30", now)).toBe("2026-09-30T08:24");
    expect(whenOnReportDay(null, now)).toBe("2026-11-30T08:24");
  });
  test("tomorrow is the latest report date", () => {
    expect(localTomorrowISO() > localTodayISO()).toBe(true);
  });
});

describe("starting a report before the notice to proceed", () => {
  const refusal = {
    response: { status: 409, data: { detail: { code: BEFORE_NTP_CODE, message: "Before the notice to proceed. Start it anyway?" } } },
  };
  beforeEach(() => api.post.mockReset());
  test("asks, then creates when confirmed", async () => {
    api.post.mockRejectedValueOnce(refusal).mockResolvedValueOnce({ data: { id: "dr1" } });
    const confirm = jest.fn().mockResolvedValue(true);
    const dr = await createReportForDate("p1", "2026-11-30", confirm);
    expect(dr.id).toBe("dr1");
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ message: refusal.response.data.detail.message }));
    expect(api.post.mock.calls[0][1].confirm_before_start).toBe(false);
    expect(api.post.mock.calls[1][1].confirm_before_start).toBe(true);
  });
  test("nothing is created when the person says no", async () => {
    api.post.mockRejectedValueOnce(refusal);
    const err = await createReportForDate("p1", "2026-11-30", jest.fn().mockResolvedValue(false)).catch((e) => e);
    expect(isReportStartCancelled(err)).toBe(true);
    expect(api.post).toHaveBeenCalledTimes(1);
  });
  test("a closed project's refusal reads as plain text", async () => {
    api.post.mockRejectedValueOnce({
      response: { status: 409, data: { detail: { code: "project_closed", message: "This project is marked complete." } } },
    });
    const err = await createReportForDate("p1", "2026-11-30", jest.fn()).catch((e) => e);
    expect(err.response.data.detail).toBe("This project is marked complete.");
  });
});
