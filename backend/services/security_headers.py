"""Content-Security-Policy on the server's own answers (12/23/2026 security
review). The server answers with data, never with pages to run, so the
policy allows nothing: if an answer were ever opened as a page, no script,
style or frame in it could run. PDFs and pictures (except SVG, which can carry
script) are left alone so the browser's own viewer can still show them. The website's policy is set in
frontend/Caddyfile."""
from __future__ import annotations

API_CSP = b"default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
_SKIP_TYPES = (b"application/pdf", b"image/", b"audio/", b"video/")


class SecurityHeadersMiddleware:
    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope.get("type") != "http":
            await self.app(scope, receive, send)
            return

        async def _send(message):
            if message.get("type") == "http.response.start":
                headers = list(message.get("headers") or [])
                names = {k.lower() for k, _ in headers}
                ctype = next((v.lower() for k, v in headers if k.lower() == b"content-type"), b"")
                skip = ctype.startswith(_SKIP_TYPES) and b"svg" not in ctype  # SVG can run script
                if b"content-security-policy" not in names and not skip:
                    headers.append((b"content-security-policy", API_CSP))
                    message = {**message, "headers": headers}
            await send(message)
        await self.app(scope, receive, _send)
