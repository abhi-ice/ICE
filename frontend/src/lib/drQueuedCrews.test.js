import {
  queuedCrewChanges, applyQueuedCrews, applyCrewEdit, isCrewAlreadyGone, crewSaveErrorText,
} from "./drQueuedCrews";
import { crewHoursLabel } from "./crewHours";

const RID = "dr-1";
const saved = [
  { id: "c1", company_name: "Acme", trade: "Electrical", headcount: 3, hours_per_person: 8, total_hours: 24, schedule_activity_id: "t1" },
  { id: "c2", company_name: "Bolt", trade: "Plumbing", headcount: 2, hours_per_person: 8, total_hours: 16, schedule_activity_id: "t1" },
  {
    id: "c3", company_name: "Core", trade: "Drywall", headcount: 3, hours_per_person: 6.87, total_hours: 20.6,
    hour_groups: [{ workers: 1, hours: 4.6 }, { workers: 2, hours: 8 }], schedule_activity_id: "t2",
  },
];

describe("queuedCrewChanges", () => {
  test("reads adds, removals and changes for this report only", () => {
    const q = [
      { id: "req_1", method: "POST", url: `/daily-reports/${RID}/presence`, data: { company_name: "New Co", trade: "Masonry", headcount: 2, hours_per_person: 8, schedule_activity_id: "t1" } },
      { id: "req_2", method: "POST", url: "/daily-reports/other/presence", data: { company_name: "Elsewhere" } },
      { id: "req_3", method: "DELETE", url: "/daily-presence/c2?reason=crew%20left%20the%20site", data: null },
      { id: "req_4", method: "PATCH", url: "/daily-presence/c1", data: { headcount: 4, hours_per_person: 6, edit_reason: "x" } },
      { id: "req_5", method: "PATCH", url: "/daily-presence/c1", data: { notes: "late start" } },
      { id: "req_6", method: "PATCH", url: "/daily-report-activities/row1", data: { pct_complete_end_of_day: 40 } },
    ];
    const ch = queuedCrewChanges(q, RID);
    expect(ch.added).toHaveLength(1);
    expect(ch.added[0]).toMatchObject({ id: "req_1", company_name: "New Co", _queued: true });
    expect([...ch.removedIds]).toEqual(["c2"]);
    expect(ch.edits.c1).toMatchObject({ headcount: 4, hours_per_person: 6, notes: "late start" });
  });

  test("held saves and broken entries are ignored; bad input gives nothing", () => {
    const q = [
      { id: "r1", method: "DELETE", url: "/daily-presence/c1", held: { code: "report_not_draft" } },
      null, { method: "POST" }, { id: "r2", method: "POST", url: `/daily-reports/${RID}/presence`, data: "oops" },
    ];
    const ch = queuedCrewChanges(q, RID);
    expect(ch.added).toEqual([]);
    expect(ch.removedIds.size).toBe(0);
    expect(queuedCrewChanges(null, RID).added).toEqual([]);
  });

  test("a removal after a change wins", () => {
    const ch = queuedCrewChanges([
      { id: "a", method: "PATCH", url: "/daily-presence/c1", data: { notes: "x" } },
      { id: "b", method: "DELETE", url: "/daily-presence/c1" },
    ], RID);
    expect(ch.removedIds.has("c1")).toBe(true);
    expect(ch.edits.c1).toBeUndefined();
  });
});

describe("applyQueuedCrews", () => {
  test("added crews show once, removed crews disappear, changed crews show new values", () => {
    const q = [
      { id: "req_1", method: "POST", url: `/daily-reports/${RID}/presence`, data: { company_name: "New Co", headcount: 2, hours_per_person: 8, schedule_activity_id: "t1" } },
      { id: "req_3", method: "DELETE", url: "/daily-presence/c2?reason=abc", data: null },
      { id: "req_4", method: "PATCH", url: "/daily-presence/c3", data: { headcount: 3, hours_per_person: 6 } },
    ];
    const shown = applyQueuedCrews(saved, queuedCrewChanges(q, RID));
    expect(shown.map((p) => p.id)).toEqual(["c1", "c3", "req_1"]);
    const c3 = shown.find((p) => p.id === "c3");
    // Simple hours replace the old rows of different hours.
    expect(crewHoursLabel(c3)).toBe("3×6h");
    expect(c3._queuedEdit).toBe(true);
    expect(shown.find((p) => p.id === "req_1")._queued).toBe(true);
  });

  test("crews known to be gone are left out; nothing queued changes nothing", () => {
    expect(applyQueuedCrews(saved, null, new Set(["c1"])).map((p) => p.id)).toEqual(["c2", "c3"]);
    expect(applyQueuedCrews(saved, null, ["c2"]).map((p) => p.id)).toEqual(["c1", "c3"]);
    expect(applyQueuedCrews(saved, null)).toEqual(saved);
    expect(applyQueuedCrews(null, null)).toEqual([]);
  });

  test("a queued add already on the list is not shown twice", () => {
    const ch = { added: [{ id: "c1", _queued: true }], removedIds: new Set(), edits: {} };
    expect(applyQueuedCrews(saved, ch).filter((p) => p.id === "c1")).toHaveLength(1);
  });
});

describe("applyCrewEdit", () => {
  test("different-hours rows replace the old figures and the reason is not shown", () => {
    const row = applyCrewEdit(saved[0], {
      headcount: 3, hour_groups: [{ workers: 1, hours: 4 }, { workers: 2, hours: 8 }], edit_reason: "reason text",
    });
    expect(crewHoursLabel(row)).toBe("1×4h + 2×8h = 20h");
    expect(row.edit_reason).toBeUndefined();
  });
  test("a notes-only change keeps the hours", () => {
    const row = applyCrewEdit(saved[2], { notes: "n" });
    expect(crewHoursLabel(row)).toBe("1×4.6h + 2×8h = 20.6h");
  });
});

describe("crew error wording", () => {
  const err = (status, detail) => ({ response: { status, data: { detail } } });
  test("not found on a saved crew means it was already removed", () => {
    expect(isCrewAlreadyGone(err(404, "Presence row not found"))).toBe(true);
    expect(isCrewAlreadyGone(err(422, "x"))).toBe(false);
    expect(isCrewAlreadyGone(new Error("Network Error"))).toBe(false);
    const t = crewSaveErrorText(err(404, "Presence row not found"), "Removing the crew");
    expect(t).toMatch(/already removed/);
    expect(t).not.toMatch(/Presence row/);
  });
  test("not found on an add is not called 'already removed'", () => {
    const t = crewSaveErrorText(err(404, "Daily report not found"), "The crew", { existing: false });
    expect(t).not.toMatch(/already removed/);
  });
  test("developer wording from the server is never shown", () => {
    const a = crewSaveErrorText(err(422, "hours_per_person: Input should be a valid number"), "The crew");
    expect(a).not.toMatch(/hours_per_person|Input should/);
    expect(a).toMatch(/^The crew wasn't saved/);
    const b = crewSaveErrorText(err(422, [{ loc: ["body", "edit_reason"], msg: "String should have at most 500 characters" }]), "The crew change");
    expect(b).not.toMatch(/edit_reason|String should/);
  });
  test("plain server messages are kept", () => {
    expect(crewSaveErrorText(err(422, "Workers must be at least 1."), "The crew"))
      .toBe("The crew wasn't saved: Workers must be at least 1.");
  });
});
