from __future__ import annotations

import json
import struct
from dataclasses import replace
from pathlib import Path

import numpy as np
import pytest
import trimesh

from scadbuddy.render.colours import MIN_PART_ALPHA
from scadbuddy.render.glb import SLOT_EXTRA, bounding_box, read_glb, write_glb
from scadbuddy.render.paint import PaintCodeError
from scadbuddy.render.split import ColourPart, Paint, painted_pieces


def _parts() -> list[ColourPart]:
    return [
        ColourPart(1, "Color 1", "#FF6AC1", trimesh.creation.box(extents=(10, 20, 4))),
        ColourPart(
            2,
            "Color 2",
            "#1F6FEB",
            trimesh.creation.box(
                extents=(2, 2, 2),
                transform=trimesh.transformations.translation_matrix([0, 0, 3]),
            ),
        ),
    ]


def test_bounding_box_is_the_assembly_in_millimetres() -> None:
    box = bounding_box(_parts())
    assert box.min == (-5.0, -10.0, -2.0)
    assert box.max == (5.0, 10.0, 4.0)
    assert box.size == (10.0, 20.0, 6.0)


def test_write_glb_emits_one_mesh_per_colour(tmp_path: Path) -> None:
    out = tmp_path / "preview.glb"
    write_glb(_parts(), out)
    assert out.read_bytes()[:4] == b"glTF"

    scene = trimesh.load(out, file_type="glb")
    assert isinstance(scene, trimesh.Scene)
    assert sorted(scene.geometry) == ["Color 1", "Color 2"]


def _srgb_to_linear(byte: int) -> float:
    channel = byte / 255
    return channel / 12.92 if channel <= 0.04045 else ((channel + 0.055) / 1.055) ** 2.4


def _material_factors(glb: Path) -> dict[str, list[float]]:
    """Each mesh's `baseColorFactor` as the file holds it, read off the JSON chunk."""
    data = glb.read_bytes()
    length = struct.unpack("<I", data[12:16])[0]
    tree = json.loads(data[20 : 20 + length])
    return {
        mesh["name"]: tree["materials"][mesh["primitives"][0]["material"]]["pbrMetallicRoughness"][
            "baseColorFactor"
        ]
        for mesh in tree["meshes"]
    }


def test_glb_materials_carry_the_part_colour_as_linear(tmp_path: Path) -> None:
    """#1319: glTF's `baseColorFactor` is linear; the hex a template picks is sRGB."""
    out = tmp_path / "preview.glb"
    write_glb(_parts(), out)

    factors = _material_factors(out)

    expected = {"Color 1": (255, 106, 193), "Color 2": (31, 111, 235)}
    for name, rgb in expected.items():
        assert factors[name][:3] == pytest.approx(
            [_srgb_to_linear(byte) for byte in rgb], abs=1 / 255
        )
        assert factors[name][3] == 1.0


def test_a_dark_colour_reads_back_exactly(tmp_path: Path) -> None:
    """Linear light crushes the darks into a few 8-bit steps; the hex must survive."""
    out = tmp_path / "preview.glb"
    parts = [ColourPart(1, "Color 1", "#0A0B0C", trimesh.creation.box(extents=(1, 1, 1)))]
    write_glb(parts, out)

    assert [part.colour for part in read_glb(out)] == ["#0A0B0C"]


def test_a_translucent_parts_alpha_is_its_meshs_extra_and_reads_back(tmp_path: Path) -> None:
    """Owner, 2026-11-14: the viewer and the covers read one value, `scadbuddy_alpha`."""
    out = tmp_path / "preview.glb"
    clear = ColourPart(1, "Color 1", "#FFFFFF", trimesh.creation.box(extents=(1, 1, 1)), alpha=128)
    write_glb([clear, _parts()[1]], out)

    data = out.read_bytes()
    length = struct.unpack("<I", data[12:16])[0]
    extras = {
        mesh["name"]: mesh.get("extras", {}).get("scadbuddy_alpha")
        for mesh in json.loads(data[20 : 20 + length])["meshes"]
    }
    assert extras == {"Color 1": 128, "Color 2": None}
    # The material stays opaque: the extra is the one source.
    assert _material_factors(out)["Color 1"][3] == 1.0
    assert {part.name: part.alpha for part in read_glb(out)} == {"Color 1": 128, "Color 2": 255}


def test_a_part_that_knows_its_slot_writes_it_as_its_meshs_extra(tmp_path: Path) -> None:
    """#6710 §8.2: a file listing's page recolours each mesh by its slot."""
    out = tmp_path / "preview.glb"
    first, second = _parts()
    write_glb([replace(first, slot=2), second], out)

    data = out.read_bytes()
    length = struct.unpack("<I", data[12:16])[0]
    extras = {
        mesh["name"]: mesh.get("extras", {}).get(SLOT_EXTRA)
        for mesh in json.loads(data[20 : 20 + length])["meshes"]
    }
    assert extras == {"Color 1": 2, "Color 2": None}


def test_a_glb_alpha_of_zero_reads_back_at_the_floor(tmp_path: Path) -> None:
    """#6243 review: a file written otherwise never gives a part alpha 0, which the
    covers would divide by."""
    out = tmp_path / "preview.glb"
    clear = ColourPart(1, "Color 1", "#FFFFFF", trimesh.creation.box(extents=(1, 1, 1)), alpha=0)
    write_glb([clear], out)
    assert [part.alpha for part in read_glb(out)] == [MIN_PART_ALPHA]


def test_a_preview_written_before_1319_reads_back_its_srgb_colour(tmp_path: Path) -> None:
    """A saved output's GLB from before the fix holds the sRGB bytes as the factor."""
    out = tmp_path / "preview.glb"
    scene = trimesh.Scene()
    mesh = trimesh.creation.box(extents=(1, 1, 1))
    mesh.visual = trimesh.visual.TextureVisuals(
        material=trimesh.visual.material.PBRMaterial(baseColorFactor=[0, 71, 187, 255])
    )
    scene.add_geometry(mesh, geom_name="Color 1")
    out.write_bytes(scene.export(file_type="glb"))

    assert [part.colour for part in read_glb(out)] == ["#0047BB"]


def test_glb_is_y_up(tmp_path: Path) -> None:
    out = tmp_path / "preview.glb"
    write_glb(_parts(), out)
    scene = trimesh.load(out, file_type="glb")
    assert isinstance(scene, trimesh.Scene)
    # 10 x 20 x 6 in OpenSCAD's Z-up becomes 10 x 6 x 20 in glTF's Y-up.
    assert [round(float(v), 3) for v in scene.extents] == [10.0, 6.0, 20.0]


def test_write_glb_returns_the_z_up_bounding_box(tmp_path: Path) -> None:
    assert write_glb(_parts(), tmp_path / "preview.glb") == bounding_box(_parts())


def test_empty_part_list_is_rejected(tmp_path: Path) -> None:
    with pytest.raises(ValueError, match="at least one colour part"):
        write_glb([], tmp_path / "preview.glb")


def test_a_preview_reads_back_as_the_parts_it_was_written_from(tmp_path: Path) -> None:
    """Colours, names and Z-up millimetres: what a named view is drawn from (#252)."""
    out = tmp_path / "preview.glb"
    write_glb(_parts(), out)

    parts = read_glb(out)

    assert [(part.name, part.colour) for part in sorted(parts, key=lambda p: p.name)] == [
        ("Color 1", "#FF6AC1"),
        ("Color 2", "#1F6FEB"),
    ]
    assert bounding_box(parts) == bounding_box(_parts())


def test_a_painted_part_is_one_mesh_per_colour_it_prints(tmp_path: Path) -> None:
    """#3956: the painting shows. A box with one face painted whole in extruder 2 and one
    split between extruders 1 and 2 ("481") reads back as its own colour and both paints."""
    box = trimesh.creation.box(extents=(10, 10, 10))
    codes = ["" for _ in box.faces]
    codes[0], codes[1] = "8", "481"  # extruder 2 whole; split 1 / 2
    part = ColourPart(1, "Color 1", "#FFFFFF", box, Paint(tuple(codes), ("#FF0000", "#00FF00")))
    write_glb([part], tmp_path / "p.glb")
    faces = {p.colour: len(p.mesh.faces) for p in read_glb(tmp_path / "p.glb")}
    assert faces == {"#FFFFFF": 10, "#00FF00": 2, "#FF0000": 1}


def test_only_a_painted_parts_own_colour_keeps_its_slot() -> None:
    """#6710 §8.2: a painted colour prints in another slot, which the part does not know."""
    box = trimesh.creation.box(extents=(10, 10, 10))
    codes = ["" for _ in box.faces]
    codes[0] = "8"
    paint = Paint(tuple(codes), ("#FF0000", "#00FF00"))
    part = ColourPart(1, "Color 1", "#FFFFFF", box, paint, slot=0)
    assert {p.colour: p.slot for p in painted_pieces([part])} == {"#FFFFFF": 0, "#00FF00": None}


def test_a_painting_that_names_an_extruder_with_no_colour_is_refused() -> None:
    """A mesh model's `.paint.json` reaches here without the 3MF reader's check."""
    box = trimesh.creation.box(extents=(1, 1, 1))
    codes = ("8",) + ("",) * (len(box.faces) - 1)  # extruder 2, of one colour
    with pytest.raises(PaintCodeError, match="extruder 2"):
        painted_pieces([ColourPart(1, "Color 1", "#FFFFFF", box, Paint(codes, ("#FF0000",)))])


def test_each_colours_mesh_shares_its_corners() -> None:
    """A painted part's colour meshes are not triangle soup: a box with one painted face
    keeps its eight corners in its own colour's mesh, not three per face."""
    box = trimesh.creation.box(extents=(10, 10, 10))
    codes = ("4",) + ("",) * (len(box.faces) - 1)
    pieces = painted_pieces([ColourPart(1, "Color 1", "#FFFFFF", box, Paint(codes, ("#FF0000",)))])
    own = next(p for p in pieces if p.colour == "#FFFFFF")
    assert len(own.mesh.vertices) == 8


def test_a_split_faces_pieces_share_corners_with_the_faces_painted_whole() -> None:
    """A colour that paints some faces whole and pieces of others is one mesh: every
    colour's area is its faces', and a corner is not kept twice (#11650)."""
    box = trimesh.creation.box(extents=(10, 10, 10))
    # One face whole in extruder 1, one split into two halves: extruders 1 and 2.
    codes = ("4", "481") + ("",) * (len(box.faces) - 2)
    pieces = painted_pieces(
        [ColourPart(1, "Color 1", "#FFFFFF", box, Paint(codes, ("#FF0000", "#00FF00")))]
    )
    meshes = {p.colour: p.mesh for p in pieces}
    assert {colour: round(float(mesh.area), 6) for colour, mesh in meshes.items()} == {
        "#FFFFFF": 500.0,
        "#FF0000": 75.0,
        "#00FF00": 25.0,
    }
    for mesh in meshes.values():
        assert len(np.unique(np.asarray(mesh.vertices), axis=0)) == len(mesh.vertices)
