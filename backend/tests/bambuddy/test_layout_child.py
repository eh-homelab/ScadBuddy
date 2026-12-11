"""A layout in a process of its own (#10237): `bambuddy/layout_child.py` `ChildLayouts`,
the print worker's `send.use_layouts`. The layout's memory goes back to the pod with the
child, so a worker that lays out file after file stays level."""

from __future__ import annotations

import asyncio
import json
import os
import signal
import subprocess
import sys
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import pytest
import trimesh
from fastapi import status

from scadbuddy.bambuddy import file_slots, layout_child
from scadbuddy.bambuddy.errors import PLATE_FIT_PROBLEM
from scadbuddy.bambuddy.file_slots import LoopGate, holding_a_file
from scadbuddy.bambuddy.layout_child import (
    LAYOUT_STOPPED_PROBLEM,
    ChildLayouts,
    LayoutChildFailedError,
    LayoutRaisedError,
    LayoutsBusyError,
)
from scadbuddy.bambuddy.send import (
    MeshRepairNotRunError,
    Target,
    _laid_out_for,
    laid_out_for,
    use_layouts,
)
from scadbuddy.core.problems import ApiError
from scadbuddy.render import repair
from scadbuddy.render.bambu3mf import FilamentMap, write_bambu_3mf
from scadbuddy.render.plate import plate_for
from scadbuddy.render.repair import RepairReport, RepairUnavailableError
from scadbuddy.render.split import ColourPart
from scadbuddy.render.thumbnail import render_plate_thumbnails

H2C = Target(plate_for("Bambu Lab H2C"), "0.4", ("#101010", "#F0F0F0"))
BACKEND = Path(__file__).resolve().parents[2]


def _three_mf(path: Path, *parts: ColourPart) -> bytes:
    write_bambu_3mf(
        list(parts), path, thumbnails=render_plate_thumbnails(list(parts)), model_name="part"
    )
    return path.read_bytes()


def _boxes(size: float = 10.0) -> tuple[ColourPart, ColourPart]:
    top = trimesh.creation.box(extents=(2, 2, 2))
    top.apply_translation((0, 0, 3))
    return (
        ColourPart(1, "Color 1", "#FF6AC1", trimesh.creation.box(extents=(size, size, 4))),
        ColourPart(2, "Color 2", "#1F6FEB", top),
    )


@pytest.fixture
def payload(tmp_path: Path) -> bytes:
    return _three_mf(tmp_path / "part.3mf", *_boxes())


@pytest.fixture
def layouts(tmp_path: Path) -> Iterator[ChildLayouts]:
    jobs = tmp_path / "jobs"
    jobs.mkdir()
    own = ChildLayouts(directory=jobs)
    replaced = use_layouts(own)
    try:
        yield own
    finally:
        use_layouts(replaced)


def _jobs(layouts: ChildLayouts) -> list[Path]:
    assert layouts._directory is not None
    return list(layouts._directory.iterdir())


async def test_a_childs_layout_is_the_threads_layout(payload: bytes, layouts: ChildLayouts) -> None:
    laid = await laid_out_for(payload, H2C)

    assert laid == _laid_out_for(payload, H2C)
    assert laid != payload
    # The job's directory, with the file in it, is gone with the child.
    assert _jobs(layouts) == []


async def test_every_field_of_a_target_reaches_the_child() -> None:
    """The target crosses as JSON, checked against its types on the child's side."""
    full = Target(
        plate_for("Bambu Lab H2C"),
        "0.4",
        ("#101010", "#F0F0F0"),
        ("1", "0"),
        ("Standard", "High Flow"),
        FilamentMap(("1", "2"), ("0", "1"), pinned=True),
        ((1, (("wall_loops", "3"),)),),
        True,
        (("print_sequence", "by object"),),
        True,
        True,
    )

    sent = layout_child._TARGET.dump_json(full)

    assert layout_child._TARGET.validate_json(sent) == full


async def test_a_file_the_layout_leaves_alone_comes_back_as_it_is(
    tmp_path: Path, layouts: ChildLayouts
) -> None:
    other = tmp_path / "other.3mf"
    other.write_bytes(b"not a 3MF of any layout")
    as_found = other.read_bytes()
    assert _laid_out_for(as_found, H2C) is as_found

    assert await laid_out_for(as_found, H2C) is as_found


async def test_a_plate_that_does_not_fit_is_the_layouts_own_refusal(
    tmp_path: Path, layouts: ChildLayouts
) -> None:
    wide = _three_mf(tmp_path / "wide.3mf", *_boxes(size=400.0))
    with pytest.raises(ApiError) as in_thread:
        _laid_out_for(wide, H2C)

    with pytest.raises(ApiError) as refused:
        await laid_out_for(wide, H2C)

    assert refused.value.status == in_thread.value.status == status.HTTP_409_CONFLICT
    assert refused.value.type == in_thread.value.type == PLATE_FIT_PROBLEM
    assert refused.value.detail == in_thread.value.detail
    assert refused.value.title == in_thread.value.title


async def test_an_exception_of_the_layout_names_its_type(
    payload: bytes, layouts: ChildLayouts, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Any exception but an `ApiError` crosses as its type's name and its text."""
    monkeypatch.setenv("SCADBUDDY_TEST_LAYOUT_RAISES", "the build item has no transform")
    monkeypatch.setattr(layout_child, "CHILD_MODULE", "tests.bambuddy.layout_child_raises")

    with pytest.raises(LayoutRaisedError) as raised:
        await laid_out_for(payload, H2C)

    assert raised.value.kind == "ValueError"
    assert str(raised.value) == "ValueError: the build item has no transform"
    assert _jobs(layouts) == []


async def test_layouts_run_one_at_a_time(payload: bytes, layouts: ChildLayouts) -> None:
    laid = await asyncio.gather(*(laid_out_for(payload, H2C) for _ in range(3)))

    assert len(set(laid)) == 1
    assert layouts.most_running == 1


async def test_a_repair_that_cannot_be_run_starts_no_child(
    payload: bytes, layouts: ChildLayouts
) -> None:
    """The repair comes first (#10219): its failure is the caller's, and no layout runs
    on the file as found in the repaired file's place."""

    async def down(_: bytes) -> tuple[bytes, RepairReport]:
        raise RepairUnavailableError("the render worker did not answer")

    replaced = repair.use_repairer(lambda: down, keep=False)
    try:
        with pytest.raises(MeshRepairNotRunError):
            await laid_out_for(payload, Target(H2C.plate, "0.4", H2C.colours, repair=True))
    finally:
        repair.use_repairer(replaced)

    assert layouts.most_running == 0


async def test_a_repairer_that_keeps_nothing_is_asked_each_time(payload: bytes) -> None:
    """The print worker's (#10237): its repairer reads the kept file from the blob
    store, so the process keeps no repaired file of its own."""
    calls = 0

    async def remote(found: bytes) -> tuple[bytes, RepairReport]:
        nonlocal calls
        calls += 1
        return found + b"!", RepairReport()

    repair.forget_repairs()
    replaced = repair.use_repairer(lambda: remote, keep=False)
    try:
        first = await repair.repaired(payload)
        again = await repair.repaired(payload)
    finally:
        repair.use_repairer(replaced)

    assert first == again == (payload + b"!", RepairReport())
    assert calls == 2
    assert repair.kept_repair(repair.repair_key(payload)) is None
    assert repair.kept_report(repair.repair_key(payload)) is None


async def test_a_child_past_its_time_is_stopped_and_refused_once(
    payload: bytes, tmp_path: Path
) -> None:
    jobs = tmp_path / "jobs"
    jobs.mkdir()
    slow = ChildLayouts(directory=jobs, timeout=0.05)

    with pytest.raises(ApiError) as stopped:
        await slow.laid_out(payload, H2C, None)

    assert stopped.value.status == status.HTTP_503_SERVICE_UNAVAILABLE
    assert stopped.value.type == LAYOUT_STOPPED_PROBLEM
    assert "ran past the" in stopped.value.detail
    assert slow.running == 0
    assert list(jobs.iterdir()) == []


async def test_a_wait_for_the_slot_counts_against_the_layouts_time(
    payload: bytes, tmp_path: Path
) -> None:
    """The wait and the run share one budget, so a layout behind a slow one ends inside
    its activity's time. A wait that takes the whole budget may be tried again."""
    jobs = tmp_path / "jobs"
    jobs.mkdir()
    busy = ChildLayouts(directory=jobs, timeout=0.2)

    async with busy._slots.semaphore():
        with pytest.raises(LayoutsBusyError):
            await busy.laid_out(payload, H2C, None)

    assert busy.most_running == 0
    assert list(jobs.iterdir()) == []


async def test_a_layout_that_waited_and_then_ran_out_of_time_may_be_tried_again(
    payload: bytes, tmp_path: Path
) -> None:
    """Its child had only what the wait left, so running past that says nothing of the
    file: never the refusal `layout-stopped`."""
    jobs = tmp_path / "jobs"
    jobs.mkdir()
    busy = ChildLayouts(directory=jobs, timeout=0.6)
    gate = busy._slots.semaphore()

    await gate.acquire()
    waiting = asyncio.ensure_future(busy.laid_out(payload, H2C, None))
    # More than half of its time: a slower runner only leaves the child less.
    await asyncio.sleep(0.4)
    gate.release()
    with pytest.raises(LayoutsBusyError, match="waited for other layouts"):
        await waiting

    assert busy.most_running == 1
    assert busy.running == 0
    assert list(jobs.iterdir()) == []


async def test_a_layout_that_waited_a_moment_and_ran_past_its_time_is_refused_once(
    payload: bytes, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#10270 from the call to the refusal: the slot was held when the layout came, its
    child still had most of the time, and ran past it."""
    monkeypatch.setenv("SCADBUDDY_TEST_LAYOUT_SLEEPS", "60")
    monkeypatch.setattr(layout_child, "CHILD_MODULE", "tests.bambuddy.layout_child_raises")
    jobs = tmp_path / "jobs"
    jobs.mkdir()
    # The wait is a fortieth of the time: a slow runner still leaves the child over half.
    busy = ChildLayouts(directory=jobs, timeout=4.0)
    gate = busy._slots.semaphore()

    await gate.acquire()
    waiting = asyncio.ensure_future(busy.laid_out(payload, H2C, None))
    await asyncio.sleep(0.1)
    gate.release()
    with pytest.raises(ApiError) as stopped:
        await waiting

    assert stopped.value.type == LAYOUT_STOPPED_PROBLEM
    assert "of its 4 s" in stopped.value.detail
    assert busy.running == 0
    assert list(jobs.iterdir()) == []


def test_a_child_that_had_most_of_its_time_is_refused_whoever_held_the_slot() -> None:
    """A file too large to lay out is refused as stopped also when it came behind
    another layout: what counts is the time its child had."""
    whole = layout_child.out_of_time(180.0, 180.0)
    most = layout_child.out_of_time(179.0, 180.0)
    half = layout_child.out_of_time(180.0 * layout_child.STOPPED_SHARE, 180.0)
    little = layout_child.out_of_time(60.0, 180.0)

    for refused in (whole, most, half):
        assert isinstance(refused, ApiError)
        assert refused.type == LAYOUT_STOPPED_PROBLEM
    assert isinstance(little, LayoutsBusyError)


async def test_another_layout_than_the_sends_is_refused_where_layouts_are_set(
    payload: bytes, layouts: ChildLayouts
) -> None:
    with pytest.raises(TypeError):
        await laid_out_for(payload, H2C, lambda found, _target: found)

    assert await laid_out_for(payload, H2C, _laid_out_for) == _laid_out_for(payload, H2C)


async def test_a_child_the_kernel_stops_is_refused_once(
    payload: bytes, layouts: ChildLayouts, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The kernel stops a process that takes too much memory with SIGKILL."""
    monkeypatch.setenv("SCADBUDDY_TEST_LAYOUT_SIGNAL", str(int(signal.SIGKILL)))
    monkeypatch.setattr(layout_child, "CHILD_MODULE", "tests.bambuddy.layout_child_raises")

    with pytest.raises(ApiError) as stopped:
        await laid_out_for(payload, H2C)

    assert stopped.value.status == status.HTTP_503_SERVICE_UNAVAILABLE
    assert stopped.value.type == LAYOUT_STOPPED_PROBLEM
    assert f"signal {int(signal.SIGKILL)}" in stopped.value.detail
    # The next layout runs: the slot was given back.
    monkeypatch.setattr(layout_child, "CHILD_MODULE", "scadbuddy.bambuddy.layout_child")
    assert await laid_out_for(payload, H2C) == _laid_out_for(payload, H2C)


async def test_a_layout_that_runs_out_of_memory_is_refused_once(
    payload: bytes, layouts: ChildLayouts, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("SCADBUDDY_TEST_LAYOUT_OUT_OF_MEMORY", "1")
    monkeypatch.setattr(layout_child, "CHILD_MODULE", "tests.bambuddy.layout_child_raises")

    with pytest.raises(ApiError) as stopped:
        await laid_out_for(payload, H2C)

    assert stopped.value.status == status.HTTP_503_SERVICE_UNAVAILABLE
    assert stopped.value.type == LAYOUT_STOPPED_PROBLEM
    assert "ran out of memory" in stopped.value.detail


async def test_a_child_that_ends_with_no_answer_may_be_tried_again(
    payload: bytes, layouts: ChildLayouts, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("SCADBUDDY_TEST_LAYOUT_EXITS", "3")
    monkeypatch.setattr(layout_child, "CHILD_MODULE", "tests.bambuddy.layout_child_raises")

    with pytest.raises(LayoutChildFailedError, match="exited 3"):
        await laid_out_for(payload, H2C)


async def test_a_cancelled_layout_stops_its_child(payload: bytes, layouts: ChildLayouts) -> None:
    started: list[asyncio.subprocess.Process] = []
    spawn = asyncio.create_subprocess_exec

    async def spawned(*args: Any, **kwargs: Any) -> asyncio.subprocess.Process:
        child = await spawn(*args, **kwargs)
        started.append(child)
        return child

    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(asyncio, "create_subprocess_exec", spawned)
        laying = asyncio.ensure_future(laid_out_for(payload, H2C))
        while not started:
            await asyncio.sleep(0.01)
        laying.cancel()
        with pytest.raises(asyncio.CancelledError):
            await laying

    [child] = started
    assert child.returncode == -signal.SIGKILL
    assert layouts.running == 0
    assert _jobs(layouts) == []


#: How much a process may hold after its layouts over what it held before them. Measured
#: on 2026-12-10 (WSL2, glibc 2.39, `layout_memory_probe`, the file of `_sphere_file`,
#: two layouts at a time for two rounds): 2 MiB with the child process, and 156 to 180 MiB
#: with the layouts in threads of the process, which is what this bound catches.
GROWTH_CEILING = 48 * 1024 * 1024


def _sphere_file(path: Path) -> Path:
    """Two spheres of 40,960 triangles together: large enough that a layout in the
    process itself leaves it several times `GROWTH_CEILING` larger."""
    small = trimesh.creation.icosphere(subdivisions=5, radius=10)
    small.apply_translation((0, 0, 28))
    _three_mf(
        path,
        ColourPart(1, "Color 1", "#FF6AC1", trimesh.creation.icosphere(subdivisions=5, radius=20)),
        ColourPart(2, "Color 2", "#1F6FEB", small),
    )
    return path


@pytest.mark.skipif(not sys.platform.startswith("linux"), reason="reads /proc/self/statm")
def test_a_process_that_lays_out_file_after_file_stays_level(tmp_path: Path) -> None:
    """The regression of #10237: the print worker's process after each round of layouts
    of one file. In a process of its own (`layout_memory_probe`), so pytest's own
    memory is not in the numbers."""
    file = _sphere_file(tmp_path / "spheres.3mf")

    ran = subprocess.run(
        [sys.executable, "-m", "tests.bambuddy.layout_memory_probe", str(file), "child", "2", "2"],
        cwd=BACKEND,
        env={**os.environ, "TMPDIR": str(tmp_path)},
        capture_output=True,
        text=True,
        timeout=600,
        check=False,
    )

    assert ran.returncode == 0, ran.stderr[-2000:]
    read = json.loads(ran.stdout.splitlines()[-1])
    growth = [after - read["start"] for after in read["rounds"]]
    assert max(growth) < GROWTH_CEILING, growth
    # The children did the work: each held more than the ceiling.
    assert read["children_peak"] > GROWTH_CEILING


async def test_only_so_many_activities_hold_a_file_at_a_time(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """`file_slots.holding_a_file`: a print's plan and a preview slice's run take a slot."""
    monkeypatch.setattr(file_slots, "_FILES", LoopGate(2))
    monkeypatch.setattr(file_slots, "WAIT_POLL_S", 0.01)
    holding = most = 0

    async def one() -> None:
        nonlocal holding, most
        async with holding_a_file():
            holding += 1
            most = max(most, holding)
            await asyncio.sleep(0.05)
            holding -= 1

    await asyncio.gather(*(one() for _ in range(5)))

    assert most == 2
    assert not file_slots._FILES.semaphore().locked()


async def test_a_cancelled_wait_for_a_file_slot_takes_none(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(file_slots, "_FILES", LoopGate(1))
    monkeypatch.setattr(file_slots, "WAIT_POLL_S", 0.01)

    async def wait() -> None:
        async with holding_a_file():
            raise AssertionError("the slot was held")

    async with holding_a_file():
        waiting = asyncio.ensure_future(wait())
        await asyncio.sleep(0.05)
        waiting.cancel()
        with pytest.raises(asyncio.CancelledError):
            await waiting

    assert not file_slots._FILES.semaphore().locked()


def test_a_refusal_with_an_extension_that_is_not_json_stays_a_refusal(
    payload: bytes, tmp_path: Path
) -> None:
    def refuses(*_: object) -> bytes:
        raise ApiError(status.HTTP_422_UNPROCESSABLE_CONTENT, "no", slots={2, 1})

    layout_child._write_job(tmp_path, payload, H2C, None)

    assert layout_child.main([str(tmp_path)], refuses) == 0
    with pytest.raises(ApiError) as refused:
        layout_child._read_answer(tmp_path, payload)

    assert refused.value.status == status.HTTP_422_UNPROCESSABLE_CONTENT
    assert refused.value.detail == "no"
    assert refused.value.extensions == {"slots": str({1, 2})}
