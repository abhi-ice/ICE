// Daily report screens: fixes from the 12/31/2026 regression pass.
// Rules are tested directly; screen wiring is checked in the source, like
// drScreens1230.test.js.
import fs from "fs";
import path from "path";
import { queuedCrewChanges, applyQueuedCrews, isSavedCopyOfQueuedAdd } from "../../lib/drQueuedCrews";
import { progressSliderStep, progressLimitNote } from "../../lib/progressLimits";
import { photoIdsKey } from "../../lib/photoIdsKey";

const SRC = path.join(__dirname, "..", "..");
const read = (rel) => fs.readFileSync(path.join(SRC, rel), "utf8").replace(/\r\n/g, "\n");
const desk = read("components/dr/DrGuidedDesktop.jsx");
const phone = read("pages/DailyReports.jsx");

describe("1. photo reviews are fetched only when the photos change", () => {
  test("the key ignores order, repeats and blanks", () => {
    expect(photoIdsKey(["b", "a", "a", null, ""])).toBe("a|b");
    expect(photoIdsKey(["a", "b"])).toBe(photoIdsKey(["b", "a"]));
    expect(photoIdsKey(["a"])).not.toBe(photoIdsKey(["a", "c"]));
    expect(photoIdsKey(null)).toBe("");
  });
  test("the reviews fetch keys on the report and the photo ids, and waits for a connection", () => {
    const i = phone.indexOf("/photo-reviews`)", phone.indexOf("function FlowPhotos("));
    expect(i).toBeGreaterThan(0);
    const block = phone.slice(phone.lastIndexOf("useEffect(", i), phone.indexOf("]);", i) + 3);
    expect(block).toMatch(/if \(!isOnline\) return undefined;/);
    expect(block).toMatch(/\[dailyReportId, photoKey, isOnline\]\);$/);
    expect(block).not.toMatch(/\[dailyReportId, photos\]/);
    expect(phone).toMatch(/const photoKey = photoIdsKey\(photoIds\);/);
    expect(phone).toMatch(/window\.addEventListener\("online", on\)/);
  });
});

describe("2. a crew whose save answer was lost shows once", () => {
  const RID = "dr-9";
  const body = { daily_report_id: RID, company_name: "Acme", trade: "Electrical", headcount: 3, hours_per_person: 8, schedule_activity_id: "t1", shift: "first" };
  const queued = (over = {}, at = "2026-12-31T14:00:30.000Z") => ({
    id: "req_1", method: "POST", url: `/daily-reports/${RID}/presence`, data: { ...body, ...over }, createdAt: at,
  });
  const savedCopy = { id: "c-srv", ...body, total_hours: 24, worker_names: [], created_at: "2026-12-31T14:00:05.000Z" };

  test("the saved crew stands in for the queued add (no 'waiting to sync' copy)", () => {
    const shown = applyQueuedCrews([savedCopy], queuedCrewChanges([queued()], RID));
    expect(shown.map((c) => c.id)).toEqual(["c-srv"]);
  });
  test("the queue itself is not changed (display only)", () => {
    const q = [queued()];
    applyQueuedCrews([savedCopy], queuedCrewChanges(q, RID));
    expect(q).toHaveLength(1);
  });
  test("a different crew still shows as waiting", () => {
    for (const over of [{ headcount: 4 }, { company_name: "Bolt" }, { trade: "Plumbing" }, { schedule_activity_id: "t2" }, { hours_per_person: 6 }]) {
      const shown = applyQueuedCrews([savedCopy], queuedCrewChanges([queued(over)], RID));
      expect(shown.map((c) => c.id)).toEqual(["c-srv", "req_1"]);
    }
  });
  test("an identical crew saved long before the add was queued is a real second crew", () => {
    const old = { ...savedCopy, created_at: "2026-12-31T09:00:00.000Z" };
    const shown = applyQueuedCrews([old], queuedCrewChanges([queued()], RID));
    expect(shown.map((c) => c.id)).toEqual(["c-srv", "req_1"]);
  });
  test("each saved crew stands in for one queued add only", () => {
    const q = [queued(), { ...queued(), id: "req_2" }];
    const shown = applyQueuedCrews([savedCopy], queuedCrewChanges(q, RID));
    expect(shown.map((c) => c.id)).toEqual(["c-srv", "req_2"]);
  });
  test("matching details: case and spaces, company from sub_name, crews with rows of hours", () => {
    expect(isSavedCopyOfQueuedAdd({ ...savedCopy, company_name: " acme " }, { ...body })).toBe(true);
    expect(isSavedCopyOfQueuedAdd(savedCopy, { ...body, company_name: undefined, sub_name: "Acme" })).toBe(true);
    const groups = [{ workers: 1, hours: 4.6 }, { workers: 2, hours: 8 }];
    const s = { ...savedCopy, hour_groups: groups, hours_per_person: 6.87 };
    expect(isSavedCopyOfQueuedAdd(s, { ...body, hour_groups: [...groups].reverse(), hours_per_person: 8 })).toBe(true);
    expect(isSavedCopyOfQueuedAdd(s, { ...body, hour_groups: [{ workers: 3, hours: 8 }] })).toBe(false);
    expect(isSavedCopyOfQueuedAdd({ ...savedCopy, worker_names: ["Ann"] }, { ...body, worker_names: ["Bob"] })).toBe(false);
    // Older queue entries with no time: matched on details alone.
    expect(isSavedCopyOfQueuedAdd(savedCopy, { ...body })).toBe(true);
    expect(isSavedCopyOfQueuedAdd(null, body)).toBe(false);
  });
});

describe("3. the progress slider reaches a limit that is not a multiple of 5", () => {
  const row = (ceiling) => ({ progress_ceiling: ceiling, progress_ceiling_from: "2027-01-04" });
  test("step 5 normally, 1 when a limit or the value is off the 5s", () => {
    expect(progressSliderStep({}, 40)).toBe(5);
    expect(progressSliderStep(row(50), 40)).toBe(5);
    expect(progressSliderStep(row(6), 5)).toBe(1);
    expect(progressSliderStep({ progress_floor: 12, progress_floor_from: "2026-12-01" }, 20)).toBe(1);
    expect(progressSliderStep({}, 37)).toBe(1);
  });
  test("the note explains the limit at it and one step short of it", () => {
    expect(progressLimitNote(row(6), 6, 1)).toMatch(/Can't go above 6% — set on the 01\/04\/2027 report/);
    expect(progressLimitNote(row(50), 46, 5)).toMatch(/Can't go above 50%/);
    expect(progressLimitNote(row(50), 45, 5)).toBe("");
    expect(progressLimitNote(row(6), 5)).toBe("");
    expect(progressLimitNote({}, 100, 5)).toBe("");
  });
  test("the desktop slider uses the step and the note", () => {
    expect(desk).toMatch(/step=\{progressSliderStep\(m\.row, m\.pct\)\}/);
    expect(desk).not.toMatch(/className="progrange" min="0" max="100" step="5"/);
    expect(desk).toMatch(/progressLimitNote\(m\.row, m\.pct, progressSliderStep\(m\.row, m\.pct\)\)/);
    // The phone slider already moves in steps of 1.
    expect(read("components/dr/EodSlider.jsx")).toMatch(/type="range" min="0" max="100" step="1"/);
  });
});

describe("5. no 'DR' in words people read", () => {
  test("old wording is gone", () => {
    const files = {
      "pages/DailyReports.jsx": ["<Upload /> Upload DR Template", "after the DR was submitted", "This DR has no activities",
        "Supplement to DR", "AI fills DR", "submit a blank DR", "today's DR\"", "to this DR via"],
      "pages/DrTemplate.jsx": ["\"Client DR Template\"", "DR data", "client DR template"],
      "pages/GatingEntityDetail.jsx": ["DR status"],
      "pages/Approvals.jsx": ["\"DR activity\""],
      "components/ai/CopilotPanel.jsx": ["DR scope", "DR context attached"],
    };
    for (const [f, olds] of Object.entries(files)) {
      const src = read(f);
      for (const o of olds) expect(`${f}: ${src.includes(o)}`).toBe(`${f}: false`);
    }
  });
  test("new wording is in place", () => {
    expect(phone).toMatch(/Upload Daily Report Template/);
    expect(phone).toMatch(/This daily report has no activities or events/);
    expect(read("pages/DrTemplate.jsx")).toMatch(/"Client Daily Report Template"/);
    expect(read("pages/GatingEntityDetail.jsx")).toMatch(/<th>Daily report status<\/th>/);
    expect(read("pages/Approvals.jsx")).toMatch(/"Daily report activity"/);
    expect(read("components/ai/CopilotPanel.jsx")).toMatch(/Daily report context attached/);
  });
});
