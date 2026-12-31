"""Iter 8 router — comprehensive CRUD for every project entity.

Adds PATCH + DELETE endpoints for: crews, equipment, people, certifications,
delays, safety-events, qc-issues, rfis, deliveries, work-items, change-orders,
floors, locations, photos, daily-reports.

Audit-logged. Tenant-isolated. Idempotent on DELETE (soft delete via status='deleted').

Also exposes:
  - POST /spatial/auto-detect-rooms — Claude vision detects all rooms on a
    plan PDF page and creates Location records. Master prompt §22.
  - GET /onboarding/getting-started — markdown-free walkthrough text.
"""
# Bug #44 fix (2026-05-13): see photo_tray_router.py for rationale.
import io
import re
import json
import os
import base64
from datetime import datetime, timezone, date, timedelta
from typing import Optional, Any, Literal
from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException
from pydantic import Field
from pymongo.errors import PyMongoError
from bson.errors import BSONError

from database import get_db, tenant_filter
from models import gen_id, utc_now, StrictModel, ReadModel
from auth import require_tenant
from audit import write_audit
from services.project_access import check_project_access, check_record_access, project_scope_filter
from services.record_roles import ensure_crud_entity_writer


router = APIRouter(tags=["iter8"])

# Per-project access (2026-11-16). /crud/{entity}/{id} is checked by the
# route-level dependency (services/project_access.enforce_project_scope),
# which looks up the record's project from the entity name. Company
# resources (crews without a home project, equipment, people,
# certifications) have no project and are not limited. The handlers below
# add the checks for project ids sent in the body.


# ============================================================
# Generic CRUD helper
# ============================================================
# Per-entity behaviour for the generic /crud/{entity}/{id} routes.
#
# soft_delete=True keeps the row but marks status="deleted". This is
# safe for entities with foreign-key references elsewhere (a deleted
# crew is still referenced by daily_presence rows).
#
# soft_delete=False does an actual delete_one. Used for leaf entities
# (delays, qc-issues, safety-events, floors, locations, photos) where
# nothing else references them and the user expects the row to vanish.
#
# Bug fix 2026-05: delays/safety-events/qc-issues were soft-delete but
# the corresponding list endpoints don't filter status="deleted", so
# the rows kept showing up after the user clicked Delete (and no audit
# entry was written). Switched to hard delete to match the Phase A
# DELETE /delays/{id} behaviour and to match what the UI promises.
ENTITY_CONFIG = {
    "crews":           {"collection": "crews",           "tenant_scope": True,  "project_scope": False, "soft_delete": True},
    "equipment":       {"collection": "equipment",       "tenant_scope": True,  "project_scope": False, "soft_delete": True},
    "people":          {"collection": "people",          "tenant_scope": True,  "project_scope": False, "soft_delete": True},
    "certifications":  {"collection": "certifications",  "tenant_scope": True,  "project_scope": False, "soft_delete": True},
    "delays":          {"collection": "delays",          "tenant_scope": True,  "project_scope": True,  "soft_delete": False},
    "safety-events":   {"collection": "safety_events",   "tenant_scope": True,  "project_scope": True,  "soft_delete": False},
    "qc-issues":       {"collection": "qc_issues",       "tenant_scope": True,  "project_scope": True,  "soft_delete": False},
    "rfis":            {"collection": "rfis",            "tenant_scope": True,  "project_scope": True,  "soft_delete": True},
    "deliveries":      {"collection": "deliveries",      "tenant_scope": True,  "project_scope": True,  "soft_delete": True},
    "work-items":      {"collection": "work_items",      "tenant_scope": True,  "project_scope": True,  "soft_delete": True},
    "change-orders":   {"collection": "change_orders",   "tenant_scope": True,  "project_scope": True,  "soft_delete": True},
    "floors":          {"collection": "floors",          "tenant_scope": True,  "project_scope": True,  "soft_delete": False},
    "locations":       {"collection": "locations",       "tenant_scope": True,  "project_scope": True,  "soft_delete": False},
    "photos":          {"collection": "photos",          "tenant_scope": True,  "project_scope": True,  "soft_delete": False},
}


# Map ENTITY_CONFIG keys to audit table_name strings (mongo collection name
# with underscores). audit.write_audit hashes by table_name + record_id, so
# we want the same string the entity-specific routers use.
_AUDIT_TABLE = {k: v["collection"] for k, v in ENTITY_CONFIG.items()}

# Bucket C3a Phase 1 — entities whose generic CRUD PATCH should also
# sync to their gating_entities CPM-node row. Maps the URL entity key to
# the GatingEntity entity_type.
_GATING_ENTITY_TYPE = {
    "rfis": "rfi",
    "submittals": "submittal",
    "work-items": "field_issue",
}


# Fields the generic PATCH never writes, whatever the client sends. These
# are set by the server (ids, company, who/when, stored-file keys, photo
# fingerprints, lock state, audit hashes) or belong to dedicated endpoints.
# No screen sends any of them (checked against frontend/src: CrudList only
# sends the form fields of crews, people, equipment, certifications,
# deliveries, work-items, change-orders, delays and locations), so they are
# dropped quietly rather than refused -- an older client's save still goes
# through with its real edits.
# The list itself lives in services/patch_fields.py (shared with the
# subcontractor / supplier edits and the AI assistant's update tool).
from services.patch_fields import PROTECTED_FIELDS as _CRUD_PROTECTED_FIELDS  # noqa: E402


def _clean_crud_payload(payload) -> dict:
    """Validate and trim a generic PATCH body.

    * 400 when the body is not a JSON object, or a field name starts with
      "$", contains "." or a NUL character (these would either be read by
      the database as an operator / nested path, or crash the write).
    * Protected fields (above) are dropped.
    """
    if not isinstance(payload, dict):
        raise HTTPException(400, "body must be a JSON object")
    clean: dict = {}
    for k, v in payload.items():
        if not isinstance(k, str) or not k:
            raise HTTPException(400, "invalid field name")
        if k.startswith("$") or "." in k or "\x00" in k:
            raise HTTPException(400, f"invalid field name: {k[:64]!r}")
        if k in _CRUD_PROTECTED_FIELDS:
            continue
        clean[k] = v
    return clean


# Plain names for "could not be found" (regression 12/31/2026 round 5: the
# answer read "rfis no-such-id not found").
_ENTITY_NOUN = {
    "crews": "crew", "equipment": "equipment record", "people": "person",
    "certifications": "certification", "delays": "delay",
    "safety-events": "safety event", "qc-issues": "quality issue",
    "rfis": "RFI", "deliveries": "delivery", "work-items": "field issue",
    "change-orders": "change order", "floors": "floor",
    "locations": "location", "photos": "photo",
}


def _not_found(entity: str) -> HTTPException:
    return HTTPException(404, f"This {_ENTITY_NOUN.get(entity, 'record')} could not be found.")


def _cfg(entity: str) -> dict:
    cfg = ENTITY_CONFIG.get(entity)
    if not cfg:
        raise HTTPException(404, "This kind of record can't be changed here.")
    return cfg


async def _ensure_daily_report_rules(ctx: dict, entity: str, *records) -> None:
    """The generic edit and delete must follow the same daily report rules as
    the dedicated routes (PATCH /delays/{id}, DELETE /photo-tags/{id} ...),
    or a read-only role could change a report through this side door:
      * photos are report material: only a role that may change daily
        reports may edit or delete one;
      * any record filed on a daily report (stored row or request body):
        read-only roles are refused, and on a draft only its author, an admin
        or a project manager may change it."""
    from auth import ensure_daily_report_writer
    from services.edit_permissions import ensure_can_change_linked_report
    if entity == "photos":
        ensure_daily_report_writer(ctx)
    await ensure_can_change_linked_report(ctx, *records)


# Event type names used by the submitted / approved report rule
# (services/edit_permissions.STATUS_TRANSITION_CONFIGS) for close-outs.
_LOCKED_RULE_EVENT_TYPE = {
    "delays": "delay", "safety-events": "safety", "qc-issues": "qc",
    "rfis": "rfi", "deliveries": "delivery", "photos": "photo",
    "work-items": "work_item", "change-orders": "change_order",
}


async def _locked_report_rules(ctx: dict, entity: str, *records, action: str,
                               reason, record_id: str, updates=None, before=None):
    """Submitted / approved report rule for the generic edit and delete
    (12/08/2026): a record filed on such a report is changed or removed only
    by the report's author, an admin or a project manager, with a reason;
    closing out an open item stays open to any field writer. Same helper as
    every other route (services/edit_permissions.enforce_locked_report_rules)."""
    from services.edit_permissions import enforce_locked_report_rules, LockedChange
    if entity not in _FIELD_RECORD_ENTITIES:
        return LockedChange()
    return await enforce_locked_report_rules(
        ctx, *records, action=action, reason=reason,
        event_type=_LOCKED_RULE_EVENT_TYPE.get(entity, entity), event_id=record_id,
        updates=updates, before=before,
    )


# Who may change each kind of record through the generic edit and delete
# (2026-11-30 regression fixes; same rules as the dedicated routes):
#   * field records: the roles that may write daily reports; a delete also
#     needs the caller to be whoever logged it (or the author of the report
#     it is filed on), an admin or a project manager;
#   * a project's floors and locations: admin / project manager only;
#   * everything else (crews, equipment, people, certifications): any role
#     but the read-only viewer.
_FIELD_RECORD_ENTITIES = {
    "delays", "safety-events", "qc-issues", "rfis", "deliveries",
    "work-items", "change-orders", "photos",
}
_PROJECT_SETUP_ENTITIES = {"floors", "locations"}
_SOFT_DELETE_STATUSES = {"deleted", "void", "voided", "archived", "removed"}


async def _ensure_role_may_change(ctx: dict, entity: str, before: Optional[dict],
                                  *, delete: bool) -> None:
    from auth import ensure_field_record_writer, ensure_manager, ensure_not_read_only
    if entity in _PROJECT_SETUP_ENTITIES:
        ensure_manager(ctx, "Only an admin or a project manager can change "
                            f"{entity}.")
    elif entity in _FIELD_RECORD_ENTITIES:
        ensure_field_record_writer(ctx)
        # Photos keep the daily report rules above (a report's author may
        # remove any photo filed on it).
        if delete and entity != "photos":
            from services.edit_permissions import ensure_can_delete_field_record
            await ensure_can_delete_field_record(ctx, before)
    else:
        ensure_not_read_only(ctx)


@router.patch("/crud/{entity}/{id}")
async def crud_patch(entity: str, id: str, payload: dict,
                      bg: BackgroundTasks,
                      ctx: dict = Depends(require_tenant)):
    cfg = _cfg(entity)
    db = get_db()
    coll = db[cfg["collection"]]
    # Snapshot the before-state: crews use it to tell whether a supply-side
    # field moved (Bucket H Phase 4), and every entity uses it for the daily
    # report check below.
    before = await coll.find_one(
        tenant_filter(ctx["tenant_id"], {"id": id}), {"_id": 0},
    )
    # The reason for a change to a submitted or approved report is
    # metadata, not a record field.
    edit_reason = payload.pop("edit_reason", None) if isinstance(payload, dict) else None
    # Refuse field names the database would misread; drop server-owned
    # fields (ids, company, file keys, lock state, hashes).
    payload = _clean_crud_payload(payload)
    # Regression 12/08/2026 (#1, #50): this route takes a plain dictionary,
    # so the form models' NaN / Infinity refusal doesn't cover it.
    from services.safe_json import has_non_finite
    if has_non_finite(payload):
        raise HTTPException(422, "One of the numbers isn't a real number. Check the values and try again.")
    # Field issues, change orders and deliveries: read-only roles may not
    # change them; change orders only an admin or project manager
    # (services/record_roles.py).
    ensure_crud_entity_writer(ctx, entity)
    # 12/30/2026: moving a record to another daily report (or off one) is
    # for an admin or a project manager only, and the new report must be a
    # real report on the record's project. A superintendent used this to
    # file someone else's RFI on a draft report and then delete it. The
    # website never sends these fields here (services/generic_edit_rules.py).
    if before is not None:
        from services.generic_edit_rules import check_report_link_change
        await check_report_link_change(ctx, before, payload, db=db)
    await _ensure_daily_report_rules(ctx, entity, before, payload)
    # 12/23/2026: setting a status like "deleted" through the edit is a
    # delete, so the delete rules apply (as the assistant already does).
    _soft = str((payload or {}).get("status") or "").strip().lower()
    is_soft_delete = (_soft in _SOFT_DELETE_STATUSES
                      or any((payload or {}).get(k) for k in ("deleted_at", "archived_at", "is_deleted")))
    await _ensure_role_may_change(ctx, entity, before, delete=is_soft_delete)
    # 12/31/2026: values must fit their fields (no object or list in a text,
    # date or number field; text inside lists within the limits) and fields
    # the record does not have (made-up or server-kept names such as
    # logged_by) are dropped (services/generic_edit_rules.py).
    from services.generic_edit_rules import check_field_shapes
    payload = check_field_shapes(entity, payload, before)
    # A certification's person must be one of this company's people who is
    # not removed, as on create (resources_router.create_cert).
    if entity == "certifications" and before is not None and "person_id" in payload \
            and payload["person_id"] != before.get("person_id"):
        pid = payload["person_id"]
        person = await db.people.find_one(
            tenant_filter(ctx["tenant_id"], {"id": pid}), {"_id": 0, "status": 1},
        ) if isinstance(pid, str) and pid else None
        if not person or str(person.get("status") or "").lower() in _SOFT_DELETE_STATUSES:
            raise HTTPException(422, "Pick a person from your company's People list.")
    # Round 5: a record filed on a daily report keeps that report's date.
    from services.generic_edit_rules import REPORT_DATE_FIELDS, check_report_date_change
    if entity in REPORT_DATE_FIELDS:
        await check_report_date_change(ctx, before, payload,
                                       key=REPORT_DATE_FIELDS[entity], db=db)
    # A removal status on a submitted / approved report needs a reason like
    # a real delete (regression 12/23/2026), not the close-out rule.
    locked_change = await _locked_report_rules(
        ctx, entity, before, payload, action="delete" if is_soft_delete else "edit",
        reason=edit_reason, record_id=id,
        updates={k: v for k, v in payload.items()}, before=before or {},
    )
    # 12/30/2026: numbers follow the same rules as the create / update
    # forms for this kind of record (no negative delay days, money at most
    # 10 billion dollars, whole numbers where the form wants them), with
    # the same plain wording.
    from services.generic_edit_rules import check_number_fields
    payload = check_number_fields(entity, payload, before)
    if entity == "deliveries" and "status" in payload:
        from services.delivery_status import DELIVERY_STATUSES
        if payload["status"] not in DELIVERY_STATUSES:
            raise HTTPException(
                400, "Delivery status must be one of: " + ", ".join(DELIVERY_STATUSES))
        # A status a person picked is kept as is (services/delivery_status.py).
        payload["status_confirmed"] = True
    # A record can only be moved onto a project of the caller's own
    # company. A project id that is not found under this company is
    # dropped quietly (like the protected fields above) rather than
    # refused, so an older client's save still goes through with its
    # other edits.
    for _pk in ("project_id", "home_project_id"):
        _pv = payload.get(_pk)
        if _pk in payload and _pv == "":
            # Taking a record off its project stores no value (null), not
            # an empty text (12/31/2026).
            payload[_pk] = None
        if _pv not in (None, ""):
            if not isinstance(_pv, str) or not await db.projects.find_one(
                    tenant_filter(ctx["tenant_id"], {"id": _pv}), {"_id": 0, "id": 1}):
                payload.pop(_pk, None)
            else:
                # Moving a record onto a project: the caller must be
                # assigned to that project too (403 with the switch on;
                # recorded only while it is off). The record's current
                # project is checked by the route-level dependency.
                await check_project_access(ctx, _pv, write=True)
    if not payload:
        raise HTTPException(
            400, "Nothing to save: none of the sent changes can be applied here.")
    payload["updated_at"] = utc_now().isoformat()
    payload["updated_by"] = ctx["user"]["id"]
    try:
        res = await coll.update_one(
            tenant_filter(ctx["tenant_id"], {"id": id}), {"$set": payload},
        )
    except (PyMongoError, BSONError) as exc:
        # A value the database cannot store (for example a nested field
        # name starting with "$") is the client's mistake: answer 400, not
        # a server error.
        from pymongo.errors import DuplicateKeyError
        if isinstance(exc, DuplicateKeyError):
            raise HTTPException(409, "Another record already uses this code or name. "
                                     "Pick a different one.")
        raise HTTPException(400, "These changes could not be saved. "
                                 "Check the values and try again.")
    if not res.matched_count:
        raise _not_found(entity)
    doc = await coll.find_one(tenant_filter(ctx["tenant_id"], {"id": id}), {"_id": 0})
    if locked_change:
        from services.edit_permissions import record_locked_change
        await record_locked_change(ctx, locked_change, collection=cfg["collection"],
                                   record_id=id, action="edit", before=before, after=doc)
        doc = await coll.find_one(tenant_filter(ctx["tenant_id"], {"id": id}), {"_id": 0})
    # Bucket H Phase 4 -- crew supply recompute on default_headcount /
    # trade / status change. Background so the PATCH response stays
    # snappy; recompute touches 90 capacity rows per crew.
    if entity == "crews" and before is not None:
        supply_keys = {"default_headcount", "target_size", "trade",
                        "company_name", "home_project_id", "status"}
        if any(k in payload for k in supply_keys):
            try:
                from routers.resources_router import _bg_recompute_capacity
                bg.add_task(_bg_recompute_capacity, ctx["tenant_id"], id)
            except Exception:
                pass
    # Bucket C3a Phase 1 — keep gating_entities row in sync when status
    # changes through this generic CRUD path. Only fires for entity types
    # that have a gating CPM-node mapping. Status field name varies by
    # entity; the status mapper in services.gating_entities handles each.
    ge_type = _GATING_ENTITY_TYPE.get(entity)
    if ge_type and "status" in payload:
        try:
            from services.gating_entities import sync_status
            await sync_status(
                tenant_id=ctx["tenant_id"], entity_type=ge_type, entity_id=id,
                underlying_status=doc.get("status"),
                actor_id=ctx["user"]["id"], request_id=ctx["request_id"],
            )
        except Exception:
            # Sync is best-effort here — don't fail the underlying patch
            # if the gating service is in an odd state.
            pass
    # Time-aware MS Project sync (2026-07-03) -- a generic PATCH that
    # touches an RFI's status / date_responded / per_task_impacts can move
    # its per-task impact contribution (services.ms_project_sync), so fire
    # the same auto-recompute the dedicated /rfis PATCH fires; on a Mode-2
    # project that enqueues a fresh push reconciling the new target.
    # Fail-safe: a CPM problem must never block the CRUD write above.
    if (entity == "rfis" and (doc or {}).get("per_task_impacts")
            and any(k in payload for k in
                    ("status", "date_responded", "per_task_impacts"))):
        try:
            from services.cpm import auto_recompute_after_event
            await auto_recompute_after_event(
                ctx["tenant_id"], doc.get("project_id"),
                actor_id=ctx["user"]["id"], request_id=ctx["request_id"],
            )
        except Exception:
            pass
    return doc


async def _cascade_gating_entity_on_delete(db, tenant_id: str, entity: str,
                                            entity_id: str, actor_id: str,
                                            request_id: str) -> None:
    """Bucket C3a Phase 5 — when an underlying entity (rfi / submittal /
    work_item) is soft-deleted via /crud/{entity}/{id} DELETE, cascade
    its gating_entities row away and clear any daily-report row that
    references it. We hard-delete the gating row (audit log captures
    it) rather than marking 'withdrawn' so the dropdown filter doesn't
    have to special-case soft state on top of soft state."""
    ge_type = _GATING_ENTITY_TYPE.get(entity)
    if not ge_type:
        return
    ge = await db.gating_entities.find_one(
        tenant_filter(tenant_id, {"entity_type": ge_type, "entity_id": entity_id}),
        {"_id": 0},
    )
    if not ge:
        return

    # 1. Find every DR row pointing at this gate. Tenant-guarded via the
    #    parent daily_report — we don't have a tenant_id directly on
    #    daily_report_activities (legacy). Use a $in over DRs we own.
    dr_ids = [d["id"] for d in await db.daily_reports.find(
        tenant_filter(tenant_id, {}), {"_id": 0, "id": 1},
    ).to_list(5000)]
    affected = await db.daily_report_activities.find(
        {"constraint_reference_entity_id": ge["id"], "daily_report_id": {"$in": dr_ids}},
        {"_id": 0},
    ).to_list(2000)

    # 2. Reset constraint fields on each affected row + per-row audit.
    for r in affected:
        new_state = {
            "constraint_type": None,
            "constraint_reference_entity_type": None,
            "constraint_reference_entity_id": None,
            "constraint_other_description": None,
            "constraint_auto_filled": False,
        }
        await db.daily_report_activities.update_one(
            {"id": r["id"]}, {"$set": new_state},
        )
        await write_audit(
            tenant_id=tenant_id, table_name="daily_report_activities", op="UPDATE",
            record_id=r["id"],
            before={k: r.get(k) for k in new_state},
            after={**new_state, "_cascade_reason": f"gating_entity {ge['id']} deleted"},
            actor_id=actor_id, request_id=request_id,
        )

    # 3. Hard-delete the gating entity + audit.
    await db.gating_entities.delete_one(
        tenant_filter(tenant_id, {"id": ge["id"]}),
    )
    await write_audit(
        tenant_id=tenant_id, table_name="gating_entities", op="GATING_ENTITY_DELETE",
        record_id=ge["id"],
        before=ge, after={"_cascade_reason": f"underlying {entity} {entity_id} deleted",
                            "rows_reset": len(affected)},
        actor_id=actor_id, request_id=request_id,
    )


@router.delete("/crud/{entity}/{id}")
async def crud_delete(entity: str, id: str, bg: BackgroundTasks,
                       ctx: dict = Depends(require_tenant),
                       reason: Optional[str] = None,
                       edit_reason: Optional[str] = None):
    cfg = _cfg(entity)
    db = get_db()
    coll = db[cfg["collection"]]
    table_name = _AUDIT_TABLE.get(entity, cfg["collection"])
    # Snapshot the row BEFORE we touch it so the audit entry has the full
    # before-state. Tenant-filtered so cross-tenant attempts return 404.
    before = await coll.find_one(tenant_filter(ctx["tenant_id"], {"id": id}), {"_id": 0})
    if not before:
        raise _not_found(entity)
    ensure_crud_entity_writer(ctx, entity)
    await _ensure_daily_report_rules(ctx, entity, before)
    await _ensure_role_may_change(ctx, entity, before, delete=True)
    # On a submitted or approved report: the author, an admin or a project
    # manager, with a reason (query `reason` or `edit_reason`).
    locked_change = await _locked_report_rules(
        ctx, entity, before, action="delete", reason=edit_reason or reason, record_id=id,
    )
    from services.edit_permissions import record_locked_change
    if cfg.get("soft_delete"):
        res = await coll.update_one(
            tenant_filter(ctx["tenant_id"], {"id": id}),
            {"$set": {"status": "deleted",
                      "deleted_at": utc_now().isoformat(),
                      "deleted_by": ctx["user"]["id"]}},
        )
        # The "removed after submit" entry is written only once the delete
        # has actually happened (12/08/2026).
        if locked_change and res.matched_count:
            await record_locked_change(ctx, locked_change, collection=cfg["collection"],
                                       record_id=id, action="delete", before=before)
        after = await coll.find_one(tenant_filter(ctx["tenant_id"], {"id": id}), {"_id": 0})
        await write_audit(
            tenant_id=ctx["tenant_id"], table_name=table_name, op="UPDATE",
            record_id=id, before=before, after=after,
            actor_id=ctx["user"]["id"], request_id=ctx["request_id"],
        )
        # Bucket H Phase 4 -- crew soft-delete: zero out future capacity,
        # preserve historical (recompute_capacity_for_crew checks status
        # and takes the archived branch). Background.
        if entity == "crews":
            try:
                from routers.resources_router import _bg_recompute_capacity
                bg.add_task(_bg_recompute_capacity, ctx["tenant_id"], id)
            except Exception:
                pass
        # Bucket C3a Phase 5 — cascade gating_entity + DR-row constraint
        # reset. Best-effort: failure here doesn't roll back the soft-
        # delete (the underlying row is already marked status=deleted
        # and a partial cascade is better than a 500).
        try:
            await _cascade_gating_entity_on_delete(
                db, ctx["tenant_id"], entity, id,
                ctx["user"]["id"], ctx["request_id"],
            )
        except Exception:
            pass
        # Time-aware MS Project sync (2026-07-03) -- soft-deleting an RFI
        # sets status='deleted', which drops its per-task impact target to
        # 0 (services.ms_project_sync only counts draft/sent/in_review/
        # answered/closed). Recompute so a Mode-2 project enqueues a push
        # that reverts the days this RFI had applied in Microsoft Project.
        # Fail-safe: a CPM problem must never block the delete.
        if entity == "rfis" and (before.get("per_task_impacts") or []):
            try:
                from services.cpm import auto_recompute_after_event
                await auto_recompute_after_event(
                    ctx["tenant_id"], before.get("project_id"),
                    actor_id=ctx["user"]["id"], request_id=ctx["request_id"],
                )
            except Exception:
                pass
        return {"ok": True, "soft_deleted": True}
    else:
        res = await coll.delete_one(tenant_filter(ctx["tenant_id"], {"id": id}))
        await write_audit(
            tenant_id=ctx["tenant_id"], table_name=table_name, op="DELETE",
            record_id=id, before=before, after=None,
            actor_id=ctx["user"]["id"], request_id=ctx["request_id"],
        )
        if locked_change and res.deleted_count:
            await record_locked_change(ctx, locked_change, collection=cfg["collection"],
                                       record_id=id, action="delete", before=before)
        # Same cascade for hard-delete entities (none in current config
        # are mapped to gating but kept for forward compat).
        try:
            await _cascade_gating_entity_on_delete(
                db, ctx["tenant_id"], entity, id,
                ctx["user"]["id"], ctx["request_id"],
            )
        except Exception:
            pass
        return {"ok": True, "hard_deleted": True}


# ============================================================
# Auto-detect rooms from a plan PDF (Claude vision)
# ============================================================
class AutoDetectRoomsRequest(StrictModel):
    drawing_revision_id: str
    floor_id: str
    page: int = 1
    create_locations: bool = True


@router.post("/spatial/auto-detect-rooms")
async def auto_detect_rooms(payload: AutoDetectRoomsRequest, ctx: dict = Depends(require_tenant)):
    """Render the plan PDF page, send to Claude vision, ask it to identify
    every room (label + polygon points). Optionally create a Location per
    detected room. Master prompt §22 — drawing_ingest agent."""
    from services.anthropic_compat import LlmChat, UserMessage, ImageContent
    from services.llm_keys import llm_api_key
    import pdf2image
    from PIL import Image
    from auth import ensure_manager

    db = get_db()
    rev = await db.drawing_revisions.find_one(
        tenant_filter(ctx["tenant_id"], {"id": payload.drawing_revision_id}),
        {"_id": 0},
    )
    if not rev or not (rev.get("storage_path") or rev.get("pdf_url")):
        raise HTTPException(404, "Drawing revision not found")
    floor = await db.floors.find_one(
        tenant_filter(ctx["tenant_id"], {"id": payload.floor_id}), {"_id": 0},
    )
    if not floor:
        raise HTTPException(404, "Floor not found")
    # Both ids come in the body: the drawing and the floor (where rooms are
    # created) must be on projects the caller is assigned to.
    await check_record_access(ctx, "drawing_revision", payload.drawing_revision_id, write=True)
    await check_project_access(ctx, floor.get("project_id"), write=True)

    from services.storage import aget_object, key_belongs_to_tenant
    plan_key = rev.get("storage_path") or rev.get("pdf_url")
    # Only ever read a file stored under the caller's own company.
    if not key_belongs_to_tenant(plan_key, ctx["tenant_id"]):
        raise HTTPException(404, "Drawing revision not found")
    # Creating locations is project setup, done by the office (2026-11-30).
    if payload.create_locations:
        ensure_manager(ctx, "Only an admin or a project manager can change locations.")
    pdf_bytes, _ = await aget_object(plan_key)
    try:
        images = pdf2image.convert_from_bytes(
            pdf_bytes, first_page=payload.page, last_page=payload.page, dpi=120,
        )
        img = images[0] if images else None
    except Exception as e:
        raise HTTPException(500, f"pdf2image: {e}")
    if img is None:
        raise HTTPException(500, "Could not render plan page")

    buf = io.BytesIO()
    img.save(buf, format="PNG")
    img_b64 = base64.b64encode(buf.getvalue()).decode()
    pdf_w_pt = float(rev.get("page_width") or rev.get("pdf_width_px") or img.size[0] * 72.0 / 120.0)
    pdf_h_pt = float(rev.get("page_height") or rev.get("pdf_height_px") or img.size[1] * 72.0 / 120.0)
    img_w_px, img_h_px = img.size

    sys = (
        "You are an architectural drafting assistant analysing a floor plan. "
        "Identify every distinct room or enclosed space (skip stairs, elevators, "
        "unlabeled corridors). Reply with a JSON object only, no prose, no "
        "markdown:\n\n"
        '{"rooms": [{"name": "Conference Room 305", "code": "305", '
        '"polygon": [[x1,y1],[x2,y2],...]}, ...]}\n\n'
        "polygon points are in image-pixel coordinates of the source image, in "
        "clockwise order, NOT closed (do not repeat the first point at end). "
        "Use the room number printed on the plan as 'code'; if the room has a "
        "labelled name (e.g. 'Conference Rm A') use that as 'name', otherwise "
        '"Room <code>". Skip rooms whose polygon would be smaller than 60 pixels.'
    )
    api_key = llm_api_key() or ""
    chat = LlmChat(
        api_key=api_key,
        session_id=f"rooms-{payload.drawing_revision_id}-{payload.floor_id}",
        system_message=sys,
    )  # model: services.ai_models.claude_model(), the LlmChat default
    try:
        msg = UserMessage(
            text="Identify every room on this floor plan. Return JSON only.",
            file_contents=[ImageContent(image_base64=img_b64)],
        )
        resp = await chat.send_message(msg)
    except Exception as e:
        raise HTTPException(502, f"LLM: {e}")

    cleaned = re.sub(r"^```(?:json)?\s*|\s*```$", "", str(resp).strip(),
                     flags=re.IGNORECASE | re.MULTILINE)
    try:
        data = json.loads(cleaned)
    except Exception:
        m = re.search(r"\{[\s\S]+\}", cleaned)
        data = json.loads(m.group(0)) if m else {"rooms": []}

    rooms = data.get("rooms", [])
    # Convert pixel coords back to PDF pt
    sx = pdf_w_pt / img_w_px
    sy = pdf_h_pt / img_h_px
    detected: list[dict] = []
    for r in rooms:
        try:
            polygon = [[round(p[0] * sx, 2), round(p[1] * sy, 2)] for p in r.get("polygon", [])]
            if len(polygon) < 3:
                continue
            detected.append({
                "name": r.get("name") or f"Room {r.get('code') or '?'}",
                "code": r.get("code") or "",
                "polygon": polygon,
            })
        except Exception:
            continue

    created: list[dict] = []
    if payload.create_locations:
        for r in detected:
            # Avoid duplicates by code
            existing = await db.locations.find_one(tenant_filter(ctx["tenant_id"], {
                "floor_id": payload.floor_id,
                "code": r["code"] or r["name"][:24],
            }), {"_id": 0, "id": 1})
            if existing:
                continue
            # Compute centroid for spatial_centroid
            cx = sum(p[0] for p in r["polygon"]) / len(r["polygon"])
            cy = sum(p[1] for p in r["polygon"]) / len(r["polygon"])
            doc = {
                "id": gen_id(),
                "tenant_id": ctx["tenant_id"],
                "project_id": floor["project_id"],
                "floor_id": payload.floor_id,
                "zone_id": None,
                "code": (r["code"] or r["name"][:24]) or "rm",
                "name": r["name"],
                "location_type": "room",
                "area_sqft": None,
                "spatial_centroid": {"x": round(cx, 2), "y": round(cy, 2)},
                "polygon_geojson": {
                    "type": "Polygon",
                    "coordinates": [r["polygon"] + [r["polygon"][0]]],
                },
                "created_at": utc_now().isoformat(),
                "created_by": ctx["user"]["id"],
            }
            await db.locations.insert_one(doc.copy())
            created.append({"id": doc["id"], "code": doc["code"], "name": doc["name"]})
    return {
        "detected_count": len(detected),
        "created_count": len(created),
        "detected": detected,
        "created": created,
    }


# ============================================================
# Onboarding / getting-started workflow
# ============================================================
ONBOARDING_STEPS = [
    {
        "id": "01_project",
        "title": "Confirm your project",
        "body": "ICE Schedule Ops is multi-tenant. Make sure the right project is selected in the top bar (next to the search). Every entity you create is scoped to that project.",
        "action": "Select a project in the top bar.",
        "route": "/projects",
    },
    {
        "id": "02_master_doc",
        "title": "Fill in the project master doc",
        "body": "Tell the platform what kind of build this is — new construction, renovation, tenant improvement, or infrastructure. Set occupancy, hazmat, and security flags. Every AI agent reads this on every call, so a renovation project gets phasing-aware suggestions while new construction gets foundation-out sequencing.",
        "action": "Open Master doc in the sidebar.",
        "route": "/master-doc",
    },
    {
        "id": "03_floors",
        "title": "Define the floors",
        "body": "Floors are the vertical organisation of your building. Each floor has a number, name, elevation in feet, and a height in feet. Locations (rooms, zones) hang off a floor.",
        "action": "Use Locations page or call the copilot: 'Add a floor: number 3, name Mezzanine, elevation 24 feet, height 12 feet.'",
        "route": "/locations",
    },
    {
        "id": "04_drawings",
        "title": "Upload your plan PDFs",
        "body": "Upload at least one floor plan PDF per floor. The drawing won't auto-create rooms by itself — see the next step. Keep one PDF per sheet (e.g. A-101 Floor 1, A-102 Floor 2).",
        "action": "Drawings page → Upload drawing.",
        "route": "/drawings",
    },
    {
        "id": "05_rooms_auto",
        "title": "Auto-detect rooms from a plan (Claude vision)",
        "body": "Open Polygon editor, pick a floor, pick the plan revision you uploaded for that floor, then click 'AI auto-detect rooms'. Claude reads the plan and creates a Location record for every room it finds, complete with the room polygon and centroid.",
        "action": "Polygon editor → choose floor + drawing → AI auto-detect rooms.",
        "route": "/polygon-editor",
    },
    {
        "id": "06_rooms_manual",
        "title": "Or draw rooms manually",
        "body": "If the auto-detect misses a room (irregular shape, faint walls), pick that room in the dropdown and click on the plan to draw the polygon point-by-point. Last point closes back to the first.",
        "action": "Polygon editor → click on the plan to draw points.",
        "route": "/polygon-editor",
    },
    {
        "id": "07_calibrate",
        "title": "Calibrate the plan scale",
        "body": "In the drawing viewer, pick the Calibrate tool, click the two ends of a known dimension on the plan (often a printed scale bar), and enter the real-world distance in feet/inches. This stores ft-per-px for that revision so polygon coordinates map to real square footage.",
        "action": "Drawings → open a drawing → Calibrate tool.",
        "route": "/drawings",
    },
    {
        "id": "08_specs",
        "title": "Upload specifications",
        "body": "Upload the spec book PDF (CSI MasterFormat). The platform extracts every section (e.g. 03 30 00 Cast-In-Place Concrete), builds a TF-IDF semantic search index, and auto-generates a Submittal log row for every '1.4 SUBMITTALS' paragraph.",
        "action": "Specs page → Upload spec PDF.",
        "route": "/specs",
    },
    {
        "id": "09_schedule",
        "title": "Import the schedule",
        "body": "Upload your existing Primavera P6 (.xer) or MS Project (.mpp/.mpx) file directly. The platform uses MPXJ (Java) to parse it — tasks come in with their planned start/finish, durations, predecessors, and milestone flags. Or upload CSV/XLSX if you don't have those.",
        "action": "Imports → Schedule import.",
        "route": "/imports",
    },
    {
        "id": "10_resources",
        "title": "Set up crews, equipment, and people",
        "body": "Resources are the actors: crews, equipment, and individuals (with certifications and prevailing-wage rates). Tasks consume resources for cost forecasting and conflict detection.",
        "action": "Resources → Crews / Equipment / People / Certifications.",
        "route": "/resources/crews",
    },
    {
        "id": "11_daily",
        "title": "File daily reports",
        "body": "Each day, the field super opens Daily reports for the date, fills out weather + activity rows (each task gets pct_complete_start_of_day, pct_complete_end_of_day, crew_count, hours_worked, delay_minutes), and submits. The platform auto-rolls into the weekly PDF.",
        "action": "Daily reports → New report for today.",
        "route": "/daily-reports",
    },
    {
        "id": "12_copilot",
        "title": "Ask the AI copilot to do work for you",
        "body": "Click the Bot icon in the bottom-right. Ask: 'Add a task: install conference-room AV, duration 4 days', 'Create RFI about ceiling height conflict in Room 305', 'Mark A1130 as 75 percent complete', 'Show me all open RFIs'. The copilot reads your master doc, your spec sections, and past resolved RFIs (knowledge base) before answering.",
        "action": "Click the blue Bot button bottom-right.",
        "route": None,
    },
]


@router.get("/onboarding/getting-started")
async def get_onboarding(ctx: dict = Depends(require_tenant)):
    """Plain-text walkthrough — no markdown anywhere."""
    db = get_db()
    state: dict = {}
    # progress hints — does the project have any of these yet?
    project_id = None
    # Per-project access (switch on): the first project the caller may see.
    proj = await db.projects.find_one(
        await project_scope_filter(ctx, tenant_filter(ctx["tenant_id"]), field="id"),
        {"_id": 0, "id": 1})
    if proj:
        project_id = proj["id"]
        state["02_master_doc"] = bool(await db.master_docs.find_one(
            tenant_filter(ctx["tenant_id"], {"project_id": project_id}), {"_id": 0}))
        state["03_floors"] = bool(await db.floors.find_one(
            tenant_filter(ctx["tenant_id"], {"project_id": project_id}), {"_id": 0}))
        state["04_drawings"] = bool(await db.drawings.find_one(
            tenant_filter(ctx["tenant_id"], {"project_id": project_id}), {"_id": 0}))
        state["05_rooms_auto"] = (await db.locations.count_documents(
            tenant_filter(ctx["tenant_id"], {"project_id": project_id}))) > 0
        state["08_specs"] = bool(await db.specs.find_one(
            tenant_filter(ctx["tenant_id"], {"project_id": project_id}), {"_id": 0}))
        # Unplanned field work is not part of the schedule (2026-11-18).
        state["09_schedule"] = (await db.tasks.count_documents(
            tenant_filter(ctx["tenant_id"], {"project_id": project_id, "created_in_field": {"$ne": True}}))) > 0
        state["10_resources"] = (await db.crews.count_documents(
            tenant_filter(ctx["tenant_id"]))) > 0
        state["11_daily"] = (await db.daily_reports.count_documents(
            tenant_filter(ctx["tenant_id"], {"project_id": project_id}))) > 0
    return {
        "steps": [{**s, "complete": state.get(s["id"], False)} for s in ONBOARDING_STEPS],
        "completed_count": sum(1 for v in state.values() if v),
        "total": len(ONBOARDING_STEPS),
    }
