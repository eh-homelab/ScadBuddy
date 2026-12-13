"""Mesh repair before a slice (#10166): the "Repair the mesh" print choice.

:func:`repair_3mf` takes a 3MF that ScadBuddy laid out and returns it with each
object's parts repaired, and a :class:`RepairReport` of what it changed. Every part it
rewrites is a closed solid: the work is done with Manifold
(https://github.com/elalish/manifold, the Python package ``manifold3d``), whose
booleans keep a solid closed, and a part that Manifold cannot read as a solid is left
as it is and reported (``not_closed``).

Closed has one definition, the analysis's
(:func:`~scadbuddy.render.geometry.edge_kinds`, the module docstring of
:mod:`~scadbuddy.render.geometry`, "Edges"): with the vertices merged by coordinate
no edge is open or non-manifold, and an edge where closed surfaces only touch is
neither. A part the repair writes also pairs every edge's two triangles by its own
vertex indices, which is how Bambu Studio counts a loaded file's edges, so a part
that is closed only once its vertices are merged is written again with shared
indices (#10238).

The steps, per object (one build item: the parts that print together):

1. **Clean.** Each part's triangles with a repeated corner are dropped and Manifold
   builds the solid (:func:`_solid`: from the part's own vertex indices, else with
   its vertices merged).
2. **Specks.** A part's islands smaller than
   :data:`~scadbuddy.render.geometry.SPECK_MM3` are dropped (SB1006's specks, and a
   closed void that small inside the part).
3. **Merge.** A part's pieces that overlap or share a face (shells stacked face to
   face, as `render/solids.py` can leave them) are united into one solid, so no face
   is left inside the part. Pieces that meet only along an edge or at a point have no
   volume in common to join them: they stay separate solids that touch, and so do the
   separate solids of one colour (a model's two eyes). The union also removes a
   surface with no thickness, so a piece whose bodies only such a surface joined
   comes out as one piece per body; the report counts that apart
   (``pieces_separated``, :func:`_merged`).
4. **Bed.** When a part starts less than one layer above the object's lowest point
   (SB1004's gap), every part is cut at the highest such start, so each of those parts
   rests on the bed. The send places the object again by its new lowest point
   (``bambu3mf.replate_3mf``). Less than :data:`~scadbuddy.render.geometry.LAYER_MM` is
   removed. An object with a part that lies wholly under that cut is not cut: the cut
   would remove the part. An object that was cut and has a part whose repaired mesh
   cannot be written as a closed solid is left whole, as found: that part would keep
   its own bottom, under the others' new one.
5. **Floating starts.** :func:`~scadbuddy.render.geometry.floating_starts` finds the
   layer islands with nothing under them (SB1005), by the slicer's rule for its
   "floating regions" warning on each layer's exact outline (the module docstring of
   :mod:`~scadbuddy.render.geometry`, "Floating starts"). Each one smaller than
   :data:`FLOAT_REMOVE_MM2` is taken out, one layer high and
   :data:`FLOAT_CUT_GROW_MM` wider than its outline (:func:`_prism`): an island of the
   parts together is cut out of every part, and an island of one part alone that
   touches another part (a seam) becomes that other part's for the layer (the
   material inside the cutter, none of the air round it), so the slicer cuts the two
   as one. The check runs again, at most :data:`FLOAT_ROUNDS`
   times and within :data:`FLOAT_BUDGET_TRIANGLES`, until none is left. The step
   changes at most :data:`FLOAT_CHANGE_MM3` of an object, cut out and moved together.
   A larger island is a feature that needs supports: it is left and counted
   (``floating_left``; a seam in ``seams_left`` too), and the report says so. A small
   one that the rounds, the budget or the bound left is counted apart
   (``floating_uncut``), with its own words, and so is one the check counted and
   did not list (``floating_unsized``). The report gives the volume cut out and the
   volume moved.
6. **Specks again**, for the pieces step 5 cut loose, and for a piece that the cuts
   or the writer's rounding left with less volume than a speck although it touches
   the part along an edge (:func:`_without_slivers`).

A part with painting, a part that prints nothing (a negative part), a part its object
places by a transform, and an object file that two objects share are left as they are.
A file ScadBuddy did not lay out (``bambu3mf.layout_of``) is returned unchanged.

The repair of a file depends on the file alone (but for the floating check's last
bound, a clock that ends a check no work bound ended:
:data:`~scadbuddy.render.geometry.FLOAT_MAX_SECONDS`), so the print
check's report (``bambuddy/print_run.py`` ``check_repair``), the prime-tower check's
layout and the send's copy (``send._laid_out_for``) agree in every process. In one
process they share one run (:func:`repaired_3mf`).

Where it runs (#10190). The repair of a large mesh needs more memory than the print
worker has, and a busy API pod has little to spare (the numbers are below). So a process
on a deployment runs none itself: :func:`repaired` sends the file where the process's
repairer says (:func:`use_repairer`). The API's is ``slicing/mesh_repair.py``
``MeshRepairs``: a Standalone Activity on the render worker
(``workflows/mesh_repair.py``), which runs :func:`repair_3mf` in a child process
(``render/repair_child.py``), with the repaired file kept in the blob store by the
file's sha256 and :data:`REPAIR_VERSION`, for every API replica and the print worker.
The print worker's is the API's route (``crud/print.py`` ``RemoteMeshRepairs``), and
that process keeps no repaired file of its own (:func:`use_repairer` ``keep``, #10237):
each send reads the kept file through the route. A
repairer that cannot run the repair raises :class:`RepairUnavailableError`. With
no blob store (a one-process run, most tests) the repair runs in the caller's process,
in a thread.

The file can be an imported, untrusted model: the parse is capped at
:data:`MAX_TRIANGLES` triangles for the whole file, and the floating check has its own
bounds (see :mod:`~scadbuddy.render.geometry`).

Measured 2026-12-13 on the 741,040-triangle, four-part sculpt of #10166 (WSL2, Xeon
E5-2650 v4 under other load, a Python process that runs only the repair;
``time.perf_counter`` around :func:`repair_3mf`, ``ru_maxrss`` for the peak, two runs):
35.0 s and 34.8 s, and peaks of 712 MiB and 685 MiB resident; with the floating check
on a grid of 0.1 mm cells (#10239) it took 30.3 s and 669 MiB in the same hour. It
removed 645 loose pieces and 48 zero-area triangles, trimmed 0.010 mm at the bed and
cut out 3 floating starts (0.26 mm\u00b3). On the four-part model of #10239: 6.5 s and
186 MiB, and 6 seams (0.19 mm\u00b3) given to the part beside them. A second repair of
each file wrote the same bytes. For each file,
the check of the repaired file found no floating start, and the v02.09.02.62 CLI
(H2C 0.4 nozzle, "0.20mm Standard @BBL H2C", supports off), with the build item on
the bed as the send places it, gave no floating-regions warning, where it gave one
for the file as found.
"""

from __future__ import annotations

import asyncio
import hashlib
import io
import logging
import threading
import zipfile
from collections import Counter, OrderedDict
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass
from datetime import datetime
from typing import Annotated, Literal
from xml.etree import ElementTree as ET

import manifold3d
import numpy as np
import numpy.typing as npt
import trimesh
from pydantic import BaseModel, ConfigDict, Field, ValidationError, computed_field

from scadbuddy.render.bambu3mf import (
    CORE_NS,
    IDENTITY,
    MODEL_SETTINGS_NAME,
    PRODUCTION_NS,
    ROOT_MODEL_NAME,
    ArchiveTooLargeError,
    MeshArrays,
    TooManyTrianglesError,
    layout_of,
    object_model,
    parse_model,
    rezipped,
    signed_volume,
)
from scadbuddy.render.geometry import (
    BED_GAP_MIN_MM,
    LAYER_MM,
    LINE_WIDTH_MM,
    SPECK_MM3,
    FloatingStart,
    _edge_uses,
    _islands,
    float_deadline,
    floating_layer,
    floating_starts,
    island_volumes,
)
from scadbuddy.render.split import ColourPart

logger = logging.getLogger(__name__)

#: A floating island smaller than three line widths square is cut out; a larger one is
#: a feature.
FLOAT_REMOVE_MM2 = (3 * LINE_WIDTH_MM) ** 2
#: How much wider than its outline a floating start is taken out, mm: the outline is
#: of the layer's cut after the check closed and simplified it, and a seam's start must
#: overlap the part it is given to.
FLOAT_CUT_GROW_MM = 0.03
#: The most volume the floating step may cut out of an object or move between its
#: parts, every round together, mm³. The starts past it are left and reported.
FLOAT_CHANGE_MM3 = 20.0
#: The most rounds of "find the floating starts, cut them out" per object.
FLOAT_ROUNDS = 6
#: The triangles the floating check may read, every object and round of a file
#: together, after which no new round starts. It bounds the repair's work by the file
#: alone, where a clock would let a busy machine stop sooner than an idle one.
FLOAT_BUDGET_TRIANGLES = 4_000_000
#: The most triangles a file may hold, every object file together, to be repaired.
MAX_TRIANGLES = 4_000_000
#: The 3MF writer keeps six decimals (``bambu3mf._number``), so the repaired vertices
#: are rounded to them before the last clean.
DECIMALS = 6
#: Part of a repaired copy's key (`send.Target.key`): raise it when a change to the
#: repair makes a copy an older one wrote wrong.
REPAIR_VERSION = 8

PartSkip = Literal["painted", "negative", "placed", "shared", "not_closed", "empty"]
FileSkip = Literal["layout", "too_large", "unreadable", "unavailable"]

FloatArray = npt.NDArray[np.float64]
IntArray = npt.NDArray[np.int64]
#: A count or an amount of what the repair did. None is below zero: the report's models
#: refuse one when they are built and when a step sets it (#10286;
#: ``tests/test_repair.py`` ``test_no_count_or_amount_of_the_report_can_be_negative``).
Count = Annotated[int, Field(ge=0)]
Amount = Annotated[float, Field(ge=0)]


class PartRepair(BaseModel):
    """What the repair did to one part (one object file)."""

    model_config = ConfigDict(validate_assignment=True)

    file: str
    name: str = ""
    triangles_before: Count = 0
    triangles_after: Count = 0
    #: Triangles with a repeated corner, dropped.
    degenerate_removed: Count = 0
    #: Pieces under :data:`~scadbuddy.render.geometry.SPECK_MM3`, dropped, and their
    #: volume.
    specks_removed: Count = 0
    specks_mm3: Amount = 0.0
    #: The pieces that the union joined to another piece, because they overlap it, share
    #: a face with it or lie inside it: a group of pieces that became one counts each
    #: piece but one. Pieces that meet only along an edge or at a point are not united.
    pieces_merged: Count = 0
    #: The pieces that the union made more: a piece whose bodies were joined only by a
    #: surface with no thickness comes out as one piece per body, and each but one
    #: counts. Counted apart from ``pieces_merged`` (:func:`_merged`), so a part can
    #: have both, and more pieces after the union than before it (#10286).
    pieces_separated: Count = 0
    #: The volume cut off below the object's new bed plane.
    trimmed_mm3: Amount = 0.0
    #: The volume cut out under floating starts.
    floating_removed_mm3: Amount = 0.0
    #: The volume that became another part's, and that came from another part, where
    #: a start of one part alone touched the other (a seam).
    seam_moved_mm3: Amount = 0.0
    seam_received_mm3: Amount = 0.0
    volume_before_mm3: Amount | None = None
    volume_after_mm3: Amount | None = None
    #: The part's file was rewritten.
    changed: bool = False
    #: The part was a solid whose own vertex indices did not give every edge two
    #: triangles (open or non-manifold edges as Bambu Studio counts them); it is
    #: written so that they do.
    reindexed: bool = False
    #: Why the part was left as it is; None when it was repaired or needed nothing.
    skipped: PartSkip | None = None


class ObjectRepair(BaseModel):
    """What the repair did to one object (one build item's parts)."""

    model_config = ConfigDict(validate_assignment=True)

    object_id: str
    #: How far the object's bed plane moved up, mm; 0 when no part had a gap.
    trim_mm: Amount = 0.0
    #: Floating starts cut out, over every round, and the rounds run.
    floating_removed: Count = 0
    floating_rounds: Count = 0
    #: Floating starts left: each larger than :data:`FLOAT_REMOVE_MM2`, or found when
    #: the rounds, :data:`FLOAT_BUDGET_TRIANGLES` or :data:`FLOAT_CHANGE_MM3` ran out.
    floating_left: Count = 0
    #: Of those, the ones small enough to cut that the rounds, the budget or
    #: :data:`FLOAT_CHANGE_MM3` left.
    floating_uncut: Count = 0
    #: Of those, the ones the check counted and did not list
    #: (:data:`~scadbuddy.render.geometry.MAX_FLOATING_STARTS`,
    #: :data:`~scadbuddy.render.geometry.MAX_FLOATING_SEAMS`): their size is not known.
    floating_unsized: Count = 0
    #: Starts of one part alone beside another part (seams): the ones given to the
    #: part beside them, and, of ``floating_left``, the ones too large for that.
    seams_moved: Count = 0
    seams_left: Count = 0
    #: The floating check did not run (``GeometryAnalysis.floating_skipped``'s reason).
    floating_skipped: str | None = None
    parts: list[PartRepair] = Field(default_factory=list)


class RepairReport(BaseModel):
    """What :func:`repair_3mf` changed."""

    changed: bool = False
    #: Why the whole file was left as it is.
    skipped: FileSkip | None = None
    #: Why the repair could not be run, for ``skipped: unavailable`` (#10219): the
    #: repairer's own words, which name no URL.
    detail: str | None = None
    objects: list[ObjectRepair] = Field(default_factory=list)

    @computed_field  # type: ignore[prop-decorator]
    @property
    def summary(self) -> str:
        """One line for a log or a person."""
        if self.skipped is not None:
            return _FILE_SKIPPED[self.skipped]
        parts = [part for each in self.objects for part in each.parts]
        trim = max((each.trim_mm for each in self.objects), default=0.0)
        uncut = sum(each.floating_uncut for each in self.objects)
        unsized = sum(each.floating_unsized for each in self.objects)
        seams = sum(each.seams_left for each in self.objects)
        moved = sum(each.seams_moved for each in self.objects)
        removed = sum(each.floating_removed for each in self.objects)
        left = sum(each.floating_left for each in self.objects) - uncut - unsized - seams
        unclosed = sum(1 for part in parts if part.skipped == "not_closed")
        unchecked = any(each.floating_skipped is not None for each in self.objects)
        said = [
            _counted(sum(part.specks_removed for part in parts), "loose piece", "removed"),
            _counted(
                sum(part.degenerate_removed for part in parts), "zero-area triangle", "removed"
            ),
            _counted(
                sum(part.pieces_merged for part in parts),
                "piece",
                "that overlapped or shared a face merged",
            ),
            _counted(
                sum(part.pieces_separated for part in parts),
                "piece",
                "separated where a join had no thickness",
            ),
            f"{trim:.3f} mm trimmed at the bed" if trim else "",
            (
                _counted(removed, "floating start", "removed")
                + f" ({sum(part.floating_removed_mm3 for part in parts):.2f} mm\u00b3)"
                if removed
                else ""
            ),
            (
                f"{left} floating region{'' if left == 1 else 's'} remain"
                f"{'s' if left == 1 else ''}; {'it needs' if left == 1 else 'they need'} supports"
                if left
                else ""
            ),
            (
                f"{moved} start{'' if moved == 1 else 's'} of one colour beside another "
                f"given to the part beside {'it' if moved == 1 else 'them'} "
                f"({sum(part.seam_moved_mm3 for part in parts):.2f} mm\u00b3)"
                if moved
                else ""
            ),
            (
                f"{seams} start{'' if seams == 1 else 's'} of one colour beside another "
                f"remain{'s' if seams == 1 else ''}"
                if seams
                else ""
            ),
            _counted(
                uncut, "small floating start", "left when the repair's rounds or its bound ran out"
            ),
            _counted(unsized, "more floating start", "left and not sized"),
            _counted(
                sum(1 for part in parts if part.reindexed and part.changed),
                "part",
                "written with every edge paired",
            ),
            _counted(unclosed, "part", "not closed and left as found"),
            "floating starts not checked" if unchecked else "",
        ]
        return "; ".join(text for text in said if text) or "nothing to repair"


#: What a person reads when the whole file is left as it is.
_FILE_SKIPPED: dict[FileSkip, str] = {
    "layout": "not repaired: ScadBuddy did not lay out this file",
    "too_large": "not repaired: the file is too large",
    "unavailable": (
        "not checked: the repair could not run; a print with the repair on fails until it can"
    ),
    "unreadable": "not repaired: the file cannot be read",
}


def _counted(count: int, noun: str, done: str) -> str:
    """``"2 loose pieces removed"``; empty for none."""
    if count == 0:
        return ""
    return f"{count} {noun}{'' if count == 1 else 's'} {done}"


class _Part:
    """One part while it is repaired."""

    def __init__(self, report: PartRepair, object_id: int, solid: manifold3d.Manifold) -> None:
        self.report = report
        self.object_id = object_id
        self.solid = solid
        self.touched = False
        #: Cut since its specks were last dropped (:func:`_trim`, :func:`_defloat`): a
        #: cut can leave new ones.
        self.cut = False


def _volume(solid: manifold3d.Manifold) -> float:
    return abs(float(solid.volume()))


def _built(vertices: FloatArray, faces: IntArray, *, merge: bool) -> manifold3d.Manifold | None:
    """Manifold's solid of a mesh, or None when it cannot read it as one. ``merge``:
    Manifold first joins the vertices of open edges that lie on each other
    (``Mesh64.merge``)."""
    if len(faces) == 0:
        return None
    try:
        mesh = manifold3d.Mesh64(
            vert_properties=np.ascontiguousarray(vertices, dtype=np.float64),
            tri_verts=np.ascontiguousarray(faces, dtype=np.uint64),
        )
        if merge:
            mesh.merge()
        solid = manifold3d.Manifold(mesh)
    except (manifold3d.ManifoldError, ValueError, RuntimeError):
        # An open mesh, or one whose triangles do not pair up along every edge.
        return None
    if solid.status() != manifold3d.Error.NoError or solid.is_empty():
        return None
    return solid


def _repeated(faces: IntArray) -> npt.NDArray[np.bool_]:
    """The triangles that name a corner twice."""
    repeated: npt.NDArray[np.bool_] = (
        (faces[:, 0] == faces[:, 1]) | (faces[:, 1] == faces[:, 2]) | (faces[:, 0] == faces[:, 2])
    )
    return repeated


def _solid(vertices: FloatArray, faces: IntArray) -> tuple[manifold3d.Manifold | None, int]:
    """The solid of a mesh and how many triangles with a repeated corner were dropped;
    None when Manifold cannot read it as a solid.

    The mesh is tried as its own indices state it, then with the open edges that lie on
    each other joined, then with every vertex merged by coordinate. The first that is a
    solid wins: pieces that only touch keep their own vertices that way, so the merge
    step can unite them, where merged vertices would fuse them along the touching edge.
    """
    if len(faces) == 0:
        return None, 0
    by_index = _repeated(faces)
    own = faces[~by_index]
    for merge in (False, True):
        solid = _built(vertices, own, merge=merge)
        if solid is not None:
            return solid, int(by_index.sum())
    unique, inverse = np.unique(vertices, axis=0, return_inverse=True)
    welded = inverse.reshape(-1)[faces]
    by_coordinate = _repeated(welded)
    return _built(unique, welded[~by_coordinate], merge=False), int(by_coordinate.sum())


def _arrays(solid: manifold3d.Manifold) -> tuple[FloatArray, IntArray]:
    mesh = solid.to_mesh64()
    return (
        np.asarray(mesh.vert_properties, dtype=np.float64)[:, :3],
        np.asarray(mesh.tri_verts, dtype=np.int64),
    )


def _without_specks(part: _Part) -> None:
    """Drop the part's islands under the speck volume, unless that leaves nothing or no
    solid. An island is what the analysis counts (`geometry._islands`: triangles joined
    through vertices merged by coordinate), so a speck SB1006 reports is one dropped
    here; a closed void that small inside the part is filled the same way."""
    vertices, faces = _arrays(part.solid)
    unique, inverse = np.unique(vertices, axis=0, return_inverse=True)
    welded = inverse.reshape(-1)[faces]
    labels = _islands(len(unique), welded)
    islands, compact = np.unique(labels[welded[:, 0]], return_inverse=True)
    if len(islands) < 2:
        return
    volumes = island_volumes(unique[welded], compact, len(islands))
    small = volumes < SPECK_MM3
    if not small.any() or small.all():
        return
    # Whole islands go, so what is left pairs up as it did: its own indices first.
    kept, _ = _solid(vertices, faces[~small[compact]])
    if kept is None:
        return
    part.report.specks_removed += int(small.sum())
    part.report.specks_mm3 += float(volumes[small].sum())
    part.solid = kept
    part.touched = True


def _without_slivers(
    solid: manifold3d.Manifold,
) -> tuple[manifold3d.Manifold, int, float]:
    """``solid`` without its pieces under the speck volume, how many went and their
    volume. A piece here is what the solid's own vertex indices join, so one that only
    touches the rest along an edge or at a point is a piece of its own, where
    :func:`_without_specks` reads it as part of the island it touches: a flat shell
    that a cut or the writer's rounding left, with no volume to print. The solid comes
    back as it was when nothing is that small, everything is, or what is left is no
    solid."""
    vertices, faces = _arrays(solid)
    labels = _islands(len(vertices), faces)
    pieces, compact = np.unique(labels[faces[:, 0]], return_inverse=True)
    if len(pieces) < 2:
        return solid, 0, 0.0
    volumes = island_volumes(vertices[faces], compact, len(pieces))
    small = volumes < SPECK_MM3
    if not small.any() or small.all():
        return solid, 0, 0.0
    kept = _built(vertices, faces[~small[compact]], merge=False)
    if kept is None:
        return solid, 0, 0.0
    return kept, int(small.sum()), float(volumes[small].sum())


def _without_small_pieces(part: _Part) -> None:
    """Drop the part's pieces under the speck volume that :func:`_without_specks` reads
    as part of an island they touch (:func:`_without_slivers`)."""
    kept, dropped, volume = _without_slivers(part.solid)
    if not dropped:
        return
    part.report.specks_removed += dropped
    part.report.specks_mm3 += volume
    part.solid = kept
    part.touched = True


def _paired_by_index(faces: IntArray) -> bool:
    """Whether the mesh's own vertex indices give every edge exactly two triangles: what
    Bambu Studio counts as no open and no non-manifold edge when it loads the file."""
    _, uses, _ = _edge_uses(faces)
    return bool((uses == 2).all())


def _sources(piece: manifold3d.Manifold) -> list[int]:
    """The original ids (``Manifold.original_id``) of the solids that ``piece``, a piece
    of a boolean's result, has triangles from: Manifold keeps each triangle's source in
    the mesh's runs, and a run with no triangle names a solid that gave this piece
    none."""
    mesh = piece.to_mesh64()
    ids = np.asarray(mesh.run_original_id, dtype=np.int64)
    lengths = np.diff(np.asarray(mesh.run_index, dtype=np.int64))
    return [int(each) for each, length in zip(ids, lengths, strict=True) if length > 0]


def _merged(part: _Part) -> None:
    """Unite the part's pieces that overlap or share a face into one solid each. Pieces
    that meet only along an edge or at a point stay as they are.

    The union has two effects on the number of pieces, and each has its own count,
    measured from which piece each triangle of the result came from (:func:`_sources`),
    never from the difference of the piece counts, which is the one less the other and
    was below zero for a part the union left in more pieces (#10286). It joins pieces
    (``pieces_merged``): the pieces that one piece of the result has triangles from,
    less one, and a piece that left no triangle because it lies inside another. And it
    removes a surface with no thickness, so a piece whose bodies only such a surface
    joined comes out as one piece per body (``pieces_separated``): the pieces of the
    result that have triangles of one piece, less one. Pieces of the part and of the
    result that are linked that way form a group; a group of ``i`` pieces that comes
    out as ``o`` counts ``i - 1`` merged and ``o - 1`` separated. Measured 2026-12-11
    with manifold3d 4.0 on two cubes joined by a flat sheet: ``decompose`` gives one
    piece, and its union with a box that overlaps one cube gives two."""
    pieces = [piece.as_original() for piece in part.solid.decompose()]
    if len(pieces) < 2:
        return
    united = manifold3d.Manifold.batch_boolean(pieces, manifold3d.OpType.Add)
    if united.is_empty():
        return
    # A group is a set of linked pieces, of the part and of the result: union-find over
    # the part's pieces, with each piece of the result joining the pieces it came from.
    group = list(range(len(pieces)))

    def root(index: int) -> int:
        while group[index] != index:
            group[index] = group[group[index]]
            index = group[index]
        return index

    index_of = {piece.original_id(): index for index, piece in enumerate(pieces)}
    results: list[int] = []
    for result in united.decompose():
        sources = [index_of[each] for each in _sources(result) if each in index_of]
        if not sources:
            # Counted as neither merged nor separated: no piece of the part is its source.
            logger.debug("a piece of the union names no piece of the part as its source")
            continue
        for other in sources[1:]:
            group[root(other)] = root(sources[0])
        results.append(sources[0])
    came_out = Counter(root(index) for index in results)
    went_in = Counter(root(index) for index in range(len(pieces)))
    # A piece with no triangle in the result is inside another piece: merged.
    merged = sum(count - 1 if came_out[each] else count for each, count in went_in.items())
    separated = sum(count - 1 for count in came_out.values())
    if not merged and not separated:
        return
    part.report.pieces_merged += merged
    part.report.pieces_separated += separated
    part.solid = united
    part.touched = True


def _low(solid: manifold3d.Manifold) -> float:
    return float(solid.bounding_box()[2])


def _trim(parts: Sequence[_Part], report: ObjectRepair) -> float:
    """Cut every part at the highest start within one layer of the lowest; returns the
    object's bed plane. Nothing is cut when a part lies wholly under that plane: the
    cut would remove it, and to keep it would leave every other part above the bed."""
    lows = [_low(part.solid) for part in parts]
    floor = min(lows)
    plane = max(low for low in lows if low - floor < LAYER_MM)
    if plane - floor < BED_GAP_MIN_MM:
        return floor
    cuts: list[tuple[_Part, manifold3d.Manifold]] = []
    for part, low in zip(parts, lows, strict=True):
        if low >= plane:
            continue
        cut = part.solid.trim_by_plane((0.0, 0.0, 1.0), plane)
        if cut.is_empty():
            return floor
        cuts.append((part, cut))
    for part, cut in cuts:
        part.report.trimmed_mm3 += max(0.0, _volume(part.solid) - _volume(cut))
        part.solid = cut
        part.touched = part.cut = True
    report.trim_mm = plane - floor
    return plane


@dataclass
class _FloatBudget:
    """The triangles the floating check has read for one file, and when its checks
    must all have ended (:func:`~scadbuddy.render.geometry.float_deadline`, set at the
    file's first check): one time for the file, however many objects and rounds. The
    time between the checks counts too (the cuts, a later object's trim and merge),
    so a late object's check can be skipped (``floating_skipped: work``) because the
    earlier objects used the time."""

    triangles: int = 0
    ends: float | None = None


def _prism(rings: Sequence[FloatArray], bottom: float) -> manifold3d.Manifold:
    """A start's outline, :data:`FLOAT_CUT_GROW_MM` wider, as a solid one layer high
    from ``bottom`` (and a little more each way, so no skin is left of the layer)."""
    over = LAYER_MM * 0.005
    section = manifold3d.CrossSection(list(rings)).offset(
        FLOAT_CUT_GROW_MM, manifold3d.JoinType.Miter, 3.0
    )
    return section.extrude(LAYER_MM + 2 * over).translate((0.0, 0.0, bottom - over))


def _defloat(
    parts: Sequence[_Part], bed: float, report: ObjectRepair, budget: _FloatBudget
) -> None:
    """Take out the small floating starts, a layer at a time: one of the parts together
    is cut out of every part, and one of a part alone that touches another part (a
    seam) becomes that other part's, for its one layer.

    The first round checks every layer. A cut changes the parts in its own layer
    only, and a layer rests on the two under it, so a later round checks the cut
    layers and the two layers over each (``floating_starts``'s ``only``), and keeps
    the other layers' starts; a round whose list was cut short at
    :data:`~scadbuddy.render.geometry.MAX_FLOATING_STARTS` or
    :data:`~scadbuddy.render.geometry.MAX_FLOATING_SEAMS` is followed by a whole
    check. No round changes more than :data:`FLOAT_CHANGE_MM3` of the object in all:
    the starts past it are left and counted (``floating_uncut``)."""
    low: FloatArray | None = None
    high: FloatArray | None = None
    only: frozenset[int] | None = None
    known: list[tuple[FloatingStart, list[FloatArray]]] = []
    changed = 0.0
    for round_index in range(FLOAT_ROUNDS + 1):
        meshes = [_arrays(part.solid) for part in parts]
        if low is None or high is None:
            low = np.min(np.array([vertices.min(axis=0) for vertices, _ in meshes]), axis=0)
            high = np.max(np.array([vertices.max(axis=0) for vertices, _ in meshes]), axis=0)
            low[2] = bed
        budget.triangles += sum(len(faces) for _, faces in meshes)
        if budget.ends is None:
            budget.ends = float_deadline()
        check = floating_starts(meshes, low, high, only=only, ends=budget.ends)
        # The arrays are as large as the parts: gone before the cut builds new solids.
        del meshes
        if check.skipped is not None:
            report.floating_skipped = check.skipped
            # No count of what is left: an earlier round's counts are of another mesh.
            report.floating_left = report.floating_uncut = report.floating_unsized = 0
            report.seams_left = 0
            return
        listed = list(zip(check.starts, check.outlines, strict=True))
        if only is None:
            known, total = listed, check.total
        else:
            kept = [each for each in known if floating_layer(each[0].z, bed) not in only]
            # Lowest first, as a whole check lists them; a layer's starts are all from
            # one check, and the sort keeps their order.
            known = sorted(kept + listed, key=lambda each: floating_layer(each[0].z, bed))
            # A check cut short counts starts it does not list: the total then differs
            # from the list, and the next round checks every layer.
            total = len(known) + check.total - len(check.starts)
        small = [each for each in known if each[0].area_mm2 < FLOAT_REMOVE_MM2]
        report.floating_left = total
        report.floating_unsized = total - len(known)
        report.seams_left = sum(
            1 for start, _ in known if start.kind == "seam" and start.area_mm2 >= FLOAT_REMOVE_MM2
        )
        if not small:
            return
        if round_index == FLOAT_ROUNDS or budget.triangles > FLOAT_BUDGET_TRIANGLES:
            report.floating_uncut = len(small)
            return
        # The starts this round takes out: lowest first, while the object's bound lasts.
        # Each is charged its cutter's whole volume: the most it can change.
        taken: list[tuple[FloatingStart, manifold3d.Manifold]] = []
        for start, rings in small:
            prism = _prism(rings, start.z)
            volume = _volume(prism)
            if changed + volume > FLOAT_CHANGE_MM3:
                break
            changed += volume
            taken.append((start, prism))
        if not taken:
            report.floating_uncut = len(small)
            return
        cutters: list[manifold3d.Manifold] = []
        received: dict[int, list[manifold3d.Manifold]] = {}
        # What each part is given: the material its neighbour has inside the start's
        # cutter, and nothing of the air round it.
        given: dict[int, list[manifold3d.Manifold]] = {}
        seams: list[tuple[int, int, manifold3d.Manifold]] = []
        for start, prism in taken:
            # A seam's two parts are of `parts`: the check saw no other.
            if (
                start.kind == "seam"
                and start.part is not None
                and start.beside is not None
                and max(start.part, start.beside) < len(parts)
            ):
                received.setdefault(start.beside, []).append(prism)
                seams.append((start.part, start.beside, prism))
            else:
                cutters.append(prism)
        cutter = (
            manifold3d.Manifold.batch_boolean(cutters, manifold3d.OpType.Add) if cutters else None
        )
        for source, beside, prism in seams:
            # Less what this round cuts out of every part: none of it comes back.
            material = parts[source].solid if cutter is None else parts[source].solid - cutter
            given.setdefault(beside, []).append(prism ^ material)
        for index, part in enumerate(parts):
            # A part loses every start but the ones it is given.
            lost = [
                prism for other, prisms in received.items() if other != index for prism in prisms
            ]
            solid, volume = part.solid, _volume(part.solid)
            if cutter is not None:
                cut = solid - cutter
                left = _volume(cut)
                if left < volume and not cut.is_empty():
                    part.report.floating_removed_mm3 += volume - left
                    solid, volume = cut, left
            if lost:
                cut = solid - manifold3d.Manifold.batch_boolean(lost, manifold3d.OpType.Add)
                left = _volume(cut)
                if left < volume and not cut.is_empty():
                    part.report.seam_moved_mm3 += volume - left
                    solid, volume = cut, left
            if index in received:
                joined = solid + manifold3d.Manifold.batch_boolean(
                    given[index], manifold3d.OpType.Add
                )
                more = _volume(joined)
                if more > volume:
                    part.report.seam_received_mm3 += more - volume
                    solid, volume = joined, more
            if solid is part.solid:
                continue
            part.solid = solid
            part.touched = part.cut = True
        moved = sum(len(prisms) for prisms in received.values())
        report.floating_removed += len(taken) - moved
        report.seams_moved += moved
        report.floating_rounds += 1
        if len(taken) < len(small):
            # The bound is spent: what is left is counted by a last check of the cut
            # layers, and no start more is taken out.
            changed = FLOAT_CHANGE_MM3
        cut_layers = {floating_layer(start.z, bed) for start, _ in taken}
        only = (
            frozenset(layer + over for layer in cut_layers for over in (0, 1, 2))
            if total == len(known)
            else None
        )


def _written(part: _Part) -> tuple[FloatArray, IntArray] | None:
    """The part's mesh as the writer will keep it: rounded to the writer's decimals and
    cleaned again, without the pieces the rounding left with no volume
    (:func:`_without_slivers`, counted with the part's specks), so the file reads back
    closed. None when the rounded mesh is no solid."""
    solid = part.solid
    slivers, volume = 0, 0.0
    for _ in range(3):
        vertices, faces = _arrays(solid)
        rounded = np.round(vertices, DECIMALS) + 0.0
        again, _ = _solid(rounded, faces)
        if again is None:
            return None
        again, dropped, dropped_volume = _without_slivers(again)
        slivers, volume = slivers + dropped, volume + dropped_volume
        check_vertices, check_faces = _arrays(again)
        if np.array_equal(np.round(check_vertices, DECIMALS), check_vertices):
            part.report.specks_removed += slivers
            part.report.specks_mm3 += volume
            return check_vertices, check_faces
        solid = again
    return None


def _left_as_found(report: ObjectRepair, unwritten: set[str]) -> None:
    """Make ``report`` say that no part of the object was changed: each part as it was
    read, and each of ``unwritten`` (the parts whose repaired mesh is no closed solid)
    as ``not_closed``."""
    report.trim_mm = 0.0
    report.floating_removed = report.floating_rounds = report.floating_left = 0
    report.floating_uncut = report.floating_unsized = 0
    report.seams_moved = report.seams_left = 0
    report.floating_skipped = None
    report.parts = [
        PartRepair(
            file=part.file,
            name=part.name,
            triangles_before=part.triangles_before,
            triangles_after=part.triangles_before,
            volume_before_mm3=part.volume_before_mm3,
            skipped="not_closed" if part.file in unwritten else part.skipped,
        )
        for part in report.parts
    ]


def _groups(archive: zipfile.ZipFile) -> list[tuple[str, list[tuple[str, bool]]]]:
    """Each object of the root model that is made of component files: its id, and each
    file with whether its component has a transform other than the identity."""
    root = parse_model(archive, ROOT_MODEL_NAME).root
    names = set(archive.namelist())
    groups: list[tuple[str, list[tuple[str, bool]]]] = []
    for obj in root.iter(f"{{{CORE_NS}}}object"):
        files: list[tuple[str, bool]] = []
        for component in obj.iter(f"{{{CORE_NS}}}component"):
            path = (component.get(f"{{{PRODUCTION_NS}}}path") or "").lstrip("/")
            if path not in names:
                continue
            transform = (component.get("transform") or "").split()
            files.append((path, bool(transform) and transform != IDENTITY.split()))
        if files:
            groups.append((obj.get("id", ""), files))
    return groups


def _negative_files(
    archive: zipfile.ZipFile, groups: Sequence[tuple[str, list[tuple[str, bool]]]]
) -> set[str]:
    """The object files of parts that print nothing, by ``model_settings.config``: a
    part's id there is its component's ``objectid`` in the root model."""
    if MODEL_SETTINGS_NAME not in archive.namelist():
        return set()
    config = ET.fromstring(archive.read(MODEL_SETTINGS_NAME))
    root = parse_model(archive, ROOT_MODEL_NAME).root
    by_part: dict[tuple[str, str], str] = {}
    for obj in root.iter(f"{{{CORE_NS}}}object"):
        for component in obj.iter(f"{{{CORE_NS}}}component"):
            path = (component.get(f"{{{PRODUCTION_NS}}}path") or "").lstrip("/")
            by_part[(obj.get("id", ""), component.get("objectid", ""))] = path
    negative: set[str] = set()
    for obj in config.iter("object"):
        for part in obj.findall("part"):
            if part.get("subtype", "normal_part") != "normal_part":
                unprinted = by_part.get((obj.get("id", ""), part.get("id", "")))
                if unprinted:
                    negative.add(unprinted)
    return negative


def _plain(mesh: MeshArrays) -> bool:
    """No painting and no per-triangle property: nothing a rewrite would lose."""
    return (
        mesh.paint is None
        and not mesh.prusa_painted
        and not (mesh.pid >= 0).any()
        and not (mesh.p1 >= 0).any()
    )


#: What :func:`repaired_3mf` keeps, by the payload's sha256 (:func:`repair_key`), the
#: least recently used first out: each repaired file with its report, at most
#: ``REPAIRED_KEPT`` files and ``REPAIRED_BYTES`` in all. The newest one is kept alone
#: when it is larger than ``REPAIRED_BYTES``, so such a file is repaired once, not at
#: each check; one larger than ``REPAIRED_LARGEST`` is not kept, so the process never
#: holds more than that for one file, and each caller of that file runs its repair
#: again; its report alone is kept (``_REPORTS``, :func:`kept_report`), so a print check
#: that reads it starts no repair. The print dialog checks on every change, its
#: prime-tower check lays out the repaired file, and the send repairs the same file
#: again; a file's repair is the same each time. The callers run in threads, so a lock
#: guards the table, and a lock per file makes the second caller wait for the first
#: one's run.
_REPAIRED: OrderedDict[str, tuple[bytes, RepairReport]] = OrderedDict()
_REPORTS: OrderedDict[str, RepairReport] = OrderedDict()
_RUNNING: dict[str, threading.Lock] = {}
_KEPT_LOCK = threading.Lock()
REPAIRED_KEPT = 4
REPAIRED_BYTES = 64 * 1024 * 1024
REPAIRED_LARGEST = 4 * REPAIRED_BYTES


def forget_repairs() -> None:
    """Drop every kept repair."""
    with _KEPT_LOCK:
        _REPAIRED.clear()
        _REPORTS.clear()
        _STARTED.clear()


def repair_key(payload: bytes) -> str:
    """What a file's repair is kept by."""
    return hashlib.sha256(payload).hexdigest()


def kept_repair(key: str) -> tuple[bytes, RepairReport] | None:
    """The repaired file and report kept for the file with this :func:`repair_key`;
    nothing is run."""
    with _KEPT_LOCK:
        kept = _REPAIRED.get(key)
        if kept is not None:
            _REPAIRED.move_to_end(key)
        return kept


def kept_report(key: str) -> RepairReport | None:
    """The report kept for the file with this :func:`repair_key`, also for a file whose
    repaired bytes were too large to keep (``REPAIRED_LARGEST``); nothing is run."""
    with _KEPT_LOCK:
        kept = _REPAIRED.get(key)
        return kept[1] if kept is not None else _REPORTS.get(key)


def too_large_to_keep(repaired: bytes) -> bool:
    """Whether a repaired file is kept by its report only (``REPAIRED_LARGEST``)."""
    return len(repaired) > REPAIRED_LARGEST


def _keep(key: str, repaired: bytes, report: RepairReport) -> None:
    with _KEPT_LOCK:
        if too_large_to_keep(repaired):
            _REPAIRED.pop(key, None)
            _REPORTS[key] = report
            _REPORTS.move_to_end(key)
            while len(_REPORTS) > REPAIRED_KEPT:
                _REPORTS.popitem(last=False)
            return
        _REPORTS.pop(key, None)
        _REPAIRED[key] = (repaired, report)
        _REPAIRED.move_to_end(key)
        total = sum(len(each) for each, _ in _REPAIRED.values())
        # Never the one just added: `len(_REPAIRED) > 1`.
        while len(_REPAIRED) > 1 and (len(_REPAIRED) > REPAIRED_KEPT or total > REPAIRED_BYTES):
            _, (dropped, _) = _REPAIRED.popitem(last=False)
            total -= len(dropped)


def repaired_3mf(payload: bytes) -> tuple[bytes, RepairReport]:
    """:func:`repair_3mf` of ``payload``, kept by its hash (:data:`_REPAIRED`). Two
    callers with one file run the repair once."""
    key = repair_key(payload)
    with _KEPT_LOCK:
        running = _RUNNING.setdefault(key, threading.Lock())
    try:
        with running:
            kept = kept_repair(key)
            if kept is not None:
                return kept
            repaired, report = repair_3mf(payload)
            _keep(key, repaired, report)
            return repaired, report
    finally:
        with _KEPT_LOCK:
            if not running.locked():
                _RUNNING.pop(key, None)


#: When the run of a file's repair started, by the file's :func:`repair_key`, as the
#: process's repairer read it (`slicing/mesh_repair.py` `MeshRepairs`: the Standalone
#: Activity's schedule time, which every API replica reads alike). The newest
#: ``STARTS_KEPT`` files.
_STARTED: OrderedDict[str, datetime] = OrderedDict()
STARTS_KEPT = 64


def note_started(key: str, at: datetime) -> None:
    """Record that the run of the repair of the file with ``key`` started at ``at``."""
    with _KEPT_LOCK:
        _STARTED[key] = at
        _STARTED.move_to_end(key)
        while len(_STARTED) > STARTS_KEPT:
            _STARTED.popitem(last=False)


def started_at(key: str) -> datetime | None:
    """When the run of the repair of the file with ``key`` started, if a repairer said
    so (:func:`note_started`)."""
    with _KEPT_LOCK:
        return _STARTED.get(key)


#: Runs a file's repair outside this process and answers the repaired file and its
#: report. It raises when the repair could not be run; it never answers the file as
#: found for that.
Repairer = Callable[[bytes], Awaitable[tuple[bytes, "RepairReport"]]]
#: Answers the process's repairer when it is asked for, or ``None`` when the repair
#: must run in this process (a deployment with no blob store).
RepairerSource = Callable[[], Repairer | None]
_REPAIRERS: RepairerSource | None = None
#: Whether :func:`repaired` keeps the repairer's files in this process (:func:`_keep`).
_KEEPS_REMOTE = True


class RepairUnavailableError(Exception):
    """The process's repairer could not run the repair to an answer (the render worker,
    Temporal or the API did not answer, or the repair was stopped for its time or
    memory). The file was not repaired. A slice, a send or an export ends on it with
    one typed problem (`bambuddy/send.py` `laid_out_for`, `MeshRepairNotRunError`); a
    check answers with no repaired file and holds Print (`bambuddy/print_run.py`
    `check_repair`, `repair_errors`)."""

    #: Whether asking the repairer again at once can give another answer (a transfer
    #: that failed). False for a run that ended without a result or outran its time,
    #: where the same ask would wait and fail the same way, and for an API that did not
    #: answer, which its client already asked again.
    again: bool = False


def use_repairer(source: RepairerSource | None, *, keep: bool = True) -> RepairerSource | None:
    """Send this process's repairs where ``source`` says (:func:`repaired`); ``None``
    runs them in this process again. The source it replaces comes back, for the caller
    to restore. The API sets its own (`slicing/component.py` `Slicing.repairer`) and the
    print worker the API's route (`crud/print.py` `RemoteMeshRepairs`), so no repair
    runs in a pod too small for it (#10190). With ``keep`` off this process keeps none
    of the repairer's files (:data:`_REPAIRED`) and asks the repairer each time: the
    print worker's, whose repairer reads the kept file from the blob store (#10237)."""
    global _REPAIRERS, _KEEPS_REMOTE
    previous, _REPAIRERS = _REPAIRERS, source
    _KEEPS_REMOTE = keep
    return previous


def repairer() -> Repairer | None:
    """Where this process's repairs run, or ``None`` for this process itself."""
    return None if _REPAIRERS is None else _REPAIRERS()


async def repaired(payload: bytes) -> tuple[bytes, RepairReport]:
    """The repair of ``payload``, kept by its hash as :func:`repaired_3mf` keeps it:
    from this process's kept repairs, else from the process's repairer
    (:func:`use_repairer`), else run here in a thread. A process whose repairer was set
    with ``keep`` off keeps nothing and asks its repairer."""
    remote = repairer()
    if remote is None:
        return await asyncio.to_thread(repaired_3mf, payload)
    if not _KEEPS_REMOTE:
        return await remote(payload)
    key = await asyncio.to_thread(repair_key, payload)
    kept = kept_repair(key)
    if kept is not None:
        return kept
    mended, report = await remote(payload)
    _keep(key, mended, report)
    return mended, report


def repair_3mf(payload: bytes) -> tuple[bytes, RepairReport]:
    """``payload`` with its parts repaired, and what changed. See the module docstring.
    Never raises for a file it cannot repair: the file comes back unchanged with the
    reason in the report."""
    if layout_of(payload) != "scadbuddy":
        return payload, RepairReport(skipped="layout")
    try:
        return _repair(payload)
    except (TooManyTrianglesError, ArchiveTooLargeError):
        return payload, RepairReport(skipped="too_large")
    except ValidationError:
        # A count the report refuses is a fault of the repair, not of the file. The file
        # still comes back unchanged, so a print goes on with the file as found.
        logger.exception("the mesh repair made a report its own model refuses")
        return payload, RepairReport(skipped="unreadable")
    except (zipfile.BadZipFile, ET.ParseError, ValueError, KeyError, EOFError) as error:
        logger.warning("the 3MF could not be read for the mesh repair: %s", type(error).__name__)
        return payload, RepairReport(skipped="unreadable")


def _repair(payload: bytes) -> tuple[bytes, RepairReport]:
    budget = _FloatBudget()
    report = RepairReport()
    changed: dict[str, bytes] = {}
    with zipfile.ZipFile(io.BytesIO(payload)) as archive:
        groups = _groups(archive)
        negative = _negative_files(archive, groups)
        uses: dict[str, int] = {}
        for _, files in groups:
            for path, _ in files:
                uses[path] = uses.get(path, 0) + 1
        room = MAX_TRIANGLES
        for object_id, files in groups:
            each = ObjectRepair(object_id=object_id)
            report.objects.append(each)
            parts: list[_Part] = []
            for path, placed in files:
                part_report = PartRepair(file=path)
                each.parts.append(part_report)
                if path in negative:
                    part_report.skipped = "negative"
                    continue
                if placed:
                    part_report.skipped = "placed"
                    continue
                if uses[path] > 1:
                    part_report.skipped = "shared"
                    continue
                model = parse_model(archive, path, max_triangles=room, max_vertices=3 * room)
                objects = list(model.root.iter(f"{{{CORE_NS}}}object"))
                meshes = list(model.meshes.values())
                if len(objects) != 1 or len(meshes) != 1 or not objects[0].get("id", "").isdigit():
                    part_report.skipped = "placed"
                    continue
                mesh = meshes[0]
                room -= len(mesh.faces)
                part_report.name = objects[0].get("name") or ""
                part_report.triangles_before = len(mesh.faces)
                part_report.triangles_after = len(mesh.faces)
                if not _plain(mesh):
                    part_report.skipped = "painted"
                    continue
                if len(mesh.faces) == 0:
                    part_report.skipped = "empty"
                    continue
                solid, repeated = _solid(mesh.vertices, mesh.faces)
                if solid is None:
                    part_report.skipped = "not_closed"
                    continue
                part_report.degenerate_removed = repeated
                part_report.volume_before_mm3 = _volume(solid)
                part = _Part(part_report, int(objects[0].get("id", "0")), solid)
                # A part that is a solid only with its vertices merged is written again:
                # the file's own indices leave its edges open for a slicer that counts
                # by them.
                part_report.reindexed = not repeated and not _paired_by_index(mesh.faces)
                part.touched = (
                    repeated > 0 or solid.num_tri() != len(mesh.faces) or part_report.reindexed
                )
                parts.append(part)
            if not parts:
                continue
            for part in parts:
                _without_specks(part)
                _without_small_pieces(part)
                _merged(part)
            # The bed and the floating check need every part of the object.
            whole = len(parts) == len(files)
            if whole:
                bed = _trim(parts, each)
                _defloat(parts, bed, each, budget)
                for part in parts:
                    # An uncut part has no speck its first pass left.
                    if part.cut:
                        _without_specks(part)
                        _without_small_pieces(part)
            rewritten = {part.report.file: _written(part) for part in parts if part.touched}
            if each.trim_mm and None in rewritten.values():
                # A part that keeps the file's own mesh keeps its own bottom, under the
                # others' new one: the trim is all the object's parts or none.
                _left_as_found(each, {file for file, kept in rewritten.items() if kept is None})
                continue
            for part in parts:
                if not part.touched:
                    continue
                written = rewritten[part.report.file]
                if written is None:
                    # Never a part that is not a closed solid: keep the file's own.
                    part.report.skipped = "not_closed"
                    continue
                vertices, faces = written
                part.report.triangles_after = len(faces)
                # Of the mesh as written: less the pieces the rounding left with no volume.
                part.report.volume_after_mm3 = abs(signed_volume(vertices, faces))
                part.report.changed = True
                changed[part.report.file] = object_model(
                    ColourPart(
                        material_index=0,
                        name=part.report.name,
                        colour="#000000",
                        mesh=trimesh.Trimesh(vertices=vertices, faces=faces, process=False),
                    ),
                    part.object_id,
                ).encode()
    if not changed:
        return payload, report
    report.changed = True
    return rezipped(payload, changed), report
