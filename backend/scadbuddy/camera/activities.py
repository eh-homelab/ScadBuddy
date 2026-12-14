"""The recorders' `camera` queue (#7329, spec §6.1 "Camera worker", D10): the work that needs
the camera bucket's keys, which only the recorder pods hold. Go core runs each activity as a
Standalone Activity on this queue (`tools/go/core/internal/printrecordings`).

- `camera_presign`: signs a GET of each segment a playlist names (`presign.py`).
- `camera_export` (#10490): remuxes a recording's segments into one MP4 in the bucket, once,
  and signs a GET of it (`export.py`).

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
import logging
import re
import time
from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING, Any, Final, TypeVar

from pydantic import BaseModel, ConfigDict, Field, ValidationError
from temporalio import activity
from temporalio.exceptions import ApplicationError

from scadbuddy.camera.export import (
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
    Purpose,
    SealRefusedError,
    open_request,
    seal_key,
    seal_response,
)
from scadbuddy.camera.settings import RecorderSettings
from scadbuddy.camera.uploads import Uploader

if TYPE_CHECKING:
    from types_aiobotocore_s3 import S3Client

logger = logging.getLogger(__name__)

#: The task queue: `SCADBUDDY_TEMPORAL_TASK_QUEUE_CAMERA` on the recorders and in core.
DEFAULT_QUEUE = "camera"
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
        head = self._head()
        folder = ask.dir[len(head) :] if ask.dir.startswith(head) else ""
        if not PRINTER_DIR.fullmatch(folder):
            raise _invalid("the folder is not one of the recorder's printers")
        if any(not SEGMENT_NAME.fullmatch(name) for name in ask.names):
            raise _invalid("a name is not one of the recorder's segments")
        bucket = settings.camera_s3_bucket
        target = export_key(settings.camera_s3_prefix, ask.recording_id, ask.export_id)
        client = await self.client()
        size = await exists(client, bucket, target, datetime.now(UTC))
        built = False
        if size is None:
            await self._turn()
            try:
                size, built = await self._build(client, target, ask)
            finally:
                self._building.release()
        url = await client.generate_presigned_url(
            "get_object",
            Params={
                "Bucket": bucket,
                "Key": target,
                "ResponseContentDisposition": f'attachment; filename="{ask.filename}"',
            },
            ExpiresIn=ask.expires_s,
        )
        answer = {
            "url": url,
            "expires_at": (datetime.now(UTC) + timedelta(seconds=ask.expires_s)).isoformat(),
            "bytes": size,
            "built": built,
        }
        return {"v": 1, "sealed": seal_response(key, nonce, answer, purpose=EXPORT)}

    async def _turn(self) -> None:
        """Wait for one of `EXPORTS_AT_ONCE`, heartbeating."""
        while True:
            try:
                await asyncio.wait_for(self._building.acquire(), WAIT_BEAT_S)
                return
            except TimeoutError:
                activity.heartbeat("waiting")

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
        signed = presign_gets(
            endpoint=settings.camera_s3_endpoint,
            bucket=bucket,
            region="us-east-1",
            access_key=settings.camera_s3_access_key.get_secret_value(),
            secret_key=settings.camera_s3_secret_key.get_secret_value(),
            keys=[f"{ask.dir}{name}.mp4" for name in ask.names],
            expires_s=MAX_URL_LIFE_S,
            now=datetime.now(UTC),
        )
        urls = [
            f"{signed.base}{ask.dir}{name}.mp4?{signed.query}&X-Amz-Signature={signature}"
            for name, signature in zip(ask.names, signed.signatures, strict=True)
        ]
        try:
            size = await build_export(
                client, bucket, target, urls, ffmpeg=self._ffmpeg, beat=activity.heartbeat
            )
        except ExportFailedError as failure:
            raise ApplicationError(str(failure), type="export_failed") from None
        return size, True
