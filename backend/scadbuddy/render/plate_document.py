"""The plate document (spec 2026-11-14-web-bambu-studio-design §6.1, #6275): an output's
plates, objects, parts, groups and settings as JSON, the 3MF written from it.

A document is stored as a blob beside the 3MF it was read from, and each part's mesh is
a blob of its own, which the document names by a ``{name, mediaType}`` pointer (repo rule
#2479: never bytes inside JSON). A mesh blob is a one-object 3MF package; its name is its
content key (``plate_mesh-<sha256>``), so equal meshes are one blob.

Ids are short and stable: ``o1``, ``o2``, … for objects, ``o1.p1``, … for an object's
parts, ``pl1``, … for plates. The writer states each in ``model_settings.config`` as a
``scadbuddy_id`` metadata entry beside Bambu Studio's own keys
([`bbs_3mf.cpp` `OBJECT_TAG`, `PART_TAG`, `METADATA_TAG`](https://github.com/bambulab/BambuStudio/blob/v02.08.02.61/src/libslic3r/Format/bbs_3mf.cpp#L200-L253)),
and the reader keeps a stated id. A file that states none (an older output, a library
file, a Bambu Studio project) gets ids in build order, so the same file reads to the same
ids every time.

What the reader keeps from a file Bambu Studio wrote: every volume and its subtype (a
modifier, a negative part, a support blocker or enforcer), every build item as an object
of its own (two instances of one object are two objects with equal parts), each object's
and part's metadata as its settings, each plate's metadata as its settings, and the
plate each item is on. A part's ``matrix`` and ``source_*`` metadata name where Bambu
Studio loaded it from: the reader drops them, and the writer writes none.
"""

from __future__ import annotations

import hashlib
import io
import json
import re
import zipfile
from collections.abc import Iterable, Mapping
from dataclasses import dataclass, replace
from typing import Annotated, Any, BinaryIO, Final, Literal

import numpy as np
import trimesh
from pydantic import BaseModel, Field

from scadbuddy.render.bambu3mf import (
    MODEL_SETTINGS_NAME,
    PRESET_PLACEHOLDER,
    PROJECT_SETTINGS_NAME,
    ROOT_MODEL_NAME,
    STL_COLOUR,
    ZIP_TIMESTAMP,
    PlateParts,
    _assemblies,
    _content_types,
    _model_rels,
    _number,
    _object_ids,
    _package_rels,
    model_settings,
    object_model,
    parse_model,
    project_settings,
    root_model,
)
from scadbuddy.render.objects3mf import ReadVolumes, read_volumes
from scadbuddy.render.plate import DEFAULT_PLATE, PlateGeometry
from scadbuddy.render.read_budget import ReadBudget
from scadbuddy.render.split import ColourPart, Paint

#: The blob kinds of a document and of a part's mesh (`store/content_models.py`).
DOCUMENT_KIND: Final = "plate_document"
MESH_KIND: Final = "plate_mesh"
DOCUMENT_MEDIA_TYPE = "application/json"
#: A mesh blob is a 3MF package of one object.
MESH_MEDIA_TYPE = "model/3mf"
#: The metadata key every id is written under.
ID_KEY = "scadbuddy_id"
#: An object's group, and that group's name (spec §6.1 ``groups``).
GROUP_KEY = "scadbuddy_group"
GROUP_NAME_KEY = "scadbuddy_group_name"

#: A transform as a 3MF writes it: ``m00 m01 m02 m10 m11 m12 m20 m21 m22 tx ty tz``, for
#: row vectors (``p' = p M + t``).
Matrix34 = Annotated[list[float], Field(min_length=12, max_length=12)]
VolumeType = Literal["part", "negative", "modifier", "support_blocker", "support_enforcer"]
IDENTITY34: tuple[float, ...] = (1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0)

#: Bambu Studio's part subtype for each volume type.
SUBTYPES: dict[str, str] = {
    "part": "normal_part",
    "negative": "negative_part",
    "modifier": "modifier_part",
    "support_blocker": "support_blocker",
    "support_enforcer": "support_enforcer",
}
_VOLUME_TYPES: dict[str, VolumeType] = {
    "normal_part": "part",
    "negative_part": "negative",
    "modifier_part": "modifier",
    "support_blocker": "support_blocker",
    "support_enforcer": "support_enforcer",
}

_OBJECT_ID = re.compile(r"o[1-9]\d{0,8}")
_PLATE_ID = re.compile(r"pl[1-9]\d{0,8}")
#: The metadata the document holds in fields of its own, or that names where Bambu Studio
#: loaded a part from: never a setting.
_OBJECT_FIELDS = frozenset({"name", "extruder", ID_KEY, GROUP_KEY, GROUP_NAME_KEY})
_PART_FIELDS = frozenset(
    {
        "name",
        "extruder",
        "matrix",
        ID_KEY,
        "source_file",
        "source_object_id",
        "source_volume_id",
        "source_offset_x",
        "source_offset_y",
        "source_offset_z",
        "source_in_inches",
        "source_in_meters",
    }
)
#: A plate's identity, and the files of the package it names, which a written document
#: does not carry.
_PLATE_FIELDS = frozenset(
    {
        "plater_id",
        "plater_name",
        "locked",
        ID_KEY,
        "thumbnail_file",
        "thumbnail_no_light_file",
        "top_file",
        "pick_file",
        "pattern_file",
        "pattern_bbox_file",
        "gcode_file",
    }
)


class BlobPointer(BaseModel):
    """A blob by its store key, and what its bytes are."""

    name: str
    mediaType: str  # noqa: N815


class DocPlate(BaseModel):
    id: str
    name: str | None = None
    #: The plate's index in the file it was read from (``plater_id``), as the library lists
    #: the file's plates (`bambu3mf.plates_of`); None for a plate the file does not number.
    index: int | None = None
    #: The plate's objects in print order: the order of the written ``<build>``.
    objects: list[str] = Field(default_factory=list)
    settings: dict[str, str] = Field(default_factory=dict)


class DocObject(BaseModel):
    id: str
    name: str
    #: Where its build item places it, in the project's coordinates.
    transform: Matrix34
    parts: list[str]
    settings: dict[str, str] = Field(default_factory=dict)
    group: str | None = None


class DocPart(BaseModel):
    id: str
    name: str
    mesh: BlobPointer
    volume_type: VolumeType = "part"
    #: The 1-based filament slot it prints with (Bambu Studio's ``extruder``).
    slot: int = Field(default=1, ge=1)
    #: Where it sits in its object.
    transform: Matrix34 = Field(default_factory=lambda: list(IDENTITY34))
    settings: dict[str, str] = Field(default_factory=dict)
    #: Where a rendered part came from (its piece key and colour), kept for a re-render.
    provenance: dict[str, str] | None = None


class DocGroup(BaseModel):
    id: str
    name: str | None = None
    objects: list[str] = Field(default_factory=list)


class PlateDocument(BaseModel):
    version: Literal[1] = 1
    plates: list[DocPlate]
    objects: dict[str, DocObject]
    parts: dict[str, DocPart]
    groups: dict[str, DocGroup] = Field(default_factory=dict)
    #: The colour of each filament slot, slot 1 first.
    filaments: list[str] = Field(default_factory=list)
    #: Whole-print keys over the project's process (#2998).
    process_overrides: dict[str, Any] = Field(default_factory=dict)


@dataclass(frozen=True)
class DocumentRead:
    """What :func:`read_document` read: the document, each mesh blob's bytes by the name
    its pointer gives (store them before the document), and the file's own
    ``project_settings.config``, to write the document back over it
    (:attr:`ProjectSettings.base`)."""

    document: PlateDocument
    meshes: dict[str, bytes]
    project: dict[str, object]


@dataclass(frozen=True)
class ProjectSettings:
    """What :func:`write_3mf` writes ``project_settings.config`` from, beside the
    document's filaments and ``process_overrides``. ``base`` is a source file's own
    settings (:attr:`DocumentRead.project`): another slicer's are kept, under the
    filament colours and the overrides; a ScadBuddy file's are its overrides already."""

    plate: PlateGeometry = DEFAULT_PLATE
    materials: Mapping[str, str] | None = None
    base: Mapping[str, object] | None = None
    model_name: str = "model"


def mesh_name(data: bytes) -> str:
    """A mesh blob's content key: the name its pointer gives."""
    return f"{MESH_KIND}-{hashlib.sha256(data).hexdigest()}"


def mesh_blob(mesh: trimesh.Trimesh, paint: tuple[str, ...] | None = None) -> bytes:
    """``mesh`` (and its faces' Bambu Studio painting) as a one-object 3MF package.
    The same mesh is always the same bytes."""
    part = ColourPart(0, "mesh", STL_COLOUR, mesh, Paint(paint, ()) if paint else None)
    item = ' <build>\n  <item objectid="1"/>\n </build>'
    model = object_model(part, 1).replace(" <build/>", item)
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as archive:
        for name, text in (
            ("[Content_Types].xml", _content_types(covers=False)),
            ("_rels/.rels", _package_rels(covers=False)),
            (ROOT_MODEL_NAME, model),
        ):
            archive.writestr(zipfile.ZipInfo(name, date_time=ZIP_TIMESTAMP), text)
    return out.getvalue()


def read_mesh(data: bytes) -> tuple[trimesh.Trimesh, tuple[str, ...] | None]:
    """A mesh blob's mesh and painting (:func:`mesh_blob`)."""
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        parsed = parse_model(archive, ROOT_MODEL_NAME)
    [arrays] = parsed.meshes.values()
    mesh = trimesh.Trimesh(vertices=arrays.vertices, faces=arrays.faces, process=False)
    return mesh, arrays.paint


def _matrix34(matrix: np.ndarray) -> list[float]:
    """A 4x4 for column vectors as the 3MF's 12 numbers."""
    return [float(v) for v in (*matrix[:3, :3].T.ravel(), *matrix[:3, 3])]


def _transform_text(values: Iterable[float]) -> str:
    return " ".join(_number(value) for value in values)


def _settings(metadata: Mapping[str, str], reserved: frozenset[str]) -> dict[str, str]:
    return {key: value for key, value in metadata.items() if key not in reserved}


def _next_id(prefix: str, taken: set[str]) -> str:
    number = 1
    while f"{prefix}{number}" in taken:
        number += 1
    taken.add(f"{prefix}{number}")
    return f"{prefix}{number}"


def _claim(stated: str | None, pattern: re.Pattern[str], taken: set[str]) -> str | None:
    if stated is None or not pattern.fullmatch(stated) or stated in taken:
        return None
    taken.add(stated)
    return stated


def read_document(threemf: bytes | BinaryIO, budget: ReadBudget | None = None) -> DocumentRead:
    """The plate document of a 3MF, read within ``budget`` (the defaults when None).
    Raises `UnreadableObjectsError` for a file whose objects cannot be read."""
    read = read_volumes(threemf, budget)
    filaments = list(read.filaments)
    instances = read.instances
    taken: set[str] = set()
    # Stated ids are claimed first, so a new id never takes one a later object states.
    claimed = [_claim(i.metadata.get(ID_KEY), _OBJECT_ID, taken) for i in instances]
    object_ids = [found or _next_id("o", taken) for found in claimed]
    meshes: dict[str, bytes] = {}
    objects: dict[str, DocObject] = {}
    parts: dict[str, DocPart] = {}
    groups: dict[str, DocGroup] = {}
    for instance, object_id in zip(instances, object_ids, strict=True):
        part_taken: set[str] = set()
        pattern = re.compile(re.escape(object_id) + r"\.p[1-9]\d{0,8}")
        stated = [_claim(v.metadata.get(ID_KEY), pattern, part_taken) for v in instance.volumes]
        part_ids: list[str] = []
        for volume, found in zip(instance.volumes, stated, strict=True):
            part_id = found or _next_id(f"{object_id}.p", part_taken)
            if volume.extruder is not None:
                slot = volume.extruder
            else:
                # Coloured by its materials: one slot per colour, in the order they come.
                if volume.colour not in filaments:
                    filaments.append(volume.colour)
                slot = filaments.index(volume.colour) + 1
            data = mesh_blob(volume.mesh, volume.paint.codes if volume.paint else None)
            name = mesh_name(data)
            meshes[name] = data
            parts[part_id] = DocPart(
                id=part_id,
                name=volume.metadata.get("name") or instance.name,
                mesh=BlobPointer(name=name, mediaType=MESH_MEDIA_TYPE),
                volume_type=_VOLUME_TYPES.get(volume.subtype, "part"),
                slot=slot,
                transform=_matrix34(volume.transform),
                settings=_settings(volume.metadata, _PART_FIELDS),
            )
            part_ids.append(part_id)
        group = instance.metadata.get(GROUP_KEY) or None
        if group is not None:
            entry = groups.setdefault(
                group, DocGroup(id=group, name=instance.metadata.get(GROUP_NAME_KEY) or None)
            )
            entry.objects.append(object_id)
        objects[object_id] = DocObject(
            id=object_id,
            name=instance.name,
            transform=_matrix34(instance.transform),
            parts=part_ids,
            settings=_settings(instance.metadata, _OBJECT_FIELDS),
            group=group,
        )
    plates = _plates(read, object_ids)
    return DocumentRead(
        PlateDocument(
            plates=plates,
            objects=objects,
            parts=parts,
            groups=groups,
            filaments=filaments,
            process_overrides=_overrides(read.project),
        ),
        meshes,
        read.project,
    )


def _plates(read: ReadVolumes, object_ids: list[str]) -> list[DocPlate]:
    """The file's plates in ``plater_id`` order, each object on the plate that holds its
    instance, in build order; an object no plate holds goes on the first. A plate that
    holds no object is left out, as `write_3mf` writes none (the others keep the ids they
    take with it counted)."""
    taken: set[str] = set()
    found = sorted(read.plates, key=lambda plate: plate.index)
    if not found:
        return [DocPlate(id="pl1", objects=list(object_ids))]
    ids = [_claim(p.metadata.get(ID_KEY), _PLATE_ID, taken) for p in found]
    plates = [
        DocPlate(
            id=stated or _next_id("pl", taken),
            name=plate.metadata.get("plater_name") or None,
            index=plate.index,
            settings=_settings(plate.metadata, _PLATE_FIELDS),
        )
        for plate, stated in zip(found, ids, strict=True)
    ]
    for instance, object_id in zip(read.instances, object_ids, strict=True):
        pair = (instance.object_id, instance.instance)
        index = next((n for n, plate in enumerate(found) if pair in plate.holds), 0)
        plates[index].objects.append(object_id)
    return [plate for plate in plates if plate.objects] or plates[:1]


def _own_keys() -> frozenset[str]:
    """The keys ScadBuddy's writer states in ``project_settings.config`` for any file."""
    own = json.loads(project_settings(["#000000"], [], DEFAULT_PLATE))
    return frozenset(own) | {"filament_type", "wipe_tower_x", "wipe_tower_y"}


def _overrides(project: Mapping[str, object]) -> dict[str, Any]:
    """The whole-print keys a file ScadBuddy wrote states over its own (its
    ``print_settings_id`` is ScadBuddy's placeholder). Another slicer's file has a whole
    process of its own, which is its base, not overrides: none."""
    if project.get("print_settings_id") != PRESET_PLACEHOLDER:
        return {}
    own = _own_keys()
    return {key: value for key, value in project.items() if key not in own}


def _check(doc: PlateDocument) -> None:
    placed: list[str] = [object_id for plate in doc.plates for object_id in plate.objects]
    if len(placed) != len(set(placed)):
        raise ValueError("an object is placed twice: each object goes on one plate, once")
    if set(placed) != set(doc.objects):
        missing = sorted(set(doc.objects) - set(placed)) or sorted(set(placed) - set(doc.objects))
        raise ValueError(f"objects {missing} are not both on a plate and in the document")
    for obj in doc.objects.values():
        if not obj.parts:
            raise ValueError(f"object {obj.id} has no parts")
        for part_id in obj.parts:
            if part_id not in doc.parts:
                raise ValueError(f"object {obj.id} names part {part_id}, which is not there")
            if doc.parts[part_id].slot > max(len(doc.filaments), 1):
                raise ValueError(
                    f"part {part_id} prints with slot {doc.parts[part_id].slot},"
                    f" and the document has {len(doc.filaments)} filaments"
                )
    for plate in doc.plates:
        if not plate.objects:
            raise ValueError(f"plate {plate.id} has no objects")


def write_3mf(
    doc: PlateDocument,
    out: BinaryIO,
    *,
    meshes: Mapping[str, bytes],
    project: ProjectSettings | None = None,
) -> None:
    """Write ``doc`` as a Bambu Studio 3MF to ``out``, its parts' meshes from
    ``meshes`` (by pointer name). Each plate's objects are its ``<build>`` items in the
    plate's order; every object, part and plate states its id. Raises `ValueError` for a
    document it cannot write (an object on no plate, a part it lacks, an empty plate)."""
    settings = project or ProjectSettings()
    _check(doc)
    colours = list(doc.filaments) or [STL_COLOUR]
    plates: list[PlateParts] = []
    for plate in doc.plates:
        members: list[ColourPart] = []
        extruders: list[int] = []
        owners: list[int] = []
        for number, object_id in enumerate(plate.objects, start=1):
            for part_id in doc.objects[object_id].parts:
                part = doc.parts[part_id]
                mesh, paint = read_mesh(meshes[part.mesh.name])
                members.append(
                    ColourPart(
                        part.slot - 1,
                        part.name,
                        colours[part.slot - 1],
                        mesh,
                        Paint(paint, tuple(colours)) if paint else None,
                        negative=part.volume_type == "negative",
                    )
                )
                extruders.append(part.slot)
                owners.append(number)
        names = tuple(doc.objects[object_id].name for object_id in plate.objects)
        plates.append(PlateParts(tuple(members), tuple(extruders), tuple(owners), names))
    assemblies = [
        [
            _stated(assembly, doc, object_id)
            for assembly, object_id in zip(each, plate.objects, strict=True)
        ]
        for each, plate in zip(_assemblies(plates), doc.plates, strict=True)
    ]
    ids = _object_ids(plates)
    model_name = settings.model_name
    entries = [
        ("[Content_Types].xml", _content_types(covers=False)),
        ("_rels/.rels", _package_rels(covers=False)),
        (
            ROOT_MODEL_NAME,
            root_model(
                plates, model_name, [(0.0, 0.0, 0.0)] * len(plates), assemblies_by_plate=assemblies
            ),
        ),
        ("3D/_rels/3dmodel.model.rels", _model_rels(ids[-1].stop - 1)),
        *(
            (f"3D/Objects/object_{index}.model", object_model(part, index))
            for each, numbers in zip(plates, ids, strict=True)
            for index, part in zip(numbers, each.parts, strict=True)
        ),
        (
            MODEL_SETTINGS_NAME,
            model_settings(
                plates,
                model_name,
                covers=False,
                assemblies_by_plate=assemblies,
                plate_names=[plate.name or "" for plate in doc.plates],
                plate_metadata=[
                    ((ID_KEY, plate.id), *plate.settings.items()) for plate in doc.plates
                ],
            ),
        ),
        (PROJECT_SETTINGS_NAME, _project_settings(doc, colours, settings)),
    ]
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as archive:
        for name, payload in entries:
            archive.writestr(zipfile.ZipInfo(name, date_time=ZIP_TIMESTAMP), payload)


def _stated(assembly: Any, doc: PlateDocument, object_id: str) -> Any:
    """``assembly`` with the document's own transforms, subtypes, ids and settings."""
    obj = doc.objects[object_id]
    parts = [doc.parts[part_id] for part_id in obj.parts]
    group = doc.groups.get(obj.group) if obj.group is not None else None
    grouped: tuple[tuple[str, str], ...] = ()
    if obj.group is not None:
        grouped = ((GROUP_KEY, obj.group),)
        if group is not None and group.name:
            grouped += ((GROUP_NAME_KEY, group.name),)
    return replace(
        assembly,
        transform=_transform_text(obj.transform),
        part_transforms=tuple(_transform_text(part.transform) for part in parts),
        subtypes=tuple(SUBTYPES[part.volume_type] for part in parts),
        metadata=((ID_KEY, object_id), *grouped, *obj.settings.items()),
        part_metadata=tuple(((ID_KEY, part.id), *part.settings.items()) for part in parts),
    )


def _project_settings(doc: PlateDocument, colours: list[str], settings: ProjectSettings) -> str:
    """ScadBuddy's required keys, under another slicer's base, under the document's
    filament colours and its overrides."""
    written: dict[str, Any] = json.loads(
        project_settings(colours, [], settings.plate, settings.materials)
    )
    base = settings.base or {}
    if base.get("print_settings_id") != PRESET_PLACEHOLDER:
        written.update(base)
    written["filament_colour"] = list(colours)
    written.update(doc.process_overrides)
    return json.dumps(written, indent=4) + "\n"
