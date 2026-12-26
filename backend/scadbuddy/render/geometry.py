"""Printability measurements of a rendered model (#284).

This is the groundwork the print analyzers stand on: the numbers a check such as
"open or non-manifold mesh" or "tall and narrow on a small footprint" is decided
from. It measures; it does not judge. Severity, suppression and fixes belong to
the analyzer layer.

What it reads
    The *closed per-colour solids* ScadBuddy writes into the output's 3MF
    (``3D/Objects/object_<extruder>.model``), never the preview split. Splitting
    OpenSCAD's single 3MF object by per-triangle material leaves an open seam
    wherever two colours touch, by design (CLAUDE.md, "Verified OpenSCAD facts"),
    so edge checks on it would be false positives. A colour whose solid render
    failed gets the whole model less the other colours' solids
    (`render/solids.py` `whole_less_others`), and falls back to its split mesh in
    the 3MF only when that cannot be made or the model is past
    `solids.WHOLE_LESS_OTHERS_MAX_TRIANGLES`; the render records that fallback as a
    warning, :func:`split_colours` reads it back, and such a part is reported
    with ``source="split"`` and no edge check (``edges_checked=False``).

Plates
    A template can put its parts on more than one plate (#289, design spec §6.4).
    Each plate is measured on its own: its parts are the ones its build item is
    made of, and it has its own bounding box, bed and wall estimate. Plates share
    one set of model coordinates -- a template draws each plate at the origin --
    so measuring them together would superimpose geometry that is never on one
    bed. A one-plate 3MF is plate 1.

Frame
    Everything is in the model's own OpenSCAD coordinates (millimetres, Z up), the
    same frame as the preview GLB before its Y-up turn, so a location can be
    highlighted there directly. The build plate is taken to be the plane of the
    lowest vertex of the whole model (``bed_z``): the 3MF's build item only
    translates the model, it never rotates it, so this is the face it prints on.

Methods and their limits
    *Edges.* Vertices are merged by exact coordinate first, so two triangles that
    meet at the same point without sharing a vertex index still count as
    connected. An edge used by one triangle is *open*. An edge used by three or more
    is one of two kinds (:func:`edge_kinds`). It is *touching* when as many of its
    triangles run along it one way as the other and the mesh's own vertex indices keep
    them on separate edges: closed surfaces that meet along a line there (two solids
    that share an edge, shells stacked face to face, one solid that touches itself),
    each with its own vertices. Each of those surfaces is closed on its own, a level
    cut through the edge is closed loops that meet at a point, and no slicer check
    names it, so it is counted (``touching_edges``) and is no defect. Any other is
    *non-manifold*: a surface that ends on another (a wall with no thickness that
    stands on an edge), or surfaces that meet along an edge whose triangles share its
    two vertex indices. A flat shell with vertices of its own (two triangles back to
    back) that stands on an edge is closed and touches there: no defect, and the
    repair drops it for its volume. Winding is checked only on such edges.

    The one definition is shared: `render/repair.py` writes each part so that no edge
    is open or non-manifold by it, and each part's own vertex indices pair every
    edge's two triangles. Bambu Studio counts a loaded 3MF's edges by the file's
    vertex indices, never by coordinate (``its_edge_diagnostics`` in
    https://github.com/bambulab/BambuStudio/blob/v02.09.02.62/src/libslic3r/MeshDiagnostics.hpp,
    called from ``fill_initial_stats`` in
    https://github.com/bambulab/BambuStudio/blob/v02.09.02.62/src/libslic3r/TriangleMesh.cpp).
    So it reports no defect at a touching edge, it reports a non-manifold edge where
    the indices give an edge three or more triangles, and it reports open edges for a
    part whose triangles share no indices although its surface is closed, which this
    analysis does not (measured 2026-12-10 with the v02.09.02.62 CLI's ``mesh-stats``
    log lines, #10238).

    *Overhangs.* A face's overhang angle is how far its outward normal tips below
    horizontal: 0 deg for a vertical wall, 90 deg for a flat ceiling. Buckets are
    cumulative ("45 deg or more" includes the 60 and 75 deg faces). Faces lying on
    the bed are bed contact, not overhang, and a downward face resting directly on
    another part's (or its own mesh's) material below it is support, not overhang
    either (#756) -- a short downward ray from the face finds that material within
    :data:`BED_TOLERANCE_MM`. Nothing here knows whether an overhang is supported
    by something further away (a bridge between two pillars looks like any other
    90 deg ceiling), so the areas are an upper bound on what needs support.

    *Bed contact.* Downward-facing faces (within 1 deg of straight down) whose
    three vertices all lie within :data:`BED_TOLERANCE_MM` of ``bed_z``. The
    *footprint* is the XY box of those faces, and ``height_to_base_ratio`` is the
    model's height over the footprint's shorter side: a crude tip-over signal that
    ignores the contact's actual shape (an L-shaped foot counts as its box).

    *Thinnest wall.* A ray cast from the centroid of each sampled face straight
    inwards (against its normal) to the first other triangle of the same part;
    the shortest such distance is the estimate. At most :data:`WALL_SAMPLES`
    faces per part are sampled, fewer on a part so large that the rays times its
    triangles would pass :data:`WALL_PAIR_BUDGET` (never fewer than
    :data:`WALL_MIN_SAMPLES`), so the cost is bounded by the budget rather than
    growing with the square of the mesh. Samples are spread evenly by index,
    which favours finely tessellated regions -- curves and text, where thin walls
    usually are. It measures
    thickness *perpendicular to a face*, so it can miss a thin region no sampled
    face sits on, and it over-reads where a ray escapes through an open mesh
    (split parts). Treat it as an estimate, not a guarantee.

    *Smallest feature.* Each part is broken into connected pieces (islands); the
    smallest is the one whose bounding box has the shortest side. That catches a
    separate dot or a disconnected letter, not a thin fin on a larger body (the
    wall estimate covers that). It is measured on the mesh as rendered and knows
    nothing of the chosen nozzle or layer height.

    *Weak joints* (spec 2026-10-11 §9). The parts are taken as *pieces*: each part's
    islands, joined across parts where they share a vertex (two colours printed as one).
    Each piece is cut level every :data:`WEAK_LAYER_MM` up its height, thinner on a piece
    that would need over :data:`MAX_WEAK_LAYERS` layers (`meshmodel/section.py`
    `layer_areas`); a layer whose section is under
    :data:`WEAK_RATIO` of the larger of the sections :data:`WEAK_WINDOW_MM` below and
    above it, with at least :data:`WEAK_MIN_VOLUME_MM3` of the piece above it (the layer
    areas above it times the layer height), is weak. Weak layers less than the window
    apart are one joint, reported at its narrowest weak layer (the middle one of equal
    narrowest ones), and only when that section's centroid lies inside it: a ring (a
    cup's walls on its floor) is neither a neck nor a place a peg goes. Each carries a
    `split_at_plane` edit with a joint sized to the section as `edit_scene` sizes one.
    It knows nothing of the layer height actually printed or of the material.

    *Bed gaps* (#10166). Each part's lowest vertex against the bed. A part that starts
    above the bed by less than :data:`LAYER_MM` leaves a gap, or another part's skin,
    under its first layer: the placement drops the lowest vertex of the whole model to
    the bed (`render/plate.py` `centre_on_plate`) and checks no part on its own. A gap
    under :data:`BED_GAP_MIN_MM` is number noise and is not reported. With the plate's
    build item known (:func:`analyze_3mf`, a plate of one build item), a part that
    reaches below z 0 once placed is reported too.

    *Floating starts* (#10166, #10239, #10250). Each part is cut level at the middle
    of each :data:`LAYER_MM` layer up from the bed, and the cut's exact outline is
    worked on as polygons (Clipper2, through ``manifold3d.CrossSection``): no grid. A
    cut's rings come from the triangles the plane crosses, each ring followed from
    triangle to triangle over the edges they share (:func:`_layer_loops`), so a part
    must be closed. The rule is Bambu Studio's for its "floating regions" warning
    (``TreeSupport::detect_overhangs`` in
    https://github.com/bambulab/BambuStudio/blob/v02.09.02.62/src/libslic3r/Support/TreeSupport.cpp,
    which ``PrintObject::is_support_necessary`` in
    https://github.com/bambulab/BambuStudio/blob/v02.09.02.62/src/libslic3r/PrintObject.cpp
    runs when supports are off), on layers made as the slicer makes them:

    - Each part's cut is simplified (:data:`SLICE_RESOLUTION_MM`) and its narrow gaps
      are closed (:func:`_shape`; the slicer's ``make_expolygons`` and
      ``slice_closing_radius``), then the parts are joined (``Layer::make_slices``).
      The closing here is by :data:`FLOAT_CLOSING_MM`, less than the slicer's: a
      region that the slicer joins to its layer only just is listed.
    - Only what a line can print counts, as an island and as support (the slicer's
      ``lslices_extrudable``): the layer shrunk by half a :data:`LINE_WIDTH_MM`, grown
      by a whole one, and cut to the layer. A narrow rim beside a wide region stays, a
      region that hangs on the rest of its layer by a neck narrower than a line is an
      island of its own, and so is a sliver apart from a wide region and within a line
      width of it, although no line fits in the sliver itself.
    - An island starts in mid-air when, grown by :data:`FLOAT_REACH` of a line width,
      it overlaps nothing printable in the layer below and nothing in the layer under
      that one, and it does not vanish when shrunk by as much.
    - The first layer rests on the bed.

    A start's place is the whole region it belongs to when nothing else of that region
    is printable (:func:`_whole_piece`), so the mesh repair takes out the region and
    not only the strip of it a line can reach.

    *Seams.* The slicer cuts and simplifies each part on its own before it joins them,
    so two parts that touch along an outline with detail finer than
    :data:`SLICE_RESOLUTION_MM` can stay apart in its layer, and a part's own piece
    with nothing under it is then an island for the slicer, although the parts
    together have none there. Each part alone is judged by the same rule; a start
    found that way, which touches another part and lies where the simplifying moves
    one of the two outlines, is listed with kind ``seam`` and the two parts. Parts
    that touch along flat faces or coarse facets stay joined in the slicer, and no
    seam is listed there.

    Measured 2026-12-13 with the v02.09.02.62 CLI (the AppImage the Dockerfile's
    ``slicer-dist`` stage pins, on WSL2; H2C 0.4 nozzle, "0.20mm Standard @BBL H2C",
    supports off), one slice each, with the slicer's own layers read from
    ``--export-slicedata`` and the rule applied to them:

    - A 20 mm cube with a block in mid-air beside it: a block 0.2 mm, 0.3 mm or 0.4 mm
      wide gets no warning, one 0.45 mm, 0.5 mm, 1.2 mm or 9 mm wide gets it, and one
      11 mm wide gets "floating cantilever" instead (this check lists that one too).
      A 2 mm block on a pin 0.2 mm or 0.3 mm wide and two layers high gets it, and on
      such a pin one layer high does not; so does a 0.45 mm block on that pin. A block
      0.1 mm clear of the column under it gets it; one 0.03 mm clear, or touching,
      does not.
    - A 0.6 mm block in mid-air 0.12 mm off the cube's wall gets it; 0.09 mm or
      0.06 mm off, the slicer closes the gap and does not warn (this check lists the
      block at 0.09 mm). A fin 0.3 mm thick gets it 0.12 mm off the wall and not
      0.3 mm off it.
    - Two parts: a round part of 96 facets that starts in mid-air against a round
      ledge of 256 facets gets it; a box against a flat ledge, and the same shapes in
      one part, do not.
    - The check and the CLI agree on each of those cases but two: the 11 mm block
      and the block 0.09 mm off the wall.
    - The four-part model of #10239: the slicer's layers hold one or two islands, each
      a sliver of the seam part 0.44 mm wide between two panels of the ball, in the
      layer from 128.2 mm; this check lists them and four more starts of the seam
      part as seams.
    - The sculpt of #10166: the slicer's layers hold one island, 0.03 mm² of a
      0.26 mm² lobe 0.09 mm from its layer's main island, in the layer from 15.6 mm;
      this check lists the lobe. With the repaired file's build item on the bed, as
      the send places it, the slicer joins the lobe and does not warn; 0.01 mm above
      the bed it warns.

    What the slicer can say that this check does not: its own cut of a part can differ
    from this one near a width of one line or a gap of twice the closing radius, and
    its warning is the authority then. The check knows nothing of supports, of the
    layer height actually printed, or of a bridge: an island that the layer above
    joins to the model is still reported, because its own layer prints on air.

    A mesh can be an imported, untrusted model, so the work is bounded: the check
    stops after :data:`FLOAT_MAX_LAYERS` layers and judges at most
    :data:`FLOAT_MAX_LAYER_ISLANDS` small islands of a layer
    (``floating_truncated``). It is skipped, with the reason in ``floating_skipped``,
    when a part is a split mesh, has an open edge or has a cut that does not close
    (``open_part``), when a coordinate is not finite or the model is larger than
    :data:`FLOAT_MAX_EXTENT_MM` (``extent``), and when the triangles cross more
    layers than :data:`FLOAT_MAX_PAIRS`, a cut or the cuts together have more points
    than :data:`FLOAT_MAX_CUT_CROSSINGS` or :data:`FLOAT_MAX_CROSSINGS`, the polygon
    operations read more points than :data:`FLOAT_MAX_POLYGON_WORK`, or the check
    runs longer than :data:`FLOAT_MAX_SECONDS` (``work``). The bed gaps read one
    number per part and the loose pieces one pass over a part's triangles.

    *Loose pieces* (#10166). A part's islands whose enclosed volume is under
    :data:`SPECK_MM3`, one line width square by one layer: less than the slicer can
    print as one dot. Only a part with more than one island is looked at.

    Measured on 2026-12-13 on a model of 741,040 triangles in four parts, 105 mm tall
    (the sculpt of #10166; one process on a WSL2 laptop under other load,
    ``time.perf_counter`` around :func:`floating_starts`): floating starts 18.8 s over
    525 layers.

Not covered yet (see #284): bridges, text height at the chosen detail, and any
mapping of a location back to ``.scad`` source lines.
"""

from __future__ import annotations

import itertools
import math
import time
import xml.etree.ElementTree as ET
import zipfile
import zlib
from collections.abc import Collection, Sequence
from pathlib import Path
from typing import IO, Any, Literal, NamedTuple

import manifold3d
import numpy as np
import numpy.typing as npt
import trimesh
from pydantic import BaseModel, Field

from scadbuddy.meshmodel.section import Section, layer_areas, measure
from scadbuddy.meshmodel.shared import WALL, JointSpec
from scadbuddy.render.bambu3mf import (
    CORE_NS,
    IDENTITY,
    MODEL_SETTINGS_NAME,
    PRODUCTION_NS,
    PROJECT_SETTINGS_NAME,
    ROOT_MODEL_NAME,
    laid_out_plates,
    parse_model,
    read_project_settings,
    signed_volume,
)
from scadbuddy.render.glb import BoundingBox
from scadbuddy.render.jobs import UNCOLOURED_WARNING
from scadbuddy.render.meshmatch import match_points
from scadbuddy.render.solids import SPLIT_FALLBACK
from scadbuddy.render.split import ColourPart, normalise_colour

#: Bumped whenever a measurement changes meaning, so a cached analysis written by
#: an older version is computed again rather than served. 3: weak joints (#2146).
#: 4: bed gaps, floating starts and loose pieces (#10166). 5: an edge where closed
#: surfaces only touch is no non-manifold edge (#10238). 6: the floating starts follow
#: the slicer's rule (#10239). 7: the floating starts come from each layer's exact
#: outline, and a start of one part alone beside another is a seam (#10250).
#: 8: seams are listed within a cap of their own, MAX_FLOATING_SEAMS (#10250).
#: 9: ``placed_offset``, where the file places the plate (#10230).
ANALYSIS_VERSION = 9

#: Overhang buckets, in degrees below horizontal.
OVERHANG_ANGLES = (45, 60, 75)
#: How far above the lowest vertex a face may sit and still count as on the bed.
BED_TOLERANCE_MM = 0.01
#: A face counts as facing straight down when its normal is within 1 degree of -Z.
_DOWN_COSINE = math.cos(math.radians(1.0))
#: Faces per part the wall estimate casts a ray from.
WALL_SAMPLES = 1024
#: Upper bound on ray x triangle pairs the wall estimate tests per part. A part with
#: more triangles than ``WALL_PAIR_BUDGET / WALL_SAMPLES`` casts fewer rays, down to
#: :data:`WALL_MIN_SAMPLES`, so the cost stops growing with the square of the mesh.
#: At the budget this is roughly two seconds of numpy on one core.
WALL_PAIR_BUDGET = 1 << 27
#: The fewest rays a part casts, however large it is.
WALL_MIN_SAMPLES = 64
#: Hits nearer than this are the ray's own face or a neighbour it touches.
_RAY_EPSILON = 1e-5
#: How far a support-test ray lifts off its own face before casting straight down,
#: comfortably above `_RAY_EPSILON` so a face resting flush (zero gap) on another
#: part still registers as a hit instead of being caught by the self-intersection
#: guard that distance is there for.
_SUPPORT_LIFT_MM = 1e-3
#: Upper bound on ray x triangle pairs the bounding-sphere pass holds at once.
_RAY_BATCH = 1 << 22
#: Located edges returned; the counts are always complete.
MAX_REPORTED_EDGES = 500
#: Weak joints (spec 2026-10-11 §9): the layer, the window either side, the ratio, and
#: the volume above that makes a narrow layer a joint that can snap.
WEAK_LAYER_MM = 0.2
WEAK_WINDOW_MM = 2.0
WEAK_RATIO = 0.25
WEAK_MIN_VOLUME_MM3 = 1000.0
#: The most layers a piece is cut into: a taller piece's layers are spread thinner.
MAX_WEAK_LAYERS = 2000
MAX_WEAK_JOINTS = 20
#: Pieces examined (the largest by volume) and sections measured, per analysis.
MAX_WEAK_PIECES = 64
MAX_WEAK_ATTEMPTS = 4 * MAX_WEAK_JOINTS
#: Two parts' islands are one piece where they share a vertex within this, mm.
TOUCH_MM = 1e-3
#: Every BBL process preset's layer height and line width, which it inherits from
#: ``fdm_process_common.json`` (``"layer_height": "0.2"``, ``"line_width": "0.42"``):
#: https://github.com/bambulab/BambuStudio/blob/v02.09.02.62/resources/profiles/BBL/process/fdm_process_common.json
LAYER_MM = 0.2
LINE_WIDTH_MM = 0.42
#: A piece under one line width square by one layer is a speck.
SPECK_MM3 = LINE_WIDTH_MM * LINE_WIDTH_MM * LAYER_MM
#: A part this little above the bed, or below z 0, is number noise, not a gap.
BED_GAP_MIN_MM = 1e-4
MAX_LOOSE_BOXES = 20
#: The radius by which Bambu Studio closes each part's level cut: what is nearer than
#: twice it is joined (``slice_closing_radius``, default 0.049, in
#: https://github.com/bambulab/BambuStudio/blob/v02.09.02.62/src/libslic3r/PrintConfig.cpp;
#: applied by ``make_expolygons`` in
#: https://github.com/bambulab/BambuStudio/blob/v02.09.02.62/src/libslic3r/TriangleMeshSlicer.cpp).
SLICE_CLOSING_MM = 0.049
#: The radius the floating check closes a cut by: less than the slicer's, so two
#: regions that the slicer joins only just are apart here, and a region that floats
#: when the model sits a hundredth of a millimetre higher is listed. Measured
#: 2026-12-13 on the sculpt of #10166: a 0.28 mm² lobe 0.09 mm from its layer's main
#: island joins it at a radius of 0.045 mm and not at 0.040 mm (Clipper2, mitred), and
#: the v02.09.02.62 CLI warned of it or not as the file's build item stood 0.01 mm
#: above the bed or on it.
FLOAT_CLOSING_MM = 0.039
#: How much wider than it is each part's cut is kept, so that two parts that touch
#: overlap and are one region when the parts are joined, whatever the simplifying
#: did to the outline they share (more than :data:`SLICE_RESOLUTION_MM`).
FLOAT_JOIN_MM = 0.003
#: The tolerance by which Bambu Studio simplifies each part's level cut
#: (``slice_volumes_inner`` in
#: https://github.com/bambulab/BambuStudio/blob/v02.09.02.62/src/libslic3r/PrintObjectSlice.cpp:
#: "0.0025mm is safe enough to simplify the data").
SLICE_RESOLUTION_MM = 0.0025
#: How far an island may be from the layers under it and still rest on them, in line
#: widths, and the side of the square, mm, from which the slicer names an island with
#: nothing under it a floating cantilever, not a floating region (``detect_overhangs`` in
#: https://github.com/bambulab/BambuStudio/blob/v02.09.02.62/src/libslic3r/Support/TreeSupport.cpp;
#: ``thresh_big_overhang`` in
#: https://github.com/bambulab/BambuStudio/blob/v02.09.02.62/src/libslic3r/Support/SupportParameters.hpp).
FLOAT_REACH = 0.1
FLOAT_BIG_MM = 10.0
#: How near another part's cut must be to a part's own island for the island to be
#: beside that part, mm.
FLOAT_BESIDE_MM = 0.05
#: The most layers the floating check reads.
FLOAT_MAX_LAYERS = 2000
#: The floating check's bounds against a hostile mesh (an imported model is untrusted).
#: The largest model extent the check reads, mm; a larger or non-finite one is skipped.
FLOAT_MAX_EXTENT_MM = 10_000.0
#: Triangle and layer pairs listed before the first cut; past it the check is skipped.
FLOAT_MAX_PAIRS = 16_000_000
#: The triangles one cut of one mesh may cross, and the points of every cut's outlines
#: together. Past either the check is skipped. The polygon work of a layer grows with
#: its outline's points.
FLOAT_MAX_CUT_CROSSINGS = 1_000_000
FLOAT_MAX_CROSSINGS = 12_000_000
#: The polygon work of the whole check: each offset, cut and join of outlines is
#: charged the points of the outlines it reads (:class:`_Work`). Past it the check is
#: skipped. Measured 2026-12-13 on the sculpt of #10166 (741,040 triangles, 525
#: layers; `_Work.spent` read after `floating_starts`): 10.3 million.
FLOAT_MAX_POLYGON_WORK = 60_000_000
#: The longest a check may run, seconds, or the checks of one file's repair together
#: (:func:`float_deadline`); past it the check is skipped. The
#: work bounds above depend on the mesh alone and end the check first on any mesh
#: measured; the clock is the last bound, for a machine too busy to keep to them
#: inside the time its caller has (`render/repair_child.py`).
FLOAT_MAX_SECONDS = 150.0
#: The small islands of one layer that are judged, of the parts together and then of
#: every part alone; a layer with more is cut short
#: (``floating_truncated``). The slicer stops looking for floating regions at a layer
#: with more than 100 overhang polygons (``detect_overhangs``, as above).
FLOAT_MAX_LAYER_ISLANDS = 2000
MAX_FLOATING_STARTS = 100
#: The most seams listed, beside the starts of the parts together.
MAX_FLOATING_SEAMS = 50
#: Bambu Studio's polygon offsets: mitred corners, cut off at three times the offset
#: (``DefaultJoinType``, ``DefaultMiterLimit`` in
#: https://github.com/bambulab/BambuStudio/blob/v02.09.02.62/src/libslic3r/ClipperUtils.hpp).
_MITER = manifold3d.JoinType.Miter
_MITER_LIMIT = 3.0

FloatArray = npt.NDArray[np.float64]
IntArray = npt.NDArray[np.int64]
Point = tuple[float, float, float]
PartSource = Literal["solid", "split"]
EdgeKind = Literal["open", "non_manifold"]


class MeshEdge(BaseModel):
    """One defective edge, located so the preview can draw it."""

    kind: EdgeKind
    #: 1-based extruder index of the part, as in ``OutputMeta.parts``.
    part: int
    colour: str
    start: Point
    end: Point
    #: How many triangles use the edge: 1 when open, 3 or more when non-manifold.
    faces: int


class PartGeometry(BaseModel):
    part: int
    name: str
    colour: str
    #: ``solid`` for a closed per-colour render; ``split`` when the render fell back
    #: to the preview's split mesh, whose seams are open by design.
    source: PartSource
    triangles: int
    #: ``None`` for a part with no triangles.
    bbox: BoundingBox | None
    edges_checked: bool
    open_edges: int | None = None
    non_manifold_edges: int | None = None
    #: Edges where closed surfaces of the part meet along a line: no defect.
    touching_edges: int | None = None
    #: Enclosed volume, only when the part is checked and closed.
    volume_mm3: float | None = None


class OverhangBucket(BaseModel):
    """Faces tipped at least ``min_angle_deg`` below horizontal (cumulative)."""

    min_angle_deg: int
    area_mm2: float
    faces: int
    #: Box around every face in the bucket, or ``None`` when it is empty.
    bbox: BoundingBox | None = None


class WallEstimate(BaseModel):
    thickness_mm: float
    part: int
    colour: str
    #: Centroid of the face the thinnest ray left from.
    at: Point
    #: Faces sampled across all parts.
    samples: int


class FeatureEstimate(BaseModel):
    #: Shortest side of the smallest island's bounding box.
    min_extent_mm: float
    part: int
    colour: str
    bbox: BoundingBox
    #: Islands found across all parts.
    islands: int


class JointSuggestion(BaseModel):
    """`split_at_plane`'s ``joint`` (meshmodel/edits.py `JointSpec`), sized to the section."""

    diameter: float
    depth: float
    clearance: float
    key: Literal["none", "flat", "hex"]
    peg_on: Literal["above", "below"]


class SplitSuggestion(BaseModel):
    """An `edit_scene` edit (spec 2026-10-11 §5): cut level through the section with a
    keyed peg on the narrower side and its socket in the wider. ``object`` is the mesh
    model's scene object the section is in, which `GET /outputs/{id}/geometry` names
    for a mesh model's render (`meshmodel/locate.py`); None otherwise. ``joint`` is None
    where no peg fits the section with two walls around its socket."""

    edit: Literal["split_at_plane"] = "split_at_plane"
    object: str | None = None
    point: Point
    normal: Point = (0.0, 0.0, 1.0)
    joint: JointSuggestion | None


class WeakJoint(BaseModel):
    """A level section much narrower than the piece just below or above it, with enough
    of the piece above it to snap it (spec 2026-10-11 §9)."""

    z: float
    area_mm2: float
    #: The larger of the sections `WEAK_WINDOW_MM` below and above.
    neighbour_area_mm2: float
    volume_above_mm3: float
    centroid: Point
    #: From the centroid to the section's nearest edge.
    room_mm: float
    #: The extruders of the parts the piece is made of.
    parts: list[int]
    #: The piece's box.
    bbox: BoundingBox
    suggestion: SplitSuggestion


FloatingSkip = Literal["open_part", "extent", "work"]
FloatingKind = Literal["floating", "seam"]


class BedGap(BaseModel):
    """A part that does not start at the bed (#10166)."""

    #: ``gap``: it starts above the bed by less than a layer, so a gap or another
    #: part's skin is under its first layer. ``below_bed``: it reaches below z 0 once
    #: the plate's build item has placed it.
    kind: Literal["gap", "below_bed"]
    part: int
    colour: str
    #: The part's lowest vertex, in model coordinates.
    low_z: float
    #: How far above the bed it starts (``gap``), or below z 0 it reaches (``below_bed``).
    distance_mm: float


class FloatingStart(BaseModel):
    """An island of a layer with nothing under it in the two layers below (#10166,
    #10239, #10250)."""

    #: ``floating``: an island of the parts together. ``seam``: an island of one part
    #: alone that touches another part in its layer; the parts together have no island
    #: there.
    kind: FloatingKind = "floating"
    #: For a ``seam``: the part it is of and the part it touches most, as
    #: :class:`PartGeometry` numbers them.
    part: int | None = None
    beside: int | None = None
    #: The bottom of its layer, in model coordinates, and that as a height over the bed.
    z: float
    height_mm: float
    centre: Point
    bbox: BoundingBox
    area_mm2: float


class LoosePieces(BaseModel):
    """A part's islands under :data:`SPECK_MM3` (#10166)."""

    part: int
    colour: str
    #: Every island of the part, and those that are specks.
    pieces: int
    loose: int
    loose_volume_mm3: float
    #: The largest speck's volume.
    largest_mm3: float
    #: A box per speck, smallest first, at most :data:`MAX_LOOSE_BOXES`.
    boxes: list[BoundingBox] = Field(default_factory=list)


class GeometryAnalysis(BaseModel):
    """What :func:`analyze_geometry` measured. See the module docstring for methods."""

    version: int = ANALYSIS_VERSION
    #: The plate measured, and how many the 3MF has. Each plate is measured on its
    #: own; see the module docstring.
    plate: int = 1
    plates: int = 1
    #: What takes this analysis's coordinates to where the file places the plate, the
    #: frame of the plate's preview GLB (#10230): the move its build items share. None
    #: when they turn, scale or move apart.
    placed_offset: tuple[float, float, float] | None = None
    parts: list[PartGeometry]
    bbox: BoundingBox
    #: Z of the build plate in model coordinates: the lowest vertex.
    bed_z: float
    height_mm: float
    bed_contact_area_mm2: float
    footprint: BoundingBox | None = None
    height_to_base_ratio: float | None = None
    overhangs: list[OverhangBucket]
    edges: list[MeshEdge] = Field(default_factory=list)
    #: True when there were more than :data:`MAX_REPORTED_EDGES` to locate.
    edges_truncated: bool = False
    thinnest_wall: WallEstimate | None = None
    smallest_feature: FeatureEstimate | None = None
    #: Where a piece is narrow enough to snap (spec 2026-10-11 §9), narrowest first.
    weak_joints: list[WeakJoint] = Field(default_factory=list)
    #: Parts that start just above the bed or reach below it (#10166), by part.
    bed_gaps: list[BedGap] = Field(default_factory=list)
    #: Where a layer starts in mid-air (#10166), lowest first, at most
    #: :data:`MAX_FLOATING_STARTS` and :data:`MAX_FLOATING_SEAMS` seams;
    #: ``floating_total`` counts every one found.
    floating_starts: list[FloatingStart] = Field(default_factory=list)
    floating_total: int = 0
    #: How many of ``floating_total`` are of kind ``seam``.
    floating_seams: int = 0
    #: False when the check was skipped; ``floating_skipped`` says why.
    floating_checked: bool = False
    #: Why the check was skipped: ``open_part`` (a split part, or one with an open
    #: edge), ``extent`` (a coordinate that is not finite, or a model larger than
    #: :data:`FLOAT_MAX_EXTENT_MM`), or ``work`` (the mesh needs more work than the
    #: check's bounds allow). None when it ran.
    floating_skipped: FloatingSkip | None = None
    #: True when the model has more layers than :data:`FLOAT_MAX_LAYERS`: the layers
    #: above that were not looked at.
    floating_truncated: bool = False
    #: Parts with specks (#10166), by part.
    loose_pieces: list[LoosePieces] = Field(default_factory=list)


def _box(low: FloatArray, high: FloatArray) -> BoundingBox:
    return BoundingBox(
        min=(float(low[0]), float(low[1]), float(low[2])),
        max=(float(high[0]), float(high[1]), float(high[2])),
        size=(float(high[0] - low[0]), float(high[1] - low[1]), float(high[2] - low[2])),
    )


def _point(value: FloatArray) -> Point:
    return (float(value[0]), float(value[1]), float(value[2]))


def split_colours(warnings: Sequence[str], colours: Sequence[str]) -> set[str]:
    """The colours whose 3MF part is the open split mesh rather than a closed solid.

    Read back from the render's warnings: uncoloured geometry skips the solid
    renders altogether, and a colour whose solid render failed says so by name.
    """
    if UNCOLOURED_WARNING in warnings:
        return set(colours)
    return {
        colour
        for colour in colours
        if any(w.startswith(f"{colour}:") and w.endswith(SPLIT_FALLBACK) for w in warnings)
    }


class NoSuchPlateError(LookupError):
    """The 3MF has no plate with the index asked for."""

    def __init__(self, plate: int, plates: int) -> None:
        super().__init__(f"there is no plate {plate}; the 3MF has {plates}")
        self.plate = plate
        self.plates = plates


class Unreadable3MFError(ValueError):
    """The 3MF cannot be read: not a zip, a corrupt entry, or malformed XML/JSON.

    One type for every way a file on disk can be damaged, so a caller maps them all
    the same way rather than letting ``ET.ParseError`` (a ``SyntaxError``) or a
    ``zlib.error`` escape as a server error.
    """


def parts_from_3mf(path: Path | IO[bytes], plate: int = 1) -> list[ColourPart]:
    """The parts on one plate of a ScadBuddy 3MF, object by object, each object's parts
    in extruder order; a colour on several objects is one part per object.

    Read from the ``3D/Objects/object_<n>.model`` files `bambu3mf.write_plates_3mf`
    wrote for that plate -- the meshes in model coordinates, without the build
    item's placement. Each part's ``material_index`` is its extruder, which on a
    later plate is not its position. Raises :class:`NoSuchPlateError` when there is
    no such plate and :class:`Unreadable3MFError` when the file is damaged.
    """
    return _plate_parts(path, plate)[0]


def _plate_parts(
    path: Path | IO[bytes], plate: int
) -> tuple[list[ColourPart], int, float | None, tuple[float, float, float] | None]:
    """The plate's parts, how many plates the 3MF has, the z its build item moves
    the model by (`_placed_z`) and the move of its build items (`_placed_offset`)."""
    try:
        return _read_parts(path, plate)
    except (zipfile.BadZipFile, ET.ParseError, zlib.error, EOFError, ValueError) as error:
        raise Unreadable3MFError(f"{type(error).__name__}: {error}") from error


def _component_transforms(archive: zipfile.ZipFile) -> dict[str, np.ndarray]:
    """Each object file the root places by a component transform other than the
    identity, and that transform as a 3x4 (rows: the 3MF's matrix, then its
    translation). The writer emits one only to mirror a mirrored painting back where it
    prints (`bambu3mf._mirror_plane`, #4015)."""
    root = parse_model(archive, ROOT_MODEL_NAME).root
    found: dict[str, np.ndarray] = {}
    for component in root.iter(f"{{{CORE_NS}}}component"):
        text = component.get("transform")
        path = (component.get(f"{{{PRODUCTION_NS}}}path") or "").lstrip("/")
        if not text or text == IDENTITY or not path:
            continue
        values = [float(value) for value in text.split()]
        if len(values) != 12 or not np.isfinite(values).all():
            raise ValueError(f"component transform {text!r} is not 12 finite numbers")
        found[path] = np.array(values).reshape(4, 3)
    return found


def _placed(
    vertices: np.ndarray, faces: np.ndarray, transform: np.ndarray
) -> tuple[np.ndarray, np.ndarray]:
    """``vertices`` through a 3MF ``transform`` (row vectors: ``p M + t``), and the
    faces turned to keep facing out when it mirrors."""
    moved = vertices @ transform[:3] + transform[3]
    mirrors = np.linalg.det(transform[:3]) < 0
    return moved, faces[:, ::-1] if mirrors else faces


def _placed_z(root: ET.Element, assembly_ids: Sequence[str]) -> float | None:
    """The z a plate's one build item moves its model by; None for a plate of several
    build items (each object has its own) or an item with no readable transform."""
    if len(assembly_ids) != 1:
        return None
    for item in root.iter(f"{{{CORE_NS}}}item"):
        if item.get("objectid") != assembly_ids[0]:
            continue
        values = (item.get("transform") or IDENTITY).split()
        try:
            z = float(values[11])
        except (IndexError, ValueError):
            return None
        return z if math.isfinite(z) else None
    return None


#: A 3MF transform's first nine values when it neither turns nor scales.
_NO_TURN = (1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0)


def _placed_offset(
    root: ET.Element, assembly_ids: Sequence[str]
) -> tuple[float, float, float] | None:
    """The move of a plate's build items, when each one only moves its object and all of
    them move it alike: what takes the analysis's coordinates to where the file places
    the plate (#10230). None for a turned or scaled item, items that move apart, or an
    item with no readable transform."""
    wanted = set(assembly_ids)
    if not wanted:
        return None
    found: tuple[float, float, float] | None = None
    for item in root.iter(f"{{{CORE_NS}}}item"):
        if item.get("objectid") not in wanted:
            continue
        try:
            values = [float(value) for value in (item.get("transform") or IDENTITY).split()]
        except ValueError:
            return None
        if len(values) != 12 or not all(math.isfinite(value) for value in values):
            return None
        if any(abs(a - b) > 1e-9 for a, b in zip(values[:9], _NO_TURN, strict=True)):
            return None
        move = (values[9], values[10], values[11])
        if found is not None and any(abs(a - b) > 1e-6 for a, b in zip(found, move, strict=True)):
            return None
        found = move
    return found


def _read_parts(
    path: Path | IO[bytes], plate: int
) -> tuple[list[ColourPart], int, float | None, tuple[float, float, float] | None]:
    parts: list[ColourPart] = []
    with zipfile.ZipFile(path) as archive:
        names = set(archive.namelist())
        laid_out = laid_out_plates(archive)
        chosen = next((each for each in laid_out if each.index == plate), None)
        if chosen is None:
            raise NoSuchPlateError(plate, len(laid_out))
        if len(laid_out) == 1:
            # Every object file, in number order: also the reading of a 3MF written
            # before plates were numbered.
            count = 0
            while f"3D/Objects/object_{count + 1}.model" in names:
                count += 1
            indices = list(range(1, count + 1))
        else:
            indices = [
                int(name.removeprefix("3D/Objects/object_").removesuffix(".model"))
                for name in chosen.object_files
            ]
        colours: list[str] = []
        if PROJECT_SETTINGS_NAME in names:
            settings = read_project_settings(archive)  # capped: untrusted (#6799)
            colours = [str(value) for value in settings.get("filament_colour") or []]
        # Object N is not always extruder N: a multi-plate file numbers its objects
        # across plates (spec §6.4), and a template plate split into objects (#6245)
        # holds one part per colour per object, so each part's extruder is read from
        # the part list rather than assumed.
        extruders: dict[int, int] = {}
        # Negative parts (an arranged library file's, #1863): cut out, never checked.
        negative: set[int] = set()
        if MODEL_SETTINGS_NAME in names:
            listing = ET.fromstring(archive.read(MODEL_SETTINGS_NAME))
            for part_node in listing.iter("part"):
                metadata = {m.get("key"): m.get("value") for m in part_node.findall("metadata")}
                part_id, extruder = part_node.get("id") or "", metadata.get("extruder") or ""
                if part_id.isdigit() and extruder.isdigit():
                    extruders[int(part_id)] = int(extruder)
                if part_id.isdigit() and part_node.get("subtype") == "negative_part":
                    negative.add(int(part_id))
        placed = _component_transforms(archive)
        for index in indices:
            if index in negative:
                continue
            name = f"3D/Objects/object_{index}.model"
            model = parse_model(archive, name)
            obj = model.root.find(f".//{{{CORE_NS}}}object")
            meshes = list(model.meshes.values())
            vertices = meshes[0].vertices if meshes else np.empty((0, 3))
            faces = meshes[0].faces if meshes else np.empty((0, 3), dtype=np.int64)
            if name in placed:
                vertices, faces = _placed(vertices, faces, placed[name])
            name = (obj.get("name") if obj is not None else None) or f"Color {index}"
            number = extruders.get(index, index)
            colour = normalise_colour(colours[number - 1] if 1 <= number <= len(colours) else None)
            parts.append(
                ColourPart(
                    material_index=number,
                    name=name,
                    colour=colour,
                    mesh=trimesh.Trimesh(vertices=vertices, faces=faces, process=False),
                )
            )
        placed_z: float | None = None
        offset: tuple[float, float, float] | None = None
        if chosen.assembly_ids:
            root = parse_model(archive, ROOT_MODEL_NAME).root
            placed_z = _placed_z(root, chosen.assembly_ids)
            offset = _placed_offset(root, chosen.assembly_ids)
    return parts, len(laid_out), placed_z, offset


def _welded(mesh: trimesh.Trimesh) -> tuple[FloatArray, IntArray]:
    """Vertices merged by exact coordinate, and the faces re-indexed onto them."""
    vertices = np.asarray(mesh.vertices, dtype=np.float64).reshape(-1, 3)
    faces = np.asarray(mesh.faces, dtype=np.int64).reshape(-1, 3)
    if len(vertices) == 0:
        return vertices, faces
    unique, inverse = np.unique(vertices, axis=0, return_inverse=True)
    return unique, inverse.reshape(-1)[faces]


def _own_faces(mesh: trimesh.Trimesh) -> IntArray:
    """``mesh``'s triangles by its own vertex indices, as :func:`_welded` orders them."""
    return np.asarray(mesh.faces, dtype=np.int64).reshape(-1, 3)


def _edge_rows(faces: IntArray) -> tuple[IntArray, IntArray, IntArray, IntArray]:
    """Every undirected edge once, the edge of each side of each triangle (the first
    sides of every triangle, then the second, then the third), how many triangles use
    each edge, and how many of them run along it from its lower vertex index to its
    higher one."""
    directed = np.concatenate([faces[:, [0, 1]], faces[:, [1, 2]], faces[:, [2, 0]]])
    forward = directed[:, 0] < directed[:, 1]
    directed.sort(axis=1)
    # One integer per edge, in the order the rows sort in. A unique of rows holds the
    # interpreter lock for its whole sort, two seconds on a sculpt, and no other thread of
    # the process runs, its event loop's included; a unique of integers does not (#6920).
    base = int(directed.max(initial=0)) + 1
    keys, inverse, counts = np.unique(
        directed[:, 0] * base + directed[:, 1], return_inverse=True, return_counts=True
    )
    unique = np.stack(np.divmod(keys, base), axis=1)
    ahead = np.bincount(inverse, weights=forward, minlength=len(unique))
    return unique, inverse, counts.astype(np.int64), ahead.astype(np.int64)


def _edge_uses(faces: IntArray) -> tuple[IntArray, IntArray, IntArray]:
    """Every undirected edge once, how many triangles use it, and how many of them run
    along it from its lower vertex index to its higher one."""
    unique, _, counts, ahead = _edge_rows(faces)
    return unique, counts, ahead


class EdgeKinds(NamedTuple):
    """The edges of a mesh whose vertices are merged by coordinate, by kind (the module
    docstring, "Edges")."""

    #: Each undirected edge once, as two vertex indices.
    edges: IntArray
    #: How many triangles use each edge.
    uses: IntArray
    #: Used by one triangle.
    open: npt.NDArray[np.bool_]
    #: Used by three or more triangles that do not pair up, or that the mesh's own
    #: vertex indices put on one edge: a defect.
    non_manifold: npt.NDArray[np.bool_]
    #: Used by four or more triangles, as many one way as the other, on edges that the
    #: mesh's own vertex indices keep apart: closed surfaces that meet along the edge.
    #: No defect.
    touching: npt.NDArray[np.bool_]


def edge_kinds(faces: IntArray, own: IntArray | None = None) -> EdgeKinds:
    """The edges of ``faces`` (vertex indices merged by coordinate) by kind: the one
    definition the analysis (SB1001, SB1002), the render's warning and the mesh repair
    share. ``own`` is the same triangles, in the same order, by the mesh's own vertex
    indices: an edge that those indices give three or more triangles is non-manifold
    whatever its triangles' directions, as a slicer that counts by index reports it.
    Without ``own`` the merged indices are taken as the mesh's own."""
    edges, rows, uses, ahead = _edge_rows(faces)
    many = uses > 2
    shared = np.zeros(len(edges), dtype=bool)
    _, own_rows, own_uses, _ = _edge_rows(faces if own is None else own)
    np.logical_or.at(shared, rows, own_uses[own_rows] > 2)
    touching = many & (2 * ahead == uses) & ~shared
    return EdgeKinds(edges, uses, uses == 1, many & ~touching, touching)


def _face_geometry(vertices: FloatArray, faces: IntArray) -> tuple[FloatArray, FloatArray]:
    """Unit normals (zero for degenerate faces) and areas."""
    corners = vertices[faces]
    cross = np.cross(corners[:, 1] - corners[:, 0], corners[:, 2] - corners[:, 0])
    length = np.linalg.norm(cross, axis=1)
    normals = np.zeros_like(cross)
    nonzero = length > 0
    normals[nonzero] = cross[nonzero] / length[nonzero, None]
    return normals, length / 2.0


def _nearest_hits(
    origins: FloatArray, directions: FloatArray, triangles: FloatArray, skip: IntArray
) -> FloatArray:
    """Distance along each ray to the nearest triangle, ``inf`` if none.

    ``skip[i]`` is the triangle ray ``i`` starts on, which it must not hit.

    Two passes, so a dense mesh stays affordable without a spatial index: every
    ray is first tested against every triangle's bounding sphere, which is two
    matrix products, and only the few pairs that pass go through the exact
    Moller-Trumbore test.
    """
    count = len(origins)
    best = np.full(count, np.inf)
    if count == 0 or len(triangles) == 0:
        return best
    centres = triangles.mean(axis=1)
    radii = np.linalg.norm(triangles - centres[:, None, :], axis=2).max(axis=1) * 1.001 + 1e-6
    radii_sq = radii * radii
    centre_sq = np.einsum("tk,tk->t", centres, centres)
    per_batch = max(1, _RAY_BATCH // len(triangles))
    for start in range(0, count, per_batch):
        stop = min(count, start + per_batch)
        o = origins[start:stop]
        d = directions[start:stop]
        # Where along the ray each centre projects, and its squared distance off it,
        # computed in place: these are the only arrays the size of rays x triangles.
        along = d @ centres.T
        along -= np.einsum("rk,rk->r", o, d)[:, None]
        off_sq = o @ centres.T
        off_sq *= -2.0
        off_sq += centre_sq[None, :]
        off_sq += np.einsum("rk,rk->r", o, o)[:, None]
        near = along >= -radii[None, :]
        np.square(along, out=along)
        off_sq -= along
        near &= off_sq <= radii_sq[None, :]
        rows, cols = np.nonzero(near)
        keep = cols != skip[start + rows]
        rows, cols = rows[keep], cols[keep]
        if len(rows) == 0:
            continue
        ray_o, ray_d = o[rows], d[rows]
        v0 = triangles[cols, 0]
        e1 = triangles[cols, 1] - v0
        e2 = triangles[cols, 2] - v0
        p = np.cross(ray_d, e2)
        det = np.einsum("nk,nk->n", p, e1)
        with np.errstate(divide="ignore", invalid="ignore"):
            inv = 1.0 / det
            s = ray_o - v0
            u = np.einsum("nk,nk->n", s, p) * inv
            q = np.cross(s, e1)
            v = np.einsum("nk,nk->n", ray_d, q) * inv
            t = np.einsum("nk,nk->n", q, e2) * inv
            hit = (
                (np.abs(det) > 1e-12)
                & (u >= -1e-9)
                & (v >= -1e-9)
                & (u + v <= 1 + 1e-9)
                & (t > _RAY_EPSILON)
            )
        np.minimum.at(best, start + rows[hit], t[hit])
    return best


def _supported_from_below(
    origins: FloatArray,
    own_triangles: FloatArray,
    own_skip: IntArray,
    others: Sequence[FloatArray],
) -> npt.NDArray[np.bool_]:
    """Whether each origin rests on some other geometry directly beneath it (#756).

    Casts a ray straight down from each origin, lifted :data:`_SUPPORT_LIFT_MM`
    first so a face resting flush (zero gap) on another surface -- a keychain's
    letters on its base, say -- still counts as a hit rather than the ray's own
    self-intersection guard swallowing it. A hit within :data:`BED_TOLERANCE_MM`
    of the original point counts as support.

    Tested against ``own_triangles`` (skipping each ray's own face via
    ``own_skip``, as the wall estimate does) and every mesh in ``others``. This
    reuses :func:`_nearest_hits`'s own two-pass (bounding sphere, then exact) ray
    test rather than new machinery, so it costs no more than that already-budgeted
    approach: a mesh too large to test within :data:`WALL_PAIR_BUDGET` is skipped,
    leaving those faces unsupported -- pushing them toward being reported as
    overhang, the upper bound this module already promises, never the other way.
    """
    if len(origins) == 0:
        return np.zeros(0, dtype=bool)
    lifted = origins.copy()
    lifted[:, 2] += _SUPPORT_LIFT_MM
    down = np.zeros_like(lifted)
    down[:, 2] = -1.0
    no_skip = np.full(len(origins), -1, dtype=np.int64)
    nearest = np.full(len(origins), np.inf)
    for triangles, skip in ((own_triangles, own_skip), *((other, no_skip) for other in others)):
        if len(triangles) == 0 or len(origins) * len(triangles) > WALL_PAIR_BUDGET:
            continue
        nearest = np.minimum(nearest, _nearest_hits(lifted, down, triangles, skip))
    return nearest <= _SUPPORT_LIFT_MM + BED_TOLERANCE_MM


def wall_samples(triangles: int) -> int:
    """How many rays the wall estimate casts on a part of ``triangles`` faces."""
    if triangles <= 0:
        return 0
    return max(WALL_MIN_SAMPLES, min(WALL_SAMPLES, WALL_PAIR_BUDGET // triangles))


def _islands(vertex_count: int, faces: IntArray) -> IntArray:
    """A component label per vertex: vertices joined by an edge share one, the lowest
    vertex index of their component.

    Each round hooks the higher of an edge's two labels onto the lower one and then
    follows every label to its end, so a chain of triangles is joined in a few rounds;
    a label that moves one edge per round needs a round per triangle of the chain."""
    labels = np.arange(vertex_count, dtype=np.int64)
    if len(faces) == 0:
        return labels
    a = np.concatenate([faces[:, 0], faces[:, 1], faces[:, 2]])
    b = np.concatenate([faces[:, 1], faces[:, 2], faces[:, 0]])
    while True:
        of_a, of_b = labels[a], labels[b]
        apart = of_a != of_b
        if not apart.any():
            return labels
        a, b, of_a, of_b = a[apart], b[apart], of_a[apart], of_b[apart]
        # A label is the index of a vertex of its own component, and that vertex's
        # label is itself, so the hook joins two components at their labels' entries.
        np.minimum.at(labels, np.maximum(of_a, of_b), np.minimum(of_a, of_b))
        while True:
            followed = labels[labels]
            if np.array_equal(followed, labels):
                break
            labels = followed


def _pieces(
    welded: Sequence[tuple[FloatArray, IntArray]],
) -> list[tuple[list[int], FloatArray, IntArray]]:
    """The pieces the parts print as: each part's islands, joined where islands of two
    parts share a vertex (parts whose boxes do not meet are not compared). Each is the
    indices of its parts, and its own vertices and faces, compacted. A part pair
    `match_points` refuses (too many distinct points in a cell) is not joined: its
    islands stay pieces of their own."""
    labels = [_islands(len(vertices), faces) for vertices, faces in welded]
    nodes: dict[tuple[int, int], int] = {}
    node_faces: list[IntArray] = []
    for part, ((_, faces), label) in enumerate(zip(welded, labels, strict=True)):
        if len(faces) == 0:
            continue
        of_face = label[faces[:, 0]]
        order = np.argsort(of_face, kind="stable")
        islands, starts = np.unique(of_face[order], return_index=True)
        for island, chunk in zip(islands.tolist(), np.split(order, starts[1:]), strict=True):
            nodes[(part, int(island))] = len(nodes)
            node_faces.append(faces[chunk])
    parent = list(range(len(nodes)))

    def root(node: int) -> int:
        while parent[node] != node:
            parent[node] = parent[parent[node]]
            node = parent[node]
        return node

    # Only parts whose boxes, grown by the tolerance, meet can share a point.
    boxes = [
        (vertices.min(axis=0) - TOUCH_MM, vertices.max(axis=0) + TOUCH_MM)
        if len(vertices)
        else None
        for vertices, _ in welded
    ]
    for i, j in itertools.combinations(range(len(welded)), 2):
        a, b = boxes[i], boxes[j]
        if a is None or b is None or (a[0] > b[1]).any() or (b[0] > a[1]).any():
            continue
        try:
            hit = match_points(welded[i][0], welded[j][0], TOUCH_MM)
        except ValueError:
            continue
        touching = np.flatnonzero(hit >= 0)
        pairs = set(
            zip(labels[i][hit[touching]].tolist(), labels[j][touching].tolist(), strict=True)
        )
        for a, b in pairs:
            if (i, a) in nodes and (j, b) in nodes:
                parent[root(nodes[(i, a)])] = root(nodes[(j, b)])
    groups: dict[int, list[tuple[int, int]]] = {}
    for node, at in nodes.items():
        groups.setdefault(root(at), []).append(node)
    pieces: list[tuple[list[int], FloatArray, IntArray]] = []
    for members in groups.values():
        piece_vertices: list[FloatArray] = []
        piece_faces: list[IntArray] = []
        offset = 0
        for part, island in members:
            used, compact = np.unique(node_faces[nodes[(part, island)]], return_inverse=True)
            piece_vertices.append(welded[part][0][used])
            piece_faces.append(compact.reshape(-1, 3) + offset)
            offset += len(used)
        pieces.append(
            (
                sorted({part for part, _ in members}),
                np.concatenate(piece_vertices),
                np.concatenate(piece_faces),
            )
        )
    return pieces


def _suggestion(
    section: Section, z: float, below: float, above: float, low: float, high: float
) -> SplitSuggestion:
    """A level cut through the section with `edit_scene`'s joint (meshmodel/edits.py):
    ``below`` and ``above`` are the largest sections on each side of it; the socket goes
    in the wider side (the peg on the other), no deeper than that side has room for. The diameter
    is the default (1.2 times the room) when it fits with two walls around it, else no
    joint."""
    spec = JointSpec()
    peg_on: Literal["above", "below"] = "above" if below >= above else "below"
    socket_side = (z - low) if peg_on == "above" else (high - z)
    diameter = round(1.2 * section.room, 2)
    fits = section.room >= diameter / 2 + spec.clearance + WALL
    joint = (
        JointSuggestion(
            diameter=diameter,
            depth=round(min(spec.depth, max(1.0, socket_side - 1.0)), 1),
            clearance=spec.clearance,
            key=spec.key,
            peg_on=peg_on,
        )
        if fits
        else None
    )
    return SplitSuggestion(point=_point(section.centroid), joint=joint)


def weak_joints(
    parts: Sequence[ColourPart],
    welded: Sequence[tuple[FloatArray, IntArray]],
    numbers: Sequence[int],
    split: Collection[str],
) -> list[WeakJoint]:
    """Each piece's weak joints (see the module docstring), the narrowest for its
    neighbours first, at most :data:`MAX_WEAK_JOINTS`. Parts whose mesh is the open
    split are left out: a section of an open mesh is not one. A piece under
    :data:`WEAK_MIN_VOLUME_MM3`, or too short to have a layer a window clear of both its
    ends, cannot hold a joint and is skipped; only layers with a full window of the piece
    below them are candidates; at most :data:`MAX_WEAK_PIECES` are
    examined, the largest first, and at most :data:`MAX_WEAK_ATTEMPTS` sections measured,
    weakest first. A weak layer whose section is several loops (a row of pegs, a ring)
    has its centroid outside the section and is dropped, like a cup's wall."""
    checked = [
        i
        for i, part in enumerate(parts)
        if part.colour not in split and not part.negative and len(welded[i][1])
    ]
    candidates = []
    for members, vertices, faces in _pieces([welded[i] for i in checked]):
        corners = vertices[faces]
        low, high = float(corners[:, :, 2].min()), float(corners[:, :, 2].max())
        if high - low < WEAK_WINDOW_MM + WEAK_LAYER_MM:
            continue
        volume = abs(signed_volume(vertices, faces))
        if volume >= WEAK_MIN_VOLUME_MM3:
            candidates.append((volume, members, vertices, faces, corners, low, high))
    candidates.sort(key=lambda c: c[0], reverse=True)

    found: list[WeakJoint] = []
    attempts = 0
    for _, members, vertices, faces, corners, low, high in candidates[:MAX_WEAK_PIECES]:
        if len(found) >= MAX_WEAK_JOINTS or attempts >= MAX_WEAK_ATTEMPTS:
            break
        layer = max(WEAK_LAYER_MM, (high - low) / MAX_WEAK_LAYERS)
        count = int((high - low) / layer)
        if count < 1:
            continue
        zs = low + layer * (np.arange(count) + 0.5)
        areas = layer_areas(vertices, faces, zs)
        window = max(1, round(WEAK_WINDOW_MM / layer))
        padded = np.concatenate([np.zeros(window), areas, np.zeros(window)])
        below, above = padded[:count], padded[2 * window : 2 * window + count]
        neighbour = np.maximum(below, above)
        volume_above = (areas[::-1].cumsum()[::-1] - areas) * layer
        # A layer needs a full window of the piece below it: nearer the bottom the
        # neighbour is only the section above, and a ball's first layer is "narrow".
        # (Near the top the volume above is what rules a tip out.)
        weak = np.flatnonzero(
            (areas > 0)
            & (areas < WEAK_RATIO * neighbour)
            & (volume_above >= WEAK_MIN_VOLUME_MM3)
            & (np.arange(count) >= window)
        )
        if len(weak) == 0:
            continue
        used = corners.reshape(-1, 3)
        box = _box(used.min(axis=0), used.max(axis=0))
        extruders = [numbers[checked[m]] for m in members]
        picks = []
        for run in np.split(weak, np.flatnonzero(np.diff(weak) * layer >= WEAK_WINDOW_MM) + 1):
            narrowest = float(areas[run].min())
            ties = run[areas[run] <= narrowest * (1 + 1e-6)]
            picks.append(int(ties[len(ties) // 2]))
        picks.sort(key=lambda at: areas[at] / neighbour[at])
        face_low, face_high = corners[:, :, 2].min(axis=1), corners[:, :, 2].max(axis=1)
        for at in picks:
            if len(found) >= MAX_WEAK_JOINTS or attempts >= MAX_WEAK_ATTEMPTS:
                break
            attempts += 1
            z = float(zs[at])
            straddling = faces[(face_low <= z) & (face_high >= z)]
            near = trimesh.Trimesh(vertices=vertices, faces=straddling, process=False)
            section = measure(near, (0.0, 0.0, z), (0.0, 0.0, 1.0))
            if section is None or not section.inside:
                continue
            found.append(
                WeakJoint(
                    z=z,
                    area_mm2=float(areas[at]),
                    neighbour_area_mm2=float(neighbour[at]),
                    volume_above_mm3=float(volume_above[at]),
                    centroid=_point(section.centroid),
                    room_mm=section.room,
                    parts=extruders,
                    bbox=box,
                    suggestion=_suggestion(
                        section,
                        z,
                        float(areas[:at].max(initial=0.0)),
                        float(areas[at + 1 :].max(initial=0.0)),
                        low,
                        high,
                    ),
                )
            )
    found.sort(key=lambda joint: joint.area_mm2 / joint.neighbour_area_mm2)
    return found[:MAX_WEAK_JOINTS]


def edge_defects(mesh: trimesh.Trimesh) -> tuple[int, int]:
    """``mesh``'s open and non-manifold edge counts, as the analysis counts them
    (vertices merged by coordinate; an edge where closed surfaces only touch, each
    with its own vertices, is neither; see the module docstring, "Edges")."""
    _, faces = _welded(mesh)
    if len(faces) == 0:
        return 0, 0
    kinds = edge_kinds(faces, _own_faces(mesh))
    return int(kinds.open.sum()), int(kinds.non_manifold.sum())


def bed_gaps(
    lows: Sequence[float | None],
    numbers: Sequence[int],
    colours: Sequence[str],
    bed_z: float,
    placed_z: float | None = None,
) -> list[BedGap]:
    """Each part that starts above the bed by less than a layer, and, with the build
    item's ``placed_z``, each that reaches below z 0 once placed. ``lows`` is each
    part's lowest vertex (None for a part with no triangles)."""
    found: list[BedGap] = []
    for low, number, colour in zip(lows, numbers, colours, strict=True):
        if low is None:
            continue
        if placed_z is not None and low + placed_z < -BED_GAP_MIN_MM:
            found.append(
                BedGap(
                    kind="below_bed",
                    part=number,
                    colour=colour,
                    low_z=low,
                    distance_mm=-(low + placed_z),
                )
            )
        gap = low - bed_z
        if BED_GAP_MIN_MM < gap < LAYER_MM - BED_GAP_MIN_MM:
            found.append(BedGap(kind="gap", part=number, colour=colour, low_z=low, distance_mm=gap))
    return found


def island_volumes(corners: FloatArray, island: IntArray, count: int) -> FloatArray:
    """The enclosed volume of each of ``count`` islands: ``corners`` is each triangle's
    three points and ``island`` its island. Each triangle's tetrahedron against the
    origin, as `bambu3mf.signed_volume` sums them for a whole mesh."""
    signed = np.einsum("ij,ij->i", corners[:, 0], np.cross(corners[:, 1], corners[:, 2])) / 6.0
    volumes: FloatArray = np.abs(np.bincount(island, weights=signed, minlength=count))
    return volumes


def _loose_pieces(
    vertices: FloatArray, faces: IntArray, labels: IntArray, number: int, colour: str
) -> LoosePieces | None:
    """The part's islands under :data:`SPECK_MM3`, from its island ``labels`` per
    vertex; None when it is one island or none is that small."""
    islands, compact = np.unique(labels[faces[:, 0]], return_inverse=True)
    if len(islands) < 2:
        return None
    corners = vertices[faces]
    volumes = island_volumes(corners, compact, len(islands))
    loose = np.flatnonzero(volumes < SPECK_MM3)
    if len(loose) == 0:
        return None
    order = loose[np.argsort(volumes[loose], kind="stable")]
    boxes: list[BoundingBox] = []
    for island in order[:MAX_LOOSE_BOXES]:
        points = corners[compact == island].reshape(-1, 3)
        boxes.append(_box(points.min(axis=0), points.max(axis=0)))
    return LoosePieces(
        part=number,
        colour=colour,
        pieces=len(islands),
        loose=len(loose),
        loose_volume_mm3=float(volumes[loose].sum()),
        largest_mm3=float(volumes[loose].max()),
        boxes=boxes,
    )


def floating_layer(z: float, bed_z: float) -> int:
    """The index of the layer whose bottom is at ``z`` (a :class:`FloatingStart`'s
    ``z``) over a bed at ``bed_z``."""
    return round((z - bed_z) / LAYER_MM)


class _FloatingBudgetError(Exception):
    """The floating check would pass one of its work bounds."""


class _FloatingOpenError(Exception):
    """A level cut of a mesh does not close: an edge the cut crosses has no triangle
    on its other side."""


class FloatingCheck(NamedTuple):
    """What :func:`floating_starts` found."""

    #: At most :data:`MAX_FLOATING_STARTS` of the parts together and
    #: :data:`MAX_FLOATING_SEAMS` seams, lowest first.
    starts: list[FloatingStart]
    #: Every start found, the ones past the cap included.
    total: int
    #: The layers ran out before the model did, or a layer had more small islands than
    #: :data:`FLOAT_MAX_LAYER_ISLANDS`.
    truncated: bool
    #: Why nothing was checked; None when the check ran.
    skipped: FloatingSkip | None = None
    #: Each listed start's outline, as closed rings (the outer ring anticlockwise, a
    #: hole clockwise), for a caller that cuts it out (`render/repair.py` `_defloat`).
    outlines: Sequence[list[FloatArray]] = ()
    #: How many of ``total`` are of kind ``seam``.
    seams: int = 0


def float_deadline() -> float:
    """When a floating check that starts now must have ended (``time.monotonic``). A
    caller that runs several checks for one file passes one deadline to each
    (:func:`floating_starts` ``ends``), so they share :data:`FLOAT_MAX_SECONDS`."""
    return time.monotonic() + FLOAT_MAX_SECONDS


class _Work:
    """What the floating check's polygon operations have cost: each one is charged the
    points of the shapes it reads before it runs (:meth:`charge`), so a mesh made to
    need many operations on large outlines ends the check at
    :data:`FLOAT_MAX_POLYGON_WORK`, or at :data:`FLOAT_MAX_SECONDS` on the clock,
    where the bounds on triangles and outline points alone would let it run on."""

    def __init__(self, ends: float | None = None) -> None:
        self.spent = 0
        self.ends = float_deadline() if ends is None else ends

    def charge(self, *shapes: Any) -> None:
        """Count one operation over ``shapes``. Raises :class:`_FloatingBudgetError`
        past either bound."""
        self.spent += 1 + sum(shape.num_vert() for shape in shapes)
        if self.spent > FLOAT_MAX_POLYGON_WORK or time.monotonic() > self.ends:
            raise _FloatingBudgetError


def _layer_loops(vertices: FloatArray, faces: IntArray, z: float) -> list[FloatArray]:
    """The level cut of a closed mesh at ``z`` as closed rings (n, 2), material on the
    left of each. ``faces`` are the triangles that may cross the plane.

    Each triangle the plane crosses has one edge that rises through it and one that
    falls through it; the triangle that follows it round the ring is the one whose
    falling edge is its rising edge. An edge where closed surfaces touch has two of
    each, paired in either order: the rings differ and what they enclose does not.
    Raises :class:`_FloatingOpenError` when a crossed edge has no such partner (the
    mesh is not closed there, or its triangles do not face one way)."""
    if len(faces) == 0:
        return []
    above = vertices[:, 2][faces] > z
    crossed = above.any(axis=1) & ~above.all(axis=1)
    faces, above = faces[crossed], above[crossed]
    count = len(faces)
    if count == 0:
        return []
    after = np.roll(above, -1, axis=1)
    rows = np.arange(count)
    # Edge j runs from corner j to the next one.
    rising = np.argmax(~above & after, axis=1)
    falling = np.argmax(above & ~after, axis=1)
    low, high = faces[rows, rising], faces[rows, (rising + 1) % 3]
    from_, to = faces[rows, falling], faces[rows, (falling + 1) % 3]
    width = len(vertices)
    rising_key = np.minimum(low, high) * width + np.maximum(low, high)
    falling_key = np.minimum(from_, to) * width + np.maximum(from_, to)
    rising_order = np.argsort(rising_key, kind="stable")
    falling_order = np.argsort(falling_key, kind="stable")
    if not np.array_equal(rising_key[rising_order], falling_key[falling_order]):
        raise _FloatingOpenError
    low_z, high_z = vertices[low, 2], vertices[high, 2]
    share = (z - low_z) / (high_z - low_z)
    points = vertices[low, :2] + (vertices[high, :2] - vertices[low, :2]) * share[:, None]
    following = np.empty(count, dtype=np.int64)
    following[rising_order] = falling_order
    step = following.tolist()
    seen = bytearray(count)
    loops: list[FloatArray] = []
    for first in range(count):
        if seen[first]:
            continue
        ring: list[int] = []
        at = first
        while not seen[at]:
            seen[at] = 1
            ring.append(at)
            at = step[at]
        if len(ring) >= 3:
            loops.append(points[ring])
    return loops


def _shape(loops: Sequence[FloatArray], work: _Work) -> Any:
    """One part's level cut as the slicer makes it of its rings (a
    ``manifold3d.CrossSection``): what the rings wind round, simplified, with its
    narrow gaps closed (:data:`FLOAT_CLOSING_MM`)."""
    if not loops:
        return manifold3d.CrossSection()
    section = manifold3d.CrossSection(list(loops))
    work.charge(section, section)
    section = section.simplify(SLICE_RESOLUTION_MM)
    if section.is_empty():
        return section
    work.charge(section)
    wide = section.offset(FLOAT_CLOSING_MM, _MITER, _MITER_LIMIT)
    work.charge(wide)
    return wide.offset(FLOAT_JOIN_MM - FLOAT_CLOSING_MM, _MITER, _MITER_LIMIT)


def _simplified_away(loops: Sequence[FloatArray], work: _Work) -> Any:
    """Where the slicer's simplifying moves the outline of one part's cut: what the
    cut has and its simplified outline has not, and the other way round."""
    section = manifold3d.CrossSection(list(loops))
    work.charge(section, section)
    simple = section.simplify(SLICE_RESOLUTION_MM)
    work.charge(section, simple, section, simple)
    return (section - simple) + (simple - section)


def _rings(section: Any) -> list[FloatArray]:
    return [np.asarray(ring, dtype=np.float64) for ring in section.to_polygons()]


def _centre(rings: Sequence[FloatArray]) -> tuple[float, float]:
    """The centre of area of a shape given as rings (holes wind the other way)."""
    area = 0.0
    x = 0.0
    y = 0.0
    for ring in rings:
        ahead = np.roll(ring, -1, axis=0)
        cross = ring[:, 0] * ahead[:, 1] - ahead[:, 0] * ring[:, 1]
        area += float(cross.sum())
        x += float(((ring[:, 0] + ahead[:, 0]) * cross).sum())
        y += float(((ring[:, 1] + ahead[:, 1]) * cross).sum())
    if abs(area) < 1e-12:
        points = np.concatenate(list(rings))
        return float(points[:, 0].mean()), float(points[:, 1].mean())
    return x / (3.0 * area), y / (3.0 * area)


def _tails(
    printable: Any, under: Sequence[Any], work: _Work, limit: int
) -> tuple[list[Any], bool, int]:
    """The pieces of ``printable`` that rest on neither of the printable layers
    ``under`` it (the nearer one last), by the slicer's rule for a sharp tail,
    whether there were more small pieces than ``limit`` (the rest were not judged),
    and how many small pieces were judged.
    A piece of :data:`FLOAT_BIG_MM` square or more is judged the same way, although
    the slicer names it otherwise."""
    limit = max(limit, 0)
    if printable.is_empty() or not under:
        return [], False, 0
    reach = FLOAT_REACH * LINE_WIDTH_MM
    small: list[Any] = []
    found: list[Any] = []
    work.charge(printable)
    for piece in printable.decompose():
        if piece.area() < FLOAT_BIG_MM * FLOAT_BIG_MM:
            small.append(piece)
            continue
        # Most large pieces lie on the layer under them: that is seen without growing
        # the piece first.
        work.charge(piece, under[-1])
        if not (piece ^ under[-1]).is_empty():
            continue
        work.charge(piece)
        wide = piece.offset(reach, _MITER, _MITER_LIMIT)
        for layer in reversed(under):
            work.charge(wide, layer)
            if not (wide ^ layer).is_empty():
                break
        else:
            found.append(piece)
    cut_short = len(small) > limit
    small = small[:limit]
    if not small:
        return found, cut_short, 0
    work.charge(*small)
    grown = [piece.offset(reach, _MITER, _MITER_LIMIT) for piece in small]
    work.charge(*grown)
    together = manifold3d.CrossSection.batch_boolean(grown, manifold3d.OpType.Add)
    # What of each layer under this one is near any small piece: each piece is then
    # compared with that, not with the whole layer.
    near = []
    for layer in under:
        work.charge(together, layer)
        near.append(together ^ layer)
    for piece, wide in zip(small, grown, strict=True):
        work.charge(wide, near[-1])
        if not (wide ^ near[-1]).is_empty():
            continue
        work.charge(piece)
        if piece.offset(-reach, _MITER, _MITER_LIMIT).is_empty():
            continue
        if len(near) == 2:
            work.charge(wide, near[0])
            if not (wide ^ near[0]).is_empty():
                continue
        found.append(piece)
    return found, cut_short, len(small)


def _whole_piece(piece: Any, shape: Any, printable: Any, work: _Work) -> Any:
    """``piece`` (a tail, cut from ``shape`` by what a line can print) with the rest of
    the piece of ``shape`` it lies in, when nothing else of that piece is printable:
    a region apart from the rest of its layer starts in mid-air as a whole, its narrow
    rim too. A tail that is a lobe of a larger region comes back as it is."""
    x0, y0, x1, y1 = piece.bounds()
    work.charge(shape)
    for body in shape.decompose():
        a0, b0, a1, b1 = body.bounds()
        if a1 < x0 or x1 < a0 or b1 < y0 or y1 < b0:
            continue
        work.charge(body, piece)
        if (body ^ piece).is_empty():
            continue
        work.charge(body, printable, piece)
        rest = (body ^ printable) - piece.offset(1e-6, _MITER, _MITER_LIMIT)
        return body if rest.area() < 1e-9 else piece
    return piece


def floating_starts(
    meshes: Sequence[tuple[FloatArray, IntArray]],
    low: FloatArray,
    high: FloatArray,
    *,
    only: Collection[int] | None = None,
    ends: float | None = None,
) -> FloatingCheck:
    """Where a layer of the closed ``meshes`` (vertices and faces each, one per part)
    starts in mid-air, between the model's ``low`` and ``high`` corners. See the module
    docstring. The meshes are untrusted: the layers and the work are each bounded, and
    a model past a bound is skipped, with the reason in :attr:`FloatingCheck.skipped`.

    ``only`` judges those layers alone (a layer's index is :func:`floating_layer` of a
    start's ``z``), each against the two layers below it: the same starts a whole
    check finds in those layers, for a caller that changed the meshes in a few layers
    and kept the corners (`render/repair.py` `_defloat`). ``total`` then counts those
    layers' starts. ``ends`` is when the check must have ended
    (:func:`float_deadline`), for a caller whose checks share one time."""
    extent = high - low
    if not (
        np.isfinite(low).all() and np.isfinite(high).all() and extent.max() <= FLOAT_MAX_EXTENT_MM
    ):
        return FloatingCheck([], 0, False, "extent")
    bed_z = float(low[2])
    layers = math.ceil((float(high[2]) - bed_z) / LAYER_MM - 1e-9)
    truncated = layers > FLOAT_MAX_LAYERS
    layers = min(layers, FLOAT_MAX_LAYERS)
    # Each mesh's triangles listed under every layer they may cross (one layer more on
    # each side than the heights say, so rounding drops none; `_layer_loops` decides).
    solids: list[tuple[FloatArray, IntArray, npt.NDArray[np.int32], IntArray]] = []
    pairs = 0
    for vertices, faces in meshes:
        if len(faces) == 0:
            solids.append((vertices, faces, np.zeros(0, np.int32), np.zeros(layers + 1, np.int64)))
            continue
        heights = (vertices[:, 2][faces] - bed_z) / LAYER_MM - 0.5
        first = np.clip(np.floor(heights.min(axis=1)), -1, layers + 1).astype(np.int64) - 1
        last = np.clip(np.ceil(heights.max(axis=1)), -1, layers + 1).astype(np.int64) + 1
        first, last = np.clip(first, 0, layers), np.clip(last, 0, layers)
        count = last - first
        pairs += int(count.sum())
        if pairs > FLOAT_MAX_PAIRS:
            return FloatingCheck([], 0, False, "work")
        triangle = np.repeat(np.arange(len(faces), dtype=np.int32), count)
        of_layer = np.repeat(first.astype(np.int32), count) + (
            np.arange(len(triangle), dtype=np.int32)
            - np.repeat((np.cumsum(count) - count).astype(np.int32), count)
        )
        order = np.argsort(of_layer, kind="stable")
        starts = np.searchsorted(of_layer[order], np.arange(layers + 1))
        solids.append((vertices, faces, triangle[order], starts))
    try:
        return _floating_layers(solids, bed_z, layers, truncated, only, ends)
    except _FloatingBudgetError:
        return FloatingCheck([], 0, False, "work")
    except _FloatingOpenError:
        return FloatingCheck([], 0, False, "open_part")


class _Cut(NamedTuple):
    """One layer as the check keeps it."""

    #: What a line can print of the parts together.
    printable: Any
    #: The parts together, and each part with a cut at this height: its index, its
    #: cut and the cut's rings.
    whole: Any
    parts: list[tuple[int, Any, list[FloatArray]]]
    #: What a line can print, before it is cut to the layer: the layer shrunk by half
    #: a line width and grown by a whole one.
    regrown: Any


def _floating_layers(
    solids: Sequence[tuple[FloatArray, IntArray, npt.NDArray[np.int32], IntArray]],
    bed_z: float,
    layers: int,
    truncated: bool,
    only: Collection[int] | None = None,
    ends: float | None = None,
) -> FloatingCheck:
    """:func:`floating_starts` over its listed triangles, layer by layer (the layers of
    ``only`` when given, each with the two layers below it cut first). Raises
    :class:`_FloatingBudgetError` past :data:`FLOAT_MAX_CUT_CROSSINGS` in one cut or
    :data:`FLOAT_MAX_CROSSINGS` in all, and :class:`_FloatingOpenError` for a mesh
    whose cut does not close."""
    crossings = 0
    work = _Work(ends)
    empty = manifold3d.CrossSection()

    def cut(index: int) -> _Cut:
        nonlocal crossings
        z = bed_z + (index + 0.5) * LAYER_MM
        parts: list[tuple[int, Any, list[FloatArray]]] = []
        for number, (vertices, faces, listed, starts) in enumerate(solids):
            crossed = listed[starts[index] : starts[index + 1]]
            if len(crossed) == 0:
                continue
            if len(crossed) > FLOAT_MAX_CUT_CROSSINGS:
                raise _FloatingBudgetError
            loops = _layer_loops(vertices, faces[crossed], z)
            crossings += sum(len(loop) for loop in loops)
            if crossings > FLOAT_MAX_CROSSINGS:
                raise _FloatingBudgetError
            shape = _shape(loops, work)
            if not shape.is_empty():
                parts.append((number, shape, loops))
        if not parts:
            return _Cut(empty, empty, [], empty)
        whole = parts[0][1]
        if len(parts) > 1:
            shapes = [shape for _, shape, _ in parts]
            work.charge(*shapes)
            whole = manifold3d.CrossSection.batch_boolean(shapes, manifold3d.OpType.Add)
        work.charge(whole)
        core = whole.offset(-LINE_WIDTH_MM / 2, _MITER, _MITER_LIMIT)
        work.charge(core)
        regrown = core.offset(LINE_WIDTH_MM, _MITER, _MITER_LIMIT)
        work.charge(whole, regrown)
        return _Cut(whole ^ regrown, whole, parts, regrown)

    found: list[FloatingStart] = []
    outlines: list[list[FloatArray]] = []
    total = 0
    seams = 0
    # The layers cut last, as a line can print them: a layer is judged against the two
    # under it.
    kept: dict[int, Any] = {}

    def printable(index: int) -> Any:
        if index not in kept:
            kept[index] = cut(index).printable
        return kept[index]

    listed: dict[FloatingKind, int] = {"floating": 0, "seam": 0}

    def add(
        kind: FloatingKind, index: int, outline: Any, part: int | None, beside: int | None
    ) -> None:
        # Each kind has its own room, so neither finding is left with no place.
        if listed[kind] >= (MAX_FLOATING_SEAMS if kind == "seam" else MAX_FLOATING_STARTS):
            return
        listed[kind] += 1
        rings = _rings(outline)
        x0, y0, x1, y1 = outline.bounds()
        x, y = _centre(rings)
        bottom = bed_z + index * LAYER_MM
        found.append(
            FloatingStart(
                kind=kind,
                part=part,
                beside=beside,
                z=bottom,
                height_mm=index * LAYER_MM,
                centre=(x, y, bottom + LAYER_MM / 2),
                bbox=_box(np.array([x0, y0, bottom]), np.array([x1, y1, bottom + LAYER_MM])),
                area_mm2=float(outline.area()),
            )
        )
        outlines.append(rings)

    judged = range(layers) if only is None else sorted({i for i in only if 0 <= i < layers})
    for index in judged:
        for old in [layer for layer in kept if layer < index - 2]:
            del kept[old]
        if index == 0:
            # The first layer rests on the bed.
            continue
        # Lowest first, so a whole check cuts each layer once and in order.
        under = [printable(lower) for lower in (index - 2, index - 1) if lower >= 0]
        layer = cut(index)
        kept[index] = layer.printable
        tails, cut_short, judged_here = _tails(
            layer.printable, under, work, FLOAT_MAX_LAYER_ISLANDS
        )
        truncated = truncated or cut_short
        total += len(tails)
        for tail in tails:
            add(
                "floating",
                index,
                _whole_piece(tail, layer.whole, layer.printable, work),
                None,
                None,
            )
        if len(layer.parts) < 2:
            continue
        # Each part on its own. The slicer cuts each part by itself and simplifies its
        # outline before it joins the parts, so two parts that touch along an outline
        # with detail finer than that can stay apart: a part's own piece with nothing
        # under it is then an island there, although it is part of a supported region
        # here. Parts that touch along flat faces or coarse facets stay joined.
        floating = (
            manifold3d.CrossSection.batch_boolean(tails, manifold3d.OpType.Add) if tails else None
        )
        if tails:
            work.charge(*tails)
        moved: dict[int, Any] = {}
        # The islands judged in this layer, every part's together.
        room = FLOAT_MAX_LAYER_ISLANDS - judged_here
        loops_of = {number: loops for number, _, loops in layer.parts}

        for number, shape, _ in layer.parts:
            work.charge(shape, layer.regrown)
            own = shape ^ layer.regrown
            more, cut_short, judged_own = _tails(own, under, work, room)
            truncated = truncated or cut_short
            room -= judged_own
            for tail in more:
                if floating is not None:
                    work.charge(tail, floating)
                    if not (tail ^ floating).is_empty():
                        continue
                outline = _whole_piece(tail, shape, own, work)
                work.charge(outline)
                near = outline.offset(FLOAT_BESIDE_MM, _MITER, _MITER_LIMIT)
                touched = []
                for other_number, other, _ in layer.parts:
                    if other_number != number:
                        work.charge(near, other)
                        touched.append((float((near ^ other).area()), -other_number))
                most = max(touched, default=(0.0, 0))
                if most[0] <= 0.0:
                    # It touches no other part: what the parts together did not call
                    # a start is none on its own either.
                    continue
                for each in (number, -most[1]):
                    if each not in moved:
                        moved[each] = _simplified_away(loops_of[each], work)
                work.charge(near, moved[number], near, moved[-most[1]])
                if (near ^ moved[number]).is_empty() and (near ^ moved[-most[1]]).is_empty():
                    continue
                total += 1
                seams += 1
                add("seam", index, outline, number, -most[1])
    return FloatingCheck(found, total, truncated, None, outlines, seams)


def analyze_geometry(
    parts: Sequence[ColourPart],
    *,
    split: Collection[str] = (),
    extruders: Sequence[int] | None = None,
    placed_z: float | None = None,
) -> GeometryAnalysis:
    """Measure ``parts`` (one mesh per part; ``extruders`` gives each part's extruder).

    ``split`` names the colours whose mesh is the preview split rather than a closed
    solid; their edges are not checked. ``extruders`` numbers the parts when they
    are not extruders 1, 2, ... in order, as on a later plate. ``placed_z`` is the z
    the plate's build item moves the model by, when one item places every part. See
    the module docstring for each method.
    """
    if extruders is not None and len(extruders) != len(parts):
        raise ValueError("one extruder per part")
    if not parts:
        raise ValueError("there is no geometry to analyse")

    welded = [_welded(part.mesh) for part in parts]
    populated = [vertices for vertices, _ in welded if len(vertices)]
    if not populated:
        raise ValueError("there is no geometry to analyse")
    everything = np.concatenate(populated)
    low, high = everything.min(axis=0), everything.max(axis=0)
    bed_z = float(low[2])
    # Every part's own triangle corners, for the cross-part support test below --
    # built once, up front, so a part can be tested against a part processed
    # earlier or later in the main loop.
    support_corners = [
        vertices[faces] if len(faces) else np.zeros((0, 3, 3)) for vertices, faces in welded
    ]

    part_results: list[PartGeometry] = []
    edges: list[MeshEdge] = []
    total_edges = 0
    contact_area = 0.0
    contact_low = np.full(3, np.inf)
    contact_high = np.full(3, -np.inf)
    bucket_area = dict.fromkeys(OVERHANG_ANGLES, 0.0)
    bucket_faces = dict.fromkeys(OVERHANG_ANGLES, 0)
    bucket_low = {angle: np.full(3, np.inf) for angle in OVERHANG_ANGLES}
    bucket_high = {angle: np.full(3, -np.inf) for angle in OVERHANG_ANGLES}
    wall: WallEstimate | None = None
    samples = 0
    feature: FeatureEstimate | None = None
    islands = 0
    loose: list[LoosePieces] = []

    numbers = list(extruders) if extruders is not None else range(1, len(parts) + 1)
    for part_index, (number, part, (vertices, faces)) in enumerate(
        zip(numbers, parts, welded, strict=True)
    ):
        source: PartSource = "split" if part.colour in split else "solid"
        if len(faces) == 0:
            # Still one entry per extruder, so `parts` lines up with the output's
            # colours; there is nothing to check or measure on it.
            part_results.append(
                PartGeometry(
                    part=number,
                    name=part.name,
                    colour=part.colour,
                    source=source,
                    triangles=0,
                    bbox=None,
                    edges_checked=False,
                )
            )
            continue
        normals, areas = _face_geometry(vertices, faces)
        corners = vertices[faces]

        # Edges.
        result = PartGeometry(
            part=number,
            name=part.name,
            colour=part.colour,
            source=source,
            triangles=len(faces),
            bbox=_box(vertices.min(axis=0), vertices.max(axis=0)),
            edges_checked=source == "solid",
        )
        if source == "solid":
            kinds = edge_kinds(faces, _own_faces(part.mesh))
            unique_edges, counts = kinds.edges, kinds.uses
            open_mask, bad_mask = kinds.open, kinds.non_manifold
            result.open_edges = int(open_mask.sum())
            result.non_manifold_edges = int(bad_mask.sum())
            result.touching_edges = int(kinds.touching.sum())
            if result.open_edges == 0 and result.non_manifold_edges == 0:
                result.volume_mm3 = abs(signed_volume(vertices, faces))
            checks: tuple[tuple[npt.NDArray[np.bool_], EdgeKind], ...] = (
                (open_mask, "open"),
                (bad_mask, "non_manifold"),
            )
            for mask, kind in checks:
                located = unique_edges[mask]
                total_edges += len(located)
                room = MAX_REPORTED_EDGES - len(edges)
                for (first, second), uses in zip(
                    located[: max(room, 0)], counts[mask][: max(room, 0)], strict=True
                ):
                    edges.append(
                        MeshEdge(
                            kind=kind,
                            part=number,
                            colour=part.colour,
                            start=_point(vertices[first]),
                            end=_point(vertices[second]),
                            faces=int(uses),
                        )
                    )
        part_results.append(result)

        # Bed contact and overhangs.
        on_bed = (corners[:, :, 2] <= bed_z + BED_TOLERANCE_MM).all(axis=1)
        contact = on_bed & (normals[:, 2] <= -_DOWN_COSINE)
        if contact.any():
            contact_area += float(areas[contact].sum())
            points = corners[contact].reshape(-1, 3)
            contact_low = np.minimum(contact_low, points.min(axis=0))
            contact_high = np.maximum(contact_high, points.max(axis=0))
        angle = np.degrees(np.arcsin(np.clip(-normals[:, 2], -1.0, 1.0)))
        # A face resting on another part -- or its own mesh -- directly below it is
        # supported, not overhang (#756): the keychain's letters sit on its base
        # this way. Only test the faces the loosest bucket would otherwise pick
        # up, since that set covers every bucket's candidates.
        candidates = np.flatnonzero((angle >= OVERHANG_ANGLES[0] - 1e-9) & (areas > 0) & ~on_bed)
        supported = np.zeros(len(corners), dtype=bool)
        if len(candidates):
            others = [support_corners[j] for j in range(len(parts)) if j != part_index]
            supported[candidates] = _supported_from_below(
                corners[candidates].mean(axis=1), corners, candidates, others
            )
        for threshold in OVERHANG_ANGLES:
            selected = (angle >= threshold - 1e-9) & ~on_bed & ~supported & (areas > 0)
            if selected.any():
                bucket_area[threshold] += float(areas[selected].sum())
                bucket_faces[threshold] += int(selected.sum())
                points = corners[selected].reshape(-1, 3)
                bucket_low[threshold] = np.minimum(bucket_low[threshold], points.min(axis=0))
                bucket_high[threshold] = np.maximum(bucket_high[threshold], points.max(axis=0))

        # Thinnest wall.
        candidates = np.flatnonzero(areas > 0)
        rays = wall_samples(len(faces))
        if len(candidates) > rays:
            candidates = candidates[
                np.linspace(0, len(candidates) - 1, rays).round().astype(np.int64)
            ]
        if len(candidates):
            origins = corners[candidates].mean(axis=1)
            distances = _nearest_hits(origins, -normals[candidates], corners, candidates)
            samples += len(candidates)
            finite = np.isfinite(distances)
            if finite.any():
                best = int(np.argmin(np.where(finite, distances, np.inf)))
                thickness = float(distances[best])
                if wall is None or thickness < wall.thickness_mm:
                    wall = WallEstimate(
                        thickness_mm=thickness,
                        part=number,
                        colour=part.colour,
                        at=_point(origins[best]),
                        samples=0,
                    )

        # Smallest island.
        labels = _islands(len(vertices), faces)
        used = np.unique(faces)
        order = np.argsort(labels[used], kind="stable")
        sorted_labels = labels[used][order]
        points = vertices[used][order]
        starts = np.flatnonzero(np.r_[True, sorted_labels[1:] != sorted_labels[:-1]])
        island_lows = np.minimum.reduceat(points, starts, axis=0)
        island_highs = np.maximum.reduceat(points, starts, axis=0)
        extents = (island_highs - island_lows).min(axis=1)
        islands += len(starts)
        if source == "solid" and len(starts) > 1:
            specks = _loose_pieces(vertices, faces, labels, number, part.colour)
            if specks is not None:
                loose.append(specks)
        smallest = int(np.argmin(extents))
        if feature is None or float(extents[smallest]) < feature.min_extent_mm:
            feature = FeatureEstimate(
                min_extent_mm=float(extents[smallest]),
                part=number,
                colour=part.colour,
                bbox=_box(island_lows[smallest], island_highs[smallest]),
                islands=0,
            )

    joints = weak_joints(parts, welded, list(numbers), split)
    gaps = bed_gaps(
        [float(vertices[:, 2].min()) if len(faces) else None for vertices, faces in welded],
        list(numbers),
        [part.colour for part in parts],
        bed_z,
        placed_z,
    )
    # A cut of an open mesh has no inside, so the floating check needs closed parts.
    closed = all(
        result.triangles == 0 or (result.edges_checked and result.open_edges == 0)
        for result in part_results
    )
    floating = (
        floating_starts(welded, low, high) if closed else FloatingCheck([], 0, False, "open_part")
    )
    # A seam names its parts by their place in the list; the analysis by their numbers.
    number_of = list(numbers)
    floating_found = [
        start
        if start.part is None
        else start.model_copy(
            update={
                "part": number_of[start.part],
                "beside": None if start.beside is None else number_of[start.beside],
            }
        )
        for start in floating.starts
    ]

    footprint: BoundingBox | None = None
    ratio: float | None = None
    height = float(high[2] - low[2])
    if contact_area > 0:
        footprint = _box(contact_low, contact_high)
        base = min(footprint.size[0], footprint.size[1])
        ratio = height / base if base > 0 else None

    if wall is not None:
        wall.samples = samples
    if feature is not None:
        feature.islands = islands

    return GeometryAnalysis(
        parts=part_results,
        bbox=_box(low, high),
        bed_z=bed_z,
        height_mm=height,
        bed_contact_area_mm2=contact_area,
        footprint=footprint,
        height_to_base_ratio=ratio,
        overhangs=[
            OverhangBucket(
                min_angle_deg=threshold,
                area_mm2=bucket_area[threshold],
                faces=bucket_faces[threshold],
                bbox=(
                    _box(bucket_low[threshold], bucket_high[threshold])
                    if bucket_faces[threshold]
                    else None
                ),
            )
            for threshold in OVERHANG_ANGLES
        ],
        edges=edges,
        edges_truncated=total_edges > len(edges),
        thinnest_wall=wall,
        smallest_feature=feature,
        weak_joints=joints,
        bed_gaps=gaps,
        floating_starts=floating_found,
        floating_total=floating.total,
        floating_seams=floating.seams,
        floating_checked=floating.skipped is None,
        floating_skipped=floating.skipped,
        floating_truncated=floating.truncated,
        loose_pieces=loose,
    )


def analyze_3mf(
    path: Path | IO[bytes], *, warnings: Sequence[str] = (), plate: int = 1
) -> GeometryAnalysis:
    """:func:`analyze_geometry` over one plate of a ScadBuddy 3MF, with the render's
    warnings saying which parts are split fallbacks."""
    parts, plates, placed_z, offset = _plate_parts(path, plate)
    analysis = analyze_geometry(
        parts,
        split=split_colours(warnings, [part.colour for part in parts]),
        extruders=[part.material_index for part in parts],
        placed_z=placed_z,
    )
    return analysis.model_copy(update={"plate": plate, "plates": plates, "placed_offset": offset})
