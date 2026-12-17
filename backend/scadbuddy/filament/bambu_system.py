"""A Bambu Lab spool type's Bambu Studio system filament id, from its material and
subtype (#10431).

Bambu Studio names each of Bambu Lab's own filaments ``Bambu <material> <subtype>``
(``Bambu PLA Basic``, ``GFA00``; ``Bambu PETG HF``, ``GFG02``) or ``Bambu <material>`` for a
line with no subtype (``Bambu ABS``, ``GFB00``). `system_fila_id` builds those names from a
type's catalog names and looks them up in `bambuddy/filament_ids.py` `FILAMENT_IDS`, the
table of the system profiles of the Bambu Studio tag the image pins. A name the table does
not hold is a gap with its reason (`SystemMatch.reason`), never a guess: a PLA Dual-Color
type has no system preset of its own.
"""

from __future__ import annotations

from typing import Final, NamedTuple

from scadbuddy.bambuddy.filament_ids import FILAMENT_IDS

#: The brand names that mean Bambu Lab, folded (`_fold`).
BAMBU_BRANDS: Final = frozenset({"bambu lab", "bambulab", "bambu labs", "bambu"})


def _fold(text: str) -> str:
    """``text`` lower-cased with its runs of whitespace made one space."""
    return " ".join(text.lower().split())


#: Each Bambu system filament's id by its folded name; the ``Generic`` rows are left out.
_BY_NAME: Final = {
    _fold(row.name): fila_id
    for fila_id, row in FILAMENT_IDS.items()
    if row.name.startswith("Bambu ")
}


class TypeIdentity(NamedTuple):
    """A spool type's catalog names, as `SpoolTypeStore.identities` reads them."""

    brand: str | None
    material: str
    subtype: str | None


class SystemMatch(NamedTuple):
    """A Bambu Lab type's system filament id, or the reason it has none."""

    fila_id: str | None
    reason: str | None = None


def is_bambu_brand(brand: str | None) -> bool:
    """Whether ``brand`` names Bambu Lab (`BAMBU_BRANDS`)."""
    return brand is not None and _fold(brand) in BAMBU_BRANDS


def _names(material: str, subtype: str | None) -> list[str]:
    """The system names a type of ``material`` and ``subtype`` may have, in the order
    tried: ``Bambu PLA Basic``, then ``Bambu PLA-CF`` for a subtype written apart."""
    if not subtype or not subtype.strip():
        return [f"Bambu {material}"]
    return [f"Bambu {material} {subtype}", f"Bambu {material}-{subtype}"]


def system_fila_id(identity: TypeIdentity) -> SystemMatch | None:
    """``identity``'s system filament id. ``None`` for a type whose brand is not Bambu Lab;
    a match with no id, and its reason, for a Bambu Lab type no system name fits."""
    if not is_bambu_brand(identity.brand):
        return None
    tried = _names(identity.material.strip(), identity.subtype)
    for name in tried:
        found = _BY_NAME.get(_fold(name))
        if found is not None:
            return SystemMatch(found)
    return SystemMatch(None, f"Bambu Studio has no system filament named {tried[0]!r}")
