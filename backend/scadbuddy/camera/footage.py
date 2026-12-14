"""The recorders' footage deletes and listings (#7333, spec §6.6, D10): `camera_delete` and
`camera_list` on the `camera` queue, beside `camera_presign` (`activities.py`).

Core's footage sweep (`tools/go/core/internal/camerafootage`) decides what goes: unused
segments past the footage retention, and objects with no index row (orphans). Only the recorder
pods hold the camera bucket's keys, so core asks them through these two Standalone Activities.
Any Temporal client of the namespace can start one, so each takes only a request sealed by core
and seals its answer (`footage_seal.py`). On top of the seal, a delete names only segment keys
under the recorder's prefix (`activities.SEGMENT_KEY`) whose start, as the key says it, is at
least `MIN_AGE_S` before the recorder's clock: no request deletes the last day's footage.

A key the bucket no longer holds is deleted all the same: S3's DeleteObject answers 204 for it,
so a pass that runs again after a crash between the bucket's delete and the index's ends the
same way. Each key is its own DeleteObject (`DELETE_AT_ONCE` at a time), as the blob store's
deletes are on the same provider (`store/s3.py`). No key, URL or client text reaches a log or
an answer: a failed key is named with its S3 code only (`uploads._why`)."""

from __future__ import annotations

import asyncio
import time
from collections.abc import Callable
from datetime import UTC, datetime
from typing import Any, Final

from botocore.exceptions import ClientError
from pydantic import BaseModel, ConfigDict, Field, ValidationError
from temporalio import activity
from temporalio.exceptions import ApplicationError

from scadbuddy.camera.activities import SEGMENT_KEY, SealedInput
from scadbuddy.camera.footage_seal import (
    Operation,
    footage_key,
    open_request,
    seal_response,
)
from scadbuddy.camera.presign_seal import MAX_SKEW_S, SealRefusedError
from scadbuddy.camera.settings import RecorderSettings
from scadbuddy.camera.uploads import Uploader, _why

#: The youngest segment a delete may name: a day before the recorder's clock. The footage
#: retention's least value (`core/settings.py` `camera_footage_retention_seconds`).
MIN_AGE_S: Final = 86400
#: The most keys one delete names and one listing answers: S3's DeleteObjects and
#: ListObjectsV2 limit.
BATCH: Final = 1000
#: How many DeleteObject calls run at once.
DELETE_AT_ONCE: Final = 16
#: The S3 codes that mean the key is gone already.
GONE: Final = frozenset({"NoSuchKey", "404"})


class DeleteAsk(BaseModel):
    model_config = ConfigDict(extra="forbid")

    keys: list[str] = Field(min_length=1, max_length=BATCH)
    issued_at: int


class ListAsk(BaseModel):
    model_config = ConfigDict(extra="forbid")

    #: The last key of the page before, else empty for the first page.
    after: str = Field(default="", max_length=1024)
    max_keys: int = Field(ge=1, le=BATCH)
    issued_at: int


def _invalid(message: str) -> ApplicationError:
    return ApplicationError(message, type="invalid_input", non_retryable=True)


def segment_start(relative: str) -> datetime | None:
    """A segment key's start (below the prefix), as `uploads.object_key` writes it, else None."""
    if not SEGMENT_KEY.fullmatch(relative):
        return None
    try:
        return datetime.strptime(relative[44:], "%Y/%m/%d/%H%M%S.%f.mp4").replace(tzinfo=UTC)
    except ValueError:
        return None


class FootageActivities:
    def __init__(
        self,
        settings: RecorderSettings,
        uploader: Uploader | None = None,
        clock: Callable[[], float] = time.time,
    ) -> None:
        self._settings = settings
        self._uploader = uploader
        self._clock = clock
        prefix = settings.camera_s3_prefix.strip("/")
        self._head = prefix + "/" if prefix else ""

    def _bucket(self) -> Uploader:
        if self._uploader is None:
            self._uploader = Uploader(self._settings)
        return self._uploader

    def _opened(self, op: Operation, raw: dict[str, Any]) -> tuple[bytes, bytes, dict[str, Any]]:
        """The footage key, the request's nonce and its plaintext, or `invalid_input`."""
        secret = self._settings.camera_presign_key
        if secret is None:
            raise _invalid("this recorder has no presign key")
        key = footage_key(secret.get_secret_value())
        try:
            envelope = SealedInput.model_validate(raw)
            nonce, plain = open_request(key, op, envelope.sealed)
        except (ValidationError, SealRefusedError):
            raise _invalid("not a request sealed by core") from None
        issued = plain.get("issued_at")
        if not isinstance(issued, int) or abs(self._clock() - issued) > MAX_SKEW_S:
            raise _invalid("the request is too old or from the future")
        return key, nonce, plain

    def _relative(self, key: str) -> str | None:
        return key[len(self._head) :] if key.startswith(self._head) else None

    @activity.defn(name="camera_delete")
    async def delete(self, raw: dict[str, Any]) -> dict[str, Any]:
        key, nonce, plain = self._opened("camera_delete", raw)
        try:
            ask = DeleteAsk.model_validate(plain)
        except ValidationError as error:
            raise _invalid(f"not a delete request: {error.error_count()} problem(s)") from None
        newest = self._clock() - MIN_AGE_S
        for name in ask.keys:
            relative = self._relative(name)
            start = None if relative is None else segment_start(relative)
            if start is None:
                raise _invalid("a key is not one of the recorder's segments")
            if start.timestamp() > newest:
                raise _invalid("a key is a segment younger than a day")
        client = await self._bucket().client()
        bucket = self._settings.camera_s3_bucket
        gate = asyncio.Semaphore(DELETE_AT_ONCE)

        async def one(name: str) -> str | None:
            async with gate:
                try:
                    await client.delete_object(Bucket=bucket, Key=name)
                except ClientError as error:
                    code = str(error.response.get("Error", {}).get("Code", ""))
                    return None if code in GONE else _why(error)
                except Exception as error:
                    return _why(error)
                return None

        names = list(dict.fromkeys(ask.keys))
        problems = await asyncio.gather(*(one(name) for name in names))
        done = list(zip(names, problems, strict=True))
        deleted = [name for name, problem in done if problem is None]
        errors = [{"key": name, "code": problem} for name, problem in done if problem is not None]
        answer = {"deleted": deleted, "errors": errors}
        return {"v": 1, "sealed": seal_response(key, "camera_delete", nonce, answer)}

    @activity.defn(name="camera_list")
    async def list(self, raw: dict[str, Any]) -> dict[str, Any]:
        key, nonce, plain = self._opened("camera_list", raw)
        try:
            ask = ListAsk.model_validate(plain)
        except ValidationError as error:
            raise _invalid(f"not a list request: {error.error_count()} problem(s)") from None
        folder = self._head + "camera/"
        if ask.after and not ask.after.startswith(folder):
            raise _invalid("the listing starts outside the camera folder")
        client = await self._bucket().client()
        params: dict[str, Any] = {
            "Bucket": self._settings.camera_s3_bucket,
            "Prefix": folder,
            "MaxKeys": ask.max_keys,
        }
        if ask.after:
            params["StartAfter"] = ask.after
        try:
            page = await client.list_objects_v2(**params)
        except Exception as error:
            # A retry may succeed (a timeout, a 503); the text names no key or URL.
            raise ApplicationError(f"the bucket did not list: {_why(error)}") from None
        contents = page.get("Contents", [])
        objects = []
        skipped = 0
        for item in contents:
            name = item["Key"]
            relative = self._relative(name)
            if relative is None or segment_start(relative) is None:
                skipped += 1
                continue
            objects.append(
                {
                    "key": name,
                    "bytes": item.get("Size", 0),
                    "modified": item["LastModified"].astimezone(UTC).isoformat(),
                }
            )
        more = bool(page.get("IsTruncated")) and bool(contents)
        answer = {
            "objects": objects,
            "next": contents[-1]["Key"] if more else None,
            "skipped": skipped,
        }
        return {"v": 1, "sealed": seal_response(key, "camera_list", nonce, answer)}
