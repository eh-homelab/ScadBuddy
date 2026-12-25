from __future__ import annotations

import io
import json
import math
import os
import re
import tempfile
import uuid
import zipfile
import zlib
from array import array
from collections import Counter
from collections.abc import Callable, Collection, Iterator, Mapping, Sequence
from dataclasses import dataclass, replace
from pathlib import Path
from typing import IO, Any, Literal
from xml.etree import ElementTree as ET
from xml.sax.saxutils import escape, quoteattr

import numpy as np
import trimesh

from scadbuddy.render.file_facts import Kept
from scadbuddy.render.paint import MAX_CODE_DIGITS, DistinctCodes, states
from scadbuddy.render.plate import (
    DEFAULT_PLATE,
    Placement,
    PlateFitError,
    PlateGeometry,
    TowerSettings,
    centre_on_plate,
    place_on_plate,
)
from scadbuddy.render.split import PAINT_ATTRIBUTE, ColourPart
from scadbuddy.render.thumbnail import PlateThumbnails
from scadbuddy.render.zipcopy import ENCRYPTED, copy_raw, raw_copy_checked

#: Bambu Studio reads ``Metadata/project_settings.config`` only when the root
#: model's ``Application`` metadata starts with ``BambuStudio-``; otherwise
#: ``_load_model_from_file`` sets ``dont_load_config`` and drops the whole file,
#: which is why the prime-tower position we compute used to be ignored (#110).
#:
#: The version claimed is the *oldest* one that triggers none of the importer's
#: compatibility paths: ``BambuStudio.cpp`` translates old configs below 1.5.9,
#: regenerates thumbnails below 1.5.9, keeps old params below 2.0.0, disables
#: wrapping detection below 2.2.0 and resets ``skirt_per_object`` below 2.7.0.
#: Claiming 2.7.0 exactly clears all five, and claiming no more than that means
#: a CLI older than the one we tested still accepts the file — the newer-file
#: check at ``BambuStudio.cpp:1951`` only rejects files *ahead* of the reader.
BAMBU_APPLICATION = "BambuStudio-02.07.00.00"

CORE_NS = "http://schemas.microsoft.com/3dmanufacturing/core/2015/02"
PRODUCTION_NS = "http://schemas.microsoft.com/3dmanufacturing/production/2015/06"
MODEL_RELATIONSHIP = "http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"
MODEL_CONTENT_TYPE = "application/vnd.ms-package.3dmanufacturing-3dmodel+xml"
RELS_CONTENT_TYPE = "application/vnd.openxmlformats-package.relationships+xml"
PNG_CONTENT_TYPE = "image/png"

# The cover-image relationships Bambu Studio writes into `_rels/.rels`. The
# first is OPC's own; the other two are Bambu's, and are what the printer and
# the handheld app read. Ids 1, 2, 4, 5 with 3 skipped is Studio's own
# numbering (`_add_relationships_file_to_archive` in `bbs_3mf.cpp`) — kept
# because a reader that pattern-matches on them should find what it expects.
THUMBNAIL_RELATIONSHIP = (
    "http://schemas.openxmlformats.org/package/2006/relationships/metadata/thumbnail"
)
COVER_MIDDLE_RELATIONSHIP = "http://schemas.bambulab.com/package/2021/cover-thumbnail-middle"
COVER_SMALL_RELATIONSHIP = "http://schemas.bambulab.com/package/2021/cover-thumbnail-small"

# Plate 1's cover images. These names are Bambu Studio's formats
# (`THUMBNAIL_FILE_FORMAT` and friends in `bbs_3mf.hpp`) with the plate index
# substituted (`cover_names` for any other plate), and `PLATE_THUMBNAIL` is the
# entry Bambuddy's `ThreeMFParser` reads for a library file's `thumbnail_path`.
PLATE_THUMBNAIL = "Metadata/plate_1.png"
PLATE_THUMBNAIL_SMALL = "Metadata/plate_1_small.png"
PLATE_TOP = "Metadata/top_1.png"
PLATE_PICK = "Metadata/pick_1.png"

#: ``LOGICAL_PART_PLATE_GAP`` in Bambu Studio's ``PartPlate.cpp``: each plate of a
#: project sits a fifth of a bed beyond the one before it (spec §6.4).
PLATE_GAP = 1.0 / 5.0


def cover_names(index: int) -> tuple[str, str, str, str]:
    """Plate ``index``'s cover entries: the image, its small copy, the top view and
    the pick map, in :class:`~scadbuddy.render.thumbnail.PlateThumbnails` order."""
    return (
        f"Metadata/plate_{index}.png",
        f"Metadata/plate_{index}_small.png",
        f"Metadata/top_{index}.png",
        f"Metadata/pick_{index}.png",
    )


def plate_columns(count: int) -> int:
    """How many plates wide Bambu Studio lays ``count`` plates out.

    ``compute_colum_count`` in ``PartPlate.hpp``, transcribed: the square root,
    rounded, and one more when rounding went down."""
    value = math.sqrt(count)
    rounded = math.floor(value + 0.5)
    return rounded + 1 if value > rounded else rounded


def plate_origin(index: int, count: int, plate: PlateGeometry) -> tuple[float, float]:
    """Where plate ``index`` (1-based) of ``count`` sits in the project's coordinates.

    ``PartPlateList::compute_shape_position``: columns to the right, rows towards
    -Y, one bed plus :data:`PLATE_GAP` apart. The bed is ``printable_area``'s
    extent, which the CLI holds as whole millimetres (``int``). Bambu Studio puts
    an object on the plate whose area it overlaps, so this is what decides which
    plate a part prints on — the ``<plate>`` list does not (spec §6.4).
    """
    columns = plate_columns(count)
    row, column = divmod(index - 1, columns)
    width, depth = int(plate.size[0]), int(plate.size[1])
    return (column * width * (1.0 + PLATE_GAP), -row * depth * (1.0 + PLATE_GAP))


UUID_NAMESPACE = uuid.UUID("2f0c5f8e-6c1a-5d3b-9a7f-4f2d8b1c6e30")
ZIP_TIMESTAMP = (1980, 1, 1, 0, 0, 0)
IDENTITY = "1 0 0 0 1 0 0 0 1 0 0 0"
ROOT_MODEL_NAME = "3D/3dmodel.model"
PROJECT_SETTINGS_NAME = "Metadata/project_settings.config"


def _uuid(model_name: str, tag: str) -> str:
    return str(uuid.uuid5(UUID_NAMESPACE, f"scadbuddy/{model_name}/{tag}"))


def _number(value: float) -> str:
    text = f"{value:.6f}".rstrip("0").rstrip(".")
    return "0" if text in ("", "-0") else text


def _mirror_plane(part: ColourPart) -> float | None:
    """For a part whose painting's corners run against its faces (`Paint.reversed`,
    #4015): twice the x of the plane through its box's centre, which its object file is
    stored mirrored about and its component mirrors it back about. ``None`` for any
    other part, stored as it is with an identity component.

    Bambu Studio keeps a mirror in a transform and paints the mesh as stored, so a part
    stored mirrored back has its faces in its codes' corner order, facing out, and the
    component puts it where it prints. About its own box's centre, so the stored box is
    the part's box: what the placement and :func:`_written_extents` read."""
    if part.paint is None or not part.paint.reversed or not len(part.mesh.vertices):
        return None
    xs = np.asarray(part.mesh.vertices)[:, 0]
    return float(xs.min() + xs.max())


def _component_transform(part: ColourPart) -> str:
    plane = _mirror_plane(part)
    return IDENTITY if plane is None else f"-1 0 0 0 1 0 0 0 1 {_number(plane)} 0 0"


def object_model(part: ColourPart, object_id: int) -> str:
    points = np.asarray(part.mesh.vertices)
    faces = np.asarray(part.mesh.faces)
    plane = _mirror_plane(part)
    if plane is not None:
        points = points * np.array([-1.0, 1.0, 1.0]) + np.array([plane, 0.0, 0.0])
        faces = faces[:, ::-1]
    vertices = "".join(
        f'\n     <vertex x="{_number(v[0])}" y="{_number(v[1])}" z="{_number(v[2])}"/>'
        for v in points
    )
    codes = part.paint.codes if part.paint is not None else ("",) * len(part.mesh.faces)
    if len(codes) != len(part.mesh.faces):
        raise ValueError(f"part {part.name!r} has paint for another number of faces")
    triangles = "".join(
        f'\n     <triangle v1="{f[0]}" v2="{f[1]}" v3="{f[2]}"'
        + (f' {PAINT_ATTRIBUTE}="{code}"' if code else "")
        + "/>"
        for f, code in zip(faces, codes, strict=True)
    )
    return (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        f'<model unit="millimeter" xml:lang="en-US" xmlns="{CORE_NS}" xmlns:p="{PRODUCTION_NS}">\n'
        " <resources>\n"
        f'  <object id="{object_id}" name={quoteattr(part.name)} type="model">\n'
        f"   <mesh>\n    <vertices>{vertices}\n    </vertices>\n"
        f"    <triangles>{triangles}\n    </triangles>\n"
        "   </mesh>\n"
        "  </object>\n"
        " </resources>\n"
        " <build/>\n"
        "</model>\n"
    )


def model_bounds(parts: Sequence[ColourPart]) -> np.ndarray:
    """The ``(2, 3)`` min/max box every part shares, in the meshes' coordinates: those
    that print, since a negative part is cut out."""
    printed = [part for part in parts if not part.negative] or list(parts)
    bounds = np.array([part.mesh.bounds for part in printed])
    return np.array([bounds[:, 0, :].min(axis=0), bounds[:, 1, :].max(axis=0)])


@dataclass(frozen=True)
class PlateParts:
    """One plate of a 3MF: its colour parts, and the 1-based extruder each prints
    with — an index into the file's one filament list, which every plate shares
    (spec §6.4)."""

    parts: tuple[ColourPart, ...]
    extruders: tuple[int, ...]
    #: The 1-based object each part belongs to (#956): a template's declared object, or
    #: a packed copy. Empty means one object, every part in it. The numbers need not
    #: start at 1 or be dense (plate 2 may hold only object 3, #3219): the writer numbers
    #: a plate's objects densely, in first-seen order.
    objects: tuple[int, ...] = ()
    #: Each object's name, in the order its number first appears in ``objects`` (#3212):
    #: Arrange names a packed copy after its piece. Empty: each is named after the model.
    names: tuple[str, ...] = ()

    def __post_init__(self) -> None:
        if not self.parts:
            raise ValueError("a plate needs at least one colour part")
        if len(self.parts) != len(self.extruders):
            raise ValueError("a plate needs one extruder per colour part")
        if not self.objects:
            object.__setattr__(self, "objects", (1,) * len(self.parts))
        if len(self.objects) != len(self.parts):
            raise ValueError("a plate needs one object number per colour part")
        if self.names and len(self.names) != len(set(self.objects)):
            raise ValueError(
                "a plate's names need one name per object, in the order each object's"
                " number first appears"
            )

    @property
    def filaments(self) -> int:
        """How many filaments this plate prints with, which sizes its prime tower
        (#6735). A painted part prints with its painting's filaments too (#1965), but a
        painting only in filaments the plate already uses adds none (#2108). The
        painting must be numbered against the file's filament list, as
        `write_plates_3mf` renumbers it before asking."""
        used = set(self.extruders)
        for part in self.parts:
            if part.paint is not None:
                used.update(
                    state for code in set(part.paint.codes) if code for state in states(code)
                )
        return len(used)

    @property
    def tower(self) -> bool:
        """Whether this plate needs a prime tower: only when it uses more than one
        filament (:attr:`filaments`). One colour prints without one, so reserving room
        would refuse plates that are perfectly printable."""
        return self.filaments > 1


def single_plate(parts: Sequence[ColourPart]) -> PlateParts:
    """``parts`` as the one plate of an ordinary render: extruder N is part N."""
    return PlateParts(tuple(parts), tuple(range(1, len(parts) + 1)))


def _placement(
    bounds: np.ndarray, plate: PlateGeometry, *, tower: bool, settings: TowerSettings
) -> Placement:
    try:
        return place_on_plate(bounds, plate, tower=tower, settings=settings)
    except PlateFitError:
        # "No printer chosen" is a property of the plate, not of which object was
        # passed. An identity test against the shared singleton would silently
        # take the hard-refuse branch for an equivalent fallback built any other
        # way, with neither a type error nor a failing test to catch it.
        if plate.model is not None:
            raise
        # Nobody chose the fallback plate, so it is not grounds for refusing a
        # render. ``replate_3mf`` re-checks against the printer that is chosen.
        return centre_on_plate(bounds, plate)


def _numbered(tag: str, plate_index: int) -> str:
    """A per-plate UUID tag. Plate 1 keeps the bare tag, so a one-plate file is
    byte-for-byte what it was before plates were numbered."""
    return tag if plate_index == 1 else f"{tag}-{plate_index}"


def _assembly_name(model_name: str, plate_index: int, count: int) -> str:
    return model_name if count == 1 else f"{model_name} (plate {plate_index})"


def _object_ids(plates: Sequence[PlateParts]) -> list[range]:
    """The ``object_N`` ids each plate's parts take, numbered across plates."""
    ranges: list[range] = []
    first = 1
    for plate in plates:
        ranges.append(range(first, first + len(plate.parts)))
        first += len(plate.parts)
    return ranges


@dataclass(frozen=True)
class _Assembly:
    """One object of a plate as the writer emits it (#956): its id, its 1-based number
    on the plate, the number `PlateParts.objects` gave it, its name if the plate names
    it, and the ``object_N`` ids, parts and extruders of its colour parts."""

    id: int
    plate_index: int
    number: int
    count: int
    declared: int
    label: str | None
    part_ids: tuple[int, ...]
    parts: tuple[ColourPart, ...]
    extruders: tuple[int, ...]
    #: Its build item's whole transform, 12 numbers in the 3MF's order, when it states
    #: its own (a plate document's object, #6275); ``None``: the plate's offset.
    transform: str | None = None
    #: Each part's component transform when it states its own; empty:
    #: `_component_transform`.
    part_transforms: tuple[str, ...] = ()
    #: Each part's Bambu Studio subtype when it states its own; empty: `_subtype`.
    subtypes: tuple[str, ...] = ()
    #: ``model_settings.config`` metadata written after the object's name and extruder.
    metadata: tuple[tuple[str, str], ...] = ()
    #: Each part's metadata written after its name and extruder; empty: none.
    part_metadata: tuple[tuple[tuple[str, str], ...], ...] = ()

    def tag(self, tag: str) -> str:
        """Its UUID tag: a plate's first object keeps the plate's, so a file of one
        object per plate is byte-for-byte what it was before objects (#956)."""
        numbered = _numbered(tag, self.plate_index)
        return numbered if self.number == 1 else f"{numbered}-object-{self.number}"

    def name(self, model_name: str, plates: int) -> str:
        """The plate's name for it (#3212), else the model's, numbered by plate when
        there are several and, when the plate holds several objects, by the number the
        template declared it with (#3219)."""
        if self.label is not None:
            return self.label
        name = _assembly_name(model_name, self.plate_index, plates)
        return name if self.count == 1 else f"{name} (object {self.declared})"


def _assemblies(plates: Sequence[PlateParts]) -> list[list[_Assembly]]:
    """Each plate's objects, one assembly per distinct ``PlateParts.objects`` number,
    in first-seen order, the Nth taking ``PlateParts.names[N-1]`` when the plate names
    them. Assembly ids follow the part ids, counted across plates."""
    next_id = sum(len(plate.parts) for plate in plates) + 1
    result: list[list[_Assembly]] = []
    for plate_index, (plate, ids) in enumerate(
        zip(plates, _object_ids(plates), strict=True), start=1
    ):
        numbers = list(dict.fromkeys(plate.objects))
        assemblies: list[_Assembly] = []
        for position, number in enumerate(numbers, start=1):
            members = [
                (part_id, part, extruder)
                for part_id, part, extruder, owner in zip(
                    ids, plate.parts, plate.extruders, plate.objects, strict=True
                )
                if owner == number
            ]
            assemblies.append(
                _Assembly(
                    id=next_id,
                    plate_index=plate_index,
                    number=position,
                    count=len(numbers),
                    declared=number,
                    label=plate.names[position - 1] if plate.names else None,
                    part_ids=tuple(m[0] for m in members),
                    parts=tuple(m[1] for m in members),
                    extruders=tuple(m[2] for m in members),
                )
            )
            next_id += 1
        result.append(assemblies)
    return result


def root_model(
    plates: Sequence[PlateParts],
    model_name: str,
    offsets: Sequence[Sequence[float]],
    *,
    assemblies_by_plate: Sequence[Sequence[_Assembly]] | None = None,
) -> str:
    """The package's root model: each plate's objects and their build items.

    ``assemblies_by_plate`` is for :func:`write_plates_3mf` and the plate document's
    writer (`plate_document.write_3mf`), which pass the one list they give both files so
    they number the objects alike; any other caller leaves it out and the objects are
    numbered from ``plates``."""
    objects: list[str] = []
    items: list[str] = []
    each_plate = _assemblies(plates) if assemblies_by_plate is None else assemblies_by_plate
    for assemblies, offset in zip(each_plate, offsets, strict=True):
        translation = " ".join(_number(value) for value in offset)
        for assembly in assemblies:
            transforms = assembly.part_transforms or tuple(
                _component_transform(part) for part in assembly.parts
            )
            components = "".join(
                f'\n    <component p:path="/3D/Objects/object_{index}.model" objectid="{index}"'
                f' p:UUID="{_uuid(model_name, f"component-{index}")}"'
                f' transform="{transform}"/>'
                for index, transform in zip(assembly.part_ids, transforms, strict=True)
            )
            name = assembly.name(model_name, len(plates))
            objects.append(
                f'  <object id="{assembly.id}" name={quoteattr(name)} type="model"'
                f' p:UUID="{_uuid(model_name, assembly.tag("assembly"))}">\n'
                f"   <components>{components}\n   </components>\n"
                "  </object>\n"
            )
            # Every object of a plate is moved by the plate's one offset: the template
            # drew them where they sit relative to each other.
            placed = assembly.transform or f"1 0 0 0 1 0 0 0 1 {translation}"
            items.append(
                f'  <item objectid="{assembly.id}" transform="{placed}"'
                f' printable="1" p:UUID="{_uuid(model_name, assembly.tag("item"))}"/>\n'
            )
    return (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        f'<model unit="millimeter" xml:lang="en-US" xmlns="{CORE_NS}" xmlns:p="{PRODUCTION_NS}">\n'
        f' <metadata name="Application">{BAMBU_APPLICATION}</metadata>\n'
        ' <metadata name="BambuStudio:3mfVersion">1</metadata>\n'
        ' <metadata name="Origin">ScadBuddy</metadata>\n'
        f' <metadata name="Title">{escape(model_name)}</metadata>\n'
        " <resources>\n"
        f"{''.join(objects)}"
        " </resources>\n"
        f' <build p:UUID="{_uuid(model_name, "build")}">\n'
        f"{''.join(items)}"
        " </build>\n"
        "</model>\n"
    )


def _subtype(part: ColourPart) -> str:
    """Bambu Studio's part subtype: a negative part is cut out of its object (#1863)."""
    return "negative_part" if part.negative else "normal_part"


def _metadata_entries(entries: Sequence[tuple[str, str]], indent: str) -> str:
    return "".join(
        f"{indent}<metadata key={quoteattr(key)} value={quoteattr(value)}/>\n"
        for key, value in entries
    )


def model_settings(
    plates: Sequence[PlateParts],
    model_name: str,
    *,
    covers: bool,
    assemblies_by_plate: Sequence[Sequence[_Assembly]] | None = None,
    plate_names: Sequence[str] | None = None,
    plate_metadata: Sequence[Sequence[tuple[str, str]]] | None = None,
) -> str:
    """``Metadata/model_settings.config``: each object's parts and extruders, and each
    plate.

    ``assemblies_by_plate`` is for :func:`write_plates_3mf` and the plate document's
    writer (`plate_document.write_3mf`), which pass the one list they give both files so
    they number the objects alike; any other caller leaves it out and the objects are
    numbered from ``plates``. ``plate_names`` and ``plate_metadata`` are the document's
    own, one per plate: each plate's ``plater_name``, and the metadata written after
    its ``locked``."""
    objects: list[str] = []
    plate_entries: list[str] = []
    each_plate = _assemblies(plates) if assemblies_by_plate is None else assemblies_by_plate
    for plate_index, assemblies in enumerate(each_plate, start=1):
        instances: list[str] = []
        for assembly in assemblies:
            subtypes = assembly.subtypes or tuple(_subtype(part) for part in assembly.parts)
            extras = assembly.part_metadata or tuple(() for _ in assembly.parts)
            entries = "".join(
                f'  <part id="{index}" subtype="{subtype}">\n'
                f'   <metadata key="name" value={quoteattr(part.name)}/>\n'
                f'   <metadata key="extruder" value="{extruder}"/>\n'
                f"{_metadata_entries(extra, '   ')}"
                "  </part>\n"
                for index, part, extruder, subtype, extra in zip(
                    assembly.part_ids,
                    assembly.parts,
                    assembly.extruders,
                    subtypes,
                    extras,
                    strict=True,
                )
            )
            name = assembly.name(model_name, len(plates))
            objects.append(
                f' <object id="{assembly.id}">\n'
                f'  <metadata key="name" value={quoteattr(name)}/>\n'
                f'  <metadata key="extruder" value="{assembly.extruders[0]}"/>\n'
                f"{_metadata_entries(assembly.metadata, '  ')}"
                f"{entries}"
                " </object>\n"
            )
            instances.append(
                "  <model_instance>\n"
                f'   <metadata key="object_id" value="{assembly.id}"/>\n'
                '   <metadata key="instance_id" value="0"/>\n'
                "  </model_instance>\n"
            )
        # A plate of several objects is named as a plate, not as every object's name
        # joined (#2874 review: a 20-copy plate). One object leaves it to Bambu Studio,
        # as the file always did.
        plater_name = (
            plate_names[plate_index - 1]
            if plate_names is not None
            else _assembly_name(model_name, plate_index, len(plates))
            if len(assemblies) > 1
            else ""
        )
        plate_entries.append(
            " <plate>\n"
            f'  <metadata key="plater_id" value="{plate_index}"/>\n'
            f'  <metadata key="plater_name" value={quoteattr(plater_name)}/>\n'
            '  <metadata key="locked" value="false"/>\n'
            f"{_metadata_entries(plate_metadata[plate_index - 1], '  ') if plate_metadata else ''}"
            f"{_cover_metadata(plate_index) if covers else ''}"
            f"{''.join(instances)}"
            " </plate>\n"
        )
    return (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        "<config>\n"
        f"{''.join(objects)}"
        f"{''.join(plate_entries)}"
        "</config>\n"
    )


def _cover_metadata(plate_index: int) -> str:
    thumbnail, _small, top, pick = cover_names(plate_index)
    return (
        f'  <metadata key="thumbnail_file" value="{thumbnail}"/>\n'
        f'  <metadata key="top_file" value="{top}"/>\n'
        f'  <metadata key="pick_file" value="{pick}"/>\n'
    )


#: Options ``BambuStudio.cpp`` dereferences without a null check once a 3MF
#: identifies as a BambuStudio project. ``printer_settings_id`` and
#: ``print_settings_id`` are read at line 2009-2010, ``filament_settings_id``
#: and ``nozzle_diameter`` right after, and ``printable_height`` through
#: ``config.opt_float`` at line 2095. A missing one is not a validation error —
#: it is a segfault before slicing starts, which is what made the naive "just
#: set the Application tag" attempt look like a dead end (#110).
#:
#: The CLI reads them into ``current_*``/``old_*`` locals used for reporting and
#: compatibility comparisons only; the settings actually sliced with come from
#: ``--load-settings``/``--load-filaments``. Measured: placeholder ids, a
#: deliberately wrong nozzle diameter (0.4 while slicing 0.2) and a wrong
#: printable height all produce byte-identical results. So ScadBuddy states what
#: it knows and names itself for the rest — it owns no slicer settings. What it
#: knows includes the printer a file is laid out for, named as Bambu Studio names
#: it (:func:`printer_preset`, #2639), since Bambuddy's slice dialog pre-picks the
#: printer by that name; the process stays this placeholder, and marks the layout
#: as ScadBuddy's (:func:`layout_of`).
PRESET_PLACEHOLDER = "ScadBuddy"
#: Only the arity-free presence of this option matters; 1 and 3 entries were both
#: measured to slice identically on a two-extruder H2C. The print run replaces it
#: with the nozzle it chose (#126): slicing never reads it, but a person deciding
#: whether to start a print does.
PLACEHOLDER_NOZZLE_DIAMETER = ["0.4"]


#: Every Bambu printer ScadBuddy lays out for takes 1.75 mm filament, and ScadBuddy
#: has no other source for it: no filament profile it reads states a diameter.
FILAMENT_DIAMETER = "1.75"


def filament_vectors(filaments: int) -> dict[str, list[str]]:
    """The per-filament options a 0-profile slice needs, one entry per filament (#4089).

    Bambuddy's preview slice runs Bambu Studio's CLI with no profiles, so the file's own
    ``project_settings.config`` is the whole config. ``Preset::normalize`` (Preset.cpp
    445-470) sizes the per-filament vectors only when ``filament_diameter`` is present;
    without it the CLI segfaults (exit 139). With it, a file of more than one colour
    stops on ``filament_is_support's count 1 not equal to filament_colour's size`` (exit
    251), so that is stated too, "0" for each: no ScadBuddy filament is a support one.
    Measured with ``ghcr.io/maziggy/bambu-studio-api:daily`` (BambuStudio 02.08.02.61);
    spec 2026-09-22 §3 says how. Placeholders under ``--load-settings``, which
    supplies the real filament presets."""
    return {
        "filament_diameter": [FILAMENT_DIAMETER] * filaments,
        "filament_is_support": ["0"] * filaments,
    }


def printer_preset(plate: PlateGeometry, nozzle: str) -> str:
    """The printer preset a 3MF laid out for ``plate`` names, as Bambu Studio names
    it (``"Bambu Lab A1 0.4 nozzle"``): Bambuddy's slice dialog pre-picks the printer
    by this name, and with :data:`PRESET_PLACEHOLDER` it took the first printer it
    lists. The fallback plate is no printer, so it keeps the placeholder.

    Before a print chooses a nozzle, ``nozzle`` is the file's stated diameter,
    0.4 as written: a printer fitted with another size is pre-picked at 0.4, as
    Bambu Studio itself opens a new project, and the dialog lets that be changed.
    A print renames it for the nozzle it chose (:func:`replate_3mf`)."""
    return f"{plate.model} {nozzle} nozzle" if plate.model else PRESET_PLACEHOLDER


def printable_area(plate: PlateGeometry) -> list[str]:
    """``printable_area`` for ``plate``, as Bambu Studio writes it (``["0x0", "330x0",
    "330x320", "0x320"]``): the bed the file's plates were laid out on (#4638).

    The CLI reads it as the file's own bed ("old printable size from 3mf") and spaces
    the file's plates by it before it reads where any object is. A file without it is
    taken for a 200 x 200 bed, so plate N's origin is not :func:`plate_origin`'s and
    every object past plate 1 lies outside its plate: "Nothing to be sliced" (exit 206).
    Whole millimetres, as :func:`plate_origin` spaces the plates."""
    width, depth = int(plate.size[0]), int(plate.size[1])
    return ["0x0", f"{width}x0", f"{width}x{depth}", f"0x{depth}"]


def one_extruder_map(filaments: int) -> dict[str, str | list[str]]:
    """Every filament on extruder 1, as Bambu Studio 02.08.02.61 saved the maintainer's
    two-colour H2C keychain at 0.2 mm, which printed through the one 0.2 mm nozzle
    (2026-09-29, #768): ``filament_map`` ``["1", "1"]`` under ``"Auto For Flush"``.

    Not measured to steer Bambuddy's headless slicer: on 2026-09-28 it kept a
    full-length ``["1", "1"]`` map, Auto or Manual, and still spread two filaments onto
    two nozzles (#745). Only the project-level map is written; one at plate level in
    ``model_settings.config`` crashed that slicer the same day. Nor is it where Bambu
    Studio's filaments went: that file's ``slice_info.config`` says ``"2 2"``, and
    extruder 1 is the left (#834). ``extruder_nozzle_stats`` is what steers the slicer."""
    return {"filament_map": ["1"] * filaments, "filament_map_mode": "Auto For Flush"}


def project_settings(
    colours: Sequence[str],
    placements: Sequence[Placement],
    plate: PlateGeometry,
    materials: Mapping[str, str] | None = None,
    *,
    prime_tower: bool | None = None,
    no_sparse_layers: bool | None = None,
) -> str:
    """``Metadata/project_settings.config``, in Bambu Studio's own JSON shape.

    ``ConfigBase::save_to_json`` writes every vector option as an array of
    *stringified* values, and ``wipe_tower_x``/``wipe_tower_y`` are per-plate
    ``coFloats`` holding the tower's front-left corner — hence ``["145"]`` rather
    than ``[145.0]``.

    Everything here is read only because the root model claims to be a
    BambuStudio project (see :data:`BAMBU_APPLICATION`). Without that claim
    ``bbs_3mf.cpp`` sets ``dont_load_config`` and drops the file wholesale, which
    is why the tower position sat here inert until #110 — and with the claim, the
    keys in :data:`PRESET_PLACEHOLDER`'s comment above stop being optional.

    ``colours`` is the one filament list every plate shares; ``placements`` has one
    entry per plate, in plate order (spec §6.4).

    ``materials`` maps a colour to the material its source stated (an arranged library
    file's ``filament_type``). ``filament_type`` is written only when every slot has
    one: Bambuddy's slice dialog picks each slot's filament preset by it, and with none
    it takes the first preset it lists, Bambu ABS, for a file whose sources were PLA. A
    partial list is not written: a slot with ``""`` would get that same guess, and
    what Bambu Studio makes of one was never measured.

    Sources: the dialog's pick is ``pickFilamentForSlot`` in Bambuddy's
    ``frontend/src/utils/slicePresetPicker.ts``, fed by the ``filament_type`` its
    ``library.py`` reads from this file (read 2026-10-12 at maziggy/bambuddy main).
    A Bambu Studio project states it beside ``filament_colour`` (Bambuddy's filament
    requirements read both there, as :mod:`scadbuddy.bambuddy.filaments3mf` does), and
    ScadBuddy copies the strings a library project stated. Not yet measured: a
    ScadBuddy-written 3MF carrying it, sliced by Bambuddy's headless slicer.

    ``prime_tower`` and ``no_sparse_layers``, when given (#3770), are written as Bambu
    Studio's ``enable_prime_tower`` and ``wipe_tower_no_sparse_layers``: single coBool
    values, ``"1"`` or ``"0"`` (``fdm_process_common.json``; see
    :mod:`scadbuddy.bambuddy.prime_tower`).
    """
    settings: dict[str, str | list[str]] = {
        "filament_colour": list(colours),
        # Required-or-segfault; see above.
        "printer_settings_id": printer_preset(plate, PLACEHOLDER_NOZZLE_DIAMETER[0]),
        # Also what marks the layout as ScadBuddy's (`layout_of`): ScadBuddy owns no
        # process, and Bambu Studio names one when it saves the file.
        "print_settings_id": PRESET_PLACEHOLDER,
        "filament_settings_id": [PRESET_PLACEHOLDER for _ in colours],
        "nozzle_diameter": PLACEHOLDER_NOZZLE_DIAMETER,
        # The bed the plates are spaced by; without it plates 2+ slice empty (#4638).
        "printable_area": printable_area(plate),
        "printable_height": _number(plate.height),
        # Required-or-segfault on a slice with no profiles (#4089).
        **filament_vectors(len(colours)),
    }
    stated = [(materials or {}).get(colour.upper(), "") for colour in colours]
    if stated and all(stated):
        settings["filament_type"] = stated
    if prime_tower is not None:
        settings["enable_prime_tower"] = _flag(prime_tower)
    if no_sparse_layers is not None:
        settings["wipe_tower_no_sparse_layers"] = _flag(no_sparse_layers)
    _set_towers(settings, [placement.tower for placement in placements])
    return json.dumps(settings, indent=4) + "\n"


def signed_volume(vertices: np.ndarray, faces: np.ndarray) -> float:
    """The signed volume of a closed mesh: the sum of each triangle's tetrahedron
    against the origin."""
    corners = vertices[faces]
    return float(
        np.einsum("ij,ij->i", corners[:, 0], np.cross(corners[:, 1], corners[:, 2])).sum() / 6.0
    )


def _flag(value: bool) -> str:
    """A coBool as ``save_to_json`` writes it."""
    return "1" if value else "0"


def stated_value(settings: Mapping[str, Any], key: str) -> object:
    """``settings[key]``, a list read by its first value, as Bambu Studio may write a
    scalar either way. The send reads an author's tower with it too
    (``send.file_tower``), so both read a key the same way (#6757)."""
    value = settings.get(key)
    if isinstance(value, list):
        value = value[0] if value else None
    return value


def _tower_off(settings: Mapping[str, Any]) -> bool:
    """Whether ``project_settings.config`` turns the prime tower off (#3770): the
    writer states it so for an Arrange that packed with no tower."""
    return stated_value(settings, "enable_prime_tower") == "0"


def _set_towers(settings: dict[str, Any], towers: Sequence[tuple[float, float] | None]) -> None:
    """``wipe_tower_x``/``wipe_tower_y``, one entry per plate (Bambu Studio's
    per-plate ``coFloats``). A plate without a tower repeats another plate's corner:
    the slicer never reads it there, and a short array would make it fall back to
    entry 0 anyway. No tower anywhere, and the keys are left out."""
    settings.pop("wipe_tower_x", None)
    settings.pop("wipe_tower_y", None)
    known = [tower for tower in towers if tower is not None]
    if not known:
        return
    filled = [tower if tower is not None else known[0] for tower in towers]
    settings["wipe_tower_x"] = [_number(tower[0]) for tower in filled]
    settings["wipe_tower_y"] = [_number(tower[1]) for tower in filled]


def _content_types(*, covers: bool) -> str:
    return (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">\n'
        f' <Default Extension="rels" ContentType="{RELS_CONTENT_TYPE}"/>\n'
        f' <Default Extension="model" ContentType="{MODEL_CONTENT_TYPE}"/>\n'
        + (f' <Default Extension="png" ContentType="{PNG_CONTENT_TYPE}"/>\n' if covers else "")
        + "</Types>\n"
    )


def _package_rels(*, covers: bool) -> str:
    return (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">\n'
        f' <Relationship Id="rel-1" Type="{MODEL_RELATIONSHIP}" Target="/3D/3dmodel.model"/>\n'
        + (_cover_rels() if covers else "")
        + "</Relationships>\n"
    )


def _cover_rels() -> str:
    return (
        f' <Relationship Id="rel-2" Type="{THUMBNAIL_RELATIONSHIP}"'
        f' Target="/{PLATE_THUMBNAIL}"/>\n'
        f' <Relationship Id="rel-4" Type="{COVER_MIDDLE_RELATIONSHIP}"'
        f' Target="/{PLATE_THUMBNAIL}"/>\n'
        f' <Relationship Id="rel-5" Type="{COVER_SMALL_RELATIONSHIP}"'
        f' Target="/{PLATE_THUMBNAIL_SMALL}"/>\n'
    )


def _model_rels(count: int) -> str:
    entries = "".join(
        f' <Relationship Id="rel-{index}" Type="{MODEL_RELATIONSHIP}"'
        f' Target="/3D/Objects/object_{index}.model"/>\n'
        for index in range(1, count + 1)
    )
    return (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">\n'
        f"{entries}"
        "</Relationships>\n"
    )


MODEL_SETTINGS_NAME = "Metadata/model_settings.config"


@dataclass(frozen=True)
class PlateEntry:
    """One ``<plate>`` of ``model_settings.config``: its 1-based index, which is the
    ``plate``/``plate_id`` Bambuddy slices and queues, and its cover image if the
    package carries one."""

    index: int
    thumbnail: str | None
    #: What the plate holds, for a label (#929): its ``plater_name``, else the names of
    #: the objects on it joined with " + ", else ``None``. A plate ScadBuddy wrote with
    #: several objects carries the model's name (with " (plate N)" when the file has
    #: several plates) as its ``plater_name``; a one-object plate has none, so it is
    #: named by its object.
    name: str | None = None


def _metadata(node: ET.Element) -> dict[str, str]:
    """A ``model_settings.config`` node's ``<metadata key= value=>`` children."""
    return {entry.get("key") or "": entry.get("value") or "" for entry in node.findall("metadata")}


@dataclass(frozen=True)
class PlateSettings:
    """One ``<plate>`` of ``model_settings.config`` as written: its ``plater_id``,
    its metadata, and the object id its ``model_instance`` names (``None`` when it
    has none). The one reader of that structure, for :func:`plates_of` and
    :func:`laid_out_plates` alike."""

    index: int
    metadata: dict[str, str]
    object_id: str | None
    #: Every ``model_instance``'s object id, in file order (#929).
    object_ids: tuple[str, ...] = ()


def plate_settings(config: ET.Element) -> list[PlateSettings]:
    """Every ``<plate>`` of a parsed ``model_settings.config``, in file order.

    Raises `ValueError` for a plate with no ``plater_id``.
    """
    plates: list[PlateSettings] = []
    for plate in config.iter("plate"):
        metadata = _metadata(plate)
        if "plater_id" not in metadata:
            raise ValueError("a <plate> in the 3MF's model settings has no plater_id")
        instance = plate.find("model_instance")
        object_id = _metadata(instance).get("object_id") if instance is not None else None
        object_ids = tuple(
            _metadata(instance).get("object_id", "") for instance in plate.findall("model_instance")
        )
        plates.append(
            PlateSettings(int(metadata["plater_id"] or 0), metadata, object_id, object_ids)
        )
    return plates


def plates_of(path: Path | IO[bytes]) -> list[PlateEntry]:
    """Every plate the 3MF lays out, in index order (#83).

    ScadBuddy's own writer produces one unless the template asks for more (#289); a
    Bambu Studio project can hold more too.
    """
    with zipfile.ZipFile(path) as archive:
        names = set(archive.namelist())
        config = ET.fromstring(archive.read(MODEL_SETTINGS_NAME))
    # An <object> without an id is named by nothing, so a missing object_id ("") on a
    # plate's instance can never meet one.
    object_names = {
        object_id: _metadata(obj).get("name", "")
        for obj in config.iter("object")
        if (object_id := obj.get("id"))
    }
    plates: list[PlateEntry] = []
    for plate in plate_settings(config):
        cover = plate.metadata.get("thumbnail_file")
        on_plate = (object_names.get(object_id, "") for object_id in plate.object_ids)
        name = plate.metadata.get("plater_name") or " + ".join(n for n in on_plate if n) or None
        plates.append(PlateEntry(plate.index, cover if cover in names else None, name))
    return sorted(plates, key=lambda plate: plate.index)


def write_bambu_3mf(
    parts: Sequence[ColourPart],
    out_path: Path,
    *,
    thumbnails: PlateThumbnails | None,
    model_name: str = "model",
    plate: PlateGeometry = DEFAULT_PLATE,
) -> None:
    """Write the one-plate 3MF of an ordinary render, laid out for ``plate``.

    The render pipeline has no printer yet, so it writes against
    :data:`~scadbuddy.render.plate.DEFAULT_PLATE`; :func:`replate_3mf` moves the
    result onto the real one when the send path learns which printer it is for.

    ``thumbnails`` is a required keyword with no default on purpose: ``None``
    means the cover images are absent, and then the ``png`` content type, the
    three cover relationships and the plate's
    ``thumbnail_file``/``top_file``/``pick_file`` all have to come out WITH
    them. Leaving a reference to an entry that is not in the package is a silent
    failure, so the caller has to say which package it wants rather than inherit
    one.
    """
    if not parts:
        raise ValueError("a 3MF needs at least one colour part")
    write_plates_3mf(
        [single_plate(parts)],
        [part.colour for part in parts],
        out_path,
        thumbnails=[thumbnails] if thumbnails is not None else None,
        model_name=model_name,
        plate=plate,
    )


def write_plates_3mf(
    plates: Sequence[PlateParts],
    colours: Sequence[str],
    out_path: Path,
    *,
    thumbnails: Sequence[PlateThumbnails] | None,
    model_name: str = "model",
    plate: PlateGeometry = DEFAULT_PLATE,
    materials: Mapping[str, str] | None = None,
    prime_tower: bool | None = None,
    no_sparse_layers: bool | None = None,
) -> None:
    """Write a 3MF with one Bambu plate per entry of ``plates`` (spec §6.4).

    ``colours`` is the filament list every plate's extruder numbers index into.
    ``thumbnails`` is one cover set per plate, or ``None`` for none on any plate
    (the same all-or-nothing rule as :func:`write_bambu_3mf`). Each plate's parts
    are placed on ``plate`` as a one-plate render would be, then moved to that
    plate's origin in the project (:func:`plate_origin`).

    ``prime_tower`` is the print's tower (Arrange's, #3770): false places no tower on any
    plate, and true or ``None`` one on each plate that changes filament
    (:attr:`PlateParts.tower`). Given, it is stated as ``enable_prime_tower``, with
    ``no_sparse_layers`` as ``wipe_tower_no_sparse_layers``, so :func:`replate_3mf`
    keeps no room for a tower that is off, unless the print turns it on. ``None`` states
    neither, as before.
    """
    if not plates:
        raise ValueError("a 3MF needs at least one plate")
    if thumbnails is not None and len(thumbnails) != len(plates):
        raise ValueError("cover images are all or nothing: one set per plate")
    if any(not 1 <= extruder <= len(colours) for each in plates for extruder in each.extruders):
        raise ValueError("every part's extruder must name one of the filament colours")
    # A painted part's codes name extruders by its own numbering: renumber them into
    # the file's one filament list, which is what the slicer reads them against (#1965).
    plates = [
        replace(
            each,
            parts=tuple(
                replace(part, paint=part.paint.renumbered(colours))
                if part.paint is not None
                else part
                for part in each.parts
            ),
        )
        for each in plates
    ]
    covers = thumbnails is not None
    placements = [
        _placement(
            model_bounds(each.parts),
            plate,
            tower=prime_tower is not False and each.tower,
            settings=TowerSettings(
                filaments=each.filaments, no_sparse_layers=no_sparse_layers is True
            ),
        )
        for each in plates
    ]
    offsets = [
        _plate_offset(placement, index, len(plates), plate)
        for index, placement in enumerate(placements, start=1)
    ]
    ids = _object_ids(plates)
    # Once, for both files that number the objects, so their ids cannot drift apart.
    assemblies = _assemblies(plates)
    entries: list[tuple[str, bytes]] = [
        (name, payload.encode("utf-8"))
        for name, payload in (
            ("[Content_Types].xml", _content_types(covers=covers)),
            ("_rels/.rels", _package_rels(covers=covers)),
            (
                ROOT_MODEL_NAME,
                root_model(plates, model_name, offsets, assemblies_by_plate=assemblies),
            ),
            ("3D/_rels/3dmodel.model.rels", _model_rels(ids[-1].stop - 1)),
            *(
                (f"3D/Objects/object_{index}.model", object_model(part, index))
                for each, numbers in zip(plates, ids, strict=True)
                for index, part in zip(numbers, each.parts, strict=True)
            ),
            (
                MODEL_SETTINGS_NAME,
                model_settings(plates, model_name, covers=covers, assemblies_by_plate=assemblies),
            ),
            (
                PROJECT_SETTINGS_NAME,
                project_settings(
                    colours,
                    placements,
                    plate,
                    materials,
                    prime_tower=prime_tower,
                    no_sparse_layers=no_sparse_layers,
                ),
            ),
        )
    ]
    if thumbnails is not None:
        for index, images in enumerate(thumbnails, start=1):
            names = cover_names(index)
            entries += list(
                zip(names, (images.plate, images.plate_small, images.top, images.pick), strict=True)
            )
    out_path.parent.mkdir(parents=True, exist_ok=True)
    # Written aside and swapped in whole (#867): a timed-out attempt's thread that is
    # still writing can never leave a half-written archive at `out_path`. A hard kill
    # before the replace leaves the dot-named staging file: `pack_dir` never publishes
    # dot files, and it goes when the piece's directory is evicted or swept.
    staging = out_path.with_name(f".{out_path.name}.{uuid.uuid4().hex}")
    try:
        with zipfile.ZipFile(staging, "w", zipfile.ZIP_DEFLATED) as archive:
            for name, payload in entries:
                info = zipfile.ZipInfo(name, date_time=ZIP_TIMESTAMP)
                # PNG is already a deflate stream; re-deflating it is pure CPU for
                # nothing, and Studio stores its own thumbnails uncompressed too.
                info.compress_type = (
                    zipfile.ZIP_STORED if name.endswith(".png") else zipfile.ZIP_DEFLATED
                )
                archive.writestr(info, payload)
        os.replace(staging, out_path)
    finally:
        staging.unlink(missing_ok=True)


def _plate_offset(
    placement: Placement, index: int, count: int, plate: PlateGeometry
) -> tuple[float, float, float]:
    """The build-item translation of plate ``index``: its placement on a plate,
    moved to where that plate sits in the project."""
    origin = plate_origin(index, count, plate)
    x, y, z = placement.offset
    return (origin[0] + x, origin[1] + y, z)


_ITEM = re.compile(r"<item\b[^>]*>")
_ATTRIBUTE = r'\b{name}="([^"]*)"'


def _attribute(tag: str, name: str) -> str | None:
    match = re.search(_ATTRIBUTE.format(name=name), tag)
    return match.group(1) if match else None


#: The longest coordinate :func:`object_model` writes (``_number``: six decimals) is far
#: under this; a longer one is not that writer's, and is parsed instead. It bounds what
#: one vertex costs as an array row, whatever the file holds (#2877).
_MAX_WRITTEN_NUMBER = 32
#: A ``<vertex>`` exactly as :func:`object_model` writes one, counted against every tag
#: named so (:data:`_NAMED_TAG`), so a file written any other way is parsed instead.
_WRITTEN_VERTEX = re.compile(
    rb'<vertex x="([^"]{1,%d})" y="([^"]{1,%d})" z="([^"]{1,%d})"/>' % ((_MAX_WRITTEN_NUMBER,) * 3)
)
#: How far into a ``<triangle>`` tag its paint code is looked for: the writer puts it after
#: three vertex indices, well inside this.
_MAX_TRIANGLE_LEAD = 256
#: A triangle's paint code, as the parse reads it (a ``<triangle>``'s attribute), and
#: the attribute anywhere: the two counted against each other. Both runs are bounded, so
#: a file of unterminated tags or quotes costs a pass, not a pass per tag (quadratic: 200
#: KB took 14 s); a code they miss leaves the counts unequal, and the file to the parse.
_PAINT_CODE = re.compile(
    rb"<triangle\b[^>]{0,%d}?\s%s=\"([^\"]{0,%d})\""
    % (_MAX_TRIANGLE_LEAD, PAINT_ATTRIBUTE.encode(), MAX_CODE_DIGITS + 1)
)
# The name first and the space behind it after, so `re` searches for the name as a
# literal rather than trying every space in the file (#3678).
_ANY_PAINT = re.compile(rb'%s(?<=\s%s)="' % ((PAINT_ATTRIBUTE.encode(),) * 2))
#: The elements :func:`object_model` writes exactly one of; another count is the shape
#: the parse refuses or reads otherwise (#2024), so it is left to the parse.
_ONE_EACH = (b"object", b"mesh", b"vertices", b"triangles")
#: Any tag of those names or named ``vertex``, under any prefix: one pass counts them
#: all, where a pass each cost a second of a re-placement (#3678).
_NAMED_TAG = re.compile(rb"<(?:[\w.-]+:)?(%s)\b" % b"|".join((*_ONE_EACH, b"vertex")))
#: Bytes searched at a time (#3678). Each window ends just before a ``<``, so no tag
#: the counts compare starts in one window and ends in the next, and the matches of one
#: window are all that is held as Python objects at once. A tag a window boundary does
#: split (a quoted value holding a ``<``) is missed by its pattern and still counted by
#: the one it is checked against, which leaves the file to the parse.
_WINDOW = 1 << 20
#: The writer's root, in the core namespace that makes its bare ``<vertex>`` tags the
#: 3MF's own; and any default namespace declared, the two counted against each other,
#: so a file that puts its vertices in another namespace is left to the parse.
_CORE_ROOT = re.compile(rb'<model\b[^>]{0,1024}?\sxmlns="%s"' % re.escape(CORE_NS.encode()))
_ANY_DEFAULT_NAMESPACE = re.compile(rb"xmlns(?<=\sxmlns)\s*=")
_LEADING_SPACE = re.compile(rb"\s*")


def _windows(
    data: bytes | bytearray, start: int, end: int | None = None
) -> Iterator[tuple[int, int]]:
    """``data`` from ``start`` to ``end`` (its end: None) as :data:`_WINDOW`-sized
    ``(start, end)`` offsets, each ending just before a ``<``."""
    end = len(data) if end is None else end
    while start < end:
        stop = data.find(b"<", start + _WINDOW, end)
        stop = end if stop == -1 else stop
        yield start, stop
        start = stop


def _written_extents(data: bytes) -> tuple[np.ndarray, frozenset[int]] | None:
    """The ``(2, 3)`` box and painted filaments of an object file :func:`object_model`
    wrote, read off its bytes by pattern rather than parsed vertex by vertex (#2877):
    a re-placed print only needs the box, and the parse of an 86 MB file held a worker
    for 39 s. ``None`` when the file is not in that writer's shape (a vertex written
    otherwise or with a coordinate past :data:`_MAX_WRITTEN_NUMBER`, a comment, an
    entity, a processing instruction, no vertex at all, other than one object, mesh,
    ``<vertices>`` and ``<triangles>``, a paint code off a triangle or past its cap),
    which :func:`_plate_geometry` then parses as it always has. Its root must declare
    the core namespace as its one default, as the parse requires of every vertex.

    Triangles are not read, so a vertex index out of range is not refused here as the
    parse refuses it: the box does not need them, and a re-placed object file is copied
    as it was written, never rebuilt from its triangles.

    Every value is bounded before it is copied: no entity is expanded (none is
    accepted), coordinates are read a :data:`_WINDOW` at a time into rows of at most
    :data:`_MAX_WRITTEN_NUMBER` bytes, and a paint code is measured before it is kept."""
    # The writer's one processing instruction is its XML declaration; any other, like a
    # comment, CDATA or an entity, is something the pattern does not read as XML does.
    # Searched from an offset, never sliced: a slice is a copy of the whole file.
    start = data.find(b"?>") + 2 if data.startswith(b"<?xml ") else 0
    if start == 1:
        return None
    if any(data.find(marker, start) != -1 for marker in (b"<?", b"<!--", b"<![CDATA[", b"&")):
        return None
    # Matched where the root element starts, the first thing after the declaration:
    # a ``<model>`` inside some other root is not the 3MF's. Searched for instead, the
    # bounded run would be retried from every ``<model`` in a file of them, 1 KB a time.
    root = _LEADING_SPACE.match(data, start)
    if (
        root is None
        or _CORE_ROOT.match(data, root.end()) is None
        or sum(1 for _ in _ANY_DEFAULT_NAMESPACE.finditer(data)) != 1
    ):
        return None
    low = np.full(3, np.inf)
    high = np.full(3, -np.inf)
    written = found = paints = 0
    codes: set[bytes] = set()
    tags: Counter[bytes] = Counter()
    # Each pattern is run over a window by `findall`, which matches in C: a Python step
    # per vertex or triangle cost most of a re-placement (#3678).
    for low_at, high_at in _windows(data, start):
        rows = _WRITTEN_VERTEX.findall(data, low_at, high_at)
        if rows:
            try:
                points = np.array(rows, dtype=f"S{_MAX_WRITTEN_NUMBER}").astype(np.float64)
            except ValueError:
                return None
            np.minimum(low, points.min(axis=0), out=low)
            np.maximum(high, points.max(axis=0), out=high)
            written += len(rows)
        tags.update(_NAMED_TAG.findall(data, low_at, high_at))
        found_here = _PAINT_CODE.findall(data, low_at, high_at)
        found += len(found_here)
        codes.update(found_here)
        # Counted, never collected: the attribute needs no ``<``, so a window holds as
        # many as a run of them fits, and a list of them would cost several times the
        # file (security review of #3711).
        paints += sum(1 for _ in _ANY_PAINT.finditer(data, low_at, high_at))
    if any(tags[tag] != 1 for tag in _ONE_EACH):
        return None
    if not written or written != tags[b"vertex"] or found != paints:
        return None
    if any(len(code) > MAX_CODE_DIGITS or not code.isascii() for code in codes):
        return None
    painted = DistinctCodes().states(code.decode("ascii") for code in codes)
    return np.array([low, high]), frozenset(painted)


def _plate_geometry(
    archive: zipfile.ZipFile,
    names: Sequence[str],
    entries: Mapping[str, bytes],
    unprinted: frozenset[str] = frozenset(),
) -> tuple[np.ndarray, frozenset[int]]:
    """The ``(2, 3)`` box of the object files ``names``, read back out of an archive
    whose entries' bytes are ``entries``, and the filaments their painting uses
    (#1965): what a plate's tower counts beside its parts' extruders (#2108), which
    ``model_settings.config`` does not state.

    The component transforms this writer emits are the identity, or a mirror about
    the part's own box centre (`_mirror_plane`, #4015), so the vertex
    extents *are* the assembly's extents; the build item carries the whole
    placement. Reading them back rather than trusting a recorded plate size keeps
    :func:`replate_3mf` correct for files written before plates were per printer.
    A file this writer wrote is read by pattern (:func:`_written_extents`, #2877);
    any other is parsed.

    The files in ``unprinted`` are parts that print nothing (a negative part, #4061).
    They count for the box's X and Y, as Arrange's `footprint_box` counts a cut's
    reach, but not for its low Z: the object sits on the bed by what prints, and a cut
    may reach below it, as Bambu Studio places it. Library file 2440's cat, set on its
    bottom hole's lowest point, floated 5.92 mm and failed the slicer's toolpath stage.
    """
    lows: list[np.ndarray] = []
    highs: list[np.ndarray] = []
    floors: list[float] = []
    painted: set[int] = set()
    decoder = DistinctCodes()
    for name in names:
        printed = name not in unprinted
        written = _written_extents(entries[name])
        if written is not None:
            box, codes = written
            lows.append(box[0])
            highs.append(box[1])
            if printed:
                floors.append(float(box[0][2]))
            painted.update(codes)
            continue
        for mesh in parse_model(archive, name).meshes.values():
            points = mesh.vertices
            if points.size:
                lows.append(points.min(axis=0))
                highs.append(points.max(axis=0))
                if printed:
                    floors.append(float(points[:, 2].min()))
            painted |= decoder.states(mesh.paint or ())
    if not lows:
        raise ValueError("the 3MF has no object geometry to place")
    low = np.min(lows, axis=0)
    # No floors means every file on the plate is a cut: the low Z of all of them, as
    # before #4061. No writer makes such a plate: Arrange keeps an object only with a
    # part that prints (`workflows/outputs.py`), and Bambu Studio refuses to delete or
    # retype an object's last solid part (`GUI_ObjectList.cpp`, "Deleting the last solid
    # part is not allowed."). The slicer would refuse one with nothing to print anyway.
    if floors:
        low[2] = min(floors)
    return np.array([low, np.max(highs, axis=0)]), frozenset(painted)


@dataclass(frozen=True)
class LaidOutPlate:
    """What :func:`replate_3mf` needs of one plate of a written archive."""

    index: int
    assembly_id: str
    object_files: tuple[str, ...]
    #: Every build item's assembly on the plate (#956): one object per declared object,
    #: all moved by the plate's one offset. ``assembly_id`` is the first.
    assembly_ids: tuple[str, ...]
    #: The extruders its parts print with, where ``model_settings.config`` states them;
    #: ``None`` when it does not. A painting's filaments are not among them.
    extruders: frozenset[int] | None = None
    #: Its object files that only parts printing nothing use (a ``negative_part``,
    #: #4061), as ``model_settings.config`` states each part's subtype; a file a printed
    #: part shares is not among them (#4525).
    unprinted: frozenset[str] = frozenset()


def laid_out_plates(archive: zipfile.ZipFile) -> list[LaidOutPlate]:
    """Each plate of a ScadBuddy archive: its index, its build item's assembly and
    the object files that assembly is made of.

    Plates are read from ``model_settings.config`` (``plater_id`` → the assembly its
    ``model_instance`` names), and a file with no such list is one plate holding
    every build item — the shape of every 3MF written before plates were numbered.
    """
    names = set(archive.namelist())
    root = parse_model(archive, ROOT_MODEL_NAME).root
    components: dict[str, tuple[str, ...]] = {}
    #: Each object's component files by the component's ``objectid``, which is the
    #: ``model_settings.config`` part id that states its subtype.
    parts: dict[tuple[str, str], str] = {}
    for obj in root.iter(f"{{{CORE_NS}}}object"):
        paths = []
        for component in obj.iter(f"{{{CORE_NS}}}component"):
            path = (component.get(f"{{{PRODUCTION_NS}}}path") or "").lstrip("/")
            paths.append(path)
            parts[(obj.get("id", ""), component.get("objectid", ""))] = path
        components[obj.get("id", "")] = tuple(path for path in paths if path in names)
    items = [item.get("objectid", "") for item in root.iter(f"{{{CORE_NS}}}item")]
    if not items:
        raise ValueError("the 3MF has no build item to place")

    plates: list[tuple[int, tuple[str, ...]]] = []
    extruders: dict[str, set[int]] = {}
    cuts: set[tuple[str, str]] = set()
    if MODEL_SETTINGS_NAME in names:
        config = ET.fromstring(archive.read(MODEL_SETTINGS_NAME))
        for obj in config.iter("object"):
            cuts.update(
                (obj.get("id", ""), part.get("id", ""))
                for part in obj.findall("part")
                if part.get("subtype", "normal_part") != "normal_part"
            )
            stated = {
                _metadata(part).get("extruder", "")
                for part in obj.findall("part")
                if part.get("subtype", "normal_part") == "normal_part"
            }
            extruders[obj.get("id", "")] = {int(e) for e in stated if e.isdigit()}
        for each in plate_settings(config):
            on_plate = tuple(object_id for object_id in each.object_ids if object_id in items)
            if on_plate:
                plates.append((each.index, on_plate))
    # A file is unprinted only if no part that prints uses it too: a Bambu Studio
    # project keeps an object's parts, its cuts among them, in one object file (#4525),
    # and a part `model_settings.config` states no subtype for prints.
    unprinted = {path for key, path in parts.items() if key in cuts} - {
        path for key, path in parts.items() if key not in cuts
    }
    if sum(len(ids) for _, ids in plates) != len(items):
        # Not a layout this writer produced plate by plate: one plate, placed by its
        # first build item, holding every object file.
        every = tuple(sorted(name for name in names if name.startswith("3D/Objects/")))
        return [LaidOutPlate(1, items[0], every, (items[0],))]
    return [
        LaidOutPlate(
            index,
            ids[0],
            tuple(path for object_id in ids for path in components.get(object_id, ())),
            ids,
            frozenset().union(*(extruders[i] for i in ids))
            if all(i in extruders for i in ids)
            else None,
            frozenset(
                path
                for object_id in ids
                for path in components.get(object_id, ())
                if path in unprinted
            ),
        )
        for index, ids in sorted(plates)
    ]


def replate_3mf(
    payload: bytes,
    plate: PlateGeometry,
    *,
    nozzle_diameter: str | None = None,
    nozzle_stats: Sequence[str] | None = None,
    nozzle_volume_type: Sequence[str] | None = None,
    filament_map: FilamentMap | None = None,
    tower_on: bool = False,
    no_sparse_layers: bool = False,
) -> bytes:
    """Return ``payload`` laid out for ``plate``.

    A 3MF is written at render time, before anyone has chosen a printer, so the
    send path re-places it once the target is known: each plate's build item is
    re-centred on the area every extruder reaches, moved to where that plate sits
    on this printer's project (the plate stride follows the bed, spec §6.4), and
    its prime tower is moved with it. A file whose ``enable_prime_tower`` is ``"0"`` (an
    Arrange with the tower off, #3770) keeps no room for a tower, unless ``tower_on``:
    the print turns the tower on, and the slice sends that over the file's ``"0"``, so
    room is kept as for any other file. ``no_sparse_layers``: the slice prints with "No
    sparse layers" (``send.Target.no_sparse_layers``), so each plate keeps the option's
    keep-out and rod band round the tower (#6735); the file's own
    ``wipe_tower_no_sparse_layers`` is not read, since the process preset the slice
    loads replaces it. Raises
    :class:`~scadbuddy.render.plate.PlateFitError` when a plate cannot fit that
    printer — before the upload, rather than after Bambuddy's slicer has spent a
    minute finding out.

    ``nozzle_diameter``, when the target names one, replaces the placeholder in
    ``project_settings.config`` (#126), and every filament is mapped to one extruder
    (:func:`one_extruder_map`, #768); ``None`` leaves whatever the file states.

    ``nozzle_stats``, when given, is written as ``extruder_nozzle_stats`` and its newer
    twin ``extruder_nozzle_stats_new``, which the slicer reads first (#834). It is what
    the slicer's "Auto For Flush" grouping actually follows: an extruder stated with no
    nozzle gets no filament. See
    :func:`scadbuddy.bambuddy.extruders.slicer_nozzle_stats`. The nozzles an author's
    project lists, and its plates' manual maps onto them, are then taken out (#11735).

    ``nozzle_volume_type``, when given, is each extruder's flow in the slicer's order
    ("Standard" or "High Flow"), the key Bambu Studio writes for a High Flow project
    (#484); the slicer keeps it, since the H2C printer preset states none. See
    :func:`scadbuddy.bambuddy.extruders.slicer_volume_types`. ``default_nozzle_volume_type``
    is left alone, as Bambu Studio leaves it, and ``slice_info.config`` is never written:
    it is the slicer's output.
    """
    with zipfile.ZipFile(io.BytesIO(payload)) as archive:
        # Every entry is inflated, though only the root model and the settings are
        # rewritten (#3438): the object files are nearly all of it and are read anyway
        # for their boxes (`_plate_geometry`), and the read checks each entry's CRC
        # before `rezipped` copies it as its compressed bytes stand.
        entries = [(info.filename, archive.read(info.filename)) for info in archive.infolist()]
        laid_out = laid_out_plates(archive)
        contents = dict(entries)
        geometry = {
            each.assembly_id: _plate_geometry(archive, each.object_files, contents, each.unprinted)
            for each in laid_out
            if each.object_files
        }

    settings: dict[str, Any] = next(
        (json.loads(data) for name, data in entries if name == PROJECT_SETTINGS_NAME), {}
    )
    count = len({each.index for each in laid_out})
    tower_off = _tower_off(settings) and not tower_on
    placements: list[Placement] = []
    transforms: dict[str, str] = {}
    rotation = IDENTITY.rsplit(" ", 3)[0]
    for each in laid_out:
        if each.assembly_id not in geometry:
            continue
        bounds, painted = geometry[each.assembly_id]
        try:
            # A tower only for more than one filament, a painting's counted as
            # `PlateParts.tower` counts them (#2108). One object goes by its parts, as
            # it always has; several objects in one colour need none (#956).
            if len(each.assembly_ids) > 1 and each.extruders is not None:
                filaments = len(each.extruders | painted)
            else:
                # One object; or several whose model_settings name no extruders, so the
                # filaments are unknown and each part is counted as one: room to spare
                # rather than a plate that will not slice.
                filaments = len(each.object_files)
            # Arranged with the tower off (#3770): no room is kept for one.
            tower = not tower_off and filaments > 1
            placement = place_on_plate(
                bounds,
                plate,
                tower=tower,
                # The tower the slice builds (#6735): its size from the filaments, and
                # the keep-out when the print asks for "No sparse layers".
                settings=TowerSettings(filaments=filaments, no_sparse_layers=no_sparse_layers),
            )
        except PlateFitError as error:
            if count == 1:
                raise
            raise PlateFitError(f"plate {each.index}: {error}") from error
        placements.append(placement)
        offset = _plate_offset(placement, each.index, count, plate)
        moved = rotation + " " + " ".join(_number(v) for v in offset)
        for assembly_id in each.assembly_ids:
            transforms[assembly_id] = moved

    def _replaced(match: re.Match[str]) -> str:
        tag = match.group(0)
        transform = transforms.get(_attribute(tag, "objectid") or "")
        if transform is None:
            return tag
        if _attribute(tag, "transform") is None:
            raise ValueError("the 3MF's build item carries no transform to re-place")
        return re.sub(r'\btransform="[^"]*"', f'transform="{transform}"', tag, count=1)

    changed: dict[str, bytes] = {}
    pinned = filament_map if filament_map is not None and filament_map.pinned else None
    if pinned is not None and not pinned.fits(settings):
        pinned = None
    for name, data in entries:
        if name == ROOT_MODEL_NAME:
            changed[name] = _ITEM.sub(_replaced, data.decode("utf-8")).encode("utf-8")
        elif name == MODEL_SETTINGS_NAME:
            restated = _restate_plates(data, pinned, nozzle_stats)
            if restated != data:
                changed[name] = restated
        elif name == PROJECT_SETTINGS_NAME:
            # The plate changed, so restate its Z. The other keys the BBL loader
            # needs do not vary by printer and are already in the file.
            settings["printable_height"] = _number(plate.height)
            # And the bed the plates were just spaced by (#4638).
            settings["printable_area"] = printable_area(plate)
            # A file written before #4089 lacks these, and Bambuddy's preview slice
            # segfaults on it; a file that states them keeps its own.
            for key, value in filament_vectors(len(settings.get("filament_colour", []))).items():
                settings.setdefault(key, value)
            # Named for this printer and the nozzle the file states, as the writer
            # names it, so a re-placed file is the one written for this printer.
            stated = next(iter(settings.get("nozzle_diameter") or []), None)
            settings["printer_settings_id"] = printer_preset(
                plate, nozzle_diameter or stated or PLACEHOLDER_NOZZLE_DIAMETER[0]
            )
            if nozzle_diameter is not None:
                settings["nozzle_diameter"] = [nozzle_diameter]
                settings.update(one_extruder_map(len(settings.get("filament_colour", []))))
            _state_nozzles(settings, nozzle_stats, nozzle_volume_type, filament_map)
            _set_towers(settings, [placement.tower for placement in placements])
            changed[name] = (json.dumps(settings, indent=4) + "\n").encode("utf-8")
    return rezipped(payload, changed)


@dataclass(frozen=True)
class FilamentMap:
    """ScadBuddy's own filament→extruder map (#2166, ``bambuddy.nozzle_plan``): per
    filament of the file, its extruder in the slicer's numbering ("1" the left on the
    H2C) and its flow as ``NozzleVolumeType`` ("0" Standard, "1" High Flow)."""

    extruders: tuple[str, ...]
    volumes: tuple[str, ...]
    #: The slice must keep this map (#3955): a side was chosen by hand. Every plate then
    #: states it in the slicer's "Nozzle Manual" mode (:func:`_pin_plates`), which only
    #: a slice of the whole file (``plate: 0``) can read. Otherwise the slicer's "Auto
    #: For Flush" grouping picks within the sides ``extruder_nozzle_stats`` offer.
    pinned: bool = False

    @property
    def nozzles(self) -> tuple[str, ...]:
        """``filament_nozzle_map``: each filament's nozzle, one per side (its extruder,
        0-based), so the filaments on a side share that side's nozzle."""
        return tuple(str(int(extruder) - 1) for extruder in self.extruders)

    def fits(self, settings: Mapping[str, Any]) -> bool:
        """Whether it names one extruder per filament of the file whose project settings
        are ``settings``: the slicer indexes it by filament."""
        return len(self.extruders) == len(settings.get("filament_colour") or self.extruders)


#: The nozzles installed in the printer the author sliced for, one entry each, and the
#: author's place in them for each filament (#11735). The slicer takes the list over
#: ``extruder_nozzle_stats`` when it is whole (``per_slot_nozzle_options_consistent``,
#: ``src/BambuStudio.cpp``, v02.09.02.65), so a print for other nozzles was refused:
#: "invalid per-filament nozzle map" (``Print::resolve_manual_nozzle_map``,
#: ``src/libslic3r/Print.cpp``). Without the list it goes by the stats.
_INSTALLED_NOZZLES = (
    "extruder_nozzle_count",
    "extruder_nozzle_volume_type",
    "extruder_nozzle_diameter",
    "extruder_nozzle_slot",
    "multi_nozzle_diameter_mode",
    "filament_nozzle_map",
)
#: The modes in which a person, not the slicer, places each filament
#: (``s_keys_map_FilamentMapMode``, ``src/libslic3r/PrintConfig.cpp``, v02.09.02.62).
_MANUAL_MAP_MODES = frozenset({"Manual", "Nozzle Manual"})


def _state_nozzles(
    settings: dict[str, Any],
    nozzle_stats: Sequence[str] | None,
    nozzle_volume_type: Sequence[str] | None,
    filament_map: FilamentMap | None = None,
) -> None:
    """Write which extruders have the nozzle and each one's flow into ``settings``
    (#834, #484); see :func:`replate_3mf`. ``None`` leaves a key as it is.

    ``filament_map`` is written as ``filament_map`` under ``filament_map_mode``
    "Manual", with ``filament_volume_map`` beside it (#2166): only when it
    :meth:`~FilamentMap.fits` the file. A pinned one also writes
    ``filament_nozzle_map``, which the plates' "Nozzle Manual" mode reads from here
    (:func:`_pin_plates`, #3955).

    Stated nozzles replace the author's (#11735): the project's list of installed nozzles
    (:data:`_INSTALLED_NOZZLES`) is taken out, and a manual ``filament_map_mode``, which
    places the filaments on those nozzles, gives way to the map or, without one, to the
    slicer's own grouping."""
    if nozzle_stats is not None:
        for key in _INSTALLED_NOZZLES:
            settings.pop(key, None)
        if settings.get("filament_map_mode") in _MANUAL_MAP_MODES:
            settings["filament_map_mode"] = "Auto For Flush"
        settings["extruder_nozzle_stats"] = list(nozzle_stats)
        settings["extruder_nozzle_stats_new"] = list(nozzle_stats)
    if nozzle_volume_type is not None:
        settings["nozzle_volume_type"] = list(nozzle_volume_type)
    if filament_map is not None and filament_map.fits(settings):
        settings["filament_map"] = list(filament_map.extruders)
        settings["filament_map_mode"] = "Manual"
        settings["filament_volume_map"] = list(filament_map.volumes)
        if filament_map.pinned:
            settings["filament_nozzle_map"] = list(filament_map.nozzles)


#: A plate's own filament map, which the slicer reads before the project's.
_PLATE_MAP_METADATA = re.compile(
    r'[ \t]*<metadata key="(?:filament_map_mode|filament_maps|filament_volume_maps)"'
    r' value="[^"]*"\s*/>[ \t]*\r?\n?'
)
_PLATE_OPEN = re.compile(r"<plate>[ \t]*\r?\n?")


def _pin_plates(model_settings: str, filament_map: FilamentMap) -> str:
    """``model_settings`` with every ``<plate>`` stating ``filament_map`` in the slicer's
    "Nozzle Manual" mode, replacing whatever map the plate stated (#3955).

    Measured against the deployed slicer (bambu-studio-api, BambuStudio 02.08.02.61,
    2026-10-17), slicing through ``--load-settings`` as Bambuddy does: the project's
    ``filament_map_mode`` "Manual" is not followed, the plate's is. Plain "Manual" is
    still regrouped on an H2C: its grouping drops a filament's side when the filament's
    preset has no variant for the nozzle's flow (the bundled PLA Basic has only
    Standard, so a High Flow slice failed with "Group error in manual mode"). "Nozzle
    Manual" builds the groups from ``filament_map``, the plate's ``filament_volume_maps``
    and the project's ``filament_nozzle_map`` as given, Standard, High Flow or one of
    each. A plate number on the command line makes the CLI want those as its own
    arguments, which the sidecar never passes: "Nozzle Manual" is refused ("Invalid
    parameters to the slicer") and plain "Manual" segfaults. So a pinned file is sliced
    whole (``plate: 0``)."""
    lines = (
        '  <metadata key="filament_map_mode" value="Nozzle Manual"/>\n'
        f'  <metadata key="filament_maps" value="{" ".join(filament_map.extruders)}"/>\n'
        f'  <metadata key="filament_volume_maps" value="{" ".join(filament_map.volumes)}"/>\n'
    )
    return _PLATE_OPEN.sub(
        lambda _: "<plate>\n" + lines, _PLATE_MAP_METADATA.sub("", model_settings)
    )


_PLATE_HEAD = re.compile(r"<plate>.*?(?=<model_instance|</plate>)", re.S)
_PLATE_MAP_MODE = re.compile(r'<metadata key="filament_map_mode" value="([^"]*)"')


def _without_manual_maps(model_settings: str) -> str:
    """``model_settings`` with no ``<plate>`` placing its filaments by hand (#11735): an
    author's "Manual" or "Nozzle Manual" map names the nozzles of the author's printer,
    and the slicer reads it before the project's. A plate that states the slicer's own
    grouping keeps what it states; one that states a map and no mode takes the mode from
    the project, so its map goes too."""

    def head(match: re.Match[str]) -> str:
        text = match.group(0)
        mode = _PLATE_MAP_MODE.search(text)
        if mode is not None and mode.group(1) not in _MANUAL_MAP_MODES:
            return text
        return _PLATE_MAP_METADATA.sub("", text)

    return _PLATE_HEAD.sub(head, model_settings)


def _restate_plates(
    data: bytes, pinned: FilamentMap | None, nozzle_stats: Sequence[str] | None
) -> bytes:
    """``model_settings.config`` with the plates' filament maps as the print has them:
    ``pinned`` on each, or no author's manual one once ``nozzle_stats`` states the
    nozzles. ``data`` itself when neither changes it."""
    if pinned is None and nozzle_stats is None:
        return data
    # An author's file is not checked to be UTF-8; what is not goes back as it came.
    text = data.decode("utf-8", "surrogateescape")
    text = _pin_plates(text, pinned) if pinned is not None else _without_manual_maps(text)
    return text.encode("utf-8", "surrogateescape")


_WHOLE_NUMBER = re.compile(r"\d+")


def _numbers_text(value: Any) -> str | None:
    """A project's list of whole numbers as a plate writes it; ``None`` for anything else."""
    if not isinstance(value, list) or not value:
        return None
    if not all(isinstance(item, str) and _WHOLE_NUMBER.fullmatch(item) for item in value):
        return None
    return " ".join(value)


def state_plate_maps(model_settings: str, settings: Mapping[str, Any]) -> str:
    """``model_settings`` with each ``<plate>`` that states no filament map stating the
    project's (``settings``): its ``filament_map_mode`` and ``filament_map``, and its
    ``filament_volume_map`` when it states one, as Bambu Studio writes them when it saves
    a project (#10229). A plate that states a mode keeps its own, and so does every
    plate of a project that states no mode or no map, or a manual mode.

    Bambu Studio v02.09.02.62 reads the three into the plate's config
    (``src/libslic3r/Format/bbs_3mf.cpp``, the ``FILAMENT_MAP_MODE_ATTR``,
    ``FILAMENT_MAP_ATTR`` and ``FILAMENT_VOL_MAP_ATTR`` branches of the plate metadata
    reader) and writes them back for each plate whose config has a mode
    (``_add_model_config_file_to_archive``). A plate that states none takes the
    project's, each of the three by itself (``PartPlate::get_real_filament_map_mode``,
    ``get_real_filament_maps``, ``get_real_filament_volume_maps``,
    ``src/slic3r/GUI/PartPlate.cpp``), so this changes no slice of the file.

    A plate never states a manual mode here. For a plate in "Manual" or "Nozzle Manual"
    that is sliced by its number, Bambu Studio's CLI takes the maps from its own
    arguments (``src/BambuStudio.cpp``, the ``fmmManual || fmmNozzleManual`` branch under
    ``plate_to_slice != 0``) and reads ``filament_map`` there with no check. Measured
    2026-12-10 with the CLI of 02.09.02.62 on a ten-plate H2C export: ``--slice 1`` ended
    with return code 0 while only the project stated "Manual", and with a segmentation
    fault (139) once each plate stated it too."""
    mode = settings.get("filament_map_mode")
    extruders = _numbers_text(settings.get("filament_map"))
    volumes = _numbers_text(settings.get("filament_volume_map"))
    if not isinstance(mode, str) or not mode or extruders is None:
        return model_settings
    if mode in _MANUAL_MAP_MODES:
        return model_settings
    lines = (
        f'  <metadata key="filament_map_mode" value={quoteattr(mode)}/>\n'
        f'  <metadata key="filament_maps" value="{extruders}"/>\n'
    )
    if volumes is not None:
        lines += f'  <metadata key="filament_volume_maps" value="{volumes}"/>\n'

    def plate(block: re.Match[str]) -> str:
        head, body, tail = block.groups()
        own = body.partition("<model_instance")[0]
        stated = {
            key.group(1)
            for tag in _METADATA_TAG.findall(own)
            if (key := _KEY_ATTRIBUTE.search(tag)) is not None
        }
        if "filament_map_mode" in stated:
            return block.group(0)
        kept = _PLATE_MAP_METADATA.sub("", body)
        return head + "\n" + lines + kept.removeprefix("\r\n").removeprefix("\n") + tail

    return _PLATE_BLOCK.sub(plate, model_settings)


#: Settings a print writes over its plates' own (#6820): each ``(key, value)`` as a
#: ``<plate>`` of ``model_settings.config`` states it, sorted by key.
PlateOverrides = tuple[tuple[str, str], ...]

#: Every setting a ``<plate>`` of ``model_settings.config`` can state, by its process key:
#: the key the plate writes it under, and how the value is written. These are the keys
#: Bambu Studio v02.08.02.61 reads from a plate into the plate's config, and writes back
#: (``src/libslic3r/Format/bbs_3mf.cpp``, ``_handle_start_config_metadata`` and
#: ``_add_model_config_file_to_archive``,
#: https://github.com/bambulab/BambuStudio/blob/v02.08.02.61/src/libslic3r/Format/bbs_3mf.cpp,
#: read 2026-11-20). The reader ignores any other key on a plate, so no other override
#: can lose to one. The CLI applies the plate's config over the process file
#: (``--load-settings``): ``new_print_config.apply(*part_plate->config())``,
#: ``src/BambuStudio.cpp`` ~6890. Measured on 2026-11-20 with the prod slicer pod's
#: binary: a plate's ``print_sequence`` "by object" beat the process file's "by layer"
#: (#6820). This is not a list of allowed settings: every override still goes into the
#: process file; these are only the ones a plate can also state.
#: ``ints``: a list of numbers, split on blanks (``get_vector_from_string``), written
#: space-separated; ``bool``: read with ``std::boolalpha``, so ``true``/``false``.
PLATE_KEYS: dict[str, tuple[str, Literal["text", "ints", "bool"]]] = {
    "curr_bed_type": ("bed_type", "text"),
    "print_sequence": ("print_sequence", "text"),
    "first_layer_print_sequence": ("first_layer_print_sequence", "ints"),
    "other_layers_print_sequence": ("other_layers_print_sequence", "ints"),
    "other_layers_print_sequence_nums": ("other_layers_print_sequence_nums", "text"),
    "spiral_mode": ("spiral_mode", "bool"),
    "filament_map_mode": ("filament_map_mode", "text"),
    "filament_map": ("filament_maps", "ints"),
    "filament_volume_map": ("filament_volume_maps", "ints"),
}

_LIST_SEPARATOR = re.compile(r"[,\s]+")


def _plate_value(value: str | Sequence[str], kind: Literal["text", "ints", "bool"]) -> str:
    """``value`` (as a process preset stores it: a string, or a list of strings) as a
    plate writes it."""
    items = [value] if isinstance(value, str) else list(value)
    if kind == "ints":
        return " ".join(
            part for item in items for part in _LIST_SEPARATOR.split(item.strip()) if part
        )
    text = ",".join(items)
    if kind == "bool":
        return {"1": "true", "0": "false"}.get(text.strip().lower(), text.strip().lower())
    return text


def plate_overrides(overrides: Mapping[str, str | Sequence[str]]) -> PlateOverrides | None:
    """The settings of ``overrides`` (a print's ``process_overrides``, #2998) that a
    plate can state (:data:`PLATE_KEYS`), as the plate writes them, sorted; ``None`` for
    none. A host-side key is never one of them."""
    found = sorted(
        (PLATE_KEYS[key][0], _plate_value(value, PLATE_KEYS[key][1]))
        for key, value in overrides.items()
        if key in PLATE_KEYS
    )
    return tuple(found) or None


_PLATE_BLOCK = re.compile(r"(<plate\b[^<>]*+>)((?:(?!<plate\b|</plate>).)*+)(</plate>)", re.DOTALL)
_ANY_VALUE_ATTRIBUTE = re.compile(r"""(\svalue=)(?:"[^"<>]*+"|'[^'<>]*+')""")


def set_plate_settings(model_settings: str, settings: PlateOverrides) -> str:
    """``model_settings`` with each ``<plate>``'s own value of a key in ``settings``
    replaced (#6820). A key a plate does not state is left to the process file, so a file
    whose plates state none of them comes back unchanged. Only the plates' own
    ``<metadata>`` change; an object's or a part's key of the same name stays. Read back
    with ElementTree; raises :class:`PartSettingsUnwritableError` for a file
    :func:`_parsed_model_settings` refuses, or one whose plates did not take a value."""
    _parsed_model_settings(model_settings)
    wanted = dict(settings)

    def metadata(tag: re.Match[str]) -> str:
        text = tag.group(0)
        key = _KEY_ATTRIBUTE.search(text)
        value = wanted.get(key.group(1)) if key is not None else None
        if value is None:
            return text
        return _ANY_VALUE_ATTRIBUTE.sub(
            lambda found: found.group(1) + quoteattr(value), text, count=1
        )

    def plate(block: re.Match[str]) -> str:
        head, body, tail = block.groups()
        # The plate's own metadata only, not its model instances'.
        own, instances, rest = body.partition("<model_instance")
        return head + _METADATA_TAG.sub(metadata, own) + instances + rest + tail

    written = _PLATE_BLOCK.sub(plate, model_settings)
    for each in _parsed_model_settings(written).iter("plate"):
        for entry in each.findall("metadata"):
            key = entry.get("key", "")
            if key in wanted and entry.get("value") != wanted[key]:
                raise PartSettingsUnwritableError(f"a plate did not take {key}")
    return written


def with_plate_settings(payload: bytes, settings: PlateOverrides | None) -> bytes:
    """``payload`` with :func:`set_plate_settings` applied to its
    ``model_settings.config``; unchanged with no settings or no such file. Raises
    :class:`PartSettingsUnwritableError` as :func:`with_part_settings` does."""
    if not settings:
        return payload
    text = _model_settings_text(payload)
    if text is None:
        return payload
    written = set_plate_settings(text, settings)
    if written == text:
        return payload
    return rezipped(payload, {MODEL_SETTINGS_NAME: written.encode("utf-8")})


def plate_maps_entry(payload: bytes, settings: Mapping[str, Any]) -> dict[str, bytes]:
    """What :func:`rezipped` changes in ``payload`` to apply :func:`state_plate_maps`:
    its ``model_settings.config``, or nothing when no plate changes, the file has none,
    or it cannot be read or written (:class:`PartSettingsUnwritableError`'s cases)."""
    try:
        text = _model_settings_text(payload)
        if text is None:
            return {}
        _parsed_model_settings(text)
        written = state_plate_maps(text, settings)
        if written == text:
            return {}
        _parsed_model_settings(written)
    except PartSettingsUnwritableError:
        return {}
    return {MODEL_SETTINGS_NAME: written.encode("utf-8")}


#: Process settings for the parts of one filament slot (#5571), by slot from 1: each
#: slot's ``(key, value)`` pairs as Bambu Studio's config stores them, sorted by key.
PartOverrides = tuple[tuple[int, tuple[tuple[str, str], ...]], ...]

#: The most ``model_settings.config`` a print reads or writes settings per part in (#5628
#: review). It comes from a library file, so it is untrusted. The largest MakerWorld
#: fixture's is 231,209 bytes (``2178-find-100-mini-frogs-spot-search-game.3mf``, 100
#: objects); this is about 18 times that. A larger one takes no settings per part.
MAX_MODEL_SETTINGS_BYTES = 4 * 1024 * 1024


class PartSettingsUnwritableError(ValueError):
    """A ``model_settings.config`` settings per part cannot be read or written in: past
    :data:`MAX_MODEL_SETTINGS_BYTES`, not UTF-8 or well-formed XML, with a DOCTYPE, or
    with a part the writer did not give its own slot's settings."""


# Each pattern is linear in its input, whatever an untrusted file holds (#5628 review):
# a tag is ``[^<>]*`` (no ``<`` is allowed in an attribute value), and a body is a
# possessive run that stops at the next opening of its kind or ``</object>``, so no
# match scans past the next one and none backtracks.
_OBJECT_BLOCK = re.compile(
    r"(<object\b[^<>]*+>)((?:(?!<object\b|</object>).)*+)(</object>)", re.DOTALL
)
#: A ``<part>``: self-closing (``self`` only), or its open tag and its body up to its
#: ``</part>`` (``body`` ends with the close tag's indent, which :func:`_each_part`
#: gives back to the close tag).
_PART_BLOCK = re.compile(
    r"(?P<self><part\b[^<>]*+(?<=/)>)"
    r"|(?P<open><part\b[^<>]*+>)(?P<body>(?:(?!<part\b|</part>|</object>).)*+)</part>",
    re.DOTALL,
)
_SUBTYPE = re.compile(r'subtype="([^"<>]*+)"')
#: A ``<metadata …>`` tag, and its ``key`` and ``value`` attributes, in any order.
_METADATA_TAG = re.compile(r"<metadata\b[^<>]*+>")
_KEY_ATTRIBUTE = re.compile(r'\skey="([^"<>]*+)"')
_VALUE_ATTRIBUTE = re.compile(r'\svalue="([^"<>]*+)"')


@dataclass(frozen=True)
class _Part:
    """One ``<part>`` as written: ``inner`` is ``None`` for a self-closing one.
    ``object_keys`` are the keys its object states outside its parts."""

    text: str
    open_tag: str
    inner: str | None
    close: str
    object_keys: frozenset[str] = frozenset()


def _parsed_model_settings(model_settings: str) -> ET.Element:
    """``model_settings`` parsed, refused (:class:`PartSettingsUnwritableError`) past
    :data:`MAX_MODEL_SETTINGS_BYTES`, with a DOCTYPE (so no entity is expanded), or when
    it is not well-formed."""
    if len(model_settings) > MAX_MODEL_SETTINGS_BYTES:
        raise PartSettingsUnwritableError("model_settings.config is past its cap")
    if "<!DOCTYPE" in model_settings:
        raise PartSettingsUnwritableError("model_settings.config declares a DOCTYPE")
    try:
        return ET.fromstring(model_settings)
    except ET.ParseError as error:
        raise PartSettingsUnwritableError("model_settings.config is not XML") from error


def _extruder_of(element: ET.Element) -> int | None:
    """``element``'s own first ``extruder`` metadata, as a slot."""
    for metadata in element.findall("metadata"):
        if metadata.get("key") == "extruder":
            value = metadata.get("value", "")
            return int(value) if value.isascii() and value.isdigit() else None
    return None


def _each_part_slot(root: ET.Element) -> Iterator[tuple[ET.Element, int | None, bool]]:
    """Each ``<part>`` in document order, its slot (its ``extruder`` metadata, else its
    object's) and whether it prints (no subtype, or ``normal_part``)."""
    for obj in root.iter("object"):
        own = _extruder_of(obj)
        for part in obj.iter("part"):
            slot = _extruder_of(part)
            printed = part.get("subtype", "normal_part") == "normal_part"
            yield part, slot if slot is not None else own, printed


def _printed_parts(root: ET.Element) -> Iterator[tuple[ET.Element, int]]:
    """Each printed ``<part>`` and its slot (:func:`_each_part_slot`). A part with no
    slot is left out."""
    for part, slot, printed in _each_part_slot(root):
        if printed and slot is not None:
            yield part, slot


def _written_extruder(text: str) -> int | None:
    """The first ``extruder`` metadata tag in ``text``, as a slot, read as
    :func:`_extruder_of` reads an element's: ``None`` when its value is not a number."""
    for tag in _METADATA_TAG.finditer(text):
        key = _KEY_ATTRIBUTE.search(tag.group(0))
        if key is None or key.group(1) != "extruder":
            continue
        value = _VALUE_ATTRIBUTE.search(tag.group(0))
        number = value.group(1) if value is not None else ""
        return int(number) if number.isascii() and number.isdigit() else None
    return None


def _written_keys(text: str) -> frozenset[str]:
    """The ``key`` of every ``<metadata>`` child of ``text`` (a run of sibling elements),
    read with ElementTree, as :func:`_check_written` reads them. Raises
    :class:`PartSettingsUnwritableError` for text that is not well-formed."""
    try:
        wrapper = ET.fromstring(f"<w>{text}</w>")
    except ET.ParseError as error:
        raise PartSettingsUnwritableError("a part or object is not well-formed") from error
    return frozenset(m.get("key", "") for m in wrapper.findall("metadata"))


def _each_part(model_settings: str, part: Callable[[_Part, int | None, bool], str]) -> str:
    """``model_settings`` with every ``<part>`` replaced by ``part(found, slot, printed)``:
    its slot is its ``extruder`` metadata, else its object's; ``printed`` is false for a
    negative part or a modifier. :func:`set_part_settings` and
    :func:`set_part_defaults` write with it; slots are read with ElementTree
    (:func:`printed_part_slots`), and what it wrote is checked so."""

    def object_block(match: re.Match[str]) -> str:
        head, body, tail = match.groups()
        # The object's own extruder is its metadata outside its parts, before them or
        # after, as ElementTree reads its children (#5646).
        outside = _PART_BLOCK.sub("", body)
        own = _written_extruder(outside)
        object_keys = _written_keys(outside)

        def part_block(found: re.Match[str]) -> str:
            closed = found.group("self")
            inner: str | None
            if closed is not None:
                tag, inner, close = closed, None, ""
            else:
                tag, full = found.group("open", "body")
                # The close tag keeps its indent, as the writer's parts have it.
                inner = full.rstrip(" \t")
                close = full[len(inner) :] + "</part>"
            subtype = _SUBTYPE.search(tag)
            printed = subtype is None or subtype.group(1) == "normal_part"
            slot = _written_extruder(inner or "")
            written = _Part(found.group(0), tag, inner, close, object_keys)
            return part(written, slot if slot is not None else own, printed)

        return head + _PART_BLOCK.sub(part_block, body) + tail

    return _OBJECT_BLOCK.sub(object_block, model_settings)


def printed_part_slots(model_settings: str) -> set[int]:
    """The slots (filaments, from 1) a printed ``<part>`` of ``model_settings`` is made
    in (#5571), read with ElementTree. A slot only painted on another part's faces is
    not among them. Raises :class:`PartSettingsUnwritableError` for a file
    :func:`_parsed_model_settings` refuses."""
    return {slot for _, slot in _printed_parts(_parsed_model_settings(model_settings))}


def set_part_settings(model_settings: str, overrides: PartOverrides) -> str:
    """``model_settings`` (``Metadata/model_settings.config``) with each printed part of
    a slot in ``overrides`` carrying that slot's settings as ``<metadata key= value=/>``
    (#5571), each replacing a value the part stated for the key.

    A part's slot is its ``extruder`` metadata, else its object's: the 1-based filament
    the file's writer gave it (§6 of spec 2026-09-22), the dialog's ``slot_id``. A
    negative part or a modifier prints nothing, so it gets none. A self-closing part
    becomes an open and a close tag around its settings.

    The text is rewritten in place, so the rest of the file stays byte for byte, then
    read back with ElementTree (:func:`_check_written`): a printed part of a slot in
    ``overrides`` that does not carry each of its settings once, or a part that took
    another slot's (a file written in a way the patterns do not read), raises
    :class:`PartSettingsUnwritableError`, so no copy's key names settings its bytes
    lack. So does a file :func:`_parsed_model_settings` refuses.

    Bambu Studio v02.08.02.61 reads every key of a ``<part>`` that is not one of its own
    (name, subtype, source, matrix …) into the volume's config
    (``src/libslic3r/Format/bbs_3mf.cpp`` lines 5464-5471 in ``_generate_volumes_new``),
    and slices each volume's region with that config over its object's, over the process
    (``src/libslic3r/PrintObject.cpp`` lines 3105-3122,
    ``region_config_from_model_volume``). Measured with the native slicer image, for an
    output and for an author's library file (#5628): print-flow spec 2026-09-24 §4
    "Settings per part (#5571)"."""
    _parsed_model_settings(model_settings)
    wanted = dict(overrides)

    def part(found: _Part, slot: int | None, printed: bool) -> str:
        settings = wanted.get(slot or 0) if printed else None
        return _with_settings(found, settings) if settings else found.text

    written = _each_part(model_settings, part)
    _check_written(_parsed_model_settings(model_settings), _parsed_model_settings(written), wanted)
    return written


def _with_settings(found: _Part, settings: Sequence[tuple[str, str]]) -> str:
    """``found`` carrying ``settings`` as ``<metadata>``, each replacing a value the part
    stated for its key."""
    if found.inner is None:
        # `<part …/>` as `<part …>` and `</part>`, indented as the writer's parts are.
        open_tag, inner, close = found.open_tag[:-2].rstrip() + ">", "\n", "  </part>"
    else:
        open_tag, inner, close = found.open_tag, found.inner, found.close
    # Each key as it is written below (`quoteattr`), so a key with `&`, `<` or `"`
    # is matched again and replaced; the value in either quote `quoteattr` uses.
    keys = "|".join(re.escape(quoteattr(key)) for key, _ in settings)
    # It starts only where a run of blanks starts, so a long run is scanned once.
    inner = re.sub(
        rf"(?<![ \t])[ \t]*+<metadata key=(?:{keys}) value=(?:\"[^\"]*+\"|'[^']*+')"
        r"\s*+/>[ \t]*+\r?\n?",
        "",
        inner,
    )
    indent = re.search(r"\n([ \t]*+)<metadata", inner)
    pad = indent.group(1) if indent is not None else "   "
    lines = "".join(
        f"{pad}<metadata key={quoteattr(key)} value={quoteattr(value)}/>\n"
        for key, value in settings
    )
    if not inner.endswith("\n"):
        inner += "\n"
    return f"{open_tag}{inner}{lines}{close}"


def set_part_defaults(
    model_settings: str, defaults: PartOverrides, *, skip: Collection[str] = ()
) -> str:
    """``model_settings`` with each printed part of a slot in ``defaults`` carrying that
    slot's settings as :func:`set_part_settings` writes them, except a key the part, its
    object (outside its parts) or ``skip`` has: a default never replaces a value a copy
    states (#9992). The text is rewritten and read back as :func:`set_part_settings`
    does, so :class:`PartSettingsUnwritableError` is raised for a part that did not take
    its keys, or took another slot's."""
    _parsed_model_settings(model_settings)
    wanted = dict(defaults)
    refused = frozenset(skip)

    def part(found: _Part, slot: int | None, printed: bool) -> str:
        settings = wanted.get(slot or 0) if printed else None
        if not settings:
            return found.text
        stated = refused | found.object_keys | _written_keys(found.inner or "")
        unset = tuple((key, value) for key, value in settings if key not in stated)
        return _with_settings(found, unset) if unset else found.text

    written = _each_part(model_settings, part)
    _check_written(
        _parsed_model_settings(model_settings),
        _parsed_model_settings(written),
        wanted,
        defaults_skip=refused,
    )
    return written


def _check_written(
    before: ET.Element,
    after: ET.Element,
    wanted: Mapping[int, tuple[tuple[str, str], ...]],
    *,
    defaults_skip: frozenset[str] | None = None,
) -> None:
    """Raise :class:`PartSettingsUnwritableError` unless each part of ``after`` is its
    part of ``before`` with its own slot's settings, read with ElementTree: a printed
    part of a slot in ``wanted`` carries each of that slot's settings once, and every
    other key a slot sets keeps the values it had. So a part the patterns read as
    another slot than ElementTree does is refused, whether it lacks its settings or
    took another slot's (#5646). A file with a part that is not in exactly one object
    (a nested object, or a part outside any object) is refused too, because the parts
    of ``after`` and ``before`` could not be paired (#5656). With ``defaults_skip`` the
    settings are defaults (:func:`set_part_defaults`): a key the part or its object had
    before, or in ``defaults_skip``, keeps the values it had."""
    keys = {key for settings in wanted.values() for key, _ in settings}

    def values(element: ET.Element, key: str) -> list[str | None]:
        return [m.get("value") for m in element.findall("metadata") if m.get("key") == key]

    parts = list(_each_part_slot(after))
    # `_each_part_slot` walks object by object; `iter("part")` walks in document order.
    # They give the same parts in the same order only while each part sits in exactly
    # one object (no nested object, no part outside an object). A count alone can miss
    # that, because the two shapes can cancel out, so the walk is compared part by part
    # with the document order, and only then zipped with `before`'s parts.
    in_order = list(after.iter("part"))
    if len(parts) != len(in_order) or any(
        element is not ordered for (element, _, _), ordered in zip(parts, in_order, strict=True)
    ):
        raise PartSettingsUnwritableError("a part is not in exactly one object")
    if len(in_order) != sum(1 for _ in before.iter("part")):
        raise PartSettingsUnwritableError("the parts changed in the write")
    owners = {part: obj for obj in before.iter("object") for part in obj.iter("part")}
    for (element, slot, printed), old in zip(parts, before.iter("part"), strict=True):
        own = dict(wanted.get(slot, ())) if printed and slot is not None else {}
        if defaults_skip is not None:
            own = {
                key: value
                for key, value in own.items()
                if key not in defaults_skip
                and not values(old, key)
                and not values(owners[old], key)
            }
        for key in keys:
            expected = [own[key]] if key in own else values(old, key)
            if values(element, key) != expected:
                raise PartSettingsUnwritableError(f"a part of slot {slot} did not take {key}")


def _model_settings_text(payload: bytes) -> str | None:
    """``payload``'s ``model_settings.config`` as text, to be written into and rezipped
    (:func:`rezipped`); ``None`` with no such file. Raises
    :class:`PartSettingsUnwritableError` for an archive whose entries declare more than
    :data:`MAX_UNCOMPRESSED_BYTES` in all, since the rezip inflates each entry it does
    not copy raw, for a ``model_settings.config`` past
    :data:`MAX_MODEL_SETTINGS_BYTES` (read in chunks, never past it), not UTF-8, or not
    a zip."""
    try:
        with zipfile.ZipFile(io.BytesIO(payload)) as archive:
            if MODEL_SETTINGS_NAME not in archive.namelist():
                return None
            if sum(info.file_size for info in archive.infolist()) > MAX_UNCOMPRESSED_BYTES:
                raise PartSettingsUnwritableError(
                    f"the archive inflates past {MAX_UNCOMPRESSED_BYTES} bytes"
                )
            raw = _read_capped(archive, MODEL_SETTINGS_NAME, MAX_MODEL_SETTINGS_BYTES)
        return raw.decode("utf-8")
    except PartSettingsUnwritableError:
        raise
    except (zipfile.BadZipFile, ValueError) as error:
        raise PartSettingsUnwritableError(str(error)) from error


def _with_model_settings(payload: bytes, change: Callable[[str], str]) -> bytes:
    """``payload`` with ``change`` applied to its ``model_settings.config``; unchanged
    with no such file. Raises :class:`PartSettingsUnwritableError` as
    :func:`_model_settings_text` does, and whatever ``change`` raises."""
    text = _model_settings_text(payload)
    if text is None:
        return payload
    return rezipped(payload, {MODEL_SETTINGS_NAME: change(text).encode("utf-8")})


def with_part_settings(payload: bytes, overrides: PartOverrides | None) -> bytes:
    """``payload`` with :func:`set_part_settings` applied to its
    ``model_settings.config``; unchanged with no overrides or no such file. Raises
    :class:`PartSettingsUnwritableError` as :func:`_with_model_settings` does, or for one
    :func:`set_part_settings` refuses."""
    if not overrides:
        return payload
    return _with_model_settings(payload, lambda text: set_part_settings(text, overrides))


def with_part_defaults(
    payload: bytes, defaults: PartOverrides, *, skip: Collection[str] = ()
) -> bytes:
    """``payload`` with :func:`set_part_defaults` applied to its
    ``model_settings.config``; unchanged with no defaults or no such file. Raises
    :class:`PartSettingsUnwritableError` as :func:`with_part_settings` does."""
    if not defaults:
        return payload
    return _with_model_settings(payload, lambda text: set_part_defaults(text, defaults, skip=skip))


#: Bambu Studio's full project_settings.config is ~80 KB; more is not one, but a zip bomb.
MAX_SETTINGS_BYTES = 1024 * 1024
#: An untrusted library 3MF (#484) past this is not read at all. The largest real one
#: measured, a sliced multi-plate archive, inflates to 73 MB; a rewrite holds the file
#: and its copy at once, so this is about the most one print may cost in memory.
MAX_UNCOMPRESSED_BYTES = 256 * 1024 * 1024
#: A plate's gcode in a 3MF: the file is sliced already.
_GCODE = re.compile(r"Metadata/plate_\d+\.gcode")


def nozzles_statable(payload: bytes) -> bool:
    """Whether :func:`state_nozzles` can rewrite ``payload``: a 3MF whose
    ``project_settings.config`` is Bambu's JSON, and which holds no gcode, so the slicer
    will read those settings (#484). A sliced file is printed as it was sliced, and a 3MF
    from another slicer has no such settings to write into.

    A library file is untrusted, so nothing is inflated past a cap: the declared sizes
    are checked first (the settings against :data:`MAX_SETTINGS_BYTES`, the archive
    against :data:`MAX_UNCOMPRESSED_BYTES`), then every entry is read in bounded chunks,
    which :mod:`zipfile` stops at its declared size, so a header that understates one is
    a CRC failure rather than a bomb. Any of these is not statable: the file prints as
    it is."""
    try:
        with zipfile.ZipFile(io.BytesIO(payload)) as archive:
            return _statable(archive)
    except (zipfile.BadZipFile, ValueError):
        return False


def _statable(archive: zipfile.ZipFile) -> bool:
    """:func:`nozzles_statable` of an archive already open. Raises what reading it
    raises (:class:`zipfile.BadZipFile`, :class:`ValueError`)."""
    infos = archive.infolist()
    names = [info.filename for info in infos]
    if PROJECT_SETTINGS_NAME not in names or any(map(_GCODE.fullmatch, names)):
        return False
    if sum(info.file_size for info in infos) > MAX_UNCOMPRESSED_BYTES:
        return False
    if archive.getinfo(PROJECT_SETTINGS_NAME).file_size > MAX_SETTINGS_BYTES:
        return False
    # Reads each entry in 1 MiB chunks and checks its CRC; None when all match.
    if archive.testzip() is not None:
        return False
    settings = _read_capped(archive, PROJECT_SETTINGS_NAME, MAX_SETTINGS_BYTES)
    return isinstance(json.loads(settings), dict)


class ArchiveTooLargeError(ValueError):
    """An entry, or the whole 3MF, inflated past its cap."""


class PaintCodeTooLongError(ValueError):
    """A triangle's paint code is longer than the parse was allowed (:func:`parse_model`'s
    ``max_code_digits``)."""


class TooManyTrianglesError(ValueError):
    """A model file holds more triangles, or more vertices than they could name, than
    the parse was allowed (:func:`parse_model`'s ``max_triangles``); ``kind`` says
    which."""

    def __init__(self, message: str, kind: Literal["triangles", "vertices"]) -> None:
        super().__init__(message)
        self.kind = kind


#: The chunk every untrusted entry is inflated in.
_CHUNK = 1024 * 1024


def read_project_settings(archive: zipfile.ZipFile) -> Any:
    """``project_settings.config``, parsed, read within :data:`MAX_SETTINGS_BYTES`. The
    file is untrusted: every reader uses this cap, so plate fit and the send read the
    same settings (#6792). Raises ``KeyError`` (no entry), :class:`ArchiveTooLargeError`
    or another ``ValueError`` (past the cap, not JSON)."""
    return json.loads(_read_capped(archive, PROJECT_SETTINGS_NAME, MAX_SETTINGS_BYTES))


def _read_capped(archive: zipfile.ZipFile, name: str, cap: int) -> bytes:
    """``name``'s bytes, read in chunks and refused past ``cap``, whatever its header
    declares."""
    data = bytearray()
    with archive.open(name) as entry:
        while chunk := entry.read(_CHUNK):
            data += chunk
            if len(data) > cap:
                raise ArchiveTooLargeError(f"{name} inflates past {cap} bytes")
    return bytes(data)


_MESH = f"{{{CORE_NS}}}mesh"
_VERTICES = f"{{{CORE_NS}}}vertices"
_VERTEX = f"{{{CORE_NS}}}vertex"
_TRIANGLES = f"{{{CORE_NS}}}triangles"
#: The most distinct triangle ``pid`` values one mesh may name. A ``pid`` is a property
#: group's resource id, so a real file names a handful per mesh; each new one costs a
#: dict entry, and an untrusted file could otherwise name one per triangle (#2024).
#: Generous on purpose: far past any slicer's output, far below what memory notices.
MAX_MESH_PIDS = 10_000
_TRIANGLE = f"{{{CORE_NS}}}triangle"
#: PrusaSlicer's per-triangle multi-material painting; Bambu Studio's is
#: `PAINT_ATTRIBUTE`.
_PRUSA_PAINT = "{http://schemas.slic3r.org/3mf/2017/06}mmu_segmentation"


@dataclass(frozen=True)
class MeshArrays:
    """A ``<mesh>``'s vertices and triangles, as arrays rather than an element each."""

    #: ``(n, 3)`` float64.
    vertices: np.ndarray
    #: ``(m, 3)`` int64: each triangle's ``v1``, ``v2``, ``v3``.
    faces: np.ndarray
    #: Each triangle's ``pid`` as an index into `pids`, or -1 when it has none.
    pid: np.ndarray
    pids: tuple[str, ...]
    #: Each triangle's ``p1``, or -1 when it has none.
    p1: np.ndarray
    #: Each triangle's Bambu Studio ``paint_color`` (``""`` for one without), or None
    #: when no triangle carries one (#1965).
    paint: tuple[str, ...] | None
    #: Whether any triangle carries PrusaSlicer's multi-material painting.
    prusa_painted: bool


@dataclass(frozen=True)
class ParsedModel:
    """A 3MF model file: its tree, in which every ``<mesh>``'s ``<vertices>`` and
    ``<triangles>`` are left empty, and those meshes' arrays, by ``<mesh>`` element."""

    root: ET.Element
    meshes: dict[ET.Element, MeshArrays]


class _MeshTarget:
    """An `ET.XMLParser` target building the tree as `ET.TreeBuilder` does, except a
    mesh's ``<vertex>`` and ``<triangle>`` elements, which go straight into arrays: an
    element costs some 500 bytes against the 30-odd of XML it is read from, so a model
    entry at the archive's cap would otherwise take gigabytes (#1949). Arrays cost
    about what the XML does.

    With ``max_triangles`` and ``max_vertices``, the parse stops at the triangle or the
    vertex past them, every mesh counted together: what bounds the arrays' memory,
    whatever the entry's size."""

    def __init__(
        self,
        max_triangles: int | None = None,
        max_vertices: int | None = None,
        max_code_digits: int = MAX_CODE_DIGITS,
    ) -> None:
        self.builder = ET.TreeBuilder()
        self._max_code_digits = max_code_digits
        self.meshes: dict[ET.Element, MeshArrays] = {}
        self._max_triangles = max_triangles
        self._max_vertices = max_vertices
        self._triangles = 0
        self._vertices = 0
        self._open: list[ET.Element] = []
        #: Depth inside an element read into the arrays, whose content is dropped.
        self._skipping = 0
        self._reset()

    def _reset(self) -> None:
        self._points = array("d")
        self._faces = array("q")
        self._pid = array("i")
        self._pids: dict[str, int] = {}
        self._p1 = array("q")
        self._paint: list[str] | None = None
        self._prusa_painted = False
        #: The ``<vertices>`` and ``<triangles>`` blocks this mesh has had.
        self._blocks: set[str] = set()

    def _within(self, parent: str) -> bool:
        return len(self._open) >= 2 and self._open[-1].tag == parent and self._open[-2].tag == _MESH

    def start(self, tag: str, attrs: dict[str, str]) -> None:
        if self._skipping:
            self._skipping += 1
        elif tag == _VERTEX and self._within(_VERTICES):
            self._skipping = 1
            self._vertices += 1
            if self._max_vertices is not None and self._vertices > self._max_vertices:
                raise TooManyTrianglesError(
                    f"stores more than {self._max_vertices:,} vertices, three for every"
                    " triangle allowed",
                    "vertices",
                )
            self._points.extend(
                (float(attrs.get("x", 0)), float(attrs.get("y", 0)), float(attrs.get("z", 0)))
            )
        elif tag == _TRIANGLE and self._within(_TRIANGLES):
            self._skipping = 1
            self._triangles += 1
            if self._max_triangles is not None and self._triangles > self._max_triangles:
                raise TooManyTrianglesError(
                    f"stores more than {self._max_triangles:,} triangles", "triangles"
                )
            self._faces.extend(
                (int(attrs.get("v1", 0)), int(attrs.get("v2", 0)), int(attrs.get("v3", 0)))
            )
            pid = attrs.get("pid")
            if pid is not None and pid not in self._pids and len(self._pids) >= MAX_MESH_PIDS:
                raise ValueError(f"a <mesh> names more than {MAX_MESH_PIDS} property groups")
            self._pid.append(-1 if pid is None else self._pids.setdefault(pid, len(self._pids)))
            p1 = attrs.get("p1")
            self._p1.append(-1 if p1 is None else int(p1 or 0))
            code = attrs.get(PAINT_ATTRIBUTE)
            if code and len(code) > self._max_code_digits:
                raise PaintCodeTooLongError(
                    f"a triangle's {PAINT_ATTRIBUTE} is longer than {self._max_code_digits} digits"
                )
            if code and self._paint is None:
                # The faces before the first painted one are unpainted.
                self._paint = [""] * (len(self._p1) - 1)
            if self._paint is not None:
                self._paint.append(code or "")
            self._prusa_painted = self._prusa_painted or bool(attrs.get(_PRUSA_PAINT))
        else:
            if tag == _MESH:
                if any(element.tag == _MESH for element in self._open):
                    raise ValueError("a <mesh> inside another <mesh>")
                self._reset()
            elif tag in (_VERTICES, _TRIANGLES) and self._open and self._open[-1].tag == _MESH:
                # One of each, as the spec has it: a second would be appended to the
                # first, so its indices would not mean what the writer meant (#2024).
                if tag in self._blocks:
                    raise ValueError(f"a <mesh> with more than one <{tag.rpartition('}')[2]}>")
                self._blocks.add(tag)
            self._open.append(self.builder.start(tag, attrs))

    def end(self, tag: str) -> None:
        if self._skipping:
            self._skipping -= 1
            return
        element = self.builder.end(tag)
        self._open.pop()
        if tag == _MESH:
            self.meshes[element] = MeshArrays(
                vertices=np.frombuffer(self._points, dtype=np.float64).reshape(-1, 3),
                faces=np.frombuffer(self._faces, dtype=np.int64).reshape(-1, 3),
                pid=np.frombuffer(self._pid, dtype=np.int32),
                pids=tuple(self._pids),
                p1=np.frombuffer(self._p1, dtype=np.int64),
                paint=tuple(self._paint) if self._paint is not None else None,
                prusa_painted=self._prusa_painted,
            )
            self._reset()

    def data(self, text: str) -> None:
        if not self._skipping:
            self.builder.data(text)

    def close(self) -> ET.Element:
        return self.builder.close()


#: A model entry is held whole, to be read by :func:`_written_mesh`, up to this size;
#: a larger one is parsed as it inflates, as every entry was before #3679.
_HELD_ENTRY = 64 * 1024 * 1024
#: The values of a ``<vertex>`` and a ``<triangle>`` as :func:`object_model` writes
#: them: a coordinate as `_number` writes it (fixed point, at most six decimals), an
#: index in decimal digits, a paint code in hex. Each is one `float`, `int`, numpy and
#: the parse agree on, and holds no ``<``, ``&`` or quote, so a tag written so reads as
#: the parse reads it.
_COORDINATE = rb"-?[0-9]{1,24}(?:\.[0-9]{1,6})?"
_INDEX = rb"[0-9]{1,18}"
_CODE = rb"[0-9A-Fa-f]{1,%d}" % MAX_CODE_DIGITS


def _vertex_tag(coordinate: bytes) -> bytes:
    return rb'<vertex x="%s" y="%s" z="%s"/>' % (coordinate, coordinate, coordinate)


def _triangle_tag(index: bytes, code: bytes) -> bytes:
    return rb'<triangle v1="%s" v2="%s" v3="%s"(?: %s="%s")?/>' % (
        index,
        index,
        index,
        PAINT_ATTRIBUTE.encode(),
        code,
    )


#: A window of a block that holds nothing but those tags and the space between them.
_ONLY_VERTICES = re.compile(rb"(?:\s*%s)*\s*" % _vertex_tag(_COORDINATE))
_ONLY_TRIANGLES = re.compile(rb"(?:\s*%s)*\s*" % _triangle_tag(_INDEX, _CODE))
#: Each triangle's paint code, empty for one without.
_TRIANGLE_CODES = re.compile(_triangle_tag(_INDEX, b"(%s)" % _CODE))
_PAINT_CODES = re.compile(rb' %s="%s"' % (PAINT_ATTRIBUTE.encode(), _CODE))
#: The text around a tag's values, each turned to a space: what is left of a block
#: these patterns matched is its numbers, space-separated, for `np.fromstring`.
_VERTEX_TEXT = (b'<vertex x="', b'" y="', b'" z="', b'"/>')
_TRIANGLE_TEXT = (b'<triangle v1="', b'" v2="', b'" v3="', b'"/>')


def _numbers(window: bytes, text: tuple[bytes, ...], dtype: type) -> np.ndarray:
    for each in text:
        window = window.replace(each, b" ")
    return np.fromstring(window, dtype=dtype, sep=" ")


def _written_mesh(
    data: bytes | bytearray,
    max_triangles: int | None,
    max_vertices: int | None,
    max_code_digits: int = MAX_CODE_DIGITS,
) -> ParsedModel | None:
    """``data`` as :func:`parse_model` reads it, when it is an object file in
    :func:`object_model`'s shape: its ``<vertices>`` and ``<triangles>`` read straight
    into arrays by pattern, in C, and the rest parsed as XML with those two emptied
    (#3679). A Python call per vertex and triangle was most of recolouring a large
    3MF: 49 s for an 86 MB one, whose covers are redrawn from its meshes.

    ``None`` unless the file has one ``<mesh>`` with one ``<vertices>`` and one
    ``<triangles>``, each holding only tags written exactly as that writer writes them
    and the space between, no comment, CDATA, doctype or processing instruction past
    the declaration (where a block's tags could hide), and no more vertices or
    triangles, and no longer paint code, than allowed: :func:`parse_model` then parses it
    as it always has, and raises whatever it raises."""
    if b"<!" in data or data.find(b"<?", 1) != -1:
        return None
    blocks = []
    for tag in (b"vertices", b"triangles"):
        opening, closing = b"<%s>" % tag, b"</%s>" % tag
        if data.count(opening) != 1 or data.count(closing) != 1:
            return None
        start, end = data.find(opening) + len(opening), data.find(closing)
        if start > end:
            return None
        blocks.append((start, end))
    (vertices_at, vertices_end), (triangles_at, triangles_end) = blocks
    if vertices_end > triangles_at:
        return None
    # Each window is checked to hold nothing but the writer's tags, then its numbers are
    # read in C: the text around them turned to spaces, the rest left to numpy.
    points: list[np.ndarray] = []
    for low, high in _windows(data, vertices_at, vertices_end):
        if _ONLY_VERTICES.fullmatch(data, low, high) is None:
            return None
        values = _numbers(bytes(data[low:high]), _VERTEX_TEXT, np.float64)
        if len(values) != 3 * data.count(b"<vertex ", low, high):
            return None
        points.append(values)
    faces: list[np.ndarray] = []
    codes: list[str] = []
    painted = data.find(PAINT_ATTRIBUTE.encode(), triangles_at, triangles_end) != -1
    for low, high in _windows(data, triangles_at, triangles_end):
        if _ONLY_TRIANGLES.fullmatch(data, low, high) is None:
            return None
        window = bytes(data[low:high])
        if painted:
            # Decoded together: a call per triangle was a second of a large file. The
            # codes are hex, so a newline joins and splits them unambiguously.
            found = _TRIANGLE_CODES.findall(window)
            if found:
                codes.extend(b"\n".join(found).decode("ascii").split("\n"))
            window = _PAINT_CODES.sub(b"", window)
        values = _numbers(window, _TRIANGLE_TEXT, np.int64)
        if len(values) != 3 * data.count(b"<triangle ", low, high):
            return None
        faces.append(values)
    vertices = np.concatenate(points).reshape(-1, 3) if points else np.empty((0, 3))
    triangles = np.concatenate(faces).reshape(-1, 3) if faces else np.empty((0, 3), dtype=np.int64)
    if (max_vertices is not None and len(vertices) > max_vertices) or (
        max_triangles is not None and len(triangles) > max_triangles
    ):
        return None
    if any(len(code) > max_code_digits for code in codes):
        return None
    target = _MeshTarget()
    parser = ET.XMLParser(target=target)
    for low, high in ((0, vertices_at), (vertices_end, triangles_at), (triangles_end, len(data))):
        parser.feed(data[low:high])
    root: ET.Element = parser.close()
    # The two blocks are the one mesh's own: a ``<vertices>`` anywhere else, or a
    # second mesh, is something the parse reads otherwise.
    if (
        len(target.meshes) != 1
        or sum(1 for _ in root.iter(_VERTICES)) != 1
        or sum(1 for _ in root.iter(_TRIANGLES)) != 1
    ):
        return None
    mesh = next(iter(target.meshes))
    if mesh.find(_VERTICES) is None or mesh.find(_TRIANGLES) is None:
        return None
    count = len(triangles)
    target.meshes[mesh] = MeshArrays(
        vertices=vertices,
        faces=triangles,
        pid=np.full(count, -1, dtype=np.int32),
        pids=(),
        p1=np.full(count, -1, dtype=np.int64),
        paint=tuple(codes) if any(codes) else None,
        prusa_painted=False,
    )
    return ParsedModel(root, target.meshes)


def parse_model(
    archive: zipfile.ZipFile,
    name: str,
    cap: int | None = MAX_UNCOMPRESSED_BYTES,
    *,
    max_triangles: int | None = None,
    max_vertices: int | None = None,
    max_code_digits: int = MAX_CODE_DIGITS,
) -> ParsedModel:
    """Model file ``name``, inflated in chunks and refused past ``cap`` (``None``: no
    cap), parsed as it inflates, its meshes read into arrays (`_MeshTarget`), refused
    past ``max_triangles`` or ``max_vertices`` (:class:`TooManyTrianglesError`) when
    given, and past a paint code longer than ``max_code_digits``
    (:class:`PaintCodeTooLongError`). ``ET.ParseError`` when it is not XML, ``ValueError``
    when a vertex or triangle is not numbers."""
    target = _MeshTarget(max_triangles, max_vertices, max_code_digits)
    parser = ET.XMLParser(target=target)

    def feed(chunk: bytes | bytearray) -> None:
        try:
            parser.feed(chunk)
        except OverflowError:
            # An index past 64 bits: as unreadable as one that is not a number.
            raise ValueError(f"{name} has a vertex index out of range") from None

    read = 0
    # Held whole while it fits, to be read by pattern (#3679); fed to the parse once
    # it is past what is held, or when it is not in the writer's shape.
    held: bytearray | None = bytearray()
    with archive.open(name) as entry:
        while chunk := entry.read(_CHUNK):
            read += len(chunk)
            if cap is not None and read > cap:
                raise ArchiveTooLargeError(f"{name} inflates past {cap} bytes")
            if held is None:
                feed(chunk)
                continue
            held += chunk
            if read > _HELD_ENTRY:
                feed(held)
                held = None
    if held is not None:
        written = _written_mesh(held, max_triangles, max_vertices, max_code_digits)
        if written is not None:
            return written
        for at in range(0, len(held), _CHUNK):
            feed(held[at : at + _CHUNK])
    root: ET.Element = parser.close()
    return ParsedModel(root, target.meshes)


def state_nozzles(
    payload: bytes,
    *,
    nozzle_stats: Sequence[str] | None = None,
    nozzle_volume_type: Sequence[str] | None = None,
    filament_colour: Sequence[str] | None = None,
    filament_map: FilamentMap | None = None,
) -> bytes:
    """``payload`` stating the nozzles as :func:`replate_3mf` does, and the spools'
    ``filament_colour`` (#476), changed in nothing else: an author's file is printed
    where its author placed it, every plate as they laid it out (#313, #484, #1752).
    Colours of another count than the file's filaments are not stated, since its parts'
    extruder numbers index into them. Only for a file :func:`nozzles_statable` accepts.
    The same file and choices always give the same bytes, so a copy uploaded earlier
    can be found by its hash.

    Each entry is copied through in chunks, counted against
    :data:`MAX_UNCOMPRESSED_BYTES`, so no more than a chunk of it is ever inflated in
    memory (:class:`ArchiveTooLargeError` past the cap)."""
    total = 0
    buffer = io.BytesIO()
    with (
        zipfile.ZipFile(io.BytesIO(payload)) as archive,
        zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as out,
    ):
        pinned = filament_map if filament_map is not None and filament_map.pinned else None
        if pinned is not None and (
            PROJECT_SETTINGS_NAME not in archive.namelist()
            or not pinned.fits(
                json.loads(_read_capped(archive, PROJECT_SETTINGS_NAME, MAX_SETTINGS_BYTES))
            )
        ):
            pinned = None
        for info in archive.infolist():
            name = info.filename
            if name == MODEL_SETTINGS_NAME and (pinned is not None or nozzle_stats is not None):
                # Counted against the archive's cap, as every entry is: an author's model
                # settings list every part, so it can outgrow the project settings' cap.
                text = _read_capped(archive, name, MAX_UNCOMPRESSED_BYTES - total)
                data = _restate_plates(text, pinned, nozzle_stats)
                total += len(data)
                if total > MAX_UNCOMPRESSED_BYTES:
                    raise ArchiveTooLargeError(
                        f"the 3MF inflates past {MAX_UNCOMPRESSED_BYTES} bytes"
                    )
                out.writestr(_entry(name), data)
                continue
            if name == PROJECT_SETTINGS_NAME:
                settings = json.loads(_read_capped(archive, name, MAX_SETTINGS_BYTES))
                _state_nozzles(settings, nozzle_stats, nozzle_volume_type, filament_map)
                if filament_colour is not None and len(filament_colour) == len(
                    settings.get("filament_colour") or []
                ):
                    settings["filament_colour"] = list(filament_colour)
                data = (json.dumps(settings, indent=4) + "\n").encode("utf-8")
                total += len(data)
                out.writestr(_entry(name), data)
                continue
            with archive.open(info) as source, out.open(_entry(name), "w") as target:
                while chunk := source.read(_CHUNK):
                    total += len(chunk)
                    if total > MAX_UNCOMPRESSED_BYTES:
                        raise ArchiveTooLargeError(
                            f"the 3MF inflates past {MAX_UNCOMPRESSED_BYTES} bytes"
                        )
                    target.write(chunk)
    return buffer.getvalue()


#: A paint code anywhere in a model file, captured: what :func:`hint_painted_slots`
#: decodes. Read in windows overlapping by more than a code's length, so a code that a
#: window boundary splits is read whole from the next window.
_ANY_PAINT_CODE = re.compile(rb'\s%s="(%s)"' % (PAINT_ATTRIBUTE.encode(), _CODE))
_CODE_OVERLAP = MAX_CODE_DIGITS + 64
#: The name a slot hint's part carries in the 3MF, so a person reading it knows it.
SLOT_HINT_NAME = "ScadBuddy slot hint"
_SETTINGS_OBJECT = re.compile(rb'(<object\s+id="(\d+)"[^>]*>)(.*?)(</object>)', re.S)
_ANY_ID = re.compile(rb'\sid="(\d+)"')


#: The most digits of distinct paint codes :func:`hint_painted_slots` decodes in one
#: file. Each distinct code is held and decoded once, so this bounds both; a file past
#: it is left without hints (the slice is still checked, ``sliced_as_planned``). A real
#: two-colour project's codes are a few thousand digits. The by-object count
#: (``bambuddy/clearance.py``) holds its own read of a file to it too, and past it
#: counts no painting (#6823).
MAX_HINT_PAINT_DIGITS = 4_000_000


def _painted_states(archive: zipfile.ZipFile, name: str, codes: DistinctCodes) -> set[int]:
    """The extruders ``name``'s triangles are painted with, read as Bambu Studio reads
    a code (:func:`~scadbuddy.render.paint.states`), in windows overlapping by more
    than a code, so a code a window boundary splits is read whole from the next."""
    found: set[int] = set()
    tail = b""
    with archive.open(name) as entry:
        while chunk := entry.read(_CHUNK):
            window = tail + chunk
            found |= codes.states(
                code.decode("ascii") for code in set(_ANY_PAINT_CODE.findall(window))
            )
            tail = window[-_CODE_OVERLAP:]
    return found


def _object_slots(archive: zipfile.ZipFile, names: set[str]) -> dict[str, set[int]]:
    """Each root object's id and the extruders its painting prints with: its own mesh's,
    and each component's, whether in another model file or in the root. The root is
    read by :func:`parse_model`, its meshes as arrays."""
    model = parse_model(archive, ROOT_MODEL_NAME)
    codes = DistinctCodes(MAX_HINT_PAINT_DIGITS, skip_unreadable=True)
    objects = list(model.root.iter(f"{{{CORE_NS}}}object"))
    own: dict[str, set[int]] = {}
    for obj in objects:
        found: set[int] = set()
        for mesh in obj.iter(f"{{{CORE_NS}}}mesh"):
            arrays = model.meshes.get(mesh)
            if arrays is not None and arrays.paint:
                found |= codes.states(arrays.paint)
        own[obj.get("id", "")] = found
    files: dict[str, set[int]] = {}
    slots: dict[str, set[int]] = {}
    for obj in objects:
        found = set(own[obj.get("id", "")])
        for component in obj.iter(f"{{{CORE_NS}}}component"):
            path = (component.get(f"{{{PRODUCTION_NS}}}path") or "").lstrip("/")
            if not path or path == ROOT_MODEL_NAME:
                found |= own.get(component.get("objectid", ""), set())
            elif path in names:
                if path not in files:
                    files[path] = _painted_states(archive, path, codes)
                found |= files[path]
        if found:
            slots[obj.get("id", "")] = found
    return slots


def hint_painted_slots(payload: bytes) -> bytes:
    """``payload`` with every filament an object's painting prints with named on a part
    of that object that prints nothing (#4013), else unchanged.

    Bambuddy, slicing one plate, gives each filament slot it thinks the plate leaves
    unused the preset of one it uses (``substitute_unused_plate_filaments``). It finds
    the used slots from each object's and part's ``extruder`` and from the painting, but
    reads the painting as one slot per hex digit, which is not Bambu Studio's encoding:
    a triangle painted with filament 2 is ``8``, read as slot 8. Slot 2 is then
    "unused", and the black spool slices with the glow preset and colour. Each hint is
    a ``negative_part`` with no geometry, carrying an ``extruder`` Bambuddy does read.
    Bambu Studio loads a part with no component and cuts nothing with it, so the plate
    slices as before (library 5065 against 4962: the same toolchanges, 1 s apart). A
    part id past every id in the settings keeps a hint from naming a real part or
    object file.

    Only for a file :func:`nozzles_statable` accepts, which has bounded it."""
    with zipfile.ZipFile(io.BytesIO(payload)) as archive:
        names = set(archive.namelist())
        if MODEL_SETTINGS_NAME not in names or ROOT_MODEL_NAME not in names:
            return payload
        try:
            settings = _read_capped(archive, MODEL_SETTINGS_NAME, MAX_SETTINGS_BYTES)
            hints = _object_slots(archive, names)
        except (ET.ParseError, ValueError):
            # Unreadable, or past a cap: no hint, and the slice is still checked.
            return payload
    if not hints:
        return payload
    next_id = max((int(found) for found in _ANY_ID.findall(settings)), default=0) + 1

    def hinted(match: re.Match[bytes]) -> bytes:
        nonlocal next_id
        slots = hints.get(match.group(2).decode("ascii"))
        if not slots:
            return match.group(0)
        parts = b""
        for slot in sorted(slots):
            parts += (
                b'    <part id="%d" subtype="negative_part">\n'
                b'      <metadata key="name" value="%s"/>\n'
                b'      <metadata key="extruder" value="%d"/>\n'
                b"    </part>\n  " % (next_id, SLOT_HINT_NAME.encode(), slot)
            )
            next_id += 1
        return match.group(1) + match.group(3) + parts + match.group(4)

    changed = _SETTINGS_OBJECT.sub(hinted, settings)
    if changed == settings:
        return payload
    return rezipped(payload, {MODEL_SETTINGS_NAME: changed})


#: Who laid a 3MF out, which decides how a print lays it out for the printer (#1752):
#: ``scadbuddy`` is re-placed for the printer's plate (:func:`replate_3mf`), ``author``
#: keeps its plates, each moved as one group as Bambu Studio adapts a project made for
#: another printer (``send`` ``objects_within_reach``, #6820), and states the nozzles
#: (:func:`state_nozzles`), and ``as_is`` is sliced as it stands.
Layout = Literal["scadbuddy", "author", "as_is"]


def layout_of(payload: bytes) -> Layout:
    """Who laid ``payload`` out, judged from its bytes alone, whatever they were
    obtained from (a render, or a file in Bambuddy's library).

    ``scadbuddy``: its ``print_settings_id`` is :data:`PRESET_PLACEHOLDER` (its printer
    is named since #2639; Bambu Studio names a process when it saves) and its plates read
    back as this writer lays them out, one assembly per plate. ``author``: any other
    file :func:`nozzles_statable` accepts, a project Bambu Studio (or ScadBuddy, before
    someone re-saved it there) laid out, whose placement and plates are the author's.
    ``as_is``: anything else (sliced, another slicer's, past the caps), which nothing
    can be stated into. The caps are checked first, so the plates are read back only
    from a file already bounded. The answer is kept by the bytes' sha256
    (:data:`_LAYOUTS`, #10293)."""
    return _LAYOUTS.read(payload, _layout_of)


#: :func:`layout_of`'s and :func:`stated_tower_off`'s answers, by the file's sha256
#: (`render/file_facts.py`): a print check and a run of the analyzers ask them of one
#: file several times each, and each ask read the archive again.
_LAYOUTS: Kept[Layout] = Kept()
_TOWERS_OFF: Kept[bool] = Kept()


def forget_layouts() -> None:
    """Drop every kept :func:`layout_of` and :func:`stated_tower_off` answer."""
    _LAYOUTS.forget()
    _TOWERS_OFF.forget()


def _layout_of(payload: bytes) -> Layout:
    try:
        with zipfile.ZipFile(io.BytesIO(payload)) as archive:
            return _layout(archive)
    except (zipfile.BadZipFile, ValueError):
        return "as_is"


def _layout(archive: zipfile.ZipFile) -> Layout:
    """:func:`layout_of` of an archive already open."""
    try:
        if not _statable(archive):
            return "as_is"
    except (zipfile.BadZipFile, ValueError):
        return "as_is"
    try:
        settings = json.loads(_read_capped(archive, PROJECT_SETTINGS_NAME, MAX_SETTINGS_BYTES))
        if settings.get("print_settings_id") != PRESET_PLACEHOLDER:
            return "author"
        if not all(each.object_files for each in laid_out_plates(archive)):
            return "author"
    except (KeyError, ValueError, ET.ParseError, zipfile.BadZipFile):
        return "author"
    return "scadbuddy"


def stated_tower_off(payload: bytes) -> bool:
    """Whether ``payload`` is laid out by ScadBuddy (:func:`layout_of` ``scadbuddy``) and
    states the prime tower off (#3770): an Arrange that packed with no room for a tower.
    The slicer slices with a process preset that replaces the file's own
    ``enable_prime_tower``, so the print run sends the file's ``"0"`` as a process
    override (``prime_tower.file_tower_overrides``). Any other file is false. The
    answer is kept by the bytes' sha256 (:data:`_TOWERS_OFF`)."""
    return _TOWERS_OFF.read(payload, _stated_tower_off)


def _stated_tower_off(payload: bytes) -> bool:
    try:
        with zipfile.ZipFile(io.BytesIO(payload)) as archive:
            if _layout(archive) != "scadbuddy":
                return False
            settings = json.loads(_read_capped(archive, PROJECT_SETTINGS_NAME, MAX_SETTINGS_BYTES))
    except (KeyError, ValueError, zipfile.BadZipFile):
        return False
    return isinstance(settings, dict) and _tower_off(settings)


def _read_settings(payload: bytes) -> tuple[Layout, dict[str, Any]] | None:
    """``payload``'s :func:`layout_of` and ``project_settings.config``, or ``None``: a
    file the send prints as it is (``as_is``), or one with no readable settings."""
    try:
        with zipfile.ZipFile(io.BytesIO(payload)) as archive:
            layout = _layout(archive)
            if layout == "as_is":
                return None
            settings = json.loads(_read_capped(archive, PROJECT_SETTINGS_NAME, MAX_SETTINGS_BYTES))
    except (KeyError, ValueError, zipfile.BadZipFile):
        return None
    return (layout, settings) if isinstance(settings, dict) else None


def author_settings(payload: bytes) -> dict[str, Any] | None:
    """``payload``'s ``project_settings.config`` when it is an author's layout, the
    only one whose tower the send sizes from the file (``send.file_tower`` in
    ``send.towers_within_reach``, #6770); otherwise ``None``. A file that ScadBuddy laid
    out goes through :func:`replate_3mf`, which sizes the tower from each plate's own
    parts."""
    if layout_of(payload) != "author":
        # The kept answer: plate fit asks this of each file on each run (#10293).
        return None
    read = _read_settings(payload)
    return read[1] if read is not None and read[0] == "author" else None


def part_settings_slots(payload: bytes) -> set[int] | None:
    """The slots a printed part of ``payload`` is made in (:func:`printed_part_slots`),
    or ``None`` when nothing can be written into it (:func:`layout_of` ``as_is``, or not
    a zip), so it takes no settings per part (#5571). One pass over the archive judges
    both (#5637). A file with no ``model_settings.config`` has no part to carry them: an
    empty set.

    ``model_settings.config`` is read in chunks against :data:`MAX_MODEL_SETTINGS_BYTES`
    and parsed with ElementTree (:func:`printed_part_slots`). One past the cap, not
    UTF-8, not well-formed or with a DOCTYPE raises :class:`PartSettingsUnwritableError`,
    as :func:`with_part_settings` would refuse to write into it (#5628 review), so the
    caller names that file in its refusal (#5646)."""
    try:
        with zipfile.ZipFile(io.BytesIO(payload)) as archive:
            if _layout(archive) == "as_is":
                return None
            if MODEL_SETTINGS_NAME not in archive.namelist():
                return set()
            try:
                raw = _read_capped(archive, MODEL_SETTINGS_NAME, MAX_MODEL_SETTINGS_BYTES)
            except ValueError as error:
                raise PartSettingsUnwritableError(str(error)) from error
    except zipfile.BadZipFile:
        return None
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError as error:
        raise PartSettingsUnwritableError(str(error)) from error
    return printed_part_slots(text)


#: The most triangles :func:`slot_volumes` reads from one file. A file past it has no
#: volumes, and a caller falls back to the slot order it uses without them.
MAX_VOLUME_TRIANGLES = 1_000_000


def _metadata_value(element: ET.Element, key: str) -> str | None:
    return next((m.get("value") for m in element.findall("metadata") if m.get("key") == key), None)


def _scale(transform: str | None) -> float:
    """How much a component's ``transform`` scales a volume: the absolute determinant of
    its 3 by 3 part, 1 without one."""
    values = [float(value) for value in (transform or "").split()]
    return (
        abs(float(np.linalg.det(np.array(values[:9]).reshape(3, 3)))) if len(values) == 12 else 1.0
    )


def slot_volumes(payload: bytes, plate_id: int | None) -> dict[int, float] | None:
    """Each slot's summed mesh volume (mm³) of its printed parts on plate ``plate_id``
    (every plate for ``None``), a part counted once per instance of its object on the
    plate (#9992). A part's slot is :func:`printed_part_slots`'; its mesh is the object
    with the part's id in the model file its object's component names, scaled by that
    component's transform. A slot with no part on the plate is not a key.

    ``None`` when the volumes cannot be told: a painted file (a slot is also painted onto
    faces), a file with no ``model_settings.config`` or a part whose mesh is not found, a
    nested object, or one past a read cap (:data:`MAX_MODEL_SETTINGS_BYTES`,
    :data:`MAX_UNCOMPRESSED_BYTES`, :data:`MAX_VOLUME_TRIANGLES`), or not readable."""
    return plate_volumes(payload, plate_id).volumes


@dataclass(frozen=True)
class PlateVolumes:
    """What :func:`plate_volumes` read of a plate's printed parts."""

    #: Each slot's summed mesh volume (mm³), as :func:`slot_volumes` gives it.
    volumes: dict[int, float] | None
    #: Whether a printed part is painted, so it prints in more than its own slot's
    #: filament. When a cap or an unreadable mesh stops the parse, any painting in the
    #: file's entries counts (:func:`_painted_anywhere`).
    painted: bool
    #: Whether the file has a ``model_settings.config``: without one no part can take a
    #: setting, and :func:`with_part_defaults` leaves the file unchanged.
    settings: bool = True


#: What :mod:`zipfile` raises for an entry it cannot inflate, besides
#: :class:`zipfile.BadZipFile`: a corrupt deflate stream (:class:`zlib.error`), a
#: truncated one (:class:`EOFError`), an encrypted entry (:class:`RuntimeError`) or an
#: unknown compression method (:class:`NotImplementedError`).
_UNINFLATABLE = (zlib.error, EOFError, RuntimeError, NotImplementedError)


def plate_volumes(payload: bytes, plate_id: int | None) -> PlateVolumes:
    """:func:`slot_volumes`, and whether a printed part on the plate is painted, from
    the one parse of the plate's meshes (#9992): a painted part prints in several slots'
    filaments, so no one slot's per-part settings may set it. A file that is not a zip,
    with no ``model_settings.config`` (``settings`` false) or with a nested object
    counts as not painted: :func:`with_part_defaults` refuses the first and the last,
    and leaves the second unchanged. An entry that cannot be inflated counts as
    painted, since painting is not ruled out."""
    try:
        with zipfile.ZipFile(io.BytesIO(payload)) as archive:
            if MODEL_SETTINGS_NAME not in archive.namelist():
                return PlateVolumes(None, painted=False, settings=False)
            raw = _read_capped(archive, MODEL_SETTINGS_NAME, MAX_MODEL_SETTINGS_BYTES)
            settings = _parsed_model_settings(raw.decode("utf-8"))
            try:
                return _slot_volumes(archive, settings, plate_id)
            except (PaintCodeTooLongError, *_UNINFLATABLE):
                return PlateVolumes(None, painted=True)
            except (zipfile.BadZipFile, KeyError, ValueError, ET.ParseError):
                # A cap or an unreadable mesh stopped the parse before it saw every part.
                return PlateVolumes(None, painted=_painted_anywhere(archive))
    except _UNINFLATABLE:
        return PlateVolumes(None, painted=True)
    except (zipfile.BadZipFile, KeyError, ValueError, ET.ParseError):
        return PlateVolumes(None, painted=False, settings=False)


def takes_part_defaults(
    payload: bytes, defaults: PartOverrides, *, skip: Collection[str] = ()
) -> bool:
    """Whether :func:`with_part_defaults` writes ``defaults`` into ``payload``'s parts:
    false for a file with no ``model_settings.config``, one whose
    ``model_settings.config`` cannot be inflated (:data:`_UNINFLATABLE`, which
    :func:`plate_volumes` counts as painted), or one it refuses
    (:class:`PartSettingsUnwritableError`). The text is written and checked as
    :func:`set_part_defaults` does, but not rezipped."""
    try:
        text = _model_settings_text(payload)
    except (PartSettingsUnwritableError, *_UNINFLATABLE):
        return False
    if text is None:
        return False
    try:
        set_part_defaults(text, defaults, skip=skip)
    except PartSettingsUnwritableError:
        return False
    return True


#: A painted triangle's attribute, Bambu Studio's (:data:`PAINT_ATTRIBUTE`) or
#: PrusaSlicer's (:data:`_PRUSA_PAINT`), with a value that is not empty, in either
#: quote and with blanks around ``=`` as XML allows.
_PAINTED = re.compile(
    rb"""(?:%s(?<=\s%s)|mmu_segmentation)\s*=\s*["'][^"']""" % ((PAINT_ATTRIBUTE.encode(),) * 2)
)
#: The entries :func:`_painted_anywhere` does not scan: images hold no mesh.
_IMAGE_SUFFIXES = (".png", ".jpg", ".jpeg", ".gif", ".bmp", ".webp")
#: The bytes of one read kept for the next, so an attribute split across two reads is
#: still found.
_PAINTED_OVERLAP = 64


def _painted_anywhere(archive: zipfile.ZipFile) -> bool:
    """Whether an entry of ``archive`` holds a painted triangle (:data:`_PAINTED`), found
    by scanning its bytes in :data:`_CHUNK` reads rather than parsing them. Every entry
    but an image is scanned, since a component's ``p:path`` may name a mesh entry by any
    name. True too when the entries inflate past :data:`MAX_UNCOMPRESSED_BYTES` in all,
    or one cannot be read: painting that cannot be ruled out counts."""
    total = 0
    try:
        for info in archive.infolist():
            if info.is_dir() or info.filename.lower().endswith(_IMAGE_SUFFIXES):
                continue
            tail = b""
            with archive.open(info) as entry:
                while chunk := entry.read(_CHUNK):
                    total += len(chunk)
                    if total > MAX_UNCOMPRESSED_BYTES:
                        return True
                    window = tail + chunk
                    if _PAINTED.search(window):
                        return True
                    tail = window[-_PAINTED_OVERLAP:]
    except (zipfile.BadZipFile, ValueError, *_UNINFLATABLE):
        return True
    return False


def _slot_volumes(
    archive: zipfile.ZipFile, settings: ET.Element, plate_id: int | None
) -> PlateVolumes:
    instances: Counter[str] = Counter()
    for plate in settings.iter("plate"):
        if plate_id is None or _metadata_value(plate, "plater_id") == str(plate_id):
            for instance in plate.iter("model_instance"):
                instances[_metadata_value(instance, "object_id") or ""] += 1
    owners = {part: obj for obj in settings.iter("object") for part in obj.iter("part")}
    # A nested object, or a part outside any object, would count a part twice or never:
    # `_check_written` refuses the same files.
    if len(owners) != sum(1 for _ in settings.iter("part")) or any(
        obj.find(".//object") is not None for obj in settings.iter("object")
    ):
        return PlateVolumes(None, painted=False)
    wanted = [
        (part, slot, instances[owners[part].get("id", "")])
        for part, slot in _printed_parts(settings)
        if instances[owners[part].get("id", "")]
    ]
    volumes: dict[int, float] = {}
    if not wanted:
        return PlateVolumes(volumes, painted=False)
    triangles, size = MAX_VOLUME_TRIANGLES, MAX_UNCOMPRESSED_BYTES
    models: dict[str, ParsedModel] = {}

    def model(name: str) -> ParsedModel:
        nonlocal triangles, size
        if name not in models:
            found = parse_model(
                archive, name, size, max_triangles=triangles, max_vertices=3 * triangles
            )
            triangles -= sum(len(arrays.faces) for arrays in found.meshes.values())
            size -= archive.getinfo(name).file_size
            models[name] = found
        return models[name]

    root = model(ROOT_MODEL_NAME).root
    objects = {obj.get("id"): obj for obj in root.iter(f"{{{CORE_NS}}}object")}
    item_scale: dict[str | None, float] = {}
    for item in root.iter(f"{{{CORE_NS}}}item"):
        item_scale.setdefault(item.get("objectid"), _scale(item.get("transform")))
    # Each part is read past one whose mesh is not found, so a painted part after it is
    # still seen.
    found_all = True
    painted = False
    for part, slot, count in wanted:
        part_id = part.get("id")
        owner = owners[part].get("id")
        parent = objects.get(owner)
        component = next(
            (
                c
                for c in (parent.iter(f"{{{CORE_NS}}}component") if parent is not None else ())
                if c.get("objectid") == part_id
            ),
            None,
        )
        if component is None:
            found_all = False
            continue
        path = (component.get(f"{{{PRODUCTION_NS}}}path") or "").lstrip("/") or ROOT_MODEL_NAME
        if path not in archive.namelist():
            found_all = False
            continue
        found = model(path)
        mesh = next(
            (
                m
                for o in found.root.iter(f"{{{CORE_NS}}}object")
                if o.get("id") == part_id
                for m in o.iter(_MESH)
            ),
            None,
        )
        arrays = found.meshes.get(mesh) if mesh is not None else None
        if arrays is None:
            found_all = False
            continue
        if arrays.paint or arrays.prusa_painted:
            painted = True
            continue
        volume = abs(signed_volume(arrays.vertices, arrays.faces))
        volumes[slot] = volumes.get(slot, 0.0) + (
            volume * _scale(component.get("transform")) * item_scale.get(owner, 1.0) * count
        )
    return PlateVolumes(volumes if found_all and not painted else None, painted=painted)


#: The colour an STL is wrapped in: it carries none, and a print recolors it for its
#: spool (#476).
STL_COLOUR = "#FFFFFF"


def stl_3mf(payload: bytes, *, model_name: str = "model") -> bytes:
    """An STL as ScadBuddy's own 3MF of one plate and one filament (#1752), so a print
    of it is laid out, stated and recolored as a render's is. Without covers: an STL
    has none to keep, and drawing one for an untrusted mesh is not worth its time.
    Raises :class:`ValueError` for bytes that hold no triangles."""
    mesh = trimesh.load(io.BytesIO(payload), file_type="stl", force="mesh")
    if not isinstance(mesh, trimesh.Trimesh) or mesh.is_empty:
        raise ValueError("the STL holds no triangles")
    with tempfile.TemporaryDirectory() as scratch:
        out = Path(scratch) / "model.3mf"
        write_bambu_3mf(
            [ColourPart(1, "Color 1", STL_COLOUR, mesh)],
            out,
            thumbnails=None,
            model_name=model_name,
        )
        return out.read_bytes()


def _entry(name: str) -> zipfile.ZipInfo:
    """An entry as ScadBuddy writes one: a fixed time, and covers stored."""
    info = zipfile.ZipInfo(name, date_time=ZIP_TIMESTAMP)
    info.compress_type = zipfile.ZIP_STORED if name.endswith(".png") else zipfile.ZIP_DEFLATED
    return info


def rezipped(payload: bytes, changed: Mapping[str, bytes]) -> bytes:
    """``payload`` with each entry in ``changed`` replaced, written in the writer's policy
    (:func:`_entry`). When this writer wrote ``payload``, a replated file is
    byte-identical to one written for this plate directly, covers included. A file from
    elsewhere (Bambu Studio's, MakerWorld's) is still valid, but its untouched DEFLATED
    entries keep their own compressed streams, so its bytes differ from a fresh write
    (#3438).

    An entry left unchanged and already in that policy is copied as its compressed
    bytes (:func:`~scadbuddy.render.zipcopy.copy_raw`, #2942) rather than inflated and
    deflated again: those are the mesh objects, nearly all of a large file."""
    source = io.BytesIO(payload)
    buffer = io.BytesIO()
    raw_copy = raw_copy_checked()
    with (
        zipfile.ZipFile(source) as archive,
        zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as out,
    ):
        for info in archive.infolist():
            name = info.filename
            entry = _entry(name)
            if (
                raw_copy
                and name not in changed
                and info.compress_type == entry.compress_type
                and not info.flag_bits & ENCRYPTED
            ):
                copy_raw(source, info, out, date_time=ZIP_TIMESTAMP)
                continue
            out.writestr(entry, changed[name] if name in changed else _inflated(archive, info))
    return buffer.getvalue()


def _inflated(archive: zipfile.ZipFile, info: zipfile.ZipInfo) -> bytes:
    """``info``'s bytes, inflated in :data:`_CHUNK` reads, which :mod:`zipfile` stops at
    the entry's declared size. ``archive.read`` inflates the whole compressed stream in
    one call before it trims to that size, so a small entry declared over a bomb takes
    its full inflated size in memory: measured 2026-12-06 on CPython 3.12.3, an entry
    declared at 10 bytes over 200 MiB of deflated zeros peaked at 437 MiB under
    ``tracemalloc`` with ``read`` and at 2 MiB in these reads."""
    data = bytearray()
    with archive.open(info) as entry:
        while chunk := entry.read(_CHUNK):
            data += chunk
    return bytes(data)
