"""What the LAN client sends and reads (#3823, plan 2026-10-16, Task 4). Field names are
OpenBambuAPI's `mqtt.md` (https://github.com/Doridian/OpenBambuAPI/blob/main/mqtt.md,
read 2026-10-18)."""

from __future__ import annotations

from datetime import datetime
from typing import Any, Literal

from pydantic import BaseModel, Field

from scadbuddy.bambuddy.filaments import FilamentWarning
from scadbuddy.bambuddy.options import LanCalibrations
from scadbuddy.bambuddy.stages import Stage


class LanReport(BaseModel):
    """A printer's state: the ``print`` object of its reports on
    ``device/<serial>/report``, each merged over the one before (`lan.merge_report`),
    because the P1 series sends only what changed (`mqtt.md`, "pushing.pushall")."""

    serial: str = Field(repr=False)
    received_at: datetime
    print: dict[str, Any] = Field(default_factory=dict)


class ProjectFile(BaseModel):
    """``print.project_file``'s arguments (`mqtt.md`, "print.project_file")."""

    url: str
    param: str
    subtask_name: str
    use_ams: bool
    ams_mapping: list[int]
    bed_type: str = "auto"
    timelapse: bool = False
    layer_inspect: bool = True
    md5: str
    #: Bed levelling, flow dynamics, nozzle offset and vibration calibration (#8725).
    calibrations: LanCalibrations = Field(default_factory=LanCalibrations)
    #: Each filament slot's ``{ams_id, slot_id}`` (`ams_mapping.AmsSlot`), sent only to a
    #: printer whose AMS slots each feed one hotend (the H3C's AMS-3H, `rack/direct.py`);
    #: ``None`` sends no field, as to an H2C.
    ams_mapping2: list[dict[str, int]] | None = None
    #: Whether the printer has more than one hotend to line up, two nozzles or a direct
    #: rack: only such a printer takes nozzle offset calibration (`lan.calibration_fields`).
    dual_nozzle: bool = False
    #: One physical nozzle id per filament slot on a rack printer
    #: (`printers.nozzle_mapping`); ``None`` sends no field, and the firmware picks.
    nozzle_mapping: list[int] | None = None


class LanStarted(BaseModel):
    """A plate the printer took over the LAN (plan 2026-10-16 Task 9): the
    ``subtask_name`` its reports carry while it runs it, which the native follow reads
    its progress by, and when the start was seen."""

    subtask_name: str
    started_at: datetime
    #: The rack pick's advisories for this plate (#4545): what was sent, or why the
    #: printer picks the hotends itself. Never a serial. A start an earlier attempt took
    #: carries none, as no pick is made again.
    warnings: list[FilamentWarning] = Field(default_factory=list)
    #: The plate it printed (#4541); ``None`` on a start from before a run could start
    #: more than one.
    plate_id: int | None = None
    #: How it ended, once a later start of the same run waited for it (`lan_wait`): the
    #: printer has moved on to that start since, so its report no longer says. ``None``
    #: while it is the printer's print, read from the report.
    ended: Stage | None = None
    ended_message: str | None = None
    #: When the report that showed its own ``FINISH`` or ``FAILED`` was seen (#8321). An
    #: order attempt reads its seconds by it (`orders/archives.py` `lan_facts`). ``None``
    #: while ``ended`` is, for an ``unknown`` end (``IDLE``, or the printer moved on: no
    #: report timed it), and on a start from before it.
    ended_at: datetime | None = None
    #: The plate's sliced grams per filament slot (#8321), from its upload
    #: (`LanUploaded.grams_by_slot`), for every slot whatever its tray holds. Empty on a
    #: start from before it, or for a file that does not say.
    grams_by_slot: dict[int, float] = Field(default_factory=dict)
    #: The run that started it (#4543): its rack picks are keyed by the run and
    #: ``subtask_name``, and settled by ``lan_wait`` as it waits it out. ``None`` on a
    #: start from before it.
    run_id: str | None = None
    #: The sliced file it printed (#8618), in the library that serves
    #: (`api/library_print.py`): its plate image is drawn in the spools the print chose, so
    #: the printer card shows it (`bambuddy/pictures.py`). The run sets it as the start is
    #: taken (`workflows/printing.py` `_start_lan`); ``None`` on a start from before it.
    sliced_library_file_id: int | None = None


class HandedOver(BaseModel):
    """A plate handed to a Bambuddy virtual printer (#9494): the virtual printer took the
    file (its FTPS ``226``), so Bambuddy has it in its queue, archive or review list
    (`printers/virtual_dispatch.py`). Nothing has printed yet, and the virtual printer
    reports nothing more of it."""

    #: The virtual printer's registry row, its name and its mode as Bambuddy has it.
    printer: str
    name: str
    mode: str | None = None
    #: The file's name on the virtual printer, which names Bambuddy's archive of it.
    remote_name: str
    handed_at: datetime
    plate_id: int | None = None
    #: Whether the virtual printer answered the ``project_file`` that carries the print's
    #: options (``ams_mapping``, the calibrations). Without it a queue item takes
    #: Bambuddy's defaults.
    options_taken: bool = False
    warnings: list[FilamentWarning] = Field(default_factory=list)
    #: The ``subtask_name`` the target reports once Bambuddy starts the file
    #: (`virtual_dispatch.queued_subtask_name`, #9500): the run follows the target's own
    #: LAN report by it. ``None`` for an ``archive`` or ``review`` virtual printer, which
    #: starts no print, and on a hand-over from before it.
    subtask_name: str | None = None
    #: Whether the target's report named ``subtask_name`` before the upload (an earlier
    #: print of a file of that name, #9834): that report is not this copy's start
    #: (`print_activities.LanActivities.lan_handed_start`).
    named_before: bool = False
    #: With ``named_before``, the ``task_id`` of that earlier print in the same report
    #: (#9878): the printer's own id of each print, so a report of this copy names
    #: another. ``None`` otherwise, and on a hand-over from before it.
    task_before: str | None = None
    #: The plate's sliced grams and metres per filament slot (`slice_info.plate_uses`),
    #: which the start books against the SB spools in the trays (#9500). Empty for a file
    #: that does not say.
    grams_by_slot: dict[int, float] = Field(default_factory=dict)
    length_by_slot: dict[int, float] = Field(default_factory=dict)
    #: The sliced file it handed over, which the start's card draws (#8618). The run sets
    #: it (`workflows/printing.py` `_hand_over`); ``None`` on a hand-over from before it.
    sliced_library_file_id: int | None = None


class LanStopped(BaseModel):
    """Why a run started none of the plates it still had to start over the LAN (#4541):
    a start or a wait that ``failed``, or a cancel."""

    stage: Literal["failed", "cancelled"]
    message: str


#: The ``gcode_state``s in which the printer holds a job and refuses a ``project_file``
#: ``ERROR STATE`` (#6871). ``RUNNING`` was measured on the H2C on 2026-11-21: the
#: refusal came with HMS ``0500_4004`` "Device is busy and cannot start new task".
#: ``PREPARE``, ``SLICING`` and ``PAUSE`` hold a job the same way (OpenBambuAPI
#: ``mqtt.md``); not measured.
BUSY_STATES = frozenset({"PREPARE", "SLICING", "RUNNING", "PAUSE"})
#: The ended states whose plate may still hold the print (#6871): a run waits for a
#: cleared plate here only when ``lan_require_plate_clear`` asks it to.
ENDED_STATES = frozenset({"FINISH", "FAILED"})
#: A printer with no print at all (#6871): neither busy nor holding an ended one.
IDLE_STATES = frozenset({"IDLE"})


class LanQueued(BaseModel):
    """Why a native run waits before its first print (#6871): the printer was busy when
    the run read it, before any upload. It runs another print (``job``, which the run
    waits out), or holds an ended one whose plate must be cleared (``job`` ``None``). The
    run starts once the printer is free and someone says the plate is clear."""

    #: The printer's ``gcode_state`` the run read: one of `BUSY_STATES` while it prints,
    #: one of `ENDED_STATES` while its plate waits.
    state: str
    #: The print the run waits for, as the report named it when it was read.
    job: LanStarted | None = None
    #: Its place among ScadBuddy's runs queued on the printer, from 1, when it was
    #: read; ``None`` when that could not be read. The stored value can go stale (an
    #: older run starts, stops or goes back into the queue), so no reply shows it: every
    #: print route that answers a run to a client (``GET /print/runs/{run_id}``, the
    #: run's start and its follow, ``…/stop`` and ``…/plate-cleared``) and the progress
    #: read it again (`printers.progress.live_place`, #8908, #8995). Only the print
    #: worker's CRUD routes answer the stored value.
    place: int | None = None


class AwaitedSpool(BaseModel):
    """A spool a native run waits for before it starts (#8683): the plan's
    ``force_colour_match`` is on, and no tray of the printer holds the spool chosen for
    ``slot_id`` (an SB spool, ``sb_number``), or the tray chosen no longer holds the
    material and colour planned (``sb_number`` ``None``). The run starts once a tray of
    the printer that feeds the slot's nozzle (``side``) holds it, and maps that tray."""

    slot_id: int
    sb_number: int | None = None
    #: What to load, as a person reads it: "S-12 Bambu Lab PLA Basic Red", or the
    #: planned tray's "PLA red".
    label: str
    #: Where the spool is stored now (its place's name), when it is on a shelf.
    storage_location: str | None = None
    #: The other printer whose tray holds it now, when one does.
    loaded_in: str | None = None
    #: The nozzle the slice prints the slot from, when a tray on the other side cannot
    #: feed it: a dual-nozzle printer without the Filament Track Switch (#8683, the
    #: owner's decision of 2026-11-29). The spool must go into that side's AMS.
    side: Literal["L", "R"] | None = None
    #: When the run first waited for this slot (the workflow's clock): Needs you orders
    #: its entries by it.
    since: datetime | None = None
    #: The printer's trays could not be read, so whether they hold the spool is not known:
    #: the run reads them again and asks no one to load it.
    unread: bool = False


def task_id(report: dict[str, Any]) -> str | None:
    """The printer's own id of the print ``report`` names (``task_id``), or ``None`` when
    it gives none: missing, empty or ``"0"``, which `lan.project_file_command` sends. The
    printer sets it: prod's H2C reported ``"9091"`` for a ScadBuddy LAN print sent with
    ``"0"`` (read from ``printer_reports`` on 2026-12-05), and ``"1795102874"`` for
    another print (`tests/printers/fixtures/lan-report-h2c-idle.json`)."""
    value = report.get("task_id")
    if isinstance(value, bool) or not isinstance(value, (str, int)):
        return None
    text = str(value)
    return None if text in ("", "0") else text


def busy_with(
    report: dict[str, Any], received_at: datetime, *, plate_clear: bool
) -> LanQueued | None:
    """Whether a printer reporting ``report`` cannot take a print now (#6871): it runs
    one (`BUSY_STATES`), or, with ``plate_clear``, holds an ended one whose plate must be
    cleared first (`ENDED_STATES`). ``None`` when it can."""
    state = report.get("gcode_state")
    if not isinstance(state, str):
        return None
    if state in BUSY_STATES:
        name = report.get("subtask_name")
        job = LanStarted(subtask_name=name if isinstance(name, str) else "", started_at=received_at)
        return LanQueued(state=state, job=job)
    if plate_clear and state in ENDED_STATES:
        return LanQueued(state=state)
    return None


BlockReason = Literal["plate_clear", "spools", "trays", "printer_busy", "supports", "other"]
BlockEnd = Literal["answered", "printer", "stopped", "other"]


class Block(BaseModel):
    """One wait of a native run (#9889): the run holds back a print until someone
    acts or the printer changes. ``waiting`` is how many prints are held, ``spools`` the
    spools a ``spools`` block waits for. A block is open until ``ended_at`` is set;
    ``how`` says what ended it."""

    block_id: str
    reason: BlockReason
    detail: str
    waiting: int
    spools: list[AwaitedSpool] = Field(default_factory=list)
    since: datetime
    ended_at: datetime | None = None
    how: BlockEnd | None = None
