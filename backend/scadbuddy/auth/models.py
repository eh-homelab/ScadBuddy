"""Who a request is from (spec 2026-11-01 §4, §5.2): a person with a session, a service
with a credential, or nobody."""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timedelta
from typing import Literal, TypeGuard

#: How a session was made: the OIDC login, a delegation to a browser the agent drives
#: (§7.4), the break-glass link (§9.3), or Pomerium's signed identity (#9444,
#: `auth/front_door.py`), which has no row.
SessionKind = Literal["login", "delegated", "break_glass", "front_door"]
#: The kinds of a person signed in themselves: what the ``person`` routes take. A
#: ``front_door`` caller exists only while the setting ``front_door_identity`` is on.
SIGNED_IN_KINDS = frozenset({"login", "break_glass", "front_door"})

#: D5: a session lapses after this long unused, and after ABSOLUTE_LIFETIME whatever.
IDLE_TIMEOUT = timedelta(days=14)
ABSOLUTE_LIFETIME = timedelta(days=30)
#: The idle deadline moves at most this often, so a busy page does not write on every
#: request (§5.2).
SLIDE_INTERVAL = timedelta(minutes=1)


def principal_for(issuer: str, subject: str) -> str:
    """A person's principal, the shape of ``/mcp``'s ``oidc:<issuer>#<sub>``
    (``agent/src/auth/principal.ts``)."""
    return f"user:{issuer}#{subject}"


@dataclass(frozen=True)
class AuthSession:
    """A live ``auth_sessions`` row."""

    id_hash: bytes
    principal: str
    issuer: str
    subject: str
    name: str | None
    email: str | None
    kind: SessionKind
    created_at: datetime
    last_seen_at: datetime
    idle_expires_at: datetime
    absolute_expires_at: datetime
    #: For the person's own list of their sessions only, never a check.
    client_address: str | None = None
    user_agent: str | None = None


@dataclass(frozen=True)
class Person:
    """A request carrying a live session cookie."""

    session: AuthSession

    @property
    def principal(self) -> str:
        return self.session.principal


@dataclass(frozen=True)
class Service:
    """A request carrying a service credential (§7), as `AuthGate` resolves
    ``Authorization: Bearer sbsvc_…`` (`auth/service_credentials.py`)."""

    caller: str
    scopes: frozenset[str]
    #: The credential's row id, for a log of what it was given (#5298 D8); not compared.
    credential_id: str | None = field(default=None, compare=False)


@dataclass(frozen=True)
class PersonalToken:
    """A request carrying a person's access token (§7.5, `auth/personal_tokens.py`): the
    person who minted it, on the ``api`` routes, writing only with scope ``write``."""

    token_id: str
    principal: str
    scope: str


@dataclass(frozen=True)
class Anonymous:
    """A request with no live session or credential. On a ``person`` route whose area the
    setting ``allow_anonymous`` names, ``auth/check.py`` ``auth_check`` gives it
    ``principal``: the one ``person_routes_anonymous_as`` names, else ``user:anonymous``
    (#9412, #9453). Go's copy is a ``tools/go/core/internal/auth`` ``Caller`` of kind
    anonymous."""

    principal: str | None = None


ANONYMOUS = Anonymous()

Caller = Person | Service | PersonalToken | Anonymous


def signed_in_themselves(caller: Caller) -> TypeGuard[Person]:
    """Whether ``caller`` is a person signed in themselves (:data:`SIGNED_IN_KINDS`). Go's
    copy is ``tools/go/core/internal/auth`` ``Caller.SignedIn``."""
    return isinstance(caller, Person) and caller.session.kind in SIGNED_IN_KINDS
