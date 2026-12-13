"""A print worker's layouts kept for every print worker (#10278):
`bambuddy/shared_layouts.py` `ApiLayouts` over core's area ``blobs``, and
`bambuddy/layout_child.py` `ChildLayouts` with it. A plan that reaches another worker than
its preview's reads the preview's layout and starts no child; a store that is away, or
that holds other bytes, costs a layout nothing but the read."""

from __future__ import annotations

import asyncio
import hashlib
import logging
import os
import subprocess
import sys
from pathlib import Path

import httpx
import pytest
import trimesh

from scadbuddy.bambuddy import layout_child, shared_layouts
from scadbuddy.bambuddy.layout_child import ChildLayouts, layout_key
from scadbuddy.bambuddy.send import Target, _laid_out_for
from scadbuddy.bambuddy.shared_layouts import (
    HOLD_S,
    SAME_MARK,
    SAME_SHA256,
    SHA256_HEADER,
    TRIES,
)
from scadbuddy.core.problems import ApiError
from scadbuddy.render.bambu3mf import write_bambu_3mf
from scadbuddy.render.plate import plate_for
from scadbuddy.render.split import ColourPart
from scadbuddy.render.thumbnail import render_plate_thumbnails
from tests.support.layout_core import Clock, CutShort, LayoutCore, api_layouts, problem

H2C = Target(plate_for("Bambu Lab H2C"), "0.4", ("#101010", "#F0F0F0"))
BACKEND = Path(__file__).resolve().parents[2]
KEY = hashlib.sha256(b"a layout's key").hexdigest()
LAID = b"a laid-out 3MF, " * 4096


def _three_mf(path: Path, size: float = 10.0) -> bytes:
    top = trimesh.creation.box(extents=(2, 2, 2))
    top.apply_translation((0, 0, 3))
    parts = [
        ColourPart(1, "Color 1", "#FF6AC1", trimesh.creation.box(extents=(size, size, 4))),
        ColourPart(2, "Color 2", "#1F6FEB", top),
    ]
    write_bambu_3mf(parts, path, thumbnails=render_plate_thumbnails(parts), model_name="part")
    return path.read_bytes()


@pytest.fixture
def payload(tmp_path: Path) -> bytes:
    return _three_mf(tmp_path / "part.3mf")


def _worker(tmp_path: Path, name: str, shared: layout_child.SharedLayouts) -> ChildLayouts:
    """One print worker's layouts: its own job and keep directories."""
    jobs, kept = tmp_path / name / "jobs", tmp_path / name / "kept"
    jobs.mkdir(parents=True)
    kept.mkdir()
    return ChildLayouts(directory=jobs, kept=kept, shared=shared)


# The store's client.


async def test_a_kept_layout_is_found_as_a_file_of_its_bytes(tmp_path: Path) -> None:
    core = LayoutCore()
    layouts = api_layouts(core)

    assert await layouts.find(KEY, tmp_path) is False
    assert await layouts.keep(KEY, LAID) is True
    found = await layouts.find(KEY, tmp_path)

    assert isinstance(found, Path) and found.parent == tmp_path
    assert found.read_bytes() == LAID
    assert core.calls == ["find", "keep", "find"]
    # The body went as a stream of its declared length, named by its SHA-256.
    sent = core.keep_headers[0]
    assert sent["content-length"] == str(len(LAID)) and "transfer-encoding" not in sent
    assert sent[SHA256_HEADER] == hashlib.sha256(LAID).hexdigest()
    assert core.layouts == {KEY: hashlib.sha256(LAID).hexdigest()}


async def test_a_layout_that_is_the_file_as_found_is_kept_as_its_mark(tmp_path: Path) -> None:
    core = LayoutCore()
    layouts = api_layouts(core)

    assert await layouts.keep(KEY, None) is True

    assert core.layouts == {KEY: SAME_SHA256}
    assert core.blobs[SAME_SHA256] == SAME_MARK
    assert await layouts.find(KEY, tmp_path) is True
    assert list(tmp_path.iterdir()) == []


async def test_two_workers_that_keep_one_layout_at_once_both_succeed() -> None:
    core = LayoutCore()
    first, second = api_layouts(core), api_layouts(core)

    assert list(await asyncio.gather(first.keep(KEY, LAID), second.keep(KEY, LAID))) == [True, True]
    assert core.layouts == {KEY: hashlib.sha256(LAID).hexdigest()}


@pytest.mark.parametrize(
    "stored",
    [b"other bytes of the same size" * 2341, LAID[:-1], LAID + b"!", b""],
    ids=["other bytes", "shorter", "longer", "empty"],
)
async def test_bytes_that_are_not_the_sha256_their_answer_names_are_no_layout(
    tmp_path: Path, stored: bytes, caplog: pytest.LogCaptureFixture
) -> None:
    core = LayoutCore()
    layouts = api_layouts(core)
    await layouts.keep(KEY, LAID)
    core.blobs[hashlib.sha256(LAID).hexdigest()] = stored

    with caplog.at_level(logging.WARNING):
        assert await layouts.find(KEY, tmp_path) is False

    assert list(tmp_path.iterdir()) == []
    assert "not the bytes its answer names" in caplog.text
    # Other bytes are no reason to stop asking: the next keep is sent.
    assert await layouts.keep(KEY, LAID) is True
    found = await layouts.find(KEY, tmp_path)
    assert isinstance(found, Path) and found.read_bytes() == LAID


async def test_a_read_that_breaks_off_is_read_again(tmp_path: Path) -> None:
    core = LayoutCore()
    layouts = api_layouts(core)
    await layouts.keep(KEY, LAID)
    sha256 = hashlib.sha256(LAID).hexdigest()
    cut = {"X-ScadBuddy-Crud": "1", SHA256_HEADER: sha256, "Content-Length": str(len(LAID))}
    core.answers["find"] = [httpx.Response(200, stream=CutShort(LAID[:100]), headers=cut)]

    found = await layouts.find(KEY, tmp_path)

    assert isinstance(found, Path) and found.read_bytes() == LAID
    assert core.calls.count("find") == 2


async def test_a_read_that_breaks_off_every_time_is_no_layout(
    tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    """Core ends a read whose object is not its row's bytes. The worker lays the file out
    and goes on asking: its own keep is what could replace the layout."""
    core = LayoutCore()
    layouts = api_layouts(core)
    await layouts.keep(KEY, LAID)
    sha256 = hashlib.sha256(LAID).hexdigest()
    cut = {"X-ScadBuddy-Crud": "1", SHA256_HEADER: sha256, "Content-Length": str(len(LAID))}
    core.answers["find"] = [
        httpx.Response(200, stream=CutShort(LAID[:100]), headers=cut) for _ in range(TRIES)
    ]

    with caplog.at_level(logging.WARNING):
        assert await layouts.find(KEY, tmp_path) is False

    assert core.calls.count("find") == TRIES
    assert list(tmp_path.iterdir()) == []
    assert "could not be read whole" in caplog.text
    assert await layouts.keep(KEY, LAID) is True


async def test_a_keep_that_fails_once_is_sent_again() -> None:
    core = LayoutCore()
    core.answers["keep"] = [problem(503, "store_busy"), httpx.ReadTimeout("lost")]
    layouts = api_layouts(core)

    assert await layouts.keep(KEY, LAID) is True

    assert core.calls == ["keep"] * TRIES
    # Each try sent the whole body.
    assert core.blobs[hashlib.sha256(LAID).hexdigest()] == LAID


@pytest.mark.parametrize(
    ("answer", "tries"),
    [
        (problem(422, "kind_not_allowed"), 1),
        (problem(422, "upload_mismatch"), 1),
        (problem(413, "upload_too_large"), 1),
        (problem(409, "store_object_mismatch"), 1),
        (problem(503, "not_configured"), 1),
        (problem(507, "store_full"), 1),
        (problem(503, "spool_unavailable"), 1),
        (problem(503, "store_unavailable"), TRIES),
        (httpx.Response(404), 1),
        (httpx.ConnectError("refused"), TRIES),
        (RuntimeError("anything else"), 1),
    ],
)
async def test_a_layout_that_cannot_be_kept_is_not_kept_and_nothing_is_asked_for_a_while(
    tmp_path: Path,
    answer: httpx.Response | Exception,
    tries: int,
    caplog: pytest.LogCaptureFixture,
) -> None:
    core, clock = LayoutCore(), Clock()
    # The same answer for as long as the client asks.
    core.answers["keep"] = [answer] * 1000
    layouts = api_layouts(core, clock, budget=1.0)

    with caplog.at_level(logging.WARNING):
        assert await layouts.keep(KEY, LAID) is False

    assert core.layouts == {}
    assert core.calls == ["keep"] * tries
    assert "layouts stay this worker's own" in caplog.text
    core.answers.clear()
    assert await layouts.keep(KEY, LAID) is False
    assert await layouts.find(KEY, tmp_path) is False
    assert len(core.calls) == tries
    # After the hold the store is asked again.
    clock.now += HOLD_S
    assert await layouts.keep(KEY, LAID) is True
    assert isinstance(await layouts.find(KEY, tmp_path), Path)


@pytest.mark.parametrize(
    "answer",
    [
        problem(503, "store_unavailable"),
        problem(503, "not_configured"),
        problem(422, "kind_not_allowed"),
        problem(403, "out_of_scope"),
        httpx.Response(404),
        httpx.Response(200, content=LAID, headers={"X-ScadBuddy-Crud": "1"}),
        httpx.ReadTimeout("lost"),
        httpx.ConnectError("refused"),
        RuntimeError("anything else"),
    ],
)
async def test_a_layout_that_cannot_be_read_is_none_and_nothing_is_asked_for_a_while(
    tmp_path: Path, answer: httpx.Response | Exception
) -> None:
    core, clock = LayoutCore(), Clock()
    layouts = api_layouts(core, clock, budget=1.0)
    await layouts.keep(KEY, LAID)
    core.answers["find"] = [answer] * 1000

    assert await layouts.find(KEY, tmp_path) is False

    assert list(tmp_path.iterdir()) == []
    asked = len(core.calls)
    core.answers.clear()
    assert await layouts.find(KEY, tmp_path) is False
    assert await layouts.keep(KEY, LAID) is False
    assert len(core.calls) == asked
    clock.now += HOLD_S
    found = await layouts.find(KEY, tmp_path)
    assert isinstance(found, Path) and found.read_bytes() == LAID


@pytest.mark.parametrize("step", ["find", "keep"])
async def test_an_api_that_does_not_answer_in_time_is_left_and_nothing_is_asked_for_a_while(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, step: str
) -> None:
    """A print waits for a find and for a keep, so each has an end of its own."""
    monkeypatch.setattr(shared_layouts, "FIND_S", 0.2)
    monkeypatch.setattr(shared_layouts, "KEEP_S", 0.2)
    core, clock = LayoutCore(), Clock()
    layouts = api_layouts(core, clock)
    core.hang = step

    if step == "find":
        assert await layouts.find(KEY, tmp_path) is False
    else:
        assert await layouts.keep(KEY, LAID) is False

    assert core.calls == [step]
    assert list(tmp_path.iterdir()) == []
    core.hang = None
    assert await layouts.find(KEY, tmp_path) is False
    assert await layouts.keep(KEY, LAID) is False
    assert core.calls == [step]
    clock.now += HOLD_S
    assert await layouts.keep(KEY, LAID) is True


async def test_a_keep_core_has_no_slot_for_holds_nothing_off(tmp_path: Path) -> None:
    """Core's slots were busy with the other workers' keeps: the API answers."""
    core, clock = LayoutCore(), Clock()
    core.answers["keep"] = [problem(503, "store_busy")] * TRIES
    layouts = api_layouts(core, clock)

    assert await layouts.keep(KEY, LAID) is False

    assert core.calls == ["keep"] * TRIES
    assert await layouts.keep(KEY, LAID) is True
    assert isinstance(await layouts.find(KEY, tmp_path), Path)


async def test_a_layout_that_is_not_kept_is_a_plain_miss(tmp_path: Path) -> None:
    """A miss holds nothing off: the keep that follows it is sent."""
    core = LayoutCore()
    layouts = api_layouts(core)

    assert await layouts.find(KEY, tmp_path) is False
    assert await layouts.keep(KEY, LAID) is True


async def test_a_layout_past_the_limit_stays_the_workers_own(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    core = LayoutCore()
    monkeypatch.setattr(shared_layouts, "MAX_BYTES", len(LAID) - 1)

    assert await api_layouts(core).keep(KEY, LAID) is False
    assert core.calls == []


# The key.


def test_a_layouts_key_names_the_layout_codes_version(
    payload: bytes, monkeypatch: pytest.MonkeyPatch
) -> None:
    before = layout_key(payload, H2C, None)
    assert layout_key(payload, H2C, b"the repaired file") != before
    assert layout_key(payload, Target(plate_for("Bambu Lab A1"), "0.4"), None) != before

    monkeypatch.setattr(layout_child, "LAYOUT_VERSION", layout_child.LAYOUT_VERSION + 1)

    assert layout_key(payload, H2C, None) != before


def test_a_layouts_key_is_the_same_in_another_process(payload: bytes, tmp_path: Path) -> None:
    """Every worker makes the same key for the same layout, whatever its hash seed."""
    file = tmp_path / "payload.3mf"
    file.write_bytes(payload)
    script = (
        "import sys; from pathlib import Path;"
        "from scadbuddy.bambuddy.layout_child import layout_key;"
        "from scadbuddy.bambuddy.send import Target;"
        "from scadbuddy.render.plate import plate_for;"
        "target = Target(plate_for('Bambu Lab H2C'), '0.4', ('#101010', '#F0F0F0'));"
        "print(layout_key(Path(sys.argv[1]).read_bytes(), target, None))"
    )

    other = subprocess.run(
        [sys.executable, "-c", script, str(file)],
        cwd=BACKEND,
        env={**os.environ, "PYTHONHASHSEED": "4242"},
        capture_output=True,
        text=True,
        check=True,
    )

    assert other.stdout.strip() == layout_key(payload, H2C, None)


# Two workers.


async def test_a_plan_on_another_worker_than_its_previews_starts_no_child(
    payload: bytes, tmp_path: Path
) -> None:
    core = LayoutCore()
    preview = _worker(tmp_path, "a", api_layouts(core))
    plan = _worker(tmp_path, "b", api_layouts(core))

    first = await preview.laid_out(payload, H2C, None)
    await preview.shared()
    again = await plan.laid_out(payload, H2C, None)

    assert again == first == _laid_out_for(payload, H2C)
    assert (preview.started, preview.shared_kept, preview.shared_found) == (1, 1, 0)
    assert (plan.started, plan.shared_kept, plan.shared_found) == (0, 0, 1)
    # The read's own directory is gone, and the layout is now this worker's own too: the
    # next one asks the store nothing.
    assert list((tmp_path / "b" / "jobs").iterdir()) == []
    asked = len(core.calls)
    assert await plan.laid_out(payload, H2C, None) == first
    assert (plan.started, len(core.calls)) == (0, asked)


async def test_a_file_the_layout_leaves_alone_is_shared_too(tmp_path: Path) -> None:
    as_found = b"not a 3MF of any layout"
    core = LayoutCore()
    preview = _worker(tmp_path, "a", api_layouts(core))
    plan = _worker(tmp_path, "b", api_layouts(core))

    assert await preview.laid_out(as_found, H2C, None) is as_found
    await preview.shared()
    assert await plan.laid_out(as_found, H2C, None) is as_found

    assert (preview.started, plan.started, plan.shared_found) == (1, 0, 1)
    assert core.layouts == {layout_key(as_found, H2C, None): SAME_SHA256}


async def test_a_kept_layout_of_other_bytes_is_laid_out_again(
    payload: bytes, tmp_path: Path
) -> None:
    core = LayoutCore()
    preview = _worker(tmp_path, "a", api_layouts(core))
    plan = _worker(tmp_path, "b", api_layouts(core))
    first = await preview.laid_out(payload, H2C, None)
    await preview.shared()
    sha256 = hashlib.sha256(first).hexdigest()
    core.blobs[sha256] = first[:-1] + b"?"

    assert await plan.laid_out(payload, H2C, None) == first

    assert (plan.started, plan.shared_found) == (1, 0)


class _Away:
    """Shared layouts that do what a broken store's client must never do: raise or hang."""

    def __init__(self, *, hang: bool = False) -> None:
        self.hang = hang
        self.asked: list[str] = []

    async def _fail(self, step: str) -> None:
        self.asked.append(step)
        if self.hang:
            await asyncio.Event().wait()
        raise RuntimeError("the store is away")

    async def find(self, key: str, into: Path) -> Path | bool:
        await self._fail("find")
        return False

    async def keep(self, key: str, laid: bytes | None) -> bool:
        await self._fail("keep")
        return False


@pytest.mark.parametrize("hang", [False, True], ids=["raises", "hangs"])
async def test_a_layout_is_made_whatever_the_shared_layouts_do(
    payload: bytes, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, hang: bool
) -> None:
    monkeypatch.setattr(layout_child, "SHARED_FIND_S", 0.2)
    monkeypatch.setattr(layout_child, "SHARED_KEEP_S", 0.2)
    away = _Away(hang=hang)
    worker = _worker(tmp_path, "a", away)

    laid = await worker.laid_out(payload, H2C, None)
    await worker.shared()

    assert laid == _laid_out_for(payload, H2C)
    assert away.asked == ["find", "keep"]
    assert (worker.started, worker.shared_found, worker.shared_kept) == (1, 0, 0)
    assert list((tmp_path / "a" / "jobs").iterdir()) == []


class _SlowKeep:
    """Shared layouts whose keep waits for ``go``."""

    def __init__(self) -> None:
        self.go = asyncio.Event()
        self.kept: list[str] = []

    async def find(self, key: str, into: Path) -> Path | bool:
        return False

    async def keep(self, key: str, laid: bytes | None) -> bool:
        await self.go.wait()
        self.kept.append(key)
        return True


async def test_a_caller_does_not_wait_for_its_layouts_keep(payload: bytes, tmp_path: Path) -> None:
    slow = _SlowKeep()
    worker = _worker(tmp_path, "a", slow)

    laid = await asyncio.wait_for(worker.laid_out(payload, H2C, None), 120)

    assert laid == _laid_out_for(payload, H2C)
    assert (slow.kept, worker.shared_kept) == ([], 0)
    slow.go.set()
    await worker.shared()
    assert (slow.kept, worker.shared_kept) == ([layout_key(payload, H2C, None)], 1)


async def test_a_layout_made_while_a_keep_is_under_way_is_not_kept_there(
    payload: bytes, tmp_path: Path
) -> None:
    """A slow store holds one layout's bytes for its keep, not every layout's (#10237)."""
    other = _three_mf(tmp_path / "other.3mf", size=12.0)
    slow = _SlowKeep()
    worker = _worker(tmp_path, "a", slow)

    first = await worker.laid_out(payload, H2C, None)
    second = await worker.laid_out(other, H2C, None)

    assert len(worker._sharing) == 1
    slow.go.set()
    await worker.shared()
    assert slow.kept == [layout_key(payload, H2C, None)]
    assert (worker.started, worker.shared_kept) == (2, 1)
    # The layout that was not kept there is still this worker's own.
    assert await worker.laid_out(other, H2C, None) == second != first
    assert worker.started == 2
    # With no keep under way, the next layout is kept there again.
    third = _three_mf(tmp_path / "third.3mf", size=14.0)
    await worker.laid_out(third, H2C, None)
    await worker.shared()
    assert slow.kept[-1] == layout_key(third, H2C, None)


async def test_a_worker_that_stops_leaves_its_keeps(payload: bytes, tmp_path: Path) -> None:
    slow = _SlowKeep()
    worker = _worker(tmp_path, "a", slow)
    await worker.laid_out(payload, H2C, None)

    await asyncio.wait_for(worker.aclose(), 10)

    assert (slow.kept, worker.shared_kept) == ([], 0)
    await worker.shared()


async def test_a_refused_layout_is_not_kept_for_the_other_workers(tmp_path: Path) -> None:
    wide = _three_mf(tmp_path / "wide.3mf", size=400.0)
    core = LayoutCore()
    worker = _worker(tmp_path, "a", api_layouts(core))

    with pytest.raises(ApiError):
        await worker.laid_out(wide, H2C, None)

    assert core.calls == ["find"]
    assert core.layouts == {}
