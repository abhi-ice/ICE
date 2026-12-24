"""Regression 12/08/2026, cluster C: permissions, duplicate saves and edit
history.

  #12  A replayed create (lost answer, offline queue sends it again) made a
       second record. services/idempotency.py now answers a repeat POST that
       carries the same Idempotency-Key with the first answer.
  #85  Two sends of the same Save made two delays (same guard, the form
       keeps one key while it is open); concurrent edits lost edit_count
       updates; an identical save added an edit entry. stamp_edit_metadata
       now uses $inc and skips saves that changed nothing.
  #15  A viewer could run the company-wide knowledge-base ingest; reindex of
       a spec that does not exist answered "queued".
  #16  Some project routes answered 404 to a non-member superintendent or
       viewer even while per-project access is in watch-only mode.

The duplicate-save and edit-count checks use a real MongoDB (MONGO_URL, a
throwaway DB_NAME such as test_*); they are skipped when none is reachable.
The permission checks call the handlers with the in-memory fake database of
test_project_access_foundation.
"""
import asyncio
import importlib
import os
import sys
import uuid

import pytest
from fastapi import BackgroundTasks, FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse

MODULES = [
    "routers.project_members_router", "routers.recovery_reports_router",
    "routers.submittal_sla_router", "routers.resource_leveling_router",
    "routers.photo_tray_router", "routers.field_suggestions_router",
    "routers.iter3_router", "routers.iter7_router",
]
PATCHED = ["auth", "services.project_access", "services.project_scope"] + MODULES

_stand_ins = {n: sys.modules[n] for n in ("database", "audit")
              if n in sys.modules and not getattr(sys.modules[n], "__file__", None)}
for _n in _stand_ins:
    del sys.modules[_n]
try:
    for _m in PATCHED + ["services.edit_permissions", "services.idempotency", "audit"]:
        importlib.import_module(_m)
    real_audit = importlib.import_module("audit")
finally:
    sys.modules.update(_stand_ins)

import auth  # noqa: E402
from services import runtime_settings  # noqa: E402
from services import idempotency as idem  # noqa: E402
from services import edit_permissions as ep  # noqa: E402

import test_project_access_foundation as F  # noqa: E402
from test_project_access_foundation import A, B, P1, P2, PB, run, _token  # noqa: E402


def _test_db_name():
    name = (os.environ.get("DB_NAME") or "").strip()
    if not name.lower().startswith(("test_", "ice_test", "unit_", "smoke")):
        return None
    return name


def _mongo_or_skip():
    url = os.environ.get("MONGO_URL")
    name = _test_db_name()
    if not url or not name:
        pytest.skip("needs MONGO_URL and a throwaway DB_NAME (test_...)")
    from motor.motor_asyncio import AsyncIOMotorClient
    from pymongo import MongoClient
    try:
        MongoClient(url, serverSelectionTimeoutMS=1500).admin.command("ping")
    except Exception:
        pytest.skip("MongoDB not reachable")
    return lambda: AsyncIOMotorClient(url)[name]


# =====================================================================
# #12 / #85 (1): duplicate-save guard
# =====================================================================

def _app(db_factory, made):
    app = FastAPI()

    @app.post("/api/delays")
    async def create(request: Request):
        body = await request.json()
        if body.get("fail"):
            return JSONResponse({"detail": "bad"}, status_code=422)
        await asyncio.sleep(0.05)   # long enough for a second copy to overlap
        rid = str(uuid.uuid4())
        made.append(rid)
        return {"id": rid, "description": body.get("description")}

    app.add_middleware(idem.IdempotencyMiddleware)
    return app


async def _client_for(app):
    import httpx
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=app),
                             base_url="http://test")


def _headers(uid="super1", tid=A, key=None):
    h = {"Authorization": f"Bearer {_token(uid, tid)}"}
    if key:
        h["Idempotency-Key"] = key
    return h


@pytest.fixture
def mongo(monkeypatch):
    factory = _mongo_or_skip()
    holder = {}

    def _get():
        if "db" not in holder:
            holder["db"] = factory()
        return holder["db"]
    monkeypatch.setattr(idem, "_get_db", _get)

    # The test accounts are not in the database; the 12/23/2026 check that
    # the sender is still signed in is covered on its own elsewhere.
    async def _signed_in(scope):
        return True
    monkeypatch.setattr(idem, "_still_signed_in", _signed_in)
    idem.reset_for_tests()

    async def _clean():
        await factory()[idem.COLLECTION].delete_many({})
    asyncio.run(_clean())
    yield holder
    holder.clear()


def _run_with_fresh_db(holder, coro_fn):
    async def go():
        holder.clear()   # motor client must belong to this event loop
        return await coro_fn()
    return asyncio.run(go())


def test_replay_with_same_key_returns_first_record(mongo):
    made = []
    app = _app(None, made)

    async def go():
        async with await _client_for(app) as c:
            key = str(uuid.uuid4())
            body = {"description": "rain", "add_reason": "late entry for Monday"}
            r1 = await c.post("/api/delays", json=body, headers={**_headers(key=key), "X-Drain-Replay": "1"})
            r2 = await c.post("/api/delays", json=body, headers={**_headers(key=key), "X-Drain-Replay": "1"})
            return r1, r2
    r1, r2 = _run_with_fresh_db(mongo, go)
    assert r1.status_code == 200 and r2.status_code == 200
    assert r1.json()["id"] == r2.json()["id"]
    assert len(made) == 1
    assert r2.headers.get("idempotent-replayed") == "true"


def test_double_send_at_once_makes_one_record(mongo):
    made = []
    app = _app(None, made)

    async def go():
        async with await _client_for(app) as c:
            key = str(uuid.uuid4())
            body = {"description": "double click"}
            return await asyncio.gather(*[
                c.post("/api/delays", json=body, headers=_headers(key=key)) for _ in range(3)])
    rs = _run_with_fresh_db(mongo, go)
    assert all(r.status_code == 200 for r in rs)
    assert len({r.json()["id"] for r in rs}) == 1
    assert len(made) == 1


def test_different_key_or_no_key_behaves_as_before(mongo):
    made = []
    app = _app(None, made)

    async def go():
        async with await _client_for(app) as c:
            body = {"description": "two real delays"}
            a = await c.post("/api/delays", json=body, headers=_headers(key="k-one"))
            b = await c.post("/api/delays", json=body, headers=_headers(key="k-two"))
            n1 = await c.post("/api/delays", json=body, headers=_headers())
            n2 = await c.post("/api/delays", json=body, headers=_headers())
            return a, b, n1, n2
    a, b, n1, n2 = _run_with_fresh_db(mongo, go)
    assert len({a.json()["id"], b.json()["id"], n1.json()["id"], n2.json()["id"]}) == 4
    assert len(made) == 4


def test_same_key_other_user_or_other_body_is_a_new_save(mongo):
    made = []
    app = _app(None, made)

    async def go():
        async with await _client_for(app) as c:
            a = await c.post("/api/delays", json={"description": "x"}, headers=_headers("super1", key="k"))
            b = await c.post("/api/delays", json={"description": "x"}, headers=_headers("pm1", key="k"))
            d = await c.post("/api/delays", json={"description": "changed"}, headers=_headers("super1", key="k"))
            return a, b, d
    a, b, d = _run_with_fresh_db(mongo, go)
    assert len({a.json()["id"], b.json()["id"], d.json()["id"]}) == 3


def test_refused_save_is_not_remembered(mongo):
    made = []
    app = _app(None, made)

    async def go():
        async with await _client_for(app) as c:
            bad = await c.post("/api/delays", json={"fail": True}, headers=_headers(key="k-f"))
            again = await c.post("/api/delays", json={"fail": True}, headers=_headers(key="k-f"))
            return bad, again
    bad, again = _run_with_fresh_db(mongo, go)
    assert bad.status_code == 422 and again.status_code == 422
    assert again.headers.get("idempotent-replayed") is None


def test_no_sign_in_or_database_trouble_never_refuses(mongo, monkeypatch):
    made = []
    app = _app(None, made)

    def _broken():
        raise RuntimeError("database down")

    async def go():
        async with await _client_for(app) as c:
            anon = await c.post("/api/delays", json={"description": "a"},
                                headers={"Idempotency-Key": "k-anon"})
            monkeypatch.setattr(idem, "_get_db", _broken)
            down = await c.post("/api/delays", json={"description": "b"}, headers=_headers(key="k-down"))
            return anon, down
    anon, down = _run_with_fresh_db(mongo, go)
    assert anon.status_code == 200 and down.status_code == 200
    assert len(made) == 2


def test_ttl_index_is_one_day(mongo):
    made = []
    app = _app(None, made)

    async def go():
        async with await _client_for(app) as c:
            await c.post("/api/delays", json={"description": "i"}, headers=_headers(key="k-i"))
        info = await mongo["db"][idem.COLLECTION].index_information()
        return info
    info = _run_with_fresh_db(mongo, go)
    ttl = [v for v in info.values() if v.get("expireAfterSeconds") is not None]
    assert ttl and ttl[0]["expireAfterSeconds"] == 24 * 3600


def test_server_installs_the_guard():
    src = open(os.path.join(os.path.dirname(__file__), "..", "server.py"), encoding="utf-8").read()
    assert "app.add_middleware(IdempotencyMiddleware)" in src
    assert idem.is_guarded_request("POST", "/api/delays")
    assert not idem.is_guarded_request("PATCH", "/api/delays/x")
    assert not idem.is_guarded_request("POST", "/api/auth/login")


# =====================================================================
# #85 (2): edit count under concurrent edits; identical saves
# =====================================================================

@pytest.fixture
def edits_db(monkeypatch):
    factory = _mongo_or_skip()
    audits = []

    async def _audit(**kw):
        audits.append(kw)
    # stamp_edit_metadata imports write_audit from whatever "audit" module
    # is loaded when it runs.
    monkeypatch.setattr(real_audit, "write_audit", _audit)
    if sys.modules.get("audit") is not None and sys.modules["audit"] is not real_audit:
        monkeypatch.setattr(sys.modules["audit"], "write_audit", _audit, raising=False)
    return factory, audits


def test_concurrent_edits_each_count(edits_db):
    factory, audits = edits_db
    rid = f"qc-{uuid.uuid4()}"

    async def go():
        db = factory()
        await db.qc_issues_regtest.insert_one({"id": rid, "tenant_id": A, "title": "crack"})
        before = await db.qc_issues_regtest.find_one({"id": rid}, {"_id": 0})

        async def one(i):
            after = {**before, "title": f"crack {i}"}
            await ep.stamp_edit_metadata(
                db=db, collection="qc_issues_regtest", record_id=rid, tenant_id=A,
                actor_id="super2", edit_reason=f"edit number {i} reason", before=before, after=after)
        await asyncio.gather(*[one(i) for i in range(5)])
        doc = await db.qc_issues_regtest.find_one({"id": rid}, {"_id": 0})
        await db.qc_issues_regtest.delete_many({"id": rid})
        return doc
    doc = asyncio.run(go())
    assert doc["edit_count"] == 5
    assert doc["post_submit_edited"] is True
    counts = sorted(a["after"]["edit_count"] for a in audits)
    assert counts == [1, 2, 3, 4, 5]
    # The edit entry carries THIS edit's reason, not an older one.
    assert all(a["after"]["last_edit_reason"].startswith("edit number") for a in audits)


def test_identical_save_adds_no_edit_entry(edits_db):
    factory, audits = edits_db
    rid = f"qc-{uuid.uuid4()}"

    async def go():
        db = factory()
        await db.qc_issues_regtest.insert_one({"id": rid, "tenant_id": A, "title": "crack",
                                               "edit_count": 2, "updated_at": "old"})
        before = await db.qc_issues_regtest.find_one({"id": rid}, {"_id": 0})
        after = {**before, "updated_at": "new"}   # only the save time differs
        await ep.stamp_edit_metadata(
            db=db, collection="qc_issues_regtest", record_id=rid, tenant_id=A,
            actor_id="super2", edit_reason="same values again", before=before, after=after)
        doc = await db.qc_issues_regtest.find_one({"id": rid}, {"_id": 0})
        await db.qc_issues_regtest.delete_many({"id": rid})
        return doc
    doc = asyncio.run(go())
    assert doc["edit_count"] == 2
    assert "last_edit_reason" not in doc
    assert audits == []


def test_record_changed_rules():
    assert not ep.record_changed({"a": 1, "updated_at": "1"}, {"a": 1, "updated_at": "2"})
    assert ep.record_changed({"a": 1}, {"a": 2})
    assert ep.record_changed({"a": 1}, {"a": 1, "b": 3})
    assert ep.record_changed(None, {"a": 1})


# =====================================================================
# #15: knowledge-base ingest and spec reindex
# =====================================================================

@pytest.fixture
def db(monkeypatch):
    d = F.DB()
    F._seed(d)
    for name in PATCHED:
        mod = importlib.import_module(name)
        if hasattr(mod, "get_db"):
            monkeypatch.setattr(mod, "get_db", lambda: d)
    monkeypatch.setattr(auth, "_attempt_indexes_ready", False)

    async def _audit(**kw):
        d.audit_log.docs.append({"op": kw.get("op")})
    for name in MODULES:
        mod = importlib.import_module(name)
        if hasattr(mod, "write_audit"):
            monkeypatch.setattr(mod, "write_audit", _audit)
    monkeypatch.delenv("FF_PROJECT_ACCESS", raising=False)
    runtime_settings.reset_cache_for_tests()
    d.project_specs.docs += [
        {"id": "spec1", "tenant_id": A, "project_id": P1, "title": "Div 03"},
        {"id": "specB", "tenant_id": B, "project_id": PB, "title": "Bee"},
    ]
    yield d
    runtime_settings.reset_cache_for_tests()


@pytest.fixture
def enforced(monkeypatch):
    monkeypatch.setenv("FF_PROJECT_ACCESS", "1")
    runtime_settings.reset_cache_for_tests()
    yield
    runtime_settings.reset_cache_for_tests()


def _ctx(uid, tid=A, method="GET"):
    ctx = run(auth.build_request_context(_token(uid, tid), None))
    ctx["_pa_method"] = method
    return ctx


def _status(coro):
    with pytest.raises(HTTPException) as e:
        run(coro)
    return e.value.status_code


def test_kb_ingest_is_managers_only(db):
    i7 = importlib.import_module("routers.iter7_router")
    for uid in ("viewer1", "super1", "foreman1", "pe1"):
        assert _status(i7.kb_ingest_historical(ctx=_ctx(uid, method="POST"))) == 403
    for uid in ("admin1", "pm1", "px1"):
        assert "ingested" in run(i7.kb_ingest_historical(ctx=_ctx(uid, method="POST")))


def test_spec_reindex_checks_spec_and_role(db):
    i3 = importlib.import_module("routers.iter3_router")
    missing = "00000000-0000-0000-0000-000000000000"
    assert _status(i3.specs_reindex(missing, BackgroundTasks(), ctx=_ctx("admin1", method="POST"))) == 404
    # Another company's spec is not found either.
    assert _status(i3.specs_reindex("specB", BackgroundTasks(), ctx=_ctx("admin1", method="POST"))) == 404
    assert _status(i3.specs_reindex("spec1", BackgroundTasks(), ctx=_ctx("viewer1", method="POST"))) == 403
    bg = BackgroundTasks()
    assert run(i3.specs_reindex("spec1", bg, ctx=_ctx("super1", method="POST")))["queued"] is True
    assert len(bg.tasks) == 1


# =====================================================================
# #16: project routes follow the app-wide watch-only rule
# =====================================================================

def _six_routes(monkeypatch):
    pm = importlib.import_module("routers.project_members_router")
    rr = importlib.import_module("routers.recovery_reports_router")
    sl = importlib.import_module("routers.submittal_sla_router")
    rl = importlib.import_module("routers.resource_leveling_router")
    pt = importlib.import_module("routers.photo_tray_router")

    async def fake_aging(**kw):
        return {"project_id": kw["project_id"], "buckets": []}

    async def fake_demand(**kw):
        return {"trades": [], "days": [], "matrix": {}}
    monkeypatch.setattr(sl.sla, "get_aging_summary", fake_aging)
    monkeypatch.setattr(rl.svc, "get_project_demand_breakdown", fake_demand)

    def calls(ctx, pid):
        return [
            pm.list_project_members(pid, ctx=ctx),
            rr.list_project_reports(pid, type=None, status=None, date_range_start=None,
                                    date_range_end=None, ctx=ctx),
            sl.aging_summary_endpoint(pid, days=90, bypass_cache=False, ctx=ctx),
            sl.overdue_list_endpoint(pid, ctx=ctx),
            rl.get_project_demand(pid, date_range_start=None, date_range_end=None, ctx=ctx),
            pt.get_ai_analysis("tray-" + pid, ctx=ctx),
        ]
    return calls


def _add_trays(db):
    for pid, tid in ((P1, A), (P2, A), (PB, B)):
        db.photo_tray.docs.append({"id": "tray-" + pid, "tenant_id": tid, "project_id": pid,
                                   "ai_analysis_status": "completed"})


def test_non_members_can_read_while_watch_only(db, monkeypatch):
    calls = _six_routes(monkeypatch)
    _add_trays(db)
    for uid in ("super1", "viewer1"):
        for coro in calls(_ctx(uid), P2):     # not assigned to P2
            assert run(coro) is not None
    # The would-be refusals are recorded in the watch log.
    assert db.project_access_watch.docs


def test_non_members_refused_when_switch_on(db, enforced, monkeypatch):
    calls = _six_routes(monkeypatch)
    _add_trays(db)
    for uid in ("super1", "viewer1"):
        for coro in calls(_ctx(uid), P2):
            assert _status(coro) == 404
        # Their own project still works.
        for coro in calls(_ctx(uid), P1):
            assert run(coro) is not None


def test_other_company_project_is_always_not_found(db, monkeypatch):
    calls = _six_routes(monkeypatch)
    _add_trays(db)
    for coro in calls(_ctx("super1"), PB):
        assert _status(coro) == 404


def test_limited_admin_still_enforced_with_switch_off(db, monkeypatch):
    calls = _six_routes(monkeypatch)
    _add_trays(db)
    for coro in calls(_ctx("admin2"), P1):    # admin2 is limited to P2
        assert _status(coro) == 404
    for coro in calls(_ctx("admin2"), P2):
        assert run(coro) is not None


def test_viewer_cannot_add_kb_entries(db):
    i7 = importlib.import_module("routers.iter7_router")
    body = i7.KbEntryCreate(title="T", body="B")
    assert _status(i7.kb_create(body, ctx=_ctx("viewer1", method="POST"))) == 403
    assert run(i7.kb_create(body, ctx=_ctx("super1", method="POST")))["title"] == "T"
