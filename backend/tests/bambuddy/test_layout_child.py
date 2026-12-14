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
from temporalio.testing import ActivityEnvironment

from scadbuddy.bambuddy import file_slots, layout_child
from scadbuddy.bambuddy.errors import LAYOUT_BUSY_PROBLEM, PLATE_FIT_PROBLEM, tried_again
from scadbuddy.bambuddy.file_slots import LAYOUT_ACTIVITY_TIMEOUT, LoopGate, holding_a_file
from scadbuddy.bambuddy.layout_child import (
    LAYOUT_STOPPED_PROBLEM,
    ChildLayouts,
    LayoutChildFailedError,
)
from scadbuddy.bambuddy.send import (
    LAYOUT_REFUSED_PROBLEM,
    LayoutRefusedError,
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
from scadbuddy.workflows.print_activities import plan_failed
from scadbuddy.workflows.printing import PLAN_TIMEOUT, SLICED_UPLOAD_TIMEOUT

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


async def test_an_exception_of_the_layout_is_its_typed_refusal(
    payload: bytes, layouts: ChildLayouts, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Any exception but an `ApiError` crosses as its class names and its text, and is
    the refusal a layout in a thread raises for it (#10311): an activity does not try
    it again."""
    monkeypatch.setenv("SCADBUDDY_TEST_LAYOUT_RAISES", "the build item has no transform")
    monkeypatch.setattr(layout_child, "CHILD_MODULE", "tests.bambuddy.layout_child_raises")

    with pytest.raises(LayoutRefusedError) as raised:
        await laid_out_for(payload, H2C)

    assert (raised.value.status, raised.value.type) == (422, LAYOUT_REFUSED_PROBLEM)
    assert raised.value.extensions == {
        "reason": "layout_unreadable",
        "layout_detail": "ValueError: the build item has no transform",
    }
    assert not tried_again(raised.value)
    assert _jobs(layouts) == []


async def test_layouts_run_one_at_a_time(tmp_path: Path, layouts: ChildLayouts) -> None:
    files = _other_files(tmp_path, 3)

    laid = await asyncio.gather(*(laid_out_for(file, H2C) for file in files))

    assert len(set(laid)) == 3
    assert layouts.started == 3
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


def _other_files(tmp_path: Path, count: int) -> list[bytes]:
    """``count`` files that differ, so no two of their layouts are one layout."""
    return [
        _three_mf(tmp_path / f"part-{index}.3mf", *_boxes(size=10.0 + index))
        for index in range(count)
    ]


async def test_callers_behind_a_slow_child_all_get_a_layout(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#10276: several callers, one slot, a slow child. A layout's time is its child's
    own run, so the callers at the back, whose wait alone is longer than a child may
    run, get their layouts too."""
    monkeypatch.setenv("SCADBUDDY_TEST_LAYOUT_SLOW", "6")
    monkeypatch.setattr(layout_child, "CHILD_MODULE", "tests.bambuddy.layout_child_raises")
    jobs = tmp_path / "jobs"
    jobs.mkdir()
    files = _other_files(tmp_path, 5)
    # Each child sleeps 6 s of its 20 s, so a slow runner has room; the last caller
    # waits for four of them, 24 s at least.
    queued = ChildLayouts(directory=jobs, wall=20.0)

    laid = await asyncio.gather(
        *(queued.laid_out(file, H2C, None) for file in files), return_exceptions=True
    )

    assert [each if isinstance(each, BaseException) else "laid out" for each in laid] == [
        "laid out"
    ] * 5
    assert laid == [_laid_out_for(file, H2C) for file in files]
    assert queued.started == 5
    assert queued.most_running == 1
    assert list(jobs.iterdir()) == []


async def test_layouts_of_one_file_for_one_target_share_one_child(
    payload: bytes, layouts: ChildLayouts
) -> None:
    """A dialog's check, its preview and a print's plan that come together lay the file
    out once. Another target is another layout."""
    other = Target(plate_for("Bambu Lab H2C"), "0.4", ("#F0F0F0", "#101010"))
    # A copy of the bytes: what names a layout is the content, not the object.
    again = bytes(bytearray(payload))

    first, second, third, recoloured = await asyncio.gather(
        laid_out_for(payload, H2C),
        laid_out_for(again, H2C),
        laid_out_for(payload, H2C),
        laid_out_for(payload, other),
    )

    assert first == second == third == _laid_out_for(payload, H2C)
    assert recoloured == _laid_out_for(payload, other)
    assert recoloured != first
    assert layouts.started == 2


async def test_a_layout_asked_again_is_the_kept_one(payload: bytes, tmp_path: Path) -> None:
    """The preview's layout serves the plan that follows it on the same worker."""
    keeping = ChildLayouts(directory=tmp_path)
    first = await keeping.laid_out(payload, H2C, None)
    again = await keeping.laid_out(payload, H2C, None)

    assert again == first == _laid_out_for(payload, H2C)
    assert keeping.started == 1

    nothing_kept = ChildLayouts(directory=tmp_path, keep=0)
    await nothing_kept.laid_out(payload, H2C, None)
    await nothing_kept.laid_out(payload, H2C, None)
    assert nothing_kept.started == 2


async def test_the_kept_layouts_have_a_bound(payload: bytes, tmp_path: Path) -> None:
    """The oldest kept layout goes when the newest takes its room."""
    laid = len(_laid_out_for(payload, H2C))
    other = _three_mf(tmp_path / "other.3mf", *_boxes(size=12.0))
    # Room for one layout of these files, not for two.
    keeping = ChildLayouts(directory=tmp_path, keep=laid + laid // 2)

    await keeping.laid_out(payload, H2C, None)
    await keeping.laid_out(other, H2C, None)
    assert keeping.started == 2
    await keeping.laid_out(other, H2C, None)
    assert keeping.started == 2
    await keeping.laid_out(payload, H2C, None)
    assert keeping.started == 3


async def test_a_kept_layout_that_is_the_file_as_found_is_the_callers_own_file(
    tmp_path: Path,
) -> None:
    keeping = ChildLayouts(directory=tmp_path)
    as_found = b"not a 3MF of any layout"
    same = bytes(bytearray(as_found))

    assert await keeping.laid_out(as_found, H2C, None) is as_found
    assert await keeping.laid_out(same, H2C, None) is same
    assert keeping.started == 1


async def test_a_refused_layout_is_not_kept(tmp_path: Path) -> None:
    wide = _three_mf(tmp_path / "wide.3mf", *_boxes(size=400.0))
    keeping = ChildLayouts(directory=tmp_path)

    for _ in range(2):
        with pytest.raises(ApiError) as refused:
            await keeping.laid_out(wide, H2C, None)
        assert refused.value.type == PLATE_FIT_PROBLEM
    assert keeping.started == 2


@pytest.mark.skipif(not sys.platform.startswith("linux"), reason="the kernel's RLIMIT_CPU")
async def test_a_child_past_its_processor_time_is_refused_once(
    payload: bytes, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The limit that says a file is too large: the child's own processor time."""
    monkeypatch.setenv("SCADBUDDY_TEST_LAYOUT_SPINS", "1")
    monkeypatch.setattr(layout_child, "CHILD_MODULE", "tests.bambuddy.layout_child_raises")
    jobs = tmp_path / "jobs"
    jobs.mkdir()
    # Its imports are inside the limit (about 3 s); the clock limit is far away.
    large = ChildLayouts(directory=jobs, cpu=8.0, wall=600.0)

    with pytest.raises(ApiError) as stopped:
        await large.laid_out(payload, H2C, None)

    assert stopped.value.status == status.HTTP_503_SERVICE_UNAVAILABLE
    assert stopped.value.type == LAYOUT_STOPPED_PROBLEM
    assert "more than 8 s of processor time" in stopped.value.detail
    assert "too large" in stopped.value.detail
    assert not tried_again(stopped.value)
    assert large.running == 0
    assert list(jobs.iterdir()) == []


@pytest.mark.skipif(not sys.platform.startswith("linux"), reason="reads /proc/<pid>/stat")
async def test_a_child_past_its_clock_time_with_processor_time_left_may_be_tried_again(
    payload: bytes, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A child that worked all its clock time and did not end says nothing of its file:
    the answer is the busy server's, which an activity tries again, never "too large"."""
    monkeypatch.setenv("SCADBUDDY_TEST_LAYOUT_SPINS", "1")
    monkeypatch.setattr(layout_child, "CHILD_MODULE", "tests.bambuddy.layout_child_raises")
    jobs = tmp_path / "jobs"
    jobs.mkdir()
    starved = ChildLayouts(directory=jobs, wall=2.0)

    with pytest.raises(ApiError) as busy:
        await starved.laid_out(payload, H2C, None)

    assert busy.value.status == status.HTTP_503_SERVICE_UNAVAILABLE
    assert busy.value.type == LAYOUT_BUSY_PROBLEM
    assert "too large" not in busy.value.detail
    assert tried_again(busy.value)
    assert starved.running == 0
    assert list(jobs.iterdir()) == []
    # Not kept: the next ask starts a child again.
    with pytest.raises(ApiError):
        await starved.laid_out(payload, H2C, None)
    assert starved.started == 2


@pytest.mark.skipif(not sys.platform.startswith("linux"), reason="reads /proc/<pid>/stat")
async def test_a_child_that_hangs_is_refused_once(
    payload: bytes, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A child that used next to no processor time in its clock time (asleep here) did
    not wait for a processor. The next attempt would hang too, so it is not tried."""
    monkeypatch.setenv("SCADBUDDY_TEST_LAYOUT_HANGS", "1")
    monkeypatch.setattr(layout_child, "CHILD_MODULE", "tests.bambuddy.layout_child_raises")
    # The sleep starts before any import of the child's. The interpreter's start is
    # what it uses of its processor time, well under the 0.2 s this clock time allows.
    hung = ChildLayouts(directory=tmp_path, wall=10.0)

    with pytest.raises(ApiError) as stopped:
        await hung.laid_out(payload, H2C, None)

    assert stopped.value.type == LAYOUT_STOPPED_PROBLEM
    assert "stopped making progress" in stopped.value.detail
    assert "too large" not in stopped.value.detail
    assert not tried_again(stopped.value)


def test_a_child_out_of_clock_time_is_busy_unless_it_hung() -> None:
    worked = layout_child.out_of_clock(600.0, 900.0)
    starved = layout_child.out_of_clock(900.0 * layout_child.HUNG_SHARE, 900.0)
    hung = layout_child.out_of_clock(1.0, 900.0)
    unread = layout_child.out_of_clock(None, 900.0)
    # In an uninterruptible wait (a slow disk, a pod short of memory): the server's.
    blocked = layout_child.out_of_clock(1.0, 900.0, blocked=True)

    assert [each.type for each in (worked, starved, unread, blocked)] == [LAYOUT_BUSY_PROBLEM] * 4
    assert hung.type == LAYOUT_STOPPED_PROBLEM
    # A child that waits for good shows in its answer, not only in the worker's log.
    assert "waited for the server's disk or memory" in blocked.detail
    assert blocked.extensions == {"blocked": True}
    assert "waited for" not in worked.detail
    assert worked.extensions == {}


def test_cpu_used_reads_this_process_as_running() -> None:
    read = layout_child._cpu_used(os.getpid())

    assert read is not None
    used, blocked = read
    assert isinstance(used, float)
    assert used >= 0
    assert not blocked


def test_cpu_used_reads_the_state_and_times_after_a_name_with_brackets_and_spaces(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # proc(5) stat: pid (comm) state ppid ... utime (14th) stime (15th); comm may hold ") ".
    line = "4242 (lay) out x) D " + " ".join(["7"] * 10) + " 250 150 3 4 20 0\n"
    read_paths: list[str] = []

    class Stat:
        def __init__(self, path: str) -> None:
            read_paths.append(path)

        def read_text(self) -> str:
            return line

    monkeypatch.setattr(layout_child, "Path", Stat)

    assert layout_child._cpu_used(4242) == (400 / os.sysconf("SC_CLK_TCK"), True)
    assert read_paths == ["/proc/4242/stat"]


def test_cpu_used_is_none_when_the_stat_cannot_be_read(monkeypatch: pytest.MonkeyPatch) -> None:
    class Gone:
        def __init__(self, path: str) -> None:
            pass

        def read_text(self) -> str:
            raise FileNotFoundError("/proc/4242/stat")

    monkeypatch.setattr(layout_child, "Path", Gone)

    assert layout_child._cpu_used(4242) is None


def test_a_directory_that_memory_backs_is_told_from_one_on_disk(tmp_path: Path) -> None:
    mounts = tmp_path / "mountinfo"
    mounts.write_text(
        "22 1 8:1 / / rw,relatime - ext4 /dev/sda1 rw\n"
        "30 22 0:25 / /tmp rw,nosuid shared:5 - tmpfs tmpfs rw\n"
        "31 30 8:2 / /tmp/on-disk rw - ext4 /dev/sdb1 rw\n"
        "32 22 0:26 / /mnt/a\\040b\\134c rw - ramfs ramfs rw\n"
    )

    assert layout_child.on_memory(Path("/tmp/scadbuddy-layouts-kept-x"), mounts)
    assert not layout_child.on_memory(Path("/tmp/on-disk/kept"), mounts)
    # A space and a backslash in a mount point, as mountinfo(5) writes them.
    assert layout_child.on_memory(Path("/mnt/a b\\c/kept"), mounts)
    assert not layout_child.on_memory(Path("/var/tmp/kept"), mounts)
    assert not layout_child.on_memory(Path("/tmp/kept"), tmp_path / "no-such-file")


async def test_nothing_is_kept_where_memory_backs_the_directory(
    payload: bytes, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A kept file there would count against the worker's memory (#10237)."""
    monkeypatch.setattr(layout_child, "on_memory", lambda _directory: True)
    in_memory = ChildLayouts(directory=tmp_path, kept=tmp_path)

    await in_memory.laid_out(payload, H2C, None)
    await in_memory.laid_out(payload, H2C, None)

    assert in_memory.started == 2
    assert [
        each for each in tmp_path.rglob("*.3mf") if each.parent.name.startswith("scadbuddy")
    ] == []


async def test_a_caller_that_leaves_does_not_stop_a_layout_another_waits_for(
    payload: bytes, layouts: ChildLayouts
) -> None:
    leaving = asyncio.ensure_future(laid_out_for(payload, H2C))
    staying = asyncio.ensure_future(laid_out_for(payload, H2C))
    while not layouts.running:
        await asyncio.sleep(0.01)
    leaving.cancel()
    with pytest.raises(asyncio.CancelledError):
        await leaving

    assert await staying == _laid_out_for(payload, H2C)
    assert layouts.started == 1


async def test_a_waiting_caller_heartbeats_with_what_its_layout_does(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A queued or slow layout shows as alive, and as what it does, on its activity."""
    monkeypatch.setattr(layout_child, "BEAT_S", 0.05)
    monkeypatch.setenv("SCADBUDDY_TEST_LAYOUT_SLOW", "0.5")
    monkeypatch.setattr(layout_child, "CHILD_MODULE", "tests.bambuddy.layout_child_raises")
    first, second = _other_files(tmp_path, 2)
    queued = ChildLayouts(directory=tmp_path)
    beats: list[str] = []
    environment = ActivityEnvironment()
    environment.on_heartbeat = lambda *details: beats.extend(str(each) for each in details)

    async def both() -> None:
        await asyncio.gather(queued.laid_out(first, H2C, None), queued.laid_out(second, H2C, None))

    await environment.run(both)

    assert "the layout waits for a slot" in beats
    assert "the layout runs" in beats


def test_an_activity_that_lays_out_has_more_than_the_layouts_time() -> None:
    """A layout that runs to its clock limit ends inside its activity, which then
    answers the busy server's problem instead of Temporal's timeout."""
    assert layout_child.CHILD_CPU_S < layout_child.CHILD_WALL_S
    assert LAYOUT_ACTIVITY_TIMEOUT.total_seconds() >= layout_child.CHILD_WALL_S + 180.0
    assert PLAN_TIMEOUT == LAYOUT_ACTIVITY_TIMEOUT
    # A sliced file's upload lays nothing out and keeps its own time.
    assert SLICED_UPLOAD_TIMEOUT < PLAN_TIMEOUT


def test_a_plan_whose_layout_a_busy_server_did_not_end_is_tried_again() -> None:
    busy = plan_failed(ApiError(503, "too busy", type_=LAYOUT_BUSY_PROBLEM))
    stopped = plan_failed(ApiError(503, "too large", type_=LAYOUT_STOPPED_PROBLEM))
    refused = plan_failed(ApiError(409, "does not fit", type_=PLATE_FIT_PROBLEM))

    assert not busy.non_retryable
    assert stopped.non_retryable
    assert refused.non_retryable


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


def _sphere_file(path: Path, subdivisions: int = 5) -> Path:
    """Two spheres of 40,960 triangles together: large enough that a layout in the
    process itself leaves it several times `GROWTH_CEILING` larger. Each further
    subdivision has four times the triangles."""
    small = trimesh.creation.icosphere(subdivisions=subdivisions, radius=10)
    small.apply_translation((0, 0, 28))
    _three_mf(
        path,
        ColourPart(
            1,
            "Color 1",
            "#FF6AC1",
            trimesh.creation.icosphere(subdivisions=subdivisions, radius=20),
        ),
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
