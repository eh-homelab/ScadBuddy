"""The bundled analyzers: a small set, each resting on a quoted source (#284).

A rule is only here if its threshold is someone else's number, quoted in
:mod:`scadbuddy.analyzers.sources`. Measurements ScadBuddy has but cannot yet judge
against a citable threshold (thinnest wall, smallest feature, height-to-base ratio)
are deliberately absent; see the module list in the PR that added this.

IDs follow #284: ``SB0xxx`` the framework, ``SB1xxx`` geometry, ``SB2xxx`` material,
``SB3xxx`` inventory and history, ``SB4xxx`` plate.
"""

from __future__ import annotations

import asyncio
import dataclasses
import hashlib
import logging
import threading
from collections import OrderedDict
from collections.abc import Sequence
from functools import partial

from scadbuddy.analyzers import sources as src
from scadbuddy.analyzers.context import AnalysisContext, FilamentSlot
from scadbuddy.analyzers.model import (
    Analyzer,
    AnalyzerDiagnostic,
    DiagnosticLocation,
    Evidence,
    Fix,
    MeshPlace,
    change,
)
from scadbuddy.bambuddy.errors import PLATE_FIT_PROBLEM
from scadbuddy.bambuddy.filaments import FilamentOptions, FilamentPlan
from scadbuddy.bambuddy.filaments import check as check_filaments
from scadbuddy.bambuddy.prime_tower import slice_no_sparse, tower_asked, tower_overrides
from scadbuddy.bambuddy.send import (
    Target,
    checks_in_child,
    file_tower,
    laid_out_for,
    plate_filaments,
    refused_layout,
)
from scadbuddy.bambuddy.tower_check import chosen_tower
from scadbuddy.core.problems import ApiError
from scadbuddy.render.bambu3mf import (
    author_settings,
    layout_of,
    plates_of,
    replate_3mf,
    stated_tower_off,
)
from scadbuddy.render.geometry import (
    BED_GAP_MIN_MM,
    FLOAT_MAX_LAYERS,
    LAYER_MM,
    OVERHANG_ANGLES,
    SPECK_MM3,
    FloatingStart,
    GeometryAnalysis,
    MeshEdge,
    PartGeometry,
)
from scadbuddy.render.glb import BoundingBox
from scadbuddy.render.plate import (
    PlateFitError,
    PlateGeometry,
    TowerSettings,
    fit_problem,
    overshoots,
)
from scadbuddy.render.runner import EXITED, TIMED_OUT
from scadbuddy.render.solids import EMPTY_SOLID, NO_SOLID, SPLIT_FALLBACK, WHOLE_TOO_LARGE

#: Located edges a mesh diagnostic carries per part; the counts are always complete.
MAX_EDGES_PER_DIAGNOSTIC = 100

# --- SB0001: the framework's own ----------------------------------------------------

logger = logging.getLogger(__name__)


def _never(context: AnalysisContext, analyzer: Analyzer) -> list[AnalyzerDiagnostic]:
    return []


CRASHED = Analyzer(
    id="SB0001",
    name="analyzer-crashed",
    title="An analyzer failed",
    severity="warning",
    category="analyzer",
    description="An analyzer raised instead of reporting; its checks did not run.",
    sources=(src.ANALYZER_CRASH,),
    check=_never,
)


# --- SB1001 / SB1002: mesh defects --------------------------------------------------


def _mesh(
    context: AnalysisContext, analyzer: Analyzer, *, kind: str, attribute: str
) -> list[AnalyzerDiagnostic]:
    geometry = context.geometry
    assert geometry is not None
    found: list[AnalyzerDiagnostic] = []
    for part in geometry.parts:
        count = getattr(part, attribute)
        if not part.edges_checked or not count:
            continue
        edges: list[MeshEdge] = [
            edge for edge in geometry.edges if edge.part == part.part and edge.kind == kind
        ]
        label = "non-manifold" if kind == "non_manifold" else "open"
        found.append(
            analyzer.diagnose(
                key=f"part-{part.part}",
                message=(
                    f"The {part.colour} part ({part.name}) has {count} {label} "
                    f"edge{'s' if count != 1 else ''}."
                ),
                why=(
                    "Measured on the closed per-colour solid ScadBuddy renders for this "
                    "colour, never on the preview split, whose seams are open by design. "
                    "Common causes in OpenSCAD are coincident faces, zero-thickness walls "
                    "and minkowski()/hull() edge cases. Bambu Studio reports these as "
                    "named in the sources, and can repair some of them. An edge where "
                    "closed solids only touch, each with its own vertices, is not counted."
                ),
                location=DiagnosticLocation(
                    kind="mesh",
                    part=part.part,
                    colour=part.colour,
                    bbox=part.bbox,
                    edges=edges[:MAX_EDGES_PER_DIAGNOSTIC],
                    edges_truncated=len(edges) > MAX_EDGES_PER_DIAGNOSTIC
                    or geometry.edges_truncated,
                ),
                evidence=[
                    Evidence(label=f"{label} edges", value=count, origin="geometry"),
                    Evidence(label="triangles", value=part.triangles, origin="geometry"),
                ],
            )
        )
    return found


def _non_manifold(context: AnalysisContext, analyzer: Analyzer) -> list[AnalyzerDiagnostic]:
    return _mesh(context, analyzer, kind="non_manifold", attribute="non_manifold_edges")


def _open_edges(context: AnalysisContext, analyzer: Analyzer) -> list[AnalyzerDiagnostic]:
    return _mesh(context, analyzer, kind="open", attribute="open_edges")


NON_MANIFOLD = Analyzer(
    id="SB1001",
    name="non-manifold-mesh",
    title="Non-manifold edges",
    severity="error",
    category="geometry",
    description=(
        "Edges shared by three or more triangles in a part's closed solid, other than "
        "edges where closed solids only touch, each with its own vertices. Error, as "
        "Bambu Studio reports them."
    ),
    sources=(src.MESH_DEFECT_SEVERITY, src.FIX_MODEL),
    check=_non_manifold,
    needs=frozenset({"geometry"}),
)

OPEN_EDGES = Analyzer(
    id="SB1002",
    name="open-mesh",
    title="Open edges",
    severity="info",
    category="geometry",
    description=(
        "Edges used by one triangle only in a part's closed solid. Info, as Bambu "
        "Studio reports them."
    ),
    sources=(src.MESH_DEFECT_SEVERITY, src.FIX_MODEL),
    check=_open_edges,
    needs=frozenset({"geometry"}),
)


# --- SB1003: overhangs past the default support threshold ---------------------------

#: ``support_threshold_angle`` in every BBL process preset (``fdm_process_common.json``),
#: measured from the horizontal. The geometry analysis measures overhang *below*
#: horizontal from the vertical, so a face at 60 deg or more there is a slope of 30 deg
#: or less.
SUPPORT_THRESHOLD_DEG = 30
_OVERHANG_BUCKET = 90 - SUPPORT_THRESHOLD_DEG
# The geometry analysis must measure that bucket, or SB1003 would silently find nothing.
assert _OVERHANG_BUCKET in OVERHANG_ANGLES, (_OVERHANG_BUCKET, OVERHANG_ANGLES)

ENABLE_SUPPORT_FIX = "enable-support"


def _support_fix() -> Fix:
    return Fix(
        id=ENABLE_SUPPORT_FIX,
        title="Turn on supports",
        description=(
            "Slice with supports on, as a process override over the resolved preset. "
            "The threshold angle is left at the preset's."
        ),
        changes=[
            change(
                "process_overrides",
                "enable_support",
                "1",
                base_note=(
                    "Every BBL system process preset inherits "
                    '"enable_support": "0" from fdm_process_common.json.'
                ),
                sources=[src.ENABLE_SUPPORT, src.PROCESS_COMMON_SUPPORT],
            )
        ],
    )


def _overhangs(context: AnalysisContext, analyzer: Analyzer) -> list[AnalyzerDiagnostic]:
    geometry = context.geometry
    assert geometry is not None
    bucket = next(
        (row for row in geometry.overhangs if row.min_angle_deg == _OVERHANG_BUCKET), None
    )
    if bucket is None or bucket.faces == 0 or context.supports_asked():
        return []
    fix = _support_fix()
    return [
        analyzer.diagnose(
            message=(
                f"{bucket.area_mm2:.0f} mm\u00b2 of overhang slopes {SUPPORT_THRESHOLD_DEG}"
                "\u00b0 or less from horizontal, where Bambu Studio's default threshold "
                "generates support once supports are on."
            ),
            why=(
                "Bambu's process presets generate support below a 30\u00b0 slope and leave "
                "supports off. The area is an upper bound: the geometry analysis cannot "
                "tell a bridge between two pillars from an unsupported ceiling. This "
                "check reads the print's own supports choice and process settings, and a "
                "library file's own settings, not the resolved process preset or the "
                "template's print settings."
            ),
            location=DiagnosticLocation(kind="mesh", bbox=bucket.bbox),
            evidence=[
                Evidence(
                    label=f"overhang area at {_OVERHANG_BUCKET}\u00b0 or more below horizontal",
                    value=round(bucket.area_mm2, 1),
                    unit="mm\u00b2",
                    origin="geometry",
                ),
                Evidence(label="faces", value=bucket.faces, origin="geometry"),
            ],
            fixes=[fix],
        )
    ]


OVERHANGS = Analyzer(
    id="SB1003",
    name="overhang-support",
    title="Overhangs past the support threshold",
    severity="info",
    category="geometry",
    description=(
        "Overhang area at slopes Bambu Studio's default threshold (30\u00b0) would "
        "support, while its default process presets leave supports off."
    ),
    sources=(
        src.SUPPORT_THRESHOLD_ANGLE,
        src.PROCESS_COMMON_THRESHOLD,
        src.PROCESS_COMMON_SUPPORT,
    ),
    check=_overhangs,
    needs=frozenset({"geometry"}),
    fix_ids=(ENABLE_SUPPORT_FIX,),
)


# --- SB1004: a part that does not start at the bed (#10166) --------------------------


def _bed_gaps(context: AnalysisContext, analyzer: Analyzer) -> list[AnalyzerDiagnostic]:
    geometry = context.geometry
    assert geometry is not None
    boxes = {part.part: part.bbox for part in geometry.parts}
    # The parts that reach the bed: the lowest point of the model is theirs.
    lowest = [
        part
        for part in geometry.parts
        if part.bbox is not None and part.bbox.min[2] - geometry.bed_z <= BED_GAP_MIN_MM
    ]
    found: list[AnalyzerDiagnostic] = []
    for gap in geometry.bed_gaps:
        if gap.kind == "gap":
            below = [part for part in lowest if part.part != gap.part]
            # One distance for every part in `below`: each ends within `BED_GAP_MIN_MM`
            # of the lowest point, less than the three decimals the message shows.
            message = (
                f"The {gap.colour} part starts {gap.distance_mm:.3f} mm above the bed, less "
                f"than one {LAYER_MM} mm layer, because {_named(below)} "
                f"{gap.distance_mm:.3f} mm lower and the model is placed by its lowest "
                f"point. The first layer of the {gap.colour} part prints over a gap, or "
                f"over a skin of {_those(below)}."
            )
            label = "start above the bed"
            why = (
                "The placement drops the lowest point of the whole model to the bed, "
                "as Bambu Studio does for an object, and checks no part on its own. A "
                "part of another colour that ends a little lower leaves a skin thinner "
                "than a layer under this one, which the slicer prints in the other "
                "colour or drops. Make the parts end at the same height in the model."
            )
        else:
            message = (
                f"The {gap.colour} part reaches {gap.distance_mm:.3f} mm below the bed where "
                "the file places it."
            )
            label = "depth below the bed"
            why = (
                "The slicer cuts every object at the bed, so the part of it below z 0 "
                "is not printed. Move the part up so that it starts on the bed, or make "
                "it shorter by that depth in the model."
            )
        found.append(
            analyzer.diagnose(
                key=f"part-{gap.part}-{gap.kind}",
                message=message,
                why=why,
                location=DiagnosticLocation(
                    kind="mesh", part=gap.part, colour=gap.colour, bbox=boxes.get(gap.part)
                ),
                evidence=[
                    Evidence(
                        label=label, value=round(gap.distance_mm, 4), unit="mm", origin="geometry"
                    ),
                    *(
                        [
                            Evidence(
                                label="parts that reach the bed",
                                value=", ".join(
                                    f"part {part.part} ({part.colour})" for part in below
                                ),
                                origin="geometry",
                            )
                        ]
                        if gap.kind == "gap" and below
                        else []
                    ),
                    Evidence(
                        label="lowest point of the part",
                        value=round(gap.low_z, 4),
                        unit="mm",
                        origin="geometry",
                    ),
                    Evidence(
                        label="bed", value=round(geometry.bed_z, 4), unit="mm", origin="geometry"
                    ),
                ],
            )
        )
    return found


def _named(parts: Sequence[PartGeometry]) -> str:
    """The parts that reach the bed, as the subject of "ends … lower"."""
    if not parts:
        return "another part of the model ends"
    if len(parts) == 1:
        return f"the {parts[0].colour} part ends"
    return f"the {_listed(parts)} parts end"


def _those(parts: Sequence[PartGeometry]) -> str:
    if not parts:
        return "the part that reaches the bed"
    if len(parts) == 1:
        return f"the {parts[0].colour} part"
    return f"the {_listed(parts)} parts"


def _listed(parts: Sequence[PartGeometry]) -> str:
    colours = [part.colour for part in parts]
    return f"{', '.join(colours[:-1])} and {colours[-1]}"


BED_GAPS = Analyzer(
    id="SB1004",
    name="part-off-the-bed",
    title="A part does not start at the bed",
    severity="warning",
    category="geometry",
    description=(
        "A part whose lowest point is above the bed by less than one layer (a gap or "
        "another part's skin under its first layer), or below the bed where the file "
        "places it."
    ),
    sources=(src.ENSURE_ON_BED, src.LAYER_HEIGHT),
    check=_bed_gaps,
    needs=frozenset({"geometry"}),
)


# --- SB1005: floating starts (#10166) -----------------------------------------------

#: Floating starts a diagnostic lists as evidence; the count is always complete.
MAX_STARTS_LISTED = 5


def _union(boxes: list[BoundingBox]) -> BoundingBox | None:
    if not boxes:
        return None
    x0, y0, z0 = (min(box.min[axis] for box in boxes) for axis in range(3))
    x1, y1, z1 = (max(box.max[axis] for box in boxes) for axis in range(3))
    return BoundingBox(min=(x0, y0, z0), max=(x1, y1, z1), size=(x1 - x0, y1 - y0, z1 - z0))


#: Why the floating check gave up on a mesh (`render/geometry.py` `FloatingSkip`), in
#: words. A checked part that is not closed has its own findings (SB1001, SB1002) and no
#: note; a part whose edges were not checked (a split fallback) has none, so it gets
#: the `open_part` note (`_skipped_why`).
_NOT_CHECKED = {
    "extent": "its size is not a number, or is past what the check reads",
    "work": "its mesh needs more work than the check allows",
    "open_part": (
        "{parts} fell back to the preview's split mesh, whose seams are open, and the "
        "check reads only closed parts. The slicer leaves out an open outline it cannot "
        "close within 2 mm, and what stands on it there floats; {fix}"
    ),
}
#: What gives a split part a closed one, by why the render kept its split mesh
#: (`_fix_for`). A render again can pass where a colour's OpenSCAD render timed out on a
#: busy machine, and is the advice when the render's warning gives no reason. A model past
#: `render/solids.py` `WHOLE_LESS_OTHERS_MAX_TRIANGLES` (its warning says
#: `WHOLE_TOO_LARGE`) is past it on every render, so there the note asks for less detail.
#: An OpenSCAD error other than a timeout, and an empty solid, come back on every render
#: of the same source and values (#10752). An OpenSCAD that a signal killed (a negative exit
#: code, such as an out-of-memory kill on a busy machine) is told to render again (#10785).
_RENDER_AGAIN = "render the model again for a closed part"
_LESS_DETAIL = (
    "a render again stays past the same triangle bound, so lower the model's detail "
    "($fn or a resolution parameter) or split the model into smaller ones for a closed part"
)
_FIX_ERROR = (
    "a render again fails the same way, so fix the OpenSCAD error named for the colour in "
    "the model's source for a closed part"
)
_NO_GEOMETRY = (
    "a render again gives the same, as the colour made no geometry of its own when rendered "
    "alone; check how the model's source applies that colour for a closed part"
)
#: The order the fixes are said in when split parts have different reasons.
_FIXES = (_LESS_DETAIL, _FIX_ERROR, _NO_GEOMETRY, _RENDER_AGAIN)
_TOO_LARGE_HEAD = WHOLE_TOO_LARGE.partition("{")[0]
_NO_SOLID_HEAD = NO_SOLID.partition("{")[0]
_TIMED_OUT_HEAD = _NO_SOLID_HEAD + TIMED_OUT
_KILLED_HEAD = f"{_NO_SOLID_HEAD}{EXITED} -"


def _fix_for(why: str | None) -> str:
    """What gives a split part a closed one, from why the render kept its split mesh."""
    if why is None:
        return _RENDER_AGAIN
    if _TOO_LARGE_HEAD in why:
        return _LESS_DETAIL
    if why.startswith((_TIMED_OUT_HEAD, _KILLED_HEAD)):
        return _RENDER_AGAIN
    if why.startswith(_NO_SOLID_HEAD):
        return _FIX_ERROR
    if why.startswith(EMPTY_SOLID):
        return _NO_GEOMETRY
    return _RENDER_AGAIN


def _split_parts(geometry: GeometryAnalysis) -> list[PartGeometry]:
    return [part for part in geometry.parts if not part.edges_checked and part.triangles]


def _split_why(colour: str, warnings: Sequence[str]) -> str | None:
    """Why the render kept ``colour``'s split mesh, as its warning says it
    (`render/solids.py`: ``<colour>: <why>; used the split mesh``), or None."""
    head, tail = f"{colour}: ", f"; {SPLIT_FALLBACK}"
    for warning in warnings:
        if warning.startswith(head) and warning.endswith(tail):
            return warning[len(head) : -len(tail)]
    return None


def _skipped_why(geometry: GeometryAnalysis, warnings: Sequence[str]) -> str | None:
    """The words for a floating check that gave up, or None when it ran or when the
    parts' own edge findings already say why. A split part is named with why the
    render kept it, from the render's ``warnings``."""
    skipped = geometry.floating_skipped
    if skipped is None:
        return None
    if skipped != "open_part":
        return _NOT_CHECKED[skipped]
    split = _split_parts(geometry)
    if not split:
        return None
    named = []
    fixes = set()
    for part in split:
        why = _split_why(part.colour, warnings)
        fixes.add(_fix_for(why))
        named.append(
            f"part {part.part} ({part.colour}: {why})"
            if why
            else f"part {part.part} ({part.colour})"
        )
    fix = "; ".join(fix for fix in _FIXES if fix in fixes)
    return _NOT_CHECKED[skipped].format(parts=", ".join(named), fix=fix)


def _floating(context: AnalysisContext, analyzer: Analyzer) -> list[AnalyzerDiagnostic]:
    geometry = context.geometry
    assert geometry is not None
    if context.supports_asked():
        return []
    why = _skipped_why(geometry, context.output.warnings if context.output else [])
    if why is not None:
        # Not checked is not clean: say so, as a note.
        split = _split_parts(geometry) if geometry.floating_skipped == "open_part" else []
        return [
            analyzer.diagnose(
                key="not-checked",
                severity="info",
                message=(
                    "The model was not checked for parts that start in mid-air: "
                    f"{why}. Where the slicer warns "
                    "of floating regions, its warning is the one to go by."
                ),
                location=(
                    DiagnosticLocation(
                        kind="mesh", part=split[0].part, colour=split[0].colour, bbox=split[0].bbox
                    )
                    if len(split) == 1
                    else DiagnosticLocation(kind="mesh")
                ),
                evidence=[
                    Evidence(
                        label="check skipped", value=geometry.floating_skipped, origin="geometry"
                    )
                ],
            )
        ]
    found: list[AnalyzerDiagnostic] = []
    seams = [start for start in geometry.floating_starts if start.kind == "seam"]
    starts = [start for start in geometry.floating_starts if start.kind != "seam"]
    count = geometry.floating_total - geometry.floating_seams
    cut_short = (
        [Evidence(label="layers checked", value=FLOAT_MAX_LAYERS, origin="geometry")]
        if geometry.floating_truncated
        else []
    )
    if count:
        evidence = [
            Evidence(label="floating starts", value=count, origin="geometry"),
            *_start_evidence(starts),
            *cut_short,
        ]
        found.append(
            analyzer.diagnose(
                message=(
                    f"{count} place{'s' if count != 1 else ''} in the model start"
                    f"{'' if count != 1 else 's'} in mid-air: a layer island with nothing "
                    "under it in the two layers below, and supports are off."
                ),
                why=(
                    f"Each part is cut every {LAYER_MM} mm, as the slicer cuts it, and "
                    "the parts are joined. Of each layer only what a line can print "
                    "counts: what is at least a line wide, and what lies within a line "
                    "width of that. Each island of a layer is looked for in the two "
                    "layers below. An island with nothing under it prints on air, which "
                    "Bambu Studio reports as floating regions when supports are off. The "
                    "mesh repair cuts out only the small ones: a larger one needs "
                    "supports or another orientation. This check does not know the layer "
                    "height the print uses. " + _SLICER_DECIDES
                ),
                location=_places(starts, count),
                evidence=evidence,
                fixes=[_support_fix()],
            )
        )
    if geometry.floating_seams:
        total = geometry.floating_seams
        found.append(
            analyzer.diagnose(
                key="seam",
                message=(
                    f"{total} place{'s' if total != 1 else ''} where one colour starts "
                    "with nothing under it and holds only to the colour beside it, and "
                    "supports are off."
                ),
                why=(
                    "The parts together have no island there: the region is joined to "
                    "another colour in its own layer. Bambu Studio cuts each colour on "
                    "its own and simplifies its outline before it joins them, so two "
                    "colours that touch along a finely detailed outline can stay apart "
                    "in its layer, and it then reports the region as a floating region. "
                    "The mesh repair gives each small one to the colour beside it for "
                    "its first layer, so the slicer cuts the two as one. " + _SLICER_DECIDES
                ),
                location=_places(seams, total),
                evidence=[
                    Evidence(label="starts beside another colour", value=total, origin="geometry"),
                    *_start_evidence(seams),
                    *cut_short,
                ],
                fixes=[_support_fix()],
            )
        )
    return found


#: What both of SB1005's findings say about the slicer's own warning.
_SLICER_DECIDES = (
    "The slicer's own cut of a layer can differ from this one where a region is about "
    "one line wide or a gap is about 0.1 mm: where the slicer warns of floating regions "
    "and this check lists none, the slicer's warning is the one to go by."
)


def _start_evidence(starts: Sequence[FloatingStart]) -> list[Evidence]:
    """The lowest start, the smallest, and the first few each with its place."""
    if not starts:
        return []
    return [
        Evidence(label="lowest", value=round(starts[0].height_mm, 2), unit="mm", origin="geometry"),
        Evidence(
            label="smallest of those located",
            value=round(min(start.area_mm2 for start in starts), 3),
            unit="mm\u00b2",
            origin="geometry",
        ),
        *(
            Evidence(
                label=f"start {index}",
                value=(
                    f"{start.area_mm2:.2f} mm\u00b2 at x {start.centre[0]:.1f}, "
                    f"y {start.centre[1]:.1f}, {start.height_mm:.1f} mm up"
                ),
                origin="geometry",
            )
            for index, start in enumerate(starts[:MAX_STARTS_LISTED], start=1)
        ),
    ]


def _places(starts: Sequence[FloatingStart], total: int) -> DiagnosticLocation:
    """Each start with its own place (#10195), in the box around all of them."""
    return DiagnosticLocation(
        kind="mesh",
        bbox=_union([start.bbox for start in starts]),
        places=[
            MeshPlace(
                bbox=start.bbox,
                centre=start.centre,
                height_mm=start.height_mm,
                area_mm2=start.area_mm2,
            )
            for start in starts
        ],
        places_total=total,
    )


FLOATING_STARTS = Analyzer(
    id="SB1005",
    name="floating-start",
    title="Parts of the model start in mid-air",
    severity="warning",
    category="geometry",
    description=(
        "Layer islands with nothing under them in the two layers below (what a line "
        "can print of the layer's exact outline), and starts of one colour that hold "
        "only to the colour beside them, while supports are off. Warning, as Bambu "
        "Studio reports floating regions."
    ),
    sources=(
        src.FLOATING_REGIONS,
        src.FLOATING_REGIONS_REASON,
        src.SHARP_TAIL_RULE,
        src.EXTRUDABLE_SLICES,
        src.SLICE_CLOSING_RADIUS,
        src.SLICE_RESOLUTION,
        src.LAYER_HEIGHT,
    ),
    check=_floating,
    needs=frozenset({"geometry"}),
    fix_ids=(ENABLE_SUPPORT_FIX,),
)


# --- SB1006: loose pieces (#10166) --------------------------------------------------


def _loose_pieces(context: AnalysisContext, analyzer: Analyzer) -> list[AnalyzerDiagnostic]:
    geometry = context.geometry
    assert geometry is not None
    found: list[AnalyzerDiagnostic] = []
    for part in geometry.loose_pieces:
        found.append(
            analyzer.diagnose(
                key=f"part-{part.part}",
                message=(
                    f"The {part.colour} part has {part.loose} loose piece"
                    f"{'s' if part.loose != 1 else ''} under {SPECK_MM3:.3f} mm\u00b3, among "
                    f"its {part.pieces} pieces."
                ),
                why=(
                    "A piece smaller than one line width square by one layer is less than "
                    "the slicer can print as one dot. Such specks come from cutters that "
                    "meet in slivers; they slice as stray dots or not at all."
                ),
                location=DiagnosticLocation(
                    kind="mesh", part=part.part, colour=part.colour, bbox=_union(part.boxes)
                ),
                evidence=[
                    Evidence(label="loose pieces", value=part.loose, origin="geometry"),
                    Evidence(label="pieces", value=part.pieces, origin="geometry"),
                    Evidence(
                        label="largest loose piece",
                        value=round(part.largest_mm3, 4),
                        unit="mm\u00b3",
                        origin="geometry",
                    ),
                    Evidence(
                        label="loose volume",
                        value=round(part.loose_volume_mm3, 4),
                        unit="mm\u00b3",
                        origin="geometry",
                    ),
                ],
            )
        )
    return found


LOOSE_PIECES = Analyzer(
    id="SB1006",
    name="loose-pieces",
    title="Loose specks",
    severity="info",
    category="geometry",
    description=(
        "Pieces of a part smaller than one line width square by one layer, by Bambu "
        "Studio's default line width and layer height."
    ),
    sources=(src.LINE_WIDTH, src.LAYER_HEIGHT),
    check=_loose_pieces,
    needs=frozenset({"geometry"}),
)


# --- SB2001-SB2003: silk PLA --------------------------------------------------------

SILK_OUTER_WALL_SPEED = 50
SILK_NOZZLE_TEMPERATURE = 235
SILK_FIX = "silk-gloss"
#: Nozzles the silk guide says are not recommended, in millimetres.
SILK_UNRECOMMENDED_NOZZLES = (0.6, 0.8)
#: Both spellings of the Cool Plate SuperTack Bambuddy's ``SliceRequest`` takes: a
#: remembered choice may be either (``hardware.BED_TYPE_ALIASES``).
SUPERTACK = frozenset({"Supertack Plate", "Cool Plate (SuperTack)"})


def _is_silk(slot: FilamentSlot) -> bool:
    """Silk PLA by the spool's subtype or by its slicer preset's name.

    Both, because the inventory records Bambu's tri-colour silk as subtype
    ``Tri Color`` with the preset ``Bambu PLA Silk`` (``inventory-spools.json``).
    """
    material = (slot.material or "").lower()
    subtype = (slot.subtype or "").lower()
    preset = (slot.preset_name or "").lower()
    if material and material != "pla":
        return False
    return "silk" in subtype or ("silk" in preset and "pla" in preset)


def _silk_slots(context: AnalysisContext) -> list[FilamentSlot]:
    return [slot for slot in context.filaments if _is_silk(slot)]


def _slot_evidence(slots: list[FilamentSlot]) -> list[Evidence]:
    return [
        Evidence(
            label=f"slot {slot.slot_id}",
            value=" ".join(part for part in (slot.brand, slot.material, slot.subtype) if part)
            or slot.preset_name,
            origin="bambuddy:/inventory/spools",
        )
        for slot in slots
    ]


def _silk_gloss(context: AnalysisContext, analyzer: Analyzer) -> list[AnalyzerDiagnostic]:
    slots = _silk_slots(context)
    if not slots:
        return []
    preset_note = "This check does not read the preset, so the base value is not known."
    changes = [
        change(
            "process_overrides",
            "outer_wall_speed",
            SILK_OUTER_WALL_SPEED,
            unit="mm/s",
            base_note=preset_note,
            sources=[src.SILK_OUTER_WALL, src.OUTER_WALL_SPEED],
        )
    ]
    for slot in slots:
        for setting, definition in (
            ("nozzle_temperature", src.NOZZLE_TEMPERATURE),
            ("nozzle_temperature_initial_layer", src.NOZZLE_TEMPERATURE_INITIAL),
        ):
            changes.append(
                change(
                    "filament_overrides",
                    setting,
                    SILK_NOZZLE_TEMPERATURE,
                    unit="\u00b0C",
                    slot_id=slot.slot_id,
                    base_note=preset_note,
                    sources=[src.SILK_TEMPERATURE, src.SILK_TEMPERATURE_RANGE, definition],
                )
            )
    fix = Fix(
        id=SILK_FIX,
        title="Apply Bambu's silk settings",
        description=(
            f"Outer wall at {SILK_OUTER_WALL_SPEED} mm/s (the guide's 40\u201360 mm/s, "
            f"starting value) and nozzle at {SILK_NOZZLE_TEMPERATURE} \u00b0C for the "
            "first and other layers of each silk slot."
        ),
        changes=changes,
    )
    slot_list = ", ".join(str(slot.slot_id) for slot in slots)
    return [
        analyzer.diagnose(
            message=(
                f"Silk PLA in slot{'s' if len(slots) > 1 else ''} {slot_list}: Bambu "
                "recommends a slower, consistent outer wall and a hotter nozzle for gloss."
            ),
            why=(
                "Bambu's silk guide names outer wall speed, nozzle temperature and speed "
                "consistency as what decides silk gloss, and gives the values quoted in "
                "the sources."
            ),
            location=DiagnosticLocation(kind="filament_slot", slot_id=slots[0].slot_id),
            evidence=_slot_evidence(slots),
            sources=[src.SILK_OUTER_WALL, src.SILK_TEMPERATURE, src.SILK_TEMPERATURE_RANGE],
            fixes=[fix],
            slots=[slot.slot_id for slot in slots],
        )
    ]


def _silk_nozzle(context: AnalysisContext, analyzer: Analyzer) -> list[AnalyzerDiagnostic]:
    slots = _silk_slots(context)
    sizes = context.base.nozzle_sizes

    def millimetres(size: str) -> float | None:
        try:
            return float(size)
        except ValueError:
            return None

    wide = sorted({size for size in sizes if millimetres(size) in SILK_UNRECOMMENDED_NOZZLES})
    if not slots or not wide:
        return []
    return [
        analyzer.diagnose(
            message=(
                f"This slices for a {' and '.join(wide)} mm nozzle, which Bambu does not "
                "recommend for silk PLA."
            ),
            location=DiagnosticLocation(kind="choices", setting="nozzles"),
            evidence=[
                Evidence(label="nozzle", value=size, unit="mm", origin="choices") for size in wide
            ]
            + _slot_evidence(slots),
            slots=[slot.slot_id for slot in slots],
        )
    ]


def _silk_plate(context: AnalysisContext, analyzer: Analyzer) -> list[AnalyzerDiagnostic]:
    slots = _silk_slots(context)
    if not slots or context.bed_type not in SUPERTACK:
        return []
    return [
        analyzer.diagnose(
            message="Bambu does not recommend the Cool Plate SuperTack for silk PLA.",
            location=DiagnosticLocation(kind="plate", setting="bed_type"),
            evidence=[
                Evidence(label="bed type", value=context.bed_type, origin="choices"),
                *_slot_evidence(slots),
            ],
            slots=[slot.slot_id for slot in slots],
        )
    ]


SILK_GLOSS = Analyzer(
    id="SB2001",
    name="silk-pla",
    title="Silk PLA settings",
    severity="info",
    category="material",
    description=(
        "Silk PLA on the plate: Bambu's silk guide values for outer wall speed and "
        "nozzle temperature, as a diff against the resolved presets."
    ),
    sources=(src.SILK_OUTER_WALL, src.SILK_TEMPERATURE, src.SILK_TEMPERATURE_RANGE),
    check=_silk_gloss,
    needs=frozenset({"filaments"}),
    fix_ids=(SILK_FIX,),
)

SILK_NOZZLE = Analyzer(
    id="SB2002",
    name="silk-pla-nozzle",
    title="Nozzle not recommended for silk PLA",
    severity="warning",
    category="material",
    description="Silk PLA sliced for a 0.6 or 0.8 mm nozzle.",
    sources=(src.SILK_NOZZLE,),
    check=_silk_nozzle,
    needs=frozenset({"filaments", "choices"}),
)

SILK_PLATE = Analyzer(
    id="SB2003",
    name="silk-pla-plate",
    title="Plate not recommended for silk PLA",
    severity="warning",
    category="material",
    description="Silk PLA on the Cool Plate SuperTack.",
    sources=(src.SILK_PLATE,),
    check=_silk_plate,
    needs=frozenset({"filaments", "choices"}),
)


# --- SB3002: not enough filament ----------------------------------------------------


def _low_filament(context: AnalysisContext, analyzer: Analyzer) -> list[AnalyzerDiagnostic]:
    options = context.filament_options
    plan = context.request.filament_plan
    assert options is not None and plan is not None
    copies = context.copies
    slots = {slot.slot_id: slot for slot in options.slots}
    spools = {option.spool_id: option for option in options.spools}
    found: list[AnalyzerDiagnostic] = []
    # The print dialog's own rule, not a second copy of it (print-flow spec §4).
    for warning in check_filaments(options, plan, copies=copies):
        if warning.kind != "low-filament" or warning.slot_id is None:
            continue
        slot = slots[warning.slot_id]
        option = spools[plan.spool_for(warning.slot_id) or -1]
        assert slot.used_grams is not None and option.remaining_g is not None
        found.append(
            analyzer.diagnose(
                key=f"slot-{warning.slot_id}",
                message=warning.message,
                location=DiagnosticLocation(kind="filament_slot", slot_id=warning.slot_id),
                evidence=[
                    Evidence(
                        label="remaining",
                        value=round(option.remaining_g, 1),
                        unit="g",
                        origin="bambuddy:/printers/{id}/inventory-remain"
                        if option.loaded is not None
                        else "bambuddy:/inventory/spools",
                    ),
                    Evidence(
                        label="needed per copy",
                        value=round(slot.used_grams, 1),
                        unit="g",
                        origin="bambuddy:/library/files/{id}/filament-requirements",
                    ),
                    Evidence(label="copies", value=copies, origin="request"),
                    *_shared_evidence(options, plan, warning.slot_id, copies),
                ],
                slots=[warning.slot_id],
            )
        )
    return found


def _shared_evidence(
    options: FilamentOptions, plan: FilamentPlan, slot_id: int, copies: int
) -> list[Evidence]:
    """For a spool other slots print from too (#2851): what they all need of it, since
    this slot's own need can be less than what is left."""
    spool_id = plan.spool_for(slot_id)
    on = [
        slot
        for slot in options.slots
        if slot.used_grams is not None and plan.spool_for(slot.slot_id) == spool_id
    ]
    if len(on) < 2:
        return []
    return [
        Evidence(
            label="needed with the other slots on this spool",
            value=round(sum((slot.used_grams or 0.0) * copies for slot in on), 1),
            unit="g",
            origin="bambuddy:/library/files/{id}/filament-requirements",
        ),
        Evidence(
            label="slots on this spool",
            value=", ".join(str(slot.slot_id) for slot in sorted(on, key=lambda s: s.slot_id)),
            origin="request",
        ),
    ]


LOW_FILAMENT = Analyzer(
    id="SB3002",
    name="low-filament",
    title="Not enough filament",
    severity="warning",
    category="ams",
    description=(
        "A chosen spool has less left than this print needs, when the slice has "
        "reported grams. Advisory, as the print dialog's own warning is."
    ),
    sources=(src.LOW_FILAMENT_RULE,),
    check=_low_filament,
    needs=frozenset({"inventory"}),
)


# --- SB4001: plate fit --------------------------------------------------------------


#: The answers of :func:`_multi_plate_problem`'s layouts, by the file's sha256, the
#: plate, ``tower_on`` and ``no_sparse``, newest last: the dialog reads the checks again
#: while a measurement is pending, and each read laid the whole file out again (#10289).
#: An answer is a short text or ``None``, so the bound is a count.
_PLATE_PROBLEMS: OrderedDict[tuple[str, PlateGeometry, bool, bool], str | None] = OrderedDict()
PLATE_PROBLEMS_KEPT = 256
_PLATE_PROBLEMS_LOCK = threading.Lock()


def forget_plate_problems() -> None:
    """Drop the kept layout answers (tests)."""
    with _PLATE_PROBLEMS_LOCK:
        _PLATE_PROBLEMS.clear()


def _multi_plate_problem(
    context: AnalysisContext, payload: bytes | None, tower_on: bool, no_sparse: bool
) -> tuple[int, str | None] | None:
    """``(plates, problem)`` from the send's own check, or ``None`` without a 3MF.

    :func:`~scadbuddy.render.bambu3mf.replate_3mf` is what the send runs before an
    upload, and it checks every plate of a multi-plate output (#289) with its own box
    and colours; the output's ``bbox_mm`` spans every plate and would misjudge them.
    ``tower_on`` is the send's own (:func:`_tower_room`), and ``no_sparse`` the print's
    "No sparse layers" (``send.Target.no_sparse_layers``).

    A file of one plate is not laid out: :func:`_plate_fit` judges it by its box, and
    reads no ``problem`` of it. A multi-plate file is laid out once per file, plate and
    tower choice (:data:`_PLATE_PROBLEMS`), here only when
    :func:`lay_out_for_plate_fit` did not lay it out first.
    """
    path = context.model_3mf
    plate = context.plate
    if path is None or plate is None or payload is None:
        return None
    count = len(plates_of(path))
    if count < 2:
        return count, None
    key = (hashlib.sha256(payload).hexdigest(), plate, tower_on, no_sparse)
    with _PLATE_PROBLEMS_LOCK:
        if key in _PLATE_PROBLEMS:
            _PLATE_PROBLEMS.move_to_end(key)
            return count, _PLATE_PROBLEMS[key]
    problem: str | None = None
    try:
        replate_3mf(payload, plate, tower_on=tower_on, no_sparse_layers=no_sparse)
    except PlateFitError as error:
        problem = str(error)
    _keep_plate_problem(key, problem)
    return count, problem


def _keep_plate_problem(key: tuple[str, PlateGeometry, bool, bool], problem: str | None) -> None:
    with _PLATE_PROBLEMS_LOCK:
        _PLATE_PROBLEMS[key] = problem
        _PLATE_PROBLEMS.move_to_end(key)
        while len(_PLATE_PROBLEMS) > PLATE_PROBLEMS_KEPT:
            _PLATE_PROBLEMS.popitem(last=False)


#: Why plate fit did not run while a multi-plate file is laid out for it (#10293).
PLATE_FIT_PENDING = "the file is still laid out for the printer; plate fit comes after that"
#: The layouts :func:`lay_out_for_plate_fit` started, by what decides them
#: (:data:`_PLATE_PROBLEMS`' key): the ones that still run. A layout outlives the run
#: of the checks that started it, and the next run reads its answer.
_FITTING: dict[tuple[str, PlateGeometry, bool, bool], asyncio.Task[None]] = {}


def _layout_to_run(
    context: AnalysisContext,
) -> tuple[bytes, tuple[str, PlateGeometry, bool, bool]] | None:
    """The file and the key of the layout :func:`_multi_plate_problem` would run for
    ``context``; ``None`` when plate fit needs none: a file of one plate, an answer
    already kept, or no file. Blocking."""
    path, plate = context.model_3mf, context.plate
    if path is None or plate is None or context.output is None or not path.is_file():
        return None
    try:
        if len(plates_of(path)) < 2:
            return None
    except Exception:
        return None  # the check's own read of the file says what is wrong with it
    payload = path.read_bytes()
    _, tower_on = _tower_room(context, payload)
    no_sparse = slice_no_sparse(context.request, context.print_settings)
    key = (hashlib.sha256(payload).hexdigest(), plate, tower_on, no_sparse)
    with _PLATE_PROBLEMS_LOCK:
        if key in _PLATE_PROBLEMS:
            return None
    return payload, key


class _LayoutRefusedError(Exception):
    """The server could not lay the file out; ``args[0]`` says why."""


async def _fit(payload: bytes, key: tuple[str, PlateGeometry, bool, bool]) -> None:
    """Lay ``payload`` out for plate fit and keep the answer (:data:`_PLATE_PROBLEMS`):
    where the process's layouts run for ScadBuddy's own layout of a file that is not
    small (`send.checks_in_child`; for it the send's layout is the replate the check
    runs, with the same refusal), else the replate in a thread."""
    _, plate, tower_on, no_sparse = key
    in_child = await asyncio.to_thread(
        lambda: checks_in_child(payload) and layout_of(payload) == "scadbuddy"
    )
    if not in_child:

        def replated() -> str | None:
            try:
                replate_3mf(payload, plate, tower_on=tower_on, no_sparse_layers=no_sparse)
            except PlateFitError as error:
                return str(error)
            return None

        try:
            problem = await asyncio.to_thread(replated)
        except MemoryError:
            raise  # not the file's fault to name, as in `send._refusing`
        except Exception as error:
            # A file the replate cannot read is refused in the layout's own words, as
            # the process's layouts refuse it (`send.LayoutRefusedError`, #10311).
            logger.warning("plate fit's layout raised: %s", type(error).__name__)
            raise _LayoutRefusedError(refused_layout(error).detail) from None
        _keep_plate_problem(key, problem)
        return
    try:
        await laid_out_for(payload, Target(plate, tower_on=tower_on, no_sparse_layers=no_sparse))
    except ApiError as refused:
        if refused.type != PLATE_FIT_PROBLEM:
            raise _LayoutRefusedError(refused.detail) from None
        _keep_plate_problem(key, refused.detail)
        return
    except Exception as error:
        # The layout raised something else (a file `replate_3mf` cannot read), or its
        # process gave no answer. Only plate fit is not judged: the other checks run.
        logger.warning("plate fit's layout failed: %s", type(error).__name__)
        raise _LayoutRefusedError(
            f"The file could not be laid out for the printer: {error}"
        ) from None
    _keep_plate_problem(key, None)


def _fitted(key: tuple[str, PlateGeometry, bool, bool], ended: asyncio.Task[None]) -> None:
    if _FITTING.get(key) is ended:
        del _FITTING[key]
    # The exception is read here, so asyncio does not report it as never retrieved.
    failed = None if ended.cancelled() else ended.exception()
    if failed is not None and not isinstance(failed, _LayoutRefusedError):
        logger.error("plate fit's layout failed", exc_info=failed)


async def lay_out_for_plate_fit(context: AnalysisContext, wait: float | None = None) -> None:
    """Lay a multi-plate output out for plate fit before the checks run, and keep the
    answer (:data:`_PLATE_PROBLEMS`), so that :func:`_multi_plate_problem` reads it and
    lays nothing out in the check's thread (#10249). The layout is waited for at most
    ``wait`` seconds (#10293; ``None``: until it ends): past that it runs on, the
    context is `plate_fit_pending`, plate fit is in the report's ``skipped`` with
    :data:`PLATE_FIT_PENDING`, and a later run reads the answer. Runs of the checks for
    the same file, plate and tower room share one layout.

    A layout refused for a reason that is not the plate (the server could not lay the
    file out: `bambuddy/layout_child.py` `LAYOUT_STOPPED_PROBLEM`, `LAYOUT_BUSY_PROBLEM`)
    leaves plate fit unjudged: the ``plate`` input is then unavailable with that reason."""
    # What an earlier call for another file of this context left (the file as found,
    # before the repaired copy took its place): this call's file is the one judged.
    context.plate_fit_pending = False
    if context.unavailable.get("plate") == PLATE_FIT_PENDING:
        del context.unavailable["plate"]
    found = await asyncio.to_thread(_layout_to_run, context)
    if found is None:
        return
    payload, key = found
    running = _FITTING.get(key)
    if running is not None and running.get_loop() is not asyncio.get_running_loop():
        running = None  # another event loop's (a test's earlier app)
    if running is None:
        with _PLATE_PROBLEMS_LOCK:
            if key in _PLATE_PROBLEMS:
                # A layout ended while this run read the file: its answer is kept.
                return
        running = asyncio.create_task(_fit(payload, key))
        _FITTING[key] = running
        running.add_done_callback(partial(_fitted, key))
    # `wait` never cancels the layout: it runs on for the next run of the checks.
    done, _ = await asyncio.wait({running}, timeout=wait)
    if not done:
        context.plate_fit_pending = True
        context.unavailable["plate"] = PLATE_FIT_PENDING
        return
    failed = running.exception()
    if isinstance(failed, _LayoutRefusedError):
        context.unavailable["plate"] = str(failed)
    elif failed is not None:
        # The thread's replate raised (a file it cannot read): only plate fit is not
        # judged, and the other checks run.
        logger.warning("plate fit's layout failed: %s", type(failed).__name__)
        context.unavailable["plate"] = f"The file could not be laid out for the printer: {failed}"


def _tower_room(context: AnalysisContext, payload: bytes | None) -> tuple[bool, bool]:
    """``(stated_off, tower_on)`` as the run judges them (``print_run.plan_run``, #3770).

    A file that states the tower off (an Arrange packed with no room for one) keeps no
    room for a tower, unless the print turns the tower on (``tower_on``): the slice then
    sends the tower over the file's ``"0"``, and the send keeps room for it."""
    stated_off = payload is not None and stated_tower_off(payload)
    return stated_off, stated_off and tower_asked(context.request.prime_tower) is True


def _plate_fit(context: AnalysisContext, analyzer: Analyzer) -> list[AnalyzerDiagnostic]:
    plate = context.plate
    output = context.output
    assert plate is not None and output is not None
    name = plate.model or "the default plate"
    path = context.model_3mf
    payload = path.read_bytes() if path is not None and path.is_file() else None
    stated_off, tower_on = _tower_room(context, payload)
    # "No sparse layers" as the send lays the copy out (`print_run.plan_run`): the
    # template's `print_settings`, the print's choice and its process overrides, never
    # the file's own value, which the slice's process preset replaces.
    no_sparse = slice_no_sparse(context.request, context.print_settings)
    checked = _multi_plate_problem(context, payload, tower_on, no_sparse)
    plates = checked[0] if checked is not None else 1
    if plates > 1:
        assert checked is not None
        problem = checked[1]
        over: list[tuple[str, float, float]] = []
    else:
        size = output.bbox_mm.size
        over = list(overshoots(size, plate))
        tower = len(output.colors) > 1 and (not stated_off or tower_on)
        # The tower the send sizes (#6735, #6770). For an author's file, the file's own
        # settings as `send.file_tower` reads them (its width and rib wall), for the
        # filaments the plate prints with (`send.plate_filaments`), else every filament it
        # lists. Otherwise the output's colours. Either way with the template's and the
        # print's tower keys over it as the print check builds them
        # (`tower_check.chosen_tower`): "No sparse layers", the rib wall, the width and
        # the side scrape (#9639).
        author = author_settings(payload) if payload is not None else None
        if author is not None and payload is not None:
            base = file_tower(author)
            base = dataclasses.replace(
                base, filaments=plate_filaments(payload).get(1, base.filaments)
            )
        else:
            base = TowerSettings(filaments=len(output.colors))
        request = context.request
        settings = chosen_tower(
            base, request.prime_tower, tower_overrides(request), context.print_settings
        )
        problem = None if over else fit_problem(size, plate, tower=tower, settings=settings)
    if not over and problem is None:
        return []
    evidence = [
        Evidence(label=f"model {axis}", value=round(want, 1), unit="mm", origin="output")
        for axis, want, _ in over
    ] + [
        Evidence(label=f"{name} {axis} limit", value=round(have, 1), unit="mm", origin="plate")
        for axis, _, have in over
    ]
    if problem is not None:
        evidence.append(Evidence(label="placement", value=problem, origin="plate"))
    if plates > 1:
        evidence.append(Evidence(label="plates", value=plates, origin="3mf"))
    message = (
        f"This does not fit {name}: "
        + ", ".join(f"{axis} {want:.1f} mm > {have:.1f} mm" for axis, want, have in over)
        + "."
        if over
        else f"This does not fit {name}: {problem}"
    )
    return [
        analyzer.diagnose(
            message=message,
            why=(
                "X and Y are checked against the area every extruder reaches, Z against "
                "the printer's printable height, and a multi-colour print also needs "
                "room for its prime tower, unless the file states the tower off and the "
                "print does not turn it on; a multi-plate output is checked plate by "
                "plate. The send refuses the same plates."
            ),
            location=DiagnosticLocation(kind="plate", bbox=output.bbox_mm if plates == 1 else None),
            evidence=evidence,
        )
    ]


PLATE_FIT = Analyzer(
    id="SB4001",
    name="plate-fit",
    title="Does not fit the plate",
    severity="error",
    category="plate",
    description="The model, or model plus prime tower, is larger than the printer's plate.",
    sources=(src.PLATE_PROFILES, src.PRINTABLE_HEIGHT),
    check=_plate_fit,
    needs=frozenset({"output", "plate"}),
)


#: Every bundled analyzer, in id order. SB0001 is reported by the runner, not run.
BUILTIN: tuple[Analyzer, ...] = (
    CRASHED,
    NON_MANIFOLD,
    OPEN_EDGES,
    OVERHANGS,
    BED_GAPS,
    FLOATING_STARTS,
    LOOSE_PIECES,
    SILK_GLOSS,
    SILK_NOZZLE,
    SILK_PLATE,
    LOW_FILAMENT,
    PLATE_FIT,
)
