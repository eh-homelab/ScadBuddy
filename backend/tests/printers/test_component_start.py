"""The printers component's start registers the built-in plate-clear flow only while the
setting ``plate_clear_flow`` is on (#9953) and moves the shop's triggers with an upgrade
(#9928), and the camera flows only while ``camera_builtin_flows`` is on (#10489)."""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from types import SimpleNamespace
from typing import cast

import pytest

from scadbuddy.flows.builtin import BuiltinFlow
from scadbuddy.flows.definitions import FlowDefinitions
from scadbuddy.printers import component
from scadbuddy.printers.component import Printers
from scadbuddy.printers.plate_clear_flow import NAME


def _printers(
    flows: object, *, plate_clear_flow: bool, camera_builtin_flows: bool = False
) -> Printers:
    settings = SimpleNamespace(
        plate_clear_flow=plate_clear_flow, camera_builtin_flows=camera_builtin_flows
    )
    return cast(
        Printers,
        SimpleNamespace(
            _store=SimpleNamespace(merges=None),
            store=SimpleNamespace(fill_models=tuple),
            flows=flows,
            core=SimpleNamespace(settings=settings, projection=SimpleNamespace(pool=object())),
        ),
    )


@pytest.mark.parametrize("on", [True, False])
async def test_the_start_registers_the_plate_clear_flow_only_when_the_setting_is_on(
    monkeypatch: pytest.MonkeyPatch, on: bool
) -> None:
    flows = object()
    registered: list[tuple[object, str]] = []
    moved: list[tuple[object, object, str]] = []
    called = asyncio.Event()

    async def ensure_builtin(
        definitions: FlowDefinitions,
        flow: BuiltinFlow,
        move_triggers: Callable[[], Awaitable[object]] | None = None,
    ) -> bool:
        registered.append((definitions, flow.name))
        assert move_triggers is not None
        await move_triggers()
        called.set()
        return True

    async def move_builtin_triggers(
        definitions: FlowDefinitions, triggers: object, flow: BuiltinFlow
    ) -> int:
        moved.append((definitions, triggers, flow.name))
        return 0

    monkeypatch.setattr(component, "ensure_builtin", ensure_builtin)
    monkeypatch.setattr(component, "move_builtin_triggers", move_builtin_triggers)
    monkeypatch.setattr(component, "TriggerStore", lambda pool: ("triggers", pool))
    run = component.COMPONENT.run
    assert run is not None
    printers = _printers(flows, plate_clear_flow=on)
    async with run(printers):
        if on:
            await asyncio.wait_for(called.wait(), timeout=5)
        else:
            # The registration is a task beside the start: give one a turn to run.
            await asyncio.sleep(0)
    assert registered == ([(flows, NAME)] if on else [])
    assert moved == ([(flows, ("triggers", printers.core.projection.pool), NAME)] if on else [])


@pytest.mark.parametrize("on", [True, False])
async def test_the_start_registers_the_camera_flows_only_when_the_setting_is_on(
    monkeypatch: pytest.MonkeyPatch, on: bool
) -> None:
    """#10489: `camera_builtin_flows` turns both camera flows' registration off."""
    flows = object()
    registered: list[object] = []
    called = asyncio.Event()

    async def ensure_camera_flows(definitions: FlowDefinitions, triggers: object) -> None:
        registered.append(definitions)
        called.set()

    monkeypatch.setattr(component, "ensure_camera_flows", ensure_camera_flows)
    printers = _printers(flows, plate_clear_flow=False, camera_builtin_flows=on)
    run = component.COMPONENT.run
    assert run is not None
    async with run(printers):
        if on:
            await asyncio.wait_for(called.wait(), timeout=5)
        else:
            await asyncio.sleep(0)
    assert registered == ([flows] if on else [])
