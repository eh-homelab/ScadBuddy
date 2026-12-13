"""The printers component's start registers the built-in plate-clear flow only while the
setting ``plate_clear_flow`` is on (#9953)."""

from __future__ import annotations

import asyncio
from types import SimpleNamespace
from typing import cast

import pytest

from scadbuddy.flows.builtin import BuiltinFlow
from scadbuddy.flows.definitions import FlowDefinitions
from scadbuddy.printers import component
from scadbuddy.printers.component import Printers
from scadbuddy.printers.plate_clear_flow import NAME


def _printers(flows: object, *, plate_clear_flow: bool) -> Printers:
    settings = SimpleNamespace(plate_clear_flow=plate_clear_flow)
    return cast(
        Printers,
        SimpleNamespace(
            _store=SimpleNamespace(merges=None),
            store=SimpleNamespace(fill_models=tuple),
            flows=flows,
            core=SimpleNamespace(settings=settings),
        ),
    )


@pytest.mark.parametrize("on", [True, False])
async def test_the_start_registers_the_plate_clear_flow_only_when_the_setting_is_on(
    monkeypatch: pytest.MonkeyPatch, on: bool
) -> None:
    flows = object()
    registered: list[tuple[object, str]] = []
    called = asyncio.Event()

    async def ensure_builtin(definitions: FlowDefinitions, flow: BuiltinFlow) -> bool:
        registered.append((definitions, flow.name))
        called.set()
        return True

    monkeypatch.setattr(component, "ensure_builtin", ensure_builtin)
    run = component.COMPONENT.run
    assert run is not None
    async with run(_printers(flows, plate_clear_flow=on)):
        if on:
            await asyncio.wait_for(called.wait(), timeout=5)
        else:
            # The registration is a task beside the start: give one a turn to run.
            await asyncio.sleep(0)
    assert registered == ([(flows, NAME)] if on else [])
