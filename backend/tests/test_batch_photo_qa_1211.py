"""Batch photo upload QA follow-ups (12/11/2026), backend half.

Covers:
  * M2  POST /photo-tray says "deduplicated" when it hands back an existing
        tray entry (exact copy or near-identical shot) instead of storing one.
  * m2  archived tray entries are skipped by the duplicate check, so an
        archived photo can be uploaded (and added) again.
  * m8  a file that does not open as an image is refused with a plain 422
        naming the file; HEIC/HEIF is accepted by its file signature; empty
        and over-25 MB checks still apply.
  * M3 / m1 / m9  POST /photo-tags stores "caption" and the "What was
        happening in the photos?" answer ("event_type") when it creates the
        photo; a tray entry already on the same row comes back with
        already_tagged=true and its caption is NOT changed.
  * Locked report: a new photo still needs the reason; the queued replay
        (which sends add_reason) works with the new fields; an already-tagged
        replay needs no new reason.
  * m10 removing the last tag never brings an archived tray entry back.
  * M4  the rich daily report PDF prints every photo up to 200, shows the
        true total and says how many were left out past the cap.

Offline: a small in-memory fake database stands in for Mongo; storage, AI
and PDF rendering are replaced with fakes.
"""
import asyncio
import io
import re

import pytest
from fastapi import HTTPException
from pydantic import ValidationError


# ---------------------------------------------------------------------
# Tiny in-memory Mongo stand-in
# ---------------------------------------------------------------------

def _match(doc: dict, flt: dict) -> bool:
    for k, v in (flt or {}).items():
        if k == "$or":
            if not any(_match(doc, b) for b in v):
                return False
            continue
        val = doc.get(k)
        if isinstance(v, dict):
            for op, arg in v.items():
                if op == "$in" and val not in arg:
                    return False
                if op == "$nin" and val in arg:
                    return False
                if op == "$ne" and val == arg:
                    return False
                if op == "$gte" and (val is None or val < arg):
                    return False
        elif val != v:
            return False
    return True


class _Cursor:
    def __init__(self, docs):
        self._docs = docs

    def sort(self, key, direction=1):
        self._docs = sorted(self._docs, key=lambda d: str(d.get(key) or ""),
                            reverse=(direction == -1))
        return self

    def limit(self, *_a, **_k):
        return self

    async def to_list(self, n=None):
        return [dict(d) for d in self._docs[: n or None]]


class _Result:
    def __init__(self, n=0):
        self.deleted_count = n
        self.modified_count = n
        self.matched_count = n


class FakeCollection:
    def __init__(self):
        self.docs: list[dict] = []

    async def find_one(self, flt=None, _proj=None, **_k):
        for d in self.docs:
            if _match(d, flt):
                return dict(d)
        return None

    def find(self, flt=None, _proj=None, **_k):
        return _Cursor([d for d in self.docs if _match(d, flt)])

    async def count_documents(self, flt=None, **_k):
        return sum(1 for d in self.docs if _match(d, flt))

    async def insert_one(self, doc):
        self.docs.append(dict(doc))
        return _Result(1)

    async def delete_one(self, flt):
        for i, d in enumerate(self.docs):
            if _match(d, flt):
                del self.docs[i]
                return _Result(1)
        return _Result(0)

    async def update_one(self, flt, upd, **_k):
        for d in self.docs:
            if _match(d, flt):
                d.update(upd.get("$set") or {})
                return _Result(1)
        return _Result(0)

    async def update_many(self, flt, upd, **_k):
        n = 0
        for d in self.docs:
            if _match(d, flt):
                d.update(upd.get("$set") or {})
                n += 1
        return _Result(n)


class FakeDB:
    def __init__(self):
        self._cols: dict[str, FakeCollection] = {}

    def __getattr__(self, name):
        if name.startswith("_"):
            raise AttributeError(name)
        return self._cols.setdefault(name, FakeCollection())

    def __getitem__(self, name):
        return self._cols.setdefault(name, FakeCollection())


TENANT = "t1"
ADMIN = {"tenant_id": TENANT, "request_id": "r1",
         "user": {"id": "u1", "role": "admin", "full_name": "Pat"}}


def _png_bytes(color=(200, 30, 30), size=(64, 48)) -> bytes:
    from PIL import Image
    buf = io.BytesIO()
    Image.new("RGB", size, color).save(buf, format="PNG")
    return buf.getvalue()


def _heic_bytes() -> bytes:
    # A real (tiny) HEIC picture: since 12/30/2026 the header alone is not
    # enough, the file must open with the HEIC decoder.
    import pillow_heif
    from PIL import Image
    pillow_heif.register_heif_opener()
    buf = io.BytesIO()
    Image.new("RGB", (64, 48), (9, 90, 200)).save(buf, "HEIF")
    return buf.getvalue()


@pytest.fixture
def env(monkeypatch):
    """photo_tray_router + edit_permissions wired to one fake db."""
    import audit
    import routers.photo_tray_router as ptr
    import services.edit_permissions as ep
    import services.no_work_day as nwd
    import services.photo_ai as photo_ai
    import services.project_scope as project_scope

    db = FakeDB()
    audits: list[dict] = []
    stored: list[str] = []

    async def _audit(**k):
        audits.append(k)

    async def _ok(*_a, **_k):
        return None

    async def _put(path, body, ct):
        stored.append(path)

    async def _safety(**_k):
        return {"safe_to_analyze": False, "reason": "tests"}

    monkeypatch.setattr(ptr, "get_db", lambda: db)
    monkeypatch.setattr(ep, "get_db", lambda: db)
    monkeypatch.setattr(ptr, "write_audit", _audit)
    monkeypatch.setattr(audit, "write_audit", _audit)
    monkeypatch.setattr(ptr, "check_project_access", _ok)
    monkeypatch.setattr(ptr, "aput_object", _put)
    monkeypatch.setattr(ptr, "record_file", _ok)
    monkeypatch.setattr(project_scope, "require_project", _ok)
    monkeypatch.setattr(photo_ai, "check_cui_safety", _safety)
    monkeypatch.setattr(nwd, "clear_no_work_day_if_work_added", _ok)
    return ptr, db, audits, stored


def _upload(ptr, body: bytes, name="site.png", ctx=ADMIN):
    from starlette.datastructures import UploadFile
    f = UploadFile(file=io.BytesIO(body), filename=name)
    return asyncio.run(ptr.upload_to_tray(
        project_id="p1", capture_source="manual_upload", file=f, bg=None, ctx=ctx,
    ))


def _seed_report(db, status="draft"):
    db.daily_reports.docs.append({
        "id": "dr1", "tenant_id": TENANT, "project_id": "p1", "status": status,
        "prepared_by": "u1", "created_by": "u1", "report_date": "2026-11-02",
    })
    db.daily_report_activities.docs.append({"id": "row1", "daily_report_id": "dr1"})
    db.daily_report_activities.docs.append({"id": "row2", "daily_report_id": "dr1"})


def _seed_tray(db, tid="tray1", status="untagged"):
    db.photo_tray.docs.append({
        "id": tid, "tenant_id": TENANT, "project_id": "p1", "status": status,
        "storage_key": f"ice/tray/{TENANT}/{tid}.jpg",
        "uploaded_at": "2026-11-02T10:00:00+00:00", "uploaded_by": "u1",
    })


def _tag(ptr, **over):
    from models import PhotoTagCreate
    body = {"tray_photo_id": "tray1", "daily_report_id": "dr1",
            "daily_report_activity_id": "row1"}
    body.update(over)
    return asyncio.run(ptr.create_photo_tag(PhotoTagCreate(**body), ctx=ADMIN))


# ---------------------------------------------------------------------
# M2 + m2: deduplicated flag, archived entries skipped
# ---------------------------------------------------------------------

def test_first_upload_is_new_and_second_is_deduplicated(env):
    ptr, db, _a, stored = env
    body = _png_bytes()
    first = _upload(ptr, body)
    assert first.deduplicated is False
    again = _upload(ptr, body, name="copy.png")
    assert again.deduplicated is True
    assert again.id == first.id
    assert len(db.photo_tray.docs) == 1
    assert len(stored) == 1
    # The flag is part of the JSON reply.
    assert again.model_dump()["deduplicated"] is True


def test_near_identical_photo_is_deduplicated(env, monkeypatch):
    ptr, db, _a, _s = env
    first = _upload(ptr, _png_bytes((200, 30, 30)))
    # A slightly brighter copy: different bytes, same perceptual hash.
    monkeypatch.setattr(ptr, "_extract_image_meta",
                        lambda b: {"sha256": "other", "phash": db.photo_tray.docs[0]["phash"],
                                   "width": 1, "height": 1, "exif_taken_at": None,
                                   "exif_gps_lat": None, "exif_gps_lng": None})
    second = _upload(ptr, _png_bytes((205, 32, 32)))
    assert second.deduplicated is True
    assert second.id == first.id


def test_archived_exact_match_stores_a_new_entry(env):
    ptr, db, _a, stored = env
    body = _png_bytes()
    first = _upload(ptr, body)
    db.photo_tray.docs[0]["status"] = "archived"
    again = _upload(ptr, body)
    assert again.deduplicated is False
    assert again.id != first.id
    assert again.status == "untagged"
    assert len(db.photo_tray.docs) == 2
    assert len(stored) == 2


def test_find_dedup_skips_archived_for_both_checks(env):
    ptr, db, _a, _s = env
    from models import utc_now
    db.photo_tray.docs.append({
        "id": "old", "tenant_id": TENANT, "project_id": "p1", "status": "archived",
        "sha256": "abc", "phash": "ffff", "uploaded_at": utc_now().isoformat(),
    })
    assert asyncio.run(ptr._find_dedup(TENANT, "p1", "abc", None)) is None
    assert asyncio.run(ptr._find_dedup(TENANT, "p1", None, "ffff")) is None
    db.photo_tray.docs[0]["status"] = "fully_tagged"
    assert asyncio.run(ptr._find_dedup(TENANT, "p1", "abc", None))["id"] == "old"
    assert asyncio.run(ptr._find_dedup(TENANT, "p1", None, "ffff"))["id"] == "old"


# ---------------------------------------------------------------------
# m8: files that are not images
# ---------------------------------------------------------------------

def test_text_file_renamed_jpg_is_refused_with_plain_message(env):
    ptr, db, _a, stored = env
    with pytest.raises(HTTPException) as ei:
        _upload(ptr, b"this is just some notes\n" * 20, name="notes.jpg")
    assert ei.value.status_code == 422
    assert '"notes.jpg" is not a photo' in ei.value.detail
    assert "could not be opened as an image" in ei.value.detail
    assert db.photo_tray.docs == [] and stored == []


def test_pdf_file_is_refused(env):
    ptr, _db, _a, _s = env
    with pytest.raises(HTTPException) as ei:
        _upload(ptr, b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n1 0 obj\n<<>>\nendobj\n", name="a.jpg")
    assert ei.value.status_code == 422


def test_heic_is_accepted_by_signature(env):
    ptr, db, _a, stored = env
    out = _upload(ptr, _heic_bytes(), name="IMG_0001.HEIC")
    assert out.deduplicated is False
    assert len(db.photo_tray.docs) == 1
    assert stored[0].endswith(".heic")


def test_heif_header_alone_is_not_a_photo(env):
    """12/30/2026 (security review): a HEIC-looking header with nothing
    behind it used to pass; it must now open as a real picture."""
    ptr, _db, _a, _s = env
    box = b"ftyp" + b"XXXX" + b"\x00\x00\x00\x00" + b"mif1"
    body = (len(box) + 4).to_bytes(4, "big") + box + b"\x00" * 32
    assert ptr._is_heif(body) is True
    assert ptr._opens_as_image(body) is False
    assert ptr._opens_as_image(_heic_bytes()) is True
    assert ptr._opens_as_image(b"\x00\x00\x00\x18ftypisom" + b"\x00" * 32) is False


def test_empty_file_still_refused(env):
    ptr, _db, _a, _s = env
    with pytest.raises(HTTPException) as ei:
        _upload(ptr, b"")
    assert ei.value.status_code == 400


def test_oversized_file_still_refused(env, monkeypatch):
    ptr, _db, _a, _s = env
    monkeypatch.setattr(ptr, "_TRAY_MAX_BYTES", 100)
    with pytest.raises(HTTPException) as ei:
        _upload(ptr, _png_bytes(size=(400, 400)))
    assert ei.value.status_code == 413


# ---------------------------------------------------------------------
# M3 / m1 / m9: caption + event on the tag, already_tagged
# ---------------------------------------------------------------------

def test_new_tag_stores_caption_and_event(env):
    ptr, db, audits, _s = env
    _seed_report(db)
    _seed_tray(db)
    out = _tag(ptr, caption="Rebar placed at level 2", event_type="qc",
               photo_class="progress")
    assert out["already_tagged"] is False
    stored = db.photos.docs[0]
    assert stored["caption"] == "Rebar placed at level 2"
    assert stored["tag_caption"] == "Rebar placed at level 2"
    assert stored["event_type"] == "qc_issue"
    assert "already_tagged" not in stored  # reply-only flag
    created = [a for a in audits if a.get("op") == "PHOTO_TAG_CREATED"]
    assert created and created[0]["after"]["event_type"] == "qc_issue"


def test_old_tag_caption_field_still_works(env):
    ptr, db, _a, _s = env
    _seed_report(db)
    _seed_tray(db)
    _tag(ptr, tag_caption="From the old field")
    assert db.photos.docs[0]["caption"] == "From the old field"
    assert db.photos.docs[0]["event_type"] is None


@pytest.mark.parametrize("sent,stored", [
    ("progress", "progress"), ("delay", "delay"), ("rfi", "rfi"),
    ("qc", "qc_issue"), ("safety", "safety_event"), ("coord", "coordination_event"),
    ("delivery", "delivery"), ("safety_event", "safety_event"), ("", None),
])
def test_event_answers_from_the_dialog_are_stored(env, sent, stored):
    ptr, db, _a, _s = env
    _seed_report(db)
    _seed_tray(db)
    _tag(ptr, event_type=sent)
    assert db.photos.docs[0]["event_type"] == stored


def test_unknown_event_is_refused_plainly(env):
    ptr, db, _a, _s = env
    _seed_report(db)
    _seed_tray(db)
    with pytest.raises(HTTPException) as ei:
        _tag(ptr, event_type="party")
    assert ei.value.status_code == 422
    assert "what was happening in the photos" in ei.value.detail
    assert db.photos.docs == []


def test_caption_over_2000_characters_is_refused():
    from models import PhotoTagCreate
    with pytest.raises(ValidationError):
        PhotoTagCreate(tray_photo_id="t", daily_report_id="d",
                       daily_report_activity_id="r", caption="x" * 2001)
    PhotoTagCreate(tray_photo_id="t", daily_report_id="d",
                   daily_report_activity_id="r", caption="x" * 2000)


def test_same_row_again_returns_existing_and_keeps_caption(env):
    ptr, db, audits, _s = env
    _seed_report(db)
    _seed_tray(db)
    first = _tag(ptr, caption="first caption", event_type="progress")
    n_audits = len(audits)
    again = _tag(ptr, caption="second caption", event_type="delay")
    assert again["already_tagged"] is True
    assert again["id"] == first["id"]
    assert again["caption"] == "first caption"
    assert len(db.photos.docs) == 1
    assert db.photos.docs[0]["caption"] == "first caption"
    assert db.photos.docs[0]["event_type"] == "progress"
    assert len(audits) == n_audits  # no new change recorded


def test_same_tray_on_another_row_is_a_new_photo(env):
    ptr, db, _a, _s = env
    _seed_report(db)
    _seed_tray(db)
    _tag(ptr, caption="a")
    other = _tag(ptr, daily_report_activity_id="row2", caption="b")
    assert other["already_tagged"] is False
    assert len(db.photos.docs) == 2


# ---------------------------------------------------------------------
# Locked report: reason rules with the new fields + queued replay
# ---------------------------------------------------------------------

def test_locked_report_new_photo_needs_reason(env):
    ptr, db, _a, _s = env
    _seed_report(db, status="submitted")
    _seed_tray(db)
    with pytest.raises(HTTPException) as ei:
        _tag(ptr, caption="queued caption", event_type="safety")
    assert ei.value.status_code == 422
    assert db.photos.docs == []


def test_locked_report_queued_replay_with_reason_keeps_caption_and_event(env):
    ptr, db, audits, _s = env
    _seed_report(db, status="submitted")
    _seed_tray(db)
    out = _tag(ptr, caption="queued caption", event_type="safety",
               add_reason="Photos taken after the report was sent")
    assert out["already_tagged"] is False
    stored = db.photos.docs[0]
    assert stored["caption"] == "queued caption"
    assert stored["event_type"] == "safety_event"
    assert stored["post_submit_added"] is True
    assert stored["add_reason"] == "Photos taken after the report was sent"
    post = [a for a in audits if a.get("op") == "EVENT_ADDED_POST_SUBMIT"]
    assert post and post[0]["after"]["caption"] == "queued caption"


def test_locked_report_already_tagged_replay_needs_no_new_reason(env):
    ptr, db, _a, _s = env
    _seed_report(db, status="submitted")
    _seed_tray(db)
    _tag(ptr, caption="original", add_reason="Photos taken after the report was sent")
    again = _tag(ptr, caption="replayed")  # no reason this time
    assert again["already_tagged"] is True
    assert db.photos.docs[0]["caption"] == "original"


def test_reupload_after_archive_does_not_double_the_photo_on_the_row(env):
    """Review fix: archive a tray entry that is already on a row, upload
    the same file again (a new tray entry, since archived ones are skipped
    by the duplicate check) and add it to the same row: the row keeps ONE
    copy and the reply says it was already there."""
    ptr, db, audits, _s = env
    _seed_report(db)
    body = _png_bytes()
    first_tray = _upload(ptr, body)
    first = _tag(ptr, tray_photo_id=first_tray.id, caption="original")
    asyncio.run(ptr.archive_tray_entry(first_tray.id, ctx=ADMIN))
    second_tray = _upload(ptr, body)
    assert second_tray.deduplicated is False and second_tray.id != first_tray.id
    n_audits = len(audits)
    again = _tag(ptr, tray_photo_id=second_tray.id, caption="new caption")
    assert again["already_tagged"] is True
    assert again["id"] == first["id"]
    assert len(db.photos.docs) == 1
    assert db.photos.docs[0]["caption"] == "original"
    assert len(audits) == n_audits
    # The same file on a different row is still a new photo.
    other = _tag(ptr, tray_photo_id=second_tray.id,
                 daily_report_activity_id="row2")
    assert other["already_tagged"] is False
    assert len(db.photos.docs) == 2


def test_different_file_on_same_row_is_not_treated_as_already_added(env):
    ptr, db, _a, _s = env
    _seed_report(db)
    _seed_tray(db, "trayA")
    _seed_tray(db, "trayB")
    db.photo_tray.docs[0]["sha256"] = "aaa"
    db.photo_tray.docs[1]["sha256"] = "bbb"
    _tag(ptr, tray_photo_id="trayA")
    out = _tag(ptr, tray_photo_id="trayB")
    assert out["already_tagged"] is False
    assert len(db.photos.docs) == 2


def test_archived_tray_tag_message_is_plain(env):
    ptr, db, _a, _s = env
    _seed_report(db)
    _seed_tray(db, status="archived")
    with pytest.raises(HTTPException) as ei:
        _tag(ptr)
    assert ei.value.status_code == 409
    assert "archived" in ei.value.detail
    assert "Upload the photo again" in ei.value.detail


# ---------------------------------------------------------------------
# m10: deleting the last tag keeps an archived entry archived
# ---------------------------------------------------------------------

@pytest.fixture
def delete_env(env, monkeypatch):
    import services.edit_permissions as ep

    async def _ok(*_a, **_k):
        return None

    monkeypatch.setattr(ep, "ensure_can_change_linked_report", _ok)
    monkeypatch.setattr(ep, "enforce_locked_report_rules", _ok)
    monkeypatch.setattr(ep, "record_locked_change", _ok)
    return env


def test_delete_last_tag_keeps_archived_tray_archived(delete_env):
    ptr, db, _a, _s = delete_env
    _seed_tray(db, status="archived")
    db.photos.docs.append({"id": "ph1", "tenant_id": TENANT, "tray_photo_id": "tray1"})
    asyncio.run(ptr.delete_photo_tag("ph1", ctx=ADMIN))
    assert db.photo_tray.docs[0]["status"] == "archived"


def test_delete_last_tag_still_untags_live_tray(delete_env):
    ptr, db, _a, _s = delete_env
    _seed_tray(db, status="fully_tagged")
    db.photos.docs.append({"id": "ph1", "tenant_id": TENANT, "tray_photo_id": "tray1"})
    asyncio.run(ptr.delete_photo_tag("ph1", ctx=ADMIN))
    assert db.photo_tray.docs[0]["status"] == "untagged"


# ---------------------------------------------------------------------
# M4: rich daily report PDF prints every photo up to 200
# ---------------------------------------------------------------------

def _pdf_html(monkeypatch, n_photos: int) -> str:
    import routers.iter6_router as r6
    import services.pdf_safety as pdf_safety
    import services.storage as storage

    db = FakeDB()
    db.daily_reports.docs.append({"id": "dr1", "tenant_id": TENANT, "project_id": "p1",
                                  "report_date": "2026-11-02", "status": "draft"})
    db.projects.docs.append({"id": "p1", "tenant_id": TENANT, "name": "Test project"})
    for i in range(n_photos):
        db.photos.docs.append({
            "id": f"ph{i}", "tenant_id": TENANT, "daily_report_id": "dr1",
            "caption": f"Photo number {i}",
            "captured_at": f"2026-11-02T{8 + i // 60:02d}:{i % 60:02d}:00",
            "storage_path": f"ice/tray/{TENANT}/{i}.png",
        })
    captured = {}
    png = _png_bytes(size=(800, 600))

    async def _fake_render(html, *a, **k):
        captured["html"] = html
        return b"%PDF-fake"

    async def _object(_path):
        return png, "image/png"

    monkeypatch.setattr(r6, "get_db", lambda: db)
    monkeypatch.setattr(pdf_safety, "arender_pdf", _fake_render)
    monkeypatch.setattr(storage, "aget_object", _object)
    asyncio.run(r6.export_daily_report_pdf("dr1", mode="external", ctx=ADMIN))
    return captured["html"]


def test_pdf_with_30_photos_prints_all_30(monkeypatch):
    html = _pdf_html(monkeypatch, 30)
    assert "Photos (30)" in html
    assert html.count("class='photo-card'") == 30
    assert "not shown" not in html
    # Oldest and newest both present.
    assert "Photo number 0<" in html and "Photo number 29<" in html
    # More than 24: the smaller 4-across grid.
    assert "photo-grid many" in html


def test_pdf_with_few_photos_keeps_the_normal_grid(monkeypatch):
    html = _pdf_html(monkeypatch, 3)
    assert "Photos (3)" in html
    assert html.count("class='photo-card'") == 3
    assert "photo-grid many" not in html
    assert "not shown" not in html


def test_pdf_over_the_cap_shows_true_total_and_more_line(monkeypatch):
    html = _pdf_html(monkeypatch, 205)
    assert "Photos (205)" in html
    assert html.count("class='photo-card'") == 200
    assert "5 more photos not shown" in html


def test_pdf_thumbnails_are_small_when_many(monkeypatch):
    import base64
    from PIL import Image
    html = _pdf_html(monkeypatch, 30)
    uri = re.search(r"data:image/(?:jpeg|png);base64,([A-Za-z0-9+/=]+)", html).group(1)
    img = Image.open(io.BytesIO(base64.b64decode(uri)))
    assert max(img.size) <= 200


def test_pdf_photo_grid_flows_across_pages(monkeypatch):
    """12/11/2026: the photo grid starts on the same page as its heading and
    flows across pages (a flex grid used to move whole to the next page)."""
    import io
    pytest.importorskip("weasyprint")
    pypdf = pytest.importorskip("pypdf")
    from services.pdf_safety import render_pdf
    html = _pdf_html(monkeypatch, 30)
    pdf = render_pdf(html)
    pages = [p.extract_text() or "" for p in pypdf.PdfReader(io.BytesIO(pdf)).pages]
    head = [i for i, t in enumerate(pages) if "Photos (30)" in t]
    assert head, "heading missing"
    assert "Photo number" in pages[head[0]], "grid did not start on the heading's page"
    assert sum(t.count("Photo number") for t in pages) == 30


def test_same_photo_sent_three_times_at_once_is_stored_once(env, monkeypatch):
    ptr, db, _a, stored = env
    real = ptr.aput_object

    async def slow_put(*a, **k):
        await asyncio.sleep(0.05)
        return await real(*a, **k)
    monkeypatch.setattr(ptr, "aput_object", slow_put)
    from starlette.datastructures import UploadFile
    body = _png_bytes()

    async def three():
        return await asyncio.gather(*[ptr.upload_to_tray(
            project_id="p1", capture_source="mobile_camera", bg=None, ctx=ADMIN,
            file=UploadFile(file=io.BytesIO(body), filename=f"dr_{i}.png"),
        ) for i in range(3)])
    out = asyncio.run(three())
    assert len({r.id for r in out}) == 1
    assert sorted(r.deduplicated for r in out) == [False, True, True]
    assert len(db.photo_tray.docs) == 1 and len(stored) == 1
