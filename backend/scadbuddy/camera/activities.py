"""The recorders' `camera` queue (#7329, spec §6.1 "Camera worker", D10): the work that needs
the camera bucket's keys, which only the recorder pods hold. Go core runs each activity as a
run of its workflow `LibraryRun` on this queue (`tools/go/core/internal/printrecordings`).

- `camera_presign`: signs a GET of each segment a playlist names (`presign.py`).

Each activity takes one JSON object and checks it in its body, so a bad input is a
non-retryable `invalid_input`, never a decode failure Temporal retries. No key, URL or
signature reaches a log."""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Any

from pydantic import BaseModel, ConfigDict, Field, ValidationError
from temporalio import activity
from temporalio.exceptions import ApplicationError

from scadbuddy.camera.presign import MAX_EXPIRES_S, MAX_KEYS, PresignRefusedError, presign_gets
from scadbuddy.camera.settings import RecorderSettings

#: The task queue: `SCADBUDDY_TEMPORAL_TASK_QUEUE_CAMERA` on the recorders and in core.
DEFAULT_QUEUE = "camera"


class PresignInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    keys: list[str] = Field(max_length=MAX_KEYS)
    expires_s: int = Field(ge=1, le=MAX_EXPIRES_S)


def _invalid(message: str) -> ApplicationError:
    return ApplicationError(message, type="invalid_input", non_retryable=True)


class CameraActivities:
    def __init__(self, settings: RecorderSettings) -> None:
        self._settings = settings

    @activity.defn(name="camera_presign")
    async def presign(self, raw: dict[str, Any]) -> dict[str, Any]:
        try:
            ask = PresignInput.model_validate(raw)
        except ValidationError as error:
            raise _invalid(f"not a presign request: {error.error_count()} problem(s)") from None
        settings = self._settings
        prefix = settings.camera_s3_prefix.strip("/")
        if prefix and any(not key.startswith(prefix + "/") for key in ask.keys):
            raise _invalid("a key is outside the recorder's prefix")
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
        return {
            "base": signed.base,
            "query": signed.query,
            "signatures": signed.signatures,
            "expires_at": signed.expires_at.isoformat(),
        }
