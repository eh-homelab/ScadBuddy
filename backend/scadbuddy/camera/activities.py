"""The recorders' `camera` queue (#7329, spec §6.1 "Camera worker", D10): the work that needs
the camera bucket's keys, which only the recorder pods hold. Go core runs each activity as a
Standalone Activity on this queue (`tools/go/core/internal/printrecordings`).

- `camera_presign`: signs a GET of each segment a playlist names (`presign.py`).
- `camera_export` (#10490): remuxes a recording's segments into one MP4 in the bucket, once,
  and signs a GET of it (`export.py`).
- `camera_timelapse` (#7331): one frame per layer change into an H.264 MP4 in the bucket,
  once per `timelapse_id`, and a GET of it signed (`timelapse.py`); core copies it into the
  blob store. It has a queue of its own (`TIMELAPSE_QUEUE_SUFFIX`).
- `camera_still` (#9925): the first frame of one segment as a JPEG in the bucket, once per
  `still_id`, and a GET of it signed (`still.py`); core keeps it as a blob.

Any Temporal client of the namespace can start an activity here, so each takes only a request
sealed under the key core and the recorders share, and seals its answer (`presign_seal.py`,
each activity with its own associated data). Each reads and signs only segment keys under the
recorder's prefix (`uploads.object_key`'s shape), and its own exports, for at most
`MAX_URL_LIFE_S`.

Each activity takes one JSON object and checks it in its body, so a bad input is a
non-retryable `invalid_input`, never a decode failure Temporal retries. No key, URL or
signature reaches a log."""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import logging
import re
import time
from collections.abc import AsyncIterator, Callable
from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING, Any, Final, TypeVar

from pydantic import BaseModel, ConfigDict, Field, ValidationError
from temporalio import activity
from temporalio.exceptions import ApplicationError

from scadbuddy.camera.export import (
    PART_BYTES,
    TIMELAPSE_DIR,
    ExportFailedError,
    build_export,
    exists,
    export_key,
    sweep_exports,
)
from scadbuddy.camera.presign import MAX_KEYS, PresignRefusedError, presign_gets
from scadbuddy.camera.presign_seal import (
    EXPORT,
    MAX_SKEW_S,
    PRESIGN,
    STILL,
    TIMELAPSE,
    Purpose,
    SealRefusedError,
    open_request,
    seal_key,
    seal_response,
)
from scadbuddy.camera.settings import RecorderSettings
from scadbuddy.camera.still import STILL_DIR, made_still, make_still, still_key
from scadbuddy.camera.timelapse import Segment, build_timelapse
from scadbuddy.camera.uploads import Uploader

if TYPE_CHECKING:
    from types_aiobotocore_s3 import S3Client
    from types_aiobotocore_s3.type_defs import CompletedPartTypeDef

logger = logging.getLogger(__name__)

#: The task queue: `SCADBUDDY_TEMPORAL_TASK_QUEUE_CAMERA` on the recorders and in core.
DEFAULT_QUEUE = "camera"
#: The timelapses' own queue is the camera queue's name with this after it (core's
#: `timelapseQueue`), so that a recorder takes one only when it can start it.
TIMELAPSE_QUEUE_SUFFIX: Final = "-timelapse"
#: The longest a signed URL holds: core asks for 6 h (`signer.go` `urlLife`, spec §6.4).
MAX_URL_LIFE_S: Final = 6 * 3600
#: A segment's object key below the prefix: `uploads.object_key`.
SEGMENT_KEY: Final = re.compile(
    r"camera/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
    r"/\d{4}/\d{2}/\d{2}/\d{6}\.\d{6}\.mp4"
)


#: The exports one recorder builds at once; another waits, heartbeating.
EXPORTS_AT_ONCE: Final = 2
#: How often an export that waits for its turn heartbeats.
WAIT_BEAT_S: Final = 10.0
_UUID: Final = r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
#: How long a timelapse's make may show no progress before its heartbeats stop, and core starts
#: it on another recorder: longer than one call of the bucket with the client's own retries.
STALL_S: Final = 15 * 60.0
#: Part of the name of a make's kept progress (`_KeptProgress`): a change of what `timelapse.py`
#: keeps, or of how it chooses a frame, takes a new number.
PROGRESS_VERSION: Final = 1
#: A printer's folder of segments, relative to the prefix.
PRINTER_DIR: Final = re.compile(rf"camera/{_UUID}/")
#: A segment's name in its printer's folder, without `.mp4`.
SEGMENT_NAME: Final = re.compile(r"\d{4}/\d{2}/\d{2}/\d{6}\.\d{6}")


class SealedInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    v: int = Field(ge=1, le=1)
    sealed: str = Field(max_length=4 * 1024 * 1024)


class PresignInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    keys: list[str] = Field(max_length=MAX_KEYS)
    expires_s: int = Field(ge=1, le=MAX_URL_LIFE_S)
    issued_at: int


class ExportInput(BaseModel):
    """A print video to export: its segments are ``<dir><name>.mp4`` in order."""

    model_config = ConfigDict(extra="forbid")

    recording_id: str = Field(pattern=rf"^{_UUID}$")
    #: core's hash of the segments: one export per set of segments.
    export_id: str = Field(pattern=r"^[0-9a-f]{64}$")
    dir: str = Field(max_length=1024)
    names: list[str] = Field(min_length=1, max_length=MAX_KEYS)
    filename: str = Field(pattern=r"^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\.mp4$")
    expires_s: int = Field(ge=1, le=MAX_URL_LIFE_S)
    issued_at: int


#: The most layer changes one timelapse takes.
MAX_LAYERS: Final = 20000
#: The largest timelapse kept: core's blob uploads' limit (blobstore `uploadMax`).
MAX_TIMELAPSE_BYTES: Final = 256 * 1024 * 1024
#: The timelapses one recorder makes at once (`recorder.py` `timelapse_worker`); another waits
#: in the queue, where any recorder can take it.
TIMELAPSES_AT_ONCE: Final = 1
#: The type of a timelapse make's answer that it broke, on the bucket for one: core tries it
#: again, but not without end (`timelapse.go` `brokenTries`).
RECORDER_BROKE: Final = "recorder_broke"


class TimelapseSegment(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: str = Field(max_length=64)
    start_ms: int
    duration_ms: int = Field(ge=1, le=600_000)


class TimelapseInput(BaseModel):
    """A print's timelapse: the video's segments, ``<dir><name>.mp4`` in order, and the
    times of its layer changes (Unix ms)."""

    model_config = ConfigDict(extra="forbid")

    recording_id: str = Field(pattern=rf"^{_UUID}$")
    #: core's id of this make: one file per id, so a retry of the activity reuses it.
    timelapse_id: str = Field(pattern=r"^[0-9a-f]{64}$")
    dir: str = Field(max_length=1024)
    segments: list[TimelapseSegment] = Field(min_length=1, max_length=MAX_KEYS)
    layers: list[int] = Field(min_length=1, max_length=MAX_LAYERS)
    fps: int = Field(ge=1, le=120)
    filename: str = Field(pattern=r"^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\.mp4$")
    expires_s: int = Field(ge=1, le=MAX_URL_LIFE_S)
    issued_at: int


class StillInput(BaseModel):
    """A still of one segment, ``<dir><name>.mp4``."""

    model_config = ConfigDict(extra="forbid")

    #: core's hash of the segment's key: one still per segment, so a retry reuses it.
    still_id: str = Field(pattern=r"^[0-9a-f]{64}$")
    dir: str = Field(max_length=1024)
    name: str = Field(max_length=64)
    expires_s: int = Field(ge=1, le=MAX_URL_LIFE_S)
    issued_at: int


def _invalid(message: str) -> ApplicationError:
    return ApplicationError(message, type="invalid_input", non_retryable=True)


Model = TypeVar("Model", bound=BaseModel)


class CameraActivities:
    def __init__(self, settings: RecorderSettings, *, ffmpeg: str = "ffmpeg") -> None:
        self._settings = settings
        self._ffmpeg = ffmpeg
        self._uploader = Uploader(settings)
        self._building = asyncio.Semaphore(EXPORTS_AT_ONCE)

    async def client(self) -> S3Client:
        return await self._uploader.client()

    async def aclose(self) -> None:
        await self._uploader.aclose()

    def _head(self) -> str:
        prefix = self._settings.camera_s3_prefix.strip("/")
        return prefix + "/" if prefix else ""

    def _opened(
        self, raw: dict[str, Any], model: type[Model], purpose: Purpose, what: str
    ) -> tuple[bytes, bytes, Model]:
        """The seal's key, the request's nonce and the request, or `invalid_input`."""
        settings = self._settings
        if settings.camera_presign_key is None:
            raise _invalid("this recorder has no presign key")
        key = seal_key(settings.camera_presign_key.get_secret_value())
        try:
            envelope = SealedInput.model_validate(raw)
            nonce, plain = open_request(key, envelope.sealed, purpose=purpose)
        except (ValidationError, SealRefusedError):
            raise _invalid("not a request sealed by core") from None
        try:
            ask = model.model_validate(plain)
        except ValidationError as error:
            raise _invalid(f"not {what}: {error.error_count()} problem(s)") from None
        if abs(time.time() - plain["issued_at"]) > MAX_SKEW_S:
            raise _invalid("the request is too old or from the future")
        return key, nonce, ask

    @activity.defn(name="camera_presign")
    async def presign(self, raw: dict[str, Any]) -> dict[str, Any]:
        settings = self._settings
        key, nonce, ask = self._opened(raw, PresignInput, PRESIGN, "a presign request")
        head = self._head()
        if any(
            not key_.startswith(head) or not SEGMENT_KEY.fullmatch(key_[len(head) :])
            for key_ in ask.keys
        ):
            raise _invalid("a key is not one of the recorder's segments")
        try:
            signed = presign_gets(
                endpoint=settings.camera_s3_endpoint,
                bucket=settings.camera_s3_bucket,
                region="us-east-1",
                access_key=settings.camera_s3_access_key.get_secret_value(),
                secret_key=settings.camera_s3_secret_key.get_secret_value(),
                keys=ask.keys,
                expires_s=ask.expires_s,
                now=datetime.now(UTC),
            )
        except PresignRefusedError as refusal:
            raise _invalid(str(refusal)) from None
        answer = {
            "base": signed.base,
            "query": signed.query,
            "signatures": signed.signatures,
            "expires_at": signed.expires_at.isoformat(),
        }
        return {"v": 1, "sealed": seal_response(key, nonce, answer)}

    @activity.defn(name="camera_export")
    async def export(self, raw: dict[str, Any]) -> dict[str, Any]:
        """The recording's MP4 (#10490): built once per `export_id`, kept for a day
        (`export.EXPORT_KEEP`), and a GET of it signed for `expires_s`."""
        settings = self._settings
        key, nonce, ask = self._opened(raw, ExportInput, EXPORT, "an export request")
        self._folder(ask.dir)
        if any(not SEGMENT_NAME.fullmatch(name) for name in ask.names):
            raise _invalid("a name is not one of the recorder's segments")
        target = export_key(settings.camera_s3_prefix, ask.recording_id, ask.export_id)
        client = await self.client()
        size = await exists(client, settings.camera_s3_bucket, target, datetime.now(UTC))
        built = False
        if size is None:
            await self._turn()
            try:
                size, built = await self._build(client, target, ask)
            finally:
                self._building.release()
        url, expires_at = await self._signed_get(target, ask.filename, ask.expires_s)
        answer = {"url": url, "expires_at": expires_at, "bytes": size, "built": built}
        return {"v": 1, "sealed": seal_response(key, nonce, answer, purpose=EXPORT)}

    async def _turn(self) -> None:
        """Wait for one of the `EXPORTS_AT_ONCE` builds, heartbeating."""
        while True:
            try:
                await asyncio.wait_for(self._building.acquire(), WAIT_BEAT_S)
                return
            except TimeoutError:
                activity.heartbeat("waiting")

    def _folder(self, folder: str) -> str:
        """``folder``, a printer's folder of segments, or `invalid_input`."""
        head = self._head()
        rest = folder[len(head) :] if folder.startswith(head) else ""
        if not PRINTER_DIR.fullmatch(rest):
            raise _invalid("the folder is not one of the recorder's printers")
        return folder

    def _signed_urls(self, folder: str, names: list[str]) -> list[str]:
        settings = self._settings
        signed = presign_gets(
            endpoint=settings.camera_s3_endpoint,
            bucket=settings.camera_s3_bucket,
            region="us-east-1",
            access_key=settings.camera_s3_access_key.get_secret_value(),
            secret_key=settings.camera_s3_secret_key.get_secret_value(),
            keys=[f"{folder}{name}.mp4" for name in names],
            expires_s=MAX_URL_LIFE_S,
            now=datetime.now(UTC),
        )
        return [
            f"{signed.base}{folder}{name}.mp4?{signed.query}&X-Amz-Signature={signature}"
            for name, signature in zip(names, signed.signatures, strict=True)
        ]

    async def _signed_get(self, key: str, filename: str, expires_s: int) -> tuple[str, str]:
        """A GET of ``key`` served as the attachment ``filename``, and when it expires."""
        client = await self.client()
        url = await client.generate_presigned_url(
            "get_object",
            Params={
                "Bucket": self._settings.camera_s3_bucket,
                "Key": key,
                "ResponseContentDisposition": f'attachment; filename="{filename}"',
            },
            ExpiresIn=expires_s,
        )
        expires_at = (datetime.now(UTC) + timedelta(seconds=expires_s)).isoformat()
        return url, expires_at

    @activity.defn(name="camera_timelapse")
    async def timelapse(self, raw: dict[str, Any]) -> dict[str, Any]:
        """The recording's timelapse (#7331): built once per `timelapse_id`, kept for a day
        (`export.EXPORT_KEEP`) for core to copy, and a GET of it signed for `expires_s`."""
        settings = self._settings
        key, nonce, ask = self._opened(raw, TimelapseInput, TIMELAPSE, "a timelapse request")
        folder = self._folder(ask.dir)
        if any(not SEGMENT_NAME.fullmatch(s.name) for s in ask.segments):
            raise _invalid("a name is not one of the recorder's segments")
        bucket = settings.camera_s3_bucket
        target = export_key(
            settings.camera_s3_prefix, ask.recording_id, ask.timelapse_id, TIMELAPSE_DIR
        )
        try:
            async with _beating() as beat:
                client = await self.client()
                made = await _made(client, bucket, target)
                built = False
                if made is None:
                    made = await self._make_timelapse(client, target, folder, ask, beat)
                    built = True
            url, expires_at = await self._signed_get(target, ask.filename, ask.expires_s)
        except ApplicationError:
            raise
        except Exception as error:
            # A recorder's stop is a `CancelledError`, which is no `Exception`.
            raise ApplicationError(
                f"the recorder's make broke: {type(error).__name__}", type=RECORDER_BROKE
            ) from error
        answer = {"url": url, "expires_at": expires_at, "built": built, **made}
        return {"v": 1, "sealed": seal_response(key, nonce, answer, purpose=TIMELAPSE)}

    @activity.defn(name="camera_still")
    async def still(self, raw: dict[str, Any]) -> dict[str, Any]:
        """The segment's still (#9925): made once per `still_id`, kept for a day
        (`export.EXPORT_KEEP`) for core to copy, and a GET of it signed for `expires_s`."""
        settings = self._settings
        key, nonce, ask = self._opened(raw, StillInput, STILL, "a still request")
        folder = self._folder(ask.dir)
        if not SEGMENT_NAME.fullmatch(ask.name):
            raise _invalid("the name is not one of the recorder's segments")
        bucket = settings.camera_s3_bucket
        target = still_key(settings.camera_s3_prefix, ask.still_id)
        client = await self.client()
        made = await made_still(client, bucket, target)
        built = False
        if made is None:
            try:
                await sweep_exports(
                    client, bucket, settings.camera_s3_prefix, datetime.now(UTC), STILL_DIR
                )
            except Exception as error:
                logger.warning("the still sweep failed: %s", type(error).__name__)
            try:
                jpeg = await make_still(self._ffmpeg, self._signed_urls(folder, [ask.name])[0])
            except ExportFailedError as failure:
                raise ApplicationError(str(failure), type="still_failed") from None
            made = {"sha256": hashlib.sha256(jpeg).hexdigest(), "bytes": len(jpeg)}
            await client.put_object(
                Bucket=bucket,
                Key=target,
                Body=jpeg,
                ContentType="image/jpeg",
                Metadata={name: str(value) for name, value in made.items()},
            )
            built = True
        url, expires_at = await self._signed_get(target, "still.jpg", ask.expires_s)
        answer = {"url": url, "expires_at": expires_at, "built": built, **made}
        return {"v": 1, "sealed": seal_response(key, nonce, answer, purpose=STILL)}

    async def _make_timelapse(
        self,
        client: S3Client,
        target: str,
        folder: str,
        ask: TimelapseInput,
        beat: Callable[[], None],
    ) -> dict[str, Any]:
        settings = self._settings
        bucket = settings.camera_s3_bucket
        try:
            await sweep_exports(
                client, bucket, settings.camera_s3_prefix, datetime.now(UTC), TIMELAPSE_DIR
            )
        except Exception as error:
            logger.warning("the timelapse sweep failed: %s", type(error).__name__)
        segments = [Segment(s.name, s.start_ms, s.duration_ms) for s in ask.segments]
        # The file is uploaded under a working key, then copied to ``target`` with its
        # metadata, so ``target`` exists only whole and with what `_made` reads.
        working = target.removesuffix(".mp4") + ".part"
        upload = await client.create_multipart_upload(
            Bucket=bucket, Key=working, ContentType="video/mp4"
        )
        upload_id = upload["UploadId"]
        parts = _Parts(client, bucket, working, upload_id)
        progress = _KeptProgress(
            client, bucket, f"{target.removesuffix('.mp4')}.progress-{PROGRESS_VERSION}/"
        )
        try:
            try:
                picks = await build_timelapse(
                    ask.layers,
                    segments,
                    # Signed at each read: a long print's make outlives a URL (#11656).
                    lambda segment: self._signed_urls(folder, [segment.name])[0],
                    ffmpeg=self._ffmpeg,
                    fps=ask.fps,
                    sink=parts.add,
                    beat=beat,
                    progress=progress,
                )
                await parts.complete()
            except ExportFailedError as failure:
                raise ApplicationError(str(failure), type="timelapse_failed") from None
        except BaseException:
            with contextlib.suppress(Exception):
                await client.abort_multipart_upload(Bucket=bucket, Key=working, UploadId=upload_id)
            raise
        made = {
            "sha256": parts.sha256.hexdigest(),
            "bytes": parts.total,
            "frames": len(picks),
            "parked": sum(1 for pick in picks if pick.parked),
        }
        try:
            await client.copy_object(
                Bucket=bucket,
                Key=target,
                CopySource={"Bucket": bucket, "Key": working},
                ContentType="video/mp4",
                Metadata={name: str(value) for name, value in made.items()},
                MetadataDirective="REPLACE",
            )
        finally:
            with contextlib.suppress(Exception):
                await client.delete_object(Bucket=bucket, Key=working)
        await progress.clear()
        return made

    async def _build(self, client: S3Client, target: str, ask: ExportInput) -> tuple[int, bool]:
        settings = self._settings
        bucket = settings.camera_s3_bucket
        try:
            await sweep_exports(client, bucket, settings.camera_s3_prefix, datetime.now(UTC))
        except Exception as error:
            logger.warning("the export sweep failed: %s", type(error).__name__)
        # Another attempt may have built it while this one waited.
        size = await exists(client, bucket, target, datetime.now(UTC))
        if size is not None:
            return size, False
        urls = self._signed_urls(ask.dir, ask.names)
        try:
            size = await build_export(
                client, bucket, target, urls, ffmpeg=self._ffmpeg, beat=activity.heartbeat
            )
        except ExportFailedError as failure:
            raise ApplicationError(str(failure), type="export_failed") from None
        return size, True


@contextlib.asynccontextmanager
async def _beating() -> AsyncIterator[Callable[[], None]]:
    """Heartbeat the activity every `WAIT_BEAT_S`, until its work has shown no progress for
    `STALL_S`; the work calls the function this gives as it goes on."""
    moved = time.monotonic()

    def beat() -> None:
        nonlocal moved
        moved = time.monotonic()

    async def keep() -> None:
        while time.monotonic() - moved < STALL_S:
            activity.heartbeat()
            await asyncio.sleep(WAIT_BEAT_S)

    beats = asyncio.create_task(keep())
    try:
        yield beat
    finally:
        beats.cancel()


class _KeptProgress:
    """A make's `timelapse.Progress`, as objects of the bucket under ``folder``. `sweep_exports`
    deletes what a make that never ended leaves."""

    def __init__(self, client: S3Client, bucket: str, folder: str) -> None:
        self._client, self._bucket, self._folder = client, bucket, folder

    async def load(self, name: str) -> bytes | None:
        try:
            got = await self._client.get_object(Bucket=self._bucket, Key=self._folder + name)
            async with got["Body"] as body:
                return await body.read()
        except Exception as error:
            if not _is_missing(error):
                logger.warning("a timelapse's progress was not read: %s", type(error).__name__)
            return None

    async def save(self, name: str, body: bytes) -> None:
        try:
            await self._client.put_object(Bucket=self._bucket, Key=self._folder + name, Body=body)
        except Exception as error:
            logger.warning("a timelapse's progress was not kept: %s", type(error).__name__)

    async def clear(self) -> None:
        try:
            listed = await self._client.list_objects_v2(Bucket=self._bucket, Prefix=self._folder)
            if keys := [o["Key"] for o in listed.get("Contents", [])]:
                await self._client.delete_objects(
                    Bucket=self._bucket,
                    Delete={"Objects": [{"Key": key} for key in keys], "Quiet": True},
                )
        except Exception as error:
            logger.warning("a timelapse's progress was not deleted: %s", type(error).__name__)


def _is_missing(error: Exception) -> bool:
    response = getattr(error, "response", None)
    return isinstance(response, dict) and str(response.get("Error", {}).get("Code")) in (
        "404",
        "NoSuchKey",
        "NotFound",
    )


class _Parts:
    """A multipart upload fed piece by piece, hashed as it goes; at most
    `MAX_TIMELAPSE_BYTES`."""

    def __init__(self, client: S3Client, bucket: str, key: str, upload_id: str) -> None:
        self._client, self._bucket, self._key, self._upload_id = client, bucket, key, upload_id
        self._parts: list[CompletedPartTypeDef] = []
        self._buffer = bytearray()
        self.sha256 = hashlib.sha256()
        self.total = 0

    async def add(self, chunk: bytes) -> None:
        self.total += len(chunk)
        if self.total > MAX_TIMELAPSE_BYTES:
            raise ApplicationError(
                f"the timelapse is more than {MAX_TIMELAPSE_BYTES} bytes",
                type="timelapse_failed",
                non_retryable=True,
            )
        self.sha256.update(chunk)
        self._buffer += chunk
        if len(self._buffer) >= PART_BYTES:
            await self._send(bytes(self._buffer[:PART_BYTES]))
            del self._buffer[:PART_BYTES]

    async def complete(self) -> None:
        await self._send(bytes(self._buffer))
        self._buffer.clear()
        try:
            await self._client.complete_multipart_upload(
                Bucket=self._bucket,
                Key=self._key,
                UploadId=self._upload_id,
                MultipartUpload={"Parts": self._parts},
            )
        except Exception as error:
            raise ExportFailedError(
                f"the bucket did not complete the upload: {type(error).__name__}"
            ) from None

    async def _send(self, body: bytes) -> None:
        number = len(self._parts) + 1
        try:
            sent = await self._client.upload_part(
                Bucket=self._bucket,
                Key=self._key,
                UploadId=self._upload_id,
                PartNumber=number,
                Body=body,
            )
        except Exception as error:
            raise ExportFailedError(
                f"the bucket did not take part {number}: {type(error).__name__}"
            ) from None
        self._parts.append({"PartNumber": number, "ETag": sent["ETag"]})


async def _made(client: S3Client, bucket: str, key: str) -> dict[str, Any] | None:
    """A timelapse made before under ``key``, as its metadata says; None when there is none."""
    try:
        head = await client.head_object(Bucket=bucket, Key=key)
    except Exception as error:
        if _is_missing(error):
            return None
        raise
    meta = head.get("Metadata", {})
    try:
        return {
            "sha256": meta["sha256"],
            "bytes": int(meta["bytes"]),
            "frames": int(meta["frames"]),
            "parked": int(meta["parked"]),
        }
    except (KeyError, ValueError):
        # Not one this activity wrote whole: make it again over it.
        return None
