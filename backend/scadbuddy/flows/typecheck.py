"""A flow script's check, at registration and again before each run (spec 2026-10-01
§7.2, plan 2026-10-09-durable-phase-6-flows.md Task B2): its size, the harness's Code
Mode type check against today's host functions, and the literal ranges the type check
cannot see."""

from __future__ import annotations

import ast
import asyncio
import logging
import re
import time
from typing import Any, Literal

import pydantic_monty
from pydantic import BaseModel
from temporal_agent_harness.harness import agent

from scadbuddy.core.input_schema import (
    PatternsTimedOutError,
    UnstartedBudget,
    flow_inputs_problems,
    patterns_deadline,
)
from scadbuddy.flows.inputs import INPUTS_FILE
from scadbuddy.tasks.schema import prompt_schema_problems
from scadbuddy.workflows.flow_tools import MIN_WAIT_S, run_flow_tool

log = logging.getLogger(__name__)

MAX_SCRIPT_BYTES = 65_536
#: The host functions that wait for a person, and the position of their `timeout_s`.
_WAITS = {"wait_for_human": 1, "prompt": 5}
_LINE = re.compile(r"-->\s*main\.py:(\d+):\d+")
#: How many times a check runs when the checker's worker dies (#6123).
CHECK_ATTEMPTS = 3


class CheckerUnavailableError(Exception):
    """The checker's worker died on every attempt: nothing is known about the script, so
    a route answers 503 and a trigger's fire is tried again, never "does not type-check"
    (#6123)."""


class ScriptProblem(BaseModel):
    """One thing wrong with a script; `line` is 1-based, None for the whole script."""

    line: int | None = None
    message: str
    #: The file it is in: the script, or its inputs schema (#2483).
    file: Literal["flow.py", "inputs.json"] = "flow.py"


async def check_script(
    script: str, inputs_schema: dict[str, Any] | None = None, *, stored: bool = False
) -> list[ScriptProblem]:
    """Every problem with `script` and, when the flow declares inputs, with its inputs
    schema (#2483), against which `inputs()` is typed; empty when it may run. ``stored``
    for a registered version starting: see :func:`flow_inputs_problems`. Raises
    :class:`CheckerUnavailableError` when the checker never answered."""
    # Off the event loop: its patterns may take PATTERNS_BUDGET_S, and every other request
    # would wait that long behind them (#3417).
    found, budget = await asyncio.to_thread(_inputs_problems, script, inputs_schema, stored)
    if found:
        return found
    report = await _type_check(run_flow_tool(inputs_schema=inputs_schema), script)
    if report is not None:
        return _problems(report)
    return await asyncio.to_thread(_literal_ranges, script, stored=stored, budget=budget)


def _inputs_problems(
    script: str, inputs_schema: dict[str, Any] | None, stored: bool
) -> tuple[list[ScriptProblem], UnstartedBudget]:
    """The inputs schema's problems or the script's size, and what is left of the pattern
    budget for `_literal_ranges`: every pattern in the inputs schema and in each literal
    `prompt` schema runs within one `PATTERNS_BUDGET_S` (#9711). It starts at the first
    pattern and does not run during the type check between the two passes."""
    token = patterns_deadline.set(UnstartedBudget())
    try:
        found = [] if inputs_schema is None else flow_inputs_problems(inputs_schema, stored=stored)
        if found:
            found_problems = [ScriptProblem(message=m, file=INPUTS_FILE) for m in found]
            return found_problems, UnstartedBudget()
        if len(script.encode()) > MAX_SCRIPT_BYTES:
            return [ScriptProblem(message="script is over 64 KiB")], UnstartedBudget()
        deadline = patterns_deadline.get()
        if isinstance(deadline, float):
            return [], UnstartedBudget(deadline - time.monotonic())
        return [], UnstartedBudget()
    finally:
        patterns_deadline.reset(token)


async def _type_check(tool: Any, script: str) -> str | None:
    """The checker's report, tried again when its worker dies (#6123). The harness checks
    in a Monty worker whose watchdog kills it about 1.05 s into the check (its 0.05 s run
    limit plus Monty's 1 s grace); a new worker's first check can take that long on a
    pod short of CPU. A killed worker says nothing about the script, and the pool starts
    another."""
    for attempt in range(1, CHECK_ATTEMPTS + 1):
        try:
            report: str | None = await agent.code_mode_type_check(tool, script)
            return report
        except pydantic_monty.MontyCrashedError as err:
            log.warning(
                "the flow type checker crashed (attempt %d of %d): %s",
                attempt,
                CHECK_ATTEMPTS,
                err,
            )
    raise CheckerUnavailableError


def _problems(report: str) -> list[ScriptProblem]:
    """The checker's report, one problem per diagnostic, each at its first line."""
    head = report.split(":", 1)[0]
    chunks = re.split(r"\n(?=error\[)", report)
    problems: list[ScriptProblem] = []
    for chunk in chunks:
        match = _LINE.search(chunk)
        text = chunk if chunk.startswith(head) else f"{head}: {chunk}"
        problems.append(ScriptProblem(line=int(match.group(1)) if match else None, message=text))
    return problems


def _literal_ranges(
    script: str, *, stored: bool = False, budget: UnstartedBudget | None = None
) -> list[ScriptProblem]:
    """A `wait_for_human` or `prompt` whose `timeout_s` is a literal that is too short, and,
    unless ``stored``, a `prompt` whose literal schema `prompt()` refuses
    (`prompt_schema_problems`, #8524). A computed schema, and a literal one in a registered
    version starting, is checked when the call runs, so a run that never reaches the call
    still starts (as :func:`schema_problems` is lenient with ``stored``). The literal
    schemas' patterns run within ``budget``, from the first of them; a whole
    `PATTERNS_BUDGET_S` when it is None."""
    try:
        tree = ast.parse(script)
    except SyntaxError:  # the type check reports syntax; this only reads literals
        return []
    token = patterns_deadline.set(budget or UnstartedBudget())
    try:
        return _ranges(tree, stored=stored)
    finally:
        patterns_deadline.reset(token)


def _ranges(tree: ast.Module, *, stored: bool) -> list[ScriptProblem]:
    problems: list[ScriptProblem] = []
    for node in ast.walk(tree):
        if not (
            isinstance(node, ast.Call)
            and isinstance(node.func, ast.Name)
            and node.func.id in _WAITS
        ):
            continue
        timeout = next((k.value for k in node.keywords if k.arg == "timeout_s"), None)
        if timeout is None and len(node.args) > _WAITS[node.func.id]:
            timeout = node.args[_WAITS[node.func.id]]
        if (
            isinstance(timeout, ast.Constant)
            and isinstance(timeout.value, int)
            and timeout.value < MIN_WAIT_S
        ):
            problems.append(
                ScriptProblem(
                    line=node.lineno,
                    message=f"{node.func.id}'s timeout_s must be at least {MIN_WAIT_S}"
                    f" seconds, not {timeout.value}",
                )
            )
        if not stored and node.func.id == "prompt" and (found := _literal_schema_problems(node)):
            problems.append(
                ScriptProblem(line=node.lineno, message="prompt's schema: " + "; ".join(found))
            )
    return problems


def _literal_schema_problems(node: ast.Call) -> list[str]:
    """What `prompt()` would refuse in this call's schema, when the schema is a literal."""
    schema = next((k.value for k in node.keywords if k.arg == "schema"), None)
    if schema is None and len(node.args) > 1:
        schema = node.args[1]
    if schema is None:
        return []
    try:
        value = ast.literal_eval(schema)
    except (ValueError, TypeError, SyntaxError, MemoryError, RecursionError):
        return []
    try:
        return prompt_schema_problems(value, retry_timeouts=True)
    except PatternsTimedOutError:  # left to the run, as a computed schema is
        return []
