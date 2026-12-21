"""``Operation``: a generic command in the shape of spec 2026-10-01 §4.2 (#1053).

1. ``op.<kind>.check`` makes the route's refusals and writes nothing. A refusal answers
   the ``accepted`` Update and *fails* the execution, so a retry may start again.
2. ``op_insert`` writes the record, retried on its own so a refusal never follows it.
   A cancel waits it out and ends the record, which is never left ``running``.
3. ``op.<kind>.run`` is the effect, with the kind's attempts; then ``op_finish``, which a
   cancel waits out too. From the record on, every outcome completes the execution and
   is recorded. A kind with a prelude (#1060) runs ``op.<prelude>.run`` on the
   prelude's own queue first.

Every kind is ``done`` (§4.2 step 4), the Update answering once the effect ended, except
one whose kind ``answers_running``: it answers with the record once it is written (#2462).
A done kind answers with what ``op_finish`` will record as soon as the run returns, and
``op_finish`` runs after the answer (#7447): its own workflow task can be lost (#7288),
which held the caller about 10 s more.

A kind the build running the workflow task does not register is deferred, not attempted
(#4139): the task fails (`UnregisteredKindError`), which schedules nothing and fails no
attempt, and Temporal retries it, on the current build once a newer one is current.
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta
from typing import Any

from temporalio import workflow
from temporalio.common import (
    RetryPolicy,
    SearchAttributeKey,
    SearchAttributeUpdate,
    VersioningBehavior,
)
from temporalio.exceptions import (
    ActivityError,
    ApplicationError,
    TimeoutType,
    is_cancelled_exception,
)
from temporalio.exceptions import TimeoutError as TemporalTimeoutError

with workflow.unsafe.imports_passed_through():
    from scadbuddy.bambuddy.runs import PrintRunError
    from scadbuddy.operations.store import Operation
    from scadbuddy.workflows.handlers import handler_wait
    from scadbuddy.workflows.operation_models import (
        ANSWER_ON_RUN_PATCH,
        DEFER_CHECK_PATCH,
        DEFER_RUN_PATCH,
        FINISH_ACTIVITY,
        INSERT_ACTIVITY,
        OPERATION_WORKFLOW,
        PRELUDE_PATCH,
        REGISTERED_ACTIVITIES,
        RUN_TOTAL_PATCH,
        FinishOp,
        InsertOp,
        OperationAnswer,
        OperationInput,
        RunOp,
        check_activity,
        run_activity,
    )
    from scadbuddy.workflows.print_models import ACCEPTED_UPDATE, REFUSED
    from scadbuddy.workflows.problems import (
        OPERATION_CANCELLED,
        OPERATION_CHECK_TIMED_OUT,
        OPERATION_UNEXPECTED_DETAIL,
        operation_cancelled_running,
        operation_interrupted,
        operation_unexpected_running_detail,
        problem_of,
    )

#: §4.2 step 4: the check answers well inside the route's deadline; retries go on.
#: A slow check answers its own 504 at ``CHECK_BUDGET_SECONDS``, below this, so an attempt
#: that reaches it is the worker not completing the task at all (#2065).
CHECK_TIMEOUT = timedelta(seconds=8)
#: One 3MF upload (``DEFAULT_UPLOAD_TIMEOUT``, 180 s) and a margin; a kind may set its own.
#: The browser's ``operationFollowMs`` (frontend ``client.ts``) is reckoned from it: change
#: them together. The agent follows only for ``COMMAND_ANSWER_DEADLINE`` plus a margin, then
#: hands back the running operation.
RUN_TIMEOUT = timedelta(minutes=5)
#: The run heartbeats (`operation_activities.py`), so a timeout or cancel reaches it, and
#: a run on a worker that died is retired after this, not after ``RUN_TIMEOUT`` (review
#: #1063 second review 2).
RUN_HEARTBEAT = timedelta(seconds=30)
SHORT = timedelta(seconds=60)
READ_RETRY = RetryPolicy(
    maximum_attempts=3, initial_interval=timedelta(seconds=1), backoff_coefficient=2.0
)
RECORD_RETRY = RetryPolicy(
    maximum_attempts=0,
    initial_interval=timedelta(seconds=1),
    maximum_interval=timedelta(seconds=30),
    backoff_coefficient=2.0,
)

KIND = SearchAttributeKey.for_keyword("ScadbuddyKind")
SUBJECT = SearchAttributeKey.for_keyword("ScadbuddySubject")
STATUS = SearchAttributeKey.for_keyword("ScadbuddyStatus")


def heartbeat_timed_out(error: BaseException) -> bool:
    """Whether an activity's attempts ended on a heartbeat timeout (#4635)."""
    return (
        isinstance(error, ActivityError)
        and isinstance(error.cause, TemporalTimeoutError)
        and error.cause.type == TimeoutType.HEARTBEAT
    )


def outcome_of(op: Operation, finish: FinishOp, at: datetime) -> Operation:
    """The record ``op_finish`` writes for ``finish``, as the Update answers it before the
    write (#7447). Its ``finished_at`` is the workflow's time, not the row's."""
    return op.model_copy(
        update={
            "status": "failed" if finish.error is not None else "succeeded",
            "result": finish.result if finish.error is None else None,
            "error": finish.error,
            "finished_at": at,
        }
    )


class UnregisteredKindError(Exception):
    """A kind's activity this build does not register (#4139). Not an
    ``ApplicationError``, so raised from the workflow it fails the workflow task, not
    the workflow: nothing is scheduled and no attempt is spent. Temporal retries the
    task (after the first retry, once per workflow task timeout: the SDK lets a
    repeated failure time out rather than report it; an `Operation` starts with
    `commands.SHORT_TASK_TIMEOUT`, 3 s, #7288), and an AUTO_UPGRADE run's retry
    goes to the current build, which a newer build with the kind becomes as it starts."""


def defer_unregistered(activity_name: str, patch: str) -> None:
    """Fail this workflow task when its worker does not register ``activity_name``
    (#4139). A rolling update runs two builds at once: the API's new pods start an
    operation of a kind only they have while the old print build is still current, and
    that build would fail the kind's activities as unregistered, each failure an
    attempt spent (a run-once effect recorded ``failed`` with nothing done, a check's
    three answering 500). A worker built without `client.RegisteredActivities` (the
    ``Replayer``) defers nothing. ``patched``: a history from before the deferral
    replays as it ran, and the patch is never recorded, since its task always fails."""
    registered = workflow.extern_functions().get(REGISTERED_ACTIVITIES)
    if registered is None or activity_name in registered():
        return
    if workflow.patched(patch):
        raise UnregisteredKindError(
            f"this build does not register {activity_name!r}; retrying on the current build"
        )


@workflow.defn(name=OPERATION_WORKFLOW)
class OperationWorkflow:
    def __init__(self) -> None:
        self.done: Operation | None = None
        #: The record, once written, for a kind that answers while it runs (#2462).
        self.running: Operation | None = None
        #: What ``op_finish`` will record, once the effect ended (#7447).
        self.outcome: Operation | None = None
        self.refusal: PrintRunError | None = None
        self.updates = 0
        self.search_attributes = False

    @workflow.update(name=ACCEPTED_UPDATE)
    async def accepted(self) -> OperationAnswer:
        self.updates += 1
        repeated = self.updates > 1
        await handler_wait(
            lambda: (
                self.done is not None
                or self.outcome is not None
                or self.refusal is not None
                or self.running is not None
            )
        )
        return OperationAnswer(
            operation=self.done or self.outcome or self.running,
            refusal=self.refusal,
            repeated=repeated,
        )

    @workflow.run
    async def run(self, input: OperationInput) -> Operation:
        self.search_attributes = input.search_attributes
        self._upsert(
            KIND.value_set(f"operation.{input.kind}"),
            SUBJECT.value_set(input.subject),
            STATUS.value_set("accepting"),
        )
        defer_unregistered(check_activity(input.kind), DEFER_CHECK_PATCH)
        try:
            checked: dict[str, Any] = await workflow.execute_activity(
                check_activity(input.kind),
                input.request,
                result_type=dict,
                start_to_close_timeout=CHECK_TIMEOUT,
                retry_policy=READ_RETRY,
            )
        except (ActivityError, asyncio.CancelledError) as error:
            # Nothing was written: the execution fails, and a retry may start again. A
            # cancel answers the Update too, so it is never outlived by its execution.
            if is_cancelled_exception(error):
                self.refusal = OPERATION_CANCELLED
            elif isinstance(error, ActivityError) and isinstance(error.cause, TemporalTimeoutError):
                # No attempt answered in time (#2065): not a refusal the check made, and
                # not "unexpected" either. Nothing was written, so it may be sent again.
                # Any timeout type counts, schedule-to-start included: a check queued
                # with no worker to take it is the worker not answering in time too.
                self.refusal = OPERATION_CHECK_TIMED_OUT
            else:
                self.refusal = problem_of(error, unexpected=OPERATION_UNEXPECTED_DETAIL)
            self._upsert(STATUS.value_set("refused"))
            await workflow.wait_condition(workflow.all_handlers_finished)
            if is_cancelled_exception(error):
                raise
            raise ApplicationError(self.refusal.detail, type=REFUSED, non_retryable=True) from None
        inserting = workflow.start_activity(
            INSERT_ACTIVITY,
            InsertOp(input=input),
            result_type=Operation,
            start_to_close_timeout=SHORT,
            retry_policy=RECORD_RETRY,
        )
        try:
            op: Operation = await asyncio.shield(inserting)
            cancelled = False
        except asyncio.CancelledError:
            # The insert may commit after the cancel (review #1063 1): it is waited out,
            # never abandoned, so its row is ended below rather than left running.
            op = await inserting
            cancelled = True
        self._upsert(STATUS.value_set("running"))
        if input.answer_running and not cancelled:
            self.running = op
        finish = (
            # Nothing ran: the cancel came before the effect.
            FinishOp(operation_id=op.id, error=OPERATION_CANCELLED)
            if cancelled
            else await self._effect(input, op.id, checked)
        )
        if workflow.patched(ANSWER_ON_RUN_PATCH):
            self.outcome = outcome_of(op, finish, workflow.now())
        finishing = workflow.start_activity(
            FINISH_ACTIVITY,
            finish,
            result_type=Operation,
            start_to_close_timeout=SHORT,
            retry_policy=RECORD_RETRY,
        )
        try:
            done: Operation = await asyncio.shield(finishing)
        except asyncio.CancelledError:
            # The effect's outcome is recorded whatever comes (review #1063 third review
            # 1): a row left running would be called lost, and its result dropped.
            done = await finishing
        self.done = done
        self._upsert(STATUS.value_set(done.status))
        await workflow.wait_condition(workflow.all_handlers_finished)
        return done

    async def _effect(
        self, input: OperationInput, operation_id: str, checked: dict[str, Any]
    ) -> FinishOp:
        """The kind's prelude, if any, then its run; whatever happened is recorded, and
        the execution completes. A prelude that fails is the operation's failure, and
        the run never starts."""
        # Whose effect a cancel or failure may have left half done: the prelude's while it
        # runs, then the kind's own. A local, so replay is unchanged.
        where = input.where
        # Again here: a build without the kind may have become current since the check
        # (a rollback). Before the prelude, which must not run without its kind's run.
        defer_unregistered(run_activity(input.kind), DEFER_RUN_PATCH)
        try:
            prelude = input.prelude
            if prelude is not None and workflow.patched(PRELUDE_PATCH):
                where = prelude.where or input.where
                await workflow.execute_activity(
                    run_activity(prelude.kind),
                    RunOp(request=input.request, checked={}, author=input.author),
                    result_type=dict,
                    task_queue=prelude.task_queue,
                    start_to_close_timeout=RUN_TIMEOUT,
                    heartbeat_timeout=RUN_HEARTBEAT,
                    retry_policy=RetryPolicy(
                        maximum_attempts=prelude.run_attempts,
                        initial_interval=timedelta(seconds=1),
                        backoff_coefficient=2.0,
                    ),
                )
            where = input.where
            # Only a run started with a total bound asks for the patch, so the histories
            # of runs without one replay as they were recorded.
            run_total = (
                timedelta(seconds=input.run_total_s)
                if input.run_total_s and workflow.patched(RUN_TOTAL_PATCH)
                else None
            )
            result: dict[str, Any] = await workflow.execute_activity(
                run_activity(input.kind),
                RunOp(request=input.request, checked=checked, author=input.author),
                result_type=dict,
                start_to_close_timeout=(
                    timedelta(seconds=input.run_timeout_s) if input.run_timeout_s else RUN_TIMEOUT
                ),
                schedule_to_close_timeout=run_total,
                heartbeat_timeout=RUN_HEARTBEAT,
                retry_policy=RetryPolicy(
                    maximum_attempts=input.run_attempts,
                    initial_interval=timedelta(seconds=1),
                    backoff_coefficient=2.0,
                ),
            )
        except (ActivityError, ApplicationError, asyncio.CancelledError) as error:
            if is_cancelled_exception(error):
                # The effect may have reached Bambuddy before the cancel (review #1063 2).
                return FinishOp(operation_id=operation_id, error=operation_cancelled_running(where))
            if heartbeat_timed_out(error):
                # Not a failure of the run's code: its worker stopped, or Temporal did
                # not record its heartbeats in time (#4635). Retryable, not unexpected.
                return FinishOp(operation_id=operation_id, error=operation_interrupted(where))
            # A crash or timeout may come after Bambuddy took the write (review #1063
            # second review 1), so the unexpected failure says it may have been done.
            return FinishOp(
                operation_id=operation_id,
                error=problem_of(error, unexpected=operation_unexpected_running_detail(where)),
            )
        return FinishOp(operation_id=operation_id, result=result)

    def _upsert(self, *pairs: SearchAttributeUpdate[Any]) -> None:
        """§4.2's attributes: identifiers and states only, never content."""
        if self.search_attributes:
            workflow.upsert_search_attributes(list(pairs))


@workflow.defn(name=OPERATION_WORKFLOW, versioning_behavior=VersioningBehavior.AUTO_UPGRADE)
class VersionedOperationWorkflow(OperationWorkflow):
    """``Operation`` on the versioned ``library`` worker (#4090). AUTO_UPGRADE, as it is
    on ``scadbuddy-print`` (`client.print_deployment`, #2066), although a command is
    short. A Kubernetes rollout stops each old replica within its termination grace
    (30 s), and a library kind runs for up to its ``run_timeout`` (minutes: a pin's
    clone, a copy, a font install): Pinned, a run whose attempt the old build's last
    replica was holding would retry on a version nothing polls any more, and its record
    would stay ``running`` until someone moved it by hand. AUTO_UPGRADE moves it to the
    current build at its next task, which replays it; the committed histories
    (``tests/test_operation_replay.py``) hold that, as they do for the print worker's.
    Its own class because an unversioned worker cannot complete a workflow that
    declares a behavior (the API's in-process ``bambuddy`` worker)."""

    @workflow.run
    async def run(self, input: OperationInput) -> Operation:
        return await super().run(input)
