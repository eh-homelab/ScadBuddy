"""`FlowStore` (#1057, plan 2026-10-09-durable-phase-6-flows.md Task B1): flow
versions, and the run rows only a run's own workflow writes."""

from __future__ import annotations

import asyncio
from collections.abc import Iterator
from datetime import UTC, datetime, timedelta
from typing import Any

import pytest
from psycopg import Connection

from scadbuddy.activity.index import ActivityIndex
from scadbuddy.core.events import ActivityEvent, Event, FlowRunEvent, TaskChanged, decode_event
from scadbuddy.core.metrics import Metrics
from scadbuddy.core.pg_events import PgNotifyEventBus
from scadbuddy.core.pg_listener import PgListener
from scadbuddy.flows import activity as flow_activity
from scadbuddy.flows import store as flow_store
from scadbuddy.flows.models import RESULT_MAX, Decision
from scadbuddy.flows.states import FlowStates
from scadbuddy.flows.store import FlowStore, ResetBeforeFloorError, ResetSupersededError
from scadbuddy.operations.store import OperationStore
from scadbuddy.render.projection import JobProjection
from scadbuddy.tasks.models import TaskOpen
from scadbuddy.tasks.store import TaskStore
from scadbuddy.workflows.flow_models import (
    RESULT_VALUE_MAX,
    FlowRecord,
    FlowStep,
    FlowWaiting,
    HopRecord,
    ProjectionWrite,
)
from tests.flows.flows_support import define
from tests.support.metrics import sample_value

pytestmark = pytest.mark.requires_postgres

NOW = datetime(2026, 10, 10, tzinfo=UTC)


class Events:
    def __init__(self) -> None:
        self.published: list[Event] = []

    def publish_in(self, conn: Connection[Any], event: Event) -> None:
        self.published.append(event)

    def runs(self) -> list[tuple[str, str]]:
        return [(e.run_id, e.status) for e in self.published if isinstance(e, FlowRunEvent)]


@pytest.fixture
def jobs(pg_conninfo: str) -> Iterator[JobProjection]:
    store = JobProjection(pg_conninfo, pool_size=4)
    store.open()
    try:
        yield store
    finally:
        store.close()


@pytest.fixture
def events() -> Events:
    return Events()


@pytest.fixture
def store(jobs: JobProjection, events: Events) -> FlowStore:
    return FlowStore(jobs.pool, events=events)


SCRIPT = "import asyncio\nasync def main():\n    return 1\nasyncio.run(main())"


async def started(store: FlowStore, run_id: str = "r1", *, session: str | None = None) -> str:
    definition = await define(store, "swap")
    author: dict[str, Any] = {"kind": "browser"}
    if session is not None:
        author = {"kind": "agent", "principal": "p", "session": session}
    await store.insert_run(
        FlowRecord(
            run_id=run_id,
            definition_id=definition.id,
            version=definition.version,
            name=definition.name,
            workflow_id=f"flow-{run_id}",
            workflow_run_id="wr1",
            started_by=author,
        )
    )
    return definition.id


def step(call_id: str, seq: int, status: str = "running") -> FlowStep:
    return FlowStep.model_validate(
        {
            "seq": seq,
            "fn": "sleep",
            "call_id": call_id,
            "status": status,
            "outward": False,
            "started_at": NOW,
            "history_length": 10 + seq,
        }
    )


A = "a" * 40
B = "b" * 40


async def test_a_version_row_names_its_commit_and_the_list_has_the_newest(
    store: FlowStore, jobs: JobProjection
) -> None:
    """#2503: one row per version, each naming its commit (spec §6.2)."""
    store.insert_version("v1", "swap", 1, A, {"kind": "browser"}, approval_timeout_s=0)
    store.insert_version("v2", "swap", 2, B, {"kind": "browser"}, approval_timeout_s=None)
    store.insert_version("o1", "other", 1, A, {"kind": "browser"}, approval_timeout_s=None)
    listed = FlowStates(jobs.pool).newest(hidden=False)
    assert [(d.name, d.version, d.commit) for d in listed] == [("other", 1, A), ("swap", 2, B)]
    one = store.stored_definition("v1")
    assert one is not None and (one.commit, one.approval_timeout_s) == (A, 0)
    assert store.version_commits() == {"v1": A, "v2": B, "o1": A}


async def test_a_run_records_its_commit(store: FlowStore) -> None:
    store.insert_version("v1", "swap", 1, A, {"kind": "browser"}, approval_timeout_s=None)

    def record(run_id: str, definition_id: str, commit: str = "") -> FlowRecord:
        return FlowRecord(
            run_id=run_id,
            definition_id=definition_id,
            version=1,
            name="swap",
            workflow_id=f"flow-{run_id}",
            workflow_run_id="wr",
            started_by={},
            commit=commit,
        )

    run = await store.insert_run(record("r1", "v1", B))
    # A run started before #2503 names none: it runs its version's.
    legacy = await store.insert_run(record("r2", "v1"))
    assert (run.commit, legacy.commit) == (B, A)


async def test_insert_run_twice_returns_the_first_row_and_publishes_once(
    store: FlowStore, events: Events
) -> None:
    definition_id = await started(store)
    again = await store.insert_run(
        FlowRecord(
            run_id="r1",
            definition_id=definition_id,
            version=1,
            name="swap",
            workflow_id="flow-r1",
            workflow_run_id="other",
            started_by={},
        )
    )
    assert (again.workflow_run_id, again.status) == ("wr1", "running")
    assert events.runs() == [("r1", "running")]


async def test_steps_merge_by_call_id_in_order(store: FlowStore) -> None:
    await started(store)
    for write in (step("b", 2), step("a", 1), step("a", 1, "succeeded")):
        await store.project(ProjectionWrite(run_id="r1", workflow_run_id="wr1", step=write))
    run = await store.get_run("r1")
    assert run is not None
    assert [(s.call_id, s.status) for s in run.steps] == [("a", "succeeded"), ("b", "running")]


async def test_waiting_moves_the_status_and_back(store: FlowStore) -> None:
    await started(store)
    waiting = FlowWaiting(call_id="c", kind="answer", fn="wait_for_human", prompt="q", since=NOW)
    run = await store.project(
        ProjectionWrite(run_id="r1", workflow_run_id="wr1", waiting_add=waiting)
    )
    # Stamped with the execution that parked it.
    assert run is not None and run.status == "waiting"
    assert run.waiting_on == [waiting.model_copy(update={"workflow_run_id": "wr1"})]
    run = await store.project(
        ProjectionWrite(run_id="r1", workflow_run_id="wr1", waiting_remove="c")
    )
    assert run is not None and (run.status, run.waiting_on) == ("running", [])


async def test_a_finished_run_is_not_moved_back(store: FlowStore, events: Events) -> None:
    await started(store)
    await store.project(
        ProjectionWrite(run_id="r1", workflow_run_id="wr1", status="succeeded", result="result: 7")
    )
    run = await store.project(
        ProjectionWrite(run_id="r1", workflow_run_id="wr1", step=step("x", 1))
    )
    assert run is not None and (run.status, run.steps) == ("succeeded", [])
    assert events.runs() == [("r1", "running"), ("r1", "succeeded")]
    reopened = await store.project(
        ProjectionWrite(run_id="r1", workflow_run_id="wr2", status="running", reset=True)
    )
    assert reopened is not None and reopened.status == "running"


async def test_project_replaces_the_workflow_run_id(store: FlowStore) -> None:
    await started(store)
    run = await store.project(ProjectionWrite(run_id="r1", workflow_run_id="wr2"))
    assert run is not None and run.workflow_run_id == "wr2"


async def test_a_long_result_is_cut_and_flagged(store: FlowStore) -> None:
    await started(store)
    run = await store.project(
        ProjectionWrite(
            run_id="r1", workflow_run_id="wr1", status="succeeded", result="x" * (RESULT_MAX + 1)
        )
    )
    assert run is not None and run.result_truncated and len(run.result or "") == RESULT_MAX


async def test_a_result_value_is_kept_with_its_result_and_capped(store: FlowStore) -> None:
    value = {"outcome": "left_as_draft", "reason": "refused", "lines": [1, 2.5, None]}
    await started(store)
    run = await store.project(
        ProjectionWrite(
            run_id="r1",
            workflow_run_id="wr1",
            status="succeeded",
            result=f"result: {value!r}",
            result_value=value,
        )
    )
    assert run is not None and run.result_value == value
    assert (await store.get_run("r1")) == run
    await started(store, "r2")
    over = await store.project(
        ProjectionWrite(
            run_id="r2",
            workflow_run_id="wr1",
            status="succeeded",
            result="result: 'x…'",
            result_value="x" * RESULT_VALUE_MAX,
        )
    )
    assert over is not None and over.result_value is None


async def test_a_list_of_runs_leaves_the_result_value_out_and_a_runs_read_keeps_it(
    store: FlowStore,
) -> None:
    """The final review's M3: a list reads no `result_value` column."""
    value = {"outcome": "confirmed", "lines": list(range(50))}
    await started(store)
    await store.project(
        ProjectionWrite(
            run_id="r1",
            workflow_run_id="wr1",
            status="succeeded",
            result=f"result: {value!r}",
            result_value=value,
        )
    )
    [listed] = await store.list_runs()
    assert listed.id == "r1" and listed.result == f"result: {value!r}"
    assert listed.result_value is None
    run = await store.get_run("r1")
    assert run is not None and run.result_value == value


async def test_a_reset_clears_the_result_value(store: FlowStore) -> None:
    await _history(store)
    await store.project(
        ProjectionWrite(
            run_id="r1",
            workflow_run_id="wr1",
            status="succeeded",
            result="result: 1",
            result_value=1,
        )
    )

    async def reset() -> str:
        return "wr2"

    run = await store.reset_run("r1", replaced="wr1", point=26, request_id="op1", reset=reset)
    assert run is not None and (run.result, run.result_value) == (None, None)


async def test_project_without_a_row_is_none(store: FlowStore) -> None:
    assert await store.project(ProjectionWrite(run_id="nope", workflow_run_id="w")) is None


async def test_list_runs_filters_on_the_starting_session(store: FlowStore) -> None:
    await started(store, "r1", session="s1")
    await started(store, "r2")
    assert [r.id for r in await store.list_runs(session="s1")] == ["r1"]
    assert {r.id for r in await store.list_runs()} == {"r1", "r2"}


async def test_mark_terminated_ends_only_an_open_run(store: FlowStore, events: Events) -> None:
    await started(store)
    assert [r.id for r in await store.open_runs(timedelta(0))] == ["r1"]
    run = await store.mark_terminated("r1")
    assert run is not None and run.status == "terminated"
    assert await store.mark_terminated("r1") is None
    assert events.runs()[-1] == ("r1", "terminated")
    assert await store.open_runs(timedelta(0)) == []


async def test_delete_run(store: FlowStore) -> None:
    await started(store)
    assert await store.delete_run("r1")
    assert await store.get_run("r1") is None
    assert not await store.delete_run("r1")


def answer_row(text: str, **update: Any) -> Decision:
    row = Decision(
        request_id="flow:r1:wr1:c",
        run_id="r1",
        workflow_run_id="wr1",
        call_id="c",
        kind="answer",
        outcome="answered",
        response={"answer": text},
        responder="browser",
    )
    return row.model_copy(update=update)


async def insert_operation(jobs: JobProjection, op_id: str, request: dict[str, Any]) -> None:
    await OperationStore(jobs.pool).insert(
        op_id,
        kind="task_answer",
        subject="flow:r1",
        operation_key=op_id,
        request=request,
        workflow_id=op_id,
        workflow_run_id=op_id,
        retention=None,
    )


async def test_call_operations_are_the_calls_own_and_a_request_only_while_it_runs(
    store: FlowStore, jobs: JobProjection
) -> None:
    await insert_operation(jobs, "a", {"run_id": "r1", "task_id": "c", "answer_sealed": "s"})
    await insert_operation(jobs, "b", {"run_id": "r1", "call_id": "c", "answer_sealed": "t"})
    await insert_operation(jobs, "c", {"run_id": "r1", "call_id": "other"})
    await insert_operation(jobs, "d", {"run_id": "r1", "event_id": 1})
    await OperationStore(jobs.pool).finish("a", result={})
    found = {op.id: op.request for op in await store.call_operations("r1", "c")}
    assert found == {"a": None, "b": {"run_id": "r1", "call_id": "c", "answer_sealed": "t"}}
    assert await store.call_operations("r2", "c") == []


async def test_an_answer_is_taken_over_only_as_it_was_seen(
    store: FlowStore, jobs: JobProjection
) -> None:
    await started(store)
    one, two = answer_row("one"), answer_row("two")
    assert not await store.take_over_decision(two, held=one, seen=[])  # no row
    assert await store.record_decision(one)
    await insert_operation(jobs, "a", {"run_id": "r1", "task_id": "c", "answer_sealed": "s"})
    # An operation nobody looked at may be the one that sends.
    assert not await store.take_over_decision(two, held=one, seen=[])
    # The row moved on since it was read.
    assert not await store.take_over_decision(two, held=answer_row("three"), seen=["a"])
    assert await store.take_over_decision(two, held=one, seen=["a"])
    # Sent again after a lost reply.
    assert await store.take_over_decision(two, held=one, seen=["a"])
    held = await store.get_decision(two.request_id)
    assert held is not None and held.response == {"answer": "two"}
    assert not await store.take_over_decision(answer_row("three"), held=one, seen=["a"])
    # Put back, whatever operation started since.
    await insert_operation(jobs, "b", {"run_id": "r1", "task_id": "c", "answer_sealed": "t"})
    assert not await store.take_over_decision(one, held=two, seen=["a"])
    assert await store.take_over_decision(one, held=two, seen=None)
    assert await store.take_over_decision(two, held=one, seen=["a", "b"])
    # Only an answer's own row is withdrawn.
    await store.withdraw_decision(one)
    assert await store.get_decision(two.request_id) is not None
    await store.withdraw_decision(two)
    await store.withdraw_decision(two)
    assert await store.get_decision(two.request_id) is None


@pytest.mark.parametrize(
    "update",
    [
        {"kind": "approval", "outcome": "approved", "response": {}},
        {"responder": "grant:g1"},
    ],
    ids=["approval", "grant"],
)
async def test_only_a_persons_answer_is_taken_over(store: FlowStore, update: Any) -> None:
    await started(store)
    held = answer_row("one", **update)
    assert await store.record_decision(held)
    assert not await store.take_over_decision(answer_row("two"), held=held, seen=[])


def approval_row(**update: Any) -> Decision:
    row = answer_row("x", kind="approval", outcome="approved", response={}, input_hash="h1")
    return row.model_copy(update=update)


async def parks(store: FlowStore, **update: Any) -> None:
    waiting = FlowWaiting(call_id="c", kind="approval", fn="queue_print", since=NOW)
    await store.project(
        ProjectionWrite(
            run_id="r1", workflow_run_id="wr1", waiting_add=waiting.model_copy(update=update)
        )
    )


@pytest.mark.parametrize(
    "update",
    [
        {"outcome": "denied", "response": {"reason": "no"}, "input_hash": None},
        {"input_hash": "h2"},
        {"response": {"args": {"copies": 1}, "narrowed_by": "s"}, "input_hash": "h2"},
    ],
    ids=["outcome", "hash", "narrowed"],
)
async def test_a_decision_is_taken_over_only_as_it_was_seen(
    store: FlowStore, jobs: JobProjection, update: Any
) -> None:
    """#7588: the whole decision, not only its response."""
    await started(store)
    await parks(store)
    one, two = approval_row(), approval_row(**update)
    hops = [HopRecord(hop="person", action="approve", actor="browser", at=NOW)]
    two = two.model_copy(update={"hops": hops})
    assert await store.record_decision(one)
    assert not await store.record_decision(two)
    assert await store.record_decision(one)
    await insert_operation(jobs, "a", {"run_id": "r1", "call_id": "c", "approved": True})
    assert not await store.take_over_decision(two, held=one, seen=[])
    assert not await store.take_over_decision(two, held=two, seen=["a"])
    assert await store.take_over_decision(two, held=one, seen=["a"])
    held = await store.get_decision(two.request_id)
    assert held is not None
    assert held.model_copy(update={"created_at": None}) == two
    # Only a decision's own row is withdrawn.
    await store.withdraw_decision(one)
    assert await store.get_decision(two.request_id) is not None
    await store.withdraw_decision(two)
    assert await store.get_decision(two.request_id) is None


@pytest.mark.parametrize("gone", ["never parked", "resolved", "parked late", "superseded", "ended"])
async def test_a_decision_is_taken_over_only_while_its_call_waits(
    store: FlowStore, gone: str
) -> None:
    """#7588: a call that runs has read its row."""
    await started(store)
    one, two = approval_row(), approval_row(outcome="denied", input_hash=None)
    if gone != "never parked":
        await parks(store)
    assert await store.record_decision(one)
    if gone in ("resolved", "parked late"):
        await store.project(ProjectionWrite(run_id="r1", workflow_run_id="wr1", waiting_remove="c"))
    if gone == "parked late":
        # A copy of the park that arrives after the call was let through.
        await parks(store)
    if gone == "superseded":
        await store.project(ProjectionWrite(run_id="r1", workflow_run_id="wr2"))
    if gone == "ended":
        await store.mark_terminated("r1")
    assert not await store.take_over_decision(two, held=one, seen=[])
    held = await store.get_decision(one.request_id)
    assert held is not None and held.outcome == "approved"


async def test_a_take_over_sent_again_finds_its_own_row(store: FlowStore) -> None:
    await started(store)
    await parks(store)
    one, two = approval_row(), approval_row(input_hash="h2")
    assert await store.record_decision(one)
    assert await store.take_over_decision(two, held=one, seen=[])
    await store.project(ProjectionWrite(run_id="r1", workflow_run_id="wr1", waiting_remove="c"))
    assert await store.take_over_decision(two, held=one, seen=[])


async def test_only_a_denial_is_put_back(store: FlowStore) -> None:
    """#7588: a call that was denied reads no row; one that was approved has."""
    await started(store)
    approved, denied = approval_row(), approval_row(outcome="denied", input_hash=None)
    assert await store.record_decision(denied)
    assert not await store.take_over_decision(approved, held=denied, seen=None)
    await store.withdraw_decision(denied)
    assert await store.record_decision(approved)
    assert await store.take_over_decision(denied, held=approved, seen=None)


async def test_a_call_let_through_waits_for_a_take_over_under_way(
    store: FlowStore, jobs: JobProjection
) -> None:
    """#7588: so it reads the new row."""
    await started(store)
    await parks(store)
    one, two = approval_row(), approval_row(outcome="denied", input_hash=None)
    assert await store.record_decision(one)
    with jobs.pool.connection() as conn, conn.transaction():
        # The take-over stops at the decision's row, the run's row locked.
        conn.execute(
            "SELECT 1 FROM workflow_run_decisions WHERE request_id = %s FOR UPDATE",
            (two.request_id,),
        )
        taking = asyncio.ensure_future(store.take_over_decision(two, held=one, seen=[]))
        await asyncio.sleep(0.5)
        through = asyncio.ensure_future(
            store.project(ProjectionWrite(run_id="r1", workflow_run_id="wr1", waiting_remove="c"))
        )
        await asyncio.sleep(0.5)
        assert not taking.done() and not through.done()
    assert await taking is True
    await through
    held = await store.get_decision(two.request_id)
    assert held is not None and held.outcome == "denied"


async def test_an_approval_sent_again_with_no_hash_is_the_one_on_record(store: FlowStore) -> None:
    """A worker from before #7588 resends so."""
    await started(store)
    assert await store.record_decision(approval_row())
    assert await store.record_decision(approval_row(input_hash=None))
    held = await store.get_decision("flow:r1:wr1:c")
    assert held is not None and held.input_hash == "h1"


async def test_an_answer_recorded_again_waits_for_a_take_over_under_way(
    store: FlowStore, jobs: JobProjection
) -> None:
    await started(store)
    one, two = answer_row("one"), answer_row("two")
    assert await store.record_decision(one)
    with jobs.pool.connection() as conn, conn.transaction():
        conn.execute(
            "SELECT 1 FROM workflow_run_decisions WHERE request_id = %s FOR UPDATE",
            (two.request_id,),
        )
        again = asyncio.ensure_future(store.record_decision(one))
        await asyncio.sleep(0.5)
        assert not again.done()
        conn.execute(
            "UPDATE workflow_run_decisions SET response = %s::jsonb WHERE request_id = %s",
            ('{"answer": "two"}', two.request_id),
        )
    assert await again is False


def parked(call_id: str, at: int) -> FlowWaiting:
    return FlowWaiting(
        call_id=call_id,
        kind="answer",
        fn="wait_for_human",
        prompt=call_id,
        since=NOW,
        history_length=at,
    )


async def _history(store: FlowStore) -> None:
    """Steps at 11 (ended 15), 21 (ended 31) and 41 (running); 'a' answered at 15, 'b'
    at 31, 'c' still waiting."""
    await started(store)
    for seq, (call_id, at, ended) in enumerate([("a", 11, 15), ("b", 21, 31), ("c", 41, None)], 1):
        done = step(call_id, seq).model_copy(update={"history_length": at})
        await store.project(
            ProjectionWrite(
                run_id="r1",
                workflow_run_id="wr1",
                step=done,
                waiting_add=parked(call_id, at),
                history_length=at,
            )
        )
        if ended is not None:
            await store.project(
                ProjectionWrite(
                    run_id="r1",
                    workflow_run_id="wr1",
                    step=done.model_copy(
                        update={
                            "status": "succeeded",
                            "ended_at": NOW,
                            "ended_history_length": ended,
                        }
                    ),
                    waiting_remove=call_id,
                    history_length=ended,
                )
            )


async def test_a_reset_moves_the_row_to_the_point(store: FlowStore, events: Events) -> None:
    await _history(store)

    async def reset() -> str:
        return "wr2"

    # Event 26: the task started at 25 is done again, so 'b' (answered at 31) waits again
    # and its step runs again; 'c' (asked at 41) is dropped; 'a' stays answered.
    run = await store.reset_run("r1", replaced="wr1", point=26, request_id="op1", reset=reset)
    assert run is not None
    assert (run.workflow_run_id, run.status) == ("wr2", "waiting")
    assert [(s.call_id, s.status) for s in run.steps] == [("a", "succeeded"), ("b", "running")]
    assert [w.call_id for w in run.waiting_on] == ["b"]
    assert events.runs()[-1] == ("r1", "waiting")
    # The replaced execution's write still in flight is ignored.
    late = await store.project(
        ProjectionWrite(run_id="r1", workflow_run_id="wr1", waiting_remove="b", history_length=50)
    )
    assert late is not None and (late.workflow_run_id, [w.call_id for w in late.waiting_on]) == (
        "wr2",
        ["b"],
    )


async def test_a_failed_reset_leaves_the_row(store: FlowStore) -> None:
    await _history(store)
    before = await store.get_run("r1")

    async def reset() -> str:
        raise RuntimeError("refused")

    with pytest.raises(RuntimeError):
        await store.reset_run("r1", replaced="wr1", point=26, request_id="op1", reset=reset)
    assert await store.get_run("r1") == before
    after = await store.project(ProjectionWrite(run_id="r1", workflow_run_id="wr1"))
    assert after is not None and after.workflow_run_id == "wr1"


async def test_a_retried_reset_resets_once(store: FlowStore) -> None:
    await _history(store)
    calls: list[str] = []

    async def reset() -> str:
        calls.append("reset")
        return "wr2"

    await store.reset_run("r1", replaced="wr1", point=26, request_id="op1", reset=reset)
    await store.reset_run("r1", replaced="wr1", point=26, request_id="op1", reset=reset)
    assert calls == ["reset"]


async def test_another_reset_of_the_same_execution_is_refused(store: FlowStore) -> None:
    await _history(store)

    async def reset() -> str:
        return "wr2"

    await store.reset_run("r1", replaced="wr1", point=26, request_id="op1", reset=reset)
    # The same operation retried finds its own Reset and answers the row.
    again = await store.reset_run("r1", replaced="wr1", point=26, request_id="op1", reset=reset)
    assert again is not None and again.workflow_run_id == "wr2"
    # A different Reset checked against wr1 before op1 committed: not a success it never had.
    with pytest.raises(ResetSupersededError) as refused:
        await store.reset_run("r1", replaced="wr1", point=21, request_id="op2", reset=reset)
    assert refused.value.run.workflow_run_id == "wr2"


async def test_a_retry_after_a_reset_that_landed_keeps_the_new_executions_records(
    store: FlowStore,
) -> None:
    await _history(store)
    attempts: list[str] = []

    async def reset() -> str:
        attempts.append("reset")
        if len(attempts) == 1:
            # The RPC landed (Temporal started wr2) but its answer never came back.
            raise TimeoutError
        return "wr2"

    with pytest.raises(TimeoutError):
        await store.reset_run("r1", replaced="wr1", point=26, request_id="op1", reset=reset)
    # wr2 runs on from the point while the row is rolled back: it records a new step
    # and parks a new call, both past the point.
    redo = step("d", 4).model_copy(update={"history_length": 30})
    await store.project(
        ProjectionWrite(
            run_id="r1",
            workflow_run_id="wr2",
            step=redo,
            waiting_add=parked("d", 30),
            history_length=30,
        )
    )
    run = await store.reset_run("r1", replaced="wr1", point=26, request_id="op1", reset=reset)
    assert run is not None and run.workflow_run_id == "wr2"
    # wr1's records past the point are gone, wr2's own are kept as it wrote them.
    assert [(s.call_id, s.status) for s in run.steps] == [
        ("a", "succeeded"),
        ("b", "running"),
        ("d", "running"),
    ]
    assert sorted(w.call_id for w in run.waiting_on) == ["b", "d"]


async def test_a_reset_keeps_a_step_that_ended_before_6e_recorded_where(store: FlowStore) -> None:
    await started(store)
    # A step written before 6e: ended, with no end length.
    await store.project(
        ProjectionWrite(
            run_id="r1",
            workflow_run_id="wr1",
            step=step("a", 1, "succeeded").model_copy(update={"ended_at": NOW}),
        )
    )

    async def reset() -> str:
        return "wr2"

    run = await store.reset_run("r1", replaced="wr1", point=26, request_id="op1", reset=reset)
    assert run is not None
    # Not reopened: nothing would ever end it, while a step that does run again records
    # its end again.
    assert [(s.call_id, s.status) for s in run.steps] == [("a", "succeeded")]


async def test_resolved_entries_are_capped_and_a_reset_before_the_cut_is_refused(
    store: FlowStore, jobs: JobProjection, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#2268: `waiting_done` keeps `DONE_KEPT` entries; the earliest resolved go, and a
    Reset that might need one of them is refused."""
    monkeypatch.setattr(flow_store, "DONE_KEPT", 3)
    await started(store)
    # Five questions, each parked at 10*i + 1 and answered at 10*i + 5.
    for i in range(5):
        call_id = f"q{i}"
        await store.project(
            ProjectionWrite(
                run_id="r1",
                workflow_run_id="wr1",
                waiting_add=parked(call_id, 10 * i + 1),
                history_length=10 * i + 1,
            )
        )
        await store.project(
            ProjectionWrite(
                run_id="r1",
                workflow_run_id="wr1",
                waiting_remove=call_id,
                history_length=10 * i + 5,
            )
        )
    with jobs.pool.connection() as conn:
        row = conn.execute(
            "SELECT waiting_done, reset_floor FROM workflow_runs WHERE id = 'r1'"
        ).fetchone()
    assert row is not None
    assert [w["call_id"] for w in row["waiting_done"]] == ["q2", "q3", "q4"]
    # q1, the later of the two dropped, was answered at 15.
    assert row["reset_floor"] == 15
    assert await store.reset_floor("r1") == 15
    calls: list[str] = []

    async def reset() -> str:
        calls.append("reset")
        return "wr2"

    # Event 16 does again the task started at 15, where q1 was answered: q1 would have to
    # wait again, and the row no longer has it.
    with pytest.raises(ResetBeforeFloorError):
        await store.reset_run("r1", replaced="wr1", point=16, request_id="op1", reset=reset)
    assert calls == []
    # Event 26 does again from 25 on: q2 (answered at 25) waits again; q0 and q1 stay done.
    run = await store.reset_run("r1", replaced="wr1", point=26, request_id="op1", reset=reset)
    assert run is not None and [w.call_id for w in run.waiting_on] == ["q2"]


# -- tasks (#7364) ----------------------------------------------------------------


def waits(call_id: str, at: int = 10) -> FlowWaiting:
    return FlowWaiting(
        call_id=call_id, kind="answer", fn="prompt", prompt="q", since=NOW, history_length=at
    )


def opened(store: FlowStore, *ids: str, run_id: str = "r1") -> TaskStore:
    tasks = TaskStore(store._pool)
    for task_id in ids:
        tasks.open(TaskOpen(id=task_id, run_id=run_id, title="q", schema={"type": "object"}))
    return tasks


def states(tasks: TaskStore, run_id: str = "r1") -> dict[str, str]:
    return {t.id: t.state for t in tasks.list(state=None) if t.run_id == run_id}


async def park(store: FlowStore, call_id: str, at: int = 10, execution: str = "wr1") -> None:
    await store.project(
        ProjectionWrite(run_id="r1", workflow_run_id=execution, waiting_add=waits(call_id, at))
    )


async def answer(store: FlowStore, call_id: str, at: int) -> None:
    await store.project(
        ProjectionWrite(
            run_id="r1", workflow_run_id="wr1", waiting_remove=call_id, history_length=at
        )
    )


async def end(store: FlowStore, how: str) -> None:
    if how == "terminated":
        assert await store.mark_terminated("r1") is not None
    else:
        await store.project(
            ProjectionWrite.model_validate(
                {"run_id": "r1", "workflow_run_id": "wr1", "status": how}
            )
        )


async def to_wr2() -> str:
    return "wr2"


@pytest.mark.parametrize("how", ["succeeded", "failed", "terminated"])
async def test_a_run_that_ends_cancels_its_open_tasks_before_its_own_event(
    store: FlowStore, events: Events, how: str
) -> None:
    await started(store)
    tasks = opened(store, "a", "b", "done")
    tasks.mark_answered("done", {}, None, "wr1")
    events.published.clear()
    await end(store, how)
    assert states(tasks) == {"a": "cancelled", "b": "cancelled", "done": "answered"}
    *first, last = events.published
    assert sorted(e.task_id for e in first if isinstance(e, TaskChanged)) == ["a", "b"]
    assert len(first) == 2 and isinstance(last, FlowRunEvent)


async def test_a_retried_reset_keeps_an_answer_the_new_execution_took(store: FlowStore) -> None:
    """#7413 case 2: the Reset landed but its commit was lost, and the new execution took
    the answer to a call parked before the point. The retry keeps the call answered and
    its task's answer, which the run has already used."""
    await started(store)
    tasks = opened(store, "x")
    await park(store, "x", 10)
    attempts: list[str] = []

    async def reset() -> str:
        attempts.append("reset")
        if len(attempts) == 1:
            raise TimeoutError
        return "wr2"

    with pytest.raises(TimeoutError):
        await store.reset_run("r1", replaced="wr1", point=15, request_id="q", reset=reset)
    await store.project(
        ProjectionWrite(run_id="r1", workflow_run_id="wr2", waiting_remove="x", history_length=30)
    )
    tasks.mark_answered("x", {"ok": True}, None, "wr2", final=True)
    run = await store.reset_run("r1", replaced="wr1", point=15, request_id="q", reset=reset)
    assert run is not None and (run.status, run.waiting_on) == ("running", [])
    held = tasks.get("x")
    assert held is not None and (held.state, held.answer) == ("answered", {"ok": True})


async def test_a_reset_clears_who_resolved_an_entry_it_puts_back_to_waiting(
    store: FlowStore,
) -> None:
    """#10945: an entry answered after the point waits again with no ``resolved_at`` and
    no ``resolved_by``, so a later Reset does not keep it as answered."""
    await started(store)
    # Parked by an earlier execution, so only ``resolved_by`` can name ``wr1`` below.
    await park(store, "x", 10, execution="wr0")
    await answer(store, "x", 20)
    run = await store.reset_run("r1", replaced="wr1", point=15, request_id="q", reset=to_wr2)
    assert run is not None and run.status == "waiting"
    (waiting,) = run.waiting_on
    assert (waiting.call_id, waiting.resolved_at, waiting.resolved_by) == ("x", None, None)

    async def to_wr1() -> str:
        # The stale id: an entry still resolved by it would read as answered by the new
        # execution (`_reset_run` `own`), and stay answered.
        return "wr1"

    again = await store.reset_run("r1", replaced="wr2", point=15, request_id="q2", reset=to_wr1)
    assert again is not None and again.status == "waiting"
    assert [(w.call_id, w.resolved_by) for w in again.waiting_on] == [("x", None)]


async def test_a_reset_matches_the_runs_tasks_before_its_own_event(
    store: FlowStore, events: Events
) -> None:
    await started(store)
    tasks = opened(store, "early", "parked", "late")
    await park(store, "early", 4)
    await answer(store, "early", 6)
    await park(store, "parked", 10)
    await answer(store, "parked", 20)
    await park(store, "late", 22)
    for task_id in ("early", "parked"):
        tasks.mark_answered(task_id, {}, None, "wr1")
    events.published.clear()
    # After the first answer, before the second.
    await store.reset_run("r1", replaced="wr1", point=15, request_id="q", reset=to_wr2)
    assert states(tasks) == {"early": "answered", "parked": "open", "late": "cancelled"}
    *first, last = events.published
    assert sorted((e.task_id, e.state) for e in first if isinstance(e, TaskChanged)) == [
        ("late", "cancelled"),
        ("parked", "open"),
    ]
    assert isinstance(last, FlowRunEvent)


@pytest.mark.parametrize("was", ["cancelled", "answered", "expired"])
async def test_a_call_that_parks_opens_its_task_again(
    store: FlowStore, events: Events, was: str
) -> None:
    """A Reset to a point after the task opened and before its call parked: the Reset
    cannot tell that the call will park, so the parking says it."""
    await started(store)
    tasks = opened(store, "a")
    with store._pool.connection() as conn:
        conn.execute("UPDATE tasks SET state = %s", (was,))
    events.published.clear()
    await park(store, "a")
    assert states(tasks) == {"a": "open"}
    first, last = events.published
    assert isinstance(first, TaskChanged) and isinstance(last, FlowRunEvent)


async def test_a_repeated_park_leaves_the_task_as_it_stands(store: FlowStore) -> None:
    await started(store)
    tasks = opened(store, "a")
    await park(store, "a")
    tasks.mark_answered("a", {}, None, "wr1")
    await park(store, "a")
    assert states(tasks) == {"a": "answered"}


async def ends_step(store: FlowStore, call_id: str, execution: str = "wr1") -> None:
    await store.project(
        ProjectionWrite(
            run_id="r1",
            workflow_run_id=execution,
            step=step(call_id, 1, "succeeded").model_copy(update={"ended_at": NOW}),
            history_length=20,
        )
    )


@pytest.mark.parametrize("by", ["step", "done"])
async def test_a_late_park_of_a_call_that_ended_opens_nothing(store: FlowStore, by: str) -> None:
    """A park sent twice, its first copy late. The call has ended in this execution, so
    nothing would ever answer the task again."""
    await started(store)
    tasks = opened(store, "a")
    if by == "step":
        await ends_step(store, "a")
    else:
        await park(store, "a")
        await answer(store, "a", 20)
    tasks.mark_answered("a", {"ok": True}, None, "wr1")
    await park(store, "a")
    held = tasks.get("a")
    assert held is not None and (held.state, held.answer) == ("answered", {"ok": True})


async def test_a_park_of_a_call_another_execution_ended_opens_its_task(store: FlowStore) -> None:
    """A Reset made in Temporal leaves the old execution's end of the call on the row."""
    await started(store)
    tasks = opened(store, "a")
    await ends_step(store, "a")
    tasks.mark_answered("a", {}, None, "wr1")
    await store.follow_run("r1", "wr9")
    await park(store, "a", execution="wr9")
    assert states(tasks) == {"a": "open"}


async def test_a_replaced_executions_park_opens_nothing(store: FlowStore) -> None:
    await started(store)
    tasks = opened(store, "a")
    await store.reset_run("r1", replaced="wr1", point=5, request_id="q", reset=to_wr2)
    await park(store, "a")
    assert states(tasks) == {"a": "cancelled"}


async def test_a_moved_hop_and_a_followed_run_touch_no_task(store: FlowStore) -> None:
    await started(store)
    tasks = opened(store, "a")
    await store.follow_run("r1", "wr9")
    record = HopRecord(hop="parent", action="timeout", actor="system", at=NOW)
    await store.move_hop("r1", "a", record)
    assert states(tasks) == {"a": "open"}


async def _run_row(index: ActivityIndex, run_id: str = "r1") -> tuple[Any, ...]:
    row = await index.get(f"flow_run:{run_id}")
    assert row is not None
    return (
        row.status,
        row.principal,
        row.session,
        row.flow_run,
        row.finished_at is not None,
    )


async def test_a_run_has_one_activity_row_that_follows_it(jobs: JobProjection) -> None:
    """#11115: the run's own row names its starter and no flow run, so the bell toasts its
    end once; its status follows the run, back to running after a Reset."""
    index = ActivityIndex(jobs.pool, events=None)
    store = FlowStore(jobs.pool, activity=index)
    definition = await define(store, "swap")
    await store.insert_run(
        FlowRecord(
            run_id="r1",
            definition_id=definition.id,
            version=definition.version,
            name=definition.name,
            workflow_id="flow-r1",
            workflow_run_id="wr1",
            started_by={"kind": "browser", "principal": "user:a"},
        )
    )
    row = await index.get("flow_run:r1")
    assert row is not None
    assert (row.kind, row.title, row.subject, row.source, row.source_id) == (
        "flow_run",
        "Flow swap",
        "flow:r1",
        "workflow_runs",
        "r1",
    )
    assert await _run_row(index) == ("running", "user:a", None, None, False)
    waiting = FlowWaiting(call_id="c", kind="answer", fn="wait_for_human", prompt="q", since=NOW)
    await store.project(ProjectionWrite(run_id="r1", workflow_run_id="wr1", waiting_add=waiting))
    assert (await _run_row(index))[0] == "waiting"
    await store.project(
        ProjectionWrite(run_id="r1", workflow_run_id="wr1", status="failed", result="boom")
    )
    assert await _run_row(index) == ("failed", "user:a", None, None, True)
    failed = await index.get("flow_run:r1")
    assert failed is not None and failed.detail == {"summary": "boom"}

    async def reset() -> str:
        return "wr2"

    await store.reset_run("r1", replaced="wr1", point=1, request_id="op1", reset=reset)
    assert await _run_row(index) == ("waiting", "user:a", None, None, False)
    await store.project(
        ProjectionWrite(run_id="r1", workflow_run_id="wr2", status="succeeded", result="ok")
    )
    assert await _run_row(index) == ("succeeded", "user:a", None, None, True)


async def test_a_reset_of_a_succeeded_run_opens_its_row_and_the_next_end_closes_it(
    jobs: JobProjection,
) -> None:
    """#11115 review: ``reopen`` clears the end a finished row holds, the next end sets a
    later one, and the sweep's follow of a new execution moves the row's run id."""
    index = ActivityIndex(jobs.pool, events=None)
    store = FlowStore(jobs.pool, activity=index)
    definition = await define(store, "swap")
    await store.insert_run(
        FlowRecord(
            run_id="r1",
            definition_id=definition.id,
            version=definition.version,
            name=definition.name,
            workflow_id="flow-r1",
            workflow_run_id="wr1",
            started_by={"kind": "browser", "principal": "user:a"},
        )
    )
    await store.project(
        ProjectionWrite(run_id="r1", workflow_run_id="wr1", status="succeeded", result="ok")
    )
    first = await index.get("flow_run:r1")
    assert first is not None and first.status == "succeeded" and first.finished_at is not None

    async def reset() -> str:
        return "wr2"

    await store.reset_run("r1", replaced="wr1", point=1, request_id="op1", reset=reset)
    opened = await index.get("flow_run:r1")
    assert opened is not None and opened.status != "succeeded" and opened.finished_at is None
    await store.follow_run("r1", "wr3")
    followed = await index.get("flow_run:r1")
    assert followed is not None and followed.run_id == "wr3"
    await store.project(
        ProjectionWrite(run_id="r1", workflow_run_id="wr3", status="succeeded", result="ok")
    )
    again = await index.get("flow_run:r1")
    assert again is not None and again.finished_at is not None
    assert again.finished_at > first.finished_at


async def test_a_runs_activity_row_names_an_agent_starter_and_the_sweeps_end(
    jobs: JobProjection,
) -> None:
    """#11115: an agent's run is its session's, as its steps are; a run the sweep ends is
    cancelled. A browser run with no signed-in person is ``browser``'s."""
    index = ActivityIndex(jobs.pool, events=None)
    store = FlowStore(jobs.pool, activity=index)
    await started(store, "r1", session="s1")
    await started(store, "r2")
    assert await _run_row(index, "r1") == ("running", "p", "s1", None, False)
    await store.mark_terminated("r2")
    assert await _run_row(index, "r2") == ("cancelled", "browser", None, None, True)


async def test_a_lost_run_row_is_repaired_with_its_starter(jobs: JobProjection) -> None:
    """#11115: the repair restores a run's row whose write was lost, attributed."""
    index = ActivityIndex(jobs.pool, events=None)
    await started(FlowStore(jobs.pool), "r1", session="s1")
    assert await index.get("flow_run:r1") is None
    assert await index.repair(3600) == 1
    assert await _run_row(index) == ("running", "p", "s1", None, False)


async def test_a_long_open_run_whose_row_was_lost_is_repaired(jobs: JobProjection) -> None:
    """#11117 review: an open run is restored however long ago it was last written."""
    index = ActivityIndex(jobs.pool, events=None)
    await started(FlowStore(jobs.pool), "r1")
    with jobs.pool.connection() as conn:
        conn.execute(
            "UPDATE workflow_runs SET created_at = now() - interval '2 days',"
            " updated_at = now() - interval '2 days' WHERE id = 'r1'"
        )
    assert await index.repair(3600) == 1
    assert (await _run_row(index))[0] == "running"


async def test_an_open_run_whose_row_cannot_be_built_counts_once(
    jobs: JobProjection, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#11159 review: an open run stays in the repair's window, so a row that cannot be
    built is logged and counted at its first pass only, and restored once it builds.
    #11205: once it builds it leaves the set, so a later failure is counted again."""
    metrics = Metrics()
    index = ActivityIndex(jobs.pool, events=None, metrics=metrics)
    await started(FlowStore(jobs.pool), "r1")
    real = flow_activity.row_of

    def broken(run: Any) -> Any:
        raise ValueError("no row")

    monkeypatch.setattr(flow_activity, "row_of", broken)
    assert await index.repair(3600) == 0
    assert await index.repair(3600) == 0
    failures = "scadbuddy_activity_write_failures_total"
    assert sample_value(metrics.registry, failures) == 1
    monkeypatch.setattr(flow_activity, "row_of", real)
    assert await index.repair(3600) == 1
    assert (await _run_row(index))[0] == "running"
    assert index._unbuildable["workflow_runs"] == set()
    with jobs.pool.connection() as conn:
        conn.execute("DELETE FROM activity WHERE id = 'flow_run:r1'")
    monkeypatch.setattr(flow_activity, "row_of", broken)
    assert await index.repair(3600) == 0
    assert sample_value(metrics.registry, failures) == 2


async def test_the_repair_forgets_a_row_it_could_not_build_once_the_row_is_gone(
    jobs: JobProjection, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#11182: a pass keeps only the rows it found and could not build, so a run deleted
    while its row could not be built leaves the repair's set."""
    index = ActivityIndex(jobs.pool, events=None)
    store = FlowStore(jobs.pool)
    await started(store, "r1")

    def broken(run: Any) -> Any:
        raise ValueError("no row")

    monkeypatch.setattr(flow_activity, "row_of", broken)
    assert await index.repair(3600) == 0
    assert index._unbuildable["workflow_runs"] == {"flow_run:r1"}
    assert await store.delete_run("r1")
    assert await index.repair(3600) == 0
    assert index._unbuildable["workflow_runs"] == set()


async def test_forgetting_a_run_with_an_open_task_publishes_both_on_the_bus(
    jobs: JobProjection, pg_conninfo: str
) -> None:
    """#11182: a forget cancels the run's open task and deletes its activity row in one
    transaction, each published through the Postgres bus's log, whose lock both take."""
    bus = PgNotifyEventBus(pg_conninfo, listener=PgListener(pg_conninfo))
    try:
        index = ActivityIndex(jobs.pool, events=bus)
        store = FlowStore(jobs.pool, events=bus, activity=index)
        await started(store, "r1")
        opened(store, "t1")
        with jobs.pool.connection() as conn:
            before = conn.execute("SELECT coalesce(max(seq), 0) AS seq FROM events").fetchone()
        assert before is not None
        assert await asyncio.wait_for(store.delete_run("r1"), timeout=30)
        with jobs.pool.connection() as conn:
            rows = conn.execute(
                "SELECT payload::text AS payload FROM events WHERE seq > %s ORDER BY seq",
                (before["seq"],),
            ).fetchall()
        logged = [decode_event(r["payload"]) for r in rows]
        assert [(e.task_id, e.state) for e in logged if isinstance(e, TaskChanged)] == [
            ("t1", "cancelled")
        ]
        assert [e.activity_id for e in logged if isinstance(e, ActivityEvent)] == ["flow_run:r1"]
        assert await index.get("flow_run:r1") is None
    finally:
        await bus.aclose()


async def test_forgetting_a_run_deletes_its_activity_row(jobs: JobProjection) -> None:
    """#11117 review: a forgotten run leaves no row, and its steps name no parent. Each
    row that changed is published, so an open Activity list reads again (#11159 review)."""
    index = ActivityIndex(jobs.pool, events=None)
    events = Events()
    store = FlowStore(jobs.pool, events=events, activity=index)
    await started(store, "r1")
    await index.attribute(
        "operation:step", principal="p", session=None, via_tool=None, flow_run="r1"
    )
    with jobs.pool.connection() as conn:
        parent = conn.execute(
            "SELECT parent_id FROM activity WHERE id = 'operation:step'"
        ).fetchone()
    assert parent is not None and parent["parent_id"] == "flow_run:r1"
    assert await store.delete_run("r1")
    assert await index.get("flow_run:r1") is None
    with jobs.pool.connection() as conn:
        rows = conn.execute("SELECT id, parent_id FROM activity ORDER BY id").fetchall()
    assert [(r["id"], r["parent_id"]) for r in rows] == [("operation:step", None)]
    assert {
        (e.activity_id, e.principal) for e in events.published if isinstance(e, ActivityEvent)
    } == {("flow_run:r1", "browser"), ("operation:step", "p")}
