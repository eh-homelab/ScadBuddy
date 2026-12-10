"""An output as a Bambu Studio project for one printer (#10164): the 3MF a print of it
would slice, with the presets that slice would load packaged in its
``Metadata/project_settings.config``, so Bambu Studio opens it ready to slice with no
preset installed.

It is the run's own plan (:func:`~scadbuddy.bambuddy.preview.planned_slice`, as the
dialog's background slice plans): the same layout (``send._laid_out_for``), spools,
presets and overrides. Two things differ. The laid-out copy is kept in memory and goes
into no library (:class:`ExportSource`), and the presets always resolve as the native
slicer resolves them (:func:`~scadbuddy.slicing.presets.build_presets`), whatever
``slicer_backend`` says, so no preset is made in Bambuddy for it.
"""

from __future__ import annotations

import asyncio
import io
import zipfile
from collections.abc import Mapping
from dataclasses import dataclass, field
from datetime import datetime

from fastapi import status

from scadbuddy.bambuddy.choices import ChoicesView
from scadbuddy.bambuddy.client import BambuddyClient
from scadbuddy.bambuddy.filaments import FilamentPlan, seed_plan
from scadbuddy.bambuddy.preview import planned_slice
from scadbuddy.bambuddy.print_run import PrintRunRequest, RunRoute
from scadbuddy.bambuddy.print_source import OutputSource, PrintFile, _spool_colours
from scadbuddy.bambuddy.resolver import PrintChoices
from scadbuddy.bambuddy.send import _laid_out_for, target_for
from scadbuddy.core.problems import ApiError
from scadbuddy.filament.inventory import SbSpoolReads
from scadbuddy.filament.models import SbSpools
from scadbuddy.library.settings_store import ModelPrintChoices, StoredSettings
from scadbuddy.render.bambu3mf import (
    PROJECT_SETTINGS_NAME,
    FilamentMap,
    PartOverrides,
    PlateOverrides,
    rezipped,
)
from scadbuddy.slicing.presets import build_presets
from scadbuddy.slicing.process_values import applied_to_copy
from scadbuddy.slicing.profiles import ProfileError, ProfileImageError
from scadbuddy.slicing.project import project_settings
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
    process overrides, its filament settings)."""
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

    async def mesh_3mf(self, payload: bytes) -> bytes:
        """The 3MF that is laid out: the output's own. The one place a repaired mesh
        (#10166) replaces it."""
        return payload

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
    ) -> PrintFile:
        """The run's layout (``PrintPipeline.file_to_print``: the same
        :class:`~scadbuddy.bambuddy.send.Target`, the same ``_laid_out_for``), kept in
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
            colours=_spool_colours(list(self.colours), plan, chosen_colours),
            nozzle_stats=nozzle_stats,
            nozzle_volume_type=nozzle_volume_type,
            filament_map=filament_map,
            model=printer_model if native_copy else None,
            part_settings=part_settings,
            tower_on=tower_on,
            plate_settings=plate_settings,
            no_sparse_layers=no_sparse_layers,
        )
        self.laid_out = await asyncio.to_thread(_laid_out_for, await self.mesh_3mf(payload), target)
        return PrintFile(NO_LIBRARY_FILE, folder_id)


def _own_settings(payload: bytes) -> bytes:
    with zipfile.ZipFile(io.BytesIO(payload)) as archive:
        return archive.read(PROJECT_SETTINGS_NAME)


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
    :func:`~scadbuddy.bambuddy.preview.planned_slice`'s. Each refusal is the run's own:
    a slot with no spool, a printer the plan cannot serve, a layout that does not fit
    (422), a preset this Bambu Studio lacks (422), no profiles (503)."""
    planned = await planned_slice(
        client,
        source,
        # The presets and overrides of a native slice, whatever slices the prints: the
        # plan then names no preset that Bambuddy must hold.
        settings.model_copy(update={"slicer_backend": "native"}),
        # One file, planned as a print of plate 1: the choices the dialog opens on.
        request.model_copy(update={"plate_id": 1, "all_plates": False, "plate_ids": None}),
        native,
        route=route,
        sb=sb,
        reads=reads,
    )
    plan = planned.plates[0].plan
    laid_out = source.laid_out
    if plan is None or laid_out is None:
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
        config = project_settings(_own_settings(copy), packaged, native.profiles)
        return rezipped(copy, {PROJECT_SETTINGS_NAME: config})

    try:
        return await asyncio.to_thread(written)
    except ProfileImageError as error:
        raise ApiError(status.HTTP_503_SERVICE_UNAVAILABLE, str(error)) from None
