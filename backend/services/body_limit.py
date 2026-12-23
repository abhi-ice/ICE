"""Request size limit for form saves (12/23/2026, security review).

A single very large JSON save (for example a daily report with megabytes of
notes) froze the single api process while it was parsed. File uploads go
through multipart forms and keep their own limits (photo tray 25 MB etc.),
so this limit applies only to other bodies (JSON and plain forms).

Refuses with 413 and a plain message. Change the limit with MAX_JSON_BODY_MB.
"""
from __future__ import annotations

import json
import os

_METHODS = {"POST", "PUT", "PATCH"}
TOO_LARGE = "This save is too large. Shorten the text and try again."


def max_body_bytes() -> int:
    try:
        mb = float(os.environ.get("MAX_JSON_BODY_MB") or 5)
    except ValueError:
        mb = 5
    return max(1, int(mb * 1024 * 1024))


def _header(scope, name: bytes) -> str:
    for k, v in scope.get("headers") or []:
        if k.lower() == name:
            return v.decode("latin-1")
    return ""


def is_limited(scope) -> bool:
    if scope.get("type") != "http" or scope.get("method", "").upper() not in _METHODS:
        return False
    # The office MS Project worker posts whole schedules (its own token).
    if (scope.get("path") or "").startswith("/api/internal/"):
        return False
    ctype = _header(scope, b"content-type").lower()
    return not (ctype.startswith("multipart/") or ctype.startswith("application/octet-stream")
                or ctype.startswith("image/") or ctype.startswith("audio/")
                or ctype.startswith("video/"))


async def _refuse(send) -> None:
    body = json.dumps({"detail": TOO_LARGE}).encode()
    await send({"type": "http.response.start", "status": 413,
                "headers": [(b"content-type", b"application/json"),
                            (b"content-length", str(len(body)).encode())]})
    await send({"type": "http.response.body", "body": body})


class BodySizeLimitMiddleware:
    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if not is_limited(scope):
            await self.app(scope, receive, send)
            return
        limit = max_body_bytes()
        declared = _header(scope, b"content-length")
        if declared.isdigit() and int(declared) > limit:
            await _refuse(send)
            return
        # Read the body (counting) and hand it on unchanged.
        messages, size = [], 0
        while True:
            msg = await receive()
            messages.append(msg)
            if msg.get("type") != "http.request":
                break
            size += len(msg.get("body") or b"")
            if size > limit:
                await _refuse(send)
                return
            if not msg.get("more_body"):
                break

        async def replay():
            if messages:
                return messages.pop(0)
            return await receive()

        await self.app(scope, replay, send)
