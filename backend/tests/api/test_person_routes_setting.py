"""#9412: `person_routes_also_allow`, the callers besides a person signed in themselves that
pass every `person` route, Python's and core's. Empty by default; only a person signed in
themselves changes it."""

from __future__ import annotations

from types import SimpleNamespace
from typing import Any

import pytest
from fastapi import Depends, FastAPI
from fastapi.testclient import TestClient

from scadbuddy.api.deps import STATE_ATTR
from scadbuddy.auth import check
from scadbuddy.auth.check import auth_check
from scadbuddy.auth.component import AUTH
from scadbuddy.auth.gate import SESSION_COOKIE
from scadbuddy.auth.models import ANONYMOUS, Caller, PersonalToken, Service
from scadbuddy.core.problems import install_problem_handlers

AGENT = {"X-ScadBuddy-Agent-Author": "token:p1", "X-ScadBuddy-Agent-Author-Session": "s1"}
SETTINGS = "/api/v1/settings"
NAME = "person_routes_also_allow"
#: #9453: the principal an anonymous caller acts as on every `person` route.
AS = "person_routes_anonymous_as"
ALICE = "user:https://idp.example#alice"


def also(client: TestClient) -> list[str]:
    return list(client.get(SETTINGS).json()[NAME])


@pytest.mark.requires_postgres
def test_the_default_lets_nobody_else_through(client: TestClient) -> None:
    body = client.get(SETTINGS).json()
    assert body[NAME] == []
    assert body["docs"][NAME]["title"] == "Who else may do what a signed-in person does"


BREAK_GLASS = "user:break-glass#break-glass"


def _sign_in_break_glass(client: TestClient, app: FastAPI) -> None:
    auth = getattr(app.state, STATE_ATTR).components.get(AUTH)
    token, _ = auth.sessions.create(issuer="break-glass", subject="break-glass", kind="break_glass")
    client.cookies.set(SESSION_COOKIE, token)
    client.headers["X-ScadBuddy-Request"] = "1"


@pytest.mark.requires_postgres
def test_a_person_sets_and_clears_it(client: TestClient, app: FastAPI) -> None:
    _sign_in_break_glass(client, app)
    put = client.put(SETTINGS, json={NAME: ["write_token", "delegated", "write_token"]})
    assert put.status_code == 200
    assert put.json()[NAME] == ["delegated", "write_token"]
    assert also(client) == ["delegated", "write_token"]
    assert client.put(SETTINGS, json={NAME: None}).json()[NAME] == []
    assert also(client) == []


@pytest.mark.requires_postgres
@pytest.mark.parametrize("value", ["service", "read_token", "fleet_token", "login"])
def test_an_unknown_entry_is_refused(client: TestClient, value: str) -> None:
    assert client.put(SETTINGS, json={NAME: [value]}).status_code == 422
    assert also(client) == []


@pytest.mark.requires_postgres
@pytest.mark.parametrize("body", [{NAME: ["write_token"]}, {NAME: None}, {NAME: []}])
def test_an_agent_cannot_change_it(
    client: TestClient, app: FastAPI, body: dict[str, object]
) -> None:
    _sign_in_break_glass(client, app)
    assert client.put(SETTINGS, json={NAME: ["delegated"]}).status_code == 200
    refused = client.put(SETTINGS, json=body, headers=AGENT)
    assert refused.status_code == 403
    assert refused.json()["type"].endswith("person_only")
    assert also(client) == ["delegated"]


def _app(
    monkeypatch: pytest.MonkeyPatch,
    caller: Caller,
    stored: list[str] | None,
    anonymous_as: str | None = None,
) -> tuple[TestClient, list[str]]:
    """A `person` route behind `auth_check` in `enforce`, its caller ``caller``, the setting
    ``stored`` and `person_routes_anonymous_as` ``anonymous_as``; the list records each read
    of a setting."""
    reads: list[str] = []

    def get(setting: Any) -> list[str] | str | None:
        reads.append(setting.name)
        return anonymous_as if setting.name == AS else stored

    monkeypatch.setattr(check, "route_class", lambda route: "person")
    monkeypatch.setattr(check, "caller_of", lambda scope: caller)
    app = FastAPI(dependencies=[Depends(auth_check)])
    app.state.scadbuddy = SimpleNamespace(
        settings=SimpleNamespace(auth_mode="enforce"),
        components=SimpleNamespace(get=lambda key: None),
        settings_store=SimpleNamespace(get=get),
    )

    async def answer() -> dict[str, bool]:
        return {"ok": True}

    app.add_api_route("/p", answer, methods=["POST"])
    install_problem_handlers(app)
    return TestClient(app), reads


WRITE = PersonalToken("0000000000000002", ALICE, "write")


@pytest.mark.parametrize(
    ("stored", "status"),
    [
        (None, 403),
        ([], 403),
        (["delegated"], 403),
        (["write_token"], 200),
        (["anonymous", "delegated", "write_token"], 200),
    ],
)
def test_a_python_person_route_takes_the_setting(
    monkeypatch: pytest.MonkeyPatch, stored: list[str] | None, status: int
) -> None:
    """Python's `person` routes (the login configuration, service credentials, payments, the
    bank link) take the callers the setting names, as core's do."""
    client, reads = _app(monkeypatch, WRITE, stored)
    got = client.post("/p", headers={"authorization": "Bearer x"})
    assert got.status_code == status
    assert reads == [NAME]


@pytest.mark.parametrize(
    ("stored", "anonymous_as", "status"),
    [
        ([], ALICE, 401),
        (["delegated", "write_token"], ALICE, 401),
        (["anonymous"], None, 401),
        (["anonymous"], "has a space", 401),
        (["anonymous"], ALICE, 200),
    ],
)
def test_an_anonymous_caller_passes_as_the_principal_the_setting_names(
    monkeypatch: pytest.MonkeyPatch, stored: list[str], anonymous_as: str | None, status: int
) -> None:
    """#9453 on a Python `person` route: only with the entry on and a principal stored."""
    client, _ = _app(monkeypatch, ANONYMOUS, stored, anonymous_as)
    assert client.post("/p", headers={"x-scadbuddy-request": "1"}).status_code == status


def test_another_sites_page_stays_anonymous(monkeypatch: pytest.MonkeyPatch) -> None:
    """Without the request header the setting is not read, and the caller passes nothing."""
    client, reads = _app(monkeypatch, ANONYMOUS, ["anonymous"], ALICE)
    assert client.post("/p").status_code == 401
    assert reads == []


@pytest.mark.parametrize(
    "caller",
    [
        ANONYMOUS,
        PersonalToken("0000000000000001", ALICE, "read"),
        PersonalToken("0000000000000006", ALICE, "fleet"),
        Service("agent", frozenset({"api", "crud.agent"})),
        PersonalToken("0000000000000002", "", "write"),
    ],
)
def test_no_value_lets_another_caller_through(
    monkeypatch: pytest.MonkeyPatch, caller: Caller
) -> None:
    client, reads = _app(monkeypatch, caller, ["anonymous", "delegated", "write_token"])
    assert client.post("/p", headers={"authorization": "Bearer x"}).status_code in (401, 403)
    # The setting is not read for a caller that no entry names.
    assert reads == []


@pytest.mark.requires_postgres
def test_the_anonymous_principal_is_unset_by_default(client: TestClient) -> None:
    body = client.get(SETTINGS).json()
    assert body[AS] is None
    assert body["docs"][AS]["title"] == "Anonymous callers act as"


@pytest.mark.requires_postgres
def test_turning_anonymous_on_stores_the_callers_own_principal(
    client: TestClient, app: FastAPI
) -> None:
    """The principal is never the client's: a body that names another stores the caller's."""
    _sign_in_break_glass(client, app)
    put = client.put(SETTINGS, json={NAME: ["anonymous"], AS: ALICE})
    assert put.status_code == 200
    assert put.json()[NAME] == ["anonymous"]
    assert put.json()[AS] == BREAK_GLASS
    # A later write of the principal alone changes nothing.
    assert client.put(SETTINGS, json={AS: ALICE}).json()[AS] == BREAK_GLASS
    # Turning the entry off clears it.
    assert client.put(SETTINGS, json={NAME: ["write_token"]}).json()[AS] is None
    assert client.get(SETTINGS).json()[AS] is None


@pytest.mark.requires_postgres
def test_an_anonymous_caller_cannot_turn_anonymous_on(client: TestClient) -> None:
    refused = client.put(SETTINGS, json={NAME: ["anonymous"], AS: ALICE})
    assert refused.status_code == 403
    assert refused.json()["type"].endswith("person_only")
    body = client.get(SETTINGS).json()
    assert body[NAME] == []
    assert body[AS] is None


@pytest.mark.requires_postgres
@pytest.mark.parametrize(
    "body",
    [
        {NAME: ["anonymous", "delegated", "write_token"]},
        {NAME: []},
        {AS: ALICE},
    ],
)
def test_the_anonymous_entry_never_lets_an_anonymous_caller_change_these(
    client: TestClient, app: FastAPI, body: dict[str, object]
) -> None:
    """Once `anonymous` is on, an anonymous caller still cannot widen or move it."""
    _sign_in_break_glass(client, app)
    assert client.put(SETTINGS, json={NAME: ["anonymous"]}).status_code == 200
    client.cookies.clear()
    refused = client.put(SETTINGS, json=body)
    assert refused.status_code == 403
    assert refused.json()["type"].endswith("person_only")
    stored = client.get(SETTINGS).json()
    assert stored[NAME] == ["anonymous"]
    assert stored[AS] == BREAK_GLASS


@pytest.mark.requires_postgres
def test_a_principal_alone_in_the_body_is_ignored(client: TestClient, app: FastAPI) -> None:
    _sign_in_break_glass(client, app)
    assert client.put(SETTINGS, json={AS: ALICE}).status_code == 200
    assert client.get(SETTINGS).json()[AS] is None


@pytest.mark.requires_postgres
def test_an_agent_cannot_name_the_anonymous_principal(client: TestClient) -> None:
    refused = client.put(SETTINGS, json={AS: ALICE}, headers=AGENT)
    assert refused.status_code == 403
    assert refused.json()["type"].endswith("person_only")
    assert client.get(SETTINGS).json()[AS] is None
