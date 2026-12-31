"""Check that an uploaded voice recording really is a sound file
(regression 12/31/2026 round 3).

A daily report voice note accepted any file, for example an HTML page; it
then showed in the report's voice note list and only said "Playback
failed." Every voice upload route now looks at the file's first bytes (not
only the type the browser declared) and refuses anything that is not a
known audio or video container with a plain 422.

Recognised containers cover what phones and browsers record:
  - WebM / Matroska (Chrome, Firefox, Android: audio/webm;codecs=opus)
  - MP4 / M4A / 3GP / QuickTime (Safari and iPhone: audio/mp4)
  - Ogg (Firefox: audio/ogg;codecs=opus)
  - MP3, AAC (ADTS and ADIF), WAV, FLAC, AIFF, AMR, Apple CAF, WMA / ASF
"""
from __future__ import annotations

from typing import Optional

from fastapi import HTTPException

# Box types that can open an MP4 / QuickTime file (bytes 4-8).
_MP4_FIRST_BOXES = (b"ftyp", b"moov", b"mdat", b"free", b"skip", b"wide", b"pnot")
_ASF_GUID = bytes.fromhex("3026b2758e66cf11a6d900aa0062ce6c")


def looks_like_audio(data: bytes) -> bool:
    """True when the bytes start like a known audio or video container."""
    if not data or len(data) < 4:
        return False
    head = data[:16]
    if head[:4] == b"\x1a\x45\xdf\xa3":          # WebM / Matroska (EBML)
        return True
    if head[:4] == b"OggS":                       # Ogg (Opus, Vorbis)
        return True
    if len(head) >= 8 and head[4:8] in _MP4_FIRST_BOXES:  # MP4 / M4A / 3GP
        return True
    if head[:3] == b"ID3":                        # MP3 with tags
        return True
    if head[0] == 0xFF and (head[1] & 0xE0) == 0xE0:  # MP3 / AAC frame
        return True
    if head[:4] == b"RIFF" and len(head) >= 12 and head[8:12] == b"WAVE":
        return True
    if head[:4] == b"fLaC":                       # FLAC
        return True
    if head[:4] == b"FORM" and len(head) >= 12 and head[8:12] in (b"AIFF", b"AIFC"):
        return True
    if head[:5] == b"#!AMR":                      # AMR (older Android)
        return True
    if head[:4] == b"caff":                       # Apple Core Audio
        return True
    if head[:4] == b"ADIF":                       # AAC (ADIF)
        return True
    if data[:16] == _ASF_GUID:                    # WMA / ASF
        return True
    return False


def not_audio_message(filename: Optional[str]) -> str:
    name = (filename or "").strip().replace('"', "'")
    if len(name) > 100:
        name = name[:97] + "..."
    shown = f'"{name}"' if name else "This file"
    return f"{shown} is not a sound recording. Record again or pick an audio file."


def ensure_audio(data: bytes, filename: Optional[str]) -> None:
    """Raise a plain 422 when the upload is not a sound recording."""
    if not looks_like_audio(data):
        raise HTTPException(422, not_audio_message(filename))


__all__ = ["looks_like_audio", "not_audio_message", "ensure_audio"]
