"""#7471: `flow_answerers`, who besides a person may answer a flow's question. Only a
person changes it."""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

pytestmark = pytest.mark.requires_postgres

AGENT = {"X-ScadBuddy-Agent-Author": "token:p1", "X-ScadBuddy-Agent-Author-Session": "s1"}
TOKEN = "6f1c3a52-6a43-4d2b-9a3e-0d2f4f0b8c11"
SETTINGS = "/api/v1/settings"


def answerers(client: TestClient) -> list[str]:
    return list(client.get(SETTINGS).json()["flow_answerers"])


def test_flow_answerers_default_is_people_only(client: TestClient) -> None:
    assert answerers(client) == []


def test_a_person_sets_and_resets_flow_answerers(client: TestClient) -> None:
    body = {"flow_answerers": ["starter", f"token:{TOKEN}", "sessions", "starter"]}
    put = client.put(SETTINGS, json=body)
    assert put.status_code == 200
    assert put.json()["flow_answerers"] == ["starter", f"token:{TOKEN}", "sessions"]
    assert answerers(client) == ["starter", f"token:{TOKEN}", "sessions"]
    cleared = client.put(SETTINGS, json={"flow_answerers": None})
    assert cleared.status_code == 200 and cleared.json()["flow_answerers"] == []
    assert answerers(client) == []


def test_flow_answerers_has_no_reset(client: TestClient) -> None:
    # It does not follow the environment, so `reset` has nothing to put back.
    assert client.put(SETTINGS, json={"reset": ["flow_answerers"]}).status_code == 422


@pytest.mark.parametrize(
    "body",
    [
        {"flow_answerers": ["starter"]},
        {"flow_answerers": None},
        {"flow_answerers": []},
        {"reset": ["flow_answerers"]},
    ],
)
def test_an_agent_neither_sets_nor_resets_flow_answerers(
    client: TestClient, body: dict[str, object]
) -> None:
    client.put(SETTINGS, json={"flow_answerers": ["sessions"]})
    refused = client.put(SETTINGS, json=body, headers=AGENT)
    if "reset" in body:
        # The patch is refused as a body before the route runs.
        assert refused.status_code == 422
    else:
        assert refused.status_code == 403
        assert refused.json()["type"].endswith("person_only")
    assert answerers(client) == ["sessions"]


@pytest.mark.parametrize(
    "value",
    [
        "everyone",
        "token:",
        "token:x y",
        "grant:1",
        "token:6F1C3A52-6A43-4D2B-9A3E-0D2F4F0B8C11",
        "token:6f1c3a52",
        "starter ",
    ],
)
def test_an_unknown_answerer_is_refused(client: TestClient, value: str) -> None:
    refused = client.put(SETTINGS, json={"flow_answerers": [value]})
    assert refused.status_code == 422
    assert answerers(client) == []


def test_too_many_answerers_are_refused(client: TestClient) -> None:
    ids = [f"token:6f1c3a52-6a43-4d2b-9a3e-{n:012x}" for n in range(101)]
    assert client.put(SETTINGS, json={"flow_answerers": ids}).status_code == 422


def test_device_task_answers_defaults_on_and_can_be_turned_off(client: TestClient) -> None:
    """#8574: whether a paired phone may answer its owner's flow questions. On until a
    person turns it off; core reads the stored row (`devices/tasks.go`)."""
    assert client.get(SETTINGS).json()["device_task_answers"] is True
    put = client.put(SETTINGS, json={"device_task_answers": False})
    assert put.status_code == 200 and put.json()["device_task_answers"] is False
    assert client.get(SETTINGS).json()["device_task_answers"] is False
    cleared = client.put(SETTINGS, json={"device_task_answers": None})
    assert cleared.status_code == 200 and cleared.json()["device_task_answers"] is True


def test_an_agent_does_not_turn_device_task_answers_on(client: TestClient) -> None:
    client.put(SETTINGS, json={"device_task_answers": False})
    refused = client.put(SETTINGS, json={"device_task_answers": True}, headers=AGENT)
    assert refused.status_code == 403
    assert refused.json()["type"].endswith("person_only")
    assert client.get(SETTINGS).json()["device_task_answers"] is False


def test_a_person_sets_and_clears_the_away_address(client: TestClient) -> None:
    """#8709: the origin a paired phone tries away from home. Core reads the stored row at
    each claim (`devices/pair.go` `awayOrigin`); a trailing slash is dropped and the host is
    lower case, as core gives it."""
    assert client.get(SETTINGS).json()["device_away_url"] is None
    put = client.put(SETTINGS, json={"device_away_url": "https://ScadBuddy.Example.com/"})
    assert put.status_code == 200
    assert put.json()["device_away_url"] == "https://scadbuddy.example.com"
    cleared = client.put(SETTINGS, json={"device_away_url": None})
    assert cleared.status_code == 200 and cleared.json()["device_away_url"] is None


@pytest.mark.parametrize(
    "value",
    [
        "http://scadbuddy.example.com",
        "https://scadbuddy.example.com/app",
        "https://scadbuddy.example.com?x=1",
        "https://user@scadbuddy.example.com",
        "scadbuddy.example.com",
        # Go's `url.Parse` refuses these, so core would leave the origin out of every claim.
        "https://scadbuddy example.com",
        "https://scadbuddy.example.com:port",
        "https://scadbuddy%2eexample.com",
    ],
)
def test_an_away_address_that_is_no_https_origin_is_refused(client: TestClient, value: str) -> None:
    refused = client.put(SETTINGS, json={"device_away_url": value})
    assert refused.status_code == 422
    assert client.get(SETTINGS).json()["device_away_url"] is None


def test_an_agent_does_not_set_the_away_address(client: TestClient) -> None:
    refused = client.put(
        SETTINGS, json={"device_away_url": "https://elsewhere.example.com"}, headers=AGENT
    )
    assert refused.status_code == 403
    assert refused.json()["type"].endswith("person_only")
    assert client.get(SETTINGS).json()["device_away_url"] is None
