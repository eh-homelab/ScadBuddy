"""The built-in order flow's `send_refusal` (#5660, review of #5919) in the sandbox a flow
script really runs in: Monty, not CPython. A string method Monty lacks fails here, not in a
customer's run."""

from __future__ import annotations

import ast
from typing import Any, cast

import pydantic_monty
import pytest

from scadbuddy.flows.typecheck import MAX_SCRIPT_BYTES, check_script
from scadbuddy.orders.builtin_flow import SCRIPT
from scadbuddy.printers import plate_clear_flow


def _send_refusal_source() -> str:
    """The script's `send_refusal` function, as the script defines it."""
    tree = ast.parse(SCRIPT)
    for node in tree.body:
        if isinstance(node, ast.FunctionDef) and node.name == "send_refusal":
            return ast.get_source_segment(SCRIPT, node) or ""
    raise AssertionError("SCRIPT defines no send_refusal")


def _in_monty(code: str) -> Any:
    """`code`'s last expression, run in Monty's sandbox. The flows harness runs a script the
    same way: `temporal_agent_harness.harness.code_mode.monty_stepper` `ScriptRun` checks a
    session out of a `pydantic_monty.Monty` pool (`_Pool`) and runs the script with
    `MontySession.feed_start`; `feed_run` is the same session's run-to-the-end entry point."""
    with pydantic_monty.Monty() as pool, pool.checkout() as session:
        return session.feed_run(code)


def test_send_refusal_runs_in_the_real_sandbox() -> None:
    """Review of #5919: the script runs in Monty, not CPython, so `send_refusal`'s string
    methods are checked there: one missing fails here, not in a customer's run. Each text
    is a failure as the script sees it: the harness's
    `temporal_agent_harness.harness.code_mode.driver` `_script_outcome` hands a failed host
    call over as `Exception("<type>: <text>")`."""
    cases = {
        "ToolFailedError: already_notified: told": "already_notified: told",
        "ToolFailedError: record the message to order o1's customer failed (HTTP 409): told": (
            "record the message to order o1's customer failed (HTTP 409): told"
        ),
        "ToolFailedError: order_notify_customer_send was not run: no worker": (
            "order_notify_customer_send was not run: no worker"
        ),
        "ToolApprovalDenied: timed out": "the send was not approved: timed out",
        "ToolFailedError: order_notify_customer_send needs an approval, and none is recorded "
        "for this call": (
            "order_notify_customer_send needs an approval, and none is recorded for this call"
        ),
        "ToolFailedError: order_notify_customer_send may have run: no heartbeat": None,
        "ToolFailedError: record the message failed (HTTP 503)": None,
        "TimeoutError: no answer": None,
    }
    code = (
        _send_refusal_source()
        + "\nout = []\nfor text in "
        + repr(list(cases))
        + ":\n    out.append(send_refusal(Exception(text)))\nout\n"
    )
    assert _in_monty(code) == list(cases.values())


async def test_the_plate_clear_flow_checks_in_the_sandbox() -> None:
    """The built-in `plate-clear` script type-checks, as written and as stored, within the cap."""
    assert await check_script(plate_clear_flow.SOURCE, plate_clear_flow.INPUTS_SCHEMA) == []
    assert (
        await check_script(plate_clear_flow.SCRIPT, plate_clear_flow.INPUTS_SCHEMA, stored=True)
        == []
    )
    assert len(plate_clear_flow.SCRIPT.encode()) <= MAX_SCRIPT_BYTES


async def _plate_clear_in_monty(
    prompt_result: Any, tool_error: Exception | None = None
) -> tuple[Any, list[tuple[str, Any]]]:
    """The stored `plate-clear` script run in Monty with async host functions that record
    their calls. `prompt_result` is returned by `prompt`, or raised when it is an exception;
    `tool_error`, when given, is raised by `tool`."""
    calls: list[tuple[str, Any]] = []
    event = {
        "kind": "print.blocked",
        "block_id": "r:1",
        "run_id": "r",
        "printer": "p1",
        "printer_name": "H2C",
        "reason": "plate_clear",
        "detail": "The plate may hold the last print.",
        "waiting": 3,
    }

    async def trigger() -> dict[str, Any]:
        return event

    async def prompt(*args: Any, **kwargs: Any) -> Any:
        calls.append(("prompt", kwargs))
        if isinstance(prompt_result, Exception):
            raise prompt_result
        return prompt_result

    async def tool(name: str, args: dict[str, Any]) -> str:
        calls.append((name, args))
        if tool_error is not None:
            raise tool_error
        return "{}"

    async with pydantic_monty.AsyncMonty() as pool, pool.checkout() as session:
        result = await session.feed_run(
            plate_clear_flow.SCRIPT,
            external_lookup=cast(Any, {"trigger": trigger, "prompt": prompt, "tool": tool}),
        )
    return result, calls


async def test_the_plate_clear_script_confirms_its_block_in_the_real_sandbox() -> None:
    result, calls = await _plate_clear_in_monty({"cleared": True})
    assert result == {"outcome": "confirmed"}
    assert calls[0][1]["context"][-1] == {
        "text": "The plate may hold the last print. Prints waiting to start: 3."
    }
    assert calls[1:] == [("confirm_plate_clear", {"run_id": "r", "block_id": "r:1"})]


async def test_the_plate_clear_script_ends_quietly_when_the_block_ended_in_the_sandbox() -> None:
    result, calls = await _plate_clear_in_monty(Exception("BlockEnded: the block has ended"))
    assert result == {"outcome": "ended"}
    assert [name for name, _ in calls] == ["prompt"]


async def test_the_plate_clear_script_ends_quietly_when_the_confirm_finds_the_block_ended() -> None:
    """M1: the block ended just as the person answered, so the confirm is refused 409
    `block_ended` (`agent/src/tools/print.ts` writes the code); the run ends `ended`."""
    refused = Exception(
        "confirm_plate_clear was not run: confirm the plate is clear for print run r failed"
        " (HTTP 409, block_ended): that wait has ended, so nothing was sent"
    )
    result, calls = await _plate_clear_in_monty({"cleared": True}, refused)
    assert result == {"outcome": "ended"}
    assert [name for name, _ in calls] == ["prompt", "confirm_plate_clear"]


async def test_the_plate_clear_script_fails_on_any_other_confirm_refusal() -> None:
    refused = Exception("confirm the plate is clear for print run r failed (HTTP 409): printing")
    with pytest.raises(Exception, match="printing"):
        await _plate_clear_in_monty({"cleared": True}, refused)
