"""Server fixes from the 12/31/2026 regression run, round 3 (lane A).

  1. Text limits: submittals, drawings, specifications, knowledge base
     entries and project settings took text of any length (a 30,000-
     character title, a 25,000-character contract number). Every request
     model now has a limit: titles and names 1,000 characters, other text
     20,000 (the StrictModel default), knowledge base bodies 200,000.
     Stored records still load with any length.
  2. A file that is not audio (an HTML page) was accepted as a voice note.
     Every voice upload route checks the file's own bytes.
  3. Polygon editor "Suggest this room" showed the library error naming the
     key setting; it now gives the shared plain "AI isn't available" answer.
  4. The generic edit answered "no fields to update".
  5. Submittal review events are written in plain words.

No database is needed: the route checks call the handlers directly with
stand-ins for storage and the AI.
"""
import asyncio
import io
import inspect

import pytest
from fastapi import HTTPException
from pydantic import ValidationError
from starlette.datastructures import Headers, UploadFile

import models as m
from routers import iter4_router as i4
from routers import iter7_router as i7
from routers import iter8_router as i8
from routers import voice_router as vr
from routers import dr_voice_router as dvr
from routers.vendors_router import VendorIn
from services import audio_check
from services.ai_unavailable import AiUnavailableError, POLYGON_SUGGEST_UNAVAILABLE_MESSAGE
import services.generic_edit_rules as ger
from services.validation_messages import validation_detail

LONG = "x" * 30_000


def _detail(exc: ValidationError) -> str:
    return validation_detail(exc.errors())


# =====================================================================
# 1. Text limits
# =====================================================================
@pytest.mark.parametrize("model,field,extra,limit", [
    (i4.SubmittalCreate, "title", {"project_id": "p"}, m.SHORT_TEXT_MAX),
    (i4.SubmittalCreate, "discipline", {"project_id": "p", "title": "t"}, m.SHORT_TEXT_MAX),
    (i4.SubmittalCreate, "type_other_description", {"project_id": "p", "title": "t"},
     m.LONG_TEXT_MAX),
    (i4.SubmittalUpdate, "title", {}, m.SHORT_TEXT_MAX),
    (i4.SubmittalUpdate, "sub_responsible", {}, m.SHORT_TEXT_MAX),
    (m.DrawingCreate, "title", {"project_id": "p", "sheet_number": "A-1"}, m.SHORT_TEXT_MAX),
    (m.DrawingCreate, "sheet_number", {"project_id": "p", "title": "t"}, m.SHORT_TEXT_MAX),
    (m.SpecCreate, "name", {"project_id": "p"}, m.SHORT_TEXT_MAX),
    (i7.KbEntryCreate, "title", {"body": "b"}, m.SHORT_TEXT_MAX),
    (i7.KbEntryCreate, "body", {"title": "t"}, m.DOCUMENT_TEXT_MAX),
    (m.ProjectCreate, "name", {}, m.SHORT_TEXT_MAX),
    (m.ProjectCreate, "contract_number", {"name": "n"}, m.SHORT_TEXT_MAX),
    (m.ProjectUpdate, "contract_number", {}, m.SHORT_TEXT_MAX),
    (m.ProjectUpdate, "client_name", {}, m.SHORT_TEXT_MAX),
    (m.ProjectUpdate, "address_line1", {}, m.SHORT_TEXT_MAX),
    (m.ProjectUpdate, "timezone", {}, m.SHORT_TEXT_MAX),
    # No limit of its own: the StrictModel default.
    (m.CopilotMessage, "message", {}, m.LONG_TEXT_MAX),
    (m.MitigationChooseRequest, "decision_rationale", {}, m.LONG_TEXT_MAX),
    (m.DelayUpdate, "ai_report", {}, m.DOCUMENT_TEXT_MAX),
    (VendorIn, "notes", {"name": "n"}, m.LONG_TEXT_MAX),
    (VendorIn, "contact_name", {"name": "n"}, m.SHORT_TEXT_MAX),
])
def test_request_text_has_a_limit(model, field, extra, limit):
    model(**extra, **{field: "x" * limit})  # exactly at the limit is fine
    with pytest.raises(ValidationError) as e:
        model(**extra, **{field: "x" * (limit + 1)})
    msg = _detail(e.value)
    assert "too long" in msg and f"{limit:,} characters" in msg, msg


def test_the_reported_values_are_refused():
    with pytest.raises(ValidationError):
        i4.SubmittalCreate(project_id="p", title="REGTEST " + LONG)
    with pytest.raises(ValidationError):
        m.DrawingCreate(project_id="p", sheet_number="RT-0103", title=LONG)
    with pytest.raises(ValidationError):
        m.SpecCreate(project_id="p", name=LONG)
    with pytest.raises(ValidationError) as e:
        m.ProjectUpdate(contract_number="9" * 25_000)
    assert _detail(e.value) == "The contract number is too long (at most 1,000 characters)."
    # A 100,000-character knowledge base body is a long document, not an
    # error; its 30,000-character title is.
    i7.KbEntryCreate(title="Lessons", body="y" * 100_000)
    with pytest.raises(ValidationError):
        i7.KbEntryCreate(title=LONG, body="y" * 100_000)


def test_every_request_model_has_a_text_limit():
    """Every create / update model's text fields are capped, either by the
    field's own limit or by the StrictModel default."""
    assert m.StrictModel.model_config.get("str_max_length") == m.LONG_TEXT_MAX
    with pytest.raises(ValidationError):
        m.RfiDraftRequest(project_id="p", subject="s", context="c" * (m.LONG_TEXT_MAX + 1))


def test_stored_records_still_load_with_long_text():
    now = "2026-12-01T00:00:00+00:00"
    i4.Submittal(id="s", tenant_id="t", project_id="p", submittal_number="1",
                 title=LONG, created_at=now, updated_at=now)
    m.Drawing(id="d", tenant_id="t", project_id="p", drawing_set_name=LONG,
              sheet_number=LONG, title=LONG, created_at=now)
    m.ProjectSpec(id="s", tenant_id="t", project_id="p", name=LONG, created_at=now)
    # A schedule predecessor is read back inside stored tasks: no limit,
    # and it still refuses unknown fields.
    m.Predecessor(code="A" * 50_000)
    with pytest.raises(ValidationError):
        m.Predecessor(code="A", nope=1)


def test_short_values_are_unchanged():
    p = m.ProjectUpdate(contract_number="  VA-101  ", timezone="America/New_York")
    assert p.contract_number == "VA-101"
    s = i4.SubmittalCreate(project_id="p", title="Doors")
    assert s.type == "product_data"


@pytest.mark.parametrize("entity,field,limit", [
    ("delays", "ai_report", m.DOCUMENT_TEXT_MAX),
    ("delays", "description", m.LONG_TEXT_MAX),
    ("rfis", "some_unknown_field", m.LONG_TEXT_MAX),
])
def test_generic_edit_applies_the_same_limits(entity, field, limit):
    assert ger._text_limit_for(entity, field) == limit
    with pytest.raises(ger.InvalidNumberError):
        ger.check_number_fields(entity, {field: "x" * (limit + 1)})


# =====================================================================
# 2. Voice uploads must be sound recordings
# =====================================================================
WEBM = bytes.fromhex("1a45dfa39f4286810142f7810142f2810442f381084282847765626d") + b"\x00" * 64
SAFARI_MP4 = b"\x00\x00\x00\x1cftypiso5\x00\x00\x02\x00iso5iso6mp41" + b"\x00" * 64
OGG = b"OggS\x00\x02" + b"\x00" * 64
MP3_ID3 = b"ID3\x04\x00\x00" + b"\x00" * 64
MP3_FRAME = b"\xff\xfb\x90\x64" + b"\x00" * 64
AAC_ADTS = b"\xff\xf1\x50\x80" + b"\x00" * 64
WAV = b"RIFF\x24\x00\x00\x00WAVEfmt " + b"\x00" * 64
FLAC = b"fLaC\x00\x00\x00\x22" + b"\x00" * 64
THREE_GP = b"\x00\x00\x00\x18ftyp3gp4" + b"\x00" * 64
HTML = b"<!doctype html><html><body>hi</body></html>\n"


@pytest.mark.parametrize("data", [WEBM, SAFARI_MP4, OGG, MP3_ID3, MP3_FRAME, AAC_ADTS,
                                  WAV, FLAC, THREE_GP])
def test_real_recordings_pass(data):
    assert audio_check.looks_like_audio(data)


@pytest.mark.parametrize("data", [
    HTML, b"hello world", b"%PDF-1.7\n", b"\x89PNG\r\n\x1a\n" + b"\x00" * 16,
    b"\xff\xd8\xff\xe0\x00\x10JFIF", b"RIFF\x24\x00\x00\x00WEBPVP8 ", b"PK\x03\x04",
    b"123", b"",
])
def test_other_files_are_refused(data):
    assert not audio_check.looks_like_audio(data)


def test_refusal_message_is_plain():
    with pytest.raises(HTTPException) as e:
        audio_check.ensure_audio(HTML, "regtest_page.html")
    assert e.value.status_code == 422
    assert e.value.detail == (
        '"regtest_page.html" is not a sound recording. Record again or pick an audio file.')
    assert audio_check.not_audio_message(None).startswith("This file is not")


def _upload(data: bytes, name: str, ctype: str) -> UploadFile:
    return UploadFile(file=io.BytesIO(data), filename=name,
                      headers=Headers({"content-type": ctype}))


_CTX = {"tenant_id": "t-1231c", "user": {"id": "u", "role": "admin"}, "role": "admin",
        "request_id": "r"}


def test_voice_note_upload_refuses_an_html_page():
    with pytest.raises(HTTPException) as e:
        asyncio.run(vr.voice_annotate(
            file=_upload(HTML, "regtest_page.html", "text/html"), kind="voice_note",
            linked_entity_type=None, linked_entity_id=None, duration_sec=None,
            add_reason=None, ctx=_CTX))
    assert e.value.status_code == 422 and "not a sound recording" in e.value.detail


def test_voice_note_upload_refuses_html_declared_as_audio():
    with pytest.raises(HTTPException) as e:
        asyncio.run(vr.voice_annotate(
            file=_upload(HTML, "note.webm", "audio/webm"), kind="work_item",
            linked_entity_type=None, linked_entity_id=None, duration_sec=None,
            add_reason=None, ctx=_CTX))
    assert e.value.status_code == 422


@pytest.mark.parametrize("data,ctype", [
    (WEBM, "audio/webm;codecs=opus"), (SAFARI_MP4, "audio/mp4")])
def test_report_voice_memo_accepts_browser_recordings(monkeypatch, data, ctype):
    seen = {}

    async def fake_transcribe(raw, mime):
        seen["mime"] = mime
        return "poured the slab"

    monkeypatch.setattr(dvr, "_gemini_transcribe_audio", fake_transcribe)
    out = asyncio.run(dvr.voice_transcribe("dr-1", _upload(data, "memo", ctype), _CTX))
    assert out["transcript"] == "poured the slab"
    assert seen["mime"] == ctype.split(";")[0]


def test_report_voice_memo_refuses_an_html_page(monkeypatch):
    async def fake_transcribe(raw, mime):  # pragma: no cover - must not run
        raise AssertionError("an HTML page must not be sent for transcription")

    monkeypatch.setattr(dvr, "_gemini_transcribe_audio", fake_transcribe)
    with pytest.raises(HTTPException) as e:
        asyncio.run(dvr.voice_transcribe(
            "dr-1", _upload(HTML, "page.html", "audio/webm"), _CTX))
    assert e.value.status_code == 422


def test_transcribe_and_extract_checks_the_bytes():
    src = inspect.getsource(dvr.voice_transcribe_and_extract)
    assert "ensure_audio(raw, audio.filename)" in src


# =====================================================================
# 3. Polygon editor "Suggest this room" without an AI key
# =====================================================================
class _Coll:
    def __init__(self, doc):
        self.doc = doc

    async def find_one(self, *a, **k):
        return self.doc


class _Db:
    drawing_revisions = _Coll({"id": "rev", "tenant_id": "t-1231c",
                               "storage_path": "t-1231c/drawings/a.pdf"})


def _polygon_setup(monkeypatch, has_key: bool):
    async def no_check(*a, **k):
        return None

    monkeypatch.setattr(i7, "check_record_access", no_check)
    monkeypatch.setattr(i7, "get_db", lambda: _Db())
    import services.ai_unavailable as au
    monkeypatch.setattr(au, "has_llm_key", lambda: has_key)
    import services.storage as storage
    monkeypatch.setattr(storage, "key_belongs_to_tenant", lambda k, t: True)


def test_suggest_room_without_a_key_gives_the_plain_answer(monkeypatch):
    _polygon_setup(monkeypatch, has_key=False)
    with pytest.raises(AiUnavailableError) as e:
        asyncio.run(i7.suggest_polygon(
            i7.PolygonSuggestRequest(drawing_revision_id="rev"), _CTX))
    assert e.value.status_code == 422 and e.value.code == "ai_unavailable"
    assert e.value.detail == POLYGON_SUGGEST_UNAVAILABLE_MESSAGE
    assert "API" not in e.value.detail and "KEY" not in e.value.detail


def test_suggest_room_hides_the_library_error(monkeypatch):
    _polygon_setup(monkeypatch, has_key=True)
    from PIL import Image
    import pdf2image
    import services.storage as storage
    import services.anthropic_compat as ac

    async def fake_get(key):
        return b"%PDF", "application/pdf"

    async def boom(self, msg):
        raise RuntimeError("Anthropic auth failed: ANTHROPIC_API_KEY is not set (401)")

    monkeypatch.setattr(storage, "aget_object", fake_get)
    monkeypatch.setattr(pdf2image, "convert_from_bytes",
                        lambda *a, **k: [Image.new("RGB", (100, 100), "white")])
    monkeypatch.setattr(ac.LlmChat, "send_message", boom)
    with pytest.raises(AiUnavailableError) as e:
        asyncio.run(i7.suggest_polygon(
            i7.PolygonSuggestRequest(drawing_revision_id="rev"), _CTX))
    assert e.value.detail == POLYGON_SUGGEST_UNAVAILABLE_MESSAGE
    assert "ANTHROPIC" not in e.value.detail


# =====================================================================
# 4. Generic edit wording
# =====================================================================
def test_generic_edit_has_no_developer_wording():
    src = inspect.getsource(i8)
    assert "no fields to update" not in src
    assert "Nothing to save: none of the sent changes can be applied here." in src


# =====================================================================
# 5. Submittal review event notes
# =====================================================================
def test_status_change_note_is_plain():
    assert i4.submittal_status_change_note("not_yet_submitted", "closed") == (
        "Status changed from Not yet submitted to Closed")
    assert i4.submittal_status_change_note("in_review", "approved_as_noted") == (
        "Status changed from In review to Approved as noted")
    assert i4.submittal_status_change_note(None, "submitted") == (
        "Status changed from No status to Submitted")
    assert i4.submittal_status_change_note("on_hold", "revise_resubmit") == (
        "Status changed from On hold to Revise and resubmit")
    # Every status has a plain name.
    from typing import get_args
    assert set(get_args(i4.SubmittalStatus)) == set(i4.SUBMITTAL_STATUS_LABELS)


def test_status_change_writes_the_plain_note():
    src = inspect.getsource(i4.update_submittal)
    assert "submittal_status_change_note(before_status, new_status)" in src
    assert "via PATCH" not in src
