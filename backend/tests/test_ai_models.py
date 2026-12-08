"""12/08/2026: the retired model claude-sonnet-4-5-20250929 was replaced by
one central model name (services/ai_models.py), and the Claude client was
adjusted for the 5.5 models:

  * every AI feature takes its model from services.ai_models;
  * ICE_CLAUDE_MODEL overrides it;
  * temperature is never sent to a 5.5 model (it returns a 400 error);
  * thinking {"type": "disabled"} is never sent to Sonnet 5.5;
  * the reply text is read from the text blocks even when a thinking block
    comes first;
  * a refusal becomes a clear error, not a crash or an empty answer;
  * effort is low for simple extraction and medium for the client form
    export and schedule review.

No network: the Anthropic client is replaced by a fake.
"""
import asyncio
import json
import pathlib
import re

import pytest

import services.anthropic_compat as compat
from services import ai_models
from services.ai_models import DEFAULT_CLAUDE_MODEL, claude_model

FAKE_KEY = "test-anthropic-key-not-real"


class _Block:
    def __init__(self, type_, text=""):
        self.type = type_
        if type_ == "text":
            self.text = text
        else:
            self.thinking = text


class _Usage:
    def __init__(self, input_tokens, output_tokens):
        self.input_tokens = input_tokens
        self.output_tokens = output_tokens


class _Resp:
    def __init__(self, blocks, stop_reason="end_turn", stop_details=None,
                 usage=None, model=None):
        self.content = blocks
        self.stop_reason = stop_reason
        self.stop_details = stop_details
        self.usage = usage
        if model is not None:
            self.model = model


@pytest.fixture
def fake_claude(monkeypatch):
    """Replace the Anthropic client. Set state["resp"] to choose the reply
    (a string becomes one thinking block followed by one text block)."""
    state = {"calls": [], "resp": "ok"}

    class _Messages:
        async def create(self, **kwargs):
            state["calls"].append(kwargs)
            r = state["resp"]
            if callable(r):
                r = r(kwargs)
            if isinstance(r, str):
                return _Resp([_Block("thinking", ""), _Block("text", r)])
            return r

    class _Client:
        def __init__(self, api_key=None, **_kw):
            self.messages = _Messages()

    monkeypatch.setattr(compat.anthropic, "AsyncAnthropic", _Client)
    monkeypatch.setattr(compat, "_get_api_key", lambda: FAKE_KEY)
    monkeypatch.delenv("ICE_CLAUDE_MODEL", raising=False)
    monkeypatch.delenv("ICE_CLAUDE_SERVER_FALLBACK", raising=False)
    return state


# ---------------------------------------------------------------- the central name
def test_default_model_is_current():
    assert DEFAULT_CLAUDE_MODEL == "claude-sonnet-5-5"


def test_env_override(monkeypatch):
    monkeypatch.setenv("ICE_CLAUDE_MODEL", "claude-opus-5-5")
    assert claude_model() == "claude-opus-5-5"
    monkeypatch.setenv("ICE_CLAUDE_MODEL", "   ")
    assert claude_model() == DEFAULT_CLAUDE_MODEL


def test_no_hard_coded_model_ids_outside_central_module():
    """Only services/ai_models.py names the general model. The copilot's
    search-everything fast/deep defaults are already current and stay."""
    root = pathlib.Path(__file__).resolve().parents[1]
    allowed = {
        ("services", "ai_models.py"),
        ("services", "copilot_tools.py"),   # MODEL_FAST_DEFAULT / MODEL_DEEP_DEFAULT only
    }
    pat = re.compile(r"[\"']claude-[a-z0-9-]+[\"']")
    found = []
    for sub in ("services", "routers"):
        for p in (root / sub).rglob("*.py"):
            text = p.read_text(encoding="utf-8", errors="ignore")
            for m in pat.finditer(text):
                if (sub, p.name) in allowed:
                    continue
                found.append(f"{p.relative_to(root)}: {m.group(0)}")
    assert not found, found
    ct = (root / "services" / "copilot_tools.py").read_text(encoding="utf-8")
    assert "claude-sonnet-4-5" not in ct


def test_retired_model_gone_everywhere():
    root = pathlib.Path(__file__).resolve().parents[1]
    for sub in ("services", "routers"):
        for p in (root / sub).rglob("*.py"):
            if p.name == "ai_models.py":
                continue  # its notes name the retired model
            assert "claude-sonnet-4-5-20250929" not in p.read_text(
                encoding="utf-8", errors="ignore"), p


def test_module_constants_use_central_model():
    import services.ai_agents as ai_agents
    import services.copilot_tools as ct
    import services.dr_template_export as dte
    import services.dr_voice_extract as dve
    import services.lookahead_template_export as lte
    import services.photo_ai as photo
    import services.schedule_ai_review as sar
    import services.schedule_work_category as swc
    import services.voice_pipeline as vp
    for value in (ai_agents.MODEL_NAME, ct.MODEL_NAME, dte.MODEL_NAME, dve.CLAUDE_MODEL,
                  lte.MODEL_NAME, photo.DEFAULT_MODEL, sar.MODEL_NAME, swc.MODEL_NAME,
                  vp.CLAUDE_MODEL):
        assert value == claude_model()


def test_llmchat_default_model_is_central(fake_claude):
    chat = compat.LlmChat(api_key="", session_id="s", system_message="sys")
    asyncio.run(chat.send_message(compat.UserMessage(text="hi")))
    assert fake_claude["calls"][0]["model"] == DEFAULT_CLAUDE_MODEL


# ---------------------------------------------------------------- request settings
def test_temperature_not_sent_to_new_models(fake_claude):
    chat = (compat.LlmChat(session_id="s").with_model("anthropic", "claude-sonnet-5-5")
            .with_temperature(0.2))
    asyncio.run(chat.send_message(compat.UserMessage(text="hi")))
    kwargs = fake_claude["calls"][0]
    assert "temperature" not in kwargs
    assert "temperature" not in (kwargs.get("extra_body") or {})
    for k in ("top_p", "top_k"):
        assert k not in kwargs


def test_temperature_still_sent_to_older_model(fake_claude):
    chat = (compat.LlmChat(session_id="s").with_model("anthropic", "claude-sonnet-4-6")
            .with_temperature(0.2))
    asyncio.run(chat.send_message(compat.UserMessage(text="hi")))
    assert fake_claude["calls"][0]["temperature"] == 0.2


def test_default_max_tokens_leaves_room_for_thinking(fake_claude):
    chat = compat.LlmChat(session_id="s")
    asyncio.run(chat.send_message(compat.UserMessage(text="hi")))
    assert fake_claude["calls"][0]["max_tokens"] >= 8000


def test_no_thinking_on_sonnet_5_5_uses_between_tools(fake_claude):
    chat = compat.LlmChat(session_id="s").with_model("anthropic", "claude-sonnet-5-5").without_thinking()
    asyncio.run(chat.send_message(compat.UserMessage(text="hi")))
    extra = fake_claude["calls"][0]["extra_body"]
    assert extra["thinking"] == {"type": "between_tools"}
    assert "budget_tokens" not in json.dumps(extra)


def test_no_thinking_on_opus_5_5_lowers_effort_instead(fake_claude):
    chat = compat.LlmChat(session_id="s").with_model("anthropic", "claude-opus-5-5").without_thinking()
    asyncio.run(chat.send_message(compat.UserMessage(text="hi")))
    extra = fake_claude["calls"][0]["extra_body"]
    assert "thinking" not in extra
    assert extra["output_config"] == {"effort": "low"}


def test_no_thinking_on_haiku_5_5_still_disabled(fake_claude):
    chat = compat.LlmChat(session_id="s").with_model("anthropic", "claude-haiku-5-5").without_thinking()
    asyncio.run(chat.send_message(compat.UserMessage(text="hi")))
    assert fake_claude["calls"][0]["extra_body"]["thinking"] == {"type": "disabled"}


def test_effort_sent_in_output_config(fake_claude):
    chat = compat.LlmChat(session_id="s").with_effort("medium")
    asyncio.run(chat.send_message(compat.UserMessage(text="hi")))
    assert fake_claude["calls"][0]["extra_body"]["output_config"] == {"effort": "medium"}


def test_no_assistant_prefill_and_no_forced_tools(fake_claude):
    chat = compat.LlmChat(session_id="s")
    asyncio.run(chat.send_message(compat.UserMessage(text="one")))
    asyncio.run(chat.send_message(compat.UserMessage(text="two")))
    for kwargs in fake_claude["calls"]:
        assert kwargs["messages"][-1]["role"] == "user"
        assert "tool_choice" not in kwargs


@pytest.mark.parametrize("model,sampling,effort,off", [
    ("claude-sonnet-5-5", False, True, {"type": "between_tools"}),
    ("claude-opus-5-5", False, True, None),
    ("claude-haiku-5-5", False, True, {"type": "disabled"}),
    ("claude-fable-5-2", False, True, None),
    ("claude-sonnet-4-6", True, True, {"type": "disabled"}),
    ("claude-opus-4-7", False, True, {"type": "disabled"}),
    ("claude-sonnet-4-5-20250929", True, False, {"type": "disabled"}),
    ("claude-haiku-4-5", True, False, {"type": "disabled"}),
])
def test_model_capability_table(model, sampling, effort, off):
    assert ai_models.accepts_sampling_settings(model) is sampling
    assert ai_models.accepts_effort(model) is effort
    assert ai_models.thinking_off_setting(model) == off


# ---------------------------------------------------------------- reading replies
def test_text_read_after_thinking_block(fake_claude):
    fake_claude["resp"] = _Resp([
        _Block("thinking", ""),
        _Block("text", '{"a": '),
        _Block("text", "1}"),
    ])
    out = asyncio.run(compat.LlmChat(session_id="s").send_message(compat.UserMessage(text="hi")))
    assert out == '{"a": 1}'


def test_refusal_is_a_clear_error(fake_claude):
    fake_claude["resp"] = _Resp([], stop_reason="refusal",
                                stop_details={"type": "refusal", "category": "cyber"})
    chat = compat.LlmChat(session_id="s")
    with pytest.raises(compat.AIRefusalError) as ei:
        asyncio.run(chat.send_message(compat.UserMessage(text="hi")))
    assert "declined" in str(ei.value) and "cyber" in str(ei.value)
    assert isinstance(ei.value, RuntimeError)
    # Nothing was stored, so a retry starts clean.
    assert chat._history == []


def test_refusal_does_not_crash_a_feature(fake_claude, monkeypatch):
    """schedule_feedback swallows AI failures and returns None."""
    import services.schedule_feedback as sf
    monkeypatch.setattr(sf, "llm_api_key", lambda: FAKE_KEY)
    fake_claude["resp"] = _Resp([], stop_reason="refusal")
    assert asyncio.run(sf._ask_ai("sys", "text")) is None


def test_cut_off_reply_is_a_clear_error(fake_claude):
    fake_claude["resp"] = _Resp([_Block("thinking", "")], stop_reason="max_tokens")
    with pytest.raises(RuntimeError, match="cut off"):
        asyncio.run(compat.LlmChat(session_id="s").send_message(compat.UserMessage(text="hi")))


# ---------------------------------------------------------------- effort per feature
def _effort(call):
    return ((call.get("extra_body") or {}).get("output_config") or {}).get("effort")


def test_schedule_review_uses_medium_effort(fake_claude, monkeypatch):
    import services.schedule_ai_review as sar
    monkeypatch.setattr(sar, "llm_api_key", lambda: FAKE_KEY)
    fake_claude["resp"] = json.dumps({"risk_level": "low", "summary": "ok",
                                      "flags": [], "recommendation": "approve"})
    out = asyncio.run(sar.review_schedule_diff({"summary": {}}))
    assert out["risk_level"] == "low"
    assert _effort(fake_claude["calls"][0]) == "medium"
    assert fake_claude["calls"][0]["model"] == claude_model()


def test_work_category_uses_low_effort(fake_claude, monkeypatch):
    import services.schedule_work_category as swc
    monkeypatch.setattr(swc, "llm_api_key", lambda: FAKE_KEY)
    fake_claude["resp"] = "{}"
    asyncio.run(swc._classify_via_llm([], "p", ""))
    assert _effort(fake_claude["calls"][0]) == "low"


def test_voice_extract_uses_low_effort(fake_claude, monkeypatch):
    import services.dr_voice_extract as dve
    monkeypatch.setattr(dve, "llm_api_key", lambda: FAKE_KEY)
    fake_claude["resp"] = "{}"
    try:
        asyncio.run(dve.extract_dr_fields("Five carpenters framed level two."))
    except Exception:
        pass  # the empty reply may not satisfy the schema; we check the request
    assert fake_claude["calls"], "voice extraction did not reach Claude"
    assert _effort(fake_claude["calls"][0]) == "low"
    assert fake_claude["calls"][0]["model"] == claude_model()


def test_photo_vision_uses_low_effort(fake_claude, monkeypatch):
    import services.photo_ai as photo
    monkeypatch.setattr(photo, "_anthropic_api_key", lambda: FAKE_KEY)
    fake_claude["resp"] = '{"tags": []}'
    try:
        asyncio.run(photo._call_anthropic_vision(
            jpeg_bytes=b"\xff\xd8\xff\xe0fakejpeg", media_type="image/jpeg"))
    except Exception:
        pass
    assert fake_claude["calls"], "photo AI did not reach Claude"
    assert _effort(fake_claude["calls"][0]) == "low"
    assert "temperature" not in fake_claude["calls"][0]


def test_client_form_export_uses_medium_effort(fake_claude):
    import services.dr_template_export as dte
    chat = dte._new_chat("s", "sys")
    asyncio.run(chat.send_message(compat.UserMessage(text="q")))
    call = fake_claude["calls"][0]
    assert _effort(call) == "medium"
    assert call["max_tokens"] == 16000
    assert call["model"] == claude_model()


# ---------------------------------------------------------------- review follow-ups (12/08/2026)
def test_model_override_applies_without_reimport(fake_claude, monkeypatch):
    """Every call asks claude_model() when it is made, so a changed value is
    used by all features alike, even modules imported before the change."""
    import services.dr_template_export as dte
    import services.photo_ai as photo
    monkeypatch.setenv("ICE_CLAUDE_MODEL", "claude-opus-5-5")
    asyncio.run(dte._new_chat("s", "sys").send_message(compat.UserMessage(text="q")))
    monkeypatch.setattr(photo, "_anthropic_api_key", lambda: FAKE_KEY)
    fake_claude["resp"] = '{"photo_class": "progress"}'
    try:
        asyncio.run(photo._call_anthropic_vision(
            jpeg_bytes=b"\xff\xd8\xff\xe0fakejpeg", media_type="image/jpeg"))
    except Exception:
        pass
    assert [c["model"] for c in fake_claude["calls"]] == ["claude-opus-5-5"] * 2


def test_server_fallback_sent_for_sonnet_5_5(fake_claude):
    chat = compat.LlmChat(session_id="s").with_model("anthropic", "claude-sonnet-5-5")
    asyncio.run(chat.send_message(compat.UserMessage(text="hi")))
    call = fake_claude["calls"][0]
    assert call["extra_body"]["fallbacks"] == "default"
    assert call["extra_headers"] == {"anthropic-beta": ai_models.SERVER_FALLBACK_BETA}


@pytest.mark.parametrize("model", ["claude-haiku-5-5", "claude-sonnet-4-6", "claude-sonnet-5"])
def test_server_fallback_not_sent_where_unsupported(fake_claude, model):
    chat = compat.LlmChat(session_id="s").with_model("anthropic", model)
    asyncio.run(chat.send_message(compat.UserMessage(text="hi")))
    call = fake_claude["calls"][0]
    assert "fallbacks" not in (call.get("extra_body") or {})
    assert "extra_headers" not in call


def test_server_fallback_can_be_turned_off(fake_claude, monkeypatch):
    monkeypatch.setenv("ICE_CLAUDE_SERVER_FALLBACK", "off")
    asyncio.run(compat.LlmChat(session_id="s").send_message(compat.UserMessage(text="hi")))
    call = fake_claude["calls"][0]
    assert "fallbacks" not in (call.get("extra_body") or {})
    assert "extra_headers" not in call


def test_cut_off_after_some_text_is_a_clear_error(fake_claude):
    fake_claude["resp"] = _Resp([_Block("thinking", ""), _Block("text", '{"a": [1, 2')],
                                stop_reason="max_tokens")
    chat = compat.LlmChat(session_id="s")
    with pytest.raises(RuntimeError, match="cut off"):
        asyncio.run(chat.send_message(compat.UserMessage(text="hi")))
    assert chat._history == []


def test_cut_off_with_tiny_cap_returns_partial_text(fake_claude):
    """A caller that asks for a one-word answer accepts a short reply."""
    fake_claude["resp"] = _Resp([_Block("text", "look")], stop_reason="max_tokens")
    chat = compat.LlmChat(session_id="s").with_max_tokens(16)
    assert asyncio.run(chat.send_message(compat.UserMessage(text="hi"))) == "look"


def test_last_usage_and_answering_model_kept(fake_claude):
    fake_claude["resp"] = _Resp([_Block("thinking", ""), _Block("text", "ok")],
                                usage=_Usage(1200, 900), model="claude-sonnet-5")
    chat = compat.LlmChat(session_id="s")
    asyncio.run(chat.send_message(compat.UserMessage(text="hi")))
    assert chat.last_usage.output_tokens == 900
    assert chat.last_model == "claude-sonnet-5"
    assert chat.last_stop_reason == "end_turn"


def test_prices_follow_the_model():
    p_in, p_out = ai_models.price_per_token_usd("claude-sonnet-5-5")
    assert (round(p_in * 1e6, 2), round(p_out * 1e6, 2)) == (2.0, 10.0)
    p_in, p_out = ai_models.price_per_token_usd("claude-opus-5-5")
    assert (round(p_in * 1e6, 2), round(p_out * 1e6, 2)) == (4.0, 20.0)
    # Unknown names fall back to the default model's rates.
    assert ai_models.price_per_token_usd("not-a-model") == ai_models.price_per_token_usd(DEFAULT_CLAUDE_MODEL)


def test_photo_cost_uses_real_usage_with_thinking(fake_claude, monkeypatch):
    import services.photo_ai as photo
    monkeypatch.setattr(photo, "_anthropic_api_key", lambda: FAKE_KEY)
    fake_claude["resp"] = _Resp(
        [_Block("thinking", ""), _Block("text", '{"photo_class": "progress", "confidence": 0.9}')],
        usage=_Usage(1700, 640), model="claude-sonnet-5-5")
    out = asyncio.run(photo._call_anthropic_vision(
        jpeg_bytes=b"\xff\xd8\xff\xe0fakejpeg", media_type="image/jpeg"))
    # The real usage (640 output tokens, thinking included), not text/4.
    assert (out["input_tokens"], out["output_tokens"]) == (1700, 640)
    assert out["model"] == "claude-sonnet-5-5"
    assert abs(photo._cost_usd(1700, 640, "claude-opus-5-5")
               - (1700 * 4 + 640 * 20) / 1e6) < 1e-9


def test_photo_refusal_has_its_own_reason(fake_claude, monkeypatch):
    import services.photo_ai as photo
    monkeypatch.setattr(photo, "_anthropic_api_key", lambda: FAKE_KEY)
    fake_claude["resp"] = _Resp([], stop_reason="refusal",
                                stop_details={"type": "refusal", "category": "general_harms"})
    with pytest.raises(photo.VisionApiError) as ei:
        asyncio.run(photo._call_anthropic_vision(
            jpeg_bytes=b"\xff\xd8\xff\xe0fakejpeg", media_type="image/jpeg"))
    assert ei.value.subtype == "refusal"
    text = photo.verbose_failure_reason("vision_api_error:refusal")
    assert "declined" in text and "SDK" not in text
