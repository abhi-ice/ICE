"""Resolving a delay carried over from an earlier report (2026-11-30).

A superintendent resolves an open delay from today's report. That is a new
fact, not an edit of the old report the delay was logged on, so the old
report's 24-hour edit window and authorship do not apply. Other changes to
the delay on a locked report keep the old rules, and read-only roles stay
refused.
"""
import importlib
import os

import pytest

_HERE = os.path.dirname(os.path.abspath(__file__))
_spec = importlib.util.spec_from_file_location(
    "_own_harness_resolve", os.path.join(_HERE, "test_dr_report_ownership.py"))
O = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(O)

world, client, db, enforced = O.world, O.client, O.db, O.enforced
A, P1 = O.A, O.P1
OLD = "2026-01-01T00:00:00+00:00"


@pytest.fixture
def delay(world, monkeypatch):
    from services import cpm

    async def _no_recompute(*a, **k):
        return None
    monkeypatch.setattr(cpm, "auto_recompute_after_event", _no_recompute)
    rep = next(d for d in world.daily_reports.docs if d["id"] == "drL")
    rep["submitted_at"] = OLD  # well past the 24-hour window
    world.delays.docs.append({
        "id": "dl1", "tenant_id": A, "project_id": P1, "daily_report_id": "drL",
        "description": "Blaster not working", "status": "open", "severity": "moderate",
        "reported_by": "super1", "reported_at": OLD,
        "date": "2026-11-04", "impact_start_date": "2026-11-04",
        "linked_task_ids": [], "per_task_impacts": [], "created_at": OLD,
    })
    return world


def _resolve(client, uid):
    return client.patch("/api/delays/dl1", headers=O._h(uid), json={
        "status": "resolved", "resolved_date": "2026-11-30",
        "resolved_note": "The issue has been resolved"})


def _row(db):
    return next(d for d in db.delays.docs if d["id"] == "dl1")


@pytest.mark.parametrize("uid", ["super1", "super2", "foreman1", "pm1", "admin1"])
def test_resolve_after_window_allowed(client, delay, uid):
    r = _resolve(client, uid)
    assert r.status_code == 200, r.text[:300]
    row = _row(delay)
    assert row["status"] == "resolved" and row["resolved_date"] == "2026-11-30"
    assert row.get("resolved_by_user_id") == uid


def test_viewer_still_cannot_resolve(client, delay):
    r = _resolve(client, "viewer1")
    assert r.status_code == 403, r.text[:300]
    assert _row(delay)["status"] == "open"


def test_other_changes_still_need_the_edit_window(client, delay):
    r = client.patch("/api/delays/dl1", headers=O._h("super1"), json={
        "description": "changed text", "edit_reason": "fixing the wording here"})
    assert r.status_code == 403, r.text[:300]
    assert r.json()["detail"]["error"] == "edit_request_required"
    assert _row(delay)["description"] == "Blaster not working"
