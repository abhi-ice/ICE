// Crew fixes from the 11/30/2026 staging re-check (second round).
import { crewFill, tradeOptions, canonicalTrade, crewSizeProblem } from "./crewFill";
import { parseCarryGuard, stringifyCarryGuard, tasksToCarry, carryRowsFor, dayGap } from "./crewCarry";
import { namesMissingByCard } from "../components/dr/WorkerNamesInput";
import { reportDay, laterDraftWarning } from "./progressLimits";

const cos = [
  { name: "Hudson Concrete", trade: "Concrete",
    last_crew: { worker_names: ["Ann Lee", "Raj Nguyen", "Raj Delgado", "Jamal Vargas"], headcount: 4, hours_per_person: 8, trade: "Concrete", report_date: "2026-11-05" } },
  { name: "Summit Drywall", trade: "Drywall",
    last_crew: { worker_names: ["Sue Park", "Tom Bell"], headcount: 2, hours_per_person: 8, trade: "Drywall", report_date: "2026-11-20" } },
  { name: "Nobody Yet", trade: "Painting", last_crew: null },
];
const fresh = { names: [], headcount: 3, hours: 8, trade: "" };

describe("switching company after editing one name", () => {
  test("keeps the typed name, replaces the other company's filled names", () => {
    const a = crewFill(cos, "Hudson Concrete", fresh);
    const edited = ["Typed Person", ...a.names.slice(1)];
    const b = crewFill(cos, "Summit Drywall", { names: edited, headcount: a.headcount, hours: a.hours, trade: a.trade, auto: a.auto });
    expect(b.names).toEqual(["Typed Person", "Sue Park", "Tom Bell"]);
    expect(b.names).not.toContain("Raj Nguyen");
    expect(b.headcount).toBe(3);
    expect(b.trade).toBe("Drywall");
    expect(b.filledNames).toEqual(["Sue Park", "Tom Bell"]);
    // Switching again: still only the typed name is kept.
    const c = crewFill(cos, "Nobody Yet", { names: b.names, headcount: b.headcount, hours: b.hours, trade: b.trade, auto: b.auto });
    expect(c.names).toEqual(["Typed Person"]);
  });
  test("names hidden by a lower count don't stop the new company's names", () => {
    const a = crewFill(cos, "Hudson Concrete", fresh);
    // Count lowered to 1 and the visible box cleared; 3 hidden names remain.
    const now = { names: ["", ...a.names.slice(1)], headcount: 1, hours: 8, trade: a.trade, auto: a.auto };
    const b = crewFill(cos, "Summit Drywall", now);
    expect(b.names).toEqual(["Sue Park", "Tom Bell"]);
    expect("headcount" in b).toBe(false); // he set the count himself
  });
  test("names he typed before picking any company are left alone", () => {
    const f = crewFill(cos, "Summit Drywall", { ...fresh, names: ["Own Worker"] });
    expect("names" in f).toBe(false);
  });
});

describe("trade step", () => {
  const OPT = ["Concrete", "Drywall", "Electrical"].map((t) => ({ label: t, value: t }));
  test("a trade already on the list shows once", () => {
    expect(tradeOptions("Concrete", OPT)).toBe(OPT);
    expect(tradeOptions("concrete ", OPT)).toBe(OPT);
    expect(tradeOptions("Concrete", ["Concrete", "Drywall"])).toEqual(["Concrete", "Drywall"]);
  });
  test("a trade not on the list is added once, in the list's shape", () => {
    expect(tradeOptions("Abatement", OPT)[0]).toEqual({ label: "Abatement", value: "Abatement" });
    expect(tradeOptions("Abatement", OPT)).toHaveLength(4);
    expect(tradeOptions("Abatement", ["Concrete"])).toEqual(["Abatement", "Concrete"]);
    expect(tradeOptions("", OPT)).toBe(OPT);
  });
  test("uses the list's spelling so the usual chip shows selected", () => {
    expect(canonicalTrade("concrete", OPT)).toBe("Concrete");
    expect(canonicalTrade(" Abatement ", OPT)).toBe("Abatement");
  });
});

describe("crew size check", () => {
  test("at least 1 whole worker", () => {
    expect(crewSizeProblem(-3, 8)).toMatch(/at least 1 worker/);
    expect(crewSizeProblem(0, 8)).toMatch(/at least 1 worker/);
    expect(crewSizeProblem("", 8)).toMatch(/at least 1 worker/);
    expect(crewSizeProblem(2.5, 8)).toMatch(/whole number/);
    expect(crewSizeProblem(1000, 8)).toMatch(/at most 999/);
    expect(crewSizeProblem(600, 8)).toBe("");
    expect(crewSizeProblem(3, 8)).toBe("");
    expect(crewSizeProblem(3)).toBe("");
  });
  test("hours between 0.5 and 24", () => {
    expect(crewSizeProblem(3, -5)).toMatch(/between 0.5 and 24/);
    expect(crewSizeProblem(3, 0)).toMatch(/between 0.5 and 24/);
    expect(crewSizeProblem(3, 25)).toMatch(/between 0.5 and 24/);
    expect(crewSizeProblem(3, "abc")).toMatch(/between 0.5 and 24/);
    expect(crewSizeProblem(3, 24)).toBe("");
    expect(crewSizeProblem(3, 0.5)).toBe("");
  });
});

describe("carry crews forward per activity", () => {
  test("old one-word markers", () => {
    expect(parseCarryGuard(null)).toEqual({ all: false, tasks: [] });
    expect(parseCarryGuard("none")).toEqual({ all: false, tasks: [] });
    expect(parseCarryGuard("error")).toEqual({ all: false, tasks: [] });
    expect(parseCarryGuard("done")).toEqual({ all: true, tasks: [] });
    expect(parseCarryGuard(stringifyCarryGuard({ tasks: ["t1", "t1", "t2"] }))).toEqual({ all: false, tasks: ["t1", "t2"] });
  });
  test("a report opened empty still carries when the first activity is added", () => {
    // First open: no activities, nothing to do, nothing marked.
    expect(tasksToCarry([], [], parseCarryGuard(null))).toEqual([]);
    // The activity is added: it is carried now.
    expect(tasksToCarry(["t1"], [], parseCarryGuard("none"))).toEqual(["t1"]);
  });
  test("handled activities and activities with a crew are skipped", () => {
    const guard = parseCarryGuard(stringifyCarryGuard({ tasks: ["t1"] }));
    expect(tasksToCarry(["t1", "t2", "t3"], [{ schedule_activity_id: "t3" }], guard)).toEqual(["t2"]);
    expect(tasksToCarry(["t1", "t2"], [], { all: true, tasks: [] })).toEqual([]);
  });
  test("only the prior report's crews on those activities", () => {
    const prior = [{ id: "a", schedule_activity_id: "t1" }, { id: "b", schedule_activity_id: "t2" }, { id: "c" }];
    expect(carryRowsFor(["t2"], prior).map((p) => p.id)).toEqual(["b"]);
    expect(carryRowsFor(["t9"], prior)).toEqual([]);
  });
  test("day gap", () => {
    expect(dayGap("2026-11-30", "2026-12-01")).toBe(1);
    expect(dayGap("2026-11-27", "2026-12-01")).toBe(4);
    expect(Number.isNaN(dayGap("", "2026-12-01"))).toBe(true);
  });
});

describe("missing names reminder", () => {
  test("counts every card, unplanned work included", () => {
    const planned = { row: { id: "p" }, crew: [{ headcount: 2, worker_names: ["A", "B"] }] };
    const unplanned = { row: { id: "u" }, crew: [{ headcount: 2, worker_names: [] }] };
    const gaps = namesMissingByCard([planned, unplanned]);
    expect(gaps.map((g) => [g.mm.row.id, g.n])).toEqual([["u", 2]]);
  });
  test("custom crew reader", () => {
    const gaps = namesMissingByCard([{ r: "x" }], () => [{ headcount: 3, worker_names: ["A"] }]);
    expect(gaps[0].n).toBe(2);
  });
});

describe("progress warning dates", () => {
  test("MM/DD/YYYY", () => {
    expect(reportDay("2026-12-01")).toBe("12/01/2026");
    expect(laterDraftWarning({ progress_later_draft: 22, progress_later_draft_from: "2026-12-01" }, 50))
      .toMatch(/^The 12\/01\/2026 report/);
  });
});
