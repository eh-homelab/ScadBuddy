"""The printers component's start fills the printers' models from their serials beside the
start (#10308): it tries again after a failure, waits only between tries, says once when it
gives up, and stops when the component stops (#10338)."""

from __future__ import annotations

import asyncio
import logging
import threading
from types import SimpleNamespace
from typing import cast

import pytest

from scadbuddy.printers import component
from scadbuddy.printers.component import Printers

GIVE_UP = "gave up filling the printers' models from their serials"


class Fill:
    """A `fill_models` that raises its first ``failures`` calls, then fills nothing."""

    def __init__(self, failures: int) -> None:
        self.failures = failures
        self.calls = 0
        self.called = threading.Event()

    def __call__(self) -> list[str]:
        self.calls += 1
        self.called.set()
        if self.calls <= self.failures:
            raise RuntimeError("database down")
        return []


def _printers(fill: Fill) -> Printers:
    return cast(
        Printers,
        SimpleNamespace(
            _store=SimpleNamespace(merges=None),
            store=SimpleNamespace(fill_models=fill),
            flows=None,
            core=SimpleNamespace(settings=SimpleNamespace(plate_clear_flow=False)),
        ),
    )


def _gave_up(caplog: pytest.LogCaptureFixture) -> list[logging.LogRecord]:
    return [r for r in caplog.records if r.levelno == logging.ERROR and r.getMessage() == GIVE_UP]


async def test_a_fill_that_fails_then_succeeds_is_tried_again_and_does_not_give_up(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    monkeypatch.setattr(component, "FILL_MODEL_RETRY_S", 0)
    fill = Fill(failures=2)
    with caplog.at_level(logging.INFO, logger=component.logger.name):
        await component._fill_models(_printers(fill))
    assert fill.calls == 3
    assert _gave_up(caplog) == []


async def test_a_fill_that_always_fails_stops_after_its_last_try_and_says_it_gave_up(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    waits: list[float] = []

    async def sleep(delay: float) -> None:
        waits.append(delay)

    monkeypatch.setattr(asyncio, "sleep", sleep)
    fill = Fill(failures=component.FILL_MODEL_TRIES + 1)
    with caplog.at_level(logging.INFO, logger=component.logger.name):
        await component._fill_models(_printers(fill))
    assert fill.calls == component.FILL_MODEL_TRIES
    # A wait between each pair of tries, and none after the last.
    assert waits == [component.FILL_MODEL_RETRY_S] * (component.FILL_MODEL_TRIES - 1)
    gave_up = _gave_up(caplog)
    assert len(gave_up) == 1
    assert gave_up[0].__dict__["attempts"] == component.FILL_MODEL_TRIES


async def test_the_component_stopped_mid_retry_cancels_the_fill(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(component, "FILL_MODEL_RETRY_S", 3600.0)
    fill = Fill(failures=component.FILL_MODEL_TRIES + 1)
    run = component.COMPONENT.run
    assert run is not None
    stop = run(_printers(fill))
    await stop.__aenter__()
    (filling,) = [t for t in asyncio.all_tasks() if t.get_name() == "fill printer models"]
    assert await asyncio.to_thread(fill.called.wait, 5)
    # The first try fails, and the fill waits an hour before the next one.
    assert not filling.done()
    await asyncio.wait_for(stop.__aexit__(None, None, None), timeout=5)
    assert filling.cancelled()
    assert fill.calls == 1
