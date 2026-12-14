"""#10249: the API's own layouts (the print check's tower judgement, plate fit of a
multi-plate output, the printer export) run where the process's layouts run
(`send.use_layouts`): in child processes (`bambuddy/layout_child.py` `ChildLayouts`) for
any file but a small one, so the API's process keeps no layout's working memory."""

from __future__ import annotations

import asyncio
import io
import json
import os
import resource
import statistics
import subprocess
import sys
import time
import zipfile
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import numpy as np
import pytest
import trimesh
from fastapi import status

from scadbuddy.analyzers import builtin
from scadbuddy.analyzers.builtin import lay_out_for_plate_fit
from scadbuddy.analyzers.context import AnalysisContext, AnalysisRequest
from scadbuddy.analyzers.runner import build_report
from scadbuddy.bambuddy import layout_child, print_run, send
from scadbuddy.bambuddy import tower_check as tower_check_module
from scadbuddy.bambuddy.errors import LAYOUT_BUSY_PROBLEM, PLATE_FIT_PROBLEM
from scadbuddy.bambuddy.layout_child import (
    LAYOUT_STOPPED_PROBLEM,
    ChildLayouts,
    LayoutChildFailedError,
)
from scadbuddy.bambuddy.prime_tower import PrimeTowerChoice
from scadbuddy.bambuddy.send import LayoutRefusedError, Target, checks_in_child, use_layouts
from scadbuddy.bambuddy.tower_check import (
    TowerLayoutBusyError,
    tower_check,
    tower_checked,
    tower_target,
)
from scadbuddy.core.problems import ApiError
from scadbuddy.core.settings import Settings
from scadbuddy.crud.print import RemotePrinterStore
from scadbuddy.main import create_app
from scadbuddy.render import objects3mf
from scadbuddy.render.bambu3mf import (
    PROJECT_SETTINGS_NAME,
    PlateParts,
    write_bambu_3mf,
    write_plates_3mf,
)
from scadbuddy.render.plate import plate_for
from scadbuddy.render.split import ColourPart
from tests.analyzers.conftest import output as output_meta
from tests.bambuddy.test_layout_child import _sphere_file
from tests.crud.test_crud_access_codes import _app, _remote
from tests.test_layout_refusal import _cut

H2C = plate_for("H2C")
BACKEND = Path(__file__).resolve().parents[2]
NO_SPARSE = PrimeTowerChoice(enabled=True, no_sparse_layers=True)
ASKED: dict[str, Any] = {"choice": NO_SPARSE, "overrides": {}, "template": {}}


def _two_colours(path: Path) -> bytes:
    top = trimesh.creation.box(extents=(4, 4, 4))
    top.apply_translation((0, 0, 12))
    write_bambu_3mf(
        [
            ColourPart(1, "Color 1", "#FF6AC1", trimesh.creation.box(extents=(30, 30, 20))),
            ColourPart(2, "Color 2", "#1F6FEB", top),
        ],
        path,
        thumbnails=None,
    )
    return path.read_bytes()


@pytest.fixture
def payload(tmp_path: Path) -> bytes:
    return _two_colours(tmp_path / "part.3mf")


@pytest.fixture
def every_file_is_large(monkeypatch: pytest.MonkeyPatch) -> None:
    """The tests' files are small: with no size a thread may lay out, each goes where
    the process's layouts run, as a large file does."""
    monkeypatch.setattr(send, "THREAD_LAYOUT_BYTES", 0)
    monkeypatch.setattr(send, "THREAD_LAYOUT_INFLATED", 0)


@pytest.fixture
def children(tmp_path: Path) -> Iterator[ChildLayouts]:
    """The API's own layouts (`slicing/component.py`)."""
    jobs = tmp_path / "jobs"
    jobs.mkdir()
    own = ChildLayouts(concurrent=2, directory=jobs, kept=tmp_path, boxes=True)
    replaced = use_layouts(own)
    tower_check_module.forget_laid_out()
    try:
        yield own
    finally:
        use_layouts(replaced)
        tower_check_module.forget_laid_out()


class _Refusing:
    """A process's layouts that refuse every layout with ``problem``."""

    def __init__(self, problem: str, code: int = status.HTTP_503_SERVICE_UNAVAILABLE) -> None:
        self.problem = problem
        self.code = code
        self.asked: list[Target] = []

    async def laid_out(self, payload: bytes, target: Target, mended: bytes | None) -> bytes:
        self.asked.append(target)
        raise ApiError(self.code, f"refused: {self.problem}", type_=self.problem)


def _thread_layout_forbidden(monkeypatch: pytest.MonkeyPatch) -> None:
    def never(*args: Any, **named: Any) -> bytes:
        raise AssertionError("the layout ran in a thread of this process")

    monkeypatch.setattr(tower_check_module, "_laid_out_for", never)


async def test_a_large_files_tower_is_judged_on_a_childs_layout(
    payload: bytes,
    children: ChildLayouts,
    every_file_is_large: None,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The judgement is the thread's own, the layout is a child's, and the same file,
    plate and tower room asked again starts no second child."""
    in_thread = tower_check(payload, H2C, plates=None, **ASKED)
    tower_check_module.forget_laid_out()
    objects3mf.forget_plate_boxes()
    _thread_layout_forbidden(monkeypatch)

    def no_parse(*args: Any, **named: Any) -> Any:
        raise AssertionError("this process parsed the laid-out file's meshes")

    # The child read the laid-out file's boxes too: the judgement parses no mesh here.
    monkeypatch.setattr(objects3mf, "_plate_boxes", no_parse)

    first = await tower_checked(payload, H2C, plates=None, **ASKED)
    again = await tower_checked(payload, H2C, plates=None, **ASKED)

    assert first is not None and first == in_thread == again
    assert children.started == 1


async def test_checks_of_one_file_at_once_share_one_child(
    payload: bytes,
    children: ChildLayouts,
    every_file_is_large: None,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _thread_layout_forbidden(monkeypatch)

    answers = await asyncio.gather(
        *(tower_checked(payload, H2C, plates=None, **ASKED) for _ in range(4))
    )

    assert all(answer == answers[0] for answer in answers)
    assert children.started == 1
    assert children.most_running == 1


async def test_a_small_files_tower_is_judged_in_a_thread(
    payload: bytes, children: ChildLayouts
) -> None:
    """A child's start costs seconds, which every first check of a file would wait: a
    small file's layout stays in a thread, kept by `tower_check._LAID_OUT`."""
    assert not checks_in_child(payload)

    check = await tower_checked(payload, H2C, plates=None, **ASKED)

    assert check == tower_check(payload, H2C, plates=None, **ASKED)
    assert children.started == 0


def test_a_file_is_small_by_its_bytes_and_by_what_it_inflates_to(
    payload: bytes, children: ChildLayouts, monkeypatch: pytest.MonkeyPatch
) -> None:
    assert not checks_in_child(payload)
    monkeypatch.setattr(send, "THREAD_LAYOUT_BYTES", len(payload) - 1)
    assert checks_in_child(payload)
    monkeypatch.setattr(send, "THREAD_LAYOUT_BYTES", len(payload))
    monkeypatch.setattr(send, "THREAD_LAYOUT_INFLATED", 1)
    assert checks_in_child(payload)
    # Not an archive: never a thread's.
    assert checks_in_child(b"not a 3MF")
    # A process that lays out in threads has nowhere else to lay out.
    use_layouts(None)
    assert not checks_in_child(payload)
    assert not checks_in_child(b"not a 3MF")


@pytest.mark.parametrize(
    ("problem", "code"),
    [
        (PLATE_FIT_PROBLEM, status.HTTP_409_CONFLICT),
        (LAYOUT_STOPPED_PROBLEM, status.HTTP_503_SERVICE_UNAVAILABLE),
    ],
)
async def test_a_refused_layout_judges_no_tower(
    payload: bytes, every_file_is_large: None, problem: str, code: int
) -> None:
    """A file that does not fit, and one the server cannot lay out: the plate-fit check
    and the run say why, and the check judges nothing."""
    refusing = _Refusing(problem, code)
    replaced = use_layouts(refusing)
    try:
        assert await tower_checked(payload, H2C, plates=None, **ASKED) is None
    finally:
        use_layouts(replaced)
    assert refusing.asked == [tower_target(payload, H2C, **ASKED)]


async def test_a_layout_a_busy_server_did_not_end_is_not_a_judgement(
    payload: bytes, every_file_is_large: None
) -> None:
    replaced = use_layouts(_Refusing(LAYOUT_BUSY_PROBLEM))
    try:
        with pytest.raises(TowerLayoutBusyError):
            await tower_checked(payload, H2C, plates=None, **ASKED)
    finally:
        use_layouts(replaced)


@pytest.mark.parametrize(
    "failure",
    [
        LayoutChildFailedError("the layout's process wrote no answer"),
        OSError(12, "Cannot allocate memory"),
    ],
)
async def test_a_layout_child_that_fails_is_not_a_judgement_and_the_check_answers_pending(
    payload: bytes, every_file_is_large: None, failure: Exception
) -> None:
    """A child with no answer, and one that could not be started: nothing was laid out
    and a retry may succeed. The judgement says so (`TowerLayoutBusyError`), the check
    answers pending, never a failed request, and the next check starts the layout
    again."""
    raising = _Raising(failure)
    replaced = use_layouts(raising)
    print_run.forget_tower_checks()
    request = print_run.PrintRunRequest.model_validate(
        {
            "printer_id": 1,
            "filament_plan": {"slots": []},
            "choices": {"nozzles": [{"size": "0.4"}], "tier": "standard"},
        }
    )
    source: Any = _Source(payload)
    try:
        with pytest.raises(TowerLayoutBusyError):
            await tower_checked(payload, H2C, plates=None, **ASKED)
        first = await print_run.check_tower_soon(None, source, request, "H2C")
        second = await print_run.check_tower_soon(None, source, request, "H2C")
    finally:
        use_layouts(replaced)
        print_run.forget_tower_checks()

    assert first == print_run.TowerChecked(pending=True) == second
    assert raising.asked == 3


class _Source:
    """What `print_run.check_tower_soon` reads of a print's source."""

    is_sliced = False

    def __init__(self, payload: bytes) -> None:
        self._payload = payload
        self.print_settings: dict[str, Any] = {}

    async def fetched_3mf(self, client: object) -> bytes:
        return self._payload


async def test_a_check_whose_layout_the_server_did_not_end_answers_pending_and_asks_again(
    payload: bytes, every_file_is_large: None
) -> None:
    """`layout-busy` says nothing of the file: the check answers pending, keeps no
    judgement, and the next check starts the layout again."""
    refusing = _Refusing(LAYOUT_BUSY_PROBLEM)
    replaced = use_layouts(refusing)
    print_run.forget_tower_checks()
    request = print_run.PrintRunRequest.model_validate(
        {
            "printer_id": 1,
            "filament_plan": {"slots": []},
            "choices": {"nozzles": [{"size": "0.4"}], "tier": "standard"},
        }
    )
    source: Any = _Source(payload)
    try:
        first = await print_run.check_tower_soon(None, source, request, "H2C")
        second = await print_run.check_tower_soon(None, source, request, "H2C")
    finally:
        use_layouts(replaced)
        print_run.forget_tower_checks()

    assert first == print_run.TowerChecked(pending=True) == second
    assert len(refusing.asked) == 2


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


def _replate_forbidden(monkeypatch: pytest.MonkeyPatch) -> None:
    def never(*args: Any, **named: Any) -> bytes:
        raise AssertionError("plate fit laid the file out in the check's thread")

    monkeypatch.setattr(builtin, "replate_3mf", never)


async def test_plate_fit_reads_a_large_multi_plate_files_layout_from_a_child(
    tmp_path: Path,
    children: ChildLayouts,
    every_file_is_large: None,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The check's thread lays nothing out: the layout ran in a child before it, once
    for the file, the plate and the tower room."""
    builtin.forget_plate_problems()
    model = tmp_path / "plates.3mf"
    _two_plates(model)
    context = _context(model)
    in_thread = builtin._multi_plate_problem(context, model.read_bytes(), False, False)
    builtin.forget_plate_problems()
    _replate_forbidden(monkeypatch)

    await lay_out_for_plate_fit(context)
    await lay_out_for_plate_fit(context)

    assert children.started == 1
    assert builtin._multi_plate_problem(context, model.read_bytes(), False, False) == in_thread
    assert in_thread == (2, None)
    assert builtin._plate_fit(context, builtin.PLATE_FIT) == []
    builtin.forget_plate_problems()


async def test_plate_fit_says_what_a_childs_layout_refused_for_the_plate(
    tmp_path: Path,
    children: ChildLayouts,
    every_file_is_large: None,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A plate that does not fit is the same finding, in the same words, as the
    thread's."""
    builtin.forget_plate_problems()
    model = tmp_path / "plates.3mf"
    _two_plates(model, size=400.0)
    context = _context(model)
    [in_thread] = builtin._plate_fit(context, builtin.PLATE_FIT)
    builtin.forget_plate_problems()
    _replate_forbidden(monkeypatch)

    await lay_out_for_plate_fit(context)

    [found] = builtin._plate_fit(context, builtin.PLATE_FIT)
    assert found.message == in_thread.message
    assert "does not fit" in found.message
    builtin.forget_plate_problems()


async def test_plate_fit_is_not_judged_when_the_server_could_not_lay_the_file_out(
    tmp_path: Path, every_file_is_large: None, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The refusal is the server's, not the plate's: the check is not run (its `plate`
    input is unavailable with the reason), and the thread lays nothing out."""
    builtin.forget_plate_problems()
    model = tmp_path / "plates.3mf"
    _two_plates(model)
    context = _context(model)
    _replate_forbidden(monkeypatch)
    replaced = use_layouts(_Refusing(LAYOUT_STOPPED_PROBLEM))
    try:
        await lay_out_for_plate_fit(context)
    finally:
        use_layouts(replaced)

    assert context.unavailable["plate"] == f"refused: {LAYOUT_STOPPED_PROBLEM}"
    assert not context.has("plate")
    builtin.forget_plate_problems()


class _Raising:
    """A process's layouts whose every layout raises ``error``."""

    def __init__(self, error: Exception) -> None:
        self.error = error
        self.asked = 0

    async def laid_out(self, payload: bytes, target: Target, mended: bytes | None) -> bytes:
        self.asked += 1
        raise self.error


_UNREADABLE = LayoutRefusedError("layout_unreadable", "ValueError: a plate cannot be read")
_NO_ANSWER = LayoutChildFailedError("the layout's process wrote no answer")


@pytest.mark.parametrize(
    ("error", "reason"),
    [
        # The layout's own exception, as the process's layouts raise it (#10311).
        (_UNREADABLE, _UNREADABLE.detail),
        (_NO_ANSWER, f"The file could not be laid out for the printer: {_NO_ANSWER}"),
    ],
)
async def test_a_layout_that_raises_skips_plate_fit_and_the_other_checks_run(
    tmp_path: Path,
    every_file_is_large: None,
    monkeypatch: pytest.MonkeyPatch,
    error: Exception,
    reason: str,
) -> None:
    """The layout's own exception, or a child with no answer, is not the request's
    failure: the report comes back with plate fit in `skipped` and its reason."""
    builtin.forget_plate_problems()
    model = tmp_path / "plates.3mf"
    _two_plates(model)
    context = _context(model)
    _replate_forbidden(monkeypatch)
    replaced = use_layouts(_Raising(error))
    try:
        await lay_out_for_plate_fit(context)
    finally:
        use_layouts(replaced)

    report = build_report(context, [], detail="advanced")
    skipped = {row.id: row for row in report.skipped}
    [missing] = skipped["SB4001"].missing
    assert missing.name == "plate"
    assert missing.reason == reason
    builtin.forget_plate_problems()


@pytest.mark.parametrize("in_children", [False, True])
async def test_a_damaged_multi_plate_file_skips_plate_fit_alike_in_a_thread_and_a_child(
    tmp_path: Path,
    children: ChildLayouts,
    every_file_is_large: None,
    in_children: bool,
) -> None:
    """A multi-plate file whose model entries are cut off (#10351): the layout cannot
    read it. In a thread and in a child alike, plate fit is in `skipped` with the
    layout's own refusal, and the report comes back."""
    builtin.forget_plate_problems()
    model = tmp_path / "plates.3mf"
    _two_plates(model)
    model.write_bytes(_cut(model.read_bytes()))
    if not in_children:
        use_layouts(None)
    context = _context(model)

    await lay_out_for_plate_fit(context)

    report = build_report(context, [], detail="advanced")
    skipped = {row.id: row for row in report.skipped}
    [missing] = skipped["SB4001"].missing
    assert missing.name == "plate"
    assert missing.reason is not None
    assert missing.reason.startswith("This file cannot be read, so it was not sliced or sent (")
    assert children.started == (1 if in_children else 0)
    builtin.forget_plate_problems()


async def test_a_file_the_server_cannot_lay_out_judges_no_tower_and_plate_fit_says_why(
    tmp_path: Path, every_file_is_large: None, monkeypatch: pytest.MonkeyPatch
) -> None:
    """`layout-stopped` (#10351): the tower check judges nothing and says nothing of its
    own; the reason reaches the person through plate fit, which is skipped with the
    layout's refusal for the same file."""
    builtin.forget_plate_problems()
    model = tmp_path / "plates.3mf"
    _two_plates(model)
    payload = model.read_bytes()
    context = _context(model)
    _replate_forbidden(monkeypatch)
    refusing = _Refusing(LAYOUT_STOPPED_PROBLEM)
    replaced = use_layouts(refusing)
    try:
        tower = await tower_checked(
            payload,
            H2C,
            choice=PrimeTowerChoice(enabled=True),
            overrides={},
            template={},
            plates=None,
        )
        await lay_out_for_plate_fit(context)
    finally:
        use_layouts(replaced)

    assert tower is None
    report = build_report(context, [], detail="advanced")
    skipped = {row.id: row for row in report.skipped}
    [missing] = skipped["SB4001"].missing
    assert missing.reason == f"refused: {LAYOUT_STOPPED_PROBLEM}"
    builtin.forget_plate_problems()


async def test_a_kept_layout_has_its_boxes_again_after_the_memo_dropped_them(
    payload: bytes,
    children: ChildLayouts,
    every_file_is_large: None,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """#10351: a layout answered from the process's kept files gets the boxes its child
    read, so the judgement parses no mesh here even after `objects3mf._BOXES` dropped
    the file."""
    first = await tower_checked(payload, H2C, plates=None, **ASKED)
    objects3mf.forget_plate_boxes()

    def no_parse(*args: Any, **named: Any) -> Any:
        raise AssertionError("this process parsed the laid-out file's meshes")

    monkeypatch.setattr(objects3mf, "_plate_boxes", no_parse)

    again = await tower_checked(payload, H2C, plates=None, **ASKED)

    assert again == first and first is not None
    assert children.started == 1


async def test_a_kept_layout_that_left_the_file_as_found_has_its_boxes_again(
    payload: bytes, children: ChildLayouts, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A layout that changes nothing answers the file as found: the boxes its child
    read are that file's, and a second ask, answered from the kept layouts, gives them
    back after the memo dropped them."""
    with zipfile.ZipFile(io.BytesIO(payload)) as source:
        kept = {name: source.read(name) for name in source.namelist()}
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as copy:
        for name, data in kept.items():
            # With no project settings nothing can be stated into the file: `as_is`.
            if name != PROJECT_SETTINGS_NAME:
                copy.writestr(name, data)
    as_found = out.getvalue()
    target = Target(H2C)
    expected = objects3mf.plate_boxes(as_found)
    objects3mf.forget_plate_boxes()

    assert await children.laid_out(as_found, target, None) is as_found
    assert children.started == 1
    objects3mf.forget_plate_boxes()

    def no_parse(*args: Any, **named: Any) -> Any:
        raise AssertionError("this process parsed the file's meshes")

    monkeypatch.setattr(objects3mf, "_plate_boxes", no_parse)

    assert await children.laid_out(as_found, target, None) is as_found
    assert children.started == 1
    again = objects3mf.kept_plate_boxes(as_found)
    assert again is not None and again.count == expected.count
    assert sorted(again.boxes) == sorted(expected.boxes)


def test_a_dropped_layout_drops_its_boxes_and_markers_are_bounded_by_count(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A layout that left the file as found is a marker of no size, so the bytes' room
    bounds no number of them: the count does, and a dropped layout's boxes go with it."""
    monkeypatch.setattr(layout_child, "KEPT_LAYOUTS", 2)
    kept = layout_child._Kept(1 << 20, tmp_path)
    boxes = objects3mf.PlateBoxes({1: np.zeros((2, 3))}, 1)

    for key in ("first", "second", "third"):
        kept.keep(key, None, boxes)

    assert kept.read("first") == (False, None)
    assert kept.boxes("first") is None
    assert kept.read("third") == (True, None)
    assert kept.boxes("third") is boxes


def test_kept_layouts_stay_within_their_room_as_layouts_are_replaced_and_dropped(
    tmp_path: Path,
) -> None:
    """The room counts each kept layout's bytes once: a layout kept again under its key
    replaces its bytes, and a dropped one gives its bytes back."""
    kept = layout_child._Kept(10, tmp_path)

    kept.keep("first", b"1234")
    kept.keep("first", b"123456")
    kept.keep("second", b"1234")
    assert kept.read("first") == (True, b"123456")
    assert kept.read("second") == (True, b"1234")

    # Past the room: the oldest read goes, and its bytes are free for the next.
    kept.keep("third", b"12")
    assert kept.read("first") == (False, None)
    kept.keep("fourth", b"1234")
    assert kept.read("second") == (True, b"1234")
    assert kept.read("third") == (True, b"12")
    assert kept.read("fourth") == (True, b"1234")


def test_a_kept_layout_whose_file_is_gone_gives_its_bytes_back(tmp_path: Path) -> None:
    """A read that finds a kept layout's file gone drops the layout, and its bytes no
    longer count against the room: the next layouts fit beside the one that stays."""
    kept = layout_child._Kept(10, tmp_path)
    kept.keep("gone", b"123456")
    kept.keep("stays", b"1234")
    kept._path("gone").unlink()

    assert kept.read("gone") == (False, None)
    kept.keep("next", b"123456")

    assert kept.read("stays") == (True, b"1234")
    assert kept.read("next") == (True, b"123456")


def test_layouts_with_boxes_take_no_shared_store() -> None:
    """A layout found among the workers' shared ones has no boxes, so its judgement
    would parse the meshes in this process: the two are refused together."""

    class Shared:
        async def find(self, key: str, into: Path) -> Path | bool:
            return False

        async def keep(self, key: str, laid: bytes | None) -> bool:
            return False

    with pytest.raises(ValueError, match="not shared"):
        ChildLayouts(shared=Shared(), boxes=True)


async def test_a_one_plate_file_and_a_small_file_start_no_child(
    tmp_path: Path, children: ChildLayouts, monkeypatch: pytest.MonkeyPatch
) -> None:
    builtin.forget_plate_problems()
    small = tmp_path / "plates.3mf"
    _two_plates(small)
    await lay_out_for_plate_fit(_context(small))
    monkeypatch.setattr(send, "THREAD_LAYOUT_BYTES", 0)
    one = tmp_path / "one.3mf"
    _two_colours(one)
    await lay_out_for_plate_fit(_context(one))

    assert children.started == 0
    builtin.forget_plate_problems()


#: How much the API's process may hold after its rounds over what it held before them.
#: Measured on 2026-12-13 (WSL2, glibc 2.39, `api_layout_memory_probe`, the file of
#: `_sphere_file`, four rounds), the growth after the last round: 16 MiB with the API's
#: settings (`child`); 55 MiB with the layouts in children and an arena per thread; 111
#: MiB with the layouts in threads (`thread`), still growing with each round.
API_GROWTH_CEILING = 32 * 1024 * 1024
ROUNDS = 4


def test_the_api_lays_out_in_children_unless_it_serves_the_print_queue_itself(
    settings: Settings,
) -> None:
    """Prod's API has a print worker of its own beside it: its layouts are children.
    One process that serves the print queue too (dev, the tests) lays out in threads."""
    from fastapi.testclient import TestClient

    before = send.layouts()
    with TestClient(create_app(settings)):
        own = send.layouts()
        assert isinstance(own, ChildLayouts)
    assert send.layouts() is before

    alone = settings.model_copy(update={"temporal_print_worker_inprocess": True})
    with TestClient(create_app(alone)):
        assert send.layouts() is before


#: The longest a worker's read may take while the API lays a large file out. The watch's
#: calls give the API 2 s (`crud/print.py` `WATCH_CALL_TIMEOUT`).
READ_BOUND_S = 2.0
#: The most a typical read (the median) may take: far under the bound, so a process that
#: holds every read up fails although each read ends within it.
TYPICAL_READ_S = READ_BOUND_S / 10
#: The reads that measure what one read costs this process before the layout (#10552).
CALIBRATION_READS = 20


async def test_a_workers_read_is_answered_while_a_large_file_is_laid_out(
    tmp_path: Path, children: ChildLayouts
) -> None:
    """#10293, prod 2026-12-13: while the API worked on large files in threads of its
    process, which share one interpreter lock with its event loop, the print workers'
    CRUD reads timed out. The layout's work is a child's: this process, which serves
    the read from a thread of its own, uses little processor time meanwhile, and each
    read but a stalled one is answered within the watch's bound."""
    payload = _sphere_file(tmp_path / "spheres.3mf", subdivisions=6).read_bytes()
    assert checks_in_child(payload)
    took: list[float] = []

    async def reads(remote: RemotePrinterStore, done: asyncio.Event) -> None:
        while not done.is_set():
            began = time.monotonic()
            assert await asyncio.to_thread(remote.opens_access_codes) is False
            took.append(time.monotonic() - began)
            await asyncio.sleep(0.05)

    with _remote(_app(None)) as remote:
        # What one read costs this process, the server thread's share included, measured
        # with nothing else running: the reads during the layout are this process's work
        # too, and a loaded runner makes more of them (#10552).
        began = time.process_time()
        for _ in range(CALIBRATION_READS):
            assert await asyncio.to_thread(remote.opens_access_codes) is False
        per_read = (time.process_time() - began) / CALIBRATION_READS
        done = asyncio.Event()
        reading = asyncio.ensure_future(reads(remote, done))
        own, theirs = time.process_time(), _children_cpu()
        try:
            check = await tower_checked(payload, H2C, plates=None, **ASKED)
        finally:
            own, theirs = time.process_time() - own, _children_cpu() - theirs
            done.set()
            await reading

    assert check is not None
    assert children.started == 1
    # Judged as a group (#10519): one stall of a loaded runner may hold up one read past
    # the bound, whatever the child does. When the layout held up this process (#10293),
    # every read waited.
    ordered = sorted(took)
    assert len(ordered) > 1, ordered
    assert ordered[-2] < READ_BOUND_S, ordered
    assert statistics.median(ordered) < TYPICAL_READ_S, ordered
    # The work was the child's. In threads of this process all of it is this process's,
    # and the child's time is about 0. `per_read` is measured with nothing else running,
    # so on a loaded runner it takes out less than the reads cost; the bound leaves that
    # extra cost room and still fails when the child does nothing (#10603).
    layout_own = own - per_read * len(took)
    assert layout_own < theirs, (own, per_read, len(took), theirs)


def _children_cpu() -> float:
    used = resource.getrusage(resource.RUSAGE_CHILDREN)
    return used.ru_utime + used.ru_stime


@pytest.mark.skipif(not sys.platform.startswith("linux"), reason="reads /proc/self/statm")
def test_an_api_process_that_checks_and_exports_file_after_file_stays_level(
    tmp_path: Path,
) -> None:
    """The regression of #10249: the API's process after each round of a tower
    judgement and a printer export's layout of one file, on its default executor with
    every thread started. In a process of its own (`api_layout_memory_probe`), so
    pytest's own memory is not in the numbers."""
    file = _sphere_file(tmp_path / "spheres.3mf")

    ran = subprocess.run(
        [
            sys.executable,
            "-m",
            "tests.bambuddy.api_layout_memory_probe",
            str(file),
            "child",
            str(ROUNDS),
        ],
        cwd=BACKEND,
        env={**os.environ, "TMPDIR": str(tmp_path)},
        capture_output=True,
        text=True,
        timeout=900,
        check=False,
    )

    assert ran.returncode == 0, ran.stderr[-2000:]
    read = json.loads(ran.stdout.splitlines()[-1])
    growth = [after - read["start"] for after in read["rounds"]]
    assert max(growth) < API_GROWTH_CEILING, growth
    # The children did the work: each held more than the ceiling.
    assert read["children_peak"] > API_GROWTH_CEILING
    # A tower judgement's and an export's, each round.
    assert read["children"] == 2 * ROUNDS
