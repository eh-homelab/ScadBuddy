"""``PrintRun``'s native LAN branch (#3823, plan 2026-10-16 Task 9): a plate planned on
the native path is uploaded to the printer and started with ``print.project_file``,
never queued in Bambuddy. ``PrintRun`` runs on a dev server with the fake activities of
`tests/test_print_workflow.py` and the real LAN activities, against the fake printer
(`tests/support/fake_lan.py`), which moves a started upload to ``/cache`` as the H2C
does (Task 7)."""

from __future__ import annotations

import asyncio
import contextlib
import io
import json
import os
import ssl
import uuid
import zipfile
from collections.abc import AsyncGenerator, AsyncIterator, Awaitable, Callable, Iterable
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any, BinaryIO, cast

import pytest
from temporalio import activity
from temporalio.client import Client
from temporalio.exceptions import ApplicationError
from temporalio.service import RPCError
from temporalio.worker import UnsandboxedWorkflowRunner, Worker
from temporalio.worker.workflow_sandbox import SandboxedWorkflowRunner

from scadbuddy.bambuddy.dispatch import QueueOutcome
from scadbuddy.bambuddy.errors import UNAVAILABLE_PROBLEM
from scadbuddy.bambuddy.extruders import Side
from scadbuddy.bambuddy.filaments import (
    FILAMENT_PARTS_SKIPPED,
    SUPPORTS_NEEDED,
    FilamentPlan,
    FilamentWarning,
)
from scadbuddy.bambuddy.models import RackAlgorithm, SlotChoice, VirtualPrinter, VirtualPrinterCa
from scadbuddy.bambuddy.nozzle_plan import NozzlePlan, PlannedSlot
from scadbuddy.bambuddy.options import PrintOptions
from scadbuddy.bambuddy.print_run import PlannedRun, PlatePlan, PrintRunRequest, PrintRunResult
from scadbuddy.bambuddy.resolver import NozzleChoice, PrintChoices
from scadbuddy.bambuddy.runs import PrintRun
from scadbuddy.bambuddy.trays import tray_spool_id
from scadbuddy.core.problems import ApiError
from scadbuddy.crud.client import CrudUnavailableError
from scadbuddy.filament.models import FilamentInventorySpool, TrayHolder, TrayView
from scadbuddy.library.outputs import PlateSend
from scadbuddy.library.settings_store import SettingsStore
from scadbuddy.print_library.ids import NATIVE_ID_BASE
from scadbuddy.printers.lan import LanPrinter
from scadbuddy.printers.lan_models import Block
from scadbuddy.printers.models import BambuddyView, LanLink, PrinterCreate
from scadbuddy.printers.print_activities import (
    HAND_OVER_READ_TRIES,
    ConnectVirtual,
    LanActivities,
    LanDeps,
)
from scadbuddy.printers.progress import (
    AWAITING_CLEAR,
    AWAITING_SPOOLS,
    AWAITING_SUPPORTS,
    AWAITING_TRAY_READ,
    QUEUED_BUSY,
    QUEUED_PLATE,
    awaited_text,
)
from scadbuddy.printers.spool_wait import TrayReads
from scadbuddy.printers.store import PrinterStore
from scadbuddy.printers.virtual_dispatch import listed_plates
from scadbuddy.rack.usage import PickedHotend
from scadbuddy.workflows.follow import FollowPrint, follow_queue
from scadbuddy.workflows.print_models import (
    LAN_PRINT_ACTIVITY,
    LAN_SEQUENCE_WORKFLOW,
    LAN_UNSURE,
    PLATE_CLEARED_SIGNAL,
    PLATE_CLEARS_QUERY,
    PRINT_LAN_UPDATE_ACTIVITY,
    SLICE_RUN_ACTIVITY,
    SLICED_UPLOAD_ACTIVITY,
    SUPPORTS_CONFIRMED_SIGNAL,
    FinishInput,
    LanPrintInput,
    LanSequenceInput,
    LanUpdateInput,
    LanUploaded,
    NativeSliced,
    PlanInput,
    PrintRunInput,
    RecordInput,
    SlicedUploadInput,
    SliceRunInput,
    SourceSpec,
    SucceedInput,
    lan_sequence_id,
)
from scadbuddy.workflows.printing import LanSequenceWorkflow, PrintRunWorkflow
from scadbuddy.workflows.slicing_activities import _run_failed
from tests.conftest import PgPool
from tests.printers.conftest import KEK, unkeyed
from tests.printers.test_spool_wait import inventory_spool
from tests.support.fake_lan import FakeLan, needs_fake_lan, running_fake_lan
from tests.support.h3c import h3c_3mf, h3c_state
from tests.support.printers import MERGED_BY
from tests.support.temporal import temporal_client
from tests.test_print_replay import HISTORIES, SEQUENCE_HISTORIES
from tests.test_print_workflow import PLAN, Fake, ended, start

pytestmark = [
    pytest.mark.requires_temporal,
    pytest.mark.requires_postgres,
    *needs_fake_lan,
]

BLOB = "slice-" + "a" * 64
#: A native library file: read from ScadBuddy's own library, never through Bambuddy.
NATIVE_SLICED = NATIVE_ID_BASE + 7
#: Slot 1 from AMS 0 tray 1, slot 2 from the AMS-HT (the fake's ``report.json``).
TRAYS = FilamentPlan(
    slots=[
        SlotChoice(slot_id=1, spool_id=tray_spool_id(0, 1)),
        SlotChoice(slot_id=2, spool_id=tray_spool_id(128, 0)),
    ]
)


def sliced_3mf() -> bytes:
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w") as archive:
        archive.writestr(
            "Metadata/project_settings.config",
            json.dumps({"filament_colour": ["#FF0000", "#00FF00"], "filament_type": ["PLA"]}),
        )
        archive.writestr("Metadata/plate_1.gcode", "; G-code\n" * 2000)
    return out.getvalue()


SLICED = sliced_3mf()


class Blobs:
    def __init__(self, payload: bytes = SLICED) -> None:
        self.read: list[str] = []
        self.payload = payload

    async def stream(self, key: str) -> AsyncGenerator[bytes]:
        self.read.append(key)
        for at in range(0, len(self.payload), 4096):
            yield self.payload[at : at + 4096]


PRINTER_FIXTURES = Path(__file__).parent / "printers" / "fixtures"
#: Bambuddy's print_queue item 370 on the live H2C (``rack-project-file.json``).
MEASURED = json.loads((PRINTER_FIXTURES / "rack-project-file.json").read_text(encoding="utf-8"))
#: Its trays, from its ``ams_mapping`` [4, 1, 6, 12, 5, 13] (``ams_id * 4 + tray``).
RACK_TRAYS = FilamentPlan(
    slots=[
        SlotChoice(slot_id=slot, spool_id=tray_spool_id(tray // 4, tray % 4))
        for slot, tray in enumerate(MEASURED["plate"]["ams_mapping"], start=1)
    ]
)


def rack_3mf() -> bytes:
    """Item 370's plate as the slicer wrote it: its ``slice_info.config`` and the H2C
    preset's rack keys."""
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w") as archive:
        archive.writestr(
            "Metadata/project_settings.config",
            json.dumps(
                {
                    "filament_colour": [
                        "#482960",
                        "#FC97B0",
                        "#FFFFFF",
                        "#8344B0",
                        "#FEC600",
                        "#5E43B7",
                    ],
                    "filament_type": ["PLA"] * 6,
                    "extruder_max_nozzle_count": ["1", "6"],
                    "physical_extruder_map": ["1", "0"],
                }
            ),
        )
        archive.writestr(
            "Metadata/slice_info.config",
            (PRINTER_FIXTURES / "rack-slice-info-h2c.config").read_text(encoding="utf-8"),
        )
        archive.writestr("Metadata/plate_1.gcode", "; G-code\n" * 2000)
    return out.getvalue()


def as_the_h2c(fake_lan: FakeLan) -> dict[str, Any]:
    """The fake printer reporting the live H2C's AMS and rack of that day
    (``lan-report-h2c-idle.json``); its ``device`` block, to change."""
    recorded = json.loads((PRINTER_FIXTURES / "lan-report-h2c-idle.json").read_text("utf-8"))
    report = unkeyed(recorded["print"])
    fake_lan.printer.state.update(device=report["device"], ams=report["ams"])
    device: dict[str, Any] = report["device"]
    return device


class Usage:
    """Rack usage: no history, and what it was asked."""

    def __init__(self) -> None:
        self.asked: list[list[str]] = []
        #: The registry printer each `seen` names (#4971, #5167).
        self.seen_on: list[str | None] = []
        #: Each `record_lan_picks` (#4543): the run, the start, the registry printer, the
        #: picks.
        self.picks: list[tuple[str, str, str | None, list[PickedHotend]]] = []

    async def usage(self, serials: Iterable[str]) -> dict[str, object]:
        self.asked.append(list(serials))
        return {}

    async def record_lan_picks(
        self,
        run_id: str,
        subtask_name: str,
        printer: str | None,
        picks: list[PickedHotend],
    ) -> int:
        self.picks.append((run_id, subtask_name, printer, list(picks)))
        return len(picks)

    async def seen(self, printer: str | None, serials: Iterable[str]) -> None:
        # #5167: every printer is recorded under its registry id alone.
        self.seen_on.append(printer)


class Library:
    """ScadBuddy's own library, as the LAN upload reads a native file."""

    def __init__(self) -> None:
        self.read: list[int] = []

    async def download_library_file(self, file_id: int) -> AsyncGenerator[bytes]:
        self.read.append(file_id)
        yield SLICED


class NativeFake(Fake):
    """`Fake`, planning a native run on the native slicer to the registry printer."""

    def __init__(self, printer: str, queue: str) -> None:
        super().__init__()
        self.printer = printer
        self.queue = queue
        self.native_slicer = True
        #: The check's own mark; a run checked by an older build has none.
        self.lan_start = True
        self.lan_prints = 0
        #: Fail the next real `lan_print` attempts as unsure, after the real one ran.
        self.unsure_after_start = 0
        self.rack_position: int | None = None
        self.rack_algorithm: RackAlgorithm = "least_used"
        self.copies = 1
        #: Each result `print_lan_update` recorded, in order (#4541).
        self.updates: list[PrintRunResult] = []
        #: The plates whose `print_record` fails every attempt.
        self.unrecorded: set[int] = set()
        #: The blob each `slice_run` answers, in turn; `BLOB` once they run out.
        self.slice_keys: list[str] = []
        #: What each `slice_run` answers as the slice's warnings (#10165).
        self.slicer_said: list[str] = []
        #: The same per `slice_run`, in order, before `slicer_said` answers the rest.
        self.slicer_said_each: list[list[str]] = []
        #: The plan's `lan_require_plate_clear` (#4939).
        self.plate_clear = False
        #: The run each `slice_run` was asked to hold its file for (#6122), in turn.
        self.holds_for: list[str | None] = []
        #: The failures the next `slice_run` calls raise, in turn (#6736).
        self.slice_failures: list[ApplicationError] = []
        #: The plan's `lan_queue_when_busy` (#6871); off, as a plan from before it.
        self.queue_when_busy = False
        #: Each result `print_succeed` recorded, in order (#6871).
        self.succeeded: list[PrintRunResult] = []
        #: The run's id: another for a second run on the same printer (#8683).
        self.run_id = "run-1"
        #: The Bambuddy virtual printer the plan hands the run to (#9494), if any.
        self.virtual: str | None = None
        #: The side each slot's plates state, as a sliced file's do (`PlatePlan.sides`).
        self.sides: dict[int, Side] = {}
        #: The run's own nozzle plan (`PlannedRun.nozzle_plan`), if any.
        self.nozzle_plan: NozzlePlan | None = None
        #: The earlier slice each plate sends (`PlatePlan.sliced_file_id`), if any (#10167).
        self.sliced_file_id: int | None = None
        #: The plan's own warnings (`PlannedRun.warnings`), as a reused slice's are (#11229).
        self.plan_warnings: list[FilamentWarning] = []

    def _run(self, status: str = "running", **fields: object) -> PrintRun:
        return super()._run(status, **fields).model_copy(update={"id": self.run_id})

    @activity.defn(name="print_record")
    async def record(self, input: RecordInput) -> list[PlateSend]:
        if input.plate_id in self.unrecorded:
            self.calls.append("record:failed")
            raise RuntimeError("the database is gone")
        return await super().record(input)

    @activity.defn(name="print_plan")
    async def plan(self, input: PlanInput) -> PlannedRun:
        self.calls.append("plan")
        return PlannedRun(
            library_file_id=41,
            printer_id=1,
            nozzle_size="0.4",
            copies=self.copies,
            options=PrintOptions(),
            plates=[
                PlatePlan(
                    plate_id=plate,
                    plan=PLAN,
                    sides=self.sides,
                    sliced_file_id=self.sliced_file_id,
                )
                for plate in self.plates
            ],
            warnings=list(self.plan_warnings),
            nozzle_plan=self.nozzle_plan,
            slicer="native" if self.native_slicer else "bambuddy",
            library_queue=self.queue,
            printer=self.printer,
            path="native",
            lan_start=self.lan_start,
            rack_algorithm=self.rack_algorithm,
            rack_position=self.rack_position,
            has_rack=True,
            plate_clear=self.plate_clear,
            queue_when_busy=self.queue_when_busy,
            virtual=self.virtual,
        )

    @activity.defn(name=SLICE_RUN_ACTIVITY)
    async def slice_run(self, input: SliceRunInput) -> NativeSliced:
        self.calls.append(f"slice_run:{input.plate_id}")
        self.holds_for.append(input.run_id)
        if self.slice_failures:
            raise self.slice_failures.pop(0)
        # A slice swept since the last `slice_run` is sliced again, into a new blob.
        key = self.slice_keys.pop(0) if self.slice_keys else BLOB
        said = self.slicer_said_each.pop(0) if self.slicer_said_each else self.slicer_said
        return NativeSliced(slice_id=5, preset_key="k", sliced_blob_key=key, warnings=list(said))

    @activity.defn(name="print_finish")
    async def finish(self, input: FinishInput) -> PrintRunResult:
        # As `finish_run` reports a LAN run: its starts, and no Bambuddy link.
        self.calls.append("finish")
        lan = [outcome.lan for outcome in input.outcomes if outcome.lan is not None]
        handed = [o.handed_over for o in input.outcomes if o.handed_over is not None]
        return PrintRunResult(
            library_file_id=41,
            copies=self.copies,
            path="native",
            lan=lan,
            handed_over=handed,
            warnings=list(input.slice_warnings),
        )

    @activity.defn(name="print_succeed")
    async def succeed(self, input: SucceedInput) -> PrintRun:
        self.succeeded.append(input.result)
        return await super().succeed(input)

    @activity.defn(name=PRINT_LAN_UPDATE_ACTIVITY)
    async def lan_update(self, input: LanUpdateInput) -> PrintRun:
        self.calls.append("lan_update")
        self.updates.append(input.result)
        return self._run("succeeded", result=input.result)

    @activity.defn(name=SLICED_UPLOAD_ACTIVITY)
    async def sliced_upload(self, input: SlicedUploadInput) -> int:
        self.calls.append("sliced_upload")
        return 77

    @activity.defn(name="print_slice_wait")
    async def slice_wait(self, job_id: int) -> int:
        self.calls.append(f"slice_wait:{job_id}")
        return NATIVE_SLICED

    def all(self) -> list:  # type: ignore[type-arg]
        return [*super().all(), self.slice_run, self.sliced_upload, self.lan_update]


@pytest.fixture
async def client() -> AsyncIterator[Client]:
    async with temporal_client() as connected:
        yield connected


@pytest.fixture
async def fake_lan(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> AsyncIterator[FakeLan]:
    async with running_fake_lan(tmp_path, monkeypatch) as lan:
        yield lan


@pytest.fixture
def registry_native(pg_pool: PgPool, fake_lan: FakeLan) -> str:
    """A registry row linked to the fake printer over the LAN."""
    printers = PrinterStore(pg_pool, KEK)
    row = printers.create(PrinterCreate(serial=fake_lan.serial, name="Fake H2C", model="H2C"))
    printers.link_lan(
        row.id,
        LanLink(host=fake_lan.host, access_code=fake_lan.access_code),
        cert_sha256=fake_lan.cert_sha256,
    )
    return row.id


class Unread:
    """The settings as a hand-over reads them before it asks Bambuddy (#9494): the test
    replaces the client those settings would build."""

    def load(self) -> None:
        return None


class FakeReports:
    """The printer's latest report as its `PrinterWatch` keeps it: the fake printer's
    state, seen now."""

    def __init__(self, fake_lan: FakeLan) -> None:
        self.fake_lan = fake_lan

    def get(self, printer_id: str) -> tuple[dict[str, Any], datetime]:
        return dict(self.fake_lan.printer.state), datetime.now(UTC)


class Places:
    """The runs a queued run is placed after (#6871): ``place`` for every run."""

    def __init__(self, place: int = 1) -> None:
        self.place = place
        self.asked: list[tuple[str, str]] = []
        #: Whether a person put another waiting run before it (#11779).
        self.ahead = False

    async def queue_place(self, printer: str, run_id: str) -> int:
        self.asked.append((printer, run_id))
        return self.place

    async def moved_ahead(self, printer: str, run_id: str) -> bool:
        return self.ahead


class Unsure(LanActivities):
    """The real ``lan_print``, answered ``LAN_UNSURE`` for its first ``unsure`` starts
    *after* each ran: a start the printer took whose answer was lost. The first
    ``unsent`` calls are answered so without running: a start that never reached it."""

    def __init__(self, deps: LanDeps, unsure: int, unsent: int = 0) -> None:
        super().__init__(deps)
        self.unsure = unsure
        self.unsent = unsent
        self.calls = 0

    @activity.defn(name=LAN_PRINT_ACTIVITY)
    async def lan_print(self, input: LanPrintInput) -> object:  # type: ignore[override]
        self.calls += 1
        if self.calls <= self.unsent:
            raise ApplicationError("no answer", type=LAN_UNSURE, non_retryable=True)
        started = await super().lan_print(input)
        if self.calls <= self.unsure:
            raise ApplicationError("the answer was lost", type=LAN_UNSURE, non_retryable=True)
        return started


async def _run(
    client: Client,
    pg_pool: PgPool,
    printer: str,
    *,
    blobs: Blobs | None = None,
    library: Library | None = None,
    native_slicer: bool = True,
    unsure: int = 0,
    unsent: int = 0,
    plan: FilamentPlan = TRAYS,
    lan_start: bool = True,
    rack: Usage | None = None,
    rack_position: int | None = None,
    rack_algorithm: RackAlgorithm = "least_used",
    plates: list[int] | None = None,
    copies: int = 1,
    unrecorded: set[int] | None = None,
    reports: FakeReports | None = None,
    during: Callable[[Client, PrintRunInput, NativeFake], Awaitable[None]] | None = None,
    gates: dict[str, asyncio.Event] | None = None,
    slice_keys: list[str] | None = None,
    slicer_said: list[str] | None = None,
    slicer_said_each: list[list[str]] | None = None,
    plate_clear: bool = False,
    slice_failures: list[ApplicationError] | None = None,
    queue_when_busy: bool = False,
    places: Places | None = None,
    sb_spools: TrayReads | None = None,
    run_id: str = "run-1",
    virtual: str | None = None,
    sides: dict[int, Side] | None = None,
    nozzle_plan: NozzlePlan | None = None,
    connect_virtual: ConnectVirtual | None = None,
    settings_store: object | None = None,
    unsandboxed: bool = False,
    sliced_file_id: int | None = None,
    plan_warnings: list[FilamentWarning] | None = None,
    after: Callable[[Client, PrintRun], Awaitable[None]] | None = None,
) -> tuple[NativeFake, PrintRun]:
    queue = f"print-{uuid.uuid4().hex[:8]}"
    fake = NativeFake(printer, queue)
    fake.gates = gates or {}
    fake.slice_keys = list(slice_keys or [])
    fake.slicer_said = list(slicer_said or [])
    fake.slicer_said_each = [list(said) for said in slicer_said_each or []]
    fake.slice_failures = list(slice_failures or [])
    fake.plates = plates or [1]
    fake.copies = copies
    fake.unrecorded = unrecorded or set()
    fake.native_slicer = native_slicer
    fake.lan_start = lan_start
    fake.rack_position = rack_position
    fake.rack_algorithm = rack_algorithm
    fake.plate_clear = plate_clear
    fake.queue_when_busy = queue_when_busy
    fake.run_id = run_id
    fake.virtual = virtual
    fake.sides = sides or {}
    fake.nozzle_plan = nozzle_plan
    fake.sliced_file_id = sliced_file_id
    fake.plan_warnings = list(plan_warnings or [])
    extra: dict[str, Any] = {} if connect_virtual is None else {"connect_virtual": connect_virtual}
    deps = LanDeps(
        printers=PrinterStore(pg_pool, KEK),
        # Read only by a hand-over (#9494), whose Bambuddy client the test replaces: a
        # native file and a blob need no Bambuddy client.
        settings_store=cast(SettingsStore, settings_store or Unread()),
        library=library,  # type: ignore[arg-type]
        blobs=blobs,
        start_wait=10.0,
        rack=rack,  # type: ignore[arg-type]
        reports=reports,  # type: ignore[arg-type]
        wait_poll=0.2,
        runs=places or Places(),
        sb_spools=sb_spools,
        **extra,
    )
    lan = Unsure(deps, unsure, unsent)
    arg = PrintRunInput(
        subject="o" * 32,
        slug="demo",
        key=uuid.uuid4().hex,
        source=SourceSpec(kind="output", output_id="o" * 32),
        repeat_window_s=0,
        request=PrintRunRequest(
            filament_plan=plan, choices=PrintChoices(nozzles=[NozzleChoice(size="0.4")])
        ),
    )
    async with (
        Worker(
            client,
            task_queue=queue,
            workflows=[PrintRunWorkflow, FollowPrint, LanSequenceWorkflow],
            activities=[*fake.all(), *lan.all()],
            # A test that patches the workflow's own constants runs it unsandboxed.
            workflow_runner=(
                UnsandboxedWorkflowRunner() if unsandboxed else SandboxedWorkflowRunner()
            ),
        ),
        Worker(client, task_queue=follow_queue(queue), activities=[fake.follow_print]),
    ):
        await start(client, queue, arg)
        if during is not None:
            await during(client, arg, fake)
        run = await ended(client, arg)
        if after is not None:
            await after(client, run)
        if virtual is not None:
            # A queue virtual printer's copies are followed by the run's sequence
            # (#9500), which waits for the target to start each: ended here, so the
            # next test's run of the same id starts its own.
            with contextlib.suppress(RPCError):
                await client.get_workflow_handle(lan_sequence_id(run.id)).terminate()
        stopped = run.result is not None and run.result.lan_stopped is not None
        waiting = run.result is not None and bool(run.result.lan_waiting)
        if waiting and run.status == "succeeded" and not stopped:
            # The later copies are the run's `PrintLanSequence`, which outlives it: its
            # last row is the run's as it ends.
            sequence = client.get_workflow_handle(lan_sequence_id(run.id), result_type=PrintRun)
            run = await sequence.result()
    return fake, run


async def test_native_run_uploads_and_starts(
    client: Client, pg_pool: PgPool, fake_lan: FakeLan, registry_native: str
) -> None:
    blobs = Blobs()
    fake, run = await _run(client, pg_pool, registry_native, blobs=blobs)
    assert run.status == "succeeded"
    assert "enqueue:1" not in "".join(fake.calls)
    [outcome] = fake.outcomes
    assert isinstance(outcome, QueueOutcome)
    assert outcome.queue_item_ids == [] and outcome.lan is not None
    assert outcome.sliced_blob_key == BLOB and blobs.read == [BLOB]
    stem = f"scadbuddy-{'run-1'[:8]}-p1"
    assert outcome.lan.subtask_name == stem
    [upload] = fake_lan.received()["ftps"]
    assert upload["name"] == f"/{stem}.3mf" and upload["size"] == len(SLICED)
    [sent] = fake_lan.project_files()
    assert sent["url"] == f"ftp://{stem}.3mf"
    assert sent["param"] == "Metadata/plate_1.gcode"
    assert sent["subtask_name"] == stem and sent["md5"] == upload["md5"]
    assert sent["ams_mapping"] == [1, 128] and sent["use_ams"] is True
    assert "nozzle_mapping" not in sent and "ams_mapping2" not in sent
    assert [sent[k] for k in ("project_id", "profile_id", "task_id", "subtask_id")] == ["0"] * 4
    # The printer moved the started upload away, as the H2C does.
    assert (fake_lan.sdcard / "cache" / f"{stem}.3mf.gcode.3mf").is_file()


#: The Bambuddy printer id of the virtual printer's target (`virtual_row` links it).
VP_TARGET = 9


class VirtualBambuddy:
    """Bambuddy as `lan_hand_over` reads it (#9494): its virtual printer 1, prod's
    "Bambuddy" in queue mode, running and reached at the fake printer's address."""

    def __init__(self, host: str, *, running: bool = True, target: int | None = VP_TARGET) -> None:
        self.host = host
        self.running = running
        self.target = target

    async def __aenter__(self) -> VirtualBambuddy:
        return self

    async def __aexit__(self, *exc: object) -> None:
        return None

    async def virtual_printer(self, vp_id: int) -> VirtualPrinter:
        return VirtualPrinter.model_validate(
            {
                "id": vp_id,
                "name": "Bambuddy",
                "enabled": True,
                "mode": "queue",
                "remote_interface_ip": self.host,
                "target_printer_id": self.target,
                "status": {"running": self.running},
            }
        )

    async def virtual_printer_ca(self) -> VirtualPrinterCa:
        return VirtualPrinterCa(pem="unused: the test pins the fake printer")


def virtual_row(pg_pool: PgPool, target: str, host: str) -> str:
    """Prod's virtual printer's registry row, forwarding to ``target``, which is linked
    to Bambuddy's printer `VP_TARGET`, as a sync records it."""
    PrinterStore(pg_pool, KEK).link_bambuddy(target, VP_TARGET, by=MERGED_BY)
    row, _, _ = PrinterStore(pg_pool, KEK).upsert_virtual(
        1,
        serial=None,
        name="Bambuddy",
        model="H2C",
        mode="queue",
        forwards_to=target,
        view=BambuddyView(
            seen_at=datetime.now(UTC),
            name="Bambuddy",
            enabled=True,
            running=True,
            mode="queue",
            remote_interface_ip=host,
        ),
    )
    return row.id


def _pinned(fake_lan: FakeLan) -> ConnectVirtual:
    """The virtual printer's connection, pinned to the fake printer in place of
    Bambuddy's CA (`tests/printers/test_virtual_dispatch.py` checks the CA)."""
    return lambda host, serial, code, _pem: LanPrinter(
        host, fake_lan.serial, code, fake_lan.cert_sha256
    )


async def test_a_run_on_a_virtual_printer_hands_each_copy_over(
    client: Client,
    pg_pool: PgPool,
    fake_lan: FakeLan,
    registry_native: str,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """#9494: a run planned on a virtual printer uploads each copy to it and sends its
    ``project_file`` with the file's name, never ``lan_print``, and succeeds as handed
    over: a virtual printer never reports the print running."""
    monkeypatch.setattr(
        "scadbuddy.printers.print_activities.client_for",
        lambda _settings: VirtualBambuddy(fake_lan.host),
    )
    vp = virtual_row(pg_pool, registry_native, fake_lan.host)
    fake, run = await _run(
        client,
        pg_pool,
        registry_native,
        blobs=Blobs(),
        copies=2,
        reports=FakeReports(fake_lan),
        virtual=vp,
        connect_virtual=_pinned(fake_lan),
    )
    assert run.status == "succeeded", run.error
    assert run.result is not None and run.result.path == "native"
    assert run.result.lan == []
    first, second = run.result.handed_over
    stem = f"scadbuddy-{'run-1'[:8]}-p1"
    assert (first.remote_name, second.remote_name) == (f"{stem}.3mf", f"{stem}-c2.3mf")
    assert first.printer == vp and first.name == "Bambuddy" and first.mode == "queue"
    assert first.options_taken
    uploads = [upload["name"] for upload in fake_lan.received()["ftps"]]
    assert uploads == [f"/{stem}.3mf", f"/{stem}-c2.3mf"]
    sent = fake_lan.project_files()[0]
    # A queue virtual printer keeps the options under the uploaded file's name.
    assert sent["file"] == f"{stem}.3mf" and sent["ams_mapping"] == [1, 128]
    # Each copy is followed by the name the target starts it under (#9500).
    assert (first.subtask_name, second.subtask_name) == (stem, f"{stem}-c2")
    assert first.sliced_library_file_id == 77
    assert all(not update.lan for update in fake.succeeded)


#: A sliced file whose ``slice_info.config`` lists plates 1 and 2, as Bambu Studio's
#: export of every plate writes it (#9500).
TWO_PLATES_INFO = (
    '<?xml version="1.0" encoding="UTF-8"?>\n<config>\n'
    '  <plate>\n    <metadata key="index" value="1"/>\n  </plate>\n'
    '  <plate>\n    <metadata key="index" value="2"/>\n  </plate>\n</config>\n'
)


def two_plates_3mf() -> bytes:
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w") as archive:
        archive.writestr(
            "Metadata/project_settings.config",
            json.dumps({"filament_colour": ["#FF0000", "#00FF00"], "filament_type": ["PLA"]}),
        )
        archive.writestr("Metadata/slice_info.config", TWO_PLATES_INFO)
        archive.writestr("Metadata/plate_1.gcode", "; plate 1\n" * 2000)
        archive.writestr("Metadata/plate_2.gcode", "; plate 2\n" * 2000)
    return out.getvalue()


async def test_a_queued_copy_is_handed_over_alone_and_followed_once_its_target_starts_it(
    client: Client,
    pg_pool: PgPool,
    fake_lan: FakeLan,
    registry_native: str,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """#9500: a file that lists two plates goes to a queue virtual printer with its plate's
    entry alone, so Bambuddy queues that plate once. The run succeeds at the hand-over;
    its sequence then follows the copy once the target's report names it (here the fake
    printer, which starts what it took)."""
    monkeypatch.setattr(
        "scadbuddy.printers.print_activities.client_for",
        lambda _settings: VirtualBambuddy(fake_lan.host),
    )
    vp = virtual_row(pg_pool, registry_native, fake_lan.host)
    run_id = f"run-{uuid.uuid4().hex[:6]}"
    followed: list[PrintRun] = []

    async def follow(client: Client, run: PrintRun) -> None:
        sequence = client.get_workflow_handle(lan_sequence_id(run.id), result_type=PrintRun)
        followed.append(await asyncio.wait_for(sequence.result(), timeout=60))

    payload = two_plates_3mf()
    fake, run = await _run(
        client,
        pg_pool,
        registry_native,
        blobs=Blobs(payload),
        plates=[2],
        reports=FakeReports(fake_lan),
        virtual=vp,
        connect_virtual=_pinned(fake_lan),
        run_id=run_id,
        after=follow,
    )
    assert run.status == "succeeded", run.error
    assert run.result is not None and run.result.lan == []
    stem = f"scadbuddy-{run_id[:8]}-p2"
    [handed] = run.result.handed_over
    assert handed.subtask_name == stem
    # The fake printer named no print before the hand-over (#9834).
    assert not handed.named_before and handed.task_before is None
    [upload] = fake_lan.received()["ftps"]
    assert upload["name"] == f"/{stem}.3mf" and upload["size"] != len(payload)
    [sent] = fake_lan.project_files()
    assert sent["param"] == "Metadata/plate_2.gcode" and sent["md5"] == upload["md5"]
    taken = (fake_lan.sdcard / "cache" / f"{stem}.3mf.gcode.3mf").read_bytes()
    assert listed_plates(io.BytesIO(payload)) == [1, 2]
    assert listed_plates(io.BytesIO(taken)) == [2]
    [row] = followed
    assert row.result is not None
    [start] = row.result.lan
    assert (start.subtask_name, start.plate_id, start.run_id) == (stem, 2, run_id)
    assert [update.lan[0].subtask_name for update in fake.updates] == [stem]


class NamedBefore(FakeReports):
    """The target's report names the copy ``subtask`` under the printer's ``task_id``
    ``task`` until the copy is uploaded: an earlier print of the same name (#9834)."""

    def __init__(self, fake_lan: FakeLan, subtask: str, task: str) -> None:
        super().__init__(fake_lan)
        self.subtask = subtask
        self.task = task

    def get(self, printer_id: str) -> tuple[dict[str, Any], datetime]:
        report, at = super().get(printer_id)
        if not self.fake_lan.received()["ftps"]:
            report |= {"subtask_name": self.subtask, "task_id": self.task}
        return report, at


async def test_a_copy_the_target_named_before_keeps_that_reports_task_id(
    client: Client,
    pg_pool: PgPool,
    fake_lan: FakeLan,
    registry_native: str,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """#9878, #9909: when the target's report already names the copy at the hand-over,
    `HandedOver.task_before` is that report's ``task_id``, so the follow can tell the
    copy's own start from the earlier print by its id."""
    monkeypatch.setattr(
        "scadbuddy.printers.print_activities.client_for",
        lambda _settings: VirtualBambuddy(fake_lan.host),
    )
    vp = virtual_row(pg_pool, registry_native, fake_lan.host)
    run_id = f"run-{uuid.uuid4().hex[:6]}"
    stem = f"scadbuddy-{run_id[:8]}-p1"
    _, run = await _run(
        client,
        pg_pool,
        registry_native,
        blobs=Blobs(),
        reports=NamedBefore(fake_lan, stem, "4242"),
        virtual=vp,
        connect_virtual=_pinned(fake_lan),
        run_id=run_id,
    )
    assert run.status == "succeeded", run.error
    assert run.result is not None
    [handed] = run.result.handed_over
    assert handed.subtask_name == stem
    assert handed.named_before and handed.task_before == "4242"


async def test_a_stopped_virtual_printer_is_sent_nothing(
    client: Client,
    pg_pool: PgPool,
    fake_lan: FakeLan,
    registry_native: str,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """#9494: every refusal comes before the upload, so the run fails having sent
    nothing."""
    monkeypatch.setattr(
        "scadbuddy.printers.print_activities.client_for",
        lambda _settings: VirtualBambuddy(fake_lan.host, running=False),
    )
    vp = virtual_row(pg_pool, registry_native, fake_lan.host)
    _, run = await _run(
        client,
        pg_pool,
        registry_native,
        blobs=Blobs(),
        reports=FakeReports(fake_lan),
        virtual=vp,
        connect_virtual=_pinned(fake_lan),
    )
    assert run.status == "failed"
    assert run.error is not None and "not running" in run.error.detail
    assert fake_lan.received()["ftps"] == []


class FlakyBambuddy(VirtualBambuddy):
    """Bambuddy that answers its virtual printer's read 503 ``fails`` times first."""

    def __init__(self, host: str, *, fails: int) -> None:
        super().__init__(host)
        self.fails = fails

    async def virtual_printer(self, vp_id: int) -> VirtualPrinter:
        if self.fails:
            self.fails -= 1
            raise ApiError(503, "Bambuddy is restarting", type_=UNAVAILABLE_PROBLEM)
        return await super().virtual_printer(vp_id)


class FlakyBlobs(Blobs):
    """The sliced file, whose first read the API answers 503 part way through."""

    def __init__(self) -> None:
        super().__init__()
        self.failed = False

    async def stream(self, key: str) -> AsyncGenerator[bytes]:
        if not self.failed:
            self.failed = True
            self.read.append(key)
            yield self.payload[:4096]
            raise ApiError(503, "the store is unavailable", type_=UNAVAILABLE_PROBLEM)
        async for chunk in super().stream(key):
            yield chunk


async def test_a_hand_overs_reads_are_tried_again_before_its_upload(
    client: Client,
    pg_pool: PgPool,
    fake_lan: FakeLan,
    registry_native: str,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """#9494: the hand-over runs once, so a Bambuddy blip on the virtual printer's read
    and a 503 part way through the sliced file's read are tried again inside it, before
    anything is sent, and the whole file is handed over once."""
    monkeypatch.setattr("scadbuddy.printers.print_activities.HAND_OVER_READ_BACKOFF_S", 0.0)
    bambuddy = FlakyBambuddy(fake_lan.host, fails=1)
    monkeypatch.setattr(
        "scadbuddy.printers.print_activities.client_for", lambda _settings: bambuddy
    )
    vp = virtual_row(pg_pool, registry_native, fake_lan.host)
    blobs = FlakyBlobs()
    _, run = await _run(
        client,
        pg_pool,
        registry_native,
        blobs=blobs,
        reports=FakeReports(fake_lan),
        virtual=vp,
        connect_virtual=_pinned(fake_lan),
    )
    assert run.status == "succeeded", run.error
    assert bambuddy.fails == 0 and blobs.read == [BLOB, BLOB]
    [upload] = fake_lan.received()["ftps"]
    assert upload["size"] == len(SLICED)


class UnavailableSettings:
    """The settings as the print worker reads them over CRUD, with the API away."""

    def __init__(self) -> None:
        self.reads = 0

    def load(self) -> None:
        self.reads += 1
        raise CrudUnavailableError("the API did not answer", "unreached")


async def test_a_hand_over_whose_settings_cannot_be_read_sent_nothing(
    client: Client,
    pg_pool: PgPool,
    fake_lan: FakeLan,
    registry_native: str,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """#9638: the settings read before Bambuddy's is tried again, and once its tries run
    out the run is refused as having sent nothing, never "may have been sent"."""
    monkeypatch.setattr("scadbuddy.printers.print_activities.HAND_OVER_READ_BACKOFF_S", 0.0)
    settings = UnavailableSettings()
    vp = virtual_row(pg_pool, registry_native, fake_lan.host)
    _, run = await _run(
        client,
        pg_pool,
        registry_native,
        blobs=Blobs(),
        reports=FakeReports(fake_lan),
        virtual=vp,
        connect_virtual=_pinned(fake_lan),
        settings_store=settings,
    )
    assert run.status == "failed" and not run.may_have_queued
    assert run.error is not None and "did not say how to reach" in run.error.detail
    assert settings.reads == HAND_OVER_READ_TRIES
    assert fake_lan.received()["ftps"] == []


async def test_a_virtual_printer_retargeted_in_bambuddy_is_sent_nothing(
    client: Client,
    pg_pool: PgPool,
    fake_lan: FakeLan,
    registry_native: str,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """#9638: a virtual printer Bambuddy forwards to another printer than the registry
    says would take another access code, so the run asks for a sync and sends nothing."""
    monkeypatch.setattr(
        "scadbuddy.printers.print_activities.client_for",
        lambda _settings: VirtualBambuddy(fake_lan.host, target=VP_TARGET + 1),
    )
    vp = virtual_row(pg_pool, registry_native, fake_lan.host)
    _, run = await _run(
        client,
        pg_pool,
        registry_native,
        blobs=Blobs(),
        reports=FakeReports(fake_lan),
        virtual=vp,
        connect_virtual=_pinned(fake_lan),
    )
    assert run.status == "failed" and not run.may_have_queued
    assert run.error is not None and "Sync the printers from Bambuddy" in run.error.detail
    assert fake_lan.received()["ftps"] == []


async def test_a_virtual_printer_with_no_target_in_bambuddy_is_sent_nothing(
    client: Client,
    pg_pool: PgPool,
    fake_lan: FakeLan,
    registry_native: str,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """#9806: an "any <model>" virtual printer has no target in Bambuddy, which no sync
    fixes, so the run names Bambuddy's virtual printer settings and sends nothing."""
    monkeypatch.setattr(
        "scadbuddy.printers.print_activities.client_for",
        lambda _settings: VirtualBambuddy(fake_lan.host, target=None),
    )
    vp = virtual_row(pg_pool, registry_native, fake_lan.host)
    _, run = await _run(
        client,
        pg_pool,
        registry_native,
        blobs=Blobs(),
        reports=FakeReports(fake_lan),
        virtual=vp,
        connect_virtual=_pinned(fake_lan),
    )
    assert run.status == "failed" and not run.may_have_queued
    assert run.error is not None
    assert "has no target printer in Bambuddy" in run.error.detail
    assert "Sync the printers" not in run.error.detail
    assert fake_lan.received()["ftps"] == []


async def test_a_slow_project_file_answer_still_heartbeats(
    client: Client,
    pg_pool: PgPool,
    fake_lan: FakeLan,
    registry_native: str,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """#9638: the ``project_file`` after the upload heartbeats while it waits, so a
    slow answer past the heartbeat timeout never fails a run whose file Bambuddy holds."""
    monkeypatch.setattr(
        "scadbuddy.printers.print_activities.client_for",
        lambda _settings: VirtualBambuddy(fake_lan.host),
    )
    monkeypatch.setattr("scadbuddy.workflows.printing.HEARTBEAT", timedelta(seconds=3))
    monkeypatch.setattr("scadbuddy.core.heartbeat.HEARTBEAT_EVERY", 0.5)

    class SlowAnswer(LanPrinter):
        async def request(self, *args: Any, **kwargs: Any) -> dict[str, Any] | None:
            await asyncio.sleep(6)
            return await super().request(*args, **kwargs)

    vp = virtual_row(pg_pool, registry_native, fake_lan.host)
    _, run = await _run(
        client,
        pg_pool,
        registry_native,
        blobs=Blobs(),
        reports=FakeReports(fake_lan),
        virtual=vp,
        connect_virtual=lambda host, _serial, code, _pem: SlowAnswer(
            host, fake_lan.serial, code, fake_lan.cert_sha256
        ),
        unsandboxed=True,
    )
    assert run.status == "succeeded", run.error
    [handed] = run.result.handed_over if run.result is not None else []
    assert handed.options_taken


async def test_a_tls_error_after_the_file_was_taken_is_not_nothing_sent(
    client: Client,
    pg_pool: PgPool,
    fake_lan: FakeLan,
    registry_native: str,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """#9494: only a failed certificate check sends nothing. A TLS error once the
    virtual printer took the file (here at the read of its ``226``) fails the run with
    "check Bambuddy", never as a refusal that sent nothing."""
    monkeypatch.setattr(
        "scadbuddy.printers.print_activities.client_for",
        lambda _settings: VirtualBambuddy(fake_lan.host),
    )

    class ResetAfterTaken(LanPrinter):
        async def upload(self, data: BinaryIO, remote_name: str) -> str:
            await super().upload(data, remote_name)
            raise ssl.SSLEOFError("EOF occurred in violation of protocol")

    vp = virtual_row(pg_pool, registry_native, fake_lan.host)
    _, run = await _run(
        client,
        pg_pool,
        registry_native,
        blobs=Blobs(),
        reports=FakeReports(fake_lan),
        virtual=vp,
        connect_virtual=lambda host, _serial, code, _pem: ResetAfterTaken(
            host, fake_lan.serial, code, fake_lan.cert_sha256
        ),
    )
    assert run.status == "failed"
    assert run.error is not None and "Check Bambuddy" in run.error.detail
    assert "not signed" not in run.error.detail
    assert len(fake_lan.received()["ftps"]) == 1


async def test_a_native_file_is_read_from_scadbuddys_library(
    client: Client, pg_pool: PgPool, fake_lan: FakeLan, registry_native: str
) -> None:
    library = Library()
    _, run = await _run(client, pg_pool, registry_native, library=library, native_slicer=False)
    assert run.status == "succeeded"
    assert library.read == [NATIVE_SLICED]


async def test_a_retried_start_uploads_again_under_a_new_name(
    client: Client, pg_pool: PgPool, fake_lan: FakeLan, registry_native: str
) -> None:
    """The first start was taken but its answer lost: the retry uploads again under a
    new name (the first upload is in ``/cache`` now) and, finding the plate in the
    printer's report, sends no second ``project_file``."""
    fake, run = await _run(client, pg_pool, registry_native, blobs=Blobs(), unsure=1)
    assert run.status == "succeeded"
    stem = "scadbuddy-run-1-p1"
    names = [entry["name"] for entry in fake_lan.received()["ftps"]]
    assert names == [f"/{stem}.3mf", f"/{stem}-2.3mf"]
    assert len(fake_lan.project_files()) == 1
    [outcome] = fake.outcomes
    assert outcome.lan is not None and outcome.lan.subtask_name == stem


async def test_native_run_records_print_error(
    client: Client, pg_pool: PgPool, fake_lan: FakeLan, registry_native: str
) -> None:
    """A start the printer refuses (here: a file it no longer has) fails the run with
    the printer's code, once: no second start. The refusal is definite (#6871 rulings 3
    and 4): nothing was queued, and the run says so."""
    fake_lan.printer._missing = lambda path: "the file is gone"
    fake, run = await _run(client, pg_pool, registry_native, blobs=Blobs(), queue_when_busy=True)
    assert run.status == "failed" and not run.may_have_queued
    error = run.error
    assert error is not None and "refused the print: the file is gone." in error.detail
    assert "Nothing was sent to print" in error.detail
    assert len(fake_lan.project_files()) == 1
    assert fake.outcomes == []


async def test_a_native_slice_with_object_conflicts_records_one_warning_naming_the_plate(
    client: Client, pg_pool: PgPool, fake_lan: FakeLan, registry_native: str
) -> None:
    """#6736: the native slicer's "Object conflicts were detected" failure
    (`slice_run`'s `_run_failed`) reaches `_slice` as the Bambuddy one does: the run's
    error keeps its problem and carries one `object-conflict` warning for the plate."""
    detail = (
        "Object conflicts were detected. Please verify the slicing of all plates in"
        " Bambu Studio before uploading."
    )
    failure = _run_failed(422, "The slice failed", detail)
    fake, run = await _run(
        client, pg_pool, registry_native, blobs=Blobs(), plates=[2], slice_failures=[failure]
    )
    assert run.status == "failed" and run.error is not None
    assert (run.error.status, run.error.detail) == (422, detail)
    [warning] = run.error.extensions["warnings"]
    assert (warning["kind"], warning["plate_id"]) == ("object-conflict", 2)
    assert fake.lan_prints == 0


async def test_a_spool_in_no_tray_is_refused_with_colour_match_off(
    client: Client, pg_pool: PgPool, fake_lan: FakeLan, registry_native: str
) -> None:
    """#8683: with ``force_colour_match`` off, an SB spool no tray holds cannot be mapped
    to a tray, so the start is refused with a 422 that names it, and nothing is sent."""
    plan = FilamentPlan(slots=[SlotChoice(slot_id=1, spool_id=12)], force_colour_match=False)
    _, run = await _run(client, pg_pool, registry_native, blobs=Blobs(), plan=plan)
    assert run.status == "failed"
    assert run.error is not None and run.error.status == 422
    assert "S-12 is not loaded in Fake H2C" in run.error.detail
    assert fake_lan.project_files() == []


#: S-12 for slot 1 and HT-A for slot 2 (#8683).
SHELF = FilamentPlan(
    slots=[
        SlotChoice(slot_id=1, spool_id=12),
        SlotChoice(slot_id=2, spool_id=tray_spool_id(128, 0)),
    ]
)


class LoadedLater:
    """The SB spool in each tray of the printer (#8683): S-12 in none until ``loaded``,
    then in AMS 0 slot 1. Where it is otherwise: on "Shelf A"."""

    def __init__(self) -> None:
        self.loaded = False

    async def trays(self, printer_id: uuid.UUID, seen: object) -> TrayView:
        held = inventory_spool(12, None).spool
        trays = [TrayHolder(ams_id=0, tray_id=0, spool=held, found_by=None)]
        return TrayView(trays=trays if self.loaded else [], shelf=[])

    async def rows(self, bb_assignments: object) -> list[FilamentInventorySpool]:
        return [] if self.loaded else [inventory_spool(12, "Shelf A")]


async def test_a_spool_in_no_tray_queues_the_run_until_it_is_loaded(
    client: Client, pg_pool: PgPool, fake_lan: FakeLan, registry_native: str
) -> None:
    """#8683: with ``force_colour_match`` on (the default), a run whose SB spool no tray
    holds sends nothing and succeeds queued, naming the spool and its place. Its sequence
    waits until a tray holds it, then starts with that tray mapped: tray ids only."""
    reads = LoadedLater()
    seen: dict[str, Any] = {}

    async def load_it(client: Client, arg: PrintRunInput, fake: NativeFake) -> None:
        seen["queued"] = await _queued(fake)
        await asyncio.sleep(1.0)
        seen["sent"] = len(fake_lan.project_files())
        reads.loaded = True

    fake, run = await _run(
        client,
        pg_pool,
        registry_native,
        blobs=Blobs(),
        plan=SHELF,
        reports=FakeReports(fake_lan),
        sb_spools=reads,
        during=load_it,
    )
    queued: PrintRunResult = seen["queued"]
    assert queued.lan == [] and queued.lan_waiting == [1] and queued.lan_queued is None
    [awaited] = queued.lan_awaiting_spools
    assert (awaited.slot_id, awaited.sb_number, awaited.storage_location) == (1, 12, "Shelf A")
    assert seen["sent"] == 0
    assert run.status == "succeeded"
    result = run.result
    assert result is not None and result.lan_waiting == [] and result.lan_stopped is None
    assert result.lan_awaiting_spools == []
    [sent] = fake_lan.project_files()
    assert sent["ams_mapping"] == [0, 128]
    # Its first start names the slice and the sliced file, as a busy queue's does.
    [outcome] = fake.outcomes
    assert result.sliced_library_file_id == outcome.sliced_library_file_id


@pytest.mark.parametrize(
    ("side", "planned", "refused"),
    [
        ("R", None, "S-12 is not loaded in Fake H2C's right AMS"),
        ("L", None, None),
        # The run's own nozzle plan wins over the plate's sides (`printing._sides`).
        ("R", "L", None),
    ],
)
async def test_a_sliced_plates_own_sides_choose_the_tray(
    client: Client,
    pg_pool: PgPool,
    fake_lan: FakeLan,
    registry_native: str,
    side: Side,
    planned: Side | None,
    refused: str | None,
) -> None:
    """A sliced file's plate says which nozzle each slot prints from, and a run with no
    nozzle plan of its own maps the slot only to a tray that feeds that side (#8683):
    S-12 in AMS 0, which feeds the left nozzle on the H2C with no Track Switch, starts
    a slot sliced for the left and is refused for one sliced for the right. A run with
    a nozzle plan maps by the plan, whatever the plate says."""
    del as_the_h2c(fake_lan)["fila_switch"]
    # Without the switch an AMS names its extruder in ``info`` bits 8-11
    # (`printers/status.py` `_routing`): 1, the left, for AMS 0.
    fake_lan.printer.state["ams"]["ams"][0]["info"] = "11002103"
    reads = LoadedLater()
    reads.loaded = True
    plan = FilamentPlan(slots=[SlotChoice(slot_id=1, spool_id=12)], force_colour_match=False)
    _, run = await _run(
        client,
        pg_pool,
        registry_native,
        blobs=Blobs(),
        plan=plan,
        sb_spools=reads,
        sides={1: side},
        nozzle_plan=None
        if planned is None
        else NozzlePlan(
            slots=[PlannedSlot(slot_id=1, side=planned, name="S-12")],
            size="0.4",
            left_flow="standard",
            right_flow="standard",
            summary="S-12 → " + planned,
        ),
    )
    if refused is None:
        assert run.status == "succeeded", run.error
        [sent] = fake_lan.project_files()
        assert sent["ams_mapping"][0] == 0
    else:
        assert run.status == "failed"
        assert run.error is not None and run.error.status == 422
        assert refused in run.error.detail
        assert fake_lan.project_files() == []


async def test_a_run_waiting_for_a_spool_can_be_stopped_and_blocks_no_other_run(
    client: Client, pg_pool: PgPool, fake_lan: FakeLan, registry_native: str
) -> None:
    """#8683: while a run waits for a spool, a later run on the same printer that can
    print starts at once. Stop ends the wait: the waiting run records its prints stopped
    and sent nothing."""
    seen: dict[str, Any] = {}

    async def another_run_then_stop(client: Client, arg: PrintRunInput, fake: NativeFake) -> None:
        await _queued(fake)
        _, other = await _run(client, pg_pool, registry_native, blobs=Blobs(), run_id="run-2")
        seen["other"] = other
        seen["sent"] = [entry["subtask_name"] for entry in fake_lan.project_files()]
        await client.get_workflow_handle(lan_sequence_id("run-1")).cancel()

    _, run = await _run(
        client,
        pg_pool,
        registry_native,
        blobs=Blobs(),
        plan=SHELF,
        reports=FakeReports(fake_lan),
        sb_spools=LoadedLater(),
        during=another_run_then_stop,
    )
    other: PrintRun = seen["other"]
    assert other.status == "succeeded" and other.result is not None
    assert [start.subtask_name for start in other.result.lan] == ["scadbuddy-run-2-p1"]
    assert seen["sent"] == ["scadbuddy-run-2-p1"]
    result = run.result
    assert result is not None and result.lan == [] and result.lan_stopped is not None
    assert result.lan_awaiting_spools == []
    assert len(fake_lan.project_files()) == 1


async def test_a_native_path_planned_without_the_checks_mark_queues_in_bambuddy(
    client: Client, pg_pool: PgPool, fake_lan: FakeLan, registry_native: str
) -> None:
    """#4540 review: a run checked by a build before the LAN branch could plan
    ``path="native"`` past no gate (several plates, inventory spools). Upgraded mid-run,
    it stays on Bambuddy's branch: only the check's ``lan_start`` takes the LAN."""
    fake, run = await _run(client, pg_pool, registry_native, blobs=Blobs(), lan_start=False)
    assert run.status == "succeeded"
    assert "enqueue:1" in fake.calls
    assert fake_lan.received()["ftps"] == [] and fake_lan.project_files() == []
    assert [outcome.lan for outcome in fake.outcomes] == [None]
    # #6122: a run that queues in Bambuddy holds no file for the print worker's read.
    assert fake.holds_for == [None]


async def test_what_the_slicer_said_of_each_plate_reaches_the_runs_result(
    client: Client, pg_pool: PgPool, fake_lan: FakeLan, registry_native: str
) -> None:
    """#10165: each sliced plate's warnings go to ``print_finish`` as ``slicer`` warnings
    that name the plate, so the run's result carries them."""
    floating = "It seems object part.stl has floating regions."
    _, run = await _run(
        client,
        pg_pool,
        registry_native,
        blobs=Blobs(),
        plates=[1, 2],
        reports=FakeReports(fake_lan),
        slicer_said=[floating, floating],
    )
    assert run.status == "succeeded" and run.result is not None
    assert run.result.warnings == [
        FilamentWarning(kind="slicer", plate_id=1, message=floating),
        FilamentWarning(kind="slicer", plate_id=2, message=floating),
    ]


async def test_a_prepare_warning_of_a_slice_reaches_the_runs_result_under_its_own_kind(
    client: Client, pg_pool: PgPool, fake_lan: FakeLan, registry_native: str
) -> None:
    """#11235: a slice whose prepare skipped the filament presets' per-part values goes
    to ``print_finish`` as ``filament-parts-skipped``; the slicer's own text stays
    ``slicer``."""
    floating = "It seems object part.stl has floating regions."
    _, run = await _run(
        client,
        pg_pool,
        registry_native,
        blobs=Blobs(),
        reports=FakeReports(fake_lan),
        slicer_said=[FILAMENT_PARTS_SKIPPED, floating],
    )
    assert run.status == "succeeded" and run.result is not None
    assert run.result.warnings == [
        FilamentWarning(kind="filament-parts-skipped", plate_id=1, message=FILAMENT_PARTS_SKIPPED),
        FilamentWarning(kind="slicer", plate_id=1, message=floating),
    ]


async def test_a_plate_sliced_again_for_a_later_copy_adds_its_new_warnings(
    client: Client, pg_pool: PgPool, fake_lan: FakeLan, registry_native: str
) -> None:
    """#10165: ``PrintLanSequence`` joins or slices the plate again before a later copy;
    what that slice was warned of reaches the run's result, each warning once."""
    _, run = await _run(
        client,
        pg_pool,
        registry_native,
        blobs=Blobs(),
        copies=2,
        reports=FakeReports(fake_lan),
        slicer_said_each=[["Floating regions."], ["Floating regions.", "Large overhangs."]],
    )
    assert run.status == "succeeded" and run.result is not None
    assert run.result.warnings == [
        FilamentWarning(kind="slicer", plate_id=1, message="Floating regions."),
        FilamentWarning(kind="slicer", plate_id=1, message="Large overhangs."),
    ]


async def test_a_lan_run_holds_its_sliced_file(
    client: Client, pg_pool: PgPool, fake_lan: FakeLan, registry_native: str
) -> None:
    """#6122: a LAN run's ``slice_run`` is sent the run's id, so the file it slices is
    held for the run and the print worker's read URL of it follows the run."""
    fake, run = await _run(client, pg_pool, registry_native, blobs=Blobs())
    assert run.status == "succeeded"
    assert fake.holds_for == [run.id]


async def test_a_lan_runs_later_copy_holds_its_file_for_the_run(
    client: Client, pg_pool: PgPool, fake_lan: FakeLan, registry_native: str
) -> None:
    """#6122: ``PrintLanSequence`` joins each later copy's slice for the same run, so a
    slice made again after the sweep is held for the run too."""
    fake, run = await _run(
        client, pg_pool, registry_native, blobs=Blobs(), copies=2, reports=FakeReports(fake_lan)
    )
    assert run.status == "succeeded"
    assert fake.holds_for == [run.id, run.id]


async def test_bambuddy_path_is_unchanged(client: Client) -> None:
    """A run planned on Bambuddy's path queues there, and never asks for the patch."""
    queue = f"print-{uuid.uuid4().hex[:8]}"
    fake = Fake()
    arg = PrintRunInput(
        subject="o" * 32,
        slug="demo",
        key=uuid.uuid4().hex,
        source=SourceSpec(kind="output", output_id="o" * 32),
        repeat_window_s=0,
        request=PrintRunRequest(
            filament_plan=FilamentPlan(slots=[]),
            choices=PrintChoices(nozzles=[NozzleChoice(size="0.4")]),
        ),
    )
    async with (
        Worker(
            client,
            task_queue=queue,
            workflows=[PrintRunWorkflow, FollowPrint],
            activities=fake.all(),
        ),
        Worker(client, task_queue=follow_queue(queue), activities=[fake.follow_print]),
    ):
        await start(client, queue, arg)
        run = await ended(client, arg)
        history = await client.get_workflow_handle(f"print-{arg.key}").fetch_history()
    assert run.status == "succeeded" and "enqueue:1" in fake.calls
    assert "native-print" not in history.to_json()


async def test_a_rack_print_sends_its_nozzle_mapping(
    client: Client, pg_pool: PgPool, fake_lan: FakeLan, registry_native: str
) -> None:
    """Item 370's plate on the H2C's rack as its report shows it: the pick, ranked from
    the report (no Bambuddy client exists here), is sent as ``nozzle_mapping``. Each
    group's colour is loaded on one eligible hotend but group 4's, so the pick is
    Bambuddy's own: ``[21, 18, 20, 17, 1, 17, -1 x26]``."""
    as_the_h2c(fake_lan)
    usage = Usage()
    fake, run = await _run(
        client, pg_pool, registry_native, blobs=Blobs(rack_3mf()), plan=RACK_TRAYS, rack=usage
    )
    assert run.status == "succeeded"
    [sent] = fake_lan.project_files()
    assert sent["ams_mapping"] == MEASURED["plate"]["ams_mapping"]
    assert sent["nozzle_mapping"] == MEASURED["plate"]["nozzle_mapping"]
    # Ranked over the hotends the report lists (the carriage's fills position 4).
    assert [len(serials) for serials in usage.asked] == [6]
    # #4543: the picks are saved under the run and the start, with the spools each
    # group printed from, so Least used sees the open pick and the follow settles it.
    stem = "scadbuddy-run-1-p1"
    [(run_id, subtask, printer, picks)] = usage.picks
    assert (run_id, subtask, printer) == ("run-1", stem, registry_native)
    assert sorted(pick.position for pick in picks) == [2, 3, 5, 6]
    assert all(pick.serial and pick.spools for pick in picks)
    [outcome] = fake.outcomes
    assert outcome.lan is not None
    assert (outcome.lan.run_id, outcome.lan.plate_id) == ("run-1", 1)


def _h3c_plan(*slots: int) -> FilamentPlan:
    return FilamentPlan(
        slots=[
            SlotChoice(slot_id=number, spool_id=tray_spool_id(32, slot))
            for number, slot in enumerate(slots, start=1)
        ]
    )


@pytest.fixture
def registry_h3c(pg_pool: PgPool, registry_native: str) -> str:
    with pg_pool.connection() as conn:
        conn.execute("UPDATE printers SET model = 'H3C' WHERE id = %s", (registry_native,))
    return registry_native


async def test_an_h3c_print_sends_the_ams_3hs_slots_and_no_nozzle_mapping(
    client: Client, pg_pool: PgPool, fake_lan: FakeLan, registry_h3c: str
) -> None:
    """#10333: filament 1 (sliced for 0.4 Standard) from slot 1 and filament 2 (0.4 High
    Flow) from slot 5, whose hotend is High Flow. Both arrays go, as Bambu Studio sends
    them, and no ``nozzle_mapping``: the slot decides the hotend."""
    h3c_state(fake_lan.printer.state, p5="HH01 0.4")
    _, run = await _run(
        client, pg_pool, registry_h3c, blobs=Blobs(h3c_3mf()), plan=_h3c_plan(0, 4), rack=Usage()
    )
    assert run.status == "succeeded", run.error
    [sent] = fake_lan.project_files()
    assert sent["ams_mapping"] == [28, 32] and sent["use_ams"] is True
    assert sent["ams_mapping2"] == [{"ams_id": 32, "slot_id": 0}, {"ams_id": 32, "slot_id": 4}]
    assert "nozzle_mapping" not in sent
    assert sent["nozzle_offset_cali"] == 2


@pytest.mark.parametrize(
    ("payload", "slots", "said"),
    [
        (
            h3c_3mf(),
            (0, 1),
            "AMS-3H slot 2 feeds a 0.4 mm Standard hotend, and filament 2 is sliced for"
            " 0.4 mm High Flow.",
        ),
        (h3c_3mf(), (0,), "Filament 2 has no AMS slot chosen."),
        (rack_3mf(), (0, 1, 2, 3, 4, 5), "Slice it for this printer"),
        (b"not a 3MF", (0, 1), "Slice it for this printer"),
    ],
    ids=["another flow", "a filament with no slot", "an H2C's file", "an unreadable file"],
)
async def test_an_h3c_start_that_does_not_fit_its_hotends_sends_nothing(
    client: Client,
    pg_pool: PgPool,
    fake_lan: FakeLan,
    registry_h3c: str,
    payload: bytes,
    slots: tuple[int, ...],
    said: str,
) -> None:
    h3c_state(fake_lan.printer.state, p5="HH01 0.4")
    _, run = await _run(client, pg_pool, registry_h3c, blobs=Blobs(payload), plan=_h3c_plan(*slots))
    assert run.status == "failed" and run.error is not None
    assert said in run.error.detail
    assert fake_lan.project_files() == []


async def test_an_h3c_that_reports_no_ams_3h_is_sent_nothing(
    client: Client, pg_pool: PgPool, fake_lan: FakeLan, registry_h3c: str
) -> None:
    _, run = await _run(client, pg_pool, registry_h3c, blobs=Blobs(h3c_3mf()))
    assert run.status == "failed" and run.error is not None
    assert "reports no AMS-3H" in run.error.detail
    assert fake_lan.project_files() == []


async def test_the_rack_pick_reads_the_printers_report(
    client: Client, pg_pool: PgPool, fake_lan: FakeLan, registry_native: str
) -> None:
    """Swap the filaments the report says hotends 17 and 21 last ran: the two Standard
    groups swap hotends with them."""
    device = as_the_h2c(fake_lan)
    info = {entry["id"]: entry for entry in device["nozzle"]["info"]}
    info[17]["color_m"], info[21]["color_m"] = info[21]["color_m"], info[17]["color_m"]
    _, run = await _run(client, pg_pool, registry_native, blobs=Blobs(rack_3mf()), plan=RACK_TRAYS)
    assert run.status == "succeeded"
    [sent] = fake_lan.project_files()
    assert sent["nozzle_mapping"] == [17, 18, 20, 21, 1, 21] + [-1] * 26


async def test_a_rack_pick_that_cannot_be_made_lets_the_printer_pick(
    client: Client, pg_pool: PgPool, fake_lan: FakeLan, registry_native: str
) -> None:
    """No 0.4 Standard hotend left on the rack: no ``nozzle_mapping``, never a guess."""
    device = as_the_h2c(fake_lan)
    nozzle = device["nozzle"]
    nozzle["info"] = [e for e in nozzle["info"] if e["id"] not in (17, 21)]
    fake, run = await _run(
        client, pg_pool, registry_native, blobs=Blobs(rack_3mf()), plan=RACK_TRAYS
    )
    assert run.status == "succeeded"
    [sent] = fake_lan.project_files()
    assert "nozzle_mapping" not in sent
    # The run says the printer picked, and never what the pick it dropped chose (#4545).
    [outcome] = fake.outcomes
    assert outcome.lan is not None
    assert [w.message for w in outcome.lan.warnings] == [
        "Rack pick left to the printer: ScadBuddy could not pick a hotend for every rack group."
    ]


async def test_a_hand_picked_rack_position_is_sent(
    client: Client, pg_pool: PgPool, fake_lan: FakeLan, registry_native: str
) -> None:
    """The dialog's one rack-side position goes to the lowest rack group (``manual_for``):
    group 1 on position 6, so group 2 takes 17."""
    as_the_h2c(fake_lan)
    _, run = await _run(
        client,
        pg_pool,
        registry_native,
        blobs=Blobs(rack_3mf()),
        plan=RACK_TRAYS,
        rack_position=6,
    )
    assert run.status == "succeeded"
    [sent] = fake_lan.project_files()
    assert sent["nozzle_mapping"][:6] == [17, 18, 20, 21, 1, 21]


def test_lan_uploaded_carries_the_project_filament_count() -> None:
    assert LanUploaded(remote_name="x", md5="m", bytes=1).filament_count == 1


async def test_let_bambuddy_pick_over_the_lan_says_the_printer_picks(
    client: Client, pg_pool: PgPool, fake_lan: FakeLan, registry_native: str
) -> None:
    """#4545: "Let Bambuddy pick" sends no ``nozzle_mapping``, and a position picked by
    hand for a plate with several rack groups is dropped with it; the run says both."""
    as_the_h2c(fake_lan)
    fake, run = await _run(
        client,
        pg_pool,
        registry_native,
        blobs=Blobs(rack_3mf()),
        plan=RACK_TRAYS,
        rack_position=6,
        rack_algorithm="bambuddy",
    )
    assert run.status == "succeeded"
    [sent] = fake_lan.project_files()
    assert "nozzle_mapping" not in sent
    [outcome] = fake.outcomes
    assert outcome.lan is not None
    messages = [w.message for w in outcome.lan.warnings]
    assert messages[0].startswith("Rack position 6 was not sent: the slice put the rack side in")
    assert not any("got position" in message for message in messages)
    assert messages[-1] == (
        "Rack pick left to the printer: Let Bambuddy pick sends no hotends over the LAN."
    )


async def test_a_sent_rack_pick_carries_no_left_to_the_printer_warning(
    client: Client, pg_pool: PgPool, fake_lan: FakeLan, registry_native: str
) -> None:
    as_the_h2c(fake_lan)
    fake, run = await _run(
        client, pg_pool, registry_native, blobs=Blobs(rack_3mf()), plan=RACK_TRAYS
    )
    assert run.status == "succeeded"
    [sent] = fake_lan.project_files()
    assert "nozzle_mapping" in sent
    [outcome] = fake.outcomes
    assert outcome.lan is not None
    assert not any(w.kind == "rack-left-to-bambuddy" for w in outcome.lan.warnings)


async def test_the_rack_is_recorded_seen_once_per_report_read(
    client: Client, pg_pool: PgPool, fake_lan: FakeLan, registry_native: str
) -> None:
    """#4545: recorded at the report ``lan_print`` reads, not by the pick, so a plate
    that prints nothing from the rack records it too, once."""
    PrinterStore(pg_pool, KEK).link_bambuddy(registry_native, 9, by=MERGED_BY)
    as_the_h2c(fake_lan)
    usage = Usage()
    _, run = await _run(client, pg_pool, registry_native, blobs=Blobs(), rack=usage)
    assert run.status == "succeeded"
    assert usage.seen_on == [registry_native] and usage.asked == []


async def test_a_lan_only_printers_rack_is_recorded_seen_by_its_registry_id(
    client: Client, pg_pool: PgPool, fake_lan: FakeLan, registry_native: str
) -> None:
    """#4971: a printer with no Bambuddy id records its hotends under its registry id."""
    as_the_h2c(fake_lan)
    usage = Usage()
    _, run = await _run(client, pg_pool, registry_native, blobs=Blobs(), rack=usage)
    assert run.status == "succeeded"
    assert usage.seen_on == [registry_native]


async def test_copies_start_one_after_another(
    client: Client, pg_pool: PgPool, fake_lan: FakeLan, registry_native: str
) -> None:
    """#4541: the printer has no queue, so the run is one. The second copy starts once
    the printer has finished the first, under a name of its own; the run succeeds at the
    first start, and its result is rewritten as the second is made."""
    fake, run = await _run(
        client, pg_pool, registry_native, blobs=Blobs(), copies=2, reports=FakeReports(fake_lan)
    )
    assert run.status == "succeeded"
    stem = "scadbuddy-run-1-p1"
    assert [sent["subtask_name"] for sent in fake_lan.project_files()] == [stem, f"{stem}-c2"]
    names = [entry["name"] for entry in fake_lan.received()["ftps"]]
    assert names == [f"/{stem}.3mf", f"/{stem}-c2.3mf"]
    # Succeeded with the second copy still to come, then each step recorded.
    assert fake.calls.index("succeed") < fake.calls.index("lan_update")
    first, second = fake.updates[0], fake.updates[-1]
    assert first.lan_waiting == [1] and first.lan[0].ended == "done"
    assert [start.subtask_name for start in second.lan] == [stem, f"{stem}-c2"]
    assert [start.plate_id for start in second.lan] == [1, 1]
    assert second.lan_waiting == [] and second.lan_stopped is None
    assert run.result == second
    # One plate, recorded once, as Bambuddy's one queue item stands for its copies.
    assert len(fake.outcomes) == 1


async def test_a_later_copy_whose_slice_was_swept_is_sliced_again(
    client: Client, pg_pool: PgPool, fake_lan: FakeLan, registry_native: str
) -> None:
    """Review of #4940: days may pass before a later copy, and the slice's row (with its
    hold on the blob) is swept hours after it finished. Each later copy joins its plate's
    slice again, which slices it again once it is gone, and uploads that blob."""
    swept = "slice-" + "b" * 64
    blobs = Blobs()
    fake, run = await _run(
        client,
        pg_pool,
        registry_native,
        blobs=blobs,
        copies=2,
        reports=FakeReports(fake_lan),
        slice_keys=[BLOB, swept],
    )
    assert run.status == "succeeded"
    result = run.result
    assert result is not None and result.lan_stopped is None and len(result.lan) == 2
    assert fake.calls.count("slice_run:1") == 2
    assert blobs.read[-1] == swept
    assert len(fake_lan.project_files()) == 2


async def test_every_plate_is_sliced_before_the_first_starts(
    client: Client, pg_pool: PgPool, fake_lan: FakeLan, registry_native: str
) -> None:
    fake, run = await _run(
        client,
        pg_pool,
        registry_native,
        blobs=Blobs(),
        plates=[1, 2],
        reports=FakeReports(fake_lan),
    )
    assert run.status == "succeeded"
    assert fake.calls.index("slice_run:2") < fake.calls.index("record")
    params = [sent["param"] for sent in fake_lan.project_files()]
    assert params == ["Metadata/plate_1.gcode", "Metadata/plate_2.gcode"]
    assert [outcome.lan.subtask_name for outcome in fake.outcomes if outcome.lan] == [
        "scadbuddy-run-1-p1",
        "scadbuddy-run-1-p2",
    ]
    assert run.result is not None and [s.plate_id for s in run.result.lan] == [1, 2]


async def test_a_later_start_that_fails_stops_the_rest(
    client: Client, pg_pool: PgPool, fake_lan: FakeLan, registry_native: str
) -> None:
    """The run has succeeded by then, so it stays so; the starts it never made say why."""
    printer = fake_lan.printer
    missing = printer._missing
    printer._missing = lambda path: "the file is gone" if "-c2" in str(path) else missing(path)
    _, run = await _run(
        client, pg_pool, registry_native, blobs=Blobs(), copies=3, reports=FakeReports(fake_lan)
    )
    assert run.status == "succeeded"
    assert len(fake_lan.project_files()) == 2
    result = run.result
    assert result is not None and result.lan_waiting == [1, 1]
    stopped = result.lan_stopped
    assert stopped is not None and stopped.stage == "failed"
    assert stopped.message.startswith("Plate 1 was not started, nor the plates after it:")
    assert "refused the print" in stopped.message
    # Copy 1 printed: only the copies from 2 on were not sent (review of #6882).
    assert "safe to print again" not in stopped.message
    assert "Nothing was sent for plate 1, copy 2, or the prints after it" in stopped.message


async def _cancel_while_it_waits(client: Client, arg: PrintRunInput, fake: NativeFake) -> None:
    while "succeed" not in fake.calls:
        await asyncio.sleep(0.1)
    await asyncio.sleep(1.0)
    await client.get_workflow_handle(lan_sequence_id("run-1")).cancel()


async def test_a_cancel_while_it_waits_stops_the_rest(
    client: Client, pg_pool: PgPool, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    async with running_fake_lan(tmp_path, monkeypatch, print_seconds=60.0) as slow:
        printers = PrinterStore(pg_pool, KEK)
        row = printers.create(PrinterCreate(serial=slow.serial, name="Fake H2C", model="H2C"))
        printers.link_lan(
            row.id,
            LanLink(host=slow.host, access_code=slow.access_code),
            cert_sha256=slow.cert_sha256,
        )
        _, run = await _run(
            client,
            pg_pool,
            row.id,
            blobs=Blobs(),
            copies=2,
            reports=FakeReports(slow),
            during=_cancel_while_it_waits,
        )
        assert len(slow.project_files()) == 1
    assert run.status == "succeeded"
    result = run.result
    assert result is not None and result.lan_waiting == [1]
    assert result.lan_stopped is not None and result.lan_stopped.stage == "cancelled"


async def test_a_cancel_while_it_succeeds_stops_the_rest(
    client: Client, pg_pool: PgPool, fake_lan: FakeLan, registry_native: str
) -> None:
    """Review of #4940: a cancel ``print_succeed`` absorbs starts no sequence, and the
    run's result says the waiting copies were stopped, so they never read as queued."""
    gate = asyncio.Event()

    async def cancel_while_it_succeeds(
        client: Client, arg: PrintRunInput, fake: NativeFake
    ) -> None:
        while "succeed" not in fake.calls:
            await asyncio.sleep(0.1)
        await client.get_workflow_handle(f"print-{arg.key}").cancel()
        await asyncio.sleep(1.0)
        gate.set()

    fake, run = await _run(
        client,
        pg_pool,
        registry_native,
        blobs=Blobs(),
        copies=2,
        reports=FakeReports(fake_lan),
        during=cancel_while_it_succeeds,
        gates={"succeed": gate},
    )
    assert run.status == "succeeded" and len(fake_lan.project_files()) == 1
    result = run.result
    assert result is not None and result.lan_waiting == [1]
    assert result.lan_stopped is not None and result.lan_stopped.stage == "cancelled"
    assert fake.updates[-1].lan_stopped == result.lan_stopped
    with pytest.raises(RPCError):
        await client.get_workflow_handle(lan_sequence_id(run.id)).describe()


async def test_a_started_copy_whose_record_fails_is_still_followed(
    client: Client, pg_pool: PgPool, fake_lan: FakeLan, registry_native: str
) -> None:
    """Review of #4940: the start is on the run before its record, so a record that fails
    stops only the plates after it, and the one printing is still read as printing."""
    fake, run = await _run(
        client,
        pg_pool,
        registry_native,
        blobs=Blobs(),
        plates=[1, 2, 3],
        unrecorded={2},
        reports=FakeReports(fake_lan),
    )
    assert run.status == "succeeded" and "record:failed" in fake.calls
    result = run.result
    assert result is not None
    assert [start.plate_id for start in result.lan] == [1, 2] and result.lan_waiting == [3]
    stopped = result.lan_stopped
    assert stopped is not None and stopped.stage == "failed"
    assert stopped.message.startswith(
        "Plate 2 is printing, but it could not be recorded, so plate 3 and the plates after"
    )
    assert len(fake_lan.project_files()) == 2


async def _awaiting_clear(fake: NativeFake, count: int = 1) -> None:
    """Until the run has recorded its ``count``-th wait for a cleared plate."""
    async with asyncio.timeout(60):
        while sum(update.lan_awaiting_clear for update in fake.updates) < count:
            await asyncio.sleep(0.1)


async def test_a_plate_clear_waits_for_the_confirmation(
    client: Client, pg_pool: PgPool, fake_lan: FakeLan, registry_native: str
) -> None:
    """#4939: with ``lan_require_plate_clear`` on, the run waits after each print until
    someone says the plate is clear. A confirmation sent for an earlier wait (fewer
    starts than the run has made) starts nothing."""
    sent_early: list[int] = []

    async def confirm(client: Client, arg: PrintRunInput, fake: NativeFake) -> None:
        sequence = client.get_workflow_handle(lan_sequence_id("run-1"))
        await _awaiting_clear(fake)
        # A stale confirmation, for no print started yet.
        await sequence.signal(PLATE_CLEARED_SIGNAL, 0)
        await asyncio.sleep(1.5)
        sent_early.append(len(fake_lan.project_files()))
        await sequence.signal(PLATE_CLEARED_SIGNAL, 1)
        await _awaiting_clear(fake, 2)
        await sequence.signal(PLATE_CLEARED_SIGNAL, 2)

    fake, run = await _run(
        client,
        pg_pool,
        registry_native,
        blobs=Blobs(),
        copies=3,
        reports=FakeReports(fake_lan),
        plate_clear=True,
        during=confirm,
    )
    assert sent_early == [1]
    assert len(fake_lan.project_files()) == 3
    result = run.result
    assert result is not None and result.lan_waiting == [] and result.lan_stopped is None
    assert not result.lan_awaiting_clear
    waits = [update for update in fake.updates if update.lan_awaiting_clear]
    # Each wait names the print that ended, and the next still to start.
    assert [len(update.lan) for update in waits] == [1, 2]
    assert waits[0].lan[0].ended == "done" and waits[0].lan_waiting == [1, 1]


async def test_a_later_plates_spool_wait_asks_for_no_second_clear(
    client: Client, pg_pool: PgPool, fake_lan: FakeLan, registry_native: str
) -> None:
    """#8683 (review of 8819ec6): with ``lan_require_plate_clear`` on, a later copy whose
    spool is loaded only after the plate was said clear starts on that one signal. The
    printer still reads ``FINISH`` from the copy before, and the plate was cleared for it
    already, so the read after the spool wait asks for no second clear."""
    reads = LoadedLater()
    reads.loaded = True

    async def clear_then_load(client: Client, arg: PrintRunInput, fake: NativeFake) -> None:
        sequence = client.get_workflow_handle(lan_sequence_id("run-1"))
        await _awaiting_clear(fake)
        # The second copy's spool comes out of its tray before the plate is cleared.
        reads.loaded = False
        await sequence.signal(PLATE_CLEARED_SIGNAL, 1)
        await _awaiting_spools(fake)
        reads.loaded = True

    fake, run = await _run(
        client,
        pg_pool,
        registry_native,
        blobs=Blobs(),
        plan=SHELF,
        copies=2,
        reports=FakeReports(fake_lan),
        plate_clear=True,
        sb_spools=reads,
        during=clear_then_load,
    )
    assert run.status == "succeeded"
    result = run.result
    assert result is not None and result.lan_waiting == [] and result.lan_stopped is None
    assert len(fake_lan.project_files()) == 2
    assert _clear_waits(fake) == 1


def _spool_wait(update: PrintRunResult) -> bool:
    """``update`` is the spool wait's own: it names spools and no busy or clear wait (a
    busy queue's result may name its spools too)."""
    return (
        bool(update.lan_awaiting_spools)
        and update.lan_queued is None
        and not update.lan_awaiting_clear
    )


async def _awaiting_spools(fake: NativeFake) -> None:
    """Until the run has recorded its spool wait."""
    async with asyncio.timeout(60):
        while not any(_spool_wait(update) for update in fake.updates):
            await asyncio.sleep(0.1)


def _clear_waits(fake: NativeFake) -> int:
    """How many waits for a cleared plate the run recorded."""
    return sum(update.lan_awaiting_clear for update in fake.updates)


async def test_a_busy_queue_then_a_spool_wait_asks_for_no_second_clear(
    client: Client, pg_pool: PgPool, fake_lan: FakeLan, registry_native: str
) -> None:
    """#8683 (review of b51e915): a run queued on a busy printer whose spool is in no tray
    waits for the print to end and one plate-cleared signal, then for its spool. The
    printer still reads FINISH, but the plate was said clear since that print ended, so
    the run starts with no second clear."""
    busy(fake_lan)
    reads = LoadedLater()

    async def clear_then_load(client: Client, arg: PrintRunInput, fake: NativeFake) -> None:
        await _queued(fake)
        fake_lan.printer.state.update(gcode_state="FINISH")
        await _awaiting_clear(fake)
        await client.get_workflow_handle(lan_sequence_id("run-1")).signal(PLATE_CLEARED_SIGNAL, 0)
        await _awaiting_spools(fake)
        reads.loaded = True

    fake, run = await _run(
        client,
        pg_pool,
        registry_native,
        blobs=Blobs(),
        plan=SHELF,
        reports=FakeReports(fake_lan),
        plate_clear=True,
        queue_when_busy=True,
        sb_spools=reads,
        during=clear_then_load,
    )
    assert run.status == "succeeded"
    result = run.result
    assert result is not None and result.lan_waiting == [] and result.lan_stopped is None
    assert len(fake_lan.project_files()) == 1
    assert _clear_waits(fake) == 1


async def test_a_print_during_a_spool_wait_asks_for_a_new_clear(
    client: Client, pg_pool: PgPool, fake_lan: FakeLan, registry_native: str
) -> None:
    """#8683: the plate said clear once, the run waits for its spool. Meanwhile the
    printer runs another print, which ends: that plate is not clear, so once the spool
    is loaded the run asks again before it starts."""
    busy(fake_lan)
    reads = LoadedLater()
    seen: dict[str, Any] = {}

    async def clear_print_then_load(client: Client, arg: PrintRunInput, fake: NativeFake) -> None:
        sequence = client.get_workflow_handle(lan_sequence_id("run-1"))
        await _queued(fake)
        fake_lan.printer.state.update(gcode_state="FINISH")
        await _awaiting_clear(fake)
        await sequence.signal(PLATE_CLEARED_SIGNAL, 0)
        await _awaiting_spools(fake)
        # Another print starts and ends while the run waits for its spool.
        busy(fake_lan)
        await asyncio.sleep(1.0)
        fake_lan.printer.state.update(gcode_state="FINISH")
        reads.loaded = True
        await _awaiting_clear(fake, 2)
        seen["sent_before_clear"] = len(fake_lan.project_files())
        await sequence.signal(PLATE_CLEARED_SIGNAL, 0)

    fake, run = await _run(
        client,
        pg_pool,
        registry_native,
        blobs=Blobs(),
        plan=SHELF,
        reports=FakeReports(fake_lan),
        plate_clear=True,
        queue_when_busy=True,
        sb_spools=reads,
        during=clear_print_then_load,
    )
    assert seen["sent_before_clear"] == 0
    assert run.status == "succeeded"
    result = run.result
    assert result is not None and result.lan_waiting == [] and result.lan_stopped is None
    assert len(fake_lan.project_files()) == 1
    assert _clear_waits(fake) == 2


async def test_a_spool_loaded_while_another_print_runs_waits_for_it_then_one_clear(
    client: Client, pg_pool: PgPool, fake_lan: FakeLan, registry_native: str
) -> None:
    """#8842: the spool wait ends while the printer runs another print. The run sends
    nothing while it prints, waits for it to end (`_wait_busy`), then asks for one
    cleared plate, as that print's plate is not clear, and starts on that one signal.
    ``lan_require_plate_clear`` is off: the clear is the busy wait's own."""
    reads = LoadedLater()
    seen: dict[str, Any] = {}

    async def load_during_a_print(client: Client, arg: PrintRunInput, fake: NativeFake) -> None:
        await _awaiting_spools(fake)
        busy(fake_lan)
        await asyncio.sleep(1.0)
        reads.loaded = True
        await asyncio.sleep(1.5)
        seen["sent_while_busy"] = len(fake_lan.project_files())
        fake_lan.printer.state.update(gcode_state="FINISH")
        await _awaiting_clear(fake)
        seen["sent_before_clear"] = len(fake_lan.project_files())
        await client.get_workflow_handle(lan_sequence_id("run-1")).signal(PLATE_CLEARED_SIGNAL, 0)

    fake, run = await _run(
        client,
        pg_pool,
        registry_native,
        blobs=Blobs(),
        plan=SHELF,
        reports=FakeReports(fake_lan),
        queue_when_busy=True,
        sb_spools=reads,
        during=load_during_a_print,
    )
    assert seen == {"sent_while_busy": 0, "sent_before_clear": 0}
    assert run.status == "succeeded"
    result = run.result
    assert result is not None and result.lan_waiting == [] and result.lan_stopped is None
    assert len(fake_lan.project_files()) == 1
    assert _clear_waits(fake) == 1
    # The clear it asked for is the busy wait's, after the spool wait: no spool named.
    (clear,) = [update for update in fake.updates if update.lan_awaiting_clear]
    assert clear.lan_queued is not None and clear.lan_awaiting_spools == []


async def test_a_run_queued_for_spools_alone_asks_for_a_clear_once(
    client: Client, pg_pool: PgPool, fake_lan: FakeLan, registry_native: str
) -> None:
    """#8683: a run queued for its spools alone, on a printer that holds an ended print,
    has had no plate said clear: once the spool is loaded it asks once, and starts on
    that one signal."""
    busy(fake_lan, "FINISH")
    reads = LoadedLater()
    seen: dict[str, Any] = {}

    async def load_then_clear(client: Client, arg: PrintRunInput, fake: NativeFake) -> None:
        await _awaiting_spools(fake)
        reads.loaded = True
        await _awaiting_clear(fake)
        seen["sent_before_clear"] = len(fake_lan.project_files())
        await client.get_workflow_handle(lan_sequence_id("run-1")).signal(PLATE_CLEARED_SIGNAL, 0)

    fake, run = await _run(
        client,
        pg_pool,
        registry_native,
        blobs=Blobs(),
        plan=SHELF,
        reports=FakeReports(fake_lan),
        plate_clear=True,
        sb_spools=reads,
        during=load_then_clear,
    )
    assert seen["sent_before_clear"] == 0
    assert run.status == "succeeded"
    result = run.result
    assert result is not None and result.lan_waiting == [] and result.lan_stopped is None
    assert len(fake_lan.project_files()) == 1
    assert _clear_waits(fake) == 1


async def test_a_run_without_the_setting_never_waits_for_a_clear(
    client: Client, pg_pool: PgPool, fake_lan: FakeLan, registry_native: str
) -> None:
    fake, run = await _run(
        client, pg_pool, registry_native, blobs=Blobs(), copies=2, reports=FakeReports(fake_lan)
    )
    assert run.status == "succeeded" and len(fake_lan.project_files()) == 2
    assert not any(update.lan_awaiting_clear for update in fake.updates)


async def test_a_later_copy_gives_way_to_a_run_put_before_it(
    client: Client, pg_pool: PgPool, fake_lan: FakeLan, registry_native: str
) -> None:
    """#11779: with ``lan_require_plate_clear`` off the next copy starts with no one asked,
    so it waits for a run a person put before it, then for that run's print to end, and
    then for a clear plate, which holds the other run's print."""
    places = Places()
    places.ahead = True
    sent: list[int] = []

    async def other_run_prints(client: Client, arg: PrintRunInput, fake: NativeFake) -> None:
        async with asyncio.timeout(60):
            while not fake_lan.project_files():
                await asyncio.sleep(0.1)
        await asyncio.sleep(3)
        sent.append(len(fake_lan.project_files()))
        busy(fake_lan)
        places.ahead = False
        await asyncio.sleep(2)
        sent.append(sum(update.lan_awaiting_clear for update in fake.updates))
        fake_lan.printer.state.update(gcode_state="FINISH")
        await _awaiting_clear(fake)
        sent.append(len(fake_lan.project_files()))
        await client.get_workflow_handle(lan_sequence_id("run-1")).signal(PLATE_CLEARED_SIGNAL, 1)

    _, run = await _run(
        client,
        pg_pool,
        registry_native,
        blobs=Blobs(),
        copies=2,
        reports=FakeReports(fake_lan),
        places=places,
        during=other_run_prints,
    )
    assert sent == [1, 0, 1]
    assert len(fake_lan.project_files()) == 2
    result = run.result
    assert result is not None and result.lan_waiting == [] and result.lan_stopped is None
    assert not result.lan_awaiting_clear


async def test_giving_way_past_its_bound_stops_the_rest_and_says_why(
    client: Client,
    pg_pool: PgPool,
    fake_lan: FakeLan,
    registry_native: str,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """#11779: the time it gives way counts against `GIVE_WAY_BOUND`, never its own print's
    `LAN_WAIT_BOUND`, and the stop names the prints put before it."""
    monkeypatch.setattr("scadbuddy.workflows.printing.GIVE_WAY_BOUND", SHORT_WAIT)
    places = Places()
    places.ahead = True
    async with asyncio.timeout(BLOCK_TEST_BOUND):
        fake, run = await _run(
            client,
            pg_pool,
            registry_native,
            blobs=Blobs(),
            copies=2,
            reports=FakeReports(fake_lan),
            places=places,
            unsandboxed=True,
        )
    assert len(fake_lan.project_files()) == 1
    result = run.result
    assert result is not None and result.lan_stopped is not None
    assert result.lan_stopped.stage == "failed"
    assert result.lan_stopped.message.startswith("The prints put before plate 1 on the printer")
    # Its own print is recorded as ended before it gives way.
    assert fake.updates[0].lan[-1].ended == "done"


async def test_a_stop_while_it_waits_for_a_clear_stops_the_rest(
    client: Client, pg_pool: PgPool, fake_lan: FakeLan, registry_native: str
) -> None:
    """#4942: a stop (the sequence's cancel) while the run waits for a cleared plate
    starts none of the rest, and the run no longer reads as waiting for one."""

    async def stop(client: Client, arg: PrintRunInput, fake: NativeFake) -> None:
        await _awaiting_clear(fake)
        await client.get_workflow_handle(lan_sequence_id("run-1")).cancel()

    _, run = await _run(
        client,
        pg_pool,
        registry_native,
        blobs=Blobs(),
        copies=2,
        reports=FakeReports(fake_lan),
        plate_clear=True,
        during=stop,
    )
    assert len(fake_lan.project_files()) == 1
    result = run.result
    assert result is not None and result.lan_waiting == [1]
    assert result.lan_stopped is not None and result.lan_stopped.stage == "cancelled"
    assert not result.lan_awaiting_clear


#: How long a block test may run: past it, it fails rather than hangs (#9889).
BLOCK_TEST_BOUND = 120
#: The bound of a LAN wait in a test that lets one run past it (#9889).
SHORT_WAIT = timedelta(seconds=5)


def _facts(block: Block) -> dict[str, Any]:
    """``block`` without its times, which the workflow's clock sets."""
    return block.model_dump(exclude={"since", "ended_at"})


async def _block_open(fake: NativeFake, block_id: str) -> PrintRunResult:
    """The first result the run recorded with ``block_id`` as its open block."""
    async with asyncio.timeout(60):
        while True:
            for update in fake.updates:
                held = update.open_block()
                if held is not None and held.block_id == block_id:
                    return update
            await asyncio.sleep(0.1)


async def _clears(client: Client) -> int:
    """How many plate-cleared signals run-1's sequence counted. A query is answered after
    every signal sent before it, so it shows whether one was ignored."""
    sequence = client.get_workflow_handle(lan_sequence_id("run-1"))
    counted: int = await sequence.query(PLATE_CLEARS_QUERY, result_type=int)
    return counted


def _ends(run: PrintRun) -> list[tuple[str, str, str | None]]:
    """Each block of ``run``: its id, reason and how it ended."""
    assert run.result is not None
    return [(block.block_id, block.reason, block.how) for block in run.result.blocks]


async def _record_lan(client: Client, name: str, key: str, run_id: str) -> None:
    """With ``SCADBUDDY_RECORD_HISTORIES=1``, write the ``PrintRun`` and its sequence's
    histories as ``name`` for ``tests/test_print_replay.py`` (#9927)."""
    if os.environ.get("SCADBUDDY_RECORD_HISTORIES") != "1":
        return
    run = await client.get_workflow_handle(f"print-{key}").fetch_history()
    sequence = await client.get_workflow_handle(lan_sequence_id(run_id)).fetch_history()
    (HISTORIES / f"{name}.json").write_text(run.to_json())
    (SEQUENCE_HISTORIES / f"{name}.json").write_text(sequence.to_json())


async def test_a_plate_clear_wait_records_an_open_block_then_answered(
    client: Client, pg_pool: PgPool, fake_lan: FakeLan, registry_native: str
) -> None:
    """#9889: the wait for a cleared plate is a block of the run, open while it waits and
    ended ``answered`` by the confirmation that names it."""
    seen: dict[str, Any] = {}

    async def confirm(client: Client, arg: PrintRunInput, fake: NativeFake) -> None:
        seen["key"] = arg.key
        seen["waiting"] = await _block_open(fake, "run-1:1")
        await client.get_workflow_handle(lan_sequence_id("run-1")).signal(
            PLATE_CLEARED_SIGNAL, args=[1, "run-1:1"]
        )

    async with asyncio.timeout(BLOCK_TEST_BOUND):
        _, run = await _run(
            client,
            pg_pool,
            registry_native,
            blobs=Blobs(),
            copies=2,
            reports=FakeReports(fake_lan),
            plate_clear=True,
            during=confirm,
        )
    waiting: PrintRunResult = seen["waiting"]
    assert waiting.lan_awaiting_clear
    [block] = waiting.blocks
    assert _facts(block) == {
        "block_id": "run-1:1",
        "reason": "plate_clear",
        "detail": AWAITING_CLEAR.format(printer="the printer"),
        "waiting": 1,
        "spools": [],
        "how": None,
    }
    assert block.ended_at is None
    assert len(fake_lan.project_files()) == 2
    result = run.result
    assert result is not None and result.lan_waiting == []
    [ended_block] = result.blocks
    assert ended_block.block_id == "run-1:1" and ended_block.how == "answered"
    assert ended_block.ended_at is not None and ended_block.since == block.since
    assert result.open_block() is None
    await _record_lan(client, "lan_block_answered", seen["key"], "run-1")


async def test_a_confirm_for_another_block_is_ignored(
    client: Client, pg_pool: PgPool, fake_lan: FakeLan, registry_native: str
) -> None:
    """#9889: a confirmation that names a block the run does not hold now starts nothing;
    one with no block counts as before."""
    seen: dict[str, Any] = {}

    async def confirm(client: Client, arg: PrintRunInput, fake: NativeFake) -> None:
        sequence = client.get_workflow_handle(lan_sequence_id("run-1"))
        await _block_open(fake, "run-1:1")
        await sequence.signal(PLATE_CLEARED_SIGNAL, args=[1, "x:9"])
        seen["counted"] = await _clears(client)
        seen["sent"] = len(fake_lan.project_files())
        await sequence.signal(PLATE_CLEARED_SIGNAL, 1)

    async with asyncio.timeout(BLOCK_TEST_BOUND):
        _, run = await _run(
            client,
            pg_pool,
            registry_native,
            blobs=Blobs(),
            copies=2,
            reports=FakeReports(fake_lan),
            plate_clear=True,
            during=confirm,
        )
    assert (seen["counted"], seen["sent"]) == (0, 1)
    assert len(fake_lan.project_files()) == 2
    assert _ends(run) == [("run-1:1", "plate_clear", "answered")]


async def test_a_confirm_for_an_ended_block_is_ignored(
    client: Client, pg_pool: PgPool, fake_lan: FakeLan, registry_native: str
) -> None:
    """#9889, the spec's late confirm: block 1 ends, block 2 opens, and a confirmation
    that names block 1 clears no plate."""
    seen: dict[str, Any] = {}

    async def confirm(client: Client, arg: PrintRunInput, fake: NativeFake) -> None:
        sequence = client.get_workflow_handle(lan_sequence_id("run-1"))
        await _block_open(fake, "run-1:1")
        await sequence.signal(PLATE_CLEARED_SIGNAL, args=[1, "run-1:1"])
        await _block_open(fake, "run-1:2")
        # Late, for block 1, with the starts that would let the third copy go.
        await sequence.signal(PLATE_CLEARED_SIGNAL, args=[2, "run-1:1"])
        seen["counted"] = await _clears(client)
        seen["sent"] = len(fake_lan.project_files())
        await sequence.signal(PLATE_CLEARED_SIGNAL, args=[2, "run-1:2"])

    async with asyncio.timeout(BLOCK_TEST_BOUND):
        _, run = await _run(
            client,
            pg_pool,
            registry_native,
            blobs=Blobs(),
            copies=3,
            reports=FakeReports(fake_lan),
            plate_clear=True,
            during=confirm,
        )
    assert (seen["counted"], seen["sent"]) == (1, 2)
    assert len(fake_lan.project_files()) == 3
    assert _ends(run) == [
        ("run-1:1", "plate_clear", "answered"),
        ("run-1:2", "plate_clear", "answered"),
    ]


async def test_a_stop_ends_the_open_block_as_stopped(
    client: Client, pg_pool: PgPool, fake_lan: FakeLan, registry_native: str
) -> None:
    """#9889: a stop while the run waits ends its open block ``stopped``."""

    async def stop(client: Client, arg: PrintRunInput, fake: NativeFake) -> None:
        await _block_open(fake, "run-1:1")
        await client.get_workflow_handle(lan_sequence_id("run-1")).cancel()

    async with asyncio.timeout(BLOCK_TEST_BOUND):
        _, run = await _run(
            client,
            pg_pool,
            registry_native,
            blobs=Blobs(),
            copies=2,
            reports=FakeReports(fake_lan),
            plate_clear=True,
            during=stop,
        )
    result = run.result
    assert result is not None and result.lan_stopped is not None
    assert _ends(run) == [("run-1:1", "plate_clear", "stopped")]
    assert result.blocks[0].ended_at is not None


async def test_a_clear_wait_past_its_bound_ends_its_block_as_other(
    client: Client,
    pg_pool: PgPool,
    fake_lan: FakeLan,
    registry_native: str,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """#9889: a wait for a cleared plate that no one answers within `LAN_WAIT_BOUND`
    ends its block ``other``, not ``stopped``."""
    monkeypatch.setattr("scadbuddy.workflows.printing.LAN_WAIT_BOUND", SHORT_WAIT)
    async with asyncio.timeout(BLOCK_TEST_BOUND):
        _, run = await _run(
            client,
            pg_pool,
            registry_native,
            blobs=Blobs(),
            copies=2,
            reports=FakeReports(fake_lan),
            plate_clear=True,
            unsandboxed=True,
        )
    result = run.result
    assert result is not None and result.lan_stopped is not None
    assert _ends(run) == [("run-1:1", "plate_clear", "other")]


async def test_a_spool_wait_records_a_spools_block_ended_by_the_printer(
    client: Client, pg_pool: PgPool, fake_lan: FakeLan, registry_native: str
) -> None:
    """#9889: a wait for a spool is a ``spools`` block naming the spool, ended ``printer``
    once a tray holds it."""
    reads = LoadedLater()
    seen: dict[str, Any] = {}

    async def load_it(client: Client, arg: PrintRunInput, fake: NativeFake) -> None:
        seen["waiting"] = await _block_open(fake, "run-1:1")
        reads.loaded = True

    async with asyncio.timeout(BLOCK_TEST_BOUND):
        _, run = await _run(
            client,
            pg_pool,
            registry_native,
            blobs=Blobs(),
            plan=SHELF,
            reports=FakeReports(fake_lan),
            sb_spools=reads,
            during=load_it,
        )
    waiting: PrintRunResult = seen["waiting"]
    [block] = waiting.blocks
    assert (block.block_id, block.reason, block.waiting) == ("run-1:1", "spools", 1)
    assert [spool.sb_number for spool in block.spools] == [12]
    assert block.detail == AWAITING_SPOOLS.format(
        spools=awaited_text(block.spools[0]), printer="the printer"
    )
    result = run.result
    assert result is not None and result.lan_waiting == []
    assert _ends(run) == [("run-1:1", "spools", "printer")]
    assert result.blocks[0].ended_at is not None


class UnreadUntilLoaded(LoadedLater):
    """`LoadedLater` whose trays cannot be read until ``loaded`` (#9889): every awaited
    spool waits ``unread``."""

    async def trays(self, printer_id: uuid.UUID, seen: object) -> TrayView:
        if not self.loaded:
            raise ConnectionError("the API is away")
        return await super().trays(printer_id, seen)


async def test_a_wait_to_read_the_trays_records_a_trays_block(
    client: Client,
    pg_pool: PgPool,
    fake_lan: FakeLan,
    registry_native: str,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """#9889: while every awaited spool is ``unread`` the wait is a ``trays`` block, named
    as the progress names it and listing no spool, ended ``printer`` once the trays read."""
    monkeypatch.setattr("scadbuddy.printers.spool_wait.TRAY_READ_RETRIES", (0.0, 0.0))
    reads = UnreadUntilLoaded()
    seen: dict[str, Any] = {}

    async def read_them(client: Client, arg: PrintRunInput, fake: NativeFake) -> None:
        seen["waiting"] = await _block_open(fake, "run-1:1")
        reads.loaded = True

    async with asyncio.timeout(BLOCK_TEST_BOUND):
        _, run = await _run(
            client,
            pg_pool,
            registry_native,
            blobs=Blobs(),
            plan=SHELF,
            reports=FakeReports(fake_lan),
            sb_spools=reads,
            during=read_them,
        )
    waiting: PrintRunResult = seen["waiting"]
    assert [spool.unread for spool in waiting.lan_awaiting_spools] == [True]
    [block] = waiting.blocks
    assert _facts(block) == {
        "block_id": "run-1:1",
        "reason": "trays",
        "detail": AWAITING_TRAY_READ.format(printer="the printer"),
        "waiting": 1,
        "spools": [],
        "how": None,
    }
    assert _ends(run) == [("run-1:1", "trays", "printer")]


#: Another print the printer runs (#6871): Bambuddy's queue started it, or a person.
THEIRS = "Bambu Refill spool"


def busy(fake_lan: FakeLan, state: str = "RUNNING") -> None:
    """The fake printer reporting another print in ``state``, as the H2C did at 15:04
    UTC on 2026-11-21 (#6871)."""
    fake_lan.printer.state.update(gcode_state=state, subtask_name=THEIRS, print_error=0)


async def _queued(fake: NativeFake) -> PrintRunResult:
    """The result the run succeeded with, once it has."""
    async with asyncio.timeout(60):
        while not fake.succeeded:
            await asyncio.sleep(0.1)
    return fake.succeeded[0]


async def test_a_busy_printer_queues_the_print_and_starts_it_once_free_and_cleared(
    client: Client, pg_pool: PgPool, fake_lan: FakeLan, registry_native: str
) -> None:
    """#6871 rulings 1 and 2: the run reads the printer before it uploads. Busy, it sends
    nothing and succeeds queued, with its place; once the print it waits for ends and
    someone says the plate is clear, it uploads and starts."""
    busy(fake_lan)
    seen: dict[str, Any] = {}

    async def free_then_clear(client: Client, arg: PrintRunInput, fake: NativeFake) -> None:
        seen["queued"] = await _queued(fake)
        seen["sent_while_busy"] = (fake_lan.received()["ftps"], fake_lan.project_files())
        fake_lan.printer.state.update(gcode_state="FINISH")
        await _awaiting_clear(fake)
        seen["sent_before_clear"] = len(fake_lan.project_files())
        await client.get_workflow_handle(lan_sequence_id("run-1")).signal(PLATE_CLEARED_SIGNAL, 0)

    places = Places(place=2)
    fake, run = await _run(
        client,
        pg_pool,
        registry_native,
        blobs=Blobs(),
        reports=FakeReports(fake_lan),
        queue_when_busy=True,
        places=places,
        during=free_then_clear,
    )
    queued: PrintRunResult = seen["queued"]
    assert queued.lan == [] and queued.lan_waiting == [1]
    assert queued.lan_queued is not None
    assert (queued.lan_queued.state, queued.lan_queued.place) == ("RUNNING", 2)
    assert queued.lan_queued.job is not None and queued.lan_queued.job.subtask_name == THEIRS
    assert places.asked == [(registry_native, "run-1")]
    assert seen["sent_while_busy"] == ([], [])
    assert seen["sent_before_clear"] == 0
    assert run.status == "succeeded"
    result = run.result
    assert result is not None and result.lan_waiting == [] and result.lan_stopped is None
    assert [start.subtask_name for start in result.lan] == ["scadbuddy-run-1-p1"]
    assert result.lan_queued is None
    assert len(fake_lan.project_files()) == 1 and fake_lan.received()["refused"] == []
    # The plate is recorded once, by its start.
    assert [outcome.lan is not None for outcome in fake.outcomes] == [True]
    # #6871 review: its first start names the slice and the sliced file, as a run that
    # started at once does.
    [outcome] = fake.outcomes
    assert queued.sliced_library_file_id is None
    assert outcome.sliced_library_file_id is not None
    assert (result.slice_job_id, result.sliced_library_file_id) == (
        outcome.slice_job_id,
        outcome.sliced_library_file_id,
    )


async def test_a_busy_queue_records_a_busy_block_then_a_clear_block(
    client: Client, pg_pool: PgPool, fake_lan: FakeLan, registry_native: str
) -> None:
    """#9889: a run queued on a busy printer holds a ``printer_busy`` block while the
    other print runs, ended ``printer`` when it ends, then a ``plate_clear`` block."""
    busy(fake_lan)
    seen: dict[str, Any] = {}

    async def free_then_clear(client: Client, arg: PrintRunInput, fake: NativeFake) -> None:
        seen["busy"] = await _block_open(fake, "run-1:1")
        fake_lan.printer.state.update(gcode_state="FINISH")
        seen["clear"] = await _block_open(fake, "run-1:2")
        await client.get_workflow_handle(lan_sequence_id("run-1")).signal(
            PLATE_CLEARED_SIGNAL, args=[0, "run-1:2"]
        )

    async with asyncio.timeout(BLOCK_TEST_BOUND):
        _, run = await _run(
            client,
            pg_pool,
            registry_native,
            blobs=Blobs(),
            reports=FakeReports(fake_lan),
            queue_when_busy=True,
            during=free_then_clear,
        )
    [busy_block] = seen["busy"].blocks
    assert _facts(busy_block) == {
        "block_id": "run-1:1",
        "reason": "printer_busy",
        "detail": QUEUED_BUSY.format(printer="the printer"),
        "waiting": 1,
        "spools": [],
        "how": None,
    }
    ended_busy, clear = seen["clear"].blocks
    assert seen["clear"].lan_awaiting_clear
    assert (ended_busy.how, clear.reason) == ("printer", "plate_clear")
    assert clear.detail == QUEUED_PLATE.format(printer="the printer") and clear.how is None
    assert len(fake_lan.project_files()) == 1
    assert _ends(run) == [
        ("run-1:1", "printer_busy", "printer"),
        ("run-1:2", "plate_clear", "answered"),
    ]


async def test_a_named_confirm_for_a_busy_block_is_ignored(
    client: Client, pg_pool: PgPool, fake_lan: FakeLan, registry_native: str
) -> None:
    """#9889: a confirmation counts only for a block that waits for a cleared plate. One
    that names the open ``printer_busy`` block is ignored."""
    busy(fake_lan)
    seen: dict[str, Any] = {}

    async def confirm_then_stop(client: Client, arg: PrintRunInput, fake: NativeFake) -> None:
        sequence = client.get_workflow_handle(lan_sequence_id("run-1"))
        await _block_open(fake, "run-1:1")
        await sequence.signal(PLATE_CLEARED_SIGNAL, args=[0, "run-1:1"])
        seen["counted"] = await _clears(client)
        await sequence.cancel()

    async with asyncio.timeout(BLOCK_TEST_BOUND):
        _, run = await _run(
            client,
            pg_pool,
            registry_native,
            blobs=Blobs(),
            reports=FakeReports(fake_lan),
            queue_when_busy=True,
            during=confirm_then_stop,
        )
    assert seen["counted"] == 0
    assert fake_lan.project_files() == []
    assert _ends(run) == [("run-1:1", "printer_busy", "stopped")]


async def test_a_busy_wait_past_its_bound_ends_its_block_as_other(
    client: Client,
    pg_pool: PgPool,
    fake_lan: FakeLan,
    registry_native: str,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """#9889: a printer still busy at `LAN_WAIT_BOUND` times ``lan_wait`` out, and the
    run's ``printer_busy`` block ends ``other``, not ``stopped``."""
    busy(fake_lan)
    monkeypatch.setattr("scadbuddy.workflows.printing.LAN_WAIT_BOUND", SHORT_WAIT)
    async with asyncio.timeout(BLOCK_TEST_BOUND):
        _, run = await _run(
            client,
            pg_pool,
            registry_native,
            blobs=Blobs(),
            reports=FakeReports(fake_lan),
            queue_when_busy=True,
            unsandboxed=True,
        )
    result = run.result
    assert result is not None and result.lan_stopped is not None
    assert fake_lan.project_files() == []
    assert _ends(run) == [("run-1:1", "printer_busy", "other")]


async def test_a_queued_run_waits_again_when_the_printer_is_busy_once_cleared(
    client: Client, pg_pool: PgPool, fake_lan: FakeLan, registry_native: str
) -> None:
    """#6871: the plate said clear, the run reads the printer again before it uploads; a
    print started meanwhile is waited out too, and needs its own clear."""
    busy(fake_lan)
    sent_meanwhile: list[int] = []

    async def another_print_meanwhile(client: Client, arg: PrintRunInput, fake: NativeFake) -> None:
        await _queued(fake)
        sequence = client.get_workflow_handle(lan_sequence_id("run-1"))
        fake_lan.printer.state.update(gcode_state="FINISH")
        await _awaiting_clear(fake)
        fake_lan.printer.state.update(gcode_state="RUNNING", subtask_name="next one")
        await sequence.signal(PLATE_CLEARED_SIGNAL, 0)
        await asyncio.sleep(1.5)
        sent_meanwhile.append(len(fake_lan.project_files()))
        fake_lan.printer.state.update(gcode_state="FINISH")
        await _awaiting_clear(fake, 2)
        await sequence.signal(PLATE_CLEARED_SIGNAL, 0)

    fake, run = await _run(
        client,
        pg_pool,
        registry_native,
        blobs=Blobs(),
        reports=FakeReports(fake_lan),
        queue_when_busy=True,
        during=another_print_meanwhile,
    )
    assert sent_meanwhile == [0]
    assert run.status == "succeeded"
    assert len(fake_lan.project_files()) == 1 and fake_lan.received()["refused"] == []
    jobs = [
        update.lan_queued.job.subtask_name
        for update in fake.updates
        if update.lan_queued is not None and update.lan_queued.job is not None
    ]
    assert jobs[-1] == "next one"


async def test_an_idle_printer_starts_at_once_with_the_check_on(
    client: Client, pg_pool: PgPool, fake_lan: FakeLan, registry_native: str
) -> None:
    _, run = await _run(client, pg_pool, registry_native, blobs=Blobs(), queue_when_busy=True)
    assert run.status == "succeeded"
    result = run.result
    assert result is not None and result.lan_queued is None and result.lan_waiting == []
    assert len(fake_lan.project_files()) == 1
    with pytest.raises(RPCError):
        await client.get_workflow_handle(lan_sequence_id(run.id)).describe()


async def test_a_finished_print_holds_the_run_for_a_clear_when_the_setting_asks(
    client: Client, pg_pool: PgPool, fake_lan: FakeLan, registry_native: str
) -> None:
    """#6871 ruling 1: a printer holding a finished print whose plate must be cleared
    (``lan_require_plate_clear``) queues the run until someone says it is clear."""
    busy(fake_lan, "FINISH")
    seen: dict[str, Any] = {}

    async def clear(client: Client, arg: PrintRunInput, fake: NativeFake) -> None:
        seen["queued"] = await _queued(fake)
        await _awaiting_clear(fake)
        seen["sent"] = len(fake_lan.project_files())
        await client.get_workflow_handle(lan_sequence_id("run-1")).signal(PLATE_CLEARED_SIGNAL, 0)

    _, run = await _run(
        client,
        pg_pool,
        registry_native,
        blobs=Blobs(),
        reports=FakeReports(fake_lan),
        queue_when_busy=True,
        plate_clear=True,
        during=clear,
    )
    queued: PrintRunResult = seen["queued"]
    assert queued.lan_queued is not None and queued.lan_queued.job is None
    assert seen["sent"] == 0
    assert run.status == "succeeded" and len(fake_lan.project_files()) == 1


async def test_with_the_setting_off_a_busy_printer_refuses_and_nothing_was_sent(
    client: Client, pg_pool: PgPool, fake_lan: FakeLan, registry_native: str
) -> None:
    """#6871 ruling 5: off, the run sends as before and the printer refuses it; ruling
    4: that refusal is definite, so the run is failed with nothing queued."""
    busy(fake_lan)
    _, run = await _run(client, pg_pool, registry_native, blobs=Blobs(), queue_when_busy=False)
    assert run.status == "failed" and not run.may_have_queued
    error = run.error
    assert error is not None
    assert error.detail.startswith("Fake H2C refused the print: ERROR STATE.")
    assert "Nothing was sent to print" in error.detail
    assert fake_lan.received()["refused"][0]["reason"] == "ERROR STATE"


async def test_a_refusal_after_an_unsure_start_may_have_queued_and_never_says_safe(
    client: Client, pg_pool: PgPool, fake_lan: FakeLan, registry_native: str
) -> None:
    """#6871 ruling 4 (review of #6882): the first attempt's answer was lost, so it may
    have started; the second is refused. The run may have queued, and its text never
    says that printing again is safe."""
    printer = fake_lan.printer
    missing = printer._missing
    printer._missing = lambda path: "the file is gone" if "-2.3mf" in str(path) else missing(path)
    _, run = await _run(client, pg_pool, registry_native, blobs=Blobs(), unsent=1)
    assert run.status == "failed" and run.may_have_queued
    error = run.error
    assert error is not None and "refused the print: the file is gone." in error.detail
    assert "Nothing was sent" not in error.detail
    names = [entry["name"] for entry in fake_lan.received()["ftps"]]
    assert names == ["/scadbuddy-run-1-p1.3mf", "/scadbuddy-run-1-p1-2.3mf"]


async def test_a_start_whose_answer_is_lost_every_time_may_have_queued(
    client: Client, pg_pool: PgPool, fake_lan: FakeLan, registry_native: str
) -> None:
    """#6871 ruling 4: an outcome ScadBuddy cannot know (every start's answer lost) is
    the one that says the print may still be queued."""
    _, run = await _run(client, pg_pool, registry_native, blobs=Blobs(), unsure=3)
    assert run.status == "failed" and run.may_have_queued


#: Bambu Studio's support necessity warning (`filaments.SUPPORTS_NEEDED`), as the slicer
#: says it of an object it slices with supports off.
NEEDS_SUPPORTS = f"It seems object part.stl has floating regions. {SUPPORTS_NEEDED}"


async def test_a_slice_that_needs_supports_holds_the_run_until_someone_confirms(
    client: Client, pg_pool: PgPool, fake_lan: FakeLan, registry_native: str
) -> None:
    """#10167: a slice warned that an object needs supports sends nothing to the printer.
    The run succeeds with nothing started and waits in a ``supports`` block; once someone
    says it may print without them, it starts, and the block ends ``answered``."""
    seen: dict[str, Any] = {}

    async def confirm(client: Client, arg: PrintRunInput, fake: NativeFake) -> None:
        seen["key"] = arg.key
        seen["queued"] = await _queued(fake)
        seen["waiting"] = await _block_open(fake, "run-1:1")
        seen["sent_before"] = (fake_lan.received()["ftps"], fake_lan.project_files())
        await client.get_workflow_handle(lan_sequence_id("run-1")).signal(
            SUPPORTS_CONFIRMED_SIGNAL, "run-1:1"
        )

    async with asyncio.timeout(BLOCK_TEST_BOUND):
        _, run = await _run(
            client,
            pg_pool,
            registry_native,
            blobs=Blobs(),
            reports=FakeReports(fake_lan),
            slicer_said=[NEEDS_SUPPORTS],
            during=confirm,
        )
    queued: PrintRunResult = seen["queued"]
    assert queued.lan == [] and queued.lan_waiting == [1]
    assert queued.lan_awaiting_supports and queued.lan_queued is None
    assert seen["sent_before"] == ([], [])
    [block] = seen["waiting"].blocks
    assert _facts(block) == {
        "block_id": "run-1:1",
        "reason": "supports",
        "detail": AWAITING_SUPPORTS.format(printer="the printer"),
        "waiting": 1,
        "spools": [],
        "how": None,
    }
    result = run.result
    assert run.status == "succeeded" and result is not None
    assert result.lan_waiting == [] and result.lan_stopped is None
    assert not result.lan_awaiting_supports
    assert [start.subtask_name for start in result.lan] == ["scadbuddy-run-1-p1"]
    assert len(fake_lan.project_files()) == 1
    assert _ends(run) == [("run-1:1", "supports", "answered")]
    assert FilamentWarning(kind="slicer", plate_id=1, message=NEEDS_SUPPORTS) in result.warnings
    await _record_lan(client, "lan_supports_confirmed", seen["key"], "run-1")


async def test_a_supports_answer_before_the_wait_opens_no_block(
    client: Client, pg_pool: PgPool, fake_lan: FakeLan, registry_native: str
) -> None:
    """#11246: an answer the sequence has before its wait begins (the route records it
    while the sequence has not run yet) opens no ``supports`` block, writes no wait and
    sends no ``print.blocked``. A second sequence is started with the run's own input and
    the answer in its first workflow task (signal-with-start); the run's own sequence is
    then stopped."""
    seen: dict[str, Any] = {}

    async def answer_first(client: Client, arg: PrintRunInput, fake: NativeFake) -> None:
        await _block_open(fake, "run-1:1")
        own = client.get_workflow_handle(lan_sequence_id("run-1"))
        started = (await own.fetch_history()).events[0].workflow_execution_started_event_attributes
        [sequence] = await client.data_converter.decode(started.input.payloads, [LanSequenceInput])
        before = len(fake.updates)
        early = await client.start_workflow(
            LAN_SEQUENCE_WORKFLOW,
            sequence,
            id=f"{lan_sequence_id('run-1')}-early",
            task_queue=started.task_queue.name,
            start_signal=SUPPORTS_CONFIRMED_SIGNAL,
            result_type=PrintRun,
        )
        seen["run"] = await early.result()
        seen["updates"] = fake.updates[before:]
        await own.cancel()

    async with asyncio.timeout(BLOCK_TEST_BOUND):
        await _run(
            client,
            pg_pool,
            registry_native,
            blobs=Blobs(),
            reports=FakeReports(fake_lan),
            slicer_said=[NEEDS_SUPPORTS],
            during=answer_first,
        )
    updates: list[PrintRunResult] = seen["updates"]
    assert updates and not any(update.lan_awaiting_supports for update in updates)
    assert not any(block.reason == "supports" for update in updates for block in update.blocks)
    result = seen["run"].result
    assert result is not None and not result.lan_awaiting_supports
    assert [start.subtask_name for start in result.lan] == ["scadbuddy-run-1-p1"]


async def test_a_reused_slice_that_needs_supports_holds_the_run(
    client: Client, pg_pool: PgPool, fake_lan: FakeLan, registry_native: str
) -> None:
    """#10167: a plate that sends an earlier slice is not sliced again, and its slicer
    warnings come on the plan; one that says an object needs supports holds the run too."""
    seen: dict[str, Any] = {}

    async def confirm(client: Client, arg: PrintRunInput, fake: NativeFake) -> None:
        seen["queued"] = await _queued(fake)
        await _block_open(fake, "run-1:1")
        seen["sent_before"] = len(fake_lan.project_files())
        await client.get_workflow_handle(lan_sequence_id("run-1")).signal(
            SUPPORTS_CONFIRMED_SIGNAL, "run-1:1"
        )

    async with asyncio.timeout(BLOCK_TEST_BOUND):
        fake, run = await _run(
            client,
            pg_pool,
            registry_native,
            blobs=Blobs(),
            reports=FakeReports(fake_lan),
            sliced_file_id=41,
            plan_warnings=[FilamentWarning(kind="slicer", plate_id=1, message=NEEDS_SUPPORTS)],
            during=confirm,
        )
    assert not [call for call in fake.calls if call.startswith("slice_run")]
    assert seen["queued"].lan_awaiting_supports and seen["sent_before"] == 0
    assert _ends(run) == [("run-1:1", "supports", "answered")]


async def test_a_confirm_for_another_block_starts_nothing(
    client: Client, pg_pool: PgPool, fake_lan: FakeLan, registry_native: str
) -> None:
    """#10167: a confirmation that names another block is ignored; one that names none
    answers the wait."""
    seen: dict[str, Any] = {}

    async def confirm(client: Client, arg: PrintRunInput, fake: NativeFake) -> None:
        await _block_open(fake, "run-1:1")
        sequence = client.get_workflow_handle(lan_sequence_id("run-1"))
        await sequence.signal(SUPPORTS_CONFIRMED_SIGNAL, "x:9")
        await _clears(client)  # answered after the signal before it
        seen["sent"] = len(fake_lan.project_files())
        await sequence.signal(SUPPORTS_CONFIRMED_SIGNAL)

    async with asyncio.timeout(BLOCK_TEST_BOUND):
        _, run = await _run(
            client,
            pg_pool,
            registry_native,
            blobs=Blobs(),
            reports=FakeReports(fake_lan),
            slicer_said=[NEEDS_SUPPORTS],
            during=confirm,
        )
    assert seen["sent"] == 0
    assert run.result is not None and len(run.result.lan) == 1


@pytest.mark.parametrize("queue_when_busy", [True, False])
async def test_a_confirmed_run_waits_while_the_printer_is_busy(
    client: Client,
    pg_pool: PgPool,
    fake_lan: FakeLan,
    registry_native: str,
    queue_when_busy: bool,
) -> None:
    """#10167: the run reads the printer once someone confirms, not before, whatever its
    plan's `queue_when_busy`: a printer busy then holds the run as a busy queue does, for
    the print to end and a clear."""
    busy(fake_lan)
    seen: dict[str, Any] = {}

    async def confirm_then_free(client: Client, arg: PrintRunInput, fake: NativeFake) -> None:
        queued = await _queued(fake)
        seen["queued"] = queued.lan_queued
        await _block_open(fake, "run-1:1")  # the sequence runs and waits for the answer
        await client.get_workflow_handle(lan_sequence_id("run-1")).signal(SUPPORTS_CONFIRMED_SIGNAL)
        await _block_open(fake, "run-1:2")
        seen["sent_while_busy"] = len(fake_lan.project_files())
        fake_lan.printer.state.update(gcode_state="FINISH")
        await _awaiting_clear(fake)
        await client.get_workflow_handle(lan_sequence_id("run-1")).signal(PLATE_CLEARED_SIGNAL, 0)

    async with asyncio.timeout(BLOCK_TEST_BOUND):
        _, run = await _run(
            client,
            pg_pool,
            registry_native,
            blobs=Blobs(),
            reports=FakeReports(fake_lan),
            queue_when_busy=queue_when_busy,
            slicer_said=[NEEDS_SUPPORTS],
            during=confirm_then_free,
        )
    assert seen["queued"] is None
    assert seen["sent_while_busy"] == 0
    assert run.result is not None and len(run.result.lan) == 1
    assert [(reason, how) for _, reason, how in _ends(run)] == [
        ("supports", "answered"),
        ("printer_busy", "printer"),
        ("plate_clear", "answered"),
    ]


async def test_a_supports_wait_past_its_bound_stops_the_run(
    client: Client,
    pg_pool: PgPool,
    fake_lan: FakeLan,
    registry_native: str,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """#10167: a wait no one answers within `LAN_WAIT_BOUND` stops the run with its own
    reason, and its block ends ``other``."""
    monkeypatch.setattr("scadbuddy.workflows.printing.LAN_WAIT_BOUND", SHORT_WAIT)
    async with asyncio.timeout(BLOCK_TEST_BOUND):
        _, run = await _run(
            client,
            pg_pool,
            registry_native,
            blobs=Blobs(),
            reports=FakeReports(fake_lan),
            slicer_said=[NEEDS_SUPPORTS],
            unsandboxed=True,
        )
    result = run.result
    assert result is not None and result.lan_stopped is not None
    assert result.lan_stopped.message == (
        f"Nobody said plate 1 may print without supports within {SHORT_WAIT.days} days,"
        " so it and the plates after it were not started."
    )
    assert not result.lan_awaiting_supports
    assert fake_lan.project_files() == []
    assert _ends(run) == [("run-1:1", "supports", "other")]


async def test_a_slicer_warning_of_another_kind_holds_nothing(
    client: Client, pg_pool: PgPool, fake_lan: FakeLan, registry_native: str
) -> None:
    """#10167: only the support necessity warning holds the run."""
    _, run = await _run(
        client,
        pg_pool,
        registry_native,
        blobs=Blobs(),
        reports=FakeReports(fake_lan),
        slicer_said=["Floating regions."],
    )
    assert run.result is not None and len(run.result.lan) == 1
    assert run.result.blocks == []
