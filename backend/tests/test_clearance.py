"""#956: the by-object clearance pre-check, a warning and never a refusal."""

from __future__ import annotations

import io
import zipfile
from dataclasses import replace
from pathlib import Path
from typing import Any, ClassVar, cast

import numpy as np
import pytest
import trimesh

from scadbuddy.bambuddy import clearance
from scadbuddy.bambuddy.clearance import (
    PlacedObject,
    check_plates,
    clearance_for,
    clearance_warnings,
    placed_objects,
    placed_objects_by_plate,
)
from scadbuddy.bambuddy.print_run import PreparedRun, PrintRunRequest, _sequence_clearance
from scadbuddy.bambuddy.print_source import PrintSource
from scadbuddy.render import bambu3mf
from scadbuddy.render.bambu3mf import PlateParts, write_plates_3mf
from scadbuddy.render.paint import single_code
from scadbuddy.render.read_budget import ReadBudget
from scadbuddy.render.split import ColourPart, Paint

H2C = clearance_for("H2C")


def _box(name: str, x: float, height: float = 10.0) -> PlacedObject:
    return PlacedObject(name, (x, 0.0, 0.0), (x + 20.0, 20.0, height))


def _at(x: float, height: float) -> np.ndarray:
    matrix = np.eye(4)
    matrix[:3, 3] = (x, 0, height / 2)
    return matrix


def two_objects_3mf(out: Path, *, apart: float, height: float = 10.0, plates: int = 1) -> bytes:
    """Two 20 mm boxes ``apart`` mm apart edge to edge, each its own object, on each of
    ``plates`` plates."""
    parts = tuple(
        ColourPart(
            index,
            f"Box {index}",
            "#FF6AC1",
            trimesh.creation.box(extents=(20, 20, height), transform=_at(x, height)),
        )
        for index, x in ((1, 0.0), (2, 20.0 + apart))
    )
    write_plates_3mf(
        [PlateParts(parts, (1, 1), (1, 2))] * plates,
        ["#FF6AC1"],
        out,
        thumbnails=None,
        model_name="bins",
    )
    return out.read_bytes()


def test_the_h2c_clearances_come_from_its_machine_profile() -> None:
    assert H2C is not None
    assert (H2C.radius, H2C.height_to_rod, H2C.height_to_lid) == (49.0, 47.4, 201.0)
    assert clearance_for("Bambu Lab H2C 0.4 nozzle") == H2C
    assert clearance_for("No Such Printer") is None


def test_objects_closer_than_the_toolhead_warn() -> None:
    assert H2C is not None
    [warning] = clearance_warnings([_box("A", 0), _box("B", 30)], H2C)
    assert warning.kind == "sequence-clearance"
    assert "A and B are 10 mm apart" in warning.message
    assert "49 mm" in warning.message


def test_objects_far_enough_apart_and_short_say_nothing() -> None:
    assert H2C is not None
    assert clearance_warnings([_box("A", 0), _box("B", 80)], H2C) == []


def test_one_object_clears_everything() -> None:
    """#3223: one object is the last printed, which Bambu Studio holds only to the
    printable height, not to the lid."""
    assert H2C is not None
    assert clearance_warnings([_box("A", 0, height=300)], H2C) == []


def test_an_objects_height_is_its_top_above_the_bed() -> None:
    """#3223: the gantry and lid limits are about how high an object's top sits, not
    its extent: one lifted off the bed is as tall as its top, one sunk below it is cut."""
    lifted = PlacedObject("lifted", (0.0, 0.0, 30.0), (20.0, 20.0, 50.0))
    sunk = PlacedObject("sunk", (100.0, 0.0, -20.0), (120.0, 20.0, 40.0))
    assert (lifted.height, sunk.height) == (50.0, 40.0)
    assert H2C is not None
    # 20 and 60 mm in extent, but only the lifted one's top is past the 47.4 mm gantry.
    [warning] = clearance_warnings([lifted, sunk, _box("C", 200, 48)], H2C)
    assert "lifted, C" in warning.message


def test_only_one_object_may_pass_under_the_gantry() -> None:
    assert H2C is not None
    one_tall = [_box("A", 0, 60), _box("B", 100)]
    two_tall = [_box("A", 0, 60), _box("B", 100, 50)]
    assert clearance_warnings(one_tall, H2C) == []
    [warning] = clearance_warnings(two_tall, H2C)
    assert "only one object may be taller than 47.4 mm" in warning.message
    assert "A, B" in warning.message


def test_an_object_past_the_lid_warns() -> None:
    assert H2C is not None
    [*_, warning] = clearance_warnings([_box("A", 0, 210), _box("B", 100)], H2C)
    assert "A is 210 mm tall" in warning.message


def test_the_writers_objects_are_read_where_they_sit(tmp_path: Path) -> None:
    payload = two_objects_3mf(tmp_path / "bins.3mf", apart=15)
    objects = placed_objects(payload, 1)
    assert [obj.name for obj in objects] == ["bins (object 1)", "bins (object 2)"]
    gap = objects[1].low[0] - objects[0].high[0]
    assert abs(gap - 15) < 1e-6
    assert all(abs(obj.height - 10) < 1e-6 for obj in objects)
    assert placed_objects(payload, 2) == []


def _fan_out_3mf(levels: int, fan: int) -> bytes:
    """One build item whose object names the next level ``fan`` times, ``levels`` deep,
    ending in one triangle: read naively, ``fan ** levels`` meshes."""
    core = "http://schemas.microsoft.com/3dmanufacturing/core/2015/02"
    objects = [
        '<object id="1" type="model"><mesh><vertices>'
        '<vertex x="0" y="0" z="0"/><vertex x="10" y="0" z="0"/><vertex x="0" y="10" z="5"/>'
        '</vertices><triangles><triangle v1="0" v2="1" v3="2"/></triangles></mesh></object>'
    ]
    for level in range(2, levels + 2):
        components = "".join(
            f'<component objectid="{level - 1}" transform="1 0 0 0 1 0 0 0 1 {i} 0 0"/>'
            for i in range(fan)
        )
        objects.append(
            f'<object id="{level}" type="model"><components>{components}</components></object>'
        )
    model = (
        f'<model xmlns="{core}" unit="millimeter"><resources>{"".join(objects)}</resources>'
        f'<build><item objectid="{levels + 1}"/></build></model>'
    )
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        archive.writestr("3D/3dmodel.model", model)
    return buffer.getvalue()


def test_an_object_named_many_times_is_read_once() -> None:
    """A security review's fan-out: 40 components a level, 6 levels, is 4e9 meshes read
    naively; each object's box is read once, so it is 7."""
    [obj] = placed_objects(_fan_out_3mf(levels=6, fan=40), 1)
    assert obj.low == (0.0, 0.0, 0.0)
    assert obj.high == (10.0 + 6 * 39, 10.0, 5.0)


def test_a_file_past_the_read_budget_is_not_checked() -> None:
    with pytest.raises(ValueError, match="read budget"):
        placed_objects(_fan_out_3mf(levels=6, fan=2), 1, ReadBudget(max_visits=3))


def test_a_model_file_is_held_to_the_one_file_cap_whatever_the_budget(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(clearance, "MAX_UNCOMPRESSED_BYTES", 100)
    with pytest.raises(ValueError, match="read budget"):
        placed_objects(_fan_out_3mf(levels=1, fan=1), 1, ReadBudget.widest())


def test_every_plate_is_read_in_one_pass_of_the_file(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#2875 review: each plate re-opened and re-parsed every model file under a fresh
    budget, so an N-plate check did N times the work the budget meant to cap."""
    parts = [
        ColourPart(1, f"Box {n}", "#FF6AC1", trimesh.creation.box(extents=(20, 20, 10)))
        for n in (1, 2)
    ]
    out = tmp_path / "two-plates.3mf"
    write_plates_3mf(
        [PlateParts((parts[0],), (1,)), PlateParts((parts[1],), (1,))],
        ["#FF6AC1"],
        out,
        thumbnails=None,
    )
    parsed: list[str] = []
    real = bambu3mf.parse_model

    def counting(archive: zipfile.ZipFile, name: str, *args: Any, **kwargs: Any) -> Any:
        parsed.append(name)
        return real(archive, name, *args, **kwargs)

    monkeypatch.setattr(clearance, "parse_model", counting)

    by_plate = placed_objects_by_plate(out.read_bytes(), [1, 2])

    assert [len(by_plate[1]), len(by_plate[2])] == [1, 1]
    assert len(parsed) == len(set(parsed))


def test_a_component_naming_a_file_the_archive_lacks_is_a_value_error() -> None:
    core = "http://schemas.microsoft.com/3dmanufacturing/core/2015/02"
    production = "http://schemas.microsoft.com/3dmanufacturing/production/2015/06"
    model = (
        f'<model xmlns="{core}" xmlns:p="{production}" unit="millimeter"><resources>'
        '<object id="1" type="model"><components>'
        '<component p:path="/3D/Objects/missing.model" objectid="1"/>'
        '</components></object></resources><build><item objectid="1"/></build></model>'
    )
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        archive.writestr("3D/3dmodel.model", model)

    with pytest.raises(ValueError, match="does not hold"):
        placed_objects(buffer.getvalue(), 1)


def _repeated_items_3mf(items: int) -> bytes:
    """One small object placed ``items`` times by repeated build items (#3251)."""
    core = "http://schemas.microsoft.com/3dmanufacturing/core/2015/02"
    model = (
        f'<model xmlns="{core}" unit="millimeter"><resources>'
        '<object id="1" type="model"><mesh><vertices>'
        '<vertex x="0" y="0" z="0"/><vertex x="10" y="0" z="0"/><vertex x="0" y="10" z="5"/>'
        '</vertices><triangles><triangle v1="0" v2="1" v3="2"/></triangles></mesh></object>'
        f"</resources><build>{'<item objectid="1"/>' * items}</build></model>"
    )
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        archive.writestr("3D/3dmodel.model", model)
    return buffer.getvalue()


def test_each_build_item_costs_a_visit_though_its_box_is_read_once() -> None:
    """#3251: the box read is cached, so only the first of many items naming one object
    was charged, and the rest were free."""
    assert len(placed_objects(_repeated_items_3mf(5), 1, ReadBudget(max_visits=10))) == 5
    with pytest.raises(ValueError, match="read budget"):
        placed_objects(_repeated_items_3mf(50), 1, ReadBudget(max_visits=10))


def test_a_file_placing_more_objects_than_the_budget_is_not_checked() -> None:
    """#3251: every placed item is an object the pairwise check compares with every
    other, so a file is held to the read budget's object count too."""
    most = ReadBudget().max_objects
    assert len(placed_objects(_repeated_items_3mf(most), 1)) == most
    with pytest.raises(ValueError, match="read budget"):
        placed_objects(_repeated_items_3mf(most + 1), 1)


async def test_a_run_s_clearance_is_judged_against_its_resolved_printer(tmp_path: Path) -> None:
    """#3024 review: the clearance reads the same printer as the plate warnings. 40 mm
    apart is inside an H2C's 49 mm toolhead radius but clear of an H2S's 30 mm."""
    payload = two_objects_3mf(tmp_path / "bins.3mf", apart=40)

    class Source:
        print_settings: ClassVar[dict[str, Any]] = {}

        async def fetched_3mf(self, client: object) -> bytes:
            return payload

    request = PrintRunRequest.model_construct(print_sequence="by object")

    async def judged(model: str | None) -> list[str]:
        prepared = PreparedRun(
            plate_ids=[1],
            printer_id=1,
            catalogue=None,
            printer_status=None,
            printer_model=model,
        )
        _, warnings = await _sequence_clearance(
            cast(Any, None), cast(PrintSource, Source()), request, prepared
        )
        return [warning.message for warning in warnings]

    assert await judged("Bambu Lab H2S") == []
    assert len(await judged("Bambu Lab H2C")) == 1
    # A run accepted before the model was kept is judged as before.
    assert len(await judged(None)) == 1


def _plate_3mf(out: Path, plates: list[PlateParts]) -> bytes:
    write_plates_3mf(plates, ["#FF6AC1", "#00AEEF"], out, thumbnails=None, model_name="menorah")
    return out.read_bytes()


def _part(index: int, x: float = 0.0) -> ColourPart:
    return ColourPart(
        index,
        f"Part {index}",
        "#FF6AC1" if index == 1 else "#00AEEF",
        trimesh.creation.box(extents=(20, 20, 10), transform=_at(x, 10)),
    )


def one_object_two_colours_3mf(out: Path) -> bytes:
    """One plate that is one object of two colour parts, as a template's own render
    writes it (#6781)."""
    return _plate_3mf(out, [PlateParts((_part(1), _part(2, 30)), (1, 2))])


def test_a_plate_of_one_multi_colour_object_warns_that_by_object_does_nothing(
    tmp_path: Path,
) -> None:
    """#6781: a template's multi-plate render writes each plate as one object with a part
    per colour. By object has no effect there, and the slicer swaps filament every layer."""
    one_object = PlateParts((_part(1), _part(2, 30)), (1, 2))
    payload = _plate_3mf(tmp_path / "menorah.3mf", [one_object, one_object])

    _, warnings = check_plates(payload, [2], None)

    [warning] = warnings
    assert warning.kind == "by-object-one-object"
    assert warning.plate_id == 2
    assert warning.message.startswith("Plate 2: ")
    assert "2 colours" in warning.message
    assert "Arrange" in warning.message
    assert "by layer" in warning.message


def test_one_colour_objects_and_plates_of_several_objects_say_nothing_of_it(
    tmp_path: Path,
) -> None:
    """#6781: one object of one colour prints the same either way, and several objects
    are what by object is for."""
    single_colour = PlateParts((_part(1),), (1,))
    two_objects = PlateParts((_part(1), _part(2, 80)), (1, 2), (1, 2))
    payload = _plate_3mf(tmp_path / "mixed.3mf", [single_colour, two_objects])

    _, warnings = check_plates(payload, [1, 2], None)

    assert warnings == []


def _painted_part(painted: bool) -> ColourPart:
    """One part of filament 1 whose first faces are painted with filament 2, or left
    unpainted (#6797)."""
    part = _part(1)
    faces = len(part.mesh.faces)
    codes = tuple(single_code(2) if painted and face < 4 else "" for face in range(faces))
    return replace(part, paint=Paint(codes, ("#FF6AC1", "#00AEEF")))


def test_a_one_part_object_painted_in_a_second_colour_warns(tmp_path: Path) -> None:
    """#6797: a single part whose second colour comes from painting prints layer by
    layer just as two colour parts do, so by object has no effect on it either."""
    payload = _plate_3mf(tmp_path / "painted.3mf", [PlateParts((_painted_part(True),), (1,))])

    _, warnings = check_plates(payload, [1], None)

    [warning] = warnings
    assert warning.kind == "by-object-one-object"
    assert "2 colours" in warning.message


def test_an_unpainted_one_colour_object_says_nothing_of_it(tmp_path: Path) -> None:
    """#6797: a part with paint codes that name no other filament stays one colour."""
    payload = _plate_3mf(tmp_path / "plain.3mf", [PlateParts((_painted_part(False),), (1,))])

    _, warnings = check_plates(payload, [1], None)

    assert warnings == []


def test_a_part_stating_extruder_zero_prints_in_its_objects_filament(tmp_path: Path) -> None:
    """claude-review on #6803: in Bambu Studio a part's ``extruder`` 0 means the
    object's own, as `objects3mf._extruder` reads it. An object of filament 1 whose
    parts state "1" and "0" is one colour, so it gets no by-object warning."""
    payload = one_object_two_colours_3mf(tmp_path / "menorah.3mf")
    with zipfile.ZipFile(io.BytesIO(payload)) as archive:
        settings = archive.read(bambu3mf.MODEL_SETTINGS_NAME).decode()
    stated = settings.replace(
        '<metadata key="extruder" value="2"/>', '<metadata key="extruder" value="0"/>'
    )
    assert stated != settings
    zeroed = bambu3mf.rezipped(payload, {bambu3mf.MODEL_SETTINGS_NAME: stated.encode()})

    _, warnings = check_plates(zeroed, [1], None)

    assert warnings == []


def _settings_edited(payload: bytes, old: str, new: str) -> bytes:
    """``payload`` with every ``old`` in its ``model_settings.config`` made ``new``."""
    with zipfile.ZipFile(io.BytesIO(payload)) as archive:
        settings = archive.read(bambu3mf.MODEL_SETTINGS_NAME).decode()
    edited = settings.replace(old, new)
    assert edited != settings
    return bambu3mf.rezipped(payload, {bambu3mf.MODEL_SETTINGS_NAME: edited.encode()})


def test_painting_past_the_digit_budget_is_left_out(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#6823: decoding a paint code costs a pure-Python step per bit, so the distinct
    codes' digits are capped as the slot hints cap them. Past the cap the painting is
    left out, and only the stated filaments count."""
    payload = _plate_3mf(tmp_path / "painted.3mf", [PlateParts((_painted_part(True),), (1,))])
    monkeypatch.setattr(clearance, "MAX_HINT_PAINT_DIGITS", 0)

    by_plate, warnings = check_plates(payload, [1], None)

    assert warnings == []
    assert [obj.extruders for obj in by_plate[1]] == [frozenset({1})]


def test_painting_decoded_before_the_budget_ran_out_is_kept(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """claude-review on #6832: the object whose codes pass the budget, and every object
    after it, count their stated filaments only; an object decoded before keeps its
    painting. Plate 1's object is painted with filament 2 (code "8", one digit); plate
    2's with filament 3 (code "0C", two more), past a budget of one digit."""
    first = _painted_part(True)
    second = _part(1)
    faces = len(second.mesh.faces)
    codes = tuple(single_code(3) if face < 4 else "" for face in range(faces))
    colours = ("#FF6AC1", "#00AEEF", "#FFD700")
    second = replace(second, paint=Paint(codes, colours))
    out = tmp_path / "two.3mf"
    write_plates_3mf(
        [PlateParts((first,), (1,)), PlateParts((second,), (1,))],
        list(colours),
        out,
        thumbnails=None,
        model_name="menorah",
    )
    payload = out.read_bytes()
    monkeypatch.setattr(clearance, "MAX_HINT_PAINT_DIGITS", len(single_code(2)))

    by_plate, _ = check_plates(payload, [1, 2], None)

    assert [obj.extruders for obj in by_plate[1]] == [frozenset({1, 2})]
    assert [obj.extruders for obj in by_plate[2]] == [frozenset({1})]


def test_on_one_plate_the_object_decoded_first_keeps_its_painting(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """claude-review on #6837: within one plate too, the first object keeps its
    painting (filament 2, code "8", one digit) and the second, whose code "0C" passes a
    one-digit budget, counts only what the file states, which here is nothing. With no
    ``model_settings.config`` the one plate holds every build item."""
    core = "http://schemas.microsoft.com/3dmanufacturing/core/2015/02"

    def painted(object_id: int, x: int, code: str) -> str:
        return (
            f'<object id="{object_id}" type="model"><mesh><vertices>'
            f'<vertex x="{x}" y="0" z="0"/><vertex x="{x + 10}" y="0" z="0"/>'
            f'<vertex x="{x}" y="10" z="5"/></vertices><triangles>'
            f'<triangle v1="0" v2="1" v3="2" paint_color="{code}"/>'
            "</triangles></mesh></object>"
        )

    root = (
        f'<model xmlns="{core}" unit="millimeter"><resources>'
        f"{painted(1, 0, single_code(2))}{painted(2, 50, single_code(3))}"
        '</resources><build><item objectid="1"/><item objectid="2"/></build></model>'
    )
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        archive.writestr("3D/3dmodel.model", root)
    monkeypatch.setattr(clearance, "MAX_HINT_PAINT_DIGITS", len(single_code(2)))

    by_plate, _ = check_plates(buffer.getvalue(), [1], None)

    assert [obj.extruders for obj in by_plate[1]] == [frozenset({1, 2}), frozenset()]


def test_a_paint_code_past_the_read_budget_is_not_checked() -> None:
    """claude-review on #8985: the clearance read holds each triangle's paint code to
    the budget's ``max_paint_code_digits``, as the objects read does."""
    core = "http://schemas.microsoft.com/3dmanufacturing/core/2015/02"
    root = (
        f'<model xmlns="{core}" unit="millimeter"><resources>'
        '<object id="1" type="model"><mesh><vertices>'
        '<vertex x="0" y="0" z="0"/><vertex x="10" y="0" z="0"/><vertex x="0" y="10" z="5"/>'
        "</vertices><triangles>"
        '<triangle v1="0" v2="1" v3="2" paint_color="481"/>'
        '</triangles></mesh></object></resources><build><item objectid="1"/></build></model>'
    )
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        archive.writestr("3D/3dmodel.model", root)
    payload = buffer.getvalue()

    assert len(placed_objects(payload, 1, ReadBudget(max_paint_code_digits=3))) == 1
    with pytest.raises(ValueError, match="read budget"):
        placed_objects(payload, 1, ReadBudget(max_paint_code_digits=2))


def test_a_painted_object_stating_no_extruder_prints_its_own_in_filament_1(
    tmp_path: Path,
) -> None:
    """#6823: with no ``extruder`` stated, Bambu Studio prints a part in filament 1. A
    part painted with filament 2 then prints in 1 and 2: two colours, not one."""
    payload = _plate_3mf(tmp_path / "painted.3mf", [PlateParts((_painted_part(True),), (1,))])
    unstated = _settings_edited(payload, '<metadata key="extruder" value="1"/>', "")

    _, warnings = check_plates(unstated, [1], None)

    [warning] = warnings
    assert warning.kind == "by-object-one-object"
    assert "2 colours" in warning.message


@pytest.mark.parametrize("subtype", ["modifier_part", "negative_part", "support_blocker"])
def test_the_painting_of_a_part_that_prints_nothing_is_not_counted(
    tmp_path: Path, subtype: str
) -> None:
    """#6823: only printed parts (no subtype, or ``normal_part``) count, as their
    ``extruder`` does. A modifier's or a negative part's painting is never printed
    (`objects3mf.py` drops it too)."""
    plate = PlateParts((_part(1), _painted_part(True)), (1, 1))
    payload = _plate_3mf(tmp_path / "modifier.3mf", [plate])
    assert len(check_plates(payload, [1], None)[1]) == 1
    unprinted = _settings_edited(
        payload, '<part id="2" subtype="normal_part">', f'<part id="2" subtype="{subtype}">'
    )

    by_plate, warnings = check_plates(unprinted, [1], None)

    assert warnings == []
    assert [obj.extruders for obj in by_plate[1]] == [frozenset({1})]


def test_painting_in_a_component_s_own_model_file_counts() -> None:
    """#6823: Bambu Studio writes each part's mesh in ``3D/Objects/*.model``, so the
    painting reaches the build item's object only through a component naming that
    file. With no ``model_settings.config`` the part prints in filament 1."""
    core = "http://schemas.microsoft.com/3dmanufacturing/core/2015/02"
    production = "http://schemas.microsoft.com/3dmanufacturing/production/2015/06"
    root = (
        f'<model xmlns="{core}" xmlns:p="{production}" unit="millimeter"><resources>'
        '<object id="2" type="model"><components>'
        '<component p:path="/3D/Objects/object_1.model" objectid="1"/>'
        '</components></object></resources><build><item objectid="2"/></build></model>'
    )
    part = (
        f'<model xmlns="{core}" unit="millimeter"><resources>'
        '<object id="1" type="model"><mesh><vertices>'
        '<vertex x="0" y="0" z="0"/><vertex x="10" y="0" z="0"/><vertex x="0" y="10" z="5"/>'
        "</vertices><triangles>"
        f'<triangle v1="0" v2="1" v3="2" paint_color="{single_code(2)}"/>'
        "</triangles></mesh></object></resources><build/></model>"
    )
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        archive.writestr("3D/3dmodel.model", root)
        archive.writestr("3D/Objects/object_1.model", part)

    by_plate, warnings = check_plates(buffer.getvalue(), [1], None)

    assert [obj.extruders for obj in by_plate[1]] == [frozenset({1, 2})]
    [warning] = warnings
    assert warning.kind == "by-object-one-object"


def test_painting_reached_deeper_than_the_box_walk_met_it_counts() -> None:
    """claude-review on #6837: `box` may meet an object first through a modifier, at
    depth 1, while the painted walk skips modifiers and meets it at the end of a
    normal part's chain of eight components, at depth 9. Its painting still counts.
    A chain of 2,000 components, each one also a modifier of the root so `box` meets
    it at depth 1, is walked without running out of Python's stack."""
    core = "http://schemas.microsoft.com/3dmanufacturing/core/2015/02"

    def file(chain: int) -> bytes:
        mesh = (
            '<mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="10" y="0" z="0"/>'
            '<vertex x="0" y="10" z="5"/></vertices><triangles>'
            f'<triangle v1="0" v2="1" v3="2" paint_color="{single_code(2)}"/>'
            "</triangles></mesh>"
        )
        objects = [f'<object id="9000" type="model">{mesh}</object>']
        for n in range(1, chain + 1):
            target = 9000 if n == chain else n + 1
            objects.append(
                f'<object id="{n}" type="model"><components>'
                f'<component objectid="{target}"/></components></object>'
            )
        # Deepest first, so `box` meets each one at depth 1 before the chain does.
        modifiers = ["9000", *(str(n) for n in range(chain, 1, -1))]
        components = "".join(f'<component objectid="{m}"/>' for m in modifiers)
        objects.append(
            f'<object id="9999" type="model"><components>{components}'
            '<component objectid="1"/></components></object>'
        )
        root = (
            f'<model xmlns="{core}" unit="millimeter"><resources>{"".join(objects)}'
            '</resources><build><item objectid="9999"/></build></model>'
        )
        parts = "".join(f'<part id="{m}" subtype="modifier_part"/>' for m in modifiers)
        settings = (
            f'<config><object id="9999">{parts}<part id="1" subtype="normal_part"/>'
            "</object></config>"
        )
        buffer = io.BytesIO()
        with zipfile.ZipFile(buffer, "w") as archive:
            archive.writestr("3D/3dmodel.model", root)
            archive.writestr(bambu3mf.MODEL_SETTINGS_NAME, settings)
        return buffer.getvalue()

    for chain in (8, 2000):
        by_plate, _ = check_plates(file(chain), [1], None)
        assert [obj.extruders for obj in by_plate[1]] == [frozenset({1, 2})], chain


async def test_only_a_by_object_print_gets_the_one_object_warning(tmp_path: Path) -> None:
    """#6781: by object through the generic process overrides warns; by layer does not."""
    payload = one_object_two_colours_3mf(tmp_path / "menorah.3mf")

    class Source:
        print_settings: ClassVar[dict[str, Any]] = {}

        async def fetched_3mf(self, client: object) -> bytes:
            return payload

    async def kinds(sequence: str) -> list[str]:
        prepared = PreparedRun(
            plate_ids=[1],
            printer_id=1,
            catalogue=None,
            printer_status=None,
            printer_model="Bambu Lab H2C",
        )
        request = PrintRunRequest.model_construct(process_overrides={"print_sequence": sequence})
        _, warnings = await _sequence_clearance(
            cast(Any, None), cast(PrintSource, Source()), request, prepared
        )
        return [warning.kind for warning in warnings]

    assert await kinds("by object") == ["by-object-one-object"]
    assert await kinds("by layer") == []
