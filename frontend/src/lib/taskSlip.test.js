// Slip shown on the Tasks and Look-ahead pages must equal the impact the
// server stored, which is counted on the project's own calendar.
import { slipDays, taskSlipDays } from "./dateUtil";

describe("taskSlipDays", () => {
  test("uses the stored slip when a project holiday is inside the window", () => {
    // 3 working days logged; 11/26 (federal) and 11/27 (project holiday) skipped.
    const t = { planned_finish: "2026-11-24", projected_finish_date: "2026-12-01", slip_days: 3 };
    expect(slipDays(t.planned_finish, t.projected_finish_date)).toBe(4);
    expect(taskSlipDays(t)).toBe(3);
  });

  test("falls back to the browser count when no slip is stored", () => {
    const t = { planned_finish: "2026-11-24", projected_finish_date: "2026-12-01" };
    expect(taskSlipDays(t)).toBe(4);
    expect(taskSlipDays({ ...t, slip_days: null })).toBe(4);
  });

  test("no projected finish means no slip, even with a stale stored value", () => {
    expect(taskSlipDays({ planned_finish: "2026-11-24", projected_finish_date: null, slip_days: 5 })).toBe(0);
    expect(taskSlipDays(null)).toBe(0);
  });

  test("a negative stored value is not a slip", () => {
    expect(taskSlipDays({ planned_finish: "2026-11-24", projected_finish_date: "2026-11-20", slip_days: -2 })).toBe(0);
  });
});
