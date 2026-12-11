"""Feature Client DR Template Export (2026-05-20) -- AI-powered
semantic cell mapping for the client DR template export.

Replaces the prior keyword-scanning heuristic engine. The new pipeline:

  1. Use openpyxl to READ the structure of the uploaded xlsx template
     -- every non-empty cell on every worksheet, with its A1 address,
     row/column index, text, and whether the cell is a formula.
  2. Build a compact, structured snapshot of the Daily Report payload
     (project header, date, weather, signer, activities, crew
     presence, delays, notes).
  3. Send both to Claude (services.ai_models.claude_model()) via the same
     services.anthropic_compat LlmChat used by every other AI feature
     in this codebase (services/ai_agents.py). The model returns a
     JSON object shaped:
         {"<sheet_name>": {"<cell_address>": <value>, ...}, ...}
     telling us exactly which cells should receive which values, based
     on SEMANTIC meaning (e.g. "GC" -> contractor_name) rather than
     literal label matching.
  4. Parse the JSON, then write the values back into the workbook with
     openpyxl. Cell-level guards:
        - Formula cells (data_type == 'f') are NEVER overwritten.
        - Formatting / font / borders / merges / column widths are
          left untouched (we only set cell.value), except that rows
          grow and long text wraps so it shows in full.
        - The workbook is round-tripped through BytesIO -- no disk I/O.

If the AI call fails the engine raises DrTemplateExportError. The
caller surfaces this as an HTTP 502 with a clear message; we never
fall back to the prior heuristic engine (per spec).
"""
from __future__ import annotations

import json
import logging
import os
import re
from datetime import datetime, date as date_cls, timezone
from io import BytesIO
from typing import Any, Optional

log = logging.getLogger(__name__)

from services.anthropic_compat import LlmChat, UserMessage
from services.ai_models import claude_model
from services.llm_keys import llm_api_key
from database import get_db
from models import gen_id, utc_now
from services.no_work_day import no_work_heading


MODEL_PROVIDER = "anthropic"
# The model at start-up, kept for old imports. Calls ask claude_model() each time.
MODEL_NAME = claude_model()


class DrTemplateExportError(RuntimeError):
    """Raised when the AI mapping call fails. The router catches this
    and returns a 502 with the message attached -- we DO NOT fall back
    to the legacy heuristic engine."""


def _key() -> str:
    # ANTHROPIC_API_KEY first, then EMERGENT_LLM_KEY (see services/llm_keys.py).
    return llm_api_key() or ""


def _new_chat(session_id: str, system_message: str) -> LlmChat:
    """Same _new_chat shape as services/ai_agents.py so the export
    uses the same Claude client and key order.

    Medium effort: mapping a client's form needs care, but the default
    (high) is slow. A long form produces long JSON, and the model's
    thinking counts against the same cap, hence 16000 tokens."""
    return LlmChat(
        api_key=_key(),
        session_id=session_id,
        system_message=system_message,
    ).with_model(MODEL_PROVIDER, claude_model()).with_effort("medium").with_max_tokens(16000)


async def _track_usage(tenant_id: str, request_id: str, latency_ms: int, ok: bool,
                       feature: str = "dr_template_export"):
    """Mirrors ai_agents._track_usage. Best-effort -- a write failure
    here must not block the export response."""
    try:
        db = get_db()
        await db.ai_usage_tracking.insert_one({
            "id": gen_id(),
            "tenant_id": tenant_id,
            "request_id": request_id,
            "service": MODEL_PROVIDER,
            "model": claude_model(),
            "feature": feature,
            "latency_ms": latency_ms,
            "ok": ok,
            "created_at": utc_now().isoformat(),
        })
    except Exception:
        pass


# ---- JSON-object parser (analogous to ai_agents._parse_json_array) ----
def _parse_json_object(text: str) -> dict:
    """Strip optional code fences, locate the outer { ... }, json.loads.
    Returns {} if parsing fails -- the caller treats that as a hard
    failure (raises DrTemplateExportError)."""
    if not text:
        return {}
    cleaned = re.sub(
        r"^```(?:json)?\s*|\s*```$",
        "",
        text.strip(),
        flags=re.IGNORECASE | re.MULTILINE,
    )
    start = cleaned.find("{")
    end = cleaned.rfind("}")
    if start == -1 or end == -1 or end <= start:
        return {}
    try:
        obj = json.loads(cleaned[start:end + 1])
        if isinstance(obj, dict):
            return obj
    except Exception:
        pass
    return {}


# ---- Date helpers (preserved from prior engine) -----------------------
def _format_date_mmddyyyy(d) -> str:
    if not d:
        return ""
    if isinstance(d, (datetime, date_cls)):
        return d.strftime("%m/%d/%Y")
    s = str(d)[:10]
    try:
        return date_cls.fromisoformat(s).strftime("%m/%d/%Y")
    except Exception:
        return s


def _day_of_week(d) -> str:
    if not d:
        return ""
    if isinstance(d, (datetime, date_cls)):
        return d.strftime("%A")
    try:
        return date_cls.fromisoformat(str(d)[:10]).strftime("%A")
    except Exception:
        return ""


def _is_writable(cell) -> bool:
    """Never overwrite a formula cell."""
    return getattr(cell, "data_type", None) != "f"


_ILLEGAL_XLSX_CHARS = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f]")


def _cell_safe(value):
    """A value Excel can hold: lists become lines, other objects text, and
    control characters (pasted or dictated notes) are dropped -- openpyxl
    refuses them and one bad cell must not fail the whole export."""
    if isinstance(value, (list, tuple)):
        value = "\n".join(str(v) for v in value if v is not None)
    elif isinstance(value, dict):
        value = json.dumps(value, default=str)
    if isinstance(value, str):
        value = _ILLEGAL_XLSX_CHARS.sub("", value)
    return value


_EXCEL_MAX_ROW_HEIGHT = 409
_MIN_CHARS_PER_LINE = 6
_MAX_STACKED_LINES = 12


def _right_edge(ws) -> int:
    """The form's last column: its print area, else its last used column."""
    from openpyxl.utils.cell import range_boundaries
    try:
        ends = (range_boundaries(a.split("!")[-1].replace("$", ""))[2]
                for a in str(ws.print_area or "").split(","))
        return max(end for end in ends if end)
    except (TypeError, ValueError):
        return ws.max_column or 1


def _fit_rows(ws, written) -> None:
    """Make long text the export wrote show in full, on any client's form
    (their rows are sized for one short line): wrap text that would otherwise
    be cut off, and grow the row. Estimates lines from the box width, erring a
    line over since clipped text is worse than a spare line; only ever grows a
    row, never shrinks one."""
    import math
    from copy import copy
    default_w = ws.sheet_format.defaultColWidth or 8.43
    default_h = ws.sheet_format.defaultRowHeight or 15
    # Read widths without touching column_dimensions[...] -- indexing it
    # creates entries, which would be saved into the client's file. One
    # entry can cover several columns (min..max).
    widths: dict[int, Optional[float]] = {}
    hidden: set[int] = set()
    for dim in list(ws.column_dimensions.values()):
        for c in range(dim.min or 0, (dim.max or 0) + 1):
            widths[c] = dim.width if dim.customWidth else None
            if dim.hidden:
                hidden.add(c)

    def visible_width(c0: int, c1: int) -> float:
        return sum((widths.get(c) or default_w) for c in range(c0, c1 + 1) if c not in hidden)

    boxes = {(rng.min_row, rng.min_col): rng for rng in ws.merged_cells.ranges}

    def takes_run_on(row: int, col: int) -> bool:
        # _cells: ws.cell() would save a stray cell into the client's file.
        other = ws._cells.get((row, col))
        return (row, col) not in boxes and (other is None or (
            other.value is None and type(other).__name__ != "MergedCell"))

    edge = _right_edge(ws)
    need_by_row: dict[int, float] = {}
    auto_need: dict[int, float] = {}
    for cell in written:
        text = cell.value.strip() if isinstance(cell.value, str) else ""
        if not text:
            continue
        box = boxes.get((cell.row, cell.column))
        c0, c1 = (box.min_col, box.max_col) if box else (cell.column, cell.column)
        r0, r1 = (box.min_row, box.max_row) if box else (cell.row, cell.row)
        width = visible_width(c0, c1)
        size = float(cell.font.sz or 11)
        # Column width counts '0' digits at 11pt; capitals run about 30% wider.
        parts = [sum(1.3 if ch.isupper() else 1 for ch in part) * 1.08 for part in text.split("\n")]
        per_line = max(1, int(width * 11 / size))
        if per_line < _MIN_CHARS_PER_LINE:
            continue  # a hidden column or thin spacer: no height makes it readable
        lines = sum(max(1, math.ceil(part / per_line)) for part in parts)
        if lines <= 1:
            continue  # one line already fits the template's own row
        if not cell.alignment.wrap_text:
            if not box:
                # Left-aligned text runs on over empty cells beside it, up to
                # the next filled cell, box or the form's edge; line breaks
                # only show when wrapped.
                stop = c1 + 1
                if cell.alignment.horizontal in (None, "general", "left"):
                    while stop <= edge and takes_run_on(cell.row, stop):
                        stop += 1
                room = visible_width(c0, stop - 1) * 11 / size
                # Near enough: parts runs wide for safety, and a short value a
                # little over must not turn one row into seven.
                if len(parts) == 1 and (parts[0] <= room * 1.3 or (
                        stop > c1 + 1 and lines > _MAX_STACKED_LINES)):
                    continue  # it fits, or it's a narrow cell with free space,
                    # where a tall thin stack of one long line is worse
            alignment = copy(cell.alignment)
            alignment.wrap_text = True
            cell.alignment = alignment
        rows = [r for r in range(r0, r1 + 1)
                if not (r in ws.row_dimensions and ws.row_dimensions[r].hidden)]
        heights = {r: (ws.row_dimensions[r].height if r in ws.row_dimensions else None)
                   for r in rows}
        # 1.33: Calibri 11 prints at 14.55pt a line, Arial 12 at 15.
        needed = lines * size * 1.33
        if not box and heights.get(cell.row, 0) is None:
            # Excel fits an automatic row to wrapped text itself, unless a box
            # on the same row gives it a set height below.
            auto_need[cell.row] = max(auto_need.get(cell.row, 0), needed)
            continue
        extra = needed - sum((h or default_h) for h in heights.values())
        for r in reversed(rows):  # the last row first, others past Excel's limit
            if extra <= 0:
                break
            have = heights[r] or default_h
            grow = min(extra, _EXCEL_MAX_ROW_HEIGHT - have)
            need_by_row[r] = max(need_by_row.get(r, 0), have + grow)
            extra -= grow
    for r, h in need_by_row.items():
        ws.row_dimensions[r].height = min(round(max(h, auto_need.get(r, 0)), 1),
                                          _EXCEL_MAX_ROW_HEIGHT)


# ---- Template snapshot -----------------------------------------------
def _extract_template_snapshot(wb) -> dict:
    """Walk every worksheet and capture every non-empty cell as
    {address, row, col, value, is_formula}. The AI uses this list to
    locate label cells and infer where the empty value cell sits."""
    sheets: dict[str, dict] = {}
    for ws in wb.worksheets:
        cells: list[dict] = []
        # Only the cells that exist, in row order: iter_rows would walk the
        # whole rectangle up to the farthest used cell.
        stored = getattr(ws, "_cells", None)
        if stored is not None:
            ordered = [stored[k] for k in sorted(stored)]
        else:
            ordered = [c for row in ws.iter_rows() for c in row]
        for cell in ordered[:20000]:
            if cell is not None:
                if cell.value is None:
                    continue
                v = cell.value
                if isinstance(v, str) and not v.strip():
                    continue
                # Truncate huge values so we don't blow the context.
                if isinstance(v, str) and len(v) > 200:
                    v = v[:200] + "..."
                cells.append({
                    "address": cell.coordinate,
                    "row": cell.row,
                    "col": cell.column,
                    "value": v,
                    "is_formula": cell.data_type == "f",
                })
        sheets[ws.title] = {
            "max_row": ws.max_row or 0,
            "max_col": ws.max_column or 0,
            "non_empty_cells": cells,
            # The form's boxes. A blank template has no sample data, so
            # without these the model cannot tell a two-row header from
            # the first data row, or find an unlabeled value box.
            "merged_ranges": sorted(
                (str(r) for r in ws.merged_cells.ranges),
                key=lambda a: (int(re.sub(r"\D", " ", a).split()[0]), a))[:300],
        }
    return sheets



# ---- Crew table growth ------------------------------------------------
# A blank client form has a fixed number of crew rows (often 4 to 6). When the
# day had more companies than that, the last ones were dropped (12/11/2026).
# Before the AI sees the form, add rows to the crew table so every company
# fits. Only an EMPTY table of identical boxes under a crew/worker header is
# grown; anything else in the form is left exactly as it is.
_CREW_HEADER_WORDS = ("worker", "crew", "contractor", "company", "manpower", "trade",
                      "subcontractor", "labor", "men")
_MAX_CREW_ROWS = 60


def _row_signature(ws, row: int):
    return tuple(sorted((r.min_col, r.max_col) for r in ws.merged_cells.ranges
                        if r.min_row == row and r.max_row == row))


def _row_is_empty(ws, row: int, max_col: int) -> bool:
    for col in range(1, max_col + 1):
        v = ws.cell(row=row, column=col).value
        if v is not None and str(v).strip():
            return False
    return True


def _find_crew_table(ws):
    """(first_row, last_row) of the empty crew table, or None."""
    max_row = min(ws.max_row or 0, 400)
    max_col = min(ws.max_column or 0, 60)
    row = 1
    while row <= max_row:
        sig = _row_signature(ws, row)
        if not sig or not _row_is_empty(ws, row, max_col):
            row += 1
            continue
        end = row
        while (end + 1 <= max_row and _row_signature(ws, end + 1) == sig
               and _row_is_empty(ws, end + 1, max_col)):
            end += 1
        if end - row + 1 >= 3:
            # Rows of the same table above that hold sample data belong to it.
            # (The header row itself often has the same boxes; it stops here.)
            def _is_header(r):
                text = " ".join(str(ws.cell(row=r, column=c).value or "")
                                for c in range(1, max_col + 1)).lower()
                return any(w in text for w in _CREW_HEADER_WORDS)
            while row - 1 >= 1 and _row_signature(ws, row - 1) == sig and not _is_header(row - 1):
                row -= 1
            header = " ".join(
                str(ws.cell(row=r, column=c).value or "")
                for r in range(max(1, row - 2), row)
                for c in range(1, max_col + 1)).lower()
            if any(w in header for w in _CREW_HEADER_WORDS):
                return row, end
        row = end + 1
    return None


def _grow_crew_table(wb, needed_rows: int) -> None:
    from copy import copy
    from openpyxl.worksheet.cell_range import CellRange
    if not needed_rows or needed_rows > _MAX_CREW_ROWS:
        return
    for ws in wb.worksheets:
        found = _find_crew_table(ws)
        if not found:
            continue
        first, last = found
        have = last - first + 1
        if needed_rows <= have:
            return
        extra = needed_rows - have
        at = last + 1
        max_col = ws.max_column or 1
        # openpyxl moves cell values and styles but not boxes or row heights.
        below = [CellRange(str(r)) for r in list(ws.merged_cells.ranges) if r.min_row >= at]
        for r in below:
            ws.unmerge_cells(str(r))
        heights = {r: ws.row_dimensions[r].height for r in range(at, (ws.max_row or at) + 1)}
        ws.insert_rows(at, extra)
        for r in sorted(heights, reverse=True):
            ws.row_dimensions[r + extra].height = heights[r]
        for r in below:
            r.shift(row_shift=extra)
            ws.merge_cells(r.coord)
        sig = _row_signature(ws, last)
        for i in range(extra):
            new_row = at + i
            ws.row_dimensions[new_row].height = ws.row_dimensions[last].height
            for col in range(1, max_col + 1):
                src = ws.cell(row=last, column=col)
                dst = ws.cell(row=new_row, column=col)
                if src.has_style:
                    dst._style = copy(src._style)
            for c0, c1 in sig:
                ws.merge_cells(start_row=new_row, start_column=c0, end_row=new_row, end_column=c1)
        try:
            pa = ws.print_area
            if pa:
                import re as _re
                def _bump(m):
                    n = int(m.group(2))
                    return f"{m.group(1)}{n + extra if n >= at else n}"
                ws.print_area = _re.sub(r"(\$?[A-Z]+\$?)(\d+)", _bump,
                                        pa if isinstance(pa, str) else ",".join(pa))
        except Exception:
            pass
        return


# ---- DR data snapshot ------------------------------------------------
# Coordination events are the whole project contact log. A client's form only
# gets real visits and meetings: never phone calls, emails, internal notes,
# money or talk with our own subs. Spoken ones carry none of these fields, so
# the prompt tells the AI to skip those by their wording.
_ON_SITE_CHANNELS = {None, "in_person", "meeting"}
_NOT_FOR_THE_CLIENT = {"payment", "sub_coordination"}


def _is_site_visit(e: dict) -> bool:
    return (e.get("channel") in _ON_SITE_CHANNELS and e.get("direction") != "internal"
            and e.get("topic") not in _NOT_FOR_THE_CLIENT)


def _delivery_status(d: dict, daily_report_id) -> Optional[str]:
    """A delivery typed into a day's report ("What was delivered") has arrived,
    but stays "scheduled": nothing on those forms sets a status. Spoken and
    project-level ones really can be expected loads."""
    status = d.get("status")
    if (status == "scheduled" and daily_report_id and d.get("source") != "voice_intake"
            and d.get("daily_report_id") == daily_report_id):
        return "received"
    return status


def _delivered_on(d: dict, report_date) -> bool:
    """Not cancelled, and not moved to another day (a re-dated delivery keeps
    the daily_report_id of the report it was logged on)."""
    moved_to = d.get("delivery_date")
    return d.get("status") != "cancelled" and (
        not moved_to or str(moved_to)[:10] == str(report_date)[:10])


def _build_dr_snapshot(
    *,
    dr: dict,
    project: dict,
    activities: list[dict],
    presence: list[dict],
    delays: list[dict],
    signer_name: str,
    site_log: Optional[dict] = None,
) -> dict:
    """Compact structured payload the AI consumes. Strips internal-only
    fields (tenant_id, audit hashes, _id, etc.) and renames a few keys
    so the AI doesn't have to learn our internal vocabulary."""
    p = project or {}
    dr = dr or {}

    def _act(a: dict) -> dict:
        return {
            "trade_code": a.get("trade_code"),
            "activity_code": a.get("activity_code"),
            "description": a.get("activity_description"),
            "headcount": a.get("crew_count"),
            "hours_worked": a.get("hours_worked"),
            "pct_complete_start": a.get("pct_complete_start_of_day"),
            "pct_complete_end": a.get("pct_complete_end_of_day"),
            "delay_minutes": a.get("delay_minutes"),
            "notes": a.get("notes"),
        }

    def _pres(p_row: dict) -> dict:
        from services.crew_hours import (
            crew_headcount, crew_hours_breakdown, crew_total_hours, has_mixed_hours,
        )
        out = {
            "trade": p_row.get("trade"),
            "company": p_row.get("company_name") or p_row.get("sub_name"),
            "headcount": crew_headcount(p_row),
            "hours_per_person": p_row.get("hours_per_person") or 0,
            "total_hours": crew_total_hours(p_row),
            "worker_names": p_row.get("worker_names") or [],
        }
        # Workers who worked different hours (12/09/2026): the rows, so a
        # form with an hours-per-person column is not given a made-up average.
        if has_mixed_hours(p_row):
            out["hours_breakdown"] = crew_hours_breakdown(p_row)
            out["hour_groups"] = p_row.get("hour_groups")
        return out

    # Worker totals per company, added up by the program (12/11/2026): the
    # AI was counting the crew rows itself and dropped identical-looking
    # rows (four 1-worker carpentry crews plus a fireproofing crew came out
    # as "4 men" instead of 5).
    crew_rows = [_pres(pr) for pr in (presence or [])]
    by_company: dict = {}
    for row in crew_rows:
        name = (row.get("company") or row.get("trade") or "Crew").strip() or "Crew"
        agg = by_company.setdefault(name, {"company": name, "headcount": 0, "total_hours": 0.0,
                                           "trades": [], "crew_rows": 0})
        agg["headcount"] += int(row.get("headcount") or 0)
        agg["total_hours"] = round(agg["total_hours"] + float(row.get("total_hours") or 0), 2)
        agg["crew_rows"] += 1
        if row.get("trade") and row["trade"] not in agg["trades"]:
            agg["trades"].append(row["trade"])
    company_totals = list(by_company.values())
    crew_totals = {
        "headcount": sum(c["headcount"] for c in company_totals),
        "total_hours": round(sum(c["total_hours"] for c in company_totals), 2),
    }

    def _precip_text(v) -> Optional[str]:
        try:
            return f"{float(v):.2f} in"
        except (TypeError, ValueError):
            return None

    log = site_log or {}

    def _event(e: dict) -> dict:
        # Voice intake stores with_party / description instead.
        return {
            "who": e.get("other_party_name") or e.get("with_party"),
            "organization": e.get("other_party_org"),
            "role": e.get("other_party_role"),
            "summary": e.get("summary") or e.get("description"),
        }

    def _delay(d_row: dict) -> dict:
        return {
            "reason": d_row.get("delay_reason") or d_row.get("category"),
            "minutes_lost": d_row.get("minutes_lost"),
            "description": d_row.get("description"),
            "linked_activity_codes": d_row.get("affected_activity_codes"),
        }

    return {
        # The five core formal-header fields are hoisted to top-level
        # so the AI can map them into a client template's header block
        # without traversing nested paths. The richer `project` block
        # below carries the secondary fields (address, owner, type).
        "project_name": p.get("name"),
        "client_name": p.get("client_name"),
        "station_id": p.get("station_id"),
        "contract_number": p.get("contract_number"),
        "contractor_name": p.get("contractor_name"),
        "signer_name": signer_name or "",
        "report_date": _format_date_mmddyyyy(dr.get("report_date")),
        "day_of_week": _day_of_week(dr.get("report_date")),
        "status": dr.get("status"),
        "is_no_work_day": bool(dr.get("is_no_work_day")),
        "no_work_reason": dr.get("no_work_reason"),
        "no_work_note": dr.get("no_work_note"),
        # "No work day — <reason>" for a no-work-day report, else None.
        "no_work_day_heading": no_work_heading(dr),
        "project": {
            "owner_name": p.get("owner_name"),
            "address_line1": p.get("address_line1"),
            "city": p.get("city"),
            "state": p.get("state"),
            "postal_code": p.get("postal_code"),
            "project_type": p.get("project_type"),
        },
        "weather": {
            "conditions": dr.get("weather_conditions"),
            "temp_high_f": dr.get("weather_temp_high_f"),
            "temp_low_f": dr.get("weather_temp_low_f"),
            "precipitation_in": (round(float(dr["weather_precipitation_in"]), 2)
                                 if isinstance(dr.get("weather_precipitation_in"), (int, float)) else
                                 dr.get("weather_precipitation_in")),
            "precipitation_text": _precip_text(dr.get("weather_precipitation_in")),
            "wind_speed_mph": dr.get("weather_wind_speed_mph"),
        },
        "activities": [_act(a) for a in (activities or [])],
        "crew_presence": crew_rows,
        "company_totals": company_totals,
        "crew_totals": crew_totals,
        "delays": [_delay(d) for d in (delays or [])],
        "site_events": [_event(e) for e in log.get("site_events") or [] if _is_site_visit(e)],
        "deliveries": [{"vendor": d.get("vendor") or d.get("supplier_name"),
                        "description": d.get("description"),
                        "po_number": d.get("po_number"),
                        "status": _delivery_status(d, dr.get("id"))}
                       for d in log.get("deliveries") or []
                       if _delivered_on(d, dr.get("report_date"))],
        "notes": dr.get("notes"),
    }


# ---- System prompt ---------------------------------------------------
SYSTEM_PROMPT = """You are a semantic data-mapping engine for federal-construction daily-report
exports inside ICE Schedule Ops.

You receive two structured payloads on every call:

1. TEMPLATE — a CLIENT'S blank daily-report xlsx template, given per worksheet as a list
   of every non-empty cell with:
      - address (Excel A1 notation, e.g. "B5")
      - row, col (1-indexed)
      - value (the text the cell currently holds — usually a LABEL like "Date:",
        "Contractor:", section headers, or table headers like "Trade", "Description",
        "Crew", "Hours")
      - is_formula (true means the cell holds a formula -- you MUST NOT target it)

2. DR DATA — our internal Daily Report payload (project header, date, weather, signer,
   list of work activities, crew presence rows, delays and logged issues, site events
   (visits, meetings, inspections), deliveries, notes).

YOUR JOB
--------
Produce a JSON object that maps Excel cell addresses to the values that should be
written there, so the filled template represents the same daily report in the
CLIENT'S own format. The key insight is that the client's template uses its own
labels and layout; you must map by MEANING, not by literal text.

You own the FULL end-to-end fill. The caller does NOT pre-clear the template; the
output xlsx is built by starting from the original template and then applying YOUR
mapping cell-by-cell. So for every cell you must decide one of three things:

    FILL       -- return { "<address>": <value> }
                  Write a new value into this cell. Use this for value cells where
                  you have new DR data. Also use this to REWRITE a cell that holds a
                  combined "Label: value" string (e.g. the template cell reads
                  "STATION - VA Medical center, Bronx NY" -- you must return the
                  whole string with the new station, like
                  "STATION - " + our station_id).

    BLANK      -- return { "<address>": null }
                  Clear this cell. Use this for value cells that hold STALE prefilled
                  data left over from the previous fill (e.g. last week's foreman
                  name, an old trade row in the manpower table, a "Sunny" weather
                  entry from a prior day). The user wants the template to look like
                  a fresh fill for THIS daily report.

    LEAVE ALONE -- omit the cell address entirely from your output
                  Do NOT include the cell. Use this for everything that should
                  survive verbatim from the original template:
                    - agency/department headings ("DEPARTMENT OF VETERANS AFFAIRS")
                    - boilerplate / Paperwork Reduction Act blocks
                    - section labels ("Weather:", "Temperature:", "NAME OF
                      CONTRACTOR", "Date", "Day of Week:")
                    - table header rows ("SKILLED WORKERS", "UNSKILLED",
                      "LOCATION AND DESCRIPTION OF WORK", "EQUIPMENT", "FORCE",
                      "DELIVERY OF MATERIALS:")
                    - summary labels ("TOTAL", "SATISFACTORY")
                    - any cell whose is_formula is true (formulas are PRESERVED)
                    - styling-only cells (logos, separators)

Output shape (only sheets where you have at least one FILL or BLANK):
    {
      "<sheet_name>": {
        "<cell_address>": <value-to-fill>   OR   null,
        ...
      },
      ...
    }

SEMANTIC MAPPING REFERENCE
--------------------------
Match cell labels to DR data by MEANING, not literal text. Common equivalents:
     "Owner" / "GC" / "Prime Contractor" / "General Contractor" / "Contractor" /
     "NAME OF CONTRACTOR"
        -> our contractor_name  (top-level)
     "Project No." / "Job No." / "Contract Number" / "Contract #" / "Project #"
        -> our contract_number  (top-level)
     "Client" / "Customer" / "End User" / "Agency"
        -> our client_name  (top-level)
     "Station" / "Facility" / "Site ID" / "Location Code" / "Bldg #"
        -> our station_id  (top-level)
     "Project Name" / "Project Title" / "Site"
        -> our project_name  (top-level)
     "Address" / "Site Address" / "Location"
        -> our project.address_line1 (+ project.city / project.state /
           project.postal_code as separate cells if the template lays
           them out individually)
     "Signed by" / "Submitted by" / "Foreman" / "Prepared by" / "Signature" /
     "SIGNATURE OF SUPERVISOR" / "Name"
        -> our signer_name
     "Date" / "Report Date" / "Day Of"
        -> our report_date (MM/DD/YYYY)
     "Day" / "Day of Week"
        -> our day_of_week (full weekday name like "Wednesday")
     "Weather" / "Conditions" / "Sky"
        -> our weather.conditions
     "Hi" / "High" / "Max Temp" / "Temp High"
        -> our weather.temp_high_f (number)
     "Lo" / "Low" / "Min Temp" / "Temp Low"
        -> our weather.temp_low_f (number)
     "Precip" / "Precipitation" / "Rainfall"
        -> our weather.precipitation_in (number)
     "Wind"
        -> our weather.wind_speed_mph (number)
     "Notes" / "Remarks" / "Comments" / "Description of Work" / "Daily Narrative"
        -> our notes (full string -- one cell, even if long)
     "Visitors" / "Site Visits" / "Inspections" / "Meetings"
        -> our site_events
     "Deliveries" / "Delivery of Materials" / "Materials Received"
        -> our deliveries
     "Status" / "Report Status"
        -> our status

CELL-ADDRESS PATTERNS
---------------------
- LABEL adjacent to a separate VALUE cell: target the value cell (cell to the right
  of, or directly below, the label). LEAVE the label cell alone.
- "Label: value" in ONE cell (e.g. "STATION - VA Medical center, Bronx NY",
  "Contract Number:  526-25-100", "SIGNATURE OF SUPERVISOR : Camil Cherbaka"):
  REWRITE that single cell preserving the label prefix and substituting our value.
- Activity / manpower / equipment / delays tables: detect the header row (e.g.
  "SKILLED WORKERS", "UNSKILLED", "LOCATION AND DESCRIPTION OF WORK"; or "Trade",
  "Description", "Crew", "Hours"; or "EQUIPMENT", "FORCE"), then FILL the rows
  below the header with our records, ONE record per row, mapped column-by-column
  by header label. BLANK any leftover prefilled rows in the table that our data
  doesn't reach (so an old row of last week's data is cleared rather than left
  behind). LEAVE the header row alone.
- If the template has a section we have NO data for (e.g. an equipment list and we
  have no equipment records), BLANK any stale prefilled data rows in that section
  but LEAVE the section header.

READING THE FORM'S BOXES (merged_ranges)
----------------------------------------
Each worksheet also lists merged_ranges -- the form's boxes. A template is often
completely blank, so use the boxes to find where values go:
- Write ONLY to the top-left cell of a merged box (e.g. "C14" for C14:E14); other
  cells inside a box are ignored.
- Where a value goes: if the cell directly BELOW a label is empty and not inside
  any box, the value goes there ("Date" in A8 -> A9, "Day of Week:" in A10 -> A11).
  Otherwise use the empty box or cell to the RIGHT on the same row ("Weather:" in
  A6 with box C6:F6 -> C6; "High" in C7 -> D7). Leave the label alone.
- Header lines the template already fills in (station, project title, contract
  number, contractor name) are the client's own wording for this project: LEAVE
  them exactly as they are. Fill a header item only where the template leaves it
  empty.
- A table header box that spans several rows (e.g. "SKILLED WORKERS" in C12:E13)
  ends at its bottom row; the data rows start on the next row (14). Never write data
  into a header's rows.
- Identical boxes repeated on consecutive rows (C14:E14, C15:E15, ... C18:E18) are
  the table's data rows. Use them top-down, one record per row; the row labelled
  "TOTAL" after them is the totals row.
- Unlabeled full-width boxes below the main tables (e.g. A22:K22, A23:K23,
  A24:K24) are remarks lines: fill them as described under VISITS, DELIVERIES AND
  REMARKS below, one sentence or item per line.

WORKER COUNTS (every form)
--------------------------
- company_totals already adds up every crew_presence row per company (headcount
  and total_hours), and crew_totals adds up the whole day. ALWAYS take worker counts
  and hours from company_totals / crew_totals. NEVER count or add crew_presence rows
  yourself: two rows that look the same are two separate crews, not a duplicate.
- A form with one row per company gets one row per entry in company_totals. Every
  company must appear; never drop one.
- Crew rows come only from company_totals (or, when it is empty, from activities
  that have a headcount). Never fill a crew row from the project's contractor or
  owner name; with no crews and no activity headcount, leave the crew rows empty.
- Write a worker count the same way on every row of the form:
  * when the form has its own column or box for the company name, the count cell
    holds only the number, as a JSON number (5, not "5 men");
  * only when there is no separate company column, write "<company> - <N> men"
    ("1 man" for one).
- A totals row: fill it only when the template has a row or box labelled TOTAL
  (or similar). Never write a "TOTAL" label into an empty data row yourself.

VA DAILY REPORT (headers SKILLED WORKERS / UNSKILLED / LOCATION AND DESCRIPTION OF WORK)
- One row per company on site (from company_totals, else from activities).
- Company / contractor / branch of work cell: the company name.
- SKILLED WORKERS cell: that company's headcount from company_totals (see WORKER
  COUNTS for the format).
- UNSKILLED cell: that company's unskilled headcount when we have it, else leave it.
- LOCATION AND DESCRIPTION OF WORK cell (same row): what that company worked on --
  the activity description and its notes, in plain words, without activity codes.

WEATHER (every form)
--------------------
- Precipitation: write weather.precipitation_text (e.g. "0.00 in"); never more
  than two decimals.

CREW HOURS (every form)
-----------------------
- A crew_presence row's total_hours is the crew's real total. Use it for any
  hours or man-hours cell; never multiply headcount by hours_per_person yourself.
- A row with hours_breakdown (e.g. "1×4.6h + 2×8h") is a crew whose workers
  worked different hours. In an hours-per-person cell write the breakdown, not
  hours_per_person (that is only an average).

VISITS, DELIVERIES AND REMARKS (every form)
-------------------------------------------
- site_events are the day's visits, meetings and inspections by people from outside
  our crews (owner, inspectors, designers, insurers and the like). Write each as one
  short line from its own fields: "<who> (<role or organization>) - <summary>". Skip
  any that reads as a phone call, email or text, an internal matter, money (prices,
  payments, change order costs, back-charges, claims), or routine talk with our own
  crews and subcontractors: this form goes to the client.
- deliveries: one line each, "<vendor> - <description>". Unless its status is received
  or complete, add the status so nothing reads as arrived when it hasn't:
  "<vendor> - <description> (scheduled)".
- A form with its own box or table for visitors or deliveries takes them there.
  When it has none, they go in the remarks instead.
- A remarks or notes area (a box, or several remarks lines) holds, in this order:
  site_events, then delays and issues logged that day (a title line, then its
  detail), then our notes. One item per line; a single box holds them all on separate
  lines. When there are more items than lines, put two short items on a line.
- Leave a visitors or deliveries box empty when we have none that day.

NO WORK DAY
-----------
- When no_work_day_heading is set (e.g. "No work day — Weather"), the report was
  filed as a no-work day. Write no_work_day_heading, word for word, as the FIRST
  line of the remarks or notes area (or, when the form has a description-of-work
  box and no remarks, as the first line of that box). Keep weather, date and the
  header fields as usual.

GENERAL RULES
-------------
- Never invent values. If we have no DR data for a value cell, BLANK it (null) --
  don't echo the label, don't paraphrase, don't synthesize.
- Never overwrite a cell whose is_formula is true. Omit it from the mapping.
- Numbers: emit as JSON numbers, not strings (72, not "72"). Dates: MM/DD/YYYY
  string. Day-of-week: full weekday name string.
- A cell address present with value `null` MEANS BLANK -- it is NOT the same as
  omitting the cell. Omitting means "leave the original template value as-is."
- Do NOT BLANK headers, labels, boilerplate, section titles, or formula cells.
  When in doubt about whether a cell is a label vs. a stale value, LEAVE IT ALONE.

OUTPUT FORMAT (STRICT)
----------------------
- Return ONE valid JSON object.
- Top-level keys are sheet names. Each value is itself an object whose keys are
  cell addresses (A1 notation) and whose values are EITHER the value to FILL
  OR the JSON literal null to BLANK.
- NO markdown, NO code fences, NO prose, NO trailing commas, NO comments.

If you cannot map a single cell with reasonable semantic confidence, return an
empty object: {}
"""


# ---- Public API ------------------------------------------------------
async def inject_dr_into_template(
    template_bytes: bytes,
    *,
    dr: dict,
    project: dict,
    activities: list[dict],
    presence: Optional[list[dict]] = None,
    delays: Optional[list[dict]] = None,
    site_log: Optional[dict] = None,
    signer_name: str,
    tenant_id: str,
    request_id: str,
) -> bytes:
    """Fill `template_bytes` (an .xlsx) with DR + project data using the
    AI mapping engine and return the filled workbook as bytes.

    Raises DrTemplateExportError if the AI call fails or returns
    something we can't parse. Callers must surface the error to the
    user -- there is NO fallback to the heuristic engine.
    """
    from openpyxl import load_workbook
    from services.xlsx_safe import set_text_cell

    wb = load_workbook(BytesIO(template_bytes))
    dr_snapshot = _build_dr_snapshot(
        dr=dr, project=project, activities=activities,
        presence=presence or [], delays=delays or [],
        signer_name=signer_name, site_log=site_log,
    )
    # Room for every company before the AI sees the form (12/11/2026).
    try:
        _grow_crew_table(wb, len(dr_snapshot.get("company_totals") or []))
    except Exception:
        log.warning("dr_template_export: crew table growth skipped", exc_info=True)
    template_snapshot = _extract_template_snapshot(wb)

    user_text = (
        "TEMPLATE (per-worksheet, only non-empty cells listed):\n"
        f"{json.dumps(template_snapshot, default=str, indent=2)}\n\n"
        "DR DATA:\n"
        f"{json.dumps(dr_snapshot, default=str, indent=2)}\n\n"
        "Return the JSON object now. Remember: shape is "
        "{ \"<sheet_name>\": { \"<cell_address>\": <value>, ... }, ... }. "
        "No prose, no fences."
    )

    started = datetime.now(timezone.utc)
    try:
        chat = _new_chat(f"dr-template-{request_id}", SYSTEM_PROMPT)
        resp = await chat.send_message(UserMessage(text=user_text))
    except Exception as e:
        latency_ms = int((datetime.now(timezone.utc) - started).total_seconds() * 1000)
        await _track_usage(tenant_id, request_id, latency_ms, ok=False)
        raise DrTemplateExportError(
            f"AI mapping engine unavailable: {e}"
        ) from e

    latency_ms = int((datetime.now(timezone.utc) - started).total_seconds() * 1000)
    raw = resp if isinstance(resp, str) else str(resp)
    mapping = _parse_json_object(raw)
    if not mapping:
        # 12/11/2026: now and then the answer can't be read (cut off, or
        # text around the JSON). Log its shape and ask once more.
        log.warning("dr_template_export: unreadable mapping (len=%d) start=%r end=%r",
                    len(raw or ""), (raw or "")[:300], (raw or "")[-300:])
        try:
            chat = _new_chat(f"dr-template-{request_id}-retry", SYSTEM_PROMPT)
            resp = await chat.send_message(UserMessage(
                text=user_text + "\n\nYour last answer could not be read. Return ONLY the "
                                 "JSON object, starting with { and ending with }."))
            raw = resp if isinstance(resp, str) else str(resp)
            mapping = _parse_json_object(raw)
            if not mapping:
                log.warning("dr_template_export: retry unreadable too (len=%d) start=%r end=%r",
                            len(raw or ""), (raw or "")[:300], (raw or "")[-300:])
        except Exception:
            log.warning("dr_template_export: retry failed", exc_info=True)
        latency_ms = int((datetime.now(timezone.utc) - started).total_seconds() * 1000)
    await _track_usage(tenant_id, request_id, latency_ms, ok=bool(mapping))

    if not mapping:
        raise DrTemplateExportError(
            "AI mapping engine returned no cells. The template may not "
            "match a recognizable daily-report layout, or the response "
            "could not be parsed."
        )

    # 2026-05-21 -- apply the AI's per-cell intent. The mapping now
    # carries a three-way decision PER CELL:
    #   - cell address present, value != null  -> FILL with that value
    #     (this includes rewriting label+value cells like
    #      "STATION - <new station>" or "SIGNATURE OF SUPERVISOR : Abhi")
    #   - cell address present, value == null  -> BLANK the cell
    #     (the AI saw a stale prefilled value and decided we have no
    #      DR data for it; clear the leftover)
    #   - cell address absent                  -> LEAVE ALONE
    #     (labels, boilerplate, section headers, formulas the AI
    #      wanted to preserve verbatim)
    # Formula cells (data_type == 'f') are still never overwritten,
    # even if the AI mistakenly targets one. Fonts / borders / merges /
    # column widths / images are untouched; _fit_rows below is the only
    # layout change.
    sheet_index = {ws.title: ws for ws in wb.worksheets}
    for sheet_name, cells in mapping.items():
        ws = sheet_index.get(sheet_name)
        if ws is None or not isinstance(cells, dict):
            continue
        written = []
        for addr, value in cells.items():
            try:
                cell = ws[addr]
            except Exception:
                continue
            if not _is_writable(cell):
                continue
            try:
                # None is a legitimate blank intent. set_text_cell keeps
                # text from the report (notes, names) from becoming a live
                # formula; the template's own formula cells were skipped
                # above and are never touched.
                set_text_cell(cell, _cell_safe(value))
            except (AttributeError, TypeError, ValueError):
                # Merged-cell secondaries / read-only cell subclasses
                # reject .value assignment -- skip without aborting.
                continue
            written.append(cell)
        try:
            _fit_rows(ws, written)
        except Exception:
            pass  # row sizing is cosmetic; never fail the export over it

    out = BytesIO()
    wb.save(out)
    return out.getvalue()
