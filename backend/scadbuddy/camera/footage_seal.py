"""The sealed envelope of `camera_delete` and `camera_list` (#7333): only core may ask the
recorders to delete or list camera footage, and only core may read their answers.

Every Temporal client of the namespace can start an activity on the `camera` queue, poll it, or
read a closed activity's input and result; the render worker, which runs template Python, is one.
So these requests and answers are sealed with AES-256-GCM, as `camera_presign`'s are
(`presign_seal.py`), from the same secret (`SCADBUDDY_CAMERA_PRESIGN_KEY`) but under a key of their
own and with the activity's name in the associated data:

- a `camera_presign` request never opens here, and a `camera_list` request never opens as a
  `camera_delete` one;
- the answer is sealed and bound to the request's nonce and the activity, so no other client
  can read a listing or hand core a "deleted" of its own.

The wire, which Go's copy (`tools/go/core/internal/camerafootage/seal.go`) matches, held to
`tests/fixtures/camera-footage-seal-vectors.json`:

- key: SHA-256 of `KEY_LABEL` then the secret's UTF-8 bytes;
- a sealed value: base64 (standard, padded) of the 12-byte nonce, then the ciphertext and tag;
- request associated data `REQUEST_AAD` then the activity's name; answer associated data
  `RESPONSE_AAD`, the activity's name, a NUL, then the request's nonce;
- the request's plaintext is JSON with `issued_at` (Unix seconds), which the recorder takes only
  within `MAX_SKEW_S` of its clock."""

from __future__ import annotations

import base64
import binascii
import hashlib
import json
import os
from typing import Any, Final, Literal

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from scadbuddy.camera.presign_seal import MIN_SECRET_CHARS, NONCE_BYTES, SealRefusedError

KEY_LABEL: Final = b"scadbuddy camera_footage v1\x00"
REQUEST_AAD: Final = b"scadbuddy camera_footage request v1\x00"
RESPONSE_AAD: Final = b"scadbuddy camera_footage response v1\x00"

Operation = Literal["camera_delete", "camera_list"]


def footage_key(secret: str) -> bytes:
    if len(secret) < MIN_SECRET_CHARS:
        raise ValueError(f"the presign secret has fewer than {MIN_SECRET_CHARS} characters")
    return hashlib.sha256(KEY_LABEL + secret.encode()).digest()


def _request_aad(op: Operation) -> bytes:
    return REQUEST_AAD + op.encode()


def _response_aad(op: Operation, request_nonce: bytes) -> bytes:
    return RESPONSE_AAD + op.encode() + b"\x00" + request_nonce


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
        raise SealRefusedError("the value does not open under the footage key") from None
    try:
        plain = json.loads(body)
    except ValueError:
        raise SealRefusedError("the sealed value is not JSON") from None
    if not isinstance(plain, dict):
        raise SealRefusedError("the sealed value is not a JSON object")
    return nonce, plain


def seal_request(
    key: bytes, op: Operation, plain: dict[str, Any], nonce: bytes | None = None
) -> str:
    return _seal(key, nonce or os.urandom(NONCE_BYTES), plain, _request_aad(op))


def open_request(key: bytes, op: Operation, sealed: object) -> tuple[bytes, dict[str, Any]]:
    """The request's nonce, which the answer is bound to, and its plaintext."""
    return _open(key, sealed, _request_aad(op))


def seal_response(
    key: bytes,
    op: Operation,
    request_nonce: bytes,
    plain: dict[str, Any],
    nonce: bytes | None = None,
) -> str:
    return _seal(key, nonce or os.urandom(NONCE_BYTES), plain, _response_aad(op, request_nonce))


def open_response(
    key: bytes, op: Operation, request_nonce: bytes, sealed: object
) -> dict[str, Any]:
    return _open(key, sealed, _response_aad(op, request_nonce))[1]
