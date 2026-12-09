"""Live branch (hotfix/lookahead-forecast): the submitted / approved report
rule on the routes QA testing of live's code found open on 12/08/2026.

On live's code, before this fix:
- another superintendent could delete a delay and remove a photo from
  someone else's approved report (no check at all on DELETE /delays and on
  photo removal);
- nobody, not even the author, could change the weather or the daily notes
  ("edit_reason: Extra inputs are not permitted") or the crews of a
  submitted or approved report.

Now (12/09/2026): every role that may write daily reports (not only the
report's author, an admin or a project manager) may do these with a reason
(10-500 characters); the report stays approved; the audit entry carries the
reason given with that request; a read-only role gets 403.

Offline: the harness of test_dr_locked_report_everywhere (loaded from its
file).
"""
import importlib.util
import os

import pytest

_HERE = os.path.dirname(os.path.abspath(__file__))
_spec = importlib.util.spec_from_file_location(
    "_locked_everywhere_harness_live", os.path.join(_HERE, "test_dr_locked_report_everywhere.py"))
E = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(E)

O = E.O
A, P1 = E.A, E.P1
REASON = E.REASON
db = E.db
base_world = E.base_world
world = E.world
client = E.client
_h, _doc, _audits, _report, _still_approved = E._h, E._doc, E._audits, E._report, E._still_approved


def _forbidden(r, label=""):
    assert r.status_code == 403, (label, r.status_code, r.text[:300])


def test_other_super_deletes_delay_on_approved_report_with_reason(client, db):
    _forbidden(client.delete("/api/delays/dlAp", params={"reason": REASON}, headers=_h("viewer1")))
    assert _doc(db.delays, "dlAp") is not None
    # Another superintendent needs a reason; with one the delay goes and the
    # removal is recorded with that reason. The report stays approved.
    r = client.delete("/api/delays/dlAp", headers=_h("super2"))
    assert r.status_code == 422, r.text[:200]
    assert _doc(db.delays, "dlAp") is not None
    reason = "logged twice by mistake on this day"
    r = client.delete("/api/delays/dlAp", params={"reason": reason}, headers=_h("super2"))
    assert r.status_code == 200, r.text[:300]
    assert _doc(db.delays, "dlAp") is None
    entry = _audits(db, "EVENT_DELETED_POST_SUBMIT")[-1]
    assert entry["record_id"] == "dlAp" and entry["after_data"]["reason"] == reason
    _still_approved(db)


def test_other_super_removes_photo_on_approved_report_with_reason(client, db):
    for url in ("/api/photo-tags/phAp", "/api/crud/photos/phAp2"):
        _forbidden(client.delete(url, params={"reason": REASON}, headers=_h("viewer1")), url)
    assert _doc(db.photos, "phAp") is not None and _doc(db.photos, "phAp2") is not None
    for url in ("/api/photo-tags/phAp", "/api/crud/photos/phAp2"):
        r = client.delete(url, params={"reason": REASON}, headers=_h("super2"))
        assert r.status_code == 200, (url, r.text[:300])
    _still_approved(db)


def test_coordination_delete_on_approved_report(client, db):
    # Logged by super1 on super1's approved report; another superintendent
    # may remove it with a reason (12/09/2026), a viewer may not.
    db.coordination_events.docs.append({
        "id": "ceAp", "tenant_id": A, "project_id": P1, "created_by_user_id": "super1",
        "summary": "call", "linked_daily_report_id": "drAp", "deleted_at": None})
    _forbidden(client.delete("/api/coordination-events/ceAp", params={"reason": REASON},
                             headers=_h("viewer1")))
    assert _doc(db.coordination_events, "ceAp").get("deleted_at") is None
    r = client.delete("/api/coordination-events/ceAp", headers=_h("super2"))
    assert r.status_code == 422, r.text[:200]
    r = client.delete("/api/coordination-events/ceAp", params={"reason": REASON},
                      headers=_h("super2"))
    assert r.status_code == 200, r.text[:300]
    assert _doc(db.coordination_events, "ceAp").get("deleted_at")
    assert _audits(db, "EVENT_DELETED_POST_SUBMIT")[-1]["after_data"]["reason"] == REASON
    _still_approved(db)


@pytest.mark.parametrize("body", [
    {"notes": "corrected notes for the day"},
    {"weather_conditions": "Rain", "weather_temp_high_f": 50},
])
def test_author_changes_weather_and_notes_on_approved_report(client, db, body):
    # Live's screens already send edit_reason with these saves; the server
    # used to refuse the field itself ("Extra inputs are not permitted").
    r = client.patch("/api/daily-reports/drAp", json={**body, "edit_reason": REASON},
                     headers=_h("super1"))
    assert r.status_code == 200, r.text[:300]
    rep = _report(db)
    for k, v in body.items():
        assert rep[k] == v
    assert "edit_reason" not in rep
    _still_approved(db)
    entry = _audits(db, "REPORT_EDITED_POST_SUBMIT")[-1]
    assert entry["after_data"]["edit_reason"] == REASON
    r = client.patch("/api/daily-reports/drAp", json={**body, "edit_reason": REASON},
                     headers=_h("super2"))
    assert r.status_code == 200, r.text[:300]
    _still_approved(db)
    _forbidden(client.patch("/api/daily-reports/drAp", json={**body, "edit_reason": REASON},
                            headers=_h("viewer1")))


def test_other_super_sees_the_changed_after_approval_note(client, db):
    client.patch("/api/daily-reports/drAp", json={"notes": "n2", "edit_reason": REASON},
                 headers=_h("super1"))
    cap = client.get("/api/daily-reports/drAp/context", headers=_h("super2")).json()
    assert cap["changed_after_approval"]["count"] == 1
    cap = client.get("/api/daily-reports/drAp/context", headers=_h("viewer1")).json()
    assert cap["changed_after_approval"] is None
    cap = client.get("/api/daily-reports/drAp/context", headers=_h("pm1")).json()
    assert cap["changed_after_approval"]["count"] == 1
    assert cap["changed_after_approval"]["last_reason"] == REASON
