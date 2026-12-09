"""Submitted and approved reports follow one rule on every route (12/08/2026).

Since 12/07/2026 the author of a daily report may change their own
submitted or approved report at any time, with a reason; the report stays
approved. The 12/08/2026 regression run found the gaps closed here:

1. Report-level fields (daily notes, weather typed in or filled in
   automatically) and crew sign-ins were locked for everyone (409). They now
   follow the activity-edit rule: the author, an admin or a project manager
   with a reason (10-500 characters); the report keeps status, approved_by
   and approved_at; the audit entry carries the reason. Others get 403.
   Report delete, author hand-off and refresh-grid stay locked.
2. Side routes skipped the rule (generic /crud edit and delete, photo
   removal, photo pins, the older photo upload and attendance routes, the
   is_supplement flag on new delays / safety / quality / deliveries, the
   photo quick safety event, plain photo create). Another superintendent is
   now refused on every one; a delete needs a reason. Closing out an open
   item stays open to any field writer.
3. Every post-submit audit entry carries exactly the reason given with that
   request (activity rows used to lose it; event entries held the previous
   edit's reason).
4. A photo caption on a locked report needs the reason (422 without).
6. "Changed after approval": the report context tells an admin, a project
   manager or the author how often an approved report was changed after
   approval, when, by whom and why; other users do not get it.

12/09/2026: the author-only part is gone. Every role that may write daily
reports (admin, pm, px, super, pe, foreman) may change any submitted or
approved report on its project, with the same reason rule; read-only roles
are still refused (403). The tests below say "another superintendent" where
that used to be refused and now succeeds.

Offline: the in-memory fake database and real-router harness of
test_dr_report_ownership (loaded from its file).
"""
import asyncio
import importlib
import importlib.util
import os
from datetime import datetime, timedelta, timezone

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

from services import edit_permissions as ep

_HERE = os.path.dirname(os.path.abspath(__file__))
_spec = importlib.util.spec_from_file_location(
    "_own_harness_locked_everywhere", os.path.join(_HERE, "test_dr_report_ownership.py"))
O = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(O)

A, P1 = O.A, O.P1
db = O.db
REASON = "fixing a wrong entry today"
APPROVED_AT = "2026-11-03T20:00:00.000000+00:00"

MORE_ROUTERS = ["routers.iter8_router", "routers.iter3_router", "routers.docs_router"]
AUDITED_MODULES = O.D.ROUTERS + O.EXTRA_ROUTERS + MORE_ROUTERS + ["audit"]


base_world = O.world


@pytest.fixture
def world(base_world, monkeypatch):
    d = base_world
    for name in MORE_ROUTERS:
        mod = importlib.import_module(name)
        if hasattr(mod, "get_db"):
            monkeypatch.setattr(mod, "get_db", lambda: d)
    from services import post_approval_changes as pac  # noqa: F401

    clock = {"n": 0}

    async def _audit(**kw):
        clock["n"] += 1
        created = (datetime(2026, 12, 8, 12, 0, tzinfo=timezone.utc)
                   + timedelta(seconds=clock["n"])).isoformat(timespec="microseconds")
        entry = {"id": f"au{clock['n']}", "tenant_id": kw.get("tenant_id"),
                 "table_name": kw.get("table_name"), "op": kw.get("op"),
                 "record_id": kw.get("record_id"), "before_data": kw.get("before"),
                 "after_data": kw.get("after"), "actor_id": kw.get("actor_id"),
                 "created_at": created}
        d.audit_log.docs.append(entry)
        return entry
    for name in AUDITED_MODULES:
        mod = importlib.import_module(name)
        if hasattr(mod, "write_audit"):
            monkeypatch.setattr(mod, "write_audit", _audit)

    async def _noop(*a, **k):
        return None
    from services import cpm, task_status
    monkeypatch.setattr(cpm, "auto_recompute_after_event", _noop)
    monkeypatch.setattr(task_status, "compute_and_persist_status", _noop)

    # Today's draft of each other field writer (a supplement's container).
    for uid in ("super2", "foreman1"):
        d.daily_reports.docs.append({
            "id": f"drToday-{uid}", "tenant_id": A, "project_id": P1,
            "report_date": "2026-11-07", "status": "draft", "prepared_by": uid,
            "created_at": "2026-11-07T00:00:00+00:00"})
    rep = next(x for x in d.daily_reports.docs if x["id"] == "drAp")
    rep.update({"approved_by": "pm1", "approved_at": APPROVED_AT,
                "notes": "original", "weather_conditions": "sun"})
    base = {"tenant_id": A, "project_id": P1, "daily_report_id": "drAp",
            "created_at": "2026-11-03T10:00:00+00:00"}
    d.delays.docs.append({**base, "id": "dlAp", "description": "rain", "status": "open",
                          "date": "2026-11-03", "reported_by": "super1",
                          "linked_task_ids": [], "per_task_impacts": []})
    d.safety_events.docs.append({**base, "id": "seAp", "description": "trip",
                                 "severity": "minor", "event_type": "near_miss",
                                 "status": "open", "reported_by": "super1"})
    d.deliveries.docs.append({**base, "id": "dvAp", "vendor": "V", "status": "expected",
                              "delivery_date": "2026-11-03"})
    pbase = {**base, "storage_path": f"ice-schedule-ops/photos/{A}/a.jpg",
             "captured_at": "2026-11-03T10:00:00+00:00", "captured_by": "super1"}
    d.photos.docs.append({**pbase, "id": "phAp", "caption": "slab", "tray_photo_id": "trAp"})
    d.photos.docs.append({**pbase, "id": "phAp2", "caption": "wall"})
    d.photo_tray.docs.append({"id": "trAp", "tenant_id": A, "project_id": P1,
                              "status": "partially_tagged"})
    d.daily_presence.docs.append({"id": "prAp", "tenant_id": A, "daily_report_id": "drAp",
                                  "project_id": P1, "trade": "Electric", "headcount": 2,
                                  "hours_per_person": 8, "created_at": "2026-11-03"})
    d.daily_report_attendance.docs.append({"id": "atAp", "tenant_id": A,
                                           "daily_report_id": "drAp", "name": "Pat"})
    # Activity rows have no tenant_id of their own (reached through the report).
    d.daily_report_activities.docs.append({"id": "rowAp", "daily_report_id": "drAp",
                                           "activity_code": "A1", "position": 0,
                                           "schedule_activity_id": "t-gone",
                                           "activity_description": "One",
                                           "notes": "old"})
    return d


@pytest.fixture
def client(world):
    app = O._app()
    from fastapi import APIRouter, Depends
    from services import project_access as pa
    api = APIRouter(prefix="/api")
    for name in MORE_ROUTERS:
        api.include_router(importlib.import_module(name).router)
    app.include_router(api, dependencies=[Depends(pa.enforce_project_scope)])
    return TestClient(app)


def _h(uid):
    return O._h(uid)


def _report(db, rid="drAp"):
    return next(x for x in db.daily_reports.docs if x["id"] == rid)


def _doc(coll, rid):
    return next((x for x in coll.docs if x["id"] == rid), None)


def _audits(db, op):
    return [a for a in db.audit_log.docs if a.get("op") == op]


def _still_approved(db):
    rep = _report(db)
    assert rep["status"] == "approved"
    assert rep["approved_by"] == "pm1" and rep["approved_at"] == APPROVED_AT


def _forbidden(r, label=""):
    assert r.status_code == 403, (label, r.status_code, r.text[:300])


# ---------------------------------------------------------------- unit
def test_reason_text_rules():
    assert ep.check_reason_text("  a good reason  ") == "a good reason"
    for bad in (None, "", "   ", "short"):
        with pytest.raises(HTTPException) as e:
            ep.check_reason_text(bad)
        assert e.value.status_code == 422
    with pytest.raises(HTTPException) as e:
        ep.check_reason_text("x" * 501)
    assert e.value.status_code == 422 and "500" in e.value.detail
    assert ep.check_reason_text(None, fallback="status-only") == "status-only"
    with pytest.raises(HTTPException) as e:
        ep.check_reason_text("", action="delete")
    assert "removing" in e.value.detail


# ---------------------------------------------------------------- 1. report fields
@pytest.mark.parametrize("body", [{"notes": "corrected notes"},
                                  {"weather_conditions": "rain", "weather_temp_high_f": 60}])
def test_author_changes_report_fields_with_reason(client, db, body):
    r = client.patch("/api/daily-reports/drAp", json=body, headers=_h("super1"))
    assert r.status_code == 422, r.text[:200]
    r = client.patch("/api/daily-reports/drAp", json={**body, "edit_reason": "too short"},
                     headers=_h("super1"))
    assert r.status_code == 422
    r = client.patch("/api/daily-reports/drAp", json={**body, "edit_reason": "x" * 501},
                     headers=_h("super1"))
    assert r.status_code == 422
    r = client.patch("/api/daily-reports/drAp", json={**body, "edit_reason": REASON},
                     headers=_h("super1"))
    assert r.status_code == 200, r.text[:300]
    rep = _report(db)
    for k, v in body.items():
        assert rep[k] == v
    _still_approved(db)
    au = _audits(db, "REPORT_EDITED_POST_SUBMIT")
    assert len(au) == 1 and au[0]["after_data"]["edit_reason"] == REASON
    assert au[0]["actor_id"] == "super1"
    assert "edit_reason" not in rep  # metadata, not a report field
    assert rep["last_edit_reason"] == REASON


@pytest.mark.parametrize("uid", ["pm1", "admin1"])
def test_admin_and_pm_change_report_fields_with_reason(client, db, uid):
    r = client.patch("/api/daily-reports/drAp", json={"notes": "pm fix"}, headers=_h(uid))
    assert r.status_code == 422
    r = client.patch("/api/daily-reports/drAp", json={"notes": "pm fix", "edit_reason": REASON},
                     headers=_h(uid))
    assert r.status_code == 200, r.text[:300]
    assert _report(db)["notes"] == "pm fix"
    _still_approved(db)


@pytest.mark.parametrize("uid", ["super2", "foreman1"])
def test_other_writers_change_report_fields_with_reason(client, db, uid):
    r = client.patch("/api/daily-reports/drAp", json={"notes": "x"}, headers=_h(uid))
    assert r.status_code == 422, r.text[:200]
    r = client.patch("/api/daily-reports/drAp", json={"notes": "x", "edit_reason": REASON},
                     headers=_h(uid))
    assert r.status_code == 200, r.text[:300]
    assert _report(db)["notes"] == "x"
    _still_approved(db)
    au = _audits(db, "REPORT_EDITED_POST_SUBMIT")
    assert au[-1]["actor_id"] == uid and au[-1]["after_data"]["edit_reason"] == REASON


def test_viewer_cannot_change_report_fields(client, db):
    r = client.patch("/api/daily-reports/drAp", json={"notes": "x", "edit_reason": REASON},
                     headers=_h("viewer1"))
    _forbidden(r)
    assert _report(db)["notes"] == "original"


def test_weather_fill_in_on_locked_report(client, db, monkeypatch):
    drr = importlib.import_module("routers.daily_reports_router")
    monkeypatch.setattr(drr, "_geocode", lambda *a, **k: (40.0, -74.0))
    monkeypatch.setattr(drr, "_fetch_weather", lambda *a, **k: {
        "weather_conditions": "cloudy", "weather_temp_high_f": 50.0})
    proj = next(p for p in db.projects.docs if p["id"] == P1)
    proj.update({"city": "Bronx", "state": "NY"})
    r = client.post("/api/daily-reports/drAp/weather-autofill", headers=_h("viewer1"),
                    json={"edit_reason": REASON})
    _forbidden(r)
    r = client.post("/api/daily-reports/drAp/weather-autofill", headers=_h("super2"))
    assert r.status_code == 422, r.text[:200]
    r = client.post("/api/daily-reports/drAp/weather-autofill", headers=_h("super2"),
                    json={"edit_reason": REASON})
    assert r.status_code == 200, r.text[:300]
    assert _report(db)["weather_conditions"] == "cloudy"
    _still_approved(db)
    au = _audits(db, "REPORT_EDITED_POST_SUBMIT")
    assert au and au[-1]["after_data"]["edit_reason"] == REASON


def test_crew_sign_ins_on_locked_report(client, db):
    body = {"daily_report_id": "drAp", "trade": "Plumbing", "headcount": 2}
    # A read-only role is refused on add, change and remove.
    _forbidden(client.post("/api/daily-reports/drAp/presence",
                           json={**body, "add_reason": REASON}, headers=_h("viewer1")))
    _forbidden(client.patch("/api/daily-presence/prAp",
                            json={"headcount": 5, "edit_reason": REASON}, headers=_h("viewer1")))
    _forbidden(client.delete("/api/daily-presence/prAp", params={"reason": REASON},
                             headers=_h("viewer1")))
    _forbidden(client.post("/api/daily-presence", json={**body, "add_reason": REASON},
                           headers=_h("viewer1")))
    # Any writer (here another superintendent) needs a reason for each.
    assert client.post("/api/daily-reports/drAp/presence", json=body,
                       headers=_h("super2")).status_code == 422
    assert client.patch("/api/daily-presence/prAp", json={"headcount": 5},
                        headers=_h("super2")).status_code == 422
    assert client.delete("/api/daily-presence/prAp", headers=_h("super2")).status_code == 422
    # ... and with one it works, the report stays approved.
    r = client.post("/api/daily-reports/drAp/presence", json={**body, "add_reason": REASON},
                    headers=_h("super2"))
    assert r.status_code == 200, r.text[:300]
    new_id = r.json()["id"]
    assert "add_reason" not in _doc(db.daily_presence, new_id) or \
        _doc(db.daily_presence, new_id)["add_reason"] == REASON  # stamped, not a crew field
    r = client.patch("/api/daily-presence/prAp", json={"headcount": 5, "edit_reason": REASON},
                     headers=_h("super2"))
    assert r.status_code == 200 and _doc(db.daily_presence, "prAp")["headcount"] == 5
    r = client.delete("/api/daily-presence/prAp", params={"reason": REASON}, headers=_h("super2"))
    assert r.status_code == 200 and _doc(db.daily_presence, "prAp") is None
    _still_approved(db)
    assert _audits(db, "EVENT_ADDED_POST_SUBMIT")[-1]["after_data"]["add_reason"] == REASON
    assert _audits(db, "EVENT_EDITED_POST_SUBMIT")[-1]["after_data"]["edit_reason"] == REASON
    assert _audits(db, "EVENT_DELETED_POST_SUBMIT")[-1]["after_data"]["reason"] == REASON


def test_still_locked_for_everyone(client, db):
    # refresh-grid, author hand-off and report delete keep their old rules.
    for uid in ("super1", "pm1"):
        r = client.post("/api/daily-reports/drAp/refresh-grid", headers=_h(uid))
        assert r.status_code == 409, (uid, r.text[:200])
    r = client.patch("/api/daily-reports/drAp/author", json={"user_id": "super2"},
                     headers=_h("pm1"))
    assert r.status_code == 409
    r = client.delete("/api/daily-reports/drAp", params={"reason": REASON}, headers=_h("super1"))
    assert r.status_code == 403
    assert _report(db)["status"] == "approved"


# ---------------------------------------------------------------- 2. side routes
SIDE_ROUTES_OTHER_SUPER = [
    ("patch", "/api/crud/delays/dlAp", {"json": {"description": "x", "edit_reason": REASON}}),
    ("patch", "/api/crud/safety-events/seAp", {"json": {"description": "x",
                                                         "edit_reason": REASON}}),
    ("patch", "/api/crud/deliveries/dvAp", {"json": {"vendor": "W", "edit_reason": REASON}}),
    ("delete", "/api/crud/photos/phAp2", {"params": {"reason": REASON}}),
    ("delete", "/api/crud/delays/dlAp", {"params": {"reason": REASON}}),
    ("delete", "/api/photo-tags/phAp", {"params": {"reason": REASON}}),
    ("post", "/api/photos/phAp/pin", {"json": {"pin_x": 0.5, "pin_y": 0.5,
                                               "edit_reason": REASON}}),
    ("patch", "/api/photos/phAp", {"json": {"caption": "x", "edit_reason": REASON}}),
    ("post", "/api/photos", {"json": {"project_id": P1, "daily_report_id": "drAp",
                                      "storage_path": f"ice/photos/{A}/abc.jpg",
                                      "add_reason": REASON}}),
    ("post", "/api/daily-report-attendance", {"json": {"daily_report_id": "drAp",
                                                       "name": "Lee", "add_reason": REASON}}),
    ("delete", "/api/daily-report-attendance/atAp", {"params": {"reason": REASON}}),
    ("delete", "/api/delays/dlAp", {"params": {"reason": REASON}}),
]

SUPPLEMENTS = [
    ("/api/delays", {"description": "wind", "date": "2026-11-03"}),
    ("/api/safety-events", {"description": "slip", "date": "2026-11-03",
                            "severity": "minor", "event_type": "near_miss"}),
    ("/api/qc-issues", {"description": "crack", "date": "2026-11-03", "severity": "minor"}),
    ("/api/deliveries", {"vendor": "Acme", "delivery_date": "2026-11-03",
                         "description": "rebar"}),
    ("/api/rfis", {"subject": "Beam size", "question": "Which beam size?"}),
]


@pytest.mark.parametrize("uid", ["super2", "foreman1"])
def test_side_routes_open_to_another_superintendent(client, db, uid):
    """12/09/2026: every side route accepts a change to someone else's
    approved report from any daily-report writer, with a reason. (The fake
    rows lack fields some routes need after the checks, so a later 500 is
    not a refusal.)"""
    client = TestClient(client.app, raise_server_exceptions=False)
    for method, url, kw in SIDE_ROUTES_OTHER_SUPER:
        r = getattr(client, method)(url, headers=_h(uid), **kw)
        assert r.status_code not in (401, 403), (uid, method, url, r.status_code, r.text[:300])
    for url, body in SUPPLEMENTS:
        r = client.post(url, headers=_h(uid), json={
            **body, "project_id": P1, "daily_report_id": "drAp",
            "parent_daily_report_id": "drAp", "is_supplement": True,
            "supplement_reason": REASON, "linked_task_ids": ["t1"]})
        assert r.status_code not in (401, 403), (uid, "supplement", url, r.text[:300])
        # Supplement on today's draft (someone else's), pointing at the
        # approved report.
        r = client.post(url, headers=_h(uid), json={
            **body, "project_id": P1, "daily_report_id": f"drToday-{uid}",
            "parent_daily_report_id": "drAp", "is_supplement": True,
            "supplement_reason": REASON, "linked_task_ids": ["t1"]})
        assert r.status_code not in (401, 403), (uid, "supplement on draft", url, r.text[:300])
    _still_approved(db)


def test_side_routes_refuse_a_viewer(client, db):
    names = ("delays", "safety_events", "deliveries", "photos", "photo_tray",
             "daily_report_attendance")
    before = {n: [dict(x) for x in getattr(db, n).docs] for n in names}
    for method, url, kw in SIDE_ROUTES_OTHER_SUPER:
        r = getattr(client, method)(url, headers=_h("viewer1"), **kw)
        _forbidden(r, ("viewer1", method, url))
    after = {n: [dict(x) for x in getattr(db, n).docs] for n in names}
    assert after == before
    _still_approved(db)


def test_photo_upload_route_on_someone_elses_approved_report(client, db, monkeypatch):
    up = {"file": ("p.jpg", b"\xff\xd8\xff\xe0abc", "image/jpeg")}
    form = {"project_id": P1, "daily_report_id": "drAp", "add_reason": REASON}
    n = len(db.photos.docs)
    r = client.post("/api/photos/upload", data=form, files=up, headers=_h("viewer1"))
    _forbidden(r)
    r = client.post("/api/photos/upload", data={"project_id": P1, "daily_report_id": "drAp"},
                    files=up, headers=_h("super2"))
    assert r.status_code == 422, r.text[:200]  # a reason is needed
    assert len(db.photos.docs) == n


def test_crud_edit_by_author_needs_reason_and_is_audited(client, db):
    r = client.patch("/api/crud/delays/dlAp", json={"description": "wind"}, headers=_h("super1"))
    assert r.status_code == 422, r.text[:200]
    r = client.patch("/api/crud/delays/dlAp", json={"description": "wind", "edit_reason": REASON},
                     headers=_h("super1"))
    assert r.status_code == 200, r.text[:300]
    row = _doc(db.delays, "dlAp")
    assert row["description"] == "wind" and "edit_reason" not in {
        k for k in row if k == "edit_reason"}
    assert row["last_edit_reason"] == REASON and row["edit_count"] == 1
    au = _audits(db, "EVENT_EDITED_POST_SUBMIT")
    assert au[-1]["record_id"] == "dlAp" and au[-1]["after_data"]["edit_reason"] == REASON
    _still_approved(db)


def test_crud_delete_on_locked_report_needs_reason(client, db):
    r = client.delete("/api/crud/safety-events/seAp", headers=_h("super1"))
    assert r.status_code == 422 and _doc(db.safety_events, "seAp")
    r = client.delete("/api/crud/safety-events/seAp", params={"reason": REASON},
                      headers=_h("super1"))
    assert r.status_code == 200, r.text[:300]
    assert _doc(db.safety_events, "seAp") is None
    au = _audits(db, "EVENT_DELETED_POST_SUBMIT")
    assert au[-1]["record_id"] == "seAp" and au[-1]["after_data"]["reason"] == REASON


def test_author_removes_photo_with_reason(client, db):
    assert client.delete("/api/photo-tags/phAp", headers=_h("super1")).status_code == 422
    r = client.delete("/api/photo-tags/phAp", params={"reason": REASON}, headers=_h("pm1"))
    assert r.status_code == 200, r.text[:300]
    assert _doc(db.photos, "phAp") is None
    _still_approved(db)


def test_close_out_by_another_superintendent_still_allowed(client, db):
    r = client.patch("/api/crud/deliveries/dvAp", json={"status": "received"},
                     headers=_h("super2"))
    assert r.status_code == 200, r.text[:300]
    assert _doc(db.deliveries, "dvAp")["status"] == "received"


# ---------------------------------------------------------------- 3. reasons in history
def test_each_event_edit_audit_carries_its_own_reason(client, db):
    one, two = "Verifier reason ONE 1208", "Verifier reason TWO 1208"
    for reason, sev in ((one, "moderate"), (two, "major")):
        r = client.patch("/api/safety-events/seAp", json={"severity": sev, "edit_reason": reason},
                         headers=_h("super1"))
        assert r.status_code == 200, r.text[:300]
    au = [a for a in _audits(db, "EVENT_EDITED_POST_SUBMIT") if a["record_id"] == "seAp"]
    assert [a["after_data"]["edit_reason"] for a in au] == [one, two]
    assert [a["after_data"]["last_edit_reason"] for a in au] == [one, two]
    assert _doc(db.safety_events, "seAp")["edit_count"] == 2


def test_activity_row_edit_reason_is_kept(client, db):
    r = client.patch("/api/daily-report-activities/rowAp",
                     json={"notes": "corrected", "edit_reason": REASON}, headers=_h("super1"))
    assert r.status_code == 200, r.text[:300]
    row = _doc(db.daily_report_activities, "rowAp")
    assert row["notes"] == "corrected"
    assert row["last_edit_reason"] == REASON and row["edit_count"] == 1
    assert row["post_submit_edited"] is True
    au = _audits(db, "ACTIVITY_GRID_EDITED_POST_SUBMIT")
    assert au and au[-1]["after_data"]["edit_reason"] == REASON
    _still_approved(db)


def test_activity_row_other_super_needs_only_a_reason(client, db):
    r = client.patch("/api/daily-report-activities/rowAp", json={"notes": "x"},
                     headers=_h("super2"))
    assert r.status_code == 422, r.text[:300]
    r = client.patch("/api/daily-report-activities/rowAp",
                     json={"notes": "x", "edit_reason": REASON}, headers=_h("super2"))
    assert r.status_code == 200, r.text[:300]
    assert _doc(db.daily_report_activities, "rowAp")["notes"] == "x"
    _still_approved(db)


# ---------------------------------------------------------------- 4. photo caption
def test_photo_caption_on_locked_report_needs_reason(client, db):
    r = client.patch("/api/photos/phAp", json={"caption": "new caption"}, headers=_h("super1"))
    assert r.status_code == 422
    r = client.patch("/api/photos/phAp", json={"caption": "new caption", "edit_reason": REASON},
                     headers=_h("super1"))
    assert r.status_code == 200 and _doc(db.photos, "phAp")["caption"] == "new caption"


# ---------------------------------------------------------------- 6. changed after approval
def test_changed_after_approval_summary(client, db):
    r = client.get("/api/daily-reports/drAp/context", headers=_h("pm1"))
    assert r.status_code == 200 and r.json()["changed_after_approval"] is None
    client.patch("/api/daily-reports/drAp", json={"notes": "n2", "edit_reason": REASON},
                 headers=_h("super1"))
    last = "second change reason here"
    client.patch("/api/daily-report-activities/rowAp", json={"notes": "z", "edit_reason": last},
                 headers=_h("super1"))
    for uid in ("pm1", "admin1", "super1", "super2"):
        cap = client.get("/api/daily-reports/drAp/context", headers=_h(uid)).json()[
            "changed_after_approval"]
        assert cap and cap["count"] == 2, (uid, cap)
        assert cap["last_reason"] == last and cap["last_changed_by"] == "super1"
        # First and last name, else the full name, else the email (the
        # same label the internal PDF prints).
        assert cap["last_changed_by_name"] == "Super1"
    body = client.get("/api/daily-reports/drAp/context", headers=_h("viewer1")).json()
    assert body["changed_after_approval"] is None


def test_post_approval_summary_ignores_changes_before_approval(world):
    from services.post_approval_changes import post_approval_changes, format_date_mdy
    world.audit_log.docs.append({
        "tenant_id": A, "op": "REPORT_EDITED_POST_SUBMIT", "record_id": "drAp",
        "created_at": "2026-11-03T19:00:00.000000+00:00", "after_data": {"edit_reason": REASON}})
    rep = _report(world)
    assert asyncio.run(post_approval_changes(world, A, rep)) is None
    assert asyncio.run(post_approval_changes(world, A, {**rep, "status": "submitted"})) is None
    assert format_date_mdy("2026-12-08T13:30:55+00:00") == "12/08/2026"
