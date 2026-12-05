"""Camera still extraction and content-addressed naming."""

from __future__ import annotations

import asyncio
import hashlib
import logging
import re
from collections.abc import Awaitable, Callable
from pathlib import Path
from typing import Literal

logger = logging.getLogger(__name__)

StillMediaType = Literal["image/jpeg", "image/png", "image/webp"]
StillExtractor = Callable[[Path], Awaitable[tuple[StillMediaType, bytes] | None]]

#: Minimum seconds between automatic stills extracted by a recorder for one printer.
DEFAULT_STILL_INTERVAL = 15.0
#: Matches `BodySizeGate`'s non-JSON limit so a still always fits a single CRUD POST.
STILL_MAX_BYTES = 8 * 1024 * 1024

STILL_EXTENSIONS: dict[StillMediaType, str] = {
    "image/jpeg": "jpg",
    "image/png": "png",
    "image/webp": "webp",
}

_STILL_NAME_RE = re.compile(r"^[0-9a-f]{64}\.(jpg|png|webp)$")


def sniff_still(data: bytes) -> StillMediaType | None:
    """Return the image media type if *data* is a valid non-empty JPEG, PNG, or WebP still."""
    if not data or len(data) > STILL_MAX_BYTES:
        return None
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    return None


def still_name(media_type: StillMediaType, data: bytes) -> str:
    """Content-addressed blob name ``<sha256>.<ext>`` for a validated still."""
    return f"{hashlib.sha256(data).hexdigest()}.{STILL_EXTENSIONS[media_type]}"


def is_valid_still_name(name: str) -> bool:
    """Whether *name* matches ``<64-hex-sha256>.<jpg|png|webp>``."""
    return bool(_STILL_NAME_RE.fullmatch(name))


async def extract_still(
    segment_path: Path, *, timeout: float = 10.0
) -> tuple[StillMediaType, bytes] | None:
    """Extract the first video frame from a completed fMP4 segment as a JPEG still.

    Best-effort: returns ``None`` if ``ffmpeg`` is unavailable, fails, times out, or produces
    an unrecognized image.
    """
    try:
        proc = await asyncio.create_subprocess_exec(
            "ffmpeg",
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-i",
            str(segment_path),
            "-frames:v",
            "1",
            "-f",
            "image2",
            "-c:v",
            "mjpeg",
            "-q:v",
            "4",
            "pipe:1",
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
    except FileNotFoundError:
        logger.warning("camera recorder: ffmpeg is not available; skipping still extraction")
        return None
    except OSError as exc:
        logger.warning("camera recorder: failed to start ffmpeg for %s: %s", segment_path, exc)
        return None

    try:
        stdout, stderr = await asyncio.wait_for(proc.communicate(), timeout=timeout)
    except TimeoutError:
        proc.kill()
        await proc.wait()
        logger.warning("camera recorder: ffmpeg timed out extracting still from %s", segment_path)
        return None

    if proc.returncode != 0:
        detail = stderr.decode(errors="replace").strip()
        logger.warning(
            "camera recorder: ffmpeg exited %s on %s: %s",
            proc.returncode,
            segment_path,
            detail or "no stderr",
        )
        return None

    media_type = sniff_still(stdout)
    if media_type is None:
        logger.warning("camera recorder: ffmpeg produced invalid image output for %s", segment_path)
        return None
    return media_type, stdout
