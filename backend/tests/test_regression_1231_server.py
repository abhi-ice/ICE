"""Server fixes from the 12/31/2026 regression run (lane A).

  1. A daily report note of about 4 MB was accepted; the search indexer then
     cut it into ~700 pieces (copying the rest at every cut) and the server
     ran out of memory. Free text on the forms is now at most 20,000
     characters (models.LongText), the generic edit and the assistant's edit
     refuse the same, and the indexer reads at most 60,000 characters of a
     field / record (text under that is indexed exactly as before).
  2. A project's contract value and contract days could be negative.
  3. Browser pre-check (OPTIONS) answers carried no content security policy.
  4. A cut-off JPEG was accepted as a photo.

No database is needed.
"""
import asyncio
import io
import re
import time

import pytest
from pydantic import ValidationError

import models as m
from services import image_check
from services.generic_edit_rules import InvalidNumberError, check_number_fields
from services.search.chunkers import field as fc
from services.validation_messages import validation_detail

BIG = "word " * 900_000  # about 4.5 MB


def _detail(exc: ValidationError) -> str:
    return validation_detail(exc.errors())


# ------------------------------------------------------------ 1a. models
@pytest.mark.parametrize("model,field,extra", [
    (m.DailyReportCreate, "notes", {"project_id": "p", "report_date": "2026-12-01"}),
    (m.DailyReportUpdate, "notes", {}),
    (m.DailyReportUpdate, "occupied_areas", {}),
    (m.DailyReportActivityUpdate, "notes", {}),
    (m.DailyReportActivityUpdate, "delay_reason", {}),
    (m.DelayUpdate, "description", {}),
    (m.SafetyEventUpdate, "closed_note", {}),
    (m.QcIssueUpdate, "resolution_notes", {}),
    (m.CrewUpdate, "notes", {}),
    (m.PhotoUpdate, "caption", {}),
    (m.CoordinationEventUpdate, "detail_text", {}),
])
def test_long_free_text_refused_with_a_plain_message(model, field, extra):
    ok = "x" * m.LONG_TEXT_MAX
    model(**extra, **{field: ok})  # exactly at the limit is fine
    with pytest.raises(ValidationError) as e:
        model(**extra, **{field: ok + "x"})
    msg = _detail(e.value)
    assert "too long" in msg and "20,000 characters" in msg, msg


def test_notes_message_reads_well():
    with pytest.raises(ValidationError) as e:
        m.DailyReportUpdate(notes=BIG)
    assert _detail(e.value) == "The notes are too long (at most 20,000 characters)."


def test_submit_payload_caps_notes_and_no_work_note():
    from routers.daily_reports_router import SubmitPayload
    SubmitPayload(notes="ok", no_work_note="rain all day")
    for key in ("notes", "no_work_note"):
        with pytest.raises(ValidationError) as e:
            SubmitPayload(**{key: "x" * (m.LONG_TEXT_MAX + 1)})
        assert "too long" in _detail(e.value)
    with pytest.raises(ValidationError) as e:
        SubmitPayload(no_work_note="x" * (m.LONG_TEXT_MAX + 1))
    assert _detail(e.value) == "The no work day note is too long (at most 20,000 characters)."


def test_existing_short_limits_keep_their_wording():
    assert validation_detail([{"type": "string_too_long", "loc": ("body", "trade"),
                               "ctx": {"max_length": 120}}]) == \
        "The trade is too long (at most 120 characters)."


def test_read_models_stay_unlimited_for_records_already_saved():
    # Stored data is never refused when it is read back.
    m.DailyReport.model_fields["notes"]  # exists
    assert not m.DailyReport.model_fields["notes"].metadata


# ------------------------------------------------------- 1b. generic edit
def test_generic_edit_refuses_long_text_for_known_and_unknown_fields():
    with pytest.raises(InvalidNumberError) as e:
        check_number_fields("delays", {"description": "x" * (m.LONG_TEXT_MAX + 1)})
    assert e.value.status_code == 422
    assert e.value.detail == "The description is too long (at most 20,000 characters)."
    # a field with its own smaller limit on the form keeps that limit
    from services import generic_edit_rules as ger

    class _Form(m.StrictModel):
        label: str = m.Field(max_length=120)
    monkey = {"test-kind": (_Form,)}
    orig = ger._entity_models
    ger._entity_models = lambda: monkey
    try:
        with pytest.raises(InvalidNumberError) as e:
            check_number_fields("test-kind", {"label": "x" * 121})
        assert e.value.detail == "The label is too long (at most 120 characters)."
        assert check_number_fields("test-kind", {"label": "x" * 120})
    finally:
        ger._entity_models = orig
    # a field no form knows still can't carry megabytes
    with pytest.raises(InvalidNumberError):
        check_number_fields("change-orders", {"some_free_field": BIG})
    with pytest.raises(InvalidNumberError):
        check_number_fields("not-a-kind", {"notes": BIG})


def test_generic_edit_normal_text_and_numbers_unchanged():
    out = check_number_fields("delays", {"description": "Crane down", "delay_days": "2"})
    assert out == {"description": "Crane down", "delay_days": 2}
    assert check_number_fields("crews", {"notes": "x" * m.LONG_TEXT_MAX})["notes"]


# ------------------------------------------------------ 1c. search indexer
def _old_split(body, limit=fc.MAX_BODY_CHARS):
    """The splitter as it was before 12/31/2026, for comparison."""
    body = body.strip()
    if len(body) <= limit:
        return [body] if body else []
    parts = re.split(r"(?=\[Voice intake)", body)
    if len(parts) == 1:
        parts = re.split(r"\n\s*\n", body)
    pieces, cur = [], ""
    for p in parts:
        p = p.strip()
        if not p:
            continue
        while len(p) > limit:
            if cur:
                pieces.append(cur)
                cur = ""
            pieces.append(p[:limit])
            p = p[limit:]
        if cur and len(cur) + 2 + len(p) > limit:
            pieces.append(cur)
            cur = p
        else:
            cur = f"{cur}\n\n{p}" if cur else p
    if cur:
        pieces.append(cur)
    return pieces


@pytest.mark.parametrize("body", [
    "", "short note", "a" * 6000, "a" * 6001, "b" * 59_999,
    "para one\n\n" + "c" * 7000 + "\n\npara three",
    "[Voice intake 1] " + "d" * 5000 + " [Voice intake 2] " + "e" * 9000,
    "\n\n".join(["f" * 3001] * 19),
])
def test_split_is_unchanged_under_the_cap(body):
    assert len(body) <= fc.MAX_RECORD_CHARS
    assert fc._split(body) == _old_split(body)


def test_split_and_text_are_capped_and_fast_for_huge_notes():
    t0 = time.perf_counter()
    text = fc._text(BIG)
    pieces = fc._split(text)
    assert time.perf_counter() - t0 < 2
    assert len(text) <= fc.MAX_FIELD_CHARS
    assert sum(len(p) for p in pieces) <= fc.MAX_RECORD_CHARS
    assert len(pieces) <= fc.MAX_RECORD_CHARS // fc.MAX_BODY_CHARS
    # one huge paragraph with no spaces at all
    assert len(fc._split("z" * 5_000_000)) == 10


def test_text_under_the_cap_is_unchanged():
    note = "Called Bob at 212-555-0100 about the slab.  " * 100
    assert fc._text(note) == fc._scrub(fc.clean(note))


def test_daily_report_chunk_for_a_huge_note_is_bounded():
    class Ctx:
        async def one(self, coll, filt, proj=None):
            if coll == "projects":
                return {"name": "Test project"}
            return None

        async def many(self, coll, filt):
            return []

    doc = {"id": "r1", "tenant_id": "t1", "project_id": "p1", "report_date": "2026-12-01",
           "status": "draft", "notes": BIG, "no_work_note": BIG, "is_no_work_day": True}
    res = asyncio.run(fc.chunk_daily_report(Ctx(), doc))
    bodies = [c.body for c in res.chunks if c.kind == "daily_report"]
    assert 1 <= len(bodies) <= 10
    assert sum(len(b) for b in bodies) <= fc.MAX_RECORD_CHARS


# -------------------------------------------------------- 2. project money
@pytest.mark.parametrize("model", [m.ProjectCreate, m.ProjectUpdate])
def test_contract_value_and_days_cannot_be_negative(model):
    base = {"name": "P"} if model is m.ProjectCreate else {}
    if model is m.ProjectCreate:
        base = {k: v for k, v in {"name": "P", "number": "1"}.items()
                if k in model.model_fields}
    model(**base, contract_value_usd=0, contract_days=0)
    model(**base, contract_value_usd=1_500_000.5, contract_days=400)
    with pytest.raises(ValidationError) as e:
        model(**base, contract_value_usd=-1)
    assert _detail(e.value) == "Contract value can't be negative."
    with pytest.raises(ValidationError) as e:
        model(**base, contract_days=-5)
    assert _detail(e.value) == "Contract days can't be negative."
    with pytest.raises(ValidationError) as e:
        model(**base, contract_value_usd=1e16)
    assert _detail(e.value) == "Contract value can be at most $10,000,000,000."


def test_money_elsewhere_still_allows_credits():
    assert m.ChangeOrderCreate.model_fields["amount_usd"].metadata[0].ge == -m.MONEY_MAX_USD


# ------------------------------------------------- 3. pre-check answers
def test_security_header_runs_outside_cors():
    from server import app
    from starlette.middleware.cors import CORSMiddleware
    from services.security_headers import SecurityHeadersMiddleware
    order = [mw.cls for mw in app.user_middleware]
    assert order.index(SecurityHeadersMiddleware) < order.index(CORSMiddleware)


def test_options_precheck_gets_cors_and_policy_headers_get_unchanged():
    from starlette.testclient import TestClient
    from server import app
    client = TestClient(app)  # no "with": startup tasks are not run
    r = client.options("/api/auth/me", headers={
        "Origin": "https://example.test",
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "content-type",
    })
    assert r.status_code == 200
    assert r.headers.get("access-control-allow-origin") == "https://example.test"
    assert "POST" in r.headers.get("access-control-allow-methods", "")
    assert "default-src 'none'" in r.headers.get("content-security-policy", "")
    g = client.get("/api/no-such-route-1231", headers={"Origin": "https://example.test"})
    assert g.status_code == 404
    assert g.headers.get("access-control-allow-origin")  # CORS as before
    assert "default-src 'none'" in g.headers.get("content-security-policy", "")


# ----------------------------------------------------- 4. damaged photos
def _picture(fmt, size=(320, 240), **kw):
    from PIL import Image
    img = Image.effect_noise(size, 40).convert("P" if fmt == "GIF" else "RGB")
    b = io.BytesIO()
    img.save(b, fmt, **kw)
    return b.getvalue()


def _heif_ready():
    try:
        import pillow_heif  # noqa: F401
        return True
    except Exception:
        return False


@pytest.mark.parametrize("fmt,kw,ctype", [
    ("JPEG", {}, "image/jpeg"),
    ("JPEG", {"progressive": True}, "image/jpeg"),
    ("PNG", {}, "image/png"),
    ("WEBP", {}, "image/webp"),
    ("GIF", {}, "image/gif"),
    ("HEIF", {}, "image/heic"),
    ("AVIF", {}, "image/avif"),
])
def test_whole_photos_pass_and_cut_off_ones_are_refused(fmt, kw, ctype):
    if fmt in ("HEIF", "AVIF") and not _heif_ready():
        pytest.skip("pillow_heif not installed")
    try:
        body = _picture(fmt, **kw)
    except Exception as exc:  # pragma: no cover - encoder missing
        pytest.skip(f"cannot write {fmt}: {exc}")
    assert image_check.inspect_photo(body, "site.jpg") == (None, ctype)
    problem, got = image_check.inspect_photo(body[: len(body) * 2 // 3], "site.jpg")
    assert got is None and problem.startswith('"site.jpg" ')


def test_cut_off_jpeg_message_is_plain():
    body = _picture("JPEG", (800, 600))
    problem = image_check.photo_problem(body[: len(body) // 2], "IMG_1.jpg")
    assert problem == ('"IMG_1.jpg" looks damaged or only partly uploaded. '
                       "Please take or upload the photo again.")


def test_cut_off_photo_refused_even_after_the_pdf_library_loosened_pillow():
    # WeasyPrint turns ImageFile.LOAD_TRUNCATED_IMAGES on when imported.
    from PIL import ImageFile
    body = _picture("JPEG", (800, 600))
    before = ImageFile.LOAD_TRUNCATED_IMAGES
    ImageFile.LOAD_TRUNCATED_IMAGES = True
    try:
        assert "looks damaged" in image_check.photo_problem(body[: len(body) // 2])
        assert image_check.photo_problem(body) is None
        assert ImageFile.LOAD_TRUNCATED_IMAGES is True  # put back as it was
    finally:
        ImageFile.LOAD_TRUNCATED_IMAGES = before


def test_mpo_still_passes():
    from PIL import Image
    frames = [Image.effect_noise((64, 48), 30).convert("RGB") for _ in range(2)]
    b = io.BytesIO()
    try:
        frames[0].save(b, "MPO", save_all=True, append_images=frames[1:])
    except Exception as exc:  # pragma: no cover - older Pillow
        pytest.skip(f"cannot write MPO: {exc}")
    assert image_check.inspect_photo(b.getvalue()) == (None, "image/jpeg")


def test_full_check_of_a_phone_size_jpeg_is_quick():
    body = _picture("JPEG", (4000, 3000))
    t0 = time.perf_counter()
    assert image_check.photo_problem(body) is None
    assert time.perf_counter() - t0 < 1.5
