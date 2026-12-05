"""#4014: an author's prime tower that the printer cannot reach is moved where it can."""

from __future__ import annotations

import io
import json
import re
import zipfile
from pathlib import Path

import numpy as np
import pytest
import trimesh
from opentelemetry import trace
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter

from scadbuddy.bambuddy import send as send_module
from scadbuddy.bambuddy.send import (
    Target,
    _laid_out_for,
    _tower_on,
    objects_within_reach,
    plate_filaments,
    towers_within_reach,
)
from scadbuddy.bambuddy.tower_check import tower_check
from scadbuddy.core.problems import ApiError
from scadbuddy.render import objects3mf
from scadbuddy.render.bambu3mf import (
    MAX_SETTINGS_BYTES,
    MODEL_SETTINGS_NAME,
    PROJECT_SETTINGS_NAME,
    ROOT_MODEL_NAME,
    PlateParts,
    plate_origin,
    rezipped,
    write_plates_3mf,
)
from scadbuddy.render.objects3mf import plate_boxes, read_objects
from scadbuddy.render.plate import (
    DEFAULT_PLATE,
    PRIME_TOWER_BRIM,
    TOWER_CLEARANCE,
    Rect,
    TowerSettings,
    plate_for,
    tower_footprint,
    tower_reaches,
)
from scadbuddy.render.split import ColourPart

A1_MINI = plate_for("A1 mini")
H2C = plate_for("H2C")


def _laid_out_on_an_a1_mini(tmp_path: Path, towers: tuple[str, str] = ("15", "145")) -> bytes:
    """Library file 2440's shape: two plates of two colours each, laid out on an A1
    mini by its author, the tower at the A1 mini's x 15 on both."""
    body = trimesh.creation.box(extents=(30, 30, 20))
    eye = trimesh.creation.box(extents=(4, 4, 4))
    plates = [
        PlateParts(
            (ColourPart(1, "Body", "#D3CFB5", body), ColourPart(2, "Eye", "#27272C", eye)),
            (1, 2),
        )
        for _ in range(2)
    ]
    out = tmp_path / "cats.3mf"
    write_plates_3mf(plates, ["#D3CFB5", "#27272C"], out, thumbnails=None, plate=A1_MINI)
    payload = out.read_bytes()
    with zipfile.ZipFile(io.BytesIO(payload)) as archive:
        settings = json.loads(archive.read(PROJECT_SETTINGS_NAME))
    settings.update(
        print_settings_id="0.20mm Standard @BBL A1M",
        printable_area=["0x0", "180x0", "180x180", "0x180"],
        wipe_tower_x=[towers[0], towers[0]],
        wipe_tower_y=[towers[1], towers[1]],
        prime_tower_width="22",
    )
    return rezipped(payload, {PROJECT_SETTINGS_NAME: json.dumps(settings).encode()})


def _towers(payload: bytes) -> list[tuple[float, float]]:
    with zipfile.ZipFile(io.BytesIO(payload)) as archive:
        settings = json.loads(archive.read(PROJECT_SETTINGS_NAME))
    return [
        (float(x), float(y))
        for x, y in zip(settings["wipe_tower_x"], settings["wipe_tower_y"], strict=True)
    ]


def test_a_tower_the_h2c_cannot_reach_is_moved_beside_each_plates_objects(
    tmp_path: Path,
) -> None:
    """Library 2440 failed every H2C slice, "Found G-code in unprintable area": its
    tower at x 15 is below the x 25 the second extruder reaches."""
    payload = _laid_out_on_an_a1_mini(tmp_path)
    assert not tower_reaches((15, 145), H2C)

    moved = towers_within_reach(payload, H2C)

    boxes = plate_boxes(moved).boxes
    reserved = tower_footprint(H2C, 20.0).size[0]
    for index, (x, y) in enumerate(_towers(moved), start=1):
        assert tower_reaches((x, y), H2C, height=20.0)
        (low, high), (ox, oy) = boxes[index], plate_origin(index, 2, A1_MINI)
        x0, y0 = x - PRIME_TOWER_BRIM, y - PRIME_TOWER_BRIM
        footprint = Rect(x0, y0, x0 + reserved, y0 + reserved)
        clear = Rect(
            low[0] - ox - TOWER_CLEARANCE,
            low[1] - oy - TOWER_CLEARANCE,
            high[0] - ox + TOWER_CLEARANCE,
            high[1] - oy + TOWER_CLEARANCE,
        )
        assert not footprint.overlaps(clear)
    with (
        zipfile.ZipFile(io.BytesIO(payload)) as before,
        zipfile.ZipFile(io.BytesIO(moved)) as after,
    ):
        for name in before.namelist():
            if name != PROJECT_SETTINGS_NAME:
                assert after.read(name) == before.read(name), name


def test_a_tower_every_extruder_reaches_is_left_where_its_author_put_it(tmp_path: Path) -> None:
    """Judged as the two-filament tower the slice builds (#6735): (165, 250) is the tower
    that sliced plate 2 by hand (job 151), and #105's 60 mm square there would cross the
    H2C's wrapping strip at y 310."""
    payload = _laid_out_on_an_a1_mini(tmp_path, ("165", "250"))
    assert towers_within_reach(payload, H2C) is payload
    # The A1 mini reaches its own tower.
    unmoved = _laid_out_on_an_a1_mini(tmp_path)
    assert towers_within_reach(unmoved, A1_MINI) is unmoved


def test_a_file_whose_settings_pass_the_cap_keeps_its_towers(tmp_path: Path) -> None:
    """#6792: the file is untrusted, so the send reads `project_settings.config` within
    `MAX_SETTINGS_BYTES`, as plate fit does. Past the cap the file keeps its towers,
    and the slicer says why, rather than the send reading it whole. Defence in depth:
    the send's `layout_of` already reads such a file as `as_is` and never calls this."""
    payload = _laid_out_on_an_a1_mini(tmp_path)
    assert towers_within_reach(payload, H2C) is not payload  # (15, 145): moved
    with zipfile.ZipFile(io.BytesIO(payload)) as archive:
        settings = json.loads(archive.read(PROJECT_SETTINGS_NAME))
    settings["padding"] = "x" * MAX_SETTINGS_BYTES
    padded = rezipped(payload, {PROJECT_SETTINGS_NAME: json.dumps(settings).encode()})
    assert towers_within_reach(padded, H2C) is padded


def test_a_tower_with_no_free_rounding_of_its_spot_stays_where_it_is(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#9911: when no rounding of the spot `tower_beside` finds passes (here a spot no
    extruder reaches), the send keeps the tower where it was, as the print check offers no
    move for it, never the unrounded spot."""
    payload = _laid_out_on_an_a1_mini(tmp_path)
    monkeypatch.setattr(send_module, "tower_beside", lambda *_args: (0.0, 0.0))
    assert towers_within_reach(payload, H2C) is payload


def test_a_file_whose_settings_are_not_json_keeps_its_towers(tmp_path: Path) -> None:
    payload = _laid_out_on_an_a1_mini(tmp_path)
    damaged = rezipped(payload, {PROJECT_SETTINGS_NAME: b"{not json"})
    assert towers_within_reach(damaged, H2C) is damaged


def test_no_printer_chosen_moves_no_tower(tmp_path: Path) -> None:
    payload = _laid_out_on_an_a1_mini(tmp_path)
    assert towers_within_reach(payload, DEFAULT_PLATE) is payload


def _without_settings(payload: bytes, settings: bytes | None) -> bytes:
    buffer = io.BytesIO()
    with zipfile.ZipFile(io.BytesIO(payload)) as source, zipfile.ZipFile(buffer, "w") as out:
        for info in source.infolist():
            if info.filename == MODEL_SETTINGS_NAME:
                if settings is not None:
                    out.writestr(info, settings)
                continue
            out.writestr(info, source.read(info))
    return buffer.getvalue()


def test_a_file_whose_model_settings_do_not_parse_keeps_its_towers(tmp_path: Path) -> None:
    """The file sent before #4014 and still does, its tower where its author put it
    (claude-review on #4057)."""
    damaged = _without_settings(_laid_out_on_an_a1_mini(tmp_path), b"<config><plate>")
    assert towers_within_reach(damaged, H2C) is damaged


def test_a_file_with_no_model_settings_is_one_plate_and_still_sends(tmp_path: Path) -> None:
    """Read as every reader reads one: a single plate holding every build item."""
    bare = _without_settings(_laid_out_on_an_a1_mini(tmp_path), None)
    moved = towers_within_reach(bare, H2C)
    assert tower_reaches(_towers(moved)[0], H2C, height=20.0)


def test_objects_that_leave_no_room_keep_the_authors_tower(tmp_path: Path) -> None:
    """A plate filled edge to edge has nowhere every extruder reaches clear of it: the
    tower stays, and the slicer says why rather than ScadBuddy guessing. A real crowded
    plate, not a stubbed placement (#4076): one object past every side of the H2C's bed,
    with the author's tower at x 15, which the H2C cannot reach."""
    slab = trimesh.creation.box(extents=(400, 400, 5))
    out = tmp_path / "slab.3mf"
    write_plates_3mf(
        [PlateParts((ColourPart(1, "Slab", "#D3CFB5", slab),), (1,))],
        ["#D3CFB5"],
        out,
        thumbnails=None,
    )
    payload = out.read_bytes()
    with zipfile.ZipFile(io.BytesIO(payload)) as archive:
        settings = json.loads(archive.read(PROJECT_SETTINGS_NAME))
    settings.update(
        printable_area=["0x0", "180x0", "180x180", "0x180"],
        wipe_tower_x=["15"],
        wipe_tower_y=["145"],
        prime_tower_width="22",
    )
    crowded = rezipped(payload, {PROJECT_SETTINGS_NAME: json.dumps(settings).encode()})
    assert not tower_reaches((15, 145), H2C)
    assert plate_boxes(crowded).boxes[1] is not None

    assert towers_within_reach(crowded, H2C) is crowded


def _one_plate_on_the_h2c(tmp_path: Path, height: float, tower: tuple[str, str]) -> bytes:
    body = trimesh.creation.box(extents=(30, 30, height))
    eye = trimesh.creation.box(extents=(4, 4, 4))
    out = tmp_path / f"tall-{height:g}.3mf"
    write_plates_3mf(
        [
            PlateParts(
                (ColourPart(1, "Body", "#D3CFB5", body), ColourPart(2, "Eye", "#27272C", eye)),
                (1, 2),
            )
        ],
        ["#D3CFB5", "#27272C"],
        out,
        thumbnails=None,
        plate=H2C,
    )
    payload = out.read_bytes()
    with zipfile.ZipFile(io.BytesIO(payload)) as archive:
        settings = json.loads(archive.read(PROJECT_SETTINGS_NAME))
    settings.update(wipe_tower_x=[tower[0]], wipe_tower_y=[tower[1]], prime_tower_width="60")
    return rezipped(payload, {PROJECT_SETTINGS_NAME: json.dumps(settings).encode()})


def test_a_tall_plates_tower_at_the_front_edge_is_moved_inward(tmp_path: Path) -> None:
    """#5545: at (145, 5) a 133 mm plate's auto brim (8 mm) reaches y -3.2; the slicer
    refuses it with -104, "G-code outside of the printable area". The tower moves to
    the front edge plus 2 mm plus that brim."""
    payload = _one_plate_on_the_h2c(tmp_path, 133.0, ("145", "5"))

    moved = _towers(towers_within_reach(payload, H2C))

    assert moved[0][1] == 2.0 + 8.0
    assert tower_reaches(moved[0], H2C, height=133.0)


def test_a_short_plates_tower_at_the_front_edge_stays(tmp_path: Path) -> None:
    """A 20 mm plate's auto brim is 1.6 mm, under the 3 mm reserved: (145, 5) fits,
    as the 21 mm nameplate of #5545 sliced there."""
    payload = _one_plate_on_the_h2c(tmp_path, 20.0, ("145", "5"))
    assert towers_within_reach(payload, H2C) is payload


def test_a_painted_mirrored_object_is_boxed(tmp_path: Path) -> None:
    """2440's objects are mirrored and painted; the tower needs only their box, which the
    mirror moves to the other side of the item. Arrange reads them too since #4015."""
    payload = _laid_out_on_an_a1_mini(tmp_path)
    with zipfile.ZipFile(io.BytesIO(payload)) as archive:
        root = archive.read(ROOT_MODEL_NAME).decode()
    before = plate_boxes(payload).boxes[1]
    mirrored = re.sub(r'transform="1 0 0 ', 'transform="-1 0 0 ', root, count=1)
    assert mirrored != root
    flipped = rezipped(payload, {ROOT_MODEL_NAME: mirrored.encode()})
    painted = _painted(flipped)

    box = plate_boxes(painted).boxes[1]

    assert np.allclose(box[1] - box[0], before[1] - before[0])
    assert read_objects(painted)


def _painted(payload: bytes) -> bytes:
    """Every triangle of every object file painted filament 2."""
    changed: dict[str, bytes] = {}
    with zipfile.ZipFile(io.BytesIO(payload)) as archive:
        for name in archive.namelist():
            if name.startswith("3D/Objects/"):
                data = archive.read(name)
                changed[name] = re.sub(rb"(<triangle [^/]*)/>", rb'\1 paint_color="8"/>', data)
    return rezipped(payload, changed)


def test_each_plate_counts_the_filaments_it_prints_unless_it_is_painted(
    tmp_path: Path,
) -> None:
    """#8237: the slicer sizes a plate's tower by that plate's filaments. A plate whose
    filaments cannot be read (painting) is left out, and is judged with every filament
    of the file (``file_tower``)."""
    colours = ["#D3CFB5", "#27272C", "#FF0000"]
    body = trimesh.creation.box(extents=(30, 30, 20))
    eye = trimesh.creation.box(extents=(4, 4, 4))
    plates = [
        PlateParts(
            (ColourPart(1, "Body", colours[0], body), ColourPart(2, "Eye", colours[1], eye)), (1, 2)
        ),
        PlateParts((ColourPart(1, "Body", colours[2], body),), (3,)),
    ]
    out = tmp_path / "two.3mf"
    write_plates_3mf(plates, colours, out, thumbnails=None, plate=H2C)
    payload = out.read_bytes()

    assert plate_filaments(payload) == {1: 2, 2: 1}
    assert plate_filaments(_painted(payload)) == {}
    assert plate_filaments(b"not a 3MF") == {}


def _two_plates(tmp_path: Path) -> bytes:
    """Plate 1 prints slots 1 and 2; plate 2 one object, slot 3 alone."""
    colours = ["#D3CFB5", "#27272C", "#FF0000"]
    body = trimesh.creation.box(extents=(30, 30, 20))
    eye = trimesh.creation.box(extents=(4, 4, 4))
    plates = [
        PlateParts(
            (ColourPart(1, "Body", colours[0], body), ColourPart(2, "Eye", colours[1], eye)), (1, 2)
        ),
        PlateParts((ColourPart(1, "Body", colours[2], body),), (3,)),
    ]
    out = tmp_path / "two.3mf"
    write_plates_3mf(plates, colours, out, thumbnails=None, plate=H2C)
    return out.read_bytes()


def _plate_two_states(payload: bytes, *, on_object: str = "", on_part: str = "") -> bytes:
    """Plate 2's object, and its part, with ``on_object`` and ``on_part`` metadata."""
    with zipfile.ZipFile(io.BytesIO(payload)) as archive:
        config = archive.read(MODEL_SETTINGS_NAME).decode()
    name = '<metadata key="name" value="model (plate 2)"/>'
    part = '<part id="3" subtype="normal_part">'
    assert name in config and part in config
    config = config.replace(name, name + on_object).replace(part, part + on_part)
    return rezipped(payload, {MODEL_SETTINGS_NAME: config.encode()})


def _meta(key: str, value: str) -> str:
    return f'<metadata key="{key}" value="{value}"/>'


def test_a_plate_counts_the_filaments_its_parts_print_features_with(tmp_path: Path) -> None:
    """#9680: Bambu Studio adds each part's wall, sparse infill and solid infill
    filament to the filaments its plate's tower is sized for
    (``ModelVolume::get_extruders``, v02.09.02.62): the part's value, else its
    object's, else the project's when it names one of the file's filaments. A ``0`` at
    the part or the object keeps the part's own filament."""
    payload = _two_plates(tmp_path)

    on_object = _plate_two_states(payload, on_object=_meta("wall_filament", "1"))
    on_part = _plate_two_states(payload, on_part=_meta("sparse_infill_filament", "2"))
    project = _stated(payload, solid_infill_filament=["1"])
    kept = _plate_two_states(
        project,
        on_object=_meta("solid_infill_filament", "2"),
        on_part=_meta("solid_infill_filament", "0"),
    )

    assert plate_filaments(on_object) == {1: 2, 2: 2}
    assert plate_filaments(on_part) == {1: 2, 2: 2}
    assert plate_filaments(project) == {1: 2, 2: 2}
    assert plate_filaments(kept) == {1: 2, 2: 1}
    assert plate_filaments(_stated(payload, wall_filament="4")) == {1: 2, 2: 1}


def test_a_plates_tower_is_sized_for_its_objects_wall_filament(tmp_path: Path) -> None:
    """#9680: a plate printing slot 3, whose object sets ``wall_filament`` to slot 1,
    prints two filaments, so its tower is judged at the two-filament size. (290, 150)
    holds the one-filament tower within the right nozzle's reach and not the larger
    two-filament one."""
    payload = _stated(
        _two_plates(tmp_path), wipe_tower_x=["160", "290"], wipe_tower_y=["140", "150"]
    )
    walls = _plate_two_states(payload, on_object=_meta("wall_filament", "1"))
    one = TowerSettings(filaments=1)
    two = TowerSettings(filaments=2)
    assert tower_reaches((290.0, 150.0), H2C, 20.0, one)
    assert not tower_reaches((290.0, 150.0), H2C, 20.0, two)

    assert _towers(towers_within_reach(payload, H2C))[1] == (290.0, 150.0)
    assert _towers(towers_within_reach(walls, H2C))[1] != (290.0, 150.0)


def _clear_of_its_objects(
    payload: bytes,
    corner: tuple[float, float],
    height: float,
    settings: TowerSettings | None = None,
) -> bool:
    """Whether the tower the slice builds (#6735) at ``corner``, with its brim, keeps its
    clearance from plate 1's objects, as :func:`tower_beside` places one (the #4014 test
    above)."""
    low, high = plate_boxes(payload).boxes[1]
    tower = tower_footprint(H2C, height, settings)
    x0, y0 = corner[0] - tower.brim, corner[1] - tower.brim
    gap = tower.clearance
    return not Rect(x0, y0, x0 + tower.size[0], y0 + tower.size[1]).overlaps(
        Rect(
            float(low[0]) - gap,
            float(low[1]) - gap,
            float(high[0]) + gap,
            float(high[1]) + gap,
        )
    )


def test_a_reachable_tower_on_top_of_the_objects_is_moved_beside_them(tmp_path: Path) -> None:
    """#3770: Knitted Cat sliced with "Object conflicts were detected": the tower stood
    on the objects. Every extruder reaches (160, 140), so #4014's rule kept it; a tower
    on its plate's objects is moved beside them before the slice."""
    payload = _one_plate_on_the_h2c(tmp_path, 20.0, ("160", "140"))
    assert tower_reaches((160, 140), H2C, height=20.0)
    # The tower overlaps the objects, not only their clearance: the case _tower_on moves.
    read = plate_boxes(payload)
    (low, high), (ox, oy) = read.boxes[1], plate_origin(1, read.count, H2C)
    objects = Rect(float(low[0] - ox), float(low[1] - oy), float(high[0] - ox), float(high[1] - oy))
    assert _tower_on((160, 140), tower_footprint(H2C, 20.0), objects)

    moved = towers_within_reach(payload, H2C)

    corner = _towers(moved)[0]
    assert corner != (160.0, 140.0)
    assert tower_reaches(corner, H2C, height=20.0)
    assert _clear_of_its_objects(moved, corner, 20.0)


def test_a_tower_on_objects_that_leave_no_room_stays(tmp_path: Path) -> None:
    """With nowhere clear to go the author's tower stays, and the slicer says why."""
    slab = trimesh.creation.box(extents=(300, 320, 5))
    eye = trimesh.creation.box(extents=(4, 4, 4))
    out = tmp_path / "slab.3mf"
    write_plates_3mf(
        [
            PlateParts(
                (ColourPart(1, "Slab", "#D3CFB5", slab), ColourPart(2, "Eye", "#27272C", eye)),
                (1, 2),
            )
        ],
        ["#D3CFB5", "#27272C"],
        out,
        thumbnails=None,
    )
    payload = out.read_bytes()
    with zipfile.ZipFile(io.BytesIO(payload)) as archive:
        settings = json.loads(archive.read(PROJECT_SETTINGS_NAME))
    settings.update(
        printable_area=["0x0", "330x0", "330x320", "0x320"],
        wipe_tower_x=["160"],
        wipe_tower_y=["140"],
        prime_tower_width="60",
    )
    crowded = rezipped(payload, {PROJECT_SETTINGS_NAME: json.dumps(settings).encode()})

    assert towers_within_reach(crowded, H2C) is crowded


def _stated(payload: bytes, **values: object) -> bytes:
    with zipfile.ZipFile(io.BytesIO(payload)) as archive:
        settings = json.loads(archive.read(PROJECT_SETTINGS_NAME))
    settings.update(values)
    return rezipped(payload, {PROJECT_SETTINGS_NAME: json.dumps(settings).encode()})


def test_a_tower_inside_the_no_sparse_keep_out_is_moved_out_of_it(tmp_path: Path) -> None:
    """#6735: with "No sparse layers" the slicer refuses a tower within about 100 mm of
    an object taller than 4 mm, "relative position of the model and the prime tower".
    (160, 20) clears the 20 mm plate's objects, so it stays without the option; with it,
    the tower moves to where the keep-out holds. The option is the print's: a file that
    states it alone keeps its tower, since the slice's process preset replaces the
    file's value."""
    payload = _one_plate_on_the_h2c(tmp_path, 20.0, ("160", "20"))
    assert towers_within_reach(payload, H2C) is payload

    no_sparse = _stated(payload, wipe_tower_no_sparse_layers="1")
    assert towers_within_reach(no_sparse, H2C) is no_sparse
    moved = _towers(towers_within_reach(payload, H2C, no_sparse_layers=True))[0]

    asked = TowerSettings(no_sparse_layers=True)
    assert moved != (160.0, 20.0)
    assert tower_reaches(moved, H2C, 20.0, asked)
    assert _clear_of_its_objects(payload, moved, 20.0, asked)


def test_a_tower_on_tall_objects_moves_clear_of_them_when_no_spot_keeps_the_keep_out(
    tmp_path: Path,
) -> None:
    """A file with its tower on its tall objects (library file 1000001853, 2026-12-02).
    The tower moves clear of the objects. When the print asks for "No sparse layers" and
    no spot keeps its keep-out, the tower still moves clear of them: the slicer refuses
    a tower on them whatever the option says, and the print check names the option."""
    deep = trimesh.creation.box(extents=(180, 300, 50.4))
    eye = trimesh.creation.box(extents=(4, 4, 4))
    out = tmp_path / "deep.3mf"
    write_plates_3mf(
        [
            PlateParts(
                (ColourPart(1, "Body", "#D3CFB5", deep), ColourPart(2, "Eye", "#27272C", eye)),
                (1, 2),
            )
        ],
        ["#D3CFB5", "#27272C"],
        out,
        thumbnails=None,
        plate=H2C,
    )
    payload = _stated(
        out.read_bytes(),
        wipe_tower_x=["160"],
        wipe_tower_y=["140"],
        wipe_tower_no_sparse_layers="1",
    )

    for asked in (False, True):
        moved = _towers(towers_within_reach(payload, H2C, no_sparse_layers=asked))[0]

        assert moved != (160.0, 140.0)
        assert tower_reaches(moved, H2C, 50.4)
        assert _clear_of_its_objects(payload, moved, 50.4)


def test_a_tower_with_its_rib_wall_off_is_judged_at_the_files_width(tmp_path: Path) -> None:
    """#6735: without the rib wall the tower is ``prime_tower_width`` wide and its depth
    grows with the prime volume; at (262, 150) a 60 mm wide one passes the right
    nozzle's reach (x 323), while the two-filament rib tower (36 mm) fits."""
    payload = _one_plate_on_the_h2c(tmp_path, 20.0, ("262", "150"))
    assert towers_within_reach(payload, H2C) is payload

    flat = _stated(payload, prime_tower_rib_wall="0", prime_tower_width="60")

    assert _towers(towers_within_reach(flat, H2C))[0] != (262.0, 150.0)


def test_a_file_that_states_no_tower_width_is_judged_at_the_default(tmp_path: Path) -> None:
    """#6735 review: a file is untrusted. A ``prime_tower_width`` of "0", a negative or a
    non-finite one, with the rib wall off, is judged at the default width, as a missing
    one is, not divided by. The send keeps working."""
    payload = _one_plate_on_the_h2c(tmp_path, 20.0, ("160", "140"))
    default = _towers(towers_within_reach(_stated(payload, prime_tower_rib_wall=["0"]), H2C))

    for width in (["0"], "-5", "nan", "inf"):
        stated = _stated(payload, prime_tower_rib_wall=["0"], prime_tower_width=width)
        assert _towers(towers_within_reach(stated, H2C)) == default, width


def _plate_one_at(payload: bytes, x: float) -> bytes:
    """``payload`` with plate 1's build item moved so that its objects start at ``x``
    (the item is centred on its 30 mm box), as an A1 mini author puts a part at its
    bed's left edge."""
    with zipfile.ZipFile(io.BytesIO(payload)) as archive:
        model = archive.read(ROOT_MODEL_NAME).decode()
    moved = model.replace(
        'objectid="5" transform="1 0 0 0 1 0 0 0 1 90 90 10"',
        f'objectid="5" transform="1 0 0 0 1 0 0 0 1 {x + 15:g} 90 10"',
    )
    assert moved != model
    return rezipped(payload, {ROOT_MODEL_NAME: moved.encode()})


def _relative(payload: bytes, index: int, count: int = 2) -> Rect:
    """Plate ``index``'s objects' box, less its origin on the A1 mini's bed."""
    low, high = plate_boxes(payload).boxes[index]
    ox, oy = plate_origin(index, count, A1_MINI)
    return Rect(float(low[0] - ox), float(low[1] - oy), float(high[0] - ox), float(high[1] - oy))


#: The H2C's reach (x 25..325, y 0..320) centres a 30 mm box here.
_CENTRED_ON_THE_H2C = Rect(160, 145, 190, 175)


def test_a_smaller_beds_plates_are_centred_where_every_extruder_reaches(
    tmp_path: Path,
) -> None:
    """Bambu Studio's Adapt Settings: a file from another bed size moves each plate's
    content so its centre is on the new plate's centre. Here the centre is that of the
    area every extruder reaches, so an A1 mini plate lands at (175, 160) on the H2C,
    also when it was in reach already. Every other entry keeps its bytes."""
    payload = _laid_out_on_an_a1_mini(tmp_path)
    assert _relative(payload, 1) == Rect(75, 75, 105, 105)

    moved = objects_within_reach(payload, H2C)

    assert _relative(moved, 1) == _CENTRED_ON_THE_H2C
    assert _relative(moved, 2) == _CENTRED_ON_THE_H2C
    with (
        zipfile.ZipFile(io.BytesIO(payload)) as before,
        zipfile.ZipFile(io.BytesIO(moved)) as after,
    ):
        assert after.namelist() == before.namelist()
        for name in before.namelist():
            if name != ROOT_MODEL_NAME:
                assert after.read(name) == before.read(name), name
        model = after.read(ROOT_MODEL_NAME).decode()
    assert 'objectid="5" transform="1 0 0 0 1 0 0 0 1 175 160 10"' in model
    assert 'objectid="6" transform="1 0 0 0 1 0 0 0 1 391 160 10"' in model


def test_objects_only_one_extruder_reaches_move_where_both_reach(tmp_path: Path) -> None:
    """#6820: library copy 1000001621's spool lay at x 0..180, where its author put it
    on an A1 mini, and the H2C's right nozzle reaches only x 25..330: "Found G-code in
    unprintable area", T65535. The same file with the plate's objects at x 75..255
    sliced on the right extruder (measured 2026-11-20, BambuStudio 02.08.02.61)."""
    payload = _plate_one_at(_laid_out_on_an_a1_mini(tmp_path), 0)
    assert _relative(payload, 1) == Rect(0, 75, 30, 105)
    assert _relative(objects_within_reach(payload, H2C), 1) == _CENTRED_ON_THE_H2C


def _h2c_plate_at(payload: bytes, x: float) -> bytes:
    """An H2C file's one plate moved so that its 30 mm box starts at ``x``."""
    with zipfile.ZipFile(io.BytesIO(payload)) as archive:
        model = archive.read(ROOT_MODEL_NAME).decode()
    moved = model.replace(
        'transform="1 0 0 0 1 0 0 0 1 175 160 10"',
        f'transform="1 0 0 0 1 0 0 0 1 {x + 15:g} 160 10"',
    )
    assert moved != model
    return rezipped(payload, {ROOT_MODEL_NAME: moved.encode()})


def _h2c_box(payload: bytes) -> Rect:
    low, high = plate_boxes(payload).boxes[1]
    return Rect(float(low[0]), float(low[1]), float(high[0]), float(high[1]))


def test_objects_on_a_bed_of_the_same_size_keep_their_place_in_reach(tmp_path: Path) -> None:
    payload = _one_plate_on_the_h2c(tmp_path, 20.0, ("160", "20"))
    assert objects_within_reach(payload, H2C) is payload
    beside = _h2c_plate_at(payload, 40)
    assert objects_within_reach(beside, H2C) is beside


def test_objects_on_a_bed_of_the_same_size_move_the_least_into_reach(tmp_path: Path) -> None:
    """The bed is the target's, so the author placed the objects for it: only a group
    that not every extruder reaches moves, by the smallest shift."""
    payload = _one_plate_on_the_h2c(tmp_path, 20.0, ("160", "20"))
    left = _h2c_plate_at(payload, 0)
    assert _h2c_box(objects_within_reach(left, H2C)) == Rect(25, 145, 55, 175)
    right = _h2c_plate_at(payload, 310)
    assert _h2c_box(objects_within_reach(right, H2C)) == Rect(295, 145, 325, 175)


def test_the_tower_is_placed_beside_the_moved_objects(tmp_path: Path) -> None:
    """The tower is judged where the objects now stand, not where they stood."""
    payload = _plate_one_at(_laid_out_on_an_a1_mini(tmp_path), 0)
    moved = towers_within_reach(objects_within_reach(payload, H2C), H2C)
    assert _clear_of_its_objects(moved, _towers(moved)[0], 20.0, TowerSettings())


def test_objects_wider_than_the_reach_keep_their_place(tmp_path: Path) -> None:
    """A group wider than x 25..325 fits nowhere that both nozzles reach: it stays, and
    the slicer's failure says why (#6820)."""
    slab = trimesh.creation.box(extents=(310, 30, 5))
    out = tmp_path / "slab.3mf"
    write_plates_3mf(
        [PlateParts((ColourPart(1, "Slab", "#D3CFB5", slab),), (1,))],
        ["#D3CFB5"],
        out,
        thumbnails=None,
    )
    payload = _stated(out.read_bytes(), printable_area=["0x0", "180x0", "180x180", "0x180"])
    assert objects_within_reach(payload, H2C) is payload


def test_no_printer_chosen_moves_no_objects(tmp_path: Path) -> None:
    payload = _plate_one_at(_laid_out_on_an_a1_mini(tmp_path), 0)
    assert objects_within_reach(payload, DEFAULT_PLATE) is payload


def test_a_file_whose_objects_do_not_read_keeps_their_place(tmp_path: Path) -> None:
    payload = _plate_one_at(_laid_out_on_an_a1_mini(tmp_path), 0)
    damaged = _without_settings(payload, b"<config><plate>")
    assert objects_within_reach(damaged, H2C) is damaged
    with zipfile.ZipFile(io.BytesIO(payload)) as archive:
        settings = json.loads(archive.read(PROJECT_SETTINGS_NAME))
    settings["padding"] = "x" * MAX_SETTINGS_BYTES
    padded = rezipped(payload, {PROJECT_SETTINGS_NAME: json.dumps(settings).encode()})
    assert objects_within_reach(padded, H2C) is padded


def test_the_send_lays_out_with_the_prints_no_sparse_layers(tmp_path: Path) -> None:
    """The send keeps the "No sparse layers" keep-out and rod band only when the print
    asks for the option (``Target.no_sparse_layers``), never for the file's own "1",
    which the slice's process preset replaces. The two are laid out apart, so their
    copies have other keys."""
    tall = trimesh.creation.box(extents=(100, 300, 50.4))
    eye = trimesh.creation.box(extents=(4, 4, 4))
    out = tmp_path / "deep.3mf"
    write_plates_3mf(
        [
            PlateParts(
                (ColourPart(1, "Body", "#D3CFB5", tall), ColourPart(2, "Eye", "#27272C", eye)),
                (1, 2),
            )
        ],
        ["#D3CFB5", "#27272C"],
        out,
        thumbnails=None,
        plate=H2C,
    )
    payload = _stated(out.read_bytes(), wipe_tower_no_sparse_layers="1")

    _laid_out_for(payload, Target(H2C))
    with pytest.raises(ApiError, match="gantry rod") as refused:
        _laid_out_for(payload, Target(H2C, no_sparse_layers=True))
    assert refused.value.status == 409
    assert Target(H2C).key != Target(H2C, no_sparse_layers=True).key


def test_a_files_plate_boxes_are_read_once(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """#9455: a print check reads one file's boxes in the send's layout and again in its
    tower check, and the dialog checks on every setting change. The answer is kept by the
    payload's digest, read-only, so only new bytes parse the meshes again."""
    payload = _one_plate_on_the_h2c(tmp_path, 20.0, ("160", "140"))
    real = objects3mf._plate_boxes
    calls: list[object] = []

    def counted(archive: object) -> objects3mf.PlateBoxes:
        calls.append(archive)
        return real(archive)  # type: ignore[arg-type]

    monkeypatch.setattr(objects3mf, "_plate_boxes", counted)

    first = plate_boxes(payload)
    again = plate_boxes(payload)
    assert again is first and len(calls) == 1
    assert not first.boxes[1].flags.writeable
    plate_boxes(towers_within_reach(payload, H2C))
    assert len(calls) == 2


def test_the_tower_check_says_its_layout_and_boxes_as_spans(
    tmp_path: Path, spans: InMemorySpanExporter
) -> None:
    """#9455: the check's layout and its read of the boxes are spans, the layout saying
    whether it was kept, so a slow check's trace names the step."""
    payload = _one_plate_on_the_h2c(tmp_path, 20.0, ("160", "140"))
    spans.clear()
    with trace.get_tracer("t").start_as_current_span("check"):
        for _ in range(2):
            tower_check(payload, H2C, choice=None, overrides={}, template={}, plates=None)
    layouts = [s for s in spans.get_finished_spans() if s.name == "tower_check.layout"]
    assert [(s.attributes or {}).get("scadbuddy.cache.hit") for s in layouts] == [False, True]
    assert sum(s.name == "tower_check.plate_boxes" for s in spans.get_finished_spans()) == 2
