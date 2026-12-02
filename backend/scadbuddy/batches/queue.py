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
from temporalio.service import RPCError

PRINT_BATCH_WORKFLOW: Final = "PrintBatch"
PLAN_ACTIVITY: Final = "print_batch_plan"
FILE_ACTIVITY: Final = "print_batch_queue_file"
FINISH_ACTIVITY: Final = "print_batch_finish"
#: An activity's failure type for an input no retry mends; Go's ``printbatch.InvalidInput``.
INVALID_INPUT: Final = "invalid_input"
#: How long a start or a describe may take before Temporal counts as out of reach.
CALL_TIMEOUT_S: Final = 10.0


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


async def queueing(client: Client, batch_id: str) -> bool:
    """Whether the batch's Queue all runs. False when it never ran, or Temporal does not
    answer: then nothing goes on sending its files either."""
    try:
        async with asyncio.timeout(CALL_TIMEOUT_S):
            described = await client.get_workflow_handle(queue_workflow_id(batch_id)).describe()
    except (RPCError, RuntimeError, TimeoutError, ConnectionError):
        return False
    return described.status == WorkflowExecutionStatus.RUNNING
