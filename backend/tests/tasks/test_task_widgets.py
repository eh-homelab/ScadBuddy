"""Task widgets, `expects` and context blocks (#8062)."""

import logging
from typing import Any

import pytest
from pydantic import ValidationError

from scadbuddy.core.input_schema import schema_problems
from scadbuddy.tasks.models import (
    BEFORE_ATTACH,
    BEFORE_LABELS,
    BEFORE_TAGS,
    BEFORE_WIDGETS,
    UNCHECKED_DEFAULTS,
    TaskOpen,
)
from scadbuddy.tasks.schema import prompt_schema_problems
from scadbuddy.tasks.widgets import (
    WIDGETS,
    camera_printers,
    context_problems,
    expects_entries,
    scan_fields,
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
]


def test_the_widgets() -> None:
    assert WIDGETS == ("scan", "photo", "file", "entity", "weight", "confirm")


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


def test_a_camera_block_needs_a_printer_and_a_known_start() -> None:
    assert context_problems([{"camera": {"printer": "p1"}}]) == []
    assert context_problems([{"camera": {"printer": "p1", "start": "still"}}]) == []
    assert context_problems([{"camera": {"printer": "p1", "start": "live"}}]) == []
    assert context_problems([{"camera": {"start": "live"}}])
    assert context_problems([{"camera": {"printer": ""}}])
    assert context_problems([{"camera": {"printer": 3}}])
    assert context_problems([{"camera": {"printer": "p1", "start": "video"}}])
    assert context_problems([{"camera": {"printer": "p1", "extra": 1}}])
    assert context_problems([{"camera": "p1"}])
    assert camera_printers(
        [
            {"camera": {"printer": "p1"}},
            {"text": "x"},
            {"camera": {"printer": "p1"}},
            {"camera": {}},
        ]
    ) == ["p1"]


SPOOL_ID = "0b6f2d4e-1c3a-4e5f-8a9b-1c2d3e4f5a6b"


def test_a_print_labels_block_names_spools_and_places() -> None:
    """#10360."""
    ok = [f"spool:{SPOOL_ID}", "spool:S-36", "spool:s36", "location:L-29", f"location:{SPOOL_ID}"]
    assert context_problems([{"print_labels": ok}]) == []
    assert context_problems([{"print_labels": [f"spool:S-{n}" for n in range(1, 31)]}]) == []
    assert context_problems([{"print_labels": [f"spool:S-{n}" for n in range(1, 32)]}])
    assert context_problems([{"print_labels": []}])
    assert context_problems([{"print_labels": "spool:S-36"}])
    assert context_problems([{"print_labels": ["spool:L-29"]}])
    assert context_problems([{"print_labels": ["location:S-36"]}])
    assert context_problems([{"print_labels": ["order:S-36"]}])
    assert context_problems([{"print_labels": ["spool:"]}])
    assert context_problems([{"print_labels": ["spool:not-an-id"]}])
    assert context_problems([{"print_labels": [36]}])


def test_before_labels_keeps_a_print_labels_item_as_it_is() -> None:
    """A call from before #10360 (`flow_tools.PROMPT_LABELS_PATCH`) stored any shape."""
    context = [{"print_labels": "not a list"}]
    assert context_problems(context, labels=False) == []
    with pytest.raises(ValidationError, match="print_labels"):
        _opened(UNCHECKED_DEFAULTS, schema=_asks({"type": "string"}), context=context)
    for rules in (UNCHECKED_DEFAULTS, BEFORE_ATTACH):
        opened = _opened(rules | BEFORE_LABELS, schema=_asks({"type": "string"}), context=context)
        assert opened.context == context


def test_a_write_tag_block_names_one_place() -> None:
    """#10365."""
    for ok in ("location:L-29", "location:l29", f"location:{SPOOL_ID}"):
        assert context_problems([{"write_tag": ok}]) == []
    for bad in (["location:L-29"], "spool:S-36", "location:S-36", "location:", "L-29", 29):
        assert context_problems([{"write_tag": bad}]) == [
            "context[0] write_tag: write_tag is 'location:<id or L-code>'"
        ]


def test_before_tags_keeps_a_write_tag_item_as_it_is() -> None:
    """A call from before #10365 (`flow_tools.PROMPT_TAGS_PATCH`) stored any shape."""
    context = [{"write_tag": ["not", "a", "place"]}]
    assert context_problems(context, tags=False) == []
    with pytest.raises(ValidationError, match="write_tag"):
        _opened(UNCHECKED_DEFAULTS, schema=_asks({"type": "string"}), context=context)
    for rules in (UNCHECKED_DEFAULTS, BEFORE_ATTACH, UNCHECKED_DEFAULTS | BEFORE_LABELS):
        opened = _opened(rules | BEFORE_TAGS, schema=_asks({"type": "string"}), context=context)
        assert opened.context == context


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
