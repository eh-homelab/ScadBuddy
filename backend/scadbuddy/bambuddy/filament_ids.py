"""Bambu filament ids (``GFA00``, ``GFL99`` …) to names and materials (#2170).

The printer names the filament a hotend last ran (``nozzle_rack[].filament_id``) and an
AMS tray's spool (``tray_info_idx``) by Bambu Studio's ``filament_id``. The table is
``filament_ids.json``, which ``scripts/generate_filament_ids.py`` writes from the system
filament profiles of the Bambu Studio tag the image pins (#10307): each profile's name and
its ``filament_type``. Go core reads a byte copy of the same file
(``tools/go/core/internal/filamentids``). An id not listed is unknown:
:func:`filament_material` then answers ``None`` rather than guessing from its letters.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import NamedTuple


class FilamentId(NamedTuple):
    #: The profile's name, as Bambu Studio lists it: ``Bambu PLA Basic``.
    name: str
    #: The profile's ``filament_type``: ``PLA``, ``PETG``, ``PA6-CF``.
    material: str


def _load() -> dict[str, FilamentId]:
    document = json.loads(Path(__file__).with_name("filament_ids.json").read_text("utf-8"))
    return {
        key: FilamentId(row["name"], row["material"])
        for key, row in document["filament_ids"].items()
    }


FILAMENT_IDS: dict[str, FilamentId] = _load()


def _known(filament_id: str | None) -> FilamentId | None:
    return FILAMENT_IDS.get((filament_id or "").strip().upper())


def filament_name(filament_id: str | None) -> str | None:
    """``GFA00`` -> ``Bambu PLA Basic``; ``None`` for an empty or unknown id."""
    known = _known(filament_id)
    return known.name if known else None


def filament_material(filament_id: str | None) -> str | None:
    """``GFA00`` -> ``PLA``; ``None`` for an empty or unknown id."""
    known = _known(filament_id)
    return known.material if known else None
