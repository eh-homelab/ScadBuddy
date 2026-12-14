"""The built-in `plate-clear` flow's script with its host functions faked: it confirms its
own block after a person said the plate is clear."""

from __future__ import annotations

import asyncio
import uuid
from datetime import UTC, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast

import pytest

from scadbuddy.flow_triggers.models import EventTiming, Trigger
from scadbuddy.flow_triggers.store import TriggerStore
from scadbuddy.flows.builtin import (
    REGISTER_TRIES,
    REGISTER_WAIT_S,
    ensure_builtin,
    move_builtin_triggers,
)
from scadbuddy.flows.definitions import FlowDefinitions
from scadbuddy.flows.grants import GrantRule, GrantSpec
from scadbuddy.flows.repository import FlowHistory
from scadbuddy.flows.states import FlowStates
from scadbuddy.flows.store import FlowStore
from scadbuddy.printers.plate_clear_flow import NAME, SCRIPT, plate_clear_flow
from scadbuddy.render.projection import JobProjection
from scadbuddy.workflows.flow_tools import BLOCK_ENDED_PREFIX

EVENT = {
    "kind": "print.blocked",
    "block_id": "r:1",
    "run_id": "r",
    "printer": "p1",
    "printer_name": "H2C",
    "reason": "plate_clear",
    "detail": "The plate may hold the last print.",
    "waiting": 3,
}


class _Host:
    def __init__(
        self,
        answer: Any,
        event: dict[str, Any] | None = None,
        tool_error: Exception | None = None,
    ) -> None:
        self.answer = answer
        self.tool_error = tool_error
        self.event = event or EVENT
        self.prompts: list[tuple[Any, ...]] = []
        self.kwargs: list[dict[str, Any]] = []
        self.tools: list[tuple[str, dict[str, Any]]] = []

    async def trigger(self) -> dict[str, Any]:
        return self.event

    async def prompt(self, *args: Any, **kwargs: Any) -> dict[str, Any]:
        self.prompts.append(args)
        self.kwargs.append(kwargs)
        if isinstance(self.answer, Exception):
            raise self.answer
        return cast(dict[str, Any], self.answer)

    async def tool(self, name: str, args: dict[str, Any]) -> str:
        self.tools.append((name, args))
        if self.tool_error is not None:
            raise self.tool_error
        return "{}"

    def run(self) -> Any:
        scope: dict[str, Any] = {n: getattr(self, n) for n in ("trigger", "prompt", "tool")}
        code = SCRIPT.replace("asyncio.run(main())", "RESULT = asyncio.run(main())")
        exec(code, scope)
        return scope["RESULT"]


def test_the_plate_clear_flow_confirms_only_its_block() -> None:
    host = _Host({"cleared": True})
    assert host.run() == {"outcome": "confirmed"}
    assert host.tools == [("confirm_plate_clear", {"run_id": "r", "block_id": "r:1"})]
    assert host.kwargs[0]["block"] == "r:1"
    assert host.kwargs[0]["notify"] is True
    assert host.kwargs[0]["context"] == [
        {"camera": {"printer": "p1", "start": "still"}},
        {"text": "The plate may hold the last print. Prints waiting to start: 3."},
    ]


def test_a_block_with_no_printer_asks_with_no_camera() -> None:
    host = _Host({"cleared": False}, {**EVENT, "printer": None, "printer_name": ""})
    assert host.run() == {"outcome": "not_cleared"}
    assert host.prompts[0][0] == "Clear the plate of the printer"
    assert [list(block) for block in host.kwargs[0]["context"]] == [["text"]]


@pytest.mark.parametrize("answer", [{"cleared": False}, {}])
def test_an_answer_that_is_not_cleared_confirms_nothing(answer: dict[str, Any]) -> None:
    host = _Host(answer)
    assert host.run() == {"outcome": "not_cleared"}
    assert host.tools == []


def test_a_block_that_ended_ends_the_run_quietly() -> None:
    host = _Host(Exception(BLOCK_ENDED_PREFIX + " the block has ended"))
    assert host.run() == {"outcome": "ended"}
    assert host.tools == []


def test_a_confirm_refused_for_an_ended_block_ends_the_run_quietly() -> None:
    """M1: the block ended as the person answered; the confirm's 409 `block_ended` ends
    the run `ended`, and any other refusal of the confirm still fails it."""
    ended = Exception("confirm ... failed (HTTP 409, block_ended): that wait has ended")
    host = _Host({"cleared": True}, tool_error=ended)
    assert host.run() == {"outcome": "ended"}
    assert [name for name, _ in host.tools] == ["confirm_plate_clear"]
    other = _Host({"cleared": True}, tool_error=Exception("failed (HTTP 409): printing"))
    with pytest.raises(Exception, match="printing"):
        other.run()


def test_any_other_failure_propagates() -> None:
    host = _Host(Exception("TimeoutError: no answer"))
    with pytest.raises(Exception, match="no answer"):
        host.run()
    assert host.tools == []


def test_the_flow_has_no_trigger_and_names_what_to_add() -> None:
    flow = plate_clear_flow()
    assert flow.inputs_schema["properties"] == {}
    assert "print.blocked" in flow.description
    assert "plate_clear" in flow.description
    assert "confirm_plate_clear" in flow.description


@pytest.mark.requires_postgres
@pytest.mark.requires_git
async def test_it_is_registered_at_start_with_no_trigger(
    tmp_path: Path, jobs: JobProjection
) -> None:
    definitions = FlowDefinitions(
        FlowHistory(tmp_path / "flows"), FlowStore(jobs.pool), FlowStates(jobs.pool)
    )
    await definitions.start()
    assert await ensure_builtin(definitions, plate_clear_flow()) is True
    [first] = definitions.history.versions(NAME)
    assert definitions.history.script_at(NAME, first.commit) == SCRIPT
    assert await ensure_builtin(definitions, plate_clear_flow()) is False


@pytest.mark.requires_postgres
@pytest.mark.requires_git
async def test_a_failed_registration_is_tried_again(
    tmp_path: Path, jobs: JobProjection, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#9928: a transient failure at start (here the history's first read) is tried again
    after a wait, and the flow is registered."""
    definitions = FlowDefinitions(
        FlowHistory(tmp_path / "flows"), FlowStore(jobs.pool), FlowStates(jobs.pool)
    )
    await definitions.start()
    read = definitions.history.versions
    failures = [OSError("the volume did not answer")]

    def flaky(name: str) -> Any:
        if failures:
            raise failures.pop()
        return read(name)

    monkeypatch.setattr(definitions.history, "versions", flaky)
    waits: list[float] = []

    async def sleep(seconds: float) -> None:
        waits.append(seconds)

    assert await ensure_builtin(definitions, plate_clear_flow(), sleep=sleep) is True
    assert waits == [REGISTER_WAIT_S]
    assert len(read(NAME)) == 1


async def test_a_registration_that_keeps_failing_gives_up_after_its_tries() -> None:
    """#9928: the tries are bounded, each wait twice the one before, and the start goes on
    with the flow unregistered."""
    tries: list[str] = []

    def versions(name: str) -> list[object]:
        tries.append(name)
        raise OSError("the volume did not answer")

    history = SimpleNamespace(available=True, versions=versions)
    definitions = cast(FlowDefinitions, SimpleNamespace(history=history))
    waits: list[float] = []

    async def sleep(seconds: float) -> None:
        waits.append(seconds)

    assert await ensure_builtin(definitions, plate_clear_flow(), sleep=sleep) is False
    assert tries == [NAME] * REGISTER_TRIES
    assert waits == [REGISTER_WAIT_S * 2**at for at in range(REGISTER_TRIES - 1)]


#: An older build's script: the same calls, another text.
OLD_SCRIPT = SCRIPT.replace('{"outcome": "no_block"}', '{"outcome": "nothing"}')


@pytest.mark.requires_postgres
@pytest.mark.requires_git
async def test_a_new_version_moves_the_shops_trigger(tmp_path: Path, jobs: JobProjection) -> None:
    """#9928: a trigger pins its version, so the upgrade moves the shop's trigger of the
    unedited built-in to the new version, keeping its approved grant."""
    assert OLD_SCRIPT != SCRIPT
    definitions = FlowDefinitions(
        FlowHistory(tmp_path / "flows"), FlowStore(jobs.pool), FlowStates(jobs.pool)
    )
    await definitions.start()
    flow = plate_clear_flow()
    made = await definitions.register_new(
        NAME,
        OLD_SCRIPT,
        flow.author,
        inputs_schema=flow.inputs_schema,
        message=f"Add the built-in {NAME} flow",
        display_name=flow.display_name,
        description=flow.description,
    )
    assert made is not None
    [old] = definitions.history.versions(NAME)
    triggers = TriggerStore(jobs.pool)
    browser = {"kind": "browser"}
    trigger = await triggers.insert(
        Trigger.model_validate(
            {
                "id": str(uuid.uuid4()),
                "name": NAME,
                "definition_id": old.version_id,
                "kind": "event",
                "event": EventTiming.model_validate(
                    {"kind": "print.blocked", "match": {"reason": ["plate_clear"]}}
                ),
                "overlap": "skip",
                "paused": False,
                "created_by": browser,
                "created_at": datetime.now(UTC),
            }
        )
    )
    spec = GrantSpec(
        expires_at=datetime.now(UTC) + timedelta(days=6),
        rules=[GrantRule(fn="tool", tool="confirm_plate_clear")],
    )
    seen = await asyncio.to_thread(triggers.live_hash, trigger)
    assert await triggers.attach_grant(trigger.id, spec, "approved", browser, seen)

    async def move() -> int:
        return await move_builtin_triggers(definitions, triggers, flow)

    assert await ensure_builtin(definitions, flow, move) is True
    newest, _ = definitions.history.versions(NAME)
    assert definitions.history.script_at(NAME, newest.commit) == SCRIPT
    moved = await triggers.get(trigger.id)
    assert moved is not None
    assert (moved.definition_id, moved.notice) == (newest.version_id, None)
    grant = await triggers.current_grant(trigger.id)
    assert grant is not None and grant.status == "approved"
