"""Every route falls in one class (#4975 phase 3, spec 2026-11-01 §8.1), and what each
class takes."""

from __future__ import annotations

import importlib
import inspect
import pkgutil
import re
from collections.abc import Sequence
from datetime import UTC, datetime
from pathlib import Path
from typing import get_args

import pytest
from fastapi import APIRouter, FastAPI
from fastapi.dependencies.models import Dependant
from fastapi.routing import APIRoute, APIWebSocketRoute
from starlette.routing import BaseRoute

import scadbuddy.api
from scadbuddy.auth.models import (
    ANONYMOUS,
    AuthSession,
    Person,
    PersonalToken,
    Service,
    SessionKind,
)
from scadbuddy.auth.routes import (
    CRUD_CLASSES,
    CRUD_PATH,
    EXCHANGE_ENDPOINTS,
    FLOW_HOST_ENDPOINTS,
    INTERNAL_MODULES,
    PERSON_AREAS,
    PERSON_ENDPOINTS,
    PUBLIC_ENDPOINTS,
    PUBLIC_MODULES,
    SCRIPTLESS_GETS,
    Route,
    endpoint_name,
    route_class,
    scriptless,
    would_refuse,
)
from scadbuddy.auth.service_credentials import SCOPES
from scadbuddy.core.settings import Settings
from scadbuddy.crud.guard import CrudCaller, crud_router
from scadbuddy.main import create_app
from tests.conftest import UNUSED_DATABASE_URL, UNUSED_TEMPORAL_ADDRESS


def _routes() -> list[Route]:
    routes: list[Route] = []
    for info in pkgutil.iter_modules(scadbuddy.api.__path__):
        router = getattr(importlib.import_module(f"scadbuddy.api.{info.name}"), "router", None)
        if isinstance(router, APIRouter):
            routes += [r for r in router.routes if isinstance(r, APIRoute | APIWebSocketRoute)]
    return routes


ROUTES = _routes()


def test_every_route_has_a_class() -> None:
    assert ROUTES
    for route in ROUTES:
        assert route_class(route) in (
            "public",
            "api",
            "person",
            "internal.outputs",
            "internal.library",
            "internal.workspace",
            "transfer",
            "exchange",
            "crud.projects",
            "crud.render",
            "crud.print",
            "crud.storefront",
            "crud.agent",
            "crud.intake",
            "crud.profile-fetch",
            "crud.camera",
            "crud.camera-relay",
            "crud.fleet",
            "crud.inventory",
            "crud.fleet-rotator",
            "flow.host",
        )


def test_every_named_endpoint_and_module_exists() -> None:
    names = {endpoint_name(route) for route in ROUTES}
    modules = {route.endpoint.__module__ for route in ROUTES}
    assert names >= PUBLIC_ENDPOINTS
    assert names >= set(PERSON_ENDPOINTS)
    assert names >= EXCHANGE_ENDPOINTS
    assert names >= FLOW_HOST_ENDPOINTS
    assert modules >= PUBLIC_MODULES
    assert set(INTERNAL_MODULES) <= modules


def test_every_person_route_names_its_area() -> None:
    """Each `person` route names the area `allow_anonymous` lets an anonymous caller through
    (#9412), so no person route is added that the setting cannot reach or that `all` misses."""
    missing = {
        endpoint_name(route): PERSON_ENDPOINTS.get(endpoint_name(route))
        for route in ROUTES
        if route_class(route) == "person"
        and PERSON_ENDPOINTS.get(endpoint_name(route)) not in PERSON_AREAS
    }
    assert not missing, missing


def test_every_scriptless_get_is_a_get_route() -> None:
    gets = {
        (route.endpoint.__module__, route.path)
        for route in ROUTES
        if isinstance(route, APIRoute) and "GET" in (route.methods or ())
    }
    assert gets >= SCRIPTLESS_GETS, SCRIPTLESS_GETS - gets


def test_a_files_bytes_are_scriptless_gets_on_every_entity() -> None:
    """An `<img>`, `<video>` or download link carries no header, so an entity's file
    and its thumbnail pass on the cookie as an order's do."""
    served = {
        route.path
        for route in ROUTES
        if route.endpoint.__module__ == "scadbuddy.api.entity_attachments" and scriptless(route)
    }
    assert served == {
        "/entities/{ref}/attachments/{attachment_id}/content",
        "/entities/{ref}/attachments/{attachment_id}/thumbnail",
    }


def test_an_endpoint_only_a_person_may_call_is_person() -> None:
    """`browser_only` (api/flows.py) refuses agents today; the gate's class must too."""
    for route in ROUTES:
        source = inspect.getsource(route.endpoint)
        if "browser_only(" in source:
            assert route_class(route) == "person", endpoint_name(route)


def test_the_internal_routes_are_internal() -> None:
    for route in ROUTES:
        if route.path.startswith("/internal/"):
            assert route_class(route) != "api", endpoint_name(route)


def _mounted(routes: Sequence[BaseRoute]) -> list[Route]:
    """Every route of the app, through the nested routers FastAPI keeps (>= 0.140)."""
    found: list[Route] = []
    for route in routes:
        if isinstance(route, APIRoute | APIWebSocketRoute):
            found.append(route)
        elif (inner := getattr(route, "routes", None)) is not None:
            found += _mounted(inner)
        elif (router := getattr(route, "original_router", None)) is not None:
            found += _mounted(router.routes)
    return found


def _depends_on_guard(route: Route, caller: str) -> bool:
    return any(
        d.call is not None and d.call.__name__ == f"require_crud_{caller}"
        for d in _all_dependencies(route.dependant)
    )


def _all_dependencies(dependant: Dependant) -> list[Dependant]:
    return [d for sub in dependant.dependencies for d in (sub, *_all_dependencies(sub))]


def test_every_crud_route_has_its_callers_class_and_guard() -> None:
    app = create_app(
        Settings(
            frontend_dir=Path("/nonexistent"),
            database_url=UNUSED_DATABASE_URL,
            temporal_address=UNUSED_TEMPORAL_ADDRESS,
        )
    )
    checked: set[str] = set()
    for route in _mounted(app.routes):
        match = re.match(r"(?:/api/v1)?/internal/crud/([a-z-]+)/", route.path)
        if match:
            caller = match.group(1)
            assert route_class(route) == f"crud.{caller}", route.path
            assert _depends_on_guard(route, caller), route.path
            checked.add(caller)
    # Each caller's `GET …/areas` at least (`api/crud_areas.py`).
    assert checked == set(get_args(CrudCaller))


def test_a_crud_router_route_is_classed_and_guarded() -> None:
    """The check above is empty until the first CRUD route lands; this one is not."""
    router = crud_router("render")

    @router.get("/x")
    def x() -> None: ...

    app = FastAPI()
    app.include_router(router, prefix="/api/v1")
    routes = [r for r in _mounted(app.routes) if r.path.endswith("/crud/render/x")]
    assert len(routes) == 1
    assert route_class(routes[0]) == "crud.render"
    assert _depends_on_guard(routes[0], "render")
    assert not _depends_on_guard(routes[0], "print")


def test_the_storefront_router_has_the_standard_prefix() -> None:
    """#5282: the storefront's CRUD routes are under `/internal/crud/storefront/`, as
    every caller's are."""
    router = crud_router("storefront")

    @router.get("/x")
    def x() -> None: ...

    app = FastAPI()
    app.include_router(router, prefix="/api/v1")
    routes = [r for r in _mounted(app.routes) if r.path.endswith("/x")]
    assert [r.path.removeprefix("/api/v1") for r in routes] == ["/internal/crud/storefront/x"]
    assert route_class(routes[0]) == "crud.storefront"
    assert _depends_on_guard(routes[0], "storefront")


AT = datetime(2026, 11, 1, tzinfo=UTC)


def _person(kind: SessionKind = "login") -> Person:
    return Person(
        AuthSession(
            id_hash=b"\0" * 32,
            principal="user:i#s",
            issuer="i",
            subject="s",
            name=None,
            email=None,
            kind=kind,
            created_at=AT,
            last_seen_at=AT,
            idle_expires_at=AT,
            absolute_expires_at=AT,
        )
    )


@pytest.mark.parametrize(
    ("route_cls", "caller", "header", "reason"),
    [
        ("public", ANONYMOUS, False, None),
        ("transfer", ANONYMOUS, False, None),
        # #5494: the exchange's proof is in its body.
        ("exchange", ANONYMOUS, False, None),
        # The render worker's credential reaches no route yet (#5298 adds `crud.render`).
        ("api", Service("render", frozenset({"crud.render"})), False, "out_of_scope"),
        ("internal.outputs", Service("render", frozenset({"crud.render"})), False, "out_of_scope"),
        ("api", ANONYMOUS, False, "signed_out"),
        ("api", _person(), True, None),
        ("api", _person(), False, "no_request_header"),
        ("api", _person("delegated"), True, None),
        ("person", _person(), True, None),
        ("person", _person("break_glass"), True, None),
        ("person", _person("delegated"), True, "not_a_person"),
        ("person", Service("agent", frozenset({"api"})), True, "not_a_person"),
        ("person", ANONYMOUS, False, "signed_out"),
        ("internal.outputs", ANONYMOUS, False, "no_credential"),
        ("crud.render", ANONYMOUS, False, "no_credential"),
        ("crud.render", _person(), True, "no_credential"),
        ("crud.render", Service("render", frozenset({"crud.render"})), False, None),
        ("crud.render", Service("print", frozenset({"crud.print"})), False, "wrong_caller"),
        ("crud.render", Service("print", frozenset({"crud.render"})), False, "wrong_caller"),
        ("crud.projects", Service("projects", frozenset({"api"})), False, "out_of_scope"),
        # #5298: a flow host route takes everyone an `api` route takes, and the projects
        # credential, which holds `flow.host` and not `api`.
        ("flow.host", Service("projects", frozenset({"flow.host"})), False, None),
        ("api", Service("projects", frozenset({"flow.host"})), False, "out_of_scope"),
        ("flow.host", Service("projects", frozenset({"api"})), False, None),
        ("flow.host", Service("agent", frozenset({"api"})), False, None),
        ("flow.host", Service("print", frozenset({"internal.outputs"})), False, "out_of_scope"),
        ("flow.host", ANONYMOUS, False, "signed_out"),
        ("flow.host", _person(), True, None),
        ("flow.host", _person(), False, "no_request_header"),
        ("flow.host", _person("delegated"), True, None),
        ("internal.outputs", _person(), True, "no_credential"),
        ("internal.outputs", Service("print", frozenset({"internal.outputs"})), False, None),
        (
            "internal.library",
            Service("print", frozenset({"internal.outputs"})),
            False,
            "out_of_scope",
        ),
    ],
)
def test_would_refuse(route_cls: object, caller: object, header: bool, reason: object) -> None:
    assert (
        would_refuse(route_cls, caller, request_header=header, header_needed=True)  # type: ignore[arg-type]
        == reason
    )


def test_a_personal_token_takes_a_flow_host_route_as_an_api_one() -> None:
    for scope, method, reason in (
        ("read", "GET", None),
        ("read", "POST", "out_of_scope"),
        ("write", "POST", None),
    ):
        token = PersonalToken("t1", "user:i#s", scope)
        for route_cls in ("api", "flow.host"):
            assert (
                would_refuse(
                    route_cls, token, request_header=False, header_needed=True, method=method
                )
                == reason
            ), (route_cls, scope, method)


def test_no_header_is_needed_where_none_can_be_sent() -> None:
    assert would_refuse("api", _person(), request_header=False, header_needed=False) is None


def test_only_the_webhook_is_public_among_payments_routes() -> None:
    classes = {endpoint_name(r): route_class(r) for r in ROUTES if "payment" in r.path}
    assert sorted(n for n, c in classes.items() if c == "public") == [
        # #4961: Plaid's webhook for the linked bank account.
        "scadbuddy.api.bank_link.receive_bank_webhook",
        "scadbuddy.api.payment_webhooks.receive_webhook",
    ]
    assert {n for n, c in classes.items() if c == "person"} == {
        "scadbuddy.api.payments.connect_provider",
        "scadbuddy.api.payments.disconnect_provider",
        "scadbuddy.api.payments.default_provider",
        # #4961: the bank account's keys and link; reading it is any api caller's.
        "scadbuddy.api.bank_link.put_bank_keys",
        "scadbuddy.api.bank_link.delete_bank_keys",
        "scadbuddy.api.bank_link.create_bank_link_token",
        "scadbuddy.api.bank_link.create_bank_link",
        "scadbuddy.api.bank_link.delete_bank_link",
        "scadbuddy.api.bank_link.reconnect_bank_link",
    }


def test_only_a_person_confirms_or_dismisses_a_suggested_deposit() -> None:
    """#4961: a suggestion is never recorded by itself; reading them is any api caller's."""
    classes = {endpoint_name(r): route_class(r) for r in ROUTES if "/bank-deposits" in r.path}
    assert classes == {
        "scadbuddy.api.order_bank_deposits.list_order_bank_deposits": "api",
        "scadbuddy.api.order_bank_deposits.record_order_bank_deposit": "person",
        "scadbuddy.api.order_bank_deposits.dismiss_order_bank_deposit": "person",
    }


def test_only_a_person_marks_a_message_sent() -> None:
    """#5660: the agent claims a message and records its outcome; only a person says an
    unknown one reached the customer."""
    classes = {endpoint_name(r): route_class(r) for r in ROUTES if "/messages" in r.path}
    assert classes == {
        "scadbuddy.api.order_messages.list_order_messages": "api",
        "scadbuddy.api.order_messages.check_order_message": "api",
        "scadbuddy.api.order_messages.claim_order_message": "api",
        "scadbuddy.api.order_messages.record_order_message_outcome": "api",
        "scadbuddy.api.order_messages.mark_order_message_sent": "person",
    }


def test_profile_fetch_caller_has_its_scope() -> None:
    assert CRUD_CLASSES["profile-fetch"] == "crud.profile-fetch"
    assert SCOPES["profile-fetch"] == frozenset({"crud.profile-fetch"})
    match = CRUD_PATH.match("/api/v1/internal/crud/profile-fetch/areas")
    assert match is not None
    assert match.group(1) == "profile-fetch"


def test_camera_scopes() -> None:
    assert SCOPES["camera"] == frozenset({"crud.camera"})
    assert SCOPES["camera-relay"] == frozenset({"crud.camera-relay"})


def test_camera_routes_classed() -> None:
    for caller in ("camera", "camera-relay"):
        path = f"/api/v1/internal/crud/{caller}/x"
        match = CRUD_PATH.match(path)
        assert match is not None
        assert CRUD_CLASSES[match.group(1)] == f"crud.{caller}"
    camera = Service("camera", frozenset({"crud.camera"}))
    relay = Service("camera-relay", frozenset({"crud.camera-relay"}))
    assert would_refuse("crud.camera", camera, request_header=False, header_needed=False) is None
    assert (
        would_refuse("crud.camera-relay", relay, request_header=False, header_needed=False) is None
    )
    assert (
        would_refuse("crud.camera-relay", camera, request_header=False, header_needed=False)
        == "wrong_caller"
    )
    assert (
        would_refuse("crud.camera", relay, request_header=False, header_needed=False)
        == "wrong_caller"
    )


def test_fleet_scope_and_route_class() -> None:
    assert SCOPES["fleet"] == frozenset({"crud.fleet"})
    match = CRUD_PATH.match("/api/v1/internal/crud/fleet/changes")
    assert match is not None
    assert CRUD_CLASSES[match.group(1)] == "crud.fleet"
    fleet = Service("fleet", frozenset({"crud.fleet"}))
    camera = Service("camera", frozenset({"crud.camera"}))
    assert would_refuse("crud.fleet", fleet, request_header=False, header_needed=False) is None
    assert (
        would_refuse("crud.fleet", camera, request_header=False, header_needed=False)
        == "wrong_caller"
    )


def test_fleet_rotator_scope_and_route_class() -> None:
    assert SCOPES["fleet-rotator"] == frozenset({"crud.fleet-rotator"})
    match = CRUD_PATH.match("/api/v1/internal/crud/fleet-rotator/machines/x")
    assert match is not None
    assert CRUD_CLASSES[match.group(1)] == "crud.fleet-rotator"
    rotator = Service("fleet-rotator", frozenset({"crud.fleet-rotator"}))
    fleet = Service("fleet", frozenset({"crud.fleet"}))
    assert (
        would_refuse("crud.fleet-rotator", rotator, request_header=False, header_needed=False)
        is None
    )
    assert (
        would_refuse("crud.fleet-rotator", fleet, request_header=False, header_needed=False)
        == "wrong_caller"
    )
    assert (
        would_refuse("crud.fleet", rotator, request_header=False, header_needed=False)
        == "wrong_caller"
    )
