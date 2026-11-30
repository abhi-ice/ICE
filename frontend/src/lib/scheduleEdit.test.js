// Schedule activity editing helpers (2026-11-30 staging regression).
import {
  predecessorsToText, parsePredecessor, parsePredecessorsText,
  canWriteSchedule, nowFloatText, recomputeSuccessText, recomputeErrorText, apiErrorText,
} from "./scheduleEdit";

describe("predecessor box round trip", () => {
  const stored = [
    { code: "A100", type: "SS", lag_days: 2 },
    { code: "A110", type: "FS", lag_days: 0 },
    { code: "22", type: "FS", lag_days: -3 },
    { code: "5", type: "FF", lag_days: 7 },
    { code: "9", type: "SF", lag_days: 0 },
  ];

  test("box shows readable text, never [object Object]", () => {
    const text = predecessorsToText(stored);
    expect(text).toBe("A100SS+2d, A110, 22FS-3d, 5FF+7d, 9SF+0d");
    expect(text).not.toMatch(/object/);
    expect(predecessorsToText([])).toBe("");
    expect(predecessorsToText(undefined)).toBe("");
    expect(predecessorsToText(["F150", "F120"])).toBe("F150, F120");
  });

  test("unchanged text parses back to exactly the stored links", () => {
    expect(parsePredecessorsText(predecessorsToText(stored))).toEqual(stored);
  });

  test("hand-typed variants are understood", () => {
    expect(parsePredecessor("F150")).toEqual({ code: "F150", type: "FS", lag_days: 0 });
    expect(parsePredecessor(" A100 ss +2 ")).toEqual({ code: "A100", type: "SS", lag_days: 2 });
    expect(parsePredecessor("A100 SS")).toEqual({ code: "A100", type: "SS", lag_days: 0 });
    expect(parsePredecessor("1.5FS-1")).toEqual({ code: "1.5", type: "FS", lag_days: -1 });
    expect(parsePredecessor("")).toBeNull();
    expect(parsePredecessorsText("1.2, , 1.5")).toEqual([
      { code: "1.2", type: "FS", lag_days: 0 },
      { code: "1.5", type: "FS", lag_days: 0 },
    ]);
  });
});

describe("who may change the schedule", () => {
  test("matches the server's schedule roles", () => {
    ["admin", "pm", "pe", "scheduling_engineer", " PM "].forEach((r) => expect(canWriteSchedule(r)).toBe(true));
    ["viewer", "super", "foreman", "submittal_tech", "", undefined].forEach((r) => expect(canWriteSchedule(r)).toBe(false));
  });
});

describe("messages", () => {
  test("recompute finish is MM/DD/YYYY", () => {
    expect(recomputeSuccessText({ critical_count: 11, project_finish: "2027-03-04" }))
      .toBe("Critical path updated. 11 on critical path. Finish: 03/04/2027");
  });

  test("a loop names the activities", () => {
    const msg = recomputeErrorText({ error: "cycle_detected", cycle: ["Z900", "Z901", "Z900"] });
    expect(msg).toContain("Z900 → Z901 → Z900");
  });

  test("server refusal text is shown plainly", () => {
    expect(apiErrorText({ response: { data: { detail: "Only an admin can." } } }, "x")).toBe("Only an admin can.");
    expect(apiErrorText({ message: "Network Error" }, "Could not save.")).toBe("Could not save.");
  });

  test("delay page float: remaining, else labelled original", () => {
    expect(nowFloatText({ remaining_float_days: -10, total_float_days: 1 })).toBe("remaining float -10d");
    expect(nowFloatText({ total_float_days: 1 })).toBe("original float 1d");
  });
});
