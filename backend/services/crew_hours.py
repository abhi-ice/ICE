"""Crew hours on a daily report (12/09/2026).

A crew row (daily_presence) is either the simple "workers x hours each"
kind, or a crew whose workers worked different hours: `hour_groups`, a
list of {workers, hours} rows (for example 1 worker 4.6 h + 2 workers 8 h).

Every reader of crew hours goes through crew_total_hours() so a mixed crew
counts the same everywhere (screens, PDF exports, the client Excel form,
rollups, the assistant, search, leveling, schedule feedback). For older
readers the row also keeps headcount = sum of workers and
hours_per_person = total hours / headcount.
"""
from __future__ import annotations

import math
from typing import Any, Iterable, Optional

MAX_HOUR_GROUPS = 20
MAX_HOURS_PER_DAY = 24.0
# One crew row has at most 999 workers (the limit live has used since
# 12/10/2026, so no crew saved there is refused when it is saved again); a
# crew with mixed hours has at most 999 workers in all. The phone, desktop
# and server all use it. Worker names (500) and sign-in lines per crew (500)
# keep their own, separate caps.
MAX_WORKERS = 999

# Plain messages shown to the user (the 422 detail).
WORKERS_WHOLE_NUMBER = "Workers must be a whole number."
WORKERS_AT_LEAST_ONE = "Workers must be at least 1."
WORKERS_TOO_MANY = f"Workers can be at most {MAX_WORKERS}."
CREW_TOO_MANY = f"A crew can have at most {MAX_WORKERS} workers in all."
HOURS_NOT_NUMBER = "Hours must be a number, for example 8 or 4.6."
HOURS_RANGE = "Hours must be more than 0 and at most 24."
HOURS_ONE_DECIMAL = "Hours can have at most one decimal place, for example 4.6."
GROUPS_EMPTY = "Add at least one row of workers and hours."
GROUPS_TOO_MANY = f"A crew can have at most {MAX_HOUR_GROUPS} rows of different hours."
GROUP_ROW_SHAPE = "Each row needs workers and hours."


def _num(v: Any) -> Optional[float]:
    """A number from an int, float or numeric text ("4.6", or "4,6" with a
    decimal comma). None when it is not a number."""
    if v is None or isinstance(v, bool):
        return None
    if isinstance(v, dict) and len(v) == 1:
        # Extended JSON from a backup ({"$numberInt": "4"}), read by search.
        (k, inner), = v.items()
        if k in ("$numberInt", "$numberLong", "$numberDouble", "$numberDecimal"):
            v = inner
    if isinstance(v, (int, float)):
        f = float(v)
    elif isinstance(v, str):
        t = v.strip()
        if t.count(",") == 1 and "." not in t:
            # "1,000" is a thousands separator, not 1 (12/10/2026); "4,6"
            # is a decimal comma.
            whole, frac = t.split(",")
            t = (whole + frac) if (len(frac) == 3 and whole.strip("-+").isdigit()) \
                else t.replace(",", ".")
        try:
            f = float(t)
        except ValueError:
            return None
    else:
        return None
    if math.isnan(f) or math.isinf(f):
        return None
    return f


def parse_workers(v: Any, *, allow_zero: bool = False) -> int:
    """Workers as a whole number >= 1 (>= 0 when allow_zero). Raises
    ValueError with a plain message."""
    f = _num(v)
    if f is None:
        raise ValueError(WORKERS_WHOLE_NUMBER)
    if f != int(f):
        raise ValueError(WORKERS_WHOLE_NUMBER)
    n = int(f)
    if n < (0 if allow_zero else 1):
        raise ValueError(WORKERS_AT_LEAST_ONE)
    if n > MAX_WORKERS:
        raise ValueError(WORKERS_TOO_MANY)
    return n


def parse_hours(v: Any, *, decimals: int = 1) -> float:
    """Hours: more than 0 and at most 24, to 0.1 h (rows of a mixed crew).
    `decimals=2` for the simple "hours each" field, which also carries the
    average of a mixed crew (for example 6.87). Raises ValueError with a
    plain message."""
    f = _num(v)
    if f is None:
        raise ValueError(HOURS_NOT_NUMBER)
    if f <= 0 or f > MAX_HOURS_PER_DAY:
        raise ValueError(HOURS_RANGE)
    r = round(f, decimals)
    if r <= 0:
        raise ValueError(HOURS_RANGE)
    if abs(r - f) > 1e-6:
        raise ValueError(HOURS_ONE_DECIMAL if decimals == 1
                         else "Hours can have at most two decimal places.")
    return r


def normalize_hour_groups(groups: Any) -> list[dict]:
    """Validate a list of {workers, hours} rows. Raises ValueError with a
    plain message."""
    if not isinstance(groups, list) or not groups:
        raise ValueError(GROUPS_EMPTY)
    if len(groups) > MAX_HOUR_GROUPS:
        raise ValueError(GROUPS_TOO_MANY)
    out = []
    for g in groups:
        if hasattr(g, "model_dump"):
            g = g.model_dump()
        if not isinstance(g, dict) or "workers" not in g or "hours" not in g:
            raise ValueError(GROUP_ROW_SHAPE)
        out.append({"workers": parse_workers(g.get("workers")),
                    "hours": parse_hours(g.get("hours"))})
    if sum(g["workers"] for g in out) > MAX_WORKERS:
        raise ValueError(CREW_TOO_MANY)
    return out


def derived_from_groups(groups: list[dict]) -> dict:
    """headcount, total_hours and hours_per_person for a mixed crew."""
    headcount = sum(int(g["workers"]) for g in groups)
    total = round(sum(int(g["workers"]) * float(g["hours"]) for g in groups), 2)
    hpp = round(total / headcount, 2) if headcount else 0.0
    return {"headcount": headcount, "total_hours": total, "hours_per_person": hpp}


def _valid_groups(row: dict) -> Optional[list[dict]]:
    groups = (row or {}).get("hour_groups")
    if not isinstance(groups, list) or not groups:
        return None
    out = []
    for g in groups:
        if not isinstance(g, dict):
            return None
        w, h = _num(g.get("workers")), _num(g.get("hours"))
        if w is None or h is None:
            return None
        out.append({"workers": int(w), "hours": h})
    return out


def crew_total_hours(row: dict) -> float:
    """Total hours worked by a crew row. Mixed crews sum their rows; then
    the stored total_hours; older rows without it fall back to workers x
    hours each."""
    row = row or {}
    groups = _valid_groups(row)
    if groups:
        return round(sum(g["workers"] * g["hours"] for g in groups), 2)
    th = _num(row.get("total_hours"))
    if th:
        return round(th, 2)
    hc = _num(row.get("headcount")) or 0.0
    hp = _num(row.get("hours_per_person")) or 0.0
    return round(hc * hp, 2)


def crew_headcount(row: dict) -> int:
    groups = _valid_groups(row or {})
    if groups:
        return sum(g["workers"] for g in groups)
    return int(_num((row or {}).get("headcount")) or 0)


def sum_crew_hours(rows: Iterable[dict]) -> float:
    return round(sum(crew_total_hours(r) for r in rows or []), 2)


def _fmt(n: float) -> str:
    n = round(float(n), 2)
    return str(int(n)) if n == int(n) else f"{n:g}"


def crew_hours_breakdown(row: dict) -> str:
    """'1×4.6h + 2×8h' for a mixed crew, '3×8h' for a simple one."""
    groups = _valid_groups(row or {})
    if groups:
        return " + ".join(f"{g['workers']}×{_fmt(g['hours'])}h" for g in groups)
    return f"{crew_headcount(row)}×{_fmt(_num((row or {}).get('hours_per_person')) or 0)}h"


def crew_hours_label(row: dict) -> str:
    """'1×4.6h + 2×8h = 20.6h' (mixed) or '3×8h = 24h' (simple)."""
    return f"{crew_hours_breakdown(row)} = {_fmt(crew_total_hours(row))}h"


def has_mixed_hours(row: dict) -> bool:
    return bool(_valid_groups(row or {}))
