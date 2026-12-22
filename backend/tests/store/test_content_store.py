"""§6.2's byte store: dedupe, caps, integrity, compare-and-swap, sweep."""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import logging
import os
import threading
import time
import uuid
from collections.abc import AsyncGenerator, Callable
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest
from psycopg import Connection
from psycopg.errors import DeadlockDetected

from scadbuddy.store import content as content_module
from scadbuddy.store import index as index_module
from scadbuddy.store import local as local_module
from scadbuddy.store import s3 as s3_module
from scadbuddy.store.content import (
    BlobCorruptError,
    BlobData,
    BlobKind,
    BlobMissingError,
    BlobRef,
    BlobScope,
    ContentStore,
    RefusedDeleteError,
    ReuseLostError,
    StoreFullError,
    sweep_content,
)
from scadbuddy.store.content_models import blob_digest
from scadbuddy.store.download_cache import DownloadCache
from scadbuddy.store.index import NEVER_MEASURED, BlobIndex, Pool, UsageSnapshot
from scadbuddy.store.local import LocalContentBackend
from scadbuddy.store.refs import BlobRefs
from tests.support.store import local_content, object_id, overwrite_object, render_key

pytestmark = pytest.mark.requires_postgres
SCOPE = BlobScope(slug="demo", title="Demo")
#: A piece's key as a render job writes it: the worker variant's writes reach the routes.
K = render_key("k")


async def test_put_then_read_and_the_same_bytes_are_stored_once(
    content: ContentStore, monkeypatch: pytest.MonkeyPatch
) -> None:
    store = content
    # A render job's piece: under the worker's view both puts go through the routes (#5298).
    key = render_key("svg")
    first = await store.put("piece", b"<svg/>", name="a.svg", scope=SCOPE, key=key)
    uploads = 0
    upload = store.backend.upload

    async def counting(*args: Any, **kwargs: Any) -> str:
        nonlocal uploads
        uploads += 1
        return await upload(*args, **kwargs)

    monkeypatch.setattr(store.backend, "upload", counting)
    again = await store.put("piece", b"<svg/>", name="b.svg", scope=SCOPE, key=key)
    assert first == again
    assert uploads == 0  # not uploaded a second time
    assert await store.read(first) == b"<svg/>"
    usage = store.usage()
    assert (usage.count, usage.bytes, usage.by_kind) == (1, 6, {"piece": 6})
    assert (await store.stat(key)) is not None


async def test_a_new_put_hashes_the_file_once(
    content: ContentStore, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """The store's digest is the backend's too: a second pass over a 6 MB library file
    took 0.2-0.3 s on prod (#7287)."""
    passes = 0

    def counting(data: BlobData) -> tuple[str, int]:
        nonlocal passes
        passes += 1
        return blob_digest(data)

    for module in (content_module, local_module, s3_module):
        monkeypatch.setattr(module, "blob_digest", counting)
    path = tmp_path / "upload.3mf"
    path.write_bytes(os.urandom(1 << 16))
    with path.open("rb") as fh:
        ref = await content.put("piece", fh, name="upload.3mf", scope=SCOPE, key=render_key("f"))
    assert passes == 1
    assert ref.sha256 == hashlib.sha256(path.read_bytes()).hexdigest()
    assert await content.read(ref) == path.read_bytes()


async def test_a_put_given_its_digest_hashes_nothing(
    content: ContentStore, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """A library upload is hashed while it streams in (#7373): the put reads it once,
    to upload it, and never hashes it again."""
    passes = 0

    def counting(data: BlobData) -> tuple[str, int]:
        nonlocal passes
        passes += 1
        return blob_digest(data)

    for module in (content_module, local_module, s3_module):
        monkeypatch.setattr(module, "blob_digest", counting)
    path = tmp_path / "upload.3mf"
    payload = os.urandom(1 << 16)
    path.write_bytes(payload)
    digest = (hashlib.sha256(payload).hexdigest(), len(payload))
    with path.open("rb") as fh:
        ref = await content.put(
            "piece", fh, name="upload.3mf", scope=SCOPE, key=render_key("g"), digest=digest
        )
    assert passes == 0
    assert (ref.sha256, ref.size) == digest
    assert await content.read(ref) == payload


class _ClosingBackend(LocalContentBackend):
    """Records each download whose generator was closed."""

    def __init__(self, root: Path) -> None:
        super().__init__(root)
        self.closed: list[str] = []

    async def download(self, backend_id: str) -> AsyncGenerator[bytes]:
        try:
            async for chunk in super().download(backend_id):
                yield chunk
        finally:
            self.closed.append(backend_id)


async def test_a_read_stopped_early_closes_the_backends_download(
    tmp_path: Path, pool: Pool
) -> None:
    """A consumer that stops mid-stream and closes `get` closes the backend's download
    with it (#680), rather than leaving its HTTP stream to the garbage collector."""
    backend = _ClosingBackend(tmp_path / "remote")
    store = ContentStore(backend, BlobIndex(pool))
    ref = await store.put("piece", os.urandom(3 << 20), name="p", scope=SCOPE)
    async with contextlib.aclosing(store.get(ref)) as chunks:
        async for _ in chunks:
            break
    assert backend.closed == [ref.backend_id]


async def test_put_refuses_past_the_cap_except_a_re_put(tmp_path: Path, pool: Pool) -> None:
    store = local_content(tmp_path / "remote", pool, max_count=1)
    await store.put("asset", b"one", name="1", scope=SCOPE)
    with pytest.raises(StoreFullError, match="SCADBUDDY_STORE_MAX_COUNT"):
        await store.put("asset", b"two", name="2", scope=SCOPE)
    await store.put("asset", b"one", name="1 again", scope=SCOPE)  # already stored: never refused


async def test_put_refuses_past_the_byte_cap_except_a_re_put(tmp_path: Path, pool: Pool) -> None:
    store = local_content(tmp_path / "remote", pool, max_total_bytes=5)
    await store.put("asset", b"abc", name="1", scope=SCOPE)
    with pytest.raises(StoreFullError, match="SCADBUDDY_STORE_MAX_TOTAL_BYTES"):
        await store.put("asset", b"def", name="2", scope=SCOPE)
    await store.put("asset", b"abc", name="1 again", scope=SCOPE)


def _measures(store: ContentStore, monkeypatch: pytest.MonkeyPatch) -> list[str]:
    """Each backend `store.index` measures: the aggregate over `store_blobs` (#11193)."""
    measured: list[str] = []
    measure = index_module._measure_usage

    def counting(conn: Any, backend: str) -> Any:
        measured.append(backend)
        return measure(conn, backend)

    monkeypatch.setattr(index_module, "_measure_usage", counting)
    return measured


async def test_readers_share_one_snapshot_of_the_usage(
    tmp_path: Path, pool: Pool, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#11193: on prod 57 copies of the aggregate ran at once, each 36 s, one per put
    and push. A reader takes a snapshot up to its age; 0 measures now."""
    store = local_content(tmp_path / "remote", pool)
    measured = _measures(store, monkeypatch)
    await store.put("piece", b"<svg/>", name="a.svg", scope=SCOPE, key=render_key("a"))
    first = store.usage()
    assert (first.count, first.bytes) == (1, 6)
    await store.put("piece", b"<svg2/>", name="b.svg", scope=SCOPE, key=render_key("b"))
    assert store.usage().count == 1  # the snapshot, a minute at most
    assert len(measured) == 1
    assert store.usage(max_age=0).count == 2
    assert store.usage().count == 2  # the exact read kept a new snapshot
    assert len(measured) == 2


async def test_a_reader_takes_the_last_snapshot_while_another_measures(
    tmp_path: Path, pool: Pool, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#11193: one process measures a backend at a time; the rest answer the snapshot
    they have, however old, and never queue behind it."""
    store = local_content(tmp_path / "remote", pool)
    await store.put("piece", b"<svg/>", name="a.svg", scope=SCOPE, key=render_key("a"))
    assert store.usage(max_age=0).count == 1
    await store.put("piece", b"<svg2/>", name="b.svg", scope=SCOPE, key=render_key("b"))
    measured = _measures(store, monkeypatch)
    with pool.connection() as other, other.transaction():
        other.execute(
            "SELECT pg_advisory_xact_lock(hashtextextended(%s, 0))",
            (f"{index_module.USAGE_LOCK}:{store.name}",),
        )
        assert store.usage(max_age=0.001).count == 1
    assert measured == []
    assert store.usage(max_age=0.001).count == 2


async def test_a_reader_with_no_snapshot_takes_the_one_it_waited_for(
    tmp_path: Path, pool: Pool, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#11193: with no snapshot yet (the first deploy), readers queue behind the first
    measurement. Each then answers from it rather than measuring in turn."""
    store = local_content(tmp_path / "remote", pool)
    measured = _measures(store, monkeypatch)
    with pool.connection() as other, other.transaction():
        other.execute(
            "SELECT pg_advisory_xact_lock(hashtextextended(%s, 0))",
            (f"{index_module.USAGE_LOCK}:{store.name}",),
        )
        reader = asyncio.create_task(asyncio.to_thread(store.usage, max_age=60))
        async with asyncio.timeout(10):
            while not other.execute(
                "SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted"
                " AND pg_backend_pid() = ANY(pg_blocking_pids(pid))"
            ).fetchone():
                await asyncio.sleep(0.01)
        other.execute(
            "INSERT INTO store_usage (backend, count, bytes, by_kind, measured_at)"
            " VALUES (%s, 7, 70, '{\"piece\": 70}', now())",
            (store.name,),
        )
    assert (await reader).count == 7
    assert measured == []


async def test_a_put_far_from_the_caps_reads_the_snapshot(
    tmp_path: Path, pool: Pool, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#11193: far from both caps a put measures nothing while the snapshot is younger
    than `ROOM_MAX_AGE`; near one it measures the backend now, so a cap still holds."""
    store = local_content(tmp_path / "remote", pool, max_count=100)
    measured = _measures(store, monkeypatch)
    for n in range(3):
        await store.put("asset", f"far {n}".encode(), name=f"f{n}", scope=SCOPE)
    assert len(measured) == 1
    assert store.usage(max_age=0).count == 3
    assert len(measured) == 2
    near = local_content(tmp_path / "remote", pool, max_count=4)
    await near.put("asset", b"near", name="near", scope=SCOPE)
    assert len(measured) == 3  # the snapshot holds 3 of 4: near, so measured now
    with pytest.raises(StoreFullError):
        await near.put("asset", b"past", name="past", scope=SCOPE)
    assert len(measured) == 4


async def test_a_newer_snapshot_takes_over_the_puts_it_holds(
    tmp_path: Path, pool: Pool, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#11193: a snapshot that another process measured holds this process's earlier
    puts, so they are not counted again on top of it: a store far from its cap measures
    nothing now."""
    store = local_content(tmp_path / "remote", pool, max_count=20)
    measured = _measures(store, monkeypatch)
    for n in range(6):
        await store.put("asset", f"first {n}".encode(), name=f"a{n}", scope=SCOPE)
    assert len(measured) == 1
    store.index.usage(store.name, max_age=0)  # another process measures: 6 of 20
    assert len(measured) == 2
    for n in range(8):
        await store.put("asset", f"then {n}".encode(), name=f"b{n}", scope=SCOPE)
    assert len(measured) == 2  # 6 + 8 is far from 19; 6 + 6 + 8 would not be


async def test_an_older_snapshot_read_first_keeps_the_newer_ones_count(
    tmp_path: Path, pool: Pool, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#11332: each put reads its snapshot before it takes the lock, so a put that read an
    older snapshot can take the lock after a put that read a newer one. The newer snapshot
    and the puts counted against it stay: the next put adds them, and comes near the cap."""
    store = local_content(tmp_path / "remote", pool, max_count=20)
    at = datetime(2026, 12, 22, tzinfo=UTC)
    older: UsageSnapshot = (10, 10, {}, at)
    newer: UsageSnapshot = (17, 17, {}, at + timedelta(seconds=1))
    reads: list[UsageSnapshot] = []
    exact: list[float] = []

    def usage(backend: str, *, max_age: float = 0) -> UsageSnapshot:
        if max_age == 0:
            exact.append(max_age)
            return newer
        if not reads:
            reads.append(older)
            # The put that read the older snapshot has not taken the lock yet: another
            # put reads the newer one and counts itself first.
            store._require_room(1)
            return older
        reads.append(newer)
        return newer

    monkeypatch.setattr(store.index, "usage", usage)
    store._require_room(1)
    assert reads == [older, newer] and not exact
    store._require_room(1)  # 17 and the 2 puts counted against it: 20 is past 19
    assert exact == [0]


async def test_an_untimed_snapshot_of_a_full_store_is_not_read_as_empty(
    tmp_path: Path, pool: Pool, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#11332: an API pod of an older build answers the usage with no time. A fresh store
    holds no snapshot yet, so that snapshot's figures stand: a full store is full."""
    store = local_content(tmp_path / "remote", pool, max_count=20)
    full: UsageSnapshot = (20, 20, {}, NEVER_MEASURED)
    monkeypatch.setattr(store.index, "usage", lambda backend, *, max_age=0: full)
    with pytest.raises(StoreFullError):
        store._require_room(1)


async def test_a_put_with_no_cap_reads_no_usage(
    tmp_path: Path, pool: Pool, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#8110: with neither cap set, a put or a stage (the #7477 output save, #8133)
    checks nothing, so it runs no aggregate over the backend's rows; with either cap, it
    reads the usage to check it."""
    cases: list[tuple[dict[str, int], bool]] = [
        ({}, False),
        ({"max_count": 10}, True),
        ({"max_total_bytes": 10**6}, True),
    ]
    for case, (caps, reads) in enumerate(cases):
        store = local_content(tmp_path / f"remote-{case}", pool, **caps)
        calls: list[str] = []
        counted = store.index.usage

        def usage(
            backend: str, *, max_age: float = 0, counted: Any = counted, calls: list[str] = calls
        ) -> Any:
            calls.append(backend)
            return counted(backend, max_age=max_age)

        monkeypatch.setattr(store.index, "usage", usage)
        await store.put("asset", f"{caps}".encode(), name=f"n{caps}", scope=SCOPE)
        assert bool(calls) == reads, ("put", caps)
        calls.clear()
        ref, reused = await store.stage(
            "asset", f"staged {caps}".encode(), name=f"s{caps}", scope=SCOPE
        )
        assert bool(calls) == reads, ("stage", caps)
        await store.release_unindexed(ref, reused)


async def test_altered_or_missing_bytes_are_reported_not_returned(content: ContentStore) -> None:
    store = content
    ref = await store.put("piece", b"real", name="p.zip", scope=SCOPE, key=K)
    await overwrite_object(store, ref.backend_id, b"fake")
    with pytest.raises(BlobCorruptError):
        await store.read(ref)
    await store.backend.remove(ref.backend_id)
    with pytest.raises(BlobMissingError):
        await store.read(ref)
    assert await store.stat(K) is None  # a vanished object drops its index row
    assert store.index.get(K) is None


async def test_verify_reads_backend_not_cache(tmp_path: Path, pool: Pool) -> None:
    """`verify` reads the backend's object past the download cache: a corrupt object
    is False even while the cache keeps a whole copy that `read` still returns."""
    store = local_content(tmp_path / "remote", pool)
    store.downloads = DownloadCache(tmp_path / "shared", max_bytes=1 << 30)
    ref = await store.put("output", b"real", name="m.3mf", scope=SCOPE, key="output-o1-model")
    await store.aclose()  # the copy into the cache is done
    assert await store.verify(ref) is True
    await overwrite_object(store, ref.backend_id, b"fake")
    assert await store.read(ref) == b"real"  # from the cache
    assert await store.verify(ref) is False
    await store.backend.remove(ref.backend_id)
    assert await store.verify(ref) is False


async def test_replace_is_a_compare_and_swap(content: ContentStore) -> None:
    store = content
    v1 = await store.replace(K, "piece", b"v1", name="p", scope=SCOPE, expected=None)
    assert v1 is not None
    lost = await store.replace(K, "piece", b"other", name="p", scope=SCOPE, expected=None)
    assert lost is None
    assert not await store.backend.exists(object_id(store, "piece", b"other"))
    v2 = await store.replace(K, "piece", b"v2", name="p", scope=SCOPE, expected=v1.sha256)
    assert v2 is not None
    assert not await store.backend.exists(v1.backend_id)  # the superseded object is gone
    stale = await store.replace(K, "piece", b"v3", name="p", scope=SCOPE, expected=v1.sha256)
    assert stale is None
    named = store.index.get(K)
    assert named is not None and named.ref.sha256 == v2.sha256
    assert not await store.backend.exists(object_id(store, "piece", b"v3"))


async def test_delete_keeps_an_object_another_key_still_names(tmp_path: Path, pool: Pool) -> None:
    store = local_content(tmp_path / "remote", pool)
    ref = await store.put("snapshot", b"same", name="a", scope=SCOPE, key="a")
    await store.put("snapshot", b"same", name="b", scope=SCOPE, key="b")
    await store.delete("a")
    assert await store.read(ref) == b"same"
    await store.delete("b")
    assert not (tmp_path / "remote" / ref.backend_id).exists()


async def test_sweep_takes_only_unreferenced_stale_pieces_and_snapshots(
    content: ContentStore, pool: Pool
) -> None:
    store = content
    refs = BlobRefs(pool)
    kept, fresh, stale = (render_key(name) for name in ("kept", "fresh", "stale"))
    for key in (kept, fresh, stale):
        await store.put("piece", key.encode(), name=key, scope=SCOPE, key=key)
    # The API's write: the render worker may not store an upload's key (#5298).
    api = ContentStore(store.backend, BlobIndex(pool))
    await api.put("asset", b"asset", name="a.svg", scope=SCOPE, key="asset-x")
    refs.add(kept, "job", "j1")
    old = datetime.now(UTC) - timedelta(hours=2)
    with pool.connection() as conn:
        conn.execute(
            "UPDATE store_blobs SET touched_at = %s WHERE key = ANY(%s)",
            (old, [kept, stale, "asset-x"]),
        )
    assert await sweep_content(store, refs, grace=3600, now=time.time()) == [stale]
    assert {s.key for s in store.index.stats(None)} == {kept, fresh, "asset-x"}
    assert not await store.backend.exists(object_id(store, "piece", stale.encode()))


def _age(pool: Pool, *keys: str) -> None:
    with pool.connection() as conn:
        conn.execute(
            "UPDATE store_blobs SET touched_at = %s WHERE key = ANY(%s)",
            (datetime.now(UTC) - timedelta(hours=2), list(keys)),
        )


class _ClaimedAfterSnapshot(BlobRefs):
    """A claim of ``key`` that lands right after the sweep's `referenced()` snapshot:
    the claimant's `touch` (when ``touch``), then its `add`."""

    def __init__(self, pool: Pool, store: ContentStore, key: str, *, touch: bool) -> None:
        super().__init__(pool)
        self.store, self.key, self.touch = store, key, touch

    def referenced(self) -> set[str]:
        snapshot = super().referenced()
        if self.touch:
            self.store.index.touch(self.key)
        self.add(self.key, "job", "late")
        return snapshot


@pytest.mark.parametrize("touch", [True, False], ids=["touched-first", "added-only"])
async def test_a_claim_after_the_sweeps_snapshot_survives_only_when_touched_first(
    tmp_path: Path, pool: Pool, touch: bool
) -> None:
    """The claim protocol end to end (#637): `ContentStore.touch` before `refs.add`
    keeps a blob a sweep already decided was unreferenced; an `add` alone does not."""
    store = local_content(tmp_path / "remote", pool)
    await store.put("piece", b"claimed", name="c", scope=SCOPE, key="claimed")
    _age(pool, "claimed")
    refs = _ClaimedAfterSnapshot(pool, store, "claimed", touch=touch)
    removed = await sweep_content(store, refs, grace=3600, now=time.time())
    assert removed == ([] if touch else ["claimed"])
    assert (store.index.get("claimed") is not None) is touch


async def test_the_sweep_takes_a_layout_no_worker_read_for_the_grace(
    tmp_path: Path, pool: Pool
) -> None:
    """#10278: nothing holds a print worker's layout in ``blob_refs``. A read sets its
    row's ``touched_at`` (core's `blobstore` `readLayout`), and one nothing read for the
    grace goes, object and row."""
    store = local_content(tmp_path / "remote", pool)
    for key in ("print-layout-read", "print-layout-unread"):
        await store.put("layout", key.encode(), name="laid.3mf", scope=SCOPE, key=key)
    _age(pool, "print-layout-read", "print-layout-unread")
    await store.touch("print-layout-read")

    removed = await sweep_content(store, BlobRefs(pool), grace=3600, now=time.time())

    assert removed == ["print-layout-unread"]
    assert store.index.get("print-layout-read") is not None
    assert not await store.backend.exists(object_id(store, "layout", b"print-layout-unread"))


async def test_the_sweep_leaves_another_backends_rows_alone(
    tmp_path: Path, pool: Pool, caplog: pytest.LogCaptureFixture
) -> None:
    store = local_content(tmp_path / "remote", pool)
    foreign = BlobRef(sha256="0" * 64, kind="piece", backend="bambuddy", backend_id="42", size=1)
    store.index.put("switched", foreign, slug="demo", meta={})
    await store.put("piece", b"stale", name="p", scope=SCOPE, key="stale")
    _age(pool, "switched", "stale")
    assert await sweep_content(store, BlobRefs(pool), grace=3600, now=time.time()) == ["stale"]
    assert store.index.get("switched") is not None
    assert [s.key async for s in store.list(SCOPE)] == []
    assert await store.stat("switched") is None  # not this backend's to check
    await store.delete("switched")  # nothing of this backend's to delete
    assert store.index.get("switched") is not None
    # A put over the switched key lands here and leaves the old object where it is.
    with caplog.at_level(logging.WARNING, logger="scadbuddy.store.content"):
        ref = await store.put("piece", b"new", name="p", scope=SCOPE, key="switched")
    named = store.index.get("switched")
    assert named is not None and named.ref == ref and ref.backend == "local"
    assert [r.message for r in caplog.records if getattr(r, "key", None) == "switched"] == [
        "left a replaced blob on another backend"
    ]


class _RefusingBackend(LocalContentBackend):
    def __init__(self, root: Path, refused: str) -> None:
        super().__init__(root)
        self.refused = refused

    async def remove(self, backend_id: str) -> None:
        if backend_id == self.refused:
            raise RefusedDeleteError(backend_id)
        await super().remove(backend_id)


async def test_a_refused_delete_is_logged_and_the_sweep_goes_on(
    tmp_path: Path, pool: Pool, caplog: pytest.LogCaptureFixture
) -> None:
    store = local_content(tmp_path / "remote", pool)
    refused = f"piece/{hashlib.sha256(b'a').hexdigest()}"
    store.backend = _RefusingBackend(tmp_path / "remote", refused)
    await store.put("piece", b"a", name="a", scope=SCOPE, key="a-refused")
    await store.put("piece", b"b", name="b", scope=SCOPE, key="b-stale")
    _age(pool, "a-refused", "b-stale")
    with caplog.at_level(logging.ERROR, logger="scadbuddy.store.content"):
        removed = await sweep_content(store, BlobRefs(pool), grace=3600, now=time.time())
    assert removed == ["b-stale"]
    refusals = [r for r in caplog.records if getattr(r, "key", None) == "a-refused"]
    assert len(refusals) == 1


class _GatedBackend(LocalContentBackend):
    """Holds each upload until both racing puts have uploaded."""

    def __init__(self, root: Path) -> None:
        super().__init__(root)
        self.gate = asyncio.Barrier(2)

    async def upload(
        self,
        kind: BlobKind,
        data: BlobData,
        *,
        name: str,
        scope: BlobScope,
        digest: tuple[str, int] | None = None,
    ) -> str:
        backend_id = await super().upload(kind, data, name=name, scope=scope, digest=digest)
        await self.gate.wait()
        return backend_id


@pytest.mark.parametrize("existing", [True, False], ids=["over-a-row", "new-key"])
async def test_racing_puts_to_one_key_leave_no_orphan(
    tmp_path: Path, pool: Pool, existing: bool
) -> None:
    root = tmp_path / "remote"
    store = local_content(root, pool)
    if existing:
        await store.put("piece", b"previous", name="p", scope=SCOPE, key="k")
    store.backend = _GatedBackend(root)
    await asyncio.gather(
        store.put("piece", b"A", name="p", scope=SCOPE, key="k"),
        store.put("piece", b"B", name="p", scope=SCOPE, key="k"),
    )
    named = store.index.get("k")
    assert named is not None
    assert [s.key for s in store.index.stats(None)] == ["k"]
    assert sorted(p.name for p in (root / "piece").iterdir()) == [
        named.ref.backend_id.removeprefix("piece/")
    ]


class _ReleasedWhileReused(LocalContentBackend):
    """Finds the object a put means to reuse, then holds that put until a delete has
    freed and removed the object, as a release racing the reuse would."""

    def __init__(self, root: Path, release: asyncio.Event) -> None:
        super().__init__(root)
        self.gate = asyncio.Barrier(2)
        self.release = release

    async def exists(self, backend_id: str) -> bool:
        found = await super().exists(backend_id)
        await self.gate.wait()
        await self.release.wait()
        return found


class _DistinctIdsReleasedWhileReused(_ReleasedWhileReused):
    """As Bambuddy does: every upload is a new object with its own id."""

    async def upload(
        self,
        kind: BlobKind,
        data: BlobData,
        *,
        name: str,
        scope: BlobScope,
        digest: tuple[str, int] | None = None,
    ) -> str:
        backend_id = f"{kind}/{uuid.uuid4().hex * 2}"
        path = self._path(backend_id)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data if isinstance(data, bytes) else data.read())
        return backend_id


@pytest.mark.parametrize(
    "backend_class",
    [_ReleasedWhileReused, _DistinctIdsReleasedWhileReused],
    ids=["content-addressed", "distinct-ids"],
)
async def test_a_reuse_that_loses_to_a_release_uploads_its_own_copy(
    tmp_path: Path, pool: Pool, backend_class: type[_ReleasedWhileReused]
) -> None:
    root = tmp_path / "remote"
    store = local_content(root, pool)
    old = await store.put("snapshot", b"same", name="a", scope=SCOPE, key="a")
    released = asyncio.Event()
    backend = backend_class(root, released)
    store.backend = backend

    async def release_a() -> None:
        await backend.gate.wait()  # the put found `old` and means to reuse it
        await store.delete("a")
        released.set()

    ref, _ = await asyncio.gather(
        store.put("snapshot", b"same", name="b", scope=SCOPE, key="b"), release_a()
    )
    assert (root / ref.backend_id).is_file()  # its own copy, not the freed object
    assert await store.read(ref) == b"same"
    if backend_class is _DistinctIdsReleasedWhileReused:
        assert ref.backend_id != old.backend_id
    gone = old.model_copy(update={"backend_id": f"snapshot/{'0' * 64}"})
    with pytest.raises(ReuseLostError):
        store.index.put("c", gone, slug="demo", meta={}, reuse=True)


async def test_a_sweep_racing_a_put_of_the_same_bytes_under_another_key_loses_nothing(
    tmp_path: Path, pool: Pool
) -> None:
    """The sweep takes a stale key while a put of another key reuses its object: the
    put stores its own copy, so the new key stays readable."""
    root = tmp_path / "remote"
    store = local_content(root, pool)
    await store.put("piece", b"same", name="a", scope=SCOPE, key="a")
    _age(pool, "a")
    released = asyncio.Event()
    backend = _ReleasedWhileReused(root, released)
    store.backend = backend

    async def sweep() -> list[str]:
        await backend.gate.wait()  # the put found `a`'s object and means to reuse it
        removed = await sweep_content(store, BlobRefs(pool), grace=3600, now=time.time())
        released.set()
        return removed

    ref, removed = await asyncio.gather(
        store.put("piece", b"same", name="b", scope=SCOPE, key="b"), sweep()
    )
    assert removed == ["a"]
    assert await store.read(ref) == b"same"
    named = store.index.get("b")
    assert named is not None and named.ref == ref


async def test_a_lost_reuse_at_the_cap_is_still_stored(
    tmp_path: Path, pool: Pool, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The fallback copy stands in for a re-put, which is never refused."""
    root = tmp_path / "remote"
    store = local_content(root, pool)
    await store.put("snapshot", b"same", name="a", scope=SCOPE, key="a")
    released = asyncio.Event()
    backend = _ReleasedWhileReused(root, released)
    store.backend = backend

    def full(size: int) -> None:
        raise StoreFullError("at the cap")

    monkeypatch.setattr(store, "_require_room", full)

    async def release_a() -> None:
        await backend.gate.wait()
        await store.delete("a")
        released.set()

    ref, _ = await asyncio.gather(
        store.put("snapshot", b"same", name="b", scope=SCOPE, key="b"), release_a()
    )
    assert await store.read(ref) == b"same"


def _parked_hold(monkeypatch: pytest.MonkeyPatch, after: Callable[[], None]) -> None:
    """Run ``after`` once a put holds its key's row and, reusing, the object's
    (`BlobIndex._locked`)."""
    locked = BlobIndex._locked

    def parked(*args: Any, **kwargs: Any) -> Any:
        own = locked(*args, **kwargs)
        after()
        return own

    monkeypatch.setattr(BlobIndex, "_locked", staticmethod(parked))


def _ref(backend_id: str, sha: str) -> BlobRef:
    return BlobRef(
        sha256=sha * 64, kind="snapshot", backend="bambuddy", backend_id=backend_id, size=4
    )


def _parked_after_first_key_lock(
    monkeypatch: pytest.MonkeyPatch, thread: Callable[[], threading.Thread | None]
) -> tuple[threading.Event, threading.Event]:
    """Park ``thread()``'s first ``FOR UPDATE`` once it has returned, i.e. while that
    put holds its key's row lock and nothing else yet. Patched on the connection, not
    on `BlobIndex`, so it holds whatever order the index takes its locks in. Returns
    (parked, go)."""
    execute = Connection.execute
    parked, go = threading.Event(), threading.Event()

    def parking(self: Connection[Any], query: Any, *args: Any, **kwargs: Any) -> Any:
        cursor = execute(self, query, *args, **kwargs)
        if (
            threading.current_thread() is thread()
            and not parked.is_set()
            and "FOR UPDATE" in str(query)
        ):
            parked.set()
            assert go.wait(30)
        return cursor

    monkeypatch.setattr(Connection, "execute", parking)
    return parked, go


def _wait_for_a_lock_wait(pool: Pool) -> None:
    """Until a backend on this database waits on a heavyweight lock: a row lock held
    by another transaction is waited on as that transaction's id."""
    deadline = time.monotonic() + 30
    with pool.connection() as conn:
        while time.monotonic() < deadline:
            row = conn.execute(
                "SELECT count(*) AS n FROM pg_stat_activity"
                " WHERE datname = current_database() AND wait_event_type = 'Lock'"
            ).fetchone()
            if row is not None and row["n"] > 0:
                return
            time.sleep(0.01)
    raise AssertionError("no backend ever waited on a lock")


async def test_concurrent_re_puts_of_one_key_reusing_other_objects_hold_each(
    tmp_path: Path, pool: Pool, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Two re-puts of ``k``, each reusing an object another key names (A under ``a``,
    B under ``b``): the second waits on ``k``'s row lock, and each holds its own
    object's row FOR SHARE. A delete of ``a`` while the first holds A waits for it, and
    its release then sees ``k`` naming A and keeps the object. Neither re-put
    deadlocks, and ``k`` ends up naming B."""
    root = tmp_path / "remote"
    store = local_content(root, pool)
    a = await store.put("snapshot", b"alpha", name="a", scope=SCOPE, key="a")
    b = await store.put("snapshot", b"beta", name="b", scope=SCOPE, key="b")
    c = await store.put("snapshot", b"gamma", name="k", scope=SCOPE, key="k")
    held = [threading.Event(), threading.Event()]
    go = [threading.Event(), threading.Event()]
    holds: list[int] = []

    def park() -> None:
        turn = len(holds)
        holds.append(turn)
        held[turn].set()
        assert go[turn].wait(10)

    _parked_hold(monkeypatch, park)
    returned: dict[str, BlobRef | None] = {}

    def re_put(name: str, ref: BlobRef) -> Callable[[], None]:
        def run() -> None:
            returned[name] = store.index.put("k", ref, slug="demo", meta={}, reuse=True)

        return run

    first = threading.Thread(target=re_put("first", a))
    second = threading.Thread(target=re_put("second", b))
    release = threading.Thread(target=lambda: asyncio.run(store.delete("a")))
    try:
        first.start()
        assert held[0].wait(10)  # the first holds k's row and A's row
        second.start()
        second.join(0.3)
        assert not held[1].is_set()  # the second waits on k's row lock
        release.start()
        release.join(0.5)
        assert release.is_alive()  # the delete of `a` waits on the first's hold of A
        go[0].set()
        first.join(10)
        assert held[1].wait(10)  # the second has k's row and holds B's
        release.join(10)
        assert not release.is_alive()
        # The release ran after the first committed k -> A, so it kept A.
        assert await store.read(a) == b"alpha"
        assert store.index.get("a") is None
        go[1].set()
        second.join(10)
    finally:
        for event in go:
            event.set()
        for thread in (first, second, release):
            if thread.is_alive():
                thread.join(10)
    assert not first.is_alive() and not second.is_alive()
    assert returned == {"first": c, "second": a}
    named = store.index.get("k")
    assert named is not None and named.ref == b
    with pool.connection() as conn:
        rows = conn.execute(
            "SELECT backend_id, count(*) AS n FROM store_blobs GROUP BY backend_id"
        ).fetchall()
    assert {row["backend_id"]: row["n"] for row in rows} == {b.backend_id: 2}


def test_puts_swapping_objects_between_two_keys_do_not_deadlock(
    pool: Pool, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """Each reuses the object the other key names. The first holds its key's row
    while the second goes as far as it can; whatever it locks, it must not wait for
    the first while the first waits for it (#1605). Locking key-then-object let each
    hold its own key and wait for the other's row: a deadlock Postgres broke, retried,
    and could deadlock again, since the victim's retry could re-take its key before the
    winner took it. The first then commits; the second finds its object freed
    (`ContentStore` uploads its own copy)."""
    index = BlobIndex(pool)
    p, o = _ref("21", "b"), _ref("22", "c")
    index.put("k1", p, slug="demo", meta={})
    index.put("k2", o, slug="demo", meta={})
    results: dict[str, str] = {}

    def run(name: str, call: Callable[[], object]) -> threading.Thread:
        def target() -> None:
            try:
                call()
                results[name] = "ok"
            except Exception as error:
                results[name] = type(error).__name__

        return threading.Thread(target=target)

    first = run("first", lambda: index.put("k1", o, slug="demo", meta={}, reuse=True))
    second = run("second", lambda: index.put("k2", p, slug="demo", meta={}, reuse=True))
    parked, go = _parked_after_first_key_lock(monkeypatch, lambda: first)
    with caplog.at_level(logging.WARNING, logger="scadbuddy.store.index"):
        try:
            first.start()
            assert parked.wait(30)
            second.start()
            _wait_for_a_lock_wait(pool)
            go.set()
        finally:
            go.set()
            first.join(60)
            second.join(60)
    assert not first.is_alive() and not second.is_alive()
    assert results == {"first": "ok", "second": "ReuseLostError"}
    assert [r for r in caplog.records if r.name == "scadbuddy.store.index"] == []
    k1, k2 = index.get("k1"), index.get("k2")
    assert k1 is not None and k2 is not None
    assert (k1.ref, k2.ref) == (o, o)


async def test_a_release_waits_for_a_reuse_that_holds_the_object(
    tmp_path: Path, pool: Pool, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Interleaving A: the reuse holds the object's row first, so the delete of that
    row waits, and its release then sees the new row and keeps the object."""
    root = tmp_path / "remote"
    store = local_content(root, pool)
    old = await store.put("snapshot", b"same", name="a", scope=SCOPE, key="a")
    held, go = threading.Event(), threading.Event()

    def park() -> None:
        held.set()
        go.wait(10)

    _parked_hold(monkeypatch, park)
    reuse = threading.Thread(
        target=lambda: store.index.put("b", old, slug="demo", meta={}, reuse=True)
    )
    reuse.start()
    assert held.wait(10)
    release = threading.Thread(target=lambda: asyncio.run(store.delete("a")))
    release.start()
    release.join(0.5)
    assert release.is_alive()  # waits on the reuse's hold
    go.set()
    reuse.join(10)
    release.join(10)
    assert (root / old.backend_id).is_file()
    named = store.index.get("b")
    assert named is not None and named.ref == old
    assert store.index.get("a") is None


def _deadlocked(*_: object, **__: object) -> Any:
    raise DeadlockDetected("deadlock detected")


async def test_a_put_the_index_gave_up_on_removes_its_own_upload(
    tmp_path: Path, pool: Pool, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = tmp_path / "remote"
    store = local_content(root, pool)
    monkeypatch.setattr(store.index, "put", _deadlocked)
    with pytest.raises(DeadlockDetected):
        await store.put("snapshot", b"fresh", name="a", scope=SCOPE, key="a")
    assert not list((root / "snapshot").iterdir())  # no row will ever name it


async def test_a_put_the_index_gave_up_on_keeps_a_reused_object(
    tmp_path: Path, pool: Pool, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = tmp_path / "remote"
    store = local_content(root, pool)
    kept = await store.put("snapshot", b"same", name="a", scope=SCOPE, key="a")
    monkeypatch.setattr(store.index, "swap", _deadlocked)
    with pytest.raises(DeadlockDetected):
        await store.replace("b", "snapshot", b"same", name="b", scope=SCOPE, expected=None)
    assert await store.read(kept) == b"same"


def test_mark_merges_meta_into_the_stale_rows_only(pool: Pool) -> None:
    index = BlobIndex(pool)
    for key in ("b", "a"):
        index.put(key, _ref(key, "d"), slug="demo", meta={"x": 1})
    cutoff = index.now()
    index.put("c", _ref("c", "d"), slug="demo", meta={"x": 1})
    index.mark(["a", "b", "c"], backend="bambuddy", cutoff=cutoff, stale=True)
    marked = {key: (stat.meta if (stat := index.get(key)) else None) for key in "abc"}
    assert marked == {
        "a": {"x": 1, "stale": True},
        "b": {"x": 1, "stale": True},
        "c": {"x": 1},
    }


def test_a_local_object_id_with_a_trailing_newline_is_refused(tmp_path: Path) -> None:
    backend = LocalContentBackend(tmp_path)
    with pytest.raises(ValueError, match="not a local object id"):
        backend._path(f"piece/{'0' * 64}\n")


class _CancelledRemove(LocalContentBackend):
    async def remove(self, backend_id: str) -> None:
        raise asyncio.CancelledError


async def test_a_release_cancelled_midway_keeps_the_row(tmp_path: Path, pool: Pool) -> None:
    store = local_content(tmp_path / "remote", pool)
    await store.put("piece", b"p", name="p", scope=SCOPE, key="k")
    store.backend = _CancelledRemove(tmp_path / "remote")
    with pytest.raises(asyncio.CancelledError):
        await store.delete("k")
    assert store.index.get("k") is not None


class _SlowRemove(LocalContentBackend):
    def __init__(self, root: Path) -> None:
        super().__init__(root)
        self.removing = asyncio.Event()

    async def remove(self, backend_id: str) -> None:
        self.removing.set()
        await asyncio.Event().wait()


async def test_a_release_cancelled_twice_still_puts_the_row_back(
    tmp_path: Path, pool: Pool, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The case the shield is for: a second cancellation lands while the row is going
    back. The re-insert finishes on its own, and `aclose` waits for it."""
    store = local_content(tmp_path / "remote", pool)
    await store.put("piece", b"p", name="p", scope=SCOPE, key="k")
    backend = _SlowRemove(tmp_path / "remote")
    store.backend = backend
    swapping, go = threading.Event(), threading.Event()
    swap = store.index.swap

    def slow_swap(*args: Any, **kwargs: Any) -> Any:
        swapping.set()
        go.wait(10)
        return swap(*args, **kwargs)

    monkeypatch.setattr(store.index, "swap", slow_swap)
    delete = asyncio.create_task(store.delete("k"))
    await backend.removing.wait()
    delete.cancel()  # mid-remove: the row starts going back
    assert await asyncio.to_thread(swapping.wait, 10)
    delete.cancel()  # mid-re-insert
    with pytest.raises(asyncio.CancelledError):
        await delete
    go.set()
    await store.aclose()
    assert store.index.get("k") is not None


async def test_a_failed_release_that_loses_to_a_put_releases_the_old_object(
    tmp_path: Path, pool: Pool
) -> None:
    store = local_content(tmp_path / "remote", pool)
    old = await store.put("piece", b"old", name="p", scope=SCOPE, key="k")

    class PutMeanwhile(LocalContentBackend):
        first = True

        async def remove(self, backend_id: str) -> None:
            if self.first:
                self.first = False
                await store.put("piece", b"new", name="p", scope=SCOPE, key="k")
                raise RuntimeError("Bambuddy is restarting")
            await super().remove(backend_id)

    store.backend = PutMeanwhile(tmp_path / "remote")
    with pytest.raises(RuntimeError, match="restarting"):
        await store.delete("k")
    row = store.index.get("k")
    assert row is not None and row.ref.sha256 == hashlib.sha256(b"new").hexdigest()
    assert not (tmp_path / "remote" / old.backend_id).exists()  # not left untracked


async def test_a_refused_delete_of_the_replaced_object_does_not_fail_the_put(
    tmp_path: Path, pool: Pool, caplog: pytest.LogCaptureFixture
) -> None:
    """Final review m1: the old object was moved out of `Work/` in Bambuddy's UI. The
    new one is stored and indexed; the old one is left untracked, as the sweep does."""
    store = local_content(tmp_path / "remote", pool)
    store.backend = _RefusingBackend(
        tmp_path / "remote", f"piece/{hashlib.sha256(b'old').hexdigest()}"
    )
    await store.put("piece", b"old", name="p", scope=SCOPE, key="k")
    with caplog.at_level(logging.ERROR, logger="scadbuddy.store.content"):
        new = await store.put("piece", b"new", name="p", scope=SCOPE, key="k")
    stat = store.index.get("k")
    assert stat is not None and stat.ref == new
    assert [r for r in caplog.records if getattr(r, "key", None) == "k"]


async def test_link_indexes_an_existing_object_under_a_new_key(content: ContentStore) -> None:
    ref = await content.put("library", b"x", name="a", scope=BlobScope(), key="library-file-1")
    await content.link("library-file-2", ref, scope=BlobScope())
    await content.delete("library-file-1")
    stat = await content.stat("library-file-2")
    assert stat is not None and await content.read(stat.ref) == b"x"


async def test_link_to_a_freed_object_raises_reuse_lost(content: ContentStore) -> None:
    ref = await content.put("library", b"y", name="a", scope=BlobScope(), key="library-file-3")
    await content.delete("library-file-3")
    with pytest.raises(ReuseLostError):
        await content.link("library-file-4", ref, scope=BlobScope())
    assert await content.stat("library-file-4") is None


@pytest.mark.parametrize(
    "backend_id",
    ["model/" + "0" * 64, "library/" + "0" * 63, "library/" + "0" * 64 + "\n", "../" + "0" * 64],
)
async def test_a_local_object_id_outside_the_kinds_is_refused(
    backend_id: str, tmp_path: Path
) -> None:
    backend = LocalContentBackend(tmp_path)
    with pytest.raises(ValueError, match="not a local object id"):
        await backend.exists(backend_id)


async def test_a_local_library_object_id_is_accepted(tmp_path: Path) -> None:
    assert not await LocalContentBackend(tmp_path).exists("library/" + "0" * 64)
