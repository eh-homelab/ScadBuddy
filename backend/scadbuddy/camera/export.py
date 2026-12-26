"""A print video as one MP4 (#10490, spec 2026-11-23 §6.4): the recording's segments remuxed
by ffmpeg with ``-c copy``, never encoded again, and kept in the camera bucket for a day.

ffmpeg reads each segment from the bucket over a presigned GET (`presign.py`), in order, with
its concat demuxer. Each segment carries its own init section (spec D15), so each is a file
of its own to the demuxer. The output is a fragmented MP4 on stdout (``empty_moov``), which
needs no seekable file, so it streams into a multipart upload: no copy of the video lands on
the recorder's disk. The object appears under its key only when the upload completes, so a
key that exists is a whole export. ffmpeg's own output names the URLs, so none of it is
logged or raised; a failure says only how ffmpeg ended.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import tempfile
from collections.abc import Callable
from datetime import datetime, timedelta
from pathlib import Path
from typing import TYPE_CHECKING, Final

if TYPE_CHECKING:
    from types_aiobotocore_s3 import S3Client
    from types_aiobotocore_s3.type_defs import CompletedPartTypeDef

logger = logging.getLogger(__name__)

#: The exports' folder below the recorder's prefix.
EXPORT_DIR: Final = "camera-exports"
#: The timelapses' folder below the prefix (#7331): core copies each into the blob store.
TIMELAPSE_DIR: Final = "camera-timelapses"
#: How long an export is kept: `sweep_exports` deletes older ones.
EXPORT_KEEP: Final = timedelta(days=1)
#: The longest life of a signed GET of an export (`activities.MAX_URL_LIFE_S`); the sweep
#: keeps an export this much longer than `EXPORT_KEEP`, so no signed URL outlives its file.
URL_LIFE: Final = timedelta(hours=6)
#: Each part of the upload but the last; S3 takes at most 10,000 parts (about 156 GiB here).
PART_BYTES: Final = 16 * 1024 * 1024
#: How much of ffmpeg's output one read takes.
READ_BYTES: Final = 1024 * 1024
#: The most objects one sweep deletes, and one page of its listing holds.
SWEEP_MAX: Final = 1000
#: The most pages of its listing one sweep reads. It runs before a person's still, export or
#: timelapse is made, and a folder with nothing old in it would else be listed to its end.
SWEEP_PAGES: Final = 5


class ExportFailedError(Exception):
    """ffmpeg or the bucket did not make the export. The text names neither a URL nor a key."""


def export_key(prefix: str, recording_id: str, export_id: str, folder: str = EXPORT_DIR) -> str:
    """``<prefix>/<folder>/<recording id>/<export id>.mp4``, ``folder`` `EXPORT_DIR` or
    `TIMELAPSE_DIR`."""
    head = prefix.strip("/")
    name = f"{folder}/{recording_id}/{export_id}.mp4"
    return f"{head}/{name}" if head else name


def ffmpeg_argv(ffmpeg: str, listing: Path) -> list[str]:
    """Remux the concat list's files, video only, into a fragmented MP4 on stdout."""
    return [
        ffmpeg,
        "-hide_banner",
        "-nostdin",
        "-nostats",
        "-loglevel",
        "error",
        "-protocol_whitelist",
        "file,http,https,tcp,tls",
        "-f",
        "concat",
        "-safe",
        "0",
        "-i",
        str(listing),
        "-map",
        "0:v",
        "-c",
        "copy",
        "-f",
        "mp4",
        "-movflags",
        "frag_keyframe+empty_moov+default_base_moof",
        # Fewer, longer fragments: a keyframe comes every second.
        "-min_frag_duration",
        "10000000",
        "pipe:1",
    ]


async def build_export(
    client: S3Client,
    bucket: str,
    key: str,
    urls: list[str],
    *,
    ffmpeg: str,
    beat: Callable[[int], None],
) -> int:
    """Remux ``urls`` into ``key``; the bytes stored. ``beat`` is called with the bytes sent
    so far after each read. Raises `ExportFailedError`; the upload is aborted then."""
    upload = await client.create_multipart_upload(Bucket=bucket, Key=key, ContentType="video/mp4")
    upload_id = upload["UploadId"]
    try:
        with tempfile.TemporaryDirectory(prefix="camera-export-") as folder:
            listing = Path(folder) / "list.ffconcat"
            listing.write_text(
                "ffconcat version 1.0\n" + "".join(f"file '{url}'\n" for url in urls)
            )
            total = await _remux_into(client, bucket, key, upload_id, listing, ffmpeg, beat)
    except BaseException:
        with contextlib.suppress(Exception):
            await client.abort_multipart_upload(Bucket=bucket, Key=key, UploadId=upload_id)
        raise
    return total


async def _remux_into(
    client: S3Client,
    bucket: str,
    key: str,
    upload_id: str,
    listing: Path,
    ffmpeg: str,
    beat: Callable[[int], None],
) -> int:
    try:
        process = await asyncio.create_subprocess_exec(
            *ffmpeg_argv(ffmpeg, listing),
            stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
        )
    except OSError as error:
        raise ExportFailedError(f"ffmpeg did not start: {type(error).__name__}") from None
    assert process.stdout is not None
    parts: list[CompletedPartTypeDef] = []
    total = 0
    buffer = bytearray()

    async def send(body: bytes) -> None:
        number = len(parts) + 1
        try:
            sent = await client.upload_part(
                Bucket=bucket, Key=key, UploadId=upload_id, PartNumber=number, Body=body
            )
        except Exception as error:
            why = _why(error)
            raise ExportFailedError(f"the bucket did not take part {number}: {why}") from None
        parts.append({"PartNumber": number, "ETag": sent["ETag"]})

    try:
        while chunk := await process.stdout.read(READ_BYTES):
            buffer += chunk
            total += len(chunk)
            beat(total)
            if len(buffer) >= PART_BYTES:
                await send(bytes(buffer[:PART_BYTES]))
                del buffer[:PART_BYTES]
        code = await process.wait()
    finally:
        if process.returncode is None:
            process.kill()
            await process.wait()
    if code != 0:
        raise ExportFailedError(f"ffmpeg exited with {code}")
    if total == 0:
        raise ExportFailedError("ffmpeg wrote nothing")
    await send(bytes(buffer))
    try:
        await client.complete_multipart_upload(
            Bucket=bucket, Key=key, UploadId=upload_id, MultipartUpload={"Parts": parts}
        )
    except Exception as error:
        raise ExportFailedError(f"the bucket did not complete the upload: {_why(error)}") from None
    return total


def _why(error: Exception) -> str:
    response = getattr(error, "response", None)
    if isinstance(response, dict):
        code = response.get("Error", {}).get("Code")
        if isinstance(code, str) and code.isalnum():
            return f"{type(error).__name__} {code}"
    return type(error).__name__


async def exists(client: S3Client, bucket: str, key: str, now: datetime) -> int | None:
    """The export's size, or None when there is none or it is older than `EXPORT_KEEP`: an
    old one is built again, so a URL is signed only for an export the sweep keeps for
    `URL_LIFE` more."""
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
    if head["LastModified"] < now - EXPORT_KEEP:
        return None
    return int(head["ContentLength"])


async def sweep_exports(
    client: S3Client, bucket: str, prefix: str, now: datetime, folder_name: str = EXPORT_DIR
) -> int:
    """Delete the files under ``folder_name`` older than `EXPORT_KEEP` plus `URL_LIFE`, and
    abort the uploads begun more than `EXPORT_KEEP` ago (a recorder stopped while it
    uploaded); how many it removed. At most `SWEEP_MAX` files a call, among the first
    `SWEEP_PAGES` pages of the listing. An old file past those is a later sweep's: the young
    ones before it are swept as they grow old."""
    head = prefix.strip("/")
    folder = f"{head}/{folder_name}/" if head else f"{folder_name}/"
    before = now - EXPORT_KEEP
    removed = 0
    keep_from = before - URL_LIFE
    old: list[str] = []
    # Past the first page too: the keys sort by name, so young ones can fill it (#11903).
    token: str | None = None
    for _ in range(SWEEP_PAGES):
        if token is None:
            listed = await client.list_objects_v2(Bucket=bucket, Prefix=folder, MaxKeys=SWEEP_MAX)
        else:
            listed = await client.list_objects_v2(
                Bucket=bucket, Prefix=folder, MaxKeys=SWEEP_MAX, ContinuationToken=token
            )
        old += [o["Key"] for o in listed.get("Contents", []) if o["LastModified"] < keep_from]
        token = listed.get("NextContinuationToken")
        if len(old) >= SWEEP_MAX or not listed.get("IsTruncated") or token is None:
            break
    # What is past the most is the next sweep's.
    old = old[:SWEEP_MAX]
    if old:
        await client.delete_objects(
            Bucket=bucket, Delete={"Objects": [{"Key": key} for key in old], "Quiet": True}
        )
        removed += len(old)
    uploads = await client.list_multipart_uploads(Bucket=bucket, Prefix=folder)
    for upload in uploads.get("Uploads", []):
        if upload["Initiated"] < before:
            await client.abort_multipart_upload(
                Bucket=bucket, Key=upload["Key"], UploadId=upload["UploadId"]
            )
            removed += 1
    return removed
