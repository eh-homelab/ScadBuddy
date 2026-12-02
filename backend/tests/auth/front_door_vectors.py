"""The front door's shared vectors (#9444): `auth-vectors.json` ``front_door``.

The keys are test keys made from fixed numbers (no deployment holds them), and the
signatures are deterministic (RFC 6979), so the file is the same at each run.
`tests/auth/test_auth_vectors.py` writes the cases with `auth/front_door.py` `verify`; Go's
`internal/auth` `VerifyFrontDoor` must give the same answers
(`tools/go/core/internal/auth/frontdoor_test.go`).
"""

from __future__ import annotations

import base64
import json
from dataclasses import asdict, replace
from datetime import UTC, datetime
from typing import Any

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature

from scadbuddy.auth.front_door import FrontDoor, FrontDoorSettings, public_keys, verify

KEY = ec.derive_private_key(0x5CADB0DD1, ec.SECP256R1())
#: Another key, which the JWKS does not hold.
STRANGER = ec.derive_private_key(0x5CADB0DD2, ec.SECP256R1())
KID = "test-key"
HOST = "scadbuddy.sso.example"
NOW = int(datetime(2026, 12, 1, tzinfo=UTC).timestamp())
#: A token for the caller vectors, which run on the real clock: valid until 2100.
FAR = int(datetime(2100, 1, 1, tzinfo=UTC).timestamp())
OWNER = "user:break-glass#break-glass"

SETTINGS = FrontDoorSettings(
    enabled=True,
    issuer=HOST,
    audience=HOST,
    jwks_url="https://authenticate.sso.example/.well-known/pomerium/jwks.json",
    people=(f"owner@example.com={OWNER}", "other@example.com"),
)


def _b64(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def _part(value: Any) -> str:
    return _b64(json.dumps(value, separators=(",", ":")).encode())


def _point(key: ec.EllipticCurvePrivateKey) -> tuple[str, str]:
    numbers = key.public_key().public_numbers()
    return _b64(numbers.x.to_bytes(32, "big")), _b64(numbers.y.to_bytes(32, "big"))


def _jwk(key: ec.EllipticCurvePrivateKey, kid: str, **extra: Any) -> dict[str, Any]:
    x, y = _point(key)
    return {"kty": "EC", "crv": "P-256", "kid": kid, "x": x, "y": y, **extra}


JWKS: dict[str, Any] = {
    "keys": [
        _jwk(KEY, KID, use="sig", alg="ES256"),
        # Left out: an encryption key, another algorithm, another curve, a point off the curve.
        _jwk(STRANGER, "enc", use="enc"),
        _jwk(STRANGER, "rs", alg="RS256"),
        {**_jwk(STRANGER, "p384"), "crv": "P-384"},
        {**_jwk(STRANGER, "off"), "y": _b64((1).to_bytes(32, "big"))},
    ]
}


def sign(
    claims: dict[str, Any],
    *,
    key: ec.EllipticCurvePrivateKey = KEY,
    head: dict[str, Any] | None = None,
) -> str:
    signing = _part(head or {"alg": "ES256", "kid": KID, "typ": "JWT"}) + "." + _part(claims)
    der = key.sign(signing.encode(), ec.ECDSA(hashes.SHA256(), deterministic_signing=True))
    r, s = decode_dss_signature(der)
    return signing + "." + _b64(r.to_bytes(32, "big") + s.to_bytes(32, "big"))


def claims(**changes: Any) -> dict[str, Any]:
    base: dict[str, Any] = {
        "iss": HOST,
        "aud": HOST,
        "iat": NOW - 10,
        "exp": NOW + 290,
        "sub": "pomerium-user-1",
        "email": "Owner@Example.com",
        "name": "The Owner",
    }
    for name, value in changes.items():
        if value is None:
            base.pop(name, None)
        else:
            base[name] = value
    return base


#: A token that verifies on the real clock until 2100, for the caller vectors.
LIVE = sign(claims(iat=NOW, exp=FAR))


def _tampered() -> str:
    head, _, sig = sign(claims()).split(".")
    return f"{head}.{_part(claims(email='other@example.com'))}.{sig}"


def _cases() -> list[tuple[str, FrontDoorSettings, str]]:
    off = replace(SETTINGS, enabled=False)
    return [
        ("a valid token, its email mapped to a principal", SETTINGS, sign(claims())),
        ("an email with no principal", SETTINGS, sign(claims(email="other@example.com"))),
        ("the setting off", off, sign(claims())),
        ("no issuer set", replace(SETTINGS, issuer=None), sign(claims())),
        ("no JWKS URL set", replace(SETTINGS, jwks_url=None), sign(claims())),
        ("signed by a key the JWKS lacks", SETTINGS, sign(claims(), key=STRANGER)),
        (
            "a key id the JWKS lacks",
            SETTINGS,
            sign(claims(), head={"alg": "ES256", "kid": "nobody"}),
        ),
        ("no key id", SETTINGS, sign(claims(), head={"alg": "ES256"})),
        (
            "the encryption key's id",
            SETTINGS,
            sign(claims(), key=STRANGER, head={"alg": "ES256", "kid": "enc"}),
        ),
        ("another audience", SETTINGS, sign(claims(aud="bambuddy.sso.example"))),
        ("an audience list that holds it", SETTINGS, sign(claims(aud=["x", HOST]))),
        ("an audience list that lacks it", SETTINGS, sign(claims(aud=["x"]))),
        ("another issuer", SETTINGS, sign(claims(iss="https://" + HOST + "/"))),
        ("expired past the skew", SETTINGS, sign(claims(exp=NOW - 61))),
        ("expired within the skew", SETTINGS, sign(claims(exp=NOW - 30))),
        ("issued in the future", SETTINGS, sign(claims(iat=NOW + 120))),
        ("issued within the skew", SETTINGS, sign(claims(iat=NOW + 30))),
        ("no exp", SETTINGS, sign(claims(exp=None))),
        ("no iat", SETTINGS, sign(claims(iat=None))),
        ("exp a string", SETTINGS, sign(claims(exp=str(NOW + 290)))),
        ("exp true", SETTINGS, sign(claims(exp=True))),
        ("an email nobody listed", SETTINGS, sign(claims(email="stranger@example.com"))),
        ("no email", SETTINGS, sign(claims(email=None))),
        ("an empty email", SETTINGS, sign(claims(email=""))),
        ("nobody listed", replace(SETTINGS, people=()), sign(claims())),
        (
            "unsigned: alg none",
            SETTINGS,
            _part({"alg": "none", "kid": KID}) + "." + _part(claims()) + ".",
        ),
        ("alg HS256", SETTINGS, sign(claims(), head={"alg": "HS256", "kid": KID})),
        ("a changed payload", SETTINGS, _tampered()),
        ("a short signature", SETTINGS, sign(claims())[:-4]),
        ("padding in a part", SETTINGS, sign(claims()) + "="),
        ("two parts", SETTINGS, ".".join(sign(claims()).split(".")[:2])),
        ("not a token", SETTINGS, "abc"),
        ("a header that is not JSON", SETTINGS, _b64(b"nope") + "." + _part(claims()) + ".AA"),
    ]


def front_door_vectors() -> dict[str, Any]:
    keys = public_keys(JWKS)
    assert set(keys) == {KID}
    cases = []
    for name, settings, token in _cases():
        identity, reason = verify(token, settings, keys, float(NOW))
        cases.append(
            {
                "name": name,
                "settings": {**asdict(settings), "people": list(settings.people)},
                "token": token,
                "now": NOW,
                "principal": None if identity is None else identity.principal,
                "email": None if identity is None else identity.email,
                "reason": reason,
            }
        )
    return {
        "jwks": JWKS,
        "key_ids": sorted(keys),
        "settings": {**asdict(SETTINGS), "people": list(SETTINGS.people)},
        "live": LIVE,
        "cases": cases,
    }


def vector_front_door() -> FrontDoor:
    """The gate's check over :data:`SETTINGS` and :data:`JWKS`, for the caller vectors."""
    return FrontDoor(lambda: SETTINGS, fetch=lambda _url: json.dumps(JWKS).encode())
