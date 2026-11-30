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
"""
from __future__ import annotations

from datetime import date, datetime
from typing import Iterable, Optional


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


def planned_pct_as_of(task: dict, today: date) -> float:
    """Percent complete the plan expects by the end of `today`."""
    s, f = _d(task.get("planned_start")), _d(task.get("planned_finish"))
    if s is None or f is None:
        return 0.0
    if today < s:
        return 0.0
    if today >= f or f <= s:
        return 100.0
    total = (f - s).days + 1
    done = (today - s).days + 1
    return 100.0 * done / total


def is_on_track(task: dict, today: date) -> bool:
    if (task.get("status") or "") == "complete":
        return True
    try:
        actual = float(task.get("pct_complete") or 0)
    except (TypeError, ValueError):
        actual = 0.0
    # Half a point of slack so rounding in the stored percent never
    # flips an activity to behind.
    return actual + 0.5 >= planned_pct_as_of(task, today)


def schedule_health_pct(tasks: Iterable[dict], today: date) -> int:
    """Whole-number percent of `tasks` that are on track today."""
    tasks = list(tasks)
    if not tasks:
        return 100
    ok = sum(1 for t in tasks if is_on_track(t, today))
    return int(round(100.0 * ok / len(tasks)))
