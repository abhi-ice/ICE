"""Audit chain check fixes from the 11/30/2026 staging regression.

  * A clean chain verifies OK, including entries whose before/after hold
    date/time values. Those used to read back from the database with less
    precision than the hash was made from, so the Audit log page reported
    "chain broken" for every company (a false tamper alarm).
  * Real tampering is still caught: a changed entry, a removed entry, and
    a second follower on one link among entries written since saves are
    recorded one at a time.
  * History the check cannot repair is reported honestly, not as broken:
    forks written by the old code at the same moment, a log whose oldest
    entry points back to an entry that is not there, and older entries
    whose date/time values lost precision.
  * The Compliance check (/audit-log/verify-chain) reads the real audit_log
    collection (it read "audit_logs" and always said OK after 0 rows).
  * The Audit log list adds the actor's name (company users only).

Runs against the local test MongoDB (MONGO_URL, DB_NAME starting with
"test_"); skipped without one. Each test uses its own tenant id.
"""
import asyncio
import hashlib
import importlib.util
import os
import sys
import uuid
from datetime import datetime, timezone

import pytest

_BACKEND = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
if _BACKEND not in sys.path:
    sys.path.insert(0, _BACKEND)

MONGO_URL = os.environ.get("MONGO_URL")
DB_NAME = os.environ.get("DB_NAME", "")
pytestmark = pytest.mark.skipif(
    not MONGO_URL or not DB_NAME.startswith("test_"),
    reason="needs a local test MongoDB (DB_NAME must start with test_)")

_AUDIT = None


def _audit():
    """The real audit.py under a private name (another test module puts a
    stub 'audit' in sys.modules)."""
    global _AUDIT
    if _AUDIT is None:
        spec = importlib.util.spec_from_file_location(
            "_audit_verify_under_test", os.path.join(_BACKEND, "audit.py"))
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        _AUDIT = mod
    return _AUDIT


def _run(make_coro, monkeypatch, *modules):
    """Run one test body on a fresh event loop with its own database client
    (a client belongs to the loop it was first used on)."""
    from motor.motor_asyncio import AsyncIOMotorClient

    async def go():
        client = AsyncIOMotorClient(MONGO_URL)
        db = client[DB_NAME]
        for m in (_audit(),) + modules:
            monkeypatch.setattr(m, "get_db", lambda: db)
        try:
            return await make_coro(db)
        finally:
            client.close()
    return asyncio.run(go())


def _tid():
    return f"t-verify-{uuid.uuid4().hex[:10]}"


async def _write(tid, i, after=None):
    return await _audit().write_audit(
        tenant_id=tid, table_name="tasks", op="UPDATE", record_id=f"r{i}",
        before={"n": i}, after=after if after is not None else {"n": i + 1},
        actor_id="u1", request_id=None)


def _hash(prev, after, before, op, table, created_at):
    a = _audit()
    body = prev + a._stable_dumps(after or {}) + a._stable_dumps(before or {}) + op + table + created_at
    return hashlib.sha256(body.encode()).hexdigest()


def _legacy_row(tid, i, prev, created_at, after=None, stored_after=None):
    """A row as the old code wrote it: no sequence number, no head document."""
    after = after if after is not None else {"i": i}
    return {"id": f"old-{i}-{uuid.uuid4().hex[:6]}", "tenant_id": tid, "table_name": "tasks",
            "op": "INSERT", "record_id": f"r{i}", "before_data": None,
            "after_data": stored_after if stored_after is not None else after,
            "prev_hash": prev, "hash": _hash(prev, after, None, "INSERT", "tasks", created_at),
            "created_at": created_at}


# ------------------------------------------------------------------ clean
def test_clean_chain_with_dates_verifies_ok(monkeypatch):
    tid = _tid()

    async def body(db):
        await _write(tid, 0)
        # The value that made staging say "broken": a time-zone-aware
        # date/time with microseconds.
        await _write(tid, 1, after={"progress_lock_at": datetime.now(timezone.utc), "n": 2})
        for i in range(2, 6):
            await _write(tid, i)
        return await _audit().verify_chain(tid)

    res = _run(body, monkeypatch)
    assert res["valid"] is True, res
    assert res["status"] == "ok"
    assert res["entries_checked"] == 6
    assert res["notes"] == []
    assert res["first_entry_at"] and res["last_entry_at"]


def test_empty_log_says_so(monkeypatch):
    res = _run(lambda db: _audit().verify_chain(_tid()), monkeypatch)
    assert res["valid"] is True and res["status"] == "empty" and res["entries_checked"] == 0


# ------------------------------------------------------------- tampering
def test_changed_entry_is_caught(monkeypatch):
    tid = _tid()

    async def body(db):
        rows = [await _write(tid, i) for i in range(5)]
        await db.audit_log.update_one({"id": rows[2]["id"]}, {"$set": {"after_data": {"n": 999}}})
        return rows, await _audit().verify_chain(tid)

    rows, res = _run(body, monkeypatch)
    assert res["valid"] is False and res["status"] == "broken"
    assert res["broken_at"] == rows[2]["id"]
    assert res["broken_reason"] == "content_changed"
    assert res["entries_checked"] == 2
    assert res["broken_at_created_at"] == rows[2]["created_at"]
    assert "changed after it was written" in res["notes"][0]


def test_changed_entry_with_new_hash_is_caught_by_the_next_link(monkeypatch):
    tid = _tid()

    async def body(db):
        rows = [await _write(tid, i) for i in range(5)]
        r = rows[2]
        forged = _hash(r["prev_hash"], {"n": 999}, r["before_data"], r["op"], r["table_name"], r["created_at"])
        await db.audit_log.update_one({"id": r["id"]}, {"$set": {"after_data": {"n": 999}, "hash": forged}})
        return rows, await _audit().verify_chain(tid)

    rows, res = _run(body, monkeypatch)
    assert res["valid"] is False
    assert res["broken_at"] == rows[3]["id"] and res["broken_reason"] == "missing_link"


def test_removed_entry_is_caught(monkeypatch):
    tid = _tid()

    async def body(db):
        rows = [await _write(tid, i) for i in range(5)]
        await db.audit_log.delete_one({"id": rows[1]["id"]})
        return rows, await _audit().verify_chain(tid)

    rows, res = _run(body, monkeypatch)
    assert res["valid"] is False
    assert res["broken_at"] == rows[2]["id"] and res["broken_reason"] == "missing_link"


def test_fork_among_new_entries_is_caught(monkeypatch):
    # Since appends are serialized, a second entry on the same link can only
    # be an inserted row.
    tid = _tid()

    async def body(db):
        rows = [await _write(tid, i) for i in range(3)]
        r = rows[1]
        created = r["created_at"][:-9] + "999999+00:00"   # same second, sorts after rows[1]
        fake = {**r, "id": "inserted", "after_data": {"n": -1}, "created_at": created, "seq": 99,
                "hash": _hash(r["prev_hash"], {"n": -1}, r["before_data"], r["op"], r["table_name"], created)}
        fake.pop("_id", None)
        await db.audit_log.insert_one(fake)
        return await _audit().verify_chain(tid)

    res = _run(body, monkeypatch)
    assert res["valid"] is False
    assert res["broken_reason"] in ("fork_after_fix", "missing_link")


# ------------------------------------------------- honest history notes
def test_old_forks_are_reported_not_called_tampering(monkeypatch):
    tid = _tid()

    async def body(db):
        a = _legacy_row(tid, 0, "", "2026-10-01T10:00:00.000000+00:00")
        b = _legacy_row(tid, 1, a["hash"], "2026-10-01T10:00:01.000000+00:00")
        c = _legacy_row(tid, 2, a["hash"], "2026-10-01T10:00:01.500000+00:00")   # fork: same link as b
        d = _legacy_row(tid, 3, c["hash"], "2026-10-01T10:00:02.000000+00:00")
        await db.audit_log.insert_many([dict(x) for x in (a, b, c, d)])
        for i in range(3):   # new entries continue after the latest old one
            await _write(tid, i)
        return c, await _audit().verify_chain(tid)

    c, res = _run(body, monkeypatch)
    assert res["valid"] is True, res
    assert res["status"] == "ok_with_notes"
    assert res["legacy_forks"] == 1 and res["legacy_fork_ids"] == [c["id"]]
    assert res["entries_checked"] == 7
    assert any("same moment" in n for n in res["notes"])


def test_old_fork_after_new_entries_is_broken(monkeypatch):
    # A row without a sequence number dated after the new code was running
    # cannot be an old fork.
    tid = _tid()

    async def body(db):
        rows = [await _write(tid, i) for i in range(3)]
        late = _legacy_row(tid, 9, rows[0]["hash"], "2099-01-01T00:00:00.000000+00:00")
        await db.audit_log.insert_one(late)
        return await _audit().verify_chain(tid)

    res = _run(body, monkeypatch)
    assert res["valid"] is False and res["broken_reason"] == "fork_after_fix"


def test_log_that_starts_after_a_missing_entry(monkeypatch):
    # The company's oldest entry points back to an entry that is not in the
    # log (for example the older part was not copied over). Checked from
    # there on, and said plainly.
    tid = _tid()

    async def body(db):
        first = _legacy_row(tid, 0, "f" * 64, "2026-10-01T10:00:00.000000+00:00")
        await db.audit_log.insert_one(dict(first))
        for i in range(3):
            await _write(tid, i)
        return await _audit().verify_chain(tid)

    res = _run(body, monkeypatch)
    assert res["valid"] is True
    assert res["status"] == "ok_with_notes"
    assert res["starts_after_missing_entry"] is True
    assert res["entries_checked"] == 4
    assert any("not in the log" in n for n in res["notes"])


def test_old_rows_with_lost_time_precision(monkeypatch):
    tid = _tid()
    precise = datetime(2026, 10, 1, 12, 0, 0, 123456, tzinfo=timezone.utc)
    whole_ms = datetime(2026, 10, 1, 12, 0, 0, 123000, tzinfo=timezone.utc)

    async def body(db):
        # Old code stored the date/time itself; the database keeps only
        # milliseconds and drops the time zone.
        a = _legacy_row(tid, 0, "", "2026-10-01T12:00:00.000000+00:00",
                        after={"at": precise}, stored_after={"at": precise})
        b = _legacy_row(tid, 1, a["hash"], "2026-10-01T12:00:01.000000+00:00",
                        after={"at": whole_ms}, stored_after={"at": whole_ms})
        await db.audit_log.insert_many([dict(a), dict(b)])
        await _write(tid, 0)
        return await _audit().verify_chain(tid)

    res = _run(body, monkeypatch)
    assert res["valid"] is True, res
    # The microsecond one cannot be re-checked; the whole-millisecond one can.
    assert res["unverifiable_entries"] == 1
    assert res["entries_checked"] == 3
    assert res["status"] == "ok_with_notes"


def test_new_row_edited_to_hold_a_date_is_still_caught(monkeypatch):
    # The "could not re-check" allowance is only for rows recorded before
    # before/after were stored as text. Editing a newer row and slipping a
    # date/time value into it must not hide the edit.
    tid = _tid()

    async def body(db):
        old = _legacy_row(tid, 0, "", "2026-10-01T12:00:00.000000+00:00",
                          after={"at": datetime(2026, 10, 1, 12, 0, 0, 123456, tzinfo=timezone.utc)},
                          stored_after={"at": datetime(2026, 10, 1, 12, 0, 0, 123456, tzinfo=timezone.utc)})
        await db.audit_log.insert_one(dict(old))
        rows = [await _write(tid, i) for i in range(3)]
        await db.audit_log.update_one(
            {"id": rows[1]["id"]},
            {"$set": {"after_data": {"n": 999, "at": datetime(2026, 11, 30, 12, 0, 0)}}})
        return rows, await _audit().verify_chain(tid)

    rows, res = _run(body, monkeypatch)
    assert res["valid"] is False, res
    assert res["broken_at"] == rows[1]["id"] and res["broken_reason"] == "content_changed"
    # The older row still gets its allowance.
    assert res["unverifiable_entries"] == 1


def test_new_rows_store_dates_as_text(monkeypatch):
    tid = _tid()

    async def body(db):
        await _write(tid, 0, after={"at": datetime(2026, 11, 30, 8, 5, 1, 654321, tzinfo=timezone.utc)})
        return await db.audit_log.find_one({"tenant_id": tid}, {"_id": 0})

    row = _run(body, monkeypatch)
    assert row["after_data"]["at"] == "2026-11-30 08:05:01.654321+00:00"
    assert row["seq"] == 1


# ---------------------------------------------- Compliance check endpoint
ADMIN = {"tenant_id": None, "user": {"id": "u-admin", "role": "admin"}}


def test_compliance_check_reads_the_real_audit_log(monkeypatch):
    iter7 = pytest.importorskip("routers.iter7_router")
    monkeypatch.setitem(sys.modules, "audit", _audit())
    tid = _tid()
    ctx = {**ADMIN, "tenant_id": tid}

    async def body(db):
        for i in range(4):
            await _write(tid, i)
        ok = await iter7.verify_audit_chain(ctx=ctx, limit=5000)
        rows = await db.audit_log.find({"tenant_id": tid}, {"_id": 0}).sort("created_at", 1).to_list(10)
        await db.audit_log.update_one({"id": rows[1]["id"]}, {"$set": {"op": "DELETE"}})
        bad = await iter7.verify_audit_chain(ctx=ctx, limit=5000)
        return rows, ok, bad

    rows, ok, bad = _run(body, monkeypatch, iter7)
    assert ok["ok"] is True and ok["rows_examined"] == 4 and ok["divergences"] == []
    assert ok["status"] == "ok"
    assert bad["ok"] is False
    assert bad["divergences"][0]["id"] == rows[1]["id"]
    assert bad["first_failure_index"] == 1


def test_compliance_check_refuses_non_admins(monkeypatch):
    iter7 = pytest.importorskip("routers.iter7_router")
    from fastapi import HTTPException
    for role in ("pm", "super", "viewer"):
        with pytest.raises(HTTPException) as e:
            asyncio.run(iter7.verify_audit_chain(
                ctx={"tenant_id": "x", "user": {"id": "u", "role": role}}, limit=10))
        assert e.value.status_code == 403


# ------------------------------------------------- Audit log actor names
def test_audit_list_adds_actor_names_for_company_users_only(monkeypatch):
    system_router = pytest.importorskip("routers.system_router")
    tid = _tid()
    other = _tid()
    ctx = {"tenant_id": tid, "user": {"id": "u-admin", "role": "admin"}, "request_id": "r"}

    async def body(db):
        await db.users.insert_many([
            {"id": f"{tid}-pat", "tenant_id": tid, "full_name": "Pat Super", "email": "pat@example.com"},
            {"id": f"{tid}-nofull", "tenant_id": tid, "email": "nofull@example.com"},
            {"id": f"{other}-sam", "tenant_id": other, "full_name": "Sam Elsewhere"},
        ])
        for actor in (f"{tid}-pat", f"{tid}-nofull", f"{other}-sam", "system", None):
            await _audit().write_audit(tenant_id=tid, table_name="tasks", op="UPDATE", record_id="r",
                                       before=None, after={"a": 1}, actor_id=actor, request_id=None)
        return await system_router.list_audit(limit=50, op=None, table_name=None, ctx=ctx)

    docs = _run(body, monkeypatch, system_router)
    by_actor = {d.get("actor_id"): d.get("actor_name") for d in docs}
    assert by_actor[f"{tid}-pat"] == "Pat Super"
    assert by_actor[f"{tid}-nofull"] == "nofull@example.com"
    assert by_actor[f"{other}-sam"] is None        # not this company's user
    assert by_actor["system"] is None
    assert by_actor[None] is None
