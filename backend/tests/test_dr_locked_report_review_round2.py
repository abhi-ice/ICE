"""Second review round on the 12/08/2026 locked-report work.

Reviewers found more ways around the "author, admin or project manager,
with a reason" rule for submitted and approved reports. Covered here:

- The assistant's change and delete tools, given a short id (the first
  characters of an id, as the app shows them), are checked against the
  same record they act on, so a record on a locked report is refused.
- Voice notes on a daily report follow the report's rules, both when one
  is added and when one is moved onto or off a report.
- Generating the AI narrative of a delay filed on someone else's approved
  report is refused; the author may, and it is in the audit log.
- The internal report PDF shows the "Changed after approval" note only to
  an admin, a project manager or the author, with the same name label as
  the report screen.
- An admin or project manager adding to a locked report gives a reason too.

12/09/2026: every role that may write daily reports may now do what only
the author, an admin or a project manager could (still with a reason); the
refusals below are for a read-only role.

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
    "_locked_everywhere_harness_round2", os.path.join(_HERE, "test_dr_locked_report_everywhere.py"))
E = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(E)

O = E.O
A, P1 = E.A, E.P1
REASON = E.REASON
db = E.db
base_world = E.base_world
world = E.world
_h, _doc, _audits, _report, _still_approved = E._h, E._doc, E._audits, E._report, E._still_approved

EXTRA = ["routers.iter4_router", "routers.iter6_router"]
HEX_ID = "abcdef0123456789abcdef0123456789"


@pytest.fixture
def client(world, monkeypatch):
    from fastapi import APIRouter, Depends
    from fastapi.testclient import TestClient
    from services import project_access as pa
    app = O._app()
    api = APIRouter(prefix="/api")
    for name in E.MORE_ROUTERS + EXTRA:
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


# ---------------------------------------------------------------- assistant short ids
@pytest.mark.parametrize("tool", ["delete_entity", "update_entity"])
@pytest.mark.parametrize("uid", ["super1", "super2", "pm1"])
def test_assistant_short_id_on_locked_report_is_refused(world, monkeypatch, tool, uid):
    from services import copilot_tools as ct
    monkeypatch.setattr(ct, "get_db", lambda: world)
    world.delays.docs.append({"id": HEX_ID, "tenant_id": A, "project_id": P1,
                              "daily_report_id": "drAp", "description": "wind",
                              "status": "open", "reported_by": "super1"})
    args = {"entity_type": "delay", "id": HEX_ID[:8]}
    if tool == "update_entity":
        args["fields"] = {"description": "changed"}
    err = asyncio.run(ct._daily_report_guard(_ctx(uid), tool, args))
    assert err and "locked" in err["error"], (uid, tool, err)
    rec = _doc(world.delays, HEX_ID)
    assert rec["description"] == "wind" and rec["status"] == "open"


def test_assistant_short_id_on_someone_elses_draft_is_allowed(world, monkeypatch):
    from services import copilot_tools as ct
    monkeypatch.setattr(ct, "get_db", lambda: world)
    world.daily_reports.docs.append({"id": "drDraftS1", "tenant_id": A, "project_id": P1,
                                     "status": "draft", "prepared_by": "super1",
                                     "report_date": "2026-11-08"})
    world.delays.docs.append({"id": HEX_ID, "tenant_id": A, "project_id": P1,
                              "daily_report_id": "drDraftS1", "description": "wind",
                              "status": "open", "reported_by": "super1"})
    # 12/09/2026: another superintendent may change someone else's draft.
    err = asyncio.run(ct._daily_report_guard(
        _ctx("super2"), "delete_entity", {"entity_type": "delay", "id": HEX_ID[:8]}))
    assert err is None, err
    ok = asyncio.run(ct._daily_report_guard(
        _ctx("super1"), "delete_entity", {"entity_type": "delay", "id": HEX_ID[:8]}))
    assert ok is None


# ---------------------------------------------------------------- voice notes
def _annotate(client, uid, reason=None, report="drAp"):
    data = {"kind": "voice_note", "linked_entity_type": "daily_report",
            "linked_entity_id": report}
    if reason:
        data["add_reason"] = reason
    return client.post("/api/voice/annotate", data=data,
                       files={"file": ("n.webm", b"\x1aE\xdf\xa3abc", "audio/webm")}, headers=_h(uid))


def test_voice_note_added_to_locked_report(client, db):
    before = len(db.voice_annotations.docs)
    r = _annotate(client, "viewer1", REASON)
    assert r.status_code == 403, r.text[:300]
    assert _annotate(client, "super2").status_code == 422
    assert len(db.voice_annotations.docs) == before
    r = _annotate(client, "super2", REASON)
    assert r.status_code == 200, r.text[:300]
    note = _doc(db.voice_annotations, r.json()["id"])
    assert note["add_reason"] == REASON and note["post_submit_added"] is True
    au = _audits(db, "EVENT_ADDED_POST_SUBMIT")[-1]
    assert au["record_id"] == note["id"] and au["after_data"]["add_reason"] == REASON
    _still_approved(db)
    # Admins and project managers give a reason too.
    assert _annotate(client, "pm1").status_code == 422
    assert _annotate(client, "pm1", REASON).status_code == 200


def test_voice_note_on_someone_elses_draft(client, db):
    db.daily_reports.docs.append({"id": "drDraftS1", "tenant_id": A, "project_id": P1,
                                  "status": "draft", "prepared_by": "super1",
                                  "report_date": "2026-11-08"})
    assert _annotate(client, "viewer1", report="drDraftS1").status_code == 403
    assert _annotate(client, "super2", report="drDraftS1").status_code == 200
    assert _annotate(client, "super1", report="drDraftS1").status_code == 200


def _seed_note(db, report="drAp"):
    db.voice_annotations.docs.append({
        "id": "vaAp", "tenant_id": A, "created_by": "super1", "kind": "voice_note",
        "audio_url": "a/x", "linked_entity_type": "daily_report",
        "linked_entity_id": report, "created_at": "2026-11-03T10:00:00+00:00"})


def test_voice_note_moved_off_locked_report(client, db):
    _seed_note(db)
    move = {"linked_entity_type": "delay", "linked_entity_id": "dlAp"}
    r = client.patch("/api/voice-annotations/vaAp", json={**move, "edit_reason": REASON},
                     headers=_h("viewer1"))
    assert r.status_code == 403, r.text[:300]
    r = client.patch("/api/voice-annotations/vaAp", json=move, headers=_h("super2"))
    assert r.status_code == 422, r.text[:300]
    assert _doc(db.voice_annotations, "vaAp")["linked_entity_id"] == "drAp"
    r = client.patch("/api/voice-annotations/vaAp", json={**move, "edit_reason": REASON},
                     headers=_h("super2"))
    assert r.status_code == 200, r.text[:300]
    note = _doc(db.voice_annotations, "vaAp")
    assert note["linked_entity_id"] == "dlAp" and note["last_edit_reason"] == REASON
    au = _audits(db, "EVENT_EDITED_POST_SUBMIT")[-1]
    assert au["record_id"] == "vaAp" and au["after_data"]["edit_reason"] == REASON
    assert au["after_data"]["daily_report_ids"] == ["drAp"]
    _still_approved(db)


def test_voice_note_moved_onto_someone_elses_locked_report(client, db):
    db.voice_annotations.docs.append({
        "id": "vaFree", "tenant_id": A, "created_by": "super2", "kind": "voice_note",
        "audio_url": "a/y", "created_at": "2026-11-03T10:00:00+00:00"})
    move = {"linked_entity_type": "daily_report", "linked_entity_id": "drAp"}
    r = client.patch("/api/voice-annotations/vaFree", json=move, headers=_h("super2"))
    assert r.status_code == 422, r.text[:300]  # a reason is needed
    assert _doc(db.voice_annotations, "vaFree").get("linked_entity_id") is None
    r = client.patch("/api/voice-annotations/vaFree", json={**move, "edit_reason": REASON},
                     headers=_h("super2"))
    assert r.status_code == 200, r.text[:300]
    assert _doc(db.voice_annotations, "vaFree")["linked_entity_id"] == "drAp"


# ---------------------------------------------------------------- AI delay narrative
def test_ai_delay_report_on_locked_report(client, db, monkeypatch):
    from services import ai_agents, ai_unavailable
    monkeypatch.setattr(ai_unavailable, "ensure_ai_available", lambda *a, **k: None)

    async def _gen(**kw):
        return "narrative"
    monkeypatch.setattr(ai_agents, "generate_delay_report", _gen)
    _doc(db.delays, "dlAp").setdefault("severity", "minor")
    r = client.post("/api/delays/dlAp/generate-ai-report", headers=_h("viewer1"))
    assert r.status_code == 403, r.text[:300]
    assert not _doc(db.delays, "dlAp").get("ai_report")
    r = client.post("/api/delays/dlAp/generate-ai-report", headers=_h("super2"))
    assert r.status_code == 200, r.text[:300]
    assert _doc(db.delays, "dlAp")["ai_report"] == "narrative"
    au = _audits(db, "DELAY_AI_REPORT_GENERATED")
    assert au and au[-1]["record_id"] == "dlAp" and au[-1]["actor_id"] == "super2"
    _still_approved(db)


# ---------------------------------------------------------------- internal PDF note
def test_internal_pdf_note_for_every_writer_not_viewers(client, db, monkeypatch):
    from services import pdf_safety
    seen = {}

    async def _render(html, *a, **k):
        seen["html"] = html
        return b"%PDF-1.4"
    monkeypatch.setattr(pdf_safety, "arender_pdf", _render)
    r = client.patch("/api/daily-reports/drAp", json={"notes": "n2", "edit_reason": REASON},
                     headers=_h("super1"))
    assert r.status_code == 200, r.text[:300]
    for uid, shown in (("super1", True), ("pm1", True), ("admin1", True),
                       ("super2", True), ("viewer1", False)):
        seen.clear()
        r = client.get("/api/daily-reports/drAp/pdf-rich", params={"mode": "internal"},
                       headers=_h(uid))
        assert r.status_code == 200, (uid, r.text[:300])
        html = seen["html"]
        assert ("Changed after approval" in html) is shown, uid
        if shown:
            # The same name label as the report screen.
            screen = client.get("/api/daily-reports/drAp/context", headers=_h(uid)).json()[
                "changed_after_approval"]
            assert screen["last_changed_by_name"] == "Super1"
            assert "by Super1" in html and REASON in html


# ---------------------------------------------------------------- admin / PM add
@pytest.mark.parametrize("uid", ["admin1", "pm1"])
def test_admin_and_pm_add_to_locked_report_need_a_reason(client, db, uid):
    body = {"daily_report_id": "drAp", "trade": "Plumbing", "headcount": 2}
    r = client.post("/api/daily-reports/drAp/presence", json=body, headers=_h(uid))
    assert r.status_code == 422, r.text[:300]
    r = client.post("/api/daily-reports/drAp/presence", json={**body, "add_reason": REASON},
                    headers=_h(uid))
    assert r.status_code == 200, r.text[:300]
    assert _audits(db, "EVENT_ADDED_POST_SUBMIT")[-1]["after_data"]["add_reason"] == REASON
    _still_approved(db)
