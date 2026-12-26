from __future__ import annotations

import io
import json
import math
import re
import shutil
import subprocess
import sys
import time
import zipfile
from pathlib import Path
from typing import Any, cast

import manifold3d
import numpy as np
import pytest
import trimesh
from pydantic import TypeAdapter

from scadbuddy.core.paths import DataPaths
from scadbuddy.meshmodel import section
from scadbuddy.meshmodel.edits import Edit
from scadbuddy.render import geometry, meshmatch
from scadbuddy.render.bambu3mf import (
    MAX_SETTINGS_BYTES,
    PROJECT_SETTINGS_NAME,
    PlateParts,
    rezipped,
    write_bambu_3mf,
    write_plates_3mf,
)
from scadbuddy.render.geometry import (
    FLOAT_MAX_EXTENT_MM,
    LAYER_MM,
    MAX_FLOATING_STARTS,
    MAX_REPORTED_EDGES,
    SPECK_MM3,
    WALL_MIN_SAMPLES,
    WALL_SAMPLES,
    GeometryAnalysis,
    NoSuchPlateError,
    OverhangBucket,
    Unreadable3MFError,
    analyze_3mf,
    analyze_geometry,
    edge_defects,
    floating_starts,
    parts_from_3mf,
    split_colours,
    wall_samples,
)
from scadbuddy.render.jobs import UNCOLOURED_WARNING
from scadbuddy.render.split import ColourPart
from tests.conftest import render_once

STORAGE_BOX = Path(__file__).resolve().parents[2] / "models" / "storage-box" / "model.scad"


def _part(mesh: trimesh.Trimesh, colour: str = "#FF0000", index: int = 1) -> ColourPart:
    return ColourPart(material_index=index, name=f"Color {index}", colour=colour, mesh=mesh)


def _cube(size: float = 10.0, at: tuple[float, float, float] = (0, 0, 0)) -> trimesh.Trimesh:
    """An axis-aligned cube with its lower corner at ``at``."""
    mesh: trimesh.Trimesh = trimesh.creation.box(extents=(size, size, size))
    mesh.apply_translation(np.array(at) + size / 2)
    return mesh


def _bucket(analysis: GeometryAnalysis, angle: int) -> OverhangBucket:
    return next(b for b in analysis.overhangs if b.min_angle_deg == angle)


def test_a_closed_cube_is_clean_and_measured() -> None:
    analysis = analyze_geometry([_part(_cube())])

    [part] = analysis.parts
    assert part.source == "solid"
    assert part.edges_checked
    assert (part.open_edges, part.non_manifold_edges) == (0, 0)
    assert part.volume_mm3 == pytest.approx(1000.0)
    assert analysis.edges == []

    assert analysis.bbox.size == pytest.approx((10, 10, 10))
    assert analysis.bed_z == pytest.approx(0.0)
    assert analysis.height_mm == pytest.approx(10.0)
    assert analysis.bed_contact_area_mm2 == pytest.approx(100.0)
    assert analysis.footprint is not None
    assert analysis.footprint.size[:2] == pytest.approx((10, 10))
    assert analysis.height_to_base_ratio == pytest.approx(1.0)
    # The bottom face is bed contact, not an overhang.
    assert all(bucket.area_mm2 == 0 and bucket.bbox is None for bucket in analysis.overhangs)

    assert analysis.thinnest_wall is not None
    assert analysis.thinnest_wall.thickness_mm == pytest.approx(10.0)
    assert analysis.smallest_feature is not None
    assert analysis.smallest_feature.islands == 1
    assert analysis.smallest_feature.min_extent_mm == pytest.approx(10.0)


def test_a_deleted_face_is_reported_as_open_edges_where_it_was() -> None:
    cube = _cube()
    # Drop both triangles of the top face (z == 10).
    top = np.flatnonzero((cube.vertices[cube.faces][:, :, 2] == 10).all(axis=1))
    assert len(top) == 2
    keep = np.setdiff1d(np.arange(len(cube.faces)), top)
    opened = trimesh.Trimesh(cube.vertices, cube.faces[keep], process=False)

    analysis = analyze_geometry([_part(opened, colour="#00FF00")])

    [part] = analysis.parts
    assert part.open_edges == 4
    assert part.non_manifold_edges == 0
    assert part.volume_mm3 is None
    assert len(analysis.edges) == 4
    for edge in analysis.edges:
        assert edge.kind == "open"
        assert (edge.part, edge.colour, edge.faces) == (1, "#00FF00", 1)
        # Every open edge is a rim of the missing top face.
        assert edge.start[2] == pytest.approx(10.0)
        assert edge.end[2] == pytest.approx(10.0)
        assert math.dist(edge.start, edge.end) == pytest.approx(10.0)


def test_cubes_sharing_an_edge_touch_there_and_are_no_defect() -> None:
    """#10238: two closed solids that meet along a line. Bambu Studio's CLI counts no
    non-manifold edge for this part (v02.09.02.62, measured 2026-12-10)."""
    touching = cast(trimesh.Trimesh, trimesh.util.concatenate([_cube(), _cube(at=(10, 10, 0))]))

    analysis = analyze_geometry([_part(touching)])

    [part] = analysis.parts
    assert (part.open_edges, part.non_manifold_edges, part.touching_edges) == (0, 0, 1)
    assert analysis.edges == []
    assert part.volume_mm3 == pytest.approx(2000.0)


def _sharing_an_edge_by_index() -> trimesh.Trimesh:
    """Two cubes that share an edge, written with one vertex per coordinate: the
    edge's four triangles name the same two vertex indices."""
    shared = cast(trimesh.Trimesh, trimesh.util.concatenate([_cube(), _cube(at=(10, 10, 0))]))
    shared.merge_vertices()
    assert len(shared.vertices) == 14
    return shared


def test_cubes_sharing_an_edge_and_its_vertex_indices_are_non_manifold_there() -> None:
    """#10238: a slicer that counts by index reports this edge, so the checks do too,
    whatever the directions of its triangles."""
    analysis = analyze_geometry([_part(_sharing_an_edge_by_index())])

    [part] = analysis.parts
    assert (part.open_edges, part.non_manifold_edges, part.touching_edges) == (0, 1, 0)
    [edge] = analysis.edges
    assert (edge.kind, edge.faces) == ("non_manifold", 4)
    assert sorted([edge.start, edge.end]) == [
        pytest.approx((10, 10, 0)),
        pytest.approx((10, 10, 10)),
    ]
    assert edge_defects(_sharing_an_edge_by_index()) == (0, 1)


def test_a_flat_shell_on_an_edge_touches_with_its_own_vertices_and_is_non_manifold_without() -> (
    None
):
    """Two triangles back to back that stand on a cube's edge. With vertices of their
    own they are a closed shell with no volume that touches the cube; with the cube's
    two vertices they put four triangles on its edge."""
    cube = _cube()
    first, second = (int(index) for index in cube.faces[0][:2])
    tip = cube.vertices[first] + (cube.vertices[first] - cube.centroid)
    count = len(cube.vertices)
    apart = trimesh.Trimesh(
        vertices=np.vstack([cube.vertices, cube.vertices[first], cube.vertices[second], tip]),
        faces=np.vstack(
            [cube.faces, [[count, count + 1, count + 2], [count + 1, count, count + 2]]]
        ),
        process=False,
    )
    joined = trimesh.Trimesh(
        vertices=np.vstack([cube.vertices, tip]),
        faces=np.vstack([cube.faces, [[first, second, count], [second, first, count]]]),
        process=False,
    )
    assert edge_defects(apart) == (0, 0)
    assert edge_defects(joined) == (0, 1)


def test_cubes_sharing_a_face_touch_along_its_edges_and_are_no_defect() -> None:
    """#10238: two shells stacked face to face. Each is closed; the face they share is
    inside the part, which the repair removes and no slicer check names."""
    stacked = cast(trimesh.Trimesh, trimesh.util.concatenate([_cube(), _cube(at=(10, 0, 0))]))

    analysis = analyze_geometry([_part(stacked)])

    [part] = analysis.parts
    assert (part.open_edges, part.non_manifold_edges) == (0, 0)
    # The shared face's four sides, and its diagonal where both cubes cut it alike.
    assert part.touching_edges in (4, 5)
    assert analysis.edges == []


def _self_touching() -> trimesh.Trimesh:
    """One solid that touches itself: two cubes that share an edge under a slab that
    joins them, as Manifold writes their union (one piece, the edge's four triangles
    paired by index)."""

    def solid(mesh: trimesh.Trimesh) -> manifold3d.Manifold:
        return manifold3d.Manifold(
            manifold3d.Mesh64(
                vert_properties=np.asarray(mesh.vertices, dtype=np.float64),
                tri_verts=np.asarray(mesh.faces, dtype=np.uint64),
            )
        )

    united = manifold3d.Manifold.batch_boolean(
        [
            solid(_cube()),
            solid(_cube(at=(10, 10, 0))),
            solid(_box((20, 20, 2), at=(0, 0, 10))),
        ],
        manifold3d.OpType.Add,
    )
    assert len(united.decompose()) == 1
    mesh = united.to_mesh64()
    return trimesh.Trimesh(
        vertices=np.asarray(mesh.vert_properties)[:, :3],
        faces=np.asarray(mesh.tri_verts),
        process=False,
    )


def test_a_solid_that_touches_itself_along_an_edge_is_no_defect() -> None:
    """#10238: what the mesh repair writes for the sculpt of #10166, which SB1001
    reported as non-manifold edges of the repaired mesh."""
    analysis = analyze_geometry([_part(_self_touching())])

    [part] = analysis.parts
    assert (part.open_edges, part.non_manifold_edges, part.touching_edges) == (0, 0, 1)
    assert analysis.edges == []
    assert part.volume_mm3 == pytest.approx(2000.0 + 20 * 20 * 2)


def _finned(mesh: trimesh.Trimesh) -> trimesh.Trimesh:
    """``mesh`` with one more triangle that stands on its first triangle's first edge:
    a wall with no thickness."""
    first, second = mesh.faces[0][:2]
    tip = mesh.vertices[first] + (mesh.vertices[first] - mesh.centroid)
    return trimesh.Trimesh(
        vertices=np.vstack([mesh.vertices, [tip]]),
        faces=np.vstack([mesh.faces, [[first, second, len(mesh.vertices)]]]),
        process=False,
    )


def test_a_wall_with_no_thickness_is_non_manifold_where_it_stands() -> None:
    analysis = analyze_geometry([_part(_finned(_cube()))])

    [part] = analysis.parts
    assert (part.open_edges, part.non_manifold_edges, part.touching_edges) == (2, 1, 0)
    assert part.volume_mm3 is None
    [edge] = [edge for edge in analysis.edges if edge.kind == "non_manifold"]
    assert edge.faces == 3


def test_four_triangles_on_an_edge_that_do_not_pair_up_are_non_manifold() -> None:
    """Two walls with no thickness on one edge: four triangles, three of them one way
    along it."""
    cube = _cube()
    first, second = cube.faces[0][:2]
    tips = [cube.vertices[first] * 2 - cube.centroid, cube.vertices[second] * 2 - cube.centroid]
    count = len(cube.vertices)
    finned = trimesh.Trimesh(
        vertices=np.vstack([cube.vertices, tips]),
        faces=np.vstack([cube.faces, [[first, second, count], [first, second, count + 1]]]),
        process=False,
    )
    kinds = geometry.edge_kinds(np.asarray(finned.faces, dtype=np.int64))
    assert (int(kinds.non_manifold.sum()), int(kinds.touching.sum())) == (1, 0)
    assert kinds.uses[kinds.non_manifold].tolist() == [4]


def test_a_meshs_edges_are_counted_without_a_unique_of_rows(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """#6920: numpy sorts rows (``np.unique`` with an axis) holding the interpreter lock,
    for seconds on a sculpt's edges, and the render worker's event loop stops with it.
    The edges are counted as integers, and come out as the rows would."""
    faces = np.random.default_rng(6920).integers(0, 40, (500, 3))
    directed = np.concatenate([faces[:, [0, 1]], faces[:, [1, 2]], faces[:, [2, 0]]])
    rows, inverse, counts = np.unique(
        np.sort(directed, axis=1), axis=0, return_inverse=True, return_counts=True
    )
    ahead = np.bincount(inverse.reshape(-1), weights=directed[:, 0] < directed[:, 1])
    unique, axes = np.unique, []

    def watched(values: Any, *args: Any, **kwargs: Any) -> Any:
        axes.append(kwargs.get("axis"))
        return unique(values, *args, **kwargs)

    monkeypatch.setattr(np, "unique", watched)
    found = geometry._edge_rows(faces)
    none = geometry._edge_rows(faces[:0])
    assert axes == [None, None]
    for got, expected in zip(found, (rows, inverse.reshape(-1), counts, ahead), strict=True):
        assert got.dtype == np.int64
        assert got.tolist() == expected.tolist()
    assert [each.shape for each in none] == [(0, 2), (0,), (0,), (0,)]


def test_an_overhanging_slab_fills_every_bucket() -> None:
    # A 10 mm pillar with a 30 x 10 x 2 slab on top, overhanging 10 mm each side.
    # Built from three 10 mm segments rather than one box so the middle segment's
    # triangles sit entirely over the pillar and the outer two entirely off it --
    # a single 30 mm box's bottom is just two triangles spanning the whole length,
    # too coarse for the support test below to resolve per-region.
    pillar = _cube()
    segments = [trimesh.creation.box(extents=(10, 10, 2)) for _ in range(3)]
    for segment, x in zip(segments, (-5, 5, 15), strict=True):
        segment.apply_translation((x, 5, 11))
    slab = cast(trimesh.Trimesh, trimesh.util.concatenate(segments))
    model = [_part(pillar, "#FF0000", 1), _part(slab, "#0000FF", 2)]

    analysis = analyze_geometry(model)

    # The slab's whole underside is a 90 degree ceiling, but the 10x10 mm middle
    # rests flush on the pillar -- support, not overhang (#756) -- so only the
    # 10 mm overhang on each side (100 mm^2 apiece) fills every bucket.
    for angle in (45, 60, 75):
        bucket = _bucket(analysis, angle)
        assert bucket.area_mm2 == pytest.approx(200.0)
        assert bucket.bbox is not None
        assert bucket.bbox.min[2] == pytest.approx(10.0)
    assert analysis.bed_contact_area_mm2 == pytest.approx(100.0)
    assert analysis.height_mm == pytest.approx(12.0)
    assert analysis.height_to_base_ratio == pytest.approx(1.2)
    assert analysis.thinnest_wall is not None
    assert analysis.thinnest_wall.thickness_mm == pytest.approx(2.0)
    assert (analysis.thinnest_wall.part, analysis.thinnest_wall.colour) == (2, "#0000FF")
    assert analysis.smallest_feature is not None
    assert analysis.smallest_feature.min_extent_mm == pytest.approx(2.0)
    assert analysis.smallest_feature.islands == 2


def test_overhang_buckets_follow_the_angle_below_horizontal() -> None:
    # A block whose underside slopes up 25 degrees: its normal tips 65 degrees below
    # horizontal, so it is a 65 degree overhang -- in the 45 and 60 buckets only.
    rise = math.tan(math.radians(25)) * 10
    wedge = trimesh.creation.box(extents=(10, 10, 20))
    wedge.apply_translation((5, 5, 10))
    vertices = wedge.vertices.copy()
    vertices[(vertices[:, 0] == 10) & (vertices[:, 2] == 0), 2] = rise
    wedge = trimesh.Trimesh(vertices, wedge.faces, process=False)
    underside = 10 * math.hypot(10, rise)

    analysis = analyze_geometry([_part(wedge)])

    assert _bucket(analysis, 45).area_mm2 == pytest.approx(underside)
    assert _bucket(analysis, 60).area_mm2 == pytest.approx(underside)
    assert _bucket(analysis, 75).area_mm2 == pytest.approx(0.0)
    # It touches the bed only along one edge, so there is no contact area.
    assert analysis.bed_contact_area_mm2 == 0
    assert analysis.height_to_base_ratio is None


def test_a_part_resting_on_another_part_is_not_reported_as_overhang() -> None:
    # #756: a second part stacked flush on a base, z 0..4 then 4..6.8 -- the
    # keychain's letters sitting on its base plate -- is supported by the part
    # below, not overhanging air.
    base = trimesh.creation.box(extents=(10, 10, 4))
    base.apply_translation((5, 5, 2))
    top = trimesh.creation.box(extents=(10, 10, 2.8))
    top.apply_translation((5, 5, 4 + 2.8 / 2))
    model = [_part(base, "#FF0000", 1), _part(top, "#0000FF", 2)]

    analysis = analyze_geometry(model)

    assert all(bucket.area_mm2 == 0 and bucket.bbox is None for bucket in analysis.overhangs)


def test_a_slab_five_mm_above_a_pillar_still_overhangs() -> None:
    # A true overhang must keep reporting even with the support test in place: the
    # slab floats 5 mm clear of the pillar beneath it -- well past BED_TOLERANCE_MM
    # -- so nothing actually supports its underside.
    pillar = trimesh.creation.box(extents=(2, 2, 5))
    pillar.apply_translation((5, 5, 2.5))
    slab = trimesh.creation.box(extents=(10, 10, 2))
    slab.apply_translation((5, 5, 11))  # pillar top at z=5, slab bottom at z=10
    model = [_part(pillar, "#FF0000", 1), _part(slab, "#0000FF", 2)]

    analysis = analyze_geometry(model)

    assert _bucket(analysis, 60).area_mm2 == pytest.approx(100.0)


def test_a_smaller_part_fully_inside_its_base_is_not_overhang() -> None:
    # Mirrors the keychain shape from #756: a raised part whose footprint sits
    # entirely inside the part beneath it, so nothing pokes out over open air.
    base = trimesh.creation.box(extents=(60, 25, 4))
    base.apply_translation((30, 12.5, 2))
    raised = trimesh.creation.box(extents=(40, 10, 2.8))
    raised.apply_translation((30, 12.5, 4 + 2.8 / 2))
    model = [_part(base, "#0047BB", 1), _part(raised, "#FF1493", 2)]

    analysis = analyze_geometry(model)

    assert all(bucket.area_mm2 == 0 and bucket.bbox is None for bucket in analysis.overhangs)


def test_split_parts_are_not_edge_checked() -> None:
    opened = trimesh.Trimesh(_cube().vertices, _cube().faces[:-2], process=False)

    analysis = analyze_geometry([_part(opened, "#123456")], split={"#123456"})

    [part] = analysis.parts
    assert part.source == "split"
    assert not part.edges_checked
    assert part.open_edges is None
    assert analysis.edges == []


def test_located_edges_are_capped_but_counted() -> None:
    # A triangle soup: every edge is open.
    count = MAX_REPORTED_EDGES  # three edges each, so well over the cap
    vertices = np.array([[i * 3.0, 0, 0] for i in range(count)] * 3, dtype=np.float64)
    vertices[count : 2 * count, 0] += 1
    vertices[2 * count :, 1] += 1
    faces = np.array([[i, i + count, i + 2 * count] for i in range(count)])
    soup = trimesh.Trimesh(vertices, faces, process=False)

    analysis = analyze_geometry([_part(soup)])

    assert analysis.parts[0].open_edges == 3 * count
    assert len(analysis.edges) == MAX_REPORTED_EDGES
    assert analysis.edges_truncated


def test_split_colours_reads_the_render_warnings() -> None:
    colours = ["#FF0000", "#00FF00"]
    assert split_colours([UNCOLOURED_WARNING], colours) == set(colours)
    assert split_colours(
        ["#00FF00: no closed solid (boom); used the split mesh", "unrelated"], colours
    ) == {"#00FF00"}
    assert split_colours(["plate thumbnail timed out"], colours) == set()


def test_the_3mf_round_trips_to_the_same_parts(tmp_path: Path) -> None:
    path = tmp_path / "model.3mf"
    write_bambu_3mf(
        [_part(_cube(), "#FF0000", 1), _part(_cube(at=(20, 0, 0)), "#0000FF", 2)],
        path,
        thumbnails=None,
    )

    parts = parts_from_3mf(path)
    assert [(p.name, p.colour) for p in parts] == [("Color 1", "#FF0000"), ("Color 2", "#0000FF")]
    analysis = analyze_3mf(
        path, warnings=["#0000FF: the solid render was empty; used the split mesh"]
    )
    assert [p.source for p in analysis.parts] == ["solid", "split"]
    # Model coordinates, not the plate placement the build item carries.
    assert analysis.bbox.min == pytest.approx((0, 0, 0))
    assert analysis.bbox.max == pytest.approx((30, 10, 10))


def _two_plates_sharing_a_colour(path: Path) -> Path:
    """Plate 1: a red 10 mm cube and a blue one beside it. Plate 2: a red 30 mm cube.
    Both plates are drawn at the origin, so their meshes overlap in model space."""
    write_plates_3mf(
        [
            PlateParts(
                (_part(_cube(), "#FF0000", 1), _part(_cube(at=(20, 0, 0)), "#0000FF", 2)), (1, 2)
            ),
            PlateParts((_part(_cube(30), "#FF0000", 1),), (1,)),
        ],
        ["#FF0000", "#0000FF"],
        path,
        thumbnails=None,
    )
    return path


def test_each_plate_is_measured_on_its_own(tmp_path: Path) -> None:
    path = _two_plates_sharing_a_colour(tmp_path / "model.3mf")

    first = analyze_3mf(path)
    assert (first.plate, first.plates) == (1, 2)
    assert [(p.part, p.colour) for p in first.parts] == [(1, "#FF0000"), (2, "#0000FF")]
    assert first.bbox.max == pytest.approx((30, 10, 10))

    second = analyze_3mf(path, plate=2)
    assert (second.plate, second.plates) == (2, 2)
    # The red part is extruder 1 on plate 2 too, and only plate 2's cube is measured.
    assert [(p.part, p.colour) for p in second.parts] == [(1, "#FF0000")]
    assert second.bbox.max == pytest.approx((30, 30, 30))
    assert second.thinnest_wall is not None
    assert second.thinnest_wall.thickness_mm == pytest.approx(30)
    assert [p.material_index for p in parts_from_3mf(path, 2)] == [1]


def test_a_plate_the_3mf_does_not_have_is_its_own_error(tmp_path: Path) -> None:
    path = _two_plates_sharing_a_colour(tmp_path / "model.3mf")
    with pytest.raises(NoSuchPlateError, match="no plate 3; the 3MF has 2"):
        analyze_3mf(path, plate=3)

    single = tmp_path / "single.3mf"
    write_bambu_3mf([_part(_cube())], single, thumbnails=None)
    assert (analyze_3mf(single).plate, analyze_3mf(single).plates) == (1, 1)
    with pytest.raises(NoSuchPlateError):
        parts_from_3mf(single, 2)


def test_settings_past_the_cap_make_the_3mf_unreadable(tmp_path: Path) -> None:
    """#6799: the file is untrusted, so its colours are read within
    `MAX_SETTINGS_BYTES`, as plate fit and the send read them."""
    path = tmp_path / "model.3mf"
    write_bambu_3mf([_part(_cube())], path, thumbnails=None)
    with zipfile.ZipFile(path) as archive:
        settings = json.loads(archive.read(PROJECT_SETTINGS_NAME))
    settings["padding"] = "x" * MAX_SETTINGS_BYTES
    path.write_bytes(
        rezipped(path.read_bytes(), {PROJECT_SETTINGS_NAME: json.dumps(settings).encode()})
    )
    with pytest.raises(Unreadable3MFError, match="ArchiveTooLargeError"):
        parts_from_3mf(path)


def test_nothing_to_analyse_is_an_error() -> None:
    with pytest.raises(ValueError, match="no geometry"):
        analyze_geometry([])


def test_an_empty_part_is_still_reported() -> None:
    empty = trimesh.Trimesh(np.zeros((0, 3)), np.zeros((0, 3), dtype=np.int64), process=False)

    analysis = analyze_geometry([_part(_cube(), "#FF0000", 1), _part(empty, "#0000FF", 2)])

    assert [(p.part, p.colour, p.triangles) for p in analysis.parts] == [
        (1, "#FF0000", 12),
        (2, "#0000FF", 0),
    ]
    empty_part = analysis.parts[1]
    assert empty_part.bbox is None
    assert not empty_part.edges_checked
    assert empty_part.open_edges is None
    assert analysis.bbox.size == pytest.approx((10, 10, 10))


def _rewrite(source: Path, target: Path, entry: str, payload: bytes) -> None:
    with zipfile.ZipFile(source) as original, zipfile.ZipFile(target, "w") as out:
        for info in original.infolist():
            out.writestr(info, payload if info.filename == entry else original.read(info))


@pytest.mark.parametrize(
    ("entry", "payload"),
    [
        ("3D/Objects/object_1.model", b"<model><resources><object"),
        ("Metadata/project_settings.config", b"{not json"),
    ],
)
def test_a_damaged_3mf_is_unreadable_not_a_crash(
    tmp_path: Path, entry: str, payload: bytes
) -> None:
    good = tmp_path / "good.3mf"
    write_bambu_3mf([_part(_cube())], good, thumbnails=None)
    bad = tmp_path / "bad.3mf"
    _rewrite(good, bad, entry, payload)

    with pytest.raises(Unreadable3MFError):
        analyze_3mf(bad)


def test_a_file_that_is_not_a_zip_is_unreadable(tmp_path: Path) -> None:
    path = tmp_path / "model.3mf"
    path.write_bytes(b"not a zip")
    with pytest.raises(Unreadable3MFError):
        analyze_3mf(path)


def test_the_wall_ray_count_shrinks_with_the_part_so_the_work_is_bounded() -> None:
    assert wall_samples(0) == 0
    assert wall_samples(12) == WALL_SAMPLES
    for triangles in (10_000, 200_000, 1_000_000, 5_000_000):
        rays = wall_samples(triangles)
        assert WALL_MIN_SAMPLES <= rays <= WALL_SAMPLES
        assert rays == WALL_MIN_SAMPLES or rays * triangles <= geometry.WALL_PAIR_BUDGET


def test_a_large_part_casts_fewer_rays(monkeypatch: pytest.MonkeyPatch) -> None:
    sphere = trimesh.creation.icosphere(subdivisions=3)  # 1280 faces
    monkeypatch.setattr(geometry, "WALL_PAIR_BUDGET", 100 * len(sphere.faces))

    analysis = analyze_geometry([_part(sphere)])

    assert analysis.thinnest_wall is not None
    assert analysis.thinnest_wall.samples == 100


@pytest.mark.requires_openscad
@pytest.mark.skipif(not STORAGE_BOX.is_file(), reason="models/storage-box is not present")
async def test_a_bundled_model_analyses_as_closed_and_printable(tmp_path: Path) -> None:
    """The shipped storage box, lidless: one closed colour, 2 mm walls on a 1.6 mm
    floor, flat on the bed and nothing overhanging."""
    paths = DataPaths(tmp_path)
    paths.ensure()
    paths.model_dir("storage-box").mkdir(parents=True)
    shutil.copy(STORAGE_BOX, paths.model_source("storage-box"))

    done, _ = await render_once(paths, "storage-box", {"lid_type": "none"})
    assert done.result is not None

    analysis = analyze_3mf(paths.root / done.result.model_3mf, warnings=done.result.warnings)

    assert analysis.parts
    for part in analysis.parts:
        assert part.source == "solid"
        assert (part.open_edges, part.non_manifold_edges) == (0, 0)
        assert part.volume_mm3 is not None and part.volume_mm3 > 0
    assert analysis.edges == []
    assert analysis.height_mm == pytest.approx(done.result.bbox_mm.size[2], abs=0.01)
    assert analysis.bed_contact_area_mm2 > 3000
    assert _bucket(analysis, 45).area_mm2 == pytest.approx(0.0, abs=1.0)
    assert analysis.thinnest_wall is not None
    assert 1.0 < analysis.thinnest_wall.thickness_mm <= 2.05


EDITS = TypeAdapter(list[Edit])


def revolved(profile: list[tuple[float, float]]) -> trimesh.Trimesh:
    return trimesh.creation.revolve(np.array(profile, dtype=float), sections=64)


def carrot() -> trimesh.Trimesh:
    """Body r 10 to z 30, neck r 3 to 35, tuft r 7 to 45 (r 6 puts the neck's top layers
    exactly on the 25 % rule, which float noise flips)."""
    return revolved([(0, 0), (10, 0), (10, 30), (3, 30), (3, 35), (7, 35), (7, 45), (0, 45)])


def test_a_carrots_neck_is_a_weak_joint_with_a_split_that_fits() -> None:
    """Spec 2026-10-11 section 9 on the test carrot: the neck is under a quarter of the
    body below it, with more than 1 cm3 above."""
    [joint] = analyze_geometry([_part(carrot())]).weak_joints
    assert 30 < joint.z < 35
    assert joint.area_mm2 < 0.25 * joint.neighbour_area_mm2
    assert joint.volume_above_mm3 >= 1000
    assert joint.room_mm == pytest.approx(3 * math.cos(math.pi / 64), rel=1e-6)
    suggestion = joint.suggestion
    assert suggestion.object is None
    assert suggestion.point == pytest.approx((0, 0, joint.z), abs=1e-6)
    assert suggestion.normal == (0, 0, 1)
    assert suggestion.joint is not None
    assert suggestion.joint.diameter == round(1.2 * joint.room_mm, 2)
    assert suggestion.joint.peg_on == "above"  # the socket goes into the wide body
    # The suggestion is an edit_scene edit once it names its object.
    [edit] = EDITS.validate_python([{**suggestion.model_dump(), "object": "o1"}])
    assert edit.edit == "split_at_plane"


def test_two_colours_printed_as_one_piece_are_measured_together() -> None:
    """The demo's carrot: an orange body and a green neck and tuft sharing the z = 30
    face. Apart, neither has a weak section; together the neck is one."""
    body = revolved([(0, 0), (10, 0), (10, 30), (3, 30), (0, 30)])
    leaves = revolved([(0, 30), (3, 30), (3, 35), (7, 35), (7, 45), (0, 45)])
    analysis = analyze_geometry([_part(body, "#F08A24", 1), _part(leaves, "#3A7D2C", 2)])
    [joint] = analysis.weak_joints
    assert joint.parts == [1, 2]
    assert 30 < joint.z < 35


def test_two_carrots_are_two_weak_joints() -> None:
    other = carrot()
    other.apply_translation((40, 0, 0))
    both = trimesh.util.concatenate([carrot(), other])
    assert isinstance(both, trimesh.Trimesh)
    joints = analyze_geometry([_part(both)]).weak_joints
    assert sorted(round(j.centroid[0]) for j in joints) == [0, 40]


def test_a_straight_cylinder_has_no_weak_joint() -> None:
    assert (
        analyze_geometry([_part(trimesh.creation.cylinder(radius=10, height=40))]).weak_joints == []
    )


def test_a_small_tip_is_no_weak_joint() -> None:
    """A cone narrows to nothing, but under 1 cm3 is above any narrow layer."""
    cone = revolved([(0, 0), (10, 0), (0, 30)])
    assert analyze_geometry([_part(cone)]).weak_joints == []


def _bed_to_z(mesh: trimesh.Trimesh) -> trimesh.Trimesh:
    mesh.apply_translation((0, 0, -mesh.bounds[0][2]))
    return mesh


@pytest.mark.parametrize(
    "mesh",
    [
        trimesh.creation.icosphere(subdivisions=4, radius=20),
        trimesh.creation.capsule(height=30, radius=10),
        revolved([(0, 0), (20, 0), (0, 40)]),
    ],
    ids=["sphere", "capsule", "cone-tip-up"],
)
def test_a_curved_end_is_no_weak_joint(mesh: trimesh.Trimesh) -> None:
    """The layers within a window of an end have no full window on one side, so a
    tapering end is not a narrow layer (measured: a sphere reported z=0.1)."""
    assert analyze_geometry([_part(_bed_to_z(mesh))]).weak_joints == []


def test_a_cone_tip_down_is_no_weak_joint() -> None:
    cone = revolved([(0, 0), (0, 40), (20, 40)])
    assert analyze_geometry([_part(_bed_to_z(cone))]).weak_joints == []


def test_a_thin_wall_on_a_floor_is_no_weak_joint() -> None:
    """A cup: its walls are an eighth of the floor below them, but the section is a
    ring, whose centre is outside it (measured: a planter in file 688)."""
    cup = revolved([(0, 0), (30, 0), (30, 30), (28, 30), (28, 2), (0, 2)])
    assert analyze_geometry([_part(cup)]).weak_joints == []


def test_a_neck_too_thin_for_a_peg_suggests_no_joint() -> None:
    """Room 1.5 mm: a 1.8 mm peg needs 0.9 + 0.2 + 0.8 = 1.9 mm."""
    thin = revolved([(0, 0), (10, 0), (10, 30), (1.5, 30), (1.5, 35), (8, 35), (8, 45), (0, 45)])
    [joint] = analyze_geometry([_part(thin)]).weak_joints
    assert joint.suggestion.joint is None


def test_an_open_split_part_is_not_sectioned() -> None:
    assert analyze_geometry([_part(carrot())], split={"#FF0000"}).weak_joints == []


def test_thousands_of_islands_are_sectioned_quickly() -> None:
    boxes = []
    for i in range(3000):
        box = trimesh.creation.box((1, 1, 1))
        box.apply_translation(((i % 60) * 2.0, (i // 60) * 2.0, 0))
        boxes.append(box)
    many = trimesh.util.concatenate(boxes)
    assert isinstance(many, trimesh.Trimesh)
    part = _part(many)
    welded = [geometry._welded(part.mesh)]
    started = time.monotonic()
    assert geometry.weak_joints([part], welded, [1], ()) == []
    assert time.monotonic() - started < 3
    assert analyze_geometry([part]).weak_joints == []


def test_a_stack_of_necks_measures_no_more_than_the_attempt_cap(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """One piece (each carrot's tuft touches the next body), many weak runs."""
    calls = []
    real = section.measure

    def counting(*args: Any, **kwargs: Any) -> Any:
        calls.append(1)
        return real(*args, **kwargs)

    monkeypatch.setattr("scadbuddy.render.geometry.measure", counting)
    stack = revolved([(0, 0), *[p for k in range(30) for p in _stage(k * 45.0)], (0, 30 * 45.0)])
    joints = analyze_geometry([_part(stack)]).weak_joints
    assert 0 < len(joints) <= geometry.MAX_WEAK_JOINTS
    assert len(calls) <= geometry.MAX_WEAK_ATTEMPTS


def _stage(base: float) -> list[tuple[float, float]]:
    return [
        (10, base),
        (10, base + 30),
        (3, base + 30),
        (3, base + 35),
        (7, base + 35),
        (7, base + 45),
    ]


def test_parts_match_points_refuses_are_not_joined(monkeypatch: pytest.MonkeyPatch) -> None:
    def refuse(*args: Any, **kwargs: Any) -> Any:
        raise ValueError("too many points in one cell")

    monkeypatch.setattr("scadbuddy.render.geometry.match_points", refuse)
    body = revolved([(0, 0), (10, 0), (10, 30), (3, 30), (0, 30)])
    leaves = revolved([(0, 30), (3, 30), (3, 35), (7, 35), (7, 45), (0, 45)])
    analysis = analyze_geometry([_part(body, "#F08A24", 1), _part(leaves, "#3A7D2C", 2)])
    assert [j.parts for j in analysis.weak_joints] == [[2]]  # the leaves alone, not the pair


def test_only_parts_whose_boxes_touch_are_matched(monkeypatch: pytest.MonkeyPatch) -> None:
    """Parts far apart share no point, so `match_points` is asked only of the pair whose
    boxes (grown by the touch tolerance) meet, not of all n(n-1)/2."""
    asked: list[tuple[int, int]] = []
    real = meshmatch.match_points

    def counting(source: Any, query: Any, tol: float) -> Any:
        asked.append((len(source), len(query)))
        return real(source, query, tol)

    monkeypatch.setattr(geometry, "match_points", counting)
    cubes = [_cube(10, (100.0 * i, 0, 0)) for i in range(8)]
    cubes[1].apply_translation((-100.0 + 10.0, 0, 0))  # cube 1 now touches cube 0
    welded = [(np.asarray(c.vertices), np.asarray(c.faces)) for c in cubes]
    pieces = geometry._pieces(welded)
    assert len(asked) == 1
    assert sorted(members for members, _, _ in pieces) == [[0, 1], [2], [3], [4], [5], [6], [7]]


def test_analysing_geometry_does_not_load_the_scene_edits() -> None:
    """`render.geometry` needs the joint spec and the section maths, not `edits` (the
    scene's whole edit vocabulary), so a plain render's analysis stays off that stack."""
    code = (
        "import sys, scadbuddy.render.geometry; print('scadbuddy.meshmodel.edits' in sys.modules)"
    )
    out = subprocess.run(
        [sys.executable, "-c", code], capture_output=True, text=True, check=True
    ).stdout
    assert out.strip() == "False"


# --- #10166: bed gaps, floating starts, loose pieces ---------------------------------


def _box(
    size: tuple[float, float, float], at: tuple[float, float, float] = (0, 0, 0)
) -> trimesh.Trimesh:
    """An axis-aligned box with its lower corner at ``at``."""
    mesh: trimesh.Trimesh = trimesh.creation.box(extents=size)
    mesh.apply_translation(np.array(at) + np.array(size) / 2)
    return mesh


def _joined(*meshes: trimesh.Trimesh) -> trimesh.Trimesh:
    return cast(trimesh.Trimesh, trimesh.util.concatenate(list(meshes)))


def test_edge_defects_counts_as_the_analysis_does() -> None:
    assert edge_defects(_cube()) == (0, 0)
    box = _cube()
    top = np.where(box.face_normals[:, 2] > 0.99)[0]
    keep = np.setdiff1d(np.arange(len(box.faces)), top)
    opened = trimesh.Trimesh(vertices=box.vertices, faces=box.faces[keep], process=False)
    assert edge_defects(opened) == (4, 0)
    # Closed solids that only touch along an edge: no defect (#10238).
    assert edge_defects(_joined(_cube(), _cube(at=(10, 10, 0)))) == (0, 0)
    assert edge_defects(_finned(_cube())) == (2, 1)
    assert edge_defects(trimesh.Trimesh()) == (0, 0)


def test_a_part_that_starts_a_hair_above_the_bed_is_a_bed_gap() -> None:
    """The defect of #10166: one colour ends 0.01 mm lower than the other, so the
    placement puts a 0.01 mm skin under the second part's first layer."""
    analysis = analyze_geometry(
        [
            _part(_cube(at=(0, 0, -0.01)), "#FF0000", 1),
            _part(_cube(at=(10, 0, 0)), "#0000FF", 2),
        ]
    )
    [gap] = analysis.bed_gaps
    assert (gap.kind, gap.part, gap.colour) == ("gap", 2, "#0000FF")
    assert gap.distance_mm == pytest.approx(0.01)
    assert gap.low_z == pytest.approx(0.0)
    assert analysis.bed_z == pytest.approx(-0.01)


@pytest.mark.parametrize("lift", [0.0, LAYER_MM, 5.0])
def test_a_part_on_the_bed_or_a_layer_or_more_above_it_is_no_bed_gap(lift: float) -> None:
    analysis = analyze_geometry(
        [_part(_cube(), "#FF0000", 1), _part(_cube(at=(10, 0, lift)), "#0000FF", 2)]
    )
    assert analysis.bed_gaps == []


def test_a_part_placed_below_z_0_is_reported_with_its_depth() -> None:
    parts = [_part(_cube(), "#FF0000", 1), _part(_cube(at=(10, 0, 0)), "#0000FF", 2)]
    assert analyze_geometry(parts, placed_z=0.0).bed_gaps == []
    assert analyze_geometry(parts).bed_gaps == []
    found = analyze_geometry(parts, placed_z=-0.3).bed_gaps
    assert [(gap.kind, gap.part) for gap in found] == [("below_bed", 1), ("below_bed", 2)]
    assert found[0].distance_mm == pytest.approx(0.3)


def test_the_3mfs_build_item_gives_the_placed_z(tmp_path: Path) -> None:
    """The writer lifts the model so its lowest vertex is on the bed, so nothing it
    writes is below the bed, and the gap is still measured."""
    path = tmp_path / "model.3mf"
    write_bambu_3mf(
        [
            _part(_cube(at=(0, 0, -0.01)), "#FF0000", 1),
            _part(_cube(at=(10, 0, 0)), "#0000FF", 2),
        ],
        path,
        thumbnails=None,
    )
    analysis = analyze_3mf(path)
    assert [(gap.kind, gap.part) for gap in analysis.bed_gaps] == [("gap", 2)]


def test_a_block_that_starts_in_mid_air_is_a_floating_start() -> None:
    """A 2 x 2 x 1 mm block 5 mm up beside a cube, in another part: nothing is under
    its first layer."""
    analysis = analyze_geometry(
        [
            _part(_cube(), "#FF0000", 1),
            _part(_box((2, 2, 1), at=(15, 3, 5)), "#0000FF", 2),
        ]
    )
    assert analysis.floating_checked and not analysis.floating_truncated
    assert analysis.floating_total == 1
    [start] = analysis.floating_starts
    assert start.height_mm == pytest.approx(5.0)
    assert start.area_mm2 == pytest.approx(4.0, abs=0.5)
    assert start.centre[:2] == pytest.approx((16.0, 4.0), abs=0.11)
    assert start.bbox.min[0] == pytest.approx(15.0, abs=0.11)
    assert start.bbox.max[0] == pytest.approx(17.0, abs=0.11)
    assert (start.kind, start.part, analysis.floating_seams) == ("floating", None, 0)


def _floating(*beside: trimesh.Trimesh) -> GeometryAnalysis:
    """The analysis of a 20 mm cube with ``beside`` in the same part."""
    return analyze_geometry([_part(_joined(_box((20, 20, 20)), *beside))])


# #10239, #10250. Each case below was sliced with Bambu Studio's CLI v02.09.02.62 (H2C
# 0.4 nozzle, "0.20mm Standard @BBL H2C", supports off) on 2026-12-10 or 2026-12-13;
# the comment says whether it warned of floating regions.


def test_a_block_narrower_than_a_line_in_mid_air_is_no_floating_start() -> None:
    """The slicer prints nothing of a 0.2 mm or a 0.4 mm block and gives no warning; a
    0.45 mm, a 0.5 mm and a 0.6 mm block get one (#10250)."""
    assert _floating(_box((0.2, 0.2, 2), at=(25, 5, 5))).floating_total == 0
    assert _floating(_box((0.4, 0.4, 2), at=(25, 5, 5))).floating_total == 0
    assert _floating(_box((0.45, 0.45, 2), at=(25, 5, 5))).floating_total == 1
    assert _floating(_box((0.5, 0.5, 2), at=(25, 5, 5))).floating_total == 1
    assert _floating(_box((0.6, 0.6, 2), at=(25, 5, 5))).floating_total == 1


def test_a_block_on_a_pin_narrower_than_a_line_is_a_floating_start() -> None:
    """A pin 0.2 mm wide is no support: the slicer warns for a pin two layers high."""
    column = _box((2, 2, 4.6), at=(25, 5, 0))
    pin = _box((0.2, 0.2, 0.4), at=(25.9, 5.9, 4.6))
    analysis = _floating(column, pin, _box((2, 2, 2), at=(25, 5, 5)))
    assert analysis.floating_total == 1
    assert analysis.floating_starts[0].height_mm == pytest.approx(5.0)


def test_a_block_over_a_pin_one_layer_high_rests_on_what_is_under_the_pin() -> None:
    """The slicer looks two layers down, and gives no floating-regions warning."""
    column = _box((2, 2, 4.8), at=(25, 5, 0))
    pin = _box((0.2, 0.2, 0.2), at=(25.9, 5.9, 4.8))
    assert _floating(column, pin, _box((2, 2, 2), at=(25, 5, 5))).floating_total == 0


def test_a_block_clear_of_the_layer_under_it_is_a_floating_start() -> None:
    """The slicer warns for a block 0.1 mm clear of the column under it, and not for
    one 0.03 mm clear of it (it reaches a tenth of a line width), one that touches the
    column or one that overlaps it."""
    column = _box((2, 2, 5), at=(25, 5, 0))
    assert _floating(column, _box((2, 2, 2), at=(27.1, 5, 5))).floating_total == 1
    assert _floating(column, _box((2, 2, 2), at=(27.03, 5, 5))).floating_total == 0
    assert _floating(column, _box((2, 2, 2), at=(27.0, 5, 5))).floating_total == 0
    assert _floating(column, _box((2, 2, 2), at=(26.9, 5, 5))).floating_total == 0


def test_a_small_block_just_off_a_wall_is_a_floating_start() -> None:
    """#10250: the repaired sculpt of #10166 kept a lobe of 0.28 mm² in mid-air, 0.09 mm
    from its layer's main island, which the grid drew as part of that island. A 0.6 mm
    block 0.12 mm off the cube's wall gets the slicer's warning; 0.06 mm off, the
    slicer closes the gap and gives none. At 0.09 mm the slicer closed the gap in the
    slice measured, and the check lists the block: its closing is the narrower."""
    assert _floating(_box((0.6, 0.6, 2), at=(20.12, 5, 5))).floating_total == 1
    assert _floating(_box((0.6, 0.6, 2), at=(20.09, 5, 5))).floating_total == 1
    assert _floating(_box((0.6, 0.6, 2), at=(20.06, 5, 5))).floating_total == 0


def test_a_block_that_hangs_on_a_wall_by_a_neck_narrower_than_a_line_is_a_floating_start() -> None:
    """A 1 mm block joined to the cube's wall by a neck 0.5 mm long: the slicer warns
    for a neck 0.2 mm wide, and not for one 0.6 mm wide."""
    block = _box((1, 1, 5), at=(20.5, 5, 5))
    thin = _floating(_box((0.5, 0.2, 5), at=(20, 5.4, 5)), block)
    assert thin.floating_total == 1
    assert thin.floating_starts[0].area_mm2 == pytest.approx(1.0, abs=0.3)
    assert _floating(_box((0.5, 0.6, 5), at=(20, 5.2, 5)), block).floating_total == 0


def test_a_sliver_within_a_line_width_of_a_wide_region_is_a_floating_start() -> None:
    """A fin 0.3 mm thick in mid-air, 0.12 mm off the cube's wall: no line fits in it,
    and the slicer still keeps it as printable, since it lies within a line width of
    the cube, and warns. 0.3 mm off the wall it prints nothing of the fin."""
    near = _floating(_box((0.3, 2, 2), at=(20.12, 5, 5)))
    assert near.floating_total == 1
    # The start is the whole fin, not only the strip of it a line reaches.
    assert near.floating_starts[0].area_mm2 == pytest.approx(0.6, abs=0.05)
    assert _floating(_box((0.3, 2, 2), at=(20.3, 5, 5))).floating_total == 0


def _round(radius: float, height: float, at: tuple[float, float, float], sections: int) -> Any:
    mesh = trimesh.creation.cylinder(radius=radius, height=height, sections=sections)
    mesh.apply_translation(np.array(at) + np.array([0, 0, height / 2]))
    return mesh


def test_a_start_of_one_part_against_another_on_a_fine_outline_is_a_seam() -> None:
    """#10250: the slicer simplifies each part's cut before it joins the parts, so a
    round part that starts in mid-air against a round ledge of another part stays
    apart from it and gets the warning, although the parts together have no island."""
    ledge = _joined(_box((20, 20, 20)), _round(4, 5, (20, 10, 5), 256))
    analysis = analyze_geometry(
        [_part(ledge, "#FF0000", 1), _part(_round(0.5, 1, (24.5, 10, 5), 96), "#0000FF", 2)]
    )
    assert (analysis.floating_total, analysis.floating_seams) == (1, 1)
    [seam] = analysis.floating_starts
    assert (seam.kind, seam.part, seam.beside) == ("seam", 2, 1)
    assert seam.height_mm == pytest.approx(5.0)
    assert seam.area_mm2 == pytest.approx(math.pi * 0.25, abs=0.05)


def test_parts_that_meet_along_flat_faces_have_no_seam() -> None:
    """A box that starts in mid-air against the flat face of another part's ledge: the
    slicer joins the two and gives no warning. The same shapes in one part get none
    either."""
    ledge = _joined(_box((20, 20, 20)), _box((3, 20, 5), at=(20, 0, 5)))
    block = _box((0.6, 0.6, 1), at=(23, 5, 5))
    two = analyze_geometry([_part(ledge, "#FF0000", 1), _part(block, "#0000FF", 2)])
    assert (two.floating_total, two.floating_seams) == (0, 0)
    assert analyze_geometry([_part(_joined(ledge, block))]).floating_total == 0


def test_a_seam_names_its_parts_by_their_extruders() -> None:
    ledge = _joined(_box((20, 20, 20)), _round(4, 5, (20, 10, 5), 256))
    analysis = analyze_geometry(
        [_part(ledge, "#FF0000", 1), _part(_round(0.5, 1, (24.5, 10, 5), 96), "#0000FF", 2)],
        extruders=[3, 7],
    )
    [seam] = analysis.floating_starts
    assert (seam.part, seam.beside) == (7, 3)


def test_a_narrow_rim_beside_a_wide_layer_is_part_of_it() -> None:
    """A wall that steps out by 0.2 mm: the step is narrower than a line and rests on
    the wall beside it, as the slicer's printable layer keeps it."""
    assert _floating(_box((0.2, 20, 5), at=(20, 0, 5))).floating_total == 0


def test_a_floating_start_is_reported_once_not_at_every_layer_above_it() -> None:
    analysis = analyze_geometry(
        [_part(_joined(_cube(), _box((2, 2, 4), at=(15, 3, 5))), "#FF0000", 1)]
    )
    assert analysis.floating_total == 1


@pytest.mark.parametrize(
    "mesh",
    [
        _cube(),
        # An overhang joined to the model in its own layer starts on the model.
        _joined(_box((10, 10, 5)), _box((30, 10, 5), at=(-10, 0, 5 + 1e-6))),
        # A wall leaning 45 degrees moves one layer height per layer: within reach.
        trimesh.creation.extrude_triangulation(
            np.array([[0, 0], [10, 0], [20, 10], [10, 10]], dtype=float),
            np.array([[0, 1, 2], [0, 2, 3]]),
            10.0,
        ).apply_transform(trimesh.transformations.rotation_matrix(math.pi / 2, (1, 0, 0))),
    ],
    ids=["cube", "overhang", "lean"],
)
def test_a_model_that_rests_on_itself_has_no_floating_start(mesh: trimesh.Trimesh) -> None:
    analysis = analyze_geometry([_part(mesh)])
    assert analysis.floating_checked
    assert (analysis.floating_total, analysis.floating_starts) == (0, [])


def test_a_part_resting_on_another_part_is_not_floating() -> None:
    analysis = analyze_geometry(
        [_part(_cube(), "#FF0000", 1), _part(_box((4, 4, 2), at=(3, 3, 10)), "#0000FF", 2)]
    )
    assert analysis.floating_total == 0


def test_the_floating_check_is_skipped_for_an_open_or_split_part() -> None:
    box = _cube()
    top = np.where(box.face_normals[:, 2] > 0.99)[0]
    keep = np.setdiff1d(np.arange(len(box.faces)), top)
    opened = trimesh.Trimesh(vertices=box.vertices, faces=box.faces[keep], process=False)
    floating = _box((2, 2, 1), at=(15, 3, 5))
    unclosed = analyze_geometry([_part(opened), _part(floating, "#0000FF", 2)])
    assert (unclosed.floating_checked, unclosed.floating_skipped) == (False, "open_part")
    split = analyze_geometry([_part(_cube()), _part(floating, "#0000FF", 2)], split={"#0000FF"})
    assert (split.floating_checked, split.floating_total) == (False, 0)


def test_located_floating_starts_are_capped_but_counted() -> None:
    dots = [
        _box((1, 1, 1), at=(2.0 * column, 2.0 * row, 3))
        for column in range(12)
        for row in range(10)
    ]
    analysis = analyze_geometry([_part(_joined(_box((24, 20, 1)), *dots))])
    assert analysis.floating_total == 120
    assert len(analysis.floating_starts) == MAX_FLOATING_STARTS


def test_an_island_too_large_for_the_slicers_floating_regions_is_still_listed() -> None:
    """A 40 mm square in mid-air: the slicer names it a floating cantilever (an 11 mm
    block, measured), and the check lists it with the others."""
    wide = _joined(_box((400, 400, 1)), _box((40, 40, 1), at=(180, 180, 3)))
    vertices = np.asarray(wide.vertices, dtype=np.float64)
    faces = np.asarray(wide.faces, dtype=np.int64)
    check = floating_starts([(vertices, faces)], vertices.min(axis=0), vertices.max(axis=0))
    assert (check.total, check.truncated, check.skipped) == (1, False, None)
    assert check.starts[0].area_mm2 == pytest.approx(1600, rel=0.05)


def _arrays(mesh: trimesh.Trimesh) -> tuple[Any, Any]:
    return np.asarray(mesh.vertices, dtype=np.float64), np.asarray(mesh.faces, dtype=np.int64)


def _dots(columns: int = 12, rows: int = 10) -> trimesh.Trimesh:
    """A plate with a 1 mm block in mid-air over each 2 mm square of it."""
    dots = [
        _box((1, 1, 1), at=(2.0 * column, 2.0 * row, 3))
        for column in range(columns)
        for row in range(rows)
    ]
    return _joined(_box((2.0 * columns, 2.0 * rows, 1)), *dots)


def test_more_polygon_work_than_the_cap_skips_the_check(monkeypatch: pytest.MonkeyPatch) -> None:
    """The polygon operations are charged the points they read. A mesh inside every
    bound on triangles and outline points, with many islands to judge, ends the check
    at the work bound, and the analysis says the check did not run: never "none"."""
    vertices, faces = _arrays(_dots())
    low, high = vertices.min(axis=0), vertices.max(axis=0)
    assert floating_starts([(vertices, faces)], low, high).total == 120
    monkeypatch.setattr(geometry, "FLOAT_MAX_POLYGON_WORK", 3000)
    check = floating_starts([(vertices, faces)], low, high)
    assert (check.starts, check.total, check.skipped) == ([], 0, "work")
    analysis = analyze_geometry([_part(_dots())])
    assert (analysis.floating_checked, analysis.floating_skipped) == (False, "work")
    assert analysis.floating_starts == []


def test_a_check_that_runs_past_its_time_is_skipped(monkeypatch: pytest.MonkeyPatch) -> None:
    vertices, faces = _arrays(_dots(40, 40))
    low, high = vertices.min(axis=0), vertices.max(axis=0)
    monkeypatch.setattr(geometry, "FLOAT_MAX_SECONDS", 0.02)
    started = time.monotonic()
    check = floating_starts([(vertices, faces)], low, high)
    assert time.monotonic() - started < 5.0
    assert (check.starts, check.total, check.skipped) == ([], 0, "work")


def test_the_work_bound_counts_every_part_and_the_seam_pass(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The same dots as parts of their own cost more than as one part: each part alone
    is judged too. A bound that the one part passes ends the check of the many."""
    plate = _box((24, 20, 1))
    dots = [
        _box((1, 1, 1), at=(2.0 * column, 2.0 * row, 3))
        for column in range(12)
        for row in range(10)
    ]
    one = [_arrays(_joined(plate, *dots))]
    many = [_arrays(plate), *(_arrays(dot) for dot in dots)]
    low, high = one[0][0].min(axis=0), one[0][0].max(axis=0)
    spent: list[geometry._Work] = []
    init = geometry._Work.__init__

    def watched(self: geometry._Work, ends: float | None = None) -> None:
        init(self, ends)
        spent.append(self)

    monkeypatch.setattr(geometry._Work, "__init__", watched)
    assert floating_starts(one, low, high).total == 120
    assert floating_starts(many, low, high).total == 120
    assert spent[1].spent > spent[0].spent
    monkeypatch.setattr(geometry, "FLOAT_MAX_POLYGON_WORK", spent[0].spent)
    assert floating_starts(one, low, high).skipped is None
    assert floating_starts(many, low, high).skipped == "work"


def test_a_layer_with_more_small_islands_than_the_cap_is_cut_short(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    vertices, faces = _arrays(_dots())
    low, high = vertices.min(axis=0), vertices.max(axis=0)
    monkeypatch.setattr(geometry, "FLOAT_MAX_LAYER_ISLANDS", 50)
    check = floating_starts([(vertices, faces)], low, high)
    assert (check.total, check.truncated, check.skipped) == (50, True, None)


def test_the_island_cap_of_a_layer_counts_every_part_alone_too(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Small islands that rest on the plate are judged and are no starts. As two parts
    they are judged once joined and once more part by part: past the cap the layer is
    cut short, where the joined layer alone stays under it."""
    dots = [_box((1, 1, 1), at=(2.0 * column, 0, 1)) for column in range(12)]
    plate = _box((24, 2, 1))
    one = [_arrays(_joined(plate, *dots))]
    two = [_arrays(_joined(plate, *dots[:6])), _arrays(_joined(*dots[6:]))]
    low, high = one[0][0].min(axis=0), one[0][0].max(axis=0)
    monkeypatch.setattr(geometry, "FLOAT_MAX_LAYER_ISLANDS", 16)
    assert floating_starts(one, low, high).truncated is False
    assert floating_starts(two, low, high).truncated is True


def test_a_check_given_an_end_that_has_passed_is_skipped() -> None:
    vertices, faces = _arrays(_dots())
    low, high = vertices.min(axis=0), vertices.max(axis=0)
    check = floating_starts([(vertices, faces)], low, high, ends=time.monotonic() - 1.0)
    assert (check.starts, check.total, check.skipped) == ([], 0, "work")
    assert floating_starts([(vertices, faces)], low, high, ends=geometry.float_deadline()).total


def test_seams_and_starts_of_the_parts_together_are_listed_within_caps_of_their_own(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A block in mid-air and a seam over it: a full list of one kind leaves the
    other its place."""
    ledge = _joined(
        _box((20, 20, 20)), _round(4, 5, (20, 10, 5), 256), _box((2, 2, 1), at=(30, 3, 3))
    )
    parts = [_part(ledge, "#FF0000", 1), _part(_round(0.5, 1, (24.5, 10, 5), 96), "#0000FF", 2)]
    both = analyze_geometry(parts)
    assert [start.kind for start in both.floating_starts] == ["floating", "seam"]
    monkeypatch.setattr(geometry, "MAX_FLOATING_STARTS", 0)
    seams = analyze_geometry(parts)
    assert [start.kind for start in seams.floating_starts] == ["seam"]
    assert (seams.floating_total, seams.floating_seams) == (2, 1)
    monkeypatch.setattr(geometry, "MAX_FLOATING_STARTS", 100)
    monkeypatch.setattr(geometry, "MAX_FLOATING_SEAMS", 0)
    floats = analyze_geometry(parts)
    assert [start.kind for start in floats.floating_starts] == ["floating"]
    assert (floats.floating_total, floats.floating_seams) == (2, 1)


def test_a_cut_that_does_not_close_skips_the_check() -> None:
    """A mesh given to the check with a side missing: the cut's ring has an edge with
    no triangle on its other side."""
    box = _cube()
    side = np.where(box.face_normals[:, 0] > 0.99)[0]
    keep = np.setdiff1d(np.arange(len(box.faces)), side)
    vertices = np.asarray(box.vertices, dtype=np.float64)
    faces = np.asarray(box.faces[keep], dtype=np.int64)
    check = floating_starts([(vertices, faces)], vertices.min(axis=0), vertices.max(axis=0))
    assert (check.total, check.skipped) == (0, "open_part")


@pytest.mark.parametrize(
    "corner",
    [(math.nan, 0.0, 0.0), (math.inf, 0.0, 0.0), (FLOAT_MAX_EXTENT_MM * 2, 0.0, 0.0), (0, 0, 1e30)],
    ids=["nan", "inf", "wide", "tall"],
)
def test_an_extent_that_is_not_finite_or_is_absurd_skips_the_floating_check(
    corner: tuple[float, float, float], monkeypatch: pytest.MonkeyPatch
) -> None:
    def never(*args: Any) -> Any:
        raise AssertionError("a cut was made")

    monkeypatch.setattr(geometry, "_layer_loops", never)
    vertices, faces = _arrays(_cube())
    vertices[0] = corner
    low, high = vertices.min(axis=0), vertices.max(axis=0)
    check = floating_starts([(vertices, faces)], low, high)
    assert (check.starts, check.total, check.skipped) == ([], 0, "extent")


def test_more_triangle_layer_pairs_than_the_cap_skip_the_check_before_they_are_listed(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A 20 mm cube's side triangles each cross 100 layers."""
    monkeypatch.setattr(geometry, "FLOAT_MAX_PAIRS", 500)
    repeats: list[int] = []
    repeat = np.repeat

    def counted(values: Any, counts: Any, *rest: Any, **named: Any) -> Any:
        repeats.append(int(np.sum(counts)))
        return repeat(values, counts, *rest, **named)

    monkeypatch.setattr(np, "repeat", counted)
    vertices, faces = _arrays(_box((10, 10, 20)))
    check = floating_starts([(vertices, faces)], vertices.min(axis=0), vertices.max(axis=0))
    assert (check.starts, check.total, check.skipped) == ([], 0, "work")
    assert repeats == []


def test_the_pair_cap_counts_every_mesh_together(monkeypatch: pytest.MonkeyPatch) -> None:
    one = _arrays(_box((10, 10, 2)))
    low, high = one[0].min(axis=0), one[0].max(axis=0)
    alone = floating_starts([one], low, high)
    assert alone.skipped is None
    pairs = 12 * 10
    monkeypatch.setattr(geometry, "FLOAT_MAX_PAIRS", pairs)
    assert floating_starts([one], low, high).skipped is None
    assert floating_starts([one, one], low, high).skipped == "work"


def test_more_triangles_in_one_cut_than_the_cap_skip_the_check(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A level cut of a cube crosses the two triangles of each of its four sides."""
    vertices, faces = _arrays(_cube())
    low, high = vertices.min(axis=0), vertices.max(axis=0)
    monkeypatch.setattr(geometry, "FLOAT_MAX_CUT_CROSSINGS", 12)
    assert floating_starts([(vertices, faces)], low, high).skipped is None
    monkeypatch.setattr(geometry, "FLOAT_MAX_CUT_CROSSINGS", 7)
    assert floating_starts([(vertices, faces)], low, high).skipped == "work"


def test_more_outline_points_over_the_whole_check_than_the_cap_skip_it(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A floating block found in an early layer is not reported when the check gives up."""
    vertices, faces = _arrays(_joined(_cube(), _box((2, 2, 1), at=(15, 3, 1))))
    low, high = vertices.min(axis=0), vertices.max(axis=0)
    assert floating_starts([(vertices, faces)], low, high).total == 1
    monkeypatch.setattr(geometry, "FLOAT_MAX_CROSSINGS", 200)
    check = floating_starts([(vertices, faces)], low, high)
    assert (check.starts, check.total, check.skipped) == ([], 0, "work")


def test_a_skipped_floating_check_says_why_in_the_analysis(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    assert analyze_geometry([_part(_cube())]).floating_skipped is None
    monkeypatch.setattr(geometry, "FLOAT_MAX_PAIRS", 10)
    skipped = analyze_geometry([_part(_cube())])
    assert (skipped.floating_checked, skipped.floating_skipped) == (False, "work")
    assert skipped.floating_total == 0


def test_layers_past_the_cap_are_not_checked(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(geometry, "FLOAT_MAX_LAYERS", 10)
    analysis = analyze_geometry([_part(_joined(_cube(), _box((2, 2, 1), at=(15, 3, 5))))])
    assert analysis.floating_truncated
    assert analysis.floating_total == 0


def test_specks_in_a_part_are_loose_pieces() -> None:
    """Two specks and a second real piece beside a cube: only the specks count."""
    mesh = _joined(
        _cube(),
        _cube(size=5, at=(20, 0, 0)),
        _cube(size=0.1, at=(30, 0, 0)),
        _cube(size=0.2, at=(32, 0, 0)),
    )
    analysis = analyze_geometry([_part(mesh), _part(_cube(at=(0, 20, 0)), "#0000FF", 2)])
    [loose] = analysis.loose_pieces
    assert (loose.part, loose.pieces, loose.loose) == (1, 4, 2)
    assert loose.largest_mm3 == pytest.approx(0.008)
    assert loose.loose_volume_mm3 == pytest.approx(0.009)
    assert loose.largest_mm3 < SPECK_MM3
    assert [box.size[0] for box in loose.boxes] == pytest.approx([0.1, 0.2])


def test_a_part_of_whole_pieces_has_no_loose_pieces() -> None:
    mesh = _joined(_cube(), _cube(size=0.5, at=(20, 0, 0)))
    assert analyze_geometry([_part(mesh)]).loose_pieces == []
    # One island is never loose, however small it is.
    assert analyze_geometry([_part(_cube(size=0.1))]).loose_pieces == []


def _glb_bounds(payload: bytes, plate: int) -> np.ndarray:
    from scadbuddy.render.objects3mf import read_plate_parts
    from scadbuddy.render.view_child import glb_of

    glb = glb_of(read_plate_parts(payload, plate))
    scene = trimesh.load(io.BytesIO(glb), file_type="glb")
    return np.asarray(scene.bounds)


@pytest.mark.parametrize(
    ("build", "plates"), [("arrange_output", (1, 2)), ("declared_objects", (1,))]
)
def test_the_placed_offset_takes_the_analysis_to_the_plate_preview(
    build: str, plates: tuple[int, ...]
) -> None:
    # #10230: the analysis's box moved by `placed_offset`, then turned Y up, is the box of
    # the plate's preview GLB (`GET /outputs/{id}/preview.glb?plate=`).
    from tests.support import plate_document_fixtures

    payload = getattr(plate_document_fixtures, build)()
    for plate in plates:
        analysis = analyze_3mf(io.BytesIO(payload), plate=plate)
        assert analysis.placed_offset is not None
        low = np.add(analysis.bbox.min, analysis.placed_offset)
        high = np.add(analysis.bbox.max, analysis.placed_offset)
        glb = _glb_bounds(payload, plate)
        np.testing.assert_allclose(glb[0], [low[0], low[2], -high[1]], atol=1e-3)
        np.testing.assert_allclose(glb[1], [high[0], high[2], -low[1]], atol=1e-3)


def test_a_library_plate_is_measured_where_the_file_places_it() -> None:
    from scadbuddy.render.objects3mf import read_plate_parts
    from scadbuddy.render.view_child import plate_analysis
    from tests.support.plate_document_fixtures import arrange_output

    payload = arrange_output()
    analysis = plate_analysis(read_plate_parts(payload, 2), 2)
    assert analysis.placed_offset == (0.0, 0.0, 0.0)
    glb = _glb_bounds(payload, 2)
    low, high = analysis.bbox.min, analysis.bbox.max
    np.testing.assert_allclose(glb[0], [low[0], low[2], -high[1]], atol=1e-3)


def test_a_turned_build_item_has_no_placed_offset() -> None:
    from tests.support.plate_document_fixtures import declared_objects

    payload = declared_objects()
    source = io.BytesIO(payload)
    with zipfile.ZipFile(source) as archive:
        files = {name: archive.read(name) for name in archive.namelist()}
    root = files["3D/3dmodel.model"].decode()
    turned = re.sub(r'(<item [^>]*transform=")1 0 0 0 1 0 ', r"\g<1>0 1 0 -1 0 0 ", root)
    assert turned != root
    files["3D/3dmodel.model"] = turned.encode()
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w") as archive:
        for name, data in files.items():
            archive.writestr(name, data)
    assert analyze_3mf(io.BytesIO(out.getvalue())).placed_offset is None


def test_build_items_that_move_alike_give_their_move() -> None:
    from tests.support.plate_document_fixtures import declared_objects

    # Both of the plate's build items move their object by 114, 123, 0 (#10994).
    assert analyze_3mf(io.BytesIO(declared_objects())).placed_offset == (114.0, 123.0, 0.0)


def test_build_items_that_move_apart_have_no_placed_offset() -> None:
    from tests.support.plate_document_fixtures import declared_objects

    with zipfile.ZipFile(io.BytesIO(declared_objects())) as archive:
        files = {name: archive.read(name) for name in archive.namelist()}
    root = files["3D/3dmodel.model"].decode()
    # The second item moves 50 mm further in x than the first, so no one move places the
    # plate (#10994).
    apart = root.replace(
        '<item objectid="5" transform="1 0 0 0 1 0 0 0 1 114 123 0"',
        '<item objectid="5" transform="1 0 0 0 1 0 0 0 1 164 123 0"',
    )
    assert apart != root
    files["3D/3dmodel.model"] = apart.encode()
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w") as archive:
        for name, data in files.items():
            archive.writestr(name, data)
    assert analyze_3mf(io.BytesIO(out.getvalue())).placed_offset is None
