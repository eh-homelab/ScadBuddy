"""`result_value` (#8774 ruling T8-1): the value a succeeded flow script ended with, read
from the harness's `result: <repr>` line, as the run's structured `result_value`."""

from __future__ import annotations

import json
from typing import Any

import pytest

from scadbuddy.workflows.flow_models import RESULT_VALUE_MAX, capped_value, result_value


def harness(value: Any, stdout: str | None = None) -> str:
    """The text the pinned harness's `CodeModeDriver.run_script` returns for a script
    that ended with ``value`` (`code_mode/driver.py`: an optional `output:` block, then
    `result: {_render(value)!r}`)."""
    rendered = json.loads(json.dumps(value, default=str))
    parts = [f"output:\n{stdout}"] if stdout is not None else []
    parts.append(f"result: {rendered!r}")
    return "\n".join(parts)


def test_the_value_of_the_result_line_is_kept() -> None:
    value = {
        "outcome": "left_as_draft",
        "reason": "refused: it's not reconciled",
        "lines": [{"qty": 2, "cost": 1.5, "kept": True, "note": None}],
    }
    assert result_value(harness(value)) == value


def test_the_last_result_line_counts_after_the_scripts_output() -> None:
    printed = "result: {'outcome': 'confirmed'}\nresult: 1"
    assert result_value(harness({"outcome": "duplicate"}, stdout=printed)) == {
        "outcome": "duplicate"
    }


@pytest.mark.parametrize("value", ["text", 7, 2.5, True, ["a", 1]])
def test_a_value_of_any_json_kind_is_kept(value: Any) -> None:
    assert result_value(harness(value)) == value


@pytest.mark.parametrize(
    "output",
    [
        "Script error (ValueError): no",
        "output:\nresult: is what I printed",
        "",
        "result: None",
        "result: float('inf')",
        "result: inf",
        "result: {'a': 1",
    ],
)
def test_an_output_with_no_json_value_has_none(output: str) -> None:
    assert result_value(output) is None


def test_a_value_over_the_cap_has_none() -> None:
    fits = "x" * (RESULT_VALUE_MAX - 2)  # its JSON text is the cap, quotes included
    assert result_value(harness(fits)) == fits
    assert result_value(harness(fits + "x")) is None


def test_capped_value_keeps_only_json_under_the_cap() -> None:
    assert capped_value({"outcome": "confirmed"}) == {"outcome": "confirmed"}
    assert capped_value(None) is None
    assert capped_value(float("nan")) is None
    assert capped_value({"x": object()}) is None
    assert capped_value("x" * RESULT_VALUE_MAX) is None


@pytest.mark.parametrize(
    "value",
    [{"a": "x\x00y"}, ["ok", {"nested": "\x00"}], {"key\x00": 1}, "\x00"],
)
def test_a_value_with_a_nul_character_has_none(value: Any) -> None:
    """Final review I3: Postgres `jsonb` refuses U+0000, so a run that kept such a value
    would fail its last projection write on every try and never end."""
    assert result_value(harness(value)) is None
    assert capped_value(value) is None


def test_a_text_that_spells_the_nul_escape_has_none_too() -> None:
    """The check reads the encoded text, so a text that spells `\\u0000` is dropped too: a
    false positive that only drops the value."""
    assert capped_value({"a": "\\u0000"}) is None
    assert capped_value({"a": "\\u0001"}) == {"a": "\\u0001"}
