"""The byte store under the blob store (spec 2026-09-27 §6.2).

Phase 1's `BlobStore` is directory-shaped: a piece renders into `dir_for(key)`. This is
§6.2's byte-stream interface, named `ContentStore` because `BlobStore` is taken:
`put/get/stat/delete/list` over a backend, plus the Postgres index that makes a fetch
by id, the caps and the usage one query each. `store/cache.py` puts the directory shape back on
top for processes that share no volume. `put` takes bytes or a seekable file: a packed
directory is staged in a file and travels a chunk at a time, never whole (#503).
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import tempfile
import threading
import time
from collections.abc import AsyncGenerator, AsyncIterator, Awaitable, Callable
from contextlib import AbstractAsyncContextManager, aclosing, asynccontextmanager, nullcontext
from datetime import UTC, datetime
from pathlib import Path
from typing import TYPE_CHECKING, Any, BinaryIO, Protocol, runtime_checkable

from psycopg.errors import DeadlockDetected

from scadbuddy.core.tracing import traced_thread
from scadbuddy.store.content_models import (
    SWEPT_KINDS,
    BlobCorruptError,
    BlobData,
    BlobKind,
    BlobMissingError,
    BlobRef,
    BlobScope,
    BlobStat,
    RefusedDeleteError,
    ReuseLostError,
    StoreFullError,
    StoreUsage,
    blob_digest,
    content_index_key,
)
from scadbuddy.store.download_cache import DownloadCache, TooLargeError, reader_beside
from scadbuddy.store.index import NEVER_MEASURED, BlobIndex, IndexesBlobs, StageHold
from scadbuddy.store.refs import BlobRefs

if TYPE_CHECKING:
    from scadbuddy.core.metrics import Metrics

logger = logging.getLogger(__name__)


class ContentBackend(Protocol):
    backend: str

    async def upload(
        self,
        kind: BlobKind,
        data: BlobData,
        *,
        name: str,
        scope: BlobScope,
        digest: tuple[str, int] | None = None,
    ) -> str:
        """``digest`` is ``data``'s sha256 and size when the caller has hashed it
        already, so the backend need not read the whole file again (#7287)."""
        ...

    def download(self, backend_id: str) -> AsyncGenerator[bytes]: ...
    async def exists(self, backend_id: str) -> bool: ...
    async def remove(self, backend_id: str) -> None: ...


@runtime_checkable
class RangedBackend(Protocol):
    """A backend that reads a part of an object without the rest (`ContentStore.read_range`)."""

    async def download_range(self, backend_id: str, start: int, length: int) -> bytes: ...


def template_title(model_dir: Path, fallback: str) -> str:
    """A template's display name from its `model.json`, for its Bambuddy folder."""
    try:
        name = json.loads((model_dir / "model.json").read_text(encoding="utf-8")).get("name")
    except (OSError, ValueError, AttributeError):
        return fallback
    return name.strip() if isinstance(name, str) and name.strip() else fallback


#: Seconds a reader of the store's usage (the usage route, the metrics push) takes a snapshot
#: for (#11193).
USAGE_MAX_AGE = 60.0
#: Seconds a put's cap check takes a snapshot for, far from both caps (#11193).
ROOM_MAX_AGE = 60.0
#: The share of a cap past which a put's check measures the backend now (#11193). The caps
#: are checked, not reserved: each writing process counts its own puts since the newest
#: snapshot it read, so within one `ROOM_MAX_AGE` each other writing process can add up to the gap
#: between the snapshot and this share of a cap, and together they can take the store past
#: a cap.
NEAR_CAP = 0.95
#: The copies into the download cache one store runs beside its puts (`_keep_beside`).
MAX_FILLING = 4


class ContentStore:
    def __init__(
        self,
        backend: ContentBackend,
        index: IndexesBlobs,
        *,
        max_total_bytes: int = 0,
        max_count: int = 0,
        metrics: Metrics | None = None,
        downloads: DownloadCache | None = None,
        spool: Path | None = None,
    ) -> None:
        self.backend = backend
        self.index = index
        #: `_keep` tasks still running after the call that started them was cancelled.
        self._keeping: set[asyncio.Task[None]] = set()
        #: #2788: whole blobs by sha256, shared by the API's replicas unless it is a
        #: node-local one (#7316). What one process put or got is read back from it,
        #: not downloaded again.
        self.downloads = downloads
        #: Where a read's private copy of a cached blob is made, never the shared
        #: directory, which holds only entries and fills; callers spool their request
        #: bodies here too (internal PUTs, slice bodies, archive copies, a
        #: library upload's body, #7373).
        #: The data volume's ``cache/blob-spool`` unless ``SCADBUDDY_SPOOL_DIR`` names
        #: another (#7316).
        self.spool = spool if spool is not None else Path(tempfile.gettempdir())
        #: Copies into `downloads` still being written after the put that made them.
        self._filling: set[asyncio.Task[None]] = set()
        self.max_total_bytes = max_total_bytes
        self.max_count = max_count
        self.metrics = metrics
        #: The puts this process let through since the newest snapshot it read: when that
        #: snapshot was measured and its count and bytes, then the puts' count and bytes
        #: (#11193). A snapshot measured later holds the puts committed before it was
        #: measured, so it takes over the count; one measured at that time or before
        #: leaves the snapshot and the count as they are. Other processes' puts, and this
        #: one's still in flight while another measures, are left to `NEAR_CAP`'s margin.
        self._unmeasured = (NEVER_MEASURED, 0, 0, 0, 0)
        self._unmeasured_lock = threading.Lock()

    @property
    def name(self) -> str:
        return self.backend.backend

    def _count(self, op: str, outcome: str) -> None:
        if self.metrics is not None:
            self.metrics.store_ops.labels(op, outcome).inc()

    def usage(self, *, max_age: float = USAGE_MAX_AGE) -> StoreUsage:
        """Synchronous, unlike the rest of the class: it may measure the backend in
        Postgres. Call it from a thread (`_require_room` runs in one; the usage route and
        the metrics refresh call `store_usage` in one). ``max_age`` is as
        `BlobIndex.usage` takes it."""
        return self._measured_usage(max_age)[0]

    def _measured_usage(self, max_age: float) -> tuple[StoreUsage, datetime]:
        """`usage`, and when the backend was measured."""
        count, total, by_kind, measured_at = self.index.usage(self.name, max_age=max_age)
        usage = StoreUsage(
            backend=self.name,
            count=count,
            bytes=total,
            max_count=self.max_count,
            max_total_bytes=self.max_total_bytes,
            by_kind=by_kind,
        )
        return usage, measured_at

    def _near_cap(self, count: int, total: int, size: int) -> bool:
        return bool(
            (self.max_count and count + 1 > self.max_count * NEAR_CAP)
            or (self.max_total_bytes and total + size > self.max_total_bytes * NEAR_CAP)
        )

    def _require_room(self, size: int) -> None:
        if not (self.max_count or self.max_total_bytes):
            # No cap to check, so no aggregate over every row of the backend (#8110).
            return
        # A snapshot up to ROOM_MAX_AGE old, with the puts of this process that
        # it does not hold, decides a put far from both caps; near one, the backend is
        # measured now (#11193). The snapshot is read before the lock, so a put that read
        # an older one can take the lock after a put that read a newer one: the newer
        # snapshot decides then, with the count kept against it.
        usage, measured_at = self._measured_usage(ROOM_MAX_AGE)
        with self._unmeasured_lock:
            seen_at, seen_count, seen_bytes, count, total = self._unmeasured
            if measured_at > seen_at:
                seen_at, seen_count, seen_bytes = measured_at, usage.count, usage.bytes
                count, total = 0, 0
            elif measured_at == NEVER_MEASURED:
                # An untimed snapshot (an API of an older build) cannot be ordered against
                # the one held: the larger figures stand, so it never hides a fuller store.
                seen_count, seen_bytes = max(seen_count, usage.count), max(seen_bytes, usage.bytes)
            if not self._near_cap(seen_count + count, seen_bytes + total, size):
                self._unmeasured = (seen_at, seen_count, seen_bytes, count + 1, total + size)
                return
        with self._unmeasured_lock:
            usage, measured_at = self._measured_usage(0)
            self._unmeasured = (measured_at, usage.count, usage.bytes, 0, 0)
            self._check_room(usage, size)
            self._unmeasured = (measured_at, usage.count, usage.bytes, 1, size)

    def _check_room(self, usage: StoreUsage, size: int) -> None:
        if self.max_count and usage.count + 1 > self.max_count:
            raise StoreFullError(
                f"the store holds {usage.count} blobs, the most SCADBUDDY_STORE_MAX_COUNT"
                f" ({self.max_count}) allows; unreferenced blobs go after the sweep's grace"
            )
        if self.max_total_bytes and usage.bytes + size > self.max_total_bytes:
            raise StoreFullError(
                f"storing {size} bytes would take the store to {usage.bytes + size} bytes,"
                f" past SCADBUDDY_STORE_MAX_TOTAL_BYTES ({self.max_total_bytes})"
            )

    async def _store(
        self,
        kind: BlobKind,
        data: BlobData,
        *,
        name: str,
        scope: BlobScope,
        lost_reuse: bool = False,
        digest: tuple[str, int] | None = None,
        hold: StageHold | None = None,
    ) -> tuple[BlobRef, bool]:
        """The stored object, and whether it is an existing one reused. Its row must then
        be written with ``reuse=True``, which fails if a release freed it meanwhile.
        ``lost_reuse`` stores the copy that stands in for such a reuse: no lookup, and,
        like the re-put it replaces, no room check. ``digest`` is ``data``'s sha256 and
        size when the caller hashed it already (a library upload, hashed while it
        streamed in, #7373): the file is then not read to hash it. ``hold`` takes the
        object's stage lock before the lookup and the upload (`StageHold`, #7477)."""
        if digest is None:
            # Hashes the whole file: a span of its own (#7245), with the thread wait.
            digest = await traced_thread(
                "store.digest", blob_digest, data, attributes={"scadbuddy.blob_kind": kind}
            )
        sha, size = digest
        if hold is not None:
            await asyncio.to_thread(hold.take, self.name, sha)
        existing = (
            None if lost_reuse else await asyncio.to_thread(self.index.by_sha, sha, kind, self.name)
        )
        if existing is not None and await self.backend.exists(existing.backend_id):
            return existing, True  # a re-put: never refused, never uploaded twice
        if not lost_reuse:
            try:
                await asyncio.to_thread(self._require_room, size)
            except StoreFullError:
                self._count("put", "full")
                raise
        # Before the upload, so the copy runs beside it and the put does not wait (#11639).
        keeping = await self._keep_beside(sha, data)
        backend_id = await self.backend.upload(
            kind, data, name=name, scope=scope, digest=(sha, size)
        )
        self._count("put", "ok")
        if not keeping:
            await self._keep_download(sha, data)
        ref = BlobRef(sha256=sha, kind=kind, backend=self.name, backend_id=backend_id, size=size)
        return ref, False

    async def _release(self, ref: BlobRef) -> None:
        """Remove the object unless an index row still names it. Refuses a ref on another
        backend (a row left by a `store_backend` switch): its id means nothing here."""
        if ref.backend != self.name:
            raise ValueError(f"a {ref.backend} object is not this {self.name} store's to remove")
        async with self.claim_object(ref.backend_id, ref.sha256) as free:
            if free:
                await self.backend.remove(ref.backend_id)
                self._count("delete", "ok")

    def claim_object(
        self, backend_id: str, sha256: str | None = None
    ) -> AbstractAsyncContextManager[bool]:
        """Whether this store's object ``backend_id`` may be removed inside the block: no
        row names it, and, over a `BlobIndex`, no stager holds it (`StageHold`): its
        lock is held exclusively for the block (`BlobIndex.claim_unnamed`, #7477). So a
        failed save, a release and the unrecorded sweep never remove an object that
        another save uploaded and has not indexed yet. ``sha256`` defaults to the id's last
        path part, which is the object's sha256 on the content-addressed backends (S3,
        local)."""
        return self._claim_object(backend_id, sha256 or backend_id.rsplit("/", 1)[-1])

    @asynccontextmanager
    async def _claim_object(self, backend_id: str, sha256: str) -> AsyncIterator[bool]:
        index = self.index
        if not isinstance(index, BlobIndex):
            # The render worker's index over CRUD routes: no lock to take.
            yield not await asyncio.to_thread(index.shares_backend_id, self.name, backend_id)
            return
        claim = index.claim_unnamed(self.name, backend_id, sha256)
        free = await asyncio.to_thread(claim.__enter__)
        try:
            yield free
        finally:
            # Shielded: a cancel must not leave the lock held on a pooled connection.
            await asyncio.shield(asyncio.to_thread(claim.__exit__, None, None, None))

    def stage_hold(self) -> AbstractAsyncContextManager[StageHold | None]:
        """A `StageHold` for a caller that stages objects (`stage`) and indexes them later,
        for the block, which waits first for a free slot of the stage-lock pool
        (`StageLocks`); None when the index takes no locks (the render worker's)."""
        if isinstance(self.index, BlobIndex):
            return self.index.stage_hold()
        return nullcontext(None)

    async def put(
        self,
        kind: BlobKind,
        data: BlobData,
        *,
        name: str,
        scope: BlobScope,
        key: str | None = None,
        meta: dict[str, Any] | None = None,
        digest: tuple[str, int] | None = None,
    ) -> BlobRef:
        """``digest``: see `_store`."""
        ref, reused = await self._store(kind, data, name=name, scope=scope, digest=digest)
        key = key or content_index_key(kind, ref.sha256)
        try:
            try:
                previous = await asyncio.to_thread(
                    self.index.put, key, ref, slug=scope.slug, meta=meta or {}, reuse=reused
                )
            except ReuseLostError:
                # Freed between the lookup and this row: store this put's own copy.
                ref, reused = await self._store(
                    kind,
                    data,
                    name=name,
                    scope=scope,
                    lost_reuse=True,
                    digest=(ref.sha256, ref.size),
                )
                previous = await asyncio.to_thread(
                    self.index.put, key, ref, slug=scope.slug, meta=meta or {}
                )
        except DeadlockDetected:
            await self._release_unindexed(ref, reused)
            raise
        if previous is not None and previous.backend_id != ref.backend_id:
            await self.release_replaced(key, previous)
        return ref

    async def adopt(
        self,
        kind: BlobKind,
        *,
        sha256: str,
        size: int,
        slug: str | None,
        place: Callable[[], Awaitable[str]],
    ) -> BlobRef:
        """Index the bytes of ``sha256`` and ``size`` that ``place`` writes to the backend
        and names by backend id: a server-side copy of an object the caller has checked
        holds them (`slicing/transfer.py`, #4231). As `put` stores an upload: an object of
        those bytes that a row names already is reused and ``place`` is not called, the
        room is checked before ``place``, and the row is ``kind``'s content key."""

        async def stored(*, lost_reuse: bool) -> tuple[BlobRef, bool]:
            existing = (
                None
                if lost_reuse
                else await asyncio.to_thread(self.index.by_sha, sha256, kind, self.name)
            )
            if existing is not None and await self.backend.exists(existing.backend_id):
                return existing, True
            if not lost_reuse:
                try:
                    await asyncio.to_thread(self._require_room, size)
                except StoreFullError:
                    self._count("put", "full")
                    raise
            backend_id = await place()
            self._count("put", "ok")
            ref = BlobRef(
                sha256=sha256, kind=kind, backend=self.name, backend_id=backend_id, size=size
            )
            return ref, False

        ref, reused = await stored(lost_reuse=False)
        key = content_index_key(kind, sha256)
        try:
            try:
                previous = await asyncio.to_thread(
                    self.index.put, key, ref, slug=slug, meta={}, reuse=reused
                )
            except ReuseLostError:
                ref, reused = await stored(lost_reuse=True)
                previous = await asyncio.to_thread(self.index.put, key, ref, slug=slug, meta={})
        except DeadlockDetected:
            await self._release_unindexed(ref, reused)
            raise
        if previous is not None and previous.backend_id != ref.backend_id:
            await self.release_replaced(key, previous)
        return ref

    async def stage(
        self,
        kind: BlobKind,
        data: BlobData,
        *,
        name: str,
        scope: BlobScope,
        own: bool = False,
        hold: StageHold | None = None,
    ) -> tuple[BlobRef, bool]:
        """Upload ``data`` and write no index row: the object, and whether it is an
        existing one reused. The caller writes its rows in a transaction of its own
        (`BlobIndex.put_in` with ``reuse`` as answered), so a batch of puts commits once
        (#7477). Until then no row names an uploaded object: ``hold`` (`stage_hold`) keeps
        every release from removing it until the caller closes the hold, after its commit
        or its failure. A caller that writes no row closes the hold, then calls
        `release_unindexed`. ``own`` uploads the caller's own copy with no lookup, for a
        reuse lost to the sweep (`ReuseLostError`)."""
        return await self._store(kind, data, name=name, scope=scope, lost_reuse=own, hold=hold)

    async def release_unindexed(self, ref: BlobRef, reused: bool) -> None:
        """Remove what `stage` uploaded when no row came to name it, unless another stager
        holds it (`claim_object`). A reused object is another row's, and stays. Call it
        after closing this caller's own hold, whose lock would keep the object."""
        await self._release_unindexed(ref, reused)

    async def link(
        self,
        key: str,
        ref: BlobRef,
        *,
        scope: BlobScope,
        meta: dict[str, Any] | None = None,
    ) -> BlobRef:
        """Index ``ref``, an object another key names, under ``key`` too, moving no
        bytes (a native library copy, plan 2026-10-17 Ruling 4). `ReuseLostError` means
        the object was freed first (`BlobIndex._locked`), so no `get` of it could succeed
        either: it propagates."""
        previous = await asyncio.to_thread(
            self.index.put, key, ref, slug=scope.slug, meta=meta or {}, reuse=True
        )
        if previous is not None and previous.backend_id != ref.backend_id:
            await self.release_replaced(key, previous)
        return ref

    async def _release_unindexed(self, ref: BlobRef, reused: bool) -> None:
        """After the index gave up on a deadlock: remove what this call uploaded, which
        no row will name. A reused object is another row's, and stays."""
        if not reused:
            await self._release(ref)

    async def release_replaced(self, key: str, previous: BlobRef) -> None:
        """Release ``previous``, the object ``key`` named before a write moved it on,
        unless another row still names it."""
        if previous.backend != self.name:
            # The key now names this backend's object, so no row names the old one: it
            # is left untracked on the other backend rather than deleted from here.
            # Nothing reclaims it later; that is a known gap, deferred (#811; the
            # crash-window orphan beside it is #701).
            logger.warning(
                "left a replaced blob on another backend",
                extra={"key": key, "backend": previous.backend},
            )
            return
        try:
            await self._release(previous)
        except RefusedDeleteError:
            # The new object is stored and indexed; the old one was moved out of a Work/
            # folder, so it stays, untracked, as the sweep leaves a refused one.
            logger.exception("the backend refused to delete a replaced blob", extra={"key": key})

    async def replace(
        self,
        key: str,
        kind: BlobKind,
        data: BlobData,
        *,
        name: str,
        scope: BlobScope,
        expected: str | None,
        meta: dict[str, Any] | None = None,
    ) -> BlobRef | None:
        """`put` under ``key`` only if the key still names ``expected``; None if it
        moved on, and this call's own upload is removed again."""
        ref, reused = await self._store(kind, data, name=name, scope=scope)
        previous = await asyncio.to_thread(self.index.get, key)
        try:
            try:
                landed = await asyncio.to_thread(
                    self.index.swap,
                    key,
                    ref,
                    expected=expected,
                    slug=scope.slug,
                    meta=meta or {},
                    reuse=reused,
                )
            except ReuseLostError:
                ref, reused = await self._store(kind, data, name=name, scope=scope, lost_reuse=True)
                landed = await asyncio.to_thread(
                    self.index.swap, key, ref, expected=expected, slug=scope.slug, meta=meta or {}
                )
        except DeadlockDetected:
            await self._release_unindexed(ref, reused)
            raise
        if not landed:
            await self._release(ref)
            return None
        if previous is not None and previous.ref.backend_id != ref.backend_id:
            await self.release_replaced(key, previous.ref)
        return ref

    async def _keep_beside(self, sha: str, data: BlobData) -> bool:
        """Start copying the file ``data`` into `downloads` while it is uploaded, and say
        whether that began. The copy reads through its own descriptor (`reader_beside`), so
        neither the upload's reads nor the caller's close touch it, and it may end after the
        put has answered: on prod one save waited 119.9 s for it (trace of 2026-12-21, #11639).
        False for bytes and for a stream with no file under it, which `_keep_download` copies
        after the upload; and while `MAX_FILLING` copies already run, so a caller that puts
        file after file waits for its copies rather than pile them up."""
        downloads = self.downloads
        if downloads is None or isinstance(data, bytes) or len(self._filling) >= MAX_FILLING:
            return False
        source = await asyncio.to_thread(reader_beside, data)
        if source is None:
            return False

        def copy() -> None:
            with source:
                downloads.keep_file(sha, source)

        async def keep() -> None:
            try:
                await traced_thread("store.keep_download", copy)
            except Exception:
                # No caller reads this task's exception (`aclose` gathers it with
                # ``return_exceptions``), so any failure is logged here.
                logger.warning(
                    "could not keep an uploaded blob", extra={"sha256": sha}, exc_info=True
                )

        task = asyncio.create_task(keep())
        self._filling.add(task)
        task.add_done_callback(self._filling.discard)
        return True

    async def _keep_download(self, sha: str, data: BlobData) -> None:
        """Copy what was just uploaded into `downloads`: the next process to want it
        reads it there. Bytes are copied after the put has answered. A stream reaches here
        only when `_keep_beside` did not take it: it is the caller's, closed once the put
        returns, so it is copied before. Best effort: a failed copy is a later miss, never
        a failed put."""
        downloads = self.downloads
        if downloads is None:
            return
        if not isinstance(data, bytes):
            try:
                await traced_thread("store.keep_download", downloads.keep_file, sha, data)
            except Exception:
                logger.warning(
                    "could not keep an uploaded blob", extra={"sha256": sha}, exc_info=True
                )
            return

        async def copy() -> None:
            try:
                await asyncio.to_thread(downloads.put, sha, data)
            except Exception:  # as `_keep_beside`'s: no caller reads this task's exception
                logger.warning(
                    "could not keep an uploaded blob", extra={"sha256": sha}, exc_info=True
                )

        task = asyncio.create_task(copy())
        self._filling.add(task)
        task.add_done_callback(self._filling.discard)

    async def get(self, ref: BlobRef) -> AsyncGenerator[bytes]:
        """The object's bytes, sha-checked at the end. On `BlobMissingError` the index
        row is kept; a caller that gets it should `forget` the key. With `downloads`
        (#2788) a blob another process put or got is read from there, and one downloaded
        here is kept there. Only a bad download is `BlobCorruptError`: a cached copy
        that is not its sha is dropped and the blob downloaded, in this same call, so
        a fault in the cache never makes a caller forget or delete good content."""
        downloads = self.downloads
        if downloads is not None:
            # A private directory's hit is read in place: no copy under the spool (#7316).
            copy = await asyncio.to_thread(
                downloads.read_checked, ref.sha256, self.spool, what="blob"
            )
            if copy is not None:
                async with aclosing(self._read_copy(copy)) as chunks:
                    async for chunk in chunks:
                        yield chunk
                self._count("get", "ok")
                return
            async with aclosing(self._download_keeping(downloads, ref)) as chunks:
                async for chunk in chunks:
                    yield chunk
            return
        async with aclosing(self._download(ref)) as chunks:
            async for chunk in chunks:
                yield chunk

    @staticmethod
    async def _read_copy(copy: BinaryIO) -> AsyncGenerator[bytes]:
        """A private, already-checked copy's bytes, closing it however the read ends."""
        try:
            while chunk := await asyncio.to_thread(copy.read, 1024 * 1024):
                yield chunk
        finally:
            await asyncio.to_thread(copy.close)

    async def _download_keeping(
        self, downloads: DownloadCache, ref: BlobRef
    ) -> AsyncGenerator[bytes]:
        """`_download`, its bytes also written into `downloads`. Keeping them is best
        effort: a volume that fails or fills stops the copy, never the read."""
        try:
            fill_cm = downloads.fill(ref.sha256)
            fill = await asyncio.to_thread(fill_cm.__enter__)
        except OSError:
            logger.warning(
                "could not start keeping a blob", extra={"sha256": ref.sha256}, exc_info=True
            )
            async with aclosing(self._download(ref)) as chunks:
                async for chunk in chunks:
                    yield chunk
            return
        keeping = True
        try:
            async with aclosing(self._download(ref)) as chunks:
                async for chunk in chunks:
                    if keeping:
                        try:
                            await asyncio.to_thread(fill.write, chunk)
                        except TooLargeError:
                            keeping = False  # read on, keep nothing
                        except OSError:
                            keeping = False
                            logger.warning(
                                "could not keep a blob",
                                extra={"sha256": ref.sha256},
                                exc_info=True,
                            )
                    yield chunk
            if keeping:
                try:
                    await asyncio.to_thread(fill.commit)
                except OSError:
                    logger.warning(
                        "could not keep a blob", extra={"sha256": ref.sha256}, exc_info=True
                    )
        finally:
            # Not awaited: a consumer gone is a cancelled scope, where an await raises
            # again before the partial is removed (as in `_kept_as_sent`). A cancel
            # during a `to_thread` write or commit leaves that thread running while this
            # closes and removes the partial under it: its I/O error is discarded with
            # the thread and nothing is kept, which is the outcome wanted.
            try:
                fill_cm.__exit__(None, None, None)
            except OSError:
                logger.warning(
                    "could not close a blob's fill", extra={"sha256": ref.sha256}, exc_info=True
                )

    async def _download(self, ref: BlobRef) -> AsyncGenerator[bytes]:
        # Spec 2026-10-16 §4.3: a row the migration has not moved yet is a miss here.
        if ref.backend != self.name:
            self._count("get", "missing")
            raise BlobMissingError(f"{ref.backend}:{ref.backend_id} is not on {self.name}")
        digest = hashlib.sha256()
        try:
            # Closed with this generator: a consumer that stops early (and closes it)
            # closes the backend's download, and its HTTP stream, with it.
            async with aclosing(self.backend.download(ref.backend_id)) as chunks:
                async for chunk in chunks:
                    digest.update(chunk)
                    yield chunk
        except BlobMissingError:
            self._count("get", "missing")
            raise
        if digest.hexdigest() != ref.sha256:
            self._count("get", "corrupt")
            raise BlobCorruptError(f"{ref.backend}:{ref.backend_id} is not sha256 {ref.sha256}")
        self._count("get", "ok")

    async def read(self, ref: BlobRef) -> bytes:
        async with aclosing(self.get(ref)) as chunks:
            return b"".join([chunk async for chunk in chunks])

    async def read_range(self, ref: BlobRef, start: int, length: int) -> bytes:
        """``length`` bytes of the object from ``start``, both within its size. A part
        cannot be checked against the object's sha256, so the caller checks what it reads
        (a zip entry has its CRC). `BlobCorruptError` when the backend answers another
        length. `downloads` is neither read nor filled. A backend that is no
        `RangedBackend` reads the whole object."""
        if ref.backend == self.name and isinstance(self.backend, RangedBackend):
            try:
                data = await self.backend.download_range(ref.backend_id, start, length)
            except BlobMissingError:
                self._count("get", "missing")
                raise
            if len(data) != length:
                self._count("get", "corrupt")
                raise BlobCorruptError(
                    f"{ref.backend}:{ref.backend_id} answered {len(data)} bytes of {length}"
                )
            self._count("get", "ok")
            return data
        return (await self.read(ref))[start : start + length]

    async def verify(self, ref: BlobRef) -> bool:
        """Whether the backend holds ``ref``'s bytes whole: a download from the backend,
        never from `downloads`, checked against its sha256. False when the object is
        missing or its bytes are not its sha256."""
        try:
            async with aclosing(self._download(ref)) as chunks:
                async for _ in chunks:
                    pass
        except (BlobCorruptError, BlobMissingError):
            return False
        return True

    async def stat(self, key: str) -> BlobStat | None:
        stat = await asyncio.to_thread(self.index.get, key)
        if stat is None or stat.ref.backend != self.name:
            return None
        if not await self.backend.exists(stat.ref.backend_id):
            await self.forget(key)
            return None
        return stat

    async def forget(self, key: str) -> None:
        """Drop ``key``'s index row, whichever backend it names; the object stays."""
        await asyncio.to_thread(self.index.delete, key)

    async def touch(self, key: str) -> None:
        """Mark ``key`` wanted now. A claimant calls it before `refs.add` (see
        `sweep_content`)."""
        await asyncio.to_thread(self.index.touch, key)

    async def delete(self, key: str) -> None:
        """Remove ``key`` and its object. A row on another backend is left for it."""
        stat = await asyncio.to_thread(self.index.delete, key, backend=self.name)
        if stat is not None:
            await self._release_or_keep(stat)

    async def delete_if_stale(self, key: str, cutoff: datetime) -> bool:
        stat = await asyncio.to_thread(self.index.delete_if_stale, key, cutoff, backend=self.name)
        if stat is None:
            return False
        await self._release_or_keep(stat)
        return True

    async def _release_or_keep(self, stat: BlobStat) -> None:
        """Release a deleted row's object. If that fails for any reason but a refusal,
        a cancellation included, the row is put back so the object stays tracked and a
        later pass retries; a refused object is outside ScadBuddy's folders and is left
        untracked on purpose."""
        try:
            await self._release(stat.ref)
        except RefusedDeleteError:
            raise
        except BaseException:
            # Shielded: a second cancellation must not stop the row going back.
            keep = asyncio.create_task(self._keep(stat))
            self._keeping.add(keep)
            keep.add_done_callback(self._keeping.discard)
            await asyncio.shield(keep)
            raise

    async def _keep(self, stat: BlobStat) -> None:
        landed = await asyncio.to_thread(
            self.index.swap, stat.key, stat.ref, expected=None, slug=stat.slug, meta=stat.meta
        )
        if landed:
            return
        # A put stored the key again meanwhile. If it names another object, nothing
        # tracks this one any more: try the release once more rather than orphan it.
        try:
            await self._release(stat.ref)
        except Exception:
            logger.exception(
                "a replaced object could not be removed and is untracked",
                extra={"key": stat.key, "backend_id": stat.ref.backend_id},
            )

    async def aclose(self) -> None:
        """Wait for the rows still going back: one dropped at shutdown orphans its object.
        And for the copies into `downloads`, which are only a cache but cost little."""
        if self._keeping or self._filling:
            await asyncio.gather(*self._keeping, *self._filling, return_exceptions=True)

    async def list(self, scope: BlobScope) -> AsyncIterator[BlobStat]:
        for stat in await asyncio.to_thread(self.index.stats, None, scope.slug, backend=self.name):
            yield stat


async def sweep_content(
    content: ContentStore, refs: BlobRefs, *, grace: float, now: float | None = None
) -> list[str]:
    """Remove every swept-kind blob of this store's backend that nothing references and
    nothing touched for ``grace``.

    A claimant calls `ContentStore.touch` (which bumps `touched_at`) before `refs.add`,
    so a blob claimed between this sweep's `referenced()` snapshot and its loop is still
    within the grace window and survives (`delete_if_stale` re-checks it atomically)."""
    cutoff = datetime.fromtimestamp((time.time() if now is None else now) - grace, UTC)
    kept = await asyncio.to_thread(refs.referenced)
    removed: list[str] = []
    for stat in await asyncio.to_thread(content.index.stats, SWEPT_KINDS, backend=content.name):
        if stat.key in kept or stat.touched_at > cutoff:
            continue
        try:
            if await content.delete_if_stale(stat.key, cutoff):
                removed.append(stat.key)
        except RefusedDeleteError:
            # The index row is gone; the object is outside a Work/ folder and stays.
            # One refused key must not stop the rest of the sweep.
            logger.exception("the backend refused to delete a swept blob", extra={"key": stat.key})
    return removed


__all__ = [
    "SWEPT_KINDS",
    "BlobCorruptError",
    "BlobData",
    "BlobKind",
    "BlobMissingError",
    "BlobRef",
    "BlobScope",
    "BlobStat",
    "ContentBackend",
    "ContentStore",
    "RefusedDeleteError",
    "ReuseLostError",
    "StoreFullError",
    "StoreUsage",
    "sweep_content",
    "template_title",
]
