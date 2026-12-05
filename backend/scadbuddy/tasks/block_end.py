"""A flow task tied to a print block ends when the block ends (#9889, spec
2026-12-05-queue-blocked-flows-design.md "Closing a task when its block ends").

The API hears each ``print.unblocked`` (`listen_for_block_ends`) and ends the open tasks tied
to that block (`end_block_tasks`): it marks each task ``ended`` with the text its card shows,
then resolves the task's parked call with the error `BLOCK_ENDED_ERROR`, which the run's
`prompt` raises as `BlockEnded`. The mark comes first: once the call is resolved the script
may end its run, and the run's end cancels every task still open. A NOTIFY is lost while the
API is down, so the listener's start also finishes every task whose block has ended
(`sweep_block_tasks`), an `ended` one whose run still runs included: its call may not have
been resolved. So does each `BusResync` (the bus lost events), and the housekeeping
sweep `BLOCK_TASKS_SWEEP` every prune interval (`workflows/housekeeping.py`), which also
resolves the calls an earlier end could not.

Every step may run again: only an open task is marked, the Update carries one id per call,
and a call already resolved is left as it is. What resolved it first (an answer, a timeout,
the run's end) marks the task its own way over `ended` (`TaskStore.mark_answered`,
`close_or_current`).
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
from collections.abc import Callable, Coroutine
from functools import partial
from typing import Any

from psycopg import OperationalError
from temporal_agent_harness.harness.agent_client import AgentClient, CallbackResultError
from temporalio.client import Client
from temporalio.service import RPCError, RPCStatusCode

from scadbuddy.bambuddy.runs import PrintRunStore
from scadbuddy.core.events import BusResync, Event, EventBus, PrintUnblocked
from scadbuddy.printers.lan_models import Block
from scadbuddy.tasks.models import BLOCK_ENDED_ERROR
from scadbuddy.tasks.store import TaskStore

logger = logging.getLogger(__name__)

#: What an ended task's card says.
PLATE_SAID_CLEAR = "The plate was said clear"
PRINT_STOPPED = "The print was stopped"
NO_LONGER_BLOCKED = "The print is no longer blocked"
#: Tries of one transient failure (a Temporal or database call), and the first wait between
#: them, which doubles.
ATTEMPTS = 6
FIRST_WAIT_S = 0.5


class _NotParkedError(Exception):
    """The run has not parked the call yet: it opened the task and is about to wait."""


#: The failures a retry can pass: Temporal's (`RPCError`, a callback refusal) and a lost
#: database connection. Any other error is raised at once.
TRANSIENT: tuple[type[BaseException], ...] = (
    RPCError,
    CallbackResultError,
    _NotParkedError,
    OperationalError,
)


def ended_text(block: Block | None) -> str:
    """What the card of a task tied to ``block`` says once the block ended (``None``: the
    run or the block is gone)."""
    if block is not None and block.how == "answered" and block.reason == "plate_clear":
        return PLATE_SAID_CLEAR
    if block is not None and block.how == "stopped":
        return PRINT_STOPPED
    return NO_LONGER_BLOCKED


async def _retried[T](what: str, call: Callable[[], Coroutine[Any, Any, T]]) -> T:
    """``call``, tried again on a `TRANSIENT` failure up to `ATTEMPTS` times in all."""
    wait = FIRST_WAIT_S
    for attempt in range(1, ATTEMPTS + 1):
        try:
            return await call()
        except TRANSIENT:
            if attempt == ATTEMPTS:
                raise
            logger.warning("%s failed; trying again", what, exc_info=True)
            await asyncio.sleep(wait)
            wait *= 2
    raise AssertionError("unreachable")


async def _end_call(client: Client, workflow_id: str, call_id: str) -> None:
    """Resolve the parked call ``call_id`` with `BLOCK_ENDED_ERROR`. A call already
    resolved, and a run whose execution is over, are left as they are. A call the run has
    not parked yet (it opened the task and is about to wait) is tried again."""

    async def send() -> None:
        try:
            await AgentClient(client, workflow_id).provide_callback_result(
                call_id, error=BLOCK_ENDED_ERROR, update_id=f"block-ended-{call_id}"
            )
        except CallbackResultError as err:
            if err.error_type == "UnknownCallback":
                raise _NotParkedError(call_id) from err
            if err.error_type != "CallbackAlreadyResolved":
                raise
        except RPCError as err:
            if err.status != RPCStatusCode.NOT_FOUND:
                raise

    await _retried(f"ending the call {call_id}", send)


async def end_block_tasks(
    client: Client, store: TaskStore, block_id: str, block: Block | None
) -> int:
    """End each task tied to ``block_id`` that its end has to finish (`TaskStore.block_tasks`),
    whose record is ``block`` (``None``: gone): an open one is marked `ended` with
    `ended_text`, then its call is resolved. Returns how many it marked. A call that could not
    be resolved is left to the next sweep."""
    text = ended_text(block)
    found = await _retried(
        f"reading the tasks of block {block_id}",
        lambda: asyncio.to_thread(store.block_tasks, block_id),
    )
    marked = 0
    for task_id, workflow_id, state in found:
        if state == "open":
            held = await _retried(
                f"marking the task {task_id} ended",
                partial(asyncio.to_thread, store.mark_ended, task_id, text),
            )
            if held is None or held.state != "ended":
                continue  # answered, closed or gone meanwhile
            marked += 1
        try:
            await _end_call(client, workflow_id, task_id)
        except Exception:
            logger.exception("could not end the call of task %s", task_id)
    return marked


async def sweep_block_tasks(client: Client, store: TaskStore, runs: PrintRunStore) -> int:
    """Finish the tasks whose block has ended, or whose run or block is gone: the
    ``print.unblocked`` events the API missed, and the calls an earlier end could not
    resolve. Returns how many it marked."""
    marked = 0
    ends = await _retried(
        "reading the blocks to end", partial(asyncio.to_thread, store.blocks_to_end)
    )
    for block_id in ends:
        block = await _block(runs, block_id.rpartition(":")[0], block_id)
        if block is not None and block.ended_at is None:
            continue
        marked += await end_block_tasks(client, store, block_id, block)
    return marked


async def _block(runs: PrintRunStore, run_id: str, block_id: str) -> Block | None:
    """The run's record of ``block_id``, read with retries."""
    return await _retried(f"reading the block {block_id}", partial(runs.block, run_id, block_id))


def listen_for_block_ends(
    events: EventBus, client: Client, store: TaskStore, runs: PrintRunStore
) -> Callable[[], Coroutine[Any, Any, None]]:
    """End the tasks of each block whose ``print.unblocked`` is heard, off the listener's
    thread, after one sweep, and sweep again on each ``bus.resync``. Returns the remover,
    which stops hearing events and waits for the work in flight."""
    loop = asyncio.get_running_loop()
    pending: set[asyncio.Task[None]] = set()
    stopped = False

    async def sweep() -> None:
        try:
            await sweep_block_tasks(client, store, runs)
        except Exception:
            logger.exception("could not sweep the tasks of ended print blocks")

    async def run(event: PrintUnblocked) -> None:
        try:
            block = await _block(runs, event.run_id, event.block_id)
            await end_block_tasks(client, store, event.block_id, block)
        except Exception:
            logger.exception("could not end the tasks of a print block", extra={"event": event.id})

    def schedule(work: Coroutine[Any, Any, None]) -> None:
        if stopped:
            work.close()
            return
        task = loop.create_task(work)
        pending.add(task)
        task.add_done_callback(pending.discard)

    def on_event(event: Event) -> None:
        if isinstance(event, PrintUnblocked):
            with contextlib.suppress(RuntimeError):
                loop.call_soon_threadsafe(lambda: schedule(run(event)))
        elif isinstance(event, BusResync):
            # Events were lost: a block's end among them is found by its record.
            with contextlib.suppress(RuntimeError):
                loop.call_soon_threadsafe(lambda: schedule(sweep()))

    remove_listener = events.add_listener(on_event)
    schedule(sweep())

    async def remove() -> None:
        nonlocal stopped
        stopped = True
        remove_listener()
        while pending:
            await asyncio.wait(set(pending))

    return remove
