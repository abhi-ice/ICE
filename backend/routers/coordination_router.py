"""Bucket C3b — coordination event log.

Phase 1: full CRUD on coordination_events. Quick-log from daily report
goes through the same POST endpoint with linked_daily_report_id set.
Phase 2 (voice extractor) creates rows here too with voice_extracted=True.

All endpoints tenant-scoped. Soft-delete only — coordination history is
part of the federal-contract record.
"""
from datetime import datetime, timezone
from fastapi import APIRouter, Depends, HTTPException, Query
from typing import Optional, List

from database import get_db, tenant_filter
from models import (
    CoordinationEvent, CoordinationEventCreate, CoordinationEventUpdate,
    gen_id, utc_now,
)
from auth import require_tenant
from services.edit_permissions import ensure_can_change_linked_report, ensure_can_write_field_record  # noqa: F401
from audit import write_audit
# Per-project access (2026-11-16). The list (project id in the URL) and
# get/patch/delete (event id in the URL) are checked by the route-level
# dependency. Create takes the project and report ids from the body, so
# it checks them here. Editing stays "creator or admin"; an admin limited
# to some projects only reaches events on their own projects.
from services.project_access import check_record_access
from services.project_scope import require_project


router = APIRouter(tags=["coordination-events"])


@router.post("/coordination-events", response_model=CoordinationEvent)
async def create_coordination_event(
    payload: CoordinationEventCreate,
    ctx: dict = Depends(require_tenant),
):
    db = get_db()
    # A read-only role may not file this on a daily report (403 role_read_only).
    await ensure_can_write_field_record(ctx, payload)
    # 404 for a project outside the company, then the access check
    # (403 "You are not assigned to this project" on a save).
    await require_project(ctx, payload.project_id)
    # A linked or parent report in the body must also be on a project the
    # caller may change.
    for _dr_id in (payload.linked_daily_report_id,
                   getattr(payload, "parent_daily_report_id", None)):
        if _dr_id:
            await check_record_access(ctx, "daily_report", _dr_id, write=True)
    now_iso = utc_now().isoformat()
    doc = payload.model_dump(mode="json")
    # Addition 5 (2026-05-12) -- "add to locked DR" flow.
    add_reason = doc.pop("add_reason", None)
    # Bucket D Corrective -- master-schedule task linkage OPTIONAL for
    # coordination (some events are project-wide). Validation confirms
    # ids resolve to project tasks if provided.
    from services.dr_activity_linkage import validate_linked_task_ids
    doc["linked_task_ids"] = await validate_linked_task_ids(
        tenant_id=ctx["tenant_id"],
        project_id=doc["project_id"],
        task_ids=doc.get("linked_task_ids") or [],
        required=False,
    )
    doc.update({
        "id": gen_id(),
        "tenant_id": ctx["tenant_id"],
        "created_at": now_iso,
        "created_by_user_id": ctx["user"]["id"],
        "updated_at": now_iso,
        "deleted_at": None,
        "deleted_by_user_id": None,
    })
    # Addition 5 -- locked-DR add policy.
    # Coordination uses linked_daily_report_id (different field name).
    # 12/08/2026: the submitted / approved report rule runs on every report
    # the record is filed on, supplements included (is_supplement used to
    # skip it, so anyone could add to someone else's approved report).
    from services.edit_permissions import enforce_locked_report_rules
    _locked_add = await enforce_locked_report_rules(
        ctx, doc, action="add",
        reason=add_reason or doc.get("supplement_reason"), event_type="coordination",
    )
    is_locked_add = _locked_add.locked
    if is_locked_add and not add_reason:
        add_reason = _locked_add.reason
    # Bucket D Phase 4 -- supplement metadata + audit.
    from services.dr_activity_linkage import (
        stamp_supplement_metadata, validate_supplement_parent_locked,
    )
    if doc.get("is_supplement") and doc.get("parent_daily_report_id"):
        await validate_supplement_parent_locked(
            tenant_id=ctx["tenant_id"],
            parent_daily_report_id=doc["parent_daily_report_id"],
        )
    sup_audit = stamp_supplement_metadata(doc, actor_id=ctx["user"]["id"], fact_type="coordination_event")
    await db.coordination_events.insert_one(doc.copy())
    if sup_audit:
        await write_audit(
            tenant_id=ctx["tenant_id"], table_name="coordination_events",
            op="SUPPLEMENT_FILED",
            record_id=doc["id"], before=None, after=sup_audit,
            actor_id=ctx["user"]["id"], request_id=ctx["request_id"],
        )
    await write_audit(
        tenant_id=ctx["tenant_id"], table_name="coordination_events",
        op="COORDINATION_EVENT_CREATE", record_id=doc["id"],
        before=None, after=doc,
        actor_id=ctx["user"]["id"], request_id=ctx["request_id"],
    )
    if is_locked_add:
        from services.edit_permissions import stamp_add_metadata
        await stamp_add_metadata(
            db=db, collection="coordination_events", record_id=doc["id"],
            tenant_id=ctx["tenant_id"], actor_id=ctx["user"]["id"],
            add_reason=add_reason or "", after=doc,
            request_id=ctx["request_id"],
        )
    return CoordinationEvent(**doc)


@router.get("/projects/{project_id}/coordination-events")
async def list_coordination_events(
    project_id: str,
    topic: Optional[str] = Query(None, description="Single topic filter"),
    channel: Optional[str] = Query(None),
    direction: Optional[str] = Query(None),
    date_from: Optional[str] = Query(None, description="ISO date inclusive"),
    date_to: Optional[str] = Query(None, description="ISO date inclusive"),
    linked_entity_id: Optional[str] = Query(
        None,
        description="Match if this id appears in any of the linked_* arrays "
                    "(rfi/field_issue/submittal/bulletin/activity/gating_entity) "
                    "or equals linked_daily_report_id.",
    ),
    include_deleted: bool = Query(False),
    affected_activity_id: Optional[str] = Query(None),
    ctx: dict = Depends(require_tenant),
):
    """Sidebar list — sortable filters per spec. Cap 500 rows; default
    sort newest first by occurred_at."""
    db = get_db()
    f: dict = {"project_id": project_id}
    if not include_deleted:
        f["deleted_at"] = None
    if topic:
        f["topic"] = topic
    if channel:
        f["channel"] = channel
    if direction:
        f["direction"] = direction
    # Bucket D Corrective -- gallery filter on master-schedule tasks.
    if affected_activity_id:
        f["linked_task_ids"] = affected_activity_id
    if date_from or date_to:
        rng: dict = {}
        if date_from:
            rng["$gte"] = date_from
        if date_to:
            # Inclusive — bump to end of day so callers can pass a date.
            rng["$lte"] = date_to + "T23:59:59" if len(date_to) == 10 else date_to
        f["occurred_at"] = rng
    if linked_entity_id:
        f["$or"] = [
            {"linked_rfi_ids": linked_entity_id},
            {"linked_field_issue_ids": linked_entity_id},
            {"linked_submittal_ids": linked_entity_id},
            {"linked_bulletin_ids": linked_entity_id},
            {"linked_activity_ids": linked_entity_id},
            {"linked_gating_entity_ids": linked_entity_id},
            {"linked_daily_report_id": linked_entity_id},
        ]
    docs = await db.coordination_events.find(
        tenant_filter(ctx["tenant_id"], f), {"_id": 0},
    ).sort("occurred_at", -1).to_list(500)
    # 2026-02-XX (Abhi pull) -- back-fill legacy/voice-intake coord
    # events that pre-date the 6-field-required schema. Without this
    # the entire list endpoint 500s on a single malformed legacy row.
    enriched: list[dict] = []
    VALID_CHANNELS = {"email", "phone", "in_person", "formal_letter",
                      "text_message", "meeting", "system_notification"}
    VALID_TOPICS = {"tenant_access", "building_coordination", "a_e_clarification",
                    "owner_direction", "sub_coordination", "regulatory",
                    "safety", "quality", "scope", "payment", "other"}
    for d in docs:
        if not d.get("occurred_at"):
            d["occurred_at"] = d.get("created_at") or d.get("date") or utc_now().isoformat()
        if d.get("channel") not in VALID_CHANNELS:
            d["channel"] = "meeting"
        if not d.get("direction"):
            d["direction"] = "internal"
        if not d.get("other_party_name"):
            d["other_party_name"] = d.get("with_party") or "—"
        # Topic is a Literal enum -- if a legacy / voice-intake row
        # stored free-text in the topic field, push the original
        # text into `summary` (if summary is blank) and set topic to
        # the safe "other" bucket.
        if d.get("topic") not in VALID_TOPICS:
            original_topic_text = d.get("topic")
            if original_topic_text and not d.get("summary"):
                d["summary"] = original_topic_text
            d["topic"] = "other"
        if not d.get("topic"):
            d["topic"] = "other"
        if not d.get("summary"):
            d["summary"] = d.get("description") or "—"
        enriched.append(d)
    return [CoordinationEvent(**d).model_dump(mode="json") for d in enriched]


@router.get("/coordination-events/{event_id}", response_model=CoordinationEvent)
async def get_coordination_event(event_id: str, ctx: dict = Depends(require_tenant)):
    db = get_db()
    doc = await db.coordination_events.find_one(
        tenant_filter(ctx["tenant_id"], {"id": event_id}), {"_id": 0},
    )
    if not doc:
        raise HTTPException(404, "Coordination event not found")
    return CoordinationEvent(**doc)


def _can_edit(ctx: dict, doc: dict) -> bool:
    """Ownership rule: the creator, an admin or a project manager (2026-11-30:
    project managers keep full rights, as on every other record)."""
    from auth import role_is_manager
    from services.edit_permissions import is_report_writer
    from auth import report_link_ids
    user = ctx.get("user") or {}
    if role_is_manager(user.get("role")):
        return True
    # 12/09/2026: an entry filed on a daily report follows the report's
    # rule -- every role that may write daily reports may change it (a
    # reason is still asked for on a submitted or approved report).
    if report_link_ids(doc) and is_report_writer(ctx):
        return True
    return doc.get("created_by_user_id") == user.get("id")


@router.patch("/coordination-events/{event_id}", response_model=CoordinationEvent)
async def update_coordination_event(
    event_id: str, payload: CoordinationEventUpdate,
    ctx: dict = Depends(require_tenant),
):
    db = get_db()
    before = await db.coordination_events.find_one(
        tenant_filter(ctx["tenant_id"], {"id": event_id}), {"_id": 0},
    )
    if not before:
        raise HTTPException(404, "Coordination event not found")
    # A read-only role may not file this on a daily report (403 role_read_only).
    await ensure_can_write_field_record(ctx, before, payload)
    if before.get("deleted_at"):
        raise HTTPException(409, "Cannot edit a deleted coordination event.")
    if not _can_edit(ctx, before):
        raise HTTPException(403, "Only the person who logged this, an admin or a project manager can edit it.")
    raw = payload.model_dump(mode="json", exclude_unset=True)
    edit_reason = raw.pop("edit_reason", None)
    updates = {k: v for k, v in raw.items() if v is not None}
    if not updates and not edit_reason:
        return CoordinationEvent(**before)
    # Addition 4 -- locked-DR edit policy. Coordination uses
    # linked_daily_report_id (different field name).
    from services.edit_permissions import (
        enforce_locked_dr_edit_policy, stamp_edit_metadata,
    )
    # Bug #49 (2026-05-13): pass updates + before so the policy can
    # detect coordination outcome-only transitions (pending ->
    # agreement with outcome_notes) initiated from /coordination and
    # skip the edit_reason 422. updated_at is stamped after this call
    # so it isn't in the policy's view of changed_fields.
    # Every report the record is (or is being) filed on -- daily_report_id,
    # a supplement's parent report, linked_daily_report_id -- runs the same
    # locked-report rule (services.edit_permissions.enforce_locked_report_rules).
    from services.edit_permissions import enforce_locked_report_rules
    _locked = await enforce_locked_report_rules(
        ctx, before, updates, action="edit", reason=edit_reason,
        event_type="coordination", event_id=event_id, updates=updates, before=before,
    )
    is_locked_edit, effective_edit_reason = _locked.locked, _locked.reason
    # Bucket D Corrective -- re-validate linked_task_ids on PATCH
    # against master schedule. Linkage is OPTIONAL for coordination per
    # spec, so required=False; anything provided must resolve to a
    # project task.
    if "linked_task_ids" in updates:
        from services.dr_activity_linkage import validate_linked_task_ids
        updates["linked_task_ids"] = await validate_linked_task_ids(
            tenant_id=ctx["tenant_id"],
            project_id=before["project_id"],
            task_ids=updates["linked_task_ids"],
            required=False,
        )
    updates["updated_at"] = utc_now().isoformat()
    await db.coordination_events.update_one(
        tenant_filter(ctx["tenant_id"], {"id": event_id}), {"$set": updates},
    )
    after = await db.coordination_events.find_one(
        tenant_filter(ctx["tenant_id"], {"id": event_id}), {"_id": 0},
    )
    await write_audit(
        tenant_id=ctx["tenant_id"], table_name="coordination_events",
        op="COORDINATION_EVENT_UPDATE", record_id=event_id,
        before=before, after=after,
        actor_id=ctx["user"]["id"], request_id=ctx["request_id"],
    )
    # Addition 4 -- post-submit edit audit + metadata stamp.
    if is_locked_edit:
        after = await db.coordination_events.find_one(
            tenant_filter(ctx["tenant_id"], {"id": event_id}), {"_id": 0},
        )
        await stamp_edit_metadata(
            db=db, collection="coordination_events", record_id=event_id,
            tenant_id=ctx["tenant_id"], actor_id=ctx["user"]["id"],
            # Bug #49: on outcome-only transitions this carries
            # "status-only transition pending -> agreement;
            # outcome_notes: ...".
            edit_reason=effective_edit_reason, before=before, after=after,
            request_id=ctx["request_id"],
        )
    return CoordinationEvent(**after)


@router.delete("/coordination-events/{event_id}")
async def delete_coordination_event(event_id: str, ctx: dict = Depends(require_tenant),
                                    reason: Optional[str] = None,
                                    edit_reason: Optional[str] = None):
    """Soft-delete: stamps deleted_at + deleted_by; list filter hides
    these by default. Restore would be a future endpoint if ever needed."""
    db = get_db()
    before = await db.coordination_events.find_one(
        tenant_filter(ctx["tenant_id"], {"id": event_id}), {"_id": 0},
    )
    if not before:
        raise HTTPException(404, "Coordination event not found")
    # A read-only role may not file this on a daily report (403 role_read_only).
    await ensure_can_write_field_record(ctx, before)
    if before.get("deleted_at"):
        return {"ok": True, "already_deleted": True}
    if not _can_edit(ctx, before):
        raise HTTPException(403, "Only the person who logged this, an admin or a project manager can delete it.")
    # On a submitted or approved report (12/08/2026): the report's author,
    # an admin or a project manager, with a reason (query `reason`).
    from services.edit_permissions import enforce_locked_report_rules, record_locked_change
    locked_change = await enforce_locked_report_rules(
        ctx, before, action="delete", reason=edit_reason or reason,
        event_type="coordination", event_id=event_id,
    )
    await record_locked_change(ctx, locked_change, collection="coordination_events",
                               record_id=event_id, action="delete", before=before)
    now_iso = utc_now().isoformat()
    await db.coordination_events.update_one(
        tenant_filter(ctx["tenant_id"], {"id": event_id}),
        {"$set": {"deleted_at": now_iso,
                   "deleted_by_user_id": ctx["user"]["id"],
                   "updated_at": now_iso}},
    )
    await write_audit(
        tenant_id=ctx["tenant_id"], table_name="coordination_events",
        op="COORDINATION_EVENT_DELETE", record_id=event_id,
        before=before, after={"deleted_at": now_iso,
                                "deleted_by_user_id": ctx["user"]["id"]},
        actor_id=ctx["user"]["id"], request_id=ctx["request_id"],
    )
    return {"ok": True}
