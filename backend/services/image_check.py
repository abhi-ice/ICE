"""Is an uploaded file really a photo? (security review 12/23/2026)

One check for every photo upload route (the photo tray and
/api/photos/upload). It opens the file with Pillow, which reads only the
header, so it is quick even for a 25 MB photo. HEIC / HEIF photos (the
iPhone default) are opened with the pillow-heif decoder too, so a file
that only starts with a HEIC-looking header is no longer taken on trust.

Only real photo formats are accepted (JPEG, PNG, WebP, HEIC/HEIF, AVIF,
GIF). Other formats Pillow can read (PostScript, icon files, text-based
bitmaps ...) are refused as "not a photo".

A picture too large to preview safely (a "decompression bomb": a small
file that unpacks to a huge number of pixels) is refused. The normal limit
is storage.MAX_IMAGE_PIXELS (60 megapixels, above any phone camera's
48 MP). A plain (baseline) JPEG may go up to Pillow's own bomb limit,
about 179 MP, because it can be shrunk while it is decoded; a
progressive JPEG cannot, so it keeps the normal limit.
"""
from __future__ import annotations

import io

try:  # HEIC support (registers itself with Pillow)
    from pillow_heif import register_heif_opener
    register_heif_opener()
except Exception:  # pragma: no cover - optional
    pass


NOT_A_PHOTO = "It could not be opened as an image. Pick a JPEG, PNG, WebP, HEIC, AVIF or GIF photo."

# Pillow format name -> the content type the photo is stored and served as.
PHOTO_FORMATS = {
    "JPEG": "image/jpeg", "MPO": "image/jpeg", "PNG": "image/png",
    "WEBP": "image/webp", "HEIF": "image/heic", "AVIF": "image/avif",
    "GIF": "image/gif",
}


def is_progressive_jpeg(img) -> bool:
    return img.format in ("JPEG", "MPO") and bool(
        img.info.get("progressive") or img.info.get("progression"))


def max_pixels_for(img) -> int:
    """Largest pixel count this picture may have (see module notes)."""
    from services.storage import MAX_IMAGE_PIXELS
    if img.format in ("JPEG", "MPO") and not is_progressive_jpeg(img):
        return JPEG_MAX_PIXELS
    return MAX_IMAGE_PIXELS


JPEG_MAX_PIXELS = 179_000_000


def inspect_photo(body: bytes, filename: str | None = None) -> tuple[str | None, str | None]:
    """(problem, content type). problem is None when the bytes are a photo
    the server accepts, otherwise a plain message saying why not. The
    content type is worked out from the file itself, never from what the
    uploader claimed."""
    from PIL import Image, UnidentifiedImageError
    name = (filename or "").strip()
    lead = f'"{name}" ' if name else "This file "
    not_photo = lead + "is not a photo. " + NOT_A_PHOTO
    too_large = (lead + "is too large a picture to accept. "
                 "Save a smaller copy (under 48 megapixels) and upload that.")
    try:
        img = Image.open(io.BytesIO(body))
        try:
            fmt = img.format
            w, h = img.size
            limit = max_pixels_for(img) if fmt else 0
        finally:
            img.close()
    except Image.DecompressionBombError:
        return too_large, None
    except Exception:
        return not_photo, None
    if fmt not in PHOTO_FORMATS or not w or not h:
        return not_photo, None
    if w * h > limit:
        return too_large, None
    return None, PHOTO_FORMATS[fmt]


def photo_problem(body: bytes, filename: str | None = None) -> str | None:
    """None when the bytes are a photo the server accepts, otherwise a
    plain message saying why not."""
    return inspect_photo(body, filename)[0]
