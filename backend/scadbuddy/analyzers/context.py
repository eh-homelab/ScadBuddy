"""What an analyzer sees: the print dialog's request and everything read to judge it.

The base is the request ``POST /print/outputs/{id}/run`` takes since the spool-first
flow (#335, spec 2026-09-27 §2/§4): the printer, one spool per plate slot, and the
choices (nozzles, quality tier or process, plate type, per-slot preset overrides) the
resolver derives every Bambu preset from. There is no pipeline any more. Every input
is read with calls ScadBuddy already makes; one that cannot be read is recorded in
:attr:`AnalysisContext.unavailable` with the reason, and the analyzers that need it
are skipped, saying why, rather than guessing.
"""

from __future__ import annotations

import hashlib
import json
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Annotated, Any, Literal

from pydantic import BaseModel, Field, model_validator

from scadbuddy.analyzers.model import ScopeRef
from scadbuddy.bambuddy.filaments import (
    MAX_PLATES,
    ChoicesFor,
    FilamentOptions,
    FilamentPlan,
    fold_plates,
)
from scadbuddy.bambuddy.models import Printer, ProcessValue
from scadbuddy.bambuddy.options import PrintOptions
from scadbuddy.bambuddy.prime_tower_choice import PrimeTowerChoice
from scadbuddy.bambuddy.process_overrides import (
    ProcessOverrides,
    joined_text,
    normalised_overrides,
)
from scadbuddy.bambuddy.resolver import (
    PrintChoices,
    printer_preset_name,
    resolver_model,
    tiers_for,
)
from scadbuddy.bambuddy.supports import SupportsChoice
from scadbuddy.library.catalogue import PrintSequence
from scadbuddy.library.outputs import OutputMeta
from scadbuddy.render.geometry import GeometryAnalysis
from scadbuddy.render.plate import PlateGeometry
from scadbuddy.render.read_budget import ReadBudgetOverride
from scadbuddy.render.repair import FileSkip
from scadbuddy.render.schema import ParamValue

#: The inputs an analyzer can declare it needs.
InputName = Literal["output", "geometry", "plate", "printer", "choices", "filaments", "inventory"]
INPUT_NAMES: tuple[InputName, ...] = (
    "output",
    "geometry",
    "plate",
    "printer",
    "choices",
    "filaments",
    "inventory",
)

#: Which mesh the geometry checks judged (#10191, `analyzers/repaired.py`): the file
#: ``as_found``; the copy the print's "Repair the mesh" slices (``repaired``, also for
#: a file in which the repair found nothing to change); the file as found, because the
#: repair the request asks for did not run on it (``not_repaired``, #10218; the
#: report's ``mesh_skipped`` says why); no mesh, while that repair runs
#: (``repair_pending``); or no mesh, for a repaired file too large to keep
#: (``repair_unread``).
MeshJudged = Literal["as_found", "repaired", "not_repaired", "repair_pending", "repair_unread"]

#: What ``boost::trim`` takes off in the C locale (``std::isspace``).
_C_SPACE = " \t\n\v\f\r"


def bambu_bool(text: str) -> bool:
    """A single bool option's value as Bambu Studio's CLI reads it from a settings file, at
    the Dockerfile's ``BAMBU_STUDIO_VERSION``: exactly ``"1"`` or ``"0"``
    (``ConfigOptionBool::deserialize``, ``src/libslic3r/Config.hpp``); any other value is
    substituted under the CLI's ``ForwardCompatibilitySubstitutionRule::Enable``
    (``ConfigBase::set_deserialize_raw``, ``src/libslic3r/Config.cpp``) by
    ``ConfigHelpers::enum_looks_like_true_value``: trimmed, ``"enabled"`` or ``"on"`` in any
    case is on, anything else off. Read at
    https://github.com/bambulab/BambuStudio/tree/v02.09.02.62/src/libslic3r."""
    if text in ("1", "0"):
        return text == "1"
    trimmed = text.strip(_C_SPACE)
    return trimmed.isascii() and trimmed.lower() in ("enabled", "on")


class AnalysisRequest(BaseModel):
    """The base print request, as ``POST /print/outputs/{id}/run`` takes it (#335).

    Every field means what it means on
    :class:`~scadbuddy.bambuddy.print_run.PrintRunRequest`, but the plan and the
    choices are optional here: an analysis can run before the dialog has them.
    ``printer_id`` omitted is the model's remembered printer, then the configured one,
    then the first active one, as the dialog's choices route picks it; ``choices``
    omitted is what the dialog reopens with for this model (its remembered nozzles,
    tier and process, on the plate remembered for that printer). With neither, the
    analyzers that need choices say so.
    """

    printer_id: int | None = None
    #: The registry printer the dialog is for, by its id, as ``printer`` on the run and
    #: the dialog's reads. When a run on it would be native (`dialog_route`), its printer,
    #: trays and spools are read from the registry, its report and the SB spools in its
    #: trays (`filament/inventory.py`), with no Bambuddy call (#3818 tier A, #4629, #6262).
    printer: str | None = None
    filament_plan: FilamentPlan | None = None
    choices: PrintChoices | None = None
    plate_id: int = Field(default=1, ge=1)
    #: An all-plates print (#83): the filament checks read every plate's usage, summed
    #: per slot as the print dialog's filament step does. The mesh checks still read
    #: ``plate_id``.
    all_plates: bool = False
    #: Several plates' print (#3652): the filament checks read those plates' usage, as
    #: ``all_plates`` reads every plate's. The mesh checks still read ``plate_id``. One
    #: plate here becomes ``plate_id`` (``one_plate_folded``), as on a print run.
    plate_ids: list[Annotated[int, Field(ge=1)]] | None = Field(
        default=None, min_length=1, max_length=MAX_PLATES
    )
    copies: int | None = Field(default=None, ge=1, le=1000)
    options: PrintOptions = Field(default_factory=PrintOptions)
    #: The path the print will take (#5352, `PrintRunRequest.path`): ``bambuddy`` reads
    #: the printer, trays and spools through Bambuddy, as that run does.
    path: Literal["bambuddy", "native"] | None = None
    #: The print's prime tower (#3628, `PrintRunRequest.prime_tower`). Plate fit keeps
    #: room for a tower over a file that states it off (#3770) only when this turns it on,
    #: as the send does. Omitted leaves the tower to the file.
    prime_tower: PrimeTowerChoice | None = None
    #: The print's ``print_sequence`` (`PrintRunRequest.print_sequence`), which decides
    #: with the next whether the slice compacts the tower ("No sparse layers",
    #: `prime_tower.slice_no_sparse`), as plate fit judges it.
    print_sequence: PrintSequence | None = None
    #: The print's supports (`PrintRunRequest.supports`, #1899) and its process settings
    #: (`PrintRunRequest.process_overrides`, #2998). SB1003 reads whether they turn
    #: supports on (`supports_asked`).
    supports: SupportsChoice | None = None
    process_overrides: ProcessOverrides | None = None
    #: The print's "Repair the mesh" (#10166, `PrintRunRequest.repair_mesh`). On, the
    #: mesh checks judge the repaired copy the print slices (#10191,
    #: `analyzers/repaired.py`); omitted is off.
    repair_mesh: bool | None = None
    #: "Use the file's settings" (#11654, `PrintRunRequest.file_settings`): on, a library
    #: file's own process settings (`AnalysisContext.file_process`) are the print's too.
    #: Omitted is on.
    file_settings: bool | None = None
    #: The source these choices were made for (#10312, `PrintRunRequest.choices_for`).
    #: `POST /analyzers/run` refuses a request made for another output or library file
    #: than its target. Omitted is not checked.
    choices_for: ChoicesFor | None = None
    #: What reading a library file's 3MF for the mesh checks may spend (#2087), each
    #: omitted budget the setting's; none past its ceiling.
    read_budget: ReadBudgetOverride | None = None

    def overrides(self) -> dict[str, ProcessValue]:
        """``process_overrides`` as the run takes them (`PrintRunRequest.overrides`)."""
        return normalised_overrides(self.process_overrides) or {}

    def supports_asked(self) -> bool | None:
        """Whether the print turns supports on or off: an ``enable_support`` process
        override wins over the ``supports`` choice, as the run sends them
        (``bambuddy/process_overrides.py``). ``None`` leaves it to the template and the
        process preset. The override is read as the slicer reads it (`bambu_bool`)."""
        value = self.overrides().get("enable_support")
        if value is not None:
            return bambu_bool(joined_text(value))
        return None if self.supports is None else self.supports.enabled

    @model_validator(mode="after")
    def _one_plate_is_plate_id(self) -> AnalysisRequest:
        # As `PrintRunRequest` folds it (#3768 review), so the mesh checks read the plate
        # that prints.
        fold_plates(self)
        return self


class FilamentSlot(BaseModel):
    """One plate slot's spool, as the plan chose it and the inventory describes it."""

    slot_id: int
    spool_id: int
    material: str | None = None
    subtype: str | None = None
    brand: str | None = None
    #: The slicer preset the spool names (``slicer_filament_name``).
    preset_name: str | None = None


class BaseSlot(BaseModel):
    slot_id: int
    spool_id: int | None = None
    #: What the resolver slices this slot with, as far as it can be named without the
    #: catalogue: an Advanced override's ``source:id``, else the spool's own preset.
    preset: str | None = None


class BaseProfile(BaseModel):
    """What the diffs are against: the presets the resolver derives from the choices.

    Names follow the resolver's own derivation (``resolver.tiers_for``
    and ``printer_preset_name``), so they are the presets a run would slice with.
    """

    printer_id: int | None = None
    printer_model: str | None = None
    #: ``request`` when the caller sent the choices, ``remembered`` when they are
    #: what the dialog reopens with for this model, ``None`` when there are none.
    choices_origin: Literal["request", "remembered"] | None = None
    nozzle_sizes: list[str] = Field(default_factory=list)
    high_flow: bool = False
    printer_preset_name: str | None = None
    process_preset_name: str | None = None
    bed_type: str | None = None
    plate_id: int = 1
    #: The print's plates when it is not ``plate_id`` alone (#3652): ``None`` for that
    #: plate, the chosen plates in plate order, or ``"all"`` for every plate.
    plates: list[int] | Literal["all"] | None = None
    plate_model: str | None = None
    slots: list[BaseSlot] = Field(default_factory=list)
    copies: int = 1

    def identity(self) -> dict[str, Any]:
        """What a diff is judged against: moving any of it makes a preview stale. The
        plate set is in it only when the print is more than ``plate_id``, so a one-plate
        print's identity is what it was before plate sets existed."""
        identity: dict[str, Any] = {
            "printer": self.printer_id,
            "printer_preset": self.printer_preset_name,
            "process_preset": self.process_preset_name,
            "bed_type": self.bed_type,
            "plate": self.plate_id,
            "slots": [(slot.slot_id, slot.spool_id, slot.preset) for slot in self.slots],
        }
        if self.plates is not None:
            identity["plates"] = self.plates
        return identity


def _plates(request: AnalysisRequest) -> list[int] | Literal["all"] | None:
    if request.all_plates:
        return "all"
    chosen = sorted(set(request.plate_ids or [request.plate_id]))
    return None if chosen == [request.plate_id] else chosen


def base_profile(
    request: AnalysisRequest,
    choices: PrintChoices | None,
    printer: Printer | None,
    filaments: list[FilamentSlot],
    plate: PlateGeometry | None,
) -> BaseProfile:
    sizes: list[str] = [str(nozzle.size) for nozzle in choices.nozzles] if choices else []
    model = resolver_model(printer.model if printer is not None else None)
    process = None
    if choices is not None:
        tiers = tiers_for(model).get(sizes[0], {})
        process = choices.process_name or tiers.get(choices.tier or "standard")
    overrides = choices.filament_overrides if choices else {}
    slots = []
    for slot in filaments:
        ref = overrides.get(slot.slot_id)
        slots.append(
            BaseSlot(
                slot_id=slot.slot_id,
                spool_id=slot.spool_id,
                preset=f"{ref.source}:{ref.id}" if ref is not None else slot.preset_name,
            )
        )
    return BaseProfile(
        printer_id=printer.id if printer else request.printer_id,
        printer_model=printer.model if printer else None,
        nozzle_sizes=sizes,
        high_flow=any(nozzle.flow == "high_flow" for nozzle in choices.nozzles)
        if choices
        else False,
        printer_preset_name=printer_preset_name(choices.nozzles, model) if choices else None,
        process_preset_name=process,
        bed_type=choices.bed_type if choices else None,
        plate_id=request.plate_id,
        plates=_plates(request),
        plate_model=plate.model if plate else None,
        slots=slots,
        copies=request.copies or request.options.quantity or 1,
    )


@dataclass
class AnalysisContext:
    #: The template; ``None`` for a library file's print (``library_file_id``).
    slug: str | None
    params: dict[str, ParamValue]
    request: AnalysisRequest
    output: OutputMeta | None = None
    #: The Bambuddy library file judged, when that is the print's subject (#1753).
    library_file_id: int | None = None
    #: The output's ``model.3mf`` on disk, for checks that read the file itself.
    model_3mf: Path | None = None
    geometry: GeometryAnalysis | None = None
    #: Which mesh ``geometry`` and ``model_3mf`` are (`analyzers/repaired.py`).
    mesh: MeshJudged = "as_found"
    #: The mesh is still measured (#10194, `analyzers/gather.py` `GEOMETRY_PENDING`):
    #: ``geometry`` is not there yet.
    geometry_pending: bool = False
    #: A multi-plate file is still laid out for plate fit (#10293): plate fit is in
    #: ``skipped``, the layout runs on, and a later run reads its answer.
    plate_fit_pending: bool = False
    #: Why the repair did not run on the file, for a ``not_repaired`` mesh
    #: (`render/repair.py` `RepairReport.skipped`).
    mesh_skipped: FileSkip | None = None
    plate: PlateGeometry | None = None
    printer: Printer | None = None
    filaments: list[FilamentSlot] = field(default_factory=list)
    #: The filament step's own payload (inventory joined to assignments), when the
    #: output already has a Bambuddy library file to read the plate's slots from.
    filament_options: FilamentOptions | None = None
    #: The nozzles, quality and plate the presets are derived from: the request's, else
    #: the ones the dialog reopens with for this model (``choices_origin`` says which).
    choices: PrintChoices | None = None
    choices_origin: Literal["request", "remembered"] = "request"
    unavailable: dict[InputName, str] = field(default_factory=dict)
    #: The template's ``print_settings`` as the print run reads them
    #: (`OutputSource.print_settings`); none for a library file or a model.json that
    #: refuses them.
    print_settings: dict[str, ProcessValue] = field(default_factory=dict)
    #: The process settings a library file's author changed (#11654,
    #: `file_settings.AuthorChanges.settings`); none for an output, or for a file whose
    #: slots ScadBuddy cannot read.
    file_process: dict[str, ProcessValue] = field(default_factory=dict)
    base: BaseProfile = field(default_factory=BaseProfile)

    def supports_asked(self) -> bool | None:
        """`AnalysisRequest.supports_asked`, else what the file's author chose, which the
        print takes on every printer and nozzle (`file_settings.fit`)."""
        asked = self.request.supports_asked()
        value = self.file_process.get("enable_support")
        if asked is not None or value is None or self.request.file_settings is False:
            return asked
        return bambu_bool(joined_text(value))

    def has(self, name: InputName) -> bool:
        return name not in self.unavailable and getattr(self, _ATTRIBUTE[name]) not in (None, [])

    @property
    def bed_type(self) -> str | None:
        return self.choices.bed_type if self.choices else None

    @property
    def copies(self) -> int:
        return self.base.copies

    @property
    def subject(self) -> str:
        """What a decision or a preview is about: the output, the library file, else the
        configuration."""
        if self.output is not None:
            return self.output.id
        if self.library_file_id is not None:
            return library_key(self.library_file_id)
        assert self.slug is not None, "a configuration names its template"
        return configuration_key(self.slug, self.params)

    def scopes(self) -> list[ScopeRef]:
        """Every scope a decision about this print can be stored at, broadest first.

        A material's own key ranks below its material/subtype key, so ``pla/silk``
        beats ``pla``.
        """
        found: list[ScopeRef] = [ScopeRef(kind="global")]
        bare = [key for slot in self.filaments for key in material_keys(slot)[:1]]
        typed = [key for slot in self.filaments for key in material_keys(slot)[1:]]
        for key in dict.fromkeys([*bare, *typed]):
            found.append(ScopeRef(kind="material", key=key))
        model = self.printer.model if self.printer and self.printer.model else None
        if model:
            found.append(ScopeRef(kind="printer", key=f"model:{scope_token(model)}"))
        if self.printer is not None:
            found.append(ScopeRef(kind="printer", key=f"id:{self.printer.id}"))
        if self.slug is not None:
            found.append(ScopeRef(kind="template", key=self.slug))
            if self.output is not None and self.output.model_version:
                found.append(
                    ScopeRef(
                        kind="template_version", key=f"{self.slug}@{self.output.model_version}"
                    )
                )
            found.append(
                ScopeRef(kind="configuration", key=configuration_key(self.slug, self.params))
            )
        if self.output is not None:
            found.append(ScopeRef(kind="print", key=self.output.id))
        elif self.library_file_id is not None:
            # A library file has no template: its own prints are its narrowest scope.
            found.append(ScopeRef(kind="print", key=library_key(self.library_file_id)))
        return found

    def scopes_for(self, slots: list[int]) -> list[ScopeRef]:
        """:meth:`scopes` for a finding about ``slots`` (every slot when empty): a
        material scope applies only when one of those slots is that material."""
        concerned = [slot for slot in self.filaments if not slots or slot.slot_id in slots]
        allowed = {key for slot in concerned for key in material_keys(slot)}
        return [
            scope for scope in self.scopes() if scope.kind != "material" or scope.key in allowed
        ]


_ATTRIBUTE: dict[InputName, str] = {
    "output": "output",
    "geometry": "geometry",
    "plate": "plate",
    "printer": "printer",
    "choices": "choices",
    "filaments": "filaments",
    "inventory": "filament_options",
}


def library_key(file_id: int) -> str:
    """``library:<file id>``: a library file's prints, as its print subject keys them."""
    return f"library:{file_id}"


def configuration_key(slug: str, params: dict[str, ParamValue]) -> str:
    """``<slug>#<hash>``: one parameter set of one template, whatever order it came in."""
    canonical = json.dumps(params, sort_keys=True, separators=(",", ":"), default=str)
    return f"{slug}#{hashlib.sha256(canonical.encode('utf-8')).hexdigest()[:16]}"


_UNSAFE = re.compile(r"[^a-z0-9 +._-]+")


def scope_token(raw: str) -> str:
    """``raw`` spelled so a scope key accepts it: lower case, anything else a ``-``."""
    token = _UNSAFE.sub("-", raw.strip().lower()).strip(" +._-")
    return token or "unknown"


def material_keys(slot: FilamentSlot) -> list[str]:
    """``pla`` then ``pla/silk`` for a slot, in the form the material scope takes."""
    if not slot.material:
        return []
    material = scope_token(slot.material)
    subtype = scope_token(slot.subtype) if slot.subtype and slot.subtype.strip() else None
    return [material, f"{material}/{subtype}"] if subtype else [material]
