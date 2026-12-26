"""`analyzers/repaired.py` `judge_repaired`: which mesh the checks judge for each end of
the print's mesh repair (#10218)."""

from __future__ import annotations

import asyncio
import tempfile
from collections.abc import Iterator
from concurrent.futures import Future, ThreadPoolExecutor
from contextlib import AsyncExitStack
from pathlib import Path
from typing import Any, cast, get_args

import pytest

from scadbuddy.analyzers import repaired as repaired_module
from scadbuddy.analyzers.context import AnalysisContext, AnalysisRequest
from scadbuddy.analyzers.repaired import (
    REPAIR_PENDING,
    REPAIR_UNREAD,
    LibraryRead,
    judge_repaired,
)
from scadbuddy.bambuddy.print_run import RepairChecked
from scadbuddy.bambuddy.print_source import PrintSource
from scadbuddy.render import view_child
from scadbuddy.render.bambu3mf import write_bambu_3mf
from scadbuddy.render.geometry import GeometryAnalysis
from scadbuddy.render.repair import FileSkip, RepairReport
from scadbuddy.render.view_child import ViewChildren, use_view_children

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


@pytest.fixture
def children(monkeypatch: pytest.MonkeyPatch) -> Iterator[ViewChildren]:
    """This process's view children, used for a file of any size."""
    monkeypatch.setattr(view_child, "THREAD_VIEW_BYTES", 0)
    made = ViewChildren()
    before = use_view_children(made)
    yield made
    use_view_children(before)
    made.close()


async def _library_copy_judged(monkeypatch: pytest.MonkeyPatch) -> AnalysisContext:
    """A context judged on the repaired copy of a library file."""

    async def check(*args: Any) -> RepairChecked:
        return RepairChecked(RepairReport(changed=True), False, REPAIRED)

    monkeypatch.setattr(repaired_module, "check_repair", check)
    judged = context(geometry=AS_FOUND, request=AnalysisRequest(repair_mesh=True))
    async with AsyncExitStack() as stack:
        await judge_repaired(
            judged, None, cast(PrintSource, None), library=LibraryRead(), stack=stack
        )
    return judged


async def test_a_library_files_repaired_copy_is_measured_in_a_child_once(
    monkeypatch: pytest.MonkeyPatch, children: ViewChildren
) -> None:
    repaired_module.forget_analyses()
    both = await asyncio.gather(*(_library_copy_judged(monkeypatch) for _ in range(2)))
    later = await _library_copy_judged(monkeypatch)
    want = view_child.view_of("analysis", REPAIRED, 1, None)
    assert [judged.geometry for judged in (*both, later)] == [want] * 3
    assert children.started == 1


async def test_a_library_files_repaired_copy_that_waits_for_its_child_holds_no_thread(
    monkeypatch: pytest.MonkeyPatch, children: ViewChildren
) -> None:
    """#11702: a few such checks took the threads of every other `asyncio.to_thread`."""
    repaired_module.forget_analyses()
    asyncio.get_running_loop().set_default_executor(ThreadPoolExecutor(1))
    queued: Future[bytes | GeometryAnalysis] = Future()
    asked: list[str] = []

    def submit(kind: str, *_: object) -> Future[bytes | GeometryAnalysis]:
        asked.append(kind)
        return queued

    monkeypatch.setattr(children, "submit", submit)
    judging = asyncio.create_task(_library_copy_judged(monkeypatch))
    try:
        while not asked:
            await asyncio.sleep(0.01)
        assert await asyncio.wait_for(asyncio.to_thread(lambda: "free"), 10) == "free"
    finally:
        queued.set_result(AS_FOUND)
    assert (await judging).geometry is AS_FOUND
    assert asked == ["analysis"]


async def test_a_library_files_repaired_copy_past_the_childs_memory_says_so(
    monkeypatch: pytest.MonkeyPatch, children: ViewChildren
) -> None:
    repaired_module.forget_analyses()
    refused: Future[bytes | GeometryAnalysis] = Future()
    refused.set_exception(MemoryError())
    monkeypatch.setattr(children, "submit", lambda *_: refused)
    judged = await _library_copy_judged(monkeypatch)
    assert judged.geometry is None
    assert "ran out of memory" in judged.unavailable["geometry"]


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
