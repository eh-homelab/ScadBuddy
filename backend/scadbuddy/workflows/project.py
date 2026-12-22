"""ProjectWorkflow: one run of a flow (spec 2026-10-01 §7.2, plan
2026-10-09-durable-phase-6-flows.md Task B3). A model-free temporal-agent-harness agent
in the shape of the harness's agent_dag `DagBuilderAgent.execute`: its one handler runs
the script through the Code Mode tool over ScadBuddy's host functions.

It registers no Update, Query or Signal of its own: answers, approvals and status are the
harness's (`provide_callback_result`, `tool_approval`, `agent_status`), and `close` ends
it. AUTO_UPGRADE on the versioned ``scadbuddy-projects`` worker (#4146; never pinned,
Ruling 13: a flow may run for weeks): an open run moves to each new build at its next
task and replays there, so a change must replay
`tests/fixtures/project_workflow_histories/`, or go behind `workflow.patched()`.
"""

import asyncio
from datetime import timedelta
from typing import Any, Literal

from pydantic import BaseModel
from temporalio import workflow
from temporalio.common import SearchAttributeKey, SearchAttributeUpdate
from temporalio.contrib.workflow_streams import WorkflowStream
from temporalio.exceptions import ApplicationError

with workflow.unsafe.imports_passed_through():
    from temporal_agent_harness.harness import agent
    from temporal_agent_harness.harness.agent_protocol import (
        AgentConfig,
        MidTurn,
        TextReply,
        ToolApprovalPolicy,
    )
    from temporal_agent_harness.harness.agent_workflow import AgentWorkflowRunner
    from temporal_agent_harness.harness.code_mode.driver import load_stepper

    from scadbuddy.flows.models import RESULT_MAX
    from scadbuddy.workflows.flow_activities import FLOW_CLOSE, FLOW_RECORD
    from scadbuddy.workflows.flow_models import FlowRecord, ProjectionWrite, result_value
    from scadbuddy.workflows.flow_routes import RouteAuthor, route_author_of
    from scadbuddy.workflows.flow_steps import project
    from scadbuddy.workflows.flow_tools import run_flow_tool
    from scadbuddy.workflows.registered import REGISTERED_HOST_FUNCTIONS

PROJECT_WORKFLOW = "ProjectWorkflow"
KIND = SearchAttributeKey.for_keyword("ScadbuddyKind")
SUBJECT = SearchAttributeKey.for_keyword("ScadbuddySubject")
STATUS = SearchAttributeKey.for_keyword("ScadbuddyStatus")
_ACTIVITY = timedelta(seconds=8)
#: The waits before a run runs its script again after the sandbox's watchdog stopped it
#: before any host call recorded a step (#10346): one entry per new try.
FIRST_STEP_RETRIES = (timedelta(seconds=2), timedelta(seconds=10))
#: Gates those new tries, so a run recorded before them replays unchanged.
FIRST_STEP_RETRY_PATCH = "flow-first-step-retry-10346"
#: Gates the end of `execute`'s wait for the host functions on a workflow cancel
#: (#7377), so a run recorded before it replays unchanged.
HOST_WAIT_CANCEL_PATCH = "flow-host-wait-cancel-7377"


class RunFlow(BaseModel):
    """A flow script to run once, with its inputs (#2483). They are in the run's history
    (sealed, as every payload of the run is), so a Reset replays the same values."""

    script: str
    #: The flow's inputs schema, which types `inputs()`; None for a flow with none.
    inputs_schema: dict[str, Any] | None = None
    #: The run's inputs, checked against the schema and its defaults filled in.
    inputs: dict[str, Any] | None = None
    #: The event a trigger fired this run on, as the fire recorded it (#2666): what
    #: `trigger()` returns. Data only; None for a run started by hand or on a schedule.
    event: dict[str, Any] | None = None


class FlowStart(BaseModel):
    """Who and what this run is; fixed for the execution."""

    run_id: str
    definition_id: str
    version: int
    name: str
    started_by: dict[str, Any]
    #: Seconds an outward call waits for a decision; 0 is never.
    approval_timeout_s: int = 0
    #: Where the agent serves the tools `tool(...)` calls.
    tools_queue: str = "agent-tools"
    #: Seconds a turn tool's call waits for a worker on one agent replica's own queue
    #: before it fails as that replica gone (#2937). Tests shorten it.
    host_queue_start_s: int = 60
    #: The same wait for a call a person already approved: longer, since failing it asks
    #: them to approve it again (#3420). Tests shorten it.
    approved_queue_start_s: int = 600
    #: The heartbeat timeout of the run's calls to the agent, which beats every 10 s
    #: (`flow_tools._agent_heartbeat`, #4199). Tests shorten it.
    agent_heartbeat_s: int = 30
    #: The agent's tools and their tiers as the agent resolved them when the run started
    #: (#2704, `flows/agent_tools.py`); each call asks the agent again, whose answer only
    #: raises them. A run from before #2704 took them from a file and asks nothing.
    tool_tiers: dict[str, str] = {}
    search_attributes: bool = False
    #: The commit of the version it runs, in `data/flows` (#2503); "" from a run started
    #: before flows were in git, so recorded histories decode unchanged.
    commit: str = ""
    #: The host functions the starting API's build offers (#4146), what its type check
    #: passed the script against; empty from an API from before, which checks nothing.
    host_functions: list[str] = []
    #: The run's token (#4975 phase 5, `auth/run_tokens.py`), which its host calls send so
    #: that the projects worker's credential may name `started_by` as their author; ""
    #: from an API from before, whose runs' calls name no author, as they never did.
    run_token: str = ""


class UnregisteredHostFunctionError(Exception):
    """A host function the run's start names that this build does not have (#4146).
    The API's new pods start runs while the old build is still current, in a rolling
    update; run there, the script would fail on the name as a script error. Raised so
    that it fails the workflow task, not the run (`offers_host_functions`): Temporal
    retries the task (at once, then once per workflow task timeout, 10 s), and an
    AUTO_UPGRADE run's retry goes to the current build, which a newer build with the
    function becomes as it starts."""


def offers_host_functions(start: FlowStart) -> bool:
    """True when this run's worker offers every host function its start names; raises
    `UnregisteredHostFunctionError` otherwise. A worker that does not say (the
    ``Replayer``) and a start from before #4146 (none named) check nothing."""
    registered = workflow.extern_functions().get(REGISTERED_HOST_FUNCTIONS)
    if registered is None or not start.host_functions:
        return True
    missing = sorted(set(start.host_functions) - registered())
    if missing:
        raise UnregisteredHostFunctionError(
            f"this build lacks the host functions {missing}; retrying on the current build"
        )
    return True


@agent.defn(name=PROJECT_WORKFLOW)
class ProjectWorkflow:
    @agent.init
    def __init__(self, config: AgentConfig, data: FlowStart) -> None:
        self._start = data
        self._executed = False
        self._seq = 0
        self._started: set[str] = set()
        self._event: dict[str, Any] | None = None
        self._inputs: dict[str, Any] | None = None
        self._runner = AgentWorkflowRunner(
            config,
            stream=WorkflowStream(),
            approval_policy_default=ToolApprovalPolicy.allow_inherently_safe(),
        )
        self._flow = run_flow_tool()

    @property
    def run_id(self) -> str:
        """The flow run's id (not Temporal's run id)."""
        return self._start.run_id

    @property
    def runner(self) -> AgentWorkflowRunner:
        """The run's harness runner, through which its host functions call their tools."""
        return self._runner

    @property
    def trigger_event(self) -> dict[str, Any] | None:
        """What `trigger()` returns: the event the run's message carries."""
        return self._event

    @property
    def inputs(self) -> dict[str, Any] | None:
        """What `inputs()` validates: the run's inputs, from its message."""
        return self._inputs

    def next_seq(self) -> int:
        """The next host call's step number, from 1."""
        self._seq += 1
        return self._seq

    @property
    def approval_timeout_s(self) -> int:
        """Seconds a gated call waits for a decision before it is denied; 0 is never."""
        return self._start.approval_timeout_s

    @property
    def tools_queue(self) -> str:
        return self._start.tools_queue

    @property
    def host_queue_start_s(self) -> int:
        return self._start.host_queue_start_s

    @property
    def approved_queue_start_s(self) -> int:
        return self._start.approved_queue_start_s

    @property
    def agent_heartbeat_s(self) -> int:
        return self._start.agent_heartbeat_s

    def tool_tier(self, name: str) -> str | None:
        return self._start.tool_tiers.get(name)

    @property
    def route_author(self) -> RouteAuthor | None:
        """Who the run's host calls are authored as (#4975 phase 5): its starter, with
        the run's token; None for a run started before the token, or by nobody named."""
        return route_author_of(self._start.started_by, self._start.run_token)

    def mark_started(self, call_id: str) -> None:
        """A gated call was approved and its body runs: its timer is over."""
        self._started.add(call_id)

    def started(self, call_id: str) -> bool:
        return call_id in self._started

    @agent.accepts(mid_turn=MidTurn.REJECT)
    async def execute(self, message: RunFlow) -> TextReply:
        """Run the flow's script, no model in the loop, then close the run."""
        if self._executed:
            # One script per run (Ruling 3): a second `execute` under another update id.
            raise ApplicationError(
                "this run has a script already", type="AlreadyExecuted", non_retryable=True
            )
        self._executed = True
        self._event = message.event
        self._inputs = message.inputs
        if message.inputs_schema is not None:
            self._flow = run_flow_tool(message.inputs_schema)
        info = workflow.info()
        start = self._start
        await workflow.execute_activity(
            FLOW_RECORD,
            FlowRecord(
                run_id=start.run_id,
                definition_id=start.definition_id,
                version=start.version,
                name=start.name,
                workflow_id=info.workflow_id,
                workflow_run_id=info.run_id,
                started_by=start.started_by,
                approval_timeout_s=start.approval_timeout_s,
                commit=start.commit,
                inputs=message.inputs if message.inputs_schema is not None else None,
            ),
            start_to_close_timeout=_ACTIVITY,
        )
        # A build without a host function the start names defers here, before the script
        # (#4146), by failing the workflow task, never the run. Not earlier: the first
        # task carries the start's `execute` Update, which a failed task loses (measured,
        # tests/flows/test_projects_versioning.py), and the run would wait for a script
        # for ever. Not by raising here either: this handler runs in the harness's own
        # task, which turns any Exception into the message's error. The SDK checks a
        # condition in its event loop, outside every task, so one that raises fails the
        # activation. The wait adds no command.
        #
        # A workflow cancel goes to the run's own task (the harness's turn loop), never to
        # this one, and ends the run cancelled. Behind `HOST_WAIT_CANCEL_PATCH` the wait
        # also ends on that cancel without asking for the host functions, so a build
        # without one takes the cancel, and this task raises `CancelledError` before the
        # script starts. Without the patch only a build with the function takes the
        # cancel. Tests: `tests/flows/test_flow_cancel.py`.
        if workflow.patched(HOST_WAIT_CANCEL_PATCH):
            await workflow.wait_condition(
                lambda: workflow.cancellation_reason() is not None or offers_host_functions(start)
            )
            if workflow.cancellation_reason() is not None:
                raise asyncio.CancelledError
        else:
            await workflow.wait_condition(lambda: offers_host_functions(start))
        self._upsert("running")
        output = await self._run_script(message.script)
        status: Literal["succeeded", "failed"] = (
            "failed" if output.startswith("Script error") else "succeeded"
        )
        await project(
            ProjectionWrite(
                run_id=start.run_id,
                workflow_run_id=workflow.info().run_id,
                status=status,
                result=output,
                # Read here, from the text the harness returns (#8774 ruling T8-1). Only
                # the write's input changes, so a recorded run replays unchanged.
                result_value=result_value(output) if status == "succeeded" else None,
            )
        )
        self._upsert(status)
        await workflow.execute_activity(
            FLOW_CLOSE, info.workflow_id, start_to_close_timeout=_ACTIVITY
        )
        return TextReply(text=output[:RESULT_MAX])

    async def _run_script(self, script: str) -> str:
        """The script's output, from a new try after each wait of `FIRST_STEP_RETRIES`
        while the sandbox's watchdog stopped it and no host call recorded a step (#10346).
        Such a try made no host call that records a step (`flow_steps.step`); the ones
        that record none, `inputs()`, `trigger()` and `bus_event()`, only read the run's
        message, so it did nothing outside the sandbox. A first step pays the script's type check
        inside the watchdog's second, which a starved node can use up before the script
        runs at all. A script that never awaits fails each try, and the run fails with
        the last one's output."""
        stopped = f"Script error ({load_stepper().TIMED_OUT_ERROR})"
        output: str = await self._runner.run_tool(str(workflow.uuid4()), self._flow, script=script)
        for wait in FIRST_STEP_RETRIES:
            if output != stopped or self._seq or not workflow.patched(FIRST_STEP_RETRY_PATCH):
                break
            workflow.logger.warning(
                "the sandbox stopped the flow's script before any step; it runs again in %s",
                wait,
            )
            await workflow.sleep(wait)
            output = await self._runner.run_tool(str(workflow.uuid4()), self._flow, script=script)
        return output

    def _upsert(self, status: str) -> None:
        if not self._start.search_attributes:
            return
        updates: list[SearchAttributeUpdate[Any]] = [
            KIND.value_set("flow"),
            SUBJECT.value_set(self._start.definition_id),
            STATUS.value_set(status),
        ]
        workflow.upsert_search_attributes(updates)
