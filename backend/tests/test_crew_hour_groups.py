"""Crews whose workers worked different hours, and plain crew messages
(12/09/2026).

- A crew can carry hour_groups, e.g. 1 worker 4.6 h + 2 workers 8 h: the
  server works out headcount (3), total_hours (20.6) and hours_per_person
  (6.87, for older readers). Every reader uses the real total.
- Workers must be whole numbers >= 1, hours more than 0 and at most 24; the
  422 says so in plain words. A field the server does not know asks the user
  to reload the app (an older copy still open after a release).
- Reason-needed messages name the report's status ("approved" / "submitted").
- A notes-only change on an old report no longer rewrites the row's
  end-of-day status from today's open delays.
- Deleted deliveries no longer show on the report.

Offline: the in-memory fake database and real-router harness of
test_dr_locked_report_everywhere (loaded from its file).
"""
import importlib.util
import os

import pytest
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from fastapi.testclient import TestClient

from services import crew_hours as ch

_HERE = os.path.dirname(os.path.abspath(__file__))
_spec = importlib.util.spec_from_file_location(
    "_locked_everywhere_harness_crew_groups",
    os.path.join(_HERE, "test_dr_locked_report_everywhere.py"))
E = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(E)

A, P1 = E.A, E.P1
REASON = E.REASON
db = E.db
base_world = E.base_world
world = E.world
_h, _doc = E._h, E._doc

DRAFT = "drToday-super2"   # super2's draft (from the harness)
MIXED = [{"workers": 1, "hours": 4.6}, {"workers": 2, "hours": 8}]


@pytest.fixture
def client(world, monkeypatch):
    app = E.O._app()
    import importlib
    from fastapi import APIRouter, Depends
    from services import project_access as pa
    from services.validation_messages import validation_detail
    api = APIRouter(prefix="/api")
    for name in E.MORE_ROUTERS + ["routers.iter6_router"]:
        mod = importlib.import_module(name)
        if hasattr(mod, "get_db"):
            monkeypatch.setattr(mod, "get_db", lambda: world)
        api.include_router(mod.router)
    app.include_router(api, dependencies=[Depends(pa.enforce_project_scope)])

    async def _validation(request, exc):  # same as server.py
        return JSONResponse(status_code=422,
                            content={"detail": validation_detail(exc.errors())})
    app.add_exception_handler(RequestValidationError, _validation)
    return TestClient(app)


def _add(client, body, rid=DRAFT, uid="super2"):
    return client.post(f"/api/daily-reports/{rid}/presence",
                       json={"daily_report_id": rid, "trade": "Electric", **body},
                       headers=_h(uid))


# ---------------------------------------------------------------- helpers
def test_crew_hours_helpers():
    row = {"headcount": 3, "hours_per_person": 6.87, "total_hours": 20.6,
           "hour_groups": MIXED}
    assert ch.crew_total_hours(row) == 20.6
    assert ch.crew_headcount(row) == 3
    assert ch.crew_hours_label(row) == "1×4.6h + 2×8h = 20.6h"
    simple = {"headcount": 3, "hours_per_person": 8}
    assert ch.crew_total_hours(simple) == 24          # older row, no total_hours
    assert ch.crew_hours_label(simple) == "3×8h = 24h"
    assert ch.sum_crew_hours([row, simple]) == 44.6
    assert ch.derived_from_groups(MIXED) == {
        "headcount": 3, "total_hours": 20.6, "hours_per_person": 6.87}
    assert ch.parse_hours("4,6") == 4.6
    for bad, msg in ((1.5, ch.WORKERS_WHOLE_NUMBER), (0, ch.WORKERS_AT_LEAST_ONE),
                     ("x", ch.WORKERS_WHOLE_NUMBER)):
        with pytest.raises(ValueError, match=msg):
            ch.parse_workers(bad)
    for bad, msg in ((0, ch.HOURS_RANGE), (24.5, ch.HOURS_RANGE), (-1, ch.HOURS_RANGE),
                     (4.65, ch.HOURS_ONE_DECIMAL), ("abc", ch.HOURS_NOT_NUMBER)):
        with pytest.raises(ValueError, match=msg):
            ch.parse_hours(bad)


# ------------------------------------------------------------- add / edit
def test_add_mixed_crew_works_out_the_totals(client, db):
    r = _add(client, {"hour_groups": MIXED, "company_name": "Dua"})
    assert r.status_code == 200, r.text[:300]
    body = r.json()
    assert body["headcount"] == 3 and body["total_hours"] == 20.6
    assert body["hours_per_person"] == 6.87
    assert body["hour_groups"] == MIXED
    row = _doc(db.daily_presence, body["id"])
    assert row["hour_groups"] == MIXED and row["total_hours"] == 20.6
    # It shows on the report's crew list with its rows.
    lst = client.get(f"/api/daily-reports/{DRAFT}/presence", headers=_h("super2")).json()
    assert next(x for x in lst if x["id"] == body["id"])["hour_groups"] == MIXED


def test_simple_crew_still_works_and_accepts_decimal_hours(client, db):
    r = _add(client, {"headcount": 2, "hours_per_person": 4.6})
    assert r.status_code == 200, r.text[:300]
    assert r.json()["total_hours"] == 9.2 and r.json()["hour_groups"] is None


@pytest.mark.parametrize("body, msg", [
    ({"headcount": 1.5}, "Workers must be a whole number."),
    ({"headcount": 0}, "Workers must be at least 1."),
    ({"headcount": -2}, "Workers must be at least 1."),
    ({}, "Workers must be at least 1."),
    ({"headcount": 2, "hours_per_person": 30}, "Hours must be more than 0 and at most 24."),
    ({"headcount": 2, "hours_per_person": 0}, "Hours must be more than 0 and at most 24."),
    ({"headcount": 2, "hours_per_person": -4}, "Hours must be more than 0 and at most 24."),
    ({"hour_groups": [{"workers": 1, "hours": 4.65}]},
     "Hours can have at most one decimal place, for example 4.6."),
    ({"hour_groups": [{"workers": 1.5, "hours": 4}]}, "Workers must be a whole number."),
    ({"hour_groups": [{"workers": 1}]}, "Each row needs workers and hours."),
    ({"hour_groups": []}, "Add at least one row of workers and hours."),
    ({"hour_groups": [{"workers": 1, "hours": 1}] * 21},
     "A crew can have at most 20 rows of different hours."),
])
def test_bad_crew_values_get_a_plain_message(client, db, body, msg):
    before = len(db.daily_presence.docs)
    r = _add(client, body)
    assert r.status_code == 422, r.text[:300]
    assert r.json()["detail"] == msg
    assert len(db.daily_presence.docs) == before


def test_unknown_field_asks_for_a_reload(client):
    r = _add(client, {"headcount": 2, "total_hours": 16})
    assert r.status_code == 422
    d = r.json()["detail"]
    # 12/30/2026: the field is named in plain words, not by its stored name.
    assert "Reload the page" in d and "(total hours)" in d and "total_hours" not in d


def test_edit_switches_between_simple_and_mixed(client, db):
    pid = _add(client, {"headcount": 2, "hours_per_person": 8}).json()["id"]
    # Simple -> mixed.
    r = client.patch(f"/api/daily-presence/{pid}", json={"hour_groups": MIXED},
                     headers=_h("super2"))
    assert r.status_code == 200, r.text[:300]
    assert (r.json()["headcount"], r.json()["total_hours"]) == (3, 20.6)
    # A notes-only change keeps the rows.
    r = client.patch(f"/api/daily-presence/{pid}", json={"notes": "late start"},
                     headers=_h("super2"))
    assert r.json()["hour_groups"] == MIXED and r.json()["total_hours"] == 20.6
    # Workers x hours without rows: a simple crew again.
    r = client.patch(f"/api/daily-presence/{pid}",
                     json={"headcount": 4, "hours_per_person": 7.5}, headers=_h("super2"))
    assert r.status_code == 200, r.text[:300]
    assert r.json()["hour_groups"] is None and r.json()["total_hours"] == 30
    assert _doc(db.daily_presence, pid)["hour_groups"] is None
    # Bad values on edit get the same plain messages.
    for body, msg in (({"headcount": 0}, "Workers must be at least 1."),
                      ({"hours_per_person": 25}, "Hours must be more than 0 and at most 24."),
                      ({"headcount": 2.5}, "Workers must be a whole number.")):
        r = client.patch(f"/api/daily-presence/{pid}", json=body, headers=_h("super2"))
        assert r.status_code == 422 and r.json()["detail"] == msg, r.text[:300]


def test_mixed_crew_on_approved_report_needs_the_reason(client, db):
    r = _add(client, {"hour_groups": MIXED}, rid="drAp")
    assert r.status_code == 422
    assert r.json()["detail"] == (
        "Give a reason of at least 10 characters for adding to an approved report.")
    r = _add(client, {"hour_groups": MIXED, "add_reason": REASON}, rid="drAp")
    assert r.status_code == 200, r.text[:300]
    pid = r.json()["id"]
    r = client.patch(f"/api/daily-presence/{pid}",
                     json={"hour_groups": [{"workers": 3, "hours": 8}]}, headers=_h("super2"))
    assert r.status_code == 422
    assert r.json()["detail"] == (
        "Give a reason of at least 10 characters for changing an approved report.")
    r = client.patch(f"/api/daily-presence/{pid}",
                     json={"hour_groups": [{"workers": 3, "hours": 8}], "reason": REASON},
                     headers=_h("super2"))
    assert r.status_code == 200 and r.json()["total_hours"] == 24
    r = client.delete(f"/api/daily-presence/{pid}", headers=_h("super2"))
    assert r.status_code == 422
    assert r.json()["detail"] == ("Give a reason of at least 10 characters for removing "
                                  "something from an approved report.")
    # A submitted report says "submitted".
    r = _add(client, {"headcount": 1}, rid="drL", uid="super1")
    assert r.json()["detail"] == (
        "Give a reason of at least 10 characters for adding to a submitted report.")


# ------------------------------------------------------------------ readers
def test_text_export_and_weekly_rollup_use_the_real_total(client, db):
    _add(client, {"hour_groups": MIXED, "company_name": "Dua"})
    _add(client, {"headcount": 2, "hours_per_person": 8, "trade": "Plumbing"})
    r = client.get(f"/api/daily-reports/{DRAFT}/pdf", headers=_h("super2"))
    assert r.status_code == 200, r.text[:300]
    text = r.text
    assert "Electric - Dua: 1×4.6h + 2×8h = 20.6h" in text
    assert "Plumbing: 2×8h = 16h" in text
    assert "Total: 5 workers, 36.6 hours" in text
    r = client.get(f"/api/projects/{P1}/weekly-rollup",
                   params={"week_starting": "2026-11-02"}, headers=_h("super2"))
    assert r.status_code == 200, r.text[:300]
    # + the 2x8 crews already on the approved report and on drA
    assert r.json()["total_crew_hours"] == 36.6 + 16 + 16
    # The Hours figure is the trade table's total.
    assert r.json()["total_hours_worked"] == pytest.approx(sum(r.json()["hours_by_trade"].values()))
    assert r.json()["total_hours_worked"] == pytest.approx(68.6)


def test_client_form_payload_carries_the_breakdown():
    from services.dr_template_export import _build_dr_snapshot
    snap = _build_dr_snapshot(
        dr={"report_date": "2026-11-07"}, project={}, activities=[],
        presence=[{"trade": "Electric", "company_name": "Dua", "headcount": 3,
                   "hours_per_person": 6.87, "total_hours": 20.6, "hour_groups": MIXED},
                  {"trade": "Plumbing", "headcount": 2, "hours_per_person": 8}],
        delays=[], signer_name="")
    mixed, simple = snap["crew_presence"]
    assert mixed["total_hours"] == 20.6 and mixed["hours_breakdown"] == "1×4.6h + 2×8h"
    assert simple["total_hours"] == 16 and "hours_breakdown" not in simple


def test_search_manpower_chunk_shows_mixed_hours():
    import asyncio
    spec = importlib.util.spec_from_file_location(
        "_chunker_field_tests_for_crew", os.path.join(_HERE, "test_search_chunkers_field.py"))
    F = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(F)
    from services.search.chunkers import field
    presence = [{"id": "p1", "tenant_id": F.TENANT, "daily_report_id": F.REPORT,
                 "project_id": F.PROJECT, "trade": "ELEC", "company_name": "Dua",
                 "headcount": 3, "hours_per_person": 6.87, "total_hours": 20.6,
                 "hour_groups": [{"workers": {"$numberInt": "1"}, "hours": {"$numberDouble": "4.6"}},
                                 {"workers": 2, "hours": 8}],
                 "created_at": "2026-06-01T10:00:00"}]
    ctx = F.FakeCtx(F.base_rows(daily_presence=presence))
    res = asyncio.run(field.chunk_daily_report(ctx, dict(F.DR_DOC, notes=None)))
    assert "ELEC - Dua - 1 x 4.6h + 2 x 8h = 20.6h" in res.chunks[0].body


def test_schedule_feedback_row_hours_from_mixed_crew(client, db):
    # A crew on an activity fills the row's hours with its real total.
    db.tasks.docs.append({"id": "tMix", "tenant_id": A, "project_id": P1,
                          "activity_code": "M1", "description": "Mixed", "pct_complete": 10,
                          "status": "in_progress"})
    db.daily_report_activities.docs.append({
        "id": "rowMix", "daily_report_id": DRAFT, "activity_code": "M1", "position": 0,
        "schedule_activity_id": "tMix", "activity_description": "Mixed"})
    r = _add(client, {"hour_groups": MIXED, "schedule_activity_id": "tMix"})
    assert r.status_code == 200, r.text[:300]
    row = _doc(db.daily_report_activities, "rowMix")
    assert row.get("hours_worked") == 20.6 and row.get("crew_count") == 3


def test_pdf_rich_manpower_row_shows_breakdown_and_subtotal(client, db, monkeypatch):
    from services import pdf_safety
    seen = {}

    async def _render(html, *a, **k):
        seen["html"] = html
        return b"%PDF-1.4"
    monkeypatch.setattr(pdf_safety, "arender_pdf", _render)
    _add(client, {"hour_groups": MIXED, "company_name": "Dua"})
    _add(client, {"headcount": 2, "hours_per_person": 8, "trade": "Plumbing"})
    r = client.get(f"/api/daily-reports/{DRAFT}/pdf-rich", params={"mode": "internal"},
                   headers=_h("super2"))
    assert r.status_code == 200, r.text[:300]
    html = seen["html"]
    assert "<td class='num'>1×4.6h + 2×8h</td><td class='num'>20.6</td>" in html
    assert "<td class='num'>8.0</td><td class='num'>16.0</td>" in html
    assert "<b>5</b>" in html and "<b>36.6</b>" in html


# ----------------------------------------------- status rewrite + deliveries
def test_notes_change_on_old_report_keeps_end_of_day_status(client, db):
    db.tasks.docs.append({"id": "tBlk", "tenant_id": A, "project_id": P1,
                          "activity_code": "B1", "description": "Blocked today",
                          "open_blocker_count": 2, "pct_complete": 40, "status": "in_progress"})
    db.daily_report_activities.docs.append({
        "id": "rowBlk", "daily_report_id": "drAp", "activity_code": "B1", "position": 1,
        "schedule_activity_id": "tBlk", "activity_description": "Blocked today",
        "pct_complete_end_of_day": 40, "status_at_end_of_day": "in_progress"})
    r = client.patch("/api/daily-report-activities/rowBlk",
                     json={"notes": "typo fixed", "edit_reason": REASON}, headers=_h("super1"))
    assert r.status_code == 200, r.text[:300]
    assert _doc(db.daily_report_activities, "rowBlk")["status_at_end_of_day"] == "in_progress"


def test_deleted_delivery_not_on_report(client, db):
    db.deliveries.docs.append({"id": "dvDel", "tenant_id": A, "project_id": P1,
                               "daily_report_id": "drAp", "delivery_date": "2026-11-03",
                               "vendor": "Gone", "status": "deleted"})
    ctx = client.get("/api/daily-reports/drAp/context", headers=_h("super1")).json()
    ids = [d["id"] for d in ctx.get("deliveries") or []]
    assert "dvDel" not in ids and "dvAp" in ids


def test_reading_an_unknown_project_says_not_found(client, monkeypatch):
    """An empty list (or zeros) used to come back for a made-up project id."""
    week = {"week_starting": "2026-11-02"}
    for uid in ("admin1", "super2"):
        r = client.get("/api/projects/nope/weekly-rollup", params=week, headers=_h(uid))
        assert r.status_code == 404, (uid, r.text[:200])
        assert r.json()["detail"] == "Project not found"
        r = client.get(f"/api/projects/{P1}/weekly-rollup", params=week, headers=_h(uid))
        assert r.status_code == 200, (uid, r.text[:200])
    # A save is left to its own checks: a phone drops a queued save on a 404.
    from services import project_access as pa
    asked = []

    async def _asked(ctx, template, params):
        asked.append(template)
    monkeypatch.setattr(pa, "require_known_project_page", _asked)
    client.post("/api/projects/nope/weekly-rollup", headers=_h("admin1"))
    _add(client, {"headcount": 1})
    assert asked == []
