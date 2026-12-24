"""`SLICING`: the native slicer's API side (plan 2026-10-16-native-slicer-rust-worker
Task 11). Building it does no I/O, as `PRINT_LIBRARY`'s: the content store is set on the
core only after every component is built (`main.py` `lifespan`), so the transfers are
built on first use."""

from __future__ import annotations

import asyncio
import logging
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from functools import cached_property
from typing import Annotated

import psycopg
from temporalio.client import Client

from scadbuddy.api.components import component_dep
from scadbuddy.bambuddy.layout_child import ChildLayouts
from scadbuddy.bambuddy.send import use_layouts
from scadbuddy.core.components import Component, Components, Core, Key
from scadbuddy.filament.bb_sync_nudge import instance_for
from scadbuddy.filament.component import FILAMENT
from scadbuddy.filament.preset_history import PresetHistory, backfill_at_start
from scadbuddy.filament.sb_presets import (
    UNREAD_INSTANCE,
    FilamentPresetStore,
    adopt_at_start,
)
from scadbuddy.library.settings_store import SettingsStore, settings_kek
from scadbuddy.render.analyser import Analyser, use_analyser
from scadbuddy.render.file_facts import FactWorkers, use_fact_workers
from scadbuddy.render.repair import Repairer, use_repairer
from scadbuddy.render.view_child import ViewChildren, use_view_children
from scadbuddy.slicing.catalogue import slices_native, warm_catalogue
from scadbuddy.slicing.mesh_analysis import MeshAnalyses
from scadbuddy.slicing.mesh_repair import MeshRepairs
from scadbuddy.slicing.profiles import Profiles
from scadbuddy.slicing.start import NativeSliceStarter, native_slice_starter
from scadbuddy.slicing.store import NativeSliceStore
from scadbuddy.slicing.transfer import TransferPuts, Transfers
from scadbuddy.slicing.transfer_token import transfer_key
from scadbuddy.store.refs import BlobRefs
from scadbuddy.store.s3 import S3ContentBackend

#: How many layouts' children the API's process runs at a time
#: (`bambuddy/layout_child.py` `ChildLayouts`). A child peaks at about 400 MiB on the
#: measured file (that module's docstring), and prod's API container has 4Gi
#: (`kubectl -n bambuddy get deploy scadbuddy -o json`, 2026-12-13), of which the
#: process used 0.8 to 1.0 GiB that day: two children fit with room to spare, and a
#: tower check does not wait behind a printer export.
API_LAYOUTS = 2

logger = logging.getLogger(__name__)

#: Why `transfers` fails on the local store (Ruling: native slicing needs a ContentStore).
NO_CONTENT_STORE = (
    "the native slicer keeps its slices in the blob store: set store_backend to s3 or"
    " bambuddy first"
)


def configured_instance(settings: SettingsStore) -> str | None:
    """The configured Bambuddy's instance id (`instance_for`), or ``None`` with no
    Bambuddy URL. A failed read of the setting is `UNREAD_INSTANCE`, logged: the catalogue
    is not lost (#8215), and it gives the Bambuddy id only of a preset that records no
    instance, as no recorded instance matches it (#11080)."""
    try:
        url = settings.read({"bambuddy_url"})["bambuddy_url"]
    except psycopg.Error as exc:
        logger.warning(
            "own presets: bambuddy_url unread, only unrecorded Bambuddy ids given: %s",
            type(exc).__name__,
        )
        return UNREAD_INSTANCE
    return instance_for(url) if url else None


class Slicing:
    def __init__(self, core: Core, history: PresetHistory | None = None) -> None:
        self.core = core
        #: The filament presets' git repository (#9989), which the start fills.
        self.history = history
        self.store = NativeSliceStore(core.settings_store.pool)
        self.puts = TransferPuts(core.projection.pool)
        self.refs = BlobRefs(core.projection.pool)
        self._transfers: Transfers | None = None
        self._mesh_repairs: MeshRepairs | None = None
        self._mesh_analyses: MeshAnalyses | None = None

    @cached_property
    def own(self) -> FilamentPresetStore:
        """ScadBuddy's own filament and process presets (#7176, #9991); the blob store is
        asked at each read, as it is set after the components are built, and the
        configured Bambuddy at each list, so a catalogue maps only that Bambuddy's preset
        ids (#7223)."""
        settings = self.core.settings_store
        return FilamentPresetStore(
            settings.pool, lambda: self.core.store.blobs, lambda: configured_instance(settings)
        )

    @cached_property
    def profiles(self) -> Profiles | None:
        """The image's tree, with ScadBuddy's own filament and process presets (#7176,
        #9991). No Bambuddy local preset is read (#7244)."""
        return Profiles.installed(self.core.settings.slicer_profiles_dir, own=self.own)

    @cached_property
    def starter(self) -> NativeSliceStarter | None:
        return native_slice_starter(self.core.settings, self.profiles)

    def transfers(self) -> Transfers:
        """`RuntimeError` without a content store (``store_backend`` local)."""
        if self._transfers is None:
            content = self.core.store.content
            if content is None:
                raise RuntimeError(NO_CONTENT_STORE)
            kek = settings_kek(self.core.settings.secret_key_file)
            self._transfers = Transfers(
                content,
                self.puts,
                internal_base_url=self.core.settings.api_internal_url,
                secret=None if kek is None else transfer_key(kek),
            )
        return self._transfers

    def mesh_repairs(self) -> MeshRepairs:
        """The mesh repairs on the render worker (#10190). `RuntimeError` without a
        content store, as `transfers`; the repair then runs in the caller's process."""
        if self._mesh_repairs is None:
            content = self.core.store.content
            if content is None:
                raise RuntimeError(NO_CONTENT_STORE)
            self._mesh_repairs = MeshRepairs(
                content,
                self.transfers,
                self.temporal,
                self.core.settings.temporal_task_queue_render,
            )
        return self._mesh_repairs

    def analyser(self) -> Analyser | None:
        """`render/analyser.py` `AnalyserSource` for the API's process (#10194): the
        mesh analyses on the render worker, or ``None`` (a caller analyses in this
        process) where the repair runs in this process too (:meth:`repairer`), and on a
        store that is not S3. The worker only reads the file, by the URL
        `slicing/transfer.py` `Transfers.mint_get` gives: on S3 a presigned URL of the
        store, which a render pod reaches; on another store the internal blob route,
        which it does not (#10217)."""
        content = self.core.store.content
        if content is None or not isinstance(content.backend, S3ContentBackend):
            return None
        if self.repairer() is None:
            return None
        if self._mesh_analyses is None:
            self._mesh_analyses = MeshAnalyses(
                content,
                self.transfers,
                self.temporal,
                self.core.settings.temporal_task_queue_render,
            )
        return self._mesh_analyses

    def repairer(self) -> Repairer | None:
        """`render/repair.py` `RepairerSource` for the API's process: the repairs on the
        render worker, or ``None`` (the repair runs in this process) on a deployment
        with no content store, no internal URL or no key to sign a transfer with."""
        try:
            repairs = self.mesh_repairs()
            self.transfers().require_internal()
        except RuntimeError:
            return None
        return repairs.repaired

    def temporal(self) -> Client:
        """The API's client, the one print runs start on."""
        return self.core.print_runs.client


SLICING: Key[Slicing] = Key("slicing")


def _build(core: Core, components: Components) -> Slicing:
    return Slicing(core, components.get(FILAMENT).history)


@asynccontextmanager
async def _run(slicing: Slicing) -> AsyncIterator[None]:
    """Build the image's preset catalogue in the background while the app runs, so the
    first native print dialog does not wait on it (#3818 tier A); the start never does.
    Only with ``slicer_backend`` ``native`` at start (#4348): a later switch builds it on
    the first dialog that needs it.

    Beside it, while a spool or type binding still names a Bambuddy local preset, those
    presets become ScadBuddy's own (`filament/sb_presets.py` `adopt_at_start`, #7244),
    whatever ``filament_sync.presets`` says: the slicer reads no Bambuddy local preset any
    more. And the filament presets' git repository is made, and every version that has no
    commit yet is committed (`filament/preset_history.py` `backfill_at_start`, #9989). None
    of it holds up or fails the start."""
    adopting = asyncio.create_task(
        adopt_at_start(
            slicing.core.settings_store.pool,
            lambda: slicing.core.store.blobs,
            slicing.core.settings_store.load,
            history=slicing.history,
        ),
        name="adopt bound Bambuddy presets",
    )
    backfilling = (
        None
        if slicing.history is None
        else asyncio.create_task(
            backfill_at_start(
                slicing.history,
                slicing.core.settings_store.pool,
                lambda: slicing.core.store.blobs,
            ),
            name="commit filament preset versions",
        )
    )
    warming = warm_catalogue(
        slicing.profiles,
        slices_native(slicing.core.settings_store),
    )
    # This process's mesh repairs run on the render worker from here on (#10190).
    replaced = use_repairer(slicing.repairer)
    # And its mesh analyses (#10194).
    analysed = use_analyser(slicing.analyser)
    # And its layouts in child processes (#10249), where the print queue has a worker
    # of its own. A process that serves that queue itself (one process: dev and the
    # tests) lays out in threads, as its print activities do.
    settings = slicing.core.settings
    in_children = not (
        settings.temporal_worker_inprocess or settings.temporal_print_worker_inprocess
    )
    children = ChildLayouts(concurrent=API_LAYOUTS, boxes=True) if in_children else None
    laid_out = use_layouts(children) if children is not None else None
    # And reads its large files' facts in worker processes (#10293).
    fact_workers = FactWorkers() if in_children else None
    facts = use_fact_workers(fact_workers) if in_children else None
    # And its large files' previews and library measurements (#11650).
    views = ViewChildren() if in_children else None
    viewed = use_view_children(views) if in_children else None
    try:
        yield
    finally:
        if views is not None:
            use_view_children(viewed)
            views.close()
        if fact_workers is not None:
            use_fact_workers(facts)
            fact_workers.close()
        if children is not None:
            use_layouts(laid_out)
            await children.aclose()
        use_analyser(analysed)
        use_repairer(replaced)
        adopting.cancel()
        await asyncio.gather(adopting, return_exceptions=True)
        if backfilling is not None:
            backfilling.cancel()
            await asyncio.gather(backfilling, return_exceptions=True)
        if warming is not None:
            warming.cancel()
            await asyncio.gather(warming, return_exceptions=True)


COMPONENT = Component(SLICING, build=_build, run=_run)

SlicingDep = Annotated[Slicing, component_dep(SLICING)]
