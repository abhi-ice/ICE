"""DR activity picker, carried-forward delays, and the admin Schedule Review
screen (AI activity names + AI logic-change proposals)."""
from __future__ import annotations

from typing import List, Optional

import hmac
import os

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import Field

from audit import write_audit
from auth import require_tenant, role_required
from database import get_db, tenant_filter
from models import StrictModel, utc_now, pred_code
from services.schedule_feedback import (
    PAPERWORK, OPEN_DELAY_STATUSES, open_delays_for_task, generate_name_suggestions,
    apply_logic_proposal, _spawn, _clean_name,
)


async def _project_or_404(db, ctx, project_id: str) -> dict:
    """The project, or 404 when it is not in the caller's company. Also
    applies the per-project access rule (2026-11-16) through the shared
    helper: with the switch on, an unassigned caller gets 404 on a read and
    403 "You are not assigned to this project" on a save. `db` is kept for
    the existing callers; the shared helper reads the database itself."""
    from services.project_scope import require_project
    return await require_project(ctx, project_id, {"_id": 0, "id": 1, "name": 1})

router = APIRouter(tags=["schedule-review"])
REVIEW_ROLES = ["pm", "pe", "scheduling_engineer"]


async def _dr_or_404(db, ctx, dr_id: str) -> dict:
    dr = await db.daily_reports.find_one(tenant_filter(ctx["tenant_id"], {"id": dr_id}), {"_id": 0})
    if not dr:
        raise HTTPException(404, "Daily report not found")
    return dr


@router.get("/daily-reports/{daily_report_id}/activity-picker")
async def activity_picker(daily_report_id: str, ctx: dict = Depends(require_tenant)):
    """Every open FIELD-WORK activity of the project (paperwork excluded),
    not already on this report, with its heading path and open delays."""
    db = get_db()
    dr = await _dr_or_404(db, ctx, daily_report_id)
    tasks = await db.tasks.find(
        tenant_filter(ctx["tenant_id"], {
            "project_id": dr["project_id"], "status": {"$nin": ["deleted", "complete"]},
            "work_category": {"$nin": list(PAPERWORK)}}),
        {"_id": 0, "id": 1, "activity_code": 1, "description": 1, "display_name": 1,
         "section_path": 1, "wbs": 1, "planned_start": 1, "planned_finish": 1,
         "projected_start_date": 1, "projected_finish_date": 1, "pct_complete": 1,
         "trade_code": 1, "status": 1},
    ).to_list(5000)
    in_grid = {r["schedule_activity_id"] for r in await db.daily_report_activities.find(
        {"daily_report_id": daily_report_id}, {"_id": 0, "schedule_activity_id": 1}).to_list(1000)}
    delays = await db.delays.find(
        tenant_filter(ctx["tenant_id"], {"project_id": dr["project_id"],
                                         "status": {"$in": OPEN_DELAY_STATUSES}}),
        {"_id": 0, "linked_task_ids": 1},
    ).to_list(2000)
    delayed: dict = {}
    for d in delays:
        for t in d.get("linked_task_ids") or []:
            delayed[t] = delayed.get(t, 0) + 1
    out = []
    for t in tasks:
        if t["id"] in in_grid:
            continue
        t["open_delay_count"] = delayed.get(t["id"], 0)
        t["name"] = t.get("display_name") or t.get("description")
        out.append(t)
    return order_for_picker(out, str(dr.get("report_date") or "")[:10])


def wbs_sort_key(wbs) -> tuple:
    """Schedule order for a WBS code: 1.6.2 before 1.6.10 (plain text sorting
    puts 1.6.10 first)."""
    return tuple((0, int(p), "") if p.isdigit() else (1, 0, p)
                 for p in str(wbs or "").split("."))


SOON_DAYS = 14


def order_for_picker(tasks: list, report_date: str) -> list:
    """Order the super's "Add activity" list the way the work happens:
      now   -- planned to have started by the report date (in progress,
               due today, or late);
      soon  -- starting within the next two weeks;
      later -- everything after that.
    Within each group: by start date, then schedule (WBS) order. Dates are
    the impacted ones when delays moved them. Each item gets `group` and
    `late`: the same overdue rule as the look-ahead and the dashboard
    (planned finish before the report date, not complete, under 100%; see
    services.schedule_filters.is_overdue)."""
    from services.schedule_filters import is_overdue
    from datetime import date, timedelta

    try:
        day = date.fromisoformat(report_date)
    except ValueError:
        day = utc_now().date()
    soon_end = (day + timedelta(days=SOON_DAYS)).isoformat()
    today = day.isoformat()
    rank = {"now": 0, "soon": 1, "later": 2}
    for t in tasks:
        start = str(t.get("projected_start_date") or t.get("planned_start") or "")[:10]
        t["group"] = ("now" if start and start <= today
                      else "soon" if start and start <= soon_end else "later")
        t["late"] = is_overdue(t, today)
    tasks.sort(key=lambda t: (
        rank[t["group"]],
        str(t.get("projected_start_date") or t.get("planned_start") or "9999")[:10],
        wbs_sort_key(t.get("wbs")), str(t.get("activity_code") or "")))
    return tasks


@router.get("/tasks/{task_id}/open-delays")
async def task_open_delays(task_id: str, ctx: dict = Depends(require_tenant)):
    # Another company's activity, or an id that does not exist, is "not
    # found" like every other activity page (regression 12/31/2026), not an
    # empty list. Project access is checked by the route-level dependency.
    db = get_db()
    if not await db.tasks.find_one(tenant_filter(ctx["tenant_id"], {"id": task_id}),
                                   {"_id": 0, "id": 1}):
        raise HTTPException(404, "This activity could not be found.")
    return await open_delays_for_task(db, ctx["tenant_id"], task_id)


@router.get("/daily-reports/{daily_report_id}/carried-delays")
async def carried_delays(daily_report_id: str, ctx: dict = Depends(require_tenant)):
    """Open delays logged on EARLIER reports of this project -- they show on
    every later report until someone resolves them."""
    db = get_db()
    dr = await _dr_or_404(db, ctx, daily_report_id)
    docs = await db.delays.find(
        tenant_filter(ctx["tenant_id"], {
            "project_id": dr["project_id"], "status": {"$in": OPEN_DELAY_STATUSES},
            "daily_report_id": {"$ne": daily_report_id},
            "$or": [{"logged_date": {"$lt": dr["report_date"]}},
                    {"logged_date": None, "date": {"$lt": dr["report_date"]}}]}),
        {"_id": 0, "id": 1, "description": 1, "reason_category": 1, "status": 1,
         "logged_date": 1, "date": 1, "linked_task_ids": 1, "per_task_impacts": 1,
         "impact_start_date": 1},
    ).sort("logged_date", 1).to_list(200)
    task_ids = list({t for d in docs for t in (d.get("linked_task_ids") or [])})
    names = {t["id"]: t.get("display_name") or t.get("description") for t in await db.tasks.find(
        tenant_filter(ctx["tenant_id"], {"id": {"$in": task_ids}}),
        {"_id": 0, "id": 1, "display_name": 1, "description": 1}).to_list(len(task_ids) or 1)}
    for d in docs:
        d["impact_days"] = max([float(i.get("projected_impact_days") or 0)
                                for i in (d.get("per_task_impacts") or [])] or [0])
        d["activity_names"] = [names.get(t) for t in d.get("linked_task_ids") or [] if names.get(t)]
        d.pop("per_task_impacts", None)
    return docs


# ------------------------------------------------------------- activity names
@router.get("/projects/{project_id}/activity-names")
async def list_name_suggestions(project_id: str, status: str = "pending",
                                ctx: dict = Depends(require_tenant)):
    role_required(ctx, REVIEW_ROLES)
    docs = await get_db().activity_name_suggestions.find(
        tenant_filter(ctx["tenant_id"], {"project_id": project_id, "status": status}),
        {"_id": 0}).sort("activity_code", 1).to_list(5000)
    return docs


@router.post("/projects/{project_id}/activity-names/generate")
async def generate_names(project_id: str, ctx: dict = Depends(require_tenant)):
    role_required(ctx, REVIEW_ROLES)
    db = get_db()
    await _project_or_404(db, ctx, project_id)
    await db.projects.update_one(tenant_filter(ctx["tenant_id"], {"id": project_id}),
                                 {"$set": {"activity_names_job": {"status": "running",
                                                                  "started_at": utc_now().isoformat()}}})

    async def run():
        try:
            res = await generate_name_suggestions(db, ctx["tenant_id"], project_id)
            job = {"status": "done", **res}
        except Exception as exc:
            job = {"status": "failed", "error": str(exc)[:300]}
        job["finished_at"] = utc_now().isoformat()
        await db.projects.update_one(tenant_filter(ctx["tenant_id"], {"id": project_id}),
                                     {"$set": {"activity_names_job": job}})
    _spawn(run())
    return {"status": "running"}


@router.get("/projects/{project_id}/activity-names/job")
async def names_job(project_id: str, ctx: dict = Depends(require_tenant)):
    role_required(ctx, REVIEW_ROLES)
    p = await get_db().projects.find_one(tenant_filter(ctx["tenant_id"], {"id": project_id}),
                                         {"_id": 0, "activity_names_job": 1}) or {}
    return p.get("activity_names_job") or {"status": "idle"}


class NameDecision(StrictModel):
    id: str
    name: Optional[str] = Field(default=None, max_length=120)


class NameDecisions(StrictModel):
    items: List[NameDecision]


@router.post("/activity-name-suggestions/approve")
async def approve_names(payload: NameDecisions, ctx: dict = Depends(require_tenant)):
    role_required(ctx, REVIEW_ROLES)
    db = get_db()
    # Per-project access (2026-11-16): the suggestion ids come in the body,
    # so the route-level check cannot see them. Check every one BEFORE
    # anything is written, so a refused batch changes nothing (403 "You are
    # not assigned to this project" with the switch on; recorded only while
    # it is off).
    from services.project_access import check_record_access
    for it in payload.items:
        await check_record_access(ctx, "activity_name_suggestion", it.id, write=True,
                                  route="/activity-name-suggestions/approve")
    done = 0
    for it in payload.items:
        s = await db.activity_name_suggestions.find_one(
            tenant_filter(ctx["tenant_id"], {"id": it.id}), {"_id": 0})
        if not s:
            continue
        name = _clean_name((it.name or s["suggested_name"]).strip(), s.get("activity_code"))
        if not name:
            continue
        await db.tasks.update_one(tenant_filter(ctx["tenant_id"], {"id": s["task_id"]}),
                                  {"$set": {"display_name": name}})
        await db.activity_name_suggestions.update_one(
            tenant_filter(ctx["tenant_id"], {"id": it.id}),
            {"$set": {"status": "approved", "approved_name": name,
                      "decided_by": ctx["user"]["id"], "decided_at": utc_now().isoformat()}})
        done += 1
    await write_audit(tenant_id=ctx["tenant_id"], table_name="tasks", op="ACTIVITY_NAMES_APPROVED",
                      record_id=None, before=None, after={"count": done},
                      actor_id=ctx["user"]["id"], request_id=ctx["request_id"])
    return {"approved": done}


@router.post("/activity-name-suggestions/{suggestion_id}/reject")
async def reject_name(suggestion_id: str, ctx: dict = Depends(require_tenant)):
    role_required(ctx, REVIEW_ROLES)
    await get_db().activity_name_suggestions.update_one(
        tenant_filter(ctx["tenant_id"], {"id": suggestion_id}),
        {"$set": {"status": "rejected", "decided_by": ctx["user"]["id"],
                  "decided_at": utc_now().isoformat()}})
    return {"ok": True}


# ------------------------------------------------------------- logic proposals
@router.get("/projects/{project_id}/logic-proposals")
async def list_logic_proposals(project_id: str, status: str = "pending",
                               ctx: dict = Depends(require_tenant)):
    role_required(ctx, REVIEW_ROLES)
    return await get_db().logic_proposals.find(
        # Unplanned field work is not part of the schedule (2026-11-18).
        tenant_filter(ctx["tenant_id"], {"project_id": project_id, "status": status,
                                         "kind": {"$ne": "unplanned_work"}}),
        {"_id": 0}).sort("created_at", -1).to_list(500)


class PredIn(StrictModel):
    code: str
    type: str = "FS"
    lag_days: int = 0


class LogicDecision(StrictModel):
    predecessors: Optional[List[PredIn]] = None
    note: Optional[str] = Field(default=None, max_length=500)


@router.post("/logic-proposals/{proposal_id}/approve")
async def approve_logic(proposal_id: str, payload: LogicDecision, ctx: dict = Depends(require_tenant)):
    role_required(ctx, REVIEW_ROLES)
    db = get_db()
    p = await db.logic_proposals.find_one(tenant_filter(ctx["tenant_id"], {"id": proposal_id}), {"_id": 0})
    if not p or p["status"] != "pending":
        raise HTTPException(404, "Proposal not found or already decided")
    if p.get("kind") == "unplanned_work":
        raise HTTPException(422, "Unplanned work stays on daily reports and is not part of the schedule.")
    preds = ([x.model_dump() for x in payload.predecessors] if payload.predecessors is not None
             else p.get("suggested_predecessors") or [])
    for x in preds:
        if x["type"].upper() not in {"FS", "SS", "FF", "SF"}:
            raise HTTPException(422, f"Bad relationship type {x['type']}")
        x["type"] = x["type"].upper()
    proj_tasks = await db.tasks.find(
        tenant_filter(ctx["tenant_id"], {"project_id": p["project_id"], "status": {"$ne": "deleted"},
                                         "created_in_field": {"$ne": True}}),
        {"_id": 0, "activity_code": 1, "predecessors": 1}).to_list(20000)
    graph = {t["activity_code"]: [pred_code(x) for x in (t.get("predecessors") or []) if pred_code(x)]
             for t in proj_tasks}
    for x in preds:
        if x["code"] == p["activity_code"]:
            raise HTTPException(422, "An activity can't be its own predecessor")
        if x["code"] not in graph:
            raise HTTPException(422, f"Activity {x['code']} isn't in this project's schedule")
    graph[p["activity_code"]] = [x["code"] for x in preds]
    seen, stack = set(), [x["code"] for x in preds]
    while stack:
        c = stack.pop()
        if c == p["activity_code"]:
            raise HTTPException(422, "That change would create a loop in the schedule logic")
        if c not in seen:
            seen.add(c)
            stack.extend(graph.get(c, []))
    task_before = await db.tasks.find_one(tenant_filter(ctx["tenant_id"], {"id": p["task_id"]}), {"_id": 0})
    if (task_before or {}).get("created_in_field"):
        raise HTTPException(422, "Unplanned work stays on daily reports and is not part of the schedule.")
    await apply_logic_proposal(db, ctx["tenant_id"], p, preds)
    await db.logic_proposals.update_one(
        tenant_filter(ctx["tenant_id"], {"id": proposal_id}),
        {"$set": {"status": "approved", "applied_predecessors": preds, "note": payload.note,
                  "decided_by": ctx["user"]["id"], "decided_at": utc_now().isoformat()}})
    await write_audit(tenant_id=ctx["tenant_id"], table_name="tasks", op="LOGIC_CHANGE_APPROVED",
                      record_id=p["task_id"],
                      before={"predecessors": (task_before or {}).get("predecessors")},
                      after={"predecessors": preds, "proposal_id": proposal_id},
                      actor_id=ctx["user"]["id"], request_id=ctx["request_id"])
    from services.cpm import auto_recompute_after_event
    await auto_recompute_after_event(ctx["tenant_id"], p["project_id"],
                                     actor_id=ctx["user"]["id"], request_id=ctx["request_id"])
    return {"ok": True, "predecessors": preds}


@router.post("/logic-proposals/{proposal_id}/reject")
async def reject_logic(proposal_id: str, payload: LogicDecision, ctx: dict = Depends(require_tenant)):
    role_required(ctx, REVIEW_ROLES)
    res = await get_db().logic_proposals.update_one(
        tenant_filter(ctx["tenant_id"], {"id": proposal_id, "status": "pending"}),
        {"$set": {"status": "rejected", "note": payload.note, "decided_by": ctx["user"]["id"],
                  "decided_at": utc_now().isoformat()}})
    if not res.matched_count:
        raise HTTPException(404, "Proposal not found or already decided")
    return {"ok": True}


# ------------------------------------------------------------- weekly digest
# project-scope: tenant-level (secret-authenticated cron, no user; each
# project's digest goes only to that project's members, see schedule_digest)
@router.post("/cron/schedule-digest")
async def cron_schedule_digest(request: Request):
    # Cron endpoints must ack 2xx immediately; enqueue/background the actual work.
    secret = os.environ.get("WEBHOOK_CRON_SECRET") or ""
    auth = request.headers.get("authorization") or ""
    token = auth[7:] if auth.lower().startswith("bearer ") else ""
    if not secret or not token or not hmac.compare_digest(token, secret):
        raise HTTPException(401, "Unauthorized")
    run_id = request.headers.get("x-webhook-id")
    try:
        body = await request.json() if (await request.body()) else {}
    except Exception:
        raise HTTPException(400, "Invalid body")
    run_id = run_id or (body or {}).get("run_id") or utc_now().isoformat()
    db = get_db()
    try:
        await db.cron_runs.insert_one({"_id": f"schedule-digest:{run_id}", "at": utc_now().isoformat()})
    except Exception:
        return {"ok": True, "duplicate": True}
    from services.schedule_digest import run_due_digests
    _spawn(run_due_digests(db))
    return {"ok": True, "accepted": True}


@router.get("/projects/{project_id}/schedule-digest/preview")
async def digest_preview(project_id: str, ctx: dict = Depends(require_tenant)):
    role_required(ctx, REVIEW_ROLES)
    from services.schedule_digest import build_digest, digest_recipients
    db = get_db()
    await _project_or_404(db, ctx, project_id)
    d = await build_digest(db, ctx["tenant_id"], project_id)
    d["recipients"] = [u["email"] for u in await digest_recipients(db, ctx["tenant_id"], project_id)]
    return d


@router.post("/projects/{project_id}/schedule-digest/send-now")
async def digest_send_now(project_id: str, ctx: dict = Depends(require_tenant)):
    role_required(ctx, REVIEW_ROLES)
    from services.schedule_digest import send_project_digest
    db = get_db()
    proj = await _project_or_404(db, ctx, project_id)
    return await send_project_digest(db, ctx["tenant_id"], proj)


# ------------------------------------------------------------- delay preview
class ImpactIn(StrictModel):
    task_id: str
    days: float = Field(ge=0, le=3650)


class ImpactPreviewIn(StrictModel):
    impacts: List[ImpactIn]


@router.post("/projects/{project_id}/delay-impact-preview")
async def delay_impact_preview(project_id: str, payload: ImpactPreviewIn, ctx: dict = Depends(require_tenant)):
    """Which dates WOULD move if this delay were logged (nothing is saved)."""
    from services.task_status import compute_projected_finish_dates
    from services.working_days import working_days_between
    from services.project_calendar import project_holidays
    db = get_db()
    await _project_or_404(db, ctx, project_id)
    # Count moved days on the project's own holidays, like the cascade does.
    hol = await project_holidays(db, ctx["tenant_id"], project_id)
    ids = list({i.task_id for i in payload.impacts})
    if await db.tasks.count_documents(tenant_filter(ctx["tenant_id"], {"project_id": project_id, "id": {"$in": ids}})) != len(ids):
        raise HTTPException(422, "Every activity must belong to this project")
    extra: dict = {}
    for i in payload.impacts:
        extra[i.task_id] = extra.get(i.task_id, 0) + i.days
    # One load of the schedule and its delays for both walks (with and
    # without the new days); 12/09/2026 -- it used to load everything twice.
    res = await compute_projected_finish_dates(db, ctx["tenant_id"], project_id,
                                               extra_impacts=extra, dry_run=True,
                                               with_baseline=True)
    if "computed" not in res:
        return {"supported": False, "moves": [], "message": "This project's schedule engine recalculates on its own; no preview available."}
    tasks = res["tasks"]
    base = res["baseline"]
    info = {t["id"]: t for t in await db.tasks.find(
        tenant_filter(ctx["tenant_id"], {"project_id": project_id, "status": {"$ne": "deleted"}}),
        {"_id": 0, "id": 1, "activity_code": 1, "description": 1, "display_name": 1,
         "is_critical_path": 1}).to_list(20000)}

    def _cur(t):
        b = base.get(t["id"]) or (None, None, 0)
        return (b[0].isoformat() if b[0] else "", b[1].isoformat() if b[1] else "")
    moves = []
    for t in tasks:
        new = res["computed"].get(t["id"])
        if not new or not new[0] or not new[1]:
            continue
        cs, cf = _cur(t)
        ns, nf = new[0].isoformat(), new[1].isoformat()
        if (cs, cf) == (ns, nf) or not cf:
            continue
        from datetime import date as _d
        days = working_days_between(_d.fromisoformat(cf), new[1], hol)
        if days == 0 and cs == ns:
            continue
        meta = info.get(t["id"], {})
        moves.append({"task_id": t["id"], "activity_code": meta.get("activity_code"),
                      "name": meta.get("display_name") or meta.get("description"),
                      "start_from": cs, "start_to": ns, "finish_from": cf, "finish_to": nf,
                      "days": days, "direct": t["id"] in extra,
                      "critical": bool(meta.get("is_critical_path"))})
    moves.sort(key=lambda m: (not m["direct"], -m["days"]))
    cur_finish = max((v[1].isoformat() for v in base.values() if v and v[1]), default=None)
    new_finish = max((v[1].isoformat() for v in res["computed"].values() if v and v[1]), default=None)
    return {"supported": True, "moves": moves[:60], "total_moves": len(moves),
            "project_finish_from": cur_finish, "project_finish_to": new_finish}
