"""A flow's `agent(...)` and `ask_session(...)` (#1057, plan 2026-10-09-durable-phase-6-flows.md
§6g): a durable session started or sent to with the agent's `sessions_start` and
`sessions_send` tools, and its turn waited for with `flow_session_turn`, all on
`agent-tools`. Here stand-ins registered under the agent's names on a test queue."""

import asyncio
import contextlib
import json
import uuid
from collections.abc import AsyncIterator
from typing import Any

import pytest
from temporalio import activity
from temporalio.exceptions import ApplicationError
from temporalio.worker import Worker

from scadbuddy.flows.history import outward_since
from tests.flows.fake_api import Outward
from tests.flows.flows_support import script

pytestmark = [pytest.mark.requires_temporal, pytest.mark.requires_postgres]

DURABLE = "11111111-1111-4111-8111-111111111111"
OTHERS = "22222222-2222-4222-8222-222222222222"


def _envelope(tool: str, content: dict[str, Any]) -> str:
    """A tool's text as the agent returns it (`agent/src/safety/untrusted.ts`)."""
    return json.dumps(
        {"untrusted_data": {"tool": tool, "source": "transcript", "content": content}}
    )


class Sessions:
    """The agent's side: the calls it got, and the turn each session answers with."""

    def __init__(self) -> None:
        self.calls: list[tuple[str, str, dict[str, Any]]] = []
        self.answer = "plain words"
        self.outward_calls = 0
        self.fail_turn: str | None = None
        #: Set: each turn runs (heartbeating) until it is set; None: answers at once.
        self.hold: asyncio.Event | None = None

    def _record(self, name: str, args: dict[str, Any]) -> None:
        self.calls.append((name, activity.info().activity_id, args))

    def all(self) -> list[Any]:
        @activity.defn(name="sessions_start")
        async def sessions_start(args: dict[str, Any]) -> str:
            self._record("sessions_start", args)
            return _envelope(
                "sessions_start",
                {"session": {"id": DURABLE}, "turn_id": "t1", "after_seq": 0},
            )

        @activity.defn(name="sessions_send")
        async def sessions_send(args: dict[str, Any]) -> str:
            self._record("sessions_send", args)
            return _envelope(
                "sessions_send", {"session": {"id": args["session_id"]}, "turn_id": "t2"}
            )

        @activity.defn(name="flow_session_check")
        async def flow_session_check(args: dict[str, Any]) -> dict[str, Any]:
            self._record("flow_session_check", args)
            if args["session_id"] != DURABLE:
                raise ApplicationError(
                    f"no session {args['session_id']} of the person who started this run",
                    type="SessionRefused",
                    non_retryable=True,
                )
            return {"session_id": DURABLE}

        @activity.defn(name="flow_session_turn")
        async def flow_session_turn(args: dict[str, Any]) -> dict[str, Any]:
            self._record("flow_session_turn", args)
            while self.hold is not None and not self.hold.is_set():
                activity.heartbeat()
                with contextlib.suppress(TimeoutError):
                    await asyncio.wait_for(self.hold.wait(), 0.2)
            if self.fail_turn is not None:
                raise ApplicationError(self.fail_turn, type="TurnFailed", non_retryable=True)
            return {
                "session_id": args["session_id"],
                "turn_id": args["turn_id"],
                "text": self.answer,
                "outward_calls": self.outward_calls,
            }

        return [sessions_start, sessions_send, flow_session_check, flow_session_turn]


@pytest.fixture
async def sessions(outward: Outward) -> AsyncIterator[tuple[Sessions, str]]:
    served = Sessions()
    queue = f"agent-tools-{uuid.uuid4().hex[:8]}"
    async with Worker(outward.client, task_queue=queue, activities=served.all()):
        yield served, queue


async def test_agent_starts_a_durable_session_and_answers_with_its_turn(
    outward: Outward, sessions: tuple[Sessions, str]
) -> None:
    served, queue = sessions
    run_id = await outward.run(
        script("return await agent('Size the door', ['authoring'], None)"), tools_queue=queue
    )
    run = await outward.finished(run_id)
    assert run.result == "result: 'plain words'"
    [step] = run.steps
    assert (step.fn, step.outward, step.status, step.session_id) == (
        "agent",
        False,
        "succeeded",
        DURABLE,
    )
    [(start, start_id, start_args), (wait, wait_id, wait_args)] = served.calls
    assert (start, start_id) == ("sessions_start", f"tool-{step.call_id}")
    assert "mode" not in start_args
    assert start_args["prompt"].startswith("Size the door")
    assert "authoring" in start_args["prompt"]
    assert (wait, wait_id, wait_args) == (
        "flow_session_turn",
        f"turn-agent-{step.call_id}",
        {"session_id": DURABLE, "turn_id": "t1"},
    )


async def test_agent_returns_the_answer_its_schema_asks_for(
    outward: Outward, sessions: tuple[Sessions, str]
) -> None:
    served, queue = sessions
    served.answer = '```json\n{"width": 40}\n```'
    schema = {"type": "object", "properties": {"width": {"type": "number"}}, "required": ["width"]}
    run_id = await outward.run(
        script(f"answer = await agent('Size the door', [], {schema!r})", "return answer['width']"),
        tools_queue=queue,
    )
    run = await outward.finished(run_id)
    assert run.result == "result: 40"
    prompt = served.calls[0][2]["prompt"]
    assert json.dumps(schema) in prompt


async def test_an_answer_that_misses_its_schema_is_a_script_error(
    outward: Outward, sessions: tuple[Sessions, str]
) -> None:
    served, queue = sessions
    served.answer = '{"height": 40}'
    schema = {"type": "object", "required": ["width"]}
    run_id = await outward.run(
        script(
            "try:",
            f"    await agent('Size the door', [], {schema!r})",
            "except Exception as e:",
            "    return str(e)",
        ),
        tools_queue=queue,
    )
    run = await outward.finished(run_id)
    assert "'width' is a required property" in (run.result or "")
    assert [(s.fn, s.status) for s in run.steps] == [("agent", "failed")]


async def test_ask_session_sends_to_a_durable_session_and_waits_for_its_turn(
    outward: Outward, sessions: tuple[Sessions, str]
) -> None:
    served, queue = sessions
    run_id = await outward.run(
        script(f"return await ask_session({DURABLE!r}, 'And the window?')"), tools_queue=queue
    )
    run = await outward.finished(run_id)
    assert run.result == "result: 'plain words'"
    [step] = run.steps
    assert (step.fn, step.session_id) == ("ask_session", DURABLE)
    assert [(name, args) for name, _, args in served.calls] == [
        ("flow_session_check", {"session_id": DURABLE}),
        ("sessions_send", {"session_id": DURABLE, "text": "And the window?"}),
        ("flow_session_turn", {"session_id": DURABLE, "turn_id": "t2"}),
    ]


async def test_ask_session_passes_on_a_refused_session_check_and_sends_nothing(
    outward: Outward, sessions: tuple[Sessions, str]
) -> None:
    served, queue = sessions
    run_id = await outward.run(
        script(
            "try:",
            f"    await ask_session({OTHERS!r}, 'hi')",
            "except Exception as e:",
            "    return str(e)",
        ),
        tools_queue=queue,
    )
    run = await outward.finished(run_id)
    assert "of the person who started this run" in (run.result or "")
    assert [name for name, _, _ in served.calls] == ["flow_session_check"]


async def test_a_turn_that_failed_is_a_script_error(
    outward: Outward, sessions: tuple[Sessions, str]
) -> None:
    served, queue = sessions
    served.fail_turn = "the turn was interrupted"
    run_id = await outward.run(
        script(
            "try:",
            "    await agent('go', [], None)",
            "except Exception as e:",
            "    return str(e)",
        ),
        tools_queue=queue,
    )
    run = await outward.finished(run_id)
    assert "the turn was interrupted" in (run.result or "")


@pytest.mark.parametrize("outward_calls", [0, 2])
async def test_a_reset_preview_counts_a_turn_that_made_an_outward_call(
    outward: Outward, sessions: tuple[Sessions, str], outward_calls: int
) -> None:
    served, queue = sessions
    served.outward_calls = outward_calls
    run_id = await outward.run(script("return await agent('go', [], None)"), tools_queue=queue)
    run = await outward.finished(run_id)
    [step] = run.steps
    history = await outward.client.get_workflow_handle(run.workflow_id).fetch_history()
    started = next(
        e.event_id
        for e in history.events
        if e.activity_task_scheduled_event_attributes.activity_id == f"tool-{step.call_id}"
    )
    point = max(
        e.event_id
        for e in history.events
        if e.HasField("workflow_task_completed_event_attributes") and e.event_id < started
    )
    preview = await outward_since(outward.client, run, point)
    expected = [("agent", step.call_id)] if outward_calls else []
    assert [(c.fn, c.call_id) for c in preview.calls] == expected


async def test_a_schema_ref_that_cannot_be_resolved_is_a_script_error(
    outward: Outward, sessions: tuple[Sessions, str]
) -> None:
    """A remote `$ref` is refused before the session starts (#9049); a local one to a
    missing entry passes `check_schema` and fails only when the answer is checked."""
    served, queue = sessions
    served.answer = '{"width": 40}'
    schema = {"$ref": "#/$defs/missing"}
    run_id = await outward.run(
        script(
            "try:",
            f"    await agent('Size the door', [], {schema!r})",
            "except Exception as e:",
            "    return str(e)",
        ),
        tools_queue=queue,
    )
    run = await outward.finished(run_id)
    assert "result_schema has a $ref that cannot be resolved" in (run.result or "")
    assert [(s.fn, s.status) for s in run.steps] == [("agent", "failed")]


async def test_a_result_schema_with_a_pattern_is_refused_before_the_session_starts(
    outward: Outward, sessions: tuple[Sessions, str]
) -> None:
    """#9049: a pattern ran on the answer with no deadline. The call is refused for the
    keyword, whatever the pattern, before the metaschema check, and no session starts."""
    served, queue = sessions
    schema = {"type": "object", "properties": {"w": {"type": "string", "pattern": "(a+)+$"}}}
    run_id = await outward.run(
        script(
            "try:",
            f"    await agent('Size the door', [], {schema!r})",
            "except Exception as e:",
            "    return str(e)",
        ),
        tools_queue=queue,
    )
    run = await outward.finished(run_id)
    assert "result_schema cannot use pattern" in (run.result or "")
    assert run.steps == []
    assert served.calls == []


async def test_a_remote_schema_ref_is_refused_before_the_session_starts(
    outward: Outward, sessions: tuple[Sessions, str]
) -> None:
    """#9049: only a local `$ref` is allowed. A remote one is refused before any step or
    session starts, so jsonschema never fetches it."""
    served, queue = sessions
    schema = {"$ref": "https://example.invalid/door.json"}
    run_id = await outward.run(
        script(
            "try:",
            f"    await agent('Size the door', [], {schema!r})",
            "except Exception as e:",
            "    return str(e)",
        ),
        tools_queue=queue,
    )
    run = await outward.finished(run_id)
    assert "result_schema cannot use a $ref other than #" in (run.result or "")
    assert run.steps == []
    assert served.calls == []


IMAGE = {"name": "b" * 64 + ".png", "mediaType": "image/png", "bytes": 68}


@pytest.mark.parametrize(
    ("start", "send"),
    [
        # #2636: `images` is optional on `agent` and `ask_session` themselves.
        (
            "agent('What is this?', [], None, images=[img])",
            f"ask_session({DURABLE!r}, 'And now?', [img, img])",
        ),
        # The deprecated names scripts registered before #2636 call.
        (
            "agent_with_images('What is this?', [], None, [img])",
            f"ask_session_with_images({DURABLE!r}, 'And now?', [img, img])",
        ),
    ],
)
async def test_agent_and_ask_session_hand_on_images_as_flow_image_references(
    outward: Outward, sessions: tuple[Sessions, str], start: str, send: str
) -> None:
    """#2477: the receiving session gets the run's images by reference, never their bytes."""
    served, queue = sessions
    run_id = await outward.run(
        script(
            f"img = Image(name={IMAGE['name']!r}, mediaType='image/png', bytes=68)",
            f"a = await {start}",
            f"b = await {send}",
            "return [a, b]",
        ),
        tools_queue=queue,
    )
    run = await outward.finished(run_id)
    assert run.result == "result: ['plain words', 'plain words']"
    assert [s.fn for s in run.steps] == ["agent", "ask_session"]
    sent = {name: args for name, _, args in served.calls if name.startswith("sessions_")}
    ref = {"kind": "flow_image", "name": IMAGE["name"]}
    assert sent["sessions_start"]["images"] == [ref]
    assert sent["sessions_start"]["prompt"].startswith("What is this?")
    assert sent["sessions_send"] == {
        "session_id": DURABLE,
        "text": "And now?",
        "images": [ref, ref],
    }


async def test_an_image_that_is_no_pointer_is_a_script_error_and_starts_nothing(
    outward: Outward, sessions: tuple[Sessions, str]
) -> None:
    served, queue = sessions
    run_id = await outward.run(
        script(
            "try:",
            "    img = Image(name='../../etc/passwd', mediaType='image/png', bytes=68)",
            "    await agent('x', [], None, [img])",
            "except Exception as e:",
            "    return 'refused'",
        ),
        tools_queue=queue,
    )
    run = await outward.finished(run_id)
    assert run.result == "result: 'refused'"
    assert served.calls == []


async def test_agent_hands_its_browser_options_to_sessions_start(
    outward: Outward, sessions: tuple[Sessions, str]
) -> None:
    """#7027: `browser` goes into the start body as given; the API checks its bounds."""
    served, queue = sessions
    run_id = await outward.run(
        script("return await agent('x', [], None, browser={'user_agent': 'UA'})"),
        tools_queue=queue,
    )
    run = await outward.finished(run_id)
    assert run.result == "result: 'plain words'"
    sent = {name: args for name, _, args in served.calls if name == "sessions_start"}
    assert sent["sessions_start"]["browser"] == {"user_agent": "UA"}


async def test_agent_without_browser_sends_the_old_start_body(
    outward: Outward, sessions: tuple[Sessions, str]
) -> None:
    served, queue = sessions
    run_id = await outward.run(script("return await agent('x', [], None)"), tools_queue=queue)
    await outward.finished(run_id)
    sent = {name: args for name, _, args in served.calls if name == "sessions_start"}
    assert "browser" not in sent["sessions_start"]
