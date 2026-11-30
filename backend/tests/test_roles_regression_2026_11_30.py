"""Role checks from the 11/30/2026 staging regression.

1. The read-only viewer could add, change and delete records the server never
   checked a role for (subcontractors and suppliers, delays, safety events,
   quality issues, RFIs, coordination items, locations, drawings, specs), and
   a superintendent could change the company subcontractor list, a project's
   setup, and delete other people's records.
   Now: field records need a role that may write daily reports; the company
   lists and a project's floors, locations, drawings and specifications need
   an admin, project manager or project executive; a field record is deleted
   only by whoever logged it (or the author of the report it is filed on), an
   admin or a project manager.
3. With the per-project access switch off (watch only), a few older read
   checks still refused a superintendent on an unassigned project; they now
   follow the switch.
4. A superintendent could file an edit request on someone else's report, and
   approving it did nothing. Only the report's submitter may file one, and an
   old request from anyone else is refused at approval with a plain message.

Offline: reuses the fake database and routers of test_dr_role_read_only /
test_project_access_dr_routes (loaded from their files, not registered in
sys.modules). Users admin1, pm1, px1, super1, pe1, foreman1, viewer1 ... are
all assigned to project P1; dr1 is a draft and dr1s a submitted report by
super1 on P1.
"""
import asyncio
import importlib
import importlib.util
import os

import pytest
from fastapi import Depends, FastAPI, HTTPException
from fastapi.testclient import TestClient

import auth
from services import project_access as pa
from services import runtime_settings
from services import edit_permissions as ep

_HERE = os.path.dirname(os.path.abspath(__file__))
_spec = importlib.util.spec_from_file_location(
    "_roles_read_only_harness", os.path.join(_HERE, "test_dr_role_read_only.py"))
R = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(R)  # not added to sys.modules
D = R.D
P1, P2 = D.P1, D.P2

db = D.db  # the harness's fake database fixture

RECORDS_MESSAGE = auth.FIELD_RECORD_READ_ONLY_MESSAGE
EXTRA = R.EXTRA_ROUTERS + ["routers.vendors_router", "routers.projects_router"]


def _run(coro):
    return asyncio.run(coro)


def _app():
    from fastapi import APIRouter
    api = APIRouter(prefix="/api")
    for name in D.ROUTERS + EXTRA:
        api.include_router(importlib.import_module(name).router)
    app = FastAPI()
    app.add_exception_handler(auth.RoleReadOnlyError, auth.role_read_only_handler)
    app.include_router(api, dependencies=[Depends(pa.enforce_project_scope)])
    return app


@pytest.fixture
def client(db, monkeypatch):
    for name in EXTRA:
        mod = importlib.import_module(name)
        if hasattr(mod, "get_db"):
            monkeypatch.setattr(mod, "get_db", lambda: db)

    async def _audit(**kw):
        return None
    vr = importlib.import_module("routers.vendors_router")
    monkeypatch.setattr(vr, "write_audit", _audit)
    R._seed_report_records(db)
    db.delays.docs.append({"id": "dl-super", "tenant_id": D.A, "project_id": P1,
                           "description": "logged by super1", "reported_by": "super1",
                           "created_at": "2026-11-01"})
    db.subcontractors.docs.append({"id": "sub1", "tenant_id": D.A, "name": "Keystone",
                                   "kind": "subcontractor"})
    return TestClient(_app())


def _h(uid):
    return D._h(uid)


def _records_refusal(r, label):
    assert r.status_code == 403, (label, r.status_code, r.text[:200])
    assert r.json() == {"detail": RECORDS_MESSAGE, "code": "role_read_only"}, label


# ------------------------------------------------------------ role helpers
@pytest.mark.parametrize("role,manager", [
    ("admin", True), ("pm", True), ("px", True), ("PM ", True),
    ("super", False), ("pe", False), ("foreman", False), ("viewer", False),
    ("submittal_tech", False), ("scheduling_engineer", False), (None, False),
])
def test_manager_rule(role, manager):
    assert auth.role_is_manager(role) is manager
    ctx = {"tenant_id": "t", "user": {"id": "u", "role": role}}
    if manager:
        auth.ensure_manager(ctx)
    else:
        with pytest.raises(HTTPException) as e:
            auth.ensure_manager(ctx, "Only an admin or a project manager can change this.")
        assert e.value.status_code == 403
        assert e.value.detail == "Only an admin or a project manager can change this."


def test_field_record_and_viewer_rules():
    viewer = {"tenant_id": "t", "user": {"id": "u", "role": "viewer"}}
    sub_tech = {"tenant_id": "t", "user": {"id": "u", "role": "submittal_tech"}}
    sup = {"tenant_id": "t", "user": {"id": "u", "role": "super"}}
    for ctx in (viewer, sub_tech):
        with pytest.raises(auth.RoleReadOnlyError) as e:
            auth.ensure_field_record_writer(ctx)
        assert e.value.detail == RECORDS_MESSAGE
    auth.ensure_field_record_writer(sup)
    with pytest.raises(auth.RoleReadOnlyError):
        auth.ensure_not_read_only(viewer)
    auth.ensure_not_read_only(sub_tech)
    auth.ensure_not_read_only(sup)


# ------------------------------------------------- delete-own rule (unit)
def test_delete_rule_owner_report_author_and_managers(db):
    def ctx(uid, role):
        return {"tenant_id": D.A, "user": {"id": uid, "role": role}}

    rec = {"id": "x", "reported_by": "super1"}
    _run(ep.ensure_can_delete_field_record(ctx("super1", "super"), rec))
    _run(ep.ensure_can_delete_field_record(ctx("pm1", "pm"), rec))
    _run(ep.ensure_can_delete_field_record(ctx("admin1", "admin"), rec))
    with pytest.raises(HTTPException) as e:
        _run(ep.ensure_can_delete_field_record(ctx("pe1", "pe"), rec))
    assert e.value.status_code == 403
    assert e.value.detail == ep.FIELD_RECORD_DELETE_FORBIDDEN
    with pytest.raises(auth.RoleReadOnlyError):
        _run(ep.ensure_can_delete_field_record(ctx("viewer1", "viewer"), rec))
    # Other creator field names
    _run(ep.ensure_can_delete_field_record(ctx("pe1", "pe"), {"created_by": "pe1"}))
    _run(ep.ensure_can_delete_field_record(ctx("pe1", "pe"), {"created_by_user_id": "pe1"}))
    # The author of the report the record is filed on may remove it.
    db.daily_reports.docs.append({"id": "dr-pe", "tenant_id": D.A, "project_id": P1,
                                  "status": "draft", "prepared_by": "pe1"})
    _run(ep.ensure_can_delete_field_record(
        ctx("pe1", "pe"), {"reported_by": "super1", "daily_report_id": "dr-pe"}))
    # A record nobody is recorded against: managers only.
    with pytest.raises(HTTPException):
        _run(ep.ensure_can_delete_field_record(ctx("super1", "super"), {"id": "y"}))


# ---------------------------------------------- company lists (vendors)
def test_vendor_list_is_for_the_office(client, db):
    for uid in ("viewer1", "super1", "foreman1"):
        r = client.post("/api/subcontractors", json={"name": f"New {uid}"}, headers=_h(uid))
        assert r.status_code == 403, (uid, r.text[:200])
        assert r.json()["detail"] == ("Only an admin or a project manager can add or "
                                      "change subcontractors.")
        r = client.patch("/api/subcontractors/sub1", json={"notes": "x"}, headers=_h(uid))
        assert r.status_code == 403, (uid, r.text[:200])
        r = client.post("/api/suppliers", json={"name": f"Sup {uid}"}, headers=_h(uid))
        assert r.status_code == 403, (uid, r.text[:200])
        assert "suppliers" in r.json()["detail"]
    assert [d["name"] for d in db.subcontractors.docs] == ["Keystone"]
    for uid in ("pm1", "px1", "admin1"):
        r = client.post("/api/subcontractors", json={"name": f"New {uid}"}, headers=_h(uid))
        assert r.status_code == 200, (uid, r.text[:200])
    r = client.patch("/api/subcontractors/sub1", json={"notes": "ok"}, headers=_h("pm1"))
    assert r.status_code == 200, r.text[:200]
    # Reading stays open to everyone.
    assert client.get("/api/subcontractors", headers=_h("viewer1")).status_code == 200


# ---------------------------------------------- field records, not on a report
def test_viewer_cannot_add_unlinked_field_records(client, db):
    ev = {"project_id": P1, "date": "2026-11-02", "description": "x"}
    before = {n: len(getattr(db, n).docs) for n in
              ("delays", "safety_events", "qc_issues", "rfis", "coordination_events")}
    for url, body in [
        ("/api/delays", ev),
        ("/api/safety-events", ev),
        ("/api/qc-issues", ev),
        ("/api/rfis", {"project_id": P1, "subject": "s", "question": "q"}),
        ("/api/coordination-events", {
            "project_id": P1, "occurred_at": "2026-11-01T10:00:00Z", "channel": "email",
            "direction": "inbound", "other_party_name": "Owner", "topic": "other",
            "summary": "call"}),
    ]:
        for uid in ("viewer1", "submittal_tech1"):
            _records_refusal(client.post(url, json=body, headers=_h(uid)), (uid, url))
    after = {n: len(getattr(db, n).docs) for n in before}
    assert after == before


def test_viewer_cannot_change_or_delete_unlinked_delay(client, db):
    _records_refusal(client.patch("/api/delays/dl-free", json={"description": "x"},
                                  headers=_h("viewer1")), "patch")
    _records_refusal(client.delete("/api/delays/dl-free", headers=_h("viewer1")), "delete")
    _records_refusal(client.delete("/api/crud/delays/dl-free", headers=_h("viewer1")),
                     "crud delete")
    _records_refusal(client.patch("/api/crud/rfis/none", json={"subject": "x"},
                                  headers=_h("viewer1")), "crud rfi patch")
    assert any(d["id"] == "dl-free" for d in db.delays.docs)


def test_super_cannot_delete_someone_elses_delay(client, db):
    # pe (treated like a superintendent) did not log dl-super.
    r = client.delete("/api/delays/dl-super", headers=_h("pe1"))
    assert r.status_code == 403, r.text[:200]
    assert r.json()["detail"] == ep.FIELD_RECORD_DELETE_FORBIDDEN
    r = client.delete("/api/crud/delays/dl-super", headers=_h("pe1"))
    assert r.status_code == 403, r.text[:200]
    assert any(d["id"] == "dl-super" for d in db.delays.docs)


def test_super_can_delete_own_delay_through_generic_delete(client, db):
    r = client.delete("/api/crud/delays/dl-super", headers=_h("super1"))
    assert r.status_code == 200, r.text[:200]
    assert not any(d["id"] == "dl-super" for d in db.delays.docs)


# ---------------------------------------------- project setup
def test_project_setup_is_for_the_office(client, db):
    db.floors.docs.append({"id": "fl1", "tenant_id": D.A, "project_id": P1,
                           "floor_number": 1, "floor_name": "One"})
    db.locations.docs.append({"id": "loc1", "tenant_id": D.A, "project_id": P1,
                              "floor_id": "fl1", "code": "101", "name": "Room"})
    loc = {"project_id": P1, "floor_id": "fl1", "code": "102", "name": "Room 2"}
    for uid in ("viewer1", "super1", "foreman1"):
        for method, url, body in [
            ("post", "/api/floors", {"project_id": P1, "floor_number": 2, "floor_name": "Two"}),
            ("post", "/api/locations", loc),
            ("patch", "/api/locations/loc1", loc),
            ("patch", "/api/crud/locations/loc1", {"name": "x"}),
            ("delete", "/api/crud/locations/loc1", None),
            ("post", "/api/drawings", {"project_id": P1, "sheet_number": "A1", "title": "t"}),
            ("post", "/api/specs", {"project_id": P1, "name": "s"}),
        ]:
            kw = {"json": body} if body is not None else {}
            r = getattr(client, method)(url, headers=_h(uid), **kw)
            assert r.status_code == 403, (uid, url, r.status_code, r.text[:200])
            assert r.json()["detail"].startswith("Only an admin or a project manager"), url
    assert len(db.locations.docs) == 1 and len(db.floors.docs) == 1
    r = client.post("/api/drawings", json={"project_id": P1, "sheet_number": "A1",
                                           "title": "t"}, headers=_h("pm1"))
    assert r.status_code == 200, r.text[:200]
    r = client.post("/api/locations", json=loc, headers=_h("pm1"))
    assert r.status_code == 200, r.text[:200]


def test_viewer_cannot_change_resources_through_generic_edit(client, db):
    db.crews.docs.append({"id": "cr1", "tenant_id": D.A, "name": "Crew"})
    _records_refusal(client.patch("/api/crud/crews/cr1", json={"name": "x"},
                                  headers=_h("viewer1")), "crew patch")
    _records_refusal(client.delete("/api/crud/crews/cr1", headers=_h("viewer1")),
                     "crew delete")


# ---------------------------------------------- edit requests
def test_edit_request_only_by_the_report_submitter(client, db):
    body = {"daily_report_id": "dr1s", "event_type": "activity", "event_id": "act-none",
            "reason": "fix the crew count please"}
    r = client.post("/api/edit-requests", json=body, headers=_h("foreman1"))
    assert r.status_code == 403, r.text[:200]
    assert r.json()["detail"].startswith(
        "Only the person who submitted this report can ask to edit it.")
    # The submitter gets past the check (the event itself is not on the
    # report here, so the next check answers 404).
    r = client.post("/api/edit-requests", json=body, headers=_h("super1"))
    assert r.status_code == 404, r.text[:200]


def test_old_request_from_someone_else_refused_at_approval(client, db):
    db.edit_requests.docs.append({
        "id": "er-other", "tenant_id": D.A, "project_id": P1, "daily_report_id": "dr1s",
        "event_type": "activity", "event_id": "x", "requested_by": "foreman1",
        "requested_at": "2026-11-01", "reason": "fix the count please", "status": "pending"})
    r = client.post("/api/edit-requests/er-other/approve", json={}, headers=_h("pm1"))
    assert r.status_code == 409, r.text[:200]
    assert "did not submit the report" in r.json()["detail"]
    assert next(d for d in db.edit_requests.docs if d["id"] == "er-other")["status"] == "pending"
    # The submitter's own request is approved as before.
    r = client.post("/api/edit-requests/er1/approve", json={}, headers=_h("pm1"))
    assert r.status_code == 200, r.text[:200]


# ---------------------------------------------- watch-only switch
def test_older_read_checks_follow_the_switch(db, monkeypatch):
    ctx = {"tenant_id": D.A, "user": {"id": "super1", "role": "super",
                                      "email": "super1@example.com"}}
    assert _run(pa.older_read_check_allows(ctx, P2, assigned=True)) is True
    # switch off: allowed and recorded
    assert _run(pa.older_read_check_allows(ctx, P2, assigned=False, route="/x")) is True
    rows = [r for r in db.project_access_watch.docs if r["user_id"] == "super1"]
    assert rows and rows[0]["project_id"] == P2 and rows[0]["route"] == "/x"
    # switch on: refused
    monkeypatch.setenv("FF_PROJECT_ACCESS", "1")
    runtime_settings.reset_cache_for_tests()
    assert _run(pa.older_read_check_allows(ctx, P2, assigned=False)) is False


def test_ai_flagged_photos_panel_follows_the_switch(client, db, monkeypatch):
    # super1 is not assigned to P2.
    r = client.get(f"/api/projects/{P2}/photos-flagged-by-ai", headers=_h("super1"))
    assert r.status_code == 200, r.text[:200]
    monkeypatch.setenv("FF_PROJECT_ACCESS", "1")
    runtime_settings.reset_cache_for_tests()
    r = client.get(f"/api/projects/{P2}/photos-flagged-by-ai", headers=_h("super1"))
    assert r.status_code == 404


# ------------------------------------------- review follow-ups (11/30/2026)
def test_request_filed_by_a_manager_can_still_be_approved(client, db):
    # A project manager can already edit any report; approving their request
    # is harmless and must not get the "did not submit" refusal.
    db.edit_requests.docs.append({
        "id": "er-pm", "tenant_id": D.A, "project_id": P1, "daily_report_id": "dr1s",
        "event_type": "activity", "event_id": "x", "requested_by": "pm1",
        "requested_at": "2026-11-01", "reason": "fix the count please", "status": "pending"})
    r = client.post("/api/edit-requests/er-pm/approve", json={}, headers=_h("admin1"))
    assert r.status_code == 200, r.text[:200]


def test_viewer_cannot_create_resources(db, monkeypatch):
    from fastapi import APIRouter
    rr = importlib.import_module("routers.resources_router")
    monkeypatch.setattr(rr, "get_db", lambda: db)
    api = APIRouter(prefix="/api")
    api.include_router(rr.router)
    app = FastAPI()
    app.add_exception_handler(auth.RoleReadOnlyError, auth.role_read_only_handler)
    app.include_router(api)
    c = TestClient(app)
    for path, body in [("/api/crews", {"crew_code": "C1", "name": "Crew", "trade": "general"}),
                       ("/api/equipment", {"asset_tag": "L1", "type": "lift"}),
                       ("/api/people", {"first_name": "A", "last_name": "B"}),
                       ("/api/certifications", {"person_id": "p", "certification_type": "osha",
                                                  "issued_date": "2026-01-01"})]:
        _records_refusal(c.post(path, json=body, headers=_h("viewer1")), path)


def test_assistant_floor_and_location_tools_are_for_the_office():
    ct = importlib.import_module("services.copilot_tools")
    for role in ("super", "pe", "foreman"):
        for tool, args in [("create_floor", {}), ("create_location", {}),
                           ("update_entity", {"entity_type": "location", "id": "l",
                                              "fields": {"name": "x"}}),
                           ("delete_entity", {"entity_type": "floor", "id": "f"})]:
            msg = ct._role_refusal(tool, args, role)
            assert msg and "only an admin or a project manager" in msg, (role, tool)
    for role in ("admin", "pm", "px"):
        assert ct._role_refusal("create_floor", {}, role) is None
    # A superintendent keeps the field tools.
    assert ct._role_refusal("create_delay", {}, "super") is None


def test_assistant_delete_follows_the_delete_own_rule(db, monkeypatch):
    ct = importlib.import_module("services.copilot_tools")
    monkeypatch.setattr(ct, "get_db", lambda: db)
    db.delays.docs.append({"id": "dl-own", "tenant_id": D.A, "project_id": P1,
                           "reported_by": "super1"})

    def ctx(uid, role):
        return {"tenant_id": D.A, "user": {"id": uid, "role": role}}
    assert _run(ct._delete_own_refusal(ctx("super1", "super"), "delay", "delays", "dl-own")) is None
    assert _run(ct._delete_own_refusal(ctx("pm1", "pm"), "delay", "delays", "dl-own")) is None
    refused = _run(ct._delete_own_refusal(ctx("pe1", "pe"), "delay", "delays", "dl-own"))
    assert refused and refused["error"].startswith("Not done: Only the person who logged this")
    # Not a field record: no extra rule here.
    assert _run(ct._delete_own_refusal(ctx("pe1", "pe"), "crew", "crews", "c")) is None
