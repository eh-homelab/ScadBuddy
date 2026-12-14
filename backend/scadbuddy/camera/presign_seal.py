"""The sealed envelope of `camera_presign` (#7329): only core may ask for signed URLs, and only
core may read them.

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
  request's nonce;
- the request's plaintext is JSON with `issued_at` (Unix seconds), which the recorder takes only
  within `MAX_SKEW_S` of its clock."""

from __future__ import annotations

import base64
import binascii
import hashlib
import json
import os
from typing import Any, Final

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

KEY_LABEL: Final = b"scadbuddy camera_presign v1\x00"
REQUEST_AAD: Final = b"scadbuddy camera_presign request v1"
RESPONSE_AAD: Final = b"scadbuddy camera_presign response v1\x00"
NONCE_BYTES: Final = 12
#: How far a request's `issued_at` may be from the recorder's clock.
MAX_SKEW_S: Final = 300
#: The shortest secret either side takes.
MIN_SECRET_CHARS: Final = 32


class SealRefusedError(Exception):
    """A sealed value that does not open under the key, or is not one."""


def seal_key(secret: str) -> bytes:
    if len(secret) < MIN_SECRET_CHARS:
        raise ValueError(f"the presign secret has fewer than {MIN_SECRET_CHARS} characters")
    return hashlib.sha256(KEY_LABEL + secret.encode()).digest()


def _seal(key: bytes, nonce: bytes, plain: dict[str, Any], aad: bytes) -> str:
    body = json.dumps(plain, separators=(",", ":")).encode()
    return base64.b64encode(nonce + AESGCM(key).encrypt(nonce, body, aad)).decode()


def _open(key: bytes, sealed: object, aad_of: bytes | None) -> tuple[bytes, dict[str, Any]]:
    if not isinstance(sealed, str):
        raise SealRefusedError("not a sealed value")
    try:
        raw = base64.b64decode(sealed, validate=True)
    except (binascii.Error, ValueError):
        raise SealRefusedError("not a sealed value") from None
    if len(raw) <= NONCE_BYTES + 16:
        raise SealRefusedError("not a sealed value")
    nonce = raw[:NONCE_BYTES]
    aad = REQUEST_AAD if aad_of is None else RESPONSE_AAD + aad_of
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


def seal_request(key: bytes, plain: dict[str, Any], nonce: bytes | None = None) -> str:
    return _seal(key, nonce or os.urandom(NONCE_BYTES), plain, REQUEST_AAD)


def open_request(key: bytes, sealed: object) -> tuple[bytes, dict[str, Any]]:
    """The request's nonce, which the answer is bound to, and its plaintext."""
    return _open(key, sealed, None)


def seal_response(
    key: bytes, request_nonce: bytes, plain: dict[str, Any], nonce: bytes | None = None
) -> str:
    return _seal(key, nonce or os.urandom(NONCE_BYTES), plain, RESPONSE_AAD + request_nonce)


def open_response(key: bytes, request_nonce: bytes, sealed: object) -> dict[str, Any]:
    return _open(key, sealed, request_nonce)[1]
