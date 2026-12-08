"""12/08/2026: the combined safety + quality photo review must never show
"All clear" when the AI reply could not be read.

QA found 2 of 10 reviews where the reply was broken JSON (a stray ',"}' at
the end). The old parser then fell back to severity "clear" / "All clear"
with no findings, even though the reply itself listed hazards.

Now:
  * the review call asks the API for structured output (a JSON schema), so
    the reply is well-formed JSON;
  * small slips (trailing comma, stray quote before a closing bracket) are
    still read correctly;
  * an unreadable reply is retried once, and if it is unreadable again the
    review fails with a plain message instead of showing a result.

No network: the Anthropic client is replaced by a fake.
"""
import asyncio
import json

import pytest

import services.anthropic_compat as compat
import services.photo_ai as photo

FAKE_KEY = "test-anthropic-key-not-real"

GOOD = {
    "severity": "moderate", "label": "2 safety · 1 QC",
    "safety_findings": [
        {"issue": "Worker on ladder without three points of contact",
         "osha_code": "1926.1053", "severity": "moderate"},
        {"issue": "Cords across walkway", "osha_code": "1926.25", "severity": "minor"},
    ],
    "qc_findings": [{"issue": "Uneven hanger spacing", "severity": "minor", "spec_ref": None}],
    "analysis": "Ceiling work in progress with two safety items and one quality item.",
}
# The exact kind of break seen on QA: a trailing ',"}' leaves an
# unterminated string for a strict JSON reader.
BROKEN_TRAILING = json.dumps(GOOD)[:-1] + ',"}'
GARBAGE = '{"severity": "moderate", "label": "2 safety", "analysis": "cut off'


class _Block:
    def __init__(self, type_, text=""):
        self.type = type_
        if type_ == "text":
            self.text = text
        else:
            self.thinking = text


class _Resp:
    def __init__(self, text):
        self.content = [_Block("thinking", ""), _Block("text", text)]
        self.stop_reason = "end_turn"
        self.stop_details = None
        self.usage = None


@pytest.fixture
def fake_claude(monkeypatch):
    state = {"calls": [], "replies": []}

    class _Messages:
        async def create(self, **kwargs):
            state["calls"].append(kwargs)
            text = state["replies"].pop(0) if state["replies"] else json.dumps(GOOD)
            return _Resp(text)

    class _Client:
        def __init__(self, api_key=None, **_kw):
            self.messages = _Messages()

    monkeypatch.setattr(compat.anthropic, "AsyncAnthropic", _Client)
    monkeypatch.setattr(compat, "_get_api_key", lambda: FAKE_KEY)
    monkeypatch.setattr(photo, "_anthropic_api_key", lambda: FAKE_KEY)
    monkeypatch.delenv("ICE_CLAUDE_MODEL", raising=False)
    return state


def _review(lens="combined"):
    return asyncio.run(photo._call_vision_review(
        jpeg_list=[b"\xff\xd8\xff\xe0fakejpeg"], lens=lens, n=1))


# ------------------------------------------------------------------ parser
def test_good_reply_parsed():
    out = photo._parse_combined_review_json(json.dumps(GOOD))
    assert out["parse_failed"] is False
    assert out["severity"] == "moderate"
    assert len(out["safety_findings"]) == 2 and len(out["qc_findings"]) == 1


def test_trailing_comma_and_stray_quote_still_read():
    out = photo._parse_combined_review_json(BROKEN_TRAILING)
    assert out["parse_failed"] is False
    assert out["severity"] == "moderate"
    assert len(out["safety_findings"]) == 2
    out2 = photo._parse_combined_review_json(
        '{"severity": "minor", "label": "1 QC", "safety_findings": [], '
        '"qc_findings": [{"issue": "Gap at seam", "severity": "minor",},], '
        '"analysis": "One seam gap.",}')
    assert out2["parse_failed"] is False and len(out2["qc_findings"]) == 1


@pytest.mark.parametrize("bad", [GARBAGE, "", "no json here", "{not json at all}"])
def test_unreadable_reply_is_never_all_clear(bad):
    out = photo._parse_combined_review_json(bad)
    assert out["parse_failed"] is True
    assert out["severity"] != "clear"
    assert out["label"] != "All clear"
    single = photo._parse_review_json(bad)
    assert single["parse_failed"] is True and single["severity"] != "clear"


def test_real_clean_reply_is_still_all_clear():
    clean = {"severity": "clear", "label": "All clear", "safety_findings": [],
             "qc_findings": [], "analysis": "Drywall finishing; looks clean."}
    out = photo._parse_combined_review_json(json.dumps(clean))
    assert out["parse_failed"] is False
    assert out["severity"] == "clear" and out["label"] == "All clear"


# ------------------------------------------------------------- the API call
def test_review_asks_for_structured_output(fake_claude):
    v = _review()
    call = fake_claude["calls"][0]
    fmt = call["extra_body"]["output_config"]["format"]
    assert fmt["type"] == "json_schema"
    schema = fmt["schema"]
    assert schema["additionalProperties"] is False
    assert set(schema["required"]) == {"severity", "label", "safety_findings",
                                       "qc_findings", "analysis"}
    # effort is still sent alongside the format
    assert call["extra_body"]["output_config"]["effort"] == "low"
    assert "parse_failed" not in v["parsed"]
    assert v["parsed"]["severity"] == "moderate"


def test_schema_uses_only_supported_keywords():
    """Structured output rejects minLength/maxLength/minimum/maximum and any
    additionalProperties other than false."""
    banned = {"minLength", "maxLength", "minimum", "maximum", "multipleOf",
              "minItems", "maxItems"}

    def walk(node):
        if isinstance(node, dict):
            assert not (banned & set(node)), node
            if node.get("type") == "object":
                assert node.get("additionalProperties") is False, node
            for v in node.values():
                walk(v)
        elif isinstance(node, list):
            for v in node:
                walk(v)
    walk(photo._COMBINED_REVIEW_SCHEMA)
    walk(photo._SINGLE_LENS_REVIEW_SCHEMA)


def test_single_lens_review_uses_its_own_schema(fake_claude):
    fake_claude["replies"] = ['{"severity": "minor", "label": "1 concern", "analysis": "x"}']
    v = _review(lens="safety")
    schema = fake_claude["calls"][0]["extra_body"]["output_config"]["format"]["schema"]
    assert "safety_findings" not in schema["properties"]
    assert v["parsed"]["severity"] == "minor"


def test_unreadable_reply_retried_once_then_used(fake_claude):
    fake_claude["replies"] = [GARBAGE, json.dumps(GOOD)]
    v = _review()
    assert len(fake_claude["calls"]) == 2
    assert v["parsed"]["severity"] == "moderate"
    assert len(v["parsed"]["safety_findings"]) == 2
    # the retry is a fresh conversation: no earlier assistant turn is sent
    assert [m["role"] for m in fake_claude["calls"][1]["messages"]] == ["user"]


def test_unreadable_twice_is_a_failure_not_a_result(fake_claude):
    fake_claude["replies"] = [GARBAGE, GARBAGE]
    with pytest.raises(photo.ReviewReplyUnreadable) as ei:
        _review()
    assert len(fake_claude["calls"]) == 2
    assert ei.value.output_tokens > 0   # still charged to the AI budget
    assert "run the review again" in str(ei.value)
    assert "JSON" not in str(ei.value)
