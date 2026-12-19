"""Plate edits as an operation list (#6276): each operation on a document of boxes."""

from __future__ import annotations

import io
from typing import cast

import numpy as np
import pytest
import trimesh
from pydantic import TypeAdapter, ValidationError

from scadbuddy.render import plate_ops
from scadbuddy.render.bambu3mf import plate_origin
from scadbuddy.render.plate import DEFAULT_PLATE, PlateGeometry, Rect
from scadbuddy.render.plate_document import (
    MESH_MEDIA_TYPE,
    BlobPointer,
    DocGroup,
    DocObject,
    DocPart,
    DocPlate,
    PlateDocument,
    _matrix34,
    mesh_blob,
    mesh_name,
    read_document,
    read_mesh,
    write_3mf,
)
from scadbuddy.render.plate_ops import (
    Applied,
    PlateOp,
    PlateOpError,
    _bottom_left,
    apply_ops,
    matrix44,
)

OPS = TypeAdapter(list[PlateOp])


def _box(size: tuple[float, float, float] = (10, 10, 10)) -> trimesh.Trimesh:
    """A box with its min corner at the origin."""
    mesh = trimesh.creation.box(extents=size)
    mesh.apply_translation(np.asarray(size) / 2)
    return cast(trimesh.Trimesh, mesh)


def _pointer(mesh: trimesh.Trimesh, meshes: dict[str, bytes]) -> BlobPointer:
    data = mesh_blob(mesh)
    meshes[mesh_name(data)] = data
    return BlobPointer(name=mesh_name(data), mediaType=MESH_MEDIA_TYPE)


def _at(x: float, y: float, z: float = 0.0) -> list[float]:
    return [1, 0, 0, 0, 1, 0, 0, 0, 1, x, y, z]


def _origin(index: int, count: int) -> np.ndarray:
    """Plate ``index`` of ``count``'s origin in the project, on the default plate."""
    return np.array([*plate_origin(index, count, DEFAULT_PLATE), 0.0])


PL2 = _origin(2, 2)


def _doc() -> tuple[PlateDocument, dict[str, bytes]]:
    """Two plates: o1 (two parts) and o2 (in group g1) on pl1, o3 on pl2, at (120, 120)
    on pl2."""
    meshes: dict[str, bytes] = {}
    cube = _pointer(_box(), meshes)
    peg = _pointer(_box((4, 4, 20)), meshes)
    parts = {
        "o1.p1": DocPart(id="o1.p1", name="Shell", mesh=cube, slot=1),
        "o1.p2": DocPart(id="o1.p2", name="Peg", mesh=peg, slot=2, transform=_at(3, 3, 10)),
        "o2.p1": DocPart(id="o2.p1", name="Lid", mesh=cube),
        "o3.p1": DocPart(id="o3.p1", name="Peg", mesh=peg, slot=2),
    }
    objects = {
        "o1": DocObject(id="o1", name="Body", transform=_at(100, 100), parts=["o1.p1", "o1.p2"]),
        "o2": DocObject(id="o2", name="Lid", transform=_at(140, 100), parts=["o2.p1"], group="g1"),
        "o3": DocObject(
            id="o3", name="Peg", transform=_at(PL2[0] + 120, PL2[1] + 120), parts=["o3.p1"]
        ),
    }
    doc = PlateDocument(
        plates=[
            DocPlate(id="pl1", objects=["o1", "o2"]),
            DocPlate(id="pl2", objects=["o3"]),
        ],
        objects=objects,
        parts=parts,
        groups={"g1": DocGroup(id="g1", name="Box", objects=["o2"])},
        filaments=["#FFFFFFFF", "#000000FF"],
    )
    return doc, meshes


def _apply(doc: PlateDocument, meshes: dict[str, bytes], *ops: dict[str, object]) -> Applied:
    return apply_ops(doc, OPS.validate_python(list(ops)), meshes=meshes)


def _bounds(applied: Applied, meshes: dict[str, bytes], object_id: str) -> np.ndarray:
    """The object's box in the project's coordinates."""
    doc = applied.document
    every = {**meshes, **applied.meshes}
    obj = doc.objects[object_id]
    points = []
    for part_id in obj.parts:
        part = doc.parts[part_id]
        mesh, _ = read_mesh(every[part.mesh.name])
        whole = matrix44(obj.transform) @ matrix44(part.transform)
        points.append(trimesh.transform_points(mesh.vertices, whole))
    joined = np.concatenate(points)
    return np.array([joined.min(axis=0), joined.max(axis=0)])


def test_matrix_reads_back_what_matrix34_writes() -> None:
    turn = trimesh.transformations.rotation_matrix(0.3, (0, 0, 1))
    turn[:3, 3] = (1, 2, 3)
    assert np.allclose(matrix44(_matrix34(turn)), turn)


def test_move_keeps_ids_and_moves_only_the_named_objects() -> None:
    doc, meshes = _doc()
    applied = _apply(doc, meshes, {"op": "move", "ids": ["o1"], "delta": [5, -2, 0]})
    assert applied.document.objects["o1"].transform[9:] == [105, 98, 0]
    assert applied.document.objects["o2"].transform == doc.objects["o2"].transform
    assert set(applied.document.objects) == {"o1", "o2", "o3"}
    assert applied.meshes == {}


def test_source_unchanged() -> None:
    doc, meshes = _doc()
    before = doc.model_dump()
    _apply(
        doc,
        meshes,
        {"op": "move", "ids": ["o1"], "delta": [5, 0, 0]},
        {"op": "set_settings", "id": "o1", "values": {"wall_loops": "4"}},
        {"op": "delete", "ids": ["o3"]},
    )
    assert doc.model_dump() == before


def test_rotate_turns_about_the_box_centre_and_drops_to_the_bed() -> None:
    doc, meshes = _doc()
    applied = _apply(doc, meshes, {"op": "rotate", "ids": ["o2"], "axis": "x", "degrees": 90})
    low, high = _bounds(applied, meshes, "o2")
    assert low[2] == pytest.approx(0)
    assert high - low == pytest.approx([10, 10, 10])
    # The centre in x and y stays.
    assert (low[:2] + high[:2]) / 2 == pytest.approx([145, 105])


def test_rotate_about_a_point() -> None:
    doc, meshes = _doc()
    applied = _apply(
        doc,
        meshes,
        {"op": "rotate", "ids": ["o2"], "axis": "z", "degrees": 180, "about": [140, 100, 0]},
    )
    low, high = _bounds(applied, meshes, "o2")
    assert low == pytest.approx([130, 90, 0])
    assert high == pytest.approx([140, 100, 10])


def test_scale_about_the_centre_and_drop_to_the_bed() -> None:
    doc, meshes = _doc()
    applied = _apply(doc, meshes, {"op": "scale", "ids": ["o2"], "factors": [2, 1, 0.5]})
    low, high = _bounds(applied, meshes, "o2")
    assert high - low == pytest.approx([20, 10, 5])
    assert low[2] == pytest.approx(0)
    assert (low[:2] + high[:2]) / 2 == pytest.approx([145, 105])


def test_lay_on_face_puts_that_face_on_the_bed() -> None:
    doc, meshes = _doc()
    # The peg stands 20 mm tall; laid on a side face it is 4 mm tall and 20 mm long.
    applied = _apply(doc, meshes, {"op": "lay_on_face", "id": "o3", "face_normal": [1, 0, 0]})
    low, high = _bounds(applied, meshes, "o3")
    assert low[2] == pytest.approx(0)
    assert high[2] - low[2] == pytest.approx(4)
    assert sorted(high[:2] - low[:2]) == pytest.approx([4, 20])


def test_drop_to_bed_puts_the_lowest_point_at_zero() -> None:
    doc, meshes = _doc()
    applied = _apply(
        doc,
        meshes,
        {"op": "move", "ids": ["o1"], "delta": [0, 0, 7.5]},
        {"op": "drop_to_bed", "ids": ["o1"]},
    )
    low, _ = _bounds(applied, meshes, "o1")
    assert low[2] == pytest.approx(0)


def test_to_plate_moves_objects_and_drops_an_emptied_plate() -> None:
    doc, meshes = _doc()
    applied = _apply(doc, meshes, {"op": "to_plate", "ids": ["o3"], "plate": "pl1"})
    assert [(p.id, p.objects) for p in applied.document.plates] == [("pl1", ["o1", "o2", "o3"])]
    applied = _apply(doc, meshes, {"op": "to_plate", "ids": ["o2"], "plate": "pl3"})
    assert [(p.id, p.objects) for p in applied.document.plates] == [
        ("pl1", ["o1"]),
        ("pl2", ["o3"]),
        ("pl3", ["o2"]),
    ]


def test_to_plate_onto_an_objects_own_plate_keeps_its_print_order() -> None:
    """An object already on the plate named stays where it is in that plate's print order;
    the others named move to the end (#10840)."""
    doc, meshes = _doc()
    applied = _apply(doc, meshes, {"op": "to_plate", "ids": ["o1"], "plate": "pl1"})
    assert [(p.id, p.objects) for p in applied.document.plates] == [
        ("pl1", ["o1", "o2"]),
        ("pl2", ["o3"]),
    ]
    applied = _apply(doc, meshes, {"op": "to_plate", "ids": ["o3", "o1"], "plate": "pl1"})
    assert [(p.id, p.objects) for p in applied.document.plates] == [("pl1", ["o1", "o2", "o3"])]
    # An op that names an id twice is refused before it runs (`Ids`), so the move above
    # never meets a second copy of an id (#10863).
    with pytest.raises(ValidationError, match="an id is named twice"):
        OPS.validate_python([{"op": "to_plate", "ids": ["o2", "o2"], "plate": "pl2"}])


def test_to_plate_past_the_plate_bound_is_refused() -> None:
    """A new plate past the bound is refused; a move onto a plate the document holds is
    not (#10840)."""
    doc, meshes = _doc()
    ops = OPS.validate_python([{"op": "to_plate", "ids": ["o2"], "plate": "pl3"}])
    with pytest.raises(PlateOpError, match="at most 2 plates"):
        apply_ops(doc, ops, meshes=meshes, max_plates=1)
    moved = OPS.validate_python([{"op": "to_plate", "ids": ["o2"], "plate": "pl2"}])
    applied = apply_ops(doc, moved, meshes=meshes, max_plates=1)
    assert [(p.id, p.objects) for p in applied.document.plates] == [
        ("pl1", ["o1"]),
        ("pl2", ["o3", "o2"]),
    ]
    assert plate_ops.MAX_PLATES == 36


def test_delete_an_object_a_part_and_the_last_part_of_an_object() -> None:
    doc, meshes = _doc()
    applied = _apply(doc, meshes, {"op": "delete", "ids": ["o2", "o1.p2", "o3.p1"]})
    out = applied.document
    assert set(out.objects) == {"o1"}
    assert set(out.parts) == {"o1.p1"}
    assert out.objects["o1"].parts == ["o1.p1"]
    assert [p.id for p in out.plates] == ["pl1"]
    assert out.groups == {}


def test_delete_skips_a_part_that_went_with_its_object() -> None:
    doc, meshes = _doc()
    applied = _apply(doc, meshes, {"op": "delete", "ids": ["o1", "o1.p1"]})
    assert set(applied.document.objects) == {"o2", "o3"}
    with pytest.raises(PlateOpError, match="no object or part 'o9'"):
        _apply(doc, meshes, {"op": "delete", "ids": ["o1", "o9"]})


def test_delete_keeps_one_object() -> None:
    doc, meshes = _doc()
    with pytest.raises(PlateOpError, match=r"operation 0: .*at least one object"):
        _apply(doc, meshes, {"op": "delete", "ids": ["o1", "o2", "o3"]})


def test_duplicate_gives_new_ids_after_the_original() -> None:
    doc, meshes = _doc()
    applied = _apply(doc, meshes, {"op": "duplicate", "id": "o2", "count": 2})
    out = applied.document
    assert out.plates[0].objects == ["o1", "o2", "o4", "o5"]
    assert out.objects["o4"].parts == ["o4.p1"]
    assert out.parts["o4.p1"].mesh == doc.parts["o2.p1"].mesh
    assert out.groups["g1"].objects == ["o2", "o4", "o5"]
    low, _ = _bounds(applied, meshes, "o5")
    assert low[0] == pytest.approx(140 + 2 * 15)


def test_copies_past_the_bed_are_named() -> None:
    doc, meshes = _doc()
    applied = _apply(doc, meshes, {"op": "duplicate", "id": "o2", "count": 10})
    width = DEFAULT_PLATE.size[0]
    copies = [o for o in applied.document.objects if o not in doc.objects]
    past = [o for o in copies if _bounds(applied, meshes, o)[1][0] > width]
    assert past
    assert applied.off_plate == past
    moved = _apply(
        doc,
        meshes,
        {"op": "duplicate", "id": "o2", "count": 10},
        {"op": "delete", "ids": past},
    )
    assert moved.off_plate == []


def test_ids_of_deleted_objects_are_not_given_again() -> None:
    doc, meshes = _doc()
    applied = _apply(
        doc,
        meshes,
        {"op": "delete", "ids": ["o3"]},
        {"op": "duplicate", "id": "o1"},
    )
    assert set(applied.document.objects) == {"o1", "o2", "o4"}


def _two_shells(meshes: dict[str, bytes]) -> PlateDocument:
    pair = cast(
        trimesh.Trimesh, trimesh.util.concatenate([_box(), _box().apply_translation((20, 0, 0))])
    )
    pointer = _pointer(pair, meshes)
    return PlateDocument(
        plates=[DocPlate(id="pl1", objects=["o1", "o2"])],
        objects={
            "o1": DocObject(id="o1", name="Pair", transform=_at(50, 50), parts=["o1.p1"]),
            "o2": DocObject(id="o2", name="Cube", transform=_at(0, 0), parts=["o2.p1"]),
        },
        parts={
            "o1.p1": DocPart(id="o1.p1", name="Pair", mesh=pointer, slot=2),
            "o2.p1": DocPart(id="o2.p1", name="Cube", mesh=_pointer(_box((8, 8, 8)), meshes)),
        },
        filaments=["#FFFFFFFF", "#000000FF"],
    )


def test_split_to_objects_writes_a_mesh_per_shell_in_place() -> None:
    meshes: dict[str, bytes] = {}
    doc = _two_shells(meshes)
    applied = _apply(doc, meshes, {"op": "split_to_objects", "id": "o1"})
    out = applied.document
    assert out.plates[0].objects == ["o3", "o4", "o2"]
    assert [out.objects[o].name for o in ("o3", "o4")] == ["Pair (1)", "Pair (2)"]
    assert len(applied.meshes) == 2
    assert {out.parts[p].mesh.name for p in ("o3.p1", "o4.p1")} == set(applied.meshes)
    assert out.parts["o3.p1"].slot == 2
    assert _bounds(applied, meshes, "o3") == pytest.approx(np.array([[50, 50, 0], [60, 60, 10]]))
    assert _bounds(applied, meshes, "o4") == pytest.approx(np.array([[70, 50, 0], [80, 60, 10]]))


def test_a_split_piece_deleted_later_writes_no_blob() -> None:
    meshes: dict[str, bytes] = {}
    doc = _two_shells(meshes)
    applied = _apply(
        doc,
        meshes,
        {"op": "split_to_objects", "id": "o1"},
        {"op": "delete", "ids": ["o4"]},
    )
    assert set(applied.meshes) == {applied.document.parts["o3.p1"].mesh.name}


def test_split_to_parts_keeps_the_object_id() -> None:
    meshes: dict[str, bytes] = {}
    doc = _two_shells(meshes)
    applied = _apply(doc, meshes, {"op": "split_to_parts", "id": "o1"})
    out = applied.document
    assert out.objects["o1"].parts == ["o1.p2", "o1.p3"]
    assert "o1.p1" not in out.parts
    assert len(applied.meshes) == 2


def test_split_of_one_shell_is_refused() -> None:
    doc, meshes = _doc()
    with pytest.raises(PlateOpError, match="one shell"):
        _apply(doc, meshes, {"op": "split_to_objects", "id": "o2"})


def test_split_refuses_an_object_with_a_modifier() -> None:
    meshes: dict[str, bytes] = {}
    doc = _two_shells(meshes)
    doc.parts["o1.p2"] = DocPart(
        id="o1.p2", name="Mod", mesh=doc.parts["o2.p1"].mesh, volume_type="modifier"
    )
    doc.objects["o1"].parts.append("o1.p2")
    with pytest.raises(PlateOpError, match="modifier"):
        _apply(doc, meshes, {"op": "split_to_objects", "id": "o1"})


def test_merge_keeps_every_part_where_it_was() -> None:
    doc, meshes = _doc()
    before = {o: _bounds(Applied(doc), meshes, o) for o in ("o1", "o2")}
    applied = _apply(doc, meshes, {"op": "merge", "ids": ["o1", "o2"]})
    out = applied.document
    assert out.plates[0].objects == ["o4"]
    assert out.objects["o4"].parts == ["o4.p1", "o4.p2", "o4.p3"]
    assert out.objects["o4"].group is None
    assert out.groups == {}
    low, high = _bounds(applied, meshes, "o4")
    assert low == pytest.approx(np.minimum(before["o1"][0], before["o2"][0]))
    assert high == pytest.approx(np.maximum(before["o1"][1], before["o2"][1]))


def test_merge_keeps_the_first_objects_name_and_settings_only() -> None:
    """The merged object is a copy of the first one named: the others' names and
    object-level settings are dropped, and each part keeps its own settings (#10840)."""
    doc, meshes = _doc()
    doc.objects["o1"].settings = {"wall_loops": "3"}
    doc.objects["o2"].settings = {"sparse_infill_density": "10%"}
    doc.parts["o2.p1"].settings = {"top_shell_layers": "5"}
    out = _apply(doc, meshes, {"op": "merge", "ids": ["o1", "o2"]}).document
    assert out.objects["o4"].name == "Body"
    assert out.objects["o4"].settings == {"wall_loops": "3"}
    lid = next(p for p in out.parts.values() if p.name == "Lid")
    assert lid.settings == {"top_shell_layers": "5"}


def test_merge_from_another_plate_keeps_each_part_on_its_plate() -> None:
    """A merge whose first object is on pl2, with the other alone on pl1: pl1 is dropped,
    pl2 becomes the only plate, and every part keeps its spot on its own plate, now that
    one (#6276)."""
    doc, meshes = _doc()
    doc.plates = [DocPlate(id="pl1", objects=["o1"]), DocPlate(id="pl2", objects=["o2", "o3"])]
    doc.objects["o2"].transform = _at(PL2[0] + 140, PL2[1] + 100)
    applied = _apply(doc, meshes, {"op": "merge", "ids": ["o2", "o1"]})
    out = applied.document
    assert [(p.id, p.objects) for p in out.plates] == [("pl2", ["o4", "o3"])]
    low, high = _bounds(applied, meshes, "o4")
    assert low == pytest.approx([100, 100, 0])
    assert high == pytest.approx([150, 110, 30])
    assert _bounds(applied, meshes, "o3")[0] == pytest.approx([120, 120, 0])


def test_merge_takes_the_first_objects_place_among_those_that_stay() -> None:
    doc, meshes = _doc()
    doc.plates[0].objects = ["o1", "o2", "o3"]
    doc.plates = doc.plates[:1]
    doc.objects["o3"].transform = _at(120, 120)
    applied = _apply(doc, meshes, {"op": "merge", "ids": ["o2", "o1"]})
    assert applied.document.plates[0].objects == ["o4", "o3"]


def test_set_filament_within_the_slots() -> None:
    doc, meshes = _doc()
    applied = _apply(doc, meshes, {"op": "set_filament", "part": "o1.p1", "slot": 2})
    assert applied.document.parts["o1.p1"].slot == 2
    with pytest.raises(PlateOpError, match="past the document's 2 filaments"):
        _apply(doc, meshes, {"op": "set_filament", "part": "o1.p1", "slot": 3})


def test_set_and_clear_any_setting_on_an_object_or_part() -> None:
    doc, meshes = _doc()
    applied = _apply(
        doc,
        meshes,
        {"op": "set_settings", "id": "o1", "values": {"wall_loops": "4", "no_such_key": "1"}},
        {"op": "set_settings", "id": "o1.p2", "values": {"sparse_infill_density": "40%"}},
        {"op": "clear_settings", "id": "o1", "keys": ["wall_loops", "absent"]},
    )
    assert applied.document.objects["o1"].settings == {"no_such_key": "1"}
    assert applied.document.parts["o1.p2"].settings == {"sparse_infill_density": "40%"}


@pytest.mark.parametrize(
    ("item", "key"),
    [("o1", "scadbuddy_id"), ("o1", "name"), ("o1.p1", "extruder"), ("o1.p1", "matrix")],
)
def test_set_settings_refuses_the_document_own_fields(item: str, key: str) -> None:
    doc, meshes = _doc()
    with pytest.raises(PlateOpError, match=rf"'{key}' is the document's own field"):
        _apply(doc, meshes, {"op": "set_settings", "id": item, "values": {key: "3"}})


def test_group_and_ungroup() -> None:
    doc, meshes = _doc()
    applied = _apply(doc, meshes, {"op": "group", "ids": ["o1", "o2"], "name": "Set"})
    out = applied.document
    assert set(out.groups) == {"g2"}
    assert out.groups["g2"].objects == ["o1", "o2"]
    assert out.objects["o2"].group == "g2"
    applied = apply_ops(out, OPS.validate_python([{"op": "ungroup", "id": "g2"}]), meshes=meshes)
    assert applied.document.groups == {}
    assert applied.document.objects["o1"].group is None


def test_reorder_names_each_object_once() -> None:
    doc, meshes = _doc()
    applied = _apply(doc, meshes, {"op": "reorder", "plate": "pl1", "objects": ["o2", "o1"]})
    assert applied.document.plates[0].objects == ["o2", "o1"]
    with pytest.raises(PlateOpError, match="each object of plate pl1 once"):
        _apply(doc, meshes, {"op": "reorder", "plate": "pl1", "objects": ["o2"]})


def test_arrange_keeps_the_pinned_object_and_packs_the_rest_clear_of_it() -> None:
    doc, meshes = _doc()
    applied = _apply(
        doc,
        meshes,
        {"op": "to_plate", "ids": ["o3"], "plate": "pl1"},
        {"op": "arrange", "plate": "pl1", "pinned": ["o2"]},
    )
    assert applied.document.objects["o2"].transform == doc.objects["o2"].transform
    boxes = {o: _bounds(applied, meshes, o) for o in ("o1", "o2", "o3")}
    for low, high in boxes.values():
        assert low[0] >= 0 and low[1] >= 0 and high[0] <= 256 and high[1] <= 256
    names = sorted(boxes)
    for i, a in enumerate(names):
        for b in names[i + 1 :]:
            (alow, ahigh), (blow, bhigh) = boxes[a], boxes[b]
            apart = (
                alow[0] >= bhigh[0] + 5 - 1e-6
                or blow[0] >= ahigh[0] + 5 - 1e-6
                or alow[1] >= bhigh[1] + 5 - 1e-6
                or blow[1] >= ahigh[1] + 5 - 1e-6
            )
            assert apart, (a, b)


def test_a_spot_beside_a_box_left_of_the_area_stays_in_the_area() -> None:
    area = Rect(25, 25, 200, 200)
    taken = [(0.0, 0.0, 10.0, 10.0)]
    assert _bottom_left(20, 20, area, taken) == (25, 25)


def test_arrange_that_does_not_fit_is_refused() -> None:
    doc, meshes = _doc()
    small = PlateGeometry(
        model=None, size=(20, 20), usable=Rect(0, 0, 20, 20), exclusions=(), extruders=1, height=50
    )
    with pytest.raises(PlateOpError, match="does not fit"):
        apply_ops(
            doc,
            OPS.validate_python([{"op": "arrange", "plate": "pl1"}]),
            meshes=meshes,
            plate=small,
        )


def test_an_unknown_id_names_the_operation() -> None:
    doc, meshes = _doc()
    with pytest.raises(PlateOpError, match="operation 1: no object 'o9'"):
        _apply(
            doc,
            meshes,
            {"op": "drop_to_bed", "ids": ["o1"]},
            {"op": "move", "ids": ["o9"], "delta": [0, 0, 0]},
        )


def test_duplicates_stop_at_the_object_bound() -> None:
    doc, meshes = _doc()
    many: list[dict[str, object]] = [{"op": "duplicate", "id": "o3", "count": 100}] * 3
    with pytest.raises(PlateOpError, match=r"operation 1: .*at most 200 objects"):
        _apply(doc, meshes, *many)


@pytest.mark.parametrize(
    ("op", "bound", "refusal"),
    [
        ("split_to_parts", (200, 3), "at most 3 parts"),
        ("split_to_objects", (3, 2000), "at most 3 objects"),
    ],
)
def test_a_split_into_too_many_shells_writes_no_blob(
    op: str, bound: tuple[int, int], refusal: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    def no_blob(*_: object) -> None:
        raise AssertionError("a refused split wrote a blob")

    monkeypatch.setattr(plate_ops._Editor, "_keep", no_blob)
    meshes: dict[str, bytes] = {}
    pieces = [_box((1, 1, 1)).apply_translation((3 * i, 0, 0)) for i in range(5)]
    pointer = _pointer(cast(trimesh.Trimesh, trimesh.util.concatenate(pieces)), meshes)
    doc = PlateDocument(
        plates=[DocPlate(id="pl1", objects=["o1"])],
        objects={"o1": DocObject(id="o1", name="Dots", transform=_at(0, 0), parts=["o1.p1"])},
        parts={"o1.p1": DocPart(id="o1.p1", name="Dots", mesh=pointer)},
    )
    with pytest.raises(PlateOpError, match=refusal):
        apply_ops(
            doc,
            OPS.validate_python([{"op": op, "id": "o1"}]),
            meshes=meshes,
            max_objects=bound[0],
            max_parts=bound[1],
        )


def test_a_list_past_the_bound_is_refused() -> None:
    doc, meshes = _doc()
    ops: list[dict[str, object]] = [{"op": "drop_to_bed", "ids": ["o1"]}] * 1001
    with pytest.raises(PlateOpError, match="at most 1000 operations") as refused:
        _apply(doc, meshes, *ops)
    assert refused.value.index == plate_ops.MAX_OPS


def test_settings_keep_tabs_and_line_breaks() -> None:
    doc, meshes = _doc()
    applied = _apply(
        doc, meshes, {"op": "set_settings", "id": "o1", "values": {"note": "a\tb\r\nc"}}
    )
    assert applied.document.objects["o1"].settings == {"note": "a\tb\r\nc"}


def test_no_object_id_is_given_past_nine_digits() -> None:
    doc, meshes = _doc()
    last = f"o{plate_ops.MAX_ID_NUMBER}"
    part = doc.parts.pop("o3.p1").model_copy(update={"id": f"{last}.p1"})
    obj = doc.objects.pop("o3").model_copy(update={"id": last, "parts": [part.id]})
    doc.parts[part.id] = part
    doc.objects[last] = obj
    doc.plates[1].objects = [last]
    with pytest.raises(PlateOpError, match="operation 0: no o id is left"):
        _apply(doc, meshes, {"op": "duplicate", "id": "o1"})


def test_a_copy_of_an_object_whose_group_is_gone_joins_no_group() -> None:
    doc, meshes = _doc()
    doc.groups.clear()
    applied = _apply(doc, meshes, {"op": "duplicate", "id": "o2"})
    assert applied.document.groups == {}
    assert applied.document.objects["o4"].group == "g1"


@pytest.mark.parametrize(
    "op",
    [
        {"op": "move", "ids": [], "delta": [0, 0, 0]},
        {"op": "move", "ids": ["o1"], "delta": [float("nan"), 0, 0]},
        {"op": "scale", "ids": ["o1"], "factors": [0, 1, 1]},
        {"op": "duplicate", "id": "o1", "count": 101},
        {"op": "to_plate", "ids": ["o1"], "plate": "plate-2"},
        {"op": "spin", "ids": ["o1"]},
        {"op": "group", "ids": ["o1", "o1"]},
        {"op": "merge", "ids": ["o1", "o1"]},
        {"op": "reorder", "plate": "pl1", "objects": ["o1", "o1"]},
        {"op": "arrange", "plate": "pl1", "pinned": ["o1", "o1"]},
        {"op": "set_settings", "id": "o1", "values": {"wall_loops": "4\x01"}},
        {"op": "set_settings", "id": "o1", "values": {"wall\x0bloops": "4"}},
        {"op": "set_settings", "id": "o1", "values": {"wall_loops": "\ufffe"}},
        {"op": "clear_settings", "id": "o1", "keys": ["wall\x00loops"]},
        {"op": "group", "ids": ["o1", "o2"], "name": "Set\x1f"},
    ],
)
def test_a_malformed_operation_does_not_validate(op: dict[str, object]) -> None:
    with pytest.raises(ValidationError):
        OPS.validate_python([op])


def test_an_edited_document_writes_and_reads_back() -> None:
    meshes: dict[str, bytes] = {}
    doc = _two_shells(meshes)
    applied = _apply(
        doc,
        meshes,
        {"op": "split_to_objects", "id": "o1"},
        {"op": "rotate", "ids": ["o3"], "axis": "z", "degrees": 45},
        {"op": "set_settings", "id": "o4", "values": {"wall_loops": "3"}},
    )
    out = io.BytesIO()
    write_3mf(applied.document, out, meshes={**meshes, **applied.meshes})
    read = read_document(out.getvalue()).document
    assert set(read.objects) == set(applied.document.objects)
    assert read.plates[0].objects == applied.document.plates[0].objects
    assert read.objects["o4"].settings == {"wall_loops": "3"}
    assert read.objects["o3"].transform == pytest.approx(applied.document.objects["o3"].transform)


def _on_plate(applied: Applied, meshes: dict[str, bytes], object_id: str) -> np.ndarray:
    """The object's box in its plate's own coordinates."""
    plates = applied.document.plates
    index = next(i for i, p in enumerate(plates, start=1) if object_id in p.objects)
    return np.asarray(_bounds(applied, meshes, object_id) - _origin(index, len(plates)))


def test_arrange_packs_a_later_plate_on_its_own_bed() -> None:
    doc, meshes = _doc()
    applied = _apply(doc, meshes, {"op": "arrange", "plate": "pl2"})
    low, high = _on_plate(applied, meshes, "o3")
    area = DEFAULT_PLATE.usable
    assert low[0] >= area.min_x - 1e-6 and low[1] >= area.min_y - 1e-6
    assert high[0] <= area.max_x + 1e-6 and high[1] <= area.max_y + 1e-6
    # Still clear of plate 1's bed, where o1 and o2 are.
    assert _bounds(applied, meshes, "o3")[0][0] > DEFAULT_PLATE.size[0]


def test_to_plate_keeps_the_spot_on_the_plate_it_moves_to() -> None:
    doc, meshes = _doc()
    applied = _apply(doc, meshes, {"op": "to_plate", "ids": ["o3"], "plate": "pl1"})
    assert _on_plate(applied, meshes, "o3")[0][:2] == pytest.approx([120, 120])
    applied = _apply(doc, meshes, {"op": "to_plate", "ids": ["o2"], "plate": "pl3"})
    assert _on_plate(applied, meshes, "o2")[0][:2] == pytest.approx([140, 100])
    assert _on_plate(applied, meshes, "o3")[0][:2] == pytest.approx([120, 120])


def test_a_plate_whose_origin_moves_takes_its_objects() -> None:
    doc, meshes = _doc()
    # Three plates, then pl2 emptied and dropped: pl3 becomes the second plate.
    applied = _apply(
        doc,
        meshes,
        {"op": "to_plate", "ids": ["o2"], "plate": "pl3"},
        {"op": "delete", "ids": ["o3"]},
    )
    assert [p.id for p in applied.document.plates] == ["pl1", "pl3"]
    assert _on_plate(applied, meshes, "o2")[0][:2] == pytest.approx([140, 100])
    assert _on_plate(applied, meshes, "o1")[0][:2] == pytest.approx([100, 100])


def test_copies_on_a_later_plate_are_judged_on_its_bed() -> None:
    doc, meshes = _doc()
    applied = _apply(doc, meshes, {"op": "duplicate", "id": "o3", "count": 2})
    assert applied.off_plate == []
    applied = _apply(doc, meshes, {"op": "duplicate", "id": "o3", "count": 20})
    copies = [o for o in applied.document.objects if o not in doc.objects]
    past = [o for o in copies if _on_plate(applied, meshes, o)[1][0] > DEFAULT_PLATE.size[0]]
    assert past
    assert applied.off_plate == past


def test_rotate_about_a_point_on_a_later_plate() -> None:
    doc, meshes = _doc()
    applied = _apply(
        doc,
        meshes,
        {"op": "rotate", "ids": ["o3"], "axis": "z", "degrees": 180, "about": [120, 120, 0]},
    )
    low, high = _on_plate(applied, meshes, "o3")
    assert low == pytest.approx([116, 116, 0])
    assert high == pytest.approx([120, 120, 20])


def test_a_written_two_plate_document_reads_back_on_its_plates() -> None:
    doc, meshes = _doc()
    applied = _apply(
        doc,
        meshes,
        {"op": "duplicate", "id": "o3", "count": 1},
        {"op": "arrange", "plate": "pl2"},
    )
    out = io.BytesIO()
    write_3mf(applied.document, out, meshes={**meshes, **applied.meshes})
    read = read_document(out.getvalue()).document
    assert [p.objects for p in read.plates] == [p.objects for p in applied.document.plates]
    back = Applied(read)
    area = DEFAULT_PLATE.usable
    for object_id in read.plates[1].objects:
        low, high = _on_plate(back, meshes, object_id)
        assert low[0] >= area.min_x - 1e-6 and low[1] >= area.min_y - 1e-6
        assert high[0] <= area.max_x + 1e-6 and high[1] <= area.max_y + 1e-6
    for object_id in read.plates[0].objects:
        assert _bounds(back, meshes, object_id)[1][0] <= DEFAULT_PLATE.size[0]
