"""Spool-first printing (spec 2026-09-27 §4): choices in, every slicer preset out.

A pure function. Callers read Bambuddy (catalogue, spools, per-spool presets) and pass
it in, so nothing here makes a network call and every rule is tested from recordings.

Presets are matched by **name and compatible printer**, never by id: the cloud tier
spells an id ``GP243`` and the standard tier spells the same preset by its name, and
either tier may be the only one present (Bambu Cloud logged out).

The spec's original plan of a ScadBuddy-authored printer preset was dropped (spec
2026-09-27 §4.1, after §5's live tests): Bambuddy rejects every ``source: "local"``
printer preset with 400 "The selected printer is not compatible with the process
preset in the 3mf." So ScadBuddy never invents its own printer preset for High Flow or mixed
nozzle sizes — it always names Bambu's own preset for ``nozzles[0].size`` and refuses
mixed sizes outright rather than offering an override. High Flow needs no preset: the
print run states each side's flow in the 3MF, as Bambu Studio does (#484,
:func:`scadbuddy.bambuddy.extruders.slicer_volume_types`).
"""

from __future__ import annotations

import logging
import re
from collections.abc import Mapping, Sequence
from typing import TYPE_CHECKING, Literal

from pydantic import BaseModel, Field

from scadbuddy.bambuddy.catalogue import Catalogue, PresetChoice
from scadbuddy.bambuddy.filaments import (
    FilamentOptions,
    FilamentPlan,
    FilamentWarning,
    SpoolOption,
    normalise_colour,
    spool_label,
)
from scadbuddy.bambuddy.filaments3mf import model_key
from scadbuddy.bambuddy.models import (
    FlowType,
    NozzleChoice,
    NozzleSize,
    PresetRef,
    Tier,
)
from scadbuddy.slicing.own_presets import sb_id

if TYPE_CHECKING:
    from scadbuddy.filament.models import EffectivePreset

logger = logging.getLogger(__name__)

#: The nozzle types moved to ``models`` so the settings store can remember them; they
#: are re-exported here, where every caller already imports them from.
__all__ = [
    "DEFAULT_BED",
    "ONE_EXTRUDER_MODELS",
    "PRINTER_MODEL",
    "PRINTER_MODELS",
    "TIERS",
    "FlowType",
    "NozzleChoice",
    "NozzleSize",
    "PrintChoices",
    "Resolved",
    "Tier",
    "choice_errors",
    "has_one_extruder",
    "printer_preset_name",
    "resolve",
    "resolver_model",
    "tiers_for",
]

#: The model a view with no printer, or with one of another model, is drawn for.
PRINTER_MODEL = "H2C"
#: The models whose presets the resolver chooses (`resolver_model`). Bambu Studio ships
#: every process of `TIERS` for each, under the same name but for the model
#: (``0.20mm Standard @BBL H2C``, ``0.20mm Standard @BBL H3C``), at v02.09.02.62:
#: https://github.com/bambulab/BambuStudio/tree/v02.09.02.62/resources/profiles/BBL/process
#: A run on any other model is refused (`print_run._require_model`).
PRINTER_MODELS = (PRINTER_MODEL, "H3C")
#: Those with one extruder: the H3C's hotends all sit on one rack (its machine presets'
#: ``extruder_max_nozzle_count`` is ["9"], the H2C's ["1", "6"], same tree).
ONE_EXTRUDER_MODELS = frozenset({"H3C"})
DEFAULT_BED = "Textured PEI Plate"

#: Spec §4.2, by the H2C's names; `tiers_for` gives another model's. Bambu's own default
#: for a size is Standard on 0.2/0.4 and Draft on 0.6/0.8, where it is already the
#: thickest profile Bambu ships.
TIERS: dict[str, dict[str, str]] = {
    "0.2": {
        "fine": "0.08mm High Quality @BBL H2C 0.2 nozzle",
        "standard": "0.10mm Standard @BBL H2C 0.2 nozzle",
        "draft": "0.12mm Balanced Quality @BBL H2C 0.2 nozzle",
    },
    "0.4": {
        "fine": "0.12mm High Quality @BBL H2C",
        "standard": "0.20mm Standard @BBL H2C",
        "draft": "0.24mm Standard @BBL H2C",
    },
    "0.6": {
        "fine": "0.18mm Balanced Quality @BBL H2C 0.6 nozzle",
        "standard": "0.24mm Balanced Quality @BBL H2C 0.6 nozzle",
        "draft": "0.30mm Standard @BBL H2C 0.6 nozzle",
    },
    "0.8": {
        "fine": "0.24mm Balanced Quality @BBL H2C 0.8 nozzle",
        "standard": "0.32mm Balanced Quality @BBL H2C 0.8 nozzle",
        "draft": "0.40mm Standard @BBL H2C 0.8 nozzle",
    },
}


def resolver_model(model: str | None) -> str:
    """The one of `PRINTER_MODELS` a printer's reported ``model`` is ("Bambu Lab H3C" is
    the H3C), else `PRINTER_MODEL`: a run on another model is refused before anything is
    resolved, and what is only shown is drawn for the H2C."""
    key = model_key(model)
    return key if key in PRINTER_MODELS else PRINTER_MODEL


def has_one_extruder(model: str | None) -> bool:
    """Whether a printer's reported ``model`` is one of `ONE_EXTRUDER_MODELS`."""
    return resolver_model(model) in ONE_EXTRUDER_MODELS


def tiers_for(model: str) -> dict[str, dict[str, str]]:
    """`TIERS` for ``model``, one of `PRINTER_MODELS`."""
    return {
        size: {
            tier: name.replace(f"@BBL {PRINTER_MODEL}", f"@BBL {model}")
            for tier, name in names.items()
        }
        for size, names in TIERS.items()
    }


#: Source order when the same preset is in several tiers: the cloud id is what
#: Bambuddy's own pipelines and the filament intake use.
_SOURCE_ORDER = {"cloud": 0, "local": 1, "standard": 2, "orca_cloud": 3}


class PrintChoices(BaseModel):
    #: The left side first and the right second, as the dialog's nozzle step lists them;
    #: one entry is both sides'. The flow each side is sliced for is read in this order
    #: (``extruders._flows``, #484), so it must not change.
    nozzles: list[NozzleChoice] = Field(min_length=1, max_length=2)
    tier: Tier | None = "standard"
    #: A process by name, or a ScadBuddy process preset by its ``sb-<id>`` ref (applied
    #: only on the native slicer, ``_resolve_choices``).
    process_name: str | None = None
    bed_type: str = Field(default=DEFAULT_BED, max_length=64)
    filament_overrides: dict[int, PresetRef] = Field(default_factory=dict)
    #: Advanced (#2166): a slot printed on the side chosen by hand, "L" or "R", in place
    #: of the side ScadBuddy plans for it (``nozzle_plan``). A slot not named is planned.
    sides: dict[int, Literal["L", "R"]] = Field(default_factory=dict)


class Resolved(BaseModel):
    printer_preset_name: str
    printer_preset: PresetRef | None = None
    process_preset: PresetRef | None = None
    filament_presets: list[PresetRef] = Field(default_factory=list)
    filament_colours: list[str] = Field(default_factory=list)
    bed_type: str = DEFAULT_BED
    warnings: list[FilamentWarning] = Field(default_factory=list)
    errors: list[FilamentWarning] = Field(default_factory=list)


def bambu_printer(size: str, model: str = PRINTER_MODEL) -> str:
    """Bambu's printer preset for ``model``, one of `PRINTER_MODELS`, and nozzle ``size``."""
    return f"Bambu Lab {model} {size} nozzle"


def printer_preset_name(nozzles: list[NozzleChoice], model: str = PRINTER_MODEL) -> str:
    """Bambu's own printer preset for ``model`` and ``nozzles[0]``'s size.

    Spec §4.1: Bambuddy 400s on any ``source: "local"`` printer preset, so there is
    no ScadBuddy-authored name for High Flow or mixed sizes — every flow combination
    resolves to the same Bambu preset name (the flow goes in the 3MF, #484), and
    ``resolve`` is what adds the ``mixed-sizes`` error.
    """
    return bambu_printer(nozzles[0].size, model)


def _best(rows: list[PresetChoice]) -> PresetRef | None:
    if not rows:
        return None
    return min(rows, key=lambda row: _SOURCE_ORDER.get(row.ref.source, 9)).ref


def _named(rows: list[PresetChoice], name: str, printer: str | None = None) -> PresetRef | None:
    return _best(
        [
            row
            for row in rows
            if row.name == name and (printer is None or printer in row.compatible_printers)
        ]
    )


def _own_process(catalogue: Catalogue, ref: str, printer: str) -> PresetRef | None:
    """The ScadBuddy process preset ``ref`` (``sb-<id>``) when the catalogue holds it
    for ``printer``."""
    wanted = PresetRef(source="local", id=ref)
    return next(
        (
            row.ref
            for row in catalogue.process
            if row.ref == wanted and printer in row.compatible_printers
        ),
        None,
    )


def _fits(rows: list[PresetChoice], prefix: str, printer: str) -> PresetRef | None:
    """The preset whose name is ``prefix`` or ``prefix + " <size> nozzle"`` and which
    declares ``printer`` — Bambu names its 0.4 (or 0.6/0.8) profile without a suffix."""
    return _best(
        [
            row
            for row in rows
            if (row.name == prefix or row.name.startswith(f"{prefix} "))
            and printer in row.compatible_printers
        ]
    )


def _is_local_id(preset_id: str) -> bool:
    """A Bambuddy local preset id: ASCII digits only, never a name in the image."""
    return re.fullmatch(r"[0-9]+", preset_id) is not None


def by_filament_id(rows: list[PresetChoice], filament_id: str, printer: str) -> PresetRef | None:
    """The preset whose ``filament_id`` is a tray's ``tray_info_idx`` and which declares
    ``printer``: one per printer and nozzle in the BBL tree (``slicing/catalogue.py``).
    Only the image's catalogue carries ``filament_id``; Bambuddy's rows never match."""
    return _best(
        [
            row
            for row in rows
            if row.filament_id == filament_id and printer in row.compatible_printers
        ]
    )


def _own_preset(
    spool_presets: Mapping[int, Sequence[EffectivePreset]],
    option: SpoolOption,
    size: str,
    model: str,
) -> EffectivePreset | None:
    """The preset ``option``'s SB spool names for exactly ``model`` and this nozzle size
    (`filament.presets.preset_for`), by its number (#6262 F1; every option with an SB
    spool has one, a tray's and a Bambuddy-path row's alike), or ``None``."""
    # Here, not at the top: `filament.presets` reads this module's `PRINTER_MODEL`.
    from scadbuddy.filament.presets import preset_for

    if option.sb_number is None:
        return None
    return preset_for(spool_presets.get(option.sb_number, ()), model, size)


def _type_preset(rows: Sequence[EffectivePreset], size: str, model: str) -> EffectivePreset | None:
    """A filament type's preset for exactly ``model`` and this nozzle size
    (`filament.presets.preset_for`, #6574), or ``None``."""
    # Here, not at the top: `filament.presets` reads this module's `PRINTER_MODEL`.
    from scadbuddy.filament.presets import preset_for

    return preset_for(rows, model, size)


#: What a ref the image's catalogue does not hold is, by its source (#3818 D5): a
#: standard one is Bambu Studio's, from a version this image does not ship.
_NOT_NATIVE: dict[str, str] = {
    "standard": "not one of Bambu Studio's own presets in this version",
    "cloud": "a Bambu Cloud user preset",
    "local": (
        "a Bambuddy local preset, which ScadBuddy no longer reads: import Bambuddy's presets"
        " (Settings, Bambuddy, Imports) and choose the imported one"
    ),
    "orca_cloud": "an OrcaSlicer cloud preset",
}


def _override_problem(
    ref: PresetRef, rows: list[PresetChoice], printer: str, size: str, owner: str = "Bambuddy"
) -> str | None:
    """Why an Advanced override cannot slice, or ``None`` when it can. An empty
    ``compatible_printers`` declares no restriction (see :class:`PresetChoice`)."""
    matches = [row for row in rows if row.ref == ref]
    if not matches:
        return f"isn't one {owner} has any more"
    if not any(
        not row.compatible_printers or printer in row.compatible_printers for row in matches
    ):
        return f"doesn't fit a {size} mm nozzle"
    return None


class _ChoiceResult(BaseModel):
    printer_preset_name: str
    printer_preset: PresetRef | None = None
    process_preset: PresetRef | None = None
    warnings: list[FilamentWarning] = Field(default_factory=list)
    errors: list[FilamentWarning] = Field(default_factory=list)


def _resolve_choices(choices: PrintChoices, catalogue: Catalogue, model: str) -> _ChoiceResult:
    """Everything the choices decide on their own for a printer of ``model``, without any
    plate's slots: the nozzle sizes, the printer preset and the process preset."""
    warnings: list[FilamentWarning] = []
    errors: list[FilamentWarning] = []
    sizes = {nozzle.size for nozzle in choices.nozzles}
    size = choices.nozzles[0].size
    if len(sizes) > 1:
        # Bambu Studio v02.09.02.62 slices mixed nozzle sizes on the H3C and H2D only; the
        # H2C is to follow (release notes,
        # https://github.com/bambulab/BambuStudio/releases/tag/v02.09.02.62). Keep this
        # refusal until a release names the H2C (#8325). The H3C is refused too: Studio
        # takes a size per filament there (``filament_diameter_map``), not one per side,
        # which `PrintChoices.nozzles` cannot say.
        errors.append(
            FilamentWarning(
                kind="mixed-sizes",
                message="The two nozzles are different sizes. "
                f"{catalogue.slicer} can't slice mixed nozzle sizes yet.",
            )
        )
    if len({nozzle.flow for nozzle in choices.nozzles}) > 1:
        # Print #355 stalled on the H2C with the left High Flow and the right Standard,
        # which the owner rules undefined on this printer (#4272).
        errors.append(
            FilamentWarning(
                kind="mixed-flows",
                message="One nozzle is High Flow and the other Standard. A print can't "
                "mix High Flow and Standard: choose one flow for both.",
            )
        )

    name = printer_preset_name(choices.nozzles, model)
    printer_ref = _named(catalogue.printer, name)
    if printer_ref is None:
        errors.append(
            FilamentWarning(
                kind="no-preset",
                message=f"{catalogue.owner} has no printer preset {name!r}.",
            )
        )

    printer = bambu_printer(size, model)
    process_name = choices.process_name or tiers_for(model)[size][choices.tier or "standard"]
    if sb_id(process_name) is not None:
        process_ref = (
            _own_process(catalogue, process_name, printer) if catalogue.is_native else None
        )
        if process_ref is None:
            errors.append(
                FilamentWarning(
                    kind="no-process",
                    message=f"ScadBuddy process preset {process_name} is not one ScadBuddy "
                    f"has for a {size} mm nozzle."
                    if catalogue.is_native
                    else f"ScadBuddy process preset {process_name} is applied only when "
                    "ScadBuddy slices: choose one of Bambuddy's processes.",
                )
            )
    else:
        # A name names a system preset first; a ScadBuddy one only when no system
        # preset has it.
        process_ref = _named(
            [row for row in catalogue.process if sb_id(row.ref.id) is None], process_name, printer
        ) or _named(
            [row for row in catalogue.process if sb_id(row.ref.id) is not None],
            process_name,
            printer,
        )
        if process_ref is None:
            errors.append(
                FilamentWarning(
                    kind="no-process",
                    message=f"{process_name!r} is not a process {catalogue.owner} has for a "
                    f"{size} mm nozzle.{catalogue.native_note}",
                )
            )
    return _ChoiceResult(
        printer_preset_name=name,
        printer_preset=printer_ref,
        process_preset=process_ref,
        warnings=warnings,
        errors=errors,
    )


def process_preset_for(
    choices: PrintChoices, catalogue: Catalogue, model: str = PRINTER_MODEL
) -> PresetRef | None:
    """The process preset the choices resolve to on a printer of ``model``, or ``None``
    (which :func:`resolve` reports as an error)."""
    return _resolve_choices(choices, catalogue, model).process_preset


def choice_errors(
    choices: PrintChoices, catalogue: Catalogue, model: str = PRINTER_MODEL
) -> list[FilamentWarning]:
    """The errors :func:`resolve` would report from the choices alone, before any plate
    is read — so a caller can refuse before uploading anything. Slot errors (no spool,
    no filament preset, an unusable Advanced override) need the plate's slots, which
    only a library file answers, and so are left to :func:`resolve`."""
    return _resolve_choices(choices, catalogue, model).errors


def resolve(
    options: FilamentOptions,
    plan: FilamentPlan,
    choices: PrintChoices,
    catalogue: Catalogue,
    spool_presets: Mapping[int, Sequence[EffectivePreset]],
    *,
    model: str = PRINTER_MODEL,
    slot_presets: Mapping[int, Sequence[EffectivePreset]] | None = None,
    slot_colours: Mapping[int, str] | None = None,
) -> Resolved:
    """Every slicer preset for ``plan`` on ``options``, for a printer of ``model``, one of
    `PRINTER_MODELS` (`resolver_model`). ``spool_presets`` are each chosen
    spool's effective presets (#6262 F1, `filament.presets.effective_presets`), keyed by
    its SB number (``sb_number``); only the row of exactly ``model`` and the chosen nozzle
    is used.

    A slot needs a spool, except a slot in ``slot_presets`` (a storefront price's slice,
    #6574): the presets of its filament type, by slot id. Such a slot takes its type's
    preset for ``model`` and the chosen nozzle as a spool takes its own, in the file's own
    colour for the slot, or in its ``slot_colours`` entry, by slot id (a storefront file
    listing's visitor's colour, #6710), as ``#RRGGBB`` (an entry that is not a colour
    leaves the file's). A slot with a spool takes the spool's colour, whatever
    ``slot_colours`` says, and a colour never stands in for a spool. That is how a price
    names a filament that is not loaded. A print still needs a spool for every slot."""
    chosen = _resolve_choices(choices, catalogue, model)
    warnings = list(chosen.warnings)
    errors = list(chosen.errors)
    size = choices.nozzles[0].size
    printer = bambu_printer(size, model)

    by_id = {option.spool_id: option for option in options.spools}
    #: Bambuddy's slice expects a per-AMS-slot array indexed by ``slot_id - 1``, not a
    #: compact list over the slots the plate happens to use (a plate using only slot 2
    #: needs a length-2 array, slot 2's preset at index 1) — mirroring the old
    #: ``slice_filament_presets``.
    width = max((slot.slot_id for slot in options.slots), default=0)
    presets: list[PresetRef | None] = [None] * width
    colours: list[str | None] = [None] * width
    for slot in options.slots:
        idx = slot.slot_id - 1
        spool_id = plan.spool_for(slot.slot_id)
        # Not ``or -1``: a negative id is a tray chosen for itself (#2164).
        option = by_id.get(spool_id) if spool_id is not None else None
        type_presets = (
            slot_presets.get(slot.slot_id) if option is None and slot_presets is not None else None
        )
        # ``#RRGGBB`` only, as the native slicer takes; anything else leaves the file's.
        given = normalise_colour(slot_colours.get(slot.slot_id)) if slot_colours else None
        colours[idx] = (option.colour if option else given or slot.colour) or "#FFFFFF"
        label = spool_label(option) if option is not None else f"Slot {slot.slot_id}'s filament"
        if option is None and type_presets is None:
            # Not a preset problem, so Advanced cannot fix it: the slot needs a spool.
            errors.append(
                FilamentWarning(
                    kind="no-choice",
                    slot_id=slot.slot_id,
                    message=f"Slot {slot.slot_id} has no spool chosen.",
                )
            )
            continue
        ref = choices.filament_overrides.get(slot.slot_id)
        if ref is not None and catalogue.is_native:
            # A native run slices with the image's presets only (#3818 D5): a cloud ref
            # is the preset its setting_id names there, and Bambuddy's own are refused.
            native = catalogue.native_ref(ref, "filament")
            if native is None:
                errors.append(
                    FilamentWarning(
                        kind="no-preset",
                        slot_id=slot.slot_id,
                        message=f"The preset chosen for slot {slot.slot_id} is "
                        f"{_NOT_NATIVE[ref.source]}.{catalogue.native_note}",
                    )
                )
                continue
            ref = native
        if ref is not None:
            # Checked like every other preset (PR #335 review 2): an override left from
            # an earlier nozzle size, or since deleted in Bambuddy, would otherwise only
            # fail as an opaque error from Bambuddy's own slice.
            problem = _override_problem(ref, catalogue.filament, printer, size, catalogue.owner)
            if problem is not None:
                errors.append(
                    FilamentWarning(
                        kind="no-preset",
                        slot_id=slot.slot_id,
                        message=f"The preset chosen for slot {slot.slot_id} {problem}. "
                        "Pick another under Advanced.",
                    )
                )
                continue
        if ref is None:
            # The spool's own preset for this nozzle first (#6262 F1): an SB spool's,
            # a tray's included (its SB spool's, by number), the person's choice.
            own_preset = (
                _own_preset(spool_presets, option, size, model)
                if option is not None
                else _type_preset(type_presets or (), size, model)
            )
            own = [] if own_preset is None else [own_preset.slicer_filament]
            if not catalogue.is_native and own_preset is not None:
                # Bambuddy knows a ScadBuddy preset (#7176) by its mirror's id only.
                own = [ref for ref in [own_preset.for_bambuddy()] if ref]
            if catalogue.is_native:
                # A spool's preset is a preset name, a Bambu Cloud setting_id, a BBL
                # filament_id (as a tray's tray_info_idx is), a ScadBuddy preset's `sb-`
                # ref (#7176), or a Bambuddy local id; native refs are preset names
                # (#4349) or a ScadBuddy preset's own ref.
                mapped = {
                    preset_id: (
                        catalogue.native_ref(PresetRef(source="local", id=preset_id), "filament")
                        if _is_local_id(preset_id) or sb_id(preset_id) is not None
                        else catalogue.native_ref(
                            PresetRef(source="standard", id=preset_id), "filament"
                        )
                        or catalogue.native_ref(PresetRef(source="cloud", id=preset_id), "filament")
                        or by_filament_id(catalogue.filament, preset_id, printer)
                    )
                    for preset_id in own
                }
                bambuddy_local = [
                    preset_id
                    for preset_id, native in mapped.items()
                    if native is None and _is_local_id(preset_id)
                ]
                if bambuddy_local:
                    # A Bambuddy local id no ScadBuddy preset holds (#7244): the native
                    # slicer reads none, so it is said, never replaced by a name.
                    errors.append(
                        FilamentWarning(
                            kind="no-preset",
                            slot_id=slot.slot_id,
                            message=(
                                f"{label}'s preset for a {size} mm nozzle is Bambuddy local"
                                f" preset {bambuddy_local[0]}, which ScadBuddy no longer reads."
                                " Import Bambuddy's presets in Settings (Bambuddy, Imports),"
                                " or pick one under Advanced."
                            ),
                        )
                    )
                    continue
                if any(
                    native is None and sb_id(preset_id) is None
                    for preset_id, native in mapped.items()
                ):
                    # Said, so a slot that falls back to a name is not a mystery.
                    logger.debug(
                        "a spool's own preset is not in the native catalogue",
                        extra={"spool_id": None if option is None else option.spool_id},
                    )
                # Each is a ref the catalogue offers: a ScadBuddy preset's is not a name.
                ref = next((native for native in mapped.values() if native is not None), None)
            else:
                ref = next(
                    (
                        choice.ref
                        for preset_id in own
                        for choice in catalogue.filament
                        if choice.ref.id == preset_id
                    ),
                    None,
                )
            if (
                ref is None
                and option is not None
                and option.spool_id < 0
                and option.slicer_filament
            ):
                # A tray chosen for itself: its tray_info_idx is the BBL preset's
                # filament_id, after its SB spool's own preset (#6262).
                ref = by_filament_id(catalogue.filament, option.slicer_filament, printer)
            # Then a preset by name: the spool's own preset's (an id the catalogue does not
            # hold, such as a pulled Bambuddy spool's BBL filament_id, #6262 Task 7), else
            # the option's.
            for name in (
                own_preset.slicer_filament_name if own_preset is not None else None,
                None if option is None else option.slicer_filament_name,
            ):
                if ref is None and name:
                    ref = _fits(catalogue.filament, f"{name} @BBL {model}", printer)
            if ref is None and option is not None:
                ref = _fits(catalogue.filament, f"Generic {option.material} @BBL {model}", printer)
                if ref is not None:
                    warnings.append(
                        FilamentWarning(
                            kind="no-preset",
                            slot_id=slot.slot_id,
                            message=(
                                f"{spool_label(option)} has no {size} mm preset of its own, so "
                                f"Bambu's Generic {option.material} is used."
                            ),
                        )
                    )
        if ref is None:
            errors.append(
                FilamentWarning(
                    kind="no-preset",
                    slot_id=slot.slot_id,
                    message=(
                        f"{label} has no slicer preset for a {size} mm nozzle. "
                        "Pick one under Advanced."
                    ),
                )
            )
            continue
        presets[idx] = ref

    #: Padding (unused) slots get a printer-compatible preset already resolved for this
    #: plate — the first used slot's, by slot order — mirroring the old code's baseline
    #: fill rather than inventing a preset id Bambuddy cannot look up. When nothing
    #: resolved at all, every used slot already carries a "no-preset" error and the
    #: caller rejects the request before this list is ever sent to Bambuddy.
    pad_ref = next((ref for ref in presets if ref is not None), None)
    filament_presets = (
        [ref if ref is not None else pad_ref for ref in presets] if pad_ref is not None else []
    )
    filament_colours = [colour if colour is not None else "#FFFFFF" for colour in colours]

    return Resolved(
        printer_preset_name=chosen.printer_preset_name,
        printer_preset=chosen.printer_preset,
        process_preset=chosen.process_preset,
        filament_presets=filament_presets,
        filament_colours=filament_colours,
        bed_type=choices.bed_type,
        warnings=warnings,
        errors=errors,
    )
