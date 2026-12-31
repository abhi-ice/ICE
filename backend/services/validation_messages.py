"""The one-line `detail` of a 422 from request validation (server.py).

Regression 12/30/2026: messages name fields the way a site user knows them
("Amount", "High temperature"), not by their stored names ("Amount usd",
"Weather temp high f"), and limits read plainly ("Delay days can't be
negative.", "Amount can be at most $10,000,000,000."). The generic edit and
the assistant's edit tool use the same wording (services/generic_edit_rules.py).
"""
from __future__ import annotations

import re

# Plain names for stored field names that don't read well on their own.
# Anything not listed is worded from the stored name (see field_label).
FIELD_LABELS = {
    "amount_usd": "Amount",
    "time_extension_days": "Time extension",
    "delay_days": "Delay days",
    "weather_temp_high_f": "High temperature",
    "weather_temp_low_f": "Low temperature",
    "weather_precipitation_in": "Rain",
    "weather_wind_mph": "Wind",
    "weather_conditions": "Weather",
    "noise_complaints_count": "Noise complaints",
    "dust_violations_count": "Dust violations",
    "contract_value_usd": "Contract value",
    "contract_days": "Contract days",
    "hourly_burdened_cost": "Hourly cost",
    "hourly_rate": "Hourly rate",
    "daily_rate": "Daily rate",
    "monthly_rate": "Monthly rate",
    "base_rate_usd": "Base rate",
    "prevailing_wage_rate_usd": "Prevailing wage rate",
    "bid_amount_usd": "Bid amount",
    "actual_cost_usd": "Actual cost",
    "cost_impact_estimated_usd": "Estimated cost impact",
    "time_impact_estimated_days": "Estimated time impact",
    "estimated_cost_impact": "Estimated cost impact",
    "actual_cost_impact": "Actual cost impact",
    "estimated_time_impact_days": "Estimated time impact",
    "actual_time_impact_days": "Actual time impact",
    "rework_duration_days": "Rework days",
    "rework_actual_days": "Actual rework days",
    "target_size": "Crew size",
    "default_headcount": "Usual number of workers",
    "headcount": "Workers",
    "hours_per_person": "Hours",
    "crew_count": "Workers",
    "hours_worked": "Hours worked",
    "delay_minutes": "Delay minutes",
    "weather_impact_minutes": "Weather minutes",
    "production_impact_hours": "Lost production hours",
    "pct_complete": "Percent complete",
    "pct_complete_start_of_day": "Start-of-day percent complete",
    "pct_complete_end_of_day": "End-of-day percent complete",
    "submittal_review_sla_days": "Submittal review days",
    "crit_tf_threshold": "Critical float limit",
    "floor_height_ft": "Floor height (feet)",
    "elevation_z_ft": "Elevation (feet)",
    "gross_area_sqft": "Area (square feet)",
    "area_sqft": "Area (square feet)",
    "project_id": "Project",
    "daily_report_id": "Daily report",
    "parent_daily_report_id": "Daily report",
    "schedule_activity_id": "Activity",
    "location_id": "Location",
    "report_date": "Report date",
    "po_number": "Purchase order number",
    "no_work_note": "No work day note",
    "resolved_note": "Resolution note",
    "closed_note": "Closing note",
    "topic_other_description": "Other topic description",
    "constraint_other_description": "Constraint description",
    "detail_text": "Details",
    "response_text": "Answer",
    "address_line1": "Address",
    "address_line2": "Second address line",
    # Regression 12/31/2026 round 5: list and pick-list fields of the
    # generic edit, named the way the pages show them.
    "linked_task_ids": "Linked tasks",
    "spec_section_refs": "Specification sections",
    "drawing_refs": "Drawing references",
    "photo_urls": "Photos",
    "per_task_impacts": "Impact on each activity",
    "is_supplement": "Late entry",
    "photo_class": "Photo type",
    "event_type": "Event type",
    "reason_category": "Reason",
    "trade_code": "Trade",
    "employment_type": "Employment type",
    "location_type": "Location type",
    "is_required_for_trades": "Required for trades",
    "validity_period_months": "Validity period (months)",
}

# Fields that hold dollars: their limits are shown with a "$".
MONEY_FIELDS = frozenset({
    "amount_usd", "contract_value_usd", "hourly_burdened_cost", "hourly_rate",
    "daily_rate", "monthly_rate", "base_rate_usd", "prevailing_wage_rate_usd",
    "bid_amount_usd", "actual_cost_usd", "cost_impact_estimated_usd",
    "estimated_cost_impact", "actual_cost_impact",
})

# Stored-name endings that are only units; dropped from the plain name.
_UNIT_SUFFIXES = ("_usd", "_id", "_f", "_in", "_mph", "_count", "_sqft", "_ft")
# Short forms that should be spelled out.
_WORDS = {"qc": "quality", "rfi": "request for information", "pct": "percent",
          "sla": "review", "po": "purchase order", "tf": "float",
          "dr": "daily report", "wi": "field issue", "co": "change order",
          "qty": "quantity", "num": "number", "spec": "specification",
          "refs": "references", "ref": "reference"}


def _field_name(loc) -> str:
    names = [str(p) for p in (loc or ()) if p not in ("body", "query", "path")
             and not isinstance(p, int)]
    return names[-1] if names else ""


def field_label(name_or_loc) -> str:
    """Plain name for a field: "amount_usd" (or ("body", "amount_usd")) ->
    "Amount"; an unlisted name is worded from the stored name without its
    unit ending ("procurement_lead_time_days" -> "Procurement lead time days")."""
    name = name_or_loc if isinstance(name_or_loc, str) else _field_name(name_or_loc)
    if not name:
        return "This entry"
    if name in FIELD_LABELS:
        return FIELD_LABELS[name]
    base = name
    # A list of ids reads as the things listed ("linked_task_ids" ->
    # "Linked tasks"), a yes / no flag without its "is" ("is_milestone" ->
    # "Milestone"). Regression 12/31/2026 round 5.
    if base.endswith("_ids") and len(base) > 4:
        base = base[:-4]
        base = base[:-1] + "ies" if base.endswith("y") and base[-2:-1] not in "aeiou" \
            else base + "s"
    if base.startswith("is_") and len(base) > 3:
        base = base[3:]
    for suffix in _UNIT_SUFFIXES:
        if base.endswith(suffix) and len(base) > len(suffix):
            base = base[: -len(suffix)]
            break
    # A number stuck to a word reads as its own word ("line1" -> "line 1").
    spaced = re.sub(r"(?<=[A-Za-z])(?=\d)|(?<=\d)(?=[A-Za-z])", " ", base.replace("_", " "))
    words = " ".join(_WORDS.get(w.lower(), w) for w in spaced.split())
    return (words[:1].upper() + words[1:]) if words else "This entry"


def format_limit(value, *, money: bool = False) -> str:
    """10000000000 -> "10,000,000,000" ("$10,000,000,000" for money);
    0.0 -> "0"; 2.5 -> "2.5"; negative money -> "-$5"."""
    try:
        num = float(value)
    except (TypeError, ValueError):
        return str(value)
    neg = num < 0
    num = abs(num)
    text = f"{int(num):,}" if num == int(num) else f"{num:,.2f}".rstrip("0").rstrip(".")
    if money:
        text = "$" + text
    return ("-" + text) if neg else text


def is_plural(label: str) -> bool:
    """"Notes", "Linked tasks", "Specification sections" read as plural;
    "Address", "Status", "Basis" do not."""
    low = (label or "").strip().lower()
    return low.endswith("s") and not low.endswith(("ss", "us", "is"))


def choices_text(choices) -> str:
    """("minor", "in_progress", "major") -> "minor, in progress or major"."""
    words = [str(c).replace("_", " ") for c in choices]
    if len(words) <= 1:
        return "".join(words)
    return ", ".join(words[:-1]) + " or " + words[-1]


def choices_message(label: str, choices=None) -> str:
    """"Severity must be one of: minor, moderate, major or critical." A long
    list is not spelled out ("Trade: pick one of the listed choices.")."""
    choices = [c for c in (choices or ()) if isinstance(c, str)]
    if choices and len(choices) <= 8:
        return f"{label} must be one of: {choices_text(choices)}."
    return f"{label}: pick one of the listed choices."


EMAIL_NOT_VALID = "That email address doesn't look right. Check it and try again."


def _too_long(label: str, limit) -> str:
    """"The notes are too long (at most 20,000 characters)." (12/10/2026;
    plural names and thousands separators 12/31/2026)."""
    verb = "are" if is_plural(label) else "is"
    text = f"The {label} {verb} too long"
    if limit is None:
        return text + "."
    return text + f" (at most {format_limit(limit)} characters)."


def plain_validation_message(e: dict) -> str:
    """One validation error as a sentence a site user can read
    (2026-11-30; field names and limits made plain 12/30/2026). A message
    our own checks wrote (pydantic "value_error" or "plain_message") is
    shown as written; common built-in errors are reworded; anything else is
    "<plain field name>: this value isn't accepted"."""
    typ = str(e.get("type") or "")
    msg = str(e.get("msg") or "invalid")
    ctx = e.get("ctx") or {}
    name = _field_name(e.get("loc"))
    label = field_label(name)
    money = name in MONEY_FIELDS
    if typ == "plain_message":
        return msg
    if typ.startswith("value_error") or typ == "assertion_error":
        for prefix in ("Value error, ", "Assertion failed, "):
            if msg.startswith(prefix):
                msg = msg[len(prefix):]
        # The email checker's own wording ("value is not a valid email
        # address: The part after the @-sign ...") is not for site users
        # (regression 12/31/2026 round 5).
        if msg.startswith("value is not a valid email address"):
            return EMAIL_NOT_VALID
        if msg.startswith("value is not a valid"):
            return f"{label} doesn't look right. Check it and try again."
        return msg
    if typ == "missing":
        return f"{label} is required."
    if typ == "extra_forbidden":
        return f"{label} can't be saved here."
    if typ == "greater_than_equal" and "ge" in ctx:
        try:
            if float(ctx["ge"]) == 0:
                return f"{label} can't be negative."
        except (TypeError, ValueError):
            pass
        return f"{label} can't be less than {format_limit(ctx['ge'], money=money)}."
    if typ == "greater_than" and "gt" in ctx:
        return f"{label} must be more than {format_limit(ctx['gt'], money=money)}."
    if typ == "less_than_equal" and "le" in ctx:
        return f"{label} can be at most {format_limit(ctx['le'], money=money)}."
    if typ == "less_than" and "lt" in ctx:
        return f"{label} must be less than {format_limit(ctx['lt'], money=money)}."
    if typ == "string_too_short" and "min_length" in ctx:
        return f"{label} is too short (at least {ctx['min_length']} characters)."
    if typ == "string_too_long":
        return _too_long(label.lower() if name else "text", ctx.get("max_length"))
    if typ == "too_short" and "min_length" in ctx:
        return f"{label}: pick at least {ctx['min_length']}."
    if typ == "too_long" and "max_length" in ctx:
        return f"{label}: pick at most {ctx['max_length']}."
    if typ in ("date_from_datetime_parsing", "date_parsing", "date_type",
               "date_from_datetime_inexact"):
        return f"{label} must be a valid date (MM/DD/YYYY)."
    if typ in ("datetime_parsing", "datetime_from_date_parsing", "datetime_type",
               "time_parsing", "time_type"):
        return f"{label} must be a valid date and time."
    if typ in ("url_parsing", "url_type", "url_scheme"):
        return f"{label} must be a web address."
    if typ in ("uuid_parsing", "uuid_type"):
        return f"{label} isn't a valid id. Reload the page and try again."
    if typ == "int_from_float":
        if name.endswith("_days"):
            return f"{label} must be a whole number of days."
        return f"{label} must be a whole number."
    if typ in ("finite_number", "float_parsing", "int_parsing", "float_type",
               "int_type", "int_parsing_size"):
        return f"{label} must be a number."
    if typ in ("bool_parsing", "bool_type"):
        return f"{label} must be yes or no."
    if typ == "string_type":
        return f"{label} must be text."
    if typ in ("literal_error", "enum"):
        # ctx "expected" reads "'minor', 'moderate' or 'major'".
        found = re.findall(r"'([^']*)'", str(ctx.get("expected") or ""))
        return choices_message(label, ctx.get("choices") or found)
    if typ in ("list_type", "dict_type", "model_type", "model_attributes_type"):
        verb = "aren't" if is_plural(label) else "isn't"
        return f"{label} {verb} in the expected form. Reload the page and try again."
    return f"{label} can't be saved as entered. Check it and try again."


def validation_detail(errors) -> str:
    """Join validation errors into one message. Checks that already word
    their message for the user (type "plain_message", e.g. crew workers and
    hours, 12/09/2026) are shown as is; a field the server does not accept
    (usually an older copy of the app still open after a release) asks for a
    reload; anything else is worded by plain_validation_message."""
    msgs: list[str] = []
    for e in errors or ():
        loc = e.get("loc") or ()
        etype = e.get("type")
        if etype == "plain_message":
            text = e.get("msg") or "invalid"
        elif etype == "extra_forbidden":
            text = ("This screen sent information the server does not "
                    f"accept ({field_label(loc).lower()}). Reload the page to get "
                    "the latest version of the app, then try again.")
        elif etype == "string_too_long":
            # 12/10/2026: plain wording for text past its limit.
            limit = (e.get("ctx") or {}).get("max_length")
            name = field_label(loc).lower() if _field_name(loc) else "text"
            text = _too_long(name, limit)
        else:
            text = plain_validation_message(e)
        if text not in msgs:
            msgs.append(text)
    return "; ".join(msgs) if msgs else "Validation failed"
