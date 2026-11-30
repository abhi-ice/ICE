"""Field issues, change orders, deliveries and submittals: fixes from the
11/30/2026 staging regression.

  * a deleted field issue no longer breaks the project's Field issues list;
  * field issues are created without the "category" the form used to send
    (the server model stays strict), and the list carries owner names;
  * change orders: blank amounts are 0, a description is required, amounts
    are read back as amount_usd / time_extension_days, an emptied amount
    saved through the generic edit no longer breaks the list;
  * deleted deliveries and change orders are left out of lists and of the
    dashboard's pending deliveries count;
  * deliveries logged on a daily report dated today or earlier are saved as
    received; older "scheduled" ones are read as received; a status a person
    picks is kept;
  * approved / closed submittals are never "urgent";
  * role checks: viewer read-only; change orders admin / project manager
    only; superintendents may log field issues.

The real routers run in a small FastAPI app on the in-memory fake database
from test_project_access_foundation.
"""
import importlib
from datetime import date, timedelta

import pytest
from fastapi import APIRouter, FastAPI, Depends
from fastapi.testclient import TestClient

import audit
import auth
from services import project_access as pa
from services import runtime_settings
from services.delivery_status import effective_status, initial_status, is_pending
from services.submittal_sla import compute_urgency_flag, is_urgent

from test_project_access_foundation import DB, _seed, _token, A, P1

ROUTER_MODULES = [
    "routers.docs_router", "routers.iter5_router", "routers.iter8_router",
    "routers.iter4_router", "routers.system_router",
]
PATCH_DB = ["auth", "services.project_access", "services.project_scope",
            "services.edit_permissions", "services.dr_activity_linkage",
            "services.gating_entities"] + ROUTER_MODULES

TODAY = date.today()
PAST = (TODAY - timedelta(days=5)).isoformat()
FUTURE = (TODAY + timedelta(days=30)).isoformat()


def _world(db):
    db.tasks.docs.append({"id": "t1", "tenant_id": A, "project_id": P1,
                          "activity_code": "A100", "description": "Task"})
    db.daily_reports.docs.append({"id": "dr1", "tenant_id": A, "project_id": P1,
                                  "report_date": PAST, "status": "draft",
                                  "prepared_by": "super1"})
    # Field issues: one open, one deleted by the generic delete (the row
    # that broke staging RB-3), one with a priority the old form allowed.
    db.work_items.docs += [
        {"id": "wi-open", "tenant_id": A, "project_id": P1, "title": "Open one",
         "description": "x", "status": "open", "priority": "normal",
         "opened_by": "pm1", "owned_by": "pm1",
         "opened_at": "2026-11-02T00:00:00+00:00", "created_at": "2026-11-02T00:00:00+00:00"},
        {"id": "wi-del", "tenant_id": A, "project_id": P1, "title": "Deleted",
         "description": "x", "status": "deleted",
         "opened_at": "2026-11-01T00:00:00+00:00", "created_at": "2026-11-01T00:00:00+00:00"},
        {"id": "wi-odd", "tenant_id": A, "project_id": P1, "title": "Odd priority",
         "description": "x", "status": "open", "priority": None,
         "opened_by": "ghost-user", "owned_by": "ghost-user",
         "opened_at": "2026-11-03T00:00:00+00:00", "created_at": "2026-11-03T00:00:00+00:00"},
    ]
    db.change_orders.docs += [
        {"id": "co1", "tenant_id": A, "project_id": P1, "co_number": "CO-0001",
         "title": "Seeded", "description": "x", "type": "additive",
         "amount_usd": 12500, "time_extension_days": 2, "status": "proposed",
         "proposed_at": "2026-11-01T00:00:00+00:00", "created_at": "2026-11-01T00:00:00+00:00"},
        {"id": "co-del", "tenant_id": A, "project_id": P1, "co_number": "CO-0002",
         "title": "Deleted", "description": "x", "type": "additive",
         "amount_usd": 1, "time_extension_days": 0, "status": "deleted",
         "proposed_at": "2026-11-01T00:00:00+00:00", "created_at": "2026-11-01T00:00:00+00:00"},
    ]
    db.deliveries.docs += [
        # older report delivery, saved "scheduled" before the fix
        {"id": "dl-old", "tenant_id": A, "project_id": P1, "vendor": "V",
         "description": "d", "delivery_date": PAST, "daily_report_id": "dr1",
         "status": "scheduled", "linked_task_ids": ["t1"]},
        # an expected load logged on the Deliveries page
        {"id": "dl-future", "tenant_id": A, "project_id": P1, "vendor": "V",
         "description": "d", "delivery_date": FUTURE, "status": "scheduled",
         "linked_task_ids": ["t1"]},
        # deleted with the generic delete
        {"id": "dl-del", "tenant_id": A, "project_id": P1, "vendor": "V",
         "description": "d", "delivery_date": FUTURE, "status": "deleted",
         "linked_task_ids": ["t1"]},
    ]


@pytest.fixture
def db(monkeypatch):
    d = DB()
    _seed(d)
    _world(d)
    for name in PATCH_DB:
        mod = importlib.import_module(name)
        if hasattr(mod, "get_db"):
            monkeypatch.setattr(mod, "get_db", lambda: d)
    monkeypatch.setattr(auth, "_attempt_indexes_ready", False)

    async def _audit(**kw):
        d.audit_log.docs.append({"op": kw.get("op")})
    monkeypatch.setattr(audit, "write_audit", _audit)
    for name in ROUTER_MODULES:
        mod = importlib.import_module(name)
        if hasattr(mod, "write_audit"):
            monkeypatch.setattr(mod, "write_audit", _audit)
    monkeypatch.delenv("FF_PROJECT_ACCESS", raising=False)
    runtime_settings.reset_cache_for_tests()
    yield d
    runtime_settings.reset_cache_for_tests()


def _app():
    api = APIRouter(prefix="/api")
    for name in ROUTER_MODULES:
        api.include_router(importlib.import_module(name).router)
    app = FastAPI()
    app.include_router(api, dependencies=[Depends(pa.enforce_project_scope)])
    app.add_exception_handler(auth.RoleReadOnlyError, auth.role_read_only_handler)
    return TestClient(app, raise_server_exceptions=False)


def _h(uid):
    return {"Authorization": f"Bearer {_token(uid)}"}


# ------------------------------------------------------------ field issues
def test_deleted_field_issue_does_not_break_the_list(db):
    c = _app()
    r = c.get(f"/api/projects/{P1}/work-items", headers=_h("admin1"))
    assert r.status_code == 200, r.text
    ids = [w["id"] for w in r.json()]
    assert "wi-del" not in ids
    assert set(ids) == {"wi-open", "wi-odd"}
    # asking for deleted ones explicitly returns nothing (not a server error)
    r = c.get(f"/api/projects/{P1}/work-items?status_filter=deleted", headers=_h("admin1"))
    assert r.status_code == 200 and r.json() == []


def test_field_issue_owner_names(db):
    c = _app()
    rows = {w["id"]: w for w in c.get(f"/api/projects/{P1}/work-items",
                                      headers=_h("admin1")).json()}
    assert rows["wi-open"]["owned_by_name"] == "Pm1"
    assert rows["wi-open"]["opened_by_name"] == "Pm1"
    # an unknown user id gives no name; the screen falls back to its own text
    assert rows["wi-odd"]["owned_by_name"] is None
    # a blank stored priority reads as normal instead of failing the list
    assert rows["wi-odd"]["priority"] == "normal"


def test_field_issue_create_without_category(db):
    c = _app()
    body = {"project_id": P1, "title": "Reg punch item",
            "description": "Touch-up paint at door 104", "priority": "normal"}
    r = c.post("/api/work-items", headers=_h("admin1"), json=body)
    assert r.status_code == 200, r.text
    assert r.json()["owned_by"] == "admin1"
    # the server model stays strict
    r = c.post("/api/work-items", headers=_h("admin1"), json={**body, "category": None})
    assert r.status_code == 422


@pytest.mark.parametrize("uid,ok", [
    ("super1", True), ("foreman1", True), ("pm1", True),
    ("viewer1", False), ("submittal_tech1", False), ("scheduling_engineer1", False),
])
def test_field_issue_roles(db, uid, ok):
    c = _app()
    r = c.post("/api/work-items", headers=_h(uid),
               json={"project_id": P1, "title": "t", "description": "d"})
    if ok:
        assert r.status_code == 200, r.text
    else:
        assert r.status_code == 403
        assert r.json()["code"] == "role_read_only"
        assert "field issues" in r.json()["detail"]
    # generic edit and delete follow the same rule
    r = c.patch("/api/crud/work-items/wi-open", headers=_h(uid), json={"title": "x"})
    assert (r.status_code == 200) == ok, r.text
    r = c.patch("/api/work-items/wi-open", headers=_h(uid), json={"status": "in_progress"})
    assert (r.status_code == 200) == ok, r.text
    # Deleting: only whoever logged it, an admin or a project manager
    # (the field-record delete rule). wi-open was logged by pm1.
    r = c.delete("/api/crud/work-items/wi-open", headers=_h(uid))
    may_delete_others = uid in ("pm1",)
    assert (r.status_code == 200) == may_delete_others, r.text
    if not may_delete_others:
        assert next(w for w in db.work_items.docs if w["id"] == "wi-open")["status"] != "deleted"
    if ok and not may_delete_others:
        # ...but a superintendent or foreman may delete one they logged themselves.
        mine = c.post("/api/work-items", headers=_h(uid),
                      json={"project_id": P1, "title": "mine", "description": "d"}).json()["id"]
        r = c.delete(f"/api/crud/work-items/{mine}", headers=_h(uid))
        assert r.status_code == 200, r.text


def test_deleting_a_field_issue_keeps_the_list_working(db):
    c = _app()
    assert c.delete("/api/crud/work-items/wi-open", headers=_h("pm1")).status_code == 200
    r = c.get(f"/api/projects/{P1}/work-items", headers=_h("viewer1"))
    assert r.status_code == 200
    assert [w["id"] for w in r.json()] == ["wi-odd"]


# ------------------------------------------------------------ change orders
def test_change_order_create_and_amounts(db):
    c = _app()
    r = c.post("/api/change-orders", headers=_h("pm1"), json={
        "project_id": P1, "title": "Reg test CO", "description": "Extra blocking",
        "amount_usd": 12500.5, "time_extension_days": 3})
    assert r.status_code == 200, r.text
    assert r.json()["amount_usd"] == 12500.5 and r.json()["time_extension_days"] == 3
    # empty number boxes arrive as null and mean 0
    r = c.post("/api/change-orders", headers=_h("admin1"), json={
        "project_id": P1, "title": "No money", "description": "d",
        "amount_usd": None, "time_extension_days": None})
    assert r.status_code == 200, r.text
    assert r.json()["amount_usd"] == 0 and r.json()["time_extension_days"] == 0
    # description is required, and blank is not enough
    for desc in (None, "", "   "):
        r = c.post("/api/change-orders", headers=_h("pm1"), json={
            "project_id": P1, "title": "t", "description": desc})
        assert r.status_code == 422, desc
    # the old form's field names are still refused (server stays strict)
    r = c.post("/api/change-orders", headers=_h("pm1"), json={
        "project_id": P1, "title": "t", "description": "d", "cost_delta_usd": 1})
    assert r.status_code == 422


def test_change_order_list_skips_deleted_and_survives_blank_amounts(db):
    c = _app()
    assert c.patch("/api/crud/change-orders/co1", headers=_h("pm1"),
                   json={"amount_usd": None}).status_code == 200
    r = c.get(f"/api/projects/{P1}/change-orders", headers=_h("viewer1"))
    assert r.status_code == 200, r.text
    rows = r.json()
    assert [x["id"] for x in rows] == ["co1"]
    assert rows[0]["amount_usd"] == 0 and rows[0]["time_extension_days"] == 2


@pytest.mark.parametrize("uid,ok", [
    ("admin1", True), ("pm1", True), ("px1", True),
    ("super1", False), ("foreman1", False), ("viewer1", False), ("pe1", False),
])
def test_change_order_roles(db, uid, ok):
    c = _app()
    r = c.post("/api/change-orders", headers=_h(uid), json={
        "project_id": P1, "title": "Viewer CO", "description": "d", "amount_usd": 999999})
    assert (r.status_code == 200) == ok, r.text
    if not ok:
        assert r.status_code == 403 and r.json()["code"] == "role_read_only"
    r = c.patch("/api/crud/change-orders/co1", headers=_h(uid), json={"title": "x"})
    assert (r.status_code == 200) == ok
    r = c.delete("/api/crud/change-orders/co1", headers=_h(uid))
    assert (r.status_code == 200) == ok
    # everyone may read
    assert c.get(f"/api/projects/{P1}/change-orders", headers=_h(uid)).status_code == 200


# ------------------------------------------------------------ deliveries
def test_delivery_list_skips_deleted_and_reads_old_report_rows_as_received(db):
    c = _app()
    r = c.get(f"/api/projects/{P1}/deliveries", headers=_h("viewer1"))
    assert r.status_code == 200
    rows = {d["id"]: d for d in r.json()}
    assert "dl-del" not in rows
    assert rows["dl-old"]["status"] == "received"
    assert rows["dl-future"]["status"] == "scheduled"
    # the stored row is not rewritten
    assert next(d for d in db.deliveries.docs if d["id"] == "dl-old")["status"] == "scheduled"


def test_delivery_created_on_a_report_is_received(db):
    c = _app()
    base = {"project_id": P1, "vendor": "Harbor Steel", "description": "Beams",
            "daily_report_id": "dr1", "linked_task_ids": ["t1"]}
    r = c.post("/api/deliveries", headers=_h("super1"), json={**base, "delivery_date": PAST})
    assert r.status_code == 200, r.text
    assert r.json()["status"] == "received" and not r.json()["status_confirmed"]
    # a future date on a report is an expected load
    r = c.post("/api/deliveries", headers=_h("super1"), json={**base, "delivery_date": FUTURE})
    assert r.json()["status"] == "scheduled"
    # a status the person picked is kept
    r = c.post("/api/deliveries", headers=_h("super1"),
               json={**base, "delivery_date": PAST, "status": "delayed"})
    assert r.json()["status"] == "delayed" and r.json()["status_confirmed"]
    # not on a report: scheduled
    r = c.post("/api/deliveries", headers=_h("pm1"), json={
        "project_id": P1, "vendor": "V", "description": "d", "delivery_date": PAST,
        "linked_task_ids": ["t1"]})
    assert r.json()["status"] == "scheduled"


def test_delivery_status_edit(db):
    c = _app()
    r = c.patch("/api/crud/deliveries/dl-old", headers=_h("pm1"), json={"status": "scheduled"})
    assert r.status_code == 200, r.text
    # picked by hand: kept as scheduled, not re-read as received
    rows = {d["id"]: d for d in c.get(f"/api/projects/{P1}/deliveries",
                                      headers=_h("pm1")).json()}
    assert rows["dl-old"]["status"] == "scheduled"
    r = c.patch("/api/crud/deliveries/dl-future", headers=_h("pm1"), json={"status": "arrived?"})
    assert r.status_code == 400
    r = c.patch("/api/crud/deliveries/dl-future", headers=_h("viewer1"), json={"status": "received"})
    assert r.status_code == 403
    r = c.post("/api/deliveries", headers=_h("viewer1"), json={
        "project_id": P1, "vendor": "V", "description": "d", "delivery_date": PAST,
        "linked_task_ids": ["t1"]})
    assert r.status_code == 403


def test_dashboard_pending_deliveries(db):
    c = _app()
    r = c.get(f"/api/dashboard/summary?project_id={P1}", headers=_h("admin1"))
    assert r.status_code == 200, r.text
    # dl-old arrived (report row, past date), dl-del is deleted: only the
    # future expected load is pending
    assert r.json()["pending_deliveries"] == 1
    # deleted field issues are not counted as open
    assert r.json()["open_work_items"] == 2


def test_delivery_status_rules():
    today = TODAY.isoformat()
    assert initial_status({"daily_report_id": "x", "delivery_date": PAST}, today) == "received"
    assert initial_status({"daily_report_id": "x", "delivery_date": today}, today) == "received"
    assert initial_status({"daily_report_id": "x"}, today) == "received"
    assert initial_status({"daily_report_id": "x", "delivery_date": FUTURE}, today) == "scheduled"
    assert initial_status({"delivery_date": PAST}, today) == "scheduled"
    assert initial_status({"daily_report_id": "x", "status": "cancelled"}, today) == "cancelled"
    voice = {"daily_report_id": "x", "status": "scheduled", "source": "voice_intake"}
    assert effective_status(voice, today) == "scheduled"
    confirmed = {"daily_report_id": "x", "status": "scheduled", "status_confirmed": True,
                 "delivery_date": PAST}
    assert effective_status(confirmed, today) == "scheduled"
    for st in ("received", "delivered", "rejected", "cancelled", "deleted"):
        assert not is_pending({"status": st}, today)
    assert is_pending({"status": "delayed"}, today)


# ------------------------------------------------------------ submittals
def test_finished_submittals_are_never_urgent():
    late = {"due_date_iso": "2026-08-01", "must_approve_by_iso": "2026-07-06"}
    assert compute_urgency_flag(**late) is True
    assert compute_urgency_flag(**late, status="in_review") is True
    for st in ("approved", "approved_as_noted", "rejected", "closed"):
        assert compute_urgency_flag(**late, status=st) is False
        assert is_urgent({"status": st, "urgency_flag": True}) is False
    assert is_urgent({"status": "in_review", "urgency_flag": True}) is True
    assert is_urgent({"status": "in_review", "urgency_flag": True,
                      "superseded_by": "s2"}) is False


def test_submittal_list_clears_stale_urgent_flags(db):
    db.submittals.docs += [
        {"id": "s1", "tenant_id": A, "project_id": P1, "submittal_number": "S-001",
         "title": "Doors", "status": "approved", "urgency_flag": True,
         "created_at": "2026-11-01T00:00:00+00:00"},
        {"id": "s2", "tenant_id": A, "project_id": P1, "submittal_number": "S-002",
         "title": "Glass", "status": "in_review", "urgency_flag": True,
         "created_at": "2026-11-01T00:00:00+00:00"},
    ]
    c = _app()
    r = c.get(f"/api/projects/{P1}/submittals", headers=_h("admin1"))
    assert r.status_code == 200, r.text
    flags = {s["id"]: s["urgency_flag"] for s in r.json()}
    assert flags == {"s1": False, "s2": True}
