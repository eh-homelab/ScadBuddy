"""The recorders' `camera` queue (#7329, spec §6.1 "Camera worker", D10): the work that needs
the camera bucket's keys, which only the recorder pods hold. Go core runs each activity as a
Standalone Activity on this queue (`tools/go/core/internal/printrecordings`).

- `camera_presign`: signs a GET of each segment a playlist names (`presign.py`).

Any Temporal client of the namespace can start an activity here, so `camera_presign` takes only
a request sealed under the key core and the recorders share, and seals its answer
(`presign_seal.py`). It signs only segment keys under the recorder's prefix
(`uploads.object_key`'s shape), for at most `MAX_URL_LIFE_S`.

Each activity takes one JSON object and checks it in its body, so a bad input is a
non-retryable `invalid_input`, never a decode failure Temporal retries. No key, URL or
signature reaches a log."""

from __future__ import annotations

import re
import time
from datetime import UTC, datetime
from typing import Any, Final

from pydantic import BaseModel, ConfigDict, Field, ValidationError
from temporalio import activity
from temporalio.exceptions import ApplicationError

from scadbuddy.camera.presign import MAX_KEYS, PresignRefusedError, presign_gets
from scadbuddy.camera.presign_seal import (
    MAX_SKEW_S,
    SealRefusedError,
    open_request,
    seal_key,
    seal_response,
)
from scadbuddy.camera.settings import RecorderSettings

#: The task queue: `SCADBUDDY_TEMPORAL_TASK_QUEUE_CAMERA` on the recorders and in core.
DEFAULT_QUEUE = "camera"
#: The longest a signed URL holds: core asks for 6 h (`signer.go` `urlLife`, spec §6.4).
MAX_URL_LIFE_S: Final = 6 * 3600
#: A segment's object key below the prefix: `uploads.object_key`.
SEGMENT_KEY: Final = re.compile(
    r"camera/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
    r"/\d{4}/\d{2}/\d{2}/\d{6}\.\d{6}\.mp4"
)


class SealedInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    v: int = Field(ge=1, le=1)
    sealed: str = Field(max_length=4 * 1024 * 1024)


class PresignInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    keys: list[str] = Field(max_length=MAX_KEYS)
    expires_s: int = Field(ge=1, le=MAX_URL_LIFE_S)
    issued_at: int


def _invalid(message: str) -> ApplicationError:
    return ApplicationError(message, type="invalid_input", non_retryable=True)


class CameraActivities:
    def __init__(self, settings: RecorderSettings) -> None:
        self._settings = settings

    @activity.defn(name="camera_presign")
    async def presign(self, raw: dict[str, Any]) -> dict[str, Any]:
        settings = self._settings
        if settings.camera_presign_key is None:
            raise _invalid("this recorder has no presign key")
        key = seal_key(settings.camera_presign_key.get_secret_value())
        try:
            envelope = SealedInput.model_validate(raw)
            nonce, plain = open_request(key, envelope.sealed)
        except (ValidationError, SealRefusedError):
            raise _invalid("not a request sealed by core") from None
        try:
            ask = PresignInput.model_validate(plain)
        except ValidationError as error:
            raise _invalid(f"not a presign request: {error.error_count()} problem(s)") from None
        if abs(time.time() - ask.issued_at) > MAX_SKEW_S:
            raise _invalid("the request is too old or from the future")
        prefix = settings.camera_s3_prefix.strip("/")
        head = prefix + "/" if prefix else ""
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
