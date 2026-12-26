"""The built-in camera flows (#10489, #7331, spec 2026-11-23 §6.4a): `print-video` waits the
recording's tail and produces its video, and `print-timelapse` makes the timelapse of a
produced video and waits for it; the start registers each and makes its event trigger once,
and a later build moves the build's own trigger to its newer version."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from typing import Any, cast

import pydantic_monty
import pytest

from scadbuddy.api import flow_triggers as flow_triggers_api
from scadbuddy.camera import builtin_flows
from scadbuddy.camera.builtin_flows import (
    PRINT_TIMELAPSE,
    PRINT_VIDEO,
    camera_flows,
    ensure_camera_flows,
    move_camera_after_approval,
)
from scadbuddy.flow_triggers.fire import runs_as
from scadbuddy.flow_triggers.models import StandingGrant, Trigger
from scadbuddy.flow_triggers.store import TriggerStore
from scadbuddy.flows.builtin import NEWER_NOTICE, BuiltinFlow
from scadbuddy.flows.definitions import FlowDefinitions
from scadbuddy.flows.typecheck import MAX_SCRIPT_BYTES, check_script
from tests.flows.tool_answers import tool_answer

RECORDING = "0b5e2f4a-3c1d-4e6f-8a9b-1c2d3e4f5a6b"


@pytest.mark.parametrize(
    ("flow", "source"),
    [
        (builtin_flows.print_video_flow(), builtin_flows.PRINT_VIDEO_SOURCE),
        (builtin_flows.print_timelapse_flow(), builtin_flows.PRINT_TIMELAPSE_SOURCE),
    ],
    ids=[PRINT_VIDEO, PRINT_TIMELAPSE],
)
async def test_each_camera_flow_checks_in_the_sandbox(flow: BuiltinFlow, source: str) -> None:
    assert await check_script(source, flow.inputs_schema) == []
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
            return tool_answer(name, settings)
        return tool_answer(name, {"id": RECORDING, "video_to": "t"})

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


def _failing(answers: list[Any], calls: list[tuple[str, Any]]) -> dict[str, Any]:
    """Host functions for a produced video's event; each tool call takes the next of
    ``answers``, and an exception among them is raised."""
    left = list(answers)

    async def bus_event() -> dict[str, Any]:
        return {"kind": "print.video.produced", "facts": {"recording_id": RECORDING}}

    async def sleep(seconds: float) -> None:
        calls.append(("sleep", seconds))

    async def tool(name: str, args: dict[str, Any]) -> str:
        calls.append((name, args))
        answer = left.pop(0)
        if isinstance(answer, Exception):
            raise answer
        return tool_answer(name, answer)

    return {"bus_event": bus_event, "sleep": sleep, "tool": tool}


LOST = "ToolFailedError: print_timelapse_make may have run: the agent replica that took it stopped"


async def test_a_camera_flow_asks_again_for_a_call_that_was_lost() -> None:
    """An agent replica stops at each deploy; the call it took is safe to repeat (#11657)."""
    calls: list[tuple[str, Any]] = []
    done = {"id": RECORDING, "timelapse_status": "done"}
    lookup = _failing([Exception(LOST), Exception(LOST), {"id": RECORDING}, done], calls)
    async with pydantic_monty.AsyncMonty() as pool, pool.checkout() as session:
        result = await session.feed_run(
            builtin_flows.print_timelapse_flow().script, external_lookup=cast(Any, lookup)
        )
    make = ("print_timelapse_make", {"recording_id": RECORDING})
    assert calls == [
        make,
        ("sleep", builtin_flows.ASK_AGAIN_S[0]),
        make,
        ("sleep", builtin_flows.ASK_AGAIN_S[1]),
        make,
        ("sleep", builtin_flows.TIMELAPSE_POLL_S),
        ("get_print_recording", {"recording_id": RECORDING}),
    ]
    assert result == {"outcome": "done", "recording_id": RECORDING}


@pytest.mark.parametrize(
    ("failures", "asked"),
    [
        (["ToolFailedError: make the timelapse failed (HTTP 422, no_layers)"], 1),
        (["ToolFailedError: print_timelapse_make was not run: it is no longer offered"], 1),
        (["ToolApprovalDenied: the grant does not admit this call"], 1),
        (["ToolFailedError: recording_open: the print still records"], 1),
        ([LOST] * (len(builtin_flows.ASK_AGAIN_S) + 1), len(builtin_flows.ASK_AGAIN_S) + 1),
    ],
    ids=["refused", "not run", "not approved", "refused by slug", "lost every time"],
)
async def test_a_camera_flow_fails_on_a_refusal_or_when_every_call_is_lost(
    failures: list[str], asked: int
) -> None:
    calls: list[tuple[str, Any]] = []
    lookup = _failing([Exception(text) for text in failures], calls)
    async with pydantic_monty.AsyncMonty() as pool, pool.checkout() as session:
        with pytest.raises(pydantic_monty.MontyRuntimeError, match=r"Tool(Failed|Approval)"):
            await session.feed_run(
                builtin_flows.print_timelapse_flow().script, external_lookup=cast(Any, lookup)
            )
    assert [name for name, _ in calls].count("print_timelapse_make") == asked
    assert [name for name, _ in calls].count("sleep") == asked - 1


async def test_print_video_ends_quietly_without_a_recording_event() -> None:
    result, calls = await _print_video_in_monty(None, {})
    assert result == {"outcome": "no_recording"}
    assert calls == []


async def _print_timelapse_in_monty(
    event: dict[str, Any] | None, statuses: list[str]
) -> tuple[Any, list[tuple[str, Any]]]:
    """The stored `print-timelapse` script in Monty; each read of the recording answers the
    next of ``statuses``."""
    calls: list[tuple[str, Any]] = []
    left = list(statuses)

    async def bus_event() -> dict[str, Any] | None:
        return event

    async def sleep(seconds: float) -> None:
        calls.append(("sleep", seconds))

    async def tool(name: str, args: dict[str, Any]) -> str:
        calls.append((name, args))
        status = left.pop(0) if name == "get_print_recording" else "pending"
        return tool_answer(name, {"id": RECORDING, "timelapse_status": status})

    async with pydantic_monty.AsyncMonty() as pool, pool.checkout() as session:
        result = await session.feed_run(
            builtin_flows.print_timelapse_flow().script,
            external_lookup=cast(Any, {"bus_event": bus_event, "sleep": sleep, "tool": tool}),
        )
    return result, calls


async def test_print_timelapse_makes_it_and_waits_for_its_end() -> None:
    event = {"kind": "print.video.produced", "facts": {"recording_id": RECORDING}}
    result, calls = await _print_timelapse_in_monty(event, ["running", "running", "done"])
    wait = ("sleep", builtin_flows.TIMELAPSE_POLL_S)
    read = ("get_print_recording", {"recording_id": RECORDING})
    assert calls == [
        ("print_timelapse_make", {"recording_id": RECORDING}),
        wait,
        read,
        wait,
        read,
        wait,
        read,
    ]
    assert result == {"outcome": "done", "recording_id": RECORDING}


async def test_print_timelapse_says_when_it_failed() -> None:
    event = {"kind": "print.video.produced", "facts": {"recording_id": RECORDING}}
    result, _ = await _print_timelapse_in_monty(event, ["failed"])
    assert result == {"outcome": "failed", "recording_id": RECORDING}


async def test_print_timelapse_ends_quietly_without_a_video_event() -> None:
    result, calls = await _print_timelapse_in_monty(None, [])
    assert result == {"outcome": "no_video"}
    assert calls == []


@dataclass
class _Version:
    version_id: str
    builtin: str | None
    commit: str = ""


class _History:
    available = True

    def __init__(self, versions: list[_Version]) -> None:
        self.by_name = {PRINT_VIDEO: versions}

    def versions(self, name: str) -> list[_Version]:
        return list(self.by_name.get(name, []))

    def script_at(self, name: str, commit: str) -> str:
        return SCRIPTS.get(commit, "")


class _Triggers:
    """`TriggerStore`'s calls here; `marked` is the flows `builtin_flow_triggers` holds
    (`test_flow_trigger_store.py` checks the store's own rule against Postgres)."""

    def __init__(self, existing: list[Trigger] | None = None, marked: bool = False) -> None:
        self.existing = existing or []
        self.marked = {PRINT_VIDEO} if marked else set()
        self.inserted: list[Trigger] = []
        self.updated: list[tuple[str, dict[str, Any], dict[str, Any]]] = []
        self.grants: dict[str, StandingGrant] = {}
        self.moved: list[tuple[str, str, str, str]] = []
        self.notices: list[tuple[str, str | None, str]] = []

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

    async def current_grant(self, trigger_id: str) -> StandingGrant | None:
        return self.grants.get(trigger_id)

    async def move_builtin(
        self,
        trigger_id: str,
        from_definition_id: str,
        to_definition_id: str,
        approval_id: str,
        by: dict[str, Any],
    ) -> Trigger | None:
        self.moved.append((trigger_id, from_definition_id, to_definition_id, approval_id))
        return next(t for t in self.existing if t.id == trigger_id)

    async def set_notice(self, trigger_id: str, notice: str | None, definition_id: str) -> None:
        self.notices.append((trigger_id, notice, definition_id))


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
            # A version the build writes names the flow it was written for.
            own = [
                _Version(v.version_id, flow.name if v.builtin else None, v.commit) for v in writes
            ]
            history.by_name[flow.name] = own + history.versions(flow.name)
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
    made, timelapse = triggers.inserted
    assert timelapse.name == PRINT_TIMELAPSE
    assert timelapse.event is not None and timelapse.event.kind == "print.video.produced"
    assert timelapse.created_by == {"kind": "builtin", "name": PRINT_TIMELAPSE}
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
    # Only print-timelapse, which this history has no version of, gets a new trigger.
    assert [t.name for t in triggers.inserted] == [PRINT_TIMELAPSE]


#: The scripts at the test versions' commits: what each version calls.
SCRIPTS = {"c1": 'tool("get_printer", {})', "c2": 'tool("get_printer", {})\nqueue_print({})'}


def _approved(
    trigger_id: str, rules: list[dict[str, Any]], expires_in: timedelta = timedelta(days=1)
) -> StandingGrant:
    now = datetime.now(UTC)
    return StandingGrant.model_validate(
        {
            "id": "g-" + trigger_id,
            "trigger_id": trigger_id,
            "status": "approved",
            "spec": {"expires_at": now + expires_in, "rules": rules},
            "requested_by": {"kind": "browser"},
            "expires_at": now + expires_in,
            "created_at": now,
            "approval_id": "a-" + trigger_id,
        }
    )


async def test_an_upgrade_keeps_the_builds_approved_grant(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """#10619: a trigger whose grant a person approved moves by `move_builtin`, which keeps
    the grant, never by an edit, which would ask for it again."""
    history = _History([_Version("v1", PRINT_VIDEO, "c1")])
    _patch_ensure(monkeypatch, history, [_Version("v2", PRINT_VIDEO, "c2")])
    builds = {"kind": "builtin", "name": PRINT_VIDEO}
    triggers = _Triggers(marked=True, existing=[_trigger("t-build", "v1", builds)])
    triggers.grants["t-build"] = _approved(
        "t-build", [{"fn": "tool", "tool": "get_printer"}, {"fn": "queue_print"}]
    )
    await ensure_camera_flows(_definitions(history), cast(TriggerStore, triggers))
    assert triggers.moved == [("t-build", "v1", "v2", "a-t-build")]
    assert triggers.updated == []
    assert triggers.notices == []


async def test_an_upgrade_that_needs_more_leaves_the_trigger_with_a_notice(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """#10619: a new call the approved grant does not admit keeps the trigger on its version
    and its grant approved; the notice tells a person a newer version waits."""
    history = _History([_Version("v1", PRINT_VIDEO, "c1")])
    _patch_ensure(monkeypatch, history, [_Version("v2", PRINT_VIDEO, "c2")])
    builds = {"kind": "builtin", "name": PRINT_VIDEO}
    triggers = _Triggers(marked=True, existing=[_trigger("t-build", "v1", builds)])
    triggers.grants["t-build"] = _approved("t-build", [{"fn": "tool", "tool": "get_printer"}])
    await ensure_camera_flows(_definitions(history), cast(TriggerStore, triggers))
    assert triggers.moved == []
    assert triggers.updated == []
    assert triggers.notices == [("t-build", NEWER_NOTICE, "v1")]


async def test_an_upgrade_past_an_expired_grant_moves_by_an_edit(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """#10619 review: an approved grant no longer in force admits nothing, so it holds no
    trigger back; the trigger moves by an edit, which returns the grant to requested."""
    history = _History([_Version("v1", PRINT_VIDEO, "c1")])
    _patch_ensure(monkeypatch, history, [_Version("v2", PRINT_VIDEO, "c2")])
    builds = {"kind": "builtin", "name": PRINT_VIDEO}
    triggers = _Triggers(marked=True, existing=[_trigger("t-build", "v1", builds)])
    triggers.grants["t-build"] = _approved(
        "t-build",
        [{"fn": "tool", "tool": "get_printer"}, {"fn": "queue_print"}],
        expires_in=-timedelta(hours=1),
    )
    await ensure_camera_flows(_definitions(history), cast(TriggerStore, triggers))
    assert triggers.moved == []
    assert triggers.updated == [("t-build", {"definition_id": "v2"}, builds)]
    assert triggers.notices == []


async def test_an_approval_moves_the_camera_trigger_left_behind() -> None:
    """#10619 review: once a person approves a grant that admits the new calls, the build's
    trigger moves then, keeping the grant, not only at the API's next start."""
    history = _History([_Version("v2", PRINT_VIDEO, "c2"), _Version("v1", PRINT_VIDEO, "c1")])
    builds = {"kind": "builtin", "name": PRINT_VIDEO}
    left = _trigger("t-build", "v1", builds)
    triggers = _Triggers(marked=True, existing=[left])
    triggers.grants["t-build"] = _approved(
        "t-build", [{"fn": "tool", "tool": "get_printer"}, {"fn": "queue_print"}]
    )
    await move_camera_after_approval(_definitions(history), cast(TriggerStore, triggers), left)
    assert triggers.moved == [("t-build", "v1", "v2", "a-t-build")]
    other = left.model_copy(update={"name": "order-fulfilment"})
    triggers.moved.clear()
    await move_camera_after_approval(_definitions(history), cast(TriggerStore, triggers), other)
    assert triggers.moved == []


async def test_an_approval_too_narrow_for_the_new_calls_leaves_the_trigger_behind() -> None:
    """#10664: an approved grant that still does not admit the new script's calls moves
    nothing; the trigger keeps its version and its notice."""
    history = _History([_Version("v2", PRINT_VIDEO, "c2"), _Version("v1", PRINT_VIDEO, "c1")])
    builds = {"kind": "builtin", "name": PRINT_VIDEO}
    left = _trigger("t-build", "v1", builds)
    triggers = _Triggers(marked=True, existing=[left])
    triggers.grants["t-build"] = _approved("t-build", [{"fn": "tool", "tool": "get_printer"}])
    await move_camera_after_approval(_definitions(history), cast(TriggerStore, triggers), left)
    assert triggers.moved == []
    assert triggers.updated == []
    assert triggers.notices == [("t-build", NEWER_NOTICE, "v1")]


async def test_an_upgrade_leaves_a_build_trigger_a_person_pinned_to_their_version(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """#10664: a person who pinned the build's trigger to a version they wrote chose it; an
    upgrade keeps it there, and its approved grant, with the notice, as the other built-in
    flows' moves do (`flows/builtin.py` `move_builtin_triggers`)."""
    history = _History([_Version("v-mine", None, "c1"), _Version("v1", PRINT_VIDEO, "c1")])
    _patch_ensure(monkeypatch, history, [_Version("v2", PRINT_VIDEO, "c2")])
    builds = {"kind": "builtin", "name": PRINT_VIDEO}
    triggers = _Triggers(marked=True, existing=[_trigger("t-build", "v-mine", builds)])
    triggers.grants["t-build"] = _approved(
        "t-build", [{"fn": "tool", "tool": "get_printer"}, {"fn": "queue_print"}]
    )
    await ensure_camera_flows(_definitions(history), cast(TriggerStore, triggers))
    assert triggers.moved == []
    assert triggers.updated == []
    assert triggers.notices == [("t-build", NEWER_NOTICE, "v-mine")]


@pytest.mark.parametrize("grant", ["none", "expired", "in_force"])
async def test_an_upgrade_leaves_a_pinned_build_trigger_whatever_its_grant(
    monkeypatch: pytest.MonkeyPatch, grant: str
) -> None:
    """#10678, #10708: a build trigger a person pinned to their own version stays there
    with the notice, with no grant, an approved grant past its expiry, or an approved grant
    in force that admits the new version's calls; no edit moves it."""
    history = _History([_Version("v-mine", None, "c1"), _Version("v1", PRINT_VIDEO, "c1")])
    _patch_ensure(monkeypatch, history, [_Version("v2", PRINT_VIDEO, "c2")])
    builds = {"kind": "builtin", "name": PRINT_VIDEO}
    triggers = _Triggers(marked=True, existing=[_trigger("t-build", "v-mine", builds)])
    if grant == "expired":
        triggers.grants["t-build"] = _approved(
            "t-build", [{"fn": "tool", "tool": "get_printer"}], expires_in=-timedelta(hours=1)
        )
    elif grant == "in_force":
        triggers.grants["t-build"] = _approved(
            "t-build", [{"fn": "tool", "tool": "get_printer"}, {"fn": "queue_print"}]
        )
    await ensure_camera_flows(_definitions(history), cast(TriggerStore, triggers))
    assert triggers.moved == []
    assert triggers.updated == []
    assert triggers.notices == [("t-build", NEWER_NOTICE, "v-mine")]


@pytest.mark.parametrize("camera_flows", [True, False])
async def test_an_approval_moves_camera_triggers_only_while_the_camera_flows_are_on(
    monkeypatch: pytest.MonkeyPatch, camera_flows: bool
) -> None:
    moved: list[str] = []

    async def builtin(definitions: Any, store: Any, trigger: Trigger, flows: Any) -> None:
        moved.append("builtin")

    async def camera(definitions: Any, store: Any, trigger: Trigger) -> None:
        moved.append("camera")

    monkeypatch.setattr(flow_triggers_api, "move_after_approval", builtin)
    monkeypatch.setattr(flow_triggers_api, "move_camera_after_approval", camera)
    triggers = SimpleNamespace(
        flows=SimpleNamespace(definitions=None), store=None, camera_flows=camera_flows
    )
    trigger = _trigger("t-build", "v1", {"kind": "builtin", "name": PRINT_VIDEO})
    await flow_triggers_api._moved_after_approval(cast(Any, triggers), trigger)
    assert moved == (["builtin", "camera"] if camera_flows else ["builtin"])


async def test_an_edited_flow_moves_no_trigger(monkeypatch: pytest.MonkeyPatch) -> None:
    """A person's version is newest: the build's trigger stays on the version it runs."""
    history = _History([_Version("v2", None), _Version("v1", PRINT_VIDEO)])
    _patch_ensure(monkeypatch, history, None)
    triggers = _Triggers(
        [_trigger("t-build", "v1", {"kind": "builtin", "name": PRINT_VIDEO})], marked=True
    )
    await ensure_camera_flows(_definitions(history), cast(TriggerStore, triggers))
    assert triggers.updated == []


def test_the_camera_flows_are_print_video_and_print_timelapse() -> None:
    assert [flow.name for flow in camera_flows()] == [PRINT_VIDEO, PRINT_TIMELAPSE]


def test_a_builds_trigger_runs_as_the_browser() -> None:
    assert runs_as({"kind": "builtin", "name": PRINT_VIDEO}) == {"kind": "browser"}
