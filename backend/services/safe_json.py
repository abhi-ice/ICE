"""JSON that never fails on NaN or infinite numbers.

Regression 12/08/2026 (#1, #50): a number field saved as NaN or Infinity
(Python's JSON reader accepts both) made every page that later returned the
stored value answer 500, because FastAPI's JSONResponse refuses non-finite
floats. New saves are now refused with a 422 (StrictModel allow_inf_nan=False)
and new audit entries are cleaned before they are hashed. This module covers
what is already stored: SafeJSONResponse first tries the normal dump and only
when that fails walks the content and writes the bad numbers as null. The
stored data is not rewritten, so the audit hash chain is untouched.
"""
from __future__ import annotations

import math
from typing import Any

from fastapi.responses import JSONResponse


def strip_non_finite(value: Any) -> Any:
    """Return a copy of `value` with every NaN / +-Infinity float replaced
    by None. Dicts, lists and tuples are walked; everything else is kept."""
    if isinstance(value, float):
        return value if math.isfinite(value) else None
    if isinstance(value, dict):
        return {k: strip_non_finite(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [strip_non_finite(v) for v in value]
    return value


def has_non_finite(value: Any) -> bool:
    if isinstance(value, float):
        return not math.isfinite(value)
    if isinstance(value, dict):
        return any(has_non_finite(v) for v in value.values())
    if isinstance(value, (list, tuple)):
        return any(has_non_finite(v) for v in value)
    return False


class SafeJSONResponse(JSONResponse):
    """JSONResponse that writes non-finite numbers as null instead of
    failing the whole response with a 500."""

    def render(self, content: Any) -> bytes:
        try:
            return super().render(content)
        except ValueError:
            return super().render(strip_non_finite(content))
