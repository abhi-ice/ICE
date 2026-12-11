import {
  parseDecimal, checkHours, checkWorkers, crewTotalHours, crewHeadcount, crewHoursLabel,
  sumCrewHours, sumCrewHeadcount, validateCrewSize, crewSizeFromRow, toMixed, toSimple,
  crewRecreatePayload, crewSizeSummary, MAX_HOUR_GROUPS,
} from "./crewHours";
import { urlWithParams } from "./drOfflineSync";
import { mainScriptIn, isNewerVersion } from "./appVersionCheck";

describe("crew hours: reading rows", () => {
  const mixed = { headcount: 3, hours_per_person: 6.87, total_hours: 20.6,
    hour_groups: [{ workers: 1, hours: 4.6 }, { workers: 2, hours: 8 }] };
  const simple = { headcount: 3, hours_per_person: 8 };

  test("total hours prefer the server total, then the rows, then workers × hours", () => {
    expect(crewTotalHours(mixed)).toBe(20.6);
    expect(crewTotalHours({ ...mixed, total_hours: undefined })).toBe(20.6);
    expect(crewTotalHours(simple)).toBe(24);
    expect(crewTotalHours(null)).toBe(0);
    // Older rows come back with total_hours 0 (the field's default): fall
    // back to workers × hours each instead of showing 0.
    expect(crewTotalHours({ headcount: 3, hours_per_person: 8, total_hours: 0 })).toBe(24);
  });

  test("labels show the breakdown for a mixed crew", () => {
    expect(crewHoursLabel(mixed)).toBe("1×4.6h + 2×8h = 20.6h");
    expect(crewHoursLabel(simple)).toBe("3×8h");
    expect(crewHoursLabel({ headcount: 0 })).toBe("");
  });

  test("sums over many rows use each row's total", () => {
    expect(sumCrewHours([mixed, simple])).toBe(44.6);
    expect(sumCrewHeadcount([mixed, simple])).toBe(6);
    expect(crewHeadcount(mixed)).toBe(3);
  });
});

describe("crew hours: checking typed values", () => {
  test("decimals accept a comma", () => {
    expect(parseDecimal("4,6")).toBe(4.6);
    expect(parseDecimal(" 8 ")).toBe(8);
    expect(Number.isNaN(parseDecimal("abc"))).toBe(true);
    expect(Number.isNaN(parseDecimal(""))).toBe(true);
  });

  test("hours: more than 0, at most 24, one decimal place", () => {
    expect(checkHours("4.6")).toEqual({ ok: true, value: 4.6 });
    expect(checkHours("4,6").ok).toBe(true);
    expect(checkHours("0").ok).toBe(false);
    expect(checkHours("24.5").ok).toBe(false);
    expect(checkHours("7.25").ok).toBe(false);
    expect(checkHours("x").ok).toBe(false);
  });

  test("workers: whole numbers of at least 1", () => {
    expect(checkWorkers("3")).toEqual({ ok: true, value: 3 });
    expect(checkWorkers("1.5").ok).toBe(false);
    expect(checkWorkers("0").ok).toBe(false);
    expect(checkWorkers("-2").ok).toBe(false);
  });
});

describe("crew hours: form to request", () => {
  test("simple crew sends workers and hours each", () => {
    const r = validateCrewSize({ mode: "simple", workers: "2", hours: "4.6", groups: [] });
    expect(r.ok).toBe(true);
    expect(r.payload).toEqual({ headcount: 2, hours_per_person: 4.6 });
    expect(r.totalHours).toBe(9.2);
  });

  test("mixed crew sends hour_groups and the head count", () => {
    const r = validateCrewSize({ mode: "mixed", groups: [{ workers: "1", hours: "4.6" }, { workers: "2", hours: "8" }] });
    expect(r.ok).toBe(true);
    expect(r.payload).toEqual({ headcount: 3, hour_groups: [{ workers: 1, hours: 4.6 }, { workers: 2, hours: 8 }] });
    expect(r.totalHours).toBe(20.6);
    expect(crewSizeSummary({ mode: "mixed", groups: [{ workers: "1", hours: "4.6" }, { workers: "2", hours: "8" }] }))
      .toBe("1×4.6h + 2×8h = 20.6 h");
  });

  test("a single mixed row is sent as a simple crew", () => {
    const r = validateCrewSize({ mode: "mixed", groups: [{ workers: "4", hours: "7.5" }] });
    expect(r.payload).toEqual({ headcount: 4, hours_per_person: 7.5 });
  });

  test("bad rows name the row", () => {
    const r = validateCrewSize({ mode: "mixed", groups: [{ workers: "1", hours: "4.6" }, { workers: "1.5", hours: "8" }] });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/^Row 2:/);
    const many = Array.from({ length: MAX_HOUR_GROUPS + 1 }, () => ({ workers: "1", hours: "8" }));
    expect(validateCrewSize({ mode: "mixed", groups: many }).ok).toBe(false);
    expect(validateCrewSize({ mode: "mixed", groups: [] }).ok).toBe(false);
  });

  test("switching modes keeps the crew", () => {
    const m = toMixed({ mode: "simple", workers: "3", hours: "8", groups: [] });
    expect(m.mode).toBe("mixed");
    expect(m.groups.reduce((s, g) => s + Number(g.workers), 0)).toBe(3);
    const back = toSimple({ ...m, groups: [{ workers: "1", hours: "4.6" }, { workers: "2", hours: "8" }] });
    expect(back.mode).toBe("simple");
    expect(back.workers).toBe("3");
  });

  test("an existing row opens in the right mode", () => {
    expect(crewSizeFromRow({ headcount: 3, hour_groups: [{ workers: 1, hours: 4.6 }, { workers: 2, hours: 8 }] }).mode).toBe("mixed");
    expect(crewSizeFromRow({ headcount: 2, hours_per_person: 9.5 })).toEqual({ mode: "simple", workers: "2", hours: "9.5", groups: [] });
  });

  test("undo payload rebuilds the removed crew, mixed hours included", () => {
    const p = crewRecreatePayload({ trade: "Demolition", company_name: "Dua", headcount: 3,
      hours_per_person: 6.87, hour_groups: [{ workers: 1, hours: 4.6 }, { workers: 2, hours: 8 }],
      schedule_activity_id: "t1", daily_report_id: "r1", id: "x", tenant_id: "y" });
    expect(p).toEqual({ trade: "Demolition", company_name: "Dua", headcount: 3, notes: "",
      schedule_activity_id: "t1", shift: "first", daily_report_id: "r1",
      hour_groups: [{ workers: 1, hours: 4.6 }, { workers: 2, hours: 8 }] });
    const s = crewRecreatePayload({ trade: "Electrical", headcount: 2, hours_per_person: 8, daily_report_id: "r1" });
    expect(s.hours_per_person).toBe(8);
    expect(s.hour_groups).toBeUndefined();
  });
});

describe("offline queue keeps query params", () => {
  test("params go into the queued url", () => {
    expect(urlWithParams("/daily-presence/abc", { reason: "crew left at noon" }))
      .toBe("/daily-presence/abc?reason=crew%20left%20at%20noon");
    expect(urlWithParams("/x?a=1", { b: 2, c: null })).toBe("/x?a=1&b=2");
    expect(urlWithParams("/x", undefined)).toBe("/x");
    expect(urlWithParams("/x", {})).toBe("/x");
  });
});

describe("new-version check", () => {
  test("finds the main script and spots a newer one", () => {
    const html = '<script defer src="/static/js/main.abc123ef.js"></script>';
    expect(mainScriptIn(html)).toBe("/static/js/main.abc123ef.js");
    expect(isNewerVersion("/static/js/main.abc123ef.js", html)).toBe(false);
    expect(isNewerVersion("/static/js/main.0000aaaa.js", html)).toBe(true);
    expect(isNewerVersion(null, html)).toBe(false);
    expect(isNewerVersion("/static/js/main.0000aaaa.js", "<html></html>")).toBe(false);
  });
});

describe("crew size: one limit on every screen (merge 12/11/2026)", () => {
  test("at most 999 workers, the same as the server (live's limit)", () => {
    expect(checkWorkers(999).ok).toBe(true);
    expect(checkWorkers(1000)).toEqual({ ok: false, error: "Workers can be at most 999." });
    expect(validateCrewSize({ mode: "simple", workers: "1000", hours: "8" }).ok).toBe(false);
    expect(validateCrewSize({ mode: "simple", workers: "600", hours: "8" }).ok).toBe(true);
    const rows = [{ workers: "600", hours: "8" }, { workers: "400", hours: "4" }];
    const v = validateCrewSize({ mode: "mixed", groups: rows });
    expect(v.ok).toBe(false);
    expect(v.error).toMatch(/at most 999 workers in all/);
    expect(validateCrewSize({ mode: "mixed", groups: [{ workers: "600", hours: "8" }, { workers: "399", hours: "4" }] }).ok).toBe(true);
  });
});
