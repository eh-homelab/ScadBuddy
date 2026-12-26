"""The gate's per-route check (#4975 phase 3, spec 2026-11-01 §8, §9.1), an app-wide
dependency: it runs once the route is matched, for HTTP and WebSocket routes alike, so it
knows the route's class. ``AuthGate`` has already put the caller on the scope.

In ``observe`` what ``enforce`` would refuse is served, counted as
``scadbuddy_auth_would_refuse_total{class, reason}`` and logged once per class and
reason a minute; in ``off`` nothing is looked at, except a ``fleet`` access token, which
every mode refuses where ``enforce`` would (#8041). ``enforce`` (plan phase 8) refuses the
same requests (§8.2): a missing or dead credential is 401 ``…/auth/signed-out``, with
``WWW-Authenticate: Bearer`` where a bearer is what is wanted, and a live one without the
class is 403 ``…/auth/forbidden``. A socket is closed with 1008 before it is accepted
(§5.4).

A paired phone's request (#8574, #9003) reaches the API from core with no credential, only
the device's assertion. On the device routes (`DEVICE_ROUTES`) an assertion that verifies for
the request's task is admitted here (#8626): the gate refuses nothing, and the route takes the
answerer this check found (`DEVICE_SCOPE_KEY`) when its label and task match, so an
assertion that expires between the two checks is not served as anonymous.
"""

from __future__ import annotations

import time

from fastapi import WebSocketException, status
from fastapi.routing import APIRoute, APIWebSocketRoute
from starlette.requests import HTTPConnection

from scadbuddy.api.deps import get_state
from scadbuddy.auth.component import AUTH, AuthComponent
from scadbuddy.auth.device_assertion import (
    DEVICE_ASSERTION_HEADER,
    DEVICE_SCOPE_KEY,
    PRINTERS,
    ROUTE_ANSWER,
    ROUTE_PHOTO,
    ROUTE_PRINTERS,
    check_with_keys,
)
from scadbuddy.auth.gate import caller_of
from scadbuddy.auth.models import Anonymous, Caller, PersonalToken
from scadbuddy.auth.personal_tokens import PERSON_SCOPES
from scadbuddy.auth.routes import (
    REQUEST_HEADER,
    Reason,
    RouteClass,
    route_class,
    scriptless,
    would_refuse,
)
from scadbuddy.core.authorship import AUTHOR_REFUSAL_KEY
from scadbuddy.core.problems import ApiError
from scadbuddy.entities.refs import BadEntityRef, EntityRef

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


#: The routes core forwards a paired phone's request to, by method and template (as the
#: matched route holds it, under `/api/v1`), and the label each checks an assertion with
#: (`auth/device_assertion.py`).
DEVICE_ROUTES: dict[tuple[str, str], str] = {
    ("POST", "/tasks/{task_id}/answer"): ROUTE_ANSWER,
    ("POST", "/entities/{ref}/attachments"): ROUTE_PHOTO,
    ("GET", "/print/printers/now"): ROUTE_PRINTERS,
}


def _asserted_task(connection: HTTPConnection, label: str) -> str | None:
    """The task a device route's request asserts for, as the route reads it: the answer's
    ``task_id``; a photo's ``task:<id>`` ref, else its ``task`` query; for the printers' read,
    which is of no task, `PRINTERS`."""
    if label == ROUTE_PRINTERS:
        return PRINTERS
    params = connection.scope.get("path_params") or {}
    if label == ROUTE_ANSWER:
        task = params.get("task_id")
        return task if isinstance(task, str) else None
    try:
        ref = EntityRef.parse(str(params.get("ref", "")))
    except BadEntityRef:
        return None
    return ref.ref if ref.kind == "task" else connection.query_params.get("task")


def admit_device(
    connection: HTTPConnection, route: APIRoute, caller: Caller, auth: AuthComponent
) -> bool:
    """Whether a request with no credential carries a paired phone's assertion that verifies
    for this device route and its task, under the current KEK or the previous one. When it
    does, the answerer is put on the scope for the route."""
    if not isinstance(caller, Anonymous):
        return False
    header = connection.headers.get(DEVICE_ASSERTION_HEADER)
    label = DEVICE_ROUTES.get((connection.scope.get("method", ""), route.path))
    if header is None or label is None:
        return False
    task = _asserted_task(connection, label)
    if task is None:
        return False
    checked = check_with_keys(auth.device_assertion_keys(), header, label, task, time.time())
    if isinstance(checked, str):
        return False
    connection.scope[DEVICE_SCOPE_KEY] = (label, task, checked)
    return True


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


async def auth_check(connection: HTTPConnection) -> None:
    state = get_state(connection)
    caller = caller_of(connection.scope)
    fleet = isinstance(caller, PersonalToken) and caller.scope not in PERSON_SCOPES
    if state.settings.auth_mode == "off" and not fleet:
        return
    route = connection.scope.get("route")
    if not isinstance(route, APIRoute | APIWebSocketRoute):
        return
    route_cls = route_class(route)
    websocket = connection.scope["type"] == "websocket"
    reason = would_refuse(
        route_cls,
        caller,
        request_header=connection.headers.get(REQUEST_HEADER) == "1",
        # A browser cannot add a header to a socket's handshake; `Origin` covers it.
        header_needed=not websocket and not scriptless(route),
        method=connection.scope.get("method", "GET"),
    )
    if (
        reason is not None
        and isinstance(route, APIRoute)
        and admit_device(connection, route, caller, state.components.get(AUTH))
    ):
        reason = None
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
