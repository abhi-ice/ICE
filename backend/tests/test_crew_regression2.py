"""Crew fixes from the 11/30/2026 staging re-check (second round).

Through the real handlers against the local test MongoDB (DB_NAME must be a
throwaway test_ database; each test uses its own company id and removes only
its own documents):
  * a crew can't be saved or edited with a negative worker count or
    negative hours, and a new crew needs at least 1 worker (older rows
    saved with 0 workers can still be edited);
  * crew-companies?as_of=<report date> gives each company's newest named
    crew on or before that day, however many crews came after it.
"""
import asyncio
import os
import uuid
from datetime import date

import pytest

if not os.environ.get("MONGO_URL") or not (os.environ.get("DB_NAME") or "").startswith(("test_", "ice_test", "unit_")):
    pytest.skip("needs the local test MongoDB (MONGO_URL + a test_ DB_NAME)", allow_module_level=True)

from fastapi import HTTPException  # noqa: E402

import database  # noqa: E402
from models import DailyPresenceCreate, DailyPresenceUpdate  # noqa: E402
from routers import daily_reports_router as drr  # noqa: E402

COLLS = ["projects", "subcontractors", "daily_reports", "daily_presence", "audit_log", "tasks",
         "project_access_watch", "crew_capacity", "daily_report_activities"]


def _run(coro_fn):
    async def wrapper():
        database._client, database._db = None, None
        tenant = "t-crewr2-" + uuid.uuid4().hex[:8]
        db = database.get_db()
        try:
            return await coro_fn(db, tenant)
        finally:
            for c in COLLS:
                await db[c].delete_many({"tenant_id": tenant})
            database._client.close()
            database._client, database._db = None, None
    return asyncio.run(wrapper())


def _ctx(tenant):
    return {"tenant_id": tenant, "user": {"id": "u-admin", "role": "admin"},
            "request_id": "req-" + uuid.uuid4().hex[:6]}


async def _project(db, tenant, days):
    pid = "p-" + uuid.uuid4().hex[:8]
    await db.projects.insert_one({"id": pid, "tenant_id": tenant, "name": "Crew test"})
    reports = {}
    for day in days:
        rid = "dr-" + uuid.uuid4().hex[:8]
        await db.daily_reports.insert_one({"id": rid, "tenant_id": tenant, "project_id": pid,
                                           "report_date": day, "status": "draft",
                                           "created_at": f"{day}T00:00:00+00:00"})
        reports[day] = rid
    return pid, reports


def test_negative_workers_or_hours_refused():
    # Merged rule (staging 11/30 + live 12/09/2026): the crew body itself
    # refuses negative or zero workers and hours outside 0-24 with plain
    # messages, and a new crew needs at least 1 worker. An older row saved
    # with 0 workers can still be edited when the edit sends no worker count.
    from pydantic import ValidationError
    from services.crew_hours import HOURS_RANGE, WORKERS_AT_LEAST_ONE

    async def body(db, tenant):
        ctx = _ctx(tenant)
        _, reps = await _project(db, tenant, ["2026-11-30"])
        dr = reps["2026-11-30"]
        for hc, hp, msg in ((-3, 8, WORKERS_AT_LEAST_ONE), (2, -5, HOURS_RANGE),
                            (0, 8, WORKERS_AT_LEAST_ONE)):
            with pytest.raises(ValidationError) as ei:
                DailyPresenceCreate(daily_report_id=dr, trade="Labor", company_name="Zed Temp",
                                    headcount=hc, hours_per_person=hp)
            assert msg in str(ei.value)
        # Workers left out (the model's default 0) is refused by the route.
        with pytest.raises(HTTPException) as ei:
            await drr.create_presence(dr, DailyPresenceCreate(
                daily_report_id=dr, trade="Labor", hours_per_person=8), ctx)
        assert ei.value.status_code == 422 and ei.value.detail == WORKERS_AT_LEAST_ONE
        assert await db.daily_presence.count_documents({"tenant_id": tenant}) == 0
        ok = await drr.create_presence(dr, DailyPresenceCreate(
            daily_report_id=dr, trade="Labor", headcount=3, hours_per_person=8), ctx)
        for bad in ({"headcount": -1}, {"hours_per_person": -0.5}):
            with pytest.raises(ValidationError):
                DailyPresenceUpdate(**bad)
        row = await db.daily_presence.find_one({"id": ok.id})
        assert row["headcount"] == 3 and row["total_hours"] == 24
        # A good edit still goes through.
        assert (await drr.patch_presence(ok.id, DailyPresenceUpdate(headcount=2), ctx)).total_hours == 16
        # An older row saved with 0 workers can still be edited.
        await db.daily_presence.insert_one({
            "id": "pz-" + uuid.uuid4().hex[:6], "tenant_id": tenant, "daily_report_id": dr,
            "trade": "Labor", "headcount": 0, "hours_per_person": 8, "total_hours": 0,
            "shift": "first", "created_by": "u-admin", "created_at": "2026-11-30T12:00:00+00:00"})
        zero = await db.daily_presence.find_one({"tenant_id": tenant, "headcount": 0})
        assert (await drr.patch_presence(zero["id"], DailyPresenceUpdate(notes="fixed later"), ctx)).headcount == 0
    _run(body)


def test_crew_companies_as_of_report_date():
    async def body(db, tenant):
        ctx = _ctx(tenant)
        # One back-dated crew on 09/29, then a crew on each of 12 later days.
        later = [f"2026-10-{d:02d}" for d in range(1, 13)]
        pid, reps = await _project(db, tenant, ["2026-09-29", "2026-09-30", *later])
        await drr.create_presence(reps["2026-09-29"], DailyPresenceCreate(
            daily_report_id=reps["2026-09-29"], trade="Concrete", company_name="Hudson Concrete",
            headcount=4, hours_per_person=8, worker_names=["A One", "B Two", "C Three", "D Four"]), ctx)
        for i, day in enumerate(later):
            await drr.create_presence(reps[day], DailyPresenceCreate(
                daily_report_id=reps[day], trade="Concrete", company_name="Hudson Concrete",
                headcount=1, hours_per_person=8, worker_names=[f"Later {i}"]), ctx)
        # Without a date: the newest crews only (09/29 is past the recent list).
        res = await drr.crew_companies(pid, ctx)
        hud = res["companies"][0]
        assert hud["last_crew"]["report_date"] == "2026-10-12"
        assert "2026-09-29" not in [r["report_date"] for r in hud["recent_crews"]]
        # For the 09/30 report: the newest crew on or before 09/30.
        res = await drr.crew_companies(pid, ctx, as_of=date(2026, 9, 30))
        hud = res["companies"][0]
        assert hud["last_crew"]["report_date"] == "2026-09-29"
        assert hud["last_crew"]["worker_names"] == ["A One", "B Two", "C Three", "D Four"]
        assert [r["report_date"] for r in hud["recent_crews"]] == ["2026-09-29"]
        # Same-day crews count; later ones never do.
        res = await drr.crew_companies(pid, ctx, as_of=date(2026, 10, 5))
        hud = res["companies"][0]
        assert hud["last_crew"]["report_date"] == "2026-10-05"
        assert all(r["report_date"] <= "2026-10-05" for r in hud["recent_crews"])
        # Before any crew: the company is still offered, with no names.
        res = await drr.crew_companies(pid, ctx, as_of=date(2026, 9, 1))
        assert [c["name"] for c in res["companies"]] == ["Hudson Concrete"]
        assert res["companies"][0]["last_crew"] is None and res["companies"][0]["recent_crews"] == []
    _run(body)


def test_one_crew_limit_of_999_workers():
    """Phone, desktop and server agree: at most 999 workers on one crew (in
    all, for a crew with mixed hours), the limit live has used since
    12/10/2026, so a crew saved there with 501 to 999 workers can be saved
    again (merge 12/11/2026)."""
    from pydantic import ValidationError
    from services.crew_hours import CREW_TOO_MANY, WORKERS_TOO_MANY
    assert DailyPresenceCreate(daily_report_id="d", trade="Labor", headcount=999).headcount == 999
    assert DailyPresenceCreate(daily_report_id="d", trade="Labor", headcount=600).headcount == 600
    with pytest.raises(ValidationError) as ei:
        DailyPresenceCreate(daily_report_id="d", trade="Labor", headcount=1000)
    assert WORKERS_TOO_MANY in str(ei.value)
    with pytest.raises(ValidationError) as ei:
        DailyPresenceCreate(daily_report_id="d", trade="Labor",
                            hour_groups=[{"workers": 600, "hours": 8}, {"workers": 400, "hours": 4}])
    assert CREW_TOO_MANY in str(ei.value)
