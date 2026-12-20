"""A person's decision on a parked call that never landed does not block another one
(#7588): the rule of answers (#7575, `test_flow_operations.py`) for `flow_decide`. A call
runs only on the approval on record, with the input on record."""

import asyncio
import uuid
from typing import Any

import pytest
from temporal_agent_harness.harness.agent_client import AgentClient
from temporalio import workflow
from temporalio.client import WorkflowUpdateHandle
from temporalio.service import RPCError, RPCStatusCode
from temporalio.testing import ActivityEnvironment

from scadbuddy.core.problems import ApiError
from scadbuddy.crud.projects import RemoteFlowStore
from scadbuddy.flows.models import Decision, Run
from scadbuddy.flows.operations import (
    ALREADY_RESOLVED,
    FLOW_DECIDE,
    FLOW_ESCALATE,
    NOT_BOUND,
    REPLACED,
    STALE_ENTRY,
    decision_update_id,
    flow_kinds,
    request_id,
)
from scadbuddy.workflows.flow_tools import FLOW_NARROWED_PATCH
from scadbuddy.workflows.projects_worker import projects_worker
from tests.flows.fake_api import PLAN, FakeApi, Outward, outward_activities
from tests.flows.flows_support import HASH_KEY, Keys, script
from tests.flows.test_flow_escalation import (
    ACTOR,
    PRINT_FIVE,
    STARTER,
    Escalations,
    grant,
    waiting,
)
from tests.flows.test_flow_operations import _no_answer, kinds, operate, started
from tests.flows.test_flow_reset import point_after, reset
from tests.flows.test_grant_gate import api_client_of

pytestmark = [pytest.mark.requires_temporal, pytest.mark.requires_postgres]

PATH = "/api/v1/print/outputs/o1/run"
PRINT = f"o = await queue_print({{'output_id': 'o1'}}, {PLAN!r})"
DENY: dict[str, Any] = {"approved": False, "reason": "not now"}
APPROVE: dict[str, Any] = {"approved": True}
CHANGES = pytest.mark.parametrize(
    ("one", "two"), [(DENY, APPROVE), (APPROVE, DENY)], ids=["deny-approve", "approve-deny"]
)
LOST = RPCError("update deadline exceeded", RPCStatusCode.DEADLINE_EXCEEDED, b"")


def guarded(call: str, *after: str) -> str:
    """A script that goes on when its call was not run."""
    lines = ["try:", f"    {call}", "except Exception as e:", "    o = {'status': str(e)}"]
    return script(*lines, *after, "return o['status']")


async def parked(outward: Outward, *, ends: bool = False) -> tuple[Run, str]:
    """A run whose print waits for a decision; it asks a question next, unless it `ends`."""
    after = [] if ends else ["await wait_for_human('Done?', 600)"]
    run_id = await outward.run(guarded(PRINT, *after))
    call_id = await outward.approval(run_id)
    run = await outward.store.get_run(run_id)
    assert run is not None
    return run, call_id


def asking(run: Run, call_id: str, body: dict[str, Any]) -> dict[str, Any]:
    return {"run_id": run.id, "call_id": call_id, **body}


def row_of(run: Run, call_id: str, body: dict[str, Any], **update: Any) -> Decision:
    row = Decision(
        request_id=request_id(run, call_id),
        run_id=run.id,
        workflow_run_id=run.workflow_run_id,
        call_id=call_id,
        kind="approval",
        outcome="approved" if body["approved"] else "denied",
        response={"reason": body["reason"]} if "reason" in body else {},
        responder="browser",
    )
    return row.model_copy(update=update)


async def stuck(outward: Outward, row: Decision, body: dict[str, Any]) -> Decision:
    """The row of a decision that never landed, its operation over."""
    request = {"run_id": row.run_id, "call_id": row.call_id, **body}
    operations = await started(outward, FLOW_DECIDE, "first", request)
    assert await outward.store.record_decision(row)
    await operations.finish("first", result={})
    return row


async def lost(outward: Outward, run: Run, call_id: str, body: dict[str, Any]) -> Decision:
    return await stuck(outward, row_of(run, call_id, body), body)


def as_record(row: Decision) -> tuple[Any, ...]:
    response = {k: v for k, v in row.response.items() if k != REPLACED}
    return (row.outcome, response, row.input_hash, row.responder)


async def on_record(outward: Outward, run: Run, call_id: str) -> tuple[Any, ...] | None:
    held = await outward.store.get_decision(request_id(run, call_id))
    return None if held is None else as_record(held)


async def settled(outward: Outward, run: Run, call_id: str) -> Run:
    """The call has ended one way or the other."""
    return await outward.row(
        run.id, lambda r: any(s.call_id == call_id and s.status != "running" for s in r.steps)
    )


async def ended_as(outward: Outward, api: FakeApi, run: Run, call_id: str, approved: bool) -> None:
    """The call ran once when `approved`, and not at all when not."""
    after = await settled(outward, run, call_id)
    [step] = [s for s in after.steps if s.call_id == call_id]
    assert step.status == ("succeeded" if approved else "failed")
    assert len(api.to(PATH)) == (1 if approved else 0)


async def lands(outward: Outward, monkeypatch: pytest.MonkeyPatch, row: Decision) -> None:
    """The Update of `row` reaches the run just before the next one sent."""
    original = AgentClient.approve_tool
    update_id = await decision_update_id(Keys(), row)

    async def beaten(self: AgentClient, tool_id: str, **kwargs: Any) -> Any:
        monkeypatch.setattr(AgentClient, "approve_tool", original)
        await original(
            self,
            tool_id,
            approved=row.outcome == "approved",
            reason=row.response.get("reason"),
            update_id=update_id,
        )
        return await original(self, tool_id, **kwargs)

    monkeypatch.setattr(AgentClient, "approve_tool", beaten)


async def stopped(
    outward: Outward,
    monkeypatch: pytest.MonkeyPatch,
    request: dict[str, Any],
    checked: dict[str, Any] | None = None,
) -> None:
    """The decision's attempt is cancelled before it sends."""

    async def stops(self: AgentClient, *args: Any, **kwargs: Any) -> Any:
        raise asyncio.CancelledError

    decide = kinds(outward)[FLOW_DECIDE]
    with monkeypatch.context() as m:
        m.setattr(AgentClient, "approve_tool", stops)
        with pytest.raises(asyncio.CancelledError):
            if checked is None:
                await operate(outward, decide, request)
            else:
                await ActivityEnvironment(client=outward.client).run(decide.run, request, checked)


@CHANGES
async def test_a_decision_takes_over_one_that_never_landed(
    outward: Outward, api: FakeApi, one: dict[str, Any], two: dict[str, Any]
) -> None:
    run, call_id = await parked(outward)
    await lost(outward, run, call_id, one)
    result = await operate(outward, kinds(outward)[FLOW_DECIDE], asking(run, call_id, two))
    mine = row_of(run, call_id, two)
    assert result["outcome"] == mine.outcome
    await ended_as(outward, api, run, call_id, two["approved"])
    assert await on_record(outward, run, call_id) == as_record(mine)


async def test_another_reason_takes_over_a_denial_that_never_landed(
    outward: Outward, api: FakeApi
) -> None:
    run, call_id = await parked(outward, ends=True)
    await lost(outward, run, call_id, DENY)
    other = {"approved": False, "reason": "wrong colour"}
    await operate(outward, kinds(outward)[FLOW_DECIDE], asking(run, call_id, other))
    assert "wrong colour" in str((await outward.finished(run.id)).result)
    assert await on_record(outward, run, call_id) == as_record(row_of(run, call_id, other))
    assert api.sent == []


@CHANGES
async def test_a_decision_whose_operation_still_runs_is_not_taken_over(
    outward: Outward, api: FakeApi, one: dict[str, Any], two: dict[str, Any]
) -> None:
    run, call_id = await parked(outward)
    first = row_of(run, call_id, one)
    operations = await started(outward, FLOW_DECIDE, "first", asking(run, call_id, one))
    assert await outward.store.record_decision(first)
    decide = kinds(outward)[FLOW_DECIDE]
    request = asking(run, call_id, two)
    await started(outward, FLOW_DECIDE, "second", request)
    with pytest.raises(ApiError) as err:
        await operate(outward, decide, request)
    assert (err.value.status, err.value.type) == (409, ALREADY_RESOLVED)
    assert await on_record(outward, run, call_id) == as_record(first)
    assert api.sent == []
    await operations.finish("first", result={})
    await operate(outward, decide, request)
    await ended_as(outward, api, run, call_id, two["approved"])


async def test_the_first_decision_again_by_a_running_operation_is_not_taken_over(
    outward: Outward,
) -> None:
    run, call_id = await parked(outward)
    first = await lost(outward, run, call_id, APPROVE)
    await started(outward, FLOW_DECIDE, "again", asking(run, call_id, APPROVE))
    with pytest.raises(ApiError) as err:
        await operate(outward, kinds(outward)[FLOW_DECIDE], asking(run, call_id, DENY))
    assert (err.value.status, err.value.type) == (409, ALREADY_RESOLVED)
    assert await on_record(outward, run, call_id) == as_record(first)


@CHANGES
async def test_a_decision_whose_fate_is_unknown_is_not_taken_over(
    outward: Outward,
    monkeypatch: pytest.MonkeyPatch,
    one: dict[str, Any],
    two: dict[str, Any],
) -> None:
    run, call_id = await parked(outward)
    first = await lost(outward, run, call_id, one)
    monkeypatch.setattr(WorkflowUpdateHandle, "result", _no_answer)
    with pytest.raises(ApiError) as err:
        await operate(outward, kinds(outward)[FLOW_DECIDE], asking(run, call_id, two))
    assert (err.value.status, err.value.type) == (409, ALREADY_RESOLVED)
    assert await on_record(outward, run, call_id) == as_record(first)


@CHANGES
async def test_a_decision_that_landed_is_never_taken_over(
    outward: Outward, api: FakeApi, one: dict[str, Any], two: dict[str, Any]
) -> None:
    run, call_id = await parked(outward)
    decide = kinds(outward)[FLOW_DECIDE]
    env = ActivityEnvironment(client=outward.client)
    request = asking(run, call_id, two)
    # Its check found the call waiting.
    checked = await env.run(decide.check, request)
    first = await lost(outward, run, call_id, one)
    await AgentClient(outward.client, run.workflow_id).approve_tool(
        call_id,
        approved=one["approved"],
        reason=one.get("reason"),
        update_id=await decision_update_id(Keys(), first),
    )
    with pytest.raises(ApiError) as err:
        await env.run(decide.run, request, checked)
    assert err.value.status == 409
    assert await on_record(outward, run, call_id) == as_record(first)
    await ended_as(outward, api, run, call_id, one["approved"])


async def test_a_grants_row_is_not_taken_over(outward: Outward, api: FakeApi) -> None:
    """Recorded after the check found the call undecided."""
    run, call_id = await parked(outward)
    decide = kinds(outward)[FLOW_DECIDE]
    env = ActivityEnvironment(client=outward.client)
    checked = await env.run(decide.check, asking(run, call_id, APPROVE))
    held = row_of(run, call_id, APPROVE, responder="grant:g1")
    assert await outward.store.record_decision(held)
    for sent in (APPROVE, DENY):
        with pytest.raises(ApiError) as err:
            await env.run(decide.run, asking(run, call_id, sent), checked)
        assert (err.value.status, err.value.type) == (409, STALE_ENTRY)
        assert await on_record(outward, run, call_id) == as_record(held)
    assert api.sent == []
    pending = await AgentClient(outward.client, run.workflow_id).get_pending_approvals()
    assert [p.tool_id for p in pending] == [call_id]


# -- the starter session's denial (#7675) --------------------------------------------


SESSION_DENY: dict[str, Any] = {
    "action": "deny",
    "session": STARTER["session"],
    "principal": STARTER["principal"],
    "reason": "no",
}


async def at_parent(outward: Outward) -> tuple[Run, str]:
    """A started run whose print waits for its starter session, then asks a question."""
    run_id = await outward.run(
        guarded(PRINT, "await wait_for_human('Done?', 600)"), started_by=STARTER
    )
    run = await waiting(outward, run_id, "parent")
    return run, await outward.approval(run_id)


def session_row(run: Run, call_id: str) -> Decision:
    return row_of(run, call_id, {"approved": False, "reason": "no"}, responder=ACTOR)


async def session_denied(
    outward: Outward, run: Run, call_id: str, *, ends: bool = True
) -> Decision:
    """The session's denial recorded and never sent; its operation over when it `ends`."""
    row = session_row(run, call_id)
    operations = await started(outward, FLOW_ESCALATE, "first", asking(run, call_id, SESSION_DENY))
    assert await outward.store.record_decision(row, at_hop="parent")
    if ends:
        await operations.finish("first", result={})
    return row


@pytest.mark.parametrize("body", [APPROVE, DENY], ids=["approve", "deny"])
async def test_a_persons_decision_takes_over_a_sessions_denial_that_never_landed(
    outward: Outward, api: FakeApi, body: dict[str, Any]
) -> None:
    Escalations(outward, api)
    run, call_id = await at_parent(outward)
    await session_denied(outward, run, call_id)
    result = await operate(outward, kinds(outward)[FLOW_DECIDE], asking(run, call_id, body))
    mine = row_of(run, call_id, body)
    assert result["outcome"] == mine.outcome
    await ended_as(outward, api, run, call_id, body["approved"])
    assert await on_record(outward, run, call_id) == as_record(mine)


async def test_a_sessions_denial_whose_operation_still_runs_is_not_taken_over(
    outward: Outward, api: FakeApi
) -> None:
    Escalations(outward, api)
    run, call_id = await at_parent(outward)
    first = await session_denied(outward, run, call_id, ends=False)
    with pytest.raises(ApiError) as err:
        await operate(outward, kinds(outward)[FLOW_DECIDE], asking(run, call_id, APPROVE))
    assert (err.value.status, err.value.type) == (409, ALREADY_RESOLVED)
    assert await on_record(outward, run, call_id) == as_record(first)
    assert api.sent == []


@pytest.mark.parametrize(
    "other",
    [
        {"action": "pass_up"},
        {"action": "narrow", "input": {**PLAN, "copies": 3}},
    ],
    ids=["pass_up", "narrow"],
)
async def test_another_running_escalate_of_the_session_does_not_hold_back_a_take_over(
    outward: Outward, api: FakeApi, other: dict[str, Any]
) -> None:
    """#10940: only a running denial of the same session may still send the denial on
    record, so a pass up or a narrow that still runs leaves the person's decision free."""
    Escalations(outward, api)
    run, call_id = await at_parent(outward)
    await session_denied(outward, run, call_id)
    body = {k: v for k, v in SESSION_DENY.items() if k != "reason"} | other
    await started(outward, FLOW_ESCALATE, "second", asking(run, call_id, body))
    result = await operate(outward, kinds(outward)[FLOW_DECIDE], asking(run, call_id, APPROVE))
    mine = row_of(run, call_id, APPROVE)
    assert result["outcome"] == mine.outcome
    await ended_as(outward, api, run, call_id, True)
    assert await on_record(outward, run, call_id) == as_record(mine)


async def test_a_sessions_denial_that_landed_late_is_put_back(
    outward: Outward, api: FakeApi, monkeypatch: pytest.MonkeyPatch
) -> None:
    Escalations(outward, api)
    run, call_id = await at_parent(outward)
    first = await session_denied(outward, run, call_id)
    await lands(outward, monkeypatch, first)
    with pytest.raises(ApiError) as err:
        await operate(outward, kinds(outward)[FLOW_DECIDE], asking(run, call_id, APPROVE))
    assert err.value.status == 409
    await ended_as(outward, api, run, call_id, approved=False)
    assert await on_record(outward, run, call_id) == as_record(first)


async def test_a_sessions_denial_sent_again_finds_the_persons_decision(
    outward: Outward, api: FakeApi
) -> None:
    """The session's attempt, tried again after the person's took its row over."""
    escalations = Escalations(outward, api)
    run, call_id = await at_parent(outward)
    await session_denied(outward, run, call_id)
    await operate(outward, kinds(outward)[FLOW_DECIDE], asking(run, call_id, APPROVE))
    checked = {
        "request_id": request_id(run, call_id),
        "workflow_id": run.workflow_id,
        "workflow_run_id": run.workflow_run_id,
        "hop": "parent",
        "hops": [],
    }
    request = asking(run, call_id, SESSION_DENY)
    with pytest.raises(ApiError) as err:
        await escalations.env.run(escalations.kind.run, request, checked)
    assert err.value.status == 409
    await ended_as(outward, api, run, call_id, approved=True)
    assert await on_record(outward, run, call_id) == as_record(row_of(run, call_id, APPROVE))


async def test_of_two_decisions_that_take_over_one_wins(
    outward: Outward, api: FakeApi, monkeypatch: pytest.MonkeyPatch
) -> None:
    run, call_id = await parked(outward)
    await lost(outward, run, call_id, {"approved": False, "reason": "first"})
    decide = kinds(outward)[FLOW_DECIDE]
    bodies = [DENY, APPROVE]
    requests = [asking(run, call_id, body) for body in bodies]
    env = ActivityEnvironment(client=outward.client)
    checks = [await env.run(decide.check, request) for request in requests]
    for number, request in enumerate(requests):
        await started(outward, FLOW_DECIDE, f"taker{number}", request)
    original, sent = AgentClient.approve_tool, []

    async def counted(self: AgentClient, tool_id: str, **kwargs: Any) -> Any:
        sent.append(tool_id)
        return await original(self, tool_id, **kwargs)

    monkeypatch.setattr(AgentClient, "approve_tool", counted)
    results = await asyncio.gather(
        *(
            ActivityEnvironment(client=outward.client).run(decide.run, request, checked)
            for request, checked in zip(requests, checks, strict=True)
        ),
        return_exceptions=True,
    )
    [won] = [body for body, r in zip(bodies, results, strict=True) if isinstance(r, dict)]
    [failed] = [r for r in results if isinstance(r, ApiError)]
    assert failed.status == 409
    assert sent == [call_id]
    assert await on_record(outward, run, call_id) == as_record(row_of(run, call_id, won))
    await ended_as(outward, api, run, call_id, won["approved"])


@CHANGES
async def test_a_decision_sent_after_its_take_over_undoes_nothing(
    outward: Outward,
    api: FakeApi,
    monkeypatch: pytest.MonkeyPatch,
    one: dict[str, Any],
    two: dict[str, Any],
) -> None:
    """A worker that was paused: its operation is over, and it sends all the same."""
    run, call_id = await parked(outward)
    operations = await started(outward, FLOW_DECIDE, "first", asking(run, call_id, one))
    decide = kinds(outward)[FLOW_DECIDE]
    original = AgentClient.approve_tool
    paused, go = asyncio.Event(), asyncio.Event()

    async def pauses(self: AgentClient, tool_id: str, **kwargs: Any) -> Any:
        if not paused.is_set():
            paused.set()
            await go.wait()
        return await original(self, tool_id, **kwargs)

    monkeypatch.setattr(AgentClient, "approve_tool", pauses)
    late = asyncio.ensure_future(operate(outward, decide, asking(run, call_id, one)))
    await paused.wait()
    await operations.finish("first", result={})
    await operate(outward, decide, asking(run, call_id, two))
    go.set()
    with pytest.raises(ApiError):
        await late
    assert await on_record(outward, run, call_id) == as_record(row_of(run, call_id, two))
    await ended_as(outward, api, run, call_id, two["approved"])


async def test_a_denial_that_lands_after_its_take_over_is_on_record_again(
    outward: Outward, api: FakeApi, monkeypatch: pytest.MonkeyPatch
) -> None:
    run, call_id = await parked(outward)
    first = await lost(outward, run, call_id, DENY)
    await lands(outward, monkeypatch, first)
    with pytest.raises(ApiError) as err:
        await operate(outward, kinds(outward)[FLOW_DECIDE], asking(run, call_id, APPROVE))
    assert (err.value.status, err.value.type) == (409, ALREADY_RESOLVED)
    assert await on_record(outward, run, call_id) == as_record(first)
    await ended_as(outward, api, run, call_id, approved=False)


async def test_an_approval_that_lands_after_a_denial_took_it_over_runs_nothing(
    outward: Outward, api: FakeApi, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The run has the approval, and the call reads the row: the denial stands."""
    run, call_id = await parked(outward)
    first = await lost(outward, run, call_id, APPROVE)
    await lands(outward, monkeypatch, first)
    result = await operate(outward, kinds(outward)[FLOW_DECIDE], asking(run, call_id, DENY))
    assert result["outcome"] == "denied"
    assert await on_record(outward, run, call_id) == as_record(row_of(run, call_id, DENY))
    await ended_as(outward, api, run, call_id, approved=False)


@pytest.mark.parametrize("two", [DENY, {**APPROVE, "reason": "now"}], ids=["deny", "approve"])
async def test_a_decision_that_stands_for_a_late_approval_is_the_same_when_sent_again(
    outward: Outward, api: FakeApi, monkeypatch: pytest.MonkeyPatch, two: dict[str, Any]
) -> None:
    """Its own Update never landed, and the call did what its row says."""
    run, call_id = await parked(outward)
    first = await lost(outward, run, call_id, APPROVE)
    await lands(outward, monkeypatch, first)
    decide = kinds(outward)[FLOW_DECIDE]
    for _ in range(2):
        result = await operate(outward, decide, asking(run, call_id, two))
        assert result["outcome"] == ("approved" if two["approved"] else "denied")
        await ended_as(outward, api, run, call_id, two["approved"])
        assert await on_record(outward, run, call_id) == as_record(row_of(run, call_id, two))


async def test_a_late_approval_lets_the_call_do_what_the_third_decision_says(
    outward: Outward, api: FakeApi, monkeypatch: pytest.MonkeyPatch
) -> None:
    run, call_id = await parked(outward)
    first = await lost(outward, run, call_id, APPROVE)
    decide = kinds(outward)[FLOW_DECIDE]
    await stopped(outward, monkeypatch, asking(run, call_id, DENY))
    await lands(outward, monkeypatch, first)
    third = {**APPROVE, "reason": "now"}
    assert (await operate(outward, decide, asking(run, call_id, third)))["outcome"] == "approved"
    await ended_as(outward, api, run, call_id, approved=True)
    assert await on_record(outward, run, call_id) == as_record(row_of(run, call_id, third))


async def test_a_row_keeps_each_replaced_update_once(
    outward: Outward, monkeypatch: pytest.MonkeyPatch
) -> None:
    run, call_id = await parked(outward)
    for number in range(8):
        body = DENY if number % 2 else APPROVE
        await stopped(outward, monkeypatch, asking(run, call_id, body))
    first = row_of(run, call_id, APPROVE)
    held = await outward.store.get_decision(first.request_id)
    assert held is not None
    assert held.response[REPLACED] == [await decision_update_id(Keys(), first)]


@pytest.mark.parametrize("stops", [False, True], ids=["sent", "unsent"])
async def test_the_same_decision_twice_over_one_that_never_landed(
    outward: Outward, api: FakeApi, monkeypatch: pytest.MonkeyPatch, stops: bool
) -> None:
    """The other one takes the row over between this one's read and its record."""
    run, call_id = await parked(outward)
    await lost(outward, run, call_id, {**APPROVE, "reason": "first"})
    request = asking(run, call_id, APPROVE)
    for name in ("one", "two"):
        await started(outward, FLOW_DECIDE, name, request)
    decide = kinds(outward)[FLOW_DECIDE]
    env = ActivityEnvironment(client=outward.client)
    checked = await env.run(decide.check, request)
    record = outward.remote.record_decision

    async def second(decision: Decision, **kwargs: Any) -> bool:
        monkeypatch.setattr(outward.remote, "record_decision", record)
        if stops:
            await stopped(outward, monkeypatch, request, checked)
        else:
            other = ActivityEnvironment(client=outward.client)
            assert (await other.run(decide.run, request, checked))["outcome"] == "approved"
        return await record(decision, **kwargs)

    monkeypatch.setattr(outward.remote, "record_decision", second)
    assert (await env.run(decide.run, request, checked))["outcome"] == "approved"
    await ended_as(outward, api, run, call_id, approved=True)
    assert await on_record(outward, run, call_id) == as_record(row_of(run, call_id, APPROVE))


# -- a binding that the call does not have -------------------------------------------


async def test_a_binding_shown_for_a_call_with_none_is_refused(
    outward: Outward, api: FakeApi
) -> None:
    """Nothing is recorded, so no resend of it is taken for another decision."""
    run, call_id = await parked(outward)
    decide = kinds(outward)[FLOW_DECIDE]
    request = asking(run, call_id, {**APPROVE, "bound_hash": "zzz"})
    with pytest.raises(ApiError) as err:
        await operate(outward, decide, request)
    assert (err.value.status, err.value.type) == (422, NOT_BOUND)
    assert await on_record(outward, run, call_id) is None
    assert (await operate(outward, decide, asking(run, call_id, APPROVE)))["outcome"] == "approved"
    await ended_as(outward, api, run, call_id, approved=True)


async def test_a_running_approval_may_send_whatever_binding_it_was_shown(
    outward: Outward, api: FakeApi
) -> None:
    """A worker from before #7588 resends the row whatever binding its request names, so
    its running operation holds the row all the same."""
    run, call_id = await parked(outward)
    await started(outward, FLOW_DECIDE, "old", asking(run, call_id, {**APPROVE, "bound_hash": "x"}))
    assert await outward.store.record_decision(row_of(run, call_id, APPROVE))
    with pytest.raises(ApiError) as err:
        await operate(outward, kinds(outward)[FLOW_DECIDE], asking(run, call_id, DENY))
    assert (err.value.status, err.value.type) == (409, ALREADY_RESOLVED)
    assert await on_record(outward, run, call_id) == as_record(row_of(run, call_id, APPROVE))


# -- the run's key cannot be read ----------------------------------------------------


class KeyOnce(Keys):
    """The run's key is read once, and then no more."""

    read = False

    async def key_for(self, subject: str, create: bool) -> bytes:
        if self.read:
            raise RuntimeError("no key")
        self.read = True
        return await super().key_for(subject, create)


class NoKeys(Keys):
    async def key_for(self, subject: str, create: bool) -> bytes:
        raise RuntimeError("no key")


async def test_a_decision_reads_the_key_before_it_is_recorded(
    outward: Outward, api: FakeApi
) -> None:
    run, call_id = await parked(outward)
    [decide] = [k for k in flow_kinds(outward.remote, KeyOnce(), HASH_KEY) if k.name == FLOW_DECIDE]
    await operate(outward, decide, asking(run, call_id, APPROVE))
    await ended_as(outward, api, run, call_id, approved=True)


async def test_a_sessions_denial_with_no_key_records_nothing(
    outward: Outward, api: FakeApi
) -> None:
    escalations = Escalations(outward, api)
    [escalations.kind] = [
        k for k in flow_kinds(outward.remote, NoKeys(), HASH_KEY) if k.name == FLOW_ESCALATE
    ]
    run_id = await outward.run(guarded(PRINT), started_by=STARTER)
    run = await waiting(outward, run_id, "parent")
    call_id = await outward.approval(run_id)
    with pytest.raises(RuntimeError):
        await escalations(run_id, call_id, "deny", reason="no")
    assert await on_record(outward, run, call_id) is None


# -- a run from before a call read its decision --------------------------------------


async def test_a_run_from_before_2482_runs_nothing_over_a_denial(
    outward: Outward, api: FakeApi, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The SDK keeps the run-wide patch's False, from the replayed first call, for the
    whole run. The second call, let through on this code, reads its row all the same."""
    queue = f"projects-{uuid.uuid4().hex[:8]}"
    assert isinstance(outward.remote, RemoteFlowStore)
    old = Outward(outward.client, queue, outward.store, outward.remote)
    activities = outward_activities(outward.remote, api_client_of(api))
    patched = workflow.patched

    def before_2482(patch_id: str) -> bool:
        return not patch_id.startswith(FLOW_NARROWED_PATCH) and patched(patch_id)

    with monkeypatch.context() as m:
        m.setattr(workflow, "patched", before_2482)
        async with projects_worker(outward.client, queue, activities):
            run_id = await old.run(
                script(
                    f"await queue_print({{'output_id': 'o0'}}, {PLAN!r})",
                    "try:",
                    f"    {PRINT}",
                    "except Exception as e:",
                    "    o = {'status': str(e)}",
                    "await wait_for_human('Done?', 600)",
                    "return o['status']",
                )
            )
            await old.decide(run_id, approved=True)
            await old.row(
                run_id,
                lambda r: len(r.steps) == 2 and [w.kind for w in r.waiting_on] == ["approval"],
            )
            call_id = await old.approval(run_id)
    run = await old.store.get_run(run_id)
    assert run is not None
    # A new build replays the run.
    async with projects_worker(outward.client, queue, activities):
        first = await lost(old, run, call_id, APPROVE)
        await lands(old, monkeypatch, first)
        result = await operate(old, kinds(old)[FLOW_DECIDE], asking(run, call_id, DENY))
        assert result["outcome"] == "denied"
        await ended_as(old, api, run, call_id, approved=False)
    assert len(api.to("/api/v1/print/outputs/o0/run")) == 1


async def test_a_call_let_through_with_no_decision_on_record_runs_nothing(
    outward: Outward, api: FakeApi
) -> None:
    run, call_id = await parked(outward)
    await AgentClient(outward.client, run.workflow_id).approve_tool(call_id, approved=True)
    await ended_as(outward, api, run, call_id, approved=False)
    after = await settled(outward, run, call_id)
    [step] = [s for s in after.steps if s.call_id == call_id]
    assert step.error == "NoApprovalError"


@CHANGES
async def test_a_replaced_decision_that_lands_first_and_ends_the_run(
    outward: Outward,
    api: FakeApi,
    monkeypatch: pytest.MonkeyPatch,
    one: dict[str, Any],
    two: dict[str, Any],
) -> None:
    """The second send finds the run closed, not the call resolved."""
    run, call_id = await parked(outward, ends=True)
    first = await lost(outward, run, call_id, one)
    original = AgentClient.approve_tool
    update_id = await decision_update_id(Keys(), first)

    async def beaten(self: AgentClient, tool_id: str, **kwargs: Any) -> Any:
        await original(self, tool_id, approved=one["approved"], update_id=update_id)
        await outward.client.get_workflow_handle(run.workflow_id).result()
        return await original(self, tool_id, **kwargs)

    monkeypatch.setattr(AgentClient, "approve_tool", beaten)
    decide = kinds(outward)[FLOW_DECIDE]
    if one["approved"]:
        # The denial on record stopped the call.
        assert (await operate(outward, decide, asking(run, call_id, two)))["outcome"] == "denied"
        stands = row_of(run, call_id, two)
    else:
        # The run closed under the send: the call moved on (#7822), not a raw RPC error.
        with pytest.raises(ApiError) as err:
            await operate(outward, decide, asking(run, call_id, two))
        assert (err.value.status, err.value.type) == (409, STALE_ENTRY)
        stands = first
    assert await on_record(outward, run, call_id) == as_record(stands)
    assert api.sent == []


async def test_a_take_over_that_never_lands_leaves_no_row(
    outward: Outward, api: FakeApi, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Neither decision reached the run, so a later one is the first again."""
    run, call_id = await parked(outward)
    await lost(outward, run, call_id, APPROVE)
    original = AgentClient.approve_tool

    async def fails(self: AgentClient, *args: Any, **kwargs: Any) -> Any:
        raise LOST

    decide = kinds(outward)[FLOW_DECIDE]
    monkeypatch.setattr(AgentClient, "approve_tool", fails)
    with pytest.raises(RPCError):
        await operate(outward, decide, asking(run, call_id, DENY))
    assert await on_record(outward, run, call_id) is None
    monkeypatch.setattr(AgentClient, "approve_tool", original)
    await operate(outward, decide, asking(run, call_id, APPROVE))
    await ended_as(outward, api, run, call_id, approved=True)


async def test_a_reset_leaves_the_old_row_and_the_call_is_decided_again(
    outward: Outward, api: FakeApi
) -> None:
    run, call_id = await parked(outward)
    first = await lost(outward, run, call_id, APPROVE)
    decide = kinds(outward)[FLOW_DECIDE]
    env = ActivityEnvironment(client=outward.client)
    request = asking(run, call_id, DENY)
    checked = await env.run(decide.check, request)
    waited = await point_after(outward, run, run.steps[0].history_length)
    # Decided another way, and that undone: the call waits in the new execution too.
    client = AgentClient(outward.client, run.workflow_id)
    await client.approve_tool(call_id, approved=False, update_id="other")
    await outward.row(run.id, lambda r: [w.kind for w in r.waiting_on] == ["answer"])
    await reset(outward, run, await point_after(outward, run, waited))
    after = await outward.row(run.id, lambda r: r.workflow_run_id != run.workflow_run_id)
    assert [w.call_id for w in after.waiting_on] == [call_id]
    with pytest.raises(ApiError) as err:
        await env.run(decide.run, request, checked)
    assert (err.value.status, err.value.type) == (409, STALE_ENTRY)
    assert await on_record(outward, run, call_id) == as_record(first)
    # The first decision was the old execution's: this one is the new one's first.
    await operate(outward, decide, request)
    await ended_as(outward, api, after, call_id, approved=False)
    assert await on_record(outward, after, call_id) == as_record(row_of(after, call_id, DENY))
    assert await on_record(outward, run, call_id) == as_record(first)


# -- another input of the same call --------------------------------------------------


async def proposed(outward: Outward, api: FakeApi) -> tuple[Run, str, dict[str, Any], Decision]:
    """A run whose print of five copies carries a proposal of three: the approval of the
    proposal, and its row."""
    escalations = Escalations(outward, api)
    run_id = await outward.run(
        guarded(PRINT_FIVE, "await wait_for_human('Done?', 600)"),
        grant=grant({"fn": "queue_print", "max_prints": 2}),
        started_by=STARTER,
    )
    call_id = await outward.approval(run_id)
    await escalations(run_id, call_id, "narrow", input={**PLAN, "copies": 3})
    run = await outward.row(run_id, lambda r: [w.hop for w in r.waiting_on] == ["person"])
    held = await outward.store.get_proposal(request_id(run, call_id))
    assert held is not None
    body = {"approved": True, "proposal": True, "proposal_hash": held.input_hash}
    row = row_of(
        run,
        call_id,
        APPROVE,
        response={"args": held.args, "narrowed_by": held.proposed_by},
        input_hash=held.input_hash,
    )
    return run, call_id, body, row


async def copies(outward: Outward, api: FakeApi, run: Run, call_id: str) -> list[int]:
    """What the call printed."""
    await settled(outward, run, call_id)
    return [body["copies"] for body, _ in api.to(PATH)]


async def test_a_narrowed_approval_that_never_landed_is_given_again(
    outward: Outward, api: FakeApi
) -> None:
    run, call_id, body, row = await proposed(outward, api)
    await stuck(outward, row, body)
    await operate(outward, kinds(outward)[FLOW_DECIDE], asking(run, call_id, body))
    assert await copies(outward, api, run, call_id) == [3]
    assert await on_record(outward, run, call_id) == as_record(row)


@pytest.mark.parametrize("late", [False, True], ids=["lost", "late"])
async def test_a_narrowed_approval_takes_over_one_of_the_call_as_parked(
    outward: Outward, api: FakeApi, monkeypatch: pytest.MonkeyPatch, late: bool
) -> None:
    run, call_id, body, row = await proposed(outward, api)
    first = await lost(outward, run, call_id, APPROVE)
    if late:
        await lands(outward, monkeypatch, first)
    result = await operate(outward, kinds(outward)[FLOW_DECIDE], asking(run, call_id, body))
    assert result["outcome"] == "approved"
    # What ran is what is on record, whichever Update let the call through.
    assert await copies(outward, api, run, call_id) == [3]
    assert await on_record(outward, run, call_id) == as_record(row)


@pytest.mark.parametrize("late", [False, True], ids=["lost", "late"])
async def test_an_approval_of_the_call_as_parked_takes_over_a_narrowed_one(
    outward: Outward, api: FakeApi, monkeypatch: pytest.MonkeyPatch, late: bool
) -> None:
    run, call_id, body, row = await proposed(outward, api)
    await stuck(outward, row, body)
    if late:
        await lands(outward, monkeypatch, row)
    result = await operate(outward, kinds(outward)[FLOW_DECIDE], asking(run, call_id, APPROVE))
    assert result["outcome"] == "approved"
    assert await copies(outward, api, run, call_id) == [5]
    assert await on_record(outward, run, call_id) == as_record(row_of(run, call_id, APPROVE))


async def test_a_narrowed_approval_that_lands_after_a_denial_took_it_over_runs_nothing(
    outward: Outward, api: FakeApi, monkeypatch: pytest.MonkeyPatch
) -> None:
    run, call_id, body, row = await proposed(outward, api)
    await stuck(outward, row, body)
    await lands(outward, monkeypatch, row)
    await operate(outward, kinds(outward)[FLOW_DECIDE], asking(run, call_id, DENY))
    assert await copies(outward, api, run, call_id) == []
    assert await on_record(outward, run, call_id) == as_record(row_of(run, call_id, DENY))


async def test_a_narrowed_approval_whose_row_was_undone_runs_nothing(
    outward: Outward, api: FakeApi, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Its Update was on its way when Temporal said that it had none."""
    run, call_id, body, row = await proposed(outward, api)
    original = AgentClient.approve_tool

    async def fails(self: AgentClient, *args: Any, **kwargs: Any) -> Any:
        raise LOST

    monkeypatch.setattr(AgentClient, "approve_tool", fails)
    with pytest.raises(RPCError):
        await operate(outward, kinds(outward)[FLOW_DECIDE], asking(run, call_id, body))
    assert await on_record(outward, run, call_id) is None
    await original(
        AgentClient(outward.client, run.workflow_id),
        call_id,
        approved=True,
        update_id=await decision_update_id(Keys(), row),
    )
    assert await copies(outward, api, run, call_id) == []


async def test_two_decisions_share_no_update(outward: Outward) -> None:
    run, call_id = await parked(outward)
    rows = [
        row_of(run, call_id, APPROVE),
        row_of(run, call_id, APPROVE, input_hash="h1"),
        row_of(run, call_id, APPROVE, input_hash="h2"),
        row_of(run, call_id, APPROVE, input_hash="h2", response={"args": {"n": 1}}),
        row_of(run, call_id, {"approved": False}),
        row_of(run, call_id, DENY),
        row_of(run, call_id, DENY, responder=f"session:{uuid.uuid4()}"),
    ]
    ids = [await decision_update_id(Keys(), row) for row in rows]
    assert len(set(ids)) == len(rows)
    assert all(i.startswith(request_id(run, call_id) + ":") for i in ids)
    # As jsonb gives it back.
    as_sent = rows[3].model_copy(update={"response": {"args": {"n": 1.0}}})
    assert await decision_update_id(Keys(), as_sent) == ids[3]
