"""`TriggerFires._decide` (#2484) with its store and flows faked: what an attempt does
once its fire is admitted, without Postgres or Temporal."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime
from types import SimpleNamespace
from typing import Any

import pytest

from scadbuddy.flow_triggers import fire as fire_module
from scadbuddy.flow_triggers.fire import TriggerFires
from scadbuddy.flow_triggers.models import EventTiming, ScheduleTiming, Trigger
from scadbuddy.flows.typecheck import CheckerUnavailableError


def trigger() -> Trigger:
    return Trigger.model_validate(
        {
            "id": str(uuid.uuid4()),
            "name": "nightly",
            "definition_id": str(uuid.uuid4()),
            "kind": "schedule",
            "schedule": ScheduleTiming(interval_s=3600),
            "overlap": "skip",
            "paused": False,
            "created_by": {"kind": "browser"},
            "created_at": datetime.now(UTC),
        }
    )


class FakeStore:
    def __init__(self, found: Trigger, refused: str | None, *, ended: bool = False) -> None:
        self.found = found
        self.refused = refused
        self.ended = ended
        self.seeded = False
        #: Each `admit`: where the hourly cap is counted.
        self.admitted: list[tuple[Any, ...]] = []

    async def get(self, trigger_id: str) -> Trigger:
        return self.found

    async def block_ended(self, run_id: str, block_id: str) -> bool:
        return self.ended

    async def admit(self, *args: Any) -> None:
        self.admitted.append(args)
        return None

    async def begin_start(self, trigger_id: str, fire_key: str) -> str | None:
        return self.refused

    async def seed_run_grant(self, *args: Any) -> str:
        self.seeded = True
        return "grant"


async def test_an_attempt_refused_its_start_settles_with_the_reason_and_starts_nothing(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """#3863 review: a fire past `ADMITTED_DEAD`, or whose trigger was deleted meanwhile,
    is settled `skipped` with the store's reason, and no grant is seeded nor run started."""
    started: list[str] = []

    async def no_problems(*args: Any, **kwargs: Any) -> list[Any]:
        return []

    async def not_running(*args: Any) -> None:
        return None

    async def start(*args: Any, **kwargs: Any) -> None:
        started.append(kwargs["run_id"])

    monkeypatch.setattr(fire_module, "check_script", no_problems)
    monkeypatch.setattr(fire_module, "resolve_inputs", lambda schema, inputs: {})
    monkeypatch.setattr(fire_module, "execution_status", not_running)
    monkeypatch.setattr(fire_module, "start_execution", start)
    monkeypatch.setattr(fire_module, "approval_timeout", lambda *args: None)

    async def get_definition(definition_id: str) -> Any:
        return SimpleNamespace(script="", inputs_schema={}, deleted_at=None, archived_at=None)

    async def tool_tiers() -> dict[str, str]:
        return {}

    async def delete_grant(run_id: str) -> None:
        return None

    flows = SimpleNamespace(
        definitions=SimpleNamespace(get=get_definition),
        client=object(),
        agent_tools=SimpleNamespace(tool_tiers=tool_tiers),
        store=SimpleNamespace(delete_grant=delete_grant),
    )
    for reason in ("expired", "deleted"):
        found = trigger()
        store = FakeStore(found, reason)
        fires = TriggerFires(
            store,  # type: ignore[arg-type]
            lambda: flows,  # type: ignore[arg-type,return-value]
            client=object(),  # type: ignore[arg-type]
            task_queue="library",
        )
        assert await fires._decide(found.id, "fire-1", "run-1", None) == ("skipped", reason)
        assert not store.seeded
    assert started == []


async def test_a_checker_that_did_not_answer_raises_so_the_fire_is_tried_again(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """#6123: a checker whose worker died says nothing about the script, so the attempt
    raises (the activity's retry tries again) and never settles "no longer type-checks"."""

    async def unavailable(*args: Any, **kwargs: Any) -> list[Any]:
        raise CheckerUnavailableError

    async def get_definition(definition_id: str) -> Any:
        return SimpleNamespace(script="", inputs_schema={}, deleted_at=None, archived_at=None)

    async def not_running(*args: Any) -> None:
        return None

    monkeypatch.setattr(fire_module, "check_script", unavailable)
    monkeypatch.setattr(fire_module, "execution_status", not_running)
    flows = SimpleNamespace(definitions=SimpleNamespace(get=get_definition), client=object())
    found = trigger()
    fires = TriggerFires(
        FakeStore(found, None),  # type: ignore[arg-type]
        lambda: flows,  # type: ignore[arg-type,return-value]
        client=object(),  # type: ignore[arg-type]
        task_queue="library",
    )
    with pytest.raises(CheckerUnavailableError):
        await fires._decide(found.id, "fire-1", "run-1", None)


async def test_a_stored_version_with_a_literal_prompt_schema_still_fires(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A registered version is checked as stored, as `api/flows.py` starts one: a literal
    `prompt` schema that a new registration would refuse is left to the call, so the fire
    goes past the type check instead of settling "no longer type-checks"."""
    checked: list[bool] = []

    async def literal_prompt_refused(
        script: str, inputs_schema: Any = None, *, stored: bool = False
    ) -> list[Any]:
        checked.append(stored)
        if stored:
            return []
        return [SimpleNamespace(message="prompt's schema: required names 'dry', a boolean")]

    async def not_running(*args: Any) -> None:
        return None

    async def get_definition(definition_id: str) -> Any:
        return SimpleNamespace(script="", inputs_schema={}, deleted_at=None, archived_at=None)

    async def tool_tiers() -> dict[str, str]:
        return {}

    monkeypatch.setattr(fire_module, "check_script", literal_prompt_refused)
    monkeypatch.setattr(fire_module, "resolve_inputs", lambda schema, inputs: {})
    monkeypatch.setattr(fire_module, "execution_status", not_running)
    flows = SimpleNamespace(
        definitions=SimpleNamespace(get=get_definition),
        client=object(),
        agent_tools=SimpleNamespace(tool_tiers=tool_tiers),
    )
    found = trigger()
    # The store refuses the start, so the attempt ends just past the check it is about.
    fires = TriggerFires(
        FakeStore(found, "expired"),  # type: ignore[arg-type]
        lambda: flows,  # type: ignore[arg-type,return-value]
        client=object(),  # type: ignore[arg-type]
        task_queue="library",
    )
    assert await fires._decide(found.id, "fire-1", "run-1", None) == ("skipped", "expired")
    assert checked == [True]


async def test_a_trigger_for_an_ended_block_is_skipped_and_not_counted(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """#9889: a `print.blocked` fire whose block has ended by the time it would start is
    skipped "block ended" before the script's check, its inputs and `admit`: it settles so
    whatever the script, takes none of the hourly cap and starts nothing. The same fire
    while the block is open goes on to the check and `admit`."""
    started: list[str] = []
    checked: list[str] = []
    resolved: list[str] = []

    async def no_problems(*args: Any, **kwargs: Any) -> list[Any]:
        checked.append("script")
        return []

    def no_inputs(schema: Any, inputs: Any) -> dict[str, Any]:
        resolved.append("inputs")
        return {}

    async def not_running(*args: Any) -> None:
        return None

    async def start(*args: Any, **kwargs: Any) -> None:
        started.append(kwargs["run_id"])

    async def get_definition(definition_id: str) -> Any:
        return SimpleNamespace(script="", inputs_schema={}, deleted_at=None, archived_at=None)

    async def tool_tiers() -> dict[str, str]:
        return {}

    monkeypatch.setattr(fire_module, "check_script", no_problems)
    monkeypatch.setattr(fire_module, "resolve_inputs", no_inputs)
    monkeypatch.setattr(fire_module, "execution_status", not_running)
    monkeypatch.setattr(fire_module, "start_execution", start)
    flows = SimpleNamespace(
        definitions=SimpleNamespace(get=get_definition),
        client=object(),
        agent_tools=SimpleNamespace(tool_tiers=tool_tiers),
    )
    found = trigger().model_copy(
        update={
            "kind": "event",
            "schedule": None,
            "event": EventTiming.model_validate({"kind": "print.blocked"}),
        }
    )
    event = {"kind": "print.blocked", "run_id": "r1", "block_id": "r1:1"}

    ended = FakeStore(found, None, ended=True)
    fires = TriggerFires(
        ended,  # type: ignore[arg-type]
        lambda: flows,  # type: ignore[arg-type,return-value]
        client=object(),  # type: ignore[arg-type]
        task_queue="library",
    )
    assert await fires._decide(found.id, "fire-1", "run-1", event) == ("skipped", "block ended")
    assert ended.admitted == []
    assert checked == [] and resolved == []
    assert not ended.seeded and started == []

    # Open, the same fire reaches the cap's count (refused its start here, to end there).
    still_open = FakeStore(found, "expired")
    fires = TriggerFires(
        still_open,  # type: ignore[arg-type]
        lambda: flows,  # type: ignore[arg-type,return-value]
        client=object(),  # type: ignore[arg-type]
        task_queue="library",
    )
    assert await fires._decide(found.id, "fire-1", "run-1", event) == ("skipped", "expired")
    assert len(still_open.admitted) == 1
    assert checked == ["script"] and resolved == ["inputs"]
