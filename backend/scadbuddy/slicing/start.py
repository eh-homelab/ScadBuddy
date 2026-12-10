"""Starting a native slice, reading its progress and sweeping its rows (plan
2026-10-16-native-slicer-rust-worker Task 11): what the dialog's ``preview_run`` and the
run's ``slice_run`` both call, so the two name one `SliceWorkflow` execution (Ruling
C2)."""

from __future__ import annotations

import asyncio
import logging
from datetime import timedelta
from typing import NamedTuple

from pydantic import BaseModel, ConfigDict
from temporalio.api.enums.v1 import WorkflowExecutionStatus
from temporalio.client import Client
from temporalio.common import WorkflowIDConflictPolicy, WorkflowIDReusePolicy
from temporalio.service import RPCError, RPCStatusCode

from scadbuddy.bambuddy.client import BambuddyClient
from scadbuddy.bambuddy.dispatch import SlicePlan
from scadbuddy.core.settings import Settings
from scadbuddy.slicing.models import SliceProgress
from scadbuddy.slicing.presets import PresetFiles, build_presets, native_preset_key
from scadbuddy.slicing.profiles import Profiles
from scadbuddy.slicing.store import NativeSlice, NativeSliceStore, native_workflow_id
from scadbuddy.workflows.commands import SHORT_TASK_TIMEOUT
from scadbuddy.workflows.slicing import SliceWorkflow
from scadbuddy.workflows.slicing_models import (
    PREPARE_ACTIVITY,
    RECORD_ACTIVITY,
    SLICE_PLATE,
    SliceWorkflowInput,
)

logger = logging.getLogger(__name__)

#: How old a running row is before the sweep asks Temporal whether it still has an
#: execution: a start writes the row a moment before it starts the workflow.
LOST_AFTER = timedelta(minutes=15)
#: A running row whose execution is gone (a start that never reached Temporal, a
#: terminated execution).
STOPPED = "The slice stopped."


class NativeSliceStarter(BaseModel):
    model_config = ConfigDict(arbitrary_types_allowed=True)

    #: `Settings.temporal_task_queue_library`: where `SliceWorkflow` runs.
    library_queue: str
    #: `Settings.temporal_task_queue_slicer`: where the slicer worker serves `slice_plate`.
    slicer_queue: str
    #: The image's profiles: the presets are built from them, and keyed by their
    #: `Profiles.version`, the image's ``BAMBU_STUDIO_VERSION`` (Ruling C7), so the two
    #: never come from different trees.
    profiles: Profiles


def native_slice_starter(
    settings: Settings, profiles: Profiles | None = None
) -> NativeSliceStarter | None:
    """None without Bambu Studio's profiles (a run outside the image)."""
    profiles = profiles or Profiles.installed(settings.slicer_profiles_dir)
    if profiles is None:
        return None
    return NativeSliceStarter(
        library_queue=settings.temporal_task_queue_library,
        slicer_queue=settings.temporal_task_queue_slicer,
        profiles=profiles,
    )


async def start_native_slice(
    temporal: Client,
    store: NativeSliceStore,
    starter: NativeSliceStarter,
    *,
    library_file_id: int,
    plan: SlicePlan,
    plate_id: int,
    subject: str,
    client: BambuddyClient | None,
    copy_sha256: str | None,
    fresh: bool = False,
) -> NativeSlice:
    """The row of copy ``library_file_id`` sliced with ``plan``, its execution started
    unless it completed. The presets are built here only for their key: a file built
    from what Bambuddy holds (a process preset's values, a local preset's document) is
    keyed by what it held (`PresetFiles.from_bambuddy`), and the key names the
    execution, so it is known before the start; `slice_prepare` builds them again, where
    they are stored. A `ProfileError` propagates: no row is written. ``client`` is None
    with no Bambuddy configured: then only the image's presets resolve. ``copy_sha256``
    is the copy's ``file_hash`` as its library states it (Task 12 review M6): it names
    the execution with the id, and `slice_prepare` refuses other bytes.

    A failed or cancelled row is returned running (`NativeSliceStore.start`), so a read
    straight after this never sees the last outcome (Task 12 review I1). ``fresh`` (the
    dialog's Reslice, #4433) gives a completed slice a new row and a new execution, named
    by the row (`NativeSliceStore.start`), and that execution reuses no other row's slice
    (`slice_prepare`). The completed row stays as it is until the sweep. A running row
    is fresh already: the start joins its execution. One execution per key still holds:
    the key's starts take one lock, and each row has its own workflow id.

    A start that is not fresh follows the key's newest running or completed row, so a
    run of the same choices joins a running fresh slice, or uses the newest completed
    one."""
    preset_key = await native_slice_key(starter, plan, plate_id, client)
    row = await store.start(
        workflow_id=native_workflow_id(
            library_file_id, preset_key, subject=subject, copy_sha256=copy_sha256
        ),
        subject=subject,
        library_file_id=library_file_id,
        plate_id=plate_id,
        preset_key=preset_key,
        fresh=fresh,
    )
    if row.status != "completed":
        await temporal.start_workflow(
            SliceWorkflow.run,
            SliceWorkflowInput(
                slice_id=row.id,
                library_file_id=library_file_id,
                plan=plan,
                plate_id=plate_id,
                preset_key=preset_key,
                slicer_queue=starter.slicer_queue,
                copy_sha256=copy_sha256,
                fresh=fresh,
            ),
            id=row.workflow_id,
            task_queue=starter.library_queue,
            id_conflict_policy=WorkflowIDConflictPolicy.USE_EXISTING,
            id_reuse_policy=WorkflowIDReusePolicy.ALLOW_DUPLICATE,
            task_timeout=SHORT_TASK_TIMEOUT,
        )
    return row


async def native_slice_key(
    starter: NativeSliceStarter, plan: SlicePlan, plate_id: int, client: BambuddyClient | None
) -> str:
    """What a native slice of ``plan``'s plate ``plate_id`` is keyed by: the presets are
    built for it (`start_native_slice`), so a run's reuse lookup asks the same key the
    slice was recorded under (Task 13). A `ProfileError` propagates."""
    profiles = starter.profiles
    files = await build_presets(plan, profiles, client)
    return native_preset_key(
        plan, plate_id, profiles.version, files.from_bambuddy, files.filament_process_values
    )


class NativeSliceKeys:
    """`native_slice_key` for each plate of one run's plan (Task 13 review M4): the
    presets are built once per plan, which most plates share, however many plates ask
    at once. A `ProfileError` propagates to each that asked."""

    def __init__(self, starter: NativeSliceStarter, client: BambuddyClient | None) -> None:
        self.starter = starter
        self.client = client
        self._held: dict[str, asyncio.Task[PresetFiles]] = {}

    async def key(self, plan: SlicePlan, plate_id: int) -> str:
        built = plan.model_dump_json()
        task = self._held.get(built)
        if task is None:
            task = asyncio.ensure_future(self._build(plan))
            self._held[built] = task
        held = await asyncio.shield(task)
        return native_preset_key(
            plan,
            plate_id,
            self.starter.profiles.version,
            held.from_bambuddy,
            held.filament_process_values,
        )

    async def _build(self, plan: SlicePlan) -> PresetFiles:
        return await build_presets(plan, self.starter.profiles, self.client)


async def _has_execution(temporal: Client, workflow_id: str) -> bool:
    try:
        description = await temporal.get_workflow_handle(workflow_id).describe()
    except RPCError as error:
        if error.status == RPCStatusCode.NOT_FOUND:
            return False
        raise
    status = description.raw_description.workflow_execution_info.status
    return bool(status == WorkflowExecutionStatus.WORKFLOW_EXECUTION_STATUS_RUNNING)


async def stop_lost(temporal: Client, store: NativeSliceStore, row: NativeSlice) -> bool:
    """Fail running ``row`` if no open execution writes it (Task 11 review I2: a start
    that never reached Temporal, a terminated execution), dropping its holds; only if it
    still reads running from the same start (re-review N1). Whether it was stopped."""
    if await _has_execution(temporal, row.workflow_id):
        return False
    stopped = await store.stop_lost(row, STOPPED)
    if stopped:
        logger.warning("a native slice's execution is gone", extra={"slice_id": row.id})
    return stopped


async def stop_lost_native_slices(
    temporal: Client, store: NativeSliceStore, lost_after: timedelta = LOST_AFTER
) -> list[int]:
    """`stop_lost` for every running row started more than ``lost_after`` ago. On the
    prune Schedule, so it runs with the sweeps off (Task 12 review M1). The ids stopped."""
    return [row.id for row in await store.lost(lost_after) if await stop_lost(temporal, store, row)]


async def sweep_native_slices(
    store: NativeSliceStore, *, finished_older_than: timedelta
) -> list[int]:
    """Delete the rows finished more than ``finished_older_than`` ago, with their holds;
    the blobs go on `sweep_content`'s next pass. The ids deleted."""
    return await store.sweep(finished_older_than)


class SliceState(NamedTuple):
    """Where a running slice's execution stands (`slice_state`)."""

    #: The last heartbeat of the pending ``slice_plate``; None when there is none
    #: (preparing, recording, done) or it has not beaten yet.
    progress: SliceProgress | None
    #: True while the prepare activity is pending, False while the slice or the record
    #: activity is. None when no activity is pending (between two activities, done, or
    #: an execution Temporal has no record of).
    preparing: bool | None


async def slice_state(temporal: Client, workflow_id: str) -> SliceState:
    """`SliceState` of the execution, from its pending activities. The worker's first
    beat is all zeros (`SliceProgress::default`), so a slice that started reads 0, not
    None. An execution Temporal has no record of (never started, or past its retention)
    reads as nothing pending (Task 12 review M1)."""
    try:
        description = await temporal.get_workflow_handle(workflow_id).describe()
    except RPCError as error:
        if error.status == RPCStatusCode.NOT_FOUND:
            return SliceState(None, None)
        raise
    preparing: bool | None = None
    for pending in description.raw_description.pending_activities:
        name = pending.activity_type.name
        if name == PREPARE_ACTIVITY:
            preparing = True
        elif name == RECORD_ACTIVITY:
            preparing = False
        if name != SLICE_PLATE:
            continue
        if not pending.heartbeat_details.payloads:
            return SliceState(None, False)
        (progress,) = await temporal.data_converter.decode(
            pending.heartbeat_details.payloads[:1], [SliceProgress]
        )
        return SliceState(progress if isinstance(progress, SliceProgress) else None, False)
    return SliceState(None, preparing)


async def slice_progress(temporal: Client, workflow_id: str) -> SliceProgress | None:
    """`slice_state`'s ``progress``."""
    return (await slice_state(temporal, workflow_id)).progress
