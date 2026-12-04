"""Queue all's Temporal reads and its file step's heartbeat (#9573)."""

from __future__ import annotations

import asyncio
import time
from typing import Any, cast

import pytest
from temporalio.client import Client, WorkflowExecutionStatus
from temporalio.service import RPCError, RPCStatusCode
from temporalio.testing import ActivityEnvironment

from scadbuddy.api import print_batch_activities as activities
from scadbuddy.batches import queue
from scadbuddy.batches.queue import CALL_TIMEOUT_S, READ_TIMEOUT_S


class _Described:
    def __init__(self, status: WorkflowExecutionStatus) -> None:
        self.status = status


Answer = WorkflowExecutionStatus | BaseException | None


class _Client:
    """A client whose describes answer ``answers`` in turn, the last one again and again:
    a status, an error to raise, or None to hang."""

    def __init__(self, *answers: Answer) -> None:
        self.answers = list(answers)
        self.calls = 0

    def get_workflow_handle(self, workflow_id: str) -> _Client:
        assert workflow_id == "print-batch-b1"
        return self

    async def describe(self) -> _Described:
        answer = self.answers[min(self.calls, len(self.answers) - 1)]
        self.calls += 1
        if answer is None:
            await asyncio.Event().wait()
        if isinstance(answer, BaseException):
            raise answer
        assert answer is not None
        return _Described(answer)


def _client(*answers: Answer) -> Client:
    return cast(Client, _Client(*answers))


@pytest.mark.parametrize(
    ("answer", "state"),
    [
        (WorkflowExecutionStatus.RUNNING, True),
        (WorkflowExecutionStatus.COMPLETED, False),
        (RPCError("not found", RPCStatusCode.NOT_FOUND, b""), False),
        (RPCError("unavailable", RPCStatusCode.UNAVAILABLE, b""), None),
        (ConnectionError("refused"), None),
        (RuntimeError("closed"), None),
    ],
)
async def test_a_queue_that_temporal_cannot_describe_is_unknown(
    monkeypatch: pytest.MonkeyPatch, answer: Answer, state: bool | None
) -> None:
    """A Queue all that never ran, or has ended, is not running. One Temporal does not
    describe may be running: it is unknown, never "not running"."""
    monkeypatch.setattr(queue, "READ_TIMEOUT_S", 0.5)
    assert await queue.queue_state(_client(answer), "b1") is state


@pytest.mark.parametrize(
    "code",
    [RPCStatusCode.PERMISSION_DENIED, RPCStatusCode.INVALID_ARGUMENT, RPCStatusCode.UNIMPLEMENTED],
)
async def test_a_refusal_no_retry_mends_answers_at_once(code: RPCStatusCode) -> None:
    """#9737: a permanent refusal is not tried again until the read's bound: it answers
    "cannot tell" on its first describe."""
    client = _Client(RPCError("refused", code, b""), WorkflowExecutionStatus.RUNNING)
    assert await queue.queue_state(cast(Client, client), "b1") is None
    assert client.calls == 1


async def test_a_describe_that_fails_is_tried_again_within_the_bound() -> None:
    down = RPCError("unavailable", RPCStatusCode.UNAVAILABLE, b"")
    client = _Client(down, WorkflowExecutionStatus.RUNNING)
    assert await queue.queue_state(cast(Client, client), "b1") is True
    assert client.calls == 2


def test_the_batch_read_counts_an_unknown_queue_as_queueing() -> None:
    """The dialog keeps following, and keeps Close, while Temporal does not answer."""
    assert [queue.queueing(state) for state in (True, None, False)] == [True, True, False]


async def test_a_batch_read_waits_a_short_bound_for_a_hung_temporal() -> None:
    """The dialog reads the batch every second while it follows a Queue all: a hung
    describe holds a read for ``READ_TIMEOUT_S``, not the start's ``CALL_TIMEOUT_S``."""
    assert READ_TIMEOUT_S <= 2.0 < CALL_TIMEOUT_S
    began = time.monotonic()
    async with asyncio.timeout(READ_TIMEOUT_S + 3.0):
        assert await queue.queue_state(_client(None), "b1") is None
    assert time.monotonic() - began < READ_TIMEOUT_S + 1.0


async def test_a_files_step_heartbeats_while_it_works(monkeypatch: pytest.MonkeyPatch) -> None:
    """Go's file step has a short heartbeat timeout, so the step heartbeats while its
    run starts, however long that takes."""
    monkeypatch.setattr(activities, "FILE_HEARTBEAT_S", 0.05)
    monkeypatch.setattr(activities, "queue_deps", lambda _state: None)

    async def slow(_deps: Any, batch_id: str, position: int) -> str:
        await asyncio.sleep(0.5)
        return "started"

    monkeypatch.setattr(activities, "queue_file", slow)
    [step] = [
        a
        for a in activities.print_batch_activities(lambda: cast(Any, None))
        if a.__name__ == "print_batch_queue_file"
    ]
    env = ActivityEnvironment()
    beats: list[tuple[Any, ...]] = []
    env.on_heartbeat = lambda *details: beats.append(details)

    answer = await env.run(step, {"batch_id": "b1", "position": 0})

    assert answer == {"status": "started"}
    assert len(beats) >= 3, beats
