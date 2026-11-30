"""A project's working-day calendar: which weekdays are worked and which
dates are holidays (2026-11-30).

One place reads it, so the look-ahead form, the calendar reconciliation
page and the resource-gap list all agree on what a working day is.

Rules (every project):
  * The project's calendar is the one its ``calendar_id`` names in the
    ``calendars`` collection. Other calendars that merely mention the
    project are not used.
  * Holidays are the calendar's ``holidays`` plus its ``extra_holidays``,
    plus the built-in federal holidays unless ``use_federal`` is false.
  * Worked weekdays come from ``workweek`` (Monday = 0), else the first
    ``work_days_per_week`` days starting Monday, else Monday to Friday.
  * A project with no calendar works Monday to Friday and takes the
    federal holidays off (the same default the schedule math uses).
"""
from __future__ import annotations

from datetime import date, datetime
from typing import Optional

from database import tenant_filter

MON_FRI = frozenset({0, 1, 2, 3, 4})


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


def calendar_rules(cal: Optional[dict]) -> tuple[frozenset, frozenset]:
    """(worked weekdays, holiday dates) for a calendar document, or the
    Monday-to-Friday + federal holidays default when cal is None. Pure."""
    from services.working_days import FEDERAL_HOLIDAYS
    if not cal:
        return MON_FRI, FEDERAL_HOLIDAYS
    raw = list(cal.get("holidays") or []) + list(cal.get("extra_holidays") or [])
    own = frozenset(x for x in (_d(h) for h in raw) if x)
    holidays = (FEDERAL_HOLIDAYS | own) if cal.get("use_federal", True) else own
    if cal.get("workweek"):
        workweek = frozenset(int(x) for x in cal["workweek"])
    elif cal.get("work_days_per_week"):
        workweek = frozenset(range(max(1, min(7, int(cal["work_days_per_week"])))))
    else:
        workweek = MON_FRI
    return workweek, holidays


async def project_calendar_rules(db, tenant_id: str, project: Optional[dict]) -> tuple[frozenset, frozenset]:
    """calendar_rules() for the project's own calendar (see module notes).
    `project` needs at least ``calendar_id``; None gives the default."""
    cal_id = (project or {}).get("calendar_id")
    if not cal_id:
        return calendar_rules(None)
    cal = await db.calendars.find_one(tenant_filter(tenant_id, {"id": cal_id}), {"_id": 0})
    return calendar_rules(cal)


def is_working(d: date, workweek: frozenset, holidays: frozenset) -> bool:
    """True when d is a worked weekday and not a holiday."""
    return d.weekday() in workweek and d not in holidays
