"""'Changed after approval' summary for a daily report (12/08/2026).

Since 12/07/2026 the author of a daily report may change it after it was
approved (a reason is required; the report stays approved). Approvers need
to see that it happened. This module reads the existing audit entries --
no new collection -- and returns how many changes were made after the
approval, when the last one was made, by whom and why.

Shown on the report screen (desktop and phone) and in the internal report
PDF, to an admin, a project manager or the report's author.
"""
from __future__ import annotations

from datetime import datetime, timezone
from typing import Optional

from database import tenant_filter

# Audit ops written for a change to a submitted or approved report.
POST_SUBMIT_OPS = (
    "EVENT_EDITED_POST_SUBMIT",
    "EVENT_ADDED_POST_SUBMIT",
    "EVENT_DELETED_POST_SUBMIT",
    "ACTIVITY_GRID_EDITED_POST_SUBMIT",
    "ACTIVITY_GRID_DELETED_POST_SUBMIT",
    "REPORT_EDITED_POST_SUBMIT",
)

# Where the records filed on a report live, and the field that names it.
_REPORT_RECORD_SOURCES = (
    ("daily_report_activities", "daily_report_id", False),
    ("daily_presence", "daily_report_id", True),
    ("daily_report_attendance", "daily_report_id", True),
    ("photos", "daily_report_id", True),
    ("delays", "daily_report_id", True),
    ("safety_events", "daily_report_id", True),
    ("qc_issues", "daily_report_id", True),
    ("rfis", "daily_report_id", True),
    ("deliveries", "daily_report_id", True),
    ("coordination_events", "linked_daily_report_id", True),
    # Voice notes name the report as their linked record.
    ("voice_annotations", "linked_entity_id", True),
)


def _iso(v) -> Optional[str]:
    if not v:
        return None
    if isinstance(v, datetime):
        if v.tzinfo is None:
            v = v.replace(tzinfo=timezone.utc)
        return v.astimezone(timezone.utc).isoformat(timespec="microseconds")
    s = str(v)
    try:
        d = datetime.fromisoformat(s.replace("Z", "+00:00"))
        if d.tzinfo is None:
            d = d.replace(tzinfo=timezone.utc)
        return d.astimezone(timezone.utc).isoformat(timespec="microseconds")
    except ValueError:
        return s


# The keys an audit entry's after-snapshot keeps the reason under.
_REASON_KEYS = ("edit_reason", "add_reason", "reason", "last_edit_reason")
# Upper bound on the entries read for one report (the count shows "500"
# past that; no real report gets near it).
_MAX_COUNTED = 500


def reason_of(entry: dict) -> Optional[str]:
    """The reason an audit entry carries (edit, add or removal)."""
    after = entry.get("after_data") or {}
    if not isinstance(after, dict):
        return None
    for k in _REASON_KEYS:
        v = after.get(k)
        if isinstance(v, str) and v.strip():
            return v.strip()
    return None


def may_see(ctx: dict, report: dict) -> bool:
    """Admin, project manager, the report's author, or (12/09/2026) any
    role that may write daily reports, since all of them may change it."""
    from services.edit_permissions import is_privileged, is_report_writer, report_author_ids
    if is_privileged(ctx) or is_report_writer(ctx):
        return True
    uid = ((ctx or {}).get("user") or {}).get("id")
    if not uid:
        return False
    return uid in ({(report or {}).get("submitted_by")} | report_author_ids(report))


async def post_approval_changes(db, tenant_id: str, report: dict) -> Optional[dict]:
    """None when the report is not approved or nothing changed after its
    approval; else {count, last_changed_at, last_changed_by, last_reason,
    entries}, `entries` being the newest changes first (at most 20).

    One audit read, bounded by the (tenant_id, op, created_at) index: only
    the company's post-submit change entries made since this report's
    approval are looked at (a small set), then matched to this report by
    the records filed on it. Runs on every report open, so it must not
    scan the whole audit history (12/08/2026 review)."""
    if not report or report.get("status") != "approved":
        return None
    approved_at = _iso(report.get("approved_at"))
    if not approved_at:
        return None
    rid = report.get("id")
    record_ids = [rid]
    for coll, field, has_tenant in _REPORT_RECORD_SOURCES:
        q = {field: rid}
        if has_tenant:
            q = tenant_filter(tenant_id, q)
        rows = await db[coll].find(q, {"_id": 0, "id": 1}).to_list(2000)
        record_ids.extend(r["id"] for r in rows if r.get("id"))
    query = tenant_filter(tenant_id, {
        "op": {"$in": list(POST_SUBMIT_OPS)},
        "created_at": {"$gt": approved_at},
        "$or": [
            {"record_id": {"$in": record_ids}},
            # Removed records are gone from their collection; their audit
            # entry still names the report.
            {"before_data.daily_report_id": rid},
            {"after_data.daily_report_id": rid},
            {"before_data.linked_daily_report_id": rid},
            {"after_data.linked_daily_report_id": rid},
            {"after_data.daily_report_ids": rid},
            # A supplement filed against this approved report from a later
            # report: daily_report_id is the later report, the parent is
            # this one.
            {"before_data.parent_daily_report_id": rid},
            {"after_data.parent_daily_report_id": rid},
        ],
    })
    projection = {"_id": 0, "op": 1, "table_name": 1, "record_id": 1,
                  "actor_id": 1, "created_at": 1}
    for k in _REASON_KEYS:
        projection[f"after_data.{k}"] = 1
    entries = await db.audit_log.find(query, projection).sort(
        "created_at", -1).to_list(_MAX_COUNTED)
    if not entries:
        return None
    count = len(entries)
    out_entries = [{
        "op": e.get("op"), "table_name": e.get("table_name"),
        "record_id": e.get("record_id"), "actor_id": e.get("actor_id"),
        "created_at": e.get("created_at"), "reason": reason_of(e),
    } for e in entries[:20]]
    last = out_entries[0]
    return {
        "count": count,
        "approved_at": approved_at,
        "last_changed_at": last["created_at"],
        "last_changed_by": last["actor_id"],
        "last_reason": last["reason"],
        "entries": out_entries,
    }


def format_date_mdy(iso: Optional[str], tz_name: Optional[str] = None) -> str:
    """'2026-12-09T01:30:00+00:00' -> '12/08/2026' on the project's own
    clock (default America/New_York): the audit log stores UTC, so an
    evening change must not show as the next day."""
    if not iso:
        return ""
    try:
        d = datetime.fromisoformat(str(iso).replace("Z", "+00:00"))
    except ValueError:
        return str(iso)[:10]
    if d.tzinfo is None:
        d = d.replace(tzinfo=timezone.utc)
    try:
        from zoneinfo import ZoneInfo
        from services.site_time import DEFAULT_SITE_TZ
        d = d.astimezone(ZoneInfo(tz_name or DEFAULT_SITE_TZ))
    except Exception:
        pass
    return d.strftime("%m/%d/%Y")
