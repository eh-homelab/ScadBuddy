"""Edits of a plate document as a list of operations (#6276; spec
``docs/superpowers/specs/2026-11-14-web-bambu-studio-design.md`` §4.3, §6.1).

The browser applies each operation at once for display and keeps the list; a save sends
the list, and :func:`apply_ops` replays it on the source's document. The source is never
changed: the result is a new document, and the mesh blobs a split writes.

Ids follow §6.1: an object or part an operation keeps keeps its id; a new object
(``duplicate``, ``split_to_objects``, ``merge``) or a new part (``split_to_parts``, and
each part a ``merge`` moves) gets a new one, numbered past the highest id in use, so an
id the person deleted earlier in the list is never given again.

Transforms are the document's (`render/plate_document.py` ``Matrix34``). ``rotate``,
``scale`` and ``lay_on_face`` put the object back on the bed after they turn it, as Bambu
Studio does after each of its gizmos (``ModelObject::ensure_on_bed``); ``move`` keeps the
height it is given, and ``drop_to_bed`` puts an object's lowest point at z 0.

A transform places its object in the project's coordinates, where plate N sits at
`render/bambu3mf.py` ``plate_origin`` (N, the plate count, ``plate``). What names a place
on a plate works in that plate's own coordinates: ``arrange`` packs, the bed check of
``duplicate``'s copies reads, and ``rotate``'s ``about`` is given there. An operation keeps
each object where it sits on its own plate: ``to_plate`` puts the object at the same spot on
the plate it moves to, and when the plate list changes (a plate made or dropped), every plate
whose origin moved takes its objects with it.
"""

from __future__ import annotations

import math
import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from typing import Annotated, Literal, cast

import numpy as np
import trimesh
from pydantic import AfterValidator, BaseModel, Field

from scadbuddy.core.config import DEFAULT_READ_MAX_OBJECTS
from scadbuddy.render.bambu3mf import plate_origin
from scadbuddy.render.plate import DEFAULT_PLATE, PlateGeometry, Rect
from scadbuddy.render.plate_document import (
    _OBJECT_FIELDS,
    _PART_FIELDS,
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
    read_mesh,
)

#: Space ``duplicate`` and ``arrange`` leave between objects, mm (``workflows/packing.py``
#: ``GAP_MM``, which this module does not import: that one loads Temporal's sandbox).
GAP_MM = 5.0
#: The most copies one ``duplicate`` makes.
MAX_COPIES = 100
#: The most operations one list holds.
MAX_OPS = 1000
#: The largest number ``plate_document``'s id patterns take: nine digits.
MAX_ID_NUMBER = 999_999_999
#: The most objects and parts an edited document may hold, or the source's count when it
#: holds more. The objects' bound is the default read budget's (`core/config.py`
#: ``DEFAULT_READ_MAX_OBJECTS``), so the written file reads back within it.
MAX_OBJECTS = DEFAULT_READ_MAX_OBJECTS
MAX_PARTS = 2000
#: The most plates an edited document may hold, or the source's count when it holds more:
#: Bambu Studio's own limit, ``MAX_PLATE_COUNT`` in
#: [`PartPlate.hpp`](https://github.com/bambulab/BambuStudio/blob/v02.09.02.62/src/slic3r/GUI/PartPlate.hpp#L36).
MAX_PLATES = 36

Vector = tuple[float, float, float]
Finite = Annotated[float, Field(allow_inf_nan=False)]
FiniteVector = tuple[Finite, Finite, Finite]
Positive = Annotated[float, Field(gt=0, allow_inf_nan=False)]


def _distinct(ids: list[str]) -> list[str]:
    if len(set(ids)) != len(ids):
        raise ValueError("an id is named twice")
    return ids


Ids = Annotated[list[str], Field(min_length=1), AfterValidator(_distinct)]


def _xml_text(text: str) -> str:
    """Refuses a character that XML 1.0 cannot hold: the 3MF writer quotes a value, but
    quoting does not make such a character legal."""
    for char in text:
        code = ord(char)
        if (
            (code < 0x20 and char not in "\t\n\r")
            or 0xD800 <= code <= 0xDFFF
            or code in (0xFFFE, 0xFFFF)
        ):
            raise ValueError(f"U+{code:04X} cannot be written into a 3MF")
    return text


XmlText = Annotated[str, AfterValidator(_xml_text)]


class Move(BaseModel):
    op: Literal["move"]
    ids: Ids
    delta: FiniteVector


class Rotate(BaseModel):
    """A turn of ``degrees`` about the world ``axis``, through ``about`` (in the
    coordinates of each object's plate), or through each object's own box centre when
    ``about`` is not given."""

    op: Literal["rotate"]
    ids: Ids
    axis: Literal["x", "y", "z"]
    degrees: Finite
    about: FiniteVector | None = None


class Scale(BaseModel):
    """Each object scaled by ``factors`` along the world axes, about its box centre."""

    op: Literal["scale"]
    ids: Ids
    factors: tuple[Positive, Positive, Positive]


class LayOnFace(BaseModel):
    """The object turned so the face whose outward normal is ``face_normal`` (world
    axes, as the viewer picked it) rests on the bed."""

    op: Literal["lay_on_face"]
    id: str
    face_normal: FiniteVector


class DropToBed(BaseModel):
    op: Literal["drop_to_bed"]
    ids: Ids


class ToPlate(BaseModel):
    """The objects moved to ``plate``, after its own objects. A plate id the document
    does not have makes that plate, last."""

    op: Literal["to_plate"]
    ids: Ids
    plate: Annotated[str, Field(pattern=r"^pl[1-9]\d{0,8}$")]


class Delete(BaseModel):
    """Objects and parts. An object left with no part goes too."""

    op: Literal["delete"]
    ids: Ids


class Duplicate(BaseModel):
    op: Literal["duplicate"]
    id: str
    count: Annotated[int, Field(ge=1, le=MAX_COPIES)] = 1


class SplitToObjects(BaseModel):
    """Each connected shell of the object's parts becomes an object of its own."""

    op: Literal["split_to_objects"]
    id: str


class SplitToParts(BaseModel):
    """Each connected shell of the object's parts becomes a part of its own."""

    op: Literal["split_to_parts"]
    id: str


class Merge(BaseModel):
    """The objects become one object of their parts, where the first one is."""

    op: Literal["merge"]
    ids: Annotated[list[str], Field(min_length=2), AfterValidator(_distinct)]


class SetFilament(BaseModel):
    op: Literal["set_filament"]
    part: str
    slot: Annotated[int, Field(ge=1)]


class SetSettings(BaseModel):
    """Any slicer key on an object or a part (spec §7.3). The document's own fields
    (``plate_document._OBJECT_FIELDS``, ``_PART_FIELDS``: the name, the slot, the id, the
    group and the part's placement), which the writer states itself, are refused."""

    op: Literal["set_settings"]
    id: str
    values: dict[XmlText, XmlText]


class ClearSettings(BaseModel):
    op: Literal["clear_settings"]
    id: str
    keys: Annotated[list[XmlText], Field(min_length=1), AfterValidator(_distinct)]


class Group(BaseModel):
    """Objects into an assembly (Bambu Studio's ``ASSEMBLE_TAG``)."""

    op: Literal["group"]
    ids: Ids
    name: XmlText | None = None


class Ungroup(BaseModel):
    op: Literal["ungroup"]
    id: str


class Reorder(BaseModel):
    """The plate's print order: every object of the plate, once."""

    op: Literal["reorder"]
    plate: str
    objects: Ids


class Arrange(BaseModel):
    """The plate's objects packed again inside the plate's usable area, round the
    ``pinned`` ones, which stay where they are."""

    op: Literal["arrange"]
    plate: str
    pinned: Annotated[list[str], AfterValidator(_distinct)] = Field(default_factory=list)


PlateOp = Annotated[
    Move
    | Rotate
    | Scale
    | LayOnFace
    | DropToBed
    | ToPlate
    | Delete
    | Duplicate
    | SplitToObjects
    | SplitToParts
    | Merge
    | SetFilament
    | SetSettings
    | ClearSettings
    | Group
    | Ungroup
    | Reorder
    | Arrange,
    Field(discriminator="op"),
]


class PlateOpError(ValueError):
    """An operation that cannot apply to the document as the list has left it.
    ``index`` is its place in the list; for a list past :data:`MAX_OPS` it is
    :data:`MAX_OPS`, the place of the first operation past the cap."""

    def __init__(self, index: int, message: str) -> None:
        super().__init__(f"operation {index}: {message}")
        self.index = index


@dataclass(frozen=True)
class Applied:
    """The edited document, the mesh blobs the edits wrote that it still names, by pointer
    name, and the objects a ``duplicate`` placed that lie past the plate's bed."""

    document: PlateDocument
    meshes: dict[str, bytes] = field(default_factory=dict)
    off_plate: list[str] = field(default_factory=list)


def apply_ops(
    doc: PlateDocument,
    ops: Sequence[PlateOp],
    *,
    meshes: Mapping[str, bytes],
    plate: PlateGeometry = DEFAULT_PLATE,
    max_objects: int = MAX_OBJECTS,
    max_parts: int = MAX_PARTS,
    max_plates: int = MAX_PLATES,
) -> Applied:
    """``ops`` applied in order to a copy of ``doc``. ``meshes`` holds the bytes of every
    mesh ``doc`` names; ``plate`` is the printer's plate, which ``arrange`` packs on.
    Raises :class:`PlateOpError` for the first operation that cannot apply, and for a
    list past :data:`MAX_OPS` or an edit that grows the document past :data:`MAX_OBJECTS`,
    :data:`MAX_PARTS` or :data:`MAX_PLATES` (``max_objects``, ``max_parts``,
    ``max_plates``), or past the source's own counts when it holds more."""
    if len(ops) > MAX_OPS:
        raise PlateOpError(MAX_OPS, f"a list holds at most {MAX_OPS} operations")
    editor = _Editor(doc.model_copy(deep=True), meshes, plate)
    editor.max_objects = max(max_objects, len(doc.objects))
    editor.max_parts = max(max_parts, len(doc.parts))
    editor.max_plates = max(max_plates, len(doc.plates))
    for index, op in enumerate(ops):
        try:
            editor.apply(op)
        except _RefusedError as refused:
            raise PlateOpError(index, str(refused)) from None
    named = {part.mesh.name for part in editor.doc.parts.values()}
    meshes = {name: data for name, data in editor.written.items() if name in named}
    return Applied(editor.doc, meshes, editor.past_the_bed())


class _RefusedError(Exception):
    pass


def matrix44(values: Sequence[float]) -> np.ndarray:
    """A document transform as a 4x4 for column vectors (the inverse of ``_matrix34``)."""
    out = np.eye(4)
    out[:3, :3] = np.asarray(values[:9], dtype=float).reshape(3, 3).T
    out[:3, 3] = values[9:12]
    return out


def _translation(offset: Sequence[float] | np.ndarray) -> np.ndarray:
    out = np.eye(4)
    out[:3, 3] = offset
    return out


def _turn(axis: Sequence[float] | np.ndarray, degrees: float) -> np.ndarray:
    return np.asarray(
        trimesh.transformations.rotation_matrix(math.radians(degrees), axis), dtype=float
    )


_AXES: dict[str, Vector] = {"x": (1.0, 0.0, 0.0), "y": (0.0, 1.0, 0.0), "z": (0.0, 0.0, 1.0)}


class _Editor:
    def __init__(
        self, doc: PlateDocument, meshes: Mapping[str, bytes], plate: PlateGeometry
    ) -> None:
        self.doc = doc
        self.source = meshes
        self.plate = plate
        self.written: dict[str, bytes] = {}
        #: The copies ``duplicate`` made, checked against the bed once every edit applied.
        self.copies: list[str] = []
        #: Every id the document held or an edit gave, so none is given twice.
        self._given: set[str] = {*doc.objects, *doc.parts, *doc.groups}
        self.max_objects = MAX_OBJECTS
        self.max_parts = MAX_PARTS
        self.max_plates = MAX_PLATES
        self._read: dict[str, tuple[trimesh.Trimesh, tuple[str, ...] | None]] = {}
        #: An object an edit made, by the id of the object it stands where, for one ``apply``.
        self._made_from: dict[str, str] = {}

    # -- lookups

    def _object(self, object_id: str) -> DocObject:
        found = self.doc.objects.get(object_id)
        if found is None:
            raise _RefusedError(f"no object {object_id!r}")
        return found

    def _plate(self, plate_id: str) -> DocPlate:
        for plate in self.doc.plates:
            if plate.id == plate_id:
                return plate
        raise _RefusedError(f"no plate {plate_id!r}")

    def _plate_of(self, object_id: str) -> DocPlate:
        return next(p for p in self.doc.plates if object_id in p.objects)

    def _origins(self) -> dict[str, np.ndarray]:
        """Each plate's origin in the project's coordinates, by plate id."""
        count = len(self.doc.plates)
        return {
            p.id: np.array([*plate_origin(index, count, self.plate), 0.0])
            for index, p in enumerate(self.doc.plates, start=1)
        }

    def _origin_of(self, object_id: str) -> np.ndarray:
        return self._origins()[self._plate_of(object_id).id]

    def _placements(self) -> dict[str, np.ndarray]:
        """The origin of each object's plate, by object id."""
        origins = self._origins()
        return {o: origins[p.id] for p in self.doc.plates for o in p.objects}

    def _owner(self, part_id: str) -> DocObject:
        if part_id not in self.doc.parts:
            raise _RefusedError(f"no part {part_id!r}")
        return next(o for o in self.doc.objects.values() if part_id in o.parts)

    def _mesh(self, name: str) -> tuple[trimesh.Trimesh, tuple[str, ...] | None]:
        if name not in self._read:
            data = self.written.get(name, self.source.get(name))
            if data is None:
                raise _RefusedError(f"mesh {name} is not there")
            self._read[name] = read_mesh(data)
        return self._read[name]

    def _points(self, obj: DocObject) -> np.ndarray:
        """Every vertex of the object's parts, in the project's coordinates."""
        placed = matrix44(obj.transform)
        found = []
        for part_id in obj.parts:
            part = self.doc.parts[part_id]
            mesh, _ = self._mesh(part.mesh.name)
            whole = placed @ matrix44(part.transform)
            found.append(trimesh.transform_points(mesh.vertices, whole))
        return np.concatenate(found) if found else np.zeros((0, 3))

    def _bounds(self, obj: DocObject) -> np.ndarray:
        points = self._points(obj)
        if not len(points):
            raise _RefusedError(f"object {obj.id} has no vertices")
        return np.array([points.min(axis=0), points.max(axis=0)])

    def past_the_bed(self) -> list[str]:
        """The copies still in the document whose box leaves the plate's bed."""
        width, depth = self.plate.size
        found = []
        for object_id in self.copies:
            obj = self.doc.objects.get(object_id)
            if obj is None:
                continue
            origin = self._origin_of(object_id)
            low, high = self._bounds(obj) - origin
            if low[0] < 0 or low[1] < 0 or high[0] > width or high[1] > depth:
                found.append(object_id)
        return found

    def _give(self, prefix: str) -> str:
        pattern = re.compile(re.escape(prefix) + r"(\d+)")
        numbers = [int(m.group(1)) for given in self._given if (m := pattern.fullmatch(given))]
        number = max(numbers, default=0) + 1
        if number > MAX_ID_NUMBER:
            raise _RefusedError(f"no {prefix} id is left past {prefix}{MAX_ID_NUMBER}")
        found = f"{prefix}{number}"
        self._given.add(found)
        return found

    def _next_object_id(self) -> str:
        return self._give("o")

    def _next_part_id(self, object_id: str) -> str:
        return self._give(f"{object_id}.p")

    def _keep(self, mesh: trimesh.Trimesh, paint: tuple[str, ...] | None) -> BlobPointer:
        data = mesh_blob(mesh, paint)
        name = mesh_name(data)
        if name not in self.source:
            self.written[name] = data
        return BlobPointer(name=name, mediaType=MESH_MEDIA_TYPE)

    # -- edits

    def apply(self, op: PlateOp) -> None:
        before = self._placements()
        self._made_from = {}
        handler = getattr(self, f"_{op.op}")
        handler(op)
        # An object on another plate than before, or on a plate whose origin moved, keeps
        # its spot on its plate. An object the operation made was placed by it, at the
        # origin of the object it stands where (``_made_from``), if any.
        for object_id, origin in self._placements().items():
            earlier = before.get(object_id)
            if earlier is None:
                source = self._made_from.get(object_id)
                earlier = before.get(source) if source is not None else None
            if earlier is not None and not np.allclose(origin, earlier):
                shift = origin - earlier
                self._transform(self.doc.objects[object_id], _translation(shift))

    def _transform(self, obj: DocObject, matrix: np.ndarray) -> None:
        obj.transform = _matrix34(matrix @ matrix44(obj.transform))

    def _move(self, op: Move) -> None:
        for object_id in op.ids:
            self._transform(self._object(object_id), _translation(op.delta))

    def _about(self, obj: DocObject, point: Sequence[float] | None) -> np.ndarray:
        if point is not None:
            return np.asarray(point, dtype=float)
        low, high = self._bounds(obj)
        return np.asarray((low + high) / 2)

    def _turned(self, obj: DocObject, matrix: np.ndarray, point: Sequence[float] | None) -> None:
        centre = self._about(obj, point)
        self._transform(obj, _translation(centre) @ matrix @ _translation(-centre))
        self._drop(obj)

    def _rotate(self, op: Rotate) -> None:
        for object_id in op.ids:
            obj = self._object(object_id)
            about = None
            if op.about is not None:
                about = list(np.asarray(op.about, dtype=float) + self._origin_of(object_id))
            self._turned(obj, _turn(_AXES[op.axis], op.degrees), about)

    def _scale(self, op: Scale) -> None:
        for object_id in op.ids:
            obj = self._object(object_id)
            self._turned(obj, np.diag([*op.factors, 1.0]), None)

    def _lay_on_face(self, op: LayOnFace) -> None:
        obj = self._object(op.id)
        normal = np.asarray(op.face_normal, dtype=float)
        length = float(np.linalg.norm(normal))
        if length < 1e-9:
            raise _RefusedError("face_normal has no direction")
        down = np.array([0.0, 0.0, -1.0])
        normal = normal / length
        axis = np.cross(normal, down)
        sine = float(np.linalg.norm(axis))
        cosine = float(np.dot(normal, down))
        if sine < 1e-9:
            # Already down, or straight up: a half turn about any level axis.
            matrix = np.eye(4) if cosine > 0 else _turn((1.0, 0.0, 0.0), 180.0)
        else:
            matrix = _turn(axis / sine, math.degrees(math.atan2(sine, cosine)))
        self._turned(obj, matrix, None)

    def _drop(self, obj: DocObject) -> None:
        low, _ = self._bounds(obj)
        if abs(low[2]) > 1e-9:
            self._transform(obj, _translation((0.0, 0.0, -float(low[2]))))

    def _drop_to_bed(self, op: DropToBed) -> None:
        for object_id in op.ids:
            self._drop(self._object(object_id))

    def _to_plate(self, op: ToPlate) -> None:
        """An object already on ``op.plate`` stays where it is in that plate's print
        order."""
        for object_id in op.ids:
            self._object(object_id)
        target = next((p for p in self.doc.plates if p.id == op.plate), None)
        if target is None:
            if len(self.doc.plates) >= self.max_plates:
                raise _RefusedError(f"a plate document holds at most {self.max_plates} plates")
            target = DocPlate(id=op.plate)
            self.doc.plates.append(target)
        for object_id in op.ids:
            if object_id in target.objects:
                continue
            self._plate_of(object_id).objects.remove(object_id)
            target.objects.append(object_id)
        self._prune()

    def _remove_object(self, object_id: str) -> None:
        obj = self.doc.objects.pop(object_id)
        for part_id in obj.parts:
            del self.doc.parts[part_id]
        self._plate_of_removed(object_id)
        if obj.group is not None and obj.group in self.doc.groups:
            self.doc.groups[obj.group].objects.remove(object_id)

    def _plate_of_removed(self, object_id: str) -> None:
        for plate in self.doc.plates:
            if object_id in plate.objects:
                plate.objects.remove(object_id)

    def _prune(self) -> None:
        """No empty plate and no empty group: the writer refuses an empty plate."""
        self.doc.plates = [p for p in self.doc.plates if p.objects]
        self.doc.groups = {k: g for k, g in self.doc.groups.items() if g.objects}

    def _delete(self, op: Delete) -> None:
        held = set(self.doc.objects) | set(self.doc.parts)
        for item in op.ids:
            if item in held and item not in self.doc.objects and item not in self.doc.parts:
                continue  # it went with an object named before it
            if item in self.doc.objects:
                self._remove_object(item)
            elif item in self.doc.parts:
                owner = self._owner(item)
                owner.parts.remove(item)
                del self.doc.parts[item]
                if not owner.parts:
                    self._remove_object(owner.id)
            else:
                raise _RefusedError(f"no object or part {item!r}")
        if not self.doc.objects:
            raise _RefusedError("a plate document keeps at least one object")
        self._prune()

    def _room(self, objects: int, parts: int) -> None:
        """Refuse an edit that would add ``objects`` and ``parts`` past the bounds."""
        if len(self.doc.objects) + objects > self.max_objects:
            raise _RefusedError(f"a plate document holds at most {self.max_objects} objects")
        if len(self.doc.parts) + parts > self.max_parts:
            raise _RefusedError(f"a plate document holds at most {self.max_parts} parts")

    def _copy_object(self, obj: DocObject, new_id: str, parts: Sequence[DocPart]) -> DocObject:
        self._room(1, len(parts))
        part_ids: list[str] = []
        for part in parts:
            part_id = self._next_part_id(new_id)
            self.doc.parts[part_id] = part.model_copy(deep=True, update={"id": part_id})
            part_ids.append(part_id)
        copy = obj.model_copy(deep=True, update={"id": new_id, "parts": part_ids})
        self.doc.objects[new_id] = copy
        return copy

    def _duplicate(self, op: Duplicate) -> None:
        obj = self._object(op.id)
        plate = self._plate_of(op.id)
        low, high = self._bounds(obj)
        step = float(high[0] - low[0]) + GAP_MM
        after = plate.objects.index(op.id) + 1
        parts = [self.doc.parts[part_id] for part_id in obj.parts]
        for number in range(1, op.count + 1):
            copy = self._copy_object(obj, self._next_object_id(), parts)
            self._transform(copy, _translation((step * number, 0.0, 0.0)))
            plate.objects.insert(after, copy.id)
            self.copies.append(copy.id)
            after += 1
            if copy.group is not None and copy.group in self.doc.groups:
                self.doc.groups[copy.group].objects.append(copy.id)

    def _shell_faces(self, part: DocPart) -> list[np.ndarray]:
        """The face indices of each connected shell of the part's mesh, in face order."""
        mesh, _ = self._mesh(part.mesh.name)
        joined = mesh.copy()
        joined.merge_vertices()
        groups = trimesh.graph.connected_components(
            joined.face_adjacency, nodes=np.arange(len(joined.faces))
        )
        return [np.sort(faces) for faces in sorted(groups, key=lambda each: int(np.min(each)))]

    def _shell_pointer(self, part: DocPart, faces: np.ndarray) -> BlobPointer:
        """The mesh blob of one shell of the part, with its faces' painting."""
        mesh, paint = self._mesh(part.mesh.name)
        piece = cast(trimesh.Trimesh, mesh.submesh([faces], append=True, repair=False))
        return self._keep(piece, tuple(paint[i] for i in faces) if paint else None)

    def _split_parts(
        self, obj: DocObject, *, to_objects: bool
    ) -> list[tuple[DocPart, list[BlobPointer]]]:
        """Each model part of ``obj`` and the pointers of its shells. A part that is not
        a model part (a modifier, a negative part, a blocker or enforcer) is refused:
        which shell it would go with is not known. Every part's shells are counted, and
        the split refused past the bounds, before any blob is written."""
        found: list[tuple[DocPart, list[np.ndarray]]] = []
        for part_id in obj.parts:
            part = self.doc.parts[part_id]
            if part.volume_type != "part":
                raise _RefusedError(
                    f"object {obj.id} has a {part.volume_type} part ({part_id});"
                    " delete it before the split"
                )
            found.append((part, self._shell_faces(part)))
        shells = sum(len(groups) for _, groups in found)
        # The split replaces the object (to objects) or its parts with one per shell.
        self._room(shells - 1 if to_objects else 0, shells - len(found))
        return [
            (
                part,
                [part.mesh]
                if len(groups) == 1
                else [self._shell_pointer(part, faces) for faces in groups],
            )
            for part, groups in found
        ]

    def _split_to_objects(self, op: SplitToObjects) -> None:
        obj = self._object(op.id)
        split = self._split_parts(obj, to_objects=True)
        if sum(len(pointers) for _, pointers in split) < 2:
            raise _RefusedError(f"object {op.id} is one shell: there is nothing to split")
        plate = self._plate_of(op.id)
        at = plate.objects.index(op.id)
        self._remove_object(op.id)
        number = 0
        new_ids: list[str] = []
        for part, pointers in split:
            for pointer in pointers:
                number += 1
                piece = part.model_copy(deep=True, update={"mesh": pointer})
                new_id = self._next_object_id()
                name = f"{obj.name} ({number})"
                self._copy_object(
                    obj.model_copy(update={"name": name, "group": None}), new_id, [piece]
                )
                new_ids.append(new_id)
        plate.objects[at:at] = new_ids
        self._prune()

    def _split_to_parts(self, op: SplitToParts) -> None:
        obj = self._object(op.id)
        split = self._split_parts(obj, to_objects=False)
        if all(len(pointers) == 1 for _, pointers in split):
            raise _RefusedError(f"object {op.id} has no part of more than one shell")
        part_ids: list[str] = []
        for part, pointers in split:
            if len(pointers) == 1:
                part_ids.append(part.id)
                continue
            del self.doc.parts[part.id]
            for number, pointer in enumerate(pointers, start=1):
                part_id = self._next_part_id(obj.id)
                self.doc.parts[part_id] = part.model_copy(
                    deep=True,
                    update={"id": part_id, "mesh": pointer, "name": f"{part.name} ({number})"},
                )
                part_ids.append(part_id)
        obj.parts = part_ids

    def _merge(self, op: Merge) -> None:
        """The merged object is a copy of the first one named: it keeps that object's
        name and object-level settings, and the other objects' own are dropped (each part
        keeps its settings)."""
        objects = [self._object(object_id) for object_id in op.ids]
        first = objects[0]
        plate = self._plate_of(first.id)
        merging = set(op.ids)
        # The merged object takes first's place in its plate's print order, among the
        # objects that stay.
        at = sum(1 for o in plate.objects[: plate.objects.index(first.id)] if o not in merging)
        placed = self._placements()
        base = matrix44(first.transform)
        inverse = np.linalg.inv(base)
        moved: list[DocPart] = []
        for obj in objects:
            # An object from another plate keeps its spot on its plate, on first's plate.
            onto = _translation(placed[first.id] - placed[obj.id])
            relative = inverse @ onto @ matrix44(obj.transform)
            for part_id in obj.parts:
                part = self.doc.parts[part_id]
                moved.append(
                    part.model_copy(
                        deep=True,
                        update={"transform": _matrix34(relative @ matrix44(part.transform))},
                    )
                )
        for obj in objects:
            self._remove_object(obj.id)
        new_id = self._next_object_id()
        self._copy_object(first.model_copy(update={"group": None}), new_id, moved)
        self._made_from[new_id] = first.id
        plate.objects.insert(at, new_id)
        self._prune()

    def _set_filament(self, op: SetFilament) -> None:
        self._owner(op.part)
        if op.slot > max(len(self.doc.filaments), 1):
            raise _RefusedError(
                f"slot {op.slot} is past the document's {len(self.doc.filaments)} filaments"
            )
        self.doc.parts[op.part].slot = op.slot

    def _settings_of(self, item: str) -> dict[str, str]:
        if item in self.doc.objects:
            return self.doc.objects[item].settings
        if item in self.doc.parts:
            return self.doc.parts[item].settings
        raise _RefusedError(f"no object or part {item!r}")

    def _set_settings(self, op: SetSettings) -> None:
        settings = self._settings_of(op.id)
        own = _OBJECT_FIELDS if op.id in self.doc.objects else _PART_FIELDS
        for key in op.values:
            if key in own:
                hint = "; set_filament sets a part's slot" if key == "extruder" else ""
                raise _RefusedError(f"{key!r} is the document's own field, not a setting{hint}")
        settings.update(op.values)

    def _clear_settings(self, op: ClearSettings) -> None:
        settings = self._settings_of(op.id)
        for key in op.keys:
            settings.pop(key, None)

    def _group(self, op: Group) -> None:
        objects = [self._object(object_id) for object_id in op.ids]
        group_id = self._give("g")
        for obj in objects:
            if obj.group is not None and obj.group in self.doc.groups:
                self.doc.groups[obj.group].objects.remove(obj.id)
            obj.group = group_id
        self.doc.groups[group_id] = DocGroup(id=group_id, name=op.name, objects=list(op.ids))
        self._prune()

    def _ungroup(self, op: Ungroup) -> None:
        group = self.doc.groups.pop(op.id, None)
        if group is None:
            raise _RefusedError(f"no group {op.id!r}")
        for object_id in group.objects:
            self.doc.objects[object_id].group = None

    def _reorder(self, op: Reorder) -> None:
        plate = self._plate(op.plate)
        if sorted(op.objects) != sorted(plate.objects):
            raise _RefusedError(f"reorder must name each object of plate {op.plate} once")
        plate.objects = list(op.objects)

    def _arrange(self, op: Arrange) -> None:
        plate = self._plate(op.plate)
        stray = [p for p in op.pinned if p not in plate.objects]
        if stray:
            raise _RefusedError(f"pinned objects {stray} are not on plate {op.plate}")
        area = self.plate.usable
        # Packed in the plate's own coordinates, where its usable area is.
        origin = self._origins()[plate.id]
        taken: list[tuple[float, float, float, float]] = []
        for object_id in op.pinned:
            low, high = self._bounds(self.doc.objects[object_id]) - origin
            taken.append((low[0], low[1], high[0], high[1]))
        movable = [o for o in plate.objects if o not in op.pinned]
        boxes = {o: self._bounds(self.doc.objects[o]) - origin for o in movable}

        def footprint(object_id: str) -> float:
            low, high = boxes[object_id]
            return float((high[0] - low[0]) * (high[1] - low[1]))

        for object_id in sorted(movable, key=lambda o: (-footprint(o), movable.index(o))):
            low, high = boxes[object_id]
            width, depth = float(high[0] - low[0]), float(high[1] - low[1])
            spot = _bottom_left(width, depth, area, taken)
            if spot is None:
                raise _RefusedError(
                    f"object {object_id} ({width:.0f} x {depth:.0f} mm) does not fit"
                    f" on plate {op.plate} round the others"
                )
            x, y = spot
            self._transform(
                self.doc.objects[object_id], _translation((x - low[0], y - low[1], 0.0))
            )
            taken.append((x, y, x + width, y + depth))


def _bottom_left(
    width: float,
    depth: float,
    area: Rect,
    taken: Sequence[tuple[float, float, float, float]],
) -> tuple[float, float] | None:
    """The lowest, then leftmost, corner inside ``area`` where a ``width`` x ``depth``
    box stays ``GAP_MM`` clear of every box in ``taken``."""
    min_x, min_y, max_x, max_y = area.min_x, area.min_y, area.max_x, area.max_y
    xs = sorted({min_x, *(box[2] + GAP_MM for box in taken)})
    ys = sorted({min_y, *(box[3] + GAP_MM for box in taken)})
    eps = 1e-6
    for y in ys:
        for x in xs:
            if x < min_x - eps or y < min_y - eps:
                continue
            if x + width > max_x + eps or y + depth > max_y + eps:
                continue
            clear = all(
                x >= box[2] + GAP_MM - eps
                or x + width + GAP_MM <= box[0] + eps
                or y >= box[3] + GAP_MM - eps
                or y + depth + GAP_MM <= box[1] + eps
                for box in taken
            )
            if clear:
                return x, y
    return None
