"""A run's grant through the routes (#2481, plan 2026-10-11-flow-grants-and-git.md Task
A2): a browser start's grant is approved, an agent's is requested; only the browser
approves or declines one; the browser or the starter revokes it, once."""

from __future__ import annotations

import json
import threading
import uuid
from datetime import UTC, datetime, timedelta
from typing import Any

import psycopg
import pytest
from fastapi.testclient import TestClient

from scadbuddy.api.flows import BUILTIN_GRANT_TOOLS, FLOW_NAMESPACE
from scadbuddy.flows.repository import FlowHistory
from tests.api.conftest import FakeAgentTools
from tests.api.test_crud_agent_cost import token
from tests.api.test_customers import create as create_customer
from tests.api.test_flows import AGENT, register, script, settings, start, until
from tests.api.test_orders import create_order

__all__ = ["settings"]

pytestmark = [pytest.mark.requires_postgres, pytest.mark.requires_temporal]

WAITS = script("await wait_for_human('Go on?', 600)")


def grant(*rules: dict[str, Any], hours: float = 24, **fields: Any) -> dict[str, Any]:
    expires = datetime.now(UTC) + timedelta(hours=hours)
    return {"expires_at": expires.isoformat(), "rules": list(rules), **fields}


def started(client: TestClient, key: str, body: dict[str, Any], **headers: str) -> str:
    definition = register(client, WAITS)
    response = client.post(
        f"/api/v1/workflows/{definition['id']}/runs",
        headers={"Idempotency-Key": key, **headers},
        json=body,
    )
    assert response.status_code == 202, response.text
    run_id: str = response.json()["id"]
    until(client, run_id, lambda v: v["status"] == "waiting")
    return run_id


def view_grant(client: TestClient, run_id: str) -> Any:
    return client.get(f"/api/v1/workflow-runs/{run_id}").json()["grant"]


def test_a_browser_start_approves_its_grant(client: TestClient) -> None:
    run_id = started(client, "b", {"grant": grant({"fn": "queue_print", "printers": [3]})})
    shown = view_grant(client, run_id)
    assert (shown["status"], shown["approved_by"]) == ("approved", "browser")
    assert shown["spec"]["rules"] == [
        {
            "fn": "queue_print",
            "tool": None,
            "printers": [3],
            "models": None,
            "library_files": None,
            "max_prints": None,
            "max_filament_g": None,
            "max_calls": None,
            "args": None,
            "orders": None,
        }
    ]
    assert shown["in_force"] is True and shown["uses"] == []


def test_a_run_started_without_a_grant_has_none(client: TestClient) -> None:
    run_id = started(client, "none", {})
    assert view_grant(client, run_id) is None


def test_an_invalid_grant_is_refused_and_starts_nothing(client: TestClient) -> None:
    definition = register(client, WAITS)
    for bad in (
        grant({"fn": "tool", "tool": "get_model"}),
        grant({"fn": "queue_print"}, hours=24 * 7 + 1),
        grant({"fn": "arrange", "printers": [3]}),
    ):
        response = client.post(
            f"/api/v1/workflows/{definition['id']}/runs",
            headers={"Idempotency-Key": "bad"},
            json={"grant": bad},
        )
        assert response.status_code == 422, response.text
        body = response.json()
        assert body["type"] == "https://scadbuddy.dev/problems/flow-grant-invalid"
        assert body["problems"]
    assert client.get("/api/v1/workflow-runs").json() == []


@pytest.mark.parametrize("tool", ["invoice_confirm", "invoice_receive_owed"])
def test_invoice_confirm_is_granted_only_to_the_builtins_own_version(
    client: TestClient, agent_tools: FakeAgentTools, tool: str
) -> None:
    """#8774 ruling T8-4: a version a person wrote, even under the built-in's name, gets
    no grant of `invoice_confirm`, at the start or at an approval."""
    agent_tools.tiers = {tool: "outward"}
    confirm = {"fn": "tool", "tool": tool, "max_calls": 1}
    definition = register(client, WAITS)
    response = client.post(
        f"/api/v1/workflows/{definition['id']}/runs",
        headers={"Idempotency-Key": "ic"},
        json={"grant": grant(confirm)},
    )
    assert response.status_code == 422, response.text
    body = response.json()
    assert body["type"] == "https://scadbuddy.dev/problems/flow-grant-invalid"
    assert f"{tool} is granted only to the built-in flow" in json.dumps(body["problems"])
    assert client.get("/api/v1/workflow-runs").json() == []
    # An agent's request is only a proposal; the person's approval is refused the same.
    run_id = started(client, "ic-agent", {"grant": grant({"fn": "queue_print"})}, **AGENT)
    approve = client.post(
        f"/api/v1/workflow-runs/{run_id}/grant/approve", json={"spec": grant(confirm)}
    )
    assert approve.status_code == 422, approve.text
    assert view_grant(client, run_id)["status"] == "requested"


def test_a_run_from_a_run_never_inherits_invoice_confirm_for_another_version(
    client: TestClient,
    agent_tools: FakeAgentTools,
    pg_conninfo: str,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """#9866: a run started from a run with no grant of its own inherits the parent's
    grant, so a rule kept for a built-in flow refuses the start (422, no run) unless the
    child's version is the built-in's own."""
    agent_tools.tiers = {"invoice_confirm": "outward"}
    parent = started(client, "ip", {"grant": grant({"fn": "queue_print"})})
    confirm = {"fn": "tool", "tool": "invoice_confirm", "max_calls": 1}
    with psycopg.connect(pg_conninfo) as conn:
        conn.execute(
            "UPDATE flow_grants SET spec = jsonb_set(spec, '{rules}', %s::jsonb) WHERE run_id = %s",
            (json.dumps([confirm]), parent),
        )
    from_parent = {"X-ScadBuddy-Agent-Author": "browser", "X-ScadBuddy-Flow-Run": parent}
    definition = register(client, WAITS)
    refused = client.post(
        f"/api/v1/workflows/{definition['id']}/runs",
        headers={"Idempotency-Key": "ic-child", **from_parent},
        json={},
    )
    assert refused.status_code == 422, refused.text
    assert refused.json()["type"] == "https://scadbuddy.dev/problems/flow-grant-invalid"
    assert "invoice_confirm is granted only to the built-in flow" in refused.text
    assert [r["id"] for r in client.get("/api/v1/workflow-runs").json()] == [parent]
    # The built-in's own version (here: one whose author is taken for the built-in's).
    monkeypatch.setitem(BUILTIN_GRANT_TOOLS, "invoice_confirm", definition["created_by"])
    child = started(client, "ic-child-2", {}, **from_parent)
    assert view_grant(client, child)["spec"]["rules"][0]["tool"] == "invoice_confirm"


def test_a_grant_names_a_tool_the_agent_raised_to_outward_in_settings(
    client: TestClient, agent_tools: FakeAgentTools
) -> None:
    """#2704: a grant's tools are checked as the agent resolves them now, with no file
    anywhere: a read tool Settings raised to outward may be granted, at the start and at
    an approval; one the agent does not have, or holds at read, may not."""
    send = {"fn": "tool", "tool": "get_model"}
    definition = register(client, WAITS)
    start = f"/api/v1/workflows/{definition['id']}/runs"
    agent_tools.tiers = {"get_model": "read"}
    refused = client.post(start, headers={"Idempotency-Key": "g0"}, json={"grant": grant(send)})
    assert refused.status_code == 422, refused.text
    agent_tools.tiers = {"get_model": "outward"}
    started(client, "g1", {"grant": grant(send)})
    run_id = started(client, "g2", {"grant": grant({"fn": "queue_print"})}, **AGENT)
    agent_tools.tiers = {}
    gone = client.post(f"/api/v1/workflow-runs/{run_id}/grant/approve", json={"spec": grant(send)})
    assert gone.status_code == 422, gone.text
    agent_tools.tiers = {"get_model": "outward"}
    approved = client.post(
        f"/api/v1/workflow-runs/{run_id}/grant/approve", json={"spec": grant(send)}
    )
    assert approved.status_code == 200, approved.text


def test_an_agent_that_does_not_answer_refuses_a_start_and_an_approval(
    client: TestClient, agent_tools: FakeAgentTools
) -> None:
    """No fallback: without the agent's answer nothing says what its tools are."""
    run_id = started(client, "u1", {"grant": grant({"fn": "queue_print"})}, **AGENT)
    definition = register(client, WAITS)
    agent_tools.down = True
    response = client.post(
        f"/api/v1/workflows/{definition['id']}/runs", headers={"Idempotency-Key": "u2"}, json={}
    )
    assert response.status_code == 503, response.text
    approve = client.post(f"/api/v1/workflow-runs/{run_id}/grant/approve")
    assert approve.status_code == 503, approve.text
    assert view_grant(client, run_id)["status"] == "requested"


def test_an_agents_grant_is_requested_and_only_the_browser_decides_it(
    client: TestClient,
) -> None:
    run_id = started(client, "a", {"grant": grant({"fn": "queue_print"})}, **AGENT)
    shown = view_grant(client, run_id)
    assert (shown["status"], shown["in_force"]) == ("requested", False)
    assert shown["requested_by"] == {"kind": "agent", "principal": "token:p1", "session": "s1"}
    for action in ("approve", "decline"):
        refused = client.post(f"/api/v1/workflow-runs/{run_id}/grant/{action}", headers=AGENT)
        assert refused.status_code == 403
        assert refused.json()["type"] == "https://scadbuddy.dev/problems/flow-grant-browser-only"
    # The person edits it as they approve it: the request was only a proposal.
    edited = grant({"fn": "queue_print", "max_prints": 2}, ask_starter_session=True)
    approved = client.post(
        f"/api/v1/workflow-runs/{run_id}/grant/approve",
        json={"spec": edited, "ask_starter_session": False},
    )
    assert approved.status_code == 200, approved.text
    body = approved.json()
    assert (body["status"], body["approved_by"]) == ("approved", "browser")
    assert body["spec"]["rules"][0]["max_prints"] == 2
    assert body["spec"]["ask_starter_session"] is False
    again = client.post(f"/api/v1/workflow-runs/{run_id}/grant/approve")
    assert again.status_code == 409
    assert again.json()["type"] == "https://scadbuddy.dev/problems/flow-grant-state"


def test_an_approval_rechecks_the_expiry(client: TestClient) -> None:
    run_id = started(client, "x", {"grant": grant({"fn": "queue_print"})}, **AGENT)
    late = grant({"fn": "queue_print"}, hours=24 * 8)
    response = client.post(f"/api/v1/workflow-runs/{run_id}/grant/approve", json={"spec": late})
    assert response.status_code == 422
    assert view_grant(client, run_id)["status"] == "requested"


def test_a_declined_grant_stays_declined(client: TestClient) -> None:
    run_id = started(client, "d", {"grant": grant({"fn": "queue_print"})}, **AGENT)
    assert client.post(f"/api/v1/workflow-runs/{run_id}/grant/decline").status_code == 200
    assert view_grant(client, run_id)["status"] == "declined"
    assert client.post(f"/api/v1/workflow-runs/{run_id}/grant/approve").status_code == 409


def test_the_starter_or_the_browser_revokes_once(client: TestClient) -> None:
    run_id = started(client, "r", {"grant": grant({"fn": "queue_print"})}, **AGENT)
    other = {"X-ScadBuddy-Agent-Author": "token:p2"}
    refused = client.post(f"/api/v1/workflow-runs/{run_id}/grant/revoke", headers=other)
    assert refused.status_code == 403
    revoked = client.post(f"/api/v1/workflow-runs/{run_id}/grant/revoke", headers=AGENT)
    assert revoked.status_code == 200, revoked.text
    body = revoked.json()
    assert body["revoked_by"] == "agent token:p1" and body["in_force"] is False
    assert client.post(f"/api/v1/workflow-runs/{run_id}/grant/revoke").status_code == 409
    # Revoked is final: it is never approved after.
    assert client.post(f"/api/v1/workflow-runs/{run_id}/grant/approve").status_code == 409


def test_an_agent_cannot_revoke_a_browser_runs_grant(client: TestClient) -> None:
    run_id = started(client, "rb", {"grant": grant({"fn": "queue_print"})})
    response = client.post(f"/api/v1/workflow-runs/{run_id}/grant/revoke", headers=AGENT)
    assert response.status_code == 403
    assert client.post(f"/api/v1/workflow-runs/{run_id}/grant/revoke").status_code == 200


def test_grant_routes_for_a_run_with_no_grant_are_404(client: TestClient) -> None:
    run_id = started(client, "n", {})
    for action in ("approve", "decline", "revoke"):
        assert client.post(f"/api/v1/workflow-runs/{run_id}/grant/{action}").status_code == 404


def test_the_run_view_lists_the_grants_uses(client: TestClient, pg_conninfo: str) -> None:
    run_id = started(client, "u", {"grant": grant({"fn": "queue_print", "max_prints": 4})})
    grant_id = view_grant(client, run_id)["id"]
    with psycopg.connect(pg_conninfo) as conn:
        conn.execute(
            "INSERT INTO flow_grant_uses (request_id, grant_id, run_id, fn, input_hash,"
            " rule_index, prints) VALUES ('flow:x:y:z', %s, %s, 'queue_print', 'h', 0, 2)",
            (grant_id, run_id),
        )
        conn.execute(
            """UPDATE flow_grants SET used = '{"0": {"prints": 2, "filament_g": 0, "calls": 1}}'"""
            " WHERE id = %s",
            (grant_id,),
        )
    shown = view_grant(client, run_id)
    assert shown["used"] == {"0": {"prints": 2, "filament_g": 0, "calls": 1}}
    [use] = shown["uses"]
    assert (use["fn"], use["prints"], use["rule_index"]) == ("queue_print", 2, 0)
    assert "input_hash" not in use


def test_a_repeated_start_keeps_the_first_grant(client: TestClient) -> None:
    definition = register(client, WAITS)
    first = start(client, definition["id"], "same", grant=grant({"fn": "queue_print"}))
    run_id = first.json()["id"]
    until(client, run_id, lambda v: v["status"] == "waiting")
    again = start(client, definition["id"], "same", grant=grant({"fn": "arrange"}))
    assert again.status_code == 200
    assert view_grant(client, run_id)["spec"]["rules"][0]["fn"] == "queue_print"


def test_a_naive_expiry_is_refused_not_a_server_error(client: TestClient) -> None:
    """Review of #2643: an expiry with no offset is a 422, never a 500."""
    definition = register(client, WAITS)
    naive = (datetime.now(UTC) + timedelta(hours=1)).replace(tzinfo=None).isoformat()
    body = {"grant": {"expires_at": naive, "rules": [{"fn": "queue_print"}]}}
    response = client.post(
        f"/api/v1/workflows/{definition['id']}/runs", headers={"Idempotency-Key": "nv"}, json=body
    )
    assert response.status_code == 422, response.text
    run_id = started(client, "nv2", {"grant": grant({"fn": "queue_print"})}, **AGENT)
    approve = client.post(
        f"/api/v1/workflow-runs/{run_id}/grant/approve",
        json={"spec": {"expires_at": naive, "rules": [{"fn": "queue_print"}]}},
    )
    assert approve.status_code == 422, approve.text


def test_an_agent_with_no_principal_never_revokes(client: TestClient, pg_conninfo: str) -> None:
    """Review of #2643: no principal on either side is no match."""
    run_id = started(client, "np", {"grant": grant({"fn": "queue_print"})}, **AGENT)
    with psycopg.connect(pg_conninfo) as conn:
        conn.execute(
            """UPDATE flow_grants SET requested_by = '{"kind": "agent", "principal": null}'"""
            " WHERE run_id = %s",
            (run_id,),
        )
    # An empty author is refused before the route (400); a named one never matches none.
    unnamed = {"X-ScadBuddy-Agent-Author": ""}
    response = client.post(f"/api/v1/workflow-runs/{run_id}/grant/revoke", headers=unnamed)
    assert response.status_code == 400, response.text
    response = client.post(f"/api/v1/workflow-runs/{run_id}/grant/revoke", headers=AGENT)
    assert response.status_code == 403, response.text


def test_a_repeated_key_answers_its_run_after_the_grant_expired(
    client: TestClient, pg_conninfo: str
) -> None:
    """Review of #2643: the repeat answers before the grant is validated again."""
    definition = register(client, WAITS)
    first = start(client, definition["id"], "late", grant=grant({"fn": "queue_print"}))
    run_id = first.json()["id"]
    until(client, run_id, lambda v: v["status"] == "waiting")
    # As if its row were not yet written: only its execution answers the repeat.
    with psycopg.connect(pg_conninfo) as conn:
        conn.execute("DELETE FROM workflow_runs WHERE id = %s", (run_id,))
    again = start(client, definition["id"], "late", grant=grant({"fn": "queue_print"}, hours=-1))
    assert again.status_code == 200, again.text
    assert again.json()["repeated"] is True


def stale_grant(pg_conninfo: str, run_id: str) -> None:
    with psycopg.connect(pg_conninfo) as conn:
        conn.execute(
            "INSERT INTO flow_grants (id, run_id, status, spec, requested_by, approved_by,"
            " approved_at, expires_at) VALUES (%s, %s, 'approved', %s, '{}', 'browser',"
            " now(), now() + interval '1 hour')",
            (f"stale-{run_id}", run_id, json.dumps(grant({"fn": "queue_print"}))),
        )


def run_of(definition: dict[str, Any], key: str) -> str:
    return str(uuid.uuid5(FLOW_NAMESPACE, f"{definition['id']}:{definition['version']}:{key}"))


def test_a_start_that_failed_leaves_no_grant_for_its_retry(
    client: TestClient, pg_conninfo: str
) -> None:
    """Review of #2643: a grant inserted by a start that never started its run is replaced
    by the retry's (or removed, when the retry sends none), never silently kept."""
    definition = register(client, WAITS)
    run_id = run_of(definition, "k")
    stale_grant(pg_conninfo, run_id)
    response = start(client, definition["id"], "k", grant=grant({"fn": "arrange"}))
    assert response.status_code == 202, response.text
    until(client, run_id, lambda v: v["status"] == "waiting")
    shown = view_grant(client, run_id)
    assert shown["id"] != f"stale-{run_id}" and shown["spec"]["rules"][0]["fn"] == "arrange"
    other = register(client, WAITS)
    bare = run_of(other, "k2")
    stale_grant(pg_conninfo, bare)
    assert start(client, other["id"], "k2").status_code == 202
    until(client, bare, lambda v: v["status"] == "waiting")
    assert view_grant(client, bare) is None


def test_a_browser_started_runs_call_starts_a_linked_run(client: TestClient) -> None:
    """Review of #5668: a run the anonymous browser user started (`started_by` with no
    principal) makes its calls as `browser`, as the agent derives it; its
    `start_flow_run` starts a linked child, never a 409."""
    parent = started(client, "bp", {"grant": grant({"fn": "queue_print"})})
    from_parent = {"X-ScadBuddy-Agent-Author": "browser", "X-ScadBuddy-Flow-Run": parent}
    child = started(client, "bc", {}, **from_parent)
    view = client.get(f"/api/v1/workflow-runs/{child}").json()
    assert view["run"]["parent_run_id"] == parent
    assert view["grant"]["status"] == "requested"
    # Another principal still cannot name it.
    definition = register(client, WAITS)
    refused = client.post(
        f"/api/v1/workflows/{definition['id']}/runs",
        headers={
            "Idempotency-Key": "bc-other",
            "X-ScadBuddy-Agent-Author": "token:t9",
            "X-ScadBuddy-Flow-Run": parent,
        },
        json={},
    )
    assert refused.status_code == 409, refused.text


def test_an_agents_run_from_a_run_is_linked_and_only_requests_its_grant(
    client: TestClient,
) -> None:
    """#4252 (orders spec §7.2, §7.4): the run an agent's call names
    (`X-ScadBuddy-Flow-Run`) is the new run's parent, and the parent's grant, narrowed to
    the order, is only requested: an agent credential (or no credential, in any auth mode)
    never inherits an approval (security review). A name that is no run of the caller's
    is refused."""
    body = {"grant": grant({"fn": "queue_print", "orders": "any"})}
    parent = started(client, "p", body, **AGENT)
    approved = client.post(f"/api/v1/workflow-runs/{parent}/grant/approve")
    assert approved.status_code == 200, approved.text
    from_parent = {**AGENT, "X-ScadBuddy-Flow-Run": parent}
    order = create_order(client, create_customer(client)["id"])["id"]
    child = started(client, "c", {"order_id": order}, **from_parent)
    view = client.get(f"/api/v1/workflow-runs/{child}").json()
    assert (view["run"]["parent_run_id"], view["run"]["order_id"]) == (parent, order)
    assert (view["grant"]["status"], view["grant"]["approved_by"]) == ("requested", None)
    assert view["grant"]["in_force"] is False and view["grant"]["parent_grant_id"] is not None
    assert view["grant"]["spec"]["rules"][0]["orders"] == [order]
    listed = client.get("/api/v1/workflow-runs", params={"order_id": order}).json()
    assert [r["id"] for r in listed] == [child]
    definition = register(client, WAITS)
    # Review of #5668: a run is never linked to an order that does not exist.
    missing = client.post(
        f"/api/v1/workflows/{definition['id']}/runs",
        headers={"Idempotency-Key": "no-order", **from_parent},
        json={"order_id": "no-such-order"},
    )
    assert missing.status_code == 422, missing.text
    for named, headers in (
        (str(uuid.uuid4()), AGENT),  # no such run
        (parent, {**AGENT, "X-ScadBuddy-Agent-Author": "token:p2"}),  # another principal's
    ):
        refused = client.post(
            f"/api/v1/workflows/{definition['id']}/runs",
            headers={"Idempotency-Key": f"bad-{named}", **headers, "X-ScadBuddy-Flow-Run": named},
            json={},
        )
        assert refused.status_code == 409, refused.text


def test_the_grant_requests_list_a_requested_grant_until_it_is_decided(
    client: TestClient,
) -> None:
    """#6399: the bell's and Activity's "Needs you" read. An agent's request is listed with
    its run; a browser start's approved grant never is; a decision takes it off."""
    asked = started(client, "q1", {"grant": grant({"fn": "queue_print"})}, **AGENT)
    started(client, "q2", {"grant": grant({"fn": "queue_print"})})
    listed = client.get("/api/v1/flow-grant-requests")
    assert listed.status_code == 200, listed.text
    body = listed.json()
    assert [r["run_id"] for r in body["runs"]] == [asked]
    request = body["runs"][0]
    assert request["run_status"] == "waiting"
    assert request["started_by"]["kind"] == "agent"
    assert (request["grant"]["status"], request["grant"]["in_force"]) == ("requested", False)
    assert request["grant"]["requested_by"]["principal"] == "token:p1"
    # The agent's Web Push reads the same request by its grant's id (#6399).
    waiting = "/api/v1/internal/crud/agent/push/waiting"
    assert client.get(waiting, headers=token(client)).json() == {
        "requests": [
            {
                "id": f"run-grant:{request['grant']['id']}",
                "reason": "grant",
                "since": request["grant"]["created_at"],
            }
        ]
    }
    # Read as any flow read is: an agent sees the same list, and still cannot decide.
    assert client.get("/api/v1/flow-grant-requests", headers=AGENT).json()["runs"] == body["runs"]
    refused = client.post(f"/api/v1/workflow-runs/{asked}/grant/decline", headers=AGENT)
    assert refused.status_code == 403
    assert client.post(f"/api/v1/workflow-runs/{asked}/grant/decline").status_code == 200
    assert client.get("/api/v1/flow-grant-requests").json()["runs"] == []
    assert client.get(waiting, headers=token(client)).json() == {"requests": []}


def test_the_grant_requests_are_listed_without_names_when_the_share_stalls(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#11393: only the display names need the flows' share, so a share that does not answer
    costs only them, and the route does not wait for it."""
    asked = started(client, "t1", {"grant": grant({"fn": "queue_print"})}, **AGENT)
    named = client.patch("/api/v1/workflows/names/swap", json={"display_name": "Nightly swap"})
    assert named.status_code == 200, named.text

    def listed() -> list[tuple[str, str | None]]:
        response = client.get("/api/v1/flow-grant-requests")
        assert response.status_code == 200, response.text
        assert response.json()["runs_total"] == 1
        return [(r["run_id"], r["display_name"]) for r in response.json()["runs"]]

    assert listed() == [(asked, "Nightly swap")]
    answers = threading.Event()
    before = set(threading.enumerate())

    def stalled(_history: FlowHistory) -> None:
        assert answers.wait(30), "the route waited for the share"

    monkeypatch.setattr("scadbuddy.flows.definitions.DISPLAY_NAMES_TIMEOUT", 0.2)
    try:
        with monkeypatch.context() as patched:
            patched.setattr(FlowHistory, "revalidate", stalled)
            assert listed() == [(asked, None)]
    finally:
        answers.set()
        # The released reader reads on: let it end before the app's store closes under it.
        for thread in threading.enumerate():
            if thread not in before and thread.name == "flow-names":
                thread.join(30)


def test_the_push_route_lists_only_requests_young_enough_to_push(
    client: TestClient, pg_conninfo: str
) -> None:
    """#6399: the agent pushes a request in its first 24 h only, so the route lists no older
    one, and older ones never crowd a new one out of its page. The UI's list keeps them."""
    old = started(client, "w1", {"grant": grant({"fn": "queue_print"})}, **AGENT)
    new = started(client, "w2", {"grant": grant({"fn": "queue_print"})}, **AGENT)
    with psycopg.connect(pg_conninfo) as conn:
        conn.execute(
            "UPDATE flow_grants SET created_at = now() - interval '25 hours' WHERE run_id = %s",
            (old,),
        )
    waiting = client.get("/api/v1/internal/crud/agent/push/waiting", headers=token(client))
    assert [r["id"] for r in waiting.json()["requests"]] == [
        f"run-grant:{view_grant(client, new)['id']}"
    ]
    listed = client.get("/api/v1/flow-grant-requests").json()
    # Newest first, with how many wait in all, so a page past the cap still says so.
    assert [r["run_id"] for r in listed["runs"]] == [new, old]
    assert (listed["runs_total"], listed["triggers_total"]) == (2, 0)


def test_the_grant_requests_list_the_newest_and_count_the_rest(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#6399: past the cap a new request is still listed (the oldest drop off), and the
    total says how many more wait."""
    monkeypatch.setattr("scadbuddy.api.flow_triggers.GRANT_REQUESTS_MAX", 1)
    started(client, "c1", {"grant": grant({"fn": "queue_print"})}, **AGENT)
    new = started(client, "c2", {"grant": grant({"fn": "queue_print"})}, **AGENT)
    listed = client.get("/api/v1/flow-grant-requests").json()
    assert [r["run_id"] for r in listed["runs"]] == [new]
    assert listed["runs_total"] == 2


@pytest.mark.usefixtures("waits_before_8062")
def test_the_grant_requests_leave_out_a_run_that_ended(client: TestClient) -> None:
    """A run that ended asks for nothing more, so its undecided grant is not listed."""
    asked = started(client, "e1", {"grant": grant({"fn": "queue_print"})}, **AGENT)
    assert [r["run_id"] for r in client.get("/api/v1/flow-grant-requests").json()["runs"]] == [
        asked
    ]
    view = until(client, asked, lambda v: v["status"] == "waiting" and v["pending"])
    answered = client.post(
        f"/api/v1/workflow-runs/{asked}/answer",
        json={"call_id": view["pending"][0]["call_id"], "answer": "yes"},
        headers={"Idempotency-Key": "e1-answer"},
    )
    assert answered.status_code == 200, answered.text
    until(client, asked, lambda v: v["status"] == "succeeded")
    assert client.get("/api/v1/flow-grant-requests").json()["runs"] == []


def test_a_notify_tasks_confirm_is_its_one_confirm_button() -> None:
    """#9889: a push shows a confirm action only for a schema of one boolean confirm field."""
    from scadbuddy.api.crud_agent_notify import confirm_of

    confirm = {"type": "boolean", "x-sb-widget": "confirm"}
    assert confirm_of({"properties": {"ok": {**confirm, "title": "Plate is clear"}}}) == (
        "ok",
        "Plate is clear",
    )
    assert confirm_of({"properties": {"ok": confirm}}) == ("ok", "ok")
    assert confirm_of({"properties": {"ok": confirm, "b": {"type": "string"}}}) is None
    assert confirm_of({"properties": {"ok": {"type": "boolean"}}}) is None
    assert confirm_of({"properties": {"ok": {**confirm, "type": "string"}}}) is None
    assert confirm_of({}) is None
