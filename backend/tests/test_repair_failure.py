"""A mesh repair that cannot be run ends a slice, a send or an export as one typed
problem, and holds Print in the check (#10219)."""

from __future__ import annotations

from pathlib import Path
from typing import Any

import httpx
import pytest

from scadbuddy.bambuddy import print_run, send
from scadbuddy.bambuddy.send import (
    MESH_REPAIR_FAILED,
    MESH_REPAIR_FAILED_PROBLEM,
    MeshRepairNotRunError,
    Target,
    laid_out_for,
)
from scadbuddy.core.problems import ApiError
from scadbuddy.crud.client import CrudRefusedError, CrudUnavailableError
from scadbuddy.crud.print import (
    MeshRepairApiError,
    MeshRepairRunFailedError,
    MeshRepairTimeoutError,
    MeshRepairTransferError,
    RemoteMeshRepairs,
)
from scadbuddy.render import repair
from scadbuddy.render.plate import DEFAULT_PLATE
from scadbuddy.render.repair import RepairReport, RepairUnavailableError
from scadbuddy.slicing.mesh_repair import MeshRepairFailedError
from scadbuddy.workflows.print_activities import raised_as
from scadbuddy.workflows.print_models import FAILED
from scadbuddy.workflows.problems import OPERATION_UNEXPECTED_DETAIL, problem_of
from tests.test_mesh_repair_activity import _with_speck

#: Every way the process's repairer fails to give a repair, the reason the problem
#: names, and how often the repairer is asked (a failure worth another try is asked
#: `send.REPAIR_TRIES` times).
FAILURES: list[tuple[str, Exception, str, int]] = [
    (
        "the run ended without a result",
        MeshRepairRunFailedError("the mesh repair failed: TransferFailedError: ConnectTimeout"),
        "the mesh repair failed: TransferFailedError: ConnectTimeout",
        1,
    ),
    (
        "the run did not end in time",
        MeshRepairTimeoutError("the mesh repair of 0123456789ab did not end in time"),
        "the mesh repair of 0123456789ab did not end in time",
        1,
    ),
    (
        "a transfer failed",
        MeshRepairTransferError("the read of the repaired file failed: ConnectTimeout"),
        "the read of the repaired file failed: ConnectTimeout",
        send.REPAIR_TRIES,
    ),
    (
        "the API did not answer",
        MeshRepairApiError("ScadBuddy's API did not answer"),
        "ScadBuddy's API did not answer",
        1,
    ),
    (
        "the API could not start it",
        MeshRepairFailedError("the mesh repair could not be started or read: RPCError"),
        "the mesh repair could not be started or read: RPCError",
        1,
    ),
    (
        "any other",
        RepairUnavailableError("the render worker is away"),
        "the render worker is away",
        1,
    ),
]


@pytest.fixture(autouse=True)
def pauses(monkeypatch: pytest.MonkeyPatch) -> list[float]:
    """The waits `laid_out_for` asked for between two asks; none of them is waited."""
    asked: list[float] = []

    async def pause(seconds: float) -> None:
        asked.append(seconds)

    monkeypatch.setattr(send, "repair_pause", pause)
    return asked


@pytest.mark.parametrize(
    ("error", "reason", "asked"),
    [row[1:] for row in FAILURES],
    ids=[row[0] for row in FAILURES],
)
async def test_a_repair_that_cannot_run_ends_the_layout_as_one_typed_problem(
    tmp_path: Path, error: Exception, reason: str, asked: int
) -> None:
    """The send, the native copy and the printer export all lay out through
    `laid_out_for`: its problem is what a slice, a send, a quote or an export ends
    with. It names the repair, the reason and the way on, never another service, and
    an activity does not try it again."""
    payload = _with_speck(tmp_path)
    calls: list[int] = []

    async def failing(sent: bytes) -> tuple[bytes, RepairReport]:
        calls.append(len(sent))
        raise error

    repair.forget_repairs()
    previous = repair.use_repairer(lambda: failing)
    try:
        with pytest.raises(MeshRepairNotRunError) as raised:
            await laid_out_for(payload, Target(DEFAULT_PLATE, repair=True))
    finally:
        repair.use_repairer(previous)
    assert len(calls) == asked

    failed = raised.value
    assert isinstance(failed, ApiError)
    assert (failed.status, failed.type) == (503, MESH_REPAIR_FAILED_PROBLEM)
    assert failed.extensions == {"reason": MESH_REPAIR_FAILED, "repair_detail": reason}
    assert failed.detail == (
        f"The mesh repair failed, so the file was not sliced or sent: {reason}. "
        'Try again, or turn off "Repair the mesh" to use the file as it is.'
    )
    assert "Bambuddy" not in failed.detail

    # What an operation or a run records for the activity that raised it.
    recorded = problem_of(raised_as(failed, FAILED), unexpected=OPERATION_UNEXPECTED_DETAIL)
    assert (recorded.status, recorded.type, recorded.detail) == (
        503,
        MESH_REPAIR_FAILED_PROBLEM,
        failed.detail,
    )
    assert recorded.extensions["reason"] == MESH_REPAIR_FAILED
    assert raised_as(failed, FAILED).non_retryable


async def test_a_transfer_that_fails_once_is_tried_again(
    tmp_path: Path, pauses: list[float]
) -> None:
    payload = _with_speck(tmp_path)
    mended, report = repair.repair_3mf(payload)
    calls: list[int] = []

    async def flaky(sent: bytes) -> tuple[bytes, RepairReport]:
        calls.append(len(sent))
        if len(calls) == 1:
            raise MeshRepairTransferError("the read of the repaired file failed: ReadError")
        return mended, report

    repair.forget_repairs()
    previous = repair.use_repairer(lambda: flaky)
    try:
        await laid_out_for(payload, Target(DEFAULT_PLATE, repair=True))
    finally:
        repair.use_repairer(previous)
        repair.forget_repairs()
    assert len(calls) == 2
    assert pauses == [send.REPAIR_RETRY_PAUSE_S]


async def test_a_target_without_the_repair_asks_no_repairer(tmp_path: Path) -> None:
    async def never(sent: bytes) -> tuple[bytes, RepairReport]:
        raise AssertionError("no repair is asked for")

    previous = repair.use_repairer(lambda: never)
    try:
        await laid_out_for(_with_speck(tmp_path), Target(DEFAULT_PLATE))
    finally:
        repair.use_repairer(previous)


class _Api:
    def __init__(self, error: Exception) -> None:
        self.error = error

    async def request(self, method: str, path: str, **sent: Any) -> httpx.Response:
        raise self.error


@pytest.mark.parametrize(
    "error",
    [
        CrudUnavailableError("GET mesh-repairs: no answer", "unreached"),
        CrudRefusedError(409, {"detail": "the file is no longer stored"}),
    ],
    ids=["no answer", "refused"],
)
async def test_the_print_workers_api_failures_are_the_repairs(error: Exception) -> None:
    """The print worker's client answers an API that does not answer, or refuses, as a
    repair that could not be run: no CRUD error escapes to fail an activity as an
    unexpected failure."""
    remote = RemoteMeshRepairs(_Api(error))  # type: ignore[arg-type]
    with pytest.raises(MeshRepairApiError) as raised:
        await remote.repaired(b"file")
    assert isinstance(raised.value, RepairUnavailableError)


def test_an_api_failure_is_not_asked_again() -> None:
    """The CRUD client already asked again within its budget."""
    assert MeshRepairApiError.again is False


async def test_an_api_that_answered_with_a_reason_is_quoted() -> None:
    """The API's own 5xx problem (its Temporal did not answer) is the reason, not "did
    not answer"."""
    away = CrudUnavailableError(
        "GET mesh-repairs: 503",
        "unavailable",
        {"reason": "mesh_repair_failed", "detail": "The mesh repair could not be started."},
    )
    remote = RemoteMeshRepairs(_Api(away))  # type: ignore[arg-type]
    with pytest.raises(MeshRepairApiError, match="could not be started"):
        await remote.repaired(b"file")


class _Source:
    is_sliced = False

    def __init__(self, payload: bytes) -> None:
        self._payload = payload

    async def fetched_3mf(self, client: object) -> bytes:
        return self._payload


class _Asked:
    repair_mesh = True


async def test_the_check_names_the_reason_and_holds_print(tmp_path: Path) -> None:
    """The check's report carries why the repair could not run, and the check refuses
    the print in the words a slice would end with."""
    payload = _with_speck(tmp_path)

    async def failing(sent: bytes) -> tuple[bytes, RepairReport]:
        raise MeshRepairRunFailedError("the mesh repair failed: ConnectTimeout")

    source: Any = _Source(payload)
    repair.forget_repairs()
    previous = repair.use_repairer(lambda: failing)
    try:
        checked = await print_run.check_repair(None, source, _Asked())
    finally:
        repair.use_repairer(previous)
    assert checked.report == RepairReport(
        skipped="unavailable", detail="the mesh repair failed: ConnectTimeout"
    )
    assert print_run.repair_errors(checked) == [
        "The mesh repair could not run, so this print cannot start with "
        '"Repair the mesh" on: the mesh repair failed: ConnectTimeout. '
        'Check again in a minute, or turn off "Repair the mesh" to print the file as it is.'
    ]


@pytest.mark.parametrize(
    "checked",
    [
        print_run.RepairChecked(),
        print_run.RepairChecked(pending=True),
        print_run.RepairChecked(RepairReport(changed=True), False, b"repaired"),
        print_run.RepairChecked(RepairReport(), False, b"as found"),
        print_run.RepairChecked(RepairReport(skipped="too_large"), False, None),
        print_run.RepairChecked(RepairReport(skipped="layout"), False, None),
        print_run.RepairChecked(RepairReport(skipped="unreadable"), False, None),
    ],
    ids=[
        "not asked",
        "pending",
        "repaired",
        "nothing to repair",
        "too_large",
        "layout",
        "unreadable",
    ],
)
def test_only_a_repair_that_could_not_run_holds_print(checked: print_run.RepairChecked) -> None:
    assert print_run.repair_errors(checked) == []
