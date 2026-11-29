"""Every deployed build's hashed frontend assets, kept in the blob store (#8684).

During a rollout old and new API pods (and storefront edge pods) serve behind one
Service, so a page of one build asks a pod of the other for its lazy chunks, which that
pod's image does not hold. This is the "skew" a host such as Vercel handles with skew
protection and Netlify with its kept deploys: the files of each recent build stay
fetchable from every server. Here each API start packs its build's ``assets/`` into one
blob (`KIND`, key ``frontend-assets-<build id>``) whose index row lists the build's files
and the storefront entry's closure (`storefront/static.py` `closure`). A pod that lacks a
file finds the build that has it, unpacks that build's blob once into its cache and
serves the file from there. The storefront edge, which holds no store, asks the API
(`api/crud_storefront.py` ``…/storefront/assets/{name}``), which answers only files of a
build's storefront closure.

A start removes a build blob that no start has touched for `RETENTION`, unless it is one
of the `KEEP_NEWEST` builds touched last: a build whose pods ran long without a restart
is still in the store when the next build's first pod publishes.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import shutil
import tempfile
import time
from collections.abc import Callable
from dataclasses import dataclass
from datetime import timedelta
from pathlib import Path
from typing import Final

from scadbuddy.api.static import ASSET_NAME
from scadbuddy.store.archive import staged_pack, unpack_dir
from scadbuddy.store.content import ContentStore
from scadbuddy.store.content_models import BlobKind, BlobMissingError, BlobScope, BlobStat
from scadbuddy.storefront.static import ENTRY as STOREFRONT_ENTRY
from scadbuddy.storefront.static import closure

logger = logging.getLogger(__name__)

KIND: Final[BlobKind] = "frontend"
#: Where a pod unpacks another build's blob, under the data volume's ``cache/``.
FRONTEND_CACHE_DIRNAME: Final = "frontend-assets"
KEY_PREFIX: Final = "frontend-assets-"
#: How long a build's blob stays after the last start of a pod that runs it, once it is
#: not one of the `KEEP_NEWEST` builds touched last. A build's own pods serve its files
#: from the image, so it has to outlast only the rollout that replaces it and the tabs
#: still open on it; a tab's next failed chunk reloads it. A start is the only touch, so
#: a build that ran longer than this without a restart is kept by `KEEP_NEWEST` instead.
RETENTION: Final = timedelta(days=30)
#: How many builds, the last touched first, a start never removes, whatever their age:
#: the build a rollout replaces is always one of them.
KEEP_NEWEST: Final = 5
#: The bundle's assets directory and the Vite manifest the storefront closure is read from.
ASSETS_DIR: Final = "assets"
MANIFEST: Final = Path(".vite") / "manifest.json"
#: The least time between two reads of the build list. A pod reads the list again when it
#: gets an asset name that none of its known builds has, so a build that another pod
#: published after the last read is found within this time (#8817). The floor is short
#: because the read is one small index query (`RETENTION` and `KEEP_NEWEST` keep few
#: rows). It is still a floor: a stream of guessed names costs a pod at most one read per
#: floor, not one per request.
LIST_EVERY_S: Final = 1.0


@dataclass(frozen=True)
class Build:
    """One build's assets: its key, every file and the storefront closure, by name."""

    key: str
    files: frozenset[str]
    storefront: frozenset[str]


def build_of(bundle: Path) -> Build | None:
    """``bundle``'s build, or None when it has no assets. Its id is the hash of its
    files' names, which are their contents' hashes."""
    assets = bundle / ASSETS_DIR
    if not assets.is_dir():
        return None
    files = sorted(
        path.name for path in assets.iterdir() if path.is_file() and ASSET_NAME.match(path.name)
    )
    if not files:
        return None
    try:
        manifest = json.loads((bundle / MANIFEST).read_text("utf-8"))
    except (OSError, ValueError):
        manifest = {}
    names = closure(manifest, STOREFRONT_ENTRY) if isinstance(manifest, dict) else set()
    digest = hashlib.sha256("\n".join(files).encode()).hexdigest()[:32]
    return Build(f"{KEY_PREFIX}{digest}", frozenset(files), frozenset(names & set(files)))


async def publish(bundle: Path, content: ContentStore, *, stage_dir: Path | None = None) -> None:
    """Keep ``bundle``'s assets in the store for the other builds' pods, then remove the
    builds no start has touched for `RETENTION`, but never the `KEEP_NEWEST` touched
    last. Replicas may run it at once: a second
    put of the same build stores the same bytes under the same key.

    The pack is staged in ``stage_dir`` (made if missing; the API passes its cache), not
    beside the image's bundle, which the pod's user may not be able to write; with none,
    in the system's temporary directory.

    A failure is logged, never raised: the shared copy helps the other pods, and this pod
    still serves its own build without it.
    """
    try:
        build = build_of(bundle)
        if build is None:
            return
        stat = await asyncio.to_thread(content.index.get, build.key)
        if stat is not None and stat.ref.backend == content.name:
            await content.touch(build.key)
        else:
            if stage_dir is not None:
                await asyncio.to_thread(stage_dir.mkdir, parents=True, exist_ok=True)
            where = stage_dir if stage_dir is not None else Path(tempfile.gettempdir())
            async with staged_pack(bundle / ASSETS_DIR, stage_dir=where) as data:
                await content.put(
                    KIND,
                    data,
                    name=f"{build.key}.zip",
                    scope=BlobScope(),
                    key=build.key,
                    meta={"files": sorted(build.files), "storefront": sorted(build.storefront)},
                )
        cutoff = await asyncio.to_thread(content.index.now) - RETENTION
        stats = await asyncio.to_thread(content.index.stats, [KIND], backend=content.name)
        stats.sort(key=lambda stat: stat.touched_at, reverse=True)
        for old in stats[KEEP_NEWEST:]:
            if old.key != build.key and old.touched_at < cutoff:
                await content.delete_if_stale(old.key, cutoff)
    except Exception:
        logger.warning(
            "could not keep this build's assets in the store for the other pods", exc_info=True
        )


def _build_of_stat(stat: BlobStat) -> Build | None:
    files, storefront = stat.meta.get("files"), stat.meta.get("storefront")
    if not stat.key.startswith(KEY_PREFIX) or not isinstance(files, list):
        return None
    shown = storefront if isinstance(storefront, list) else []
    return Build(stat.key, frozenset(map(str, files)), frozenset(map(str, shown)))


class SharedAssets:
    """The assets of the builds in the store, for the pod whose own build is ``bundle``.

    `attach` gives it the store once the API's lifespan has one; before that, and with
    none, it finds only this pod's own files. Each other build's blob is unpacked once
    into ``cache_dir/<key>`` (on the API's data volume, which the replicas share)."""

    def __init__(
        self, bundle: Path, cache_dir: Path, *, clock: Callable[[], float] = time.monotonic
    ) -> None:
        self.bundle = bundle
        self.cache_dir = cache_dir
        self._clock = clock
        self.own = build_of(bundle)
        self._content: ContentStore | None = None
        self._builds: dict[str, Build] = {}
        self._stats: dict[str, BlobStat] = {}
        self._listed_at = float("-inf")
        self._list_lock = asyncio.Lock()
        self._unpacking: dict[str, asyncio.Lock] = {}

    def attach(self, content: ContentStore) -> None:
        self._content = content

    async def prune_cache(self) -> None:
        """Remove the unpacked builds the store no longer holds (`publish` removed them)."""
        if self._content is None or not self.cache_dir.is_dir():
            return
        self._listed_at = float("-inf")
        if not await self._list():
            return
        try:
            entries = await asyncio.to_thread(lambda: list(self.cache_dir.iterdir()))
        except OSError:
            logger.warning("could not read the unpacked frontend builds", exc_info=True)
            return
        for entry in entries:
            if entry.name.startswith(KEY_PREFIX) and entry.name not in self._builds:
                await asyncio.to_thread(shutil.rmtree, entry, True)

    async def path(self, name: str, *, storefront: bool = False) -> Path | None:
        """The file ``assets/<name>`` of this build or another, or None. With
        ``storefront``, only a file of a build's storefront closure."""
        if not ASSET_NAME.match(name):
            return None
        own = self.own
        if own is not None and name in (own.storefront if storefront else own.files):
            return self.bundle / ASSETS_DIR / name
        build = self._find(name, storefront) or (
            self._find(name, storefront) if await self._list() else None
        )
        if build is None:
            return None
        directory = await self._unpacked(build)
        if directory is None:
            return None
        file = directory / name
        return file if file.is_file() else None

    def _find(self, name: str, storefront: bool) -> Build | None:
        for build in self._builds.values():
            if name in (build.storefront if storefront else build.files):
                return build
        return None

    async def _list(self) -> bool:
        """Read the build list again unless it was read within `LIST_EVERY_S`: a name no
        build has (a scanner's guess) costs one read per interval, not one per request."""
        content = self._content
        if content is None:
            return False
        async with self._list_lock:
            if self._clock() - self._listed_at < LIST_EVERY_S:
                return False
            self._listed_at = self._clock()
            try:
                stats = await asyncio.to_thread(content.index.stats, [KIND], backend=content.name)
            except Exception:
                logger.warning("could not list the stored frontend builds", exc_info=True)
                return False
            builds = {stat.key: build for stat in stats if (build := _build_of_stat(stat))}
            self._builds = builds
            self._stats = {stat.key: stat for stat in stats if stat.key in builds}
            return True

    async def _unpacked(self, build: Build) -> Path | None:
        """``build``'s files, unpacked into the cache. A blob gone from the store (another
        pod's `publish` removed it) is dropped from the list, which is read again (at most
        once per `LIST_EVERY_S`); a build still listed there with another blob is read
        from that one."""
        directory = self.cache_dir / build.key
        if directory.is_dir():
            return directory
        content = self._content
        if content is None:
            return None
        async with self._unpacking.setdefault(build.key, asyncio.Lock()):
            if directory.is_dir():
                return directory
            tried = None
            while (stat := self._stats.get(build.key)) is not None and stat.ref != tried:
                tried = stat.ref
                try:
                    data = await content.read(stat.ref)
                    await asyncio.to_thread(unpack_dir, data, directory, sha256=stat.ref.sha256)
                    return directory
                except BlobMissingError:
                    logger.info(
                        "a stored frontend build's blob is gone; reading the list again",
                        extra={"key": build.key},
                        exc_info=True,
                    )
                    self._builds.pop(build.key, None)
                    self._stats.pop(build.key, None)
                    if not await self._list():
                        return None
                except Exception:
                    logger.warning(
                        "could not read a stored frontend build",
                        extra={"key": build.key},
                        exc_info=True,
                    )
                    return None
            return None
