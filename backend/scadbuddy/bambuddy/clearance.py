"""Whether a by-object plate's objects clear the toolhead and the gantry (#956).

Printing by object finishes each object before starting the next, so the toolhead
travels past the ones already printed. Bambu Studio refuses to slice such a plate when
two objects sit closer than the printer's ``extruder_clearance_radius``, when more than
one is taller than ``extruder_clearance_height_to_rod`` (only the last may pass under
the gantry), or when one printed before the last is taller than
``extruder_clearance_height_to_lid`` (``sequential_print_clearance_valid`` in Bambu
Studio's ``Print.cpp``, read at
https://github.com/bambulab/BambuStudio/blob/79df7ae309be398ed30c9f397c13c9911c2edc57/src/libslic3r/Print.cpp#L894-L925).
This says so before the print, as warnings, and never refuses: Bambuddy's slicer still
has the last word (``docs/superpowers/specs/2026-10-13-declared-objects-design.md`` §4).

A plate that is one object of several colours (a template plate whose shells are one
group, that holds a painted or negative part, or whose shells pass `split.group_shells`'
caps or the read budget's object count, #6245) gets a warning of its own (#6781): by object
has no effect there, and the slicer changes filament on every layer.

An object's footprint here is its bounding box on the bed, which holds Bambu's convex
hull: the check may warn where Bambu Studio would not, never the other way round.
"""

from __future__ import annotations

import io
import math
import xml.etree.ElementTree as ET
import zipfile
from collections.abc import Sequence
from dataclasses import dataclass

import numpy as np

from scadbuddy.bambuddy.filaments import FilamentWarning
from scadbuddy.render.bambu3mf import (
    CORE_NS,
    MAX_HINT_PAINT_DIGITS,
    MAX_SETTINGS_BYTES,
    MAX_UNCOMPRESSED_BYTES,
    MODEL_SETTINGS_NAME,
    PRODUCTION_NS,
    ROOT_MODEL_NAME,
    ArchiveTooLargeError,
    PaintCodeTooLongError,
    ParsedModel,
    TooManyTrianglesError,
    _read_capped,
    parse_model,
    plate_settings,
)
from scadbuddy.render.paint import DistinctCodes, PaintDigitsSpentError
from scadbuddy.render.plate import plate_for
from scadbuddy.render.plate_profiles import CLEARANCES
from scadbuddy.render.read_budget import ReadBudget


@dataclass(frozen=True)
class Clearance:
    """A printer model's clearances, mm (``CLEARANCES``)."""

    model: str
    radius: float
    height_to_rod: float
    height_to_lid: float


def clearance_for(model: str | None) -> Clearance | None:
    """The clearances of a printer ``model``, named as :func:`plate_for` names it;
    ``None`` for a model with no profile, which is then not checked."""
    canonical = plate_for(model).model
    if canonical is None or canonical not in CLEARANCES:
        return None
    found = CLEARANCES[canonical]
    return Clearance(canonical, found.radius, found.height_to_rod, found.height_to_lid)


@dataclass(frozen=True)
class PlacedObject:
    """One build item of a plate: its name and its box where it sits, mm."""

    name: str
    low: tuple[float, float, float]
    high: tuple[float, float, float]
    #: The filaments its printed parts use, as ``model_settings.config`` states them
    #: (a part's own ``extruder``, else its object's, #6781), and the filaments its
    #: printed parts' ``paint_color`` codes paint with (#6797) beside each painted
    #: part's own (filament 1 where none is stated, #6823); empty when the file states
    #: none and paints none. Past :data:`MAX_HINT_PAINT_DIGITS` the painting is left
    #: out of the object whose codes passed it and of every object read after it.
    extruders: frozenset[int] = frozenset()

    @property
    def height(self) -> float:
        """How high its top sits above the bed, which is what Bambu Studio holds to the
        gantry and lid heights (``print_object->max_z()``, in the source the module
        docstring cites; #3223). An item lifted off the bed reads taller than its own
        extent; one sunk below it reads shorter, as the part under the bed is cut off and
        never printed.

        Lifted is assumed to stay lifted (#4465). Bambu Studio's CLI, which slices a
        project 3MF as it is, drops nothing to the bed unless given ``--ensure-on-bed``
        (``BambuStudio.cpp`` L6233-L6242), and ``max_z()`` is the instance box's top
        (``PrintObject.cpp`` L93). Its GUI's project load does drop a lifted
        single-part object (``Plater.cpp`` L9553, ``ModelObject::ensure_on_bed`` in
        ``Model.cpp`` L1847-L1869), so there a one-colour lifted object may be warned
        about when it fits; that is the over-warning this module allows. All read at the
        commit the module docstring cites."""
        return max(0.0, self.high[2])


def _transform(text: str | None) -> np.ndarray:
    """A 3MF ``transform`` (12 numbers, row-major 4 by 3) as a 4 by 4 matrix for row vectors."""
    matrix = np.eye(4)
    if text:
        values = [float(value) for value in text.split()]
        if len(values) == 12:
            matrix[:, :3] = np.array(values).reshape(4, 3)
    return matrix


class _Bounds:
    """Each object's box in its own frame, read once (#956). An object a file names
    many times through components costs one read, not one per mention, and every
    component followed, triangle parsed and byte inflated counts against one
    :class:`ReadBudget`, as Arrange's reader of an untrusted file spends one."""

    def __init__(self, archive: zipfile.ZipFile, budget: ReadBudget) -> None:
        self.archive = archive
        self.models: dict[str, ParsedModel] = {}
        self.boxes: dict[tuple[str, str], np.ndarray | None] = {}
        #: Each object's painted filaments (#6797), its components' included, read from
        #: the meshes :meth:`box` already parsed: no second read of the file.
        self.painted: dict[tuple[str, str], frozenset[int]] = {}
        #: Every distinct code decoded once, the digits held to one total (#6823). A
        #: code that does not parse adds none: the warning is advice, and the slicer
        #: judges the file.
        self.codes = DistinctCodes(MAX_HINT_PAINT_DIGITS, skip_unreadable=True)
        self.visits = budget.max_visits
        self.triangles = budget.limit("max_triangles")
        self.bytes = budget.model_bytes()
        self.code_digits = budget.max_paint_code_digits

    def model(self, path: str) -> ParsedModel:
        """Model file ``path``, parsed once, against the budget."""
        if path not in self.models:
            # Never past the one-file cap parse_model holds every read to, whatever
            # the budget leaves (no limit included).
            cap = (
                MAX_UNCOMPRESSED_BYTES
                if self.bytes is None
                else min(self.bytes, MAX_UNCOMPRESSED_BYTES)
            )
            model = parse_model(
                self.archive,
                path,
                cap,
                max_triangles=self.triangles,
                max_vertices=None if self.triangles is None else 3 * self.triangles,
                max_code_digits=self.code_digits,
            )
            stored = sum(len(arrays.faces) for arrays in model.meshes.values())
            inflated = self.archive.getinfo(path).file_size
            if self.triangles is not None:
                self.triangles = max(0, self.triangles - stored)
            if self.bytes is not None:
                self.bytes = max(0, self.bytes - inflated)
            self.models[path] = model
        return self.models[path]

    def object(self, path: str, object_id: str) -> ET.Element | None:
        """Object ``object_id`` of model file ``path``, parsed once, against the budget."""
        return next(
            (
                o
                for o in self.model(path).root.iter(f"{{{CORE_NS}}}object")
                if o.get("id") == object_id
            ),
            None,
        )

    def paint(self, path: str, object_id: str) -> frozenset[int]:
        """The filaments object ``object_id`` of ``path`` is painted with, its
        components' included, each read once. Only an object :meth:`box` read is
        asked for, so this walk reaches only objects that walk held to the budget's
        visits. It has no depth limit of its own: `box` may meet an object first at a
        shallow depth, through a part this walk skips, that this walk meets deeper
        (claude-review on #6837). So it walks with a stack, not recursion. A cycle
        reads as unpainted. Raises :class:`PaintDigitsSpentError` past the codes'
        digit budget."""
        start = (path, object_id)
        stack: list[tuple[tuple[str, str], bool]] = [(start, False)]
        while stack:
            key, children_done = stack.pop()
            if not children_done and key in self.painted:
                continue  # read already, or in progress: skip before the lookup's scan
            found = self.object(*key)
            if not children_done:
                self.painted[key] = frozenset()  # a cycle reads as unpainted
                stack.append((key, True))
                if found is not None:
                    for component in found.iter(f"{{{CORE_NS}}}component"):
                        child = _component_target(component, key[0])
                        if child not in self.painted:
                            stack.append((child, False))
                continue
            if found is None:
                continue
            painted: set[int] = set()
            mesh = found.find(f"{{{CORE_NS}}}mesh")
            model = self.model(key[0])
            if mesh is not None and mesh in model.meshes:
                painted |= self.codes.states(model.meshes[mesh].paint or ())
            for component in found.iter(f"{{{CORE_NS}}}component"):
                painted |= self.painted.get(_component_target(component, key[0]), frozenset())
            self.painted[key] = frozenset(painted)
        return self.painted[start]

    def box(self, path: str, object_id: str, depth: int = 0) -> np.ndarray | None:
        """The 8 corners of object ``object_id`` of ``path``'s box, in its own frame;
        ``None`` when it holds no vertex or the budget ran out."""
        key = (path, object_id)
        if key in self.boxes:
            return self.boxes[key]
        self.boxes[key] = None  # a cycle reads as empty
        self.visits -= 1
        if depth > _MAX_DEPTH or self.visits < 0:
            raise _OverBudgetError
        model = self.model(path)
        found = self.object(path, object_id)
        if found is None:
            return None
        points: list[np.ndarray] = []
        mesh = found.find(f"{{{CORE_NS}}}mesh")
        if mesh is not None and mesh in model.meshes:
            vertices = np.asarray(model.meshes[mesh].vertices, dtype=float)
            if vertices.size:
                points.append(vertices.reshape(-1, 3))
        for component in found.iter(f"{{{CORE_NS}}}component"):
            inner = self.box(*_component_target(component, path), depth + 1)
            if inner is not None:
                points.append(_moved(inner, _transform(component.get("transform"))))
        if not points:
            return None
        every = np.vstack(points)
        low, high = every.min(axis=0), every.max(axis=0)
        corners = np.array(
            [
                [x, y, z]
                for x in (low[0], high[0])
                for y in (low[1], high[1])
                for z in (low[2], high[2])
            ]
        )
        self.boxes[key] = corners
        return corners


def _component_target(component: ET.Element, path: str) -> tuple[str, str]:
    """The model file and object id ``component`` of model file ``path`` names."""
    target = (component.get(f"{{{PRODUCTION_NS}}}path") or f"/{path}").lstrip("/")
    return target, component.get("objectid", "")


#: How deep components may nest; a slicer writes two levels.
_MAX_DEPTH = 8


class _OverBudgetError(Exception):
    """The file asks for more than the read budget allows: it is not checked."""


def _moved(points: np.ndarray, matrix: np.ndarray) -> np.ndarray:
    homogeneous = np.hstack([points, np.ones((len(points), 1))])
    moved: np.ndarray = (homogeneous @ matrix)[:, :3]
    return moved


def placed_objects(
    payload: bytes, plate: int, budget: ReadBudget | None = None
) -> list[PlacedObject]:
    """:func:`placed_objects_by_plate` for one plate."""
    return placed_objects_by_plate(payload, [plate], budget)[plate]


def placed_objects_by_plate(
    payload: bytes, plates: Sequence[int], budget: ReadBudget | None = None
) -> dict[int, list[PlacedObject]]:
    """Every build item on each of ``plates`` of a 3MF, each where it sits: the objects
    a by-object print finishes one at a time. A file with no plate list is one plate,
    whose items every plate asked for gets. The file is read once, against one
    ``budget`` (default: the default :class:`ReadBudget`), however many plates.

    Each box is the box of its components' boxes, so a rotated component can make it
    larger than the object, never smaller (the module's one-way rule). Raises
    `ValueError` for a file past the budget, or one naming a part it lacks.
    """
    try:
        return _placed_by_plate(payload, plates, budget or ReadBudget())
    except (
        _OverBudgetError,
        TooManyTrianglesError,
        ArchiveTooLargeError,
        PaintCodeTooLongError,
    ) as error:
        raise ValueError(f"the 3MF is past the read budget: {error}") from error
    except KeyError as error:
        raise ValueError(f"the 3MF names a file it does not hold: {error}") from error


def _placed_by_plate(
    payload: bytes, plates: Sequence[int], budget: ReadBudget
) -> dict[int, list[PlacedObject]]:
    with zipfile.ZipFile(io.BytesIO(payload)) as archive:
        names = set(archive.namelist())
        object_names: dict[str, str] = {}
        object_settings: dict[str, ET.Element] = {}
        #: Each plate's object ids; ``None`` for a file with no plate list.
        on_plate: dict[int, set[str]] | None = None
        if MODEL_SETTINGS_NAME in names:
            # Capped as every settings read of an untrusted file is.
            config = ET.fromstring(_read_capped(archive, MODEL_SETTINGS_NAME, MAX_SETTINGS_BYTES))
            for obj in config.iter("object"):
                for entry in obj.findall("metadata"):
                    if entry.get("key") == "name" and obj.get("id"):
                        object_names[obj.get("id", "")] = entry.get("value") or ""
                object_settings[obj.get("id", "")] = obj
            listed = plate_settings(config)
            if listed:
                on_plate = {}
                for each in listed:
                    on_plate.setdefault(each.index, set()).update(each.object_ids)
        bounds = _Bounds(archive, budget)
        found: list[tuple[str, str, np.ndarray, list[int]]] = []
        root = bounds.model(ROOT_MODEL_NAME)
        # Each item is an object the pairwise check compares with every other, so the
        # file is held to the budget's object count (#3251).
        most = budget.limit("max_objects")
        for number, item in enumerate(root.root.iter(f"{{{CORE_NS}}}item"), start=1):
            if most is not None and number > most:
                raise _OverBudgetError(f"places more than {most:,} objects")
            # A visit per item, not only per distinct object: an item naming an object
            # already read costs no box read, but is placed all the same (#3251).
            bounds.visits -= 1
            if bounds.visits < 0:
                raise _OverBudgetError("places more objects than its read budget")
            object_id = item.get("objectid", "")
            wanted = [
                plate
                for plate in plates
                if on_plate is None or object_id in on_plate.get(plate, set())
            ]
            if not wanted:
                continue
            corners = bounds.box(ROOT_MODEL_NAME, object_id)
            if corners is None:
                continue
            where = _moved(corners, _transform(item.get("transform")))
            found.append(
                (object_names.get(object_id) or f"object {number}", object_id, where, wanted)
            )
        stated = {
            object_id: _stated_extruders(object_settings[object_id])
            if object_id in object_settings
            else frozenset()
            for _, object_id, _, _ in found
        }
        # Past the digit budget, the object that crossed it and every one after count
        # their stated filaments only; those decoded before keep their painting (#6823,
        # #6835).
        used: dict[str, frozenset[int]] = {}
        spent = False
        for object_id, own in stated.items():
            if not spent:
                try:
                    own = own | _painted(bounds, object_id, object_settings.get(object_id))
                except PaintDigitsSpentError:
                    spent = True
            used[object_id] = own
    placed: dict[int, list[PlacedObject]] = {plate: [] for plate in plates}
    for name, object_id, where, wanted in found:
        low, high = where.min(axis=0), where.max(axis=0)
        placed_object = PlacedObject(
            name,
            (float(low[0]), float(low[1]), float(low[2])),
            (float(high[0]), float(high[1]), float(high[2])),
            used[object_id],
        )
        for plate in wanted:
            placed[plate].append(placed_object)
    return placed


def _painted(bounds: _Bounds, object_id: str, settings: ET.Element | None) -> frozenset[int]:
    """The filaments root object ``object_id``'s printed parts print with because of
    their painting: what the codes paint with, and each painted part's own filament
    (its ``extruder``, else its object's, else 1, Bambu Studio's default, #6823). A
    part is a component, named in ``settings`` by the component's ``objectid``; one
    that prints nothing (a modifier, a negative part, a support blocker or enforcer)
    is left out, as :func:`_stated_extruders` leaves it out (#6823). Raises
    :class:`PaintDigitsSpentError` past the digit budget."""
    found = bounds.object(ROOT_MODEL_NAME, object_id)
    if found is None:
        return frozenset()
    own = _extruder(settings) if settings is not None else None
    parts = {} if settings is None else {p.get("id", ""): p for p in settings.findall("part")}
    used: set[int] = set()
    mesh = found.find(f"{{{CORE_NS}}}mesh")
    model = bounds.model(ROOT_MODEL_NAME)
    if (
        mesh is not None
        and mesh in model.meshes
        and (own_paint := bounds.codes.states(model.meshes[mesh].paint or ()))
    ):
        used |= own_paint | {own or 1}
    for component in found.iter(f"{{{CORE_NS}}}component"):
        target, inner_id = _component_target(component, ROOT_MODEL_NAME)
        part = parts.get(inner_id)
        if part is not None and part.get("subtype", "normal_part") != "normal_part":
            continue
        if codes := bounds.paint(target, inner_id):
            stated = _extruder(part) if part is not None else None
            used |= codes | {stated or own or 1}
    return frozenset(used)


def _extruder(element: ET.Element) -> int | None:
    """``element``'s stated ``extruder``, or ``None``. A value below 1 means "default"
    in Bambu Studio, the object's own, as `objects3mf._extruder` reads it."""
    for entry in element.findall("metadata"):
        if entry.get("key") == "extruder":
            value = entry.get("value") or ""
            slot = int(value) if value.isascii() and value.isdigit() else 0
            return slot if slot >= 1 else None
    return None


def _stated_extruders(obj: ET.Element) -> frozenset[int]:
    """The filaments ``obj``'s printed parts use (a part with no subtype, or
    ``normal_part``): each part's own ``extruder``, else the object's (#6781)."""
    own = _extruder(obj)
    parts = obj.findall("part")
    if not parts:
        return frozenset() if own is None else frozenset({own})
    stated = (
        e if (e := _extruder(part)) is not None else own
        for part in parts
        if part.get("subtype", "normal_part") == "normal_part"
    )
    return frozenset(slot for slot in stated if slot is not None)


def one_object_warnings(objects: Sequence[PlacedObject], plate: int) -> list[FilamentWarning]:
    """#6781: a by-object print of a plate that is one object of several colours. A
    template plate is written so, one part per colour, when its shells are one group,
    it holds a painted or negative part, or its shells pass `split.group_shells`' caps
    or the read budget's object count (`render/jobs.py` `template_objects`, #6245); a
    single part painted in several filaments counts the same (#6797). By
    object then has no effect: the slicer prints the plate layer by layer and changes
    filament on every layer. A warning, never a refusal."""
    if len(objects) != 1 or len(objects[0].extruders) < 2:
        return []
    obj = objects[0]
    return [
        FilamentWarning(
            kind="by-object-one-object",
            plate_id=plate,
            message=(
                f"Plate {plate}: printing by object has no effect here. {obj.name} is one "
                f"object with {len(obj.extruders)} colours, so the slicer prints it layer "
                "by layer and changes filament on every layer. To print the pieces one "
                "at a time, render each piece alone and Arrange them on a plate. Or print "
                "by layer."
            ),
        )
    ]


def check_plates(
    payload: bytes, plates: Sequence[int], clearance: Clearance | None
) -> tuple[dict[int, list[PlacedObject]], list[FilamentWarning]]:
    """Each of ``plates``' placed objects, each plate that is one object of several
    colours (:func:`one_object_warnings`, #6781) and, with a ``clearance``, what a
    by-object print of each would hit, naming the plate when there are several. The file
    is read and its pairs compared in one call, made off the event loop (#3251): the pairs
    are quadratic in a plate's objects. Raises as :func:`placed_objects_by_plate`."""
    by_plate = placed_objects_by_plate(payload, plates)
    several = len(plates) > 1
    warnings = [
        warning
        for plate in plates
        for warning in [
            *one_object_warnings(by_plate[plate], plate),
            *(
                []
                if clearance is None
                else clearance_warnings(
                    by_plate[plate], clearance, plate=plate if several else None
                )
            ),
        ]
    ]
    return by_plate, warnings


def _gap(a: PlacedObject, b: PlacedObject) -> float:
    """The distance between two footprints on the bed, 0 when they overlap."""
    dx = max(0.0, b.low[0] - a.high[0], a.low[0] - b.high[0])
    dy = max(0.0, b.low[1] - a.high[1], a.low[1] - b.high[1])
    return math.hypot(dx, dy)


def clearance_warnings(
    objects: Sequence[PlacedObject], clearance: Clearance, *, plate: int | None = None
) -> list[FilamentWarning]:
    """What a by-object print of ``objects`` would hit, as warnings (never refusals).
    One object, or none, clears everything: Bambu Studio holds the last object printed
    only to ``printable_height``, not to the lid (the module docstring's source, #3223),
    and one object is always the last. Of several, any may be printed last, so each is
    held to the lid: the check may warn where the slicer would not."""
    if len(objects) < 2:
        return []
    where = f"Plate {plate}: " if plate is not None else ""
    warnings: list[FilamentWarning] = []
    close = [
        (a, b, gap)
        for index, a in enumerate(objects)
        for b in objects[index + 1 :]
        if (gap := _gap(a, b)) < clearance.radius
    ]
    if close:
        a, b, gap = min(close, key=lambda pair: pair[2])
        more = f" (and {len(close) - 1} more pairs)" if len(close) > 1 else ""
        warnings.append(
            FilamentWarning(
                kind="sequence-clearance",
                message=(
                    f"{where}printing by object, {a.name} and {b.name} are {gap:.0f} mm "
                    f"apart{more}, and the toolhead needs {clearance.radius:g} mm around "
                    f"each object on a {clearance.model}. Move them apart, or print by layer."
                ),
            )
        )
    tall = [obj for obj in objects if obj.height > clearance.height_to_rod]
    if len(tall) > 1:
        warnings.append(
            FilamentWarning(
                kind="sequence-clearance",
                message=(
                    f"{where}printing by object, only one object may be taller than "
                    f"{clearance.height_to_rod:g} mm (the gantry), and {len(tall)} are: "
                    f"{', '.join(obj.name for obj in tall)}. Print by layer, or keep one "
                    "tall object."
                ),
            )
        )
    for obj in objects:
        if obj.height > clearance.height_to_lid:
            warnings.append(
                FilamentWarning(
                    kind="sequence-clearance",
                    message=(
                        f"{where}printing by object, {obj.name} is {obj.height:.0f} mm "
                        f"tall, past the {clearance.height_to_lid:g} mm the toolhead "
                        "clears under the lid. Print by layer."
                    ),
                )
            )
    return warnings
