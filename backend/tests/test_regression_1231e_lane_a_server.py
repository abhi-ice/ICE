"""Server fixes from the 12/31/2026 regression run, round 5 (lane A).

  1. The generic edit (PATCH /api/crud/{entity}/{id}) stored any text in
     pick-list fields (severity, priority, photo type) and yes / no fields,
     text in number fields and numbers in text fields. One such save broke
     the project's Delays, RFIs, Photos, Quality issues or Safety events
     list for everyone. Values must now fit their field (plain 422).
  2. Generic edit refusals name fields plainly; "not found" names the record.
  3. Delivery date takes only a date on the delivery's own routes.
  4. A field issue's time impact can't be negative.
  5. Activity rows: at most 10,000 workers and 24 hours for each worker.
  6. Deleting an approved report: the refusal says "approved"
     (tests/test_dr_report_ownership.py).
  7. A mistyped invite email gets plain wording.
  8. Resource leveling refresh refusal names no role codes.
  9. Safety event and quality issue edits may change the date of a record
     not filed on a daily report; a record on a report keeps its date.

The database checks use the local test MongoDB (DB_NAME must be a throwaway
test database; every test uses its own company id and removes only its own
documents). The other checks need no database.
"""
import asyncio
import os
import uuid

import pytest
from fastapi import BackgroundTasks, HTTPException
from pydantic import ValidationError

import models as m
from services.generic_edit_rules import (
    InvalidNumberError, check_field_shapes, check_number_fields,
)
from services.validation_messages import (
    EMAIL_NOT_VALID, field_label, plain_validation_message, validation_detail,
)

_HAS_DB = bool(os.environ.get("MONGO_URL")) and (os.environ.get("DB_NAME") or "").startswith(
    ("test_", "ice_test", "unit_"))
needs_db = pytest.mark.skipif(
    not _HAS_DB, reason="needs the local test MongoDB (MONGO_URL + a test_ DB_NAME)")

from routers import daily_reports_router as drr  # noqa: E402
from routers.iter8_router import crud_patch  # noqa: E402

DELAY = {"id": "d1", "description": "REGTEST", "severity": "minor", "status": "open",
         "date": "2026-02-11", "is_supplement": False, "delay_minutes": 10}
RFI = {"id": "r1", "subject": "REGTEST", "priority": "normal", "is_supplement": False,
       "status": "draft", "spec_section_refs": []}
PHOTO = {"id": "ph1", "photo_class": "progress", "is_supplement": False}
QC = {"id": "q1", "description": "REGTEST", "severity": "minor", "is_supplement": False}
DELIVERY = {"id": "dv1", "vendor": "REGTEST vendor", "description": "REGTEST",
            "delivery_date": "2026-02-11", "po_number": "PO-1", "status": "scheduled"}
SAFETY = {"id": "s1", "description": "REGTEST", "severity": "minor",
          "event_type": "near_miss", "date": "2026-02-11"}


def _refused(entity, body, before):
    with pytest.raises(InvalidNumberError) as e:
        check_field_shapes(entity, body, before)
    detail = e.value.detail
    assert e.value.status_code == 422
    # Plain words only: no stored field names, type names or the word "value".
    assert "_" not in detail and "value" not in detail.lower(), detail
    for word in ("str", "int", "float", "bool", "Literal"):
        assert f" {word} " not in f" {detail} ", detail
    return detail


# =====================================================================
# 1. Pick-lists, yes / no, numbers and text (no database)
# =====================================================================
@pytest.mark.parametrize("entity,body,before,words", [
    ("delays", {"severity": 5}, DELAY, "Severity must be one of: minor, moderate, major or critical."),
    ("delays", {"severity": "REGTEST-junk"}, DELAY, "Severity must be one of"),
    ("delays", {"status": "REGTEST"}, DELAY, "Status must be one of: open, in progress or resolved."),
    ("rfis", {"priority": "REGTEST-junk"}, RFI, "Priority must be one of: low, normal, high or urgent."),
    ("rfis", {"is_supplement": "REGTEST"}, RFI, "Late entry must be yes or no."),
    ("photos", {"photo_class": "REGTEST-junk"}, PHOTO, "Photo type must be one of"),
    ("qc-issues", {"is_supplement": "REGTEST"}, QC, "Late entry must be yes or no."),
    ("delays", {"is_supplement": "REGTEST"}, DELAY, "Late entry must be yes or no."),
    ("safety-events", {"event_type": "boom"}, SAFETY, "Event type must be one of"),
    ("work-items", {"priority": "asap"}, {"id": "w"}, "Priority must be one of"),
    ("equipment", {"ownership": "borrowed"}, {"id": "e", "ownership": "owned"},
     "Ownership must be one of: owned, rental or leased."),
])
def test_pick_list_and_yes_no_values_outside_the_choices_are_refused(entity, body, before, words):
    assert words in _refused(entity, body, before)


def test_pick_list_matches_any_case_and_stores_the_listed_value():
    assert check_field_shapes("delays", {"severity": " Major "}, DELAY) == {"severity": "major"}
    assert check_field_shapes("rfis", {"priority": "URGENT"}, RFI) == {"priority": "urgent"}
    assert check_field_shapes("rfis", {"is_supplement": "true"}, RFI) == {"is_supplement": True}
    assert check_field_shapes("rfis", {"is_supplement": False}, RFI) == {"is_supplement": False}
    # Removing through the edit is still allowed.
    assert check_field_shapes("rfis", {"status": "deleted"}, RFI) == {"status": "deleted"}


def test_odd_stored_pick_list_value_sent_back_unchanged_still_saves():
    before = dict(DELAY, severity="High")
    assert check_field_shapes("delays", {"severity": "High", "description": "x"}, before) == \
        {"severity": "High", "description": "x"}


def test_yes_no_and_pick_list_cannot_be_emptied_when_the_record_needs_one():
    assert "Late entry must be yes or no." in _refused("rfis", {"is_supplement": None}, RFI)
    assert "Severity is required." in _refused("delays", {"severity": None}, DELAY)


@pytest.mark.parametrize("entity,body,before,words", [
    ("delays", {"delay_minutes": "abc"}, DELAY, "Delay minutes must be a number."),
    ("delays", {"delay_minutes": -5}, DELAY, "Delay minutes can't be negative."),
    ("delays", {"delay_minutes": True}, DELAY, "Delay minutes must be a number."),
    ("deliveries", {"vendor": 12345}, DELIVERY, "Vendor must be text."),
    ("deliveries", {"po_number": True}, DELIVERY, "Purchase order number must be text."),
    ("safety-events", {"description": 12345}, SAFETY, "Description must be text."),
    ("rfis", {"subject": 1.5}, RFI, "Subject must be text."),
    ("delays", {"duration_days": 2.5}, dict(DELAY, duration_days=2), "whole number"),
])
def test_wrong_single_values_are_refused(entity, body, before, words):
    assert words in _refused(entity, body, before)


def test_number_text_still_saves_as_a_number():
    assert check_field_shapes("delays", {"delay_minutes": "30"}, DELAY) == {"delay_minutes": 30}
    out = check_number_fields("crews", check_field_shapes("crews", {"target_size": "6"}, {"id": "c"}))
    assert out == {"target_size": 6}


# =====================================================================
# 2. Plain field names in refusals (no database)
# =====================================================================
def test_list_refusals_name_fields_plainly():
    d = _refused("rfis", {"spec_section_refs": ["x" * 20_001]}, RFI)
    assert d == "The specification sections are too long (at most 20,000 characters)."
    d = _refused("delays", {"linked_task_ids": "abc"}, dict(DELAY, linked_task_ids=[]))
    assert d == "Linked tasks aren't in the expected form. Reload the page and try again."
    d = _refused("deliveries", {"linked_task_ids": ["x" * 20_001]}, DELIVERY)
    assert d == "The linked tasks are too long (at most 20,000 characters)."
    assert field_label("is_milestone") == "Milestone"
    assert field_label("affected_activity_ids") == "Affected activities"
    assert field_label("photo_ids") == "Photos"
    fallback = plain_validation_message({"type": "something_new", "loc": ("body", "x_y")})
    assert "value" not in fallback.lower() and fallback.startswith("X y")


def test_choices_from_the_built_in_check_are_spelled_out():
    with pytest.raises(ValidationError) as e:
        m.DelayUpdate(severity="huge")
    assert validation_detail(e.value.errors()) == \
        "Severity must be one of: minor, moderate, major or critical."


# =====================================================================
# 3-5, 7. Request models (no database)
# =====================================================================
def test_delivery_date_takes_only_a_date():
    from routers.iter5_router import DeliveryCreate, DeliveryUpdate
    base = {"project_id": "p", "vendor": "V", "description": "D"}
    for bad in ("soon", "13/45/2026", "2026-02-30"):
        with pytest.raises(ValidationError) as e:
            DeliveryCreate(**base, delivery_date=bad)
        assert validation_detail(e.value.errors()) == \
            "Delivery date must be a valid date (MM/DD/YYYY)."
        with pytest.raises(ValidationError):
            DeliveryUpdate(delivery_date=bad)
    assert DeliveryCreate(**base, delivery_date="2026-02-18").delivery_date == "2026-02-18"
    assert DeliveryCreate(**base, delivery_date="02/18/2026").delivery_date == "2026-02-18"
    assert DeliveryUpdate(delivery_date="02/18/2026").delivery_date == "2026-02-18"
    assert DeliveryUpdate(delivery_date="2026-02-18T09:00:00Z").delivery_date == \
        "2026-02-18T09:00:00Z"
    assert DeliveryUpdate(delivery_date="").delivery_date == ""
    # The generic edit takes the same two forms.
    assert check_field_shapes("deliveries", {"delivery_date": "02/18/2026"}, DELIVERY) == \
        {"delivery_date": "2026-02-18"}


def test_field_issue_time_impact_is_never_negative():
    from routers.iter5_router import WorkItemUpdate
    with pytest.raises(ValidationError) as e:
        m.WorkItemCreate(project_id="p", title="T", description="D",
                         estimated_time_impact_days=-4)
    assert validation_detail(e.value.errors()) == "Estimated time impact can't be negative."
    with pytest.raises(ValidationError):
        m.WorkItemCreate(project_id="p", title="T", description="D",
                         estimated_time_impact_days=1e9)
    with pytest.raises(ValidationError) as e:
        WorkItemUpdate(actual_time_impact_days=-1)
    assert validation_detail(e.value.errors()) == "Actual time impact can't be negative."
    with pytest.raises(InvalidNumberError) as e:
        check_number_fields("work-items", {"estimated_time_impact_days": -9})
    assert e.value.detail == "Estimated time impact can't be negative."
    assert check_number_fields("work-items", {"estimated_time_impact_days": "3"}) == \
        {"estimated_time_impact_days": 3.0}
    # Stored negative values still load.
    assert m.WorkItem.model_fields["estimated_time_impact_days"].metadata == []


def test_activity_rows_have_sensible_limits():
    U = m.DailyReportActivityUpdate
    with pytest.raises(ValidationError) as e:
        U(crew_count=1_000_000_000)
    assert validation_detail(e.value.errors()) == "Workers can be at most 10,000."
    with pytest.raises(ValidationError) as e:
        U(hours_worked=1e308)
    assert validation_detail(e.value.errors()) == "Hours worked can be at most 240,000."
    with pytest.raises(ValidationError) as e:
        U(crew_count=1, hours_worked=25)
    assert validation_detail(e.value.errors()) == \
        "Hours worked can be at most 24 for each worker (24 hours for 1 worker)."
    # The crew's total hours may pass 24 (4 workers x 8 hours).
    assert U(crew_count=4, hours_worked=32).hours_worked == 32
    # Hours alone (saved one box at a time, or queued offline) still save.
    assert U(hours_worked=25).hours_worked == 25
    # Stored rows with older values still load.
    m.DailyReportActivity(id="a", daily_report_id="d", schedule_activity_id="s",
                          position=0, crew_count=1_000_000_000, hours_worked=1e308)


def test_mistyped_invite_email_reads_plainly():
    for bad in ("regtest@gmail", "x@example.invalid", "nope"):
        with pytest.raises(ValidationError) as e:
            m.InviteCreate(email=bad)
        assert validation_detail(e.value.errors()) == EMAIL_NOT_VALID == \
            "That email address doesn't look right. Check it and try again."


def test_recompute_refusal_has_no_role_codes():
    from routers import resource_leveling_router as rl
    with pytest.raises(HTTPException) as e:
        asyncio.run(rl.trigger_recompute(rl.RecomputePayload(), BackgroundTasks(),
                                         {"tenant_id": "t", "user": {"id": "u", "role": "viewer"}}))
    assert e.value.status_code == 403
    assert "viewer" not in e.value.detail and "_" not in e.value.detail
    assert e.value.detail.startswith("Only an admin, a project manager")


# =====================================================================
# Database checks
# =====================================================================
COLLS = ["projects", "daily_reports", "delays", "deliveries", "rfis", "safety_events",
         "qc_issues", "audit_log", "project_access_watch", "gating_entities"]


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
        tenant = "t-reg1231e-" + uuid.uuid4().hex[:8]
        db = database.get_db()
        try:
            return await coro_fn(db, tenant)
        finally:
            for c in COLLS:
                await db[c].delete_many({"tenant_id": tenant})
            await db["audit_chain_heads"].delete_many({"_id": tenant})
            database._client.close()
            database._client, database._db = None, None
    return asyncio.run(wrapper())


def _ctx(tenant, role="admin", uid="u-admin"):
    return {"tenant_id": tenant, "user": {"id": uid, "role": role}, "role": role,
            "request_id": "req-" + uuid.uuid4().hex[:6]}


async def _project(db, tenant):
    pid = "p-" + uuid.uuid4().hex[:8]
    await db.projects.insert_one({"id": pid, "tenant_id": tenant, "name": "Reg 12/31e",
                                  "status": "active", "schedule_engine": "impact_days",
                                  "schedule_mode": "mode1"})
    return pid


@needs_db
def test_generic_edit_refuses_bad_pick_list_and_list_still_loads():
    from routers.field_events_router import list_delays

    async def body(db, t):
        pid = await _project(db, t)
        await db.delays.insert_one(dict(
            DELAY, id="dl-1", tenant_id=t, project_id=pid, reported_by="u-pm",
            created_by="u-pm", created_at="2026-02-11T12:00:00+00:00"))
        pm = _ctx(t, "pm", "u-pm")
        for payload in ({"severity": 5}, {"severity": "REGTEST-junk"},
                        {"is_supplement": "REGTEST"}, {"delay_minutes": "abc"}):
            with pytest.raises(HTTPException) as e:
                await crud_patch("delays", "dl-1", payload, BackgroundTasks(), pm)
            assert e.value.status_code == 422, payload
        doc = await crud_patch("delays", "dl-1", {"severity": "Major"}, BackgroundTasks(), pm)
        assert doc["severity"] == "major"
        rows = await list_delays(pid, ctx=pm)
        assert [r.id for r in rows] == ["dl-1"]
        with pytest.raises(HTTPException) as e:
            await crud_patch("rfis", "no-such-id", {"subject": "REGTEST"}, BackgroundTasks(), pm)
        assert e.value.status_code == 404 and e.value.detail == "This RFI could not be found."
    _run(body)


@needs_db
def test_event_date_follows_its_daily_report():
    from routers.field_events_router import update_qc_issue, update_safety_event

    async def body(db, t):
        pid = await _project(db, t)
        await db.daily_reports.insert_one({"id": "dr-1", "tenant_id": t, "project_id": pid,
                                           "report_date": "2026-02-17", "status": "draft"})
        common = {"tenant_id": t, "project_id": pid, "reported_by": "u-pm",
                  "created_by": "u-pm", "reported_at": "2026-02-17T12:00:00+00:00",
                  "created_at": "2026-02-17T12:00:00+00:00", "status": "open"}
        await db.safety_events.insert_one(dict(SAFETY, id="se-free", date="2026-02-17", **common))
        await db.safety_events.insert_one(dict(SAFETY, id="se-dr", date="2026-02-17",
                                               daily_report_id="dr-1", **common))
        await db.qc_issues.insert_one(dict(QC, id="qc-dr", date="2026-02-17",
                                           daily_report_id="dr-1", **common))
        pm = _ctx(t, "pm", "u-pm")
        # Not on a report: the date changes.
        got = await update_safety_event("se-free", m.SafetyEventUpdate(date="2026-02-18"), pm)
        assert str(got.date) == "2026-02-18"
        # On a report: a plain refusal naming the report's date.
        msg = "This record is filed on the 02/17/2026 daily report; its date follows that report."
        with pytest.raises(HTTPException) as e:
            await update_safety_event("se-dr", m.SafetyEventUpdate(date="2026-02-18"), pm)
        assert e.value.status_code == 422 and e.value.detail == msg
        with pytest.raises(HTTPException) as e:
            await update_qc_issue("qc-dr", m.QcIssueUpdate(date="2026-02-18"), pm)
        assert e.value.detail == msg
        # The same date sent back, with another change, saves.
        got = await update_safety_event(
            "se-dr", m.SafetyEventUpdate(date="2026-02-17", description="REGTEST 2"), pm)
        assert got.description == "REGTEST 2" and str(got.date) == "2026-02-17"
        # The generic edit follows the same rule.
        with pytest.raises(HTTPException) as e:
            await crud_patch("safety-events", "se-dr", {"date": "02/18/2026"},
                             BackgroundTasks(), pm)
        assert e.value.detail == msg
        doc = await crud_patch("safety-events", "se-free", {"date": "02/19/2026"},
                               BackgroundTasks(), pm)
        assert doc["date"] == "2026-02-19"
    _run(body)
