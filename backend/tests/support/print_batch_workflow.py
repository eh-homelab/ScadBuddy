"""A stand-in for core's workflow ``PrintBatch`` (#9479, Go's
``tools/go/core/internal/printbatch``), so the API tests run Queue all with no Go process.

It makes the same calls in the same order, with the same retry rules: the plan, each
file's step on its own (``FILE_ATTEMPTS`` tries; a step that fails each time is left), then
the finish. The api tests register it on the app's in-process ``library`` worker
(``print_batch_double``), whose deployment needs a versioning behavior.
"""

from __future__ import annotations

from datetime import timedelta
from typing import Any

from temporalio import workflow
from temporalio.common import RetryPolicy, VersioningBehavior
from temporalio.exceptions import ActivityError

with workflow.unsafe.imports_passed_through():
    from scadbuddy.batches.queue import (
        FILE_ACTIVITY,
        FINISH_ACTIVITY,
        INVALID_INPUT,
        PLAN_ACTIVITY,
        PRINT_BATCH_WORKFLOW,
    )

#: Go's ``printbatch.FileAttempts``.
FILE_ATTEMPTS = 3
#: Go's ``printbatch.FileHeartbeat``.
FILE_HEARTBEAT_S = 30


@workflow.defn(name=PRINT_BATCH_WORKFLOW, versioning_behavior=VersioningBehavior.AUTO_UPGRADE)
class PrintBatchDouble:
    @workflow.run
    async def run(self, raw: dict[str, Any]) -> None:
        batch_id, queue = raw["batch_id"], raw["library_queue"]
        short = RetryPolicy(
            maximum_interval=timedelta(seconds=1), non_retryable_error_types=[INVALID_INPUT]
        )
        plan = await workflow.execute_activity(
            PLAN_ACTIVITY,
            {"batch_id": batch_id},
            task_queue=queue,
            start_to_close_timeout=timedelta(minutes=1),
            retry_policy=short,
            result_type=dict,
        )
        for position in plan["positions"]:
            try:
                await workflow.execute_activity(
                    FILE_ACTIVITY,
                    {"batch_id": batch_id, "position": position},
                    task_queue=queue,
                    start_to_close_timeout=timedelta(minutes=10),
                    heartbeat_timeout=timedelta(seconds=FILE_HEARTBEAT_S),
                    retry_policy=RetryPolicy(
                        maximum_attempts=FILE_ATTEMPTS,
                        maximum_interval=timedelta(seconds=1),
                        non_retryable_error_types=[INVALID_INPUT],
                    ),
                )
            except ActivityError:
                workflow.logger.warning("batch %s file %s: its step failed", batch_id, position)
        await workflow.execute_activity(
            FINISH_ACTIVITY,
            {"batch_id": batch_id},
            task_queue=queue,
            start_to_close_timeout=timedelta(minutes=1),
            retry_policy=short,
        )
