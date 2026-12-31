"""Rules for the "edit any field" saves (regression 12/30/2026).

Used by the generic edit (PATCH /api/crud/{entity}/{id}, routers/iter8_router.py)
and the AI assistant's update_entity tool (services/copilot_tools.py). Both
take a free-form set of fields, so neither runs the create / update models
that the dedicated routes use. Two gaps came from that:

1. Numbers. The generic edit saved negative delay days, text in number
   boxes and amounts past any sensible limit, all of which the create /
   update models refuse. check_number_fields applies the same number rules
   as those models for the kind of record being edited, with the same plain
   wording as every other 422 (services/validation_messages.py).

2. The daily report a record is filed on. Changing daily_report_id (or the
   late-entry parent_daily_report_id) let a superintendent file someone
   else's record on any draft report and then delete it, because the delete
   rule lets any report writer remove a record filed on a report. Moving a
   record to another report, or taking it off one, is now for an admin or a
   project manager only, and the new report must exist in the caller's
   company and be on the record's project. The website never sends these
   fields in a generic edit (its forms only send their own boxes), so no
   screen is affected.

3. Text length (regression 12/31/2026). A daily report note of about 4 MB
   ran the search indexer out of memory. check_number_fields also refuses
   text longer than the form allows for that field (the create / update
   model's limit, e.g. 20,000 characters for notes and descriptions,
   models.LONG_TEXT_MAX), and any text longer than LONG_TEXT_MAX in a field
   the forms don't know, so the limit can't be skipped through these saves.
"""
from __future__ import annotations

import typing
from functools import lru_cache
from typing import Annotated, Optional

from fastapi import HTTPException
from pydantic import ConfigDict, TypeAdapter, ValidationError

from database import get_db, tenant_filter


# --------------------------------------------------------------- numbers
# Which create / update models hold the number rules for each kind of
# record. Keys are the generic edit's entity names; the assistant's entity
# types are mapped onto them below. The first model that has a field wins.
def _entity_models() -> dict:
    import models as m
    from routers.iter5_router import DeliveryCreate, DeliveryUpdate, WorkItemUpdate
    return {
        "crews": (m.CrewUpdate, m.CrewCreate),
        "equipment": (m.EquipmentCreate,),
        "people": (m.PersonCreate,),
        "certifications": (m.CertificationCreate,),
        "delays": (m.DelayUpdate, m.DelayCreate),
        "safety-events": (m.SafetyEventUpdate, m.SafetyEventCreate),
        "qc-issues": (m.QcIssueUpdate, m.QcIssueCreate),
        "rfis": (m.RfiUpdate, m.RfiCreate),
        "deliveries": (DeliveryUpdate, DeliveryCreate),
        "work-items": (WorkItemUpdate, m.WorkItemCreate),
        "change-orders": (m.ChangeOrderCreate,),
        "floors": (m.FloorCreate,),
        "locations": (m.LocationCreate,),
        "photos": (m.PhotoUpdate, m.PhotoCreate),
        # schedule activities (assistant only; the generic edit has none)
        "tasks": (m.TaskUpdate, m.TaskCreate),
    }


# The assistant's entity types -> generic edit entity names.
ASSISTANT_ENTITY_TO_CRUD = {
    "crew": "crews", "person": "people", "equipment": "equipment",
    "certification": "certifications", "floor": "floors", "location": "locations",
    "delay": "delays", "safety_event": "safety-events", "qc_issue": "qc-issues",
    "rfi": "rfis", "delivery": "deliveries", "work_item": "work-items",
    "change_order": "change-orders", "photo": "photos", "task": "tasks",
}

_NUMBER_TYPES = (int, float)


def _number_type(annotation) -> Optional[type]:
    """int or float when the field holds a number (Optional / Annotated
    wrappers allowed), else None. bool is not a number here."""
    seen = annotation
    for _ in range(6):
        origin = typing.get_origin(seen)
        if origin is Annotated:
            seen = typing.get_args(seen)[0]
            continue
        if origin is typing.Union or str(origin) == "types.UnionType":
            args = [a for a in typing.get_args(seen) if a is not type(None)]
            if len(args) != 1:
                return None
            seen = args[0]
            continue
        break
    if seen in _NUMBER_TYPES:
        return seen
    return None


@lru_cache(maxsize=None)
def _adapter_for(model, field_name: str) -> Optional[TypeAdapter]:
    info = model.model_fields.get(field_name)
    if info is None or _number_type(info.annotation) is None:
        return None
    ann = info.annotation
    if info.metadata:
        ann = Annotated[(ann, *info.metadata)]
    return TypeAdapter(ann, config=ConfigDict(allow_inf_nan=False))


def _max_text_length(model, field_name: str) -> Optional[int]:
    """The form's character limit for a text field, if it has one."""
    info = model.model_fields.get(field_name)
    if info is None:
        return None
    for meta in info.metadata:
        limit = getattr(meta, "max_length", None)
        if isinstance(limit, int):
            return limit
    # Optional[ShortText] keeps its limit inside the Optional (12/31/2026
    # round 2): look through Optional / Annotated wrappers for it.
    seen = info.annotation
    for _ in range(6):
        origin = typing.get_origin(seen)
        if origin is Annotated:
            args = typing.get_args(seen)
            for meta in args[1:]:
                # Field(max_length=...) arrives as a FieldInfo holding MaxLen.
                for inner in (meta, *(getattr(meta, "metadata", None) or ())):
                    limit = getattr(inner, "max_length", None)
                    if isinstance(limit, int):
                        return limit
            seen = args[0]
            continue
        if origin is typing.Union or str(origin) == "types.UnionType":
            args = [a for a in typing.get_args(seen) if a is not type(None)]
            if len(args) != 1:
                return None
            seen = args[0]
            continue
        break
    return None


def _text_limit_for(entity: str, field_name: str) -> int:
    """Character limit for a text field in the generic edit: the create /
    update model's own limit when it has one, else models.LONG_TEXT_MAX."""
    from models import LONG_TEXT_MAX
    for model in _entity_models().get(entity, ()):
        if field_name in model.model_fields:
            limit = _max_text_length(model, field_name)
            return limit if limit is not None else LONG_TEXT_MAX
    return LONG_TEXT_MAX


def _rule_for(entity: str, field_name: str) -> Optional[TypeAdapter]:
    for model in _entity_models().get(entity, ()):
        if field_name in model.model_fields:
            return _adapter_for(model, field_name)
    return None


class InvalidNumberError(HTTPException):
    """422 with the same plain wording as the request checks."""

    def __init__(self, message: str):
        super().__init__(422, message)


def check_number_fields(entity: str, fields: dict, before: Optional[dict] = None) -> dict:
    """Check every number field in `fields` against the create / update
    model rules for this kind of record, and every text field against its
    character limit (see 3. above). Returns the fields with numbers in
    their stored form ("5" -> 5); an empty box ("" or null) clears the
    value, as before. Raises InvalidNumberError (422) with a plain message
    naming the field. `before` is the stored record: text that is sent
    back unchanged is never refused, so a record saved before the limit
    existed can still be edited."""
    from services.validation_messages import plain_validation_message
    out = dict(fields)
    problems: list[str] = []
    for key, value in fields.items():
        if isinstance(value, str):
            limit = _text_limit_for(entity, key)
            if len(value) > limit and not (
                    isinstance(before, dict) and before.get(key) == value):
                text = plain_validation_message({
                    "type": "string_too_long", "loc": ("body", key),
                    "ctx": {"max_length": limit}})
                if text not in problems:
                    problems.append(text)
                continue
        adapter = _rule_for(entity, key)
        if adapter is None:
            continue
        if value is None or (isinstance(value, str) and not value.strip()):
            out[key] = None
            continue
        if isinstance(value, bool):
            problems.append(plain_validation_message(
                {"type": "float_type", "loc": ("body", key)}))
            continue
        try:
            out[key] = adapter.validate_python(value)
        except ValidationError as exc:
            for err in exc.errors():
                err = dict(err)
                err["loc"] = ("body", key)
                text = plain_validation_message(err)
                if text not in problems:
                    problems.append(text)
    if problems:
        raise InvalidNumberError(" ".join(
            p if p.endswith((".", "?", "!")) else p + "." for p in problems))
    return out


# --------------------------------------------------- moving between reports
# The fields that file a record on a daily report (same list as
# auth._DAILY_REPORT_LINK_FIELDS).
REPORT_LINK_FIELDS = (
    "daily_report_id", "parent_daily_report_id",
    "linked_daily_report_id", "created_from_daily_report_id",
)
MOVE_REPORT_FORBIDDEN = (
    "Only an admin or a project manager can move this to a different daily "
    "report or take it off its report."
)
MOVE_REPORT_NOT_FOUND = "That daily report was not found."
MOVE_PROJECT_FORBIDDEN = (
    "Only an admin or a project manager can move this to a different project."
)
MOVE_PROJECT_STILL_ON_REPORT = (
    "This is filed on a daily report of its current project. To move it to "
    "another project, take it off that report or move it to a daily report "
    "on the new project in the same save."
)
MOVE_REPORT_OTHER_PROJECT = (
    "That daily report is on a different project. Pick a report on this "
    "record's project."
)


def _norm(v):
    return None if v in (None, "") else v


def report_link_changes(before: Optional[dict], fields: dict) -> dict:
    """{link field: new value} for every report link the edit would change."""
    before = before or {}
    return {k: _norm(fields[k]) for k in REPORT_LINK_FIELDS
            if k in fields and _norm(fields[k]) != _norm(before.get(k))}


CLEARED_PROJECT = "__cleared__"


async def _project_move_target(ctx: dict, before: Optional[dict], fields: dict,
                               db) -> Optional[str]:
    """The project the edit moves the record to, or None when project_id is
    not sent, is unchanged, or is not a project of the caller's company
    (the callers drop such a value quietly, so the record stays put)."""
    if "project_id" not in fields:
        return None
    new = _norm(fields.get("project_id"))
    old = _norm((before or {}).get("project_id"))
    if new is None and old:
        # Taking a record off its project is a move too (12/31/2026: else a
        # superintendent could clear the project, then give it a new one).
        return CLEARED_PROJECT
    if new is None or not isinstance(new, str) or new == old:
        return None
    found = await db.projects.find_one(
        tenant_filter(ctx["tenant_id"], {"id": new}), {"_id": 0, "id": 1})
    return new if found else None


async def check_report_link_change(ctx: dict, before: Optional[dict], fields: dict,
                                   db=None) -> dict:
    """Refuse moving a record to another daily report (or taking it off
    one) unless the caller is an admin or a project manager, and check the
    new report exists in the caller's company and is on the record's
    project. The new and old reports' own rules (draft / submitted /
    approved, with a reason) still run in the caller. Returns the changes
    (empty when the edit does not touch the report link).

    Moving a record to another project (regression 12/31/2026 round 2)
    follows the same rule: an admin or a project manager only, and a record
    still filed on a daily report can't leave that report's project. The
    same save has to take it off the report or move it to a report on the
    new project. The new project must be in the caller's company (the
    callers drop any other value) and the callers check the caller may
    write to it."""
    db = db if db is not None else get_db()
    changes = report_link_changes(before, fields)
    new_project = await _project_move_target(ctx, before, fields, db)
    if not changes and not new_project:
        return changes
    from auth import role_is_manager
    user = (ctx or {}).get("user") or {}
    # Giving a project to a record that had none is not a move: anyone who
    # may write to that project may do it (the callers check write access).
    # The report check below still runs, so it can't leave its report's project.
    first_project = bool(new_project) and not changes and \
        not _norm((before or {}).get("project_id"))
    if not first_project and not role_is_manager(user.get("role") or (ctx or {}).get("role")):
        raise HTTPException(403, MOVE_PROJECT_FORBIDDEN if new_project and not changes
                            else MOVE_REPORT_FORBIDDEN)
    project_id = new_project or (before or {}).get("project_id")
    for value in changes.values():
        if value is None:
            continue
        if not isinstance(value, str):
            raise HTTPException(422, MOVE_REPORT_NOT_FOUND)
        dr = await db.daily_reports.find_one(
            tenant_filter(ctx["tenant_id"], {"id": value}),
            {"_id": 0, "id": 1, "project_id": 1},
        )
        if not dr:
            raise HTTPException(404, MOVE_REPORT_NOT_FOUND)
        if project_id and dr.get("project_id") != project_id:
            raise HTTPException(422, MOVE_REPORT_OTHER_PROJECT)
    if new_project:
        # Report links the edit leaves as they are must already be on the
        # new project.
        for key in REPORT_LINK_FIELDS:
            if key in changes:
                continue
            value = _norm((before or {}).get(key))
            if not isinstance(value, str):
                continue
            dr = await db.daily_reports.find_one(
                tenant_filter(ctx["tenant_id"], {"id": value}),
                {"_id": 0, "id": 1, "project_id": 1},
            )
            if dr and dr.get("project_id") != new_project:
                raise HTTPException(422, MOVE_PROJECT_STILL_ON_REPORT)
    return changes


# ------------------------------------------------ field names and value shapes
# Regression 12/31/2026: the generic edit stored an object in a delivery's
# description ({"a": ...}), which crashed the Deliveries page for everyone
# on the project, saved 57,000 characters in a made-up list field, and
# wrote made-up fields such as logged_by. check_field_shapes:
#   * drops fields the record does not have and its forms don't know (made-up
#     names, and server-kept "who did it" names such as logged_by or
#     received_by_user_id). Dropped quietly like the protected fields
#     (services/patch_fields.py), so an older screen's save still goes
#     through with its real edits; a save with nothing left answers
#     "Nothing to save".
#   * refuses (422) a value whose shape does not fit the field: an object or
#     a list in a text, date, number or yes/no field, text where a list is
#     kept, a date that is not a date. The create / update model of the kind
#     of record says what each field holds; a field the models don't know
#     goes by the value already stored (an object or a list is refused where
#     the stored value is text, a number, a date or empty).
#   * refuses emptying a field the create form requires (a delay with no
#     description could no longer be opened). The project is the exception:
#     an admin or a project manager may take a record off its project.
#   * checks text inside lists and objects against the same 20,000-character
#     limit as plain text, and 100,000 characters in all.
# A value sent back unchanged is never refused, so odd values stored before
# these rules can still be saved around.

# Kept by the server (who did what, and when): never written by the edit
# unless the record's forms have a field of that name (e.g. a delivery's
# "received_by" name).
_SYSTEM_NAME_ENDINGS = ("_by", "_by_id", "_by_user_id", "_user_id")

# Fields the edit handles itself whatever the models say (moving a record,
# its status and the soft delete stamps).
_ALWAYS_EDITABLE = frozenset({
    "project_id", "home_project_id", "status", "deleted_at", "archived_at",
    "is_deleted", *REPORT_LINK_FIELDS,
})

# Fields the website's forms send that the create / update models don't
# list (frontend/src/pages/Resources.jsx and ProjectScopedList.jsx).
_WEBSITE_FIELDS = {
    "delays": {"delay_minutes": "number"},
    "certifications": {
        "name": "text", "issuing_body": "text",
        "validity_period_months": "number", "is_required_for_trades": "any",
    },
}

# Emptying these is a move (managers only, checked above), not a missing value.
_MAY_EMPTY = frozenset({"project_id", "home_project_id", *REPORT_LINK_FIELDS})

LIST_TEXT_TOTAL_MAX = 100_000


def _kind_of(annotation) -> str:
    """'text' | 'date' | 'number' | 'bool' | 'list' | 'object' | 'any'."""
    import datetime as _dt
    import enum
    from pydantic import BaseModel
    seen = annotation
    for _ in range(8):
        origin = typing.get_origin(seen)
        if origin is Annotated:
            seen = typing.get_args(seen)[0]
            continue
        if origin is typing.Union or str(origin) == "types.UnionType":
            args = [a for a in typing.get_args(seen) if a is not type(None)]
            if len(args) == 1:
                seen = args[0]
                continue
            kinds = {_kind_of(a) for a in args}
            return kinds.pop() if len(kinds) == 1 else "any"
        break
    origin = typing.get_origin(seen)
    if origin is typing.Literal:
        vals = typing.get_args(seen)
        return "text" if all(isinstance(v, str) for v in vals) else "any"
    if origin in (list, set, tuple, frozenset) or seen in (list, set, tuple):
        return "list"
    if origin is dict or seen is dict:
        return "object"
    if isinstance(seen, type):
        if issubclass(seen, BaseModel):
            return "object"
        if issubclass(seen, bool):
            return "bool"
        if issubclass(seen, (int, float)):
            return "number"
        if issubclass(seen, (_dt.date, _dt.datetime)):
            return "date"
        if issubclass(seen, (str, enum.Enum)):
            return "text"
    return "any"


def _list_item_kind(annotation) -> str:
    """The kind of the items of a list field ('any' when not a plain list)."""
    seen = annotation
    for _ in range(8):
        origin = typing.get_origin(seen)
        if origin is Annotated:
            seen = typing.get_args(seen)[0]
            continue
        if origin is typing.Union or str(origin) == "types.UnionType":
            args = [a for a in typing.get_args(seen) if a is not type(None)]
            if len(args) != 1:
                return "any"
            seen = args[0]
            continue
        break
    if typing.get_origin(seen) in (list, set, tuple, frozenset):
        args = typing.get_args(seen)
        if len(args) == 1:
            return _kind_of(args[0])
    return "any"


def _model_field(entity: str, key: str):
    """(model, field name, FieldInfo) of the first create / update model of
    this kind of record that has `key` (by name or by its alias)."""
    for model in _entity_models().get(entity, ()):
        info = model.model_fields.get(key)
        if info is not None:
            return model, key, info
        for name, inf in model.model_fields.items():
            if inf.alias == key:
                return model, name, inf
    return None


def _required_in_create(entity: str, key: str) -> bool:
    for model in _entity_models().get(entity, ()):
        info = model.model_fields.get(key)
        if info is not None and info.is_required() and \
                type(None) not in typing.get_args(info.annotation):
            return True
    return False


def _stored_kind(value) -> str:
    if isinstance(value, list):
        return "list"
    if isinstance(value, dict):
        return "object"
    return "scalar"


def _texts_in(value, out: list) -> None:
    if isinstance(value, str):
        out.append(value)
    elif isinstance(value, dict):
        for k, v in value.items():
            if isinstance(k, str):
                out.append(k)
            _texts_in(v, out)
    elif isinstance(value, (list, tuple)):
        for v in value:
            _texts_in(v, out)


def _is_date_text(value: str) -> bool:
    import datetime as _dt
    try:
        _dt.date.fromisoformat(value.strip()[:10])
        return True
    except ValueError:
        return False


def check_field_shapes(entity: str, fields: dict, before: Optional[dict]) -> dict:
    """See the note above. Returns the fields to save (unknown names
    dropped); raises a 422 with a plain message for a value that does not
    fit its field. With no stored record (`before` None) the fields are
    returned as they are and the caller answers "not found"."""
    from models import LONG_TEXT_MAX
    from services.validation_messages import field_label, plain_validation_message
    if before is None:
        return dict(fields)
    out: dict = {}
    problems: list[str] = []

    def refuse(typ: str, key: str, **ctx):
        text = plain_validation_message({"type": typ, "loc": ("body", key), "ctx": ctx})
        if text not in problems:
            problems.append(text)

    extras = _WEBSITE_FIELDS.get(entity, {})
    for key, value in fields.items():
        found = _model_field(entity, key)
        if found is not None:
            kind = _kind_of(found[2].annotation)
            # Some forms keep dates as text ("delivery_date: str"): a field
            # named as a date still has to hold one.
            if kind == "text" and (key == "date" or key.endswith("_date")):
                kind = "date"
        elif key in extras:
            kind = extras[key]
        elif key in _ALWAYS_EDITABLE:
            kind = "any" if key in ("is_deleted",) else "text"
        elif key.endswith(_SYSTEM_NAME_ENDINGS) or key not in before:
            # Made-up or server-kept field: dropped quietly.
            continue
        else:
            # A field the forms don't list but the record has: goes by the
            # value already stored.
            kind = "any" if _stored_kind(before.get(key)) != "scalar" else "scalar"
        out[key] = value
        if value == before.get(key):
            continue  # sent back unchanged: never refused
        if value is None or (isinstance(value, str) and not value.strip()):
            if key not in _MAY_EMPTY and _required_in_create(entity, key) \
                    and before.get(key) not in (None, ""):
                refuse("missing", key)
            continue
        if isinstance(value, (dict, list)):
            if kind in ("text", "date", "number", "bool", "scalar"):
                refuse({"text": "string_type", "date": "date_type",
                        "number": "float_type", "bool": "bool_type"}.get(kind, "string_type"),
                       key)
                continue
            if kind == "list" and not isinstance(value, list):
                refuse("list_type", key)
                continue
            if kind == "object" and not isinstance(value, dict):
                refuse("dict_type", key)
                continue
            texts: list[str] = []
            _texts_in(value, texts)
            if any(len(t) > LONG_TEXT_MAX for t in texts):
                refuse("string_too_long", key, max_length=LONG_TEXT_MAX)
                continue
            if sum(len(t) for t in texts) > LIST_TEXT_TOTAL_MAX:
                problems.append(
                    f"The {field_label(key).lower()} holds too much text "
                    f"(at most {LIST_TEXT_TOTAL_MAX:,} characters in all).")
                continue
            if kind == "list" and found is not None and \
                    _list_item_kind(found[2].annotation) == "text" and \
                    not all(isinstance(v, str) for v in value):
                refuse("list_type", key)
            continue
        # A single value (text, number, yes / no).
        if kind == "list":
            refuse("list_type", key)
        elif kind == "object":
            refuse("dict_type", key)
        elif kind == "date" and (not isinstance(value, str) or not _is_date_text(value)):
            refuse("date_type", key)
    if problems:
        raise InvalidNumberError(" ".join(
            p if p.endswith((".", "?", "!")) else p + "." for p in problems))
    return out
