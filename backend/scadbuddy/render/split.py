from __future__ import annotations

import xml.etree.ElementTree as ET
import zipfile
from collections.abc import Sequence
from dataclasses import dataclass, replace
from pathlib import Path
from typing import cast

import numpy as np
import trimesh

from scadbuddy.render.paint import PaintCodeError, pieces, remap, states

CORE_NS = "http://schemas.microsoft.com/3dmanufacturing/core/2015/02"
MODEL_ENTRY = "3D/3dmodel.model"
DEFAULT_MATERIAL_NAME = "Default"
#: Bambu Studio's per-triangle painting attribute (`scadbuddy.render.paint`).
PAINT_ATTRIBUTE = "paint_color"

_CORE = f"{{{CORE_NS}}}"


class MaterialSplitError(ValueError):
    pass


@dataclass(frozen=True)
class Paint:
    """Bambu Studio's per-triangle painting of a part (#1965): each face's
    ``paint_color`` (`scadbuddy.render.paint`), ``""`` for a face left the part's own
    colour, and the colour each extruder number in them names (extruder ``n`` is
    ``colours[n - 1]``). The faces are the part's mesh's, in its order."""

    codes: tuple[str, ...]
    colours: tuple[str, ...]
    #: Each code places its colours by its face's corners in the reverse of the mesh's
    #: order (#4015): the part was mirrored, so its faces were turned to keep facing out,
    #: and a code cannot be turned with them (a two-side split cuts its triangle along a
    #: median, which a mirror moves to the other one). The 3MF writer stores such a part
    #: mirrored back with a mirroring component, as Bambu Studio keeps the mirror.
    reversed: bool = False

    def used(self) -> list[str]:
        """The colours the painting prints with, in extruder order."""
        found = sorted({state for code in set(self.codes) if code for state in states(code)})
        if found and found[-1] > len(self.colours):
            raise ValueError(f"the painting names extruder {found[-1]}, which has no colour")
        return list(dict.fromkeys(self.colours[state - 1] for state in found))

    def renumbered(self, colours: Sequence[str]) -> Paint:
        """The same painting with its extruder numbers indexing ``colours`` instead,
        each of the painting's colours found in it (`ValueError` if one is not)."""
        wanted = [colour.upper() for colour in colours]
        mapping: dict[int, int] = {}
        for state, colour in enumerate(self.colours, start=1):
            if colour.upper() in wanted:
                mapping[state] = wanted.index(colour.upper()) + 1
        missing = [c for c in self.used() if c.upper() not in wanted]
        if missing:
            raise ValueError(f"the painting's colour {missing[0]} is not one of the filaments")
        return Paint(
            tuple(remap(code, mapping) if code else "" for code in self.codes),
            tuple(wanted),
            self.reversed,
        )


@dataclass(frozen=True)
class ColourPart:
    material_index: int
    name: str
    colour: str
    mesh: trimesh.Trimesh
    #: Its faces' painting in other colours, when it is painted (#1965).
    paint: Paint | None = None
    #: A Bambu Studio negative part: a volume the slicer cuts out of its object, never
    #: printed. It travels with its object into an arranged file (written with
    #: ``subtype="negative_part"``) and counts for nothing a person sees: the box, the
    #: filaments, the preview, the covers and the mesh checks.
    negative: bool = False
    #: How opaque it draws in the preview and on the covers, 0 to 255 (owner,
    #: 2026-11-14): below 255 for a colour value given with an alpha
    #: (`colours.colour_alpha`), which OpenSCAD never sees. It prints as any part does.
    alpha: int = 255
    #: The file's filament slot it prints in, from 0, when the reader knows it: a file
    #: listing's held preview names it (#6710 §8.2, `glb.SLOT_EXTRA`), so the page
    #: recolours the mesh by the customer's pick for that slot.
    slot: int | None = None

    @property
    def watertight(self) -> bool:
        return bool(self.mesh.is_watertight)


def painted_pieces(parts: Sequence[ColourPart]) -> list[ColourPart]:
    """``parts`` as they print (#3956): each painted part split into one part per colour
    its faces print in, where Bambu Studio's painting puts each (`paint.pieces`), its own
    colour's first, every colour upper case. What a preview draws, whose colours are per
    mesh; one unpainted passes as it is (its colour already upper case, as every reader
    gives it through `normalise_colour`).

    Each distinct code is read once, as its leaves' barycentric corners, and applied to
    every face that carries it at once: a painting repeats codes across many faces."""
    out: list[ColourPart] = []
    for part in parts:
        if part.paint is None:
            out.append(part)
            continue
        faces = np.asarray(part.mesh.faces)
        if part.paint.reversed:
            faces = faces[:, ::-1]  # the corners in the codes' order
        vertices = np.asarray(part.mesh.vertices, dtype=np.float64)
        own = part.colour.upper()
        by_code: dict[str, list[int]] = {}
        for index, code in enumerate(part.paint.codes):
            by_code.setdefault(code, []).append(index)
        # Each colour's faces painted whole, as the part's own corners, and the pieces of
        # its split ones, as their own. Most faces are whole: a corner of theirs is not
        # written out once per face (#11650: 1.9 million faces, all painted, at most 315
        # of them split).
        by_colour: dict[str, tuple[list[np.ndarray], list[np.ndarray]]] = {own: ([], [])}
        for code, indices in by_code.items():
            chosen = faces[indices]
            leaves = pieces(code, np.eye(3))
            for weights, state in leaves:
                if state > len(part.paint.colours):
                    raise PaintCodeError(
                        f"the painting names extruder {state}, which has no colour"
                    )
                colour = own if state == 0 else part.paint.colours[state - 1].upper()
                whole, split = by_colour.setdefault(colour, ([], []))
                if len(leaves) == 1:
                    whole.append(chosen)
                else:
                    split.append(np.einsum("ij,njk->nik", weights, vertices[chosen]))
        for colour, (whole, split) in by_colour.items():
            if not whole and not split:
                continue
            kept, corners = np.unique(
                np.concatenate([*whole, np.empty((0, 3), dtype=faces.dtype)]), return_inverse=True
            )
            cut = np.concatenate([*split, np.empty((0, 3, 3))])
            triangles = np.concatenate(
                [
                    corners.reshape(-1, 3),
                    np.arange(len(kept), len(kept) + len(cut) * 3).reshape(-1, 3),
                ]
            )
            if part.paint.reversed:
                triangles = triangles[:, ::-1]  # facing out again, as the part's faces do
            mesh = trimesh.Trimesh(
                vertices=np.concatenate([vertices[kept], cut.reshape(-1, 3)]),
                faces=triangles,
                process=False,
            )
            # A split face's corners were written once per piece: shared again, so the
            # preview is shaded as an unpainted part's shared-vertex mesh is (smoothed
            # across its edges too).
            mesh.merge_vertices()
            name = part.name if colour == own else f"{part.name} ({colour})"
            # A painted colour is another filament: only the part's own keeps its alpha.
            alpha = part.alpha if colour == own else 255
            # Another colour is another slot: only the part's own keeps its slot.
            slot = part.slot if colour == own else None
            out.append(
                replace(
                    part, name=name, colour=colour, mesh=mesh, paint=None, alpha=alpha, slot=slot
                )
            )
    return out


def normalise_colour(displaycolor: str | None) -> str:
    if not displaycolor:
        return "#FFFFFF"
    return "#" + displaycolor.lstrip("#")[:6].upper()


def _materials(root: ET.Element) -> dict[tuple[str, int], tuple[str, str]]:
    materials: dict[tuple[str, int], tuple[str, str]] = {}
    for group in root.iter(f"{_CORE}basematerials"):
        group_id = group.get("id", "")
        for index, base in enumerate(group.findall(f"{_CORE}base")):
            name = base.get("name") or f"Material {index}"
            materials[(group_id, index)] = (name, normalise_colour(base.get("displaycolor")))
    return materials


def _vertices(mesh: ET.Element) -> np.ndarray:
    node = mesh.find(f"{_CORE}vertices")
    if node is None:
        raise MaterialSplitError("mesh has no vertices")
    return np.array(
        [[float(v.get("x", 0)), float(v.get("y", 0)), float(v.get("z", 0))] for v in node],
        dtype=np.float64,
    )


def split_by_material(path: Path) -> list[ColourPart]:
    # Parsed as it is read, a chunk at a time, never as one string: the parser holds the
    # interpreter lock over what it is given, and a sculpt's whole model given at once stops
    # the worker's event loop, though this runs in a thread (#6920). `tests/test_split.py`
    # `test_a_large_model_reaches_the_parser_in_small_pieces` holds it to that.
    with zipfile.ZipFile(path) as archive, archive.open(MODEL_ENTRY) as model:
        root = ET.parse(model).getroot()

    materials = _materials(root)
    grouped: dict[tuple[str, int], list[trimesh.Trimesh]] = {}
    # Each group's faces' paint codes, in the order its meshes are joined (#1965).
    codes: dict[tuple[str, int], list[str]] = {}
    for obj in root.iter(f"{_CORE}object"):
        mesh_node = obj.find(f"{_CORE}mesh")
        if mesh_node is None:
            continue
        vertices = _vertices(mesh_node)
        triangles = mesh_node.find(f"{_CORE}triangles")
        object_pid = obj.get("pid", "")
        object_index = int(obj.get("pindex", 0))
        buckets: dict[tuple[str, int], list[tuple[int, int, int]]] = {}
        painted: dict[tuple[str, int], list[str]] = {}
        for triangle in triangles if triangles is not None else []:
            key = (
                triangle.get("pid", object_pid),
                int(triangle.get("p1", object_index)),
            )
            buckets.setdefault(key, []).append(
                (
                    int(triangle.get("v1", 0)),
                    int(triangle.get("v2", 0)),
                    int(triangle.get("v3", 0)),
                )
            )
            painted.setdefault(key, []).append(triangle.get(PAINT_ATTRIBUTE) or "")
        for key, faces in buckets.items():
            part = trimesh.Trimesh(vertices=vertices.copy(), faces=np.array(faces), process=False)
            part.remove_unreferenced_vertices()
            grouped.setdefault(key, []).append(part)
            codes.setdefault(key, []).extend(painted[key])

    parts: list[ColourPart] = []
    for key in sorted(grouped):
        if key not in materials:
            raise MaterialSplitError(f"triangle references unknown material {key}")
        name, colour = materials[key]
        meshes = grouped[key]
        mesh = (
            meshes[0]
            if len(meshes) == 1
            else cast(trimesh.Trimesh, trimesh.util.concatenate(meshes))
        )
        paint = None
        if any(codes[key]):
            palette = sorted(
                (index, entry[1]) for (group, index), entry in materials.items() if group == key[0]
            )
            paint = Paint(tuple(codes[key]), tuple(colour for _, colour in palette))
        parts.append(
            ColourPart(material_index=key[1], name=name, colour=colour, mesh=mesh, paint=paint)
        )
    return parts


#: The most shells `group_shells` sorts into objects; a plate of more is one object.
MAX_SHELLS = 2000
#: The most outline comparisons `group_shells` makes; past it the plate is one object.
#: The bundled templates need at most a few hundred (#9622).
MAX_OUTLINE_CHECKS = 2000
#: The most points one shell's outline may have; past it the plate is one object, since
#: each outline comparison is quadratic in the outlines' sizes.
MAX_OUTLINE_POINTS = 1024


def group_shells(parts: Sequence[ColourPart], *, gap_mm: float) -> list[list[ColourPart]]:
    """``parts`` (one plate's, one per colour) as the objects they print as (#6245, spec
    2026-11-14-web-bambu-studio §6.2): each colour's mesh split into its connected
    shells, then shells of any colour whose outlines on the bed overlap or are closer
    than ``gap_mm`` joined into one object, so a letter's dot stays with its letter and
    a flame with its candle. Each object is a list of parts, one per colour it holds, in
    ``parts``' order; the objects are ordered by their low corner (x, then y).

    A painted part (its codes are per face of the whole part) or a negative one (it cuts
    its object) is not split: ``parts`` is then one object. So is a plate of more than
    `MAX_SHELLS` shells, one whose shells need more than `MAX_OUTLINE_CHECKS`
    outline comparisons, or one with a shell whose outline has more than
    `MAX_OUTLINE_POINTS` points: the template is untrusted, the pair scan grows with the
    square of the shells whose boxes come near each other, and each comparison with the
    product of its two outlines' sizes."""
    if not parts:
        return []
    if any(part.paint is not None or part.negative for part in parts):
        return [list(parts)]
    labels = [_shell_labels(part.mesh) for part in parts]
    if sum(len(np.unique(each)) for each in labels) > MAX_SHELLS:
        return [list(parts)]
    shells = [
        (index, shell)
        for index, (part, each) in enumerate(zip(parts, labels, strict=True))
        for shell in _shells(part.mesh, each)
    ]
    if len(shells) <= 1:
        return [list(parts)]
    outlines = [_outline(shell) for _, shell in shells]
    if any(len(outline) > MAX_OUTLINE_POINTS for outline in outlines):
        return [list(parts)]
    root = list(range(len(shells)))

    def find(i: int) -> int:
        while root[i] != i:
            root[i] = root[root[i]]
            i = root[i]
        return i

    lows = np.array([outline.min(axis=0) for outline in outlines])
    highs = np.array([outline.max(axis=0) for outline in outlines])
    low, high = lows.tolist(), highs.tolist()
    order = [int(i) for i in np.argsort(lows[:, 0], kind="stable")]
    checks = 0
    for at, i in enumerate(order):
        for j in order[at + 1 :]:
            if low[j][0] - high[i][0] >= gap_mm:
                break  # sorted by low x: every later one is farther still
            if low[j][1] - high[i][1] >= gap_mm or low[i][1] - high[j][1] >= gap_mm:
                continue
            if find(i) == find(j):
                continue
            checks += 1
            if checks > MAX_OUTLINE_CHECKS:
                return [list(parts)]
            if _outline_distance(outlines[i], outlines[j]) < gap_mm:
                root[find(i)] = find(j)
    members: dict[int, list[int]] = {}
    for number in range(len(shells)):
        members.setdefault(find(number), []).append(number)
    groups: list[tuple[tuple[float, float], list[ColourPart]]] = []
    for numbers in members.values():
        by_part: dict[int, list[trimesh.Trimesh]] = {}
        for number in numbers:
            by_part.setdefault(shells[number][0], []).append(shells[number][1])
        group = [
            replace(parts[index], mesh=_concatenated(by_part[index])) for index in sorted(by_part)
        ]
        corner = lows[numbers].min(axis=0)
        groups.append(((float(corner[0]), float(corner[1])), group))
    groups.sort(key=lambda entry: entry[0])
    return [group for _, group in groups]


def _concatenated(meshes: list[trimesh.Trimesh]) -> trimesh.Trimesh:
    if len(meshes) == 1:
        return meshes[0]
    return cast(trimesh.Trimesh, trimesh.util.concatenate(meshes))


def _shells(mesh: trimesh.Trimesh, labels: np.ndarray) -> list[trimesh.Trimesh]:
    """``mesh``'s pieces by :func:`_shell_labels`, split in one pass: the faces sorted
    by label, each run its own mesh with only the vertices it uses."""
    distinct = np.unique(labels)
    if len(distinct) <= 1:
        return [mesh] if len(labels) else []
    faces = np.asarray(mesh.faces, dtype=np.int64).reshape(-1, 3)
    vertices = np.asarray(mesh.vertices)
    order = np.argsort(labels, kind="stable")
    runs = np.split(faces[order], np.flatnonzero(np.diff(labels[order])) + 1)
    pieces: list[trimesh.Trimesh] = []
    for run in runs:
        used, local = np.unique(run, return_inverse=True)
        pieces.append(
            trimesh.Trimesh(vertices=vertices[used], faces=local.reshape(-1, 3), process=False)
        )
    return pieces


def _shell_labels(mesh: trimesh.Trimesh) -> np.ndarray:
    """Each face's connected piece: faces that share a corner (welded by exact
    coordinate) are one piece. Label propagation in numpy: a part can hold millions of
    faces, and the image has no scipy for trimesh's own ``split``."""
    faces = np.asarray(mesh.faces, dtype=np.int64).reshape(-1, 3)
    if len(faces) == 0:
        return np.empty(0, dtype=np.int64)
    _, welded = np.unique(np.asarray(mesh.vertices), axis=0, return_inverse=True)
    corners = welded.reshape(-1)[faces]
    label = np.arange(int(corners.max()) + 1)
    a, b = corners.reshape(-1), np.repeat(corners[:, 0], 3)
    while True:
        low = np.minimum(label[a], label[b])
        np.minimum.at(label, label[a], low)
        np.minimum.at(label, label[b], low)
        while True:
            jumped = label[label]
            if np.array_equal(jumped, label):
                break
            label = jumped
        if np.array_equal(label[a], label[b]):
            break
    labels: np.ndarray = label[corners[:, 0]]
    return labels


def _outline(mesh: trimesh.Trimesh) -> np.ndarray:
    """The convex hull of ``mesh`` seen from above, counter-clockwise (Andrew's monotone
    chain); one or two points when it is that thin."""
    points = np.unique(np.asarray(mesh.vertices)[:, :2], axis=0)
    if len(points) <= 2:
        return points
    # Akl-Toussaint: a point strictly inside the octagon of the extreme points in eight
    # directions is not on the hull, which leaves the loop below few points to walk.
    angles = np.arange(8) * (np.pi / 4)
    extremes = points[np.argmax(points @ np.array([np.cos(angles), np.sin(angles)]), axis=0)]
    octagon = extremes[np.any(extremes != np.roll(extremes, 1, axis=0), axis=1)]
    if len(octagon) >= 3:
        edges = np.roll(octagon, -1, axis=0) - octagon
        offsets = points[:, None, :] - octagon[None, :, :]
        inside = (edges[None, :, 0] * offsets[..., 1] - edges[None, :, 1] * offsets[..., 0]) > 0
        points = points[~inside.all(axis=1)]

    def turn(o: list[float], p: list[float], q: list[float]) -> float:
        return (p[0] - o[0]) * (q[1] - o[1]) - (p[1] - o[1]) * (q[0] - o[0])

    walk: list[list[float]] = points.tolist()
    lower: list[list[float]] = []
    for point in walk:
        while len(lower) >= 2 and turn(lower[-2], lower[-1], point) <= 0:
            lower.pop()
        lower.append(point)
    upper: list[list[float]] = []
    for point in reversed(walk):
        while len(upper) >= 2 and turn(upper[-2], upper[-1], point) <= 0:
            upper.pop()
        upper.append(point)
    return np.array(lower[:-1] + upper[:-1])


def _edges(outline: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Each edge's start and end, as two arrays; a point is one edge of no length."""
    if len(outline) <= 2:
        return outline[:1], outline[-1:]
    return outline, np.roll(outline, -1, axis=0)


def _overlap(first: np.ndarray, second: np.ndarray) -> bool:
    """Whether two convex outlines share a point: no edge's normal (or, for a segment,
    its direction) separates them."""
    axes: list[np.ndarray] = []
    for outline in (first, second):
        if len(outline) == 1:
            continue
        starts, ends = _edges(outline)
        directions = ends - starts
        axes.append(np.column_stack([-directions[:, 1], directions[:, 0]]))
        if len(outline) == 2:
            axes.append(directions)
    if not axes:
        return bool(np.array_equal(first[0], second[0]))
    stacked = np.concatenate(axes).T
    one, two = first @ stacked, second @ stacked
    separated = (one.max(axis=0) < two.min(axis=0)) | (two.max(axis=0) < one.min(axis=0))
    return not bool(separated.any())


def _to_edges(points: np.ndarray, outline: np.ndarray) -> float:
    """The least distance from any of ``points`` to any edge of ``outline``."""
    starts, ends = _edges(outline)
    directions = ends - starts
    lengths = np.einsum("ij,ij->i", directions, directions)
    offsets = points[:, None, :] - starts[None, :, :]
    along = np.einsum("pej,ej->pe", offsets, directions) / np.where(lengths == 0, 1, lengths)
    nearest = starts[None] + np.clip(along, 0, 1)[..., None] * directions[None]
    return float(np.linalg.norm(points[:, None, :] - nearest, axis=2).min())


def _outline_distance(first: np.ndarray, second: np.ndarray) -> float:
    """How far apart two convex outlines are on the bed; 0 when they overlap."""
    if _overlap(first, second):
        return 0.0
    return min(_to_edges(first, second), _to_edges(second, first))
