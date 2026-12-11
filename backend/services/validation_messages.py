"""The one-line `detail` of a 422 from request validation (server.py)."""
from __future__ import annotations


def validation_detail(errors) -> str:
    """Join validation errors into one message. Checks that already word
    their message for the user (type "plain_message", e.g. crew workers and
    hours, 12/09/2026) are shown as is; a field the server does not accept
    (usually an older copy of the app still open after a release) asks for a
    reload; anything else is "field: message"."""
    msgs: list[str] = []
    for e in errors or ():
        loc = e.get("loc") or ()
        # Strip the conventional 'body' prefix on body-validation errors.
        path_parts = [str(p) for p in loc if p not in ("body", "query", "path")]
        path = ".".join(path_parts) if path_parts else "(root)"
        msg = e.get("msg") or "invalid"
        etype = e.get("type")
        if etype == "plain_message":
            text = msg
        elif etype == "extra_forbidden":
            text = ("This screen sent information the server does not "
                    f"accept ({path}). Reload the page to get the latest "
                    "version of the app, then try again.")
        elif etype == "string_too_long":
            # 12/10/2026: plain wording for text past its limit.
            limit = (e.get("ctx") or {}).get("max_length")
            name = (path_parts[-1] if path_parts else "text").replace("_", " ")
            text = (f"The {name} is too long" +
                    (f" (at most {limit} characters)." if limit else "."))
        else:
            text = f"{path}: {msg}"
        if text not in msgs:
            msgs.append(text)
    return "; ".join(msgs) if msgs else "Validation failed"
