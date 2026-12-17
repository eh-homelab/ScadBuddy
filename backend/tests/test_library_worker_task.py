"""The API's library worker task (#1054): like the print worker's (review #1061 1a), a
worker that fails while it runs is reported at once and started again."""

from __future__ import annotations

import asyncio
import contextlib
import logging
import threading
import time
from collections.abc import AsyncIterator, Awaitable, Callable
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from typing import Any, cast

import pytest
from temporalio.service import RPCError, RPCStatusCode
from temporalio.testing import ActivityEnvironment

from scadbuddy import main
from scadbuddy.batches.store import Pruned
from scadbuddy.core.problems import ApiError
from scadbuddy.library.settings_store import StoredSettings
from scadbuddy.orders.storefront.visitors import VisitorStore
from scadbuddy.workflows.housekeeping import (
    GIT_SWEEP,
    LIBRARY_SWEEP,
    LOST_SLICES_SWEEP,
    MESH_CHECKS_SWEEP,
    PREVIEWS_SWEEP,
    PRINTER_WATCHES_SWEEP,
    PRUNE_SWEEPS,
    SWEEPS,
    ScheduleStuckError,
)
from tests.test_library_versioning import _library_state, _Nudges, no_prune_schedule
from tests.test_print_worker_task import StubWorker


@pytest.fixture(autouse=True)
def _routed_at_once(monkeypatch: pytest.MonkeyPatch) -> None:
    """These states have no Temporal: the build counts as routed at once (#4090)."""

    async def routed(client: object, build_id: str, queue: str, done: asyncio.Event) -> None:
        done.set()

    monkeypatch.setattr(main, "_make_library_current", routed)


async def test_a_library_worker_that_fails_while_running_is_started_again(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    second = asyncio.Event()
    built: list[StubWorker] = []

    runners: list[Any] = []

    def build(*args: Any, **kwargs: Any) -> StubWorker:
        runners.append(kwargs.get("workflow_runner"))
        built.append(StubWorker(False, second if built else asyncio.Event(), fail_after=not built))
        return built[-1]

    async def no_schedules(*args: Any, **kwargs: Any) -> bool:
        return False

    monkeypatch.setattr(main, "library_worker", build)
    monkeypatch.setattr(main, "PRINT_WORKER_RECONNECT", 0.01)
    monkeypatch.setattr(main, "ensure_prune_schedule", no_prune_schedule)
    monkeypatch.setattr(main, "ensure_sweeps_schedule", no_schedules)
    monkeypatch.setattr(main, "_housekeeping_activities", lambda state: [])

    async def no_triggers() -> None:
        pass

    monkeypatch.setattr(main, "_flow_triggers", lambda *args: ([], no_triggers))
    state = SimpleNamespace(
        settings=SimpleNamespace(
            temporal_task_queue_library="library",
            temporal_task_queue_bambuddy="bambuddy",
            revision="test",
            spool_overlay_refresh_seconds=0,
        ),
        temporal=object(),
        config=SimpleNamespace(asset_sweep_interval=0),
        previews=None,
        components=SimpleNamespace(get=lambda key: SimpleNamespace(store=None, kinds={})),
        settings_store=None,
        filament_sync=_Nudges(),
    )
    stop = asyncio.Event()
    with caplog.at_level(logging.ERROR, logger="scadbuddy.main"):
        task = asyncio.create_task(main._run_library_worker(state, stop))  # type: ignore[arg-type]
        await asyncio.wait_for(second.wait(), 5)
        stop.set()
        await asyncio.wait_for(task, 5)
    assert len(built) == 2
    assert built[1].stopped.is_set()
    assert "the library worker failed" in caplog.text
    # The app's sandbox, as every worker's (#2014).
    assert all("opentelemetry" in runner.restrictions.passthrough_modules for runner in runners)


async def test_the_library_worker_is_built_off_the_event_loop(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """#7359: `Worker(...)` checks each workflow by running it in the sandbox, which
    imports its modules; on an API pod that had just started that held the loop 2 s."""
    entered = asyncio.Event()
    built_on: list[int] = []

    def build(*args: Any, **kwargs: Any) -> StubWorker:
        built_on.append(threading.get_ident())
        return StubWorker(False, entered)

    async def no_schedules(*args: Any, **kwargs: Any) -> bool:
        return False

    async def no_triggers() -> None:
        pass

    monkeypatch.setattr(main, "library_worker", build)
    monkeypatch.setattr(main, "ensure_prune_schedule", no_prune_schedule)
    monkeypatch.setattr(main, "ensure_sweeps_schedule", no_schedules)
    monkeypatch.setattr(main, "_housekeeping_activities", lambda state: [])
    monkeypatch.setattr(main, "_flow_triggers", lambda *args: ([], no_triggers))
    stop = asyncio.Event()
    task = asyncio.create_task(main._run_library_worker(_library_state("abc123"), stop))  # type: ignore[arg-type]
    await asyncio.wait_for(entered.wait(), 5)
    stop.set()
    await asyncio.wait_for(task, 5)
    assert built_on
    assert threading.get_ident() not in built_on


async def test_a_library_worker_still_connecting_stops_at_once(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    connecting = asyncio.Event()

    async def never(*args: Any, **kwargs: Any) -> Any:
        connecting.set()
        await asyncio.Event().wait()

    monkeypatch.setattr(main, "connect", never)
    state = SimpleNamespace(
        settings=SimpleNamespace(
            temporal_task_queue_library="library",
            temporal_address="unused:7233",
            temporal_namespace="default",
        ),
        temporal=None,
        config=SimpleNamespace(asset_sweep_interval=0),
    )
    stop = asyncio.Event()
    task = asyncio.create_task(main._run_library_worker(state, stop))  # type: ignore[arg-type]
    await asyncio.wait_for(connecting.wait(), 5)
    stop.set()
    await asyncio.wait_for(task, 1)


async def test_the_schedules_are_set_up_once_temporal_answers(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Review I2: a create that fails after the connect (a frontend up before its
    history service) is retried, not left to the next restart."""
    calls: list[float] = []
    previews: list[float | None] = []

    async def flaky(client: object, queue: str, interval: float, *, live: bool = False) -> bool:
        calls.append(interval)
        if len(calls) == 1:
            raise RPCError("unavailable", RPCStatusCode.UNAVAILABLE, b"")
        return False

    async def preview_schedule(
        client: object, queue: str, render_bound: float | None, *, live: bool = False
    ) -> None:
        previews.append(render_bound)

    async def spool_schedule(
        client: object, queue: str, interval: float, *, live: bool = False
    ) -> None:
        spools.append(interval)

    spools: list[float] = []
    monkeypatch.setattr(main, "ensure_prune_schedule", no_prune_schedule)
    monkeypatch.setattr(main, "ensure_sweeps_schedule", flaky)
    monkeypatch.setattr(main, "ensure_spool_schedule", spool_schedule)
    monkeypatch.setattr(main, "ensure_preview_schedule", preview_schedule)
    monkeypatch.setattr(main, "PRINT_WORKER_RECONNECT", 0.01)
    stop = asyncio.Event()
    await asyncio.wait_for(
        main._set_up_housekeeping(object(), "library", 600.0, 360.0, stop, spool_refresh=300),  # type: ignore[arg-type]
        5,
    )
    assert calls == [600.0, 600.0]
    # The spool providers' refresh (#3818), after the sweeps' Schedules.
    assert spools == [300]
    # The preview backfill's Schedule (#1054) is set up once the housekeeping ones
    # are: each set-up triggers a run, so a retry must not set it up again (final
    # review M3).
    assert previews == [360.0]


async def test_a_stuck_schedule_is_tried_again_while_the_others_are_set_up(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """#10452, reviews of 2bb3586b0 and 71b987eea: a Schedule whose own workflow does
    not answer its describe (the prune's, as on prod) does not hold the others back,
    the sweeps' included, and is tried again until it answers, so a saved change still
    reaches it. The other Schedules are set up once, while it is still stuck."""
    order: list[str] = []
    prunes: list[bool] = []
    sweeps: list[float] = []
    spools: list[float] = []
    previews: list[float | None] = []

    async def prune_stuck_twice(client: object, queue: str, *, live: bool = False) -> bool:
        prunes.append(live)
        order.append(f"prune {len(prunes)}")
        if len(prunes) <= 2:
            raise ScheduleStuckError(
                "scadbuddy-prune-library",
                RPCError("Workflow Task in failed state", RPCStatusCode.FAILED_PRECONDITION, b""),
            )
        return False

    async def sweeps_schedule(
        client: object, queue: str, interval: float, *, live: bool = False
    ) -> bool:
        sweeps.append(interval)
        order.append("sweeps")
        return True

    async def spool_schedule(
        client: object, queue: str, interval: float, *, live: bool = False
    ) -> None:
        spools.append(interval)
        order.append("spool")

    async def preview_schedule(
        client: object, queue: str, render_bound: float | None, *, live: bool = False
    ) -> None:
        previews.append(render_bound)
        order.append("preview")

    monkeypatch.setattr(main, "ensure_prune_schedule", prune_stuck_twice)
    monkeypatch.setattr(main, "ensure_sweeps_schedule", sweeps_schedule)
    monkeypatch.setattr(main, "ensure_spool_schedule", spool_schedule)
    monkeypatch.setattr(main, "ensure_preview_schedule", preview_schedule)
    monkeypatch.setattr(main, "PRINT_WORKER_RECONNECT", 0.01)
    paused = await asyncio.wait_for(
        main._set_up_housekeeping(
            object(),  # type: ignore[arg-type]
            "library",
            600.0,
            360.0,
            asyncio.Event(),
            spool_refresh=300,
            live=True,
        ),
        5,
    )
    assert prunes == [True, True, True]
    assert (sweeps, spools, previews) == ([600.0], [300], [360.0])
    # Set up in the first pass, while the prune's Schedule was stuck.
    assert order == ["prune 1", "sweeps", "spool", "preview", "prune 2", "prune 3"]
    assert paused


@pytest.mark.parametrize("paused", [True, False])
async def test_a_paused_schedule_leaves_the_uploads_backfill_to_the_boot(
    paused: bool, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Review #1095 2: the Schedule's sweep is what backfills the uploads; while an
    operator keeps it paused, the start does that instead."""
    set_up = asyncio.Event()
    backfilled: list[object] = []

    async def schedules(client: object, queue: str, interval: float, *, live: bool = False) -> bool:
        set_up.set()
        return paused

    async def backfill(assets: object, *, stop: object = None) -> int:
        backfilled.append(assets)
        return 0

    async def no_preview_schedule(
        client: object, queue: str, render_bound: float | None, *, live: bool = False
    ) -> None:
        pass

    async def no_spool_schedule(
        client: object, queue: str, interval: float, *, live: bool = False
    ) -> None:
        pass

    monkeypatch.setattr(main, "library_worker", lambda *a, **k: StubWorker(False, asyncio.Event()))
    monkeypatch.setattr(main, "ensure_prune_schedule", no_prune_schedule)
    monkeypatch.setattr(main, "ensure_sweeps_schedule", schedules)
    monkeypatch.setattr(main, "ensure_preview_schedule", no_preview_schedule)
    monkeypatch.setattr(main, "ensure_spool_schedule", no_spool_schedule)

    async def no_notify_schedule(client: object, queue: str, *, live: bool = False) -> None:
        pass

    monkeypatch.setattr(main, "ensure_sensor_notify_schedule", no_notify_schedule)
    monkeypatch.setattr(main, "_housekeeping_activities", lambda state: [])

    async def no_triggers() -> None:
        pass

    monkeypatch.setattr(main, "_flow_triggers", lambda *args: ([], no_triggers))
    state = SimpleNamespace(
        settings=SimpleNamespace(
            temporal_task_queue_library="library",
            temporal_task_queue_bambuddy="bambuddy",
            revision="test",
            spool_overlay_refresh_seconds=0,
        ),
        temporal=object(),
        config=SimpleNamespace(asset_sweep_interval=600.0),
        previews=None,
        components=SimpleNamespace(get=lambda key: SimpleNamespace(store=None, kinds={})),
        settings_store=None,
        store=SimpleNamespace(
            content=object(), remote_assets=SimpleNamespace(backfill=backfill), fonts=None
        ),
        assets=object(),
        filament_sync=_Nudges(),
    )
    stop = asyncio.Event()
    task = asyncio.create_task(main._run_library_worker(state, stop))  # type: ignore[arg-type]
    await asyncio.wait_for(set_up.wait(), 5)
    for _ in range(10):
        await asyncio.sleep(0)
    stop.set()
    await asyncio.wait_for(task, 5)
    assert backfilled == ([state.assets] if paused else [])


async def test_a_saved_change_sets_the_schedules_up_live_and_leaves_the_backfill_running(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """#9668: a save's set-up runs no Schedule it did not make (``live``), and a set-up
    that comes while the paused sweeps' uploads backfill runs neither cancels it nor
    starts it again from the beginning."""
    lives: list[bool] = []
    set_ups = asyncio.Event()
    started = asyncio.Event()
    release = asyncio.Event()
    backfills: list[str] = []

    async def schedules(client: object, queue: str, interval: float, *, live: bool = False) -> bool:
        lives.append(live)
        set_ups.set()
        return True

    async def nothing(*args: Any, **kwargs: Any) -> None:
        pass

    async def backfill(assets: object, *, stop: object = None) -> int:
        backfills.append("started")
        started.set()
        try:
            await release.wait()
        except asyncio.CancelledError:
            backfills.append("cancelled")
            raise
        backfills.append("finished")
        return 0

    async def no_triggers() -> None:
        pass

    monkeypatch.setattr(main, "library_worker", lambda *a, **k: StubWorker(False, asyncio.Event()))
    monkeypatch.setattr(main, "ensure_prune_schedule", no_prune_schedule)
    monkeypatch.setattr(main, "ensure_sweeps_schedule", schedules)
    monkeypatch.setattr(main, "ensure_preview_schedule", nothing)
    monkeypatch.setattr(main, "ensure_spool_schedule", nothing)
    monkeypatch.setattr(main, "ensure_sensor_notify_schedule", nothing)
    monkeypatch.setattr(main, "_housekeeping_activities", lambda state: [])
    monkeypatch.setattr(main, "_flow_triggers", lambda *args: ([], no_triggers))
    state = SimpleNamespace(
        settings=SimpleNamespace(
            temporal_task_queue_library="library",
            temporal_task_queue_bambuddy="bambuddy",
            revision="test",
            spool_overlay_refresh_seconds=0,
        ),
        temporal=object(),
        config=SimpleNamespace(asset_sweep_interval=600.0),
        previews=None,
        components=SimpleNamespace(get=lambda key: SimpleNamespace(store=None, kinds={})),
        settings_store=None,
        store=SimpleNamespace(
            content=object(), remote_assets=SimpleNamespace(backfill=backfill), fonts=None
        ),
        assets=object(),
        filament_sync=_Nudges(),
        reschedule=None,
    )
    stop = asyncio.Event()
    task = asyncio.create_task(main._run_library_worker(state, stop))  # type: ignore[arg-type]
    try:
        await asyncio.wait_for(started.wait(), 5)
        for count in (2, 3):
            set_ups.clear()
            state.reschedule()
            await asyncio.wait_for(set_ups.wait(), 5)
            for _ in range(10):
                await asyncio.sleep(0)
            assert len(lives) == count
        release.set()
        for _ in range(10):
            await asyncio.sleep(0)
    finally:
        stop.set()
        await asyncio.wait_for(task, 5)
    assert lives == [False, True, True]
    assert backfills == ["started", "finished"]


def _broken(error: Exception) -> Callable[..., Any]:
    def fail(*args: Any, **kwargs: Any) -> Any:
        raise error

    return fail


def _wait_for(stop: threading.Event) -> None:
    while not stop.wait(0.01):
        pass


async def _broken_async(*args: Any, **kwargs: Any) -> None:
    raise RuntimeError("the projection is gone")


@contextlib.asynccontextmanager
async def _a_client(settings: object) -> AsyncIterator[object]:
    yield object()


@pytest.mark.parametrize("staging_error", [OSError("read-only"), ValueError("a bad name")])
@pytest.mark.parametrize("sweep", SWEEPS)
async def test_a_failing_sweep_fails_its_activity(
    sweep: str,
    staging_error: Exception,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Review #1095 1: a sweep that fails is logged and fails its activity, so the
    workflow reports it and Temporal's UI shows it; whatever the error (review #1095b 4)."""
    monkeypatch.setattr(main, "_remote_assets", lambda state: None)
    monkeypatch.setattr(main, "sweep_assets", _broken(RuntimeError("the volume is gone")))
    monkeypatch.setattr(main, "sweep_blobs", _broken(RuntimeError("the refs are gone")))
    monkeypatch.setattr(main, "attach_backfills", _broken(RuntimeError("the outputs are gone")))
    monkeypatch.setattr(main, "reap_orphan_holds", _broken(RuntimeError("the holds are gone")))
    monkeypatch.setattr(main, "sweep_flow_runs", _broken_async)
    monkeypatch.setattr(main, "client_for", _a_client)
    monkeypatch.setattr(main, "sweep_preview_slices", _broken_async)
    monkeypatch.setattr(main, "sweep_lost_slices", _broken_async)
    monkeypatch.setattr(main, "sweep_gone_archives", _broken_async)
    monkeypatch.setattr(main, "sweep_native_slices", _broken_async)
    monkeypatch.setattr(main, "stop_lost_native_slices", _broken_async)
    monkeypatch.setattr(main, "ensure_watches", _broken_async)
    monkeypatch.setattr(
        main, "reap_orphan_quote_holds", _broken(RuntimeError("the quote holds are gone"))
    )
    # #6122: the LAN runs' holds an end left.
    monkeypatch.setattr(main, "reap_run_holds", _broken(OSError("the database is gone")))
    monkeypatch.setattr(main, "sync_printers", _broken_async)
    # #4961: the deposit sync, which calls Plaid.
    monkeypatch.setattr(main, "sync_deposits", _broken_async)
    # #5282: the idle storefront carts.
    monkeypatch.setattr(main, "_sweep_storefront", _broken(OSError("the database is gone")))
    # #6950: the entities whose owner is gone.
    monkeypatch.setattr(main, "sweep_orphan_entities", _broken(OSError("the database is gone")))
    # #7234: the order attempts' missed media, one read and a start per attempt.
    monkeypatch.setattr(main, "sweep_media", _broken_async)
    # #7665: the published listings with no price, one read and a start of each.
    monkeypatch.setattr(main, "warm_unpriced", _broken_async)
    # #7317: the copy of the templates' files to rows.
    monkeypatch.setattr(main, "copy_templates", _broken(OSError("the volume is gone")))
    # #9889: the flow tasks of ended print blocks.
    monkeypatch.setattr(main, "sweep_block_tasks", _broken_async)
    # #9989: the filament preset versions git lacks.
    monkeypatch.setattr(main, "sweep_pending", _broken_async)
    # #10431: the Bambu Lab types' system presets.
    from scadbuddy.filament import fila_presets, profile_fetch, system_presets

    monkeypatch.setattr(fila_presets, "image_catalogue", lambda state: object())
    monkeypatch.setattr(profile_fetch, "fetches", lambda state: SimpleNamespace(targets=list))
    monkeypatch.setattr(
        system_presets, "sweep_system_presets", _broken(OSError("the database is gone"))
    )
    monkeypatch.setattr(
        main, "ClaimStore", lambda root: SimpleNamespace(sweep=_broken(OSError("read-only")))
    )
    state = SimpleNamespace(
        render=SimpleNamespace(prune=_broken_async, store=SimpleNamespace(read=None)),
        outputs=SimpleNamespace(rows=object(), bytes=None),
        projection=SimpleNamespace(pool=object(), conninfo=""),
        store=SimpleNamespace(content=None, blobs=None),
        blobs=object(),
        refs=object(),
        config=SimpleNamespace(sweep_grace=60.0),
        catalogue=SimpleNamespace(
            sweep_duplicate_staging=_broken(staging_error), refresh=SimpleNamespace(rows=object())
        ),
        paths=SimpleNamespace(claims=None),
        events=None,
        components=SimpleNamespace(
            get=lambda key: SimpleNamespace(
                client=object(),
                store=None,
                index=SimpleNamespace(repair=_broken_async, prune=_broken_async),
                serving_native=_broken_async,
                temporal=object,
                puts=SimpleNamespace(prune=_broken(OSError("the database is gone"))),
                refs=object(),
                push_all=_broken(OSError("the remote is gone")),
                # #4975: the expired signed-in sessions.
                sessions=SimpleNamespace(delete_expired=_broken(OSError("the database is gone"))),
                # #5700: the payment pages whose close failed.
                # #8676: and the open requests' approvals, read after the captures.
                service=SimpleNamespace(
                    retry_closes=_broken_async,
                    settle_captures=_broken_async,
                    read_approvals=_broken_async,
                ),
                bank=None,  # #4961: the linked account, read by the stubbed sync
                # #5283: the storefront mail left unsent.
                mail=SimpleNamespace(send_queued=_broken(OSError("the database is gone"))),
                # #4699: the print watcher's floor, read before Bambuddy is.
                floor=_broken_async,
                # #5774: the printers' maintenance logs, read from Bambuddy.
                machine_rates=SimpleNamespace(read_logs=_broken_async),
                attachments=None,  # #6950: read by the stubbed entity sweep
                # #7234: read by the stubbed attempt media sweep.
                lifecycle=None,
                integrations=None,
                media_starter=None,
                history=object(),  # #9989: read by the stubbed preset history sweep
                types=None,  # #10431: read by the stubbed system presets sweep
                # #10442: the start of the mesh checks' sweep.
                sweep_soon=_broken(RuntimeError("no running event loop")),
            )
        ),
        settings_store=SimpleNamespace(load=StoredSettings, pool=None),
        # #7234: the attempt media sweep's upload limit.
        settings=SimpleNamespace(media_upload_max_bytes=1 << 20),
        uploads=None,
        history=SimpleNamespace(maintain=_broken(OSError("the volume is gone"))),
        print_runs=SimpleNamespace(client=object(), task_queue="bambuddy", store=None),
    )
    activities = dict(zip(SWEEPS, main._housekeeping_activities(state), strict=True))  # type: ignore[arg-type]
    with (
        caplog.at_level(logging.ERROR, logger="scadbuddy.main"),
        pytest.raises((RuntimeError, OSError, ValueError)),
    ):
        await ActivityEnvironment(client=cast(Any, object())).run(activities[sweep])
    assert caplog.records, "the failure is logged too"


@pytest.mark.parametrize("packed", [True, False])
async def test_the_models_git_sweep_runs_maintain_and_logs_a_pack(
    packed: bool, caplog: pytest.LogCaptureFixture
) -> None:
    """#2344: the success path of `GIT_SWEEP`: the activity calls `history.maintain`,
    completes, and logs only when it packed."""
    calls: list[str] = []

    def maintain() -> bool:
        calls.append("maintain")
        return packed

    state = SimpleNamespace(history=SimpleNamespace(maintain=maintain))
    activities = dict(zip(SWEEPS, main._housekeeping_activities(state), strict=True))  # type: ignore[arg-type]
    with caplog.at_level(logging.INFO, logger="scadbuddy.main"):
        await ActivityEnvironment().run(activities[GIT_SWEEP])
    assert calls == ["maintain"]
    logged = [r.getMessage() for r in caplog.records if r.name == "scadbuddy.main"]
    assert logged == (["packed the models repository"] if packed else [])


async def test_a_long_sweep_heartbeats_while_it_runs(monkeypatch: pytest.MonkeyPatch) -> None:
    """Review #1095 2: a lost worker is noticed within the heartbeat timeout, not the
    sweep's whole start-to-close timeout."""
    monkeypatch.setattr(main, "HEARTBEAT_EVERY", 0.01)
    beats: list[object] = []
    env = ActivityEnvironment()
    env.on_heartbeat = lambda *details: beats.append(details)

    async def slow() -> None:
        await asyncio.sleep(0.1)

    await env.run(main._heartbeating, slow())
    assert len(beats) >= 3


async def test_the_mesh_checks_sweep_starts_the_process_sweep_and_returns() -> None:
    """#10442: the activity only starts the API process's own sweep, which may run as long
    as a mesh check, so it has nothing to heartbeat."""
    started: list[str] = []
    state = SimpleNamespace(
        components=SimpleNamespace(
            get=lambda key: SimpleNamespace(sweep_soon=lambda: started.append("sweep"))
        )
    )
    activities = dict(zip(SWEEPS, main._housekeeping_activities(state), strict=True))  # type: ignore[arg-type]
    await ActivityEnvironment().run(activities[MESH_CHECKS_SWEEP])
    assert started == ["sweep"]


# The mesh checks' activity returns at once (the test above).
@pytest.mark.parametrize("sweep", [s for s in PRUNE_SWEEPS if s != MESH_CHECKS_SWEEP])
async def test_the_prune_sweeps_heartbeat_while_they_run(
    sweep: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#1707: the prune settles in its `finally`, describe after describe; a worker
    lost meanwhile is noticed within the heartbeat timeout, as for the other sweeps."""
    monkeypatch.setattr(main, "HEARTBEAT_EVERY", 0.01)

    async def slow_prune() -> None:
        await asyncio.sleep(0.1)

    def slow_claims(*args: object) -> None:
        time.sleep(0.1)

    async def slow_previews(*args: object) -> int:
        await asyncio.sleep(0.1)
        return 0

    async def slow_batches(older_than: timedelta, *, pending_older_than: timedelta) -> Pruned:
        await asyncio.sleep(0.1)
        return Pruned(count=0, pending=[])

    monkeypatch.setattr(main, "ClaimStore", lambda root: SimpleNamespace(sweep=slow_claims))
    monkeypatch.setattr(main, "client_for", _a_client)
    monkeypatch.setattr(main, "sweep_lost_slices", slow_previews)
    state = SimpleNamespace(
        render=SimpleNamespace(prune=slow_prune),
        paths=SimpleNamespace(),
        settings_store=SimpleNamespace(load=lambda: None),
        uploads=None,
        # #7373: no blob store, so no upload blobs to sweep.
        store=SimpleNamespace(content=None, blobs=None),
        # #2718: the claims sweep prunes batch prints too.
        components=SimpleNamespace(get=lambda key: SimpleNamespace(prune=slow_batches)),
    )
    state.paths.claims = None

    class SlowIndex:
        async def repair(self, window: float) -> int:
            await asyncio.sleep(0.1)
            return 0

        async def prune(self, ttl: float, placeholder_ttl: float) -> int:
            return 0

    async def serving_native() -> object:
        return object()

    async def slow_library(native: object, *, now: object) -> SimpleNamespace:
        await asyncio.sleep(0.1)
        return SimpleNamespace(purged=0, orphans=0)

    async def slow_watches(*args: object) -> list[str]:
        await asyncio.sleep(0.1)
        return []

    monkeypatch.setattr(main, "sweep_library", slow_library)
    monkeypatch.setattr(main, "stop_lost_native_slices", slow_previews)
    monkeypatch.setattr(main, "ensure_watches", slow_watches)

    # #4250: the quote holds' reaper, one read and one delete.
    def slow_quote_holds(refs: object, store: object) -> int:
        time.sleep(0.1)
        return 0

    monkeypatch.setattr(main, "reap_orphan_quote_holds", slow_quote_holds)

    # #6122: the LAN runs' holds an end left, one delete.
    def slow_run_holds(refs: object) -> int:
        time.sleep(0.1)
        return 0

    monkeypatch.setattr(main, "reap_run_holds", slow_run_holds)
    state.refs = None

    # #7234: the order attempts' missed media, one read and a Temporal start per attempt.
    async def slow_media(*args: object, **kwargs: object) -> int:
        await asyncio.sleep(0.1)
        return 0

    monkeypatch.setattr(main, "sweep_media", slow_media)
    # #7665: the published listings with no price, one read and a start of each.
    monkeypatch.setattr(main, "warm_unpriced", slow_media)
    state.settings = SimpleNamespace(media_upload_max_bytes=1 << 20)
    # #7491: the sweep counts the starts it asked for.
    state.metrics = SimpleNamespace(attempt_media_sweep_starts=SimpleNamespace(inc=lambda n: None))
    # #5298: the CRUD routes' idempotency replies past their 24 h, one delete.
    monkeypatch.setattr(main, "_prune_crud_requests", lambda state: time.sleep(0.1))

    # #5282: the idle storefront carts, a short transaction per cart.
    def slow_storefront(state: object) -> tuple[list[str], int, int]:
        time.sleep(0.1)
        return [], 0, 0

    monkeypatch.setattr(main, "_sweep_storefront", slow_storefront)

    # #6133: the staged files' backstop, a listing of the staging area.
    async def slow_staged(state: object) -> int:
        await asyncio.sleep(0.1)
        return 0

    monkeypatch.setattr(main, "sweep_staged", slow_staged)

    # #4439, #4747: the Bambuddy printer sync, Bambuddy lists and a probe or two.
    async def slow_sync(*args: object) -> SimpleNamespace:
        await asyncio.sleep(0.1)
        return SimpleNamespace(created=0, linked=0, lan_linked=0, conflicts=0)

    monkeypatch.setattr(main, "sync_printers", slow_sync)

    # #4974: the git remote's push, a push or two over the network.
    def slow_push() -> list[str]:
        time.sleep(0.1)
        return []

    async def slow_closes() -> int:
        await asyncio.sleep(0.1)
        return 0

    # #4961: the deposit sync, Plaid pages and the matches.
    async def slow_deposits(bank: object) -> int:
        await asyncio.sleep(0.1)
        return 0

    monkeypatch.setattr(main, "sync_deposits", slow_deposits)

    # #5283: the storefront mail left unsent, an SMTP send per row.
    def slow_mail() -> int:
        time.sleep(0.1)
        return 0

    # #4699: the print watcher, off: one read of its floor, and no Bambuddy call.
    async def slow_floor() -> None:
        await asyncio.sleep(0.1)

    state.print_runs = SimpleNamespace(client=None, task_queue="bambuddy", store=None)

    # #9889: the flow tasks of ended print blocks, a read and an Update per task.
    async def slow_block_tasks(*args: object) -> int:
        await asyncio.sleep(0.1)
        return 0

    monkeypatch.setattr(main, "sweep_block_tasks", slow_block_tasks)
    # #9989: the filament preset versions git lacks, a read and a commit per version.
    monkeypatch.setattr(main, "sweep_pending", slow_block_tasks)
    # #10431: the Bambu Lab types' system presets, a write per type.
    from scadbuddy.filament import fila_presets, profile_fetch, system_presets

    def slow_offers(*args: object) -> int:
        time.sleep(0.1)
        return 0

    monkeypatch.setattr(fila_presets, "image_catalogue", lambda state: object())
    monkeypatch.setattr(profile_fetch, "fetches", lambda state: SimpleNamespace(targets=list))
    monkeypatch.setattr(system_presets, "sweep_system_presets", slow_offers)
    state.settings_store = SimpleNamespace(load=StoredSettings, pool=None)
    # #2718: the claims sweep's batch-print store, beside the library index.
    state.components = SimpleNamespace(
        get=lambda key: SimpleNamespace(
            index=SlowIndex(),
            prune=slow_batches,
            serving_native=serving_native,
            # The transfer PUTs' prune (plan 2026-10-16 Task 12).
            puts=SimpleNamespace(prune=lambda older_than: time.sleep(0.1)),
            # #4974: the git remote's push, a push or two over the network.
            push_all=slow_push,
            # #4975: the expired signed-in sessions, one delete.
            sessions=SimpleNamespace(delete_expired=lambda: time.sleep(0.1)),
            # #6646 Decision 49: the sensors' old notification rows, one delete.
            sensors=SimpleNamespace(prune_notifications=lambda: time.sleep(0.1)),
            # #6905: the filament sync's old pass rows, one bounded delete.
            sync_passes=SimpleNamespace(prune=lambda ttl_days: time.sleep(0.1)),
            # #8675: the kept payment webhook deliveries past their retention.
            deliveries=SimpleNamespace(prune=lambda days: time.sleep(0.1)),
            # Phase 6: the spent delegation codes and long-dead access tokens.
            delete_spent_delegations=lambda: time.sleep(0.1),
            tokens=SimpleNamespace(delete_expired=lambda: time.sleep(0.1)),
            kek=None,  # no service credentials to rotate without the KEK
            # #7985: no bootstrap proof directory, so no machine's credentials to revoke.
            verifiers={},
            # #5700: the payment pages whose close failed, a provider call per page.
            # #4959: the pending captures, a provider read or two per request.
            # #8676: and the open requests' approvals, a provider read per approved one.
            service=SimpleNamespace(
                retry_closes=slow_closes, settle_captures=slow_closes, read_approvals=slow_closes
            ),
            bank=None,  # #4961: the linked account, read by the stubbed sync
            mail=SimpleNamespace(send_queued=slow_mail),
            floor=slow_floor,
            temporal=object,
            store=None,
            refs=None,
            # #7234: read by the stubbed attempt media sweep.
            lifecycle=None,
            integrations=None,
            media_starter=None,
            history=object(),  # #9989: read by the stubbed preset history sweep
            types=None,  # #10431: read by the stubbed system presets sweep
        )
    )
    activities = dict(zip(SWEEPS, main._housekeeping_activities(state), strict=True))  # type: ignore[arg-type]
    beats: list[object] = []
    env = ActivityEnvironment(client=cast(Any, object()))
    env.on_heartbeat = lambda *details: beats.append(details)
    await env.run(activities[sweep])
    assert len(beats) >= 3


@pytest.mark.parametrize("name", ["print", "library"])
async def test_a_worker_that_does_not_stop_is_logged_under_its_name(
    name: str, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """Review #1095 3: the library worker's shutdown is not the print worker's."""
    monkeypatch.setattr(main, "PRINT_WORKER_STOP_TIMEOUT", 0.01)

    async def forever() -> None:
        await asyncio.Event().wait()

    task = asyncio.create_task(forever())
    with caplog.at_level(logging.WARNING, logger="scadbuddy.main"):
        await main._stop_queue_worker(task, name)
    assert f"the {name} worker did not stop in time" in caplog.text


def _blocking_work() -> tuple[threading.Event, threading.Event, threading.Event, Any]:
    """A sweep whose thread runs until ``release``: ``entered`` once it runs, ``done``
    once it has returned."""
    entered, release, done = threading.Event(), threading.Event(), threading.Event()

    def blocking() -> None:
        entered.set()
        release.wait(10)
        done.set()

    async def work() -> None:
        await asyncio.to_thread(blocking)

    return entered, release, done, work


async def test_a_sweep_cancelled_at_shutdown_ends_after_its_thread(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """#1708: the lifespan closes the stores a sweep uses once the library worker has
    stopped. A sweep the stop cancels waits for its thread, so none still runs on
    them by then."""
    monkeypatch.setattr(main, "HEARTBEAT_EVERY", 0.01)
    entered, release, done, work = _blocking_work()
    env = ActivityEnvironment()
    task = asyncio.ensure_future(env.run(main._heartbeating, work()))
    try:
        assert await asyncio.to_thread(entered.wait, 5)
        env.worker_shutdown()
        env.cancel()
        await asyncio.sleep(0.2)
        assert not task.done(), "the cancelled sweep waits for its thread"
        release.set()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(task, 5)
        assert done.is_set()
    finally:
        release.set()


async def test_a_sweep_cancelled_at_shutdown_waits_for_its_thread_only_so_long(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """#1708: the wait is bounded, so a stuck thread never holds the shutdown."""
    monkeypatch.setattr(main, "HEARTBEAT_EVERY", 0.01)
    monkeypatch.setattr(main, "SWEEP_SHUTDOWN_JOIN", 0.1)
    entered, release, _, work = _blocking_work()
    env = ActivityEnvironment()
    task = asyncio.ensure_future(env.run(main._heartbeating, work()))
    try:
        assert await asyncio.to_thread(entered.wait, 5)
        env.worker_shutdown()
        with caplog.at_level(logging.WARNING, logger="scadbuddy.main"):
            env.cancel()
            with pytest.raises(asyncio.CancelledError):
                await asyncio.wait_for(task, 5)
        assert "still running" in caplog.text
    finally:
        release.set()


async def test_a_sweep_that_checks_the_stop_ends_inside_the_join(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """#2140: the shutdown sets the stop before its join, so a sweep that checks it
    between items ends there, rather than running on past the bound."""
    monkeypatch.setattr(main, "HEARTBEAT_EVERY", 0.01)
    monkeypatch.setattr(main, "SWEEP_SHUTDOWN_JOIN", 5.0)
    stop, entered = threading.Event(), threading.Event()

    def sweeping() -> None:
        entered.set()
        while not stop.wait(0.01):
            pass

    async def work() -> None:
        await asyncio.to_thread(sweeping)

    env = ActivityEnvironment()
    task = asyncio.ensure_future(env.run(main._heartbeating, work(), stop))
    assert await asyncio.to_thread(entered.wait, 5)
    env.worker_shutdown()
    with caplog.at_level(logging.WARNING, logger="scadbuddy.main"):
        env.cancel()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(task, 2)
    assert stop.is_set()
    assert "still running" not in caplog.text


async def test_a_stop_at_one_shutdown_does_not_stop_the_next_workers_sweep(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """#2140: the stop a worker's shutdown sets ends that run's asset sweep only. The
    worker `_run_library_worker` starts after it sweeps with a stop that is not set,
    or its sweeps would remove nothing until the pod restarts."""
    monkeypatch.setattr(main, "HEARTBEAT_EVERY", 0.01)
    monkeypatch.setattr(main, "SWEEP_SHUTDOWN_JOIN", 5.0)
    entered = threading.Event()
    stops: list[threading.Event] = []

    async def sweeping(state: Any, stop: threading.Event | None = None) -> list[str]:
        assert stop is not None
        stops.append(stop)
        if len(stops) == 1:
            entered.set()
            # A sweep's thread half, as `sweep_assets` runs its reads.
            await asyncio.to_thread(_wait_for, stop)
        return []

    monkeypatch.setattr(main, "sweep_assets", sweeping)
    state = SimpleNamespace(store=SimpleNamespace(remote_assets=None))
    first = dict(zip(SWEEPS, main._housekeeping_activities(state), strict=True))  # type: ignore[arg-type]
    env = ActivityEnvironment()
    task = asyncio.ensure_future(env.run(first[SWEEPS[1]]))
    assert await asyncio.to_thread(entered.wait, 5)
    env.worker_shutdown()
    env.cancel()
    with pytest.raises(asyncio.CancelledError):
        await asyncio.wait_for(task, 2)
    assert stops[0].is_set()

    # The restarted worker, on the same state.
    second = dict(zip(SWEEPS, main._housekeeping_activities(state), strict=True))  # type: ignore[arg-type]
    await ActivityEnvironment().run(second[SWEEPS[1]])
    assert not stops[1].is_set()


async def test_a_sweep_cancelled_while_the_worker_runs_stops_at_once(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Outside a shutdown nothing closes its stores, so the sweep stops at once."""
    monkeypatch.setattr(main, "HEARTBEAT_EVERY", 0.01)
    entered, release, done, work = _blocking_work()
    env = ActivityEnvironment()
    task = asyncio.ensure_future(env.run(main._heartbeating, work()))
    try:
        assert await asyncio.to_thread(entered.wait, 5)
        env.cancel()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(task, 1)
        assert not done.is_set()
    finally:
        release.set()


def test_the_library_worker_has_time_to_join_its_sweeps() -> None:
    """#1708: the lifespan waits for the library worker past its graceful shutdown and
    the sweeps' join, so it never closes the stores under a sweep still joining."""
    assert (
        main.LIBRARY_GRACEFUL_SHUTDOWN.total_seconds() + main.SWEEP_SHUTDOWN_JOIN + 5
    ) <= main.LIBRARY_WORKER_STOP_TIMEOUT


#: The API pod's `terminationGracePeriodSeconds` in eh-homelab/clusters
#: (`applications/scadbuddy/scadbuddy.yaml`, clusters#3095, #2726 Phase 11).
API_POD_GRACE_S = 60


def test_the_library_worker_stops_inside_the_api_pods_grace() -> None:
    """The kubelet kills the API pod `API_POD_GRACE_S` after SIGTERM. The library worker's
    stop must end first, with room for the process to exit after it: raising
    `LIBRARY_WORKER_STOP_TIMEOUT` past this means raising the grace in clusters too."""
    assert main.LIBRARY_WORKER_STOP_TIMEOUT + 10 <= API_POD_GRACE_S


async def test_the_boots_backfills_stop_and_their_threads_finish_before_shutdown_goes_on() -> None:
    """#2128: the boot's backfills run in threads, which a cancel would leave running on
    the pool the lifespan closes next. The shutdown sets their stop and waits for them."""
    stop = threading.Event()
    entered = threading.Event()
    finished = threading.Event()

    def work() -> None:
        entered.set()
        while not stop.is_set():  # the item in hand, then the check between items
            time.sleep(0.01)
        time.sleep(0.05)
        finished.set()

    task = asyncio.create_task(asyncio.to_thread(work))
    assert await asyncio.to_thread(entered.wait, 5)
    await main._join_background(stop, task, None)
    assert finished.is_set()
    assert task.done() and not task.cancelled()


async def test_the_shutdown_waits_for_a_stuck_backfill_only_so_long(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """#2128: the wait is bounded; a backfill past it is cancelled and logged."""
    monkeypatch.setattr(main, "BACKGROUND_SHUTDOWN_JOIN", 0.1)
    release = threading.Event()
    task = asyncio.create_task(asyncio.to_thread(release.wait, 5), name="store backfill")
    try:
        with caplog.at_level(logging.WARNING, logger="scadbuddy.main"):
            await asyncio.wait_for(main._join_background(threading.Event(), task), 5)
        assert task.cancelled()
        assert "still running at shutdown" in caplog.text
    finally:
        release.set()


@pytest.mark.parametrize(
    ("sweep", "expected"), [(PREVIEWS_SWEEP, ["previews"]), (LOST_SLICES_SWEEP, ["lost"])]
)
async def test_each_slice_sweep_is_its_own_activity(
    sweep: str, expected: list[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    """The background slices obey the sweeps' switch, the lost slice starts (#2715) run
    on the prune Schedule too, inside Bambuddy's 30 minutes of keeping a finished job:
    two activities, each sweeping only its own."""
    swept: list[str] = []

    def record(name: str) -> Callable[..., Awaitable[int]]:
        async def run(*args: object) -> int:
            swept.append(name)
            return 1

        return run

    monkeypatch.setattr(main, "client_for", _a_client)
    monkeypatch.setattr(main, "sweep_preview_slices", record("previews"))
    monkeypatch.setattr(main, "sweep_lost_slices", record("lost"))
    state = SimpleNamespace(settings_store=SimpleNamespace(load=lambda: None), uploads=None)
    activities = dict(zip(SWEEPS, main._housekeeping_activities(state), strict=True))  # type: ignore[arg-type]

    await ActivityEnvironment().run(activities[sweep])

    assert swept == expected


def test_the_background_slices_obey_the_sweeps_switch() -> None:
    """The owner's sweeps-off setting deletes the sweeps' Schedule; the prune Schedule
    runs whatever it is. The background slices are only on the first."""
    assert PREVIEWS_SWEEP in SWEEPS
    assert PREVIEWS_SWEEP not in PRUNE_SWEEPS
    assert LOST_SLICES_SWEEP in PRUNE_SWEEPS


def test_the_printer_watches_come_back_within_the_prune_interval() -> None:
    """#4186 review I4: a lost watch is started again within 300 s, sweeps on or off."""
    assert PRINTER_WATCHES_SWEEP in PRUNE_SWEEPS


def test_the_native_library_sweep_runs_with_the_sweeps_off() -> None:
    """#3827: the 30-day trash purge and the orphan collection are on the prune
    Schedule, which runs whatever the sweeps' switch is."""
    assert LIBRARY_SWEEP in PRUNE_SWEEPS


@pytest.mark.parametrize(
    ("sweep", "message"),
    [
        (PREVIEWS_SWEEP, "could not sweep the print dialog's background slices"),
        (LOST_SLICES_SWEEP, "could not sweep the files of lost slice starts"),
    ],
)
async def test_a_failing_slice_sweep_is_logged_once_and_fails(
    sweep: str, message: str, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """A sweep's own failure is logged as its own, not as Bambuddy unreachable too."""

    async def fail(*args: object) -> int:
        raise ApiError(503, "Bambuddy is busy")

    monkeypatch.setattr(main, "client_for", _a_client)
    monkeypatch.setattr(main, "sweep_preview_slices", fail)
    monkeypatch.setattr(main, "sweep_lost_slices", fail)
    state = SimpleNamespace(settings_store=SimpleNamespace(load=lambda: None), uploads=None)
    activities = dict(zip(SWEEPS, main._housekeeping_activities(state), strict=True))  # type: ignore[arg-type]

    with caplog.at_level(logging.ERROR, logger="scadbuddy.main"), pytest.raises(ApiError):
        await ActivityEnvironment().run(activities[sweep])

    assert [record.getMessage() for record in caplog.records] == [message]


def test_the_storefront_sweep_reads_the_stored_ttl_and_both_cutoffs(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Review Minor 3: carts and visitors idle past the stored
    ``storefront_draft_ttl_days``, renders past a day."""
    now = datetime(2026, 11, 8, 12, 0, tzinfo=UTC)
    calls: dict[str, object] = {}

    def sweep_drafts(before: datetime) -> list[str]:
        calls["drafts"] = before
        return ["o1"]

    def sweep_visitors(
        conn: object, *, visitors_before: datetime, renders_before: datetime
    ) -> tuple[int, int]:
        calls["visitors"] = visitors_before
        calls["renders"] = renders_before
        return 2, 3

    @contextlib.contextmanager
    def connection() -> Any:
        yield object()

    monkeypatch.setattr(VisitorStore, "sweep", staticmethod(sweep_visitors))
    state = SimpleNamespace(
        settings_store=SimpleNamespace(
            snapshot=lambda: SimpleNamespace(runtime=SimpleNamespace(storefront_draft_ttl_days=7))
        ),
        components=SimpleNamespace(
            get=lambda key: SimpleNamespace(lifecycle=SimpleNamespace(sweep_drafts=sweep_drafts))
        ),
        projection=SimpleNamespace(pool=SimpleNamespace(connection=connection)),
    )
    assert main._sweep_storefront(state, now=now) == (["o1"], 2, 3)  # type: ignore[arg-type]
    assert calls == {
        "drafts": now - timedelta(days=7),
        "visitors": now - timedelta(days=7),
        "renders": now - timedelta(days=1),
    }
