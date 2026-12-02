"""#9444: Pomerium's signed identity. The settings are stored only and a person's to change;
with them on, a browser with no session whose header verifies is a person signed in."""

from __future__ import annotations

import json
from typing import Any

import pytest
from fastapi.testclient import TestClient

from scadbuddy.auth.front_door import HEADER, FrontDoor
from scadbuddy.auth.gate import AuthGate
from tests.auth.front_door_vectors import JWKS, LIVE, OWNER, SETTINGS

pytestmark = pytest.mark.requires_postgres

AGENT = {"X-ScadBuddy-Agent-Author": "token:p1", "X-ScadBuddy-Agent-Author-Session": "s1"}
PATH = "/api/v1/settings"
ON: dict[str, Any] = {
    "front_door_identity": True,
    "front_door_issuer": SETTINGS.issuer,
    "front_door_audience": SETTINGS.audience,
    "front_door_jwks_url": SETTINGS.jwks_url,
    "front_door_people": [" Owner@Example.com = " + OWNER, "other@example.com"],
}


def test_off_and_unset_until_a_person_saves_them(client: TestClient) -> None:
    view = client.get(PATH).json()
    assert view["front_door_identity"] is False
    assert view["front_door_issuer"] is None
    assert view["front_door_people"] == []
    assert view["docs"]["front_door_identity"]["title"] == "Trust the front door's signed identity"
    assert client.put(PATH, json=ON).status_code == 200
    view = client.get(PATH).json()
    assert view["front_door_identity"] is True
    # Each email in lower case, once, with its principal when it names one.
    assert view["front_door_people"] == ["owner@example.com=" + OWNER, "other@example.com"]
    assert client.put(PATH, json=dict.fromkeys(ON)).status_code == 200
    assert client.get(PATH).json()["front_door_identity"] is False


@pytest.mark.parametrize("name", sorted(ON))
def test_an_agent_changes_none_of_them(client: TestClient, name: str) -> None:
    refused = client.put(PATH, json={name: ON[name]}, headers=AGENT)
    assert refused.status_code == 403
    assert refused.json()["type"].endswith("person_only")


@pytest.mark.parametrize(
    "body",
    [
        {"front_door_jwks_url": "http://authenticate.sso.example/jwks.json"},
        {"front_door_jwks_url": "https://user:pw@authenticate.sso.example/jwks.json"},
        {"front_door_people": ["not an email"]},
        {"front_door_people": ["a@example.com="]},
        {"front_door_people": ["a@example.com=user x"]},
        {"front_door_issuer": ""},
    ],
)
def test_bad_values_are_a_422(client: TestClient, body: dict[str, object]) -> None:
    assert client.put(PATH, json=body).status_code == 422


def test_a_verified_header_is_a_person_signed_in(client: TestClient) -> None:
    _fake_fetch(client)
    session = "/api/v1/auth/session"
    assert client.get(session, headers={HEADER: LIVE}).json()["signed_in"] is False
    assert client.put(PATH, json=ON).status_code == 200
    body = client.get(session, headers={HEADER: LIVE}).json()
    assert body["signed_in"] is True
    assert body["kind"] == "front_door"
    assert body["user"] == {"principal": OWNER, "name": "The Owner", "email": "owner@example.com"}
    # A forged header is no one.
    forged = LIVE[:-6] + "AAAAAA"
    assert client.get(session, headers={HEADER: forged}).json()["signed_in"] is False
    # Turned off, the same header is no one.
    assert client.put(PATH, json={"front_door_identity": False}).status_code == 200
    assert client.get(session, headers={HEADER: LIVE}).json()["signed_in"] is False


def _fake_fetch(client: TestClient) -> None:
    """The app's gate reads the test JWKS instead of the network."""
    client.get(PATH)  # builds the middleware stack
    stack = client.app.middleware_stack  # type: ignore[attr-defined]
    while stack is not None and not isinstance(stack, AuthGate):
        stack = getattr(stack, "app", None)
    assert stack is not None and stack.front_door is not None
    door = stack.front_door()
    assert isinstance(door, FrontDoor)
    door._fetch = lambda _url: json.dumps(JWKS).encode()
