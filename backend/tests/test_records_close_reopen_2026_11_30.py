"""Records regression (2026-11-30): closing safety events and quality issues
from their list pages, and reopening a delay.

a) The safety event and quality issue edit dialogs now offer a Status box.
   Closing sends only the status fields (status, plus the closing date), so
   a superintendent can close an item logged on an older, locked report
   (the close-out rule in services/edit_permissions.is_close_out).
b) Reopening a resolved delay clears resolved_date, resolved_note,
   actual_impact_days and the other resolution fields, keeping the old
   values in the audit trail. The time impact analysis ignores resolution
   fields on a delay that is not resolved.

Offline: reuses the in-memory fake database harness (no Mongo).
"""
import importlib
import os
from datetime import date

import pytest

from services.tia_generator import delay_length_days, _days_open

_HERE = os.path.dirname(os.path.abspath(__file__))
_spec = importlib.util.spec_from_file_location(
    "_own_harness_records", os.path.join(_HERE, "test_dr_report_ownership.py"))
O = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(O)

world, client, db, enforced = O.world, O.client, O.db, O.enforced
A, P1 = O.A, O.P1
OLD = "2026-01-01T00:00:00+00:00"
AS_OF = date(2026, 11, 30)


@pytest.fixture
def seeded(world, monkeypatch):
    from services import cpm

    async def _no_recompute(*a, **k):
        return None
    monkeypatch.setattr(cpm, "auto_recompute_after_event", _no_recompute)
    from routers import field_events_router as fer

    async def _audit(**kw):
        world.audit_log.docs.append(dict(kw))
    monkeypatch.setattr(fer, "write_audit", _audit)
    rep = next(d for d in world.daily_reports.docs if d["id"] == "drL")
    rep["submitted_at"] = OLD  # well past the 24-hour self-edit window
    base = {"tenant_id": A, "project_id": P1, "daily_report_id": "drL",
            "created_at": OLD, "reported_by": "super1"}
    world.delays.docs.append({
        **base, "id": "dlR", "description": "Roofing and flashing", "status": "open",
        "severity": "moderate", "reported_at": OLD,
        "date": "2026-11-23", "impact_start_date": "2026-11-23",
        "linked_task_ids": [], "per_task_impacts": [],
    })
    world.safety_events.docs.append({
        **base, "id": "seR", "description": "trip hazard", "severity": "minor",
        "event_type": "near_miss", "status": "open", "date": "2026-11-04",
    })
    world.qc_issues.docs.append({
        **base, "id": "qcR", "description": "crack", "severity": "minor",
        "status": "open", "date": "2026-11-04", "reported_at": OLD,
    })
    return world


def _row(world, coll, rid):
    return next(d for d in getattr(world, coll).docs if d["id"] == rid)


# ---------- a) safety events and quality issues can be closed ----------

@pytest.mark.parametrize("uid", ["super1", "super2", "pm1"])
def test_safety_event_close_with_status_fields_only(client, seeded, uid):
    r = client.patch("/api/safety-events/seR", headers=O._h(uid),
                     json={"status": "closed", "closed_date": "2026-11-30"})
    assert r.status_code == 200, r.text[:300]
    row = _row(seeded, "safety_events", "seR")
    assert row["status"] == "closed" and row["closed_date"] == "2026-11-30"


@pytest.mark.parametrize("status", ["resolved", "closed"])
def test_quality_issue_close_with_status_fields_only(client, seeded, status):
    r = client.patch("/api/qc-issues/qcR", headers=O._h("super2"),
                     json={"status": status, "resolved_at": "2026-11-30T15:00:00Z"})
    assert r.status_code == 200, r.text[:300]
    assert _row(seeded, "qc_issues", "qcR")["status"] == status


def test_viewer_still_cannot_close(client, seeded):
    r = client.patch("/api/safety-events/seR", headers=O._h("viewer1"),
                     json={"status": "closed", "closed_date": "2026-11-30"})
    assert r.status_code == 403, r.text[:300]
    assert _row(seeded, "safety_events", "seR")["status"] == "open"


def test_close_with_other_fields_keeps_old_rules(client, seeded):
    r = client.patch("/api/safety-events/seR", headers=O._h("super2"),
                     json={"status": "closed", "severity": "major"})
    # A field edit on a locked report: the reason / edit-window rules apply.
    assert r.status_code in (403, 422), r.text[:300]
    assert _row(seeded, "safety_events", "seR")["status"] == "open"


# ---------- b) reopening a delay clears its resolution ----------

def _resolve(client):
    r = client.patch("/api/delays/dlR", headers=O._h("super1"), json={
        "status": "resolved", "resolved_date": "2026-11-30",
        "resolved_note": "Flashing delivered"})
    assert r.status_code == 200, r.text[:300]


def test_reopen_clears_resolution_and_keeps_history(client, seeded):
    _resolve(client)
    row = _row(seeded, "delays", "dlR")
    assert row["status"] == "resolved" and row["resolved_note"] == "Flashing delivered"
    assert row.get("actual_impact_days") is not None

    r = client.patch("/api/delays/dlR", headers=O._h("pm1"), json={"status": "open"})
    assert r.status_code == 200, r.text[:300]
    row = _row(seeded, "delays", "dlR")
    assert row["status"] == "open"
    for k in ("resolved_date", "resolved_note", "resolved_by_user_id", "actual_impact_days"):
        assert row.get(k) is None, (k, row.get(k))
    assert row.get("cpm_impact_summary") == [] and row.get("released_float_on_resolution") == []
    body = r.json()
    assert body["resolved_date"] is None and body["actual_impact_days"] is None

    reopened = [a for a in seeded.audit_log.docs
                if a.get("op") == "DELAY_REOPENED" and a.get("record_id") == "dlR"]
    assert len(reopened) == 1
    old = reopened[0]["before"]
    assert old["status"] == "resolved"
    assert old["resolved_note"] == "Flashing delivered"
    assert old["resolved_date"] == "2026-11-30"
    assert reopened[0]["after"]["status"] == "open"


def test_reopened_delay_counts_its_estimate_again(client, seeded):
    _resolve(client)
    assert client.patch("/api/delays/dlR", headers=O._h("pm1"),
                        json={"status": "open"}).status_code == 200
    row = dict(_row(seeded, "delays", "dlR"))
    row["per_task_impacts"] = [{"task_id": "t1", "projected_impact_days": 3}]
    assert delay_length_days(row, AS_OF) == (3.0, "estimated impact (working days)")


def test_open_delay_does_not_store_a_stray_resolution(client, seeded):
    r = client.patch("/api/delays/dlR", headers=O._h("pm1"),
                     json={"resolved_note": "not really", "resolved_date": "2026-11-30",
                           "edit_reason": "testing a stray resolution"})
    assert r.status_code == 200, r.text[:300]
    row = _row(seeded, "delays", "dlR")
    assert row["status"] == "open"
    assert row.get("resolved_note") is None and row.get("resolved_date") is None


def test_resolved_delay_still_records_its_actual(client, seeded):
    _resolve(client)
    row = _row(seeded, "delays", "dlR")
    # 11/23 (Mon) -> 11/30 (Mon): five working days in between.
    assert row["actual_impact_days"] >= 1
    assert delay_length_days(row, AS_OF)[1] == "actual impact (working days)"


# ---------- time impact analysis on stale rows ----------

def test_analysis_ignores_resolution_on_open_delay():
    stale = {"status": "open", "date": "2026-11-27", "resolved_date": "2026-11-27",
             "resolved_note": "x", "actual_impact_days": 0,
             "per_task_impacts": [{"task_id": "a", "projected_impact_days": 3}]}
    assert delay_length_days(stale, AS_OF) == (3.0, "estimated impact (working days)")
    # Without an estimate it is measured as open to the report date.
    stale.pop("per_task_impacts")
    assert delay_length_days(stale, AS_OF) == (3.0, "days open")
    assert _days_open(stale, AS_OF) == 3


def test_analysis_still_reads_resolution_on_resolved_or_old_rows():
    done = {"status": "resolved", "date": "2026-11-20", "resolved_date": "2026-11-25",
            "actual_impact_days": 3}
    assert delay_length_days(done, AS_OF) == (3.0, "actual impact (working days)")
    assert _days_open(done, AS_OF) == 5
    legacy = {"date": "2026-11-20", "resolved_date": "2026-11-25"}  # no status
    assert _days_open(legacy, AS_OF) == 5
