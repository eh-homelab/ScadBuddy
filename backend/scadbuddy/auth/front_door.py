"""The front door's identity (#9444): a person whom Pomerium signed in, read from Pomerium's
signed JWT in ``X-Pomerium-Jwt-Assertion``.

While the stored setting ``front_door_identity`` is on and the issuer, the audience and the
JWKS URL are set, a request that carries no session and no bearer is a person when that
header verifies: an ES256 signature by a key of the JWKS, ``iss`` and ``aud`` equal to the
settings, ``exp`` and ``iat`` within :data:`SKEW` of now, and an ``email`` that
``front_door_people`` lists. The header is never trusted unsigned: a request that reaches
ScadBuddy without Pomerium (the LAN host) can send any header.

The caller is a :class:`~scadbuddy.auth.models.Person` whose session kind is ``front_door``
and whose principal the person's entry names (``email=principal``), else
``user:<issuer>#<email>``. Go core's port is ``tools/go/core/internal/auth/frontdoor.go``;
the shared vectors (``tests/fixtures/auth-vectors.json`` ``front_door``) hold the two equal.
"""

from __future__ import annotations

import base64
import binascii
import json
import logging
import re
import threading
import time
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any

import httpx
from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import encode_dss_signature

from scadbuddy.auth.models import AuthSession, Person

logger = logging.getLogger(__name__)

#: The header Pomerium signs its identity into (pomerium v0.33.1
#: ``authorize/evaluator/headers_evaluator_evaluation.go`` ``fillJWTAssertionHeader``).
HEADER = "x-pomerium-jwt-assertion"
#: How far ``exp`` and ``iat`` may be off this host's clock.
SKEW = 60.0
#: The one algorithm taken: Pomerium's signing key on prod is P-256 (its JWKS, read
#: 2026-12-01).
ALGORITHM = "ES256"
#: How long a JWKS is used before it is read again.
JWKS_TTL = 3600.0
#: A key id the JWKS lacks reads it again at most this often.
JWKS_REFETCH_MIN = 30.0
#: A JWKS larger than this is refused.
JWKS_MAX_BYTES = 64 * 1024
FETCH_TIMEOUT = 5.0
#: Some fronts refuse a default client name (Cloudflare answered 403 to
#: ``Python-urllib/3.12`` on 2026-12-01), so the fetch names itself.
USER_AGENT = "scadbuddy-front-door"
#: A refused header is logged once per source in this long.
LOG_INTERVAL = 600.0
#: The sources remembered for that; past it the memory starts again.
LOG_SOURCES_MAX = 1024

_B64URL = re.compile(r"^[A-Za-z0-9_-]*$")


@dataclass(frozen=True)
class FrontDoorSettings:
    """The stored settings the check reads (``library/settings_store.py``)."""

    enabled: bool = False
    issuer: str | None = None
    audience: str | None = None
    jwks_url: str | None = None
    people: tuple[str, ...] = ()

    def ready(self) -> bool:
        return bool(self.enabled and self.issuer and self.audience and self.jwks_url)


@dataclass(frozen=True)
class Identity:
    email: str
    principal: str
    subject: str
    name: str | None
    issued_at: float
    expires_at: float


def ascii_lower(text: str) -> str:
    """Lower case for A to Z only, as Go's port does it."""
    return text.translate(_LOWER)


_LOWER = {c: c + 32 for c in range(ord("A"), ord("Z") + 1)}


def people_of(entries: Sequence[str], issuer: str) -> dict[str, str]:
    """``front_door_people`` as email to principal. An entry is ``email`` or
    ``email=principal``; with no principal it is ``user:<issuer>#<email>``. The email is
    compared in lower case; a later entry for one email wins."""
    out: dict[str, str] = {}
    for entry in entries:
        email, _, principal = entry.partition("=")
        email = ascii_lower(email.strip())
        principal = principal.strip()
        if not email:
            continue
        out[email] = principal or f"user:{issuer}#{email}"
    return out


def _b64(part: str) -> bytes | None:
    if not _B64URL.match(part) or len(part) % 4 == 1:
        return None
    try:
        return base64.urlsafe_b64decode(part + "=" * (-len(part) % 4))
    except (binascii.Error, ValueError):
        return None


def _object(part: str) -> dict[str, Any] | None:
    raw = _b64(part)
    if raw is None:
        return None
    try:
        value = json.loads(raw)
    except (ValueError, UnicodeDecodeError):
        return None
    return value if isinstance(value, dict) else None


def _number(value: Any) -> float | None:
    if isinstance(value, bool) or not isinstance(value, int | float):
        return None
    return float(value)


def public_keys(jwks: Mapping[str, Any]) -> dict[str, ec.EllipticCurvePublicKey]:
    """The P-256 signing keys of a JWKS document, by ``kid``; any other key is left out."""
    out: dict[str, ec.EllipticCurvePublicKey] = {}
    if not isinstance(jwks, Mapping):
        return out
    keys = jwks.get("keys")
    if not isinstance(keys, list):
        return out
    for key in keys:
        if not isinstance(key, dict):
            continue
        kid, x, y = key.get("kid"), key.get("x"), key.get("y")
        if key.get("kty") != "EC" or key.get("crv") != "P-256":
            continue
        if key.get("use", "sig") != "sig" or key.get("alg", ALGORITHM) != ALGORITHM:
            continue
        if not isinstance(kid, str) or not isinstance(x, str) or not isinstance(y, str):
            continue
        xb, yb = _b64(x), _b64(y)
        if xb is None or yb is None or len(xb) != 32 or len(yb) != 32:
            continue
        try:
            out[kid] = ec.EllipticCurvePublicNumbers(
                int.from_bytes(xb, "big"), int.from_bytes(yb, "big"), ec.SECP256R1()
            ).public_key()
        except ValueError:
            continue
    return out


def key_id(token: str) -> str | None:
    """The ``kid`` of a token's header, or ``None``."""
    head = _object(token.split(".")[0])
    kid = None if head is None else head.get("kid")
    return kid if isinstance(kid, str) else None


def verify(
    token: str,
    settings: FrontDoorSettings,
    keys: Mapping[str, ec.EllipticCurvePublicKey],
    now: float,
) -> tuple[Identity | None, str]:
    """The identity a header names, or ``None`` and why (never the token)."""
    if not settings.ready():
        return None, "off"
    parts = token.split(".")
    if len(parts) != 3:
        return None, "malformed"
    head, claims, signature = _object(parts[0]), _object(parts[1]), _b64(parts[2])
    if head is None or claims is None or signature is None:
        return None, "malformed"
    if head.get("alg") != ALGORITHM:
        return None, "algorithm"
    kid = head.get("kid")
    key = keys.get(kid) if isinstance(kid, str) else None
    if key is None:
        return None, "unknown_key"
    if len(signature) != 64:
        return None, "signature"
    der = encode_dss_signature(
        int.from_bytes(signature[:32], "big"), int.from_bytes(signature[32:], "big")
    )
    try:
        key.verify(der, f"{parts[0]}.{parts[1]}".encode("ascii"), ec.ECDSA(hashes.SHA256()))
    except InvalidSignature:
        return None, "signature"
    if claims.get("iss") != settings.issuer:
        return None, "issuer"
    aud = claims.get("aud")
    if not (aud == settings.audience or (isinstance(aud, list) and settings.audience in aud)):
        return None, "audience"
    exp, iat = _number(claims.get("exp")), _number(claims.get("iat"))
    if exp is None or iat is None:
        return None, "malformed"
    if now >= exp + SKEW:
        return None, "expired"
    if iat > now + SKEW:
        return None, "not_yet_valid"
    email = claims.get("email")
    if not isinstance(email, str) or not email:
        return None, "no_email"
    email = ascii_lower(email)
    principal = people_of(settings.people, settings.issuer or "").get(email)
    if principal is None:
        return None, "not_allowed"
    sub, name = claims.get("sub"), claims.get("name")
    return Identity(
        email=email,
        principal=principal,
        subject=sub if isinstance(sub, str) else "",
        name=name if isinstance(name, str) and name else None,
        issued_at=iat,
        expires_at=exp,
    ), ""


def person_of(identity: Identity, issuer: str) -> Person:
    """The caller a verified header is: a session of kind ``front_door`` with no row
    (``id_hash`` empty, so no revoke or slide finds it), alive until the JWT's ``exp``."""
    at = datetime.fromtimestamp(identity.issued_at, UTC)
    until = datetime.fromtimestamp(identity.expires_at, UTC)
    return Person(
        AuthSession(
            id_hash=b"",
            principal=identity.principal,
            issuer=issuer,
            subject=identity.subject,
            name=identity.name,
            email=identity.email,
            kind="front_door",
            created_at=at,
            last_seen_at=at,
            idle_expires_at=until,
            absolute_expires_at=until,
        )
    )


def fetch_jwks(url: str) -> bytes:
    """One read of a JWKS: https only, no redirect, at most :data:`JWKS_MAX_BYTES`."""
    if not url.startswith("https://"):
        raise ValueError("the front door's JWKS URL must be https")
    with (
        httpx.Client(timeout=FETCH_TIMEOUT, follow_redirects=False) as client,
        client.stream("GET", url, headers={"User-Agent": USER_AGENT}) as response,
    ):
        if response.status_code != 200:
            raise ValueError(f"the JWKS answered HTTP {response.status_code}")
        body = b""
        for chunk in response.iter_bytes():
            body += chunk
            if len(body) > JWKS_MAX_BYTES:
                raise ValueError("the JWKS is too large")
        return body


class FrontDoor:
    """The gate's check (`auth/gate.py`): settings read at each call, the JWKS kept for
    :data:`JWKS_TTL` and read again early for an unknown key id, at most every
    :data:`JWKS_REFETCH_MIN`. ``fresh_settings`` reads the rows past any cache, for a
    recheck that a change's event starts (`api/realtime.py`); ``settings`` when not given."""

    def __init__(
        self,
        settings: Callable[[], FrontDoorSettings],
        *,
        fresh_settings: Callable[[], FrontDoorSettings] | None = None,
        fetch: Callable[[str], bytes] = fetch_jwks,
        clock: Callable[[], float] = time.monotonic,
        wall: Callable[[], float] = time.time,
    ) -> None:
        self._settings = settings
        self._fresh_settings = fresh_settings or settings
        self._fetch = fetch
        self._clock = clock
        self._wall = wall
        self._lock = threading.Lock()
        self._jwks: dict[str, tuple[float, dict[str, ec.EllipticCurvePublicKey]]] = {}
        self._tried: dict[str, float] = {}
        self._logged: dict[str, float] = {}

    def _keys(self, url: str, kid: str | None) -> dict[str, ec.EllipticCurvePublicKey]:
        with self._lock:
            now = self._clock()
            cached = self._jwks.get(url)
            fresh = cached is not None and now - cached[0] < JWKS_TTL
            if fresh and cached is not None and (kid is None or kid in cached[1]):
                return cached[1]
            tried = self._tried.get(url)
            if tried is not None and now - tried < JWKS_REFETCH_MIN:
                return {} if cached is None else cached[1]
            self._tried[url] = now
            try:
                keys = public_keys(json.loads(self._fetch(url)))
            except (httpx.HTTPError, ValueError, TypeError) as error:
                logger.warning("the front door's JWKS could not be read (%s)", type(error).__name__)
                return {} if cached is None else cached[1]
            self._jwks[url] = (now, keys)
            return keys

    def resolve(self, header: str, source: str, *, fresh: bool = False) -> Person | None:
        settings = self._fresh_settings() if fresh else self._settings()
        if not settings.ready() or not header:
            return None
        token = header.strip()
        keys = self._keys(settings.jwks_url or "", key_id(token))
        identity, reason = verify(token, settings, keys, self._wall())
        if identity is None:
            self._refused(source, reason)
            return None
        return person_of(identity, settings.issuer or "")

    def _refused(self, source: str, reason: str) -> None:
        now = self._clock()
        with self._lock:
            last = self._logged.get(source)
            if last is not None and now - last < LOG_INTERVAL:
                return
            if len(self._logged) >= LOG_SOURCES_MAX:
                self._logged.clear()
            self._logged[source] = now
        # The reason and the source only: never the token or its claims.
        logger.warning(
            "refused a front-door identity header (%s); serving the request as anonymous",
            reason,
            extra={"source": source},
        )
