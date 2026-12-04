"""Queue all's steps as Temporal activities on the ``library`` queue (#9479).

Core's workflow ``PrintBatch`` (``tools/go/core/internal/printbatch``) runs them: the plan
(``print_batch_plan``), each file's step (``print_batch_queue_file``) and the finish
(``print_batch_finish``). The API process serves them, because only it holds the database
secret (#5295) and a library run's start needs the run record, the file's filament slots
and its accepted fixes' checks. Each takes one JSON object, checked in its body, so a bad
input is a non-retryable ``invalid_input``, never a decode failure Temporal retries.
"""

from __future__ import annotations

from collections.abc import Callable
from typing import Any

from temporalio import activity
from temporalio.exceptions import ApplicationError

from scadbuddy.activity.component import ACTIVITY
from scadbuddy.analyzers.component import DECISIONS
from scadbuddy.api.accepted_fixes import Fixes
from scadbuddy.api.deps import AppState, downloads_of
from scadbuddy.api.print_batches import QueueDeps, finish_queue, plan_queue, queue_file
from scadbuddy.batches.component import PRINT_BATCHES
from scadbuddy.batches.queue import (
    FILE_ACTIVITY,
    FINISH_ACTIVITY,
    INVALID_INPUT,
    PLAN_ACTIVITY,
)
from scadbuddy.core.heartbeat import heartbeating
from scadbuddy.filament.component import FILAMENT
from scadbuddy.print_library.component import PRINT_LIBRARY
from scadbuddy.printers.component import PRINTERS
from scadbuddy.render.read_budget import budget_of

#: How often a file's step heartbeats while it works. It must stay well under Go's
#: ``printbatch.FileHeartbeat``, the step's heartbeat timeout (#9573).
FILE_HEARTBEAT_S = 10.0


def queue_deps(state: AppState) -> QueueDeps:
    """The steps' services, as the routes' dependencies give them."""
    components = state.components
    library = components.get(PRINT_LIBRARY)
    return QueueDeps(
        batches=components.get(PRINT_BATCHES),
        runs=state.print_runs,
        activity=components.get(ACTIVITY),
        store=state.settings_store,
        paths=state.paths,
        budget=budget_of(state.settings),
        downloads=downloads_of(state),
        library=library,
        fixes=Fixes(
            outputs=state.outputs,
            uploads=state.uploads,
            catalogue=state.catalogue,
            store=state.settings_store,
            decisions=components.get(DECISIONS),
            paths=state.paths,
            state=state,
            library=library,
            printers=components.get(PRINTERS),
            filament=components.get(FILAMENT),
        ),
        uploads=state.uploads,
        printers=components.get(PRINTERS),
    )


def _batch_id(raw: Any) -> str:
    batch_id = raw.get("batch_id") if isinstance(raw, dict) else None
    if not isinstance(batch_id, str) or not batch_id:
        raise ApplicationError(
            "the input names no batch_id", type=INVALID_INPUT, non_retryable=True
        )
    return batch_id


def _position(raw: dict[str, Any]) -> int:
    position = raw.get("position")
    if isinstance(position, bool) or not isinstance(position, int) or position < 0:
        raise ApplicationError(
            "the input names no position", type=INVALID_INPUT, non_retryable=True
        )
    return position


def print_batch_activities(state: Callable[[], AppState]) -> list[Callable[..., Any]]:
    """Queue all's activities (plan, each file's step, finish) over the app state
    ``state`` gives when each runs."""

    # Each checks its input before it reads the state.

    @activity.defn(name=PLAN_ACTIVITY)
    async def print_batch_plan(raw: Any) -> dict[str, Any]:
        batch_id = _batch_id(raw)
        return {"positions": await plan_queue(queue_deps(state()), batch_id)}

    @activity.defn(name=FILE_ACTIVITY)
    async def print_batch_queue_file(raw: Any) -> dict[str, Any]:
        batch_id, position = _batch_id(raw), _position(raw)
        # Heartbeats from a task beside the step, so a library run's start that waits on
        # its PrintRun's answer still tells Temporal the step is alive.
        work = queue_file(queue_deps(state()), batch_id, position)
        return {"status": await heartbeating(work, FILE_HEARTBEAT_S)}

    @activity.defn(name=FINISH_ACTIVITY)
    async def print_batch_finish(raw: Any) -> dict[str, Any]:
        batch_id = _batch_id(raw)
        return {"queued": await finish_queue(queue_deps(state()), batch_id)}

    return [print_batch_plan, print_batch_queue_file, print_batch_finish]
