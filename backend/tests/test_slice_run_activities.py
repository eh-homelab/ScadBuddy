"""`RunActivities` and the run's native-slice mapping, without Temporal (plan
2026-10-16 Task 13 review M1, M2, M3, M5): stubs for the slicer, the store and the
libraries."""

from __future__ import annotations

import asyncio
import hashlib
import logging
from collections.abc import AsyncIterator
from datetime import UTC, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from typing import Any, BinaryIO, cast

import pytest
from temporalio.exceptions import (
    ActivityError,
    ApplicationError,
    RetryState,
    TimeoutError,
    TimeoutType,
)
from temporalio.testing import ActivityEnvironment

from scadbuddy.bambuddy.dispatch import SlicePlan
from scadbuddy.bambuddy.models import PresetRef
from scadbuddy.bambuddy.print_run import PlannedRun
from scadbuddy.core import heartbeat
from scadbuddy.print_library.ids import NATIVE_ID_BASE
from scadbuddy.print_library.store import file_type_of
from scadbuddy.slicing.store import NativeSlice
from scadbuddy.workflows import printing, slicing_activities
from scadbuddy.workflows.print_models import NativeSliced, SlicedUploadInput, SliceRunInput
from scadbuddy.workflows.slicing import SLICE_ROUND, failure_status, slice_failure
from scadbuddy.workflows.slicing_activities import RunActivities, SliceActivities, _refused
from scadbuddy.workflows.slicing_models import SLICE_REFUSED, SliceWorkflowInput

COPY = NATIVE_ID_BASE + 7
#: Any starter: these tests never reach the start.
STARTER = object()
PLAN = SlicePlan(
    printer_preset=PresetRef(source="standard", id="Test Printer 0.4 nozzle"),
    process_preset=PresetRef(source="standard", id="leaf"),
    filament_presets=[PresetRef(source="standard", id="Test PETG")],
    filament_colours=["#FF0000"],
    bed_type="Textured PEI Plate",
)


class _Content:
    def __init__(self, spool: Path, payload: bytes) -> None:
        self.spool = spool
        self.payload = payload

    async def stat(self, key: str) -> Any:
        return SimpleNamespace(ref=SimpleNamespace(sha256="0" * 64, size=len(self.payload)))

    async def get(self, ref: Any) -> AsyncIterator[bytes]:
        yield self.payload


class _Native:
    def __init__(self, subject: str | None = "out-1") -> None:
        self.uploads: list[tuple[str, bytes, int | None]] = []
        self.subjects: list[str] = []
        self.subject = subject

    async def library_file(self, file_id: int) -> Any:
        assert file_id == COPY
        return SimpleNamespace(id=COPY, filename="demo-elan.3mf", file_hash=None)

    async def subject_of(self, file_id: int) -> str | None:
        assert file_id == COPY
        return self.subject

    async def upload(
        self, filename: str, data: BinaryIO, folder_id: int | None, *, print_subject: str
    ) -> Any:
        self.uploads.append((filename, data.read(), folder_id))
        self.subjects.append(print_subject)
        return SimpleNamespace(id=COPY + 1)


def _activities(tmp_path: Path, *, native: Any = None, serving: Any = None) -> RunActivities:
    slicing: Any = SimpleNamespace(
        starter=STARTER,
        store=None,
        core=SimpleNamespace(store=SimpleNamespace(content=_Content(tmp_path, b"sliced"))),
    )

    async def serving_native() -> Any:
        if serving is not None:
            return await serving()
        return native

    library: Any = SimpleNamespace(serving_native=serving_native)
    settings: Any = SimpleNamespace(load=lambda: SimpleNamespace(bambuddy_url=None))
    return RunActivities(slicing, library, lambda: settings)


async def test_a_native_copys_sliced_file_goes_to_the_native_library(tmp_path: Path) -> None:
    """Review M5: the native-library branch, named and filed beside the copy."""
    native = _Native()
    run = _activities(tmp_path, native=native)
    planned = PlannedRun.model_construct(library_file_id=COPY, folder_id=NATIVE_ID_BASE + 3)
    sliced = NativeSliced(slice_id=1, preset_key="k", sliced_blob_key="native-slice-1")

    uploaded = await ActivityEnvironment().run(
        run.print_sliced_upload, SlicedUploadInput(planned=planned, plate_id=2, sliced=sliced)
    )

    assert uploaded == COPY + 1
    ((name, body, folder),) = native.uploads
    assert (body, folder) == (b"sliced", NATIVE_ID_BASE + 3)
    # Typed by its name as Bambuddy's own slices are (`.gcode.3mf`), so both libraries
    # list it as sliced, not as a 3MF to slice (the native library reads the type from
    # the name, `print_library/store.py` `file_type_of`).
    assert file_type_of(name) == "gcode.3mf"
    assert name == "demo-elan.plate2.gcode.3mf"
    # #4337: the slice lives as long as its copy, by the copy's subject.
    assert native.subjects == ["out-1"]


async def test_a_library_files_own_slice_carries_its_library_subject(tmp_path: Path) -> None:
    """#4337: a library file printed as it is carries no subject of its own; its slice
    is the run's, under the file's ``library:<id>`` subject."""
    native = _Native(subject=None)
    run = _activities(tmp_path, native=native)
    planned = PlannedRun.model_construct(library_file_id=COPY, folder_id=None)
    sliced = NativeSliced(slice_id=1, preset_key="k", sliced_blob_key="native-slice-1")

    await ActivityEnvironment().run(
        run.print_sliced_upload, SlicedUploadInput(planned=planned, plate_id=1, sliced=sliced)
    )

    assert native.subjects == [f"library:{COPY}"]


async def test_the_runs_own_subject_marks_its_slice(tmp_path: Path) -> None:
    """#4337 review: the run names its subject, which marks the slice whatever became of
    the copy since (a person moved it, and it carries none)."""
    native = _Native(subject=None)
    run = _activities(tmp_path, native=native)
    planned = PlannedRun.model_construct(library_file_id=COPY, folder_id=None)
    sliced = NativeSliced(slice_id=1, preset_key="k", sliced_blob_key="native-slice-1")

    await ActivityEnvironment().run(
        run.print_sliced_upload,
        SlicedUploadInput(planned=planned, plate_id=1, sliced=sliced, subject="out-9"),
    )

    assert native.subjects == ["out-9"]


async def test_slice_run_beats_before_its_wait(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Review M1: what runs before the wait (settings, the copy's read, the presets, the
    start) beats too, so a slow Bambuddy does not time the attempt out."""
    monkeypatch.setattr(heartbeat, "HEARTBEAT_EVERY", 0.05)

    async def slow() -> Any:
        await asyncio.sleep(0.3)
        raise RuntimeError("stop here")

    run = _activities(tmp_path, serving=slow)
    beats: list[Any] = []
    env = ActivityEnvironment()
    env.on_heartbeat = lambda *details: beats.append(details)
    with pytest.raises(RuntimeError, match="stop here"):
        await env.run(
            run.slice_run,
            SliceRunInput(library_file_id=COPY, plan=PLAN, plate_id=1, subject="out-1"),
        )
    assert beats


@pytest.mark.parametrize(
    ("error", "expected"),
    [
        (_refused("plate 99 is empty"), 422),
        (_refused("The slice's record is gone: slice again.", status=409), 409),
        (_refused("the native slicer needs Bambu Studio's profiles", status=503), 503),
        (
            ApplicationError(
                "x", {"exit_code": 4, "stderr_tail": "bad"}, type="SlicerError", non_retryable=True
            ),
            502,
        ),
        (ApplicationError("x", type="SomethingElse"), 502),
    ],
)
def test_failure_status(error: ApplicationError, expected: int) -> None:
    """Review M3: only the plan's refusals are 422; a slice to start again is 409, the
    server's own lack 503, any other failure 502."""
    assert error.type in (SLICE_REFUSED, "SlicerError", "SomethingElse")
    assert failure_status(error) == expected


def _slicer_error(**details: object) -> ApplicationError:
    return ApplicationError("x", details, type="SlicerError")


@pytest.mark.parametrize(
    ("details", "expected"),
    [
        ({"exit_code": 139, "stderr_tail": "segfault\n"}, "The slicer failed: segfault"),
        (
            {"exit_code": 192, "stderr_tail": "plate 99 is empty"},
            "The slicer refused the plate: plate 99 is empty",
        ),
        # #4638: an empty plate's reason is only in the CLI's log, never on stderr.
        (
            {
                "exit_code": 206,
                "stderr_tail": "",
                "errors": "plate 2: Nothing to be sliced, Either the print is empty",
            },
            "The slicer failed: plate 2: Nothing to be sliced, Either the print is empty",
        ),
        # stderr, when it says anything, is still what is reported.
        (
            {"exit_code": 156, "stderr_tail": "The print is empty.", "errors": "partplate 5"},
            "The slicer failed: The print is empty.",
        ),
        # Neither says why: the exit code does, never a bare "The slicer failed:".
        (
            {"exit_code": 206, "stderr_tail": " \n", "errors": ""},
            "The slicer failed (exit code 206).",
        ),
        ({}, "The slicer failed."),
    ],
)
def test_a_failed_slice_says_why(details: dict[str, object], expected: str) -> None:
    assert slice_failure(_slicer_error(**details), "slicer") == expected


def _timed_out(kind: TimeoutType, retry_state: RetryState = RetryState.TIMEOUT) -> ActivityError:
    error = ActivityError(
        "activity timed out",
        scheduled_event_id=1,
        started_event_id=2,
        identity="test",
        activity_type="slice_run",
        activity_id="1",
        retry_state=retry_state,
    )
    error.__cause__ = TimeoutError("timed out", type=kind, last_heartbeat_details=[])
    return error


def test_a_slice_past_the_runs_bound_is_named_and_retryable() -> None:
    """Review M2: a slice that outlives every ``slice_run`` attempt fails the run with a
    504 that says to print again (which joins the slice), never the unexpected 500."""
    problem = printing.outlived_slice(_timed_out(TimeoutType.SCHEDULE_TO_CLOSE))
    assert problem is not None
    from scadbuddy.workflows.problems import problem_of

    found = problem_of(problem)
    assert found.status == 504
    assert "print again" in found.detail
    # Task 14/15 review M1: the last attempt's own timeout, whose retry would land past
    # the bound, is the bound too.
    assert printing.outlived_slice(_timed_out(TimeoutType.HEARTBEAT)) is not None
    assert (
        printing.outlived_slice(_timed_out(TimeoutType.HEARTBEAT, RetryState.NON_RETRYABLE_FAILURE))
        is None
    )


def test_slice_run_retries_for_one_round_of_the_slice() -> None:
    """Review M2, and the Task 14/15 ruling: rejoining is idempotent, so anything not a
    deliberate refusal retries (review I1: never by type), until about one realistic
    round of the slice; then the run's 504 sends the user to print again."""
    assert printing.SLICE_RUN_RETRY.maximum_attempts == 0
    assert not printing.SLICE_RUN_RETRY.non_retryable_error_types
    assert SLICE_ROUND <= printing.SLICE_RUN_BOUND <= SLICE_ROUND + timedelta(minutes=15)
    assert timedelta(hours=4) <= printing.SLICE_RUN_BOUND <= timedelta(hours=5)


async def test_the_sliced_upload_beats_while_it_uploads(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Task 13 review I1 (the slow-upload half): an upload longer than the heartbeat
    interval beats, so only a dead worker times it out, not a large plate."""
    monkeypatch.setattr(heartbeat, "HEARTBEAT_EVERY", 0.05)

    class Slow(_Native):
        async def upload(
            self, filename: str, data: BinaryIO, folder_id: int | None, *, print_subject: str
        ) -> Any:
            await asyncio.sleep(0.3)
            return await super().upload(filename, data, folder_id, print_subject=print_subject)

    run = _activities(tmp_path, native=Slow())
    beats: list[Any] = []
    env = ActivityEnvironment()
    env.on_heartbeat = lambda *details: beats.append(details)
    planned = PlannedRun.model_construct(library_file_id=COPY, folder_id=None)
    sliced = NativeSliced(slice_id=1, preset_key="k", sliced_blob_key="native-slice-1")

    await env.run(
        run.print_sliced_upload, SlicedUploadInput(planned=planned, plate_id=1, sliced=sliced)
    )

    assert beats


async def test_a_native_sliced_upload_left_unanswered_is_taken(tmp_path: Path) -> None:
    """#3818 tier A Task 4: once the copy lives natively, the sliced upload's by-bytes
    lookup of an earlier attempt (Task 13 review I1) holds there too: an unrecorded file
    of that name, size and sha256 in the copy's folder is taken, never uploaded twice;
    one any subject records, or of other bytes, is not."""
    digest = hashlib.sha256(b"sliced").hexdigest()
    name = "demo-elan.plate2.gcode.3mf"
    left, recorded, other, older = COPY + 30, COPY + 20, COPY + 25, COPY + 40

    class Listed(_Native):
        async def per_print_files(self, folder_id: int | None) -> list[Any]:
            assert folder_id == NATIVE_ID_BASE + 3
            # Made after the attempt was scheduled (the environment's is the epoch), but
            # `older`: newest by id, yet older than the run, so never taken (re-review N-a).
            made = datetime(2026, 10, 19, tzinfo=UTC)
            rows = [
                SimpleNamespace(id=i, filename=name, file_size=6, created_at=made)
                for i in (recorded, other, left)
            ]
            return [
                *rows,
                SimpleNamespace(
                    id=older, filename=name, file_size=6, created_at=datetime(1, 1, 1, tzinfo=UTC)
                ),
            ]

        async def library_file(self, file_id: int) -> Any:
            if file_id == COPY:
                return await super().library_file(file_id)
            hashes = {left: digest, recorded: digest, other: "f" * 64, older: digest}
            return SimpleNamespace(id=file_id, filename=name, file_hash=hashes[file_id])

    class Uploads:
        async def recorded_files(self, ids: list[int]) -> set[int]:
            return {recorded} & set(ids)

    native = Listed()
    run = _activities(tmp_path, native=native)
    run._uploads = lambda: Uploads()  # type: ignore[assignment]
    planned = PlannedRun.model_construct(library_file_id=COPY, folder_id=NATIVE_ID_BASE + 3)
    sliced = NativeSliced(slice_id=1, preset_key="k", sliced_blob_key="native-slice-1")

    uploaded = await ActivityEnvironment().run(
        run.print_sliced_upload, SlicedUploadInput(planned=planned, plate_id=2, sliced=sliced)
    )

    assert uploaded == left
    assert native.uploads == []


#: A support-necessity warning as Bambu Studio words it (#10165).
FLOATING = (
    "It seems object part.stl has floating regions. Please re-orient the object or"
    " enable support generation."
)


@pytest.mark.parametrize("taken", [True, False])
@pytest.mark.parametrize("run_id", ["run-7", None])
async def test_slice_run_holds_the_file_for_a_lan_run_only(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    run_id: str | None,
    taken: bool,
) -> None:
    """#6122: a LAN run's ``slice_run`` holds the sliced file for the run, so the print
    worker's read URL of it follows the run; a run that names none holds nothing. A hold
    not taken (the run ended first) is logged at DEBUG with the run and the key (#6586),
    so a later ``transfer-refused`` can be explained."""
    caplog.set_level(logging.DEBUG, logger=slicing_activities.__name__)
    run = _activities(tmp_path)
    run.slicing = SimpleNamespace(refs=SimpleNamespace(pool="the pool"))  # type: ignore[assignment]
    at = datetime(2026, 11, 17)
    key = "slice-" + "a" * 64
    row = NativeSlice(
        id=9,
        workflow_id="slice-1-x",
        subject="out-1",
        library_file_id=COPY,
        plate_id=1,
        preset_key="k",
        input_sha256="0" * 64,
        status="completed",
        failure=None,
        sliced_blob_key=key,
        warnings=[FLOATING],
        created_at=at,
        started_at=at,
        finished_at=at,
    )

    async def started(input: SliceRunInput) -> NativeSlice:
        return row

    held: list[tuple[Any, ...]] = []

    def hold(*args: Any) -> bool:
        held.append(args)
        return taken

    monkeypatch.setattr(run, "_started", started)
    monkeypatch.setattr(slicing_activities, "hold_run_file", hold)

    sliced = await ActivityEnvironment().run(
        run.slice_run,
        SliceRunInput(library_file_id=COPY, plan=PLAN, plate_id=1, subject="out-1", run_id=run_id),
    )

    # #10165: with the row's warnings, the slicer's own text.
    assert sliced == NativeSliced(
        slice_id=9, preset_key="k", sliced_blob_key=key, warnings=[FLOATING]
    )
    assert held == ([] if run_id is None else [("the pool", run_id, key)])
    logged = [r.getMessage() for r in caplog.records if r.name == slicing_activities.__name__]
    if run_id is not None and not taken:
        [message] = logged
        assert run_id in message and key in message
    else:
        assert logged == []


# --- #7499: a Bambuddy copy downloaded for a slice is capped -------------------------------

#: A Bambuddy-range id: its copy is downloaded into the spool.
BAMBUDDY_COPY = 41
#: The cap these tests set, in place of the real 272 MiB.
CAP = 1024
CHUNK = b"x" * 512


class _Bambuddy:
    """A Bambuddy whose copy streams ``chunks`` chunks; it counts what it sent."""

    def __init__(self, chunks: int) -> None:
        self.chunks = chunks
        self.sent = 0
        self.closed = False

    async def download_library_file(self, file_id: int) -> AsyncIterator[bytes]:
        assert file_id == BAMBUDDY_COPY
        try:
            for _ in range(self.chunks):
                self.sent += 1
                yield CHUNK
        finally:
            self.closed = True


class _Spool:
    def __init__(self, spool: Path) -> None:
        self.spool = spool
        self.puts: list[bytes] = []

    async def put(self, kind: str, body: BinaryIO, **_: Any) -> Any:
        data = body.read()
        self.puts.append(data)
        return SimpleNamespace(sha256=hashlib.sha256(data).hexdigest())


def _slice_input() -> SliceWorkflowInput:
    return SliceWorkflowInput(
        slice_id=1,
        library_file_id=BAMBUDDY_COPY,
        plan=PLAN,
        plate_id=1,
        preset_key="k",
        slicer_queue="slicer",
    )


async def _input(content: _Spool, bambuddy: _Bambuddy) -> tuple[str, str]:
    return await SliceActivities._input(
        cast(SliceActivities, None),
        cast(Any, content),
        _slice_input(),
        None,
        cast(Any, bambuddy),
    )


async def test_a_copy_past_the_cap_stops_and_is_refused(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The download stops at the chunk that passes the cap, nothing is put or left in
    the spool, and the slice fails with a refusal no retry repeats."""
    monkeypatch.setattr(slicing_activities, "MAX_INPUT_BYTES", CAP)
    spool = tmp_path / "spool"
    content = _Spool(spool)
    bambuddy = _Bambuddy(chunks=100)

    with pytest.raises(ApplicationError) as raised:
        await _input(content, bambuddy)

    error = raised.value
    assert error.type == SLICE_REFUSED and error.non_retryable
    assert f"library file {BAMBUDDY_COPY} is larger than" in error.message
    assert failure_status(error) == 422
    assert bambuddy.sent == CAP // len(CHUNK) + 1 and bambuddy.closed
    assert content.puts == []
    assert list(spool.iterdir()) == []


async def test_a_copy_at_the_cap_is_put(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(slicing_activities, "MAX_INPUT_BYTES", CAP)
    content = _Spool(tmp_path / "spool")

    key, sha = await _input(content, _Bambuddy(chunks=CAP // len(CHUNK)))

    assert content.puts == [CHUNK * (CAP // len(CHUNK))]
    assert key == f"slice-{sha}"
