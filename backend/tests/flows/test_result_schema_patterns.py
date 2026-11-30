"""A flow's `agent()` refuses a `result_schema` that holds a pattern (#9049): jsonschema
compiles and runs each with `re`, with no length rule and no deadline."""

from typing import Any

import pytest

from temporalio import workflow

from scadbuddy.workflows.flow_tools import _check_schema, _pattern_keyword

REF = "a $ref other than #, #/$defs/<name> or #/definitions/<name>"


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
        # Data is walked too: a `$ref` into it would make jsonschema read it as a schema.
        ({"$defs": {"x": {"const": {"pattern": "a+"}}}}, "pattern"),
        ({"$ref": "#/$defs/x/const", "$defs": {"x": {"const": {"type": "string"}}}}, REF),
        ({"enum": [{"format": "regex"}]}, "format: regex"),
        # A `$ref` to a name map makes jsonschema read its names as keywords.
        (
            {
                "type": "object",
                "properties": {"patternProperties": {"(a+)+$": {}}},
                "$ref": "#/properties",
            },
            REF,
        ),
        (
            {
                "$ref": "#/$defs/x/const/properties",
                "$defs": {"x": {"const": {"properties": {"pattern": "(a+)+$"}}}},
            },
            REF,
        ),
        ({"$ref": "https://example.invalid/door.json"}, REF),
        # `referencing` decodes `%2F` before it splits the pointer: this reaches the `const`.
        (
            {"$ref": "#/$defs/x%2Fconst", "$defs": {"x": {"const": {"type": "string"}}}},
            REF,
        ),
        ({"$dynamicRef": "#meta"}, "$dynamicRef"),
        ({"$recursiveRef": "#"}, "$recursiveRef"),
    ],
)
def test_a_pattern_anywhere_is_found(schema: dict[str, Any], keyword: str) -> None:
    assert _pattern_keyword(schema) == keyword


@pytest.mark.parametrize(
    "schema",
    [
        {"type": "object", "properties": {"width": {"type": "number"}}, "required": ["width"]},
        # A property named like a keyword holds no pattern.
        {"type": "object", "properties": {"pattern": {"type": "string"}, "format": {}}},
        {"const": "a+", "enum": ["pattern", {"w": 1}], "default": {"format": "date"}},
        {"type": "string", "format": "date"},
        {"$ref": "#/$defs/w", "$defs": {"w": {"type": "number"}}},
        {"$ref": "#/definitions/w", "definitions": {"w": {"type": "number"}}},
        {"type": "object", "properties": {"next": {"$ref": "#"}}},
        # `dependentRequired` maps names to lists of names: the names are not keywords.
        {"dependentRequired": {"pattern": ["x"]}},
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


def test_a_run_from_before_the_patch_keeps_the_old_rule(monkeypatch: pytest.MonkeyPatch) -> None:
    """A run that recorded its `agent()` call before #9049 replays it: a pattern passes."""
    monkeypatch.setattr(workflow, "patched", lambda _id: False)
    _check_schema({"type": "string", "pattern": "a+"})


def test_a_schema_nested_too_deeply_is_refused(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(workflow, "patched", lambda _id: True)
    schema: dict[str, Any] = {"type": "number"}
    for _ in range(5_000):
        schema = {"items": schema}
    with pytest.raises(ValueError, match="result_schema is nested too deeply"):
        _check_schema(schema)
