"""Reading an :class:`AnalysisContext` with the calls ScadBuddy already makes.

Nothing here writes. In particular nothing uploads: the plate's slots and the
reconciled remaining weights are read only for an output that already has a
library file, which the print dialog's filament step or a send has made. An output
with none is judged on what can be read without one, and the context says what is
missing.

Every Bambuddy read goes through :class:`~scadbuddy.bambuddy.client.BambuddyClient`,
so a missing API-key scope is reported by name (``bambuddy/errors.py``), as the reason
an input is unavailable rather than as a failed run.
"""

from __future__ import annotations

import asyncio
import logging
import zipfile
from collections.abc import Awaitable, Callable
from contextlib import AsyncExitStack
from pathlib import Path
from xml.etree import ElementTree as ET

from scadbuddy.analyzers.builtin import lay_out_for_plate_fit
from scadbuddy.analyzers.context import (
    AnalysisContext,
    AnalysisRequest,
    FilamentSlot,
    InputName,
    base_profile,
)
from scadbuddy.bambuddy.client import BambuddyClient, client_for
from scadbuddy.bambuddy.extruders import one_flow
from scadbuddy.bambuddy.filaments import (
    FilamentOptions,
    Inventory,
    SbRows,
    asked_plates,
    every_plate,
    gather_plate_options,
    read_inventory,
    sb_plan,
)
from scadbuddy.bambuddy.library_view import (
    NotViewableError,
    library_filaments,
    library_geometry,
)
from scadbuddy.bambuddy.models import Printer, ProcessValue
from scadbuddy.bambuddy.print_run import RunRoute
from scadbuddy.bambuddy.resolver import DEFAULT_BED, PrintChoices, resolver_model
from scadbuddy.bambuddy.send import checks_in_child
from scadbuddy.core.problems import ApiError
from scadbuddy.filament.presets import preset_for
from scadbuddy.library.outputs import OutputMeta, OutputStore
from scadbuddy.library.settings_store import ModelPrintChoices, StoredSettings
from scadbuddy.print_library.reads import LibraryReads, served_reads
from scadbuddy.render.bambu3mf import plates_of
from scadbuddy.render.file_facts import warm as warm_facts
from scadbuddy.render.geometry import NoSuchPlateError
from scadbuddy.render.plate import plate_for
from scadbuddy.render.read_budget import ReadBudget
from scadbuddy.render.schema import ParamValue
from scadbuddy.store.download_cache import DownloadCache

logger = logging.getLogger(__name__)

#: The longest a caller that must have the analysis (a fix route, a print's accepted
#: fixes) waits for it. Past it the mesh checks are in ``skipped`` with
#: :data:`GEOMETRY_PENDING`, the measurement runs on, and the caller asks again. A 3MF of
#: 741,040 triangles was measured in about 40 s on a laptop and 150 s on prod (#10194).
GEOMETRY_WAIT_END_S = 300.0
#: The least a run of the checks waits for plate fit's layout, when the mesh's wait
#: used the run's wait up: long enough to read a layout that has ended.
PLATE_FIT_WAIT_LEAST_S = 0.2
NO_BAMBUDDY = "Bambuddy is not configured"
#: Why the mesh checks did not run while the file's mesh is measured (#10194).
GEOMETRY_PENDING = "the mesh is still being measured; the mesh checks come after that"
#: Why a library file's print has no output: what plate fit reads (#1753).
LIBRARY_NO_OUTPUT = "a library file prints where its author placed it; ScadBuddy made no output"
BAMBUDDY_INPUTS: tuple[InputName, ...] = ("printer", "filaments", "inventory")


async def gather_context(
    *,
    outputs: OutputStore,
    settings: StoredSettings,
    slug: str | None,
    params: dict[str, ParamValue],
    request: AnalysisRequest,
    meta: OutputMeta | None,
    library_file_id: int | None = None,
    remembered: ModelPrintChoices | None = None,
    library_subject: int | None = None,
    cache: Path | None = None,
    budget: ReadBudget | None = None,
    downloads: DownloadCache | None = None,
    native: LibraryReads | None = None,
    route: RunRoute | None = None,
    trays: Callable[[], Awaitable[FilamentOptions | None]] | None = None,
    refused: str | None = None,
    reads: SbRows | None = None,
    print_settings: dict[str, ProcessValue] | None = None,
    geometry_wait: float | None = None,
    stack: AsyncExitStack,
) -> AnalysisContext:
    """``geometry_wait`` is how long the mesh analysis is waited for, in seconds
    (#10194); past it the context is `geometry_pending`. ``None`` waits at most
    :data:`GEOMETRY_WAIT_END_S`.

    ``stack`` holds the output's 3MF (`AnalysisContext.model_3mf`) while the caller
    runs the analyzers: the model blob's temporary file, removed when the caller closes
    it (#7256, #7257).

    ``library_file_id`` is one of the output's copies in Bambuddy's library (#316):
    the plate's filament slots are read off an uploaded file. ``remembered`` is what the
    dialog reopens with for this subject.

    ``library_subject`` judges a file in Bambuddy's library instead (#1753), as any
    print is judged: its mesh is read from the 3MF the print path fetches (cached under
    ``cache``), and its slots off the file itself. It has no output, so the checks that
    read one (plate fit: the file prints where its author placed it) say so. A native
    file (#3827) is read from ``native``, never asked of Bambuddy.

    ``route`` is the dialog's native route (#4629): the printer is its registry row, and
    ``trays`` reads the filament step as the dialog's native read does (the LAN report's
    trays with the SB spools they hold), so nothing is asked of Bambuddy, configured or not.
    ``refused`` is why the registry printer the request named cannot be judged (gone, a
    disagreeing pair): the printer is then unavailable for that reason, the rest read as
    before. On Bambuddy's path the spools are ScadBuddy's own, read from ``reads``
    (#6262 Task 7), and a plan that names Bambuddy spools is read as SB numbers.
    ``print_settings`` are the template's, as the print run reads them."""
    loop = asyncio.get_running_loop()
    began = loop.time()
    context = AnalysisContext(
        slug=slug,
        params=params,
        request=request,
        output=meta,
        library_file_id=library_subject,
        print_settings=print_settings or {},
    )
    if library_subject is not None:
        library_file_id = library_subject
        context.unavailable["output"] = LIBRARY_NO_OUTPUT
    elif meta is None:
        context.unavailable["output"] = "this configuration has not been rendered yet"
        context.unavailable["geometry"] = "this configuration has not been rendered yet"
    else:
        context.model_3mf = await _model_path(outputs, meta, stack)
        # A large file's facts, read in a fact worker before the readers ask (#10293).
        warming = asyncio.ensure_future(_warm_model(context.model_3mf))
        await _read_geometry(context, outputs, meta, geometry_wait)
        await warming

    if route is not None:
        context.printer = route.printer
        if library_subject is not None and native is not None:
            assert cache is not None, "a library file's mesh is cached"
            await _read_library_geometry(
                context, None, cache, library_subject, budget, downloads, native, geometry_wait
            )
        elif library_subject is not None:
            context.unavailable["geometry"] = "the native library is not serving"
        registry_printer = route.row.id if route.row is not None else None
        _read_choices(context, settings, remembered, route.printer_id, registry_printer)
        await _read_trays(context, trays)
    elif not settings.bambuddy_url:
        for name in BAMBUDDY_INPUTS:
            context.unavailable[name] = NO_BAMBUDDY
        if library_subject is not None and native is not None:
            # The served native library needs no Bambuddy to read the file (#3827).
            assert cache is not None, "a library file's mesh is cached"
            await _read_library_geometry(
                context, None, cache, library_subject, budget, downloads, native, geometry_wait
            )
        elif library_subject is not None:
            context.unavailable["geometry"] = NO_BAMBUDDY
        _read_choices(context, settings, remembered, request.printer_id or settings.printer_id)
    else:
        async with client_for(settings) as client:
            if library_subject is not None:
                assert cache is not None, "a library file's mesh is cached"
                await _read_library_geometry(
                    context,
                    client,
                    cache,
                    library_subject,
                    budget,
                    downloads,
                    native,
                    geometry_wait,
                )
            await _read_bambuddy(
                context, client, settings, remembered, library_file_id, native, reads
            )

    if refused is not None:
        context.printer = None
        context.unavailable["printer"] = refused
    model = context.printer.model if context.printer and context.printer.model else None
    plate = plate_for(model)
    # As the customizer does: an unknown or unchosen printer is the configured default.
    context.plate = plate if plate.model is not None else plate_for(settings.default_plate)
    context.base = base_profile(
        request, context.choices, context.printer, context.filaments, context.plate
    )
    if context.choices is not None:
        context.base.choices_origin = context.choices_origin
    # Plate fit's layout of a multi-plate file (#10249), waited for within what is left
    # of the run's one wait (#10293): a run that waited for the mesh answers pending.
    # Not for an output whose print repairs the mesh: the caller lays out the file that
    # is judged once the repaired copy is known (`api/analyzers.py` `analysis_context`).
    if not (request.repair_mesh is True and meta is not None and library_subject is None):
        await lay_out_for_plate_fit(context, plate_fit_wait(began, geometry_wait))
    return context


def plate_fit_wait(began: float, geometry_wait: float | None) -> float | None:
    """How long plate fit's layout is waited for by a run that began at ``began`` (the
    running loop's time) and waits ``geometry_wait`` seconds in all: what is left of
    that wait, at least :data:`PLATE_FIT_WAIT_LEAST_S`. ``None`` waits until it ends."""
    if geometry_wait is None:
        return None
    left = began + geometry_wait - asyncio.get_running_loop().time()
    return max(PLATE_FIT_WAIT_LEAST_S, left)


async def _warm_model(path: Path | None) -> None:
    if path is None:
        return
    try:
        payload = await asyncio.to_thread(path.read_bytes)
    except OSError:
        return
    await warm_facts(payload, checks_in_child)


async def _model_path(outputs: OutputStore, meta: OutputMeta, stack: AsyncExitStack) -> Path | None:
    """The output's 3MF as a path the analyzers read: the model blob's temporary file,
    removed when the caller closes ``stack`` (#7256, #7257)."""
    return await stack.enter_async_context(outputs.local_role(meta.id, "model"))


async def _read_geometry(
    context: AnalysisContext, outputs: OutputStore, meta: OutputMeta, wait: float | None
) -> None:
    # The plate this print sends (#289): each plate of a multi-plate output is
    # measured on its own, as ``GET /outputs/{id}/geometry?plate=`` does.
    plate = context.request.plate_id
    try:
        context.geometry = await outputs.geometry_soon(
            meta.id, plate, wait=GEOMETRY_WAIT_END_S if wait is None else wait
        )
        if context.geometry is None:
            context.geometry_pending = True
            context.unavailable["geometry"] = GEOMETRY_PENDING
    except NoSuchPlateError as error:
        context.unavailable["geometry"] = str(error)
    except FileNotFoundError:
        context.unavailable["geometry"] = "this output has no 3MF to analyse"
    except (ValueError, zipfile.BadZipFile) as error:
        context.unavailable["geometry"] = f"the 3MF cannot be analysed: {error}"


async def _read_library_geometry(
    context: AnalysisContext,
    client: BambuddyClient | None,
    cache: Path,
    file_id: int,
    budget: ReadBudget | None,
    downloads: DownloadCache | None = None,
    native: LibraryReads | None = None,
    wait: float | None = None,
) -> None:
    """The library file's plate, measured as an output's is (#1753), and waited for as
    one (#11650); then the file's own settings (:func:`_read_file_process`)."""
    files = served_reads(file_id, client, native)
    try:
        context.geometry = await library_geometry(
            client,
            cache,
            file_id,
            context.request.plate_id,
            budget,
            downloads,
            files,
            wait=GEOMETRY_WAIT_END_S if wait is None else wait,
        )
        if context.geometry is None:
            context.geometry_pending = True
            context.unavailable["geometry"] = GEOMETRY_PENDING
    except NotViewableError as error:
        context.unavailable["geometry"] = f"the 3MF cannot be analysed: {error.reason}"
    except NoSuchPlateError as error:
        context.unavailable["geometry"] = str(error)
    except ApiError as error:
        context.unavailable["geometry"] = error.detail
    if context.geometry is not None and context.request.file_settings is not False:
        await _read_file_process(context, client, cache, file_id, budget, downloads, files)


async def _read_file_process(
    context: AnalysisContext,
    client: BambuddyClient | None,
    cache: Path,
    file_id: int,
    budget: ReadBudget | None,
    downloads: DownloadCache | None,
    files: LibraryReads,
) -> None:
    """The process settings the library file's author changed (#11654), from the slots'
    cached read, which the dialog's choices made. The mesh checks read whether they turn
    supports on. A file they cannot be read from is judged as one that changed none."""
    try:
        local = await library_filaments(
            client, cache, await files.library_file(file_id), budget, downloads, files
        )
    except ApiError as error:
        logger.info("the file's own settings were not read for the analyzers: %s", error.detail)
        return
    except Exception:
        # The mesh is read already: no failure of this optional read may cost its checks.
        logger.warning("the file's own settings were not read for the analyzers", exc_info=True)
        return
    if local is not None and local.author is not None:
        context.file_process = local.author.settings


async def _read_bambuddy(
    context: AnalysisContext,
    client: BambuddyClient,
    settings: StoredSettings,
    remembered: ModelPrintChoices | None,
    library_file_id: int | None,
    native: LibraryReads | None = None,
    reads: SbRows | None = None,
) -> None:
    if context.request.filament_plan is not None:
        # A plan from before #6262 Task 7 names Bambuddy spools: read as SB numbers (F14).
        context.request = context.request.model_copy(
            update={"filament_plan": await sb_plan(context.request.filament_plan, reads)}
        )
    request = context.request
    meta = context.output
    printers: list[Printer] = []
    try:
        printers = [row for row in await client.printers() if row.is_active]
    except ApiError as error:
        context.unavailable["printer"] = error.detail
    # As the print dialog's choices route picks it (spool-first spec §7): the request's,
    # else the model's remembered printer, then the configured one, while active, else
    # the first active printer.
    active = {row.id for row in printers}
    printer_id = (
        request.printer_id
        or next(
            (
                candidate
                for candidate in (
                    remembered.printer_id if remembered else None,
                    settings.printer_id,
                )
                if candidate in active
            ),
            None,
        )
        or (printers[0].id if printers else None)
    )
    if "printer" not in context.unavailable:
        context.printer = next((row for row in printers if row.id == printer_id), None)
        if context.printer is None:
            context.unavailable["printer"] = (
                "no active printer is chosen or configured"
                if printer_id is None
                else f"Bambuddy has no active printer {printer_id}"
            )
    _read_choices(context, settings, remembered, printer_id)
    inventory = await _read_filaments(context, client, reads)

    if request.filament_plan is None:
        context.unavailable["inventory"] = "no filament plan was chosen"
        return
    if library_file_id is None:
        context.unavailable["inventory"] = "this output has not been uploaded to Bambuddy yet"
        return
    # An all-plates print needs each slot's total over every plate, as the filament
    # step reads it (`pipelines.filament_options_for_output`). A 3MF whose plates
    # cannot be listed makes the inventory unavailable, as `_read_geometry` treats the
    # same file, rather than failing the run.
    plate_ids = asked_plates(request.plate_id, request.all_plates, request.plate_ids) or [
        request.plate_id
    ]
    try:
        if native is not None and context.library_file_id is not None:
            # On native a Bambuddy-range file is no file (#3827): its 404, before any
            # plate's slots are asked of Bambuddy.
            await native.library_file(context.library_file_id)
        if request.all_plates and context.library_file_id is not None:
            # As the library file's filament step reads them: Bambuddy's plates.
            listed = await served_reads(context.library_file_id, client, native).library_plates(
                context.library_file_id
            )
            plate_ids = sorted(plate.index for plate in listed.plates) or [1]
        elif request.all_plates and context.model_3mf is not None:
            plates = await asyncio.to_thread(plates_of, context.model_3mf)
            plate_ids = [plate.index for plate in plates] or [1]
    except (KeyError, ValueError, zipfile.BadZipFile, ET.ParseError) as error:
        context.unavailable["inventory"] = f"the 3MF's plates cannot be read: {error}"
        return
    except ApiError as error:
        context.unavailable["inventory"] = error.detail
        return
    try:
        # The spools, where they are loaded and the printer's remaining weights are the
        # same for every plate, so `gather_plate_options` reads them once (#480); then
        # each plate's own slots, concurrently.
        read = await gather_plate_options(
            client,
            library_file_id=library_file_id,
            printer_id=context.printer.id if context.printer else None,
            plate_ids=plate_ids,
            fallback_colours=list(meta.colors) if meta is not None else None,
            inventory=inventory,
            native=native,
            reads=reads,
            nozzle=_nozzle(context),
        )
        context.filament_options = read[0] if len(read) == 1 else every_plate(read)
    except ApiError as error:
        context.unavailable["inventory"] = error.detail


async def _read_trays(
    context: AnalysisContext, trays: Callable[[], Awaitable[FilamentOptions | None]] | None
) -> None:
    """A native run's filaments and inventory (#4629): each slot's spool as the printer's
    trays and the SB spools they hold describe it, read as the dialog's filament step does."""
    plan = context.request.filament_plan
    if plan is None or not plan.slots:
        context.unavailable["filaments"] = "no filament plan was chosen"
        context.unavailable["inventory"] = "no filament plan was chosen"
        return
    try:
        options = await trays() if trays is not None else None
    except ApiError as error:
        context.unavailable["filaments"] = error.detail
        context.unavailable["inventory"] = error.detail
        return
    if options is None:
        context.unavailable["filaments"] = "this configuration has not been rendered yet"
        context.unavailable["inventory"] = "this configuration has not been rendered yet"
        return
    context.filament_options = options
    spools = {spool.spool_id: spool for spool in options.spools}
    missing: list[str] = []
    for choice in sorted(plan.slots, key=lambda row: row.slot_id):
        spool = spools.get(choice.spool_id)
        if spool is None:
            missing.append(f"slot {choice.slot_id}'s spool {choice.spool_id}")
            continue
        context.filaments.append(
            FilamentSlot(
                slot_id=choice.slot_id,
                spool_id=spool.spool_id,
                material=spool.material,
                subtype=spool.subtype,
                brand=spool.brand,
                preset_name=spool.slicer_filament_name,
            )
        )
    if missing:
        # Named, not dropped: a plan the trays no longer hold is judged on no slot of it.
        context.unavailable["filaments"] = (
            f"{', '.join(missing)} {'is' if len(missing) == 1 else 'are'} not in the "
            "printer's trays"
        )


def _read_choices(
    context: AnalysisContext,
    settings: StoredSettings,
    remembered: ModelPrintChoices | None,
    printer_id: int | None,
    registry_printer: str | None = None,
) -> None:
    """The request's choices, else the ones the dialog reopens with for this subject."""
    if context.request.choices is not None:
        context.choices = context.request.choices
        return
    if remembered is None or not remembered.nozzles:
        context.unavailable["choices"] = "no nozzle, quality or plate was chosen"
        return
    bed = settings.bed_type_of(printer=registry_printer, bambuddy_printer_id=printer_id)
    context.choices = PrintChoices(
        # One flow, as the dialog reopens on it (#4398 review): a pair remembered from
        # before #4272 would describe nozzles nothing prints with.
        nozzles=one_flow(remembered.nozzles),
        tier=remembered.tier or "standard",
        process_name=remembered.process_name,
        bed_type=bed or DEFAULT_BED,
    )
    context.choices_origin = "remembered"


async def _read_filaments(
    context: AnalysisContext, client: BambuddyClient, reads: SbRows | None
) -> Inventory | None:
    """Each slot's spool, as the plan chose it and ScadBuddy's own spools describe it
    (#6262 Task 7: the plan names each by its SB number); the spools read, for the
    filament step's read to reuse, or ``None`` when none were read."""
    plan = context.request.filament_plan
    if plan is None or not plan.slots:
        context.unavailable["filaments"] = "no filament plan was chosen"
        return None
    try:
        inventory = await read_inventory(client, reads)
    except ApiError as error:
        context.unavailable["filaments"] = error.detail
        return None
    rows = {row.spool.number: row for row in inventory}
    model = resolver_model(context.printer.model if context.printer is not None else None)
    for choice in sorted(plan.slots, key=lambda row: row.slot_id):
        row = rows.get(choice.spool_id)
        if row is None:
            continue
        spool = row.spool
        preset = preset_for(row.presets, model, _nozzle(context))
        context.filaments.append(
            FilamentSlot(
                slot_id=choice.slot_id,
                spool_id=spool.number,
                material=spool.names.material,
                subtype=spool.names.subtype,
                brand=spool.names.brand,
                # The SB spool's preset for the chosen nozzle (#6262 Task 7 review R2).
                preset_name=preset.slicer_filament_name if preset else None,
            )
        )
    if not context.filaments:
        context.unavailable["filaments"] = "no spool of the plan is in ScadBuddy's spools"
    return inventory


def _nozzle(context: AnalysisContext) -> str:
    """The nozzle size a spool's preset is read for: the choices' first, else 0.4."""
    return context.choices.nozzles[0].size if context.choices is not None else "0.4"
