"""Slicing an output for print: the filament step's options, and the spool-first run.

ScadBuddy owns no slicing settings. The print dialog's run (:func:`execute_run`)
derives every preset from the dialog's choices — spools, nozzles, quality and plate
(spec 2026-09-27 §4) — and always slices then queues; there is no pipeline to run or
choose from here. The send bar only uploads (#312); this is the only path that prints.
"""

from __future__ import annotations

import asyncio
import json
import logging
import time
import uuid
import xml.etree.ElementTree as ET
import zipfile
from collections import Counter, OrderedDict
from collections.abc import Awaitable, Callable, Collection, Iterable, Iterator, Mapping, Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime
from functools import partial
from typing import TYPE_CHECKING, Annotated, Any, Literal, NamedTuple, Protocol, Self

from fastapi import status
from pydantic import (
    BaseModel,
    Field,
    ValidationError,
    field_validator,
    model_serializer,
    model_validator,
)
from pydantic.json_schema import SkipJsonSchema

from scadbuddy.bambuddy.catalogue import Catalogue, ReadCatalogue
from scadbuddy.bambuddy.clearance import (
    check_plates,
    clearance_for,
)
from scadbuddy.bambuddy.client import BambuddyClient, BambuddyConfig, ReadPresetValues, client_for
from scadbuddy.bambuddy.concurrent import settled
from scadbuddy.bambuddy.dispatch import (
    QueueOutcome,
    RackChoice,
    SlicePlan,
    enqueue_plate,
    slice_request,
)
from scadbuddy.bambuddy.errors import is_transient, not_configured
from scadbuddy.bambuddy.extruders import (
    LEFT,
    RACK_SIDE,
    RIGHT,
    VOLUME_TYPE,
    Side,
    high_flow_warning,
    high_flow_warnings,
    rack_volume_type,
    side_of,
    slicer_nozzle_stats,
    slicer_volume_types,
    with_sides,
)
from scadbuddy.bambuddy.filament_profiles import (
    profile_overrides,
    slot_filament_overrides,
    unknown_profiles,
)
from scadbuddy.bambuddy.filaments import (
    MAX_PLATES,
    ChoicesFor,
    FilamentOptions,
    FilamentPlan,
    FilamentWarning,
    Inventory,
    PrinterReads,
    QueueFilaments,
    SlotNeed,
    SpoolOption,
    across_plates,
    asked_plates,
    build_options,
    check,
    colour_word,
    every_plate,
    family,
    fold_plates,
    gather_plate_options,
    name_presets,
    normalise_colour,
    plates_named,
    queue_filaments,
    read_inventory,
    sb_plan,
    slicer_warnings,
)
from scadbuddy.bambuddy.filaments3mf import (
    SLOT_NOZZLES_VERSION,
    SlicedProfile,
    diameter,
    model_key,
    same_family,
)
from scadbuddy.bambuddy.file_settings import FileSettings, fit
from scadbuddy.bambuddy.hardware import (
    installed_nozzles,
    last_bed_type,
    nozzle_warning,
    plate_unlisted_warning,
    plate_warning,
)
from scadbuddy.bambuddy.models import (
    DEFAULT_ALGORITHM,
    FilamentRequirements,
    FlowType,
    PresetRef,
    Printer,
    PrinterStatus,
    ProcessValue,
    RackAlgorithm,
    SlotChoice,
)
from scadbuddy.bambuddy.nozzle_plan import (
    NozzlePlan,
    PlanInput,
    plan_for,
    plan_inputs,
    stock_plan,
)
from scadbuddy.bambuddy.options import PrintOptions
from scadbuddy.bambuddy.part_settings import (
    PartSettings,
    PartSettingsMap,
    SlotId,
    inexact_part_settings,
    laid_under,
    non_part_refusal,
    normalised,
    overrides_of,
    parts_set_only,
    process_part_settings,
    unknown_slots,
)
from scadbuddy.bambuddy.prime_tower import (
    PrimeTowerChoice,
    file_tower_overrides,
    not_resliced,
    prime_tower_overrides,
    prime_tower_warnings,
    slice_no_sparse,
    template_keys_dropped,
    tower_asked,
    tower_dropped,
    tower_overrides,
)
from scadbuddy.bambuddy.print_source import (
    FilamentReader,
    LibrarySource,
    OutputSource,
    PrintFile,
    PrintPipeline,
    PrintSource,
    ReadOutOfMemoryError,
    SharedFilamentReader,
    bambuddy_client,
)
from scadbuddy.bambuddy.process_overrides import (
    FilamentSettings,
    ProcessOverrides,
    host_side_keys,
    host_side_message,
    joined_text,
    merged_filament_settings,
    normalised_filament_settings,
    normalised_overrides,
    override_warnings,
)
from scadbuddy.bambuddy.projects import require_destination_folder
from scadbuddy.bambuddy.resolver import (
    PRINTER_MODEL,
    PRINTER_MODELS,
    PrintChoices,
    Resolved,
    choice_errors,
    has_one_extruder,
    process_preset_for,
    resolve,
    resolver_model,
)
from scadbuddy.bambuddy.send import (
    PART_SETTINGS_AS_IS,
    PART_SETTINGS_UNWRITABLE,
    LayoutRefusedError,
    checks_in_child,
    repair_reason,
    request_scope,
    resolve_print_options,
)
from scadbuddy.bambuddy.slot_presets import SlotPresets
from scadbuddy.bambuddy.supports import (
    SUPPORT_KEYS,
    SupportsChoice,
    support_overrides,
    wanted_settings,
    without_overridden,
)
from scadbuddy.bambuddy.tower_check import TowerCheck, TowerLayoutBusyError, tower_checked
from scadbuddy.bambuddy.trays import (
    held_tray_plan,
    not_loaded_refusal,
    tray_colours,
    tray_label,
    tray_material_colour,
    tray_of_spool_id,
    unheld_numbers,
    with_trays,
)
from scadbuddy.bambuddy.uploads import BambuddyUploadStore, SlicedCopy
from scadbuddy.core.problems import ApiError
from scadbuddy.core.tracing import span, traced_thread
from scadbuddy.crud.client import CrudUnavailableError
from scadbuddy.filament.models import EffectivePreset, HeldSpool, HeldTrays, TrayView
from scadbuddy.filament.unknown_tray_rows import (
    UNKNOWN_SPOOL_LOADED,
    UnknownSpoolReads,
    UnknownSpoolRef,
    blocked_detail,
)
from scadbuddy.library.catalogue import PrintSequence
from scadbuddy.library.outputs import OutputMeta, OutputStore
from scadbuddy.library.settings_store import StoredSettings
from scadbuddy.print_library.copies import (
    NATIVE_PROJECT_REFUSAL,
    native_destination,
    require_native_folder,
)
from scadbuddy.print_library.reads import LibraryReads, NativeCopies
from scadbuddy.printers.hot_path import NATIVE_STORES, hot_path_native, native_backends
from scadbuddy.printers.lan_models import (
    AwaitedSpool,
    Block,
    HandedOver,
    LanQueued,
    LanReport,
    LanStarted,
    LanStopped,
)
from scadbuddy.printers.models import PrinterRow
from scadbuddy.printers.status import is_fresh, status_from_report
from scadbuddy.printers.virtual_dispatch import NO_TARGET_REFUSAL, unprintable
from scadbuddy.rack.direct import (
    SlicedFor,
    direct_unit,
    file_refusals,
    fitting_hotends,
    hotend_refusals,
)
from scadbuddy.rack.rank import (
    RackCandidate,
    RackGroup,
    UncheckedReason,
    UncheckedSlot,
    Usage,
    abrasive_type,
    candidates_for,
    eligible,
    glow,
    manual_for,
    rack_color,
    rack_groups,
    rack_positions,
    rack_serials,
    rack_warnings,
    rank_rack,
    unfound_reason,
)
from scadbuddy.rack.usage import (
    PickedHotend,
    RackUsage,
    error_facts,
    group_spools,
    record_seen,
    save_picks,
)
from scadbuddy.render.bambu3mf import (
    FilamentMap,
    PartSettingsUnwritableError,
    PlateVolumes,
    part_settings_slots,
    plate_overrides,
    plate_volumes,
    stated_tower_off,
    takes_part_defaults,
)
from scadbuddy.render.file_facts import has_fact_workers
from scadbuddy.render.file_facts import warm as warm_facts
from scadbuddy.render.plate import plate_for
from scadbuddy.render.repair import (
    RepairReport,
    RepairUnavailableError,
    kept_repair,
    kept_report,
    repair_key,
    repaired_3mf,
    repairer,
    too_large_to_keep,
)
from scadbuddy.render.repair import (
    repaired as mesh_repaired,
)
from scadbuddy.render.repair import (
    started_at as repair_started_at,
)
from scadbuddy.slicing.catalogue import catalogue_for
from scadbuddy.slicing.own_presets import sb_ref
from scadbuddy.slicing.part_keys import PART_KEYS
from scadbuddy.slicing.process_values import per_part, print_wide, slot_process_values
from scadbuddy.slicing.profiles import ProfileError, ProfileImageError, Profiles
from scadbuddy.slicing.values import values_for

if TYPE_CHECKING:
    # `filament.presets` and `filament.inventory` read Postgres; the types only here.
    from scadbuddy.filament.inventory import FilamentInventory, SbSpoolReads
    from scadbuddy.filament.presets import SpoolPresetSource
    from scadbuddy.printers.reports import PrinterReportStore
    from scadbuddy.printers.store import PrinterStore

    # `slicing.start` imports the slice workflow, whose models import this module.
    from scadbuddy.slicing.start import NativeSliceStarter

logger = logging.getLogger(__name__)

#: How often a check that runs out of memory logs its traceback, per subject (#4632):
#: the dialog checks again on every change, so a file too large to hold here would log
#: the same stack each time. Between two, it logs one line.
OUT_OF_MEMORY_TRACEBACK_INTERVAL = 600.0
#: When each subject's last traceback was logged, by `time.monotonic()`.
_out_of_memory_logged: dict[str, float] = {}


def _log_out_of_memory(
    subject: str, where: str, *, clock: Callable[[], float] = time.monotonic
) -> None:
    """Log a check's `MemoryError` (#4598): with its traceback at most once per
    :data:`OUT_OF_MEMORY_TRACEBACK_INTERVAL` per subject, else one line. Called inside
    the ``except``, so the traceback is the error being handled. ``clock`` is what the
    interval is read from; a test hands in its own."""
    now = clock()
    last = _out_of_memory_logged.get(subject)
    traceback = last is None or now - last >= OUT_OF_MEMORY_TRACEBACK_INTERVAL
    if traceback:
        # Kept bounded in a long-lived process (#4659 review): an entry past the interval
        # would log its traceback anyway, so it goes.
        for stale in [
            key
            for key, at in _out_of_memory_logged.items()
            if now - at >= OUT_OF_MEMORY_TRACEBACK_INTERVAL
        ]:
            del _out_of_memory_logged[stale]
        _out_of_memory_logged[subject] = now
    logger.warning(
        "print check ran out of memory %s",
        where,
        extra={"subject": subject, "traceback_logged": traceback},
        exc_info=traceback,
    )


def forget_out_of_memory_logs() -> None:
    """Forget when each traceback was logged: each test starts with none."""
    _out_of_memory_logged.clear()


#: The three rack fallbacks that swallow an exception and log only its type (§7). Named
#: so the test guard reads these, not copies of them (#1081, #1086 review).
RACK_PICK_FALLBACK = "rack pick left to Bambuddy"
RACK_PREVIEW_FALLBACK = "the rack preview could not be built"
RACK_USAGE_FALLBACK = "rack usage unreadable; ranked without it"
RACK_FALLBACKS = frozenset({RACK_PICK_FALLBACK, RACK_PREVIEW_FALLBACK, RACK_USAGE_FALLBACK})

QUEUE_PATH = "/queue"
#: Bambuddy's archives page (``frontend/src/App.tsx`` route ``archives`` in
#: maziggy/bambuddy v1.3.2, commit b7d894b5). It also lists the uploads a ``review``
#: virtual printer keeps (``ArchivesPage.tsx`` renders ``PendingUploadsPanel``).
ARCHIVES_PATH = "/archives"
#: The Bambuddy page that holds what a virtual printer took, by its mode (#9638).
HANDED_OVER_PATHS = {"queue": QUEUE_PATH, "archive": ARCHIVES_PATH, "review": ARCHIVES_PATH}

#: The most spools whose presets one check or run reads at once (#4196).
SPOOL_PRESET_READS = 4


#: How a run reaches its printer (#3823, plan Task 8).
RunPath = Literal["bambuddy", "native"]

#: An accepted analyzer fix, by the decision id ``POST /analyzers/fixes/apply`` answered
#: (#284). A slice quote takes them too (``orders/quote.py`` ``SliceQuoteRequest``).
FixId = Annotated[str, Field(pattern=r"^[0-9a-f]{32}$")]


class PrintRunRequest(BaseModel):
    """The print dialog's choices (spec 2026-09-27 §2, §4): spools, nozzles, quality and
    plate. Every slicer preset is derived from them by the resolver; there is no
    pipeline to name, and the run always slices then queues.
    """

    #: The printer to queue on, whose loaded spools and rack the dialog showed. Omitted
    #: means the configured printer. It is also the printer the per-printer option scope
    #: keys on.
    printer_id: int | None = None
    #: The registry printer to print on (#3823, plan 2026-10-16 Task 8), by its id. Sent
    #: with ``printer_id``, the row must link that Bambuddy printer, or the run is
    #: refused (``prepare_run``). Omitted, the row is the one for ``printer_id`` (or the
    #: configured printer), made from Bambuddy's listing if there is none yet.
    printer: str | None = None
    #: One spool per plate slot. Every slot a plate uses needs one: a slot with no spool
    #: has no filament preset, which the resolver reports as an error (spec §4.3).
    filament_plan: FilamentPlan
    #: Nozzles, quality tier or process, plate type and per-slot preset overrides.
    choices: PrintChoices
    #: Omitted means "the remembered quantity, else 1" (#124): a number here is the
    #: caller's explicit choice for this print and wins over any remembered one.
    copies: int | None = Field(default=None, ge=1, le=1000)
    plate_id: int = Field(default=1, ge=1)
    #: Every plate of the output, each sliced and queued as an item of its own, in place
    #: of ``plate_id`` alone (#83).
    all_plates: bool = False
    #: Several plates of the output (#3652), each sliced and queued as an item of its own,
    #: in plate order, in place of ``plate_id`` alone. ``all_plates`` wins over it.
    plate_ids: list[Annotated[int, Field(ge=1)]] | None = Field(
        default=None, min_length=1, max_length=MAX_PLATES
    )
    #: The Bambuddy project this print belongs to (#79). Omitted means the remembered
    #: one (``last_project_id``); an explicit ``null`` is "No project" and wins over it,
    #: because the picker's PUT that remembers the choice may not have landed yet.
    project_id: int | None = None
    #: A library folder of no project to put the 3MF in (#3651), in place of a project:
    #: sent, the print is filed under no project. Refused together with ``project_id``.
    folder_id: int | None = None
    #: Per-print overrides from the dialog's options disclosure (#78), the most specific
    #: scope. Nothing here is remembered, and ``copies`` wins over a ``quantity`` sent
    #: alongside it.
    options: PrintOptions = Field(default_factory=PrintOptions)
    #: The caller's idempotency key for this print (#470): a new one (a UUID) per
    #: deliberate Print, the same one on every retry of it. Part of the run's key, so a
    #: retry re-attaches to its run while a reprint with the same choices is a new
    #: print. Omitted (an older client), the key is the output and choices alone.
    request_id: str | None = Field(default=None, min_length=1, max_length=128)
    #: Bambu's ``print_sequence`` for this print (#907), a process override over the
    #: template's ``print_settings``. Omitted means whatever those and the process say.
    print_sequence: PrintSequence | None = None
    #: A rack position (1-6) chosen by hand for the rack side (#836, spec 2026-10-01 §5).
    #: Omitted is Automatic: ScadBuddy ranks the rack.
    rack_position: int | None = Field(default=None, ge=1, le=6)
    #: How to rank the rack for this print (#836). Omitted means the printer's remembered
    #: algorithm, else Least used.
    rack_algorithm: RackAlgorithm | None = None
    #: Filament profiles this print applies (#717), by id, as the dialog suggested them
    #: and the user left them on. Their changes go over the template's
    #: ``print_settings`` and under ``print_sequence``.
    filament_profiles: list[str] = Field(default_factory=list, max_length=8)
    #: Support structures for this print (#1899), over the template's
    #: ``print_settings``. Omitted means whatever those and the process say.
    supports: SupportsChoice | None = None
    #: The prime tower for this print (#3628), over the template's ``print_settings``.
    #: Omitted means whatever those and the process say (on, unless the plate prints
    #: one filament).
    prime_tower: PrimeTowerChoice | None = None
    #: Apply each slot's filament preset's process values (#9992): the "Apply filament
    #: process values" switch. Omitted is on. Only the native slicer applies them;
    #: Bambuddy's slicer never does, whatever this says.
    filament_process_values: bool | None = None
    #: Repair the file's meshes before the slice (#10166): the "Repair the mesh" switch
    #: (`render/repair.py`). Omitted is off. Only a file ScadBuddy laid out is repaired.
    repair_mesh: bool | None = None
    #: Print with the slicer settings a library file's author changed (#11654): the "Use
    #: the file's settings" switch (`file_settings.py`). Omitted is on. They go over the
    #: presets and under everything this request sets.
    file_settings: bool | None = None
    #: The source these choices were read and made for (#10312): ``output:<output id>``
    #: or ``library:<file id>``, as the print dialog keys its sources. A route that takes
    #: the request for another source refuses it (:func:`refuse_other_source`). Omitted is
    #: not checked. A route that keeps a request to run it later drops it (a batch step,
    #: `batches/store.py` `BatchChoice`; an order item's print, `orders/printing.py`
    #: `ItemPrintRequest`): the kept request runs for that route's own source.
    choices_for: ChoicesFor | None = None
    #: Accepted analyzer fixes this print applies (#284), by the decision id
    #: ``POST /analyzers/fixes/apply`` answered (``accepted_changes[].decision_id`` on a
    #: run). Before the run starts each is checked again against this request: one no
    #: longer accepted for it, or whose diff changed, refuses the print (409
    #: ``analyzer-fix-stale``). Only verified targets land (``analyzers/apply.py``): the
    #: options overlay and the request's own choices, over what the request sent.
    accepted_fixes: list[FixId] = Field(default_factory=list, max_length=32)
    #: How this print reaches its printer (#5352), over the row's own choice. Omitted is
    #: today's choice: the stored backends and the printer row decide (`run_route`).
    #: ``bambuddy`` queues it through Bambuddy, with its project and every option, even
    #: where the run would go over the LAN; the printer must be linked to Bambuddy.
    #: ``native`` asks for the LAN: a run that would not go over it is refused, never
    #: sent through Bambuddy instead.
    path: RunPath | None = None
    #: Slicer settings for the parts of each filament slot (#5571), by ``slot_id``:
    #: written into the laid-out copy as per-part overrides over the process. An output
    #: and a library file take them (#5628), a sliced file none; a slot no printed part
    #: is made in is refused (``prepare_run``).
    #: An order item's print that sends none prints with its quote's
    #: (``orders/operations.py`` ``print_body``).
    part_settings: PartSettingsMap | None = None
    #: Any Bambu Studio process settings for this print (#2998), ``{key: value}``: no
    #: key or value is refused, and the slicer judges each
    #: (``bambuddy/process_overrides.py``). Written over the template's
    #: ``print_settings``, the filament profiles and the named shorthands (``supports``,
    #: ``prime_tower``, ``print_sequence``), so a setting here wins. Each value is kept
    #: as a Bambu config stores it (a string, or a list of strings). An order item's
    #: print that sends none prints with its quote's (``orders/printing.py``
    #: ``QUOTED_SETUP``).
    process_overrides: ProcessOverrides | None = Field(
        default=None,
        description=(
            "Any Bambu Studio process settings for this print, as {key: value}: every key"
            " is accepted, and the slicer judges it. Wins over the template's defaults and"
            " over prime_tower, supports and print_sequence. Only the settings that act on"
            " the machine that slices (post_process, filename_format, the print host's)"
            " are dropped, with a host-setting-dropped warning."
        ),
    )
    #: Any Bambu Studio filament settings for this print (#9179), by ``slot_id``:
    #: ``{slot: {key: value}}``, written into that slot's filament file over its preset
    #: and over a filament profile's settings, so a key here wins. No key or value is
    #: refused, as for ``process_overrides``; a host-side key is dropped. Only the native
    #: slicer takes them: on Bambuddy's slicer a request that sets any is refused
    #: (:data:`FILAMENT_SETTINGS_REFUSAL`). An order item's print that sends none prints
    #: with its quote's (``orders/printing.py`` ``QUOTED_SETUP``).
    filament_settings: FilamentSettings | None = Field(
        default=None,
        description=(
            "Any Bambu Studio filament settings for this print, by filament slot id, as"
            ' {"<slot_id>": {key: value}}: every key is accepted, and the slicer judges it.'
            " Written into that slot's filament file, over its preset and over the filament"
            " profiles' settings. A list sets each extruder variant. Only the native slicer"
            " takes them; on Bambuddy's slicer the print is refused. Host-side keys are"
            " dropped, with a host-setting-dropped warning."
        ),
    )
    #: The host-side keys (``process_overrides.HOST_SIDE_KEYS``) this request's
    #: ``process_overrides``, ``filament_settings`` or ``part_settings`` named, dropped
    #: before anything else read
    #: them (#2998), so the check and the run can say so. Set by the request's own
    #: validation, never by a caller (not in the API's schema), and never part of the run
    #: key: a request that named one slices as one that did not.
    dropped_settings: SkipJsonSchema[list[str]] = Field(default_factory=list)

    @model_validator(mode="before")
    @classmethod
    def _drop_host_side(cls, data: Any) -> Any:
        """Strip the host-side keys before any field reads them, noting each."""
        if not isinstance(data, dict):
            return data
        # A dump read back (the run's history) carries what was dropped; a caller may send
        # the field too, so only host-side key names are kept: any other text never
        # reaches a `host-setting-dropped` warning (#6291 review).
        sent = data.get("dropped_settings")
        named = [key for key in sent if isinstance(key, str)] if isinstance(sent, list) else []
        dropped = set(host_side_keys(named))
        overrides = data.get("process_overrides")
        if isinstance(overrides, dict):
            dropped |= set(host_side_keys(overrides))
        for name in ("part_settings", "filament_settings"):
            slots = data.get(name)
            if isinstance(slots, dict):
                for settings in slots.values():
                    if isinstance(settings, dict):
                        dropped |= set(host_side_keys(settings))
        if not dropped:
            return data
        return {**data, "dropped_settings": sorted(dropped)}

    @field_validator("part_settings")
    @classmethod
    def _part_settings_set(cls, value: PartSettingsMap | None) -> PartSettingsMap | None:
        # Slots that set nothing are dropped, so they key as a request without them.
        return normalised(value)

    @field_validator("process_overrides")
    @classmethod
    def _overrides_stored(cls, value: ProcessOverrides | None) -> ProcessOverrides | None:
        # The stored shape, sorted; none set is none sent, so the run keys as before.
        return normalised_overrides(value)  # type: ignore[return-value]

    @field_validator("filament_settings")
    @classmethod
    def _filament_settings_stored(cls, value: FilamentSettings | None) -> FilamentSettings | None:
        # As `process_overrides`, per slot; a slot that sets nothing is dropped.
        return normalised_filament_settings(value)  # type: ignore[return-value]

    @field_validator("accepted_fixes")
    @classmethod
    def _fixes_once_in_order(cls, ids: list[str]) -> list[str]:
        # Each once and sorted, so the same fixes are the same run's key.
        return sorted(set(ids))

    @field_validator("filament_profiles")
    @classmethod
    def _known_profiles(cls, ids: list[str]) -> list[str]:
        unknown = unknown_profiles(ids)
        if unknown:
            raise ValueError(f"no filament profile {', '.join(map(repr, unknown))}")
        return list(dict.fromkeys(ids))

    @field_validator("printer")
    @classmethod
    def _registry_id(cls, value: str | None) -> str | None:
        # A uuid, as the registry keys its rows; one spelling, so one run key.
        return None if value is None else str(uuid.UUID(value))

    @field_validator("plate_ids")
    @classmethod
    def _plates_in_order(cls, ids: list[int] | None) -> list[int] | None:
        # Each once and in plate order, so the same plates are the same run's key.
        return None if ids is None else sorted(set(ids))

    @model_validator(mode="after")
    def _one_destination(self) -> Self:
        if self.folder_id is not None and self.project_id is not None:
            raise ValueError("choose a project or a library folder, not both")
        return self

    @model_validator(mode="after")
    def _one_plate_is_plate_id(self) -> PrintRunRequest:
        # One chosen plate is that plate's print, under the key `plate_id` gives it
        # (#3762 review): `plate_ids=[2]` and `plate_id=2` are the same run.
        fold_plates(self)
        return self

    def overrides(self) -> dict[str, ProcessValue]:
        """``process_overrides`` as the plan takes them (#2998); empty for none."""
        return normalised_overrides(self.process_overrides) or {}

    def filament_keys(self) -> dict[int, dict[str, ProcessValue]]:
        """``filament_settings`` as the plan takes them (#9179), by slot; empty for none."""
        return normalised_filament_settings(self.filament_settings) or {}

    def plate_type(self, template: Mapping[str, ProcessValue]) -> str:
        """The plate the slice uses: a ``curr_bed_type`` in the plan's overrides wins at
        the slice on both paths (#2998, ``dispatch.slice_request``, ``build_presets``),
        so the request's own, else the template's ``print_settings`` (``template``), as
        ``plan_run`` merges them; else the chosen ``bed_type``. The check's plate
        warnings name this one."""
        for value in (self.overrides().get("curr_bed_type"), template.get("curr_bed_type")):
            if isinstance(value, str) and value:
                return value
        return self.choices.bed_type

    def asked_plates(self) -> list[int] | None:
        """The plates asked for, in plate order; ``None`` for every plate."""
        return asked_plates(self.plate_id, self.all_plates, self.plate_ids)


class RackOption(BaseModel):
    """One eligible rack position, as the dialog lists it (spec 2026-10-01 §5). Built
    field by field from a :class:`RackCandidate`, which carries no serial (§7)."""

    position: int
    nozzle_diameter: str
    flow: FlowType
    color: str | None = None
    nozzle_type: str
    #: The filament it last ran (#2166), so the dialog can name it; None unknown.
    filament_type: str | None = None
    #: That filament's colour as a word ("black"), so the dialog never shows a hex.
    color_word: str | None = None
    #: Decoded from the code through ``rack.rank.NOZZLE_MATERIALS``; ``None`` is unknown.
    material: str | None = None
    prints: int = 0
    print_seconds: int = 0
    #: Prints queued or running on it that have not settled yet (#1079): Least used
    #: counts each as one more print.
    pending: int = 0


class RackSentPick(BaseModel):
    """A rack position the run sent for one filament group of one plate (spec 2026-10-01
    §5), never with the hotend's serial (§7). Group ids repeat across plates."""

    plate_id: int
    group_id: int
    position: int


class RackUncheckedSlot(BaseModel):
    """A rack-side slot whose spool Glow could not be checked on (spec §3, #6872), named
    so a person can act: why, the SB number the plan names, else the tray it names, and
    what that tray or slot holds. ``reason`` is ``no_spool`` when the plan chose no spool,
    ``empty_tray`` when it chose a tray that holds none, ``not_in_inventory`` when the
    spool, or the spool in the tray, is not in the inventory, and ``no_type`` when that
    SB spool has no type, so no material to test (R-6876-6)."""

    slot_id: int
    reason: UncheckedReason
    spool_number: int | None = None
    #: "HT-A", "AMS-A slot 1": the tray the plan chose for itself.
    tray: str | None = None
    material: str | None = None
    #: ``#RRGGBB``, and the word the dialog shows for it.
    colour: str | None = None
    colour_word: str | None = None


class RackPickView(BaseModel):
    """The check's preview of the rack side's pick (spec 2026-10-01 §5), never with the
    hotend's serial (§7). It ranks the side as one group; the real pick is made per
    sliced group and can differ when the slicer splits it."""

    #: Always ``None``: the preview ranks the side as one group.
    group_id: int | None = None
    position: int | None = None
    reason: str | None = None
    unsafe_material: bool = False
    #: Glow could not be checked on a rack-side slot's spool (spec §3): ``unchecked``.
    glow_unchecked: bool = False
    #: Each slot behind ``glow_unchecked``, named (#6872).
    unchecked: list[RackUncheckedSlot] = Field(default_factory=list)
    options: list[RackOption] = Field(default_factory=list)


class RecordedChoices(BaseModel):
    """The choices of a run's request that its result does not hold otherwise (#9480):
    the spools, nozzles, quality, options, sequence, profiles, supports and tower. The
    print record's Print again opens the print dialog on them (`api/print_history.py`
    `PrintAgain`). The printer, project and folder are the result's own fields, and the
    slicer settings are ``part_settings``, ``process_overrides`` and
    ``filament_settings``."""

    filament_plan: FilamentPlan
    choices: PrintChoices
    options: PrintOptions = Field(default_factory=PrintOptions)
    print_sequence: PrintSequence | None = None
    filament_profiles: list[str] = Field(default_factory=list)
    supports: SupportsChoice | None = None
    prime_tower: PrimeTowerChoice | None = None
    filament_process_values: bool | None = None
    repair_mesh: bool | None = None
    file_settings: bool | None = None

    @classmethod
    def of(cls, request: PrintRunRequest) -> RecordedChoices:
        return cls(
            filament_plan=request.filament_plan,
            choices=request.choices,
            options=request.options,
            print_sequence=request.print_sequence,
            filament_profiles=request.filament_profiles,
            supports=request.supports,
            prime_tower=request.prime_tower,
            filament_process_values=request.filament_process_values,
            repair_mesh=request.repair_mesh,
            file_settings=request.file_settings,
        )


class PrintRunResult(BaseModel):
    """What a run queued. ``route`` is always ``"slice_queue"`` now; it stays so a
    reader of the result need not change until the dialog does (following it to
    completion is #89).
    """

    library_file_id: int
    route: Literal["slice_queue"] = "slice_queue"
    slice_job_id: int | None = None
    sliced_library_file_id: int | None = None
    queue_item_ids: list[int] = Field(default_factory=list)
    printer_id: int | None = None
    #: How many copies were asked for (#148): the request's own ``copies`` when it set
    #: one, else the remembered quantity, else 1. That is the item's ``quantity``, not
    #: ``len(queue_item_ids)``.
    copies: int
    #: ScadBuddy's own advisories — the resolver's, the chosen spools', and the chosen
    #: nozzle and plate against the printer — carried through so the dialog can keep
    #: showing them after the click.
    warnings: list[FilamentWarning] = Field(default_factory=list)
    #: The project this print was filed under, and the folder its 3MF went into (#79).
    project_id: int | None = None
    folder_id: int | None = None
    #: Bambuddy's queue, or for a hand-over the page of its virtual printer's mode
    #: (`HANDED_OVER_PATHS`); ``None`` when its settings were removed while the run queued.
    bambuddy_url: str | None = None
    #: The rack positions actually sent, one per filament group that printed from the
    #: rack (#836). A pick can go stale before the print starts; that shows in progress,
    #: not here (spec §10).
    rack_picks: list[RackSentPick] = Field(default_factory=list)
    #: How the run reached its printer (#3818): ``bambuddy`` through Bambuddy's queue;
    #: ``native`` over the LAN (plan 3a Task 9), with ``bambuddy_url`` ``None``. The
    #: dialog's "sent over the LAN" reads this, never its own guess at the path.
    path: RunPath = "bambuddy"
    #: Each plate the printer took over the LAN, by the ``subtask_name`` the native
    #: follow reads its progress by (`printers/progress.py`).
    lan: list[LanStarted] = Field(default_factory=list)
    #: Each plate handed to a Bambuddy virtual printer (#9494): in Bambuddy's queue,
    #: archive or review list, not yet printing. ``path`` is ``native``.
    handed_over: list[HandedOver] = Field(default_factory=list)
    #: The plate of each copy handed to a queue virtual printer that its target has not
    #: started yet, while the run's ``PrintLanSequence`` follows them (#9834): each is a
    #: print still to come, as one of ``lan_waiting`` is, but Bambuddy's queue starts it,
    #: not ScadBuddy. Empty once every one started, or once the follow ended.
    handed_waiting: list[int] = Field(default_factory=list)
    #: The plate of each LAN start still to come, in order (#4541): the printer has no
    #: queue, so the run starts one plate copy at a time, each once the printer has
    #: finished the one before, as Bambuddy's queue does. Empty once every one started.
    lan_waiting: list[int] = Field(default_factory=list)
    #: Why the run started none of ``lan_waiting``: set, they never will be.
    lan_stopped: LanStopped | None = None
    #: The printer has ended the print before the next of ``lan_waiting``, and the run
    #: waits for someone to say its plate is clear before it starts it (#4939,
    #: ``lan_require_plate_clear``, or after it gave way to a run put before it, #11779):
    #: ``POST /print/runs/{id}/plate-cleared``.
    lan_awaiting_clear: bool = False
    #: Someone said the plate is clear (#9155, ``POST /print/runs/{id}/plate-cleared``),
    #: and the run starts its next print: recorded by the route at once, so a read before
    #: the sequence's next record offers no second clear. The sequence's next record
    #: (the start, or another wait) drops it.
    lan_clear_said: bool = False
    #: The printer was busy when the run read it, so it sent nothing and waits to start
    #: its first print (#6871, ``lan_queue_when_busy``); ``None`` once that print starts,
    #: or for a run that never waited. The waiting prints are ``lan_waiting``.
    lan_queued: LanQueued | None = None
    #: The spools the run waits for before its next print (#8683): its plan's
    #: ``force_colour_match`` is on and no tray of the printer holds each now. Empty once
    #: a tray holds every one, and the run then maps those trays and starts.
    lan_awaiting_spools: list[AwaitedSpool] = Field(default_factory=list)
    #: The slicer warned that an object needs supports the print has off (#10167,
    #: `filaments.needs_supports`), so the run started nothing and waits for someone to
    #: say it may print without them: ``POST /print/runs/{id}/supports-confirmed``.
    lan_awaiting_supports: bool = False
    #: The slicer settings per filament slot this print was laid out with (#5571,
    #: #5627), as the request set them (``part_settings.normalised``); ``None`` for none.
    #: Only the request's: a template's ``part_print_settings`` (#5626) are not recorded,
    #: and apply again, as the template has them then, when the print is sent again. The
    #: print record (``GET /prints/{archive_id}``) lists them.
    part_settings: PartSettingsMap | None = None
    #: The process settings the request set (#2998, ``PrintRunRequest.process_overrides``),
    #: in their stored shape; ``None`` for none. Only the request's, as ``part_settings``:
    #: the template's ``print_settings`` apply again on their own. The print record lists
    #: them, so a reprint is exact.
    process_overrides: dict[str, ProcessValue] | None = None
    #: The filament settings per slot the request set (#9179,
    #: ``PrintRunRequest.filament_settings``), in their stored shape; ``None`` for none.
    #: Only the request's: a filament profile's apply again on their own.
    filament_settings: dict[int, dict[str, ProcessValue]] | None = None
    #: The request's other choices (#9480), which Print again opens the dialog on;
    #: ``None`` for a run recorded before them.
    request: RecordedChoices | None = None
    #: Each wait the run has had (#9889), oldest first; the last without ``ended_at``
    #: is the one it holds in now.
    blocks: list[Block] = Field(default_factory=list)

    def open_block(self) -> Block | None:
        """The last block that has not ended, or ``None``."""
        for block in reversed(self.blocks):
            if block.ended_at is None:
                return block
        return None

    _parts_set_only = model_serializer(mode="wrap")(
        lambda self, handler: parts_set_only(handler(self), maps=("part_settings",))
    )


async def known_slots(
    source: PrintSource,
) -> Callable[[int | None], FilamentRequirements] | None:
    """A library file's (#2550) or an output's (#2720) slots as read from the file
    itself, for every plate: every copy of it has the same slots, so they answer for
    whichever copy is read. ``None`` when they came from Bambuddy, which is then asked
    per plate.

    An output's are read here when nothing read them yet (:meth:`OutputSource.read_local`,
    once per source). A quote's plan built its source fresh and read none, so every plate
    asked Bambuddy for the same large copy's slots at once, and all of them timed out
    (#4696)."""
    if isinstance(source, OutputSource):
        await source.read_local()
    if isinstance(source, LibrarySource | OutputSource) and source.local is not None:
        return source.local.for_plate
    return None


async def filament_options(
    client: BambuddyClient | None,
    source: PrintSource,
    *,
    printer_id: int | None = None,
    plate_id: int = 1,
    all_plates: bool = False,
    plate_ids: Sequence[int] | None = None,
    status: asyncio.Future[PrinterStatus | None] | None = None,
    trays_from: PrinterStatus | None = None,
    held: HeldTrays | None = None,
    reads: SbSpoolReads | None = None,
) -> FilamentOptions:
    """The filament step's whole payload for one output (#87). On Bambuddy's path the
    spools are ScadBuddy's own, read from ``reads`` (#6262 Task 7, `read_inventory`).

    ``all_plates`` answers for every plate of the output at once — one row per slot any
    plate uses, in place of ``plate_id``'s own — which is what an all-plates print
    needs a spool for. ``plate_ids`` answers the same way for just those plates (#3652).

    Uploads the 3MF only if Bambuddy has no copy of it at all: the plate's slots are
    read out of a *library file*, and any copy of this output has the same slots, so a
    run's copy is reused (#457).

    With a printer it also carries that printer's mounted nozzles (#78). Without one
    there are no nozzles to read. An offline printer's status is unreadable the same way (spec §3):
    the step still opens, with no mounted nozzles to compare against.

    The file, the spools and the printer's status are read concurrently (#2504);
    ``status`` is that read when the caller has started it already: the caller's to
    keep, and to cancel if it must, since this call never does, even when it is itself
    cancelled. That promise is this call's alone: in ``choices_for`` a cancelled request
    still cancels the read, through the rack's ``_record_seen`` awaiting it, which is
    right, since the read is the request's (#2630).

    ``trays_from`` is a native run's printer status from its LAN report (#3818 tier A,
    plan 2026-10-18 D1, D4): the choices are its loaded trays with the SB spool ``held``
    names in each (#6262: the inventory's `TrayView`, or the background slice's
    `SbSpools`, no shelf), and nothing is read of Bambuddy: ``client`` is ``None`` then (D3).
    """
    if trays_from is not None:
        return await _tray_options(
            client,
            source,
            printer_id=printer_id,
            asked=asked_plates(plate_id, all_plates, plate_ids),
            status=trays_from,
            held=held,
        )
    client = bambuddy_client(client)
    reading: asyncio.Future[PrinterStatus | None] | None
    if status is not None:
        # A contract, not a mypy hint: an assert would be gone under `python -O` (#2814).
        if printer_id is None:
            raise ValueError("a shared status read is some printer's: pass its printer_id")
        reading = status
    elif printer_id is not None:
        reading = asyncio.ensure_future(read_status(client, printer_id))
    else:
        reading = None
    try:
        read_file, inventory = await asyncio.gather(
            source.file_to_read(client), read_inventory(client, reads), return_exceptions=True
        )
        file = settled(read_file)
        asked = asked_plates(plate_id, all_plates, plate_ids)
        read = await gather_plate_options(
            client,
            library_file_id=file.id,
            printer_id=printer_id,
            plate_ids=((await source.plate_ids(client)) or [1]) if asked is None else asked,
            fallback_colours=list(source.colours),
            own_colours=file.own_colours,
            inventory=settled(inventory),
            known=await known_slots(source),
        )
    finally:
        # Awaited even when a read failed, so the status read never outlives the call.
        # One the caller started (``choices_for`` shares it with the rack) is the
        # caller's to cancel: `wait` leaves it running when this call is cancelled,
        # where `gather` would cancel it (#2509 review).
        if reading is not None and status is not None:
            await asyncio.wait([reading])
        elif reading is not None:
            await asyncio.gather(reading, return_exceptions=True)
    options = read[0] if len(read) == 1 else every_plate(read)
    if reading is None or printer_id is None:
        return options
    printer_status = reading.result()
    if printer_status is None:
        options.nozzles = []
        return options
    options.nozzles = printer_status.nozzles
    if options.nozzles and options.nozzles[0].nozzle_diameter:
        # Each spool's preset for the mounted nozzle, not the 0.4 default (#6262 M-c).
        name_presets(options, settled(inventory), options.nozzles[0].nozzle_diameter)
    # Each loaded spool's side, as a label in the picker (#469); nothing is checked
    # against it (#768).
    # A filled tray Bambuddy has no spool for is asked about, and offered (#2164).
    return with_trays(with_sides(options, printer_status), printer_status, printer_id)


async def _tray_options(
    client: BambuddyClient | None,
    source: PrintSource,
    *,
    printer_id: int | None,
    asked: Sequence[int] | None,
    status: PrinterStatus,
    held: HeldTrays | None,
) -> FilamentOptions:
    """:func:`filament_options` on a native run: the plates' slots from the file itself
    (or the native library's copy), the trays from ``status``."""
    file = await source.file_to_read(client)
    read = await gather_plate_options(
        client,
        library_file_id=file.id,
        printer_id=printer_id,
        plate_ids=((await source.plate_ids(client)) or [1]) if asked is None else asked,
        fallback_colours=list(source.colours),
        own_colours=file.own_colours,
        known=await known_slots(source),
        native=source.native,
        trays_from=status,
        held=held,
    )
    options = read[0] if len(read) == 1 else every_plate(read)
    options.nozzles = status.nozzles
    return with_sides(options, status)


async def filament_options_for_output(
    client: BambuddyClient,
    store: OutputStore,
    uploads: BambuddyUploadStore,
    meta: OutputMeta,
    settings: StoredSettings,
    *,
    printer_id: int | None = None,
    plate_id: int = 1,
    all_plates: bool = False,
    plate_ids: Sequence[int] | None = None,
    reads: SbSpoolReads | None = None,
) -> FilamentOptions:
    """:func:`filament_options` for an output ScadBuddy rendered."""
    return await filament_options(
        client,
        OutputSource(store=store, meta=meta, uploads=uploads, settings=settings),
        printer_id=printer_id,
        plate_id=plate_id,
        all_plates=all_plates,
        plate_ids=plate_ids,
        reads=reads,
    )


class ChoosesProject(Protocol):
    """A request body with an optional ``project_id``."""

    @property
    def project_id(self) -> int | None: ...

    @property
    def model_fields_set(self) -> set[str]: ...


def chosen_project(request: ChoosesProject, settings: StoredSettings) -> int | None:
    """The request's ``project_id`` when it sent one, ``null`` included ("No project");
    when it left the field out, none if it chose a library folder instead (#3651), else
    the default project (``last_project_id``, #317), which only Settings changes (#3188)."""
    if "project_id" in request.model_fields_set:
        return request.project_id
    if getattr(request, "folder_id", None) is not None:
        return None
    return settings.last_project_id


class ResolvedProject(BaseModel):
    """:func:`resolve_project`'s answer, carried from a run's check to its plan so the
    project list is read once (#3790 review); ``None`` is "No project"."""

    project_id: int | None = None


async def resolve_project(
    client: BambuddyClient, request: ChoosesProject, settings: StoredSettings
) -> int | None:
    """:func:`chosen_project`, with a project left out resolved only to one Bambuddy still
    has, as ``destinations.default_destination`` does: a default project that was deleted
    falls through to none rather than failing the print on its folder (#3651 review). A
    project the request names is used as sent."""
    project_id = chosen_project(request, settings)
    if project_id is None or "project_id" in request.model_fields_set:
        return project_id
    known = {project.id for project in await client.projects()}
    return project_id if project_id in known else None


async def planned_project(
    client: BambuddyClient,
    request: PrintRunRequest,
    settings: StoredSettings,
    prepared: PreparedPlates,
) -> int | None:
    """The project the check resolved, else :func:`resolve_project` now."""
    if prepared.project is not None:
        return prepared.project.project_id
    return await resolve_project(client, request, settings)


async def read_status(client: BambuddyClient, printer_id: int) -> PrinterStatus | None:
    """The printer's live status, read once per run; unreadable is ``None``."""
    try:
        return await client.printer_status(printer_id)
    except (ApiError, ValueError):
        logger.info("printer status unreadable; no nozzle is known")
        return None


def plate_filament_settings(
    settings: Mapping[int, dict[str, ProcessValue]], options: FilamentOptions
) -> dict[int, dict[str, ProcessValue]]:
    """The request's ``filament_settings`` (#9179) for the slots one plate prints, as
    ``slot_filament_overrides`` keeps a profile's. A slot the plate does not print is
    left out, so it does not change that plate's slice key (``native_preset_key``)."""
    used = {slot.slot_id for slot in options.slots}
    return {slot: values for slot, values in settings.items() if slot in used}


#: Why a request with ``filament_settings`` (#9179) is refused on Bambuddy's slicer: its
#: slice request has no filament field (``dispatch.SlicePlan.filament_overrides``).
FILAMENT_SETTINGS_REFUSAL = (
    "Filament settings by key need ScadBuddy's own slicer: Bambuddy's slicer takes no"
    " filament settings. Remove them, or set slicer_backend to native."
)


class RunRefusalError(ApiError):
    """A 422 the run decides itself before anything is uploaded (#765 review).

    Kept apart from a 422 Bambuddy answers on a plain read, which ``errors.py`` passes
    through as an :class:`ApiError` of the same status: the check says this one before
    Print, and lets that one fail the check as an outage."""

    def __init__(self, detail: str, *, type_: str = "about:blank", **extensions: Any) -> None:
        super().__init__(status.HTTP_422_UNPROCESSABLE_CONTENT, detail, type_=type_, **extensions)


#: A request whose choices were made for another source than the route's (#10312).
CHOICES_SOURCE_PROBLEM = "https://scadbuddy.dev/problems/choices-for-another-source"


def refuse_other_source(choices_for: str | None, source: str) -> None:
    """Refuse a request whose ``choices_for`` names another source than ``source``, the
    route's own (`filaments.output_choices_key`, `library_choices_key`): a client that
    sends one file's choices to another file would print it with the wrong spools and
    settings (#10312). A request that states none is not checked."""
    if choices_for is None or choices_for == source:
        return
    raise RunRefusalError(
        "These print choices were made for another file, so nothing was done with them."
        " Open the print dialog again and choose for this file.",
        type_=CHOICES_SOURCE_PROBLEM,
        reason="choices_for_another_source",
        choices_for=choices_for,
        source=source,
    )


class UnknownSpoolLoadedError(RunRefusalError):
    """A printer holds a tray that reports a spool no SB spool holds (#7143). The run
    refuses before it uploads anything. ``refs`` name the trays, for the dialog."""

    def __init__(self, printer_name: str, refs: Sequence[UnknownSpoolRef]) -> None:
        super().__init__(blocked_detail(printer_name, refs), code=UNKNOWN_SPOOL_LOADED)
        self.refs = list(refs)


@dataclass
class StartOnly:
    """The refusals of a check that hold the start of a print and not its slice (#11630): a
    tray with an unknown spool (#7143), a spool no tray holds (#8683) and a rack position
    chosen by hand that does not fit (#836). `preview.planned_for_printer` refuses none of
    them."""

    errors: list[str] = field(default_factory=list)
    unknown: UnknownSpoolLoadedError | None = None

    def said(self, check: PrintCheck) -> PrintCheck:
        """``check`` with the unknown trays among its errors, and with each of its errors
        that holds only the start in ``start_errors``."""
        trays = [] if self.unknown is None else [self.unknown.detail]
        errors = [*trays, *check.errors]
        return check.model_copy(
            update={
                "errors": errors,
                "start_errors": [error for error in errors if error in (*trays, *self.errors)],
                "unknown_trays": [] if self.unknown is None else self.unknown.refs,
            }
        )


async def refuse_unknown_spools(
    reads: UnknownSpoolReads | None,
    row: PrinterRow | None,
    *,
    inventory: Callable[[], Awaitable[Inventory]] | None = None,
) -> None:
    """Refuse the run when ``row`` holds an unknown tray (#7143).

    With no ``reads`` or no ``row`` it does nothing. A ``reads`` whose CRUD route is
    missing (`CrudUnavailableError`: the API is older than the worker) counts as no block.
    It is logged and the run goes on (G3). A refused credential still fails the run.

    On Bambuddy's path ``inventory`` reads the SB spools and where each is loaded. A tray
    that read gives an SB spool is not unknown, so its ref is dropped (D9). The read is
    lazy: a printer with no unknown tray costs no Bambuddy read. The native path has no
    such read and passes ``None``."""
    if reads is None or row is None:
        return
    try:
        refs = await reads.blocking(row.id)
    except CrudUnavailableError as error:
        logger.warning(
            "the unknown trays could not be read; the run goes on",
            extra={"area": "unknown-trays", "error": type(error).__name__},
        )
        return
    if refs and inventory is not None:
        # On Bambuddy's path the check has read the inventory for its plan already, so this is a
        # second read when a tray is unknown (small, and only then).
        held = {
            tray_label(spool.loaded.ams_id, spool.loaded.tray_id)
            for spool in await inventory()
            if spool.loaded is not None and spool.loaded.printer_id == row.id
        }
        refs = [ref for ref in refs if ref.slot not in held]
    if refs:
        raise UnknownSpoolLoadedError(row.name, refs)


#: Why a request's ``part_settings`` (#5571) are refused for a sliced file: it prints
#: as it was sliced, so nothing is laid out to carry them.
PART_SETTINGS_SLICED = (
    "Settings per part do not apply to a sliced file: it prints as it was sliced."
)


async def part_settings_refusal(
    source: PrintSource, request: PrintRunRequest, client: BambuddyClient | None
) -> str | None:
    """Why ``request``'s ``part_settings`` cannot print from ``source`` (#5571): a slot
    sets a key Bambu Studio does not take per part (:func:`non_part_refusal`, #10024); it
    is sliced (:data:`PART_SETTINGS_SLICED`); its 3MF is one nothing can be written into
    (``layout_of`` ``as_is``: past the caps, sliced, or with no
    ``project_settings.config``; or a library file with no 3MF to lay out), which prints
    as it is, so its copy could never carry them (:data:`PART_SETTINGS_AS_IS`); its
    ``model_settings.config`` cannot be read (past its cap, not UTF-8, not well-formed,
    or with a DOCTYPE: :data:`PART_SETTINGS_UNWRITABLE`, #5646); or it names a slot no
    printed part of the file is made in (one only painted on another part's faces among
    them). ``None`` when they can.

    An output and a library file alike (#5628): a library file's slot is the filament
    its author gave the part (its ``extruder``, else its object's), and a request's
    setting replaces the part's own value for that key (``set_part_settings``). The 3MF
    is the source's one read (``fetched_3mf``, shared with the run's other readers, so
    ``client`` is theirs), and its archive is opened once for the layout and the parts
    (``part_settings_slots``, #5637)."""
    if request.part_settings is None:
        return None
    misplaced = non_part_refusal(request.part_settings)
    if misplaced is not None:
        return misplaced
    if source.is_sliced:
        return PART_SETTINGS_SLICED
    try:
        slots = await _part_slots(source, client)
    except PartSettingsUnwritableError:
        return PART_SETTINGS_UNWRITABLE
    if slots is None:
        return PART_SETTINGS_AS_IS
    unknown = unknown_slots(request.part_settings, slots)
    if not unknown:
        return None
    named = ", ".join(map(str, sorted(slots))) or "none"
    return (
        f"part_settings names slot {', '.join(map(str, unknown))}, but no printed part of"
        f" this file is made in it (its parts' slots: {named})."
    )


#: The check routes' ``process_values`` query parameter (#5627).
PROCESS_VALUES_QUERY = (
    "Also read the process's own value of each part setting (`process_part_settings`,"
    " #5627), which the dialog's Settings for this colour open on: one more read of the"
    " process preset's values."
)


async def _part_slots(source: PrintSource, client: BambuddyClient | None) -> set[int] | None:
    """``part_settings_slots`` of the source's 3MF, read once per source
    (``PrintPipeline.part_slots``); ``None`` for an ``as_is`` 3MF or none. Raises
    ``PartSettingsUnwritableError`` when its parts' settings file cannot be read."""
    if isinstance(source, PrintPipeline):
        return await source.part_slots(client)
    payload = await source.fetched_3mf(client)
    return None if payload is None else await asyncio.to_thread(part_settings_slots, payload)


async def template_part_settings(
    source: PrintSource, client: BambuddyClient | None
) -> PartSettingsMap | None:
    """The template's settings per slot (#5626, ``OutputSource.part_settings``) that the
    run's copy carries: only an output whose 3MF is laid out (not ``as_is``), on the slots
    a printed part is made in. Elsewhere they set nothing, so a template's settings never
    refuse a run."""
    template = source.part_settings if isinstance(source, OutputSource) else None
    if template is None:
        return None
    try:
        slots = await _part_slots(source, client) or set()
    except PartSettingsUnwritableError:
        slots = set()  # a template's settings never refuse a run
    return normalised({slot: value for slot, value in template.items() if slot in slots})


async def run_part_settings(
    source: PrintSource, request: PrintRunRequest, client: BambuddyClient | None
) -> PartSettingsMap | None:
    """The settings per slot the run's copy carries: the template's
    (:func:`template_part_settings`) with the request's ``part_settings`` over them, per
    key. The request's were judged by :func:`part_settings_refusal`."""
    return laid_under(await template_part_settings(source, client), request.part_settings)


async def settle_file_settings(
    source: PrintSource,
    request: PrintRunRequest,
    client: BambuddyClient | None,
    *,
    printer_model: str | None,
    native_slicing: bool,
    per_plate: Sequence[FilamentOptions] = (),
) -> FileSettings | None:
    """Fit the settings a library file's author changed (#11654) to this print, and keep
    them on ``source``, whose ``print_settings`` are then the process's ones that fit
    (`file_settings.fit`). ``per_plate`` are the plates' slots with the spools offered,
    by which each slot's settings are judged; without it no filament's are. ``None`` for
    an output, a sliced file and a file that states no change."""
    if not isinstance(source, LibrarySource):
        return None
    with span("print_run.file_settings"):
        changes = await source.author(client)
    if changes is None:
        source.file_settings = None
        return None
    materials: dict[int, str | None] = {}
    for options in per_plate:
        spools = _spools_by_slot(options, request.filament_plan)
        materials |= {
            slot.slot_id: spools[slot.slot_id].material
            for slot in options.slots
            if slot.slot_id in spools
        }
    ours, theirs = model_key(printer_model), model_key(changes.printer_model)
    source.file_settings = fit(
        changes,
        same_printer=ours is not None and (ours == theirs or same_family(ours, theirs)),
        nozzle=request.choices.nozzles[0].size,
        materials=materials,
        native_slicer=native_slicing,
        applied=request.file_settings is not False,
    )
    return source.file_settings


def _taken_filament_settings(taken: FileSettings | None) -> dict[int, dict[str, ProcessValue]]:
    """The filament settings of the file that the print takes, by slot (#11654)."""
    return taken.filaments if taken is not None and taken.applied else {}


class SlotProcessValues(BaseModel):
    """The process values of the ScadBuddy filament preset ``ref`` (named ``name``) in
    ``slot`` (#9992), sorted as a slice sorts them (`slicing/process_values.py`): the
    ones written on the slot's printed parts, and the print-wide ones, as the slice
    takes them when the request's own ``process_overrides`` set no key (#10069). A
    value the slice skips is left out: one whose key another source of the plan's
    process overrides sets (:func:`planned_process_overrides` with ``own=False``), and
    a per-part one the template's ``part_print_settings`` set for the slot."""

    slot: int
    ref: str
    name: str
    per_part: dict[str, ProcessValue]
    print_wide: dict[str, ProcessValue]


class PrintCheck(BaseModel):
    """What the run would refuse for the dialog's choices before Print (#755, #760).
    ``errors`` holds the run's 422 detail word for word (#758 review); ``warnings`` what
    it would carry back as advisories."""

    errors: list[str] = Field(default_factory=list)
    #: Why the run would refuse to start a print on this printer whatever the choices
    #: (:func:`start_refusal`), or from the slots chosen (:func:`hotend_refusal`,
    #: :func:`sliced_hotend_refusal`), else ``None``. Apart from ``errors``: the choices
    #: slice, so the background slice and a quote still work.
    start_refusal: str | None = None
    #: The ``errors`` that hold only the start of a print (#11630, :class:`StartOnly`): the
    #: background slice refuses none of them, so the dialog slices while they stand.
    start_errors: list[str] = Field(default_factory=list)
    #: The trays that refuse the run as unknown spools (#7143): the ids the dialog links
    #: from, set with the matching error.
    unknown_trays: list[UnknownSpoolRef] = Field(default_factory=list)
    warnings: list[FilamentWarning] = Field(default_factory=list)
    #: The rack side's preview (#836); ``None`` with no readable rack.
    rack: RackPickView | None = None
    #: Which nozzle each filament prints from, as the run will state it (#2166);
    #: ``None`` when the slicer is left to choose (one extruder, no readable status).
    nozzle_plan: NozzlePlan | None = None
    #: How many objects the checked plate holds, read only for a by-object print
    #: (#956); ``None`` when it was not read, or when every plate was checked at once
    #: (#2976), whose warnings name each plate.
    objects: int | None = None
    #: The process's own value of each part setting (#5627), which the dialog's
    #: "Settings for this colour" controls open on; a value it has none of is left out.
    #: ``None`` when the process was not read: a check that did not ask
    #: (``process_values``), a sliced file, which takes no part settings, a preset whose
    #: values cannot be read, or a check that answers with an error before the process is
    #: read (a refusal such as ``part_settings_refusal``'s, or no process chosen).
    process_part_settings: PartSettings | None = None
    #: The keys of ``process_part_settings`` that were rounded to fit a control (#5627,
    #: ``part_settings.inexact_part_settings``): the process's own value is not that
    #: number, so choosing it is still a change and is sent.
    process_inexact: list[str] = Field(default_factory=list)
    #: What a slot prints with when the request sets nothing (#5627, #5626): for each slot
    #: that a template's ``part_print_settings`` (:func:`template_part_settings`) or the
    #: slot's ScadBuddy filament preset sets (#9992, ``filament_process_values``), the
    #: process's values, the filament's per-part values over them, then the template's,
    #: per key, as :func:`run_part_settings` lays the request over the template's. A slot
    #: not listed prints with ``process_part_settings``. ``None`` when that is ``None``,
    #: or when neither sets anything.
    slot_part_settings: PartSettingsMap | None = None
    #: The keys of each slot's ``slot_part_settings`` rounded to fit a control from the
    #: slot's filament value (#9992), as ``process_inexact`` for the process's: the
    #: filament's own value is not that number, so choosing it is still a change. A slot
    #: with none is left out.
    slot_inexact: dict[SlotId, list[str]] = Field(default_factory=dict)
    #: The prime tower on each plate printed, judged before the slice by the tower this
    #: request chooses (#6758, :func:`check_tower`), with a fix the dialog and the agent
    #: send as process overrides. ``None`` when there is no tower to judge, and while
    #: it is still judged (``prime_tower_pending``).
    prime_tower: TowerCheck | None = None
    #: The tower is still judged (the file's layout outlasted
    #: :data:`CHECK_TOWER_WAIT_S`, #10194), so this check has no ``prime_tower``: check
    #: again. The rest of the check is whole.
    prime_tower_pending: bool = False
    #: What "Repair the mesh" changes in the file (#10166, :func:`check_repair`); ``None``
    #: when the request does not ask for it, there is no file to repair, or the repair
    #: is still running (``mesh_repair_pending``).
    mesh_repair: RepairReport | None = None
    #: The file's repair is still running (it outlasted :data:`CHECK_REPAIR_WAIT_S`), so
    #: this check has no ``mesh_repair`` and judged no ``prime_tower``: check again.
    mesh_repair_pending: bool = False
    #: When the run of that repair started (#10194), only with ``mesh_repair_pending``:
    #: the run every check and every API replica waits for, not this check's own wait.
    mesh_repair_started_at: datetime | None = None
    #: How long that run had run when this check answered, in seconds, only with
    #: ``mesh_repair_pending``. A client counts on from it, so its clock need not agree
    #: with the server's.
    mesh_repair_running_s: float | None = None
    #: The process values of each slot's ScadBuddy filament preset that the slice applies
    #: (#9992), for the plate the check covers; only a slot that has some is listed. On a
    #: copy with a painted part on the plate, the slice writes no per-part value
    #: (`filaments.FILAMENT_PARTS_SKIPPED`), so each ``per_part`` is empty.
    #: The same holds for a copy with no ``model_settings.config`` or one whose parts
    #: cannot be written (`render/bambu3mf.py` `takes_part_defaults`).
    #: ``None`` when the slice applies none: no slot's preset has any, the request turned
    #: them off, or the slicer is Bambuddy's; and when the check does not know them: it
    #: covers several plates (:attr:`filament_values_unknown`), it did not ask for the
    #: baselines (``process_values``), or no copy is read.
    filament_process_values: list[SlotProcessValues] | None = None
    #: The print-wide values the slice takes of those, one per key over the plate's
    #: slots (`slicing/process_values.py` `print_wide`); ``None`` as
    #: :attr:`filament_process_values`.
    filament_print_wide: dict[str, ProcessValue] | None = None
    #: The slice may apply filament process values that this check did not read (#9992):
    #: it covers several plates, each with its own slots, and a slot's preset on one of
    #: them has some. The baselines then hold none of them, so a value equal to one is
    #: still a change.
    filament_values_unknown: bool = False
    #: The slicer settings the library file's author changed (#11654): what the print
    #: takes of them, and what it leaves out and why. ``None`` for a file that states
    #: none, a sliced file and an output, and for a check that refuses first.
    file_settings: FileSettings | None = None

    _parts_set_only = model_serializer(mode="wrap")(
        lambda self, handler: parts_set_only(
            handler(self), maps=("slot_part_settings",), single=("process_part_settings",)
        )
    )


ChooseRack = Callable[[int], Awaitable[RackChoice | None]]


class RackReads(Protocol):
    """The two reads ``choose_rack`` makes; ``BambuddyClient`` is one."""

    async def filament_requirements(
        self, file_id: int, *, plate_id: int | None = None
    ) -> FilamentRequirements: ...

    async def printer_status(self, printer_id: int) -> PrinterStatus: ...


async def _usage_or_empty(
    rack: RackUsage | None, status: PrinterStatus, printer_id: int
) -> dict[str, Usage]:
    """The rack's usage, or none when it cannot be read: usage only ranks, so a failed
    read ranks as if no hotend had printed and keeps a hand pick (claude-review on #1043).
    Logged by type only, since a database error's text can carry a serial (§7)."""
    if rack is None:
        return {}
    try:
        return await rack.usage(rack_serials(status.nozzle_rack))
    except Exception as exc:
        logger.warning(
            RACK_USAGE_FALLBACK,
            extra={"printer_id": printer_id, **error_facts(exc)},
        )
        return {}


def rack_chooser(
    client: RackReads,
    *,
    printer_id: int,
    plate_id: int,
    spools: Mapping[int, SpoolOption],
    algorithm: RackAlgorithm,
    manual_position: int | None,
    rack: RackUsage | None,
    warnings: list[FilamentWarning],
    chosen: Mapping[int, int] | None = None,
    requirements: FilamentRequirements | None = None,
    printer: str | None = None,
) -> ChooseRack:
    """The plate's ``choose_rack`` (spec 2026-10-01 §5). It reads the sliced file's
    requirements for ``plate_id`` and then, only when a group prints from the rack, a
    fresh status, once per plate and never ``PreparedRun.printer_status``. It ranks, and
    appends its warnings to ``warnings``, the plate's list. It **never raises**: the whole
    body is one ``try``, and on any exception it logs a fixed message with the exception's
    type, appends ``rack-left-to-bambuddy`` and returns ``None``, so Bambuddy picks.
    ``requirements``, when the run already read the slice's (#4013), is used instead.
    ``chosen`` is the id the plan names per slot, for the Glow reasons (#6876)."""

    known = requirements

    async def choose(sliced: int) -> RackChoice | None:
        stage = "requirements unreadable"
        try:
            read = (
                known
                if known is not None
                else await client.filament_requirements(sliced, plate_id=plate_id)
            )
            stage = "rack pick failed"
            # Only for ``manual_for`` and the early return below: it has no status, so it
            # names no slot's Glow reason. The ranking uses ``ranked``, built again on the
            # fresh status; the two lists must not stand in for each other.
            groups = rack_groups(read.filaments, spools)
            manual, notes = manual_for(groups, manual_position, algorithm)
            if not groups:
                warnings.extend(notes)
                return None
            stage = "status unreadable"
            status_read = await client.printer_status(printer_id)
            # The order no longer decides a hotend's age: prepare_run (the run's prepare
            # activity) and choices_for record the rack as seen before this (#1081).
            usage = (
                await _usage_or_empty(rack, status_read, printer_id)
                if algorithm != "bambuddy"
                else {}
            )
            # Recorded again on purpose: this is a fresh read, per plate (each plate's
            # ``print_enqueue`` activity), and can show a hotend swapped in since
            # prepare_run's. An unchanged rack makes no new row
            # version (#1082), though the upsert still locks its rows.
            await record_seen(rack, printer, status_read)
            stage = "rack pick failed"
            # Again with the fresh status, which says whether a chosen tray is empty: the
            # groups the ranking and its warnings use (never ``groups`` above).
            ranked = rack_groups(read.filaments, spools, chosen=chosen, status=status_read)
            picks = rank_rack(ranked, status_read.nozzle_rack, algorithm, usage, manual)
            found = rack_warnings(ranked, status_read.nozzle_rack, algorithm, picks, manual)
            if any(g not in picks or not picks[g].manual for g in manual):
                # ``rack_warnings`` says the manual position was refused, so drop
                # ``manual_for``'s "group N got position P" (final review minor 1).
                notes = [note for note in notes if note.kind != "rack-manual-partial"]
            ordered = sorted(picks.items())
            choice = (
                RackChoice(
                    nozzle_rack_choice={str(group_id): pick.position for group_id, pick in ordered},
                    picks=[
                        PickedHotend(
                            group_id=group_id,
                            position=pick.position,
                            serial=pick.serial,
                            spools=group_spools(read.filaments, spools, group_id),
                        )
                        for group_id, pick in ordered
                    ],
                )
                if ordered
                else None
            )
        except Exception as exc:
            # Never str(exc) or a traceback: an error's text can carry a serial (§7).
            logger.warning(
                RACK_PICK_FALLBACK,
                extra={"printer_id": printer_id, "stage": stage, "error": type(exc).__name__},
            )
            warnings.append(
                FilamentWarning(
                    kind="rack-left-to-bambuddy", message=f"Rack pick left to Bambuddy: {stage}."
                )
            )
            return None
        # Only once the pick is made: a read that failed above says only why (F8).
        warnings.extend(notes)
        warnings.extend(found)
        return choice

    return choose


def _spools_by_slot(options: FilamentOptions, plan: FilamentPlan) -> dict[int, SpoolOption]:
    """Each plate slot's chosen inventory spool, for the Glow test (spec §3)."""
    by_id = {spool.spool_id: spool for spool in options.spools}
    return {slot.slot_id: by_id[slot.spool_id] for slot in plan.slots if slot.spool_id in by_id}


def _chosen_ids(plan: FilamentPlan) -> dict[int, int]:
    """The id ``plan`` names for each slot, for the rack's Glow reasons (#6876)."""
    return {slot.slot_id: slot.spool_id for slot in plan.slots}


def _chosen_colours(
    plan: FilamentPlan, inventory: Inventory, status: PrinterStatus | None
) -> dict[int, str]:
    """The colour of each id ``plan`` names, for the copy the run prints (#476): a tray
    chosen for itself prints in the tray's (#2164), an SB spool in its own (#6262 Task 7)."""
    ids = [slot.spool_id for slot in plan.slots]
    wanted = set(ids)
    colours = {
        row.spool.number: colour
        for row in inventory
        if row.spool.number in wanted
        and (colour := normalise_colour(row.spool.effective.rgba)) is not None
    }
    return colours | tray_colours(ids, status)


class InventoryPresets:
    """`filament/presets.py` `SpoolPresetSource` on Bambuddy's path (#6262 Task 7): the
    chosen SB spools' presets from ``reads``, and each one's Bambuddy spool from the rows
    the run read already (`FilamentInventorySpool.bb_spool_id`), so no second read names
    the links."""

    def __init__(self, reads: SbSpoolReads, rows: Inventory) -> None:
        self._reads = reads
        self._links = {
            row.spool.number: row.bb_spool_id for row in rows if row.bb_spool_id is not None
        }

    async def presets(self, numbers: Sequence[int]) -> dict[int, list[EffectivePreset]]:
        return await self._reads.presets(numbers)

    async def bb_spools(self, numbers: Sequence[int]) -> dict[int, int]:
        return {number: self._links[number] for number in numbers if number in self._links}


#: The SB spools a plan names, as numbers, the printer model their presets are read for,
#: and that read (`read_spool_presets`), all started before the plan's options are built.
EarlyPresets = tuple[
    Awaitable[list[int]], Awaitable[str], Awaitable[dict[int, list[EffectivePreset]]]
]


async def read_spool_presets(
    client: BambuddyClient | None,
    numbers: list[int],
    size: str,
    presets: SpoolPresetSource | None,
    model: str = PRINTER_MODEL,
) -> dict[int, list[EffectivePreset]]:
    """The presets of SB spools ``numbers`` for ``model`` and the nozzle ``size``, as
    :func:`resolve_plates` reads them: each spool's effective ones from ``presets``, and
    for one with no row for ``model`` and ``size`` that is linked to a Bambuddy spool,
    Bambuddy's rows for that spool, read only with a ``client``."""
    # Here, not at the top: see the `TYPE_CHECKING` import.
    from scadbuddy.filament.presets import preset_for

    spool_presets: dict[int, list[EffectivePreset]] = {}
    links: dict[int, int] = {}
    if presets is not None and numbers:
        spool_presets = {
            number: list(rows) for number, rows in (await presets.presets(numbers)).items()
        }
        lacking = [
            number
            for number in numbers
            if preset_for(spool_presets.get(number, []), model, size) is None
        ]
        if client is not None and lacking:
            links = await presets.bb_spools(lacking)
    # Each lacking SB spool's linked Bambuddy spool. A tray chosen for itself (#2164) with
    # no SB spool has no presets of its own.
    bambuddy = sorted(links.items())
    # Concurrently (#4196); settled in key order, so a failure is the one the serial reads raised.
    # A body's plan is not capped, only matched to the inventory, so this call caps one
    # plan's fan-out at SPOOL_PRESET_READS reads at a time. Not a bound on Bambuddy's
    # load, which every API replica and the print worker share (#4213).
    gate = asyncio.Semaphore(SPOOL_PRESET_READS)

    async def bambuddy_presets(spool_id: int) -> list[EffectivePreset]:
        if client is None:
            # Links are read only with a client: a client-less (native) run reads nothing
            # of Bambuddy.
            raise TypeError(
                f"spool {spool_id}'s presets are Bambuddy's: reading them needs a client"
            )
        async with gate:
            rows = await client.spool_filament_presets(spool_id)
        # As SB rows the resolver reads (F1), never the spool's own (``overridden``): a
        # row for no model or nozzle names no key, so it never matched.
        return [
            EffectivePreset(
                printer_model=row.printer_model,
                nozzle_diameter=row.nozzle_diameter,
                slicer_filament=row.slicer_filament,
                slicer_filament_name=row.slicer_filament_name,
                overridden=False,
            )
            for row in rows
            if row.printer_model is not None and row.nozzle_diameter is not None
        ]

    read = await asyncio.gather(
        *(bambuddy_presets(bb_id) for _, bb_id in bambuddy), return_exceptions=True
    )
    for (key, _), result in zip(bambuddy, read, strict=True):
        spool_presets[key] = [*spool_presets.get(key, []), *settled(result)]
    return spool_presets


def native_not_loaded(plan: FilamentPlan, printer_name: str | None) -> list[str]:
    """A native run's refusal of each SB spool ``plan`` names after `trays.held_tray_plan`
    (#8683): the spools no tray of the printer holds, which a run with
    ``force_colour_match`` off cannot map to a tray. With it on, the run waits for them."""
    return [not_loaded_refusal(number, printer_name) for number in unheld_numbers(plan)]


#: The models on which no file that ScadBuddy slices is started through Bambuddy. Over the
#: LAN ScadBuddy maps the H3C's trays and hotends itself (`printers/ams_mapping.py`,
#: `rack/direct.py`, #10333); Bambuddy picks its own, which nobody has tried on an H3C from here.
NO_BAMBUDDY_START = frozenset({"H3C"})


def start_refusal(model: str | None, printer_name: str | None) -> str | None:
    """Why a run of a file ScadBuddy slices cannot be started on this printer through
    Bambuddy, or ``None``. Only the start: slicing, a quote and the printer export need no
    mapping."""
    if resolver_model(model) not in NO_BAMBUDDY_START:
        return None
    name = printer_name or "this printer"
    return (
        f"ScadBuddy can't start a print on {name} through Bambuddy. Link the printer over the "
        "LAN in Settings, Printers, and print it that way. Slicing for it works."
    )


def hotend_refusal(
    status: PrinterStatus | None, plan: FilamentPlan, choices: PrintChoices
) -> str | None:
    """Why a print from ``plan``'s trays cannot start on a printer whose AMS slots each feed
    one hotend (the H3C, `rack/direct.py`): a slot whose hotend is not of the size and flow
    chosen. ``None`` on any other printer. The start judges the sliced file itself again
    (`printers/print_activities.py` ``_refuse_hotends``)."""
    if status is None:
        return None
    nozzle = choices.nozzles[0]
    refused = hotend_refusals(
        status,
        [
            SlicedFor(slot.slot_id, slot.spool_id, nozzle.size, VOLUME_TYPE[nozzle.flow])
            for slot in plan.slots
        ],
    )
    return " ".join(refused) or None


def sliced_hotend_refusal(
    source: PrintSource, prepared: PreparedRun, plan: FilamentPlan
) -> str | None:
    """:func:`hotend_refusal` for a file that is sliced already (#11791), by the nozzles the
    file itself names on the plates it prints: what the start refuses it for
    (`rack.direct.file_refusals`). ``None`` on a printer whose AMS slots pick no hotend, and
    for a file whose nozzles are not known here (Bambuddy answered its slots, or an older
    API read them): the start judges it."""
    status = prepared.printer_status
    if status is None or not (
        direct_unit(status) is not None or has_one_extruder(prepared.printer_model)
    ):
        return None
    local = source.local if isinstance(source, LibrarySource) else None
    if local is None or local.profile is None or local.version < SLOT_NOZZLES_VERSION:
        return None
    trays = {slot.slot_id: slot.spool_id for slot in plan.slots}
    refused: list[str] = []
    for plate_id in prepared.plate_ids:
        plate = local.profile.plate(plate_id)
        refused += file_refusals(
            status,
            prepared.printer_name or "this printer",
            trays,
            None if plate is None else plate.slot_nozzles,
        )
    return " ".join(dict.fromkeys(refused)) or None


def chosen_numbers(spools: Iterable[tuple[int, int | None]], plan: FilamentPlan) -> list[int]:
    """The SB numbers of the spools ``plan`` names, sorted. ``spools`` are (spool id, SB
    number) pairs; a pair whose spool id ``plan.slots`` names gives its number, and the
    last pair for a spool id wins. `resolve_plates` passes its options and
    `_plan_numbers` the unarchived inventory rows, so the check's early read and the
    read it replaces name the same spools (#6611)."""
    wanted = {slot.spool_id for slot in plan.slots}
    chosen = {spool_id: number for spool_id, number in spools if spool_id in wanted}
    return sorted({number for number in chosen.values() if number is not None})


async def resolve_plates(
    client: BambuddyClient | None,
    plate_ids: list[int],
    per_plate: list[FilamentOptions],
    plan: FilamentPlan,
    choices: PrintChoices,
    catalogue: Catalogue,
    *,
    model: str = PRINTER_MODEL,
    presets: SpoolPresetSource | None = None,
    slot_presets: Mapping[int, Sequence[EffectivePreset]] | None = None,
    slot_colours: Mapping[int, str] | None = None,
    early: EarlyPresets | None = None,
) -> tuple[list[Resolved], list[str]]:
    """Each plate resolved for ``plan`` on a printer of ``model``, and every slot refusal
    among them in the run's own words: what :func:`plan_run` refuses with, and what
    :func:`check_print` reports (#1050). A spool the inventory lacks resolves as no spool
    chosen, so its presets are not read: Bambuddy would answer for a spool it does not
    have with an error.

    Each chosen SB spool's presets (a tray's SB spool included, #6262 F1, F10) are its
    effective ones (`filament.presets.effective_presets`), read from ``presets``. One with
    no row for ``model`` and the chosen nozzle that is linked to a Bambuddy spool takes
    Bambuddy's rows for that spool, read only with a ``client``: a native run has none
    and reads nothing of Bambuddy. A Bambuddy-path row is an SB spool too (Task 7), so it
    reads its presets the same way. ``slot_presets`` are a storefront price's filament
    types' presets, by slot id (#6574, ``resolver.resolve``), and ``slot_colours`` the
    colours a spool-less slot takes, by slot id (#6710). ``early`` is the check's
    read of the chosen spools' presets, started once the inventory was read (#4196):
    awaited here in place of a new read when it read the same spools for the same model,
    so it fails where a new read would."""
    # Read once for every plate: the plan's spools are the same on every plate.
    numbers = chosen_numbers(
        ((spool.spool_id, spool.sb_number) for options in per_plate for spool in options.spools),
        plan,
    )
    spool_presets = await (
        early[2]
        if early is not None and await early[1] == model and await early[0] == numbers
        else read_spool_presets(client, numbers, choices.nozzles[0].size, presets, model)
    )
    every: list[Resolved] = []
    errors: list[str] = []
    for plate_id, options in zip(plate_ids, per_plate, strict=True):
        resolved = resolve(
            options,
            plan,
            choices,
            catalogue,
            spool_presets,
            model=model,
            slot_presets=slot_presets,
            slot_colours=slot_colours,
        )
        for error in resolved.errors:
            message = (
                f"Plate {plate_id}: {error.message}"
                if error.slot_id is not None and len(plate_ids) > 1
                else error.message
            )
            if message not in errors:
                errors.append(message)
        every.append(resolved)
    return every, errors


async def _slot_errors(
    client: BambuddyClient | None,
    source: PrintSource,
    request: PrintRunRequest,
    prepared: PreparedRun,
    *,
    inventory: Inventory | None = None,
    native: bool = False,
    held: HeldTrays | None = None,
    presets: SpoolPresetSource | None = None,
    reads: SbSpoolReads | None = None,
    printer_reads: PrinterReads | None = None,
    early_presets: EarlyPresets | None = None,
) -> tuple[list[str], list[Resolved], list[FilamentOptions]]:
    """The run's slot refusals for ``request`` (with each plate's resolution, which the
    check's filament baselines read, and its slots and spools, which the file's own
    settings are fitted to), judged before anything is uploaded for it
    (#1050): read from a copy Bambuddy already has, which has the same slots as the one
    the run prints, as :func:`filament_options` reads them. An output's slots and a
    library file's are read from the file itself (#2720, #2550); with neither and no copy
    there is nothing to read without an upload, and the run still judges the slots
    after its own. ``inventory`` is the check's own read, when it made one (#2722); else
    Bambuddy's path reads the SB spools from ``reads`` (#6262 Task 7).
    ``held`` names a native run's SB spool in each tray and ``presets`` reads their
    presets (#6262), as the dialog and the run read them. ``printer_reads`` are the
    check's own reads of the printer and its inventory-remain, started beside
    `prepare_run` (#4196), and ``early_presets`` its read of the plan's spools' presets
    (`resolve_plates` ``early``)."""
    if source.is_sliced or prepared.catalogue is None:
        # Nothing resolves a preset for a sliced file (#2671); Bambuddy maps its slots.
        return [], [], []
    read_file = await source.file_read_already(client)
    if read_file is None:
        return [], [], []
    per_plate = await gather_plate_options(
        client,
        library_file_id=read_file.id,
        printer_id=prepared.printer_id,
        plate_ids=prepared.plate_ids,
        fallback_colours=list(source.colours),
        own_colours=read_file.own_colours,
        inventory=None if native else inventory,
        known=await known_slots(source),
        native=source.native,
        # A native run's choices are its report's trays (D1), as the run resolves them.
        trays_from=prepared.printer_status if native else None,
        held=held if native else None,
        reads=reads,
        nozzle=request.choices.nozzles[0].size,
        printer_reads=None if native else printer_reads,
    )
    if not native:
        per_plate = [
            with_trays(options, prepared.printer_status, prepared.printer_id)
            for options in per_plate
        ]
    resolved, errors = await resolve_plates(
        client,
        prepared.plate_ids,
        per_plate,
        request.filament_plan,
        request.choices,
        prepared.catalogue,
        model=resolver_model(prepared.printer_model),
        presets=presets,
        early=None if native else early_presets,
    )
    return errors, resolved, per_plate


def _names_a_printer(
    request: PrintRunRequest, settings: StoredSettings, printers: PrinterStore | None
) -> bool:
    """Whether ``request`` names a printer, or one is configured: else
    :func:`check_print` has nothing to judge."""
    named = request.printer is not None and printers is not None
    return (
        named or (request.printer_id or settings.printer_id or settings.default_printer) is not None
    )


#: How long a print check waits for a file's mesh repair (#10166), seconds. A large
#: file's repair takes longer (the measured numbers are in `render/repair.py`): the
#: check then answers ``mesh_repair_pending``, and the repair goes on for the next check
#: to read.
CHECK_REPAIR_WAIT_S = 5.0
#: The repairs the checks started and that still run, by the file's
#: `render/repair.py` `repair_key`.
_CHECK_REPAIRS: dict[str, asyncio.Task[tuple[bytes, RepairReport]]] = {}
#: When each of those was started here. The repairer's own time of the run
#: (`render/repair.py` `started_at`) is used before this one.
_CHECK_REPAIR_STARTS: dict[str, datetime] = {}


def _repair_ended(key: str, ended: asyncio.Task[tuple[bytes, RepairReport]]) -> None:
    if _CHECK_REPAIRS.get(key) is ended:
        del _CHECK_REPAIRS[key]
        _CHECK_REPAIR_STARTS.pop(key, None)
    if not ended.cancelled() and ended.exception() is not None:
        # Read here, so a failure no check waited for is logged once, with its cause.
        logger.error("the mesh repair for a print check failed", exc_info=ended.exception())


class RepairChecked(NamedTuple):
    """What :func:`check_repair` found."""

    #: What the repair changes; ``None`` when it is not asked for or still runs.
    report: RepairReport | None = None
    #: The repair still runs.
    pending: bool = False
    #: The repaired file, for the tower check to lay out; ``None`` with no report, and
    #: for a repaired file too large to keep (`render/repair.py` `REPAIRED_LARGEST`).
    repaired: bytes | None = None
    #: When the run that is ``pending`` started; ``None`` when nothing is pending.
    started_at: datetime | None = None

    def running_s(self) -> float | None:
        """How long the pending run has run, in seconds."""
        if self.started_at is None:
            return None
        return max(0.0, (datetime.now(UTC) - self.started_at).total_seconds())


class RepairAsked(Protocol):
    """What :func:`check_repair` reads of a request: a run's, or the analyzers'
    (#10191, `analyzers/context.py` `AnalysisRequest`)."""

    @property
    def repair_mesh(self) -> bool | None: ...


async def check_repair(
    client: BambuddyClient | None, source: PrintSource, request: RepairAsked
) -> RepairChecked:
    """What the print's "Repair the mesh" changes in ``source`` (#10166,
    `render/repair.py` `repaired_3mf`), from the source's one fetch, whether the repair
    still runs, and the repaired file. There is no report when the request does not ask
    for the repair, for a sliced file, for one with no bytes, and while the repair runs.

    The repair runs where the process's repairs run (`render/repair.py` `repairer`,
    #10190: on a deployment the render worker, which every API replica and the print
    worker share one run and one kept file of), else in a thread here.
    The check never runs the repair in its own time: it starts it, waits
    :data:`CHECK_REPAIR_WAIT_S`, and answers pending when the repair takes longer. That
    repair runs on, and each later check waits for the same one. The repaired file goes
    to :func:`check_tower` from here, so the tower check runs no repair either. The
    repair is kept by the file (`render/repair.py` `_REPAIRED`), so the send uses this
    run; a file whose kept repair was dropped for newer ones is repaired again, as a
    pending check. A repaired file too large to keep (`REPAIRED_LARGEST`) keeps its
    report only: a later check answers that report and starts no repair, each check's
    tower check lays out the file as found, and the send repairs it again. A repair the
    process's repairer could not run (`RepairUnavailableError`) is the report
    ``skipped: unavailable`` with the repairer's reason as its ``detail`` and no
    repaired file, kept nowhere: the next check asks again. :func:`repair_errors`
    makes it one of the check's ``errors`` (#10219)."""
    if request.repair_mesh is not True or source.is_sliced:
        return RepairChecked()
    payload = await source.fetched_3mf(client)
    if payload is None:
        return RepairChecked()
    key = await asyncio.to_thread(repair_key, payload)
    running = _CHECK_REPAIRS.get(key)
    if running is not None and running.get_loop() is not asyncio.get_running_loop():
        running = None  # another event loop's (a test's earlier app): not awaitable here
    if running is None:
        kept = kept_repair(key)
        if kept is not None:
            return RepairChecked(kept[1], False, kept[0])
        report_only = kept_report(key)
        if report_only is not None:
            return RepairChecked(report_only, False, None)
        running = asyncio.create_task(
            traced_thread("print_check.mesh_repair", repaired_3mf, payload)
            if repairer() is None
            else mesh_repaired(payload)
        )
        _CHECK_REPAIRS[key] = running
        _CHECK_REPAIR_STARTS[key] = datetime.now(UTC)
        running.add_done_callback(partial(_repair_ended, key))
    done, _ = await asyncio.wait({running}, timeout=CHECK_REPAIR_WAIT_S)
    if not done:
        # The run's own start where the repairer read it (one run for every replica),
        # else when this process started the repair.
        started = repair_started_at(key) or _CHECK_REPAIR_STARTS.get(key)
        return RepairChecked(pending=True, started_at=started)
    try:
        repaired, report = running.result()
    except RepairUnavailableError as unavailable:
        # The check goes on with the file as found, says the repair was not run and
        # holds Print (`repair_errors`); a print runs the repair itself, and fails
        # while it cannot.
        logger.warning("a print check's mesh repair could not be run: %s", unavailable)
        return RepairChecked(
            RepairReport(skipped="unavailable", detail=repair_reason(unavailable)), False, None
        )
    if too_large_to_keep(repaired):
        # Every check of such a file judges the tower on the file as found.
        return RepairChecked(report, False, None)
    return RepairChecked(report, False, repaired)


def repair_errors(repair: RepairChecked) -> list[str]:
    """What a check refuses the print for when the repair it asks for could not be run
    (#10219): the print would end with `send.MeshRepairNotRunError` at its slice, so
    the dialog holds Print and starts no preview slice, as for any other of the
    check's ``errors``. Empty for every other end of :func:`check_repair`: a file the
    repair left as it is for its size, its layout or a failed read prints as found."""
    report = repair.report
    if report is None or report.skipped != "unavailable":
        return []
    reason = report.detail or "the repair could not be run"
    return [
        "The mesh repair could not run, so this print cannot start with "
        f'"Repair the mesh" on: {reason}. '
        'Check again in a minute, or turn off "Repair the mesh" to print the file as it is.'
    ]


async def check_tower(
    client: BambuddyClient | None,
    source: PrintSource,
    request: PrintRunRequest,
    printer_model: str | None,
    repaired: bytes | None = None,
) -> TowerCheck | None:
    """The prime tower of ``source`` for ``request`` on a ``printer_model``, judged before
    the slice (#6758, :func:`~scadbuddy.bambuddy.tower_check.tower_check`): the tower the
    request chooses (``prime_tower``, ``process_overrides``) over the template's
    ``print_settings``, on the file as the run lays it out, for the plates it prints.
    ``repaired`` is :func:`check_repair`'s repaired file for a request that repairs the
    mesh (#10166): the run lays that file out, and the repair can move an object's box,
    by which the layout centres it. It
    reads the source's one fetch, which the check reads anyway. ``None`` for a sliced
    file, one with no bytes to lay out, or no printer model."""
    if source.is_sliced or printer_model is None:
        return None
    payload = repaired if repaired is not None else await source.fetched_3mf(client)
    if payload is None:
        return None
    with span("print_check.tower_check"):
        return await tower_checked(
            payload,
            plate_for(printer_model),
            choice=request.prime_tower,
            overrides=tower_overrides(request),
            template=source.print_settings,
            plates=request.asked_plates(),
        )


#: How long a print check waits for the tower's judgement (#10194), seconds. The
#: layout of a large file takes longer (measured in `docs/features/print-dialog-and-slicing.md`,
#: "The check answers before the slow parts"): the check then answers
#: ``prime_tower_pending``, and the judgement goes on for the next check to read.
CHECK_TOWER_WAIT_S = 3.0
#: The tower judgements the checks started, by what decides them (:func:`_tower_key`):
#: the ones that still run, and the ones that ended after their check stopped waiting,
#: kept until a check reads them. At most :data:`TOWERS_KEPT`, the oldest ended first out.
_TowerKey = tuple[str, str, str]
_CHECK_TOWERS: OrderedDict[_TowerKey, asyncio.Task[TowerCheck | None]] = OrderedDict()
TOWERS_KEPT = 32
#: How many judgements may run at one time. A judgement lays out the whole file (in a
#: child process or a thread, `tower_check.tower_checked`) and outlives its request,
#: and each tower choice the dialog sends is a new one.
#: Past this, a check answers pending and starts nothing; a later check starts it.
TOWERS_RUNNING = 2
#: The judgements whose work still runs, whatever :data:`_CHECK_TOWERS` holds: the cap
#: counts these. A judgement is never cancelled, because a cancel would end the task
#: and leave a layout's thread running uncounted. So a judgement leaves this set only
#: when its work has ended.
_TOWER_WORK: set[asyncio.Task[TowerCheck | None]] = set()
#: The checks that wait for each judgement now.
_TOWER_WAITERS: Counter[_TowerKey] = Counter()


#: How long a judgement that the file's layout refused (`send.LayoutRefusedError`) answers
#: the next checks of the same file, printer and tower choices, seconds (#10311). The
#: dialog reads the check again with each settled choice, and a file's own fault (a 422) is
#: the same each time: within this time no layout runs for it again. A ``layout_failed``
#: refusal is ScadBuddy's own fault, which may pass, so it is not kept (#10331).
TOWER_REFUSAL_KEPT_S = 60.0
#: Those refusals, with when each was made (:data:`tower_clock`); at most
#: :data:`TOWERS_KEPT`, the oldest first out.
_TOWER_REFUSALS: OrderedDict[_TowerKey, tuple[float, str]] = OrderedDict()
tower_clock: Callable[[], float] = time.monotonic
"""The clock a kept refusal ages by; a test puts its own in its place."""


def _kept_refusal(key: _TowerKey) -> str | None:
    """The refusal kept for ``key`` while it is younger than
    :data:`TOWER_REFUSAL_KEPT_S`; an older one is dropped."""
    kept = _TOWER_REFUSALS.get(key)
    if kept is None:
        return None
    if tower_clock() - kept[0] >= TOWER_REFUSAL_KEPT_S:
        del _TOWER_REFUSALS[key]
        return None
    return kept[1]


def _keep_refusal(key: _TowerKey, refusal: str) -> None:
    _TOWER_REFUSALS[key] = (tower_clock(), refusal)
    _TOWER_REFUSALS.move_to_end(key)
    while len(_TOWER_REFUSALS) > TOWERS_KEPT:
        _TOWER_REFUSALS.popitem(last=False)


def forget_tower_checks() -> None:
    """Drop every tower judgement a check started or kept, and every kept refusal. A
    judgement that still runs stays counted until it ends."""
    _CHECK_TOWERS.clear()
    _TOWER_WAITERS.clear()
    _TOWER_REFUSALS.clear()


class TowerChecked(NamedTuple):
    """What :func:`check_tower_soon` found."""

    #: The judgement; ``None`` with no tower to judge, and while ``pending``.
    check: TowerCheck | None = None
    #: The judgement still runs.
    pending: bool = False
    #: Why the file could not be laid out for the judgement (`send.LayoutRefusedError`,
    #: #10311), in the refusal's words; ``None`` when it was.
    refused: str | None = None


def tower_errors(tower: TowerChecked) -> list[str]:
    """What a check refuses the print for when the file's layout raised (#10311): the
    print would end with the same `send.LayoutRefusedError` at its plan, so the dialog
    holds Print and starts no preview slice. Empty for every other end of
    :func:`check_tower_soon`."""
    return [] if tower.refused is None else [tower.refused]


def _tower_key(
    payload: bytes, request: PrintRunRequest, source: PrintSource, model: str
) -> _TowerKey:
    """What decides :func:`check_tower`'s answer for ``payload``. Blocking (a hash)."""
    asked = {
        "choice": None
        if request.prime_tower is None
        else request.prime_tower.model_dump(mode="json"),
        "overrides": tower_overrides(request),
        "template": source.print_settings,
        "plates": request.asked_plates(),
    }
    return repair_key(payload), model, json.dumps(asked, sort_keys=True, default=str)


def _tower_ended(key: _TowerKey, ended: asyncio.Task[TowerCheck | None]) -> None:
    if ended.cancelled():
        failure = None
    else:
        # A file that cannot be laid out is an answer (`TowerChecked.refused`), kept as
        # one until a check reads it.
        failure = ended.exception()
        failure = None if isinstance(failure, LayoutRefusedError) else failure
    if isinstance(failure, TowerLayoutBusyError):
        # Nothing was judged and nothing is wrong with the file: not kept, so the next
        # check of the key starts the layout again.
        if _CHECK_TOWERS.get(key) is ended and not _TOWER_WAITERS[key]:
            del _CHECK_TOWERS[key]
    elif failure is not None:
        # The exception is read here, so asyncio does not report it as never retrieved.
        # A check that waits raises it to its own request, which logs it, so the
        # judgement is dropped. With no check waiting it is logged here and kept: the
        # next check of the key raises it, and does not start a judgement that fails
        # the same way at each poll.
        if _TOWER_WAITERS[key]:
            if _CHECK_TOWERS.get(key) is ended:
                del _CHECK_TOWERS[key]
        else:
            logger.error("a print check's tower judgement failed", exc_info=failure)
    kept = [each for each, task in _CHECK_TOWERS.items() if task.done()]
    for each in kept[: max(0, len(_CHECK_TOWERS) - TOWERS_KEPT)]:
        del _CHECK_TOWERS[each]


def _room_for_tower() -> bool:
    """Whether one more judgement may start: fewer than :data:`TOWERS_RUNNING` still
    run. A judgement of a tower choice the dialog has left counts until its work has
    ended (a layout in a child process or a thread, `tower_check.tower_checked`), so a
    caller cannot start layouts past the cap by asking for many files or choices. A task
    of a closed event loop (a test's earlier app) never ends and is not counted."""
    loop = asyncio.get_running_loop()
    for task in [task for task in _TOWER_WORK if task.done() or task.get_loop() is not loop]:
        _TOWER_WORK.discard(task)
    return len(_TOWER_WORK) < TOWERS_RUNNING


async def check_tower_soon(
    client: BambuddyClient | None,
    source: PrintSource,
    request: PrintRunRequest,
    printer_model: str | None,
    repaired: bytes | None = None,
) -> TowerChecked:
    """:func:`check_tower`, never in the check's own time (#10194): the check starts the
    judgement, waits :data:`CHECK_TOWER_WAIT_S`, and answers pending when the file's
    layout takes longer. That judgement runs on, and the next check of the same file,
    printer and tower choices reads it (a judgement is read once, then judged again from
    the kept layout: `bambuddy/tower_check.py` `_LAID_OUT`, or the process's layouts'
    own kept file). A layout that a busy server did not end
    (`tower_check.TowerLayoutBusyError`) is pending too, and the next check starts it
    again. A file whose layout raised is `TowerChecked.refused` (#10311); a fault of the
    file is kept for :data:`TOWER_REFUSAL_KEPT_S` so the checks that follow start no layout
    of it, and a ``layout_failed`` one is not (#10331)."""
    if source.is_sliced or printer_model is None:
        return TowerChecked()
    payload = repaired if repaired is not None else await source.fetched_3mf(client)
    if payload is None:
        return TowerChecked()
    key = await asyncio.to_thread(_tower_key, payload, request, source, printer_model)
    refusal = _kept_refusal(key)
    if refusal is not None:
        return TowerChecked(refused=refusal)
    running = _CHECK_TOWERS.get(key)
    if running is not None and running.get_loop() is not asyncio.get_running_loop():
        running = None  # another event loop's (a test's earlier app): not awaitable here
    if running is None:
        if not _room_for_tower():
            return TowerChecked(pending=True)
        # The bytes go with the task: the request's client is closed by the time it ends.
        running = asyncio.create_task(check_tower(None, source, request, printer_model, payload))
        _CHECK_TOWERS[key] = running
        _TOWER_WORK.add(running)
        running.add_done_callback(_TOWER_WORK.discard)
        running.add_done_callback(partial(_tower_ended, key))
    _TOWER_WAITERS[key] += 1
    try:
        done, _ = await asyncio.wait({running}, timeout=CHECK_TOWER_WAIT_S)
    finally:
        _TOWER_WAITERS[key] -= 1
        if not _TOWER_WAITERS[key]:
            del _TOWER_WAITERS[key]
    if not done:
        return TowerChecked(pending=True)
    if _CHECK_TOWERS.get(key) is running:
        del _CHECK_TOWERS[key]
    try:
        return TowerChecked(running.result())
    except TowerLayoutBusyError:
        # The server did not end the layout in its time: a later check starts it again.
        return TowerChecked(pending=True)
    except LayoutRefusedError as refused:
        if refused.extensions["reason"] != "layout_failed":
            _keep_refusal(key, refused.detail)
        return TowerChecked(refused=refused.detail)


def _refused_check(error: RunRefusalError) -> PrintCheck:
    """The check that says the run's refusal as an error."""
    return PrintCheck(errors=[error.detail])


async def check_print(
    client: BambuddyClient | None,
    source: PrintSource,
    settings: StoredSettings,
    request: PrintRunRequest,
    *,
    rack: RackUsage | None = None,
    printers: PrinterStore | None = None,
    reports: PrinterReportStore | None = None,
    catalogue: ReadCatalogue | None = None,
    profiles: Profiles | None = None,
    process_values: bool = False,
    sb_trays: FilamentInventory | None = None,
    sb_presets: SpoolPresetSource | None = None,
    sb_reads: SbSpoolReads | None = None,
    listing: Awaitable[list[Printer]] | None = None,
    unknown_trays: UnknownSpoolReads | None = None,
) -> PrintCheck:
    """What the run would refuse for ``request``, with nothing uploaded, sliced or queued.

    It is :func:`prepare_run` itself (#760), so the check makes every refusal the run
    makes before it answers 202 — no plate, a printer the resolver cannot serve, choices
    the catalogue refuses — in the run's own words. It no longer refuses by the mounted
    nozzles (#768): the maintainer's test print, 2026-09-29, printed a two-colour 0.2 mm
    slice through the one 0.2 mm nozzle. It warns only of a side the slice may use whose
    mounted nozzle of the size is not of the flow sliced there (#723, #797, #484), and
    not of the rack side once the preview picks it a hotend (#1238). The run's slot
    refusals (no spool, an override Bambuddy lacks) are judged from a copy Bambuddy
    already has, so they are errors here before the run uploads (#1050). The dialog
    sends no check before its choices read, which is what makes that copy. Only the
    run's own refusals (:class:`RunRefusalError`) and slot refusals become ``errors``: a
    failed read of Bambuddy, the slot reads included, fails the check, as it would fail
    the run. With no printer chosen or configured there is nothing to judge, and the
    run says why. For a plan with slots that includes the inventory read (#2722): a
    failed spool or assignment read fails the check, where the rack preview alone used
    to swallow it and preview nothing, since the run would fail on the same read.
    ``catalogue`` is where the presets are read from, the dialog's kept copy of
    Bambuddy's (#4196): the check slices nothing, so it judges the choices against what
    the dialog's choices read, and only the run reads them fresh. A dialog served
    natively offers the image's catalogue instead, and its check still reads Bambuddy's.
    So everything the check derives from its :class:`PreparedRun` judges a copy that may
    be old: never hand a check's ``PreparedRun`` to a run.

    ``printers`` and ``reports`` are the registry, read as the run reads it (#4442 I2):
    a ``printer`` it refuses is an error here in the run's words, and on the LAN path
    the status judged is the LAN report's. An API that cannot open access codes (no
    KEK) is the run's 503, raised as it is. Like the run, a check makes the registry row
    of a Bambuddy printer that has none (`PrinterStore.ensure_bambuddy`): that row is the printer's
    identity, made once and idempotently, as the printers read makes it
    (`printers_now`), so a check that writes it changes nothing a run would not.

    On a printer a run reaches natively (`run_route`, plan 2026-10-18 D2) the check is
    the native run's own, and reads nothing of Bambuddy (D3): the image's presets
    (``profiles``, D5), the report's trays (D1) and ``source``'s native library for the
    folder (D6). ``client`` is used only off that path.

    ``process_values`` asks for the process's values of the part settings too
    (``PrintCheck.process_part_settings``, #5627): only a dialog showing its "Settings
    for this colour" asks, since the read can be one more Bambuddy call.

    ``sb_trays`` and ``sb_presets`` read ScadBuddy's own spools (#6262): the SB spool in
    each tray of a native run, and the chosen spools' presets, as the dialog reads them;
    ``sb_reads`` the spools Bambuddy's path offers (Task 7), and the SB numbers of the
    Bambuddy spools an older plan names (`sb_plan`). ``listing`` is Bambuddy's printer
    list, when the caller started that read already (`check_for_library`)."""
    if not _names_a_printer(request, settings, printers):
        return PrintCheck()
    route: RunRoute | None = None
    if printers is not None and native_backends(settings):
        try:
            with span("print_check.route"):
                route = await run_route(
                    settings,
                    printers,
                    reports,
                    printer=request.printer,
                    printer_id=request.printer_id,
                    say_fallback=False,
                    asked=request.path,
                )
        except RunRefusalError as error:
            return _refused_check(error)
    refusal = asked_path_refusal(request, route is not None and route.native)
    if refusal is not None:
        return PrintCheck(errors=[refusal])
    if route is not None and route.native:
        # A large file's facts, read in a fact worker before the readers ask (#10293).
        # Only here: a native source's file is the store's, read with no Bambuddy call.
        with span("print_check.file_facts"):
            await warm_facts(await _own_file(source), checks_in_child)
        start_only = StartOnly()
        checked = await _native_check(
            source,
            settings,
            request,
            route,
            start_only,
            rack=rack,
            profiles=profiles,
            process_values=process_values,
            sb_trays=sb_trays,
            sb_presets=sb_presets,
            unknown_trays=unknown_trays,
        )
        return start_only.said(checked)
    client = bambuddy_client(client)
    # A plan from before #6262 Task 7 names Bambuddy spools: read as SB numbers (F14).
    request = request.model_copy(
        update={"filament_plan": await sb_plan(request.filament_plan, sb_reads)}
    )
    # The 3MF's download and the inventory wait on nothing `prepare_run` reads, so they
    # are read beside it (#4196): awaited after it in the order they were read in, so a
    # failure surfaces where it did, and cancelled when it refuses. One inventory
    # read for the plan, the rack, the slot refusals and the spool warnings (#2722);
    # none for a plan with no slots, whose slot refusals read their own. Every read of the
    # 3MF, `prepare_run`'s included, waits on the source's one fetch, even while it runs,
    # and its failure (out of memory, #4581 review) answers them all
    # (`test_a_library_files_check_fetches_the_file_once`). Started before the check
    # knows whether it refuses, these reads may reach Bambuddy on a refused check too: the
    # inventory's spools and assignments may already be asked for, then are cancelled,
    # and a fetch no other read waits on stops with its task.
    laying_out = None if source.is_sliced else asyncio.create_task(source.states_nozzles(client))
    reading = (
        asyncio.create_task(read_inventory(client, sb_reads))
        if request.filament_plan.slots and not source.is_sliced
        else None
    )
    # The printer the request names, judged once for `prepare_run` and the reads below.
    naming = asyncio.create_task(
        _named_printer(request.printer, request.printer_id, settings, printers)
    )
    # The printer and its inventory-remain, which the slot refusals read, wait only on
    # which printer it is (#4196): read beside `prepare_run`, as the 3MF and the spools
    # are, and dropped as they are. An output with no slots to read (`_slot_errors`)
    # drops them unread, and they may reach Bambuddy then too.
    hardware = (
        None
        if source.is_sliced
        else (
            asyncio.create_task(_read_named(naming, client.printer)),
            asyncio.create_task(_read_named(naming, client.inventory_remain)),
        )
    )
    # The plan's spools' presets wait only on the inventory and which printer it is
    # (#4196): read beside `prepare_run`, and awaited by the slot refusals where they read them,
    # so they fail where they did. Dropped as the reads above are.
    early_tasks: list[asyncio.Task[Any]] = list(hardware or ())
    early_presets: EarlyPresets | None = None
    if reading is not None and sb_presets is not None:
        numbering = asyncio.create_task(_plan_numbers(reading, request.filament_plan))
        modelling = asyncio.create_task(_named_model(naming))
        spool_presets = asyncio.create_task(
            _read_spool_presets_after(
                numbering, modelling, client, request.choices.nozzles[0].size, sb_presets
            )
        )
        early_presets = (numbering, modelling, spool_presets)
        early_tasks += [numbering, modelling, spool_presets]
    start_only = StartOnly()
    try:
        with span("print_check.prepare_run"):
            prepared = await prepare_run(
                client,
                source,
                settings,
                request,
                rack=rack,
                refuse_manual_pick=False,
                printers=printers,
                reports=reports,
                catalogue=catalogue,
                naming=naming,
                listing=listing,
                unknown_trays=unknown_trays,
                sb_reads=sb_reads,
                start_only=start_only,
            )
    except BaseException as error:
        await _drop(laying_out, reading, naming, *early_tasks)
        if isinstance(error, RunRefusalError):
            return start_only.said(_refused_check(error))
        if isinstance(error, MemoryError):
            # As the layout's read below (#4576 review): a read of the file that runs out
            # of memory is the check's refusal, never a 500. Logged, as the allocation
            # that failed may not have been a read of the file.
            _log_out_of_memory(source.subject.key, "preparing the run")
            return PrintCheck(errors=[str(ReadOutOfMemoryError())])
        raise
    if laying_out is None:
        # Queued as it is, never refused (#2671): what to set right first is a warning,
        # and there is no nozzle plan, slots or rack side to judge before it.
        return start_only.said(
            PrintCheck(warnings=prepared.warnings + not_resliced(request.prime_tower))
        )
    try:
        with span("print_check.states_nozzles"):
            laid_out = await laying_out
    except BaseException as error:
        await _drop(reading, *early_tasks)
        if isinstance(error, MemoryError):
            # The file too large to hold here (#4562 review): refused as a read of it is,
            # saying how to bound it, never a 500.
            _log_out_of_memory(source.subject.key, "laying out the file")
            return PrintCheck(errors=[str(ReadOutOfMemoryError())])
        raise
    try:
        with span("print_check.inventory"):
            inventory = await reading if reading is not None else None
        with span("print_check.plan_for"):
            nozzle_plan = (
                await plan_for(
                    client,
                    prepared.printer_status,
                    prepared.printer_id,
                    request.filament_plan,
                    request.choices.nozzles,
                    request.choices.sides,
                    inventory=inventory,
                    one_extruder=has_one_extruder(prepared.printer_model),
                )
                if laid_out
                else None
            )
        with span("print_check.rack_preview"):
            rack_view, rack_notes = await rack_preview(
                client,
                request,
                settings,
                printer_id=prepared.printer_id,
                printer=prepared.printer or None,
                status=prepared.printer_status,
                rack=rack,
                laid_out=laid_out,
                nozzle_plan=nozzle_plan,
                inventory=inventory,
            )
        # A refused manual pick still previews the rack, so the dialog can offer another,
        # and is said once: as the error, not again as a rack-manual-partial warning.
        try:
            _check_manual_pick(request, prepared.printer_status, laid_out=laid_out)
        except RunRefusalError as refused:
            errors = [refused.detail]
            start_only.errors.append(refused.detail)
            rack_notes = [note for note in rack_notes if note.kind != "rack-manual-partial"]
        else:
            errors = []
        # The run's 422 after its upload (#1050): every slot refusal, joined as it joins
        # them.
        with span("print_check.slot_errors"):
            slot_errors, resolved, per_plate = await _slot_errors(
                client,
                source,
                request,
                prepared,
                inventory=inventory,
                presets=sb_presets,
                reads=sb_reads,
                printer_reads=hardware,
                early_presets=early_presets,
            )
    finally:
        # Read by the slot refusals, else not wanted: dropped, never left running.
        await _drop(naming, *early_tasks)
    if slot_errors:
        errors.append(" ".join(slot_errors))
    # Before anything reads the source's `print_settings`.
    file_settings = await settle_file_settings(
        source,
        request,
        client,
        printer_model=prepared.printer_model,
        native_slicing=settings.slicer_backend == "native",
        per_plate=per_plate,
    )
    # The one mounted-nozzle advisory kept (#723, #797): a warning, never a refusal. Not
    # for the rack side when the preview picks it a hotend (#1238).
    rack_picked = rack_view is not None and rack_view.position is not None
    with span("print_check.sequence_clearance"):
        objects, clearance = await _sequence_clearance(client, source, request, prepared)
    # One read of the preset's values for the profiles and the supports (#2804 review).
    # A sliced file, the one with no catalogue, has returned above (#2671).
    process = (
        process_preset_for(
            request.choices, prepared.catalogue, resolver_model(prepared.printer_model)
        )
        if prepared.catalogue is not None
        else None
    )
    read = values_for(client, native=None)
    planned: list[FilamentWarning] = []
    if inventory is not None:
        with span("print_check.plan_warnings"):
            planned = plan_warnings(
                request.filament_plan,
                inventory,
                printer_id=prepared.printer_id,
                printer_name=prepared.printer_name,
                status=prepared.printer_status,
                nozzle_plan=nozzle_plan,
                one_plate=len(await source.plate_ids(client)) <= 1,
            )
    presets_read = await _preset_reads(client, source, settings, request, process, read)
    repair = await check_repair(client, source, request)
    # #6758: the tower the request chooses, judged before the slice, on the repaired
    # file when the request repairs it: so not while that repair still runs.
    with span("print_check.tower"):
        tower = (
            TowerChecked()
            if repair.pending
            else await check_tower_soon(
                client, source, request, prepared.printer_model, repair.repaired
            )
        )
    # Last, so the reads above (`read` keeps each preset's answer) are not made again.
    baselines = (
        await _part_baselines(
            source,
            process,
            read,
            client,
            await _filament_values(
                source,
                client,
                request,
                prepared,
                resolved,
                profiles,
                presets_read,
                native_slicing=settings.slicer_backend == "native",
            ),
        )
        if process_values
        else {}
    )
    checked = PrintCheck(
        errors=[*errors, *repair_errors(repair), *tower_errors(tower)],
        start_refusal=start_refusal(prepared.printer_model, prepared.printer_name),
        objects=objects,
        warnings=[
            *clearance,
            *high_flow_warnings(
                prepared.printer_status,
                request.choices.nozzles,
                rack_picked=rack_picked,
                laid_out=laid_out,
                sides=nozzle_plan.sides if nozzle_plan is not None else None,
            ),
            *rack_notes,
            *_listed(
                plate_unlisted_warning(
                    request.plate_type(source.print_settings),
                    prepared.printer_model,
                    prepared.printer_name,
                )
            ),
            *planned,
            *presets_read.warnings,
        ],
        rack=rack_view,
        nozzle_plan=nozzle_plan,
        prime_tower=tower.check,
        prime_tower_pending=tower.pending,
        mesh_repair=repair.report,
        mesh_repair_pending=repair.pending,
        mesh_repair_started_at=repair.started_at,
        mesh_repair_running_s=repair.running_s(),
        file_settings=file_settings,
        **baselines,
    )
    return start_only.said(checked)


@dataclass(frozen=True)
class PresetReads:
    """What :func:`_preset_reads` read of the request's choices against the process
    preset's values."""

    #: What the check says of them, in the order :func:`_preset_reads` names.
    warnings: list[FilamentWarning]
    #: The applied filament profiles' process overrides (`profile_overrides`).
    from_profiles: dict[str, ProcessValue]
    #: The supports as process overrides (`support_overrides`).
    supports: dict[str, ProcessValue]
    #: The supports as the plan takes them when the request's own ``process_overrides``
    #: set no key: what :func:`_filament_values` compares against (#10069).
    unasked_supports: dict[str, ProcessValue]


async def _preset_reads(
    client: BambuddyClient | None,
    source: PrintSource,
    settings: StoredSettings,
    request: PrintRunRequest,
    process: PresetRef | None,
    read: ReadPresetValues,
) -> PresetReads:
    """The request's filament profiles and supports as the plan reads them, and what the
    check says of the request's choices against the process preset's values, in this
    order: a profile the run cannot apply (#717) and its filament settings on Bambuddy's
    slicer (#2799), a support setting it cannot apply (#1899), a prime tower setting
    (#3628) and a process override (#2998) the preset has no value for."""
    with span("print_check.profile_overrides"):
        profiles = await profile_overrides(
            client,
            process,
            request.filament_profiles,
            read=read,
            native_slicer=settings.slicer_backend == "native",
        )
    wanted = wanted_settings(source.print_settings, request.supports)
    asked = without_overridden(wanted, request.overrides())
    with span("print_check.support_overrides"):
        shaped, supports = await support_overrides(client, process, asked, read=read)
        # Read again from `read`'s answer only when the request's overrides took some out.
        unasked = (
            shaped
            if asked == wanted
            else (await support_overrides(client, process, wanted, read=read))[0]
        )
    with span("print_check.prime_tower_warnings"):
        tower = await prime_tower_warnings(
            client, process, request.prime_tower, read=read, overrides=request.overrides()
        )
    with span("print_check.override_warnings"):
        overridden = await _override_warnings(request, process, read)
    return PresetReads(
        warnings=[*profiles.warnings, *supports, *tower, *overridden],
        from_profiles=profiles.process,
        supports=shaped,
        unasked_supports=unasked,
    )


async def _drop(*tasks: asyncio.Task[Any] | None) -> None:
    """Cancel each of ``tasks`` still running and wait for it, so none is left running and
    no failure is left unretrieved; a task already done keeps its answer."""
    started = [task for task in tasks if task is not None]
    for task in started:
        task.cancel()
    await asyncio.gather(*started, return_exceptions=True)


async def _plan_numbers(reading: Awaitable[Inventory], plan: FilamentPlan) -> list[int]:
    """The SB spools of the read inventory that ``plan`` names, as `resolve_plates` finds
    them in the options built from it: each unarchived row is an option under its
    number."""
    return chosen_numbers(
        (
            # An SB option's spool id is its number (`filaments.build_options`); if that
            # changes, change this pair too, or the two reads name different spools.
            (row.spool.number, row.spool.number)
            for row in await reading
            if row.spool.archived_at is None
        ),
        plan,
    )


async def _read_spool_presets_after(
    numbering: Awaitable[list[int]],
    modelling: Awaitable[str],
    client: BambuddyClient,
    size: str,
    presets: SpoolPresetSource,
) -> dict[int, list[EffectivePreset]]:
    """`read_spool_presets` of the spools ``numbering`` answers, for the model
    ``modelling`` does."""
    return await read_spool_presets(client, await numbering, size, presets, await modelling)


async def _named_model(naming: Awaitable[tuple[PrinterRow | None, int | None]]) -> str:
    """The model of the printer ``naming`` names (`_named_printer`), as the resolver
    names it. A printer named only by its Bambuddy id is taken for the H2C: its model is
    not known before `prepare_run` lists it, and `resolve_plates` reads again for another."""
    named, _ = await naming
    return resolver_model(None if named is None else named.model)


async def _read_named[T](
    naming: Awaitable[tuple[PrinterRow | None, int | None]],
    read: Callable[[int], Awaitable[T]],
) -> T:
    """``read`` of the Bambuddy printer ``naming`` names (`_named_printer`)."""
    _, printer_id = await naming
    if printer_id is None:
        # Never read: `prepare_run` refuses such a row first (`_not_on_bambuddy`) and drops
        # this read. The raise can still run, when a `hardware` task resumes before that
        # drop, but `_drop` discards its error unread. An internal error, so no second
        # wording of that refusal exists.
        raise RuntimeError("a read of a printer that Bambuddy does not reach")
    return await read(printer_id)


async def _override_warnings(
    request: PrintRunRequest, process: PresetRef | None, read: ReadPresetValues
) -> list[FilamentWarning]:
    """#2998: what to say of the request's process overrides against the process
    preset's values (``process_overrides.override_warnings``). Nothing when there are
    none, or the values cannot be read: an override is never refused. A host-side key the
    request named, and its validation dropped, is said too (``host-setting-dropped``)."""
    dropped = host_side_message(request.dropped_settings)
    warnings = (
        [] if dropped is None else [FilamentWarning(kind="host-setting-dropped", message=dropped)]
    )
    overrides = request.overrides()
    if not overrides or process is None:
        return warnings
    try:
        answer = await read(process)
    except ApiError:
        return warnings
    said = override_warnings(overrides, answer.values if answer.resolved else None)
    if said is not None:
        warnings.append(FilamentWarning(kind="process-override-unchecked", message=said))
    return warnings


async def _own_file(source: PrintSource) -> bytes | None:
    """``source``'s 3MF for :func:`warm_facts`, or ``None``: advisory, so a read that
    fails here is left to the check's own read, which says why."""
    if source.is_sliced or not has_fact_workers():
        return None
    try:
        return await source.fetched_3mf(None)
    except Exception:  # advisory: the check's own read refuses the file in its own words
        return None


async def _native_check(
    source: PrintSource,
    settings: StoredSettings,
    request: PrintRunRequest,
    route: RunRoute,
    start_only: StartOnly,
    *,
    rack: RackUsage | None,
    profiles: Profiles | None,
    process_values: bool = False,
    sb_trays: FilamentInventory | None = None,
    sb_presets: SpoolPresetSource | None = None,
    unknown_trays: UnknownSpoolReads | None = None,
) -> PrintCheck:
    """:func:`check_print` on a native run: its refusals and advisories, judged on the
    report's status, the trays with the SB spool in each and the image's presets, with
    no Bambuddy client. ``start_only`` takes the refusals that hold only the start, which
    :func:`check_print` says with the rest."""
    if profiles is None:
        raise ApiError(status.HTTP_503_SERVICE_UNAVAILABLE, NATIVE_SLICER_UNAVAILABLE)
    if request.project_id is not None:
        return PrintCheck(errors=[NATIVE_PROJECT_REFUSAL])

    async def presets() -> Catalogue:
        return await catalogue_for(None, native=profiles)

    try:
        with span("print_check.prepare_run"):
            prepared = await prepare_run(
                None,
                source,
                settings,
                request,
                rack=rack,
                refuse_manual_pick=False,
                native=source.native,
                catalogue=presets,
                route=route,
                unknown_trays=unknown_trays,
                start_only=start_only,
            )
    except RunRefusalError as error:
        return _refused_check(error)
    # Here, not at the top: see the `TYPE_CHECKING` import.
    from scadbuddy.filament.inventory import route_trays

    # The SB spool in each tray, which a plan names by the tray's id (#6872).
    with span("print_check.route_trays"):
        try:
            held = await route_trays(sb_trays, route.row, route.status)
        except Exception as error:
            if not source.is_sliced:
                raise
            # A sliced file's check reads the trays only to judge the hotend an SB spool's
            # tray feeds, which the start judges again (#11972).
            logger.warning(
                "the SB spools in the trays could not be read; judging the trays chosen",
                extra={"printer": prepared.printer, "error": type(error).__name__},
            )
            held = None
    # #8683: an SB spool a tray holds is judged as that tray, as the run maps it at send.
    # One no tray holds is a refusal only with ``force_colour_match`` off; with it on (the
    # default) the run queues and waits for it, and the dialog says to load it (advisory).
    request = request.model_copy(
        update={"filament_plan": held_tray_plan(request.filament_plan, held)}
    )
    if source.is_sliced:
        return PrintCheck(
            start_refusal=sliced_hotend_refusal(source, prepared, request.filament_plan),
            warnings=prepared.warnings + not_resliced(request.prime_tower),
        )
    with span("print_check.states_nozzles"):
        laid_out = await source.states_nozzles(None)
    # The trays are the choices (D1): no inventory to read, and none to plan from.
    inventory: Inventory = []
    not_loaded = native_not_loaded(request.filament_plan, prepared.printer_name)
    start_only.errors.extend(not_loaded)
    with span("print_check.plan_for"):
        nozzle_plan = (
            await plan_for(
                None,
                prepared.printer_status,
                prepared.printer_id,
                request.filament_plan,
                request.choices.nozzles,
                request.choices.sides,
                inventory=inventory,
                one_extruder=has_one_extruder(prepared.printer_model),
            )
            if laid_out
            else None
        )
    with span("print_check.rack_preview"):
        rack_view, rack_notes = await rack_preview(
            None,
            request,
            settings,
            printer_id=prepared.printer_id,
            printer=prepared.printer or None,
            status=prepared.printer_status,
            rack=rack,
            laid_out=laid_out,
            nozzle_plan=nozzle_plan,
            inventory=inventory,
            held=held,
            picker="the printer",
        )
    try:
        _check_manual_pick(request, prepared.printer_status, laid_out=laid_out)
    except RunRefusalError as refused:
        errors = [refused.detail]
        start_only.errors.append(refused.detail)
        rack_notes = [note for note in rack_notes if note.kind != "rack-manual-partial"]
    else:
        errors = []
    with span("print_check.slot_errors"):
        slot_errors, resolved, per_plate = await _slot_errors(
            None,
            source,
            request,
            prepared,
            native=True,
            held=held,
            presets=sb_presets,
        )
    if slot_errors:
        errors.append(" ".join(slot_errors))
    if not request.filament_plan.force_colour_match:
        errors.extend(not_loaded)
    # Before anything reads the source's `print_settings`.
    file_settings = await settle_file_settings(
        source,
        request,
        None,
        printer_model=prepared.printer_model,
        native_slicing=True,
        per_plate=per_plate,
    )
    # On a direct rack `hotend_refusal` judges the hotend each slot feeds, not the mounted one.
    rack_picked = (rack_view is not None and rack_view.position is not None) or direct_unit(
        prepared.printer_status
    ) is not None
    with span("print_check.sequence_clearance"):
        objects, clearance = await _sequence_clearance(None, source, request, prepared)
    process = (
        process_preset_for(
            request.choices, prepared.catalogue, resolver_model(prepared.printer_model)
        )
        if prepared.catalogue is not None
        else None
    )
    read = values_for(None, native=profiles)
    presets_read = await _preset_reads(None, source, settings, request, process, read)
    repair = await check_repair(None, source, request)
    # #6758: the tower the request chooses, judged before the slice, on the repaired
    # file when the request repairs it: so not while that repair still runs.
    with span("print_check.tower"):
        tower = (
            TowerChecked()
            if repair.pending
            else await check_tower_soon(
                None, source, request, prepared.printer_model, repair.repaired
            )
        )
    # Last, so the reads above (`read` keeps each preset's answer) are not made again.
    baselines = (
        await _part_baselines(
            source,
            process,
            read,
            None,
            await _filament_values(
                source,
                None,
                request,
                prepared,
                resolved,
                profiles,
                presets_read,
                native_slicing=True,
            ),
        )
        if process_values
        else {}
    )
    return PrintCheck(
        errors=[*errors, *repair_errors(repair), *tower_errors(tower)],
        start_refusal=hotend_refusal(
            prepared.printer_status, request.filament_plan, request.choices
        )
        if laid_out
        else None,
        objects=objects,
        warnings=[
            *clearance,
            *high_flow_warnings(
                prepared.printer_status,
                request.choices.nozzles,
                rack_picked=rack_picked,
                laid_out=laid_out,
                sides=nozzle_plan.sides if nozzle_plan is not None else None,
            ),
            *rack_notes,
            *_listed(
                plate_unlisted_warning(
                    request.plate_type(source.print_settings),
                    prepared.printer_model,
                    prepared.printer_name,
                )
            ),
            *presets_read.warnings,
        ],
        rack=rack_view,
        nozzle_plan=nozzle_plan,
        prime_tower=tower.check,
        prime_tower_pending=tower.pending,
        mesh_repair=repair.report,
        mesh_repair_pending=repair.pending,
        mesh_repair_started_at=repair.started_at,
        mesh_repair_running_s=repair.running_s(),
        file_settings=file_settings,
        **baselines,
    )


async def _part_baselines(
    source: PrintSource,
    process: PresetRef | None,
    read: ReadPresetValues,
    client: BambuddyClient | None,
    filament: FilamentBaselines | None = None,
) -> dict[str, Any]:
    """``PrintCheck.process_part_settings`` and ``slot_part_settings`` (#5627): what each
    slot prints with when the request sets nothing, which the dialog's controls open on
    and compare against: the process's values, each slot's filament preset's per-part
    values over them (``filament``, #9992), and the template's over those, or the ones a
    library file's own parts state (#11654). Also the check's filament values, without a
    per-part one the template or the file sets for the slot (the slice skips a key the
    part states). A slot whose filament values do not fit :class:`PartSettings` (too
    long, too many) is laid without them and logged: the read is advisory."""
    with span("print_check.process_part_settings"):
        read_parts = await _process_part_settings(source, process, read)
    process_parts, inexact = read_parts if read_parts else (None, [])
    template = None
    if process_parts:
        with span("print_check.template_part_settings"):
            template = await template_part_settings(source, client)
    under = process_parts.model_dump(exclude_none=True) if process_parts else {}
    from_template = {
        slot: settings.model_dump(exclude_none=True) for slot, settings in (template or {}).items()
    }
    if process_parts and isinstance(source, LibrarySource) and source.file_settings is not None:
        # The laid-out copy's parts carry these, so the slice lays nothing under them.
        from_template |= {
            slot: _filament_part_settings(dict(parts.settings))
            for slot, parts in source.file_settings.parts.items()
            if parts.settings
        }
    listed = [
        slot.model_copy(
            update={
                "per_part": {
                    k: v
                    for k, v in slot.per_part.items()
                    if k not in from_template.get(slot.slot, {})
                }
            }
        )
        for slot in (filament.slots or [] if filament else [])
    ]
    listed = [slot for slot in listed if slot.per_part or slot.print_wide]
    per_slot = {slot.slot: slot.per_part for slot in listed if slot.per_part}
    slot_settings: dict[int, PartSettings] = {}
    laid: set[int] = set()
    for slot in sorted({*from_template, *per_slot}) if process_parts else []:
        try:
            from_filament = _filament_part_settings(per_slot.get(slot, {}))
            slot_settings[slot] = PartSettings(
                **{**under, **from_filament, **from_template.get(slot, {})}
            )
        except ValidationError as error:
            logger.info(
                "a slot's filament process values do not fit its part settings",
                extra={"slot": slot, "error": str(error)},
            )
            if slot in from_template:
                slot_settings[slot] = PartSettings(**{**under, **from_template[slot]})
            continue
        if slot in per_slot:
            laid.add(slot)
    # A filament value rounded to fit a control, on a slot that lays the filament's.
    slot_inexact = {
        slot: rounded for slot in sorted(laid) if (rounded := inexact_part_settings(per_slot[slot]))
    }
    return {
        "process_part_settings": process_parts,
        "process_inexact": inexact,
        "slot_part_settings": slot_settings or None,
        "slot_inexact": slot_inexact,
        "filament_process_values": listed or None,
        "filament_print_wide": filament.print_wide if filament and listed else None,
        "filament_values_unknown": filament.unknown if filament else False,
    }


def _filament_part_settings(values: Mapping[str, ProcessValue]) -> dict[str, Any]:
    """A slot's per-part values, a filament preset's or the file's own, as the dialog's
    part settings: the named fields as the process's own are read
    (`process_part_settings`), every other key as it is."""
    named = process_part_settings(values).model_dump(exclude_none=True)
    others = {k: v for k, v in values.items() if k not in PartSettings.model_fields}
    return {**named, **others}


@dataclass(frozen=True)
class FilamentBaselines:
    """What :func:`_filament_values` read for the check (#9992)."""

    #: Each slot that has values, as `PrintCheck.filament_process_values`; ``None``
    #: when the slice takes none, or they are unknown.
    slots: list[SlotProcessValues] | None = None
    #: `PrintCheck.filament_print_wide`.
    print_wide: dict[str, ProcessValue] | None = None
    #: `PrintCheck.filament_values_unknown`.
    unknown: bool = False


def _plate_read(
    payload: bytes,
    plate_id: int | None,
    defaults: tuple[tuple[int, tuple[tuple[str, str], ...]], ...],
    skip: frozenset[str],
) -> tuple[PlateVolumes, bool]:
    """The plate's volumes and painting (`plate_volumes`), and whether its parts take
    ``defaults`` as the slice writes them (`takes_part_defaults`), in one thread. A copy
    with a painted part or no ``model_settings.config`` takes none, as the slice skips
    them, so its parts are not read again."""
    read = plate_volumes(payload, plate_id)
    if not defaults:
        return read, True
    takes = not read.painted and read.settings
    return read, takes and takes_part_defaults(payload, defaults, skip=skip)


async def _filament_values(
    source: PrintSource,
    client: BambuddyClient | None,
    request: PrintRunRequest,
    prepared: PreparedRun,
    resolved: list[Resolved],
    profiles: Profiles | None,
    presets_read: PresetReads,
    *,
    native_slicing: bool,
) -> FilamentBaselines:
    """The process values the slice would take from the slots' ScadBuddy filament
    presets (#9992) and the print-wide ones over the slots, as `slice_prepare` takes
    them when the request's own ``process_overrides`` (the dialog's "Slicer settings")
    set no key: each is the baseline a value the person types is compared with
    (#10069). So no per-part or print-wide one whose key the plan sets from another
    source (:func:`planned_process_overrides` with ``own=False``: the filament
    profiles and supports in ``presets_read``, the template's ``print_settings``, the
    prime tower, the print sequence), and no print-wide ``curr_bed_type`` when the
    plan names a plate type; a key only the request's overrides set keeps the
    filament's value. No per-part one on a copy with a painted part on the plate
    (`plate_volumes`), with no ``model_settings.config``, or whose parts cannot be
    written (`takes_part_defaults`). None when it takes none:
    Bambuddy's slicer, the request's switch off, no resolved plate, no ScadBuddy presets
    to read (``profiles.own``), or no slot's preset has any. A check of several plates
    reads none (each plate has its own slots), and says they are unknown when a slot's
    preset on one of them has some."""
    if (
        not native_slicing
        or profiles is None
        or profiles.own is None
        or request.filament_process_values is False
        or not resolved
    ):
        return FilamentBaselines()
    if len(prepared.plate_ids) != 1 or len(resolved) != 1:
        every = list({ref.id: ref for plate in resolved for ref in plate.filament_presets}.values())
        with span("print_check.filament_process_values"):
            found = await slot_process_values(every, profiles)
        return FilamentBaselines(unknown=bool(found))
    own_presets = profiles.own
    refs = resolved[0].filament_presets
    with span("print_check.filament_process_values"):
        values = await slot_process_values(refs, profiles)
        if not values:
            return FilamentBaselines()
        # The source's one fetch, which the tower check reads too.
        payload = await source.fetched_3mf(client)
        stated_off = payload is not None and await traced_thread(
            "print_check.stated_tower_off", stated_tower_off, payload
        )
        skip = frozenset(
            planned_process_overrides(
                source,
                request,
                from_profiles=presets_read.from_profiles,
                supports=presets_read.unasked_supports,
                stated_off=stated_off,
                own=False,
            )
        )
        names = {sb_ref(row.id): row.name for row in await own_presets.rows()}
        parts = {
            slot: {k: v for k, v in own.items() if k not in skip}
            for slot, own in per_part(values).items()
        }
        defaults = tuple(
            (slot, tuple((k, joined_text(v)) for k, v in sorted(own.items())))
            for slot, own in sorted(parts.items())
            if own
        )
        read = None
        takes = True
        # The slot volumes weigh a print-wide value of several slots; `painted` and
        # `takes` drop every per-part one. One read of the copy gives them all.
        if (len(values) > 1 or defaults) and payload is not None:
            plate = None if source.slices_whole_file else prepared.plate_ids[0]
            read, takes = await traced_thread(
                "print_check.slot_volumes", _plate_read, payload, plate, defaults, skip
            )
    skipped = read is not None and (read.painted or not takes)
    # The slice writes no print-wide value over a key the plan states, `curr_bed_type`
    # among them when the plan names a plate type (`presets.py` `with_print_wide`).
    stated = skip | ({"curr_bed_type"} if resolved[0].bed_type else set())
    wide = {slot: {k: v for k, v in own.items() if k not in stated} for slot, own in values.items()}
    slots = [
        SlotProcessValues(
            slot=slot,
            ref=refs[slot - 1].id,
            name=names.get(refs[slot - 1].id, refs[slot - 1].id),
            per_part={} if skipped else parts[slot],
            print_wide=print_wide({slot: own}, None),
        )
        for slot, own in sorted(wide.items())
    ]
    listed = [slot for slot in slots if slot.per_part or slot.print_wide]
    if not listed:
        return FilamentBaselines()
    return FilamentBaselines(listed, print_wide(wide, None if read is None else read.volumes))


async def _process_part_settings(
    source: PrintSource, process: PresetRef | None, read: ReadPresetValues
) -> tuple[PartSettings, list[str]] | None:
    """The process's values of the part settings (#5627), for a file the run lays out (an
    output or a library file, #5628), with the keys rounded to fit
    (``inexact_part_settings``); ``None`` for a sliced file, which takes none
    (:func:`part_settings_refusal`), and when the preset's values cannot be read. Only an
    advisory read: a failed one never fails the check."""
    if process is None or source.is_sliced:
        return None
    try:
        answer = await read(process)
    except ApiError as error:
        logger.info(
            "the process preset's part settings could not be read",
            extra={"source": process.source, "status": error.status},
        )
        return None
    if not answer.resolved:
        return None
    values = dict(answer.values)
    if isinstance(source, LibrarySource):
        # What the file sets for the whole print is what its parts print with (#11654).
        values |= {key: value for key, value in source.print_settings.items() if key in PART_KEYS}
    return process_part_settings(values), inexact_part_settings(values)


def _listed(warning: FilamentWarning | None) -> list[FilamentWarning]:
    return [] if warning is None else [warning]


async def _sequence_clearance(
    client: BambuddyClient | None,
    source: PrintSource,
    request: PrintRunRequest,
    prepared: PreparedRun,
) -> tuple[int | None, list[FilamentWarning]]:
    """#956: for a by-object print (chosen here, else the template's default), the
    objects on each plate printed, and what the toolhead or the gantry would hit, as
    warnings, never a refusal. A plate that is one object of several filaments gets a
    warning too (#6781): by object has no effect there. Only then is the file read for
    its objects; an unreadable one says nothing, and the slicer still has the last word."""
    sequence = (
        request.overrides().get("print_sequence")
        or request.print_sequence
        or source.print_settings.get("print_sequence")
    )
    if sequence != "by object":
        return None, []
    # The resolved printer's, as the plate warnings are (#3024 review). Only a printer
    # Bambuddy reports no model for is judged as the configured model. Reached only from
    # check_print, which always has a fresh PreparedRun, so no run from an older history
    # (with no printer model) gets here (#3783, #3877 review).
    clearance = clearance_for(prepared.printer_model or PRINTER_MODEL)
    try:
        # The source's own read, which the nozzle check made already (#2976).
        payload = await source.fetched_3mf(client)
        if payload is None:
            return None, []
        # One read of the file for every plate (#2875 review), against one budget, and
        # its pairs compared in the same thread, never on the event loop (#3251).
        by_plate, warnings = await traced_thread(
            "print_check.check_plates", check_plates, payload, prepared.plate_ids, clearance
        )
        per_plate = [(plate_id, by_plate[plate_id]) for plate_id in prepared.plate_ids]
    except (ValueError, zipfile.BadZipFile, ET.ParseError):
        return None, []
    # One count only for one plate: the dialog says "this plate" (#2976).
    return len(per_plate[0][1]) if len(per_plate) == 1 else None, warnings


def plan_warnings(
    plan: FilamentPlan,
    inventory: Inventory,
    *,
    printer_id: int,
    printer_name: str | None,
    status: PrinterStatus | None,
    nozzle_plan: NozzlePlan | None = None,
    one_plate: bool = True,
) -> list[FilamentWarning]:
    """What the chosen spools themselves say, for Checks (#2722): a spool not loaded in
    this printer, in the picker's own words, and a plan that mixes material families.
    Mixing is planned for (each family gets a hotend of its own), so it is a warning,
    never a refusal; but a TPU among PLA is more often a slip than a choice. A tray
    chosen as itself is loaded by definition, and counts by its own material. A spool
    the inventory no longer has (gone, or archived) says nothing here: the run refuses
    it by name.

    The picker still says ``not-loaded`` under the slot. Checks saying it too is on
    purpose: Checks is the list read before Print, so do not dedupe either away.

    Every slot of ``plan`` counts toward the mix: the dialog's plan holds only the
    chosen plate's slots, or every plate's for "all plates" (``useFilamentPlan``, pinned
    by its "a plate change seeds only slots new to it" test).

    The warning says each family prints from a nozzle of its own only when
    ``nozzle_plan`` puts them so; with no plan, or one that shares a side between
    families (a hand-picked side can), it says only that they mix (#2733 review)."""
    # A tray chosen as itself, by slot: its material from the printer's status (None
    # when the status is not known). The one place a slot is told to be a tray, so the
    # not-loaded check and the families below cannot disagree on it (#2733 review).
    trays = {
        slot.slot_id: tray_material_colour(slot.spool_id, status)
        for slot in plan.slots
        if tray_of_spool_id(slot.spool_id) is not None
    }
    chosen = [slot for slot in plan.slots if slot.slot_id not in trays]
    # No file: only the spools are judged here, so there are no grams or slots of a file.
    options = build_options(
        library_file_id=None,
        rows=inventory,
        requirements=[SlotNeed(slot_id=slot.slot_id) for slot in chosen],
    ).model_copy(update={"printer_id": printer_id, "printer_name": printer_name})
    found = [
        warning
        for warning in check(options, FilamentPlan(slots=chosen))
        if warning.kind == "not-loaded"
    ]
    by_id = {option.spool_id: option for option in options.spools}
    families: list[str] = []
    families_on: dict[str | None, set[str]] = {}
    for slot in plan.slots:
        if slot.slot_id in trays:
            tray = trays[slot.slot_id]
            material = tray[0] if tray else None
        else:
            option = by_id.get(slot.spool_id)
            material = option.material if option else None
        named_family = family(material) if material else None
        # Only a known family counts, toward the mix and the sides alike: a slot whose
        # material cannot be read (an unknown spool, a tray with no status) is left out
        # of both, so it never makes a plan "mixed" nor stops "a nozzle of its own".
        if not named_family:
            continue
        if named_family not in families:
            families.append(named_family)
        side = nozzle_plan.side_of_slot(slot.slot_id) if nozzle_plan is not None else None
        families_on.setdefault(side, set()).add(named_family)
    if len(families) > 1:
        mix = f"This print mixes {', '.join(families[:-1])} and {families[-1]}."
        # "A nozzle of its own" holds for the H2C's two nozzles, and only where the plan
        # puts each family on its own side: none unplaced, no side shared. A model of
        # `ONE_EXTRUDER_MODELS` has no plan (`plan_for` ``one_extruder``).
        separate = None not in families_on and all(len(on) == 1 for on in families_on.values())
        found.append(
            FilamentWarning(
                kind="mixed-materials",
                message=(
                    f"{mix} Each prints from a nozzle of its own; check that is what you meant."
                    if separate
                    else f"{mix} Check that is what you meant."
                ),
            )
        )
    if nozzle_plan is not None:
        found += inlet_warnings(
            nozzle_plan,
            plan_inputs(plan, inventory, status, printer_id),
            kept=one_plate,
        )
    return found


#: The Track Switch inlet that rests on each side (``extruders.FTS_INLET_EXTRUDER``).
_INLET_ON = {LEFT: "A", RIGHT: "B"}
_SIDE_WORD = {"L": "left", "R": "right"}


def inlet_warnings(
    nozzle_plan: NozzlePlan, filaments: list[PlanInput], *, kept: bool = True
) -> list[FilamentWarning]:
    """#4272: a Track Switch inlet feeding both extruders in one print. Print #355
    stalled so: the switch flipped inlet A between the extruders at every colour change.
    The plan keeps each inlet on its own side (``nozzle_plan``), so only a side chosen by
    hand splits one; each spool printing away from its inlet's side is named, with the
    inlet to move it to.

    Not ``kept`` (a file of more than one plate, whose map cannot be pinned,
    :attr:`NozzlePlan.keeps_sides`), the slicer regroups the filaments itself, so an
    inlet holding two or more spools may be split whatever the plan says: said too."""
    if not nozzle_plan.track_switch or len(nozzle_plan.sides) < 2:
        return []
    rests = {filament.slot_id: filament.rests for filament in filaments}
    found: list[FilamentWarning] = []
    for rest, inlet in _INLET_ON.items():
        on_inlet = [slot for slot in nozzle_plan.slots if rests.get(slot.slot_id) == rest]
        if not kept and len(on_inlet) > 1:
            other = _INLET_ON[RIGHT if rest == LEFT else LEFT]
            names = ", ".join(slot.name for slot in on_inlet[:-1]) + f" and {on_inlet[-1].name}"
            every = "both" if len(on_inlet) == 2 else "all"
            found.append(
                FilamentWarning(
                    kind="inlet-shared",
                    message=(
                        f"This file has more than one plate, so the slicer groups the "
                        f"filaments itself and may put {names}, {every} fed through Track "
                        f"Switch inlet {inlet}, on different extruders. The switch would "
                        f"then move inlet {inlet} between them at every colour change, "
                        f"which can stall the print: print one plate at a time, or move "
                        f"all but one of them to an AMS on inlet {other}."
                    ),
                )
            )
            continue
        home = [slot for slot in on_inlet if slot.side == side_of(rest)]
        away = [slot for slot in on_inlet if slot.side != side_of(rest)]
        if not home or not away:
            continue
        other = _INLET_ON[RIGHT if rest == LEFT else LEFT]
        for slot in away:
            found.append(
                FilamentWarning(
                    kind="inlet-shared",
                    message=(
                        f"{slot.name} prints on the {_SIDE_WORD[slot.side]} but is fed "
                        f"through Track Switch inlet {inlet}, which also feeds "
                        f"{home[0].name} on the {_SIDE_WORD[home[0].side]}. The switch "
                        f"would move inlet {inlet} between the extruders at every colour "
                        f"change, which can stall the print: move {slot.name} to an AMS on "
                        f"inlet {other}, or print it on the {_SIDE_WORD[home[0].side]}."
                    ),
                )
            )
    return found


def _rack_option(candidate: RackCandidate) -> RackOption:
    return RackOption(
        position=candidate.position,
        nozzle_diameter=candidate.nozzle_diameter,
        flow="high_flow" if candidate.high_flow else "standard",
        color=candidate.color,
        filament_type=candidate.filament_type or None,
        color_word=colour_word(candidate.color),
        nozzle_type=candidate.nozzle_type,
        material=candidate.material,
        prints=candidate.prints,
        print_seconds=candidate.print_seconds,
        pending=candidate.pending,
    )


def _untyped(spool: HeldSpool) -> bool:
    """A spool with no type: its material name is missing or blank (R-6876-6)."""
    return not (spool.material or "").strip()


def _spool_material(spool: HeldSpool) -> str:
    material, subtype = spool.material or "", spool.subtype
    return f"{material}-{subtype}" if subtype else material


def _chosen_spools(
    slots: Sequence[SlotChoice],
    inventory: Inventory | None,
    held: TrayView | None,
    printer_id: int,
) -> dict[int, HeldSpool | None]:
    """The SB spool each slot's id names (#6872): a positive id is an SB number; a
    negative one is a tray chosen for itself (:func:`~scadbuddy.bambuddy.trays.tray_spool_id`),
    which names the SB spool in that tray: ``held``'s on a native check, else the
    inventory row Bambuddy's printer ``printer_id`` holds there. An SB number is found
    wherever the check read that spool (#9443): the inventory, and on a native check
    ``held``'s trays, its shelf and the spools no tray of this printer holds."""
    by_number: dict[int, HeldSpool] = {}
    for spool in _spools_read(inventory, held):
        # The inventory comes first and wins: it is the check's own read of the spools
        # the plan names by number (#2936); ``held`` adds only the ones it lacks.
        by_number.setdefault(spool.number, spool)
    by_tray: dict[tuple[int, int], HeldSpool] = {
        (row.loaded.ams_id, row.loaded.tray_id): HeldSpool.of(row.spool)
        for row in inventory or []
        if row.loaded is not None and row.loaded.bambuddy_printer_id == printer_id
    }
    for holder in held.trays if held is not None else []:
        if holder.spool is not None:
            by_tray[(holder.ams_id, holder.tray_id)] = HeldSpool.of(holder.spool)
    found: dict[int, HeldSpool | None] = {}
    for slot in slots:
        where = tray_of_spool_id(slot.spool_id)
        found[slot.slot_id] = by_number.get(slot.spool_id) if where is None else by_tray.get(where)
    return found


def _spools_read(inventory: Inventory | None, held: TrayView | None) -> Iterator[HeldSpool]:
    """Every SB spool the check read, as the Glow test reads it."""
    for row in inventory or []:
        yield HeldSpool.of(row.spool)
    if held is None:
        return
    for holder in held.trays:
        if holder.spool is not None:
            yield HeldSpool.of(holder.spool)
    for spool in held.shelf:
        yield HeldSpool.of(spool)
    for other in held.others:
        yield other.spool


def _unchecked_view(
    item: UncheckedSlot, status: PrinterStatus | None, nozzle_plan: NozzlePlan | None
) -> RackUncheckedSlot:
    """``item`` named for the dialog (#6872 ruling 2): the SB number, else the tray and
    what it reports, else the slot's own material and colour from the nozzle plan."""
    view = RackUncheckedSlot(slot_id=item.slot_id, reason=item.reason)
    if item.spool_id is not None and (where := tray_of_spool_id(item.spool_id)) is not None:
        view.tray = tray_label(*where)
        reported = tray_material_colour(item.spool_id, status)
        if reported is not None:
            view.material, view.colour = reported
    elif item.spool_id is not None:
        view.spool_number = item.spool_id
    elif nozzle_plan is not None:
        planned = next((s for s in nozzle_plan.slots if s.slot_id == item.slot_id), None)
        if planned is not None:
            view.material, view.colour = planned.material, normalise_colour(planned.colour)
    view.colour_word = colour_word(view.colour)
    return view


async def rack_preview(
    client: BambuddyClient | None,
    request: PrintRunRequest,
    settings: StoredSettings,
    *,
    printer_id: int,
    printer: str | None = None,
    status: PrinterStatus | None,
    rack: RackUsage | None,
    laid_out: bool,
    nozzle_plan: NozzlePlan | None = None,
    inventory: Inventory | None = None,
    held: TrayView | None = None,
    picker: str = "Bambuddy",
) -> tuple[RackPickView | None, list[FilamentWarning]]:
    """The rack side ranked as one group from the dialog's size and spools (spec §5):
    the preview ``/check`` shows. Judged on the flow the slice will carry on the rack side
    (#484): the one chosen there for a file the run lays out, Standard for a library file
    (``laid_out``, :func:`~scadbuddy.bambuddy.extruders.rack_volume_type`). Every chosen
    spool counts toward the material test, since the slice may put any of them on the
    rack side, unless ScadBuddy's nozzle plan (#2166) says which do: then only those
    on the rack side count. Advisory: a failure previews nothing. ``inventory`` is the
    check's own read of the SB spools a plan names by number (#2936, #6262 Task 7); a
    check reads none for a plan with no slots, which names no spool. ``held`` is the
    native check's read of the trays, the shelf and the spools no tray of this printer
    holds: a tray chosen for itself names its SB spool (#6872), and an SB number is found
    in any of them (#9443, :func:`_chosen_spools`). ``picker`` is who
    picks what the ranking leaves: "the printer" on a native run (#4601), which no
    Bambuddy picks for."""
    if status is None or not rack_positions(status.nozzle_rack):
        return None, []
    if direct_unit(status) is not None:
        # Each AMS slot feeds its own hotend: there is none to pick (`hotend_refusal`).
        return None, []
    rack_letter = side_of(RACK_SIDE)
    slots = [
        slot
        for slot in request.filament_plan.slots
        if nozzle_plan is None or nozzle_plan.side_of_slot(slot.slot_id) in (None, rack_letter)
    ]
    try:
        found = _chosen_spools(slots, inventory, held, printer_id)
        known = [spool for spool in found.values() if spool is not None]
        unchecked = [
            UncheckedSlot(
                slot_id=slot.slot_id,
                reason=unfound_reason(slot.spool_id, status) if spool is None else "no_type",
                spool_id=slot.spool_id,
            )
            for slot in slots
            # A spool with no type names no material to test Glow on (R-6876-6).
            if (spool := found[slot.slot_id]) is None or _untyped(spool)
        ]
        if nozzle_plan is not None:
            planned = {slot.slot_id for slot in request.filament_plan.slots}
            unchecked += [
                UncheckedSlot(slot_id=slot.slot_id, reason="no_spool")
                for slot in nozzle_plan.slots
                if slot.side == rack_letter and slot.slot_id not in planned
            ]
        first = known[0].rgba if known else None
        group = RackGroup(
            group_id=0,
            nozzle_diameter=request.choices.nozzles[0].size,
            volume_type=rack_volume_type(request.choices.nozzles, laid_out=laid_out),
            # Zero alpha (a Clear spool's #00000000) is no color, never black.
            color=rack_color(first) if first else None,
            # A spool with no type names no material (R-6876-6).
            materials=tuple(
                dict.fromkeys(_spool_material(spool) for spool in known if not _untyped(spool))
            ),
            abrasive=any(
                abrasive_type(f"{spool.material or ''} {spool.subtype or ''}")
                or glow(spool.material or "", spool.subtype)
                for spool in known
            ),
            glow_unchecked=bool(unchecked),
            label="the rack side",
        )
        algorithm = request.rack_algorithm or settings.rack_algorithm(printer_id, printer)
        usage = await _usage_or_empty(rack, status, printer_id)
        manual = {0: request.rack_position} if request.rack_position is not None else {}
        picks = rank_rack([group], status.nozzle_rack, algorithm, usage, manual)
        options = candidates_for(group, status.nozzle_rack, algorithm, usage)
        warnings = rack_warnings(
            [group], status.nozzle_rack, algorithm, picks, manual, picker=picker
        )
    except Exception as exc:
        # Never str(exc): an error's text can carry a serial (§7).
        logger.warning(
            RACK_PREVIEW_FALLBACK,
            extra={"printer_id": printer_id, "error": type(exc).__name__},
        )
        return None, []
    pick = picks.get(0)
    return (
        RackPickView(
            position=pick.position if pick else None,
            reason=pick.reason if pick else None,
            unsafe_material=pick.unsafe_material if pick else False,
            glow_unchecked=group.glow_unchecked,
            unchecked=[_unchecked_view(item, status, nozzle_plan) for item in unchecked],
            options=[_rack_option(c) for c in sorted(options, key=lambda c: c.position)],
        ),
        warnings,
    )


def _check_manual_pick(
    request: PrintRunRequest, status: PrinterStatus | None, *, laid_out: bool
) -> None:
    """Spec §5: a manual pick that cannot print this is a 422 before anything is sliced.
    Judged on the flow the slice will carry, which is what Bambuddy re-checks at
    dispatch (``laid_out`` as for :func:`rack_preview`). An unreadable rack refuses
    nothing: Bambuddy still re-checks it then. A readable status with no rack at all is
    refused as that, not as one empty position."""
    if request.rack_position is None or status is None:
        return
    if direct_unit(status) is not None:
        raise RunRefusalError(
            f"Rack position {request.rack_position} was chosen, but each AMS slot of this "
            "printer feeds its own hotend. Choose Automatic."
        )
    positions = rack_positions(status.nozzle_rack)
    if not positions:
        raise RunRefusalError(
            f"Rack position {request.rack_position} was chosen, but this printer reports no "
            "nozzle rack. Choose Automatic."
        )
    size = request.choices.nozzles[0].size
    flow = rack_volume_type(request.choices.nozzles, laid_out=laid_out)
    held = positions.get(request.rack_position)
    if held is not None and eligible(held, size, flow):
        return
    if held is None:
        holds = "holds no hotend"
    else:
        kind = "High Flow" if held.high_flow else "Standard"
        holds = f"holds a {held.nozzle_diameter} mm {kind} nozzle"
    raise RunRefusalError(
        f"Rack position {request.rack_position} {holds}, and this prints with a {size} mm "
        f"{flow} nozzle. Choose another position, or Automatic."
    )


async def check_for_output(
    client: BambuddyClient | None,
    store: OutputStore,
    uploads: BambuddyUploadStore,
    meta: OutputMeta,
    settings: StoredSettings,
    request: PrintRunRequest,
    *,
    rack: RackUsage | None = None,
    print_settings: dict[str, ProcessValue] | None = None,
    printers: PrinterStore | None = None,
    reports: PrinterReportStore | None = None,
    catalogue: ReadCatalogue | None = None,
    profiles: Profiles | None = None,
    native: NativeCopies | None = None,
    process_values: bool = False,
    part_settings: PartSettingsMap | None = None,
    sb_trays: FilamentInventory | None = None,
    sb_presets: SpoolPresetSource | None = None,
    sb_reads: SbSpoolReads | None = None,
    unknown_trays: UnknownSpoolReads | None = None,
) -> PrintCheck:
    """:func:`check_print` for an output ScadBuddy rendered, with its template's
    ``print_settings`` as the run reads them, so a template that prints by object is
    checked by object (#2976). ``native`` is the native library a native run's folder is
    checked in (D6). ``part_settings`` are the template's per slot (#5626), which the
    slots' defaults hold (``PrintCheck.slot_part_settings``). ``sb_trays``,
    ``sb_presets`` and ``sb_reads`` are :func:`check_print`'s."""
    return await check_print(
        client,
        OutputSource(
            store=store,
            meta=meta,
            uploads=uploads,
            settings=settings,
            print_settings=print_settings or {},
            part_settings=part_settings,
            native=native,
        ),
        settings,
        request,
        rack=rack,
        printers=printers,
        reports=reports,
        catalogue=catalogue,
        profiles=profiles,
        process_values=process_values,
        sb_trays=sb_trays,
        sb_presets=sb_presets,
        sb_reads=sb_reads,
        unknown_trays=unknown_trays,
    )


async def check_for_library(
    client: BambuddyClient | None,
    uploads: BambuddyUploadStore,
    settings: StoredSettings,
    file_id: int,
    request: PrintRunRequest,
    *,
    rack: RackUsage | None = None,
    filaments: SharedFilamentReader | None = None,
    files: LibraryReads | None = None,
    native: NativeCopies | None = None,
    printers: PrinterStore | None = None,
    reports: PrinterReportStore | None = None,
    catalogue: ReadCatalogue | None = None,
    profiles: Profiles | None = None,
    process_values: bool = False,
    sb_trays: FilamentInventory | None = None,
    sb_presets: SpoolPresetSource | None = None,
    sb_reads: SbSpoolReads | None = None,
    unknown_trays: UnknownSpoolReads | None = None,
) -> PrintCheck:
    """:func:`check_print` for a file already in the library; with ``filaments``, its
    slots read from the file itself (#2550): from their cache, else from the download
    the check's layout reads anyway (#4495); ``files`` reads a native one (#3827).
    ``native`` is the native library a native run's folder is checked in (D6).
    ``profiles`` are a native run's presets (D5), and ``sb_trays``, ``sb_presets`` and
    ``sb_reads`` ScadBuddy's own spools, as :func:`check_for_output`'s.

    Bambuddy's printer list waits only on the request (#4196): with a ``client`` (a
    check off the native path), it is read beside the file and its plates, and
    `prepare_run` awaits it in place of its own read. A load that fails drops it, and it
    may have reached Bambuddy then too."""
    listing = (
        asyncio.create_task(client.printers())
        if client is not None and _names_a_printer(request, settings, printers)
        else None
    )
    try:
        source = await LibrarySource.load(
            client,
            file_id,
            uploads=uploads,
            settings=settings,
            shared=filaments,
            files=files,
            native=native,
        )
        return await check_print(
            client,
            source,
            settings,
            request,
            rack=rack,
            printers=printers,
            reports=reports,
            catalogue=catalogue,
            profiles=profiles,
            process_values=process_values,
            sb_trays=sb_trays,
            sb_presets=sb_presets,
            sb_reads=sb_reads,
            listing=listing,
            unknown_trays=unknown_trays,
        )
    finally:
        # Read by `prepare_run`, else not wanted: dropped, never left running.
        await _drop(listing)


@dataclass(frozen=True)
class PreparedRun:
    """What :func:`prepare_run` checked, handed on to :func:`execute_run`."""

    plate_ids: list[int]
    printer_id: int
    #: Read once, before the 202, and reused by the run rather than read again; ``None``
    #: for a sliced file, which takes no presets (#2671).
    catalogue: Catalogue | None
    #: The printer's live status, read once for the run's hardware warnings; ``None``
    #: when it was unreadable.
    printer_status: PrinterStatus | None
    printer_name: str | None = None
    #: What a sliced file's run carries back instead of refusing (#2671).
    warnings: list[FilamentWarning] = field(default_factory=list)
    #: The resolved printer's model, which the plate warnings are judged against (#2858).
    printer_model: str | None = None
    #: The project the caller resolved already, if it did; :func:`plan_run` reads it
    #: rather than Bambuddy's project list again.
    project: ResolvedProject | None = None
    #: The registry printer the run prints on (#3823), and how it reaches it: ``""``
    #: and ``bambuddy`` where there is no registry (a process without Postgres's
    #: printers, or a run accepted before it).
    printer: str = ""
    path: RunPath = "bambuddy"


def run_path(row: PrinterRow, seen_at: datetime | None, *, now: datetime) -> RunPath:
    """How a run reaches ``row`` (#3823, plan Task 8): its ``preferred_path`` as set,
    and for ``auto`` the LAN when it has a LAN link whose last report (``seen_at``) is
    fresh (`is_fresh`), else Bambuddy."""
    if row.kind != "physical":
        # A Bambuddy virtual printer's own row is never on the hot path (#4747):
        # `hot_path_native` ignores it, whatever its LAN link. A run handed to one
        # takes `_virtual_route` (#9494).
        return "bambuddy"
    if row.preferred_path != "auto":
        return row.preferred_path
    fresh = seen_at is not None and is_fresh(seen_at, now)
    return "native" if row.lan_host is not None and fresh else "bambuddy"


#: Why a run on a registry printer is not native (#3823): a stored backend that is not the
#: hot path's (D2: ``slicer_backend`` and ``library_backend`` ``native``, ``store_backend``
#: one of `NATIVE_STORES`), the row set to print through Bambuddy, or, on ``auto``, what
#: keeps its LAN report from being fresh: no LAN link, no access code (the watch cannot
#: sign in without one), no report yet, or a stale one.
LanBlockReason = Literal[
    "slicer_backend",
    "library_backend",
    "store_backend",
    "preferred_path",
    "no_lan_link",
    "no_access_code",
    "no_report",
    "stale_report",
]


class LanBlock(BaseModel):
    """A registry printer a run would not reach natively, and every reason why (#3823):
    what the print dialog says of a LAN-only row it cannot offer."""

    printer: str
    reasons: list[LanBlockReason]
    #: The last LAN report's time, with ``stale_report``.
    seen_at: datetime | None = None


def lan_block(
    settings: StoredSettings, row: PrinterRow, seen_at: datetime | None, *, now: datetime
) -> list[LanBlockReason]:
    """Why a run on the physical ``row`` is not native (`run_path`, `hot_path_native`):
    empty exactly when it is."""
    reasons: list[LanBlockReason] = []
    if settings.slicer_backend != "native":
        reasons.append("slicer_backend")
    if settings.library_backend != "native":
        reasons.append("library_backend")
    if settings.store_backend not in NATIVE_STORES:
        reasons.append("store_backend")
    if row.preferred_path == "bambuddy":
        reasons.append("preferred_path")
    elif run_path(row, seen_at, now=now) != "native":
        if row.lan_host is None:
            reasons.append("no_lan_link")
        elif not row.has_access_code:
            reasons.append("no_access_code")
        elif seen_at is None:
            reasons.append("no_report")
        else:
            reasons.append("stale_report")
    return reasons


async def lan_reach(
    settings: StoredSettings,
    printers: PrinterStore,
    reports: PrinterReportStore | None,
) -> tuple[list[str], list[LanBlock]]:
    """Of the physical registry rows, those a run would reach over the LAN
    (:func:`lan_printers`) and, for each other one, why not (:func:`lan_block`). Reads the
    registry whatever the backends, so the dialog can say what a LAN-only printer lacks.
    The reports are one query (#4516): this is on every choices read."""
    rows = [row for row in await asyncio.to_thread(printers.list) if row.kind == "physical"]
    seen = {} if reports is None else await asyncio.to_thread(reports.all)
    now = datetime.now(UTC)
    native: list[str] = []
    blocked: list[LanBlock] = []
    for row in rows:
        report = seen.get(row.id)
        seen_at = None if report is None else report[1]
        reasons = lan_block(settings, row, seen_at, now=now)
        if not reasons:
            native.append(row.id)
        else:
            stale = "stale_report" in reasons
            blocked.append(
                LanBlock(printer=row.id, reasons=reasons, seen_at=seen_at if stale else None)
            )
    return native, blocked


async def lan_printers(
    settings: StoredSettings,
    printers: PrinterStore | None,
    reports: PrinterReportStore | None,
) -> list[str]:
    """The registry rows a run would reach over the LAN (#3818): those `run_path` puts on
    the LAN, when the stored backends make such a run native (`hot_path_native`, D2).
    None otherwise, so the dialog keeps its project, Bambuddy's folders and "queued" for
    every printer, and the registry is not read."""
    if printers is None or not native_backends(settings):
        return []
    native, _ = await lan_reach(settings, printers, reports)
    return native


async def all_native(
    settings: StoredSettings,
    printers: PrinterStore,
    reports: PrinterReportStore | None,
    *,
    native: Collection[str] | None = None,
) -> bool:
    """Whether every registry printer is one a run reaches natively (D2), so the
    printers read (`GET /printers/now`) asks Bambuddy nothing (D4): a printer on
    Bambuddy's path still reads Bambuddy's status, and its listing finds a printer the
    registry has not seen yet.
    ``native`` is :func:`lan_printers`' answer, when the caller has read it already."""
    if not native_backends(settings):
        return False
    # A virtual printer is not hardware (#4747): the strip never shows one.
    rows = [row for row in await asyncio.to_thread(printers.list) if row.kind == "physical"]
    if native is None:
        native = await lan_printers(settings, printers, reports)
    return bool(rows) and len(native) == len(rows)


@dataclass(frozen=True)
class RunRoute:
    """Which printer a run prints on and how, decided before any Bambuddy client is
    built (#3818 tier A, plan 2026-10-18 D2, D3): the registry row, the Bambuddy printer
    (``None`` for a row Bambuddy does not reach), the row's path and, on the LAN path, its
    status from the report (D4). ``native`` is `hot_path_native` of the path. ``listed``
    is Bambuddy's printer when :func:`ensured_route` read it, so `prepare_run` does not
    read it again on Bambuddy's path (#4551)."""

    row: PrinterRow | None
    printer_id: int | None
    path: RunPath
    status: PrinterStatus | None
    native: bool
    listed: Printer | None = None
    #: The Bambuddy virtual printer the run is handed to (#9494); ``row`` is then its
    #: target, which the run is planned on.
    via: PrinterRow | None = None

    @property
    def printer(self) -> Printer:
        """The row as the run's checks read a Bambuddy printer, on a native run: its
        Bambuddy id when it links one, else 0, which nothing keys on (#4336 review M7)."""
        assert self.row is not None, "a native run is a registry row's"
        return Printer(
            id=self.printer_id or 0, name=self.row.name, model=self.row.model, is_active=True
        )


async def run_route(
    settings: StoredSettings,
    printers: PrinterStore | None,
    reports: PrinterReportStore | None,
    *,
    printer: str | None,
    printer_id: int | None,
    say_fallback: bool = False,
    decide: Callable[[StoredSettings, RunPath], bool] | None = None,
    asked: RunPath | None = None,
) -> RunRoute:
    """The run's :class:`RunRoute`, from the registry and its reports only: the row
    ``printer`` names, else the row linking ``printer_id`` (or Settings' printer). No
    Bambuddy call: a row Bambuddy has not been asked about yet is :func:`ensured_route`'s
    to make. ``decide`` is `hot_path_native` unless a caller's own
    (`PrintDeps.native_run`). ``say_fallback`` is off by default: on Bambuddy's path
    `prepare_run` reads the path again and says the key's fallback itself, once.
    ``asked`` is the request's own ``path`` (#5352): ``bambuddy`` is Bambuddy's path
    whatever the row says, with no LAN report read."""
    decide = decide or hot_path_native
    named, bambuddy_id, via = await _named(printer, printer_id, settings, printers)
    if via is not None:
        return await _virtual_route(
            settings, printers, reports, via, named, bambuddy_id, decide=decide, asked=asked
        )
    row = named
    if row is None and printers is not None and bambuddy_id is not None:
        row = await asyncio.to_thread(printers.by_bambuddy_id, bambuddy_id)
    if asked == "bambuddy":
        return _bambuddy_route(named, row, bambuddy_id)
    path, report_status = await _registry_path(row, printers, reports, say_fallback=say_fallback)
    native = decide(settings, path)
    if not native and bambuddy_id is None:
        # A row Bambuddy does not reach, on Bambuddy's path: nothing prints it there
        # (#4336 review M7, #4442 M4).
        assert named is not None  # `_named_printer` refuses a request naming nothing
        raise RunRefusalError(_not_on_bambuddy(named))
    return RunRoute(
        row=row,
        printer_id=bambuddy_id,
        path=path,
        status=report_status,
        native=native,
    )


def _bambuddy_route(
    named: PrinterRow | None,
    row: PrinterRow | None,
    bambuddy_id: int | None,
    *,
    listed: Printer | None = None,
) -> RunRoute:
    """The route of a request that asked for Bambuddy's path (#5352): its row, never
    native, and no LAN report read, so a stale one refuses nothing. A printer Bambuddy
    does not reach is refused, as on Bambuddy's path today."""
    if bambuddy_id is None:
        assert named is not None  # `_named_printer` refuses a request naming nothing
        raise RunRefusalError(_not_on_bambuddy(named))
    return RunRoute(
        row=row, printer_id=bambuddy_id, path="bambuddy", status=None, native=False, listed=listed
    )


#: #5352: a request that asked for the LAN on a run that would go through Bambuddy.
LAN_PATH_REFUSAL = (
    'This print asked for the LAN (path "native"), but it would go through Bambuddy: the'
    " stored backends or the printer's row do not put it on the LAN now. Leave path out,"
    ' or ask for "bambuddy".'
)


def asked_path_problem(request: PrintRunRequest, native: bool) -> RunRefusalError | None:
    """Why a run whose route is ``native`` (or not) refuses ``request`` (#5352): it asked
    for the LAN and would not go over it. ``None`` when it did not. A run over the LAN
    takes every calibration (#8725, `options.lan_calibrations`)."""
    if request.path == "native" and not native:
        return RunRefusalError(LAN_PATH_REFUSAL)
    return None


def asked_path_refusal(request: PrintRunRequest, native: bool) -> str | None:
    """:func:`asked_path_problem`'s text, as the dialog's check lists it."""
    problem = asked_path_problem(request, native)
    return None if problem is None else problem.detail


async def ensured_route(
    client: BambuddyClient,
    settings: StoredSettings,
    printers: PrinterStore | None,
    reports: PrinterReportStore | None,
    route: RunRoute,
    *,
    decide: Callable[[StoredSettings, RunPath], bool] | None = None,
    asked: RunPath | None = None,
) -> RunRoute:
    """``route`` once its row is made or merged, as the run's first check makes it
    (`_ensure_row`, #4442 M2): a Bambuddy printer no row links yet, whose serial a
    LAN-linked row holds, takes that row's path from its first run. Only on the hot
    path's backends, and only then is Bambuddy asked for its printer: a row the
    registry knows needs no read. ``asked`` is as :func:`run_route` takes it."""
    if (
        route.row is not None
        or route.printer_id is None
        or printers is None
        or not native_backends(settings)
    ):
        return route
    printer = await _require_resolvable_printer(client, route.printer_id, any_model=True)
    row = await _ensure_row(printers, None, printer)
    if asked == "bambuddy":
        return _bambuddy_route(None, row, route.printer_id, listed=printer)
    path, report_status = await _registry_path(row, printers, reports, say_fallback=False)
    return RunRoute(
        row=row,
        printer_id=route.printer_id,
        path=path,
        status=report_status,
        native=(decide or hot_path_native)(settings, path),
        listed=printer,
    )


async def slice_route(
    settings: StoredSettings,
    printers: PrinterStore | None,
    reports: PrinterReportStore | None,
    *,
    printer: str | None,
    printer_id: int | None,
    asked: RunPath | None = None,
) -> RunRoute | None:
    """The route a slice that is not a run takes, as the run's check takes it: the dialog's
    background slice (`bambuddy/operations.py` `preview_run`) and a quote's
    (`orders/operations.py` `PreviewSlicer`, #4551). ``None`` off the hot path's backends;
    a printer with no row yet takes the row it makes (`ensured_route`), the one Bambuddy
    read here. A printer the registry refuses is the run's refusal (`RunRefusalError`).
    ``asked`` is the request's own ``path`` (#5352), as the run takes it."""
    if printers is None or not native_backends(settings):
        return None
    route = await run_route(
        settings,
        printers,
        reports,
        printer=printer,
        printer_id=printer_id,
        say_fallback=False,
        asked=asked,
    )
    if route.row is None and route.printer_id is not None:
        async with client_for(settings) as client:
            route = await ensured_route(client, settings, printers, reports, route, asked=asked)
    return route


async def dialog_route(
    settings: StoredSettings,
    printers: PrinterStore | None,
    reports: PrinterReportStore | None,
    *,
    printer: str | None,
    printer_id: int | None,
    asked: RunPath | None = None,
) -> RunRoute | None:
    """The dialog's reads' :class:`RunRoute` when a run on that printer would be native,
    else ``None``: the reads then go through Bambuddy as before. Nothing is read of the
    registry unless the stored backends are the hot path's (D2), and a printer the
    registry cannot place (none chosen, a stale report) reads as before too: the check
    and the run say why, as they always have. ``asked`` is the request's own ``path``
    (#5352): ``bambuddy`` is always ``None``, so the reads go through Bambuddy as the
    run does; ``native`` changes nothing, as the check refuses a run that is not."""
    if printers is None or not native_backends(settings) or asked == "bambuddy":
        return None
    try:
        route = await run_route(
            settings, printers, reports, printer=printer, printer_id=printer_id, say_fallback=False
        )
    except ApiError:
        return None
    return route if route.native else None


async def first_native_route(
    settings: StoredSettings,
    printers: PrinterStore | None,
    reports: PrinterReportStore | None,
) -> RunRoute | None:
    """The :class:`RunRoute` of the first registry row a run reaches natively (D2), or
    ``None``: where a dialog opens with no printer named, Bambuddy configured or not
    (#3818 tier A, AC1 and AC2, #4601). The rows are read once, and each row's report at
    most once; a row a run could not start on now (no report, a stale one) is passed
    over."""
    if printers is None or not native_backends(settings):
        return None
    for row in await asyncio.to_thread(printers.list):
        try:
            path, report_status = await _registry_path(row, printers, reports, say_fallback=False)
        except ApiError:
            continue
        if hot_path_native(settings, path):
            return RunRoute(
                row=row,
                printer_id=row.bambuddy_printer_id,
                path=path,
                status=report_status,
                native=True,
            )
    return None


async def prepare_run(
    client: BambuddyClient | None,
    source: PrintSource,
    settings: StoredSettings,
    request: PrintRunRequest,
    *,
    rack: RackUsage | None = None,
    refuse_manual_pick: bool = True,
    project: ResolvedProject | None = None,
    native: NativeCopies | None = None,
    printers: PrinterStore | None = None,
    reports: PrinterReportStore | None = None,
    catalogue: ReadCatalogue | None = None,
    route: RunRoute | None = None,
    naming: Awaitable[tuple[PrinterRow | None, int | None]] | None = None,
    listing: Awaitable[list[Printer]] | None = None,
    unknown_trays: UnknownSpoolReads | None = None,
    sb_reads: SbSpoolReads | None = None,
    start_only: StartOnly | None = None,
) -> PreparedRun:
    """Every refusal the request alone decides, before anything is uploaded (#470).

    This is what ``POST .../run`` makes before it answers 202: the plates exist, a
    printer is chosen and the resolver can serve it, the choices resolve to a
    printer and process preset. The mounted nozzles are not checked (#768): the printer
    handles its nozzles itself. Each is a read (the source's plates, ``/printers/``, the
    preset catalogue, the printer's status), none waits on a slice, so it stays well
    inside a proxy's timeout. What needs a plate's slots is left to
    :func:`execute_run`, because only a library file answers those. A manual rack
    position that does not fit is refused too (spec 2026-10-01 §5), unless
    ``refuse_manual_pick`` is off: the check says it as an error beside its preview.

    ``native`` is ScadBuddy's own library on a native run (#3818 tier A Task 5, D6): a
    project is refused and the folder is checked there, never in Bambuddy.

    ``printers`` is the printer registry (#3823, plan 2026-10-16 Task 8): the run names
    a row (``request.printer``), else the row for its Bambuddy printer, made from
    Bambuddy's listing when there is none, and takes the row's path (`run_path`). On the
    native path the status is the row's LAN report (``reports``), never Bambuddy's (D4).
    Without ``printers`` the run is Bambuddy's, as before the registry.

    ``catalogue`` reads the presets in place of a fresh read: the check's, never the run's
    (:func:`check_print`). The kept copy is served however old it is, so a preset removed
    in Bambuddy since can pass the check and still be refused by the run's fresh read:
    the check is advice, and the run's read is the one that decides.

    ``route`` is the caller's `run_route`; a native one (D2) takes the row, its model and
    its report's status as they are, and lists or reads no Bambuddy printer: ``client``
    is ``None`` then (D3), and ``catalogue`` the image's presets (D5).

    Off that path, the printer's status is read beside the catalogue (#4196), and awaited
    after it, so a refusal of the choices is still the first; it drops the status read,
    which may have reached Bambuddy already. ``naming`` is the caller's own
    `_named_printer` for ``request``, when it reads that already (`check_print`), and
    ``listing`` Bambuddy's printer list, when the caller started that read already
    (`check_for_library`).

    ``unknown_trays`` refuses a printer that holds a tray no SB spool holds (#7143,
    :func:`refuse_unknown_spools`), sliced file or not; ``sb_reads`` lets the Bambuddy
    path drop the trays an SB spool holds (D9). ``start_only`` is the check's (#11630): it
    takes that refusal in place of the raise, and the check goes on.
    """
    if native is not None:
        if request.project_id is not None:
            raise RunRefusalError(NATIVE_PROJECT_REFUSAL)
        if request.folder_id is not None:
            await require_native_folder(native, request.folder_id)
    elif request.folder_id is not None:
        await require_destination_folder(
            bambuddy_client(client), request.folder_id, settings.library_folder_id
        )
    with span("print_run.part_settings_refusal"):
        part_refusal = await part_settings_refusal(source, request, client)
    if part_refusal is not None:
        raise RunRefusalError(part_refusal)
    if request.filament_keys() and not source.is_sliced and settings.slicer_backend != "native":
        raise RunRefusalError(FILAMENT_SETTINGS_REFUSAL)
    with span("print_run.plate_ids"):
        laid_out = await source.plate_ids(client)
    asked = request.asked_plates()
    plate_ids = laid_out if asked is None else asked
    if not plate_ids:
        # ScadBuddy's writer always lays out one; a 3MF edited to list none has nothing
        # to queue, and every route below reads the first plate's outcome. Read
        # from the local 3MF before anything touches Bambuddy.
        raise RunRefusalError(
            "This output's 3MF lays out no plates, so there is nothing to print.",
        )
    plate_warnings: list[FilamentWarning] = []
    missing = [plate for plate in plate_ids if plate not in laid_out] if laid_out else []
    if source.is_sliced and missing:
        # A sliced file is never refused (#2671): the dialog offers only its plates, so
        # a request for another one prints the rest, or the file's first, and says so.
        kept = [plate for plate in plate_ids if plate not in missing]
        if kept:
            instead = "so it is left out" if len(missing) == 1 else "so they are left out"
        else:
            instead = f"so plate {laid_out[0]} is queued instead"
        plate_ids = kept or laid_out[:1]
        plate_warnings.append(
            FilamentWarning(
                kind="sliced-plate-missing",
                message=(
                    f"This file holds no {plates_named(missing)}, {instead}."
                    " Held for a manual start."
                ),
            )
        )
    elif missing:
        # Bambuddy does not check it either: the run would upload, then fail in the
        # slicer with no reason given (#1320).
        count = f"{len(laid_out)} plate{'s' if len(laid_out) != 1 else ''}"
        raise RunRefusalError(
            f"The 3MF has {count} ({', '.join(map(str, laid_out))}); "
            f"there is no {plates_named(missing)}.",
        )
    if route is not None and route.native:
        # The row, its model and its status from the registry and its report (D4): no
        # Bambuddy printer is listed or read, and a row Bambuddy does not reach prints.
        printer = route.printer
        printer_id = printer.id
        row = route.row
        path: RunPath = route.path
        report_status = route.status
        _check_resolvable(printer, any_model=source.is_sliced)
    else:
        named, bambuddy_id = await (
            naming
            if naming is not None
            else _named_printer(request.printer, request.printer_id, settings, printers)
        )
        if bambuddy_id is None:
            # A row Bambuddy does not reach: its status would carry printer id 0, which
            # nothing may key on (#4336 review M7). Refused before the key's 503 (#4442
            # M4): off the hot path, linking it to Bambuddy is what prints it.
            assert named is not None  # `_named_printer` refuses a request naming nothing
            raise RunRefusalError(_not_on_bambuddy(named))
        printer_id = bambuddy_id
        listed = None if route is None else route.listed
        if listed is not None and listed.id == printer_id:
            # `ensured_route` read it for this run's first check (#4551): one read.
            printer = listed
            _check_resolvable(printer, any_model=source.is_sliced)
        else:
            # Resolved before the path is decided (#4442 M2), so a row this run links or
            # merges takes its own path from its first run.
            printer = await _require_resolvable_printer(
                bambuddy_client(client), printer_id, any_model=source.is_sliced, listing=listing
            )
        row = await _ensure_row(printers, named, printer)
        if request.path == "bambuddy":
            # Asked for Bambuddy's path (#5352): no LAN report is read or required.
            path, report_status = "bambuddy", None
        else:
            path, report_status = await _registry_path(
                row, printers, reports, say_fallback=refuse_manual_pick
            )
    try:
        await refuse_unknown_spools(
            unknown_trays,
            row,
            inventory=None
            if route is not None and route.native
            else lambda: read_inventory(bambuddy_client(client), sb_reads),
        )
    except UnknownSpoolLoadedError as unknown:
        if start_only is None:
            raise
        start_only.unknown = unknown
    if source.is_sliced:
        # Nothing is sliced, so no preset need resolve (#2671): any active printer the
        # file was sliced for prints it (`any_model` above).
        printer_status = report_status or await read_status(bambuddy_client(client), printer_id)
        await record_seen(rack, None if row is None else row.id, printer_status)
        return PreparedRun(
            plate_ids=plate_ids,
            printer_id=printer_id,
            catalogue=None,
            printer_status=printer_status,
            printer_name=printer.name,
            printer_model=printer.model,
            warnings=plate_warnings
            + sliced_warnings(source.sliced_profile, printer, printer_status, plate_ids),
            project=project,
            printer="" if row is None else row.id,
            path=path,
        )
    # Read once for every plate: the catalogue is ~4000 presets on the live instance.
    # Read before the upload, so that what the choices alone refuse — mixed nozzle
    # sizes, no printer or process preset — is a 422 that leaves nothing in Bambuddy's
    # library. Slot errors need the plate's slots, which only a library file answers,
    # so those are still found after the upload, by `resolve` in `execute_run`. The run
    # reads it fresh, two GETs; the check reads the dialog's kept copy (#4196). A native
    # run's caller passes the image's (D5).
    read = (
        partial(catalogue_for, bambuddy_client(client), native=None)
        if catalogue is None
        else catalogue
    )
    # The status waits on nothing the catalogue answers: read beside it (#4196), and
    # dropped when the choices are refused.
    reading_status = (
        asyncio.create_task(read_status(client, printer_id))
        if report_status is None and client is not None
        else None
    )
    try:
        with span("print_run.catalogue"):
            presets = await read()
        refused = choice_errors(request.choices, presets, resolver_model(printer.model))
        if refused:
            raise RunRefusalError(" ".join(error.message for error in refused))
    except BaseException:
        await _drop(reading_status)
        raise
    printer_status = report_status or (
        await reading_status
        if reading_status is not None
        else await read_status(bambuddy_client(client), printer_id)
    )
    await record_seen(rack, None if row is None else row.id, printer_status)
    if refuse_manual_pick and request.rack_position is not None:
        # Only a manual pick needs the file judged, which reads its 3MF (#1752).
        _check_manual_pick(
            request,
            printer_status,
            laid_out=await source.states_nozzles(client),
        )
    return PreparedRun(
        plate_ids=plate_ids,
        printer_id=printer_id,
        catalogue=presets,
        printer_status=printer_status,
        printer_name=printer.name,
        printer_model=printer.model,
        project=project,
        printer="" if row is None else row.id,
        path=path,
    )


#: How a disagreeing printer's refusal ends.
PICK_AGAIN = "Pick the printer again."
#: The problem type of a disagreeing printer's refusal. It survives the run's refusal
#: (`PrintRunError.type`), so a batch print says it of its own step from the type and
#: ``reason``, never from the wording (`print_batches._queue_one`, #4551).
DISAGREEING_PRINTER_PROBLEM = "https://scadbuddy.dev/problems/disagreeing-printer"


class DisagreeingPrinterError(RunRefusalError):
    """A named row that links another Bambuddy printer, or none, than the one sent beside
    it (#4442 I1, #4516). ``reason`` is the detail without `PICK_AGAIN`, as an
    extension member, for a caller that says what to pick again itself."""

    def __init__(self, reason: str) -> None:
        super().__init__(f"{reason} {PICK_AGAIN}")
        self.type = DISAGREEING_PRINTER_PROBLEM
        self.extensions["reason"] = reason


async def registry_printer(
    printer: str,
    printer_id: int | None,
    settings: StoredSettings,
    printers: PrinterStore,
) -> tuple[PrinterRow | None, int | None]:
    """The registry row a dialog body names as ``printer`` beside ``printer_id``, and the
    Bambuddy printer it is, judged as a run judges them (`_named_printer`): for the reads
    that are not a run (Arrange, a quote, #4551). A disagreeing pair, a virtual printer
    with no target, or a virtual printer off the hot path's backends is the run's refusal
    (`RunRefusalError`, a 422); any other virtual printer is judged as its target."""
    return await _named_printer(printer, printer_id, settings, printers)


async def _named_printer(
    printer: str | None,
    sent: int | None,
    settings: StoredSettings,
    printers: PrinterStore | None,
) -> tuple[PrinterRow | None, int | None]:
    """:func:`_named` without the virtual printer: a request that names one is judged
    by its target."""
    named, bambuddy_id, _ = await _named(printer, sent, settings, printers)
    return named, bambuddy_id


async def _named(
    printer: str | None,
    sent: int | None,
    settings: StoredSettings,
    printers: PrinterStore | None,
) -> tuple[PrinterRow | None, int | None, PrinterRow | None]:
    """The registry row the request names, if it names one, the Bambuddy printer the
    run prints on (``None`` for a row Bambuddy does not reach), and the Bambuddy virtual
    printer the request names, if it names one (#9494): the row is then its target.

    Sent with ``printer_id``, ``printer`` is a cross-check (#4442 I1): every other choice
    in the body was made for that Bambuddy printer. A named row merged away or deleted
    since the body was made (a stored batch step, a dialog that has not re-read the
    registry) falls back to the row for ``printer_id``; a row that links another
    Bambuddy printer, or none (a row only the LAN reaches, #4516), is refused, so a
    disagreeing pair never prints on the Bambuddy printer."""
    if printer is None and sent is None and settings.printer_id is None:
        # The default printer when it links no Bambuddy printer (#4971, #5167); one that
        # links one gives ``printer_id``, the Bambuddy printer read through the registry.
        printer = settings.default_printer
    if printers is None or printer is None:
        printer_id = sent or settings.printer_id
        if printer_id is None:
            raise not_configured(
                "no printer is chosen and none is configured, so there is nothing to print on"
            )
        return None, printer_id, None
    named = await asyncio.to_thread(printers.get, printer)
    via: PrinterRow | None = None
    if named is not None and named.kind != "physical":
        # #9494: a Bambuddy virtual printer is planned on its target, the printer it
        # forwards to, and the run is handed to it (`_virtual_route`). Off the hot path's
        # backends no run can be, so no reader judges it as its target over Bambuddy.
        if not native_backends(settings):
            raise RunRefusalError(VIRTUAL_NEEDS_NATIVE)
        via = named
        target = (
            None
            if via.forwards_to is None
            else await asyncio.to_thread(printers.get, via.forwards_to)
        )
        if target is None:
            raise RunRefusalError(
                f"{via.name} is a Bambuddy virtual printer and cannot take a print:"
                f" {NO_TARGET_REFUSAL}."
            )
        named = target
    if sent is None:
        if named is None:
            raise RunRefusalError(
                f"There is no printer {printer} in the registry. Pick another printer."
            )
        return named, named.bambuddy_printer_id, via
    if named is None:
        logger.info(
            "the named printer is gone; printing on Bambuddy printer %s's row",
            sent,
            extra={"printer": printer, "printer_id": sent},
        )
        return None, sent, None
    if named.bambuddy_printer_id is None:
        # Never printed on the Bambuddy printer instead (#4516): the row may be one only
        # the LAN reaches, whose run the dialog asked for.
        raise DisagreeingPrinterError(
            f"disagreeing printer: {named.name} is not linked to Bambuddy printer {sent}."
        )
    if named.bambuddy_printer_id != sent:
        raise DisagreeingPrinterError(
            f"disagreeing printer: {named.name} is Bambuddy printer"
            f" {named.bambuddy_printer_id} now, not {sent}."
        )
    return named, sent, via


def _not_on_bambuddy(row: PrinterRow) -> str:
    if row.lan_host is not None:
        # The LAN prints only on the hot path's backends (`hot_path_native`, D2).
        return (
            f"{row.name} is reached only over the LAN, which ScadBuddy prints to only with"
            " its own slicer and library. Choose those in Settings, or link it to Bambuddy"
            " in Settings > Printers to print through Bambuddy."
        )
    return f"{row.name} is not linked to Bambuddy. Link it in Settings > Printers."


#: A native run when the API cannot open the printer's access code (Review Focus 4): it
#: has no KEK. The print worker holds none; the API opens the code for it (#5298 Task 33).
LAN_NEEDS_KEK = "LAN printing needs SCADBUDDY_SECRET_KEY_FILE on the API"


async def _registry_path(
    row: PrinterRow | None,
    printers: PrinterStore | None,
    reports: PrinterReportStore | None,
    *,
    say_fallback: bool = True,
) -> tuple[RunPath, PrinterStatus | None]:
    """The run's path to ``row`` and, on the native path, its status from the LAN
    report, which must be as fresh as `printers_now` needs it to call the printer
    online (#4442 I3): an older one is no report.

    When the store cannot open access codes (`PrinterStore.opens_access_codes`: the API
    has no KEK; on the print worker, which holds none, the API is asked, #5298 Task 33)
    the run takes Bambuddy's path: an ``auto`` row it reaches through Bambuddy too takes
    that path (#4442 review), and only a row set to ``native`` is the 503
    `LAN_NEEDS_KEK`. An API out of reach while the worker asks is raised as the report's
    read beside it is (`CrudUnavailableError`, which the run's retry tries again), never
    read as "no key": a blip must not move a run to Bambuddy's path or refuse it.
    ``say_fallback`` logs that fallback: on for a run, off for the dialog's checks, which
    would repeat it on every re-check."""
    if printers is None or row is None:
        return "bambuddy", None
    report = None if reports is None else await asyncio.to_thread(reports.get, row.id)
    now = datetime.now(UTC)
    path = run_path(row, None if report is None else report[1], now=now)
    if path == "bambuddy":
        return path, None
    if not await asyncio.to_thread(printers.opens_access_codes):
        if row.preferred_path == "auto" and row.bambuddy_printer_id is not None:
            # Said, so an API that lost its key does not silently put runs on Bambuddy's path.
            if say_fallback:
                logger.info(
                    "printer %s takes Bambuddy's path: the API has no key for the LAN",
                    row.id,
                )
            return "bambuddy", None
        raise ApiError(status.HTTP_503_SERVICE_UNAVAILABLE, LAN_NEEDS_KEK)
    return path, _fresh_status(row, report, now)


def _fresh_status(
    row: PrinterRow, report: tuple[dict[str, Any], datetime] | None, now: datetime
) -> PrinterStatus:
    """``row``'s status from its LAN ``report``, refused when there is none or it is
    older than `printers_now` calls the printer online."""
    if report is None:
        raise RunRefusalError(
            f"{row.name} has not reported over the LAN yet, so its trays and nozzles are not"
            " known. Wait for it to come online, or set its path to Bambuddy."
        )
    data, seen_at = report
    if not is_fresh(seen_at, now):
        minutes = max(1, int((now - seen_at).total_seconds() // 60))
        raise RunRefusalError(
            f"{row.name} has not reported over the LAN for {minutes} min, so its trays and"
            " nozzles are not known. Wait for it to come online, or set its path to Bambuddy."
        )
    # Parsed here, never from a dumped status, so nothing it drops is relied on (#4336
    # review M6).
    return status_from_report(
        row, LanReport(serial=row.serial, received_at=seen_at, print=data), now=now
    )


#: A run handed to a virtual printer reads the native slicer's file (#9494).
VIRTUAL_NEEDS_NATIVE = (
    "ScadBuddy hands a print to a Bambuddy virtual printer only with its own slicer,"
    " library and store. Choose those in Settings, or print on the target."
)


async def _virtual_route(
    settings: StoredSettings,
    printers: PrinterStore | None,
    reports: PrinterReportStore | None,
    via: PrinterRow,
    target: PrinterRow | None,
    bambuddy_id: int | None,
    *,
    decide: Callable[[StoredSettings, RunPath], bool],
    asked: RunPath | None,
) -> RunRoute:
    """The route of a run handed to the virtual printer ``via`` (#9494): planned on its
    ``target``'s fresh LAN report, whatever the target's own path, and always over the
    LAN (`printers/virtual_dispatch.py`). Refused when the virtual printer cannot take
    it (`unprintable`), when the backends are not the hot path's, or when the request
    asked for Bambuddy's path."""
    assert printers is not None  # `_named` names a virtual printer only from the registry
    if asked == "bambuddy":
        raise RunRefusalError(
            f"{via.name} is a Bambuddy virtual printer, which takes a print over the LAN"
            ' only. Leave path out, or ask for "native".'
        )
    reason = unprintable(via, target)
    if reason is not None or target is None:
        raise RunRefusalError(f"{via.name} cannot take a print: {reason}.")
    if not decide(settings, "native"):
        raise RunRefusalError(VIRTUAL_NEEDS_NATIVE)
    if not await asyncio.to_thread(printers.opens_access_codes):
        raise ApiError(status.HTTP_503_SERVICE_UNAVAILABLE, LAN_NEEDS_KEK)
    report = None if reports is None else await asyncio.to_thread(reports.get, target.id)
    return RunRoute(
        row=target,
        printer_id=bambuddy_id,
        path="native",
        status=_fresh_status(target, report, datetime.now(UTC)),
        native=True,
        via=via,
    )


async def _ensure_row(
    printers: PrinterStore | None, row: PrinterRow | None, printer: Printer
) -> PrinterRow | None:
    """``row``, else the row for the Bambuddy ``printer``, made from its listing when
    there is none (`PrinterStore.ensure_bambuddy`)."""
    if printers is None or row is not None:
        return row
    # Imported here, as the store's type above: `printers.store` reads Postgres.
    from scadbuddy.printers.store import BAMBUDDY_ACTOR

    return await asyncio.to_thread(
        printers.ensure_bambuddy,
        printer.id,
        serial=printer.serial_number,
        name=printer.name,
        model=printer.model,
        by=BAMBUDDY_ACTOR,
    )


class PreparedPlates(BaseModel):
    """What :func:`prepare_run` checked, without the preset catalogue: the part that
    crosses a workflow's history (#1052). :func:`plan_run` reads the catalogue again."""

    plate_ids: list[int]
    printer_id: int
    #: Without the rack's serials: this crosses the history, and a hotend's serial goes
    #: only into the database (spec 2026-10-01 §7, #1032). Nothing after the check
    #: needs one: the enqueue ranks the rack on a status it reads itself.
    printer_status: PrinterStatus | None = None
    #: A sliced file's warnings (#2671), carried to the run's own.
    warnings: list[FilamentWarning] = Field(default_factory=list)
    #: As :attr:`PreparedRun.printer_model`. ``None`` in a run accepted before it was
    #: carried, which then says nothing of an unlisted plate.
    printer_model: str | None = None
    #: As :attr:`PreparedRun.project`. ``None`` in a run accepted before it was carried,
    #: whose plan resolves the project itself. The plan trusts it: a default project
    #: deleted between the check and the plan fails the run on its folder rather than
    #: falling through to "No project", a window of seconds accepted for one read
    #: (#4008 review).
    project: ResolvedProject | None = None
    #: As :attr:`PreparedRun.printer` and :attr:`PreparedRun.path`; the defaults are a
    #: run accepted before the registry (#3823), which is Bambuddy's.
    printer: str = ""
    path: RunPath = "bambuddy"
    #: Set only by a check that put the run on the LAN (plan 3a Task 9): what the
    #: workflow's LAN branch keys on. A run checked by a build before it, which could
    #: plan ``path="native"`` without the check's gate, stays on Bambuddy's branch.
    lan_start: bool = False
    #: The Bambuddy virtual printer the run is handed to (#9494): its registry row.
    #: ``printer`` is then its target, which the run is planned on.
    virtual: str | None = None

    @field_validator("printer_status", mode="after")
    @classmethod
    def _without_serials(cls, status: PrinterStatus | None) -> PrinterStatus | None:
        if status is None or not any(slot.serial_number for slot in status.nozzle_rack):
            return status
        rack = [slot.model_copy(update={"serial_number": ""}) for slot in status.nozzle_rack]
        return status.model_copy(update={"nozzle_rack": rack})

    @classmethod
    def of(cls, prepared: PreparedRun) -> PreparedPlates:
        return cls(
            plate_ids=prepared.plate_ids,
            printer_id=prepared.printer_id,
            printer_status=prepared.printer_status,
            warnings=prepared.warnings,
            printer_model=prepared.printer_model,
            project=prepared.project,
            printer=prepared.printer,
            path=prepared.path,
        )


class PlatePlan(BaseModel):
    """One plate, resolved and ready to slice and queue."""

    plate_id: int
    #: ``None`` when nothing is sliced (:attr:`sliced_file_id`).
    plan: SlicePlan | None = None
    #: The sliced file queued as it is, with no slice (#2671): a sliced library file
    #: itself, or ScadBuddy's own earlier slice of the same copy with the same presets.
    sliced_file_id: int | None = None
    filaments: QueueFilaments | None = None
    #: Each slot's chosen spool, for the rack's Glow test (#836, spec §3).
    spools: dict[int, SpoolOption] = Field(default_factory=dict)
    #: The id the filament plan names for each slot, so the rack pick can say why Glow
    #: was not checked on a slot (#6876). ``None`` in a plan recorded before it.
    chosen: dict[int, int] | None = None
    #: Whether two of :attr:`plan`'s filament slots still share a preset name after
    #: ``SlotPresets.planned`` (#4649): only then can Bambuddy's slicer have
    #: dropped the prime tower, so only then is the slice read for it. ``None`` (a plan
    #: from before it, or one no ``SlotPresets`` saw) reads every multi-slot plate.
    slots_share_a_name: bool | None = None
    #: The side each slot of a sliced file prints from, as the file states it
    #: (`filaments3mf.SlicedPlate.sides`): what a LAN start's tray must feed (#8683) when
    #: the run has no :attr:`PlannedRun.nozzle_plan`. Empty when the file does not say.
    sides: dict[int, Side] = Field(default_factory=dict)


#: A run on the native slicer without Bambu Studio's profiles (a process outside the
#: image): nothing can slice it.
NATIVE_SLICER_UNAVAILABLE = "the native slicer is not set up here: Bambu Studio's profiles"


class PlannedRun(BaseModel):
    """Everything a run decides before its first slice (:func:`plan_run`): what was
    uploaded, each plate's plan, and every warning the result reports."""

    library_file_id: int
    folder_id: int | None = None
    project_id: int | None = None
    printer_id: int
    nozzle_size: str
    copies: int
    options: PrintOptions
    plates: list[PlatePlan]
    warnings: list[FilamentWarning] = Field(default_factory=list)
    #: How the rack is ranked, a hand-picked position, and whether there is a rack (#836).
    rack_algorithm: RackAlgorithm = DEFAULT_ALGORITHM
    rack_position: int | None = None
    has_rack: bool = False
    #: Which nozzle each filament prints from, as the 3MF states it (#2166).
    nozzle_plan: NozzlePlan | None = None
    #: Who slices its plates (plan 2026-10-16 Task 13): ``native`` runs ``slice_run``
    #: on ``library_queue``, which a workflow cannot read from the settings. The defaults
    #: keep every recorded ``print_plan`` result reading as Bambuddy's.
    slicer: Literal["bambuddy", "native"] = "bambuddy"
    library_queue: str = "library"
    #: The registry printer (#3823, plan Task 8) and the path the run takes to it. The
    #: defaults keep every recorded ``print_plan`` result reading as Bambuddy's.
    printer: str = ""
    path: RunPath = "bambuddy"
    #: As :attr:`PreparedPlates.lan_start`: the plates are started over the LAN.
    lan_start: bool = False
    #: Whether a LAN run of several prints waits, after each, for someone to say the
    #: plate is clear before it starts the next (#4939): ``lan_require_plate_clear`` as
    #: the plan read it. A run planned with ``queue_when_busy`` also reads a printer
    #: that holds an ended print as busy with it (#6871). The default keeps every
    #: recorded ``print_plan`` result as before.
    plate_clear: bool = False
    #: Whether a LAN run reads the printer before its first upload and, finding it busy,
    #: waits for it rather than send (#6871): ``lan_queue_when_busy`` as the plan read
    #: it. The default keeps every recorded ``print_plan`` result as before.
    queue_when_busy: bool = False
    #: As :attr:`PreparedPlates.virtual`: each plate is handed to that Bambuddy virtual
    #: printer (#9494). ``None`` in every recorded ``print_plan`` result.
    virtual: str | None = None


class QueuedPlate(BaseModel):
    """One plate on the queue (:func:`queue_plate`): its item, and the rack positions
    sent for it, never with a hotend's serial (spec 2026-10-01 §7), so it may cross a
    workflow's history."""

    item_id: int
    picks: list[RackSentPick] = Field(default_factory=list)
    warnings: list[FilamentWarning] = Field(default_factory=list)


class SlicedRequirements(Protocol):
    """The one read :func:`sliced_as_planned` makes; ``BambuddyClient`` is one."""

    async def filament_requirements(
        self, file_id: int, *, plate_id: int | None = None
    ) -> FilamentRequirements: ...


async def sliced_as_planned(
    client: SlicedRequirements, *, sliced: int, plate_id: int, colours: Sequence[str]
) -> FilamentRequirements | None:
    """Refuse a slice that gave a slot another slot's filament (#4013), before it is
    queued: a slot the plate prints with that comes back in the colour chosen for
    another slot, not its own.

    That is what Bambuddy's ``substitute_unused_plate_filaments`` does to a slot it
    thinks the plate leaves unused: it takes another slot's preset and colour, and the
    slice still succeeds. A black spool then ran a glow profile, and the run said it had
    printed what was chosen. Only that is judged: a colour that is no other slot's (one
    Bambuddy spells or rounds otherwise, or a slot with none chosen or read back) is not
    evidence of a swap, and refusing on it would refuse prints that are right.
    The plan pads a slot with no colour chosen as ``#FFFFFF`` (``resolver``), so a
    slot coming back white counts as another's only where white was really chosen or
    padded; both are slots the plan sliced in white.

    Returns what it read, for the rack pick to rank from rather than read again, or
    ``None`` when Bambuddy did not answer."""
    try:
        requirements = await client.filament_requirements(sliced, plate_id=plate_id)
    except ApiError as error:
        if not is_transient(error):
            raise
        # A large 3MF can outlast this read (#2550), and the run is built to go ahead
        # without one: not answering is no evidence of a swap.
        logger.warning(
            "could not check sliced file %s's filaments, queueing it unchecked: %s",
            sliced,
            error.detail,
        )
        return None
    chosen = [normalise_colour(colour) for colour in colours]
    for filament in requirements.filaments:
        slot = filament.slot_id
        if not filament.used_in_plate or not 1 <= slot <= len(chosen):
            continue
        own, got = chosen[slot - 1], normalise_colour(filament.color)
        others = {
            colour
            for index, colour in enumerate(chosen, start=1)
            if index != slot and colour is not None and colour != own
        }
        if own is not None and got is not None and got != own and got in others:
            raise ApiError(
                status.HTTP_502_BAD_GATEWAY,
                f"Bambuddy sliced plate {plate_id} with filament {slot} in {got}, the colour"
                f" chosen for another filament, not its own {own}, so it was not queued: the"
                " slice would print that spool with another filament's profile.",
                sliced_library_file_id=sliced,
            )
    return requirements


async def queue_plate(
    client: BambuddyClient,
    *,
    planned: PlannedRun,
    plate: PlatePlan,
    sliced: int,
    rack: RackUsage | None,
) -> QueuedPlate:
    """Choose the rack hotends for ``plate``'s sliced file, ``POST /queue/`` once, then
    save the picks, whatever the print's subject: every print is followed and settled
    (#1073). The pick and the save never raise (spec 2026-10-01 §5): only the check that
    the slice holds the filaments sent for it (:func:`sliced_as_planned`, #4013) and the
    queue call can fail."""
    read = (
        await sliced_as_planned(
            client, sliced=sliced, plate_id=plate.plate_id, colours=plate.plan.filament_colours
        )
        if plate.plan is not None
        else None
    )
    notes: list[FilamentWarning] = []
    if (
        planned.slicer == "bambuddy"
        and plate.plan is not None
        and len(plate.plan.filament_presets) > 1
        and plate.slots_share_a_name is not False
    ):
        # Before the queue call, which is made once: this never raises (#3962). Slots
        # that each reach the CLI under a name of their own keep the tower, so their
        # slice is not downloaded to look (#4649).
        notes += await tower_dropped(
            client,
            sliced=sliced,
            plate_id=plate.plate_id,
            process=plate.plan.process_preset,
            process_overrides=plate.plan.process_overrides,
        )
    choice = (
        await rack_chooser(
            client,
            printer_id=planned.printer_id,
            printer=planned.printer or None,
            plate_id=plate.plate_id,
            spools=plate.spools,
            chosen=plate.chosen,
            algorithm=planned.rack_algorithm,
            manual_position=planned.rack_position,
            rack=rack,
            warnings=notes,
            requirements=read,
        )(sliced)
        if planned.has_rack
        else None
    )
    item = await enqueue_plate(
        client,
        sliced=sliced,
        printer_id=planned.printer_id,
        plate_id=plate.plate_id,
        copies=planned.copies,
        project_id=planned.project_id,
        options=planned.options,
        filaments=plate.filaments,
        nozzle_rack_choice=choice.nozzle_rack_choice if choice is not None else None,
    )
    picks = list(choice.picks) if choice is not None else []
    await save_picks(rack, planned.printer or None, [item], picks, copies=planned.copies)
    return QueuedPlate(
        item_id=item,
        # Group ids repeat across plates, so each pick names its plate.
        picks=[
            RackSentPick(plate_id=plate.plate_id, group_id=pick.group_id, position=pick.position)
            for pick in picks
        ],
        warnings=notes,
    )


def planned_process_overrides(
    source: PrintSource,
    request: PrintRunRequest,
    *,
    from_profiles: Mapping[str, ProcessValue],
    supports: Mapping[str, ProcessValue],
    stated_off: bool,
    own: bool = True,
) -> dict[str, ProcessValue]:
    """``SlicePlan.process_overrides``, each source over the ones before it: the applied
    filament profiles' (``from_profiles``, `profile_overrides`), the template's
    ``print_settings`` or a library file's own (#11654), the shaped ``supports``
    (`support_overrides`), the tower a file states off (``stated_off``,
    `file_tower_overrides`), the request's tower and
    ``print_sequence``, then the request's own ``process_overrides``. With ``own``
    false, the plan as it would be if the request's ``process_overrides`` set no key:
    the print check's filament baselines skip a key this sets (#10069)."""
    overrides = request.overrides() if own else {}
    dropped = template_keys_dropped(request.prime_tower)
    return {
        **from_profiles,
        **{
            k: v
            for k, v in source.print_settings.items()
            # A support key the template set as a list is not `supports`' (it
            # shapes single values only), so it goes as written (#2998).
            if (k not in SUPPORT_KEYS or isinstance(v, list)) and k not in dropped
        },
        **supports,
        **file_tower_overrides(stated_off, request.prime_tower, overrides),
        **prime_tower_overrides(request.prime_tower),
        **({} if request.print_sequence is None else {"print_sequence": request.print_sequence}),
        # #2998: any setting the request names, over everything above.
        **overrides,
    }


async def plan_run(
    client: BambuddyClient | None,
    source: PrintSource,
    settings: StoredSettings,
    request: PrintRunRequest,
    prepared: PreparedPlates,
    *,
    reuse_slices: bool = True,
    native: NativeSliceStarter | None = None,
    title: str | None = None,
    held: HeldTrays | None = None,
    presets: SpoolPresetSource | None = None,
    reads: SbSpoolReads | None = None,
    slot_presets: Mapping[int, Sequence[EffectivePreset]] | None = None,
    slot_colours: Mapping[int, str] | None = None,
) -> PlannedRun:
    """Upload, then resolve every plate, before anything is sliced (spec §4).

    With ``slot_presets`` (a storefront price's slice, #6574) a slot with no spool is
    sliced with its filament type's preset in the file's own colour, or in its
    ``slot_colours`` entry, by slot id (#6710, ``resolver.resolve``).

    With ``slicer_backend`` ``native`` the plates are sliced by the native slicer
    (``native``, the image's profiles; a 503 without them), and a reprint reuses a
    native slice's upload, looked up under its native preset key (plan 2026-10-16 Task
    13).

    With ``reuse_slices``, a plate ScadBuddy sliced before with the same presets queues
    that slice (#2671). The dialog's background slice passes ``False``: it slices to
    show the toolpath, and a lookup there only costs GETs (#2691 review).

    A print into a project also records its printer and nozzle for that project
    (:meth:`PrintSource.remember_project`, in the ``print_finish`` activity), which is what the
    next Generate into it lays its file out for.

    Always the slice-and-queue route: there is no pipeline to run. Bambuddy still
    decides AMS tray and extruder placement at dispatch — no ``ams_mapping`` is sent
    (spec §6).

    Every plate is resolved before any is sliced, so a slot error is a 422 with nothing
    on Bambuddy's queue, however many plates the print has. The upload reuses a copy
    Bambuddy already has (``ensure_uploaded``), so running this again uploads nothing
    new.

    A native run (``prepared.lan_start``, the check's decision, plan 2026-10-18 D2) reads
    nothing of Bambuddy, and ``client`` is ``None`` (D3): the presets are the image's
    (D5), the choices the report's trays (D1), and the copy goes into the native library
    (D6), in the request's folder or the ``title``'s template folder, never a project.
    ``held`` is the SB spool in each of those trays (#6262: the inventory's `TrayView`,
    or the background slice's `SbSpools`, no shelf), as the dialog shows them, so a
    low-filament warning judges the spool's grams (#4551) and a start books against it;
    ``presets`` reads the chosen SB spools' presets (:func:`resolve_plates`). Without
    them a native run plans on the trays alone.

    On Bambuddy's path the choices are ScadBuddy's own spools, read from ``reads`` (#6262
    Task 7), which also read their presets; a plan that still names Bambuddy spools (an
    in-flight run's input from before it) is read as SB numbers first (`sb_plan`).
    """
    if not prepared.lan_start:
        request = request.model_copy(
            update={"filament_plan": await sb_plan(request.filament_plan, reads)}
        )
    if source.is_sliced:
        return await _plan_sliced(
            client, source, settings, request, prepared, reads=reads, held=held
        )
    native_slicing = settings.slicer_backend == "native"
    if native_slicing and native is None:
        raise ApiError(status.HTTP_503_SERVICE_UNAVAILABLE, NATIVE_SLICER_UNAVAILABLE)
    native_run = prepared.lan_start
    if native_run and native is None:
        raise ApiError(status.HTTP_503_SERVICE_UNAVAILABLE, NATIVE_SLICER_UNAVAILABLE)
    if native_run:
        # #8683: an SB spool a tray of this printer holds is planned as that tray; one no
        # tray holds is sliced with its own presets, and the run waits for it to be loaded
        # (``force_colour_match`` on) or refuses it before this (off; `workflows/
        # print_activities.py` `plan`).
        request = request.model_copy(
            update={"filament_plan": held_tray_plan(request.filament_plan, held)}
        )
    profiles = native.profiles if native_run and native is not None else None
    plate_ids = prepared.plate_ids
    printer_id = prepared.printer_id
    printer_status = prepared.printer_status
    choices = request.choices
    catalogue = await catalogue_for(None if native_run else client, native=profiles)
    model = resolver_model(prepared.printer_model)
    one_extruder = has_one_extruder(prepared.printer_model)
    process = process_preset_for(choices, catalogue, model)
    # The file's own settings (#11654), before anything reads the source's
    # `print_settings`; its filaments' once each plate's spools are known, below.
    await settle_file_settings(
        source,
        request,
        client,
        printer_model=prepared.printer_model,
        native_slicing=native_slicing,
    )
    # #717: a profile that cannot apply is skipped with a warning, never refused.
    # One read of the preset's values for the profiles and the supports (#2804 review).
    read = values_for(None if native_run else client, native=profiles)
    from_profiles, profile_warnings, applied_profiles = await profile_overrides(
        client, process, request.filament_profiles, read=read, native_slicer=native_slicing
    )
    # The source places, recolors and uploads what it prints (#105, #126, #476), into
    # the project's folder when there is one (#79, #316). Never `planned_project` on a
    # native run: it falls back to Bambuddy's project list (D6).
    project_id = (
        None
        if native_run
        else await planned_project(bambuddy_client(client), request, settings, prepared)
    )
    # ScadBuddy plans each filament's nozzle (#2166) and states it in the 3MF.
    # One read of the inventory for the plan and every plate's options (#480); a native
    # run's choices are the trays, so its plan reads none (D1).
    inventory: Inventory = (
        [] if native_run else await read_inventory(bambuddy_client(client), reads)
    )
    if not native_run and presets is None and reads is not None:
        presets = InventoryPresets(reads, inventory)
    # A storefront price's slots have no spool: its choices name the sides the back
    # office would keep for spools of its filaments (#8100).
    nozzle_plan = (
        stock_plan(printer_status, choices.nozzles, choices.sides, one_extruder=one_extruder)
        if slot_presets is not None and not request.filament_plan.slots
        else await plan_for(
            client,
            printer_status,
            printer_id,
            request.filament_plan,
            choices.nozzles,
            choices.sides,
            inventory=inventory,
            one_extruder=one_extruder,
        )
    )
    # Never refused (#1899): a support setting that cannot be shaped is left out.
    supports, support_warnings = await support_overrides(
        client,
        process,
        without_overridden(
            wanted_settings(source.print_settings, request.supports),
            request.overrides(),
        ),
        read=read,
    )
    # Nor a prime tower setting (#3628): it is sent, with a warning when the preset lacks it.
    # No second round trip: `read` (values_for) answers again what supports just read.
    tower_warnings = await prime_tower_warnings(
        client, process, request.prime_tower, read=read, overrides=request.overrides()
    )
    # #2998: nor any process override; a key the preset lacks is said, and sent.
    tower_warnings += await _override_warnings(request, process, read)
    # An Arrange with the tower off states it in the file (#3770), but the slicer's process
    # preset replaces the file's own `enable_prime_tower`: the "0" goes as an override
    # unless the print says on or off, and a print that says on gets room for the tower.
    asked = tower_asked(request.prime_tower, request.overrides())
    # Not a second download: `fetched_3mf` is the source's one fetch (`_fetch`), kept per
    # source and shared with `file_to_print` and its upload below.
    fetched = await source.fetched_3mf(client)
    stated_off = fetched is not None and await asyncio.to_thread(stated_tower_off, fetched)
    # The plan's sides (one chosen by hand, or each Track Switch inlet's, #4272) are
    # kept only in a file of one plate (#3955 review): the map it pins is read by a slice
    # of the whole file, which for more plates prints them all.
    filament_map = _filament_map(
        nozzle_plan,
        len(source.colours),
        one_plate=nozzle_plan is not None
        and nozzle_plan.keeps_sides
        and len(await source.plate_ids(client)) <= 1,
    )
    folder_id = request.folder_id
    if native_run:
        library = source.native
        if library is None:
            raise ApiError(
                status.HTTP_503_SERVICE_UNAVAILABLE,
                "a native print needs ScadBuddy's own library, which does not serve here",
            )
        folder_id = await native_destination(library, folder_id=folder_id, title=title)
    printed = await source.file_to_print(
        client,
        printer_id=printer_id,
        nozzle_size=choices.nozzles[0].size,
        plan=request.filament_plan,
        project_id=project_id,
        folder_id=folder_id,
        native_copy=native_run,
        printer_model=prepared.printer_model,
        # Only the sides the plan uses, or else the sides with the nozzle, are offered
        # to the slicer (#834, #2181), and each side states the flow chosen for it (#484).
        nozzle_stats=(
            nozzle_plan.nozzle_stats(choices.nozzles)
            if nozzle_plan is not None
            else slicer_nozzle_stats(
                printer_status,
                choices.nozzles,
                one_extruder=one_extruder,
                fitting=fitting_hotends(
                    printer_status,
                    choices.nozzles[0].size,
                    VOLUME_TYPE[choices.nozzles[0].flow],
                ),
            )
        ),
        nozzle_volume_type=slicer_volume_types(choices.nozzles, one_extruder=one_extruder),
        chosen_colours=_chosen_colours(request.filament_plan, inventory, printer_status),
        filament_map=filament_map,
        # #5571: the same copy for the quote, the background slice and the print; with
        # the template's own under the request's (#5626).
        part_settings=overrides_of(await run_part_settings(source, request, client)),
        tower_on=stated_off and asked is True,
        # As the print check judges it (`check_tower`): the slice's "No sparse layers",
        # from the source's `print_settings` (a template's, or what a library file's author
        # changed, #11654), the print's choice and its overrides; never the 3MF's stated
        # value alone.
        no_sparse_layers=slice_no_sparse(request, source.print_settings),
        repair=request.repair_mesh is True,
        # #6820: the slicer applies a plate's own settings over the process file, so
        # the request's choices a plate can state are written over the plates' too, the
        # explicit override over the `print_sequence` shorthand, as in the plan below.
        plate_settings=plate_overrides(
            {
                **(
                    {}
                    if request.print_sequence is None
                    else {"print_sequence": request.print_sequence}
                ),
                **request.overrides(),
            }
        ),
    )
    library_file_id = printed.id
    # The picker's project is its own control (ProjectPicker, defaulting to the last
    # one), so a remembered project_id is dropped here rather than half-applied.
    print_options = resolve_print_options(
        settings,
        source.options_scope,
        printer_id,
        request_scope(request.copies, request.options),
        printer=prepared.printer or None,
    ).model_copy(update={"project_id": None})
    copies = print_options.quantity or 1

    # Each plate's slots are read on their own: a plate uses only some of the project's
    # filaments (#83). The one plan applies to every plate because a slot is a project
    # filament, not a plate position (#180), so slot 2 is the same colour on every plate.
    ready: list[tuple[int, FilamentOptions, Resolved, SlicePlan]] = []
    if native_run and printer_status is None:
        raise ApiError(
            status.HTTP_500_INTERNAL_SERVER_ERROR,
            "a native run was checked without its printer's report",
        )
    # The native library's copy answers no slots (#3827), so an output's are read from
    # its own 3MF, as the check reads them (#4710): else each plate needs a spool for
    # every colour of the file, where the dialog sends one for the plate's own. The
    # background slice and the run plan from a fresh source. An unreadable 3MF is said,
    # so the #4710 refusal is recognised if it comes back.
    if native_run and isinstance(source, OutputSource) and await source.read_local() is None:
        logger.warning(
            "a native run cannot read the output's slots, so every plate needs a spool"
            " for every colour",
            extra={"output_id": source.meta.id},
        )
    per_plate = await gather_plate_options(
        client,
        library_file_id=library_file_id,
        printer_id=printer_id,
        plate_ids=plate_ids,
        fallback_colours=list(source.colours),
        inventory=None if native_run else inventory,
        # The file's own slots when it was read (#2550, #2720): a plate's colours are the
        # model's, not the run's recoloured copy's, as the dialog showed them. Intended.
        known=await known_slots(source),
        native=source.native,
        # A native run's choices are the report's trays (D1), with the SB spool the
        # dialog showed in each (#4551, #6262): its weights for the low-filament warnings,
        # its number for its presets (`resolve_plates`) and its id for the start's uses.
        trays_from=printer_status if native_run else None,
        held=held if native_run else None,
        nozzle=choices.nozzles[0].size,
    )
    if not native_run:
        per_plate = [with_trays(options, printer_status, printer_id) for options in per_plate]
    every, errors = await resolve_plates(
        client,
        plate_ids,
        per_plate,
        request.filament_plan,
        choices,
        catalogue,
        model=model,
        presets=presets,
        slot_presets=slot_presets,
        slot_colours=slot_colours,
    )
    from_file = _taken_filament_settings(
        await settle_file_settings(
            source,
            request,
            client,
            printer_model=prepared.printer_model,
            native_slicing=native_slicing,
            per_plate=per_plate,
        )
    )
    for plate_id, options, resolved in zip(plate_ids, per_plate, every, strict=True):
        if resolved.errors:
            continue
        if resolved.printer_preset is None or resolved.process_preset is None:
            # The resolver reports both as errors, so this only narrows the types; it
            # is still a refusal, never an assertion.
            raise ApiError(
                status.HTTP_422_UNPROCESSABLE_CONTENT,
                f"Bambuddy has no printer preset {resolved.printer_preset_name!r} or no "
                "process preset for the chosen nozzle.",
            )
        plan = SlicePlan(
            # A map chosen by hand is read only by a slice of the whole file (#3955).
            whole_file=source.slices_whole_file
            or (filament_map is not None and filament_map.pinned),
            printer_preset=resolved.printer_preset,
            process_preset=resolved.process_preset,
            filament_presets=resolved.filament_presets,
            filament_colours=resolved.filament_colours,
            bed_type=resolved.bed_type,
            # #2799: a profile's filament settings go into the matching slots' filament
            # files, which only the native slicer slices with, over the ones the file's
            # author changed (#11654); #9179: the request's own over both, key by key
            # (`prepare_run` refuses them on Bambuddy's slicer).
            filament_process_values=native_slicing and request.filament_process_values is not False,
            filament_overrides=(
                merged_filament_settings(
                    plate_filament_settings(from_file, options),
                    slot_filament_overrides(applied_profiles, options, request.filament_plan),
                    plate_filament_settings(request.filament_keys(), options),
                )
                if native_slicing
                else {}
            ),
            process_overrides=planned_process_overrides(
                source,
                request,
                from_profiles=from_profiles,
                supports=supports,
                stated_off=stated_off,
            ),
        )
        ready.append((plate_id, options, resolved, plan))
    if errors:
        raise ApiError(status.HTTP_422_UNPROCESSABLE_CONTENT, " ".join(errors))
    shared_names: dict[int, bool] = {}
    if not native_slicing and not native_run and client is not None:
        # Bambuddy's slicer drops the prime tower when slots share one preset name
        # (#3962): each repeat gets a preset of its own, before any key is taken, so
        # the preview, the slice and a reprint's lookup all name the same refs.
        own_presets = SlotPresets(client, catalogue)
        slotted: list[tuple[int, FilamentOptions, Resolved, SlicePlan]] = []
        for plate_id, options, resolved, unslotted in ready:
            slotted_plan, shared_names[plate_id] = await own_presets.planned(unslotted)
            slotted.append((plate_id, options, resolved, slotted_plan))
        ready = slotted

    # Here, not at the top: see the `TYPE_CHECKING` import.
    from scadbuddy.slicing.start import NativeSliceKeys

    native_keys = (
        NativeSliceKeys(native, None if native_run else client) if native is not None else None
    )

    async def reuse_key(plan: SlicePlan, plate_id: int) -> str:
        if native_keys is None or not native_slicing:
            return slice_request(plan, plate_id).preset_key
        try:
            return await native_keys.key(plan, plate_id)
        except ProfileImageError as error:
            raise ApiError(status.HTTP_503_SERVICE_UNAVAILABLE, str(error)) from None
        except ProfileError as error:
            raise ApiError(status.HTTP_422_UNPROCESSABLE_CONTENT, str(error)) from None

    async def recorded(plan: SlicePlan, plate_id: int) -> SlicedCopy | None:
        return await source.recorded_slice(client, library_file_id, await reuse_key(plan, plate_id))

    # ScadBuddy's own slice of this copy with these presets, when it has one (#2671):
    # every plate's looked up together, each a few GETs (#2691 review).
    reused: list[SlicedCopy | None] = (
        list(await asyncio.gather(*(recorded(plan, plate_id) for plate_id, _, _, plan in ready)))
        if reuse_slices
        else [None] * len(ready)
    )
    planned = [(*plate, sliced) for plate, sliced in zip(ready, reused, strict=True)]

    hardware = await _hardware_warnings(
        None if native_run else client,
        printer_id,
        choices,
        printer_status,
        printer_name=planned[0][1].printer_name,
        printer_model=prepared.printer_model,
        plate_type=request.plate_type(source.print_settings),
    )
    hardware += high_flow_warnings(
        printer_status,
        choices.nozzles,
        rack_picked=direct_unit(printer_status) is not None,
        laid_out=await source.states_nozzles(client),
        sides=nozzle_plan.sides if nozzle_plan is not None else None,
    )
    warnings = profile_warnings + _filament_warnings(
        [(options, resolved.warnings) for _, options, resolved, _, _ in planned],
        request.filament_plan,
        copies,
    )
    return PlannedRun(
        library_file_id=library_file_id,
        folder_id=printed.folder_id,
        project_id=project_id,
        printer_id=printer_id,
        nozzle_size=choices.nozzles[0].size,
        copies=copies,
        options=print_options,
        plates=[
            PlatePlan(
                plate_id=plate_id,
                plan=plan,
                sliced_file_id=None if reused is None else reused.id,
                filaments=queue_filaments(options, request.filament_plan),
                spools=_spools_by_slot(options, request.filament_plan),
                chosen=_chosen_ids(request.filament_plan),
                slots_share_a_name=shared_names.get(plate_id),
            )
            for plate_id, options, _, plan, reused in planned
        ],
        warnings=warnings + hardware + support_warnings + tower_warnings + _reused_notes(planned),
        rack_algorithm=request.rack_algorithm
        or settings.rack_algorithm(printer_id, prepared.printer or None),
        rack_position=request.rack_position,
        # A readable status with no rack (any printer but an H2C) has nothing to pick: no
        # extra read per plate, and no rack warning on a printer without one. An
        # unreadable status still tries, since the pick reads a fresh one (#1043).
        has_rack=printer_status is None or bool(rack_positions(printer_status.nozzle_rack)),
        nozzle_plan=nozzle_plan,
        slicer="native" if native_slicing else "bambuddy",
        library_queue=native.library_queue if native is not None else "library",
        printer=prepared.printer,
        path=prepared.path,
        lan_start=prepared.lan_start,
        virtual=prepared.virtual,
    )


def _reused_notes(
    planned: list[tuple[int, FilamentOptions, Resolved, SlicePlan, SlicedCopy | None]],
) -> list[FilamentWarning]:
    """Say which plates queue an earlier slice rather than slicing again (#2955): the
    run's ``slice_job_id`` is ``None`` then, which would otherwise read as a slice
    skipped by mistake. Each is followed by that slice's own warnings, as the run that
    sliced it reported them (``slicer``, #10167), when its native slice row still holds
    them."""
    notes: list[FilamentWarning] = []
    for plate_id, _, _, _, reused in planned:
        if reused is None:
            continue
        notes.append(
            FilamentWarning(
                kind="slice-reused",
                message=f"Plate {plate_id} queues ScadBuddy's earlier slice of the same"
                " choices; nothing was sliced again.",
            )
        )
        notes += slicer_warnings(reused.warnings or [], plate_id)
    return notes


def _filament_warnings(
    plates: list[tuple[FilamentOptions, list[FilamentWarning]]],
    plan: FilamentPlan,
    copies: int,
) -> list[FilamentWarning]:
    """Each plate's warnings (``plates`` pairs its options with the resolver's), once
    each, then low filament judged against what every plate needs together."""
    warnings: list[FilamentWarning] = []
    for options, resolved in plates:
        for warning in [*resolved, *check(options, plan, copies=copies)]:
            # Checked once below, against what every plate needs together.
            if warning.kind != "low-filament" and warning not in warnings:
                warnings.append(warning)
    warnings += [
        warning
        for warning in check(across_plates([options for options, _ in plates]), plan, copies=copies)
        if warning.kind == "low-filament"
    ]
    return warnings


async def _plan_sliced(
    client: BambuddyClient | None,
    source: PrintSource,
    settings: StoredSettings,
    request: PrintRunRequest,
    prepared: PreparedPlates,
    *,
    reads: SbSpoolReads | None = None,
    held: HeldTrays | None = None,
) -> PlannedRun:
    """:func:`plan_run` for a sliced file (#2671): nothing is uploaded, resolved or
    sliced. Each plate queues the file itself, with the spools chosen for its slots as
    any print's are (ScadBuddy's own, read from ``reads``, #6262 Task 7), and with the
    options remembered for it, held for a manual start among them. A file sliced for
    another model or a nozzle the printer lacks is held for a manual start whatever was
    remembered (#2954): Bambuddy would otherwise start it as soon as the printer is idle,
    before anyone read the warning.

    A native run (``prepared.lan_start``) reads nothing of Bambuddy and ``client`` is
    ``None`` (plan 2026-10-18 D3): the file itself is started over the LAN, with no
    project, and its choices are the report's trays with the SB spool ``held`` in each,
    as :func:`plan_run` plans an unsliced file's."""
    printer_id = prepared.printer_id
    profile = source.sliced_profile
    nozzle_size = sliced_nozzle_size(profile, prepared, request)
    native_run = prepared.lan_start
    if native_run:
        if not isinstance(source, LibrarySource):
            # Only a library file is ever sliced (`PrintSource.is_sliced`).
            raise ApiError(
                status.HTTP_500_INTERNAL_SERVER_ERROR,
                "a native run was asked to print a sliced file that is not a library file",
            )
        if prepared.printer_status is None:
            raise ApiError(
                status.HTTP_500_INTERNAL_SERVER_ERROR,
                "a native run was checked without its printer's report",
            )
        request = request.model_copy(
            update={"filament_plan": held_tray_plan(request.filament_plan, held)}
        )
        project_id = None
        printed = PrintFile(source.file_id)
        per_plate = await gather_plate_options(
            None,
            library_file_id=printed.id,
            printer_id=printer_id,
            plate_ids=prepared.plate_ids,
            fallback_colours=list(source.colours),
            known=await known_slots(source),
            native=source.native,
            trays_from=prepared.printer_status,
            held=held,
            nozzle=nozzle_size,
        )
    else:
        bambuddy = bambuddy_client(client)
        project_id = await planned_project(bambuddy, request, settings, prepared)
        inventory = await read_inventory(bambuddy, reads)
        printed = await source.file_to_print(
            bambuddy,
            printer_id=printer_id,
            nozzle_size=nozzle_size,
            plan=request.filament_plan,
            project_id=project_id,
            folder_id=request.folder_id,
            chosen_colours=_chosen_colours(
                request.filament_plan, inventory, prepared.printer_status
            ),
        )
        per_plate = await gather_plate_options(
            bambuddy,
            library_file_id=printed.id,
            printer_id=printer_id,
            plate_ids=prepared.plate_ids,
            fallback_colours=list(source.colours),
            inventory=inventory,
            known=await known_slots(source),
        )
        per_plate = [
            with_trays(options, prepared.printer_status, printer_id) for options in per_plate
        ]
    print_options = resolve_print_options(
        settings,
        source.options_scope,
        printer_id,
        request_scope(request.copies, request.options),
        printer=prepared.printer or None,
    ).model_copy(update={"project_id": None})
    if any(warning.kind in HELD_SLICED_KINDS for warning in prepared.warnings):
        print_options = print_options.model_copy(update={"manual_start": True})
    copies = print_options.quantity or 1
    report = prepared.printer_status
    return PlannedRun(
        library_file_id=printed.id,
        project_id=project_id,
        printer_id=printer_id,
        nozzle_size=nozzle_size,
        copies=copies,
        options=print_options,
        plates=[
            PlatePlan(
                plate_id=plate_id,
                sliced_file_id=printed.id,
                filaments=queue_filaments(options, request.filament_plan),
                spools=_spools_by_slot(options, request.filament_plan),
                chosen=_chosen_ids(request.filament_plan),
                sides=_sliced_sides(profile, plate_id) if native_run else {},
            )
            for plate_id, options in zip(prepared.plate_ids, per_plate, strict=True)
        ],
        warnings=prepared.warnings
        + _filament_warnings(
            [(options, []) for options in per_plate], request.filament_plan, copies
        )
        + not_resliced(request.prime_tower),
        rack_algorithm=request.rack_algorithm
        or settings.rack_algorithm(printer_id, prepared.printer or None),
        has_rack=report is None or bool(rack_positions(report.nozzle_rack)),
        printer=prepared.printer,
        path=prepared.path,
        lan_start=prepared.lan_start,
        virtual=prepared.virtual,
    )


def _sliced_sides(profile: SlicedProfile | None, plate_id: int) -> dict[int, Side]:
    """The side each slot of a sliced file's ``plate_id`` prints from, as the file states it."""
    plate = profile.plate(plate_id) if profile is not None else None
    return dict(plate.sides) if plate is not None else {}


def _filament_map(
    plan: NozzlePlan | None, filaments: int, *, one_plate: bool
) -> FilamentMap | None:
    """The plan as the 3MF states it, for a file of ``filaments`` filaments."""
    return plan.stated_map(filaments, one_plate=one_plate) if plan is not None else None


def finish_run(
    config: BambuddyConfig | None,
    planned: PlannedRun,
    outcomes: list[QueueOutcome],
    queued: list[QueuedPlate] | None = None,
    slice_warnings: Sequence[FilamentWarning] = (),
) -> PrintRunResult:
    """Report what was queued, with each plate's rack picks and warnings (``queued``,
    one per outcome, and a LAN start's own, #4545) and what a native slice recorded of each
    plate the run sliced (``slice_warnings``, #10165), linked to Bambuddy's queue unless
    its settings are gone (``None``)."""
    warnings = list(planned.warnings)
    if queued and all(plate.picks for plate in queued):
        # Every plate had the rack side's hotend picked from the rack, which is always one
        # of the size and of the flow sliced there: the one mounted now is swapped out
        # (#1238), whichever flow the slice is for.
        swapped = [high_flow_warning(RACK_SIDE, flow) for flow in VOLUME_TYPE]
        warnings = [warning for warning in warnings if warning not in swapped]
    lan = [outcome.lan.warnings for outcome in outcomes if outcome.lan is not None]
    lan += [o.handed_over.warnings for o in outcomes if o.handed_over is not None]
    for plate_warnings in [*(plate.warnings for plate in queued or []), *lan, slice_warnings]:
        # A rack warning repeated on every plate is one fact, shown once (spec §6).
        warnings += [warning for warning in plate_warnings if warning not in warnings]
    if not outcomes and planned.lan_start:
        # A LAN run queued on a busy printer (#6871): nothing started yet.
        return PrintRunResult(
            library_file_id=planned.library_file_id,
            printer_id=planned.printer_id,
            copies=planned.copies,
            warnings=warnings,
            project_id=planned.project_id,
            folder_id=planned.folder_id,
            path="native",
        )
    return _queued(
        config,
        outcomes,
        planned.library_file_id,
        planned.project_id,
        planned.folder_id,
        copies=planned.copies,
        rack_picks=[pick for plate in queued or [] for pick in plate.picks],
        warnings=warnings,
    )


def _require_model(printer: Printer) -> None:
    """The resolver knows only the presets of ``PRINTER_MODELS``: a 422 before anything is
    laid out for any other model."""
    if model_key(printer.model) not in PRINTER_MODELS:
        raise RunRefusalError(
            f"ScadBuddy can only choose slicer presets for a Bambu Lab "
            f"{' or '.join(PRINTER_MODELS)} so far, and {printer.name}'s model is "
            f"{printer.model or 'not reported'}.",
        )


async def _require_resolvable_printer(
    client: BambuddyClient,
    printer_id: int,
    *,
    any_model: bool = False,
    listing: Awaitable[list[Printer]] | None = None,
) -> Printer:
    """A 422 before anything is uploaded or sliced when the resolver cannot serve this
    printer: one Bambuddy does not list, one it has deactivated (#479; the dialog never
    offers those), or any model whose presets the resolver does not know
    (``PRINTER_MODELS``). ``any_model``: nothing is resolved (a sliced
    file, #2671), so any model will do. ``listing`` is Bambuddy's printer list when the
    caller started that read already."""
    rows = await (client.printers() if listing is None else listing)
    printer = next((row for row in rows if row.id == printer_id), None)
    if printer is None:
        raise RunRefusalError(
            f"Bambuddy has no printer {printer_id}. Pick another printer.",
        )
    if not printer.is_active:
        raise RunRefusalError(
            f"{printer.name} is deactivated in Bambuddy. Activate it there, or pick "
            "another printer.",
        )
    _check_resolvable(printer, any_model=any_model)
    return printer


def _check_resolvable(printer: Printer, *, any_model: bool) -> None:
    """What `_require_resolvable_printer` checks of a printer already read: its model,
    unless ``any_model``."""
    if not any_model:
        _require_model(printer)


def sliced_nozzle_size(
    profile: SlicedProfile | None, prepared: PreparedPlates, request: PrintRunRequest
) -> str:
    """The nozzle a sliced file's run records: the file's own, else the printer's. The
    dialog's choice is hidden for a sliced file and says nothing of it (#2691 review),
    so it is taken only when neither is known."""
    sizes = profile.diameters_for(prepared.plate_ids) if profile is not None else []
    if sizes:
        return sizes[0]
    mounted = sorted(_mounted_diameters(prepared.printer_status))
    return mounted[0] if mounted else request.choices.nozzles[0].size


def _mounted_diameters(status: PrinterStatus | None) -> set[str]:
    """Every nozzle diameter the printer reports, mounted or in its rack."""
    if status is None:
        return set()
    return {
        size
        for nozzle in [*status.nozzles, *status.nozzle_rack]
        if (size := diameter(nozzle.nozzle_diameter)) is not None
    }


HELD_SLICED_KINDS = frozenset(
    {"sliced-other-model", "sliced-nozzle-missing", "sliced-plate-missing", "sliced-unchecked"}
)
"""Sliced-file warnings that hold the print for a manual start (#2954): another plate
than the one asked for, or a file whose fit could not be checked, too (#3436)."""


def sliced_warnings(
    profile: SlicedProfile | None,
    printer: Printer,
    status: PrinterStatus | None,
    plate_ids: list[int],
) -> list[FilamentWarning]:
    """What to set right before a sliced file prints on ``printer`` (#2671): sliced for
    another model, or for a nozzle diameter the printer does not have. Never a refusal:
    it is queued as it is, held for a manual start (:data:`HELD_SLICED_KINDS`), and the
    user swaps the nozzle, or picks another printer, before starting it. A profile that
    could not be read is held too, as nothing in it was checked (#3436); a printer that
    reports no model says nothing of the model, and one that reports no nozzles is said
    to leave the nozzle unchecked. Another model of the same G-code family (the X1 and
    P1 series) is said, not held: Bambuddy dispatches its G-code across them (#2956)."""
    if profile is None:
        return [
            FilamentWarning(
                kind="sliced-unchecked",
                message=(
                    "ScadBuddy could not read this sliced file's settings, so its printer"
                    " model and nozzle were not checked. Held for a manual start: check"
                    " them before you start the print."
                ),
            )
        ]
    warnings: list[FilamentWarning] = []
    wanted, have = model_key(profile.printer_model), model_key(printer.model)
    if same_family(wanted, have):
        warnings.append(
            FilamentWarning(
                kind="sliced-same-family",
                message=(
                    # Both by their short name: Bambuddy may hold an SSDP code ("C12"), and
                    # the file a Studio name ("Bambu Lab X1 Carbon") (#3495 review).
                    f"Sliced for a {wanted}; {printer.name} is a {have},"
                    " whose G-code family takes it."
                ),
            )
        )
    elif wanted is not None and have is not None and wanted != have:
        warnings.append(
            FilamentWarning(
                kind="sliced-other-model",
                message=(
                    f"Sliced for a {profile.printer_model}; {printer.name} is a {printer.model}."
                    " Held for a manual start."
                ),
            )
        )
    mounted = _mounted_diameters(status)
    wanted_sizes = profile.diameters_for(plate_ids)
    if wanted_sizes and not mounted:
        # Unchecked is not the same as fine: say so, and hold it (#2691 review).
        warnings.append(
            FilamentWarning(
                kind="sliced-nozzle-missing",
                message=(
                    f"Sliced for a {' and '.join(wanted_sizes)} mm nozzle; {printer.name}"
                    " reports no nozzle, so it could not be checked."
                    " Held for a manual start: check the nozzle before you start the print."
                ),
            )
        )
    missing = [size for size in wanted_sizes if size not in mounted]
    if mounted and missing:
        warnings.append(
            FilamentWarning(
                kind="sliced-nozzle-missing",
                message=(
                    f"Sliced for a {' and '.join(missing)} mm nozzle; "
                    f"{', '.join(sorted(mounted))} mm is mounted on {printer.name}."
                    " Held for a manual start: swap it before you start the print."
                ),
            )
        )
    return warnings


async def _hardware_warnings(
    client: BambuddyClient | None,
    printer_id: int,
    choices: PrintChoices,
    printer_status: PrinterStatus | None,
    *,
    printer_name: str | None,
    printer_model: str | None,
    plate_type: str,
) -> list[FilamentWarning]:
    """The chosen nozzles and plate against what the printer reports (spec §4.4-4.5).
    ``plate_type`` is the plate the slice uses (``PrintRunRequest.plate_type``).

    Advisory only: an offline printer's status and an unreadable archive list mean
    "unknown", which says nothing rather than failing the print. A native run has no
    ``client`` (plan 2026-10-18 D3): its archives are Bambuddy's, so it is skipped as an
    unreadable archive list is.
    """
    installed = installed_nozzles(printer_status)
    last: str | None = None
    if client is not None:
        try:
            last = last_bed_type(
                await client.archives(printer_id=printer_id), printer_id=printer_id
            )
        except (ApiError, ValueError):
            logger.info("archives unreadable; the plate is not compared with the last print")
    found = [
        nozzle_warning(size, installed)
        for size in dict.fromkeys(nozzle.size for nozzle in choices.nozzles)
    ]
    found.append(plate_warning(plate_type, last, printer_name))
    found.append(plate_unlisted_warning(plate_type, printer_model, printer_name))
    return [warning for warning in found if warning is not None]


def _queued(
    config: BambuddyConfig | None,
    outcomes: list[QueueOutcome],
    library_file_id: int,
    project_id: int | None,
    folder_id: int | None,
    copies: int,
    rack_picks: list[RackSentPick],
    warnings: list[FilamentWarning] | None = None,
) -> PrintRunResult:
    """Report the slice-and-queue run; each plate was recorded as it was queued.

    One outcome per plate queued (#83). The slice job and sliced file reported are the
    first plate's; every plate's queue items are listed.
    """
    first = outcomes[0]
    lan = [outcome.lan for outcome in outcomes if outcome.lan is not None]
    handed = [outcome.handed_over for outcome in outcomes if outcome.handed_over is not None]
    if lan:
        # Over the LAN: nothing is on Bambuddy's queue to link to.
        config = None
    # A virtual printer's file is on its mode's page (#9638); one run has one printer.
    page = HANDED_OVER_PATHS.get(handed[0].mode or "", QUEUE_PATH) if handed else QUEUE_PATH
    return PrintRunResult(
        library_file_id=library_file_id,
        slice_job_id=first.slice_job_id,
        sliced_library_file_id=first.sliced_library_file_id,
        queue_item_ids=[item for outcome in outcomes for item in outcome.queue_item_ids],
        printer_id=first.printer_id,
        copies=copies,
        warnings=warnings or [],
        project_id=project_id,
        folder_id=folder_id,
        bambuddy_url=config.web_url(page) if config is not None else None,
        rack_picks=rack_picks,
        path="native" if lan or handed else "bambuddy",
        lan=lan,
        handed_over=handed,
    )


async def filament_options_for_library(
    client: BambuddyClient,
    uploads: BambuddyUploadStore,
    settings: StoredSettings,
    file_id: int,
    *,
    printer_id: int | None = None,
    plate_id: int = 1,
    all_plates: bool = False,
    plate_ids: Sequence[int] | None = None,
    filaments: FilamentReader | None = None,
    files: LibraryReads | None = None,
    reads: SbSpoolReads | None = None,
) -> FilamentOptions:
    """:func:`filament_options` for a file already in the library (#313); with
    ``filaments``, its slots read from the file itself (#2550); ``files`` reads a native
    one (#3827)."""
    return await filament_options(
        client,
        await LibrarySource.load(
            client, file_id, uploads=uploads, settings=settings, filaments=filaments, files=files
        ),
        printer_id=printer_id,
        plate_id=plate_id,
        all_plates=all_plates,
        plate_ids=plate_ids,
        reads=reads,
    )
