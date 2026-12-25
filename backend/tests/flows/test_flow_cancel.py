"""A workflow cancel of a flow run while it waits (#7377). The harness runs `execute`
(an `@agent.accepts` handler) in a participant task of its own, which neither a workflow
cancel nor an Update reaches: the cancel goes to the run's own task, the harness's turn
loop, which ends, and the run closes cancelled with the wait left behind. Its row is
then ended by the flow-run sweep (`flows/sweep.py`), which cancels its open tasks. Each
test runs with workflow logic flag 2 off and on: a run recorded on temporalio 1.36 has it
on."""

import asyncio
import uuid
from datetime import timedelta
from typing import Any

import pytest
from temporal_agent_harness.harness.agent_client import AgentClient
from temporal_agent_harness.harness.agent_protocol import AgentConfig
from temporalio import workflow
from temporalio.api.enums.v1 import EventType
from temporalio.client import (
    Client,
    Interceptor,
    OutboundInterceptor,
    StartWorkflowUpdateWithStartInput,
    WorkflowFailureError,
    WorkflowUpdateHandle,
)
from temporalio.exceptions import CancelledError
from temporalio.worker import Worker

from scadbuddy.flows.store import FlowStore
from scadbuddy.flows.sweep import sweep_flow_runs
from scadbuddy.render.projection import JobProjection
from scadbuddy.workflows.commands import SHORT_TASK_TIMEOUT
from scadbuddy.workflows.flow_activities import FlowActivities
from scadbuddy.workflows.flow_tools import HOST_FUNCTION_NAMES
from scadbuddy.workflows.flows_client import connect_flows
from scadbuddy.workflows.project import (
    HOST_WAIT_CANCEL_PATCH,
    PROJECT_WORKFLOW,
    FlowStart,
    RunFlow,
)
from scadbuddy.workflows.projects_worker import projects_worker
from tests.flows import conftest, fake_api
from tests.flows.fake_api import Outward
from tests.flows.flows_support import Flows, Keys, backdate, define, script
from tests.flows.test_flow_escalation import PRINT, STARTER, waiting
from tests.flows.test_project_replay import HISTORIES, RECORD
from tests.flows.test_prompt import run_tasks
from tests.support.temporal import single_batch, terminate_open_workflows

pytestmark = [pytest.mark.requires_temporal, pytest.mark.requires_postgres]

#: Longer than any test: the wait is still on when the cancel lands.
LONG_S = 600


@pytest.fixture(autouse=True, params=[False, True], ids=["flag-2-off", "flag-2-on"])
def flag_2(request: pytest.FixtureRequest, monkeypatch: pytest.MonkeyPatch) -> bool:
    """The `flows` and `outward` fixtures' `projects` worker with workflow logic flag 2
    on, for the `True` case."""
    if request.param:

        def flagged(*args: Any, **kwargs: Any) -> Worker:
            return single_batch(projects_worker(*args, **kwargs))

        monkeypatch.setattr(conftest, "projects_worker", flagged)
        monkeypatch.setattr(fake_api, "projects_worker", flagged)
    return bool(request.param)


#: Workflow logic flag 2's number in a workflow task's `sdk_metadata.lang_used_flags`.
FLAG_2 = 2


async def _closed_cancelled(client: Client, run_id: str, flag_2: bool) -> list[EventType.ValueType]:
    """The run's workflow closes cancelled within the bound, with flag 2 as asked.
    Returns its history's event types."""
    handle = client.get_workflow_handle(f"flow-{run_id}")
    with pytest.raises(WorkflowFailureError) as raised:
        await asyncio.wait_for(handle.result(), timeout=30)
    assert isinstance(raised.value.cause, CancelledError)
    history = [e async for e in handle.fetch_history_events()]
    used = {
        flag
        for e in history
        if e.event_type == EventType.EVENT_TYPE_WORKFLOW_TASK_COMPLETED
        for flag in e.workflow_task_completed_event_attributes.sdk_metadata.lang_used_flags
    }
    assert (FLAG_2 in used) is flag_2
    events = [e.event_type for e in history]
    assert events[-1] == EventType.EVENT_TYPE_WORKFLOW_EXECUTION_CANCELED
    return events


async def _ends_cancelled(client: Client, run_id: str, flag_2: bool) -> None:
    """Cancel the run's workflow; it closes cancelled at once, with no workflow task
    failed."""
    await client.get_workflow_handle(f"flow-{run_id}").cancel()
    events = await _closed_cancelled(client, run_id, flag_2)
    assert EventType.EVENT_TYPE_WORKFLOW_TASK_FAILED not in events
    assert EventType.EVENT_TYPE_WORKFLOW_TASK_TIMED_OUT not in events


async def _swept(flows: Flows, jobs: JobProjection, run_id: str) -> None:
    """The sweep ends the row the cancel left open."""
    await backdate(jobs.pool, "workflow_runs.updated_at", run_id)
    assert await sweep_flow_runs(flows.store, flows.client, quiet=timedelta(0)) == [run_id]
    run = await flows.store.get_run(run_id)
    assert run is not None and (run.status, run.waiting_on) == ("terminated", [])


async def test_a_cancel_while_wait_for_human_waits_ends_the_run(
    flows: Flows, jobs: JobProjection, flag_2: bool
) -> None:
    """`flow_entries.run_callback`'s wait, beside its timer."""
    run_id = await flows.start(script(f"await wait_for_human('q', timeout_s={LONG_S})"))
    await flows.row(run_id, lambda r: r.status == "waiting")
    [task] = await run_tasks(flows, run_id)
    assert task.state == "open"
    await _ends_cancelled(flows.client, run_id, flag_2)
    await _swept(flows, jobs, run_id)
    [task] = await run_tasks(flows, run_id)
    assert task.state == "cancelled"


async def test_a_cancel_while_an_outward_call_waits_for_approval_ends_the_run(
    outward: Outward, jobs: JobProjection, flag_2: bool
) -> None:
    """`flow_entries.await_gated`'s wait, beside the run's approval timer."""
    run_id = await outward.run(script(PRINT), approval_timeout_s=LONG_S)
    await outward.approval(run_id)
    await _ends_cancelled(outward.client, run_id, flag_2)
    await _swept(outward, jobs, run_id)


async def test_a_cancel_while_an_outward_call_waits_at_its_parent_ends_the_run(
    outward: Outward, jobs: JobProjection, flag_2: bool
) -> None:
    """`flow_entries.await_escalated`'s wait, beside the parent hop's timer."""
    run_id = await outward.run(script(PRINT), approval_timeout_s=LONG_S, started_by=STARTER)
    await waiting(outward, run_id, "parent")
    await _ends_cancelled(outward.client, run_id, flag_2)
    await _swept(outward, jobs, run_id)


#: The host function the old build lacks.
NEW_FUNCTION = "sleep"


class _ShortTaskTimeout(Interceptor):
    """Every run is started with `SHORT_TASK_TIMEOUT`. The SDK reports a workflow task's
    first failures and lets the next ones time out, and a cancel waits for the attempt
    after that. At the default 10 s the tests below took 10.2 s, or 20.2 s when the cancel
    came one attempt later, and a slow runner's third timeout passed the 30 s bound
    (#11456). The harness's client takes no task timeout, so it is set on the call."""

    def intercept_client(self, next: OutboundInterceptor) -> OutboundInterceptor:
        class Short(OutboundInterceptor):
            async def start_update_with_start_workflow(
                self, input: StartWorkflowUpdateWithStartInput
            ) -> WorkflowUpdateHandle[Any]:
                input.start_workflow_input.task_timeout = SHORT_TASK_TIMEOUT
                return await super().start_update_with_start_workflow(input)

        return Short(next)


class _Builds:
    """A `projects` queue of its own, served by a build without `NEW_FUNCTION` or by
    one with every host function, and one run on it whose start names them all."""

    def __init__(self, temporal_address: str, jobs: JobProjection, flag_2: bool) -> None:
        self.temporal_address = temporal_address
        self.store = FlowStore(jobs.pool)
        self.queue = f"projects-{uuid.uuid4().hex[:8]}"
        self.flag_2 = flag_2
        self.run_id = str(uuid.uuid4())

    async def connect(self) -> Client:
        config = (await connect_flows(self.temporal_address, "default", Keys())).config()
        config["interceptors"] = [*config["interceptors"], _ShortTaskTimeout()]
        self.client = Client(**config)
        return self.client

    def worker(self, *, old: bool) -> Worker:
        functions = HOST_FUNCTION_NAMES - {NEW_FUNCTION} if old else HOST_FUNCTION_NAMES
        built = projects_worker(
            self.client,
            self.queue,
            FlowActivities(self.store).all(),
            host_functions=functions,
            graceful_shutdown_timeout=timedelta(seconds=1),
        )
        return single_batch(built) if self.flag_2 else built

    async def start(self) -> None:
        definition = await define(self.store, "t")
        await AgentClient(self.client, f"flow-{self.run_id}").start_and_submit_message(
            "execute",
            RunFlow(script=script(f"await {NEW_FUNCTION}(0.1)")).model_dump(),
            workflow_name=PROJECT_WORKFLOW,
            task_queue=self.queue,
            start_config=AgentConfig(),
            start_data=FlowStart(
                run_id=self.run_id,
                definition_id=definition.id,
                version=1,
                name="t",
                started_by={"kind": "browser"},
                host_functions=sorted(HOST_FUNCTION_NAMES),
            ),
        )

    async def deferred(self) -> None:
        """Until the old build has failed the run's workflow task again: it waits."""
        handle = self.client.get_workflow_handle(f"flow-{self.run_id}")
        async with asyncio.timeout(30):
            while (await handle.describe()).raw_description.pending_workflow_task.attempt < 2:
                await asyncio.sleep(0.1)

    async def ran_nothing(self, events: list[EventType.ValueType]) -> None:
        """The run recorded itself and never started its script."""
        handle = self.client.get_workflow_handle(f"flow-{self.run_id}")
        scheduled = [
            e.activity_task_scheduled_event_attributes.activity_type.name
            async for e in handle.fetch_history_events()
            if e.event_type == EventType.EVENT_TYPE_ACTIVITY_TASK_SCHEDULED
        ]
        assert scheduled == ["flow_record"]
        assert EventType.EVENT_TYPE_TIMER_STARTED not in events
        run = await self.store.get_run(self.run_id)
        assert run is not None and run.steps == []


async def test_a_cancel_while_execute_waits_for_its_host_functions_ends_the_run(
    temporal_address: str, jobs: JobProjection, flag_2: bool
) -> None:
    """`ProjectWorkflow.execute`'s wait for a build with every host function its start
    names (`offers_host_functions`), which fails the workflow task on a build without
    one. Behind `HOST_WAIT_CANCEL_PATCH` that build takes the cancel: the run closes
    cancelled there, and its script never starts."""
    builds = _Builds(temporal_address, jobs, flag_2)
    client = await builds.connect()
    try:
        async with builds.worker(old=True):
            await builds.start()
            await builds.deferred()
            await client.get_workflow_handle(f"flow-{builds.run_id}").cancel()
            events = await _closed_cancelled(client, builds.run_id, flag_2)
    finally:
        await terminate_open_workflows(client, builds.queue)
    await builds.ran_nothing(events)
    if RECORD:
        history = await client.get_workflow_handle(f"flow-{builds.run_id}").fetch_history()
        name = "host_wait_cancelled_flag_2" if flag_2 else "host_wait_cancelled"
        (HISTORIES / f"{name}.json").write_text(history.to_json())


async def test_before_the_patch_a_build_with_the_host_functions_takes_the_cancel(
    temporal_address: str, jobs: JobProjection, flag_2: bool, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A run from before `HOST_WAIT_CANCEL_PATCH`, cancelled while a build without the
    function serves it: the build with it takes the cancel and closes the run cancelled,
    with its script never started. As `waits_before_8062` in `tests/conftest.py`, the
    in-process worker shares `temporalio.workflow` with the test."""
    patched = workflow.patched

    def before(patch_id: str) -> bool:
        return patch_id != HOST_WAIT_CANCEL_PATCH and patched(patch_id)

    monkeypatch.setattr(workflow, "patched", before)
    builds = _Builds(temporal_address, jobs, flag_2)
    client = await builds.connect()
    handle = client.get_workflow_handle(f"flow-{builds.run_id}")
    try:
        async with builds.worker(old=True):
            await builds.start()
            await builds.deferred()
            await handle.cancel()
        async with builds.worker(old=False):
            events = await _closed_cancelled(client, builds.run_id, flag_2)
    finally:
        await terminate_open_workflows(client, builds.queue)
    await builds.ran_nothing(events)
