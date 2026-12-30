"""Duplicate-save guard for create requests (regression 12/08/2026, #12 / #85).

A phone that loses the answer to a save (the server stored it, the reply
never arrived) keeps the save in its offline queue and sends it again later.
A second tap on Save sends the same request twice. Without a guard each copy
made its own record (two delays, two safety events ...).

The website now sends an "Idempotency-Key" header with every save it may
queue: a key made once per save (once per open form, for the issue forms),
and the offline queue sends the SAME key on every replay. This middleware
remembers the answer to the first POST that carried a key and gives that
same answer to every repeat, without running the save again:

  * the memory is per company, per user, per address, per key and per
    request body, kept in db.idempotency_keys for 24 hours (TTL index);
  * a repeat that arrives while the first copy is still running waits for
    it (up to WAIT_SECONDS) and then gets its answer;
  * only successful answers (2xx) are remembered. A refused or failed save
    leaves no trace, so sending it again runs it again.

Saves are never refused because of this guard: a request with no key, a
key that was never seen, a body that is not small JSON, a request with no
usable sign-in, or any database trouble here all behave exactly as before.
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import time
from datetime import datetime, timezone
from typing import Optional

log = logging.getLogger(__name__)

COLLECTION = "idempotency_keys"
HEADER = b"idempotency-key"
TTL_SECONDS = 24 * 3600
MAX_KEY_LEN = 200
MAX_REQUEST_BYTES = 1024 * 1024        # larger bodies (uploads) are not guarded
# 12/23/2026 security review: answers over this size are not stored (a
# save's answer is one record, far smaller), and each user may hold at
# most MAX_ACTIVE_KEYS_PER_USER stored answers; past that, saves simply
# run unguarded (never refused) until old ones expire.
MAX_STORED_RESPONSE_BYTES = 128 * 1024
MAX_ACTIVE_KEYS_PER_USER = 500
WAIT_SECONDS = 20.0
POLL_SECONDS = 0.2
MAX_POLL_SECONDS = 1.0
STALE_PENDING_SECONDS = 120.0           # a claim left by a crashed request
REPLAY_HEADER = b"idempotent-replayed"

# Never guarded: sign-in and similar routes (their answers carry tokens).
_EXEMPT_PREFIXES = ("/api/auth/",)
# Only the daily report saves the website can queue offline are guarded
# (12/23/2026 security review): the same list as QUEUEABLE_PREFIXES in
# frontend/src/lib/drOfflineSync.js. Search, previews and other routes
# that only read are never stored.
GUARDED_PARTS = (
    "/daily-reports/", "/daily-presence", "/daily-report-activities/",
    "/delays", "/safety-events", "/qc-issues", "/rfis", "/deliveries",
    "/coordination-events", "/photo-tags", "/photo-tray/attach-to-dr",
)

_index_ready = False


def _get_db():
    from database import get_db
    return get_db()


async def _ensure_index(db) -> None:
    global _index_ready
    if _index_ready:
        return
    try:
        await db[COLLECTION].create_index("created_at", expireAfterSeconds=TTL_SECONDS)
        await db[COLLECTION].create_index("user_id")
        _index_ready = True
    except Exception as exc:  # never blocks a save
        log.debug("idempotency index not created: %s", type(exc).__name__)


def reset_for_tests() -> None:
    global _index_ready
    _index_ready = False


def _header(scope, name: bytes) -> Optional[str]:
    for k, v in scope.get("headers") or []:
        if k.lower() == name:
            try:
                return v.decode("latin-1").strip()
            except Exception:
                return None
    return None


def is_guarded_request(method: str, path: str) -> bool:
    if (method or "").upper() != "POST":
        return False
    if not (path == "/api" or path.startswith("/api/")):
        return False
    if any(path.startswith(p) for p in _EXEMPT_PREFIXES):
        return False
    return any(part in path for part in GUARDED_PARTS)


def _caller(scope) -> Optional[tuple[str, str]]:
    """(company id, user id) from the sign-in token, or None. Only the
    token's signature is checked here; before a stored answer is given back,
    _still_signed_in runs the full sign-in check, so a stored answer only goes
    back to the same signed-in user who got it the first time."""
    raw = _header(scope, b"authorization") or ""
    scheme, _, token = raw.partition(" ")
    if scheme.lower() != "bearer" or not token.strip():
        return None
    try:
        from auth import decode_token
        claims = decode_token(token.strip())
    except Exception:
        return None
    user_id = claims.get("sub")
    tenant_id = _header(scope, b"x-tenant-id") or claims.get("tid") or claims.get("tenant_id")
    if not user_id or not tenant_id:
        return None
    return str(tenant_id), str(user_id)


async def _still_signed_in(scope) -> bool:
    """True when the sign-in token is still valid in full: the user exists
    and the token was not retired (the same check every route runs through
    require_tenant). Only used before giving back a stored answer."""
    raw = _header(scope, b"authorization") or ""
    scheme, _, token = raw.partition(" ")
    if scheme.lower() != "bearer" or not token.strip():
        return False
    try:
        from auth import _resolve_via_jwt
        return (await _resolve_via_jwt(token.strip())) is not None
    except Exception:
        return False


def _canonical_body(body: bytes) -> Optional[str]:
    if not body:
        return ""
    try:
        return json.dumps(json.loads(body), sort_keys=True, separators=(",", ":"))
    except Exception:
        return None


def fingerprint(*, tenant_id: str, user_id: str, path: str, key: str, body: str) -> str:
    raw = "\x1f".join([tenant_id, user_id, path, key, body])
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


async def _read_body(receive) -> tuple[bytes, list, bool]:
    """Read the whole request body. Returns (body, messages, too_big)."""
    messages = []
    chunks = []
    size = 0
    too_big = False
    while True:
        msg = await receive()
        messages.append(msg)
        if msg.get("type") != "http.request":
            break
        part = msg.get("body") or b""
        size += len(part)
        if size > MAX_REQUEST_BYTES:
            too_big = True
        else:
            chunks.append(part)
        if not msg.get("more_body"):
            break
    return b"".join(chunks), messages, too_big


def _replaying_receive(messages: list, receive):
    queue = list(messages)

    async def _receive():
        if queue:
            return queue.pop(0)
        return await receive()
    return _receive


async def _send_stored(send, doc: dict) -> None:
    body = bytes(doc.get("body") or b"")
    headers = [
        (b"content-type", (doc.get("content_type") or "application/json").encode("latin-1")),
        (b"content-length", str(len(body)).encode("ascii")),
        (REPLAY_HEADER, b"true"),
        (b"cache-control", b"no-store"),
    ]
    await send({"type": "http.response.start",
                "status": int(doc.get("status") or 200), "headers": headers})
    await send({"type": "http.response.body", "body": body})


def _age_seconds(doc: dict) -> float:
    created = doc.get("created_at")
    if not isinstance(created, datetime):
        return 0.0
    if created.tzinfo is None:
        created = created.replace(tzinfo=timezone.utc)
    return (datetime.now(timezone.utc) - created).total_seconds()


async def _claim(db, fp: str, meta: dict) -> tuple[str, Optional[dict]]:
    """Try to claim the key. Returns ("claimed", None), ("done", doc) when an
    answer is stored, or ("busy", doc) when another copy is still running."""
    from pymongo.errors import DuplicateKeyError
    try:
        await db[COLLECTION].insert_one({
            "_id": fp, "state": "pending",
            "created_at": datetime.now(timezone.utc), **meta,
        })
        return "claimed", None
    except DuplicateKeyError:
        pass
    doc = await db[COLLECTION].find_one({"_id": fp})
    if doc is None:
        return await _claim_once_more(db, fp, meta)
    if doc.get("state") == "done":
        return "done", doc
    if _age_seconds(doc) > STALE_PENDING_SECONDS:
        # Left behind by a request that never finished: take it over.
        res = await db[COLLECTION].delete_one({"_id": fp, "state": "pending",
                                                "created_at": doc.get("created_at")})
        if getattr(res, "deleted_count", 0):
            return await _claim_once_more(db, fp, meta)
    return "busy", doc


async def _claim_once_more(db, fp: str, meta: dict) -> tuple[str, Optional[dict]]:
    from pymongo.errors import DuplicateKeyError
    try:
        await db[COLLECTION].insert_one({
            "_id": fp, "state": "pending",
            "created_at": datetime.now(timezone.utc), **meta,
        })
        return "claimed", None
    except DuplicateKeyError:
        doc = await db[COLLECTION].find_one({"_id": fp})
        if doc and doc.get("state") == "done":
            return "done", doc
        return "busy", doc


async def _wait_for_answer(db, fp: str, meta: dict) -> tuple[str, Optional[dict]]:
    """A copy of this save is running. Wait for its answer; if it fails (its
    claim disappears) claim the key and run this copy instead."""
    deadline = time.monotonic() + WAIT_SECONDS
    pause = POLL_SECONDS
    while time.monotonic() < deadline:
        await asyncio.sleep(pause)
        pause = min(MAX_POLL_SECONDS, pause * 1.5)  # back off: fewer reads
        doc = await db[COLLECTION].find_one({"_id": fp})
        if doc is None:
            state, doc = await _claim_once_more(db, fp, meta)
            if state != "busy":
                return state, doc
        elif doc.get("state") == "done":
            return "done", doc
    return "timeout", None


class IdempotencyMiddleware:
    """Plain ASGI middleware. Only POST requests under /api that carry an
    Idempotency-Key header are looked at; everything else passes straight
    through."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope.get("type") != "http" or not is_guarded_request(
                scope.get("method") or "", scope.get("path") or ""):
            await self.app(scope, receive, send)
            return
        key = _header(scope, HEADER)
        if not key or len(key) > MAX_KEY_LEN:
            await self.app(scope, receive, send)
            return
        ctype = (_header(scope, b"content-type") or "").lower()
        if ctype and "json" not in ctype:
            # Uploads and forms are not guarded (their own queues dedupe).
            await self.app(scope, receive, send)
            return
        caller = _caller(scope)
        if caller is None:
            await self.app(scope, receive, send)
            return

        body, messages, too_big = await _read_body(receive)
        receive = _replaying_receive(messages, receive)
        canonical = None if too_big else _canonical_body(body)
        if canonical is None:
            await self.app(scope, receive, send)
            return

        tenant_id, user_id = caller
        path = scope.get("path") or ""
        fp = fingerprint(tenant_id=tenant_id, user_id=user_id, path=path,
                         key=key, body=canonical)
        meta = {"tenant_id": tenant_id, "user_id": user_id, "path": path}
        try:
            db = _get_db()
            await _ensure_index(db)
            if await _over_user_limit(db, fp, tenant_id, user_id):
                log.warning("idempotency: user %s has %s+ stored answers; not guarding",
                            user_id, MAX_ACTIVE_KEYS_PER_USER)
                await self.app(scope, receive, send)
                return
            state, doc = await _claim(db, fp, meta)
            if state == "busy":
                state, doc = await _wait_for_answer(db, fp, meta)
        except Exception as exc:
            log.warning("idempotency check skipped (%s)", type(exc).__name__)
            await self.app(scope, receive, send)
            return

        if state == "done" and doc is not None and not await _still_signed_in(scope):
            # 12/23/2026: a retired sign-in (password reset, removed from the
            # company) gets no stored answer; the route refuses it as usual.
            await self.app(scope, receive, send)
            return
        if state == "done" and doc is not None:
            log.info("idempotency: repeat of %s answered from the first save", path)
            await _send_stored(send, doc)
            return
        if state != "claimed":
            # The first copy is still running after WAIT_SECONDS: run this
            # one as before rather than refuse it.
            await self.app(scope, receive, send)
            return

        captured = {"status": None, "headers": [], "chunks": [], "size": 0, "keep": True}

        async def _send(message):
            t = message.get("type")
            if t == "http.response.start":
                captured["status"] = int(message.get("status") or 0)
                captured["headers"] = list(message.get("headers") or [])
            elif t == "http.response.body" and captured["keep"]:
                part = message.get("body") or b""
                captured["size"] += len(part)
                if captured["size"] > MAX_STORED_RESPONSE_BYTES:
                    captured["keep"] = False
                    captured["chunks"] = []
                else:
                    captured["chunks"].append(part)
            await send(message)

        try:
            await self.app(scope, receive, _send)
        except BaseException:
            await _release(db, fp)
            raise

        status = captured["status"] or 0
        if 200 <= status < 300 and captured["keep"]:
            ctype_out = "application/json"
            for k, v in captured["headers"]:
                if k.lower() == b"content-type":
                    ctype_out = v.decode("latin-1")
            try:
                await db[COLLECTION].update_one(
                    {"_id": fp},
                    {"$set": {"state": "done", "status": status,
                              "content_type": ctype_out,
                              "body": b"".join(captured["chunks"]),
                              "done_at": datetime.now(timezone.utc)}},
                )
            except Exception as exc:
                log.warning("idempotency answer not stored (%s)", type(exc).__name__)
                await _release(db, fp)
        else:
            await _release(db, fp)


async def _over_user_limit(db, fp: str, tenant_id: str, user_id: str) -> bool:
    """True when this user already holds the most stored answers allowed
    and this request is not a repeat of one of them (a repeat is always
    answered). Counted across every company the user belongs to, so a
    different X-Tenant-ID header does not start a fresh count."""
    n = await db[COLLECTION].count_documents(
        {"user_id": user_id}, limit=MAX_ACTIVE_KEYS_PER_USER)
    if n < MAX_ACTIVE_KEYS_PER_USER:
        return False
    return await db[COLLECTION].find_one({"_id": fp}, {"_id": 1}) is None


async def _release(db, fp: str) -> None:
    try:
        await db[COLLECTION].delete_one({"_id": fp, "state": "pending"})
    except Exception:
        pass


__all__ = [
    "IdempotencyMiddleware", "fingerprint", "is_guarded_request",
    "reset_for_tests", "COLLECTION", "TTL_SECONDS",
]
