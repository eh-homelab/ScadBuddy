"""The mesh repair before a slice (#10166, `render/repair.py`)."""

from __future__ import annotations

import hashlib
import io
import json
import math
import zipfile
from pathlib import Path
from typing import Any, cast

import manifold3d
import numpy as np
import pytest
import trimesh
from pydantic import BaseModel, ValidationError

from scadbuddy.bambuddy.filaments import FilamentPlan
from scadbuddy.bambuddy.print_run import PrintRunRequest, RecordedChoices
from scadbuddy.bambuddy.resolver import NozzleChoice, PrintChoices
from scadbuddy.bambuddy.runs import run_key
from scadbuddy.bambuddy.send import Target, _laid_out_for
from scadbuddy.orders.printing import COMPARED_SETUP
from scadbuddy.orders.quote import SETUP_FIELDS
from scadbuddy.render import geometry as geometry_module
from scadbuddy.render import repair
from scadbuddy.render.bambu3mf import (
    PROJECT_SETTINGS_NAME,
    parse_model,
    replate_3mf,
    rezipped,
    write_bambu_3mf,
)
from scadbuddy.render.geometry import (
    LAYER_MM,
    SPECK_MM3,
    FloatingCheck,
    FloatingStart,
    GeometryAnalysis,
    analyze_3mf,
    edge_defects,
    floating_layer,
    floating_starts,
)
from scadbuddy.render.plate import DEFAULT_PLATE
from scadbuddy.render.repair import FLOAT_ROUNDS, RepairReport, repair_3mf
from scadbuddy.render.split import ColourPart, Paint

COLOURS = ("#FF0000", "#0000FF", "#00FF00")


def _box(
    size: tuple[float, float, float], at: tuple[float, float, float] = (0, 0, 0)
) -> trimesh.Trimesh:
    """An axis-aligned box with its lower corner at ``at``."""
    mesh: trimesh.Trimesh = trimesh.creation.box(extents=size)
    mesh.apply_translation(np.array(at) + np.array(size) / 2)
    return mesh


def _joined(*meshes: trimesh.Trimesh) -> trimesh.Trimesh:
    return cast(trimesh.Trimesh, trimesh.util.concatenate(list(meshes)))


def _file(tmp_path: Path, *meshes: trimesh.Trimesh, paint: Paint | None = None) -> bytes:
    """A 3MF as a render writes it: one part per mesh."""
    path = tmp_path / "model.3mf"
    write_bambu_3mf(
        [
            ColourPart(
                material_index=index,
                name=f"Color {index}",
                colour=COLOURS[index - 1],
                mesh=mesh,
                paint=paint if index == 1 else None,
            )
            for index, mesh in enumerate(meshes, start=1)
        ],
        path,
        thumbnails=None,
    )
    return path.read_bytes()


def _meshes(payload: bytes) -> list[trimesh.Trimesh]:
    """Each object file's mesh, in number order."""
    found = []
    with zipfile.ZipFile(io.BytesIO(payload)) as archive:
        names = sorted(n for n in archive.namelist() if n.startswith("3D/Objects/"))
        for name in names:
            mesh = next(iter(parse_model(archive, name).meshes.values()))
            found.append(trimesh.Trimesh(vertices=mesh.vertices, faces=mesh.faces, process=False))
    return found


def _analysis(payload: bytes) -> GeometryAnalysis:
    """The analysis of the file as a print lays it out."""
    return analyze_3mf(io.BytesIO(replate_3mf(payload, DEFAULT_PLATE)))


def _assert_closed_solids(payload: bytes) -> None:
    """Every part is a closed solid: no open or non-manifold edge as the analysis counts
    them, each edge's two triangles paired by the file's own vertex indices (what
    Bambu Studio counts), and Manifold reads it as a solid with volume."""
    for mesh in _meshes(payload):
        assert edge_defects(mesh) == (0, 0)
        _, uses, _ = geometry_module._edge_uses(np.asarray(mesh.faces, dtype=np.int64))
        assert (uses == 2).all()
        solid = manifold3d.Manifold(
            manifold3d.Mesh64(
                vert_properties=np.asarray(mesh.vertices, dtype=np.float64),
                tri_verts=np.asarray(mesh.faces, dtype=np.uint64),
            )
        )
        assert solid.status() == manifold3d.Error.NoError
        assert solid.volume() > 0


def _table() -> trimesh.Trimesh:
    """Two legs and a top: the top's underside is 5 mm up, bridged between the legs."""
    return _joined(
        _box((4, 10, 5)), _box((4, 10, 5), at=(16, 0, 0)), _box((20, 10, 2), at=(0, 0, 5))
    )


def _stalactite() -> trimesh.Trimesh:
    """A 0.6 mm cube that hangs under the table's top, three layers high."""
    return _box((0.6, 0.6, 0.6 + 0.3), at=(10, 5, 5 - 0.6))


def test_a_check_of_some_layers_finds_what_the_whole_check_finds_there() -> None:
    """The repair's later rounds check only the layers a cut changed (#10190): the
    starts found there are the whole check's starts of those layers."""
    table, low_hanger, high_hanger = (
        _table(),
        _stalactite(),
        _box((0.6, 0.6, 1.2), at=(6, 5, 2)),
    )
    meshes = [
        (np.asarray(mesh.vertices, dtype=float), np.asarray(mesh.faces, dtype=np.int64))
        for mesh in (table, low_hanger, high_hanger)
    ]
    low = np.min([vertices.min(axis=0) for vertices, _ in meshes], axis=0)
    high = np.max([vertices.max(axis=0) for vertices, _ in meshes], axis=0)
    whole = floating_starts(meshes, low, high)
    by_layer: dict[int, list[FloatingStart]] = {}
    for start in whole.starts:
        by_layer.setdefault(floating_layer(start.z, float(low[2])), []).append(start)
    assert len(by_layer) >= 2  # the two hangers start in layers of their own
    for layer, starts in by_layer.items():
        only = floating_starts(meshes, low, high, only={layer})
        assert (only.starts, only.total) == (starts, len(starts))
        assert len(only.outlines) == len(starts)
    several = floating_starts(meshes, low, high, only=set(by_layer) | {-1, 10**6})
    assert several.starts == whole.starts
    none = floating_starts(meshes, low, high, only={0})
    assert (none.starts, none.total) == ([], 0)


def test_the_floating_rounds_after_the_first_check_only_the_cut_layers(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    payload = _file(tmp_path, _table(), _stalactite())
    asked: list[set[int] | None] = []
    real = floating_starts

    def spied(*args: object, only: set[int] | None = None, **more: Any) -> object:
        asked.append(None if only is None else set(only))
        return real(*args, only=only, **more)  # type: ignore[arg-type]

    monkeypatch.setattr(repair, "floating_starts", spied)
    _, report = repair_3mf(payload)
    assert report.objects[0].floating_removed >= 1 and report.objects[0].floating_left == 0
    assert asked[0] is None
    assert len(asked) > 1 and all(only is not None and len(only) <= 6 for only in asked[1:])


def test_a_clean_file_comes_back_unchanged(tmp_path: Path) -> None:
    payload = _file(tmp_path, _box((10, 10, 10)), _box((10, 10, 10), at=(20, 0, 0)))
    repaired, report = repair_3mf(payload)
    assert repaired is payload
    assert (report.changed, report.skipped) == (False, None)
    assert report.summary == "nothing to repair"
    assert [part.changed for each in report.objects for part in each.parts] == [False, False]


def test_specks_are_dropped_and_the_part_stays_closed(tmp_path: Path) -> None:
    """Two pieces under one line width square by one layer, beside a cube."""
    speck = _box((0.1, 0.1, 0.1), at=(15, 0, 0))
    other = _box((0.2, 0.2, 0.2), at=(15, 5, 3))
    payload = _file(tmp_path, _joined(_box((10, 10, 10)), speck, other))
    assert [(each.pieces, each.loose) for each in _analysis(payload).loose_pieces] == [(3, 2)]

    repaired, report = repair_3mf(payload)

    [part] = report.objects[0].parts
    assert (part.specks_removed, part.changed, part.skipped) == (2, True, None)
    assert part.specks_mm3 == pytest.approx(0.1**3 + 0.2**3)
    assert (part.triangles_before, part.triangles_after) == (36, 12)
    assert part.volume_after_mm3 == pytest.approx(1000.0)
    assert _analysis(repaired).loose_pieces == []
    _assert_closed_solids(repaired)
    assert report.summary == "2 loose pieces removed"


def test_a_part_that_is_only_specks_is_left_as_it_is(tmp_path: Path) -> None:
    payload = _file(tmp_path, _box((10, 10, 10)), _box((0.1, 0.1, 0.1), at=(15, 0, 0)))
    repaired, report = repair_3mf(payload)
    assert repaired is payload
    assert not report.changed


def test_a_triangle_with_a_repeated_corner_is_dropped(tmp_path: Path) -> None:
    cube = _box((10, 10, 10))
    faces = np.vstack([cube.faces, [[0, 0, 1]]])
    payload = _file(tmp_path, trimesh.Trimesh(vertices=cube.vertices, faces=faces, process=False))

    repaired, report = repair_3mf(payload)

    [part] = report.objects[0].parts
    assert (part.degenerate_removed, part.triangles_before, part.triangles_after) == (1, 13, 12)
    assert report.summary == "1 zero-area triangle removed"
    _assert_closed_solids(repaired)


def test_pieces_that_touch_or_overlap_are_united(tmp_path: Path) -> None:
    """The table's legs and top are three boxes face to face, as stacked slabs are: the
    edges where they meet have four faces, and the faces between them are inside."""
    overlapping = _box((4, 4, 4), at=(8, 3, 6))
    payload = _file(tmp_path, _joined(_table(), overlapping))
    assert _analysis(payload).parts[0].touching_edges

    repaired, report = repair_3mf(payload)

    [part] = report.objects[0].parts
    assert (part.pieces_merged, part.changed) == (3, True)
    # The legs, the top, and the box's part above the top; what overlapped counts once.
    assert part.volume_after_mm3 == pytest.approx(2 * 4 * 10 * 5 + 20 * 10 * 2 + 4 * 4 * 3)
    _assert_closed_solids(repaired)
    assert report.summary == "3 pieces that overlapped or shared a face merged"


def test_cubes_that_share_only_an_edge_stay_two_solids_that_touch(tmp_path: Path) -> None:
    """#10238: no volume joins them, so there is nothing to unite and nothing to
    rewrite; the analysis and the repair agree that the part is closed."""
    payload = _file(tmp_path, _joined(_box((10, 10, 10)), _box((10, 10, 10), at=(10, 10, 0))))
    [part] = _analysis(payload).parts
    assert (part.open_edges, part.non_manifold_edges, part.touching_edges) == (0, 0, 1)

    repaired, report = repair_3mf(payload)

    assert repaired is payload
    assert report.objects[0].parts[0].pieces_merged == 0
    assert report.summary == "nothing to repair"
    _assert_closed_solids(repaired)


def test_cubes_that_share_a_face_are_united_and_no_edge_touches_after(tmp_path: Path) -> None:
    """#10238: the face the two shells share is inside the part; the repair removes it."""
    payload = _file(tmp_path, _joined(_box((10, 10, 10)), _box((10, 10, 10), at=(10, 0, 0))))
    assert _analysis(payload).parts[0].touching_edges

    repaired, report = repair_3mf(payload)

    assert report.objects[0].parts[0].pieces_merged == 1
    [part] = _analysis(repaired).parts
    assert (part.open_edges, part.non_manifold_edges, part.touching_edges) == (0, 0, 0)
    assert part.volume_mm3 == pytest.approx(2000.0)
    _assert_closed_solids(repaired)


def test_a_solid_that_touches_itself_is_closed_before_and_after(tmp_path: Path) -> None:
    """#10238: two cubes that share an edge under a slab that joins them. The repair
    unites the three shells into one solid, which touches itself along that edge; the
    analysis of the repaired file counts no non-manifold edge there."""
    payload = _file(
        tmp_path,
        _joined(
            _box((10, 10, 10)), _box((10, 10, 10), at=(10, 10, 0)), _box((20, 20, 2), at=(0, 0, 10))
        ),
    )

    repaired, report = repair_3mf(payload)

    assert report.objects[0].parts[0].pieces_merged == 2
    [part] = _analysis(repaired).parts
    assert (part.open_edges, part.non_manifold_edges, part.touching_edges) == (0, 0, 1)
    _assert_closed_solids(repaired)


def _bridged(count: int) -> trimesh.Trimesh:
    """``count`` 10 mm cubes in a row, 10 mm apart, each joined to the next only by a
    sheet with no thickness: one piece by its vertex indices, ``count`` bodies with
    volume."""
    solid = manifold3d.Manifold.cube((10.0, 10.0, 10.0))
    for index in range(1, count):
        solid += manifold3d.Manifold.cube((10.0, 10.0, 10.0)).translate((20.0 * index, 0.0, 0.0))
        solid += manifold3d.Manifold.cube((12.0, 2.0, 2.0)).translate(
            (20.0 * index - 11.0, 4.0, 4.0)
        )
    mesh = solid.to_mesh64()
    vertices = np.asarray(mesh.vert_properties, dtype=np.float64)[:, :3].copy()
    # Each bar's vertices, its rims on the cubes' faces too, go to the plane y = 5.
    on_a_bar = (
        (vertices[:, 1] > 3.5)
        & (vertices[:, 1] < 6.5)
        & (vertices[:, 2] > 3.5)
        & (vertices[:, 2] < 6.5)
    )
    vertices[on_a_bar, 1] = 5.0
    return trimesh.Trimesh(
        vertices=vertices, faces=np.asarray(mesh.tri_verts, dtype=np.int64), process=False
    )


def test_a_union_that_separates_more_pieces_than_it_merges_counts_each(tmp_path: Path) -> None:
    """#10286: three cubes joined only by sheets with no thickness are one piece, and a
    box overlaps the first. The union joins the box to that cube and removes the
    sheets, so the part goes from two pieces to three; the report read "-1 pieces
    that overlapped or shared a face merged"."""
    payload = _file(tmp_path, _joined(_bridged(3), _box((4, 4, 4), at=(-2, -2, 0))))

    repaired, report = repair_3mf(payload)

    [part] = report.objects[0].parts
    assert (part.pieces_merged, part.pieces_separated, part.changed) == (1, 2, True)
    assert part.volume_after_mm3 == pytest.approx(3 * 1000 + 64 - 16)
    assert len(_meshes(repaired)[0].split(only_watertight=False)) == 3
    _assert_closed_solids(repaired)
    assert report.summary == (
        "1 piece that overlapped or shared a face merged; "
        "2 pieces separated where a join had no thickness"
    )


def test_a_merge_and_a_separation_that_leave_the_piece_count_are_both_counted(
    tmp_path: Path,
) -> None:
    """#10286: the union joins the box to one cube and separates the other cube: two
    pieces before and two after, which the difference of the counts read as nothing
    done, and the part was left with the face inside it."""
    payload = _file(tmp_path, _joined(_bridged(2), _box((4, 4, 4), at=(-2, -2, 0))))

    repaired, report = repair_3mf(payload)

    [part] = report.objects[0].parts
    assert (part.pieces_merged, part.pieces_separated, part.changed) == (1, 1, True)
    assert part.volume_after_mm3 == pytest.approx(2 * 1000 + 64 - 16)
    _assert_closed_solids(repaired)


def test_a_piece_wholly_inside_another_is_merged(tmp_path: Path) -> None:
    """No triangle of the inner box is left in the union: it is one piece merged."""
    payload = _file(tmp_path, _joined(_box((10, 10, 10)), _box((2, 2, 2), at=(4, 4, 4))))

    repaired, report = repair_3mf(payload)

    [part] = report.objects[0].parts
    assert (part.pieces_merged, part.pieces_separated) == (1, 0)
    assert part.volume_after_mm3 == pytest.approx(1000.0)
    _assert_closed_solids(repaired)


def _numbers(model: type[BaseModel]) -> list[str]:
    """The model's fields that hold a count or an amount."""
    return [
        name
        for name, field in model.model_fields.items()
        if field.annotation in (int, float, float | None)
    ]


@pytest.mark.parametrize("model", [repair.PartRepair, repair.ObjectRepair])
def test_no_count_or_amount_of_the_report_can_be_negative(model: type[BaseModel]) -> None:
    """#10286: every number the report holds is a count or an amount of what was done,
    so the model refuses one below zero, when it is built and when it is set."""
    needed = (
        {"file": "3D/Objects/object_1.model"} if model is repair.PartRepair else {"object_id": "1"}
    )
    names = _numbers(model)
    assert "pieces_merged" in names or model is repair.ObjectRepair
    for name in names:
        with pytest.raises(ValidationError):
            model(**needed, **{name: -1})
        built = model(**needed)
        with pytest.raises(ValidationError):
            setattr(built, name, -1)


def test_a_part_closed_only_with_its_vertices_merged_is_written_with_shared_indices(
    tmp_path: Path,
) -> None:
    """#10238: a closed surface whose triangles share no vertex index was left as found,
    with every edge open as Bambu Studio counts them."""
    box = _box((10, 10, 10))
    soup = trimesh.Trimesh(
        vertices=box.vertices[box.faces].reshape(-1, 3),
        faces=np.arange(3 * len(box.faces)).reshape(-1, 3),
        process=False,
    )
    payload = _file(tmp_path, soup)
    [found] = _meshes(payload)
    _, uses, _ = geometry_module._edge_uses(np.asarray(found.faces, dtype=np.int64))
    assert (uses == 1).all()

    repaired, report = repair_3mf(payload)

    [part] = report.objects[0].parts
    assert part.changed and part.reindexed
    assert part.volume_after_mm3 == pytest.approx(1000.0)
    assert report.summary == "1 part written with every edge paired"
    _assert_closed_solids(repaired)
    again, _ = repair_3mf(repaired)
    assert again is repaired


def test_cubes_that_share_an_edges_vertex_indices_are_written_with_the_edge_paired(
    tmp_path: Path,
) -> None:
    """#10238: the edge's four triangles name the same two vertex indices, a
    non-manifold edge as the checks and Bambu Studio count it. The repair writes each
    cube's triangles on vertices of its own."""
    shared = _joined(_box((10, 10, 10)), _box((10, 10, 10), at=(10, 10, 0)))
    shared.merge_vertices()
    payload = _file(tmp_path, shared)
    [found] = _analysis(payload).parts
    assert (found.open_edges, found.non_manifold_edges) == (0, 1)

    repaired, report = repair_3mf(payload)

    [part] = report.objects[0].parts
    assert part.changed and part.reindexed
    assert report.summary == "1 part written with every edge paired"
    [after] = _analysis(repaired).parts
    assert (after.open_edges, after.non_manifold_edges, after.touching_edges) == (0, 0, 1)
    _assert_closed_solids(repaired)


def test_a_piece_with_no_volume_that_touches_the_part_is_dropped(tmp_path: Path) -> None:
    """#10238: the repaired sculpt of #10166 kept flat shells of a few triangles, each
    joined to the part along an edge, so the speck pass read them as the part itself."""
    cube = _box((10, 10, 10))
    # A wedge on the cube's top edge, 0.002 mm thick: closed by its own indices, and
    # less volume than a speck.
    wedge = trimesh.Trimesh(
        vertices=np.array([[0, 0, 10], [10, 0, 10], [5, -3, 13], [5, -3, 13.002]]),
        faces=np.array([[0, 1, 2], [1, 0, 3], [0, 2, 3], [2, 1, 3]]),
        process=False,
    )
    assert 0 < abs(wedge.volume) < SPECK_MM3
    payload = _file(tmp_path, _joined(cube, wedge))
    # The analysis reads the wedge as part of the cube's island: no loose piece.
    assert _analysis(payload).loose_pieces == []

    repaired, report = repair_3mf(payload)

    [part] = report.objects[0].parts
    assert (part.specks_removed, part.triangles_after) == (1, 12)
    assert part.specks_mm3 == pytest.approx(abs(wedge.volume))
    _assert_closed_solids(repaired)
    assert report.summary == "1 loose piece removed"


def test_a_part_that_dips_under_the_others_is_trimmed_to_the_bed(tmp_path: Path) -> None:
    """The first part reaches 0.01 mm below the second, so the second starts above the
    bed; after the repair both start on it."""
    payload = _file(
        tmp_path, _box((10, 10, 10.01), at=(0, 0, -0.01)), _box((10, 10, 10), at=(20, 0, 0))
    )
    [gap] = _analysis(payload).bed_gaps
    assert gap.part == 2
    assert gap.distance_mm == pytest.approx(0.01)

    repaired, report = repair_3mf(payload)

    [each] = report.objects
    assert each.trim_mm == pytest.approx(0.01)
    assert [part.changed for part in each.parts] == [True, False]
    assert each.parts[0].trimmed_mm3 == pytest.approx(10 * 10 * 0.01)
    assert [float(mesh.vertices[:, 2].min()) for mesh in _meshes(repaired)] == [0.0, 0.0]
    assert _analysis(repaired).bed_gaps == []
    _assert_closed_solids(repaired)
    assert report.summary == "0.010 mm trimmed at the bed"


def test_a_part_a_layer_or_more_above_the_bed_is_not_a_gap_to_trim(tmp_path: Path) -> None:
    payload = _file(tmp_path, _box((10, 10, 10)), _box((10, 10, 5), at=(0, 0, 10 + LAYER_MM)))
    repaired, report = repair_3mf(payload)
    assert report.objects[0].trim_mm == 0
    assert repaired is payload


def test_a_small_floating_start_is_cut_out_a_layer_at_a_time(tmp_path: Path) -> None:
    payload = _file(tmp_path, _joined(_table(), _stalactite()))
    before = _analysis(payload)
    assert before.floating_total == 1
    assert before.floating_starts[0].height_mm == pytest.approx(4.4)

    repaired, report = repair_3mf(payload)

    [each] = report.objects
    assert (each.floating_removed, each.floating_rounds, each.floating_left) == (3, 3, 0)
    assert each.parts[0].floating_removed_mm3 == pytest.approx(0.6**3, rel=0.02)
    after = _analysis(repaired)
    assert (after.floating_checked, after.floating_total) == (True, 0)
    assert after.loose_pieces == []
    # The table itself is what it was: its volume less nothing.
    assert each.parts[0].volume_after_mm3 == pytest.approx(2 * 4 * 10 * 5 + 20 * 10 * 2, abs=0.2)
    _assert_closed_solids(repaired)
    assert report.summary == (
        "3 pieces that overlapped or shared a face merged; "
        "3 floating starts removed (0.22 mm\u00b3)"
    )


def test_a_large_floating_start_is_left_and_counted(tmp_path: Path) -> None:
    """A 5 mm square in mid-air is a feature that needs supports, not a defect."""
    payload = _file(tmp_path, _joined(_box((10, 10, 10)), _box((5, 5, 1), at=(15, 0, 3))))
    repaired, report = repair_3mf(payload)
    assert repaired is payload
    [each] = report.objects
    assert (each.floating_removed, each.floating_left) == (0, 1)
    assert report.summary == "1 floating region remains; it needs supports"


def test_the_report_says_that_what_floats_and_is_left_needs_supports(tmp_path: Path) -> None:
    """#10239: the repair cuts the small start and leaves the two large ones; the
    report says that they remain, and the mesh check of the repaired file lists them."""
    payload = _file(
        tmp_path,
        _joined(
            _table(),
            _stalactite(),
            _box((5, 5, 1), at=(25, 0, 3)),
            _box((5, 5, 1), at=(35, 0, 3)),
        ),
    )

    repaired, report = repair_3mf(payload)

    [each] = report.objects
    assert (each.floating_removed, each.floating_left, each.floating_uncut) == (3, 2, 0)
    assert report.summary.endswith(
        "3 floating starts removed (0.22 mm\u00b3); 2 floating regions remain; they need supports"
    )
    assert _analysis(repaired).floating_total == 2


def test_a_block_narrower_than_a_line_in_mid_air_is_not_cut_out(tmp_path: Path) -> None:
    """#10239: the slicer prints nothing of it and warns of nothing, so it is no
    floating start, and the repair reports none removed."""
    payload = _file(tmp_path, _joined(_box((10, 10, 10)), _box((0.2, 0.2, 2), at=(15, 5, 5))))
    assert _analysis(payload).floating_total == 0

    repaired, report = repair_3mf(payload)

    assert repaired is payload
    assert report.objects[0].floating_removed == 0
    assert report.summary == "nothing to repair"


def test_a_start_two_layers_over_a_cut_is_found_in_the_next_round(tmp_path: Path) -> None:
    """A layer rests on the two under it, so a round after a cut checks the two layers
    over the cut. A 1 mm block hangs under the table's top on a pin one layer high: the
    block's lowest layer is cut, the pin is no support, and the layer over the pin
    then floats."""
    block = _box((1, 1, 0.2), at=(10, 5, 4.2))
    pin = _box((0.2, 0.2, 0.2), at=(10.4, 5.4, 4.4))
    upper = _box((1, 1, 0.4 + 0.3), at=(10, 5, 4.6))
    payload = _file(tmp_path, _joined(_table(), block, pin, upper))
    assert _analysis(payload).floating_total == 1

    repaired, report = repair_3mf(payload)

    [each] = report.objects
    assert each.floating_left == 0
    assert each.floating_removed == 3
    assert _analysis(repaired).floating_total == 0
    _assert_closed_solids(repaired)


def test_the_rounds_are_bounded(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """A thin rod in mid-air taller than the rounds allow keeps its top."""
    rod = _box((0.6, 0.6, (FLOAT_ROUNDS + 4) * LAYER_MM), at=(15, 0, 3))
    payload = _file(tmp_path, _joined(_box((10, 10, 10)), rod))
    repaired, report = repair_3mf(payload)
    [each] = report.objects
    assert (each.floating_rounds, each.floating_removed) == (FLOAT_ROUNDS, FLOAT_ROUNDS)
    assert (each.floating_left, each.floating_uncut) == (1, 1)
    # Not "needs supports": the repair cuts a start this small, and stopped.
    assert report.summary.endswith(
        f"{FLOAT_ROUNDS} floating starts removed (0.43 mm\u00b3); "
        "1 small floating start left when the repair's rounds or its bound ran out"
    )
    _assert_closed_solids(repaired)

    # The repair's own work is bounded by the triangles read, not by a clock, so the
    # same file is repaired alike on a busy machine and an idle one. (The floating
    # check has a clock as its last bound: `geometry.FLOAT_MAX_SECONDS`.)
    monkeypatch.setattr(repair, "FLOAT_BUDGET_TRIANGLES", 0)
    _, spent = repair_3mf(payload)
    assert (spent.objects[0].floating_rounds, spent.objects[0].floating_left) == (0, 1)
    assert not hasattr(repair, "time")


def test_starts_the_check_counted_and_did_not_list_are_not_said_to_need_supports(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#10267: the check lists the first starts and counts the rest. The rest may be
    small ones that the repair cuts, so the report does not say they need supports."""
    dots = [
        _box((1, 1, 1), at=(2.0 * column, 2.0 * row, 3))
        for column in range(12)
        for row in range(10)
    ]
    payload = _file(tmp_path, _joined(_box((24, 20, 1)), *dots))
    monkeypatch.setattr(repair, "FLOAT_ROUNDS", 0)

    _, report = repair_3mf(payload)

    [each] = report.objects
    assert (each.floating_left, each.floating_uncut, each.floating_unsized) == (120, 100, 20)
    assert report.summary == (
        "100 small floating starts left when the repair's rounds or its bound ran out; "
        "20 more floating starts left and not sized"
    )


def test_a_large_listed_start_beside_unlisted_ones_is_said_to_need_supports(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#10274: of the starts the check lists, only the large ones remain and need
    supports; the small listed ones and the unlisted ones are counted apart. The large
    start is the lowest, so the check lists it first."""
    dots = [
        _box((1, 1, 1), at=(2.0 * column, 2.0 * row, 3))
        for column in range(12)
        for row in range(10)
    ]
    large = _box((5, 5, 1), at=(30, 0, 2))
    payload = _file(tmp_path, _joined(_box((24, 20, 1)), large, *dots))
    monkeypatch.setattr(repair, "FLOAT_ROUNDS", 0)

    _, report = repair_3mf(payload)

    [each] = report.objects
    assert (each.floating_left, each.floating_uncut, each.floating_unsized) == (121, 99, 21)
    assert report.summary == (
        "1 floating region remains; it needs supports; "
        "99 small floating starts left when the repair's rounds or its bound ran out; "
        "21 more floating starts left and not sized"
    )


def test_the_volume_after_is_the_volume_of_the_mesh_in_the_file(tmp_path: Path) -> None:
    """#10267: `volume_after_mm3` is read from the mesh as written."""
    payload = _file(tmp_path, _joined(_table(), _stalactite()))

    repaired, report = repair_3mf(payload)

    [part] = report.objects[0].parts
    [mesh] = _meshes(repaired)
    assert part.changed
    assert part.volume_after_mm3 == pytest.approx(abs(float(mesh.volume)), rel=1e-12)


def test_a_cut_leaves_a_supported_ledge_beside_the_floating_start(tmp_path: Path) -> None:
    """A leg widens by 0.2 mm at 4.4 mm (a ledge its own wall supports). A stalactite
    hangs one empty grid cell from that ledge. The cuts take the stalactite and no
    notch out of the ledge. Each layer of the stalactite is clear of the ledge, so
    none rests on it (#10239: the slicer warns of a block 0.1 mm clear of the layer
    under it)."""
    ledge = _box((0.2, 10, 0.6), at=(4, 0, 4.4))
    hanging = _box((0.6, 0.6, 0.6 + 0.3), at=(4.325, 5, 4.4))
    payload = _file(tmp_path, _joined(_table(), ledge, hanging))
    assert _analysis(payload).floating_total == 1

    repaired, report = repair_3mf(payload)

    [each] = report.objects
    assert each.floating_left == 0
    assert _analysis(repaired).floating_total == 0
    table = 2 * 4 * 10 * 5 + 20 * 10 * 2
    assert each.floating_removed == 3
    assert each.parts[0].volume_after_mm3 == pytest.approx(table + 0.2 * 10 * 0.6, abs=1e-2)
    _assert_closed_solids(repaired)


def test_a_part_wholly_under_the_cut_stops_the_trim(tmp_path: Path) -> None:
    """A sheet thinner than the gap lies on the bed. To cut the others at the gap would
    remove the sheet, or leave them above it: nothing is trimmed and nothing is said."""
    payload = _file(
        tmp_path,
        _box((10, 10, 10)),
        _box((10, 10, 0.005), at=(20, 0, 0)),
        _box((10, 10, 10), at=(40, 0, 0.01)),
    )
    repaired, report = repair_3mf(payload)
    [each] = report.objects
    assert each.trim_mm == 0
    assert [part.trimmed_mm3 for part in each.parts] == [0, 0, 0]
    assert repaired is payload
    assert report.summary == "nothing to repair"


def test_a_floating_check_that_gives_up_is_said(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from scadbuddy.render import geometry

    monkeypatch.setattr(geometry, "FLOAT_MAX_PAIRS", 10)
    payload = _file(tmp_path, _joined(_table(), _stalactite()))
    _, report = repair_3mf(payload)
    [each] = report.objects
    assert (each.floating_skipped, each.floating_rounds, each.floating_left) == ("work", 0, 0)


def test_a_later_round_that_gives_up_leaves_no_count_of_what_is_left(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The first round's list is cut short, so the next round is a whole check; when
    that one gives up, the report keeps none of the first round's counts."""
    dots = [
        _box((1, 1, 1), at=(2.0 * column, 2.0 * row, 3))
        for column in range(12)
        for row in range(10)
    ]
    payload = _file(tmp_path, _joined(_box((24, 20, 1)), *dots))
    checks = iter([None, FloatingCheck([], 0, False, "work")])
    # The dots are more than the repair's bound on what it changes.
    monkeypatch.setattr(repair, "FLOAT_CHANGE_MM3", 100.0)

    def first_real_then_given_up(*args: Any, **kwargs: Any) -> FloatingCheck:
        given_up = next(checks)
        return floating_starts(*args, **kwargs) if given_up is None else given_up

    monkeypatch.setattr(repair, "floating_starts", first_real_then_given_up)

    _, report = repair_3mf(payload)

    [each] = report.objects
    assert (each.floating_skipped, each.floating_removed) == ("work", 100)
    assert (each.floating_left, each.floating_uncut, each.floating_unsized) == (0, 0, 0)
    assert report.summary.endswith(
        "100 floating starts removed (20.10 mm\u00b3); floating starts not checked"
    )


def test_every_defect_at_once_leaves_closed_solids(tmp_path: Path) -> None:
    first = _joined(
        _table().apply_translation((0, 0, -0.01)),
        _stalactite(),
        _box((0.1, 0.1, 0.1), at=(30, 0, 0)),
    )
    second = _joined(_box((10, 10, 10), at=(40, 0, 0)), _box((0.1, 0.1, 0.1), at=(60, 0, 4)))
    payload = _file(tmp_path, first, second)

    repaired, report = repair_3mf(payload)

    assert report.changed
    _assert_closed_solids(repaired)
    after = _analysis(repaired)
    assert (after.bed_gaps, after.floating_total, after.loose_pieces) == ([], 0, [])
    assert all(part.open_edges == 0 and part.non_manifold_edges == 0 for part in after.parts)
    # A second repair finds nothing more.
    again, second_report = repair_3mf(repaired)
    assert again is repaired
    assert not second_report.changed


def test_a_part_that_is_not_closed_is_left_and_the_others_repaired(tmp_path: Path) -> None:
    cube = _box((10, 10, 10))
    opened = trimesh.Trimesh(vertices=cube.vertices, faces=cube.faces[:-2], process=False)
    specked = _joined(_box((10, 10, 10), at=(20, 0, 0)), _box((0.1, 0.1, 0.1), at=(40, 0, 0)))
    payload = _file(tmp_path, opened, specked)

    repaired, report = repair_3mf(payload)

    first, second = report.objects[0].parts
    assert (first.skipped, first.changed) == ("not_closed", False)
    assert (second.specks_removed, second.changed) == (1, True)
    # The bed and the floating check need every part, so neither ran.
    assert report.objects[0].floating_rounds == 0
    before, after = _meshes(payload), _meshes(repaired)
    assert np.array_equal(before[0].faces, after[0].faces)
    assert np.array_equal(before[0].vertices, after[0].vertices)
    assert "1 part not closed and left as found" in report.summary


@pytest.mark.parametrize(
    ("coordinate", "skipped", "said"),
    [
        (float("nan"), "not_closed", "1 part not closed and left as found"),
        (float("inf"), "not_closed", "1 part not closed and left as found"),
        (1e12, None, "floating starts not checked"),
    ],
)
def test_a_hostile_coordinate_stops_only_what_needs_it(
    tmp_path: Path, coordinate: float, skipped: str | None, said: str
) -> None:
    """A file is user-supplied: a coordinate that is no number leaves its part as it
    is, and an absurd extent skips the floating check, which says so. The other part
    is repaired either way."""
    cube = _box((10, 10, 10))
    vertices = np.array(cube.vertices)
    vertices[0, 2] = coordinate
    hostile = trimesh.Trimesh(vertices=vertices, faces=cube.faces, process=False)
    specked = _joined(_box((10, 10, 10), at=(20, 0, 0)), _box((0.1, 0.1, 0.1), at=(40, 0, 0)))

    _, report = repair_3mf(_file(tmp_path, hostile, specked))

    first, second = report.objects[0].parts
    assert first.skipped == skipped
    assert second.specks_removed == 1
    assert said in report.summary


def test_a_painted_part_is_left_as_it_is(tmp_path: Path) -> None:
    mesh = _joined(_box((10, 10, 10)), _box((0.1, 0.1, 0.1), at=(15, 0, 0)))
    paint = Paint(codes=("4",) + ("",) * (len(mesh.faces) - 1), colours=COLOURS[:2])
    payload = _file(tmp_path, mesh, paint=paint)
    repaired, report = repair_3mf(payload)
    assert repaired is payload
    assert report.objects[0].parts[0].skipped == "painted"


def test_a_file_scadbuddy_did_not_lay_out_is_not_repaired(tmp_path: Path) -> None:
    payload = _file(tmp_path, _joined(_box((10, 10, 10)), _box((0.1, 0.1, 0.1), at=(15, 0, 0))))
    with zipfile.ZipFile(io.BytesIO(payload)) as archive:
        settings = json.loads(archive.read(PROJECT_SETTINGS_NAME))
    settings["print_settings_id"] = "0.20mm Standard @BBL H2C"
    authored = rezipped(payload, {PROJECT_SETTINGS_NAME: json.dumps(settings).encode()})

    repaired, report = repair_3mf(authored)

    assert repaired is authored
    assert report == RepairReport(skipped="layout")
    assert report.summary == "not repaired: ScadBuddy did not lay out this file"
    assert repair_3mf(b"not a zip")[1].skipped == "layout"


def test_a_file_past_the_triangle_cap_is_not_repaired(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    payload = _file(tmp_path, _joined(_box((10, 10, 10)), _box((0.1, 0.1, 0.1), at=(15, 0, 0))))
    monkeypatch.setattr(repair, "MAX_TRIANGLES", 23)
    repaired, report = repair_3mf(payload)
    assert repaired is payload
    assert report == RepairReport(skipped="too_large")


def test_the_cap_counts_every_part_together(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    payload = _file(tmp_path, _box((10, 10, 10)), _box((10, 10, 10), at=(20, 0, 0)))
    monkeypatch.setattr(repair, "MAX_TRIANGLES", 24)
    assert repair_3mf(payload)[1].skipped is None
    monkeypatch.setattr(repair, "MAX_TRIANGLES", 23)
    assert repair_3mf(payload)[1].skipped == "too_large"


def test_the_check_and_the_send_share_one_repair_of_a_file(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The print check reports the repair, its tower check lays out the repaired file
    and the send repairs it again: one run serves them, so they agree."""
    repair.forget_repairs()
    payload = _file(tmp_path, _joined(_box((10, 10, 10)), _box((0.1, 0.1, 0.1), at=(15, 0, 0))))
    calls: list[int] = []
    real = repair.repair_3mf

    def counted(data: bytes) -> tuple[bytes, RepairReport]:
        calls.append(len(data))
        return real(data)

    monkeypatch.setattr(repair, "repair_3mf", counted)
    key = repair.repair_key(payload)
    assert repair.kept_repair(key) is None
    repaired, report = repair.repaired_3mf(payload)
    assert report.summary == "1 loose piece removed"
    laid = _laid_out_for(payload, Target(DEFAULT_PLATE, repair=True))
    assert calls == [len(payload)]
    assert repair.kept_repair(key) == (repaired, report)
    assert [len(mesh.faces) for mesh in _meshes(laid)] == [12]
    assert repair._RUNNING == {}

    # The files kept are bounded, the least recently used first out; a file asked for
    # again after that is repaired again.
    monkeypatch.setattr(repair, "REPAIRED_KEPT", 1)
    repair.repaired_3mf(_file(tmp_path, _box((5, 5, 5))))
    assert len(repair._REPAIRED) == 1
    assert repair.kept_repair(key) is None
    repair.repaired_3mf(payload)
    assert len(calls) == 3

    # A file over the byte bound alone is still kept, as the newest: it is not repaired
    # at each check.
    monkeypatch.setattr(repair, "REPAIRED_KEPT", 4)
    monkeypatch.setattr(repair, "REPAIRED_BYTES", 1)
    large = _file(tmp_path, _box((6, 6, 6)))
    repair.repaired_3mf(large)
    assert list(repair._REPAIRED) == [hashlib.sha256(large).hexdigest()]
    repair.repaired_3mf(large)
    assert len(calls) == 4

    # A file over the largest size is not kept: each caller repairs it again.
    monkeypatch.setattr(repair, "REPAIRED_LARGEST", 1)
    huge = _file(tmp_path, _box((7, 7, 7)))
    _, huge_report = repair.repaired_3mf(huge)
    assert repair.kept_repair(repair.repair_key(huge)) is None
    # Its report is kept, for a check to answer without a repair.
    assert repair.kept_report(repair.repair_key(huge)) == huge_report
    assert repair.kept_report(hashlib.sha256(large).hexdigest()) is not None
    assert list(repair._REPAIRED) == [hashlib.sha256(large).hexdigest()]
    repair.repaired_3mf(huge)
    assert len(calls) == 6
    repair.forget_repairs()
    assert len(repair._REPAIRED) == 0
    assert repair.kept_report(repair.repair_key(huge)) is None


def test_a_trimmed_object_with_a_part_that_cannot_be_written_is_left_whole(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """One part's repaired mesh is no closed solid, so it keeps the file's own, with its
    own bottom. The other part is not cut above it: the object is left as found and
    the report states no trim."""
    payload = _file(
        tmp_path,
        _joined(_box((10, 10, 10)), _box((0.1, 0.1, 0.1), at=(15, 0, 0))),
        _box((10, 10, 5), at=(0, 0, 10 + 0.01)),
        _box((10, 10, 10), at=(30, 0, 0.01)),
    )
    trimmed, plain = repair_3mf(payload)
    assert plain.objects[0].trim_mm == pytest.approx(0.01)
    assert trimmed is not payload

    real = repair._written
    monkeypatch.setattr(
        repair, "_written", lambda part: None if part.report.specks_removed else real(part)
    )
    repaired, report = repair_3mf(payload)

    assert repaired is payload
    [each] = report.objects
    assert (each.trim_mm, each.floating_removed) == (0, 0)
    assert [part.skipped for part in each.parts] == ["not_closed", None, None]
    assert [(part.changed, part.trimmed_mm3, part.specks_removed) for part in each.parts] == [
        (False, 0, 0)
    ] * 3
    assert report.summary == "1 part not closed and left as found"


def test_the_print_repairs_only_when_its_target_asks(tmp_path: Path) -> None:
    payload = _file(tmp_path, _joined(_box((10, 10, 10)), _box((0.1, 0.1, 0.1), at=(15, 0, 0))))
    plain = _laid_out_for(payload, Target(DEFAULT_PLATE))
    repaired = _laid_out_for(payload, Target(DEFAULT_PLATE, repair=True))
    assert [len(mesh.faces) for mesh in _meshes(plain)] == [24]
    assert [len(mesh.faces) for mesh in _meshes(repaired)] == [12]
    _assert_closed_solids(repaired)


def test_a_repaired_copy_has_a_key_of_its_own() -> None:
    plain, repaired = Target(DEFAULT_PLATE), Target(DEFAULT_PLATE, repair=True)
    assert repaired.key == f"{plain.key}~repair{repair.REPAIR_VERSION}"
    assert repaired.uncoloured_key == repaired.key
    coloured = Target(DEFAULT_PLATE, colours=("#FF0000",), repair=True)
    assert coloured.uncoloured_key == repaired.key


def _request(**fields: object) -> PrintRunRequest:
    return PrintRunRequest.model_validate(
        {
            "filament_plan": FilamentPlan(slots=[]).model_dump(),
            "choices": PrintChoices(nozzles=[NozzleChoice(size="0.4")]).model_dump(),
            **fields,
        }
    )


def test_the_choice_is_part_of_the_run_key_only_when_sent() -> None:
    plain = run_key("o" * 32, _request())
    on = run_key("o" * 32, _request(repair_mesh=True))
    off = run_key("o" * 32, _request(repair_mesh=False))
    assert len({plain, on, off}) == 3
    assert run_key("o" * 32, _request(repair_mesh=None)) == plain


def test_the_choice_is_recorded_with_the_run_and_printed_with_an_order() -> None:
    assert RecordedChoices.of(_request(repair_mesh=True)).repair_mesh is True
    assert RecordedChoices.of(_request()).repair_mesh is None
    assert "repair_mesh" in SETUP_FIELDS
    assert "repair_mesh" in COMPARED_SETUP


def test_the_trimmed_object_is_placed_on_the_bed_again(tmp_path: Path) -> None:
    payload = _file(
        tmp_path, _box((10, 10, 10.01), at=(0, 0, -0.01)), _box((10, 10, 10), at=(20, 0, 0))
    )
    laid = _laid_out_for(payload, Target(DEFAULT_PLATE, repair=True))
    analysis = analyze_3mf(io.BytesIO(laid))
    assert analysis.bed_gaps == []
    assert analysis.bed_z == 0.0


def test_a_report_the_model_refuses_is_logged_as_the_repairs_fault(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    payload = _file(tmp_path, trimesh.creation.box(extents=(10, 10, 10)))

    def refused(_payload: bytes) -> tuple[bytes, RepairReport]:
        repair.PartRepair(file="3D/Objects/part.model").pieces_merged = -1
        return _payload, RepairReport()

    monkeypatch.setattr(repair, "_repair", refused)
    with caplog.at_level("WARNING", logger=repair.__name__):
        mended, report = repair_3mf(payload)

    assert mended == payload
    assert report.skipped == "unreadable"
    assert [record.levelname for record in caplog.records] == ["ERROR"]
    assert "its own model refuses" in caplog.text


# --- #10250: seams, and the bound on what the floating step changes -----------------


def _round(radius: float, height: float, at: tuple[float, float, float], sections: int) -> Any:
    mesh = trimesh.creation.cylinder(radius=radius, height=height, sections=sections)
    mesh.apply_translation(np.array(at) + np.array([0, 0, height / 2]))
    return mesh


def _seam_file(tmp_path: Path) -> bytes:
    """A cube with a round ledge, and a round part of another colour that starts in
    mid-air against the ledge: the slicer leaves the two apart and warns (measured
    2026-12-13 with the v02.09.02.62 CLI, #10250)."""
    ledge = _joined(_box((20, 20, 20)), _round(4, 5, (20, 10, 5), 256))
    return _file(tmp_path, ledge, _round(0.5, 1, (24.5, 10, 5), 96))


def test_a_seam_is_given_to_the_part_beside_it(tmp_path: Path) -> None:
    payload = _seam_file(tmp_path)
    before = _analysis(payload)
    assert (before.floating_total, before.floating_seams) == (1, 1)

    repaired, report = repair_3mf(payload)

    [each] = report.objects
    assert (each.seams_moved, each.seams_left, each.floating_removed) == (1, 0, 0)
    assert each.floating_left == 0
    ledge, pin = each.parts
    # One layer of the pin, 0.2 mm of a disc 1 mm across, changes colour.
    moved = math.pi * 0.25 * LAYER_MM
    assert pin.seam_moved_mm3 == pytest.approx(moved, rel=0.15)
    # The ledge gets the pin's material and nothing of the air round it.
    assert ledge.seam_received_mm3 == pytest.approx(pin.seam_moved_mm3, rel=0.01)
    assert (ledge.floating_removed_mm3, pin.floating_removed_mm3) == (0.0, 0.0)
    assert report.summary == (
        "1 piece that overlapped or shared a face merged; "
        "1 start of one colour beside another given to the part beside it (0.16 mm\u00b3)"
    )
    after = _analysis(repaired)
    assert (after.floating_checked, after.floating_total, after.floating_seams) == (True, 0, 0)
    _assert_closed_solids(repaired)
    # The same file again: the same bytes.
    assert repair_3mf(payload)[0] == repaired


def test_a_seam_is_not_given_what_the_same_round_cuts_out(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#10339: a floating start whose cutter covers half of the pin's seam in the same
    round. That half is cut out of every part, so the ledge gets only the other half."""
    payload = _seam_file(tmp_path)
    calls = 0

    def with_a_cut_over_the_seam(*args: Any, **kwargs: Any) -> FloatingCheck:
        nonlocal calls
        calls += 1
        if calls > 1:
            return FloatingCheck([], 0, False)
        check = floating_starts(*args, **kwargs)
        [seam] = check.starts
        assert seam.kind == "seam"
        # The pin's right half (it is a disc 1 mm across at x 24.5), clear of the ledge,
        # which ends at x 24; small enough to be taken out.
        half = np.array([(24.5, 9.0), (25.6, 9.0), (25.6, 11.0), (24.5, 11.0)])
        cut = seam.model_copy(
            update={"kind": "floating", "part": None, "beside": None, "area_mm2": 0.2}
        )
        return check._replace(
            starts=[seam, cut], outlines=[*check.outlines, [half]], total=2, seams=1
        )

    monkeypatch.setattr(repair, "floating_starts", with_a_cut_over_the_seam)
    _, report = repair_3mf(payload)

    [each] = report.objects
    ledge, pin = each.parts
    half_layer = math.pi * 0.25 * LAYER_MM / 2
    assert pin.floating_removed_mm3 == pytest.approx(half_layer, rel=0.2)
    assert pin.seam_moved_mm3 == pytest.approx(half_layer, rel=0.2)
    # Only the half the cut left: what the pin lost to the seam, not the whole layer.
    assert ledge.seam_received_mm3 == pytest.approx(pin.seam_moved_mm3, rel=0.05)
    assert ledge.floating_removed_mm3 == 0.0


def test_the_floating_step_changes_no_more_than_its_bound(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Small blocks in mid-air, more than the bound allows: the lowest are cut out
    while the bound lasts, and the rest are left and reported, never cut."""
    dots = [_box((1, 1, 0.2), at=(2.0 * column, 0, 3 + 0.4 * column)) for column in range(8)]
    payload = _file(tmp_path, _joined(_box((16, 4, 1)), *dots))
    monkeypatch.setattr(repair, "FLOAT_CHANGE_MM3", 0.7)

    repaired, report = repair_3mf(payload)

    [each] = report.objects
    assert (each.floating_removed, each.floating_left, each.floating_uncut) == (3, 5, 5)
    assert each.parts[0].floating_removed_mm3 <= 0.7
    assert report.summary == (
        "3 floating starts removed (0.60 mm\u00b3); "
        "5 small floating starts left when the repair's rounds or its bound ran out"
    )
    assert _analysis(repaired).floating_total == 5


def test_every_floating_check_of_a_file_shares_one_deadline(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The clock bounds the checks of a file together, every round of them: a rod cut
    a layer at a time is checked once per round, each time with the first one's end."""
    rod = _box((0.6, 0.6, 3 * LAYER_MM), at=(15, 0, 3))
    payload = _file(tmp_path, _joined(_box((10, 10, 10)), rod))
    ends: list[float | None] = []

    def watched(*args: Any, **kwargs: Any) -> FloatingCheck:
        ends.append(kwargs.get("ends"))
        return floating_starts(*args, **kwargs)

    monkeypatch.setattr(repair, "floating_starts", watched)
    repair_3mf(payload)
    assert len(ends) > 2 and ends[0] is not None
    assert set(ends) == {ends[0]}
