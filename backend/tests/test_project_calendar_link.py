"""A project's own calendar is found and used (11/30/2026 staging re-check).

Creating a calendar for a project never linked it to the project, and the
calendar reader only used the linked one, so the project's holidays (for
example 11/27/2026) still showed as working days everywhere.

Checked here:
  * the project calendar lookup: the linked calendar wins; without a link
    (or with a link to nothing) the newest calendar created for the project
    is used; a company-wide calendar is used only when linked; another
    company's calendar is never used;
  * POST /calendars with a project links the new calendar to the project,
    and only an admin or project manager may create a project calendar;
  * schedule health counts the project's working days;
  * the enterprise engine reads the holidays POST /calendars stores;
  * with the test MongoDB: calendar reconciliation, the impact-day cascade,
    the actual days of a resolved delay and the look-ahead day grid all
    skip a holiday on an unlinked project calendar.

Pure checks use a small in-memory database; the rest need the local test
MongoDB (DB_NAME must start with test_; each test uses its own company id
and removes only its own documents).
"""
import asyncio
import os
import uuid
from datetime import date

import pytest
from fastapi import HTTPException

from services import project_calendar as pc
from services.schedule_health import planned_pct_as_of, schedule_health_pct
from services.working_days import FEDERAL_HOLIDAYS
from services.enterprise_cpm import resolve_holidays

import database  # noqa: E402
from services import project_scope  # noqa: E402
from routers import iter5_router  # noqa: E402
from routers.calendar_reconciliation_router import calendar_reconciliation  # noqa: E402
from services import task_status  # noqa: E402
from services import lookahead_grid_export as lge  # noqa: E402

_REAL_DB_MOD = None


def _real_database_module():
    """The real backend/database.py, even when a sibling test has put a stub
    module under the name "database" in sys.modules."""
    global _REAL_DB_MOD
    import sys as _sys
    mod = _sys.modules.get("database")
    if mod is not None and getattr(mod, "__file__", None):
        return mod
    if _REAL_DB_MOD is None:
        import importlib.util as _ilu
        _path = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "database.py")
        _spec = _ilu.spec_from_file_location("_real_database_for_tests", _path)
        _REAL_DB_MOD = _ilu.module_from_spec(_spec)
        _spec.loader.exec_module(_REAL_DB_MOD)
    return _REAL_DB_MOD


# A sibling test file (test_enterprise_cpm) rebinds get_db/tenant_filter on
# already-imported service modules to its in-memory stub at import time and
# never restores them. Put the real ones back for every test here so this
# file passes in a full run as well as on its own.
@pytest.fixture(autouse=True)
def _real_database_bindings(monkeypatch):
    import sys as _sys
    _real = _real_database_module()
    for _name, _mod in list(_sys.modules.items()):
        if not _mod or not (_name == "database" or _name.startswith(("services.", "routers."))):
            continue
        for _attr, _val in (("get_db", _real.get_db), ("tenant_filter", _real.tenant_filter)):
            if _attr in vars(_mod) and getattr(_mod, _attr) is not _val:
                monkeypatch.setattr(_mod, _attr, _val)


TID = "t-cal"
DAY_AFTER = date(2026, 11, 27)  # day after Thanksgiving: not a federal holiday


def _run(coro):
    return asyncio.run(coro)


# ----------------------------------------------------------------- fake db
def _match(doc, flt):
    for k, v in flt.items():
        if k == "$or":
            if not any(_match(doc, sub) for sub in v):
                return False
        elif doc.get(k) != v:
            return False
    return True


class _Cursor:
    def __init__(self, docs):
        self.docs = docs

    def sort(self, key, direction=1):
        self.docs = sorted(self.docs, key=lambda d: str(d.get(key) or ""), reverse=direction < 0)
        return self

    def limit(self, n):
        self.docs = self.docs[:n]
        return self

    async def to_list(self, n):
        return [dict(d) for d in self.docs[:n]]


class _Coll:
    def __init__(self):
        self.docs = []

    async def find_one(self, flt, proj=None, **kw):
        for d in self.docs:
            if _match(d, flt):
                return dict(d)
        return None

    def find(self, flt=None, proj=None):
        return _Cursor([d for d in self.docs if _match(d, flt or {})])

    async def insert_one(self, doc):
        self.docs.append(dict(doc))

    async def update_one(self, flt, upd, upsert=False):
        for d in self.docs:
            if _match(d, flt):
                d.update(upd.get("$set", {}))
                return


class _DB:
    def __init__(self):
        self._c = {}

    def __getattr__(self, name):
        if name.startswith("_"):
            raise AttributeError(name)
        return self._c.setdefault(name, _Coll())


@pytest.fixture
def fdb(monkeypatch):
    d = _DB()
    for mod in (project_scope, iter5_router):
        monkeypatch.setattr(mod, "get_db", lambda: d)
    return d


# ------------------------------------------------------------ the lookup
def test_unlinked_calendar_created_for_the_project_is_found(fdb):
    fdb.projects.docs.append({"id": "p1", "tenant_id": TID})
    fdb.calendars.docs += [
        {"id": "old", "tenant_id": TID, "project_id": "p1", "holidays": ["2026-12-24"],
         "created_at": "2026-11-01T00:00:00"},
        {"id": "new", "tenant_id": TID, "project_id": "p1", "holidays": ["2026-11-27"],
         "created_at": "2026-11-02T00:00:00"},
        {"id": "company", "tenant_id": TID, "project_id": None, "holidays": ["2026-12-31"]},
        {"id": "theirs", "tenant_id": "other", "project_id": "p2", "holidays": ["2026-12-30"]},
    ]
    cal = _run(pc.find_project_calendar(fdb, TID, {"id": "p1"}))
    assert cal["id"] == "new"  # newest calendar made for the project
    ww, hol = _run(pc.project_calendar_rules_by_id(fdb, TID, "p1"))
    assert DAY_AFTER in hol and not pc.is_working(DAY_AFTER, ww, hol)
    # A link to a calendar that no longer exists falls back the same way.
    assert _run(pc.find_project_calendar(fdb, TID, {"id": "p1", "calendar_id": "gone"}))["id"] == "new"
    # The linked calendar wins, company-wide or not.
    assert _run(pc.find_project_calendar(fdb, TID, {"id": "p1", "calendar_id": "company"}))["id"] == "company"
    # A company-wide calendar alone is not the project's calendar.
    assert _run(pc.find_project_calendar(fdb, TID, {"id": "p3"})) is None
    # Another company's calendar is never used.
    assert _run(pc.find_project_calendar(fdb, TID, {"id": "p2"})) is None
    assert _run(pc.project_calendar_rules_by_id(fdb, TID, "p2")) == (pc.MON_FRI, FEDERAL_HOLIDAYS)
    assert _run(pc.project_holidays(fdb, TID, None)) == FEDERAL_HOLIDAYS


def test_project_holidays_never_raises():
    class Broken:
        def __getattr__(self, name):
            raise RuntimeError("no database")
    assert _run(pc.project_holidays(Broken(), TID, "p1")) == FEDERAL_HOLIDAYS


# ------------------------------------------------------- creating a calendar
def _ctx(role):
    return {"tenant_id": TID, "user": {"id": "u1", "role": role}, "request_id": "r"}


def test_creating_a_project_calendar_links_it(fdb):
    fdb.projects.docs.append({"id": "p1", "tenant_id": TID})
    body = iter5_router.CalendarCreate(name="Site", project_id="p1", holidays=["2026-11-27"])
    doc = _run(iter5_router.create_cal(body, _ctx("pm")))
    assert fdb.projects.docs[0]["calendar_id"] == doc["id"]
    # A newer one for the same project becomes the project's calendar.
    doc2 = _run(iter5_router.create_cal(
        iter5_router.CalendarCreate(name="Site 2", project_id="p1"), _ctx("admin")))
    assert fdb.projects.docs[0]["calendar_id"] == doc2["id"]
    # A company-wide calendar links nothing.
    _run(iter5_router.create_cal(iter5_router.CalendarCreate(name="Company"), _ctx("admin")))
    assert fdb.projects.docs[0]["calendar_id"] == doc2["id"]


def test_only_admin_or_pm_create_a_project_calendar(fdb):
    fdb.projects.docs.append({"id": "p1", "tenant_id": TID})
    for role in ("superintendent", "viewer", "foreman"):
        with pytest.raises(HTTPException) as e:
            _run(iter5_router.create_cal(
                iter5_router.CalendarCreate(name="X", project_id="p1"), _ctx(role)))
        assert e.value.status_code == 403
    assert fdb.calendars.docs == []
    assert "calendar_id" not in fdb.projects.docs[0]
    # Another company's project is still a 404 (checked first).
    with pytest.raises(HTTPException) as e:
        _run(iter5_router.create_cal(
            iter5_router.CalendarCreate(name="X", project_id="nope"), _ctx("admin")))
    assert e.value.status_code == 404


# --------------------------------------------------------- schedule health
def test_schedule_health_counts_project_working_days():
    # Mon 11/23 to Tue 12/1/2026. Calendar days: 9. Working days on a
    # calendar with 11/26 (federal) and 11/27 (project) off: 5.
    t = {"planned_start": "2026-11-23", "planned_finish": "2026-12-01", "pct_complete": 60}
    cal = (pc.MON_FRI, FEDERAL_HOLIDAYS | {DAY_AFTER})
    # By Friday 11/27: 3 of 9 calendar days... (5/9 = 55.6%) vs 3 of 5 working days (60%).
    assert round(planned_pct_as_of(t, date(2026, 11, 27))) == 56
    assert round(planned_pct_as_of(t, date(2026, 11, 27), cal)) == 60
    assert schedule_health_pct([t], date(2026, 11, 27), lambda _t: cal) == 100
    behind = dict(t, pct_complete=50)
    assert schedule_health_pct([behind], date(2026, 11, 27), lambda _t: cal) == 0
    # No calendar given: the old calendar-day line.
    assert schedule_health_pct([behind], date(2026, 11, 27)) == 0


# ------------------------------------------------------- enterprise engine
def test_enterprise_engine_reads_calendar_holidays_field():
    hol = resolve_holidays("c", {"c": {"id": "c", "holidays": ["2026-11-27"]}})
    assert DAY_AFTER in hol and FEDERAL_HOLIDAYS <= hol
    hol = resolve_holidays("c", {"c": {"id": "c", "holidays": ["2026-11-27"], "use_federal": False}})
    assert hol == frozenset({DAY_AFTER})


# ======================================================= test MongoDB checks
_HAS_DB = bool(os.environ.get("MONGO_URL")) and (os.environ.get("DB_NAME") or "").startswith(
    ("test_", "ice_test", "unit_"))
needs_db = pytest.mark.skipif(not _HAS_DB, reason="needs the local test MongoDB (MONGO_URL + a test_ DB_NAME)")

COLLS = ["tasks", "projects", "calendars", "daily_reports", "daily_report_activities",
         "project_calendar_days", "delays", "rfis", "submittals", "audit_log"]


def _run_db(coro_fn):
    async def wrapper():
        database = _real_database_module()  # the real module, even if a sibling test stubbed it
        database._client, database._db = None, None
        tenant = "t-cal-link-" + uuid.uuid4().hex[:8]
        db = database.get_db()
        try:
            return await coro_fn(db, tenant)
        finally:
            for c in COLLS:
                await db[c].delete_many({"tenant_id": tenant})
            database._client.close()
            database._client, database._db = None, None
    return asyncio.run(wrapper())


async def _project_with_unlinked_calendar(db, tenant):
    """A project and a calendar created for it the old way (not linked)."""
    pid = "p-" + uuid.uuid4().hex[:8]
    await db.projects.insert_one({"id": pid, "tenant_id": tenant, "name": "Cal", "status": "active"})
    await db.calendars.insert_one({"id": "cal-" + pid, "tenant_id": tenant, "project_id": pid,
                                   "name": "Site - 5 day week", "work_days_per_week": 5,
                                   "holidays": ["2026-11-27"],
                                   "created_at": "2026-11-01T00:00:00+00:00"})
    return pid


@needs_db
def test_reconciliation_uses_unlinked_project_calendar():

    async def body(db, tenant):
        pid = await _project_with_unlinked_calendar(db, tenant)
        ctx = {"tenant_id": tenant, "user": {"id": "u", "role": "admin"}, "request_id": "r"}
        out = await calendar_reconciliation(pid, "2026-11-23", "2026-11-29", ctx=ctx)
        rows = {r["date"]: r for r in out["rows"]}
        assert rows["2026-11-27"]["is_holiday"] and not rows["2026-11-27"]["is_working_day"]
        assert out["working_days"] == 3
    _run_db(body)


@needs_db
def test_impact_days_skip_unlinked_project_holiday():

    async def body(db, tenant):
        pid = await _project_with_unlinked_calendar(db, tenant)
        await db.tasks.insert_one({
            "id": "t-a", "tenant_id": tenant, "project_id": pid, "activity_code": "A",
            "description": "Roofing", "status": "not_started", "pct_complete": 0,
            "planned_start": "2026-11-23", "planned_finish": "2026-11-25",
            "duration_days": 3, "predecessors": []})
        await db.delays.insert_one({
            "id": "d-1", "tenant_id": tenant, "project_id": pid, "status": "open",
            "linked_task_ids": ["t-a"],
            "per_task_impacts": [{"task_id": "t-a", "projected_impact_days": 2}]})
        await task_status.compute_projected_finish_dates(
            db, tenant, pid, data_date=date(2026, 11, 20))
        t = await db.tasks.find_one({"tenant_id": tenant, "id": "t-a"}, {"_id": 0})
        # Two working days after Wed 11/25, skipping 11/26 (federal), 11/27
        # (project holiday) and the weekend: Mon 11/30, Tue 12/1.
        assert str(t["projected_finish_date"])[:10] == "2026-12-01"
    _run_db(body)


@needs_db
def test_resolved_delay_actual_days_skip_unlinked_project_holiday():
    from routers import field_events_router as fer

    async def body(db, tenant):
        pid = await _project_with_unlinked_calendar(db, tenant)
        await db.delays.insert_one({
            "id": "d-2", "tenant_id": tenant, "project_id": pid, "status": "open",
            "description": "Late steel", "impact_start_date": "2026-11-23",
            "severity": "minor", "created_at": "2026-11-23T12:00:00+00:00",
            "linked_task_ids": [], "per_task_impacts": []})
        ctx = {"tenant_id": tenant, "user": {"id": "u", "role": "admin", "name": "A"},
               "request_id": "r"}
        await fer.update_delay("d-2", fer.DelayUpdate(status="resolved", resolved_date="2026-11-30",
                                                      resolved_note="Arrived"), ctx=ctx)
        d = await db.delays.find_one({"tenant_id": tenant, "id": "d-2"}, {"_id": 0})
        # 11/23 to 11/30: Mon, Tue, Wed worked; Thu (federal) and Fri (project) off.
        assert d["actual_impact_days"] == 3
    _run_db(body)


@needs_db
def test_enterprise_engine_uses_unlinked_project_calendar():
    from services.enterprise_cpm import run_enterprise_cpm

    async def body(db, tenant):
        pid = await _project_with_unlinked_calendar(db, tenant)
        await db.projects.update_one({"tenant_id": tenant, "id": pid},
                                     {"$set": {"data_date": "2026-11-23"}})
        base = {"tenant_id": tenant, "project_id": pid, "status": "not_started", "pct_complete": 0}
        await db.tasks.insert_many([
            {**base, "id": "t-a", "activity_code": "A", "planned_start": "2026-11-23",
             "planned_finish": "2026-11-25", "duration_days": 3, "predecessors": []},
            {**base, "id": "t-b", "activity_code": "B", "planned_start": "2026-11-30",
             "planned_finish": "2026-11-30", "duration_days": 1,
             "predecessors": [{"code": "A", "type": "FS", "lag_days": 0}]},
        ])
        await run_enterprise_cpm(tenant, pid)
        b = await db.tasks.find_one({"tenant_id": tenant, "id": "t-b"}, {"_id": 0})
        # B cannot start Friday 11/27 (project holiday): Monday 11/30.
        assert b["late_start_date"][:10] == "2026-11-30"
    _run_db(body)


@needs_db
def test_lookahead_grid_calendar_uses_unlinked_project_calendar():

    async def body(db, tenant):
        pid = await _project_with_unlinked_calendar(db, tenant)
        proj = await db.projects.find_one({"tenant_id": tenant, "id": pid}, {"_id": 0})
        ww, hol = await lge._calendar(db, tenant, proj)
        assert DAY_AFTER in hol
    _run_db(body)


@needs_db
def test_stored_and_exported_slip_match_logged_impact_with_project_holiday():
    # Review of b166fc2: the Slip column and the exports must equal the
    # impact the superintendent logged. A 3-day delay on a task planned to
    # finish Tue 11/24 lands on Tue 12/01 (11/26 federal, 11/27 project
    # holiday, weekend). A federal-only recount would say 4.
    from services import tasks_exports as tx

    async def body(db, tenant):
        pid = await _project_with_unlinked_calendar(db, tenant)
        await db.tasks.insert_one({
            "id": "t-s", "tenant_id": tenant, "project_id": pid, "activity_code": "S",
            "description": "Framing", "status": "not_started", "pct_complete": 0,
            "planned_start": "2026-11-23", "planned_finish": "2026-11-24",
            "duration_days": 2, "predecessors": []})
        await db.delays.insert_one({
            "id": "d-s", "tenant_id": tenant, "project_id": pid, "status": "open",
            "linked_task_ids": ["t-s"],
            "per_task_impacts": [{"task_id": "t-s", "projected_impact_days": 3}]})
        await task_status.compute_projected_finish_dates(
            db, tenant, pid, data_date=date(2026, 11, 20))
        t = await db.tasks.find_one({"tenant_id": tenant, "id": "t-s"}, {"_id": 0})
        assert str(t["projected_finish_date"])[:10] == "2026-12-01"
        assert t["slip_days"] == 3
        tx._export_cache.clear()
        full = await tx.gather_tasks_for_export(tenant_id=tenant, project_id=pid)
        row = next(r for r in full["rows"] if r["activity_code"] == "S")
        assert row["slip_wd"] == 3
        la = await tx.gather_lookahead_for_export(
            tenant_id=tenant, project_id=pid, days=14, start_date=date(2026, 11, 23))
        row = next(r for r in la["rows"] if r["activity_code"] == "S")
        assert row["slip_wd"] == 3
    _run_db(body)


def test_export_slip_prefers_stored_value():
    from services.tasks_exports import _stored_slip
    assert _stored_slip({"slip_days": 3}, 4) == 3
    assert _stored_slip({"slip_days": None}, 4) == 4
    assert _stored_slip({}, 4) == 4
    assert _stored_slip({"slip_days": -2}, 0) == 0
    assert _stored_slip({"slip_days": True}, 4) == 4
