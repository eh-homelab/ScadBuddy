"""Each bundled analyzer against fixtures that do and do not trip it (#284)."""

from __future__ import annotations

from pathlib import Path
from typing import Any, cast

import numpy as np
import pytest
import trimesh

from scadbuddy.analyzers import builtin
from scadbuddy.analyzers.builtin import (
    BED_GAPS,
    FLOATING_STARTS,
    LOOSE_PIECES,
    LOW_FILAMENT,
    NON_MANIFOLD,
    OPEN_EDGES,
    OVERHANGS,
    PLATE_FIT,
    SILK_GLOSS,
    SILK_NOZZLE,
    SILK_PLATE,
)
from scadbuddy.analyzers.context import AnalysisRequest
from scadbuddy.analyzers.model import Analyzer, AnalyzerDiagnostic
from scadbuddy.analyzers.runner import run_checks
from scadbuddy.bambuddy.filaments import FilamentOptions, FilamentPlan, SlotNeed, SpoolOption
from scadbuddy.bambuddy.models import SlotChoice
from scadbuddy.bambuddy.prime_tower import slice_no_sparse
from scadbuddy.bambuddy.prime_tower_choice import PrimeTowerChoice
from scadbuddy.bambuddy.supports import SupportsChoice
from scadbuddy.render.bambu3mf import (
    PlateParts,
    layout_of,
    replate_3mf,
    single_plate,
    write_plates_3mf,
)
from scadbuddy.render.geometry import GeometryAnalysis, analyze_geometry
from scadbuddy.render.plate import PlateFitError, PlateGeometry, plate_for
from scadbuddy.render.runner import TIMED_OUT, OpenSCADError, RenderTimeoutError, exited_message
from scadbuddy.render.solids import EMPTY_SOLID, NO_SOLID, SPLIT_FALLBACK
from scadbuddy.render.split import ColourPart
from tests.analyzers.conftest import (
    basic_slot,
    choices,
    context,
    cube,
    cubes_sharing_an_edge_by_index,
    finned_cube,
    geometry_of,
    open_box,
    output,
    part,
    silk_slot,
    tee,
    touching_cubes,
)
from tests.bambuddy.test_towers import _painted
from tests.test_bambu3mf import _restated


def _run(analyzer: Analyzer, **fields: object) -> list[AnalyzerDiagnostic]:
    diagnostics, skipped = run_checks(context(**fields), [analyzer])
    assert not skipped, skipped
    return diagnostics


# --- SB1001 / SB1002 ----------------------------------------------------------------


def test_a_closed_cube_has_no_mesh_diagnostics() -> None:
    geometry = geometry_of(cube())
    assert _run(NON_MANIFOLD, geometry=geometry) == []
    assert _run(OPEN_EDGES, geometry=geometry) == []


def test_solids_that_only_touch_along_an_edge_are_no_non_manifold_error() -> None:
    """#10238: SB1001 listed the edges where a repaired part's closed solids touch."""
    geometry = geometry_of(touching_cubes())
    assert geometry.parts[0].touching_edges == 1
    assert _run(NON_MANIFOLD, geometry=geometry) == []
    assert _run(OPEN_EDGES, geometry=geometry) == []


def test_solids_that_share_an_edges_vertex_indices_are_a_non_manifold_error() -> None:
    """#10238: Bambu Studio counts by index and reports this edge."""
    [found] = _run(NON_MANIFOLD, geometry=geometry_of(cubes_sharing_an_edge_by_index()))
    assert found.id == "SB1001"
    assert "1 non-manifold edge." in found.message


def test_a_wall_with_no_thickness_is_a_non_manifold_error_located_on_the_part() -> None:
    [found] = _run(NON_MANIFOLD, geometry=geometry_of(finned_cube()))
    assert found.id == "SB1001"
    assert found.key == "SB1001:part-1"
    assert found.severity == "error"
    assert found.location is not None and found.location.part == 1
    assert found.location.edges and all(e.kind == "non_manifold" for e in found.location.edges)
    assert any(e.label == "non-manifold edges" and e.value for e in found.evidence)
    assert found.sources[0].quote.startswith("Non\u2011manifold edges are reported as Error")


def test_a_missing_face_is_open_edges_reported_as_info() -> None:
    [found] = _run(OPEN_EDGES, geometry=geometry_of(open_box()))
    assert found.severity == "info"
    assert "4 open edges" in found.message


def test_a_split_part_is_not_edge_checked_so_it_raises_nothing() -> None:
    geometry = geometry_of(open_box())
    geometry.parts[0].edges_checked = False
    assert _run(OPEN_EDGES, geometry=geometry) == []


# --- SB1003 -------------------------------------------------------------------------


def test_a_flat_ceiling_is_past_the_default_support_threshold_with_a_fix() -> None:
    [found] = _run(OVERHANGS, geometry=geometry_of(tee()))
    assert found.severity == "info"
    # The bar's middle third rests flush on the stem -- support, not overhang
    # (#756) -- so only the 10 mm overhang on each side (200 mm^2) is left.
    area = next(e for e in found.evidence if e.unit == "mm\u00b2")
    assert area.value == pytest.approx(200.0)
    [fix] = found.fixes
    [line] = fix.changes
    assert (line.target, line.setting, line.proposed) == (
        "process_overrides",
        "enable_support",
        "1",
    )
    assert line.base_known is False and line.verified and line.to_verify is None
    assert {s.quote for s in found.sources} >= {'"support_threshold_angle": "30",'}


@pytest.mark.parametrize(
    ("request_", "fires"),
    [
        (AnalysisRequest(supports=SupportsChoice(enabled=True)), False),
        (AnalysisRequest(process_overrides={"enable_support": True}), False),
        (AnalysisRequest(process_overrides={"enable_support": "1"}), False),
        # The slice reads the override as Bambu Studio's CLI loads a settings file, at the
        # Dockerfile's `BAMBU_STUDIO_VERSION` (v02.09.02.62): `ConfigOptionBool::deserialize`
        # takes only "1" and "0", untrimmed
        # (https://github.com/bambulab/BambuStudio/blob/v02.09.02.62/src/libslic3r/Config.hpp),
        # and any other value is substituted by `ConfigBase::set_deserialize_raw`
        # (https://github.com/bambulab/BambuStudio/blob/v02.09.02.62/src/libslic3r/Config.cpp)
        # with `ConfigHelpers::enum_looks_like_true_value`: trimmed, "enabled" or "on" in any
        # case is on, anything else off.
        (AnalysisRequest(process_overrides={"enable_support": "true"}), True),
        (AnalysisRequest(process_overrides={"enable_support": " 1 "}), True),
        (AnalysisRequest(process_overrides={"enable_support": " On "}), False),
        (AnalysisRequest(process_overrides={"enable_support": "ENABLED"}), False),
        (AnalysisRequest(process_overrides={"enable_support": "\ton\n"}), False),
        # The trim is the C locale's: a non-breaking space stays, so the value is not "on".
        (AnalysisRequest(process_overrides={"enable_support": "\u00a0on"}), True),
        (AnalysisRequest(process_overrides={"enable_support": "0"}), True),
        # A list goes to the slicer as joined text (`process_overrides.joined_text`).
        (AnalysisRequest(process_overrides={"enable_support": ["1"]}), False),
        (
            AnalysisRequest(
                supports=SupportsChoice(enabled=True),
                process_overrides={"enable_support": ["0"]},
            ),
            True,
        ),
        # A list of several goes as "1,1", which Bambu Studio reads as off (above).
        (AnalysisRequest(process_overrides={"enable_support": ["1", "1"]}), True),
        # The override wins over the choice, as the run sends them.
        (
            AnalysisRequest(
                supports=SupportsChoice(enabled=True),
                process_overrides={"enable_support": "0"},
            ),
            True,
        ),
        (AnalysisRequest(supports=SupportsChoice(enabled=False)), True),
        (AnalysisRequest(process_overrides={"wall_loops": 3}), True),
    ],
)
def test_supports_the_print_turns_on_end_the_overhang_finding(
    request_: AnalysisRequest, fires: bool
) -> None:
    found = _run(OVERHANGS, geometry=geometry_of(tee()), request=request_)
    assert bool(found) is fires


@pytest.mark.parametrize(
    ("request_", "file", "fires"),
    [
        (AnalysisRequest(), "1", False),
        (AnalysisRequest(file_settings=True), "1", False),
        (AnalysisRequest(), "0", True),
        (AnalysisRequest(file_settings=False), "1", True),
        # The print's own choice wins over the file's.
        (AnalysisRequest(supports=SupportsChoice(enabled=False)), "1", True),
        (AnalysisRequest(process_overrides={"enable_support": "0"}), "1", True),
        (AnalysisRequest(supports=SupportsChoice(enabled=True)), "0", False),
    ],
)
def test_supports_a_library_files_author_turned_on_end_the_support_findings(
    request_: AnalysisRequest, file: str, fires: bool
) -> None:
    """#11654: the print takes them with "Use the file's settings" on, the default."""
    stated: dict[str, Any] = {"request": request_, "file_process": {"enable_support": file}}
    assert bool(_run(OVERHANGS, geometry=geometry_of(tee()), **stated)) is fires
    assert bool(_run(FLOATING_STARTS, geometry=_floating_geometry(), **stated)) is fires


def test_a_cube_has_no_overhang() -> None:
    assert _run(OVERHANGS, geometry=geometry_of(cube())) == []


# --- SB1004-SB1006 (#10166) ---------------------------------------------------------


def _slab(size: tuple[float, float, float], at: tuple[float, float, float]) -> trimesh.Trimesh:
    box: trimesh.Trimesh = trimesh.creation.box(extents=size)
    box.apply_translation(np.array(at) + np.array(size) / 2)
    return box


def test_a_part_a_hair_above_the_bed_is_a_warning_on_that_part() -> None:
    geometry = geometry_of(cube(at=(0, 0, -0.01)), cube(at=(10, 0, 0)))
    [found] = _run(BED_GAPS, geometry=geometry)
    assert (found.id, found.key, found.severity) == ("SB1004", "SB1004:part-2-gap", "warning")
    assert "0.010 mm above the bed" in found.message
    assert found.location is not None and found.location.part == 2
    assert found.evidence[0].value == pytest.approx(0.01)
    assert _run(BED_GAPS, geometry=geometry_of(cube(), cube(at=(10, 0, 0)))) == []


def test_a_part_above_the_bed_names_the_part_that_reaches_the_bed() -> None:
    """#10195: the navy part ends 0.01 mm lower, so the red part starts above the bed.
    The finding is on the red part and says which part is the lower one."""
    geometry = analyze_geometry(
        [
            part(cube(at=(0, 0, -0.01)), colour="#000080", index=1),
            part(cube(at=(10, 0, 0)), colour="#CC0000", index=2),
        ]
    )
    assert geometry.bed_z == pytest.approx(-0.01)
    [found] = _run(BED_GAPS, geometry=geometry)
    assert found.key == "SB1004:part-2-gap"
    assert found.message == (
        "The #CC0000 part starts 0.010 mm above the bed, less than one 0.2 mm layer, "
        "because the #000080 part ends 0.010 mm lower and the model is placed by its "
        "lowest point. The first layer of the #CC0000 part prints over a gap, or over a "
        "skin of the #000080 part."
    )
    values = {row.label: row.value for row in found.evidence}
    assert values["parts that reach the bed"] == "part 1 (#000080)"
    assert found.why is not None and "another colour" in found.why


def test_a_part_above_the_bed_names_every_part_that_reaches_the_bed() -> None:
    geometry = analyze_geometry(
        [
            part(cube(at=(0, 0, -0.01)), colour="#000080", index=1),
            part(cube(at=(10, 0, 0)), colour="#CC0000", index=2),
            part(cube(at=(20, 0, -0.01)), colour="#FFFFFF", index=3),
        ]
    )
    [found] = _run(BED_GAPS, geometry=geometry)
    assert "because the #000080 and #FFFFFF parts end 0.010 mm lower" in found.message
    assert found.message.endswith("over a skin of the #000080 and #FFFFFF parts.")


def test_a_part_placed_below_the_bed_is_a_warning_with_its_depth() -> None:
    geometry = analyze_geometry([part(cube())], placed_z=-0.5)
    [found] = _run(BED_GAPS, geometry=geometry)
    assert found.key == "SB1004:part-1-below_bed"
    assert "0.500 mm below the bed" in found.message
    # #10180: its own reason, not the gap case's.
    assert found.why is not None
    assert found.why.startswith("The slicer cuts every object at the bed")
    assert "another colour" not in found.why


def _floating_geometry() -> GeometryAnalysis:
    return geometry_of(cube(), _slab((2, 2, 1), (15, 3, 5)))


def test_a_floating_start_is_a_warning_with_the_supports_fix() -> None:
    [found] = _run(FLOATING_STARTS, geometry=_floating_geometry())
    assert (found.id, found.severity) == ("SB1005", "warning")
    assert found.message.startswith("1 place in the model starts in mid-air")
    assert [fix.id for fix in found.fixes] == ["enable-support"]
    assert found.location is not None and found.location.bbox is not None
    assert found.location.bbox.min[2] == pytest.approx(5.0)
    values = {row.label: row.value for row in found.evidence}
    assert values["floating starts"] == 1
    assert values["lowest"] == pytest.approx(5.0)
    assert "5.0 mm up" in str(values["start 1"])
    assert "floating regions" in found.sources[1].quote


def test_each_floating_start_has_its_own_place() -> None:
    """#10195: one finding, and each start with its box, height and area, lowest first."""
    geometry = geometry_of(cube(), _slab((2, 2, 1), (15, 3, 5)), _slab((3, 1, 1), (30, 8, 2)))
    [found] = _run(FLOATING_STARTS, geometry=geometry)
    assert found.message.startswith("2 places in the model start in mid-air")
    location = found.location
    assert location is not None and location.bbox is not None
    assert [place.height_mm for place in location.places] == pytest.approx([2.0, 5.0])
    assert location.places_total == 2
    low, high = location.places
    assert low.bbox.min == pytest.approx((30, 8, 2), abs=0.5)
    assert low.bbox.size[:2] == pytest.approx((3, 1), abs=0.5)
    assert low.area_mm2 == pytest.approx(3.0, abs=0.5)
    assert high.bbox.min == pytest.approx((15, 3, 5), abs=0.5)
    assert high.centre[:2] == pytest.approx((16, 4), abs=0.5)
    # The finding's own box is the box around every start.
    assert location.bbox.min[0] == pytest.approx(15, abs=0.5)
    assert location.bbox.max[0] == pytest.approx(33, abs=0.5)


def test_supports_the_print_turns_on_end_the_floating_finding() -> None:
    request = AnalysisRequest(supports=SupportsChoice(enabled=True))
    assert _run(FLOATING_STARTS, geometry=_floating_geometry(), request=request) == []


@pytest.mark.parametrize("reason", ["work", "extent"])
def test_a_floating_check_that_gave_up_is_a_note_not_a_clean_result(reason: str) -> None:
    geometry = geometry_of(cube()).model_copy(
        update={"floating_checked": False, "floating_skipped": reason}
    )
    [found] = _run(FLOATING_STARTS, geometry=geometry)
    assert (found.key, found.severity) == ("SB1005:not-checked", "info")
    assert found.message.startswith("The model was not checked for parts that start in mid-air")
    assert found.message.endswith(
        "Where the slicer warns of floating regions, its warning is the one to go by."
    )
    assert found.fixes == []
    assert found.evidence[0].value == reason


def test_an_open_part_gets_no_floating_note_beside_its_own_finding() -> None:
    geometry = geometry_of(open_box())
    assert geometry.floating_skipped == "open_part"
    assert _run(FLOATING_STARTS, geometry=geometry) == []


def test_a_split_part_skipped_by_the_floating_check_gets_the_note() -> None:
    """#10180: a split fallback's edges are not checked, so no SB1001/SB1002 covers it."""
    geometry = geometry_of(cube())
    geometry = geometry.model_copy(
        update={
            "floating_checked": False,
            "floating_skipped": "open_part",
            "parts": [
                part.model_copy(update={"source": "split", "edges_checked": False})
                for part in geometry.parts
            ],
        }
    )
    [found] = _run(FLOATING_STARTS, geometry=geometry)
    assert (found.key, found.severity) == ("SB1005:not-checked", "info")
    assert "split mesh" in found.message
    assert found.evidence[0].value == "open_part"
    # #10745: it says which part, and what gives a closed one.
    [part] = geometry.parts
    assert f"part {part.part} ({part.colour})" in found.message
    assert "render the model again" in found.message
    assert found.location is not None and found.location.part == part.part


def test_the_note_names_why_the_render_kept_the_split_mesh() -> None:
    """#10747: the render's warning for the part says why it has no closed solid."""
    geometry = geometry_of(cube())
    geometry = geometry.model_copy(
        update={
            "floating_checked": False,
            "floating_skipped": "open_part",
            "parts": [
                part.model_copy(update={"source": "split", "edges_checked": False})
                for part in geometry.parts
            ],
        }
    )
    [part] = geometry.parts
    why = (
        "no closed solid (openscad timed out after 120s); too large to make from the whole "
        "model: 2500000 triangles, more than 2000000"
    )
    meta = output(colours=[part.colour]).model_copy(
        update={"warnings": [f"{part.colour}: {why}; {SPLIT_FALLBACK}"]}
    )

    [found] = _run(FLOATING_STARTS, geometry=geometry, output=meta)

    assert f"part {part.part} ({part.colour}: {why})" in found.message
    # The next render is past the same bound: only less detail gives a closed part.
    assert "render the model again" not in found.message
    assert "lower the model's detail ($fn or a resolution parameter)" in found.message


def test_a_split_part_whose_own_render_timed_out_is_told_to_render_again() -> None:
    """A timeout under load is one that a render on a quieter machine can pass."""
    geometry = geometry_of(cube())
    geometry = geometry.model_copy(
        update={
            "floating_checked": False,
            "floating_skipped": "open_part",
            "parts": [
                part.model_copy(update={"source": "split", "edges_checked": False})
                for part in geometry.parts
            ],
        }
    )
    [part] = geometry.parts
    meta = output(colours=[part.colour]).model_copy(
        update={"warnings": [f"{part.colour}: {_no_solid(_TIMED_OUT)}; {SPLIT_FALLBACK}"]}
    )

    [found] = _run(FLOATING_STARTS, geometry=geometry, output=meta)

    assert "render the model again" in found.message
    assert "lower the model's detail" not in found.message


_SPLIT_COLOURS = ("#FF0000", "#00FF00", "#0000FF")
#: The errors `render/runner.py` raises, so a reworded message fails these tests (#10785).
_TIMED_OUT = RenderTimeoutError(f"{TIMED_OUT} 120s", [])


def _exited(returncode: int) -> OpenSCADError:
    return OpenSCADError(exited_message(returncode), [], returncode)


def _no_solid(error: OpenSCADError) -> str:
    """Why a colour has no solid, as `render/solids.py` words it for ``error``."""
    return NO_SOLID.format(error=error)


def _split_note(warnings: list[str], *meshes: trimesh.Trimesh) -> str:
    """SB1005's note for ``meshes`` as split parts of colours of their own, with the
    render's ``warnings``; a ``{colour}`` in a warning names the matching part's colour."""
    geometry = analyze_geometry(
        [
            part(mesh, colour=colour, index=index)
            for index, (mesh, colour) in enumerate(zip(meshes, _SPLIT_COLOURS, strict=False), 1)
        ]
    )
    geometry = geometry.model_copy(
        update={
            "floating_checked": False,
            "floating_skipped": "open_part",
            "parts": [
                part.model_copy(update={"source": "split", "edges_checked": False})
                for part in geometry.parts
            ],
        }
    )
    colours = [part.colour for part in geometry.parts]
    meta = output(colours=colours).model_copy(
        update={
            "warnings": [
                warning.format(colour=colour)
                for warning, colour in zip(warnings, colours, strict=True)
            ]
        }
    )
    [found] = _run(FLOATING_STARTS, geometry=geometry, output=meta)
    return found.message


def test_a_split_part_whose_own_render_failed_is_told_to_fix_the_error() -> None:
    """#10752: an OpenSCAD error comes back on every render of the same source."""
    why = _no_solid(_exited(1))
    message = _split_note([f"{{colour}}: {why}; {SPLIT_FALLBACK}"], cube())

    assert why in message
    assert "fix the OpenSCAD error named for the colour in the model's source" in message
    assert "render the model again" not in message


def test_a_split_part_whose_openscad_a_signal_killed_is_told_to_render_again() -> None:
    """#10785: a kill (an out-of-memory kill on a busy worker) can pass on the next render."""
    why = _no_solid(_exited(-9))
    message = _split_note([f"{{colour}}: {why}; {SPLIT_FALLBACK}"], cube())

    assert why in message
    assert "render the model again" in message
    assert "fix the OpenSCAD error" not in message


def test_a_split_part_whose_own_solid_was_empty_is_told_the_colour_made_no_geometry() -> None:
    """#10752: an empty solid is empty on every render of the same source."""
    message = _split_note([f"{{colour}}: {EMPTY_SOLID}; {SPLIT_FALLBACK}"], cube())

    assert "the colour made no geometry of its own when rendered alone" in message
    assert "render the model again" not in message


def test_split_parts_with_different_reasons_get_each_fix_once() -> None:
    """#10752: each reason's fix, in a fixed order, once however many parts share it."""
    timed_out = f"{{colour}}: {_no_solid(_TIMED_OUT)}; {SPLIT_FALLBACK}"
    failed = f"{{colour}}: {_no_solid(_exited(1))}; {SPLIT_FALLBACK}"
    message = _split_note(
        [timed_out, failed, timed_out],
        cube(5),
        cube(5, at=(10, 0, 0)),
        cube(5, at=(20, 0, 0)),
    )

    assert message.count("render the model again") == 1
    assert message.count("fix the OpenSCAD error") == 1
    assert message.index("fix the OpenSCAD error") < message.index("render the model again")


def test_a_split_part_beside_a_checked_open_part_still_gets_the_note() -> None:
    """#10537: the open part's own SB1001 covers that part only, not a split part beside it."""
    geometry = geometry_of(open_box(), cube())
    [opened, split] = geometry.parts
    geometry = geometry.model_copy(
        update={
            "floating_checked": False,
            "floating_skipped": "open_part",
            "parts": [opened, split.model_copy(update={"source": "split", "edges_checked": False})],
        }
    )
    assert opened.edges_checked
    assert [
        found.location.part for found in _run(OPEN_EDGES, geometry=geometry) if found.location
    ] == [1]
    [found] = _run(FLOATING_STARTS, geometry=geometry)
    assert (found.key, found.severity) == ("SB1005:not-checked", "info")
    assert found.evidence[0].value == "open_part"


def _round(radius: float, height: float, at: tuple[float, float, float], sections: int) -> Any:
    mesh = trimesh.creation.cylinder(radius=radius, height=height, sections=sections)
    mesh.apply_translation(np.array(at) + np.array([0, 0, height / 2]))
    return mesh


def _seam_geometry(*more: trimesh.Trimesh) -> GeometryAnalysis:
    """A cube with a round ledge, and a round part of another colour that starts in
    mid-air against the ledge (#10250)."""
    ledge = cast(
        trimesh.Trimesh,
        trimesh.util.concatenate([cube(20.0), _round(4, 5, (20, 10, 5), 256), *more]),
    )
    return analyze_geometry(
        [
            part(ledge, colour="#CC0000", index=1),
            part(_round(0.5, 1, (24.5, 10, 5), 96), colour="#000080", index=2),
        ]
    )


def test_a_start_that_holds_only_to_the_colour_beside_it_is_a_finding_of_its_own() -> None:
    """#10250: the slicer warned of floating regions and SB1005 listed nothing."""
    [found] = _run(FLOATING_STARTS, geometry=_seam_geometry())
    assert (found.key, found.severity) == ("SB1005:seam", "warning")
    assert found.message.startswith(
        "1 place where one colour starts with nothing under it and holds only to the "
        "colour beside it"
    )
    assert found.why is not None and "simplifies its outline" in found.why
    assert "the slicer's warning is the one to go by" in found.why
    location = found.location
    assert location is not None and location.places_total == 1
    [place] = location.places
    assert place.height_mm == pytest.approx(5.0)
    assert place.centre[:2] == pytest.approx((24.5, 10), abs=0.1)
    values = {row.label: row.value for row in found.evidence}
    assert values["starts beside another colour"] == 1
    assert [fix.id for fix in found.fixes] == ["enable-support"]


def test_floating_starts_and_seams_are_counted_apart() -> None:
    floats, seams = _run(FLOATING_STARTS, geometry=_seam_geometry(_slab((2, 2, 1), (30, 3, 5))))
    assert (floats.key, seams.key) == ("SB1005", "SB1005:seam")
    assert floats.message.startswith("1 place in the model starts in mid-air")
    assert floats.location is not None and floats.location.places_total == 1
    assert seams.location is not None and seams.location.places_total == 1


def test_a_floating_finding_says_the_slicers_warning_decides_where_they_differ() -> None:
    [found] = _run(FLOATING_STARTS, geometry=_floating_geometry())
    assert found.why is not None
    assert "the slicer's warning is the one to go by" in found.why


def test_a_model_that_rests_on_itself_has_no_floating_finding() -> None:
    assert _run(FLOATING_STARTS, geometry=geometry_of(tee())) == []


def test_specks_in_a_part_are_a_suggestion_on_that_part() -> None:
    mesh = cast(
        trimesh.Trimesh,
        trimesh.util.concatenate([cube(), cube(size=0.1, at=(20, 0, 0))]),
    )
    [found] = _run(LOOSE_PIECES, geometry=geometry_of(mesh))
    assert (found.id, found.key, found.severity) == ("SB1006", "SB1006:part-1", "info")
    assert "1 loose piece under 0.035 mm\u00b3" in found.message
    assert found.location is not None and found.location.bbox is not None
    assert found.location.bbox.size[0] == pytest.approx(0.1)
    assert _run(LOOSE_PIECES, geometry=geometry_of(cube())) == []


# --- SB2001-SB2003 ------------------------------------------------------------------


def test_silk_by_preset_name_proposes_the_guides_values_per_slot() -> None:
    [found] = _run(SILK_GLOSS, filaments=[silk_slot(2), basic_slot(1)])
    assert found.id == "SB2001" and found.severity == "info"
    [fix] = found.fixes
    lines = {(c.target, c.setting, c.slot_id): c.proposed for c in fix.changes}
    assert lines == {
        ("process_overrides", "outer_wall_speed", None): 50,
        ("filament_overrides", "nozzle_temperature", 2): 235,
        ("filament_overrides", "nozzle_temperature_initial_layer", 2): 235,
    }
    # Every value is covered by a source that says it supports that setting.
    for line in fix.changes:
        assert any(line.setting in source.supports for source in line.sources)
    assert len(fix.blockers) == 1


def test_silk_by_subtype_counts_and_a_basic_pla_does_not() -> None:
    silk = basic_slot().model_copy(update={"subtype": "Silk+", "preset_name": None})
    assert _run(SILK_GLOSS, filaments=[silk])
    assert _run(SILK_GLOSS, filaments=[basic_slot()]) == []


def test_silk_by_its_preset_name_counts_whatever_the_subtype() -> None:
    slot = basic_slot().model_copy(update={"subtype": None, "preset_name": "Bambu PLA Silk"})
    assert _run(SILK_GLOSS, filaments=[slot])


@pytest.mark.parametrize(("nozzle", "hits"), [("0.4", 0), ("0.2", 0), ("0.6", 1), ("0.8", 1)])
def test_silk_on_a_large_nozzle_is_a_warning(nozzle: str, hits: int) -> None:
    found = _run(
        SILK_NOZZLE,
        filaments=[silk_slot(3)],
        request=AnalysisRequest(choices=choices(nozzle)),
    )
    assert len(found) == hits
    assert all(row.severity == "warning" and row.slots == [3] for row in found)


@pytest.mark.parametrize(
    ("bed", "hits"),
    [("Supertack Plate", 1), ("Cool Plate (SuperTack)", 1), ("Textured PEI Plate", 0)],
)
def test_silk_on_supertack_in_either_spelling(bed: str, hits: int) -> None:
    found = _run(
        SILK_PLATE,
        filaments=[silk_slot()],
        request=AnalysisRequest(choices=choices(bed_type=bed)),
    )
    assert len(found) == hits


def test_silk_petg_is_not_silk_pla() -> None:
    slot = silk_slot().model_copy(update={"material": "PETG"})
    assert _run(SILK_GLOSS, filaments=[slot]) == []


# --- SB3002 -------------------------------------------------------------------------


def _options(remaining: float | None, used: float | None) -> FilamentOptions:
    return FilamentOptions(
        library_file_id=41,
        printer_id=1,
        slots=[SlotNeed(slot_id=1, material="PLA", used_grams=used)],
        spools=[SpoolOption(spool_id=2, material="PLA", remaining_g=remaining)],
    )


PLAN = FilamentPlan(slots=[SlotChoice(slot_id=1, spool_id=2)])


def test_less_left_than_the_copies_need_is_a_warning_with_the_figures() -> None:
    [found] = _run(
        LOW_FILAMENT,
        filament_options=_options(remaining=30, used=20),
        request=AnalysisRequest(filament_plan=PLAN, copies=2),
    )
    assert found.key == "SB3002:slot-1"
    assert found.severity == "warning"
    figures = {e.label: e.value for e in found.evidence}
    assert figures == {"remaining": 30, "needed per copy": 20, "copies": 2}


def test_a_shared_spools_shortfall_shows_what_the_slots_need_together() -> None:
    """#2851: each slot's own 20 g fits in 30 g; the evidence has to show the 40 g."""
    options = FilamentOptions(
        library_file_id=41,
        printer_id=1,
        slots=[
            SlotNeed(slot_id=1, material="PLA", used_grams=20),
            SlotNeed(slot_id=2, material="PLA", used_grams=20),
        ],
        spools=[SpoolOption(spool_id=2, material="PLA", remaining_g=30)],
    )
    plan = FilamentPlan(
        slots=[SlotChoice(slot_id=1, spool_id=2), SlotChoice(slot_id=2, spool_id=2)]
    )
    found = _run(
        LOW_FILAMENT, filament_options=options, request=AnalysisRequest(filament_plan=plan)
    )
    assert [f.key for f in found] == ["SB3002:slot-1", "SB3002:slot-2"]
    figures = {e.label: e.value for e in found[0].evidence}
    assert figures["needed with the other slots on this spool"] == 40
    assert figures["slots on this spool"] == "1, 2"


def test_unknown_grams_decline_to_judge() -> None:
    assert (
        _run(
            LOW_FILAMENT,
            filament_options=_options(remaining=1, used=None),
            request=AnalysisRequest(filament_plan=PLAN),
        )
        == []
    )


# --- SB4001 -------------------------------------------------------------------------


def test_a_model_taller_than_the_printer_is_a_plate_error() -> None:
    [found] = _run(PLATE_FIT, output=output(size=(10, 10, 400)))
    assert found.severity == "error"
    assert "Z 400.0 mm > 325.0 mm" in found.message


def test_a_small_model_fits() -> None:
    assert _run(PLATE_FIT, output=output()) == []


def test_room_for_the_prime_tower_is_checked_for_multi_colour() -> None:
    size = (300, 300, 10)
    assert _run(PLATE_FIT, output=output(size=size, colours=["#FF0000"])) == []
    [found] = _run(PLATE_FIT, output=output(size=size, colours=["#FF0000", "#00FF00"]))
    assert any(e.label == "placement" for e in found.evidence)


def _two_plates(path: Path, lid: float) -> Path:
    """Plate 1 a 10 mm cube, plate 2 a ``lid`` mm one: the model's box spans both."""
    write_plates_3mf(
        [PlateParts((part(cube()),), (1,)), PlateParts((part(cube(lid)),), (1,))],
        ["#FF0000"],
        path,
        thumbnails=None,
    )
    return path


def test_a_multi_plate_output_is_checked_plate_by_plate(tmp_path: Path) -> None:
    # Both plates fit an A1 mini even though the whole output's box would not.
    fits = _two_plates(tmp_path / "fits.3mf", lid=150)
    wide = output(size=(400, 150, 150))
    mini = plate_for("A1 mini")
    assert _run(PLATE_FIT, output=wide, model_3mf=fits, plate=mini) == []

    too_big = _two_plates(tmp_path / "big.3mf", lid=200)
    [found] = _run(PLATE_FIT, output=wide, model_3mf=too_big, plate=mini)
    assert {e.label: e.value for e in found.evidence}["plates"] == 2
    assert any(e.label == "placement" for e in found.evidence)


def test_plate_fit_lays_out_only_a_multi_plate_file_and_once_per_choice(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#10289: each read of the dialog's checks laid the whole file out again (2.2 s to
    2.5 s of a 741,040-triangle file's answer, measured 2026-12-11), also for a file of
    one plate, whose layout answers nothing the check uses. A multi-plate file is laid
    out once per file, plate and tower choice."""
    laid: list[str | None] = []
    real = builtin.replate_3mf  # type: ignore[attr-defined]

    def counted(payload: bytes, plate: PlateGeometry, **named: Any) -> bytes:
        laid.append(plate.model)
        return real(payload, plate, **named)

    monkeypatch.setattr(builtin, "replate_3mf", counted)
    one = tmp_path / "one.3mf"
    write_plates_3mf([single_plate([part(cube())])], ["#FF0000"], one, thumbnails=None)
    assert _run(PLATE_FIT, output=output(), model_3mf=one) == []
    assert laid == []

    wide = output(size=(400, 150, 150))
    mini = plate_for("A1 mini")
    too_big = _two_plates(tmp_path / "big.3mf", lid=200)
    for _ in range(3):
        [found] = _run(PLATE_FIT, output=wide, model_3mf=too_big, plate=mini)
        assert any(e.label == "placement" for e in found.evidence)
    assert laid == [mini.model]
    # Another plate, or another file, is laid out again.
    _run(PLATE_FIT, output=wide, model_3mf=too_big, plate=plate_for("H2C"))
    _run(PLATE_FIT, output=wide, model_3mf=_two_plates(tmp_path / "fits.3mf", lid=150), plate=mini)
    assert laid == [mini.model, plate_for("H2C").model, mini.model]


def _crowded() -> list[ColourPart]:
    """Two colours over nearly all of the H2C's reachable area: no room for a tower."""
    return [part(cube_of(290, 300, 4)), part(cube_of(2, 2, 2), "#00FF00", 2)]


def cube_of(x: float, y: float, z: float) -> trimesh.Trimesh:
    box: trimesh.Trimesh = trimesh.creation.box(extents=(x, y, z))
    box.apply_translation(np.array([x, y, z]) / 2)
    return box


TOWER_ON = AnalysisRequest(prime_tower=PrimeTowerChoice(enabled=True))
CROWDED = output(size=(290, 300, 4), colours=["#FF0000", "#00FF00"])


def test_a_one_plate_file_with_the_tower_off_keeps_no_room_for_one(tmp_path: Path) -> None:
    """#3770: an Arrange packed with the tower off fits without one, as the send judges."""
    off = tmp_path / "off.3mf"
    write_plates_3mf(
        [single_plate(_crowded())],
        ["#FF0000", "#00FF00"],
        off,
        thumbnails=None,
        plate=plate_for("H2C"),
        prime_tower=False,
    )
    assert _run(PLATE_FIT, output=CROWDED, model_3mf=off) == []
    # The file is what says so: without it, the colours keep room for a tower.
    [found] = _run(PLATE_FIT, output=CROWDED)
    assert any(e.label == "placement" for e in found.evidence)
    # A print that turns the tower on gets room for it, so the plate does not fit.
    [found] = _run(PLATE_FIT, output=CROWDED, model_3mf=off, request=TOWER_ON)
    assert any(e.label == "placement" for e in found.evidence)


def test_a_multi_plate_file_with_the_tower_off_gets_room_when_the_print_turns_it_on(
    tmp_path: Path,
) -> None:
    off = tmp_path / "off.3mf"
    write_plates_3mf(
        [PlateParts((part(cube()),), (1,)), PlateParts(tuple(_crowded()), (1, 2))],
        ["#FF0000", "#00FF00"],
        off,
        thumbnails=None,
        plate=plate_for("H2C"),
        prime_tower=False,
    )
    assert _run(PLATE_FIT, output=CROWDED, model_3mf=off) == []
    [found] = _run(PLATE_FIT, output=CROWDED, model_3mf=off, request=TOWER_ON)
    assert {e.label: e.value for e in found.evidence}["plates"] == 2
    assert "prime tower" in found.message


def _four_filaments(path: Path) -> Path:
    """A ScadBuddy-laid-out H2C file that lists four filaments for a 300 x 265 mm plate
    of two colours. 300 x 265 mm leaves room for a two-filament tower, not for a
    four-filament one."""
    write_plates_3mf(
        [single_plate([part(cube_of(300, 265, 4)), part(cube_of(2, 2, 2), "#00FF00", 2)])],
        ["#FF0000", "#00FF00", "#0000FF", "#FFFF00"],
        path,
        thumbnails=None,
        plate=plate_for("H2C"),
    )
    return path


TWO_COLOURS = output(size=(300, 265, 4), colours=["#FF0000", "#00FF00"])


def test_an_author_file_sizes_the_tower_from_the_plates_own_filaments(tmp_path: Path) -> None:
    """#6770, #8237: the send sizes an author's tower from the filaments the plate prints
    with (`send.plate_filaments`), else from every `filament_colour` the file lists
    (`send.file_tower`), so plate fit does too. A painted plate's filaments cannot be
    read, so it is judged with every filament the file lists."""
    written = _four_filaments(tmp_path / "four.3mf")
    author = tmp_path / "author.3mf"
    author.write_bytes(_restated(written.read_bytes(), print_settings_id=["0.20mm Standard"]))
    assert layout_of(author.read_bytes()) == "author"
    assert _run(PLATE_FIT, output=TWO_COLOURS) == []
    assert _run(PLATE_FIT, output=TWO_COLOURS, model_3mf=author) == []
    painted = tmp_path / "painted.3mf"
    painted.write_bytes(_painted(author.read_bytes()))
    assert layout_of(painted.read_bytes()) == "author"
    [found] = _run(PLATE_FIT, output=TWO_COLOURS, model_3mf=painted)
    assert any(e.label == "placement" for e in found.evidence)


def test_a_scadbuddy_file_sizes_the_tower_from_its_colours(tmp_path: Path) -> None:
    """#6770: a file that ScadBuddy laid out goes through `replate_3mf`, which sizes the
    tower from the plate's own parts, not from every filament the file lists."""
    written = _four_filaments(tmp_path / "four.3mf")
    assert layout_of(written.read_bytes()) == "scadbuddy"
    assert _run(PLATE_FIT, output=TWO_COLOURS, model_3mf=written) == []


def test_no_sparse_layers_is_read_from_the_print_not_the_file(tmp_path: Path) -> None:
    """The slice's process preset replaces the file's "No sparse layers" (every BBL
    preset states "0"; preview slice 576, prod, 2026-12-02), so a file that states "1"
    with objects taller than the H2C's gantry rod clearance, and too deep to leave the
    tower a spot out of their Y band, fits. A print that asks for the option does not,
    whoever laid the file out."""
    h2c = plate_for("H2C")
    written = tmp_path / "deep.3mf"
    write_plates_3mf(
        [single_plate([part(cube_of(100, 300, 50.4)), part(cube_of(2, 2, 2), "#00FF00", 2)])],
        ["#FF0000", "#00FF00"],
        written,
        thumbnails=None,
        plate=h2c,
    )
    scadbuddy = tmp_path / "scadbuddy.3mf"
    scadbuddy.write_bytes(_restated(written.read_bytes(), wipe_tower_no_sparse_layers=["1"]))
    author = tmp_path / "author.3mf"
    author.write_bytes(
        _restated(
            written.read_bytes(),
            wipe_tower_no_sparse_layers=["1"],
            print_settings_id=["0.20mm Standard"],
        )
    )
    deep = output(size=(100, 300, 50.4), colours=["#FF0000", "#00FF00"])
    asked = AnalysisRequest(prime_tower=PrimeTowerChoice(enabled=True, no_sparse_layers=True))
    for path in (scadbuddy, author):
        assert _run(PLATE_FIT, output=deep, model_3mf=path, plate=h2c) == []
        [found] = _run(PLATE_FIT, output=deep, model_3mf=path, plate=h2c, request=asked)
        assert "gantry rod" in str({e.label: e.value for e in found.evidence}["placement"])


def test_no_sparse_layers_is_read_from_the_template_as_the_send_reads_it(tmp_path: Path) -> None:
    """A template whose ``print_settings`` state "No sparse layers" (the bundled
    name-keychain's) slices with it, so the send lays the copy out with the keep-out and
    rod band and refuses a plate that leaves the tower no room. Plate fit reads the same
    layers (`prime_tower.slice_no_sparse`): the template's, then the print's choice, then
    its process overrides."""
    h2c = plate_for("H2C")
    written = tmp_path / "deep.3mf"
    write_plates_3mf(
        [single_plate([part(cube_of(100, 300, 50.4)), part(cube_of(2, 2, 2), "#00FF00", 2)])],
        ["#FF0000", "#00FF00"],
        written,
        thumbnails=None,
        plate=h2c,
    )
    deep = output(size=(100, 300, 50.4), colours=["#FF0000", "#00FF00"])
    template = {"wipe_tower_no_sparse_layers": "1"}

    def send(request: AnalysisRequest, settings: dict[str, str]) -> None:
        replate_3mf(written.read_bytes(), h2c, no_sparse_layers=slice_no_sparse(request, settings))

    [found] = _run(PLATE_FIT, output=deep, model_3mf=written, plate=h2c, print_settings=template)
    assert "gantry rod" in str({e.label: e.value for e in found.evidence}["placement"])
    with pytest.raises(PlateFitError, match="gantry rod"):
        send(AnalysisRequest(), template)

    # With no template setting, both pass.
    assert _run(PLATE_FIT, output=deep, model_3mf=written, plate=h2c) == []
    send(AnalysisRequest(), {})

    # The run's own process override wins over the template's, for both.
    off = AnalysisRequest(process_overrides={"wipe_tower_no_sparse_layers": "0"})
    fits = _run(
        PLATE_FIT, output=deep, model_3mf=written, plate=h2c, request=off, print_settings=template
    )
    assert fits == []
    send(off, template)


def test_plate_fit_sizes_the_tower_with_the_side_scrape_as_the_print_check_does() -> None:
    """#9639: the print check grows the tower by its side scrape
    (`tower_check.chosen_tower`; ``prime_tower_side_scrape_margin`` in
    ``src/libslic3r/GCode/WipeTower.cpp`` at v02.09.02.62), so plate fit does too. A
    300 x 268 mm two-colour model on the H2C leaves the tower room with the scrape off,
    and not with a 10.2 mm scrape, whether the print's overrides or the template's
    ``print_settings`` turn it on."""
    h2c = plate_for("H2C")
    wide = output(size=(300, 268, 4), colours=["#FF0000", "#00FF00"])
    scrape = {
        "prime_tower_side_scrape": "1",
        "prime_tower_side_scrape_wall_gap": "0.2",
        "prime_tower_side_scrape_length": "10",
    }
    assert _run(PLATE_FIT, output=wide, plate=h2c) == []
    [found] = _run(
        PLATE_FIT, output=wide, plate=h2c, request=AnalysisRequest(process_overrides={**scrape})
    )
    assert "prime tower" in str({e.label: e.value for e in found.evidence}["placement"])
    [found] = _run(PLATE_FIT, output=wide, plate=h2c, print_settings=scrape)
    assert "prime tower" in str({e.label: e.value for e in found.evidence}["placement"])
    # The print's override turns the template's scrape off again.
    off = AnalysisRequest(process_overrides={"prime_tower_side_scrape": "0"})
    assert _run(PLATE_FIT, output=wide, plate=h2c, request=off, print_settings=scrape) == []


def test_plate_fit_sizes_the_tower_with_the_width_and_rib_wall_as_the_print_check_does() -> None:
    """#9803: plate fit sizes the tower with ``prime_tower_rib_wall`` and
    ``prime_tower_width`` from the print's overrides or the template's ``print_settings``
    (`tower_check.chosen_tower`, as the print check does). On the H2C a two-colour
    rib-wall tower is about 41.5 mm square with its brim; with the rib wall off it is
    ``prime_tower_width`` wide and shallower (`plate.tower_footprint`)."""
    h2c = plate_for("H2C")
    colours = ["#FF0000", "#00FF00"]
    rib_off = {"prime_tower_rib_wall": "0"}
    # 300 x 280 mm: no room for the square rib-wall tower; room for a 60 mm wide one.
    deep = output(size=(300, 280, 4), colours=colours)
    [found] = _run(PLATE_FIT, output=deep, plate=h2c)
    assert "prime tower" in str({e.label: e.value for e in found.evidence}["placement"])
    request = AnalysisRequest(process_overrides={**rib_off})
    assert _run(PLATE_FIT, output=deep, plate=h2c, request=request) == []
    assert _run(PLATE_FIT, output=deep, plate=h2c, print_settings=rib_off) == []
    # 300 x 290 mm: room for a 60 mm wide tower, not for a deeper 35 mm wide one. The
    # width counts only with the rib wall off.
    deeper = output(size=(300, 290, 4), colours=colours)
    assert _run(PLATE_FIT, output=deeper, plate=h2c, print_settings=rib_off) == []
    narrow = AnalysisRequest(process_overrides={"prime_tower_width": "35"})
    [found] = _run(PLATE_FIT, output=deeper, plate=h2c, request=narrow, print_settings=rib_off)
    assert "prime tower" in str({e.label: e.value for e in found.evidence}["placement"])
    both = AnalysisRequest(process_overrides={**rib_off, "prime_tower_width": "35"})
    assert len(_run(PLATE_FIT, output=deeper, plate=h2c, request=both)) == 1


# --- the runner ---------------------------------------------------------------------


def test_an_analyzer_missing_an_input_is_skipped_saying_why() -> None:
    ctx = context()
    ctx.unavailable["geometry"] = "this configuration has not been rendered yet"
    diagnostics, skipped = run_checks(ctx, [OVERHANGS])
    assert diagnostics == []
    [row] = skipped
    assert row.id == "SB1003"
    assert row.missing[0].reason == "this configuration has not been rendered yet"


def test_a_crashing_analyzer_is_itself_a_diagnostic() -> None:
    def boom(ctx: object, analyzer: Analyzer) -> list[AnalyzerDiagnostic]:
        raise RuntimeError("bad")

    broken = Analyzer(
        id="SB9999",
        name="broken",
        title="Broken",
        severity="info",
        category="geometry",
        description="",
        sources=OVERHANGS.sources,
        check=boom,
    )
    diagnostics, _ = run_checks(context(), [broken])
    [found] = diagnostics
    assert (found.id, found.key, found.severity) == ("SB0001", "SB0001:SB9999", "warning")
    assert "RuntimeError" in found.message


def test_every_bundled_analyzer_has_a_unique_id() -> None:
    ids = [analyzer.id for analyzer in builtin.BUILTIN]
    assert len(ids) == len(set(ids))


def test_the_tower_is_sized_by_the_outputs_colours() -> None:
    """#6735: an eight-colour tower on the H2C is 65 mm square, past the 60 mm square
    reserved before, so a 300 x 245 mm plate that fits two colours does not fit eight."""
    size = (300, 245, 10)
    assert _run(PLATE_FIT, output=output(size=size, colours=["#FF0000", "#00FF00"])) == []
    eight = [f"#0000{n:02X}" for n in range(8)]
    [found] = _run(PLATE_FIT, output=output(size=size, colours=eight))
    assert any(e.label == "placement" for e in found.evidence)
