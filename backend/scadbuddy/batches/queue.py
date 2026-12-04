"""A batch print's Queue all as scadbuddy-core's workflow ``PrintBatch`` (#9479).

The workflow is Go's (``tools/go/core/internal/printbatch``). The API starts it as
``print-batch-<batch id>`` on core's library-run queue, and its steps are this process's
activities on the library queue (``api/print_batch_activities.py``). A start while a run
of the batch is open joins that run; a start after it closed runs it again.
"""

from __future__ import annotations

import asyncio
from typing import Final

from temporalio.client import Client, WorkflowExecutionStatus
from temporalio.common import WorkflowIDConflictPolicy, WorkflowIDReusePolicy
from temporalio.service import RPCError, RPCStatusCode

PRINT_BATCH_WORKFLOW: Final = "PrintBatch"
PLAN_ACTIVITY: Final = "print_batch_plan"
FILE_ACTIVITY: Final = "print_batch_queue_file"
FINISH_ACTIVITY: Final = "print_batch_finish"
#: An activity's failure type for an input no retry mends; Go's ``printbatch.InvalidInput``.
INVALID_INPUT: Final = "invalid_input"
#: How long a start may take before Temporal counts as out of reach.
CALL_TIMEOUT_S: Final = 10.0
#: How long a describe may take before Temporal counts as out of reach. The dialog reads
#: the batch every second while it follows a Queue all, so a hung Temporal holds each read
#: for this long only (#9573).
READ_TIMEOUT_S: Final = 2.0
#: The pause before a failed describe is tried again, within ``READ_TIMEOUT_S``.
READ_RETRY_S: Final = 0.2
#: The describe refusals a retry can mend (gRPC's transient codes). Any other refusal
#: answers "cannot tell" at once (#9737).
TRANSIENT_CODES: Final = frozenset(
    {
        RPCStatusCode.UNAVAILABLE,
        RPCStatusCode.DEADLINE_EXCEEDED,
        RPCStatusCode.RESOURCE_EXHAUSTED,
        RPCStatusCode.ABORTED,
    }
)


def queue_workflow_id(batch_id: str) -> str:
    return f"print-batch-{batch_id}"


async def start_queue(client: Client, batch_id: str, *, queue: str, library_queue: str) -> None:
    """Start the batch's Queue all, or join the run of it that is open. Raises what the
    client raises when Temporal does not answer."""
    async with asyncio.timeout(CALL_TIMEOUT_S):
        await client.start_workflow(
            PRINT_BATCH_WORKFLOW,
            {"batch_id": batch_id, "library_queue": library_queue},
            id=queue_workflow_id(batch_id),
            task_queue=queue,
            id_conflict_policy=WorkflowIDConflictPolicy.USE_EXISTING,
            id_reuse_policy=WorkflowIDReusePolicy.ALLOW_DUPLICATE,
        )


async def queue_state(client: Client, batch_id: str) -> bool | None:
    """True while the batch's Queue all runs, False when it never ran or has ended, and
    None when Temporal does not answer within ``READ_TIMEOUT_S``: then it may still run
    (#9573), or when it refuses the describe with a code not in ``TRANSIENT_CODES``. A
    describe that fails otherwise is tried again within that bound."""
    handle = client.get_workflow_handle(queue_workflow_id(batch_id))
    try:
        async with asyncio.timeout(READ_TIMEOUT_S):
            while True:
                try:
                    described = await handle.describe()
                    return described.status == WorkflowExecutionStatus.RUNNING
                except RPCError as error:
                    if error.status == RPCStatusCode.NOT_FOUND:
                        return False
                    if error.status not in TRANSIENT_CODES:
                        return None
                except (RuntimeError, ConnectionError):
                    pass
                await asyncio.sleep(READ_RETRY_S)
    except TimeoutError:
        return None


def queueing(state: bool | None) -> bool:
    """What a batch read answers as ``queueing``: true while the Queue all runs, and while
    Temporal cannot tell, so the dialog goes on following it and keeps Close (#9573)."""
    return state is not False
