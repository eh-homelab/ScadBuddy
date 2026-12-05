"""The gate's per-route check (#4975 phase 3, spec 2026-11-01 §8, §9.1), an app-wide
dependency: it runs once the route is matched, for HTTP and WebSocket routes alike, so it
knows the route's class. ``AuthGate`` has already put the caller on the scope.

In ``observe`` what ``enforce`` would refuse is served, counted as
``scadbuddy_auth_would_refuse_total{class, reason}`` and logged once per class and
reason a minute; in ``off`` nothing is looked at, except a ``fleet`` access token, which
every mode refuses where ``enforce`` would (#8041), and the settings of who else passes the
person routes (#9412), which every mode reads for a caller they may name: an anonymous
caller takes the principal ``person_routes_anonymous_as`` names (``user:anonymous`` when it
names none) on a ``person`` route whose area ``allow_anonymous`` names, and, outside ``off``,
on an ``api`` or ``flow.host`` route while it names ``all``, and a handler's own
person check takes it for an area that setting names (`auth/routes.py` ``let_anonymous``); a
caller ``person_routes_also_allow`` names passes the handlers' own person checks
(`core/authorship.py` ``let_person_by_setting``). ``enforce`` (plan phase 8) refuses the
same requests (§8.2): a missing or dead credential is 401 ``…/auth/signed-out``, with
``WWW-Authenticate: Bearer`` where a bearer is what is wanted, and a live one without the
class is 403 ``…/auth/forbidden``. A socket is closed with 1008 before it is accepted
(§5.4).
"""

from __future__ import annotations

import asyncio
import logging
import re
from collections.abc import Collection

import psycopg
from fastapi import WebSocketException, status
from fastapi.routing import APIRoute, APIWebSocketRoute
from starlette.requests import HTTPConnection

from scadbuddy.api.deps import get_state
from scadbuddy.auth.component import AUTH
from scadbuddy.auth.gate import CALLER_SCOPE_KEY, caller_of
from scadbuddy.auth.models import Anonymous, PersonalToken
from scadbuddy.auth.personal_tokens import PERSON_SCOPES
from scadbuddy.auth.routes import (
    ANONYMOUS_PRINCIPAL,
    ANY_LOGIN_CLASSES,
    REQUEST_HEADER,
    Reason,
    RouteClass,
    anonymous_allowed,
    let_anonymous,
    passes_person,
    person_area,
    person_entry,
    route_class,
    scriptless,
    would_refuse,
)
from scadbuddy.core.authorship import AUTHOR_REFUSAL_KEY, MAX_PRINCIPAL, let_person_by_setting
from scadbuddy.core.problems import ApiError
from scadbuddy.library.settings_store import (
    ALLOW_ANONYMOUS,
    PERSON_ROUTES_ALSO_ALLOW,
    PERSON_ROUTES_ANONYMOUS_AS,
    SettingsStore,
)

logger = logging.getLogger(__name__)

PROBLEMS = "https://scadbuddy.dev/problems/auth/"
SIGNED_OUT = f"{PROBLEMS}signed-out"
FORBIDDEN = f"{PROBLEMS}forbidden"
#: The reasons that mean no live credential at all: 401, so a page signs in again.
UNAUTHENTICATED: frozenset[Reason] = frozenset({"signed_out", "no_credential"})
#: What each refusal says, safely: never the credential or who it belongs to.
_DETAILS: dict[Reason, str] = {
    "signed_out": "Sign in to ScadBuddy: this request carries no live session.",
    "no_credential": "This route needs a service credential with its scope.",
    "not_a_person": "Only a person signed in themselves may do this.",
    "out_of_scope": "This credential's scope does not cover this request.",
    "wrong_caller": "These routes belong to another service.",
    "no_request_header": "A signed-in request from the page carries X-ScadBuddy-Request: 1.",
    "author_header": "This caller may not name an author.",
    "wrong_author": "This caller may not name that author.",
}


def refusal(route_cls: RouteClass, reason: Reason, *, bearer: bool) -> ApiError:
    """``enforce``'s answer to a request :func:`would_refuse` refuses (§8.2)."""
    if reason in UNAUTHENTICATED:
        service_only = route_cls.startswith(("internal.", "crud."))
        wants_bearer = bearer or service_only
        return ApiError(
            401,
            _DETAILS[reason],
            type_=SIGNED_OUT,
            headers={"WWW-Authenticate": 'Bearer realm="scadbuddy"'} if wants_bearer else None,
            reason=reason,
        )
    return ApiError(403, _DETAILS[reason], type_=FORBIDDEN, reason=reason)


#: A principal ``person_routes_anonymous_as`` may name: Go's ``principalPattern``.
_PRINCIPAL = re.compile(rf"^[\x21-\x7e]{{1,{MAX_PRINCIPAL}}}\Z")


def _person_also(store: SettingsStore) -> Collection[str]:
    """What ``person_routes_also_allow`` holds: Go's ``ReadPersonAlso``. A failed read is the
    default, and logged."""
    try:
        return list(store.get(PERSON_ROUTES_ALSO_ALLOW) or ())
    except psycopg.Error as error:
        # The type only: a driver's message can carry the connection's host and user.
        logger.warning(
            "the setting person_routes_also_allow was not read (%s); a person route takes a"
            " person signed in themselves only",
            type(error).__name__,
        )
        return ()


def _anonymous_allowance(store: SettingsStore) -> tuple[Collection[str], str]:
    """What ``allow_anonymous`` holds and the principal an anonymous caller acts as: Go's
    ``Resolver.anonymousAs``. ``person_routes_anonymous_as``, or ``user:anonymous`` when it
    names no principal. A failed read lets the caller through nothing, and is logged."""
    try:
        allow = list(store.get(ALLOW_ANONYMOUS) or ())
        principal = store.get(PERSON_ROUTES_ANONYMOUS_AS) if allow else None
    except psycopg.Error as error:
        logger.warning(
            "the setting allow_anonymous was not read (%s); an anonymous caller passes no"
            " person route",
            type(error).__name__,
        )
        return (), ANONYMOUS_PRINCIPAL
    if not isinstance(principal, str) or not _PRINCIPAL.match(principal):
        principal = ANONYMOUS_PRINCIPAL
    return allow, principal


async def auth_check(connection: HTTPConnection) -> None:
    state = get_state(connection)
    caller = caller_of(connection.scope)
    fleet = isinstance(caller, PersonalToken) and caller.scope not in PERSON_SCOPES
    route = connection.scope.get("route")
    if not isinstance(route, APIRoute | APIWebSocketRoute):
        return
    route_cls = route_class(route)
    websocket = connection.scope["type"] == "websocket"
    request_header = connection.headers.get(REQUEST_HEADER) == "1"
    # A browser cannot add a header to a socket's handshake; `Origin` covers it.
    header_needed = not websocket and not scriptless(route)
    also: Collection[str] = ()
    if isinstance(caller, Anonymous):
        # Only a request from ScadBuddy's own page (the header) or a scriptless GET acts as
        # the principal, so that another site's page cannot.
        if not websocket and (request_header or not header_needed):
            allow, principal = await asyncio.to_thread(_anonymous_allowance, state.settings_store)
            if allow:
                let_anonymous(allow, principal)
            # A route any login passes is one more only where something is refused (not
            # `off`), so in `off` the caller there stays as it is.
            any_login = route_cls in ANY_LOGIN_CLASSES and state.settings.auth_mode != "off"
            if (route_cls == "person" or any_login) and anonymous_allowed(
                allow, person_area(route)
            ):
                caller = Anonymous(principal=principal)
                connection.scope[CALLER_SCOPE_KEY] = caller
    elif person_entry(caller) is not None:
        also = await asyncio.to_thread(_person_also, state.settings_store)
        if passes_person(caller, also):
            let_person_by_setting()
    if state.settings.auth_mode == "off" and not fleet:
        return
    reason = would_refuse(
        route_cls,
        caller,
        request_header=request_header,
        header_needed=header_needed,
        method=connection.scope.get("method", "GET"),
        person_also=also,
    )
    if reason is not None:
        # A fleet token is refused in every mode (#8041): it is new, so no client needs
        # `off` or `observe` to let it through, and it must never act as its person.
        if state.settings.auth_mode == "enforce" or fleet:
            if websocket:
                # Before it is accepted, as the origin refusal closes one (§5.4).
                raise WebSocketException(code=status.WS_1008_POLICY_VIOLATION)
            raise refusal(
                route_cls, reason, bearer=connection.headers.get("authorization") is not None
            )
        state.components.get(AUTH).would_refuse.note(route_cls, reason, route.path)
    # What `AgentAuthorship` made of the author headers (#4975 phase 5), counted here
    # where the route's class and template are known.
    author_refusal = connection.scope.get(AUTHOR_REFUSAL_KEY)
    if author_refusal is not None:
        state.components.get(AUTH).would_refuse.note(route_cls, author_refusal, route.path)
