"""12/08/2026 regression run: server freezes and slow saves (fixed 12/09/2026).

  #47 / #18  weather look-up: provider call on a worker thread (the server
             keeps answering), 10-minute cache, 422 for impossible
             coordinates, plain 502 message without the provider address.
  #48 / #67  sign-in: the password check runs on a worker thread.
  #52 / #75  delay impact days: loaded with one query per collection instead
             of four per task; the result is identical to the per-task form.
             The delay impact preview walks both scenarios from one load.
  #69        access log keeps only failed requests (status 400 and up).
  #71        search-everything: per-person limit, 429 with a plain message.
  #73        search nightly record: no duplicate insert once tonight's run
             is claimed.
  #14        deliveries record who logged them; that person can delete one.

The impact-days and nightly tests use the local test mongod (DB_NAME must
start with test_); the rest run offline.
"""
import ast
import asyncio
import importlib
import importlib.util
import logging
import os
import time
from datetime import date

import pytest
from fastapi import Depends, FastAPI, HTTPException
from fastapi.testclient import TestClient

_HERE = os.path.dirname(os.path.abspath(__file__))
_BACKEND = os.path.dirname(_HERE)


async def _ticks_while(coro, interval=0.01):
    """Run coro while a ticker counts; returns (result_or_exc, ticks). A
    handler that blocks the event loop leaves the ticker at ~0."""
    ticks = {"n": 0}
    stop = asyncio.Event()

    async def ticker():
        while not stop.is_set():
            ticks["n"] += 1
            await asyncio.sleep(interval)

    t = asyncio.create_task(ticker())
    await asyncio.sleep(0)
    try:
        res = await coro
    except Exception as e:  # noqa: BLE001
        res = e
    stop.set()
    await t
    return res, ticks["n"]


# ---------------------------------------------------------------- weather
OPEN_METEO = {"current": {"temperature_2m": 50, "wind_speed_10m": 3, "weather_code": 0},
              "daily": {"temperature_2m_max": [60], "temperature_2m_min": [40],
                        "precipitation_sum": [0]}}


@pytest.fixture
def weather(monkeypatch):
    from routers import iter5_router as r5
    r5._weather_cache.clear()
    yield r5
    r5._weather_cache.clear()


def _weather_app(r5):
    from auth import require_tenant
    app = FastAPI()
    app.include_router(r5.router, prefix="/api")
    app.dependency_overrides[require_tenant] = lambda: {
        "tenant_id": "t1", "user": {"id": "u1", "role": "super"}}
    return app


@pytest.mark.parametrize("q", ["lat=999&lng=-999", "lat=91&lng=0", "lat=0&lng=181",
                               "lat=-90.5&lng=10"])
def test_weather_impossible_location_is_422(weather, monkeypatch, q):
    called = []
    monkeypatch.setattr(weather, "_fetch_open_meteo", lambda *a: called.append(a) or OPEN_METEO)
    r = TestClient(_weather_app(weather)).get(f"/api/weather/now?{q}")
    assert r.status_code == 422, r.text
    assert not called


def test_weather_provider_failure_is_plain_502(weather, monkeypatch, caplog):
    def boom(lat, lng):
        raise RuntimeError("400 Client Error: Bad Request for url: "
                           "https://api.open-meteo.com/v1/forecast?latitude=1")
    monkeypatch.setattr(weather, "_fetch_open_meteo", boom)
    with caplog.at_level(logging.WARNING):
        r = TestClient(_weather_app(weather)).get("/api/weather/now?lat=40.7&lng=-74")
    assert r.status_code == 502
    assert r.json()["detail"] == "The weather service didn't answer. Try again in a few minutes."
    assert "open-meteo" not in r.text and "http" not in r.text
    assert "open-meteo" in caplog.text  # kept in the server log only


def test_weather_call_does_not_freeze_the_server(weather, monkeypatch):
    def slow(lat, lng):
        time.sleep(0.3)  # a slow provider
        return OPEN_METEO
    monkeypatch.setattr(weather, "_fetch_open_meteo", slow)
    ctx = {"tenant_id": "t1", "user": {"id": "u1"}}
    res, ticks = asyncio.run(_ticks_while(weather.weather_now(lat=40.7, lng=-74.0, ctx=ctx)))
    assert isinstance(res, dict), res
    assert res["weather_temp_high_f"] == 60
    assert ticks >= 10, f"event loop was blocked (ticks={ticks})"


def test_weather_is_cached_per_rounded_location(weather, monkeypatch):
    calls = []
    monkeypatch.setattr(weather, "_fetch_open_meteo",
                        lambda lat, lng: calls.append((lat, lng)) or OPEN_METEO)
    c = TestClient(_weather_app(weather))
    assert c.get("/api/weather/now?lat=40.7001&lng=-74.0001").status_code == 200
    assert c.get("/api/weather/now?lat=40.7002&lng=-74.0002").status_code == 200
    assert len(calls) == 1
    assert c.get("/api/weather/now?lat=41.5&lng=-74").status_code == 200
    assert len(calls) == 2
    # Expired entries are asked again.
    for k, (ts, data) in list(weather._weather_cache.items()):
        weather._weather_cache[k] = (ts - weather.WEATHER_CACHE_TTL_S - 1, data)
    assert c.get("/api/weather/now?lat=40.7&lng=-74").status_code == 200
    assert len(calls) == 3


def test_weather_failure_is_not_cached(weather, monkeypatch):
    state = {"fail": True}

    def flaky(lat, lng):
        if state["fail"]:
            raise RuntimeError("timeout")
        return OPEN_METEO
    monkeypatch.setattr(weather, "_fetch_open_meteo", flaky)
    c = TestClient(_weather_app(weather))
    assert c.get("/api/weather/now?lat=40&lng=-74").status_code == 502
    state["fail"] = False
    assert c.get("/api/weather/now?lat=40&lng=-74").status_code == 200


# ---------------------------------------------------------------- sign-in
def test_password_hashing_never_runs_on_the_event_loop():
    """Every bcrypt call in the auth routes goes through asyncio.to_thread."""
    src = open(os.path.join(_BACKEND, "routers", "auth_router.py"), encoding="utf-8").read()
    tree = ast.parse(src)
    blocking = {"hash_password", "verify_password", "dummy_password_check"}
    bad = [n.lineno for n in ast.walk(tree)
           if isinstance(n, ast.Call) and isinstance(n.func, ast.Name)
           and n.func.id in blocking]
    assert not bad, f"direct bcrypt calls on lines {bad}"
    threaded = [n for n in ast.walk(tree)
                if isinstance(n, ast.Call) and ast.unparse(n.func) == "asyncio.to_thread"
                and n.args and isinstance(n.args[0], ast.Name) and n.args[0].id in blocking]
    assert len(threaded) >= 6  # login x2, sign-up, invite, admin reset, reset


class _FakeColl:
    def __init__(self, docs):
        self.docs = docs

    async def find_one(self, q, proj=None):
        for d in self.docs:
            if all(d.get(k) == v for k, v in q.items()):
                return dict(d)
        return None


class _FakeDb:
    def __init__(self):
        self.users = _FakeColl([{"id": "u1", "email": "a@example.com",
                                 "tenant_id": "t1", "password_hash": "h"}])
        self.tenants = _FakeColl([])


@pytest.mark.parametrize("email", ["a@example.com", "nobody@example.com"])
def test_sign_in_password_check_does_not_freeze_the_server(monkeypatch, email):
    from starlette.requests import Request
    from models import UserLogin
    from routers import auth_router as ar

    async def _noop(*a, **k):
        return None
    for name in ("check_throttle", "reserve_attempt", "record_failure", "clear_failures"):
        monkeypatch.setattr(ar, name, _noop)
    monkeypatch.setattr(ar, "get_db", lambda: _FakeDb())

    def slow_check(*a, **k):
        time.sleep(0.3)  # bcrypt-sized work
        return False
    monkeypatch.setattr(ar, "verify_password", slow_check)
    monkeypatch.setattr(ar, "dummy_password_check", slow_check)
    req = Request({"type": "http", "method": "POST", "path": "/api/auth/login",
                   "headers": [], "client": ("10.0.0.1", 1234)})
    res, ticks = asyncio.run(_ticks_while(
        ar.login(UserLogin(email=email, password="wrong-password"), req)))
    assert isinstance(res, HTTPException) and res.status_code == 401
    assert ticks >= 10, f"event loop was blocked (ticks={ticks})"


# ---------------------------------------------------------------- access log
def _access_record(status):
    rec = logging.LogRecord("uvicorn.access", logging.INFO, __file__, 1,
                            '%s - "%s %s HTTP/%s" %d',
                            ("1.2.3.4:5", "GET", "/api/x?token=abc", "1.1", status), None)
    return rec


def test_access_log_keeps_only_failed_requests():
    import serve
    f = serve._OnlyFailedRequests()
    assert not f.filter(_access_record(200))
    assert not f.filter(_access_record(304))
    assert f.filter(_access_record(404))
    assert f.filter(_access_record(502))
    # Anything that is not an access line is kept.
    other = logging.LogRecord("uvicorn.access", logging.INFO, __file__, 1, "hello", None, None)
    assert f.filter(other)


def test_access_log_switch(monkeypatch):
    import serve
    monkeypatch.delenv("ACCESS_LOG_ALL", raising=False)
    assert serve._access_log_all() is False
    monkeypatch.setenv("ACCESS_LOG_ALL", "1")
    assert serve._access_log_all() is True


# ---------------------------------------------------------------- search limit
def test_search_everything_per_person_limit(monkeypatch):
    from routers import search_router as sr
    from services import feature_flags
    from auth import require_tenant
    sr._search_calls.clear()
    monkeypatch.setenv("SEARCH_EVERYTHING_PER_MINUTE", "3")
    monkeypatch.setattr(feature_flags, "search_everything_enabled", lambda: True)
    calls = []

    async def fake_search(db, ctx, q, **kw):
        calls.append(ctx["user"]["id"])
        return {"results": []}
    monkeypatch.setattr(sr, "search_everything", fake_search)
    monkeypatch.setattr(sr, "get_db", lambda: None)
    who = {"id": "u1"}
    app = FastAPI()
    app.include_router(sr.router, prefix="/api")
    app.dependency_overrides[require_tenant] = lambda: {"tenant_id": "t1", "user": dict(who)}
    c = TestClient(app)
    for _ in range(3):
        assert c.get("/api/search/everything?q=rebar").status_code == 200
    r = c.get("/api/search/everything?q=rebar")
    assert r.status_code == 429
    assert r.json()["detail"] == "Too many searches in a short time. Wait a moment and try again."
    assert int(r.headers["Retry-After"]) >= 1
    assert calls == ["u1"] * 3  # the refused search made no paid calls
    who["id"] = "u2"  # someone else is not held up
    assert c.get("/api/search/everything?q=rebar").status_code == 200
    sr._search_calls.clear()


def test_search_window_slides():
    from routers import search_router as sr
    sr._search_calls.clear()
    for i in range(30):
        sr._check_search_rate("u9", now=1000.0 + i)
    with pytest.raises(HTTPException) as e:
        sr._check_search_rate("u9", now=1030.0)
    assert e.value.status_code == 429
    sr._check_search_rate("u9", now=1060.5)  # the first one left the window
    sr._search_calls.clear()


# ---------------------------------------------------------------- mongo helpers
DB = os.environ.get("DB_NAME", "test_regression_1208_speed")


def _run(coro_fn):
    if not DB.startswith("test_"):
        pytest.skip("needs a throwaway test database")
    motor = pytest.importorskip("motor.motor_asyncio")

    async def go():
        client = motor.AsyncIOMotorClient(
            os.environ.get("MONGO_URL", "mongodb://127.0.0.1:27017"),
            serverSelectionTimeoutMS=3000)
        try:
            await client.server_info()
        except Exception:  # noqa: BLE001
            client.close()
            pytest.skip("no local test mongod")
        await client.drop_database(DB)
        try:
            return await coro_fn(client[DB])
        finally:
            await client.drop_database(DB)
            client.close()
    return asyncio.run(go())


# ---------------------------------------------------------------- nightly record
def test_search_nightly_claim_never_inserts_twice():
    from services.search import reconcile

    async def body(db):
        inserts = {"n": 0}
        real = db[reconcile.SEARCH_STATE]

        class Spy:
            def __getattr__(self, name):
                return getattr(real, name)

            async def insert_one(self, *a, **k):
                inserts["n"] += 1
                return await real.insert_one(*a, **k)

            async def find_one_and_update(self, flt, upd, **k):
                assert not k.get("upsert"), "upsert on the nightly record"
                return await real.find_one_and_update(flt, upd, **k)

        class DbSpy:
            def __getitem__(self, name):
                return Spy() if name == reconcile.SEARCH_STATE else db[name]

        spy = DbSpy()
        assert await reconcile._claim_nightly(spy, "2026-12-09") == {}
        assert inserts["n"] == 1
        for _ in range(5):  # later ticks the same night: no insert, no claim
            assert await reconcile._claim_nightly(spy, "2026-12-09") is None
        assert inserts["n"] == 1
        prev = await reconcile._claim_nightly(spy, "2026-12-10")  # next night
        assert prev is not None and prev["last_day"] == "2026-12-09"
        assert inserts["n"] == 1
        assert await reconcile._claim_nightly(spy, "2026-12-10") is None
        assert await real.count_documents({}) == 1
    _run(body)


def test_search_nightly_claim_once_across_replicas():
    from services.search import reconcile

    async def body(db):
        await db[reconcile.SEARCH_STATE].insert_one({"_id": reconcile.NIGHTLY_ID,
                                                     "last_day": "2026-12-08"})
        res = await asyncio.gather(*[reconcile._claim_nightly(db, "2026-12-09")
                                     for _ in range(5)])
        assert sum(1 for r in res if r is not None) == 1
    _run(body)


def test_search_backfill_claim_does_not_insert_when_done():
    from services.search import reconcile

    async def body(db):
        coll = db[reconcile.SEARCH_STATE]
        assert await reconcile._claim_one_time_backfill(db) is True
        await coll.update_one({"_id": reconcile.BACKFILL_ID}, {"$set": {"done_at": reconcile._now()}})
        real_insert = coll.insert_one
        n = {"n": 0}

        class Spy:
            def __getattr__(self, name):
                return getattr(coll, name)

            async def insert_one(self, *a, **k):
                n["n"] += 1
                return await real_insert(*a, **k)

        class DbSpy:
            def __getitem__(self, name):
                return Spy() if name == reconcile.SEARCH_STATE else db[name]
        assert await reconcile._claim_one_time_backfill(DbSpy()) is False
        assert n["n"] == 0
    _run(body)


# ---------------------------------------------------------------- impact days
T = "tenant-speed"
P = "proj-speed"


def _task(i, preds=(), **kw):
    code = f"A{i:03d}"
    return {"id": f"t{i}", "tenant_id": T, "project_id": P, "activity_code": code,
            "description": code, "status": kw.pop("status", "not_started"),
            "duration_days": kw.pop("duration_days", 3),
            "planned_start": kw.pop("planned_start", "2027-01-04"),
            "planned_finish": kw.pop("planned_finish", "2027-01-06"),
            "pct_complete": kw.pop("pct_complete", 0),
            "predecessors": [{"code": f"A{p:03d}", "type": "FS", "lag_days": 0} for p in preds],
            **kw}


def _impacts(*pairs):
    return [{"task_id": f"t{i}", "projected_impact_days": d} for i, d in pairs]


async def _seed_schedule(db):
    from datetime import timedelta
    start = date(2027, 1, 4)
    tasks = []
    for i in range(40):
        s = start + timedelta(days=7 * (i // 4))
        f = s + timedelta(days=2)
        preds = [i - 4] if i >= 4 else []
        if i % 5 == 0 and i >= 8:
            preds.append(i - 7)
        tasks.append(_task(i, preds, planned_start=s.isoformat(), planned_finish=f.isoformat(),
                           pct_complete=30 if i == 2 else 0,
                           status="in_progress" if i == 2 else "not_started"))
    # Unplanned field work and a deleted task are not walked.
    tasks.append(_task(90, created_in_field=True))
    tasks.append(_task(91, status="deleted"))
    await db.tasks.insert_many(tasks)
    base = {"tenant_id": T, "project_id": P}
    await db.delays.insert_many([
        {**base, "id": "d1", "status": "open", "linked_task_ids": ["t1", "t5"],
         "per_task_impacts": _impacts((1, 2), (5, 1.5))},
        {**base, "id": "d2", "status": "in_progress", "linked_task_ids": ["t1"],
         "per_task_impacts": _impacts((1, 1), (9, 4))},  # t9 not linked: ignored
        {**base, "id": "d3", "status": "resolved", "linked_task_ids": ["t1"],
         "per_task_impacts": _impacts((1, 7))},  # resolved, not exact: ignored
        {**base, "id": "d4", "status": "resolved", "push_model": "exact",
         "linked_task_ids": ["t12", "t13"], "actual_impact_days": 3,
         "impact_start_date": "2027-02-01"},
        {**base, "id": "d5", "status": "resolved", "push_model": "exact",
         "linked_task_ids": ["t20"], "per_task_impacts": _impacts((20, 2.5)),
         "logged_date": "2027-02-10"},
        {**base, "id": "d6", "status": "resolved", "push_model": "exact",
         "linked_task_ids": ["t21"], "per_task_impacts": _impacts((21, 1)), "date": "bad"},
        {**base, "id": "d7", "status": "open", "linked_task_ids": "t30",  # scalar link
         "per_task_impacts": _impacts((30, 2), (30, 1))},
        {**base, "id": "d8", "status": "open", "linked_task_ids": ["t31"],
         "per_task_impacts": [{"task_id": "t31", "projected_impact_days": "x"},
                              {"task_id": "t31", "projected_impact_days": None},
                              {"task_id": "t31", "projected_impact_days": "2"}]},
        {**base, "id": "dX", "tenant_id": "other-tenant", "status": "open",
         "linked_task_ids": ["t1"], "per_task_impacts": _impacts((1, 50))},
    ])
    await db.rfis.insert_many([
        {**base, "id": "r1", "status": "sent", "linked_task_ids": ["t5", "t6"],
         "per_task_impacts": _impacts((5, 2), (6, 3))},
        {**base, "id": "r2", "status": "answered", "linked_task_ids": ["t6"],
         "per_task_impacts": _impacts((6, 9))},  # answered: ignored
        {**base, "id": "r3", "status": "draft", "linked_task_ids": [],
         "schedule_activity_id": "t7", "per_task_impacts": _impacts((7, 5))},  # not linked
    ])
    await db.submittals.insert_many([
        {**base, "id": "s1", "status": "in_review", "sla_status": "breached",
         "schedule_activity_id": "t8", "per_task_impacts": _impacts((8, 4))},
        {**base, "id": "s2", "status": "in_review", "sla_status": "ok",
         "schedule_activity_id": "t8", "per_task_impacts": _impacts((8, 9))},
        {**base, "id": "s3", "status": "approved", "sla_status": "breached",
         "schedule_activity_id": "t10", "per_task_impacts": _impacts((10, 9))},
    ])
    return [t["id"] for t in tasks]


def test_batch_impact_loaders_match_per_task_helpers():
    from services import task_status as ts

    async def body(db):
        ids = await _seed_schedule(db)
        open_sums = await ts._open_blocker_impacts_for_tasks(db, T, ids)
        exact = await ts._exact_resolved_delay_impacts_for_tasks(db, T, ids)
        for tid in ids:
            assert open_sums[tid] == await ts._open_blocker_impact_for_task(db, T, tid), tid
            assert sorted(exact[tid], key=repr) == sorted(
                await ts._exact_resolved_delay_impacts(db, T, tid), key=repr), tid
        # The fixture really exercises every source.
        assert open_sums["t1"] == 3 and open_sums["t5"] == 3.5 and open_sums["t6"] == 3
        assert open_sums["t8"] == 4 and open_sums["t30"] == 3 and open_sums["t31"] == 2
        assert open_sums["t7"] == 0 and open_sums["t10"] == 0
        assert exact["t12"] == [(3.0, date(2027, 2, 1))]
        assert exact["t20"] == [(2.5, date(2027, 2, 10))]
        assert exact["t21"] == [(1.0, None)]
    _run(body)


def test_projected_dates_identical_to_per_task_form(monkeypatch):
    """The whole walk gives the same dates as the old per-task loading, for
    the plain recompute, the what-if preview and the preview's baseline."""
    from services import task_status as ts

    async def per_task_open(db, tenant_id, task_ids):
        return {t: await ts._open_blocker_impact_for_task(db, tenant_id, t) for t in task_ids}

    async def per_task_exact(db, tenant_id, task_ids):
        return {t: await ts._exact_resolved_delay_impacts(db, tenant_id, t) for t in task_ids}

    async def body(db):
        await _seed_schedule(db)
        dd = date(2027, 1, 18)
        extra = {"t3": 2, "t14": 5}

        async def walk(**kw):
            return await ts.compute_projected_finish_dates(db, T, P, data_date=dd,
                                                           dry_run=True, **kw)
        new_plain = (await walk())["computed"]
        new_both = await walk(extra_impacts=extra, with_baseline=True)
        with monkeypatch.context() as m:
            m.setattr(ts, "_open_blocker_impacts_for_tasks", per_task_open)
            m.setattr(ts, "_exact_resolved_delay_impacts_for_tasks", per_task_exact)
            old_plain = (await walk())["computed"]
            old_extra = (await walk(extra_impacts=extra))["computed"]
        assert new_plain == old_plain
        assert new_both["computed"] == old_extra
        assert new_both["baseline"] == old_plain
        # The delays really move things.
        assert any(v[2] for v in new_plain.values())
        assert new_both["computed"] != new_both["baseline"]
    _run(body)


def test_projected_dates_load_a_fixed_number_of_queries():
    """Database reads no longer grow with the number of tasks."""
    from services import task_status as ts

    async def body(db):
        await _seed_schedule(db)
        counts = {"n": 0}

        class CountingColl:
            def __init__(self, c):
                self._c = c

            def find(self, *a, **k):
                counts["n"] += 1
                return self._c.find(*a, **k)

            def __getattr__(self, name):
                return getattr(self._c, name)

        class CountingDb:
            def __getattr__(self, name):
                return CountingColl(getattr(db, name))

            def __getitem__(self, name):
                return CountingColl(db[name])

        await ts.compute_projected_finish_dates(CountingDb(), T, P, data_date=date(2027, 1, 18),
                                                dry_run=True, with_baseline=True)
        assert counts["n"] <= 10, counts  # was 4 per task (168 for this project)
    _run(body)


# ---------------------------------------------------------------- deliveries
_spec = importlib.util.spec_from_file_location(
    "_locked_everywhere_for_speed", os.path.join(_HERE, "test_dr_locked_report_everywhere.py"))
L = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(L)

db = L.O.db
base_world = L.base_world
world = L.world
client = L.client


def test_delivery_records_who_logged_it_and_they_can_delete_it(client, db):
    body = {"project_id": L.P1, "vendor": "Acme", "delivery_date": "2026-11-03",
            "description": "rebar", "linked_task_ids": ["t1"]}
    r = client.post("/api/deliveries", json=body, headers=L._h("super1"))
    assert r.status_code == 200, r.text
    dv = r.json()
    assert dv["created_by"] == "super1"
    stored = next(x for x in db.deliveries.docs if x["id"] == dv["id"])
    assert stored["created_by"] == "super1"
    # A delivery not filed on a report: someone else who is not a manager
    # still may not remove it; the person who logged it may.
    r = client.delete(f"/api/crud/deliveries/{dv['id']}", headers=L._h("super2"))
    assert r.status_code == 403, r.text
    r = client.delete(f"/api/crud/deliveries/{dv['id']}", headers=L._h("super1"))
    assert r.status_code == 200, r.text


def test_delivery_created_by_cannot_be_forged(client, db):
    body = {"project_id": L.P1, "vendor": "Acme", "delivery_date": "2026-11-03",
            "description": "rebar", "linked_task_ids": ["t1"], "created_by": "super2"}
    r = client.post("/api/deliveries", json=body, headers=L._h("super1"))
    # Extra fields are refused by the strict model, or ignored; never stored.
    if r.status_code == 200:
        assert r.json()["created_by"] == "super1"
    else:
        assert r.status_code == 422
