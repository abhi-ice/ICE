"""Regression round 2, wording polish (server side).

Through the real handlers against the local test MongoDB (DB_NAME must be a
throwaway test_ database; each test uses its own company id and removes only
its own documents):
  * Productivity rates carry the location's name, so the page never has to
    show a raw id; a location from another company with the same id is never
    used, and a missing location gives no name.
  * The weekly report PDF spells out "Percent plan complete" (no "PPC"),
    writes minutes in full and shows the week as MM/DD/YYYY.
"""
import asyncio
import os
import uuid
from datetime import date, datetime, timezone

import pytest

if not os.environ.get("MONGO_URL") or not (os.environ.get("DB_NAME") or "").startswith(("test_", "ice_test", "unit_")):
    pytest.skip("needs the local test MongoDB (MONGO_URL + a test_ DB_NAME)", allow_module_level=True)

import database  # noqa: E402
from routers import iter5_router, iter6_router  # noqa: E402

COLLS = ["projects", "locations", "productivity_observations"]


def _run(coro_fn):
    async def wrapper():
        database._client, database._db = None, None
        tenant = "t-regr2-" + uuid.uuid4().hex[:8]
        other = "t-regr2-other-" + uuid.uuid4().hex[:8]
        db = database.get_db()
        try:
            return await coro_fn(db, tenant, other)
        finally:
            for c in COLLS:
                await db[c].delete_many({"tenant_id": {"$in": [tenant, other]}})
            database._client.close()
            database._client, database._db = None, None
    return asyncio.run(wrapper())


def _ctx(tenant):
    return {"tenant_id": tenant, "user": {"id": "u-admin", "role": "admin"},
            "request_id": "req-" + uuid.uuid4().hex[:6]}


def test_productivity_rates_include_location_names():
    async def body(db, tenant, other):
        pid = "p-" + uuid.uuid4().hex[:8]
        roof = "loc-" + uuid.uuid4().hex
        gone = "loc-" + uuid.uuid4().hex
        foreign = "loc-" + uuid.uuid4().hex
        await db.projects.insert_one({"id": pid, "tenant_id": tenant, "name": "Polish test"})
        await db.locations.insert_one({"id": roof, "tenant_id": tenant, "project_id": pid,
                                       "floor_id": "f1", "name": "Roof"})
        # Same id in another company must never leak its name.
        await db.locations.insert_one({"id": foreign, "tenant_id": other, "project_id": "p-x",
                                       "floor_id": "f1", "name": "Other company room"})
        today = datetime.now(timezone.utc).date().isoformat()
        for loc in (roof, gone, foreign, None):
            await db.productivity_observations.insert_one({
                "id": uuid.uuid4().hex, "tenant_id": tenant, "project_id": pid,
                "trade": "ROOF", "location_id": loc, "date": today,
                "hours_worked": 8.0, "pct_delta": 4.0,
            })
        out = await iter5_router.productivity_rates(project_id=pid, days=30, ctx=_ctx(tenant))
        by_loc = {r["location_id"]: r for r in out["rates"]}
        assert by_loc[roof]["location_name"] == "Roof"
        assert by_loc[gone]["location_name"] is None
        assert by_loc[foreign]["location_name"] is None
        assert by_loc[None]["location_name"] is None
        assert by_loc[roof]["hours_per_pct_point"] == 2.0
    _run(body)


def test_weekly_pdf_spells_out_percent_plan_complete(monkeypatch):
    captured = {}

    async def fake_rollup(project_id, week_starting, ctx):
        return {
            "week_starting": "2026-11-29", "week_ending": "2026-12-05",
            "daily_report_count": 3, "ppc": 67, "total_hours_worked": 40.0,
            "delay_minutes": 30, "weather_impact_minutes": 15,
            "activities_completed": 2, "total_planned_activities": 3,
            "hours_by_trade": {"Roofing": 40.0}, "no_work_days": [],
        }

    async def fake_render(html):
        captured["html"] = html
        return b"%PDF-1.4 test"

    import routers.daily_reports_router as drr
    import services.pdf_safety as pdf_safety
    monkeypatch.setattr(drr, "weekly_rollup", fake_rollup)
    monkeypatch.setattr(pdf_safety, "arender_pdf", fake_render)

    async def body(db, tenant, other):
        pid = "p-" + uuid.uuid4().hex[:8]
        await db.projects.insert_one({"id": pid, "tenant_id": tenant, "name": "Polish test"})
        await iter6_router.weekly_rollup_pdf(pid, date(2026, 11, 29), _ctx(tenant))
    _run(body)

    html = captured["html"]
    assert "Percent plan complete" in html
    assert ">PPC<" not in html
    assert "Delay minutes" in html and "Weather minutes" in html
    assert "11/29/2026" in html and "12/05/2026" in html
    assert "2026-11-29" not in html
