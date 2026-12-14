"""The built-in camera flows (#10489, spec 2026-11-23 §6.4a): `print-video` waits the
recording's tail and produces its video; the start registers it and makes its event
trigger once, and a later build moves the build's own trigger to its newer version."""

from __future__ import annotations

import json
from dataclasses import dataclass
from types import SimpleNamespace
from typing import Any, cast

import pydantic_monty
import pytest

from scadbuddy.camera import builtin_flows
from scadbuddy.camera.builtin_flows import (
    PRINT_VIDEO,
    camera_flows,
    ensure_camera_flows,
)
from scadbuddy.flow_triggers.fire import runs_as
from scadbuddy.flow_triggers.models import Trigger
from scadbuddy.flow_triggers.store import TriggerStore
from scadbuddy.flows.builtin import BuiltinFlow
from scadbuddy.flows.definitions import FlowDefinitions
from scadbuddy.flows.typecheck import MAX_SCRIPT_BYTES, check_script

RECORDING = "0b5e2f4a-3c1d-4e6f-8a9b-1c2d3e4f5a6b"


async def test_the_print_video_flow_checks_in_the_sandbox() -> None:
    flow = builtin_flows.print_video_flow()
    assert await check_script(builtin_flows.PRINT_VIDEO_SOURCE, flow.inputs_schema) == []
    assert await check_script(flow.script, flow.inputs_schema, stored=True) == []
    assert len(flow.script.encode()) <= MAX_SCRIPT_BYTES


async def _print_video_in_monty(
    event: dict[str, Any] | None, settings: dict[str, Any]
) -> tuple[Any, list[tuple[str, Any]]]:
    """The stored `print-video` script run in Monty, the sandbox a flow runs in, with host
    functions that record their calls."""
    calls: list[tuple[str, Any]] = []

    async def bus_event() -> dict[str, Any] | None:
        return event

    async def sleep(seconds: float) -> None:
        calls.append(("sleep", seconds))

    async def tool(name: str, args: dict[str, Any]) -> str:
        calls.append((name, args))
        if name == "get_settings":
            return json.dumps(settings)
        envelope = {"untrusted_data": {"content": json.dumps({"id": RECORDING, "video_to": "t"})}}
        return json.dumps(envelope)

    async with pydantic_monty.AsyncMonty() as pool, pool.checkout() as session:
        result = await session.feed_run(
            builtin_flows.print_video_flow().script,
            external_lookup=cast(Any, {"bus_event": bus_event, "sleep": sleep, "tool": tool}),
        )
    return result, calls


async def test_print_video_waits_the_tail_then_produces_the_video() -> None:
    event = {"kind": "print.recording.ended", "facts": {"recording_id": RECORDING}}
    result, calls = await _print_video_in_monty(event, {"camera_print_tail_seconds": 45})
    assert calls == [
        ("get_settings", {}),
        ("sleep", 45 + builtin_flows.INDEX_MARGIN_S),
        ("print_video_produce", {"recording_id": RECORDING}),
    ]
    assert result == {"outcome": "produced", "recording_id": RECORDING, "video_to": "t"}


async def test_print_video_ends_quietly_without_a_recording_event() -> None:
    result, calls = await _print_video_in_monty(None, {})
    assert result == {"outcome": "no_recording"}
    assert calls == []


@dataclass
class _Version:
    version_id: str
    builtin: str | None


class _History:
    available = True

    def __init__(self, versions: list[_Version]) -> None:
        self.by_name = {PRINT_VIDEO: versions}

    def versions(self, name: str) -> list[_Version]:
        return list(self.by_name.get(name, []))


class _Triggers:
    """`TriggerStore`'s calls here; `marked` is the flows `builtin_flow_triggers` holds
    (`test_flow_trigger_store.py` checks the store's own rule against Postgres)."""

    def __init__(self, existing: list[Trigger] | None = None, marked: bool = False) -> None:
        self.existing = existing or []
        self.marked = {PRINT_VIDEO} if marked else set()
        self.inserted: list[Trigger] = []
        self.updated: list[tuple[str, dict[str, Any], dict[str, Any]]] = []

    async def make_builtin(self, trigger: Trigger) -> Trigger | None:
        if trigger.name in self.marked:
            return None
        self.marked.add(trigger.name)
        self.inserted.append(trigger)
        return trigger

    async def list_triggers(
        self, name: str | None = None, limit: int | None = None
    ) -> list[Trigger]:
        return [t for t in self.existing if t.name == name]

    async def update(
        self, trigger_id: str, fields: dict[str, Any], by: dict[str, Any], revoked_by: str
    ) -> Trigger | None:
        self.updated.append((trigger_id, fields, by))
        return None


def _patch_ensure(
    monkeypatch: pytest.MonkeyPatch, history: _History, writes: list[_Version] | None
) -> list[str]:
    """`ensure_builtin` that appends ``writes`` as the flow's newest version (None: writes
    nothing) and calls the move it is given, as the real one does on a name with versions."""
    seen: list[str] = []

    async def ensure_builtin(
        definitions: FlowDefinitions, flow: BuiltinFlow, move: Any = None, **_: Any
    ) -> bool:
        seen.append(flow.name)
        had = bool(history.versions(flow.name))
        if writes is not None:
            history.by_name[flow.name] = writes + history.versions(flow.name)
        if had and move is not None:
            await move()
        return writes is not None

    monkeypatch.setattr(builtin_flows, "ensure_builtin", ensure_builtin)
    return seen


def _definitions(history: _History) -> FlowDefinitions:
    return cast(FlowDefinitions, SimpleNamespace(history=history))


async def test_the_first_registration_makes_the_flows_event_trigger(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    history = _History([])
    _patch_ensure(monkeypatch, history, [_Version("v1", PRINT_VIDEO)])
    triggers = _Triggers()
    await ensure_camera_flows(_definitions(history), cast(TriggerStore, triggers))
    (made,) = triggers.inserted
    assert made.name == PRINT_VIDEO
    assert made.definition_id == "v1"
    assert made.kind == "event"
    assert made.event is not None and made.event.kind == "print.recording.ended"
    assert made.created_by == {"kind": "builtin", "name": PRINT_VIDEO}
    assert made.overlap == "allow_all"


async def test_a_deleted_trigger_stays_deleted(monkeypatch: pytest.MonkeyPatch) -> None:
    """The build made its trigger once and the shop deleted it: a later start makes none."""
    history = _History([_Version("v1", PRINT_VIDEO)])
    _patch_ensure(monkeypatch, history, None)
    triggers = _Triggers(marked=True)
    await ensure_camera_flows(_definitions(history), cast(TriggerStore, triggers))
    assert triggers.inserted == []


async def test_a_start_that_failed_after_the_version_is_made_good(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The first start wrote version 1 and failed before the trigger: the next makes it."""
    history = _History([_Version("v1", PRINT_VIDEO)])
    _patch_ensure(monkeypatch, history, None)
    triggers = _Triggers()
    await ensure_camera_flows(_definitions(history), cast(TriggerStore, triggers))
    (made,) = triggers.inserted
    assert made.definition_id == "v1"
    assert triggers.marked == {PRINT_VIDEO}


async def test_a_trigger_made_after_a_persons_edit_runs_the_builds_version(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    history = _History([_Version("v2", None), _Version("v1", PRINT_VIDEO)])
    _patch_ensure(monkeypatch, history, None)
    triggers = _Triggers()
    await ensure_camera_flows(_definitions(history), cast(TriggerStore, triggers))
    (made,) = triggers.inserted
    assert made.definition_id == "v1"


async def test_no_trigger_for_a_flow_the_build_never_wrote(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The build's trigger runs as the browser: it never pins another author's version."""
    history = _History([_Version("v1", None)])
    _patch_ensure(monkeypatch, history, None)
    triggers = _Triggers()
    await ensure_camera_flows(_definitions(history), cast(TriggerStore, triggers))
    assert triggers.inserted == []
    assert triggers.marked == set()


def _trigger(trigger_id: str, definition_id: str, created_by: dict[str, Any]) -> Trigger:
    return Trigger.model_validate(
        {
            "id": trigger_id,
            "name": PRINT_VIDEO,
            "definition_id": definition_id,
            "kind": "event",
            "event": {"kind": "print.recording.ended"},
            "overlap": "allow_all",
            "paused": False,
            "created_by": created_by,
            "created_at": "2026-12-14T10:00:00Z",
        }
    )


async def test_an_upgrade_moves_only_the_builds_own_trigger(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    history = _History([_Version("v1", PRINT_VIDEO)])
    _patch_ensure(monkeypatch, history, [_Version("v2", PRINT_VIDEO)])
    builds = {"kind": "builtin", "name": PRINT_VIDEO}
    triggers = _Triggers(
        marked=True,
        existing=[
            _trigger("t-build", "v1", builds),
            _trigger("t-person", "v1", {"kind": "browser"}),
            _trigger("t-current", "v2", builds),
        ],
    )
    await ensure_camera_flows(_definitions(history), cast(TriggerStore, triggers))
    assert triggers.updated == [("t-build", {"definition_id": "v2"}, builds)]


async def test_an_edited_flow_moves_no_trigger(monkeypatch: pytest.MonkeyPatch) -> None:
    """A person's version is newest: the build's trigger stays on the version it runs."""
    history = _History([_Version("v2", None), _Version("v1", PRINT_VIDEO)])
    _patch_ensure(monkeypatch, history, None)
    triggers = _Triggers(
        [_trigger("t-build", "v1", {"kind": "builtin", "name": PRINT_VIDEO})], marked=True
    )
    await ensure_camera_flows(_definitions(history), cast(TriggerStore, triggers))
    assert triggers.updated == []


def test_the_camera_flows_are_print_video() -> None:
    assert [flow.name for flow in camera_flows()] == [PRINT_VIDEO]


def test_a_builds_trigger_runs_as_the_browser() -> None:
    assert runs_as({"kind": "builtin", "name": PRINT_VIDEO}) == {"kind": "browser"}
