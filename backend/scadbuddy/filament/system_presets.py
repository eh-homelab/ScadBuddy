"""The housekeeping sweep that gives Bambu Lab spool types Bambu Studio's system presets
(#10431).

Every Bambu Lab type that is not archived and whose material and subtype name a system
filament (`bambu_system.py` `system_fila_id`) wants the image's preset of that filament for
each printer model and nozzle a profile fetch would export for (`fila_presets.py`
`presets_for`): only the presets the slicer has for that model and nozzle. The sweep
writes each such key once per system filament (`SpoolTypeStore.offer_system_presets`): a
key the type has a preset for keeps it, and a key offered before for that filament is never
written again, so a preset a person sets, changes or deletes stays as they left it. When the
type's material or subtype changes to name another system filament, its keys are offered
again for that one (#10641): a key the sweep filled, and no one changed since, takes the new
filament's preset, and an empty key gets it. A new type, a type an invoice made and a
printer of a new model each get their presets at the next sweep, and the first sweep after
this change fills the types that were there before it.

The sweep is ``SYSTEM_PRESETS_SWEEP`` on both housekeeping Schedules
(`workflows/housekeeping.py`). When every key is offered it only reads and writes nothing.
"""

from __future__ import annotations

import logging
from collections.abc import Sequence
from typing import Final, Protocol
from uuid import UUID

from scadbuddy.bambuddy.catalogue import Catalogue
from scadbuddy.filament import models as m
from scadbuddy.filament.bambu_system import TypeIdentity, system_fila_id
from scadbuddy.filament.fila_presets import presets_for
from scadbuddy.profile_fetch.wire import ExportTarget

logger = logging.getLogger(__name__)

#: Who the sweep's writes name in the type's history.
SYSTEM_ACTOR: Final = "system:bambu-presets"


class SystemPresetTypes(Protocol):
    """What the sweep reads and writes of the type store (`types.py` `SpoolTypeStore`)."""

    def identities(self, type_ids: Sequence[UUID] | None) -> dict[UUID, TypeIdentity]: ...

    def system_offers(
        self, type_ids: Sequence[UUID]
    ) -> dict[tuple[UUID, str, str], str | None]: ...

    def offer_system_presets(
        self, type_id: UUID, fila_id: str, rows: list[m.TypePreset], *, actor: str
    ) -> int | None: ...


def sweep_system_presets(
    types: SystemPresetTypes, targets: list[ExportTarget], catalogue: Catalogue
) -> int:
    """Offer each Bambu Lab type the system presets of its keys never offered for its
    system filament (the module's docstring). Blocking: the caller runs it in a thread. The
    number of presets written. A type whose write fails is logged and the rest go on."""
    wanted: dict[UUID, tuple[str, list[m.TypePreset]]] = {}
    for type_id, identity in types.identities(None).items():
        match = system_fila_id(identity)
        if match is None or match.fila_id is None:
            continue
        found = presets_for(match.fila_id, targets, catalogue)
        if found:
            wanted[type_id] = (
                match.fila_id,
                [m.TypePreset(type_id=type_id, **row.model_dump()) for row in found],
            )
    offered = types.system_offers(list(wanted))
    written = 0
    for type_id, (fila_id, rows) in wanted.items():
        fresh = [
            row
            for row in rows
            if (key := (type_id, row.printer_model, row.nozzle_diameter)) not in offered
            or offered[key] not in (None, fila_id)
        ]
        if not fresh:
            continue
        try:
            written += types.offer_system_presets(type_id, fila_id, fresh, actor=SYSTEM_ACTOR) or 0
        except Exception:
            logger.warning(
                "could not offer the system presets of spool type %s", type_id, exc_info=True
            )
    return written
