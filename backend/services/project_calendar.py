"""A project's working-day calendar: which weekdays are worked and which
dates are holidays (2026-11-30).

One place reads it, so the look-ahead form, the calendar reconciliation
page and the resource-gap list all agree on what a working day is.

Rules (every project):
  * The project's calendar is the one its ``calendar_id`` names in the
    ``calendars`` collection. When that is empty (or names nothing), it is
    the most recently created calendar whose ``project_id`` is the
    project (2026-11-30 re-check: a calendar created for a project was
    never linked to it, so its holidays were ignored everywhere; creating
    one now links it, and calendars made before that are still found).
    A company-wide calendar (no ``project_id``) is used only when linked.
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


# Fields a caller must read from the project for find_project_calendar.
PROJECT_FIELDS = {"_id": 0, "id": 1, "calendar_id": 1}


async def find_project_calendar(db, tenant_id: str, project: Optional[dict]) -> Optional[dict]:
    """The project's calendar document (see module notes), or None.
    `project` needs ``id`` and ``calendar_id`` (PROJECT_FIELDS)."""
    project = project or {}
    cal_id = project.get("calendar_id")
    if cal_id:
        cal = await db.calendars.find_one(tenant_filter(tenant_id, {"id": cal_id}), {"_id": 0})
        if cal:
            return cal
    pid = project.get("id")
    if not pid:
        return None
    found = await db.calendars.find(
        tenant_filter(tenant_id, {"project_id": pid}), {"_id": 0},
    ).sort("created_at", -1).limit(1).to_list(1)
    return found[0] if found else None


async def project_calendar_rules(db, tenant_id: str, project: Optional[dict]) -> tuple[frozenset, frozenset]:
    """calendar_rules() for the project's own calendar (see module notes).
    `project` needs ``id`` and ``calendar_id``; None gives the default."""
    return calendar_rules(await find_project_calendar(db, tenant_id, project))


async def project_calendar_rules_by_id(db, tenant_id: str, project_id: Optional[str]) -> tuple[frozenset, frozenset]:
    """project_calendar_rules() looked up from a project id."""
    if not project_id:
        return calendar_rules(None)
    proj = await db.projects.find_one(tenant_filter(tenant_id, {"id": project_id}), PROJECT_FIELDS)
    return await project_calendar_rules(db, tenant_id, proj or {"id": project_id})


async def project_holidays(db, tenant_id: str, project_id: Optional[str]) -> frozenset:
    """Just the holiday dates of the project's calendar. Never raises: on
    any lookup failure it gives the federal holidays (the old default)."""
    try:
        return (await project_calendar_rules_by_id(db, tenant_id, project_id))[1]
    except Exception:
        return calendar_rules(None)[1]


def is_working(d: date, workweek: frozenset, holidays: frozenset) -> bool:
    """True when d is a worked weekday and not a holiday."""
    return d.weekday() in workweek and d not in holidays
