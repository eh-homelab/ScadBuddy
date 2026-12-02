"""#9444: `auth/front_door.py` `FrontDoor`, the gate's check of Pomerium's signed identity.
The verdicts are the shared vectors' (`test_auth_vectors.py`); these are the check's state:
the JWKS kept and read again, the log, and the setting."""

from __future__ import annotations

import json
import logging
from dataclasses import replace

import pytest

from scadbuddy.auth.front_door import JWKS_REFETCH_MIN, FrontDoor, FrontDoorSettings
from scadbuddy.auth.models import signed_in_themselves
from scadbuddy.auth.routes import would_refuse
from tests.auth.front_door_vectors import JWKS, KID, LIVE, OWNER, SETTINGS, claims, sign


class Clock:
    def __init__(self) -> None:
        self.now = 1000.0

    def __call__(self) -> float:
        return self.now


def _door(settings: FrontDoorSettings = SETTINGS) -> tuple[FrontDoor, list[str], Clock]:
    reads: list[str] = []
    clock = Clock()

    def fetch(url: str) -> bytes:
        reads.append(url)
        return json.dumps(JWKS).encode()

    return FrontDoor(lambda: settings, fetch=fetch, clock=clock), reads, clock


def test_a_verified_header_is_a_person_signed_in() -> None:
    door, _, _ = _door()
    person = door.resolve(LIVE, "10.0.0.1")
    assert person is not None
    assert person.principal == OWNER
    assert person.session.kind == "front_door"
    assert person.session.id_hash == b""
    assert signed_in_themselves(person)
    reason = would_refuse("person", person, request_header=True, header_needed=True, method="POST")
    assert reason is None


def test_the_setting_off_is_no_one_and_reads_nothing() -> None:
    door, reads, _ = _door(replace(SETTINGS, enabled=False))
    assert door.resolve(LIVE, "10.0.0.1") is None
    assert reads == []


def test_an_unknown_key_reads_the_jwks_again_at_most_every_minimum() -> None:
    door, reads, clock = _door()
    assert door.resolve(LIVE, "a") is not None
    assert door.resolve(LIVE, "a") is not None
    assert len(reads) == 1
    stranger = sign(claims(), head={"alg": "ES256", "kid": "rotated"})
    assert door.resolve(stranger, "a") is None
    assert len(reads) == 1  # within the minimum
    clock.now += JWKS_REFETCH_MIN
    assert door.resolve(stranger, "a") is None
    assert len(reads) == 2
    # The known key still verifies from the keys kept.
    assert door.resolve(LIVE, "a") is not None
    assert len(reads) == 2


def test_a_failed_read_keeps_the_keys(caplog: pytest.LogCaptureFixture) -> None:
    door, _, clock = _door()
    assert door.resolve(LIVE, "a") is not None

    def down(_url: str) -> bytes:
        raise ValueError("down")

    door._fetch = down
    clock.now += JWKS_REFETCH_MIN
    stranger = sign(claims(), head={"alg": "ES256", "kid": "rotated"})
    assert door.resolve(stranger, "a") is None
    assert door.resolve(LIVE, "a") is not None
    assert "JWKS could not be read" in caplog.text


@pytest.mark.parametrize("body", [b"[]", b'"keys"', b"7", b"null"])
def test_a_jwks_that_is_not_an_object_is_no_keys(body: bytes) -> None:
    door = FrontDoor(lambda: SETTINGS, fetch=lambda _url: body, clock=Clock())
    assert door.resolve(LIVE, "a") is None


def test_a_refused_header_is_logged_once_per_source(caplog: pytest.LogCaptureFixture) -> None:
    door, _, _ = _door()
    forged = LIVE[:-6] + "AAAAAA"
    with caplog.at_level(logging.WARNING):
        for source in ("10.0.0.1", "10.0.0.1", "10.0.0.2"):
            assert door.resolve(forged, source) is None
    lines = [r for r in caplog.records if "front-door identity header" in r.getMessage()]
    assert len(lines) == 2
    assert all(forged[:20] not in r.getMessage() for r in lines)
    assert KID not in caplog.text
