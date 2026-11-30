"""A flow's `agent()` refuses a `result_schema` that holds a pattern (#9049): jsonschema
compiles and runs each with `re`, with no length rule and no deadline."""

from typing import Any

import pytest

from scadbuddy.workflows.flow_tools import _pattern_keyword


@pytest.mark.parametrize(
    ("schema", "keyword"),
    [
        ({"type": "string", "pattern": "a+"}, "pattern"),
        ({"type": "object", "properties": {"w": {"pattern": "(" * 4000 + ")" * 4000}}}, "pattern"),
        ({"type": "object", "patternProperties": {"^a": {}}}, "patternProperties"),
        ({"type": "object", "propertyNames": {"maxLength": 3}}, "propertyNames"),
        ({"type": "string", "format": "regex"}, "format: regex"),
        ({"type": "array", "items": [{"type": "number"}, {"pattern": "x"}]}, "pattern"),
        (
            {"anyOf": [{"type": "null"}, {"$ref": "#/$defs/s"}], "$defs": {"s": {"pattern": "x"}}},
            "pattern",
        ),
    ],
)
def test_a_pattern_anywhere_is_found(schema: dict[str, Any], keyword: str) -> None:
    assert _pattern_keyword(schema) == keyword


@pytest.mark.parametrize(
    "schema",
    [
        {"type": "object", "properties": {"width": {"type": "number"}}, "required": ["width"]},
        # A property named like a keyword, and data that looks like a schema, hold no pattern.
        {"type": "object", "properties": {"pattern": {"type": "string"}, "format": {}}},
        {"const": {"pattern": "a+"}, "enum": [{"pattern": "b"}], "default": {"pattern": "c"}},
        {"type": "string", "format": "date"},
        True,
    ],
)
def test_a_schema_with_no_pattern_passes(schema: Any) -> None:
    assert _pattern_keyword(schema) is None


def test_a_deeply_nested_schema_does_not_reach_the_recursion_limit() -> None:
    schema: dict[str, Any] = {"pattern": "x"}
    for _ in range(100_000):
        schema = {"items": schema}
    assert _pattern_keyword(schema) == "pattern"
