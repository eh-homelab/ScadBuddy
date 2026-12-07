"""ScadBuddy's own filament and process presets as the native slicer reads them (#7176,
plan 2026-11-23-scadbuddy-filament-presets.md Decisions 1 and 9; #9991).

Each is named by the ref ``sb-<id>``: text, as every other ref is, and never digits, so no
reader takes it for a Bambuddy local preset id. A binding (a type's or a spool's preset
row) names a filament preset by it in its ``slicer_filament``; a slice plan names a
process preset by it in a ``local`` ``process_preset``. A catalogue offers each as a
``local`` choice with that id, in the field of its kind. The store is
`filament/sb_presets.py` ``FilamentPresetStore`` in the API, and `crud/print.py`
``RemoteFilamentPresets`` in the print worker. This module imports
neither, so the resolver and the slicer read refs without the filament package.
"""

from __future__ import annotations

import re
from collections.abc import Collection, Mapping
from dataclasses import dataclass, field
from typing import Any, Final, Literal, Protocol

from scadbuddy.bambuddy.models import ProcessValue
from scadbuddy.bambuddy.process_overrides import (
    PART_STRUCTURE_KEYS,
    without_host_side,
    without_reserved,
)
from scadbuddy.core.credentials import strip_credentials
from scadbuddy.slicing.profiles import ProfileError

#: What a preset is for: a filament preset, or a process preset (print settings).
PresetKind = Literal["filament", "process"]

#: A filament preset's map of process values (#9992): a ScadBuddy key, never a slicer one.
PROCESS_OVERRIDES: Final = "process_overrides"
#: The feature filament choices: which filament prints a region's walls or infill, a
#: part's structure and not a process value. Bambu Studio's
#: ``apply_to_print_region_config`` skips them on a part (``PrintObject.cpp`` at
#: v02.09.02.62).
FEATURE_FILAMENT_KEYS: Final = frozenset(
    {"wall_filament", "sparse_infill_filament", "solid_infill_filament"}
)

#: What a ScadBuddy preset's ref starts with.
PREFIX: Final = "sb-"
_REF = re.compile(r"sb-([1-9][0-9]{0,17})")


def sb_ref(preset_id: int) -> str:
    """The ref a binding names preset ``preset_id`` by."""
    return f"{PREFIX}{preset_id}"


def sb_id(ref: str | None) -> int | None:
    """The ScadBuddy preset id ``ref`` names, or ``None`` when it names none (the same
    form the binding tables' generated ``preset_id`` column reads)."""
    found = _REF.fullmatch(ref or "")
    return None if found is None else int(found.group(1))


@dataclass(frozen=True)
class OwnRow:
    """A ScadBuddy preset as a catalogue lists it, without its document. ``sha256`` is
    the current document's, which moves with each new version; ``bb_preset_id`` is the
    Bambuddy local preset that is this one (its mirror, or its origin), so a catalogue
    lists the two once."""

    id: int
    name: str
    sha256: str
    filament_type: str | None = None
    filament_colour: str | None = None
    compatible_printers: list[str] = field(default_factory=list)
    bb_preset_id: int | None = None
    kind: PresetKind = "filament"


class OwnPresets(Protocol):
    """What a native run reads of ScadBuddy's filament and process presets."""

    async def rows(self) -> list[OwnRow]:
        """Every preset, without its document."""
        ...

    async def documents(
        self, ids: Collection[int], kind: PresetKind = "filament"
    ) -> dict[int, dict[str, Any]]:
        """The current documents of ``ids``, each without print-host credential keys; an
        id with no preset of ``kind`` is left out."""
        ...


def split_process_values(
    doc: Mapping[str, Any], *, where: str
) -> tuple[dict[str, Any], dict[str, ProcessValue]]:
    """``doc``, a filament preset's document, without its process values
    (`PROCESS_OVERRIDES`, #9992 Ruling 4), and the values a slice may use: less the
    host-side keys (`process_overrides.HOST_SIDE_KEYS`), the credential keys, a part's
    structure (`PART_STRUCTURE_KEYS`) and the feature filaments (`FEATURE_FILAMENT_KEYS`),
    each dropped logged with ``where``. A map that is not an object, or a value that is
    not a string or a list of strings, is a `ProfileError` naming ``where`` and the key."""
    rest = {key: value for key, value in doc.items() if key != PROCESS_OVERRIDES}
    values = doc.get(PROCESS_OVERRIDES)
    if values is None:
        return rest, {}
    if not isinstance(values, Mapping):
        raise ProfileError(f"{where}: {PROCESS_OVERRIDES} is not an object")
    for key, value in values.items():
        if not (
            isinstance(value, str)
            or (isinstance(value, list) and all(isinstance(item, str) for item in value))
        ):
            raise ProfileError(
                f"{where}: the process value {key} is not a string or a list of strings"
            )
    kept = without_reserved(
        strip_credentials(values), PART_STRUCTURE_KEYS | FEATURE_FILAMENT_KEYS, where=where
    )
    return rest, without_host_side(kept, where=where)


def facts(doc: dict[str, Any]) -> tuple[str | None, str | None, list[str]]:
    """A document's ``filament_type`` and ``default_filament_colour`` (the first of
    each) and its ``compatible_printers``: what a catalogue row shows."""

    def first(value: Any) -> str | None:
        if isinstance(value, list):
            value = value[0] if value else None
        return value if isinstance(value, str) and value else None

    printers = doc.get("compatible_printers")
    return (
        first(doc.get("filament_type")),
        first(doc.get("default_filament_colour")),
        [p for p in printers if isinstance(p, str)] if isinstance(printers, list) else [],
    )
