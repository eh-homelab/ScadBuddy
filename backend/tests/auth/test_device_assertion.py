"""#8574: a paired device's answer assertion, held to the vectors core's Go copy reads."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from scadbuddy.auth.device_assertion import (
    DeviceAnswerer,
    check_device_assertion,
    device_assertion_key,
    mint_device_assertion,
    verify_device_assertion,
)
from scadbuddy.core.secrets import Kek

VECTORS: dict[str, Any] = json.loads(
    (Path(__file__).parents[1] / "fixtures" / "device-assertion-vectors.json").read_text()
)
KEY = bytes.fromhex(VECTORS["key"])
NOW = float(VECTORS["now"])


def test_assertion_matches_the_vectors() -> None:
    for good in VECTORS["good"]:
        got = verify_device_assertion(KEY, good["header"], good["route"], good["task"], NOW)
        assert got == DeviceAnswerer(owner=good["owner"], device_id=good["device"])
        header = mint_device_assertion(
            KEY, good["route"], good["device"], good["task"], good["owner"], good["expiry"]
        )
        assert header == good["header"]
    for bad in VECTORS["bad"]:
        got = verify_device_assertion(KEY, bad["header"], bad["route"], bad["task"], NOW)
        assert got is None, bad["why"]


def test_the_key_is_derived_from_the_kek() -> None:
    kek = Kek(id="test", key=bytes.fromhex(VECTORS["kek"]))
    assert device_assertion_key(kek) == KEY


def test_an_assertion_under_another_key_is_refused() -> None:
    good = VECTORS["good"][0]
    assert (
        verify_device_assertion(bytes(32), good["header"], good["route"], good["task"], NOW) is None
    )


def test_an_assertion_that_lives_too_long_is_refused() -> None:
    good = VECTORS["good"][0]
    assert (
        verify_device_assertion(KEY, good["header"], good["route"], good["task"], NOW - 3600)
        is None
    )


def test_a_misshapen_assertion_is_refused() -> None:
    good = VECTORS["good"][0]
    for header in ("", "a.b.c.d", "a.b.c.d.e.f", good["header"] + "."):
        assert verify_device_assertion(KEY, header, good["route"], good["task"], NOW) is None


def test_the_answerer_names_the_device() -> None:
    assert DeviceAnswerer(owner="alice", device_id="d-1").by == "alice via device d-1"


def test_a_refusal_names_its_reason() -> None:
    """#8792: the answer route logs why an assertion answers as no device."""
    good = VECTORS["good"][0]
    header, route, task = good["header"], good["route"], good["task"]
    reasons = {
        "malformed": check_device_assertion(KEY, "a.b.c.d", route, task, NOW),
        "other_task": check_device_assertion(KEY, header, route, "other", NOW),
        "expired": check_device_assertion(KEY, header, route, task, NOW + 3600),
        "too_long": check_device_assertion(KEY, header, route, task, NOW - 3600),
        "bad_mac": check_device_assertion(bytes(32), header, route, task, NOW),
    }
    for want, got in reasons.items():
        assert got == want
    wrong_route = "device-photo" if route != "device-photo" else "device-answer"
    assert check_device_assertion(KEY, header, wrong_route, task, NOW) == "bad_mac"
    owner = header.split(".")
    owner[2] = "%%"
    assert check_device_assertion(KEY, ".".join(owner), route, task, NOW) == "bad_owner"
