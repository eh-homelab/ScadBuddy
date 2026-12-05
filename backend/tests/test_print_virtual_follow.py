"""The follow of a run handed to a Bambuddy virtual printer (#9500): ``PrintRun``
succeeds at the hand-over, and its ``PrintLanSequence`` records each copy a queue virtual
printer took as a LAN start once the target starts it, as a sequence records a start of
its own. ``PrintRun`` runs on a dev server with the fake activities of
`tests/test_print_workflow.py`, a fake hand-over and a fake target."""

from __future__ import annotations

import asyncio
import uuid
from collections.abc import AsyncIterator, Callable
from datetime import UTC, datetime, timedelta
from typing import Any

import pytest
from temporalio import activity
from temporalio.client import Client
from temporalio.exceptions import ApplicationError
from temporalio.service import RPCError
from temporalio.worker import UnsandboxedWorkflowRunner, Worker

from scadbuddy.bambuddy.filaments import SpoolOption
from scadbuddy.bambuddy.options import PrintOptions
from scadbuddy.bambuddy.print_run import PlannedRun, PlatePlan, PrintRunResult
from scadbuddy.bambuddy.runs import PrintRun
from scadbuddy.bambuddy.trays import tray_spool_id
from scadbuddy.print_library.ids import NATIVE_ID_BASE
from scadbuddy.printers.lan_models import HandedOver, LanStarted
from scadbuddy.printers.virtual_dispatch import queued_subtask_name
from scadbuddy.workflows import printing
from scadbuddy.workflows.follow import FollowPrint, follow_id, follow_queue
from scadbuddy.workflows.print_models import (
    LAN_HAND_OVER_ACTIVITY,
    LAN_HANDED_START_ACTIVITY,
    LAN_WAIT_ACTIVITY,
    PRINT_LAN_UPDATE_ACTIVITY,
    FinishInput,
    LanHandedStartInput,
    LanHandOverInput,
    LanUpdateInput,
    LanWaitInput,
    PlanInput,
    lan_sequence_id,
)
from scadbuddy.workflows.printing import LanSequenceWorkflow, PrintRunWorkflow
from tests.support.temporal import temporal_client
from tests.test_print_workflow import Fake, ended, run_input, start

pytestmark = pytest.mark.requires_temporal

#: A sliced native library file: the run hands it over as it is, with no slice.
SLICED = NATIVE_ID_BASE + 9
SPOOL = SpoolOption(
    spool_id=tray_spool_id(0, 1),
    material="PLA",
    tray_only=True,
    sb_spool_id=uuid.UUID("5f0c3c5e-3b0e-4a44-9b43-2f0d0a3c9500"),
)
STARTED_AT = datetime(2026, 12, 4, 10, 0, tzinfo=UTC)
HANDED_AT = STARTED_AT - timedelta(hours=1)


class Handed(Fake):
    """`Fake`, planning a run handed to a virtual printer in ``mode``; the target starts
    the copies it waits for in turn, and each ends ``done``. With ``starts`` ``never``,
    no report ever names a copy, and ``lan_handed_start`` heartbeats until the workflow's
    bound ends it; with ``fails``, it fails at once, as one with no report store does."""

    def __init__(self, mode: str, starts: str = "named") -> None:
        super().__init__()
        self.mode = mode
        self.starts = starts
        self.copies = 2
        self.run_id = f"run-{uuid.uuid4().hex[:8]}"
        #: Each `lan_handed_start`'s input, and each `print_lan_update`'s result.
        self.waits: list[LanHandedStartInput] = []
        self.updates: list[PrintRunResult] = []
        self.waited_out: list[str] = []

    def _run(self, status: str = "running", **fields: object) -> PrintRun:
        return super()._run(status, **fields).model_copy(update={"id": self.run_id})

    @activity.defn(name="print_plan")
    async def plan(self, input: PlanInput) -> PlannedRun:
        self.calls.append("plan")
        return PlannedRun(
            library_file_id=41,
            printer_id=1,
            nozzle_size="0.4",
            copies=self.copies,
            options=PrintOptions(),
            plates=[PlatePlan(plate_id=1, sliced_file_id=SLICED, spools={1: SPOOL})],
            slicer="native",
            printer="target-row",
            path="native",
            lan_start=True,
            virtual="virtual-row",
        )

    @activity.defn(name=LAN_HAND_OVER_ACTIVITY)
    async def hand_over(self, input: LanHandOverInput) -> HandedOver:
        self.calls.append(f"hand_over:{input.remote_name}")
        queue = self.mode == "queue"
        return HandedOver(
            printer=input.printer,
            name="Bambuddy",
            mode=self.mode,
            remote_name=input.remote_name,
            handed_at=HANDED_AT,
            plate_id=input.plate_id,
            options_taken=True,
            subtask_name=queued_subtask_name(input.remote_name) if queue else None,
            named_before=queue,
            task_before="9091" if queue else None,
            grams_by_slot={1: 2.5},
            length_by_slot={1: 0.8},
        )

    @activity.defn(name="print_finish")
    async def finish(self, input: FinishInput) -> PrintRunResult:
        self.calls.append("finish")
        handed = [o.handed_over for o in input.outcomes if o.handed_over is not None]
        return PrintRunResult(
            library_file_id=41, copies=self.copies, path="native", handed_over=handed
        )

    @activity.defn(name=LAN_HANDED_START_ACTIVITY)
    async def handed_start(self, input: LanHandedStartInput) -> LanStarted:
        self.waits.append(input)
        if self.starts == "fails":
            raise ApplicationError("no reports", type="failed", non_retryable=True)
        while self.starts == "never":
            activity.heartbeat()
            await asyncio.sleep(0.2)
        first = input.waiting[0]
        return LanStarted(
            subtask_name=first.subtask_name,
            started_at=STARTED_AT + timedelta(hours=len(self.waits)),
            plate_id=first.plate_id,
            run_id=input.run_id,
        )

    @activity.defn(name=LAN_WAIT_ACTIVITY)
    async def wait(self, input: LanWaitInput) -> LanStarted:
        self.waited_out.append(input.started.subtask_name)
        return input.started.model_copy(update={"ended": "done"})

    @activity.defn(name=PRINT_LAN_UPDATE_ACTIVITY)
    async def lan_update(self, input: LanUpdateInput) -> PrintRun:
        self.updates.append(input.result)
        return self._run("succeeded", result=input.result)

    def all(self) -> list[Callable[..., Any]]:
        return [
            *super().all(),
            self.hand_over,
            self.handed_start,
            self.wait,
            self.lan_update,
        ]


@pytest.fixture
async def client() -> AsyncIterator[Client]:
    async with temporal_client() as connected:
        yield connected


async def _handed(
    client: Client, fake: Handed, *, unsandboxed: bool = False, cancel: bool = False
) -> tuple[PrintRun, PrintRun | None]:
    """The run as it ended, and its sequence's last row; ``None`` when it has none.
    ``unsandboxed`` runs the workflows on this module's copy of `printing`, so a test can
    patch its bounds. ``cancel`` cancels the sequence once its first wait has begun."""
    queue = f"print-{uuid.uuid4().hex[:8]}"
    arg = run_input(output_id=fake.output_id)
    runner = {"workflow_runner": UnsandboxedWorkflowRunner()} if unsandboxed else {}
    async with (
        Worker(
            client,
            task_queue=queue,
            workflows=[PrintRunWorkflow, FollowPrint, LanSequenceWorkflow],
            activities=fake.all(),
            **runner,  # type: ignore[arg-type]
        ),
        Worker(client, task_queue=follow_queue(queue), activities=[fake.follow_print]),
    ):
        await start(client, queue, arg)
        run = await ended(client, arg)
        handle = client.get_workflow_handle(lan_sequence_id(run.id), result_type=PrintRun)
        try:
            await handle.describe()
        except RPCError:
            return run, None
        if cancel:
            async with asyncio.timeout(30):
                while not fake.waits:
                    await asyncio.sleep(0.1)
            await handle.cancel()
        followed: PrintRun = await asyncio.wait_for(handle.result(), timeout=30)
        if followed.result is not None and followed.result.lan:
            follow = client.get_workflow_handle(follow_id(fake.output_id))
            assert await asyncio.wait_for(follow.result(), timeout=30) == "settled"
    return run, followed


async def test_a_copy_a_queue_virtual_printer_took_is_followed_once_its_target_starts_it(
    client: Client,
) -> None:
    """#9500: the run succeeds at the hand-over with no start; then each copy is a LAN
    start once the target's report names it, the follow is poked, and the copy before
    the next is waited out and recorded with how it ended."""
    fake = Handed("queue")
    run, followed = await _handed(client, fake)
    assert run.status == "succeeded" and run.result is not None
    assert run.result.lan == [] and len(run.result.handed_over) == 2
    # #9834: the run succeeds with both copies still to come, so its progress stays open.
    assert run.result.handed_waiting == [1, 1]
    assert followed is not None
    stem = f"scadbuddy-{fake.run_id[:8]}-p1"
    first, second = fake.waits
    assert [w.subtask_name for w in first.waiting] == [stem, f"{stem}-c2"]
    assert [w.subtask_name for w in second.waiting] == [f"{stem}-c2"]
    assert first.printer == "target-row" and first.run_id == fake.run_id
    # What the start books: the plate's spools from the plan, and the hand-over's grams.
    [wait, _] = first.waiting
    assert wait.spools == {1: SPOOL} and wait.grams_by_slot == {1: 2.5}
    assert wait.length_by_slot == {1: 0.8} and wait.sliced_library_file_id == SLICED
    # #9834: a copy the target named before its hand-over says so to its start, with
    # the earlier print's id (#9878).
    assert wait.named_before and wait.task_before == "9091"
    assert fake.waited_out == [stem]
    assert [[s.subtask_name for s in update.lan] for update in fake.updates] == [
        [stem],
        [stem],
        [stem, f"{stem}-c2"],
    ]
    assert [s.ended for s in fake.updates[-1].lan] == ["done", None]
    assert [update.handed_waiting for update in fake.updates] == [[1], [1], []]
    assert followed.result is not None and followed.result.handed_over == run.result.handed_over
    # Each start follows the print, as a sequence's own start does.
    assert {f.output_id for f in fake.follows} == {fake.output_id}


async def test_a_copy_an_archive_virtual_printer_took_is_not_followed(client: Client) -> None:
    """#9500: an archive virtual printer starts no print, so the run starts no follow."""
    fake = Handed("archive")
    run, followed = await _handed(client, fake)
    assert run.status == "succeeded" and run.result is not None
    assert [h.subtask_name for h in run.result.handed_over] == [None, None]
    assert followed is None and fake.waits == []


async def test_a_copy_no_report_names_within_the_bound_ends_the_follow(
    client: Client, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#9834: a copy whose start no report names within `LAN_WAIT_BOUND` (deleted from
    Bambuddy's queue, say) ends the follow. The run stays succeeded, and the sequence
    takes the copies out of ``handed_waiting``, so the run's progress settles. The bound
    is cut to seconds here, on the unsandboxed workflows."""
    monkeypatch.setattr(printing, "LAN_WAIT_BOUND", timedelta(seconds=3))
    fake = Handed("queue", starts="never")
    run, followed = await _handed(client, fake, unsandboxed=True)
    assert run.status == "succeeded" and run.result is not None
    assert run.result.handed_waiting == [1, 1]
    assert followed is not None and followed.status == "succeeded"
    assert followed.result is not None
    assert followed.result.lan == [] and followed.result.handed_waiting == []
    assert len(fake.waits) == 1 and fake.waited_out == []
    assert [update.handed_waiting for update in fake.updates] == [[]]
    assert fake.follows == []


async def test_a_wait_that_fails_ends_the_follow(client: Client) -> None:
    """#9834: a ``lan_handed_start`` that fails ends the follow the same way: the run
    stays succeeded and no copy is left to come."""
    fake = Handed("queue", starts="fails")
    run, followed = await _handed(client, fake)
    assert run.status == "succeeded" and run.result is not None
    assert run.result.handed_waiting == [1, 1]
    assert followed is not None and followed.status == "succeeded"
    assert followed.result is not None
    assert followed.result.lan == [] and followed.result.handed_waiting == []
    assert len(fake.waits) == 1
    assert [update.handed_waiting for update in fake.updates] == [[]]


async def test_a_cancelled_follow_leaves_no_copy_to_come(client: Client) -> None:
    """#9834: a cancel of the sequence while it waits for a copy's start ends the follow
    as a failed wait does: the run stays succeeded and no copy is left to come."""
    fake = Handed("queue", starts="never")
    run, followed = await _handed(client, fake, cancel=True)
    assert run.status == "succeeded" and run.result is not None
    assert run.result.handed_waiting == [1, 1]
    assert followed is not None and followed.status == "succeeded"
    assert followed.result is not None
    assert followed.result.lan == [] and followed.result.handed_waiting == []
    assert [update.handed_waiting for update in fake.updates] == [[]]
