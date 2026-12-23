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
  "needs_request"  -- no longer returned since 12/07/2026 (the author
                       may change their own report at any time); kept
                       so the edit-request screens still work.
  "forbidden"      -- the user is not privileged AND not the original
                       submitter. Caller returns 403.

Spec rules (see CLAUDE.md / Addition 4.1 + Addition 5):

- Admin / PM: always allowed (any DR, any event, no approval flow).
  A reason is required for changes and removals; adds by an admin or
  project manager may leave it out.
- Since 2026-12-09: EVERY role that may write daily reports (admin, pm,
  px, super, pe, foreman) may change ANY report on a project it can reach
  -- draft, submitted or approved, any age, whoever wrote it. On a
  submitted or approved report a reason is required (min
  EDIT_REASON_MIN_LEN chars), every change goes to the edit history and
  the audit log, and the report keeps its status. (Before: only the
  author, an admin or a project manager; until 2026-12-07 the author also
  had only 24h after submit, then needed an approved edit_request.)
- Read-only roles: forbidden.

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

# Edit-window granted by an approved request.
APPROVED_EDIT_WINDOW_HOURS = 1

# Plain messages for the submitted / approved report rules (12/08/2026).
# 12/09/2026: they name the report's actual status ("approved" or
# "submitted") -- see reason_required_message.
REASON_REQUIRED_EDIT = (
    "Give a reason of at least 10 characters for changing a submitted report."
)
REASON_REQUIRED_ADD = (
    "Give a reason of at least 10 characters for adding to a submitted report."
)
REASON_REQUIRED_DELETE = (
    "Give a reason of at least 10 characters for removing something from a "
    "submitted report."
)


def reason_required_message(action: str = "edit", status: Optional[str] = None) -> str:
    """The plain 'reason needed' message for a change to a locked report,
    naming its status (approved / submitted)."""
    st = "an approved" if (status or "").lower() == "approved" else "a submitted"
    if action == "add":
        return f"Give a reason of at least 10 characters for adding to {st} report."
    if action == "delete":
        return (f"Give a reason of at least 10 characters for removing something "
                f"from {st} report.")
    return f"Give a reason of at least 10 characters for changing {st} report."


LOCKED_CHANGE_FORBIDDEN = (
    "Your role can view daily reports but not change them."
)
# No longer sent (the author may change their own report at any time since
# 12/07/2026); kept for the edit-request screens.
EDIT_REASON_MAX_LEN = 500
REASON_TOO_LONG = "The reason is too long (at most 500 characters)."
NEEDS_REQUEST_MESSAGE = (
    "You can't change this report right now. Ask an admin or project "
    "manager to approve an edit request."
)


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

    # 12/09/2026: every role that may write daily reports (admin, project
    # manager, project executive, superintendent, engineer, foreman) may
    # change ANY report on a project they can reach -- draft, submitted or
    # approved, any age, whoever wrote it. A reason is still required on a
    # submitted or approved report (callers check it) and every change goes
    # to the edit history; the report keeps its status. Project access is
    # checked separately on every route. Only read-only roles end up below.
    from auth import role_can_write_field_events
    if role_can_write_field_events(role):
        return "allowed"

    # If the DR isn't locked yet, the regular PATCH path applies (no
    # edit_reason or audit boilerplate required). Caller is responsible
    # for not invoking this helper on draft DRs; we return "allowed"
    # here defensively but the helper is intended for locked-DR flows.
    if daily_report.get("status") not in ("submitted", "approved"):
        return "allowed"

    authors = {daily_report.get("submitted_by")} | report_author_ids(daily_report)
    is_owner = bool(user_id) and user_id in authors

    if not is_owner:
        # Editing someone else's DR is admin/PM-only per spec; no
        # request workflow for non-owners.
        return "forbidden"

    # The report's author (2026-12-07): a superintendent may change their
    # own submitted or approved report at any time. A reason is still
    # required and every change is kept in the record's edit history and
    # the audit log (callers stamp it); an approved report stays approved.
    # Before this the author had 24 hours after submitting, then needed an
    # admin or project manager to approve an edit request for a 1-hour
    # window. Edit requests still work, they are just no longer needed.
    return "allowed"


def _record_filter(tenant_id: str, record_id: str) -> dict:
    """Filter for one record by id within the company. Older activity rows
    (daily_report_activities) carry no tenant_id of their own -- they are
    reached through their report, which the caller already checked -- so a
    row without tenant_id also matches."""
    return {"id": record_id,
            "$or": [{"tenant_id": str(tenant_id)}, {"tenant_id": {"$exists": False}},
                    {"tenant_id": None}]}


# Fields every save rewrites (time stamps, who saved, the edit stamp
# itself). They are left out when deciding whether a save changed the
# record, so an identical replay does not count as an edit.
_BOOKKEEPING_FIELDS = frozenset({
    "_id", "updated_at", "updated_by", "last_sync_at", "sync_state",
    "last_edited_at", "last_edited_by", "last_edit_reason", "edit_reason",
    "edit_count", "post_submit_edited", "progress_lock_at",
})


def _as_count(value) -> int:
    try:
        return max(0, int(value or 0))
    except (TypeError, ValueError):
        return 0


def record_changed(before: Optional[dict], after: Optional[dict]) -> bool:
    """True when the saved record differs from the one before the save,
    ignoring the bookkeeping fields above. Missing snapshots count as a
    change, so an edit is never left out of the history by mistake."""
    if not isinstance(before, dict) or not isinstance(after, dict):
        return True
    keys = (set(before) | set(after)) - _BOOKKEEPING_FIELDS
    return any(before.get(k) != after.get(k) for k in keys)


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

    The audit entry carries THIS request's reason (12/08/2026 fix): the
    'after' snapshot is taken before the stamp, so on its own it still
    held the previous edit's last_edit_reason. The stamped fields and an
    explicit edit_reason are laid over it, so every post-submit entry
    holds exactly the reason given with that request.

    Regression 12/08/2026 (#85):
      * edit_count is raised with $inc and the new value read back, so
        edits sent at the same moment each count (the old
        before.edit_count + 1 with $set let them overwrite each other).
      * When the save changed nothing (an identical replay or a second
        tap on Save), nothing is stamped and no edit entry is written,
        so the history only lists real changes.
    """
    from audit import write_audit
    from datetime import datetime, timezone
    from pymongo import ReturnDocument
    from pymongo.errors import OperationFailure

    if not record_changed(before, after):
        return

    now = datetime.now(timezone.utc).isoformat()
    filt = _record_filter(tenant_id, record_id)
    update = {
        "$set": {
            "last_edited_at": now,
            "last_edited_by": actor_id,
            "last_edit_reason": edit_reason,
            "post_submit_edited": True,
        },
        "$inc": {"edit_count": 1},
    }
    new_count = None
    try:
        stamped = await db[collection].find_one_and_update(
            filt, update, projection={"_id": 0, "edit_count": 1},
            return_document=ReturnDocument.AFTER,
        )
        if stamped is not None:
            new_count = stamped.get("edit_count")
    except OperationFailure:
        # A stored edit_count that is not a number cannot be raised with
        # $inc: start it again from the count we know.
        new_count = _as_count((before or {}).get("edit_count")) + 1
        await db[collection].update_one(
            filt, {"$set": {**update["$set"], "edit_count": new_count}},
        )
    if new_count is None:
        # The record was not found by this filter (nothing was stamped);
        # the edit entry still records the count the edit would have had.
        new_count = _as_count((before or {}).get("edit_count")) + 1
    after = {**(after or {}),
             "last_edited_at": now, "last_edited_by": actor_id,
             "last_edit_reason": edit_reason, "edit_count": new_count,
             "post_submit_edited": True}
    await write_audit(
        tenant_id=tenant_id, table_name=collection,
        op=audit_op,
        record_id=record_id, before=before,
        after={**after, "edit_reason": edit_reason},
        actor_id=actor_id, request_id=request_id,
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
        _record_filter(tenant_id, record_id),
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
         "prepared_by": 1, "created_by": 1,
         "submitted_at": 1, "report_date": 1, "project_id": 1},
    )


async def enforce_locked_dr_edit_policy(
    *, ctx: dict, daily_report_id: Optional[str], edit_reason: Optional[str],
    event_type: str, event_id: str,
    updates: Optional[dict] = None,
    before: Optional[dict] = None,
    action: str = "edit",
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

    # Closing out an open item (resolving a delay, answering an RFI,
    # receiving a delivery, closing a QC item or safety event) is a NEW fact
    # that happens on a later day, not a rewrite of the earlier report the
    # item was logged on. It does not depend on who wrote that old report:
    # a superintendent resolves a carried-over delay from today's report.
    # Any role that may write daily reports may do it; the change is still
    # stamped in the record's edit history by the caller. Only the closing
    # direction qualifies (see is_close_out): reopening, other statuses
    # ("deleted", "voided") and any extra field keep the normal rules.
    close_out = status_only and is_close_out(event_type, updates or {}, before or {})

    # Who may change it is checked before the reason, so someone who may
    # not change the report at all is told so (403) rather than asked for a
    # reason they could never use.
    if not close_out:
        decision = await check_edit_permission(
            tenant_id=ctx["tenant_id"], user=ctx["user"],
            daily_report=dr, event_type=event_type, event_id=event_id,
        )
        if decision == "forbidden":
            raise NotReportAuthorError(LOCKED_CHANGE_FORBIDDEN)
        if decision == "needs_request":
            raise HTTPException(
                status_code=403,
                detail={
                    "error": "edit_request_required",
                    "message": NEEDS_REQUEST_MESSAGE,
                    "daily_report_id": daily_report_id,
                    "event_type": event_type,
                    "event_id": event_id,
                },
            )

    # Reason resolution:
    #   - If the user supplied a sufficient edit_reason, always use it
    #     (more specific than any synthesis).
    #   - Else if the patch is status-only (Bug #49), skip the 422 and
    #     synthesize the reason from the note field.
    #   - Else 422.
    effective_reason = check_reason_text(
        edit_reason, action=action, status=dr.get("status"),
        fallback=(derive_status_transition_reason(event_type, updates or {}, before or {})
                  if status_only else None),
    )
    if close_out:
        from auth import ensure_daily_report_writer
        ensure_daily_report_writer(ctx)
        log.info(
            "status_only_closeout_allowed: dr_id=%s event_type=%s "
            "event_id=%s actor=%s",
            daily_report_id, event_type, event_id,
            (ctx.get("user") or {}).get("id"),
        )
    return dr, True, effective_reason


def check_reason_text(reason: Optional[str], *, action: str = "edit",
                      fallback: Optional[str] = None,
                      status: Optional[str] = None) -> str:
    """The reason given for a change to a submitted or approved report:
    at least EDIT_REASON_MIN_LEN characters once trimmed and at most
    EDIT_REASON_MAX_LEN. Returns the reason as given; when it is missing or
    too short and `fallback` is set (a status-only close-out), the fallback.
    Raises 422 with a plain message otherwise."""
    from models import EDIT_REASON_MIN_LEN
    cleaned = (reason or "").strip() if isinstance(reason, str) else ""
    if len(cleaned) > EDIT_REASON_MAX_LEN:
        raise HTTPException(422, REASON_TOO_LONG)
    if len(cleaned) >= EDIT_REASON_MIN_LEN:
        return cleaned
    if fallback:
        return fallback
    raise HTTPException(422, reason_required_message(action, status))


async def enforce_locked_dr_add_policy(
    *, ctx: dict, daily_report_id: Optional[str], add_reason: Optional[str],
    event_type: str,
) -> tuple[Optional[dict], bool]:
    """Addition 5 (2026-05-12) -- counterpart to enforce_locked_dr_edit_policy
    for the "add new event to a locked DR" flow.

    Returns (parent_dr_doc, is_locked_add) where is_locked_add=True
    means the caller should call stamp_add_metadata after insert.

    Raises HTTPException(422) if the parent DR is locked AND the
    payload didn't include an add_reason (or it's too short), for every
    role, admin and project manager included (12/08/2026).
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

    # Admin / PM may add to anyone's submitted or approved report, but
    # like everyone else they give a reason (12/08/2026: the same rule as
    # their edits and removals, so every "changed after approval" entry
    # says why).
    if role in PRIVILEGED_ROLES:
        check_reason_text(add_reason, action="add", status=dr.get("status"))
        log.info(
            "locked_dr_add_policy: privileged dr_id=%s event_type=%s "
            "actor=%s role=%s reason_len=%d -> ALLOWED (admin/PM, reason given)",
            daily_report_id, event_type, actor_id, role, reason_len,
        )
        return dr, True

    # Non-privileged: permission first (someone else's report is a 403,
    # not a request for a reason), then the reason.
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
        raise NotReportAuthorError(LOCKED_CHANGE_FORBIDDEN)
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
                "message": NEEDS_REQUEST_MESSAGE,
                "daily_report_id": daily_report_id,
                "event_type": event_type,
                "operation": "add",
            },
        )
    if reason_len < EDIT_REASON_MIN_LEN:
        log.warning(
            "locked_dr_add_policy: reason_too_short dr_id=%s event_type=%s "
            "actor=%s role=%s reason_len=%d min=%d -> 422",
            daily_report_id, event_type, actor_id, role,
            reason_len, EDIT_REASON_MIN_LEN,
        )
    check_reason_text(add_reason, action="add", status=dr.get("status"))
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
    "Your role can view daily reports but not change them."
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


def is_report_writer(ctx: dict) -> bool:
    """True for every role that may write daily reports (admin, project
    manager, project executive, superintendent, engineer, foreman)."""
    from auth import role_can_write_field_events
    role = (((ctx or {}).get("user") or {}).get("role") or "").strip().lower()
    return role_can_write_field_events(role)


def can_change_draft(ctx: dict, daily_report: Optional[dict]) -> bool:
    """May the caller change this report while it is still a draft?
    Always True for a submitted/approved report (the locked-report rules
    decide those) and for an older report with no author recorded.

    12/09/2026: any role that may write daily reports may change any draft
    on a project it can reach, not only the draft's author (superintendents
    must be able to finish and correct each other's reports). Read-only
    roles are refused separately (auth.ensure_daily_report_writer)."""
    dr = daily_report or {}
    if dr.get("status") in _LOCKED_STATUSES:
        return True
    if is_privileged(ctx) or is_report_writer(ctx):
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
    # Deleting a whole draft (not changing it) stays with its author, an
    # admin or a project manager: changing a report is open to every writer
    # since 12/09/2026, throwing someone else's report away is not.
    if is_privileged(ctx):
        return
    authors = report_author_ids(daily_report)
    # A draft an admin or project manager opened has no author yet; only its
    # opener (or another manager) may throw it away (regression 12/23/2026).
    if not authors and daily_report.get("opened_by"):
        authors = {daily_report.get("opened_by")}
    if authors and ((ctx or {}).get("user") or {}).get("id") not in authors:
        raise NotReportAuthorError(DRAFT_DELETE_FORBIDDEN)


async def ensure_can_change_linked_report(ctx: dict, *records) -> None:
    """For a delay, safety event, quality issue, RFI, delivery, coordination
    event or photo: when the request body or the stored record is filed on a
    daily report,
      1. a read-only role is refused (auth.ensure_daily_report_writer, code
         "role_read_only"), and
      2. while that report is still a draft, any role that may write daily
         reports may add, change or remove the record (12/09/2026; before,
         only its author, an admin or a project manager).
    A submitted or approved report is left to the locked-report rules
    (enforce_locked_dr_edit_policy / enforce_locked_dr_add_policy, or
    enforce_locked_report_rules on the side routes). Each record may be a dict or a pydantic model;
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


async def ensure_may_refresh_derived_data(ctx: dict, *records) -> None:
    """For data the app works out from a record rather than what was
    logged (for example the AI narrative stored on a delay): the daily
    report rules decide who may refresh it, without asking for a reason
    (12/08/2026). A read-only role is refused; since 12/09/2026 every role
    that may write daily reports may refresh it on any report, draft,
    submitted or approved."""
    from auth import report_link_ids
    await ensure_can_change_linked_report(ctx, *records)
    for rid in report_link_ids(*records):
        dr = await get_locked_dr_for_event(tenant_id=ctx["tenant_id"], daily_report_id=rid)
        if not dr or dr.get("status") not in _LOCKED_STATUSES:
            continue
        decision = await check_edit_permission(
            tenant_id=ctx["tenant_id"], user=ctx["user"], daily_report=dr,
            event_type="derived", event_id="<derived>")
        if decision != "allowed":
            raise NotReportAuthorError(LOCKED_CHANGE_FORBIDDEN)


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
    # 12/23/2026: only links to a report that really exists in this company
    # count, so pointing a record at a made-up report id first can't be used
    # to get around the rule.
    if ids:
        db = get_db()
        tenant_id = (ctx or {}).get("tenant_id")
        ids = [rid for rid in ids if await db.daily_reports.find_one(
            tenant_filter(tenant_id, {"id": rid}), {"_id": 0, "id": 1})]
    # 12/09/2026: a record filed on a daily report follows the report's
    # rule -- every role that may write daily reports may change or remove
    # it (a reason is still asked for on a submitted or approved report by
    # the locked-report rules). Records not filed on a report keep the
    # rule above (the person who logged it, or a manager).
    if ids and is_report_writer(ctx):
        return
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


# ---------------------------------------------------------------------------
# Submitted and approved reports, on every route (12/08/2026)
# ---------------------------------------------------------------------------
# Every route that adds, changes or removes something filed on a daily report
# runs the same rule once the report is submitted or approved, not only the
# dedicated routes: the report's author, an admin or a project manager may
# do it with a reason (10 to 500 characters); anyone else gets a 403. The
# report keeps its status. Closing out an open item (resolving a delay,
# answering an RFI ...) stays open to any field writer, as designed. The
# side routes (the generic /crud edit and delete, photo removal and pins,
# the older photo upload and attendance routes, supplements) call
# enforce_locked_report_rules before the write and record_locked_change
# after it.

class LockedChange:
    """What enforce_locked_report_rules decided: `locked` is True when at
    least one report the records are filed on is submitted or approved
    (the caller must then call record_locked_change after the write);
    `reason` is the reason to record."""

    __slots__ = ("locked", "reason", "report_ids")

    def __init__(self, locked: bool = False, reason: Optional[str] = None,
                 report_ids: Optional[list] = None):
        self.locked = locked
        self.reason = reason
        self.report_ids = report_ids or []

    def __bool__(self) -> bool:
        return self.locked


async def enforce_locked_report_rules(
    ctx: dict, *records, action: str, reason: Optional[str],
    event_type: str, event_id: str = "<new>",
    updates: Optional[dict] = None, before: Optional[dict] = None,
) -> LockedChange:
    """Apply the submitted / approved report rule to every daily report the
    records (stored row and/or request body; dicts or pydantic models) are
    filed on. action is "add", "edit" or "delete". For "edit", pass the
    changed fields (`updates`) and the stored row (`before`) so a close-out
    is recognised. Raises 403 (not the author, an admin or a project
    manager) or 422 (reason missing, too short or too long)."""
    from auth import report_link_ids
    out = LockedChange()
    for rid in report_link_ids(*records):
        if action == "add":
            _dr, locked = await enforce_locked_dr_add_policy(
                ctx=ctx, daily_report_id=rid, add_reason=reason, event_type=event_type,
            )
            eff = ((reason or "").strip() or None) if locked else None
        else:
            _dr, locked, eff = await enforce_locked_dr_edit_policy(
                ctx=ctx, daily_report_id=rid, edit_reason=reason,
                event_type=event_type, event_id=event_id,
                updates=updates if action == "edit" else None,
                before=before if action == "edit" else None,
                action=action,
            )
        if locked:
            out.locked = True
            out.report_ids.append(rid)
            if eff and not out.reason:
                out.reason = eff
    return out


async def record_locked_change(
    ctx: dict, change: LockedChange, *, collection: str, record_id: str,
    action: str, before: Optional[dict] = None, after: Optional[dict] = None,
) -> None:
    """After the write: stamp the record's edit history and write the audit
    entry with the reason given with this request. No-op when no submitted
    or approved report was involved."""
    if not change or not change.locked:
        return
    from audit import write_audit
    db = get_db()
    actor_id = ((ctx or {}).get("user") or {}).get("id")
    request_id = (ctx or {}).get("request_id")
    if action == "add":
        await stamp_add_metadata(
            db=db, collection=collection, record_id=record_id,
            tenant_id=ctx["tenant_id"], actor_id=actor_id,
            add_reason=change.reason, after=after or {}, request_id=request_id,
        )
    elif action == "delete":
        await write_audit(
            tenant_id=ctx["tenant_id"], table_name=collection,
            op="EVENT_DELETED_POST_SUBMIT", record_id=record_id,
            before=before, after={"reason": change.reason, "edit_reason": change.reason,
                                  "daily_report_ids": change.report_ids},
            actor_id=actor_id, request_id=request_id,
        )
    else:
        await stamp_edit_metadata(
            db=db, collection=collection, record_id=record_id,
            tenant_id=ctx["tenant_id"], actor_id=actor_id,
            edit_reason=change.reason, before=before or {}, after=after or {},
            request_id=request_id,
        )
