"""A registry printer's AMS slots over ScadBuddy's own LAN link (#7276, plan
``docs/superpowers/plans/2026-11-25-filament-hardware-off-bambuddy.md`` Task 8; the routes
are #7153's).

Each command route (configure, reset, refresh, load, unload) takes the LAN row first (409
``not_lan_linked``). An ``Idempotency-Key`` that already started the route's commands
answers that run, as it was started, and checks and does nothing else (`_resent`, P38,
P41). Otherwise the route checks the printer's stored report (`ams_slots.guard`,
R-7276-12), runs its MQTT commands
(the ``LanCommand`` workflow) and answers through `command_response`: 200 with the route's
model, or 202 with the run's workflow id when the printer is slow (P27; follow it at
``GET /printers/{id}/commands/{command_id}``, which answers the same model, P37). The slot
presets and the unit labels are ScadBuddy's own (`printers/command_data.py`, the unit's
place). No route here calls Bambuddy. Only the AMS label routes write a row the filament
sync sends (the unit's place), so only they nudge it; the rest are in `api/filament.py`
`NOT_NUDGED`.
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Callable
from datetime import UTC, datetime
from typing import Annotated, Any
from uuid import UUID

from fastapi import APIRouter, Depends, Path, Response
from fastapi import status as http

from scadbuddy.api.filament import nudge_after_write, tray_on_span
from scadbuddy.api.operations import IdempotencyKey
from scadbuddy.bambuddy.catalogue import Catalogue
from scadbuddy.bambuddy.models import AmsTray, AmsUnit, PrinterStatus
from scadbuddy.bambuddy.trays import (
    EXTERNAL,
    every_tray,
    occupied_trays,
    tray_label,
    tray_rgba,
    unit_label,
    unit_type,
)
from scadbuddy.core.problems import ApiError
from scadbuddy.filament import models as m
from scadbuddy.filament.catalog import CatalogRefError
from scadbuddy.filament.component import FilamentDep
from scadbuddy.filament.locations import NoAmsKindError
from scadbuddy.filament.presets import (
    effective_k_values,
    effective_presets,
    effective_presets_of,
)
from scadbuddy.filament.rfid_slots import override_bound
from scadbuddy.printers import ams_slots as sc
from scadbuddy.printers.component import LanCommandsDep, PrintersDep
from scadbuddy.printers.lan_command_models import (
    LanCommandOutcome,
    LanCommandPending,
    LanCommandRun,
)
from scadbuddy.printers.lan_commands import (
    UnsupportedUnitError,
    ams_change_filament_load,
    ams_change_filament_unload,
    ams_get_rfid,
    ams_reset,
    wire_slot,
)
from scadbuddy.printers.lan_models import BUSY_STATES
from scadbuddy.printers.models import PrinterRow
from scadbuddy.printers.native import LanCommands, command_response, lan_row, live_status
from scadbuddy.printers.reports import report_status
from scadbuddy.printers.store import printer_uuid
from scadbuddy.slicing.catalogue import catalogue_for
from scadbuddy.slicing.component import SlicingDep
from scadbuddy.workflows.lan_command import LanCommandAnswer, LanCommandKind

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/printers", tags=["printers"], dependencies=[Depends(nudge_after_write)])

AmsId = Annotated[int, Path(ge=0, le=255)]
TrayId = Annotated[int, Path(ge=0, le=15)]
SLOT = "/{printer_id}/trays/{ams_id}/{tray_id}"
FEATURE = "AMS"
ACCEPTED: dict[int | str, dict[str, Any]] = {http.HTTP_202_ACCEPTED: {"model": LanCommandPending}}
STATE_FIRST = (
    " It reads the printer's latest LAN report first and refuses with a 409 and a `code`:"
    " `printer_offline` (no fresh report), `printer_busy` (a print is active), `ams_busy`"
    " (the AMS changes filament or reads a tag), `no_slot`."
)
DRYING = (
    " Also 409 `unit_drying` while the slot's unit dries (its report gives `dry_time`, the"
    " minutes left): a drying unit refuses the setting, so nothing is sent."
)
PRINTER = (
    " ScadBuddy reaches the printer over its own LAN link: 404 for an unknown printer; 409"
    " `not_lan_linked` for a printer not linked over the LAN; 422 for a unit or slot no"
    " printer has. A command the printer is slow to answer is a 202 with a `workflow_id`:"
    " follow it at `GET /printers/{id}/commands/{command_id}`. 409 `printer_refused` when the"
    " printer refuses it, `printer_cert_changed` when it presents another certificate; 502"
    " `printer_unreachable`; 503 `lan_unavailable`. `message` is `sent`, or says the printer"
    " did not acknowledge it in time. An `Idempotency-Key` sent again joins the run it"
    " started or reads its outcome, and answers what that first request sent, whatever this"
    " one's body and the printer's state now."
)
OWNED = (
    " ScadBuddy keeps it, not the printer: no printer state is read. 404 for an unknown printer."
)


async def _reach(printers: PrintersDep, printer_id: str) -> tuple[PrinterRow, PrinterStatus]:
    """The LAN row (404, 409 ``not_lan_linked``) and its status from the stored report."""
    row = await lan_row(printers.store, printer_id, feature=FEATURE)
    return row, await live_status(printers.reports, row, now=datetime.now(UTC))


async def _owner(printers: PrintersDep, printer_id: str) -> UUID:
    """The printer's canonical id: 404 for an unknown one. Presets and labels are
    ScadBuddy's own, so the printer needs no LAN link."""
    key = printer_uuid(printer_id)
    row = None if key is None else await asyncio.to_thread(printers.store.get, printer_id)
    if row is None:
        raise ApiError(http.HTTP_404_NOT_FOUND, f"no printer {printer_id}")
    return UUID(row.id)


async def _reported_units(printers: PrintersDep, printer_id: str, ams_id: int) -> list[AmsUnit]:
    """The units of the printer's last stored report, read only for a unit whose id does
    not tell its slots (`ams_slots.fixed_unit`); none without a report."""
    if sc.fixed_unit(ams_id) or printer_uuid(printer_id) is None:
        return []
    row = await asyncio.to_thread(printers.store.get, printer_id)
    report = None if row is None else await asyncio.to_thread(printers.reports.get, row.id)
    if row is None or report is None:
        return []
    return report_status(row, report, now=datetime.now(UTC)).ams


def _wired[T](make: Callable[[], T]) -> T:
    """``make()``, a builder's `UnsupportedUnitError` as 422 ``unsupported_unit`` (P22)."""
    try:
        return make()
    except UnsupportedUnitError as error:
        raise ApiError(
            http.HTTP_422_UNPROCESSABLE_CONTENT, str(error), code="unsupported_unit"
        ) from None


#: Each route's kind, which names its workflow with the key (P9, P63): one key on one
#: route is one run whatever its body sends (a configure sends two or three commands),
#: and a key reused on another route (load and unload send the same command) is another.
KINDS: dict[sc.Action, LanCommandKind] = {
    "configure": "slot-configure",
    "reset": "slot-reset",
    "refresh": "slot-refresh",
    "load": "slot-load",
    "unload": "slot-unload",
}


async def _resent(
    commands: LanCommands, row: PrinterRow, action: sc.Action, key: str | None
) -> Response | None:
    """The answer of the run ``key`` already started for the route (P38, P41): joined or
    read, built from that run's own ``answer`` (not the resend's body), with no state
    check and nothing sent again; ``None`` when the key started none."""
    run = await commands.keyed(row.id, KINDS[action], key)
    if run is None:
        return None
    return command_response(await commands.run(row.id, run, kind=KINDS[action], key=key), run)


async def _started(
    commands: LanCommands,
    row: PrinterRow,
    status: PrinterStatus,
    action: sc.Action,
    ams_id: int,
    tray_id: int,
    key: str | None,
    build: Callable[[AmsTray], LanCommandRun],
) -> tuple[LanCommandAnswer, LanCommandRun]:
    """Run what ``build`` makes of the slot once `guard` passes (P36): the answer, and the
    run it belongs to, which is the first request's when two first sends of one key meet
    (`LanCommands.run_started`)."""
    run = build(sc.guard(status, action, ams_id, tray_id))
    return await commands.run_started(row.id, run, kind=KINDS[action], key=key)


async def _send(
    commands: LanCommands,
    row: PrinterRow,
    status: PrinterStatus,
    action: sc.Action,
    ams_id: int,
    tray_id: int,
    key: str | None,
    build: Callable[[AmsTray], LanCommandRun],
) -> Response:
    """`_started`'s answer as the route's response."""
    return command_response(
        *await _started(commands, row, status, action, ams_id, tray_id, key, build)
    )


def _one(
    row: PrinterRow, name: str, payload: dict[str, Any], answer: sc.SlotCommandSent
) -> LanCommandRun:
    return LanCommandRun(
        commands=[sc.write(row.id, name, payload)], answer=answer.model_dump(mode="json")
    )


def _sent(ams_id: int, tray_id: int, action: sc.Action) -> sc.SlotCommandSent:
    return sc.SlotCommandSent(ams_id=ams_id, tray_id=tray_id, action=action, message=sc.SENT)


@router.get(
    "/{printer_id}/ams",
    response_model=sc.AmsView,
    summary="A printer's AMS slots",
    description=(
        "Each AMS unit and external holder from the printer's latest LAN report: every slot's"
        " material, colour, preset, temperatures, whether it holds a spool (`filled`, with no"
        " `material` when nobody set the slot's filament) and whether the"
        " printer is loaded from it, ScadBuddy's saved slot preset, each unit's place and"
        " label, and the printer's state (`connected` false with no fresh report, `printing`,"
        " `ams_busy`), so a client can tell what a write would refuse. Each slot also names"
        " `extruder` (0 the right, 1 the left) and `nozzle_diameter`; `rfid` (the report gives"
        " the tray a tag key, and its spool has no override binding); `remain` (the AMS's"
        " percent left for a tagged tray); the linked ScadBuddy spool (`spool_id`,"
        " `spool_number`, `spool_grams_left`, its catalog names `spool_names` and colour name"
        " `spool_colour_name`); `spool_disagrees` (that spool's material or colour is not what"
        " the tray reports); `spool_preset_id` (the tray id of that spool's"
        " preset for the printer's model and the slot's nozzle, empty with no slicer profiles"
        " or when the catalogue cannot be read); `preset_mismatch` (that preset is not the"
        " slot's `preset_id`); and `saved_preset_stale` (the saved preset names another filament"
        " than the slot reports: it was saved for an earlier spool). `printer_model` is the"
        " model key presets are read by, and `nozzles` lists each extruder's nozzle. No"
        " command is sent."
        " 404 for an unknown printer; 409 `not_lan_linked` for a printer not linked over the"
        " LAN."
    ),
)
async def get_printer_ams(
    printers: PrintersDep, filament: FilamentDep, slicing: SlicingDep, printer_id: str
) -> sc.AmsView:
    row, status = await _reach(printers, printer_id)
    owner = UUID(row.id)
    model = sc.preset_model(row)
    # An untyped spool is in its slot too (#11783), and its linked spool shows.
    seen = occupied_trays(status)
    saved, places, linked = await asyncio.gather(
        asyncio.to_thread(printers.command_data.slot_presets, owner),
        asyncio.to_thread(filament.locations.ams_units, owner),
        asyncio.to_thread(filament.inventory.holders, owner, seen),
    )
    presets, overridden = await asyncio.to_thread(
        _presets_of, filament, [held.spool.id for held in linked.values()]
    )
    nozzles = {(a, t.id): sc.nozzle_of(status, a, t.id) for a, t in every_tray(status)}
    catalogue = None
    if any(
        sc.spool_preset_for(presets[held.spool.id], model, nozzles.get(slot)) is not None
        for slot, held in linked.items()
    ):
        try:
            catalogue = await _catalogue(slicing)
        except Exception as exc:
            # The slots still show; only the spool presets and their mismatches are left out.
            logger.warning(
                "could not read the catalogue for the AMS view",
                extra={"printer_id": row.id, "error": type(exc).__name__},
                exc_info=True,
            )
    held = {(t.ams_id, t.tray_id) for t in seen}
    tags = {(t.ams_id, t.tray_id): t for t in seen}
    units: dict[int, list[sc.SlotView]] = {}
    for ams_id, tray in every_tray(status):
        global_id = sc.global_tray(ams_id, tray.id)
        nozzle = nozzles[ams_id, tray.id]
        holder = linked.get((ams_id, tray.id))
        spool = None if holder is None else holder.spool
        seen_tray = tags.get((ams_id, tray.id))
        # An override tag's slot takes the spool's own preset (`rfid_slots.reconcile_slots`),
        # not the tag's, so it is not counted as tagged.
        tagged = (
            seen_tray is not None
            and (seen_tray.tray_uuid is not None or seen_tray.tag_uid is not None)
            and (spool is None or spool.id not in overridden)
        )
        slot_preset = (tray.tray_info_idx or "").strip() or None
        spool_preset = (
            None
            if spool is None
            else sc.spool_preset_id(presets[spool.id], model, nozzle, catalogue)
        )
        units.setdefault(ams_id, []).append(
            sc.SlotView(
                tray_id=tray.id,
                label=tray_label(ams_id, tray.id, unit_type(status, ams_id)),
                filled=(ams_id, tray.id) in held,
                loaded=sc.is_loaded(status, ams_id, tray.id),
                material=(tray.tray_type or "").strip() or None,
                colour=tray_rgba(tray.tray_color),
                preset_id=(tray.tray_info_idx or "").strip() or None,
                preset_name=(tray.tray_sub_brands or "").strip() or None,
                nozzle_temp_min=tray.nozzle_temp_min or None,
                nozzle_temp_max=tray.nozzle_temp_max or None,
                saved_preset=saved.get((ams_id, tray.id)),
                saved_preset_stale=sc.saved_preset_stale(saved.get((ams_id, tray.id)), slot_preset),
                loadable=global_id is not None,
                refreshable=ams_id != EXTERNAL,
                extruder=sc.slot_extruder(status, ams_id, tray.id),
                nozzle_diameter=nozzle,
                rfid=tagged,
                remain=None if seen_tray is None else seen_tray.remain,
                spool_id=None if spool is None else spool.id,
                spool_number=None if spool is None else spool.number,
                spool_grams_left=None if spool is None else spool.grams_left,
                spool_names=None if spool is None else spool.names,
                spool_colour_name=None
                if spool is None
                else spool.effective.colour_name or spool.colour_name,
                spool_disagrees=holder is not None and holder.agrees is False,
                spool_preset_id=spool_preset,
                preset_mismatch=sc.slot_mismatch(slot_preset, spool_preset, rfid=tagged),
            )
        )

    reported = {unit.id: unit for unit in status.ams}

    def label(ams_id: int) -> str | None:
        place = places.get(ams_id)
        # The place's own default, which names the unit by its id alone (`place_label`), or
        # the name a unit outside the known ranges was given before #10306 (`_old_default`).
        defaults = {f"{row.name} {unit_label(ams_id)}", f"{row.name} {_old_default(ams_id)}"}
        return None if place is None or place.name in defaults else place.name

    return sc.AmsView(
        printer_id=row.id,
        name=row.name,
        connected=status.connected,
        state=status.state,
        printing=status.state in BUSY_STATES,
        ams_busy=sc.ams_busy(status),
        tray_now=status.tray_now,
        printer_model=model,
        nozzles=sc.nozzle_views(status),
        units=[
            sc.AmsUnitView(
                ams_id=ams_id,
                unit=unit_label(ams_id, unit_type(status, ams_id)),
                label=label(ams_id),
                place_id=None if ams_id not in places else places[ams_id].id,
                place_name=None if ams_id not in places else places[ams_id].name,
                slots=sorted(slots, key=lambda s: s.tray_id),
                **sc.unit_readings(reported.get(ams_id)),
            )
            for ams_id, slots in sorted(units.items(), key=lambda u: (u[0] == EXTERNAL, u[0]))
        ],
        **sc.printer_readings(status),
    )


async def _catalogue(slicing: SlicingDep) -> Catalogue | None:
    """The native catalogue a spool's preset is read on (R-7276-15), with ScadBuddy's own
    presets; ``None`` without the image's slicer profiles."""
    profiles = slicing.profiles
    return None if profiles is None else await catalogue_for(None, native=profiles)


@router.get(
    f"{SLOT}/preset-choices",
    dependencies=[Depends(tray_on_span)],
    response_model=sc.SlotPresetChoices,
    summary="The presets that fit an AMS slot",
    description=(
        "The filament presets the slicer offers for the slot: those that fit the printer's"
        " model and the nozzle the report names for the slot, ScadBuddy's own first, then the"
        " system's, each by name. Each has the `preset_id` the slot takes, its material and"
        " nozzle temperatures (the preset's, else the material's). `material` keeps one"
        " material. With a `spool_id`, `suggested` is that spool's preset for this model and"
        " nozzle, listed first whatever `material` says. `available` is false, with no"
        " choices, when the image has no slicer profiles. The choices are empty when the"
        " printer has no model or the slot no nozzle. Presets with no filament id are left"
        " out. Nothing is sent to the printer. 404 for an unknown printer or spool; 409"
        " `not_lan_linked` for a printer not linked over the LAN; 422 for a unit or slot no"
        " printer has."
    ),
)
async def get_printer_slot_preset_choices(
    printers: PrintersDep,
    filament: FilamentDep,
    slicing: SlicingDep,
    printer_id: str,
    ams_id: AmsId,
    tray_id: TrayId,
    spool_id: UUID | None = None,
    material: sc.Material | None = None,
) -> sc.SlotPresetChoices:
    sc.known_slot(ams_id, tray_id)
    row, status = await _reach(printers, printer_id)
    sc.known_slot(ams_id, tray_id, status.ams)
    model = sc.preset_model(row)
    nozzle = sc.nozzle_of(status, ams_id, tray_id)
    extruder = sc.slot_extruder(status, ams_id, tray_id)
    spool_preset: m.EffectivePreset | None = None
    if spool_id is not None:
        if await asyncio.to_thread(filament.spools.get, spool_id) is None:
            raise ApiError(http.HTTP_404_NOT_FOUND, f"no spool {spool_id}")
        presets, _ = await asyncio.to_thread(_spool_presets, filament, spool_id)
        spool_preset = sc.spool_preset_for(presets, model, nozzle)
    catalogue = await _catalogue(slicing)
    if catalogue is None:
        return sc.SlotPresetChoices(
            printer_model=model,
            nozzle_diameter=nozzle,
            extruder=extruder,
            available=False,
            choices=[],
        )
    suggested, choices = sc.preset_choices(
        catalogue,
        model=model,
        nozzle=nozzle,
        material=material,
        spool_preset=spool_preset,
        material_temps={},
    )
    kinds = {
        (c.material or "").upper()
        for c in choices
        if c.material and c.nozzle_temp_min is None and c.nozzle_temp_max is None
    }
    if kinds:
        temps = await asyncio.to_thread(_material_temps, filament, kinds)
        suggested, choices = sc.preset_choices(
            catalogue,
            model=model,
            nozzle=nozzle,
            material=material,
            spool_preset=spool_preset,
            material_temps=temps,
        )
    return sc.SlotPresetChoices(
        printer_model=model,
        nozzle_diameter=nozzle,
        extruder=extruder,
        available=True,
        suggested=suggested,
        choices=choices,
    )


def _material_temps(
    filament: FilamentDep, kinds: set[str]
) -> dict[str, tuple[int | None, int | None]]:
    """Each material's nozzle temperatures from the material catalogue."""
    found: dict[str, tuple[int | None, int | None]] = {}
    for kind in kinds:
        row = filament.catalog.resolve("materials", kind)
        if isinstance(row, m.Material):
            found[kind] = (row.nozzle_temp_min, row.nozzle_temp_max)
    return found


@router.post(
    f"{SLOT}/configure",
    dependencies=[Depends(tray_on_span)],
    response_model=sc.SlotConfigured,
    responses=ACCEPTED,
    summary="Configure an AMS slot by hand",
    description=(
        "Sets the slot's material, colour, preset and temperatures (`ams_filament_setting`),"
        " then selects its K profile (`extrusion_cali_sel`, `cali_idx` or the default), and"
        " with a `k_value` and no profile sets the slot's K value. Send a `spool_id` for any"
        " ScadBuddy spool's values (its type's preset for the slot's nozzle, whose Bambu"
        " filament id the slot takes, and its K value), the values themselves, or both: what"
        " is sent replaces the spool's, and the tray's own temperatures fill in. With no"
        " preset the material's generic filament id is sent. The nozzle is"
        " `nozzle_diameter`, else the one the report names for the slot (409 `no_nozzle` when"
        " neither). 404 for an unknown spool; 409 `no_preset` for a spool preset with no"
        " filament id ScadBuddy knows; 422 naming what is still missing, and"
        " `unsupported_unit` for a K value on an AMS past 3. It links no spool to the tray."
        " Answers what was sent." + STATE_FIRST + DRYING + PRINTER
    ),
)
async def configure_printer_slot(
    printers: PrintersDep,
    commands: LanCommandsDep,
    filament: FilamentDep,
    slicing: SlicingDep,
    printer_id: str,
    ams_id: AmsId,
    tray_id: TrayId,
    body: sc.SlotConfigureBody,
    idempotency_key: IdempotencyKey = None,
) -> Response:
    sc.known_slot(ams_id, tray_id)
    row, status = await _reach(printers, printer_id)
    sc.known_slot(ams_id, tray_id, status.ams)
    if (resent := await _resent(commands, row, "configure", idempotency_key)) is not None:
        return resent
    spool: m.Spool | None = None
    presets: list[m.EffectivePreset] = []
    k_values: list[m.EffectiveKValue] = []
    catalogue = None
    if body.spool_id is not None:
        spool = await asyncio.to_thread(filament.spools.get, body.spool_id)
        if spool is None:
            raise ApiError(http.HTTP_404_NOT_FOUND, f"no spool {body.spool_id}")
        presets, k_values = await asyncio.to_thread(_spool_presets, filament, body.spool_id)
        if presets and body.preset_id is None:
            catalogue = await _catalogue(slicing)

    def build(tray: AmsTray) -> LanCommandRun:
        params, sent = sc.configure_values(
            body,
            status,
            tray,
            ams_id,
            tray_id,
            printer=UUID(row.id),
            printer_model=sc.preset_model(row),
            spool=spool,
            presets=presets,
            k_values=k_values,
            catalogue=catalogue,
        )
        configure = _wired(
            lambda: sc.configure_commands(
                params,
                ams_id,
                tray_id,
                external_count=len(status.vt_tray),
                printer_id=row.id,
                rack=sc.rack_unit(status, ams_id),
            )
        )
        return LanCommandRun(commands=configure, answer=sent.model_dump(mode="json"))

    return await _send(commands, row, status, "configure", ams_id, tray_id, idempotency_key, build)


def _presets_of(
    filament: FilamentDep, spool_ids: list[UUID]
) -> tuple[dict[UUID, list[m.EffectivePreset]], set[UUID]]:
    """The effective presets of each of ``spool_ids``, and those with an override binding."""
    with filament.spools.transaction() as conn:
        return effective_presets_of(conn, spool_ids), override_bound(conn, spool_ids)


def _spool_presets(
    filament: FilamentDep, spool_id: UUID
) -> tuple[list[m.EffectivePreset], list[m.EffectiveKValue]]:
    with filament.spools.transaction() as conn:
        return effective_presets(conn, spool_id), effective_k_values(conn, spool_id)


@router.post(
    f"{SLOT}/reset",
    dependencies=[Depends(tray_on_span)],
    response_model=sc.SlotCommandSent,
    responses=ACCEPTED,
    summary="Reset an AMS slot",
    description=(
        "Clears the slot's filament setting on the printer (an empty `ams_filament_setting`)."
        " ScadBuddy's saved slot preset is cleared only when the printer acknowledged the"
        " reset in this answer: a 202, or a `message` that says the printer did not"
        " acknowledge it, keeps the preset." + STATE_FIRST + DRYING + PRINTER
    ),
)
async def reset_printer_slot(
    printers: PrintersDep,
    commands: LanCommandsDep,
    printer_id: str,
    ams_id: AmsId,
    tray_id: TrayId,
    idempotency_key: IdempotencyKey = None,
) -> Response:
    sc.known_slot(ams_id, tray_id)
    row, status = await _reach(printers, printer_id)
    sc.known_slot(ams_id, tray_id, status.ams)
    # A resend clears no preset again: one saved since stands (P43).
    if (resent := await _resent(commands, row, "reset", idempotency_key)) is not None:
        return resent

    def build(_tray: AmsTray) -> LanCommandRun:
        slot = _wired(
            lambda: wire_slot(
                ams_id,
                tray_id,
                external_count=len(status.vt_tray),
                rack=sc.rack_unit(status, ams_id),
            )
        )
        payload = _wired(lambda: ams_reset(slot, sc.SEQ))
        return _one(row, "ams_filament_setting", payload, _sent(ams_id, tray_id, "reset"))

    answer, run = await _started(
        commands, row, status, "reset", ams_id, tray_id, idempotency_key, build
    )
    # Only a reset the printer acknowledged clears the preset: a run still open, or one
    # sent but not acknowledged, may not have reached the slot.
    if isinstance(answer, LanCommandOutcome) and all(r.confirmed for r in answer.replies):
        await asyncio.to_thread(
            printers.command_data.clear_slot_preset, UUID(row.id), ams_id, tray_id
        )
    return command_response(answer, run)


@router.post(
    f"{SLOT}/refresh",
    dependencies=[Depends(tray_on_span)],
    response_model=sc.SlotCommandSent,
    responses=ACCEPTED,
    summary="Read an AMS slot's tag again",
    description=(
        "The AMS reads the slot's RFID tag again (`ams_get_rfid`). Not for an external holder"
        " (422). Also 409 `filament_loaded` while filament is loaded, as the AMS must move"
        " it." + STATE_FIRST + PRINTER
    ),
)
async def refresh_printer_slot(
    printers: PrintersDep,
    commands: LanCommandsDep,
    printer_id: str,
    ams_id: AmsId,
    tray_id: TrayId,
    idempotency_key: IdempotencyKey = None,
) -> Response:
    sc.known_slot(ams_id, tray_id)
    if ams_id == EXTERNAL:
        raise sc.invalid("an external holder has no RFID reader to refresh")
    row, status = await _reach(printers, printer_id)
    sc.known_slot(ams_id, tray_id, status.ams)
    if (resent := await _resent(commands, row, "refresh", idempotency_key)) is not None:
        return resent

    def build(_tray: AmsTray) -> LanCommandRun:
        payload = _wired(
            lambda: ams_get_rfid(ams_id, tray_id, sc.SEQ, rack=sc.rack_unit(status, ams_id))
        )
        return _one(row, "ams_get_rfid", payload, _sent(ams_id, tray_id, "refresh"))

    return await _send(commands, row, status, "refresh", ams_id, tray_id, idempotency_key, build)


def _global(ams_id: int, tray_id: int) -> int:
    if not sc.fixed_unit(ams_id):
        raise sc.invalid(f"ScadBuddy cannot load or unload unit {ams_id} yet (#10333)")
    tray = sc.global_tray(ams_id, tray_id)
    if tray is None:
        raise sc.invalid(f"AMS {ams_id} cannot be loaded or unloaded: only AMS 0-3 have a tray id")
    return tray


async def _temps(printers: PrintersDep, row: PrinterRow) -> tuple[int, int]:
    report = await asyncio.to_thread(printers.reports.get, row.id)
    return (0, 0) if report is None else sc.nozzle_temps(report[0])


@router.post(
    f"{SLOT}/load",
    dependencies=[Depends(tray_on_span)],
    response_model=sc.SlotCommandSent,
    responses=ACCEPTED,
    summary="Load filament from an AMS slot",
    description=(
        "The printer feeds the slot's filament to its hotend. AMS 0-3, an AMS-HT or an"
        " external holder (422 for an AMS past 3 or a rack AMS slot). Also 409 `tray_empty`"
        " (no spool in it), `no_filament_set` (its spool has no filament set in the slot),"
        " `already_loaded` (an extruder feeds from it now) and `extruder_unknown` (with the"
        " Filament Track Switch, the report does not say which hotend it feeds)."
        + STATE_FIRST
        + PRINTER
    ),
)
async def load_printer_slot(
    printers: PrintersDep,
    commands: LanCommandsDep,
    printer_id: str,
    ams_id: AmsId,
    tray_id: TrayId,
    idempotency_key: IdempotencyKey = None,
) -> Response:
    sc.known_slot(ams_id, tray_id)
    target = _global(ams_id, tray_id)
    row, status = await _reach(printers, printer_id)
    sc.known_slot(ams_id, tray_id, status.ams)
    if (resent := await _resent(commands, row, "load", idempotency_key)) is not None:
        return resent
    _, right = await _temps(printers, row)

    def build(_tray: AmsTray) -> LanCommandRun:
        # Only with the Filament Track Switch does the load name the hotend (Bambuddy
        # ``routes/printers.py`` line 4770, v1.3.1).
        switch = status.fila_switch is not None and status.fila_switch.installed
        extruder = sc.slot_extruder(status, ams_id, tray_id) if switch else None
        if switch and extruder is None:
            raise sc.refused(
                "extruder_unknown",
                "the printer has the Filament Track Switch and its report does not say"
                f" which hotend {tray_label(ams_id, tray_id)} feeds",
            )
        payload = _wired(
            lambda: ams_change_filament_load(
                target,
                external_count=len(status.vt_tray),
                extruder_id=extruder,
                right_temp=right,
                seq=sc.SEQ,
            )
        )
        return _one(row, "ams_change_filament", payload, _sent(ams_id, tray_id, "load"))

    return await _send(commands, row, status, "load", ams_id, tray_id, idempotency_key, build)


@router.post(
    f"{SLOT}/unload",
    dependencies=[Depends(tray_on_span)],
    response_model=sc.SlotCommandSent,
    responses=ACCEPTED,
    summary="Unload filament fed from an AMS slot",
    description=(
        "The printer pulls back the filament its hotend takes from the slot. 409 `not_loaded`"
        " when no extruder is loaded from it (Ext-R's loaded state cannot be told, so it"
        " is always refused); 422 for an AMS past 3 or a rack AMS slot." + STATE_FIRST + PRINTER
    ),
)
async def unload_printer_slot(
    printers: PrintersDep,
    commands: LanCommandsDep,
    printer_id: str,
    ams_id: AmsId,
    tray_id: TrayId,
    idempotency_key: IdempotencyKey = None,
) -> Response:
    sc.known_slot(ams_id, tray_id)
    source = _global(ams_id, tray_id)
    row, status = await _reach(printers, printer_id)
    sc.known_slot(ams_id, tray_id, status.ams)
    if (resent := await _resent(commands, row, "unload", idempotency_key)) is not None:
        return resent
    nozzle, _ = await _temps(printers, row)

    def build(_tray: AmsTray) -> LanCommandRun:
        payload = _wired(
            lambda: ams_change_filament_unload(
                source, external_count=len(status.vt_tray), nozzle_temp=nozzle, seq=sc.SEQ
            )
        )
        return _one(row, "ams_change_filament", payload, _sent(ams_id, tray_id, "unload"))

    return await _send(commands, row, status, "unload", ams_id, tray_id, idempotency_key, build)


@router.put(
    f"{SLOT}/preset",
    dependencies=[Depends(tray_on_span)],
    response_model=sc.SavedSlotPreset,
    summary="Save the slicer preset an AMS slot shows",
    description=(
        "Send the `tray_info_idx` the slot was configured with; `preset_source` is accepted"
        " and ignored. 422 for a unit or slot no printer has, or a bad body." + OWNED
    ),
)
async def set_printer_slot_preset(
    printers: PrintersDep,
    printer_id: str,
    ams_id: AmsId,
    tray_id: TrayId,
    body: sc.SlotPresetBody,
) -> sc.SavedSlotPreset:
    sc.known_slot(ams_id, tray_id)
    owner = await _owner(printers, printer_id)
    if not sc.fixed_unit(ams_id):
        sc.known_slot(ams_id, tray_id, await _reported_units(printers, printer_id, ams_id))
    return await asyncio.to_thread(
        printers.command_data.set_slot_preset, owner, ams_id, tray_id, body
    )


@router.delete(
    f"{SLOT}/preset",
    dependencies=[Depends(tray_on_span)],
    status_code=http.HTTP_204_NO_CONTENT,
    summary="Clear the slicer preset an AMS slot shows",
    description=(
        "One that is not there is cleared all the same. 422 for a unit or slot no printer"
        " has." + OWNED
    ),
)
async def clear_printer_slot_preset(
    printers: PrintersDep,
    printer_id: str,
    ams_id: AmsId,
    tray_id: TrayId,
) -> None:
    sc.known_slot(ams_id, tray_id)
    owner = await _owner(printers, printer_id)
    if not sc.fixed_unit(ams_id):
        sc.known_slot(ams_id, tray_id, await _reported_units(printers, printer_id, ams_id))
    await asyncio.to_thread(printers.command_data.clear_slot_preset, owner, ams_id, tray_id)


def _old_default(ams_id: int) -> str:
    """The unit name places were given before #10306, which read every id under 128 as an
    AMS letter and every other one but 255 as an AMS-HT: prod's H3C's AMS-3H, unit 32, has
    the place "<printer> AMS-a" (measured 2026-12-13)."""
    if ams_id >= 128 and ams_id != EXTERNAL:
        return f"HT-{chr(65 + ams_id - 128)}"
    return f"AMS-{chr(65 + ams_id)}"


def _unit(ams_id: int, units: list[AmsUnit]) -> None:
    """422 for a unit no printer has: an AMS 0-15, an AMS-HT 128-135, or a unit the
    printer's report (``units``) gives a rack AMS type (`ams_slots.rack_in`)."""
    if not (0 <= ams_id <= 15 or 128 <= ams_id <= 135 or sc.rack_in(units, ams_id)):
        raise sc.invalid(
            f"no printer has AMS {ams_id}: an AMS is 0-15, an AMS-HT 128-135, a rack AMS a"
            " unit its printer reports"
        )


def _name_place(
    filament: FilamentDep, printer: UUID, ams_id: int, label: str | None
) -> tuple[m.Location | None, sc.PlaceProblem | None]:
    try:
        return filament.locations.name_ams_unit(printer, ams_id, label), None
    except NoAmsKindError:
        return None, "no_ams_kind"
    except CatalogRefError:
        return None, "no_printer"


LABEL = (
    " The label is the unit's place name: the place is made if missing. 200 all"
    " the same when it could not be named: `place_problem` `no_ams_kind` says no location"
    " kind is marked AMS, `no_printer` that the printer was deleted meanwhile. 422 for a"
    " unit no printer has." + OWNED
)


@router.put(
    "/{printer_id}/ams/{ams_id}/label",
    response_model=sc.AmsLabelSaved,
    summary="Label an AMS unit",
    description="Names ScadBuddy's place of the unit." + LABEL,
)
async def set_printer_ams_label(
    printers: PrintersDep,
    filament: FilamentDep,
    printer_id: str,
    ams_id: AmsId,
    body: sc.AmsLabelBody,
) -> sc.AmsLabelSaved:
    owner = await _owner(printers, printer_id)
    _unit(ams_id, await _reported_units(printers, printer_id, ams_id))
    place, problem = await asyncio.to_thread(_name_place, filament, owner, ams_id, body.label)
    return sc.AmsLabelSaved(ams_id=ams_id, label=body.label, place=place, place_problem=problem)


@router.delete(
    "/{printer_id}/ams/{ams_id}/label",
    response_model=sc.AmsLabelSaved,
    summary="Clear an AMS unit's label",
    description="Names ScadBuddy's place of the unit `<printer> <unit>` again." + LABEL,
)
async def clear_printer_ams_label(
    printers: PrintersDep,
    filament: FilamentDep,
    printer_id: str,
    ams_id: AmsId,
) -> sc.AmsLabelSaved:
    owner = await _owner(printers, printer_id)
    _unit(ams_id, await _reported_units(printers, printer_id, ams_id))
    place, problem = await asyncio.to_thread(_name_place, filament, owner, ams_id, None)
    return sc.AmsLabelSaved(ams_id=ams_id, label=None, place=place, place_problem=problem)
