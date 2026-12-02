"""Task widgets, `expects` and context blocks (#8062)."""

import json
import logging
from typing import Any

import pytest
from pydantic import ValidationError

from scadbuddy.core.input_schema import schema_problems
from scadbuddy.tasks.answer_check import (
    multi_select_problems,
    scan_list_problems,
    widget_answer_problems,
)
from scadbuddy.tasks.models import BEFORE_ATTACH, BEFORE_WIDGETS, UNCHECKED_DEFAULTS, TaskOpen
from scadbuddy.tasks.schema import prompt_schema_problems
from scadbuddy.tasks.widgets import (
    WIDGETS,
    context_problems,
    expects_entries,
    scan_fields,
    widget_problems,
)


def _asks(prop: dict[str, Any]) -> dict[str, Any]:
    return {"type": "object", "properties": {"x": prop}}


ON_TYPE: list[dict[str, Any]] = [
    {"type": "string", "x-sb-widget": "scan"},
    {"type": "string", "x-sb-widget": "photo"},
    {"type": "string", "x-sb-widget": "file"},
    {"type": "string", "x-sb-widget": "entity", "kind": "library_file"},
    {"type": "string", "x-sb-widget": "entity", "kind": "location"},
    {"type": "string", "x-sb-widget": "entity", "kind": "spool"},
    {"type": "number", "x-sb-widget": "weight"},
    {"type": "integer", "x-sb-widget": "weight"},
    {"type": "boolean", "x-sb-widget": "confirm"},
    {"type": "array", "items": {"type": "string"}, "x-sb-widget": "scan_list"},
]


def test_the_widgets() -> None:
    assert WIDGETS == ("scan", "photo", "file", "entity", "weight", "confirm", "scan_list")


@pytest.mark.parametrize("prop", ON_TYPE)
def test_widgets_pass_for_prompts(prop: dict[str, Any]) -> None:
    assert prompt_schema_problems(_asks(prop)) == []


def test_unknown_widget_passes_unlogged(caplog: pytest.LogCaptureFixture) -> None:
    """A workflow runs the check, so a log line would repeat on every replay."""
    with caplog.at_level(logging.WARNING):
        assert prompt_schema_problems(_asks({"type": "string", "x-sb-widget": "dial"})) == []
    assert caplog.text == ""


def test_widget_on_wrong_type_is_refused() -> None:
    problems = prompt_schema_problems(_asks({"type": "string", "x-sb-widget": "confirm"}))
    assert problems == ["x: 'x-sb-widget' confirm needs boolean"]


def test_entity_needs_a_known_kind() -> None:
    assert prompt_schema_problems(_asks({"type": "string", "x-sb-widget": "entity"}))
    bad = {"type": "string", "x-sb-widget": "entity", "kind": "order"}
    assert prompt_schema_problems(_asks(bad))
    assert prompt_schema_problems(_asks({"type": "string", "kind": "spool"}))


def test_autosubmit_is_a_boolean_on_any_field() -> None:
    """#8787: `x-sb-autosubmit` false keeps a matching read until Send."""
    assert (
        prompt_schema_problems(
            _asks({"type": "string", "x-sb-widget": "scan", "x-sb-autosubmit": False})
        )
        == []
    )
    assert prompt_schema_problems(_asks({"type": "string", "x-sb-autosubmit": True})) == []
    problems = prompt_schema_problems(_asks({"type": "string", "x-sb-autosubmit": "no"}))
    assert problems == ["x: 'x-sb-autosubmit' must be true or false"]


def test_other_x_sb_key_is_refused() -> None:
    problems = prompt_schema_problems(_asks({"type": "string", "x-sb-colour": "red"}))
    assert problems == ["x: 'x-sb-colour' is not supported for string"]


def _scan(**more: Any) -> dict[str, Any]:
    return _asks({"type": "string", "x-sb-widget": "scan", **more})


def test_expects_rules() -> None:
    plain = {"type": "string", "expects": {"kinds": ["spool"]}}
    assert prompt_schema_problems(_asks(plain))
    assert any("names no kind or code" in p for p in prompt_schema_problems(_scan(expects={})))
    assert prompt_schema_problems(_scan(expects={"kinds": ["order"]}))
    assert prompt_schema_problems(_scan(expects={"kinds": ["location", "spool"]})) == []
    assert prompt_schema_problems(_scan(expects={"codes": ["L-12"]})) == []
    assert prompt_schema_problems(_scan(expects={"codes": ["l-12", "S-3"]})) == []
    assert prompt_schema_problems(_scan(expects={"codes": ["X-1"]}))
    assert prompt_schema_problems(_scan(expects={"codes": [f"L-{n}" for n in range(1, 21)]})) == []
    assert prompt_schema_problems(_scan(expects={"codes": [f"L-{n}" for n in range(1, 22)]}))


def test_expects_refusal_never_quotes_a_value() -> None:
    problems = prompt_schema_problems(_scan(expects={"codes": ["ZZ-secret"]}))
    assert problems
    assert "secret" not in " ".join(problems)


def test_expects_entries() -> None:
    schema = _scan(expects={"kinds": ["location"], "codes": ["l-12"]})
    assert expects_entries(schema) == ["kind:location", "code:L-12"]
    assert scan_fields(schema) == {"x": {"kinds": ("location",), "codes": ("L-12",)}}
    assert scan_fields(_scan()) == {"x": {"kinds": (), "codes": ()}}
    assert expects_entries(_scan()) == []


def test_flow_inputs_still_refuse_widgets() -> None:
    for prop in (ON_TYPE[0], {"type": "string", "expects": {"kinds": ["spool"]}}):
        assert schema_problems(_asks(prop), formats=True)
        assert schema_problems(_asks(prop))


BLOCKS: list[dict[str, Any]] = [
    {"entity": "spool:abc"},
    {"text": "hello"},
    {"image": {"entity": "order:1", "attachment_id": "a1"}},
    {"table": {"columns": ["a", "b"], "rows": [["x", 1], [None, 2.5]]}},
    {"checklist": ["one", "two"]},
    {"expect": {"weight_g": 12.5, "tolerance_g": 0}},
]


def test_context_blocks() -> None:
    for block in BLOCKS:
        assert context_problems([block]) == []
    assert context_problems([{"text": 3}])
    assert context_problems([{"entity": "nokind:1"}])
    assert context_problems([{"expect": {"weight_g": 0, "tolerance_g": 0}}])
    assert context_problems([{"expect": {"weight_g": 1, "tolerance_g": -1}}])
    assert context_problems([{"checklist": ["x"] * 31}])
    assert context_problems([{"table": {"columns": ["a"], "rows": [["x"]] * 51}}])
    assert context_problems([{"table": {"columns": ["a"], "rows": [["x", "y"]]}}])
    assert context_problems([{"text": "x" * 4001}])
    assert context_problems([{"image": {"entity": "order:1"}}])


def test_other_context_shapes_are_stored() -> None:
    assert context_problems([{"note": "free"}, {"text": "a", "extra": 1}, {}]) == []


def _open(context: list[dict[str, Any]]) -> TaskOpen:
    return TaskOpen.model_validate(
        {
            "id": "t1",
            "run_id": "r1",
            "title": "T",
            "schema": {"type": "object", "properties": {}},
            "context": context,
        }
    )


def test_task_open_checks_the_context() -> None:
    assert _open([{"text": "ok"}, {"note": "free"}]).context
    with pytest.raises(ValidationError) as err:
        _open([{"text": 3}])
    assert "context[0] text" in str(err.value)


def _opened(rules: dict[str, Any], **fields: Any) -> TaskOpen:
    return TaskOpen.model_validate(
        {"id": "t", "run_id": "r", "title": "q", **fields}, context=rules
    )


def test_before_widgets_refuses_a_widget_schema() -> None:
    schema = _asks({"type": "string", "x-sb-widget": "scan", "expects": {"kinds": ["spool"]}})
    assert _opened(UNCHECKED_DEFAULTS, schema=schema).schema_ == schema
    with pytest.raises(ValidationError, match="'x-sb-widget' is not supported"):
        _opened(BEFORE_WIDGETS, schema=schema)


def test_before_widgets_keeps_a_context_item_as_it_is() -> None:
    context = [{"checklist": "not a list"}, {"entity": "SB-1042"}]
    with pytest.raises(ValidationError, match="context"):
        _opened(UNCHECKED_DEFAULTS, schema=_asks({"type": "string"}), context=context)
    assert (
        _opened(BEFORE_WIDGETS, schema=_asks({"type": "string"}), context=context).context
        == context
    )


@pytest.mark.parametrize(
    ("place", "stored"),
    [
        ("L-7", "L-7"),
        ("l7", "L-7"),
        ("L-07", "L-7"),
        (" l-7 ", "L-7"),
        ("S-3", "S-3"),
        ("Bench", "Bench"),
    ],
)
def test_a_place_that_is_a_location_code_is_stored_canonical(place: str, stored: str) -> None:
    assert (
        _opened(UNCHECKED_DEFAULTS, schema=_asks({"type": "string"}), place=place).place == stored
    )


@pytest.mark.parametrize("control", ["\x00", "\x1f", "\x7f", "\x85", "\x9f"])
def test_an_assignee_with_a_control_character_is_refused(control: str) -> None:
    """The range of the place's, which matches the column's CHECK: the store never refuses
    an assignee this takes, which would retry the open without end."""
    with pytest.raises(ValidationError, match="assignee"):
        _opened(UNCHECKED_DEFAULTS, schema=_asks({"type": "string"}), assignee=f"user{control}")
    assert _opened(UNCHECKED_DEFAULTS, schema=_asks({"type": "string"}), assignee="user:é").assignee


SPOOL_REF = "spool:0f2c1a7e-0000-4000-8000-000000000001"


def _photo_of(**more: Any) -> dict[str, Any]:
    return {"type": "string", "x-sb-widget": "photo", **more}


def test_attach_to_a_fixed_entity_or_a_scan_field() -> None:
    """#9003: `attach_to` is a fixed entity, or a scan or spool/place entity field."""
    assert prompt_schema_problems(_asks(_photo_of(attach_to=SPOOL_REF, role="label"))) == []
    file = {"type": "string", "x-sb-widget": "file", "attach_to": "location:abc"}
    assert prompt_schema_problems(_asks(file)) == []
    for source in (
        {"type": "string", "x-sb-widget": "scan", "expects": {"kinds": ["spool"]}},
        {"type": "string", "x-sb-widget": "entity", "kind": "location"},
    ):
        schema = {
            "type": "object",
            "properties": {"s": source, "p": _photo_of(attach_to={"field": "s"})},
        }
        assert prompt_schema_problems(schema) == []


def test_attach_to_refusals() -> None:
    assert prompt_schema_problems(_asks({"type": "string", "attach_to": SPOOL_REF})) == [
        "x: 'attach_to' needs 'x-sb-widget' photo or file"
    ]
    for target in ("order:1", "task:t1", "nokind:1", "spool", 3, {"field": 1}, {"x": "s"}):
        assert prompt_schema_problems(_asks(_photo_of(attach_to=target))), target
    assert prompt_schema_problems(_asks(_photo_of(role="label"))) == ["x: 'role' needs 'attach_to'"]
    assert prompt_schema_problems(_asks(_photo_of(attach_to=SPOOL_REF, role="Label!")))
    library = {"type": "string", "x-sb-widget": "entity", "kind": "library_file"}
    for source in ({"type": "string"}, library, None):
        properties: dict[str, Any] = {"p": _photo_of(attach_to={"field": "s"})}
        if source is not None:
            properties["s"] = source
        problems = prompt_schema_problems({"type": "object", "properties": properties})
        assert problems == [
            "p: 'attach_to' field must name a scan field, or an entity field of kind spool"
            " or location, of this schema"
        ]
    assert prompt_schema_problems(_asks(_photo_of(attach_to={"field": "x"})))


def test_before_attach_refuses_attach_to() -> None:
    """A `prompt` call from before #9003 replays refused (`PROMPT_ATTACH_PATCH`)."""
    schema = _asks(_photo_of(attach_to=SPOOL_REF))
    assert _opened(UNCHECKED_DEFAULTS, schema=schema).schema_ == schema
    with pytest.raises(ValidationError, match="'attach_to' is not supported"):
        _opened(BEFORE_ATTACH, schema=schema)


def test_flow_inputs_refuse_attach_to() -> None:
    assert schema_problems(_asks(_photo_of(attach_to=SPOOL_REF)), formats=True)


def test_scan_list_needs_array() -> None:
    assert widget_problems({"x-sb-widget": "scan_list"}, "string") == [
        "'x-sb-widget' scan_list needs array"
    ]
    assert widget_problems({"x-sb-widget": "scan_list"}, "array") == []


def _row(**more: Any) -> str:
    row = {
        "key": "t:abc",
        "reads": ["r1", "r2"],
        "code": None,
        "summary": "PLA Basic Red",
        "type": None,
    }
    return json.dumps(row | more)


def test_scan_list_answer_shape() -> None:
    assert scan_list_problems([_row()]) == []
    assert scan_list_problems([_row(code="S-3", type="t-1")]) == []
    assert scan_list_problems([_row(type=3)]) != []
    assert scan_list_problems([json.dumps({"key": "t:abc"})]) != []
    assert scan_list_problems([_row(reads=[])]) != []
    assert scan_list_problems([_row(reads=["a", "b", "c"])]) != []
    assert scan_list_problems([_row(summary="x" * 121)]) != []
    assert scan_list_problems([_row(extra=1)]) != []
    assert scan_list_problems(["not json"]) != []
    assert scan_list_problems([_row(), _row()]) == ["each row has its own key"]
    assert scan_list_problems("x") != []


def test_scan_list_over_max_rows() -> None:
    rows = [_row(key=f"k{i}", reads=["r"]) for i in range(51)]
    assert scan_list_problems(rows) == ["at most 50 rows"]


def test_multi_select_answer() -> None:
    prop = {"type": "array", "items": {"type": "string", "enum": ["a", "b"]}}
    assert multi_select_problems(prop, ["a", "b"]) == []
    assert multi_select_problems(prop, []) == []
    assert multi_select_problems(prop, ["c"]) != []
    assert multi_select_problems(prop, ["a", "a"]) != []


def test_widget_answer_problems_name_the_field() -> None:
    schema = {
        "type": "object",
        "properties": {
            "rows": {"type": "array", "items": {"type": "string"}, "x-sb-widget": "scan_list"},
            "pick": {"type": "array", "items": {"type": "string", "enum": ["a", "b"]}},
        },
    }
    assert widget_answer_problems(schema, {"rows": [_row()], "pick": ["a"]}) == []
    found = widget_answer_problems(schema, {"rows": ["bad"], "pick": ["a", "a"]})
    assert [one.field for one in found] == ["rows", "pick"]
