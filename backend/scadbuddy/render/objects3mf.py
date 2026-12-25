"""A library 3MF's objects, as Arrange lays them out again (#1863).

A file ScadBuddy did not render has no manifest, so its objects are read from the 3MF
itself: one object per build item, the items that place one object the same way up
counted together. Each object is its closed meshes, one per filament colour, in the
build item's orientation (where it sits does not matter: Arrange places it).

Colours come from where the slicer that wrote the file keeps them: a Bambu Studio
project (ScadBuddy's own files and a wrapped STL among them) names each part's extruder
in ``Metadata/model_settings.config``, and its colour is that filament's in
``project_settings.config``; any other 3MF colours triangles by its ``basematerials``.

A part painted in several colours in Bambu Studio (``paint_color``, #1965) is one part
of its own, its painting carried as it is (:class:`~scadbuddy.render.split.Paint`):
where each colour falls on it is the slicer's to work out again, as it was for the file.

What cannot be read faithfully is refused (:class:`UnreadableObjectsError`) rather than
guessed: a sliced file, PrusaSlicer's painting, painting in a file with no Bambu Studio
filaments for it to name, a painted part the file mirrors. Modifiers and support
blockers or enforcers print nothing and are dropped, with a note. A negative part is
carried with its object (``ColourPart.negative``) for the slicer to cut out, as it was
for the file; a plate read for a preview or the mesh checks leaves it out.

The file is untrusted, but its size alone is no reason to refuse it: every read spends
against a :class:`~scadbuddy.render.read_budget.ReadBudget` (#2087), and that is what
bounds it. Only the entries a read needs are inflated, each capped: the settings at
their own small caps, the model files together at what the budget's triangles can take
(:meth:`~scadbuddy.render.read_budget.ReadBudget.model_bytes`), their meshes stopped at
its triangle count as they are parsed. Thumbnails and attachments are never read, so
however large they are costs nothing. Past those, distinct objects and, since components
may name one object many times, what the file expands to (objects visited, triangles
produced, paint digits carried), however few bytes asked for them. Past any budget, the
refusal names it and how to raise it.
"""

from __future__ import annotations

import hashlib
import io
import json
import re
import threading
import xml.etree.ElementTree as ET
import zipfile
from collections import OrderedDict
from collections.abc import Callable, Iterator, Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path, PurePosixPath
from typing import BinaryIO
from xml.sax.saxutils import quoteattr

import numpy as np
import trimesh

from scadbuddy.render.bambu3mf import (
    _GCODE,
    CORE_NS,
    MAX_SETTINGS_BYTES,
    MODEL_RELATIONSHIP,
    MODEL_SETTINGS_NAME,
    PRODUCTION_NS,
    PROJECT_SETTINGS_NAME,
    ROOT_MODEL_NAME,
    STL_COLOUR,
    ArchiveTooLargeError,
    MeshArrays,
    PaintCodeTooLongError,
    PlateParts,
    TooManyTrianglesError,
    _read_capped,
    parse_model,
)
from scadbuddy.render.geometry import NoSuchPlateError
from scadbuddy.render.glb import BoundingBox, bounding_box, footprint_box
from scadbuddy.render.jobs import LAYOUT_NAME, PartSource, PlateLayout
from scadbuddy.render.paint import PaintCodeError, states
from scadbuddy.render.read_budget import ReadBudget
from scadbuddy.render.split import PAINT_ATTRIBUTE, ColourPart, Paint, normalise_colour

#: The one mesh file a library piece keeps, every colour a material of it: the shape of
#: a render's split 3MF, which `PlateLayout.load` reads.
PIECE_MESH_NAME = "object.3mf"

_CORE = f"{{{CORE_NS}}}"
#: The 3MF Materials and Properties extension: per-triangle colours by ``colorgroup``,
#: and the property groups (textures, mixes) Arrange cannot turn into a colour (#2147).
MATERIAL_NS = "http://schemas.microsoft.com/3dmanufacturing/material/2015/02"
_MATERIAL = f"{{{MATERIAL_NS}}}"
_UNREAD_GROUPS = ("texture2dgroup", "compositematerials", "multiproperties")
_PATH = f"{{{PRODUCTION_NS}}}path"
_RELS = "_rels/.rels"
_UNITS = {
    "micron": 0.001,
    "millimeter": 1.0,
    "centimeter": 10.0,
    "inch": 25.4,
    "foot": 304.8,
    "meter": 1000.0,
}
#: Parts that print nothing: settings regions and support hints (Bambu Studio's subtypes).
_DROPPED = {"modifier_part", "support_blocker", "support_enforcer"}
#: A component chain deeper than this is not a file any slicer writes.
_MAX_DEPTH = 8


class UnreadableObjectsError(ValueError):
    """The file's objects cannot be read faithfully; the message says why."""


class OverBudgetError(UnreadableObjectsError):
    """A read refused past one of its budgets: the message names the budget, and
    :func:`_opened` adds how large the file is, so what limits it can be told apart
    from how big it is."""


def _megabytes(size: int) -> str:
    """``size`` as a person reads a file's size: bytes under a megabyte, else MB."""
    return f"{size:,} bytes" if size < 1_000_000 else f"{size / 1_000_000:,.1f} MB"


#: A binary STL: an 80-byte header, a triangle count, then 50 bytes per triangle.
_STL_HEADER = 84
_STL_TRIANGLE = 50
#: What one triangle of an ASCII STL may take, generously: a facet's seven lines are
#: some 250 bytes with six-digit exponents.
_STL_ASCII_TRIANGLE = 512


def check_stl(stl: BinaryIO, budget: ReadBudget) -> None:
    """Refuse an STL past ``budget``'s triangles before anything loads it whole
    (:class:`OverBudgetError`): a binary one by the count its header states (which its
    size must match), an ASCII one by its size against what that many facets could
    take. With no triangle limit, any STL is wrapped. Leaves ``stl`` at its start."""
    limit = budget.limit("max_triangles")
    if limit is None:
        return
    size = stl.seek(0, io.SEEK_END)
    stl.seek(0)
    head = stl.read(_STL_HEADER)
    stl.seek(0)
    count = int.from_bytes(head[80:84], "little") if len(head) == _STL_HEADER else -1
    if count >= 0 and size == _STL_HEADER + _STL_TRIANGLE * count:
        if count > limit:
            past = f"has {count:,} triangles"
            raise OverBudgetError(
                f"{budget.refusal('max_triangles', past, subject='the STL')}"
                f" (the file is {_megabytes(size)})"
            )
        return
    allowed = _STL_ASCII_TRIANGLE * limit
    if size > allowed:
        raise OverBudgetError(
            budget.refusal(
                "max_triangles",
                f"is {_megabytes(size)}, past the {_megabytes(allowed)}"
                " that many triangles could take",
                subject="the text STL",
            )
        )


def _model_names(names: set[str]) -> list[str]:
    return sorted(name for name in names if name.lower().endswith(".model"))


#: One mesh as read: its colour, vertices, faces, and its painting when painted.
type _Piece = tuple[str, np.ndarray, np.ndarray, Paint | None]


def _check_faces(faces: np.ndarray, points: np.ndarray) -> None:
    if faces.size and (faces.min() < 0 or faces.max() >= len(points)):
        raise UnreadableObjectsError("a triangle names a vertex the mesh lacks")


@dataclass(frozen=True)
class ReadObject:
    """One object of the file: its closed meshes per colour, and how many build items
    place it this way up."""

    name: str
    count: int
    parts: list[ColourPart]
    notes: list[str] = field(default_factory=list)
    #: The material (``filament_type``) the file states for each of the object's
    #: colours; a colour the file states none for is absent.
    materials: dict[str, str] = field(default_factory=dict)


@dataclass(frozen=True)
class _PartSettings:
    extruder: int | None
    subtype: str
    #: Every ``<metadata>`` of the part, its name and extruder among them (#6275).
    metadata: dict[str, str] = field(default_factory=dict)


@dataclass(frozen=True)
class _ObjectSettings:
    name: str | None
    extruder: int | None
    parts: dict[str, _PartSettings]
    #: Every ``<metadata>`` of the object, its name and extruder among them (#6275).
    metadata: dict[str, str] = field(default_factory=dict)


class _Archive:
    """The archive's model files, each parsed once, all of them together within what
    ``budget`` allows them: its :meth:`~ReadBudget.model_bytes` inflated and its
    triangles stored."""

    def __init__(self, archive: zipfile.ZipFile, budget: ReadBudget) -> None:
        self.archive = archive
        self.budget = budget
        self.names = set(archive.namelist())
        #: What the model files parsed so far inflated to, and the triangles and vertices
        #: they store.
        self.inflated = 0
        self.stored = 0
        self.vertices = 0
        self.models: dict[str, tuple[ET.Element, dict[str, ET.Element], float]] = {}
        #: Every parsed model's meshes, by ``<mesh>`` element.
        self.meshes: dict[ET.Element, MeshArrays] = {}

    def model(self, name: str) -> tuple[ET.Element, dict[str, ET.Element], float]:
        if name not in self.models:
            if name not in self.names:
                raise UnreadableObjectsError(f"the 3MF names a model file it lacks ({name})")
            allowed = self.budget.model_bytes()
            limit = self.budget.limit("max_triangles")
            try:
                parsed = parse_model(
                    self.archive,
                    name,
                    cap=None if allowed is None else allowed - self.inflated,
                    max_triangles=None if limit is None else limit - self.stored,
                    # Against the whole budget: a file may keep its vertices in one model
                    # and its triangles in another.
                    max_vertices=None if limit is None else 3 * limit - self.vertices,
                    max_code_digits=self.budget.max_paint_code_digits,
                )
            except ET.ParseError:
                raise UnreadableObjectsError(f"{name} is not readable XML") from None
            except PaintCodeTooLongError:
                raise OverBudgetError(self.budget.refusal("max_paint_code_digits")) from None
            except TooManyTrianglesError as error:
                # Said over the whole file, not the remainder this model was allowed.
                past = (
                    f"stores more than {3 * (limit or 0):,} vertices, three for every"
                    " triangle allowed"
                    if error.kind == "vertices"
                    else f"stores more than {limit or 0:,} triangles"
                )
                raise OverBudgetError(self.budget.refusal("max_triangles", past)) from None
            except ArchiveTooLargeError:
                raise OverBudgetError(
                    self.budget.refusal(
                        "max_triangles",
                        f"has model files that inflate past {_megabytes(allowed or 0)}, more"
                        " than that many triangles could take",
                    )
                ) from None
            # zipfile stops an entry at its declared size (a longer one fails its CRC).
            self.inflated += self.archive.getinfo(name).file_size
            self.stored += sum(len(arrays.faces) for arrays in parsed.meshes.values())
            self.vertices += sum(len(arrays.vertices) for arrays in parsed.meshes.values())
            root = parsed.root
            self.meshes.update(parsed.meshes)
            resources = root.find(f"{_CORE}resources")
            objects = {
                obj.get("id", ""): obj
                for obj in (resources if resources is not None else [])
                if obj.tag == f"{_CORE}object"
            }
            scale = _UNITS.get(root.get("unit", "millimeter"), 1.0)
            self.models[name] = (root, objects, scale)
        return self.models[name]


def _parse(data: bytes, name: str) -> ET.Element:
    try:
        return ET.fromstring(data)
    except ET.ParseError:
        raise UnreadableObjectsError(f"{name} is not readable XML") from None


def _matrix(text: str | None) -> np.ndarray:
    """A 3MF transform (row vectors: ``p' = p M + t``) as a 4x4 for column vectors."""
    matrix = np.eye(4)
    if not text:
        return matrix
    try:
        values = [float(v) for v in text.split()]
    except ValueError:
        raise UnreadableObjectsError(f"transform {text!r} is not 12 numbers") from None
    if len(values) != 12:
        raise UnreadableObjectsError(f"transform {text!r} is not 12 numbers")
    # float() reads "nan" and "inf": finite vertices would come out of such a transform
    # non-finite, past the vertex check, and reach the packer and the plate check.
    if not np.isfinite(values).all():
        raise UnreadableObjectsError(f"transform {text!r} is not finite numbers")
    matrix[:3, :3] = np.array(values[:9]).reshape(3, 3).T
    matrix[:3, 3] = values[9:]
    return matrix


def _combine(outer: np.ndarray, inner: np.ndarray) -> np.ndarray:
    """``outer @ inner``. Large finite transforms can overflow to inf here; that is
    refused once the product reaches the vertices (`_Reader._mesh`), not warned about."""
    with np.errstate(over="ignore", invalid="ignore"):
        product: np.ndarray = outer @ inner
    return product


def _metadata(node: ET.Element) -> dict[str, str]:
    return {m.get("key", ""): m.get("value", "") for m in node.findall("metadata")}


def _extruder(value: str | None) -> int | None:
    try:
        number = int(value) if value else None
    except ValueError:
        return None
    return number if number is not None and number >= 1 else None


def _model_settings(archive: _Archive) -> ET.Element | None:
    """Bambu Studio's ``model_settings.config``; None when the file has none (not a
    Bambu project)."""
    if MODEL_SETTINGS_NAME not in archive.names:
        return None
    return _parse(
        _read_capped(archive.archive, MODEL_SETTINGS_NAME, MAX_SETTINGS_BYTES * 16),
        MODEL_SETTINGS_NAME,
    )


def _object_settings(config: ET.Element | None) -> dict[str, _ObjectSettings] | None:
    """Bambu Studio's per-object and per-part settings, by object id; None when the
    file has none."""
    if config is None:
        return None
    settings: dict[str, _ObjectSettings] = {}
    for obj in config.findall("object"):
        meta = _metadata(obj)
        parts = {
            part.get("id", ""): _PartSettings(
                _extruder(_metadata(part).get("extruder")),
                part.get("subtype") or "normal_part",
                _metadata(part),
            )
            for part in obj.findall("part")
        }
        settings[obj.get("id", "")] = _ObjectSettings(
            meta.get("name") or None, _extruder(meta.get("extruder")), parts, meta
        )
    return settings


def _project_settings(archive: _Archive) -> dict[str, object]:
    if PROJECT_SETTINGS_NAME not in archive.names:
        return {}
    try:
        settings = json.loads(
            _read_capped(archive.archive, PROJECT_SETTINGS_NAME, MAX_SETTINGS_BYTES)
        )
    except ValueError:
        return {}
    return settings if isinstance(settings, dict) else {}


def _filament_colours(archive: _Archive) -> list[str]:
    colours = _project_settings(archive).get("filament_colour")
    if not isinstance(colours, list):
        return []
    return [normalise_colour(c) if isinstance(c, str) and c else STL_COLOUR for c in colours]


def _filament_materials(archive: _Archive) -> dict[str, str]:
    """Each filament colour's ``filament_type``, as the project states it. An object is
    read by colour, so two slots of one colour in different materials cannot be told
    apart: that colour's material is unknown."""
    types = _project_settings(archive).get("filament_type")
    if not isinstance(types, list):
        return {}
    materials: dict[str, str] = {}
    conflicting: set[str] = set()
    for colour, material in zip(_filament_colours(archive), types, strict=False):
        if not isinstance(material, str) or not material.strip():
            continue
        if materials.setdefault(colour, material.strip()) != material.strip():
            conflicting.add(colour)
    return {c: m for c, m in materials.items() if c not in conflicting}


def _root_model_name(archive: _Archive) -> str:
    if ROOT_MODEL_NAME in archive.names or _RELS not in archive.names:
        return ROOT_MODEL_NAME
    rels = _parse(_read_capped(archive.archive, _RELS, MAX_SETTINGS_BYTES), _RELS)
    for rel in rels:
        if rel.get("Type") == MODEL_RELATIONSHIP and rel.get("Target"):
            return str(rel.get("Target")).lstrip("/")
    return ROOT_MODEL_NAME


def _materials(root: ET.Element) -> dict[tuple[str, int], str]:
    """Each (group id, index)'s colour: a ``basematerials`` base's, or a ``colorgroup``
    colour's (#2147), which some tools colour triangles by instead."""
    resources = root.find(f"{_CORE}resources")
    found: dict[tuple[str, int], str] = {}
    if resources is None:
        return found
    for group in resources.iter(f"{_CORE}basematerials"):
        for index, base in enumerate(group.findall(f"{_CORE}base")):
            found[(group.get("id", ""), index)] = normalise_colour(base.get("displaycolor"))
    for group in resources.iter(f"{_MATERIAL}colorgroup"):
        for index, colour in enumerate(group.findall(f"{_MATERIAL}color")):
            found[(group.get("id", ""), index)] = normalise_colour(colour.get("color"))
    return found


def _unread_groups(root: ET.Element) -> set[str]:
    """The ids of the property groups whose colours Arrange cannot read: a texture, a
    composite or a multi-property mix (#2147)."""
    resources = root.find(f"{_CORE}resources")
    if resources is None:
        return set()
    return {
        group.get("id", "")
        for kind in _UNREAD_GROUPS
        for group in resources.iter(f"{_MATERIAL}{kind}")
    }


@dataclass
class _Reader:
    archive: _Archive
    #: Bambu Studio's settings, when the file is a Bambu project.
    settings: dict[str, _ObjectSettings] | None
    filaments: list[str]
    budget: ReadBudget = field(default_factory=ReadBudget)
    visits: int = 0
    triangles: int = 0
    paint_digits: int = 0
    #: Each painted mesh's extruders, decoded once however often it is placed: by the
    #: codes tuple's id, the tuple kept so the id stays its own.
    painted_states: dict[int, tuple[tuple[str, ...], set[int]]] = field(default_factory=dict)

    def _spend(self, visits: int = 0, triangles: int = 0, paint_digits: int = 0) -> None:
        self.visits += visits
        self.triangles += triangles
        self.paint_digits += paint_digits
        if self.visits > self.budget.max_visits:
            raise OverBudgetError(self.budget.refusal("max_visits"))
        triangles_allowed = self.budget.limit("max_triangles")
        if triangles_allowed is not None and self.triangles > triangles_allowed:
            raise OverBudgetError(self.budget.refusal("max_triangles"))
        if self.paint_digits > self.budget.max_paint_digits:
            raise OverBudgetError(self.budget.refusal("max_paint_digits"))

    def colour_of(self, extruder: int) -> str:
        return self.filaments[extruder - 1] if extruder <= len(self.filaments) else STL_COLOUR

    def meshes(
        self,
        model: str,
        object_id: str,
        matrix: np.ndarray,
        extruder: int | None,
        depth: int = 0,
    ) -> Iterator[_Piece]:
        """(colour, vertices, faces, painting) of every mesh the object is made of,
        transformed by ``matrix``. ``extruder`` is the Bambu part's, which colours the
        whole mesh but where it is painted."""
        if depth > _MAX_DEPTH:
            raise UnreadableObjectsError("the 3MF's components nest too deep")
        self._spend(visits=1)
        root, objects, scale = self.archive.model(model)
        obj = objects.get(object_id)
        if obj is None:
            raise UnreadableObjectsError(f"the 3MF names object {object_id} it lacks")
        mesh = obj.find(f"{_CORE}mesh")
        if mesh is not None:
            yield from self._mesh(
                root, obj, mesh, _combine(matrix, np.diag([scale, scale, scale, 1.0])), extruder
            )
            return
        components = obj.find(f"{_CORE}components")
        for component in components if components is not None else []:
            path = (component.get(_PATH) or "").lstrip("/") or model
            yield from self.meshes(
                path,
                component.get("objectid", ""),
                _combine(matrix, _matrix(component.get("transform"))),
                extruder,
                depth + 1,
            )

    def _mesh(
        self,
        root: ET.Element,
        obj: ET.Element,
        mesh: ET.Element,
        matrix: np.ndarray,
        extruder: int | None,
    ) -> Iterator[_Piece]:
        arrays = self.archive.meshes[mesh]
        if (
            mesh.find(f"{_CORE}vertices") is None
            or mesh.find(f"{_CORE}triangles") is None
            or not len(arrays.faces)
        ):
            return
        # The budget counts what the arrays already hold: it bounds the work below, not
        # the parse. The archive's model allowance (`_Archive`) bounds that.
        self._spend(triangles=len(arrays.faces))
        points = arrays.vertices
        if not np.isfinite(points).all():
            raise UnreadableObjectsError("a vertex of the 3MF is not a finite number")
        with np.errstate(over="ignore", invalid="ignore"):
            points = (np.c_[points, np.ones(len(points))] @ matrix.T)[:, :3]
        # Every transform is finite on its own (`_matrix`), but the build item's, the
        # nested components' and the unit's scale are multiplied together and then
        # applied: a product of large finite numbers can overflow to inf. Every path to
        # the packer and the plate check passes through here.
        if not np.isfinite(points).all():
            raise UnreadableObjectsError(
                "a transform of the 3MF places a vertex at a position that is not a finite number"
            )
        name = obj.get("name") or obj.get("id")
        if arrays.prusa_painted:
            raise UnreadableObjectsError(
                f"object {name} is painted in PrusaSlicer, which Arrange cannot read;"
                " paint it in Bambu Studio, or split it into a part per colour"
            )
        mirrored = np.linalg.det(matrix[:3, :3]) < 0
        if arrays.paint is not None:
            yield self._painted(name, points, arrays.faces, arrays.paint, extruder, mirrored)
            return
        buckets: dict[str, np.ndarray] = {}
        if extruder is not None:
            buckets[self.colour_of(extruder)] = arrays.faces
        else:
            materials = _materials(root)
            default_pid, default_index = obj.get("pid", ""), int(obj.get("pindex", 0) or 0)
            pids = (*arrays.pids, default_pid)
            # Each triangle's (pid, p1), a missing one the object's; colours in the order
            # their first triangle comes.
            keys = np.stack(
                [
                    np.where(arrays.pid < 0, len(arrays.pids), arrays.pid),
                    np.where(arrays.p1 < 0, default_index, arrays.p1),
                ],
                axis=1,
            )
            unique, first, inverse = np.unique(keys, axis=0, return_index=True, return_inverse=True)
            # Grey with no word would arrange the file as one colour and print it with the
            # wrong filaments (#2147).
            unread = _unread_groups(root)
            if unread and any(pids[pid] in unread for pid, _ in unique):
                raise UnreadableObjectsError(
                    f"object {name} is coloured by a texture or a material mix, which Arrange"
                    " cannot read; colour it with materials or a part per colour"
                )
            by_key = [materials.get((pids[pid], int(p1)), STL_COLOUR) for pid, p1 in unique]
            # A dict, not list.index: a hostile file controls both counts.
            colours = {
                colour: index
                for index, colour in enumerate(
                    dict.fromkeys(by_key[key] for key in np.argsort(first))
                )
            }
            per_triangle = np.array([colours[c] for c in by_key])[inverse.reshape(-1)]
            order = np.argsort(per_triangle, kind="stable")
            ends = np.cumsum(np.bincount(per_triangle, minlength=len(colours)))
            for colour, index in colours.items():
                start = ends[index - 1] if index else 0
                buckets[colour] = arrays.faces[order[start : ends[index]]]
        for colour, array in buckets.items():
            _check_faces(array, points)
            yield colour, points, array[:, ::-1] if mirrored else array, None

    def _painted(
        self,
        name: str | None,
        points: np.ndarray,
        faces: np.ndarray,
        codes: tuple[str, ...],
        extruder: int | None,
        mirrored: bool,
    ) -> _Piece:
        """A painted mesh, whole: its own colour the part's extruder's, its painting
        naming the file's filaments by extruder number (#1965)."""
        if extruder is None or not self.filaments:
            raise UnreadableObjectsError(
                f"object {name} is painted, but the file names no Bambu Studio filaments"
                " for its paint"
            )
        _check_faces(faces, points)
        # Charged on every placement, as its faces are: each copy carries its codes on.
        self._spend(paint_digits=sum(map(len, codes)))
        if id(codes) not in self.painted_states:
            try:
                # Each distinct code once: a painting repeats few codes over many faces
                # (68 over 1,852,034 of one file, #11650).
                found = {state for code in dict.fromkeys(codes) if code for state in states(code)}
            except PaintCodeError as error:
                raise UnreadableObjectsError(
                    f"object {name}'s painting cannot be read: {error}"
                ) from None
            self.painted_states[id(codes)] = (codes, found)
        used = self.painted_states[id(codes)][1]
        if used and max(used) > len(self.filaments):
            raise UnreadableObjectsError(
                f"object {name} is painted with extruder {max(used)}, and the file has"
                f" {len(self.filaments)} filaments"
            )
        # A mirror turns the faces inside out, so they are turned back to face out; the
        # codes keep the source's corner order, which `Paint.reversed` records (#4015).
        return (
            self.colour_of(extruder),
            points,
            faces[:, ::-1] if mirrored else faces,
            Paint(codes, tuple(self.filaments), reversed=bool(mirrored)),
        )

    def item(
        self, model: str, object_id: str, matrix: np.ndarray
    ) -> tuple[list[ColourPart], list[str]]:
        """The parts of one build item, joined by colour in the order colours appear,
        and a note for each kind of part left out."""
        _, objects, _ = self.archive.model(model)
        obj = objects.get(object_id)
        if obj is None:
            raise UnreadableObjectsError(
                f"the build places object {object_id}, which the 3MF lacks"
            )
        settings = self.settings.get(object_id) if self.settings is not None else None
        by_colour: dict[str, list[trimesh.Trimesh]] = {}
        # A painted mesh stays a part of its own: its faces are its painting's (#1965).
        painted: list[tuple[str, trimesh.Trimesh, Paint]] = []
        # Negative parts, each its own as in the source: what the slicer cuts out of this
        # object. Joined into one mesh, two that overlap made a part Bambu Studio's
        # toolpath stage failed on (exit 156, #4061).
        negatives: list[list[trimesh.Trimesh]] = []
        notes: list[str] = []

        def add(pieces: Iterator[_Piece]) -> None:
            for colour, points, faces, paint in pieces:
                part = trimesh.Trimesh(vertices=points, faces=faces, process=False)
                part.remove_unreferenced_vertices()
                if paint is not None:
                    painted.append((colour, part, paint))
                else:
                    by_colour.setdefault(colour, []).append(part)

        components = obj.find(f"{_CORE}components")
        if settings is None or components is None:
            fallback = (settings.extruder or 1) if settings is not None else None
            add(self.meshes(model, object_id, matrix, fallback))
        else:
            for component in components:
                cid = component.get("objectid", "")
                part = settings.parts.get(cid, _PartSettings(None, "normal_part"))
                if part.subtype == "negative_part":
                    path = (component.get(_PATH) or "").lstrip("/") or model
                    negatives.append([])
                    for _, points, faces, _ in self.meshes(
                        path,
                        cid,
                        _combine(matrix, _matrix(component.get("transform"))),
                        part.extruder or settings.extruder or 1,
                    ):
                        # Its painting, if any, is never printed: only its volume is.
                        cut = trimesh.Trimesh(vertices=points, faces=faces, process=False)
                        cut.remove_unreferenced_vertices()
                        negatives[-1].append(cut)
                    continue
                if part.subtype in _DROPPED:
                    note = f"a {part.subtype.replace('_', ' ')} was left out"
                    if note not in notes:
                        notes.append(note)
                    continue
                path = (component.get(_PATH) or "").lstrip("/") or model
                add(
                    self.meshes(
                        path,
                        cid,
                        _combine(matrix, _matrix(component.get("transform"))),
                        part.extruder or settings.extruder or 1,
                    )
                )
        parts: list[ColourPart] = []
        for index, (colour, meshes) in enumerate(by_colour.items(), start=1):
            joined = meshes[0] if len(meshes) == 1 else trimesh.util.concatenate(meshes)
            if not isinstance(joined, trimesh.Trimesh) or joined.is_empty:
                continue
            parts.append(ColourPart(index, f"Color {index}", colour, joined))
        for colour, mesh, paint in painted:
            index = len(parts) + 1
            parts.append(ColourPart(index, f"Color {index}", colour, mesh, paint))
        cuts: list[trimesh.Trimesh] = []
        for meshes in negatives:
            kept = [mesh for mesh in meshes if not mesh.is_empty]
            if not kept:
                continue
            joined = kept[0] if len(kept) == 1 else trimesh.util.concatenate(kept)
            if isinstance(joined, trimesh.Trimesh):
                cuts.append(joined)
        if parts:
            for number, cut in enumerate(cuts, start=1):
                name = "Negative part" if len(cuts) == 1 else f"Negative part {number}"
                index = len(parts) + 1
                parts.append(ColourPart(index, name, parts[0].colour, cut, negative=True))
        return parts, notes


def read_objects(payload: bytes | BinaryIO, budget: ReadBudget | None = None) -> list[ReadObject]:
    """Every object ``payload``'s build places, each with its count, in build order,
    read within ``budget`` (the defaults when None). ``payload`` is the file's bytes, or
    the file open for reading, for one too large to hold whole. Raises
    :class:`UnreadableObjectsError` for a file whose objects cannot be read."""
    spend = budget or ReadBudget()
    return _opened(payload, spend, lambda archive: _read(archive, spend))


@dataclass(frozen=True)
class ReadVolume:
    """One volume of an object as the file keeps it (#6275): its mesh in its own frame,
    the transform that places it in its object, and Bambu Studio's settings for it.

    ``part_id`` is the component's object id, which ``model_settings.config`` names the
    part by; ``""`` for an object's own mesh. A volume coloured by materials rather than
    by an extruder is one volume per colour, each with no ``extruder``."""

    part_id: str
    subtype: str
    extruder: int | None
    #: 4x4, for column vectors, as `_matrix` reads a 3MF transform.
    transform: np.ndarray
    metadata: dict[str, str]
    mesh: trimesh.Trimesh
    colour: str
    paint: Paint | None


@dataclass(frozen=True)
class ReadInstance:
    """One build item: the object it places (``instance`` counts that object's items,
    in build order, from 0), where it places it, and the object's volumes."""

    object_id: str
    instance: int
    name: str
    transform: np.ndarray
    metadata: dict[str, str]
    volumes: tuple[ReadVolume, ...]


@dataclass(frozen=True)
class ReadPlate:
    """One ``<plate>`` of ``model_settings.config``: its ``plater_id``, its metadata,
    and the ``(object id, instance)`` pairs it holds."""

    index: int
    metadata: dict[str, str]
    holds: frozenset[tuple[str, int]]


@dataclass(frozen=True)
class ReadVolumes:
    """A file's build as a plate document reads it (#6275): every build item with every
    volume of its object, whatever its subtype, the filament colours, the plates, and
    the project settings."""

    instances: list[ReadInstance]
    filaments: list[str]
    plates: list[ReadPlate]
    project: dict[str, object]


def read_volumes(payload: bytes | BinaryIO, budget: ReadBudget | None = None) -> ReadVolumes:
    """Every build item of ``payload`` and every volume of its object, read within
    ``budget`` (the defaults when None). Unlike :func:`read_objects`, nothing is dropped
    or joined: a modifier, a support blocker or enforcer and a negative part are each a
    volume, and each build item is an instance of its own. Raises
    :class:`UnreadableObjectsError` as :func:`read_objects` does."""
    spend = budget or ReadBudget()
    return _opened(payload, spend, lambda archive: _read_volumes(archive, spend))


def _read_volumes(archive: _Archive, budget: ReadBudget) -> ReadVolumes:
    model = _root_model_name(archive)
    config = _model_settings(archive)
    reader = _Reader(archive, _object_settings(config), _filament_colours(archive), budget)
    counts: dict[str, int] = {}
    instances: list[ReadInstance] = []
    for item in _build_items(archive, model):
        object_id = item.get("objectid", "")
        number = counts.get(object_id, 0)
        counts[object_id] = number + 1
        if len(instances) == budget.max_objects:
            raise OverBudgetError(budget.refusal("max_objects"))
        path = (item.get(_PATH) or "").lstrip("/") or model
        _, objects, _ = archive.model(path)
        obj = objects.get(object_id)
        if obj is None:
            raise UnreadableObjectsError(
                f"the build places object {object_id}, which the 3MF lacks"
            )
        settings = reader.settings.get(object_id) if reader.settings is not None else None
        volumes = tuple(_volumes(reader, path, obj, settings))
        if not volumes:
            continue
        instances.append(
            ReadInstance(
                object_id=object_id,
                instance=number,
                name=(settings.name if settings is not None else None)
                or obj.get("name")
                or f"Object {object_id}",
                transform=_matrix(item.get("transform")),
                metadata=dict(settings.metadata) if settings is not None else {},
                volumes=volumes,
            )
        )
    if not instances:
        raise UnreadableObjectsError("the 3MF places no object with any geometry")
    plates = [
        ReadPlate(
            index,
            _metadata(node),
            frozenset(
                (
                    meta.get("object_id", ""),
                    int(n) if (n := meta.get("instance_id") or "0").isdecimal() else 0,
                )
                for meta in map(_metadata, node.findall("model_instance"))
            ),
        )
        for node in (config.iter("plate") if config is not None else [])
        if (index := _extruder(_metadata(node).get("plater_id"))) is not None
    ]
    return ReadVolumes(instances, reader.filaments, plates, _project_settings(archive))


def _volumes(
    reader: _Reader, model: str, obj: ET.Element, settings: _ObjectSettings | None
) -> Iterator[ReadVolume]:
    """``obj``'s volumes, each in its own frame. A Bambu Studio object's components are
    its parts; any other object is one volume per colour of its meshes, its components'
    transforms applied."""
    components = obj.find(f"{_CORE}components")
    if settings is None or components is None:
        extruder = (settings.extruder or 1) if settings is not None else None
        for colour, points, faces, paint in reader.meshes(
            model, obj.get("id", ""), np.eye(4), extruder
        ):
            yield ReadVolume(
                "", "normal_part", extruder, np.eye(4), {}, _trimesh(points, faces), colour, paint
            )
        return
    for component in components:
        cid = component.get("objectid", "")
        part = settings.parts.get(cid, _PartSettings(None, "normal_part"))
        extruder = part.extruder or settings.extruder or 1
        path = (component.get(_PATH) or "").lstrip("/") or model
        transform = _matrix(component.get("transform"))
        for colour, points, faces, paint in reader.meshes(path, cid, np.eye(4), extruder):
            yield ReadVolume(
                cid,
                part.subtype,
                extruder,
                transform,
                dict(part.metadata),
                _trimesh(points, faces),
                colour,
                paint,
            )


def _trimesh(points: np.ndarray, faces: np.ndarray) -> trimesh.Trimesh:
    mesh = trimesh.Trimesh(vertices=points, faces=faces, process=False)
    mesh.remove_unreferenced_vertices()
    return mesh


@dataclass(frozen=True)
class PlateRead:
    """One plate of a file: its parts, one per colour, and how many plates it has."""

    parts: list[ColourPart]
    plates: int


def read_plate_parts(
    payload: bytes | BinaryIO, plate: int = 1, budget: ReadBudget | None = None
) -> PlateRead:
    """The parts of ``payload``'s plate ``plate``, one per colour in the order colours
    appear, placed where the file places them: what a library file's preview and mesh
    checks read, as an output's read its own 3MF (#1753). Plates are Bambu Studio's
    (``model_settings.config``); a file that lists none is one plate. Refused as
    :func:`read_objects` refuses; a plate the file lacks is
    :class:`~scadbuddy.render.geometry.NoSuchPlateError`."""
    spend = budget or ReadBudget()

    def read(archive: _Archive) -> PlateRead:
        found = _read_plate(archive, plate, _plate_reader(archive, spend))
        if not found.parts:
            raise UnreadableObjectsError(
                f"plate {plate} of the 3MF places no object with any geometry"
            )
        return found

    return _opened(payload, spend, read)


def read_plates_parts(
    payload: bytes | BinaryIO, plates: Sequence[int], budget: ReadBudget | None = None
) -> dict[int, list[ColourPart]]:
    """The parts of each plate in ``plates``, as :func:`read_plate_parts` reads one, all
    read within one ``budget`` together: what an author's covers are redrawn from
    (#6170). A plate that places nothing has no parts."""
    spend = budget or ReadBudget()

    def read(archive: _Archive) -> dict[int, list[ColourPart]]:
        reader = _plate_reader(archive, spend)
        return {plate: _read_plate(archive, plate, reader).parts for plate in plates}

    return _opened(payload, spend, read)


def _plate_reader(archive: _Archive, budget: ReadBudget) -> _Reader:
    return _Reader(
        archive, _object_settings(_model_settings(archive)), _filament_colours(archive), budget
    )


def _plates(config: ET.Element | None) -> dict[int, set[tuple[str, int]]]:
    """Each plate's ``(object id, instance)`` pairs: an object's instances are its
    build items, in build order. Empty when the file lists no plates."""
    plates: dict[int, set[tuple[str, int]]] = {}
    for node in config.iter("plate") if config is not None else []:
        index = _extruder(_metadata(node).get("plater_id"))
        if index is None:
            continue
        on = plates.setdefault(index, set())
        for instance in node.findall("model_instance"):
            meta = _metadata(instance)
            number = meta.get("instance_id") or "0"
            on.add((meta.get("object_id", ""), int(number) if number.isdecimal() else 0))
    return plates


def _read_plate(archive: _Archive, plate: int, reader: _Reader) -> PlateRead:
    """The plate's parts, none when it places nothing: ``reader`` spends for them."""
    model = _root_model_name(archive)
    items = _build_items(archive, model)
    plates = _plates(_model_settings(archive))
    count = len(plates) or 1
    if (plates and plate not in plates) or (not plates and plate != 1):
        raise NoSuchPlateError(plate, count)
    instances: dict[str, int] = {}
    by_colour: dict[tuple[str, bool], list[ColourPart]] = {}
    for item in items:
        object_id = item.get("objectid", "")
        instance = instances.get(object_id, 0)
        instances[object_id] = instance + 1
        if plates and (object_id, instance) not in plates[plate]:
            continue
        path = (item.get(_PATH) or "").lstrip("/") or model
        parts, _ = reader.item(path, object_id, _matrix(item.get("transform")))
        for part in parts:
            if part.negative:
                continue  # cut out by the slicer: neither shown nor checked
            # A mirrored painting joins only its like: one `Paint.reversed` per part.
            reversed_ = part.paint is not None and part.paint.reversed
            by_colour.setdefault((part.colour, reversed_), []).append(part)
    found: list[ColourPart] = []
    for index, ((colour, _), parts) in enumerate(by_colour.items(), start=1):
        meshes = [part.mesh for part in parts]
        joined = meshes[0] if len(meshes) == 1 else trimesh.util.concatenate(meshes)
        if isinstance(joined, trimesh.Trimesh):
            found.append(ColourPart(index, f"Color {index}", colour, joined, _joined_paint(parts)))
    return PlateRead(found, count)


@dataclass(frozen=True)
class PlateBoxes:
    """:func:`plate_boxes`' answer: each plate's box, and how many plates the file lays
    out (what spaces their origins), both read within the budget."""

    boxes: dict[int, np.ndarray]
    count: int


def plate_boxes(payload: bytes | BinaryIO, budget: ReadBudget | None = None) -> PlateBoxes:
    """Each plate's ``(2, 3)`` box where the file places its objects, by plate index
    (one plate, 1, for a file that lists none), and the file's plate count: the
    corners of each mesh's own box
    carried through its transforms, so it may be larger than the objects' tight box,
    never smaller. A box needs no faces, so a painted or mirrored object, which
    :func:`read_objects` refuses, is boxed like any other (#4014). Refused as
    :func:`read_objects` refuses, within ``budget``.

    The answer for ``bytes`` read within the default budget is kept by the payload's
    sha256 (:data:`_BOXES`), and its arrays are read-only."""
    if budget is not None or not isinstance(payload, bytes):
        return _opened(payload, budget or ReadBudget(), _plate_boxes)
    key = hashlib.sha256(payload).digest()
    with _BOXES_LOCK:
        kept = _BOXES.get(key)
        if kept is not None:
            _BOXES.move_to_end(key)
            return kept
    read = _opened(payload, ReadBudget(), _plate_boxes)
    for box in read.boxes.values():
        box.setflags(write=False)
    with _BOXES_LOCK:
        _BOXES[key] = read
        while len(_BOXES) > BOXES_KEPT:
            _BOXES.popitem(last=False)
    return read


#: :func:`plate_boxes`' answers, kept by the payload's sha256: a print check reads the
#: boxes of one file in the send's layout (`send.objects_within_reach`,
#: `send.towers_within_reach`) and again in its tower check, and the dialog checks again
#: on every setting change. Each read parses every mesh (#9455: about 0.4 s for a 1.3 MB
#: MakerWorld file, 3 s for a 6.6 MB one), and an answer is a few boxes. At most
#: ``BOXES_KEPT``, the least recently used first out. Read from threads, so a lock
#: guards it.
_BOXES: OrderedDict[bytes, PlateBoxes] = OrderedDict()
_BOXES_LOCK = threading.Lock()
BOXES_KEPT = 64


def keep_plate_boxes(payload: bytes, read: PlateBoxes) -> None:
    """Keep ``read`` as :func:`plate_boxes`' answer for ``payload``: boxes that another
    process read from the same bytes within the default budget (the layout's child,
    `bambuddy/layout_child.py`, #10249), so this process does not parse the meshes
    again. Blocking (a hash)."""
    for box in read.boxes.values():
        box.setflags(write=False)
    key = hashlib.sha256(payload).digest()
    with _BOXES_LOCK:
        _BOXES[key] = read
        _BOXES.move_to_end(key)
        while len(_BOXES) > BOXES_KEPT:
            _BOXES.popitem(last=False)


def kept_plate_boxes(payload: bytes) -> PlateBoxes | None:
    """:func:`plate_boxes`' kept answer for ``payload``, or ``None``: nothing is read.
    Blocking (a hash)."""
    key = hashlib.sha256(payload).digest()
    with _BOXES_LOCK:
        return _BOXES.get(key)


def forget_plate_boxes() -> None:
    """Drop every kept :func:`plate_boxes` answer."""
    with _BOXES_LOCK:
        _BOXES.clear()


def _plate_boxes(archive: _Archive) -> PlateBoxes:
    model = _root_model_name(archive)
    plates = _plates(_model_settings(archive))
    instances: dict[str, int] = {}
    corners: dict[int, list[np.ndarray]] = {}
    visits = [0]
    for item in _build_items(archive, model):
        object_id = item.get("objectid", "")
        instance = instances.get(object_id, 0)
        instances[object_id] = instance + 1
        on = [index for index, pairs in plates.items() if (object_id, instance) in pairs]
        if not plates:
            on = [1]
        if not on:
            continue
        path = (item.get(_PATH) or "").lstrip("/") or model
        found = _object_corners(archive, path, object_id, _matrix(item.get("transform")), 0, visits)
        for index in on:
            corners.setdefault(index, []).extend(found)
    boxes = {
        index: np.array([stacked.min(axis=0), stacked.max(axis=0)])
        for index, points in corners.items()
        if points
        for stacked in (np.vstack(points),)
    }
    return PlateBoxes(boxes, len(plates) or 1)


_ITEM_TAG = re.compile(r"<item\b[^>]*>")
_TRANSFORM = re.compile(r"""\btransform=(["'])(.*?)\1""")


def plates_moved(
    payload: bytes,
    moves: Mapping[int, tuple[float, float]],
    budget: ReadBudget | None = None,
) -> tuple[str, bytes]:
    """The root model's name, and its bytes with each build item of plate ``index``
    translated by ``moves[index]`` (x and y in millimetres), every other byte kept
    (#6820). Items are matched to plates as :func:`plate_boxes` matches them, so a move
    of a plate's box is a move of exactly the items that box was read from. Only the
    transform's translation changes: never a rotation or a scale. Refused as
    :func:`plate_boxes` refuses, within ``budget``, and when the model's ``<item>`` tags
    cannot be matched one to one to its build items."""
    return _opened(payload, budget or ReadBudget(), lambda archive: _plates_moved(archive, moves))


def _moved_number(text: str, by: float) -> str:
    value = float(text) + by
    written = f"{value:.6f}".rstrip("0").rstrip(".")
    return "0" if written in ("", "-0") else written


def _plates_moved(archive: _Archive, moves: Mapping[int, tuple[float, float]]) -> tuple[str, bytes]:
    model = _root_model_name(archive)
    root, _, scale = archive.model(model)
    build = root.find(f"{_CORE}build")
    items = [item for item in (build if build is not None else []) if item.tag == f"{_CORE}item"]
    plates = _plates(_model_settings(archive))
    text = archive.archive.read(model).decode("utf-8")
    tags = list(_ITEM_TAG.finditer(text))
    if len(tags) != len(items) or any(
        _tag_object_id(tag.group(0)) != item.get("objectid", "")
        for tag, item in zip(tags, items, strict=True)
    ):
        raise UnreadableObjectsError("the 3MF's build items could not be matched to its text")
    instances: dict[str, int] = {}
    replaced: list[tuple[re.Match[str], str]] = []
    for tag, item in zip(tags, items, strict=True):
        if item.get("printable", "1") == "0":
            continue  # counted as `_build_items` counts them: printable items only
        object_id = item.get("objectid", "")
        instance = instances.get(object_id, 0)
        instances[object_id] = instance + 1
        on = [index for index, pairs in plates.items() if (object_id, instance) in pairs]
        if not plates:
            on = [1]
        shift = next((moves[index] for index in on if index in moves), None)
        if shift is None:
            continue
        # The transform's translation is in the model's unit; the boxes are millimetres.
        dx, dy = shift[0] / scale, shift[1] / scale
        old = tag.group(0)
        found = _TRANSFORM.search(old)
        if found is None:
            new = old.replace("<item", f'<item transform="1 0 0 0 1 0 0 0 1 {dx:g} {dy:g} 0"', 1)
        else:
            _matrix(found.group(2))  # twelve finite numbers, or refused
            values = found.group(2).split()
            values[9] = _moved_number(values[9], dx)
            values[10] = _moved_number(values[10], dy)
            quote = found.group(1)
            new = (
                old[: found.start()]
                + f"transform={quote}{' '.join(values)}{quote}"
                + old[found.end() :]
            )
        replaced.append((tag, new))
    out: list[str] = []
    at = 0
    for tag, new in replaced:
        out += [text[at : tag.start()], new]
        at = tag.end()
    out.append(text[at:])
    return model, "".join(out).encode("utf-8")


def _tag_object_id(tag: str) -> str:
    """An ``<item>`` tag's ``objectid``, read from its text."""
    found = re.search(r"""\bobjectid=(["'])(.*?)\1""", tag)
    return found.group(2) if found else ""


def _object_corners(
    archive: _Archive,
    path: str,
    object_id: str,
    matrix: np.ndarray,
    depth: int,
    visits: list[int],
) -> list[np.ndarray]:
    """The corners of each mesh box of ``object_id`` in ``path``, placed by ``matrix``.
    Each object visited is counted in ``visits`` against the budget's ``max_visits``,
    as :func:`read_objects` counts them, so components fanning out cost a refusal."""
    if depth > _MAX_DEPTH:
        raise UnreadableObjectsError("the 3MF's components nest too deep")
    visits[0] += 1
    if visits[0] > archive.budget.max_visits:
        raise OverBudgetError(archive.budget.refusal("max_visits"))
    _, objects, scale = archive.model(path)
    obj = objects.get(object_id)
    if obj is None:
        raise UnreadableObjectsError(f"the 3MF places an object it lacks ({object_id})")
    found: list[np.ndarray] = []
    mesh = obj.find(f"{_CORE}mesh")
    arrays = archive.meshes.get(mesh) if mesh is not None else None
    if arrays is not None and len(arrays.vertices):
        low, high = arrays.vertices.min(axis=0) * scale, arrays.vertices.max(axis=0) * scale
        box = np.array(
            [
                [x, y, z, 1.0]
                for x in (low[0], high[0])
                for y in (low[1], high[1])
                for z in (low[2], high[2])
            ]
        )
        found.append((_combine(matrix, box.T).T)[:, :3])
    components = obj.find(f"{_CORE}components")
    for component in components if components is not None else []:
        inner = (component.get(_PATH) or "").lstrip("/") or path
        found.extend(
            _object_corners(
                archive,
                inner,
                component.get("objectid", ""),
                _combine(matrix, _matrix(component.get("transform"))),
                depth + 1,
                visits,
            )
        )
    return [corners for corners in found if np.isfinite(corners).all()]


def _joined_paint(parts: list[ColourPart]) -> Paint | None:
    """The painting of ``parts`` joined in order (an unpainted part's faces unpainted),
    or None when none is painted: a preview draws each colour where its painting puts
    it, and the checks see the joined mesh whole (#3956). Every painted part of one file
    names the file's filaments, so their colours are one tuple."""
    painted = [part.paint for part in parts if part.paint is not None]
    if not painted:
        return None
    # A guard for a future caller: every painting this reader builds names its own
    # `self.filaments` (`_painted`), so no file reaches this today.
    if any(paint.colours != painted[0].colours for paint in painted):
        raise UnreadableObjectsError("painted parts of one colour name different filaments")
    codes: list[str] = []
    for part in parts:
        codes += part.paint.codes if part.paint is not None else [""] * len(part.mesh.faces)
    return Paint(tuple(codes), painted[0].colours, painted[0].reversed)


def _opened[T](payload: bytes | BinaryIO, budget: ReadBudget, read: Callable[[_Archive], T]) -> T:
    """``read`` over ``payload``'s archive, within ``budget``, every way it can fail an
    :class:`UnreadableObjectsError`. The archive's size is not one: what it may cost is
    what ``budget`` allows the entries a read inflates (:class:`_Archive`)."""
    try:
        with zipfile.ZipFile(
            io.BytesIO(payload) if isinstance(payload, bytes) else payload
        ) as zipped:
            archive = _Archive(zipped, budget)
            if any(_GCODE.fullmatch(name) for name in archive.names):
                raise UnreadableObjectsError("the file is sliced already; print it from Bambuddy")
            models = sum(zipped.getinfo(name).file_size for name in _model_names(archive.names))
            allowed = budget.model_bytes()
            try:
                if allowed is not None and models > allowed:
                    # Said before anything is inflated: the headers declare it.
                    raise OverBudgetError(
                        budget.refusal(
                            "max_triangles",
                            f"has model files that inflate to {_megabytes(models)}, past the"
                            f" {_megabytes(allowed)} that many triangles could take",
                        )
                    )
                return read(archive)
            except OverBudgetError as error:
                if isinstance(payload, bytes):
                    size = len(payload)
                else:
                    at = payload.tell()
                    size = payload.seek(0, io.SEEK_END)
                    payload.seek(at)
                raise OverBudgetError(
                    f"{error} (the file is {_megabytes(size)}; its model files"
                    f" {_megabytes(models)} once inflated)"
                ) from None
    except zipfile.BadZipFile:
        raise UnreadableObjectsError("the file is not a 3MF archive") from None
    except (KeyError, ValueError) as error:
        if isinstance(error, UnreadableObjectsError):
            raise
        raise UnreadableObjectsError(
            f"the 3MF could not be read ({type(error).__name__})"
        ) from None


def _build_items(archive: _Archive, model: str) -> list[ET.Element]:
    root, _, _ = archive.model(model)
    build = root.find(f"{_CORE}build")
    return [
        item
        for item in (build if build is not None else [])
        if item.tag == f"{_CORE}item" and item.get("printable", "1") != "0"
    ]


def _read(archive: _Archive, budget: ReadBudget) -> list[ReadObject]:
    model = _root_model_name(archive)
    items = _build_items(archive, model)
    reader = _Reader(
        archive, _object_settings(_model_settings(archive)), _filament_colours(archive), budget
    )
    groups: dict[tuple[str, str, tuple[float, ...]], tuple[np.ndarray, int]] = {}
    for item in items:
        matrix = _matrix(item.get("transform"))
        path = (item.get(_PATH) or "").lstrip("/") or model
        # Rounding scales by 1e6, which overflows for a huge finite transform; such an
        # item is refused when its vertices are placed (`_Reader._mesh`).
        with np.errstate(over="ignore", invalid="ignore"):
            rounded = tuple(np.round(matrix[:3, :3], 6).ravel())
        key = (path, item.get("objectid", ""), rounded)
        if key in groups:
            groups[key] = (groups[key][0], groups[key][1] + 1)
            continue
        if len(groups) == budget.max_objects:
            raise OverBudgetError(budget.refusal("max_objects"))
        groups[key] = (matrix, 1)
    materials = _filament_materials(archive)
    objects: list[ReadObject] = []
    for (path, object_id, _), (matrix, count) in groups.items():
        parts, notes = reader.item(path, object_id, matrix)
        if not parts:
            continue
        _, found, _ = archive.model(path)
        settings = reader.settings.get(object_id) if reader.settings is not None else None
        name = (
            (settings.name if settings is not None else None)
            or found[object_id].get("name")
            or f"Object {object_id}"
        )
        used = {
            colour
            for part in parts
            if not part.negative
            for colour in [part.colour, *(part.paint.used() if part.paint is not None else [])]
        }
        objects.append(
            ReadObject(
                name=name,
                count=count,
                parts=parts,
                notes=notes,
                materials={c: m for c, m in materials.items() if c in used},
            )
        )
    if not objects:
        raise UnreadableObjectsError("the 3MF places no object with any geometry")
    return objects


def _hex(colour: str) -> str:
    return colour.upper() + "FF" if len(colour) == 7 else colour.upper()


def piece_mesh(parts: list[ColourPart]) -> bytes:
    """The object's colours as one core 3MF, a material each: the shape of a render's
    split 3MF, so `split_by_material` reads it back part by part. A painted part's
    triangles keep their ``paint_color``, renumbered to name the materials: each colour
    its painting uses that no part has is a material of no triangle, after the parts'."""
    palette = [part.colour for part in parts]
    for part in parts:
        if part.paint is not None:
            palette += [c for c in part.paint.used() if c.upper() not in map(str.upper, palette)]
    bases = "".join(
        f"<base name={quoteattr(parts[index].name if index < len(parts) else f'Paint {index + 1}')}"
        f" displaycolor={quoteattr(_hex(colour))}/>"
        for index, colour in enumerate(palette)
    )
    vertices: list[str] = []
    triangles: list[str] = []
    offset = 0
    for index, part in enumerate(parts):
        vertices += [
            f'<vertex x="{v[0]!r}" y="{v[1]!r}" z="{v[2]!r}"/>' for v in part.mesh.vertices.tolist()
        ]
        codes = (
            part.paint.renumbered(palette).codes
            if part.paint is not None
            else ("",) * len(part.mesh.faces)
        )
        triangles += [
            f'<triangle v1="{a}" v2="{b}" v3="{c}" pid="1" p1="{index}"'
            + (f' {PAINT_ATTRIBUTE}="{code}"' if code else "")
            + "/>"
            for (a, b, c), code in zip((part.mesh.faces + offset).tolist(), codes, strict=True)
        ]
        offset += len(part.mesh.vertices)
    model = (
        f'<?xml version="1.0" encoding="UTF-8"?>\n<model unit="millimeter" xmlns="{CORE_NS}">'
        f'<resources><basematerials id="1">{bases}</basematerials>'
        f'<object id="2" type="model" pid="1" pindex="0"><mesh><vertices>{"".join(vertices)}'
        f"</vertices><triangles>{''.join(triangles)}</triangles></mesh></object></resources>"
        '<build><item objectid="2"/></build></model>'
    )
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr(ROOT_MODEL_NAME, model)
    return buffer.getvalue()


def write_piece(directory: Path, obj: ReadObject) -> BoundingBox:
    """Write ``obj`` into ``directory`` as a piece `write_output` places: the mesh file,
    then its ``layout.json`` (last, so a piece with a layout is whole). Returns the box
    it is packed by (:func:`~scadbuddy.render.glb.footprint_box`)."""
    parts = [
        ColourPart(index, part.name, part.colour, part.mesh, part.paint, negative=part.negative)
        for index, part in enumerate(obj.parts)
    ]
    (directory / PIECE_MESH_NAME).write_bytes(piece_mesh(parts))
    box = bounding_box(parts)
    layout = PlateLayout(
        plates=[PlateParts(tuple(parts), tuple(range(1, len(parts) + 1)))],
        colours=[part.colour for part in parts],
        warnings=[],
        bbox=box,
        sources=[tuple(PartSource(str(PurePosixPath(PIECE_MESH_NAME))) for _ in parts)],
    )
    layout.save(directory / LAYOUT_NAME)
    return footprint_box(parts)
