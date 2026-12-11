"""A slice plan's presets as one Bambu Studio project config (#10164): the
``Metadata/project_settings.config`` of a 3MF that opens in Bambu Studio ready to slice,
with no preset installed on that PC.

The files are the ones a native slice loads (:func:`~scadbuddy.slicing.presets.build_presets`),
joined as Bambu Studio joins its three presets when it saves a project
(``PresetBundle::full_fff_config``, PresetBundle.cpp, v02.09.02.62,
https://github.com/bambulab/BambuStudio/blob/v02.09.02.62/src/libslic3r/PresetBundle.cpp):

- the process preset's options, then the printer preset's, as they are;
- each filament option as one list, every filament's values in slot order, with
  ``filament_self_index`` naming the filament each value of a per-variant option is for
  (``filament_extruder_variant`` has one entry per value) and ``filament_dev_value_count``
  the values each filament has of every ``filament_dev_`` option;
- the presets' names in ``print_settings_id``, ``printer_settings_id`` and
  ``filament_settings_id``, and each filament's ``filament_id`` in ``filament_ids``;
- ``different_settings_to_system``: the process's, each filament's and the printer's
  options that differ from the system preset of the same name, which is how Bambu
  Studio shows them as changes (``PresetBundle::load_config_file_config`` hands each
  list to ``PresetCollection::load_external_preset``, Preset.cpp). A preset the image's
  tree does not hold (one of ScadBuddy's own) lists none, and Bambu Studio loads it as a
  preset of the project.

An option only the 3MF states (its colours, its filament map, its nozzles, its prime
tower's place) is kept; one a preset states too takes the preset's value, as a slice
with ``--load-settings`` takes it. An option no preset and no 3MF states is left out,
and Bambu Studio fills its own default when it loads the file. Each value is written in
the form Bambu Studio writes for the option's type (:func:`studio_value`).

One filament preset per filament of the 3MF (#10171). Bambu Studio refuses a project
whose ``filament_extruder_variant`` and ``filament_self_index`` do not cover every
``filament_colour`` (``filament_variant_lengths_valid``, PrintConfig.cpp, called by
``PresetBundle::check_project_config`` and by the CLI in BambuStudio.cpp): the CLI ends
with "can not find suitable filament_extruder_variant or filament_self_index", and the
app loads the geometry only, so every plate's pieces land on one plate, in one colour
(Plater.cpp, "The 3mf file has invalid config, load geometry data only", after which it
calls ``reload_all_objects`` in place of ``PartPlateList::load_from_3mf_structure``).
:func:`project_config` raises :class:`ProjectFilamentsError` in place of writing such a
file. Measured 2026-12-10 with the CLI of 02.09.02.62 over a ten-plate export with one
filament's presets: return code -6.

Measured 2026-12-09 against a project that Bambu Studio 02.09.02.62 saved for an H2C
with four filaments (``0.20mm Standard @BBL H2C``, ``Generic PLA @BBL H2C 0.4 nozzle``
and ``Bambu PLA Basic @BBL H2C``): every option this module writes from those presets
equals the saved project's, but the number format of a few (``"1.0"`` against ``"1"``)
and the options Bambu Studio fills from its defaults.
"""

from __future__ import annotations

import json
import math
import re
from collections.abc import Mapping, Sequence
from typing import Any

from scadbuddy.slicing.option_types import OPTION_TYPES
from scadbuddy.slicing.presets import PresetFiles
from scadbuddy.slicing.profiles import Flat, Kind, ProfileError, Profiles

#: What a preset file says of the preset itself, not an option of it: never written as
#: an option. ``compatible_printers`` and its like clash between the process and the
#: filament presets, and ``full_fff_config`` erases them.
_DESCRIBES = frozenset(
    {
        "name",
        "from",
        "type",
        "setting_id",
        "filament_id",
        "instantiation",
        "description",
        "inherits",
        "include",
        "version",
        "compatible_printers",
        "compatible_printers_condition",
        "compatible_prints",
        "compatible_prints_condition",
    }
)
#: The three ids are written from the presets' names, and a preset file's own value of
#: one is empty.
_IDS = frozenset({"print_settings_id", "printer_settings_id", "filament_settings_id"})
_DEV_PREFIX = "filament_dev_"
_DEV_COUNTS = "filament_dev_value_count"
_VARIANTS = "filament_extruder_variant"
#: The plate type is the project's choice, which ScadBuddy's process file carries
#: (`presets.py`, its module docstring). The project that Bambu Studio 02.09.02.62 saved
#: with ``curr_bed_type`` "Textured PEI Plate" lists no difference for it, and its process
#: preset does not state the option (measured 2026-12-09).
_OF_THE_PROJECT = frozenset({"curr_bed_type"})


#: The most filaments a project may list: Bambu Studio's own limit of physical
#: filaments (``MAX_PHYSICAL_FILAMENT_COUNT``, src/libslic3r/Model.hpp, v02.09.02.62;
#: ``PresetBundle::set_num_filaments`` clamps to its ``ExtruderMax``). A 3MF is uploaded
#: content, and each filament it lists costs one flattened preset and one entry, or one
#: per variant, of every filament option, so the count is bounded before any is built.
MAX_PROJECT_FILAMENTS = 32


class TooManyFilamentsError(ValueError):
    """The 3MF lists more filaments than :data:`MAX_PROJECT_FILAMENTS`."""

    def __init__(self, filaments: int) -> None:
        super().__init__(
            f"the 3MF lists {filaments} filaments, and a Bambu Studio project holds at most "
            f"{MAX_PROJECT_FILAMENTS}"
        )
        self.filaments = filaments


def check_filament_count(filaments: int) -> None:
    """Raise :class:`TooManyFilamentsError` for a count past the limit."""
    if filaments > MAX_PROJECT_FILAMENTS:
        raise TooManyFilamentsError(filaments)


class ProjectFilamentsError(ValueError):
    """The presets are not one per filament of the 3MF: Bambu Studio would refuse the
    project's config and load its geometry only (the module's docstring)."""

    def __init__(self, filaments: int, presets: int) -> None:
        super().__init__(
            f"the 3MF lists {filaments} filaments and the plan has {presets} filament presets"
        )
        self.filaments = filaments
        self.presets = presets


def _options(flat: Flat) -> Flat:
    return {key: value for key, value in flat.items() if key not in _DESCRIBES | _IDS}


def _name(flat: Flat) -> str:
    name = flat.get("name")
    return name if isinstance(name, str) else ""


def _as_list(value: str | list[str]) -> list[str]:
    return [value] if isinstance(value, str) else list(value)


def _joined(filaments: Sequence[Flat]) -> dict[str, list[str]]:
    """Each filament option as one list, in slot order. An option that not every filament
    states is left out: its values could not be told apart by filament, and Bambu Studio
    fills each filament's default."""
    options = [_options(filament) for filament in filaments]
    joined: dict[str, list[str]] = {}
    for key in options[0] if options else ():
        if all(key in own for own in options):
            joined[key] = [value for own in options for value in _as_list(own[key])]
    return joined


def _self_index(filaments: Sequence[Flat]) -> list[str]:
    """``filament_self_index``: the filament (from 1) of each value of a per-variant
    option, as ``full_fff_config`` writes it for a saved project."""
    index: list[str] = []
    for number, filament in enumerate(filaments, start=1):
        variants = filament.get(_VARIANTS)
        index += [str(number)] * (len(variants) if isinstance(variants, list) and variants else 1)
    return index


def _dev_counts(filaments: Sequence[Flat], joined: Mapping[str, list[str]]) -> list[str]:
    """``filament_dev_value_count`` (``store_filament_dev_value_counts``): for each joined
    ``filament_dev_`` option, how many of its values each filament owns."""
    return [
        f"{key}:" + ",".join(str(len(_as_list(filament[key]))) for filament in filaments)
        for key in sorted(joined)
        if key.startswith(_DEV_PREFIX) and key != _DEV_COUNTS
    ]


def _different(flat: Flat, kind: Kind, profiles: Profiles) -> str:
    """The options of ``flat`` that differ from the system preset of its name, joined as
    Bambu Studio joins them; empty for a preset the tree does not hold."""
    name = _name(flat)
    if not name or profiles.find(kind, name) != name:
        return ""
    try:
        system = getattr(profiles, kind)(name)
    except ProfileError:
        return ""
    own = _options(flat)
    return ";".join(
        sorted(
            key
            for key, value in own.items()
            if key not in _OF_THE_PROJECT and system.get(key) != value
        )
    )


#: The option types that hold one value (``ConfigOptionSingle`` and its like, Config.hpp).
_ONE_VALUE = frozenset(
    {
        "coBool",
        "coEnum",
        "coFloat",
        "coFloatOrPercent",
        "coInt",
        "coPercent",
        "coPoint",
        "coString",
    }
)
_POINT_WITH_X = re.compile(r"\s*([-+0-9.eE]+)\s*x\s*([-+0-9.eE]+)\s*")


def _percent(value: Any) -> Any:
    """A number as ``ConfigOptionPercent::serialize`` writes it, with the sign; anything
    else (a value with the sign, ``nil``, text that is no number) as it is."""
    if not isinstance(value, str) or value.strip().endswith("%"):
        return value
    try:
        number = float(value)
    except ValueError:
        return value
    return f"{number:g}%" if math.isfinite(number) else value


def studio_value(key: str, value: Any) -> Any:
    """``value`` of option ``key`` in the form Bambu Studio writes for the option's type
    (:data:`~scadbuddy.slicing.option_types.OPTION_TYPES`), where a preset file states it
    in another form Bambu Studio also reads. Read at v02.09.02.62, src/libslic3r:

    - an option of one value stated as a list of one: ``ConfigBase::load_from_json``
      (Config.cpp) joins a JSON array and deserialises the text, and
      ``ConfigBase::save_to_json`` writes one value;
    - a percent with no sign: ``ConfigOptionPercent::deserialize`` (Config.hpp) takes the
      sign as optional, and ``serialize`` writes it;
    - a point as ``AxB``: ``ConfigOptionPoint::deserialize`` takes a comma or an ``x``,
      and ``serialize`` writes a comma (``ConfigOptionPoints`` writes the ``x``).

    A key the table does not hold, and a value of no such form, come back unchanged."""
    kind = OPTION_TYPES.get(key)
    if kind is None:
        return value
    if (
        kind in _ONE_VALUE
        and isinstance(value, list)
        and len(value) == 1
        and isinstance(value[0], str)
    ):
        value = value[0]
    if kind == "coPercent":
        return _percent(value)
    if kind == "coPercents" and isinstance(value, list):
        return [_percent(item) for item in value]
    if kind == "coPoint" and isinstance(value, str):
        point = _POINT_WITH_X.fullmatch(value)
        return f"{point[1]},{point[2]}" if point else value
    return value


def project_config(
    own: Mapping[str, Any], files: PresetFiles, profiles: Profiles
) -> dict[str, Any]:
    """The project config of a 3MF whose own ``project_settings.config`` is ``own`` (a
    file laid out for its printer) and whose presets are ``files`` (the module's
    docstring). Blocking: it flattens the system presets of the same names. Raises
    :class:`ProjectFilamentsError` when ``files`` is not one filament preset per
    filament ``own`` lists, and :class:`TooManyFilamentsError` past
    :data:`MAX_PROJECT_FILAMENTS`."""
    machine: Flat = json.loads(files.machine)
    process: Flat = json.loads(files.process)
    check_filament_count(len(files.filaments))
    filaments: list[Flat] = [json.loads(document) for document in files.filaments]
    colours = own.get("filament_colour")
    if isinstance(colours, list) and len(colours) != len(filaments):
        raise ProjectFilamentsError(len(colours), len(filaments))
    joined = _joined(filaments)
    config: dict[str, Any] = {
        **own,
        **_options(process),
        **_options(machine),
        **joined,
        "name": "project_settings",
        "from": "project",
        "version": profiles.version,
        "print_settings_id": _name(process),
        "printer_settings_id": _name(machine),
        "filament_settings_id": [_name(filament) for filament in filaments],
        "filament_ids": [str(filament.get("filament_id") or "") for filament in filaments],
        "filament_self_index": _self_index(filaments),
        "different_settings_to_system": [
            _different(process, "process", profiles),
            *(_different(filament, "filament", profiles) for filament in filaments),
            _different(machine, "machine", profiles),
        ],
    }
    counts = _dev_counts(filaments, joined)
    if counts:
        config[_DEV_COUNTS] = counts
    printers = process.get("compatible_printers")
    if isinstance(printers, list) and printers:
        # ``full_fff_config`` keeps the process preset's own list under this name.
        config["print_compatible_printers"] = list(printers)
    return {key: studio_value(key, value) for key, value in config.items()}


def machine_options(files: PresetFiles) -> Flat:
    """The options of ``files``' printer preset, and nothing a 3MF states."""
    machine: Flat = json.loads(files.machine)
    return _options(machine)


def settings_file(config: Mapping[str, Any]) -> bytes:
    """``config`` as the file's bytes, in the writer's JSON shape."""
    return (json.dumps(config, indent=4, ensure_ascii=False) + "\n").encode("utf-8")


def project_settings(own: bytes, files: PresetFiles, profiles: Profiles) -> bytes:
    """:func:`project_config` as :func:`settings_file` writes it."""
    return settings_file(project_config(json.loads(own), files, profiles))
