"""Regression 12/08/2026, cluster A: bad numbers, input limits and
daily-report server rules.

  #1/#50  NaN / Infinity refused on save (422); NaN already stored reads as
          null instead of a 500 (SafeJSONResponse, audit log list); new audit
          entries never store NaN.
  #8      activity row: no negative crew / hours / minutes, no more than
          1440 delay or weather minutes (row hours are crew totals, no 24 cap).
  #9      start-of-day percent can't be above end-of-day.
  #11/#94 two approvals at once: one wins, the other gets 409 "This report is
          already approved."; approving an approved report says so.
  #25     a back-dated report ignores delays logged after its date.
  #70     look-ahead days limited to 1..366 (422).
  #72     report list for an unknown project: 404.
  #83     weather for old dates comes from the history service; when there
          is none, a plain "not available" message.
  #89     weekly rollup hours by trade come from the crew rows.

The pure tests need nothing. The database tests use the local test MongoDB
(DB_NAME must be a throwaway test_ database; each test uses its own company
id and removes only its own documents).

Run (Git Bash):
  MSYS_NO_PATHCONV=1 wsl env MONGO_URL=mongodb://127.0.0.1:27017 \
      DB_NAME=test_reg1208_data bash -c 'cd <backend> && \
      ~/ice-testenv/venv/bin/python -m pytest -q tests/test_regression_1208_data.py'
"""
import asyncio
import json
import math
import os
import sys
import uuid
from datetime import date, timedelta

import pytest
from fastapi import Depends, FastAPI, HTTPException
from fastapi.testclient import TestClient
from pydantic import ValidationError

from models import DailyReportActivityUpdate, DailyReportUpdate, DelayCreate
from services.safe_json import SafeJSONResponse, has_non_finite, strip_non_finite

_HAS_DB = bool(os.environ.get("MONGO_URL")) and (os.environ.get("DB_NAME") or "").startswith(
    ("test_", "ice_test", "unit_"))
needs_db = pytest.mark.skipif(not _HAS_DB, reason="needs the local test MongoDB (MONGO_URL + a test_ DB_NAME)")


# ===================================================================== #1/#50
def _nan_app():
    from fastapi.exceptions import RequestValidationError
    import server
    app = FastAPI(default_response_class=SafeJSONResponse)
    # The site's own 422 handler (it leaves the submitted value out, so the
    # 422 answer itself can't fail on the NaN).
    app.add_exception_handler(RequestValidationError, server.validation_exception_handler)

    @app.patch("/activity")
    async def _a(p: DailyReportActivityUpdate):
        return {"ok": True}

    @app.patch("/report")
    async def _r(p: DailyReportUpdate):
        return {"ok": True}

    @app.post("/delay")
    async def _d(p: DelayCreate):
        return {"ok": True}

    @app.get("/stored")
    async def _s():
        return {"hours": float("nan"), "rows": [{"x": float("inf")}, {"x": 1.5}], "t": "ok"}

    return app


def _raw(client, method, url, body_text):
    return client.request(method, url, content=body_text,
                          headers={"Content-Type": "application/json"})


@pytest.mark.parametrize("bad", ["NaN", "Infinity", "-Infinity"])
def test_non_finite_numbers_refused_on_save(bad):
    c = TestClient(_nan_app())
    r = _raw(c, "PATCH", "/activity", '{"hours_worked": %s}' % bad)
    assert r.status_code == 422, r.text
    # The site's 422 handler names the field in plain words.
    assert "hours worked" in r.json()["detail"].lower()
    assert any("hours_worked" in e["loc"] for e in r.json()["errors"])
    r = _raw(c, "PATCH", "/report", '{"weather_temp_high_f": %s}' % bad)
    assert r.status_code == 422, r.text
    assert any("weather_temp_high_f" in e["loc"] for e in r.json()["errors"])
    # A delay with a non-finite number field: the number itself is refused.
    num_fields = [n for n, f in DelayCreate.model_fields.items()
                  if f.annotation in (float, "float") or "float" in str(f.annotation)]
    assert num_fields, "DelayCreate should have a number field"
    r = _raw(c, "POST", "/delay", '{"%s": %s}' % (num_fields[0], bad))
    assert r.status_code == 422
    errs = r.json()["errors"]
    assert any(num_fields[0] in e["loc"] and e["type"] == "finite_number" for e in errs), errs


def test_finite_numbers_still_accepted():
    p = DailyReportActivityUpdate.model_validate(json.loads('{"hours_worked": 7.5, "crew_count": 0}'))
    assert p.hours_worked == 7.5 and p.crew_count == 0


def test_stored_nan_reads_as_null_not_500():
    c = TestClient(_nan_app())
    r = c.get("/stored")
    assert r.status_code == 200
    assert r.json() == {"hours": None, "rows": [{"x": None}, {"x": 1.5}], "t": "ok"}


def test_strip_non_finite_helpers():
    v = {"a": [1.0, float("nan"), {"b": float("-inf")}], "c": "x", "d": None, "e": 3}
    assert has_non_finite(v)
    out = strip_non_finite(v)
    assert out == {"a": [1.0, None, {"b": None}], "c": "x", "d": None, "e": 3}
    assert not has_non_finite(out)
    json.dumps(out, allow_nan=False)


def test_server_uses_safe_json_response():
    import server
    assert server.app.router.default_response_class is SafeJSONResponse


# ===================================================================== #8
@pytest.mark.parametrize("field,value", [
    ("crew_count", -3), ("hours_worked", -1),
    ("delay_minutes", -100), ("delay_minutes", 1441),
    ("weather_impact_minutes", -5), ("weather_impact_minutes", 1441),
])
def test_activity_row_limits(field, value):
    with pytest.raises(ValidationError):
        DailyReportActivityUpdate(**{field: value})


def test_activity_row_limits_edges_ok():
    p = DailyReportActivityUpdate(crew_count=0, hours_worked=24, delay_minutes=1440,
                                  weather_impact_minutes=0)
    assert p.hours_worked == 24
    # Row hours are the crew's total (workers x hours each), so more than 24
    # is normal: 4 workers x 8 hours.
    assert DailyReportActivityUpdate(hours_worked=32).hours_worked == 32


# ===================================================================== #70
def test_lookahead_days_bounds():
    import auth
    from routers import tasks_router
    app = FastAPI()
    app.include_router(tasks_router.router)
    app.dependency_overrides[auth.require_tenant] = lambda: {
        "tenant_id": "t", "user": {"id": "u", "role": "admin"}, "request_id": "r"}
    c = TestClient(app)
    for bad in ("99999999", "-30", "0", "367"):
        r = c.get(f"/projects/p1/lookahead?days={bad}")
        assert r.status_code == 422, (bad, r.status_code, r.text[:200])


# ===================================================================== #83
class _Resp:
    def __init__(self, status, data):
        self.status_code = status
        self._data = data

    def json(self):
        return self._data

    def raise_for_status(self):
        if self.status_code >= 400:
            import requests
            err = requests.exceptions.HTTPError(f"{self.status_code}")
            err.response = self
            raise err


_DAILY = {"daily": {"temperature_2m_max": [55.0], "temperature_2m_min": [40.0],
                    "precipitation_sum": [0.1], "weather_code": [3],
                    "wind_speed_10m_max": [9.0]}}


def _fresh_cache(drr):
    with drr._weather_cache_lock:
        drr._WEATHER_CACHE.clear()


def test_weather_old_date_uses_history_service(monkeypatch):
    from routers import daily_reports_router as drr
    _fresh_cache(drr)
    calls = []

    def _get(url, params=None, timeout=None):
        calls.append(url)
        if "archive" in url:
            return _Resp(200, _DAILY)
        return _Resp(400, {"reason": "start_date is out of allowed range"})

    monkeypatch.setattr(drr.requests, "get", _get)
    old = (date.today() - timedelta(days=400)).isoformat()
    out = drr._fetch_weather(40.7, -73.9, old)
    assert out["weather_temp_high_f"] == 55.0 and out["weather_conditions"] == "overcast"
    assert calls == [drr._WX_ARCHIVE_URL]  # straight to history, no forecast call


def test_weather_forecast_refusal_falls_back_to_history(monkeypatch):
    from routers import daily_reports_router as drr
    _fresh_cache(drr)
    calls = []

    def _get(url, params=None, timeout=None):
        calls.append(url)
        if "archive" in url:
            return _Resp(200, _DAILY)
        return _Resp(400, {"reason": "out of allowed range"})

    monkeypatch.setattr(drr.requests, "get", _get)
    d = (date.today() - timedelta(days=60)).isoformat()
    out = drr._fetch_weather(40.7, -73.9, d)
    assert out["weather_temp_low_f"] == 40.0
    assert len(calls) == 2 and "forecast" in calls[0] and "archive" in calls[1]


def test_weather_no_history_raises_plain_error(monkeypatch):
    from routers import daily_reports_router as drr
    _fresh_cache(drr)
    n = {"c": 0}

    def _get(url, params=None, timeout=None):
        n["c"] += 1
        return _Resp(200, {"daily": {"temperature_2m_max": [None], "temperature_2m_min": [None],
                                     "weather_code": [None]}})

    monkeypatch.setattr(drr.requests, "get", _get)
    old = (date.today() - timedelta(days=300)).isoformat()
    with pytest.raises(drr.WeatherHistoryUnavailable):
        drr._fetch_weather(41.0, -74.0, old)
    # Cached: a second try does not call the provider again.
    with pytest.raises(drr.WeatherHistoryUnavailable):
        drr._fetch_weather(41.0, -74.0, old)
    assert n["c"] == 1


def test_weather_recent_date_still_uses_forecast(monkeypatch):
    from routers import daily_reports_router as drr
    _fresh_cache(drr)
    calls = []

    def _get(url, params=None, timeout=None):
        calls.append(url)
        return _Resp(200, _DAILY)

    monkeypatch.setattr(drr.requests, "get", _get)
    out = drr._fetch_weather(40.7, -73.9, date.today().isoformat())
    assert out["weather_temp_high_f"] == 55.0
    assert len(calls) == 1 and "forecast" in calls[0]


# ===================================================================== database

COLLS = ["tasks", "projects", "daily_reports", "daily_report_activities", "audit_log",
         "delays", "daily_presence", "audit_chain_heads"]


def _real_database():
    """The database module the routers really use. Some test files put a
    stand-in "database" module in sys.modules while they are collected, so a
    plain `import database` here can get that stand-in when the whole suite
    runs; the routers keep the real one."""
    from routers import daily_reports_router as drr
    g = drr.get_db.__globals__
    mod = sys.modules.get(g.get("__name__"))
    if mod is not None and getattr(mod, "__dict__", None) is g:
        return mod
    return _ModuleView(g)


class _ModuleView:
    """Attribute access onto a module's globals (used when the real module
    is no longer listed in sys.modules)."""

    def __init__(self, g):
        object.__setattr__(self, "_g", g)

    def __getattr__(self, name):
        return self._g[name]

    def __setattr__(self, name, value):
        self._g[name] = value


def _real_audit():
    from routers import daily_reports_router as drr
    return drr.write_audit.__globals__


def _run(coro_fn):
    async def wrapper():
        database = _real_database()
        database._client, database._db = None, None
        tenant = "t-reg1208a-" + uuid.uuid4().hex[:8]
        db = database.get_db()
        try:
            return await coro_fn(db, tenant)
        finally:
            for c in COLLS:
                await db[c].delete_many({"tenant_id": tenant})
            await db["audit_chain_heads"].delete_many({"_id": tenant})
            await db.daily_report_activities.delete_many({"_reg1208": tenant})
            database._client.close()
            database._client, database._db = None, None
    return asyncio.run(wrapper())


def _ctx(tenant, role="admin", uid="u-admin"):
    return {"tenant_id": tenant, "user": {"id": uid, "role": role},
            "request_id": "req-" + uuid.uuid4().hex[:6]}


async def _project(db, tenant):
    pid = "p-" + uuid.uuid4().hex[:8]
    await db.projects.insert_one({"id": pid, "tenant_id": tenant, "name": "Reg 12/08",
                                  "schedule_engine": "impact_days", "schedule_mode": "mode1"})
    return pid


async def _report(db, tenant, pid, rdate, status="draft"):
    rid = "dr-" + uuid.uuid4().hex[:8]
    await db.daily_reports.insert_one({
        "id": rid, "tenant_id": tenant, "project_id": pid, "report_date": rdate,
        "status": status, "prepared_by": "u-super", "created_at": "2026-11-01T00:00:00+00:00",
        "submitted_by": "u-super" if status != "draft" else None,
    })
    return rid


@needs_db
def test_generic_edit_route_refuses_non_finite_numbers():
    """The generic /crud/{entity}/{id} edit takes a plain dictionary, so it
    checks for NaN / Infinity itself (422, nothing saved)."""
    from fastapi import BackgroundTasks
    from routers.iter8_router import crud_patch

    async def body(db, tenant):
        for bad in (float("nan"), float("inf"), [1, {"x": float("-inf")}]):
            with pytest.raises(HTTPException) as exc:
                await crud_patch("deliveries", "missing-id", {"quantity": bad},
                                 BackgroundTasks(), _ctx(tenant))
            assert exc.value.status_code == 422
    _run(body)


@needs_db
def test_audit_entry_with_nan_is_stored_as_null_and_list_reads(monkeypatch):
    from routers import system_router
    # Same real database the rest of these tests use (see _real_database).
    _real = _real_database()
    monkeypatch.setattr(system_router, "get_db", lambda: _real.get_db())
    write_audit = _real_audit()["write_audit"]
    verify_chain = _real_audit()["verify_chain"]

    async def body(db, tenant):
        # An old entry saved before the fix (raw NaN in the database).
        await db.audit_log.insert_one({
            "id": "old-nan", "tenant_id": tenant, "table_name": "daily_report_activities",
            "op": "UPDATE", "record_id": "r1", "before_data": {"hours_worked": 8.0},
            "after_data": {"hours_worked": float("nan"), "crew_count": float("inf")},
            "created_at": "2026-12-08T13:17:00.000000+00:00", "hash": "x", "prev_hash": "",
            "unchained": True,  # outside the chain, so verify_chain below checks only new rows
        })
        # A new entry written now: the bad numbers are stored as null.
        await write_audit(tenant_id=tenant, table_name="delays", op="UPDATE",
                          record_id="d1", before={"delay_days": 1.0},
                          after={"delay_days": float("nan"), "nested": [float("-inf")]},
                          actor_id="u", request_id="r")
        new = await db.audit_log.find_one({"tenant_id": tenant, "record_id": "d1"}, {"_id": 0})
        assert new["after_data"] == {"delay_days": None, "nested": [None]}
        assert new.get("unchained") is not True
        res = await verify_chain(tenant)
        assert res["valid"] is True, res

        for table in ("daily_report_activities", "delays"):
            docs = await system_router.list_audit(limit=1000, op=None, table_name=table,
                                                  ctx=_ctx(tenant))
            assert docs, table
            json.dumps(docs, allow_nan=False, default=str)  # would raise before the fix
        old = (await system_router.list_audit(limit=1000, op=None,
                                              table_name="daily_report_activities",
                                              ctx=_ctx(tenant)))[0]
        assert old["after_data"]["hours_worked"] is None
        # Stored entry untouched (hash chain data not rewritten).
        raw = await db.audit_log.find_one({"tenant_id": tenant, "id": "old-nan"})
        assert math.isnan(raw["after_data"]["hours_worked"])
    _run(body)


@needs_db
def test_start_of_day_above_end_of_day_refused():
    from routers import daily_reports_router as drr

    async def body(db, tenant):
        pid = await _project(db, tenant)
        rid = await _report(db, tenant, pid, "2026-11-10")
        row_id = "row-" + uuid.uuid4().hex[:6]
        tid = "task-" + uuid.uuid4().hex[:6]
        await db.tasks.insert_one({"id": tid, "tenant_id": tenant, "project_id": pid,
                                   "activity_code": "D100", "description": "Demo",
                                   "planned_start": "2026-11-01", "planned_finish": "2026-11-30",
                                   "pct_complete": 47, "status": "in_progress"})
        await db.daily_report_activities.insert_one({
            "id": row_id, "daily_report_id": rid, "schedule_activity_id": tid,
            "activity_code": "D100", "activity_description": "Demo",
            "pct_complete_start_of_day": 47, "pct_complete_end_of_day": 50,
            "position": 0, "_reg1208": tenant})
        with pytest.raises(HTTPException) as ei:
            await drr.update_grid_row(row_id, DailyReportActivityUpdate(pct_complete_start_of_day=99),
                                      ctx=_ctx(tenant))
        assert ei.value.status_code == 422
        assert ei.value.detail == "Start-of-day percent can't be above end-of-day percent."
        # Also refused when the same save lowers end-of-day below start-of-day.
        with pytest.raises(HTTPException):
            await drr.update_grid_row(row_id, DailyReportActivityUpdate(
                pct_complete_start_of_day=60, pct_complete_end_of_day=55), ctx=_ctx(tenant))
        row = await db.daily_report_activities.find_one({"id": row_id})
        assert row["pct_complete_start_of_day"] == 47
        # Equal or lower is fine.
        out = await drr.update_grid_row(row_id, DailyReportActivityUpdate(pct_complete_start_of_day=50),
                                        ctx=_ctx(tenant))
        assert out.pct_complete_start_of_day == 50
    _run(body)


@needs_db
def test_two_approvals_at_once_only_one_wins():
    from routers import daily_reports_router as drr

    async def body(db, tenant):
        pid = await _project(db, tenant)
        rid = await _report(db, tenant, pid, "2026-11-10", status="submitted")
        results = await asyncio.gather(
            drr.approve_daily_report(rid, ctx=_ctx(tenant, "pm", "u-pm1")),
            drr.approve_daily_report(rid, ctx=_ctx(tenant, "admin", "u-adm")),
            return_exceptions=True)
        ok = [r for r in results if not isinstance(r, Exception)]
        errs = [r for r in results if isinstance(r, HTTPException)]
        assert len(ok) == 1 and len(errs) == 1, results
        assert errs[0].status_code == 409
        assert errs[0].detail == "This report is already approved."
        doc = await db.daily_reports.find_one({"id": rid})
        assert doc["approved_by"] == ok[0].approved_by
        # One approval entry in the audit log.
        n = await db.audit_log.count_documents({"tenant_id": tenant, "record_id": rid})
        assert n == 1
        # Approving again later: the plain message (#94).
        with pytest.raises(HTTPException) as ei:
            await drr.approve_daily_report(rid, ctx=_ctx(tenant, "pm", "u-pm1"))
        assert ei.value.status_code == 409 and ei.value.detail == "This report is already approved."
        # A draft still gets the old message.
        d2 = await _report(db, tenant, pid, "2026-11-11")
        with pytest.raises(HTTPException) as ei:
            await drr.approve_daily_report(d2, ctx=_ctx(tenant, "pm", "u-pm1"))
        assert ei.value.detail == "Daily report must be submitted before approval"
    _run(body)


@needs_db
def test_back_dated_report_ignores_later_delay():
    from services.schedule_feedback import open_delays_for_task

    async def body(db, tenant):
        tid = "task-" + uuid.uuid4().hex[:6]
        base = {"tenant_id": tenant, "linked_task_ids": [tid], "status": "open",
                "description": "x"}
        await db.delays.insert_many([
            {**base, "id": "later", "logged_date": "2026-09-30", "impact_start_date": "2026-09-30"},
            {**base, "id": "earlier", "logged_date": "2026-09-01", "impact_start_date": "2026-09-01"},
            {**base, "id": "logged_late_impact_early", "logged_date": "2026-09-30",
             "impact_start_date": "2026-09-02"},
            {**base, "id": "old_style_date", "date": "2026-09-05"},
        ])
        all_ids = {d["id"] for d in await open_delays_for_task(db, tenant, tid)}
        assert all_ids == {"later", "earlier", "logged_late_impact_early", "old_style_date"}
        ids = {d["id"] for d in await open_delays_for_task(db, tenant, tid, on_or_before="2026-09-09")}
        assert ids == {"earlier", "old_style_date"}
        ids = {d["id"] for d in await open_delays_for_task(db, tenant, tid,
                                                           on_or_before=date(2026, 9, 30))}
        assert ids == all_ids
    _run(body)


@needs_db
def test_add_row_on_back_dated_report_not_blocked_by_later_delay():
    from routers import daily_reports_router as drr

    async def body(db, tenant):
        pid = await _project(db, tenant)
        tid = "task-" + uuid.uuid4().hex[:6]
        await db.tasks.insert_one({"id": tid, "tenant_id": tenant, "project_id": pid,
                                   "activity_code": "P100", "description": "Plumbing rough-in",
                                   "planned_start": "2026-09-01", "planned_finish": "2026-10-30",
                                   "pct_complete": 0, "status": "not_started"})
        await db.delays.insert_one({"id": "dl", "tenant_id": tenant, "linked_task_ids": [tid],
                                    "status": "open", "logged_date": "2026-09-30",
                                    "impact_start_date": "2026-09-30"})
        early = await _report(db, tenant, pid, "2026-09-09")
        row = await drr.add_grid_row(early, drr.AddActivityRow(schedule_activity_id=tid),
                                     ctx=_ctx(tenant))
        assert row.schedule_activity_id == tid
        await db.daily_report_activities.update_one({"id": row.id}, {"$set": {"_reg1208": tenant}})
        late = await _report(db, tenant, pid, "2026-10-01")
        with pytest.raises(HTTPException) as ei:
            await drr.add_grid_row(late, drr.AddActivityRow(schedule_activity_id=tid),
                                   ctx=_ctx(tenant))
        assert ei.value.status_code == 409 and ei.value.detail["code"] == "open_delay"
    _run(body)


@needs_db
def test_report_list_unknown_project_404():
    from routers import daily_reports_router as drr

    async def body(db, tenant):
        with pytest.raises(HTTPException) as ei:
            await drr.list_daily_reports("nope", ctx=_ctx(tenant))
        assert ei.value.status_code == 404 and ei.value.detail == "Project not found"
        pid = await _project(db, tenant)
        await _report(db, tenant, pid, "2026-11-10")
        assert len(await drr.list_daily_reports(pid, ctx=_ctx(tenant))) == 1
    _run(body)


@needs_db
def test_weekly_rollup_hours_by_trade_from_crews():
    from routers import daily_reports_router as drr
    from services.recovery_report import _gather_weekly_rollup

    async def body(db, tenant):
        pid = await _project(db, tenant)
        r1 = await _report(db, tenant, pid, "2026-11-23")
        r2 = await _report(db, tenant, pid, "2026-11-24")
        await db.daily_report_activities.insert_many([
            {"id": "a1", "daily_report_id": r1, "hours_worked": 40, "_reg1208": tenant},
            {"id": "a2", "daily_report_id": r2, "hours_worked": 80, "_reg1208": tenant},
        ])
        await db.daily_presence.insert_many([
            {"id": "c1", "tenant_id": tenant, "daily_report_id": r1, "trade": "Demolition",
             "headcount": 5, "hours_per_person": 8, "total_hours": 40.0},
            {"id": "c2", "tenant_id": tenant, "daily_report_id": r2, "trade": "Demolition",
             "headcount": 5, "hours_per_person": 8, "total_hours": 40.0},
            {"id": "c3", "tenant_id": tenant, "daily_report_id": r2, "trade": "Electrical",
             "headcount": 4, "hours_per_person": 10},
            {"id": "c4", "tenant_id": tenant, "daily_report_id": r2, "trade": "",
             "headcount": 1, "hours_per_person": 8, "total_hours": 8.0},
        ])
        roll = await drr.weekly_rollup(pid, date(2026, 11, 23), ctx=_ctx(tenant))
        assert roll["hours_by_trade"] == {"Demolition": 80.0, "Electrical": 40.0,
                                          "Trade not set": 8.0}
        assert "UNK" not in roll["hours_by_trade"]
        svc = await _gather_weekly_rollup(tenant_id=tenant, project_id=pid,
                                          period_start=date(2026, 11, 23),
                                          period_end=date(2026, 11, 29))
        assert svc["hours_by_trade"] == roll["hours_by_trade"]
        # A week with no crew rows falls back to the rows' own trade codes.
        r3 = await _report(db, tenant, pid, "2026-11-30")
        await db.daily_report_activities.insert_many([
            {"id": "a3", "daily_report_id": r3, "hours_worked": 6, "trade_code": "PLB",
             "_reg1208": tenant},
            {"id": "a4", "daily_report_id": r3, "hours_worked": 2, "_reg1208": tenant},
        ])
        roll = await drr.weekly_rollup(pid, date(2026, 11, 30), ctx=_ctx(tenant))
        assert roll["hours_by_trade"] == {"PLB": 6.0, "Trade not set": 2.0}
    _run(body)
