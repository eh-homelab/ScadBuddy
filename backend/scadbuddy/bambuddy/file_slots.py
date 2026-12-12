"""How many of a process's activities hold a print's 3MF at a time (#10237).

A print's plan and a preview slice each read the whole file, lay it out and upload the
copy, so each holds the file as found, its repaired file and its laid-out copy while it
runs. The layout itself runs one at a time in a child process
(`bambuddy/layout_child.py`); `holding_a_file` bounds the activities that wait for it
with a file in hand. That wait has no limit of its own (#10276): each waiting activity
heartbeats and has `LAYOUT_ACTIVITY_TIMEOUT`. A worker's other activities (a LAN run's
wait for its printer, a
read of the trays) hold no file and take no slot here, which is why the bound is not the
worker's ``max_concurrent_activities``: a run that waits for its printer holds an
activity slot for as long as it waits, so a small number there would stop new prints
behind the waiting ones.
"""

from __future__ import annotations

import asyncio
import contextlib
from collections.abc import AsyncIterator
from datetime import timedelta

from temporalio import activity

#: The activities that hold a file at a time, in one process. Measured on 2026-12-10
#: (`layout_child.py`'s docstring has the file and the method): the print worker's
#: process stays at 227 MiB and one layout's child peaks at 402 MiB, which leaves about
#: 390 MiB of the worker's 1Gi. An activity holds at most three copies of its file
#: outside the child (30 MiB for the measured 10 MiB file), so this many hold 240 MiB.
FILE_SLOTS = 8
#: How long an activity that lays a file out may take: the layout's own clock limit
#: (`layout_child.CHILD_WALL_S`) and the read, the repair and the upload around it. A
#: preview slice's run (`bambuddy/operations.py`) and a print's plan
#: (`workflows/printing.py` `PLAN_TIMEOUT`) take it, and both heartbeat;
#: `tests/bambuddy/test_layout_child.py`
#: `test_an_activity_that_lays_out_has_more_than_the_layouts_time` checks each against it.
LAYOUT_ACTIVITY_TIMEOUT = timedelta(minutes=20)
#: How often a wait for a slot looks again, and heartbeats inside an activity.
WAIT_POLL_S = 0.5


class LoopGate:
    """A semaphore of ``slots`` for each event loop that asks: a worker has one loop, and
    each test's loop gets a gate of its own."""

    def __init__(self, slots: int) -> None:
        if slots < 1:
            raise ValueError(f"a gate has at least one slot, not {slots}")
        self.slots = slots
        self._gates: dict[asyncio.AbstractEventLoop, asyncio.Semaphore] = {}

    def semaphore(self) -> asyncio.Semaphore:
        loop = asyncio.get_running_loop()
        gate = self._gates.get(loop)
        if gate is None:
            self._gates = {each: kept for each, kept in self._gates.items() if not each.is_closed()}
            gate = self._gates[loop] = asyncio.Semaphore(self.slots)
        return gate


_FILES = LoopGate(FILE_SLOTS)


@contextlib.asynccontextmanager
async def holding_a_file() -> AsyncIterator[None]:
    """One of the process's `FILE_SLOTS`, for an activity that reads a print's 3MF.
    The wait for a slot heartbeats inside an activity, so a full process is not taken
    for a dead one."""
    gate = _FILES.semaphore()
    # Polled, not awaited: a free semaphore is taken with no suspension, so a cancel
    # can never arrive between the slot being taken and this function holding it.
    while gate.locked():
        if activity.in_activity():
            activity.heartbeat()
        await asyncio.sleep(WAIT_POLL_S)
    await gate.acquire()
    try:
        yield
    finally:
        gate.release()
