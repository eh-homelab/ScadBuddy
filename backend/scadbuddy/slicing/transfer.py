"""The `TransferUrl`s the slicer worker downloads its input and uploads its output by (plan
2026-10-16-native-slicer-rust-worker Task 10, Ruling C3). The worker holds no store
credentials: a GET is S3's presigned URL of the object on `store_backend` s3, and the
internal blob route (`api/internal_blobs.py`) on any other backend. The sliced 3MF's upload
is S3's presigned POST of a staging object on `store_backend` s3, its length bounded by the
POST's policy (`mint_output_put`, #4231, #10768), which the record step checks and stores
(`finish_put`), so its bytes never pass through the API; every other PUT is the internal
route's, to a pending key the API stores the body under. Both record what the key was
stored as in `transfer_puts`. A URL's header, query or form field carries a bearer
credential: never log one.

The print worker's LAN print reads a native slice's sliced 3MF by a GET URL the API mints
for it (`POST /api/v1/internal/crud/print/transfer-urls`, #5298 Task 32): always the
internal route's (`internal_get`, good for `READ_TTL`), never a presigned one, so the print
pod reaches the API only, and only for a key the content index holds live as a slicer's
output: a `SLICE_KIND` blob with `SLICED_OUTPUT_META`, that is a sliced file of a run in
use (#6122; the route's module docstring says why)."""

from __future__ import annotations

import asyncio
import base64
import binascii
import logging
import secrets
import uuid
from collections.abc import Callable
from datetime import UTC, datetime, timedelta

from psycopg import Connection
from psycopg.rows import DictRow
from psycopg_pool import ConnectionPool
from pydantic import BaseModel, ConfigDict

from scadbuddy.slicing.models import TransferUrl
from scadbuddy.slicing.transfer_token import Method, TransferToken, sign
from scadbuddy.store.content import ContentStore
from scadbuddy.store.content_models import (
    BlobKind,
    BlobMissingError,
    StoreFullError,
    content_index_key,
)
from scadbuddy.store.s3 import S3ContentBackend, staging_key

logger = logging.getLogger(__name__)

TRANSFER_TTL = timedelta(hours=2)
#: How long the print worker's read URL is good for: one read, started at once.
READ_TTL = timedelta(minutes=10)
#: The only blob kind the print worker may get a read URL for. Kind ``slice`` holds every
#: native slice's file, and also the slicer's inputs (the laid-out copy and the preset
#: files), so the kind alone does not admit a key: :data:`SLICED_OUTPUT_META` does.
SLICE_KIND: BlobKind = "slice"
#: The index ``meta`` :meth:`Transfers.finish_put` merges into a slicer's output, and the
#: mark the print worker's read URL needs. The slicer's inputs get no mark. A later put of
#: the same key keeps it (`store/index.py` `put_in`).
SLICED_OUTPUT_META: dict[str, str] = {"output": "sliced"}
#: A `BlobIndex.mark` cutoff that every row passes.
_EVER = datetime.max.replace(tzinfo=UTC)
#: The reason of the 403 for any other key: unknown, gone, of another kind, or a
#: slicer's input.
TRANSFER_REFUSED = "transfer-refused"
#: The reason of the 503 when the content store's backend does not answer the read of
#: the key: a passing failure, which the CRUD client retries as it does any 5xx but
#: ``not_configured``.
STORE_UNAVAILABLE = "store_unavailable"
TRANSFER_HEADER = "X-ScadBuddy-Transfer"
INTERNAL_BLOBS = "/api/v1/internal/blobs"
#: The internal PUT route takes only a key with this prefix: a token never writes a
#: stored key.
PENDING_PREFIX = "pending-"
#: A pending key the internal PUT route stores as a sealed workspace file of the agent's
#: (`workspace-<sha256>`, kind ``workspace``, #4789), not as a slice.
WORKSPACE_PENDING_PREFIX = f"{PENDING_PREFIX}workspace-"
#: The type the sliced 3MF's presigned POST's policy holds, which its form fields send.
SLICED_MEDIA_TYPE = "model/3mf"


class TransferUnavailableError(RuntimeError):
    """The API cannot mint an internal route's URL: no base URL, or no key to sign with."""


class TransferRecordError(RuntimeError):
    """`finish_put` of a pending key nothing was PUT to, or with a sha256 or size the
    PUT did not have."""


class PendingPut(BaseModel):
    #: Its URL's token stays out of a `ValidationError` (`TransferUrl` redacts its repr).
    model_config = ConfigDict(hide_input_in_errors=True)

    url: TransferUrl
    pending_key: str
    #: ``pending_key`` is an S3 staging object the URL POSTs to directly
    #: (`Transfers.mint_output_put`), not a key of the internal route.
    staged: bool = False


class TransferPut(BaseModel):
    pending_key: str
    key: str
    sha256: str
    size: int
    created_at: datetime


class TransferPuts:
    """The `transfer_puts` table: what each pending key's PUT was stored as."""

    def __init__(self, pool: ConnectionPool[Connection[DictRow]]) -> None:
        self._pool = pool

    def record(self, pending_key: str, *, key: str, sha256: str, size: int) -> None:
        """An upsert: a retried attempt PUTs to the same pending key again."""
        with self._pool.connection() as conn:
            conn.execute(
                "INSERT INTO transfer_puts (pending_key, key, sha256, size) VALUES (%s, %s, %s, %s)"
                " ON CONFLICT (pending_key) DO UPDATE SET key = EXCLUDED.key,"
                " sha256 = EXCLUDED.sha256, size = EXCLUDED.size, created_at = now()",
                (pending_key, key, sha256, size),
            )

    def get(self, pending_key: str) -> TransferPut | None:
        with self._pool.connection() as conn:
            row = conn.execute(
                "SELECT pending_key, key, sha256, size, created_at FROM transfer_puts"
                " WHERE pending_key = %s",
                (pending_key,),
            ).fetchone()
        return None if row is None else TransferPut.model_validate(row)

    def prune(self, older_than: timedelta) -> int:
        with self._pool.connection() as conn:
            cursor = conn.execute(
                "DELETE FROM transfer_puts WHERE created_at < now() - %s", (older_than,)
            )
            return cursor.rowcount


class Transfers:
    def __init__(
        self,
        content: ContentStore,
        puts: TransferPuts,
        *,
        internal_base_url: str | None,
        secret: bytes | None,
        now: Callable[[], datetime] = lambda: datetime.now(UTC),
    ) -> None:
        """``secret`` is `transfer_token.transfer_key` of the KEK, None without one."""
        self.content = content
        self.puts = puts
        self.internal_base_url = internal_base_url.rstrip("/") if internal_base_url else None
        self.secret = secret
        self.now = now

    def require_internal(self) -> tuple[str, bytes]:
        """The internal routes' base URL and signing key; `TransferUnavailableError`
        without either. Mints nothing."""
        return self._require_internal()

    def _require_internal(self) -> tuple[str, bytes]:
        if self.internal_base_url is None:
            raise TransferUnavailableError(
                "the native slicer needs SCADBUDDY_API_INTERNAL_URL: the worker reaches the"
                " API's internal blob routes there"
            )
        if self.secret is None:
            raise TransferUnavailableError(
                "the native slicer needs SCADBUDDY_SECRET_KEY_FILE: its transfer URLs are"
                " signed with a key derived from it"
            )
        return self.internal_base_url, self.secret

    def _internal(self, method: Method, key: str, ttl: timedelta = TRANSFER_TTL) -> TransferUrl:
        base, secret = self._require_internal()
        # Whole seconds, as the token carries: the URL then says the instant the route
        # stops taking it, not up to a second after.
        expires_at = (self.now() + ttl).replace(microsecond=0)
        token = TransferToken(method=method, blob_key=key, expires_at=expires_at)
        return TransferUrl(
            url=f"{base}{INTERNAL_BLOBS}/{key}",
            headers={TRANSFER_HEADER: sign(secret, token)},
            expires_at=expires_at,
        )

    def internal_get(self, key: str, ttl: timedelta = TRANSFER_TTL) -> TransferUrl:
        """The internal GET route's URL of ``key``, whether or not it is stored, on any
        backend, good for ``ttl``. The print worker's read URL (`READ_TTL`), and the
        route's tests', which run on moto's S3, where `mint_get` presigns instead. A
        caller that needs ``key`` stored (a `BlobMissingError` now, not a 404 from the
        worker later) uses `mint_get`."""
        return self._internal("GET", key, ttl)

    async def mint_get(self, key: str) -> TransferUrl:
        """A URL that reads the stored ``key``: `BlobMissingError` if it is not."""
        stat = await self.content.stat(key)
        if stat is None:
            raise BlobMissingError(key)
        backend = self.content.backend
        if isinstance(backend, S3ContentBackend):
            # botocore signs with its own clock (X-Amz-Date, whole seconds), which an
            # injected ``now`` cannot move; read before the presign and floored, this
            # ``expires_at`` is never later than the URL's real expiry on the real clock.
            expires_at = (self.now() + TRANSFER_TTL).replace(microsecond=0)
            url = await backend.presign_get(stat.ref.backend_id, TRANSFER_TTL)
            return TransferUrl(url=url, expires_at=expires_at)
        return self.internal_get(key)

    def mint_put(self, prefix: str = PENDING_PREFIX) -> PendingPut:
        """The internal PUT route of a new pending key, on every backend; with
        `WORKSPACE_PENDING_PREFIX` the body is stored as a workspace file."""
        pending_key = f"{prefix}{uuid.uuid4().hex}"
        return PendingPut(url=self._internal("PUT", pending_key), pending_key=pending_key)

    async def mint_output_put(self, max_size: int) -> PendingPut:
        """The upload of the slicer's output: on `store_backend` s3 a presigned POST of a
        new staging object (`S3ContentBackend.presign_post`), whose policy bounds the body
        at ``max_size`` (the worker knows its length only once it has sliced), good for
        `TRANSFER_TTL`; on any other backend `mint_put`'s."""
        backend = self.content.backend
        if not isinstance(backend, S3ContentBackend):
            return self.mint_put()
        key = staging_key(backend.settings.prefix, uuid.uuid4().hex)
        # As `mint_get`: read before the presign, floored, never later than the real expiry.
        expires_at = (self.now() + TRANSFER_TTL).replace(microsecond=0)
        url, fields = await backend.presign_post(
            key, max_size=max_size, media_type=SLICED_MEDIA_TYPE, expires=TRANSFER_TTL
        )
        return PendingPut(
            url=TransferUrl(url=url, form_fields=fields, expires_at=expires_at),
            pending_key=key,
            staged=True,
        )

    async def discard_put(self, put: PendingPut) -> None:
        """The staging object of a staged ``put`` deleted, for a slice that was cancelled
        or failed after its worker may have PUT to it, so it does not wait for
        `sweep_staged`. Best effort: a failure is logged, and the sweep still deletes the
        object. Nothing is done for an internal route's put."""
        backend = self.content.backend
        if not put.staged or not isinstance(backend, S3ContentBackend):
            return
        try:
            await backend.remove_staged(put.pending_key)
        except Exception:
            logger.warning("could not delete a sliced output's staging object", exc_info=True)

    async def finish_put(
        self, put: PendingPut, *, sha256: str, size: int, max_size: int | None = None
    ) -> str:
        """The key the PUT to ``put`` was stored under, once the worker's reported
        sha256 and size are the ones stored and the key is stored still (the
        `slice` kind is swept, and nothing holds it until the caller's `BlobRefs.add`).

        The key is marked a slicer's output (:data:`SLICED_OUTPUT_META`), the one mark
        the print worker's read URL needs. Only the slice record step calls this, for the
        ``sliced_3mf`` PUT: the worker's ``slicedata`` PUT is never finished, so never
        marked. Inputs and outputs of the same bytes share one key, so an output PUT of an
        input's bytes marks that input; only a compromised slicer worker could send one,
        and it already holds those bytes (accepted).

        A staged upload (`mint_output_put`) is stored first, unless `transfer_puts` records
        it already (a retried record): `_adopt_staged`, which refuses an object past
        ``max_size``."""
        if put.staged and await asyncio.to_thread(self.puts.get, put.pending_key) is None:
            await self._adopt_staged(put.pending_key, sha256=sha256, size=size, max_size=max_size)
        key = await self.finish_pending(put.pending_key, sha256=sha256, size=size)
        await asyncio.to_thread(
            self.content.index.mark,
            [key],
            backend=self.content.name,
            cutoff=_EVER,
            **SLICED_OUTPUT_META,
        )
        return key

    async def _adopt_staged(
        self, staged: str, *, sha256: str, size: int, max_size: int | None
    ) -> None:
        """The staging object ``staged`` stored as the ``slice`` blob of ``sha256`` and
        ``size`` and recorded in `transfer_puts`, or `TransferRecordError`. The worker's
        report is not trusted: the object is first copied, server side, to a frozen key
        no URL names (`freeze_staged`), so a PUT after the check cannot change what is
        stored; its size is the store's and its SHA-256 the copy's checksum, or, from a
        store that answers none, the frozen copy's bytes hashed as they stream in. Only
        then is it copied to its content key (`S3ContentBackend.copy_staged`) and
        indexed (`ContentStore.adopt`). The frozen copy is deleted after, whatever the
        outcome; ``staged`` only once it is recorded or refused (`TransferRecordError`),
        so a retry after any other failure still finds it (best effort: `sweep_staged`
        takes one left behind)."""
        backend = self.content.backend
        if not isinstance(backend, S3ContentBackend):
            raise TransferRecordError(f"{staged} is a staging object, and the store is not S3")
        frozen_key = f"{staged}.{secrets.token_hex(8)}.frozen"
        removed = [frozen_key]
        try:
            held = await backend.staged_size(staged)
            if held is None:
                raise TransferRecordError(f"nothing was PUT to {staged}")
            if max_size is not None and held > max_size:
                raise TransferRecordError(f"{staged} holds {held} bytes, past {max_size}")
            frozen = await backend.freeze_staged(staged, frozen_key)
            if frozen is None:
                raise TransferRecordError(f"nothing was PUT to {staged}")
            # The frozen copy is what is stored: a PUT after the HEAD above may have grown it.
            if max_size is not None and frozen.size > max_size:
                raise TransferRecordError(f"{staged} holds {frozen.size} bytes, past {max_size}")
            found = _hex(frozen.sha256) or await backend.staged_sha256(frozen_key)
            if frozen.size != size or found != sha256:
                raise TransferRecordError(
                    f"{staged} was PUT as {frozen.size} bytes of sha256 {found},"
                    f" not {size} bytes of {sha256}"
                )
            try:
                await self.content.adopt(
                    SLICE_KIND,
                    sha256=sha256,
                    size=size,
                    slug=None,
                    place=lambda: backend.copy_staged(frozen_key, SLICE_KIND, sha256),
                )
            except StoreFullError as full:
                raise TransferRecordError(f"the store has no room for {staged}: {full}") from full
            await asyncio.to_thread(
                self.puts.record,
                staged,
                key=content_index_key(SLICE_KIND, sha256),
                sha256=sha256,
                size=size,
            )
            removed.append(staged)
        except TransferRecordError:
            removed.append(staged)
            raise
        finally:
            for key in removed:
                try:
                    await backend.remove_staged(key)
                except Exception:
                    logger.warning(
                        "could not delete a sliced output's staging object", exc_info=True
                    )

    async def finish_pending(self, pending_key: str, *, sha256: str, size: int) -> str:
        """`finish_put` by the pending key alone (the agent's workspace files, #4789)."""
        row = await asyncio.to_thread(self.puts.get, pending_key)
        if row is None:
            raise TransferRecordError(f"nothing was PUT to {pending_key}")
        if row.sha256 != sha256 or row.size != size:
            raise TransferRecordError(
                f"{pending_key} was PUT as {row.size} bytes of sha256 {row.sha256},"
                f" not {size} bytes of {sha256}"
            )
        if await self.content.stat(row.key) is None:
            raise TransferRecordError(f"{pending_key}'s {row.key} is no longer stored")
        return row.key


def _hex(checksum: str | None) -> str | None:
    """S3's base64 ``ChecksumSHA256`` as hex; None for none, or for one that is not a
    SHA-256 (its bytes then decide)."""
    if checksum is None:
        return None
    try:
        raw = base64.b64decode(checksum, validate=True)
    except binascii.Error:
        return None
    return raw.hex() if len(raw) == 32 else None
