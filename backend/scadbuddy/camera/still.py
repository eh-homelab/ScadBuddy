"""A printer's camera still (#9925, spec 2026-12-05 G3, G4): one JPEG of the camera's
footage, made by the recorders, which hold the camera bucket's keys, for core to keep as a
blob.

The frame is the first frame of one segment, which core names: the newest segment the
recorders indexed for the printer. A segment starts at a key frame (MediaMTX cuts a segment
at the first key frame after `recordSegmentDuration`, `recorder.py`), so ffmpeg decodes one
frame only. ffmpeg reads the segment over a presigned GET and writes the JPEG to its stdout:
nothing lands on the recorder's disk. The JPEG goes to the bucket under `still_key`, with its
SHA-256 and size as the object's metadata, so a retry of the activity finds it made. No URL
reaches a log or an error: ffmpeg's own output is dropped.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any, Final

from scadbuddy.camera.export import ExportFailedError
from scadbuddy.camera.timelapse import run_ffmpeg

if TYPE_CHECKING:
    from types_aiobotocore_s3 import S3Client

#: The stills' folder below the recorder's prefix; `export.sweep_exports` clears it.
STILL_DIR: Final = "camera-stills"
#: The largest still kept: core's blob kind `camera_still` takes no more
#: (`tools/go/core/internal/blobstore` `Kinds`).
MAX_STILL_BYTES: Final = 4 * 1024 * 1024
#: Every JPEG starts with the SOI marker.
JPEG_START: Final = b"\xff\xd8"


def still_key(prefix: str, still_id: str) -> str:
    """``<prefix>/camera-stills/<still id>.jpg``."""
    head = prefix.strip("/")
    name = f"{STILL_DIR}/{still_id}.jpg"
    return f"{head}/{name}" if head else name


def still_argv(ffmpeg: str, url: str) -> list[str]:
    """The segment's first frame, full size, as a JPEG on stdout, on one thread
    (`timelapse.py` says why one)."""
    return [
        ffmpeg,
        "-hide_banner",
        "-nostdin",
        "-nostats",
        "-loglevel",
        "error",
        "-protocol_whitelist",
        "file,http,https,tcp,tls",
        "-threads",
        "1",
        "-i",
        url,
        "-an",
        "-frames:v",
        "1",
        "-c:v",
        "mjpeg",
        "-q:v",
        "3",
        "-f",
        "image2pipe",
        "pipe:1",
    ]


async def make_still(ffmpeg: str, url: str) -> bytes:
    """The JPEG of the segment at ``url``. Raises `ExportFailedError`, whose text names no
    URL."""
    jpeg = await run_ffmpeg(still_argv(ffmpeg, url), "the still")
    if not jpeg.startswith(JPEG_START):
        raise ExportFailedError("ffmpeg wrote no JPEG")
    if len(jpeg) > MAX_STILL_BYTES:
        raise ExportFailedError(f"the still is more than {MAX_STILL_BYTES} bytes")
    return jpeg


async def made_still(client: S3Client, bucket: str, key: str) -> dict[str, Any] | None:
    """A still made before under ``key``, as its metadata says; None when there is none or
    its metadata is not whole."""
    try:
        head = await client.head_object(Bucket=bucket, Key=key)
    except Exception as error:
        response = getattr(error, "response", None)
        if isinstance(response, dict) and str(response.get("Error", {}).get("Code")) in (
            "404",
            "NoSuchKey",
            "NotFound",
        ):
            return None
        raise
    meta = head.get("Metadata", {})
    try:
        return {"sha256": meta["sha256"], "bytes": int(meta["bytes"])}
    except (KeyError, ValueError):
        return None
