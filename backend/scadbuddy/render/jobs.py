from __future__ import annotations

import asyncio
import json
import logging
import os
import secrets
import shutil
import threading
import time
import uuid
from collections.abc import AsyncIterator, Callable, Iterator, Mapping, Sequence
from concurrent.futures import CancelledError, Executor, Future
from contextlib import (
    AbstractContextManager,
    AsyncExitStack,
    asynccontextmanager,
    contextmanager,
    nullcontext,
    suppress,
)
from dataclasses import dataclass, replace
from functools import partial
from pathlib import Path
from typing import Any, NamedTuple

from scadbuddy.core.config import DEFAULT_READ_MAX_OBJECTS, Config
from scadbuddy.core.fontconfig import env_for
from scadbuddy.core.metrics import Metrics, RenderStage
from scadbuddy.core.paths import (
    BUILTIN_PREFIX,
    SCHEMA_CACHE_NAME,
    SOURCE_NAME,
    DataPaths,
    model_path,
    result_name,
)
from scadbuddy.core.tracing import failure_class, span
from scadbuddy.library.assets import UsesAssets, file_assets
from scadbuddy.library.fonts import (
    GLYPH_CHECK_TIMEOUT,
    font_coverage,
    font_families,
    missing_glyphs,
)
from scadbuddy.library.history import ModelHistory
from scadbuddy.library.libraries import (
    CheckoutFetcher,
    CheckoutGate,
    ModelLibrary,
    declared_libraries,
    require_checkouts,
    resolve_search_path,
    search_path,
)
from scadbuddy.meshmodel.paint import carry_paint, read_carried, select, turned, write_carried
from scadbuddy.meshmodel.scene import SCENE_NAME
from scadbuddy.render.bambu3mf import PlateParts, single_plate, write_plates_3mf
from scadbuddy.render.colours import colour_alpha, colour_hex, stored_alpha
from scadbuddy.render.glb import BoundingBox, bounding_box, write_glb
from scadbuddy.render.job_models import PLATE_WRITER
from scadbuddy.render.job_models import Job as Job
from scadbuddy.render.job_models import JobResult as JobResult
from scadbuddy.render.job_models import JobState as JobState
from scadbuddy.render.job_models import PartInfo as PartInfo
from scadbuddy.render.job_models import PlateInfo as PlateInfo
from scadbuddy.render.provenance import source_version
from scadbuddy.render.runner import OpenSCADError, ProcessOutput, cached_schema, render_3mf
from scadbuddy.render.schema import CustomizerSchema, ParamValue
from scadbuddy.render.solids import (
    STAGED_ASSET_PREFIX,
    render_solids,
    solid_file,
    solid_mesh,
    whole_less_others,
    write_solid,
)
from scadbuddy.render.split import ColourPart, Paint, group_shells, split_by_material
from scadbuddy.render.thumbnail import PlateThumbnails, render_plate_thumbnails
from scadbuddy.workflows.packing import GAP_MM

# The `X as X` imports above are re-exports: the job models lived here before they
# were split out, and routes and tests import them here.

logger = logging.getLogger(__name__)

RAW_RENDER_NAME = "render.3mf"
MODEL_NAME = "model.3mf"
PREVIEW_NAME = "preview.glb"
LAYOUT_NAME = "layout.json"

# Material 0 is OpenSCAD's "Default": geometry no color() call reached.
UNCOLOURED_MATERIAL_INDEX = 0
UNCOLOURED_WARNING = "uncoloured geometry present; parts are not closed"
THUMBNAIL_TIMEOUT_WARNING = "plate thumbnail timed out; the 3MF carries no cover image"
THUMBNAIL_FAILED_WARNING = "plate thumbnail failed; the 3MF carries no cover image"
MISSING_FILE_WARNING = "OpenSCAD could not open {name}; the model rendered without it"
#: The same fact on a render that failed, where "rendered without it" is untrue.
MISSING_FILE_FAILED_WARNING = "OpenSCAD could not open {name}"
#: The most plates a template may ask for with `echo(plates = N)`. Each plate is a
#: render plus a solid render per colour of its own, so this bounds a job's cost.
MAX_PLATES = 16
#: Most objects a template may declare with `echo(objects = N)` (#956): each is a render.
MAX_OBJECTS = 16
#: Most OpenSCAD renders one layout runs, plates times objects (#3250), each with a solid
#: render per colour: the bound a job had before objects, so 16 plates of 16 objects
#: cannot run 256.
MAX_RENDERS = 16


def unreadable_colour_warnings(
    schema: CustomizerSchema, params: Mapping[str, ParamValue]
) -> list[str]:
    """A warning for each colour parameter whose value is not a colour OpenSCAD reads
    (a malformed hex, an unknown name): no part can match it, so it gets no extruder."""
    warnings: list[str] = []
    for parameter in schema.parameters:
        if parameter.type != "color":
            continue
        value = params.get(parameter.name, parameter.initial)
        if colour_hex(value) is None:
            warnings.append(
                f"colour parameter {parameter.name!r} is {value!r}, not a colour; "
                "it gets no extruder"
            )
    return warnings


def missing_glyph_warnings(
    schema: CustomizerSchema,
    params: Mapping[str, ParamValue],
    coverage: Callable[[str, float], tuple[str, list[tuple[int, int]]] | None],
    budget: float = GLYPH_CHECK_TIMEOUT,
    clock: Callable[[], float] = time.monotonic,
) -> list[str]:
    """A warning for each font parameter whose family has no glyph for characters in
    the model's text parameters (#2358): OpenSCAD's ``text()`` leaves those out without
    a word, so an emoji renders as a gap. Every text parameter is checked against every
    font parameter, as nothing says which text a font draws: a string that never
    reaches ``text()`` (a label, a file name, a mode) can raise a warning too.
    docs/user-guide.md says so. ``coverage`` is given what is left of ``budget``, one
    wait shared by every font, so a wedged fontconfig costs the render ``budget`` once,
    not per font; a font past it gets no check."""
    texts = "".join(
        str(params.get(p.name, p.initial) or "") for p in schema.parameters if p.type == "string"
    )
    if not texts:
        return []
    warnings: list[str] = []
    skipped: list[str] = []
    deadline = clock() + budget
    for parameter in schema.parameters:
        if parameter.type != "font":
            continue
        font = str(params.get(parameter.name, parameter.initial) or "")
        # Before the budget, and on purpose: a font naming no family (the default) is
        # never asked about, so past the budget it is not one left unchecked either, and
        # the log lists only fonts that name a family. Parsing the name asks nothing.
        if not font_families(font):
            continue
        left = deadline - clock()
        if skipped or left <= 0:
            skipped.append(parameter.name)
            continue
        missing = missing_glyphs(font, texts, coverage(font, left))
        if missing:
            warnings.append(
                f"font {font!r} has no glyph for {' '.join(missing)}; the text leaves them out"
            )
    if skipped:
        # Nothing reaches the user for these, so a wedged fontconfig shows here.
        logger.debug(
            "glyph check budget of %.1fs spent; not checked: %s", budget, ", ".join(skipped)
        )
    return warnings


def failed_render_warnings(
    missing_files: Sequence[str], schema: CustomizerSchema, params: Mapping[str, ParamValue]
) -> list[str]:
    """The warnings a failed render can still give (#408): a file it could not open
    is often why it failed -- a template that draws only the picture then renders
    nothing -- and an unreadable colour is a fact about the parameters either way."""
    return [
        *(MISSING_FILE_FAILED_WARNING.format(name=name) for name in missing_files),
        *unreadable_colour_warnings(schema, params),
    ]


def extruder_order(
    parts: Sequence[ColourPart], schema: CustomizerSchema, params: Mapping[str, ParamValue]
) -> list[ColourPart]:
    """The split parts in extruder order: spec §7's "extruder 1 = first colour
    parameter".

    OpenSCAD numbers its materials in the order the geometry first uses each colour,
    not in parameter order, so a model that draws its second colour first would
    otherwise swap its extruders. Each part is matched to the first colour parameter,
    in declaration order, whose rendered value is that part's colour; parameters that
    share a value therefore share one extruder, and one no geometry uses gets none.
    Every part no parameter names -- a hard-coded colour, one computed from a
    parameter, the uncoloured Default -- follows, in OpenSCAD's material order."""
    ranks: dict[str, int] = {}
    for parameter in schema.parameters:
        if parameter.type != "color":
            continue
        colour = colour_hex(params.get(parameter.name, parameter.initial))
        if colour is not None:
            ranks.setdefault(colour, len(ranks))

    def rank(part: ColourPart) -> int:
        if part.material_index == UNCOLOURED_MATERIAL_INDEX:
            return len(ranks)
        return ranks.get(part.colour, len(ranks))

    return sorted(parts, key=rank)


def part_alphas(schema: CustomizerSchema, params: Mapping[str, ParamValue]) -> dict[str, int]:
    """Each translucent colour's alpha byte (owner, 2026-11-14): the colour parameters
    whose value carries an alpha below FF (`#RRGGBBAA`, a translucent spool picked on the
    Customize page), by the `#RRGGBB` their parts render in. Parameters that share a
    colour are one part, so the first one's alpha wins, as in :func:`extruder_order`."""
    alphas: dict[str, int] = {}
    seen: set[str] = set()
    for parameter in schema.parameters:
        if parameter.type != "color":
            continue
        value = params.get(parameter.name, parameter.initial)
        colour = colour_hex(value)
        if colour is None or colour in seen:
            continue
        seen.add(colour)
        alpha = colour_alpha(value)
        if alpha is not None:
            alphas[colour] = alpha
    return alphas


def with_alphas(parts: Sequence[ColourPart], alphas: Mapping[str, int]) -> list[ColourPart]:
    """``parts``, each translucent colour's with its alpha (:func:`part_alphas`)."""
    return [
        replace(part, alpha=alphas[part.colour]) if part.colour in alphas else part
        for part in parts
    ]


async def solid_parts(
    scad_path: Path,
    schema: CustomizerSchema,
    params: Mapping[str, ParamValue],
    preview_parts: Sequence[ColourPart],
    work_dir: Path,
    *,
    config: Config,
    extra_defines: Sequence[str] = (),
) -> tuple[list[ColourPart], list[str]]:
    """The parts the 3MF is written from: one closed solid per colour where OpenSCAD can
    give us one, else one made from the whole model less the other colours' solids
    (`solids.whole_less_others`), else the open split mesh."""
    if any(part.material_index == UNCOLOURED_MATERIAL_INDEX for part in preview_parts):
        return list(preview_parts), [UNCOLOURED_WARNING]
    solids = await render_solids(
        scad_path,
        schema,
        params,
        [part.colour for part in preview_parts],
        work_dir,
        config=config,
        extra_defines=extra_defines,
    )
    rendered = set(solids.meshes)
    # Booleans over the whole model are CPU work: off the loop (#3788).
    solids = await _thread_to_end(whole_less_others, preview_parts, solids)
    for index, part in enumerate(preview_parts, start=1):
        if part.colour in solids.meshes and part.colour not in rendered:
            # The layout reads a solid part back from its wrapper render's file
            # (`_part_sources`), which this colour's failed render never wrote.
            await _thread_to_end(
                write_solid, solid_file(work_dir, index), solids.meshes[part.colour], part.colour
            )
    parts = [
        part if part.colour not in solids.meshes else replace(part, mesh=solids.meshes[part.colour])
        for part in preview_parts
    ]
    return parts, solids.warnings


def plate_defines(index: int) -> list[str]:
    """The `-D` that makes a multi-plate template draw only plate ``index`` (spec §6.4)."""
    return ["-D", f"$plate={index}"]


def object_defines(index: int) -> list[str]:
    """The `-D` that makes a template draw only its declared object ``index`` (#956)."""
    return ["-D", f"$object={index}"]


@dataclass(frozen=True)
class PartSource:
    """Where a layout part's mesh is on disk, relative to the render's directory:
    a closed solid's own file, or the material of a split render; and, for a mesh
    model's painted part, the file of the painting carried onto it (#2146)."""

    file: str
    solid: bool = False
    paint: str | None = None


@dataclass(frozen=True)
class PlateLayout:
    """What the 3MF of a render is written from: its plates, and the one filament
    list their extruder numbers index into."""

    plates: list[PlateParts]
    colours: list[str]
    warnings: list[str]
    #: The everything-at-once render's box: what the preview shows and the result reports.
    bbox: BoundingBox
    #: Each plate's `PartSource`s, in the order of its parts.
    sources: list[tuple[PartSource, ...]]

    def save(self, path: Path) -> None:
        """The layout as JSON beside the files its parts are read from; no meshes."""
        plates = [
            {
                "extruders": list(plate.extruders),
                "parts": [
                    {
                        "material_index": part.material_index,
                        "name": part.name,
                        "colour": part.colour,
                        "file": source.file,
                        "solid": source.solid,
                        **({"negative": True} if part.negative else {}),
                        # Only a translucent part's, so an opaque layout reads as before.
                        **({"alpha": part.alpha} if part.alpha < 255 else {}),
                        **({"paint": source.paint} if source.paint is not None else {}),
                        # A mirrored painting's corner order (#4015), which the piece's mesh
                        # file does not carry.
                        **(
                            {"paint_reversed": True}
                            if part.paint is not None and part.paint.reversed
                            else {}
                        ),
                        # Left out for the first object, so a layout of one reads as before.
                        **({"object": number} if number != 1 else {}),
                    }
                    for part, source, number in zip(
                        plate.parts, sources, plate.objects, strict=True
                    )
                ],
            }
            for plate, sources in zip(self.plates, self.sources, strict=True)
        ]
        document = {
            "plates": plates,
            "colours": self.colours,
            "warnings": self.warnings,
            "bbox": self.bbox.model_dump(mode="json"),
        }
        path.write_text(json.dumps(document), encoding="utf-8")

    @classmethod
    def load(cls, path: Path) -> PlateLayout:
        """What :meth:`save` wrote, the meshes re-read from the files it names."""
        work = path.parent
        document = json.loads(path.read_text(encoding="utf-8"))
        splits: dict[str, list[ColourPart]] = {}

        def part(entry: dict[str, Any]) -> tuple[ColourPart, PartSource]:
            source = PartSource(entry["file"], entry["solid"], entry.get("paint"))
            if source.solid:
                mesh, paint = solid_mesh(work / source.file), None
                if mesh is None:
                    raise ValueError(f"{source.file} holds no solid")
            else:
                if source.file not in splits:
                    splits[source.file] = split_by_material(work / source.file)
                split = next(
                    split
                    for split in splits[source.file]
                    if split.material_index == entry["material_index"]
                )
                mesh, paint = split.mesh, split.paint
            if source.paint is not None:
                mesh, paint = read_carried(work / source.paint, mesh)
            if paint is not None and entry.get("paint_reversed"):
                paint = Paint(paint.codes, paint.colours, reversed=True)
            return (
                ColourPart(
                    entry["material_index"],
                    entry["name"],
                    entry["colour"],
                    mesh,
                    paint,
                    negative=bool(entry.get("negative", False)),
                    alpha=stored_alpha(entry.get("alpha")),
                ),
                source,
            )

        plates: list[PlateParts] = []
        sources: list[tuple[PartSource, ...]] = []
        for plate in document["plates"]:
            parts = [part(entry) for entry in plate["parts"]]
            plates.append(
                PlateParts(
                    tuple(p for p, _ in parts),
                    tuple(plate["extruders"]),
                    tuple(int(entry.get("object", 1)) for entry in plate["parts"]),
                )
            )
            sources.append(tuple(s for _, s in parts))
        return cls(
            plates,
            document["colours"],
            document["warnings"],
            BoundingBox.model_validate(document["bbox"]),
            sources,
        )


def _part_sources(
    work_dir: Path, raw: Path, split: Sequence[ColourPart], parts: Sequence[ColourPart]
) -> tuple[PartSource, ...]:
    """Where each of ``parts`` is on disk. `solid_parts` returns the very part it was
    given where it has no closed solid for that colour, so a part that is not its
    split is the wrapper render of its position (`solid_file`)."""
    return tuple(
        PartSource(raw.relative_to(work_dir).as_posix())
        if part is given
        else PartSource(solid_file(raw.parent, index).relative_to(work_dir).as_posix(), solid=True)
        for index, (part, given) in enumerate(zip(parts, split, strict=True), start=1)
    )


#: What OpenSCAD logs when the render it is asked to export draws nothing, with an
#: `ERROR:` prefix from OpenSCAD 2026.12.07 on (`render/diagnostics.py` `_SUMMARY_RE`).
EMPTY_TOP_LEVEL = "Current top level object is empty."


def _is_empty_top_level(line: str) -> bool:
    return line.strip().removeprefix("ERROR:").strip() == EMPTY_TOP_LEVEL


def _empty_plate(index: int, count: int) -> str:
    return (
        f"plate {index} of {count} rendered no geometry: the template asks for "
        f"echo(plates = {count}) but draws nothing when $plate = {index}"
    )


def _empty_object(index: int, count: int) -> str:
    return (
        f"object {index} of {count} rendered no geometry: the template asks for "
        f"echo(objects = {count}) but draws nothing when $object = {index}"
    )


def _piece_label(
    plate: int | None, plates: int, obj: int | None, objects: int, *, counts: bool = True
) -> str:
    """How an error names one render of a layout: its plate, its object, or both, with
    each count ("plate 2 of 3") or, for a warning, without ("plate 2")."""
    names = []
    if plate is not None:
        names.append(f"plate {plate} of {plates}" if counts else f"plate {plate}")
    if obj is not None:
        names.append(f"object {obj} of {objects}" if counts else f"object {obj}")
    return ", ".join(names)


async def plate_layout(
    scad_path: Path,
    schema: CustomizerSchema,
    params: Mapping[str, ParamValue],
    preview_parts: Sequence[ColourPart],
    count: int,
    work_dir: Path,
    *,
    config: Config,
    objects: int = 1,
) -> PlateLayout:
    """The plates of a render: one for an ordinary template, ``count`` for one that
    asked for more with `echo(plates = N)` (spec §6.4), each holding the ``objects`` a
    template declared with `echo(objects = N)` (#956).

    Plate *k* is its own render with ``$plate = k``, split, then the per-colour solids
    of §6.3 with the same ``$plate``. A template with declared objects is rendered once
    per object as well, with ``$object = j`` (and the plate's ``$plate``), and each
    object's parts are its own (`PlateParts.objects`). Parts are numbered against the
    extruder order of the everything-at-once render (``preview_parts``), so a colour is
    the same extruder on every plate. A colour only the everything render draws gets no
    extruder, and one only a plate draws is appended; both are warnings, because
    either means the template's plates and its preview disagree. An object that draws
    nothing on a plate is not on it; one drawn on no plate at all is an error.
    """
    box = bounding_box(preview_parts)
    if count <= 1 and objects <= 1:
        parts, solid_warnings = await solid_parts(
            scad_path, schema, params, preview_parts, work_dir, config=config
        )
        single = _part_sources(work_dir, work_dir / RAW_RENDER_NAME, preview_parts, parts)
        return PlateLayout(
            [single_plate(parts)], [part.colour for part in parts], solid_warnings, box, [single]
        )
    if count > MAX_PLATES:
        raise OpenSCADError(
            f"the template asks for {count} plates; ScadBuddy renders at most {MAX_PLATES}", []
        )
    if objects > MAX_OBJECTS:
        raise OpenSCADError(
            f"the template asks for {objects} objects; ScadBuddy renders at most {MAX_OBJECTS}",
            [],
        )
    if count * objects > MAX_RENDERS:
        raise OpenSCADError(
            f"the template asks for {count} plates of {objects} objects, {count * objects}"
            f" renders; ScadBuddy renders at most {MAX_RENDERS} per job",
            [],
        )

    plate_numbers: list[int | None] = list(range(1, count + 1)) if count > 1 else [None]
    object_numbers: list[int | None] = list(range(1, objects + 1)) if objects > 1 else [None]
    colours = [part.colour for part in preview_parts]
    alphas = part_alphas(schema, params)
    warnings: list[str] = []
    drawn: list[tuple[list[ColourPart], list[int], list[int]]] = []
    sources: list[tuple[PartSource, ...]] = []
    objects_drawn: set[int] = set()
    for plate_number in plate_numbers:
        plate_parts: list[ColourPart] = []
        plate_objects: list[int] = []
        plate_sources: list[PartSource] = []
        # The last object render that drew nothing: its log is the plate's when no
        # object drew anything, as a file it could not open is often why (#451, #3218).
        skipped: OpenSCADError | None = None
        alike: list[tuple[_Drawn, ...]] = []
        for object_number in object_numbers:
            piece_dir = work_dir
            defines: list[str] = []
            if plate_number is not None:
                piece_dir = piece_dir / f"plate-{plate_number}"
                defines += plate_defines(plate_number)
            if object_number is not None:
                piece_dir = piece_dir / f"object-{object_number}"
                defines += object_defines(object_number)
            piece_dir.mkdir(parents=True, exist_ok=True)
            label = _piece_label(plate_number, count, object_number, objects)
            # With objects, one may simply not be on this plate: not an error here.
            may_be_empty = object_number is not None
            raw = piece_dir / RAW_RENDER_NAME
            try:
                output = await render_3mf(
                    scad_path, schema, params, raw, config=config, extra_defines=defines
                )
            except OpenSCADError as error:
                # OpenSCAD will not export an empty top-level object: it exits 1
                # before there is a 3MF to find empty (#1328).
                empty = any(_is_empty_top_level(line) for line in error.log_tail)
                if empty and may_be_empty:
                    skipped = error
                    continue
                assert plate_number is not None or object_number is not None
                raise OpenSCADError(
                    _empty_plate(plate_number, count)
                    if empty and plate_number is not None
                    else f"{label}: {error}",
                    error.log_tail,
                    error.returncode,
                    diagnostics=error.diagnostics,
                    diagnostics_dropped=error.diagnostics_dropped,
                    missing_files=error.missing_files,
                ) from error
            # Off the loop, as every mesh parse (#3788): see `_render_solids`. A plain
            # `to_thread`, not `_thread_to_end`: the parse only reads, so a cancelled
            # attempt's thread finishing late writes nothing its retry could see.
            split = await asyncio.to_thread(split_by_material, raw)
            if not split:
                if may_be_empty:
                    skipped = OpenSCADError(
                        "",
                        output.log_tail,
                        diagnostics=output.diagnostics,
                        diagnostics_dropped=output.diagnostics_dropped,
                        missing_files=output.missing_files,
                    )
                    continue
                assert plate_number is not None
                # A file the plate could not open is often why it drew nothing (#451).
                raise OpenSCADError(
                    _empty_plate(plate_number, count),
                    output.log_tail,
                    diagnostics=output.diagnostics,
                    diagnostics_dropped=output.diagnostics_dropped,
                    missing_files=output.missing_files,
                )
            for part in split:
                if part.colour not in colours:
                    colours.append(part.colour)
                    short = _piece_label(plate_number, count, object_number, objects, counts=False)
                    everything = "all-plates" if object_number is None else "everything-at-once"
                    warnings.append(
                        f"{short}: {part.colour} is not in the {everything} render; "
                        f"it gets extruder {len(colours)}"
                    )
            split.sort(key=lambda part: colours.index(part.colour))
            split = with_alphas(split, alphas)
            parts, solid_warnings = await solid_parts(
                scad_path, schema, params, split, piece_dir, config=config, extra_defines=defines
            )
            # Unprefixed and once each: `geometry.split_colours` reads these back by colour.
            warnings += [warning for warning in solid_warnings if warning not in warnings]
            plate_parts += parts
            plate_objects += [object_number or 1] * len(parts)
            plate_sources += _part_sources(work_dir, raw, split, parts)
            if object_number is not None:
                objects_drawn.add(object_number)
                alike.append(_drawn_alike(split))
        if not plate_parts:
            assert plate_number is not None or objects > 1
            raise OpenSCADError(
                _empty_plate(plate_number, count)
                if plate_number is not None
                else "the render produced no geometry for any of its objects",
                skipped.log_tail if skipped is not None else [],
                diagnostics=skipped.diagnostics if skipped is not None else (),
                diagnostics_dropped=skipped.diagnostics_dropped if skipped is not None else 0,
                missing_files=skipped.missing_files if skipped is not None else (),
            )
        if len(alike) > 1 and len(set(alike)) == 1:
            # The same parts in the same place for every object that drew something: a
            # template that never reads $object draws the whole model each time, so the
            # copies would sit on top of each other (#3218). Only objects that drew
            # anything are compared, so this counts them rather than naming every
            # declared object: with 2 of 3 drawing and identical, it would be
            # misleading to say "every object" draws alike when one drew nothing.
            where = f"plate {plate_number}: " if plate_number is not None else ""
            warnings.append(
                f"{where}the {len(alike)} objects that drew something all drew the same"
                f" geometry in the same place; the template declares"
                f" echo(objects = {objects}), but does it read $object?"
            )
        drawn.append(
            (plate_parts, [colours.index(part.colour) + 1 for part in plate_parts], plate_objects)
        )
        sources.append(tuple(plate_sources))
    if objects > 1:
        for number in range(1, objects + 1):
            if number not in objects_drawn:
                raise OpenSCADError(_empty_object(number, objects), [])

    # Dense extruders, as §7 promises: a colour no plate draws gives up its slot.
    used = sorted({extruder for _, extruders, _ in drawn for extruder in extruders})
    renumber = {old: new for new, old in enumerate(used, start=1)}
    for old, colour in enumerate(colours, start=1):
        if old not in renumber:
            warnings.append(f"{colour} is drawn only with every plate at once; it is on no plate")
    # Each part keeps the object number the template declared it with, so the layout
    # still says that plate 2's one object is object 3 (#3219); the 3MF writer numbers
    # a plate's objects densely.
    plates = [
        PlateParts(
            tuple(parts),
            tuple(renumber[extruder] for extruder in extruders),
            tuple(numbers),
        )
        for parts, extruders, numbers in drawn
    ]
    return PlateLayout(plates, [colours[old - 1] for old in used], warnings, box, sources)


#: One part of an object's render as `_drawn_alike` compares it: its colour, its box,
#: and its vertex and face counts.
_Drawn = tuple[str, tuple[float, ...], tuple[int, int]]


def _drawn_alike(parts: Sequence[ColourPart]) -> tuple[_Drawn, ...]:
    """What one object's render drew, to compare with another's: each colour, its box
    rounded to a micron, and its vertex and face counts, so two shapes of one colour in
    one box (a block and a hollowed one) differ. Only an exact repeat (the same
    geometry rendered again) is meant to match: the micron is float noise, not a
    tolerance, so loosening it would call near-duplicates alike and warn about them."""
    return tuple(
        sorted(
            (
                part.colour,
                tuple(round(float(v), 3) for v in part.mesh.bounds.ravel()),
                (len(part.mesh.vertices), len(part.mesh.faces)),
            )
            for part in parts
        )
    )


def template_objects(plates: Sequence[PlateParts], *, declared: int) -> list[PlateParts]:
    """The plates as the 3MF writes them (#6245): a template that declared no objects
    (``declared`` is its `echo(objects = N)`, 1 when absent) has each plate split into
    the objects `split.group_shells` finds, so a by-object print has objects to
    sequence. Declared objects are written as declared. A plate that is one object
    stays the very ``PlateParts`` it was.

    The file's objects stay within the default read budget,
    `core.config.DEFAULT_READ_MAX_OBJECTS`, counted over every plate as the readers
    count them (`render/objects3mf.py`, `bambuddy/clearance.py`): a plate whose split
    would pass it, counting one object for each plate after it, stays one object."""
    if declared > 1:
        return list(plates)
    spare = DEFAULT_READ_MAX_OBJECTS - len(plates)
    written: list[PlateParts] = []
    for plate in plates:
        groups = group_shells(plate.parts, gap_mm=GAP_MM)
        if len(groups) <= 1 or len(groups) - 1 > spare:
            written.append(plate)
            continue
        spare -= len(groups) - 1
        # One part per colour on an undeclared plate, so a colour names its extruder.
        extruder = {
            part.colour: number for part, number in zip(plate.parts, plate.extruders, strict=True)
        }
        written.append(
            PlateParts(
                tuple(part for group in groups for part in group),
                tuple(extruder[part.colour] for group in groups for part in group),
                tuple(number for number, group in enumerate(groups, start=1) for _ in group),
            )
        )
    return written


#: A part's warning when it is not a closed solid (#10166), after its colour.
OPEN_PART_WARNING = (
    "{colour}: {name} is not a closed solid ({open} open and {non_manifold} "
    "non-manifold edges); a slicer may report it or slice it wrongly"
)


#: A part's warning when the mesh checks find no open and no non-manifold edge but
#: its own vertex indices leave edges with one triangle (#10238): the checks merge
#: vertices by coordinate; Bambu Studio counts a file's edges by its indices
#: (`render/geometry.py`, the module docstring, "Edges"). An edge that the indices
#: give three or more triangles is a non-manifold edge of the checks, with the other
#: warning.
UNSHARED_PART_WARNING = (
    "{colour}: {name} is a closed surface whose triangles do not share their "
    "vertices; a slicer may report open edges"
)


def open_part_warnings(layout: PlateLayout) -> list[str]:
    """One warning per part that is not a closed solid: a part with an open or
    non-manifold edge as the mesh checks count them (`render/geometry.py`
    `edge_defects`, which merges vertices by coordinate and takes an edge where closed
    surfaces with their own vertices only touch as no defect), and a part with none
    that `result_parts` reports as not watertight, whose own vertex indices leave
    edges with one triangle (:data:`UNSHARED_PART_WARNING`). A colour whose solid
    render fell back to the split mesh has its own warning and none here: its seams
    are open by design."""
    # Imported here: `render/geometry.py` imports this module.
    from scadbuddy.render.geometry import edge_defects, split_colours

    split = split_colours(layout.warnings, layout.colours)
    warnings: list[str] = []
    for plate in layout.plates:
        for part in plate.parts:
            if part.negative or part.colour in split:
                continue
            open_edges, non_manifold = edge_defects(part.mesh)
            if part.watertight and not open_edges and not non_manifold:
                continue
            warning = (
                OPEN_PART_WARNING.format(
                    colour=part.colour, name=part.name, open=open_edges, non_manifold=non_manifold
                )
                if open_edges or non_manifold
                else UNSHARED_PART_WARNING.format(colour=part.colour, name=part.name)
            )
            if warning not in warnings:
                warnings.append(warning)
    return warnings


def result_parts(layout: PlateLayout) -> list[PartInfo]:
    """One entry per extruder: the name the first plate to use it gives it, and whether
    every plate's part of that colour is a closed solid. A slot no plate uses (a planned
    filament order keeps its place, §7) has no part to name and is left out. A painted
    part names the filaments its painting uses too (#1965)."""
    infos: list[PartInfo] = []
    for extruder, colour in enumerate(layout.colours, start=1):
        parts = [
            part
            for plate in layout.plates
            for part, number in zip(plate.parts, plate.extruders, strict=True)
            if number == extruder or colour.upper() in _painted_colours(part)
        ]
        if not parts:
            continue
        infos.append(
            PartInfo(
                name=parts[0].name,
                colour=colour,
                extruder=extruder,
                watertight=all(part.watertight for part in parts),
            )
        )
    return infos


#: A painted part's carried painting beside the layout (spec 2026-10-11 §7): plate, part.
PAINT_FILE = "paint-{plate}-{part}.json"
#: A part carried as two paintings, one per way it is mirrored (`carry_paint`, #4976).
PAINT_PIECE_FILE = "paint-{plate}-{part}-{piece}.json"
PAINT_NOT_CARRIED = (
    "the mesh model's painting could not be read, so it is not carried: "
    "its parts print in their own colour"
)


def paint_layout(
    layout: PlateLayout, scad: Path, params: Mapping[str, ParamValue], work: Path
) -> PlateLayout:
    """A mesh model's painting carried onto its render (#2146, spec 2026-10-11 §7): each
    painted part's codes written beside the layout and named by its `PartSource`, its
    faces turned to start where their source triangles do, the colours its painting
    prints with added to the filament list, and the transfer's warnings. Anything but a
    one-plate render of a model's own model.scad comes back as it was; a model with no
    scene, or no painted part, too (`carry_paint`)."""
    if scad.name != SOURCE_NAME or len(layout.plates) != 1:
        return layout
    try:
        return _painted(layout, scad, params, work)
    except Exception as error:
        # Whatever a scene.json or mesh file's damage raises (OSError, pydantic's
        # ValidationError, a zip's BadZipFile, trimesh's KeyError) costs the painting,
        # never the render.
        logger.warning(
            "could not carry the painting of %s: %s", scad.parent.name, type(error).__name__
        )
        return replace(layout, warnings=[*layout.warnings, PAINT_NOT_CARRIED])


def _painted(
    layout: PlateLayout, scad: Path, params: Mapping[str, ParamValue], work: Path
) -> PlateLayout:
    plate, sources = layout.plates[0], layout.sources[0]
    carried, warnings = carry_paint(scad.parent, params, plate.parts)
    if not any(carried) and not warnings:
        return layout
    parts: list[ColourPart] = []
    placed: list[PartSource] = []
    extruders: list[int] = []
    objects: list[int] = []
    colours = list(layout.colours)
    rows = zip(plate.parts, sources, plate.extruders, plate.objects, carried, strict=True)
    for index, (part, source, extruder, number, found) in enumerate(rows):
        if not found:
            parts.append(part)
            placed.append(source)
            extruders.append(extruder)
            objects.append(number)
            continue
        # A part painted both mirrored and not is two (`carry_paint`): one per way.
        for piece, paint in enumerate(found, start=1):
            name = PAINT_FILE.format(plate=1, part=index + 1)
            if len(found) > 1:
                name = PAINT_PIECE_FILE.format(plate=1, part=index + 1, piece=piece)
            write_carried(work / name, paint, len(part.mesh.faces))
            parts.append(
                replace(
                    part,
                    name=f"{part.name} (mirrored)"
                    if len(found) > 1 and paint.paint.reversed
                    else part.name,
                    mesh=turned(select(part.mesh, paint.faces), paint.turns),
                    paint=paint.paint,
                )
            )
            placed.append(replace(source, paint=name))
            extruders.append(extruder)
            objects.append(number)
            for colour in paint.paint.used():
                if colour.upper() not in {c.upper() for c in colours}:
                    colours.append(colour.upper())
    return replace(
        layout,
        plates=[
            replace(plate, parts=tuple(parts), extruders=tuple(extruders), objects=tuple(objects))
        ],
        colours=colours,
        warnings=[*layout.warnings, *warnings],
        sources=[tuple(placed)],
    )


def result_plates(layout: PlateLayout) -> list[PlateInfo]:
    """The job result's per-plate summary: empty for a one-plate render."""
    if len(layout.plates) == 1:
        return []
    return [
        PlateInfo(
            index=index,
            bbox_mm=bounding_box(plate.parts),
            colors=list(
                dict.fromkeys(
                    colour
                    for part, extruder in zip(plate.parts, plate.extruders, strict=True)
                    for colour in [
                        layout.colours[extruder - 1],
                        *(c for c in layout.colours if c.upper() in _painted_colours(part)),
                    ]
                )
            ),
        )
        for index, plate in enumerate(layout.plates, start=1)
    ]


def _painted_colours(part: ColourPart) -> set[str]:
    return {c.upper() for c in part.paint.used()} if part.paint is not None else set()


async def plate_thumbnails(
    parts: Sequence[ColourPart], *, config: Config, executor: Executor | None = None
) -> tuple[PlateThumbnails | None, list[str]]:
    """The 3MF's cover images, under the same wall-clock budget as a render.

    Two separate reasons, and neither is the other's.

    OFF THE EVENT LOOP, because rasterising four images is seconds of numpy on a
    large mesh where writing the rest of the 3MF is milliseconds of XML. One loop
    serves the whole process, so a synchronous call would stall every other job's
    poll, `/healthz` and the second render worker — and §5.3's debounced preview
    submits these back to back on a slider drag. Everything else in this pipeline
    already yields: `render_3mf` and `render_solids` await a subprocess.

    BOUNDED, because §6.1's guarantee is that a job is time-bounded, and until
    now `SCADBUDDY_RENDER_TIMEOUT` delivered it by killing an `openscad` child.
    This step has no child to kill, and its cost rises with face count, so a mesh
    each OpenSCAD pass produced well inside its own budget can still rasterise
    for far longer than the whole job is supposed to take — with
    `render_concurrency` 2, two of those starve the queue. The budget is
    `render_timeout` rather than a new knob: this is the same job's time.

    The degradation is a 3MF with no cover images, NOT a failed job — the model
    is what the user asked for and the cover is a nicety. `write_plates_3mf` then
    omits the png content type, the cover relationships and the plate's
    `thumbnail_file`/`top_file`/`pick_file` along with the images, so the package
    stays self-consistent rather than carrying dangling references.

    `wait_for` cannot cancel the thread it abandons, so the orphan keeps its core
    until it finishes. That is acceptable here and would not be for `openscad`:
    this work is O(faces) plus O(covered pixels) with no loop that can fail to
    terminate, whereas a `.scad` can legitimately spin forever. It is also why the
    worker passes its own `executor` (#116): on the loop's default one an orphan
    holds a slot `write_plates_3mf` needs, so a backlog of slow covers could stall
    jobs whose own render finished in budget. On a dedicated pool a backlog only
    queues the next cover, which then times out like any other.
    """
    covers, warnings = await plates_thumbnails([parts], config=config, executor=executor)
    return (covers[0] if covers is not None else None), warnings


async def plates_thumbnails(
    plates: Sequence[Sequence[ColourPart]],
    *,
    config: Config,
    executor: Executor | None = None,
) -> tuple[list[PlateThumbnails] | None, list[str]]:
    """Every plate's cover images, under the ONE budget :func:`plate_thumbnails`
    documents: a multi-plate render (spec §6.4) is still one job to bound. All or
    none, as the 3MF writer takes them.

    Each plate is a task of its own on ``executor`` (#8238), so the pool's threads draw
    the plates side by side: numpy releases the GIL for most of a cover. The pool's size
    still caps how many covers are drawn at once, so memory stays bounded (#2573). A
    17-plate kit (#8238, measured on a 22-core WSL2 machine) took 24.6 s one plate at a
    time and 15.0 s on a pool of two."""
    loop = asyncio.get_running_loop()
    # Covers show what prints: a negative part is cut out.
    plates = [[part for part in parts if not part.negative] for parts in plates]
    faces = sum(len(part.mesh.faces) for parts in plates for part in parts)
    # Set before the cancels below, and read by each plate as it starts: the pool can take
    # a plate off its queue between one future's cancel and the next, and that plate
    # would start drawing (#8254).
    stop = threading.Event()

    def draw(parts: Sequence[ColourPart]) -> PlateThumbnails:
        if stop.is_set():
            raise CancelledError
        return render_plate_thumbnails(parts)

    # The pool's own futures, so a cancel reaches a queued plate at once, not on the
    # loop's next pass (an asyncio wrapper's cancel is a callback).
    queued: list[Future[PlateThumbnails]] = []
    if executor is not None:
        queued = [executor.submit(draw, parts) for parts in plates]
        drawing = [asyncio.wrap_future(future) for future in queued]
    else:
        drawing = [loop.run_in_executor(None, draw, parts) for parts in plates]
    try:
        rendered = await asyncio.wait_for(asyncio.gather(*drawing), timeout=config.render_timeout)
    except TimeoutError:
        logger.warning(
            "plate thumbnail render exceeded the budget; writing the 3MF without cover images",
            extra={"faces": faces},
        )
        return None, [THUMBNAIL_TIMEOUT_WARNING]
    except Exception:
        # Same degradation for a rasteriser bug (a degenerate face, an allocation
        # failure) as for a slow one: it may cost the cover, never the model (#116).
        logger.exception(
            "plate thumbnail render failed; writing the 3MF without cover images",
            extra={"faces": faces},
        )
        return None, [THUMBNAIL_FAILED_WARNING]
    finally:
        # All or none: once one plate fails or the budget ends, a plate still queued
        # is never drawn. A plate already drawing runs to its end, as before.
        stop.set()
        for future in queued:
            future.cancel()
        for wrapped in drawing:
            wrapped.cancel()
    return list(rendered), []


@asynccontextmanager
async def staged_assets(
    schema: CustomizerSchema,
    params: Mapping[str, ParamValue],
    model_dir: Path,
    store: UsesAssets,
) -> AsyncIterator[dict[str, ParamValue]]:
    """``params`` with each uploaded file copied beside the model (#204).

    OpenSCAD resolves `import()` and `surface()` relative to the file that calls
    them, so the copy goes into the model's own directory -- where every wrapper
    render of §6.3 runs too, which is what keeps the closed parts from silently
    losing the picture. The name is generated and bare, so a template that guards
    its file parameter against paths still takes it. Each render gets its own
    copies: two renders of one model overlap routinely, and a shared name would be
    deleted from under the one still running.

    The lookup runs in a worker thread, as at every other call site: `use` is a
    database round trip (#591) that can wait on a row lock, and on the loop that
    wait would stall every other request and render in the process.
    """
    found = await asyncio.to_thread(file_assets, schema, params, store, model_dir)
    staged = dict(params)
    created: list[Path] = []
    try:
        for name, meta in found.items():
            target = model_dir / f"{STAGED_ASSET_PREFIX}{secrets.token_hex(8)}.{meta.kind}"
            shutil.copyfile(store.blob_path(meta), target)
            created.append(target)
            staged[name] = target.name
        yield staged
    finally:
        for path in created:
            path.unlink(missing_ok=True)


@dataclass(frozen=True)
class ModelSource:
    """What a render or a schema read works from: a `.scad`, where its derived
    schema is cached, and which revision the two belong to."""

    scad: Path
    schema_cache: Path
    version: str | None
    #: The checkouts of the libraries this revision declares, at the pins it goes
    #: with (#93): its whole OPENSCADPATH.
    library_path: tuple[Path, ...] = ()
    #: Those pins themselves (#169), which the output saved from a render records.
    libraries: tuple[ModelLibrary, ...] = ()

    def configure(self, config: Config) -> Config:
        """``config`` for every openscad call made on this source."""
        return replace(config, library_path=self.library_path)


async def source_directory(
    slug: str, requested: str | None, *, paths: DataPaths, history: ModelHistory | None
) -> tuple[Path, str | None]:
    """The model directory a revision's files are read from, and that revision: the
    live directory for the current revision (or none requested), otherwise an export.
    Nothing about the libraries it pins, so a caller that only reads its files (a
    template's ``ui/``) works while a pinned checkout is missing and cannot be fetched.
    """
    current = (
        await asyncio.to_thread(history.last_commit, model_path(slug))
        if history is not None and history.available
        else None
    )
    if requested is None or requested == current:
        return paths.model_dir(slug), current
    return await revision_export(slug, requested, paths=paths, history=history), requested


async def revision_export(
    slug: str, requested: str, *, paths: DataPaths, history: ModelHistory | None
) -> Path:
    """The export of ``slug`` at ``requested``, made now if it is not there yet."""
    directory = paths.model_revision_dir(slug, requested)
    if (directory / SOURCE_NAME).is_file():
        # Mark it used, so `prune_revision_exports` evicts by LAST USE rather
        # than by export time and cannot take an old revision out from under a
        # render that is still browsing it.
        await asyncio.to_thread(_touch, directory)
    else:
        # A worker on a remote store has no history: a snapshot it materialized is
        # a populated export and needs none. Without one here (the prune took it after
        # `materialize`), there is nothing to export it from: say so; a retry brings the
        # snapshot in again.
        if history is None or not history.available:
            raise SnapshotUnavailableError(
                f"the export of {slug}@{requested} is gone and there is no history to"
                " export it from"
            )
        await asyncio.to_thread(export_revision, history, slug, requested, directory)
    return directory


async def resolve_source(
    slug: str,
    requested: str | None,
    *,
    paths: DataPaths,
    history: ModelHistory | None,
    fetcher: CheckoutFetcher | None = None,
) -> ModelSource:
    """Resolve a model to the source a render reads: the live one, or an export of
    an older revision.

    `last_commit` is read ONCE here, and the resolved revision comes back on the
    result so a caller does not have to ask again to stamp `model_version`.

    The export is an ordinary model directory under ``data/cache``, so the
    renderer -- including the wrapper `render_solids` drops next to the source --
    works on it unchanged, and nothing generated lands in the repository. Commits
    are immutable, so a populated export is never stale.

    With a ``fetcher``, a pinned library checkout missing from the volume is cloned
    back into place rather than failing the resolve (#169).
    """
    directory, version = await source_directory(slug, requested, paths=paths, history=history)
    # Read once, so the pins recorded are the ones the path was built from.
    declared = tuple(await asyncio.to_thread(declared_libraries, directory))
    if directory == paths.model_dir(slug):
        return ModelSource(
            scad=paths.model_source(slug),
            schema_cache=paths.model_schema_cache(slug),
            version=version,
            # Off the loop: `model.json` and each checkout are reads
            # on the same PVC the history's calls are offloaded for.
            library_path=await resolve_search_path(fetcher, partial(search_path, paths, declared)),
            libraries=declared,
        )
    # The pins that revision declares, not the live model's: an old revision
    # renders against the library versions it was written with.
    return ModelSource(
        scad=directory / SOURCE_NAME,
        schema_cache=directory / SCHEMA_CACHE_NAME,
        version=version,
        library_path=await resolve_search_path(fetcher, partial(search_path, paths, declared)),
        libraries=declared,
    )


def _touch(directory: Path) -> None:
    with suppress(OSError):
        os.utime(directory)


#: Marks a revision export used, so `prune_revision_exports` evicts by last use.
touch_export = _touch


class SnapshotUnavailableError(RuntimeError):
    """No snapshot is stored and this process has no git history to make one."""


class SnapshotPendingError(RuntimeError):
    """A revision's snapshot is still being stored past the request's wait for it
    (`SnapshotStore.pin`, #686). The store carries on; a retry after ``retry_after``
    seconds finds it stored, or joins it."""

    def __init__(self, message: str, *, retry_after: int) -> None:
        super().__init__(message)
        self.retry_after = retry_after


def prune_revision_exports(paths: DataPaths, ttl: float, *, now: float | None = None) -> list[str]:
    """Evict revision exports nobody has rendered from in ``ttl`` seconds.

    `cache/schema/` needs none of this -- one file per slug, overwritten in
    place -- but every distinct `{slug, commit}` anyone opens "Customize this
    version" on writes a directory that is otherwise kept forever, on a 5 Gi
    PVC, for a feature whose whole point is browsing arbitrary old revisions.
    Losing one costs a `git archive`, so this mirrors the TTL sweep `jobs/`
    already gets, on the same clock and the same two trigger points.
    """
    root = paths.model_revisions
    if not root.is_dir():
        return []
    cutoff = (now if now is not None else time.time()) - ttl
    removed: list[str] = []
    for slug_dir in sorted(root.iterdir()):
        if not slug_dir.is_dir():
            continue
        for export in sorted(slug_dir.iterdir()):
            if not export.is_dir() or export.stat().st_mtime >= cutoff:
                continue
            shutil.rmtree(export, ignore_errors=True)
            removed.append(f"{slug_dir.name}/{export.name}")
        with suppress(OSError):
            slug_dir.rmdir()  # only when it emptied
    return removed


#: How often the staging directory is made again after the prune took its parent.
_STAGING_TRIES = 3


def _make_staging(staging: Path) -> None:
    """``staging`` and its parents, made again when the prune took the slug directory
    mid-make (#4400). `prune_revision_exports` calls ``rmdir`` on a slug directory it
    emptied; landing between ``mkdir`` making the parent and the leaf, it fails the
    leaf with ``FileNotFoundError``. Once the staging directory is in the slug
    directory, that ``rmdir`` cannot take it, so only this make is exposed.

    That rests on the prune's ``rmtree`` also passing it by: it takes only exports
    older than ``Config.sweep_grace`` (``job_ttl`` in seconds, 24 h by default; 24 h
    also while ``job_ttl`` is 0, which keeps renders forever), and a staging
    directory is seconds old for as long as ``git archive`` runs. A TTL that short
    would reopen the race."""
    for attempt in range(_STAGING_TRIES):
        try:
            staging.mkdir(parents=True, exist_ok=True)
            return
        except FileNotFoundError:
            if attempt == _STAGING_TRIES - 1:
                raise


def export_revision(history: ModelHistory, slug: str, version: str, directory: Path) -> None:
    """Export beside the destination, then move it into place.

    Renders are debounced, so two of the same revision overlap routinely, and a
    reader that finds `model.scad` present while the other writer is still
    extracting `model.json` would render against half a revision. The staging name
    is random, not the pid and thread: every API pod is pid 1 on the shared volume.

    No staging directory is cleaned up before the export: a staging directory left by
    a pod killed mid-export is removed by `prune_revision_exports`'s TTL sweep, which
    covers the slug's directory. An up-front cleanup here would race other pods' live
    staging directories.
    """
    staging = directory.with_name(f"{directory.name}.{uuid.uuid4().hex}")
    try:
        _make_staging(staging)
        history.export(model_path(slug), version, staging)
        directory.parent.mkdir(parents=True, exist_ok=True)
        try:
            os.replace(staging, directory)
        except OSError:
            # Another writer got there first; its copy is just as good.
            if not (directory / SOURCE_NAME).is_file():
                raise
    finally:
        shutil.rmtree(staging, ignore_errors=True)


@asynccontextmanager
async def library_lease(
    checkouts: CheckoutGate | None, holder: str, library_path: Sequence[Path]
) -> AsyncIterator[None]:
    """A lease on the checkouts a render resolved, when there are any to hold.
    Released when the attempt's render ends however it ends -- done, failed,
    cancelled -- and per attempt: a retry of the same job after a lapsed lease
    holds its own, so the first attempt finishing late never releases it."""
    if checkouts is None or not library_path:
        yield
        return
    async with checkouts.rendering(holder, library_path):
        # A removal that ran between resolving and leasing took one away.
        require_checkouts(library_path)
        yield


def no_stage(name: RenderStage) -> AbstractContextManager[None]:
    """A stage that neither reports nor times anything: a stage run on its own."""
    return nullcontext()


@contextmanager
def _traced_stage(
    name: RenderStage,
    timed: AbstractContextManager[None],
    *,
    attempt: int | None = None,
    retried: Callable[[Exception], bool] | None = None,
) -> Iterator[None]:
    """One render stage: a span (spec 2026-10-01 §5.1) around the existing timing.
    ``attempt`` is the activity attempt it runs in; a failure ``retried`` says another
    attempt follows is that attempt's, not the job's (spec §6): the span names its class
    and ends UNSET (#1183)."""
    failed: Exception | None = None
    with span(f"render.{name}") as current:
        if attempt is not None:
            current.set_attribute("scadbuddy.attempt", attempt)
        try:
            with timed:
                yield
        except Exception as error:
            if retried is None or not retried(error):
                raise
            current.set_attribute("scadbuddy.failure_class", failure_class(error))
            failed = error
    if failed is not None:
        raise failed


def timed_stage(
    metrics: Metrics | None,
    *,
    attempt: int | None = None,
    retried: Callable[[Exception], bool] | None = None,
) -> Callable[[RenderStage], AbstractContextManager[None]]:
    """A stage timed into `stage_duration`, as `render_job`'s are, and traced; untimed
    without metrics. ``attempt`` and ``retried`` are `_traced_stage`'s."""

    def stage(name: RenderStage) -> AbstractContextManager[None]:
        return _traced_stage(
            name,
            metrics.stage(name) if metrics is not None else nullcontext(),
            attempt=attempt,
            retried=retried,
        )

    return stage


@dataclass(frozen=True)
class Prepared:
    """The source a piece renders, as `resolve_source` settled it: plain values, so
    a stage in another process can take it up."""

    scad: Path
    version: str
    library_path: tuple[Path, ...]
    schema_cache: Path
    libraries: tuple[ModelLibrary, ...] = ()


async def prepare_source(
    slug: str,
    revision: str | None,
    *,
    config: Config,
    paths: DataPaths,
    history: ModelHistory | None,
    fetcher: CheckoutFetcher | None,
) -> tuple[Prepared, Config]:
    """The source, its revision, and ``config`` for every openscad call made on it."""
    source = await resolve_source(slug, revision, paths=paths, history=history, fetcher=fetcher)
    # #90 stamps the model's own commit id, which `provenance.source_version`
    # was written to accept (a free string, never a structured field). The
    # content hash remains the answer when there is no repository to name a
    # revision -- and it hashes what was actually rendered, which for an old
    # revision is its export, not the live model directory. Reads every file
    # under it; off the loop, like the other two.
    version = source.version
    config = source.configure(config)
    if version is None:
        version = await asyncio.to_thread(source_version, source.scad.parent)
    return (
        Prepared(source.scad, version, source.library_path, source.schema_cache, source.libraries),
        config,
    )


async def _render_main(
    prepared: Prepared,
    schema: CustomizerSchema,
    staged: Mapping[str, ParamValue],
    params: Mapping[str, ParamValue],
    work: Path,
    *,
    config: Config,
) -> ProcessOutput:
    try:
        return await render_3mf(
            prepared.scad, schema, staged, work / RAW_RENDER_NAME, config=config
        )
    except OpenSCADError as error:
        error.warnings = failed_render_warnings(error.missing_files, schema, params)
        raise


async def _render_solids(
    prepared: Prepared,
    schema: CustomizerSchema,
    staged: Mapping[str, ParamValue],
    params: Mapping[str, ParamValue],
    work: Path,
    output: ProcessOutput,
    *,
    config: Config,
    stage: Callable[[RenderStage], AbstractContextManager[None]],
) -> PlateLayout:
    with stage("split"):
        # Parsing and writing meshes is CPU work: off the loop, which runs every workflow
        # task and activity of this worker. Held here, it timed workflow tasks out at 10 s
        # (#3788).
        split = await asyncio.to_thread(split_by_material, work / RAW_RENDER_NAME)
        preview_parts = with_alphas(
            extruder_order(split, schema, staged), part_alphas(schema, staged)
        )
        if not preview_parts:
            raise OpenSCADError(
                "the render produced no geometry",
                output.log_tail,
                diagnostics=output.diagnostics,
                diagnostics_dropped=output.diagnostics_dropped,
                missing_files=output.missing_files,
                warnings=failed_render_warnings(output.missing_files, schema, params),
            )
        await _thread_to_end(write_glb, preview_parts, work / PREVIEW_NAME)

    with stage("solids"):
        # One plate unless the template asked for more (spec §6.4); every plate
        # beyond the ordinary render is rendered and solidified here.
        try:
            layout = await plate_layout(
                prepared.scad,
                schema,
                staged,
                preview_parts,
                output.plates or 1,
                work,
                config=config,
                objects=output.objects or 1,
            )
        except OpenSCADError as error:
            # A failed plate warns as a failed whole render does (#451).
            error.warnings = failed_render_warnings(error.missing_files, schema, params)
            raise
    if (prepared.scad.parent / SCENE_NAME).is_file():
        with stage("paint"):
            # A mesh model's painting, onto the parts the layout names (spec 2026-10-11 §7).
            layout = await asyncio.to_thread(paint_layout, layout, prepared.scad, params, work)
    layout.save(work / LAYOUT_NAME)
    return layout


async def render_main(
    prepared: Prepared,
    params: Mapping[str, ParamValue],
    work: Path,
    *,
    config: Config,
    assets: UsesAssets,
    checkouts: CheckoutGate | None,
    holder: str,
    stage: Callable[[RenderStage], AbstractContextManager[None]] = no_stage,
) -> ProcessOutput:
    """The customizer schema, then the raw multi-material 3MF, `RAW_RENDER_NAME` in
    ``work``."""
    async with library_lease(checkouts, holder, prepared.library_path):
        schema = await cached_schema(prepared.scad, prepared.schema_cache, config=config)
        work.mkdir(parents=True, exist_ok=True)
        async with staged_assets(schema, params, prepared.scad.parent, assets) as staged:
            with stage("render"):
                return await _render_main(prepared, schema, staged, params, work, config=config)


async def render_solids_stage(
    prepared: Prepared,
    params: Mapping[str, ParamValue],
    work: Path,
    output: ProcessOutput,
    *,
    config: Config,
    assets: UsesAssets,
    checkouts: CheckoutGate | None,
    holder: str,
    stage: Callable[[RenderStage], AbstractContextManager[None]] = no_stage,
) -> PlateLayout:
    """The preview parts and `PREVIEW_NAME`, then one closed solid per colour per
    plate, from `RAW_RENDER_NAME` in ``work``. The layout is saved as `LAYOUT_NAME`
    beside the files it names, which is what :func:`finish_piece_stage` reads."""
    async with library_lease(checkouts, holder, prepared.library_path):
        schema = await cached_schema(prepared.scad, prepared.schema_cache, config=config)
        async with staged_assets(schema, params, prepared.scad.parent, assets) as staged:
            return await _render_solids(
                prepared, schema, staged, params, work, output, config=config, stage=stage
            )


async def _thread_to_end[T](fn: Callable[..., T], /, *args: Any, **kwargs: Any) -> T:
    """`asyncio.to_thread`, except that a cancel returns only once the thread has: a
    thread cannot be stopped, and a cancelled (timed-out) attempt must not still be
    writing while its retry runs (#867)."""
    thread = asyncio.ensure_future(asyncio.to_thread(fn, *args, **kwargs))
    try:
        return await asyncio.shield(thread)
    except asyncio.CancelledError:
        await asyncio.wait({thread})
        raise


class FinishedPiece(NamedTuple):
    """What :func:`finish_piece_stage` made: the result, and the faces of every
    positive part on every plate, for the activity's span (spec 2026-10-01 §6)."""

    result: JobResult
    triangle_count: int


async def finish_piece_stage(
    prepared: Prepared,
    params: Mapping[str, ParamValue],
    work: Path,
    output: ProcessOutput,
    *,
    config: Config,
    paths: DataPaths,
    slug: str,
    thumbnail_executor: Executor | None,
    stage: Callable[[RenderStage], AbstractContextManager[None]] = no_stage,
    schema: CustomizerSchema | None = None,
    blobs_root: Path | None = None,
) -> FinishedPiece:
    """The cover images and `MODEL_NAME`, from `LAYOUT_NAME` and `PREVIEW_NAME` in
    ``work``. ``schema`` is the one the render used, when the caller derived it
    under its lease; otherwise it is derived here. ``blobs_root`` is the blob store's
    root when ``work`` is a piece's directory (`result_name`, #7318); the data volume's
    ``blobs/`` by default."""
    layout = await asyncio.to_thread(PlateLayout.load, work / LAYOUT_NAME)
    if schema is None:
        schema = await cached_schema(prepared.scad, prepared.schema_cache, config=config)
    # Exit 0 with the picture missing is otherwise invisible: the preview simply
    # has no overlay, and nothing says why.
    warnings = [
        *(MISSING_FILE_WARNING.format(name=name) for name in output.missing_files),
        *layout.warnings,
    ]
    with stage("thumbnail"):
        thumbnails, thumbnail_warnings = await plates_thumbnails(
            [plate.parts for plate in layout.plates], config=config, executor=thumbnail_executor
        )
    warnings += thumbnail_warnings
    warnings += await asyncio.to_thread(open_part_warnings, layout)
    warnings += unreadable_colour_warnings(schema, params)
    fonts_env = env_for(config.data_dir)
    warnings += await asyncio.to_thread(
        missing_glyph_warnings,
        schema,
        params,
        lambda font, timeout: font_coverage(font, fonts_env, timeout),
    )

    model_3mf = work / MODEL_NAME
    # A built-in's bare slug, as download_filename names the file: the id's
    # `builtin:` prefix is not something to show as the model's title.
    with stage("write"):
        written = await _thread_to_end(
            template_objects, layout.plates, declared=output.objects or 1
        )
        await _thread_to_end(
            write_plates_3mf,
            written,
            layout.colours,
            model_3mf,
            thumbnails=thumbnails,
            model_name=slug.removeprefix(BUILTIN_PREFIX),
        )

    root = blobs_root or paths.blobs
    result = JobResult(
        model_3mf=result_name(model_3mf, blobs_root=root, data_root=paths.root),
        preview_glb=result_name(work / PREVIEW_NAME, blobs_root=root, data_root=paths.root),
        source_version=prepared.version,
        # Whether a part is closed is worked out from every triangle, here first for a
        # part `open_part_warnings` passes over: off the loop (#6920).
        parts=await asyncio.to_thread(result_parts, layout),
        bbox_mm=layout.bbox,
        colors=list(layout.colours),
        warnings=warnings,
        plates=result_plates(layout),
        diagnostics=list(output.diagnostics),
        diagnostics_dropped=output.diagnostics_dropped,
        plate_writer=PLATE_WRITER,
        notes=list(output.notes),
        libraries=list(prepared.libraries),
    )
    triangles = sum(
        len(part.mesh.faces) for plate in layout.plates for part in plate.parts if not part.negative
    )
    return FinishedPiece(result, triangles)


async def render_job(
    job: Job,
    *,
    config: Config,
    paths: DataPaths,
    assets: UsesAssets,
    history: ModelHistory | None = None,
    thumbnail_executor: Executor | None = None,
    metrics: Metrics | None = None,
    checkouts: CheckoutGate | None = None,
    on_stage: Callable[[RenderStage], None] | None = None,
    fetcher: CheckoutFetcher | None = None,
) -> tuple[JobResult, list[str]]:
    def stage(name: RenderStage) -> AbstractContextManager[None]:
        if on_stage is not None:
            on_stage(name)
        return _traced_stage(name, metrics.stage(name) if metrics is not None else nullcontext())

    # Resolved again rather than carried on the job: the model can be edited
    # between submit and render, and a stored "this one is live" flag would then
    # render newer source while claiming the older revision.
    async with AsyncExitStack() as held:
        with stage("source"):
            # One timed stage for all of it: resolving the source and deriving its
            # schema are the same step.
            prepared, config = await prepare_source(
                job.slug,
                job.model_version,
                config=config,
                paths=paths,
                history=history,
                fetcher=fetcher,
            )
            # Held from here for every openscad run below -- the schema derivation
            # included: those are what read the checkouts on OPENSCADPATH, and a
            # removal must not take one out from under them (#253). One lease and
            # one staging for the render and the solids, where the stages each
            # take their own.
            await held.enter_async_context(library_lease(checkouts, job.id, prepared.library_path))
            schema = await cached_schema(prepared.scad, prepared.schema_cache, config=config)
        # The whole pipeline in one process is the tests' harness now; the worker
        # runs these stages as activities, each in a scratch dir of its own.
        work = paths.cache / "render-job" / job.id
        work.mkdir(parents=True, exist_ok=True)

        async with staged_assets(schema, job.params, prepared.scad.parent, assets) as params:
            with stage("render"):
                output = await _render_main(
                    prepared, schema, params, job.params, work, config=config
                )
            await _render_solids(
                prepared, schema, params, job.params, work, output, config=config, stage=stage
            )
    finished = await finish_piece_stage(
        prepared,
        job.params,
        work,
        output,
        config=config,
        paths=paths,
        slug=job.slug,
        thumbnail_executor=thumbnail_executor,
        stage=stage,
        schema=schema,
    )
    return finished.result, output.log_tail


#: What Retry-After says: a render's typical time, before the queue is measured.
INITIAL_RENDER_ESTIMATE = 10.0
