"""Photo tray upload says when the photo was already uploaded (12/08/2026
regression finding 44).

Re-adding the same photo (identical bytes, or a near-identical picture
within 24 hours) returns the earlier tray row. The answer now carries
already_uploaded=True so the screen can say "This photo is already on the
report." instead of silently showing nothing new. A first upload does not
carry it.
"""
import asyncio
import io

from models import PhotoTray
from routers import photo_tray_router

TID = "tenant-a"
CTX = {"tenant_id": TID, "user": {"id": "u1", "role": "super"}}


class _Upload:
    def __init__(self, data, filename="photo.jpg"):
        self._buf = io.BytesIO(data)
        self.filename = filename
        self.size = len(data)
        self.content_type = "image/jpeg"

    async def read(self, n=-1):
        return self._buf.read(n)


def _run(coro):
    return asyncio.new_event_loop().run_until_complete(coro)


EXISTING = {
    "id": "tray-old", "tenant_id": TID, "project_id": "p1", "uploaded_by": "u1",
    "uploaded_at": "2026-12-08T10:00:00+00:00", "capture_source": "mobile_camera",
    "storage_key": f"ice-schedule-ops/tray/{TID}/old.jpg", "sha256": "abc",
    "status": "fully_tagged", "ai_analysis_status": "skipped",
}


def _patch_common(monkeypatch, dup):
    async def _ok(*a, **k):
        return {"id": "p1"}

    async def _dedup(*a, **k):
        return dup

    import services.project_scope as project_scope
    monkeypatch.setattr(project_scope, "require_project", _ok)
    monkeypatch.setattr(photo_tray_router, "_find_dedup", _dedup)
    # The upload refuses files that don't open as a picture (12/11/2026);
    # these tests send a few stand-in bytes, so treat them as a picture.
    monkeypatch.setattr(photo_tray_router, "_opens_as_image", lambda body: True)
    from services import image_check
    monkeypatch.setattr(image_check, "inspect_photo", lambda body, name=None: (None, "image/jpeg"))
    monkeypatch.setattr(photo_tray_router, "_extract_image_meta",
                        lambda body: {"sha256": "abc", "phash": None, "exif_taken_at": None,
                                      "exif_gps_lat": None, "exif_gps_lng": None,
                                      "width": None, "height": None})


def test_duplicate_upload_says_already_uploaded(monkeypatch):
    _patch_common(monkeypatch, dict(EXISTING))
    out = _run(photo_tray_router.upload_to_tray(
        project_id="p1", capture_source="mobile_camera",
        file=_Upload(b"\xff\xd8same bytes"), bg=None, ctx=CTX))
    assert out.id == "tray-old"
    assert out.already_uploaded is True
    assert out.model_dump()["already_uploaded"] is True
    # Live's name for the same answer (photoBatch.js reads it).
    assert out.model_dump()["deduplicated"] is True


def test_read_model_field_is_optional_and_off_by_default():
    row = PhotoTray(**EXISTING)
    assert row.already_uploaded is None


def test_stored_row_never_gets_the_flag(monkeypatch):
    """The flag belongs to the answer only: the saved tray row is untouched."""
    dup = dict(EXISTING)
    _patch_common(monkeypatch, dup)
    _run(photo_tray_router.upload_to_tray(
        project_id="p1", capture_source="mobile_camera",
        file=_Upload(b"\xff\xd8same bytes"), bg=None, ctx=CTX))
    assert "already_uploaded" not in dup
