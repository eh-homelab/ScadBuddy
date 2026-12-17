"""``PrintRun`` replays the histories it wrote (review #1061 1b).

The ``bambuddy`` worker is unversioned and runs in every API replica, so during a
rolling update an old pod and a new one share running executions. A change to
``PrintRunWorkflow`` that would not replay these histories needs ``workflow.patched``;
this test is what says so.

These histories are the phase-1 baseline (#1052), recorded before any ``PrintRun`` ran in
the wild: ``succeeded``, ``refused``, ``enqueue_failed``, ``cancelled_during_print`` (a
cancel while ``print_plan`` runs: the run is recorded failed) and
``cancelled_during_insert`` (a cancel while ``print_insert`` runs: the row is recorded
cancelled). They were re-recorded once, when the pre-merge patches came out (#1236).
Never re-record them again: a later change to the workflow's commands, including a new
activity, goes behind ``workflow.patched`` and adds a history recorded on the changed
code beside them, so both replay. A change to an activity's input alone is not a change
to the commands: ``cancelled_during_print`` still carries the 500 that #1061's
``print_fail`` was given, and replays.

``CANCEL_PATCH`` (review #1316) is the first patch. Recorded by the workflow as #1061
merged it: ``cancelled_during_finish_1061`` (a cancel while ``print_finish`` runs
cancels it, records the run failed and holds the repeat window) and
``cancelled_during_enqueue_1061`` (the same while the only plate's ``print_enqueue``
runs), ``cancelled_during_last_record_1061`` (the same while the only plate's
``print_record`` runs) and ``cancelled_during_succeed_1061`` (the same while
``print_succeed`` runs): one for each activity the patch shields (review #1316 3a).
Recorded by the patched one: ``cancelled_once_queued`` (the cancel during
``print_finish`` waits for the run, which succeeds and closes),
``cancelled_during_last_enqueue`` (the same during the last ``print_enqueue``) and
``cancelled_while_queueing`` (a cancel while the first of two plates is recorded: may be
queued, and no window).

``PLATES_PATCH`` (review #1316 (3)) is the second. Recorded by #1061's workflow, which
cancels the activity: ``cancelled_during_first_enqueue_1061`` (a cancel while the first
of two plates' ``print_enqueue`` runs) and ``cancelled_during_start_enqueue_1061`` (a
cancel while ``print_start_enqueue`` runs). Recorded by the patched one, which waits:
``cancelled_during_first_enqueue`` (plate 1 is recorded, plate 2 never sliced) and
``cancelled_during_start_enqueue`` (no ``POST /queue/``, so recorded as queueing nothing;
re-recorded for review #1316 (8) 2, before any deploy).

``FAIL_PATCH`` (review #1316 (13) 3a) is the third. Both after a failed enqueue, with a
cancel while ``print_fail`` runs: ``cancelled_during_fail_1061``, recorded by the
workflow before it, which cancels the record and ends the execution cancelled, and
``cancelled_during_fail``, recorded by the patched one, which waits for the record and
completes.

``FOLLOW_PATCH`` (#1053) is the fourth: an output's run that succeeds starts its
``FollowPrint``. ``succeeded`` is the run from before it; ``succeeded_followed``,
recorded by the patched one, follows.

``SLICE_RETRY_PATCH`` (#2081) slices a plate again when its slice was lost. Every
history above is from before it, and none lost a slice. Recorded by the patched one:
``slice_lost_then_sliced`` (the sidecar dies under the first slice; the second is
queued) and ``slice_lost_every_time`` (all ``SLICE_ATTEMPTS`` lost; the run is recorded
failed), both with a one-second ``SLICE_BACKOFF``.

``REUSED_GONE_PATCH`` (#2955) slices a plate again when the earlier slice it reused is
gone from Bambuddy as it is queued. No history above reused a slice. Recorded by the
patched one: ``reused_slice_gone_then_sliced`` (the first ``print_enqueue`` raises
``SLICE_GONE``; the plate is sliced, and that slice queued).

``NATIVE_SLICER_PATCH`` (plan 2026-10-16-native-slicer-rust-worker Task 13) slices a
plate on the native slicer: ``slice_run`` and ``print_sliced_upload`` on the ``library``
queue in place of ``print_slice_start`` and ``print_slice_wait``. Only a run planned
native asks, so no history above records the marker. Recorded by the patched one
(``tests/api/test_print_run_native.py``): ``native_sliced`` (sliced, uploaded and
queued) and ``native_slicer_refused`` (the slicer refuses the plate; the run is
recorded failed with its stderr).

``NATIVE_PATCH``'s LAN run of several plates or copies (#4541) starts the later ones in
``PrintLanSequence``. Recorded by ``tests/test_print_native_workflow.py``:
``lan_copies`` (two copies, both printed), ``lan_cancelled_while_waiting`` (the sequence
is cancelled while it waits), ``lan_later_start_failed`` (the second start is refused)
and ``lan_cancelled_during_succeed`` (a cancel while ``print_succeed`` runs: no sequence,
the rest recorded stopped). The sequence's own histories of the first three are in
``print_lan_sequence_histories/``. ``PLATE_CLEAR_PATCH`` (#4939) waits for the
``plate_cleared`` signal before each later copy of a run planned with ``plate_clear``:
``lan_plate_clear`` (three copies, two confirmations, the first after a stale one),
both histories. ``RUN_HOLD_PATCH`` (#6122) sends ``slice_run`` a LAN run's id, so the
run holds its sliced files: ``lan_run_holds`` (two copies, both printed, each slice
held for the run), both histories. It is AUTO_UPGRADE on the print worker and may run
for days, so a change to its commands goes behind ``workflow.patched`` as ``PrintRun``'s
does.

``BUSY_PATCH`` (#6871) reads the printer before a LAN run's first upload. Recorded on
prod before it, by the build of a83553b30 (workflow ``print-1e3d8e87…``, run
``e58d226b``, 2026-11-21 15:04 UTC, read from the UI's ``/history``):
``lan_refused_busy``, a run of one print the busy H2C refused ``ERROR STATE`` at
``lan_print``, recorded failed. Recorded by the patched one
(``tests/test_print_native_workflow.py``): ``lan_queued_busy`` (the printer runs another
print: the run succeeds queued, and its sequence waits the print out and for a cleared
plate, then starts it), both histories.

``BLOCKS_PATCH`` (#9889) records a sequence's waits as blocks of the run. Recorded by the
patched one (``tests/test_print_native_workflow.py``
``test_a_plate_clear_wait_records_an_open_block_then_answered``, #9927):
``lan_block_answered`` (two copies, the wait for a cleared plate opened as a block and
ended ``answered`` by the confirmation that names it), both histories.

Recorded on temporalio 1.36.0, which runs a workflow task's activation jobs in one batch
(workflow logic flag 2), by the workflow as #6929 left it (``SCADBUDDY_RECORD_HISTORIES=1``
runs the recording below; #7377): ``cancelled_during_check_136`` (a cancel while
``print_check`` runs: the Update answers ``CANCELLED``) and ``cancelled_during_insert_136``
(a cancel in the history before ``print_insert`` ends: the row is recorded cancelled and
the Update answers it). Never re-record them.
"""

from __future__ import annotations

import asyncio
import json
import os
import uuid
from pathlib import Path
from typing import Any

import pytest
from temporalio import workflow
from temporalio.client import Client, WorkflowFailureError, WorkflowHistory
from temporalio.contrib.pydantic import pydantic_data_converter
from temporalio.worker import (
    Interceptor,
    Replayer,
    StartActivityInput,
    Worker,
    WorkflowInboundInterceptor,
    WorkflowInterceptorClassInput,
    WorkflowOutboundInterceptor,
)

from scadbuddy.workflows.follow import FollowPrint, follow_queue
from scadbuddy.workflows.print_models import (
    PRINT_LAN_UPDATE_ACTIVITY,
    FailInput,
    LanUpdateInput,
)
from scadbuddy.workflows.printing import (
    CANCELLED_QUEUEING,
    LanSequenceWorkflow,
    PrintRunWorkflow,
)
from tests.support.temporal import cancel_recorded, temporal_client
from tests.test_print_workflow import Fake, ended, run_input, start

HISTORIES = Path(__file__).parent / "fixtures" / "print_run_histories"
SEQUENCE_HISTORIES = Path(__file__).parent / "fixtures" / "print_lan_sequence_histories"
CANCEL_NAMES = ["cancelled_during_check_136", "cancelled_during_insert_136"]


@pytest.mark.parametrize(
    "name",
    [
        "succeeded",
        "succeeded_followed",
        "refused",
        "enqueue_failed",
        "cancelled_during_print",
        "cancelled_during_insert",
        "cancelled_during_finish_1061",
        "cancelled_during_enqueue_1061",
        "cancelled_during_last_record_1061",
        "cancelled_during_succeed_1061",
        "cancelled_once_queued",
        "cancelled_during_last_enqueue",
        "cancelled_while_queueing",
        "cancelled_during_first_enqueue_1061",
        "cancelled_during_start_enqueue_1061",
        "cancelled_during_first_enqueue",
        "cancelled_during_start_enqueue",
        "cancelled_during_fail_1061",
        "cancelled_during_fail",
        "slice_lost_then_sliced",
        "slice_lost_every_time",
        "reused_slice_gone_then_sliced",
        "native_sliced",
        "native_slicer_refused",
        "lan_copies",
        "lan_cancelled_while_waiting",
        "lan_later_start_failed",
        "lan_cancelled_during_succeed",
        "lan_plate_clear",
        "lan_run_holds",
        "lan_refused_busy",
        "lan_queued_busy",
        "lan_block_answered",
        *CANCEL_NAMES,
    ],
)
async def test_print_run_replays_its_recorded_history(name: str) -> None:
    history = WorkflowHistory.from_json(f"print-{name}", (HISTORIES / f"{name}.json").read_text())
    replayer = Replayer(workflows=[PrintRunWorkflow], data_converter=pydantic_data_converter)
    await replayer.replay_workflow(history)


@pytest.mark.parametrize(
    "name",
    [
        "lan_copies",
        "lan_cancelled_while_waiting",
        "lan_later_start_failed",
        "lan_plate_clear",
        "lan_run_holds",
        "lan_queued_busy",
        "lan_block_answered",
    ],
)
async def test_lan_sequence_replays_its_recorded_history(name: str) -> None:
    text = (SEQUENCE_HISTORIES / f"{name}.json").read_text()
    history = WorkflowHistory.from_json(f"print-lan-{name}", text)
    replayer = Replayer(workflows=[LanSequenceWorkflow], data_converter=pydantic_data_converter)
    await replayer.replay_workflow(history)


class Scheduled(Interceptor):
    """Records each activity the workflow schedules, its input, and whether it was
    replayed: a replayed one runs with the input in the history, not this one."""

    def __init__(self) -> None:
        self.activities: list[tuple[str, bool, Any]] = []

    def workflow_interceptor_class(
        self, input: WorkflowInterceptorClassInput
    ) -> type[WorkflowInboundInterceptor]:
        activities = self.activities

        class Outbound(WorkflowOutboundInterceptor):
            def start_activity(self, input: StartActivityInput) -> workflow.ActivityHandle[Any]:
                activities.append((input.activity, workflow.unsafe.is_replaying(), input.args))
                return super().start_activity(input)

        class Inbound(WorkflowInboundInterceptor):
            def init(self, outbound: WorkflowOutboundInterceptor) -> None:
                super().init(Outbound(outbound))

        return Inbound


async def replay_until(name: str, last_event_id: int) -> Scheduled:
    """Replay ``name``'s history up to ``last_event_id``: the workflow task the cut
    leaves open runs as the new worker would run it after an upgrade."""
    recorded = json.loads((HISTORIES / f"{name}.json").read_text())
    recorded["events"] = [e for e in recorded["events"] if int(e["eventId"]) <= last_event_id]
    scheduled = Scheduled()
    replayer = Replayer(
        workflows=[PrintRunWorkflow],
        data_converter=pydantic_data_converter,
        interceptors=[scheduled],
    )
    await replayer.replay_workflow(WorkflowHistory.from_json(f"print-{name}", recorded))
    return scheduled


async def test_an_unpatched_history_records_no_blocks() -> None:
    """#9889: a sequence recorded before ``BLOCKS_PATCH`` writes no block on replay, so
    its ``print_lan_update`` inputs are the ones it recorded."""
    text = (SEQUENCE_HISTORIES / "lan_plate_clear.json").read_text()
    scheduled = Scheduled()
    replayer = Replayer(
        workflows=[LanSequenceWorkflow],
        data_converter=pydantic_data_converter,
        interceptors=[scheduled],
    )
    await replayer.replay_workflow(WorkflowHistory.from_json("print-lan-plate-clear", text))
    activities = scheduled.activities
    updates = [args[0] for name, _, args in activities if name == PRINT_LAN_UPDATE_ACTIVITY]
    assert updates and all(isinstance(update, LanUpdateInput) for update in updates)
    assert all(update.result.blocks == [] for update in updates)


async def test_a_patched_history_replays_its_block_opened_then_answered() -> None:
    """#9927: ``lan_block_answered``, recorded under ``BLOCKS_PATCH``, writes its block on
    replay as it recorded it: open while the sequence waits, then ended ``answered``."""
    text = (SEQUENCE_HISTORIES / "lan_block_answered.json").read_text()
    scheduled = Scheduled()
    replayer = Replayer(
        workflows=[LanSequenceWorkflow],
        data_converter=pydantic_data_converter,
        interceptors=[scheduled],
    )
    await replayer.replay_workflow(WorkflowHistory.from_json("print-lan-block-answered", text))
    updates = [
        args[0] for name, _, args in scheduled.activities if name == PRINT_LAN_UPDATE_ACTIVITY
    ]
    hows = [[block.how for block in update.result.blocks] for update in updates]
    assert [None] in hows and hows[-1] == ["answered"], hows


async def test_a_1061_cancel_left_unhandled_takes_the_patched_branch() -> None:
    """Review #1316 (9) 2b. #1061 handled a cancel during ``print_start_enqueue`` in one
    workflow task, which cancelled the activity and scheduled ``print_fail``
    (``cancelled_during_start_enqueue_1061``, events 40 to 43). Cut after the cancel
    request (event 40), that task runs on the new worker, where ``PLATES_PATCH`` is
    true: it waits for ``print_start_enqueue`` and schedules no ``print_fail`` yet."""
    scheduled = await replay_until("cancelled_during_start_enqueue_1061", 40)
    assert [name for name, _, _ in scheduled.activities][-1] == "print_start_enqueue"


async def test_a_1061_cancel_already_handled_keeps_its_recorded_print_fail() -> None:
    """Review #1316 (9) 2b. Cut after #1061 scheduled ``print_fail`` (event 43), the new
    worker replays that task with ``PLATES_PATCH`` false, so ``print_fail`` is the
    replayed command: it runs with #1061's input. The workflow's own state agrees with
    #1061, which counted the run as queueing from ``print_start_enqueue`` on: what it
    would record says it may be queued, never that nothing was."""
    scheduled = await replay_until("cancelled_during_start_enqueue_1061", 43)
    name, replaying, args = scheduled.activities[-1]
    assert name == "print_fail" and replaying
    fail: FailInput = args[0]
    assert fail.error == CANCELLED_QUEUEING and not fail.unqueued


async def _cancelled(client: Client, name: str) -> None:
    fake = Fake()
    step = "check" if name == "cancelled_during_check_136" else "insert"
    gate = asyncio.Event()
    if step == "check":
        fake.check_gate = gate
    else:
        fake.insert_gate = gate
    queue = f"print-{uuid.uuid4().hex[:8]}"
    arg = run_input()
    async with (
        Worker(
            client,
            task_queue=queue,
            workflows=[PrintRunWorkflow, FollowPrint],
            activities=fake.all(),
        ),
        Worker(client, task_queue=follow_queue(queue), activities=[fake.follow_print]),
    ):
        accepting = asyncio.create_task(start(client, queue, arg))
        while step not in fake.calls:
            await asyncio.sleep(0.05)
        handle = client.get_workflow_handle(f"print-{arg.key}")
        await cancel_recorded(handle, gate=gate, pending=accepting)
        if step == "check":
            await accepting  # the check is cancelled, never completed
            gate.set()
            with pytest.raises(WorkflowFailureError):
                await ended(client, arg)
        else:
            gate.set()
            await accepting
            await ended(client, arg)
        history = await handle.fetch_history()
    (HISTORIES / f"{name}.json").write_text(history.to_json())


@pytest.mark.requires_temporal
@pytest.mark.skipif(os.environ.get("SCADBUDDY_RECORD_HISTORIES") != "1", reason="records histories")
async def test_record_print_run_cancel_histories() -> None:
    async with temporal_client() as client:
        for name in CANCEL_NAMES:
            await _cancelled(client, name)
