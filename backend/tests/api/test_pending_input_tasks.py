"""#9275: an entry the assistant parks on a person is a task with no run. Core's area
`pending-tasks` opens and closes it (tools/go/core/internal/pendingtasks, with its own tests);
here, the task routes list it, and an answer is checked against its form and kept on it for the
agent to hand to the entry, which no flow operation sees."""

from __future__ import annotations

import time
import uuid
from collections.abc import Iterator
from typing import Any

import psycopg
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from psycopg.types.json import Jsonb

from scadbuddy.api.deps import STATE_ATTR
from scadbuddy.auth.component import AUTH
from scadbuddy.auth.device_assertion import (
    DEVICE_ASSERTION_HEADER,
    ROUTE_ANSWER,
    mint_device_assertion,
)
from tests.api.test_flows import AGENT, settings

__all__ = ["settings"]

pytestmark = [pytest.mark.requires_postgres, pytest.mark.requires_temporal]

APPROVAL = {
    "type": "object",
    "properties": {"decision": {"type": "string", "enum": ["approve", "deny"]}},
    "required": ["decision"],
}
NOT_OPEN = "https://scadbuddy.dev/problems/tasks/not-open"


class Rows:
    def __init__(self, conninfo: str) -> None:
        self.conn = psycopg.connect(conninfo, autocommit=True)

    def entry(self, request_id: str = "approval:7c1f", state: str = "open") -> str:
        task_id = str(uuid.uuid4())
        self.conn.execute(
            "INSERT INTO tasks (id, run_id, source, source_id, title, schema, assignee, state,"
            " input_hash) VALUES (%s, NULL, 'pending_input', %s, 'Approve print_output?', %s,"
            " 'browser', %s, %s)",
            (task_id, request_id, Jsonb(APPROVAL), state, "a" * 64),
        )
        return task_id

    def task(self, task_id: str) -> tuple[Any, ...]:
        found = self.conn.execute(
            "SELECT state, answer, answered_by, responder, relayed_at FROM tasks WHERE id = %s",
            (task_id,),
        ).fetchone()
        assert found is not None
        return found

    def events(self, task_id: str) -> list[Any]:
        return [
            row[0]
            for row in self.conn.execute(
                "SELECT payload FROM events WHERE kind = 'task.changed'"
                " AND payload->>'task_id' = %s ORDER BY at",
                (task_id,),
            )
        ]


@pytest.fixture
def rows(client: TestClient, pg_conninfo: str) -> Iterator[Rows]:
    held = Rows(pg_conninfo)
    yield held
    held.conn.close()


def post(client: TestClient, task_id: str, answer: Any, **headers: str) -> Any:
    return client.post(
        f"/api/v1/tasks/{task_id}/answer",
        json={"answer": answer},
        headers={"Idempotency-Key": "k1", **headers},
    )


def test_an_entrys_task_is_listed_with_no_run(client: TestClient, rows: Rows) -> None:
    task_id = rows.entry()
    listed = client.get("/api/v1/tasks").json()["tasks"]
    [one] = [t for t in listed if t["id"] == task_id]
    assert (one["run_id"], one["source"], one["source_id"]) == (
        None,
        "pending_input",
        "approval:7c1f",
    )
    assert client.get(f"/api/v1/tasks/{task_id}").json()["run_id"] is None


def test_an_agent_neither_lists_nor_reads_an_entrys_task(client: TestClient, rows: Rows) -> None:
    task_id = rows.entry()
    listed = client.get("/api/v1/tasks", headers=AGENT).json()["tasks"]
    assert task_id not in [t["id"] for t in listed]
    response = client.get(f"/api/v1/tasks/{task_id}", headers=AGENT)
    assert response.status_code == 404, response.text


def test_a_persons_answer_is_kept_for_the_agent_and_announced(
    client: TestClient, rows: Rows
) -> None:
    task_id = rows.entry()
    response = post(client, task_id, {"decision": "approve"})
    assert response.status_code == 200, response.text
    assert response.json()["state"] == "answered"
    state, answer, by, responder, relayed = rows.task(task_id)
    assert (state, answer, by, responder, relayed) == (
        "answered",
        {"decision": "approve"},
        "browser",
        "browser",
        None,
    )
    [event] = rows.events(task_id)
    assert (event["run_id"], event["state"]) == (None, "answered")
    # The same answer again is the task as it stands; another one is 409.
    assert post(client, task_id, {"decision": "approve"}).status_code == 200
    again = post(client, task_id, {"decision": "deny"})
    assert again.status_code == 409, again.text
    assert again.json()["type"] == NOT_OPEN


def test_an_answer_that_is_not_the_form_is_422_and_the_task_stays_open(
    client: TestClient, rows: Rows
) -> None:
    task_id = rows.entry()
    response = post(client, task_id, {"decision": "maybe"})
    assert response.status_code == 422, response.text
    assert rows.task(task_id)[0] == "open"


def test_only_a_person_answers_an_entrys_task(client: TestClient, rows: Rows) -> None:
    task_id = rows.entry()
    response = post(client, task_id, {"decision": "approve"}, **AGENT)
    assert response.status_code == 403, response.text
    assert rows.task(task_id)[0] == "open"


def test_a_closed_entrys_task_is_409(client: TestClient, rows: Rows) -> None:
    task_id = rows.entry(state="cancelled")
    response = post(client, task_id, {"decision": "approve"})
    assert response.status_code == 409, response.text
    assert response.json()["state"] == "cancelled"


def test_a_device_answers_as_its_owner(client: TestClient, app: FastAPI, rows: Rows) -> None:
    task_id = rows.entry()
    key = getattr(app.state, STATE_ATTR).components.get(AUTH).device_assertion_key()
    assert key is not None
    device = "3f1c3a52-6a43-4d2b-9a3e-0d2f4f0b8c11"
    value = mint_device_assertion(
        key, ROUTE_ANSWER, device, task_id, "alice", int(time.time()) + 60
    )
    response = post(client, task_id, {"decision": "deny"}, **{DEVICE_ASSERTION_HEADER: value})
    assert response.status_code == 200, response.text
    _, _, by, responder, _ = rows.task(task_id)
    assert (by, responder) == (f"alice via device {device}", "alice")


def test_a_flows_task_still_needs_a_run(rows: Rows) -> None:
    with pytest.raises(psycopg.errors.CheckViolation):
        rows.conn.execute(
            "INSERT INTO tasks (id, run_id, title, schema) VALUES (%s, NULL, 't', '{}')",
            (str(uuid.uuid4()),),
        )
