"""Search everything: GET /api/search/everything (2026-11-17).

One search box over every indexed record the caller may see (see
services/search/query.py for the pipeline and permission rules).

The path is /search/everything, not /search: GET /api/search is already the
header search box (routers/iter5_router.py global_search, used by
frontend GlobalSearch.jsx and MobileSearch.jsx) and must keep working
exactly as today.

Behind FF_SEARCH_EVERYTHING (Settings page, default OFF). While it is off
the endpoint answers 503 "Search is turned off." after the usual sign-in
check, and nothing else changes.
"""
from __future__ import annotations

import logging
import os
import re
import time
from collections import deque
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Query

from auth import require_tenant
from database import get_db
from services import feature_flags
from services.project_scope import require_project_if_given
from services.search.query import MAX_LIMIT, NOTICE_OFF, search_everything

log = logging.getLogger("search_router")
router = APIRouter(tags=["search"])

_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")


def _check_date(name: str, value: Optional[str]) -> Optional[str]:
    if value in (None, ""):
        return None
    if not _DATE_RE.match(value):
        raise HTTPException(422, f"{name} must be a date like 2026-11-17")
    return value


# Per-person limit (12/09/2026). Each search makes paid embedding and
# reranking calls, and nothing limited how often one person could call it.
# A sliding one-minute window per user, kept in memory: the api runs as a
# single process (serve.py), so one counter covers every request.
SEARCH_WINDOW_S = 60.0
SEARCH_TOO_MANY = "Too many searches in a short time. Wait a moment and try again."
_search_calls: dict = {}


def _search_limit_per_minute() -> int:
    try:
        return max(1, int(os.environ.get("SEARCH_EVERYTHING_PER_MINUTE") or 30))
    except ValueError:
        return 30


def _check_search_rate(user_id: str, now: Optional[float] = None) -> None:
    """Count one search for this user; 429 once the window is full."""
    now = time.monotonic() if now is None else now
    limit = _search_limit_per_minute()
    calls = _search_calls.get(user_id)
    if calls is None:
        calls = _search_calls[user_id] = deque()
    while calls and now - calls[0] >= SEARCH_WINDOW_S:
        calls.popleft()
    if len(calls) >= limit:
        retry = max(1, int(SEARCH_WINDOW_S - (now - calls[0])) + 1)
        raise HTTPException(429, SEARCH_TOO_MANY, headers={"Retry-After": str(retry)})
    calls.append(now)
    # Keep the table small: forget people with no recent searches.
    if len(_search_calls) > 5000:
        for uid in [u for u, c in _search_calls.items()
                    if not c or now - c[-1] >= SEARCH_WINDOW_S]:
            _search_calls.pop(uid, None)


@router.get("/search/everything")
async def search_everything_endpoint(
    q: str = Query(..., min_length=1, max_length=500),
    project_id: Optional[str] = Query(None),
    kind: Optional[str] = Query(None, max_length=400,
                                description="One kind, or several separated by commas"),
    date_from: Optional[str] = Query(None),
    date_to: Optional[str] = Query(None),
    limit: int = Query(8, ge=1, le=MAX_LIMIT),
    ctx: dict = Depends(require_tenant),
):
    if not feature_flags.search_everything_enabled():
        raise HTTPException(503, NOTICE_OFF)
    date_from = _check_date("date_from", date_from)
    date_to = _check_date("date_to", date_to)
    # Same project check as other routes: the project must be in the
    # caller's company, and per-project access applies (404 for a read).
    # search_everything checks the project again on its own (the assistant
    # calls it without this route); that second check runs alongside the
    # query's vector and reuses the assignments already read for this
    # request, so it adds no waiting.
    await require_project_if_given(ctx, project_id)
    _check_search_rate(str(((ctx or {}).get("user") or {}).get("id") or ""))
    kinds = [k.strip() for k in (kind or "").split(",") if k.strip()] or None
    return await search_everything(
        get_db(), ctx, q, project_id=project_id or None, kinds=kinds,
        date_from=date_from, date_to=date_to, limit=limit,
    )
