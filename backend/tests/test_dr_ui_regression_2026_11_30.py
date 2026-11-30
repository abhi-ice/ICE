"""Daily report fixes from the 11/30/2026 staging check.

  * A new report can't be started on a project marked complete or
    cancelled; one dated before the notice to proceed needs confirming
    (409 "before_notice_to_proceed" when the screen asks, created when the
    person confirms or when an older screen / queued offline save leaves
    the flag out). An existing report always opens.
  * Weather typed by hand is checked (high not below low, no negative rain
    or wind) and marked weather_source="manual".
  * The report bundle carries the starter's and submitter's names.
  * A later report that is still a draft is reported back as a warning
    (later_draft) next to the hard progress limits.
  * Validation errors read as plain sentences, not "field: Value error, ...".
  * The report PDF shows MM/DD/YYYY dates, plain statuses, people's names
    and a coordination section.

Offline: reuses the in-memory fake database and real-router harness from
test_project_access_dr_routes (loaded from its file, not registered).
"""
import importlib
import importlib.util
import os
from datetime import date, datetime, timezone

import pytest
from fastapi import Depends, FastAPI
from fastapi.testclient import TestClient

from services import project_access as pa

_HERE = os.path.dirname(os.path.abspath(__file__))
_spec = importlib.util.spec_from_file_location(
    "_dr_routes_harness_ui_1130", os.path.join(_HERE, "test_project_access_dr_routes.py"))
D = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(D)  # not added to sys.modules

A, P1 = D.A, D.P1
db = D.db  # the harness's fake database fixture


def _today():
    return date.today().isoformat()


@pytest.fixture
def client(db, monkeypatch):
    it6 = importlib.import_module("routers.iter6_router")
    monkeypatch.setattr(it6, "get_db", lambda: db)
    from fastapi import APIRouter
    api = APIRouter(prefix="/api")
    for name in D.ROUTERS + ["routers.iter6_router"]:
        api.include_router(importlib.import_module(name).router)
    app = FastAPI()
    app.include_router(api, dependencies=[Depends(pa.enforce_project_scope)])
    return TestClient(app)


def _project(db):
    return next(p for p in db.projects.docs if p["id"] == P1)


# ------------------------------------------------------------ closed project / before start
@pytest.mark.parametrize("status", ["complete", "cancelled"])
def test_new_report_refused_on_closed_project(client, db, status):
    _project(db)["status"] = status
    r = client.post("/api/daily-reports", json={"project_id": P1, "report_date": _today()},
                    headers=D._h("super1"))
    assert r.status_code == 409, r.text
    d = r.json()["detail"]
    assert d["code"] == "project_closed" and "can't be started" in d["message"]
    assert not any(x["report_date"] == _today() and x["project_id"] == P1
                   for x in db.daily_reports.docs)
    # A report that already exists still opens.
    r = client.post("/api/daily-reports", json={"project_id": P1, "report_date": "2026-11-01"},
                    headers=D._h("super1"))
    assert r.status_code == 200 and r.json()["id"] == "dr1"


def test_on_hold_project_still_takes_reports(client, db):
    _project(db)["status"] = "on_hold"
    r = client.post("/api/daily-reports", json={"project_id": P1, "report_date": _today()},
                    headers=D._h("super1"))
    assert r.status_code == 200, r.text


def test_report_before_notice_to_proceed_needs_confirming(client, db):
    _project(db)["ntp_date"] = "2099-01-15"
    body = {"project_id": P1, "report_date": _today()}
    r = client.post("/api/daily-reports", json={**body, "confirm_before_start": False},
                    headers=D._h("super1"))
    assert r.status_code == 409, r.text
    d = r.json()["detail"]
    assert d["code"] == "before_notice_to_proceed"
    assert "01/15/2099" in d["message"] and "notice to proceed" in d["message"]
    assert "Start it anyway?" in d["message"]
    assert not any(x["report_date"] == _today() for x in db.daily_reports.docs)
    r = client.post("/api/daily-reports", json={**body, "confirm_before_start": True},
                    headers=D._h("super1"))
    assert r.status_code == 200, r.text
    assert "confirm_before_start" not in next(
        x for x in db.daily_reports.docs if x["id"] == r.json()["id"])


def test_report_before_start_without_flag_is_created(client, db):
    # Older screens and queued offline saves leave the flag out: never refused.
    _project(db)["start_date"] = "2099-01-15"
    r = client.post("/api/daily-reports", json={"project_id": P1, "report_date": _today()},
                    headers=D._h("super1"))
    assert r.status_code == 200, r.text


def test_report_after_notice_to_proceed_needs_nothing(client, db):
    _project(db)["ntp_date"] = "2020-01-01"
    r = client.post("/api/daily-reports",
                    json={"project_id": P1, "report_date": _today(), "confirm_before_start": False},
                    headers=D._h("super1"))
    assert r.status_code == 200, r.text


# ------------------------------------------------------------ weather typed by hand
def _patch_dr1(client, body):
    return client.patch("/api/daily-reports/dr1", json=body, headers=D._h("pm1"))


@pytest.mark.parametrize("body,words", [
    ({"weather_temp_high_f": 40, "weather_temp_low_f": 70}, "high temperature can't be lower"),
    ({"weather_precipitation_in": -2}, "Rain can't be less than 0"),
    ({"weather_wind_mph": -1}, "Wind can't be less than 0"),
    ({"weather_temp_high_f": 400}, "Temperatures must be between"),
])
def test_weather_checks(client, db, body, words):
    r = _patch_dr1(client, body)
    assert r.status_code == 422, r.text
    assert words in r.json()["detail"]


def test_weather_high_checked_against_stored_low(client, db):
    next(x for x in db.daily_reports.docs if x["id"] == "dr1")["weather_temp_low_f"] = 60
    r = _patch_dr1(client, {"weather_temp_high_f": 50})
    assert r.status_code == 422


def test_weather_by_hand_marked_manual(client, db):
    dr = next(x for x in db.daily_reports.docs if x["id"] == "dr1")
    dr.update({"weather_fetched_at": datetime.now(timezone.utc).isoformat(),
               "weather_source": "auto", "weather_conditions": "Rain"})
    r = _patch_dr1(client, {"weather_conditions": "Sunny", "weather_temp_high_f": 68,
                            "weather_temp_low_f": 52})
    assert r.status_code == 200, r.text
    assert r.json()["weather_source"] == "manual"
    # Notes alone don't change who filled the weather.
    dr["weather_source"] = "auto"
    r = _patch_dr1(client, {"notes": "hello"})
    assert r.status_code == 200 and r.json()["weather_source"] == "auto"
    # Saving the weather card unchanged (leaving a field) keeps it automatic.
    dr.update({"weather_conditions": "Rain", "weather_temp_high_f": 61, "weather_source": "auto"})
    r = _patch_dr1(client, {"weather_conditions": "Rain", "weather_temp_high_f": 61.0})
    assert r.status_code == 200 and r.json()["weather_source"] == "auto"


# ------------------------------------------------------------ names in the bundle
def test_context_carries_starter_and_submitter_names(client, db):
    dr = next(x for x in db.daily_reports.docs if x["id"] == "dr1s")
    dr["prepared_by"] = "super1"
    r = client.get("/api/daily-reports/dr1s/context", headers=D._h("pm1"))
    assert r.status_code == 200, r.text
    rep = r.json()["report"]
    assert rep["prepared_by_name"] == "Super1"
    assert rep["submitted_by_name"] == "Super1"
    r = client.get("/api/daily-reports/dr1s", headers=D._h("pm1"))
    assert r.json()["submitted_by_name"] == "Super1"


# ------------------------------------------------------------ later draft warning
def test_later_draft_reported_as_warning_only():
    from services.progress_ratchet import limits_from_history
    hist = [
        {"_report_date": date(2026, 11, 20), "_report_status": "submitted", "_report_id": "a",
         "pct_complete_end_of_day": 10, "pct_complete_start_of_day": 0},
        {"_report_date": date(2026, 11, 30), "_report_status": "draft", "_report_id": "c",
         "pct_complete_end_of_day": 22, "pct_complete_start_of_day": 10},
        {"_report_date": date(2026, 11, 28), "_report_status": "draft", "_report_id": "b",
         "pct_complete_end_of_day": 30, "pct_complete_start_of_day": 10},
    ]
    import services.schedule_feedback as sf
    rows = sf.progress_rows(hist)
    assert len(rows) == 3, "test rows must count as progress rows"
    lim = limits_from_history(hist, "2026-11-25", exclude_dr_id="x")
    assert lim["floor"] == 10 and lim["floor_from"] == "2026-11-20"
    assert lim["ceiling"] == 100 and lim["ceiling_from"] is None  # drafts never limit
    assert lim["later_draft"] == 22 and lim["later_draft_from"] == "2026-11-30"
    # The report's own row is left out.
    lim = limits_from_history(hist, "2026-11-25", exclude_dr_id="c")
    assert lim["later_draft"] == 30 and lim["later_draft_from"] == "2026-11-28"
    # Nothing later: no warning.
    lim = limits_from_history(hist, "2026-12-01")
    assert lim["later_draft"] is None and lim["later_draft_from"] is None


# ------------------------------------------------------------ plain validation text
def test_plain_validation_messages():
    import server
    m = server.plain_validation_message
    assert m({"type": "value_error", "loc": ("body", "report_date"),
              "msg": "Value error, You can start a report for today or tomorrow only."}) \
        == "You can start a report for today or tomorrow only."
    assert m({"type": "missing", "loc": ("body", "project_id"), "msg": "Field required"}) \
        == "Project id is required."
    assert m({"type": "extra_forbidden", "loc": ("body", "category"),
              "msg": "Extra inputs are not permitted"}) == "Category can't be saved here."
    assert m({"type": "greater_than_equal", "loc": ("body", "procurement_lead_time_days"),
              "msg": "Input should be greater than or equal to 0", "ctx": {"ge": 0}}) \
        == "Procurement lead time days must be 0 or more."


def test_date_and_code_formatters():
    from services.date_format import format_datetime_display, plain_code
    assert format_datetime_display("2026-11-24T14:30") == "11/24/2026 2:30 PM"
    assert format_datetime_display("2026-11-30T13:24:47.986836+00:00", "America/New_York") \
        == "11/30/2026 8:24 AM"
    assert format_datetime_display("2026-11-30") == "11/30/2026"
    assert format_datetime_display(None) == "—"
    assert format_datetime_display("garbage") == "—"
    assert plain_code("in_progress") == "In progress"
    assert plain_code("not_started") == "Not started"
    assert plain_code("near_miss") == "Near miss"
    assert plain_code("scheduled") == "Scheduled"
    assert plain_code(None) == "—"


# ------------------------------------------------------------ report PDF
def test_report_pdf_readable(client, db, monkeypatch):
    captured = {}

    async def _fake_pdf(html, *a, **k):
        captured["html"] = html
        return b"%PDF-fake"
    import services.pdf_safety as ps
    monkeypatch.setattr(ps, "arender_pdf", _fake_pdf)
    dr = next(x for x in db.daily_reports.docs if x["id"] == "dr1")
    dr.update({"report_date": "2026-09-30", "status": "submitted", "submitted_by": "super1"})
    db.daily_report_activities.docs.append({
        "id": "actX", "daily_report_id": "dr1", "activity_code": "E110", "position": 0,
        "activity_description": "Plumbing rough-in", "status_at_end_of_day": "in_progress",
        "pct_complete_start_of_day": 10, "pct_complete_end_of_day": 30})
    db.rfis.docs.append({"id": "rfiX", "tenant_id": A, "project_id": P1, "daily_report_id": "dr1",
                         "rfi_number": "RFI-0004", "subject": "Slab", "status": "in_review",
                         "date_initiated": "2026-09-30"})
    db.coordination_events.docs.append({
        "id": "ceX", "tenant_id": A, "project_id": P1, "linked_daily_report_id": "dr1",
        "occurred_at": "2026-09-30T08:24", "channel": "phone", "direction": "inbound",
        "other_party_name": "Jane Ortiz", "other_party_org": "Utility", "topic": "other",
        "topic_other_description": "Valve shutoff", "summary": "Utility confirmed valve shutoff",
        "outcome": "agreement", "deleted_at": None})
    db.audit_log.docs.append({"tenant_id": A, "table_name": "daily_reports", "record_id": "dr1",
                              "op": "INSERT", "actor_id": "super1",
                              "created_at": "2026-09-30T13:00:00+00:00"})
    r = client.get("/api/daily-reports/dr1/pdf-rich", params={"mode": "internal"},
                   headers=D._h("pm1"))
    assert r.status_code == 200, r.text[:300]
    html = captured["html"]
    assert "09/30/2026" in html and "Date: <b>2026-09-30" not in html
    assert "In progress" in html and ">in_progress<" not in html
    assert "In review" in html
    assert "Coordination (1)" in html and "Jane Ortiz, Utility" in html and "Valve shutoff" in html
    assert "09/30/2026 8:24 AM" in html
    assert "Super1" in html and ">super1<" not in html  # a name, not the user ID
    assert "Created" in html
    # External copy: no coordination section.
    client.get("/api/daily-reports/dr1/pdf-rich", params={"mode": "external"}, headers=D._h("pm1"))
    assert "Coordination (" not in captured["html"]
