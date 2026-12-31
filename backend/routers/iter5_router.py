"""Iter 5 router — fills the remaining master prompt gaps in one cohesive module:

  - notifications (in-app feed + unread count + auto-create helper)
  - cost_rate_categories + cost_estimates (master prompt §17)
  - productivity rates aggregation (master prompt §16)
  - aging summary (RFIs/submittals/work_items older than N days)
  - calendars per project (master prompt §4.5)
  - trade_taxonomy CSI MasterFormat 2020 list endpoint (seeded)
  - crew_assignments + equipment_assignments (master prompt §4.6)
  - daily_report_attendance + daily_report_deliveries (§4.7)
  - work_item_history event log (§4.10)
  - admin/tenants (superadmin), admin/ai-observability, admin/productivity-dashboard
  - weather/now (Open-Meteo proxy — substitute for NOAA per master prompt §10)
  - global search across projects/tasks/rfis/work_items/specs
  - drawing-revisions inheritance helper (§8) — copy non-sketch markups forward
  - additional AI agents: work_item_assistant, change_order_assistant, polygon_suggester
"""
import os
import re
import json
import requests
from datetime import datetime, timezone, timedelta, date
from fastapi import APIRouter, Depends, HTTPException, BackgroundTasks, Query
from typing import Optional, Literal, List
from pydantic import Field, field_validator
from services.anthropic_compat import LlmChat, UserMessage
from database import get_db, tenant_filter
from models import gen_id, utc_now, StrictModel, ReadModel, Money, LongText, ShortText, NonNegativeDays
from auth import require_tenant, require_daily_report_writer, can_manage_project_members, ensure_not_read_only
from services.project_scope import require_project, require_project_if_given
from services.edit_permissions import ensure_can_change_draft, ensure_can_change_linked_report
from services.project_access import (
    check_project_access, check_record_access, is_enforced,
    allowed_project_ids, project_scope_filter, require_full_admin,
    resolve_project_id,
)
from services.ai_agents import _new_chat, MODEL_NAME, MODEL_PROVIDER, _track_usage

router = APIRouter(tags=["iter5"])

# Per-project access (2026-11-16). Routes with a project id or a project
# record id in the URL are checked by the route-level dependency
# (services/project_access.enforce_project_scope). The handlers below add
# the checks the URL cannot carry: project ids and record ids sent in the
# request body, and lists that span several projects. Routes marked
# "# project-scope: tenant-level" hold company-wide data on purpose.


# ============================================================
# NOTIFICATIONS  (master prompt §23)
# ============================================================
class Notification(ReadModel):
    id: str
    tenant_id: str
    user_id: Optional[str] = None
    kind: str
    title: str
    body: Optional[str] = None
    entity_type: Optional[str] = None
    entity_id: Optional[str] = None
    # The project the notification is about (2026-11-16). Older rows have
    # none; they stay visible to everyone they were addressed to.
    project_id: Optional[str] = None
    read_at: Optional[str] = None
    created_at: str


async def emit_notification(
    *, tenant_id: str, user_id: Optional[str], kind: str, title: str,
    body: Optional[str] = None, entity_type: Optional[str] = None,
    entity_id: Optional[str] = None, project_id: Optional[str] = None,
):
    """Store an in-app notification and push it to open sockets.

    project_id (2026-11-16): the project the notification is about. When the
    caller does not pass it, it is worked out from entity_type / entity_id
    when that record belongs to a project. With per-project access on, a
    notification about a project is only listed for, and only pushed to,
    people who may see that project. A notification with no project stays
    visible as before."""
    db = get_db()
    if not project_id and entity_type and entity_id:
        try:
            project_id = await resolve_project_id({}, entity_type, entity_id)
        except Exception:
            project_id = None
    doc = {
        "id": gen_id(), "tenant_id": tenant_id, "user_id": user_id,
        "kind": kind, "title": title, "body": body,
        "entity_type": entity_type, "entity_id": entity_id,
        "project_id": project_id,
        "read_at": None, "created_at": utc_now().isoformat(),
    }
    await db.notifications.insert_one(doc.copy())
    # Real-time fan-out (master prompt §23)
    try:
        from routers.ws_router import broadcast
        await broadcast(tenant_id, {"kind": "notification", "payload": {**doc}})
    except Exception:
        pass
    return doc


@router.get("/notifications", response_model=list[Notification])
async def list_notifications(unread_only: bool = False, limit: int = 50, ctx: dict = Depends(require_tenant)):
    db = get_db()
    f = tenant_filter(ctx["tenant_id"], {
        "$or": [{"user_id": ctx["user"]["id"]}, {"user_id": None}],
    })
    if unread_only:
        f["read_at"] = None
    # Notifications with no project stay visible (company-wide before).
    f = await project_scope_filter(ctx, f, include_company_level=True)
    docs = await db.notifications.find(f, {"_id": 0}).sort("created_at", -1).limit(limit).to_list(limit)
    return [Notification(**d) for d in docs]


@router.get("/notifications/unread-count")
async def unread_count(ctx: dict = Depends(require_tenant)):
    """Followup-fix 2 (2026-05-07): explicit try/except so a missing
    notifications collection or transient DB hiccup returns {count: 0}
    instead of bubbling a 500. The sidebar polls this every 60s; one
    hiccup shouldn't fill the user's console with errors."""
    try:
        db = get_db()
        f = tenant_filter(ctx["tenant_id"], {
            "$or": [{"user_id": ctx["user"]["id"]}, {"user_id": None}],
            "read_at": None,
        })
        # Same rule as the list: notifications with no project stay counted.
        f = await project_scope_filter(ctx, f, include_company_level=True)
        n = await db.notifications.count_documents(f)
        return {"count": n}
    except Exception:
        return {"count": 0}


@router.post("/notifications/{notification_id}/mark-read")
async def mark_notif_read(notification_id: str, ctx: dict = Depends(require_tenant)):
    db = get_db()
    await db.notifications.update_one(
        tenant_filter(ctx["tenant_id"], {"id": notification_id}),
        {"$set": {"read_at": utc_now().isoformat()}},
    )
    return {"ok": True}


@router.post("/notifications/mark-all-read")
async def mark_all_read(ctx: dict = Depends(require_tenant)):
    db = get_db()
    # Only the notifications this person can see are marked.
    f = await project_scope_filter(
        ctx,
        tenant_filter(ctx["tenant_id"], {"$or": [{"user_id": ctx["user"]["id"]}, {"user_id": None}], "read_at": None}),
        include_company_level=True,
    )
    res = await db.notifications.update_many(
        f, {"$set": {"read_at": utc_now().isoformat()}},
    )
    return {"updated": res.modified_count}


# ============================================================
# COST RATE LIBRARY  (master prompt §17)
# ============================================================
class CostRateCategoryCreate(StrictModel):
    code: ShortText
    name: ShortText
    unit: ShortText = "hour"  # hour|sqft|cy|lf|each
    base_rate_usd: Money
    prevailing_wage_rate_usd: Optional[Money] = None
    trade_code: Optional[ShortText] = None
    notes: Optional[LongText] = None
    effective_start: Optional[str] = None
    effective_end: Optional[str] = None


class CostRateCategory(ReadModel):
    id: str
    tenant_id: str
    code: str
    name: str
    unit: str
    base_rate_usd: float
    prevailing_wage_rate_usd: Optional[float] = None
    trade_code: Optional[str] = None
    notes: Optional[str] = None
    effective_start: Optional[str] = None
    effective_end: Optional[str] = None
    created_at: str


# project-scope: tenant-level (company cost rate library)
@router.post("/cost-rates", response_model=CostRateCategory)
async def create_rate(payload: CostRateCategoryCreate, ctx: dict = Depends(require_tenant)):
    db = get_db()
    if await db.cost_rate_categories.find_one(tenant_filter(ctx["tenant_id"], {"code": payload.code}), {"_id": 0}):
        raise HTTPException(409, "Rate code exists")
    doc = payload.model_dump(mode="json")
    doc.update({
        "id": gen_id(), "tenant_id": ctx["tenant_id"],
        "created_at": utc_now().isoformat(),
    })
    await db.cost_rate_categories.insert_one(doc.copy())
    return CostRateCategory(**doc)


# project-scope: tenant-level (company cost rate library)
@router.get("/cost-rates", response_model=list[CostRateCategory])
async def list_rates(ctx: dict = Depends(require_tenant)):
    db = get_db()
    docs = await db.cost_rate_categories.find(tenant_filter(ctx["tenant_id"]), {"_id": 0}).sort("code", 1).to_list(2000)
    return [CostRateCategory(**d) for d in docs]


class CostRateUpdate(StrictModel):
    base_rate_usd: Optional[Money] = None
    prevailing_wage_rate_usd: Optional[Money] = None
    name: Optional[ShortText] = None
    notes: Optional[LongText] = None


# project-scope: tenant-level (company cost rate library)
@router.patch("/cost-rates/{rate_id}", response_model=CostRateCategory)
async def update_rate(rate_id: str, payload: CostRateUpdate, ctx: dict = Depends(require_tenant)):
    db = get_db()
    updates = {k: v for k, v in payload.model_dump(mode="json").items() if v is not None}
    res = await db.cost_rate_categories.update_one(
        tenant_filter(ctx["tenant_id"], {"id": rate_id}), {"$set": updates},
    )
    if not res.matched_count:
        raise HTTPException(404)
    doc = await db.cost_rate_categories.find_one(tenant_filter(ctx["tenant_id"], {"id": rate_id}), {"_id": 0})
    return CostRateCategory(**doc)


class CostEstimateRequest(StrictModel):
    project_id: str
    line_items: list[dict]  # [{rate_code, quantity}]
    apply_prevailing_wage: bool = False


@router.post("/cost-estimates")
async def estimate_cost(payload: CostEstimateRequest, ctx: dict = Depends(require_tenant)):
    db = get_db()
    # Unknown project: 404 as before. Not assigned (switch on): 403.
    proj = await require_project(ctx, payload.project_id, projection={"_id": 0})
    apply_pw = payload.apply_prevailing_wage or bool(proj.get("prevailing_wage_required"))
    lines: list[dict] = []
    total = 0.0
    for li in payload.line_items:
        rate = await db.cost_rate_categories.find_one(
            tenant_filter(ctx["tenant_id"], {"code": li.get("rate_code")}), {"_id": 0},
        )
        if not rate:
            lines.append({"rate_code": li.get("rate_code"), "error": "rate not found"})
            continue
        qty = float(li.get("quantity") or 0)
        unit_rate = rate["base_rate_usd"]
        if apply_pw and rate.get("prevailing_wage_rate_usd"):
            unit_rate = rate["prevailing_wage_rate_usd"]
        line_total = round(qty * unit_rate, 2)
        total += line_total
        lines.append({
            "rate_code": rate["code"], "name": rate["name"], "unit": rate["unit"],
            "quantity": qty, "unit_rate": unit_rate, "line_total": line_total,
        })
    return {
        "project_id": payload.project_id,
        "applied_prevailing_wage": apply_pw,
        "lines": lines,
        "total_usd": round(total, 2),
        "computed_at": utc_now().isoformat(),
    }


# ============================================================
# PRODUCTIVITY DASHBOARD (master prompt §16)
# ============================================================
@router.get("/productivity-rates")
async def productivity_rates(project_id: Optional[str] = None, days: int = 90, ctx: dict = Depends(require_tenant)):
    db = get_db()
    cutoff = (datetime.now(timezone.utc) - timedelta(days=days)).date().isoformat()
    f = tenant_filter(ctx["tenant_id"], {"date": {"$gte": cutoff}})
    if project_id:
        # Checked by the route-level dependency (project_id query parameter).
        f["project_id"] = project_id
    else:
        f = await project_scope_filter(ctx, f)
    pipeline = [
        {"$match": f},
        {"$group": {
            "_id": {"trade": "$trade", "location_id": "$location_id"},
            "total_hours": {"$sum": "$hours_worked"},
            "total_pct_delta": {"$sum": "$pct_delta"},
            "sample_size": {"$sum": 1},
        }},
        {"$sort": {"sample_size": -1}},
    ]
    rates = []
    async for r in db.productivity_observations.aggregate(pipeline):
        hours = float(r.get("total_hours") or 0)
        delta = float(r.get("total_pct_delta") or 0)
        if hours > 0 and delta > 0:
            rates.append({
                "trade": r["_id"]["trade"],
                "location_id": r["_id"]["location_id"],
                "hours_per_pct_point": round(hours / delta, 2),
                "sample_size": r["sample_size"],
                "total_hours": hours,
            })
    # Location names so the page never shows a raw id. One look-up for all
    # rows, limited to this company; a missing location gives None and the
    # page shows a plain "Location not found" instead.
    loc_ids = sorted({r["location_id"] for r in rates if r.get("location_id")})
    names = {}
    if loc_ids:
        async for loc in db.locations.find(
                tenant_filter(ctx["tenant_id"], {"id": {"$in": loc_ids}}),
                {"_id": 0, "id": 1, "name": 1, "code": 1}):
            names[loc["id"]] = loc.get("name") or loc.get("code")
    for r in rates:
        r["location_name"] = names.get(r.get("location_id")) if r.get("location_id") else None
    return {
        "window_days": days,
        "computed_at": utc_now().isoformat(),
        "rates": rates,
    }


# ============================================================
# AGING SUMMARY  (sidebar smart badges)
# ============================================================
@router.get("/aging-summary")
async def aging_summary(ctx: dict = Depends(require_tenant)):
    """Followup-fix 2 (2026-05-07): now sources aging from
    gating_entities.current_age_working_days (the C3a working-day-aware
    aging clock) instead of calendar-day deltas against per-collection
    timestamps. Emits both new (_wd suffix) and legacy (_d suffix)
    field names so frontend can migrate at its own pace.

    Working-day aging requires a per-row compute (the gating service
    runs the project_calendar_days walk). For badge counts at sidebar
    poll cadence we approximate: pull lightweight gating_entities rows
    by status, run compute_age_fields only on rows that COULD be over
    SLA based on calendar-day age first (cheap pre-filter), then count.

    Approvals stay sourced from approvals collection -- they're not
    yet wrapped in gating_entities."""
    db = get_db()
    # Only the caller's projects are counted (switch on).
    f = await project_scope_filter(ctx, tenant_filter(ctx["tenant_id"]))
    now = datetime.now(timezone.utc)

    # Fast path -- pull all open gating_entities once and bucket by type.
    # Cap to 500 rows; if a tenant has more than 500 OPEN gates the badge
    # just shows the lower-bound count, which is fine for a sidebar
    # widget (the actual /aging page does the full enumeration).
    OPEN = ("draft", "submitted", "open", "under_review", "awaiting_clarification")
    ges = await db.gating_entities.find(
        {**f, "status": {"$in": list(OPEN)}},
        {"_id": 0, "id": 1, "tenant_id": 1, "project_id": 1,
         "entity_type": 1, "submitted_at": 1, "sla_working_days": 1, "status": 1},
    ).to_list(500)

    rfis_over = 0
    submittals_over = 0
    work_items_over = 0
    if ges:
        from services.gating_entities import compute_age_fields
        for g in ges:
            sla = int(g.get("sla_working_days") or 0)
            if sla <= 0:
                continue
            # Cheap pre-filter: skip rows whose calendar-day age can't
            # possibly exceed the SLA's working-day budget (working days
            # <= calendar days). If cal_age <= sla_wd, the row is
            # guaranteed under SLA and we can skip the calendar walk.
            sub_iso = g.get("submitted_at")
            if not sub_iso:
                continue
            try:
                sd = date.fromisoformat(str(sub_iso)[:10])
            except Exception:
                continue
            cal_age = (now.date() - sd).days
            if cal_age <= sla:
                continue
            age = await compute_age_fields(g)
            if not age.get("is_over_sla"):
                continue
            etype = g.get("entity_type") or ""
            if etype == "rfi":
                rfis_over += 1
            elif etype == "submittal":
                submittals_over += 1
            elif etype in ("field_issue", "work_item"):
                work_items_over += 1

    # Approvals: kept on the approvals collection. 3-calendar-day SLA
    # for badge purposes (matches legacy behavior).
    apv_cut = (now - timedelta(days=3)).isoformat()
    try:
        approvals_over = await db.approvals.count_documents(
            {**f, "status": "pending", "proposed_at": {"$lte": apv_cut}},
        )
    except Exception:
        approvals_over = 0

    return {
        # New, spec-aligned field names (working-day aware).
        "rfis_over_5wd": rfis_over,
        "submittals_over_14wd": submittals_over,
        "work_items_over_7wd": work_items_over,
        "approvals_over_3wd": approvals_over,
        # Legacy field names kept for one-version backwards compat
        # with the existing Sidebar.jsx + Aging.jsx readers. Drop in
        # a future cleanup once both surfaces consume the _wd names.
        "rfis_over_5d": rfis_over,
        "submittals_over_14d": submittals_over,
        "work_items_over_7d": work_items_over,
        "approvals_over_3d": approvals_over,
    }


# ============================================================
# CALENDARS (master prompt §4.5)
# ============================================================
class CalendarCreate(StrictModel):
    project_id: Optional[str] = None
    name: ShortText
    work_hours_per_day: float = 8
    work_days_per_week: int = 5
    holidays: list[str] = Field(default_factory=list)
    exceptions: list[dict] = Field(default_factory=list)


@router.post("/calendars")
async def create_cal(payload: CalendarCreate, ctx: dict = Depends(require_tenant)):
    db = get_db()
    # A company-wide calendar has no project_id and stays allowed; a
    # project calendar must name a project in the caller's company.
    await require_project_if_given(ctx, payload.project_id)
    if payload.project_id and not can_manage_project_members(ctx["user"].get("role")):
        # A project calendar becomes the project's working-day calendar
        # (holidays move delay and look-ahead dates), so it is a project
        # setting: admin or project manager only, like editing the project.
        raise HTTPException(
            403, "Only an admin or project manager can set a project's calendar. Ask your project manager.")
    doc = payload.model_dump(mode="json")
    doc.update({
        "id": gen_id(), "tenant_id": ctx["tenant_id"],
        "created_at": utc_now().isoformat(),
    })
    await db.calendars.insert_one(doc.copy())
    if payload.project_id:
        # Creating a calendar for a project makes it that project's
        # calendar (2026-11-30 re-check: it was never linked, so the
        # project's holidays were ignored everywhere).
        await db.projects.update_one(
            tenant_filter(ctx["tenant_id"], {"id": payload.project_id}),
            {"$set": {"calendar_id": doc["id"]}},
        )
    return doc


@router.get("/calendars")
async def list_cal(project_id: Optional[str] = None, ctx: dict = Depends(require_tenant)):
    db = get_db()
    f = tenant_filter(ctx["tenant_id"])
    if project_id:
        f["$or"] = [{"project_id": project_id}, {"project_id": None}]
    else:
        # Company-wide calendars (no project) stay listed.
        f = await project_scope_filter(ctx, f, include_company_level=True)
    docs = await db.calendars.find(f, {"_id": 0}).to_list(100)
    return docs


# ============================================================
# CREW + EQUIPMENT ASSIGNMENTS (§4.6)
# ============================================================
class CrewAssignmentCreate(StrictModel):
    crew_id: str
    project_id: str
    schedule_activity_id: Optional[str] = None
    start_date: str
    end_date: str
    pct_capacity: float = 100
    notes: Optional[LongText] = None


@router.post("/crew-assignments")
async def create_crew_assign(payload: CrewAssignmentCreate, ctx: dict = Depends(require_tenant)):
    db = get_db()
    # The project must belong to the caller's company (404 otherwise).
    await require_project(ctx, payload.project_id)
    doc = payload.model_dump(mode="json")
    doc.update({
        "id": gen_id(), "tenant_id": ctx["tenant_id"], "status": "active",
        "created_by": ctx["user"]["id"], "created_at": utc_now().isoformat(),
    })
    await db.crew_assignments.insert_one(doc.copy())
    return doc


@router.get("/crew-assignments")
async def list_crew_assign(project_id: Optional[str] = None, ctx: dict = Depends(require_tenant)):
    db = get_db()
    f = tenant_filter(ctx["tenant_id"])
    if project_id:
        f["project_id"] = project_id
    else:
        f = await project_scope_filter(ctx, f)
    docs = await db.crew_assignments.find(f, {"_id": 0}).to_list(2000)
    return docs


class EquipAssignmentCreate(StrictModel):
    equipment_id: str
    project_id: str
    schedule_activity_id: Optional[str] = None
    start_date: str
    end_date: str
    notes: Optional[LongText] = None


@router.post("/equipment-assignments")
async def create_equip_assign(payload: EquipAssignmentCreate, ctx: dict = Depends(require_tenant)):
    db = get_db()
    # The project must belong to the caller's company (404 otherwise).
    await require_project(ctx, payload.project_id)
    doc = payload.model_dump(mode="json")
    doc.update({
        "id": gen_id(), "tenant_id": ctx["tenant_id"], "status": "active",
        "created_by": ctx["user"]["id"], "created_at": utc_now().isoformat(),
    })
    await db.equipment_assignments.insert_one(doc.copy())
    return doc


@router.get("/equipment-assignments")
async def list_equip_assign(project_id: Optional[str] = None, ctx: dict = Depends(require_tenant)):
    db = get_db()
    f = tenant_filter(ctx["tenant_id"])
    if project_id:
        f["project_id"] = project_id
    else:
        f = await project_scope_filter(ctx, f)
    docs = await db.equipment_assignments.find(f, {"_id": 0}).to_list(2000)
    return docs


# ============================================================
# DAILY REPORT ATTENDANCE + DELIVERIES (§4.7)
# ============================================================
class AttendanceEntry(StrictModel):
    daily_report_id: str
    person_id: Optional[str] = None
    name: Optional[ShortText] = None
    crew_id: Optional[str] = None
    hours_on_site: float = 8.0
    role: Optional[ShortText] = None
    notes: Optional[LongText] = None
    # Required (10-500 characters) when the report is already submitted or
    # approved and the caller is not an admin or project manager.
    add_reason: Optional[str] = Field(default=None, max_length=500)


@router.post("/daily-report-attendance", dependencies=[Depends(require_daily_report_writer)])
async def add_attendance(payload: AttendanceEntry, ctx: dict = Depends(require_tenant)):
    db = get_db()
    dr = await db.daily_reports.find_one(
        tenant_filter(ctx["tenant_id"], {"id": payload.daily_report_id}),
        {"_id": 0, "id": 1, "project_id": 1, "status": 1, "prepared_by": 1, "created_by": 1},
    )
    if not dr:
        raise HTTPException(404, "Daily report not found")
    # The report's project must be one the caller is assigned to (403 on
    # this save, so a phone keeps it queued).
    await check_project_access(ctx, dr.get("project_id"), write=True)
    # A draft is changed only by its author, an admin or a project manager;
    # a submitted or approved report by its author, an admin or a project
    # manager with a reason (12/08/2026).
    ensure_can_change_draft(ctx, dr)
    from services.edit_permissions import (
        enforce_locked_report_rules, record_locked_change, LockedChange, _LOCKED_STATUSES,
    )
    locked_change = LockedChange()
    if dr.get("status") in _LOCKED_STATUSES:
        locked_change = await enforce_locked_report_rules(
            ctx, payload, action="add", reason=payload.add_reason, event_type="attendance",
        )
    doc = payload.model_dump(mode="json")
    doc.pop("add_reason", None)
    doc.update({"id": gen_id(), "tenant_id": ctx["tenant_id"], "created_at": utc_now().isoformat()})
    await db.daily_report_attendance.insert_one(doc.copy())
    await record_locked_change(ctx, locked_change, collection="daily_report_attendance",
                               record_id=doc["id"], action="add", after=doc)
    doc.pop("_id", None)
    return doc


@router.get("/daily-reports/{daily_report_id}/attendance")
async def list_attendance(daily_report_id: str, ctx: dict = Depends(require_tenant)):
    db = get_db()
    # Unknown or another company's report: 404 like every report page.
    from services.parent_lookup import require_parent
    await require_parent(ctx, "daily_reports", daily_report_id, "Daily report not found", db=db)
    docs = await db.daily_report_attendance.find(
        tenant_filter(ctx["tenant_id"], {"daily_report_id": daily_report_id}), {"_id": 0},
    ).to_list(500)
    return docs


@router.delete("/daily-report-attendance/{entry_id}", dependencies=[Depends(require_daily_report_writer)])
async def remove_attendance(entry_id: str, ctx: dict = Depends(require_tenant),
                            reason: Optional[str] = None,
                            edit_reason: Optional[str] = None):
    db = get_db()
    entry = await db.daily_report_attendance.find_one(
        tenant_filter(ctx["tenant_id"], {"id": entry_id}), {"_id": 0},
    )
    locked_change = None
    if entry and entry.get("daily_report_id"):
        dr = await db.daily_reports.find_one(
            tenant_filter(ctx["tenant_id"], {"id": entry["daily_report_id"]}),
            {"_id": 0, "status": 1, "prepared_by": 1, "created_by": 1},
        )
        # A draft is changed only by its author, an admin or a project
        # manager; a submitted or approved report by its author, an admin
        # or a project manager with a reason (12/08/2026).
        ensure_can_change_draft(ctx, dr)
        from services.edit_permissions import enforce_locked_report_rules, _LOCKED_STATUSES
        if (dr or {}).get("status") in _LOCKED_STATUSES:
            locked_change = await enforce_locked_report_rules(
                ctx, entry, action="delete", reason=edit_reason or reason,
                event_type="attendance", event_id=entry_id,
            )
    res = await db.daily_report_attendance.delete_one(tenant_filter(ctx["tenant_id"], {"id": entry_id}))
    if not res.deleted_count:
        raise HTTPException(404)
    if locked_change:
        from services.edit_permissions import record_locked_change
        await record_locked_change(ctx, locked_change, collection="daily_report_attendance",
                                   record_id=entry_id, action="delete", before=entry)
    return {"ok": True}


# ============================================================
# COMPARE-TO-YESTERDAY  (§10)
# ============================================================
@router.get("/daily-reports/{daily_report_id}/compare-yesterday")
async def compare_yesterday(daily_report_id: str, ctx: dict = Depends(require_tenant)):
    db = get_db()
    dr = await db.daily_reports.find_one(tenant_filter(ctx["tenant_id"], {"id": daily_report_id}), {"_id": 0})
    if not dr:
        raise HTTPException(404)
    today_d = date.fromisoformat(dr["report_date"])
    y_d = (today_d - timedelta(days=1)).isoformat()
    yesterday = await db.daily_reports.find_one(
        tenant_filter(ctx["tenant_id"], {"project_id": dr["project_id"], "report_date": y_d}), {"_id": 0},
    )
    today_rows = await db.daily_report_activities.find({"daily_report_id": daily_report_id}, {"_id": 0}).to_list(500)
    yesterday_rows = []
    if yesterday:
        yesterday_rows = await db.daily_report_activities.find({"daily_report_id": yesterday["id"]}, {"_id": 0}).to_list(500)

    y_by_act = {r["schedule_activity_id"]: r for r in yesterday_rows}
    diffs = []
    for r in today_rows:
        prev = y_by_act.get(r["schedule_activity_id"])
        diffs.append({
            "activity_code": r.get("activity_code"),
            "description": r.get("activity_description"),
            "today_pct": r.get("pct_complete_end_of_day"),
            "yesterday_pct": prev.get("pct_complete_end_of_day") if prev else None,
            "delta_pct": (r.get("pct_complete_end_of_day", 0) or 0) - (prev.get("pct_complete_end_of_day", 0) if prev else 0),
            "today_hours": r.get("hours_worked"),
            "yesterday_hours": prev.get("hours_worked") if prev else None,
        })
    return {
        "today_date": dr["report_date"],
        "yesterday_date": y_d if yesterday else None,
        "yesterday_found": bool(yesterday),
        "rows": diffs,
    }


# ============================================================
# WORK ITEM HISTORY (§4.10) — emit events on status change
# ============================================================
@router.get("/work-items/{wi_id}/history")
async def get_wi_history(wi_id: str, ctx: dict = Depends(require_tenant)):
    db = get_db()
    # Unknown or another company's field issue: 404 like every record page.
    from services.parent_lookup import require_parent
    await require_parent(ctx, "work_items", wi_id, "Field issue not found", db=db)
    docs = await db.work_item_history.find(
        tenant_filter(ctx["tenant_id"], {"work_item_id": wi_id}), {"_id": 0},
    ).sort("created_at", 1).to_list(500)
    return docs


class WorkItemUpdate(StrictModel):
    status: Optional[str] = None
    closure_summary: Optional[LongText] = None
    actual_cost_impact: Optional[Money] = None
    # Never negative (regression 12/31/2026 round 5, as the estimate).
    actual_time_impact_days: Optional[NonNegativeDays] = None
    owned_by: Optional[ShortText] = None
    target_resolution_date: Optional[str] = None


@router.patch("/work-items/{wi_id}")
async def update_work_item(wi_id: str, payload: WorkItemUpdate, ctx: dict = Depends(require_tenant)):
    db = get_db()
    # Read-only roles may not change field issues.
    from services.record_roles import ensure_field_issue_writer
    ensure_field_issue_writer(ctx)
    updates = {k: v for k, v in payload.model_dump(mode="json").items() if v is not None}
    before = await db.work_items.find_one(tenant_filter(ctx["tenant_id"], {"id": wi_id}), {"_id": 0})
    if not before:
        raise HTTPException(404)
    if "status" in updates and updates["status"] in ("resolved", "closed") and not before.get("closed_at"):
        updates["closed_at"] = utc_now().isoformat()
        updates["closed_by"] = ctx["user"]["id"]
    await db.work_items.update_one(tenant_filter(ctx["tenant_id"], {"id": wi_id}), {"$set": updates})
    after = await db.work_items.find_one(tenant_filter(ctx["tenant_id"], {"id": wi_id}), {"_id": 0})
    if before.get("status") != after.get("status"):
        await db.work_item_history.insert_one({
            "id": gen_id(), "tenant_id": ctx["tenant_id"], "work_item_id": wi_id,
            "event_type": "status_changed",
            "event_data": {"from": before.get("status"), "to": after.get("status")},
            "actor": ctx["user"]["id"], "created_at": utc_now().isoformat(),
        })
        # Notification
        await emit_notification(
            tenant_id=ctx["tenant_id"], user_id=before.get("opened_by"),
            kind="work_item_status",
            title=f"Field issue: {before['title'][:60]}",
            body=f"Status: {before.get('status')} → {after.get('status')}",
            entity_type="work_item", entity_id=wi_id,
        )
    return after


# ============================================================
# WEATHER (Open-Meteo proxy — substitute for NOAA per master prompt §10)
# ============================================================
#
# 12/09/2026 regression fixes:
#   * The provider call used to run requests.get(timeout=10) directly inside
#     this async handler, so the single server process stopped answering
#     everyone while it waited (up to 10 s when the weather service was
#     slow). It now runs on a worker thread with a 5 s limit, and answers
#     are kept for 10 minutes per rounded location so a page that asks
#     several times does not call the provider again.
#   * Impossible coordinates get a plain 422 from the parameter checks, and
#     a provider failure answers a plain 502 message; the provider's web
#     address and raw error stay in the server log only.
WEATHER_TIMEOUT_S = 5
WEATHER_CACHE_TTL_S = 600
WEATHER_CACHE_MAX = 2000
WEATHER_UNAVAILABLE = "The weather service didn't answer. Try again in a few minutes."
_weather_cache: dict = {}


def _weather_cache_key(lat: float, lng: float) -> tuple:
    # About 1 km: close enough for "current weather at the site".
    return (round(lat, 2), round(lng, 2))


def _fetch_open_meteo(lat: float, lng: float) -> dict:
    r = requests.get(
        "https://api.open-meteo.com/v1/forecast",
        params={
            "latitude": lat, "longitude": lng,
            "current": "temperature_2m,precipitation,wind_speed_10m,weather_code",
            "daily": "temperature_2m_max,temperature_2m_min,precipitation_sum",
            "temperature_unit": "fahrenheit",
            "wind_speed_unit": "mph",
            "precipitation_unit": "inch",
            "timezone": "auto",
        },
        timeout=WEATHER_TIMEOUT_S,
    )
    r.raise_for_status()
    return r.json()


# project-scope: tenant-level (public weather lookup by coordinates)
@router.get("/weather/now")
async def weather_now(lat: float = Query(..., ge=-90, le=90),
                      lng: float = Query(..., ge=-180, le=180),
                      ctx: dict = Depends(require_tenant)):
    """Open-Meteo (no API key) — current weather for daily report auto-fill."""
    import asyncio
    import logging
    import time as _time
    key = _weather_cache_key(lat, lng)
    now = _time.monotonic()
    hit = _weather_cache.get(key)
    if hit and now - hit[0] < WEATHER_CACHE_TTL_S:
        data = hit[1]
    else:
        try:
            data = await asyncio.to_thread(_fetch_open_meteo, lat, lng)
        except Exception as e:
            logging.getLogger(__name__).warning(
                "weather_now provider error lat=%s lng=%s: %s", lat, lng, e)
            raise HTTPException(502, WEATHER_UNAVAILABLE)
        if len(_weather_cache) >= WEATHER_CACHE_MAX:
            # Drop expired entries; if still full, start over.
            for k in [k for k, v in _weather_cache.items()
                      if now - v[0] >= WEATHER_CACHE_TTL_S]:
                _weather_cache.pop(k, None)
            if len(_weather_cache) >= WEATHER_CACHE_MAX:
                _weather_cache.clear()
        _weather_cache[key] = (now, data)
    cur = data.get("current", {})
    daily = data.get("daily", {})
    code = cur.get("weather_code", 0)
    cond_map = {
        0: "clear", 1: "mainly clear", 2: "partly cloudy", 3: "overcast",
        45: "fog", 48: "fog", 51: "drizzle", 53: "drizzle", 55: "drizzle",
        61: "light rain", 63: "rain", 65: "heavy rain",
        71: "light snow", 73: "snow", 75: "heavy snow",
        80: "showers", 81: "showers", 82: "heavy showers",
        95: "thunderstorm", 96: "thunderstorm", 99: "thunderstorm",
    }
    return {
        "weather_temp_high_f": (daily.get("temperature_2m_max") or [None])[0],
        "weather_temp_low_f": (daily.get("temperature_2m_min") or [None])[0],
        "weather_conditions": cond_map.get(code, "unknown"),
        "weather_precipitation_in": (daily.get("precipitation_sum") or [None])[0],
        "current_temp_f": cur.get("temperature_2m"),
        "wind_mph": cur.get("wind_speed_10m"),
        "fetched_at": utc_now().isoformat(),
    }


# ============================================================
# GLOBAL SEARCH
# ============================================================
@router.get("/search")
async def global_search(q: str, limit: int = 10, ctx: dict = Depends(require_tenant)):
    """Search across projects, tasks, RFIs, work items, specs."""
    if not q.strip() or len(q.strip()) < 2:
        return {"results": []}
    db = get_db()
    rgx = re.compile(re.escape(q.strip()), re.IGNORECASE)
    f = tenant_filter(ctx["tenant_id"])
    out = []
    # Per-project access: with the switch on, only the caller's projects
    # (and their records) are searched. Unchanged when off.
    pf = await project_scope_filter(ctx, f)                 # records with project_id
    projf = await project_scope_filter(ctx, f, field="id")  # the projects themselves
    specf = await _spec_section_scope(ctx, f)               # spec sections (keyed by spec)

    projects = await db.projects.find({**projf, "name": rgx}, {"_id": 0, "id": 1, "name": 1}).limit(limit).to_list(limit)
    out.extend([{"type": "project", "id": p["id"], "label": p["name"], "route": "/projects"} for p in projects])

    # 2026-11-30 staging regression: an activity code that exists on several
    # projects showed the same line once per project with nothing to tell
    # them apart, and deleted records were included. Project records now
    # carry the project's name (in the label, and as project_id/project_name
    # so the screen can switch to that project), deleted rows are left out,
    # and lines that would read exactly the same are shown once.
    live = {"status": {"$ne": "deleted"}}
    tasks = await db.tasks.find({**pf, **live, "$or": [{"description": rgx}, {"activity_code": rgx}]}, {"_id": 0, "id": 1, "activity_code": 1, "description": 1, "project_id": 1}).limit(limit * 3).to_list(limit * 3)
    rfis = await db.rfis.find({**pf, **live, "$or": [{"subject": rgx}, {"rfi_number": rgx}]}, {"_id": 0, "id": 1, "rfi_number": 1, "subject": 1, "project_id": 1}).limit(limit).to_list(limit)
    wis = await db.work_items.find({**pf, **live, "$or": [{"title": rgx}, {"description": rgx}]}, {"_id": 0, "id": 1, "title": 1, "project_id": 1}).limit(limit).to_list(limit)
    pids = sorted({d.get("project_id") for d in (*tasks, *rfis, *wis) if d.get("project_id")})
    pnames: dict = {}
    if pids:
        for p in await db.projects.find({**f, "id": {"$in": pids}}, {"_id": 0, "id": 1, "name": 1}).to_list(len(pids)):
            pnames[p["id"]] = p.get("name") or ""
    _search_add_records(out, tasks, rfis, wis, pnames, limit)

    specs = await db.spec_sections.find({**specf, "$or": [{"section_title": rgx}, {"text_content": rgx}]}, {"_id": 0, "id": 1, "section_code": 1, "section_title": 1}).limit(limit).to_list(limit)
    out.extend([{"type": "spec_section", "id": s["id"], "label": f"{s['section_code']} {s['section_title']}", "route": "/specs"} for s in specs])

    return {"results": out[: limit * 4]}


def _search_add_records(out: list, tasks: list, rfis: list, wis: list,
                        pnames: dict, limit: int) -> None:
    """Append task, RFI and field-issue search results to `out`: each
    label ends with its project's name, and a line that would read exactly
    like one already listed is skipped. At most `limit` activities."""
    seen = {(o["type"], o["label"]) for o in out}

    def add(item: dict, doc: dict) -> bool:
        pid = doc.get("project_id")
        if pid:
            item["project_id"] = pid
            name = pnames.get(pid)
            if name:
                item["project_name"] = name
                item["label"] = f"{item['label']} · {name}"
        key = (item["type"], item["label"])
        if key in seen:
            return False
        seen.add(key)
        out.append(item)
        return True

    n = 0
    for t in tasks:
        if n >= limit:
            break
        label = f"[{t.get('activity_code') or ''}] {t.get('description') or ''}".strip()
        n += add({"type": "task", "id": t["id"], "label": label, "route": "/tasks"}, t)
    for r in rfis:
        label = f"{r.get('rfi_number') or ''} {r.get('subject') or ''}".strip()
        add({"type": "rfi", "id": r["id"], "label": label, "route": "/rfis"}, r)
    for w in wis:
        add({"type": "work_item", "id": w["id"], "label": w.get("title") or "", "route": "/work-items"}, w)


async def _spec_section_scope(ctx: dict, query: dict) -> dict:
    """Spec sections carry no project_id; they belong to a project spec
    (project_spec_id). With the switch on, limit them to the specs of the
    caller's projects. Unchanged when off or for an all-projects admin."""
    q = dict(query or {})
    if not is_enforced(ctx):
        return q
    allowed = await allowed_project_ids(ctx)
    if allowed is None:
        return q
    db = get_db()
    spec_ids = [s["id"] for s in await db.project_specs.find(
        tenant_filter(ctx["tenant_id"], {"project_id": {"$in": sorted(allowed)}}),
        {"_id": 0, "id": 1},
    ).to_list(length=None) if s.get("id")]
    q["project_spec_id"] = {"$in": spec_ids}
    return q


# ============================================================
# TRADE TAXONOMY (CSI MasterFormat 2020)
# ============================================================
# project-scope: tenant-level (shared trade list)
@router.get("/trade-taxonomy")
async def list_trades(ctx: dict = Depends(require_tenant)):
    db = get_db()
    docs = await db.trade_taxonomy.find({"$or": [{"tenant_id": ctx["tenant_id"]}, {"tenant_id": None}]}, {"_id": 0}).sort("sort_order", 1).to_list(2000)
    return docs


# ============================================================
# ADMIN PAGES
# ============================================================
# project-scope: tenant-level (company settings; all-projects admins only)
@router.get("/admin/tenants")
async def admin_tenants(ctx: dict = Depends(require_tenant)):
    if ctx["user"].get("role") != "admin":
        raise HTTPException(403, "Admin only")
    # Company-wide page: an admin limited to specific projects cannot open it.
    require_full_admin(ctx)
    from routers.admin_settings_router import _platform_admin_emails
    db = get_db()
    platform = _platform_admin_emails()
    email = (ctx["user"].get("email") or "").strip().lower()
    if platform and email in platform:
        return await db.tenants.find({}, {"_id": 0}).to_list(500)
    # A company admin sees only their own company.
    return await db.tenants.find({"id": ctx["tenant_id"]}, {"_id": 0}).to_list(1)


# project-scope: tenant-level (company AI usage; all-projects admins only)
@router.get("/admin/ai-observability")
async def admin_ai_obs(days: int = 30, ctx: dict = Depends(require_tenant)):
    # Company-wide AI usage figures: all-projects admins only (2026-11-16).
    require_full_admin(ctx)
    db = get_db()
    cutoff = (datetime.now(timezone.utc) - timedelta(days=days)).isoformat()
    pipeline = [
        {"$match": tenant_filter(ctx["tenant_id"], {"created_at": {"$gte": cutoff}})},
        {"$group": {
            "_id": {"service": "$service", "model": "$model", "ok": "$ok"},
            "count": {"$sum": 1},
            "total_latency": {"$sum": "$latency_ms"},
            "avg_latency": {"$avg": "$latency_ms"},
        }},
    ]
    rows = []
    async for r in db.ai_usage_tracking.aggregate(pipeline):
        rows.append({
            "service": r["_id"]["service"], "model": r["_id"]["model"],
            "ok": r["_id"]["ok"], "count": r["count"],
            "avg_latency_ms": int(r["avg_latency"] or 0),
        })
    total = await db.ai_usage_tracking.count_documents(tenant_filter(ctx["tenant_id"], {"created_at": {"$gte": cutoff}}))
    return {"window_days": days, "total_calls": total, "by_service": rows}


# ============================================================
# DRAWING REVISION → COPY MARKUPS FORWARD (§8 markup inheritance)
# ============================================================
@router.post("/drawing-revisions/{rev_id}/inherit-markups")
async def inherit_markups(rev_id: str, from_revision_id: str, ctx: dict = Depends(require_tenant)):
    db = get_db()
    # ensure both revs belong to same drawing & tenant
    new_rev = await db.drawing_revisions.find_one(tenant_filter(ctx["tenant_id"], {"id": rev_id}), {"_id": 0})
    old_rev = await db.drawing_revisions.find_one(tenant_filter(ctx["tenant_id"], {"id": from_revision_id}), {"_id": 0})
    if not new_rev or not old_rev:
        raise HTTPException(404)
    if new_rev["drawing_id"] != old_rev["drawing_id"]:
        raise HTTPException(400, "Revisions belong to different drawings")

    old_markups = await db.drawing_markups.find(
        tenant_filter(ctx["tenant_id"], {"drawing_revision_id": from_revision_id, "markup_type": {"$ne": "pen"}}),
        {"_id": 0},
    ).to_list(2000)
    copied = 0
    for m in old_markups:
        new_m = {**m, "id": gen_id(), "drawing_revision_id": rev_id,
                 "inherited_from_markup_id": m["id"],
                 "created_at": utc_now().isoformat()}
        await db.drawing_markups.insert_one(new_m.copy())
        copied += 1
    return {"copied": copied, "skipped_pen_sketches": True}


# ============================================================
# AI AGENTS — NEW (§6)
# ============================================================
WI_ASSISTANT_SYSTEM = """You are a federal-construction project engineer. Given a field event
description, propose a work-item title, root_cause hypothesis, severity, and likely linked entities
(activity, rfi, spec_section). Respond ONLY with a JSON object with keys:
title, description, priority (low|normal|high|urgent), root_cause, suggested_links (list of {entity_type,reason}).
No prose, no code fences."""


class WorkItemAssistRequest(StrictModel):
    project_id: str
    event_text: LongText


@router.post("/ai/work-item-assistant")
async def ai_work_item(payload: WorkItemAssistRequest, ctx: dict = Depends(require_tenant)):
    # The project named in the body must be one the caller is assigned to.
    await check_project_access(ctx, payload.project_id, write=True)
    chat = _new_chat(f"wi-{gen_id()}", WI_ASSISTANT_SYSTEM)
    started = datetime.now(timezone.utc)
    try:
        resp = await chat.send_message(UserMessage(text=payload.event_text))
        ok = True
    except Exception as e:
        resp = "{}"; ok = False
    latency = int((datetime.now(timezone.utc) - started).total_seconds() * 1000)
    await _track_usage(ctx["tenant_id"], gen_id(), latency, ok)
    cleaned = re.sub(r"^```(?:json)?\s*|\s*```$", "", resp.strip(), flags=re.IGNORECASE | re.MULTILINE)
    try:
        return json.loads(cleaned[cleaned.find("{"):cleaned.rfind("}") + 1])
    except Exception:
        return {"_raw": cleaned}


CO_ASSISTANT_SYSTEM = """You are a CFO-grade federal-construction estimator. Given an originating
RFI and proposed scope changes, return ONLY a JSON object with keys:
title, description, type (additive|deductive|no_change), amount_usd (number), time_extension_days (int),
breakdown (list of {category, amount}), rationale.
No prose, no code fences."""


class ChangeOrderAssistRequest(StrictModel):
    project_id: str
    rfi_id: Optional[str] = None
    proposed_scope: LongText


@router.post("/ai/change-order-assistant")
async def ai_co(payload: ChangeOrderAssistRequest, ctx: dict = Depends(require_tenant)):
    db = get_db()
    # The project and the originating RFI (both in the body) must be ones
    # the caller is assigned to.
    await check_project_access(ctx, payload.project_id, write=True)
    rfi_text = ""
    if payload.rfi_id:
        await check_record_access(ctx, "rfi", payload.rfi_id, write=True)
        rfi = await db.rfis.find_one(tenant_filter(ctx["tenant_id"], {"id": payload.rfi_id}), {"_id": 0})
        if rfi:
            rfi_text = f"Originating RFI {rfi['rfi_number']}: {rfi['subject']}\n{rfi['description']}\n\n"
    rates = await db.cost_rate_categories.find(tenant_filter(ctx["tenant_id"]), {"_id": 0, "code": 1, "name": 1, "base_rate_usd": 1, "unit": 1}).limit(20).to_list(20)
    rates_text = "\n".join(f"  {r['code']} {r['name']} ${r['base_rate_usd']}/{r['unit']}" for r in rates)
    prompt = f"{rfi_text}Proposed scope:\n{payload.proposed_scope}\n\nAvailable cost rates:\n{rates_text}\n\nReturn the JSON object."

    chat = _new_chat(f"co-{gen_id()}", CO_ASSISTANT_SYSTEM)
    started = datetime.now(timezone.utc)
    try:
        resp = await chat.send_message(UserMessage(text=prompt))
        ok = True
    except Exception as e:
        resp = "{}"; ok = False
    latency = int((datetime.now(timezone.utc) - started).total_seconds() * 1000)
    await _track_usage(ctx["tenant_id"], gen_id(), latency, ok)
    cleaned = re.sub(r"^```(?:json)?\s*|\s*```$", "", resp.strip(), flags=re.IGNORECASE | re.MULTILINE)
    try:
        return json.loads(cleaned[cleaned.find("{"):cleaned.rfind("}") + 1])
    except Exception:
        return {"_raw": cleaned}


# ============================================================
# DELIVERIES (§4.7) — basic CRUD so /deliveries page works
# ============================================================
DELIVERY_DATE_NOT_VALID = "Delivery date must be a valid date (MM/DD/YYYY)."


def _delivery_date(value):
    """Regression 12/31/2026 round 5: the delivery date took any text
    ("soon"). A date typed as 2026-02-18 (what the date boxes send, also
    with a time after it) is kept as it is; 02/18/2026 is stored as
    2026-02-18. An empty date is left as before."""
    import datetime as _dt
    if value is None:
        return value
    if not isinstance(value, str):
        raise ValueError(DELIVERY_DATE_NOT_VALID)
    text = value.strip()
    if not text:
        return text
    try:
        _dt.date.fromisoformat(text[:10])
        if len(text) > 10:
            _dt.datetime.fromisoformat(text.replace("Z", "+00:00"))
        return text
    except ValueError:
        pass
    try:
        return _dt.datetime.strptime(text, "%m/%d/%Y").date().isoformat()
    except ValueError:
        raise ValueError(DELIVERY_DATE_NOT_VALID)


class DeliveryCreate(StrictModel):
    project_id: str
    delivery_date: str
    vendor: ShortText
    description: LongText
    po_number: Optional[ShortText] = None
    schedule_activity_id: Optional[str] = None
    location_id: Optional[str] = None
    # Bucket D Corrective (2026-05-08) -- master-schedule task linkage.
    # Required min-1; copilot/voice paths bypass via direct insert_one.
    # daily_report_id pins the delivery to its parent DR (always the
    # day it actually arrived, or today's DR if it was a supplement).
    daily_report_id: Optional[str] = None
    linked_task_ids: List[str] = Field(default_factory=list)
    is_supplement: bool = False
    parent_daily_report_id: Optional[str] = None
    supplement_reason: Optional[LongText] = None
    # Bucket D Addition 5 (2026-05-12) -- "add to locked DR" flow.
    add_reason: Optional[str] = Field(default=None, max_length=500)
    # 2026-11-30: optional. Left out, a delivery logged on a daily report
    # dated today or earlier is saved as "received", anything else as
    # "scheduled" (services/delivery_status.py).
    status: Optional[Literal["scheduled", "received", "delayed", "cancelled"]] = None

    @field_validator("delivery_date", mode="before")
    @classmethod
    def _check_delivery_date(cls, v):
        return _delivery_date(v)


class DeliveryUpdate(StrictModel):
    """Addition 4 -- supports edit-in-place on locked DRs and the
    received-by/photos workflow on draft DRs."""
    delivery_date: Optional[str] = None
    vendor: Optional[ShortText] = None
    description: Optional[LongText] = None
    po_number: Optional[ShortText] = None
    schedule_activity_id: Optional[str] = None
    location_id: Optional[str] = None
    status: Optional[Literal["scheduled", "received", "delayed", "cancelled"]] = None
    received_by: Optional[ShortText] = None
    linked_task_ids: Optional[List[str]] = None
    edit_reason: Optional[str] = Field(default=None, max_length=500)

    @field_validator("delivery_date", mode="before")
    @classmethod
    def _check_delivery_date(cls, v):
        return _delivery_date(v)


@router.post("/deliveries")
async def create_delivery(payload: DeliveryCreate, ctx: dict = Depends(require_tenant)):
    db = get_db()
    # Read-only roles may not log deliveries, on a report or not.
    from services.record_roles import ensure_delivery_writer
    ensure_delivery_writer(ctx)
    # A read-only role may not file this on a daily report (403 role_read_only).
    await ensure_can_change_linked_report(ctx, payload)
    # The project must belong to the caller's company (404 otherwise), and
    # (switch on) be one they are assigned to (403, so a phone keeps the
    # queued save). The daily reports named in the body are checked too.
    await require_project(ctx, payload.project_id)
    for _dr_id in (payload.daily_report_id, payload.parent_daily_report_id):
        if _dr_id:
            await check_record_access(ctx, "daily_report", _dr_id, write=True)
    doc = payload.model_dump(mode="json")
    # Addition 5 (2026-05-12) -- "add to locked DR" flow.
    add_reason = doc.pop("add_reason", None)
    # Bucket D Corrective -- master-schedule task linkage required min-1.
    from services.dr_activity_linkage import validate_linked_task_ids
    doc["linked_task_ids"] = await validate_linked_task_ids(
        tenant_id=ctx["tenant_id"],
        project_id=doc["project_id"],
        task_ids=doc.get("linked_task_ids") or [],
        required=True,
    )
    # A delivery logged on a daily report dated today or earlier has arrived
    # unless the caller says otherwise (services/delivery_status.py). A
    # status the person picked is remembered as confirmed, so it is never
    # re-read as "received" later.
    from services.delivery_status import initial_status, project_today_map
    explicit_status = doc.get("status")
    today_iso = (await project_today_map(db, ctx["tenant_id"], [doc["project_id"]])).get(
        doc["project_id"]) or utc_now().date().isoformat()
    doc.update({
        "id": gen_id(), "tenant_id": ctx["tenant_id"],
        "status": initial_status(doc, today_iso),
        "status_confirmed": bool(explicit_status),
        "received_by": None, "photos": [],
        # Who logged it (12/09/2026): the delete rule lets the person who
        # logged a record remove it. Older deliveries without this keep
        # the manager rule.
        "created_by": ctx["user"]["id"],
        "created_at": utc_now().isoformat(),
    })
    # Addition 5 -- locked-DR add policy.
    # 12/08/2026: the submitted / approved report rule runs on every report
    # the record is filed on, supplements included (is_supplement used to
    # skip it, so anyone could add to someone else's approved report).
    from services.edit_permissions import enforce_locked_report_rules
    _locked_add = await enforce_locked_report_rules(
        ctx, doc, action="add",
        reason=add_reason or doc.get("supplement_reason"), event_type="delivery",
    )
    is_locked_add = _locked_add.locked
    if is_locked_add and not add_reason:
        add_reason = _locked_add.reason
    # Bucket D Phase 4 + Task 3 fix C -- supplement metadata + lock check + audit.
    from services.dr_activity_linkage import (
        stamp_supplement_metadata, validate_supplement_parent_locked,
    )
    from audit import write_audit
    if doc.get("is_supplement") and doc.get("parent_daily_report_id"):
        await validate_supplement_parent_locked(
            tenant_id=ctx["tenant_id"],
            parent_daily_report_id=doc["parent_daily_report_id"],
        )
    sup_audit = stamp_supplement_metadata(doc, actor_id=ctx["user"]["id"], fact_type="delivery")
    await db.deliveries.insert_one(doc.copy())
    # Bucket D verification fix -- always write the INSERT audit, not
    # only on supplement. The earlier code only fired SUPPLEMENT_FILED
    # for supplement deliveries, leaving normal deliveries unaudited.
    # TIA defense + audit-chain integrity require every mutation in the
    # log.
    await write_audit(
        tenant_id=ctx["tenant_id"], table_name="deliveries", op="INSERT",
        record_id=doc["id"], before=None, after=doc,
        actor_id=ctx["user"]["id"], request_id=ctx["request_id"],
    )
    if sup_audit:
        await write_audit(
            tenant_id=ctx["tenant_id"], table_name="deliveries", op="SUPPLEMENT_FILED",
            record_id=doc["id"], before=None, after=sup_audit,
            actor_id=ctx["user"]["id"], request_id=ctx["request_id"],
        )
    if is_locked_add:
        from services.edit_permissions import stamp_add_metadata
        await stamp_add_metadata(
            db=db, collection="deliveries", record_id=doc["id"],
            tenant_id=ctx["tenant_id"], actor_id=ctx["user"]["id"],
            add_reason=add_reason or "", after=doc,
            request_id=ctx["request_id"],
        )
    return doc


@router.get("/projects/{project_id}/deliveries")
async def list_deliveries(project_id: str,
                            affected_activity_id: Optional[str] = None,
                            ctx: dict = Depends(require_tenant)):
    db = get_db()
    # Deleted deliveries are only marked "deleted" (the generic delete keeps
    # the row for the audit trail); leave them out of the list.
    f = {"project_id": project_id, "status": {"$ne": "deleted"}}
    if affected_activity_id:
        # Bucket D Corrective -- gallery filter on master-schedule tasks.
        f["linked_task_ids"] = affected_activity_id
    docs = await db.deliveries.find(
        tenant_filter(ctx["tenant_id"], f), {"_id": 0},
    ).sort("delivery_date", -1).to_list(500)
    # Older deliveries logged on a daily report were all saved "scheduled";
    # show them as received (services/delivery_status.py). Stored rows are
    # not changed.
    from services.delivery_status import effective_status, project_today_map
    today_iso = (await project_today_map(db, ctx["tenant_id"], [project_id])).get(
        project_id) or utc_now().date().isoformat()
    for d in docs:
        d["status"] = effective_status(d, today_iso)
    return docs


# Addition 4 -- post-submit edit endpoint for deliveries.
@router.patch("/deliveries/{delivery_id}")
async def update_delivery(
    delivery_id: str, payload: DeliveryUpdate,
    ctx: dict = Depends(require_tenant),
):
    db = get_db()
    before = await db.deliveries.find_one(
        tenant_filter(ctx["tenant_id"], {"id": delivery_id}), {"_id": 0},
    )
    if not before:
        raise HTTPException(404, "Delivery not found")
    # Read-only roles may not change deliveries, on a report or not.
    from services.record_roles import ensure_delivery_writer
    ensure_delivery_writer(ctx)
    # A read-only role may not file this on a daily report (403 role_read_only).
    await ensure_can_change_linked_report(ctx, before, payload)
    raw = payload.model_dump(mode="json", exclude_unset=True)
    edit_reason = raw.pop("edit_reason", None)
    updates = {k: v for k, v in raw.items() if v is not None}
    if not updates and not edit_reason:
        return before
    from services.edit_permissions import (
        enforce_locked_dr_edit_policy, stamp_edit_metadata,
    )
    # Bug #49 (2026-05-13): pass updates + before so the policy can
    # detect delivery status-only transitions (scheduled -> received
    # with received_by) initiated from /deliveries and skip the
    # edit_reason 422.
    # Every report the record is (or is being) filed on -- daily_report_id,
    # a supplement's parent report, linked_daily_report_id -- runs the same
    # locked-report rule (services.edit_permissions.enforce_locked_report_rules).
    from services.edit_permissions import enforce_locked_report_rules
    _locked = await enforce_locked_report_rules(
        ctx, before, updates, action="edit", reason=edit_reason,
        event_type="delivery", event_id=delivery_id, updates=updates, before=before,
    )
    is_locked_edit, effective_edit_reason = _locked.locked, _locked.reason
    if "linked_task_ids" in updates:
        # Bucket D Corrective -- master-schedule re-validation on PATCH.
        from services.dr_activity_linkage import validate_linked_task_ids
        updates["linked_task_ids"] = await validate_linked_task_ids(
            tenant_id=ctx["tenant_id"],
            project_id=before["project_id"],
            task_ids=updates["linked_task_ids"],
            required=True,
        )
    if "status" in updates:
        # A status a person picked is kept as is (services/delivery_status.py).
        # Added after the locked-report check so a status-only change still
        # counts as status-only there.
        updates["status_confirmed"] = True
    await db.deliveries.update_one(
        tenant_filter(ctx["tenant_id"], {"id": delivery_id}), {"$set": updates},
    )
    after = await db.deliveries.find_one(
        tenant_filter(ctx["tenant_id"], {"id": delivery_id}), {"_id": 0},
    )
    from audit import write_audit
    await write_audit(
        tenant_id=ctx["tenant_id"], table_name="deliveries", op="UPDATE",
        record_id=delivery_id, before=before, after=after,
        actor_id=ctx["user"]["id"], request_id=ctx["request_id"],
    )
    if is_locked_edit:
        after = await db.deliveries.find_one(
            tenant_filter(ctx["tenant_id"], {"id": delivery_id}), {"_id": 0},
        )
        await stamp_edit_metadata(
            db=db, collection="deliveries", record_id=delivery_id,
            tenant_id=ctx["tenant_id"], actor_id=ctx["user"]["id"],
            # Bug #49: on status-only transitions this carries
            # "status-only transition scheduled -> received;
            # received_by: <name>".
            edit_reason=effective_edit_reason, before=before, after=after,
            request_id=ctx["request_id"],
        )
    return after


# ============================================================
# MARKETPLACE (§19) — postings + responses
# ============================================================
class MarketplacePostingCreate(StrictModel):
    project_id: Optional[str] = None
    posting_type: Literal["sub_invitation", "equipment_rental", "labor_request", "materials"]
    title: ShortText
    description: LongText
    visibility: Literal["private", "network", "union_hall", "public"] = "network"
    location_city: Optional[ShortText] = None
    location_state: Optional[ShortText] = None
    deadline: Optional[str] = None
    budget_low: Optional[float] = None
    budget_high: Optional[float] = None


# Regression 12/30/2026: the read-only viewer could post and respond.
MARKETPLACE_READ_ONLY_MESSAGE = (
    "Your role can view the marketplace but cannot post or respond."
)


@router.post("/marketplace/postings")
async def post_marketplace(payload: MarketplacePostingCreate, ctx: dict = Depends(require_tenant)):
    ensure_not_read_only(ctx, MARKETPLACE_READ_ONLY_MESSAGE)
    db = get_db()
    # project_id is optional on a posting; when given it must be one of
    # the caller's own projects.
    await require_project_if_given(ctx, payload.project_id)
    doc = payload.model_dump(mode="json")
    doc.update({
        "id": gen_id(), "tenant_id": ctx["tenant_id"],
        "status": "open", "posted_by": ctx["user"]["id"],
        "created_at": utc_now().isoformat(),
    })
    await db.marketplace_postings.insert_one(doc.copy())
    return doc


@router.get("/marketplace/postings")
async def list_marketplace(ctx: dict = Depends(require_tenant)):
    db = get_db()
    # Show our own (any visibility) + others' if visibility != private
    pipeline = {
        "$or": [
            {"tenant_id": ctx["tenant_id"]},
            {"visibility": {"$in": ["network", "public", "union_hall"]}},
        ],
    }
    # Per-project access (switch on): our own postings are limited to the
    # caller's projects, plus postings with no project. Other companies'
    # public postings are not ours to filter and stay listed.
    own = await project_scope_filter(ctx, {"tenant_id": ctx["tenant_id"]},
                                     include_company_level=True)
    if own != {"tenant_id": ctx["tenant_id"]}:
        pipeline = {
            "$or": [
                own,
                {"tenant_id": {"$ne": ctx["tenant_id"]},
                 "visibility": {"$in": ["network", "public", "union_hall"]}},
            ],
        }
    # Removed postings (soft delete, below) are listed to no one.
    pipeline["deleted_at"] = None
    docs = await db.marketplace_postings.find(pipeline, {"_id": 0}).sort("created_at", -1).limit(200).to_list(200)
    return [marketplace_public_view(d, ctx["tenant_id"]) for d in docs]


# --- Edit and remove a posting (regression 12/31/2026: a posting could not
# be corrected or withdrawn by anyone) ---
# Who: the person who posted it, or a manager (admin, project manager or
# project executive) of the posting's company. Viewers never; another
# company gets "not found". Removing is a soft delete: the posting keeps its
# row (deleted_at, status "withdrawn") so responses and payments still point
# at it, and it disappears from every list.
MARKETPLACE_NOT_FOUND = "This posting could not be found."
MARKETPLACE_CHANGE_REFUSED = ("Only the person who posted this or a manager (admin, "
                              "project manager or project executive) can change or remove it.")


class MarketplacePostingUpdate(StrictModel):
    # Same limits as MarketplacePostingCreate. Fields left out are not changed.
    project_id: Optional[str] = None
    posting_type: Optional[Literal["sub_invitation", "equipment_rental", "labor_request", "materials"]] = None
    title: Optional[ShortText] = None
    description: Optional[LongText] = None
    visibility: Optional[Literal["private", "network", "union_hall", "public"]] = None
    location_city: Optional[ShortText] = None
    location_state: Optional[ShortText] = None
    deadline: Optional[str] = None
    budget_low: Optional[float] = None
    budget_high: Optional[float] = None


async def _changeable_posting(ctx: dict, posting_id: str) -> dict:
    from routers.iter7_router import load_changeable_record
    return await load_changeable_record(
        ctx, "marketplace_postings", posting_id, author_field="posted_by",
        not_found=MARKETPLACE_NOT_FOUND, refused=MARKETPLACE_CHANGE_REFUSED,
        read_only=MARKETPLACE_READ_ONLY_MESSAGE)


@router.patch("/marketplace/postings/{posting_id}")
async def update_marketplace_posting(posting_id: str, payload: MarketplacePostingUpdate,
                                     ctx: dict = Depends(require_tenant)):
    before = await _changeable_posting(ctx, posting_id)
    db = get_db()
    sent = payload.model_dump(mode="json", exclude_unset=True)
    updates: dict = {}
    for key in ("title", "description"):
        if key in sent:
            text = (sent[key] or "").strip()
            if not text:
                raise HTTPException(422, f"{'Title' if key == 'title' else 'Description'} is required.")
            updates[key] = text
    for key in ("posting_type", "visibility"):
        if key in sent:
            if sent[key] is None:
                raise HTTPException(422, f"{'Posting type' if key == 'posting_type' else 'Visibility'} is required.")
            updates[key] = sent[key]
    for key in ("location_city", "location_state", "deadline"):
        if key in sent:
            updates[key] = (sent[key] or "").strip() or None
    for key in ("budget_low", "budget_high"):
        if key in sent:
            v = sent[key]
            if v is not None and (v != v or v in (float("inf"), float("-inf")) or v < 0):
                raise HTTPException(422, "Budget must be a number of dollars, 0 or more.")
            updates[key] = v
    if "project_id" in sent:
        pid = sent["project_id"] or None
        if pid:
            await require_project_if_given(ctx, pid)
            await check_project_access(ctx, pid, write=True)
        updates["project_id"] = pid
    low = updates.get("budget_low", before.get("budget_low"))
    high = updates.get("budget_high", before.get("budget_high"))
    if ("budget_low" in updates or "budget_high" in updates) and isinstance(low, (int, float)) \
            and isinstance(high, (int, float)) and low > high:
        raise HTTPException(422, "The lowest budget can't be more than the highest budget.")
    updates = {k: v for k, v in updates.items() if before.get(k) != v}
    if not updates:
        return before
    updates["updated_at"] = utc_now().isoformat()
    updates["updated_by"] = ctx["user"]["id"]
    await db.marketplace_postings.update_one(
        tenant_filter(ctx["tenant_id"], {"id": posting_id, "deleted_at": None}), {"$set": updates})
    after = await db.marketplace_postings.find_one(
        tenant_filter(ctx["tenant_id"], {"id": posting_id}), {"_id": 0})
    from audit import write_audit
    from routers.iter7_router import _audit_snapshot
    await write_audit(tenant_id=ctx["tenant_id"], table_name="marketplace_postings", op="UPDATE",
                      record_id=posting_id, before=_audit_snapshot(before),
                      after=_audit_snapshot(after), actor_id=ctx["user"]["id"],
                      request_id=ctx.get("request_id"))
    return after


@router.delete("/marketplace/postings/{posting_id}")
async def delete_marketplace_posting(posting_id: str, ctx: dict = Depends(require_tenant)):
    before = await _changeable_posting(ctx, posting_id)
    db = get_db()
    # Money already paid into escrow for a bid keeps the posting in place.
    if await db.payment_transactions.find_one(
            tenant_filter(ctx["tenant_id"], {"posting_id": posting_id, "kind": "escrow_fund",
                                             "status": "paid"}), {"_id": 0, "id": 1}):
        raise HTTPException(409, "A bid on this posting has been paid into escrow, "
                                 "so the posting can't be removed.")
    now_iso = utc_now().isoformat()
    await db.marketplace_postings.update_one(
        tenant_filter(ctx["tenant_id"], {"id": posting_id, "deleted_at": None}),
        {"$set": {"deleted_at": now_iso, "deleted_by": ctx["user"]["id"],
                  "status": "withdrawn", "status_before_removal": before.get("status")}})
    from audit import write_audit
    from routers.iter7_router import _audit_snapshot
    await write_audit(tenant_id=ctx["tenant_id"], table_name="marketplace_postings", op="DELETE",
                      record_id=posting_id, before=_audit_snapshot(before),
                      after={"deleted_at": now_iso, "status": "withdrawn"},
                      actor_id=ctx["user"]["id"], request_id=ctx.get("request_id"))
    return {"ok": True, "id": posting_id}


# Fields that identify the company, project and person behind a posting.
# Another company browsing the marketplace sees the posting itself (title,
# type, budget, location, deadline...) but not these internal ids.
_MARKETPLACE_PRIVATE_FIELDS = ("tenant_id", "project_id", "posted_by")


def marketplace_public_view(doc: dict, viewer_tenant_id: str) -> dict:
    """The owning company gets the full posting; everyone else gets it
    without the internal company / project / user ids."""
    if doc.get("tenant_id") == viewer_tenant_id:
        return doc
    return {k: v for k, v in doc.items() if k not in _MARKETPLACE_PRIVATE_FIELDS}


class MarketplaceResponseCreate(StrictModel):
    posting_id: str
    message: LongText
    bid_amount_usd: Optional[Money] = None
    proposed_start_date: Optional[str] = None


@router.post("/marketplace/responses")
async def respond_marketplace(payload: MarketplaceResponseCreate, ctx: dict = Depends(require_tenant)):
    ensure_not_read_only(ctx, MARKETPLACE_READ_ONLY_MESSAGE)
    db = get_db()
    posting = await db.marketplace_postings.find_one({"id": payload.posting_id}, {"_id": 0})
    if not posting or posting.get("deleted_at"):
        raise HTTPException(404, "This posting could not be found. It may have been removed.")
    if posting["visibility"] == "private" and posting["tenant_id"] != ctx["tenant_id"]:
        raise HTTPException(403, "This posting is only visible to the company that posted it.")
    # A posting of the caller's own company that belongs to a project:
    # the caller must be assigned to it. (Another company's posting is not
    # in the caller's company, so this leaves it alone.)
    if posting.get("tenant_id") == ctx["tenant_id"]:
        await check_project_access(ctx, posting.get("project_id"), write=True)
    doc = payload.model_dump(mode="json")
    doc.update({
        "id": gen_id(),
        "responder_tenant_id": ctx["tenant_id"],
        "responder_user_id": ctx["user"]["id"],
        "status": "submitted",
        "created_at": utc_now().isoformat(),
    })
    await db.marketplace_responses.insert_one(doc.copy())
    # notify poster
    await emit_notification(
        tenant_id=posting["tenant_id"], user_id=posting["posted_by"],
        kind="marketplace_response",
        title=f"New response on {posting['title'][:60]}",
        body=payload.message[:160],
        entity_type="marketplace_posting", entity_id=posting["id"],
    )
    return doc


@router.get("/marketplace/postings/{posting_id}/responses")
async def list_responses(posting_id: str, ctx: dict = Depends(require_tenant)):
    db = get_db()
    posting = await db.marketplace_postings.find_one({"id": posting_id}, {"_id": 0})
    if not posting or (posting.get("deleted_at") and posting.get("tenant_id") != ctx["tenant_id"]):
        raise HTTPException(404, "This posting could not be found. It may have been removed.")
    # Poster sees all; responders see only their own
    if posting["tenant_id"] == ctx["tenant_id"]:
        docs = await db.marketplace_responses.find({"posting_id": posting_id}, {"_id": 0}).to_list(500)
    else:
        docs = await db.marketplace_responses.find({"posting_id": posting_id, "responder_tenant_id": ctx["tenant_id"]}, {"_id": 0}).to_list(50)
    return docs


# ============================================================
# AUTO-NOTIFY HOOKS — fired by other routers (helper)
# ============================================================
# Surfaced as a callable so other routers can `from routers.iter5_router import emit_notification`.
__all__ = ["router", "emit_notification"]
