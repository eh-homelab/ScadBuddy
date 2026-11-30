"""The API's print worker task (#1052): a worker that fails is reported when it fails
and started again, so print runs do not wait on a dead queue until the next restart."""

from __future__ import annotations

import asyncio
import logging
from types import SimpleNamespace
from typing import Any

import pytest

from scadbuddy import main
from scadbuddy.core.settings import Settings
from scadbuddy.filament.bb_pull_apply import LocalBbPull
from scadbuddy.filament.bb_pull_models import PULL_READ_ACTIVITY
from scadbuddy.filament.bb_sync_results import LocalFilamentSync
from scadbuddy.filament.component import FILAMENT
from scadbuddy.filament.sensors import PoolSensorNotifications
from scadbuddy.inventory.component import INVENTORY
from scadbuddy.operations.component import OPERATIONS
from scadbuddy.print_watch.component import AUTO_IMPORTS
from scadbuddy.printers.component import PRINTERS
from scadbuddy.slicing.component import SLICING
from tests.conftest import UNUSED_DATABASE_URL, UNUSED_TEMPORAL_ADDRESS


class StubWorker:
    """A worker that fails at once (``fail``), fails once it has run (``fail_after``), or
    runs until it is shut down."""

    def __init__(self, fail: bool, entered: asyncio.Event, *, fail_after: bool = False) -> None:
        self.fail = fail
        self.fail_after = fail_after
        self.entered = entered
        self.stopped = asyncio.Event()

    async def run(self) -> None:
        if self.fail:
            raise RuntimeError("the worker could not poll")
        self.entered.set()
        if self.fail_after:
            await asyncio.sleep(0)
            raise RuntimeError("the worker's poller died")
        await self.stopped.wait()

    async def shutdown(self) -> None:
        self.stopped.set()


@pytest.fixture(autouse=True)
def follows(monkeypatch: pytest.MonkeyPatch) -> list[StubWorker]:
    """The follow worker beside each ``bambuddy`` one (review #1091 1), stubbed."""
    built: list[StubWorker] = []

    def build(*args: Any, **kwargs: Any) -> StubWorker:
        built.append(StubWorker(False, asyncio.Event()))
        return built[-1]

    monkeypatch.setattr(main, "follow_worker", build)
    return built


async def test_a_failed_worker_is_logged_at_once_and_started_again(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    entered = asyncio.Event()
    built: list[StubWorker] = []

    def build(*args: Any, **kwargs: Any) -> StubWorker:
        built.append(StubWorker(fail=not built, entered=entered))
        return built[-1]

    monkeypatch.setattr(main, "bambuddy_worker", build)
    monkeypatch.setattr(main, "PRINT_WORKER_RECONNECT", 0.01)
    monkeypatch.setattr(main, "reconcile_lost_runs", _no_lost_runs)
    monkeypatch.setattr(main, "reconcile_lost_operations", _no_lost_runs)
    state = _state()
    stop = asyncio.Event()
    with caplog.at_level(logging.ERROR, logger="scadbuddy.main"):
        task = asyncio.create_task(main._run_print_worker(state, stop))  # type: ignore[arg-type]
        await asyncio.wait_for(entered.wait(), 5)
        stop.set()
        await asyncio.wait_for(task, 5)
    assert len(built) == 2
    assert "the print worker failed" in caplog.text


async def _no_lost_runs(*args: Any, **kwargs: Any) -> int:
    return 0


#: The operations component's value, as the worker task reads it.
OPS = SimpleNamespace(store="operations", kinds={})


async def _bambuddy_serves() -> None:
    return None


#: The print library on ``library_backend=bambuddy`` (#3827).
BAMBUDDY_LIBRARY = SimpleNamespace(serving_native=_bambuddy_serves)
#: The native slicer's component without Bambu Studio's profiles: the print deps' starter
#: is None (plan 2026-10-16 Task 13).
SLICER = SimpleNamespace(starter=None)
#: The printer registry (#3823): its watch activity is built over these, never run.
#: Its store's `get` is the print watcher's nudge's printer read (#4699).
REGISTRY = SimpleNamespace(store=SimpleNamespace(get=lambda printer_id: None), reports=None)


#: The print watcher's records (#4699 phase 4): a LAN-only printer's job is recorded
#: through its LAN store, never here.
WATCHER = SimpleNamespace(lan=None)

#: SB's filament store, which the filament sync's pass is built over (#6265); never read.
FILAMENT_STORE: Any = SimpleNamespace()


def _state() -> SimpleNamespace:
    return SimpleNamespace(
        settings=SimpleNamespace(
            temporal_task_queue_bambuddy="bambuddy", temporal_task_queue_library="library"
        ),
        temporal=object(),
        # `load` is the print watcher's nudge's settings read (#4699); never called here.
        settings_store=SimpleNamespace(pool=None, load=lambda: None),
        outputs=SimpleNamespace(prints=None),
        uploads=None,
        # The catalogue a LAN-only printer's record is matched against (#4699); never read.
        catalogue=SimpleNamespace(slugs=list, exists=lambda slug: False),
        print_runs=SimpleNamespace(store=None),
        print_progress=None,
        print_follower=None,
        metrics=SimpleNamespace(
            print_follows_running=None,
            rack_watch_settle_failed=None,
            printer_watch_write_failed=None,
        ),
        print_links=None,
        events=None,
        components=SimpleNamespace(
            get=lambda key: {
                OPERATIONS: OPS,
                SLICING: SLICER,
                PRINTERS: REGISTRY,
                AUTO_IMPORTS: WATCHER,
                FILAMENT: FILAMENT_STORE,
                # The Bambuddy pull's Go stock client; never called here.
                INVENTORY: SimpleNamespace(core=None),
            }.get(key, BAMBUDDY_LIBRARY)
        ),
        projection=SimpleNamespace(pool=None),
        # No content store: a LAN print's blob is not read here (plan 2026-10-16 Task 9).
        store=SimpleNamespace(content=None),
    )


async def test_the_upkeep_ends_lost_runs_at_start_and_on_its_interval(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Review #1061 F1: a run whose execution closed without ending it is ended, by the
    API whoever serves the queue (#1060)."""
    passes = asyncio.Event()
    calls: list[object] = []

    async def reconcile(client: object, store: object, **kwargs: Any) -> int:
        calls.append(store)
        if len(calls) >= 2:
            passes.set()
        return 0

    monkeypatch.setattr(main, "reconcile_lost_runs", reconcile)
    monkeypatch.setattr(main, "reconcile_lost_operations", _no_lost_runs)
    monkeypatch.setattr(main, "LOST_RUN_INTERVAL", 0.01)
    stop = asyncio.Event()
    task = asyncio.create_task(main._print_upkeep(_state(), stop))  # type: ignore[arg-type]
    await asyncio.wait_for(passes.wait(), 5)
    stop.set()
    await asyncio.wait_for(task, 5)
    assert len(calls) >= 2


async def test_a_worker_that_fails_while_running_is_started_again(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """Review #1061 1a: a failure after the worker started, not only one entering it."""
    second = asyncio.Event()
    built: list[StubWorker] = []

    def build(*args: Any, **kwargs: Any) -> StubWorker:
        built.append(StubWorker(False, second if built else asyncio.Event(), fail_after=not built))
        return built[-1]

    monkeypatch.setattr(main, "bambuddy_worker", build)
    monkeypatch.setattr(main, "PRINT_WORKER_RECONNECT", 0.01)
    monkeypatch.setattr(main, "reconcile_lost_runs", _no_lost_runs)
    monkeypatch.setattr(main, "reconcile_lost_operations", _no_lost_runs)
    stop = asyncio.Event()
    with caplog.at_level(logging.ERROR, logger="scadbuddy.main"):
        task = asyncio.create_task(main._run_print_worker(_state(), stop))  # type: ignore[arg-type]
        await asyncio.wait_for(second.wait(), 5)
        stop.set()
        await asyncio.wait_for(task, 5)
    assert len(built) == 2
    assert built[1].stopped.is_set()  # shut down on stop, not abandoned
    assert "the print worker failed" in caplog.text


async def test_a_worker_still_connecting_stops_at_once(monkeypatch: pytest.MonkeyPatch) -> None:
    """A connect to a Temporal that never answers retries for a long time; the app's
    shutdown must not wait it out (each test's teardown did, 40 s)."""
    connecting = asyncio.Event()

    async def never(*args: Any, **kwargs: Any) -> Any:
        connecting.set()
        await asyncio.Event().wait()

    monkeypatch.setattr(main, "connect", never)
    state = _state()
    state.temporal = None
    state.settings.temporal_address = "unused:7233"
    state.settings.temporal_namespace = "default"
    stop = asyncio.Event()
    task = asyncio.create_task(main._run_print_worker(state, stop))  # type: ignore[arg-type]
    await asyncio.wait_for(connecting.wait(), 5)
    stop.set()
    await asyncio.wait_for(task, 1)


async def test_the_upkeep_ends_lost_operations_on_its_interval(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Review #1063 1: an operation whose execution closed after ``op_insert`` is ended
    beside the print runs, by the same loop."""
    passes = asyncio.Event()
    calls: list[object] = []

    async def reconcile(client: object, store: object, **kwargs: Any) -> int:
        calls.append(store)
        if len(calls) >= 2:
            passes.set()
        return 0

    monkeypatch.setattr(main, "reconcile_lost_runs", _no_lost_runs)
    monkeypatch.setattr(main, "reconcile_lost_operations", reconcile)
    monkeypatch.setattr(main, "LOST_RUN_INTERVAL", 0.01)
    stop = asyncio.Event()
    task = asyncio.create_task(main._print_upkeep(_state(), stop))  # type: ignore[arg-type]
    await asyncio.wait_for(passes.wait(), 5)
    stop.set()
    await asyncio.wait_for(task, 5)
    assert calls[:2] == ["operations", "operations"]


async def test_a_failed_follow_worker_restarts_both_workers(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """Review #1091 1: the follow queue is served beside the ``bambuddy`` one, and one
    that dies is started again with the other, which is shut down, not abandoned."""
    second = asyncio.Event()
    prints: list[StubWorker] = []
    follows: list[StubWorker] = []

    def build_print(*args: Any, **kwargs: Any) -> StubWorker:
        prints.append(StubWorker(False, asyncio.Event()))
        return prints[-1]

    def build_follow(*args: Any, **kwargs: Any) -> StubWorker:
        follows.append(
            StubWorker(False, second if follows else asyncio.Event(), fail_after=not follows)
        )
        return follows[-1]

    monkeypatch.setattr(main, "bambuddy_worker", build_print)
    monkeypatch.setattr(main, "follow_worker", build_follow)
    monkeypatch.setattr(main, "PRINT_WORKER_RECONNECT", 0.01)
    monkeypatch.setattr(main, "reconcile_lost_runs", _no_lost_runs)
    monkeypatch.setattr(main, "reconcile_lost_operations", _no_lost_runs)
    stop = asyncio.Event()
    with caplog.at_level(logging.ERROR, logger="scadbuddy.main"):
        task = asyncio.create_task(main._run_print_worker(_state(), stop))  # type: ignore[arg-type]
        await asyncio.wait_for(second.wait(), 5)
        stop.set()
        await asyncio.wait_for(task, 5)
    assert len(prints) == len(follows) == 2
    assert prints[0].stopped.is_set()
    assert "the print worker failed" in caplog.text


@pytest.mark.parametrize(
    ("inprocess", "print_inprocess", "serves"),
    [(False, False, False), (True, False, True), (False, True, True)],
)
def test_the_api_serves_the_print_queue_only_when_told_to(
    inprocess: bool, print_inprocess: bool, serves: bool
) -> None:
    """#1060: the `scadbuddy-print` worker serves it; the API only in-process."""
    settings = Settings(
        database_url=UNUSED_DATABASE_URL,
        temporal_address=UNUSED_TEMPORAL_ADDRESS,
        temporal_worker_inprocess=inprocess,
        temporal_print_worker_inprocess=print_inprocess,
    )
    assert main.serves_print_queue(settings) is serves


async def test_the_api_serves_the_filament_sync_pass_on_its_own_stores(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """#6265: the API's in-process print worker runs the sync pass with
    `LocalFilamentSync` over its own filament store and settings, as the CRUD routes do for
    the print worker."""
    entered = asyncio.Event()
    given: list[Any] = []

    def build(client: Any, queue: str, activities: list[Any], **kwargs: Any) -> StubWorker:
        given.extend(activities)
        return StubWorker(False, entered)

    monkeypatch.setattr(main, "bambuddy_worker", build)
    state = _state()
    stop = asyncio.Event()
    task = asyncio.create_task(main._run_print_worker(state, stop))  # type: ignore[arg-type]
    await asyncio.wait_for(entered.wait(), 5)
    stop.set()
    await asyncio.wait_for(task, 5)
    [sync_pass] = [
        fn
        for fn in given
        if getattr(fn, "__temporal_activity_definition").name == "filament_bb_sync_pass"
    ]
    api: Any = sync_pass.__self__.api
    assert isinstance(api, LocalFilamentSync)
    assert api._filament is FILAMENT_STORE and api._settings is state.settings_store
    # The Bambuddy pull's reads apply on this process's own stores (#6772).
    [pull_read] = [
        fn
        for fn in given
        if getattr(fn, "__temporal_activity_definition").name == PULL_READ_ACTIVITY
    ]
    pull_api: Any = pull_read.__self__.api
    assert isinstance(pull_api, LocalBbPull) and pull_api.filament is FILAMENT_STORE
    [notify] = [
        fn
        for fn in given
        if getattr(fn, "__temporal_activity_definition").name == "sensor_notify_send"
    ]
    assert isinstance(notify.__self__.api, PoolSensorNotifications)
    assert notify.__self__.api.pool is state.settings_store.pool
