"""Review fixes to the 12/08/2026 locked-report work.

Independent reviewers found more ways around the "author, admin or project
manager, with a reason" rule for submitted and approved reports, and a few
smaller gaps. Covered here:

- The assistant's create tools (delay, safety event, quality issue) never
  add to a submitted or approved report (it cannot collect a reason).
- A coordination event cannot be attached to someone else's approved report
  by changing its linked report.
- Choosing or reverting a mitigation scenario rewrites the delay's
  schedule-impact numbers: read-only roles and other superintendents are
  refused, the author needs a reason, and it is audited.
- The dedicated PATCH routes also check the report a supplement is filed
  against (parent_daily_report_id), like the generic edit route.
- Saved photo reviews on a locked report: saving and removing follow the
  rule; removal needs a reason.
- Activity rows added to a locked report carry their post-submit flags.
- "Changed after approval" counts supplements filed against the report and
  shows the date on the project's own clock.
- The generic delete writes its "removed after submit" entry only after the
  delete happened.

12/09/2026: every role that may write daily reports may now do what only
the author, an admin or a project manager could (still with a reason);
the refusals below are for a read-only role.

Offline: the harness of test_dr_locked_report_everywhere (loaded from its
file).
"""
import asyncio
import importlib
import importlib.util
import os

import pytest

_HERE = os.path.dirname(os.path.abspath(__file__))
_spec = importlib.util.spec_from_file_location(
    "_locked_everywhere_harness_review", os.path.join(_HERE, "test_dr_locked_report_everywhere.py"))
E = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(E)

O = E.O
A, P1 = E.A, E.P1
REASON = E.REASON
db = E.db
base_world = E.base_world
world = E.world
_h, _doc, _audits, _report, _still_approved = E._h, E._doc, E._audits, E._report, E._still_approved


@pytest.fixture
def client(world, monkeypatch):
    from fastapi import APIRouter, Depends
    from fastapi.testclient import TestClient
    from services import project_access as pa
    app = O._app()
    api = APIRouter(prefix="/api")
    for name in E.MORE_ROUTERS + ["routers.mitigations_router"]:
        mod = importlib.import_module(name)
        if hasattr(mod, "get_db"):
            monkeypatch.setattr(mod, "get_db", lambda: world)
        if hasattr(mod, "write_audit"):
            monkeypatch.setattr(mod, "write_audit", importlib.import_module(
                "routers.field_events_router").write_audit)
        api.include_router(mod.router)
    app.include_router(api, dependencies=[Depends(pa.enforce_project_scope)])
    return TestClient(app)


def _ctx(uid):
    return O.D.F._ctx(uid)


# ---------------------------------------------------------------- assistant
@pytest.mark.parametrize("tool", ["create_delay", "create_safety_event", "create_qc_issue"])
@pytest.mark.parametrize("uid", ["super1", "super2", "pm1"])
def test_assistant_never_adds_to_a_locked_report(world, monkeypatch, tool, uid):
    from services import copilot_tools as ct
    monkeypatch.setattr(ct, "get_db", lambda: world)
    ctx = {**_ctx(uid), "daily_report_id": "drAp"}
    err = asyncio.run(ct._daily_report_guard(ctx, tool, {"description": "wind"}))
    assert err and "locked" in err["error"], (uid, tool, err)
    # A draft is still fine for its author.
    world.daily_reports.docs.append({"id": "drDraft1", "tenant_id": A, "project_id": P1,
                                     "status": "draft", "prepared_by": "super1",
                                     "report_date": "2026-11-08"})
    ok = asyncio.run(ct._daily_report_guard({**_ctx("super1"), "daily_report_id": "drDraft1"},
                                            tool, {}))
    assert ok is None


# ---------------------------------------------------------------- coordination re-link
def test_coordination_event_moved_onto_someone_elses_approved_report_needs_reason(client, db):
    db.coordination_events.docs.append({
        "id": "ceB", "tenant_id": A, "project_id": P1, "created_by_user_id": "super2",
        "summary": "call", "linked_daily_report_id": None,
        "occurred_at": "2026-11-03T10:00:00+00:00", "channel": "email",
        "direction": "inbound", "other_party_name": "X", "topic": "other",
        "created_at": "2026-11-03T10:00:00+00:00", "deleted_at": None})
    r = client.patch("/api/coordination-events/ceB",
                     json={"linked_daily_report_id": "drAp", "edit_reason": REASON},
                     headers=_h("viewer1"))
    assert r.status_code == 403, r.text[:300]
    assert _doc(db.coordination_events, "ceB")["linked_daily_report_id"] is None
    # Any daily-report writer may, but only with a reason (12/09/2026).
    for uid in ("pm1", "admin1", "super2"):
        r = client.patch("/api/coordination-events/ceB",
                         json={"linked_daily_report_id": "drAp"}, headers=_h(uid))
        assert r.status_code == 422, (uid, r.text[:300])
        assert _doc(db.coordination_events, "ceB")["linked_daily_report_id"] is None
    r = client.patch("/api/coordination-events/ceB",
                     json={"linked_daily_report_id": "drAp", "edit_reason": REASON},
                     headers=_h("super2"))
    assert r.status_code == 200, r.text[:300]
    assert _doc(db.coordination_events, "ceB")["linked_daily_report_id"] == "drAp"


# ---------------------------------------------------------------- mitigations
def _seed_mitigation(db):
    d = _doc(db.delays, "dlAp")
    d.update({"active_scenarios": ["mA"], "per_task_impacts": [], "linked_task_ids": []})
    db.mitigations.docs.append({
        "id": "mA", "tenant_id": A, "project_id": P1, "linked_delay_id": "dlAp",
        "strategy_name": "Add crew", "assumption": "crew free",
        "proposed_action_description": "add a crew", "decision_status": "proposed",
        "proposed_at": "2026-11-03T10:00:00+00:00", "created_at": "2026-11-03T10:00:00+00:00",
        "updated_at": "2026-11-03T10:00:00+00:00", "estimated_schedule_impact_days": 2})


@pytest.mark.parametrize("uid", ["viewer1"])
def test_mitigation_choose_refused_for_read_only(client, db, uid):
    _seed_mitigation(db)
    r = client.post("/api/mitigations/mA/choose",
                    json={"decision_rationale": None, "edit_reason": REASON}, headers=_h(uid))
    assert r.status_code == 403, (uid, r.text[:300])
    assert _doc(db.delays, "dlAp").get("chosen_mitigation_id") is None
    assert _doc(db.mitigations, "mA")["decision_status"] == "proposed"


@pytest.mark.parametrize("uid", ["super1", "super2", "foreman1"])
def test_mitigation_choose_and_revert_by_any_writer_with_reason(client, db, uid):
    _seed_mitigation(db)
    r = client.post("/api/mitigations/mA/choose", json={"decision_rationale": None},
                    headers=_h(uid))
    assert r.status_code == 422, r.text[:300]
    assert _doc(db.delays, "dlAp").get("chosen_mitigation_id") is None
    r = client.post("/api/mitigations/mA/choose",
                    json={"decision_rationale": None, "edit_reason": REASON},
                    headers=_h(uid))
    assert r.status_code == 200, r.text[:300]
    assert _doc(db.delays, "dlAp")["chosen_mitigation_id"] == "mA"
    au = [a for a in _audits(db, "EVENT_EDITED_POST_SUBMIT") if a["record_id"] == "dlAp"]
    assert au and au[-1]["after_data"]["edit_reason"] == REASON
    # Reverting: a read-only role refused, a writer needs a reason.
    assert client.post("/api/mitigations/mA/unchoose", json={"edit_reason": REASON},
                       headers=_h("viewer1")).status_code == 403
    assert client.post("/api/mitigations/mA/unchoose", headers=_h(uid)).status_code == 422
    other = "putting the original days back"
    r = client.post("/api/mitigations/mA/unchoose", json={"edit_reason": other},
                    headers=_h(uid))
    assert r.status_code == 200, r.text[:300]
    assert _doc(db.delays, "dlAp")["chosen_mitigation_id"] is None
    au = [a for a in _audits(db, "EVENT_EDITED_POST_SUBMIT") if a["record_id"] == "dlAp"]
    assert au[-1]["after_data"]["edit_reason"] == other
    _still_approved(db)


def test_mitigation_rationale_counts_as_reason(client, db):
    _seed_mitigation(db)
    r = client.post("/api/mitigations/mA/choose",
                    json={"decision_rationale": "cheapest option that keeps the date"},
                    headers=_h("super1"))
    assert r.status_code == 200, r.text[:300]


# ---------------------------------------------------------------- supplement parent
@pytest.mark.parametrize("url,coll,rid,body", [
    ("/api/delays/{}", "delays", "dlSup", {"description": "changed"}),
    ("/api/safety-events/{}", "safety_events", "seSup", {"description": "changed"}),
    ("/api/deliveries/{}", "deliveries", "dvSup", {"vendor": "W"}),
    ("/api/photos/{}", "photos", "phSup", {"caption": "changed"}),
])
def test_dedicated_patch_checks_the_supplement_parent(client, db, url, coll, rid, body):
    # Filed by super2 on their own draft as a supplement to super1's
    # approved report (as before 12/08/2026), or with no container at all.
    base = {"id": rid, "tenant_id": A, "project_id": P1, "daily_report_id": None,
            "parent_daily_report_id": "drAp", "is_supplement": True,
            "created_at": "2026-11-05T10:00:00+00:00", "reported_by": "super2"}
    extra = {"delays": {"description": "wind", "status": "open", "date": "2026-11-03",
                        "linked_task_ids": [], "per_task_impacts": []},
             "safety_events": {"description": "trip", "severity": "minor",
                               "event_type": "near_miss", "status": "open"},
             "deliveries": {"vendor": "V", "status": "expected",
                            "delivery_date": "2026-11-03"},
             "photos": {"caption": "x", "captured_by": "super2",
                        "storage_path": f"ice/photos/{A}/s.jpg",
                        "captured_at": "2026-11-05T10:00:00+00:00"}}[coll]
    getattr(db, coll).docs.append({**base, **extra})
    snapshot = dict(_doc(getattr(db, coll), rid))
    r = client.patch(url.format(rid), json={**body, "edit_reason": REASON}, headers=_h("viewer1"))
    assert r.status_code == 403, (url, r.text[:300])
    assert _doc(getattr(db, coll), rid) == snapshot
    # A writer needs the reason for the approved parent report.
    r = client.patch(url.format(rid), json=body, headers=_h("super2"))
    assert r.status_code == 422, (url, r.text[:300])
    assert _doc(getattr(db, coll), rid) == snapshot


# ---------------------------------------------------------------- photo reviews
def _seed_review(db):
    db.photo_reviews.docs.append({"id": "rvAp", "tenant_id": A, "daily_report_id": "drAp",
                                  "lens": "combined", "text": "all clear",
                                  "created_by": "super1",
                                  "created_at": "2026-11-03T11:00:00+00:00"})


def test_photo_review_delete_on_locked_report(client, db):
    _seed_review(db)
    r = client.delete("/api/photo-reviews/rvAp", params={"reason": REASON},
                      headers=_h("viewer1"))
    assert r.status_code == 403, r.text[:200]
    assert client.delete("/api/photo-reviews/rvAp", headers=_h("super2")).status_code == 422
    assert _doc(db.photo_reviews, "rvAp")
    r = client.delete("/api/photo-reviews/rvAp", params={"reason": REASON}, headers=_h("super2"))
    assert r.status_code == 200 and r.json()["ok"] is True
    assert _doc(db.photo_reviews, "rvAp") is None
    au = _audits(db, "EVENT_DELETED_POST_SUBMIT")
    assert au[-1]["record_id"] == "rvAp" and au[-1]["after_data"]["reason"] == REASON


def test_photo_review_save_on_locked_report(client, db, monkeypatch):
    from routers import photo_tray_router as ptr
    from services import photo_ai
    calls = []

    async def _review(**kw):
        calls.append(kw)
        return {"ok": True, "lens": "combined", "severity": "clear", "text": "fine",
                "photo_ids": kw.get("tray_ids")}
    monkeypatch.setattr(ptr, "_raise_if_photo_ai_unavailable", lambda: None)
    monkeypatch.setattr(photo_ai, "review_photos", _review)
    body = {"tray_ids": ["trAp"], "lens": "combined", "daily_report_id": "drAp"}
    r = client.post("/api/photo-tray/review", json={**body, "add_reason": REASON},
                    headers=_h("viewer1"))
    assert r.status_code == 403 and not calls  # refused before the AI runs
    # A writer without a reason: the review is shown but not saved.
    r = client.post("/api/photo-tray/review", json=body, headers=_h("super2"))
    assert r.status_code == 200, r.text[:300]
    assert "id" not in r.json() and not db.photo_reviews.docs
    r = client.post("/api/photo-tray/review", json={**body, "add_reason": REASON},
                    headers=_h("super2"))
    assert r.status_code == 200 and r.json().get("id")
    saved = _doc(db.photo_reviews, r.json()["id"])
    assert saved and saved["post_submit_added"] is True and saved["add_reason"] == REASON
    au = _audits(db, "EVENT_ADDED_POST_SUBMIT")
    assert au[-1]["record_id"] == saved["id"]


# ---------------------------------------------------------------- added rows flags
def test_grid_row_added_to_locked_report_carries_flags(client, db):
    r = client.post("/api/daily-reports/drAp/grid",
                    json={"schedule_activity_id": "t1", "add_reason": REASON},
                    headers=_h("super1"))
    assert r.status_code in (200, 201), r.text[:300]
    rows = [x for x in db.daily_report_activities.docs
            if x.get("daily_report_id") == "drAp" and x["id"] != "rowAp"]
    assert rows, "row not added"
    row = rows[-1]
    assert row.get("post_submit_added") is True and row.get("add_reason") == REASON
    assert row.get("added_by_post_submit") == "super1"
    _still_approved(db)


# ---------------------------------------------------------------- changed after approval
def test_supplement_counts_as_change_after_approval(world):
    from services.post_approval_changes import post_approval_changes
    world.audit_log.docs.append({
        "tenant_id": A, "op": "EVENT_ADDED_POST_SUBMIT", "table_name": "delays",
        "record_id": "dlNew", "actor_id": "super1",
        "created_at": "2026-12-08T15:00:00.000000+00:00",
        "after_data": {"id": "dlNew", "daily_report_id": "drToday-super2",
                       "parent_daily_report_id": "drAp", "add_reason": REASON}})
    cap = asyncio.run(post_approval_changes(world, A, _report(world)))
    assert cap and cap["count"] == 1 and cap["last_reason"] == REASON


def test_change_date_uses_the_project_clock():
    from services.post_approval_changes import format_date_mdy
    # 8:30 PM Eastern on 12/08/2026 is stored as 01:30 UTC on 12/09.
    assert format_date_mdy("2026-12-09T01:30:00+00:00") == "12/08/2026"
    assert format_date_mdy("2026-12-09T01:30:00+00:00", "America/Los_Angeles") == "12/08/2026"
    assert format_date_mdy("2026-12-09T15:30:00+00:00") == "12/09/2026"


# ---------------------------------------------------------------- generic delete order
def test_crud_delete_audits_only_after_the_delete(client, db, monkeypatch):
    coll = db.safety_events

    class _NoMatch:
        matched_count = modified_count = deleted_count = 0

    async def _miss(*a, **k):  # someone else removed it first
        return _NoMatch()
    monkeypatch.setattr(coll, "delete_one", _miss)
    r = client.delete("/api/crud/safety-events/seAp", params={"reason": REASON},
                      headers=_h("super1"))
    assert r.status_code == 200, r.text[:300]
    assert not [a for a in _audits(db, "EVENT_DELETED_POST_SUBMIT") if a["record_id"] == "seAp"]
