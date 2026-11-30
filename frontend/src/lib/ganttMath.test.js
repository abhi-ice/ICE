// Look-ahead Gantt arithmetic (2026-11-30 staging regression):
//   * bars were drawn one day early in US time zones, and a 2-day drag
//     saved only 1 day, because "YYYY-MM-DD" was read as universal time;
//   * bars that start before the window covered the activity-name column.
import { dayIndex, shiftIsoDate, barGeometry } from "./ganttMath";
import { parseLocalDate } from "./dateUtil";

describe("parseLocalDate", () => {
  test("reads the calendar day in local time, whatever the time zone", () => {
    const d = parseLocalDate("2026-12-02");
    expect(d.getFullYear()).toBe(2026);
    expect(d.getMonth()).toBe(11);
    expect(d.getDate()).toBe(2);
    expect(d.getHours()).toBe(0);
  });
  test("ignores a time portion and rejects junk", () => {
    expect(parseLocalDate("2026-12-02T23:00:00Z").getDate()).toBe(2);
    expect(parseLocalDate("")).toBeNull();
    expect(parseLocalDate(null)).toBeNull();
    expect(parseLocalDate("12/02/2026")).toBeNull();
  });
});

describe("dayIndex", () => {
  // Window starts 11/30/2026 (local midnight), as the page builds it.
  const start = new Date(2026, 10, 30);
  test("12/02 is day 2 and 12/14 is day 14 (was drawn at 1 and 13)", () => {
    expect(dayIndex("2026-12-02", start)).toBe(2);
    expect(dayIndex("2026-12-14", start)).toBe(14);
  });
  test("dates before the window are negative; missing dates are 0", () => {
    expect(dayIndex("2026-11-27", start)).toBe(-3);
    expect(dayIndex(null, start)).toBe(0);
  });
  test("a daylight-saving change inside the window does not shift days", () => {
    const march = new Date(2027, 2, 13); // US clocks change 03/14/2027
    expect(dayIndex("2027-03-16", march)).toBe(3);
  });
});

describe("shiftIsoDate", () => {
  test("a 2-day drag moves 12/02-12/14 to 12/04-12/16 (saved only 1 day before)", () => {
    expect(shiftIsoDate("2026-12-02", 2)).toBe("2026-12-04");
    expect(shiftIsoDate("2026-12-14", 2)).toBe("2026-12-16");
  });
  test("crosses month and year ends, and moves backwards", () => {
    expect(shiftIsoDate("2026-12-31", 1)).toBe("2027-01-01");
    expect(shiftIsoDate("2026-12-01", -1)).toBe("2026-11-30");
  });
});

describe("barGeometry", () => {
  const base = { totalDays: 21, dayPx: 32, labelW: 240 };
  test("a bar inside the window is drawn at its days", () => {
    expect(barGeometry({ ...base, startIdx: 2, finishIdx: 14 })).toEqual({
      left: 240 + 2 * 32, width: 13 * 32, clippedStart: false, clippedEnd: false,
    });
  });
  test("a bar that starts before the window starts at the first day column", () => {
    const g = barGeometry({ ...base, startIdx: -17, finishIdx: 4 });
    expect(g.left).toBe(240); // never over the activity-name column
    expect(g.width).toBe(5 * 32);
    expect(g.clippedStart).toBe(true);
  });
  test("a bar that runs past the window stops at the last column", () => {
    const g = barGeometry({ ...base, startIdx: 18, finishIdx: 40 });
    expect(g.left + g.width).toBe(240 + 21 * 32);
    expect(g.clippedEnd).toBe(true);
  });
  test("a bar wholly outside the window is not drawn", () => {
    expect(barGeometry({ ...base, startIdx: -10, finishIdx: -1 })).toBeNull();
    expect(barGeometry({ ...base, startIdx: 21, finishIdx: 25 })).toBeNull();
  });
});
