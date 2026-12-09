"""One per-project check for routes that test a project themselves.

Some older routers (project members, recovery reports, submittal aging,
resource leveling, field suggestions, the photo AI read-out) used
auth.has_project_access and answered 404 to anyone not assigned to the
project, even while per-project access is in watch-only mode. Every other
page follows services.project_access: watch only while FF_PROJECT_ACCESS is
off, enforced when it is on (and always for an admin limited to specific
projects). These helpers give those routers the same rule.
"""
from __future__ import annotations

from typing import Optional

from fastapi import HTTPException

from services.project_access import (
    allowed_project_ids, check_project_access, is_enforced, is_full_admin,
)

_SAFE_METHODS = frozenset({"GET", "HEAD", "OPTIONS"})


def _is_write(ctx: dict, write: Optional[bool]) -> bool:
    if write is not None:
        return bool(write)
    method = (ctx or {}).get("_pa_method")
    if not method:
        # Method not known (a helper called outside a request): answer like
        # these routers always did, with their own 404.
        return False
    return method.upper() not in _SAFE_METHODS


async def gate_project(ctx: dict, project_id: Optional[str], *,
                       not_found: str = "Project not found",
                       write: Optional[bool] = None) -> None:
    """Allow or refuse the caller's use of one project of their company.

    The caller has already confirmed the project (or the record that points
    to it) is in the caller's company. A record with no project stays
    reserved to all-projects admins, as before. When access is enforced, a
    read is answered 404 with the route's own `not_found` text and a write
    403, the same as services.project_access.
    """
    if is_full_admin(ctx):
        return
    if not project_id:
        raise HTTPException(404, not_found)
    try:
        await check_project_access(ctx, project_id, write=_is_write(ctx, write))
    except HTTPException as exc:
        if exc.status_code == 404:
            raise HTTPException(404, not_found)
        raise


async def accessible_project_ids(ctx: dict) -> Optional[list]:
    """The project ids a list may show: None = no limit (all-projects admin,
    or access in watch-only mode), otherwise the caller's assigned projects.
    Same rule as services.project_access.project_scope_filter."""
    if not is_enforced(ctx):
        return None
    allowed = await allowed_project_ids(ctx)
    if allowed is None:
        return None
    return sorted(allowed)
