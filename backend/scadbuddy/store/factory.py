"""Which store a process runs on, built once at start (spec 2026-09-27 §6.2)."""

from __future__ import annotations

import logging
import threading
from collections.abc import Callable
from dataclasses import dataclass, field
from functools import partial
from pathlib import Path
from time import monotonic
from typing import TYPE_CHECKING, overload

from pydantic import BaseModel

from scadbuddy.core.config import Config, StoreBackend
from scadbuddy.core.paths import DataPaths
from scadbuddy.library.fonts import FontService
from scadbuddy.library.history import ModelHistory
from scadbuddy.library.settings_store import RenderStoreSettings
from scadbuddy.store import BlobStore
from scadbuddy.store.api_uploads import ApiUploads
from scadbuddy.store.assets import RemoteAssets
from scadbuddy.store.backends import RECOVER_LOCAL_SQL as RECOVER_LOCAL_SQL
from scadbuddy.store.backends import RemoteBackend, build_backend
from scadbuddy.store.bambuddy import StoreSettingsSource
from scadbuddy.store.cache import CachedBlobStore
from scadbuddy.store.content import ContentStore, StoreUsage
from scadbuddy.store.download_cache import DownloadCache
from scadbuddy.store.fonts import FontMirror
from scadbuddy.store.index import IndexesBlobs, Pool
from scadbuddy.store.local import LocalBlobStore
from scadbuddy.store.locks import KeyLocks
from scadbuddy.store.s3 import S3ContentBackend
from scadbuddy.store.snapshots import SnapshotStore

if TYPE_CHECKING:
    from scadbuddy.core.metrics import Metrics

logger = logging.getLogger(__name__)


@dataclass
class StoreBundle:
    backend: StoreBackend
    blobs: BlobStore
    content: ContentStore | None
    snapshots: SnapshotStore | None
    remote_assets: RemoteAssets | None
    fonts: FontMirror | None
    source: StoreSettingsSource
    remote: RemoteBackend | None = None
    #: #2788: whole Bambuddy downloads by sha256, when this process keeps them.
    downloads: DownloadCache | None = None
    #: The last usage read, `(monotonic time, usage)`, for `store_usage`'s max age.
    last_usage: tuple[float, StoreUsage] | None = field(default=None, repr=False)
    #: Held while `store_usage` reads, so a process runs one read at a time.
    usage_lock: threading.Lock = field(default_factory=threading.Lock, repr=False)

    async def aclose(self) -> None:
        if self.snapshots is not None:
            await self.snapshots.aclose()
        if self.content is not None:
            await self.content.aclose()
        if self.remote is not None:
            await self.remote.aclose()


def blob_spool(config: Config, paths: DataPaths) -> Path:
    """Where a content store makes its temporary files: under ``SCADBUDDY_SPOOL_DIR``
    when set (node-local on prod), else the data volume's ``cache/``."""
    return (config.spool_dir or paths.cache) / "blob-spool"


def build_store(
    *,
    backend: StoreBackend,
    current: RenderStoreSettings,
    config: Config,
    paths: DataPaths,
    pool: Pool | None,
    index: IndexesBlobs,
    source: StoreSettingsSource,
    history: ModelHistory | None,
    fonts: FontService,
    metrics: Metrics | None,
    downloads_dir: Path | None = None,
    downloads_private: bool = False,
    drop_asset_copy: Callable[[str], bool] | None = None,
    uploads: ApiUploads | None = None,
) -> StoreBundle:
    """``downloads_dir`` is where this process keeps whole Bambuddy downloads (#2788),
    None for none: the API passes its default, a worker only one it is set (README).
    ``downloads_private`` says that directory is this process's alone (#7316), so a hit
    is read in place; only the API passes it, never a worker, which runs template code.
    The spool root (``config.spool_dir``, default the data volume's ``cache/``) is
    resolved here once, onto the download cache and the content store: a hit's private
    copy, every library read and every body spooled to `ContentStore.spool` (internal
    PUTs, slice bodies, thumbnail and archive copies, a library upload's body) go under
    it, and no caller passes it.
    ``index`` is the blob index: the API's `BlobIndex` on ``pool``, the render worker's
    `crud/render.py` `RemoteBlobIndex` (#5298).
    ``drop_asset_copy`` drops an upload's unreadable copy: the render worker's
    `RemoteAssetRows.drop_copy`, None on the API (`RemoteAssets`). ``pool`` is None on the
    render worker, which holds no database. The piece cache of a remote store is under
    ``config.blob_cache_dir`` when set (#7318), else the data volume's ``blobs/``, which on
    ``local`` is the store itself and never moves. ``uploads`` is the render worker's
    upload through core's area blobs (#8584, `build_backend`), None on the API."""
    local = LocalBlobStore(paths.blobs)
    spool_root = config.spool_dir or paths.cache
    downloads = (
        DownloadCache(
            downloads_dir,
            max_bytes=config.download_cache_max_bytes,
            min_age=config.activity_timeout,
            private=downloads_private,
            spool=spool_root,
        )
        if downloads_dir is not None and config.download_cache_max_bytes > 0
        else None
    )
    if backend == "local":
        return StoreBundle("local", local, None, None, None, None, source, downloads=downloads)
    remote = build_backend(backend, current, source, pool, index, uploads)
    content = ContentStore(
        remote,
        index,
        max_total_bytes=config.store_max_total_bytes,
        max_count=config.store_max_count,
        metrics=metrics,
        downloads=downloads,
        spool=blob_spool(config, paths),
    )
    # #7318: on a remote store the pieces here are a cache (the backend is the record),
    # so `SCADBUDDY_BLOB_CACHE_DIR` may put them on a node-local volume.
    cache_root = config.blob_cache_dir or paths.blobs
    blobs = CachedBlobStore(
        LocalBlobStore(cache_root),
        content,
        max_bytes=config.worker_cache_max_bytes,
        min_age=config.activity_timeout,
        metrics=metrics,
    )
    if isinstance(remote, S3ContentBackend):
        source.on_change(partial(_rekey, remote))
    locks = KeyLocks()
    return StoreBundle(
        backend,
        blobs,
        content,
        SnapshotStore(content, paths, history, locks=locks),
        RemoteAssets(content, drop_copy=drop_asset_copy),
        FontMirror(content, fonts, locks=locks),
        source,
        remote,
        downloads=downloads,
    )


async def _rekey(remote: S3ContentBackend, current: RenderStoreSettings) -> None:
    """A saved S3 change, from the next request on (#9626). A new bucket or prefix is
    not taken: it names where every indexed object is, so it needs a restart."""
    if current.s3 is not None and not await remote.rekey(current.s3):
        logger.warning("the S3 bucket or prefix changed in Settings; it applies on restart")


def apply_saved_caps(bundle: StoreBundle, config: Config, current: RenderStoreSettings) -> None:
    """The caps saved in Settings, else ``config``'s (this process's environment), on a
    render worker's store (#9626). The API's are its settings in effect (`api/runtime.py`)."""
    if bundle.content is not None:
        bundle.content.max_total_bytes = _saved_or(
            current.store_max_total_bytes, config.store_max_total_bytes
        )
        bundle.content.max_count = _saved_or(current.store_max_count, config.store_max_count)
    if isinstance(bundle.blobs, CachedBlobStore):
        bundle.blobs.max_bytes = _saved_or(
            current.worker_cache_max_bytes, config.worker_cache_max_bytes
        )


def _saved_or(saved: int | None, own: int) -> int:
    return own if saved is None else saved


@overload
def store_usage(bundle: StoreBundle, config: Config) -> StoreUsage: ...


@overload
def store_usage(bundle: StoreBundle, config: Config, *, max_age: float) -> StoreUsage | None: ...


def store_usage(bundle: StoreBundle, config: Config, *, max_age: float = 0) -> StoreUsage | None:
    """The store's totals: an aggregate over every index row for a content store, a walk
    of the tree for the local backend. A caller that asks often (the `/metrics` scrape)
    passes `max_age` to reuse a read that recent. A process runs one read at a time; a
    caller with `max_age` that finds a read in progress gets the last value at once, or
    None when no read has finished, so a slow read does not hold a thread per scrape. A
    caller without `max_age` waits its turn and reads."""
    if max_age:
        last = bundle.last_usage
        if last is not None and monotonic() - last[0] < max_age:
            return last[1]
        if not bundle.usage_lock.acquire(blocking=False):
            return None if last is None else last[1]
        last = bundle.last_usage
        if last is not None and monotonic() - last[0] < max_age:
            bundle.usage_lock.release()
            return last[1]
    else:
        bundle.usage_lock.acquire()
    try:
        usage = _read_usage(bundle, config)
        bundle.last_usage = (monotonic(), usage)
        return usage
    finally:
        bundle.usage_lock.release()


def _read_usage(bundle: StoreBundle, config: Config) -> StoreUsage:
    if bundle.content is not None:
        return bundle.content.usage()
    blobs = bundle.blobs
    assert isinstance(blobs, LocalBlobStore)
    keys = blobs.keys()  # a list of blob keys, not a dict view
    total = sum(_tree_bytes(blobs.root / key) for key in keys)
    return StoreUsage(
        backend="local",
        count=len(keys),
        bytes=total,
        max_count=config.store_max_count,
        max_total_bytes=config.store_max_total_bytes,
        by_kind={"piece": total},
    )


class StoreHealth(BaseModel):
    #: The backend this process runs on (read at start).
    backend: StoreBackend
    #: The backend stored in Settings; differs from `backend` until a restart.
    configured_backend: StoreBackend
    #: The render worker Deployment may run more than one replica (spec §3.1).
    multi_worker: bool
    #: False while the stored settings cannot be re-read: the fields above are then
    #: the last good ones, and the API's `/healthz` says `degraded`.
    settings_current: bool


async def store_health(bundle: StoreBundle, *, wait: bool = True) -> StoreHealth:
    """The store as this process runs it. With `wait` false (the API's `/healthz`, #6354)
    it answers from the settings last read and never waits for a read, unless none has
    been read yet."""
    current = None if wait else bundle.source.known()
    if current is None:
        current = await bundle.source.current()
    return StoreHealth(
        backend=bundle.backend,
        configured_backend=current.store_backend,
        multi_worker=bundle.backend != "local",
        settings_current=bundle.source.fresh,
    )


def _tree_bytes(root: Path) -> int:
    """The bytes under ``root``. The local sweep may remove a piece mid-walk: what is
    gone by the time it is read counts for nothing, rather than failing the caller."""
    total = 0
    try:
        for path in root.rglob("*"):
            try:
                if path.is_file():
                    total += path.stat().st_size
            except FileNotFoundError:
                continue
    except FileNotFoundError:
        pass
    return total
