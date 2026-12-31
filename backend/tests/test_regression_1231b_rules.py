"""Server fixes from the 12/31/2026 regression run, round 2 (lane A1).

  1. The 20,000-character limit missed some typed text: an RFI subject, a
     delivery description and vendor, a field issue title and a change order
     title took 25,000 characters. Titles, subjects, names, vendors and
     parties are now at most 1,000 characters (models.ShortText) and other
     typed text 20,000 (models.LongText) on the create / update forms; the
     generic edit knows the same limits. Stored records still load.
  2. The generic edit let a superintendent move a delay filed on one
     project's daily report onto another project while it stayed on that
     report. Moving a record to another project is now for an admin or a
     project manager, and a record still filed on a report can't leave that
     report's project unless the same save takes it off or re-files it.
  3. A deleted crew's code could not be used again (409).

The database checks use the local test MongoDB (DB_NAME must be a throwaway
test database; every test uses its own company id and removes only its own
documents). The model checks need no database.
"""
import asyncio
import os
import uuid

import pytest
from fastapi import BackgroundTasks, HTTPException
from pydantic import ValidationError

import models as m
from routers import iter5_router as i5
from services.generic_edit_rules import InvalidNumberError, check_number_fields
from services.validation_messages import validation_detail

_HAS_DB = bool(os.environ.get("MONGO_URL")) and (os.environ.get("DB_NAME") or "").startswith(
    ("test_", "ice_test", "unit_"))
needs_db = pytest.mark.skipif(
    not _HAS_DB, reason="needs the local test MongoDB (MONGO_URL + a test_ DB_NAME)")

# Imported at collection time so the real modules are used even when other
# test files later put stand-ins for "database" in place.
from routers import daily_reports_router as drr  # noqa: E402
from routers.iter8_router import crud_patch  # noqa: E402
from routers.resources_router import (  # noqa: E402
    create_crew, ensure_crew_code_index, CREW_CODE_INDEX_NAME, CREW_CODE_TAKEN,
)
from services.copilot_tools import _tool_update_entity  # noqa: E402
import services.generic_edit_rules as ger  # noqa: E402

TOO_LONG = "x" * 25_000


def _detail(exc: ValidationError) -> str:
    return validation_detail(exc.errors())


# =====================================================================
# 1. Text limits on every typed field
# =====================================================================
@pytest.mark.parametrize("model,field,extra,limit", [
    (m.RfiCreate, "subject", {"project_id": "p", "question": "q"}, m.SHORT_TEXT_MAX),
    (m.RfiUpdate, "subject", {}, m.SHORT_TEXT_MAX),
    (m.RfiCreate, "to_party", {"project_id": "p", "subject": "s", "question": "q"}, m.SHORT_TEXT_MAX),
    (i5.DeliveryCreate, "vendor", {"project_id": "p", "delivery_date": "2026-12-01",
                                   "description": "d"}, m.SHORT_TEXT_MAX),
    (i5.DeliveryCreate, "description", {"project_id": "p", "delivery_date": "2026-12-01",
                                        "vendor": "v"}, m.LONG_TEXT_MAX),
    (i5.DeliveryUpdate, "vendor", {}, m.SHORT_TEXT_MAX),
    (i5.DeliveryUpdate, "description", {}, m.LONG_TEXT_MAX),
    (m.WorkItemCreate, "title", {"project_id": "p", "description": "d"}, m.SHORT_TEXT_MAX),
    (i5.WorkItemUpdate, "closure_summary", {}, m.LONG_TEXT_MAX),
    (m.ChangeOrderCreate, "title", {"project_id": "p", "description": "d"}, m.SHORT_TEXT_MAX),
    (m.CrewCreate, "name", {"crew_code": "C", "trade": "t"}, m.SHORT_TEXT_MAX),
    (m.CoordinationEventUpdate, "other_party_name", {}, m.SHORT_TEXT_MAX),
])
def test_typed_text_has_a_limit_with_a_plain_message(model, field, extra, limit):
    model(**extra, **{field: "x" * limit})  # exactly at the limit is fine
    with pytest.raises(ValidationError) as e:
        model(**extra, **{field: TOO_LONG + "x" * limit})
    msg = _detail(e.value)
    assert "too long" in msg and f"{limit:,} characters" in msg, msg


def test_subject_message_reads_well():
    with pytest.raises(ValidationError) as e:
        m.RfiUpdate(subject=TOO_LONG)
    assert _detail(e.value) == "The subject is too long (at most 1,000 characters)."


def test_stored_records_with_long_titles_still_load():
    now = "2026-12-01T00:00:00+00:00"
    m.WorkItem(id="w", tenant_id="t", project_id="p", title=TOO_LONG, description=TOO_LONG,
               status="open", opened_at=now, created_at=now, updated_at=now)
    assert not m.Rfi.model_fields["subject"].metadata
    assert not m.ChangeOrder.model_fields["title"].metadata


@pytest.mark.parametrize("entity,field,limit", [
    ("rfis", "subject", m.SHORT_TEXT_MAX),
    ("deliveries", "vendor", m.SHORT_TEXT_MAX),
    ("deliveries", "description", m.LONG_TEXT_MAX),
    ("work-items", "title", m.SHORT_TEXT_MAX),
    ("change-orders", "title", m.SHORT_TEXT_MAX),
    ("crews", "name", m.SHORT_TEXT_MAX),
])
def test_generic_edit_knows_the_same_limits(entity, field, limit):
    assert ger._text_limit_for(entity, field) == limit
    assert check_number_fields(entity, {field: "x" * limit})
    with pytest.raises(InvalidNumberError) as e:
        check_number_fields(entity, {field: "x" * (limit + 1)})
    assert e.value.status_code == 422 and f"{limit:,} characters" in e.value.detail
    # A value saved before the limit, sent back unchanged, is not refused.
    assert check_number_fields(entity, {field: TOO_LONG}, {field: TOO_LONG})


# =====================================================================
# Database harness (same pattern as test_regression_1230_server)
# =====================================================================
COLLS = ["projects", "daily_reports", "delays", "rfis", "deliveries", "crews",
         "audit_log", "project_access_watch", "crew_capacity", "gating_entities"]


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
            for c in COLLS:
                await db[c].delete_many({"tenant_id": {"$in": [tenant, tenant + "-other"]}})
            await db["audit_chain_heads"].delete_many({"_id": tenant})
            database._client.close()
            database._client, database._db = None, None
    return asyncio.run(wrapper())


def _ctx(tenant, role="admin", uid="u-admin"):
    return {"tenant_id": tenant, "user": {"id": uid, "role": role}, "role": role,
            "request_id": "req-" + uuid.uuid4().hex[:6]}


async def _project(db, tenant, **extra):
    pid = "p-" + uuid.uuid4().hex[:8]
    await db.projects.insert_one({"id": pid, "tenant_id": tenant, "name": "Reg 12/31b",
                                  "status": "active", "schedule_engine": "impact_days",
                                  "schedule_mode": "mode1", **extra})
    return pid


async def _report(db, tenant, pid, day, status="draft", author="u-super1"):
    rid = "dr-" + uuid.uuid4().hex[:8]
    await db.daily_reports.insert_one({
        "id": rid, "tenant_id": tenant, "project_id": pid, "report_date": day,
        "status": status, "prepared_by": author, "created_at": "2026-12-01T00:00:00+00:00",
    })
    return rid


async def _delay(db, tenant, pid, dr_id, did="dl-move"):
    await db.delays.insert_one({
        "id": did, "tenant_id": tenant, "project_id": pid, "daily_report_id": dr_id,
        "date": "2026-02-11", "description": "REGTEST project move", "severity": "minor",
        "status": "open", "reported_by": "u-super1", "created_by": "u-super1",
    })


# =====================================================================
# 2. Moving a record to another project
# =====================================================================
@needs_db
def test_super_cannot_move_a_delay_to_another_project():
    from services.generic_edit_rules import MOVE_PROJECT_FORBIDDEN

    async def body(db, t):
        rb3 = await _project(db, t)
        rb2 = await _project(db, t)
        dr3 = await _report(db, t, rb3, "2026-02-11")
        await _delay(db, t, rb3, dr3)
        super1 = _ctx(t, "super", "u-super1")
        with pytest.raises(HTTPException) as e:
            await crud_patch("delays", "dl-move", {"project_id": rb2}, BackgroundTasks(), super1)
        assert e.value.status_code == 403 and e.value.detail == MOVE_PROJECT_FORBIDDEN
        row = await db.delays.find_one({"id": "dl-move"})
        assert row["project_id"] == rb3 and row["daily_report_id"] == dr3
        # Ordinary edits (same project sent back) still save.
        doc = await crud_patch("delays", "dl-move",
                               {"project_id": rb3, "description": "edited"},
                               BackgroundTasks(), super1)
        assert doc["description"] == "edited" and doc["project_id"] == rb3
        # The assistant's edit follows the same rule.
        g = _tool_update_entity.__globals__
        old = g["get_db"]
        g["get_db"] = lambda: db
        try:
            out = await _tool_update_entity(
                super1, {"entity_type": "delay", "id": "dl-move", "fields": {"project_id": rb2}})
        finally:
            g["get_db"] = old
        assert "error" in out, out
        assert (await db.delays.find_one({"id": "dl-move"}))["project_id"] == rb3
    _run(body)


@needs_db
def test_manager_move_must_leave_or_refile_the_report():
    from services.generic_edit_rules import MOVE_PROJECT_STILL_ON_REPORT, MOVE_REPORT_OTHER_PROJECT

    async def body(db, t):
        rb3 = await _project(db, t)
        rb2 = await _project(db, t)
        dr3 = await _report(db, t, rb3, "2026-02-11")
        dr2 = await _report(db, t, rb2, "2026-02-11")
        dr3b = await _report(db, t, rb3, "2026-02-12")
        await _delay(db, t, rb3, dr3)
        admin = _ctx(t, "admin", "u-admin")
        # Still on the RB-3 report: refused, nothing changes.
        with pytest.raises(HTTPException) as e:
            await crud_patch("delays", "dl-move", {"project_id": rb2}, BackgroundTasks(), admin)
        assert e.value.status_code == 422 and e.value.detail == MOVE_PROJECT_STILL_ON_REPORT
        # Re-filed on another report of the OLD project: still wrong.
        with pytest.raises(HTTPException) as e:
            await crud_patch("delays", "dl-move", {"project_id": rb2, "daily_report_id": dr3b},
                             BackgroundTasks(), admin)
        assert e.value.status_code == 422 and e.value.detail == MOVE_REPORT_OTHER_PROJECT
        row = await db.delays.find_one({"id": "dl-move"})
        assert row["project_id"] == rb3 and row["daily_report_id"] == dr3
        # Moved together with a report of the new project: fine.
        doc = await crud_patch("delays", "dl-move", {"project_id": rb2, "daily_report_id": dr2},
                               BackgroundTasks(), admin)
        assert doc["project_id"] == rb2 and doc["daily_report_id"] == dr2
        # Taken off its report in the same save: fine (a project manager).
        doc = await crud_patch("delays", "dl-move", {"project_id": rb3, "daily_report_id": None},
                               BackgroundTasks(), _ctx(t, "pm", "u-pm"))
        assert doc["project_id"] == rb3 and doc["daily_report_id"] is None
        # Not on any report: a manager may move it freely.
        doc = await crud_patch("delays", "dl-move", {"project_id": rb2}, BackgroundTasks(), admin)
        assert doc["project_id"] == rb2
    _run(body)


@needs_db
def test_giving_a_project_to_a_record_with_none_is_not_a_move():
    from services.generic_edit_rules import MOVE_REPORT_OTHER_PROJECT

    async def body(db, t):
        rb3 = await _project(db, t)
        rb2 = await _project(db, t)
        dr3 = await _report(db, t, rb3, "2026-02-11")
        await db.delays.insert_one({"id": "dl-none", "tenant_id": t, "project_id": None,
                                    "description": "REGTEST no project", "status": "open",
                                    "reported_by": "u-super1", "created_by": "u-super1"})
        super1 = _ctx(t, "super", "u-super1")
        doc = await crud_patch("delays", "dl-none", {"project_id": rb3}, BackgroundTasks(), super1)
        assert doc["project_id"] == rb3
        # Once it has a project, moving it is a manager's job again.
        with pytest.raises(HTTPException) as e:
            await crud_patch("delays", "dl-none", {"project_id": rb2}, BackgroundTasks(), super1)
        assert e.value.status_code == 403
        # A project-less record filed on a report can't be given another project.
        await db.delays.insert_one({"id": "dl-none2", "tenant_id": t, "project_id": None,
                                    "daily_report_id": dr3, "description": "REGTEST",
                                    "status": "open", "reported_by": "u-super1",
                                    "created_by": "u-super1"})
        with pytest.raises(HTTPException) as e:
            await crud_patch("delays", "dl-none2", {"project_id": rb2}, BackgroundTasks(), super1)
        assert e.value.status_code == 422
    _run(body)


@needs_db
def test_super_cannot_clear_a_project_to_move_in_two_saves():
    async def body(db, t):
        rb3 = await _project(db, t)
        await db.delays.insert_one({"id": "dl-two", "tenant_id": t, "project_id": rb3,
                                    "description": "REGTEST two saves", "status": "open",
                                    "reported_by": "u-super1", "created_by": "u-super1"})
        super1 = _ctx(t, "super", "u-super1")
        with pytest.raises(HTTPException) as e:
            await crud_patch("delays", "dl-two", {"project_id": None}, BackgroundTasks(), super1)
        assert e.value.status_code == 403
        assert (await db.delays.find_one({"id": "dl-two"}))["project_id"] == rb3
        # A manager may still take an unfiled record off its project.
        doc = await crud_patch("delays", "dl-two", {"project_id": None}, BackgroundTasks(),
                               _ctx(t, "admin", "u-admin"))
        assert doc.get("project_id") in (None, "")
    _run(body)


@needs_db
def test_project_of_another_company_is_still_dropped_quietly():
    async def body(db, t):
        rb3 = await _project(db, t)
        foreign = await _project(db, t + "-other")
        dr3 = await _report(db, t, rb3, "2026-02-11")
        await _delay(db, t, rb3, dr3)
        doc = await crud_patch("delays", "dl-move", {"project_id": foreign, "description": "x"},
                               BackgroundTasks(), _ctx(t, "super", "u-super1"))
        assert doc["project_id"] == rb3 and doc["description"] == "x"
    _run(body)


# =====================================================================
# 3. A deleted crew's code can be used again
# =====================================================================
@needs_db
def test_deleted_crew_code_can_be_reused_but_live_codes_stay_unique():
    async def body(db, t):
        assert await ensure_crew_code_index(db) in ("ok", "created", "replaced")
        admin = _ctx(t)
        first = await create_crew(m.CrewCreate(crew_code="REGT-ADM", name="A", trade="carpentry"),
                                  BackgroundTasks(), admin)
        with pytest.raises(HTTPException) as e:
            await create_crew(m.CrewCreate(crew_code="REGT-ADM", name="B", trade="carpentry"),
                              BackgroundTasks(), admin)
        assert e.value.status_code == 409 and e.value.detail == CREW_CODE_TAKEN
        await db.crews.update_one({"id": first.id}, {"$set": {"status": "deleted"}})
        second = await create_crew(m.CrewCreate(crew_code="REGT-ADM", name="B", trade="carpentry"),
                                   BackgroundTasks(), admin)
        assert second.id != first.id and second.status == "active"
        # Another company may use the same code.
        await create_crew(m.CrewCreate(crew_code="REGT-ADM", name="C", trade="carpentry"),
                          BackgroundTasks(), _ctx(t + "-other"))
        # The database index itself still refuses a second live crew.
        from pymongo.errors import DuplicateKeyError
        with pytest.raises(DuplicateKeyError):
            await db.crews.insert_one({"id": "c-dup", "tenant_id": t, "crew_code": "REGT-ADM",
                                       "status": "inactive"})
    _run(body)


@needs_db
def test_crew_code_index_replaces_the_old_one_and_is_repeatable():
    async def body(db, t):
        info = await db.crews.index_information()
        for name, spec in info.items():
            if [tuple(k) for k in spec["key"]] == [("tenant_id", 1), ("crew_code", 1)]:
                await db.crews.drop_index(name)
        await db.crews.create_index([("tenant_id", 1), ("crew_code", 1)], unique=True)
        # Stored crews (one deleted, one live, same code) are left as they are.
        await db.crews.insert_one({"id": "c-old", "tenant_id": t, "crew_code": "K",
                                   "status": "deleted"})
        assert await ensure_crew_code_index(db) == "replaced"
        assert await ensure_crew_code_index(db) == "ok"
        info = await db.crews.index_information()
        assert CREW_CODE_INDEX_NAME in info and "tenant_id_1_crew_code_1" not in info
        await db.crews.insert_one({"id": "c-new", "tenant_id": t, "crew_code": "K",
                                   "status": "active"})
        assert await db.crews.count_documents({"tenant_id": t, "crew_code": "K"}) == 2
    _run(body)
