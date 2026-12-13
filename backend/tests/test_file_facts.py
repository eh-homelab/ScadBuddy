"""#10293: what a print's routes derive from a 3MF's bytes is kept by the file's sha256
(`render/file_facts.py`), and a large file's answers are read in a fact worker, so the
API's threads parse the file once at most, and a large one not at all."""

from __future__ import annotations

import asyncio
import io
import os
from collections.abc import Iterator
from concurrent.futures.process import BrokenProcessPool
from pathlib import Path
from typing import Any

import pytest
import trimesh

from scadbuddy.analyzers import builtin
from scadbuddy.analyzers.builtin import PLATE_FIT_PENDING, lay_out_for_plate_fit
from scadbuddy.analyzers.context import AnalysisContext, AnalysisRequest
from scadbuddy.analyzers.runner import build_report
from scadbuddy.bambuddy import filaments3mf
from scadbuddy.bambuddy.filaments3mf import (
    LocalFilaments,
    SlicedProfile,
    UnreadableFilamentsError,
    filaments_of,
    read_filaments,
)
from scadbuddy.bambuddy.models import FilamentRequirement
from scadbuddy.bambuddy.send import plate_filaments
from scadbuddy.render import bambu3mf, file_facts
from scadbuddy.render.bambu3mf import (
    PlateParts,
    layout_of,
    stated_tower_off,
    write_bambu_3mf,
    write_plates_3mf,
)
from scadbuddy.render.file_facts import (
    FactWorkers,
    FileFacts,
    Kept,
    digest_of,
    use_fact_workers,
    warm,
)
from scadbuddy.render.plate import plate_for
from scadbuddy.render.split import ColourPart
from tests.analyzers.conftest import output as output_meta

H2C = plate_for("H2C")


def _file(path: Path, size: float = 20.0) -> bytes:
    top = trimesh.creation.box(extents=(4, 4, 4))
    top.apply_translation((0, 0, 12))
    write_bambu_3mf(
        [
            ColourPart(1, "Color 1", "#FF6AC1", trimesh.creation.box(extents=(size, size, 20))),
            ColourPart(2, "Color 2", "#1F6FEB", top),
        ],
        path,
        thumbnails=None,
    )
    return path.read_bytes()


@pytest.fixture(autouse=True)
def _nothing_kept() -> Iterator[None]:
    bambu3mf.forget_layouts()
    filaments3mf.forget_filaments()
    builtin.forget_plate_problems()
    yield
    bambu3mf.forget_layouts()
    filaments3mf.forget_filaments()
    builtin.forget_plate_problems()


def _never(*args: Any, **named: Any) -> Any:
    raise AssertionError("the file was read again")


def test_a_files_answers_are_read_once(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """The second ask of each reader parses nothing: the answer is the file's sha256's."""
    payload = _file(tmp_path / "part.3mf")
    first = (
        layout_of(payload),
        stated_tower_off(payload),
        filaments_of(payload),
        plate_filaments(payload),
    )
    assert first[0] == "scadbuddy" and first[1] is False
    assert first[2] == read_filaments(io.BytesIO(payload))

    monkeypatch.setattr(bambu3mf, "_layout", _never)
    monkeypatch.setattr(filaments3mf, "read_filaments", _never)

    # Other bytes objects of the same content: the key is the content.
    again = bytes(bytearray(payload))
    assert (
        layout_of(again),
        stated_tower_off(again),
        filaments_of(again),
        plate_filaments(again),
    ) == first


def test_each_caller_gets_its_own_copy_of_the_filaments(tmp_path: Path) -> None:
    payload = _file(tmp_path / "part.3mf")
    mine = filaments_of(payload)
    mine.project.clear()
    assert filaments_of(payload).project


def test_a_file_that_cannot_be_read_is_refused_the_same_way_each_time(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    with pytest.raises(UnreadableFilamentsError) as first:
        filaments_of(b"not a 3MF")
    monkeypatch.setattr(filaments3mf, "read_filaments", _never)
    with pytest.raises(UnreadableFilamentsError) as again:
        filaments_of(b"not a 3MF")
    assert str(again.value) == str(first.value)
    assert layout_of(b"not a 3MF") == "as_is"


def test_a_memo_has_a_bound_and_drops_the_least_recently_used() -> None:
    kept: Kept[int] = Kept(room=2)
    for number in (1, 2):
        kept.keep(digest_of(bytes([number])), number)
    assert kept.get(digest_of(bytes([1]))) == (True, 1)
    kept.keep(digest_of(bytes([3])), 3)
    assert kept.get(digest_of(bytes([2]))) == (False, None)
    assert kept.get(digest_of(bytes([1]))) == (True, 1)
    # What else decides an answer is part of its key.
    assert kept.get(digest_of(bytes([1])), "sliced") == (False, None)


@pytest.fixture
def workers() -> Iterator[FactWorkers]:
    own = FactWorkers(workers=1)
    replaced = use_fact_workers(own)
    try:
        yield own
    finally:
        use_fact_workers(replaced)
        own.close()


async def test_a_large_files_facts_are_read_in_a_worker_process(
    tmp_path: Path, workers: FactWorkers, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The worker reads with the readers themselves, in a process of its own; this
    process then answers from what it kept and parses nothing of the file."""
    payload = _file(tmp_path / "part.3mf")
    expected = (layout_of(payload), stated_tower_off(payload), filaments_of(payload))
    bambu3mf.forget_layouts()
    filaments3mf.forget_filaments()
    monkeypatch.setattr(bambu3mf, "_layout", _never)
    monkeypatch.setattr(filaments3mf, "read_filaments", _never)
    pids: list[int] = []
    real = file_facts.keep_facts

    def kept(digest: bytes, facts: FileFacts) -> None:
        pids.append(os.getpid())
        real(digest, facts)

    monkeypatch.setattr(file_facts, "keep_facts", kept)

    await asyncio.gather(*(warm(payload, lambda _: True) for _ in range(3)))
    await warm(payload, lambda _: True)

    # One read for the three asks at once, and none for the ask after it.
    assert workers.read == 1
    assert (layout_of(payload), stated_tower_off(payload), filaments_of(payload)) == expected


async def test_a_small_file_and_a_process_with_no_workers_read_in_the_callers_thread(
    tmp_path: Path, workers: FactWorkers
) -> None:
    payload = _file(tmp_path / "part.3mf")
    await warm(payload, lambda _: False)
    assert workers.read == 0
    use_fact_workers(None)
    await warm(payload, lambda _: True)
    assert workers.read == 0
    await warm(None, lambda _: True)
    assert layout_of(payload) == "scadbuddy"


async def test_a_worker_that_fails_leaves_the_file_to_the_readers(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A worker the kernel stopped (`BrokenProcessPool`), or any failure of the read:
    the route goes on, and its readers read the file in their own thread."""
    payload = _file(tmp_path / "part.3mf")

    class _Broken(FactWorkers):
        async def facts(self, digest: bytes, payload: bytes) -> FileFacts:
            raise BrokenProcessPool("a worker was stopped")

    replaced = use_fact_workers(_Broken())
    try:
        await warm(payload, lambda _: True)
    finally:
        use_fact_workers(replaced)
    assert layout_of(payload) == "scadbuddy"


def test_facts_of_an_unknown_layout_are_not_kept(tmp_path: Path) -> None:
    """What comes back from a worker is checked: a layout this process does not know
    keeps nothing."""
    payload = _file(tmp_path / "part.3mf")
    digest = digest_of(payload)
    file_facts.keep_facts(digest, FileFacts("other", True, None, None))
    assert bambu3mf._LAYOUTS.get(digest) == (False, None)
    assert stated_tower_off(payload) is False


def _two_plates(path: Path, size: float = 20.0) -> None:
    plates = [
        PlateParts(
            (ColourPart(1, "Color 1", "#FF6AC1", trimesh.creation.box(extents=(size, size, 5))),),
            (1,),
        )
        for _ in range(2)
    ]
    write_plates_3mf(plates, ["#FF6AC1"], path, thumbnails=None)


def _context(model: Path) -> AnalysisContext:
    return AnalysisContext(
        slug="demo",
        params={},
        request=AnalysisRequest(),
        output=output_meta(),
        model_3mf=model,
        plate=H2C,
    )


async def test_the_checks_do_not_wait_for_a_long_layout_of_a_multi_plate_file(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The first run of the checks of a multi-plate file starts its layout, waits the
    run's wait, and answers `plate_fit_pending` with plate fit in `skipped`. The layout
    runs on, once for the runs that ask meanwhile, and a later run reads its answer."""
    model = tmp_path / "plates.3mf"
    _two_plates(model)
    release = asyncio.Event()
    laid: list[int] = []
    real = builtin._fit

    async def slow(payload: bytes, key: Any) -> None:
        laid.append(len(payload))
        await release.wait()
        await real(payload, key)

    monkeypatch.setattr(builtin, "_fit", slow)

    first, second = _context(model), _context(model)
    await lay_out_for_plate_fit(first, 0.05)
    await lay_out_for_plate_fit(second, 0.05)

    for early in (first, second):
        assert early.plate_fit_pending is True
        assert early.unavailable["plate"] == PLATE_FIT_PENDING
        report = build_report(early, [], detail="advanced")
        assert report.plate_fit_pending is True
        skipped = {row.id: row for row in report.skipped}
        assert [missing.name for missing in skipped["SB4001"].missing] == ["plate"]
    assert len(laid) == 1

    release.set()
    ready = _context(model)
    await lay_out_for_plate_fit(ready, 30.0)
    assert ready.plate_fit_pending is False and "plate" not in ready.unavailable
    monkeypatch.setattr(builtin, "replate_3mf", _never)
    report = build_report(ready, [], detail="advanced")
    assert report.plate_fit_pending is False
    assert "SB4001" not in {row.id for row in report.skipped}
    assert len(laid) == 1


async def test_a_pending_layout_of_another_file_does_not_mark_the_file_that_is_judged(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """With "Repair the mesh" on, the context's file changes to the repaired copy. A
    layout of the file as found that is still running must not leave the report
    `plate_fit_pending` once the copy, the file the print slices, has its answer."""
    found = tmp_path / "found.3mf"
    _two_plates(found)
    copy = tmp_path / "repaired.3mf"
    _two_plates(copy, size=22.0)
    release = asyncio.Event()
    real = builtin._fit
    held = len(found.read_bytes())

    async def slow_for_the_file_as_found(payload: bytes, key: Any) -> None:
        if len(payload) == held and payload == found.read_bytes():
            await release.wait()
        await real(payload, key)

    monkeypatch.setattr(builtin, "_fit", slow_for_the_file_as_found)
    context = _context(found)
    try:
        await lay_out_for_plate_fit(context, 0.05)
        assert context.plate_fit_pending is True

        # As `judge_repaired` does: the context is on the repaired copy from here on.
        context.model_3mf = copy
        await lay_out_for_plate_fit(context, 30.0)
    finally:
        release.set()

    assert context.plate_fit_pending is False
    assert "plate" not in context.unavailable
    report = build_report(context, [], detail="advanced")
    assert report.plate_fit_pending is False
    assert "SB4001" not in {row.id for row in report.skipped}


def test_the_filaments_a_worker_sends_survive_the_trip() -> None:
    """A fact worker's filaments cross as JSON (`FileFacts.filaments`): every field of
    `LocalFilaments` comes back as it was read."""
    need = FilamentRequirement(
        slot_id=2, type="PLA", color="#1F6FEB", used_grams=1.5, used_meters=0.5
    )
    read = LocalFilaments(
        project=[need],
        sliced={1: [need], 3: [need]},
        plate_slots={1: [1, 2], 2: [2]},
        profile=SlicedProfile(
            printer_model="Bambu Lab H2C",
            printer_preset="Bambu Lab H2C 0.4 nozzle",
            process="0.20mm Standard @BBL H2C",
            bed_type="Textured PEI Plate",
            nozzle_diameters=["0.4", "0.4"],
        ),
    )
    digest = digest_of(b"a file")

    file_facts.keep_facts(digest, FileFacts("author", False, read.model_dump_json(), None))

    assert filaments3mf._FILAMENTS.get(digest, False) == (True, read)
