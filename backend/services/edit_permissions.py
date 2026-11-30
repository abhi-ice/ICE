"""Addition 4 (edit) + Addition 5 (add) -- tiered permission check for
EDITING existing events on a LOCKED daily report AND for ADDING new
events to a LOCKED daily report.

Bug #49 (2026-05-13): status-only transitions (open -> resolved,
draft -> answered -> closed, etc.) are exempted from the
edit_reason requirement when invoked from a standalone event page.
The status-specific note field (resolved_note / resolution_notes /
response_text / outcome_notes / received_by) replaces the generic
edit_reason for audit purposes. See STATUS_TRANSITION_CONFIGS +
is_status_only_transition() below; the exemption fires only when
the fields that actually CHANGED (vs the pre-image) are a subset of
the type's allowed status-only set AND include the trigger field.
Field edits to other attributes still gate on edit_reason.

Test 2D follow-up (2026-05-12): added observability log lines so the
operator can trace what role / DR-status / decision the policy made
on every locked-DR add. Grep server logs for "locked_dr_add_policy"
to see every decision in real time.

Three outcomes for both flows:

  "allowed"        -- the user can patch/insert right now. Caller
                       proceeds with the write.
  "needs_request"  -- the user is the original submitter but the
                       24-hour self-edit window has closed and there's
                       no approved + non-expired edit_request. Caller
                       returns 403 with a "request edit access" hint.
  "forbidden"      -- the user is not privileged AND not the original
                       submitter. Caller returns 403.

Spec rules (see CLAUDE.md / Addition 4.1 + Addition 5):

- Admin / PM: always allowed (any DR, any event, no approval flow,
  no reason required).
- Within 24h of original DR submit, on YOUR OWN DR: allowed (reason
  required, min EDIT_REASON_MIN_LEN chars).
- After 24h, on YOUR OWN DR: needs an approved + non-expired
  edit_request for that user + DR (1-hour edit window from approve).
- Editing/adding on ANYONE ELSE'S DR (not original submitter):
  forbidden unless Admin/PM.

The edit_request workflow approves BOTH editing existing events AND
adding new events on the same DR -- the 1-hour window opens both
paths uniformly so the super doesn't have to file two requests when
they realize they need to both fix a row and add a missed delay.

The check is async because it reads daily_reports.submitted_at +
edit_requests for the approval-window check.
"""
import logging
from datetime import datetime, timedelta, timezone
from typing import Literal, Optional

from fastapi import HTTPException

from database import get_db, tenant_filter

log = logging.getLogger("edit_permissions")

EditDecision = Literal["allowed", "needs_request", "forbidden"]

# Privileged roles that bypass the request workflow entirely.
PRIVILEGED_ROLES = {"admin", "pm"}

# Self-edit window after the DR's submitted_at timestamp.
SELF_EDIT_WINDOW_HOURS = 24
# Edit-window granted by an approved request.
APPROVED_EDIT_WINDOW_HOURS = 1


# Bug #49 (2026-05-13) -- status-only transition configuration. Per
# event_type:
#   trigger:    the status-like field whose change defines a "transition"
#   allowed:    superset of fields a status-only PATCH may touch. Patches
#               whose set of CHANGED fields (post-diff against the
#               pre-image) is a subset of `allowed` AND includes
#               `trigger` are exempted from the edit_reason gate.
#   note_field: the field whose value supplies the audit-trail reason
#               when the exemption fires. May be None for delivery
#               (no narrative note; received_by carries the actor).
#
# Intentionally NOT included:
#   - "safety": SafetyEventUpdate has no status field, so the PATCH
#     path can't transition status; the locked-DR resolve flow for
#     safety doesn't exist today (would need a separate close endpoint).
#   - "photo" / "activity": photos and DR activity-grid rows have no
#     resolve/close semantics; their PATCH endpoints also call this
#     policy, but the exemption never fires for them.
#   - "submittal": submittals follow a separate SLA + status-machine
#     pipeline (services/submittal_sla.py) and don't enforce the
#     locked-DR edit_reason gate at all.
STATUS_TRANSITION_CONFIGS: dict[str, dict] = {
    "delay": {
        "trigger": "status",
        "allowed": {"status", "resolved_note", "resolved_date",
                    "resolved_by_user_id"},
        "note_field": "resolved_note",
    },
    "qc": {
        "trigger": "status",
        "allowed": {"status", "resolution_notes", "resolved_at"},
        "note_field": "resolution_notes",
    },
    "rfi": {
        "trigger": "status",
        "allowed": {"status", "response_text", "date_responded"},
        "note_field": "response_text",
    },
    "coordination": {
        "trigger": "outcome",
        "allowed": {"outcome", "outcome_notes"},
        "note_field": "outcome_notes",
    },
    "delivery": {
        "trigger": "status",
        "allowed": {"status", "received_by"},
        "note_field": "received_by",
    },
    # Bug #55 (2026-05-14) -- safety added after SafetyEventUpdate
    # gained status / closed_note / closed_date fields. Close-only
    # patches (status -> 'closed' with a closure narrative) skip the
    # edit_reason 422 via the same exemption as the other event types.
    # Field edits to severity / event_type / description still gate
    # on edit_reason. Note field is closed_note for the synthesized
    # audit-trail reason.
    "safety": {
        "trigger": "status",
        "allowed": {"status", "closed_note", "closed_date"},
        "note_field": "closed_note",
    },
}


# Closing statuses per record type: the only status changes that a later
# report may make on an item logged on an older, locked report.
CLOSE_OUT_STATUSES: dict[str, set] = {
    "delay": {"resolved"},
    "qc": {"resolved", "closed"},
    "rfi": {"answered", "closed"},
    "delivery": {"received"},
    "safety": {"closed"},
}


def is_close_out(event_type: str, updates: dict, before: dict) -> bool:
    """True when the patch only closes the item out: the status moves to a
    closing value it did not already have, and every field sent is one of
    the type's status-only fields (nothing else rides along)."""
    cfg = STATUS_TRANSITION_CONFIGS.get(event_type) or {}
    closing = CLOSE_OUT_STATUSES.get(event_type)
    if not cfg or not closing or not updates:
        return False
    trigger = cfg["trigger"]
    new = updates.get(trigger)
    if new not in closing or before.get(trigger) == new:
        return False
    return set(updates) <= set(cfg["allowed"])


def _projection_equal(before_v, updates_v) -> bool:
    """Bug #49 hotfix 2 (2026-05-13). True iff updates_v is consistent
    with before_v under "frontend echoes a thin projection of stored
    data" semantics.

    Root cause this addresses:
    backend/routers/field_events_router.py:_resolve_task_impacts stamps
    each per_task_impacts item with 7 keys on storage (Part I added the
    last 2 in 2026-05-15):
        task_id, projected_impact_days,
        float_at_logging_days, consumes_float_only, pushes_critical_path,
        prior_open_impacts_at_logging_days,                 # Part I (server-only)
        remaining_float_at_logging_days                     # Part I (server-only)

    DelayForm.jsx echoes back only 2 keys:
        task_id, projected_impact_days

    Python dict equality requires identical key sets:
        {a:1, b:2, c:3, d:4, e:5, f:6, g:7}  !=  {a:1, b:2}
    so list element-wise == falsely flags per_task_impacts as changed on
    every patch, even when the user touched nothing on the impacts grid.
    That pulled per_task_impacts into changed_fields, which is NOT in
    delay's status-only allowed set, disqualifying the exemption and
    causing the 422 reported in preview.

    Part I (2026-05-15): two new backend-only fields ride along on each
    per_task_impacts item -- prior_open_impacts_at_logging_days and
    remaining_float_at_logging_days. The frontend does not know about
    these (Pydantic StrictModel extra="forbid" on PerTaskImpact would
    422 if it tried). The subset-check rule below tolerates them
    automatically -- backend-only keys ABSENT from the frontend's
    projection are treated as not changed.

    Rule:
      - Scalar / dict identity:  use Python ==.
      - List-of-dict, same length: each updates item must be a
        key-subset of the corresponding before item with matching
        values for the shared keys. Backend-only keys not echoed by
        the frontend are tolerated.
      - Anything else: fall back to ==.

    Asymmetry note: we project BEFORE -> UPDATES keys, never the other
    way. If the frontend sent extra keys not in before, Pydantic
    StrictModel (extra='forbid') would 422 before reaching the policy
    -- so the reverse case is unreachable.

    Detected as a real change (returns False), preserving the gate:
      - User changes projected_impact_days from 5 to 10:
          b_item.get('projected_impact_days') == 5.0 != u_item[..] == 10
      - User adds or removes a task: len(before) != len(updates).
      - User mutates a non-list-of-dict field (severity, etc.):
        falls through to ==, which catches real value changes.
    """
    if before_v == updates_v:
        return True
    if (isinstance(before_v, list) and isinstance(updates_v, list)
            and len(before_v) == len(updates_v)):
        for b_item, u_item in zip(before_v, updates_v):
            if isinstance(b_item, dict) and isinstance(u_item, dict):
                # u keys must be a subset of b keys-and-values.
                for k, v in u_item.items():
                    if b_item.get(k) != v:
                        return False
            elif b_item != u_item:
                return False
        return True
    return False


def _diff_fields_meaningful(
    event_type: str, updates: dict, before: dict,
) -> set:
    """Bug #49 hotfix (2026-05-13). Compute the set of fields a PATCH
    meaningfully changes from the pre-image, tolerant of the
    "frontend-default-vs-DB-None" phantom-change pattern.

    The original Bug #49 diff was a straight value-equality check
    (`before.get(k) != v`). That works for clean rows but breaks on
    legacy data:

        DelayForm.jsx:88
          owner_attribution: initial?.owner_attribution || "none",
          cause_class:       initial?.cause_class       || "other",

    The form applies a JS-side default ("none" / "other") when the
    loaded record's field is null. Legacy delays created before those
    fields existed (or never set) come back from Mongo as null. The
    user opens the form, sees the JS default, doesn't touch the field,
    and saves -- payload echoes back "none"/"other". Backend `before`
    has null, `updates` has "none"; equality fails, the field lands in
    changed_fields, and because owner_attribution / cause_class aren't
    in the delay's allowed status-only set, the exemption never fires.
    Result: every legacy-delay resolve from /delays returns 422.

    Rule applied here:
      - before.get(k) == v  -> not changed (regardless of value).
      - before.get(k) is None AND k NOT in the event type's allowed
        status-only set AND updates[k] is a non-None value
        -> TREAT AS NOT CHANGED. This tolerates the JS-default echo.
      - otherwise -> counted as changed.

    Why this is safe:
      - Trigger + note fields (status, resolved_note, etc.) are IN the
        allowed set, so the None -> meaningful-value transition is
        still detected (status changing from None to "resolved",
        resolved_note from None to "fixed at 0700").
      - Real mixed edits where a non-allowed field changes from a real
        value (not None) to another real value -- e.g. severity major
        -> critical -- still count (before is not None).
      - The only behavior lost is: "user genuinely sets a non-allowed
        field for the first time (from None to a real value) as part
        of a patch that is otherwise status-only." In that case we now
        treat the patch as status-only and let it through without
        edit_reason. Trade-off accepted: in practice the user supplies
        edit_reason for such intentional patches via the standalone
        form's edit-reason input (when present), and the cost of the
        false-422 was blocking every legacy-delay close.
    """
    cfg = STATUS_TRANSITION_CONFIGS.get(event_type) or {}
    allowed = cfg.get("allowed") or set()
    changed: set = set()
    for k, v in updates.items():
        before_v = before.get(k)
        # Bug #49 hotfix 2 (2026-05-13): swapped raw `==` for
        # _projection_equal so list-of-dict fields where the frontend
        # echoes a thin projection of DB-enriched data (per_task_impacts
        # is the canonical case) compare correctly.
        if _projection_equal(before_v, v):
            continue
        if before_v is None and k not in allowed and v is not None:
            # JS-default-vs-DB-None phantom change. Skip.
            continue
        changed.add(k)
    return changed


def is_status_only_transition(
    event_type: str, changed_fields: set,
) -> bool:
    """Bug #49 (2026-05-13). True iff every field that actually CHANGED
    in this PATCH is in the event-type's allowed status-transition set
    AND the trigger field (status/outcome) is among those changed.

    Used by enforce_locked_dr_edit_policy to skip the edit_reason gate
    on resolve/close flows initiated from standalone event pages, which
    today have no edit_reason capture (Bug #49 repro). Adding/changing
    a non-status field alongside the transition (e.g. severity, vendor)
    falls through to the existing gate — those still require edit_reason.

    `changed_fields` must be precomputed by the caller as
    `{k for k, v in updates.items() if before.get(k) != v}` so that
    forms which echo back unchanged fields (DelayForm sends the entire
    record on each save) don't accidentally fail the subset check.
    """
    cfg = STATUS_TRANSITION_CONFIGS.get(event_type)
    if not cfg or not changed_fields:
        return False
    if cfg["trigger"] not in changed_fields:
        return False
    return changed_fields.issubset(cfg["allowed"])


def derive_status_transition_reason(
    event_type: str, updates: dict, before: dict,
) -> str:
    """Bug #49 (2026-05-13). Synthesize an effective_edit_reason for
    stamp_edit_metadata when the status-only-transition exemption fires.

    Format: "status-only transition <before>-><after>; <note_field>: <note>".
    Falls back to "<no note supplied>" when the note field is empty;
    legal can still reconstruct intent from the before/after snapshot
    on the UPDATE audit row.
    """
    cfg = STATUS_TRANSITION_CONFIGS.get(event_type) or {}
    trigger = cfg.get("trigger", "status")
    note_field = cfg.get("note_field")
    before_val = before.get(trigger)
    after_val = updates.get(trigger, before_val)
    if note_field:
        note_val = (updates.get(note_field) or before.get(note_field) or "")
        note_text = note_val.strip() if isinstance(note_val, str) else str(note_val)
        if not note_text:
            note_text = "<no note supplied>"
        return (
            f"status-only transition {before_val} -> {after_val}; "
            f"{note_field}: {note_text}"
        )
    return f"status-only transition {before_val} -> {after_val}"


def _parse_iso(s: Optional[str]) -> Optional[datetime]:
    if not s:
        return None
    if isinstance(s, datetime):
        return s if s.tzinfo else s.replace(tzinfo=timezone.utc)
    try:
        # Mongo serializes datetimes to ISO strings; tolerate both with
        # and without trailing 'Z'.
        return datetime.fromisoformat(str(s).replace("Z", "+00:00"))
    except Exception:
        return None


async def check_edit_permission(
    *, tenant_id: str, user: dict, daily_report: dict,
    event_type: str, event_id: str,
) -> EditDecision:
    """Return one of "allowed" / "needs_request" / "forbidden".

    Caller is expected to short-circuit on 'forbidden' with HTTP 403,
    on 'needs_request' with HTTP 403 + a hint pointing at POST
    /edit-requests, and on 'allowed' to proceed with the patch.
    """
    role = (user.get("role") or "").lower()
    user_id = user.get("id")

    # Admin / PM -- always allowed.
    if role in PRIVILEGED_ROLES:
        return "allowed"

    # If the DR isn't locked yet, the regular PATCH path applies (no
    # edit_reason or audit boilerplate required). Caller is responsible
    # for not invoking this helper on draft DRs; we return "allowed"
    # here defensively but the helper is intended for locked-DR flows.
    if daily_report.get("status") not in ("submitted", "approved"):
        return "allowed"

    submitted_by = daily_report.get("submitted_by")
    submitted_at = _parse_iso(daily_report.get("submitted_at"))
    is_owner = bool(user_id) and submitted_by == user_id

    if not is_owner:
        # Editing someone else's DR is admin/PM-only per spec; no
        # request workflow for non-owners.
        return "forbidden"

    now = datetime.now(timezone.utc)
    if submitted_at is not None:
        if now - submitted_at <= timedelta(hours=SELF_EDIT_WINDOW_HOURS):
            return "allowed"

    # Past 24h: look for an approved + non-expired request for this
    # user + DR. event_type/event_id matching is permissive -- an
    # approved request on a DR opens the window for any event on that
    # DR (so the super doesn't have to file a request per event).
    db = get_db()
    request = await db.edit_requests.find_one(
        tenant_filter(tenant_id, {
            "daily_report_id": daily_report.get("id"),
            "requested_by": user_id,
            "status": "approved",
        }),
        sort=[("reviewed_at", -1)],
    )
    if request:
        expires_at = _parse_iso(request.get("edit_window_expires_at"))
        if expires_at and now <= expires_at:
            return "allowed"

    return "needs_request"


async def stamp_edit_metadata(
    *, db, collection: str, record_id: str, tenant_id: str,
    actor_id: str, edit_reason: str, before: dict, after: dict,
    request_id: Optional[str] = None,
    audit_op: str = "EVENT_EDITED_POST_SUBMIT",
) -> None:
    """Update last_edited_*/edit_count/post_submit_edited on the record
    AND write the {audit_op} audit op with full before/after snapshots
    so legal can render a per-edit diff in TIA Section 12.

    Default op is EVENT_EDITED_POST_SUBMIT. The activity-grid PATCH
    endpoint passes audit_op="ACTIVITY_GRID_EDITED_POST_SUBMIT" so
    counsel can filter grid edits separately from event edits when
    reading the chain.

    Called from each event PATCH endpoint AFTER the underlying field
    write so 'after' reflects the post-merge state.
    """
    from audit import write_audit
    from datetime import datetime, timezone

    now = datetime.now(timezone.utc).isoformat()
    new_count = int((before.get("edit_count") or 0)) + 1
    await db[collection].update_one(
        tenant_filter(tenant_id, {"id": record_id}),
        {"$set": {
            "last_edited_at": now,
            "last_edited_by": actor_id,
            "last_edit_reason": edit_reason,
            "edit_count": new_count,
            "post_submit_edited": True,
        }},
    )
    await write_audit(
        tenant_id=tenant_id, table_name=collection,
        op=audit_op,
        record_id=record_id, before=before, after=after,
        actor_id=actor_id, request_id=request_id,
        # The audit_log row also captures the reason in the after
        # payload's metadata block; the diff is reconstructable from
        # before/after but legal prefers the reason inline.
    )


async def stamp_add_metadata(
    *, db, collection: str, record_id: str, tenant_id: str,
    actor_id: str, add_reason: str, after: dict,
    request_id: Optional[str] = None,
) -> None:
    """Addition 5 (2026-05-12) -- counterpart to stamp_edit_metadata
    for the "add new event to a locked DR" flow. Sets post_submit_added=
    true + add_reason + added_at_post_submit + added_by_post_submit on
    the inserted record, then writes EVENT_ADDED_POST_SUBMIT audit op
    with the full after snapshot (no before -- this is a new row).

    Called from each event POST endpoint AFTER insert_one when the
    permission check (enforce_locked_dr_add_policy) returned True.
    """
    from audit import write_audit
    from datetime import datetime, timezone

    now = datetime.now(timezone.utc).isoformat()
    await db[collection].update_one(
        tenant_filter(tenant_id, {"id": record_id}),
        {"$set": {
            "post_submit_added": True,
            "add_reason": add_reason,
            "added_at_post_submit": now,
            "added_by_post_submit": actor_id,
        }},
    )
    # Refresh after-snapshot so the audit captures the stamped flags.
    enriched = {**after,
                "post_submit_added": True,
                "add_reason": add_reason,
                "added_at_post_submit": now,
                "added_by_post_submit": actor_id}
    await write_audit(
        tenant_id=tenant_id, table_name=collection,
        op="EVENT_ADDED_POST_SUBMIT",
        record_id=record_id, before=None, after=enriched,
        actor_id=actor_id, request_id=request_id,
    )
    # Work recorded on a report filed as a no-work day: it is not a no-work
    # day any more, so the heading must not print on its exports.
    from auth import report_link_ids
    from services.no_work_day import clear_no_work_day_if_work_added
    for dr_id in report_link_ids(after):
        await clear_no_work_day_if_work_added(
            db, tenant_id=tenant_id, daily_report_id=dr_id,
            actor_id=actor_id, request_id=request_id,
        )


async def get_locked_dr_for_event(
    *, tenant_id: str, daily_report_id: Optional[str],
) -> Optional[dict]:
    """Resolve the DR the event lives on. Used by event PATCH handlers
    to decide whether the locked-edit code path applies.

    Returns None if no daily_report_id (orphan event -- shouldn't exist
    after migration 005 but defensive)."""
    if not daily_report_id:
        return None
    db = get_db()
    return await db.daily_reports.find_one(
        tenant_filter(tenant_id, {"id": daily_report_id}),
        {"_id": 0, "id": 1, "status": 1, "submitted_by": 1,
         "submitted_at": 1, "report_date": 1, "project_id": 1},
    )


async def enforce_locked_dr_edit_policy(
    *, ctx: dict, daily_report_id: Optional[str], edit_reason: Optional[str],
    event_type: str, event_id: str,
    updates: Optional[dict] = None,
    before: Optional[dict] = None,
) -> tuple[Optional[dict], bool, Optional[str]]:
    """Combined helper used by every event PATCH endpoint.

    Returns (parent_dr_doc, is_locked_edit, effective_edit_reason).
    is_locked_edit=True means the caller should call stamp_edit_metadata
    after writing; effective_edit_reason is the value the caller should
    pass for `edit_reason=` on that call (equals the input edit_reason
    in the normal case, or a synthesized note-derived reason on the
    Bug #49 status-only-transition exemption path).

    Bug #49 (2026-05-13): when `updates` and `before` are supplied AND
    the PATCH matches the event_type's status-only-transition pattern
    AND edit_reason is missing/too-short, skip the 422 and synthesize
    a reason from the note field. The UPDATE audit op caller already
    writes a full before/after snapshot so the chain captures the
    status change either way; on locked DRs the
    EVENT_EDITED_POST_SUBMIT op also fires, now carrying the synthetic
    note-derived reason so legal can see the intent inline. Hash chain
    unbroken — we add no audit writes and skip none.

    Legacy callers that don't pass `updates`/`before` fall through to
    the original behavior; the third tuple element equals the input
    edit_reason (which may be None on draft DRs, where it's unused).

    Raises HTTPException(422) if the parent DR is locked AND the
    payload didn't include an edit_reason (or it's too short) AND the
    PATCH is not exempt as a status-only transition.
    Raises HTTPException(403) if the user lacks edit permission
    (forbidden) or needs to file an edit_request first.
    """
    from fastapi import HTTPException
    from models import EDIT_REASON_MIN_LEN

    dr = await get_locked_dr_for_event(
        tenant_id=ctx["tenant_id"], daily_report_id=daily_report_id,
    )
    if not dr or dr.get("status") not in ("submitted", "approved"):
        # Draft DR (or orphan event) -- regular patch path, no
        # locked-edit ceremony.
        return dr, False, edit_reason

    # Bug #49 -- status-only transition exemption. Detect first; then
    # decide whether to require / accept / synthesize the reason.
    #
    # Bug #49 hotfix (2026-05-13): use _diff_fields_meaningful instead
    # of inline value-equality so JS-default-vs-DB-None phantom changes
    # on non-allowed fields don't falsely disqualify the patch.
    # Log at INFO so operators can grep "bug49_diff" to debug future
    # regressions (per Sid's diagnostic request).
    status_only = False
    if updates is not None and before is not None:
        changed_fields = _diff_fields_meaningful(event_type, updates, before)
        status_only = is_status_only_transition(event_type, changed_fields)
        log.info(
            "bug49_diff: dr_id=%s event_type=%s event_id=%s "
            "changed=%s allowed=%s status_only=%s",
            daily_report_id, event_type, event_id,
            sorted(changed_fields),
            sorted((STATUS_TRANSITION_CONFIGS.get(event_type) or {}).get("allowed") or []),
            status_only,
        )
        # Bug #49 hotfix 2 (2026-05-13): when status_only is False AND
        # there are changed_fields, emit a structural diagnostic for
        # each "offending" field so the next class-of regression is
        # one-glance debuggable. Captures types + (for list-of-dict)
        # the key sets on each side -- which is exactly the signal
        # that revealed the per_task_impacts mismatch.
        if not status_only and changed_fields:
            diag = {}
            for k in changed_fields:
                bv = before.get(k)
                uv = updates.get(k)
                entry: dict = {
                    "before_type": type(bv).__name__,
                    "updates_type": type(uv).__name__,
                }
                if isinstance(bv, list) and bv and isinstance(bv[0], dict):
                    entry["before_item_keys"] = sorted(bv[0].keys())
                if isinstance(uv, list) and uv and isinstance(uv[0], dict):
                    entry["updates_item_keys"] = sorted(uv[0].keys())
                if isinstance(bv, list) and isinstance(uv, list):
                    entry["before_len"] = len(bv)
                    entry["updates_len"] = len(uv)
                diag[k] = entry
            log.info(
                "bug49_diff_detail: dr_id=%s event_type=%s event_id=%s offenders=%s",
                daily_report_id, event_type, event_id, diag,
            )

    # Reason resolution:
    #   - If the user supplied a sufficient edit_reason, always use it
    #     (more specific than any synthesis).
    #   - Else if the patch is status-only (Bug #49), skip the 422 and
    #     synthesize the reason from the note field.
    #   - Else 422.
    cleaned_reason = (edit_reason or "").strip()
    if len(cleaned_reason) >= EDIT_REASON_MIN_LEN:
        effective_reason: Optional[str] = edit_reason
    elif status_only:
        effective_reason = derive_status_transition_reason(
            event_type, updates or {}, before or {},
        )
        log.info(
            "bug49_status_only_exemption: dr_id=%s event_type=%s "
            "event_id=%s -> reason synthesized from note",
            daily_report_id, event_type, event_id,
        )
    else:
        raise HTTPException(
            422,
            f"edit_reason required (min {EDIT_REASON_MIN_LEN} chars) "
            f"when editing events on a locked daily report.",
        )

    # Closing out an open item (resolving a delay, answering an RFI,
    # receiving a delivery, closing a QC item or safety event) is a NEW fact
    # that happens on a later day, not a rewrite of the earlier report the
    # item was logged on. It must not depend on that old report's 24-hour
    # edit window or on who wrote it: a superintendent resolves a
    # carried-over delay from today's report. Any role that may write daily
    # reports may do it; the change is still stamped in the record's edit
    # history by the caller. Only the closing direction qualifies (see
    # is_close_out): reopening, other statuses ("deleted", "voided") and any
    # extra field keep the old rules.
    if status_only and is_close_out(event_type, updates or {}, before or {}):
        from auth import ensure_daily_report_writer
        ensure_daily_report_writer(ctx)
        log.info(
            "status_only_closeout_allowed: dr_id=%s event_type=%s "
            "event_id=%s actor=%s",
            daily_report_id, event_type, event_id,
            (ctx.get("user") or {}).get("id"),
        )
        return dr, True, effective_reason

    decision = await check_edit_permission(
        tenant_id=ctx["tenant_id"], user=ctx["user"],
        daily_report=dr, event_type=event_type, event_id=event_id,
    )
    if decision == "forbidden":
        raise HTTPException(
            403,
            "Editing events on another user's locked daily report "
            "requires Admin or PM role.",
        )
    if decision == "needs_request":
        raise HTTPException(
            status_code=403,
            detail={
                "error": "edit_request_required",
                "message": (
                    "Self-edit window (24h after submit) has closed. "
                    "File an edit request via POST /edit-requests so an "
                    "Admin or PM can approve a new 1-hour edit window."
                ),
                "daily_report_id": daily_report_id,
                "event_type": event_type,
                "event_id": event_id,
            },
        )
    return dr, True, effective_reason


async def enforce_locked_dr_add_policy(
    *, ctx: dict, daily_report_id: Optional[str], add_reason: Optional[str],
    event_type: str,
) -> tuple[Optional[dict], bool]:
    """Addition 5 (2026-05-12) -- counterpart to enforce_locked_dr_edit_policy
    for the "add new event to a locked DR" flow.

    Returns (parent_dr_doc, is_locked_add) where is_locked_add=True
    means the caller should call stamp_add_metadata after insert.

    Raises HTTPException(422) if the parent DR is locked AND the
    payload didn't include an add_reason (or it's too short) AND the
    caller isn't admin/PM.
    Raises HTTPException(403) if the user lacks add permission
    (forbidden) or needs to file an edit_request first.

    The role + 24h + edit_request rules are identical to the edit
    flow -- an approved edit_request for the DR opens BOTH paths
    (edits AND adds) for the same 1-hour window.

    Test 2D follow-up (2026-05-12): emits structured log lines for
    every decision branch so the operator can trace bypass / 422 /
    403 outcomes without instrumenting the call sites.
    """
    from fastapi import HTTPException
    from models import EDIT_REASON_MIN_LEN

    role = (ctx["user"].get("role") or "").lower()
    actor_id = (ctx.get("user") or {}).get("id")
    reason_len = len((add_reason or "").strip())

    dr = await get_locked_dr_for_event(
        tenant_id=ctx["tenant_id"], daily_report_id=daily_report_id,
    )
    if not dr or dr.get("status") not in ("submitted", "approved"):
        # Draft DR (or orphan event) -- regular create path, no
        # locked-add ceremony.
        log.debug(
            "locked_dr_add_policy: draft_or_missing dr_id=%s event_type=%s "
            "actor=%s role=%s -> NOT_LOCKED (regular create)",
            daily_report_id, event_type, actor_id, role,
        )
        return dr, False

    # Admin / PM bypass the reason requirement (already privileged at
    # tenant level + the role is captured in the audit actor_id, so
    # legal can still trace).
    if role in PRIVILEGED_ROLES:
        log.info(
            "locked_dr_add_policy: privileged_bypass dr_id=%s event_type=%s "
            "actor=%s role=%s reason_len=%d -> ALLOWED (admin/PM bypass; "
            "reason captured if frontend supplied it)",
            daily_report_id, event_type, actor_id, role, reason_len,
        )
        return dr, True

    # Non-privileged: require reason + permission tier.
    cleaned_reason = (add_reason or "").strip()
    if len(cleaned_reason) < EDIT_REASON_MIN_LEN:
        log.warning(
            "locked_dr_add_policy: reason_too_short dr_id=%s event_type=%s "
            "actor=%s role=%s reason_len=%d min=%d -> 422",
            daily_report_id, event_type, actor_id, role,
            reason_len, EDIT_REASON_MIN_LEN,
        )
        raise HTTPException(
            422,
            f"add_reason required (min {EDIT_REASON_MIN_LEN} chars) "
            f"when adding events to a locked daily report. "
            f"Got {reason_len} chars.",
        )

    # event_id="<new>" -- the row doesn't exist yet; check_edit_permission
    # only looks at it for the audit metadata, not the lookup.
    decision = await check_edit_permission(
        tenant_id=ctx["tenant_id"], user=ctx["user"],
        daily_report=dr, event_type=event_type, event_id="<new>",
    )
    if decision == "forbidden":
        log.warning(
            "locked_dr_add_policy: forbidden dr_id=%s event_type=%s "
            "actor=%s role=%s -> 403 (not submitter, not admin/PM)",
            daily_report_id, event_type, actor_id, role,
        )
        raise HTTPException(
            403,
            "Adding events to another user's locked daily report "
            "requires Admin or PM role.",
        )
    if decision == "needs_request":
        log.warning(
            "locked_dr_add_policy: needs_request dr_id=%s event_type=%s "
            "actor=%s role=%s -> 403 (24h self-edit window closed)",
            daily_report_id, event_type, actor_id, role,
        )
        raise HTTPException(
            status_code=403,
            detail={
                "error": "edit_request_required",
                "message": (
                    "Self-edit window (24h after submit) has closed. "
                    "File an edit request via POST /edit-requests so an "
                    "Admin or PM can approve a new 1-hour edit/add window."
                ),
                "daily_report_id": daily_report_id,
                "event_type": event_type,
                "operation": "add",
            },
        )
    log.info(
        "locked_dr_add_policy: allowed dr_id=%s event_type=%s actor=%s "
        "role=%s reason_len=%d -> POST-SUBMIT-ADD",
        daily_report_id, event_type, actor_id, role, reason_len,
    )
    return dr, True


# ---------------------------------------------------------------------------
# Report ownership (2026-11-16)
# ---------------------------------------------------------------------------
# A draft belongs to the person who started it. Until it is submitted, only
# that person, an admin or a project manager may change it or delete it.
# Another superintendent or foreman on the same project can read the draft
# but not edit it: two people typing into one report at once overwrite each
# other's crew counts and progress, and the report is signed by its author.
# Once a report is submitted or approved, the rules above
# (enforce_locked_dr_edit_policy / enforce_locked_dr_add_policy) apply
# instead, and deleting it is for an admin or project manager only.
#
# These 403s carry code "not_report_author" next to the usual text detail
# (NotReportAuthorError below). Signing in again does not change who wrote a
# report, so a phone's offline queue must not keep retrying such a save like
# a sign-in 403: it takes the save out of the retry queue and shows it to the
# user instead (see frontend/src/lib/drOfflineSync.js).
#
# Delays, safety events, quality issues, RFIs, deliveries, coordination
# events and photos filed on a draft follow the same rule as the draft itself
# (ensure_can_change_linked_report): another superintendent cannot change a
# crew count on someone else's draft, so they cannot delete the delay filed
# on it either.
DRAFT_CHANGE_FORBIDDEN = (
    "Only the person who started this report, an admin or a project manager "
    "can change it."
)
DRAFT_DELETE_FORBIDDEN = (
    "Only the person who started this report, an admin or a project manager "
    "can delete it."
)
LOCKED_DELETE_FORBIDDEN = "Only an admin or project manager can delete a submitted report."

_LOCKED_STATUSES = ("submitted", "approved")

NOT_REPORT_AUTHOR_CODE = "not_report_author"


class NotReportAuthorError(HTTPException):
    """403 for someone who may not change or delete this report because they
    did not start it (see the note above). The body is the usual
    {"detail": text} plus "code": "not_report_author"."""

    code = NOT_REPORT_AUTHOR_CODE

    def __init__(self, message: str):
        super().__init__(403, message)


REPORT_NOT_DRAFT_CODE = "report_not_draft"


class ReportNotDraftError(HTTPException):
    """409 for a change that only a draft accepts (for example a voice memo
    turned into report entries) when the report was already submitted. The
    body carries "code": "report_not_draft" so a phone keeps the queued
    recording and shows it to the user instead of dropping it."""

    code = REPORT_NOT_DRAFT_CODE

    def __init__(self, message: str):
        super().__init__(409, message)


async def not_report_author_handler(request, exc):
    """Exception handler (registered in server.py) for NotReportAuthorError
    and ReportNotDraftError: the usual {"detail": text} plus "code"."""
    from fastapi.responses import JSONResponse
    return JSONResponse(
        status_code=exc.status_code,
        content={"detail": exc.detail, "code": exc.code},
    )
    from fastapi import HTTPException

    class _NotReportAuthorError(HTTPException):
        """403 for someone who may not change or delete this report because
        they did not start it (see the module note above)."""

        code = NOT_REPORT_AUTHOR_CODE

        def __init__(self, message: str):
            super().__init__(403, message)

    _NotReportAuthorError.__name__ = "NotReportAuthorError"
    _NotReportAuthorError.__qualname__ = "NotReportAuthorError"
    NotReportAuthorError = _NotReportAuthorError
    return NotReportAuthorError


def is_privileged(ctx: dict) -> bool:
    """True for an admin or project manager (the same two roles that may
    edit anyone's submitted report). Which projects they reach is decided
    by the per-project access check that runs on every route."""
    role = (((ctx or {}).get("user") or {}).get("role") or "").strip().lower()
    return role in PRIVILEGED_ROLES


def report_author_ids(daily_report: Optional[dict]) -> set:
    """Who started the report: prepared_by, or created_by on older rows."""
    dr = daily_report or {}
    return {v for v in (dr.get("prepared_by"), dr.get("created_by")) if v}


def can_change_draft(ctx: dict, daily_report: Optional[dict]) -> bool:
    """May the caller change this report while it is still a draft?
    Always True for a submitted/approved report (the locked-report rules
    decide those) and for an older report with no author recorded."""
    dr = daily_report or {}
    if dr.get("status") in _LOCKED_STATUSES:
        return True
    if is_privileged(ctx):
        return True
    authors = report_author_ids(dr)
    if not authors:
        return True
    return ((ctx or {}).get("user") or {}).get("id") in authors


def ensure_can_change_draft(ctx: dict, daily_report: Optional[dict]) -> None:
    """403 unless the caller may change this draft (see can_change_draft)."""
    if not can_change_draft(ctx, daily_report):
        raise NotReportAuthorError(DRAFT_CHANGE_FORBIDDEN)


def ensure_can_delete_report(ctx: dict, daily_report: dict) -> None:
    """403 unless the caller may delete this report: a submitted or approved
    report only by an admin or project manager; a draft also by its author."""
    if daily_report.get("status") in _LOCKED_STATUSES:
        if not is_privileged(ctx):
            raise NotReportAuthorError(LOCKED_DELETE_FORBIDDEN)
        return
    if not can_change_draft(ctx, daily_report):
        raise NotReportAuthorError(DRAFT_DELETE_FORBIDDEN)


async def ensure_can_change_linked_report(ctx: dict, *records) -> None:
    """For a delay, safety event, quality issue, RFI, delivery, coordination
    event or photo: when the request body or the stored record is filed on a
    daily report,
      1. a read-only role is refused (auth.ensure_daily_report_writer, code
         "role_read_only"), and
      2. while that report is still a draft, only its author, an admin or a
         project manager may add, change or remove the record
         (ensure_can_change_draft, code "not_report_author").
    A submitted or approved report is left to the locked-report rules each
    route already applies. Each record may be a dict or a pydantic model;
    None is skipped."""
    from auth import ensure_daily_report_writer_if_linked, report_link_ids
    ensure_daily_report_writer_if_linked(ctx, *records)
    ids = report_link_ids(*records)
    if not ids:
        return
    db = get_db()
    tenant_id = (ctx or {}).get("tenant_id")
    for rid in ids:
        dr = await db.daily_reports.find_one(
            tenant_filter(tenant_id, {"id": rid}),
            {"_id": 0, "id": 1, "status": 1, "prepared_by": 1, "created_by": 1,
             "project_id": 1},
        )
        if dr:
            # Project assignment first ("You are not assigned to this
            # project"), so nothing about someone else's report is told to a
            # caller outside its project.
            from services.project_access import check_project_access
            await check_project_access(ctx, dr.get("project_id"), write=True)
            ensure_can_change_draft(ctx, dr)


async def ensure_can_write_field_record(ctx: dict, *records) -> None:
    """For the routes that add or change a delay, safety event, quality
    issue, RFI or coordination event (2026-11-30 regression fixes): the
    read-only roles are refused whether or not the record is filed on a
    daily report (before this, a record not filed on a report went through
    for the viewer), then the daily report rules above apply."""
    from auth import ensure_field_record_writer
    # Report-linked records first, so their refusal keeps the daily report
    # wording the phone already shows.
    await ensure_can_change_linked_report(ctx, *records)
    ensure_field_record_writer(ctx)


# Deleting a field record (2026-11-30 regression fixes). A superintendent
# keeps deleting what they logged themselves, but not other people's records.
# Who logged a record is stored under different names by the different
# routes (reported_by on delays, safety events and quality issues,
# created_by on RFIs and most others, created_by_user_id on coordination
# events).
RECORD_CREATOR_FIELDS = ("reported_by", "created_by", "created_by_user_id", "opened_by")  # opened_by: field issues
FIELD_RECORD_DELETE_FORBIDDEN = (
    "Only the person who logged this, an admin or a project manager can "
    "delete it."
)


def record_creator_ids(record: Optional[dict]) -> set:
    rec = record or {}
    return {rec.get(k) for k in RECORD_CREATOR_FIELDS if rec.get(k)}


async def ensure_can_delete_field_record(ctx: dict, record: Optional[dict]) -> None:
    """Refuse the delete unless the caller may write field records AND is an
    admin / project manager / project executive, the person who logged the
    record, or the author of the daily report the record is filed on.
    Refusals are 403s with a plain message."""
    from auth import ensure_field_record_writer, role_is_manager, report_link_ids
    ensure_field_record_writer(ctx)
    user = (ctx or {}).get("user") or {}
    if role_is_manager(user.get("role") or (ctx or {}).get("role")):
        return
    user_id = user.get("id")
    if user_id and user_id in record_creator_ids(record):
        return
    ids = report_link_ids(record)
    if user_id and ids:
        db = get_db()
        tenant_id = (ctx or {}).get("tenant_id")
        for rid in ids:
            dr = await db.daily_reports.find_one(
                tenant_filter(tenant_id, {"id": rid}),
                {"_id": 0, "prepared_by": 1, "created_by": 1, "submitted_by": 1},
            )
            if dr and user_id in {dr.get("prepared_by"), dr.get("created_by"),
                                  dr.get("submitted_by")}:
                return
    raise HTTPException(403, FIELD_RECORD_DELETE_FORBIDDEN)
