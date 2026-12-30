// Submitted and approved reports, 12/08/2026 regression fixes, updated
// 12/09/2026: every role that may write daily reports changes any report
// (draft, submitted or approved, any age) - with a reason once it is
// submitted / approved; read-only roles see it read-only; refusals read as
// plain text, and an approved report that was changed afterwards says so.
import fs from "fs";
import path from "path";
import {
  changedAfterApprovalText, lockedSaveErrorText, lockedDeleteMode, localDateText,
  LOCKED_CHANGE_REFUSED_TEXT, EDIT_REQUEST_NEEDED_TEXT, reportPermissions,
} from "./drPermissions";
import { isFlowReasonValid, lockedReasonTitle, lockedReasonMissingText, FLOW_REASON_MAX } from "../components/dr/drFlowShared";
import { confirmRecordDelete, recordReportId } from "./lockedRecordDelete";
import api from "./api";
import { confirmAction } from "./confirmAction";
import { toast } from "../components/ui/sonner";

jest.mock("./api", () => ({ __esModule: true, default: { get: jest.fn(), delete: jest.fn() } }));
jest.mock("./confirmAction", () => ({ confirmAction: jest.fn() }));
jest.mock("../components/ui/sonner", () => ({ toast: { error: jest.fn(), success: jest.fn(), info: jest.fn() } }));

const sam = { id: "sam", role: "super" };
const jo = { id: "jo", role: "super" };
const pm = { id: "pat", role: "pm" };
const viewer = { id: "vic", role: "viewer" };
const approved = { id: "r1", status: "approved", prepared_by: "sam", submitted_by: "sam" };

const SRC = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(SRC, rel), "utf8");

beforeEach(() => { jest.clearAllMocks(); });

describe("changed after approval note", () => {
  const summary = {
    count: 3, last_changed_at: "2026-12-08T13:30:55.000000+00:00",
    last_changed_by_name: "Sam Lee", last_reason: "crew count was wrong",
  };
  test("plain text with count, MM/DD/YYYY date, who and why", () => {
    expect(changedAfterApprovalText(summary, approved, pm)).toBe(
      "Changed after approval: 3 changes since it was approved, last on 12/08/2026 by Sam Lee."
      + " Reason: crew count was wrong");
    expect(changedAfterApprovalText({ ...summary, count: 1 }, approved, sam)).toContain("1 change since");
  });
  test("shown to every role that may change the report, not to read-only roles", () => {
    expect(changedAfterApprovalText(summary, approved, { id: "a", role: "admin" })).toBeTruthy();
    expect(changedAfterApprovalText(summary, approved, jo)).toBeTruthy();
    expect(changedAfterApprovalText(summary, approved, viewer)).toBeNull();
  });
  test("nothing when unchanged or not approved", () => {
    expect(changedAfterApprovalText(null, approved, pm)).toBeNull();
    expect(changedAfterApprovalText({ count: 0 }, approved, pm)).toBeNull();
    expect(changedAfterApprovalText(summary, { ...approved, status: "submitted" }, pm)).toBeNull();
  });
});

describe("reason box", () => {
  test("10 to 500 characters", () => {
    expect(isFlowReasonValid("too short")).toBe(false);
    expect(isFlowReasonValid("a real reason")).toBe(true);
    expect(isFlowReasonValid("x".repeat(FLOW_REASON_MAX))).toBe(true);
    expect(isFlowReasonValid("x".repeat(FLOW_REASON_MAX + 1))).toBe(false);
    expect(FLOW_REASON_MAX).toBe(500);
  });
  test("heading names the report's real status", () => {
    expect(lockedReasonTitle("approved")).toMatch(/approved report/);
    expect(lockedReasonTitle("submitted")).toMatch(/submitted report/);
  });
  test("the box stops at 500 characters", () => {
    const src = read("components/dr/drFlowShared.jsx");
    expect(src).toMatch(/maxLength=\{FLOW_REASON_MAX\}/);
    expect(read("components/ConfirmActionDialog.jsx")).toMatch(/maxLength=/);
    expect(read("components/forms/LockedEventEditModal.jsx")).toMatch(/locked-edit-reason" maxLength=\{500\}/);
  });
});

describe("refusals read as plain text", () => {
  test("403 shows the server's plain sentence, never a developer error", () => {
    const e = { response: { status: 403, data: { detail: LOCKED_CHANGE_REFUSED_TEXT } } };
    expect(lockedSaveErrorText(e, "The crew")).toBe(LOCKED_CHANGE_REFUSED_TEXT);
    const html = { response: { status: 403, data: { detail: "<html>oops</html>" } } };
    expect(lockedSaveErrorText(html)).toMatch(/^You don't have permission to change this report/);
  });
  test("422 names what was not saved", () => {
    const e = { response: { status: 422, data: { detail: "Please give a reason (at least 10 characters)." } } };
    expect(lockedSaveErrorText(e, "The crew")).toBe(
      "The crew wasn't saved: Please give a reason (at least 10 characters).");
    expect(lockedSaveErrorText({}, "The crew")).toMatch(/try again/);
  });
});

describe("any writer may change any report; read-only roles may not", () => {
  test("another superintendent can edit someone else's approved report; the viewer cannot", () => {
    expect(reportPermissions(approved, jo).viewOnly).toBe(false);
    expect(reportPermissions(approved, viewer).viewOnly).toBe(true);
    expect(reportPermissions(approved, sam).viewOnly).toBe(false);
    expect(reportPermissions(approved, pm).viewOnly).toBe(false);
  });
  test("removing a record: plain on a draft, reason on a locked report, refused for read-only roles", () => {
    expect(lockedDeleteMode(null, jo)).toBe("plain");
    expect(lockedDeleteMode({ status: "draft", prepared_by: "sam" }, sam)).toBe("plain");
    expect(lockedDeleteMode(approved, sam)).toBe("reason");
    expect(lockedDeleteMode(approved, pm)).toBe("reason");
    expect(lockedDeleteMode(approved, jo)).toBe("reason");
    expect(lockedDeleteMode(approved, viewer)).toBe("refuse");
  });
  test("the list pages hide field changes on someone else's report", () => {
    const src = read("components/CrudList.jsx");
    expect(src).toMatch(/canChangeLockedReport\(data\)/);
    expect(src).toMatch(/refusedFieldEdit/);
    expect(read("pages/ProjectScopedList.jsx")).toMatch(/"deliveries": \{\s*allowedFields: new Set\(\["status", "received_by"\]\)/);
  });
});

describe("removing a record on a locked report asks for the reason", () => {
  test("record's report id", () => {
    expect(recordReportId({ daily_report_id: "r1" })).toBe("r1");
    expect(recordReportId({ linked_daily_report_id: "r2" })).toBe("r2");
    expect(recordReportId({})).toBeNull();
  });
  test("author on an approved report: the reason goes with the delete", async () => {
    // The signed-in user is read from this device's saved copy.
    jest.spyOn(require("./auth"), "getUser").mockReturnValue(sam);
    api.get.mockResolvedValue({ data: approved });
    confirmAction.mockResolvedValue("logged twice by mistake");
    const cfg = await confirmRecordDelete({ id: "d1", daily_report_id: "r1" }, { title: "Delete?" });
    expect(cfg).toEqual({ params: { reason: "logged twice by mistake" } });
    expect(confirmAction.mock.calls[0][0].requireReason).toMatchObject({ min: 10, max: 500 });
  });
  test("another superintendent: the reason dialog, not a refusal", async () => {
    jest.spyOn(require("./auth"), "getUser").mockReturnValue(jo);
    api.get.mockResolvedValue({ data: approved });
    confirmAction.mockResolvedValue("wrong activity picked");
    const cfg = await confirmRecordDelete({ id: "d1", daily_report_id: "r1" }, { title: "Delete?" });
    expect(cfg).toEqual({ params: { reason: "wrong activity picked" } });
  });
  test("a read-only role: a plain refusal, no dialog", async () => {
    jest.spyOn(require("./auth"), "getUser").mockReturnValue(viewer);
    api.get.mockResolvedValue({ data: approved });
    const cfg = await confirmRecordDelete({ id: "d1", daily_report_id: "r1" }, { title: "Delete?" });
    expect(cfg).toBeNull();
    expect(confirmAction).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith(LOCKED_CHANGE_REFUSED_TEXT);
  });
  test("a draft: the usual confirm, no reason", async () => {
    jest.spyOn(require("./auth"), "getUser").mockReturnValue(sam);
    api.get.mockResolvedValue({ data: { status: "draft", prepared_by: "sam" } });
    confirmAction.mockResolvedValue(true);
    expect(await confirmRecordDelete({ daily_report_id: "r1" }, {})).toEqual({});
  });
});

describe("desktop and phone report screens send the reason", () => {
  const desk = read("components/dr/DrGuidedDesktop.jsx");
  const phone = read("pages/DailyReports.jsx");
  test("photo caption on a locked report carries the reason and errors are shown", () => {
    // Merge 12/11/2026: the desktop photo path either queues the photo first
    // (the queued entry carries the reason) or tags it directly; either way
    // the reason travels with it, and a caption saved separately carries it.
    expect(desk).toMatch(/queuePhoto\(\{[\s\S]{0,800}(addReason|editReason): [^\n]*(lockedReason|add_reason)/);
    expect(desk).not.toMatch(/api\.patch\(`\/photos\/\$\{[^}]+\}`, \{ caption: cap \}\)/);
    expect(desk).not.toMatch(/\{ caption: cap \}\)\.catch\(\(\) => \{\}\)/);
    // The queue sends the stored reason as add_reason with the tag
    // (tag_caption) or the plain attach.
    const queue = read("lib/drPhotoQueue.js");
    expect(queue).toMatch(/const reason = photo\.editReason \|\| photo\.addReason \|\| null;/);
    expect(queue).toMatch(/if \(reason\) tagPayload\.add_reason = reason;/);
    expect(queue).toMatch(/\.\.\.\(reason \? \{ add_reason: reason \} : \{\}\)/);
    expect(queue).toMatch(/tag_caption: photo\.caption \|\| null/);
  });
  test("weather fill-in, weather and notes saves, crew add and crew / photo removal carry the reason", () => {
    expect(desk).toMatch(/weather-autofill`, locked \? editReasonPatch : null/);
    expect(desk).toMatch(/const reason = locked \? \(lockedReason \|\| ""\)\.trim\(\) : null;/);
    expect(desk).toMatch(/daily-presence\/\$\{c\.id\}`, reason \? \{ params: \{ reason \} \}/);
    expect(desk).toMatch(/photo-tags\/\$\{photoId\}`,\s*locked \? \{ params: \{ reason/);
    expect(desk).toMatch(/notes: notesText, \.\.\.\(locked \? \{ edit_reason: lockedReason\.trim\(\) \} : \{\}\)/);
    // 12/10/2026: the crew dialogs carry the reason typed in the dialog
    // (prefilled from, and kept in step with, the page's reason box).
    expect(desk).toMatch(/daily-reports\/\$\{id\}\/presence`[\s\S]{0,400}\.\.\.\(why \? \{ add_reason: why \} : \{\}\)/);
    expect(phone).toMatch(/const reason = locked \? lockedReason\.trim\(\) : null;/);
    expect(phone).toMatch(/daily-presence\/\$\{rid\}`, reason \? \{ params: \{ reason \} \}/);
    expect(phone).toMatch(/const reasonText = locked \? \(reason \|\| ""\)\.trim\(\) : null;/);
    expect(phone).toMatch(/\.\.\.\(reasonText \? \{ add_reason: reasonText \} : \{\}\)/);
    expect(phone).toMatch(/weather-autofill`, locked \? reasonBody : null/);
  });
  test("crews on a locked report are no longer 'can't be changed here'", () => {
    expect(desk).not.toMatch(/crew names can't be changed here/);
    expect(phone).not.toMatch(/crew names can't be changed here/);
  });
  test("the changed-after-approval note is on both screens", () => {
    expect(desk).toMatch(/drgx-changed-after-approval/);
    expect(phone).toMatch(/dr-flow-changed-after-approval/);
    expect(phone).toMatch(/changedAfterApproval=\{bundle\.changed_after_approval\}/);
  });
});

describe("no leftover 24-hour window wording", () => {
  const files = [
    "pages/EditRequestsQueue.jsx", "components/forms/LockedEventEditModal.jsx",
    "components/forms/DelayForm.jsx", "components/forms/CoordinationEventForm.jsx",
    "components/photos/TagWizard.jsx", "pages/DailyReports.jsx",
    "components/dr/DrGuidedDesktop.jsx",
  ];
  test.each(files)("%s", (f) => {
    const src = read(f);
    expect(src).not.toMatch(/24-hour|Self-edit window|1-hour edit window|1-hour window/);
    expect(src).not.toMatch(/Ask your project manager/);
  });
  test("the edit-request message is plain", () => {
    expect(EDIT_REQUEST_NEEDED_TEXT).not.toMatch(/PM|DR\b|24/);
  });
});

describe("review fixes (12/08/2026)", () => {
  const realTz = process.env.TZ;
  afterEach(() => { process.env.TZ = realTz; });
  test("change date is the viewer's own day, not the UTC day", () => {
    process.env.TZ = "America/New_York";
    // 8:30 PM Eastern on 12/08/2026 is stored as 01:30 UTC on 12/09.
    expect(localDateText("2026-12-09T01:30:00.000000+00:00")).toBe("12/08/2026");
    expect(localDateText("2026-12-09T15:30:00Z")).toBe("12/09/2026");
    expect(localDateText("2026-12-08")).toBe("12/08/2026");
    const s = { count: 1, last_changed_at: "2026-12-09T01:30:00+00:00" };
    expect(changedAfterApprovalText(s, approved, pm)).toContain("last on 12/08/2026");
  });
  test("a field check refusal never says 'try again in a moment'", () => {
    const e = { response: { status: 422, data: { detail: [{ msg: "String should have at most 500 characters" }] } } };
    const t = lockedSaveErrorText(e, "The crew change");
    expect(t).not.toMatch(/try again/);
    expect(t).toMatch(/10 to 500 characters/);
    const obj = { response: { status: 403, data: { detail: { message: "Ask an admin." } } } };
    expect(lockedSaveErrorText(obj)).toMatch(/^You don't have permission/);
    expect(lockedSaveErrorText({ response: { status: 500 } })).toMatch(/try again/);
  });
  test("the missing-reason prompt names the report's real status", () => {
    expect(lockedReasonMissingText("approved")).toMatch(/already approved/);
    expect(lockedReasonMissingText("submitted")).toMatch(/already submitted/);
    const desk = read("components/dr/DrGuidedDesktop.jsx");
    expect(desk).not.toMatch(/This report is submitted — enter the edit reason/);
    expect(desk).toMatch(/lockedReasonMissingText\(report\?\.status\)/);
  });
  test("photo reviews on a locked report carry the reason and show refusals", () => {
    const desk = read("components/dr/DrGuidedDesktop.jsx");
    expect(desk).toMatch(/daily_report_id: id, \.\.\.addReasonPatch \}/);
    expect(desk).toMatch(/photo-reviews\/\$\{rev\.id\}`, reviewDeleteOpts/);
    const phone = read("pages/DailyReports.jsx");
    expect(phone).toMatch(/\.\.\.reviewReasonBody \}/);
    expect(phone).not.toMatch(/catch \{ \/\* drop locally regardless \*\/ \}/);
  });
  test("choosing a mitigation scenario asks for the reason when the server needs one", () => {
    const src = read("pages/DelayDetail.jsx");
    expect(src).toMatch(/withReportReason/);
    expect(src).toMatch(/edit_reason: reason/);
    expect(src).toMatch(/lockedSaveErrorText\(e, "The scenario choice"\)/);
  });
});

// 12/09/2026: no author-only rule. Another superintendent, a foreman or a
// project engineer may change any draft, submitted or approved report of any
// age; only read-only roles see the view-only banner.
describe("every writer can edit every report", () => {
  const draftBySam = { id: "d1", status: "draft", prepared_by: "sam" };
  const oldApproved = { ...approved, report_date: "2025-01-15", approved_at: "2025-01-16T12:00:00Z" };
  test.each(["admin", "pm", "px", "super", "pe", "foreman"])("%s: no view only on drafts or old approved reports", (role) => {
    const u = { id: "other", role };
    for (const r of [draftBySam, approved, oldApproved, { ...approved, status: "submitted" }]) {
      const p = reportPermissions(r, u);
      expect(p.viewOnly).toBe(false);
      expect(p.notAuthor).toBe(false);
      expect(p.notSubmitter).toBe(false);
      expect(p.bannerText).toBeNull();
    }
  });
  test("read-only roles keep the view-only banner", () => {
    const p = reportPermissions(approved, viewer);
    expect(p.viewOnly).toBe(true);
    expect(p.bannerText).toMatch(/your role can't change daily reports/);
  });
  test("deleting a whole submitted / approved report stays with an admin or project manager", () => {
    expect(reportPermissions(approved, jo).canDelete).toBe(false);
    expect(reportPermissions(approved, pm).canDelete).toBe(true);
    // Deleting someone else's draft stays with its author, an admin or a pm
    // (matches backend ensure_can_delete_report); changing it is open.
    expect(reportPermissions(draftBySam, jo).canDelete).toBe(false);
    expect(reportPermissions(draftBySam, jo).viewOnly).toBe(false);
    expect(reportPermissions(draftBySam, pm).canDelete).toBe(true);
    expect(reportPermissions(draftBySam, viewer).canDelete).toBe(false);
  });

  test("phone: weather card and crew controls follow view only, not the report status", () => {
    const phone = read("pages/DailyReports.jsx");
    expect(phone).not.toMatch(/notAuthor|notSubmitter/);
    expect(phone).toMatch(/const WeatherCardTag = viewOnly \? "div" : "button";/);
    expect(phone).toMatch(/<FlowWeatherSheet open=\{weatherOpen && !viewOnly\}/);
    // 12/09/2026: Add crew is always offered to a writer; the crew sheet
    // asks for the reason on a submitted / approved report.
    expect(phone).toMatch(/\{!viewOnly && \(\s*<button type="button" className="dr-flow-addc" data-testid="dr-flow-crew-add"/);
    expect(phone).toMatch(/if \(viewOnly\) \{ toast\.info\(drPerms\.bannerText/);
  });
  test("desktop: activity cards are disabled in view only and the reason box shows for the author", () => {
    const desk = read("components/dr/DrGuidedDesktop.jsx");
    expect(desk).toMatch(/<fieldset disabled=\{viewOnly\}/);
    expect(desk).toMatch(/\{locked && !viewOnly && \(/);
  });
});

// 12/09/2026: a saved crew can be edited (company, trade, workers, hours
// each, notes) on desktop and phone, through PATCH /daily-presence/{id},
// with the reason on a submitted / approved report.
describe("crew edit", () => {
  const desk = read("components/dr/DrGuidedDesktop.jsx");
  const phone = read("pages/DailyReports.jsx");
  test("desktop: clicking a crew opens the edit dialog and saves with PATCH and the reason", () => {
    expect(desk).toMatch(/const FLOW_crewEdit = \(m, c\)/);
    expect(desk).toMatch(/openFlow\(FLOW_crewEdit\(m, c\), undefined, \{ reasonInside: true \}\)/);
    expect(desk).toMatch(/api\.patch\(`\/daily-presence\/\$\{c\.id\}`, \{[\s\S]{0,200}\.\.\.size\.payload,[\s\S]{0,200}\.\.\.\(why \? \{ edit_reason: why \} : \{\}\)/);
  });
  test("phone: tapping a crew opens the edit sheet, not removal; Remove is its own button", () => {
    expect(phone).toMatch(/setSheet\(\{ kind: "crewEdit", activity: activityRow, crew: p \}\)/);
    expect(phone).not.toMatch(/"Tap to remove"/);
    expect(phone).toMatch(/api\.patch\(`\/daily-presence\/\$\{crew\.id\}`/);
    expect(phone).toMatch(/\.\.\.\(reasonText \? \{ edit_reason: reasonText \} : \{\}\)/);
    expect(phone).toMatch(/data-testid="dr-flow-crew-remove"/);
    expect(phone).toMatch(/onRemoveCrew=\{deletePresence\}/);
  });
});

// 12/09/2026: a supervisor could not add a crew on an approved report from a
// phone, and the admin could not remove crews on a phone. Mixed hours in one
// crew (e.g. 1 worker 4.6 h + 2 workers 8 h).
describe("crew add / remove on phone and desktop, mixed hours", () => {
  const desk = read("components/dr/DrGuidedDesktop.jsx");
  const phone = read("pages/DailyReports.jsx");
  const dlg = read("components/dr/GuidedDialog.jsx");
  test("phone crew sheet asks for the reason itself and keeps Save off until it is long enough", () => {
    expect(phone).toMatch(/\{locked && setReason && \(\s*<div ref=\{reasonBoxRef\}[^>]*>\s*<LockedReasonCard value=\{reason\} onChange=\{setReason\}/);
    expect(phone).toMatch(/disabled=\{busy \|\| removing \|\| !reasonOk \|\| !sizeCheck\.ok\}/);
    // 12/30/2026: shown through flowSaveError (closes once a save works).
    expect(phone).toMatch(/flowSaveError\(crewSaveErrorText\(e, "The crew", \{ existing: false \}\)\)/);
  });
  test("phone removal happens at once with an Undo that adds the crew back", () => {
    expect(phone).not.toMatch(/deleteWithUndo\(\{\s*label: "Crew removed"/);
    expect(phone).toMatch(/label: "Undo"[\s\S]{0,200}crewRecreatePayload\(\{ \.\.\.row, daily_report_id: id \}\)/);
    expect(desk).toMatch(/label: "Undo"[\s\S]{0,200}crewRecreatePayload\(\{ \.\.\.c, daily_report_id: id \}\)/);
  });
  test("crews not tied to an activity are listed on both screens", () => {
    expect(phone).toMatch(/data-testid="dr-flow-unlinked-crew"/);
    expect(desk).toMatch(/data-testid="drgx-unlinked-crew"/);
  });
  test("crew size uses the shared input with mixed hours on both screens", () => {
    expect(phone).toMatch(/<CrewSizeInput value=\{size\} onChange=\{setSize\}/);
    expect(desk).toMatch(/t: "crewsize"/);
    expect(dlg).toMatch(/case "crewsize":/);
    expect(dlg).toMatch(/&& !fieldError\(fd, answers\[fd\.k\]\)/);
  });
  test("chips and totals read total hours, never workers × hours each", () => {
    expect(phone).toMatch(/crewHoursLabel\(p\)/);
    expect(desk).toMatch(/crewHoursLabel\(c\)/);
    expect(phone).not.toMatch(/\(p\.headcount \|\| 0\) \* \(p\.hours_per_person \|\| 0\)/);
    expect(phone).not.toMatch(/\(r\.headcount \|\| 0\) \* \(r\.hours_per_person \|\| 0\), 0\)/);
  });
});

// 12/10/2026 (regression 12/10): the crew panels ask for the reason
// themselves, crews changed offline show on the desktop screen, the screen
// is read again after a sync, and the save label tells the real state.
describe("crew reason box, offline crews and the save label", () => {
  const desk = read("components/dr/DrGuidedDesktop.jsx");
  const phone = read("pages/DailyReports.jsx");
  const topbar = read("components/TopBar.jsx");
  const dlg = read("components/dr/GuidedDialog.jsx");
  test("desktop crew add, change and removal ask for the reason inside the dialog, in step with the page", () => {
    expect(desk).toMatch(/const FLOW_crew = \(m\) => \(\{[\s\S]{0,200}\.\.\.crewReasonSteps\(\)/);
    expect(desk).toMatch(/const FLOW_crewEdit = \(m, c\)[\s\S]{0,1500}\.\.\.crewReasonSteps\(\)/);
    expect(desk).toMatch(/title: "Remove crew"[\s\S]{0,120}steps: crewReasonSteps\(\)/);
    expect(desk).toMatch(/onChange: \(v\) => setLockedReason\(/);
    expect(desk).toMatch(/def: lockedReason \|\| ""/);
    expect(dlg).toMatch(/typeof fd\.onChange === "function"/);
  });
  test("the phone crew panel points to its own reason box", () => {
    expect(phone).not.toMatch(/Type the reason above/);
    expect(phone).toMatch(/data-testid="dr-flow-crew-reason-hint"/);
  });
  test("both screens lay waiting crew changes over the saved copy", () => {
    expect(desk).toMatch(/applyQueuedCrews\(presence, crewChanges, goneIds\)/);
    expect(phone).toMatch(/applyQueuedCrews\(presence, crewChanges\)/);
    expect(desk).toMatch(/isCrewAlreadyGone\(e2\)[\s\S]{0,80}markCrewGone\(c\.id\)/);
  });
  test("the report is read again after a sync", () => {
    expect(phone).toMatch(/t = setTimeout\(\(\) => \{ if \(navigator\.onLine\) reload\(\); \}, 1200\)/);
  });
  test("the save label is not fixed text", () => {
    expect(topbar).not.toMatch(/<span>All changes saved<\/span>/);
    expect(topbar).toMatch(/useSaveState\(\)/);
    expect(desk).toMatch(/useSaveState\(\)/);
  });
});
