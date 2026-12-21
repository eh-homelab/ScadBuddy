"""``Operation`` (#1053, spec 2026-10-01 §4.2) against fake activities registered under
the real names, on a dev server: the generic command every Bambuddy write runs as."""

from __future__ import annotations

import asyncio
import contextlib
import dataclasses
import uuid
from collections.abc import AsyncIterator, Callable
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from typing import Any, cast

import pytest
from temporalio import activity
from temporalio.api.enums.v1 import EventType
from temporalio.client import Client, WorkflowFailureError, WorkflowHistory
from temporalio.common import RetryPolicy, WorkflowIDReusePolicy
from temporalio.exceptions import ApplicationError
from temporalio.testing import ActivityEnvironment
from temporalio.worker import UnsandboxedWorkflowRunner, Worker

from scadbuddy.api import models as models_api
from scadbuddy.api.deps import AppState
from scadbuddy.bambuddy.errors import LAYOUT_BUSY_PROBLEM, SCOPE_PROBLEM, UNAVAILABLE_PROBLEM
from scadbuddy.bambuddy.runs import PrintRunError
from scadbuddy.core.problems import ApiError
from scadbuddy.crud.client import CrudRefusedError
from scadbuddy.library.model_operations import DELETED_OUTPUTS, model_kinds
from scadbuddy.operations.kinds import (
    CHECK_ON_BAMBUDDY,
    UNCONFIRMED_PROBLEM,
    FinalApiError,
    OperationKind,
    before_the_effect,
    first_attempt_only,
    record,
    recorded,
    run_record,
    stopped_short,
    waiting_on_bambuddy,
)
from scadbuddy.operations.store import Operation
from scadbuddy.workflows import operation, operation_activities
from scadbuddy.workflows.commands import start_command
from scadbuddy.workflows.operation import OperationWorkflow
from scadbuddy.workflows.operation_activities import _kind_activities
from scadbuddy.workflows.operation_models import (
    ANSWER_ON_RUN_PATCH,
    HEARTBEAT_THROTTLE,
    PRELUDE_PATCH,
    RUN_TOTAL_PATCH,
    FinishOp,
    InsertOp,
    OperationAnswer,
    OperationInput,
    PreludeStep,
    RunOp,
)
from scadbuddy.workflows.print_models import FAILED, REFUSED
from scadbuddy.workflows.problems import (
    OPERATION_CANCELLED,
    OPERATION_CHECK_TIMED_OUT,
    OPERATION_UNEXPECTED_DETAIL,
    operation_cancelled_running,
    operation_interrupted,
    operation_unexpected_running_detail,
    problem_of,
)
from tests.support.temporal import temporal_client

pytestmark = pytest.mark.requires_temporal

REFUSAL = PrintRunError(status=409, title="Conflict", detail="archive 5 was deleted")
BAMBUDDY_502 = PrintRunError(status=502, title="Bad Gateway", detail="Bambuddy said no")


class Fake:
    def __init__(self) -> None:
        self.calls: list[str] = []
        self.refuse = False
        self.run_error: Exception | None = None
        self.hold = asyncio.Event()
        self.hold.set()
        #: Set, the check waits on it, so a test can act while it is in flight.
        self.check_gate: asyncio.Event | None = None
        #: Set, the insert waits on it.
        self.insert_gate: asyncio.Event | None = None
        #: Set, the finish waits on it.
        self.finish_gate: asyncio.Event | None = None
        #: Set, the run's first attempt waits on it without heartbeating (#4635).
        self.first_attempt_gate: asyncio.Event | None = None

    def _op(self, status: str = "running", **fields: Any) -> Operation:
        return Operation(
            id="op-1",
            kind="test",
            subject="s",
            status=status,  # type: ignore[arg-type]
            created_at=datetime(2026, 10, 3, tzinfo=UTC),
            **fields,
        )

    @activity.defn(name="op.test.check")
    async def check(self, request: dict[str, Any]) -> dict[str, Any]:
        self.calls.append("check")
        if self.check_gate is not None:
            await self.check_gate.wait()
        if self.refuse:
            raise ApplicationError(REFUSAL.detail, REFUSAL, type=REFUSED, non_retryable=True)
        return {"checked": True}

    @activity.defn(name="op_insert")
    async def insert(self, input: InsertOp) -> Operation:
        self.calls.append("insert")
        if self.insert_gate is not None:
            await self.insert_gate.wait()
        return self._op()

    @activity.defn(name="op.test.run")
    async def run(self, input: RunOp) -> dict[str, Any]:
        self.calls.append("run")
        assert input.checked == {"checked": True}
        if self.first_attempt_gate is not None and activity.info().attempt == 1:
            await self.first_attempt_gate.wait()
        await self.hold.wait()
        if self.run_error is not None:
            raise self.run_error
        return {"queue_item_id": 7}

    @activity.defn(name="op_finish")
    async def finish(self, input: FinishOp) -> Operation:
        self.calls.append("finish:ok" if input.error is None else f"finish:{input.error.status}")
        if self.finish_gate is not None:
            await self.finish_gate.wait()
        if input.error is not None:
            return self._op("failed", error=input.error)
        return self._op("succeeded", result=input.result)

    def all(self) -> list[Callable[..., Any]]:
        return [self.check, self.insert, self.run, self.finish]


@pytest.fixture
async def client() -> AsyncIterator[Client]:
    async with temporal_client() as connected:
        yield connected


@pytest.fixture
def fake() -> Fake:
    return Fake()


@pytest.fixture
async def worker(client: Client, fake: Fake) -> AsyncIterator[str]:
    queue = f"op-{uuid.uuid4().hex[:8]}"
    async with Worker(
        client, task_queue=queue, workflows=[OperationWorkflow], activities=fake.all()
    ):
        yield queue


def op_input(
    *,
    run_attempts: int = 1,
    answer_running: bool = False,
    where: str = "Bambuddy",
    run_total_s: float | None = None,
) -> OperationInput:
    return OperationInput(
        kind="test",
        subject="s",
        key=uuid.uuid4().hex,
        request={"archive_id": 5},
        run_attempts=run_attempts,
        run_total_s=run_total_s,
        answer_running=answer_running,
        where=where,
    )


async def start(client: Client, queue: str, arg: OperationInput) -> OperationAnswer:
    return await start_command(
        client,
        "Operation",
        arg,
        id=f"op-{arg.kind}-{arg.key}",
        task_queue=queue,
        update="accepted",
        result_type=OperationAnswer,
        reuse=WorkflowIDReusePolicy.ALLOW_DUPLICATE_FAILED_ONLY,
    )


async def ended(client: Client, arg: OperationInput) -> Operation:
    handle = client.get_workflow_handle(f"op-{arg.kind}-{arg.key}", result_type=Operation)
    result: Operation = await handle.result()
    return result


def patch_markers(history: WorkflowHistory, patch: str) -> int:
    """How many of the history's markers record ``patch``: its id is in the marker's
    details."""
    return sum(
        e.event_type == EventType.EVENT_TYPE_MARKER_RECORDED
        and patch.encode() in e.marker_recorded_event_attributes.SerializeToString()
        for e in history.events
    )


async def test_a_refusal_answers_the_update_and_writes_nothing(
    client: Client, worker: str, fake: Fake
) -> None:
    fake.refuse = True
    arg = op_input()
    answer = await start(client, worker, arg)
    assert answer.operation is None and answer.refusal == REFUSAL
    with pytest.raises(WorkflowFailureError):
        await ended(client, arg)
    assert fake.calls == ["check"]


async def test_a_done_kind_answers_the_finished_operation(
    client: Client, worker: str, fake: Fake
) -> None:
    arg = op_input()
    answer = await start(client, worker, arg)
    assert answer.operation is not None and answer.operation.status == "succeeded"
    assert answer.operation.result == {"queue_item_id": 7} and not answer.repeated
    await ended(client, arg)
    assert fake.calls == ["check", "insert", "run", "finish:ok"]


async def test_a_done_kind_answers_when_its_run_returns_not_after_the_finish(
    client: Client, worker: str, fake: Fake
) -> None:
    """#7447: ``op_finish`` needs a workflow task of its own, which can be lost (#7288);
    the caller had the run's result only after it, past the route's Update deadline."""
    fake.finish_gate = asyncio.Event()
    arg = op_input()
    answer = await asyncio.wait_for(start(client, worker, arg), timeout=10)
    assert answer.operation is not None and answer.operation.status == "succeeded"
    assert answer.operation.result == {"queue_item_id": 7}
    assert answer.operation.finished_at is not None and not answer.repeated
    fake.finish_gate.set()
    assert (await ended(client, arg)).status == "succeeded"
    assert fake.calls == ["check", "insert", "run", "finish:ok"]


async def test_a_failed_run_answers_its_problem_before_the_finish(
    client: Client, worker: str, fake: Fake
) -> None:
    fake.finish_gate = asyncio.Event()
    fake.run_error = ApplicationError(
        BAMBUDDY_502.detail, BAMBUDDY_502, type=FAILED, non_retryable=True
    )
    arg = op_input()
    answer = await asyncio.wait_for(start(client, worker, arg), timeout=10)
    assert answer.operation is not None and answer.operation.status == "failed"
    assert answer.operation.error == BAMBUDDY_502 and answer.operation.result is None
    fake.finish_gate.set()
    assert (await ended(client, arg)).status == "failed"


async def test_a_kind_that_answers_running_answers_once_recorded(
    client: Client, worker: str, fake: Fake
) -> None:
    """#2462: the dialog's background slice answers with its record while the effect
    still runs, not after it, which rode out the 10 s command deadline every time."""
    fake.hold.clear()
    arg = op_input(answer_running=True)
    answer = await start(client, worker, arg)
    assert answer.operation is not None and answer.operation.status == "running"
    assert "finish:ok" not in fake.calls
    fake.hold.set()
    assert (await ended(client, arg)).status == "succeeded"
    assert fake.calls == ["check", "insert", "run", "finish:ok"]


async def test_an_effect_failure_completes_with_the_problem(
    client: Client, worker: str, fake: Fake
) -> None:
    """§4.2: once the record exists, every outcome completes the execution."""
    fake.run_error = ApplicationError(
        BAMBUDDY_502.detail, BAMBUDDY_502, type=FAILED, non_retryable=True
    )
    arg = op_input()
    answer = await start(client, worker, arg)
    assert answer.operation is not None and answer.operation.error == BAMBUDDY_502
    assert (await ended(client, arg)).status == "failed"
    assert fake.calls[-1] == "finish:502"


async def test_an_unexpected_effect_error_says_the_effect_may_have_happened(
    client: Client, worker: str, fake: Fake
) -> None:
    """Review #1063 (second) 1: a crash or timeout in the run may come after Bambuddy
    took the write, so the record warns as a cancel mid-run does."""
    fake.run_error = RuntimeError("boom")
    arg = op_input()
    answer = await start(client, worker, arg)
    assert answer.operation is not None and answer.operation.error is not None
    assert answer.operation.error.status == 500
    assert answer.operation.error.detail == operation_unexpected_running_detail("Bambuddy")
    assert operation_unexpected_running_detail("Bambuddy") != OPERATION_UNEXPECTED_DETAIL


async def test_the_run_activity_takes_the_kinds_attempts(
    client: Client, worker: str, fake: Fake
) -> None:
    attempts: dict[str, int] = {}
    for n in (1, 3):
        arg = op_input(run_attempts=n)
        await start(client, worker, arg)
        await ended(client, arg)
        handle = client.get_workflow_handle(f"op-{arg.kind}-{arg.key}")
        async for event in handle.fetch_history_events():
            if event.event_type == EventType.EVENT_TYPE_ACTIVITY_TASK_SCHEDULED:
                scheduled = event.activity_task_scheduled_event_attributes
                if scheduled.activity_type.name == "op.test.run":
                    attempts[f"run{n}"] = scheduled.retry_policy.maximum_attempts
                    heartbeat = scheduled.heartbeat_timeout.ToTimedelta().total_seconds()
                    attempts["run_heartbeat"] = int(heartbeat)
                if scheduled.activity_type.name == "op.test.check":
                    timeout = scheduled.start_to_close_timeout.ToTimedelta().total_seconds()
                    attempts["check_timeout"] = int(timeout)
    assert attempts == {"run1": 1, "run3": 3, "check_timeout": 8, "run_heartbeat": 30}


async def test_a_run_with_a_total_bound_bounds_all_its_attempts(
    client: Client, worker: str, fake: Fake
) -> None:
    """#8734: a kind's ``run_total`` is the run's schedule-to-close, behind its patch; a
    run without one schedules none and records no marker."""
    bounds: dict[str, float] = {}
    markers: dict[str, int] = {}
    for name, total in (("bounded", 120.0), ("unbounded", None)):
        arg = op_input(run_attempts=3, run_total_s=total)
        await start(client, worker, arg)
        await ended(client, arg)
        history = await client.get_workflow_handle(f"op-{arg.kind}-{arg.key}").fetch_history()
        markers[name] = patch_markers(history, RUN_TOTAL_PATCH)
        for event in history.events:
            if event.event_type == EventType.EVENT_TYPE_ACTIVITY_TASK_SCHEDULED:
                scheduled = event.activity_task_scheduled_event_attributes
                if scheduled.activity_type.name == "op.test.run":
                    timeout = scheduled.schedule_to_close_timeout.ToTimedelta()
                    bounds[name] = timeout.total_seconds()
    assert bounds == {"bounded": 120.0, "unbounded": 0.0}
    assert markers == {"bounded": 1, "unbounded": 0}


async def test_a_retryable_effect_failure_is_tried_again_and_records_the_last_problem(
    client: Client, worker: str, fake: Fake
) -> None:
    """#1144: a transient Bambuddy failure of a kind that may run again is retried up to
    the kind's attempts; when every attempt meets it, the record keeps its problem."""
    fake.run_error = ApplicationError(BAMBUDDY_502.detail, BAMBUDDY_502, type=FAILED)
    arg = op_input(run_attempts=2)
    answer = await start(client, worker, arg)
    assert answer.operation is not None and answer.operation.error == BAMBUDDY_502
    assert fake.calls.count("run") == 2


#: Bambuddy's answers, as `bambuddy/errors.py` maps them.
GATEWAY_503 = ApiError(502, "Bambuddy answered 503", type_=UNAVAILABLE_PROBLEM, bambuddy_status=503)
NO_ANSWER = ApiError(504, "could not reach Bambuddy: ReadTimeout", type_=UNAVAILABLE_PROBLEM)
REFUSED_CONNECT = ApiError(502, "could not reach Bambuddy: ConnectError", type_=UNAVAILABLE_PROBLEM)
BAMBUDDY_500 = ApiError(
    502, "Bambuddy answered 500", type_=UNAVAILABLE_PROBLEM, bambuddy_status=500
)
SCOPE = ApiError(409, "Bambuddy refused the API key", type_=SCOPE_PROBLEM, bambuddy_status=403)
#: #10276: a layout that a busy server did not end (`bambuddy/layout_child.py`).
LAYOUT_BUSY = ApiError(503, "this server was too busy", type_=LAYOUT_BUSY_PROBLEM)


async def test_a_crud_refusal_fails_the_run_for_good() -> None:
    """#5298: a CRUD route's 4xx comes back the same on every attempt."""

    async def check(request: dict[str, Any]) -> dict[str, Any]:
        return {}

    async def run(request: dict[str, Any], checked: dict[str, Any]) -> dict[str, Any]:
        raise CrudRefusedError(409, {"detail": "This run was reset already."})

    _, activity_run = _kind_activities(
        OperationKind(name="k", check=check, run=run, run_attempts=3)
    )
    with pytest.raises(ApplicationError) as caught:
        await ActivityEnvironment().run(activity_run, RunOp(request={}, checked={}))
    assert caught.value.type == FAILED
    assert caught.value.non_retryable
    assert problem_of(caught.value).status == 409
    assert problem_of(caught.value).detail == "This run was reset already."


@pytest.mark.parametrize(
    ("attempts", "error", "retryable"),
    [
        (3, GATEWAY_503, True),
        (3, NO_ANSWER, True),
        (3, LAYOUT_BUSY, True),
        (1, LAYOUT_BUSY, False),
        (3, REFUSED_CONNECT, True),
        (3, BAMBUDDY_500, False),
        (3, SCOPE, False),
        (1, GATEWAY_503, False),
        (1, NO_ANSWER, False),
    ],
)
async def test_only_a_transient_bambuddy_failure_of_a_kind_that_may_run_again_is_retryable(
    attempts: int, error: ApiError, retryable: bool
) -> None:
    """#1144: ``send`` and ``register_sidebar`` take 3 attempts, but every Bambuddy error
    left the run non-retryable, so a 502/503/504 or no answer failed them at once. Only
    a kind with more than one attempt is retried: the others' effects Bambuddy does not
    dedupe."""

    async def check(request: dict[str, Any]) -> dict[str, Any]:
        return {}

    async def run(request: dict[str, Any], checked: dict[str, Any]) -> dict[str, Any]:
        raise error

    _, activity_run = _kind_activities(
        OperationKind(name="k", check=check, run=run, run_attempts=attempts)
    )
    with pytest.raises(ApplicationError) as caught:
        await ActivityEnvironment().run(activity_run, RunOp(request={}, checked={}))
    assert caught.value.type == FAILED
    assert caught.value.non_retryable is not retryable
    assert problem_of(caught.value).status == error.status


async def test_a_final_failure_is_not_tried_again_whatever_its_type() -> None:
    """#8734: a kind that may run again still fails for good on an effect that nothing
    records, even when Bambuddy did not answer."""

    async def check(request: dict[str, Any]) -> dict[str, Any]:
        return {}

    async def run(request: dict[str, Any], checked: dict[str, Any]) -> dict[str, Any]:
        raise FinalApiError.of(GATEWAY_503)

    _, activity_run = _kind_activities(
        OperationKind(name="k", check=check, run=run, run_attempts=3)
    )
    with pytest.raises(ApplicationError) as caught:
        await ActivityEnvironment().run(activity_run, RunOp(request={}, checked={}))
    assert caught.value.non_retryable
    assert problem_of(caught.value).status == GATEWAY_503.status
    assert problem_of(caught.value).type == UNAVAILABLE_PROBLEM


@pytest.mark.parametrize(("attempt", "refused"), [(1, False), (2, True)])
async def test_a_run_knows_its_attempt_and_a_later_one_may_refuse(
    attempt: int, refused: bool
) -> None:
    """#8734: the run reads its attempt, so an effect nothing records runs on the first
    attempt only, and the refusal of a later one is final."""

    async def check(request: dict[str, Any]) -> dict[str, Any]:
        return {}

    async def run(request: dict[str, Any], checked: dict[str, Any]) -> dict[str, Any]:
        first_attempt_only("tried already")
        return {"ran": True}

    _, activity_run = _kind_activities(
        OperationKind(name="k", check=check, run=run, run_attempts=3)
    )
    env = ActivityEnvironment()
    env.info = dataclasses.replace(env.info, attempt=attempt)
    if not refused:
        assert await env.run(activity_run, RunOp(request={}, checked={})) == {"ran": True}
        return
    with pytest.raises(ApplicationError) as caught:
        await env.run(activity_run, RunOp(request={}, checked={}))
    assert caught.value.non_retryable
    assert problem_of(caught.value).status == 409
    assert problem_of(caught.value).type == UNCONFIRMED_PROBLEM


async def test_an_attempt_that_stopped_before_its_effect_lets_the_next_one_run() -> None:
    """#10661: an attempt that fails before its effect starts records itself in the run's
    heartbeat, so the next attempt runs the effect; an attempt with no such record (one
    whose process died, or that failed in its effect) still refuses the next."""

    async def check(request: dict[str, Any]) -> dict[str, Any]:
        return {}

    async def run(request: dict[str, Any], checked: dict[str, Any]) -> dict[str, Any]:
        first_attempt_only("tried already")
        with before_the_effect():
            if request.get("fail_before"):
                raise OSError("spool full")
        return {"ran": True}

    _, activity_run = _kind_activities(
        OperationKind(name="k", check=check, run=run, run_attempts=3)
    )

    async def attempt(n: int, recorded: list[Any], request: dict[str, Any]) -> list[Any]:
        env = ActivityEnvironment()
        env.info = dataclasses.replace(env.info, attempt=n, heartbeat_details=recorded)
        beats: list[Any] = []
        env.on_heartbeat = lambda *details: beats.append(details)
        if request.get("fail_before"):
            with pytest.raises(OSError):
                await env.run(activity_run, RunOp(request=request, checked={}))
        else:
            assert await env.run(activity_run, RunOp(request=request, checked={})) == {"ran": True}
        return beats

    beats = await attempt(1, [], {"fail_before": True})
    assert beats == [([1], {})]
    # The second attempt fails before its effect too, so the third may run.
    beats = await attempt(2, [[1]], {"fail_before": True})
    assert beats == [([1, 2], {})]
    assert await attempt(3, [[1, 2]], {}) == []
    # Attempt 2 left no record, so the third cannot tell whether it made the effect.
    env = ActivityEnvironment()
    env.info = dataclasses.replace(env.info, attempt=3, heartbeat_details=[[1]])
    with pytest.raises(ApplicationError) as caught:
        await env.run(activity_run, RunOp(request={}, checked={}))
    assert problem_of(caught.value).type == UNCONFIRMED_PROBLEM


async def test_what_an_attempt_records_reaches_the_next_attempt() -> None:
    """#8734: `record` keeps a value in the run's heartbeat, the next attempt reads it with
    `recorded`, and a later beat, `before_the_effect`'s included, carries it on."""

    async def check(request: dict[str, Any]) -> dict[str, Any]:
        return {}

    async def run(request: dict[str, Any], checked: dict[str, Any]) -> dict[str, Any]:
        seen = recorded("deleted")
        if seen is None:
            record("deleted", ["o1"])
        with before_the_effect():
            if request.get("fail"):
                raise OSError("the worker stopped")
        return {"seen": seen}

    _, activity_run = _kind_activities(
        OperationKind(name="k", check=check, run=run, run_attempts=3)
    )

    async def attempt(n: int, details: list[Any], fail: bool) -> tuple[Any, list[Any]]:
        env = ActivityEnvironment()
        env.info = dataclasses.replace(env.info, attempt=n, heartbeat_details=details)
        beats: list[Any] = []
        env.on_heartbeat = lambda *sent: beats.append(sent)
        if fail:
            with pytest.raises(OSError):
                await env.run(activity_run, RunOp(request={"fail": True}, checked={}))
            return None, beats
        return await env.run(activity_run, RunOp(request={}, checked={})), beats

    _, beats = await attempt(1, [], fail=True)
    assert beats == [([], {"deleted": ["o1"]}), ([1], {"deleted": ["o1"]})]
    answer, beats = await attempt(2, list(beats[-1]), fail=False)
    assert answer == {"seen": ["o1"]}
    assert beats == []


@pytest.mark.parametrize(
    ("details", "kept"),
    [([], {}), ([[1]], {}), ([[1], None], {}), ([[1], ["x"]], {}), ([[], {"a": 1}], {"a": 1})],
)
def test_only_a_mapping_is_a_run_record(details: list[Any], kept: dict[str, Any]) -> None:
    assert run_record(details) == kept


@pytest.mark.parametrize(
    ("details", "short"),
    [([], frozenset()), ([None], frozenset()), (["x"], frozenset()), ([[1, True, "2", 3]], {1, 3})],
)
def test_only_attempt_numbers_count_as_stopped_short(details: list[Any], short: set[int]) -> None:
    assert stopped_short(details) == short


async def test_a_real_retry_reads_what_the_attempt_before_it_recorded(
    client: Client, fake: Fake
) -> None:
    """#10681: on a real server the next attempt reads the details of the last heartbeat
    `before_the_effect` sent, so an attempt that stopped before its effect lets the next
    one run it; without them the next attempt would refuse as unconfirmed."""
    attempts: list[int] = []

    async def check(request: dict[str, Any]) -> dict[str, Any]:
        return {"checked": True}

    async def run(request: dict[str, Any], checked: dict[str, Any]) -> dict[str, Any]:
        attempts.append(activity.info().attempt)
        first_attempt_only("tried already")
        with before_the_effect():
            if activity.info().attempt == 1:
                raise OSError("spool full")
        return {"ran": True}

    kind_check, kind_run = _kind_activities(
        OperationKind(name="test", check=check, run=run, run_attempts=2)
    )
    queue = f"op-{uuid.uuid4().hex[:8]}"
    async with Worker(
        client,
        task_queue=queue,
        workflows=[OperationWorkflow],
        activities=[kind_check, fake.insert, kind_run, fake.finish],
    ):
        answer = await start(client, queue, op_input(run_attempts=2))
    assert attempts == [1, 2]
    assert answer.operation is not None and answer.operation.result == {"ran": True}


async def test_a_second_update_while_running_is_a_repeat_that_runs_nothing(
    client: Client, worker: str, fake: Fake
) -> None:
    fake.hold.clear()
    arg = op_input()
    first = asyncio.create_task(start(client, worker, arg))
    while "run" not in fake.calls:
        await asyncio.sleep(0.05)
    second = asyncio.create_task(start(client, worker, arg))
    await asyncio.sleep(0.5)
    fake.hold.set()
    answers = await asyncio.gather(first, second)
    assert sorted(a.repeated for a in answers) == [False, True]
    assert fake.calls.count("run") == 1


async def test_a_cancel_during_the_check_answers_the_update_before_the_execution_ends(
    client: Client, worker: str, fake: Fake
) -> None:
    """Review #1061 1c: the Update answers a refusal, never outlived by its execution."""
    fake.check_gate = asyncio.Event()
    arg = op_input()
    accepting = asyncio.create_task(start(client, worker, arg))
    try:
        while "check" not in fake.calls:
            await asyncio.sleep(0.05)
        await client.get_workflow_handle(f"op-{arg.kind}-{arg.key}").cancel()
        answer = await accepting
        assert answer.operation is None
        assert answer.refusal == OPERATION_CANCELLED
        with pytest.raises(WorkflowFailureError):
            await ended(client, arg)
        assert fake.calls == ["check"]
    finally:
        fake.check_gate.set()


async def test_a_check_no_attempt_of_which_answered_is_a_timeout_not_an_unexpected_failure(
    client: Client, fake: Fake, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#2065: a check whose every attempt hit the activity's own timeout answers a 504
    that says nothing was done, not "failed unexpectedly". Unsandboxed, so the shorter
    timeout patched here is the one the workflow reads."""
    monkeypatch.setattr(operation, "CHECK_TIMEOUT", timedelta(seconds=1))
    monkeypatch.setattr(operation, "READ_RETRY", RetryPolicy(maximum_attempts=2))
    fake.check_gate = asyncio.Event()
    queue = f"op-{uuid.uuid4().hex[:8]}"
    arg = op_input()
    try:
        async with Worker(
            client,
            task_queue=queue,
            workflows=[OperationWorkflow],
            activities=fake.all(),
            workflow_runner=UnsandboxedWorkflowRunner(),
        ):
            answer = await start(client, queue, arg)
            assert answer.operation is None
            assert answer.refusal == OPERATION_CHECK_TIMED_OUT
            with pytest.raises(WorkflowFailureError):
                await ended(client, arg)
    finally:
        fake.check_gate.set()
    assert fake.calls == ["check", "check"]


async def test_a_cancel_during_the_insert_still_records_and_ends_the_operation(
    client: Client, worker: str, fake: Fake
) -> None:
    """Review #1063 1: the insert may commit after the workflow saw the cancel, so it is
    waited out and its row ended, never left ``running``. Nothing ran."""
    fake.insert_gate = asyncio.Event()
    arg = op_input()
    accepting = asyncio.create_task(start(client, worker, arg))
    while "insert" not in fake.calls:
        await asyncio.sleep(0.05)
    await client.get_workflow_handle(f"op-{arg.kind}-{arg.key}").cancel()
    await asyncio.sleep(0.5)
    fake.insert_gate.set()
    answer = await accepting
    assert answer.operation is not None and answer.operation.error == OPERATION_CANCELLED
    assert (await ended(client, arg)).status == "failed"
    assert fake.calls == ["check", "insert", "finish:409"]


async def test_a_cancel_during_the_finish_still_records_the_effects_outcome(
    client: Client, worker: str, fake: Fake
) -> None:
    """Review #1063 third review 1: the effect ran, so a cancel while its outcome is being
    recorded waits the finish out; the row is never left for the reconciler to call lost."""
    fake.finish_gate = asyncio.Event()
    arg = op_input()
    accepting = asyncio.create_task(start(client, worker, arg))
    while "finish:ok" not in fake.calls:
        await asyncio.sleep(0.05)
    await client.get_workflow_handle(f"op-{arg.kind}-{arg.key}").cancel()
    await asyncio.sleep(0.5)
    fake.finish_gate.set()
    answer = await accepting
    assert answer.operation is not None and answer.operation.status == "succeeded"
    done = await ended(client, arg)
    assert done.status == "succeeded" and done.result == {"queue_item_id": 7}
    assert fake.calls == ["check", "insert", "run", "finish:ok"]


async def test_a_cancel_during_the_run_says_the_effect_may_have_happened(
    client: Client, worker: str, fake: Fake
) -> None:
    """Review #1063 2: not the unexpected failure, which points at logs that say
    nothing: the effect may have reached Bambuddy, so check there first."""
    fake.hold.clear()
    arg = op_input()
    accepting = asyncio.create_task(start(client, worker, arg))
    try:
        while "run" not in fake.calls:
            await asyncio.sleep(0.05)
        await client.get_workflow_handle(f"op-{arg.kind}-{arg.key}").cancel()
        answer = await accepting
    finally:
        fake.hold.set()
    assert answer.operation is not None
    assert answer.operation.error == operation_cancelled_running("Bambuddy")
    assert (await ended(client, arg)).status == "failed"


async def _run_with_short_heartbeat(
    client: Client, fake: Fake, monkeypatch: pytest.MonkeyPatch, arg: OperationInput
) -> Operation:
    """``arg`` on a worker whose runs time out after 1 s without a heartbeat, the fake's
    first attempt never heartbeating. Unsandboxed, so the patched timeout is the one the
    workflow reads."""
    monkeypatch.setattr(operation, "RUN_HEARTBEAT", timedelta(seconds=1))
    fake.first_attempt_gate = asyncio.Event()
    queue = f"op-{uuid.uuid4().hex[:8]}"
    try:
        async with Worker(
            client,
            task_queue=queue,
            workflows=[OperationWorkflow],
            activities=fake.all(),
            workflow_runner=UnsandboxedWorkflowRunner(),
        ):
            await start(client, queue, arg)
            return await ended(client, arg)
    finally:
        fake.first_attempt_gate.set()


async def test_a_run_timed_out_on_its_heartbeat_is_interrupted_not_unexpected(
    client: Client, fake: Fake, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#4635: a run whose heartbeats Temporal did not record in time (a stalled history
    shard, or a worker a rollout stopped) is not "failed unexpectedly", whose logs say
    nothing: it is a retryable interruption that names what to check."""
    done = await _run_with_short_heartbeat(client, fake, monkeypatch, op_input(answer_running=True))
    assert done.status == "failed"
    assert done.error == operation_interrupted("Bambuddy")
    assert done.error is not None and done.error.status == 503
    assert "unexpectedly" not in done.error.detail
    assert fake.calls == ["check", "insert", "run", "finish:503"]


async def test_a_kind_that_may_run_again_retries_a_run_timed_out_on_its_heartbeat(
    client: Client, fake: Fake, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#4635: with attempts to spare (``preview_slice``), the next attempt runs and its
    outcome is the operation's."""
    done = await _run_with_short_heartbeat(
        client, fake, monkeypatch, op_input(run_attempts=3, answer_running=True)
    )
    assert done.status == "succeeded" and done.result == {"queue_item_id": 7}
    assert fake.calls == ["check", "insert", "run", "run", "finish:ok"]


def test_several_heartbeats_land_in_each_run_heartbeat_window() -> None:
    """#4635: the SDK sends at most one heartbeat per throttle interval. At its default,
    one send per 30 s window left 6 s for it to land; three leave room for one to be
    late."""
    assert HEARTBEAT_THROTTLE * 3 <= operation.RUN_HEARTBEAT
    assert timedelta(seconds=operation_activities.HEARTBEAT_EVERY) < HEARTBEAT_THROTTLE


async def test_a_library_kind_says_to_check_the_model_not_bambuddy(
    client: Client, worker: str, fake: Fake
) -> None:
    """#1174: a cancel mid-run, or an unexpected failure, of a kind whose effect is on
    the model and its libraries names that, not Bambuddy."""
    where = "the model and its libraries"
    fake.hold.clear()
    arg = op_input(where=where)
    accepting = asyncio.create_task(start(client, worker, arg))
    try:
        while "run" not in fake.calls:
            await asyncio.sleep(0.05)
        await client.get_workflow_handle(f"op-{arg.kind}-{arg.key}").cancel()
        cancelled = await accepting
    finally:
        fake.hold.set()
    assert cancelled.operation is not None and cancelled.operation.error is not None
    assert "Check the model and its libraries before" in cancelled.operation.error.detail
    assert "Bambuddy" not in cancelled.operation.error.detail

    fake.run_error = RuntimeError("boom")
    failed = await start(client, worker, op_input(where=where))
    assert failed.operation is not None and failed.operation.error is not None
    assert "Check the model and its libraries before" in failed.operation.error.detail


# --- a prelude on another queue (#1060) ------------------------------------------


class Prelude:
    """The prelude kind's run, on its own worker and queue (the print worker's)."""

    def __init__(self, calls: list[str]) -> None:
        self.calls = calls
        self.error: Exception | None = None
        self.requests: list[dict[str, Any]] = []

    @activity.defn(name="op.inbox.run")
    async def run(self, input: RunOp) -> dict[str, Any]:
        self.calls.append("prelude")
        self.requests.append(input.request)
        if self.error is not None:
            raise self.error
        return {}


@pytest.fixture
async def prelude(client: Client, fake: Fake) -> AsyncIterator[tuple[str, Prelude]]:
    queue = f"op-prelude-{uuid.uuid4().hex[:8]}"
    step = Prelude(fake.calls)
    async with Worker(client, task_queue=queue, activities=[step.run]):
        yield queue, step


def with_prelude(queue: str) -> OperationInput:
    return op_input().model_copy(update={"prelude": PreludeStep(kind="inbox", task_queue=queue)})


async def test_a_prelude_runs_on_its_queue_before_the_run(
    client: Client, worker: str, fake: Fake, prelude: tuple[str, Prelude]
) -> None:
    queue, step = prelude
    arg = with_prelude(queue)
    answer = await start(client, worker, arg)
    assert answer.operation is not None and answer.operation.status == "succeeded"
    await ended(client, arg)
    assert fake.calls == ["check", "insert", "prelude", "run", "finish:ok"]
    assert step.requests == [{"archive_id": 5}]


async def test_a_failed_prelude_fails_the_operation_and_the_run_never_starts(
    client: Client, worker: str, fake: Fake, prelude: tuple[str, Prelude]
) -> None:
    queue, step = prelude
    step.error = ApplicationError(
        BAMBUDDY_502.detail, BAMBUDDY_502, type=FAILED, non_retryable=True
    )
    arg = with_prelude(queue)
    answer = await start(client, worker, arg)
    assert answer.operation is not None and answer.operation.error == BAMBUDDY_502
    assert (await ended(client, arg)).status == "failed"
    assert fake.calls == ["check", "insert", "prelude", "finish:502"]


async def test_a_failed_prelude_says_to_check_where_the_prelude_writes(
    client: Client, worker: str, fake: Fake, prelude: tuple[str, Prelude]
) -> None:
    """#1174 review: a prelude that dies unexpectedly may have done its part where it
    writes (Bambuddy's inbox), not where the outer kind's run would have."""
    queue, step = prelude
    step.error = RuntimeError("boom")
    arg = op_input(where="the model and its libraries").model_copy(
        update={
            "prelude": PreludeStep(
                kind="inbox", task_queue=queue, where="the inbox folder in Bambuddy"
            )
        }
    )
    answer = await start(client, worker, arg)
    assert answer.operation is not None and answer.operation.error is not None
    detail = answer.operation.error.detail
    assert "Check the inbox folder in Bambuddy before" in detail
    assert "the model and its libraries" not in detail

    # Once the prelude is done, a failed run names the kind's own place again.
    step.error = None
    fake.run_error = RuntimeError("boom")
    answer = await start(client, worker, arg.model_copy(update={"key": uuid.uuid4().hex}))
    assert answer.operation is not None and answer.operation.error is not None
    assert "Check the model and its libraries before" in answer.operation.error.detail


async def test_an_operation_without_a_prelude_records_no_prelude_marker(
    client: Client, worker: str, fake: Fake
) -> None:
    """A history recorded before preludes replays unchanged (`workflow.patched`)."""
    arg = op_input()
    await start(client, worker, arg)
    await ended(client, arg)
    history = await client.get_workflow_handle(f"op-{arg.kind}-{arg.key}").fetch_history()
    assert patch_markers(history, PRELUDE_PATCH) == 0
    assert patch_markers(history, ANSWER_ON_RUN_PATCH) == 1


async def test_the_run_activity_heartbeats_while_the_effect_runs(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Review #1063 (second) 2: a run on a worker that died is retired after the
    heartbeat timeout, not after the whole ``RUN_TIMEOUT``."""
    monkeypatch.setattr(operation_activities, "HEARTBEAT_EVERY", 0.01)

    async def check(request: dict[str, Any]) -> dict[str, Any]:
        return {}

    async def slow(request: dict[str, Any], checked: dict[str, Any]) -> dict[str, Any]:
        await asyncio.sleep(0.2)
        return {"done": True}

    _, run = _kind_activities(OperationKind(name="slow", check=check, run=slow))
    env = ActivityEnvironment()
    beats: list[Any] = []
    env.on_heartbeat = lambda *details: beats.append(details)
    assert await env.run(run, RunOp(request={}, checked={})) == {"done": True}
    assert beats


async def test_the_periodic_heartbeat_carries_the_runs_record(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """#10701: a beat sent while the effect runs carries what the run recorded and the
    attempts that stopped short, so a long attempt's record reaches the next attempt."""
    monkeypatch.setattr(operation_activities, "HEARTBEAT_EVERY", 0.01)

    async def check(request: dict[str, Any]) -> dict[str, Any]:
        return {}

    async def run(request: dict[str, Any], checked: dict[str, Any]) -> dict[str, Any]:
        record("made", ["a"])
        await asyncio.sleep(0.2)
        return {}

    _, activity_run = _kind_activities(OperationKind(name="k", check=check, run=run))
    env = ActivityEnvironment()
    env.info = dataclasses.replace(env.info, attempt=3, heartbeat_details=[[1], {"kept": 1}])
    beats: list[Any] = []
    env.on_heartbeat = lambda *details: beats.append(details)
    await env.run(activity_run, RunOp(request={}, checked={}))
    assert len(beats) > 1
    assert beats[-1] == ([1], {"kept": 1, "made": ["a"]})


async def test_a_delete_that_finds_the_model_gone_records_the_ids_it_forgets(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """#10701: the attempt that finds the model gone records every id it forgets, the
    check's and the earlier attempts', so its own heartbeat carries them to the next. The
    beat it sends is the last one, whatever periodic beats a slow runner adds (#10710)."""
    monkeypatch.setattr(operation_activities, "HEARTBEAT_EVERY", 3600.0)
    forgot: list[list[str]] = []

    async def forget(slug: str, ids: Any, state: Any, *, delete_inbox_copies: bool) -> None:
        forgot.append(list(ids))
        raise RuntimeError("the worker stopped after the forget")

    monkeypatch.setattr(models_api, "forget_deleted_template", forget)
    state = cast(AppState, SimpleNamespace(catalogue=SimpleNamespace(exists=lambda slug: False)))
    delete = next(kind for kind in model_kinds(state) if kind.name == "model_delete")
    _, activity_run = _kind_activities(delete)
    env = ActivityEnvironment()
    earlier = [[], {DELETED_OUTPUTS: ["first"]}]
    env.info = dataclasses.replace(env.info, attempt=2, heartbeat_details=earlier)
    beats: list[Any] = []
    env.on_heartbeat = lambda *details: beats.append(details)
    request = {"slug": "gone", "force": False}
    with pytest.raises(RuntimeError):
        await env.run(activity_run, RunOp(request=request, checked={"output_ids": ["checked"]}))
    assert forgot == [["checked", "first"]]
    assert beats and beats[-1] == ([], {DELETED_OUTPUTS: ["checked", "first"]})


@pytest.mark.parametrize(
    ("raised", "still_waiting"),
    [(None, False), (LookupError, False), (TimeoutError, True), (asyncio.CancelledError, True)],
)
async def test_only_a_timeout_leaves_the_check_waiting_on_bambuddy(
    raised: type[BaseException] | None, still_waiting: bool
) -> None:
    """Review #1063 third review 2: a check that catches a Bambuddy error and goes on to
    slow work of its own must not blame Bambuddy when that work runs out of time."""
    waiting = [False]
    token = CHECK_ON_BAMBUDDY.set(waiting)
    try:
        with pytest.raises(raised) if raised is not None else contextlib.nullcontext():
            async with waiting_on_bambuddy():
                assert waiting == [True]
                if raised is not None:
                    raise raised
    finally:
        CHECK_ON_BAMBUDDY.reset(token)
    assert waiting == [still_waiting]


@pytest.mark.parametrize("bambuddy_answered", [False, True])
async def test_a_check_out_of_time_blames_bambuddy_only_while_waiting_on_it(
    monkeypatch: pytest.MonkeyPatch, bambuddy_answered: bool
) -> None:
    """The budget cuts the check with a cancel inside ``waiting_on_bambuddy``, which keeps
    the blame; a check that left it with an error and then ran out of time does not."""
    monkeypatch.setattr(operation_activities, "CHECK_BUDGET_SECONDS", 0.2)

    async def check(request: dict[str, Any]) -> dict[str, Any]:
        with contextlib.suppress(LookupError):
            async with waiting_on_bambuddy():
                if bambuddy_answered:
                    raise LookupError
                await asyncio.Event().wait()
        await asyncio.Event().wait()
        return {}

    async def run(request: dict[str, Any], checked: dict[str, Any]) -> dict[str, Any]:
        return {}

    activity_check, _ = _kind_activities(OperationKind(name="slow", check=check, run=run))
    with pytest.raises(ApplicationError) as caught:
        await ActivityEnvironment().run(activity_check, {})
    answer = problem_of(caught.value)
    assert answer.status == 504
    assert (answer.type == UNAVAILABLE_PROBLEM) is not bambuddy_answered
