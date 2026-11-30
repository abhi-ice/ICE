"""Dashboard "Schedule health" (2026-11-30).

It used to be the average percent complete of the critical activities, so a
project that had not started yet showed 0% and a nearly finished one 90%:
it measured how far along the project was, not whether it was on time.

Now: of the critical activities, the share that are on track today.
An activity is on track when its percent complete is at least the percent
the plan expects by today. The plan expects 0% before the planned start,
100% from the planned finish on, and a straight line in between (counted
in calendar days, both ends included). Activities with no planned dates,
and completed ones, count as on track. With no critical activities the
health is 100%.

When the project's calendar is given (worked weekdays + holidays, from
services.project_calendar), the straight line counts that calendar's
working days instead, so weekends and the project's holidays do not raise
the expected percent.
"""
from __future__ import annotations

from datetime import date, datetime, timedelta
from typing import Callable, Iterable, Optional


def _d(v) -> Optional[date]:
    if v is None or v == "":
        return None
    if isinstance(v, datetime):
        return v.date()
    if isinstance(v, date):
        return v
    try:
        return date.fromisoformat(str(v)[:10])
    except ValueError:
        return None


def _working_days_inclusive(a: date, b: date, workweek, holidays) -> int:
    n, d = 0, a
    while d <= b:
        if d.weekday() in workweek and d not in holidays:
            n += 1
        d += timedelta(days=1)
    return n


def planned_pct_as_of(task: dict, today: date, calendar: Optional[tuple] = None) -> float:
    """Percent complete the plan expects by the end of `today`.
    `calendar` = (worked weekdays, holiday dates) counts working days;
    None counts calendar days."""
    s, f = _d(task.get("planned_start")), _d(task.get("planned_finish"))
    if s is None or f is None:
        return 0.0
    if today < s:
        return 0.0
    if today >= f or f <= s:
        return 100.0
    if calendar is not None:
        workweek, holidays = calendar
        total = _working_days_inclusive(s, f, workweek, holidays)
        if total > 0:
            return 100.0 * _working_days_inclusive(s, today, workweek, holidays) / total
    total = (f - s).days + 1
    done = (today - s).days + 1
    return 100.0 * done / total


def is_on_track(task: dict, today: date, calendar: Optional[tuple] = None) -> bool:
    if (task.get("status") or "") == "complete":
        return True
    try:
        actual = float(task.get("pct_complete") or 0)
    except (TypeError, ValueError):
        actual = 0.0
    # Half a point of slack so rounding in the stored percent never
    # flips an activity to behind.
    return actual + 0.5 >= planned_pct_as_of(task, today, calendar)


def schedule_health_pct(tasks: Iterable[dict], today: date,
                        calendar_for: Optional[Callable[[dict], Optional[tuple]]] = None) -> int:
    """Whole-number percent of `tasks` that are on track today.
    `calendar_for(task)` gives that task's project calendar (or None)."""
    tasks = list(tasks)
    if not tasks:
        return 100
    ok = sum(1 for t in tasks
             if is_on_track(t, today, calendar_for(t) if calendar_for else None))
    return int(round(100.0 * ok / len(tasks)))
