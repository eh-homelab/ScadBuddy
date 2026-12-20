"""#8850: the log line of a refused device assertion (`api/tasks.py` `device_answerer`), and
its rate limit. No database: the auth component is a stub that holds the key."""

from __future__ import annotations

import logging
import time
from typing import cast

import pytest
from starlette.requests import HTTPConnection

from scadbuddy.api import tasks as tasks_api
from scadbuddy.api.tasks import REFUSAL_LOG_INTERVAL, RefusalLog, device_answerer
from scadbuddy.auth.component import AuthComponent
from scadbuddy.auth.device_assertion import ROUTE_ANSWER, ROUTE_PHOTO, mint_device_assertion
from scadbuddy.auth.models import ANONYMOUS, Service

KEY = bytes(range(32))
DEVICE = "3f1c3a52-6a43-4d2b-9a3e-0d2f4f0b8c11"
TASK = "9b2e4c1a-0d6f-4e3b-8a7c-5f1d2e3c4b5a"
LOGGER = tasks_api.__name__


class Auth:
    """The one method `device_answerer` calls."""

    def __init__(self, key: bytes | None) -> None:
        self.key = key

    def device_assertion_keys(self) -> tuple[bytes, ...]:
        return () if self.key is None else (self.key,)


def auth(key: bytes | None = KEY) -> AuthComponent:
    return cast(AuthComponent, Auth(key))


class Connection:
    """A request the auth check admitted nothing on."""

    def __init__(self) -> None:
        self.scope: dict[str, object] = {}


NOTHING_ADMITTED = cast(HTTPConnection, Connection())


def header(task: str = TASK, route: str = ROUTE_ANSWER) -> str:
    return mint_device_assertion(KEY, route, DEVICE, task, "alice", int(time.time()) + 60)


class Clock:
    def __init__(self) -> None:
        self.now = 1000.0

    def __call__(self) -> float:
        return self.now


@pytest.fixture
def clock(monkeypatch: pytest.MonkeyPatch) -> Clock:
    """A refusal log of the test's own, on a clock that only the test moves."""
    clock = Clock()
    monkeypatch.setattr(tasks_api, "REFUSALS", RefusalLog(clock))
    return clock


def lines(caplog: pytest.LogCaptureFixture) -> list[str]:
    return [r.getMessage() for r in caplog.records if r.name == LOGGER]


@pytest.mark.usefixtures("clock")
@pytest.mark.parametrize(
    ("reason", "made", "key", "caller"),
    [
        ("not_anonymous", {}, KEY, Service("projects", frozenset())),
        ("no_key", {}, None, ANONYMOUS),
        ("malformed", "a.b.c.d", KEY, ANONYMOUS),
        ("other_task", {"task": "5d0c7e2a-1b3f-4a6e-9c8d-7e6f5a4b3c2d"}, KEY, ANONYMOUS),
        ("bad_mac", {"route": ROUTE_PHOTO}, KEY, ANONYMOUS),
    ],
)
def test_a_refusal_logs_the_route_and_the_reason_and_never_the_header(
    caplog: pytest.LogCaptureFixture,
    reason: str,
    made: dict[str, str] | str,
    key: bytes | None,
    caller: Service,
) -> None:
    # Minted here, not at collection: the assertion expires 60 s after it is made.
    value = header(**made) if isinstance(made, dict) else made
    caplog.set_level(logging.DEBUG, logger=LOGGER)
    assert device_answerer(auth(key), NOTHING_ADMITTED, caller, value, ROUTE_ANSWER, TASK) is None
    assert lines(caplog) == [f"a device assertion was refused on {ROUTE_ANSWER}: {reason}"]
    assert caplog.records[-1].levelno == logging.WARNING
    # The header's parts that could name something: a one-letter part is in any text.
    for part in (value, *(p for p in value.split(".") if len(p) > 1)):
        assert part not in caplog.text
    assert TASK not in caplog.text
    assert "alice" not in caplog.text


@pytest.mark.usefixtures("clock")
def test_a_good_assertion_and_no_header_log_nothing(caplog: pytest.LogCaptureFixture) -> None:
    caplog.set_level(logging.DEBUG, logger=LOGGER)
    found = device_answerer(auth(), NOTHING_ADMITTED, ANONYMOUS, header(), ROUTE_ANSWER, TASK)
    assert found is not None
    assert found.device_id == DEVICE
    assert device_answerer(auth(), NOTHING_ADMITTED, ANONYMOUS, None, ROUTE_ANSWER, TASK) is None
    assert lines(caplog) == []


def test_refusals_log_once_per_route_and_reason_each_interval(
    caplog: pytest.LogCaptureFixture, clock: Clock
) -> None:
    caplog.set_level(logging.DEBUG, logger=LOGGER)

    def refuse(route: str = ROUTE_ANSWER, value: str = "a.b.c.d") -> None:
        assert device_answerer(auth(), NOTHING_ADMITTED, ANONYMOUS, value, route, TASK) is None

    for _ in range(5):
        refuse()
    # Another reason and another route each have a line of their own.
    refuse(value=header(route=ROUTE_PHOTO))
    refuse(route=ROUTE_PHOTO)
    assert lines(caplog) == [
        f"a device assertion was refused on {ROUTE_ANSWER}: malformed",
        f"a device assertion was refused on {ROUTE_ANSWER}: bad_mac",
        f"a device assertion was refused on {ROUTE_PHOTO}: malformed",
    ]
    caplog.clear()
    clock.now += REFUSAL_LOG_INTERVAL - 1
    refuse()
    assert lines(caplog) == []
    # Past the interval, the next line counts the refusals it held back.
    clock.now += 1
    refuse()
    assert lines(caplog) == [
        f"a device assertion was refused on {ROUTE_ANSWER}: malformed (5 more since the last line)"
    ]
    caplog.clear()
    clock.now += REFUSAL_LOG_INTERVAL
    refuse()
    assert lines(caplog) == [f"a device assertion was refused on {ROUTE_ANSWER}: malformed"]


def test_a_held_count_is_written_at_the_next_refusal_of_another_key(
    caplog: pytest.LogCaptureFixture, clock: Clock
) -> None:
    """#8901: a burst on one key, then quiet on it: the count it held back is written once
    its interval ends, at the next refusal of any other key."""
    caplog.set_level(logging.DEBUG, logger=LOGGER)
    for _ in range(4):
        assert (
            device_answerer(auth(), NOTHING_ADMITTED, ANONYMOUS, "a.b.c.d", ROUTE_ANSWER, TASK)
            is None
        )
    caplog.clear()
    # Inside the interval, another key's refusal writes nothing for the first key.
    assert (
        device_answerer(auth(), NOTHING_ADMITTED, ANONYMOUS, "a.b.c.d", ROUTE_PHOTO, TASK) is None
    )
    assert lines(caplog) == [f"a device assertion was refused on {ROUTE_PHOTO}: malformed"]
    caplog.clear()
    clock.now += REFUSAL_LOG_INTERVAL
    assert (
        device_answerer(
            auth(), NOTHING_ADMITTED, ANONYMOUS, header(route=ROUTE_PHOTO), ROUTE_ANSWER, TASK
        )
        is None
    )
    assert lines(caplog) == [
        f"3 more device assertions were refused on {ROUTE_ANSWER}: malformed since the last line",
        f"a device assertion was refused on {ROUTE_ANSWER}: bad_mac",
    ]
    # Written once: the next refusal of another key writes no count for it again.
    caplog.clear()
    assert (
        device_answerer(auth(), NOTHING_ADMITTED, ANONYMOUS, "a.b.c.d", ROUTE_PHOTO, TASK) is None
    )
    assert lines(caplog) == [f"a device assertion was refused on {ROUTE_PHOTO}: malformed"]
