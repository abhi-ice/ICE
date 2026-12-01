"""Photo thumbnails: small upright JPEG previews made on first request and
kept next to the original in storage. No database is used."""
import asyncio
import io

import pytest
from fastapi import HTTPException
from PIL import Image

from services import photo_thumbs, storage

TID = "tenant-thumbs-1"
KEY = f"ice-schedule-ops/photos/{TID}/abc123.jpg"


def _jpeg(w=2000, h=1000, orientation=None):
    img = Image.new("RGB", (w, h), (200, 30, 30))
    out = io.BytesIO()
    if orientation:
        exif = Image.Exif()
        exif[0x0112] = orientation
        img.save(out, format="JPEG", exif=exif.tobytes())
    else:
        img.save(out, format="JPEG")
    return out.getvalue()


class FakeStore:
    def __init__(self, files=None):
        self.files = dict(files or {})
        self.reads, self.puts = [], []
        self.fail_put = False
        self.fail_read = set()

    async def get(self, key):
        self.reads.append(key)
        await asyncio.sleep(0)
        if key in self.fail_read:
            raise TimeoutError("storage busy")
        if key not in self.files:
            err = Exception("NoSuchKey")
            err.response = {"Error": {"Code": "NoSuchKey"}}
            raise err
        return self.files[key], "image/jpeg"

    async def put(self, key, data, ct):
        if self.fail_put:
            raise RuntimeError("put refused")
        self.puts.append((key, ct))
        self.files[key] = data
        return {}


@pytest.fixture
def store(monkeypatch):
    photo_thumbs._reset_for_tests()
    s = FakeStore({KEY: _jpeg()})
    monkeypatch.setattr(storage, "aget_object", s.get)
    monkeypatch.setattr(storage, "aput_object", s.put)
    yield s
    photo_thumbs._reset_for_tests()


def _run(c):
    return asyncio.run(c)


def _size(data):
    with Image.open(io.BytesIO(data)) as im:
        return im.size, im.format


def test_thumb_key_stays_in_the_company_folder():
    k = photo_thumbs.thumb_key(KEY)
    assert k.startswith(KEY) and k.endswith(".jpg")
    assert storage.key_belongs_to_tenant(k, TID)
    assert not storage.key_belongs_to_tenant(k, "other-tenant")


def test_thumbnail_is_small_jpeg_and_saved_next_to_original(store):
    data = _run(photo_thumbs.aget_thumbnail(KEY))
    (w, h), fmt = _size(data)
    assert fmt == "JPEG" and max(w, h) == photo_thumbs.THUMB_PX and w > h
    assert len(data) < len(store.files[KEY])
    assert store.puts == [(photo_thumbs.thumb_key(KEY), "image/jpeg")]


def test_second_request_uses_saved_copy_not_the_original(store):
    _run(photo_thumbs.aget_thumbnail(KEY))
    photo_thumbs._reset_for_tests()  # new server process: memory cache empty
    store.reads.clear()
    _run(photo_thumbs.aget_thumbnail(KEY))
    assert store.reads == [photo_thumbs.thumb_key(KEY)]
    assert len(store.puts) == 1


def test_many_tiles_at_once_build_it_once(store):
    async def burst():
        return await asyncio.gather(*[photo_thumbs.aget_thumbnail(KEY) for _ in range(30)])
    out = _run(burst())
    assert len({len(x) for x in out}) == 1
    assert len(store.puts) == 1
    assert store.reads.count(KEY) == 1


def test_phone_photo_is_turned_upright(store):
    store.files[KEY] = _jpeg(2000, 1000, orientation=6)  # stored sideways
    (w, h), _ = _size(_run(photo_thumbs.aget_thumbnail(KEY)))
    assert h > w


def test_transparent_png_gets_white_background(store):
    img = Image.new("RGBA", (800, 800), (0, 0, 0, 0))
    out = io.BytesIO(); img.save(out, format="PNG")
    store.files[KEY] = out.getvalue()
    data = _run(photo_thumbs.aget_thumbnail(KEY))
    with Image.open(io.BytesIO(data)) as im:
        assert im.mode == "RGB" and im.getpixel((10, 10))[0] > 240


def test_heic_becomes_jpeg(store):
    pillow_heif = pytest.importorskip("pillow_heif")
    if not hasattr(pillow_heif, "from_pillow"):
        pytest.skip("this pillow_heif cannot write HEIC")
    img = Image.new("RGB", (1200, 900), (10, 120, 10))
    out = io.BytesIO()
    try:
        img.save(out, format="HEIF")
    except Exception:
        pytest.skip("HEIC encoder not available here")
    store.files[KEY] = out.getvalue()
    (w, h), fmt = _size(_run(photo_thumbs.aget_thumbnail(KEY)))
    assert fmt == "JPEG" and max(w, h) == photo_thumbs.THUMB_PX


def test_not_an_image_falls_back_to_the_original(store):
    store.files[KEY] = b"%PDF-1.4 not a photo"
    assert _run(photo_thumbs.aget_thumbnail(KEY)) is None
    resp = _run(photo_thumbs.image_response(KEY, size="thumb", read_original=store.get, ident="t"))
    assert resp.body == b"%PDF-1.4 not a photo"
    assert store.puts == []


def test_save_failure_still_serves_the_thumbnail(store):
    store.fail_put = True
    data = _run(photo_thumbs.aget_thumbnail(KEY))
    assert _size(data)[1] == "JPEG"


def test_full_size_unchanged_without_size(store):
    resp = _run(photo_thumbs.image_response(KEY, size=None, read_original=store.get, ident="t"))
    assert resp.body == store.files[KEY] and resp.media_type == "image/jpeg"
    assert store.puts == []


def test_unreadable_original_is_503_and_logged(store, caplog):
    store.fail_read.add(KEY)
    with caplog.at_level("WARNING"), pytest.raises(HTTPException) as ei:
        _run(photo_thumbs.image_response(KEY, size="thumb", read_original=store.get, ident="photo_id=p9"))
    assert ei.value.status_code == 503
    assert any("photo_id=p9" in r.getMessage() and "size=thumb" in r.getMessage() for r in caplog.records)


def test_svg_or_unknown_type_never_served_as_image(store):
    async def svg(key):
        return b"<svg/>", "image/svg+xml"
    resp = _run(photo_thumbs.image_response(KEY, size=None, read_original=svg, ident="t"))
    assert resp.media_type == "application/octet-stream"


def test_deleting_the_original_also_deletes_its_preview(store, monkeypatch):
    _run(photo_thumbs.aget_thumbnail(KEY))
    tk = photo_thumbs.thumb_key(KEY)
    assert tk in store.files and tk in photo_thumbs._CACHE
    removed = []
    monkeypatch.setattr(storage, "_remove_one", lambda p: removed.append(p) or "deleted")
    assert storage.remove_object(KEY) == "deleted"
    assert removed == [KEY, tk]
    assert tk not in photo_thumbs._CACHE


def test_preview_delete_failure_does_not_fail_the_delete(store, monkeypatch):
    def rm(p):
        if p.endswith(photo_thumbs.thumb_suffix()):
            raise RuntimeError("busy")
        return "deleted"
    monkeypatch.setattr(storage, "_remove_one", rm)
    assert storage.remove_object(KEY) == "deleted"


def test_original_delete_failure_still_raises(store, monkeypatch):
    def rm(p):
        raise RuntimeError("down")
    monkeypatch.setattr(storage, "_remove_one", rm)
    with pytest.raises(RuntimeError):
        storage.remove_object(KEY)
