"""Deleting a daily report removes its photos (12/24/2026). The uploads stay
in the photo tray; a tray entry another report still uses stays tagged."""
import asyncio
import os
import uuid

import pytest

if not os.environ.get("MONGO_URL") or not (os.environ.get("DB_NAME") or "").startswith(("test_", "ice_test", "unit_")):
    pytest.skip("needs the local test MongoDB (MONGO_URL + a test_ DB_NAME)", allow_module_level=True)

import database  # noqa: E402
from routers import daily_reports_router as drr  # noqa: E402

COLLS = ["projects", "daily_reports", "photos", "photo_tray", "delays", "rfis", "audit_log"]


def _run(fn):
    async def wrapper():
        database._client, database._db = None, None
        tenant = "t-drphoto-" + uuid.uuid4().hex[:8]
        db = database.get_db()
        try:
            return await fn(db, tenant)
        finally:
            for c in COLLS:
                await db[c].delete_many({"tenant_id": tenant})
            database._client.close()
            database._client, database._db = None, None
    return asyncio.run(wrapper())


def test_deleting_report_removes_its_photos_only():
    async def body(db, t):
        ctx = {"tenant_id": t, "user": {"id": "u-admin", "role": "admin"}, "request_id": "r1"}
        pid = "p-" + uuid.uuid4().hex[:6]
        await db.projects.insert_one({"id": pid, "tenant_id": t, "name": "x", "status": "active"})
        for rid, day in (("dr-a", "2026-12-01"), ("dr-b", "2026-12-02")):
            await db.daily_reports.insert_one({"id": rid + t, "tenant_id": t, "project_id": pid,
                                               "report_date": day, "status": "draft"})
        a, b = "dr-a" + t, "dr-b" + t
        for tid in ("tray-only", "tray-shared", "tray-archived"):
            await db.photo_tray.insert_one({"id": tid + t, "tenant_id": t, "project_id": pid,
                                            "status": "archived" if tid == "tray-archived" else "tagged"})
        await db.photos.insert_many([
            {"id": "ph1" + t, "tenant_id": t, "project_id": pid, "daily_report_id": a, "tray_photo_id": "tray-only" + t},
            {"id": "ph2" + t, "tenant_id": t, "project_id": pid, "daily_report_id": a, "tray_photo_id": "tray-shared" + t},
            {"id": "ph3" + t, "tenant_id": t, "project_id": pid, "daily_report_id": b, "tray_photo_id": "tray-shared" + t},
            {"id": "ph4" + t, "tenant_id": t, "project_id": pid, "daily_report_id": a, "tray_photo_id": "tray-archived" + t},
            # same report id in ANOTHER company must not be touched
            {"id": "ph5" + t, "tenant_id": t + "-other", "project_id": pid, "daily_report_id": a},
        ])
        await db.delays.insert_one({"id": "dl" + t, "tenant_id": t, "project_id": pid, "daily_report_id": a})

        res = await drr.delete_daily_report(a, None, ctx)
        assert res["cascade_deleted"]["photos"] == 3
        left = {p["id"] for p in await db.photos.find({"tenant_id": t}).to_list(None)}
        assert left == {"ph3" + t}
        tray = {d["id"]: d["status"] for d in await db.photo_tray.find({"tenant_id": t}).to_list(None)}
        assert tray["tray-only" + t] == "untagged"
        assert tray["tray-shared" + t] == "tagged"
        assert tray["tray-archived" + t] == "archived"
        assert await db.photos.count_documents({"id": "ph5" + t}) == 1
        await db.photos.delete_many({"tenant_id": t + "-other"})
        dl = await db.delays.find_one({"id": "dl" + t})
        assert dl and dl["daily_report_id"] is None
        audits = await db.audit_log.count_documents({"tenant_id": t, "table_name": "photos", "op": "CASCADE_DELETE_FROM_DR"})
        assert audits == 3
    _run(body)
