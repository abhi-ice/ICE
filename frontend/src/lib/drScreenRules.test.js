// Daily report screens, desktop and phone: fixes from the 12/08/2026
// regression check (findings 26, 28, 30, 36, 38, 39, 40, 41, 43, 44, 45, 46,
// 56, 59, 62, 63, 64, 65, 84, 93). Rules are tested directly; screen wiring
// is checked in the source, like drUiRegression.test.js.
import fs from "fs";
import path from "path";
import { rowShowsProgressToday, pickerTimingBadge, reportCreateErrorText } from "./drScreenRules";
import { weatherSummary } from "./weather";
import { canApproveReports } from "./drPermissions";

const SRC = path.join(__dirname, "..");
// Line endings are made "\n" so the checks pass on Windows checkouts too.
const read = (rel) => fs.readFileSync(path.join(SRC, rel), "utf8").replace(/\r\n/g, "\n");
const desk = read("components/dr/DrGuidedDesktop.jsx");
const phone = read("pages/DailyReports.jsx");

describe("#45 submit check counts only progress made today", () => {
  test("in progress at yesterday's percent is not progress", () => {
    expect(rowShowsProgressToday({ pct_complete_start_of_day: 63, pct_complete_end_of_day: 63, status_at_end_of_day: "in_progress" })).toBe(false);
    expect(rowShowsProgressToday({ pct_complete_start_of_day: 63, pct_complete_end_of_day: null, status_at_end_of_day: "in_progress" })).toBe(false);
  });
  test("percent moved up, or marked complete today, is progress", () => {
    expect(rowShowsProgressToday({ pct_complete_start_of_day: 20, pct_complete_end_of_day: 35 })).toBe(true);
    expect(rowShowsProgressToday({ pct_complete_start_of_day: 90, pct_complete_end_of_day: 90, status_at_end_of_day: "complete" })).toBe(true);
  });
  test("already complete at the start of the day is not progress", () => {
    expect(rowShowsProgressToday({ pct_complete_start_of_day: 100, pct_complete_end_of_day: 100, status_at_end_of_day: "complete" })).toBe(false);
  });
  test("validate() uses the rule", () => {
    expect(phone).toMatch(/const hasProgress = grid\.some\(rowShowsProgressToday\);/);
    expect(phone).not.toMatch(/r\.status_at_end_of_day !== "not_started"\)\s*\n\s*\);/);
  });
});

describe("#64 activity picker badge follows the dates it shows", () => {
  const t = { planned_finish: "2026-10-14", projected_finish_date: "2026-12-14", pct_complete: 20 };
  test("forecast still ahead but past the plan: Behind plan, not Late", () => {
    expect(pickerTimingBadge(t, "2026-12-08")).toBe("behind");
  });
  test("shown finish already passed: Late", () => {
    expect(pickerTimingBadge(t, "2026-12-15")).toBe("late");
    expect(pickerTimingBadge({ planned_finish: "2026-12-01", pct_complete: 50 }, "2026-12-08")).toBe("late");
  });
  test("on plan, or complete: no badge", () => {
    expect(pickerTimingBadge({ planned_finish: "2026-12-20", projected_finish_date: "2026-12-20" }, "2026-12-08")).toBe(null);
    expect(pickerTimingBadge({ planned_finish: "2026-12-01", pct_complete: 100 }, "2026-12-08")).toBe(null);
  });
  test("the picker uses it", () => {
    const picker = read("components/dr/ActivityPickerDialog.jsx");
    expect(picker).toMatch(/pickerTimingBadge\(t, reportDate\)/);
    expect(picker).not.toMatch(/\{t\.late && \(/);
    expect(picker).toMatch(/Behind plan/);
  });
});

describe("#63 future dates read plainly; one create at a time", () => {
  test("server refusal becomes a plain sentence", () => {
    const e = { response: { status: 422, data: { detail: "report_date: Value error, Daily report date cannot be more than 1 day in the future." } } };
    expect(reportCreateErrorText(e)).toBe("A daily report can't be dated more than one day ahead.");
    const list = { response: { status: 422, data: { detail: [{ loc: ["body", "report_date"], msg: "Value error, Daily report date cannot be more than 1 day in the future." }] } } };
    expect(reportCreateErrorText(list)).toBe("A daily report can't be dated more than one day ahead.");
    expect(reportCreateErrorText({ response: { status: 422, data: { detail: [{ msg: "x" }] } } })).not.toMatch(/Value error|loc|\[/);
    expect(reportCreateErrorText({ response: { status: 409, data: { detail: "This project is complete." } } })).toBe("This project is complete.");
  });
  test("date picker stops at tomorrow and Open is disabled while opening", () => {
    expect(phone).toMatch(/data-testid="dr-new-date" type="date" value=\{pickerDate\}\s*max=\{localTomorrowISO\(\)\}/);
    expect(phone).toMatch(/data-testid="dr-new-confirm" onClick=\{createForDate\} disabled=\{creating\}/);
    expect(phone).toMatch(/if \(creatingRef\.current\) return;/);
    expect(phone).toMatch(/toast\.error\(reportCreateErrorText\(e\)\)/);
  });
});

describe("#93 weather shows whatever was recorded", () => {
  test("temperatures without conditions", () => {
    expect(weatherSummary({ weather_temp_high_f: 41, weather_temp_low_f: 30 })).toBe("High 41°F, low 30°F");
  });
  test("conditions plus values; rain only above 0", () => {
    expect(weatherSummary({ weather_conditions: "cloudy", weather_temp_high_f: 41.4, weather_wind_mph: 7, weather_precipitation_in: 0 }))
      .toBe("Cloudy, high 41°F, wind 7 mph");
    expect(weatherSummary({ weather_precipitation_in: 0.3 })).toBe("Rain 0.3 in");
  });
  test("nothing recorded", () => {
    expect(weatherSummary({})).toBe("");
    expect(weatherSummary({ weather_precipitation_in: 0 })).toBe("");
  });
  test("desktop card and review use it", () => {
    expect(desk).toMatch(/const wxLine = weatherSummary\(report\)/);
    expect(desk).toMatch(/\{weatherSummary\(report\) \|\| "Not set\."\}/);
    expect(desk).not.toMatch(/const wxLine = report\?\.weather_conditions/);
  });
});

describe("#62 approve only for those who can approve", () => {
  test("only admin and project manager", () => {
    expect(canApproveReports({ role: "admin" })).toBe(true);
    expect(canApproveReports({ role: "pm" })).toBe(true);
    ["super", "px", "pe", "foreman", "viewer"].forEach((role) => expect(canApproveReports({ role })).toBe(false));
  });
  test("desktop bar shows 'waiting for approval' to everyone else", () => {
    expect(desk).toMatch(/\(report\.status === "submitted" && !drPerms\.canApprove\) \?/);
    expect(desk).toMatch(/Submitted — waiting for approval/);
  });
});

describe("#26 / #56 a progress change survives a quick reload", () => {
  test("pending changes go to the offline queue as the page closes", () => {
    expect(desk).toMatch(/window\.addEventListener\("pagehide", keepOnDevice\)/);
    expect(desk).toMatch(/enqueueRequest\(\{ method: "PATCH", url: `\/daily-report-activities\/\$\{rowId\}`, data: pctFields\(m, n\) \}\)/);
    expect(desk).toMatch(/const all = \{ \.\.\.sendingPct\.current, \.\.\.pendingPct\.current \};/);
  });
  test("hidden tab sends at once; the browser asks before leaving while one waits", () => {
    expect(desk).toMatch(/document\.visibilityState === "hidden"\) sendNow\(\)/);
    expect(desk).toMatch(/window\.addEventListener\("beforeunload", onBeforeUnload\)/);
    expect(desk).toMatch(/pendingPct\.current\[m\.row\.id\] = \{ m, n \};/);
  });
  test("a kept change shows on the slider after the reload", () => {
    expect(desk).toMatch(/window\.addEventListener\("ice-offline-queue-changed", apply\)/);
  });
});

describe("#28 / #40 / #65 Back and Forward", () => {
  test("opening a report from the list adds one history entry", () => {
    expect(phone).toMatch(/const openReport = useCallback\(\(reportId\) => \{/);
    expect(phone).toMatch(/onClick=\{\(\) => openReport\(r\.id\)\}/);
    expect(phone).not.toMatch(/onClick=\{\(\) => setOpenId\(r\.id\)\}/);
    expect(phone).toMatch(/else setOpenId\(null\);\n  \}, \[drLocation\.search, drLocation\.key\]\);/);
    expect(phone).toMatch(/window\.history\.replaceState\(window\.history\.state, "", newUrl\)/);
  });
  test("leaving a report adds an entry, so Back returns to it", () => {
    expect(phone).toMatch(/onBack=\{\(\) => \{ closeReport\(\); setOpenMode\("manual"\); load\(\); \}\}/);
  });
  test("phone steps share one history entry that Back steps out of", () => {
    expect(phone).toMatch(/window\.history\.pushState\(next, ""\)/);
    expect(phone).toMatch(/window\.addEventListener\("popstate", onPop\)/);
    expect(phone).toMatch(/drFlowStep: step/);
  });
});

describe("#39 refresh while typing a note, or on Review", () => {
  const note = read("components/dr/ActivityNoteField.jsx");
  test("the note saves while typing, is kept on the device, and is queued as the page closes", () => {
    expect(note).toMatch(/const SAVE_DELAY_MS = 900;/);
    expect(note).toMatch(/writeDraft\(draftKey, e\.target\.value\)/);
    expect(note).toMatch(/window\.addEventListener\("pagehide", keep\)/);
    expect(phone).toMatch(/draftKey=\{r\.id\}/);
    expect(desk).toMatch(/draftKey=\{r\.id\}/);
  });
  test("a refresh reopens the recorded step (Review included)", () => {
    expect(phone).toMatch(/useState\(\(\) => \{\n\s*try \{ return screenOfStep\(stepInHistory\(window\.history\.state\)\); \}/);
    expect(phone).toMatch(/if \(scr === REVIEW\) return \{ kind: "review" \};/);
  });
});

describe("#30 / #59 / #84 photos open larger", () => {
  test("desktop tiles open the full-size viewer (also for view-only people)", () => {
    expect(desk).toMatch(/onClick=\{\(\) => setLightbox\(\{ photo: p, rowId: r\.id \}\)\}/);
    expect(desk).toMatch(/<div className="pthumb" role="button"/);
    expect(desk).toMatch(/<PhotoLightbox photo=\{lightbox\?\.photo \|\| null\}/);
  });
  test("Photos page tiles open the viewer, with a way to the report", () => {
    const photosPage = read("pages/Photos.jsx");
    expect(photosPage).toMatch(/<PhotoLightbox photo=\{enlarged\}/);
    expect(photosPage).toMatch(/Open daily report/);
    expect(photosPage).toMatch(/onClick=\{\(\) => onOpen\(photo\)\}/);
  });
  test("the viewer loads the full-size file", () => {
    const lb = read("components/dr/PhotoLightbox.jsx");
    expect(lb).toMatch(/loadViewable\(api, "photo", photo\.id/);
    expect(phone).toMatch(/const FlowLightbox = PhotoLightbox;/);
  });
});

describe("#36 / #44 photos are queued before they upload", () => {
  test("both screens queue first and upload from the queue", () => {
    expect(phone).toMatch(/recs\.push\(await queuePhoto\(\{/);
    expect(phone).toMatch(/await uploadQueuedPhotoNow\(api, rec\.id\)/);
    expect(desk).toMatch(/res = await uploadQueuedPhotoNow\(api, rec\.id\)/);
    expect(phone).not.toMatch(/const r = await api\.post\(`\/photo-tray`, fd[^\n]*\n\s*const trayId = r\.data\?\.id;\n\s*if \(!trayId\) continue;/);
  });
  test("a photo already on the report says so", () => {
    expect(phone).toMatch(/This photo is already on the report\./);
    expect(desk).toMatch(/This photo is already on the report\./);
  });
});

describe("#38 newest read of the report wins", () => {
  test("an older answer never replaces a newer one", () => {
    expect(phone).toMatch(/const seq = \+\+reloadSeq\.current;/);
    expect(phone).toMatch(/if \(seq !== reloadSeq\.current\) return;\n\s*setBundle\(/);
  });
});

describe("#43 offline company list", () => {
  test("says the list couldn't load, never 'No subcontractors yet'", () => {
    expect(phone).toMatch(/Couldn't load your subcontractor list while offline\. Type the company name\./);
    expect(phone).toMatch(/subs\.length === 0 && subsState === "ok" && <span className="dr-flow-muted-note">No subcontractors yet/);
  });
  test("the list is fetched when the report opens, so it is on the phone", () => {
    expect(phone).toMatch(/loadCrewCompanies\(project\.id, \{ asOf: String\(report\?\.report_date \|\| ""\)\.slice\(0, 10\) \}\)/);
  });
});

describe("#41 / #46 phone tap targets and long words", () => {
  const css = read("components/dr/drPhoneTargets.css");
  const rule = (sel) => {
    const i = css.indexOf(sel);
    return i < 0 ? "" : css.slice(i, css.indexOf("}", i));
  };
  test("controls named in the finding are at least 44 px", () => {
    [
      "body .dr-flow-steps-x", "body .dr-flow-back[data-testid=\"dr-flow-back-list\"]",
      "body .dr-flow [data-testid^=\"dr-flow\"][data-testid$=\"-toggle\"]",
      "body [data-testid^=\"carried-delay-resolve-\"]", "body .dr-flow-qa", "body .dr-flow-chip",
      "body .dr-flow-rev-edit", "body [data-testid=\"dr-new-button\"]", "body [data-testid^=\"delete-dr-m-\"]",
    ].forEach((sel) => expect(rule(sel)).toMatch(/min-height: 44px/));
    expect(rule("body .dr-flow-thumb-pin, body .dr-flow-thumb-del {")).toMatch(/width: 44px; height: 44px;/);
    expect(read("components/dr/photoLightbox.css")).toMatch(/min-height: 44px; min-width: 44px;/);
    expect(css).toMatch(/@media \(max-width: 767\.98px\)/);
    expect(phone).toMatch(/import "\.\.\/components\/dr\/drPhoneTargets\.css";/);
  });
  test("activity names wrap", () => {
    expect(rule("body .dr-flow-actname")).toMatch(/overflow-wrap: anywhere/);
  });
});

describe("#65 plain wording and MM/DD/YYYY", () => {
  test("no 'locked DR' or 'min N chars' in messages", () => {
    expect(phone).not.toMatch(/on a locked DR\.`/);
    expect(phone).not.toMatch(/\(min \$\{ADD_REASON_MIN\} chars\)/);
    expect(phone).toMatch(/This report has already been submitted\. Type a reason of at least \$\{ADD_REASON_MIN\} characters for the change\./);
  });
  test("Submitted column and phone card use MM/DD/YYYY", () => {
    expect(phone).toMatch(/r\.submitted_at \? formatDateTimeDisplay\(r\.submitted_at\) : "—"/);
    expect(phone).not.toMatch(/new Date\(r\.submitted_at\)\.toLocale/);
  });
  test("voice-note invite only for people who can record", () => {
    expect(desk).toMatch(/\{viewOnly\s*\? "Voice notes recorded on this report\."\s*: "Prefer to talk instead of type\? Record a short voice note\."\}/);
  });
});
