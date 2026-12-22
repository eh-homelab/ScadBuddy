from __future__ import annotations

import re
import threading
from pathlib import Path

import pytest

from scadbuddy.core.config import Config
from scadbuddy.core.paths import DataPaths
from scadbuddy.core.settings import Settings
from scadbuddy.library.fonts import FontService
from scadbuddy.library.settings_store import (
    RenderStoreSettings,
    S3Settings,
    StoreNotReadyError,
    load_render_store_settings,
)
from scadbuddy.store import factory
from scadbuddy.store.backends import build_backend
from scadbuddy.store.bambuddy import RenderSettingsSource
from scadbuddy.store.cache import CachedBlobStore
from scadbuddy.store.content import StoreUsage
from scadbuddy.store.factory import (
    RECOVER_LOCAL_SQL,
    StoreBundle,
    build_store,
    store_health,
    store_usage,
)
from scadbuddy.store.index import BlobIndex, Pool
from scadbuddy.store.local import LocalBlobStore
from scadbuddy.store.s3 import S3ContentBackend
from tests.conftest import UNUSED_DATABASE_URL, UNUSED_TEMPORAL_ADDRESS

pytestmark = pytest.mark.requires_postgres


READY = RenderStoreSettings(
    store_backend="bambuddy", bambuddy_url="http://bambuddy.test", library_folder_id=7
)
#: Never contacted: building a store opens no connection.
S3_READY = RenderStoreSettings(
    store_backend="s3",
    s3=S3Settings(
        endpoint="http://127.0.0.1:1",
        bucket="b",
        prefix="p",
        access_key_id="a",
        secret_access_key="s",
    ),
)


def _build(  # type: ignore[no-untyped-def]
    tmp_path: Path,
    pool: Pool,
    backend: str,
    current: RenderStoreSettings = READY,
    config: Config | None = None,
    **extra,
):
    config = config or Config(data_dir=tmp_path)
    source = RenderSettingsSource(
        pool,
        Settings(
            data_dir=tmp_path,
            database_url=UNUSED_DATABASE_URL,
            temporal_address=UNUSED_TEMPORAL_ADDRESS,
        ),
    )
    return config, build_store(
        backend=backend,  # type: ignore[arg-type]
        current=current,
        config=config,
        paths=DataPaths(tmp_path),
        pool=pool,
        index=BlobIndex(pool),
        source=source,
        history=None,
        fonts=FontService(tmp_path),
        metrics=None,
        **extra,
    )


async def test_local_is_phase_one_exactly(tmp_path: Path, pool: Pool) -> None:
    config, bundle = _build(tmp_path, pool, "local", RenderStoreSettings())
    assert isinstance(bundle.blobs, LocalBlobStore) and bundle.content is None
    assert bundle.snapshots is None and bundle.remote_assets is None and bundle.fonts is None
    (bundle.blobs.dir_for("k") / "m").write_bytes(b"12345")
    usage = store_usage(bundle, config)
    assert (usage.backend, usage.count, usage.bytes) == ("local", 1, 5)
    health = await store_health(bundle)
    assert health.backend == "local" and health.multi_worker is False
    await bundle.aclose()


def _scraped(bundle: StoreBundle, config: Config) -> StoreUsage:
    """The usage a scrape gets once a read has finished."""
    usage = store_usage(bundle, config, max_age=60)
    assert usage is not None
    return usage


async def test_the_local_walk_is_reused_within_max_age_for_the_scraper(
    tmp_path: Path, pool: Pool, monkeypatch: pytest.MonkeyPatch
) -> None:
    """`/metrics` passes a max age, so a scrape does not walk the whole local store."""
    config, bundle = _build(tmp_path, pool, "local", RenderStoreSettings())
    now = [1000.0]
    monkeypatch.setattr(factory, "monotonic", lambda: now[0])
    (bundle.blobs.dir_for("a") / "m").write_bytes(b"12345")
    assert _scraped(bundle, config).count == 1
    (bundle.blobs.dir_for("b") / "m").write_bytes(b"1")
    now[0] += 59
    assert _scraped(bundle, config).count == 1  # the last walk
    assert store_usage(bundle, config).count == 2  # no max age: walked now
    now[0] += 61
    assert _scraped(bundle, config).bytes == 6
    await bundle.aclose()


def _usage(count: int) -> StoreUsage:
    return StoreUsage(
        backend="s3", count=count, bytes=count, max_count=0, max_total_bytes=0, by_kind={}
    )


class _CountedUsage:
    """A content store's `usage`, counting the aggregates it runs."""

    def __init__(self) -> None:
        self.reads = 0

    def usage(self) -> StoreUsage:
        self.reads += 1
        return _usage(self.reads)

    async def aclose(self) -> None:
        pass


async def test_a_content_stores_read_is_reused_within_max_age_for_the_scraper(
    tmp_path: Path, pool: Pool, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Each `/metrics` scrape ran the whole-table aggregate, whatever its max age."""
    config, bundle = _build(tmp_path, pool, "local", RenderStoreSettings())
    content = _CountedUsage()
    monkeypatch.setattr(bundle, "content", content)
    now = [1000.0]
    monkeypatch.setattr(factory, "monotonic", lambda: now[0])
    assert _scraped(bundle, config).count == 1
    now[0] += 59
    assert _scraped(bundle, config).count == 1  # the last read
    assert store_usage(bundle, config).count == 2  # no max age: read now
    now[0] += 61
    assert _scraped(bundle, config).count == 3
    assert content.reads == 3
    await bundle.aclose()


async def test_a_scrape_during_a_read_gets_the_last_value_and_starts_no_read(
    tmp_path: Path, pool: Pool, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Slow reads piled up one per scrape until they held every pooled connection."""
    config, bundle = _build(tmp_path, pool, "local", RenderStoreSettings())
    reading, release = threading.Event(), threading.Event()
    reads = [0]

    def slow_read(_bundle: object, _config: Config) -> StoreUsage:
        reads[0] += 1
        reading.set()
        assert release.wait(10)
        return _usage(reads[0])

    now = [1000.0]
    monkeypatch.setattr(factory, "monotonic", lambda: now[0])
    bundle.last_usage = (now[0], _usage(0))
    now[0] += 61  # the last value is stale
    monkeypatch.setattr(factory, "_read_usage", slow_read)
    first = threading.Thread(target=store_usage, args=(bundle, config), kwargs={"max_age": 60})
    first.start()
    assert reading.wait(10)
    assert _scraped(bundle, config).count == 0  # the last value, at once
    assert reads[0] == 1
    release.set()
    first.join(10)
    assert _scraped(bundle, config).count == 1  # the finished read
    assert reads[0] == 1
    await bundle.aclose()


async def test_a_scrape_during_the_first_read_gets_no_value_and_starts_no_read(
    tmp_path: Path, pool: Pool, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A scrape that waits for the first read holds an executor thread until it ends."""
    config, bundle = _build(tmp_path, pool, "local", RenderStoreSettings())
    reading, release = threading.Event(), threading.Event()
    reads = [0]

    def slow_read(_bundle: object, _config: Config) -> StoreUsage:
        reads[0] += 1
        reading.set()
        assert release.wait(10)
        return _usage(reads[0])

    monkeypatch.setattr(factory, "_read_usage", slow_read)
    first = threading.Thread(target=store_usage, args=(bundle, config), kwargs={"max_age": 60})
    first.start()
    assert reading.wait(10)
    assert store_usage(bundle, config, max_age=60) is None  # at once: the read is still held
    assert reads[0] == 1
    release.set()
    first.join(10)
    assert _scraped(bundle, config).count == 1  # the finished read
    assert reads[0] == 1
    await bundle.aclose()


async def test_a_piece_the_sweep_removes_mid_walk_counts_for_nothing(
    tmp_path: Path, pool: Pool, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#672 gate: the local sweep deletes pieces while `/store/usage` walks them."""
    config, bundle = _build(tmp_path, pool, "local", RenderStoreSettings())
    (bundle.blobs.dir_for("kept") / "m").write_bytes(b"12345")
    swept = bundle.blobs.dir_for("swept")
    (swept / "m").write_bytes(b"1")
    is_file = Path.is_file

    def racing(self: Path) -> bool:
        found = is_file(self)
        if found and self == swept / "m":
            self.unlink()  # found, then gone before its stat
        return found

    monkeypatch.setattr(Path, "is_file", racing)
    usage = store_usage(bundle, config)
    assert (usage.count, usage.bytes) == (2, 5)
    await bundle.aclose()


async def test_bambuddy_puts_a_cache_in_front_of_the_remote(tmp_path: Path, pool: Pool) -> None:
    config, bundle = _build(tmp_path, pool, "bambuddy")
    assert isinstance(bundle.blobs, CachedBlobStore)
    assert bundle.blobs.local.root == DataPaths(tmp_path).blobs
    # The worker cache: nothing younger than an activity's budget is evicted.
    assert bundle.blobs.min_age == config.activity_timeout
    assert bundle.blobs.max_bytes == config.worker_cache_max_bytes
    assert bundle.content is not None and bundle.content.name == "bambuddy"
    assert (await store_health(bundle)).multi_worker is True
    await bundle.aclose()


async def test_s3_builds_the_content_bundle(tmp_path: Path, pool: Pool) -> None:
    _, bundle = _build(tmp_path, pool, "s3", S3_READY)
    assert bundle.backend == "s3" and isinstance(bundle.blobs, CachedBlobStore)
    assert isinstance(bundle.remote, S3ContentBackend) and bundle.snapshots is not None
    assert bundle.content is not None and bundle.content.name == "s3"
    assert (await store_health(bundle)).multi_worker is True
    await bundle.aclose()


async def test_the_blob_spool_is_on_the_data_volume_unless_a_spool_dir_is_set(
    tmp_path: Path, pool: Pool
) -> None:
    """#7316: a hit's private copy is spooled under the data volume's cache (an NFS
    share in prod) by default, and under ``SCADBUDDY_SPOOL_DIR`` (an emptyDir) when set."""
    _, default = _build(tmp_path, pool, "s3", S3_READY)
    assert default.content is not None
    assert default.content.spool == tmp_path / "cache" / "blob-spool"
    await default.aclose()
    node = tmp_path / "node"
    _, moved = _build(tmp_path, pool, "s3", S3_READY, Config(data_dir=tmp_path, spool_dir=node))
    assert moved.content is not None and moved.content.spool == node / "blob-spool"
    await moved.aclose()


async def test_the_download_cache_carries_the_spool_root_every_library_read_uses(
    tmp_path: Path, pool: Pool
) -> None:
    """#7316 review: the spool root is resolved once, here, so no library-read caller
    passes it (or forgets to)."""
    downloads_dir = tmp_path / "d"
    _, default = _build(tmp_path, pool, "s3", S3_READY, downloads_dir=downloads_dir)
    assert default.downloads is not None and default.downloads.spool == tmp_path / "cache"
    await default.aclose()
    node = tmp_path / "node"
    config = Config(data_dir=tmp_path, spool_dir=node)
    _, moved = _build(tmp_path, pool, "s3", S3_READY, config, downloads_dir=downloads_dir)
    assert moved.downloads is not None and moved.downloads.spool == node
    await moved.aclose()


async def test_a_download_cache_is_shared_unless_the_caller_says_it_is_private(
    tmp_path: Path, pool: Pool
) -> None:
    _, shared = _build(tmp_path, pool, "s3", S3_READY, downloads_dir=tmp_path / "d")
    assert shared.downloads is not None and not shared.downloads.private
    await shared.aclose()
    _, private = _build(
        tmp_path, pool, "s3", S3_READY, downloads_dir=tmp_path / "d", downloads_private=True
    )
    assert private.downloads is not None and private.downloads.private
    await private.aclose()


async def test_the_piece_cache_is_on_the_data_volume_unless_a_blob_cache_dir_is_set(
    tmp_path: Path, pool: Pool
) -> None:
    """#7318: on a remote store, ``<data>/blobs`` is only a cache (S3 is the record), so
    ``SCADBUDDY_BLOB_CACHE_DIR`` can move it onto a node-local emptyDir."""
    _, default = _build(tmp_path, pool, "s3", S3_READY)
    assert isinstance(default.blobs, CachedBlobStore)
    assert default.blobs.root == tmp_path / "blobs"
    await default.aclose()
    node = tmp_path / "node"
    _, moved = _build(
        tmp_path, pool, "s3", S3_READY, Config(data_dir=tmp_path, blob_cache_dir=node)
    )
    assert isinstance(moved.blobs, CachedBlobStore) and moved.blobs.root == node
    await moved.aclose()


def test_the_local_store_keeps_its_pieces_on_the_data_volume_whatever_the_cache_dir(
    tmp_path: Path, pool: Pool
) -> None:
    """On ``local``, ``<data>/blobs`` is the record, not a cache: the setting is ignored."""
    config = Config(data_dir=tmp_path, blob_cache_dir=tmp_path / "node")
    _, bundle = _build(tmp_path, pool, "local", RenderStoreSettings(), config)
    assert isinstance(bundle.blobs, LocalBlobStore)
    assert bundle.blobs.root == tmp_path / "blobs"


def test_s3_without_its_settings_refuses_to_start(tmp_path: Path, pool: Pool) -> None:
    with pytest.raises(StoreNotReadyError, match=re.escape(RECOVER_LOCAL_SQL)):
        _build(tmp_path, pool, "s3", RenderStoreSettings(store_backend="s3"))


def test_s3_with_an_empty_prefix_refuses_to_start(tmp_path: Path, pool: Pool) -> None:
    """The prefix is required: without one the sweep would list the whole bucket."""
    assert S3_READY.s3 is not None
    current = S3_READY.model_copy(update={"s3": S3_READY.s3.model_copy(update={"prefix": ""})})
    with pytest.raises(StoreNotReadyError, match="prefix"):
        _build(tmp_path, pool, "s3", current)


def test_build_backend_builds_the_named_backend_not_the_stored_one(
    tmp_path: Path, pool: Pool
) -> None:
    """A migration builds its target while `store_backend` still names the old one."""
    _, bundle = _build(tmp_path, pool, "local", RenderStoreSettings())
    current = S3_READY.model_copy(update={"store_backend": "local"})
    assert isinstance(build_backend("s3", current, bundle.source, pool), S3ContentBackend)
    with pytest.raises(ValueError, match="local"):
        build_backend("local", current, bundle.source, pool)


@pytest.mark.parametrize(
    ("url", "folder"), [(None, 7), ("http://bambuddy.test", None), (None, None)]
)
def test_an_unready_bambuddy_backend_is_refused(
    tmp_path: Path, pool: Pool, url: str | None, folder: int | None
) -> None:
    current = READY.model_copy(update={"bambuddy_url": url, "library_folder_id": folder})
    with pytest.raises(StoreNotReadyError) as refused:
        _build(tmp_path, pool, "bambuddy", current)
    assert RECOVER_LOCAL_SQL in str(refused.value)


def test_a_render_worker_with_no_pool_refuses_a_ready_bambuddy_store(
    tmp_path: Path, pool: Pool
) -> None:
    """A render worker builds with no pool: a ready Bambuddy store is refused (#7882)."""
    _, bundle = _build(tmp_path, pool, "local", RenderStoreSettings())
    with pytest.raises(StoreNotReadyError, match="no longer starts on"):
        build_backend("bambuddy", READY, bundle.source, None)


def test_an_env_seeded_bambuddy_backend_without_a_url_or_inbox_is_refused(
    tmp_path: Path, pool: Pool
) -> None:
    """SCADBUDDY_STORE_BACKEND=bambuddy with nothing stored: the seed is refused too."""
    seeded = Settings(
        data_dir=tmp_path,
        database_url=UNUSED_DATABASE_URL,
        temporal_address=UNUSED_TEMPORAL_ADDRESS,
        store_backend="bambuddy",
    )
    current = load_render_store_settings(pool, seeded)
    assert current.store_backend == "bambuddy"
    with pytest.raises(StoreNotReadyError) as refused:
        _build(tmp_path, pool, "bambuddy", current)
    assert RECOVER_LOCAL_SQL in str(refused.value)


def test_the_named_recovery_puts_a_stored_bambuddy_back_on_the_local_store(
    tmp_path: Path, pool: Pool
) -> None:
    defaults = Settings(
        data_dir=tmp_path,
        database_url=UNUSED_DATABASE_URL,
        temporal_address=UNUSED_TEMPORAL_ADDRESS,
    )
    with pool.connection() as conn:
        conn.execute("INSERT INTO settings (name, value) VALUES ('store_backend', '\"bambuddy\"')")
    assert load_render_store_settings(pool, defaults).store_backend == "bambuddy"
    with pool.connection() as conn:
        conn.execute(RECOVER_LOCAL_SQL)
    assert load_render_store_settings(pool, defaults).store_backend == "local"


async def test_a_failed_reload_keeps_the_last_good_settings_and_says_so(
    tmp_path: Path, pool: Pool, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A database blip must not turn `/healthz` into a 500 on the API and every worker
    (a liveness probe would restart them all): the last good settings stand, flagged."""
    _, bundle = _build(tmp_path, pool, "local", RenderStoreSettings())
    assert (await store_health(bundle)).settings_current is True

    def down(*_: object) -> RenderStoreSettings:
        raise OSError("connection refused")

    monkeypatch.setattr("scadbuddy.store.bambuddy.load_render_store_settings", down)
    bundle.source.invalidate()
    health = await store_health(bundle)
    assert health.settings_current is False and health.configured_backend == "local"
    monkeypatch.undo()
    bundle.source.invalidate()
    assert (await store_health(bundle)).settings_current is True


def test_a_worker_reads_only_the_caps_saved_in_settings(tmp_path: Path, pool: Pool) -> None:
    """#9626: the caps reach a render worker only as saved, never the API's environment,
    so a worker with none saved keeps its own (`apply_saved_caps`)."""
    defaults = Settings(
        data_dir=tmp_path,
        database_url=UNUSED_DATABASE_URL,
        temporal_address=UNUSED_TEMPORAL_ADDRESS,
        store_max_count=99,
    )
    current = load_render_store_settings(pool, defaults)
    assert (current.store_max_total_bytes, current.store_max_count) == (None, None)
    with pool.connection() as conn:
        conn.execute(
            "INSERT INTO settings (name, value) VALUES"
            " ('store_max_total_bytes', '268435456000'), ('worker_cache_max_bytes', '-1')"
        )
    current = load_render_store_settings(pool, defaults)
    assert current.store_max_total_bytes == 250 << 30
    # A refused value is none saved.
    assert current.worker_cache_max_bytes is None
