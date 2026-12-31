"""Field events: delays, safety events, QC issues, photos. Master prompt §4.7.

Per-project access (2026-11-16): routes with a project id or a delay, safety
event, QC issue, photo or daily report id in the URL are checked by the
route-level dependency (services/project_access.enforce_project_scope).
Creates check the body's project with require_project, and every other
record the body points at (a daily report, a drawing) with
_check_linked_records, so nobody can hang a record off a project they are
not assigned to. A refused save is a 403, which a phone keeps queued."""
from datetime import date as _date, datetime as _datetime
from fastapi import APIRouter, Depends, HTTPException
from typing import Optional
from database import get_db, tenant_filter
from services.site_time import project_today
from services.project_scope import require_project
from services.project_access import check_record_access
from models import (
    Delay, DelayCreate, DelayUpdate, SafetyEvent, SafetyEventCreate, SafetyEventUpdate,
    QcIssue, QcIssueCreate, QcIssueUpdate, QcReworkOutcome,
    Photo, PhotoCreate, PhotoUpdate, PhotoPinPayload,
    gen_id, utc_now,
)
from auth import (
    require_tenant, require_daily_report_writer,
)
from services.edit_permissions import (
    ensure_can_change_linked_report, ensure_can_write_field_record,
    ensure_can_delete_field_record,
)
from audit import write_audit

router = APIRouter(tags=["field-events"])


async def _check_linked_records(ctx: dict, pairs) -> None:
    """Per-project access for records named in a request BODY (the URL is
    already checked by the route-level dependency). pairs is a list of
    (kind, id); blank ids are skipped. Always a write: a refusal is a 403
    "You are not assigned to this project", never a 404, so a phone keeps
    the queued save instead of dropping it."""
    for kind, rid in pairs:
        if isinstance(rid, str) and rid:
            await check_record_access(ctx, kind, rid, write=True)


# --- Delays ---

async def _sum_prior_open_blocker_impacts_on_task(
    db, tenant_id: str, project_id: str, task_id: str, *,
    exclude_delay_id: Optional[str] = None,
    exclude_rfi_id: Optional[str] = None,
    exclude_submittal_id: Optional[str] = None,
) -> float:
    """CPM Part I (2026-05-15) + Part J-5 (2026-05-15) + Part K-5
    (2026-05-15) -- sum of projected_impact_days from per_task_impacts
    entries across all CURRENTLY-OPEN SCHEDULE BLOCKERS (delays AND
    RFIs AND submittals) in this project that touch `task_id`,
    optionally excluding one delay AND/OR one RFI AND/OR one submittal
    (the event being logged or edited).

    PART J-5 RENAME: was _sum_prior_open_delay_impacts_on_task in Part
    I (delays-only walk). J-5 added the RFI walk + exclude_rfi_id.
    PART K-5 ADDS: db.submittals walk + exclude_submittal_id kwarg.

    Callers pass the exclude_* for their own collection only:
      * Part I delay flow:        exclude_delay_id
      * Part J-2 RFI flow:        exclude_rfi_id
      * Part K-3 submittal flow:  exclude_submittal_id
    All three are optional -- the typical post-insert re-resolve
    passes the just-inserted event's id to avoid double-counting it
    as its own prior impact.

    Status filters (must agree with the count_open_blockers convention
    in services.task_status -- both helpers ARE the contract):

        Delays:      status IN ["open", "in_progress"]
        RFIs:        status IN ["draft", "sent", "in_review"]
        Submittals:  status IN ["submitted", "in_review"]
                     AND sla_status == "breached"

    Submittal linkage is via schedule_activity_id (singular) NOT
    linked_task_ids -- matches the K-4 Path 1 helper + count_open_
    blockers convention. When a submittal flips from breached ->
    approved, the next call drops its impact from the prior-sum
    automatically (status leaves the $in set AND sla_status leaves
    "breached"); no retroactive snapshot rewrite.

    EDGE CASES (all handled below):
    * Multi-task event: a single delay/RFI row whose per_task_impacts
      contains entries for T1 and T2 contributes its T1 impact to T1's
      sum and its T2 impact to T2's sum -- never crosses tasks.
      Submittals are singular (one schedule_activity_id) so this
      doesn't apply to the submittal walk.
    * Event with multiple impact rows on the same task (data error
      but legal): each row's projected_impact_days summed.
    * Status migration in flight: the {"$in": [...]} filter
      excludes any status not in the set, so partial deploys with
      new status values default-fail-safe (excluded).

    DOES NOT retroactively rewrite snapshots on prior events. Each
    event's per_task_impacts captures state at THAT event's logging
    moment. Resolving a prior event changes the FUTURE behavior of
    remaining-float calculations -- it doesn't rewrite past audit
    rows. That's deliberate: the per_task_impacts snapshot is part
    of the audit trail and must be immutable post-write.

    QC issues do NOT contribute here. Per Bug #53, QC issues only
    contribute via the synthetic delay spawned in
    services.qc_rework_cascade.create_synthetic_delay_for_qc, which
    lives in db.delays and is picked up by the delay walk below.
    """
    # ---- Delays ------------------------------------------------------
    delay_q: dict = {
        "project_id": project_id,
        "status": {"$in": ["open", "in_progress"]},
        "linked_task_ids": task_id,
    }
    if exclude_delay_id is not None:
        delay_q["id"] = {"$ne": exclude_delay_id}
    delay_docs = await db.delays.find(
        tenant_filter(tenant_id, delay_q),
        {"_id": 0, "id": 1, "per_task_impacts": 1},
    ).to_list(500)

    # ---- RFIs (CPM Part J-5) -----------------------------------------
    rfi_q: dict = {
        "project_id": project_id,
        "status": {"$in": ["draft", "sent", "in_review"]},
        "linked_task_ids": task_id,
    }
    if exclude_rfi_id is not None:
        rfi_q["id"] = {"$ne": exclude_rfi_id}
    rfi_docs = await db.rfis.find(
        tenant_filter(tenant_id, rfi_q),
        {"_id": 0, "id": 1, "per_task_impacts": 1},
    ).to_list(500)

    # ---- Submittals (CPM Part K-5) -----------------------------------
    # Status + sla_status filter matches count_open_blockers (line 145-
    # 150 in services/task_status.py) AND _open_blocker_impact_for_task
    # K-4 walk -- single contract across all three helpers.
    sub_q: dict = {
        "project_id": project_id,
        "status": {"$in": ["submitted", "in_review"]},
        "sla_status": "breached",
        "schedule_activity_id": task_id,
    }
    if exclude_submittal_id is not None:
        sub_q["id"] = {"$ne": exclude_submittal_id}
    submittal_docs = await db.submittals.find(
        tenant_filter(tenant_id, sub_q),
        {"_id": 0, "id": 1, "per_task_impacts": 1},
    ).to_list(500)

    total = 0.0
    for d in delay_docs:
        for imp in (d.get("per_task_impacts") or []):
            if imp.get("task_id") == task_id:
                try:
                    total += float(imp.get("projected_impact_days") or 0)
                except (TypeError, ValueError):
                    # Defensive: a malformed numeric on a single
                    # entry shouldn't poison the whole sum.
                    pass
    for r in rfi_docs:
        for imp in (r.get("per_task_impacts") or []):
            if imp.get("task_id") == task_id:
                try:
                    total += float(imp.get("projected_impact_days") or 0)
                except (TypeError, ValueError):
                    pass
    for s in submittal_docs:
        for imp in (s.get("per_task_impacts") or []):
            if imp.get("task_id") == task_id:
                try:
                    total += float(imp.get("projected_impact_days") or 0)
                except (TypeError, ValueError):
                    pass
    return total


# CPM Part J-5 (2026-05-15) -- backward-compat alias. Internal callers
# have all been updated to the renamed function. Kept here so external
# code (third-party scripts, smoke harnesses pinned to Part I name) that
# imported the old name doesn't break on this commit. Safe to drop in a
# follow-up sweep once we confirm nothing external imports it.
_sum_prior_open_delay_impacts_on_task = _sum_prior_open_blocker_impacts_on_task


async def _resolve_task_impacts(
    db, tenant_id: str, payload_dict: dict, *,
    project_id: Optional[str] = None,
    exclude_delay_id: Optional[str] = None,
) -> tuple[list[str], list[dict]]:
    """Build the linked_task_ids + per_task_impacts arrays for a delay
    create/update.

    CPM Part I (2026-05-15) -- the per-delay verdict now reflects
    CUMULATIVE remaining float at logging time, not the structural
    CPM float in isolation. For each linked task, the snapshot
    captures four numbers:

        float_at_logging_days        = task.total_float_days (structural,
                                        unchanged from Part E)
        prior_open_impacts_at_logging_days = sum of
                                        projected_impact_days from OTHER
                                        currently-open delays on the
                                        same task (excludes self for
                                        the EDIT case via exclude_delay_id)
        remaining_float_at_logging_days = max(0, structural - prior)
                                        clamped at zero -- can't have
                                        negative float in the verdict
        projected_impact_days        = this delay's contribution to
                                        this specific task

    Verdict (Part I shift from structural to cumulative):

        consumes_float_only  = (this_delay_impact <= remaining_float)
        pushes_critical_path = (this_delay_impact >  remaining_float)

    The new semantic catches the case where two delays of 3 days each
    on a task with 5 days of structural float would BOTH have read
    "within float" under the old (structural-only) verdict, even
    though the project actually slipped past contract completion.
    With Part I, delay 1 reads `remaining=5, within float`; delay 2
    reads `remaining=2, pushes critical path`. The audit row carries
    the math transparently for TIA defensibility.

    FALL-BACK: if `task.total_float_days` is None (compute_cpm has
    never run on this project), we preserve the pre-Part-E behavior:
        consumes_float_only  = False  (None-comparison fails)
        pushes_critical_path = bool(task.is_critical_path)
    auto_recompute_after_event in Part E populates total_float_days
    on every event, so this fallback should only fire on transient
    states (first event after schedule import; compute_cpm failure
    during auto-recompute).

    Returns (linked_task_ids, per_task_impacts).

    kwargs (Part I):
        project_id           -- required for the cumulative-impact
                                  query. Defaults to
                                  payload_dict.get("project_id") so
                                  unchanged callers keep working.
        exclude_delay_id     -- delay id to exclude from the sum
                                  (the delay being edited, OR the
                                  delay being re-resolved post-insert
                                  in the Part E auto-recompute path).
                                  Defaults to payload_dict.get("id")
                                  so create-flow re-resolves correctly
                                  exclude self.
    """
    impacts_in: list[dict] = list(payload_dict.get("per_task_impacts") or [])
    explicit_ids: list[str] = list(payload_dict.get("linked_task_ids") or [])

    # Backward-compat: if the caller sent the legacy single schedule_activity_id
    # + scalar delay_days but no per_task_impacts, synthesize one.
    if not impacts_in and not explicit_ids and payload_dict.get("schedule_activity_id"):
        explicit_ids = [payload_dict["schedule_activity_id"]]
        impacts_in = [{
            "task_id": payload_dict["schedule_activity_id"],
            "projected_impact_days": float(payload_dict.get("delay_days") or 0),
        }]

    # Union of ids referenced in either array
    seen: set[str] = set()
    ordered_ids: list[str] = []
    for tid in explicit_ids + [i.get("task_id") for i in impacts_in if i.get("task_id")]:
        if tid and tid not in seen:
            seen.add(tid)
            ordered_ids.append(tid)

    if not ordered_ids:
        return [], []

    # CPM Part I -- resolve project_id + exclude_delay_id with payload-dict
    # fallback so existing call sites that don't pass them explicitly
    # still get the right behavior.
    proj_id = project_id or payload_dict.get("project_id")
    excl_id = exclude_delay_id if exclude_delay_id is not None else payload_dict.get("id")

    # Pull current float / critical-path snapshot for the referenced tasks
    tasks = await db.tasks.find(
        tenant_filter(tenant_id, {"id": {"$in": ordered_ids}}),
        {"_id": 0, "id": 1, "total_float_days": 1, "is_critical_path": 1},
    ).to_list(len(ordered_ids))
    by_id = {t["id"]: t for t in tasks}

    impacts_by_id = {i["task_id"]: i for i in impacts_in if i.get("task_id")}
    out: list[dict] = []
    for tid in ordered_ids:
        t = by_id.get(tid) or {}
        proj = float((impacts_by_id.get(tid) or {}).get("projected_impact_days") or 0)
        f = t.get("total_float_days")
        f_val = float(f) if f is not None else None
        is_cp = bool(t.get("is_critical_path"))

        # CPM Part I -- cumulative remaining float math.
        # CPM Part J-5 (2026-05-15) -- helper renamed + now walks RFIs
        # too. This delay-flow caller passes exclude_delay_id only
        # (the delay being logged/edited); RFIs on the same task are
        # NOT excluded -- their impacts contribute to this delay's
        # prior-sum so a delay logged after an RFI sees its impact.
        #
        # CPM Bug 3.B (2026-05-16) -- UNITS-CONSISTENT working days.
        # f_val (float_at_logging_days) reads t.total_float_days,
        # which compute_cpm sets via working_days_between(ES, LS) --
        # a WORKING-DAY count. prior (from _sum_prior_open_blocker_
        # impacts_on_task) sums per_task_impacts.projected_impact_days
        # which supers enter in working days. proj (this event's
        # impact) is also working days. So the verdict below compares
        # working-day impact against working-day remaining float --
        # units-clean. Pre-Bug-3.B f_val was calendar days while
        # proj/prior were working days; in weekend-spanning cases
        # that mismatch flipped consumes_float_only / pushes_critical_
        # path the wrong way -- a federal TIA-defensibility risk.
        if proj_id is not None and f_val is not None:
            prior = await _sum_prior_open_blocker_impacts_on_task(
                db, tenant_id, proj_id, tid,
                exclude_delay_id=excl_id,
                exclude_rfi_id=None,
            )
            # Clamp at 0 -- can't have negative float in the verdict
            # (a task already past its structural float has 0 remaining
            # to consume; any further impact pushes the critical path).
            # All three operands are working-day counts (Bug 3.B).
            remaining = max(0.0, f_val - prior)
            consumes = proj <= remaining
            pushes_cp = proj > remaining
        else:
            # Fallback when structural float is unknown (compute_cpm
            # has not run, or project_id resolution failed). Mirror
            # the pre-Part-I behavior so the snapshot isn't broken
            # in transient states: consumes is False, pushes_cp
            # tracks is_critical_path. auto_recompute_after_event
            # in the calling endpoint should have populated
            # total_float_days before reaching this code path on the
            # post-insert re-resolve; the fallback is defense-in-depth.
            prior = 0.0
            remaining = None
            consumes = False
            pushes_cp = is_cp

        out.append({
            "task_id": tid,
            "projected_impact_days": proj,
            # Pre-Part-I field, retained for audit-chain stability
            # (the AI delay report PDF + TIA Section 12 still reference it).
            "float_at_logging_days": f_val,
            # CPM Part I (new) -- the cumulative-aware inputs to the
            # verdict. Server-only fields; tolerated by
            # services.edit_permissions._projection_equal because the
            # frontend never echoes them (Pydantic StrictModel
            # extra="forbid" prevents that).
            "prior_open_impacts_at_logging_days": prior,
            "remaining_float_at_logging_days": remaining,
            "consumes_float_only": consumes,
            "pushes_critical_path": pushes_cp,
        })
    return ordered_ids, out


def _enrich_delay_for_read(d: dict) -> dict:
    """Compute duration_days from logged/resolved dates. Mongo dicts arrive
    with ISO date strings, so parse and produce an int day count.

    Defensive back-fill (2026-05-25): older delay documents predate the
    `date` and `reported_at` fields being required on the Delay model.
    Falling back to created_at / logged_date here lets the read path
    tolerate them instead of 500-ing the whole list endpoint. The
    fallback values are computed on-the-fly; the underlying Mongo
    document is untouched.
    """
    logged = d.get("logged_date") or d.get("date")
    resolved = d.get("resolved_date")
    if logged and resolved:
        try:
            ld = _date.fromisoformat(str(logged)[:10])
            rd = _date.fromisoformat(str(resolved)[:10])
            d["duration_days"] = max(0, (rd - ld).days)
        except Exception:
            d["duration_days"] = None
    elif logged and d.get("status") in ("open", "in_progress"):
        try:
            ld = _date.fromisoformat(str(logged)[:10])
            d["duration_days"] = max(0, (project_today() - ld).days)
        except Exception:
            d["duration_days"] = None

    # Back-fill required fields for legacy documents so Pydantic doesn't
    # blow up on the whole list.
    if not d.get("date"):
        # Prefer logged_date -> created_at date portion -> today
        if d.get("logged_date"):
            d["date"] = str(d["logged_date"])[:10]
        elif d.get("created_at"):
            d["date"] = str(d["created_at"])[:10]
        else:
            d["date"] = project_today().isoformat()
    if not d.get("reported_at"):
        d["reported_at"] = d.get("created_at") or d.get("logged_date") or project_today().isoformat()
    # 2026-02-XX (Abhi pull) -- back-fill legacy status enums. Voice-
    # intake delays inserted before the schema tightened sometimes
    # land with status='investigating' (mapped to in_progress here)
    # or other legacy strings. Pydantic only accepts open / in_progress
    # / resolved, so coerce anything else to the closest neighbour.
    LEGACY_STATUS_MAP = {
        "investigating": "in_progress",
        "pending": "open",
        "review": "in_progress",
        "active": "open",
        "closed": "resolved",
        "complete": "resolved",
        "completed": "resolved",
        "cancelled": "resolved",
        "canceled": "resolved",
    }
    st = d.get("status")
    if st in LEGACY_STATUS_MAP:
        d["status"] = LEGACY_STATUS_MAP[st]
    elif st not in (None, "open", "in_progress", "resolved"):
        # Unknown future status — default to open so the list still loads.
        d["status"] = "open"
    return d


@router.post("/delays", response_model=Delay)
async def create_delay(payload: DelayCreate, ctx: dict = Depends(require_tenant)):
    db = get_db()
    # A read-only role may not file this on a daily report (403 role_read_only).
    await ensure_can_write_field_record(ctx, payload)
    # The project must belong to the caller's company (404 otherwise).
    await require_project(ctx, payload.project_id)
    await _check_linked_records(ctx, [
        ("daily_report", payload.daily_report_id),
        ("daily_report", payload.parent_daily_report_id),
    ])
    doc = payload.model_dump(mode="json")
    # Addition 5 (2026-05-12) -- "add to locked DR" flow. Strip the
    # add_reason out of the record (it's metadata, stamped by
    # stamp_add_metadata) and pass it to enforce_locked_dr_add_policy.
    add_reason = doc.pop("add_reason", None)
    # Bucket D Corrective (2026-05-08) -- the dr-activity linkage that
    # used to be validated here was a wrong-scope build. Canonical
    # linkage is linked_task_ids (master schedule). _resolve_task_impacts
    # below pulls/synthesizes the list (including legacy
    # schedule_activity_id back-compat); we then validate min-1 +
    # cross-project against tasks via the master-schedule helper.
    linked_ids, impacts = await _resolve_task_impacts(db, ctx["tenant_id"], doc)
    from services.dr_activity_linkage import validate_linked_task_ids
    linked_ids = await validate_linked_task_ids(
        tenant_id=ctx["tenant_id"],
        project_id=doc["project_id"],
        task_ids=linked_ids,
        required=True,
    )
    # Explicit impact start (2026-07-03): impact_start_date rides through
    # from DelayCreate's model dump above and is persisted as-is. Absent ->
    # None, and every anchor consumer falls back to the log date.
    _has_impact = any(float(i.get("projected_impact_days") or 0) > 0 for i in (impacts or []))
    # Status the person picked (for example "Is it fixed yet?" -> Open) is
    # saved exactly as picked (2026-11-16). Only when no status was sent does
    # a delay with impact days default to In progress (it is actively pushing).
    _status_picked = "status" in payload.model_fields_set and doc.get("status")
    doc.update({
        "id": gen_id(), "tenant_id": ctx["tenant_id"],
        "status": (doc["status"] if _status_picked
                   else "in_progress" if _has_impact else "open"),
        # Exact-push model: once resolved, the real days keep pushing until
        # Daily Report actual dates take over (task_status engine).
        "push_model": "exact",
        "linked_task_ids": linked_ids,
        "per_task_impacts": impacts,
        "logged_date": doc.get("date"),
        "resolved_date": None,
        "resolved_note": None,
        "resolved_by_user_id": None,
        "ai_report": None,
        "ai_report_generated_at": None,
        "reported_by": ctx["user"]["id"], "reported_at": utc_now().isoformat(),
        "created_at": utc_now().isoformat(),
    })
    # Addition 5 -- locked-DR add policy.
    # 12/08/2026: the submitted / approved report rule runs on every report
    # the record is filed on, supplements included (is_supplement used to
    # skip it, so anyone could add to someone else's approved report).
    from services.edit_permissions import enforce_locked_report_rules
    _locked_add = await enforce_locked_report_rules(
        ctx, doc, action="add",
        reason=add_reason or doc.get("supplement_reason"), event_type="delay",
    )
    is_locked_add = _locked_add.locked
    if is_locked_add and not add_reason:
        add_reason = _locked_add.reason
    # Bucket D Phase 4 -- supplement metadata + audit (no-op for normal
    # creates; raises 422 + writes SUPPLEMENT_FILED for supplements).
    from services.dr_activity_linkage import (
        stamp_supplement_metadata, validate_supplement_parent_locked,
    )
    if doc.get("is_supplement") and doc.get("parent_daily_report_id"):
        await validate_supplement_parent_locked(
            tenant_id=ctx["tenant_id"],
            parent_daily_report_id=doc["parent_daily_report_id"],
        )
    sup_audit = stamp_supplement_metadata(doc, actor_id=ctx["user"]["id"], fact_type="delay")
    await db.delays.insert_one(doc.copy())

    # CPM Part E (2026-05-15) -- auto-recompute fires BEFORE the audit
    # so the re-resolve below sees fresh float and the INSERT audit
    # captures the correct consumes_float_only / pushes_critical_path
    # / float_at_logging_days values. Fail-safe -- a CPM bug cannot
    # block the delay from being saved (it's already in the DB).
    from services.cpm import auto_recompute_after_event
    await auto_recompute_after_event(
        ctx["tenant_id"], doc["project_id"],
        actor_id=ctx["user"]["id"], request_id=ctx["request_id"],
    )
    # Re-snapshot per_task_impacts with FRESH total_float_days +
    # is_critical_path (the stale-float fix). _resolve_task_impacts
    # rebuilds the array from doc.per_task_impacts.projected_impact_days
    # (unchanged user input) and the now-current task float fields.
    # Idempotent on FS+0 schedules where compute_cpm produces the
    # same float as before -- the dict comparison short-circuits the
    # extra DB write when nothing changed.
    if linked_ids:
        _, fresh_impacts = await _resolve_task_impacts(db, ctx["tenant_id"], doc)
        if fresh_impacts != doc.get("per_task_impacts"):
            doc["per_task_impacts"] = fresh_impacts
            await db.delays.update_one(
                tenant_filter(ctx["tenant_id"], {"id": doc["id"]}),
                {"$set": {"per_task_impacts": fresh_impacts}},
            )

    await write_audit(tenant_id=ctx["tenant_id"], table_name="delays", op="INSERT",
                      record_id=doc["id"], before=None, after=doc,
                      actor_id=ctx["user"]["id"], request_id=ctx["request_id"])
    if sup_audit:
        await write_audit(
            tenant_id=ctx["tenant_id"], table_name="delays", op="SUPPLEMENT_FILED",
            record_id=doc["id"], before=None, after=sup_audit,
            actor_id=ctx["user"]["id"], request_id=ctx["request_id"],
        )
    # Addition 5 -- stamp post_submit_added + write EVENT_ADDED_POST_SUBMIT
    # audit. Runs after INSERT so the audit captures the persisted row.
    if is_locked_add:
        from services.edit_permissions import stamp_add_metadata
        await stamp_add_metadata(
            db=db, collection="delays", record_id=doc["id"],
            tenant_id=ctx["tenant_id"], actor_id=ctx["user"]["id"],
            add_reason=add_reason or "", after=doc,
            request_id=ctx["request_id"],
        )
    # Bucket C1 Phase 2 — opening a delay flips has_open_blocker on every
    # linked task and may shift its computed_status to 'blocked'.
    # CPM Part E (2026-05-15) -- the projected_finish recompute that
    # used to live below was folded into auto_recompute_after_event
    # above so it runs BEFORE the audit (per the Part E ordering
    # spec). compute_and_persist_status stays here -- it depends on
    # blocker aggregation, not float, so its position is unchanged.
    from services.task_status import compute_and_persist_status
    for tid in (linked_ids or []):
        await compute_and_persist_status(db, ctx["tenant_id"], tid,
                                          actor_id=ctx["user"]["id"], request_id=ctx["request_id"])
    return Delay(**_enrich_delay_for_read(doc))


@router.get("/projects/{project_id}/delays", response_model=list[Delay])
async def list_delays(project_id: str,
                      affected_activity_id: Optional[str] = None,
                      ctx: dict = Depends(require_tenant)):
    db = get_db()
    # Filter soft-deleted leftovers from before the hard-delete fix
    # (status='deleted' was set by the old /crud/delays/{id} DELETE path).
    f = {"project_id": project_id, "status": {"$ne": "deleted"}}
    if affected_activity_id:
        # Bucket D Corrective -- gallery filter now matches against
        # master-schedule task ids (linked_task_ids), not the dropped
        # per-DR linked_dr_activity_ids field.
        f["linked_task_ids"] = affected_activity_id
    docs = await db.delays.find(
        tenant_filter(ctx["tenant_id"], f), {"_id": 0},
    ).sort("date", -1).to_list(500)
    return [Delay(**_enrich_delay_for_read(d)) for d in docs]


@router.get("/delays/{delay_id}", response_model=Delay)
async def get_delay(delay_id: str, ctx: dict = Depends(require_tenant)):
    db = get_db()
    d = await db.delays.find_one(tenant_filter(ctx["tenant_id"], {"id": delay_id}), {"_id": 0})
    if not d:
        raise HTTPException(404, "Delay not found")
    return Delay(**_enrich_delay_for_read(d))


# Fields written when a delay is resolved. Cleared when it is reopened
# (see update_delay); the audit trail keeps the old values.
DELAY_RESOLUTION_FIELDS = (
    "resolved_date", "resolved_note", "resolved_by_user_id",
    "actual_impact_days", "cpm_impact_summary", "released_float_on_resolution",
)
_DELAY_RESOLUTION_LIST_FIELDS = {"cpm_impact_summary", "released_float_on_resolution"}


@router.patch("/delays/{delay_id}", response_model=Delay)
async def update_delay(delay_id: str, payload: DelayUpdate, ctx: dict = Depends(require_tenant)):
    db = get_db()
    before = await db.delays.find_one(tenant_filter(ctx["tenant_id"], {"id": delay_id}), {"_id": 0})
    if not before:
        raise HTTPException(404, "Delay not found")
    # A read-only role may not file this on a daily report (403 role_read_only).
    await ensure_can_write_field_record(ctx, before, payload)
    raw = payload.model_dump(mode="json", exclude_unset=True)
    edit_reason = raw.pop("edit_reason", None)  # not a record field
    updates: dict = {k: v for k, v in raw.items() if v is not None}

    # Addition 4 -- locked-DR edit policy (tiered permissions + reason
    # + post-submit audit). On draft DRs returns is_locked_edit=False
    # and we skip the audit ceremony.
    from services.edit_permissions import (
        enforce_locked_dr_edit_policy, stamp_edit_metadata,
    )
    # Bug #49 (2026-05-13): pass updates + before so the policy can detect
    # the status-only-transition exemption and synthesize the effective
    # edit_reason from resolved_note when the user resolves a linked delay
    # from the standalone /delays page (no edit_reason capture there).
    # Every report the record is (or is being) filed on -- daily_report_id,
    # a supplement's parent report, linked_daily_report_id -- runs the same
    # locked-report rule (services.edit_permissions.enforce_locked_report_rules).
    from services.edit_permissions import enforce_locked_report_rules
    _locked = await enforce_locked_report_rules(
        ctx, before, updates, action="edit", reason=edit_reason,
        event_type="delay", event_id=delay_id, updates=updates, before=before,
    )
    is_locked_edit, effective_edit_reason = _locked.locked, _locked.reason

    # Bucket D Corrective -- the dr-activity re-validation that used to
    # live here is gone (field dropped). linked_task_ids re-validation
    # against master schedule happens after _resolve_task_impacts via
    # validate_linked_task_ids below.

    # If linked_task_ids OR per_task_impacts is in the patch, recompute the
    # snapshot — keep logic in one place rather than two slightly-different
    # branches.
    if "linked_task_ids" in updates or "per_task_impacts" in updates:
        merged = {
            "linked_task_ids": updates.get("linked_task_ids", before.get("linked_task_ids", [])),
            "per_task_impacts": updates.get("per_task_impacts", before.get("per_task_impacts", [])),
        }
        # CPM Part I (2026-05-15) -- merged dict lacks project_id and
        # id (those live on `before`). Pass them explicitly so
        # _resolve_task_impacts can query prior open-delay impacts
        # and exclude THIS delay from its own sum (the edit case --
        # we don't want a 5d-impact edit-to-4d to double-count the
        # 5d original when computing remaining float).
        new_ids, new_impacts = await _resolve_task_impacts(
            db, ctx["tenant_id"], merged,
            project_id=before["project_id"],
            exclude_delay_id=delay_id,
        )
        # Bucket D Corrective -- validate the resolved task ids against
        # master schedule (cross-project safety + min-1 invariant).
        from services.dr_activity_linkage import validate_linked_task_ids
        new_ids = await validate_linked_task_ids(
            tenant_id=ctx["tenant_id"],
            project_id=before["project_id"],
            task_ids=new_ids,
            required=True,
        )
        updates["linked_task_ids"] = new_ids
        updates["per_task_impacts"] = new_impacts

    # Status transition → resolved: stamp resolver fields if not provided.
    # Note (Item 1, 2026-05-06): we deliberately do NOT auto-fill
    # resolved_date from utc_now().date() — the server's UTC date can be
    # tomorrow relative to the user (e.g. EST 8 PM = next-day UTC), which
    # caused same-day resolutions to render as 1 day open. The frontend
    # always supplies resolved_date from a date picker prefilled with the
    # user's LOCAL today, so the field arrives correct. Resolved_by we
    # still stamp here because it isn't user-input.
    # Part L-3 extension (2026-07-03): the stamp block below ALSO fires on
    # a resolved_date CORRECTION against an already-resolved delay -- the
    # frontend doesn't re-send status on a date-only edit, so the old
    # `status == "resolved"` guard alone left a stale actual_impact_days
    # behind. Same for an impact_start_date edit on a resolved delay (the
    # actual's ANCHOR moved, so the stamp must follow). The recompute later
    # in this handler then carries the moved actual into the schedule
    # engine (a Mode-2 project pushes the new number on its next sync).
    _resolving_now = updates.get("status") == "resolved"
    _resolved_anchor_edit = (
        ("resolved_date" in updates or "impact_start_date" in updates)
        and updates.get("status", before.get("status")) == "resolved"
    )
    if _resolving_now or _resolved_anchor_edit:
        if _resolving_now and "resolved_by_user_id" not in updates:
            updates["resolved_by_user_id"] = ctx["user"]["id"]
        # CPM Part L-3 (2026-05-16) -- capture actual_impact_days at
        # resolution time. Computed as working_days_between(
        # anchor, resolved_date), where the ANCHOR (2026-07-03) is the
        # explicit impact_start_date when present -- the user-declared
        # "when the impact begins" -- falling back to logged_date/date
        # for legacy rows. Federal TIA defensibility: the
        # variance between projected_impact_days (super's day-one
        # estimate, captured immutably on per_task_impacts) and
        # actual_impact_days (this field) is the schedule analyst's
        # accuracy metric.
        #
        # Edge cases:
        #   * anchor missing (legacy delay without impact_start_date or
        #     `date`): fall back down the chain. If none parseable, skip
        #     the computation -- leave field None.
        #   * resolved_date missing: shouldn't reach here (frontend
        #     supplies via date picker), but defensive: use the
        #     before-row's resolved_date if present.
        #   * resolved < anchor: negative, but working_days_between
        #     handles that via -recursion. Clamp to 0 since "negative
        #     actual impact" is nonsense (covers a future-dated
        #     impact_start_date closed before its window opened).
        #   * D7 -- once stamped, actual_impact_days follows its anchor
        #     AND the resolved_date: a subsequent edit of either triggers
        #     re-computation here (this branch fires whenever
        #     status=resolved is in the PATCH, and since 2026-07-03 also
        #     when resolved_date OR impact_start_date is patched while
        #     the delay stays resolved); a transition OUT of resolved
        #     clears the stamp (2026-11-30, see "Reopening" below; the
        #     audit trail keeps the old value).
        try:
            from services.working_days import working_days_between
            from datetime import date as _date
            res_date_raw = (
                updates.get("resolved_date")
                or before.get("resolved_date")
            )
            # Anchor chain (2026-07-03): the patch's impact_start_date
            # wins (it's the edit being applied), then the stored one,
            # then the legacy logged_date/date fallbacks.
            logged_raw = (
                updates.get("impact_start_date")
                or before.get("impact_start_date")
                or before.get("logged_date")
                or before.get("date")
            )
            def _parse_d(v):
                if isinstance(v, _date):
                    return v
                if isinstance(v, str):
                    return _date.fromisoformat(v[:10])
                return None
            res_d = _parse_d(res_date_raw)
            log_d = _parse_d(logged_raw)
            if res_d and log_d:
                # Days off on the project's own calendar are not counted.
                from services.project_calendar import project_holidays
                hol = await project_holidays(db, ctx["tenant_id"], before.get("project_id"))
                actual = max(0, working_days_between(log_d, res_d, holidays=hol))
                updates["actual_impact_days"] = actual
        except Exception as exc:
            import logging
            logging.getLogger("field_events_router").warning(
                "Part L-3 actual_impact_days computation failed for "
                "delay=%s: %s", delay_id, exc,
            )
    # Reopening (2026-11-30): a delay moving from resolved back to open (or
    # in progress) must not keep its old resolution behind. Left in place,
    # resolved_date / resolved_note / actual_impact_days made an open delay
    # look resolved and the time impact analysis counted it as 0 days
    # instead of its estimate. The values are cleared here; the UPDATE
    # audit below keeps the before-image and a DELAY_REOPENED entry records
    # exactly what was cleared, so the history is not lost.
    _reopening = (
        before.get("status") == "resolved"
        and "status" in updates
        and updates["status"] != "resolved"
    )
    _cleared_resolution: dict = {}
    if _reopening:
        _cleared_resolution = {
            k: before.get(k) for k in DELAY_RESOLUTION_FIELDS
            if before.get(k) not in (None, [], "")
        }
        for k in DELAY_RESOLUTION_FIELDS:
            updates[k] = [] if k in _DELAY_RESOLUTION_LIST_FIELDS else None
    elif updates.get("status", before.get("status")) != "resolved":
        # A delay that is not resolved does not take a resolution: a stray
        # resolved_date / resolved_note on an open delay is not stored.
        for k in DELAY_RESOLUTION_FIELDS:
            updates.pop(k, None)
    # Any AI-report write also stamps generated_at
    if "ai_report" in updates:
        updates["ai_report_generated_at"] = utc_now().isoformat()

    if updates:
        await db.delays.update_one(
            tenant_filter(ctx["tenant_id"], {"id": delay_id}), {"$set": updates},
        )
    after = await db.delays.find_one(tenant_filter(ctx["tenant_id"], {"id": delay_id}), {"_id": 0})

    # Bucket C1 Phase 5 — when a delay transitions to resolved, compute
    # actual-vs-projected impact per linked task and stamp a release/
    # absorb summary on the delay so the AI report and detail page can
    # surface it. Pure calculation; the projected_finish recompute (now
    # in auto_recompute_after_event below) picks up the resolved state
    # (excluded from the open-delay sum).
    if updates.get("status") == "resolved" and before.get("status") != "resolved":
        await _stamp_resolution_release(db, ctx["tenant_id"], delay_id, after)
        # Bucket C2 Phase 3 — if a mitigation was chosen for this delay,
        # flip it to 'executed' so the frontend knows to prompt for
        # actuals. The transition is silent — no audit entry needed
        # because the user-facing OUTCOME_RECORD audit fires when actuals
        # are recorded via /mitigations/{id}/record-outcome.
        if after.get("chosen_mitigation_id"):
            await db.mitigations.update_one(
                {"tenant_id": ctx["tenant_id"], "id": after["chosen_mitigation_id"],
                 "decision_status": "chosen"},
                {"$set": {"decision_status": "executed",
                           "updated_at": utc_now().isoformat()}},
            )
        after = await db.delays.find_one(tenant_filter(ctx["tenant_id"], {"id": delay_id}), {"_id": 0})

    # CPM Part E (2026-05-15) -- auto-recompute fires BEFORE the audit
    # so the re-resolve sees fresh float. Wrapped fail-safe; a CPM bug
    # cannot block the delay UPDATE from completing (the row is
    # already updated in DB above).
    from services.cpm import auto_recompute_after_event
    await auto_recompute_after_event(
        ctx["tenant_id"], after["project_id"],
        actor_id=ctx["user"]["id"], request_id=ctx["request_id"],
    )
    # Re-snapshot per_task_impacts with fresh float. Operates on the
    # current `after` doc -- whatever per_task_impacts shape exists
    # after Phase 4 _resolve_task_impacts above, the second resolve
    # rebuilds float_at_logging_days / consumes_float_only /
    # pushes_critical_path from the now-current task fields.
    if after.get("linked_task_ids"):
        _, fresh_impacts = await _resolve_task_impacts(db, ctx["tenant_id"], after)
        if fresh_impacts != after.get("per_task_impacts"):
            after["per_task_impacts"] = fresh_impacts
            await db.delays.update_one(
                tenant_filter(ctx["tenant_id"], {"id": delay_id}),
                {"$set": {"per_task_impacts": fresh_impacts}},
            )

    await write_audit(tenant_id=ctx["tenant_id"], table_name="delays", op="UPDATE",
                      record_id=delay_id, before=before, after=after,
                      actor_id=ctx["user"]["id"], request_id=ctx["request_id"])

    if _reopening:
        try:
            await write_audit(
                tenant_id=ctx["tenant_id"], table_name="delays",
                op="DELAY_REOPENED", record_id=delay_id,
                before={"status": before.get("status"), **_cleared_resolution},
                after={"status": after.get("status")},
                actor_id=ctx["user"]["id"], request_id=ctx["request_id"],
            )
        except Exception:
            import logging
            logging.getLogger("field_events_router").warning(
                "DELAY_REOPENED audit failed for delay=%s", delay_id,
                exc_info=True,
            )

    # CPM Part L-3 (2026-05-16) -- DELAY_RESOLVED audit op fires only
    # on the open -> resolved transition. Captures the variance
    # snapshot (projected impacts at log time + actual impact days
    # at resolution) so TIA generator can query the audit_log
    # directly for "all resolution variances" without parsing every
    # UPDATE op's before/after delta. The standard UPDATE audit
    # above continues to fire as well (chain integrity preserved).
    if updates.get("status") == "resolved" and before.get("status") != "resolved":
        try:
            projected_at_log = [
                {
                    "task_id": imp.get("task_id"),
                    "projected_impact_days": imp.get("projected_impact_days"),
                }
                for imp in (before.get("per_task_impacts") or [])
                if isinstance(imp, dict) and imp.get("task_id")
            ]
            await write_audit(
                tenant_id=ctx["tenant_id"], table_name="delays",
                op="DELAY_RESOLVED",
                record_id=delay_id,
                before={
                    "status": before.get("status"),
                    "projected_impacts_at_log": projected_at_log,
                    "logged_date": str(before.get("logged_date") or before.get("date") or ""),
                },
                after={
                    "status": "resolved",
                    "resolved_date": str(after.get("resolved_date") or ""),
                    "actual_impact_days": after.get("actual_impact_days"),
                    "resolved_by_user_id": after.get("resolved_by_user_id"),
                    "resolved_note": after.get("resolved_note"),
                    # Variance summary: per-task delta projected vs actual.
                    # actual_impact_days lives on the parent delay row
                    # (one value); projected_impact_days lives per task.
                    # TIA generator pairs them up.
                    "variance_summary": {
                        "actual_total_days": after.get("actual_impact_days"),
                        "projected_total_days": sum(
                            (imp.get("projected_impact_days") or 0)
                            for imp in projected_at_log
                        ) if projected_at_log else None,
                    },
                },
                actor_id=ctx["user"]["id"],
                request_id=ctx["request_id"],
            )
        except Exception:
            import logging
            logging.getLogger("field_events_router").warning(
                "Part L-3 DELAY_RESOLVED audit failed for delay=%s",
                delay_id, exc_info=True,
            )

    # Addition 4 -- if this was a locked-DR edit, stamp edit metadata +
    # write the EVENT_EDITED_POST_SUBMIT audit entry alongside the
    # regular UPDATE audit so TIA Section 12 surfaces edits prominently.
    if is_locked_edit:
        after = await db.delays.find_one(tenant_filter(ctx["tenant_id"], {"id": delay_id}), {"_id": 0})
        await stamp_edit_metadata(
            db=db, collection="delays", record_id=delay_id,
            tenant_id=ctx["tenant_id"], actor_id=ctx["user"]["id"],
            # Bug #49 (2026-05-13): use effective_edit_reason -- on the
            # status-only-transition exemption path this carries the
            # synthesized note-derived reason; on all other paths it
            # equals the user-supplied edit_reason.
            edit_reason=effective_edit_reason, before=before, after=after,
            request_id=ctx["request_id"],
        )

    # Bucket C1 Phase 2 + 4 — recompute status for the union of OLD and
    # NEW linked tasks (in case linkage changed). CPM Part E (2026-05-15)
    # -- the project-wide compute_projected_finish_dates that used to
    # live here was folded into auto_recompute_after_event above so
    # the re-resolve sees fresh state. compute_and_persist_status stays
    # here -- it depends on blocker aggregation, not float, so its
    # position relative to the audit is unchanged.
    from services.task_status import compute_and_persist_status
    affected_task_ids = list({*(before.get("linked_task_ids") or []),
                               *(after.get("linked_task_ids") or [])})
    for tid in affected_task_ids:
        await compute_and_persist_status(db, ctx["tenant_id"], tid,
                                          actor_id=ctx["user"]["id"], request_id=ctx["request_id"])
    return Delay(**_enrich_delay_for_read(after))


async def _stamp_resolution_release(db, tenant_id: str, delay_id: str, delay: dict) -> None:
    """Bucket C1 Phase 5 — at resolution time, compute actual elapsed days
    vs each linked task's projected_impact_days, then stash the breakdown
    on the delay record. Frontend Delay detail page + AI report read this.
    Schedule float restoration happens automatically because the
    subsequent compute_projected_finish_dates call no longer counts this
    delay in its open-delay sum (status='resolved' excludes it)."""
    logged = delay.get("logged_date") or delay.get("date")
    resolved = delay.get("resolved_date")
    actual_days = 0
    if logged and resolved:
        try:
            ld = _date.fromisoformat(str(logged)[:10])
            rd = _date.fromisoformat(str(resolved)[:10])
            actual_days = max(0, (rd - ld).days)
        except Exception:
            actual_days = 0

    cpm_impact: list[dict] = []
    released: list[str] = []
    for imp in (delay.get("per_task_impacts") or []):
        proj = float(imp.get("projected_impact_days") or 0)
        # Released float = projected - actual (clamped at 0). Schedule
        # absorbs min(actual, projected); the remainder is restored.
        absorbed = min(float(actual_days), proj)
        restored = max(0.0, proj - float(actual_days))
        cpm_impact.append({
            "task_id": imp.get("task_id"),
            "projected_impact_days": proj,
            "actual_days_open": actual_days,
            "absorbed_days": absorbed,
            "restored_float_days": restored,
            "projected_finish_shift_days": absorbed,
        })
        if restored > 0 and imp.get("task_id"):
            released.append(imp["task_id"])

    await db.delays.update_one(
        {"id": delay_id},
        {"$set": {
            "cpm_impact_summary": cpm_impact,
            "released_float_on_resolution": released,
        }},
    )


@router.delete("/delays/{delay_id}")
async def delete_delay(delay_id: str, ctx: dict = Depends(require_tenant),
                       reason: Optional[str] = None,
                       edit_reason: Optional[str] = None):
    db = get_db()
    before = await db.delays.find_one(tenant_filter(ctx["tenant_id"], {"id": delay_id}), {"_id": 0})
    if not before:
        raise HTTPException(404, "Delay not found")
    # A read-only role may not file this on a daily report (403 role_read_only).
    await ensure_can_change_linked_report(ctx, before)
    # Only whoever logged it (or the report author), an admin or a project
    # manager may delete a delay; the read-only roles never (403).
    await ensure_can_delete_field_record(ctx, before)
    # On a submitted or approved report (12/08/2026): the report's author,
    # an admin or a project manager, with a reason (query `reason`).
    from services.edit_permissions import enforce_locked_report_rules, record_locked_change
    locked_change = await enforce_locked_report_rules(
        ctx, before, action="delete", reason=edit_reason or reason,
        event_type="delay", event_id=delay_id,
    )
    await db.delays.delete_one(tenant_filter(ctx["tenant_id"], {"id": delay_id}))
    await record_locked_change(ctx, locked_change, collection="delays",
                               record_id=delay_id, action="delete", before=before)

    # CPM Part E (2026-05-15) -- auto-recompute fires immediately
    # after the delete so the project's float / projected_finish
    # state is fresh by the time the audit op records DELETE. There
    # is no per_task_impacts to re-resolve here (the delay row is
    # gone); the audit captures `before` as-is. Fail-safe.
    from services.cpm import auto_recompute_after_event
    await auto_recompute_after_event(
        ctx["tenant_id"], before["project_id"],
        actor_id=ctx["user"]["id"], request_id=ctx["request_id"],
    )

    await write_audit(tenant_id=ctx["tenant_id"], table_name="delays", op="DELETE",
                      record_id=delay_id, before=before, after=None,
                      actor_id=ctx["user"]["id"], request_id=ctx["request_id"])
    # Bucket C1 Phase 2 + 4 — deleting a delay may unblock its linked
    # tasks. CPM Part E (2026-05-15) -- the project-wide
    # compute_projected_finish_dates that used to live here was
    # folded into auto_recompute_after_event above.
    from services.task_status import compute_and_persist_status
    for tid in (before.get("linked_task_ids") or []):
        await compute_and_persist_status(db, ctx["tenant_id"], tid,
                                          actor_id=ctx["user"]["id"], request_id=ctx["request_id"])
    return {"ok": True}


@router.post("/delays/{delay_id}/generate-ai-report", response_model=Delay)
async def generate_delay_ai_report(delay_id: str, ctx: dict = Depends(require_tenant)):
    """Generate (or regenerate) the AI narrative for this delay and persist
    it on the delay record. Idempotent — overwrites previous report."""
    from services.ai_agents import generate_delay_report
    from services.ai_unavailable import (
        AiUnavailableError, ensure_ai_available, DELAY_REPORT_UNAVAILABLE_MESSAGE,
    )
    db = get_db()
    delay = await db.delays.find_one(tenant_filter(ctx["tenant_id"], {"id": delay_id}), {"_id": 0})
    if not delay:
        raise HTTPException(404, "Delay not found")
    # The report is saved on the delay: the read-only roles may not (2026-11-30).
    from auth import ensure_field_record_writer
    ensure_field_record_writer(ctx)
    # On a delay filed on a daily report, the report's rules decide who may
    # replace the narrative (12/08/2026); no reason is asked, since it is
    # worked out from the delay, but the change is in the audit log.
    from services.edit_permissions import ensure_may_refresh_derived_data
    await ensure_may_refresh_derived_data(ctx, delay)
    # No AI key: plain 422 "ai_unavailable" and the earlier report is kept
    # (a failed call inside generate_delay_report raises the same answer).
    ensure_ai_available(DELAY_REPORT_UNAVAILABLE_MESSAGE)
    delay = _enrich_delay_for_read(delay)
    report = await generate_delay_report(tenant_id=ctx["tenant_id"], delay=delay)
    if not str(report or "").strip():
        raise AiUnavailableError(DELAY_REPORT_UNAVAILABLE_MESSAGE)
    await db.delays.update_one(
        tenant_filter(ctx["tenant_id"], {"id": delay_id}),
        {"$set": {"ai_report": report, "ai_report_generated_at": utc_now().isoformat()}},
    )
    after = await db.delays.find_one(tenant_filter(ctx["tenant_id"], {"id": delay_id}), {"_id": 0})
    await write_audit(
        tenant_id=ctx["tenant_id"], table_name="delays", op="DELAY_AI_REPORT_GENERATED",
        record_id=delay_id,
        before={"ai_report_generated_at": delay.get("ai_report_generated_at")},
        after={"ai_report_generated_at": (after or {}).get("ai_report_generated_at"),
               "daily_report_id": (after or {}).get("daily_report_id")},
        actor_id=ctx["user"]["id"], request_id=ctx.get("request_id"),
    )
    return Delay(**_enrich_delay_for_read(after))


@router.get("/delays/{delay_id}/ai-report/pdf")
async def export_delay_ai_report_pdf(delay_id: str, ctx: dict = Depends(require_tenant)):
    """Stream a WeasyPrint PDF of the AI delay report. 422 if the report
    has not been generated yet — UI should generate first."""
    from fastapi import Response
    from services.pdf_safety import arender_pdf
    # CPM Part G (2026-05-15) -- logged_date rendered MM/DD/YYYY via
    # the shared backend chokepoint. The PDF letterhead pulls the
    # "Delay logged" date prominently; MM/DD/YYYY matches the
    # on-screen page display (formatDateDisplay in lib/dateUtil.js).
    from services.date_format import format_date_mmddyyyy
    db = get_db()
    delay = await db.delays.find_one(tenant_filter(ctx["tenant_id"], {"id": delay_id}), {"_id": 0})
    if not delay:
        raise HTTPException(404, "Delay not found")
    if not delay.get("ai_report"):
        raise HTTPException(422, "AI report not generated yet — call /generate-ai-report first")
    proj = await db.projects.find_one(
        tenant_filter(ctx["tenant_id"], {"id": delay["project_id"]}),
        {"_id": 0, "name": 1},
    ) or {}

    def esc(s):
        return ("" if s is None else str(s)).replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")

    delay = _enrich_delay_for_read(delay)

    # Item 3 (2026-05-06) — render WBS code + description for linked tasks
    # rather than a truncated UUID. Falls back to activity_code if wbs is
    # missing, and to the truncated id if neither is set (impossible in
    # practice but cheap to guard).
    impacts = delay.get("per_task_impacts") or []
    task_ids = [i["task_id"] for i in impacts if i.get("task_id")]
    task_lookup: dict[str, dict] = {}
    if task_ids:
        task_docs = await db.tasks.find(
            tenant_filter(ctx["tenant_id"], {"id": {"$in": task_ids}}),
            {"_id": 0, "id": 1, "wbs": 1, "activity_code": 1, "description": 1},
        ).to_list(len(task_ids))
        task_lookup = {t["id"]: t for t in task_docs}

    def _task_label(task_id: str) -> str:
        t = task_lookup.get(task_id) or {}
        code = t.get("wbs") or t.get("activity_code") or (task_id[:8] if task_id else "?")
        desc = t.get("description") or ""
        return f"{code} — {desc}" if desc else code

    # CPM Part I (2026-05-15) -- expanded impact row surfaces the
    # full remaining-float math so a litigator can trace the verdict
    # back to its inputs (structural float, prior open impacts,
    # remaining float, this delay's impact). The verdict text shifts
    # from "within float" -> "within remaining float" so the
    # cumulative semantic is explicit on the printed exhibit.
    def _fmt_num(v):
        if v is None:
            return "—"
        try:
            return f"{float(v):g}"
        except (TypeError, ValueError):
            return esc(v)
    impact_rows = "".join(
        f"<tr><td>{esc(_task_label(i.get('task_id') or ''))}</td>"
        f"<td class='num'>{_fmt_num(i.get('projected_impact_days'))}</td>"
        f"<td class='num'>{_fmt_num(i.get('float_at_logging_days'))}</td>"
        f"<td class='num'>{_fmt_num(i.get('prior_open_impacts_at_logging_days'))}</td>"
        f"<td class='num'>{_fmt_num(i.get('remaining_float_at_logging_days'))}</td>"
        f"<td>{('within remaining float' if i.get('consumes_float_only') else 'pushes critical path' if i.get('pushes_critical_path') else 'no verdict (float unknown)')}</td></tr>"
        for i in impacts
    ) or "<tr><td colspan='6' class='muted'>No linked tasks.</td></tr>"

    body_html = esc(delay.get("ai_report") or "").replace("\n", "<br/>")

    html = f"""<!DOCTYPE html>
<html><head><meta charset='utf-8'><style>
@page {{ size: Letter; margin: 0.75in; }}
body {{ font-family: 'Helvetica', sans-serif; color: #0f172a; font-size: 10pt; }}
h1 {{ font-size: 17pt; margin: 0; }}
.meta {{ margin-top: 4px; font-size: 9pt; color: #475569; }}
.banner {{ background: #f1f5f9; border-left: 3px solid #d97706; padding: 8px 12px; margin: 12px 0; font-size: 9pt; }}
table {{ width: 100%; border-collapse: collapse; margin-top: 10px; font-size: 9pt; }}
th {{ background: #1e293b; color: white; padding: 6px; text-align: left; font-weight: 600; }}
td {{ padding: 5px 6px; border-bottom: 1px solid #e2e8f0; }}
.code {{ font-family: monospace; font-size: 8pt; }}
.num {{ text-align: right; font-variant-numeric: tabular-nums; }}
.muted {{ color: #64748b; }}
h2 {{ font-size: 11pt; margin: 18px 0 6px; color: #1e293b; border-bottom: 1px solid #cbd5e1; padding-bottom: 4px; }}
.report {{ font-size: 10pt; line-height: 1.55; margin-top: 6px; }}
</style></head><body>
<h1>AI Delay Report — {esc(proj.get('name') or delay.get('project_id'))}</h1>
<div class='meta'>Delay logged: <b>{esc(format_date_mmddyyyy(delay.get('logged_date') or delay.get('date')))}</b>
  · severity <b>{esc(delay.get('severity'))}</b>
  · status <b>{esc(delay.get('status'))}</b>
  · {esc(delay.get('duration_days') or 0)}d open</div>
<div class='banner'><b>Description:</b> {esc(delay.get('description'))}</div>

<h2>Linked tasks · remaining-float verdict at logging</h2>
<table>
<thead><tr>
  <th>Task</th>
  <th>Impact (d)</th>
  <th title="Pure CPM structural float -- task can slip this many days without delaying project finish.">Structural float (d)</th>
  <th title="Sum of projected_impact_days from OTHER currently-open delays on this same task at the moment this delay was logged.">Prior open impacts (d)</th>
  <th title="max(0, structural float - prior open impacts). The slack this delay actually had to consume.">Remaining float (d)</th>
  <th>Verdict</th>
</tr></thead>
<tbody>{impact_rows}</tbody>
</table>

<h2>AI analysis</h2>
<div class='report'>{body_html}</div>

<div class='meta' style='margin-top:24px;font-size:8pt;color:#94a3b8;'>
  Generated {esc(delay.get('ai_report_generated_at'))} · ICE Schedule Ops
</div>
</body></html>"""
    pdf = await arender_pdf(html)
    return Response(
        content=pdf,
        media_type="application/pdf",
        headers={"content-disposition": f'attachment; filename="delay_{delay_id[:8]}_ai_report.pdf"'},
    )


@router.get("/daily-reports/{daily_report_id}/delay-reminders", response_model=list[Delay])
async def list_delay_reminders(daily_report_id: str, ctx: dict = Depends(require_tenant)):
    """Open/in-progress delays whose linked_task_ids intersect with the
    grid for this daily report. Returns the delay records themselves so
    the frontend can render a banner card list. Empty list = no banner."""
    db = get_db()
    dr = await db.daily_reports.find_one(
        tenant_filter(ctx["tenant_id"], {"id": daily_report_id}),
        {"_id": 0, "id": 1, "project_id": 1},
    )
    if not dr:
        raise HTTPException(404, "Daily report not found")
    grid = await db.daily_report_activities.find(
        {"daily_report_id": daily_report_id},
        {"_id": 0, "schedule_activity_id": 1},
    ).to_list(500)
    grid_task_ids = {r["schedule_activity_id"] for r in grid if r.get("schedule_activity_id")}
    if not grid_task_ids:
        return []
    open_delays = await db.delays.find(
        tenant_filter(ctx["tenant_id"], {
            "project_id": dr["project_id"],
            "status": {"$in": ["open", "in_progress"]},
            "linked_task_ids": {"$in": list(grid_task_ids)},
        }),
        {"_id": 0},
    ).sort("date", -1).to_list(200)
    return [Delay(**_enrich_delay_for_read(d)) for d in open_delays]


# --- Safety ---
@router.post("/safety-events", response_model=SafetyEvent)
async def create_safety(payload: SafetyEventCreate, ctx: dict = Depends(require_tenant)):
    db = get_db()
    # A read-only role may not file this on a daily report (403 role_read_only).
    await ensure_can_write_field_record(ctx, payload)
    # The project must belong to the caller's company (404 otherwise).
    await require_project(ctx, payload.project_id)
    await _check_linked_records(ctx, [
        ("daily_report", payload.daily_report_id),
        ("daily_report", payload.parent_daily_report_id),
    ])
    doc = payload.model_dump(mode="json")
    # Addition 5 (2026-05-12) -- "add to locked DR" flow.
    add_reason = doc.pop("add_reason", None)
    # Bucket D Corrective -- master-schedule task linkage OPTIONAL for
    # safety (some events are area-wide and don't tie to a specific
    # task). Validation just confirms ids resolve to project tasks if
    # provided.
    from services.dr_activity_linkage import validate_linked_task_ids
    doc["linked_task_ids"] = await validate_linked_task_ids(
        tenant_id=ctx["tenant_id"],
        project_id=doc["project_id"],
        task_ids=doc.get("linked_task_ids") or [],
        required=False,
    )
    doc.update({
        "id": gen_id(), "tenant_id": ctx["tenant_id"], "status": "open",
        "reported_by": ctx["user"]["id"], "reported_at": utc_now().isoformat(),
        "created_at": utc_now().isoformat(),
    })
    # Addition 5 -- locked-DR add policy.
    # 12/08/2026: the submitted / approved report rule runs on every report
    # the record is filed on, supplements included (is_supplement used to
    # skip it, so anyone could add to someone else's approved report).
    from services.edit_permissions import enforce_locked_report_rules
    _locked_add = await enforce_locked_report_rules(
        ctx, doc, action="add",
        reason=add_reason or doc.get("supplement_reason"), event_type="safety",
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
    sup_audit = stamp_supplement_metadata(doc, actor_id=ctx["user"]["id"], fact_type="safety_event")
    await db.safety_events.insert_one(doc.copy())
    await write_audit(tenant_id=ctx["tenant_id"], table_name="safety_events", op="INSERT",
                      record_id=doc["id"], before=None, after=doc,
                      actor_id=ctx["user"]["id"], request_id=ctx["request_id"])
    if sup_audit:
        await write_audit(
            tenant_id=ctx["tenant_id"], table_name="safety_events", op="SUPPLEMENT_FILED",
            record_id=doc["id"], before=None, after=sup_audit,
            actor_id=ctx["user"]["id"], request_id=ctx["request_id"],
        )
    if is_locked_add:
        from services.edit_permissions import stamp_add_metadata
        await stamp_add_metadata(
            db=db, collection="safety_events", record_id=doc["id"],
            tenant_id=ctx["tenant_id"], actor_id=ctx["user"]["id"],
            add_reason=add_reason or "", after=doc,
            request_id=ctx["request_id"],
        )
    # Bug #53 (2026-05-13) -- the Bug #50 recompute hook here was
    # removed when safety events were dropped from blocker aggregation.
    # The linked_task_ids field stays on the safety event (gallery
    # filter + per-task lookups still work); only the task-status
    # recompute is gone since safety no longer contributes to
    # has_open_blocker / open_blocker_count.
    return SafetyEvent(**_enrich_safety_for_read(doc))


def _enrich_safety_for_read(d: dict) -> dict:
    """Back-fill required SafetyEvent fields for legacy documents.

    Old safety_events records (pre 2026-05-25) lack `date` and
    `reported_at` -- newer voice-intake writes set both. Mirror the
    same defensive fallback we use for delays so the list endpoint
    doesn't 500 the whole page.
    """
    if not d.get("date"):
        if d.get("created_at"):
            d["date"] = str(d["created_at"])[:10]
        else:
            d["date"] = project_today().isoformat()
    if not d.get("reported_at"):
        d["reported_at"] = d.get("created_at") or project_today().isoformat()
    return d


@router.get("/projects/{project_id}/safety-events", response_model=list[SafetyEvent])
async def list_safety(project_id: str,
                       affected_activity_id: Optional[str] = None,
                       ctx: dict = Depends(require_tenant)):
    db = get_db()
    # Filter soft-deleted leftovers from the old /crud/ DELETE path.
    f = {"project_id": project_id, "status": {"$ne": "deleted"}}
    if affected_activity_id:
        # Bucket D Corrective -- gallery filter on master-schedule tasks.
        f["linked_task_ids"] = affected_activity_id
    docs = await db.safety_events.find(
        tenant_filter(ctx["tenant_id"], f), {"_id": 0},
    ).sort("date", -1).to_list(500)
    return [SafetyEvent(**_enrich_safety_for_read(d)) for d in docs]


# Addition 4 -- post-submit edit endpoint for safety_events. Same
# locked-DR edit policy + audit pattern as delays/rfis/photos.
@router.patch("/safety-events/{event_id}", response_model=SafetyEvent)
async def update_safety_event(
    event_id: str, payload: SafetyEventUpdate,
    ctx: dict = Depends(require_tenant),
):
    db = get_db()
    before = await db.safety_events.find_one(
        tenant_filter(ctx["tenant_id"], {"id": event_id}), {"_id": 0},
    )
    if not before:
        raise HTTPException(404, "This safety event could not be found.")
    # A read-only role may not file this on a daily report (403 role_read_only).
    await ensure_can_write_field_record(ctx, before, payload)
    raw = payload.model_dump(mode="json", exclude_unset=True)
    edit_reason = raw.pop("edit_reason", None)
    updates = {k: v for k, v in raw.items() if v is not None}
    # 12/31/2026 round 5: the Date box; a record on a daily report keeps its date.
    from services.generic_edit_rules import check_date_edit
    await check_date_edit(ctx, before, updates, db=db)
    if not updates and not edit_reason:
        return SafetyEvent(**_enrich_safety_for_read(before))
    from services.edit_permissions import (
        enforce_locked_dr_edit_policy, stamp_edit_metadata,
    )
    # Bug #55 (2026-05-14): safety NOW has status / closed_note /
    # closed_date fields on SafetyEventUpdate, so the close flow can
    # take the Bug #49 status-only exemption like delays/RFIs/QC.
    # Passing updates + before so the policy can run the projection-
    # equal diff. (Pre-Bug #55, safety was intentionally not in
    # STATUS_TRANSITION_CONFIGS because the close flow didn't exist.)
    # Every report the record is (or is being) filed on -- daily_report_id,
    # a supplement's parent report, linked_daily_report_id -- runs the same
    # locked-report rule (services.edit_permissions.enforce_locked_report_rules).
    from services.edit_permissions import enforce_locked_report_rules
    _locked = await enforce_locked_report_rules(
        ctx, before, updates, action="edit", reason=edit_reason,
        event_type="safety", event_id=event_id, updates=updates, before=before,
    )
    is_locked_edit, effective_edit_reason = _locked.locked, _locked.reason
    if "linked_task_ids" in updates:
        # Bucket D Corrective -- master-schedule re-validation on PATCH.
        from services.dr_activity_linkage import validate_linked_task_ids
        updates["linked_task_ids"] = await validate_linked_task_ids(
            tenant_id=ctx["tenant_id"],
            project_id=before["project_id"],
            task_ids=updates["linked_task_ids"],
            required=False,
        )
    await db.safety_events.update_one(
        tenant_filter(ctx["tenant_id"], {"id": event_id}), {"$set": updates},
    )
    after = await db.safety_events.find_one(
        tenant_filter(ctx["tenant_id"], {"id": event_id}), {"_id": 0},
    )
    await write_audit(
        tenant_id=ctx["tenant_id"], table_name="safety_events", op="UPDATE",
        record_id=event_id, before=before, after=after,
        actor_id=ctx["user"]["id"], request_id=ctx["request_id"],
    )
    if is_locked_edit:
        after = await db.safety_events.find_one(
            tenant_filter(ctx["tenant_id"], {"id": event_id}), {"_id": 0},
        )
        await stamp_edit_metadata(
            db=db, collection="safety_events", record_id=event_id,
            tenant_id=ctx["tenant_id"], actor_id=ctx["user"]["id"],
            # Bug #49: effective_edit_reason == edit_reason here
            # (safety not in STATUS_TRANSITION_CONFIGS).
            edit_reason=effective_edit_reason, before=before, after=after,
            request_id=ctx["request_id"],
        )

    # Bug #53 (2026-05-13) -- Bug #50 recompute hook here removed; safety
    # events no longer aggregate into task blocker count per Sid's
    # clarification.
    return SafetyEvent(**_enrich_safety_for_read(after))


# --- QC ---
@router.post("/qc-issues", response_model=QcIssue)
async def create_qc(payload: QcIssueCreate, ctx: dict = Depends(require_tenant)):
    db = get_db()
    # A read-only role may not file this on a daily report (403 role_read_only).
    await ensure_can_write_field_record(ctx, payload)
    # The project must belong to the caller's company (404 otherwise).
    await require_project(ctx, payload.project_id)
    await _check_linked_records(ctx, [
        ("daily_report", payload.daily_report_id),
        ("daily_report", payload.parent_daily_report_id),
    ])
    doc = payload.model_dump(mode="json")
    # Addition 5 (2026-05-12) -- "add to locked DR" flow.
    add_reason = doc.pop("add_reason", None)
    # Bucket D Corrective -- master-schedule task linkage required (QC
    # drives the rework cascade in Phase 5; the linkage is the cascade's
    # seed). Cascade reads doc["linked_task_ids"] downstream.
    from services.dr_activity_linkage import validate_linked_task_ids
    doc["linked_task_ids"] = await validate_linked_task_ids(
        tenant_id=ctx["tenant_id"],
        project_id=doc["project_id"],
        task_ids=doc.get("linked_task_ids") or [],
        required=True,
    )
    doc.update({
        "id": gen_id(), "tenant_id": ctx["tenant_id"], "status": "open",
        "reported_by": ctx["user"]["id"], "reported_at": utc_now().isoformat(),
        "resolved_at": None, "resolution_notes": None,
        "created_at": utc_now().isoformat(),
    })
    # Addition 5 -- locked-DR add policy.
    # 12/08/2026: the submitted / approved report rule runs on every report
    # the record is filed on, supplements included (is_supplement used to
    # skip it, so anyone could add to someone else's approved report).
    from services.edit_permissions import enforce_locked_report_rules
    _locked_add = await enforce_locked_report_rules(
        ctx, doc, action="add",
        reason=add_reason or doc.get("supplement_reason"), event_type="qc",
    )
    is_locked_add = _locked_add.locked
    if is_locked_add and not add_reason:
        add_reason = _locked_add.reason
    # Bucket D Phase 5 -- if severity=rework_required, super-entered
    # rework_duration_days is required. Stamp the estimate metadata.
    # QC rework days (2026-05-17) -- the field is WORKING DAYS now.
    if doc.get("severity") == "rework_required":
        if not doc.get("rework_duration_days") or float(doc.get("rework_duration_days") or 0) <= 0:
            raise HTTPException(
                422, "rework_duration_days required when severity='rework_required'",
            )
        if not (doc.get("rework_duration_basis") or "").strip():
            raise HTTPException(
                422, "rework_duration_basis required when severity='rework_required'",
            )
        doc["rework_estimated_at"] = utc_now().isoformat()
        doc["rework_estimated_by"] = ctx["user"]["id"]
    # Bucket D Phase 4 -- supplement metadata + audit.
    from services.dr_activity_linkage import (
        stamp_supplement_metadata, validate_supplement_parent_locked,
    )
    if doc.get("is_supplement") and doc.get("parent_daily_report_id"):
        await validate_supplement_parent_locked(
            tenant_id=ctx["tenant_id"],
            parent_daily_report_id=doc["parent_daily_report_id"],
        )
    sup_audit = stamp_supplement_metadata(doc, actor_id=ctx["user"]["id"], fact_type="qc_issue")
    await db.qc_issues.insert_one(doc.copy())
    await write_audit(tenant_id=ctx["tenant_id"], table_name="qc_issues", op="INSERT",
                      record_id=doc["id"], before=None, after=doc,
                      actor_id=ctx["user"]["id"], request_id=ctx["request_id"])
    if sup_audit:
        await write_audit(
            tenant_id=ctx["tenant_id"], table_name="qc_issues", op="SUPPLEMENT_FILED",
            record_id=doc["id"], before=None, after=sup_audit,
            actor_id=ctx["user"]["id"], request_id=ctx["request_id"],
        )
    if is_locked_add:
        from services.edit_permissions import stamp_add_metadata
        await stamp_add_metadata(
            db=db, collection="qc_issues", record_id=doc["id"],
            tenant_id=ctx["tenant_id"], actor_id=ctx["user"]["id"],
            add_reason=add_reason or "", after=doc,
            request_id=ctx["request_id"],
        )
    # Bucket D Phase 5 -- trigger the rework cascade if severity asks
    # for it. The synthetic delay write + CPM cascade run inside the
    # service; this endpoint just kicks it off.
    if doc.get("severity") == "rework_required":
        from services.qc_rework_cascade import create_synthetic_delay_for_qc
        try:
            synthetic = await create_synthetic_delay_for_qc(
                tenant_id=ctx["tenant_id"], qc_issue=doc,
                actor_id=ctx["user"]["id"], request_id=ctx["request_id"],
            )
            if synthetic:
                doc["linked_synthetic_delay_id"] = synthetic["id"]
        except Exception as e:
            # Don't fail the QC create if the cascade hiccups; the QC
            # row exists and a follow-up trigger can re-run the cascade.
            await write_audit(
                tenant_id=ctx["tenant_id"], table_name="qc_issues",
                op="QC_REWORK_CASCADE_FAILED",
                record_id=doc["id"], before=None,
                after={"error": str(e)[:500]},
                actor_id=ctx["user"]["id"], request_id=ctx["request_id"],
            )
    # Bug #53 (2026-05-13) -- Bug #50 recompute hook here removed; QC
    # issues no longer aggregate into task blocker count per Sid's
    # clarification. The Phase-5 rework-cascade synthetic delay (above)
    # already triggers its OWN recompute via the delay create path
    # when severity=rework_required, so that hard schedule impact
    # still surfaces -- via the synthetic delay, not directly via QC.
    return QcIssue(**doc)


# Bucket D Phase 5 -- AI benchmark suggestion + outcome capture.
@router.get("/projects/{project_id}/qc-issues/rework-benchmark")
async def qc_rework_benchmark(project_id: str, ctx: dict = Depends(require_tenant)):
    """Returns a calibration RAG suggestion for rework hours based on
    prior outcomes recorded on this project. Pure advisory -- super's
    estimate stays authoritative."""
    from services.qc_rework_cascade import suggest_ai_benchmark
    return await suggest_ai_benchmark(ctx["tenant_id"], project_id)


@router.post("/qc-issues/{qc_id}/record-rework-outcome")
async def record_qc_rework_outcome(
    qc_id: str, payload: QcReworkOutcome,
    ctx: dict = Depends(require_tenant),
):
    db = get_db()
    qc = await db.qc_issues.find_one(
        tenant_filter(ctx["tenant_id"], {"id": qc_id}), {"_id": 0},
    )
    if not qc:
        raise HTTPException(404, "This quality issue could not be found.")
    # A read-only role may not file this on a daily report (403 role_read_only).
    await ensure_can_write_field_record(ctx, qc, payload)
    if qc.get("severity") != "rework_required":
        raise HTTPException(409, "QC issue is not flagged rework_required")
    from services.qc_rework_cascade import record_rework_outcome
    return await record_rework_outcome(
        tenant_id=ctx["tenant_id"], qc_issue=qc,
        actual_days=payload.rework_actual_days,
        notes=payload.rework_outcome_notes,
        actor_id=ctx["user"]["id"], request_id=ctx["request_id"],
    )


def _enrich_qc_for_read(d: dict) -> dict:
    """Back-fill required QcIssue fields for legacy documents (same
    defensive pattern as delays / safety)."""
    if not d.get("date"):
        if d.get("created_at"):
            d["date"] = str(d["created_at"])[:10]
        else:
            d["date"] = project_today().isoformat()
    if not d.get("reported_at"):
        d["reported_at"] = d.get("created_at") or project_today().isoformat()
    return d


@router.get("/projects/{project_id}/qc-issues", response_model=list[QcIssue])
async def list_qc(project_id: str,
                   affected_activity_id: Optional[str] = None,
                   ctx: dict = Depends(require_tenant)):
    db = get_db()
    # Filter soft-deleted leftovers from the old /crud/ DELETE path.
    f = {"project_id": project_id, "status": {"$ne": "deleted"}}
    if affected_activity_id:
        # Bucket D Corrective -- gallery filter on master-schedule tasks.
        f["linked_task_ids"] = affected_activity_id
    docs = await db.qc_issues.find(
        tenant_filter(ctx["tenant_id"], f), {"_id": 0},
    ).sort("date", -1).to_list(500)
    return [QcIssue(**_enrich_qc_for_read(d)) for d in docs]


# Addition 4 -- post-submit edit endpoint for qc_issues. Note: the
# Phase 5 cascade is one-shot at create time (severity=rework_required
# triggers synthetic delay), so this endpoint does NOT re-trigger the
# cascade if severity is patched after create. Admin-only severity
# flips that need a fresh cascade should delete the issue and recreate.
@router.patch("/qc-issues/{qc_id}", response_model=QcIssue)
async def update_qc_issue(
    qc_id: str, payload: QcIssueUpdate,
    ctx: dict = Depends(require_tenant),
):
    db = get_db()
    before = await db.qc_issues.find_one(
        tenant_filter(ctx["tenant_id"], {"id": qc_id}), {"_id": 0},
    )
    if not before:
        raise HTTPException(404, "This quality issue could not be found.")
    # A read-only role may not file this on a daily report (403 role_read_only).
    await ensure_can_write_field_record(ctx, before, payload)
    raw = payload.model_dump(mode="json", exclude_unset=True)
    edit_reason = raw.pop("edit_reason", None)
    updates = {k: v for k, v in raw.items() if v is not None}
    # 12/31/2026 round 5: the Date box; a record on a daily report keeps its date.
    from services.generic_edit_rules import check_date_edit
    await check_date_edit(ctx, before, updates, db=db)
    if not updates and not edit_reason:
        return QcIssue(**before)
    from services.edit_permissions import (
        enforce_locked_dr_edit_policy, stamp_edit_metadata,
    )
    # Bug #49 (2026-05-13): pass updates + before so the policy can
    # detect status-only transitions (open -> resolved with
    # resolution_notes) initiated from /qc-issues and skip the
    # edit_reason 422 in that case.
    # Every report the record is (or is being) filed on -- daily_report_id,
    # a supplement's parent report, linked_daily_report_id -- runs the same
    # locked-report rule (services.edit_permissions.enforce_locked_report_rules).
    from services.edit_permissions import enforce_locked_report_rules
    _locked = await enforce_locked_report_rules(
        ctx, before, updates, action="edit", reason=edit_reason,
        event_type="qc", event_id=qc_id, updates=updates, before=before,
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
    await db.qc_issues.update_one(
        tenant_filter(ctx["tenant_id"], {"id": qc_id}), {"$set": updates},
    )
    after = await db.qc_issues.find_one(
        tenant_filter(ctx["tenant_id"], {"id": qc_id}), {"_id": 0},
    )
    await write_audit(
        tenant_id=ctx["tenant_id"], table_name="qc_issues", op="UPDATE",
        record_id=qc_id, before=before, after=after,
        actor_id=ctx["user"]["id"], request_id=ctx["request_id"],
    )
    if is_locked_edit:
        after = await db.qc_issues.find_one(
            tenant_filter(ctx["tenant_id"], {"id": qc_id}), {"_id": 0},
        )
        await stamp_edit_metadata(
            db=db, collection="qc_issues", record_id=qc_id,
            tenant_id=ctx["tenant_id"], actor_id=ctx["user"]["id"],
            # Bug #49: on status-only-transition exemption this carries
            # the synthesized "status-only transition open -> resolved;
            # resolution_notes: ..." string; otherwise the user's
            # edit_reason as before.
            edit_reason=effective_edit_reason, before=before, after=after,
            request_id=ctx["request_id"],
        )

    # Bug #53 (2026-05-13) -- Bug #50 recompute hook here removed; QC
    # issues no longer aggregate into task blocker count per Sid's
    # clarification.
    return QcIssue(**after)


# --- Photos ---
def _compute_evidentiary(photo_class: str, pin_x, pin_y, drawing_id) -> bool:
    """Bucket C3b Phase 4 — evidentiary if EITHER:
       (a) class is in the evidentiary set (discovery / damage / quality), OR
       (b) the photo carries a drawing pin.

    Followup-fix 8 (2026-05-07): originally written with AND semantics
    (required class AND pin together) which downgraded discovery/damage/
    quality photos to evidentiary=false until they were pinned, contra
    the C3b spec. Switched to OR per the spec.

    Bug #39 documentation (2026-05-13):
    -----------------------------------
    By design, `evidentiary_flag` is AUTO-ONLY -- there is no manual
    admin override. The two affordances a user has to flip a photo
    evidentiary are:
      1. Change its `photo_class` to one of discovery / damage /
         quality via PATCH /photos/{id}. The class change writes its
         own audit (`PHOTO_CLASS_CHANGE`) so the chain shows when the
         classification flipped.
      2. Attach a drawing pin via PATCH /photos/{id}/pin (pin_x +
         pin_y OR pin_drawing_id). The pin write also recomputes the
         flag via this helper.

    A "progress" photo with no drawing pin will correctly stay
    evidentiary=false. The Photo Evidence Pack and TIA Section 8
    filters both rely on this distinction -- adding a manual-override
    checkbox would let an admin bypass the rule and quietly include
    a progress photo in the evidentiary pack without leaving a
    class-change audit trail, which counsel would have to defend.
    If the project team needs a progress photo treated as evidence
    retroactively, the correct workflow is to PATCH its photo_class
    (which writes PHOTO_CLASS_CHANGE) or attach a drawing pin (which
    writes PHOTO_PIN_SET). Both leave audit fingerprints.

    Verified 2026-05-13: zero references to "manual override" /
    "admin override" anywhere in code, comments, migration docs,
    or the V1 product flow -- the auto-only design is intentional."""
    from models import EVIDENTIARY_CLASSES
    if photo_class in EVIDENTIARY_CLASSES:
        return True
    has_pin = (pin_x is not None and pin_y is not None) or bool(drawing_id)
    return has_pin


async def _hash_storage_object(storage_path: str) -> Optional[str]:
    """Pull bytes from storage and SHA-256 them. Returns None on any
    storage hiccup so the photo create still succeeds — sha256 backfill
    can recompute later via 003_photo_evidentiary_backfill.py."""
    if not storage_path:
        return None
    try:
        from services.storage import aget_object
        import hashlib
        data, _ct = await aget_object(storage_path)
        return hashlib.sha256(data).hexdigest()
    except Exception:
        return None


@router.post("/photos", response_model=Photo, dependencies=[Depends(require_daily_report_writer)])
async def create_photo(payload: PhotoCreate, ctx: dict = Depends(require_tenant)):
    db = get_db()
    # The project must belong to the caller's company (404 otherwise).
    await require_project(ctx, payload.project_id)
    await _check_linked_records(ctx, [
        ("daily_report", payload.daily_report_id),
        ("drawing", payload.pin_drawing_id),
    ])
    # The file key comes from the client. It must be one of this
    # company's stored files, checked BEFORE the object is read for its
    # fingerprint, so a photo row can never be pointed at (or used to read)
    # another company's file.
    from services.storage import key_belongs_to_tenant
    if not key_belongs_to_tenant(payload.storage_path, ctx["tenant_id"]):
        raise HTTPException(status_code=404, detail="File not found")
    # Same daily report rules as the other photo routes (12/08/2026): a
    # draft only from its author, an admin or a project manager; a submitted
    # or approved report from its author, an admin or a project manager,
    # with a reason.
    from services.edit_permissions import enforce_locked_report_rules, record_locked_change
    await ensure_can_change_linked_report(ctx, payload)
    locked_change = await enforce_locked_report_rules(
        ctx, payload, action="add", reason=payload.add_reason, event_type="photo",
    )
    from datetime import timezone as _tz
    doc = payload.model_dump(mode="json")
    doc.pop("add_reason", None)
    now = utc_now()
    sha256 = await _hash_storage_object(payload.storage_path)

    # Bucket C3b Phase 4 — sha256 collision check. Real-world chance is
    # negligible but we surface it as a 409 with the existing photo's id
    # so the user can confirm it's an intentional re-upload (or skip).
    if sha256:
        existing = await db.photos.find_one(
            tenant_filter(ctx["tenant_id"], {
                "project_id": payload.project_id,
                "sha256_hash": sha256,
            }),
            {"_id": 0, "id": 1},
        )
        if existing:
            raise HTTPException(
                status_code=409,
                detail={
                    "error": "duplicate_photo",
                    "message": "A photo with the same SHA-256 already exists in this project.",
                    "existing_photo_id": existing["id"],
                },
            )

    doc.update({
        "id": gen_id(), "tenant_id": ctx["tenant_id"],
        "thumbnail_path": None,
        "captured_at": now.isoformat(),
        "captured_by": ctx["user"]["id"],
        "visual_fingerprint_match_id": None,
        "visual_fingerprint_match_confidence": None,
        "visual_fingerprint_overridden": False,
        "created_at": now.isoformat(),
        # Phase 4 evidentiary fields
        "sha256_hash": sha256,
        "device_timestamp": None,  # populated by extract-exif background call
        "server_received_timestamp": now.isoformat(),
        "timestamp_mismatch_flag": False,
        "exif_preserved": True,
        "evidentiary_flag": _compute_evidentiary(
            doc.get("photo_class") or "progress",
            doc.get("pin_x"), doc.get("pin_y"), doc.get("pin_drawing_id"),
        ),
    })
    await db.photos.insert_one(doc.copy())
    await write_audit(
        tenant_id=ctx["tenant_id"], table_name="photos",
        op="PHOTO_CREATE", record_id=doc["id"],
        before=None, after=doc,
        actor_id=ctx["user"]["id"], request_id=ctx["request_id"],
    )
    await record_locked_change(ctx, locked_change, collection="photos",
                               record_id=doc["id"], action="add", after=doc)
    return Photo(**doc)


@router.patch("/photos/{photo_id}", response_model=Photo, dependencies=[Depends(require_daily_report_writer)])
async def update_photo(photo_id: str, payload: PhotoUpdate, ctx: dict = Depends(require_tenant)):
    """Caption + class + tags editable. File replacement intentionally
    NOT supported (tamper-evidence). Class change emits its own audit op
    so reviewers can see when an evidentiary classification flipped."""
    db = get_db()
    before = await db.photos.find_one(
        tenant_filter(ctx["tenant_id"], {"id": photo_id}), {"_id": 0},
    )
    if not before:
        raise HTTPException(404, "Photo not found")
    await ensure_can_change_linked_report(ctx, before)
    raw = payload.model_dump(mode="json", exclude_unset=True)
    edit_reason = raw.pop("edit_reason", None)
    updates = {k: v for k, v in raw.items() if v is not None}
    if not updates and not edit_reason:
        return Photo(**before)
    # Addition 4 -- locked-DR edit policy.
    from services.edit_permissions import (
        enforce_locked_dr_edit_policy, stamp_edit_metadata,
    )
    # Bug #49 (2026-05-13): photos are intentionally NOT in
    # STATUS_TRANSITION_CONFIGS -- caption/class/pin edits aren't
    # status closures. effective_edit_reason == edit_reason always.
    # Every report the record is (or is being) filed on -- daily_report_id,
    # a supplement's parent report, linked_daily_report_id -- runs the same
    # locked-report rule (services.edit_permissions.enforce_locked_report_rules).
    from services.edit_permissions import enforce_locked_report_rules
    _locked = await enforce_locked_report_rules(
        ctx, before, updates, action="edit", reason=edit_reason,
        event_type="photo", event_id=photo_id, updates=updates, before=before,
    )
    is_locked_edit, effective_edit_reason = _locked.locked, _locked.reason
    # Recompute evidentiary_flag if class changed.
    if "photo_class" in updates:
        updates["evidentiary_flag"] = _compute_evidentiary(
            updates["photo_class"],
            before.get("pin_x"), before.get("pin_y"), before.get("pin_drawing_id"),
        )
    await db.photos.update_one(
        tenant_filter(ctx["tenant_id"], {"id": photo_id}), {"$set": updates},
    )
    after = await db.photos.find_one(
        tenant_filter(ctx["tenant_id"], {"id": photo_id}), {"_id": 0},
    )
    op = "PHOTO_CLASS_CHANGE" if "photo_class" in updates and updates["photo_class"] != before.get("photo_class") else "PHOTO_UPDATE"
    await write_audit(
        tenant_id=ctx["tenant_id"], table_name="photos", op=op, record_id=photo_id,
        before=before, after=after,
        actor_id=ctx["user"]["id"], request_id=ctx["request_id"],
    )
    # Addition 4 -- post-submit edit audit + metadata stamp.
    if is_locked_edit:
        after = await db.photos.find_one(
            tenant_filter(ctx["tenant_id"], {"id": photo_id}), {"_id": 0},
        )
        await stamp_edit_metadata(
            db=db, collection="photos", record_id=photo_id,
            tenant_id=ctx["tenant_id"], actor_id=ctx["user"]["id"],
            # Bug #49: effective_edit_reason == edit_reason here.
            edit_reason=effective_edit_reason, before=before, after=after,
            request_id=ctx["request_id"],
        )
    return Photo(**after)


@router.post("/photos/{photo_id}/pin", response_model=Photo, dependencies=[Depends(require_daily_report_writer)])
async def pin_photo(photo_id: str, payload: PhotoPinPayload, ctx: dict = Depends(require_tenant)):
    """Set or clear the drawing pin on a photo. Refreshes evidentiary_flag
    based on current photo_class + new pin state."""
    db = get_db()
    before = await db.photos.find_one(
        tenant_filter(ctx["tenant_id"], {"id": photo_id}), {"_id": 0},
    )
    if not before:
        raise HTTPException(404, "Photo not found")
    raw = payload.model_dump(mode="json", exclude_unset=True)
    edit_reason = raw.pop("edit_reason", None)
    updates = {k: v for k, v in raw.items() if v is not None}
    # Same daily report rules as editing the photo (12/08/2026): a draft
    # only by its author, an admin or a project manager; a submitted or
    # approved report by its author, an admin or a project manager, with a
    # reason.
    from services.edit_permissions import enforce_locked_report_rules, record_locked_change
    await ensure_can_change_linked_report(ctx, before)
    locked_change = await enforce_locked_report_rules(
        ctx, before, action="edit", reason=edit_reason, event_type="photo",
        event_id=photo_id,
    )
    # The drawing the photo is pinned to must be on a project the caller
    # is assigned to (the photo itself is checked from the URL).
    await _check_linked_records(ctx, [("drawing", updates.get("pin_drawing_id"))])
    # Recompute evidentiary_flag using NEW pin values where provided.
    new_x = updates.get("pin_x", before.get("pin_x"))
    new_y = updates.get("pin_y", before.get("pin_y"))
    new_drawing = updates.get("pin_drawing_id", before.get("pin_drawing_id"))
    updates["evidentiary_flag"] = _compute_evidentiary(
        before.get("photo_class") or "progress", new_x, new_y, new_drawing,
    )
    await db.photos.update_one(
        tenant_filter(ctx["tenant_id"], {"id": photo_id}), {"$set": updates},
    )
    after = await db.photos.find_one(
        tenant_filter(ctx["tenant_id"], {"id": photo_id}), {"_id": 0},
    )
    await write_audit(
        tenant_id=ctx["tenant_id"], table_name="photos",
        op="PHOTO_PIN_SET", record_id=photo_id,
        before={k: before.get(k) for k in ("pin_x", "pin_y", "pin_drawing_id", "drawing_pin_id", "evidentiary_flag")},
        after={k: updates.get(k, before.get(k)) for k in ("pin_x", "pin_y", "pin_drawing_id", "drawing_pin_id", "evidentiary_flag")},
        actor_id=ctx["user"]["id"], request_id=ctx["request_id"],
    )
    if locked_change:
        await record_locked_change(ctx, locked_change, collection="photos",
                                   record_id=photo_id, action="edit",
                                   before=before, after=after)
        after = await db.photos.find_one(
            tenant_filter(ctx["tenant_id"], {"id": photo_id}), {"_id": 0},
        )
    return Photo(**after)


@router.get("/projects/{project_id}/photos", response_model=list[Photo])
async def list_photos(project_id: str, location_id: Optional[str] = None,
                      schedule_activity_id: Optional[str] = None,
                      photo_class: Optional[str] = None,
                      evidentiary_only: bool = False,
                      affected_activity_id: Optional[str] = None,
                      tagged_to: Optional[str] = None,
                      ctx: dict = Depends(require_tenant)):
    """Bucket D Phase 3 -- gallery filters added:
       affected_activity_id  filter to rows where the daily-report
                             activity (or any indirect-link via tagged
                             event) matches.
       tagged_to             one of activity|delay|rfi|qc|safety|
                             coordination|delivery|drawing -- filters
                             to photos whose XOR event-ref is set in
                             that bucket."""
    db = get_db()
    f = tenant_filter(ctx["tenant_id"], {"project_id": project_id})
    if location_id:
        f["location_id"] = location_id
    if schedule_activity_id:
        f["schedule_activity_id"] = schedule_activity_id
    if photo_class:
        f["photo_class"] = photo_class
    if evidentiary_only:
        f["evidentiary_flag"] = True
    indirect_event_ids: dict[str, list[str]] = {}
    if affected_activity_id:
        # Direct tag OR indirect via a tagged event whose
        # linked_task_ids contains the master-schedule task id. Pre-
        # collect event ids for each indirect collection so the photo
        # query can $or-match in one shot. (Bucket D Corrective: scope
        # is now master schedule, not per-DR activity rows.)
        for coll, ref_field in [("delays", "delay_id"),
                                  ("rfis", "rfi_id"),
                                  ("qc_issues", "qc_issue_id"),
                                  ("safety_events", "safety_event_id"),
                                  ("coordination_events", "coordination_event_id"),
                                  ("deliveries", "delivery_id")]:
            ids = await db[coll].find(
                tenant_filter(ctx["tenant_id"], {
                    "project_id": project_id,
                    "linked_task_ids": affected_activity_id,
                }),
                {"_id": 0, "id": 1},
            ).to_list(length=None)
            if ids:
                indirect_event_ids[ref_field] = [r["id"] for r in ids]
        # Build $or branches: direct + each indirect FK match.
        or_branches: list[dict] = [{"daily_report_activity_id": affected_activity_id}]
        for ref_field, id_list in indirect_event_ids.items():
            or_branches.append({ref_field: {"$in": id_list}})
        # If only one branch, $or with a single elem is wasteful; use
        # the branch directly.
        if len(or_branches) == 1:
            f.update(or_branches[0])
        else:
            f["$or"] = or_branches
    if tagged_to:
        ref_map = {
            "activity": "daily_report_activity_id", "delay": "delay_id",
            "rfi": "rfi_id", "qc": "qc_issue_id", "safety": "safety_event_id",
            "coordination": "coordination_event_id",
            "delivery": "delivery_id", "drawing": "drawing_pin_id",
        }
        ref_field = ref_map.get(tagged_to)
        if ref_field:
            f[ref_field] = {"$type": "string"}
    docs = await db.photos.find(f, {"_id": 0}).sort("captured_at", -1).to_list(500)
    # Bucket D Task 2 -- enrich supplement rows with parent DR date.
    parent_dr_ids = list({d["parent_daily_report_id"] for d in docs
                          if d.get("is_supplement") and d.get("parent_daily_report_id")})
    if parent_dr_ids:
        parent_drs = await db.daily_reports.find(
            tenant_filter(ctx["tenant_id"], {"id": {"$in": parent_dr_ids}}),
            {"_id": 0, "id": 1, "report_date": 1},
        ).to_list(length=None)
        date_map = {d["id"]: d["report_date"] for d in parent_drs}
        for d in docs:
            pid = d.get("parent_daily_report_id")
            if pid and pid in date_map:
                d["parent_daily_report_date"] = date_map[pid]
    return [Photo(**d) for d in docs]
