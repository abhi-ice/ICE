"""Daily-report router. Master prompt §10: pre-populate from 2WLA at 7am."""
import logging
import re
import unicodedata
import requests
from fastapi import APIRouter, Depends, HTTPException
from pymongo.errors import DuplicateKeyError
from datetime import date, datetime, timedelta, timezone
from typing import Optional
from pydantic import Field
from database import get_db, tenant_filter
from services.site_time import project_today_iso_for
from models import LongText
from models import (
    DailyReport, DailyReportCreate, DailyReportUpdate,
    DailyReportActivity, DailyReportActivityUpdate,
    DailyPresence, DailyPresenceCreate, DailyPresenceUpdate,
    UnplannedActivityCreate,
    EDIT_REASON_MIN_LEN,
    gen_id, utc_now, StrictModel,
)
from auth import require_tenant, require_daily_report_writer
from audit import write_audit
# Per-project access (2026-11-16). Routes with a project id or a daily
# report / activity / presence id in the URL are already checked by the
# route-level dependency (services/project_access.enforce_project_scope).
# The calls below cover ids that arrive in the request body, and lists.
from services.project_access import (
    check_project_access, check_record_access, project_scope_filter,
)
from services.project_scope import require_project
# Report ownership (2026-11-16): a draft is changed only by its author, an
# admin or a project manager; a submitted report is deleted only by an admin
# or project manager. See services/edit_permissions.py.
from services.edit_permissions import ensure_can_change_draft, ensure_can_delete_report
from services.edit_permissions import LOCKED_DELETE_FORBIDDEN, NotReportAuthorError

logger = logging.getLogger("ice_schedule_ops.dr")

router = APIRouter(tags=["daily-reports"])


# Day-1 audit #49/#51 (2026-10-25): a report is locked once it is
# submitted AND once it is approved. Before this, the plain lock checks
# below only tested == "submitted", so an approved report re-opened for
# edits. Matches services/edit_permissions.py, which already treats both
# as locked for the edit-with-reason / add-with-reason paths.
_LOCKED_DR_STATUSES = ("submitted", "approved")


def _dr_locked_detail(status: Optional[str]) -> str:
    """Plain-English 409 message for a locked report."""
    if status == "approved":
        return "This daily report was already approved, so this can't be changed any more."
    return "This daily report was already submitted, so this can't be changed any more."


_SUBMIT_APPROVED_DETAIL = "This report was already approved and can't be submitted again."


async def _refresh_actuals_after_report_lock(ctx: dict, project_id, daily_report_id: str) -> None:
    """On submit and on approve: recompute actual start / finish for every
    task on this report's rows, then run one schedule recompute for the
    project. A task touched only by an older (back-dated) report gets its
    actual dates here even when no row save triggered it. Percent complete
    is never changed. Best effort: the report is already saved, so a failure
    here is logged and never undoes the submit or approval."""
    try:
        from services.schedule_feedback import recompute_actuals_for_report
        task_ids = await recompute_actuals_for_report(get_db(), ctx["tenant_id"], daily_report_id)
        if task_ids and project_id:
            from services.cpm import auto_recompute_after_event
            await auto_recompute_after_event(
                ctx["tenant_id"], project_id,
                actor_id=ctx["user"]["id"], request_id=ctx["request_id"],
            )
    except Exception as exc:
        logger.warning("actual-date refresh after report %s failed: %s", daily_report_id, exc)


# Bucket D Phase 4 -- supplements appendix. Returns every event with
# parent_daily_report_id == this DR, grouped by collection. The DR
# detail view renders this below the main panels so the parent shows
# its supplement trail.
@router.get("/daily-reports/{daily_report_id}/supplements")
async def list_supplements_for_dr(
    daily_report_id: str, ctx: dict = Depends(require_tenant),
):
    db = get_db()
    dr = await db.daily_reports.find_one(
        tenant_filter(ctx["tenant_id"], {"id": daily_report_id}),
        {"_id": 0, "id": 1, "report_date": 1, "status": 1},
    )
    if not dr:
        raise HTTPException(404, "Daily report not found")
    out: dict = {"daily_report_id": daily_report_id, "report_date": dr.get("report_date")}
    coll_map = {
        "delays": "delays", "rfis": "rfis", "qc_issues": "qc_issues",
        "safety_events": "safety_events", "deliveries": "deliveries",
        "coordination_events": "coordination_events", "photos": "photos",
        "daily_report_activities": "daily_report_activities",
    }
    for key, coll in coll_map.items():
        rows = await db[coll].find(
            {"parent_daily_report_id": daily_report_id},
            {"_id": 0},
        ).sort("supplement_filed_at", -1).to_list(length=200)
        out[key] = rows
    return out


# Bucket D Phase 3 -- gallery views show "affected activity" chips.
# Originally event collections stored linked_dr_activity_ids (per-DR
# WBS row ids); the Bucket D Corrective (2026-05-08) renamed this to
# linked_task_ids (master schedule scope). This batch endpoint still
# works against daily_report_activities for chip rendering of the per-
# DR grid view; gallery chips on event rows now resolve via the master
# `tasks` collection in the frontend.
@router.get("/projects/{project_id}/dr-activity-chips")
async def dr_activity_chips(
    project_id: str, ids: str = "", ctx: dict = Depends(require_tenant),
):
    """ids is a comma-separated list of daily_report_activities.id values.
    Returns [{id, daily_report_id, dr_date, activity_code,
    activity_description, schedule_activity_id}]. Capped at 500 ids per
    call -- the frontend pages cap at <100 visible rows so this is
    well within range."""
    db = get_db()
    parts = [s.strip() for s in (ids or "").split(",") if s.strip()][:500]
    if not parts:
        return []
    rows = await db.daily_report_activities.find(
        {"id": {"$in": parts}},
        {"_id": 0, "id": 1, "daily_report_id": 1, "schedule_activity_id": 1,
         "activity_code": 1, "activity_description": 1},
    ).to_list(length=None)
    # Tenant-guard via parent DR + denormalize report_date.
    dr_ids = list({r.get("daily_report_id") for r in rows if r.get("daily_report_id")})
    drs: dict[str, dict] = {}
    if dr_ids:
        # Per-project access: only rows whose report is in a project the
        # caller may see (no change while FF_PROJECT_ACCESS is off).
        dr_q = await project_scope_filter(
            ctx, tenant_filter(ctx["tenant_id"], {"id": {"$in": dr_ids}}),
        )
        dr_docs = await db.daily_reports.find(
            dr_q, {"_id": 0, "id": 1, "report_date": 1},
        ).to_list(length=None)
        drs = {d["id"]: d for d in dr_docs}
    out: list[dict] = []
    for r in rows:
        dr = drs.get(r.get("daily_report_id"))
        if not dr:
            # Cross-tenant or orphan -- skip.
            continue
        out.append({
            "id": r["id"],
            "daily_report_id": r["daily_report_id"],
            "dr_date": dr.get("report_date"),
            "activity_code": r.get("activity_code"),
            "activity_description": r.get("activity_description"),
            "schedule_activity_id": r.get("schedule_activity_id"),
        })
    return out


def _scheduled_window_expr(report_date_iso: str) -> dict:
    """Single-date contains-check via the shared slip-aware helper (pt.72):
    a contains-check is just overlap(day, day)."""
    from services.schedule_filters import effective_schedule_overlap
    return effective_schedule_overlap(report_date_iso, report_date_iso)


async def _prepopulate_grid(tenant_id: str, project_id: str, daily_report_id: str, report_date: date):
    """Find activities scheduled for the day → create grid rows. A task is
    'scheduled for this day' iff its EFFECTIVE window (projected dates when
    slipped, else planned) contains report_date — see _scheduled_window_expr.
    Pre-fill pct_complete_start_of_day from yesterday's end_of_day or
    task.pct_complete.

    Paperwork tasks (preconstruction_paperwork, construction_paperwork,
    closeout_paperwork) ARE pre-populated alongside field-work rows --
    the DR UI renders them in dedicated read-only reference sections
    ("Before · Reference") so the super can see what paperwork is
    happening today without acting on it. The exported PDF filters
    them back out (iter6_router._grid_section_for == 2).
    """
    db = get_db()
    rd_iso = report_date.isoformat()
    tasks = await db.tasks.find(
        # Unplanned field work is not part of the schedule (2026-11-18).
        # A new report is pre-filled with scheduled work only; the super adds
        # unplanned work on purpose through the activity picker.
        tenant_filter(tenant_id, {
            "project_id": project_id,
            "status": {"$nin": ["deleted", "complete"]},
            "$expr": _scheduled_window_expr(rd_iso),
            "created_in_field": {"$ne": True},
        }),
        {"_id": 0},
    ).limit(200).to_list(200)

    from services.schedule_feedback import start_of_day_pct, task_report_histories
    from services.progress_ratchet import clamp_to_limits, limits_from_history
    yesterday =(report_date - timedelta(days=1)).isoformat()
    # Existing rows we already have so we don't double-insert on refresh
    existing = await db.daily_report_activities.find(
        {"daily_report_id": daily_report_id},
        {"_id": 0, "schedule_activity_id": 1, "position": 1},
    ).to_list(500)
    existing_ids = {r["schedule_activity_id"] for r in existing}
    next_pos = max((r["position"] for r in existing), default=-1) + 1

    inserted = 0
    # Report history for every new task in one query (not one per task).
    histories = await task_report_histories(
        db, tenant_id, [t["id"] for t in tasks if t["id"] not in existing_ids])
    prev_dr = await db.daily_reports.find_one(
        tenant_filter(tenant_id, {"project_id": project_id, "report_date": yesterday}),
        {"_id": 0, "id": 1},
    )
    for t in tasks:
        if t["id"] in existing_ids:
            continue
        # A back-dated report starts from the earlier report's end-of-day,
        # never from today's progress (see start_of_day_pct).
        prev_pct = await start_of_day_pct(db, tenant_id, t, rd_iso,
                                          history=histories.get(t["id"], []))
        if prev_dr:
            prev_row = await db.daily_report_activities.find_one(
                {"daily_report_id": prev_dr["id"], "schedule_activity_id": t["id"]},
                {"_id": 0, "pct_complete_end_of_day": 1},
            )
            if prev_row and prev_row.get("pct_complete_end_of_day") is not None:
                prev_pct = float(prev_row["pct_complete_end_of_day"])
        # Progress lock: a new row never starts below what an earlier
        # submitted report recorded, nor above a later submitted one.
        prev_pct = clamp_to_limits(prev_pct, limits_from_history(
            histories.get(t["id"], []), rd_iso, exclude_dr_id=daily_report_id))

        loc_name = None
        if t.get("location_id"):
            loc = await db.locations.find_one(tenant_filter(tenant_id, {"id": t["location_id"]}), {"_id": 0, "name": 1})
            if loc:
                loc_name = loc["name"]

        crew_id = t.get("crew_id")
        target_size = 0
        if crew_id:
            crew = await db.crews.find_one(tenant_filter(tenant_id, {"id": crew_id}), {"_id": 0, "target_size": 1})
            if crew:
                target_size = int(crew.get("target_size") or 0)

        row = {
            "id": gen_id(),
            "daily_report_id": daily_report_id,
            "schedule_activity_id": t["id"],
            "position": next_pos,
            "pct_complete_start_of_day": prev_pct,
            "pct_complete_end_of_day": prev_pct,
            "crew_count": target_size,
            "crew_id": crew_id,
            "hours_worked": 0,
            "delay_minutes": 0,
            "delay_reason": None,
            "weather_impact_minutes": 0,
            "notes": None,
            "status_at_end_of_day": t.get("status", "not_started"),
            "activity_code": t["activity_code"],
            "activity_description": t["description"],
            "location_name": loc_name,
            "trade_code": t.get("trade_code"),
        }
        await db.daily_report_activities.insert_one(row.copy())
        next_pos += 1
        inserted += 1
    return inserted


# Project statuses that mean the job is over: no new daily reports.
CLOSED_PROJECT_STATUSES = ("complete", "cancelled")
BEFORE_NTP_CODE = "before_notice_to_proceed"


def _check_project_open_for_new_report(proj: dict, payload) -> None:
    """Before a NEW report is created (2026-11-30):
      * a project marked complete or cancelled gets no new reports (409);
      * a report dated before the project's notice to proceed (or its start
        date when no notice to proceed is recorded) needs the person to
        confirm: 409 code "before_notice_to_proceed" when the screen sent
        confirm_before_start=False. Left out (older screens, queued offline
        saves) the report is created, so a queued save is never refused.
    Opening a report that already exists is never refused."""
    from services.date_format import format_date_mmddyyyy
    status = str((proj or {}).get("status") or "").lower()
    if status in CLOSED_PROJECT_STATUSES:
        word = "complete" if status == "complete" else "cancelled"
        raise HTTPException(409, {
            "code": "project_closed",
            "message": (f"This project is marked {word}, so new daily reports can't be started. "
                        "An admin or project manager can change the project's status on the Projects page."),
        })
    if payload.confirm_before_start is False:
        start = (proj or {}).get("ntp_date") or (proj or {}).get("start_date")
        start_s = str(start)[:10] if start else ""
        if start_s and payload.report_date.isoformat() < start_s:
            label = "notice to proceed" if (proj or {}).get("ntp_date") else "start date"
            raise HTTPException(409, {
                "code": BEFORE_NTP_CODE,
                "message": (f"This report is dated {format_date_mmddyyyy(payload.report_date)}, before the "
                            f"project's {label} ({format_date_mmddyyyy(start_s)}). Start it anyway?"),
                "start_date": start_s,
            })


@router.post("/daily-reports", response_model=DailyReport, dependencies=[Depends(require_daily_report_writer)])
async def create_or_get_daily_report(payload: DailyReportCreate, ctx: dict = Depends(require_tenant)):
    db = get_db()
    # Company check (404 for an unknown project) then the per-project
    # access check (403 "You are not assigned to this project", which a
    # phone keeps queued; recorded only while the switch is off).
    proj = await require_project(ctx, payload.project_id, {"_id": 0})
    existing = await db.daily_reports.find_one(
        tenant_filter(ctx["tenant_id"], {
            "project_id": payload.project_id,
            "report_date": payload.report_date.isoformat(),
        }),
        {"_id": 0},
    )
    if existing:
        return DailyReport(**existing)
    _check_project_open_for_new_report(proj, payload)
    doc = payload.model_dump(mode="json")
    doc.pop("confirm_before_start", None)
    # Report ownership (2026-11-16): the author of a draft is the only field
    # user who may change it. An admin or project manager who opens the day
    # first (for example "+ New" in a gallery, or the date picker) is not
    # counted as its author: they can change any draft anyway, and counting
    # them would lock the superintendent out of the day's only report. The
    # draft then has no author and is open to every field writer on the
    # project, the same as an older report; who opened it is kept in
    # opened_by. An admin or project manager can also hand a draft to
    # another writer (PATCH /daily-reports/{id}/author).
    from services.edit_permissions import is_privileged
    opener_is_privileged = is_privileged(ctx)
    doc.update({
        "id": gen_id(),
        "tenant_id": ctx["tenant_id"],
        "status": "draft",
        "prepared_by": None if opener_is_privileged else ctx["user"]["id"],
        "opened_by": ctx["user"]["id"] if opener_is_privileged else None,
        "submitted_by": None,
        "submitted_at": None,
        "approved_by": None,
        "approved_at": None,
        "created_at": utc_now().isoformat(),
    })
    try:
        await db.daily_reports.insert_one(doc.copy())
    except DuplicateKeyError:
        # Day-1 audit #67 (2026-10-25): two "open today's report" requests
        # (a double tap, or a phone and a desktop at the same moment) can
        # both miss the find_one above. The unique index on (tenant_id,
        # project_id, report_date) makes the loser fail here; hand it the
        # report the winner just created instead of a 500. The winner
        # already pre-populated the grid and wrote the audit row.
        existing = await db.daily_reports.find_one(
            tenant_filter(ctx["tenant_id"], {
                "project_id": payload.project_id,
                "report_date": payload.report_date.isoformat(),
            }),
            {"_id": 0},
        )
        if existing:
            return DailyReport(**existing)
        raise
    # Reports start empty; the super adds today's activities from the picker.
    await write_audit(
        tenant_id=ctx["tenant_id"], table_name="daily_reports", op="INSERT",
        record_id=doc["id"], before=None, after=doc,
        actor_id=ctx["user"]["id"], request_id=ctx["request_id"],
    )
    return DailyReport(**doc)


@router.post("/daily-reports/{daily_report_id}/refresh-grid", dependencies=[Depends(require_daily_report_writer)])
async def refresh_grid(daily_report_id: str, ctx: dict = Depends(require_tenant)):
    """Re-run pre-populate against the current schedule. Picks up any
    activity whose [planned_start, planned_finish] now contains the report
    date but isn't yet in the grid. Idempotent — never duplicates rows."""
    db = get_db()
    dr = await db.daily_reports.find_one(tenant_filter(ctx["tenant_id"], {"id": daily_report_id}), {"_id": 0})
    if not dr:
        raise HTTPException(404, "Daily report not found")
    if dr.get("status") in _LOCKED_DR_STATUSES:
        raise HTTPException(409, _dr_locked_detail(dr.get("status")))
    ensure_can_change_draft(ctx, dr)
    inserted = await _prepopulate_grid(
        tenant_id=ctx["tenant_id"], project_id=dr["project_id"],
        daily_report_id=daily_report_id, report_date=date.fromisoformat(dr["report_date"]),
    )
    return {"inserted": inserted}


@router.get("/projects/{project_id}/daily-reports", response_model=list[DailyReport])
async def list_daily_reports(project_id: str, ctx: dict = Depends(require_tenant)):
    db = get_db()
    # Regression 12/08/2026 (#72): an unknown project is 404, like the
    # other project routes, not an empty list.
    await require_project(ctx, project_id)
    docs = await db.daily_reports.find(
        tenant_filter(ctx["tenant_id"], {"project_id": project_id}), {"_id": 0},
    ).sort("report_date", -1).to_list(200)
    return [DailyReport(**d) for d in docs]


async def _reverse_dr_schedule_effects(db, ctx: dict, dr: dict) -> dict:
    """Undo what this report wrote onto schedule tasks: progress, status,
    crew and hours; soft-delete unplanned tasks it created. Progress is reset
    only when this report is the one that currently sets it (the task's
    last_synced_from_dr points at it): it then goes back to the end-of-day
    of the latest-dated report row that remains (see
    services.schedule_feedback.current_progress_from_reports). Progress set
    outside reports (Microsoft Project sync, a Tasks page edit) or by a
    later report is kept."""
    tid_tenant = ctx["tenant_id"]
    dr_id = dr["id"]
    rows = await db.daily_report_activities.find(
        {"daily_report_id": dr_id}, {"_id": 0},
    ).to_list(5000)
    events = await db.task_sync_events.find(
        tenant_filter(tid_tenant, {"daily_report_id": dr_id}), {"_id": 0},
    ).sort("triggered_at", 1).to_list(20000)
    evented = {ev.get("task_id") for ev in events if ev.get("task_id")}
    from services.schedule_feedback import current_progress_from_reports
    hours_by_task: dict = {}
    for r in rows:
        t = r.get("schedule_activity_id")
        if t:
            hours_by_task[t] = hours_by_task.get(t, 0.0) + float(r.get("hours_worked") or 0)
    task_ids = set(hours_by_task) | evented
    reverted, removed = [], []
    now_iso = utc_now().isoformat()
    for task_id in task_ids:
        task = await db.tasks.find_one(tenant_filter(tid_tenant, {"id": task_id}), {"_id": 0})
        if not task:
            continue
        if task.get("created_from_daily_report_id") == dr_id:
            await db.tasks.update_one(
                tenant_filter(tid_tenant, {"id": task_id}),
                {"$set": {"status": "deleted", "updated_at": now_iso}},
            )
            await write_audit(
                tenant_id=tid_tenant, table_name="tasks", op="DELETE_FROM_DR_DELETE",
                record_id=task_id, before=task, after={"status": "deleted"},
                actor_id=ctx["user"]["id"], request_id=ctx["request_id"],
            )
            removed.append(task_id)
            continue
        task_set: dict = {"updated_at": now_iso}
        dr_hours = hours_by_task.get(task_id, 0.0)
        if dr_hours:
            task_set["actual_hours_to_date"] = max(
                0.0, float(task.get("actual_hours_to_date") or 0) - dr_hours)
        # Current progress = the latest-dated report row left once this
        # report is gone (or the pre-report value when none is left), but
        # only when this report is what set it.
        if (task.get("last_synced_from_dr") or {}).get("daily_report_id") == dr_id:
            task_set["progress_lock_at"] = now_iso
            task_set.update(await current_progress_from_reports(
                db, tid_tenant, task_id, exclude_dr_id=dr_id))
        await db.tasks.update_one(
            tenant_filter(tid_tenant, {"id": task_id}),
            {"$set": task_set, "$pull": {"crew_assignment_history": {"daily_report_id": dr_id}}},
        )
        after = await db.tasks.find_one(tenant_filter(tid_tenant, {"id": task_id}), {"_id": 0})
        await write_audit(
            tenant_id=tid_tenant, table_name="tasks", op="REVERSED_BY_DR_DELETE",
            record_id=task_id, before=task, after=after,
            actor_id=ctx["user"]["id"], request_id=ctx["request_id"],
        )
        reverted.append(task_id)
    return {"reverted": reverted, "removed": removed}


# Records that live in their own collection but can be filed on a daily
# report. When the report is deleted they stay, with the link cleared.
REPORT_LINKED_COLLECTIONS = ("delays", "qc_issues", "safety_events", "rfis",
                             "deliveries", "coordination_events", "voice_annotations")
# Fields that point at a daily report on those records.
REPORT_LINK_FIELDS = ("daily_report_id", "parent_daily_report_id", "linked_daily_report_id")
# Voice notes (and any record using the generic link pair) name the report
# as linked_entity_type "daily_report" + linked_entity_id (12/31/2026: these
# were never cleared, so a deleted report's voice notes kept pointing at it).
# The type is matched without regard to case or spaces, the same way
# voice_router.report_link_of reads it.
_DAILY_REPORT_ENTITY_TYPE = {"$regex": r"^\s*daily_report\s*$", "$options": "i"}


async def unlink_records_from_deleted_report(db, tenant_id: str, daily_report_id: str,
                                             project_id: Optional[str] = None) -> dict:
    """Clear every link to `daily_report_id` on the independent records
    above. Returns {collection: number of records changed} (each record is
    counted once, however many of its fields pointed at the report).

    `project_id` (the deleted report's project) is written onto unlinked
    voice notes that have no project of their own, so older notes, which
    found their project only through the report link, still list under
    the right project."""
    changed: dict = {}
    for coll in REPORT_LINKED_COLLECTIONS:
        clauses = [{field: daily_report_id} for field in REPORT_LINK_FIELDS]
        entity_clause = {"linked_entity_type": _DAILY_REPORT_ENTITY_TYPE,
                         "linked_entity_id": daily_report_id}
        clauses.append(entity_clause)
        hit_ids = {d.get("id") or str(d.get("_id")) for d in await db[coll].find(
            tenant_filter(tenant_id, {"$or": clauses}), {"id": 1}).to_list(None)}
        for field in REPORT_LINK_FIELDS:
            await db[coll].update_many(
                tenant_filter(tenant_id, {field: daily_report_id}),
                {"$set": {field: None}},
            )
        if project_id:
            await db[coll].update_many(
                tenant_filter(tenant_id, {**entity_clause,
                                          "$or": [{"project_id": None}, {"project_id": ""}]}),
                {"$set": {"project_id": project_id}},
            )
        await db[coll].update_many(
            tenant_filter(tenant_id, entity_clause),
            {"$set": {"linked_entity_type": None, "linked_entity_id": None}},
        )
        changed[coll] = len(hit_ids)
    # Late-entry activity rows filed on another report keep their row;
    # only the pointer to the deleted report is cleared. (These rows do
    # not carry tenant_id; the report id is unique.)
    res = await db.daily_report_activities.update_many(
        {"parent_daily_report_id": daily_report_id},
        {"$set": {"parent_daily_report_id": None}},
    )
    changed["daily_report_activities"] = getattr(res, "modified_count", 0) or 0
    return changed


@router.delete("/daily-reports/{daily_report_id}", dependencies=[Depends(require_daily_report_writer)])
async def delete_daily_report(daily_report_id: str, reason: Optional[str] = None,
                              ctx: dict = Depends(require_tenant)):
    """Hard-delete a daily report and cascade. Submitted/approved reports
    need a written `reason` (audited). Every effect the report had on
    schedule tasks is reversed first (see _reverse_dr_schedule_effects).

    Cascade:
      - hard delete daily_report_activities + daily_presence for this DR
      - hard delete this DR's photos (the uploads stay in the photo tray)
      - null out daily_report_id on linked field-event records (delays,
        qc_issues, safety_events, rfis, deliveries, coordination_events,
        voice_annotations; also late entries filed against it) so those
        independent records survive but stop pointing at a ghost.
    """
    db = get_db()
    before = await db.daily_reports.find_one(
        tenant_filter(ctx["tenant_id"], {"id": daily_report_id}), {"_id": 0},
    )
    if not before:
        raise HTTPException(404, "Daily report not found")
    # Ownership first: a submitted/approved report is deleted only by an
    # admin or project manager (with a reason, below); a draft also by the
    # person who started it.
    try:
        ensure_can_delete_report(ctx, before)
    except NotReportAuthorError as exc:
        # The refusal names the report's own status (regression 12/31/2026
        # round 5: an approved report was called "submitted").
        if before.get("status") == "approved" and exc.detail == LOCKED_DELETE_FORBIDDEN:
            raise NotReportAuthorError(
                "Only an admin or project manager can delete an approved report.")
        raise
    reason = (reason or "").strip()
    if before.get("status") != "draft" and len(reason) < EDIT_REASON_MIN_LEN:
        raise HTTPException(
            422, f"Enter a reason (at least {EDIT_REASON_MIN_LEN} characters) to delete a "
                 f"{before.get('status')} daily report.",
        )
    reversal = await _reverse_dr_schedule_effects(db, ctx, before)

    # Bucket C3b Phase 5 — record what we're about to cascade-delete so
    # the audit chain captures the presence rows' final state. Without
    # this, the rows are gone with no trail of who they belonged to.
    presence_to_delete = await db.daily_presence.find(
        tenant_filter(ctx["tenant_id"], {"daily_report_id": daily_report_id}),
        {"_id": 0},
    ).to_list(2000)

    await db.daily_report_activities.delete_many({"daily_report_id": daily_report_id})
    await db.daily_presence.delete_many(
        tenant_filter(ctx["tenant_id"], {"daily_report_id": daily_report_id}),
    )
    for p in presence_to_delete:
        await write_audit(
            tenant_id=ctx["tenant_id"], table_name="daily_presence",
            op="CASCADE_DELETE_FROM_DR",
            record_id=p["id"], before=p, after=None,
            actor_id=ctx["user"]["id"], request_id=ctx["request_id"],
        )
    # Attendance entries (who was on site) are part of the report like its
    # crews (12/30/2026: they used to stay behind, pointing at nothing).
    attendance_to_delete = await db.daily_report_attendance.find(
        tenant_filter(ctx["tenant_id"], {"daily_report_id": daily_report_id}),
        {"_id": 0},
    ).to_list(None)
    if attendance_to_delete:
        await db.daily_report_attendance.delete_many(
            tenant_filter(ctx["tenant_id"], {"daily_report_id": daily_report_id}),
        )
        for a in attendance_to_delete:
            await write_audit(
                tenant_id=ctx["tenant_id"], table_name="daily_report_attendance",
                op="CASCADE_DELETE_FROM_DR",
                record_id=a.get("id"), before=a, after=None,
                actor_id=ctx["user"]["id"], request_id=ctx["request_id"],
            )

    # Photos on this report go with it (12/24/2026): a photo row is the
    # picture's place on this report, so with no report it is useless.
    # The upload itself stays in the photo tray, back to "untagged" when
    # no other report still uses it (same rule as removing one photo).
    photos_to_delete = await db.photos.find(
        tenant_filter(ctx["tenant_id"], {"daily_report_id": daily_report_id}),
        {"_id": 0},
    ).to_list(None)
    if photos_to_delete:
        await db.photos.delete_many(
            tenant_filter(ctx["tenant_id"], {"daily_report_id": daily_report_id}),
        )
        for ph in photos_to_delete:
            await write_audit(
                tenant_id=ctx["tenant_id"], table_name="photos",
                op="CASCADE_DELETE_FROM_DR",
                record_id=ph.get("id"), before=ph, after=None,
                actor_id=ctx["user"]["id"], request_id=ctx["request_id"],
            )
        for tray_id in {ph.get("tray_photo_id") for ph in photos_to_delete if ph.get("tray_photo_id")}:
            if not await db.photos.count_documents(
                    tenant_filter(ctx["tenant_id"], {"tray_photo_id": tray_id})):
                await db.photo_tray.update_one(
                    tenant_filter(ctx["tenant_id"], {"id": tray_id, "status": {"$ne": "archived"}}),
                    {"$set": {"status": "untagged"}},
                )

    # Null out the report link on independent linked records — they live
    # in their own collections and shouldn't disappear with the DR.
    # 12/30/2026: every collection that can carry a link to a report is
    # listed (deliveries and coordination events were missed, so they
    # kept pointing at a report that no longer exists), and late entries
    # filed against this report (parent_daily_report_id) are unlinked too.
    unlinked_counts = await unlink_records_from_deleted_report(
        db, ctx["tenant_id"], daily_report_id, project_id=before.get("project_id"))
    # The answer names only the collections where records were really
    # unlinked, with how many (12/31/2026: it used to list every
    # collection, voice notes included, whether or not anything changed).
    cascade_collections = [c for c, n in unlinked_counts.items() if n]

    affected_task_ids = reversal["reverted"]

    await db.daily_reports.delete_one(
        tenant_filter(ctx["tenant_id"], {"id": daily_report_id}),
    )

    # Recompute status for the affected tasks (now they're un-blocked
    # from any delays whose daily_report_id we just nulled out).
    if affected_task_ids:
        from services.task_status import compute_and_persist_status
        from services.schedule_feedback import recompute_task_actuals, settle_unstarted_status
        for tid in affected_task_ids:
            await recompute_task_actuals(db, ctx["tenant_id"], tid)
            # 0% with no report showing work -> not started; work shown
            # but under 100% -> in progress (the schedule follows the reports).
            await settle_unstarted_status(db, ctx["tenant_id"], tid)
            await compute_and_persist_status(
                db, ctx["tenant_id"], tid,
                actor_id=ctx["user"]["id"], request_id=ctx["request_id"],
            )
    if affected_task_ids or reversal["removed"]:
        from services.cpm import auto_recompute_after_event
        await auto_recompute_after_event(
            ctx["tenant_id"], before.get("project_id"),
            actor_id=ctx["user"]["id"], request_id=ctx["request_id"],
        )
    await write_audit(
        tenant_id=ctx["tenant_id"], table_name="daily_reports",
        op="DELETE" if before.get("status") == "draft" else "DELETE_LOCKED_WITH_REASON",
        record_id=daily_report_id, before=before,
        after={"reason": reason} if reason else None,
        actor_id=ctx["user"]["id"], request_id=ctx["request_id"],
    )
    return {"ok": True,
            "cascade_unlinked": cascade_collections,
            "cascade_unlinked_counts": unlinked_counts,
            "cascade_deleted": {"daily_presence": len(presence_to_delete),
                                "daily_report_attendance": len(attendance_to_delete),
                                "photos": len(photos_to_delete)},
            "schedule_reverted": {"tasks_reverted": len(affected_task_ids),
                                  "unplanned_tasks_removed": len(reversal["removed"])}}


@router.get("/daily-reports/{daily_report_id}", response_model=DailyReport)
async def get_daily_report(daily_report_id: str, ctx: dict = Depends(require_tenant)):
    db = get_db()
    doc = await db.daily_reports.find_one(tenant_filter(ctx["tenant_id"], {"id": daily_report_id}), {"_id": 0})
    if not doc:
        raise HTTPException(404, "Daily report not found")
    # The starter's name, for the "Started by ..." note another field user
    # sees on this draft. Best-effort: a missing user leaves it empty.
    author_id = doc.get("prepared_by") or doc.get("created_by")
    try:
        labels = await _user_label_map(db, ctx["tenant_id"], [author_id, doc.get("submitted_by")])
        if author_id and labels.get(author_id):
            doc["prepared_by_name"] = labels[author_id]
        if doc.get("submitted_by") and labels.get(doc["submitted_by"]):
            doc["submitted_by_name"] = labels[doc["submitted_by"]]
    except Exception:
        pass
    return DailyReport(**doc)


async def _enrich_grid_rows(db, tenant_id: str, rows: list) -> list:
    """Features F2/F3/F4 (2026-05-18) -- stamp the DR Activity Grid view
    fields onto each grid row from its linked task. One $in query, not
    per-row lookups.

      work_category      -- F1 tag; the grid sections rows off it.
      open_blocker_count -- F3 blocker badge (the persisted count the
                            Tasks page already shows -- task_status.py).
      auto_status        -- F4 automatic status.
      task_updated_at    -- optimistic-lock token (pre-existing); since
                            2026-10-25 the task's progress_lock_at
                            (human-edit stamp), else updated_at.

    METADATA / VIEW ONLY -- none of these are persisted back to the
    daily_report_activities collection or read by the CPM engine.
    Mutates `rows` in place and returns it."""
    from services.dr_activity_grid import enrich_grid_row
    from services.feature_flags import slider_gating_enabled
    task_ids = [r["schedule_activity_id"] for r in rows if r.get("schedule_activity_id")]
    by_id: dict = {}
    gate_by_task_id: dict = {}
    if task_ids:
        # CPM B1 (2026-06-12) -- when FF_SLIDER_GATING is on, also pull the
        # fields the slider gate needs (predecessors + pct + status); the
        # original lean projection otherwise. Additive: the existing view
        # fields are unchanged either way.
        gating = slider_gating_enabled()
        projection = {"_id": 0, "id": 1, "updated_at": 1, "progress_lock_at": 1, "work_category": 1,
                      "open_blocker_count": 1, "open_blocker_summary": 1,
                      "display_name": 1, "section_path": 1}
        if gating:
            projection.update({"predecessors": 1, "pct_complete": 1,
                               "status": 1, "activity_code": 1, "project_id": 1})
        tasks = await db.tasks.find(
            tenant_filter(tenant_id, {"id": {"$in": task_ids}}),
            projection,
        ).to_list(len(task_ids))
        by_id = {t["id"]: t for t in tasks}
        if gating and tasks:
            gate_by_task_id = await _compute_grid_slider_gates(db, tenant_id, tasks)
    for r in rows:
        enrich_grid_row(r, by_id.get(r.get("schedule_activity_id")))
        # CPM B1 -- stamp the read-time slider gate (None when the flag is
        # off, so the frontend slider keeps its pre-B1 free [0,100] behaviour).
        if gate_by_task_id:
            g = gate_by_task_id.get(r.get("schedule_activity_id"))
            if g is not None:
                r["slider_gate"] = g
    return rows


def _limits_fields(lim: dict) -> dict:
    """Progress-lock range (services/progress_ratchet) as grid row fields."""
    return {"progress_floor": lim.get("floor"), "progress_floor_from": lim.get("floor_from"),
            "progress_ceiling": lim.get("ceiling"), "progress_ceiling_from": lim.get("ceiling_from"),
            "progress_later_draft": lim.get("later_draft"),
            "progress_later_draft_from": lim.get("later_draft_from")}


async def _stamp_progress_limits(db, tenant_id: str, dr: dict, rows: list) -> list:
    """Progress lock (2026-11-16): stamp each row with the end-of-day range
    the OTHER submitted / approved reports allow, so the screens can stop the
    slider there and say why. Read-time only, never persisted. Best effort:
    a failure leaves the rows without limits (the save still checks)."""
    try:
        from services.progress_ratchet import progress_limits_for_tasks
        lims = await progress_limits_for_tasks(
            db, tenant_id, [r.get("schedule_activity_id") for r in rows],
            dr.get("report_date"), exclude_dr_id=dr.get("id"))
        for r in rows:
            lim = lims.get(r.get("schedule_activity_id"))
            if lim:
                r.update(_limits_fields(lim))
    except Exception:
        logger.warning("progress limits for report %s failed", dr.get("id"), exc_info=True)
    return rows


async def _compute_grid_slider_gates(db, tenant_id: str, tasks: list) -> dict:
    """CPM B1 (2026-06-12) -- {task_id -> slider gate} for the grid's linked
    tasks. One extra $in query for the predecessor states, then the pure
    compute_slider_gate. Called only when FF_SLIDER_GATING is on."""
    from services.slider_gating import compute_slider_gate
    from models import pred_code as _pc
    pred_codes: set = set()
    project_id = None
    for t in tasks:
        project_id = project_id or t.get("project_id")
        for p in (t.get("predecessors") or []):
            c = _pc(p)
            if c:
                pred_codes.add(c)
    pred_states: dict = {}
    if pred_codes and project_id:
        pred_rows = await db.tasks.find(
            tenant_filter(tenant_id, {
                "project_id": project_id,
                "activity_code": {"$in": list(pred_codes)},
                "status": {"$ne": "deleted"},
                "created_in_field": {"$ne": True},
            }),
            {"_id": 0, "activity_code": 1, "pct_complete": 1, "status": 1},
        ).to_list(len(pred_codes))
        pred_states = {
            r["activity_code"]: r for r in pred_rows if r.get("activity_code")
        }
    return {t["id"]: compute_slider_gate(t, pred_states) for t in tasks if t.get("id")}


@router.get("/daily-reports/{daily_report_id}/grid", response_model=list[DailyReportActivity])
async def get_grid(daily_report_id: str, ctx: dict = Depends(require_tenant)):
    db = get_db()
    # ensure tenant ownership
    dr = await db.daily_reports.find_one(tenant_filter(ctx["tenant_id"], {"id": daily_report_id}),
                                         {"_id": 0, "id": 1, "report_date": 1})
    if not dr:
        raise HTTPException(404, "Daily report not found")
    rows = await db.daily_report_activities.find(
        {"daily_report_id": daily_report_id}, {"_id": 0},
    ).sort("position", 1).to_list(200)
    await _enrich_grid_rows(db, ctx["tenant_id"], rows)
    await _stamp_progress_limits(db, ctx["tenant_id"], dr, rows)
    return [DailyReportActivity(**r) for r in rows]


@router.get("/daily-reports/{daily_report_id}/available-tasks")
async def list_available_tasks(daily_report_id: str, ctx: dict = Depends(require_tenant)):
    """Return tasks PLANNED for the report's date that are NOT already in
    the grid. This is the user-requested 'date-filtered task dropdown'.

    Not the website's picker: the "Add activity" dialog calls
    GET /daily-reports/{id}/activity-picker (schedule_review_router); this
    endpoint is kept for older clients only."""
    db = get_db()
    dr = await db.daily_reports.find_one(tenant_filter(ctx["tenant_id"], {"id": daily_report_id}), {"_id": 0})
    if not dr:
        raise HTTPException(404, "Daily report not found")
    report_date = dr["report_date"]
    project_id = dr["project_id"]
    # tasks scheduled on this date — effective (slip-aware) window, same rule
    # as _prepopulate_grid so the dropdown and the grid agree — plus overdue
    # unfinished tasks (planned finish before this date, still not done) so
    # late work can still be reported on.
    from services.schedule_filters import window_or_overdue, is_overdue
    rd_iso = report_date.isoformat() if hasattr(report_date, "isoformat") else str(report_date)[:10]
    candidates = await db.tasks.find(
        tenant_filter(ctx["tenant_id"], {
            "project_id": project_id,
            "status": {"$nin": ["deleted", "complete"]},
            "$expr": window_or_overdue(rd_iso, rd_iso),
        }),
        {"_id": 0},
    ).limit(200).to_list(200)
    # exclude ones already in grid
    existing = await db.daily_report_activities.find(
        {"daily_report_id": daily_report_id}, {"_id": 0, "schedule_activity_id": 1},
    ).to_list(500)
    existing_ids = {r["schedule_activity_id"] for r in existing}
    out = [
        {
            "id": t["id"],
            "activity_code": t["activity_code"],
            "description": t["description"],
            "trade_code": t.get("trade_code"),
            "location_id": t.get("location_id"),
            "planned_start": t.get("planned_start"),
            "planned_finish": t.get("planned_finish"),
            "pct_complete": t.get("pct_complete"),
            "overdue": is_overdue(t, rd_iso),
        }
        for t in candidates if t["id"] not in existing_ids
    ]
    out.sort(key=lambda r: not r["overdue"])
    return out


class AddActivityRow(StrictModel):
    schedule_activity_id: str
    # Bucket D Addition 5 (2026-05-12) -- "add to locked DR" flow.
    # Required (min EDIT_REASON_MIN_LEN chars) if the parent DR is
    # locked AND the caller isn't admin/PM.
    add_reason: Optional[str] = Field(default=None, max_length=500)


@router.post("/daily-reports/{daily_report_id}/grid", response_model=DailyReportActivity, dependencies=[Depends(require_daily_report_writer)])
async def add_grid_row(daily_report_id: str, payload: AddActivityRow, ctx: dict = Depends(require_tenant)):
    db = get_db()
    dr = await db.daily_reports.find_one(tenant_filter(ctx["tenant_id"], {"id": daily_report_id}), {"_id": 0})
    if not dr:
        raise HTTPException(404, "Daily report not found")
    ensure_can_change_draft(ctx, dr)
    # Addition 5 (2026-05-12) -- "add to locked DR" flow. Tiered
    # permission + add_reason if the DR is submitted/approved.
    from services.edit_permissions import enforce_locked_dr_add_policy
    _dr, is_locked_add = await enforce_locked_dr_add_policy(
        ctx=ctx, daily_report_id=daily_report_id,
        add_reason=payload.add_reason, event_type="activity",
    )
    if await db.daily_report_activities.find_one({"daily_report_id": daily_report_id, "schedule_activity_id": payload.schedule_activity_id}, {"_id": 0}):
        raise HTTPException(409, "Activity already in grid")
    from services.schedule_feedback import open_delays_for_task
    _open = await open_delays_for_task(db, ctx["tenant_id"], payload.schedule_activity_id,
                                       on_or_before=dr.get("report_date"))
    if _open:
        raise HTTPException(409, {"code": "open_delay", "delays": _open,
                                  "message": "This activity has an open delay. Resolve it before adding the activity."})
    t = await db.tasks.find_one(tenant_filter(ctx["tenant_id"], {"id": payload.schedule_activity_id}), {"_id": 0})
    if not t:
        raise HTTPException(404, "Task not found")
    # The activity comes from the request body: the caller must also be
    # allowed to change the activity's own project (403 on a save).
    await check_project_access(ctx, t.get("project_id"), write=True)
    pos_max = await db.daily_report_activities.find({"daily_report_id": daily_report_id}, {"position": 1}).sort("position", -1).limit(1).to_list(1)
    next_pos = (pos_max[0]["position"] + 1) if pos_max else 0
    loc_name = None
    if t.get("location_id"):
        loc = await db.locations.find_one(tenant_filter(ctx["tenant_id"], {"id": t["location_id"]}), {"_id": 0, "name": 1})
        if loc:
            loc_name = loc["name"]
    target_size = 0
    if t.get("crew_id"):
        crew = await db.crews.find_one(tenant_filter(ctx["tenant_id"], {"id": t["crew_id"]}), {"_id": 0, "target_size": 1})
        if crew:
            target_size = int(crew.get("target_size") or 0)
    # A back-dated report starts from the earlier report's end-of-day,
    # never from today's progress (see start_of_day_pct).
    from services.schedule_feedback import start_of_day_pct, task_report_history
    from services.progress_ratchet import clamp_to_limits, limits_from_history
    _hist = await task_report_history(db, ctx["tenant_id"], t["id"])
    sod_pct = await start_of_day_pct(db, ctx["tenant_id"], t, dr.get("report_date"), history=_hist)
    # Progress lock: the new row starts inside the range the submitted
    # reports allow (never below an earlier one, never above a later one).
    _lim = limits_from_history(_hist, dr.get("report_date"), exclude_dr_id=daily_report_id)
    sod_pct = clamp_to_limits(sod_pct, _lim)
    row = {
        "id": gen_id(),
        "daily_report_id": daily_report_id,
        "schedule_activity_id": t["id"],
        "position": next_pos,
        "pct_complete_start_of_day": sod_pct,
        "pct_complete_end_of_day": sod_pct,
        "crew_count": target_size,
        "crew_id": t.get("crew_id"),
        "hours_worked": 0,
        "delay_minutes": 0,
        "delay_reason": None,
        "weather_impact_minutes": 0,
        "notes": None,
        "status_at_end_of_day": t.get("status", "not_started"),
        "activity_code": t["activity_code"],
        "activity_description": t["description"],
        "location_name": loc_name,
        "trade_code": t.get("trade_code"),
    }
    await db.daily_report_activities.insert_one(row.copy())
    if is_locked_add:
        from services.edit_permissions import stamp_add_metadata
        await stamp_add_metadata(
            db=db, collection="daily_report_activities", record_id=row["id"],
            tenant_id=ctx["tenant_id"], actor_id=ctx["user"]["id"],
            add_reason=payload.add_reason or "", after=row,
            request_id=ctx["request_id"],
        )
    return DailyReportActivity(**row, **_limits_fields(_lim))


@router.delete("/daily-report-activities/{row_id}", dependencies=[Depends(require_daily_report_writer)])
async def remove_grid_row(row_id: str, ctx: dict = Depends(require_tenant),
                          reason: Optional[str] = None,
                          edit_reason: Optional[str] = None):
    """Remove one activity row from a report's grid.

    On a submitted or approved report this follows the same rules as
    editing a row (enforce_locked_dr_edit_policy): a written reason is
    required (query `reason`, or `edit_reason`), and on someone else's
    report only an admin or project manager may do it. The removal is then
    recorded in the audit trail with that reason."""
    db = get_db()
    row = await db.daily_report_activities.find_one({"id": row_id}, {"_id": 0})
    if not row:
        raise HTTPException(404, "Row not found")
    dr = await db.daily_reports.find_one(
        tenant_filter(ctx["tenant_id"], {"id": row["daily_report_id"]}),
        {"_id": 0, "id": 1, "project_id": 1, "status": 1,
         "prepared_by": 1, "created_by": 1},
    )
    if not dr:
        raise HTTPException(404, "Row not found")
    ensure_can_change_draft(ctx, dr)
    from services.edit_permissions import enforce_locked_dr_edit_policy
    _parent_dr, is_locked_delete, effective_reason = await enforce_locked_dr_edit_policy(
        ctx=ctx, daily_report_id=row["daily_report_id"],
        edit_reason=edit_reason or reason, event_type="activity", event_id=row_id,
        action="delete",
    )
    await db.daily_report_activities.delete_one({"id": row_id})
    if is_locked_delete:
        await write_audit(
            tenant_id=ctx["tenant_id"], table_name="daily_report_activities",
            op="ACTIVITY_GRID_DELETED_POST_SUBMIT", record_id=row_id,
            before=row, after={"reason": effective_reason, "edit_reason": effective_reason},
            actor_id=ctx["user"]["id"], request_id=ctx["request_id"],
        )
    # Take back what this row put on the schedule task: its hours and
    # actual dates always; the task's current progress only when this row's
    # report is the one that set it (last_synced_from_dr points at it). It
    # then goes back to the latest-dated report row that remains (or the
    # pre-report value when none is left). Progress set outside reports
    # (Microsoft Project sync, a Tasks page edit) or by another report is
    # kept.
    from services.schedule_feedback import (
        current_progress_from_reports, recompute_task_actuals, task_hours_from_reports,
    )
    task_id = row.get("schedule_activity_id")
    task = await db.tasks.find_one(tenant_filter(ctx["tenant_id"], {"id": task_id}), {"_id": 0}) if task_id else None
    if task:
        synced_here = (task.get("last_synced_from_dr") or {}).get("daily_report_id") == dr["id"]
        now_iso = utc_now().isoformat()
        task_set: dict = {}
        if synced_here:
            task_set.update({"updated_at": now_iso, "progress_lock_at": now_iso})
            task_set.update(await current_progress_from_reports(db, ctx["tenant_id"], task_id))
        hours = await task_hours_from_reports(db, ctx["tenant_id"], task_id)
        if hours != float(task.get("actual_hours_to_date") or 0):
            task_set["actual_hours_to_date"] = hours
            task_set.setdefault("updated_at", now_iso)
        if task_set:
            await db.tasks.update_one(tenant_filter(ctx["tenant_id"], {"id": task_id}), {"$set": task_set})
            after = await db.tasks.find_one(tenant_filter(ctx["tenant_id"], {"id": task_id}), {"_id": 0})
            await write_audit(
                tenant_id=ctx["tenant_id"], table_name="tasks", op="REVERSED_BY_DR_ROW_DELETE",
                record_id=task_id, before=task, after=after,
                actor_id=ctx["user"]["id"], request_id=ctx["request_id"],
            )
        act = await recompute_task_actuals(db, ctx["tenant_id"], task_id)
        actuals_moved = bool(act) and (act.get("actual_start"), act.get("actual_finish")) != (
            task.get("actual_start"), task.get("actual_finish"))
        if synced_here or actuals_moved:
            from services.schedule_feedback import settle_unstarted_status
            await settle_unstarted_status(db, ctx["tenant_id"], task_id)
            from services.task_status import compute_and_persist_status
            await compute_and_persist_status(
                db, ctx["tenant_id"], task_id,
                actor_id=ctx["user"]["id"], request_id=ctx["request_id"],
            )
            from services.cpm import auto_recompute_after_event
            await auto_recompute_after_event(
                ctx["tenant_id"], dr.get("project_id") or task.get("project_id"),
                actor_id=ctx["user"]["id"], request_id=ctx["request_id"],
            )
    return {"ok": True}


@router.patch("/daily-report-activities/{row_id}", response_model=DailyReportActivity, dependencies=[Depends(require_daily_report_writer)])
async def update_grid_row(row_id: str, payload: DailyReportActivityUpdate, ctx: dict = Depends(require_tenant)):
    """Bucket C1 Phase 1 — write-back foundation.

    Beyond updating the grid row, this PATCH now also syncs the linked
    task: pct_complete, status, hours, current crew. The write is marked
    sync_state='provisional' until the parent daily report is submitted
    (then submit_daily_report flips every row's task entry to 'confirmed').

    Stale-write detection: the frontend may send `task_last_modified_at`
    captured at grid load. If the task has been modified externally
    since then, return 409 with the latest task data so the frontend
    can show "Schedule updated — refresh row" rather than silently
    overwriting more authoritative edits.
    """
    db = get_db()
    raw = payload.model_dump(mode="json")
    # Optimistic-lock token is a control field — pop before writing the row.
    client_task_lmt = raw.pop("task_last_modified_at", None)
    # Addition 5 (2026-05-12) -- edit_reason is metadata, not a row field.
    edit_reason = raw.pop("edit_reason", None)
    # CPM B1 (2026-06-12) -- slider-gate override reason is a control field,
    # not a row field (popped like edit_reason). Only consumed when
    # FF_SLIDER_GATING blocks an EOD% increase past the predecessor gate.
    slider_override_reason = raw.pop("slider_gate_override_reason", None)
    updates = {k: v for k, v in raw.items() if v is not None}

    before = await db.daily_report_activities.find_one({"id": row_id}, {"_id": 0})
    if not before:
        raise HTTPException(404, "Row not found")
    # tenant guard via parent daily report
    dr = await db.daily_reports.find_one(
        tenant_filter(ctx["tenant_id"], {"id": before["daily_report_id"]}),
        {"_id": 0, "id": 1, "status": 1, "report_date": 1, "project_id": 1,
         "submitted_by": 1, "submitted_at": 1, "prepared_by": 1, "created_by": 1},
    )
    if not dr:
        raise HTTPException(404, "Row not found")
    ensure_can_change_draft(ctx, dr)
    # Bucket D Addition 5 (2026-05-12) -- locked-DR edit policy. The
    # prior hard 403 on submitted/approved is replaced with the same
    # tiered permission flow used for event edits: 24h self-edit on
    # own DR, then edit_request workflow. Activity-grid edits fire
    # ACTIVITY_GRID_EDITED_POST_SUBMIT (distinct from EVENT_EDITED_
    # POST_SUBMIT) so counsel can filter grid edits separately.
    from services.edit_permissions import (
        enforce_locked_dr_edit_policy, stamp_edit_metadata,
    )
    # Bug #49 (2026-05-13): activity grid is intentionally NOT in
    # STATUS_TRANSITION_CONFIGS -- per-DR activity rows don't have
    # a resolve/close flow. effective_edit_reason == edit_reason here.
    _parent_dr, is_locked_edit, effective_edit_reason = await enforce_locked_dr_edit_policy(
        ctx=ctx, daily_report_id=before["daily_report_id"],
        edit_reason=edit_reason, event_type="activity", event_id=row_id,
    )

    # Bucket C3a Phase 2 — constraint validation. Cross-field rules
    # StrictModel can't express alone. We let the user effectively
    # CHANGE the constraint type by reading from `updates` first and
    # falling back to the row's existing value when the patch only
    # supplies one of the related fields.
    if "constraint_type" in updates:
        ct = updates["constraint_type"]
        if ct in (None, "not_constrained"):
            # Clearing the constraint also clears its dependents so the
            # row doesn't carry stale ref/desc data.
            updates["constraint_reference_entity_type"] = None
            updates["constraint_reference_entity_id"] = None
            updates["constraint_other_description"] = None
        elif ct == "other":
            desc = updates.get("constraint_other_description") or before.get("constraint_other_description")
            if not (desc and str(desc).strip()):
                raise HTTPException(422, "constraint_other_description required when constraint_type is 'other'.")
            # Other has no ref entity.
            updates["constraint_reference_entity_type"] = None
            updates["constraint_reference_entity_id"] = None
        else:
            ref_id = updates.get("constraint_reference_entity_id") or before.get("constraint_reference_entity_id")
            if not ref_id:
                raise HTTPException(422, f"constraint_reference_entity_id required when constraint_type is '{ct}'.")
            ge = await db.gating_entities.find_one(
                tenant_filter(ctx["tenant_id"], {"id": ref_id}),
                {"_id": 0, "id": 1, "entity_type": 1},
            )
            if not ge:
                raise HTTPException(422, f"constraint_reference_entity_id {ref_id} not found in gating_entities.")
            # Snapshot entity_type so reads don't need a second lookup.
            updates["constraint_reference_entity_type"] = ge.get("entity_type")
            updates["constraint_other_description"] = None
        # User-set constraint always clears the auto_filled flag.
        updates["constraint_auto_filled"] = False

    # Look up the linked task NOW so stale-write detection runs before
    # we touch the grid row.
    task_before = await db.tasks.find_one(
        tenant_filter(ctx["tenant_id"], {"id": before["schedule_activity_id"]}),
        {"_id": 0},
    )
    # Day-1 round 2 (2026-10-25) -- compare against the task's HUMAN-edit
    # stamp (progress_lock_at), never updated_at. Schedule recomputes
    # (enterprise CPM, MS Project sync, status derivation) restamp
    # updated_at on every task, so after a super saved activity X the next
    # save on a DIFFERENT activity Y answered a false "Schedule changed"
    # 409 and the edit was lost. progress_lock_at only moves when a person
    # changes the task's progress/schedule data (this PATCH, the Tasks
    # page, a schedule re-import), and is always written together with the
    # same updated_at value -- so any token a client got from updated_at is
    # >= the progress_lock_at that existed when it got it, and an old
    # updated_at-based token never 409s unless a person edited since. A task
    # no person has edited (no progress_lock_at) has nothing to conflict
    # with, so the check is skipped.
    # A notes-only edit never touches the schedule task, so it can't conflict.
    notes_only = bool(updates) and set(updates) <= {"notes"}
    if client_task_lmt and task_before and task_before.get("progress_lock_at") and not notes_only:
        try:
            if _stamp_is_newer(task_before["progress_lock_at"], client_task_lmt):
                raise HTTPException(
                    status_code=409,
                    detail={
                        "error": "stale_write",
                        "message": "Schedule was updated externally — refresh the row.",
                        "task_id": task_before["id"],
                        "current_task": _task_for_409(task_before),
                    },
                )
        except HTTPException:
            raise
        except Exception:
            # If timestamp comparison fails for any weird reason, fall
            # through to normal write rather than blocking the user.
            pass

    # Progress lock (2026-11-16): once a report is submitted or approved the
    # activity can't go back below what it recorded on a later report, and a
    # back-dated report can't claim more than a later submitted one. Going
    # back means editing the report that recorded the higher value (itself
    # checked against its own neighbours). A "complete" end-of-day status
    # means 100%. Refused before anything is written (422,
    # code progress_out_of_range). See services/progress_ratchet.py.
    _implied_eod = updates.get("pct_complete_end_of_day")
    if _implied_eod is None and updates.get("status_at_end_of_day") == "complete":
        _implied_eod = 100.0
    # Regression 12/08/2026 (#9): a start-of-day percent above the row's
    # end-of-day (after this change) makes no sense and was being saved.
    if updates.get("pct_complete_start_of_day") is not None:
        _eod_after = _implied_eod if _implied_eod is not None else before.get("pct_complete_end_of_day")
        if _eod_after is not None and float(updates["pct_complete_start_of_day"]) > float(_eod_after):
            raise HTTPException(422, "Start-of-day percent can't be above end-of-day percent.")
    if _implied_eod is not None and before.get("schedule_activity_id"):
        from services.progress_ratchet import progress_limits, ensure_in_range
        ensure_in_range(float(_implied_eod), await progress_limits(
            db, ctx["tenant_id"], before["schedule_activity_id"], dr.get("report_date"),
            exclude_dr_id=dr["id"]))
    # A row saved without a percent stamp (pct_set_at) counts as entered by a
    # person when its end-of-day differs from its start-of-day, so editing
    # only the start-of-day can change whether the row locks progress:
    #   * a row that already counted keeps counting (stamped below), so
    #     setting start-of-day equal to end-of-day can't quietly unlock it;
    #   * a row that starts counting is range-checked like a percent save.
    sod_stamp_set_at: Optional[str] = None
    if ("pct_complete_start_of_day" in updates and _implied_eod is None
            and not before.get("pct_set_at") and before.get("schedule_activity_id")):
        from services.schedule_feedback import _row_sets_progress
        _eod_now = float(before.get("pct_complete_end_of_day") or 0)
        _was = _row_sets_progress(before)
        _will = _row_sets_progress({**before, **updates})
        if _was:
            sod_stamp_set_at = utc_now().isoformat()
        elif _will:
            from services.progress_ratchet import progress_limits, ensure_in_range
            ensure_in_range(_eod_now, await progress_limits(
                db, ctx["tenant_id"], before["schedule_activity_id"], dr.get("report_date"),
                exclude_dr_id=dr["id"]))

    # CPM B1 (2026-06-12) -- EOD-slider gate enforcement. FF_SLIDER_GATING.
    # A successor cannot earn progress its predecessors don't yet allow
    # (Sid's pinned table -- FS lock < 100%, SS lock until started, FF cap
    # ~95%, SF cap ~99%, most-restrictive predecessor wins). Only an
    # INCREASE past the gate is blocked; lowering progress or staying within
    # the cap is always fine. A PM/Admin may override with a logged reason.
    # Runs BEFORE any row/task write so a blocked edit is fully rejected.
    # No-op when the flag is off (pre-B1 behaviour, byte-identical).
    from services.feature_flags import slider_gating_enabled
    if (slider_gating_enabled()
            and "pct_complete_end_of_day" in updates
            and task_before is not None):
        new_eod = float(updates["pct_complete_end_of_day"])
        old_eod = float(before.get("pct_complete_end_of_day") or 0)
        if new_eod > old_eod:  # only constrain increases
            from services.slider_gating import evaluate_eod_gate
            from models import pred_code as _pred_code
            pred_codes = [c for c in (
                _pred_code(p) for p in (task_before.get("predecessors") or [])
            ) if c]
            pred_states: dict = {}
            if pred_codes:
                pred_rows = await db.tasks.find(
                    tenant_filter(ctx["tenant_id"], {
                        "project_id": task_before.get("project_id"),
                        "activity_code": {"$in": pred_codes},
                        "status": {"$ne": "deleted"},
                        "created_in_field": {"$ne": True},
                    }),
                    {"_id": 0, "activity_code": 1, "pct_complete": 1, "status": 1},
                ).to_list(len(pred_codes))
                pred_states = {
                    r["activity_code"]: r for r in pred_rows if r.get("activity_code")
                }
            decision = evaluate_eod_gate(
                task_before, pred_states,
                old_eod=old_eod, new_eod=new_eod,
                role=ctx["user"].get("role"),
                override_reason=slider_override_reason,
            )
            if decision["action"] == "override":
                # Authorised PM/Admin override -- allow the edit + audit it.
                gate = decision["gate"]
                await write_audit(
                    tenant_id=ctx["tenant_id"],
                    table_name="daily_report_activities",
                    op="SLIDER_GATE_OVERRIDE", record_id=row_id,
                    before={"max_pct": gate["max_pct"],
                            "relationship": gate["relationship"],
                            "binding_pred_code": gate["binding_pred_code"]},
                    after={"requested_eod": new_eod,
                           "reason": str(slider_override_reason).strip()},
                    actor_id=ctx["user"]["id"], request_id=ctx["request_id"],
                )
            elif decision["action"] == "block":
                gate = decision["gate"]
                # Out-of-order work: send a logic-change proposal to the
                # admin review screen so the overlap can be approved.
                try:
                    from services.schedule_feedback import detect_out_of_order
                    _gdr = await db.daily_reports.find_one(
                        tenant_filter(ctx["tenant_id"], {"id": before["daily_report_id"]}),
                        {"_id": 0, "report_date": 1}) or {}
                    await detect_out_of_order(db, ctx["tenant_id"], before["schedule_activity_id"],
                                              _gdr.get("report_date"))
                except Exception as exc:
                    logging.getLogger(__name__).warning("gate logic proposal failed: %s", exc)
                raise HTTPException(status_code=422, detail={
                    "error": "slider_gate_blocked",
                    "message": (gate["reason"] or (
                        "This activity's progress is gated by its predecessors."
                    )) + " A logic change was sent to the admin for approval.",
                    "relationship": gate["relationship"],
                    "binding_pred_code": gate["binding_pred_code"],
                    "max_pct": gate["max_pct"],
                    "requested": new_eod,
                })

    # 1. Update the grid row itself (existing behaviour) and stamp the
    #    sync_state metadata so the UI can show the provisional indicator.
    now_iso = utc_now().isoformat()
    row_updates = dict(updates)
    # Feature F4 (2026-05-18) -- the row's end-of-day status is AUTO-
    # computed from the linked task's open-blocker count + the row's
    # EOD%; it is no longer a manually-set field (auto overrides
    # manual). Recomputed on every PATCH so a progress edit immediately
    # flips the stored status. The /grid + /context reads recompute
    # auto_status live on top of this for real-time display.
    #
    # 12/09/2026: only a progress (or status) change recomputes it. A
    # notes-only or hours-only edit keeps the stored status, and on a
    # submitted or approved report the blocked flag comes from the row as it
    # was saved, not from the delays open today (an old report was being
    # stamped "blocked" because of a delay logged weeks later).
    from services.dr_activity_grid import compute_auto_status
    if "pct_complete_end_of_day" in updates or "status_at_end_of_day" in updates:
        _eod_for_status = updates.get(
            "pct_complete_end_of_day", before.get("pct_complete_end_of_day", 0),
        )
        if (dr.get("status") or "draft") in ("submitted", "approved"):
            _blockers_for_status = 1 if before.get("status_at_end_of_day") == "blocked" else 0
        else:
            _blockers_for_status = (task_before or {}).get("open_blocker_count", 0)
        row_updates["status_at_end_of_day"] = compute_auto_status(
            _blockers_for_status, _eod_for_status,
        )
    # Hours typed on the row by a person replace any crew-derived hours, so
    # removing a crew row later never wipes them (see sync_row_from_presence).
    if "hours_worked" in updates and float(updates["hours_worked"] or 0) != float(before.get("hours_worked") or 0):
        row_updates["hours_from_presence"] = False
    # A person entered this row's end-of-day percent: from now on the row
    # can decide the task's current progress. A row opened only for notes,
    # crew or hours keeps a pre-filled percent that may be stale, so it
    # never does (see services.schedule_feedback._row_sets_progress).
    if "pct_complete_end_of_day" in updates or sod_stamp_set_at:
        row_updates["pct_set_at"] = now_iso
    # A start-of-day typed by a person is kept as typed: the automatic
    # "was N%" refresh (schedule_feedback.refresh_start_of_day) skips it.
    if "pct_complete_start_of_day" in updates:
        row_updates["sod_set_at"] = now_iso
    row_updates["sync_state"] = "provisional"
    row_updates["last_sync_at"] = now_iso
    row_updates["task_external_modified_warning"] = False
    await db.daily_report_activities.update_one({"id": row_id}, {"$set": row_updates})
    after = await db.daily_report_activities.find_one({"id": row_id}, {"_id": 0})

    # 2. Audit the row update (Item 7 fix from earlier — kept).
    await write_audit(
        tenant_id=ctx["tenant_id"], table_name="daily_report_activities", op="UPDATE",
        record_id=row_id, before=before, after=after,
        actor_id=ctx["user"]["id"], request_id=ctx["request_id"],
    )

    # 3. Sync write-back to the linked task. Builds a single $set so the
    #    task gets one stamp, one audit entry, one task_sync_events row.
    task_id = before["schedule_activity_id"]
    # progress_lock_at (2026-10-25) -- a person changed this task through
    # the grid; stamped with the SAME value as updated_at (see stale check).
    task_set: dict = {"updated_at": now_iso, "progress_lock_at": now_iso,
                      "external_modified_after_sync": False}
    history_push: Optional[dict] = None

    # Back-dated reports (2026-11-16): only the LATEST-DATED report sets the
    # task's current progress, status, crew and last-synced marker. A row on
    # an older report is stored (and still counts for actual start/finish)
    # but must not lower or raise today's progress. Same date: this save wins.
    # Only a later row whose end-of-day a person entered counts; a later
    # pre-filled row opened just for notes, crew or hours does not.
    progress_kept_from: Optional[str] = None
    if task_before and not notes_only:
        from services.schedule_feedback import task_report_history, progress_rows
        _later = [h for h in progress_rows(await task_report_history(
                      db, ctx["tenant_id"], task_id, exclude_row_id=row_id))
                  if str(h["_report_date"]) > str(dr.get("report_date") or "")[:10]]
        if _later:
            progress_kept_from = _later[-1]["_report_date"].isoformat()
            # A back-dated save is history only: the task's progress does
            # not change, so its edit stamps stay as they are. Stamping
            # them would make the next save on the latest report (which
            # still holds the old stamp) answer a false "updated
            # externally" conflict.
            task_set.pop("updated_at", None)
            task_set.pop("progress_lock_at", None)

    if "pct_complete_end_of_day" in updates and not progress_kept_from:
        new_pct = float(updates["pct_complete_end_of_day"])
        task_set["prev_pct_complete"] = before.get("pct_complete_end_of_day", 0)
        task_set["pct_complete"] = new_pct
        # Existing simple status mapping — Phase 2 will replace this with
        # the computed_status state machine.
        task_set["status"] = "complete" if new_pct >= 100 else "in_progress"
    if "status_at_end_of_day" in updates and not progress_kept_from:
        # Map the row's per-day status to the task's lifecycle status.
        # 'not_started' / 'blocked' from the grid mean the task isn't
        # finished — keep it in_progress unless EOD% above bumped it.
        row_status = updates["status_at_end_of_day"]
        if row_status == "complete":
            task_set["status"] = "complete"
        elif row_status == "blocked":
            task_set["status"] = "in_progress"
    if "hours_worked" in updates and task_before:
        # Hours to date = the sum over ALL report rows for the task (this
        # row is already saved above), not a running delta that can drift.
        from services.schedule_feedback import task_hours_from_reports
        _hours = await task_hours_from_reports(db, ctx["tenant_id"], task_id)
        if _hours != float(task_before.get("actual_hours_to_date") or 0):
            task_set["actual_hours_to_date"] = _hours
    crew_picked_for_presence = None
    if "linked_crew_id" in updates:
        new_crew = updates["linked_crew_id"]
        if new_crew != (task_before or {}).get("current_crew_id"):
            if not progress_kept_from:
                task_set["current_crew_id"] = new_crew
            history_push = {
                "crew_id": new_crew,
                "daily_report_id": before["daily_report_id"],
                "assigned_date": dr.get("report_date"),
            }
            # Bucket C3b Phase 3 — auto-create a daily_presence row
            # tying this trade to the activity at first shift, no zone.
            # User can refine zone/shift on the detailed roster later.
            crew_picked_for_presence = new_crew
    # Stamp the last-synced marker so the UI can show provisional (only when
    # this report is the one that sets current progress).
    _sync_state = "provisional" if dr.get("status") == "draft" else "confirmed"
    if not progress_kept_from:
        task_set["last_synced_from_dr"] = {
            "daily_report_id": before["daily_report_id"],
            "daily_report_date": dr.get("report_date"),
            "synced_at": now_iso,
            "sync_state": _sync_state,
        }

    update_doc: dict = {"$set": task_set}
    # Set when a history-only save (a later report already holds the
    # progress) still moved the activity's actual start, so the screen can
    # say so instead of "records history only" (12/30/2026).
    actual_start_moved_to: Optional[str] = None
    if history_push is not None:
        update_doc["$push"] = {"crew_assignment_history": history_push}

    if task_before and not notes_only:
        await db.tasks.update_one(
            tenant_filter(ctx["tenant_id"], {"id": task_id}),
            update_doc,
        )
        task_after = await db.tasks.find_one(
            tenant_filter(ctx["tenant_id"], {"id": task_id}), {"_id": 0},
        )
        # 4. Audit the task update too — separate entry on the same hash chain.
        await write_audit(
            tenant_id=ctx["tenant_id"], table_name="tasks", op="SYNC",
            record_id=task_id, before=task_before, after=task_after,
            actor_id=ctx["user"]["id"], request_id=ctx["request_id"],
        )
        # 5. task_sync_events — diagnostic-grade record per write-back.
        fields_updated = {
            k: {"before": task_before.get(k), "after": task_set.get(k)}
            for k in task_set if k not in ("updated_at", "progress_lock_at")
        }
        await db.task_sync_events.insert_one({
            "id": gen_id(),
            "tenant_id": ctx["tenant_id"],
            "project_id": dr.get("project_id") or task_before.get("project_id"),
            "task_id": task_id,
            "daily_report_id": before["daily_report_id"],
            "daily_report_activity_id": row_id,
            "triggered_by_user_id": ctx["user"]["id"],
            "triggered_at": now_iso,
            "sync_state": _sync_state,
            "fields_updated": fields_updated,
            # Phase 2/4 will populate these — Phase 1 leaves them empty.
            "cpm_recomputed": False,
            "cpm_changes": [],
        })

        # Bucket C1 Phase 2 — recompute computed_status / blocker fields
        # for the linked task. Idempotent; only writes if any value moved.
        from services.task_status import compute_and_persist_status
        await compute_and_persist_status(
            db, ctx["tenant_id"], task_id,
            actor_id=ctx["user"]["id"], request_id=ctx["request_id"],
        )

        # CPM B2 (2026-06-12) -- progress-driven cascade trigger.
        # The EOD% write above just moved the linked task's pct_complete;
        # re-flow the schedule so a task now behind its planned percent slips
        # its finish and cascades downstream (compute_cpm -> projected dates
        # -> remaining float), the same engine a logged delay drives.
        # auto_recompute_after_event wraps each step in try/except, so a CPM
        # hiccup never blocks the grid edit.
        # Engine-aware (2026-07-02): the mode2 (MS Project) and enterprise
        # engines are progress-aware natively, so a project on either
        # recomputes regardless of FF_PROGRESS_CASCADE -- the B2 flag only
        # gates the impact-days linear cascade. Project read (cheap
        # projection) only happens when the EOD% actually changed; with all
        # three flags off nothing runs (pre-B2 behaviour).
        # One-way DR -> schedule: actual start/finish come from the reports.
        from services.schedule_feedback import recompute_task_actuals, detect_out_of_order
        _act_before = (task_before.get("actual_start"), task_before.get("actual_finish"))
        _act = await recompute_task_actuals(db, ctx["tenant_id"], task_id)
        _actuals_moved = bool(_act) and (_act.get("actual_start"), _act.get("actual_finish")) != _act_before
        if (progress_kept_from and _act.get("actual_start")
                and _act.get("actual_start") != _act_before[0]):
            actual_start_moved_to = _act.get("actual_start")
        # 0% with no actual start is "not started", never "in progress"
        # (the simple mapping above writes in_progress for any pct < 100).
        if not progress_kept_from:
            from services.schedule_feedback import settle_unstarted_status
            if await settle_unstarted_status(db, ctx["tenant_id"], task_id):
                await compute_and_persist_status(
                    db, ctx["tenant_id"], task_id,
                    actor_id=ctx["user"]["id"], request_id=ctx["request_id"],
                )
        if _act.get("actual_start") and not task_before.get("actual_start"):
            try:
                await detect_out_of_order(db, ctx["tenant_id"], task_id, dr.get("report_date"))
            except Exception as exc:
                logging.getLogger(__name__).warning("out-of-order check failed: %s", exc)
        # The forecast reads percent complete (remaining work is forecast
        # from the data date), so a changed percent always re-runs it, even
        # with every schedule flag off (2026-11-16).
        _pct_changed = ("pct_complete_end_of_day" in updates and not progress_kept_from
                        and float(task_set.get("pct_complete", 0) or 0)
                        != float(task_before.get("pct_complete") or 0))
        if ("pct_complete_end_of_day" in updates and not progress_kept_from) or _actuals_moved:
            from services.feature_flags import progress_recompute_enabled_for
            _dr_project_id = dr.get("project_id") or task_before.get("project_id")
            _proj = await db.projects.find_one(
                tenant_filter(ctx["tenant_id"], {"id": _dr_project_id}),
                {"_id": 0, "schedule_mode": 1, "schedule_engine": 1}) or {}
            if _actuals_moved or _pct_changed or progress_recompute_enabled_for(_proj):
                from services.cpm import auto_recompute_after_event
                await auto_recompute_after_event(
                    ctx["tenant_id"], _dr_project_id,
                    actor_id=ctx["user"]["id"], request_id=ctx["request_id"],
                )

        # Bucket C3b Phase 3 — auto-create a daily_presence row tying
        # the picked crew to the activity at first shift. Idempotent on
        # (daily_report_id, schedule_activity_id, sub_id) so re-picking
        # the same crew doesn't duplicate.
        if crew_picked_for_presence:
            try:
                existing = await db.daily_presence.find_one(
                    {"daily_report_id": before["daily_report_id"],
                     "schedule_activity_id": task_id,
                     "sub_id": crew_picked_for_presence},
                    {"_id": 0, "id": 1},
                )
                # Pull trade + company from the daily_presence aggregate
                # row that the user added to the crew presence panel.
                src = await db.daily_presence.find_one(
                    {"id": crew_picked_for_presence},
                    {"_id": 0, "trade": 1, "company_name": 1, "headcount": 1,
                     "daily_report_id": 1, "schedule_activity_id": 1},
                ) or {}
                # The picked crew row is itself already linked to this
                # activity on this report: it is counted already, so a
                # second (auto-created) row would count it twice.
                if (src.get("schedule_activity_id") == task_id
                        and src.get("daily_report_id") == before["daily_report_id"]):
                    existing = True
                # When other crew rows are already linked to the activity,
                # the row's crew count is their sum: the new row takes the
                # picked crew's own headcount instead of copying that sum.
                linked_others = await db.daily_presence.find_one(
                    tenant_filter(ctx["tenant_id"], {
                        "daily_report_id": before["daily_report_id"],
                        "schedule_activity_id": task_id}),
                    {"_id": 0, "id": 1},
                ) if not existing else None
                if not existing:
                    presence_doc = _presence_doc_with_derived({
                        "id": gen_id(),
                        "tenant_id": ctx["tenant_id"],
                        "project_id": dr.get("project_id"),
                        "daily_report_id": before["daily_report_id"],
                        "trade": src.get("trade") or (task_before.get("trade_code") if task_before else "general"),
                        "sub_id": crew_picked_for_presence,
                        "company_name": src.get("company_name"),
                        "sub_name": src.get("company_name"),
                        "headcount": int(
                            (src.get("headcount") or 0) if linked_others
                            else (updates.get("crew_count") or after.get("crew_count") or 0)),
                        "hours_per_person": 8.0,
                        "shift": "first",
                        "schedule_activity_id": task_id,
                        "zone_id": None,
                        "zone_name": None,
                        "notes": "Auto-created from activity grid crew dropdown",
                        "created_by": ctx["user"]["id"],
                        "created_at": now_iso,
                    })
                    await db.daily_presence.insert_one(presence_doc.copy())
                    # Bucket C3b Phase 5 — audit the auto-create with a
                    # tag in `op` so it's distinguishable from an explicit
                    # roster INSERT in audit replays.
                    await write_audit(
                        tenant_id=ctx["tenant_id"], table_name="daily_presence",
                        op="AUTO_INSERT_FROM_GRID",
                        record_id=presence_doc["id"], before=None, after=presence_doc,
                        actor_id=ctx["user"]["id"], request_id=ctx["request_id"],
                    )
                    # The new crew row counts toward the activity right
                    # away (row hours / crew, hours to date, actual dates).
                    await _after_presence_change(ctx, before["daily_report_id"], [task_id],
                                                 dr.get("project_id"))
            except Exception:
                # Auto-create is best-effort — sync write-back already
                # wrote the linked_crew_id; presence row failure shouldn't
                # block the activity grid edit.
                pass

        # productivity observation (master prompt §16) — unchanged from
        # before this commit; lives here so it fires on the same EOD%
        # transition as the sync write-back.
        if "pct_complete_end_of_day" in updates and (updates.get("hours_worked") or after.get("hours_worked")):
            t = task_after or task_before
            await db.productivity_observations.insert_one({
                "id": gen_id(),
                "tenant_id": ctx["tenant_id"],
                "project_id": dr.get("project_id") or (t.get("project_id") if t else None),
                "schedule_activity_id": task_id,
                "trade": t.get("trade_code") if t else None,
                "location_id": t.get("location_id") if t else None,
                "crew_id": after.get("crew_id"),
                "date": await project_today_iso_for(db, ctx["tenant_id"], dr.get("project_id") or (t.get("project_id") if t else None)),
                "hours_worked": float(after.get("hours_worked") or 0),
                "pct_delta": float(updates["pct_complete_end_of_day"]) - float(before.get("pct_complete_end_of_day", 0)),
                "created_at": now_iso,
            })

    # Bucket D Addition 5 (2026-05-12) -- post-submit grid edit audit.
    # Fires ACTIVITY_GRID_EDITED_POST_SUBMIT (NOT EVENT_EDITED_POST_SUBMIT)
    # so counsel can separately filter activity grid edits from event edits
    # in the audit log dropdown. Only fires when the parent DR was locked.
    if is_locked_edit:
        await stamp_edit_metadata(
            db=db, collection="daily_report_activities",
            record_id=row_id, tenant_id=ctx["tenant_id"],
            # Bug #49: effective_edit_reason == edit_reason here
            # (activity grid not in STATUS_TRANSITION_CONFIGS).
            actor_id=ctx["user"]["id"], edit_reason=effective_edit_reason,
            before=before, after=after,
            request_id=ctx["request_id"],
            audit_op="ACTIVITY_GRID_EDITED_POST_SUBMIT",
        )

    # Day-1 audit #4/#34 (2026-10-25) -- hand back the linked task's
    # FINAL optimistic-lock stamp. This handler wrote updated_at above,
    # and compute_and_persist_status / the cascade recompute can bump it
    # again afterwards, so last_sync_at alone is not the latest value.
    # Re-reading it here lets the phone and desktop clients send this
    # stamp on the next edit of the same row without a self-inflicted
    # "Schedule changed externally" 409.
    # Best-effort: the save is already done, so a hiccup here must never
    # turn it into an error -- fall back to the plain row.
    # Round 2 (2026-10-25): the stale check now compares progress_lock_at,
    # which this handler just stamped. Hand back the LATER of the re-read
    # progress_lock_at and updated_at: both were read after this write, so
    # either one covers this save (no self-409), and a person's edit that
    # lands after this re-read stamps a newer progress_lock_at and is still
    # caught. updated_at is normally the later one (the recompute bumps it).
    if task_before:
        try:
            task_now = await db.tasks.find_one(
                tenant_filter(ctx["tenant_id"], {"id": task_id}),
                {"_id": 0, "updated_at": 1, "progress_lock_at": 1},
            )
            stamp = None
            for cand in ((task_now or {}).get("progress_lock_at"), (task_now or {}).get("updated_at")):
                if cand and (stamp is None or _stamp_is_newer(cand, stamp)):
                    stamp = cand
            if stamp:
                return DailyReportActivity(**{**after, "task_updated_at": stamp,
                                              "task_progress_kept_from": progress_kept_from,
                                              "task_actual_start_moved_to": actual_start_moved_to})
        except Exception:
            logger.warning("grid PATCH: could not read back task stamp for task %s", task_id, exc_info=True)
    return DailyReportActivity(**{**after, "task_progress_kept_from": progress_kept_from,
                                  "task_actual_start_moved_to": actual_start_moved_to})


def _parse_stamp(v):
    """ISO string / datetime -> timezone-aware UTC datetime, or None.
    Naive values are stored UTC across the codebase (utcnow/utc_now), and
    Pydantic serialises UTC as a trailing 'Z'."""
    if isinstance(v, datetime):
        dt = v
    else:
        s = str(v).strip()
        if s.endswith("Z") or s.endswith("z"):
            s = s[:-1] + "+00:00"
        try:
            dt = datetime.fromisoformat(s)
        except (TypeError, ValueError):
            return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt


def _stamp_is_newer(server_stamp, client_stamp) -> bool:
    """True when server_stamp is strictly later than client_stamp.

    Compares real instants, so '...+00:00', '...Z' and naive UTC forms of
    the same moment are equal. Falls back to the original plain string
    compare (ISO sorts lexically) when either side will not parse."""
    s_dt, c_dt = _parse_stamp(server_stamp), _parse_stamp(client_stamp)
    if s_dt is not None and c_dt is not None:
        return s_dt > c_dt
    return str(server_stamp) > str(client_stamp)


def _task_for_409(t: dict) -> dict:
    """Pick the fields the frontend needs to repaint a row after a stale
    write detection. Trimmed so we don't ship the entire task doc."""
    return {
        "id": t.get("id"),
        "activity_code": t.get("activity_code"),
        "wbs": t.get("wbs"),
        "description": t.get("description"),
        "pct_complete": t.get("pct_complete"),
        "status": t.get("status"),
        "current_crew_id": t.get("current_crew_id"),
        "actual_hours_to_date": t.get("actual_hours_to_date"),
        "updated_at": t.get("updated_at"),
    }


class SubmitPayload(StrictModel):
    # 20,000 characters at most (models.LongText, regression 12/31/2026).
    notes: Optional[LongText] = None
    # Addition 3 -- no-work-day acknowledgment fields. Required when the
    # DR has zero activities AND zero events; otherwise ignored.
    is_no_work_day: bool = False
    no_work_reason: Optional[str] = None  # NoWorkReason literal validated below
    no_work_note: Optional[LongText] = None


# Addition 3 -- what counts as "did anything happen on this day" lives in
# services/no_work_day.WORK_EVENT_COLLECTIONS / report_is_empty.
_NO_WORK_REASON_VALUES = {
    "weather", "holiday", "scheduled_non_work",
    "crew_unavailable", "tenant_restriction", "other",
}


async def _dr_is_empty(db, daily_report_id: str, tenant_id: str) -> bool:
    """True if the DR has no activity rows AND no events. Coordination
    events use linked_daily_report_id (different field name). The rule
    lives in services/no_work_day.report_is_empty (shared with the check
    that clears the no-work-day heading once work is added after submit)."""
    from services.no_work_day import report_is_empty
    return await report_is_empty(db, tenant_id, daily_report_id)


async def _ensure_report_progress_in_range(db, tenant_id: str, dr: dict) -> None:
    """Refuse (422, code progress_out_of_range) when any row on this report
    whose end-of-day a person entered is outside the range the OTHER
    submitted / approved reports allow. The message names each activity."""
    from services.schedule_feedback import progress_rows
    from services.progress_ratchet import (
        progress_limits_for_tasks, out_of_range_message, ProgressOutOfRangeError,
    )
    rows = await db.daily_report_activities.find(
        {"daily_report_id": dr["id"]}, {"_id": 0},
    ).sort("position", 1).to_list(5000)
    rows = [r for r in progress_rows(rows) if r.get("schedule_activity_id")]
    if not rows:
        return
    lims = await progress_limits_for_tasks(
        db, tenant_id, [r["schedule_activity_id"] for r in rows],
        dr.get("report_date"), exclude_dr_id=dr["id"])
    bad = []
    for r in rows:
        lim = lims.get(r["schedule_activity_id"]) or {}
        msg = out_of_range_message(float(r.get("pct_complete_end_of_day") or 0), lim)
        if msg:
            name = r.get("activity_description") or r.get("activity_code") or "An activity"
            code = r.get("activity_code")
            label = f"{code} {name}" if code and code != name else name
            bad.append({"row_id": r["id"], "activity_code": code, "activity": label,
                        "value": float(r.get("pct_complete_end_of_day") or 0),
                        "message": msg, **_limits_fields(lim)})
    if not bad:
        return
    lines = "; ".join(f"{b['activity']}: {b['message']}" for b in bad)
    noun = "activity is" if len(bad) == 1 else "activities are"
    first = bad[0]
    raise ProgressOutOfRangeError(
        f"This report can't be submitted yet: {len(bad)} {noun} outside what other "
        f"submitted reports allow. {lines}",
        # The top-level limits describe the first refused row; "rows" has all.
        {"floor": first["progress_floor"], "floor_from": first["progress_floor_from"],
         "ceiling": first["progress_ceiling"], "ceiling_from": first["progress_ceiling_from"]},
        rows=bad,
    )


@router.post("/daily-reports/{daily_report_id}/submit", response_model=DailyReport, dependencies=[Depends(require_daily_report_writer)])
async def submit_daily_report(daily_report_id: str, payload: SubmitPayload, ctx: dict = Depends(require_tenant)):
    db = get_db()
    before = await db.daily_reports.find_one(tenant_filter(ctx["tenant_id"], {"id": daily_report_id}), {"_id": 0})
    if not before:
        raise HTTPException(404, "Daily report not found")
    # Day-1 audit #49/#51 (2026-10-25) -- status state machine.
    #  - approved: refuse. A late replay (offline queue, lost response,
    #    stale tab) must never flip an approved report back to submitted.
    #  - submitted: harmless no-op. Return the current report without
    #    re-stamping submitted_at or re-running any side effect, so a
    #    retry after a lost response reads as the success it was.
    if before.get("status") == "approved":
        raise HTTPException(409, _SUBMIT_APPROVED_DETAIL)
    if before.get("status") == "submitted":
        return DailyReport(**before)
    ensure_can_change_draft(ctx, before)
    # Progress lock (2026-11-16): submitting locks this report's progress,
    # so every row whose end-of-day a person entered must still sit inside
    # the range the other submitted reports allow (an earlier report may
    # have been submitted after this draft's row was saved).
    await _ensure_report_progress_in_range(db, ctx["tenant_id"], before)

    # Addition 3 + Test 2G follow-up (2026-05-12) -- empty DR requires
    # explicit no-work-day ack. Returns BOTH the legacy `error` key
    # (preserved for existing clients) AND the new `error_code` key
    # (matches the Test 2G spec naming "_confirmation" suffix). The
    # frontend already accepts either; new clients should use the
    # `error_code` key for new branches.
    if await _dr_is_empty(db, daily_report_id, ctx["tenant_id"]):
        if not payload.is_no_work_day:
            raise HTTPException(
                status_code=422,
                detail={
                    "error": "empty_dr_requires_no_work_day",
                    "error_code": "empty_dr_requires_no_work_day_confirmation",
                    "message": (
                        "This daily report has no activities or events. "
                        "Submit it explicitly as a no-work day with a "
                        "reason, or add at least one activity / event "
                        "first."
                    ),
                    "valid_no_work_reasons": sorted(_NO_WORK_REASON_VALUES),
                    "suggested_action": (
                        "Open the no-work-day modal and pick a reason "
                        "(weather / holiday / scheduled_non_work / "
                        "crew_unavailable / tenant_restriction / other), "
                        "then re-submit with is_no_work_day=true."
                    ),
                },
            )
        if payload.no_work_reason not in _NO_WORK_REASON_VALUES:
            raise HTTPException(
                status_code=422,
                detail={
                    "error": "invalid_no_work_reason",
                    "message": f"no_work_reason must be one of: "
                                f"{', '.join(sorted(_NO_WORK_REASON_VALUES))}",
                },
            )
        if payload.no_work_reason == "other" and not (payload.no_work_note or "").strip():
            raise HTTPException(
                status_code=422,
                detail={
                    "error": "no_work_note_required_when_other",
                    "message": "no_work_note is required when no_work_reason='other'.",
                },
            )
    elif payload.is_no_work_day:
        # Caller flagged it as no-work but the DR isn't actually empty;
        # refuse to flip the flag rather than silently accept the
        # contradiction (corrupts TIA Section 11).
        raise HTTPException(
            status_code=422,
            detail={
                "error": "is_no_work_day_with_recorded_work",
                "message": (
                    "Cannot submit as no-work day: the daily report has "
                    "recorded activities or events. Either remove them "
                    "or submit normally."
                ),
            },
        )

    # Feature F3 (2026-05-18) -- submit-time constraint validation
    # REMOVED. The Constraints column has been removed from the DR
    # Activity Grid: it was redundant with the F3 blocker badge, which
    # surfaces the same open RFIs / delays / over-SLA submittals from
    # the linked task. A zero-progress row therefore no longer requires
    # an explicit constraint to submit -- "why a row didn't move" is
    # read off the blocker badge instead. The constraint_* fields stay
    # on the daily_report_activities model so historical (pre-F3) rows
    # keep their data; only the submit gate is dropped.

    updates = {
        "status": "submitted",
        "submitted_by": ctx["user"]["id"],
        "submitted_at": utc_now().isoformat(),
    }
    if payload.notes:
        updates["notes"] = payload.notes
    # Addition 3 -- persist the no-work ack so TIA Section 11
    # (Calendar Reconciliation) and Section 12 (Audit Log Extract)
    # can render it later. Stamping happens here even on non-empty
    # DRs because the contradiction case (is_no_work_day=true on a
    # non-empty DR) was rejected above.
    if payload.is_no_work_day:
        updates["is_no_work_day"] = True
        updates["no_work_reason"] = payload.no_work_reason
        updates["no_work_note"] = (payload.no_work_note or "").strip() or None
    # Conditional write: only a report that is not yet locked moves to
    # submitted. If a concurrent submit or an approve landed between the
    # read above and this write, nothing is overwritten and we answer
    # from the report's current state (same rules as the check above).
    res = await db.daily_reports.update_one(
        tenant_filter(ctx["tenant_id"], {
            "id": daily_report_id,
            "status": {"$nin": list(_LOCKED_DR_STATUSES)},
        }),
        {"$set": updates},
    )
    if res.matched_count == 0:
        cur = await db.daily_reports.find_one(
            tenant_filter(ctx["tenant_id"], {"id": daily_report_id}), {"_id": 0},
        )
        if not cur:
            raise HTTPException(404, "Daily report not found")
        if cur.get("status") == "approved":
            raise HTTPException(409, _SUBMIT_APPROVED_DETAIL)
        return DailyReport(**cur)

    # Bucket H Phase 5 -- lock presence-actualized capacity rows for
    # this DR's date so future leveling recomputes don't overwrite
    # field-attested truth. presence_locked=True flag on each row;
    # recompute_capacity_for_crew skips locked rows.
    try:
        from datetime import date as _date
        from services.resource_leveling import lock_capacity_for_dr_submit
        dr_date_str = before.get("report_date")
        if dr_date_str:
            dr_date_parsed = _date.fromisoformat(str(dr_date_str)[:10])
            lock_res = await lock_capacity_for_dr_submit(
                tenant_id=ctx["tenant_id"],
                project_id=before.get("project_id"),
                dr_date=dr_date_parsed,
            )
            if lock_res.get("locked_count"):
                await write_audit(
                    tenant_id=ctx["tenant_id"], table_name="crew_capacity",
                    op="CAPACITY_ACTUALIZED_FROM_PRESENCE",
                    record_id=daily_report_id, before=None,
                    after={"action": "locked_on_dr_submit",
                            "dr_date": dr_date_str,
                            "rows_locked": lock_res["locked_count"]},
                    actor_id=ctx["user"]["id"],
                    request_id=ctx["request_id"],
                )
    except Exception:
        # Lock failure doesn't undo the submit. The capacity row
        # remains mutable; the next admin reallocation can re-lock.
        pass

    # Bucket C1 Phase 1 — flip every provisional sync mark to confirmed.
    # This makes the write-backs that landed during the day part of the
    # field-attested record once the super submits the report.
    confirm_at = utc_now().isoformat()
    await db.daily_report_activities.update_many(
        {"daily_report_id": daily_report_id},
        {"$set": {"sync_state": "confirmed", "last_sync_at": confirm_at}},
    )
    # Same flip on tasks whose last_synced_from_dr points at this report.
    await db.tasks.update_many(
        tenant_filter(ctx["tenant_id"], {"last_synced_from_dr.daily_report_id": daily_report_id}),
        {"$set": {
            "last_synced_from_dr.sync_state": "confirmed",
            "updated_at": confirm_at,
        }},
    )
    await _refresh_actuals_after_report_lock(ctx, before.get("project_id"), daily_report_id)

    after = await db.daily_reports.find_one(tenant_filter(ctx["tenant_id"], {"id": daily_report_id}), {"_id": 0})
    await write_audit(
        tenant_id=ctx["tenant_id"], table_name="daily_reports", op="UPDATE",
        record_id=daily_report_id, before=before, after=after,
        actor_id=ctx["user"]["id"], request_id=ctx["request_id"],
    )
    # Addition 3 -- separate audit op when the submit was a no-work day,
    # so audit-log extracts and TIA Section 12 surface these distinctly
    # from regular submits.
    if payload.is_no_work_day:
        await write_audit(
            tenant_id=ctx["tenant_id"], table_name="daily_reports",
            op="NO_WORK_DAY_SUBMITTED",
            record_id=daily_report_id, before=None,
            after={
                "report_date": after.get("report_date"),
                "no_work_reason": after.get("no_work_reason"),
                "no_work_note": after.get("no_work_note"),
            },
            actor_id=ctx["user"]["id"], request_id=ctx["request_id"],
        )
    return DailyReport(**after)


@router.get("/projects/{project_id}/weekly-rollup")
async def weekly_rollup(project_id: str, week_starting: date, ctx: dict = Depends(require_tenant)):
    """Master prompt §10.4: auto-generated from 7 days of dailies."""
    from services.no_work_day import no_work_days_summary
    db = get_db()
    start = week_starting
    end = start + timedelta(days=6)
    drs = await db.daily_reports.find(
        tenant_filter(ctx["tenant_id"], {
            "project_id": project_id,
            "report_date": {"$gte": start.isoformat(), "$lte": end.isoformat()},
        }),
        {"_id": 0},
    ).to_list(7)
    dr_ids = [d["id"] for d in drs]
    rows = await db.daily_report_activities.find({"daily_report_id": {"$in": dr_ids}}, {"_id": 0}).to_list(2000)

    delay_minutes = sum(int(r.get("delay_minutes") or 0) for r in rows)
    weather_minutes = sum(int(r.get("weather_impact_minutes") or 0) for r in rows)
    # Hours by trade come from the crew rows, which carry the trade
    # (regression 12/08/2026 #89; see hours_by_trade_for_reports).
    from services.recovery_report import hours_by_trade_for_reports
    by_trade = await hours_by_trade_for_reports(db, ctx["tenant_id"], dr_ids, rows)
    # Same hours as the trade table: crew rows (crews not tied to an
    # activity included), or the activity rows when no crews were logged.
    total_hours = round(sum(by_trade.values()), 2)

    # Crew hours from every crew logged that week (crews not tied to an
    # activity included; mixed-hours crews count their real total).
    from services.crew_hours import sum_crew_hours
    week_presence = await db.daily_presence.find(
        tenant_filter(ctx["tenant_id"], {"daily_report_id": {"$in": dr_ids}}),
        {"_id": 0, "headcount": 1, "hours_per_person": 1, "total_hours": 1, "hour_groups": 1},
    ).to_list(5000) if dr_ids else []

    completed_planned = sum(1 for r in rows if (r.get("pct_complete_end_of_day") or 0) >= 100)
    total_planned = len(rows)
    ppc = round((completed_planned / total_planned) * 100, 1) if total_planned else 0

    return {
        "week_starting": start.isoformat(),
        "week_ending": end.isoformat(),
        "daily_report_count": len(drs),
        "total_hours_worked": total_hours,
        "total_crew_hours": sum_crew_hours(week_presence),
        "delay_minutes": delay_minutes,
        "weather_impact_minutes": weather_minutes,
        "hours_by_trade": by_trade,
        "ppc": ppc,
        "activities_completed": completed_planned,
        "total_planned_activities": total_planned,
        # Reports filed as no-work days this week, each with its heading
        # ("No work day — Weather"), so the summary says why a day is blank.
        "no_work_days": no_work_days_summary(drs),
    }


@router.get("/daily-reports/{daily_report_id}/pdf")
async def export_daily_pdf(daily_report_id: str, ctx: dict = Depends(require_tenant)):
    """Master prompt §10.5: stream bytes directly. NO S3 presigned URLs.

    SUBSTITUTION: ReportLab not pre-installed. We stream a clean text/plain
    representation that the frontend offers as a download. The Railway
    deployment uses ReportLab/WeasyPrint for true PDF.
    """
    from fastapi import Response
    # CPM Part G (2026-05-15) -- "Date:" line in the export body
    # renders MM/DD/YYYY via the shared backend chokepoint. The
    # filename below stays ISO YYYY-MM-DD (no slashes in filenames;
    # ISO sorts chronologically in file managers).
    from services.date_format import format_date_mmddyyyy
    db = get_db()
    dr = await db.daily_reports.find_one(tenant_filter(ctx["tenant_id"], {"id": daily_report_id}), {"_id": 0})
    if not dr:
        raise HTTPException(404, "Daily report not found")
    rows = await db.daily_report_activities.find({"daily_report_id": daily_report_id}, {"_id": 0}).sort("position", 1).to_list(200)
    # Feature DR Header Auto-Population (2026-05-20) -- need the full
    # project record so the formal contract header (client / station /
    # contract # / contractor) prints alongside the project name.
    proj = await db.projects.find_one(
        tenant_filter(ctx["tenant_id"], {"id": dr["project_id"]}), {"_id": 0},
    )
    # Signer is the canonical submitter when the DR has been submitted,
    # else the preparer, else (last resort) the exporter -- so the
    # signature line doesn't change per-viewer when re-exported later.
    signer_id = dr.get("submitted_by") or dr.get("prepared_by")
    signer_name = ""
    if signer_id:
        _u = await db.users.find_one(
            tenant_filter(ctx["tenant_id"], {"id": signer_id}),
            {"_id": 0, "full_name": 1},
        )
        signer_name = (_u or {}).get("full_name", "") or ""
    if not signer_name:
        signer_name = (ctx.get("user") or {}).get("full_name", "") or ""

    from services.no_work_day import no_work_heading
    proj = proj or {}
    _no_work = no_work_heading(dr)
    lines = [
        f"DAILY REPORT — {proj.get('name') or dr['project_id']}",
        # A no-work-day report says so, with its reason, under the title.
        *([_no_work] if _no_work else []),
        # Feature DR Header Auto-Population (2026-05-20).
        f"Client:           {proj.get('client_name') or ''}",
        f"Station:          {proj.get('station_id') or ''}",
        f"Project title:    {proj.get('name') or ''}",
        f"Contract number:  {proj.get('contract_number') or ''}",
        f"Contractor:       {proj.get('contractor_name') or ''}",
        f"Signature:        {signer_name}",
        f"Date: {format_date_mmddyyyy(dr['report_date'])}",
        f"Status: {dr['status']}",
        f"Weather: {dr.get('weather_conditions') or 'n/a'}, "
        f"high {dr.get('weather_temp_high_f')}F low {dr.get('weather_temp_low_f')}F, "
        f"precip {dr.get('weather_precipitation_in') or 0}in",
        "-" * 80,
        "ACTIVITY GRID",
        "-" * 80,
    ]
    for r in rows:
        lines.append(
            f"[{r.get('activity_code')}] {r.get('activity_description')[:60]}  "
            f"{r.get('pct_complete_start_of_day')}% → {r.get('pct_complete_end_of_day')}%  "
            f"crew={r.get('crew_count')} hrs={r.get('hours_worked')}  delay={r.get('delay_minutes')}min"
        )
    lines.append("-" * 80)
    # Crews on site (12/09/2026), each with its real total: a crew whose
    # workers worked different hours shows "1×4.6h + 2×8h = 20.6h".
    from services.crew_hours import crew_hours_label, sum_crew_hours, crew_headcount
    presence = await db.daily_presence.find(
        tenant_filter(ctx["tenant_id"], {"daily_report_id": daily_report_id}), {"_id": 0},
    ).sort("trade", 1).to_list(200)
    if presence:
        lines.append("MANPOWER")
        lines.append("-" * 80)
        for p in presence:
            who = " - ".join(x for x in (p.get("trade"), p.get("company_name") or p.get("sub_name")) if x)
            lines.append(f"{who}: {crew_hours_label(p)}"
                         + (f"  ({p['notes']})" if p.get("notes") else ""))
        lines.append(f"Total: {sum(crew_headcount(p) for p in presence)} workers, "
                     f"{sum_crew_hours(presence):g} hours")
        lines.append("-" * 80)
    if dr.get("notes"):
        lines.append("NOTES:")
        lines.append(dr["notes"])
    body = "\n".join(lines).encode("utf-8")

    return Response(
        content=body,
        media_type="text/plain; charset=utf-8",
        headers={"content-disposition": f'attachment; filename="daily_report_{dr["report_date"]}.txt"'},
    )


# ============================================================
# Feature Client DR Template Export (2026-05-20)
# Fill the project's uploaded client template with this DR's data
# via openpyxl, stream the resulting xlsx back as an attachment.
# Returns 404 if no template is uploaded for the project, 400 if
# the uploaded template is a PDF (engine is xlsx-only this sprint).
# ============================================================
@router.get("/daily-reports/{daily_report_id}/export/client-template")
async def export_dr_via_client_template(
    daily_report_id: str,
    ctx: dict = Depends(require_tenant),
):
    from fastapi import Response
    db = get_db()
    dr = await db.daily_reports.find_one(
        tenant_filter(ctx["tenant_id"], {"id": daily_report_id}), {"_id": 0},
    )
    if not dr:
        raise HTTPException(404, "Daily report not found")
    proj = await db.projects.find_one(
        tenant_filter(ctx["tenant_id"], {"id": dr["project_id"]}), {"_id": 0},
    )
    if not proj or not proj.get("dr_template_file_url"):
        raise HTTPException(
            404, "No client template uploaded for this project.",
        )
    template_name = proj.get("dr_template_file_name") or "template"
    ext = template_name.rsplit(".", 1)[-1].lower() if "." in template_name else ""
    if ext == "pdf":
        raise HTTPException(
            400,
            "PDF template export not yet supported -- please upload an "
            "xlsx template.",
        )
    # No AI key: a plain message instead of the raw key error.
    from services.ai_unavailable import (
        ensure_ai_available, CLIENT_TEMPLATE_UNAVAILABLE_MESSAGE,
    )
    ensure_ai_available(CLIENT_TEMPLATE_UNAVAILABLE_MESSAGE)

    # Activity rows from the DR grid.
    activities = await db.daily_report_activities.find(
        {"daily_report_id": daily_report_id}, {"_id": 0},
    ).sort("position", 1).to_list(100)

    # Feature Client DR Template Export (2026-05-20, AI rewrite) --
    # the AI engine also reasons about crew-presence and delay rows
    # so a template with a manpower table or delays section gets
    # filled correctly. Soft-skip rows that aren't there.
    presence = await db.daily_presence.find(
        tenant_filter(ctx["tenant_id"], {"daily_report_id": daily_report_id}),
        {"_id": 0},
    ).sort("trade", 1).to_list(200)
    delays = await db.delays.find(
        tenant_filter(
            ctx["tenant_id"],
            {"daily_report_id": daily_report_id, "status": {"$ne": "deleted"}},
        ),
        {"_id": 0},
    ).sort("reported_at", -1).to_list(100)
    # Visits and deliveries the super logged that day; the export keeps only
    # what belongs on a client's form.
    site_log = {
        # Coordination events soft-delete by stamping deleted_at.
        "site_events": await db.coordination_events.find(
            tenant_filter(ctx["tenant_id"], {"$or": [
                {"linked_daily_report_id": daily_report_id},
                {"daily_report_id": daily_report_id}], "deleted_at": None}),
            {"_id": 0},
        ).sort("occurred_at", 1).to_list(200),
        # Form deliveries carry delivery_date; voice-intake ones carry
        # daily_report_id instead.
        "deliveries": list({d.get("id") or i: d for i, d in enumerate(await db.deliveries.find(
            tenant_filter(ctx["tenant_id"], {"$or": [
                {"project_id": dr["project_id"], "delivery_date": dr["report_date"]},
                {"daily_report_id": daily_report_id}], "status": {"$ne": "deleted"}}),
            {"_id": 0},
        ).to_list(50))}.values()),
    }

    # Signer precedence -- same as the PDF exports (submitted_by ->
    # prepared_by -> current exporter).
    signer_id = dr.get("submitted_by") or dr.get("prepared_by")
    signer_name = ""
    if signer_id:
        _u = await db.users.find_one(
            tenant_filter(ctx["tenant_id"], {"id": signer_id}),
            {"_id": 0, "full_name": 1},
        )
        signer_name = (_u or {}).get("full_name", "") or ""
    if not signer_name:
        signer_name = (ctx.get("user") or {}).get("full_name", "") or ""

    # AI-powered injection. DrTemplateExportError -> 422 with the AI's
    # error attached. No fallback to a heuristic engine (per spec).
    from services.storage import get_object
    from services.dr_template_export import (
        inject_dr_into_template,
        DrTemplateExportError,
    )
    # Day-1 audit (2026-10-25): get_object is a blocking network call to
    # object storage -- run it on the thread pool so a slow storage
    # answer cannot freeze the event loop for every other user.
    from starlette.concurrency import run_in_threadpool
    # Every failure answers 422 with the reason, never 5xx: production sits
    # behind Cloudflare, which swaps any 5xx body for its own HTML page, so
    # the user only ever saw "Client-format export failed".
    try:
        template_bytes, _ct = await run_in_threadpool(get_object, proj["dr_template_file_url"])
    except Exception as e:
        logger.exception("client template fetch failed for project %s", proj.get("id"))
        raise HTTPException(
            422, f"Couldn't read the uploaded client template ({type(e).__name__}). "
                 "Upload the template again and retry.")
    try:
        filled_bytes = await inject_dr_into_template(
            template_bytes,
            dr=dr, project=proj, activities=activities,
            presence=presence, delays=delays, site_log=site_log,
            signer_name=signer_name,
            tenant_id=ctx["tenant_id"],
            request_id=ctx["request_id"],
        )
    except DrTemplateExportError as e:
        logger.warning("client template export failed: %s", e)
        raise HTTPException(422, f"Client-format export failed: {e}")
    except Exception as e:
        logger.exception("client template export crashed")
        raise HTTPException(
            422, f"Client-format export failed: {type(e).__name__}: {str(e)[:300]}")

    from services.http_download import attachment_disposition
    safe_proj = (proj.get("name") or "project").replace("/", "-").replace("\\", "-")
    out_name = f"DR_{dr.get('report_date') or 'unknown'}_{safe_proj}.xlsx"
    return Response(
        content=filled_bytes,
        media_type=(
            "application/vnd.openxmlformats-officedocument."
            "spreadsheetml.sheet"
        ),
        headers={
            # The project name can hold non-latin-1 characters (VA 6B's has
            # an en dash), which crashed the response with a bare 500.
            "content-disposition": attachment_disposition(
                out_name, f"DR_{dr.get('report_date') or 'unknown'}.xlsx"),
        },
    )


# ============================================================
# PATCH daily report (weather, renovation flags, notes)
# ============================================================
_CLEARABLE_WEATHER_FIELDS = (
    "weather_conditions", "weather_temp_high_f", "weather_temp_low_f",
    "weather_precipitation_in", "weather_wind_mph",
)

# Sensible limits for weather typed by hand (2026-11-30).
WEATHER_TEMP_MIN_F, WEATHER_TEMP_MAX_F = -60, 140


def weather_values_problem(merged: dict) -> Optional[str]:
    """Plain message when the weather a person typed can't be right, else
    None. `merged` is the report's weather after the change."""
    hi, lo = merged.get("weather_temp_high_f"), merged.get("weather_temp_low_f")
    for v in (hi, lo):
        if v is not None and not (WEATHER_TEMP_MIN_F <= float(v) <= WEATHER_TEMP_MAX_F):
            return (f"Temperatures must be between {WEATHER_TEMP_MIN_F}°F and "
                    f"{WEATHER_TEMP_MAX_F}°F.")
    if hi is not None and lo is not None and float(hi) < float(lo):
        return "The high temperature can't be lower than the low temperature."
    rain = merged.get("weather_precipitation_in")
    if rain is not None and float(rain) < 0:
        return "Rain can't be less than 0 inches."
    wind = merged.get("weather_wind_mph")
    if wind is not None and float(wind) < 0:
        return "Wind can't be less than 0 mph."
    return None


@router.patch("/daily-reports/{daily_report_id}", response_model=DailyReport, dependencies=[Depends(require_daily_report_writer)])
async def patch_daily_report(daily_report_id: str, payload: DailyReportUpdate, ctx: dict = Depends(require_tenant)):
    db = get_db()
    before = await db.daily_reports.find_one(tenant_filter(ctx["tenant_id"], {"id": daily_report_id}), {"_id": 0})
    if not before:
        raise HTTPException(404, "Daily report not found")
    raw = payload.model_dump(mode="json")
    # The reason is metadata, not a report field.
    edit_reason = raw.pop("edit_reason", None)
    # A submitted or approved report (12/08/2026): weather, notes and the
    # other report fields follow the same rule as activity edits -- the
    # author, an admin or a project manager with a reason; the report keeps
    # its status (and approved_by / approved_at); the change and its reason
    # go to the edit history and the audit log.
    locked_change = None
    if before.get("status") in _LOCKED_DR_STATUSES:
        from services.edit_permissions import enforce_locked_report_rules
        locked_change = await enforce_locked_report_rules(
            ctx, {"daily_report_id": daily_report_id}, action="edit",
            reason=edit_reason, event_type="report", event_id=daily_report_id,
        )
    else:
        ensure_can_change_draft(ctx, before)
    updates = {k: v for k, v in raw.items() if v is not None}
    # Day-1 round 2 (2026-10-25) -- the phone weather sheet clears a field
    # by sending it as null. Dropping nulls meant the old value stayed
    # while the sheet said "Weather saved". Honor an explicit null for the
    # weather fields only, and only when the client actually sent that key
    # (model_fields_set) -- an omitted field is still left alone, and every
    # other field keeps the old "null = do not change" behavior.
    for k in _CLEARABLE_WEATHER_FIELDS:
        if k in payload.model_fields_set and raw.get(k) is None:
            updates[k] = None
    # Weather typed by hand (2026-11-30): check it makes sense, and record
    # that a person entered it so the card stops saying "Filled in
    # automatically" over the typed values.
    if any(k in payload.model_fields_set for k in _CLEARABLE_WEATHER_FIELDS):
        merged = {k: (updates[k] if k in updates else before.get(k)) for k in _CLEARABLE_WEATHER_FIELDS}
        problem = weather_values_problem(merged)
        if problem:
            raise HTTPException(422, problem)
        # Only a real change counts as typed by hand: a screen that saves
        # the weather card unchanged (leaving a field, say) must not turn
        # automatic weather into "Entered by hand".
        if any(merged[k] != before.get(k) for k in _CLEARABLE_WEATHER_FIELDS):
            updates["weather_source"] = "manual"
    if not updates:
        return DailyReport(**before)
    # Who last edited it (the access report counts editors as well as
    # authors when it looks for people working on unassigned projects).
    updates["updated_by"] = ctx["user"]["id"]
    await db.daily_reports.update_one(
        tenant_filter(ctx["tenant_id"], {"id": daily_report_id}), {"$set": updates},
    )
    after = await db.daily_reports.find_one(tenant_filter(ctx["tenant_id"], {"id": daily_report_id}), {"_id": 0})
    if locked_change:
        await _record_report_change(ctx, locked_change, daily_report_id, before, after)
        after = await db.daily_reports.find_one(tenant_filter(ctx["tenant_id"], {"id": daily_report_id}), {"_id": 0})
    else:
        await write_audit(
            tenant_id=ctx["tenant_id"], table_name="daily_reports", op="UPDATE",
            record_id=daily_report_id, before=before, after=after,
            actor_id=ctx["user"]["id"], request_id=ctx["request_id"],
        )
    return DailyReport(**after)


async def _record_report_change(ctx: dict, change, daily_report_id: str,
                                before: dict, after: dict) -> None:
    """Edit history + audit entry (REPORT_EDITED_POST_SUBMIT, with the
    reason) for a change to a submitted or approved report's own fields."""
    from services.edit_permissions import stamp_edit_metadata
    await stamp_edit_metadata(
        db=get_db(), collection="daily_reports", record_id=daily_report_id,
        tenant_id=ctx["tenant_id"], actor_id=ctx["user"]["id"],
        edit_reason=change.reason, before=before, after=after,
        request_id=ctx["request_id"], audit_op="REPORT_EDITED_POST_SUBMIT",
    )


class DailyReportAuthorChange(StrictModel):
    user_id: str = Field(min_length=1, max_length=200)
    reason: Optional[str] = Field(default=None, max_length=500)


@router.patch("/daily-reports/{daily_report_id}/author", response_model=DailyReport,
              dependencies=[Depends(require_daily_report_writer)])
async def change_daily_report_author(daily_report_id: str, payload: DailyReportAuthorChange,
                                     ctx: dict = Depends(require_tenant)):
    """Hand a draft to another field writer (2026-11-16). For an admin or
    project manager only: when the report was opened by the wrong person
    (a foreman before the superintendent, say) or its author is away, the
    new author can finish and submit it. Drafts only; a submitted report
    keeps the person who signed it. Written to the audit log."""
    from services.edit_permissions import is_privileged
    from auth import role_can_write_field_events
    if not is_privileged(ctx):
        raise HTTPException(403, "Only an admin or project manager can hand a report to someone else.")
    db = get_db()
    before = await db.daily_reports.find_one(
        tenant_filter(ctx["tenant_id"], {"id": daily_report_id}), {"_id": 0})
    if not before:
        raise HTTPException(404, "Daily report not found")
    if before.get("status") in _LOCKED_DR_STATUSES:
        raise HTTPException(409, "Only a draft can be handed to someone else.")
    member = await db.tenant_users.find_one(
        {"tenant_id": ctx["tenant_id"], "user_id": payload.user_id, "status": "active"},
        {"_id": 0, "role": 1, "access_scope": 1},
    )
    if not member:
        raise HTTPException(422, "That person is not an active member of this company.")
    target_role = (member.get("role") or "").strip().lower()
    if not role_can_write_field_events(target_role):
        raise HTTPException(422, "That person's role can't change daily reports.")
    # With per-project access switched on, the new author must be assigned
    # to the report's project (an all-projects admin always is).
    from services.project_access import is_enforced
    from auth import effective_access_scope
    if is_enforced():
        all_projects = (target_role == "admin" and effective_access_scope(
            target_role, member.get("access_scope")) == "all")
        if not all_projects and not await db.project_members.find_one(
                {"tenant_id": ctx["tenant_id"], "project_id": before.get("project_id"),
                 "user_id": payload.user_id}, {"_id": 0, "user_id": 1}):
            raise HTTPException(422, "That person is not assigned to this report's project.")
    await db.daily_reports.update_one(
        tenant_filter(ctx["tenant_id"], {"id": daily_report_id}),
        {"$set": {"prepared_by": payload.user_id, "updated_by": ctx["user"]["id"]}},
    )
    after = await db.daily_reports.find_one(
        tenant_filter(ctx["tenant_id"], {"id": daily_report_id}), {"_id": 0})
    await write_audit(
        tenant_id=ctx["tenant_id"], table_name="daily_reports", op="REPORT_AUTHOR_CHANGED",
        record_id=daily_report_id,
        before={"prepared_by": before.get("prepared_by"), "created_by": before.get("created_by")},
        after={"prepared_by": payload.user_id, "reason": payload.reason},
        actor_id=ctx["user"]["id"], request_id=ctx["request_id"],
    )
    return DailyReport(**after)


# ============================================================
# Weather auto-fill (Open-Meteo geocoding + forecast)
# ============================================================
# 2026-08-26 (concurrency hardening + observability) --
#   * Structured logging inside every requests-exception path so ops
#     can distinguish DNS failure, provider 5xx, and timeout during
#     an outage (previously bare `except Exception: return None`
#     swallowed the reason entirely).
#   * In-process TTL cache for geocode (24h) and weather (30min).
#     100+ concurrent DR opens for the same project on the same day
#     collapse to a SINGLE outbound Open-Meteo call after the first
#     one lands. Zero external cache dependency.
#   * Thundering-herd coalescing via a per-key asyncio.Lock, so
#     N concurrent misses on the same key share one in-flight fetch
#     instead of hitting Open-Meteo N times.
#   * Global semaphore capping concurrent outbound calls at 20 so
#     a big DR-open burst can never DDoS the provider.
import time as _wx_time
from threading import Lock as _WxLock

_GEOCODE_CACHE: dict = {}       # (city, state, postal) -> ((lat, lng) | None, expires_at)
_GEOCODE_TTL = 24 * 3600        # 24h — city coords never change
_WEATHER_CACHE: dict = {}       # (lat_r, lng_r, date) -> (weather_dict | None, expires_at)
_WEATHER_TTL = 30 * 60          # 30min — forecast refresh cadence
_WX_CACHE_MAX = 500             # LRU-ish cap to keep memory bounded
# Older report dates are read from Open-Meteo's history service; the
# forecast service only covers roughly the last 3 months.
_WX_ARCHIVE_URL = "https://archive-api.open-meteo.com/v1/archive"
_WX_ARCHIVE_AFTER_DAYS = 80
_WX_NO_HISTORY = object()       # cache marker: the provider has no weather for that date


class WeatherHistoryUnavailable(Exception):
    """The weather provider answered, but has no weather for that date."""

# Sync locks (helpers run in threadpool workers, one lock per cache is enough)
_geocode_cache_lock = _WxLock()
_weather_cache_lock = _WxLock()

# Async coalescing + concurrency guard (used ONLY from the async endpoint)
_wx_coalesce_locks: dict = {}   # key -> asyncio.Lock, created lazily
_wx_coalesce_locks_mutex: Optional[object] = None  # asyncio.Lock, lazy
_wx_outbound_sem: Optional[object] = None          # asyncio.Semaphore(20), lazy


def _wx_cache_evict_locked(cache: dict) -> None:
    """Best-effort cap so a long-running pod can't grow the caches
    without bound. Called under the corresponding lock."""
    if len(cache) <= _WX_CACHE_MAX:
        return
    # Drop oldest 25% by expiry (approximate LRU without heap overhead)
    items = sorted(cache.items(), key=lambda kv: kv[1][1])
    for k, _v in items[: max(1, _WX_CACHE_MAX // 4)]:
        cache.pop(k, None)


def _geocode(city: Optional[str], state: Optional[str], postal: Optional[str] = None) -> Optional[tuple]:
    """Open-Meteo geocoding API — free, no key. Strategy:
       - Primary: search by city name, prefer the result whose admin1 matches state.
       - Fallback: search 'city, state' as one string.
    Returns (lat, lng) or None.

    Uses a 24h in-process TTL cache: city/state coords never change,
    so a repeat call within 24h is a dict lookup (no outbound HTTP).
    """
    # ---- Cache lookup (fast path) ---------------------------------
    cache_key = ((city or "").strip().lower(), (state or "").strip().lower(), (postal or "").strip().lower())
    now = _wx_time.time()
    with _geocode_cache_lock:
        hit = _GEOCODE_CACHE.get(cache_key)
        if hit is not None:
            value, expires_at = hit
            if now < expires_at:
                return value

    state_aliases = {
        "AL": "Alabama", "AK": "Alaska", "AZ": "Arizona", "AR": "Arkansas",
        "CA": "California", "CO": "Colorado", "CT": "Connecticut", "DE": "Delaware",
        "FL": "Florida", "GA": "Georgia", "HI": "Hawaii", "ID": "Idaho",
        "IL": "Illinois", "IN": "Indiana", "IA": "Iowa", "KS": "Kansas",
        "KY": "Kentucky", "LA": "Louisiana", "ME": "Maine", "MD": "Maryland",
        "MA": "Massachusetts", "MI": "Michigan", "MN": "Minnesota", "MS": "Mississippi",
        "MO": "Missouri", "MT": "Montana", "NE": "Nebraska", "NV": "Nevada",
        "NH": "New Hampshire", "NJ": "New Jersey", "NM": "New Mexico", "NY": "New York",
        "NC": "North Carolina", "ND": "North Dakota", "OH": "Ohio", "OK": "Oklahoma",
        "OR": "Oregon", "PA": "Pennsylvania", "RI": "Rhode Island", "SC": "South Carolina",
        "SD": "South Dakota", "TN": "Tennessee", "TX": "Texas", "UT": "Utah",
        "VT": "Vermont", "VA": "Virginia", "WA": "Washington", "WV": "West Virginia",
        "WI": "Wisconsin", "WY": "Wyoming", "DC": "District of Columbia",
    }
    state_full = state_aliases.get((state or "").upper(), state or "")
    # Day-1 audit #21 (2026-10-25): remember whether any lookup failed
    # because the provider could not be reached (vs. answered "no match"),
    # so an outage is only negative-cached briefly (60s, same as
    # _fetch_weather) and a Refresh soon after can recover.
    unreachable = {"hit": False}

    def _try(name: str, admin1: Optional[str] = None):
        try:
            params = {"name": name[:80], "count": 5, "language": "en", "format": "json"}
            r = requests.get("https://geocoding-api.open-meteo.com/v1/search", params=params, timeout=5)
            r.raise_for_status()
            results = (r.json() or {}).get("results") or []
            if admin1:
                for res in results:
                    if (res.get("admin1") or "").lower() == admin1.lower() and (res.get("country_code") or "US") == "US":
                        return float(res["latitude"]), float(res["longitude"])
            for res in results:
                if (res.get("country_code") or "US") == "US":
                    return float(res["latitude"]), float(res["longitude"])
            if results:
                return float(results[0]["latitude"]), float(results[0]["longitude"])
        except requests.exceptions.Timeout as exc:
            logger.warning("geocode: TIMEOUT name=%r admin1=%r: %s", name, admin1, exc)
            unreachable["hit"] = True
            return None
        except requests.exceptions.ConnectionError as exc:
            # DNS failure, egress blocked, TCP reset -- the "pod can't reach the internet" case
            logger.warning("geocode: CONNECTION_ERROR name=%r admin1=%r: %s", name, admin1, exc)
            unreachable["hit"] = True
            return None
        except requests.exceptions.HTTPError as exc:
            # provider returned 5xx (or 4xx like 429 rate limit)
            status = getattr(exc.response, "status_code", "?")
            logger.warning("geocode: HTTP_%s name=%r admin1=%r: %s", status, name, admin1, exc)
            unreachable["hit"] = True
            return None
        except Exception as exc:
            logger.warning("geocode: OTHER name=%r admin1=%r: %s", name, admin1, exc)
            unreachable["hit"] = True
            return None
        return None

    result: Optional[tuple] = None
    if city:
        result = _try(city, state_full)
    if not result and city and state_full:
        result = _try(f"{city}, {state_full}")
    if not result and postal:
        result = _try(postal)

    # ---- Cache store (always cache, incl. misses -- prevents storm) --
    with _geocode_cache_lock:
        # Cache misses shorter (5min) so a transient outage recovers fast;
        # a miss caused by an unreachable provider only 60s.
        ttl = _GEOCODE_TTL if result else (60 if unreachable["hit"] else 300)
        _GEOCODE_CACHE[cache_key] = (result, now + ttl)
        _wx_cache_evict_locked(_GEOCODE_CACHE)
    return result


def _fetch_weather(lat: float, lng: float, target_date: str) -> Optional[dict]:
    """Open-Meteo weather for a specific date: the forecast service for
    recent and near-future dates, the history (archive) service for dates
    older than 80 days or that the forecast service refuses. Raises
    WeatherHistoryUnavailable when the provider has nothing for that date;
    returns None when the provider can't be reached.

    Uses a 30-min TTL cache keyed on rounded lat/lng + date, so 100+
    concurrent DR opens for the same project/date collapse to 1
    outbound call.
    """
    cache_key = (round(lat, 2), round(lng, 2), target_date)
    now = _wx_time.time()
    with _weather_cache_lock:
        hit = _WEATHER_CACHE.get(cache_key)
        if hit is not None:
            value, expires_at = hit
            if now < expires_at:
                if value is _WX_NO_HISTORY:
                    raise WeatherHistoryUnavailable(target_date)
                return value

    # Regression 12/08/2026 (#83): the forecast service only answers for
    # about the last 3 months; older dates come from the history (archive)
    # service. Go straight there for dates older than 80 days, and fall back
    # to it when the forecast service refuses the date (HTTP 400).
    daily_params = {
        "latitude": lat, "longitude": lng,
        "daily": "temperature_2m_max,temperature_2m_min,precipitation_sum,weather_code,wind_speed_10m_max",
        "start_date": target_date, "end_date": target_date,
        "temperature_unit": "fahrenheit",
        "wind_speed_unit": "mph",
        "precipitation_unit": "inch",
        "timezone": "auto",
    }
    try:
        age_days = (date.today() - date.fromisoformat(str(target_date)[:10])).days
    except Exception:
        age_days = 0
    use_archive = age_days > _WX_ARCHIVE_AFTER_DAYS
    try:
        if not use_archive:
            r = requests.get(
                "https://api.open-meteo.com/v1/forecast",
                params={**daily_params,
                        "current": "temperature_2m,precipitation,wind_speed_10m,weather_code"},
                timeout=5,
            )
            if getattr(r, "status_code", 200) == 400 and age_days > 0:
                use_archive = True
            else:
                r.raise_for_status()
                data = r.json()
        if use_archive:
            r = requests.get(_WX_ARCHIVE_URL, params=daily_params, timeout=5)
            if getattr(r, "status_code", 200) == 400:
                data = {}
            else:
                r.raise_for_status()
                data = r.json()
            daily_probe = (data or {}).get("daily") or {}
            if not any(v is not None for k in ("temperature_2m_max", "temperature_2m_min", "weather_code")
                       for v in (daily_probe.get(k) or [])):
                logger.info("fetch_weather: no history lat=%s lng=%s date=%s", lat, lng, target_date)
                with _weather_cache_lock:
                    _WEATHER_CACHE[cache_key] = (_WX_NO_HISTORY, now + _WEATHER_TTL)
                    _wx_cache_evict_locked(_WEATHER_CACHE)
                raise WeatherHistoryUnavailable(target_date)
    except WeatherHistoryUnavailable:
        raise
    except requests.exceptions.Timeout as exc:
        logger.warning("fetch_weather: TIMEOUT lat=%s lng=%s date=%s: %s", lat, lng, target_date, exc)
        with _weather_cache_lock:
            _WEATHER_CACHE[cache_key] = (None, now + 60)  # 60s negative cache
        return None
    except requests.exceptions.ConnectionError as exc:
        logger.warning("fetch_weather: CONNECTION_ERROR lat=%s lng=%s date=%s: %s", lat, lng, target_date, exc)
        with _weather_cache_lock:
            _WEATHER_CACHE[cache_key] = (None, now + 60)
        return None
    except requests.exceptions.HTTPError as exc:
        status = getattr(exc.response, "status_code", "?")
        logger.warning("fetch_weather: HTTP_%s lat=%s lng=%s date=%s: %s", status, lat, lng, target_date, exc)
        with _weather_cache_lock:
            _WEATHER_CACHE[cache_key] = (None, now + 60)
        return None
    except Exception as exc:
        logger.warning("fetch_weather: OTHER lat=%s lng=%s date=%s: %s", lat, lng, target_date, exc)
        with _weather_cache_lock:
            _WEATHER_CACHE[cache_key] = (None, now + 60)
        return None
    cur = data.get("current", {}) or {}
    daily = data.get("daily", {}) or {}
    code_map = {
        0: "clear", 1: "mainly clear", 2: "partly cloudy", 3: "overcast",
        45: "fog", 48: "fog", 51: "drizzle", 53: "drizzle", 55: "drizzle",
        61: "light rain", 63: "rain", 65: "heavy rain",
        71: "light snow", 73: "snow", 75: "heavy snow",
        80: "showers", 81: "showers", 82: "heavy showers",
        95: "thunderstorm", 96: "thunderstorm", 99: "thunderstorm",
    }
    code = (daily.get("weather_code") or [cur.get("weather_code", 0)])[0]
    result = {
        "weather_temp_high_f": (daily.get("temperature_2m_max") or [None])[0],
        "weather_temp_low_f": (daily.get("temperature_2m_min") or [None])[0],
        "weather_conditions": code_map.get(code, "unknown"),
        "weather_precipitation_in": (daily.get("precipitation_sum") or [0])[0] or 0,
        "weather_wind_mph": (daily.get("wind_speed_10m_max") or [cur.get("wind_speed_10m")])[0],
    }
    with _weather_cache_lock:
        _WEATHER_CACHE[cache_key] = (result, now + _WEATHER_TTL)
        _wx_cache_evict_locked(_WEATHER_CACHE)
    return result


class WeatherAutofillRequest(StrictModel):
    """Optional body of the weather fill-in: the reason, needed only on a
    submitted or approved report."""
    edit_reason: Optional[str] = Field(default=None, max_length=500)


@router.post("/daily-reports/{daily_report_id}/weather-autofill", response_model=DailyReport, dependencies=[Depends(require_daily_report_writer)])
async def weather_autofill(daily_report_id: str, ctx: dict = Depends(require_tenant),
                          edit_reason: Optional[str] = None,
                          payload: Optional[WeatherAutofillRequest] = None):
    """Geocode the project's city/state, fetch Open-Meteo forecast for the
    report_date, save into the DR doc. Idempotent — re-runs overwrite.

    2026-08-XX (prod-bug-fix) -- _geocode + _fetch_weather use synchronous
    `requests.get`. Running them inline blocked the event loop for up to
    18s per call and, under concurrent DR opens on production, stacked up
    long enough for Cloudflare's origin-timeout to fire (520/522 HTML
    error page that leaked into the frontend toast). Fix:
      1. Offload both calls onto the FastAPI thread-pool so the event
         loop stays responsive.
      2. Cap the whole autofill at 12s via asyncio.wait_for -- Open-Meteo
         is usually <500ms, so anything longer is a lost cause; return
         a clean 422 the frontend can toast cleanly. (Was 504/502 before
         2026-08-26; Cloudflare intercepts ANY origin 5xx and substitutes
         its own 520 HTML page, defeating the frontend sanitizer, so all
         provider failures now use 422 to pass through Cloudflare cleanly.)
    """
    from starlette.concurrency import run_in_threadpool
    import asyncio as _asyncio
    # 2026-08-26 (concurrency hardening) -- lazy-init the async
    # coalescing lock table + outbound semaphore, once per process.
    # Cap to 20 concurrent outbound Open-Meteo calls so a big burst
    # of DR opens can never stampede the provider. The cache in
    # _geocode/_fetch_weather absorbs most of the load anyway; the
    # semaphore is a safety belt for the cold-cache case.
    global _wx_coalesce_locks_mutex, _wx_outbound_sem
    if _wx_coalesce_locks_mutex is None:
        _wx_coalesce_locks_mutex = _asyncio.Lock()
    if _wx_outbound_sem is None:
        _wx_outbound_sem = _asyncio.Semaphore(20)
    db = get_db()
    dr = await db.daily_reports.find_one(tenant_filter(ctx["tenant_id"], {"id": daily_report_id}), {"_id": 0})
    if not dr:
        raise HTTPException(404, "Daily report not found")
    # A submitted or approved report (12/08/2026): same rule as typing the
    # weather in -- the author, an admin or a project manager with a reason
    # (body or query `edit_reason`); the report keeps its status.
    locked_change = None
    if dr.get("status") in _LOCKED_DR_STATUSES:
        from services.edit_permissions import enforce_locked_report_rules
        locked_change = await enforce_locked_report_rules(
            ctx, {"daily_report_id": daily_report_id}, action="edit",
            reason=(payload.edit_reason if payload and payload.edit_reason else edit_reason),
            event_type="report", event_id=daily_report_id,
        )
    else:
        ensure_can_change_draft(ctx, dr)
    proj = await db.projects.find_one(tenant_filter(ctx["tenant_id"], {"id": dr["project_id"]}), {"_id": 0})
    if not proj:
        raise HTTPException(404, "Project not found")
    addr_parts = [proj.get("city"), proj.get("state"), proj.get("postal_code")]
    # 2026-08-XX (prod-bug-fix) -- Cloudflare intercepts ANY origin 5xx
    # and substitutes its own 520 HTML error page before the browser
    # sees the JSON, defeating the frontend toast sanitizer. Return
    # 422 (a 4xx that Cloudflare passes through) for both timeout and
    # provider-unreachable, so the axios catch on the frontend still
    # gets `{detail: "..."}` and renders our friendly toast. (Was 504
    # for timeout / 502 for unreachable before this comment.)
    #
    # 2026-08-26 (concurrency hardening) -- serialise concurrent hits
    # for the same project (coalesce key = tenant_id + project_id +
    # report_date). N simultaneous DR opens now block behind a single
    # in-flight lookup; the FIRST landing fills the cache, all others
    # read the cache and return in ~0ms.
    coalesce_key = f"{ctx['tenant_id']}:{dr['project_id']}:{dr['report_date']}"
    async with _wx_coalesce_locks_mutex:
        lock = _wx_coalesce_locks.get(coalesce_key)
        if lock is None:
            lock = _asyncio.Lock()
            _wx_coalesce_locks[coalesce_key] = lock
        # Prevent unbounded growth of the lock table
        if len(_wx_coalesce_locks) > 512:
            for stale_key in list(_wx_coalesce_locks.keys())[:128]:
                if stale_key != coalesce_key and not _wx_coalesce_locks[stale_key].locked():
                    _wx_coalesce_locks.pop(stale_key, None)

    async with lock:
        # Cache-first fast path: if a previous request in this coalesce
        # window already populated the DR (or a peer request that just
        # finished before us did), re-read and return it -- no outbound.
        dr_fresh = await db.daily_reports.find_one(
            tenant_filter(ctx["tenant_id"], {"id": daily_report_id}), {"_id": 0},
        )
        if (dr_fresh and dr_fresh.get("weather_fetched_at") and not locked_change
                and dr_fresh.get("weather_source") != "manual"):
            _fetched_at_raw = dr_fresh["weather_fetched_at"]
            try:
                _fetched_at = _fetched_at_raw if isinstance(_fetched_at_raw, datetime) else datetime.fromisoformat(
                    str(_fetched_at_raw).replace("Z", "+00:00"),
                )
                if _fetched_at.tzinfo is None:
                    _fetched_at = _fetched_at.replace(tzinfo=timezone.utc)
                # Consider fresh if <5min old (matches the 30-min weather
                # cache but with a smaller re-read window so refresh
                # button still feels responsive)
                if (utc_now() - _fetched_at).total_seconds() < 300:
                    return DailyReport(**dr_fresh)
            except Exception:
                pass

        # Day-1 audit #21/#62 (2026-10-25): every provider failure below
        # is a 422 with a plain message saying what to do next -- never a
        # 5xx (Cloudflare swaps any 5xx for its own HTML error page). The
        # broad `except Exception` arms catch anything unexpected from the
        # helper threads (bad provider data, a bug) for the same reason.
        # (Wording keeps the words "slow" / "unreachable" / "provider" that
        # the existing live-server tests in test_weather_autofill_no_5xx.py
        # look for.)
        _wx_slow_msg = (
            "The weather service is slow to answer right now. "
            "Try again in a few minutes, or type the weather in by hand."
        )
        _wx_retry_msg = (
            "The weather service is unreachable right now. "
            "Try again in a few minutes, or type the weather in by hand."
        )
        async with _wx_outbound_sem:
            if not any(addr_parts):
                raise HTTPException(
                    422,
                    "This project has no city or state, so weather can't be filled in "
                    "automatically. Add them to the project, or type the weather in by hand.",
                )
            try:
                coords = await _asyncio.wait_for(
                    run_in_threadpool(
                        _geocode, proj.get("city"), proj.get("state"), proj.get("postal_code"),
                    ),
                    timeout=6.0,
                )
            except _asyncio.TimeoutError:
                raise HTTPException(422, _wx_slow_msg)
            except Exception:
                logger.warning("weather_autofill: geocode crashed dr=%s", daily_report_id, exc_info=True)
                raise HTTPException(422, _wx_retry_msg)
            if not coords:
                # Either the location lookup service is unreachable or it
                # did not recognise the project's city/state -- the
                # message covers both without blaming the address.
                raise HTTPException(
                    422,
                    "The weather provider couldn't find this project's location right now. Try again "
                    "in a few minutes, or type the weather in by hand. If it keeps happening, check "
                    "the project's city and state.",
                )
            try:
                weather = await _asyncio.wait_for(
                    run_in_threadpool(_fetch_weather, coords[0], coords[1], dr["report_date"]),
                    timeout=6.0,
                )
            except _asyncio.TimeoutError:
                raise HTTPException(422, _wx_slow_msg)
            except WeatherHistoryUnavailable:
                raise HTTPException(
                    422,
                    "Weather history isn't available for this date. Type the weather in by hand.",
                )
            except Exception:
                logger.warning("weather_autofill: fetch crashed dr=%s", daily_report_id, exc_info=True)
                raise HTTPException(422, _wx_retry_msg)
            if not weather:
                raise HTTPException(422, _wx_retry_msg)
        weather["weather_fetched_at"] = utc_now().isoformat()
        weather["weather_source"] = "auto"
        await db.daily_reports.update_one(
            tenant_filter(ctx["tenant_id"], {"id": daily_report_id}), {"$set": weather},
        )
        after = await db.daily_reports.find_one(tenant_filter(ctx["tenant_id"], {"id": daily_report_id}), {"_id": 0})
        if locked_change:
            await _record_report_change(ctx, locked_change, daily_report_id, dr_fresh or dr, after)
            after = await db.daily_reports.find_one(
                tenant_filter(ctx["tenant_id"], {"id": daily_report_id}), {"_id": 0})
        return DailyReport(**after)



# ============================================================
# Crew presence (per-trade headcount + hours/person)
# ============================================================
@router.get("/daily-reports/{daily_report_id}/presence", response_model=list[DailyPresence])
async def list_presence(daily_report_id: str, ctx: dict = Depends(require_tenant)):
    db = get_db()
    dr = await db.daily_reports.find_one(tenant_filter(ctx["tenant_id"], {"id": daily_report_id}), {"_id": 0, "id": 1})
    if not dr:
        raise HTTPException(404, "Daily report not found")
    docs = await db.daily_presence.find(
        tenant_filter(ctx["tenant_id"], {"daily_report_id": daily_report_id}), {"_id": 0},
    ).sort("trade", 1).to_list(200)
    return [DailyPresence(**d) for d in docs]


def _clean_worker_names(names, headcount=None) -> list:
    """Trim each name, drop blanks, cap the length. Never refuses a save
    (offline saves must always go through), so odd input is tidied, not
    rejected: a single text value is split on commas, semicolons or line
    breaks, and anything that is not text or a number is dropped (invisible
    formatting characters too). When the crew has a
    worker count, extra names beyond it are dropped so the names always
    match the workers."""
    if names is None:
        return []
    if isinstance(names, str):
        names = re.split(r"[,;\n]+", names)
    elif not isinstance(names, (list, tuple)):
        return []
    out = []
    for n in names:
        if isinstance(n, bool) or not isinstance(n, (str, int, float)):
            continue
        if isinstance(n, float) and (n != n or n in (float("inf"), float("-inf"))):
            continue
        n = "".join(ch for ch in str(n) if unicodedata.category(ch) != "Cf")
        n = " ".join(n.split())[:100]
        if n:
            out.append(n)
    try:
        hc = int(float(headcount or 0))
    except (TypeError, ValueError):
        hc = 0
    if hc > 0:
        out = out[:hc]
    return out[:500]


def _check_crew_size(headcount=None, hours_per_person=None) -> None:
    """Refuse a negative worker count or negative hours (they make negative
    man-hours on the report and payroll). A last guard only: the crew models
    (models._CrewHoursFields, services/crew_hours.parse_workers) already
    refuse a worker count below 1 when one is sent, and create_presence
    refuses a new crew with fewer than 1 worker. An edit that does not send
    the worker count leaves an older 0-worker row as it is."""
    if headcount is not None and headcount < 0:
        raise HTTPException(422, "The number of workers can't be negative.")
    if hours_per_person is not None:
        hp = float(hours_per_person)
        if hp != hp or hp in (float("inf"), float("-inf")):
            raise HTTPException(422, "Hours each must be a number.")
        if hp < 0:
            raise HTTPException(422, "Hours each can't be negative.")


def _presence_doc_with_derived(doc: dict) -> dict:
    """Bucket C3b Phase 3 — sub_name/company_name reconciliation +
    total_hours computation. Done both at create and patch so the
    aggregate views can sum total_hours directly without re-multiplying."""
    sub_name = doc.get("sub_name")
    if sub_name and not doc.get("company_name"):
        doc["company_name"] = sub_name
    elif doc.get("company_name") and not sub_name:
        doc["sub_name"] = doc["company_name"]
    # 12/09/2026: a crew whose workers worked different hours keeps its
    # rows; headcount / hours_per_person are worked out from them so older
    # readers still add up (services/crew_hours.py).
    from services.crew_hours import derived_from_groups
    if doc.get("hour_groups"):
        doc.update(derived_from_groups(doc["hour_groups"]))
        # One name per worker, capped at the crew's (derived) worker count.
        doc["worker_names"] = _clean_worker_names(doc.get("worker_names"), doc.get("headcount"))
        return doc
    doc["hour_groups"] = None
    doc["worker_names"] = _clean_worker_names(doc.get("worker_names"), doc.get("headcount"))
    headcount = float(doc.get("headcount") or 0)
    hours = float(doc.get("hours_per_person") or 0)
    doc["total_hours"] = round(headcount * hours, 2)
    return doc


async def _after_presence_change(ctx: dict, daily_report_id: str, task_ids, project_id) -> None:
    """See services.schedule_feedback.after_presence_change."""
    from services.schedule_feedback import after_presence_change
    await after_presence_change(get_db(), ctx["tenant_id"], daily_report_id, task_ids, project_id,
                                actor_id=ctx["user"]["id"], request_id=ctx["request_id"])


@router.post("/daily-reports/{daily_report_id}/presence", response_model=DailyPresence, dependencies=[Depends(require_daily_report_writer)])
async def create_presence(daily_report_id: str, payload: DailyPresenceCreate, ctx: dict = Depends(require_tenant)):
    db = get_db()
    dr = await db.daily_reports.find_one(tenant_filter(ctx["tenant_id"], {"id": daily_report_id}), {"_id": 0})
    if not dr:
        raise HTTPException(404, "Daily report not found")
    # Shared by three routes (one takes the report id from the body), so
    # check the report's project here too. Answers are cached per request.
    await check_project_access(ctx, dr.get("project_id"), write=True)
    if payload.daily_report_id != daily_report_id:
        raise HTTPException(400, "daily_report_id mismatch")
    # Crew sign-ins on a submitted or approved report (12/08/2026): since
    # 12/09/2026 any role that may write daily reports, with a reason; the
    # report keeps its status. See
    # services/edit_permissions.enforce_locked_report_rules.
    from services.edit_permissions import enforce_locked_report_rules, record_locked_change
    locked_change = await enforce_locked_report_rules(
        ctx, {"daily_report_id": daily_report_id}, action="add",
        reason=payload.add_reason, event_type="presence",
    )
    if not locked_change:
        ensure_can_change_draft(ctx, dr)
    _check_crew_size(payload.headcount, payload.hours_per_person)
    doc = payload.model_dump(mode="json")
    doc.pop("add_reason", None)
    # Workers at least 1 (the default 0 is never checked by the model).
    if not doc.get("hour_groups") and int(doc.get("headcount") or 0) < 1:
        from services.crew_hours import WORKERS_AT_LEAST_ONE
        raise HTTPException(422, WORKERS_AT_LEAST_ONE)
    if not str(doc.get("trade") or "").strip():
        raise HTTPException(422, "Please enter the trade.")
    doc.update({
        "id": gen_id(), "tenant_id": ctx["tenant_id"],
        # Bucket C3b Phase 3 — denormalize project_id so the new
        # (tenant, project, *) indexes work for cross-DR aggregations.
        "project_id": dr.get("project_id"),
        "created_by": ctx["user"]["id"], "created_at": utc_now().isoformat(),
    })
    doc = _presence_doc_with_derived(doc)
    await db.daily_presence.insert_one(doc.copy())
    # Bucket C3b Phase 5 — audit every presence mutation so the federal
    # contract trail captures who logged crew, when, and at what counts.
    await write_audit(
        tenant_id=ctx["tenant_id"], table_name="daily_presence", op="INSERT",
        record_id=doc["id"], before=None, after=doc,
        actor_id=ctx["user"]["id"], request_id=ctx["request_id"],
    )
    await record_locked_change(ctx, locked_change, collection="daily_presence",
                               record_id=doc["id"], action="add", after=doc)
    # Bucket H Phase 5 -- presence-actualized capacity flip (pulled
    # forward from Phase 4 deferral #7). What actually showed up on
    # site is the source of truth for committed_headcount + computed_
    # from on the matching crew's capacity row for this date. Picks a
    # representative crew (home_project_id match > general pool >
    # first-trade-match); no-op if no crew matches. Locked-flip
    # happens on DR submit -- this write keeps the row mutable so
    # presence corrections during the day still go through.
    try:
        from datetime import date as _date
        from services.resource_leveling import actualize_capacity_from_presence
        from audit import write_audit as _wa
        dr_date_str = dr.get("report_date")
        if dr_date_str and doc.get("trade") and (doc.get("headcount") or 0) > 0:
            dr_date_parsed = _date.fromisoformat(str(dr_date_str)[:10])
            actual_res = await actualize_capacity_from_presence(
                tenant_id=ctx["tenant_id"],
                project_id=dr.get("project_id"),
                presence_date=dr_date_parsed,
                trade=doc["trade"],
                headcount=int(doc["headcount"]),
                company_name=doc.get("company_name"),
                locked=False,
                actor_id=ctx["user"]["id"],
            )
            if actual_res.get("updated_count"):
                await _wa(
                    tenant_id=ctx["tenant_id"], table_name="crew_capacity",
                    op="CAPACITY_ACTUALIZED_FROM_PRESENCE",
                    record_id=actual_res.get("picked_crew_id") or doc["id"],
                    before=actual_res.get("before"),
                    after={
                        **(actual_res.get("after") or {}),
                        "source_presence_id": doc["id"],
                        "source_daily_report_id": daily_report_id,
                        "trade": doc["trade"],
                        "actualized_headcount": int(doc["headcount"]),
                    },
                    actor_id=ctx["user"]["id"], request_id=ctx["request_id"],
                )
    except Exception:
        # Don't fail the presence write if the actualization hook hiccups.
        # The next leveling recompute will re-derive from default.
        pass
    await _after_presence_change(ctx, daily_report_id, [doc.get("schedule_activity_id")],
                                 dr.get("project_id"))
    return DailyPresence(**doc)


# Followup-fix 5 (2026-05-07): URL alias under the /daily-presence
# path to match the PATCH/DELETE convention. Also lets a top-level
# POST /daily-presence (with daily_report_id in the body) work for
# legacy/older frontend builds. Both routes delegate to create_presence
# above so the audit + denormalization + total_hours derivation stay
# in one place. User reported 404 on this surface; URL-source confusion
# across deploy versions was the most likely cause.
@router.post("/daily-reports/{daily_report_id}/daily-presence", response_model=DailyPresence, dependencies=[Depends(require_daily_report_writer)])
async def create_presence_alias(
    daily_report_id: str, payload: DailyPresenceCreate,
    ctx: dict = Depends(require_tenant),
):
    return await create_presence(daily_report_id, payload, ctx)


@router.post("/daily-presence", response_model=DailyPresence, dependencies=[Depends(require_daily_report_writer)])
async def create_presence_toplevel(
    payload: DailyPresenceCreate, ctx: dict = Depends(require_tenant),
):
    if not payload.daily_report_id:
        raise HTTPException(400, "daily_report_id required in body for top-level POST /daily-presence")
    # The report id is in the body here, so the route-level check cannot
    # see it: check the report's project explicitly (403 on a save).
    await check_record_access(ctx, "daily_report", payload.daily_report_id, write=True)
    return await create_presence(payload.daily_report_id, payload, ctx)


@router.patch("/daily-presence/{presence_id}", response_model=DailyPresence, dependencies=[Depends(require_daily_report_writer)])
async def patch_presence(presence_id: str, payload: DailyPresenceUpdate, ctx: dict = Depends(require_tenant)):
    db = get_db()
    doc = await db.daily_presence.find_one(tenant_filter(ctx["tenant_id"], {"id": presence_id}), {"_id": 0})
    if not doc:
        raise HTTPException(404, "Presence row not found")
    dr = await db.daily_reports.find_one(tenant_filter(ctx["tenant_id"], {"id": doc["daily_report_id"]}), {"_id": 0, "status": 1, "project_id": 1, "prepared_by": 1, "created_by": 1})
    raw = payload.model_dump(mode="json", exclude_unset=True)
    edit_reason = raw.pop("edit_reason", None)
    alt_reason = raw.pop("reason", None)
    edit_reason = edit_reason or alt_reason
    if dr:
        # The crew row's report must be on a project the caller may change.
        await check_project_access(ctx, dr.get("project_id"), write=True)
    from services.edit_permissions import enforce_locked_report_rules, record_locked_change
    locked_change = await enforce_locked_report_rules(
        ctx, doc, action="edit", reason=edit_reason,
        event_type="presence", event_id=presence_id,
    )
    if not locked_change:
        ensure_can_change_draft(ctx, dr)
    updates = {k: v for k, v in raw.items() if v is not None}
    # The crew edit sheet (12/09/2026) clears the notes by sending null.
    if "notes" in raw and raw["notes"] is None:
        updates["notes"] = None
    # Workers (whole number >= 1) and hours (0-24) are checked by the model
    # with plain messages (models._CrewHoursFields).
    if updates.get("trade") is not None and not str(updates["trade"]).strip():
        raise HTTPException(422, "Please enter the trade.")
    _check_crew_size(updates.get("headcount"), updates.get("hours_per_person"))
    # 12/09/2026, crews whose workers worked different hours:
    #   - hour_groups given: the rows decide workers, hours and total;
    #   - workers / hours (or hour_groups: null) without rows: a simple
    #     "workers x hours each" crew again, so the rows are cleared.
    from services.crew_hours import derived_from_groups
    if updates.get("hour_groups"):
        updates.update(derived_from_groups(updates["hour_groups"]))
    elif ("hour_groups" in raw or "headcount" in updates
          or "hours_per_person" in updates):
        updates.pop("hour_groups", None)
        if doc.get("hour_groups") or "hour_groups" in raw:
            updates["hour_groups"] = None
        if "headcount" in updates or "hours_per_person" in updates:
            new_hc = updates.get("headcount", doc.get("headcount") or 0)
            new_hp = updates.get("hours_per_person", doc.get("hours_per_person") or 0)
            updates["total_hours"] = round(float(new_hc) * float(new_hp), 2)
        # Only the rows cleared: the crew keeps its real total (12/10/2026;
        # workers x the rounded average would change 20.6 h to 20.61 h).
    # Worker names. Done after the hour rows so a mixed crew's worked-out
    # worker count is the one the names are capped to.
    if "worker_names" in updates and not isinstance(updates["worker_names"], (list, tuple, str)):
        # A value that isn't a list or text can't be names: leave the saved
        # names alone rather than wiping them (the save still goes through).
        updates.pop("worker_names")
    if "worker_names" in updates or ("headcount" in updates and doc.get("worker_names")):
        # Names follow the worker count: lowering the count drops the extra
        # names, so the sign-in sheet never lists more people than worked.
        updates["worker_names"] = _clean_worker_names(
            updates.get("worker_names", doc.get("worker_names")),
            updates.get("headcount", doc.get("headcount")))
    if updates:
        # Backfill project_id if missing on legacy rows.
        if not doc.get("project_id") and dr and dr.get("project_id"):
            updates["project_id"] = dr["project_id"]
        # Mirror sub_name/company_name when one is patched.
        if "sub_name" in updates and "company_name" not in updates:
            updates["company_name"] = updates["sub_name"]
        elif "company_name" in updates and "sub_name" not in updates:
            updates["sub_name"] = updates["company_name"]
        await db.daily_presence.update_one(tenant_filter(ctx["tenant_id"], {"id": presence_id}), {"$set": updates})
    after = await db.daily_presence.find_one(tenant_filter(ctx["tenant_id"], {"id": presence_id}), {"_id": 0})
    # Bucket C3b Phase 5 — audit on every PATCH, even no-op (so the chain
    # records that someone hit the endpoint), but include a meaningful
    # diff via before/after.
    await write_audit(
        tenant_id=ctx["tenant_id"], table_name="daily_presence", op="UPDATE",
        record_id=presence_id, before=doc, after=after,
        actor_id=ctx["user"]["id"], request_id=ctx["request_id"],
    )
    if updates:
        await record_locked_change(ctx, locked_change, collection="daily_presence",
                                   record_id=presence_id, action="edit",
                                   before=doc, after=after)
        after = await db.daily_presence.find_one(
            tenant_filter(ctx["tenant_id"], {"id": presence_id}), {"_id": 0})
    # Old and new activity both re-sync (the crew row may have moved).
    await _after_presence_change(
        ctx, doc["daily_report_id"],
        [doc.get("schedule_activity_id"), (after or {}).get("schedule_activity_id")],
        (dr or {}).get("project_id") or doc.get("project_id"),
    )
    return DailyPresence(**after)


@router.delete("/daily-presence/{presence_id}", dependencies=[Depends(require_daily_report_writer)])
async def delete_presence(presence_id: str, ctx: dict = Depends(require_tenant),
                          reason: Optional[str] = None,
                          edit_reason: Optional[str] = None):
    db = get_db()
    doc = await db.daily_presence.find_one(tenant_filter(ctx["tenant_id"], {"id": presence_id}), {"_id": 0})
    if not doc:
        raise HTTPException(404, "Presence row not found")
    dr = await db.daily_reports.find_one(tenant_filter(ctx["tenant_id"], {"id": doc["daily_report_id"]}), {"_id": 0, "status": 1, "project_id": 1, "prepared_by": 1, "created_by": 1})
    # A submitted or approved report: the author, an admin or a project
    # manager, with a reason (query `reason` or `edit_reason`).
    from services.edit_permissions import enforce_locked_report_rules, record_locked_change
    locked_change = await enforce_locked_report_rules(
        ctx, doc, action="delete", reason=edit_reason or reason,
        event_type="presence", event_id=presence_id,
    )
    if not locked_change:
        ensure_can_change_draft(ctx, dr)
    await db.daily_presence.delete_one(tenant_filter(ctx["tenant_id"], {"id": presence_id}))
    await record_locked_change(ctx, locked_change, collection="daily_presence",
                               record_id=presence_id, action="delete", before=doc)
    await _after_presence_change(ctx, doc["daily_report_id"], [doc.get("schedule_activity_id")],
                                 (dr or {}).get("project_id") or doc.get("project_id"))
    # Bucket C3b Phase 5 — audit the hard-delete (presence has no soft
    # delete; deletion erases the row, so the audit is the only trail).
    await write_audit(
        tenant_id=ctx["tenant_id"], table_name="daily_presence", op="DELETE",
        record_id=presence_id, before=doc, after=None,
        actor_id=ctx["user"]["id"], request_id=ctx["request_id"],
    )
    return {"ok": True}


# ============================================================
# Unplanned activity creation from the field (super)
# ============================================================
@router.post("/daily-reports/{daily_report_id}/unplanned-activity", dependencies=[Depends(require_daily_report_writer)])
async def create_unplanned_activity(daily_report_id: str, payload: UnplannedActivityCreate, ctx: dict = Depends(require_tenant)):
    """Field super creates a task NOT in the master schedule — the platform
    records it with `created_in_field=true` and `requires_pm_review=true`
    so the PM can review/promote/merge into the master schedule. The new
    task is automatically added to the DR grid."""
    db = get_db()
    dr = await db.daily_reports.find_one(tenant_filter(ctx["tenant_id"], {"id": daily_report_id}), {"_id": 0})
    if not dr:
        raise HTTPException(404, "Daily report not found")
    ensure_can_change_draft(ctx, dr)
    # Addition 5 (2026-05-12) -- "add to locked DR" flow. The prior
    # 409 reject on submitted DRs is replaced with the tiered add
    # policy. Unplanned activities can now be added to locked DRs
    # with an add_reason (or admin/PM directly).
    from services.edit_permissions import enforce_locked_dr_add_policy
    _dr, is_locked_add = await enforce_locked_dr_add_policy(
        ctx=ctx, daily_report_id=daily_report_id,
        add_reason=payload.add_reason, event_type="activity",
    )

    # Next unused field-work code in this project (FW-0001, FW-0002, ...).
    # Reserved through a per-project counter, so it is unique even when two
    # activities are created at the same moment (2026-11-16).
    from services.field_activity_codes import next_field_activity_code
    activity_code = await next_field_activity_code(db, ctx["tenant_id"], dr["project_id"])

    today_iso = dr["report_date"]
    dur = float(payload.duration_days or 1)
    finish = (date.fromisoformat(today_iso) + timedelta(days=int(dur))).isoformat()
    task_doc = {
        "id": gen_id(),
        "tenant_id": ctx["tenant_id"],
        "project_id": dr["project_id"],
        "activity_code": activity_code,
        "description": payload.description,
        "wbs": None,
        "trade_code": payload.trade_code,
        "location_id": payload.location_id,
        "crew_id": payload.crew_id,
        # Created at 0% with no actual start: not started yet, matching the
        # report card (which shows not started until progress is logged).
        "status": "not_started",
        "planned_start": today_iso,
        "planned_finish": finish,
        "duration_days": dur,
        "budgeted_hours": None,
        "actual_hours": 0,
        "budgeted_quantity": None,
        "actual_quantity": 0,
        "quantity_unit": None,
        "pct_complete": 0,
        "prev_pct_complete": 0,
        "is_milestone": False,
        "is_critical_path": False,
        # Unplanned work stays on daily reports: never in the look-ahead.
        "lookahead_status": "not_in_window",
        "predecessors": [],
        "created_in_field": True,
        "requires_pm_review": True,
        "created_from_daily_report_id": daily_report_id,
        "created_at": utc_now().isoformat(),
        "created_by": ctx["user"]["id"],
    }
    await db.tasks.insert_one(task_doc.copy())

    # Also push it to the DR grid
    pos_max = await db.daily_report_activities.find({"daily_report_id": daily_report_id}, {"position": 1}).sort("position", -1).limit(1).to_list(1)
    next_pos = (pos_max[0]["position"] + 1) if pos_max else 0
    loc_name = None
    if payload.location_id:
        loc = await db.locations.find_one(tenant_filter(ctx["tenant_id"], {"id": payload.location_id}), {"_id": 0, "name": 1})
        if loc:
            loc_name = loc["name"]
    target_size = 0
    if payload.crew_id:
        crew = await db.crews.find_one(tenant_filter(ctx["tenant_id"], {"id": payload.crew_id}), {"_id": 0, "target_size": 1})
        if crew:
            target_size = int(crew.get("target_size") or 0)
    row = {
        "id": gen_id(),
        "daily_report_id": daily_report_id,
        "schedule_activity_id": task_doc["id"],
        "position": next_pos,
        "pct_complete_start_of_day": 0,
        "pct_complete_end_of_day": 0,
        "crew_count": target_size,
        "crew_id": payload.crew_id,
        "hours_worked": 0,
        "delay_minutes": 0,
        "delay_reason": None,
        "weather_impact_minutes": 0,
        "notes": payload.notes,
        "status_at_end_of_day": "not_started",
        "activity_code": activity_code,
        "activity_description": payload.description,
        "location_name": loc_name,
        "trade_code": payload.trade_code,
    }
    await db.daily_report_activities.insert_one(row.copy())
    await write_audit(
        tenant_id=ctx["tenant_id"], table_name="tasks", op="INSERT",
        record_id=task_doc["id"], before=None, after=task_doc,
        actor_id=ctx["user"]["id"], request_id=ctx["request_id"],
    )
    if is_locked_add:
        from services.edit_permissions import stamp_add_metadata
        # Stamp BOTH the task row (so PM review surfaces "added post-
        # submit") AND the grid row (so the DR's audit chain mirrors it).
        await stamp_add_metadata(
            db=db, collection="tasks", record_id=task_doc["id"],
            tenant_id=ctx["tenant_id"], actor_id=ctx["user"]["id"],
            add_reason=payload.add_reason or "", after=task_doc,
            request_id=ctx["request_id"],
        )
        await stamp_add_metadata(
            db=db, collection="daily_report_activities", record_id=row["id"],
            tenant_id=ctx["tenant_id"], actor_id=ctx["user"]["id"],
            add_reason=payload.add_reason or "", after=row,
            request_id=ctx["request_id"],
        )
    # Unplanned work is not tied into the schedule logic, so no logic
    # proposal is created for it (2026-11-18).
    return {"task": {k: v for k, v in task_doc.items() if k != "_id"},
            "grid_row": row}


# ============================================================
# Approve daily report (PM/admin)
# ============================================================
@router.post("/daily-reports/{daily_report_id}/approve", response_model=DailyReport)
async def approve_daily_report(daily_report_id: str, ctx: dict = Depends(require_tenant)):
    role = (ctx["user"].get("role") or "").lower()
    if role not in ("admin", "pm"):
        raise HTTPException(403, "Only an admin or a project manager can approve daily reports.")
    db = get_db()
    before = await db.daily_reports.find_one(tenant_filter(ctx["tenant_id"], {"id": daily_report_id}), {"_id": 0})
    if not before:
        raise HTTPException(404, "Daily report not found")
    if before.get("status") == "approved":
        raise HTTPException(409, "This report is already approved.")
    if before.get("status") != "submitted":
        raise HTTPException(409, "Daily report must be submitted before approval")
    updates = {
        "status": "approved",
        "approved_by": ctx["user"]["id"],
        "approved_at": utc_now().isoformat(),
    }
    # Regression 12/08/2026 (#11): only a report that is still submitted is
    # approved, so two approvals sent at once can't both succeed.
    res = await db.daily_reports.update_one(
        tenant_filter(ctx["tenant_id"], {"id": daily_report_id, "status": "submitted"}),
        {"$set": updates},
    )
    if not res.matched_count:
        now_doc = await db.daily_reports.find_one(
            tenant_filter(ctx["tenant_id"], {"id": daily_report_id}), {"_id": 0, "status": 1})
        if now_doc and now_doc.get("status") == "approved":
            raise HTTPException(409, "This report is already approved.")
        raise HTTPException(409, "Daily report must be submitted before approval")
    await _refresh_actuals_after_report_lock(ctx, before.get("project_id"), daily_report_id)
    after = await db.daily_reports.find_one(tenant_filter(ctx["tenant_id"], {"id": daily_report_id}), {"_id": 0})
    await write_audit(
        tenant_id=ctx["tenant_id"], table_name="daily_reports", op="UPDATE",
        record_id=daily_report_id, before=before, after=after,
        actor_id=ctx["user"]["id"], request_id=ctx["request_id"],
    )
    return DailyReport(**after)


# ============================================================
# CONTEXT BUNDLE — single round-trip for the page rebuild + copilot
# ============================================================
async def _user_label_map(db, tenant_id: str, ids: list[str]) -> dict:
    ids = [i for i in ids if i]
    if not ids:
        return {}
    docs = await db.users.find({"id": {"$in": list(set(ids))}}, {"_id": 0, "id": 1, "full_name": 1, "first_name": 1, "last_name": 1, "email": 1}).to_list(len(ids))
    out = {}
    for d in docs:
        nm = ((d.get("full_name") or "").strip()
              or " ".join([p for p in [d.get("first_name"), d.get("last_name")] if p]).strip()
              or d.get("email") or d["id"][:8])
        out[d["id"]] = nm
    return out


# Audit entry fields sent in the /context bundle (what the DR Audit trail
# panel renders, plus id/record_id for keys).
CONTEXT_AUDIT_FIELDS = {"_id": 0, "id": 1, "op": 1, "table_name": 1,
                        "record_id": 1, "actor_id": 1, "created_at": 1}


@router.get("/daily-reports/{daily_report_id}/context")
async def daily_report_context(daily_report_id: str, ctx: dict = Depends(require_tenant)):
    """Single-shot bundle for DailyReports.jsx + copilot:
       - report
       - project (incl. project_type)
       - grid (activities)
       - presence rows
       - photos / voice annotations / delays / safety / qc / rfis / deliveries
         filtered to this DR (or to this date for deliveries)
       - audit log entries
       - user labels (for prepared/submitted/approved by)
    """
    db = get_db()
    dr = await db.daily_reports.find_one(tenant_filter(ctx["tenant_id"], {"id": daily_report_id}), {"_id": 0})
    if not dr:
        raise HTTPException(404, "Daily report not found")
    project_id = dr["project_id"]
    proj = await db.projects.find_one(tenant_filter(ctx["tenant_id"], {"id": project_id}), {"_id": 0}) or {}

    grid = await db.daily_report_activities.find({"daily_report_id": daily_report_id}, {"_id": 0}).sort("position", 1).to_list(500)
    grid_task_ids = [r["schedule_activity_id"] for r in grid if r.get("schedule_activity_id")]
    # Features F2/F3/F4 (2026-05-18) -- stamp the DR Activity Grid view
    # fields (work_category, open_blocker_count, auto_status) onto each
    # row alongside the pre-existing task_updated_at optimistic-lock
    # token. Single $in query. METADATA / VIEW ONLY.
    await _enrich_grid_rows(db, ctx["tenant_id"], grid)
    await _stamp_progress_limits(db, ctx["tenant_id"], dr, grid)

    # Bucket C3a Phase 3 — pre-populate constraint_type +
    # constraint_reference for any row that has no constraint set yet,
    # using the most recent open gating_entity that gates the row's
    # task. Persisted (idempotent) so a manual override sticks across
    # reads. Skipped on submitted/approved DRs — those are locked.
    if grid_task_ids and dr.get("status") == "draft":
        # Map type → expected constraint_type so the auto-fill picks the
        # right vocabulary value.
        TYPE_TO_CONSTRAINT = {
            "rfi": "awaiting_rfi_response",
            "submittal": "awaiting_submittal_return",
            "field_issue": "awaiting_predecessor_completion",
            "bulletin": "awaiting_bulletin_approval",
            "coordination_request": "awaiting_predecessor_completion",
        }
        OPEN_STATES = ["draft", "submitted", "open", "under_review", "awaiting_clarification"]
        # Single $in across the union of task IDs.
        gates = await db.gating_entities.find(
            tenant_filter(ctx["tenant_id"], {
                "gates_task_ids": {"$in": grid_task_ids},
                "status": {"$in": OPEN_STATES},
            }),
            {"_id": 0, "id": 1, "entity_type": 1, "gates_task_ids": 1, "submitted_at": 1},
        ).sort("submitted_at", -1).to_list(500)
        # Build {task_id → first (most-recent) open gate}.
        first_gate: dict[str, dict] = {}
        for g in gates:
            for tid in (g.get("gates_task_ids") or []):
                if tid in grid_task_ids and tid not in first_gate:
                    first_gate[tid] = g
        now_iso = utc_now().isoformat()
        for r in grid:
            tid = r.get("schedule_activity_id")
            if not tid or r.get("constraint_type"):
                continue  # already has a constraint (auto-filled or user-set)
            g = first_gate.get(tid)
            if not g:
                continue
            ctype = TYPE_TO_CONSTRAINT.get(g["entity_type"])
            if not ctype:
                continue
            await db.daily_report_activities.update_one(
                {"id": r["id"]},
                {"$set": {
                    "constraint_type": ctype,
                    "constraint_reference_entity_type": g["entity_type"],
                    "constraint_reference_entity_id": g["id"],
                    "constraint_auto_filled": True,
                    "last_sync_at": now_iso,
                }},
            )
            # Reflect in the response so the frontend sees it on this read.
            r["constraint_type"] = ctype
            r["constraint_reference_entity_type"] = g["entity_type"]
            r["constraint_reference_entity_id"] = g["id"]
            r["constraint_auto_filled"] = True
    presence = await db.daily_presence.find(tenant_filter(ctx["tenant_id"], {"daily_report_id": daily_report_id}), {"_id": 0}).sort("trade", 1).to_list(200)
    photos = await db.photos.find(tenant_filter(ctx["tenant_id"], {"daily_report_id": daily_report_id}), {"_id": 0}).sort("captured_at", -1).to_list(200)
    # QA 12/11/2026 (M4 follow-up): the page lists at most 200 photos;
    # photos_total carries the true count so a screen can say how many
    # more there are. Counted only when the list is full.
    photos_total = len(photos)
    if photos_total >= 200:
        photos_total = await db.photos.count_documents(
            tenant_filter(ctx["tenant_id"], {"daily_report_id": daily_report_id}))

    voice = await db.voice_annotations.find(
        tenant_filter(ctx["tenant_id"], {"linked_entity_type": "daily_report", "linked_entity_id": daily_report_id}), {"_id": 0},
    ).sort("created_at", -1).to_list(200)

    # Bug 2026-05: panel queries must exclude soft-deleted leftovers
    # (legacy /crud/{entity}/{id} DELETE set status='deleted' before the
    # hard-delete fix). RFIs are still soft-delete by design (FK refs),
    # so the filter stays load-bearing for them.
    not_deleted = {"status": {"$ne": "deleted"}}
    delays = await db.delays.find(tenant_filter(ctx["tenant_id"], {"daily_report_id": daily_report_id, **not_deleted}), {"_id": 0}).sort("reported_at", -1).to_list(200)
    safety = await db.safety_events.find(tenant_filter(ctx["tenant_id"], {"daily_report_id": daily_report_id, **not_deleted}), {"_id": 0}).sort("reported_at", -1).to_list(200)
    qc = await db.qc_issues.find(tenant_filter(ctx["tenant_id"], {"daily_report_id": daily_report_id, **not_deleted}), {"_id": 0}).sort("reported_at", -1).to_list(200)
    rfis = await db.rfis.find(tenant_filter(ctx["tenant_id"], {"daily_report_id": daily_report_id, **not_deleted}), {"_id": 0}).sort("date_initiated", -1).to_list(100)
    # Deleted deliveries are soft-deleted (status "deleted"); leave them out.
    deliveries = await db.deliveries.find(
        tenant_filter(ctx["tenant_id"], {"project_id": project_id, "delivery_date": dr["report_date"], **not_deleted}), {"_id": 0},
    ).sort("delivery_date", -1).to_list(100)

    # The Audit trail panel only shows time, op, table and who -- it never
    # reads before/after. Sending full before/after report copies made
    # this key most of the bundle's size, so only the fields the panel
    # uses go out. Same 100-row cap as before (the panel's count chip
    # shows rows.length).
    audit_log = await db.audit_log.find(
        tenant_filter(ctx["tenant_id"], {"$or": [
            {"table_name": "daily_reports", "record_id": daily_report_id},
            {"table_name": "daily_presence", "record_id": {"$in": [p["id"] for p in presence]}} if presence else {"_unused": True},
        ]}), CONTEXT_AUDIT_FIELDS,
    ).sort("created_at", -1).limit(100).to_list(100)

    # Bucket D Task 2 -- enrich every supplement row with its parent
    # DR's report_date so the panel SupplementBadge can render
    # "SUPP→YYYY-MM-DD" without a per-row fetch. Single $in query
    # across all event collections.
    parent_dr_ids: set[str] = set()
    for coll_rows in (delays, safety, qc, rfis, deliveries, photos, presence, grid):
        for r in coll_rows:
            if r.get("is_supplement") and r.get("parent_daily_report_id"):
                parent_dr_ids.add(r["parent_daily_report_id"])
    parent_dr_dates: dict[str, str] = {}
    if parent_dr_ids:
        parent_drs = await db.daily_reports.find(
            tenant_filter(ctx["tenant_id"], {"id": {"$in": list(parent_dr_ids)}}),
            {"_id": 0, "id": 1, "report_date": 1},
        ).to_list(length=None)
        parent_dr_dates = {d["id"]: d["report_date"] for d in parent_drs}
    for coll_rows in (delays, safety, qc, rfis, deliveries, photos, presence, grid):
        for r in coll_rows:
            pid = r.get("parent_daily_report_id")
            if pid and pid in parent_dr_dates:
                r["parent_daily_report_date"] = parent_dr_dates[pid]

    # "Changed after approval" (12/08/2026): for an admin, a project
    # manager or the author, how often the approved report was changed
    # afterwards, the last change's date, who and why (from the audit log).
    from services.post_approval_changes import post_approval_changes, may_see
    changed_after_approval = None
    if may_see(ctx, dr):
        changed_after_approval = await post_approval_changes(db, ctx["tenant_id"], dr)

    user_ids = [dr.get("prepared_by"), dr.get("created_by"), dr.get("submitted_by"), dr.get("approved_by")]
    if changed_after_approval:
        user_ids += [e.get("actor_id") for e in changed_after_approval["entries"]]
    user_labels = await _user_label_map(db, ctx["tenant_id"], user_ids)
    if changed_after_approval:
        changed_after_approval["last_changed_by_name"] = user_labels.get(
            changed_after_approval.get("last_changed_by"))
    # Names for the "Started by ..." / "Submitted by ..." notes another
    # field user sees on this report (the screens read them off the report).
    author_id = dr.get("prepared_by") or dr.get("created_by")
    if author_id and user_labels.get(author_id):
        dr["prepared_by_name"] = user_labels[author_id]
    if dr.get("submitted_by") and user_labels.get(dr["submitted_by"]):
        dr["submitted_by_name"] = user_labels[dr["submitted_by"]]

    return {
        "report": dr,
        # Feature DR Header Auto-Population (2026-05-20) -- the project
        # sub-dict must also surface the four fields read by
        # DrAutoHeader (client_name, station_id, contract_number,
        # contractor_name). Without these the header rendered as
        # em-dashes regardless of what was set on the project record.
        "project": {"id": proj.get("id"), "name": proj.get("name"),
                    "project_type": proj.get("project_type"),
                    "address_line1": proj.get("address_line1"),
                    "city": proj.get("city"), "state": proj.get("state"),
                    "em_385_required": proj.get("em_385_required"),
                    "client_name": proj.get("client_name"),
                    "station_id": proj.get("station_id"),
                    "contract_number": proj.get("contract_number"),
                    "contractor_name": proj.get("contractor_name")},
        "grid": grid, "presence": presence, "photos": photos,
        "photos_total": photos_total,
        "voice_annotations": voice, "delays": delays,
        "safety_events": safety, "qc_issues": qc, "rfis": rfis,
        "deliveries": deliveries, "audit_log": audit_log,
        "user_labels": user_labels,
        "changed_after_approval": changed_after_approval,
    }



# ============================================================
# Crew sign-in sheet + payroll hours (Excel), from the crew rows
# ============================================================
# ============================================================
# Crew companies for the Add crew pickers, with each company's last crew
# (worker names, count, hours) on this project so a supervisor doesn't
# retype the same names every day.
# ============================================================
@router.get("/projects/{project_id}/crew-companies")
async def crew_companies(project_id: str, ctx: dict = Depends(require_tenant),
                         as_of: Optional[date] = None):
    """Companies to pick from when adding a crew: the company's whole
    subcontractor list (the ones linked to this project first), plus any
    company already logged on this project's crews. Each comes with its most
    recent named crew on this project (last year of reports).

    as_of (optional, the report's date): last_crew and recent_crews are the
    newest named crews dated on or before that day, so a back-dated report
    still gets names however many crews were logged after it."""
    from services.crew_hours import _valid_groups as _crew_valid_groups, crew_headcount
    await check_project_access(ctx, project_id, write=False)
    db = get_db()
    project = await db.projects.find_one(
        tenant_filter(ctx["tenant_id"], {"id": project_id}), {"_id": 0, "id": 1, "subcontractor_ids": 1})
    if not project:
        raise HTTPException(404, "Project not found")
    linked = {i for i in (project.get("subcontractor_ids") or []) if i}
    # Every subcontractor on the company list is offered (a sub added on the
    # Subcontractors page shows up even if it isn't ticked on the project);
    # the ones linked to this project come first.
    subs = await db.subcontractors.find(
        tenant_filter(ctx["tenant_id"]), {"_id": 0, "id": 1, "name": 1, "trades": 1, "default_trade": 1},
    ).sort("name", 1).to_list(1000)
    reports = await db.daily_reports.find(
        tenant_filter(ctx["tenant_id"], {"project_id": project_id}),
        {"_id": 0, "id": 1, "report_date": 1},
    ).sort("report_date", -1).to_list(400)   # about the last year of reports
    as_of_day = as_of.isoformat() if as_of else ""
    if as_of_day:
        # Also the year of reports up to the report's own date, for names.
        reports += await db.daily_reports.find(
            tenant_filter(ctx["tenant_id"], {"project_id": project_id,
                                             "report_date": {"$lte": as_of_day + "￿"}}),
            {"_id": 0, "id": 1, "report_date": 1},
        ).sort("report_date", -1).to_list(400)
    date_by_report = {r["id"]: str(r.get("report_date") or "")[:10] for r in reports}
    crews = await db.daily_presence.find(
        tenant_filter(ctx["tenant_id"], {"daily_report_id": {"$in": list(date_by_report)}}),
        {"_id": 0, "daily_report_id": 1, "company_name": 1, "sub_name": 1, "trade": 1,
         "headcount": 1, "hours_per_person": 1, "hour_groups": 1, "worker_names": 1, "created_at": 1},
    ).to_list(20000) if date_by_report else []
    crews.sort(key=lambda c: (date_by_report.get(c.get("daily_report_id"), ""), str(c.get("created_at") or "")),
               reverse=True)
    out: dict = {}
    order: list = []

    def _entry(name: str) -> dict:
        key = " ".join(name.split()).lower()
        if key not in out:
            out[key] = {"name": " ".join(name.split()), "trade": "", "linked": False, "subcontractor": False,
                        "last_crew": None, "recent_crews": []}
            order.append(key)
        return out[key]

    for sub in subs:
        name = (sub.get("name") or "").strip()
        if not name:
            continue
        e = _entry(name)
        e["subcontractor"] = True
        e["linked"] = sub.get("id") in linked
        e["trade"] = sub.get("default_trade") or next(iter(sub.get("trades") or []), "") or ""
    for c in crews:
        name = (c.get("company_name") or c.get("sub_name") or "").strip()
        if not name:
            continue
        e = _entry(name)
        if not e["trade"] and c.get("trade"):
            e["trade"] = c["trade"]
        names = [n for n in (c.get("worker_names") or []) if str(n or "").strip()]
        if not names:
            continue
        if as_of_day and date_by_report.get(c.get("daily_report_id"), "") > as_of_day:
            # A crew from after the report's date: the company is offered,
            # but its names never fill an earlier day's report.
            continue
        # A crew whose workers worked different hours (hour_groups) fills
        # the form's single "hours each" box with the hours most of its
        # workers worked, not the average (6.87 is not hours anyone typed,
        # and the box takes one decimal place). The rows are sent too, but
        # the screens (frontend lib/crewFill.js) do not read them yet: the
        # new crew is filled as a simple crew (all workers x that hours
        # value), which the supervisor can change before saving.
        groups = _crew_valid_groups(c)
        crew = {
            "worker_names": names,
            "headcount": crew_headcount(c) or len(names),
            "hours_per_person": (max(groups, key=lambda g: g["workers"])["hours"] if groups
                                 else c.get("hours_per_person")),
            "hour_groups": groups or None,
            "trade": c.get("trade") or "",
            "report_date": date_by_report.get(c.get("daily_report_id"), ""),
        }
        if e["last_crew"] is None:
            e["last_crew"] = crew
        # The few most recent named crews (one per report date), newest
        # first, so a report filled in for an earlier day takes names from
        # a crew on or before that day, never from a later one.
        recent = e.setdefault("recent_crews", [])
        if len(recent) < 8 and all(r["report_date"] != crew["report_date"] for r in recent):
            recent.append(crew)
    items = [out[k] for k in order]
    # Linked subcontractors first (alphabetical), then other companies seen on crews.
    items.sort(key=lambda e: (not e["linked"], not e["subcontractor"], e["name"].lower()))
    return {"companies": items, "linked_count": sum(1 for e in items if e["linked"])}


# At most two sign-in workbooks are built at once, so a burst of large
# exports can't tie up every server thread.
import asyncio as _asyncio
_CREW_EXPORT_SLOTS = _asyncio.Semaphore(2)


@router.get("/projects/{project_id}/crew-sign-in/export")
async def export_crew_sign_in(
    project_id: str, start: date, end: date,
    ctx: dict = Depends(require_tenant),
):
    """Every worker logged on this project's daily reports between start
    and end (inclusive): a printable sign-in sheet and weekly hours per
    worker for certified payroll. Read only."""
    from fastapi.responses import Response
    from starlette.concurrency import run_in_threadpool
    from services.crew_signin_export import build_workbook, worker_lines, worker_line_count
    from services.http_download import attachment_disposition
    if end < start:
        raise HTTPException(422, "The end date is before the start date.")
    if (end - start).days > 370:
        raise HTTPException(422, "Pick a period of one year or less.")
    db = get_db()
    await check_project_access(ctx, project_id, write=False)
    project = await db.projects.find_one(
        tenant_filter(ctx["tenant_id"], {"id": project_id}), {"_id": 0, "id": 1, "name": 1})
    if not project:
        raise HTTPException(404, "Project not found")
    reports = await db.daily_reports.find(
        tenant_filter(ctx["tenant_id"], {
            "project_id": project_id,
            "report_date": {"$gte": start.isoformat(), "$lte": end.isoformat() + "￿"},
        }),
        {"_id": 0, "id": 1, "report_date": 1, "status": 1},
    ).to_list(5000)
    date_by_report = {r["id"]: str(r.get("report_date") or "")[:10] for r in reports}
    crews = await db.daily_presence.find(
        tenant_filter(ctx["tenant_id"], {"daily_report_id": {"$in": list(date_by_report)}}),
        {"_id": 0},
    ).to_list(50000) if date_by_report else []
    task_ids = list({c["schedule_activity_id"] for c in crews if c.get("schedule_activity_id")})
    tasks = await db.tasks.find(
        tenant_filter(ctx["tenant_id"], {"id": {"$in": task_ids}}),
        {"_id": 0, "id": 1, "description": 1, "name": 1},
    ).to_list(len(task_ids) or 1) if task_ids else []
    label = {t["id"]: (t.get("description") or t.get("name") or "") for t in tasks}
    status_by_report = {r["id"]: r.get("status") for r in reports}
    total_workers = sum(worker_line_count(c) for c in crews)
    if total_workers > 30000:
        raise HTTPException(422, "Too many workers in this period for one file. Pick a shorter period.")

    def _build() -> bytes:
        lines = []
        for c in crews:
            rid = c.get("daily_report_id")
            lines.extend(worker_lines(date_by_report.get(rid, ""), c,
                                      label.get(c.get("schedule_activity_id"), ""),
                                      locked=status_by_report.get(rid) in _LOCKED_DR_STATUSES))
        lines.sort(key=lambda x: (x["date"], x["company"], x["trade"], not x["named"], x["name"] if x["named"] else ""))
        return build_workbook(project.get("name") or "Project", start, end, lines)

    # Building the workbook is processor work: keep it off the server's main
    # loop so other people's requests are not held up while it runs.
    async with _CREW_EXPORT_SLOTS:
        blob = await run_in_threadpool(_build)
    fn = f"{project.get('name') or 'Project'} - Crew sign-in and payroll hours {start.isoformat()} to {end.isoformat()}.xlsx"
    fn = re.sub(r'[\\/:*?"<>|]+', "", fn)
    return Response(
        content=blob,
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": attachment_disposition(fn, fallback="crew_sign_in.xlsx")},
    )
