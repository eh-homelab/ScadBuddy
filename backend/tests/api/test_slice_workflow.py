"""`SliceWorkflow` around `slice_plate` (plan 2026-10-16-native-slicer-rust-worker
Task 11): `slice_prepare` on the `library` queue reads the laid-out copy and builds the
presets, the fake slicer (`tests/support/fake_slicer.py`) stands in for the Rust worker
on the slicer queue, and `slice_record` holds the sliced blob and finishes the row."""

from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import os
import re
import threading
import time
from collections.abc import Awaitable, Callable, Iterator
from contextlib import suppress
from datetime import timedelta
from functools import partial
from pathlib import Path
from typing import Any

import httpx
import pytest
import respx
import trimesh
from fastapi.testclient import TestClient
from temporalio.api.enums.v1 import EventType, RetryState
from temporalio.client import Client, WorkflowFailureError
from temporalio.exceptions import CancelledError

from scadbuddy.api.deps import STATE_ATTR
from scadbuddy.bambuddy.client import client_for
from scadbuddy.bambuddy.dispatch import SlicePlan
from scadbuddy.bambuddy.filaments import FILAMENT_PARTS_SKIPPED
from scadbuddy.bambuddy.models import PresetRef
from scadbuddy.core.settings import Settings
from scadbuddy.library.settings_store import S3Settings
from scadbuddy.main import create_app
from scadbuddy.print_library.component import PRINT_LIBRARY
from scadbuddy.print_library.ids import NATIVE_ID_BASE
from scadbuddy.print_library.native import NativeLibrary, blob_key
from scadbuddy.render import bambu3mf
from scadbuddy.render.bambu3mf import (
    PartSettingsUnwritableError,
    slot_volumes,
    with_part_settings,
    write_bambu_3mf,
)
from scadbuddy.render.split import ColourPart, Paint
from scadbuddy.slicing import process_values
from scadbuddy.slicing.component import SLICING, Slicing
from scadbuddy.slicing.models import SliceProgress
from scadbuddy.slicing.presets import build_presets, native_preset_key
from scadbuddy.slicing.profiles import ProfileError
from scadbuddy.slicing.start import (
    SliceState,
    native_slice_key,
    slice_state,
    start_native_slice,
    stop_lost_native_slices,
    sweep_native_slices,
)
from scadbuddy.slicing.store import HOLDER, NativeSlice
from scadbuddy.store.content import ContentStore, sweep_content
from scadbuddy.store.content_models import BlobScope
from scadbuddy.store.s3 import S3ContentBackend
from scadbuddy.workflows.commands import SHORT_TASK_TIMEOUT
from scadbuddy.workflows.slicing import SLICE_RETRY, SliceWorkflow
from scadbuddy.workflows.slicing_models import SLICE_PLATE, SliceWorkflowInput
from tests.api.test_send import API, configure
from tests.bambuddy.test_part_settings import without_model_settings
from tests.slicing.conftest import PROFILES
from tests.slicing.test_own_presets import SILK, MemoryOwn
from tests.support.fake_slicer import INTERNAL, SLICED, FakeSlicer, fake_slicer_worker
from tests.support.metrics import exposition
from tests.support.part_settings import model_settings, part_values, two_colours

pytestmark = [pytest.mark.requires_postgres, pytest.mark.requires_temporal]

COPY = 41
#: Another copy of the same bytes.
OTHER_COPY = 42
#: A copy of other bytes, which no earlier slice answers for.
OTHER_BYTES_COPY = 43
#: A copy Bambuddy no longer has.
GONE_COPY = 44
#: The laid-out copy's bytes, distinctive enough to find in a history.
INPUT = b"PK\x03\x04 the laid-out copy " + os.urandom(64).hex().encode()
PLAN = SlicePlan(
    printer_preset=PresetRef(source="standard", id="Test Printer 0.4 nozzle"),
    process_preset=PresetRef(source="standard", id="leaf"),
    filament_presets=[
        PresetRef(source="cloud", id="GF_PLA"),
        PresetRef(source="standard", id="Test PETG"),
    ],
    filament_colours=["#FF0000", "#00FF00"],
    bed_type="Textured PEI Plate",
)
SUBJECT = "out-1"


@pytest.fixture
def kek_file(tmp_path: Path) -> Path:
    path = tmp_path / "kek"
    path.write_text(base64.b64encode(os.urandom(32)).decode())
    return path


def _slice_settings(settings: Settings, kek_file: Path, **extra: Any) -> Settings:
    return settings.model_copy(
        update={
            "secret_key_file": kek_file,
            "api_internal_url": INTERNAL,
            "slicer_backend": "native",
            "slicer_profiles_dir": PROFILES,
            **extra,
        }
    )


def _s3(s3: S3Settings) -> dict[str, Any]:
    return {
        "store_backend": "s3",
        "store_s3_endpoint": s3.endpoint,
        "store_s3_bucket": s3.bucket,
        "store_s3_prefix": s3.prefix,
        "store_s3_access_key_id": s3.access_key_id,
        "store_s3_secret_access_key": s3.secret_access_key,
    }


@pytest.fixture
def bambuddy() -> Iterator[respx.MockRouter]:
    """Bambuddy serving both copies with the same bytes; everything on loopback (moto's
    S3, which the fake reaches by its presigned URLs) passes through."""
    with respx.mock(assert_all_called=False) as router:
        router.route(host="127.0.0.1").pass_through()
        for file_id in (COPY, OTHER_COPY):
            router.get(f"{API}/library/files/{file_id}/download").mock(
                return_value=httpx.Response(200, content=INPUT)
            )
        router.get(f"{API}/library/files/{OTHER_BYTES_COPY}/download").mock(
            return_value=httpx.Response(200, content=INPUT + b" changed")
        )
        yield router


def _open(app_settings: Settings, *, bambuddy: bool = True) -> Iterator[TestClient]:
    with TestClient(create_app(app_settings)) as client:
        if bambuddy:
            configure(client)
        yield client


@pytest.fixture
def slice_client(
    settings: Settings, s3: S3Settings, kek_file: Path, bambuddy: respx.MockRouter
) -> Iterator[TestClient]:
    yield from _open(_slice_settings(settings, kek_file, **_s3(s3)))


@pytest.fixture
def slicer(slice_client: TestClient, settings: Settings) -> Iterator[FakeSlicer]:
    with fake_slicer_worker(slice_client, settings.temporal_task_queue_slicer) as fake:
        yield fake


def _state(client: TestClient) -> Any:
    return getattr(client.app.state, STATE_ATTR)  # type: ignore[attr-defined]


def _slicing(client: TestClient) -> Slicing:
    slicing: Slicing = _state(client).components.get(SLICING)
    return slicing


def _content(client: TestClient) -> ContentStore:
    content = _state(client).store.content
    assert isinstance(content, ContentStore)
    return content


def _call[T](client: TestClient, fn: Callable[[], Awaitable[T]]) -> T:
    assert client.portal is not None
    result: T = client.portal.call(fn)
    return result


def _start(
    client: TestClient,
    library_file_id: int = COPY,
    *,
    plan: SlicePlan = PLAN,
    temporal: Any = None,
    copy_sha256: str | None = None,
) -> NativeSlice:
    slicing = _slicing(client)
    starter = slicing.starter
    assert starter is not None

    async def start() -> NativeSlice:
        settings = _state(client).settings_store.load()
        args: dict[str, Any] = {
            "library_file_id": library_file_id,
            "plan": plan,
            "plate_id": 1,
            "subject": SUBJECT,
            "copy_sha256": copy_sha256,
        }
        target = temporal or slicing.temporal()
        if not settings.bambuddy_url:
            return await start_native_slice(target, slicing.store, starter, client=None, **args)
        async with client_for(settings) as bambuddy:
            return await start_native_slice(target, slicing.store, starter, client=bambuddy, **args)

    return _call(client, start)


def _finished(client: TestClient, row: NativeSlice) -> NativeSlice:
    slicing = _slicing(client)

    async def wait() -> NativeSlice:
        with suppress(WorkflowFailureError):  # a cancelled slice ends cancelled
            await slicing.temporal().get_workflow_handle(row.workflow_id).result()
        found = await slicing.store.get(row.id, SUBJECT)
        assert found is not None
        return found

    return _call(client, wait)


def _slice(
    client: TestClient, library_file_id: int = COPY, *, plan: SlicePlan = PLAN
) -> NativeSlice:
    return _finished(client, _start(client, library_file_id, plan=plan))


def _holds(client: TestClient, row: NativeSlice) -> set[str]:
    with _slicing(client).refs.pool.connection() as conn:
        rows = conn.execute(
            "SELECT key FROM blob_refs WHERE holder_kind = %s AND holder_id = %s",
            (HOLDER, str(row.id)),
        ).fetchall()
    return {r["key"] for r in rows}


def _history_activities(client: TestClient, row: NativeSlice) -> list[str]:
    async def names() -> list[str]:
        history = (
            await _slicing(client).temporal().get_workflow_handle(row.workflow_id).fetch_history()
        )
        return [
            e.activity_task_scheduled_event_attributes.activity_type.name
            for e in history.events
            if e.HasField("activity_task_scheduled_event_attributes")
        ]

    return _call(client, names)


def test_a_slice_completes_and_holds_its_blob(slice_client: TestClient, slicer: FakeSlicer) -> None:
    row = _slice(slice_client)

    assert row.status == "completed", row.failure
    assert row.failure is None and row.finished_at is not None
    assert row.warnings == ["a warning"]
    assert row.input_sha256 == hashlib.sha256(INPUT).hexdigest()
    content = _content(slice_client)
    assert row.sliced_blob_key is not None
    stat = _call(slice_client, partial(content.stat, row.sliced_blob_key))
    assert stat is not None
    assert _call(slice_client, partial(content.read, stat.ref)) == SLICED

    (downloaded,) = slicer.downloads
    assert downloaded[0] == INPUT
    machine, process, *filaments = (json.loads(doc) for doc in downloaded[1:])
    assert machine["name"] == "Test Printer 0.4 nozzle" and process["name"] == "leaf"
    assert process["curr_bed_type"] == "Textured PEI Plate" and len(filaments) == 2
    # The slots' colours reach the CLI, which keeps the prime tower by them (#3962).
    assert slicer.inputs[-1].filament_colours == ["#FF0000", "#00FF00"]
    presets = {f"slice-{hashlib.sha256(doc).hexdigest()}" for doc in downloaded[1:]}
    assert _holds(slice_client, row) == {
        row.sliced_blob_key,
        f"slice-{row.input_sha256}",
        *presets,
    }


def _slice_seconds(client: TestClient) -> dict[str, float]:
    """``scadbuddy_native_slice_seconds_count`` by outcome, from the API's scrape."""
    found: dict[str, float] = {}
    for line in exposition(_state(client).metrics.registry).splitlines():
        if line.startswith("scadbuddy_native_slice_seconds_count{"):
            labels, value = line.rsplit(" ", 1)
            found[labels.split('outcome="', 1)[1].split('"', 1)[0]] = float(value)
    return found


def test_a_slice_is_timed_by_its_outcome(slice_client: TestClient, slicer: FakeSlicer) -> None:
    """Task 15: the printing dashboard's "Slice duration" reads this."""
    assert _slice_seconds(slice_client) == {"completed": 0, "failed": 0, "cancelled": 0}
    assert _slice(slice_client).status == "completed"
    slicer.refuse_plate = True
    assert _slice(slice_client, plan=PLAN.model_copy(update={"bed_type": "Cool Plate"})).status == (
        "failed"
    )
    assert _slice_seconds(slice_client) == {"completed": 1, "failed": 1, "cancelled": 0}


def test_a_held_blob_survives_the_blob_sweep(slice_client: TestClient, slicer: FakeSlicer) -> None:
    row = _slice(slice_client)
    assert row.status == "completed" and row.sliced_blob_key is not None
    content, refs = _content(slice_client), _slicing(slice_client).refs
    unheld = _call(
        slice_client,
        partial(content.put, "slice", b"nobody holds me", name="x", scope=BlobScope()),
    )
    time.sleep(0.01)

    removed = _call(slice_client, partial(sweep_content, content, refs, grace=0))

    assert f"slice-{unheld.sha256}" in removed
    assert _call(slice_client, partial(content.stat, row.sliced_blob_key)) is not None
    assert _call(slice_client, partial(content.stat, f"slice-{row.input_sha256}")) is not None


def test_a_validation_failure_fails_once_with_the_stderr_tail(
    slice_client: TestClient, slicer: FakeSlicer
) -> None:
    slicer.refuse_plate = True
    row = _slice(slice_client)
    assert row.status == "failed"
    assert row.failure == "The slicer refused the plate: plate 99 is empty"
    assert row.sliced_blob_key is None
    assert _holds(slice_client, row) == set()
    assert slicer.calls == 1


def test_a_crash_retries_three_times(slice_client: TestClient, slicer: FakeSlicer) -> None:
    slicer.crash_times = 3
    row = _slice(slice_client)
    assert row.status == "completed", row.failure
    assert slicer.calls == 4

    slicer.calls, slicer.crash_times = 0, 4
    failed = _slice(slice_client, OTHER_BYTES_COPY)
    assert failed.status == "failed"
    assert failed.failure == "The slicer failed: segfault"
    assert _holds(slice_client, failed) == set()
    assert slicer.calls == 4


def test_an_expired_url_prepares_again_once(slice_client: TestClient, slicer: FakeSlicer) -> None:
    slicer.expire_times = 1
    row = _slice(slice_client)
    assert row.status == "completed", row.failure
    assert slicer.calls == 2
    names = _history_activities(slice_client, row)
    assert names.count("slice_prepare") == 2
    assert names.count("slice_plate") == 2


def test_another_error_type_hides_its_message(slice_client: TestClient, slicer: FakeSlicer) -> None:
    slicer.worker_errors = 4
    row = _slice(slice_client)
    assert row.status == "failed"
    assert row.failure == "The slicer worker failed (SlicerWorkerError)."
    assert slicer.calls == 4


def test_the_same_bytes_and_presets_reuse_the_slice(
    slice_client: TestClient, slicer: FakeSlicer
) -> None:
    first = _slice(slice_client)
    assert first.status == "completed", first.failure
    calls = slicer.calls

    second = _slice(slice_client, OTHER_COPY)

    assert second.id != first.id and second.workflow_id != first.workflow_id
    assert second.status == "completed", second.failure
    assert second.sliced_blob_key == first.sliced_blob_key
    assert second.warnings == first.warnings
    assert slicer.calls == calls
    assert first.sliced_blob_key in _holds(slice_client, second)


def test_a_recolour_slices_again(slice_client: TestClient, slicer: FakeSlicer) -> None:
    """#3962: the colours reach the CLI and change the sliced file, so the same copy and
    presets in other colours are a slice of their own, sliced with those colours."""
    first = _slice(slice_client)
    assert first.status == "completed", first.failure
    swapped = PLAN.model_copy(update={"filament_colours": ["#00FF00", "#FF0000"]})

    second = _slice(slice_client, plan=swapped)

    assert second.status == "completed", second.failure
    assert second.id != first.id and second.workflow_id != first.workflow_id
    assert slicer.calls == 2
    assert slicer.inputs[-1].filament_colours == ["#00FF00", "#FF0000"]


def test_a_started_slice_starts_once(slice_client: TestClient, slicer: FakeSlicer) -> None:
    """The dialog and the run name one execution (Ruling C2); a finished one is its row."""
    slicer.hold = _call(slice_client, _event)
    first = _start(slice_client)
    again = _start(slice_client)
    assert again.id == first.id and again.workflow_id == first.workflow_id
    _set(slice_client, slicer)
    done = _finished(slice_client, first)
    assert done.status == "completed", done.failure

    after = _start(slice_client)
    assert (after.id, after.status) == (first.id, "completed")
    assert slicer.calls == 1


def _set(client: TestClient, slicer: FakeSlicer) -> None:
    assert client.portal is not None and slicer.hold is not None
    client.portal.call(slicer.hold.set)


async def _event() -> asyncio.Event:
    return asyncio.Event()


def test_progress_reads_the_slice_plate_heartbeat(
    slice_client: TestClient, slicer: FakeSlicer
) -> None:
    slicer.hold = _call(slice_client, _event)
    row = _start(slice_client)
    temporal: Client = _slicing(slice_client).temporal()
    seen: list[SliceProgress | None] = []
    deadline = time.monotonic() + 60
    while time.monotonic() < deadline:
        progress = _call(slice_client, partial(slice_state, temporal, row.workflow_id)).progress
        seen.append(progress)
        if progress is not None and progress.total_percent == 40:
            break
        time.sleep(0.2)
    assert seen[-1] == SliceProgress(
        plate_index=0, plate_count=1, plate_percent=40, total_percent=40, message="Slicing"
    )
    assert all(p is None or p.total_percent in (0, 40) for p in seen)
    # The slicer runs, so the slice no longer prepares its file.
    state = _call(slice_client, partial(slice_state, temporal, row.workflow_id))
    assert state == SliceState(progress=seen[-1], preparing=False)

    _set(slice_client, slicer)
    assert _finished(slice_client, row).status == "completed"
    assert _call(slice_client, partial(slice_state, temporal, row.workflow_id)) == SliceState(
        progress=None, preparing=None
    )


def test_a_slice_whose_prepare_runs_reads_as_preparing(
    slice_client: TestClient, slicer: FakeSlicer, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#10209: the prepare activity is pending, so the state says the slice prepares."""
    store = _slicing(slice_client).store
    running = store.running
    preparing = threading.Event()
    release = threading.Event()

    async def held_running(slice_id: int) -> Any:
        preparing.set()
        await asyncio.to_thread(release.wait, 30)
        return await running(slice_id)

    monkeypatch.setattr(store, "running", held_running)
    row = _start(slice_client)
    assert preparing.wait(60), "the prepare never ran"
    temporal: Client = _slicing(slice_client).temporal()
    try:
        state = _call(slice_client, partial(slice_state, temporal, row.workflow_id))
    finally:
        release.set()
    assert state == SliceState(progress=None, preparing=True)
    assert _finished(slice_client, row).status == "completed"


def test_a_slice_whose_record_runs_reads_as_not_preparing(
    slice_client: TestClient, slicer: FakeSlicer, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#10209: the slicer has finished and the record activity is pending. The read has
    no progress, as a prepare's has none, and says that the slice does not prepare."""
    store = _slicing(slice_client).store
    finish = store.finish
    recording = threading.Event()
    release = threading.Event()

    async def held_finish(slice_id: int, **fields: Any) -> float | None:
        if fields["status"] == "completed":
            recording.set()
            await asyncio.to_thread(release.wait, 30)
        return await finish(slice_id, **fields)

    monkeypatch.setattr(store, "finish", held_finish)
    row = _start(slice_client)
    assert recording.wait(60), "the record never ran"
    temporal: Client = _slicing(slice_client).temporal()
    try:
        state = _call(slice_client, partial(slice_state, temporal, row.workflow_id))
    finally:
        release.set()
    assert state == SliceState(progress=None, preparing=False)
    assert _finished(slice_client, row).status == "completed"


def _payloads(history_json: str) -> list[bytes]:
    return [base64.b64decode(data) for data in re.findall(r'"data":\s*"([^"]*)"', history_json)]


def test_no_bytes_or_presets_in_the_history(slice_client: TestClient, slicer: FakeSlicer) -> None:
    row = _slice(slice_client)
    assert row.status == "completed", row.failure

    async def history() -> str:
        handle = _slicing(slice_client).temporal().get_workflow_handle(row.workflow_id)
        return (await handle.fetch_history()).to_json()

    payloads = _payloads(_call(slice_client, history))
    assert payloads, "the history carries payloads"
    encoded = base64.b64encode(INPUT)
    for payload in payloads:
        assert INPUT not in payload and encoded not in payload
        assert SLICED not in payload
        assert b"layer_height" not in payload


@pytest.fixture
def native_slice_client(
    settings: Settings, s3: S3Settings, kek_file: Path, bambuddy: respx.MockRouter
) -> Iterator[TestClient]:
    yield from _open(_slice_settings(settings, kek_file, **_s3(s3), library_backend="native"))


def test_native_library_input_moves_no_bytes(
    native_slice_client: TestClient, settings: Settings, tmp_path: Path
) -> None:
    client = native_slice_client
    library = _state(client).components.get(PRINT_LIBRARY)
    native: NativeLibrary = library.native
    source = tmp_path / "copy.3mf"
    source.write_bytes(INPUT)
    with source.open("rb") as data:
        uploaded = _call(client, partial(native.upload, source.name, data, None))

    with fake_slicer_worker(client, settings.temporal_task_queue_slicer) as slicer:
        row = _slice(client, uploaded.id)

    assert row.status == "completed", row.failure
    assert slicer.downloads[0][0] == INPUT
    sha = hashlib.sha256(INPUT).hexdigest()
    assert row.input_sha256 == sha
    assert blob_key(uploaded.id) in _holds(client, row)
    assert _call(client, partial(_content(client).stat, f"slice-{sha}")) is None


def test_on_the_local_store_the_slice_fails_saying_why(
    settings: Settings, kek_file: Path, bambuddy: respx.MockRouter
) -> None:
    for client in _open(_slice_settings(settings, kek_file)):
        row = _slice(client)
        assert row.status == "failed"
        assert row.failure is not None and "store_backend" in row.failure


# -- fix round 1: the row's edges -------------------------------------------------------


def _wait_for_slicing(client: TestClient, row: NativeSlice) -> None:
    """Until the fake has beaten: `slice_prepare` has held everything by then."""
    temporal = _slicing(client).temporal()
    deadline = time.monotonic() + 60
    while time.monotonic() < deadline:
        if _call(client, partial(slice_state, temporal, row.workflow_id)).progress is not None:
            return
        time.sleep(0.2)
    pytest.fail("the slice never reached slice_plate")


def _terminate(client: TestClient, row: NativeSlice) -> None:
    async def terminate() -> None:
        handle = _slicing(client).temporal().get_workflow_handle(row.workflow_id)
        await handle.terminate("test")

    _call(client, terminate)


def _sweep_lost(client: TestClient) -> list[int]:
    """The lost-row stop (on the prune Schedule), then the TTL sweep: the ids deleted."""
    slicing = _slicing(client)
    _call(
        client,
        partial(stop_lost_native_slices, slicing.temporal(), slicing.store, timedelta(0)),
    )
    return _call(
        client, partial(sweep_native_slices, slicing.store, finished_older_than=timedelta(hours=1))
    )


def _row(client: TestClient, row: NativeSlice) -> NativeSlice:
    found = _call(client, partial(_slicing(client).store.get, row.id, SUBJECT))
    assert found is not None
    return found


class _Down:
    """A Temporal that refuses every start, as one blipping or the API stopping does."""

    async def start_workflow(self, *args: Any, **kwargs: Any) -> None:
        raise RuntimeError("temporal is down")


class _Recording:
    """A Temporal that records each start's options and starts nothing."""

    def __init__(self) -> None:
        self.starts: list[dict[str, Any]] = []

    async def start_workflow(self, *args: Any, **kwargs: Any) -> None:
        self.starts.append(kwargs)


def test_a_slice_starts_with_the_short_task_timeout(slice_client: TestClient) -> None:
    """#7288: a workflow task the server loses costs 3 s, not Temporal's 10 s default."""
    temporal = _Recording()
    _start(slice_client, temporal=temporal)
    assert [start["task_timeout"] for start in temporal.starts] == [SHORT_TASK_TIMEOUT]


def test_a_start_that_never_reached_temporal_is_swept_failed(
    slice_client: TestClient,
) -> None:
    with pytest.raises(RuntimeError, match="temporal is down"):
        _start(slice_client, temporal=_Down())
    with _slicing(slice_client).store._pool.connection() as conn:
        row = NativeSlice.model_validate(
            conn.execute("SELECT * FROM native_slices ORDER BY id DESC LIMIT 1").fetchone()
        )
    assert row.status == "running"
    _slicing(slice_client).refs.add("slice-orphan", HOLDER, str(row.id))

    assert _sweep_lost(slice_client) == []

    swept = _row(slice_client, row)
    assert (swept.status, swept.failure) == ("failed", "The slice stopped.")
    assert _holds(slice_client, row) == set()


def test_a_terminated_slice_is_swept_failed(slice_client: TestClient, slicer: FakeSlicer) -> None:
    slicer.hold = _call(slice_client, _event)
    row = _start(slice_client)
    _wait_for_slicing(slice_client, row)
    assert _holds(slice_client, row)
    _terminate(slice_client, row)

    _sweep_lost(slice_client)

    swept = _row(slice_client, row)
    assert (swept.status, swept.failure) == ("failed", "The slice stopped.")
    assert _holds(slice_client, row) == set()
    _set(slice_client, slicer)


def test_a_start_joining_a_closing_slice_is_healed_by_the_lost_row_stop(
    slice_client: TestClient, slicer: FakeSlicer
) -> None:
    """The record has written `failed` and the execution is still closing: a start
    joins it (USE_EXISTING). The row reads running at once (Task 12 review I1), with
    nothing behind it once the execution closes, so the lost-row stop fails it."""
    slicer.hold = _call(slice_client, _event)
    row = _start(slice_client)
    _wait_for_slicing(slice_client, row)
    store = _slicing(slice_client).store
    _call(
        slice_client,
        partial(
            store.finish, row.id, status="failed", sliced_blob_key=None, failure="x", warnings=[]
        ),
    )

    joined = _start(slice_client)

    assert (joined.id, joined.status) == (row.id, "running")
    _terminate(slice_client, row)
    _sweep_lost(slice_client)
    assert _row(slice_client, row).status == "failed"
    assert _holds(slice_client, row) == set()
    _set(slice_client, slicer)


def test_a_cancelled_slice_is_recorded_cancelled(
    slice_client: TestClient, slicer: FakeSlicer
) -> None:
    slicer.hold = _call(slice_client, _event)
    row = _start(slice_client)
    _wait_for_slicing(slice_client, row)

    async def cancel() -> BaseException | None:
        handle = _slicing(slice_client).temporal().get_workflow_handle(row.workflow_id)
        await handle.cancel()
        try:
            await handle.result()
        except WorkflowFailureError as error:
            return error.cause
        return None

    cause = _call(slice_client, cancel)

    assert isinstance(cause, CancelledError)
    done = _row(slice_client, row)
    assert (done.status, done.failure) == ("cancelled", "The slice was cancelled.")
    assert _holds(slice_client, row) == set()
    _set(slice_client, slicer)


def test_no_slicer_worker_fails_the_slice_saying_so(slice_client: TestClient) -> None:
    slicing = _slicing(slice_client)
    starter = slicing.starter
    assert starter is not None

    async def start() -> NativeSlice:
        row = await slicing.store.start(
            workflow_id="slice-unserved",
            subject=SUBJECT,
            library_file_id=COPY,
            plate_id=1,
            preset_key="k",
        )
        await slicing.temporal().start_workflow(
            SliceWorkflow.run,
            SliceWorkflowInput(
                slice_id=row.id,
                library_file_id=COPY,
                plan=PLAN,
                plate_id=1,
                # What the start keys PLAN by, or the drift check refuses it first.
                preset_key=native_preset_key(PLAN, 1, starter.profiles.version),
                slicer_queue=f"{starter.slicer_queue}-nobody",
                slicer_wait=timedelta(seconds=5),
            ),
            id=row.workflow_id,
            task_queue=starter.library_queue,
        )
        return row

    started = _call(slice_client, start)
    # #10209: a slice that waits for a slicer worker has left its prepare.
    temporal: Client = slicing.temporal()
    states: list[SliceState] = []
    deadline = time.monotonic() + 60
    while time.monotonic() < deadline:
        states.append(_call(slice_client, partial(slice_state, temporal, started.workflow_id)))
        if states[-1].preparing is False or _row(slice_client, started).status != "running":
            break
        time.sleep(0.05)
    row = _finished(slice_client, started)

    assert SliceState(progress=None, preparing=False) in states
    assert row.status == "failed"
    assert row.failure is not None and row.failure.startswith("No slicer worker took the slice")
    assert _holds(slice_client, row) == set()


def test_a_second_refused_url_fails(slice_client: TestClient, slicer: FakeSlicer) -> None:
    slicer.expire_times = 2
    row = _slice(slice_client)
    assert row.status == "failed"
    assert row.failure == "The slicer worker failed (TransferRefused)."
    names = _history_activities(slice_client, row)
    assert names.count("slice_prepare") == 2 and names.count("slice_plate") == 2
    assert slicer.calls == 2


#: A Bambu Cloud user process: not in the tree, so its values are Bambuddy's.
CLOUD_PLAN = PLAN.model_copy(update={"process_preset": PresetRef(source="cloud", id="PFUS4")})


def test_a_process_preset_changed_since_the_start_is_refused(
    slice_client: TestClient, bambuddy: respx.MockRouter, slicer: FakeSlicer
) -> None:
    bambuddy.get(f"{API}/slicer/presets").respond(200, json={})
    bambuddy.get(f"{API}/local-presets/").respond(200, json={})
    bambuddy.get(f"{API}/slicer/preset-values").mock(
        side_effect=[
            httpx.Response(200, json={"resolved": True, "values": {"layer_height": h}})
            for h in ("0.12", "0.20")
        ]
    )
    row = _slice(slice_client, plan=CLOUD_PLAN)
    assert row.status == "failed"
    assert row.failure == "A preset Bambuddy holds changed while the slice started: slice again."
    assert slicer.calls == 0


LOCAL_FILAMENT_PLAN = PLAN.model_copy(
    update={"filament_presets": [PresetRef(source="local", id="7"), PLAN.filament_presets[1]]}
)


def test_a_bambuddy_local_filament_preset_is_refused_and_not_read(
    slice_client: TestClient, bambuddy: respx.MockRouter, slicer: FakeSlicer
) -> None:
    """#7244: the native slicer reads no Bambuddy local preset; the start refuses it,
    saying to import it, and asks Bambuddy nothing for it."""
    route = bambuddy.get(f"{API}/local-presets/7").respond(404)
    with pytest.raises(ProfileError, match="Import presets from Bambuddy now"):
        _start(slice_client, plan=LOCAL_FILAMENT_PLAN)
    assert route.call_count == 0 and slicer.calls == 0


def test_a_failed_slice_started_again_completes(
    slice_client: TestClient, slicer: FakeSlicer
) -> None:
    slicer.refuse_plate = True
    assert _slice(slice_client).status == "failed"
    slicer.refuse_plate = False

    again = _slice(slice_client)

    assert (again.status, again.failure) == ("completed", None)
    assert slicer.calls == 2


def test_a_lost_put_fails_without_internal_keys(
    slice_client: TestClient, slicer: FakeSlicer
) -> None:
    slicer.wrong_sha = True
    row = _slice(slice_client)
    assert (row.status, row.failure) == ("failed", "The sliced 3MF was lost; slice again.")


def _staging_left(client: TestClient) -> list[str]:
    backend = _state(client).store.content.backend
    assert isinstance(backend, S3ContentBackend)

    async def keys() -> list[str]:
        return [key async for key, _ in backend.staged_objects()]

    return _call(client, keys)


def test_a_slice_that_fails_after_its_upload_leaves_no_staging_object(
    slice_client: TestClient, slicer: FakeSlicer
) -> None:
    """#10764: the record deletes the output the worker PUT, not the day's sweep."""
    slicer.fail_after_put = True
    row = _slice(slice_client)
    assert row.status == "failed"
    assert _staging_left(slice_client) == []


def test_a_refused_upload_then_a_failure_leaves_no_staging_object(
    slice_client: TestClient, slicer: FakeSlicer
) -> None:
    """#10777: the first prepare's staged output goes too, not only the last one's."""
    slicer.expire_after_put_times = 1
    slicer.fail_after_put = True
    row = _slice(slice_client)
    assert row.status == "failed"
    assert slicer.calls == 2
    assert _staging_left(slice_client) == []


def test_a_refused_upload_then_a_slice_leaves_no_staging_object(
    slice_client: TestClient, slicer: FakeSlicer
) -> None:
    """#10777."""
    slicer.expire_after_put_times = 1
    row = _slice(slice_client)
    assert row.status == "completed", row.failure
    assert slicer.calls == 2
    assert _staging_left(slice_client) == []


def test_a_refused_upload_then_a_failed_prepare_leaves_no_staging_object(
    slice_client: TestClient, bambuddy: respx.MockRouter, slicer: FakeSlicer
) -> None:
    """#10830: the prepare after a refused upload fails, and the first prepare's staged
    output still goes."""
    bambuddy.get(f"{API}/slicer/presets").respond(200, json={})
    bambuddy.get(f"{API}/local-presets/").respond(200, json={})
    reads = 0

    def values(request: httpx.Request) -> httpx.Response:
        nonlocal reads
        reads += 1
        # The start's read and the first prepare's agree; the second prepare's differs.
        height = "0.12" if reads <= 2 else "0.20"
        return httpx.Response(200, json={"resolved": True, "values": {"layer_height": height}})

    bambuddy.get(f"{API}/slicer/preset-values").mock(side_effect=values)
    slicer.expire_after_put_times = 1
    row = _slice(slice_client, plan=CLOUD_PLAN)
    assert row.status == "failed"
    assert row.failure == "A preset Bambuddy holds changed while the slice started: slice again."
    assert slicer.calls == 1
    assert _staging_left(slice_client) == []


def test_a_slice_cancelled_after_its_upload_leaves_no_staging_object(
    slice_client: TestClient, slicer: FakeSlicer
) -> None:
    """#10764."""
    slicer.hold_after_put = _call(slice_client, _event)
    row = _start(slice_client)
    deadline = time.monotonic() + 60
    while not _staging_left(slice_client):
        if time.monotonic() > deadline:
            pytest.fail("the slicer never uploaded")
        time.sleep(0.2)

    async def cancel() -> None:
        handle = _slicing(slice_client).temporal().get_workflow_handle(row.workflow_id)
        await handle.cancel()
        with suppress(WorkflowFailureError):
            await handle.result()

    _call(slice_client, cancel)
    assert _row(slice_client, row).status == "cancelled"
    assert _staging_left(slice_client) == []
    hold = slicer.hold_after_put
    assert slice_client.portal is not None
    slice_client.portal.call(hold.set)


def test_a_gone_bambuddy_copy_says_so(
    slice_client: TestClient, bambuddy: respx.MockRouter, slicer: FakeSlicer
) -> None:
    bambuddy.get(f"{API}/library/files/{GONE_COPY}/download").respond(
        404, json={"detail": "File not found"}
    )
    row = _slice(slice_client, GONE_COPY)
    assert row.status == "failed" and row.failure is not None
    assert not row.failure.startswith("Preparing the slice failed")
    assert str(GONE_COPY) in row.failure


@pytest.fixture
def native_alone_client(
    settings: Settings, s3: S3Settings, kek_file: Path, bambuddy: respx.MockRouter
) -> Iterator[TestClient]:
    """The native library with no Bambuddy configured at all."""
    yield from _open(
        _slice_settings(settings, kek_file, **_s3(s3), library_backend="native"), bambuddy=False
    )


def _native_upload(client: TestClient, tmp_path: Path) -> int:
    native: NativeLibrary = _state(client).components.get(PRINT_LIBRARY).native
    source = tmp_path / "copy.3mf"
    source.write_bytes(INPUT)
    with source.open("rb") as data:
        uploaded = _call(client, partial(native.upload, source.name, data, None))
    return uploaded.id


def test_standard_presets_slice_with_no_bambuddy(
    native_alone_client: TestClient, settings: Settings, tmp_path: Path
) -> None:
    client = native_alone_client
    file_id = _native_upload(client, tmp_path)
    with fake_slicer_worker(client, settings.temporal_task_queue_slicer) as slicer:
        row = _slice(client, file_id)
    assert row.status == "completed", row.failure
    assert slicer.calls == 1


def test_a_preset_that_needs_bambuddy_says_none_is_configured(
    native_alone_client: TestClient, tmp_path: Path
) -> None:
    file_id = _native_upload(native_alone_client, tmp_path)
    with pytest.raises(ProfileError, match="needs Bambuddy, and none is configured"):
        _start(native_alone_client, file_id, plan=CLOUD_PLAN)


# -- re-review: the cancel's edges and a swept row ---------------------------------------


def test_a_cancel_during_the_record_is_still_recorded_cancelled(
    slice_client: TestClient, slicer: FakeSlicer, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Re-review N3: the cancel lands while the slice's own record runs."""
    store = _slicing(slice_client).store
    finish = store.finish
    recording = threading.Event()
    release = threading.Event()

    async def held_finish(slice_id: int, **fields: Any) -> None:
        if fields["status"] == "completed":
            recording.set()
            await asyncio.to_thread(release.wait, 30)
        await finish(slice_id, **fields)

    monkeypatch.setattr(store, "finish", held_finish)
    row = _start(slice_client)
    assert recording.wait(60), "the record never ran"

    async def cancel() -> BaseException | None:
        handle = _slicing(slice_client).temporal().get_workflow_handle(row.workflow_id)
        await handle.cancel()
        release.set()
        try:
            await handle.result()
        except WorkflowFailureError as error:
            return error.cause
        return None

    assert isinstance(_call(slice_client, cancel), CancelledError)
    done = _row(slice_client, row)
    assert (done.status, done.failure) == ("cancelled", "The slice was cancelled.")
    assert _holds(slice_client, row) == set()


def test_a_cancel_from_the_worker_alone_is_a_failure(
    slice_client: TestClient, slicer: FakeSlicer
) -> None:
    """Re-review N4: no cancel was asked of the workflow, so the execution and the row
    agree that the slice failed. The server does not take the fake's cancel, which nothing
    asked for, so each attempt ends at the heartbeat timeout: a short one here (#4403),
    where the 60 s default made this test 248 s. Started by hand, not through the route,
    since only `SliceWorkflowInput` names the heartbeat; the route path is covered by the
    tests that slice through it. The attempts are read from the history, not from the
    fake's calls: an attempt that the worker starts late (a process stall of about 2 s
    before the fake runs) ends at the heartbeat timeout with no call to the fake, so the
    fake can count fewer calls than the attempts that ran (#9025)."""
    slicer.self_cancel = True
    slicing = _slicing(slice_client)
    starter = slicing.starter
    assert starter is not None

    async def outcome() -> tuple[NativeSlice, str, int, int]:
        row = await slicing.store.start(
            workflow_id="slice-self-cancelled",
            subject=SUBJECT,
            library_file_id=COPY,
            plate_id=1,
            preset_key="k",
        )
        handle = await slicing.temporal().start_workflow(
            SliceWorkflow.run,
            SliceWorkflowInput(
                slice_id=row.id,
                library_file_id=COPY,
                plan=PLAN,
                plate_id=1,
                preset_key=native_preset_key(PLAN, 1, starter.profiles.version),
                slicer_queue=starter.slicer_queue,
                slice_heartbeat=timedelta(seconds=2),
            ),
            id=row.workflow_id,
            task_queue=starter.library_queue,
        )
        await handle.result()
        status = (await handle.describe()).status
        assert status is not None
        # The server writes one started event for the slice, with the last attempt's
        # number, and one closing event with the retry state.
        scheduled: set[int] = set()
        attempt = 0
        retry_state = RetryState.RETRY_STATE_UNSPECIFIED
        async for event in handle.fetch_history_events():
            if event.event_type == EventType.EVENT_TYPE_ACTIVITY_TASK_SCHEDULED:
                attributes = event.activity_task_scheduled_event_attributes
                if attributes.activity_type.name == SLICE_PLATE:
                    scheduled.add(event.event_id)
            elif event.event_type == EventType.EVENT_TYPE_ACTIVITY_TASK_STARTED:
                started = event.activity_task_started_event_attributes
                if started.scheduled_event_id in scheduled:
                    attempt = started.attempt
            elif event.event_type == EventType.EVENT_TYPE_ACTIVITY_TASK_TIMED_OUT:
                timed_out = event.activity_task_timed_out_event_attributes
                if timed_out.scheduled_event_id in scheduled:
                    retry_state = timed_out.retry_state
            elif event.event_type == EventType.EVENT_TYPE_ACTIVITY_TASK_FAILED:
                failed = event.activity_task_failed_event_attributes
                if failed.scheduled_event_id in scheduled:
                    retry_state = failed.retry_state
        return row, status.name, attempt, retry_state

    row, status, attempt, retry_state = _call(slice_client, outcome)
    assert status == "COMPLETED"
    done = _row(slice_client, row)
    assert done.status == "failed"
    assert done.failure is not None and done.failure.startswith("The slicer worker failed")
    assert attempt == SLICE_RETRY.maximum_attempts
    assert retry_state == RetryState.RETRY_STATE_MAXIMUM_ATTEMPTS_REACHED
    assert 1 <= slicer.calls <= SLICE_RETRY.maximum_attempts


def test_an_execution_whose_row_was_swept_takes_no_hold(slice_client: TestClient) -> None:
    """Re-review N2: the row is gone before the execution's first activity."""
    slicing = _slicing(slice_client)
    starter = slicing.starter
    assert starter is not None

    async def run() -> tuple[int, Any]:
        row = await slicing.store.start(
            workflow_id="slice-swept",
            subject=SUBJECT,
            library_file_id=COPY,
            plate_id=1,
            preset_key="k",
        )
        with slicing.store._pool.connection() as conn:
            conn.execute("DELETE FROM native_slices WHERE id = %s", (row.id,))
        handle = await slicing.temporal().start_workflow(
            SliceWorkflow.run,
            SliceWorkflowInput(
                slice_id=row.id,
                library_file_id=COPY,
                plan=PLAN,
                plate_id=1,
                preset_key=native_preset_key(PLAN, 1, starter.profiles.version),
                slicer_queue=starter.slicer_queue,
            ),
            id=row.workflow_id,
            task_queue=starter.library_queue,
        )
        return row.id, await handle.result()

    slice_id, result = _call(slice_client, run)

    assert result.status == "failed"
    assert result.failure == "The slice's record is gone: slice again."
    with slicing.refs.pool.connection() as conn:
        held = conn.execute(
            "SELECT count(*) AS n FROM blob_refs WHERE holder_kind = %s AND holder_id = %s",
            (HOLDER, str(slice_id)),
        ).fetchone()
    assert held is not None and held["n"] == 0


# -- Task 12 review: the copy named by its bytes, a native id where none serves ---------


def test_a_copy_whose_bytes_changed_since_the_start_is_refused(
    slice_client: TestClient, slicer: FakeSlicer
) -> None:
    """Task 12 review M6: a reused Bambuddy id with other bytes than the start read is
    another copy: the slice is refused, never made of the wrong file."""
    row = _finished(slice_client, _start(slice_client, copy_sha256="0" * 64))
    assert (row.status, row.failure) == (
        "failed",
        "The copy changed while the slice started: slice again.",
    )
    assert slicer.calls == 0 and _holds(slice_client, row) == set()


def test_the_copys_own_bytes_slice(slice_client: TestClient, slicer: FakeSlicer) -> None:
    row = _slice_with(slice_client, hashlib.sha256(INPUT).hexdigest())
    assert row.status == "completed", row.failure


def _slice_with(client: TestClient, sha: str) -> NativeSlice:
    return _finished(client, _start(client, copy_sha256=sha))


def test_a_native_id_where_the_native_library_does_not_serve_is_refused(
    slice_client: TestClient, slicer: FakeSlicer
) -> None:
    """Task 12 review M3: on ``library_backend=bambuddy`` a native id is refused by
    name, never downloaded from Bambuddy."""
    row = _slice(slice_client, NATIVE_ID_BASE + 5)
    assert row.status == "failed"
    assert row.failure == (
        f"library file {NATIVE_ID_BASE + 5} is in ScadBuddy's own library, which does not"
        " serve here"
    )
    assert slicer.calls == 0


# -- #9992: the filament presets' process values ----------------------------------------

#: A two-colour copy (slot 1 a 40x40x4 base, slot 2 a 20x20x6 block) under two ids.
VALUES_COPY = 45
VALUES_OTHER = 46
#: Slot 1's preset: a part key, a speed set print-wide and a key with no careful order.
ONE: dict[str, Any] = {
    **SILK,
    "name": "One",
    "process_overrides": {
        "outer_wall_speed": "100",
        "initial_layer_speed": "30",
        "brim_width": "3",
    },
}
TWO: dict[str, Any] = {
    **SILK,
    "name": "Two",
    "process_overrides": {
        "outer_wall_speed": "150",
        "initial_layer_speed": "50",
        "brim_width": "5",
    },
}
VALUES_PLAN = PLAN.model_copy(
    update={
        "filament_presets": [
            PresetRef(source="local", id="sb-1"),
            PresetRef(source="local", id="sb-2"),
        ],
        "filament_process_values": True,
    }
)


def _with_values(client: TestClient, router: respx.MockRouter, copy: bytes) -> None:
    """Bambuddy serves ``copy`` as `VALUES_COPY` and `VALUES_OTHER`; the slice reads
    ScadBuddy's presets 1 (`ONE`) and 2 (`TWO`) from memory."""
    for file_id in (VALUES_COPY, VALUES_OTHER):
        router.get(f"{API}/library/files/{file_id}/download").mock(
            return_value=httpx.Response(200, content=copy)
        )
    profiles = _slicing(client).profiles
    assert profiles is not None
    profiles.own = MemoryOwn({1: ONE, 2: TWO})


def _sliced(slicer: FakeSlicer) -> tuple[bytes, dict[str, Any]]:
    """The input 3MF and the process file the last slice downloaded."""
    downloaded = slicer.downloads[-1]
    process: dict[str, Any] = json.loads(downloaded[2])
    return downloaded[0], process


def _built_process(client: TestClient, plan: SlicePlan) -> dict[str, Any]:
    """The process file `build_presets` makes for ``plan``, before the prepare's values."""
    profiles = _slicing(client).profiles
    assert profiles is not None

    async def build() -> dict[str, Any]:
        process: dict[str, Any] = json.loads((await build_presets(plan, profiles, None)).process)
        return process

    return _call(client, build)


def test_each_slot_gets_its_own_presets_part_values(
    slice_client: TestClient, slicer: FakeSlicer, bambuddy: respx.MockRouter, tmp_path: Path
) -> None:
    copy = two_colours(tmp_path)
    _with_values(slice_client, bambuddy, copy)

    row = _slice(slice_client, VALUES_COPY, plan=VALUES_PLAN)

    assert row.status == "completed", row.failure
    assert row.warnings == ["a warning"]
    sent, _ = _sliced(slicer)
    assert sent != copy
    written = model_settings(sent)
    assert part_values(written, "outer_wall_speed") == [(1, ["100"]), (2, ["150"])]
    # A print-wide key goes on no part.
    assert part_values(written, "initial_layer_speed") == [(1, []), (2, [])]
    # The input is a held blob of its own; the row keeps the copy's sha.
    sha = hashlib.sha256(copy).hexdigest()
    assert row.input_sha256 == sha
    assert {f"slice-{sha}", f"slice-{hashlib.sha256(sent).hexdigest()}"} <= _holds(
        slice_client, row
    )


def test_the_dialogs_part_setting_wins(
    slice_client: TestClient, slicer: FakeSlicer, bambuddy: respx.MockRouter, tmp_path: Path
) -> None:
    copy = with_part_settings(two_colours(tmp_path), ((1, (("outer_wall_speed", "77"),)),))
    _with_values(slice_client, bambuddy, copy)

    row = _slice(slice_client, VALUES_COPY, plan=VALUES_PLAN)

    assert row.status == "completed", row.failure
    sent, _ = _sliced(slicer)
    assert part_values(model_settings(sent), "outer_wall_speed") == [(1, ["77"]), (2, ["150"])]


def test_a_plan_override_beats_the_filament_value(
    slice_client: TestClient, slicer: FakeSlicer, bambuddy: respx.MockRouter, tmp_path: Path
) -> None:
    _with_values(slice_client, bambuddy, two_colours(tmp_path))
    plan = VALUES_PLAN.model_copy(
        update={"process_overrides": {"outer_wall_speed": "90", "initial_layer_speed": "20"}}
    )

    row = _slice(slice_client, VALUES_COPY, plan=plan)

    assert row.status == "completed", row.failure
    sent, process = _sliced(slicer)
    # Per part: no default is written, so the process file's override applies.
    assert part_values(model_settings(sent), "outer_wall_speed") == [(1, []), (2, [])]
    assert process["outer_wall_speed"] == ["90", "90"]
    # Print-wide: the plan's value, never the filament's.
    assert process["initial_layer_speed"] == "20"
    assert process["brim_width"] == "3"


def test_print_wide_values_go_into_the_process_file(
    slice_client: TestClient, slicer: FakeSlicer, bambuddy: respx.MockRouter, tmp_path: Path
) -> None:
    _with_values(slice_client, bambuddy, two_colours(tmp_path))

    row = _slice(slice_client, VALUES_COPY, plan=VALUES_PLAN)

    assert row.status == "completed", row.failure
    _, process = _sliced(slicer)
    built = _built_process(slice_client, VALUES_PLAN)
    # The lowest speed of the slots; a key with no order takes the larger slot's (slot 1).
    assert process == {**built, "initial_layer_speed": "30", "brim_width": "3"}
    # A part key is not written print-wide.
    assert process["outer_wall_speed"] == ["200", "200"]


def _big_second_slot(tmp_path: Path) -> bytes:
    """Two colours where slot 2 (a 40x40x10 block) is far larger than slot 1 (a 10x10x2
    plate), so the larger slot is not slot 1."""
    out = tmp_path / "big-second.3mf"
    write_bambu_3mf(
        [
            ColourPart(1, "Color 1", "#FFFFFF", trimesh.creation.box((10, 10, 2))),
            ColourPart(2, "Color 2", "#800080", trimesh.creation.box((40, 40, 10))),
        ],
        out,
        thumbnails=None,
    )
    return out.read_bytes()


def test_the_slot_volumes_choose_the_print_wide_value(
    slice_client: TestClient, slicer: FakeSlicer, bambuddy: respx.MockRouter, tmp_path: Path
) -> None:
    _with_values(slice_client, bambuddy, _big_second_slot(tmp_path))

    row = _slice(slice_client, VALUES_COPY, plan=VALUES_PLAN)

    assert row.status == "completed", row.failure
    _, process = _sliced(slicer)
    # `brim_width` has no careful order: slot 2 prints more, so its value wins; with no
    # volumes the lowest slot's ("3") would.
    assert process["brim_width"] == "5"
    assert process["initial_layer_speed"] == "30"


def test_a_copy_whose_parts_cannot_be_written_keeps_the_input_and_the_print_wide_values(
    slice_client: TestClient,
    slicer: FakeSlicer,
    bambuddy: respx.MockRouter,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def refuse(*_: object, **__: object) -> bytes:
        raise PartSettingsUnwritableError("a part did not take outer_wall_speed")

    monkeypatch.setattr(process_values, "with_part_defaults", refuse)
    copy = two_colours(tmp_path)
    _with_values(slice_client, bambuddy, copy)

    row = _slice(slice_client, VALUES_COPY, plan=VALUES_PLAN)

    assert row.status == "completed", row.failure
    assert row.warnings == [FILAMENT_PARTS_SKIPPED, "a warning"]
    sent, process = _sliced(slicer)
    assert sent == copy
    assert process["initial_layer_speed"] == "30"
    assert process["brim_width"] == "3"


def test_a_copy_with_no_model_settings_says_its_part_values_were_skipped(
    slice_client: TestClient, slicer: FakeSlicer, bambuddy: respx.MockRouter, tmp_path: Path
) -> None:
    """A copy with no `model_settings.config` has no part to take the per-part values, so
    the slice says it skipped them; the print-wide values still apply (#9992 review M8)."""
    copy = without_model_settings(two_colours(tmp_path))
    _with_values(slice_client, bambuddy, copy)

    row = _slice(slice_client, VALUES_COPY, plan=VALUES_PLAN)

    assert row.status == "completed", row.failure
    assert row.warnings == [FILAMENT_PARTS_SKIPPED, "a warning"]
    sent, process = _sliced(slicer)
    assert sent == copy
    assert process["initial_layer_speed"] == "30"


def test_a_copy_with_no_volumes_still_gets_its_part_values(
    slice_client: TestClient,
    slicer: FakeSlicer,
    bambuddy: respx.MockRouter,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A mesh past the triangle cap gives no volumes, but its parts are writable."""
    monkeypatch.setattr(bambu3mf, "MAX_VOLUME_TRIANGLES", 5)
    copy = two_colours(tmp_path)
    assert slot_volumes(copy, 1) is None
    _with_values(slice_client, bambuddy, copy)

    row = _slice(slice_client, VALUES_COPY, plan=VALUES_PLAN)

    assert row.status == "completed", row.failure
    assert row.warnings == ["a warning"]
    sent, process = _sliced(slicer)
    assert part_values(model_settings(sent), "outer_wall_speed") == [(1, ["100"]), (2, ["150"])]
    # With no volumes, a key with no order takes the lowest slot's value.
    assert process["brim_width"] == "3"
    assert process["initial_layer_speed"] == "30"


def test_off_applies_nothing(
    slice_client: TestClient, slicer: FakeSlicer, bambuddy: respx.MockRouter, tmp_path: Path
) -> None:
    copy = two_colours(tmp_path)
    _with_values(slice_client, bambuddy, copy)
    off = VALUES_PLAN.model_copy(update={"filament_process_values": False})

    row = _slice(slice_client, VALUES_COPY, plan=off)

    assert row.status == "completed", row.failure
    sent, process = _sliced(slicer)
    assert sent == copy
    assert f"slice-{hashlib.sha256(copy).hexdigest()}" in _holds(slice_client, row)
    assert process == _built_process(slice_client, off)
    assert "initial_layer_speed" not in process
    assert "/filament_values_" not in row.preset_key


def test_a_painted_copy_takes_print_wide_values_only(
    slice_client: TestClient, slicer: FakeSlicer, bambuddy: respx.MockRouter, tmp_path: Path
) -> None:
    """A painted part prints in several slots' filaments, so no one slot's per-part
    values may set it: the copy is sliced as it is, with the warning."""
    box = trimesh.creation.box((10, 10, 10))
    codes = ("8",) + ("",) * (len(box.faces) - 1)
    out = tmp_path / "painted.3mf"
    write_bambu_3mf(
        [
            ColourPart(1, "Color 1", "#FF0000", box, Paint(codes, ("#FF0000", "#00FF00"))),
            ColourPart(2, "Color 2", "#00FF00", trimesh.creation.box((5, 5, 5))),
        ],
        out,
        thumbnails=None,
    )
    copy = out.read_bytes()
    _with_values(slice_client, bambuddy, copy)

    row = _slice(slice_client, VALUES_COPY, plan=VALUES_PLAN)

    assert row.status == "completed", row.failure
    assert row.warnings == [FILAMENT_PARTS_SKIPPED, "a warning"]
    sent, process = _sliced(slicer)
    assert sent == copy
    assert process["initial_layer_speed"] == "30"
    # With no volumes, a key with no order takes the lowest slot's value.
    assert process["brim_width"] == "3"


def test_a_reuse_keeps_the_copys_sha(
    slice_client: TestClient, slicer: FakeSlicer, bambuddy: respx.MockRouter, tmp_path: Path
) -> None:
    copy = two_colours(tmp_path)
    _with_values(slice_client, bambuddy, copy)
    first = _slice(slice_client, VALUES_COPY, plan=VALUES_PLAN)
    assert first.status == "completed", first.failure
    calls = slicer.calls

    second = _slice(slice_client, VALUES_OTHER, plan=VALUES_PLAN)

    assert second.status == "completed", second.failure
    assert first.input_sha256 == second.input_sha256 == hashlib.sha256(copy).hexdigest()
    assert second.sliced_blob_key == first.sliced_blob_key
    assert second.warnings == first.warnings
    assert slicer.calls == calls


def test_the_start_key_is_the_prepare_key_with_values(
    slice_client: TestClient, slicer: FakeSlicer, bambuddy: respx.MockRouter, tmp_path: Path
) -> None:
    """The key the start names a slice by is the one `slice_prepare` builds, filament
    process values included (#9992 Ruling 9): a drift would refuse every such slice."""
    _with_values(slice_client, bambuddy, two_colours(tmp_path))
    starter = _slicing(slice_client).starter
    assert starter is not None
    profiles = starter.profiles

    async def keys() -> tuple[str, str]:
        files = await build_presets(VALUES_PLAN, profiles, None)
        prepared = native_preset_key(
            VALUES_PLAN, 1, profiles.version, files.from_bambuddy, files.filament_process_values
        )
        return await native_slice_key(starter, VALUES_PLAN, 1, None), prepared

    started, prepared = _call(slice_client, keys)
    row = _slice(slice_client, VALUES_COPY, plan=VALUES_PLAN)

    assert row.status == "completed", row.failure
    assert row.preset_key == started == prepared
    assert "/filament_values_1=" in started and "/filament_values_2=" in started
