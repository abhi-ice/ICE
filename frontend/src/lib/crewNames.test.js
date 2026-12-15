import { fitNames, cleanNames, missingNames, namesLimitNote, editStartCount, MAX_NAME_BOXES } from "../components/dr/WorkerNamesInput";
import { dispositionFilename } from "./download";

describe("worker name helpers", () => {
  test("one box per worker, kept names first", () => {
    expect(fitNames(["A", "B"], 3)).toEqual(["A", "B", ""]);
    expect(fitNames(["A", "B", "C"], 2)).toEqual(["A", "B"]);
    expect(cleanNames(["  Ann   Lee ", ""], 2)).toEqual(["Ann Lee", ""]);
  });
  test("missing names counts blank boxes only; workers over the box limit need no name", () => {
    expect(missingNames(["A", " "], 3)).toBe(2);
    expect(missingNames(["A", "B"], 2)).toBe(0);
    const all = Array.from({ length: MAX_NAME_BOXES }, (_, i) => `W${i + 1}`);
    expect(missingNames(all, 500)).toBe(0);
    expect(missingNames(all, 501)).toBe(0);
    expect(missingNames(all, 999)).toBe(0);
    expect(missingNames(all.slice(1), 999)).toBe(1);
    expect(missingNames([], 999)).toBe(MAX_NAME_BOXES);
    expect(namesLimitNote(500)).toBe("");
    expect(namesLimitNote(501)).toBe("Names are kept for the first 500 workers.");
  });
  test("edit screen never starts below the saved names", () => {
    expect(editStartCount({ headcount: 0, worker_names: ["A", "B", "C"] })).toBe(3);
    expect(editStartCount({ headcount: 4, worker_names: ["A"] })).toBe(4);
    expect(editStartCount({})).toBe(1);
  });
});

describe("download file name", () => {
  test("prefers the accented UTF-8 name", () => {
    expect(dispositionFilename(`attachment; filename="Cafe.xlsx"; filename*=UTF-8''Caf%C3%A9.xlsx`)).toBe("Café.xlsx");
    expect(dispositionFilename('attachment; filename="Plain.xlsx"')).toBe("Plain.xlsx");
    expect(dispositionFilename("")).toBe(null);
  });
});

describe("fill a new crew from the company's last crew", () => {
  const { crewFill, companyFor } = require("./crewFill");
  const cos = [
    { name: "Metro Framing", trade: "Carpentry", last_crew: { worker_names: ["Jose Diaz", "Ana Ruiz"], headcount: 2, hours_per_person: 10, trade: "Carpentry", report_date: "2026-11-17" } },
    { name: "Acme Electric", trade: "Electrical", last_crew: null },
  ];
  const fresh = { names: [], headcount: 3, hours: 8, trade: "" };
  test("matches company names loosely", () => {
    expect(companyFor(cos, "  metro   framing ")).toBe(cos[0]);
    expect(companyFor(cos, "Nobody")).toBe(null);
  });
  test("fills names, count, hours and trade from the last crew", () => {
    const f = crewFill(cos, "Metro Framing", fresh);
    expect(f.names).toEqual(["Jose Diaz", "Ana Ruiz"]);
    expect([f.headcount, f.hours, f.trade, f.fromDate]).toEqual([2, 10, "Carpentry", "2026-11-17"]);
    expect(f.filledNames).toEqual(["Jose Diaz", "Ana Ruiz"]);
  });
  test("never replaces names the supervisor typed", () => {
    const f = crewFill(cos, "Metro Framing", { ...fresh, names: ["Typed Person"] });
    expect("names" in f).toBe(false);
    expect(f.filledNames).toEqual([]);
  });
  test("switching company puts back everything we filled, keeps what he changed", () => {
    const a = crewFill(cos, "Metro Framing", fresh);
    const now = { names: a.names, headcount: a.headcount, hours: 9, trade: a.trade, auto: a.auto };
    const b = crewFill(cos, "Acme Electric", now);
    expect(b.names).toEqual([]);
    expect(b.headcount).toBe(3);
    expect("hours" in b).toBe(false);          // he changed hours to 9: kept
    expect(b.trade).toBe("Electrical");
  });
  test("picking the same company again changes nothing", () => {
    const a = crewFill(cos, "Metro Framing", fresh);
    expect(crewFill(cos, "metro framing ", { ...fresh, names: a.names, headcount: 5, auto: a.auto })).toBe(null);
  });
});

describe("names come from a crew on or before the report's date", () => {
  const { crewFill, crewAsOf } = require("./crewFill");
  const cos = [{
    name: "Metro Framing", trade: "Carpentry",
    last_crew: { worker_names: ["Late Guy"], headcount: 1, hours_per_person: 9, trade: "Carpentry", report_date: "2026-12-01" },
    recent_crews: [
      { worker_names: ["Late Guy"], headcount: 1, hours_per_person: 9, trade: "Carpentry", report_date: "2026-12-01" },
      { worker_names: ["Jose Diaz", "Ana Ruiz"], headcount: 2, hours_per_person: 8, trade: "Carpentry", report_date: "2026-11-28" },
    ],
  }];
  const fresh = { names: [], headcount: 3, hours: 8, trade: "" };
  test("a report dated before the newest crew uses the older crew", () => {
    const f = crewFill(cos, "Metro Framing", { ...fresh, asOf: "2026-11-30" });
    expect(f.names).toEqual(["Jose Diaz", "Ana Ruiz"]);
    expect(f.fromDate).toBe("2026-11-28");
  });
  test("same-day and later reports use the newest crew", () => {
    expect(crewAsOf(cos[0], "2026-12-01").report_date).toBe("2026-12-01");
    expect(crewAsOf(cos[0], "2026-12-05").report_date).toBe("2026-12-01");
  });
  test("no crew that early: nothing filled", () => {
    const f = crewFill(cos, "Metro Framing", { ...fresh, asOf: "2026-11-01" });
    expect(f.filledNames).toEqual([]);
    expect(f.names).toEqual([]);
  });
  test("an older saved list without recent crews still works", () => {
    expect(crewAsOf({ last_crew: cos[0].last_crew }, "2026-12-02").worker_names).toEqual(["Late Guy"]);
    expect(crewAsOf({ last_crew: cos[0].last_crew }, "2026-11-30")).toBe(null);
  });
});
