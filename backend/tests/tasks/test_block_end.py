"""A flow task tied to a print block (#9889): the store's side, the ended texts, the notice
filter and the end of a task whose call another path resolved. The run's side, on a real
Temporal, is `tests/flows/test_prompt.py`."""

from __future__ import annotations

import asyncio
import json
from collections.abc import Iterator
from datetime import UTC, datetime, timedelta
from typing import Any, cast

import pytest
from psycopg import OperationalError
from psycopg.types.json import Jsonb
from temporal_agent_harness.harness.agent_client import CallbackResultError
from temporalio.service import RPCError, RPCStatusCode

from scadbuddy.core.events import BusResync, Event, PrintUnblocked
from scadbuddy.printers.lan_models import Block
from scadbuddy.tasks import block_end
from scadbuddy.tasks.block_end import (
    NO_LONGER_BLOCKED,
    PLATE_SAID_CLEAR,
    PRINT_STOPPED,
    end_block_tasks,
    ended_text,
)
from scadbuddy.tasks.models import TaskOpen
from scadbuddy.tasks.store import BlockEndedError, TaskStore, UnknownPrinterError
from tests.conftest import PgPool

pytestmark = pytest.mark.requires_postgres

SCHEMA = {"type": "object", "properties": {"ok": {"type": "boolean"}}}
AT = datetime(2026, 12, 5, 9, tzinfo=UTC)
BLOCK = "pr-1:1"
PRINTER = "7f0d6c52-8d1e-4a57-9b6e-0c2d9f4a1b33"


def _block(*, ended: bool = False, how: str | None = None, reason: str = "plate_clear") -> Block:
    return Block(
        block_id=BLOCK,
        reason=cast(Any, reason),
        detail="Clear the plate.",
        waiting=1,
        since=AT,
        ended_at=AT + timedelta(minutes=1) if ended else None,
        how=cast(Any, how),
    )


def _set_blocks(pg_pool: PgPool, *blocks: Block) -> None:
    result = {"blocks": [b.model_dump(mode="json") for b in blocks]}
    with pg_pool.connection() as conn:
        conn.execute("UPDATE print_runs SET result = %s WHERE id = 'pr-1'", (Jsonb(result),))


@pytest.fixture
def store(pg_pool: PgPool) -> Iterator[TaskStore]:
    with pg_pool.connection() as conn:
        conn.execute(
            "INSERT INTO workflow_definitions (id, name, version, created_by)"
            " VALUES ('def-1', 'tasks', 1, '{}')"
        )
        conn.execute(
            "INSERT INTO workflow_runs (id, definition_id, version, name, status,"
            " workflow_id, workflow_run_id, started_by)"
            " VALUES ('run-1', 'def-1', 1, 'tasks', 'waiting', 'flow-run-1', 'x', %s)",
            (json.dumps({}),),
        )
        conn.execute(
            "INSERT INTO print_runs (id, output_id, idempotency_key, workflow_id, status)"
            " VALUES ('pr-1', 'o', 'k', 'print-k', 'succeeded')"
        )
    _set_blocks(pg_pool, _block())
    yield TaskStore(pg_pool)


def _task(task_id: str, *, block: str | None = BLOCK, notify: bool = False) -> TaskOpen:
    return TaskOpen(
        id=task_id, run_id="run-1", title="Clear?", schema=SCHEMA, block_id=block, notify=notify
    )


@pytest.mark.parametrize(
    ("block", "text"),
    [
        (_block(ended=True, how="answered"), PLATE_SAID_CLEAR),
        (_block(ended=True, how="answered", reason="spools"), NO_LONGER_BLOCKED),
        (_block(ended=True, how="stopped"), PRINT_STOPPED),
        (_block(ended=True, how="printer"), NO_LONGER_BLOCKED),
        (_block(ended=True, how="other"), NO_LONGER_BLOCKED),
        (None, NO_LONGER_BLOCKED),
    ],
)
def test_the_ended_text_says_what_ended_the_block(block: Block | None, text: str) -> None:
    assert ended_text(block) == text
    assert PLATE_SAID_CLEAR == "The plate was said clear"
    assert PRINT_STOPPED == "The print was stopped"
    assert NO_LONGER_BLOCKED == "The print is no longer blocked"


def test_a_task_keeps_its_block_and_notice(store: TaskStore) -> None:
    got = store.open(_task("t1", notify=True))
    assert (got.block_id, got.notify, got.state, got.ended_reason) == (BLOCK, True, "open", None)
    assert store.block_tasks(BLOCK) == [("t1", "flow-run-1", "open")]
    assert store.blocks_to_end() == [BLOCK]


def test_a_task_for_an_ended_or_missing_block_is_refused(store: TaskStore, pg_pool: PgPool) -> None:
    with pytest.raises(BlockEndedError):
        store.open(_task("t1", block="pr-1:2"))
    with pytest.raises(BlockEndedError):
        store.open(_task("t2", block="gone:1"))
    _set_blocks(pg_pool, _block(ended=True, how="stopped"))
    with pytest.raises(BlockEndedError):
        store.open(_task("t3"))
    assert store.list(state=None) == []


def test_mark_ended_ends_only_an_open_task(store: TaskStore) -> None:
    store.open(_task("t1"))
    ended = store.mark_ended("t1", PLATE_SAID_CLEAR)
    assert ended is not None
    assert (ended.state, ended.ended_reason) == ("ended", PLATE_SAID_CLEAR)
    again = store.mark_ended("t1", PRINT_STOPPED)
    assert again is not None and again.ended_reason == PLATE_SAID_CLEAR
    assert store.mark_ended("nope", PRINT_STOPPED) is None
    # Its run still runs, so its call may still wait: the sweep finishes it.
    assert store.block_tasks(BLOCK) == [("t1", "flow-run-1", "ended")]
    assert store.blocks_to_end() == [BLOCK]
    assert [t.id for t in store.list(state="ended")] == ["t1"]


def test_an_answer_that_reached_the_run_first_replaces_ended(store: TaskStore) -> None:
    """The run's own mark is of the answer its script got."""
    store.open(_task("t1"))
    store.mark_ended("t1", PLATE_SAID_CLEAR)
    answered = store.mark_answered("t1", {"ok": True}, None, "x", final=True)
    assert (answered.state, answered.ended_reason) == ("answered", None)


def test_notify_tasks_are_listed_by_notify_filter(store: TaskStore) -> None:
    store.open(_task("t1", notify=True))
    store.open(_task("t2", block=None))
    assert [t.id for t in store.list(notify=True)] == ["t1"]
    assert [t.id for t in store.list(notify=False)] == ["t2"]
    assert [t.id for t in store.list()] == ["t1", "t2"]
    store.mark_ended("t1", PLATE_SAID_CLEAR)
    assert store.list(notify=True) == []


class _Calls:
    """`AgentClient.provide_callback_result` as each test needs it to answer."""

    def __init__(self, *answers: Exception | None) -> None:
        self.answers = list(answers)
        self.sent: list[tuple[str, str | None, str | None]] = []

    def __call__(self, client: Any, workflow_id: str) -> _Calls:
        self.workflow_id = workflow_id
        return self

    async def provide_callback_result(
        self, tool_id: str, *, error: str | None = None, update_id: str | None = None
    ) -> None:
        self.sent.append((tool_id, error, update_id))
        answer = self.answers.pop(0) if self.answers else None
        if answer is not None:
            raise answer


def _lost() -> RPCError:
    return RPCError("unavailable", RPCStatusCode.UNAVAILABLE, b"")


@pytest.fixture
def no_wait(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(block_end, "FIRST_WAIT_S", 0)


def test_the_runs_own_close_replaces_ended(store: TaskStore) -> None:
    """A timeout that resolved the call before the block's end: the script saw it."""
    store.open(_task("t1"))
    store.mark_ended("t1", PLATE_SAID_CLEAR)
    closed = store.close_or_current("t1", "expired", workflow_run_id="x")
    assert closed is not None and (closed.state, closed.ended_reason) == ("expired", None)
    assert store.block_tasks(BLOCK) == []


def test_an_ended_task_of_an_ended_run_is_finished(store: TaskStore, pg_pool: PgPool) -> None:
    store.open(_task("t1"))
    store.mark_ended("t1", PLATE_SAID_CLEAR)
    with pg_pool.connection() as conn:
        conn.execute("UPDATE workflow_runs SET status = 'succeeded' WHERE id = 'run-1'")
    assert store.block_tasks(BLOCK) == [] and store.blocks_to_end() == []


async def test_a_call_resolved_elsewhere_is_left_as_it_is(
    store: TaskStore, monkeypatch: pytest.MonkeyPatch, no_wait: None
) -> None:
    """The path that resolved it marks the task over `ended` (an answer, a timeout)."""
    store.open(_task("t1"))
    calls = _Calls(CallbackResultError("x", error_type="CallbackAlreadyResolved"))
    monkeypatch.setattr(block_end, "AgentClient", calls)
    assert await end_block_tasks(cast(Any, None), store, BLOCK, _block(ended=True)) == 1
    assert calls.sent == [("t1", "block_ended", "block-ended-t1")]
    task = store.get("t1")
    assert task is not None and task.state == "ended"


async def test_a_call_not_parked_yet_and_a_lost_answer_are_tried_again(
    store: TaskStore, monkeypatch: pytest.MonkeyPatch, no_wait: None
) -> None:
    store.open(_task("t1"))
    calls = _Calls(CallbackResultError("x", error_type="UnknownCallback"), _lost(), None)
    monkeypatch.setattr(block_end, "AgentClient", calls)
    block = _block(ended=True, how="stopped")
    assert await end_block_tasks(cast(Any, None), store, BLOCK, block) == 1
    assert len(calls.sent) == 3 and len({sent[2] for sent in calls.sent}) == 1
    task = store.get("t1")
    assert task is not None and (task.state, task.ended_reason) == ("ended", PRINT_STOPPED)
    # Again, as a second replica or the sweep would: nothing is marked, and the same
    # Update is sent, which Temporal answers as the first.
    assert await end_block_tasks(cast(Any, None), store, BLOCK, block) == 0
    assert calls.sent[-1] == ("t1", "block_ended", "block-ended-t1")


async def test_a_call_that_never_ends_is_left_for_the_sweep(
    store: TaskStore, monkeypatch: pytest.MonkeyPatch, no_wait: None
) -> None:
    store.open(_task("t1"))
    calls = _Calls(*[_lost() for _ in range(block_end.ATTEMPTS)])
    monkeypatch.setattr(block_end, "AgentClient", calls)
    assert await end_block_tasks(cast(Any, None), store, BLOCK, _block(ended=True)) == 1
    assert len(calls.sent) == block_end.ATTEMPTS
    assert store.blocks_to_end() == [BLOCK]


async def test_only_a_failure_a_retry_can_pass_is_tried_again(no_wait: None) -> None:
    tries: list[int] = []

    async def lost() -> int:
        tries.append(1)
        if len(tries) < 3:
            raise OperationalError("connection lost")
        return 7

    assert await block_end._retried("a read", lost) == 7
    assert len(tries) == 3

    async def broken() -> int:
        tries.append(1)
        raise ValueError("a bug")

    tries.clear()
    with pytest.raises(ValueError, match="a bug"):
        await block_end._retried("a read", broken)
    assert len(tries) == 1


class _Bus:
    """An event bus that hands each event to its one listener on the caller's thread."""

    def add_listener(self, listener: Any, *, opaque: bool = False) -> Any:
        self.listener = listener
        return lambda: None

    def publish(self, event: Event) -> None:
        self.listener(event)


async def test_a_bus_resync_starts_a_sweep(monkeypatch: pytest.MonkeyPatch) -> None:
    """Events were lost while the bus was down: a block's end among them is swept."""
    swept: list[str] = []
    ended: list[str] = []

    async def sweep(client: Any, store: Any, runs: Any) -> int:
        swept.append("sweep")
        return 0

    class _Runs:
        async def block(self, run_id: str, block_id: str) -> None:
            return None

    async def end(client: Any, store: Any, block_id: str, block: Any) -> int:
        ended.append(block_id)
        return 0

    monkeypatch.setattr(block_end, "sweep_block_tasks", sweep)
    monkeypatch.setattr(block_end, "end_block_tasks", end)
    bus = _Bus()
    remove = block_end.listen_for_block_ends(
        cast(Any, bus), cast(Any, None), cast(Any, None), cast(Any, _Runs())
    )
    await asyncio.sleep(0)
    assert swept == ["sweep"]  # the start's
    bus.publish(BusResync())
    bus.publish(PrintUnblocked(run_id="pr-1", block_id=BLOCK))
    await asyncio.sleep(0)  # the loop takes what the listener handed it
    await remove()
    assert swept == ["sweep", "sweep"]
    assert ended == [BLOCK]


def test_a_camera_block_of_an_unknown_printer_is_refused(store: TaskStore, pg_pool: PgPool) -> None:
    with pg_pool.connection() as conn:
        conn.execute(
            "INSERT INTO printers (id, serial, name) VALUES (%s, 'SN1', 'P')",
            (PRINTER,),
        )

    def with_camera(task_id: str, printer: str) -> TaskOpen:
        return _task(task_id, block=None).model_copy(
            update={"context": [{"camera": {"printer": printer}}]}
        )

    assert store.open(with_camera("t1", PRINTER)).context == [{"camera": {"printer": PRINTER}}]
    with pytest.raises(UnknownPrinterError, match="no printer has the id nope"):
        store.open(with_camera("t2", "nope"))
    assert [t.id for t in store.list(state=None)] == ["t1"]
