"""The slicer settings a library 3MF's author changed (#11654), and which of them a print
takes.

A slice loads a process, a printer and one filament preset per slot over the 3MF
(``slicing/presets.py``), and each option of those files replaces the 3MF's own. So a
setting the author changed reaches the slice only when ScadBuddy sends it over the
preset, as a template's ``print_settings`` are sent.

**What the author changed.** Bambu Studio keeps it in the project's
``different_settings_to_system``: a list of the process's changed keys, each filament's
and the printer's, in that order, each joined with ``;`` (``PresetBundle::full_fff_config``,
``src/libslic3r/PresetBundle.cpp`` at v02.09.02.62,
https://github.com/bambulab/BambuStudio/blob/v02.09.02.62/src/libslic3r/PresetBundle.cpp).
The keys differ from the system preset a user preset inherits, too
(``1943-mini-articulated-ankylosaurs-keychain-version.3mf`` in
``test-fixtures/makerworld/``: ``@JIMGA PLA``, whose ``inherits_group`` names ``0.20mm
Standard @BBL A1M``). ScadBuddy never derives a change from a value alone: a file saved
by another Bambu Studio version holds that version's defaults, which nobody changed.
:func:`author_changes` reads them with their values.

**What a print takes** (:func:`fit`), for the printer, nozzle and spools chosen:

- A process setting, unless it was set for other hardware: a speed, an acceleration or a
  jerk needs the file's printer (:func:`_tied_to_printer`) and nozzle size, and a layer
  height or a line width in millimetres needs the file's nozzle size.
- A filament's settings, only on the file's printer and nozzle size, for a slot whose
  chosen spool is of the file's material: a temperature for PLA is wrong for PETG.
- Never the printer's own settings, nor a custom G-code: whoever made the file wrote it
  for their printer. Bambu Studio asks before it opens a project with a changed G-code.

A setting left out is answered with its value and its reason (:class:`LeftOut`), so the
dialog can say so and offer it: the print then sends it as its own
``process_overrides`` or ``filament_settings``, which win over everything here. A
setting of the project's structure (a preset's name, a colour, the plate type, which the
print chooses) is neither taken nor named.

The settings the author put on single objects and parts are in the 3MF's
``model_settings.config``, which the laid-out copy keeps and the slicer reads over the
process. They always apply; :func:`part_changes` reads them per slot so the dialog can
show them.
"""

from __future__ import annotations

import logging
import xml.etree.ElementTree as ET
from collections.abc import Collection, Mapping
from typing import Any, Final, Literal

from pydantic import BaseModel, Field

from scadbuddy.bambuddy.models import ProcessValue
from scadbuddy.bambuddy.process_overrides import (
    MAX_PROCESS_KEY_LENGTH,
    MAX_PROCESS_OVERRIDES_BYTES,
    PART_STRUCTURE_KEYS,
    PROJECT_KEYS,
    is_host_side,
)
from scadbuddy.slicing.part_keys import PART_KEYS

logger = logging.getLogger(__name__)

CHANGES: Final = "different_settings_to_system"

#: Keys the changes may name that are the project's structure or the print's own choice,
#: never a setting to lay over a preset: the presets' names, which variants a list's
#: values are for, the plate type (the dialog's own step) and the tower's place (the
#: layout's).
_STRUCTURE: Final = PROJECT_KEYS | {
    "inherits",
    "inherits_group",
    "name",
    "from",
    "version",
    "print_extruder_id",
    "print_extruder_variant",
    "printer_extruder_id",
    "printer_extruder_variant",
    "filament_extruder_variant",
    "filament_self_index",
    "compatible_printers",
    "compatible_printers_condition",
    "compatible_prints",
    "compatible_prints_condition",
    "print_compatible_printers",
    "curr_bed_type",
    "wipe_tower_x",
    "wipe_tower_y",
}
#: Filament keys that say which spool the author had, not how it prints.
_THE_SPOOL: Final = frozenset(
    {
        "default_filament_colour",
        "filament_colour_type",
        "filament_cost",
        "filament_ids",
        "filament_multi_colour",
        "filament_notes",
        "filament_type",
        "filament_vendor",
    }
)
#: What a setting of the process's motion ends with.
_MOTION: Final = ("_speed", "_acceleration", "_jerk")
#: The heights a nozzle's size bounds, beside every ``*line_width``.
_HEIGHTS: Final = frozenset({"layer_height", "initial_layer_print_height"})

Scope = Literal["process", "filament", "printer"]
Reason = Literal["host", "printer", "nozzle", "material", "gcode", "slicer"]


class FilamentChanges(BaseModel):
    """One filament of the file, and what its author changed in its preset."""

    #: Its ``filament_type`` ("PLA").
    material: str = ""
    settings: dict[str, ProcessValue] = Field(default_factory=dict)


class PartChanges(BaseModel):
    """The settings the file states on the printed parts of one slot, or their objects."""

    #: The ones every part of the slot has with the same value.
    settings: dict[str, str] = Field(default_factory=dict)
    #: The keys only some of the parts have, or with different values.
    mixed: list[str] = Field(default_factory=list)


class AuthorChanges(BaseModel):
    """What a project's author changed, read from the file alone (:func:`author_changes`)."""

    #: ``printer_model`` ("Bambu Lab H2C") and the first ``nozzle_diameter`` ("0.4").
    printer_model: str | None = None
    nozzle: str | None = None
    #: The process preset the project was saved with, and the system preset a user's one
    #: inherits (``inherits_group``'s first entry).
    process: str | None = None
    process_parent: str | None = None
    settings: dict[str, ProcessValue] = Field(default_factory=dict)
    #: The keys of ``settings`` the file states as a list, one value per extruder variant:
    #: one whose values are all the same is a single value in ``settings`` (:func:`_same`).
    #: A list is enough to tell, whatever its length: a printer of one extruder states one
    #: value. The process options Bambu Studio writes as a list are its
    #: ``print_options_with_variant`` (``src/libslic3r/PrintConfig.cpp``), and
    #: ``compatible_printers``, which :func:`author_changes` does not read (:data:`_STRUCTURE`),
    #: and ``post_process``, which :func:`fit` leaves out (`process_overrides.HOST_SIDE_KEYS`)
    #: (compared with ``s_Preset_print_options``, ``src/libslic3r/Preset.cpp``, at
    #: v02.09.02.65, #11734).
    per_variant: list[str] = Field(default_factory=list)
    #: Every filament, by slot from 1.
    filaments: dict[int, FilamentChanges] = Field(default_factory=dict)
    printer_settings: dict[str, ProcessValue] = Field(default_factory=dict)
    #: The settings on the parts of each slot (:func:`part_changes`).
    parts: dict[int, PartChanges] = Field(default_factory=dict)


class LeftOut(BaseModel):
    """A setting the author changed that the print does not take."""

    scope: Scope
    #: The filament slot, from 1, for ``scope`` ``filament``.
    slot: int | None = None
    key: str
    value: ProcessValue
    reason: Reason


class FileSettings(BaseModel):
    """What a print takes of the file's changed settings (:func:`fit`)."""

    #: The print's "Use the file's settings". Off, nothing is taken: ``process`` and
    #: ``filaments`` are what it would take.
    applied: bool = True
    printer_model: str | None = None
    nozzle: str | None = None
    process_name: str | None = None
    process: dict[str, ProcessValue] = Field(default_factory=dict)
    #: The keys of ``process`` Bambu Studio also takes per part (``PART_KEYS``): each
    #: part prints with the value unless the part has its own.
    per_part: list[str] = Field(default_factory=list)
    filaments: dict[int, dict[str, ProcessValue]] = Field(default_factory=dict)
    left_out: list[LeftOut] = Field(default_factory=list)
    #: The settings on single parts, which the file's own objects carry: always sliced.
    parts: dict[int, PartChanges] = Field(default_factory=dict)


# -- reading -------------------------------------------------------------------------------------


def _text(value: Any) -> str | None:
    if isinstance(value, list):
        value = value[0] if value else None
    return value if isinstance(value, str) and value else None


def _value(value: Any) -> ProcessValue | None:
    """A project's value as a preset stores it: a string, or a list of strings."""
    if isinstance(value, str):
        return value
    if isinstance(value, list) and value and all(isinstance(item, str) for item in value):
        return list(value)
    return None


def _same(values: list[str]) -> ProcessValue:
    """A list whose values are all one as that value: it then sets every position of the
    preset's list, whatever its length (``slicing/presets.py`` ``apply_overrides``)."""
    return values[0] if len(set(values)) == 1 else values


def _of_filament(value: Any, slot: int, count: int, index: list[Any]) -> ProcessValue | None:
    """``slot``'s own values of a filament option: a list with one per filament, or one
    per filament and extruder variant, which ``filament_self_index`` (``index``) names
    the filament of."""
    if not isinstance(value, list) or not all(isinstance(item, str) for item in value):
        return None
    if index and len(value) == len(index):
        own = [item for item, owner in zip(value, index, strict=True) if str(owner) == str(slot)]
        return _same(own) if own else None
    return value[slot - 1] if len(value) == count else None


def author_changes(
    settings: Mapping[str, Any], model_settings: ET.Element | None = None
) -> AuthorChanges | None:
    """What the author of a project changed, from its ``project_settings.config``
    (``settings``) and ``model_settings.config``. ``None`` for a file with no
    ``different_settings_to_system``, or one that is not the list Bambu Studio writes,
    and with no setting on a part either. A key with no value in the project is skipped."""
    types = settings.get("filament_type")
    types = types if isinstance(types, list) else []
    changes = settings.get(CHANGES)
    count = len(types)
    parts = part_changes(model_settings) if model_settings is not None else {}
    keyed: list[list[str]] = []
    if isinstance(changes, list) and all(isinstance(entry, str) for entry in changes):
        keyed = [
            [key for key in entry.split(";") if 0 < len(key) <= MAX_PROCESS_KEY_LENGTH]
            for entry in changes
        ]
    # The process, one entry per filament, the printer. Bambu Studio leaves empty entries
    # between the last filament and the printer (four filaments and six entries is the
    # usual shape), so the printer's is the last one.
    listed = len(keyed) >= count + 2
    if not listed and not parts:
        return None
    if not listed:
        keyed = [[] for _ in range(count + 2)]
    index = settings.get("filament_self_index")
    index = index if isinstance(index, list) else []
    parents = settings.get("inherits_group")

    def taken(keys: list[str]) -> dict[str, ProcessValue]:
        found: dict[str, ProcessValue] = {}
        for key in keys:
            value = _value(settings.get(key))
            if key not in _STRUCTURE and value is not None:
                found[key] = _same(value) if isinstance(value, list) else value
        return found

    filaments: dict[int, FilamentChanges] = {}
    for slot, material in enumerate(types, start=1):
        own: dict[str, ProcessValue] = {}
        for key in keyed[slot]:
            value = _of_filament(settings.get(key), slot, count, index)
            if key not in _STRUCTURE | _THE_SPOOL and value is not None:
                own[key] = value
        filaments[slot] = FilamentChanges(material=_text(material) or "", settings=own)
    process = taken(keyed[0])
    read = AuthorChanges(
        printer_model=_text(settings.get("printer_model")),
        nozzle=_diameter(settings.get("nozzle_diameter")),
        process=_text(settings.get("print_settings_id")),
        process_parent=_text(parents),
        settings=process,
        per_variant=[key for key in process if isinstance(settings.get(key), list)],
        filaments=filaments,
        printer_settings=taken(keyed[-1]),
        parts=parts,
    )
    if len(read.model_dump_json()) > 2 * MAX_PROCESS_OVERRIDES_BYTES:
        # Uploaded content: past any real project, which the settings' own bound also
        # refuses in a request.
        logger.warning("a 3MF's changed settings are too large to use")
        return None
    return read


def _diameter(value: Any) -> str | None:
    try:
        number = float(_text(value) or "")
    except ValueError:
        return None
    return f"{number:g}" if number > 0 else None


def _metadata(node: ET.Element) -> dict[str, str]:
    return {m.get("key", ""): m.get("value", "") for m in node.findall("metadata")}


def part_changes(model_settings: ET.Element) -> dict[int, PartChanges]:
    """The settings ``model_settings.config`` states on the printed parts, by the slot
    each part is made in: a part's own value, else its object's, for the keys Bambu
    Studio takes per part (``PART_KEYS``)."""
    seen: dict[int, list[dict[str, str]]] = {}
    for obj in model_settings.iter("object"):
        own = _metadata(obj)
        for part in obj.iter("part"):
            if part.get("subtype", "normal_part") != "normal_part":
                continue
            stated = {**own, **_metadata(part)}
            slot = stated.get("extruder", "1")
            if not (slot.isascii() and slot.isdigit() and int(slot) > 0):
                continue
            seen.setdefault(int(slot), []).append(
                {
                    key: value
                    for key, value in stated.items()
                    if key in PART_KEYS and key not in PART_STRUCTURE_KEYS
                }
            )
    found: dict[int, PartChanges] = {}
    for number, parts in sorted(seen.items()):
        keys = sorted({key for part in parts for key in part})
        same = {
            key: parts[0][key]
            for key in keys
            if key in parts[0] and all(part.get(key) == parts[0][key] for part in parts)
        }
        if keys:
            found[number] = PartChanges(
                settings=same, mixed=[key for key in keys if key not in same]
            )
    return found


# -- what a print takes --------------------------------------------------------------------------


def _tied_to_printer(key: str, per_variant: Collection[str]) -> bool:
    """A speed, an acceleration or a jerk: the process options Bambu Studio keeps one
    value of per extruder variant (:attr:`AuthorChanges.per_variant`), and the same ones
    in an older file (one value), by their names."""
    return key in per_variant or key.endswith(_MOTION)


def _tied_to_nozzle(key: str, value: ProcessValue) -> bool:
    """A layer height or a line width in millimetres. One in percent follows the nozzle."""
    if key in _HEIGHTS:
        return True
    return key.endswith("line_width") and not (isinstance(value, str) and value.endswith("%"))


def _is_gcode(key: str) -> bool:
    return key.endswith("_gcode")


def _process_reason(
    key: str,
    value: ProcessValue,
    per_variant: Collection[str],
    *,
    same_printer: bool,
    same_nozzle: bool,
) -> Reason | None:
    if is_host_side(key):
        return "host"
    if _is_gcode(key):
        return "gcode"
    tied = _tied_to_printer(key, per_variant)
    if tied and not same_printer:
        return "printer"
    if (tied or _tied_to_nozzle(key, value)) and not same_nozzle:
        return "nozzle"
    return None


def fit(
    changes: AuthorChanges,
    *,
    same_printer: bool,
    nozzle: str,
    materials: Mapping[int, str | None],
    native_slicer: bool = True,
    applied: bool = True,
) -> FileSettings:
    """What a print takes of ``changes`` (the module's docstring), on a printer that is
    the file's (``same_printer``) or not, a ``nozzle`` size, and each slot's chosen
    spool's material (``materials``, as :func:`~scadbuddy.bambuddy.filaments.family`
    reads it, by slot; a slot it leaves out prints nothing here and is not named).
    Bambuddy's slicer takes no filament settings (``native_slicer`` false)."""
    # Here, not at the top: `filaments` reads the 3MF through `filaments3mf`, which
    # imports this module.
    from scadbuddy.bambuddy.filaments import family

    same_nozzle = changes.nozzle is not None and changes.nozzle == nozzle
    process: dict[str, ProcessValue] = {}
    left: list[LeftOut] = []
    for key, value in sorted(changes.settings.items()):
        reason = _process_reason(
            key, value, changes.per_variant, same_printer=same_printer, same_nozzle=same_nozzle
        )
        if reason is None:
            process[key] = value
        else:
            left.append(LeftOut(scope="process", key=key, value=value, reason=reason))
    filaments: dict[int, dict[str, ProcessValue]] = {}
    for slot, filament in sorted(changes.filaments.items()):
        if slot not in materials:
            continue
        chosen = materials[slot]
        other = not chosen or family(chosen) != family(filament.material)
        for key, value in sorted(filament.settings.items()):
            why: Reason | None
            if is_host_side(key):
                why = "host"
            elif _is_gcode(key):
                why = "gcode"
            elif not native_slicer:
                why = "slicer"
            elif other:
                why = "material"
            elif not same_printer:
                why = "printer"
            elif not same_nozzle:
                why = "nozzle"
            else:
                filaments.setdefault(slot, {})[key] = value
                continue
            left.append(LeftOut(scope="filament", slot=slot, key=key, value=value, reason=why))
    left += [
        LeftOut(
            scope="printer",
            key=key,
            value=value,
            reason="host" if is_host_side(key) else "gcode" if _is_gcode(key) else "printer",
        )
        for key, value in sorted(changes.printer_settings.items())
    ]
    return FileSettings(
        applied=applied,
        printer_model=changes.printer_model,
        nozzle=changes.nozzle,
        process_name=changes.process,
        process=process,
        per_part=[key for key in process if key in PART_KEYS],
        filaments=filaments,
        left_out=left,
        parts=changes.parts,
    )


def opening_process(changes: AuthorChanges | None, offered: list[str]) -> str | None:
    """The process of ``offered`` (the chosen printer's, for the opening nozzle size) the
    dialog opens on for the file: the one the project was saved with, else the system one
    its user preset inherits, else the one of the same name for this printer ("0.12mm Fine
    @BBL X1C" and "0.12mm Fine @BBL P1P"). ``None`` when the printer has none."""
    if changes is None:
        return None
    names = [name for name in (changes.process, changes.process_parent) if name]
    for name in names:
        if name in offered:
            return name
    for name in names:
        plain = name.split(" @", 1)[0]
        same = [each for each in offered if each.split(" @", 1)[0] == plain]
        if same:
            return same[0]
    return None
