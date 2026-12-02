"""#9444: Pomerium's signed identity. The settings are stored only, and only a person signed in
with a ScadBuddy login or break-glass session changes them; with them on, a browser with no
session whose header verifies is a person signed in."""

from __future__ import annotations

import json
from typing import Any

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from scadbuddy.api.deps import STATE_ATTR
from scadbuddy.auth.component import AUTH
from scadbuddy.auth.front_door import HEADER, FrontDoor
from scadbuddy.auth.gate import SESSION_COOKIE, AuthGate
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


def _sign_in(client: TestClient, app: FastAPI, kind: str = "login") -> None:
    auth = getattr(app.state, STATE_ATTR).components.get(AUTH)
    token, _ = auth.sessions.create(issuer="https://idp.test", subject="alice", kind=kind)
    client.cookies.set(SESSION_COOKIE, token)


def test_off_and_unset_until_a_person_saves_them(client: TestClient, app: FastAPI) -> None:
    _sign_in(client, app)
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
def test_no_one_without_a_session_changes_them(client: TestClient, name: str) -> None:
    # Whatever SCADBUDDY_AUTH_MODE says: an anonymous caller could otherwise map an email to
    # any existing principal and sign its own header.
    refused = client.put(PATH, json={name: ON[name]})
    assert refused.status_code == 403
    assert refused.json()["type"].endswith("person_only")


def test_a_delegated_session_changes_none_of_them(client: TestClient, app: FastAPI) -> None:
    _sign_in(client, app, "delegated")
    refused = client.put(PATH, json={"front_door_identity": True})
    assert refused.status_code == 403
    assert refused.json()["type"].endswith("person_only")


def test_a_break_glass_session_changes_them(client: TestClient, app: FastAPI) -> None:
    _sign_in(client, app, "break_glass")
    assert client.put(PATH, json={"front_door_identity": True}).status_code == 200


@pytest.mark.parametrize("name", sorted(ON))
def test_an_agent_changes_none_of_them(client: TestClient, app: FastAPI, name: str) -> None:
    _sign_in(client, app)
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
def test_bad_values_are_a_422(client: TestClient, app: FastAPI, body: dict[str, object]) -> None:
    _sign_in(client, app)
    assert client.put(PATH, json=body).status_code == 422


def test_a_verified_header_is_a_person_signed_in(client: TestClient, app: FastAPI) -> None:
    _fake_fetch(client)
    session = "/api/v1/auth/session"
    assert client.get(session, headers={HEADER: LIVE}).json()["signed_in"] is False
    _sign_in(client, app)
    assert client.put(PATH, json=ON).status_code == 200
    client.cookies.clear()
    body = client.get(session, headers={HEADER: LIVE}).json()
    assert body["signed_in"] is True
    assert body["kind"] == "front_door"
    assert body["user"] == {"principal": OWNER, "name": "The Owner", "email": "owner@example.com"}
    # A forged header is no one.
    forged = LIVE[:-6] + "AAAAAA"
    assert client.get(session, headers={HEADER: forged}).json()["signed_in"] is False
    # A front-door caller does not change the front door's settings.
    refused = client.put(PATH, json={"front_door_people": []}, headers={HEADER: LIVE})
    assert refused.status_code == 403
    # Turned off, the same header is no one.
    _sign_in(client, app)
    assert client.put(PATH, json={"front_door_identity": False}).status_code == 200
    client.cookies.clear()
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
