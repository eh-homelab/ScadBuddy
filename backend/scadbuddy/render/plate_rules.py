"""Bambu Studio's rules for a plate printed by object, in one module (#6274; spec
``docs/superpowers/specs/2026-11-14-web-bambu-studio-design.md`` §5.1 and §5.2, which
§5.4 names the callers of). The rules give warnings only and refuse nothing: the slicer
stays the judge.

Each rule is read from Bambu Studio's source at the tag the image's slicer pins
(:data:`BAMBU_STUDIO_VERSION`, the Dockerfile's ``ARG BAMBU_STUDIO_VERSION``), and each
function names its lines there: ``Print.cpp#L…`` is that file in
``https://github.com/bambulab/BambuStudio/tree/v<version>/src/libslic3r``.
``tests/test_plate_rules.py`` compares the tag with the image's profile tree, so a bump
that does not read the rules again fails.

The printer's values come from its machine profile (:func:`clearances_for`): the image's
tree under ``/opt/slicer-profiles`` when it is there, else
``plate_profiles.CLEARANCES``, which ``scripts/generate_plate_profiles.py`` writes from
the same profiles with :func:`clearances_from_presets`.

Each test case of the rules is also a file under ``backend/tests/vectors/plate_rules/``
(``{input, expected}``), so a port of the rules runs the same cases.
"""

from __future__ import annotations

import functools
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Final, Literal

from shapely.geometry import MultiPoint
from shapely.geometry import Polygon as ShapelyPolygon

from scadbuddy.render.plate import plate_for
from scadbuddy.render.plate_profiles import CLEARANCES, Clearances, Polygon
from scadbuddy.slicing.profiles import Profiles

#: The Bambu Studio release whose source the rules are read from.
BAMBU_STUDIO_VERSION: Final[str] = "02.09.02.65"
_SOURCE: Final[str] = (
    f"https://github.com/bambulab/BambuStudio/blob/v{BAMBU_STUDIO_VERSION}/src/libslic3r"
)

#: ``Print::sequential_print_clearance_valid``: the grown hulls must not meet.
HULL_SOURCE: Final[str] = f"{_SOURCE}/Print.cpp#L861-L886"
#: The grow distance, the short-object case and the skirt.
DISTANCE_SOURCE: Final[str] = f"{_SOURCE}/Print.cpp#L817-L825"
#: Objects print in object-list order; the sort by position is ``#if 0``'d out.
ORDER_SOURCE: Final[str] = f"{_SOURCE}/Print.cpp#L1022-L1024"
#: The rod, lid and printable heights by Y band.
HEIGHT_SOURCE: Final[str] = f"{_SOURCE}/Print.cpp#L1063-L1102"
#: ``bed_exclude_area`` in a by-object print.
BED_EXCLUDE_SOURCE: Final[str] = f"{_SOURCE}/Print.cpp#L870"
#: ``wrapping_exclude_area``, which the slicer checks in a by-layer print only.
WRAPPING_SOURCE: Final[str] = f"{_SOURCE}/Print.cpp#L1174"
#: ``bed_exclude_area`` in a by-layer print.
LAYERED_BED_EXCLUDE_SOURCE: Final[str] = f"{_SOURCE}/Print.cpp#L1169"
#: By object with more than one object, ``enable_wrapping_detection`` is refused.
WRAPPING_DETECTION_SOURCE: Final[str] = f"{_SOURCE}/Print.cpp#L1429-L1437"

#: ``MAX_OUTER_NOZZLE_RADIUS`` (``Print.hpp#L45``), mm: the nozzle cone, the part of the
#: toolhead that passes an object shorter than ``nozzle_height``.
MAX_OUTER_NOZZLE_RADIUS: Final[float] = 4.0

#: Where the image puts Bambu Studio's profiles (``Settings.slicer_profiles_dir``'s default).
SLICER_PROFILES: Final[Path] = Path("/opt/slicer-profiles")

#: Shapely's segments per quarter circle for a round join. Clipper, which the slicer
#: offsets with, steps an arc to within 0.1 mm (``scale_(0.1)``); 16 segments keep a
#: 50 mm arc within 0.06 mm.
_QUAD_SEGS: Final[int] = 16
#: An overlap smaller than this, mm or mm², is rounding: the slicer's Clipper counts in
#: steps of 10 nm (``SCALING_FACTOR``, ``libslic3r.h``), and two hulls that only touch
#: do not meet there.
_EPSILON: Final[float] = 1e-9

PrintSequence = Literal["by layer", "by object"]
Rule = Literal[
    "hull_clearance",
    "too_tall_rod",
    "too_tall_lid",
    "too_tall_printable",
    "bed_exclude",
    "wrapping_exclude",
    "wrapping_detection_by_object",
]


@dataclass(frozen=True)
class RuleObject:
    """One object on the plate, where it stands: its outline on the bed (any points;
    the rules take their convex hull, as the slicer does) and the height of its top
    above the bed, mm."""

    id: str
    hull: tuple[tuple[float, float], ...]
    height: float


@dataclass(frozen=True)
class RuleWarning:
    """A rule the plate breaks. ``objects`` names the objects it involves: a pair too
    close, the one printed first first; an object too tall, that object, then the
    objects printed after it in its Y band. ``source`` is the rule's lines in Bambu
    Studio's source."""

    rule: Rule
    objects: tuple[str, ...]
    detail: str
    source: str


def clearances_for(printer_model: str | None, *, root: Path = SLICER_PROFILES) -> Clearances | None:
    """The clearances of ``printer_model``, named as :func:`plate.plate_for` names it
    (``"H2C"``, ``"Bambu Lab H2C"`` or a preset name). They come from the profile tree
    under ``root`` when it is there, else from ``plate_profiles.CLEARANCES``. ``None``
    for a printer with no profile."""
    model = plate_for(printer_model).model
    if model is None:
        return None
    tree = _tree_clearances(root)
    return (tree if tree is not None else CLEARANCES).get(model)


@functools.cache
def _tree_clearances(root: Path) -> dict[str, Clearances] | None:
    """Every printer's clearances from the tree under ``root``, read once per process;
    ``None`` without a tree (a dev run or a test outside the image)."""
    profiles = Profiles.installed(root)
    if profiles is None:
        return None
    presets = [
        profiles.machine(name)
        for name, doc in profiles.documents("machine").items()
        if doc.get("type") == "machine"
    ]
    return clearances_from_presets(presets)


_NUMBERS: Final[dict[str, str]] = {
    "max_radius": "extruder_clearance_max_radius",
    "radius": "extruder_clearance_radius",
    "height_to_rod": "extruder_clearance_height_to_rod",
    "height_to_lid": "extruder_clearance_height_to_lid",
    "dist_to_rod": "extruder_clearance_dist_to_rod",
    "nozzle_height": "nozzle_height",
    "printable_height": "printable_height",
}


def clearances_from_presets(presets: Iterable[Mapping[str, Any]]) -> dict[str, Clearances]:
    """Each ``printer_model``'s :class:`Clearances` from its flattened machine presets
    (``inherits`` applied). A preset with no ``printer_model``, or without one of the
    values, is skipped. A model's nozzle presets must agree, or a :class:`ValueError`
    names the model: the table holds one entry per model."""
    table: dict[str, Clearances] = {}
    for preset in presets:
        model = preset.get("printer_model")
        if not isinstance(model, str) or not model:
            continue
        if any(preset.get(key) in (None, "", []) for key in _NUMBERS.values()):
            continue
        entry = Clearances(
            **{field: _number(model, key, preset[key]) for field, key in _NUMBERS.items()},
            bed_exclude=_rectangles(_points(preset.get("bed_exclude_area"))),
            wrapping_exclude=_one_area(_points(preset.get("wrapping_exclude_area"))),
        )
        previous = table.setdefault(model, entry)
        if previous != entry:
            raise ValueError(
                f"{model}: its nozzle presets disagree on the by-object clearances"
                f" ({previous} and {entry}); the table holds one entry per model"
            )
    return dict(sorted(table.items()))


def _number(model: str, key: str, value: Any) -> float:
    if not isinstance(value, str):
        raise ValueError(f"{model}: {key} is {value!r}, not one number")
    return float(value)


def _points(entries: Any) -> tuple[tuple[float, float], ...]:
    """``["0x0", "18x0", ...]`` or ``["0x0,18x0,..."]`` as points."""
    if not entries:
        return ()
    if isinstance(entries, str):
        entries = [entries]
    points: list[tuple[float, float]] = []
    for entry in entries:
        for part in str(entry).split(","):
            if part.strip():
                x, y = part.strip().split("x")
                points.append((float(x), float(y)))
    return tuple(points)


def _rectangles(points: tuple[tuple[float, float], ...]) -> tuple[Polygon, ...]:
    """``bed_exclude_area`` as the slicer reads it: each four points one rectangle
    (``Print.cpp#L783-L794``)."""
    return tuple(points[i : i + 4] for i in range(0, len(points) - len(points) % 4, 4))


def _one_area(points: tuple[tuple[float, float], ...]) -> tuple[Polygon, ...]:
    """``wrapping_exclude_area`` as the slicer reads it: all its points one polygon
    (``Print.cpp#L1146-L1150``)."""
    return (points,) if len(points) >= 3 else ()


def _all_short(objects: Sequence[RuleObject], clearances: Clearances) -> bool:
    """``Print::is_all_objects_are_short`` (``Print.hpp#L1206-L1208``): every object is
    lower than ``nozzle_height``, so only the nozzle cone passes them."""
    return all(item.height < clearances.nozzle_height for item in objects)


def obj_distance(
    objects: Sequence[RuleObject], clearances: Clearances, skirt_mm: float, by_object: bool
) -> float:
    """How far the slicer grows each object's hull, mm (``DISTANCE_SOURCE``):
    ``0.5 * extruder_clearance_max_radius - 0.1``, or ``0.5 * MAX_OUTER_NOZZLE_RADIUS -
    0.1`` when every object is shorter than ``nozzle_height``. In a by-object print the
    skirt adds: ``max(distance + 0.5 * skirt_mm, skirt_mm)``, where ``skirt_mm`` is what
    ``get_real_skirt_dist`` gives (``PrintConfig.cpp#L12081-L12091``: 0 with no skirt
    per object, else the skirt's distance and loops)."""
    radius = MAX_OUTER_NOZZLE_RADIUS if _all_short(objects, clearances) else clearances.max_radius
    distance = 0.5 * radius - 0.1
    if by_object:
        distance = max(distance + 0.5 * skirt_mm, skirt_mm)
    return distance


def check_plate(
    objects: Sequence[RuleObject],
    *,
    sequence: PrintSequence,
    clearances: Clearances,
    skirt_mm: float = 0.0,
    wrapping_detection: bool = False,
) -> list[RuleWarning]:
    """The rules ``objects`` break, given in print order (``ORDER_SOURCE``: the slicer
    prints by object in object-list order, so ``objects`` is that list).

    By object: the grown hulls (:func:`hull_warnings`), the exclusion areas and the
    heights (:func:`height_warnings`). The slicer checks ``wrapping_exclude_area`` only
    by layer, but the rules warn of it in a by-object print too, as a precaution (spec
    §11, assumption 11). The slicer refuses ``wrapping_detection`` (the process's
    ``enable_wrapping_detection``) by object when the plate has more than one object
    (``WRAPPING_DETECTION_SOURCE``); that warning names no object. By layer: the
    exclusion areas only, the wrapping area while ``wrapping_detection`` is on."""
    by_object = sequence == "by object"
    hulls = [_hull(item) for item in objects]
    warnings = _exclusion_warnings(
        objects,
        hulls,
        clearances,
        by_object=by_object,
        wrapping=by_object or wrapping_detection,
    )
    if by_object:
        if wrapping_detection and len(objects) > 1:
            warnings.append(
                RuleWarning(
                    "wrapping_detection_by_object",
                    (),
                    "Clumping detection (enable_wrapping_detection) is not supported when "
                    "the print sequence is by object. Turn it off, or print by layer.",
                    WRAPPING_DETECTION_SOURCE,
                )
            )
        distance = obj_distance(objects, clearances, skirt_mm, by_object=True)
        warnings += hull_warnings(objects, hulls, distance)
        warnings += height_warnings(objects, hulls, clearances)
    return warnings


def _hull(item: RuleObject) -> ShapelyPolygon:
    hull = MultiPoint(item.hull).convex_hull
    if not isinstance(hull, ShapelyPolygon):
        raise ValueError(f"object {item.id} has no area on the bed: {item.hull!r}")
    return hull


def _meets(a: ShapelyPolygon, b: ShapelyPolygon) -> bool:
    """Whether two shapes overlap, as Clipper's ``intersection`` is not empty: an
    overlap with area, not a shared edge or corner."""
    return a.intersection(b).area > _EPSILON


def _exclusion_warnings(
    objects: Sequence[RuleObject],
    hulls: Sequence[ShapelyPolygon],
    clearances: Clearances,
    *,
    by_object: bool,
    wrapping: bool,
) -> list[RuleWarning]:
    """No object's hull (not grown) may meet ``bed_exclude_area`` (``BED_EXCLUDE_SOURCE``
    by object, ``LAYERED_BED_EXCLUDE_SOURCE`` by layer), nor, when ``wrapping``,
    ``wrapping_exclude_area`` (``WRAPPING_SOURCE``)."""
    bed = [ShapelyPolygon(area) for area in clearances.bed_exclude]
    wrap = [ShapelyPolygon(area) for area in clearances.wrapping_exclude] if wrapping else []
    found: list[RuleWarning] = []
    for item, hull in zip(objects, hulls, strict=True):
        if any(_meets(hull, area) for area in bed):
            found.append(
                RuleWarning(
                    "bed_exclude",
                    (item.id,),
                    f"{item.id} is in the bed's exclusion area.",
                    BED_EXCLUDE_SOURCE if by_object else LAYERED_BED_EXCLUDE_SOURCE,
                )
            )
        if any(_meets(hull, area) for area in wrap):
            found.append(
                RuleWarning(
                    "wrapping_exclude",
                    (item.id,),
                    f"{item.id} is in the clumping detection area.",
                    WRAPPING_SOURCE,
                )
            )
    return found


def hull_warnings(
    objects: Sequence[RuleObject], hulls: Sequence[ShapelyPolygon], distance: float
) -> list[RuleWarning]:
    """``HULL_SOURCE``: each hull grows by ``distance`` with round joins, and no two
    grown hulls may meet. So two objects need ``2 * distance`` between their hulls
    (95.8 mm on the H2C). One warning for each pair, earlier object first."""
    grown = [hull.buffer(distance, quad_segs=_QUAD_SEGS, join_style="round") for hull in hulls]
    found: list[RuleWarning] = []
    for k, item in enumerate(objects):
        for i in range(k):
            if _meets(grown[i], grown[k]):
                found.append(
                    RuleWarning(
                        "hull_clearance",
                        (objects[i].id, item.id),
                        f"{objects[i].id} and {item.id} are less than {2 * distance:.1f} mm"
                        " apart. Printed by object, the toolhead can hit one of them.",
                        HULL_SOURCE,
                    )
                )
    return found


def height_warnings(
    objects: Sequence[RuleObject], hulls: Sequence[ShapelyPolygon], clearances: Clearances
) -> list[RuleWarning]:
    """``HEIGHT_SOURCE``: each object's Y band is its hull's Y range grown by
    ``extruder_clearance_dist_to_rod / 2`` on each side. The slicer takes the grown
    hull's box and offsets it by ``dist_to_rod / 2 - obj_distance``, which nets to
    that. For object k in print order the height limit is
    ``extruder_clearance_height_to_rod`` when the band of any object printed after it
    overlaps its band; else ``printable_height`` when k prints last; else
    ``extruder_clearance_height_to_lid``. An object taller than its limit is too tall."""
    half = 0.5 * clearances.dist_to_rod
    bands = [(hull.bounds[1] - half, hull.bounds[3] + half) for hull in hulls]
    last = len(objects) - 1
    found: list[RuleWarning] = []
    for k, item in enumerate(objects):
        low, high = bands[k]
        later = tuple(
            objects[i].id
            for i in range(k + 1, len(objects))
            if min(high, bands[i][1]) - max(low, bands[i][0]) > _EPSILON
        )
        if later:
            if item.height > clearances.height_to_rod:
                found.append(
                    RuleWarning(
                        "too_tall_rod",
                        (item.id, *later),
                        f"{item.id} is {item.height:g} mm tall and prints before"
                        f" {', '.join(later)} in its Y band. The gantry rod clears"
                        f" {clearances.height_to_rod:g} mm.",
                        HEIGHT_SOURCE,
                    )
                )
        elif k == last:
            if item.height > clearances.printable_height:
                found.append(
                    RuleWarning(
                        "too_tall_printable",
                        (item.id,),
                        f"{item.id} is {item.height:g} mm tall. The printer prints up to"
                        f" {clearances.printable_height:g} mm.",
                        HEIGHT_SOURCE,
                    )
                )
        elif item.height > clearances.height_to_lid:
            found.append(
                RuleWarning(
                    "too_tall_lid",
                    (item.id,),
                    f"{item.id} is {item.height:g} mm tall and does not print last. The"
                    f" toolhead clears {clearances.height_to_lid:g} mm under the lid.",
                    HEIGHT_SOURCE,
                )
            )
    return found
