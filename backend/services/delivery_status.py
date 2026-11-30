"""Delivery status rules (2026-11-30 staging regression).

A delivery typed into a daily report ("Who delivered it? What was
delivered?") has already arrived, but every delivery used to be saved as
"scheduled" and the Deliveries page had no way to change it, so the
dashboard's "Pending deliveries" only ever grew (even on a closed-out
project).

  * New deliveries: a delivery logged on a daily report whose delivery date
    is today or earlier (on the site's clock) is saved as "received" unless
    the caller sends another status. Anything else stays "scheduled".
  * Older rows saved before this rule: they are not rewritten. Screens and
    counts read them through effective_status(), which treats a report
    delivery dated today or earlier as received, unless someone has set the
    status by hand since (status_confirmed), or it came from a voice note
    (spoken deliveries really can be expected loads; the AI sets their
    status).
"""
from typing import Optional

# The statuses a person can pick on the Deliveries edit form and the daily
# report's delivery edit dialog.
DELIVERY_STATUSES = ("scheduled", "received", "delayed", "cancelled")

# Statuses that are not waiting for anything. "delivered" and "rejected" are
# older spellings some rows still carry.
NOT_PENDING_STATUSES = frozenset({"received", "delivered", "rejected", "cancelled", "deleted"})


def _date10(v) -> Optional[str]:
    if not v:
        return None
    s = str(v)[:10]
    return s if len(s) == 10 else None


def initial_status(doc: dict, today_iso: str) -> str:
    """Status for a delivery being created (doc is the new row)."""
    explicit = doc.get("status")
    if explicit:
        return explicit
    on_report = doc.get("daily_report_id") or doc.get("parent_daily_report_id")
    when = _date10(doc.get("delivery_date"))
    if on_report and (when is None or when <= today_iso[:10]):
        return "received"
    return "scheduled"


def effective_status(doc: dict, today_iso: str) -> Optional[str]:
    """The status to show and count for a stored delivery row."""
    status = doc.get("status")
    if (status == "scheduled" and not doc.get("status_confirmed")
            and doc.get("source") != "voice_intake"
            and (doc.get("daily_report_id") or doc.get("parent_daily_report_id"))):
        when = _date10(doc.get("delivery_date"))
        if when is None or when <= today_iso[:10]:
            return "received"
    return status


def is_pending(doc: dict, today_iso: str) -> bool:
    return effective_status(doc, today_iso) not in NOT_PENDING_STATUSES


async def project_today_map(db, tenant_id: str, project_ids) -> dict:
    """{project id: today's date (YYYY-MM-DD) on that site's clock}."""
    from database import tenant_filter
    from services.ms_project_sync import _project_today
    ids = sorted({p for p in (project_ids or []) if p})
    if not ids:
        return {}
    rows = await db.projects.find(
        tenant_filter(tenant_id, {"id": {"$in": ids}}), {"_id": 0, "id": 1, "timezone": 1},
    ).to_list(len(ids))
    tz = {r["id"]: r.get("timezone") for r in rows}
    return {p: _project_today(tz.get(p)).isoformat() for p in ids}
