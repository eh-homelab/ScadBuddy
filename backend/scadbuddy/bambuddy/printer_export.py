"""An output as a Bambu Studio project for one printer (#10164): the 3MF a print of it
would slice, with the presets that slice would load packaged in its
``Metadata/project_settings.config``, so Bambu Studio opens it ready to slice with no
preset installed.

It is the plan of a print of every plate (:func:`~scadbuddy.bambuddy.preview.planned_for_printer`
with ``all_plates``, #10171): the same layout (``send._laid_out_for``), spools, presets
and overrides, each plate's plan joined into one for the file (:func:`project_plan`), so
every filament of the file has its own preset. Two things differ. The laid-out copy is
kept in memory and goes into no library (:class:`ExportSource`), and the presets always
resolve as the native slicer resolves them (:func:`~scadbuddy.slicing.presets.build_presets`),
whatever ``slicer_backend`` says, so no preset is made in Bambuddy for it.
"""

from __future__ import annotations

import asyncio
import io
import zipfile
from collections.abc import Mapping, Sequence
from collections.abc import Set as AbstractSet
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any

from fastapi import status

from scadbuddy.bambuddy.choices import ChoicesView
from scadbuddy.bambuddy.client import BambuddyClient
from scadbuddy.bambuddy.dispatch import SlicePlan
from scadbuddy.bambuddy.filaments import FilamentPlan, seed_plan
from scadbuddy.bambuddy.machine_state import machine_state
from scadbuddy.bambuddy.models import PresetRef, ProcessValue
from scadbuddy.bambuddy.preview import planned_for_printer
from scadbuddy.bambuddy.print_run import PlatePlan, PrintRunRequest, RunRoute, known_slots
from scadbuddy.bambuddy.print_source import OutputSource, PrintFile, _spool_colours
from scadbuddy.bambuddy.resolver import PrintChoices
from scadbuddy.bambuddy.send import laid_out_for, target_for
from scadbuddy.core.problems import ApiError
from scadbuddy.filament.inventory import SbSpoolReads
from scadbuddy.filament.models import SbSpools
from scadbuddy.library.settings_store import ModelPrintChoices, StoredSettings
from scadbuddy.render.bambu3mf import (
    PROJECT_SETTINGS_NAME,
    ArchiveTooLargeError,
    FilamentMap,
    PartOverrides,
    PlateOverrides,
    plate_maps_entry,
    read_project_settings,
    rezipped,
)
from scadbuddy.slicing.presets import build_presets
from scadbuddy.slicing.process_values import applied_to_copy
from scadbuddy.slicing.profiles import ProfileError, ProfileImageError
from scadbuddy.slicing.project import (
    ProjectFilamentsError,
    TooManyFilamentsError,
    check_filament_count,
    machine_options,
    project_config,
    settings_file,
)
from scadbuddy.slicing.start import NativeSliceStarter

#: The id :meth:`ExportSource.file_to_print` answers: the copy is in no library.
NO_LIBRARY_FILE = 0


def opening_request(
    view: ChoicesView,
    remembered: ModelPrintChoices | None,
    *,
    printer: str | None,
    printer_id: int | None,
) -> PrintRunRequest:
    """The request a print of the dialog's opening choices sends: ``view``'s opening
    nozzles, quality and plate type, each slot's remembered spool while its colour still
    fits, else the colour match (:func:`~scadbuddy.bambuddy.filaments.seed_plan`), and
    what the model remembers besides (its print sequence, its settings per part, its
    process overrides, its filament settings, its mesh repair)."""
    last = remembered or ModelPrintChoices()
    seeded = seed_plan(view.filaments, last.filament_plan)
    return PrintRunRequest(
        printer=printer,
        printer_id=printer_id if printer_id is not None else view.printer_id,
        filament_plan=FilamentPlan(
            slots=seeded.slots,
            ids="sb",
            force_colour_match=last.force_colour_match is not False,
        ),
        choices=view.opening_choices
        or PrintChoices(nozzles=view.default_nozzles, bed_type=view.bed_type),
        print_sequence=last.print_sequence,
        part_settings=last.part_settings,
        process_overrides=last.process_overrides,
        filament_settings=last.filament_settings,
        filament_process_values=last.filament_process_values,
        repair_mesh=last.repair_mesh,
        file_settings=last.file_settings,
    )


@dataclass
class ExportSource(OutputSource):
    """An output whose laid-out copy is kept here (:attr:`laid_out`) and uploaded
    nowhere."""

    laid_out: bytes | None = field(default=None, init=False)

    async def require_readable(self) -> None:
        """Refuse a 3MF ScadBuddy cannot read (#10065's 422). The export has no copy in
        Bambuddy's library to read the slots from in its place."""
        if await self.read_local() is None:
            raise self._unreadable_error(self._unreadable or "unknown reason")

    async def file_to_print(
        self,
        client: BambuddyClient | None,
        *,
        printer_id: int,
        nozzle_size: str,
        plan: FilamentPlan,
        project_id: int | None,
        folder_id: int | None = None,
        nozzle_stats: list[str] | None = None,
        nozzle_volume_type: list[str] | None = None,
        filament_map: FilamentMap | None = None,
        chosen_colours: Mapping[int, str] | None = None,
        native_copy: bool = False,
        printer_model: str | None = None,
        attempt_since: datetime | None = None,
        part_settings: PartOverrides | None = None,
        tower_on: bool = False,
        plate_settings: PlateOverrides | None = None,
        no_sparse_layers: bool = False,
        repair: bool = False,
    ) -> PrintFile:
        """The run's layout (``PrintPipeline.file_to_print``: the same
        :class:`~scadbuddy.bambuddy.send.Target`, the same ``_laid_out_for``, which
        repairs the parts first when ``repair`` is set, #10166), kept in
        :attr:`laid_out`."""
        payload = await self.fetched_3mf(client)
        if payload is None:
            raise ApiError(status.HTTP_409_CONFLICT, f"{self.subject.key} has no 3MF to export")
        _, settings = self._stores()
        target = await target_for(
            None if native_copy else client,
            settings,
            printer_id=printer_id,
            nozzle_diameter=nozzle_size,
            # The file's own filament list, not the output's record of it: one colour
            # per filament of the file, or the copy keeps every colour (`_colours_for`).
            colours=_spool_colours(
                _own_colours(payload) or list(self.colours), plan, chosen_colours
            ),
            nozzle_stats=nozzle_stats,
            nozzle_volume_type=nozzle_volume_type,
            filament_map=filament_map,
            model=printer_model if native_copy else None,
            part_settings=part_settings,
            tower_on=tower_on,
            plate_settings=plate_settings,
            no_sparse_layers=no_sparse_layers,
            repair=repair,
        )
        self.laid_out = await laid_out_for(payload, target)
        return PrintFile(NO_LIBRARY_FILE, folder_id)


def _own_config(payload: bytes) -> Any:
    """``payload``'s ``project_settings.config``, parsed, read within the cap every
    reader of an untrusted 3MF uses (``bambu3mf.read_project_settings``): never an
    uncapped read of the member, whose inflated size the file chooses. Raises as that
    reader does, and ``zipfile.BadZipFile``."""
    with zipfile.ZipFile(io.BytesIO(payload)) as archive:
        return read_project_settings(archive)


def listed_filaments(payload: bytes) -> list[Any]:
    """The filaments ``payload`` lists (its ``filament_colour``); none for a file with
    no such list. Raises ``ArchiveTooLargeError`` for settings past the read cap."""
    try:
        config = _own_config(payload)
    except ArchiveTooLargeError:
        raise
    except (KeyError, ValueError, zipfile.BadZipFile):
        return []
    listed = config.get("filament_colour") if isinstance(config, dict) else None
    return listed if isinstance(listed, list) else []


def _own_colours(payload: bytes) -> list[str]:
    """:func:`listed_filaments`' colours, one per listed filament: an entry that is not
    text reads as ``""`` (no colour known), so each later colour stays on its own slot.
    None for settings past the read cap, which :func:`_bounded` refuses before any
    plan."""
    try:
        return [colour if isinstance(colour, str) else "" for colour in listed_filaments(payload)]
    except ArchiveTooLargeError:
        return []


def _bounded(payload: bytes, source: ExportSource) -> int:
    """How many filaments ``payload`` lists, or the route's 422 past
    ``project.MAX_PROJECT_FILAMENTS`` or for settings past the read cap: the count
    sizes every per-filament list of the project, and the file is uploaded content."""
    try:
        count = len(listed_filaments(payload))
        check_filament_count(count)
    except (ArchiveTooLargeError, TooManyFilamentsError) as error:
        raise ApiError(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            f"{source.subject.key} cannot be exported: {error}",
        ) from None
    return count


def project_plan(
    plates: Sequence[PlatePlan],
    used: Mapping[int, AbstractSet[int]] | None,
    *,
    filaments: int,
    own_colours: Sequence[str] = (),
) -> SlicePlan | None:
    """One plan for the whole file from an all-plates run's ``plates`` (#10171): the
    printer, the process and its overrides are the same on every plate
    (``print_run.plan_run``), and each of the file's ``filaments`` slots takes its
    preset, colour and filament settings from a plate that prints it. ``used`` is the
    slots each plate prints, by plate id; with ``None`` (a file whose slots Bambuddy
    answered) a slot is taken from the first plate whose plan reaches it.

    A plate's own plan is as wide as the highest slot that plate prints, and a slot it
    does not print holds padding there (``resolver.resolve``), so plate 1's plan alone
    described one filament of a ten-plate file. A slot no plate prints keeps the
    padding of a plan that reaches it, as a print of the file slices it, or the first
    resolved preset when no plan does, with the file's own colour of the slot
    (``own_colours``) where a plan states none. ``None`` when no plate has a plan. Bambu Studio
    needs a preset for each filament the file lists, used or not
    (``filament_variant_lengths_valid``), so the width is the file's count; the caller
    bounds it, and a wider plan raises ``TooManyFilamentsError``."""
    plans = [(plate.plate_id, plate.plan) for plate in plates if plate.plan is not None]
    if not plans:
        return None

    def fallback(slot: int) -> str:
        # The file's own colour of the slot, for a plan that states none.
        own = own_colours[slot - 1] if len(own_colours) >= slot else ""
        return own or "#FFFFFF"

    first = plans[0][1]
    if not first.filament_presets:
        return first
    width = max(filaments, *(len(plan.filament_presets) for _, plan in plans))
    check_filament_count(width)
    presets: list[PresetRef] = []
    colours: list[str] = []
    overrides: dict[int, dict[str, ProcessValue]] = {}
    for slot in range(1, width + 1):
        reaching = [(plate, plan) for plate, plan in plans if len(plan.filament_presets) >= slot]
        printing = [
            plan for plate, plan in reaching if used is not None and slot in used.get(plate, ())
        ]
        chosen = printing[0] if printing else (reaching[0][1] if reaching else None)
        if chosen is None:
            presets.append(first.filament_presets[0])
            colours.append(fallback(slot))
            continue
        presets.append(chosen.filament_presets[slot - 1])
        colours.append(
            chosen.filament_colours[slot - 1]
            if len(chosen.filament_colours) >= slot
            else fallback(slot)
        )
        if slot in chosen.filament_overrides:
            overrides[slot] = chosen.filament_overrides[slot]
    return first.model_copy(
        update={
            "filament_presets": presets,
            "filament_colours": colours,
            "filament_overrides": overrides,
        }
    )


async def printer_export(
    client: BambuddyClient | None,
    source: ExportSource,
    settings: StoredSettings,
    request: PrintRunRequest,
    native: NativeSliceStarter,
    *,
    route: RunRoute | None = None,
    sb: SbSpools | None = None,
    reads: SbSpoolReads | None = None,
) -> bytes:
    """``source``'s 3MF as the project a print of ``request`` slices (the module's
    docstring). ``route``, ``sb`` and ``reads`` are
    :func:`~scadbuddy.bambuddy.preview.planned_for_printer`'s. Each refusal is the run's own:
    a slot with no spool, a printer the plan cannot serve, a layout that does not fit
    (422), a preset this Bambu Studio lacks (422), no profiles (503)."""
    payload = await source.fetched_3mf(client)
    if payload is not None:
        # Before any plan: nothing is sized by a count past the limit.
        _bounded(payload, source)
    planned, printer = await planned_for_printer(
        client,
        source,
        # The presets and overrides of a native slice, whatever slices the prints: the
        # plan then names no preset that Bambuddy must hold.
        settings.model_copy(update={"slicer_backend": "native"}),
        # One file of every plate (#10171), planned as a print of all of them: each plate
        # resolves the slots it prints, and a printed slot with no spool is the run's 422.
        request.model_copy(update={"plate_id": 1, "all_plates": True, "plate_ids": None}),
        native,
        route=route,
        sb=sb,
        reads=reads,
    )
    laid_out = source.laid_out
    if laid_out is None:
        raise ApiError(status.HTTP_409_CONFLICT, f"{source.subject.key} has no layout to export")
    filaments = _bounded(laid_out, source)
    known = await known_slots(source)
    try:
        plan = project_plan(
            planned.plates,
            None
            if known is None
            else {
                plate.plate_id: {
                    need.slot_id for need in known(plate.plate_id).filaments if need.used_in_plate
                }
                for plate in planned.plates
            },
            filaments=filaments,
            own_colours=_own_colours(laid_out),
        )
    except TooManyFilamentsError as error:
        raise ApiError(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            f"{source.subject.key} cannot be exported: {error}",
        ) from None
    if plan is None:
        raise ApiError(status.HTTP_409_CONFLICT, f"{source.subject.key} has no layout to export")
    try:
        files = await build_presets(plan, native.profiles, None if planned.lan_start else client)
    except ProfileImageError as error:
        raise ApiError(status.HTTP_503_SERVICE_UNAVAILABLE, str(error)) from None
    except ProfileError as error:
        raise ApiError(status.HTTP_422_UNPROCESSABLE_CONTENT, str(error)) from None

    def written() -> bytes:
        # The filament presets' process values, as the slice's prepare applies them
        # (#9992), over the whole file.
        copy, process, _ = applied_to_copy(laid_out, files, plan, None)
        packaged = files.model_copy(update={"process": process})
        config = project_config(_own_config(copy), packaged, native.profiles)
        if printer is not None:
            # What the printer has, over the stats that steer a slice's grouping (#10229).
            # Read with the printer preset alone: the file's own config is the upload's.
            config.update(machine_state(printer, machine_options(packaged)))
        return rezipped(
            copy,
            {**plate_maps_entry(copy, config), PROJECT_SETTINGS_NAME: settings_file(config)},
        )

    try:
        return await asyncio.to_thread(written)
    except ProfileImageError as error:
        raise ApiError(status.HTTP_503_SERVICE_UNAVAILABLE, str(error)) from None
    except (TooManyFilamentsError, ArchiveTooLargeError) as error:
        # The copy's settings are read within the same cap as the file's (`_bounded`).
        raise ApiError(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            f"{source.subject.key} cannot be exported: {error}",
        ) from None
    except ProjectFilamentsError as error:
        # Never a file that Bambu Studio opens as geometry only (#10171).
        raise ApiError(
            status.HTTP_409_CONFLICT, f"{source.subject.key} cannot be exported: {error}"
        ) from None
