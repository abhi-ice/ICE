"""Tasks (activities) router. Includes bulk-delete and CPM trigger.

Master prompt §20.4: Activity-code is the primary ref. Predecessors reference
activity_code, NOT hierarchical wbs.
"""
from fastapi import APIRouter, Depends, HTTPException, BackgroundTasks, Query, Response
from datetime import date, timedelta
from typing import Optional
from pydantic import BaseModel, ConfigDict
from database import get_db, tenant_filter
from services.site_time import project_today
from models import Task, TaskCreate, TaskUpdate, gen_id, utc_now, StrictModel
from auth import require_tenant
from audit import write_audit
from services.cpm import compute_cpm, auto_recompute_after_event
from services.project_scope import require_project

router = APIRouter(tags=["tasks"])


# Plain refusal for anyone outside the schedule write roles
# (auth.role_can_write_schedule: admin, project manager, the older "pe"
# role and scheduling engineer). 2026-11-30: replaces the raw role-code text.
SCHEDULE_WRITE_REFUSED = (
    "Only an admin, project manager or scheduling engineer can change the schedule."
)


async def _check_predecessors(db, tenant_id: str, project_id: str, own_code: str,
                              new_preds: list, old_preds: list, own_id: str = None) -> None:
    """Refuse (422) a self-link, a loop or a newly added unknown activity
    code, with a message that names the activities (2026-11-30)."""
    from services.predecessor_check import predecessor_problem
    q = {"project_id": project_id, "status": {"$ne": "deleted"}}
    if own_id:
        q["id"] = {"$ne": own_id}
    others = await db.tasks.find(
        tenant_filter(tenant_id, q),
        {"_id": 0, "activity_code": 1, "predecessors": 1},
    ).to_list(20000)
    problem = predecessor_problem(own_code, new_preds, old_preds, others)
    if problem:
        raise HTTPException(422, problem)


class BulkDeletePayload(StrictModel):
    task_ids: list[str]


# Day-1 round 2 (2026-10-25) -- task fields whose manual change moves the
# human-edit lock (tasks.progress_lock_at) that the daily-report activity
# grid uses to detect a real "someone else changed this activity" conflict.
_PROGRESS_LOCK_FIELDS = (
    "pct_complete", "status", "actual_start", "actual_finish",
    "planned_start", "planned_finish", "duration_days", "predecessors",
    "actual_hours", "actual_quantity", "crew_id",
)


# Bucket H Phase 4 hook -- helper that triggers a resource-leveling
# demand recompute for the date span of one task. Idempotent + best-
# effort; failures don't propagate to the calling handler.
def _affected_dates_for_task(task: dict) -> list:
    """Return the list of dates between planned_start and planned_finish
    inclusive, or [] if either is missing or malformed."""
    from datetime import date as _date
    ps = task.get("planned_start")
    pf = task.get("planned_finish")
    if not ps or not pf:
        return []
    try:
        s = _date.fromisoformat(str(ps)[:10])
        e = _date.fromisoformat(str(pf)[:10])
    except Exception:
        return []
    if e < s:
        return []
    out = []
    d = s
    while d <= e:
        out.append(d)
        d += __import__("datetime").timedelta(days=1)
    return out


async def _bg_recompute_demand_dates(tenant_id: str, project_id: str, dates: list):
    """BackgroundTask body: calls the leveling service. Audit-logged."""
    try:
        from services.resource_leveling import recompute_demand_for_dates
        from audit import write_audit
        result = await recompute_demand_for_dates(
            tenant_id=tenant_id, project_id=project_id, dates=dates,
        )
        await write_audit(
            tenant_id=tenant_id, table_name="crew_demands",
            op="RESOURCE_LEVELING_RECOMPUTED",
            record_id=project_id, before=None,
            after={"trigger": "task_mutation",
                    "project_id": project_id,
                    "date_count": len(dates), "result": result},
            actor_id=None, request_id=f"task_mut_{project_id}",
        )
    except Exception:
        pass


@router.post("/tasks", response_model=Task)
async def create_task(payload: TaskCreate, bg: BackgroundTasks = None,
                       ctx: dict = Depends(require_tenant)):
    # Bucket J Phase 2 (2026-05-11) -- scheduling_engineer + pm + pe
    # + admin are the write tier for schedule activities. super +
    # foreman are read-only on tasks per spec.
    from auth import role_can_write_schedule
    if not role_can_write_schedule((ctx["user"].get("role") or "").lower()):
        raise HTTPException(403, SCHEDULE_WRITE_REFUSED)
    db = get_db()
    # Per-project access (2026-11-16): the project comes in the body, so the
    # route-level check cannot see it. require_project answers 404 for a
    # project outside the company and, with the switch on, 403 "You are not
    # assigned to this project" for a project the caller is not assigned to.
    await require_project(ctx, payload.project_id)
    doc = payload.model_dump(mode="json")
    if doc.get("predecessors"):
        await _check_predecessors(db, ctx["tenant_id"], payload.project_id,
                                  doc.get("activity_code") or "", doc["predecessors"], [])
    now_iso = utc_now().isoformat()
    doc.update({
        "id": gen_id(),
        "tenant_id": ctx["tenant_id"],
        "status": "not_started",
        "actual_start": None,
        "actual_finish": None,
        "actual_hours": 0,
        "actual_quantity": 0,
        "pct_complete": 0,
        "prev_pct_complete": 0,
        "is_critical_path": False,
        "total_float_days": None,
        "lookahead_status": "not_in_window",
        "created_at": now_iso,
        # Bucket C1 Phase 1 — initialize sync-layer fields so freshly
        # created tasks already have a token for stale-write detection.
        "updated_at": now_iso,
        "actual_hours_to_date": 0,
        "current_crew_id": None,
        "crew_assignment_history": [],
        "last_synced_from_dr": None,
        "external_modified_after_sync": False,
    })
    await db.tasks.insert_one(doc.copy())
    await write_audit(
        tenant_id=ctx["tenant_id"], table_name="tasks", op="INSERT",
        record_id=doc["id"], before=None, after=doc,
        actor_id=ctx["user"]["id"], request_id=ctx["request_id"],
    )
    # Bucket H Phase 4 -- if the task declares trade demand, recompute
    # the affected dates' crew_demands. Tasks without required_trade
    # or required_headcount produce no demand, so the hook is a no-op
    # for them (recompute_demand_for_dates handles the missing fields).
    if doc.get("required_trade") and int(doc.get("required_headcount") or 0) > 0:
        dates = _affected_dates_for_task(doc)
        if dates:
            bg.add_task(_bg_recompute_demand_dates,
                         ctx["tenant_id"], doc["project_id"], dates)
    return Task(**doc)


@router.get("/projects/{project_id}/tasks", response_model=list[Task])
async def list_tasks(project_id: str, ctx: dict = Depends(require_tenant),
                     include_unplanned: bool = Query(False)):
    db = get_db()
    # Sort by `sequence` (preserves source-file order from the schedule import)
    # then by planned_start (CSV/legacy rows without a sequence). Tasks with
    # no sequence (legacy or hand-created) sort AFTER imported ones because
    # MongoDB sorts None ascending — we use a high default at write time.
    # Unplanned field work is not part of the schedule (2026-11-18). Daily
    # report screens that label their own rows pass include_unplanned=true.
    docs = await db.tasks.find(
        tenant_filter(ctx["tenant_id"], {
            "project_id": project_id, "status": {"$ne": "deleted"},
            **({} if include_unplanned else {"created_in_field": {"$ne": True}}),
        }),
        {"_id": 0},
    ).sort([("sequence", 1), ("planned_start", 1), ("activity_code", 1)]).to_list(10000)

    # Bucket C1 Phase 2 — read-time status refresh. There's no scheduler
    # in the runtime, so a task that was 'on_track' yesterday and crossed
    # planned_pct(today) into 'behind' won't update otherwise. Cheap
    # because compute_and_persist_status is idempotent ($set only fires
    # if a value moved). For projects with hundreds of tasks this adds a
    # 2026-11-17: done with a few bulk queries for the whole list (the
    # per-task form cost ~7 database round trips per activity, about 4.5 s
    # for 235 activities once the database was no longer on the same box).
    from services.task_status import refresh_statuses
    await refresh_statuses(db, ctx["tenant_id"], docs,
                           actor_id=ctx["user"]["id"], request_id=ctx["request_id"])
    return [Task(**d) for d in docs]


@router.get("/tasks/{task_id}", response_model=Task)
async def get_task(task_id: str, ctx: dict = Depends(require_tenant)):
    db = get_db()
    doc = await db.tasks.find_one(tenant_filter(ctx["tenant_id"], {"id": task_id}), {"_id": 0})
    if not doc:
        raise HTTPException(404, "Task not found")
    return Task(**doc)


# =====================================================================
# pt.80 -- Paperwork blocker (v1 shortcut for the submittal-SLA model).
# Marking a paperwork task "Blocked" with an impact-days estimate creates a
# REAL delay-style blocker (linked_task_ids + per_task_impacts) so it both
# shows blocked in Tasks/Lookahead AND cascades downstream slip through the
# SAME CPM engine a delay/RFI uses (count_open_blockers +
# _open_blocker_impact_for_task + auto_recompute_after_event). Clearing it
# resolves the blocker and recomputes.
# =====================================================================
PAPERWORK_BLOCKER_SOURCE = "paperwork_blocker"


class PaperworkBlockerPayload(StrictModel):
    impact_days: float = 0
    reason: Optional[str] = None


class ClearPaperworkBlockerPayload(StrictModel):
    status: str = "in_progress"   # status to set after clearing


async def _resolve_open_paperwork_blockers(db, tenant_id: str, task_id: str, actor_id: str, note: str,
                                           project_id: str = None):
    # Site-timezone stamps (2026-07-03): these synthetic delays sit in the
    # schedule-impact path, so DATE-granular stamps follow the project's
    # clock like docs_router/field_events_router (server UTC has already
    # rolled to tomorrow during Eastern evenings).
    from routers.docs_router import _project_today_iso
    today = (await _project_today_iso(db, tenant_id, project_id)
             if project_id else utc_now().date().isoformat())
    await db.delays.update_many(
        tenant_filter(tenant_id, {
            "source": PAPERWORK_BLOCKER_SOURCE, "linked_task_ids": task_id,
            "status": {"$in": ["open", "in_progress"]},
        }),
        {"$set": {"status": "resolved", "resolved_date": today,
                  "resolved_note": note, "resolved_by_user_id": actor_id,
                  "updated_at": utc_now().isoformat()}},
    )


@router.post("/tasks/{task_id}/paperwork-blocker")
async def set_paperwork_blocker(task_id: str, payload: PaperworkBlockerPayload, ctx: dict = Depends(require_tenant)):
    from auth import role_can_write_schedule
    if not role_can_write_schedule((ctx["user"].get("role") or "").lower()):
        raise HTTPException(403, SCHEDULE_WRITE_REFUSED)
    db = get_db()
    task = await db.tasks.find_one(tenant_filter(ctx["tenant_id"], {"id": task_id}), {"_id": 0})
    if not task:
        raise HTTPException(404, "Task not found")
    project_id = task["project_id"]
    impact = max(0.0, float(payload.impact_days or 0))
    actor = ctx["user"]["id"]
    now = utc_now().isoformat()
    from routers.docs_router import _project_today_iso
    today = await _project_today_iso(db, ctx["tenant_id"], project_id)
    # supersede any existing open paperwork blocker for this task (idempotent)
    await _resolve_open_paperwork_blockers(db, ctx["tenant_id"], task_id, actor,
                                           "superseded by new paperwork blocker", project_id=project_id)
    doc = {
        "id": gen_id(), "tenant_id": ctx["tenant_id"], "project_id": project_id,
        "source": PAPERWORK_BLOCKER_SOURCE,
        "schedule_activity_id": task_id, "location_id": None, "daily_report_id": None,
        "date": today, "logged_date": today,
        "description": (payload.reason or "").strip()
                       or f"Paperwork blocked — submittal/approval past finish date (+{impact:g}d impact)",
        "severity": "moderate", "photo_urls": [],
        "delay_days": impact, "reason_category": "submittal_approval",
        "owner_attribution": "none", "cause_class": "other",
        "linked_task_ids": [task_id],
        "per_task_impacts": [{"task_id": task_id, "projected_impact_days": impact}],
        "status": "open",
        "resolved_date": None, "resolved_note": None, "resolved_by_user_id": None,
        "ai_report": None, "ai_report_generated_at": None, "is_supplement": False,
        "reported_by": actor, "reported_at": now, "created_at": now,
    }
    await db.delays.insert_one(doc.copy())
    await db.tasks.update_one(tenant_filter(ctx["tenant_id"], {"id": task_id}),
                              {"$set": {"status": "blocked", "updated_at": now,
                                        "progress_lock_at": now}})
    try:
        await write_audit(tenant_id=ctx["tenant_id"], table_name="delays", op="PAPERWORK_BLOCK",
                          record_id=doc["id"], before=None,
                          after={"task_id": task_id, "impact_days": impact},
                          actor_id=actor, request_id=ctx.get("request_id"))
    except Exception:
        pass
    await auto_recompute_after_event(ctx["tenant_id"], project_id, actor_id=actor, request_id=ctx.get("request_id"))
    return {"ok": True, "delay_id": doc["id"], "impact_days": impact}


@router.post("/tasks/{task_id}/clear-paperwork-blocker")
async def clear_paperwork_blocker(task_id: str, payload: ClearPaperworkBlockerPayload, ctx: dict = Depends(require_tenant)):
    from auth import role_can_write_schedule
    if not role_can_write_schedule((ctx["user"].get("role") or "").lower()):
        raise HTTPException(403, SCHEDULE_WRITE_REFUSED)
    db = get_db()
    task = await db.tasks.find_one(tenant_filter(ctx["tenant_id"], {"id": task_id}), {"_id": 0})
    if not task:
        raise HTTPException(404, "Task not found")
    project_id = task["project_id"]
    actor = ctx["user"]["id"]
    await _resolve_open_paperwork_blockers(db, ctx["tenant_id"], task_id, actor,
                                           "cleared from Paperwork progress", project_id=project_id)
    new_status = payload.status if payload.status in ("in_progress", "not_started") else "in_progress"
    _now = utc_now().isoformat()
    await db.tasks.update_one(tenant_filter(ctx["tenant_id"], {"id": task_id}),
                              {"$set": {"status": new_status, "updated_at": _now,
                                        "progress_lock_at": _now}})
    await auto_recompute_after_event(ctx["tenant_id"], project_id, actor_id=actor, request_id=ctx.get("request_id"))
    return {"ok": True, "status": new_status}


@router.patch("/tasks/{task_id}", response_model=Task)
async def update_task(task_id: str, payload: TaskUpdate, bg: BackgroundTasks = None, ctx: dict = Depends(require_tenant)):
    # Bucket J Phase 2 -- schedule write gate.
    from auth import role_can_write_schedule
    if not role_can_write_schedule((ctx["user"].get("role") or "").lower()):
        raise HTTPException(403, SCHEDULE_WRITE_REFUSED)
    db = get_db()
    updates = {k: v for k, v in payload.model_dump(mode="json").items() if v is not None}
    if not updates:
        return await get_task(task_id, ctx)
    before = await db.tasks.find_one(tenant_filter(ctx["tenant_id"], {"id": task_id}), {"_id": 0})
    if not before:
        raise HTTPException(404, "Task not found")
    if "predecessors" in updates:
        await _check_predecessors(db, ctx["tenant_id"], before["project_id"],
                                  before.get("activity_code") or "", updates["predecessors"],
                                  before.get("predecessors") or [], own_id=task_id)

    # If pct_complete is changing, snapshot prev_pct (set BY THE APPLIER, NOT by TaskCreate)
    if "pct_complete" in updates and updates["pct_complete"] != before.get("pct_complete"):
        updates["prev_pct_complete"] = before.get("pct_complete", 0)

    # Bucket C1 Phase 1 — stamp updated_at so the daily-report sync layer
    # can detect stale writes against this task.
    updates["updated_at"] = utc_now().isoformat()
    # Day-1 round 2 (2026-10-25) -- a person changed this task's progress
    # or schedule data: move the human-edit lock the daily-report grid
    # checks (same value as updated_at). Schedule recomputes never touch it.
    if any(k in updates and updates[k] != before.get(k) for k in _PROGRESS_LOCK_FIELDS):
        updates["progress_lock_at"] = updates["updated_at"]
    # Actual dates a person set by hand on the schedule are theirs: mark
    # them so recomputing actual dates from the daily reports (on submit,
    # approve or a later row save) never overwrites them (2026-11-16).
    if any(k in updates and updates[k] != before.get(k) for k in ("actual_start", "actual_finish")):
        updates["actuals_source"] = "manual"

    await db.tasks.update_one(tenant_filter(ctx["tenant_id"], {"id": task_id}), {"$set": updates})
    after = await db.tasks.find_one(tenant_filter(ctx["tenant_id"], {"id": task_id}), {"_id": 0})
    await write_audit(
        tenant_id=ctx["tenant_id"], table_name="tasks", op="UPDATE",
        record_id=task_id, before=before, after=after,
        actor_id=ctx["user"]["id"], request_id=ctx["request_id"],
    )
    # Trigger CPM recompute (debounced via BackgroundTasks — substitution for Celery debounce)
    if any(k in updates for k in ("planned_start", "planned_finish", "duration_days", "predecessors")):
        # CPM Mode 2 (2026-06-29) / Enterprise CPM ("Diagram 2"): on a mode2
        # project MS Project is authoritative for the computed schedule, and on
        # an enterprise-engine project OUR enterprise engine owns the columns —
        # running bare compute_cpm here would overwrite either's results a
        # second later. Route the recompute through the engine-aware hook
        # (auto_recompute_after_event dispatches to the right engine) for both;
        # a plain mode1/impact-days project keeps the identical bare compute_cpm.
        # With BOTH flags OFF this is byte-identical to before (no project read,
        # plain compute_cpm).
        from services.feature_flags import (
            schedule_mode_2_enabled, schedule_mode_for_project,
            enterprise_cpm_enabled, schedule_engine_for_project,
        )
        _route_hook = False
        if schedule_mode_2_enabled() or enterprise_cpm_enabled():
            _proj = await db.projects.find_one(
                tenant_filter(ctx["tenant_id"], {"id": before["project_id"]}),
                {"_id": 0, "schedule_mode": 1, "schedule_engine": 1}) or {}
            _route_hook = (
                (schedule_mode_2_enabled() and schedule_mode_for_project(_proj) == "mode2")
                or (enterprise_cpm_enabled() and schedule_engine_for_project(_proj) == "enterprise")
            )
        if _route_hook:
            bg.add_task(auto_recompute_after_event, ctx["tenant_id"], before["project_id"])
        else:
            bg.add_task(compute_cpm, ctx["tenant_id"], before["project_id"])
    # Bucket H Phase 4 -- recompute demand if any demand-affecting field
    # moved. Union of pre + post date ranges so dates that USED to have
    # demand but no longer do also get cleared.
    demand_keys = {"required_trade", "required_headcount", "required_hours",
                    "planned_start", "planned_finish", "is_critical_path",
                    "status"}
    if any(k in updates for k in demand_keys):
        union_dates = set(_affected_dates_for_task(before))
        union_dates.update(_affected_dates_for_task(after))
        if union_dates:
            bg.add_task(_bg_recompute_demand_dates,
                         ctx["tenant_id"], before["project_id"],
                         sorted(union_dates))

    # Auto-release escrow if a marketplace bid was tied to this activity and
    # pct_complete just crossed the milestone (master prompt §19).
    if "pct_complete" in updates:
        bg.add_task(_auto_release_for_task, ctx["tenant_id"], task_id, ctx["user"]["id"])
        # Real-time fan-out for any open Gantt views
        try:
            from routers.ws_router import broadcast
            # project_id lets the live channel deliver this only to people
            # who may see the project (per-project access, 2026-11-16).
            await broadcast(ctx["tenant_id"], {
                "kind": "task_progress",
                "project_id": before.get("project_id"),
                "payload": {"task_id": task_id, "project_id": before.get("project_id"),
                            "pct_complete": updates["pct_complete"]},
            })
        except Exception:
            pass
    return Task(**after)


async def _auto_release_for_task(tenant_id: str, task_id: str, actor_id: str):
    """Background helper invoked when a task's pct_complete advances. Releases
    any funded marketplace escrow whose milestone has just been reached."""
    db = get_db()
    task = await db.tasks.find_one(tenant_filter(tenant_id, {"id": task_id}), {"_id": 0})
    if not task:
        return
    cur = float(task.get("pct_complete") or 0)
    funded = await db.marketplace_responses.find(
        {"escrow_status": "funded", "schedule_activity_id": task_id}, {"_id": 0},
    ).to_list(50)
    if not funded:
        return
    from routers.iter7_router import release_payment
    for r in funded:
        target = float(r.get("milestone_pct") or 50)
        if cur >= target:
            try:
                fake_ctx = {"tenant_id": tenant_id, "user": {"id": actor_id, "role": "admin"}, "request_id": "auto_release"}
                await release_payment(r["id"], fake_ctx)  # type: ignore
            except Exception:
                pass


@router.post("/projects/{project_id}/tasks/bulk-delete")
async def bulk_delete(project_id: str, payload: BulkDeletePayload, bg: BackgroundTasks = None,
                       ctx: dict = Depends(require_tenant)):
    # Day-1 fix (2026-10-25, audit finding 47): admin or pm only (this
    # route had no role check at all).
    if (ctx["user"].get("role") or "").strip().lower() not in ("admin", "pm"):
        raise HTTPException(
            403, "Only an admin or project manager can delete activities. Ask your project manager.")
    db = get_db()
    # Bucket H Phase 4 -- collect affected dates before the soft-delete
    # so the demand recompute hook can clean up cleared rows.
    before_tasks = await db.tasks.find(
        tenant_filter(ctx["tenant_id"], {"project_id": project_id,
                                            "id": {"$in": payload.task_ids}}),
        {"_id": 0, "id": 1, "planned_start": 1, "planned_finish": 1,
         "required_trade": 1, "required_headcount": 1},
    ).to_list(length=None)
    res = await db.tasks.update_many(
        tenant_filter(ctx["tenant_id"], {"project_id": project_id, "id": {"$in": payload.task_ids}}),
        {"$set": {"status": "deleted"}},
    )
    try:
        from audit import write_audit
        await write_audit(
            tenant_id=ctx["tenant_id"], table_name="tasks", op="BULK_DELETE",
            record_id=project_id,
            before={"task_ids": [t["id"] for t in before_tasks]},
            after={"status": "deleted", "modified": res.modified_count},
            actor_id=ctx["user"]["id"], request_id=ctx["request_id"],
        )
    except Exception:
        pass
    union_dates: set = set()
    for t in before_tasks:
        if t.get("required_trade") and int(t.get("required_headcount") or 0) > 0:
            union_dates.update(_affected_dates_for_task(t))
    if union_dates:
        bg.add_task(_bg_recompute_demand_dates,
                     ctx["tenant_id"], project_id, sorted(union_dates))
    return {"deleted": res.modified_count}


@router.delete("/tasks/{task_id}")
async def delete_task(task_id: str, bg: BackgroundTasks = None, ctx: dict = Depends(require_tenant)):
    # Bucket J Phase 2 -- schedule write gate.
    from auth import role_can_write_schedule
    if not role_can_write_schedule((ctx["user"].get("role") or "").lower()):
        raise HTTPException(403, SCHEDULE_WRITE_REFUSED)
    db = get_db()
    before = await db.tasks.find_one(tenant_filter(ctx["tenant_id"], {"id": task_id}), {"_id": 0})
    if not before:
        raise HTTPException(404, "Task not found")
    await db.tasks.update_one(tenant_filter(ctx["tenant_id"], {"id": task_id}), {"$set": {"status": "deleted"}})
    from audit import write_audit
    await write_audit(
        tenant_id=ctx["tenant_id"], table_name="tasks", op="DELETE",
        record_id=task_id, before=before, after={"status": "deleted"},
        actor_id=ctx["user"]["id"], request_id=ctx["request_id"],
    )
    # Bucket H Phase 4 -- clear demand on the deleted task's date span.
    if before.get("required_trade") and int(before.get("required_headcount") or 0) > 0:
        dates = _affected_dates_for_task(before)
        if dates:
            bg.add_task(_bg_recompute_demand_dates,
                         ctx["tenant_id"], before["project_id"], dates)
    return {"ok": True}


@router.post("/projects/{project_id}/critical-path/recompute")
async def recompute_cpm(project_id: str, ctx: dict = Depends(require_tenant)):
    # 2026-11-30: recomputing rewrites every activity's critical-path and
    # float values, so it is a schedule change like any other: same roles
    # as creating or editing an activity.
    from auth import role_can_write_schedule
    if not role_can_write_schedule((ctx["user"].get("role") or "").lower()):
        raise HTTPException(403, SCHEDULE_WRITE_REFUSED)
    # CPM Bug 2.E (2026-05-16) -- the "Recompute CPM" button was a
    # PARTIAL refresh: it ran bare compute_cpm, which updates Float +
    # is_critical_path but NOT the projected dates (Slip / Impacted
    # Start / Impacted Finish), slip_days, or Rem Float. Those only
    # refreshed when auto_recompute_after_event fired on a delay /
    # RFI / submittal event -- so after a code deploy or a duration
    # edit the projected columns went stale until an event re-
    # triggered them ("re-save the delay" workaround).
    #
    # Routing through auto_recompute_after_event runs the full chain
    # (compute_cpm -> compute_projected_finish_dates ->
    # compute_remaining_float_for_tasks) so one click fully refreshes
    # every CPM-derived column. auto_recompute_after_event returns
    # the compute_cpm result dict ({updated, critical_count,
    # project_finish} or {error: ...}); the frontend recompute()
    # reads .critical_count / .project_finish / .error from it.
    result = await auto_recompute_after_event(
        ctx["tenant_id"], project_id,
        actor_id=ctx["user"]["id"], request_id=ctx["request_id"],
    )
    # auto_recompute_after_event returns None only if compute_cpm
    # itself raised (already logged inside the hook). Give the
    # endpoint a well-formed fallback so the frontend doesn't render
    # "Finish: undefined".
    return result or {"updated": 0, "critical_count": 0,
                      "error": "recompute_failed"}


@router.get("/projects/{project_id}/lookahead", response_model=list[Task])
async def lookahead(
    project_id: str,
    # Regression 12/08/2026 (#70): bounded, so a huge or negative value is a
    # plain 422 instead of a date overflow (500) or an inverted window.
    days: int = Query(default=14, ge=1, le=366),
    start: Optional[date] = None,
    ctx: dict = Depends(require_tenant),
):
    """Master prompt §3: '2WLA is a date-bounded query, not a separate table.'"""
    db = get_db()
    # The window starts on the PROJECT's site-clock today (same as the
    # look-ahead export), not the server default timezone.
    from services.site_time import project_tz
    start_d = start or project_today(await project_tz(db, ctx["tenant_id"], project_id))
    # Both ends included: a 14-day look-ahead is start .. start + 13, the
    # same days as the export and the 2-week grid.
    from services.schedule_filters import lookahead_window_end
    end_d = lookahead_window_end(start_d, days)
    # pt.72: slip-aware look-ahead window — a task whose EFFECTIVE window
    # (projected when slipped, else planned) overlaps [start_d, end_d] is in
    # the 2WLA, so slipped tasks move into the right week instead of staying
    # on their original planned dates. Overdue unfinished tasks (planned
    # finish before the window, still not done) are kept too, flagged and
    # listed first. Two separately capped queries, so overdue rows can never
    # push in-window work out of the list (see find_window_and_overdue).
    from services.schedule_filters import find_window_and_overdue
    start_iso, end_iso = start_d.isoformat(), end_d.isoformat()
    docs, window_ids = await find_window_and_overdue(
        db, tenant_filter(ctx["tenant_id"], {"project_id": project_id,
                                             "status": {"$ne": "deleted"},
                                             "created_in_field": {"$ne": True}}),
        start_iso, end_iso)
    # Mark the in-window rows in_window for downstream consumers, in one
    # write. Overdue rows outside the window are not marked.
    to_mark = [d["id"] for d in docs
               if d["id"] in window_ids and d.get("lookahead_status") != "in_window"]
    if to_mark:
        await db.tasks.update_many(
            tenant_filter(ctx["tenant_id"], {"id": {"$in": to_mark}}),
            {"$set": {"lookahead_status": "in_window"}},
        )
        for d in docs:
            if d["id"] in to_mark:
                d["lookahead_status"] = "in_window"
    return [Task(**d) for d in docs]


# Dashboard "Active project" table (2026-11-16). The dashboard used to
# download EVERY task through GET /projects/{id}/tasks -- which also re-checks
# each task's status one by one (several database round trips per task), so a
# few hundred activities took around 10 seconds -- and then showed the first 8
# by import order, mostly finished paperwork. This endpoint returns only the
# rows that matter this week, in priority order, from three small queries:
#   1. overdue unfinished work (same rule as the look-ahead, see
#      services/schedule_filters.overdue_unfinished), oldest planned finish first;
#   2. work in progress (started, under 100%, not complete), earliest finish
#      first;
#   3. not-started work whose effective window reaches into the next `days`
#      days (a late start comes first, then by effective start).
# Each task appears once, in the first group it matches. Read-only: nothing
# is written to the database.
_DASHBOARD_FIELDS = {
    "_id": 0, "id": 1, "activity_code": 1, "description": 1, "display_name": 1,
    "status": 1, "computed_status": 1, "pct_complete": 1,
    "planned_start": 1, "planned_finish": 1, "actual_start": 1,
    "projected_start_date": 1, "projected_finish_date": 1,
}


@router.get("/projects/{project_id}/dashboard-activities")
async def dashboard_activities(
    project_id: str,
    days: int = Query(default=14, ge=1, le=90),
    limit: int = Query(default=8, ge=1, le=50),
    ctx: dict = Depends(require_tenant),
):
    db = get_db()
    from services.site_time import project_tz
    from services.schedule_filters import (
        effective_schedule_overlap, overdue_unfinished, lookahead_window_end,
        ongoing_overhead_ids,
    )
    start_d = project_today(await project_tz(db, ctx["tenant_id"], project_id))
    start_iso = start_d.isoformat()
    end_iso = lookahead_window_end(start_d, days).isoformat()
    # Same activities as the look-ahead (2026-11-30): contract
    # administration (bonds, notice to proceed, substantial completion
    # paperwork) and ongoing overhead (general conditions and the like) are
    # left out here too, so the dashboard and the look-ahead never disagree
    # about what is coming up (services/schedule_filters.find_window_and_overdue).
    overhead = await ongoing_overhead_ids(db, tenant_filter(
        ctx["tenant_id"], {"project_id": project_id, "status": {"$ne": "deleted"},
                           "work_category": {"$ne": "contract_administration"}}))
    eff_start = {"$ifNull": ["$projected_start_date", "$planned_start"]}
    eff_finish = {"$ifNull": ["$projected_finish_date", "$planned_finish"]}
    open_work = {"status": {"$nin": ["complete", "deleted"]}}
    started = {"$or": [
        {"status": "in_progress"},
        {"pct_complete": {"$gt": 0}},
        {"actual_start": {"$ne": None}},
    ]}
    groups = [
        # (group name, extra filter, sort expression)
        ("overdue", {"$expr": overdue_unfinished(start_iso, end_iso)}, "$planned_finish"),
        ("in_progress", {"$and": [
            started,
            {"$or": [{"pct_complete": {"$lt": 100}}, {"pct_complete": None}]},
            {"$or": [{"actual_finish": None}, {"actual_finish": {"$exists": False}}]},
        ]}, eff_finish),
        ("starting_soon", {"$and": [
            {"$or": [{"pct_complete": {"$in": [0, None]}}, {"pct_complete": {"$exists": False}}]},
            {"$or": [{"actual_start": None}, {"actual_start": {"$exists": False}}]},
            {"status": {"$ne": "in_progress"}},
            {"$expr": effective_schedule_overlap(start_iso, end_iso)},
        ]}, eff_start),
    ]
    rows: list[dict] = []
    seen: set[str] = set()
    for name, extra, sort_expr in groups:
        remaining = limit - len(rows)
        if remaining <= 0:
            break
        match = tenant_filter(ctx["tenant_id"], {
            "project_id": project_id, **open_work, **extra,
            "created_in_field": {"$ne": True},
            "work_category": {"$ne": "contract_administration"},
            "id": {"$nin": list(seen | overhead)},
        })
        pipeline = [
            {"$match": match},
            {"$addFields": {"_sort_date": sort_expr}},
            {"$sort": {"_sort_date": 1, "activity_code": 1}},
            {"$limit": remaining},
            {"$project": _DASHBOARD_FIELDS},
        ]
        async for d in db.tasks.aggregate(pipeline):
            seen.add(d["id"])
            for k in ("planned_start", "planned_finish", "actual_start",
                      "projected_start_date", "projected_finish_date"):
                if d.get(k) is not None and not isinstance(d[k], str):
                    d[k] = str(d[k])[:10]
            d["group"] = name
            d["overdue"] = name == "overdue"
            rows.append(d)
    return {"window_start": start_iso, "window_end": end_iso, "items": rows}


# =====================================================================
# Bug #42 + #43 (2026-05-12) -- Tasks + Look Ahead operational exports.
# Same audit-honest pattern as Bucket K (services/exhibit_exports.py):
# router writes the audit BEFORE returning the file bytes; service
# module owns the gather + render.
# =====================================================================

async def _verify_project_access(ctx: dict, project_id: str) -> dict:
    """Tenant + project guard. Returns the project doc on success;
    raises 404 on cross-tenant or missing project. No project-RBAC
    check beyond tenant -- exports are operational, every project
    member can pull them. (Audit logs who pulled what.)"""
    db = get_db()
    proj = await db.projects.find_one(
        tenant_filter(ctx["tenant_id"], {"id": project_id}),
        {"_id": 0, "id": 1, "name": 1, "contract_number": 1},
    )
    if not proj:
        raise HTTPException(404, "Project not found")
    return proj


@router.get("/projects/{project_id}/tasks/export")
async def export_tasks(
    project_id: str,
    format: str = Query(..., pattern="^(xlsx|pdf)$"),
    ctx: dict = Depends(require_tenant),
):
    """Stream the master-task table as XLSX or PDF. Fires
    TASKS_EXPORTED audit on the project record with format +
    task_count + actor_id in the payload."""
    await _verify_project_access(ctx, project_id)
    from services.tasks_exports import render_tasks_export
    try:
        blob, ct, fn, task_count = await render_tasks_export(
            tenant_id=ctx["tenant_id"], project_id=project_id, fmt=format,
        )
    except ValueError as exc:
        raise HTTPException(422, str(exc))
    if not blob:
        # Cross-tenant or missing project (service returned empty).
        raise HTTPException(404, "Project not found")
    # Audit BEFORE returning -- chain must show the export attempt
    # even on the rare case where Response delivery fails after this.
    try:
        await write_audit(
            tenant_id=ctx["tenant_id"], table_name="projects",
            op="TASKS_EXPORTED",
            record_id=project_id, before=None,
            after={
                "format": format,
                "task_count": task_count,
                "byte_count": len(blob),
                "actor_id": ctx["user"]["id"],
            },
            actor_id=ctx["user"]["id"], request_id=ctx["request_id"],
        )
    except Exception:
        # Audit failure must NOT block the export (matches Bucket K
        # exhibit-exports_router pattern). The audit chain integrity
        # check would surface the gap on the next verify-chain run.
        pass
    headers = {"Content-Disposition": f'attachment; filename="{fn}"'}
    return Response(content=blob, media_type=ct, headers=headers)


@router.get("/projects/{project_id}/lookahead/export")
async def export_lookahead(
    project_id: str,
    format: str = Query(..., pattern="^(xlsx|pdf)$"),
    days: int = Query(default=14, ge=1, le=90),
    layout: str = Query(default="list", pattern="^(list|grid|client)$"),
    start: Optional[date] = None,
    ctx: dict = Depends(require_tenant),
):
    """Stream the look-ahead window as XLSX or PDF. layout=list is the
    internal table; layout=grid is the owner's two-week day grid (always
    14 days from a Monday). start picks the first day (default: today for
    the list, this week's Monday for the grid). Fires
    LOOK_AHEAD_EXPORTED audit on the project record with format +
    task_count + at_risk_count + window_start + window_end in the
    payload. `days` query param controls the window length (default
    14 -- matches the frontend Lookahead.jsx default)."""
    await _verify_project_access(ctx, project_id)
    if start is not None and not (date(2000, 1, 1) <= start <= date(2100, 12, 31)):
        raise HTTPException(422, "Start date must be between 2000 and 2100.")
    from services.tasks_exports import render_lookahead_export
    try:
        blob, ct, fn, meta = await render_lookahead_export(
            tenant_id=ctx["tenant_id"], project_id=project_id,
            fmt=format, days=days, start_date=start, layout=layout,
            request_id=ctx.get("request_id") or "",
        )
    except ValueError as exc:
        raise HTTPException(422, str(exc))
    except HTTPException:
        raise  # includes the AI-unavailable answer, which has its own handler
    except Exception as exc:
        # Client-format failures (no template, unreadable form, AI trouble)
        # answer 422 with the reason, never 5xx (Cloudflare hides 5xx bodies).
        if type(exc).__name__ == "DrTemplateExportError":
            raise HTTPException(422, f"Client-format export failed: {exc}")
        if layout == "client":
            import logging
            logging.getLogger(__name__).exception("client look-ahead export crashed")
            raise HTTPException(422, f"Client-format export failed: {type(exc).__name__}")
        raise
    if not blob:
        raise HTTPException(404, "Project not found")
    try:
        await write_audit(
            tenant_id=ctx["tenant_id"], table_name="projects",
            op="LOOK_AHEAD_EXPORTED",
            record_id=project_id, before=None,
            after={
                "format": format,
                "layout": layout,
                "task_count": meta.get("count", 0),
                "at_risk_count": meta.get("at_risk_count", 0),
                "window_start": meta.get("window_start"),
                "window_end": meta.get("window_end"),
                "days": meta.get("days", days),
                "byte_count": len(blob),
                "actor_id": ctx["user"]["id"],
            },
            actor_id=ctx["user"]["id"], request_id=ctx["request_id"],
        )
    except Exception:
        pass
    headers = {"Content-Disposition": f'attachment; filename="{fn}"'}
    return Response(content=blob, media_type=ct, headers=headers)
