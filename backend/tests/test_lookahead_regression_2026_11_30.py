"""Schedule fixes from the 11/30/2026 staging regression (look-ahead group).

Checked here:
  * a 14-day look-ahead covers 14 days, both ends included (it was 15), on
    the page and the table export alike;
  * the time impact analysis reads the delay length from the fields daily
    reports fill in (it showed 0 days for every delay);
  * "Schedule health" compares progress with the plan as of today (it was
    the average percent complete);
  * the project calendar (holidays, extra holidays, federal switch, worked
    weekdays) and no-work-day reports decide working days on the calendar
    reconciliation page;
  * projected resource gaps skip the project's days off.

Pure checks run anywhere; the rest need the local test MongoDB (DB_NAME must
start with test_; each test uses its own company id and removes only its
own documents).
"""
import asyncio
import os
import uuid
from datetime import date, timedelta

import pytest

from services.schedule_filters import lookahead_window_end
from services.tia_generator import delay_length_days, _summarize_attribution
from services.schedule_health import planned_pct_as_of, schedule_health_pct
from services.project_calendar import calendar_rules, is_working
from services.working_days import FEDERAL_HOLIDAYS

# Bound at import time. Some later test files (test_ms_project_sync and
# others) put a stub in sys.modules["database"] when they are collected and
# never put the real one back, so this file keeps a name that sorts before
# them and imports everything it needs here.
import database  # noqa: E402
from routers import tasks_router  # noqa: E402
from routers.calendar_reconciliation_router import calendar_reconciliation  # noqa: E402
from services import tasks_exports, resource_leveling as rl  # noqa: E402
from services.tia_generator import _gather_data  # noqa: E402

_HAS_DB = bool(os.environ.get("MONGO_URL")) and (os.environ.get("DB_NAME") or "").startswith(
    ("test_", "ice_test", "unit_"))
needs_db = pytest.mark.skipif(not _HAS_DB, reason="needs the local test MongoDB (MONGO_URL + a test_ DB_NAME)")

COLLS = ["tasks", "projects", "calendars", "daily_reports", "daily_report_activities",
         "project_calendar_days", "crew_capacity", "crew_demands", "delays", "audit_log"]


def _run(coro_fn):
    async def wrapper():
        database._client, database._db = None, None
        tenant = "t-regr-la-" + uuid.uuid4().hex[:8]
        db = database.get_db()
        try:
            return await coro_fn(db, tenant)
        finally:
            for c in COLLS:
                await db[c].delete_many({"tenant_id": tenant})
            database._client.close()
            database._client, database._db = None, None
    return asyncio.run(wrapper())


# ---------------------------------------------------------------- window length

def test_lookahead_window_end_counts_both_ends():
    mon = date(2026, 11, 30)
    assert lookahead_window_end(mon, 14) == date(2026, 12, 13)  # same as the 2-week grid
    assert lookahead_window_end(mon, 7) == date(2026, 12, 6)
    assert lookahead_window_end(mon, 1) == mon
    assert lookahead_window_end(mon, 0) == mon  # never ends before it starts


@needs_db
def test_table_export_and_page_cover_the_same_14_days():

    async def body(db, tenant):
        pid = "p-" + uuid.uuid4().hex[:8]
        await db.projects.insert_one({"id": pid, "tenant_id": tenant, "name": "Window"})
        base = {"tenant_id": tenant, "project_id": pid, "status": "not_started", "pct_complete": 0,
                "created_at": "2026-11-01T00:00:00+00:00"}
        await db.tasks.insert_many([
            {**base, "id": "t-in", "activity_code": "IN", "description": "Inside",
             "planned_start": "2026-12-13", "planned_finish": "2026-12-18"},
            # Starts on day 15: not part of a 14-day look-ahead.
            {**base, "id": "t-out", "activity_code": "OUT", "description": "Day 15",
             "planned_start": "2026-12-14", "planned_finish": "2026-12-18"},
        ])
        start = date(2026, 11, 30)
        rows = await tasks_router.lookahead(pid, days=14, start=start,
                                            ctx={"tenant_id": tenant, "user": {"id": "u", "role": "admin"},
                                                 "request_id": "r"})
        assert {t.activity_code for t in rows} == {"IN"}
        payload = await tasks_exports.gather_lookahead_for_export(
            tenant_id=tenant, project_id=pid, days=14, start_date=start)
        assert payload["window_start"] == "2026-11-30" and payload["window_end"] == "2026-12-13"
        assert {r.get("activity_code") for r in payload["rows"]} == {"IN"}
    _run(body)


# ---------------------------------------------------------------- time impact analysis

AS_OF = date(2026, 11, 30)


def test_delay_length_prefers_typed_then_actual_then_estimate_then_days_open():
    # Typed on an older record.
    assert delay_length_days({"delay_days": 4}, AS_OF) == (4.0, "entered")
    # Resolved from a daily report: actual impact days (working days).
    d = {"logged_date": "2026-08-20", "resolved_date": "2026-08-25", "actual_impact_days": 3,
         "per_task_impacts": [{"task_id": "a", "projected_impact_days": 5}]}
    assert delay_length_days(d, AS_OF) == (3.0, "actual impact (working days)")
    # Still open with estimates on two linked activities: the larger one.
    d = {"logged_date": "2026-10-16", "status": "open",
         "per_task_impacts": [{"task_id": "a", "projected_impact_days": 2},
                              {"task_id": "b", "projected_impact_days": 3}]}
    assert delay_length_days(d, AS_OF) == (3.0, "estimated impact (working days)")
    # Nothing but dates: days open (to the resolved date, else to as_of).
    assert delay_length_days({"logged_date": "2026-10-16", "resolved_date": "2026-10-19"}, AS_OF) == (
        3.0, "days open")
    assert delay_length_days({"date": "2026-11-27", "status": "open"}, AS_OF) == (3.0, "days open")
    # A zero typed value does not hide the real length.
    assert delay_length_days({"delay_days": 0, "actual_impact_days": 2}, AS_OF)[0] == 2.0


def test_owner_summary_adds_up_the_filled_days():
    delays = []
    for owner, d in [("owner", {"actual_impact_days": 3}), ("owner", {"actual_impact_days": 2}),
                     ("designer", {"per_task_impacts": [{"task_id": "x", "projected_impact_days": 4}]})]:
        row = {"owner_attribution": owner, **d}
        row["delay_days"] = delay_length_days(row, AS_OF)[0]
        delays.append(row)
    s = _summarize_attribution(delays, [])["by_owner"]
    assert s["owner"] == {"events": 2, "delay_days": 5.0}
    assert s["designer"] == {"events": 1, "delay_days": 4.0}


@needs_db
def test_tia_gather_fills_delay_days_from_daily_report_delays():

    async def body(db, tenant):
        pid = "p-" + uuid.uuid4().hex[:8]
        await db.projects.insert_one({"id": pid, "tenant_id": tenant, "name": "TIA"})
        await db.delays.insert_one({
            "id": "dl-1", "tenant_id": tenant, "project_id": pid, "date": "2026-08-20",
            "logged_date": "2026-08-20", "resolved_date": "2026-08-25", "status": "resolved",
            "owner_attribution": "owner", "actual_impact_days": 3, "description": "Late steel"})
        try:
            data = await _gather_data(tenant, pid, date(2026, 8, 3), date(2026, 11, 30), {})
        finally:
            await db.delays.delete_many({"tenant_id": tenant})
        row = data["section_2_delay_event_ledger"][0]
        assert row["delay_days"] == 3 and row["delay_days_source"].startswith("actual")
        assert row["days_open"] == 5
        assert data["section_4_owner_attribution_summary"]["by_owner"]["owner"]["delay_days"] == 3
    _run(body)


# ---------------------------------------------------------------- schedule health

TODAY = date(2026, 11, 30)


def test_planned_percent_as_of_today():
    t = {"planned_start": "2026-11-21", "planned_finish": "2026-11-30"}  # 10 days
    assert planned_pct_as_of(t, date(2026, 11, 20)) == 0
    assert planned_pct_as_of(t, date(2026, 11, 25)) == 50
    assert planned_pct_as_of(t, TODAY) == 100
    assert planned_pct_as_of({}, TODAY) == 0


def test_schedule_health_is_on_track_share_not_average_progress():
    future = {"planned_start": "2027-01-04", "planned_finish": "2027-02-01", "pct_complete": 0}
    # A project that has not started is healthy, not 0%.
    assert schedule_health_pct([future, future], TODAY) == 100
    behind = {"planned_start": "2026-11-01", "planned_finish": "2026-11-20", "pct_complete": 40}
    done = {"planned_start": "2026-10-01", "planned_finish": "2026-10-20", "pct_complete": 100,
            "status": "complete"}
    on_pace = {"planned_start": "2026-11-21", "planned_finish": "2026-12-10", "pct_complete": 50}
    assert schedule_health_pct([future, behind, done, on_pace], TODAY) == 75
    assert schedule_health_pct([], TODAY) == 100


# ---------------------------------------------------------------- project calendar

def test_calendar_rules():
    ww, hol = calendar_rules(None)
    assert ww == frozenset(range(5)) and hol == FEDERAL_HOLIDAYS
    ww, hol = calendar_rules({"holidays": ["2026-11-27"], "extra_holidays": ["2026-12-24"]})
    assert date(2026, 11, 26) in hol and date(2026, 11, 27) in hol and date(2026, 12, 24) in hol
    ww, hol = calendar_rules({"holidays": ["2026-11-27"], "use_federal": False, "work_days_per_week": 6})
    assert hol == frozenset({date(2026, 11, 27)}) and 5 in ww
    assert not is_working(date(2026, 11, 28), frozenset(range(5)), frozenset())  # Saturday


@needs_db
def test_calendar_reconciliation_honors_project_holidays_and_no_work_reports():

    async def body(db, tenant):
        pid = "p-" + uuid.uuid4().hex[:8]
        await db.calendars.insert_one({"id": "cal-" + pid, "tenant_id": tenant, "project_id": pid,
                                       "name": "Site", "holidays": ["2026-11-27"]})
        await db.projects.insert_one({"id": pid, "tenant_id": tenant, "name": "Cal",
                                      "calendar_id": "cal-" + pid})
        await db.daily_reports.insert_one({"id": "dr-rain", "tenant_id": tenant, "project_id": pid,
                                           "report_date": "2026-10-30", "status": "submitted",
                                           "is_no_work_day": True, "no_work_reason": "weather"})
        ctx = {"tenant_id": tenant, "user": {"id": "u", "role": "admin"}, "request_id": "r"}
        out = await calendar_reconciliation(pid, "2026-11-23", "2026-11-29", ctx=ctx)
        rows = {r["date"]: r for r in out["rows"]}
        # Thanksgiving (federal) and the day after (project holiday) are off.
        assert rows["2026-11-26"]["is_holiday"] and not rows["2026-11-26"]["is_working_day"]
        assert rows["2026-11-27"]["is_holiday"] and not rows["2026-11-27"]["is_working_day"]
        assert rows["2026-11-24"]["is_working_day"] and rows["2026-11-24"]["date_display"] == "11/24/2026"
        assert out["working_days"] == 3 and out["holiday_days"] == 2
        out = await calendar_reconciliation(pid, "2026-10-28", "2026-11-02", ctx=ctx)
        rows = {r["date"]: r for r in out["rows"]}
        # The rain day reported as a no-work day is not a working day.
        assert rows["2026-10-30"]["is_no_work_day"] and not rows["2026-10-30"]["is_working_day"]
        assert out["working_days"] == 3 and out["no_work_days"] == 1
    _run(body)


# ---------------------------------------------------------------- resource gaps

@needs_db
def test_resource_gaps_skip_days_off(monkeypatch):

    async def body(db, tenant):
        pid = "p-" + uuid.uuid4().hex[:8]
        await db.projects.insert_one({"id": pid, "tenant_id": tenant, "name": "Gaps", "status": "active"})
        # An older demand row stored on a Saturday: not a shortage.
        await db.crew_demands.insert_many([
            {"id": "d-sat", "tenant_id": tenant, "project_id": pid, "trade": "Drywall",
             "date": "2026-12-05", "demanded_headcount": 4, "is_critical_path": False},
            {"id": "d-fri", "tenant_id": tenant, "project_id": pid, "trade": "Drywall",
             "date": "2026-12-04", "demanded_headcount": 4, "is_critical_path": False},
        ])
        view = await rl.get_cross_project_view(tenant_id=tenant, start=date(2026, 12, 1),
                                               end=date(2026, 12, 10), project_filter=[pid])
        cells = view["cells"]["Drywall"]
        assert "2026-12-05" not in cells
        assert cells["2026-12-04"]["severity"] == "major"
        # A recompute spreads demand over working days only.
        await db.crew_demands.delete_many({"tenant_id": tenant})
        await db.tasks.insert_one({"id": "t-dw", "tenant_id": tenant, "project_id": pid,
                                   "required_trade": "Drywall", "required_headcount": 4,
                                   "required_hours": 64, "planned_start": "2026-12-04",
                                   "planned_finish": "2026-12-07", "status": "not_started"})
        monkeypatch.setattr(rl, "project_today", lambda tz=None: date(2026, 12, 1))
        await rl.recompute_demand_for_project(tenant_id=tenant, project_id=pid)
        rows = await db.crew_demands.find({"tenant_id": tenant}, {"_id": 0}).to_list(50)
        assert sorted(r["date"] for r in rows) == ["2026-12-04", "2026-12-07"]
        assert all(abs(r["hours_demanded"] - 32) < 1e-9 for r in rows)
    _run(body)


# ---------------------------------------------------------------- review follow-ups

@needs_db
def test_calendar_reconciliation_six_day_calendar_beats_automatic_day_rows():
    """Per-day rows are created automatically as Monday to Friday. A project
    whose own calendar works Saturdays must still show Saturdays as worked."""

    async def body(db, tenant):
        pid = "p-" + uuid.uuid4().hex[:8]
        await db.calendars.insert_one({"id": "cal-" + pid, "tenant_id": tenant,
                                       "name": "Six day", "work_days_per_week": 6})
        await db.projects.insert_one({"id": pid, "tenant_id": tenant, "name": "Six",
                                      "calendar_id": "cal-" + pid})
        for i in range(7):
            d = date(2026, 11, 30) + timedelta(days=i)
            await db.project_calendar_days.insert_one({
                "id": f"cd-{i}", "tenant_id": tenant, "project_id": pid,
                "calendar_date": d.isoformat(), "is_working_day": d.weekday() < 5,
                "is_holiday": False})
        ctx = {"tenant_id": tenant, "user": {"id": "u", "role": "admin"}, "request_id": "r"}
        out = await calendar_reconciliation(pid, "2026-11-30", "2026-12-06", ctx=ctx)
        rows = {r["date"]: r for r in out["rows"]}
        assert rows["2026-12-05"]["is_working_day"]       # Saturday worked
        assert not rows["2026-12-06"]["is_working_day"]   # Sunday off
        assert out["working_days"] == 6
    _run(body)


@needs_db
def test_calendar_reconciliation_without_project_calendar_uses_day_rows():

    async def body(db, tenant):
        pid = "p-" + uuid.uuid4().hex[:8]
        await db.projects.insert_one({"id": pid, "tenant_id": tenant, "name": "Rows"})
        # A per-day row marks a weekday as not worked (site closed).
        await db.project_calendar_days.insert_one({
            "id": "cd-x", "tenant_id": tenant, "project_id": pid,
            "calendar_date": "2026-12-01", "is_working_day": False, "is_holiday": False})
        ctx = {"tenant_id": tenant, "user": {"id": "u", "role": "admin"}, "request_id": "r"}
        out = await calendar_reconciliation(pid, "2026-11-30", "2026-12-04", ctx=ctx)
        rows = {r["date"]: r for r in out["rows"]}
        assert not rows["2026-12-01"]["is_working_day"]
        assert out["working_days"] == 4
    _run(body)


def test_lookahead_table_export_header_dates_are_mm_dd_yyyy():
    import io
    from openpyxl import load_workbook
    data = tasks_exports.render_lookahead_xlsx({
        "project": {"name": "P"}, "rows": [], "count": 0, "at_risk_count": 0,
        "window_start": "2026-11-30", "window_end": "2026-12-13"})
    ws = load_workbook(io.BytesIO(data)).active
    text = " ".join(str(c.value) for row in ws.iter_rows(max_row=5) for c in row if c.value)
    assert "Look-ahead: 11/30/2026 to 12/13/2026" in text
