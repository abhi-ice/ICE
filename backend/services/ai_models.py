"""One place that names the Claude model every AI feature uses.

Anthropic retired claude-sonnet-4-5-20250929 on 11/30/2026; every call to it
returned 404. To keep that from happening again in many files at once, all
AI features now ask this module for the model name instead of writing it out.

    from services.ai_models import claude_model
    chat = LlmChat(...).with_model("anthropic", claude_model())

The model can be changed without a code change by setting the environment
variable ICE_CLAUDE_MODEL. Every AI call asks claude_model() at the moment it
is made, so all features always use the same model. Environment variables
are set when the server starts, so in practice a new value needs a restart.
Module values such as ai_agents.MODEL_NAME are kept only so old imports
keep working; no AI call reads them.

The helpers below tell services/anthropic_compat.py which request settings a
model accepts. The 5.5 models think before answering by default and reject
some older settings with a 400 error:
  * temperature / top_p / top_k        -> not accepted, never sent
  * thinking {"type": "disabled"}      -> not accepted on Sonnet 5.5 / Opus 5.5
  * output_config {"effort": ...}      -> accepted on 4.6 and newer models only
  * server-side fallback               -> Sonnet 5.5, Opus 5 / 5.5, Fable 5.1 / 5.2:
    when the model declines a request in some safety categories, Anthropic
    retries it on another model itself (see server_fallback_supported).
"""
from __future__ import annotations

import os
import re
from typing import Optional, Tuple

DEFAULT_CLAUDE_MODEL = "claude-sonnet-5-5"


def claude_model() -> str:
    """The model id for every general AI feature.

    ICE_CLAUDE_MODEL overrides the default when it is set and not blank."""
    return (os.environ.get("ICE_CLAUDE_MODEL") or "").strip() or DEFAULT_CLAUDE_MODEL


_VERSION_RE = re.compile(r"^claude-(opus|sonnet|haiku|fable|mythos)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$")


def _family_version(model: str) -> Tuple[str, Tuple[int, int]]:
    """("sonnet", (5, 5)) for "claude-sonnet-5-5"; ("", (0, 0)) when the
    name does not follow the current naming (for example claude-3-5-sonnet)."""
    m = _VERSION_RE.match((model or "").strip().lower())
    if not m:
        return "", (0, 0)
    major = int(m.group(2))
    minor = int(m.group(3)) if m.group(3) else 0
    return m.group(1), (major, minor)


def accepts_sampling_settings(model: str) -> bool:
    """True only for older models that still take temperature / top_p /
    top_k. Opus 4.7 and newer, and every 5.x model, reject them."""
    family, ver = _family_version(model)
    if family in ("fable", "mythos"):
        return False
    if not family:
        return True     # an older naming style, such as claude-3-5-sonnet
    return ver < (4, 7)


def accepts_effort(model: str) -> bool:
    """True when output_config {"effort": ...} is accepted (Opus 4.5 and
    newer, every other family from 4.6)."""
    family, ver = _family_version(model)
    if family in ("fable", "mythos"):
        return True
    if not family:
        return False
    if family == "opus":
        return ver >= (4, 5)
    return ver >= (4, 6)


def thinking_off_setting(model: str) -> Optional[dict]:
    """The request value that turns thinking off for this model, or None
    when thinking cannot be turned off (then the caller should ask for low
    effort instead).

    Sonnet 5.5 rejects {"type": "disabled"} and uses {"type": "between_tools"};
    Opus 5.5, Fable and Mythos cannot turn thinking off at all."""
    family, ver = _family_version(model)
    if family in ("fable", "mythos"):
        return None
    if family == "opus" and ver >= (5, 5):
        return None
    if family == "sonnet" and ver >= (5, 5):
        return {"type": "between_tools"}
    return {"type": "disabled"}


# The beta name Anthropic gives the server-side fallback feature.
SERVER_FALLBACK_BETA = "server-side-fallback-2026-07-01"


def server_fallback_supported(model: str) -> bool:
    """True when Anthropic can retry a declined request on another model
    by itself (fallbacks "default"). Turned off for every model when the
    environment variable ICE_CLAUDE_SERVER_FALLBACK is "off", "0" or
    "false"."""
    if (os.environ.get("ICE_CLAUDE_SERVER_FALLBACK") or "").strip().lower() in ("off", "0", "false", "no"):
        return False
    family, ver = _family_version(model)
    if family == "sonnet":
        return ver >= (5, 5)
    if family == "opus":
        return ver >= (5, 0)
    if family == "fable":
        return ver >= (5, 1)
    return False


# Anthropic list prices in US dollars per million tokens (input, output),
# from the 11/2026 price list. Thinking is billed as output. Used for cost
# tracking only; a model that is not listed is costed at the default
# model's rates.
_PRICES_PER_MTOK = {
    "claude-sonnet-5-5": (2.00, 10.00),
    "claude-sonnet-5": (2.00, 10.00),
    "claude-sonnet-4-6": (3.00, 15.00),
    # Retired 11/30/2026; listed so older photo rows are still costed right.
    "claude-sonnet-4-5": (3.00, 15.00),
    "claude-sonnet-4-5-20250929": (3.00, 15.00),
    "claude-opus-5-5": (4.00, 20.00),
    "claude-opus-5": (5.00, 25.00),
    "claude-opus-4-8": (5.00, 25.00),
    "claude-opus-4-7": (5.00, 25.00),
    "claude-opus-4-6": (5.00, 25.00),
    "claude-haiku-5-5": (0.10, 0.50),
    "claude-haiku-4-5": (1.00, 5.00),
    "claude-fable-5-2": (8.00, 40.00),
    "claude-fable-5-1": (10.00, 50.00),
    "claude-fable-5": (10.00, 50.00),
}


def price_per_token_usd(model: Optional[str] = None) -> Tuple[float, float]:
    """(input, output) US dollars per token for the model (the current
    model when none is given). Unknown models use the default model's
    rates, so cost tracking never stops working."""
    name = (model or claude_model() or "").strip().lower()
    per_m = _PRICES_PER_MTOK.get(name) or _PRICES_PER_MTOK[DEFAULT_CLAUDE_MODEL]
    return per_m[0] / 1_000_000.0, per_m[1] / 1_000_000.0


__all__ = [
    "DEFAULT_CLAUDE_MODEL", "claude_model",
    "accepts_sampling_settings", "accepts_effort", "thinking_off_setting",
    "SERVER_FALLBACK_BETA", "server_fallback_supported", "price_per_token_usd",
]
