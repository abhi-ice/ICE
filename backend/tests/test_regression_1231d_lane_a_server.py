"""Server fixes from the 12/31/2026 regression run, round 4 (lane A).

  1. The generic edit (PATCH /api/crud/{entity}/{id}) stored objects and
     lists in text and date fields (one such delivery crashed the
     Deliveries page for everyone) and made-up fields such as logged_by.
     Values must now fit their field (plain 422), made-up and server-kept
     names are dropped quietly, and text inside lists counts toward the
     limits.
  2. A delay a manager took off its project answered 500 when opened.
  3. GET /api/tasks/{id}/open-delays answered [] for an unknown activity.
  4. Plain wording: approve refusal, late entry on a draft, voice without
     AI, time impact analysis not found, the project address limit.

The database checks use the local test MongoDB (DB_NAME must be a throwaway
test database; every test uses its own company id and removes only its own
documents). The other checks need no database.
"""
import asyncio
import os
import uuid

import pytest
from fastapi import BackgroundTasks, HTTPException

import models as m
from services.generic_edit_rules import InvalidNumberError, check_field_shapes
from services.validation_messages import field_label, validation_detail

_HAS_DB = bool(os.environ.get("MONGO_URL")) and (os.environ.get("DB_NAME") or "").startswith(
    ("test_", "ice_test", "unit_"))
needs_db = pytest.mark.skipif(
    not _HAS_DB, reason="needs the local test MongoDB (MONGO_URL + a test_ DB_NAME)")

from routers import daily_reports_router as drr  # noqa: E402
from routers.iter8_router import crud_patch  # noqa: E402
from routers.field_events_router import get_delay  # noqa: E402
from routers.schedule_review_router import task_open_delays  # noqa: E402

DELIVERY = {"id": "dv1", "vendor": "REGTEST vendor", "description": "REGTEST",
            "delivery_date": "2026-02-11", "po_number": "PO-1", "status": "scheduled",
            "notes": "n", "linked_task_ids": ["t1"], "project_id": "p1"}


# =====================================================================
# 1. Value shapes (no database)
# =====================================================================
@pytest.mark.parametrize("field,value,words", [
    ("description", {"a": "REGTEST object description"}, "must be text"),
    ("vendor", {"a": 1}, "must be text"),
    ("po_number", [1, 2], "must be text"),
    ("notes", {"a": 2}, "must be text"),
    ("delivery_date", {"a": 1}, "valid date"),
    ("delivery_date", 5, "valid date"),
    ("delivery_date", "not a date", "valid date"),
    ("linked_task_ids", "t1", "expected form"),
    ("linked_task_ids", [{"a": 1}], "expected form"),
])
def test_value_that_does_not_fit_its_field_is_refused(field, value, words):
    with pytest.raises(InvalidNumberError) as e:
        check_field_shapes("deliveries", {field: value}, DELIVERY)
    assert e.value.status_code == 422 and words in e.value.detail, e.value.detail
    assert "{" not in e.value.detail and "_" not in e.value.detail


def test_object_with_long_text_in_a_text_field_is_refused():
    with pytest.raises(InvalidNumberError):
        check_field_shapes("deliveries", {"description": {"a": "x" * 25_000}}, DELIVERY)


def test_rfi_trade_code_sent_as_a_list_is_refused():
    with pytest.raises(InvalidNumberError) as e:
        check_field_shapes("rfis", {"trade_code": ["a", "b"]}, {"id": "r1", "trade_code": "x"})
    assert "must be text" in e.value.detail


def test_made_up_and_server_kept_fields_are_dropped():
    out = check_field_shapes("deliveries", {
        "logged_by": "someone-else", "received_by_user_id": "someone-else",
        "regtest_junk_list": ["x" * 19_000] * 3, "vendor": "New vendor"}, DELIVERY)
    assert out == {"vendor": "New vendor"}
    # Nothing left: the route answers "Nothing to save".
    assert check_field_shapes("deliveries", {"logged_by": "x"}, DELIVERY) == {}


def test_text_inside_allowed_lists_keeps_the_limits():
    with pytest.raises(InvalidNumberError) as e:
        check_field_shapes("deliveries", {"linked_task_ids": ["x" * 20_001]}, DELIVERY)
    assert "20,000 characters" in e.value.detail
    with pytest.raises(InvalidNumberError) as e:
        check_field_shapes("delays", {"linked_task_ids": ["x" * 19_000] * 6},
                           {"id": "d", "linked_task_ids": []})
    assert "100,000 characters in all" in e.value.detail


def test_required_field_cannot_be_emptied_but_project_can():
    before = {"id": "d", "description": "REGTEST", "project_id": "p1", "date": "2026-02-11"}
    with pytest.raises(InvalidNumberError) as e:
        check_field_shapes("delays", {"description": None}, before)
    assert e.value.detail == "Description is required."
    assert check_field_shapes("delays", {"project_id": None}, before) == {"project_id": None}


@pytest.mark.parametrize("entity,before,body", [
    # Every field the website's edit forms send (Resources.jsx, ProjectScopedList.jsx).
    ("crews", {"id": "c"}, {"crew_code": "C1", "name": "Crew", "trade": "concrete",
                            "target_size": 4, "default_headcount": None, "company_name": "X",
                            "home_project_id": "", "hourly_burdened_cost": 55.5, "notes": "n"}),
    ("people", {"id": "p"}, {"first_name": "A", "last_name": "B", "role": "worker",
                             "trade": "general", "email": "a@b.c", "phone": "1",
                             "hourly_rate": 30, "employment_type": "ft", "union_local": "x"}),
    ("equipment", {"id": "e"}, {"asset_tag": "T", "type": "crane", "manufacturer": "M",
                                "model": "X", "year": 2020, "ownership": "owned",
                                "hourly_rate": 1, "daily_rate": 8}),
    ("certifications", {"id": "c"}, {"name": "OSHA 30", "issuing_body": "OSHA",
                                     "validity_period_months": 60,
                                     "is_required_for_trades": "steel"}),
    ("deliveries", DELIVERY, {"vendor": "V", "description": "D", "delivery_date": "2026-02-12",
                              "po_number": "P", "status": "delivered", "received_by": "Sam"}),
    ("work-items", {"id": "w"}, {"title": "T", "description": "D", "priority": "high"}),
    ("change-orders", {"id": "co"}, {"title": "T", "description": "D", "amount_usd": 10.5,
                                     "time_extension_days": 2}),
    ("delays", {"id": "d"}, {"date": "2026-02-12", "description": "D",
                             "reason_category": "weather", "severity": "minor",
                             "delay_minutes": 30}),
    ("safety-events", {"id": "s"}, {"date": "2026-02-12", "description": "D",
                                    "event_type": "near_miss", "severity": "minor",
                                    "status": "closed", "closed_note": "ok",
                                    "closed_date": "2026-02-12"}),
    ("qc-issues", {"id": "q"}, {"date": "2026-02-12", "description": "D", "severity": "minor",
                                "status": "resolved", "resolution_notes": "ok",
                                "resolved_at": "2026-02-12T10:00:00.000Z"}),
    ("locations", {"id": "l"}, {"code": "L1", "name": "Room", "location_type": "room",
                                "floor_id": "f1", "area_sqft": 100}),
    ("delays", {"id": "d"}, {"linked_task_ids": ["t1", "t2"], "status": "resolved",
                             "daily_report_id": None, "edit_note": None}),
])
def test_website_edits_still_save(entity, before, body):
    out = check_field_shapes(entity, body, before)
    # Every field the website sends is kept ("edit_note" is not a field).
    assert {k: v for k, v in body.items() if k != "edit_note"} == out


def test_odd_values_stored_before_still_save_unchanged():
    before = dict(DELIVERY, description={"a": 1}, extra_list=["x"])
    out = check_field_shapes("deliveries", {"description": {"a": 1}, "extra_list": ["y"],
                                            "vendor": "V2"}, before)
    assert out == {"description": {"a": 1}, "extra_list": ["y"], "vendor": "V2"}
    # A field the forms don't know but the record holds as text takes no object.
    with pytest.raises(InvalidNumberError):
        check_field_shapes("deliveries", {"legacy_text": {"a": 1}},
                           dict(DELIVERY, legacy_text="t"))


def test_missing_record_passes_through_for_not_found():
    assert check_field_shapes("deliveries", {"foo": "bar"}, None) == {"foo": "bar"}


# =====================================================================
# 4. Wording (no database)
# =====================================================================
def test_address_limit_reads_plainly():
    from pydantic import ValidationError
    with pytest.raises(ValidationError) as e:
        m.ProjectUpdate(address_line1="x" * 1001)
    assert validation_detail(e.value.errors()).startswith("The address is too long"), \
        validation_detail(e.value.errors())
    # Numbers stuck to a word read as their own word.
    assert field_label("floor2_notes") == "Floor 2 notes"


def test_no_setting_names_in_voice_answers(monkeypatch):
    from services import ai_unavailable as ai
    for text in (ai.VOICE_TRANSCRIBE_UNAVAILABLE_MESSAGE, ai.LIVE_VOICE_UNAVAILABLE_MESSAGE):
        assert "KEY" not in text and "isn't available right now" in text
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    from routers import dr_voice_router as v
    src = open(v.__file__, encoding="utf-8").read()
    assert "GEMINI_API_KEY is missing" not in src and "GEMINI_API_KEY missing" not in src


def test_plain_wording_in_routes():
    import inspect
    from routers import tia_router
    from services import dr_activity_linkage
    assert "TIA generation not found" not in inspect.getsource(tia_router)
    assert "This time impact analysis could not be found." in inspect.getsource(tia_router)
    src = inspect.getsource(drr)
    assert "Only admin or pm" not in src
    assert "Only an admin or a project manager can approve daily reports." in src
    lsrc = inspect.getsource(dr_activity_linkage)
    assert "Edit the draft DR directly" not in lsrc and "late entry" in lsrc


# =====================================================================
# Database checks
# =====================================================================
COLLS = ["projects", "daily_reports", "delays", "deliveries", "tasks", "audit_log",
         "project_access_watch", "gating_entities"]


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
        tenant = "t-reg1231d-" + uuid.uuid4().hex[:8]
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


async def _project(db, tenant):
    pid = "p-" + uuid.uuid4().hex[:8]
    await db.projects.insert_one({"id": pid, "tenant_id": tenant, "name": "Reg 12/31d",
                                  "status": "active", "schedule_engine": "impact_days",
                                  "schedule_mode": "mode1"})
    return pid


@needs_db
def test_generic_edit_refuses_objects_and_drops_made_up_fields():
    async def body(db, t):
        pid = await _project(db, t)
        await db.deliveries.insert_one(dict(DELIVERY, id="dv-1", tenant_id=t, project_id=pid,
                                            created_by="u-super1"))
        super1 = _ctx(t, "super", "u-super1")
        for payload in ({"description": {"a": "REGTEST"}}, {"vendor": {"a": 1}},
                        {"delivery_date": {"a": 1}}):
            with pytest.raises(HTTPException) as e:
                await crud_patch("deliveries", "dv-1", payload, BackgroundTasks(), super1)
            assert e.value.status_code == 422, payload
        with pytest.raises(HTTPException) as e:
            await crud_patch("deliveries", "dv-1", {"logged_by": "someone-else"},
                             BackgroundTasks(), super1)
        assert e.value.status_code == 400 and "Nothing to save" in e.value.detail
        doc = await crud_patch("deliveries", "dv-1",
                               {"received_by_user_id": "someone-else", "vendor": "New"},
                               BackgroundTasks(), super1)
        assert doc["vendor"] == "New" and "received_by_user_id" not in doc
        stored = await db.deliveries.find_one({"id": "dv-1"})
        assert stored["description"] == "REGTEST" and "logged_by" not in stored
    _run(body)


@needs_db
def test_delay_taken_off_its_project_still_opens():
    async def body(db, t):
        pid = await _project(db, t)
        await db.delays.insert_one({
            "id": "dl-c", "tenant_id": t, "project_id": pid, "date": "2026-02-11",
            "description": "REGTEST", "severity": "minor", "status": "open",
            "reported_by": "u-pm", "created_by": "u-pm",
            "created_at": "2026-02-11T12:00:00+00:00"})
        pm = _ctx(t, "pm", "u-pm")
        doc = await crud_patch("delays", "dl-c", {"project_id": ""}, BackgroundTasks(), pm)
        assert doc.get("project_id") is None
        got = await get_delay("dl-c", pm)
        assert got.id == "dl-c" and got.project_id is None
    _run(body)


@needs_db
def test_open_delays_of_unknown_or_other_company_activity_is_not_found():
    async def body(db, t):
        pid = await _project(db, t)
        await db.tasks.insert_one({"id": "tk-own", "tenant_id": t, "project_id": pid})
        await db.tasks.insert_one({"id": "tk-other", "tenant_id": t + "-other", "project_id": "px"})
        ctx = _ctx(t)
        assert await task_open_delays("tk-own", ctx) == []
        for tid in ("tk-other", "tk-missing"):
            with pytest.raises(HTTPException) as e:
                await task_open_delays(tid, ctx)
            assert e.value.status_code == 404 and "could not be found" in e.value.detail
    _run(body)


@needs_db
def test_late_entry_on_a_draft_reads_plainly():
    from services.dr_activity_linkage import validate_supplement_parent_locked

    async def body(db, t):
        pid = await _project(db, t)
        await db.daily_reports.insert_one({"id": "dr-d", "tenant_id": t, "project_id": pid,
                                           "report_date": "2026-02-11", "status": "draft"})
        with pytest.raises(HTTPException) as e:
            await validate_supplement_parent_locked(tenant_id=t, parent_daily_report_id="dr-d")
        assert e.value.status_code == 422 and "DR" not in e.value.detail \
            and "draft" in e.value.detail
        with pytest.raises(HTTPException) as e:
            await validate_supplement_parent_locked(tenant_id=t, parent_daily_report_id="dr-x")
        assert e.value.detail == "That daily report was not found."
    _run(body)
