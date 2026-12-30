"""Server fixes for the older regression items (12/23 and 12/30/2026).

  1. Deleting a daily report left its deliveries (and coordination events
     and late entries) pointing at the deleted report; attendance stayed.
  2. A superintendent could move someone else's record onto a draft report
     through the generic edit (or the assistant) and then delete it.
  3. The generic edit saved negative delay days and other numbers the
     create / update forms refuse.
  4. A change order of $1,000,000,000,000,000 was accepted.
  5. Report header counts accepted negative values.
  6. Bad-number messages used stored field names ("Amount usd", "Weather
     temp high f") and developer wording ("must be 0.0 or more").
  7. Field issue history, attendance, field issue links and similar pages
     answered 200 [] for an unknown or another company's id.
  (8. Back-dated reports before the notice to proceed: left open for a
     decision, see the 12/30 report.) Was: a back-dated report before the notice to proceed moved an activity's
     actual start although it "records history only".

The database checks use the local test MongoDB (DB_NAME must be a throwaway
test database; every test uses its own company id and removes only its own
documents). The wording checks need no database.
"""
import asyncio
import os
import uuid

import pytest
from fastapi import BackgroundTasks, HTTPException
from pydantic import ValidationError

_HAS_DB = bool(os.environ.get("MONGO_URL")) and (os.environ.get("DB_NAME") or "").startswith(
    ("test_", "ice_test", "unit_"))
needs_db = pytest.mark.skipif(
    not _HAS_DB, reason="needs the local test MongoDB (MONGO_URL + a test_ DB_NAME)")

# Imported when this file is collected (like test_dr_delete_photos_1224), so
# the real modules are used even when other test files later put stand-ins
# for "database" or "audit" in place.
from models import DailyReportActivityUpdate  # noqa: E402
from routers import daily_reports_router as drr  # noqa: E402
from routers.iter8_router import crud_patch, crud_delete, ENTITY_CONFIG  # noqa: E402
from routers.iter5_router import list_attendance, get_wi_history  # noqa: E402
from routers.docs_router import list_work_item_links, list_spec_sections  # noqa: E402
from routers.gating_entities_router import cascade_history  # noqa: E402
from routers.iter3_router import list_markups  # noqa: E402
from routers.photo_tray_router import list_tags_for_tray, list_photo_reviews  # noqa: E402
from services.copilot_tools import _tool_update_entity  # noqa: E402
import services.generic_edit_rules  # noqa: E402,F401
import services.parent_lookup  # noqa: E402,F401
from services.schedule_feedback import recompute_task_actuals, recompute_actuals_for_report  # noqa: E402

COLLS = ["projects", "daily_reports", "daily_report_activities", "tasks", "delays",
         "qc_issues", "safety_events", "rfis", "deliveries", "coordination_events",
         "voice_annotations", "daily_presence", "daily_report_attendance", "photos",
         "photo_tray", "photo_reviews", "work_items", "work_item_history",
         "work_item_links", "project_specs", "spec_sections", "gating_entities",
         "cascade_snapshots", "drawing_revisions", "drawing_markups", "change_orders",
         "audit_log", "task_sync_events", "project_access_watch", "schedule_proposals",
         "productivity_observations", "crews"]


def _real_database():
    """The database module the routers really use (some test files put a
    stand-in "database" module in sys.modules; see test_regression_1208_data)."""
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
        tenant = "t-reg1230-" + uuid.uuid4().hex[:8]
        db = database.get_db()
        try:
            return await coro_fn(db, tenant)
        finally:
            rows = await db.daily_reports.find({"tenant_id": tenant}, {"id": 1}).to_list(None)
            ids = [r["id"] for r in rows]
            await db.daily_report_activities.delete_many(
                {"$or": [{"daily_report_id": {"$in": ids}}, {"_reg1230": tenant}]})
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
    await db.projects.insert_one({"id": pid, "tenant_id": tenant, "name": "Reg 12/30",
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


# =====================================================================
# 1. Deleting a report unlinks every record filed on it
# =====================================================================
@needs_db
def test_deleting_report_unlinks_deliveries_and_every_linked_record():

    async def body(db, t):
        pid = await _project(db, t)
        gone = await _report(db, t, pid, "2026-02-21")
        keep = await _report(db, t, pid, "2026-02-22")
        await db.deliveries.insert_many([
            {"id": "dv1", "tenant_id": t, "project_id": pid, "daily_report_id": gone, "status": "received"},
            {"id": "dv2", "tenant_id": t, "project_id": pid, "daily_report_id": keep},
            # a late entry filed on another report against the deleted one
            {"id": "dv3", "tenant_id": t, "project_id": pid, "daily_report_id": keep,
             "is_supplement": True, "parent_daily_report_id": gone},
            # same report id in ANOTHER company is never touched
            {"id": "dv4", "tenant_id": t + "-other", "project_id": pid, "daily_report_id": gone},
        ])
        await db.coordination_events.insert_many([
            {"id": "ce1", "tenant_id": t, "project_id": pid, "linked_daily_report_id": gone},
            {"id": "ce2", "tenant_id": t, "project_id": pid, "daily_report_id": gone},
        ])
        await db.rfis.insert_one({"id": "rf1", "tenant_id": t, "project_id": pid,
                                  "daily_report_id": keep, "parent_daily_report_id": gone})
        await db.delays.insert_one({"id": "dl1", "tenant_id": t, "project_id": pid, "daily_report_id": gone})
        await db.daily_report_attendance.insert_many([
            {"id": "at1", "tenant_id": t, "daily_report_id": gone, "name": "Visitor"},
            {"id": "at2", "tenant_id": t, "daily_report_id": keep, "name": "Visitor 2"},
        ])

        res = await drr.delete_daily_report(gone, None, _ctx(t))
        assert "deliveries" in res["cascade_unlinked"]
        assert "coordination_events" in res["cascade_unlinked"]
        assert res["cascade_deleted"]["daily_report_attendance"] == 1

        dv = {d["id"]: d for d in await db.deliveries.find(
            {"tenant_id": {"$in": [t, t + "-other"]}}, {"_id": 0}).to_list(None)}
        assert dv["dv1"]["daily_report_id"] is None and dv["dv1"]["status"] == "received"
        assert dv["dv2"]["daily_report_id"] == keep
        assert dv["dv3"]["daily_report_id"] == keep and dv["dv3"]["parent_daily_report_id"] is None
        assert dv["dv4"]["daily_report_id"] == gone
        ce = {d["id"]: d for d in await db.coordination_events.find({"tenant_id": t}, {"_id": 0}).to_list(None)}
        assert ce["ce1"]["linked_daily_report_id"] is None
        assert ce["ce2"]["daily_report_id"] is None
        rf = await db.rfis.find_one({"id": "rf1"})
        assert rf["daily_report_id"] == keep and rf["parent_daily_report_id"] is None
        assert (await db.delays.find_one({"id": "dl1"}))["daily_report_id"] is None
        left = {a["id"] for a in await db.daily_report_attendance.find({"tenant_id": t}).to_list(None)}
        assert left == {"at2"}
        assert await db.audit_log.count_documents(
            {"tenant_id": t, "table_name": "daily_report_attendance", "op": "CASCADE_DELETE_FROM_DR"}) == 1
    _run(body)


# =====================================================================
# 2. Moving a record to another report through the generic edit
# =====================================================================
@needs_db
def test_super_cannot_move_someone_elses_record_onto_a_report_then_delete_it():
    from services.generic_edit_rules import MOVE_REPORT_FORBIDDEN

    async def body(db, t):
        pid = await _project(db, t)
        draft = await _report(db, t, pid, "2026-02-07", author=None)
        await db.rfis.insert_one({"id": "rfi-loose", "tenant_id": t, "project_id": pid,
                                  "subject": "loose rfi relink", "status": "open",
                                  "created_by": "u-super1", "daily_report_id": None})
        super2 = _ctx(t, "super", "u-super2")
        with pytest.raises(HTTPException) as e:
            await crud_delete("rfis", "rfi-loose", BackgroundTasks(), super2)
        assert e.value.status_code == 403
        with pytest.raises(HTTPException) as e:
            await crud_patch("rfis", "rfi-loose", {"daily_report_id": draft}, BackgroundTasks(), super2)
        assert e.value.status_code == 403 and e.value.detail == MOVE_REPORT_FORBIDDEN
        with pytest.raises(HTTPException) as e:
            await crud_patch("rfis", "rfi-loose", {"parent_daily_report_id": draft}, BackgroundTasks(), super2)
        assert e.value.status_code == 403
        row = await db.rfis.find_one({"id": "rfi-loose"})
        assert row["daily_report_id"] is None and row.get("parent_daily_report_id") is None
        with pytest.raises(HTTPException) as e:
            await crud_delete("rfis", "rfi-loose", BackgroundTasks(), super2)
        assert e.value.status_code == 403
        assert (await db.rfis.find_one({"id": "rfi-loose"})).get("status") == "open"
    _run(body)


@needs_db
def test_super_edits_without_moving_still_work_and_managers_may_move():
    from services.generic_edit_rules import MOVE_REPORT_NOT_FOUND, MOVE_REPORT_OTHER_PROJECT

    async def body(db, t):
        pid = await _project(db, t)
        other_pid = await _project(db, t)
        on = await _report(db, t, pid, "2026-02-07", author="u-super1")
        other_day = await _report(db, t, pid, "2026-02-08", author="u-super1")
        elsewhere = await _report(db, t, other_pid, "2026-02-08")
        await db.deliveries.insert_one({"id": "dv-a", "tenant_id": t, "project_id": pid,
                                        "vendor": "V", "description": "D", "daily_report_id": on,
                                        "created_by": "u-super1"})
        super1 = _ctx(t, "super", "u-super1")
        # Normal field edits (what the website sends) keep working; sending
        # the same report id back unchanged is not a move.
        doc = await crud_patch("deliveries", "dv-a", {"vendor": "New vendor", "daily_report_id": on},
                               BackgroundTasks(), super1)
        assert doc["vendor"] == "New vendor" and doc["daily_report_id"] == on
        # Taking it off its report is a move too.
        with pytest.raises(HTTPException) as e:
            await crud_patch("deliveries", "dv-a", {"daily_report_id": None}, BackgroundTasks(), super1)
        assert e.value.status_code == 403

        pm = _ctx(t, "pm", "u-pm")
        with pytest.raises(HTTPException) as e:
            await crud_patch("deliveries", "dv-a", {"daily_report_id": "no-such-report"}, BackgroundTasks(), pm)
        assert e.value.status_code == 404 and e.value.detail == MOVE_REPORT_NOT_FOUND
        with pytest.raises(HTTPException) as e:
            await crud_patch("deliveries", "dv-a", {"daily_report_id": elsewhere}, BackgroundTasks(), pm)
        assert e.value.status_code == 422 and e.value.detail == MOVE_REPORT_OTHER_PROJECT
        doc = await crud_patch("deliveries", "dv-a", {"daily_report_id": other_day}, BackgroundTasks(), pm)
        assert doc["daily_report_id"] == other_day
    _run(body)


@needs_db
def test_assistant_edit_follows_the_same_move_and_number_rules(monkeypatch):
    async def body(db, t):
        # The assistant reads through its own module's handle; point it at
        # this test's database (other test files may have swapped modules).
        monkeypatch.setitem(_tool_update_entity.__globals__, "get_db", lambda: db)
        pid = await _project(db, t)
        draft = await _report(db, t, pid, "2026-02-07", author=None)
        await db.rfis.insert_one({"id": "rfi-ai", "tenant_id": t, "project_id": pid,
                                  "subject": "s", "created_by": "u-super1"})
        await db.delays.insert_one({"id": "dl-ai", "tenant_id": t, "project_id": pid,
                                    "description": "d", "delay_days": 2.0, "reported_by": "u-super1"})
        super2 = _ctx(t, "super", "u-super2")
        out = await _tool_update_entity(super2, {"entity_type": "rfi", "id": "rfi-ai",
                                                 "fields": {"daily_report_id": draft}})
        assert out.get("error", "").startswith("Not done: Only an admin or a project manager")
        assert (await db.rfis.find_one({"id": "rfi-ai"})).get("daily_report_id") is None
        out = await _tool_update_entity(super2, {"entity_type": "delay", "id": "dl-ai",
                                                 "fields": {"delay_days": -1}})
        assert out["error"] == "Not done: Delay days can't be negative."
        out = await _tool_update_entity(super2, {"entity_type": "delay", "id": "dl-ai",
                                                 "fields": {"delay_days": "3"}})
        assert out["updated"]["fields"]["delay_days"] == 3.0
    _run(body)


# =====================================================================
# 3 + 4. Numbers through the generic edit
# =====================================================================
@needs_db
def test_generic_edit_checks_numbers_like_the_forms():

    async def body(db, t):
        pid = await _project(db, t)
        await db.delays.insert_one({"id": "dl-n", "tenant_id": t, "project_id": pid,
                                    "description": "num target", "delay_days": 1.0,
                                    "reported_by": "u-super1"})
        await db.change_orders.insert_one({"id": "co-n", "tenant_id": t, "project_id": pid,
                                           "title": "t", "description": "d", "amount_usd": 10.0,
                                           "time_extension_days": 0})
        super1, admin = _ctx(t, "super", "u-super1"), _ctx(t)
        cases = [
            ("delays", "dl-n", {"delay_days": -1}, super1, "Delay days can't be negative."),
            ("delays", "dl-n", {"delay_days": "two"}, super1, "Delay days must be a number."),
            ("change-orders", "co-n", {"amount_usd": 1e15}, admin,
             "Amount can be at most $10,000,000,000."),
            ("change-orders", "co-n", {"amount_usd": -1e15}, admin,
             "Amount can't be less than -$10,000,000,000."),
            ("change-orders", "co-n", {"time_extension_days": 1.5}, admin,
             "Time extension must be a whole number of days."),
        ]
        for entity, rid, body_, who, message in cases:
            with pytest.raises(HTTPException) as e:
                await crud_patch(entity, rid, dict(body_), BackgroundTasks(), who)
            assert e.value.status_code == 422, body_
            assert e.value.detail == message
        assert (await db.delays.find_one({"id": "dl-n"}))["delay_days"] == 1.0
        assert (await db.change_orders.find_one({"id": "co-n"}))["amount_usd"] == 10.0
        # Good numbers save, in their stored form; an emptied box clears.
        doc = await crud_patch("delays", "dl-n", {"delay_days": "2.5"}, BackgroundTasks(), super1)
        assert doc["delay_days"] == 2.5
        doc = await crud_patch("change-orders", "co-n", {"amount_usd": -2500, "time_extension_days": 3},
                               BackgroundTasks(), admin)
        assert doc["amount_usd"] == -2500 and doc["time_extension_days"] == 3
        doc = await crud_patch("change-orders", "co-n", {"amount_usd": None}, BackgroundTasks(), admin)
        assert doc["amount_usd"] is None
    _run(body)


def test_money_limit_on_change_orders_and_other_money_fields():
    from models import (ChangeOrderCreate, ProjectUpdate, RfiUpdate, WorkItemCreate,
                        EquipmentCreate, MONEY_MAX_USD)
    base = {"project_id": "p", "title": "t", "description": "d"}
    with pytest.raises(ValidationError):
        ChangeOrderCreate(**base, amount_usd=1e15)
    assert ChangeOrderCreate(**base, amount_usd=MONEY_MAX_USD).amount_usd == MONEY_MAX_USD
    assert ChangeOrderCreate(**base, amount_usd=-5000).amount_usd == -5000  # credits as before
    assert ChangeOrderCreate(**base, amount_usd=None).amount_usd == 0      # empty box as before
    for model, kw in ((ProjectUpdate, {"contract_value_usd": 2e10}),
                      (RfiUpdate, {"cost_impact_estimated_usd": 2e10}),
                      (WorkItemCreate, {"project_id": "p", "title": "x", "estimated_cost_impact": 2e10}),
                      (EquipmentCreate, {"name": "x", "hourly_rate": 2e10})):
        with pytest.raises(ValidationError):
            model(**kw)


# =====================================================================
# 5. Counts can't be negative
# =====================================================================
def test_report_header_counts_and_similar_counts_refuse_negatives():
    from models import DailyReportUpdate, CrewUpdate, QcIssueUpdate
    for kw in ({"noise_complaints_count": -3}, {"dust_violations_count": -1}):
        with pytest.raises(ValidationError):
            DailyReportUpdate(**kw)
    assert DailyReportUpdate(noise_complaints_count=0, dust_violations_count=2).dust_violations_count == 2
    with pytest.raises(ValidationError):
        CrewUpdate(target_size=-1)
    with pytest.raises(ValidationError):
        QcIssueUpdate(rework_duration_days=-5)


# =====================================================================
# 6. Plain wording
# =====================================================================
def _words(model, **kw):
    from services.validation_messages import validation_detail
    with pytest.raises(ValidationError) as e:
        model(**kw)
    errs = [{**x, "loc": ("body",) + tuple(x["loc"])} for x in e.value.errors()]
    return validation_detail(errs)


def test_number_messages_use_plain_names_and_limits():
    from models import ChangeOrderCreate, DelayCreate, DailyReportUpdate
    co = {"project_id": "p", "title": "t", "description": "d"}
    dl = {"project_id": "p", "description": "d", "date": "2026-02-07"}
    assert _words(ChangeOrderCreate, **co, amount_usd="lots") == "Amount must be a number."
    assert _words(ChangeOrderCreate, **co, amount_usd=float("nan")) == "Amount must be a number."
    assert _words(ChangeOrderCreate, **co, amount_usd=1e15) == "Amount can be at most $10,000,000,000."
    assert _words(ChangeOrderCreate, **co, time_extension_days=1.5) == \
        "Time extension must be a whole number of days."
    assert _words(DelayCreate, **dl, delay_days=-2) == "Delay days can't be negative."
    assert _words(DelayCreate, **dl, delay_days="two") == "Delay days must be a number."
    assert _words(DailyReportUpdate, weather_temp_high_f="hot") == "High temperature must be a number."
    assert _words(DailyReportUpdate, noise_complaints_count=-3) == "Noise complaints can't be negative."
    for text in (_words(ChangeOrderCreate, **co, amount_usd=float("inf")),
                 _words(DailyReportUpdate, weather_precipitation_in="x")):
        for dev in ("finite", "greater_than", "usd", " f ", "Input should", "_", "0.0"):
            assert dev not in text, (dev, text)


def test_unknown_field_and_long_text_messages_name_the_field_plainly():
    from services.validation_messages import validation_detail, field_label
    msg = validation_detail([{"type": "extra_forbidden", "loc": ("body", "daily_report_id"),
                              "msg": "Extra inputs are not permitted"}])
    assert "daily_report_id" not in msg and "(daily report)" in msg
    assert validation_detail([{"type": "string_too_long", "loc": ("body", "trade"),
                               "msg": "x", "ctx": {"max_length": 120}}]) == \
        "The trade is too long (at most 120 characters)."
    assert field_label("qc_issue_id") == "Quality issue"
    assert field_label("procurement_lead_time_days") == "Procurement lead time days"


# =====================================================================
# 7. Sub-pages answer 404 for an unknown or another company's parent
# =====================================================================
@needs_db
def test_sub_pages_answer_not_found_for_other_company_or_unknown_ids():

    async def body(db, t):
        mine = _ctx(t)
        theirs = _ctx(t + "-other")
        pid = await _project(db, t)
        dr = await _report(db, t, pid, "2026-02-07")
        await db.work_items.insert_one({"id": "wi-1", "tenant_id": t, "project_id": pid})
        await db.project_specs.insert_one({"id": "sp-1", "tenant_id": t, "project_id": pid})
        await db.gating_entities.insert_one({"id": "ge-1", "tenant_id": t, "project_id": pid})
        await db.drawing_revisions.insert_one({"id": "rev-1", "tenant_id": t, "project_id": pid})
        await db.photo_tray.insert_one({"id": "tray-1", "tenant_id": t, "project_id": pid})
        await db.work_item_history.insert_one({"id": "h1", "tenant_id": t, "work_item_id": "wi-1",
                                               "created_at": "2026-12-01"})
        pages = [
            (lambda c, i: list_attendance(i, c), dr),
            (lambda c, i: get_wi_history(i, c), "wi-1"),
            (lambda c, i: list_work_item_links(i, c), "wi-1"),
            (lambda c, i: list_spec_sections(i, c), "sp-1"),
            (lambda c, i: cascade_history(i, 50, c), "ge-1"),
            (lambda c, i: list_markups(i, None, c), "rev-1"),
            (lambda c, i: list_tags_for_tray(i, c), "tray-1"),
            (lambda c, i: list_photo_reviews(i, c), dr),
        ]
        for call, rid in pages:
            ok = await call(mine, rid)
            assert ok is not None  # own record: the list (or {"rows": [...]})
            for who, bad in ((theirs, rid), (mine, "00000000-0000-0000-0000-000000000000")):
                with pytest.raises(HTTPException) as e:
                    await call(who, bad)
                assert e.value.status_code == 404
                assert "not found" in str(e.value.detail).lower()
        assert len(await get_wi_history("wi-1", mine)) == 1
    _run(body)


# =====================================================================
def test_number_rules_cover_every_generic_edit_kind():
    """Every kind of record the generic edit (and the assistant) can change
    has its number rules, and unknown fields are left alone."""
    from services.generic_edit_rules import (
        _entity_models, check_number_fields, InvalidNumberError, ASSISTANT_ENTITY_TO_CRUD,
    )
    assert set(ENTITY_CONFIG) <= set(_entity_models())
    assert set(ASSISTANT_ENTITY_TO_CRUD.values()) <= set(_entity_models())
    with pytest.raises(InvalidNumberError) as e:
        check_number_fields("tasks", {"pct_complete": 150})
    assert e.value.detail == "Percent complete can be at most 100."
    with pytest.raises(InvalidNumberError):
        check_number_fields("crews", {"default_headcount": True})
    assert check_number_fields("deliveries", {"vendor": "V", "quantity": "lots"}) == \
        {"vendor": "V", "quantity": "lots"}


def test_list_length_and_datetime_messages_stay_useful():
    from services.validation_messages import plain_validation_message as m
    assert m({"type": "too_short", "loc": ("body", "linked_task_ids"), "ctx": {"min_length": 1}}) == "Linked task ids: pick at least 1."
    assert m({"type": "too_long", "loc": ("body", "tray_ids"), "ctx": {"max_length": 50}}) == "Tray ids: pick at most 50."
    assert "valid date and time" in m({"type": "datetime_parsing", "loc": ("body", "occurred_at")})
