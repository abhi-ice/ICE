"""Export fixes from the 12/08/2026 regression (findings 29, 32, 88, 92;
also the PDF parts of 65 and 93).

  * Report PDF: the signature is the person who submitted / prepared /
    opened / created the report, blank when none is recorded -- never the
    person downloading it. MM/DD/YYYY dates, plain status words, weather
    rounded like the screen (whole degrees and mph, rain to 2 decimals, no
    "precip 0in" when nothing was entered), and an audit trail with names,
    MM/DD/YYYY h:mm AM times and the changes made after submit with their
    reasons.
  * Photo evidence pack: pictures in the PDF, readable times and wording,
    full fingerprints; ZIP files named by what they are (.jpg / .png ...).
  * Audit extract CSV: a Person column with names.
  * Two-week grid header and task Excel dates: MM/DD/YYYY (real date cells
    in the task Excel).
  * Search labels: "Daily report 12/13/2025".

Offline parts reuse the fake-database harness from
test_project_access_dr_routes; the audit extract gather and the real PDF
render need the WSL test env (local MongoDB, WeasyPrint).

Run (Git Bash):
  MSYS_NO_PATHCONV=1 wsl -e bash <rt.sh> \
      /mnt/c/Users/admin/Desktop/ICE/backend tests/test_regression_1208_exports.py -q
"""
import asyncio
import csv
import importlib
import importlib.util
import io
import os
import re
import uuid
import zipfile

import pytest
from fastapi import Depends, FastAPI
from fastapi.testclient import TestClient

from services import project_access as pa

_HERE = os.path.dirname(os.path.abspath(__file__))
_spec = importlib.util.spec_from_file_location(
    "_dr_routes_harness_exports_1208", os.path.join(_HERE, "test_project_access_dr_routes.py"))
D = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(D)  # not added to sys.modules

A, P1 = D.A, D.P1
db = D.db  # the harness's fake database fixture

ISO_DATE = re.compile(r"20\d\d-\d\d-\d\d")


def _visible(html):
    """The page text a reader sees (style sheet and code comments removed)."""
    return re.sub(r"<style>.*?</style>|<!--.*?-->", "", html, flags=re.S)


@pytest.fixture
def client(db, monkeypatch):
    it6 = importlib.import_module("routers.iter6_router")
    monkeypatch.setattr(it6, "get_db", lambda: db)
    from fastapi import APIRouter
    api = APIRouter(prefix="/api")
    for name in D.ROUTERS + ["routers.iter6_router"]:
        api.include_router(importlib.import_module(name).router)
    app = FastAPI()
    app.include_router(api, dependencies=[Depends(pa.enforce_project_scope)])
    return TestClient(app)


@pytest.fixture
def pdf_html(monkeypatch):
    seen = {}

    async def _render(html, *a, **k):
        seen["html"] = html
        return b"%PDF-fake"
    import services.pdf_safety as ps
    monkeypatch.setattr(ps, "arender_pdf", _render)
    return seen


def _dr(db, rid):
    return next(x for x in db.daily_reports.docs if x["id"] == rid)


def _signature(html):
    m = re.search(r"<th>Signature</th><td>(.*?)</td>", html)
    assert m, "signature cell missing"
    return m.group(1)


def _export(client, rid, uid, mode="internal"):
    r = client.get(f"/api/daily-reports/{rid}/pdf-rich", params={"mode": mode}, headers=D._h(uid))
    assert r.status_code == 200, r.text[:300]


# ------------------------------------------------------------ #88 signature
def test_signature_is_blank_not_the_downloader(client, db, pdf_html):
    dr = _dr(db, "dr1")
    for f in ("submitted_by", "prepared_by", "opened_by", "created_by"):
        dr.pop(f, None)
    for uid in ("viewer1", "pm1", "super1", "admin1"):
        _export(client, "dr1", uid)
        assert _signature(pdf_html["html"]) == "", uid


def test_signature_order_submitter_preparer_opener_creator(client, db, pdf_html):
    dr = _dr(db, "dr1")
    dr.update({"created_by": "foreman1"})
    _export(client, "dr1", "viewer1")
    assert _signature(pdf_html["html"]) == "Foreman1"
    dr.update({"opened_by": "pm1"})
    _export(client, "dr1", "viewer1")
    assert _signature(pdf_html["html"]) == "Pm1"
    dr.update({"prepared_by": "super1"})
    _export(client, "dr1", "admin1")
    assert _signature(pdf_html["html"]) == "Super1"
    dr.update({"submitted_by": "pe1"})
    _export(client, "dr1", "admin1")
    assert _signature(pdf_html["html"]) == "Pe1"
    # An id with no person on file is skipped, not printed.
    dr.update({"submitted_by": "gone-user"})
    _export(client, "dr1", "admin1")
    assert _signature(pdf_html["html"]) == "Super1"


# ------------------------------------------------------------ #32 / #93 weather
def test_weather_line_rounding_and_blank_fields():
    from routers.iter6_router import weather_line
    line = weather_line({"weather_conditions": "Sunny", "weather_temp_high_f": 83.7,
                         "weather_temp_low_f": 61.8, "weather_wind_mph": 12.2,
                         "weather_precipitation_in": 0.123})
    assert line == "Sunny · high 84°F / low 62°F · precipitation 0.12 in · wind 12 mph"
    # Half rounds up like the screen.
    assert "high 83°F" in weather_line({"weather_temp_high_f": 82.5})
    # Nothing entered for rain or wind: left out (no "precip 0in").
    line = weather_line({"weather_temp_high_f": 41, "weather_temp_low_f": 30})
    assert line == "Conditions not recorded · high 41°F / low 30°F"
    assert "precip" not in line and "wind" not in line
    # An entered zero is shown.
    assert "precipitation 0.00 in" in weather_line({"weather_precipitation_in": 0})
    assert weather_line({"weather_wind_mph": "nan"}) == "Conditions not recorded"


# ------------------------------------------------------------ #92 / #65 report PDF text
def _seed_submitted_report(db):
    dr = _dr(db, "dr1s")
    dr.update({"report_date": "2026-09-09", "status": "submitted", "submitted_by": "super1",
               "submitted_at": "2026-09-09T21:00:00+00:00", "prepared_by": "super1",
               "weather_conditions": "Partly cloudy", "weather_temp_high_f": 83.7,
               "weather_temp_low_f": 61.8, "weather_wind_mph": 12.2,
               "weather_precipitation_in": None})
    db.daily_report_activities.docs.append({
        "id": "actS", "daily_report_id": "dr1s", "activity_code": "E110", "position": 1,
        "activity_description": "Plumbing rough-in", "status_at_end_of_day": "in_progress",
        "pct_complete_start_of_day": 10, "pct_complete_end_of_day": 30})
    db.daily_report_activities.docs.append({
        "id": "actN", "daily_report_id": "dr1s", "activity_code": "E120", "position": 2,
        "activity_description": "Framing", "status_at_end_of_day": None})
    db.audit_log.docs += [
        {"tenant_id": A, "table_name": "daily_reports", "record_id": "dr1s", "op": "INSERT",
         "actor_id": "super1", "created_at": "2026-09-09T12:05:00+00:00"},
        {"tenant_id": A, "table_name": "daily_reports", "record_id": "dr1s", "op": "UPDATE",
         "actor_id": "pm1", "created_at": "2026-09-09T21:00:00+00:00"},
        # Changed after submit, on the activity row, with its reason.
        {"tenant_id": A, "table_name": "daily_report_activities", "record_id": "actS",
         "op": "ACTIVITY_GRID_EDITED_POST_SUBMIT", "actor_id": "pm1",
         "created_at": "2026-09-10T14:30:00+00:00",
         "after_data": {"edit_reason": "Corrected the end of day percent after the walk"}},
        # Before the submit: not a post-submit change.
        {"tenant_id": A, "table_name": "daily_report_activities", "record_id": "actS",
         "op": "ACTIVITY_GRID_EDITED_POST_SUBMIT", "actor_id": "pm1",
         "created_at": "2026-09-09T13:00:00+00:00",
         "after_data": {"edit_reason": "Should not be listed here"}},
    ]
    return dr


def test_internal_pdf_dates_words_names_and_reasons(client, db, pdf_html):
    _seed_submitted_report(db)
    _export(client, "dr1s", "pm1")
    html = pdf_html["html"]
    assert "Date: <b>09/09/2026</b>" in html
    assert not ISO_DATE.search(_visible(html)), ISO_DATE.search(_visible(html)).group(0)
    assert "in_progress" not in html and "not_started" not in html
    assert ">In progress<" in html and ">Not started<" in html
    assert ">Submitted<" in html  # status pill in words
    # Weather like the screen, no rain line when none was entered.
    assert "high 84°F / low 62°F" in html and "wind 12 mph" in html
    assert "precip" not in html
    # Audit trail: names, local times, post-submit change with its reason.
    assert "Audit trail (3)" in html
    assert "Activity changed after submit" in html
    assert "Corrected the end of day percent after the walk" in html
    assert "Should not be listed here" not in html
    assert "09/10/2026 10:30 AM" in html  # 14:30 UTC on the New York clock
    assert "09/09/2026 8:05 AM" in html
    assert ">Super1<" in html and ">Pm1<" in html
    assert ">super1<" not in html and ">pm1<" not in html
    assert "<th>Reason</th>" in html


def _pdf_text_and_images(blob):
    pdfplumber = pytest.importorskip("pdfplumber")
    with pdfplumber.open(io.BytesIO(blob)) as doc:
        text = "\n".join((p.extract_text() or "") for p in doc.pages)
        images = sum(len(p.images) for p in doc.pages)
    return text, images


def test_internal_pdf_real_render_text(client, db):
    pytest.importorskip("weasyprint")
    _seed_submitted_report(db)
    r = client.get("/api/daily-reports/dr1s/pdf-rich", params={"mode": "internal"},
                   headers=D._h("viewer1"))
    assert r.status_code == 200 and r.content[:4] == b"%PDF"
    text, _ = _pdf_text_and_images(r.content)
    flat = " ".join(text.split())
    assert "Date: 09/09/2026" in flat
    assert not ISO_DATE.search(flat)
    assert "in_progress" not in flat and "not_started" not in flat
    assert "In progress" in flat and "Not started" in flat
    assert "high 84°F / low 62°F" in flat and "precip" not in flat
    assert "Super1" in flat and "Viewer1" not in flat  # signer is the submitter


def test_external_pdf_has_no_audit_trail(client, db, pdf_html):
    _seed_submitted_report(db)
    _export(client, "dr1s", "pm1", mode="external")
    html = pdf_html["html"]
    assert "Audit trail" not in html and "Corrected the end of day" not in html
    assert "Date: <b>09/09/2026</b>" in html and not ISO_DATE.search(_visible(html))


def test_viewer_internal_pdf_hides_post_submit_reasons(client, db, pdf_html):
    _seed_submitted_report(db)
    _export(client, "dr1s", "viewer1")
    html = pdf_html["html"]
    assert "Corrected the end of day" not in html
    assert "Audit trail (2)" in html


# ------------------------------------------------------------ #29 evidence pack
def _png(color=(200, 30, 30)):
    from PIL import Image
    b = io.BytesIO()
    Image.new("RGB", (64, 48), color).save(b, format="PNG")
    return b.getvalue()


def _jpg():
    from PIL import Image
    b = io.BytesIO()
    Image.new("RGB", (64, 48), (30, 30, 200)).save(b, format="JPEG")
    return b.getvalue()


def _pack_payload(tid):
    sha = "a" * 64
    return {
        "tenant_id": tid, "project_id": "proj-xyz12345", "project_name": "Clinic",
        "project_timezone": "America/New_York", "is_cui_project": False,
        "filters": {}, "filter_hash": uuid.uuid4().hex[:16],
        "generated_at": "2026-12-08T13:35:41.832391+00:00",
        "chain_of_custody_hash": "b" * 64, "count": 3,
        "rows": [
            {"id": "ph1", "storage_path": f"app/photos/{tid}/one.bin", "photo_class": "progress",
             "caption": "Slab pour", "captured_at": "2026-12-08T13:35:41.832391+00:00",
             "evidentiary_flag": False, "sha256_hash": sha},
            {"id": "ph2", "storage_path": f"app/photos/{tid}/two", "photo_class": "safety_concern",
             "caption": "[dev stub] fake", "captured_at": "2026-12-08T14:00:00+00:00",
             "evidentiary_flag": True, "sha256_hash": "c" * 64},
            # Another company's file: never read.
            {"id": "ph3", "storage_path": "app/photos/other-co/x.jpg", "photo_class": None,
             "captured_at": None, "sha256_hash": None},
        ],
    }


@pytest.fixture
def fake_store(monkeypatch):
    from services import storage, photo_thumbs
    files = {}
    reads = []

    async def _get(key):
        reads.append(key)
        if key not in files:
            raise FileNotFoundError(key)
        return files[key]

    async def _put(key, data, ct):
        files[key] = (data, ct)
        return {}
    monkeypatch.setattr(storage, "aget_object", _get)
    monkeypatch.setattr(storage, "aput_object", _put)
    photo_thumbs._CACHE.clear()
    return files, reads


def _render_pack(monkeypatch, fmt, payload):
    from services import exhibit_exports as ex

    async def _gather(**kw):
        return payload
    monkeypatch.setattr(ex, "gather_photo_evidence", _gather)
    return asyncio.run(ex.render_photo_evidence_pack(
        tenant_id=payload["tenant_id"], project_id=payload["project_id"], fmt=fmt))


def test_zip_photos_named_by_type(monkeypatch, fake_store):
    files, reads = fake_store
    tid = "t-" + uuid.uuid4().hex[:8]
    payload = _pack_payload(tid)
    files[f"app/photos/{tid}/one.bin"] = (_png(), "application/octet-stream")
    files[f"app/photos/{tid}/two"] = (_jpg(), None)
    blob, ct, fn = _render_pack(monkeypatch, "zip", payload)
    assert ct == "application/zip" and fn.endswith(".zip")
    z = zipfile.ZipFile(io.BytesIO(blob))
    names = set(z.namelist())
    assert "photos/ph1.png" in names and "photos/ph2.jpg" in names
    assert not any(n.endswith(".bin") for n in names)
    assert not any("other-co" in k for k in reads)
    import json
    man = json.loads(z.read("manifest.json"))
    by_id = {p["id"]: p for p in man["photos"]}
    assert by_id["ph1"]["file"] == "photos/ph1.png" and by_id["ph3"]["file"] is None


def test_photo_extension_signatures():
    from services.exhibit_exports import photo_extension as pe
    assert pe(b"\xff\xd8\xff\xe0rest") == ".jpg"
    assert pe(b"\x89PNG\r\n\x1a\nrest") == ".png"
    assert pe(b"RIFF\x00\x00\x00\x00WEBPVP8 ") == ".webp"
    assert pe(b"\x00\x00\x00\x18ftypheic\x00\x00") == ".heic"
    assert pe(b"\x00\x00\x00\x18ftypmif1\x00\x00") == ".heic"
    assert pe(b"????", "image/png") == ".png"
    assert pe(b"????", None, "app/photos/t/x.JPEG") == ".jpg"
    assert pe(b"????") == ".bin"


def test_docx_pack_has_pictures_and_plain_words(monkeypatch, fake_store):
    files, _ = fake_store
    tid = "t-" + uuid.uuid4().hex[:8]
    payload = _pack_payload(tid)
    files[f"app/photos/{tid}/one.bin"] = (_png(), "image/png")
    files[f"app/photos/{tid}/two"] = (_jpg(), "image/jpeg")
    blob, ct, fn = _render_pack(monkeypatch, "docx", payload)
    z = zipfile.ZipFile(io.BytesIO(blob))
    media = [n for n in z.namelist() if n.startswith("word/media/")]
    assert len(media) == 2
    from docx import Document
    text = "\n".join(p.text for p in Document(io.BytesIO(blob)).paragraphs)
    assert "Marked as evidence: No" in text and "Marked as evidence: Yes" in text
    assert "Evidentiary" not in text and "False" not in text
    assert "a" * 64 in text and "b" * 64 in text  # full fingerprints
    assert "12/08/2026 8:35 AM" in text
    assert not ISO_DATE.search(text)
    assert "[dev stub]" not in text and "Safety concern" in text


def test_pdf_pack_html_has_pictures(monkeypatch, fake_store):
    files, _ = fake_store
    tid = "t-" + uuid.uuid4().hex[:8]
    payload = _pack_payload(tid)
    files[f"app/photos/{tid}/one.bin"] = (_png(), "image/png")
    files[f"app/photos/{tid}/two"] = (_jpg(), "image/jpeg")
    seen = {}
    import services.pdf_safety as ps

    def _render(html, *a, **k):
        seen["html"] = html
        return b"%PDF-fake"
    monkeypatch.setattr(ps, "render_pdf", _render)
    try:
        import weasyprint  # noqa: F401
    except Exception:
        pytest.skip("WeasyPrint not installed here (runs in the WSL test env)")
    _render_pack(monkeypatch, "pdf", payload)
    html = seen["html"]
    assert html.count("<img class='pic'") == 2
    assert "Picture not available" in html  # the other company's photo
    assert "Marked as evidence: No" in html and "Marked as evidence: Yes" in html
    assert "Evidentiary" not in html
    assert "a" * 64 in html and "b" * 64 in html and "…" not in html
    assert "12/08/2026 8:35 AM" in html and not ISO_DATE.search(html)


@pytest.mark.skipif(not os.environ.get("MONGO_URL"), reason="real PDF render runs in the WSL test env")
def test_pdf_pack_real_render_embeds_images(monkeypatch, fake_store):
    try:
        import weasyprint  # noqa: F401
    except Exception:
        pytest.skip("WeasyPrint not installed")
    files, _ = fake_store
    tid = "t-" + uuid.uuid4().hex[:8]
    payload = _pack_payload(tid)
    files[f"app/photos/{tid}/one.bin"] = (_png(), "image/png")
    files[f"app/photos/{tid}/two"] = (_jpg(), "image/jpeg")
    blob, ct, _ = _render_pack(monkeypatch, "pdf", payload)
    assert ct == "application/pdf" and blob[:4] == b"%PDF"
    text, images = _pdf_text_and_images(blob)
    assert images == 2
    flat = " ".join(text.split())
    assert "Marked as evidence: No" in flat and "Evidentiary" not in flat
    assert "12/08/2026 8:35 AM" in flat and not ISO_DATE.search(flat)


# ------------------------------------------------------------ #32 audit CSV
def test_audit_csv_has_person_names_and_readable_time():
    from services.exhibit_exports import render_audit_csv
    out = render_audit_csv({
        "project_timezone": "America/New_York",
        "actor_names": {"u-1": "Pat Rivera"},
        "rows": [
            {"created_at": "2026-12-08T13:35:41+00:00", "op": "UPDATE", "table_name": "tasks",
             "record_id": "r1", "actor_id": "u-1", "hash": "h", "prev_hash": ""},
            {"created_at": "2026-12-08T13:36:00+00:00", "op": "UPDATE", "table_name": "tasks",
             "record_id": "r2", "actor_id": "u-gone", "hash": "h2", "prev_hash": "h"},
        ]}).decode()
    rows = list(csv.reader(io.StringIO(out)))
    assert rows[0][-2:] == ["When", "Person"]
    assert rows[1][-2:] == ["12/08/2026 8:35 AM", "Pat Rivera"]
    assert rows[2][-1] == "Unknown person"
    assert rows[1][0] == "2026-12-08T13:35:41+00:00"  # stored value kept


_HAS_DB = bool(os.environ.get("MONGO_URL")) and (os.environ.get("DB_NAME") or "").startswith(
    ("test_", "ice_test", "unit_"))


@pytest.mark.skipif(not _HAS_DB, reason="needs the local test MongoDB")
def test_audit_extract_gather_names_people(monkeypatch):
    from motor.motor_asyncio import AsyncIOMotorClient
    from services import exhibit_exports as ex

    async def go():
        # Own client: other test files replace database.get_db for good.
        client = AsyncIOMotorClient(os.environ["MONGO_URL"])
        d = client[os.environ["DB_NAME"]]
        monkeypatch.setattr(ex, "get_db", lambda: d)
        tid = "t-aud-" + uuid.uuid4().hex[:8]
        pid = "p-" + uuid.uuid4().hex[:8]
        try:
            await d.users.insert_one({"id": "u-" + tid, "tenant_id": tid, "full_name": "Pat Rivera"})
            await d.projects.insert_one({"id": pid, "tenant_id": tid, "timezone": "America/Chicago"})
            await d.audit_log.insert_one({"tenant_id": tid, "op": "UPDATE", "table_name": "tasks",
                                          "record_id": "r1", "actor_id": "u-" + tid,
                                          "created_at": "2026-12-08T13:35:41+00:00",
                                          "after_data": {"project_id": pid}})
            blob, ct, _ = await ex.render_audit_extract(tenant_id=tid, project_id=pid, fmt="csv")
            rows = list(csv.reader(io.StringIO(blob.decode())))
            assert rows[1][-2:] == ["12/08/2026 7:35 AM", "Pat Rivera"]
        finally:
            for c in ("users", "projects", "audit_log"):
                await d[c].delete_many({"tenant_id": tid})
            client.close()
    asyncio.run(go())


# ------------------------------------------------------------ #32 grid, #92 task Excel
def test_grid_header_dates_mm_dd_yyyy():
    from datetime import date
    from services.lookahead_grid_export import _mdy
    assert _mdy(date(2026, 12, 7)) == "12/07/2026"
    assert _mdy(None) == ""


def test_task_excel_dates_are_real_dates():
    import datetime as dt
    import openpyxl
    from services import tasks_exports as te
    payload = {"project": {"name": "Test"}, "generated_at": "2026-11-30T18:05:00+00:00", "count": 2,
               "rows": [{"activity_code": "E100", "planned_start": "2026-11-02",
                         "planned_finish": "2026-12-04"},
                        {"activity_code": "E200", "planned_start": "not a date"}]}
    ws = openpyxl.load_workbook(io.BytesIO(te.render_tasks_xlsx(payload))).active
    col = {key: i for i, (key, _) in enumerate(te.TASKS_COLUMNS, start=1)}
    c = ws.cell(row=3, column=col["planned_start"])
    assert c.value == dt.datetime(2026, 11, 2) and c.number_format == "mm/dd/yyyy"
    assert ws.cell(row=4, column=col["planned_start"]).value == "not a date"
    for row in ws.iter_rows(min_row=3):
        for cell in row:
            assert not (isinstance(cell.value, str) and ISO_DATE.fullmatch(cell.value))


# ------------------------------------------------------------ #92 search labels
def test_search_labels_show_mm_dd_yyyy():
    from services.search import query as Q
    assert Q._label({"title": "Daily report 2025-12-13"}) == "Daily report 12/13/2025"
    assert Q._label({"title": "Activity E110 - Pour (2026-09-09)"}) == "Activity E110 - Pour (09/09/2026)"
    assert Q._label({"title": "Manpower - Daily report 2026-01-02"}).endswith("01/02/2026")
    # Not a date: left alone.
    assert Q._label({"title": "Drawing 12-2025-13"}) == "Drawing 12-2025-13"
