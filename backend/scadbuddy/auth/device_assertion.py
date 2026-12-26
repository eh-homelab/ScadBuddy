"""A paired device's answer assertion (#8574, plan 2026-11-28 native task screens, Task 3):
how core tells this API that a task's answer comes from a paired phone, as its owner.

Core checks the phone's device token, that the device may answer tasks and that it follows
the task, then forwards the answer to ``POST /tasks/{id}/answer`` with
:data:`DEVICE_ASSERTION_HEADER` and no credential of its own. The header is a MAC under a key
derived from the KEK, as `auth/run_tokens.py` derives its own, so only a process that holds
the KEK can make one. It names one task and one route, and lives 60 seconds. The format:
``<device id>.<task id>.<base64url(owner)>.<unix expiry>.<hex HMAC-SHA256>``, the MAC over
``route + "\\n" + device + "\\n" + task + "\\n" + owner + "\\n" + expiry``, where ``route`` is
the label of the route core sends it to (:data:`ROUTE_ANSWER`, :data:`ROUTE_PHOTO`,
:data:`ROUTE_IMAGE`, :data:`ROUTE_LABELS`): the header carries no label, so each route that
checks one verifies with its own, and an answer's assertion is no photo's. The answer route
checks :data:`ROUTE_ANSWER` and the attachment route :data:`ROUTE_PHOTO`; core mints
:data:`ROUTE_IMAGE` for the image read and :data:`ROUTE_LABELS` for a task's labels file
(#10360), which this API serves without reading the header. The printers' read checks
:data:`ROUTE_PRINTERS` (#11911): it is of no task, and names :data:`PRINTERS` in its place. An
assertion is not single-use: within its 60 seconds it can be sent again to the same task and
route, which only core does (a retry). A task id holds no ``.``, which core refuses. Go's copy
is `tools/go/core/internal/devices/assert.go`; both are held to
`tests/fixtures/device-assertion-vectors.json`. Never log one.
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import hmac
import re
from collections.abc import Sequence
from dataclasses import dataclass

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

from scadbuddy.core.secrets import Kek

DEVICE_ASSERTION_HEADER = "x-scadbuddy-device-assertion"
#: The HKDF label of :func:`device_assertion_key`.
DEVICE_ASSERTION_KEY_INFO = b"scadbuddy:devices:task-answer:v1"
#: The routes' labels in the MAC (Go's `RouteAnswer`, `RoutePhoto`, `RouteImage`,
#: `RouteLabels`, `RoutePrinters`).
ROUTE_ANSWER = "device-answer"
ROUTE_PHOTO = "device-photo"
ROUTE_IMAGE = "device-image"
ROUTE_LABELS = "device-labels"
ROUTE_PRINTERS = "device-printers"
#: What a :data:`ROUTE_PRINTERS` assertion names where the others name a task (Go's
#: `assertedPrinters`).
PRINTERS = "printers"
#: Where `auth/check.py` puts the ``(label, task id, DeviceAnswerer)`` of an assertion it
#: admitted (#8626), which the route then takes as is, so a check at the route that would
#: now fail (its 60 seconds ran out between the two) cannot serve the request as anonymous.
DEVICE_SCOPE_KEY = "scadbuddy.device_answerer"
#: The longest an assertion may live from now: core mints one for 60 seconds.
MAX_LIFETIME_S = 120
_MAX_OWNER = 200
_UUID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
_CONTROL = re.compile(r"[\x00-\x1f\x7f-\x9f]")
_DIGITS = re.compile(r"^[0-9]{1,12}$")
_B64URL = re.compile(r"^[A-Za-z0-9_-]+$")


@dataclass(frozen=True)
class DeviceAnswerer:
    """Who a valid assertion says answers: the device's owner, through the device."""

    owner: str
    device_id: str

    @property
    def by(self) -> str:
        return f"{self.owner} via device {self.device_id}"


def device_assertion_key(kek: Kek) -> bytes:
    return HKDF(
        algorithm=hashes.SHA256(), length=32, salt=None, info=DEVICE_ASSERTION_KEY_INFO
    ).derive(kek.key)


def _mac(key: bytes, route: str, device: str, task: str, owner: str, expiry: str) -> str:
    message = "\n".join((route, device, task, owner, expiry)).encode("utf-8")
    return hmac.new(key, message, hashlib.sha256).hexdigest()


def mint_device_assertion(
    key: bytes, route: str, device: str, task: str, owner: str, expiry: int
) -> str:
    """An assertion as core makes one (`devices/assert.go` `Assertion`), for tests."""
    encoded = base64.urlsafe_b64encode(owner.encode("utf-8")).decode("ascii").rstrip("=")
    mac = _mac(key, route, device, task, owner, str(expiry))
    return f"{device}.{task}.{encoded}.{expiry}.{mac}"


def _owner(text: str) -> str | None:
    if not _B64URL.match(text):
        return None
    try:
        owner = base64.urlsafe_b64decode(text + "=" * (-len(text) % 4)).decode("utf-8")
    except (binascii.Error, UnicodeDecodeError):
        return None
    if not owner or len(owner) > _MAX_OWNER or _CONTROL.search(owner):
        return None
    return owner


def check_device_assertion(
    key: bytes, header: str, route: str, task_id: str, now: float
) -> DeviceAnswerer | str:
    """The answerer ``header`` asserts for task ``task_id`` through ``route`` at ``now``, or
    why it asserts none: ``malformed``, ``other_task``, ``expired``, ``too_long``, ``bad_owner``
    or ``bad_mac`` (a wrong route's label or another key gives ``bad_mac`` too). The reason
    never holds a part of the header."""
    parts = header.split(".")
    if len(parts) != 5:
        return "malformed"
    device, task, owner_text, expiry_text, mac = parts
    if not _UUID.match(device) or not _DIGITS.match(expiry_text):
        return "malformed"
    if task != task_id:
        return "other_task"
    expiry = int(expiry_text)
    if expiry < now:
        return "expired"
    if expiry > now + MAX_LIFETIME_S:
        return "too_long"
    owner = _owner(owner_text)
    if owner is None:
        return "bad_owner"
    want = _mac(key, route, device, task, owner, expiry_text)
    if not hmac.compare_digest(mac.encode("ascii", "replace"), want.encode("ascii")):
        return "bad_mac"
    return DeviceAnswerer(owner=owner, device_id=device)


def check_with_keys(
    keys: Sequence[bytes], header: str, route: str, task_id: str, now: float
) -> DeviceAnswerer | str:
    """:func:`check_device_assertion` under each of ``keys`` in turn: the current KEK's key,
    then during a rotation the previous KEK's (`AuthComponent.device_assertion_keys`), since
    core may still MAC under the KEK this API replaced. A refusal is the first key's reason,
    or ``no_key`` with no key."""
    first: str | None = None
    for key in keys:
        checked = check_device_assertion(key, header, route, task_id, now)
        if not isinstance(checked, str):
            return checked
        first = first or checked
    return first or "no_key"


def verify_device_assertion(
    key: bytes, header: str, route: str, task_id: str, now: float
) -> DeviceAnswerer | None:
    """The answerer ``header`` asserts for task ``task_id`` through ``route`` at ``now``, or
    None when it is not one of core's, names another task or route, or has expired."""
    checked = check_device_assertion(key, header, route, task_id, now)
    return None if isinstance(checked, str) else checked
