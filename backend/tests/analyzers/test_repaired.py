"""`analyzers/repaired.py` `judge_repaired`: which mesh the checks judge for each end of
the print's mesh repair (#10218)."""

from __future__ import annotations

import tempfile
from contextlib import AsyncExitStack
from pathlib import Path
from typing import Any, cast, get_args

import pytest

from scadbuddy.analyzers import repaired as repaired_module
from scadbuddy.analyzers.context import AnalysisRequest
from scadbuddy.analyzers.repaired import REPAIR_PENDING, REPAIR_UNREAD, judge_repaired
from scadbuddy.bambuddy.print_run import RepairChecked
from scadbuddy.bambuddy.print_source import PrintSource
from scadbuddy.render.bambu3mf import write_bambu_3mf
from scadbuddy.render.repair import FileSkip, RepairReport

from .conftest import context, cube, geometry_of, part

AS_FOUND = geometry_of(cube())


def _repaired_file() -> bytes:
    with tempfile.TemporaryDirectory() as folder:
        path = Path(folder) / "model.3mf"
        write_bambu_3mf([part(cube(size=4.0))], path, thumbnails=None)
        return path.read_bytes()


REPAIRED = _repaired_file()

#: Every end of `bambuddy/print_run.py` `check_repair`, and what the analyzers then say:
#: the report's `mesh`, its `mesh_skipped`, whether the checks have a geometry, and the
#: reason when they have none.
OUTCOMES: list[tuple[str, RepairChecked, str, str | None, bool, str | None]] = [
    ("no file to repair", RepairChecked(), "as_found", None, True, None),
    ("the repair runs", RepairChecked(pending=True), "repair_pending", None, False, REPAIR_PENDING),
    (
        "repaired and changed",
        RepairChecked(RepairReport(changed=True), False, REPAIRED),
        "repaired",
        None,
        True,
        None,
    ),
    (
        "repaired, too large to keep",
        RepairChecked(RepairReport(changed=True), False, None),
        "repair_unread",
        None,
        False,
        REPAIR_UNREAD,
    ),
    (
        "ran, nothing to repair",
        RepairChecked(RepairReport(), False, REPAIRED),
        "repaired",
        None,
        True,
        None,
    ),
    *[
        (
            f"not run: {skip}",
            RepairChecked(RepairReport(skipped=skip), False, None),
            "not_repaired",
            skip,
            True,
            None,
        )
        for skip in get_args(FileSkip)
    ],
]


@pytest.mark.parametrize(
    ("checked", "mesh", "skipped", "has_geometry", "reason"),
    [row[1:] for row in OUTCOMES],
    ids=[row[0] for row in OUTCOMES],
)
async def test_the_checks_say_which_mesh_they_judged(
    monkeypatch: pytest.MonkeyPatch,
    checked: RepairChecked,
    mesh: str,
    skipped: str | None,
    has_geometry: bool,
    reason: str | None,
) -> None:
    async def check(*args: Any) -> RepairChecked:
        return checked

    monkeypatch.setattr(repaired_module, "check_repair", check)
    repaired_module.forget_analyses()
    judged = context(geometry=AS_FOUND, request=AnalysisRequest(repair_mesh=True))
    async with AsyncExitStack() as stack:
        await judge_repaired(judged, None, cast(PrintSource, None), stack=stack)

    assert judged.mesh == mesh
    assert judged.mesh_skipped == skipped
    assert (judged.geometry is not None) is has_geometry
    assert judged.unavailable.get("geometry") == reason
    if mesh == "repaired" and checked.report is not None and checked.report.changed:
        assert judged.geometry is not AS_FOUND  # the repaired copy's own analysis
    elif has_geometry:
        assert judged.geometry is AS_FOUND


async def test_a_request_without_the_repair_is_judged_as_found(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def check(*args: Any) -> RepairChecked:
        raise AssertionError("no repair is asked for")

    monkeypatch.setattr(repaired_module, "check_repair", check)
    judged = context(geometry=AS_FOUND)
    async with AsyncExitStack() as stack:
        await judge_repaired(judged, None, cast(PrintSource, None), stack=stack)
    assert (judged.mesh, judged.mesh_skipped, judged.geometry) == ("as_found", None, AS_FOUND)


def test_the_report_says_where_its_places_are_on_the_plate_preview() -> None:
    # #10230: the plate and the move that takes the findings' places onto its preview mesh.
    from scadbuddy.analyzers.runner import build_report
    from tests.analyzers.conftest import context, cube, geometry_of

    placed = geometry_of(cube()).model_copy(update={"placed_offset": (103.0, 118.0, 0.0)})
    report = build_report(context(geometry=placed), [], detail="simple")
    assert report.mesh_frame is not None
    assert (report.mesh_frame.plate, report.mesh_frame.offset) == (1, (103.0, 118.0, 0.0))
    unplaced = geometry_of(cube())
    assert build_report(context(geometry=unplaced), [], detail="simple").mesh_frame is None
    assert build_report(context(), [], detail="simple").mesh_frame is None
