"""Server data fixes from the 12/31/2026 regression (lane A2).

  1. Deleting a daily report left its voice notes pointing at it: voice
     notes name the report as linked_entity_type "daily_report" +
     linked_entity_id, a pair the delete never cleared, while the answer
     still listed voice notes as unlinked. The answer now names only what
     really changed, with counts.
  2. The internal report PDF listed an open delay logged on a LATER report
     under "Open delay reminders". Only delays logged before the report's
     date are listed now (same rule as the carried-delays route).
  3. The photo evidence pack (PDF / Word) could come from a 5-minute cache
     made before new photos were added. The cache key now carries a
     fingerprint of the photos read for the pack.

The database checks use the local test MongoDB (DB_NAME must be a throwaway
test database; every test uses its own company id and removes only its own
documents).
"""
import asyncio
import os
import uuid

import pytest

_HAS_DB = bool(os.environ.get("MONGO_URL")) and (os.environ.get("DB_NAME") or "").startswith(
    ("test_", "ice_test", "unit_"))
needs_db = pytest.mark.skipif(
    not _HAS_DB, reason="needs the local test MongoDB (MONGO_URL + a test_ DB_NAME)")

# Imported when this file is collected so the real modules are used even
# when other test files later put stand-ins for "database" in place.
from routers import daily_reports_router as drr  # noqa: E402
from routers import iter6_router  # noqa: E402
from services import exhibit_exports as ex  # noqa: E402

COLLS = ["projects", "daily_reports", "daily_report_activities", "tasks", "delays",
         "qc_issues", "safety_events", "rfis", "deliveries", "coordination_events",
         "voice_annotations", "daily_presence", "daily_report_attendance", "photos",
         "photo_tray", "audit_log", "users"]


def _real_database():
    import sys
    g = drr.get_db.__globals__
    mod = sys.modules.get(g.get("__name__"))
    if mod is not None and getattr(mod, "__dict__", None) is g:
        return mod

    class _View:
        def __getattr__(self, name):
            return g[name]

        def __setattr__(self, name, value):
            g[name] = value
    return _View()


def _run(coro_fn):
    database = _real_database()

    async def wrapper():
        database._client, database._db = None, None
        tenant = "t-reg1231b-" + uuid.uuid4().hex[:8]
        db = database.get_db()
        try:
            return await coro_fn(db, tenant)
        finally:
            rows = await db.daily_reports.find({"tenant_id": tenant}, {"id": 1}).to_list(None)
            ids = [r["id"] for r in rows]
            await db.daily_report_activities.delete_many({"daily_report_id": {"$in": ids}})
            for c in COLLS:
                await db[c].delete_many({"tenant_id": {"$in": [tenant, tenant + "-other"]}})
            await db["audit_chain_heads"].delete_many({"_id": tenant})
            database._client.close()
            database._client, database._db = None, None
    return asyncio.run(wrapper())


def _ctx(tenant, role="admin", uid="u-admin"):
    return {"tenant_id": tenant, "user": {"id": uid, "role": role, "full_name": "Ann"},
            "role": role, "request_id": "req-" + uuid.uuid4().hex[:6]}


async def _project(db, tenant):
    pid = "p-" + uuid.uuid4().hex[:8]
    await db.projects.insert_one({"id": pid, "tenant_id": tenant, "name": "Reg 12/31",
                                  "status": "active", "schedule_engine": "impact_days",
                                  "schedule_mode": "mode1"})
    return pid


async def _report(db, tenant, pid, day, status="draft"):
    rid = "dr-" + uuid.uuid4().hex[:8]
    await db.daily_reports.insert_one({
        "id": rid, "tenant_id": tenant, "project_id": pid, "report_date": day,
        "status": status, "prepared_by": "u-admin", "created_at": "2026-12-01T00:00:00+00:00",
    })
    return rid


# =====================================================================
# 1. Deleting a report unlinks its voice notes, and says so truthfully
# =====================================================================
@needs_db
def test_delete_report_unlinks_voice_notes_and_reports_true_counts():

    async def body(db, t):
        pid = await _project(db, t)
        gone = await _report(db, t, pid, "2026-02-04")
        keep = await _report(db, t, pid, "2026-02-05")
        await db.voice_annotations.insert_many([
            {"id": "vn1", "tenant_id": t, "project_id": pid, "kind": "voice_note",
             "linked_entity_type": "daily_report", "linked_entity_id": gone},
            # older note: no project of its own, odd spelling of the type
            {"id": "vn2", "tenant_id": t, "kind": "voice_note",
             "linked_entity_type": " Daily_Report ", "linked_entity_id": gone},
            {"id": "vn3", "tenant_id": t, "project_id": pid, "kind": "voice_note",
             "linked_entity_type": "daily_report", "linked_entity_id": keep},
            # linked to a task that happens to share nothing with the report
            {"id": "vn4", "tenant_id": t, "project_id": pid, "kind": "voice_note",
             "linked_entity_type": "task", "linked_entity_id": gone},
            # same report id in another company is never touched
            {"id": "vn5", "tenant_id": t + "-other", "kind": "voice_note",
             "linked_entity_type": "daily_report", "linked_entity_id": gone},
        ])
        await db.deliveries.insert_one({"id": "dv1", "tenant_id": t, "project_id": pid,
                                        "daily_report_id": gone,
                                        "parent_daily_report_id": gone})

        res = await drr.delete_daily_report(gone, None, _ctx(t))
        counts = res["cascade_unlinked_counts"]
        assert counts["voice_annotations"] == 2
        # one record with two fields pointing at the report counts once
        assert counts["deliveries"] == 1
        assert counts["delays"] == 0
        assert set(res["cascade_unlinked"]) == {"voice_annotations", "deliveries"}

        vn = {d["id"]: d for d in await db.voice_annotations.find(
            {"tenant_id": {"$in": [t, t + "-other"]}}, {"_id": 0}).to_list(None)}
        for i in ("vn1", "vn2"):
            assert vn[i]["linked_entity_type"] is None and vn[i]["linked_entity_id"] is None
            assert vn[i]["project_id"] == pid  # still lists under its project
        assert vn["vn3"]["linked_entity_id"] == keep
        assert vn["vn4"]["linked_entity_type"] == "task" and vn["vn4"]["linked_entity_id"] == gone
        assert vn["vn5"]["linked_entity_id"] == gone and "project_id" not in vn["vn5"]
        dv = await db.deliveries.find_one({"id": "dv1"})
        assert dv["daily_report_id"] is None and dv["parent_daily_report_id"] is None

    _run(body)


@needs_db
def test_delete_report_with_nothing_linked_lists_nothing_unlinked():

    async def body(db, t):
        pid = await _project(db, t)
        gone = await _report(db, t, pid, "2026-02-06")
        res = await drr.delete_daily_report(gone, None, _ctx(t))
        assert res["cascade_unlinked"] == []
        assert all(n == 0 for n in res["cascade_unlinked_counts"].values())

    _run(body)


# =====================================================================
# 2. Internal PDF reminders list only delays logged before the report
# =====================================================================
def test_delay_logged_before_rule():
    f = iter6_router.delay_logged_before
    assert f({"logged_date": "2026-02-20"}, "2026-02-23")
    assert not f({"logged_date": "2026-02-26"}, "2026-02-23")
    assert not f({"logged_date": "2026-02-23T08:00:00"}, "2026-02-23")  # same day
    assert f({"logged_date": None, "date": "2026-02-21"}, "2026-02-23")
    assert not f({"logged_date": None, "date": "2026-02-24"}, "2026-02-23")
    assert not f({}, "2026-02-23")
    assert f({"logged_date": "2026-03-01"}, None)  # report without a date: no limit


@pytest.fixture
def captured_html(monkeypatch):
    import services.pdf_safety as ps
    pages = []

    async def fake_render(html, **kw):
        pages.append(html)
        return b"%PDF-stub"
    monkeypatch.setattr(ps, "arender_pdf", fake_render)
    return pages


@needs_db
def test_internal_pdf_reminders_skip_later_delays(captured_html):

    async def body(db, t):
        pid = await _project(db, t)
        await db.tasks.insert_one({"id": "tk1-" + t, "tenant_id": t, "project_id": pid,
                                   "display_name": "Duct supports", "status": "in_progress"})
        rid = await _report(db, t, pid, "2026-02-23", status="submitted")
        later = await _report(db, t, pid, "2026-02-26")
        await db.daily_report_activities.insert_one({
            "id": "ra-" + t, "daily_report_id": rid, "schedule_activity_id": "tk1-" + t,
            "percent_complete_today": 10})
        base = {"tenant_id": t, "project_id": pid, "status": "open",
                "linked_task_ids": ["tk1-" + t], "severity": "minor"}
        await db.delays.insert_many([
            {**base, "id": "dl-early", "logged_date": "2026-02-20",
             "description": "EARLIER delay supplier"},
            {**base, "id": "dl-nolog", "logged_date": None, "date": "2026-02-21",
             "description": "UNDATED earlier delay"},
            {**base, "id": "dl-later", "logged_date": "2026-02-26", "daily_report_id": later,
             "description": "LATER delay from another report"},
        ])
        await iter6_router.export_daily_report_pdf(rid, mode="internal", ctx=_ctx(t))

    _run(body)
    html = captured_html[-1]
    assert "Open delay reminders (2)" in html
    assert "EARLIER delay supplier" in html and "UNDATED earlier delay" in html
    assert "LATER delay from another report" not in html


# =====================================================================
# 3. The photo evidence pack cache never serves an older photo set
# =====================================================================
def _payload(tid, rows):
    return {"tenant_id": tid, "project_id": "p-pack", "project_name": "Pack",
            "project_timezone": "America/New_York", "is_cui_project": False,
            "filters": {}, "filter_hash": "same-filters", "generated_at": "x",
            "rows": rows, "count": len(rows), "chain_of_custody_hash": "h"}


@pytest.mark.parametrize("fmt", ["pdf", "docx"])
def test_evidence_pack_cache_follows_photo_set(monkeypatch, fmt):
    tid = "t-" + uuid.uuid4().hex[:8]
    state = {"rows": [{"id": "ph1", "sha256_hash": "a", "created_at": "2026-12-31T10:00:00Z"}]}
    renders = []

    async def _gather(**kw):
        return _payload(tid, [dict(r) for r in state["rows"]])

    async def _previews(payload, tenant_id):
        return {}

    def _render(payload, previews):
        renders.append(payload["count"])
        return f"pack with {payload['count']} photos".encode()

    async def _arun_pdf(fn, *a, **kw):
        return fn(*a, **kw)

    import services.pdf_safety as ps
    monkeypatch.setattr(ex, "gather_photo_evidence", _gather)
    monkeypatch.setattr(ex, "_load_previews", _previews)
    monkeypatch.setattr(ex, "render_photo_pack_pdf", _render)
    monkeypatch.setattr(ex, "render_photo_pack_docx", _render)
    monkeypatch.setattr(ps, "arun_pdf", _arun_pdf)

    def export():
        return asyncio.run(ex.render_photo_evidence_pack(
            tenant_id=tid, project_id="p-pack", fmt=fmt))[0]

    assert export() == b"pack with 1 photos"
    assert export() == b"pack with 1 photos"
    assert renders == [1]  # same photos, same filters -> cached copy reused

    state["rows"].append({"id": "ph2", "sha256_hash": "b", "created_at": "2026-12-31T10:01:00Z"})
    assert export() == b"pack with 2 photos"
    assert renders == [1, 2]

    # an edited photo (caption changed) is not served from the old copy
    state["rows"][0]["caption"] = "North wall"
    export()
    assert renders == [1, 2, 2]


def test_content_fingerprint_ignores_generated_time_only():
    a = _payload("t", [{"id": "ph1", "sha256_hash": "a"}])
    b = dict(a, generated_at="later")
    assert ex.content_fingerprint(a) == ex.content_fingerprint(b)
    c = _payload("t", [{"id": "ph1", "sha256_hash": "a"}, {"id": "ph2"}])
    assert ex.content_fingerprint(a) != ex.content_fingerprint(c)
    # audit rows use their own stored hash
    d = {"rows": [{"id": "a1", "hash": "x"}], "count": 1}
    e = {"rows": [{"id": "a1", "hash": "y"}], "count": 1}
    assert ex.content_fingerprint(d) != ex.content_fingerprint(e)
