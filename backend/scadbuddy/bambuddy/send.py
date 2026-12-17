"""The send bar's library upload, the upload the print run shares, and the sidebar link.

Kept out of the route module so they can be tested against respx recordings without
a FastAPI app, and so the route stays a thin adapter. The send bar only uploads
(#312); slicing and queueing is the print dialog's run, in
``scadbuddy.bambuddy.print_run``.
"""

from __future__ import annotations

import asyncio
import dataclasses
import hashlib
import io
import json
import logging
import math
import tempfile
import weakref
import zipfile
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass
from typing import BinaryIO, Literal, NamedTuple, Protocol

from fastapi import status
from pydantic import BaseModel

from scadbuddy.bambuddy.client import BambuddyClient
from scadbuddy.bambuddy.commits import upload_into
from scadbuddy.bambuddy.copy_leases import CopyLease
from scadbuddy.bambuddy.errors import NOT_FOUND_PROBLEM, PLATE_FIT_PROBLEM, not_configured
from scadbuddy.bambuddy.extruders import VOLUME_TYPE
from scadbuddy.bambuddy.filaments3mf import UnreadableFilamentsError, filaments_of
from scadbuddy.bambuddy.models import ExternalLink, LibraryFile, LibraryListRow
from scadbuddy.bambuddy.options import PrintOptions, resolve
from scadbuddy.bambuddy.uploads import BambuddyUploadStore, LibraryCopy
from scadbuddy.core.problems import ApiError
from scadbuddy.core.tracing import span
from scadbuddy.library.deeplink import EDIT_NOTE, edit_url, merge_edit_note
from scadbuddy.library.meshes import MAX_MESH_TRIANGLES
from scadbuddy.library.outputs import OutputFiles, OutputMeta, download_filename
from scadbuddy.library.settings_store import StoredSettings
from scadbuddy.render.bambu3mf import (
    PROJECT_SETTINGS_NAME,
    ArchiveTooLargeError,
    FilamentMap,
    PartOverrides,
    PartSettingsUnwritableError,
    PlateOverrides,
    hint_painted_slots,
    layout_of,
    plate_origin,
    read_project_settings,
    replate_3mf,
    rezipped,
    state_nozzles,
    stated_value,
    with_part_settings,
    with_plate_settings,
)
from scadbuddy.render.objects3mf import (
    UnreadableObjectsError,
    plate_boxes,
    plates_moved,
    read_plates_parts,
)
from scadbuddy.render.plate import DEFAULT_PLATE as FALLBACK_PLATE
from scadbuddy.render.plate import (
    PRIME_TOWER_SIDE,
    PlateFitError,
    PlateGeometry,
    Rect,
    TowerFootprint,
    TowerSettings,
    in_keep_out,
    in_rod_band,
    plate_for,
    tower_beside,
    tower_footprint,
    tower_reaches,
)
from scadbuddy.render.provenance import content_key
from scadbuddy.render.read_budget import ReadBudget
from scadbuddy.render.recolour import recolour_3mf
from scadbuddy.render.repair import (
    REPAIR_VERSION,
    RepairUnavailableError,
    repaired_3mf,
    repairer,
)
from scadbuddy.render.repair import repaired as mesh_repaired
from scadbuddy.render.split import ColourPart, normalise_colour

logger = logging.getLogger(__name__)

SIDEBAR_NAME = "ScadBuddy"
# Earlier builds registered the link as "Customize"; adopt and rename it rather than
# leaving a second entry in Bambuddy's sidebar.
LEGACY_SIDEBAR_NAMES = frozenset({"Customize"})
SIDEBAR_ICON = "shapes"

LIBRARY_PATH = "/library"


class SendRequest(BaseModel):
    """The send bar's body. It only uploads to the library (#312).

    ``mode`` stays so that a client still asking for the removed ``"queue"`` mode is
    refused with a 422 rather than silently getting an upload it did not ask for. Any
    other field an older client sends (``copies``, ``options``) is ignored.
    """

    mode: Literal["library"] = "library"


class SendResult(BaseModel):
    library_file_id: int
    filename: str
    #: Bambuddy's library page, where the upload landed.
    bambuddy_url: str | None = None
    #: The "Edit in ScadBuddy" link attached to the library file, when one is known.
    edit_url: str | None = None
    #: Uploaded by this send, rather than a copy already in the inbox reused (#931).
    created: bool


class SidebarLink(BaseModel):
    """The External Link ScadBuddy registers, plus where Bambuddy renders it."""

    id: int
    name: str
    url: str
    icon: str
    open_in_new_tab: bool
    created: bool
    #: Bambuddy renders an ``open_in_new_tab: false`` link in a sandboxed iframe here.
    embed_path: str


async def read_3mf(store: OutputFiles, meta: OutputMeta) -> bytes:
    payload = await store.model_3mf(meta.id)
    if payload is None:
        raise ApiError(
            status.HTTP_409_CONFLICT,
            f"output {meta.id!r} has no 3MF to send",
            type_=NOT_FOUND_PROBLEM,
        )
    return payload


@dataclass(frozen=True)
class Printable:
    """What a print's copies in Bambuddy's library are made of (#1752): the 3MF,
    however it is obtained, and what its copies are recorded and named under.

    An output and a library file differ only in :attr:`fetch`. Every copy below is
    found, laid out (:func:`_laid_out_for`), uploaded, reused and superseded the same
    way for both, and recorded in :class:`BambuddyUploadStore` under :attr:`key`."""

    #: What the copies are recorded under: the print subject's ``run_subject``, an
    #: output's bare id (as every copy before #1752 was) or ``library:<file id>``.
    key: str
    #: One per filament, in slot order: the file's own colors.
    colours: tuple[str, ...]
    #: The copy's name in the inbox.
    inbox_name: str
    #: The 3MF's bytes.
    fetch: Callable[[], Awaitable[bytes]]
    #: The library file the 3MF came from (``None`` for an output). Never one of its
    #: copies: not taken for one an earlier attempt left unrecorded, so never superseded
    #: or deleted, and read as it is when no copy is recorded.
    origin_id: int | None = None
    #: The sha256 of a file listing's held copy (#6710 §7.3.1), ``None`` for any other
    #: source. A held copy and the live library file are recorded under one key
    #: (``library:<file id>``) but may hold other bytes, so each copy's ``target_key``
    #: names its version (:func:`versioned`) and only copies of the same version meet.
    version: str | None = None

    @classmethod
    def of_output(cls, store: OutputFiles, meta: OutputMeta) -> Printable:
        async def fetch() -> bytes:
            return await read_3mf(store, meta)

        return cls(
            key=meta.id,
            colours=tuple(meta.colors),
            inbox_name=download_filename(meta),
            fetch=fetch,
        )


#: Marks a :attr:`Target.key` whose file was recolored for chosen spools (#476).
_RECOLORED = "~"
#: Ends the :attr:`Target.key` of a copy of two or more filaments that names its
#: painted slots (:func:`~scadbuddy.render.bambu3mf.hint_painted_slots`, #4013), so a
#: copy uploaded before that, which slices a painted slot with another's preset, is
#: not reused for one.
_SLOT_HINTS = ";slots"
#: Follows the plate in every :attr:`Target.key` of a copy laid out since the file
#: states the bed its plates are spaced by (``printable_area``, #4638). A copy recorded
#: before has none: Bambu Studio's CLI takes it for a 200 x 200 bed, so every plate past
#: the first slices empty, and a reused one kept failing after the fix (#4638).
_BED_STATED = "#bed"
#: Follows :data:`_BED_STATED` in every :attr:`Target.key` of a copy laid out since the
#: prime tower's place reserves the brim the slicer draws for the plate's height
#: (:func:`~scadbuddy.render.plate.tower_brim`, #5545). A copy recorded before can have
#: its tower at ``wipe_tower_y`` 5 (3 mm reserved for its brim), which a tall plate's
#: brim passes, and reusing it kept every quote failing after the fix (#5566).
_TOWER_BRIM = "#brim"
#: Follows :data:`_TOWER_BRIM` in every :attr:`Target.key` of a copy laid out since an
#: author's covers are redrawn in the spools' colours (:func:`_recoloured_covers`,
#: #6170). A copy recorded before keeps the author's covers, which the slicer copies into
#: the sliced file, so reusing it would keep Bambuddy's job cover in the wrong colours.
_COVERS_REDRAWN = "#covers"
#: Follows :data:`_COVERS_REDRAWN` in every :attr:`Target.key` of a copy laid out since
#: an author's prime tower that stands on its plate's objects is moved beside them
#: (:func:`towers_within_reach`, #3770). A copy recorded before can keep that tower,
#: which the slicer reports as "Object conflicts were detected".
_TOWER_CLEAR = "#clear"
#: Follows :data:`_TOWER_CLEAR` in every :attr:`Target.key` of a copy laid out since the
#: prime tower is the size the slice builds, with the "No sparse layers" keep-out
#: (:func:`~scadbuddy.render.plate.tower_footprint`, #6735). A copy recorded before
#: reserved a 60 mm square, which a plate of eight or more filaments outgrows, and kept
#: no keep-out, which the slicer then refuses.
_TOWER_FOOTPRINT = "#footprint"
#: In a :attr:`Target.key` whose print turns the prime tower on over a file that states it
#: off (:attr:`Target.tower_on`, #3770): that copy keeps room for the tower, so it is
#: never reused for a print that leaves the file's tower off, nor the other way round.
_TOWER_ON = "+tower"
#: In a :attr:`Target.key` whose print asks for "No sparse layers"
#: (:attr:`Target.no_sparse_layers`): that copy keeps the option's keep-out and rod band,
#: so it is never reused for a print without the option, nor the other way round.
_NO_SPARSE = "+nosparse"
#: A copy whose parts were repaired (#10166), then the repair's version.
_REPAIRED = "~repair"
#: Why a print's settings per part (#5571) are refused for a 3MF nothing can be
#: written into (``layout_of`` ``as_is``), or a library file with no 3MF to lay out: it
#: prints as it is, so it cannot carry them.
PART_SETTINGS_AS_IS = (
    "This file prints as it is (it is sliced, from another slicer, past the size caps,"
    " or has no 3MF to lay out), so it cannot take settings per part."
)
#: Why they are refused for a 3MF that is laid out, but whose parts' settings file
#: (``Metadata/model_settings.config``) the writer cannot read or write
#: (``PartSettingsUnwritableError``, #5646).
PART_SETTINGS_UNWRITABLE = (
    "This file's parts' settings file (Metadata/model_settings.config) cannot be read or"
    " written (past 4 MiB, not UTF-8, not well-formed XML, with a DOCTYPE, or with a part"
    " ScadBuddy cannot write), so it cannot take settings per part."
)
#: Marks a :attr:`Target.key` whose file carries settings on its parts (#5571),
#: followed by :func:`part_settings_digest`.
_PART_SETTINGS = "&parts:"
#: Marks a :attr:`Target.key` whose plates take the print's overrides (#6820), followed
#: by :func:`plate_settings_digest`.
_PLATE_SETTINGS = "&plates:"
#: The flow the slicer assumes when the file states none (#484). So an all-Standard
#: :attr:`Target.key` is the key of a copy from before #484, which states no flow: the
#: bytes differ under one key, and reusing either is right only while Standard stays
#: the slicer's default.
_STANDARD = VOLUME_TYPE["standard"]


def part_settings_digest(overrides: PartOverrides) -> str:
    """A short, stable name for ``overrides`` in a :attr:`Target.key` (#5571)."""
    canonical = json.dumps([[slot, list(map(list, pairs))] for slot, pairs in overrides])
    return hashlib.sha256(canonical.encode()).hexdigest()[:16]


def plate_settings_digest(settings: PlateOverrides) -> str:
    """A short, stable name for ``settings`` in a :attr:`Target.key` (#6820)."""
    canonical = json.dumps([list(pair) for pair in settings])
    return hashlib.sha256(canonical.encode()).hexdigest()[:16]


#: Starts the ``target_key`` of a held copy's copy (#6710 §7.3.1), before its version.
_VERSION_MARK = "v="


def versioned(key: str, version: str | None) -> str:
    """``key`` as a copy of :attr:`Printable.version` ``version`` is recorded under:
    ``v=<sha256>|`` before it for a held copy, ``key`` as it is for any other. No target
    key starts with ``v=`` (a plate's key is its printer model or ``default``), so a live
    copy's key is never a held one's, nor the reverse."""
    return key if version is None else f"{_VERSION_MARK}{version}|{key}"


def of_version(target_key: str, version: str | None) -> bool:
    """Whether a copy recorded as ``target_key`` is of ``version`` (:func:`versioned`)."""
    if version is None:
        return not target_key.startswith(_VERSION_MARK)
    return target_key.startswith(versioned("", version))


def _hinted(key: str, filaments: int) -> str:
    """``key`` as a copy of a model of ``filaments`` filaments is recorded under: with
    :data:`_SLOT_HINTS` from two filaments up, in the model's own colours too, so the
    uncoloured copy Generate filed before #4013 is not reused either (claude-review on
    #4056). A recoloured key of two or more colours carries it already."""
    if filaments > 1 and not key.endswith(_SLOT_HINTS):
        return f"{key}{_SLOT_HINTS}"
    return key


@dataclass(frozen=True)
class Target:
    """What the 3MF is laid out for: the target's plate and, when known, its nozzle."""

    plate: PlateGeometry
    #: The nozzle the print run chose (#126). ``None`` — the send bar, which chooses
    #: none — keeps the placeholder.
    nozzle_diameter: str | None = None
    #: One colour per filament, from the spools the run chose (#476). ``None`` — the
    #: send bar, which chooses no spools — keeps the model's own colours.
    colours: tuple[str, ...] | None = None
    #: Which extruders have the nozzle, in the slicer's order (#834). ``None`` — no run,
    #: or a printer whose status says nothing either way — lets the slicer choose.
    nozzle_stats: tuple[str, ...] | None = None
    #: Each extruder's flow, in the slicer's order (#484). ``None`` — the send bar,
    #: which chooses none — states none, and the slicer slices Standard.
    nozzle_volume_type: tuple[str, ...] | None = None
    #: ScadBuddy's filament→extruder map (#2166), written in Manual mode. ``None`` leaves
    #: the file's own.
    filament_map: FilamentMap | None = None
    #: Process settings for each slot's parts (#5571), written into
    #: ``model_settings.config``. ``None`` writes none.
    part_settings: PartOverrides | None = None
    #: The print turns the prime tower on over a file that states it off (#3770): the
    #: layout keeps room for the tower (:func:`replate_3mf` ``tower_on``).
    tower_on: bool = False
    #: The print's overrides a plate can state (#6820, ``bambu3mf.plate_overrides``),
    #: written over each plate's own value, which the slicer would apply over the
    #: process file's. ``None`` writes none.
    plate_settings: PlateOverrides | None = None
    #: The slice prints with "No sparse layers" (``prime_tower.no_sparse_asked``: the
    #: print's choice and process overrides over the template's, never the file's own
    #: value): the layout keeps the option's keep-out and rod band
    #: (:func:`replate_3mf` and :func:`towers_within_reach` ``no_sparse_layers``).
    no_sparse_layers: bool = False
    #: The print's "Repair the mesh" choice (#10166): a file ScadBuddy laid out has its
    #: parts repaired first (`render/repair.py` `repair_3mf`).
    repair: bool = False

    @property
    def key(self) -> str:
        """Recorded as a copy's ``target_key``: a reused upload has to match both halves.

        It starts with the plate's own key, :data:`_BED_STATED`, :data:`_TOWER_BRIM`,
        :data:`_COVERS_REDRAWN`, :data:`_TOWER_CLEAR` and :data:`_TOWER_FOOTPRINT`, so a
        copy recorded before #4638, whose file states no bed, before #5545, whose tower
        leaves no room for a tall plate's brim, before #6170, whose covers are the
        author's, before #3770, whose tower may stand on its objects, or before #6735,
        whose tower is a fixed square, is never reused.
        """
        key = (
            f"{self.plate.key}{_BED_STATED}{_TOWER_BRIM}{_COVERS_REDRAWN}{_TOWER_CLEAR}"
            f"{_TOWER_FOOTPRINT}"
        )
        if self.nozzle_diameter is not None:
            key = f"{key}@{self.nozzle_diameter}"
        if self.nozzle_stats is not None:
            # A file that lets the slicer use either side must not be reused for one
            # that must keep to one side, nor the other way round.
            key = f"{key}^{','.join(self.nozzle_stats)}"
        if self.nozzle_volume_type is not None and any(
            flow != _STANDARD for flow in self.nozzle_volume_type
        ):
            # A High Flow file must not be reused for Standard, nor the other way round.
            # All Standard is what the slicer assumes without the key, so it keeps the key
            # it had, and a file recorded before #484 is still reused.
            key = f"{key}%{','.join(self.nozzle_volume_type)}"
        if self.filament_map is not None:
            # A file mapped to other sides must not be reused for this map.
            extruders = ",".join(self.filament_map.extruders)
            key = f"{key}>{extruders}:{','.join(self.filament_map.volumes)}"
            if self.filament_map.pinned:
                # A file the slicer must follow is not one it may regroup (#3955).
                key = f"{key}!"
        if self.part_settings:
            # A file with settings on its parts must not be reused for one without, nor
            # for other settings. Before the colours, so the uncoloured key has it too.
            key = f"{key}{_PART_SETTINGS}{part_settings_digest(self.part_settings)}"
        if self.plate_settings:
            # Nor a file whose plates state other values (#6820).
            key = f"{key}{_PLATE_SETTINGS}{plate_settings_digest(self.plate_settings)}"
        if self.tower_on:
            key = f"{key}{_TOWER_ON}"
        if self.no_sparse_layers:
            key = f"{key}{_NO_SPARSE}"
        if self.repair:
            # A repaired file must not be reused for a print that asks for none, nor the
            # other way round; the version, so a change to the repair makes a new copy.
            key = f"{key}{_REPAIRED}{REPAIR_VERSION}"
        if self.colours is not None:
            # A file recoloured for other spools must not be reused for these.
            key = f"{key}{_RECOLORED}{','.join(self.colours)}"
            if len(self.colours) > 1:
                key = f"{key}{_SLOT_HINTS}"
        return key

    @property
    def uncoloured_key(self) -> str:
        """:attr:`key` in the model's own colours: the plate and nozzle alone.

        What the project file filed on Generate is recorded under (#317). A print into
        that project reuses it when its spools are the model's own colours; spools in
        other colours get a copy in theirs (#476).
        """
        return Target(
            self.plate,
            self.nozzle_diameter,
            nozzle_stats=self.nozzle_stats,
            nozzle_volume_type=self.nozzle_volume_type,
            filament_map=self.filament_map,
            part_settings=self.part_settings,
            tower_on=self.tower_on,
            plate_settings=self.plate_settings,
            no_sparse_layers=self.no_sparse_layers,
            repair=self.repair,
        ).key


async def target_for(
    client: BambuddyClient | None,
    settings: StoredSettings,
    *,
    printer_id: int | None = None,
    nozzle_diameter: str | None = None,
    colours: Sequence[str] | None = None,
    nozzle_stats: Sequence[str] | None = None,
    nozzle_volume_type: Sequence[str] | None = None,
    filament_map: FilamentMap | None = None,
    model: str | None = None,
    part_settings: PartOverrides | None = None,
    tower_on: bool = False,
    plate_settings: PlateOverrides | None = None,
    no_sparse_layers: bool = False,
    repair: bool = False,
) -> Target:
    """The plate and nozzle the 3MF is laid out for.

    The plate is ``printer_id``'s, else the printer set in Settings, else the fallback
    plate; a printer Bambuddy reports without a model falls back the same way. The
    nozzle is stated only when the caller chose one: the print run does (spec
    2026-09-27 §4), the send bar does not. ``colours`` are the chosen spools' (#476),
    and only the print run has any. ``nozzle_stats`` (#834) are not the print run's
    alone: Generate's ``generate_target`` computes them too, so the file Generate lays
    out is the one the project's next print reuses. So are ``nozzle_volume_type``
    (#484), each extruder's flow.

    ``model`` is the printer's model when the caller knows it (a native run's printer
    row, #3818 tier A Task 4): the plate is then read from it, and Bambuddy's printer
    list is not. Without a ``client`` a printer's plate needs it.

    ``part_settings`` are the print's settings per slot (#5571), only the print run's.
    ``tower_on`` is the run's too (:attr:`Target.tower_on`, #3770), and so are
    ``plate_settings`` (:attr:`Target.plate_settings`, #6820), ``no_sparse_layers``
    (:attr:`Target.no_sparse_layers`) and ``repair`` (:attr:`Target.repair`, #10166).
    """
    chosen = tuple(colours) if colours is not None else None
    stats = tuple(nozzle_stats) if nozzle_stats is not None else None
    flows = tuple(nozzle_volume_type) if nozzle_volume_type is not None else None
    if model is not None:
        return Target(
            _plate_for_model(model),
            nozzle_diameter,
            chosen,
            stats,
            flows,
            filament_map,
            part_settings,
            tower_on,
            plate_settings,
            no_sparse_layers,
            repair,
        )
    printer_id = printer_id if printer_id is not None else settings.printer_id
    if printer_id is not None and client is None:
        # An `ApiError`, so an activity that reaches it refuses once (#4312 review M6).
        raise ApiError(
            status.HTTP_500_INTERNAL_SERVER_ERROR,
            f"printer {printer_id}'s plate needs its model or a Bambuddy client",
        )
    if printer_id is None or client is None:
        # Nothing to resolve against, so do not spend a round trip finding out.
        return Target(
            _plate_for_model(None),
            nozzle_diameter,
            chosen,
            stats,
            flows,
            filament_map,
            part_settings,
            tower_on,
            plate_settings,
            no_sparse_layers,
            repair,
        )
    printer = next((row for row in await client.printers() if row.id == printer_id), None)
    model = printer.model if printer is not None else None
    return Target(
        _plate_for_model(model),
        nozzle_diameter,
        chosen,
        stats,
        flows,
        filament_map,
        part_settings,
        tower_on,
        plate_settings,
        no_sparse_layers,
        repair,
    )


def _plate_for_model(model: str | None) -> PlateGeometry:
    plate = plate_for(model)
    if model and plate is FALLBACK_PLATE:
        logger.info(
            "no plate geometry for this printer model; using the default plate",
            extra={"printer_model": model},
        )
    return plate


def _with_parts(payload: bytes, overrides: PartOverrides | None) -> bytes:
    """:func:`with_part_settings`, its refusal (a ``model_settings.config`` past its cap,
    not XML, or a part it could not write) a 422 (:data:`PART_SETTINGS_UNWRITABLE`),
    never a copy whose key names settings its bytes lack (#5628 review)."""
    try:
        return with_part_settings(payload, overrides)
    except PartSettingsUnwritableError:
        raise ApiError(status.HTTP_422_UNPROCESSABLE_CONTENT, PART_SETTINGS_UNWRITABLE) from None


def _with_plates(payload: bytes, settings: PlateOverrides | None) -> bytes:
    """:func:`with_plate_settings`, last, so the print's explicit override wins over the
    plate's own value and over ScadBuddy's pinned plate map (#6820, #3955). A file whose
    ``model_settings.config`` cannot be read or written keeps its plates: the slicer
    then still reads the override from the process file wherever no plate states it."""
    try:
        return with_plate_settings(payload, settings)
    except PartSettingsUnwritableError:
        logger.warning("the 3MF's plates could not take the print's settings")
        return payload


#: The problem ``type`` of a slice, a send, a quote or an export whose mesh repair could
#: not be run (#10219).
MESH_REPAIR_FAILED_PROBLEM = "https://scadbuddy.dev/problems/mesh-repair-failed"
#: Its ``reason``: the one `slicing/mesh_repair.py` `MESH_REPAIR_FAILED` names.
MESH_REPAIR_FAILED = "mesh_repair_failed"
#: How often :func:`laid_out_for` asks the repairer for one file when the failure is
#: worth another ask (`RepairUnavailableError.again`), and the pause between asks.
REPAIR_TRIES = 3
REPAIR_RETRY_PAUSE_S = 2.0


class MeshRepairNotRunError(ApiError):
    """The print asks for the mesh repair and the repair could not be run, so nothing
    was laid out, sliced or sent (#10219). One problem for every caller of
    :func:`laid_out_for`: it names the repair, the repairer's reason
    (``repair_detail``) and the way on. An activity that maps an `ApiError` records it
    as the run's or the operation's error and does not try again (`bambuddy/errors.py`
    `is_transient` is false for it): the next ask is the user's."""

    def __init__(self, reason: str) -> None:
        super().__init__(
            status.HTTP_503_SERVICE_UNAVAILABLE,
            f"The mesh repair failed, so the file was not sliced or sent: {reason}. "
            'Try again, or turn off "Repair the mesh" to use the file as it is.',
            type_=MESH_REPAIR_FAILED_PROBLEM,
            reason=MESH_REPAIR_FAILED,
            repair_detail=reason,
        )


def repair_reason(error: RepairUnavailableError) -> str:
    """Why the repair could not be run, in the repairer's words, as part of a sentence."""
    said = error.detail if isinstance(error, ApiError) else str(error)
    return said.strip().rstrip(".") or "the repair could not be run"


repair_pause: Callable[[float], Awaitable[None]] = asyncio.sleep
"""The wait between two asks of the repairer; a test puts its own in its place."""


async def _mended(payload: bytes) -> bytes:
    """``payload`` repaired where the process's repairs run. A failure worth another
    ask is asked again, at most :data:`REPAIR_TRIES` times; then, and for any other
    failure at once, `MeshRepairNotRunError`."""
    for tried in range(1, REPAIR_TRIES + 1):
        try:
            mended, report = await mesh_repaired(payload)
        except RepairUnavailableError as unavailable:
            if unavailable.again and tried < REPAIR_TRIES:
                logger.warning("the mesh repair is asked again: %s", repair_reason(unavailable))
                await repair_pause(REPAIR_RETRY_PAUSE_S)
                continue
            raise MeshRepairNotRunError(repair_reason(unavailable)) from None
        logger.info("mesh repair: %s", report.summary)
        return mended
    raise AssertionError("unreachable")  # pragma: no cover


#: The problem ``type`` of a slice, a send, a quote or an export of a file whose layout
#: raised (#10311): the file's fault (`LayoutFault`), or a failure of the layout itself.
LAYOUT_REFUSED_PROBLEM = "https://scadbuddy.dev/problems/layout-refused"
#: What stopped the layout; the problem's ``reason``.
LayoutFault = Literal[
    "layout_unreadable", "layout_unsupported", "layout_too_large", "layout_failed"
]
#: The exception classes a layout raises for a fault of the file, each by its module and
#: ``__qualname__`` (:func:`class_name`): the name is what crosses from a layout's child
#: process (`bambuddy/layout_child.py` `main`), and the module keeps a class of the same
#: name elsewhere (``re.error``, ``struct.error``) out. An exception is the fault of the
#: first of its classes, in its own resolution order, that is listed here; one with no
#: listed class is ``layout_failed``. ``ValueError`` and ``KeyError`` are what the 3MF
#: readers raise for content they refuse and for an entry the archive lacks.
#: `tests/test_layout_refusal.py` holds each class to its fault.
LAYOUT_FAULTS: dict[str, LayoutFault] = {
    "scadbuddy.render.bambu3mf.ArchiveTooLargeError": "layout_too_large",
    "scadbuddy.render.bambu3mf.TooManyTrianglesError": "layout_too_large",
    "scadbuddy.render.bambu3mf.PaintCodeTooLongError": "layout_too_large",
    "zipfile.LargeZipFile": "layout_too_large",
    "scadbuddy.render.geometry.NoSuchPlateError": "layout_unsupported",
    "scadbuddy.render.bambu3mf.PartSettingsUnwritableError": "layout_unsupported",
    "builtins.NotImplementedError": "layout_unsupported",
    "scadbuddy.render.geometry.Unreadable3MFError": "layout_unreadable",
    "xml.etree.ElementTree.ParseError": "layout_unreadable",
    "zipfile.BadZipFile": "layout_unreadable",
    # A damaged compressed entry.
    "zlib.error": "layout_unreadable",
    "builtins.UnicodeDecodeError": "layout_unreadable",
    "json.decoder.JSONDecodeError": "layout_unreadable",
    "builtins.EOFError": "layout_unreadable",
    "builtins.KeyError": "layout_unreadable",
    "builtins.ValueError": "layout_unreadable",
}


def class_name(kind: type) -> str:
    """``kind`` as :data:`LAYOUT_FAULTS` names a class: its module, then its ``__qualname__``."""
    return f"{kind.__module__}.{kind.__qualname__}"


#: The longest ``layout_detail``: the exception's class and text come from a file that is
#: not trusted.
LAYOUT_DETAIL_MAX = 300


class LayoutRefusedError(ApiError):
    """The layout of a file raised, so nothing was sliced or sent (#10311). One problem
    for every caller of :func:`laid_out_for` (the send, the native copy of a preview
    slice, a print's plan and an order's quote, the printer export), and for the print
    check's tower judgement: it names the fault (``reason``) and what the layout said
    (``layout_detail``), and no service. An activity that maps an `ApiError` records it
    and does not try again (`bambuddy/errors.py` `tried_again` is false for it): the
    next attempt would read the same file. A fault of the file is a 422;
    ``layout_failed`` is a 500, and ScadBuddy's logs hold its traceback."""

    def __init__(self, reason: LayoutFault, said: str) -> None:
        if reason == "layout_unreadable":
            code = status.HTTP_422_UNPROCESSABLE_CONTENT
            detail = (
                f"This file cannot be read, so it was not sliced or sent ({said}). It is"
                " damaged, or it is not a 3MF that ScadBuddy can read. Generate or export"
                " it again."
            )
        elif reason == "layout_too_large":
            code = status.HTTP_422_UNPROCESSABLE_CONTENT
            detail = (
                "This file is too large to lay out for the printer, so it was not sliced"
                f" or sent ({said})."
            )
        elif reason == "layout_unsupported":
            code = status.HTTP_422_UNPROCESSABLE_CONTENT
            detail = (
                "This file cannot be laid out for the printer, so it was not sliced or"
                f" sent ({said})."
            )
        else:
            code = status.HTTP_500_INTERNAL_SERVER_ERROR
            detail = (
                "ScadBuddy could not lay this file out for the printer, so it was not"
                f" sliced or sent ({said}). ScadBuddy's logs say what failed."
            )
        super().__init__(
            code, detail, type_=LAYOUT_REFUSED_PROBLEM, reason=reason, layout_detail=said
        )


def layout_refusal(kinds: Sequence[str], text: str) -> LayoutRefusedError:
    """The refusal for an exception of the layout whose classes are named ``kinds``
    (:func:`class_name`), its own first, and whose text is ``text``. What it says names
    the class without its module."""
    fault: LayoutFault = next(
        (LAYOUT_FAULTS[kind] for kind in kinds if kind in LAYOUT_FAULTS), "layout_failed"
    )
    named = kinds[0].rpartition(".")[2] if kinds else "Exception"
    said = " ".join(f"{named}: {text}".split())
    return LayoutRefusedError(fault, said[:LAYOUT_DETAIL_MAX].rstrip(" :"))


def refused_layout(error: Exception) -> LayoutRefusedError:
    """:func:`layout_refusal` for ``error``, an exception the layout raised here."""
    return layout_refusal([class_name(each) for each in type(error).__mro__], str(error))


#: The classes that :data:`LAYOUT_FAULTS` takes for the file's fault but that a mistake
#: of ScadBuddy's own code raises too.
OWN_CODE_KINDS = frozenset({class_name(ValueError), class_name(KeyError)})


def refusal_level(reason: str, kind: str) -> int:
    """The log level of a layout's refusal as ``reason`` of an exception whose own class
    is ``kind`` (:func:`class_name`), in a thread (:func:`_refusing`) or in a child
    process (`bambuddy/layout_child.py`): an error for ``layout_failed`` and for a bare
    ``ValueError`` or ``KeyError`` (no subclass), which may be a mistake of ScadBuddy's
    own code; a warning for any other fault of the file."""
    own = reason == "layout_failed" or kind in OWN_CODE_KINDS
    return logging.ERROR if own else logging.WARNING


def _refusing(layout: Callable[..., bytes], *args: object) -> bytes:
    """``layout(*args)``, its exception made the layout's refusal
    (:func:`refused_layout`). An `ApiError` is the layout's own refusal already, and a
    `MemoryError` is the caller's to say (`print_run.ReadOutOfMemoryError`). Each refusal
    is logged with its traceback: `LAYOUT_FAULTS` takes a ``ValueError`` or a ``KeyError``
    for the file's fault, and one that ScadBuddy's own code raised by mistake must still be
    traceable, so its level is :func:`refusal_level`'s."""
    try:
        return layout(*args)
    except (ApiError, MemoryError):
        raise
    except Exception as error:
        refusal = refused_layout(error)
        reason = refusal.extensions["reason"]
        logger.log(
            refusal_level(reason, class_name(type(error))),
            "a layout raised and is refused as %s",
            reason,
            exc_info=error,
        )
        raise refusal from error


class Layouts(Protocol):
    """Where a process runs its layouts when not in a thread of its own
    (:func:`use_layouts`)."""

    async def laid_out(self, payload: bytes, target: Target, mended: bytes | None) -> bytes:
        """:func:`_laid_out_for`, run outside the caller's process. It raises what
        :func:`laid_out_for` raises for a layout in a thread: an `ApiError` for the
        layout's own refusal and for its exception (`LayoutRefusedError`)."""
        ...


_LAYOUTS: Layouts | None = None


def use_layouts(layouts: Layouts | None) -> Layouts | None:
    """Run this process's layouts (:func:`laid_out_for`) where ``layouts`` says; ``None``
    runs them in a thread of this process again. What it replaces comes back, for the
    caller to restore. The print worker (#10237) and the API (#10249,
    `slicing/component.py`) set `bambuddy/layout_child.py` `ChildLayouts`, so their own
    processes never hold a layout's working memory."""
    global _LAYOUTS
    previous, _LAYOUTS = _LAYOUTS, layouts
    return previous


def layouts() -> Layouts | None:
    """Where this process runs its layouts (:func:`use_layouts`); ``None`` in a thread."""
    return _LAYOUTS


#: The most a 3MF may inflate to, by its own directory, and the most it may weigh, for
#: a check's layout of it to run in a thread of a process whose layouts are set
#: (:func:`checks_in_child`). A child process starts in about 3 s (its imports), which
#: every first check of a file would wait; a thread's layout of a small file takes
#: milliseconds, and the memory its arena keeps is in proportion to the file. Measured
#: in `docs/features/print-dialog-and-slicing.md`, "The API lays large files out in a
#: child process".
THREAD_LAYOUT_INFLATED = 4 * 1024 * 1024
THREAD_LAYOUT_BYTES = 1024 * 1024


def checks_in_child(payload: bytes) -> bool:
    """Whether a check's layout of ``payload`` (the tower check's, plate fit's: a
    :class:`Target` with no colours, so no cover is drawn) runs where the process's
    layouts run (:func:`use_layouts`): with layouts set, any file but a small one
    (:data:`THREAD_LAYOUT_INFLATED`, :data:`THREAD_LAYOUT_BYTES`). The inflated size
    is what the archive's directory states, which reads no entry; a file that cannot
    be read as an archive is not small. Blocking only for the directory's read."""
    if _LAYOUTS is None:
        return False
    if len(payload) > THREAD_LAYOUT_BYTES:
        return True
    try:
        with zipfile.ZipFile(io.BytesIO(payload)) as archive:
            inflated = sum(entry.file_size for entry in archive.infolist())
    except (zipfile.BadZipFile, ValueError):
        return True
    return inflated > THREAD_LAYOUT_INFLATED


async def laid_out_for(
    payload: bytes, target: Target, layout: Callable[..., bytes] | None = None
) -> bytes:
    """:func:`_laid_out_for` (or the caller's own name for it, ``layout``) off the event
    loop. A repair the target asks for runs first
    where the process's repairs run (`render/repair.py` `repairer`, #10190: the render
    worker, on a deployment), and its file goes to the layout; with no such place the
    layout's thread runs it. A repair that cannot be run is `MeshRepairNotRunError`
    (#10219), for the send, the native copy and the printer export alike, and an
    exception of the layout is `LayoutRefusedError` (#10311). With the
    process's layouts set (:func:`use_layouts`, #10237) the layout runs there, always as
    :func:`_laid_out_for`: another ``layout`` is a `TypeError` there."""
    mended = await _repaired_first(payload, target)
    layouts = _LAYOUTS
    if layouts is not None:
        if layout is not None and layout is not _laid_out_for:
            # Said rather than dropped: the process's layouts run `_laid_out_for` only.
            raise TypeError("a process with its layouts set runs no layout of the caller's own")
        return await layouts.laid_out(payload, target, mended)
    layout = layout or _laid_out_for
    if mended is None:
        return await asyncio.to_thread(_refusing, layout, payload, target)
    return await asyncio.to_thread(_refusing, layout, payload, target, mended)


async def _repaired_first(payload: bytes, target: Target) -> bytes | None:
    """The repaired file of ``payload`` from the process's repairer (:func:`_mended`),
    when ``target`` asks for the repair and the file is one the repair takes; else
    ``None``."""
    if (
        target.repair
        and repairer() is not None
        and await asyncio.to_thread(layout_of, payload) == "scadbuddy"
    ):
        return await _mended(payload)
    return None


def _laid_out_for(payload: bytes, target: Target, mended: bytes | None = None) -> bytes:
    """Lay the 3MF out for ``target`` as whoever laid it out allows (:func:`layout_of`),
    the same for a render and a library file (#1752).

    ScadBuddy's own is re-placed, refusing here rather than at the slicer: it was
    written at render time, when no printer was chosen, so the plate it carries is the
    fallback. Moving it now is what puts the object — and the prime tower a
    multi-colour print needs — where every extruder can reach them. An author's file
    keeps every plate it lays out and its scale. Each plate's objects move as one group,
    as Bambu Studio adapts a project made for another printer: centred where every
    extruder reaches when the file's bed is another size, else only when not every
    extruder reaches them, and never when they do not fit there
    (:func:`objects_within_reach`, #6820). Its towers then move as
    :func:`towers_within_reach` says. The nozzles and colours are
    stated (:func:`state_nozzles`), and its covers redrawn in those colours
    (:func:`_recoloured_covers`, #6170). ScadBuddy's own file has its parts repaired
    first when the print asks (:attr:`Target.repair`, #10166); an author's file never
    has; ``mended`` is that repair's file when the caller ran it already
    (:func:`laid_out_for`). Either way each painted filament is named on a part
    that prints nothing (:func:`hint_painted_slots`, #4013). Anything else comes back
    unchanged, and so takes no settings per part: a ``target`` with some is refused
    (422, :data:`PART_SETTINGS_AS_IS`), as the run refuses it first
    (``print_run.part_settings_refusal``), so no copy's key names settings its bytes
    lack. Otherwise the print's settings per part (#5571) are written into whatever
    the file's own layout came to (:func:`with_part_settings`), and last the print's
    overrides over each plate's own value of the same key (:func:`_with_plates`, #6820).
    """
    layout = layout_of(payload)
    if layout == "as_is":
        if target.part_settings:
            raise ApiError(status.HTTP_422_UNPROCESSABLE_CONTENT, PART_SETTINGS_AS_IS)
        return payload
    colours = _colours_for(payload, target.colours)
    if layout == "author":
        try:
            laid = hint_painted_slots(
                towers_within_reach(
                    objects_within_reach(
                        _recoloured_covers(
                            state_nozzles(
                                payload,
                                nozzle_stats=target.nozzle_stats,
                                nozzle_volume_type=target.nozzle_volume_type,
                                filament_colour=colours,
                                filament_map=target.filament_map,
                            ),
                            colours,
                        ),
                        target.plate,
                    ),
                    target.plate,
                    no_sparse_layers=target.no_sparse_layers,
                )
            )
        except ArchiveTooLargeError:
            # layout_of has bounded it already, so this is a defence in depth: the file
            # prints as it is.
            logger.warning("the 3MF inflates past the cap; printing it as it is")
            laid = payload
        # Outside the guard: a copy keyed with its part settings always carries them.
        return _with_plates(_with_parts(laid, target.part_settings), target.plate_settings)
    if target.repair:
        # Before the replate, which places each object by its new lowest point. The
        # print check's run of the same file is used again (`repaired_3mf`).
        if mended is not None:
            payload = mended
        else:
            payload, repaired = repaired_3mf(payload)
            logger.info("mesh repair: %s", repaired.summary)
    try:
        payload = replate_3mf(
            payload,
            target.plate,
            nozzle_diameter=target.nozzle_diameter,
            nozzle_stats=target.nozzle_stats,
            nozzle_volume_type=target.nozzle_volume_type,
            filament_map=target.filament_map,
            tower_on=target.tower_on,
            no_sparse_layers=target.no_sparse_layers,
        )
    except PlateFitError as error:
        raise ApiError(status.HTTP_409_CONFLICT, str(error), type_=PLATE_FIT_PROBLEM) from error
    # In the spools' colours, so the plate thumbnail Bambuddy shows is the print (#476).
    payload = recolour_3mf(payload, colours) if colours is not None else payload
    # An arranged file keeps its painting (#2070), which Bambuddy misreads (#4013).
    # Outside the ArchiveTooLargeError guard on purpose: that error is a ValueError,
    # which hint_painted_slots answers with the payload unchanged.
    return _with_plates(
        _with_parts(hint_painted_slots(payload), target.part_settings), target.plate_settings
    )


#: The most triangles an author's file may hold, every covered plate's together, for its
#: covers to be redrawn (:func:`_recoloured_covers`). The file is untrusted and the read
#: budget's default sets no triangle limit (``read_max_triangles`` 0), so this bounds the
#: parse and the rasteriser on its own, at the library's mesh cap
#: (:data:`~scadbuddy.library.meshes.MAX_MESH_TRIANGLES`). A file past it keeps its
#: covers and still prints. The prod file of #6170 holds 24,540.
COVER_MAX_TRIANGLES = MAX_MESH_TRIANGLES


def _recoloured_covers(payload: bytes, colours: Sequence[str] | None) -> bytes:
    """An author's file with its covers redrawn in ``colours`` (:func:`recolour_3mf`):
    the slicer keeps the covers it is handed, so the author's colours would become the
    sliced file's plate image, Bambuddy's job cover (#6170). The plates are read as a
    library file's preview reads them (:func:`read_plates_parts`: build items, multi-part
    objects, object-level extruders), all of them within one read budget of
    :data:`COVER_MAX_TRIANGLES`. The covers are cosmetic, so any failure keeps the
    author's and the print goes on: a file that does not read back (still the author's,
    :func:`layout_of`), one past the budget
    (:class:`~scadbuddy.render.objects3mf.OverBudgetError`), or geometry the rasteriser
    cannot draw."""
    if colours is None:
        return payload
    budget = ReadBudget(max_triangles=COVER_MAX_TRIANGLES)

    def read_plates(archive: BinaryIO, plates: Sequence[int]) -> dict[int, list[ColourPart]]:
        return read_plates_parts(archive, plates, budget)

    try:
        return recolour_3mf(payload, colours, read_plates=read_plates)
    except Exception as error:  # the covers are cosmetic; the print goes on
        logger.warning(
            "the 3MF's covers could not be redrawn in the spools' colours",
            extra={"error": type(error).__name__, "detail": str(error)},
        )
        return payload


def _source_bed(settings: dict[str, object]) -> tuple[float, float] | None:
    """The bed the file was laid out on, from its ``printable_area`` (``["0x0",
    "180x0", ...]``): what its plates' origins are spaced by."""
    area = settings.get("printable_area")
    if not isinstance(area, list) or not area:
        return None
    try:
        points = [tuple(float(v) for v in str(point).split("x")) for point in area]
    except ValueError:
        return None
    if any(len(point) != 2 for point in points):
        return None
    return (max(x for x, _ in points), max(y for _, y in points))


def _tower_value(value: float) -> str:
    text = f"{value:.3f}".rstrip("0").rstrip(".")
    return "0" if text in ("", "-0") else text


def written_spot(
    spot: tuple[float, float],
    plate: PlateGeometry,
    height: float,
    tower: TowerSettings,
    objects: Rect,
) -> tuple[float, float] | None:
    """``spot`` (a :func:`tower_beside` corner for ``tower``) as :func:`_tower_value`
    writes it: the nearest thousandths on each axis that still reach
    (:func:`tower_reaches`) and stay clear of ``objects`` (:func:`_tower_on`), nearest
    first; ``None`` when none does. Rounding to the nearest alone can move a tower that
    :func:`tower_beside` put flush with the "No sparse layers" keep-out up to 0.0005 mm
    into it (#9441)."""
    footprint = tower_footprint(plate, height, tower)

    def near(value: float) -> list[float]:
        nearest = float(_tower_value(value))
        return [float(_tower_value(nearest + step)) for step in (0.0, -0.001, 0.001)]

    spots = sorted(
        ((x, y) for x in near(spot[0]) for y in near(spot[1])),
        key=lambda c: math.hypot(c[0] - spot[0], c[1] - spot[1]),
    )
    for candidate in spots:
        if tower_reaches(candidate, plate, height, tower) and not _tower_on(
            candidate, footprint, objects
        ):
            return candidate
    return None


def _tower_on(corner: tuple[float, float], tower: TowerFootprint, objects: Rect) -> bool:
    """Whether ``tower`` (:func:`tower_footprint`, brim included) at ``wipe_tower_x``/``_y``
    ``corner`` overlaps ``objects`` (#3770), or stands inside its "No sparse layers"
    keep-out of them (#6735, :func:`in_keep_out`) or their rod band (:func:`in_rod_band`):
    what the slicer refuses.

    The test uses ``keep_out``, not ``TowerFootprint.clearance``, on purpose (#6757). An
    author's tower moves only when the slicer refuses it, so a tower 0 to
    ``TOWER_CLEARANCE`` mm from its objects stays. When the tower moves,
    :func:`tower_beside` keeps ``clearance``, ScadBuddy's own margin for a place it
    picks. The tower is its :meth:`~scadbuddy.render.plate.TowerFootprint.hull`, side
    scrape included (#8327)."""
    hull = tower.hull(corner)
    return (
        hull.overlaps(objects)
        or in_keep_out(hull, objects, tower.keep_out)
        or in_rod_band(hull, objects, tower.rod_gap)
    )


def file_tower(settings: dict[str, object]) -> TowerSettings:
    """The tower an author's file asks for (#6735): every filament it lists (the largest;
    ``towers_within_reach``, ``tower_check.judge_towers`` and plate fit put a plate's own
    count from ``plate_filaments`` in its place wherever they can read it), its
    ``prime_tower_rib_wall`` (on unless
    it states ``"0"``) and ``prime_tower_width``, with "No sparse layers" off.

    These are the file's own keys. A native slice loads the process preset with
    ``--load-settings``, and the preset's keys replace the file's (#6757). So the tower
    the slice builds can differ from the one judged here: the print's prime tower
    choice and its process overrides set the keys the slicer uses. The file's own
    ``wipe_tower_no_sparse_layers`` is never read: every BBL process preset states
    ``"0"`` over it (``prime_tower.no_sparse_asked``)."""
    colours = settings.get("filament_colour")
    filaments = len(colours) if isinstance(colours, list) and colours else 2
    try:
        width = float(str(stated_value(settings, "prime_tower_width") or PRIME_TOWER_SIDE))
    except ValueError:
        width = PRIME_TOWER_SIDE
    if not (math.isfinite(width) and width > 0):
        # The file is untrusted: "0", a negative or "nan" is read as no width stated.
        width = PRIME_TOWER_SIDE
    return TowerSettings(
        filaments=filaments,
        rib_wall=stated_value(settings, "prime_tower_rib_wall") != "0",
        width=width,
    )


def plate_filaments(payload: bytes) -> dict[int, int]:
    """How many filaments each plate of ``payload`` prints with, by plate index, for the
    plates where that can be read (:func:`~scadbuddy.bambuddy.filaments3mf.read_filaments`
    ``plate_slots``: each part's extruder, or its object's, its wall, sparse infill and
    solid infill filaments, and the support filaments).
    Bambu Studio sizes a plate's prime tower by that plate's own filaments
    (``Print::extruders`` in ``Print::validate`` and ``estimated_wipe_tower_footprint``,
    ``src/libslic3r/Print.cpp`` at v02.09.02.62), as Arrange and ``write_plates_3mf`` do
    (#8237). A plate missing here (a painted part, layer ranges, a file this cannot read)
    is judged with every filament the file lists (:func:`file_tower`)."""
    try:
        slots = filaments_of(payload).plate_slots
    except UnreadableFilamentsError:
        return {}
    return {index: len(used) for index, used in (slots or {}).items() if used}


def _inside(low: float, high: float, start: float, end: float) -> float | None:
    """The least shift that brings ``low``..``high`` inside ``start``..``end``, or
    ``None`` when it is wider."""
    if high - low > end - start:
        return None
    if low < start:
        return start - low
    if high > end:
        return end - high
    return 0.0


#: Bambu Studio's tolerance for "the plate size is unchanged", in millimetres
#: (:data:`ADAPT_SETTINGS_SOURCE`, ``plate_size_eps``).
SAME_BED_MM = 0.1

#: Bambu Studio's rule for a project opened on another printer ("Adapt Settings"):
#: ``Plater::priv::update_objects_position_when_select_preset`` at master 8e524a3.
ADAPT_SETTINGS_SOURCE = (
    "https://github.com/bambulab/BambuStudio/blob/8e524a39d4c4cd0541801c1c46d2f77debb0bf1d"
    "/src/slic3r/GUI/Plater.cpp#L20417"
)


def objects_within_reach(payload: bytes, plate: PlateGeometry) -> bytes:
    """``payload`` with each plate's objects moved, as one group, where every extruder
    of ``plate`` reaches (``PlateGeometry.usable``), as Bambu Studio adapts a project
    made for another printer (:data:`ADAPT_SETTINGS_SOURCE`, #6820). The move is a
    translation only: no rotation, no scale, and the objects keep their places relative
    to each other. Only that plate's build items move
    (:func:`~scadbuddy.render.objects3mf.plates_moved`), and every other entry keeps its
    bytes.

    - The file's bed (:func:`_source_bed`) differs from ``plate.size`` by more than
      :data:`SAME_BED_MM`: each plate's box is centred on ``usable``'s centre, whether
      or not it was in reach. Bambu Studio centres the plate's content on the new
      plate's centre; here the centre is that of the area every extruder reaches, which
      is the bed on a single-extruder printer.
    - The beds are the same size: the author placed the objects for this bed, so only a
      box outside ``usable`` moves, by the smallest shift that brings it inside.
    - A box wider or deeper than ``usable`` keeps its place. Bambu Studio re-arranges
      such content (its ``reschedule_set``, an ArrangeJob); ScadBuddy does not yet, and
      the slicer says why it fails.

    The prime tower is not moved here. :func:`towers_within_reach` then judges it on the
    moved boxes, where Bambu Studio moves it with the content.

    The measurement behind it: library copy 1000001621 put its spool at x 0..180 on an
    A1 mini, and an H2C's right nozzle reaches only x 25..330, so the slicer moved the
    filament to the left nozzle, which had none: "Found G-code in unprintable area",
    T65535. The same file with the plate's objects at x 75..255 sliced on the right
    nozzle (measured 2026-11-20 with the prod slicer pod's BambuStudio 02.08.02.61).

    The ``<assemble_item>`` transforms in ``model_settings.config`` are not changed:
    they place the objects in Bambu Studio's assembly view, not on a plate. A file that
    cannot be read within the read budget, or one sent with no printer chosen, keeps its
    placement. The objects are read as :func:`towers_within_reach` reads them, less
    their plate's origin on the file's own bed."""
    if plate.model is None:
        return payload  # no printer chosen: nothing to judge the objects against
    try:
        with zipfile.ZipFile(io.BytesIO(payload)) as archive:
            settings = read_project_settings(archive)
    except (KeyError, ValueError, zipfile.BadZipFile):
        return payload  # unreadable or past the cap (#6792): the slicer says why
    if not isinstance(settings, dict):
        return payload
    bed = _source_bed(settings)
    if bed is None:
        return payload
    try:
        read = plate_boxes(payload)
    except UnreadableObjectsError:
        return payload
    source = PlateGeometry(
        model=None, size=bed, usable=Rect(0, 0, *bed), exclusions=(), extruders=1, height=0
    )
    usable = plate.usable
    same_bed = (
        abs(bed[0] - plate.size[0]) <= SAME_BED_MM and abs(bed[1] - plate.size[1]) <= SAME_BED_MM
    )
    moves: dict[int, tuple[float, float]] = {}
    for index, (low, high) in read.boxes.items():
        if index > read.count:
            continue
        ox, oy = plate_origin(index, read.count, source)
        box = Rect(float(low[0] - ox), float(low[1] - oy), float(high[0] - ox), float(high[1] - oy))
        dx = _inside(box.min_x, box.max_x, usable.min_x, usable.max_x)
        dy = _inside(box.min_y, box.max_y, usable.min_y, usable.max_y)
        if dx is None or dy is None:
            continue  # it does not fit: Bambu Studio re-arranges it, ScadBuddy not yet
        if not same_bed:
            dx = usable.centre[0] - box.centre[0]
            dy = usable.centre[1] - box.centre[1]
        if dx == 0 and dy == 0:
            continue
        moves[index] = (dx, dy)
    if not moves:
        return payload
    try:
        name, model = plates_moved(payload, moves)
    except UnreadableObjectsError:
        return payload
    logger.info(
        "moved the file's objects where every extruder reaches",
        extra={"printer_model": plate.model, "plates": sorted(moves)},
    )
    return rezipped(payload, {name: model})


def towers_within_reach(
    payload: bytes, plate: PlateGeometry, *, no_sparse_layers: bool = False
) -> bytes:
    """``payload`` with each plate's prime tower that ``plate``'s extruders cannot all
    reach, or that stands on that plate's objects or inside their "No sparse layers"
    keep-out, moved beside those objects by #105's rule (:func:`tower_beside`), else
    unchanged (#4014, #3770). Each tower is the one the slicer builds for its plate's
    height and filaments (:func:`plate_filaments`) and the file's settings
    (:func:`tower_footprint`, :func:`file_tower`, #6735), with the brim it draws (#5545),
    and with the keep-out and rod band of "No sparse layers" when the print asks for it
    (``no_sparse_layers``, :attr:`Target.no_sparse_layers`).

    An author's file keeps the tower where its printer put it: library file 2440, laid
    out on an A1 mini, has it at x 15, and an H2C's second extruder reaches nothing
    below x 25, so every slice failed with "Found G-code in unprintable area". A tower
    whose square, brim included, overlaps its plate's objects' box makes the slicer
    report "Object conflicts were detected" (#3770, Knitted Cat). Only such a tower
    moves; a plate whose objects cannot be read, or that leaves no room, keeps its own,
    and the slicer says why. When no spot keeps the "No sparse layers" keep-out the print
    asks for, a tower that the slicer refuses whatever that option says still moves
    clear of the objects. A tower is judged even where the file seems to print none
    (``enable_prime_tower`` ``"0"``, or one filament; claude-review on #6691): the print
    dialog's choice (#3628) can turn the tower on at slice time, and a smooth timelapse
    makes one for a single filament (``h2c-plate-layout`` skill), and the send knows
    neither. Moving a tower that never prints changes only its settings. The objects are read
    where the file places them, less their plate's origin on the file's own bed. The box
    is the plate's objects' together, so a tower an author put in a gap between objects
    also moves, to a place clear of them all."""
    if plate.model is None:
        return payload  # no printer chosen: nothing to judge a tower against
    try:
        with zipfile.ZipFile(io.BytesIO(payload)) as archive:
            settings = read_project_settings(archive)
    except (KeyError, ValueError, zipfile.BadZipFile):
        return payload  # unreadable or past the cap (#6792): the slicer says why
    if not isinstance(settings, dict):
        return payload
    xs, ys = settings.get("wipe_tower_x"), settings.get("wipe_tower_y")
    bed = _source_bed(settings)
    if not isinstance(xs, list) or not isinstance(ys, list) or len(xs) != len(ys) or bed is None:
        return payload
    try:
        towers = [(float(x), float(y)) for x, y in zip(xs, ys, strict=True)]
    except ValueError:
        return payload
    stated = dataclasses.replace(file_tower(settings), no_sparse_layers=no_sparse_layers)
    try:
        # Read within the read budget, model settings included: a library file is
        # untrusted, and one this cannot read keeps its towers (claude-review on #4057).
        read = plate_boxes(payload)
    except UnreadableObjectsError:
        return payload
    boxes, count = read.boxes, read.count
    filaments = plate_filaments(payload)
    source = PlateGeometry(
        model=None, size=bed, usable=Rect(0, 0, *bed), exclusions=(), extruders=1, height=0
    )
    moved = list(towers)
    for index, tower in enumerate(towers, start=1):
        if index > count or index not in boxes:
            continue
        asked = dataclasses.replace(stated, filaments=filaments.get(index, stated.filaments))
        low, high = boxes[index]
        height = float(high[2] - low[2])
        ox, oy = plate_origin(index, count, source)
        objects = Rect(
            float(low[0] - ox), float(low[1] - oy), float(high[0] - ox), float(high[1] - oy)
        )
        reaches = tower_reaches(tower, plate, height, asked)
        footprint = tower_footprint(plate, height, asked)
        if reaches and not _tower_on(tower, footprint, objects):
            continue
        placed = asked
        corner = tower_beside(objects, plate, height, placed)
        bare = dataclasses.replace(footprint, keep_out=0.0, rod_gap=0.0)
        if (
            corner is None
            and asked.no_sparse_layers
            and (not reaches or _tower_on(tower, bare, objects))
        ):
            # No spot keeps the "No sparse layers" keep-out the print asks for, and this
            # tower fails whatever that option says. A spot clear of the objects leaves
            # only the option's refusal, which the print check names.
            placed = dataclasses.replace(asked, no_sparse_layers=False)
            corner = tower_beside(objects, plate, height, placed)
        # A corner with no rounding that passes keeps the tower where it was, as the
        # print check (`tower_check._free_spot`) offers no move for it (#9911).
        spot = None if corner is None else written_spot(corner, plate, height, placed, objects)
        if spot is not None:
            moved[index - 1] = spot
    if moved == towers:
        return payload
    settings["wipe_tower_x"] = [_tower_value(x) for x, _ in moved]
    settings["wipe_tower_y"] = [_tower_value(y) for _, y in moved]
    logger.info(
        "moved the file's prime tower where every extruder reaches, clear of its objects",
        extra={"printer_model": plate.model, "towers": len(moved)},
    )
    return rezipped(
        payload, {PROJECT_SETTINGS_NAME: (json.dumps(settings, indent=4) + "\n").encode()}
    )


def nozzles_stated(payload: bytes) -> bool:
    """Whether :func:`_laid_out_for` states the nozzle side (#834) and each side's
    flow (#484) in ``payload``: anything but a file laid out ``as_is``, which the slicer
    slices as Standard (``extruders.high_flow_warnings``)."""
    return layout_of(payload) != "as_is"


def _colours_for(payload: bytes, chosen: Sequence[str] | None) -> list[str] | None:
    """``chosen``, with the file's own colour where one is unknown (``""``: a library
    file whose filament Bambuddy read no colour for), or ``None`` to leave the file's
    colours: none chosen, or not one per filament of the file. Only for a file
    :func:`layout_of` has bounded."""
    if chosen is None:
        return None
    with zipfile.ZipFile(io.BytesIO(payload)) as archive:
        current = read_project_settings(archive).get("filament_colour") or []
    if len(current) != len(chosen):
        logger.warning(
            "the spools chosen are not one per filament of the 3MF; keeping its colours",
            extra={"filaments": len(current), "chosen": len(chosen)},
        )
        return None
    return [colour or own for colour, own in zip(chosen, current, strict=True)]


def is_inbox(folder_id: int | None, settings: StoredSettings) -> bool:
    """Whether ``folder_id`` is the inbox: the folder from Settings, where a send with no
    project lands (``None``, the library root, when Settings names none).

    The only folder ScadBuddy ever deletes from (#316). Every other folder a copy is in
    is a project's, and the file there is the user's record of what that project
    printed.
    """
    return folder_id == settings.library_folder_id


class CopyFound(NamedTuple):
    """A recorded copy Bambuddy still has (:func:`_still_there`)."""

    #: ``None`` when the check failed in a way that does not say the copy is gone, so
    #: its name is unknown (#863).
    filename: str | None


class EnsuredCopy(NamedTuple):
    """A copy :func:`ensure_copy` found or made."""

    library_file_id: int
    filename: str
    #: Uploaded by this call, rather than a recorded copy reused.
    created: bool


async def project_filename(
    uploads: BambuddyUploadStore,
    key: str,
    folder_id: int,
    listed: Sequence[LibraryFile | LibraryListRow] | None,
    stem: str,
    target: Target,
) -> str:
    """``<stem>.3mf``, made unique among ``listed``, the files already in ``folder_id``
    (#317).

    When the copies recorded under ``key`` already have one in the folder — laid out for
    another printer model, or it would have been reused — the new one is named after
    its model (``Name sign — Reagan (H2D).3mf``) so the two are told apart. Anything
    else that collides is numbered from 2.

    A listing that failed (``None``: a timeout, a 5xx, a body that is not a list) leaves
    the name unchecked rather than failing the print: naming is never worth the print.
    """
    if listed is None:
        return f"{stem}.3mf"
    taken = {row.filename.casefold() for row in listed}
    candidates = [f"{stem}.3mf"]
    ours = any(copy.folder_id == folder_id for copy in await uploads.for_output(key))
    if ours and target.plate.model:
        # The profile names the vendor too ("Bambu Lab H2D"); the model is what differs.
        candidates.append(f"{stem} ({target.plate.model.removeprefix('Bambu Lab ')}).3mf")
    for candidate in candidates:
        if candidate.casefold() not in taken:
            return candidate
    number = 2
    while f"{stem} ({number}).3mf".casefold() in taken:
        number += 1
    return f"{stem} ({number}).3mf"


async def upload_copy(
    client: BambuddyClient,
    uploads: BambuddyUploadStore,
    printable: Printable,
    settings: StoredSettings,
    *,
    target: Target | None = None,
    folder_id: int | None = None,
    stem: str | None = None,
    lease: CopyLease | None = None,
) -> tuple[int, str, bool]:
    """Upload a new copy of the 3MF, laid out for ``target``, into ``folder_id`` (the
    inbox when ``None``); returns its library file id, its file name, and whether it was
    uploaded (rather than an identical one taken, #2476).

    In a project's folder, ``stem`` names the file (:func:`project_filename`, #317): for
    an output, the template and the params that differ from its defaults, made unique in
    the folder. The inbox keeps :attr:`Printable.inbox_name`.

    A folder carries ``project_id``, so the folder is what files the copy under a
    project (#79) and puts it on Bambuddy's project page.

    In the inbox the new copy *supersedes* every other copy of its version already there
    (:func:`of_version`), so the inbox holds one copy per output (or library file) and
    version rather than one per printer it was ever aimed at. In a project's folder it
    supersedes only this output's copies of its version nothing was printed from
    (:func:`_supersede_unprinted`, #2476); a copy the project printed from
    is never deleted, even when this upload is for another printer (#316). A project
    folder that already holds the same 3MF for the same target, filed by an identical
    output, gets nothing new (:func:`_same_content`).

    The order matters. The plate fit is decided before anything touches Bambuddy, so a
    model that cannot be laid out refuses with every copy intact. The upload comes
    before the deletes, so there is never a moment with no copy at all. A delete that
    404s was done for us; one that fails otherwise is logged and the copy *stays
    recorded* — the send itself succeeded, and forgetting the id would strand the file
    in Bambuddy with nothing pointing at it. It is tried again the next time an upload
    supersedes it.

    A file an earlier attempt uploaded and never recorded is taken instead of a second
    upload (:func:`_left_unrecorded`, #1145, #1127), so a retried send or print leaves
    no duplicate in the folder.
    """
    target = target if target is not None else await target_for(client, settings)
    # Traced (#2720): the read and the layout were a ~20 s gap with no span in Tempo.
    with span("upload.fetch", attributes={"scadbuddy.subject": printable.key}):
        fetched = await printable.fetch()
    # Re-plating is mesh work that took ~23 s on a big output, on the event loop every
    # other request shares (#2354).
    with span("upload.layout", attributes={"scadbuddy.subject": printable.key}):
        payload = await laid_out_for(fetched, target)
    folder = folder_id if folder_id is not None else settings.library_folder_id
    project_stem = (
        stem if stem is not None and folder is not None and not is_inbox(folder, settings) else None
    )

    target_key = versioned(_hinted(target.key, len(printable.colours)), printable.version)
    content = (
        await asyncio.to_thread(content_key, payload)
        if project_stem is not None and folder is not None
        else None
    )
    if content is not None:
        same = await _same_content(
            client, uploads, printable.key, folder, target_key, content, lease
        )
        if same is not None:
            return same.id, same.filename, False
    listed = await folder_listing(client, folder)
    uploaded = await _left_unrecorded(
        client, uploads, listed, payload, project_stem, printable.inbox_name, printable.origin_id
    )
    if uploaded is None:
        filename = (
            await project_filename(uploads, printable.key, folder, listed, project_stem, target)
            if project_stem is not None and folder is not None
            else printable.inbox_name
        )
        # A project's folder `folder_for` made moments ago may not be committed yet
        # (#2263): the upload waits for it rather than failing the file.
        uploaded = await upload_into(client, filename, payload, folder_id=folder)
    await uploads.record(
        printable.key,
        LibraryCopy(id=uploaded.id, folder_id=folder, target_key=target_key, content_key=content),
        lease,
    )
    if is_inbox(folder, settings):
        for copy in await uploads.for_output(printable.key):
            if (
                copy.id == uploaded.id
                or copy.folder_id != folder
                or not of_version(copy.target_key, printable.version)
            ):
                continue
            await _delete_copy(client, uploads, printable.key, copy.id, strict=False)
        return uploaded.id, uploaded.filename, True
    filename = await _supersede_unprinted(
        client, uploads, printable.key, folder, uploaded, version=printable.version
    )
    return uploaded.id, filename, True


async def _same_content(
    client: BambuddyClient,
    uploads: BambuddyUploadStore,
    key: str,
    folder: int | None,
    target_key: str,
    content: str,
    lease: CopyLease | None,
) -> LibraryFile | None:
    """A copy another output put in ``folder`` for the same target, holding the same
    3MF but for the stamp naming the output (#2476): an identical re-Generate files
    nothing new, and the copy is recorded under ``key`` too. ``None`` when there is
    none Bambuddy still has."""
    for owner, copy in await uploads.same_content(folder, target_key, content):
        try:
            found = await client.library_file(copy.id)
        except ApiError as error:
            if error.status != status.HTTP_404_NOT_FOUND:
                # Not worth failing a print or a filing over: a new copy is uploaded.
                logger.warning(
                    "could not check an identical project copy; uploading another",
                    extra={"library_file_id": copy.id, "status": error.status},
                )
                return None
            await uploads.forget(owner, copy.id)
            continue
        if owner != key:
            await uploads.record(key, copy, lease)
        return found
    return None


async def _supersede_unprinted(
    client: BambuddyClient,
    uploads: BambuddyUploadStore,
    key: str,
    folder: int | None,
    uploaded: LibraryFile,
    *,
    version: str | None,
) -> str:
    """Replace ``key``'s other copies of ``version`` in the project's ``folder`` that
    nothing printed from with ``uploaded`` (#2476); its file name, which takes theirs.
    A held copy and a live copy are never superseded for each other (:func:`of_version`).

    Generate files a copy laid out for its best guess at the printer; a print on another
    printer or nozzle then adds its own. Rather than leave both (and a third, its slice)
    with no way to tell which printed, the guess makes way: it is deleted (into
    Bambuddy's trash), and the print's copy takes its name and its "Edit in ScadBuddy"
    note. A copy anything was sliced from, or that another output shares, stays.
    """
    unprinted = [
        copy
        for copy in await uploads.for_output(key)
        if copy.folder_id == folder
        and copy.id != uploaded.id
        and not copy.sliced
        and of_version(copy.target_key, version)
    ]
    shared = await uploads.shared([copy.id for copy in unprinted], key)
    filename = uploaded.filename
    notes = uploaded.notes
    for copy in unprinted:
        if copy.id in shared:
            continue
        try:
            old = await client.library_file(copy.id)
        except ApiError as error:
            if error.status == status.HTTP_404_NOT_FOUND:
                await uploads.forget(key, copy.id)
                continue
            logger.warning(
                "could not read a project copy to replace; it stays",
                extra={"library_file_id": copy.id, "status": error.status},
            )
            continue
        if not await _delete_copy(client, uploads, key, copy.id, strict=False):
            continue
        if filename == uploaded.filename and old.filename != filename:
            try:
                filename = (await client.rename_library_file(uploaded.id, old.filename)).filename
            except ApiError as error:
                logger.warning(
                    "could not give a print's copy the name of the one it replaced",
                    extra={"library_file_id": uploaded.id, "status": error.status},
                )
        if old.notes and not notes:
            try:
                notes = (await client.annotate_library_file(uploaded.id, old.notes)).notes
            except ApiError as error:
                logger.warning(
                    "could not carry the replaced copy's note over",
                    extra={"library_file_id": uploaded.id, "status": error.status},
                )
    return filename


async def folder_listing(
    client: BambuddyClient, folder: int | None
) -> list[LibraryFile] | list[LibraryListRow] | None:
    """The files directly in ``folder`` (the library root for ``None``), read once per
    upload for :func:`_left_unrecorded` and :func:`project_filename`. ``None`` when the
    read fails: the upload goes on without either check."""
    try:
        if folder is not None:
            return await client.library_files(folder)
        rows = await client.library_listing(folder_id=None)
    except (ApiError, ValueError) as error:
        logger.warning(
            "could not list the folder; uploading without checking it",
            extra={"folder_id": folder, "error": str(error)},
        )
        return None
    return [row for row in rows if row.folder_id is None]


async def _left_unrecorded(
    client: BambuddyClient,
    uploads: BambuddyUploadStore,
    listed: Sequence[LibraryFile | LibraryListRow] | None,
    payload: bytes,
    project_stem: str | None,
    inbox_name: str,
    origin_id: int | None = None,
) -> LibraryFile | None:
    """The file an earlier attempt uploaded into the folder ``listed`` lists and died
    before recording, or ``None`` (#1145, #1127).

    An attempt can die after Bambuddy stored the upload and before :func:`upload_copy`
    recorded it: a timeout, a lost worker. Its retry finds no recorded copy and would
    upload a duplicate. So the folder's files are searched first, for one nothing
    records as a copy and that is not ``origin_id``, the library file being printed,
    named as this upload would be (``inbox_name``, or in a project's folder a
    name made from ``project_stem``) and of the payload's size; only those are read, for a
    ``file_hash`` that is the sha256 of ``payload``: the same bytes, laid out for the same
    target. A listing (``None``) or a read that failed leaves it to the upload: a
    duplicate is not worth failing the send or the print over.
    """
    if listed is None:
        return None

    def named(filename: str) -> bool:
        name = filename.casefold()
        if project_stem is None:
            return name == inbox_name.casefold()
        return name.startswith(project_stem.casefold()) and name.endswith(".3mf")

    rows = [
        row
        for row in listed
        if row.id != origin_id and row.file_size == len(payload) and named(row.filename)
    ]
    if not rows:
        return None
    recorded = await uploads.recorded([row.id for row in rows])
    digest = hashlib.sha256(payload).hexdigest()
    found = await same_bytes(client, [row for row in rows if row.id not in recorded], digest)
    if found is not None:
        logger.info(
            "an earlier attempt's upload was never recorded; taking it",
            extra={"library_file_id": found.id, "folder_id": found.folder_id},
        )
    return found


async def same_bytes(
    client: BambuddyClient, rows: Sequence[LibraryFile | LibraryListRow], digest: str
) -> LibraryFile | None:
    """The newest of ``rows`` whose ``file_hash`` is ``digest``, a sha256, or ``None``. A
    row whose read fails is passed over."""
    # Newest first: a retry's own upload is the latest of its name.
    for row in sorted(rows, key=lambda row: row.id, reverse=True):
        try:
            found = await client.library_file(row.id)
        except ApiError:
            continue
        if found.file_hash == digest:
            return found
    return None


async def _delete_copy(
    client: BambuddyClient,
    uploads: BambuddyUploadStore,
    key: str,
    library_file_id: int,
    *,
    strict: bool,
) -> bool:
    """Delete one copy and forget it once the delete has come back (committed or 404);
    whether it is gone.

    ``strict`` raises a failed delete; otherwise it is logged and the copy stays
    recorded, to be retried. Forgetting it first is never right: a delete that failed
    would leave the file in Bambuddy with nothing pointing at it.
    """
    try:
        await client.delete_library_file(library_file_id)
    except ApiError as error:
        if error.status != status.HTTP_404_NOT_FOUND:
            if strict:
                raise
            logger.warning(
                "could not delete a superseded copy; it stays recorded for the next try",
                extra={"library_file_id": library_file_id, "status": error.status},
            )
            return False
        logger.info("the library copy was already gone", extra={"library_file_id": library_file_id})
    await uploads.forget(key, library_file_id)
    return True


async def ensure_copy(
    client: BambuddyClient,
    store: OutputFiles,
    uploads: BambuddyUploadStore,
    meta: OutputMeta,
    settings: StoredSettings,
    *,
    target: Target | None,
    folder_id: int | None,
    stem: str | None = None,
) -> EnsuredCopy:
    """:func:`ensure_uploaded`, plus the file name Bambuddy holds the copy under and
    whether this call uploaded it.

    Outside the inbox a copy laid out for the same plate and nozzle in the model's own
    colours also serves (:attr:`Target.uncoloured_key`) when the chosen spools are the
    model's colours too: that is the project file Generate filed (#317), and a print
    into the project uses it rather than putting a second file beside it. Spools in
    other colours get a copy in theirs, as in the inbox (#476). An exact match is still
    preferred.

    Finding and uploading hold one lock per folder (per output and folder in the inbox),
    so Generate's filing and a print started while it runs cannot both upload the same
    copy, and two outputs filed into one project cannot both take the same free name.
    The lock is taken in this process first, then in the database, so it holds across
    replicas too without every waiter here holding a database connection.

    A reused copy is read from Bambuddy first, to drop one that was deleted there, and
    that read also gives the file name, so any failure of it but a 404 raises here.
    :func:`ensure_uploaded` does not need the name and tolerates it (#863).
    """
    found = await _ensure_copy(
        client,
        uploads,
        Printable.of_output(store, meta),
        settings,
        target=target,
        folder_id=folder_id,
        stem=stem,
        tolerate_errors=False,
    )
    assert found.filename is not None  # only a tolerated check failure leaves it unknown
    return EnsuredCopy(found.library_file_id, found.filename, found.created)


class _Ensured(NamedTuple):
    library_file_id: int
    #: ``None`` only for a reused copy whose check failed and was tolerated.
    filename: str | None
    created: bool


async def _ensure_copy(
    client: BambuddyClient,
    uploads: BambuddyUploadStore,
    printable: Printable,
    settings: StoredSettings,
    *,
    target: Target | None,
    folder_id: int | None,
    stem: str | None,
    tolerate_errors: bool,
) -> _Ensured:
    target = target if target is not None else await target_for(client, settings)
    folder = folder_id if folder_id is not None else settings.library_folder_id
    key = _copy_lock_key(printable.key, folder, settings)
    async with _copy_lock(key), uploads.copy_lock(f"{key[0] or ''}:{key[1]}") as lease:
        for copy in await _reusable(uploads, printable, settings, target, folder):
            found = await _still_there(
                client, uploads, printable.key, copy, tolerate_errors=tolerate_errors
            )
            if found is not None:
                return _Ensured(copy.id, found.filename, created=False)
        library_file_id, filename, created = await upload_copy(
            client,
            uploads,
            printable,
            settings,
            target=target,
            folder_id=folder_id,
            stem=stem,
            lease=lease,
        )
    return _Ensured(library_file_id, filename, created=created)


#: One per folder while :func:`ensure_copy` holds it; weak, so an idle folder's lock is
#: dropped rather than kept for the life of the process.
_COPY_LOCKS: weakref.WeakValueDictionary[tuple[str | None, int | None], asyncio.Lock] = (
    weakref.WeakValueDictionary()
)


def _copy_lock_key(
    key: str, folder: int | None, settings: StoredSettings
) -> tuple[str | None, int | None]:
    """A project folder's lock is shared by every output: :func:`project_filename` lists
    the folder and the upload takes a name from that listing, so two outputs must not
    interleave there. The inbox keeps :func:`download_filename`, which is not made
    unique, so there only one output's (or library file's) copies are serialized."""
    return (key if is_inbox(folder, settings) else None, folder)


def _copy_lock(key: tuple[str | None, int | None]) -> asyncio.Lock:
    """This process's lock for a :func:`_copy_lock_key` key."""
    lock = _COPY_LOCKS.get(key)
    if lock is None:
        lock = _COPY_LOCKS[key] = asyncio.Lock()
    return lock


async def _reusable(
    uploads: BambuddyUploadStore,
    printable: Printable,
    settings: StoredSettings,
    target: Target,
    folder: int | None,
) -> list[LibraryCopy]:
    """The recorded copies in ``folder`` that serve ``target``, best first.

    Outside the inbox, when ``target`` is in the model's own colours, that also takes
    the uncoloured copy and then one recoloured for spools that were the model's own
    colours (a print whose spools matched the model), so a later filing with no spools
    reuses it rather than uploading a duplicate.
    """
    own = [normalise_colour(colour) for colour in printable.colours]
    version = printable.version
    uncoloured = versioned(_hinted(target.uncoloured_key, len(own)), version)
    keys = [versioned(_hinted(target.key, len(own)), version)]
    own_colours = (
        target.colours is None or [normalise_colour(colour) for colour in target.colours] == own
    )
    recoloured = versioned(f"{target.uncoloured_key}{_RECOLORED}", version)
    extended = not is_inbox(folder, settings) and own_colours
    if extended and uncoloured != keys[0]:
        keys.append(uncoloured)

    def rank(copy: LibraryCopy) -> int | None:
        if copy.target_key in keys:
            return keys.index(copy.target_key)
        if extended and copy.target_key.startswith(recoloured):
            colours = copy.target_key.removeprefix(recoloured)
            if len(own) > 1:
                if not colours.endswith(_SLOT_HINTS):
                    return None
                colours = colours.removesuffix(_SLOT_HINTS)
            suffix = colours.split(",")
            if [normalise_colour(colour) for colour in suffix] == own:
                return len(keys)
        return None

    ranked = [
        (order, copy)
        for copy in await uploads.for_output(printable.key)
        if copy.folder_id == folder and (order := rank(copy)) is not None
    ]
    return [copy for _, copy in sorted(ranked, key=lambda pair: pair[0])]


async def _still_there(
    client: BambuddyClient,
    uploads: BambuddyUploadStore,
    key: str,
    copy: LibraryCopy,
    *,
    tolerate_errors: bool = False,
) -> CopyFound | None:
    """``None`` once the copy is found deleted in Bambuddy, else a :class:`CopyFound`.

    Someone may have deleted it there since. Reusing a dead id would fail the slice or
    the slot read with an upstream 404, so it is read first, and a 404 is forgotten.

    Only a 404 says the copy is gone. With ``tolerate_errors`` any other failure keeps
    the copy and returns a :class:`CopyFound` with no ``filename``, so a transient Bambuddy error
    here is not a new way for a print or the dialog to fail (#863).
    """
    try:
        found = await client.library_file(copy.id)
    except ApiError as error:
        if error.status != status.HTTP_404_NOT_FOUND:
            if not tolerate_errors:
                raise
            logger.warning(
                "could not check a recorded library copy; using it as recorded",
                extra={"library_file_id": copy.id, "status": error.status},
            )
            return CopyFound(filename=None)
        logger.info(
            "a recorded library copy was deleted in Bambuddy; uploading it again",
            extra={"library_file_id": copy.id},
        )
        await uploads.forget(key, copy.id)
        return None
    return CopyFound(filename=found.filename)


class Sink(Protocol):
    """Where :func:`ensure_raw_copy`'s ``write`` puts the bytes."""

    def write(self, data: bytes, /) -> int: ...


class _Hashing:
    """A spool file that counts and hashes what is written to it."""

    def __init__(self, out: BinaryIO) -> None:
        self.out = out
        self.size = 0
        self.digest = hashlib.sha256()

    def write(self, data: bytes) -> int:
        self.size += len(data)
        self.digest.update(data)
        return self.out.write(data)


async def _raw_left_unrecorded(
    client: BambuddyClient,
    uploads: BambuddyUploadStore,
    folder: int | None,
    filename: str,
    size: int,
    digest: str,
) -> LibraryFile | None:
    """The raw copy an earlier attempt uploaded into ``folder`` and died before
    recording, or ``None``: one named ``filename``, of ``size`` bytes hashing to
    ``digest``, that nothing records (:func:`_left_unrecorded`'s check, #1145)."""
    listed = await folder_listing(client, folder)
    if listed is None:
        return None
    name = filename.casefold()
    rows = [row for row in listed if row.filename.casefold() == name and row.file_size == size]
    if not rows:
        return None
    recorded = await uploads.recorded([row.id for row in rows])
    found = await same_bytes(client, [row for row in rows if row.id not in recorded], digest)
    if found is not None:
        logger.info(
            "an earlier attempt's raw copy was never recorded; taking it",
            extra={"library_file_id": found.id, "folder_id": found.folder_id},
        )
    return found


#: The ``target_key`` of a copy uploaded as the file is, with nothing laid out (#3827).
RAW_TARGET = "raw"


async def upload_raw(
    client: BambuddyClient,
    uploads: BambuddyUploadStore,
    folder: int | None,
    *,
    filename: str,
    media_type: str,
    write: Callable[[Sink], Awaitable[None]],
) -> LibraryFile:
    """The one way bytes ScadBuddy holds go into Bambuddy's library as they are: a
    native file printed through Bambuddy (:func:`ensure_raw_copy`) and a library copy
    (#5355, `print_library/copy.py`). ``write`` spools the bytes, hashed as they go, and
    they are uploaded into ``folder`` (the top level for ``None``) as ``filename``; an
    upload an earlier attempt left unrecorded is taken rather than uploaded again
    (:func:`_raw_left_unrecorded`, #1145). Nothing here records the upload: the caller
    does, or deliberately does not."""
    with await asyncio.to_thread(tempfile.TemporaryFile, "w+b") as spool:
        hashed = _Hashing(spool)
        await write(hashed)
        return await _raw_left_unrecorded(
            client, uploads, folder, filename, hashed.size, hashed.digest.hexdigest()
        ) or await upload_into(client, filename, spool, folder_id=folder, media_type=media_type)


async def ensure_raw_copy(
    client: BambuddyClient,
    uploads: BambuddyUploadStore,
    key: str,
    settings: StoredSettings,
    *,
    folder_id: int | None,
    filename: str,
    media_type: str,
    write: Callable[[Sink], Awaitable[None]],
    version: str | None = None,
) -> int:
    """A copy of a file Bambuddy does not hold, uploaded as it is into ``folder_id`` (the
    inbox when ``None``) and recorded under ``key`` as :data:`RAW_TARGET` (#3827): a
    native library file with no 3MF to lay out. One recorded there is reused while
    Bambuddy still has it; else ``write`` spools the bytes and they are uploaded. In the
    inbox the new copy supersedes the key's others there, as :func:`upload_copy`'s does.
    Held under the copy's folder lock, as :func:`ensure_uploaded` is. An upload an
    earlier attempt left unrecorded is taken rather than uploaded again, as
    :func:`_left_unrecorded` takes one (#1145): the bytes are hashed as they spool. A held
    copy's ``version`` (#6710) names its raw copy, and only copies of that version are
    reused or superseded."""
    folder = folder_id if folder_id is not None else settings.library_folder_id
    raw = versioned(RAW_TARGET, version)
    lock = _copy_lock_key(key, folder, settings)
    async with _copy_lock(lock), uploads.copy_lock(f"{lock[0] or ''}:{lock[1]}") as lease:
        for copy in await uploads.for_output(key):
            if copy.folder_id != folder or copy.target_key != raw:
                continue
            if await _still_there(client, uploads, key, copy, tolerate_errors=True) is not None:
                return copy.id
        uploaded = await upload_raw(
            client, uploads, folder, filename=filename, media_type=media_type, write=write
        )
        await uploads.record(
            key, LibraryCopy(id=uploaded.id, folder_id=folder, target_key=raw), lease
        )
        if is_inbox(folder, settings):
            for copy in await uploads.for_output(key):
                if (
                    copy.id != uploaded.id
                    and copy.folder_id == folder
                    and of_version(copy.target_key, version)
                ):
                    await _delete_copy(client, uploads, key, copy.id, strict=False)
    return uploaded.id


@dataclass(frozen=True)
class ReadableCopy:
    """A library file holding the 3MF, for reading its slots (#457)."""

    id: int
    #: Recolored for a run's spools (#476), so its filament colors are the spools', not
    #: the model's.
    recolored: bool


async def copy_to_read(
    client: BambuddyClient,
    uploads: BambuddyUploadStore,
    printable: Printable,
    settings: StoredSettings,
) -> ReadableCopy:
    """Any recorded copy Bambuddy still has, else the library file it came from, else a
    new upload (#457).

    The filament step only reads the plate's slots out of the file, and they don't
    depend on the plate, nozzle or folder a copy was laid out for. So it reuses a run's
    copy rather than uploading one of its own, which the next run's inbox upload would
    supersede and the next open would upload again. Inbox copies come first; a copy in
    a project's folder is only read, never moved.
    """
    found = await recorded_copy_to_read(client, uploads, printable, settings)
    if found is not None:
        return found
    library_file_id = await ensure_uploaded(client, uploads, printable, settings)
    return ReadableCopy(library_file_id, recolored=False)


async def recorded_copy_to_read(
    client: BambuddyClient,
    uploads: BambuddyUploadStore,
    printable: Printable,
    settings: StoredSettings,
) -> ReadableCopy | None:
    """:func:`copy_to_read` without the upload: a file Bambuddy already has, or ``None``
    (#1050, for the print check, which uploads nothing). Only a copy of the printable's
    own version (#6710, :func:`of_version`): a held copy's bytes may not be the live
    file's."""
    recorded = sorted(
        (
            copy
            for copy in await uploads.for_output(printable.key)
            if of_version(copy.target_key, printable.version)
        ),
        key=lambda copy: not is_inbox(copy.folder_id, settings),
    )
    for copy in recorded:
        found = await _still_there(client, uploads, printable.key, copy, tolerate_errors=True)
        if found is not None:
            return ReadableCopy(copy.id, recolored=_RECOLORED in copy.target_key)
    if printable.origin_id is not None:
        return ReadableCopy(printable.origin_id, recolored=False)
    return None


async def ensure_uploaded(
    client: BambuddyClient,
    uploads: BambuddyUploadStore,
    printable: Printable,
    settings: StoredSettings,
    *,
    target: Target | None = None,
    folder_id: int | None = None,
    stem: str | None = None,
) -> int:
    """The library file id to slice, judge or print, uploading the 3MF where needed.

    ``folder_id`` is the folder the copy has to be in — a project's (#79) — and
    ``None`` means the inbox, the folder from Settings.

    An output is immutable once generated — changing a parameter produces a new one —
    so a recorded copy still describes this exact 3MF. A library file's copies are
    recorded the same way (:attr:`Printable.key`). What is *not* immutable is where it
    sits and what it was laid out for, so a copy is reused only where both still hold:
    the same folder, and the same :attr:`Target.key` (the plate, #105, and the nozzle,
    #126). A run with the same choices reuses the copy; the print dialog's
    slot read takes any copy at all (:func:`copy_to_read`, #457).

    Anything else uploads a **new copy** there (#316). Never a move: a file sent to
    project A is A's record of what it printed, and A's slices and archives stay in A,
    so moving the file to project B would leave A pointing at nothing. And never a
    delete outside the inbox of a copy anything printed from; see :func:`upload_copy`.
    """
    ensured = await _ensure_copy(
        client,
        uploads,
        printable,
        settings,
        target=target,
        folder_id=folder_id,
        stem=stem,
        tolerate_errors=True,
    )
    return ensured.library_file_id


async def delete_inbox_copies(
    client: BambuddyClient,
    uploads: BambuddyUploadStore,
    meta: OutputMeta,
    settings: StoredSettings,
) -> None:
    """Delete the output's copies that sit in the inbox, before the output itself goes.

    A copy in a project's folder is kept: it is that project's record. Any failure but
    a 404 raises, so the caller keeps the output — and with it the only pointer to a
    file still in Bambuddy — for a retry.

    Slices are left alone: a queued print may still reference one.
    """
    for copy in await uploads.for_output(meta.id):
        if is_inbox(copy.folder_id, settings):
            await _delete_copy(client, uploads, meta.id, copy.id, strict=True)


async def attach_edit_link(
    client: BambuddyClient,
    library_file_id: int,
    meta: OutputMeta,
    settings: StoredSettings,
    *,
    if_missing: bool = False,
) -> str | None:
    """Best-effort: note the "Edit in ScadBuddy" link on the uploaded library file.

    Deliberately the last thing a send does, and deliberately swallowing every
    ApiError. The note is cosmetic — the file is already uploaded, and on the print
    run already queued — so letting a timeout or a rejected note abort the send would
    fail the request for work that had in fact succeeded. Same reasoning as the
    tolerated 404 in upload_copy.

    With ``if_missing`` (a file reused, not uploaded now), a file whose notes already
    carry an edit link keeps that link, and nothing is written: the file may be another
    output's of the same bytes (#2476). One with none gets this output's: a run that
    recorded the upload and stopped before its note (#8473).

    Returns the link only when it is on the file, so the result never claims a link
    that is not actually there.
    """
    link = edit_url(settings.public_url, meta.id)
    if link is None:
        return None
    try:
        existing = await client.library_file(library_file_id)
        if if_missing:
            noted = [
                line for line in (existing.notes or "").splitlines() if line.startswith(EDIT_NOTE)
            ]
            if noted:
                return link if f"{EDIT_NOTE}{link}" in noted else None
        await client.annotate_library_file(library_file_id, merge_edit_note(existing.notes, link))
    except ApiError:
        logger.warning(
            "could not attach the edit link to the library file",
            extra={"library_file_id": library_file_id, "output_id": meta.id},
        )
        return None
    return link


def request_scope(copies: int | None, options: PrintOptions) -> PrintOptions:
    """The per-request overlay. ``copies`` is each dialog's own control for the same
    quantity, and wins over an ``options.quantity`` sent alongside it.

    The print run's per-request overlay (#78).
    """
    if copies is None:
        return options
    return options.model_copy(update={"quantity": copies})


def resolve_print_options(
    settings: StoredSettings,
    scope: str | None,
    printer_id: int | None,
    request_scope: PrintOptions,
    *,
    printer: str | None = None,
) -> PrintOptions:
    """global → per-printer → per-subject → per-request, least specific first.

    The print run's merge (#124). The send bar no longer queues (#312), so it resolves
    none. ``scope`` is the print's :func:`~scadbuddy.bambuddy.options.options_scope`: an
    output's model, or a library file's own (#1754).
    """
    return resolve(
        settings.print_options,
        settings.printer_options(printer_id, printer),
        settings.model_print_options.get(scope) if scope is not None else None,
        request_scope,
    )


async def send_output(
    client: BambuddyClient,
    store: OutputFiles,
    uploads: BambuddyUploadStore,
    meta: OutputMeta,
    settings: StoredSettings,
) -> SendResult:
    """Upload the 3MF to the library and note the edit link on it. Nothing is queued.

    A copy already in the inbox for the same target is reused rather than uploaded again.
    """
    library_file_id, filename, created = await ensure_copy(
        client, store, uploads, meta, settings, target=None, folder_id=None
    )
    return SendResult(
        library_file_id=library_file_id,
        filename=filename,
        created=created,
        bambuddy_url=client.config.web_url(LIBRARY_PATH),
        edit_url=await attach_edit_link(client, library_file_id, meta, settings),
    )


async def register_sidebar(client: BambuddyClient, settings: StoredSettings) -> SidebarLink:
    """Upsert the ``ScadBuddy`` External Link, idempotent by name (legacy names adopted)."""
    if not settings.public_url:
        raise not_configured(
            "no public ScadBuddy URL is configured, so Bambuddy would have nothing to link to"
        )
    url = settings.public_url.rstrip("/")
    links = await client.external_links()
    existing = next((link for link in links if link.name == SIDEBAR_NAME), None) or next(
        (
            link
            for link in links
            if link.name in LEGACY_SIDEBAR_NAMES and link.url.rstrip("/") == url
        ),
        None,
    )
    link: ExternalLink
    if existing is None:
        link = await client.create_external_link(
            name=SIDEBAR_NAME, url=url, icon=SIDEBAR_ICON, open_in_new_tab=False
        )
        created = True
    else:
        link = await client.update_external_link(
            existing.id, name=SIDEBAR_NAME, url=url, icon=SIDEBAR_ICON, open_in_new_tab=False
        )
        created = False
    return SidebarLink(
        id=link.id,
        name=link.name,
        url=link.url,
        icon=link.icon,
        open_in_new_tab=link.open_in_new_tab,
        created=created,
        embed_path=f"/external/{link.id}",
    )
