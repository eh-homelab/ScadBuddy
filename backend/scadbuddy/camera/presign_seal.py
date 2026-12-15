"""The sealed envelope of `camera_presign` (#7329), `camera_export` (#10490),
`camera_timelapse` (#7331) and `camera_still` (#9925): only core may ask for signed URLs, and
only core may read them.

Every Temporal client of the namespace can start an activity on the `camera` queue, poll it, or
read a closed activity's input and result. The render worker is such a client, and it runs
template Python. So the request and the answer are sealed with AES-256-GCM under a key that only
core and the recorders hold (`SCADBUDDY_CAMERA_PRESIGN_KEY`):

- the recorder signs only a request that opens under the key, so no other client can ask;
- the answer is sealed too, so no other client can read the URLs in Temporal's history;
- the answer's associated data names the request's nonce, so a poller that took the task cannot
  hand core URLs of its own.

The wire, which Go's copy (`tools/go/core/internal/printrecordings/seal.go`) matches, held to
`tests/fixtures/camera-presign-seal-vectors.json`:

- key: SHA-256 of `KEY_LABEL` then the secret's UTF-8 bytes;
- a sealed value: base64 (standard, padded) of the 12-byte nonce, then the ciphertext and tag;
- request associated data `REQUEST_AAD`; answer associated data `RESPONSE_AAD` then the
  request's nonce; `camera_export`'s (`EXPORT`), `camera_timelapse`'s (`TIMELAPSE`) and
  `camera_still`'s (`STILL`) are their own, so one activity's request or answer never opens as
  another's;
- the request's plaintext is JSON with `issued_at` (Unix seconds), which the recorder takes only
  within `MAX_SKEW_S` of its clock."""

from __future__ import annotations

import base64
import binascii
import hashlib
import json
import os
from dataclasses import dataclass
from typing import Any, Final

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

KEY_LABEL: Final = b"scadbuddy camera_presign v1\x00"
REQUEST_AAD: Final = b"scadbuddy camera_presign request v1"
RESPONSE_AAD: Final = b"scadbuddy camera_presign response v1\x00"
EXPORT_REQUEST_AAD: Final = b"scadbuddy camera_export request v1"
EXPORT_RESPONSE_AAD: Final = b"scadbuddy camera_export response v1\x00"
TIMELAPSE_REQUEST_AAD: Final = b"scadbuddy camera_timelapse request v1"
TIMELAPSE_RESPONSE_AAD: Final = b"scadbuddy camera_timelapse response v1\x00"
STILL_REQUEST_AAD: Final = b"scadbuddy camera_still request v1"
STILL_RESPONSE_AAD: Final = b"scadbuddy camera_still response v1\x00"
NONCE_BYTES: Final = 12
#: How far a request's `issued_at` may be from the recorder's clock.
MAX_SKEW_S: Final = 300
#: The shortest secret either side takes.
MIN_SECRET_CHARS: Final = 32


@dataclass(frozen=True)
class Purpose:
    """One activity's associated data: its request's, and its answer's before the nonce."""

    request: bytes
    response: bytes


PRESIGN: Final = Purpose(REQUEST_AAD, RESPONSE_AAD)
EXPORT: Final = Purpose(EXPORT_REQUEST_AAD, EXPORT_RESPONSE_AAD)
TIMELAPSE: Final = Purpose(TIMELAPSE_REQUEST_AAD, TIMELAPSE_RESPONSE_AAD)
STILL: Final = Purpose(STILL_REQUEST_AAD, STILL_RESPONSE_AAD)


class SealRefusedError(Exception):
    """A sealed value that does not open under the key, or is not one."""


def seal_key(secret: str) -> bytes:
    if len(secret) < MIN_SECRET_CHARS:
        raise ValueError(f"the presign secret has fewer than {MIN_SECRET_CHARS} characters")
    return hashlib.sha256(KEY_LABEL + secret.encode()).digest()


def _seal(key: bytes, nonce: bytes, plain: dict[str, Any], aad: bytes) -> str:
    body = json.dumps(plain, separators=(",", ":")).encode()
    return base64.b64encode(nonce + AESGCM(key).encrypt(nonce, body, aad)).decode()


def _open(key: bytes, sealed: object, aad: bytes) -> tuple[bytes, dict[str, Any]]:
    if not isinstance(sealed, str):
        raise SealRefusedError("not a sealed value")
    try:
        raw = base64.b64decode(sealed, validate=True)
    except (binascii.Error, ValueError):
        raise SealRefusedError("not a sealed value") from None
    if len(raw) <= NONCE_BYTES + 16:
        raise SealRefusedError("not a sealed value")
    nonce = raw[:NONCE_BYTES]
    try:
        body = AESGCM(key).decrypt(nonce, raw[NONCE_BYTES:], aad)
    except InvalidTag:
        raise SealRefusedError("the value does not open under the presign key") from None
    try:
        plain = json.loads(body)
    except ValueError:
        raise SealRefusedError("the sealed value is not JSON") from None
    if not isinstance(plain, dict):
        raise SealRefusedError("the sealed value is not a JSON object")
    return nonce, plain


def seal_request(
    key: bytes, plain: dict[str, Any], nonce: bytes | None = None, *, purpose: Purpose = PRESIGN
) -> str:
    return _seal(key, nonce or os.urandom(NONCE_BYTES), plain, purpose.request)


def open_request(
    key: bytes, sealed: object, *, purpose: Purpose = PRESIGN
) -> tuple[bytes, dict[str, Any]]:
    """The request's nonce, which the answer is bound to, and its plaintext."""
    return _open(key, sealed, purpose.request)


def seal_response(
    key: bytes,
    request_nonce: bytes,
    plain: dict[str, Any],
    nonce: bytes | None = None,
    *,
    purpose: Purpose = PRESIGN,
) -> str:
    return _seal(key, nonce or os.urandom(NONCE_BYTES), plain, purpose.response + request_nonce)


def open_response(
    key: bytes, request_nonce: bytes, sealed: object, *, purpose: Purpose = PRESIGN
) -> dict[str, Any]:
    return _open(key, sealed, purpose.response + request_nonce)[1]
