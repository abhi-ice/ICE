"""Open items from the 12/23/2026 security review, fixed 12/30/2026."""
import asyncio
import glob
import io
import os
import struct
import tempfile
import zipfile
import zlib
from pathlib import Path

import pytest

from services import idempotency as idem
from services import image_check, photo_thumbs
from services.security_headers import SecurityHeadersMiddleware

ROOT = Path(__file__).resolve().parents[2]


def _jpg(w=40, h=30):
    from PIL import Image
    b = io.BytesIO()
    Image.new("RGB", (w, h), (200, 30, 30)).save(b, "JPEG")
    return b.getvalue()


def _heic():
    import pillow_heif
    from PIL import Image
    pillow_heif.register_heif_opener()
    b = io.BytesIO()
    Image.new("RGB", (64, 48), (9, 90, 200)).save(b, "HEIF")
    return b.getvalue()


def _png_header(w, h):
    """A PNG whose header claims w x h pixels (a "decompression bomb")."""
    def chunk(t, d):
        return struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xFFFFFFFF)
    ihdr = struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(b"\x00" * 10)) + chunk(b"IEND", b"")


# ---------------------------------------------------------------- photos
def test_real_pictures_pass_with_their_true_type():
    assert image_check.inspect_photo(_jpg()) == (None, "image/jpeg")
    assert image_check.inspect_photo(_heic()) == (None, "image/heic")
    assert image_check.inspect_photo(_png_header(4000, 3000)) == (None, "image/png")
    from PIL import Image
    b = io.BytesIO()
    Image.new("P", (8, 8)).save(b, "GIF")
    assert image_check.inspect_photo(b.getvalue()) == (None, "image/gif")


@pytest.mark.parametrize("fmt", ["EPS", "ICO", "TIFF", "BMP", "PPM"])
def test_other_formats_pillow_reads_are_not_photos(fmt):
    from PIL import Image
    b = io.BytesIO()
    Image.new("RGB", (16, 16)).save(b, fmt) if fmt != "EPS" else b.write(
        b"%!PS-Adobe-3.0 EPSF-3.0\n%%BoundingBox: 0 0 100 100\n")
    assert "is not a photo" in image_check.photo_problem(b.getvalue())


def test_xbm_text_is_not_a_photo():
    body = b"#define a_width 8\n#define a_height 8\nstatic char a_bits[] = {0,0,0,0,0,0,0,0};\n"
    assert "is not a photo" in image_check.photo_problem(body)


def test_big_non_jpeg_and_progressive_jpeg_refused_baseline_jpeg_allowed():
    assert "too large" in image_check.photo_problem(_png_header(9000, 9000))   # 81 MP PNG
    from PIL import Image
    img = Image.new("L", (7900, 7900), 128)                                     # 62 MP
    prog, base = io.BytesIO(), io.BytesIO()
    img.save(prog, "JPEG", progressive=True, quality=20)
    img.save(base, "JPEG", quality=20)
    del img
    assert "too large" in image_check.photo_problem(prog.getvalue())
    assert image_check.photo_problem(base.getvalue()) is None
    assert photo_thumbs.make_thumbnail(prog.getvalue()) is None
    assert photo_thumbs.make_thumbnail(base.getvalue())


@pytest.mark.parametrize("body", [
    b"<html><script>alert(1)</script></html>",
    b'<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
    b"MZ\x90\x00" + b"\x00" * 200,                       # a Windows program
    b"\x00\x00\x00\x18ftypheic" + b"\x00" * 64,          # HEIC header only
])
def test_non_pictures_refused(body):
    msg = image_check.photo_problem(body, "x.jpg")
    assert msg and msg.startswith('"x.jpg" is not a photo.')


def test_decompression_bomb_refused():
    msg = image_check.photo_problem(_png_header(30000, 30000), "huge.png")
    assert msg and "too large a picture" in msg


def test_upload_route_uses_the_check():
    src = (ROOT / "backend/routers/iter3_router.py").read_text(encoding="utf-8")
    i = src.index('@router.post("/photos/upload"')
    body = src[i:i + 6000]
    assert "inspect_photo" in body and body.index("inspect_photo") < body.index("aput_object")
    assert "detected_ct" in body  # stored with the type found in the file


def test_preview_of_big_non_jpeg_is_not_made():
    assert photo_thumbs.make_thumbnail(_png_header(9000, 9000)) is None  # 81 MP PNG


def test_preview_fallback_never_sends_a_big_original():
    from fastapi import HTTPException
    big = b"\x00" * (photo_thumbs.THUMB_FALLBACK_MAX_BYTES + 1)

    async def read_big(key):
        return big, "image/jpeg"

    async def read_small(key):
        return b"tiny", "image/jpeg"

    async def no_thumb(key, read):
        return None
    orig = photo_thumbs.aget_thumbnail
    photo_thumbs.aget_thumbnail = no_thumb
    try:
        with pytest.raises(HTTPException) as ei:
            asyncio.run(photo_thumbs.image_response("k", size="thumb", read_original=read_big, ident="p1"))
        assert ei.value.status_code == 404
        r = asyncio.run(photo_thumbs.image_response("k", size="thumb", read_original=read_small, ident="p1"))
        assert r.body == b"tiny"
        # The full photo is still sent when asked for.
        r = asyncio.run(photo_thumbs.image_response("k", size=None, read_original=read_big, ident="p1"))
        assert len(r.body) == len(big)
    finally:
        photo_thumbs.aget_thumbnail = orig


# ------------------------------------------------------- photo pack ZIP
def test_zip_pack_built_on_disk_a_few_photos_at_a_time(monkeypatch):
    from services import exhibit_exports as ex
    from services import storage
    tid = "t-zip"
    rows = [{"id": f"ph{i}", "storage_path": f"app/photos/{tid}/{i}.jpg"} for i in range(10)]
    payload = {"tenant_id": tid, "project_id": "p-zip", "rows": rows, "filter_hash": "h",
               "filters": {}, "count": 10, "is_cui_project": False}
    live = {"now": 0, "max": 0}

    async def get(key):
        live["now"] += 1
        live["max"] = max(live["max"], live["now"])
        await asyncio.sleep(0)
        live["now"] -= 1
        return _jpg(), "image/jpeg"
    monkeypatch.setattr(storage, "aget_object", get)
    before = set(glob.glob(os.path.join(tempfile.gettempdir(), "photo-pack-*.zip")))
    path = asyncio.run(ex.build_photo_pack_zip_file(payload, tid))
    try:
        z = zipfile.ZipFile(path)
        assert len([n for n in z.namelist() if n.startswith("photos/")]) == 10
        assert "manifest.json" in z.namelist()
        assert live["max"] <= ex._ZIP_PHOTOS_PER_STEP
    finally:
        os.unlink(path)

    async def gather(**kw):
        return payload
    monkeypatch.setattr(ex, "gather_photo_evidence", gather)
    blob, ct, fn = asyncio.run(ex.render_photo_evidence_pack(tenant_id=tid, project_id="p-zip", fmt="zip"))
    assert ct == "application/zip" and zipfile.ZipFile(io.BytesIO(blob)).testzip() is None
    after = set(glob.glob(os.path.join(tempfile.gettempdir(), "photo-pack-*.zip")))
    assert after <= before, "temporary pack file left behind"
    assert not any(k.startswith("photo|") and k.endswith("|zip") for k in ex._export_cache)


def test_zip_pack_stops_at_its_size_limit(monkeypatch):
    from services import exhibit_exports as ex
    from services import storage
    monkeypatch.setenv("MAX_PHOTO_PACK_MB", "0.02")   # about 20 KB
    rows = [{"id": f"ph{i}", "storage_path": f"app/photos/t/{i}.jpg"} for i in range(6)]
    payload = {"tenant_id": "t", "project_id": "p", "rows": rows, "filter_hash": "h",
               "filters": {}, "count": 6, "is_cui_project": False}

    async def get(key):
        return b"\xff\xd8\xff" + b"x" * 8000, "image/jpeg"
    monkeypatch.setattr(storage, "aget_object", get)
    path = asyncio.run(ex.build_photo_pack_zip_file(payload, "t"))
    try:
        import json
        z = zipfile.ZipFile(path)
        man = json.loads(z.read("manifest.json"))
        kept = [p for p in man["photos"] if p["file"]]
        left = [p for p in man["photos"] if p.get("left_out")]
        assert len(kept) == 2 and len(left) == 4 and all(p["file"] is None for p in left)
    finally:
        os.unlink(path)


def test_old_pack_files_are_swept():
    from services import exhibit_exports as ex
    fd, old = tempfile.mkstemp(prefix="photo-pack-", suffix=".zip")
    os.close(fd)
    os.utime(old, (1, 1))
    ex._sweep_old_zip_files()
    assert not os.path.exists(old)


# ------------------------------------------------- duplicate-save store
def test_only_daily_report_saves_are_guarded():
    for p in ("/api/delays", "/api/rfis", "/api/daily-reports/abc/presence",
              "/api/photo-tray/attach-to-dr", "/api/daily-presence"):
        assert idem.is_guarded_request("POST", p), p
    for p in ("/api/search/everything", "/api/ai/copilot", "/api/projects",
              "/api/photo-tray", "/api/auth/login"):
        assert not idem.is_guarded_request("POST", p), p
    assert idem.MAX_STORED_RESPONSE_BYTES <= 128 * 1024


class _Coll:
    def __init__(self, n, known=()):
        self.n, self.known = n, set(known)

    async def count_documents(self, q, limit=0):
        assert q == {"user_id": "u"}, "counted per user, whatever company header is sent"
        return min(self.n, limit or self.n)

    async def find_one(self, q, proj=None):
        return {"_id": q["_id"]} if q["_id"] in self.known else None


def test_user_over_the_limit_is_not_stored_but_repeats_still_answered():
    full = {idem.COLLECTION: _Coll(idem.MAX_ACTIVE_KEYS_PER_USER, known={"seen"})}
    assert asyncio.run(idem._over_user_limit(full, "new", "t", "u")) is True
    assert asyncio.run(idem._over_user_limit(full, "seen", "t", "u")) is False
    room = {idem.COLLECTION: _Coll(3)}
    assert asyncio.run(idem._over_user_limit(room, "new", "t", "u")) is False


# ------------------------------------------- Content-Security-Policy
def _headers_for(ctype):
    sent = []

    async def app(scope, receive, send):
        await send({"type": "http.response.start", "status": 200,
                    "headers": [(b"content-type", ctype)]})
        await send({"type": "http.response.body", "body": b"{}"})

    async def send(m):
        sent.append(m)
    asyncio.run(SecurityHeadersMiddleware(app)({"type": "http"}, None, send))
    return dict(sent[0]["headers"])


def test_api_answers_carry_a_strict_policy():
    assert b"default-src 'none'" in _headers_for(b"application/json")[b"content-security-policy"]
    assert b"content-security-policy" not in _headers_for(b"application/pdf")
    assert b"content-security-policy" not in _headers_for(b"image/jpeg")
    assert b"content-security-policy" in _headers_for(b"image/svg+xml")


def test_voice_audio_only_served_as_audio():
    src = (ROOT / "backend/routers/voice_router.py").read_text(encoding="utf-8")
    body = src[src.index("async def get_audio"):][:1500]
    assert 'startswith(("audio/", "video/"))' in body and "application/octet-stream" in body


def test_website_policy_and_no_inline_scripts():
    caddy = (ROOT / "frontend/Caddyfile").read_text(encoding="utf-8")
    assert "Content-Security-Policy" in caddy and "frame-ancestors 'none'" in caddy
    assert "'unsafe-eval'" not in caddy
    script_src = caddy.split("script-src", 1)[1].split(";", 1)[0]
    assert "'unsafe-inline'" not in script_src
    assert caddy.count("import site_csp") == 2
    html = (ROOT / "frontend/public/index.html").read_text(encoding="utf-8")
    import re
    inline = [m for m in re.finditer(r"<script(?![^>]*\bsrc=)[^>]*>", html)]
    assert not inline, "inline <script> in index.html would be blocked"
    assert "connect-src 'self' blob:" in caddy           # PDF viewers load blob: URLs
    assert "https://cdnjs.cloudflare.com;" not in caddy and "https://cdnjs.cloudflare.com " not in caddy
    assert "INLINE_RUNTIME_CHUNK=false" in (ROOT / "frontend/Dockerfile").read_text(encoding="utf-8")
