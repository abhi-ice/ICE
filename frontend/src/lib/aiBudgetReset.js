// "Resets MM/DD/YYYY" for the monthly AI budget (regression 12/31/2026).
//
// The server sends reset_at as midnight on the first of next month in
// London time ("2027-01-01T00:00:00+00:00"). Turning that moment into a
// local date showed "12/31/2026" in New York. The reset is a calendar
// day, so read the date as the server wrote it instead of converting it.
// When the server sends nothing usable, the first day of next month on
// the viewer's own calendar is shown.

import { formatDateDisplay } from "./dateUtil";

export function budgetResetDateText(resetAt, now = new Date()) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(resetAt ?? "").trim());
  if (m) return formatDateDisplay(`${m[1]}-${m[2]}-${m[3]}`);
  const y = now.getFullYear();
  const mo = now.getMonth(); // 0-based
  const nextY = mo === 11 ? y + 1 : y;
  const nextM = mo === 11 ? 1 : mo + 2;
  return `${String(nextM).padStart(2, "0")}/01/${nextY}`;
}
