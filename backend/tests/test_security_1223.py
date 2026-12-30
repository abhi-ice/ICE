"""Security review fixes, 12/23/2026."""
import asyncio
import json

import pytest

from services import body_limit
from services.patch_fields import PROTECTED_FIELDS
from services.copilot_tools import _role_refusal


def _run(mw, scope, body_chunks):
    sent = []
    msgs = [{"type": "http.request", "body": c, "more_body": i < len(body_chunks) - 1}
            for i, c in enumerate(body_chunks)]

    async def receive():
        return msgs.pop(0) if msgs else {"type": "http.disconnect"}

    async def send(m):
        sent.append(m)
    asyncio.run(mw(scope, receive, send))
    return sent


def _scope(path="/api/daily-reports", ctype=b"application/json", length=None, method="POST"):
    h = [(b"content-type", ctype)]
    if length is not None:
        h.append((b"content-length", str(length).encode()))
    return {"type": "http", "method": method, "path": path, "headers": h}


def test_oversized_json_body_is_refused(monkeypatch):
    monkeypatch.setenv("MAX_JSON_BODY_MB", "1")
    called = []

    async def app(scope, receive, send):
        called.append(True)
    mw = body_limit.BodySizeLimitMiddleware(app)
    sent = _run(mw, _scope(length=2 * 1024 * 1024), [b"x"])
    assert sent[0]["status"] == 413 and not called
    # no length header: counted while reading
    sent = _run(mw, _scope(), [b"x" * 600_000, b"x" * 600_000])
    assert sent[0]["status"] == 413 and not called


def test_normal_body_and_uploads_pass(monkeypatch):
    monkeypatch.setenv("MAX_JSON_BODY_MB", "1")
    got = []

    async def app(scope, receive, send):
        m = await receive()
        got.append(m["body"])
    mw = body_limit.BodySizeLimitMiddleware(app)
    _run(mw, _scope(), [b'{"notes":"ok"}'])
    assert got == [b'{"notes":"ok"}']
    assert not body_limit.is_limited(_scope(ctype=b"multipart/form-data; boundary=x"))
    assert not body_limit.is_limited(_scope(path="/api/internal/ms-project/results"))
    assert not body_limit.is_limited(_scope(method="GET"))


def test_creator_fields_cannot_be_set_by_an_edit():
    for f in ("reported_by", "opened_by", "created_by_user_id", "created_by"):
        assert f in PROTECTED_FIELDS


@pytest.mark.parametrize("role", ["super", "foreman", "pe"])
def test_assistant_change_orders_managers_only(role):
    for tool in ("update_entity", "delete_entity"):
        assert _role_refusal(tool, {"entity_type": "change_order", "fields": {"amount": 1}}, role)
    assert _role_refusal("update_entity", {"entity_type": "change_order", "fields": {"amount": 1}}, "pm") is None


def test_assistant_rate_limit():
    from fastapi import HTTPException
    from routers.system_router import _check_assistant_rate, _assistant_calls
    _assistant_calls.pop("u-rate", None)
    for i in range(20):
        _check_assistant_rate("u-rate", now=1000.0 + i)
    with pytest.raises(HTTPException) as e:
        _check_assistant_rate("u-rate", now=1030.0)
    assert e.value.status_code == 429
    _check_assistant_rate("u-rate", now=1070.0)  # window moved on


# ---- regression 12/23/2026 ----
def test_manager_opened_draft_only_opener_or_manager_may_delete():
    from fastapi import HTTPException
    from services.edit_permissions import ensure_can_delete_report
    dr = {"status": "draft", "prepared_by": None, "created_by": None, "opened_by": "admin-1"}
    sup = {"user": {"id": "super-1", "role": "super"}, "role": "super"}
    with pytest.raises(HTTPException):
        ensure_can_delete_report(sup, dr)
    ensure_can_delete_report({"user": {"id": "admin-1", "role": "admin"}, "role": "admin"}, dr)
    # a super's own draft stays theirs
    ensure_can_delete_report(sup, {"status": "draft", "prepared_by": "super-1"})


def test_negative_delay_days_refused():
    from pydantic import ValidationError
    from models import DelayCreate
    base = {"project_id": "p", "description": "d", "linked_task_ids": ["t"]}
    with pytest.raises(ValidationError):
        DelayCreate(**base, delay_days=-5)


def test_finite_number_wording():
    from server import plain_validation_message
    m = plain_validation_message({"type": "finite_number", "msg": "Input should be a finite number", "loc": ("body", "delay_days")})
    # 12/30/2026: plain field name and wording ("Delay days must be a number.").
    assert m == "Delay days must be a number." and "finite" not in m
