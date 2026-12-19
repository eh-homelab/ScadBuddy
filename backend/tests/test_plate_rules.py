"""`scadbuddy.render.plate_rules`: Bambu Studio's by-object rules and each printer's
clearances (#6274).

Each case below is also a file under `tests/vectors/plate_rules/` (`{input, expected}`,
the printer's clearances written into the input), so a port of the rules runs the same
cases. To write them again after a deliberate change, run this file with
``UPDATE_PLATE_RULE_VECTORS=1`` and commit the files.

The menorah cases are ORD-2026-2 as the owner laid it out on #6246: three plates, at most
five tall candles a plate, their Y bands 71.24 mm apart and the candles staggered in X by
103 mm. The comment gives those distances, the heights and the order on each plate, not
each object's place; the footprints and places here are made to match them (a candle
21 mm square, so its band, 21 + 50 mm, clears the next one's).
"""

from __future__ import annotations

import json
import os
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any

import pytest

from scadbuddy.render import plate_rules
from scadbuddy.render.plate_profiles import CLEARANCES, Clearances
from scadbuddy.render.plate_rules import (
    BAMBU_STUDIO_VERSION,
    PrintSequence,
    Rule,
    RuleObject,
    check_plate,
    clearances_for,
    clearances_from_presets,
    obj_distance,
)
from scadbuddy.slicing.profiles import Profiles
from tests.conftest import SLICER_PROFILES_DIR

VECTORS = Path(__file__).resolve().parent / "vectors" / "plate_rules"
UPDATE = os.environ.get("UPDATE_PLATE_RULE_VECTORS") == "1"

H2C = "Bambu Lab H2C"
#: The H2C's grow distance for objects taller than its nozzle_height (4 mm).
H2C_DISTANCE = 0.5 * 96 - 0.1


def box(name: str, x: float, y: float, width: float, depth: float, height: float) -> RuleObject:
    """An object whose hull is the rectangle from (x, y), ``width`` by ``depth``."""
    return RuleObject(
        name,
        ((x, y), (x + width, y), (x + width, y + depth), (x, y + depth)),
        height,
    )


@dataclass(frozen=True)
class Case:
    name: str
    about: str
    objects: tuple[RuleObject, ...]
    sequence: PrintSequence
    obj_distance: float
    warnings: tuple[tuple[Rule, tuple[str, ...]], ...] = ()
    printer: str = H2C
    skirt_mm: float = 0.0
    wrapping_detection: bool = False


#: A candle's footprint, mm, and the pitch of the bands and the stagger (#6246).
CANDLE = 21.0
BAND_PITCH = 71.24
STAGGER = 103.0


def candles(first: int, heights: list[float]) -> list[RuleObject]:
    """Five or fewer candles in their own Y bands, staggered in X."""
    return [
        box(f"candle {first + k}", 40 + STAGGER * (k % 2), 10 + BAND_PITCH * k, CANDLE, CANDLE, h)
        for k, h in enumerate(heights)
    ]


def crowded_candles() -> list[RuleObject]:
    """All ten candles on one plate, staggered as before but 30 mm apart in Y."""
    return [
        box(f"candle {k}", 40 + STAGGER * (k % 2), 10 + 30 * k, CANDLE, CANDLE, 65.5 + 2 * k)
        for k in range(10)
    ]


def crowded_warnings() -> tuple[tuple[Rule, tuple[str, ...]], ...]:
    """Each candle is under 95.8 mm from the next one (82 mm in X, 9 in Y) and the one
    after (39 mm in Y); its band (71 mm) meets the bands of those two, which print
    after it, and every candle is taller than the rod."""
    hull: list[tuple[Rule, tuple[str, ...]]] = []
    for k in range(10):
        for i in (k - 2, k - 1):
            if i >= 0:
                hull.append(("hull_clearance", (f"candle {i}", f"candle {k}")))
    rod: list[tuple[Rule, tuple[str, ...]]] = [
        ("too_tall_rod", (f"candle {k}", *(f"candle {i}" for i in (k + 1, k + 2) if i < 10)))
        for k in range(9)
    ]
    return (*hull, *rod)


CASES: tuple[Case, ...] = (
    Case(
        "hull_95_apart",
        "Two 30 mm objects 95 mm apart in X on the H2C: under 2 x 47.9 mm.",
        (box("a", 50, 100, 20, 20, 30), box("b", 165, 100, 20, 20, 30)),
        "by object",
        H2C_DISTANCE,
        (("hull_clearance", ("a", "b")),),
    ),
    Case(
        "hull_96_apart",
        "The same objects 96 mm apart: clear.",
        (box("a", 50, 100, 20, 20, 30), box("b", 166, 100, 20, 20, 30)),
        "by object",
        H2C_DISTANCE,
    ),
    Case(
        "hull_by_layer",
        "By layer the hulls are not checked.",
        (box("a", 50, 100, 20, 20, 30), box("b", 80, 100, 20, 20, 30)),
        "by layer",
        H2C_DISTANCE,
    ),
    Case(
        "short_objects_3_apart",
        "Objects lower than nozzle_height (4 mm) need only the nozzle: 2 x 1.9 mm.",
        (box("a", 50, 100, 20, 20, 3), box("b", 73, 100, 20, 20, 3)),
        "by object",
        0.5 * 4 - 0.1,
        (("hull_clearance", ("a", "b")),),
    ),
    Case(
        "short_objects_4_apart",
        "The same objects 4 mm apart: clear.",
        (box("a", 50, 100, 20, 20, 3), box("b", 74, 100, 20, 20, 3)),
        "by object",
        0.5 * 4 - 0.1,
    ),
    Case(
        "one_tall_object_is_not_short",
        "One object at nozzle_height makes the plate not short: 95.8 mm.",
        (box("a", 50, 100, 20, 20, 3), box("b", 120, 100, 20, 20, 4)),
        "by object",
        H2C_DISTANCE,
        (("hull_clearance", ("a", "b")),),
    ),
    Case(
        "skirt_adds",
        "A 10 mm skirt grows each hull by 5 mm more: 100 mm apart is under 2 x 52.9.",
        (box("a", 50, 100, 20, 20, 30), box("b", 170, 100, 20, 20, 30)),
        "by object",
        max(H2C_DISTANCE + 5, 10),
        (("hull_clearance", ("a", "b")),),
        skirt_mm=10,
    ),
    Case(
        "tall_before_overlapping_band",
        "A 70 mm object prints before a 30 mm one whose band overlaps its own: the rod.",
        (box("a", 50, 100, 20, 20, 70), box("b", 200, 130, 20, 20, 30)),
        "by object",
        H2C_DISTANCE,
        (("too_tall_rod", ("a", "b")),),
    ),
    Case(
        "tall_last",
        "The same objects with the tall one last: clear.",
        (box("b", 200, 130, 20, 20, 30), box("a", 50, 100, 20, 20, 70)),
        "by object",
        H2C_DISTANCE,
    ),
    Case(
        "tall_before_separate_band",
        "A 70 mm object before one whose band does not meet its own: the lid only.",
        (box("a", 50, 100, 20, 20, 70), box("b", 200, 200, 20, 20, 30)),
        "by object",
        H2C_DISTANCE,
    ),
    Case(
        "over_lid_not_last",
        "A 250 mm object that does not print last passes the lid (201 mm).",
        (box("a", 50, 20, 20, 20, 250), box("b", 200, 200, 20, 20, 30)),
        "by object",
        H2C_DISTANCE,
        (("too_tall_lid", ("a",)),),
    ),
    Case(
        "over_lid_last",
        "The 250 mm object last: printable_height (325 mm) applies.",
        (box("b", 200, 200, 20, 20, 30), box("a", 50, 20, 20, 20, 250)),
        "by object",
        H2C_DISTANCE,
    ),
    Case(
        "over_printable_last",
        "A 330 mm object last passes printable_height.",
        (box("b", 200, 200, 20, 20, 30), box("a", 50, 20, 20, 20, 330)),
        "by object",
        H2C_DISTANCE,
        (("too_tall_printable", ("a",)),),
    ),
    Case(
        "wrapping_by_object",
        "An object in the H2C's wrapping area, by object: a warning (spec assumption 11).",
        (box("a", 150, 300, 20, 15, 10),),
        "by object",
        H2C_DISTANCE,
        (("wrapping_exclude", ("a",)),),
    ),
    Case(
        "wrapping_by_layer_detection_on",
        "The same object by layer with wrapping detection on.",
        (box("a", 150, 300, 20, 15, 10),),
        "by layer",
        H2C_DISTANCE,
        (("wrapping_exclude", ("a",)),),
        wrapping_detection=True,
    ),
    Case(
        "wrapping_by_layer_detection_off",
        "By layer with wrapping detection off, the area is free.",
        (box("a", 150, 300, 20, 15, 10),),
        "by layer",
        H2C_DISTANCE,
    ),
    Case(
        "wrapping_detection_by_object",
        "Wrapping detection on, by object, two objects: the slicer refuses the setting.",
        (box("a", 50, 100, 20, 20, 30), box("b", 166, 100, 20, 20, 30)),
        "by object",
        H2C_DISTANCE,
        (("wrapping_detection_by_object", ()),),
        wrapping_detection=True,
    ),
    Case(
        "wrapping_detection_by_object_one_object",
        "Wrapping detection on, by object, one object: the slicer allows it.",
        (box("a", 50, 100, 20, 20, 30),),
        "by object",
        H2C_DISTANCE,
        wrapping_detection=True,
    ),
    Case(
        "wrapping_detection_by_layer",
        "Wrapping detection on, by layer, two objects: the slicer allows it.",
        (box("a", 50, 100, 20, 20, 30), box("b", 166, 100, 20, 20, 30)),
        "by layer",
        H2C_DISTANCE,
        wrapping_detection=True,
    ),
    Case(
        "wrapping_touch",
        "An object that only touches the wrapping area's edge is clear.",
        (box("a", 150, 290, 20, 20, 10),),
        "by object",
        H2C_DISTANCE,
    ),
    Case(
        "bed_exclude_by_object",
        "An object in the P1S's front-left cutout, by object.",
        (box("a", 10, 10, 20, 20, 10),),
        "by object",
        0.5 * 68 - 0.1,
        (("bed_exclude", ("a",)),),
        printer="Bambu Lab P1S",
    ),
    Case(
        "bed_exclude_by_layer",
        "The same object by layer.",
        (box("a", 10, 10, 20, 20, 10),),
        "by layer",
        0.5 * 68 - 0.1,
        (("bed_exclude", ("a",)),),
        printer="Bambu Lab P1S",
    ),
    Case(
        "menorah_plate_1",
        "ORD-2026-2 plate 1: the base (29 mm) first, then the cradle (54 mm).",
        (box("base", 40, 20, 200, 60, 29), box("cradle", 40, 180, 200, 80, 54)),
        "by object",
        H2C_DISTANCE,
    ),
    Case(
        "menorah_plate_2",
        "ORD-2026-2 plate 2: the flames and the plug (27 mm) first, then 5 candles.",
        (
            box("flames", 262, 20, 60, 60, 27),
            box("plug", 277, 180, 30, 30, 27),
            *candles(1, [65.5, 67.5, 69.5, 71.5, 73.5]),
        ),
        "by object",
        H2C_DISTANCE,
    ),
    Case(
        "menorah_plate_3",
        "ORD-2026-2 plate 3: 5 candles.",
        tuple(candles(6, [75.5, 77.5, 79.5, 81.5, 83.5])),
        "by object",
        H2C_DISTANCE,
    ),
    Case(
        "menorah_one_plate",
        "All 10 candles on one plate: too close, and too tall for the rod.",
        tuple(crowded_candles()),
        "by object",
        H2C_DISTANCE,
        crowded_warnings(),
    ),
)


def _clearances(case: Case) -> Clearances:
    found = clearances_for(case.printer)
    assert found is not None
    return found


def _vector(case: Case) -> dict[str, Any]:
    """The case as its file holds it: JSON's lists where the case has tuples."""
    vector: dict[str, Any] = json.loads(json.dumps(_raw_vector(case)))
    return vector


def _raw_vector(case: Case) -> dict[str, Any]:
    return {
        "about": case.about,
        "input": {
            "printer": case.printer,
            "clearances": asdict(_clearances(case)),
            "sequence": case.sequence,
            "skirt_mm": case.skirt_mm,
            "wrapping_detection": case.wrapping_detection,
            "objects": [
                {"id": item.id, "hull": [list(point) for point in item.hull], "height": item.height}
                for item in case.objects
            ],
        },
        "expected": {
            "obj_distance": round(case.obj_distance, 6),
            "warnings": [{"rule": rule, "objects": list(ids)} for rule, ids in case.warnings],
        },
    }


@pytest.mark.parametrize("case", CASES, ids=lambda case: case.name)
def test_case(case: Case) -> None:
    clearances = _clearances(case)
    found = check_plate(
        case.objects,
        sequence=case.sequence,
        clearances=clearances,
        skirt_mm=case.skirt_mm,
        wrapping_detection=case.wrapping_detection,
    )
    assert [(w.rule, w.objects) for w in found] == list(case.warnings)
    distance = obj_distance(case.objects, clearances, case.skirt_mm, case.sequence == "by object")
    assert distance == pytest.approx(case.obj_distance)
    tag = f"https://github.com/bambulab/BambuStudio/blob/v{BAMBU_STUDIO_VERSION}/"
    assert all(w.source.startswith(tag) and w.detail for w in found)


def test_the_vector_files_are_the_cases() -> None:
    """Each case's file says what the case says; no file is left from a case removed."""
    if UPDATE:
        VECTORS.mkdir(parents=True, exist_ok=True)
        for stale in VECTORS.glob("*.json"):
            stale.unlink()
        for case in CASES:
            text = json.dumps(_vector(case), indent=2) + "\n"
            (VECTORS / f"{case.name}.json").write_text(text, encoding="utf-8")
    assert sorted(path.stem for path in VECTORS.glob("*.json")) == sorted(c.name for c in CASES)
    for case in CASES:
        written = json.loads((VECTORS / f"{case.name}.json").read_text(encoding="utf-8"))
        assert written == _vector(case), f"{case.name}: run with UPDATE_PLATE_RULE_VECTORS=1"


@pytest.mark.parametrize("path", sorted(VECTORS.glob("*.json")), ids=lambda path: path.stem)
def test_a_vector_file_runs_as_written(path: Path) -> None:
    """The files alone, as a port reads them: the clearances from the input."""
    vector = json.loads(path.read_text(encoding="utf-8"))
    given, expected = vector["input"], vector["expected"]
    raw = given["clearances"]
    clearances = Clearances(
        **{
            key: value
            for key, value in raw.items()
            if key not in ("bed_exclude", "wrapping_exclude")
        },
        bed_exclude=tuple(tuple(tuple(p) for p in area) for area in raw["bed_exclude"]),
        wrapping_exclude=tuple(tuple(tuple(p) for p in area) for area in raw["wrapping_exclude"]),
    )
    objects = [
        RuleObject(o["id"], tuple((x, y) for x, y in o["hull"]), o["height"])
        for o in given["objects"]
    ]
    found = check_plate(
        objects,
        sequence=given["sequence"],
        clearances=clearances,
        skirt_mm=given["skirt_mm"],
        wrapping_detection=given["wrapping_detection"],
    )
    assert [{"rule": w.rule, "objects": list(w.objects)} for w in found] == expected["warnings"]
    distance = obj_distance(
        objects, clearances, given["skirt_mm"], given["sequence"] == "by object"
    )
    assert distance == pytest.approx(expected["obj_distance"])


def test_h2c_values() -> None:
    h2c = clearances_for(H2C)
    assert h2c is not None
    assert h2c.max_radius == 96
    assert h2c.radius == 49
    assert h2c.height_to_rod == 47.4
    assert h2c.height_to_lid == 201
    assert h2c.dist_to_rod == 50
    assert h2c.nozzle_height == 4
    assert h2c.printable_height == 325
    assert h2c.bed_exclude == ()
    assert h2c.wrapping_exclude == (((145, 310), (251, 310), (251, 326), (145, 326)),)


def test_clearances_for_takes_the_names_plate_for_takes() -> None:
    assert clearances_for("H2C") == clearances_for("Bambu Lab H2C 0.4 nozzle") == CLEARANCES[H2C]
    assert clearances_for("no such printer") is None
    assert clearances_for(None) is None


def test_the_skirt_adds_only_by_object() -> None:
    h2c = CLEARANCES[H2C]
    tall = [box("a", 0, 0, 10, 10, 30)]
    assert obj_distance(tall, h2c, 10, by_object=True) == pytest.approx(52.9)
    assert obj_distance(tall, h2c, 120, by_object=True) == pytest.approx(120)
    assert obj_distance(tall, h2c, 10, by_object=False) == pytest.approx(47.9)


def _write_tree(root: Path, presets: dict[str, dict[str, Any]]) -> None:
    (root / "BBL" / "machine").mkdir(parents=True)
    listing = []
    for name, doc in presets.items():
        (root / "BBL" / "machine" / f"{name}.json").write_text(
            json.dumps({"name": name, **doc}), encoding="utf-8"
        )
        listing.append({"name": name, "sub_path": f"machine/{name}.json"})
    (root / "BBL.json").write_text(
        json.dumps({"version": "1", "machine_list": listing}), encoding="utf-8"
    )
    (root / "VERSION").write_text(BAMBU_STUDIO_VERSION + "\n", encoding="utf-8")


#: The H2C's values as its presets state them, strings as the profiles hold them.
H2C_VALUES = {
    "extruder_clearance_max_radius": "90",
    "extruder_clearance_radius": "49",
    "extruder_clearance_height_to_rod": "47.4",
    "extruder_clearance_height_to_lid": "201",
    "extruder_clearance_dist_to_rod": "50",
    "nozzle_height": "4",
    "printable_height": "325",
    "wrapping_exclude_area": ["145x310", "251x310", "251x326", "145x326"],
}


def test_the_tree_wins_over_the_table(tmp_path: Path) -> None:
    """A tree under ``root`` is read, ``inherits`` applied; its value (90 here) is what
    ``clearances_for`` gives, not the table's."""
    _write_tree(
        tmp_path,
        {
            "fdm_test_common": {"type": "machine", **H2C_VALUES},
            "Bambu Lab H2C 0.4 nozzle": {
                "type": "machine",
                "inherits": "fdm_test_common",
                "printer_model": H2C,
            },
        },
    )
    found = clearances_for("H2C", root=tmp_path)
    assert found is not None
    assert found.max_radius == 90
    assert found.wrapping_exclude == CLEARANCES[H2C].wrapping_exclude
    assert clearances_for("H2C", root=tmp_path / "absent") == CLEARANCES[H2C]


def test_nozzle_presets_that_disagree_are_refused() -> None:
    model = {"printer_model": H2C, **H2C_VALUES}
    with pytest.raises(ValueError, match="Bambu Lab H2C"):
        clearances_from_presets([model, {**model, "nozzle_height": "5"}])


def test_bed_exclude_area_is_a_rectangle_each_four_points() -> None:
    found = clearances_from_presets(
        [
            {
                "printer_model": "two cutouts",
                **H2C_VALUES,
                "bed_exclude_area": [
                    "0x0",
                    "10x0",
                    "10x10",
                    "0x10",
                    "50x0",
                    "60x0",
                    "60x10",
                    "50x10",
                ],
            }
        ]
    )
    assert found["two cutouts"].bed_exclude == (
        ((0, 0), (10, 0), (10, 10), (0, 10)),
        ((50, 0), (60, 0), (60, 10), (50, 10)),
    )


@pytest.mark.requires_slicer_profiles
def test_the_table_is_the_image_tree() -> None:
    """The fallback table is the image's own tree, and the rules were read at the tag the
    image ships. After a Bambu Studio bump: read the rules again at the new tag, move
    ``BAMBU_STUDIO_VERSION``, and run ``scripts/generate_plate_profiles.py <version>``."""
    profiles = Profiles(SLICER_PROFILES_DIR)
    assert profiles.version == BAMBU_STUDIO_VERSION
    assert plate_rules._tree_clearances(SLICER_PROFILES_DIR) == CLEARANCES
