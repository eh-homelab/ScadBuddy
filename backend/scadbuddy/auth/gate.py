"""``AuthGate`` (spec 2026-11-01 §8.1): resolves each request's caller once and puts it on
the ASGI scope, where ``CallerDep`` reads it.

It refuses nothing itself: a request with neither a session cookie nor a bearer (a
service credential ``sbsvc_…``, plan phase 4, or a personal access token ``sbpat_…``,
phase 6) costs no lookup, and one whose lookup fails (the database unreachable) is
anonymous. With no live session, Pomerium's signed identity header is checked
(`auth/front_door.py`, #9444) while its setting is on. ``auth/check.py`` decides once
the route is matched: ``observe`` counts what ``enforce`` refuses (plan phases 3 and 8).
"""

from __future__ import annotations

import asyncio
import logging
import time
from collections.abc import Callable
from typing import Protocol

import psycopg
from starlette.datastructures import Headers
from starlette.requests import cookie_parser
from starlette.types import ASGIApp, Receive, Scope, Send

from scadbuddy.auth.front_door import HEADER as FRONT_DOOR_HEADER
from scadbuddy.auth.models import (
    ANONYMOUS,
    AuthSession,
    Caller,
    Person,
    PersonalToken,
    Service,
)

logger = logging.getLogger(__name__)

#: The session cookie (§5.2). ``__Host-``: ``Secure``, ``Path=/`` and no ``Domain``.
SESSION_COOKIE = "__Host-scadbuddy_session"
#: Where the caller sits on the scope (an ASGI extension key of ours).
CALLER_SCOPE_KEY = "scadbuddy.caller"
#: Set on the scope when a service credential's lookup failed (#10433): the CRUD guard then
#: answers 503, not 401, so the caller keeps a credential nobody could check.
LOOKUP_FAILED_SCOPE_KEY = "scadbuddy.credential_lookup_failed"
#: A failed lookup is logged at most this often, so a Postgres outage does not write a
#: line for every request that carries a cookie.
FAILURE_LOG_INTERVAL = 60.0


class SessionLookup(Protocol):
    def resolve(self, token: str) -> AuthSession | None: ...


class CredentialLookup(Protocol):
    def resolve(self, token: str) -> Service | None: ...


class TokenLookup(Protocol):
    def resolve(self, token: str) -> PersonalToken | None: ...


class FrontDoorLookup(Protocol):
    """`auth/front_door.py` `FrontDoor`: ``source`` names who sent a refused header."""

    def resolve(self, header: str, source: str) -> Person | None: ...


#: A service credential's prefix (`auth/service_credentials.py`), in the bearer header.
SERVICE_PREFIX = "sbsvc_"
#: A personal access token's (`auth/personal_tokens.py`, #4975 phase 6).
TOKEN_PREFIX = "sbpat_"


class AuthGate:
    def __init__(
        self,
        app: ASGIApp,
        *,
        sessions: Callable[[], SessionLookup],
        credentials: Callable[[], CredentialLookup] | None = None,
        tokens: Callable[[], TokenLookup] | None = None,
        front_door: Callable[[], FrontDoorLookup] | None = None,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self.app = app
        self.sessions = sessions
        self.credentials = credentials
        self.tokens = tokens
        self.front_door = front_door
        self._clock = clock
        self._logged_at: float | None = None
        self._unlogged = 0

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] in ("http", "websocket"):
            scope[CALLER_SCOPE_KEY] = await self._caller(scope)
        await self.app(scope, receive, send)

    async def _caller(self, scope: Scope) -> Caller:
        headers = Headers(scope=scope)
        scheme, _, bearer = (headers.get("authorization") or "").partition(" ")
        if (
            self.credentials is not None
            and scheme.lower() == "bearer"
            and bearer.startswith(SERVICE_PREFIX)
        ):
            # A service credential (§7.1); a cookie beside it is not looked at.
            try:
                service = await asyncio.to_thread(self.credentials().resolve, bearer.strip())
            except psycopg.Error as error:
                self._log_failure(error)
                scope[LOOKUP_FAILED_SCOPE_KEY] = True
                return ANONYMOUS
            return ANONYMOUS if service is None else service
        if (
            self.tokens is not None
            and scheme.lower() == "bearer"
            and bearer.startswith(TOKEN_PREFIX)
        ):
            # A person's access token (§7.5); a cookie beside it is not looked at.
            try:
                personal = await asyncio.to_thread(self.tokens().resolve, bearer.strip())
            except psycopg.Error as error:
                self._log_failure(error)
                return ANONYMOUS
            return ANONYMOUS if personal is None else personal
        header = headers.get("cookie")
        token = cookie_parser(header).get(SESSION_COOKIE) if header else None
        if token:
            try:
                session = await asyncio.to_thread(self.sessions().resolve, token)
            except psycopg.Error as error:
                self._log_failure(error)
                return ANONYMOUS
            if session is not None:
                return Person(session)
        # No live session: Pomerium's signed identity (#9444), while its setting is on.
        assertion = headers.get(FRONT_DOOR_HEADER)
        if self.front_door is None or not assertion:
            return ANONYMOUS
        client = scope.get("client")
        source = client[0] if client else "unknown"
        try:
            person = await asyncio.to_thread(self.front_door().resolve, assertion, source)
        except psycopg.Error as error:
            self._log_failure(error)
            return ANONYMOUS
        return ANONYMOUS if person is None else person

    def _log_failure(self, error: psycopg.Error) -> None:
        now = self._clock()
        if self._logged_at is not None and now - self._logged_at < FAILURE_LOG_INTERVAL:
            self._unlogged += 1
            return
        # The type only: a driver's message can carry the connection's host and user.
        logger.warning(
            "session lookup failed (%s); serving the request as anonymous",
            type(error).__name__,
            extra={"failures_since_last_logged": self._unlogged},
        )
        self._logged_at = now
        self._unlogged = 0


def lookup_failed(scope: Scope) -> bool:
    """Whether the request's service credential could not be looked up (the database out of
    reach), which says nothing of the credential."""
    return bool(scope.get(LOOKUP_FAILED_SCOPE_KEY))


def caller_of(scope: Scope) -> Caller:
    """The caller ``AuthGate`` resolved, or anonymous where it did not run."""
    caller: Caller = scope.get(CALLER_SCOPE_KEY, ANONYMOUS)
    return caller
