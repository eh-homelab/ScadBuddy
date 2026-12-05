"""#9412: `person_routes_also_allow`, the callers besides a person signed in themselves that
pass every `person` route, Python's and core's, and `allow_anonymous`, what an anonymous
caller may do: `all` or areas. Both are empty by default; only a person signed in themselves
changes them, or an anonymous caller while `allow_anonymous` names `settings`."""

from __future__ import annotations

from types import SimpleNamespace
from typing import Any

import pytest
from fastapi import Depends, FastAPI, Request
from fastapi.testclient import TestClient

from scadbuddy.api.deps import STATE_ATTR
from scadbuddy.auth import check
from scadbuddy.auth.check import auth_check
from scadbuddy.auth.component import AUTH
from scadbuddy.auth.gate import CALLER_SCOPE_KEY, SESSION_COOKIE
from scadbuddy.auth.models import ANONYMOUS, Caller, PersonalToken, Service
from scadbuddy.auth.routes import person_principal
from scadbuddy.core.problems import install_problem_handlers

AGENT = {"X-ScadBuddy-Agent-Author": "token:p1", "X-ScadBuddy-Agent-Author-Session": "s1"}
SETTINGS = "/api/v1/settings"
NAME = "person_routes_also_allow"
#: #9412: what an anonymous caller may do.
ALLOW = "allow_anonymous"
#: #9453: the principal an anonymous caller acts as.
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
    allow: list[str] | None = None,
    area: str | None = "accounts",
    route_cls: str = "person",
    mode: str = "enforce",
) -> tuple[TestClient, list[str]]:
    """A `person` route of ``area`` behind `auth_check` in `enforce`, its caller ``caller``,
    `person_routes_also_allow` ``stored``, `allow_anonymous` ``allow`` and
    `person_routes_anonymous_as` ``anonymous_as``; the list records each read of a setting.
    The route answers the principal a handler's own check of ``area`` finds."""
    reads: list[str] = []
    values = {NAME: stored, AS: anonymous_as, ALLOW: allow}

    def get(setting: Any) -> list[str] | str | None:
        reads.append(setting.name)
        return values[setting.name]

    monkeypatch.setattr(check, "route_class", lambda route: route_cls)
    monkeypatch.setattr(check, "person_area", lambda route: area)
    monkeypatch.setattr(check, "caller_of", lambda scope: caller)
    app = FastAPI(dependencies=[Depends(auth_check)])
    app.state.scadbuddy = SimpleNamespace(
        settings=SimpleNamespace(auth_mode=mode),
        components=SimpleNamespace(get=lambda key: None),
        settings_store=SimpleNamespace(get=get),
    )

    async def answer() -> dict[str, str | None]:
        return {"principal": person_principal(caller, "accounts")}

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
        (["delegated", "write_token"], 200),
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
    ("allow", "anonymous_as", "status", "principal"),
    [
        (None, ALICE, 401, None),
        ([], ALICE, 401, None),
        (["fleet", "tmux", "settings", "money", "flows"], ALICE, 401, None),
        (["accounts"], ALICE, 200, ALICE),
        (["all"], ALICE, 200, ALICE),
        # No principal, or one that is not a principal: user:anonymous, never a refusal.
        (["accounts"], None, 200, "user:anonymous"),
        (["all"], "has a space", 200, "user:anonymous"),
    ],
)
def test_an_anonymous_caller_passes_a_route_of_an_area_the_setting_names(
    monkeypatch: pytest.MonkeyPatch,
    allow: list[str] | None,
    anonymous_as: str | None,
    status: int,
    principal: str | None,
) -> None:
    client, _ = _app(monkeypatch, ANONYMOUS, [], anonymous_as, allow)
    got = client.post("/p", headers={"x-scadbuddy-request": "1"})
    assert got.status_code == status
    if status == 200:
        assert got.json() == {"principal": principal}


@pytest.mark.parametrize("route_cls", ["api", "flow.host"])
@pytest.mark.parametrize(
    ("allow", "status"),
    [
        (None, 401),
        ([], 401),
        (["fleet", "tmux", "settings", "accounts", "money", "flows"], 401),
        (["all"], 200),
    ],
)
def test_all_lets_an_anonymous_caller_through_a_route_any_login_passes(
    monkeypatch: pytest.MonkeyPatch, route_cls: str, allow: list[str] | None, status: int
) -> None:
    """#9412: under `enforce`, an `api` or `flow.host` route takes an anonymous caller only
    while `allow_anonymous` names `all`, acting as the same principal; no area reaches it."""
    client, _ = _app(monkeypatch, ANONYMOUS, [], ALICE, allow, area=None, route_cls=route_cls)
    assert client.post("/p", headers={"x-scadbuddy-request": "1"}).status_code == status
    # Another site's page sends no header, and stays refused.
    assert client.post("/p").status_code == 401


@pytest.mark.parametrize(("mode", "principal"), [("off", None), ("enforce", "user:anonymous")])
def test_an_api_route_gives_the_principal_only_where_something_is_refused(
    monkeypatch: pytest.MonkeyPatch, mode: str, principal: str | None
) -> None:
    """`off` refuses nothing, so there an anonymous caller of an `api` route stays as it is;
    elsewhere `all` makes it act as `person_routes_anonymous_as`, else `user:anonymous`."""
    client, _ = _app(
        monkeypatch, ANONYMOUS, [], None, ["all"], area=None, route_cls="api", mode=mode
    )

    async def who(request: Request) -> dict[str, str | None]:
        caller = request.scope.get(CALLER_SCOPE_KEY)
        return {"principal": getattr(caller, "principal", None)}

    assert isinstance(client.app, FastAPI)
    client.app.add_api_route("/who", who, methods=["POST"])
    got = client.post("/who", headers={"x-scadbuddy-request": "1"})
    assert got.status_code == 200
    assert got.json() == {"principal": principal}


def test_another_sites_page_stays_anonymous(monkeypatch: pytest.MonkeyPatch) -> None:
    """Without the request header the setting is not read, and the caller passes nothing."""
    client, reads = _app(monkeypatch, ANONYMOUS, [], ALICE, ["all"])
    assert client.post("/p").status_code == 401
    assert reads == []


def test_a_route_with_no_area_takes_an_anonymous_caller_only_with_all(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    every_area = ["fleet", "tmux", "settings", "accounts", "money", "flows"]
    client, _ = _app(monkeypatch, ANONYMOUS, [], ALICE, every_area, area=None)
    assert client.post("/p", headers={"x-scadbuddy-request": "1"}).status_code == 401


@pytest.mark.parametrize(
    "caller",
    [
        PersonalToken("0000000000000001", ALICE, "read"),
        PersonalToken("0000000000000006", ALICE, "fleet"),
        Service("agent", frozenset({"api", "crud.agent"})),
        PersonalToken("0000000000000002", "", "write"),
    ],
)
def test_no_value_lets_another_caller_through(
    monkeypatch: pytest.MonkeyPatch, caller: Caller
) -> None:
    client, reads = _app(monkeypatch, caller, ["delegated", "write_token"], ALICE, ["all"])
    assert client.post("/p", headers={"authorization": "Bearer x"}).status_code in (401, 403)
    # The settings are not read for a caller that no entry names.
    assert reads == []


@pytest.mark.requires_postgres
def test_nothing_is_allowed_anonymous_by_default(client: TestClient) -> None:
    body = client.get(SETTINGS).json()
    assert body[ALLOW] == []
    assert body[AS] is None
    assert body["docs"][ALLOW]["title"] == "Allow anonymous"
    assert body["docs"][AS]["title"] == "Anonymous callers act as"


@pytest.mark.requires_postgres
@pytest.mark.parametrize("value", ["anonymous", "fleets", "api", "everything"])
def test_an_unknown_area_is_refused(client: TestClient, app: FastAPI, value: str) -> None:
    _sign_in_break_glass(client, app)
    assert client.put(SETTINGS, json={ALLOW: [value]}).status_code == 422
    assert client.put(SETTINGS, json={NAME: ["anonymous"]}).status_code == 422
    assert client.get(SETTINGS).json()[ALLOW] == []


@pytest.mark.requires_postgres
def test_turning_anonymous_on_stores_the_callers_own_principal(
    client: TestClient, app: FastAPI
) -> None:
    """The principal is never the client's: a body that names another stores the caller's."""
    _sign_in_break_glass(client, app)
    put = client.put(SETTINGS, json={ALLOW: ["tmux", "fleet", "tmux"], AS: ALICE})
    assert put.status_code == 200
    assert put.json()[ALLOW] == ["fleet", "tmux"]
    assert put.json()[AS] == BREAK_GLASS
    # A later write of the principal alone changes nothing.
    assert client.put(SETTINGS, json={AS: ALICE}).json()[AS] == BREAK_GLASS
    # Writing person_routes_also_allow leaves it.
    assert client.put(SETTINGS, json={NAME: ["write_token"]}).json()[AS] == BREAK_GLASS
    # Turning every area off clears it.
    assert client.put(SETTINGS, json={ALLOW: []}).json()[AS] is None
    assert client.get(SETTINGS).json()[AS] is None


def _settings_write(client: TestClient) -> Any:
    """An anonymous caller's write of a person-only setting, from ScadBuddy's own page."""
    return client.put(SETTINGS, json={NAME: ["delegated"]}, headers={"X-ScadBuddy-Request": "1"})


@pytest.mark.requires_postgres
@pytest.mark.parametrize(
    ("allow", "status"),
    [
        ([], 403),
        (["fleet"], 403),
        (["fleet", "tmux", "accounts", "money", "flows"], 403),
        (["settings"], 200),
        (["all"], 200),
    ],
)
def test_an_anonymous_caller_writes_the_person_settings_only_with_settings_allowed(
    client: TestClient, app: FastAPI, allow: list[str], status: int
) -> None:
    _sign_in_break_glass(client, app)
    assert client.put(SETTINGS, json={ALLOW: allow}).status_code == 200
    client.cookies.clear()
    del client.headers["X-ScadBuddy-Request"]
    got = _settings_write(client)
    assert got.status_code == status, got.text
    stored = client.get(SETTINGS).json()
    if status == 403:
        assert got.json()["type"].endswith("person_only")
        assert stored[NAME] == []
    else:
        assert stored[NAME] == ["delegated"]
    # An anonymous caller's write never moves the principal it acts as.
    assert stored[AS] == (BREAK_GLASS if allow else None)


@pytest.mark.requires_postgres
def test_without_the_header_an_anonymous_caller_writes_nothing(
    client: TestClient, app: FastAPI
) -> None:
    _sign_in_break_glass(client, app)
    assert client.put(SETTINGS, json={ALLOW: ["all"]}).status_code == 200
    client.cookies.clear()
    del client.headers["X-ScadBuddy-Request"]
    assert client.put(SETTINGS, json={NAME: ["delegated"]}).status_code == 403
    assert client.get(SETTINGS).json()[NAME] == []


@pytest.mark.requires_postgres
def test_a_principal_alone_in_the_body_is_ignored(client: TestClient, app: FastAPI) -> None:
    _sign_in_break_glass(client, app)
    assert client.put(SETTINGS, json={AS: ALICE}).status_code == 200
    assert client.get(SETTINGS).json()[AS] is None


@pytest.mark.requires_postgres
@pytest.mark.parametrize("body", [{AS: ALICE}, {ALLOW: ["all"]}])
def test_an_agent_cannot_change_who_passes_anonymously(
    client: TestClient, body: dict[str, object]
) -> None:
    refused = client.put(SETTINGS, json=body, headers=AGENT)
    assert refused.status_code == 403
    assert refused.json()["type"].endswith("person_only")
    assert client.get(SETTINGS).json()[AS] is None
    assert client.get(SETTINGS).json()[ALLOW] == []
