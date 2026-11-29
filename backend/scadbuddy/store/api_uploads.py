"""The render worker's uploads through core's area ``blobs`` (#8584).

The render worker stores its pieces and outputs without the store's keys: it asks core for
an upload (``POST /api/v1/internal/crud/blobs/uploads``), PUTs the bytes to the presigned
URL it gets, with the headers it gets, then commits the upload (``…/uploads/{id}/commit``),
which checks the bytes, writes the content object ``<prefix>/<kind>/<sha256>`` and indexes
it as ``<kind>-<sha256>``, verified (`tools/go/core/internal/blobstore`, README area
``blobs``). The worker then writes its own key over the API's blob-index routes, as before;
the API reads no bytes for it, since the commit's row vouches for the object
(`api/crud_render.py` `_verified`).

This is a client, not a backend route, so it stays in Python with the activities that call
it (the owner's rules of 2026-11-25: new backend work in Go, Python only as Temporal
activities). It is the smallest client that does the job: the worker's own `CrudClient`
for the two calls to core (its credential, retries and stale-credential refresh) and one
`httpx` client for the PUT, which carries no credential and no trace header.

`ApiUploadS3Backend` is the S3 backend with this as its upload. A piece or output core does
not take (a size past `blobstore.UploadKinds`, an old core, a credential without
``crud.blobs`` past the client's budget, a store core calls not configured) goes up with the
store's keys, as before, logged and marked on its span; so the traces say when the new path
carries the load. A blob of another kind goes up with the keys, unmarked. Reads, HEADs and
deletes still use the keys: removing them from the render pod needs those moved too (#8584).
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import AsyncIterator, Awaitable, Callable
from typing import Any, BinaryIO, Final

import httpx
from opentelemetry.trace import SpanKind

from scadbuddy.core.tracing import span, traced_thread
from scadbuddy.crud.client import CrudClient, CrudRefusedError, CrudUnavailableError
from scadbuddy.crud.wire import PREFIX
from scadbuddy.library.settings_store import S3Settings
from scadbuddy.store.content_models import (
    BlobData,
    BlobKind,
    BlobScope,
    StoreFullError,
    blob_digest,
    content_index_key,
)
from scadbuddy.store.s3 import S3ContentBackend, object_key

logger = logging.getLogger(__name__)

BASE: Final = f"/api/v1{PREFIX}/blobs"
#: The kinds this client sends to core, with core's limit of each (`blobstore.UploadKinds`):
#: a render's piece and output. A larger blob, or another kind, goes up with the keys.
API_UPLOAD_KINDS: Final[dict[BlobKind, int]] = {"piece": 256 << 20, "output": 256 << 20}
MEDIA_TYPE: Final = "application/octet-stream"
#: How long a begin may try past a missing route, a 5xx or a stale credential before the
#: blob goes up with the keys: short, so a render does not wait out a rollout.
BEGIN_BUDGET: Final = 10.0
#: A commit may wait 10 s for a slot and 30 s for the object's lock, then 503 store_busy,
#: which the client retries: its budget leaves room for two such waits, on top of one whole
#: request (`_wait_s`), so a commit whose answer was lost after a long wait is sent again.
COMMIT_BUDGET: Final = 120.0
#: The waits between the PUT's tries after a transport failure, a 5xx or a 429.
PUT_BACKOFF: Final = (0.5, 1.0, 2.0, 4.0)
PUT_CHUNK: Final = 1 << 20
#: The refusals of a begin that send the blob up with the keys: core does not take it, and
#: no retry changes that (`blobstore` begin's reasons).
DECLINED: Final = frozenset({"kind_not_allowed", "upload_too_large", "not_configured"})
#: The refusals of a commit after which a new upload is asked for once: its URL expired, or
#: no PUT of it reached the store.
RESTART: Final = frozenset({"upload_expired", "upload_not_received"})


class ApiUploadDeclinedError(Exception):
    """Core does not take this blob: it goes up with the store's keys. ``reason`` says why."""

    def __init__(self, reason: str) -> None:
        super().__init__(reason)
        self.reason = reason


class ApiUploadError(Exception):
    """An upload through core failed. Its text never holds the upload's URL or headers,
    which carry a signature."""


def _wait_s(size: int) -> float:
    """A PUT's or a commit's bound in seconds: two minutes, plus a second per MiB."""
    return 120.0 + size / (1 << 20)


def _timeout(size: int) -> httpx.Timeout:
    return httpx.Timeout(_wait_s(size), connect=10.0)


class ApiUploads:
    """Stores bytes through core's area ``blobs`` with the render worker's credential."""

    def __init__(
        self,
        crud: CrudClient,
        *,
        store: httpx.AsyncClient | None = None,
        sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
    ) -> None:
        self._crud = crud
        self._store = store or httpx.AsyncClient()
        self._sleep = sleep

    async def aclose(self) -> None:
        await self._store.aclose()

    async def upload(self, kind: BlobKind, data: BlobData, *, sha256: str, size: int) -> None:
        """Store ``data``, of ``sha256`` and ``size``, as the content object of ``kind``.
        Raises `ApiUploadDeclinedError` when core does not take it (nothing was stored),
        `StoreFullError` on core's 507, `ApiUploadError` when a step failed after its
        retries. Sent again, it stores the same object: the object is named by its bytes,
        and a commit sent again answers the same."""
        limit = API_UPLOAD_KINDS.get(kind)
        if limit is None:
            raise ApiUploadDeclinedError("kind_not_allowed")
        if size > limit:
            raise ApiUploadDeclinedError("upload_too_large")
        # Where the bytes start, read once: each PUT, a new upload's among them, sends from
        # here, though the one before left the file at its end.
        start = 0 if isinstance(data, bytes) else data.tell()
        for attempt in range(2):
            upload = await self._begin(kind, sha256, size)
            await self._put(upload, data, size, start)
            try:
                committed = await self._commit(upload["upload_id"], size)
            except CrudRefusedError as error:
                if attempt == 0 and error.problem.get("reason") in RESTART:
                    logger.warning(
                        "core took no bytes for an upload; asking for another",
                        extra={"kind": kind, "reason": error.problem.get("reason")},
                    )
                    continue
                raise ApiUploadError(_refusal("commit", error)) from None
            if (
                committed.get("sha256") != sha256
                or committed.get("size") != size
                or committed.get("key") != content_index_key(kind, sha256)
            ):
                raise ApiUploadError("the commit named another blob")
            return
        raise AssertionError("unreachable")  # pragma: no cover

    async def _begin(self, kind: BlobKind, sha256: str, size: int) -> dict[str, Any]:
        body = {"kind": kind, "size": size, "sha256": sha256, "media_type": MEDIA_TYPE}
        try:
            response = await self._crud.request(
                "POST", f"{BASE}/uploads", json=body, budget=BEGIN_BUDGET
            )
        except CrudRefusedError as error:
            reason = error.problem.get("reason")
            if reason in DECLINED or error.status in (403, 404):
                # 403: a credential without crud.blobs; 404: a core that serves no area blobs.
                raise ApiUploadDeclinedError(str(reason or error.status)) from None
            raise ApiUploadError(_refusal("upload", error)) from None
        except CrudUnavailableError as error:
            if error.problem.get("reason") == "store_full":
                # A 507, which the client tries again as any 5xx within the begin's budget.
                detail = str(error.problem.get("detail", "the store is full"))
                raise StoreFullError(detail) from None
            if error.failure in ("route_missing", "reexchange"):
                raise ApiUploadDeclinedError(error.failure) from None
            raise
        upload = response.json()
        if not (
            isinstance(upload, dict)
            and isinstance(upload.get("upload_id"), str)
            and isinstance(upload.get("url"), str)
            and isinstance(upload.get("headers"), dict)
        ):
            raise ApiUploadError("an answer without an upload")
        return upload

    async def _put(self, upload: dict[str, Any], data: BlobData, size: int, start: int) -> None:
        """PUT the bytes from ``start`` to the upload's URL, tried again on a transport
        failure, a 5xx or a 429 (the same bytes to the same staging object, so a second PUT
        changes nothing)."""
        headers = {str(k): str(v) for k, v in upload["headers"].items()}
        headers["Content-Length"] = str(size)
        last = "no attempt"
        for wait in (*PUT_BACKOFF, None):
            with span("store.api_upload.put", kind=SpanKind.CLIENT) as current:
                current.set_attribute("http.request.method", "PUT")
                current.set_attribute("server.address", "s3")
                content: bytes | AsyncIterator[bytes] = (
                    data if isinstance(data, bytes) else _chunks(data, start)
                )
                try:
                    response = await self._store.put(
                        upload["url"], content=content, headers=headers, timeout=_timeout(size)
                    )
                except httpx.TransportError as error:
                    # Not the error's text: an httpx error can quote the URL.
                    last = type(error).__name__
                else:
                    current.set_attribute("http.response.status_code", response.status_code)
                    if response.status_code // 100 == 2:
                        return
                    last = f"HTTP {response.status_code}"
                    if response.status_code < 500 and response.status_code != 429:
                        raise ApiUploadError(f"blob put: {last}")
            if wait is None:
                break
            await self._sleep(wait)
        raise ApiUploadError(f"blob put: {last}")

    async def _commit(self, upload_id: str, size: int) -> dict[str, Any]:
        response = await self._crud.request(
            "POST",
            f"{BASE}/uploads/{upload_id}/commit",
            budget=COMMIT_BUDGET + _wait_s(size),
            timeout=_timeout(size),
        )
        committed = response.json()
        if not isinstance(committed, dict):
            raise ApiUploadError("a commit answer that is not an object")
        return committed


async def _chunks(data: BinaryIO, start: int) -> AsyncIterator[bytes]:
    """The file's bytes from ``start``, each chunk read in a thread."""
    await asyncio.to_thread(data.seek, start)
    while chunk := await asyncio.to_thread(data.read, PUT_CHUNK):
        yield chunk


def _refusal(step: str, error: CrudRefusedError) -> str:
    reason = error.problem.get("reason")
    return f"blob {step}: HTTP {error.status}" + (f" {reason}" if reason else "")


class ApiUploadS3Backend(S3ContentBackend):
    """The S3 backend whose uploads go through core (`ApiUploads`); a blob core does not take
    goes up with the store's keys, as `S3ContentBackend` sends it."""

    def __init__(self, settings: S3Settings, uploads: ApiUploads, **options: Any) -> None:
        super().__init__(settings, **options)
        self.uploads = uploads

    async def aclose(self) -> None:
        try:
            await self.uploads.aclose()
        finally:
            await super().aclose()

    async def upload(
        self,
        kind: BlobKind,
        data: BlobData,
        *,
        name: str,
        scope: BlobScope,
        digest: tuple[str, int] | None = None,
    ) -> str:
        if digest is None:
            digest = await traced_thread(
                "store.digest", blob_digest, data, attributes={"scadbuddy.blob_kind": kind}
            )
        if kind not in API_UPLOAD_KINDS:
            # A kind core never takes goes up with the keys, unmarked: the `store.upload`
            # spans' path then counts the render's pieces and outputs only.
            return await super().upload(kind, data, name=name, scope=scope, digest=digest)
        sha256, size = digest
        key = object_key(self.settings.prefix, kind, sha256)
        if await self.exists(key):
            # The store holds these bytes already: no PUT and no commit, as
            # `S3ContentBackend.upload` skips the object (a HEAD, with the keys, as every
            # HEAD of this worker still is).
            with span("store.upload", attributes={"scadbuddy.blob_kind": kind}) as current:
                current.set_attribute("scadbuddy.blob_upload.path", "held")
            return key
        # Where the bytes start: a PUT that failed half way left the file elsewhere, and a
        # caller that hands the same stream on sends the same bytes (`S3ContentBackend`).
        start = None if isinstance(data, bytes) else data.tell()
        attributes = {"scadbuddy.blob_kind": kind, "scadbuddy.bytes": size}
        with span("store.upload", attributes=attributes) as current:
            try:
                await self.uploads.upload(kind, data, sha256=sha256, size=size)
            except ApiUploadDeclinedError as declined:
                current.set_attribute("scadbuddy.blob_upload.path", "direct")
                current.set_attribute("scadbuddy.blob_upload.declined", declined.reason)
                logger.warning(
                    "core took no upload of this blob; storing it with the store's keys",
                    extra={"kind": kind, "size": size, "reason": declined.reason},
                )
            else:
                current.set_attribute("scadbuddy.blob_upload.path", "api")
                return key
            finally:
                if start is not None and not isinstance(data, bytes):
                    await asyncio.to_thread(data.seek, start)
            return await super().upload(kind, data, name=name, scope=scope, digest=digest)
