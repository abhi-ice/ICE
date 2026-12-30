"""404 for a sub-page whose parent record is not in the caller's company
(regression 12/23/2026 and 12/30/2026).

Pages such as GET /work-items/{id}/history or /daily-reports/{id}/attendance
filtered their rows by company but never looked up the parent record, so an
unknown id or another company's id answered 200 with an empty list, while
every other record page answers 404 "not found". No data leaked; the answer
was just inconsistent. require_parent looks the parent up first.
"""
from __future__ import annotations

from fastapi import HTTPException

from database import get_db, tenant_filter


async def require_parent(ctx: dict, collection: str, record_id, message: str,
                         db=None) -> dict:
    """Return {"id", "project_id"} of the parent record, or raise 404 with
    `message` when it is not in the caller's company. Pass the route's own
    database handle as `db` when it has one."""
    if not isinstance(record_id, str) or not record_id:
        raise HTTPException(404, message)
    doc = await getattr(db if db is not None else get_db(), collection).find_one(
        tenant_filter(ctx["tenant_id"], {"id": record_id}),
        {"_id": 0, "id": 1, "project_id": 1},
    )
    if not doc:
        raise HTTPException(404, message)
    return doc
