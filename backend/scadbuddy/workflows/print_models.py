"""What crosses ``PrintRun``'s history (#1052, spec 2026-10-01 §5).

Nothing here holds a secret: the stored settings, which hold the Bambuddy key, are
loaded inside each activity and never passed in or out of one.
"""

from __future__ import annotations

from datetime import datetime
from typing import Any, Literal

from pydantic import BaseModel, Field, field_serializer, model_validator

from scadbuddy.bambuddy.dispatch import QueueOutcome, SlicePlan
from scadbuddy.bambuddy.filaments import FilamentPlan, FilamentWarning, SpoolOption
from scadbuddy.bambuddy.filaments3mf import LocalFilaments
from scadbuddy.bambuddy.models import DEFAULT_ALGORITHM, ProcessValue, RackAlgorithm
from scadbuddy.bambuddy.options import LanCalibrations
from scadbuddy.bambuddy.part_settings import PartSettingsMap
from scadbuddy.bambuddy.print_run import (
    PlannedRun,
    PlatePlan,
    PreparedPlates,
    PrintRunRequest,
    PrintRunResult,
    QueuedPlate,
)
from scadbuddy.bambuddy.runs import PrintRun, PrintRunError
from scadbuddy.library.outputs import PlateSend
from scadbuddy.printers.lan_models import AwaitedSpool, LanQueued, LanStarted
from scadbuddy.printers.nozzle_mapping import SlicedRack

#: The workflow type every print route starts.
PRINT_RUN_WORKFLOW = "PrintRun"
#: A LAN run's later plate copies (#4541), started by its ``PrintRun`` once the first
#: is printing, and left to run past it (`lan_sequence_id`). A run queued on a busy
#: printer (#6871) starts it with every print still to start, the first included.
LAN_SEQUENCE_WORKFLOW = "PrintLanSequence"


def lan_sequence_id(run_id: str) -> str:
    """The one ``PrintLanSequence`` of a run."""
    return f"print-lan-{run_id}"


#: The signal that says a LAN run's plate is clear (#4939). Its argument is how many
#: prints the run had started (``len(result.lan)``) when the person said so, so a
#: confirmation sent for an earlier wait never starts a later print. A second, optional
#: argument names the block it answers (#9889, `BLOCKS_PATCH`).
PLATE_CLEARED_SIGNAL = "plate_cleared"
#: ``workflow.patched`` id of a LAN sequence that records each wait as a block of its run
#: (#9889, `PrintRunResult.blocks`), opened and ended through ``print_lan_update``, and
#: that takes a plate-cleared signal naming a block only while that block is open. A
#: sequence recorded before it writes no block.
BLOCKS_PATCH = "print-lan-blocks"
#: The query of how many plate-cleared signals a LAN sequence counted (#9889).
PLATE_CLEARS_QUERY = "plate_clears"
#: The signal that says a LAN run may print without the supports its slicer warned of
#: (#10167, ``LanSequenceInput.confirm_supports``). An optional argument names the block
#: it answers, as `PLATE_CLEARED_SIGNAL`'s second does.
SUPPORTS_CONFIRMED_SIGNAL = "supports_confirmed"


#: The Update the route waits on: the record, or the refusal (§5.1).
ACCEPTED_UPDATE = "accepted"
#: An activity's `ApplicationError.type` for a refusal before the record exists: the
#: workflow fails and the route answers with the problem.
REFUSED = "PrintRefused"
#: The same after the record exists: the run is recorded as failed with the problem.
FAILED = "PrintFailed"
#: A slice that left nothing behind (`SliceLostError`, #2081): the workflow starts it
#: again, a few times, before the run is recorded as failed with the problem.
SLICE_LOST = "PrintSliceLost"
#: A reused slice (ScadBuddy's own earlier slice of the copy) that Bambuddy no longer
#: has when its plate is queued (#2955): nothing was queued, so the workflow slices the
#: plate again and queues that.
SLICE_GONE = "PrintSliceGone"
#: A LAN start that may not have been taken (plan 2026-10-16 Task 9): the printer could
#: not be reached, or did not report the plate within `LAN_START_WAIT`. The workflow
#: uploads again under a new name and starts again; ``lan_print`` first looks for the
#: plate in the printer's report, so a start it did take is not sent twice.
LAN_UNSURE = "PrintLanUnsure"
#: A LAN start that started nothing, for sure (#6871): the printer refused the
#: ``project_file`` (``ERROR STATE``, a missing file). Recorded as ``FAILED`` is, but the
#: run's first start refused so queued nothing, and the run says so (``print_fail``'s
#: ``unqueued``).
LAN_REFUSED = "PrintLanRefused"
#: What a run adds to its failure when its start started nothing for sure (#6871,
#: ruling 4): the first attempt refused (``LAN_REFUSED``) or its upload failed. The
#: workflows add it, never ``lan_print``, which cannot know whether an earlier, unsure
#: attempt started: `PrintRunWorkflow` (``start_refused``), and
#: `LanSequenceWorkflow`'s ``_lan_failed`` for a queued run whose first start is refused.
NOTHING_SENT = "Nothing was sent to print, so it is safe to print again."


class SourceSpec(BaseModel):
    """What a run prints, as an activity rebuilds it (``OutputSource``/``LibrarySource``)."""

    kind: Literal["output", "library"]
    output_id: str | None = None
    file_id: int | None = None
    #: Computed by ``print_accept`` before the record, so a model.json that refuses
    #: them refuses the run (#770).
    stem: str | None = None
    print_settings: dict[str, ProcessValue] = Field(default_factory=dict)
    #: The template's settings per slot (#5626, ``OutputNaming.part_settings``),
    #: computed there too; the request's ``part_settings`` are laid over them.
    part_settings: PartSettingsMap | None = None
    #: A library file's filament slots, read from the file itself by the route that
    #: starts the run (#2550): every activity reads them from here, since the print
    #: worker mounts no cache, and Bambuddy's filament-requirements outlasts a large
    #: 3MF. ``None`` when the route could not read them, and Bambuddy is asked.
    filaments: LocalFilaments | None = None


class PrintRunInput(BaseModel):
    #: An output id, or ``library:<file id>`` (#945).
    subject: str
    slug: str
    #: ``run_key(subject, request)``; the workflow ID is ``print-<key>``.
    key: str
    source: SourceSpec
    request: PrintRunRequest
    #: How long a run that succeeded or may have queued answers repeats (§5.2); the
    #: route sends ``REPEAT_WINDOW``. In the input so the workflow stays deterministic.
    repeat_window_s: float = 600.0
    #: Upsert the Scadbuddy* Search Attributes (``SCADBUDDY_TEMPORAL_SEARCH_ATTRIBUTES``).
    search_attributes: bool = False

    @field_serializer("request")
    def _keep_what_was_left_out(self, request: PrintRunRequest) -> dict[str, Any]:
        # A field the client omitted reads back as omitted: an omitted `project_id` is
        # the remembered project, an explicit null is none (`chosen_project`).
        return request.model_dump(mode="json", exclude_unset=True)


class Checked(BaseModel):
    """``print_check``'s answer: Bambuddy's checks passed; nothing written yet."""

    source: SourceSpec
    prepared: PreparedPlates


class CheckInput(BaseModel):
    input: PrintRunInput
    #: The execution's start, on the server's clock: ``print_check`` refuses a run no
    #: client is waiting for any more (review #1061 1b, 3).
    started_at: datetime


class InsertInput(BaseModel):
    input: PrintRunInput
    checked: Checked


class Accepted(BaseModel):
    run: PrintRun
    source: SourceSpec
    prepared: PreparedPlates


class AcceptAnswer(BaseModel):
    """The ``accepted`` Update's answer: the run, or why it was refused."""

    run: PrintRun | None = None
    refusal: PrintRunError | None = None
    #: The Update was not the execution's first: this request repeats a run.
    repeated: bool = False


class PlanInput(BaseModel):
    input: PrintRunInput
    accepted: Accepted


class SliceStartInput(BaseModel):
    library_file_id: int
    plan: SlicePlan
    plate_id: int


#: The native slicer's run activities, on the ``library`` queue (plan 2026-10-16 Task
#: 13): the slice, started or joined, and its upload beside the copy.
SLICE_RUN_ACTIVITY = "slice_run"
SLICED_UPLOAD_ACTIVITY = "print_sliced_upload"


class SliceRunInput(BaseModel):
    library_file_id: int
    plan: SlicePlan
    plate_id: int
    #: The run's subject, which the dialog's slice of the same copy shares (Ruling C2).
    subject: str
    #: A LAN run's id (#6122): `slice_run` holds the sliced file for it, so the print
    #: worker's read URL of the file follows the run. ``None`` for a run that prints
    #: through Bambuddy's queue, and in a history from before `RUN_HOLD_PATCH`.
    run_id: str | None = None


class NativeSliced(BaseModel):
    """A completed native slice: its `native_slices` row and its blob."""

    slice_id: int
    preset_key: str
    sliced_blob_key: str
    #: The row's warnings (#10165): the prepare's, then the slicer's own text. Empty in
    #: a history from before the field.
    warnings: list[str] = Field(default_factory=list)


class SlicedUploadInput(BaseModel):
    planned: PlannedRun
    plate_id: int
    sliced: NativeSliced
    #: The run's subject, which marks the sliced file (#4337); ``None`` in a history
    #: from before it, and the copy's own mark is read instead.
    subject: str | None = None


class EnqueueInput(BaseModel):
    """One sliced plate to queue: the rack pick (#836) runs in the same activity, so a
    hotend's serial never enters the history (spec 2026-10-01 §7)."""

    planned: PlannedRun
    plate: PlatePlan
    sliced: int

    @property
    def plate_id(self) -> int:
        return self.plate.plate_id


class RecordInput(BaseModel):
    source: SourceSpec
    library_file_id: int
    plate_id: int
    outcome: QueueOutcome
    project_id: int | None = None
    sent: list[PlateSend] = Field(default_factory=list)
    #: The run that queued the plate (#1751), recorded with its sends so a library file's
    #: follow reads its own run's. ``None`` in the histories of runs before it.
    run_id: str | None = None


class FinishInput(BaseModel):
    input: PrintRunInput
    run_id: str
    planned: PlannedRun
    outcomes: list[QueueOutcome]
    queued: list[QueuedPlate] = Field(default_factory=list)
    #: What a native slice recorded of each plate the run sliced (#10165): the prepare's,
    #: then the slicer's warnings, for the result's warnings.
    slice_warnings: list[FilamentWarning] = Field(default_factory=list)


class SucceedInput(BaseModel):
    """``print_succeed``: the run's result, recorded with no limit on retries."""

    input: PrintRunInput
    run_id: str
    result: PrintRunResult


class FailInput(BaseModel):
    run_id: str
    slug: str
    error: PrintRunError
    #: The row says the run began queueing, but it stopped before any ``POST /queue/``:
    #: the record clears that (review #1316 (8) 2).
    unqueued: bool = False


#: The native LAN branch's activities (plan 2026-10-16 Task 9), on the print worker's
#: queue: the sliced 3MF onto the printer over FTPS, then ``print.project_file``.
LAN_UPLOAD_ACTIVITY = "lan_upload"
LAN_PRINT_ACTIVITY = "lan_print"
#: How long ``lan_print``'s report read before a start may take, in seconds.
LAN_PROBE_TIMEOUT = 15.0
#: How long ``lan_print`` waits for the printer to report the plate it sent: it was
#: ``RUNNING`` 1.8 s after the start on the H2C (Task 7).
LAN_START_WAIT = 30.0
#: Until the printer has finished a LAN start (#4541): the next plate copy of the run
#: waits for it, as Bambuddy's queue waits for an idle printer.
LAN_WAIT_ACTIVITY = "lan_wait"
#: Seconds between its reads of the printer's report: the watch writes one at most a
#: second, and a plate's next start a few seconds late costs nothing.
LAN_WAIT_POLL = 10.0
#: A succeeded run's result rewritten as its later LAN starts are made (#4541).
PRINT_LAN_UPDATE_ACTIVITY = "print_lan_update"
#: A plate handed to a Bambuddy virtual printer (#9494): the sliced 3MF over FTPS,
#: then its ``print.project_file`` over MQTT, in one activity.
LAN_HAND_OVER_ACTIVITY = "lan_hand_over"
#: How long ``lan_hand_over`` waits for the virtual printer's answer to its
#: ``project_file``, in seconds: Bambuddy answers it at once, with no printer involved
#: (`printers/virtual_dispatch.py`).
LAN_HAND_OVER_WAIT = 10.0
#: Until the target of a queue virtual printer starts a file handed to it (#9500): read
#: from the target's report, as ``lan_wait`` reads it, every `LAN_WAIT_POLL`.
LAN_HANDED_START_ACTIVITY = "lan_handed_start"
#: The printer read before a LAN run's first upload (#6871): busy, the run waits.
LAN_CHECK_ACTIVITY = "lan_check"
#: The printer's trays read for the spools a native run chose (#8683): with the plan's
#: ``force_colour_match`` on, the run waits until a tray holds each, then maps them.
LAN_SPOOLS_ACTIVITY = "lan_spools"

#: One command to a printer over its LAN link and the reply that matches it (#7276,
#: plan 2026-11-25 Task 2): ``lan_command``, run once per command by ``LanCommand``.
LAN_COMMAND_ACTIVITY = "lan_command"
LAN_COMMAND_WORKFLOW = "LanCommand"
#: A read's reply that never came after its tries (`LAN_READ_TRIES`): the route's 502.
LAN_NO_ANSWER = "lan_no_answer"
#: The printer presented another certificate than the pinned one: nothing was sent, and
#: the route answers 409 ``printer_cert_changed`` (P30).
LAN_CERT_CHANGED = "lan_cert_changed"
#: How long a command route waits for its ``LanCommand`` run before it answers 202 with
#: the run's workflow id, under Envoy's 15 s route timeout (P27).
LAN_ROUTE_WAIT_S = 10.0
#: How long a K-profile write waits for its reply, in seconds: Bambuddy's
#: ``await_cali_ack`` default (``bambu_mqtt.py`` L7636 at the pinned commit,
#: https://github.com/maziggy/bambuddy/blob/d3be761f3bd0b6bac78045dc53599331d64c3672/backend/app/services/bambu_mqtt.py#L7636-L7664).
LAN_REPLY_WAIT_WRITE = 6.0
#: How long an AMS command waits for its reply (R-7276-10): Bambuddy measured its RFID
#: replies at 11 ms.
LAN_REPLY_WAIT_AMS = 2.0
#: A read's tries, the wait of each and the pause between them, as Bambuddy's
#: ``get_kprofiles`` (``timeout=5.0``, ``max_retries=3``, a 0.5 s sleep between tries; P20):
#: https://github.com/maziggy/bambuddy/blob/d3be761f3bd0b6bac78045dc53599331d64c3672/backend/app/services/bambu_mqtt.py#L7542-L7619
LAN_REPLY_WAIT_READ = 5.0
LAN_READ_TRIES = 3
LAN_READ_PAUSE = 0.5
#: What ``lan_command``'s start-to-close adds to the connect timeout and its waits (P20).
LAN_COMMAND_MARGIN = 2.0


class LanCheckInput(BaseModel):
    """``lan_check``: the registry row, the run it reads for (its place in the queue),
    and whether an ended print's plate counts as busy (`lan_models.busy_with`)."""

    printer: str
    run_id: str
    plate_clear: bool = False


class LanCheck(BaseModel):
    """What ``lan_check`` read: ``queued`` when the printer cannot take the print now."""

    queued: LanQueued | None = None


class LanSpoolsInput(BaseModel):
    """``lan_spools`` (#8683): the registry row, the run's plan and each slot's choice
    as planned (`PlatePlan.spools`). With ``wait`` it polls the printer's report until a
    tray holds every chosen spool; without, it reads the printer once."""

    printer: str
    plan: FilamentPlan
    spools: dict[int, SpoolOption] = Field(default_factory=dict)
    wait: bool = False
    #: The side each slot prints from, as the 3MF states it (`NozzlePlan`, #2166): a tray
    #: on the other side does not count (`trays.sides_of`). Empty in a history from
    #: before it: every tray counts.
    sides: dict[int, Literal["L", "R"]] = Field(default_factory=dict)


class LanSpools(BaseModel):
    """What ``lan_spools`` read: the plan mapped to the trays that hold its spools now
    (tray ids only), and the spools no tray holds yet (``awaiting``, then ``plan`` is
    the input's)."""

    plan: FilamentPlan
    awaiting: list[AwaitedSpool] = Field(default_factory=list)
    #: A report the wait read showed the printer printing (`lan_models.BUSY_STATES`): a
    #: plate said clear before the wait is not clear now (#8683).
    printed: bool = False


class SlicedSource(BaseModel):
    """Where a plate's sliced 3MF is read from: a library file, or the native slicer's
    blob (plan 2026-10-16-native-slicer-rust-worker), read through the API's internal
    blob route. Exactly one is set."""

    library_file_id: int | None = None
    blob_key: str | None = None

    @model_validator(mode="after")
    def _one(self) -> SlicedSource:
        if (self.library_file_id is None) == (self.blob_key is None):
            raise ValueError("a sliced source is a library file or a blob, exactly one")
        return self


class LanUploadInput(BaseModel):
    run_id: str
    #: The registry row (`PrinterRow.id`); its access code is opened in the activity.
    printer: str
    sliced: SlicedSource
    #: In `lan.UPLOAD_DIR`; a new one per start attempt, since the printer moves a
    #: started upload away (Task 7's measurement).
    remote_name: str
    #: The plate whose rack plan is read (hot-path Task 8); ``None`` reads a file of
    #: one plate only, as an input from before it.
    plate_id: int | None = None


class LanUploaded(BaseModel):
    remote_name: str
    md5: str
    bytes: int
    #: The project's filament slots, read from the 3MF (`ams_mapping`'s count).
    filament_count: int = 1
    #: The plate's rack plan, read from the 3MF (hot-path Task 8); ``None`` for a
    #: printer with no rack, or a plan that cannot be read (no ``nozzle_mapping``).
    rack: SlicedRack | None = None
    #: The run it was uploaded for (#4543), from ``lan_upload``'s input: ``lan_print``
    #: keys the rack pick it sends by it. ``None`` in a history from before it.
    run_id: str | None = None
    #: The plate's grams per slot, read from the sliced 3MF (`slice_info.plate_grams`):
    #: what ``lan_print`` books the start's use of the SB spools by (#4643, #6262: through
    #: ``…/filament/print-uses``). Empty
    #: in a history from before it, or for a file that does not say.
    grams_by_slot: dict[int, float] = Field(default_factory=dict)
    #: The plate's metres per slot (#7685, `slice_info.plate_uses`), booked beside the
    #: grams as ``data.length_m``. Empty in a history from before it, or for a file that
    #: does not say.
    length_by_slot: dict[int, float] = Field(default_factory=dict)


class LanPrintInput(BaseModel):
    printer: str
    uploaded: LanUploaded
    plate_id: int
    subtask_name: str
    #: The trays chosen per slot; ``lan_print`` maps them (`printers/ams_mapping.py`)
    #: against the report it reads as it starts, which says whether there is an AMS and
    #: a second nozzle.
    plan: FilamentPlan
    bed_type: str = "auto"
    timelapse: bool = False
    layer_inspect: bool = True
    #: The four calibrations the start sends (#8725, `options.lan_calibrations`). The
    #: default (Bambuddy's) reads an input from before it.
    calibrations: LanCalibrations = Field(default_factory=LanCalibrations)
    #: The rack pick's ranking and hand-picked position (`PlannedRun`'s), and each slot's
    #: spool for its Glow test, ranked in ``lan_print`` against the report it reads
    #: (hot-path Task 8). The defaults read an input from before it.
    rack_algorithm: RackAlgorithm = DEFAULT_ALGORITHM
    rack_position: int | None = None
    spools: dict[int, SpoolOption] = Field(default_factory=dict)
    #: As `LanSpoolsInput.sides` (#8683): ``_tray_mapped`` maps an SB spool only to a
    #: tray that feeds its slot's side. Empty in an input from before it.
    sides: dict[int, Literal["L", "R"]] = Field(default_factory=dict)


class LanHandOverInput(BaseModel):
    """``lan_hand_over`` (#9494): ``printer`` is the virtual printer's registry row,
    ``target`` the printer it forwards to, whose report maps the trays. The other fields
    are `LanUploadInput`'s and `LanPrintInput`'s."""

    printer: str
    target: str
    run_id: str
    sliced: SlicedSource
    remote_name: str
    plate_id: int
    subtask_name: str
    plan: FilamentPlan
    timelapse: bool = False
    layer_inspect: bool = True
    calibrations: LanCalibrations = Field(default_factory=LanCalibrations)
    rack_algorithm: RackAlgorithm = DEFAULT_ALGORITHM
    rack_position: int | None = None
    spools: dict[int, SpoolOption] = Field(default_factory=dict)
    sides: dict[int, Literal["L", "R"]] = Field(default_factory=dict)


class LanWaitInput(BaseModel):
    """``lan_wait``: the registry row, and the start whose print it waits out."""

    printer: str
    started: LanStarted
    #: The run that starts its next print after this wait with no one asked (#11779): it
    #: gives way first to a run put before it. ``None`` gives way to none.
    run_id: str | None = None


class LanWaited(LanStarted):
    """What ``lan_wait`` answers when the run gave way (#11779): its own start, ended."""

    #: The run waited for a run put before it after its own print ended (_give_way), so a clear plate is asked for before its next print.
    gave_way: bool = False


class HandedWait(BaseModel):
    """A plate copy handed to a queue virtual printer that its target has not started
    yet (#9500): the ``subtask_name`` the target reports it by, its plate, and what its
    start books, as ``lan_print`` books a LAN start (``LanPrintInput.spools``,
    ``LanUploaded.grams_by_slot`` and ``length_by_slot``)."""

    subtask_name: str
    plate_id: int
    spools: dict[int, SpoolOption] = Field(default_factory=dict)
    grams_by_slot: dict[int, float] = Field(default_factory=dict)
    length_by_slot: dict[int, float] = Field(default_factory=dict)
    sliced_library_file_id: int | None = None
    #: `HandedOver.named_before` (#9834): the target named this copy before its
    #: hand-over, so its start is a report of it running after one of it not running, or
    #: one that names another ``task_id`` (`task_before`).
    named_before: bool = False
    #: `HandedOver.task_before` (#9878): the earlier print's ``task_id``, so a report of
    #: this copy that names another is its start in any state.
    task_before: str | None = None


class LanHandedStartInput(BaseModel):
    """``lan_handed_start``: the target's registry row, the run, and the copies it waits
    for; the first the target's report names is the start."""

    printer: str
    run_id: str
    waiting: list[HandedWait]


class LanStart(BaseModel):
    """One plate copy a LAN run starts later (#4541): its plate, the sliced file and how
    it was sliced (the plate's record names them), and which copy it is."""

    plate: PlatePlan
    sliced: int
    slice_job_id: int | None = None
    preset_key: str | None = None
    native: NativeSliced | None = None
    #: Which copy of the plate it is, from 1.
    copy_number: int


class LanSequenceInput(BaseModel):
    """``PrintLanSequence``: the run, its plan, the starts still to make in order, its
    result as it succeeded, and what its plates' records hold so far."""

    input: PrintRunInput
    accepted: Accepted
    planned: PlannedRun
    starts: list[LanStart]
    result: PrintRunResult
    #: The plates already recorded: a plate is recorded once, by its first copy.
    recorded: list[int] = Field(default_factory=list)
    sent: list[PlateSend] = Field(default_factory=list)
    #: The run started nothing: the printer was busy (#6871), so the first start waits
    #: for it to be free and its plate cleared. ``None`` in a sequence from before it.
    queued: LanQueued | None = None
    #: The run waits, before each start, until a tray of the printer holds every spool
    #: its plan chose (#8683, the plan's ``force_colour_match``). ``False`` in a
    #: sequence from before it.
    spool_wait: bool = False
    #: The slicer warned that an object needs supports the print has off (#10167): the
    #: run started nothing, and the first start waits for `SUPPORTS_CONFIRMED_SIGNAL`.
    #: ``False`` in a sequence from before it.
    confirm_supports: bool = False
    #: The copies a run handed to a queue virtual printer (#9500): the sequence starts
    #: none, and follows each once the target starts it (``starts`` is empty). Empty in
    #: a sequence from before it.
    handed: list[HandedWait] = Field(default_factory=list)


class LanUpdateInput(BaseModel):
    """``print_lan_update``: the run's whole result as it stands now."""

    run_id: str
    slug: str
    result: PrintRunResult
