"""A flow script's check at registration and before each run (#1057, plan
2026-10-09-durable-phase-6-flows.md Task B2)."""

import time
from typing import Any

import jsonschema
import pydantic_monty
import pytest
from temporal_agent_harness.harness import agent

from scadbuddy.core import input_schema
from scadbuddy.core.input_schema import PATTERNS_BUDGET_S, flow_inputs_problems, patterns_deadline
from scadbuddy.flows import typecheck
from scadbuddy.flows.typecheck import (
    CHECK_ATTEMPTS,
    MAX_SCRIPT_BYTES,
    CheckerUnavailableError,
    check_script,
)


def _script(*body: str) -> str:
    lines = ["import asyncio", "async def main():", *(f"    {b}" for b in body)]
    return "\n".join([*lines, "asyncio.run(main())"])


async def test_a_clean_script_has_no_problems() -> None:
    assert await check_script(_script("await sleep(1)")) == []


async def test_a_type_error_is_reported_by_line() -> None:
    problems = await check_script(_script("await sleep('x')"))
    assert problems and problems[0].line == 3


async def test_a_syntax_error_is_a_problem() -> None:
    problems = await check_script(_script("await sleep(1"))
    assert problems and "invalid-syntax" in problems[0].message


async def test_an_unknown_host_function_is_a_problem() -> None:
    assert await check_script(_script("await render('box')"))


async def test_wait_for_human_may_leave_out_its_timeout() -> None:
    """#2636: `timeout_s` has a default, now that the harness's stubs keep one."""
    assert await check_script(_script("await wait_for_human('swap spool?')")) == []


@pytest.mark.parametrize(
    "call",
    [
        "wait_for_human('swap spool', timeout_s=5)",
        "wait_for_human('swap spool', 5)",
        "prompt('q', {'type': 'object'}, timeout_s=5)",
        "prompt('q', {'type': 'object'}, None, None, None, 5)",
    ],
)
async def test_a_literal_wait_timeout_that_is_too_short(call: str) -> None:
    problems = await check_script(_script(f"await {call}"))
    assert [p.line for p in problems] == [3]
    fn = call.split("(")[0]
    assert problems[0].message == f"{fn}'s timeout_s must be at least 10 seconds, not 5"


@pytest.mark.parametrize("timeout", ["timeout_s=60", "timeout_s=200_000", "timeout_s=None"])
async def test_a_literal_wait_timeout_has_no_ceiling(timeout: str) -> None:
    assert await check_script(_script(f"await wait_for_human('swap spool', {timeout})")) == []
    schema = "{'type': 'object'}"
    assert await check_script(_script(f"await prompt('q', {schema}, {timeout})")) == []


@pytest.mark.parametrize(
    "call",
    [
        "prompt('q', {'type': 'object', 'properties': {'dry': {'type': 'boolean'}},"
        " 'required': ['dry']})",
        "prompt('q', schema={'type': 'object', 'properties': {'dry': {'type': 'boolean'}},"
        " 'required': ['dry']})",
    ],
)
async def test_a_literal_prompt_schema_is_checked_as_the_run_checks_it(call: str) -> None:
    """#8524: a schema `prompt()` refuses at run time is a problem at registration."""
    problems = await check_script(_script(f"await {call}"))
    assert [p.line for p in problems] == [3]
    assert "'dry', a boolean, which is never missing" in problems[0].message


async def test_a_stored_version_leaves_a_literal_prompt_schema_to_the_call() -> None:
    """#8524: a registered version still starts; a run that never reaches the prompt ends."""
    schema = "{'type': 'object', 'properties': {'dry': {'type': 'boolean'}}, 'required': ['dry']}"
    body = _script("if False:", f"    await prompt('q', {schema})")
    assert await check_script(body)
    assert await check_script(body, stored=True) == []


_PATTERNED = (
    "{'type': 'object', 'properties': {'code': {'type': 'string', 'pattern': '^a$',"
    " 'maxLength': 10, 'default': 'b'}}}"
)


async def test_a_literal_prompt_schema_whose_patterns_time_out_is_left_to_the_run(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """#9711: a spent pattern budget is no problem at registration; the run checks it."""
    body = _script(f"await prompt('q', {_PATTERNED})")
    problems = await check_script(body)
    assert [p.line for p in problems] == [3]
    assert problems[0].message.startswith("prompt's schema: ")
    monkeypatch.setattr(input_schema, "PATTERNS_BUDGET_S", 0)
    assert await check_script(body) == []


async def test_one_pattern_budget_covers_the_inputs_and_every_literal_prompt_schema(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """#9711: the inputs schema's patterns spend the budget the literal prompt schemas get;
    with a fresh one, the prompt's default would be refused here."""
    monkeypatch.setattr(input_schema, "PATTERNS_BUDGET_S", 0.05)

    def slow_patterns(*args: Any, **kwargs: Any) -> list[str]:
        found = flow_inputs_problems(*args, **kwargs)
        time.sleep(0.1)  # as if the inputs schema's patterns took that long
        return found

    monkeypatch.setattr(typecheck, "flow_inputs_problems", slow_patterns)
    inputs = {
        "type": "object",
        "properties": {
            "code": {"type": "string", "pattern": "^a$", "maxLength": 10, "default": "a"}
        },
    }
    assert await check_script(_script(f"await prompt('q', {_PATTERNED})"), inputs) == []
    assert patterns_deadline.get() is None


async def test_the_literal_ranges_wait_for_the_type_check(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A script that does not type-check has its literal prompt schemas left unchecked."""
    calls: list[str] = []
    monkeypatch.setattr(typecheck, "_literal_ranges", lambda script, **_: calls.append(script))
    problems = await check_script(_script(f"await prompt('q', {_PATTERNED})", "1 + 'a'"))
    assert problems
    assert calls == []


async def test_a_slow_metaschema_check_spends_none_of_the_pattern_budget(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """#9711: the budget starts at the first pattern, after the inputs schema's metaschema
    check, so a busy pod's slow check does not refuse a default that fits."""
    real = jsonschema.Draft202012Validator.check_schema

    def slow(schema: Any, *args: Any, **kwargs: Any) -> None:
        time.sleep(PATTERNS_BUDGET_S + 0.1)
        real(schema, *args, **kwargs)

    monkeypatch.setattr(jsonschema.Draft202012Validator, "check_schema", staticmethod(slow))
    inputs = {
        "type": "object",
        "properties": {
            "code": {"type": "string", "pattern": "^a$", "maxLength": 10, "default": "a"}
        },
    }
    assert await check_script(_script("await sleep(1)"), inputs) == []


async def test_a_computed_prompt_schema_is_left_to_the_run() -> None:
    body = _script(
        "fields = {'dry': {'type': 'boolean'}}",
        "await prompt('q', {'type': 'object', 'properties': fields, 'required': ['dry']})",
    )
    assert await check_script(body) == []


async def test_a_prompts_answer_is_a_dict() -> None:
    schema = "{'type': 'object', 'properties': {'email': {'type': 'string'}}}"
    body = _script(f"a = await prompt('q', {schema}, place='bench')", "return a['email']")
    assert await check_script(body) == []
    assert await check_script(_script("await prompt('q')"))


async def test_a_question_may_be_for_people_only() -> None:
    schema = "{'type': 'object'}"
    assert await check_script(_script("await wait_for_human('q', people_only=True)")) == []
    assert await check_script(_script(f"await prompt('q', {schema}, people_only=True)")) == []
    assert await check_script(_script("await wait_for_human('q', people_only='yes')"))


async def test_an_oversized_script() -> None:
    problems = await check_script("#" * (MAX_SCRIPT_BYTES + 1))
    assert [p.message for p in problems] == ["script is over 64 KiB"]


async def test_tool_still_answers_text_and_tool_result_its_images() -> None:
    """#2477: `tool()` keeps its `str`; `tool_result()` adds the images, as pointers."""
    assert (
        await check_script(
            _script(
                "text = await tool('get_model', {'slug': 'box'})",
                "print(text.upper())",
                "r = await tool_result('get_render_preview', {'job_id': 'j'})",
                "first = r['images'][0]",
                "print(r['text'], first['name'], first['mediaType'], first['bytes'])",
                "await agent('What is this?', [], None, images=r['images'])",
                "await ask_session('s', 'And this?', [first])",
                "await agent('And without?', [], None)",
                "await ask_session('s', 'Without?')",
                "return first",
            )
        )
        == []
    )


async def test_an_image_is_a_typed_pointer() -> None:
    problems = await check_script(
        _script(
            "r = await tool_result('get_render_preview', {'job_id': 'j'})",
            "await agent('x', [], None, ['not an image'])",
        )
    )
    assert [p.line for p in problems] == [4]


async def test_agent_and_ask_session_take_a_narrowing_and_on_outside() -> None:
    """#2481 (spec §4.3, amendment Ruling 9): both optional, so the old arity checks too."""
    narrowing = "{'rules': [{'fn': 'tool', 'tool': 'send_to_bambuddy', 'max_calls': 1}]}"
    assert (
        await check_script(
            _script(
                f"await agent('go', [], None, grant={narrowing}, on_outside='deny')",
                f"await ask_session('s', 'more', None, {narrowing}, 'escalate')",
                "await agent('go', [], None)",
                "await ask_session('s', 'more')",
            )
        )
        == []
    )
    problems = await check_script(_script("await agent('go', [], None, grant='all')"))
    assert problems


async def test_scripts_calling_the_with_images_names_still_check() -> None:
    """#2636: a script registered before `images` was optional keeps checking."""
    assert (
        await check_script(
            _script(
                "r = await tool_result('get_render_preview', {'job_id': 'j'})",
                "await agent_with_images('What is this?', [], None, r['images'])",
                "await ask_session_with_images('s', 'And this?', r['images'])",
                "await wait_for_human('swap spool?', 60)",
            )
        )
        == []
    )


class _CrashedError(Exception):
    """Stands in for `pydantic_monty.MontyCrashedError`, which Python cannot construct."""


def _crash_first(monkeypatch: pytest.MonkeyPatch, crashes: int) -> list[int]:
    """The checker's worker dies on its first `crashes` calls, then checks as before."""
    calls: list[int] = []
    check = agent.code_mode_type_check

    async def flaky(tool: Any, script: str) -> str | None:
        calls.append(1)
        if len(calls) <= crashes:
            raise _CrashedError("monty worker killed after exceeding request timeout of 1.05s")
        result: str | None = await check(tool, script)
        return result

    monkeypatch.setattr(pydantic_monty, "MontyCrashedError", _CrashedError)
    monkeypatch.setattr(agent, "code_mode_type_check", flaky)
    return calls


async def test_a_crashed_checker_is_tried_again(monkeypatch: pytest.MonkeyPatch) -> None:
    """#6123: a worker killed under load says nothing about the script. Its next try
    answers: a clean script is clean and a type error is still a problem."""
    calls = _crash_first(monkeypatch, CHECK_ATTEMPTS - 1)
    assert await check_script(_script("await sleep(1)")) == []
    assert len(calls) == CHECK_ATTEMPTS
    _crash_first(monkeypatch, CHECK_ATTEMPTS - 1)
    problems = await check_script(_script("await sleep('x')"))
    assert problems and problems[0].line == 3


async def test_a_checker_that_keeps_crashing_is_unavailable_not_a_problem(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """#6123: never "no longer type-checks" for a checker that did not answer."""
    calls = _crash_first(monkeypatch, CHECK_ATTEMPTS)
    with pytest.raises(CheckerUnavailableError):
        await check_script(_script("await sleep(1)"))
    assert len(calls) == CHECK_ATTEMPTS
