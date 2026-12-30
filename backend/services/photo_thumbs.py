"""Small preview copies ("thumbnails") of stored photos.

A report page shows dozens of photos as small tiles. Sending each one at full
size (about 0.5-0.9 MB) made pages slow and, in bursts, overloaded storage.
A thumbnail is a JPEG no bigger than THUMB_PX on its long side (about
20-50 KB).

How it works (no database changes, so photo records and reports are never
touched):
  * The thumbnail is stored next to the original, in the same company
    folder, under a name derived from the original's key. Its key therefore
    passes the same company check as the original.
  * The first request for a photo's thumbnail builds it from the original,
    saves it (best effort: if saving fails the thumbnail is still served),
    and keeps it in a small in-memory cache. Later requests read the saved
    copy. Photos uploaded before this change get thumbnails the same way.
  * The picture is turned upright (phone orientation tag) and HEIC photos
    become JPEG, which every browser can show.
  * If the original cannot be made into a thumbnail (not an image, too big
    to decode safely, damaged), None is returned and the caller sends the
    original as before.
"""
from __future__ import annotations

import asyncio
import io
import logging
import threading
from collections import OrderedDict

from services import storage

log = logging.getLogger(__name__)

THUMB_PX = 480
THUMB_QUALITY = 78
# Bump to rebuild every thumbnail (for example after changing THUMB_PX).
THUMB_VERSION = 1
THUMB_CONTENT_TYPE = "image/jpeg"

_CACHE: "OrderedDict[str, bytes]" = OrderedDict()
_CACHE_MAX_BYTES = 64 * 1024 * 1024
_cache_bytes = 0
_in_flight: dict[str, asyncio.Future] = {}
# forget() runs in worker threads (file deletes); everything else on the loop.
_cache_lock = threading.Lock()

try:  # HEIC support, same as photo AI (registers itself with Pillow)
    from pillow_heif import register_heif_opener
    register_heif_opener()
except Exception:  # pragma: no cover - optional
    pass


# When no preview can be made, the original is sent in its place only if
# it is small; a big original would be sent whole to every viewer
# (12/23/2026 security review).
THUMB_FALLBACK_MAX_BYTES = 4 * 1024 * 1024


_BUILDS_AT_ONCE = 3
_gates: "weakref.WeakKeyDictionary" = None


def _build_gate():
    """One limit per event loop (the server has one; tests make many)."""
    global _gates
    import weakref
    if _gates is None:
        _gates = weakref.WeakKeyDictionary()
    loop = asyncio.get_running_loop()
    gate = _gates.get(loop)
    if gate is None:
        gate = _gates[loop] = asyncio.Semaphore(_BUILDS_AT_ONCE)
    return gate


def thumb_suffix() -> str:
    return f".thumb{THUMB_VERSION}-{THUMB_PX}.jpg"


def forget(storage_path: str) -> None:
    """Drop a photo's preview from the memory cache (it was deleted)."""
    global _cache_bytes
    with _cache_lock:
        old = _CACHE.pop(thumb_key(storage_path), None)
        if old is not None:
            _cache_bytes -= len(old)


def thumb_key(storage_path: str) -> str:
    """Key of the thumbnail for a stored original: same folder, derived
    name. e.g. app/photos/T1/abc.jpg -> app/photos/T1/abc.jpg.thumb1-480.jpg"""
    return f"{storage_path}{thumb_suffix()}"


def make_thumbnail(data: bytes) -> bytes | None:
    """JPEG thumbnail bytes, or None when the bytes cannot be made into one."""
    try:
        from PIL import Image, ImageOps
        # A plain (baseline) JPEG is shrunk while it is decoded (draft), so
        # even a large one is cheap to preview. A progressive JPEG is not
        # (its decoder holds the full-size data), and neither is any other
        # format, so those keep the normal decode cap (image_check rules).
        from services.image_check import JPEG_MAX_PIXELS, max_pixels_for
        img = storage.open_image_capped(data, max_pixels=JPEG_MAX_PIXELS)
        try:
            if img.size[0] * img.size[1] > max_pixels_for(img):
                raise storage.ImageTooLarge(f"{img.size[0]}x{img.size[1]} {img.format}")
            img.draft("RGB", (THUMB_PX * 2, THUMB_PX * 2))  # fast JPEG downscale while decoding
            img = ImageOps.exif_transpose(img)
            img.thumbnail((THUMB_PX, THUMB_PX))
            if img.mode in ("RGBA", "LA") or (img.mode == "P" and "transparency" in img.info):
                rgba = img.convert("RGBA")
                img = Image.new("RGB", rgba.size, (255, 255, 255))
                img.paste(rgba, mask=rgba.split()[-1])
            elif img.mode != "RGB":
                img = img.convert("RGB")
            out = io.BytesIO()
            img.save(out, format="JPEG", quality=THUMB_QUALITY, optimize=True)
            return out.getvalue()
        finally:
            try:
                img.close()
            except Exception:
                pass
    except Exception as exc:
        log.info("thumbnail_not_made error=%s: %s", type(exc).__name__, str(exc)[:200])
        return None


def _remember(key: str, data: bytes) -> None:
    global _cache_bytes
    with _cache_lock:
        if key in _CACHE:
            _CACHE.move_to_end(key)
            return
        _CACHE[key] = data
        _cache_bytes += len(data)
        while _cache_bytes > _CACHE_MAX_BYTES and len(_CACHE) > 1:
            _k, old = _CACHE.popitem(last=False)
            _cache_bytes -= len(old)


async def _build(storage_path: str, read_original) -> bytes | None:
    key = thumb_key(storage_path)
    try:
        data, _ct = await storage.aget_object(key)
        if data:
            return data
    except Exception:
        pass  # not made yet (or storage hiccup): build it from the original
    original, _ct = await read_original(storage_path)  # errors go to the caller
    async with _build_gate():  # at most a few previews decoded at once
        thumb = await asyncio.to_thread(make_thumbnail, original)
    if thumb is None:
        return None
    try:
        await storage.aput_object(key, thumb, THUMB_CONTENT_TYPE)
    except Exception as exc:
        log.warning("thumbnail_save_failed key_tail=%s error=%s: %s",
                    key[-48:], type(exc).__name__, str(exc)[:200])
    return thumb


async def aget_thumbnail(storage_path: str, read_original=None) -> bytes | None:
    """Thumbnail bytes for a stored original, or None when the original is
    not something a thumbnail can be made from. Raises when the original
    itself cannot be read (the caller answers as it does for the original).
    The caller must already have checked the key belongs to the company."""
    key = thumb_key(storage_path)
    with _cache_lock:
        hit = _CACHE.get(key)
        if hit is not None:
            _CACHE.move_to_end(key)
    if hit is not None:
        return hit
    # Many tiles can ask for the same photo at once: build it only once.
    pending = _in_flight.get(key)
    if pending is not None:
        return await asyncio.shield(pending)
    fut = asyncio.get_running_loop().create_future()
    _in_flight[key] = fut
    try:
        result = await _build(storage_path, read_original or storage.aget_object)
        if result is not None:
            _remember(key, result)
        fut.set_result(result)
        return result
    except BaseException as exc:
        fut.set_exception(exc)
        fut.exception()  # mark retrieved so a lone failure is not logged twice
        raise
    finally:
        _in_flight.pop(key, None)


def _safe_image_type(ct: str | None) -> str:
    # The type came from the uploader; only ever send it back as an image.
    ct = (ct or "").lower()
    if not ct.startswith("image/") or "svg" in ct:
        return "application/octet-stream"
    return ct


async def image_response(key: str, *, size: str | None, read_original, ident: str):
    """The HTTP answer for one stored photo: its thumbnail when size is
    "thumb" (falling back to the original if no thumbnail can be made and
    the original is small; otherwise 404 "no preview"),
    otherwise the original. A storage failure is usually temporary, so it
    is logged with the real reason and answered 503 (try again shortly).
    The caller must already have checked the key belongs to the company."""
    from fastapi import HTTPException, Response
    headers = {"X-Content-Type-Options": "nosniff"}
    try:
        if size == "thumb":
            thumb = await aget_thumbnail(key, read_original)
            if thumb is not None:
                return Response(content=thumb, media_type=THUMB_CONTENT_TYPE, headers=headers)
        data, ct = await read_original(key)
    except Exception as e:
        log.warning("photo_file_storage_error %s size=%s error=%s: %s",
                    ident, size or "full", type(e).__name__, str(e)[:300])
        raise HTTPException(503, "Photo is temporarily unavailable, try again",
                            headers={"Retry-After": "2"})
    if size == "thumb" and len(data) > THUMB_FALLBACK_MAX_BYTES:
        log.info("photo_preview_unavailable %s bytes=%s", ident, len(data))
        raise HTTPException(404, "No preview for this photo. Open the full photo instead.")
    return Response(content=data, media_type=_safe_image_type(ct), headers=headers)


def _reset_for_tests() -> None:
    global _cache_bytes
    _CACHE.clear()
    _cache_bytes = 0
    _in_flight.clear()
