"""#6245: a template plate with no `echo(objects = N)` is written as its objects, so a
by-object print has objects to sequence (spec 2026-11-14-web-bambu-studio §6.2)."""

from __future__ import annotations

import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path

import numpy as np
import trimesh

from scadbuddy.render.bambu3mf import PlateParts, single_plate, write_plates_3mf
from scadbuddy.render.jobs import template_objects
from scadbuddy.render.split import ColourPart, Paint, group_shells
from scadbuddy.workflows.packing import GAP_MM

CORE = "{http://schemas.microsoft.com/3dmanufacturing/core/2015/02}"


def _box(extents: tuple[float, float, float], at: tuple[float, float, float]) -> trimesh.Trimesh:
    box: trimesh.Trimesh = trimesh.creation.box(extents=extents)
    box.apply_translation(np.array(at) + np.array(extents) / 2)
    return box


def _part(index: int, colour: str, *meshes: trimesh.Trimesh) -> ColourPart:
    joined = trimesh.util.concatenate(list(meshes))
    assert isinstance(joined, trimesh.Trimesh)
    return ColourPart(index, f"Color {index + 1}", colour, joined)


def _candles(count: int = 12, pitch: float = 20.0) -> list[trimesh.Trimesh]:
    """``count`` 10 mm candles in a row, 10 mm apart at the default pitch."""
    return [_box((10, 10, 60), (i * pitch, 0, 0)) for i in range(count)]


def _build_items(path: Path) -> int:
    with zipfile.ZipFile(path) as archive:
        root = ET.fromstring(archive.read("3D/3dmodel.model"))
    build = root.find(f"{CORE}build")
    assert build is not None
    return len(build.findall(f"{CORE}item"))


def test_twelve_candles_twelve_objects() -> None:
    groups = group_shells([_part(0, "#FF0000", *_candles())], gap_mm=GAP_MM)

    assert len(groups) == 12
    assert all(len(group) == 1 and group[0].colour == "#FF0000" for group in groups)
    # Each object is one candle, in order along X.
    lows = [float(group[0].mesh.bounds[0][0]) for group in groups]
    assert lows == sorted(lows)
    assert all(len(group[0].mesh.faces) == 12 for group in groups)


def test_letter_dot_one_object() -> None:
    """An "i" whose dot is 2 mm above its stem stays one object."""
    stem = _box((2, 10, 1), (0, 0, 0))
    dot = _box((2, 2, 1), (0, 12, 0))

    assert len(group_shells([_part(0, "#000000", stem, dot)], gap_mm=GAP_MM)) == 1


def test_shells_of_two_colours_that_touch_are_one_object() -> None:
    """Each candle's flame sits on it in another colour: candle and flame are one
    object, with one part per colour."""
    candles = _candles(3)
    flames = [_box((4, 4, 8), (i * 20 + 3, 3, 60)) for i in range(3)]

    groups = group_shells(
        [_part(0, "#FFFFFF", *candles), _part(1, "#FFA500", *flames)], gap_mm=GAP_MM
    )

    assert len(groups) == 3
    assert all([p.colour for p in group] == ["#FFFFFF", "#FFA500"] for group in groups)


def test_a_part_inside_anothers_outline_joins_it() -> None:
    """A pin standing inside a ring is closer than the gap to nothing on its
    bounding box, but inside the ring's outline it cannot print on its own."""
    ring = trimesh.creation.annulus(r_min=20, r_max=22, height=5)
    pin = _box((2, 2, 5), (-1, -1, -2.5))

    assert len(group_shells([_part(0, "#000000", ring, pin)], gap_mm=GAP_MM)) == 1


def test_a_painted_or_negative_part_keeps_one_object() -> None:
    """A painting's codes are per face of the whole part, and a negative part cuts its
    object: neither is split."""
    candles = _candles(2)
    plain = _part(0, "#FF0000", *candles)
    painted = ColourPart(
        0, "Color 1", "#FF0000", plain.mesh, Paint(("",) * len(plain.mesh.faces), ("#FF0000",))
    )

    assert len(group_shells([painted], gap_mm=GAP_MM)) == 1
    negative = ColourPart(1, "cut", "#FF0000", _box((1, 1, 1), (0, 0, 0)), negative=True)
    assert len(group_shells([plain, negative], gap_mm=GAP_MM)) == 1


def test_an_undeclared_plate_is_written_as_its_objects(tmp_path: Path) -> None:
    plate = single_plate([_part(0, "#FF0000", *_candles())])

    written = template_objects([plate], declared=1)
    write_plates_3mf(
        written, ["#FF0000"], tmp_path / "model.3mf", thumbnails=None, model_name="menorah"
    )

    assert len(set(written[0].objects)) == 12
    assert written[0].extruders == (1,) * 12
    assert _build_items(tmp_path / "model.3mf") == 12


def test_declared_objects_win(tmp_path: Path) -> None:
    """With `echo(objects = 3)` the template's three objects are written, whatever
    shells each holds."""
    candles = _candles(12)
    parts = tuple(_part(0, "#FF0000", *candles[i * 4 : i * 4 + 4]) for i in range(3))
    plate = PlateParts(parts, (1, 1, 1), (1, 2, 3))

    written = template_objects([plate], declared=3)
    write_plates_3mf(
        written, ["#FF0000"], tmp_path / "model.3mf", thumbnails=None, model_name="menorah"
    )

    assert written[0] is plate
    assert _build_items(tmp_path / "model.3mf") == 3


def test_one_solid_stays_one_object() -> None:
    plate = single_plate([_part(0, "#FF0000", _box((10, 10, 10), (0, 0, 0)))])

    assert template_objects([plate], declared=1)[0] is plate
