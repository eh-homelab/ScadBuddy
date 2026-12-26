"""``SCADBUDDY_AUTH_MODE=enforce`` (#4975 phase 8, spec 2026-11-01 §8.2, §9.1, §5.4): the
start check, and the gate refusing what ``observe`` counts."""

from __future__ import annotations

import base64
import os
import time
import uuid
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from scadbuddy.api import realtime
from scadbuddy.api.deps import STATE_ATTR
from scadbuddy.auth.check import FORBIDDEN, SIGNED_OUT
from scadbuddy.auth.component import AUTH
from scadbuddy.auth.device_assertion import (
    DEVICE_ASSERTION_HEADER,
    PRINTERS,
    ROUTE_ANSWER,
    ROUTE_PHOTO,
    ROUTE_PRINTERS,
    device_assertion_key,
    mint_device_assertion,
)
from scadbuddy.auth.gate import SESSION_COOKIE
from scadbuddy.auth.oidc import OidcClient
from scadbuddy.auth.service_credentials import (
    LEGACY_CALLERS,
    ServiceCaller,
    ServiceCredentialStore,
    TokenReader,
)
from scadbuddy.auth.start_check import LoginNotUsableError
from scadbuddy.core.secrets import Kek, SecretKeyError, load_kek
from scadbuddy.core.settings import AuthMode, Settings
from scadbuddy.library.settings_store import settings_kek
from scadbuddy.main import create_app
from scadbuddy.payments import component as payments_component
from scadbuddy.printers import component as printers_component
from tests.api.test_customers import ADA
from tests.auth.fake_oidc import CLIENT_ID, CLIENT_SECRET, ISSUER, FakeIssuer

PUBLIC = "https://scadbuddy.test"
HEADER = {"X-ScadBuddy-Request": "1"}
ENABLED: dict[str, Any] = {
    "enabled": True,
    "client_secret": CLIENT_SECRET,
    "allowed_subjects": ["alice"],
}


@pytest.fixture
def settings(settings: Settings, tmp_path: Path) -> Settings:
    key = tmp_path / "kek"
    key.write_text(base64.b64encode(os.urandom(32)).decode())
    return settings.model_copy(
        update={
            "secret_key_file": key,
            "public_url": PUBLIC,
            "auth_oidc_issuer": ISSUER,
            "auth_oidc_client_id": CLIENT_ID,
        }
    )


@pytest.fixture
def issuer() -> FakeIssuer:
    return FakeIssuer()


def _app(
    settings: Settings, mode: AuthMode, transport: httpx.AsyncBaseTransport, **update: Any
) -> FastAPI:
    app = create_app(settings.model_copy(update={"auth_mode": mode, **update}))
    # Before the start, which runs the issuer's discovery in `enforce`.
    getattr(app.state, STATE_ATTR).components.get(AUTH).oidc = OidcClient(transport=transport)
    return app


def _configure(settings: Settings, issuer: FakeIssuer, **changes: Any) -> None:
    """Sign-in set up as the README says: in `off`, through Settings."""
    with TestClient(_app(settings, "off", issuer.transport()), base_url=PUBLIC) as client:
        response = client.put("/api/v1/auth/config", json={**ENABLED, **changes})
        assert response.status_code == 200, response.text


def _start(app: FastAPI) -> None:
    with TestClient(app, base_url=PUBLIC):
        pass


@pytest.fixture
def enforced(settings: Settings, issuer: FakeIssuer) -> Iterator[TestClient]:
    _configure(settings, issuer)
    with TestClient(_app(settings, "enforce", issuer.transport()), base_url=PUBLIC) as client:
        yield client


def _sign_in(client: TestClient) -> None:
    app = client.app
    assert isinstance(app, FastAPI)
    auth = getattr(app.state, STATE_ATTR).components.get(AUTH)
    token, _ = auth.sessions.create(issuer=ISSUER, subject="alice", kind="login")
    client.cookies.set(SESSION_COOKIE, token)


# The start check (§9.1).


def test_enforce_refuses_to_start_without_a_login(settings: Settings, issuer: FakeIssuer) -> None:
    with pytest.raises(LoginNotUsableError) as refused:
        _start(_app(settings, "enforce", issuer.transport()))
    message = str(refused.value)
    assert "sign-in is not switched on" in message
    assert "no client secret" in message
    assert "no sign-in rule" in message


def test_enforce_names_the_missing_deployment_variables(
    settings: Settings, issuer: FakeIssuer
) -> None:
    _configure(settings, issuer)
    with pytest.raises(LoginNotUsableError) as refused:
        _start(
            _app(
                settings,
                "enforce",
                issuer.transport(),
                auth_oidc_issuer="",
                auth_oidc_client_id="",
            )
        )
    message = str(refused.value)
    assert "SCADBUDDY_AUTH_OIDC_ISSUER is not set" in message
    assert "SCADBUDDY_AUTH_OIDC_CLIENT_ID is not set" in message
    # The secret was sealed for the issuer and client id it was saved with.
    assert "no client secret" in message


def test_enforce_refuses_to_start_when_the_issuer_does_not_answer(
    settings: Settings, issuer: FakeIssuer
) -> None:
    _configure(settings, issuer)
    down = httpx.MockTransport(lambda request: httpx.Response(503))
    with pytest.raises(LoginNotUsableError, match=r"the issuer cannot be used.*HTTP 503"):
        _start(_app(settings, "enforce", down))


def test_enforce_names_a_transport_that_fails_its_own_way(
    settings: Settings, issuer: FakeIssuer
) -> None:
    """Not an `OidcError`: a transport raising something else is still the start check's."""
    _configure(settings, issuer)

    def broken(request: httpx.Request) -> httpx.Response:
        raise OSError("resolver gone")

    with pytest.raises(LoginNotUsableError, match=r"needs a usable login: .*fetch failed"):
        _start(_app(settings, "enforce", httpx.MockTransport(broken)))


def test_enforce_starts_with_a_usable_login(enforced: TestClient) -> None:
    assert enforced.get("/healthz").status_code == 200
    session = enforced.get("/api/v1/auth/session").json()
    assert session["mode"] == "enforce" and session["login_enabled"] is True


@pytest.mark.parametrize("mode", ["off", "observe"])
def test_the_other_modes_start_without_a_login(
    settings: Settings, issuer: FakeIssuer, mode: AuthMode
) -> None:
    _start(_app(settings, mode, issuer.transport()))


# The gate's answers (§8.2).


def test_a_signed_out_request_is_refused(enforced: TestClient) -> None:
    response = enforced.get("/api/v1/models")
    assert response.status_code == 401
    assert response.json()["type"] == SIGNED_OUT
    # A page's request: no bearer asked for.
    assert "www-authenticate" not in response.headers
    # The probes and the sign-in routes stay public.
    assert enforced.get("/healthz").status_code == 200
    assert enforced.get("/api/v1/auth/session").status_code == 200
    assert enforced.get("/").status_code != 401


def test_a_service_route_asks_for_a_bearer(enforced: TestClient) -> None:
    response = enforced.get("/api/v1/internal/outputs/nope/model.3mf")
    assert response.status_code == 401
    assert response.headers["www-authenticate"] == 'Bearer realm="scadbuddy"'
    unknown = enforced.get("/api/v1/models", headers={"Authorization": "Bearer sbpat_nope"})
    assert unknown.status_code == 401
    assert unknown.headers["www-authenticate"] == 'Bearer realm="scadbuddy"'


def test_a_signed_in_request_is_served_with_the_header(enforced: TestClient) -> None:
    _sign_in(enforced)
    assert enforced.get("/api/v1/models", headers=HEADER).status_code == 200
    refused = enforced.get("/api/v1/models")
    assert refused.status_code == 403
    assert refused.json()["type"] == FORBIDDEN
    # A scriptless GET (an <img>) passes on the cookie alone: 404, not refused.
    assert enforced.get("/api/v1/models/nope/thumbnail").status_code == 404


def test_a_person_route_takes_no_access_token(enforced: TestClient) -> None:
    _sign_in(enforced)
    minted = enforced.post(
        "/api/v1/auth/access-tokens",
        json={"name": "fs", "scope": "write", "expires_in_days": 1},
        headers=HEADER,
    )
    assert minted.status_code in (200, 201), minted.text
    bearer = {"Authorization": f"Bearer {minted.json()['token']}"}
    enforced.cookies.clear()
    assert enforced.get("/api/v1/models", headers=bearer).status_code == 200
    refused = enforced.get("/api/v1/auth/sessions", headers=bearer)
    assert refused.status_code == 403
    assert refused.json()["type"] == FORBIDDEN


# Sockets (§5.4).


def test_a_signed_out_socket_is_closed_before_it_is_accepted(enforced: TestClient) -> None:
    with (
        pytest.raises(WebSocketDisconnect) as closed,
        enforced.websocket_connect("/api/v1/ws", headers={"origin": PUBLIC}),
    ):
        pass
    assert closed.value.code == 1008


def test_a_revoked_session_closes_its_socket_with_4401(
    enforced: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    # A ping a second: a socket still open after a few of them was not closed.
    monkeypatch.setattr(realtime, "PING_SECONDS", 1.0)
    _sign_in(enforced)
    with enforced.websocket_connect("/api/v1/ws", headers={"origin": PUBLIC}) as socket:
        socket.send_json({"type": "subscribe", "topics": ["models"]})
        assert socket.receive_json()["type"] == "subscribed"
        assert enforced.post("/api/v1/auth/logout", headers=HEADER).status_code == 200
        with pytest.raises(WebSocketDisconnect) as closed:
            for _ in range(5):
                socket.receive_json()
    assert closed.value.code == 4401


# Author headers (§7.3): in `enforce` a refused author is refused, never recorded.


def _bearer(client: TestClient, settings: Settings, caller: ServiceCaller) -> dict[str, str]:
    app = client.app
    assert isinstance(app, FastAPI)
    store = getattr(app.state, STATE_ATTR).settings_store
    if caller in LEGACY_CALLERS:
        token = TokenReader(caller, settings.database_url, store.kek).token()
    else:
        # No sealed credential (#5298): the caller exchanges its proof, as in prod.
        issued = ServiceCredentialStore(store.pool).issue(caller, "bootstrap", rate_limited=False)
        token = issued.token
    assert token is not None
    return {"Authorization": f"Bearer {token}"}


@pytest.mark.parametrize(("caller", "refused"), [("projects", True), ("agent", False)])
def test_a_refused_author_is_refused_and_records_nothing(
    enforced: TestClient, settings: Settings, caller: ServiceCaller, refused: bool
) -> None:
    """The projects worker may name only its run's starter (a run token proves which);
    the agent's credential is believed, the control that keeps this from being vacuous."""
    headers = {"X-ScadBuddy-Agent-Author": "token:forged", **_bearer(enforced, settings, caller)}
    response = enforced.post("/api/v1/customers", json=ADA, headers=headers)
    if refused:
        assert response.status_code == 403, response.text
        assert "run's starter" in response.json()["detail"]
    else:
        assert response.status_code == 201, response.text
    _sign_in(enforced)
    listed = enforced.get("/api/v1/customers", headers=HEADER)
    assert listed.status_code == 200
    names = [customer["display_name"] for customer in listed.json()]
    assert names == ([] if refused else [ADA["display_name"]])


# The flow host routes (#5298): the projects credential holds `flow.host`, not `api`.

FLOW_HOST = "/api/v1/settings/print-options"
API = "/api/v1/models"


def test_a_flow_host_route_answers_everyone_as_an_api_route(
    enforced: TestClient, settings: Settings
) -> None:
    """A person, a personal token and the agent get the answer an `api` route gives them;
    the projects credential is let through only on the flow host routes."""
    _sign_in(enforced)
    minted = enforced.post(
        "/api/v1/auth/access-tokens",
        json={"name": "fs", "scope": "read", "expires_in_days": 1},
        headers=HEADER,
    )
    assert minted.status_code in (200, 201), minted.text
    token = {"Authorization": f"Bearer {minted.json()['token']}"}
    for path in (FLOW_HOST, API):
        assert enforced.get(path, headers=HEADER).status_code == 200, path
        no_header = enforced.get(path)
        assert no_header.status_code == 403, path
        assert no_header.json()["reason"] == "no_request_header", path
    enforced.cookies.clear()
    for path in (FLOW_HOST, API):
        assert enforced.get(path).status_code == 401, path
        assert enforced.get(path, headers=token).status_code == 200, path
        agent = _bearer(enforced, settings, "agent")
        assert enforced.get(path, headers=agent).status_code == 200, path
    projects = _bearer(enforced, settings, "projects")
    assert enforced.get(FLOW_HOST, headers=projects).status_code == 200
    refused = enforced.get(API, headers=projects)
    assert refused.status_code == 403
    assert refused.json()["type"] == FORBIDDEN
    assert refused.json()["reason"] == "out_of_scope"


# A paired phone's request (#8626): core forwards it with no credential, only the device's
# assertion, which the gate admits on the device routes for the assertion's own task.

DEVICE = "3f1c3a52-6a43-4d2b-9a3e-0d2f4f0b8c11"


def _assertion(
    key: bytes, task: str, *, route: str = ROUTE_ANSWER, expiry: int | None = None
) -> dict[str, str]:
    expiry = int(time.time()) + 60 if expiry is None else expiry
    return {
        DEVICE_ASSERTION_HEADER: mint_device_assertion(key, route, DEVICE, task, "alice", expiry)
    }


def _device_key(client: TestClient) -> bytes:
    app = client.app
    assert isinstance(app, FastAPI)
    key: bytes | None = getattr(app.state, STATE_ATTR).components.get(AUTH).device_assertion_key()
    assert key is not None
    return key


def _answer(client: TestClient, task: str, headers: dict[str, str]) -> httpx.Response:
    response: httpx.Response = client.post(
        f"/api/v1/tasks/{task}/answer",
        json={"answer": {}},
        headers={"Idempotency-Key": "k1", **headers},
    )
    return response


def _photo(
    client: TestClient, ref: str, headers: dict[str, str], *, task: str | None = None
) -> httpx.Response:
    response: httpx.Response = client.post(
        f"/api/v1/entities/{ref}/attachments",
        params={} if task is None else {"task": task},
        files={"file": ("p.png", b"x", "image/png")},
        headers={"Idempotency-Key": "k1", **headers},
    )
    return response


def test_enforce_admits_a_paired_phones_answer_and_photo(enforced: TestClient) -> None:
    # No such task: past the gate, the route answers 404, where with no assertion the gate
    # refuses the request as signed out.
    task = str(uuid.uuid4())
    key = _device_key(enforced)
    assert _answer(enforced, task, {}).status_code == 401
    answered = _answer(enforced, task, _assertion(key, task))
    assert answered.status_code == 404, answered.text
    assert _photo(enforced, f"task:{task}", {}).status_code == 401
    photo = _photo(enforced, f"task:{task}", _assertion(key, task, route=ROUTE_PHOTO))
    assert photo.status_code == 404, photo.text


def test_enforce_admits_a_paired_phones_printers_read(enforced: TestClient) -> None:
    # #11911: core reads the printers as the device's owner. An assertion for a task reads none.
    path = "/api/v1/print/printers/now"
    key = _device_key(enforced)
    asserted = _assertion(key, PRINTERS, route=ROUTE_PRINTERS)
    assert enforced.get(path).status_code == 401
    assert enforced.get(path, headers=asserted).status_code == 200
    for refused in (
        _assertion(key, PRINTERS),
        _assertion(key, str(uuid.uuid4()), route=ROUTE_PRINTERS),
    ):
        assert enforced.get(path, headers=refused).status_code == 401
    # It opens this route and no other of the printers'.
    assert enforced.get("/api/v1/printers", headers=asserted).status_code == 401


def test_enforce_admits_a_photo_of_another_ref_for_the_task_it_names(
    enforced: TestClient,
) -> None:
    """#11070: a photo of a ref that is not a task's asserts for its ``task`` query."""
    task = str(uuid.uuid4())
    key = _device_key(enforced)
    asserted = _assertion(key, task, route=ROUTE_PHOTO)
    assert _photo(enforced, "spool:1", {}, task=task).status_code == 401
    # Past the gate: the route itself refuses a task that attaches nothing to the spool.
    admitted = _photo(enforced, "spool:1", asserted, task=task)
    assert admitted.status_code == 403, admitted.text
    assert admitted.json()["code"] == "task_does_not_attach_here"
    refused = _photo(enforced, "spool:1", asserted, task=str(uuid.uuid4()))
    assert refused.status_code == 401, refused.text
    assert refused.json()["type"] == SIGNED_OUT
    no_task = _photo(enforced, "spool:1", asserted)
    assert no_task.status_code == 401, no_task.text


@pytest.mark.parametrize("bad", ["another task", "another route", "expired", "wrong mac"])
def test_enforce_refuses_a_bad_assertion(enforced: TestClient, bad: str) -> None:
    task = str(uuid.uuid4())
    key = _device_key(enforced)
    headers = _assertion(key, task)
    if bad == "another task":
        headers = _assertion(key, str(uuid.uuid4()))
    elif bad == "another route":
        # A photo's assertion is no answer's.
        headers = _assertion(key, task, route=ROUTE_PHOTO)
    elif bad == "expired":
        headers = _assertion(key, task, expiry=int(time.time()) - 1)
    else:
        value = headers[DEVICE_ASSERTION_HEADER]
        headers = {DEVICE_ASSERTION_HEADER: value[:-4] + "0000"}
    refused = _answer(enforced, task, headers)
    assert refused.status_code == 401, refused.text
    assert refused.json()["type"] == SIGNED_OUT


def test_enforce_refuses_an_assertion_on_another_route(enforced: TestClient) -> None:
    task = str(uuid.uuid4())
    refused = enforced.get(f"/api/v1/tasks/{task}", headers=_assertion(_device_key(enforced), task))
    assert refused.status_code == 401, refused.text


def test_an_assertion_under_the_previous_kek_is_admitted(
    settings: Settings, issuer: FakeIssuer, tmp_path: Path
) -> None:
    """During a KEK rotation core may still MAC under the KEK the API replaced."""
    assert settings.secret_key_file is not None
    previous = tmp_path / "previous-kek"
    previous.write_text(settings.secret_key_file.read_text())
    rotated = tmp_path / "rotated-kek"
    rotated.write_text(base64.b64encode(os.urandom(32)).decode())
    old_key = device_assertion_key(load_kek(previous))
    _configure(settings, issuer)
    app = _app(
        settings,
        "enforce",
        issuer.transport(),
        secret_key_file=rotated,
        secret_key_previous_file=previous,
    )
    with TestClient(app, base_url=PUBLIC) as client:
        task = str(uuid.uuid4())
        assert _device_key(client) != old_key
        answered = _answer(client, task, _assertion(old_key, task))
        assert answered.status_code == 404, answered.text


def test_a_device_request_does_not_read_the_previous_kek_file(
    settings: Settings, issuer: FakeIssuer, tmp_path: Path
) -> None:
    """#11070: the previous KEK is read at the start; a file spoiled after it fails no
    device request."""
    assert settings.secret_key_file is not None
    previous = tmp_path / "previous-kek"
    previous.write_text(settings.secret_key_file.read_text())
    rotated = tmp_path / "rotated-kek"
    rotated.write_text(base64.b64encode(os.urandom(32)).decode())
    old_key = device_assertion_key(load_kek(previous))
    _configure(settings, issuer)
    app = _app(
        settings,
        "enforce",
        issuer.transport(),
        secret_key_file=rotated,
        secret_key_previous_file=previous,
    )
    with TestClient(app, base_url=PUBLIC) as client:
        previous.write_text("not a key")
        # Other components read it at build through the cached `settings_kek`: cleared,
        # a read at request time would see the spoiled file.
        settings_kek.cache_clear()
        task = str(uuid.uuid4())
        answered = _answer(client, task, _assertion(old_key, task))
        assert answered.status_code == 404, answered.text


def test_a_malformed_previous_kek_fails_the_start(
    settings: Settings, issuer: FakeIssuer, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#11070: a bad `SCADBUDDY_SECRET_KEY_PREVIOUS_FILE` stops the start, never a device
    request after it, and the auth component's own read is what stops it."""
    malformed = tmp_path / "previous-kek"
    malformed.write_text("not a key")
    _configure(settings, issuer)

    def without_previous(path: Path | None) -> Kek | None:
        return None if path == malformed else settings_kek(path)

    # The printers and payments components read it at build too: without them, only
    # `AuthComponent.read_previous_kek` is left to fail the start.
    monkeypatch.setattr(printers_component, "settings_kek", without_previous)
    monkeypatch.setattr(payments_component, "settings_kek", without_previous)
    with pytest.raises(SecretKeyError) as failed:
        _start(_app(settings, "enforce", issuer.transport(), secret_key_previous_file=malformed))
    assert any(entry.name == "read_previous_kek" for entry in failed.traceback)
