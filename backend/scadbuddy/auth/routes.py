"""Route classes and what each takes (#4975 phase 3, spec 2026-11-01 §5.3, §8.1).

Every mounted route falls in exactly one class, by its endpoint: the public ones, the
person-only ones, the service-token exchange, the flow host routes and the internal
modules are named here, and every other ``/api/v1`` route is ``api``.
``tests/auth/test_routes.py`` fails for a name here that matches no route, and for an
endpoint that refuses agents (``browser_only``) that is not ``person``.

:func:`would_refuse` says why ``enforce`` refuses a request, or ``None``.
``auth/check.py`` refuses it in ``enforce`` and counts it in ``observe``.
"""

from __future__ import annotations

import re
from collections.abc import Collection
from contextvars import ContextVar
from typing import Literal, get_args

from fastapi.routing import APIRoute, APIWebSocketRoute

from scadbuddy.auth.models import (
    Anonymous,
    Caller,
    Person,
    PersonalToken,
    Service,
    signed_in_themselves,
)
from scadbuddy.auth.personal_tokens import PERSON_SCOPES
from scadbuddy.core.authorship import person_by_setting

RouteClass = Literal[
    "public",
    "api",
    "person",
    "internal.outputs",
    "internal.library",
    "internal.workspace",
    "transfer",
    "exchange",
    # The CRUD routes (#5298): one class per caller, `/internal/crud/<caller>/…`.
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
    # The projects worker's flow host routes (#5298): `api` routes it may call too.
    "flow.host",
]
Reason = Literal[
    "signed_out",
    "not_a_person",
    "no_credential",
    "out_of_scope",
    # Another caller's CRUD routes (#5298): no fresh credential clears it.
    "wrong_caller",
    "no_request_header",
    # The author headers' refusals (#4975 phase 5, `core/authorship.py` `AuthorRefusal`).
    "author_header",
    "wrong_author",
]

#: What a ``read`` access token may send (RFC 9110 §9.2.1's safe methods).
SAFE_METHODS = frozenset({"GET", "HEAD", "OPTIONS"})

#: The callers besides a person signed in themselves (``signed_in_themselves``: a ``login``,
#: ``break_glass`` or ``front_door`` session) that the stored setting
#: ``person_routes_also_allow`` lets through every ``person`` route, Python's and core's
#: (#9412), and every handler's own person check (:func:`person_principal`,
#: `core/authorship.py` ``by_a_person``): a ``delegated`` session (the browser the assistant
#: drives) and a person's access token of scope ``write``. An anonymous caller is the setting
#: ``allow_anonymous``'s (:data:`ALLOW_ANONYMOUS_ENTRIES`). Go's `internal/auth/person.go` names the
#: same.
PersonAlso = Literal["delegated", "write_token"]
PERSON_ALSO: tuple[PersonAlso, ...] = get_args(PersonAlso)

#: The areas of the person routes (#9412): each ``person`` route names one
#: (:data:`PERSON_ENDPOINTS`, Go's ``auth.Route.Area``), and the setting ``allow_anonymous``
#: names the ones an anonymous caller may use. ``fleet``: the fleet's sessions, transcripts,
#: files, chat, logins, machines, rescans, archive, transcript grants and the Fleet page's
#: forward. ``tmux``: a person's tmux commands on a fleet machine. ``settings``: a settings
#: write only a person makes. ``accounts``: the login configuration, sessions, access tokens
#: and service credentials. ``money``: payments, the bank link and an order's bank deposits
#: and messages. ``flows``: a flow's approvals and grants. Go's `internal/auth/person.go`
#: ``Areas`` names the same.
PersonArea = Literal["fleet", "tmux", "settings", "accounts", "money", "flows"]
PERSON_AREAS: tuple[PersonArea, ...] = get_args(PersonArea)
#: What the setting ``allow_anonymous`` may hold: ``all`` (every area, one added later among
#: them) or an area.
AllowAnonymous = Literal["all", "fleet", "tmux", "settings", "accounts", "money", "flows"]
ALLOW_ANONYMOUS_ENTRIES: tuple[AllowAnonymous, ...] = get_args(AllowAnonymous)
#: The principal an anonymous caller acts as while ``person_routes_anonymous_as`` names none
#: (Go's ``auth.AnonymousPrincipal``).
ANONYMOUS_PRINCIPAL = "user:anonymous"


def anonymous_allowed(allow: Collection[str], area: str | None) -> bool:
    """Whether an anonymous caller passes a person route or check of ``area`` while
    ``allow_anonymous`` holds ``allow``: it holds ``all`` or ``area``. A route with no area (an
    ``api`` or ``flow.host`` route, which any login passes) takes ``all`` only."""
    return "all" in allow or (area is not None and area in allow)


#: The classes any login passes (Go's ``auth.AnyLoginClass``): an anonymous caller passes them
#: while ``allow_anonymous`` holds ``all`` (#9412).
ANY_LOGIN_CLASSES: frozenset[str] = frozenset({"api", "flow.host"})


#: What ``auth/check.py`` ``auth_check`` read of ``allow_anonymous`` for an anonymous caller,
#: and the principal it acts as (:func:`let_anonymous`); ``None`` where it read nothing.
_anonymous: ContextVar[tuple[frozenset[str], str] | None] = ContextVar(
    "scadbuddy_anonymous_allowance", default=None
)


def let_anonymous(allow: Collection[str], principal: str) -> None:
    """Records, for :func:`person_principal`, what ``allow_anonymous`` holds for this request's
    anonymous caller and the principal it acts as."""
    _anonymous.set((frozenset(allow), principal))


def person_entry(caller: Caller) -> PersonAlso | None:
    """``caller``'s entry in ``person_routes_also_allow``, or ``None`` for a caller that no
    entry names: an anonymous caller, a service, a read, fleet or transcripts token, and a
    caller with no principal."""
    if isinstance(caller, Person) and caller.session.kind == "delegated" and caller.principal:
        return "delegated"
    if isinstance(caller, PersonalToken) and caller.scope == "write" and caller.principal:
        return "write_token"
    return None


def passes_person(caller: Caller, person_also: Collection[str] = ()) -> bool:
    """Whether ``caller`` passes the ``person`` class while ``person_routes_also_allow``
    holds ``person_also``. An anonymous caller passes with a principal, which ``auth_check``
    gives it only on a route whose area ``allow_anonymous`` names."""
    if signed_in_themselves(caller) or (isinstance(caller, Anonymous) and caller.principal):
        return True
    entry = person_entry(caller)
    return entry is not None and entry in person_also


def person_principal(caller: Caller, area: PersonArea) -> str | None:
    """The principal a person-only action of ``area`` acts for, or ``None``: a person signed
    in themselves, a caller ``auth/check.py`` ``auth_check`` found ``person_routes_also_allow``
    names (`core/authorship.py` ``person_by_setting``), or an anonymous caller while
    ``allow_anonymous`` names ``area`` or ``all`` (:func:`let_anonymous`). Every handler's own
    person check calls it, so that it takes the callers the gate takes."""
    if signed_in_themselves(caller):
        return caller.principal
    if isinstance(caller, Anonymous):
        anonymous = _anonymous.get()
        if anonymous is None or not anonymous_allowed(anonymous[0], area):
            return None
        return anonymous[1]
    if isinstance(caller, Service) or not person_by_setting() or person_entry(caller) is None:
        return None
    return caller.principal


#: The class of core's routes for fleetd, the only ones a ``fleet`` token reaches (#8041).
FLEET_ROTATOR_CLASS = "crud.fleet-rotator"
#: The class of core's fleet read routes, the only ones a ``transcripts`` token reaches (#8612).
TRANSCRIPTS_CLASS = "fleet.transcripts"
#: The one class each scope that acts as no person reaches.
_TOKEN_CLASS = {"fleet": FLEET_ROTATOR_CLASS, "transcripts": TRANSCRIPTS_CLASS}
#: The header every cookie-authenticated request carries (§5.3 layer 3).
REQUEST_HEADER = "x-scadbuddy-request"

#: Anyone: probes, Prometheus, the routes that sign a person in, and a payment webhook.
PUBLIC_MODULES = frozenset({"scadbuddy.api.health", "scadbuddy.api.metrics"})
PUBLIC_ENDPOINTS = frozenset(
    {
        "scadbuddy.api.auth.get_session",
        "scadbuddy.api.auth.login",
        "scadbuddy.api.auth.callback",
        "scadbuddy.api.auth.break_glass",
        # A delegation link's sign-in (#4975 phase 6): the one-time code is the credential.
        "scadbuddy.api.auth.delegated_sign_in",
        # A payment provider's event (#4957): its signature is the credential.
        "scadbuddy.api.payment_webhooks.receive_webhook",
        # Plaid's webhook for the linked bank account (#4961): its JWT is the credential.
        "scadbuddy.api.bank_link.receive_bank_webhook",
    }
)
#: The service-token exchange (#5494, spec 2026-11-05 §6.2): the proof in its body is
#: its credential, so it takes no cookie and no service credential.
EXCHANGE_ENDPOINTS = frozenset({"scadbuddy.api.service_token.exchange_service_token"})
#: A person's own session only (§8.1): what an agent must never do for them, each with its
#: area (:data:`PersonArea`), which ``allow_anonymous`` names to let an anonymous caller do it.
#: ``tests/auth/test_routes.py`` fails for a ``person`` route with no area.
PERSON_ENDPOINTS: dict[str, PersonArea] = {
    # `browser_only` today (`api/flows.py`): a flow's approvals and grants. Its answers
    # are `api` routes, which ask `flow_answerers` and the run's grant (#7471).
    "scadbuddy.api.flows.decide_flow_run": "flows",
    "scadbuddy.api.flows.get_flow_run_proposal": "flows",
    "scadbuddy.api.flows.approve_flow_grant": "flows",
    "scadbuddy.api.flows.decline_flow_grant": "flows",
    "scadbuddy.api.flow_triggers.approve_flow_trigger_grant": "flows",
    "scadbuddy.api.flow_triggers.decline_flow_trigger_grant": "flows",
    # Sign-out, the person's sessions and the login's configuration.
    "scadbuddy.api.auth.logout": "accounts",
    "scadbuddy.api.auth.list_sessions": "accounts",
    "scadbuddy.api.auth.revoke_session": "accounts",
    "scadbuddy.api.auth.revoke_all_sessions": "accounts",
    "scadbuddy.api.auth.get_login_config": "accounts",
    "scadbuddy.api.auth.put_login_config": "accounts",
    "scadbuddy.api.auth.test_login_config": "accounts",
    # A person's access tokens (#4975 phase 6): minted, listed and revoked by them.
    "scadbuddy.api.access_tokens.list_access_tokens": "accounts",
    "scadbuddy.api.access_tokens.create_access_token": "accounts",
    "scadbuddy.api.access_tokens.revoke_access_token": "accounts",
    # The services' credentials (#4975 phase 4).
    "scadbuddy.api.service_credentials.list_service_credentials": "accounts",
    "scadbuddy.api.service_credentials.rotate_service_credential": "accounts",
    "scadbuddy.api.service_credentials.revoke_service_credential": "accounts",
    # Revocation by pod and suspension of a caller (#5494, spec 2026-11-05 §6.5).
    "scadbuddy.api.service_credentials.revoke_pod_service_credentials": "accounts",
    "scadbuddy.api.service_credentials.list_service_callers": "accounts",
    "scadbuddy.api.service_credentials.suspend_service_caller": "accounts",
    "scadbuddy.api.service_credentials.resume_service_caller": "accounts",
    # The shop's payment provider accounts (#4957): settings writes, never an agent's.
    "scadbuddy.api.payments.connect_provider": "money",
    "scadbuddy.api.payments.disconnect_provider": "money",
    "scadbuddy.api.payments.default_provider": "money",
    # The shop's bank account through Plaid (#4961): keys, link and unlink.
    "scadbuddy.api.bank_link.put_bank_keys": "money",
    "scadbuddy.api.bank_link.delete_bank_keys": "money",
    "scadbuddy.api.bank_link.create_bank_link_token": "money",
    "scadbuddy.api.bank_link.create_bank_link": "money",
    "scadbuddy.api.bank_link.delete_bank_link": "money",
    # The storefront's SMTP password (#5283): a settings write, never an agent's.
    "scadbuddy.api.storefront.put_mail_password": "settings",
    "scadbuddy.api.storefront.delete_mail_password": "settings",
    "scadbuddy.api.bank_link.reconnect_bank_link": "money",
    # A suggested deposit is recorded or dismissed by the shop on the order (#4961).
    "scadbuddy.api.order_bank_deposits.record_order_bank_deposit": "money",
    "scadbuddy.api.order_bank_deposits.dismiss_order_bank_deposit": "money",
    # Only a person says a message whose outcome is unknown reached the customer (#5660).
    "scadbuddy.api.order_messages.mark_order_message_sent": "money",
}
#: The public routes the projects worker's flow host functions and grant checks call
#: (#5298): `workflows/flow_tools.py` through `workflows/flow_routes.py`,
#: `workflows/flow_grants.py` `facts_of`, and `flows/print_binding.py` `api_lookup` and
#: `api_drafts` for the `flow_decide` operation. They take everyone `api` takes, as `api`;
#: the projects credential holds `flow.host`, not `api`, and reaches only these.
#: `tests/flows/test_flow_host_paths.py` fails for a call to a route not listed here,
#: and for a listed one nothing calls.
FLOW_HOST_ENDPOINTS = frozenset(
    {
        "scadbuddy.api.jobs.render_model",
        "scadbuddy.api.jobs.get_job",
        "scadbuddy.api.outputs.create_output",
        "scadbuddy.api.outputs.get_output",
        "scadbuddy.api.outputs.arrange_outputs",
        "scadbuddy.api.operations.get_operation",
        "scadbuddy.api.printing.post_run",
        "scadbuddy.api.library_print.post_library_run",
        "scadbuddy.api.printing.get_run",
        "scadbuddy.api.settings.get_print_options",
        "scadbuddy.api.printers.get_printer",
        # A publish's approval binds the hosted plugin's draft digest (#7199).
        "scadbuddy.api.hosted_plugins.hosted_plugin_draft_diff",
        # A line item's print and the read its grant check makes (#4252, orders §7.2).
        "scadbuddy.api.orders.get_order",
        "scadbuddy.api.orders.print_item",
    }
)
#: The hidden internal routes, each the scope of one service credential (§7.1).
INTERNAL_MODULES: dict[str, RouteClass] = {
    "scadbuddy.api.internal": "internal.outputs",
    "scadbuddy.api.internal_library": "internal.library",
    "scadbuddy.api.internal_workspace": "internal.workspace",
    # The slicer's transfer token is that route's credential (C6), unchanged.
    "scadbuddy.api.internal_blobs": "transfer",
}
#: §5.3 (D11): GETs the browser makes without script (an ``<img>``, a ``<video>``, a
#: download link, a template UI's ``import()``), which can carry no header. They change
#: nothing, and pass on the cookie alone. Keyed by module and route path.
SCRIPTLESS_GETS = frozenset(
    {
        ("scadbuddy.api.models", "/models/{slug}/thumbnail"),
        ("scadbuddy.api.media", "/models/{slug}/media/{item_id}"),
        ("scadbuddy.api.media", "/models/{slug}/media/{item_id}/poster"),
        ("scadbuddy.api.media", "/models/{slug}/media/{item_id}/thumbnail"),
        ("scadbuddy.api.lsp", "/models/{slug}/images/{path:path}"),
        ("scadbuddy.api.assets", "/models/{slug}/assets/{asset_id}/content"),
        ("scadbuddy.api.assets", "/models/{slug}/samples/{name}"),
        ("scadbuddy.api.template_ui", "/models/{slug}/ui/{path:path}"),
        ("scadbuddy.api.template_ui", "/models/{slug}/versions/{commit}/ui/{path:path}"),
        ("scadbuddy.api.outputs", "/outputs/{output_id}/thumbnail"),
        ("scadbuddy.api.outputs", "/outputs/{output_id}/plates/{index}/thumbnail"),
        ("scadbuddy.api.outputs", "/outputs/{output_id}/model.3mf"),
        ("scadbuddy.api.outputs", "/outputs/{output_id}/files/{name}"),
        ("scadbuddy.api.library_print", "/print/library/{file_id}/thumbnail"),
        ("scadbuddy.api.library_print", "/print/library/{file_id}/plates/{index}/thumbnail"),
        ("scadbuddy.api.library_print", "/print/library/{file_id}/file"),
        ("scadbuddy.api.prints", "/prints/{archive_id}/thumbnail"),
        ("scadbuddy.api.prints", "/prints/{archive_id}/plates/{index}/thumbnail"),
        ("scadbuddy.api.prints", "/prints/{archive_id}/photos/{filename}"),
        ("scadbuddy.api.prints", "/prints/{archive_id}/timelapse"),
        ("scadbuddy.api.prints", "/prints/{archive_id}/files/sliced"),
        ("scadbuddy.api.prints", "/prints/{archive_id}/files/source"),
        ("scadbuddy.api.prints", "/prints/{archive_id}/attachments/{attachment_id}/file"),
        ("scadbuddy.api.print_history", "/prints/{archive_id}/timelapse/frames/{index}"),
        ("scadbuddy.api.printing", "/print/printers/{printer_id}/camera"),
        ("scadbuddy.api.printing", "/print/printers/{printer_id}/camera/stream"),
        # hls.js and Safari's native <video> send no header (camera live view).
        ("scadbuddy.api.camera", "/camera/live/{printer_id}/hls/{name}"),
        (
            "scadbuddy.api.order_attachments",
            "/orders/{order_id}/attachments/{attachment_id}/content",
        ),
        (
            "scadbuddy.api.order_attachments",
            "/orders/{order_id}/attachments/{attachment_id}/thumbnail",
        ),
        (
            "scadbuddy.api.entity_attachments",
            "/entities/{ref}/attachments/{attachment_id}/content",
        ),
        (
            "scadbuddy.api.entity_attachments",
            "/entities/{ref}/attachments/{attachment_id}/thumbnail",
        ),
        ("scadbuddy.api.flows", "/workflow-runs/{run_id}/images/{name}"),
    }
)

#: A CRUD route's path (#5298): the class is its caller's, whatever the module.
CRUD_PATH = re.compile(r"(?:/api/v1)?/internal/crud/([a-z-]+)(?:/|$)")
CRUD_CLASSES: dict[str, RouteClass] = {
    "projects": "crud.projects",
    "render": "crud.render",
    "print": "crud.print",
    "storefront": "crud.storefront",
    "agent": "crud.agent",
    "intake": "crud.intake",
    "profile-fetch": "crud.profile-fetch",
    "camera": "crud.camera",
    "camera-relay": "crud.camera-relay",
    "fleet": "crud.fleet",
    "inventory": "crud.inventory",
    "fleet-rotator": "crud.fleet-rotator",
}
CRUD_CALLERS = frozenset(CRUD_CLASSES)

Route = APIRoute | APIWebSocketRoute


def endpoint_name(route: Route) -> str:
    return f"{route.endpoint.__module__}.{route.endpoint.__qualname__}"


def person_area(route: Route) -> PersonArea | None:
    """The area of a ``person`` route (:data:`PERSON_ENDPOINTS`), or ``None``."""
    return PERSON_ENDPOINTS.get(endpoint_name(route))


def route_class(route: Route) -> RouteClass:
    module = route.endpoint.__module__
    if module in PUBLIC_MODULES or endpoint_name(route) in PUBLIC_ENDPOINTS:
        return "public"
    if endpoint_name(route) in EXCHANGE_ENDPOINTS:
        return "exchange"
    if endpoint_name(route) in PERSON_ENDPOINTS:
        return "person"
    if endpoint_name(route) in FLOW_HOST_ENDPOINTS:
        return "flow.host"
    if (match := CRUD_PATH.match(route.path)) and match.group(1) in CRUD_CALLERS:
        return CRUD_CLASSES[match.group(1)]
    return INTERNAL_MODULES.get(module, "api")


#: The prefix every listed path sits under once mounted (`main.API_PREFIX`).
API_PREFIX = "/api/v1"


def scriptless(route: Route) -> bool:
    """Whether ``route`` is a listed GET. The matched route's path is its own router's
    (FastAPI >= 0.140 keeps included routers nested, as `core/metrics.py` notes), but a
    path with the prefix is taken too, so a FastAPI that flattens again changes nothing."""
    if not isinstance(route, APIRoute) or "GET" not in (route.methods or ()):
        return False
    path = (
        route.path.removeprefix(API_PREFIX)
        if route.path.startswith(API_PREFIX + "/")
        else route.path
    )
    return (route.endpoint.__module__, path) in SCRIPTLESS_GETS


def would_refuse(
    route_cls: RouteClass,
    caller: Caller,
    *,
    request_header: bool,
    header_needed: bool,
    method: str = "GET",
    person_also: Collection[str] = (),
) -> Reason | None:
    """Why ``enforce`` would refuse this request, or ``None`` (§8.1, §5.3).
    ``header_needed`` is false for a socket and for a scriptless GET. ``person_also`` is
    what the setting ``person_routes_also_allow`` holds (:data:`PERSON_ALSO`), which
    ``auth_check`` reads for a caller an entry names."""
    if route_cls in ("public", "transfer", "exchange"):
        return None
    # A fleet token (#8041, #8179) is fleetd's: core's rotator routes and nothing else. A
    # transcripts token (#8612): core's fleet read routes and nothing else.
    if isinstance(caller, PersonalToken) and caller.scope not in PERSON_SCOPES:
        return None if _TOKEN_CLASS.get(caller.scope) == route_cls else "out_of_scope"
    if route_cls.startswith("internal."):
        # A live service credential without the class is a 403, as on a CRUD route
        # (#5514): a 401 tells the client to exchange again, and it would loop.
        if not isinstance(caller, Service):
            return "no_credential"
        return None if route_cls in caller.scopes else "out_of_scope"
    if route_cls.startswith("crud."):
        # A live service credential of another caller, or without the class, is a 403
        # as `crud/guard.py` answers it in `off`; only no live credential is a 401.
        if isinstance(caller, PersonalToken) and route_cls == FLEET_ROTATOR_CLASS:
            # Only a fleet token, above, may call them; a read or write token may not.
            return "out_of_scope"
        if not isinstance(caller, Service):
            return "no_credential"
        if route_cls.startswith("crud.") and route_cls != f"crud.{caller.caller}":
            return "wrong_caller"
        return None if route_cls in caller.scopes else "out_of_scope"
    # A flow host route is an `api` route, and also the projects credential's (#5298).
    if route_cls == "flow.host" and isinstance(caller, Service) and "flow.host" in caller.scopes:
        return None
    if isinstance(caller, Anonymous):
        # Only with the principal `auth_check` (or core's gate) gives it on a `person` or fleet
        # read route whose area `allow_anonymous` names, or on a route any login passes while
        # it names `all` (#9412, #9453).
        if (
            route_cls in ("person", TRANSCRIPTS_CLASS) or route_cls in ANY_LOGIN_CLASSES
        ) and passes_person(caller, person_also):
            return "no_request_header" if header_needed and not request_header else None
        return "signed_out"
    # A credential whose scopes leave out the public routes (print, render, projects).
    if (
        route_cls in ("api", "flow.host")
        and isinstance(caller, Service)
        and "api" not in caller.scopes
    ):
        return "out_of_scope"
    # A person's access token (§7.5): the api routes only, and writes with `write` only.
    if isinstance(caller, PersonalToken):
        if route_cls == "person":
            return None if passes_person(caller, person_also) else "not_a_person"
        if caller.scope != "write" and method.upper() not in SAFE_METHODS:
            return "out_of_scope"
        return None
    if route_cls == "person" and not (
        isinstance(caller, Person) and passes_person(caller, person_also)
    ):
        return "not_a_person"
    if isinstance(caller, Person) and header_needed and not request_header:
        return "no_request_header"
    return None
