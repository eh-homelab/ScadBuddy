"""An event trigger's subject and `match` (#4252, orders spec §7.1)."""

from __future__ import annotations

from typing import Any

import pytest
from pydantic import ValidationError

from scadbuddy.core.event_kinds import EventKindSpec
from scadbuddy.flow_triggers import models
from scadbuddy.flow_triggers.models import EventTiming, Subject, Trigger, TriggerCreate, matches


def write(event: dict[str, Any]) -> TriggerCreate:
    """An event as a request writes it: the registry checks run here, not on read."""
    return TriggerCreate.model_validate({"definition_id": "d1", "event": event})


def test_a_slug_reads_as_a_template_subject() -> None:
    timing = EventTiming.model_validate({"kind": "model.changed", "slug": "box"})
    assert timing.subject == Subject(kind="template", id="box")
    assert "slug" not in timing.model_dump()


def test_a_stored_slug_of_none_reads_as_no_subject() -> None:
    timing = EventTiming.model_validate({"kind": "render.finished", "slug": None})
    assert timing.subject is None
    # A null slug names nothing, so it never clashes with a subject.
    both = EventTiming.model_validate(
        {"kind": "order.changed", "slug": None, "subject": {"kind": "order", "id": "o1"}}
    )
    assert both.subject == Subject(kind="order", id="o1")


@pytest.mark.parametrize(
    "event",
    [
        {"kind": "order.changed", "subject": {"kind": "template", "id": "box"}},
        {"kind": "order.changed", "subject": {"kind": "order_item", "id": "i1"}},
        {"kind": "order.changed", "slug": "box"},
        {"kind": "render.finished", "subject": {"kind": "order", "id": "o1"}},
        {"kind": "model.changed", "subject": {"kind": "template", "id": "Not A Slug"}},
        {"kind": "order.changed", "subject": {"kind": "order", "id": "a/b"}},
        {"kind": "model.changed", "slug": "box", "subject": {"kind": "template", "id": "box"}},
    ],
)
def test_a_subject_the_kind_has_no_such_thing_of_is_refused(event: dict[str, Any]) -> None:
    with pytest.raises(ValidationError):
        write(event)


def test_an_item_event_takes_its_order_or_the_item_as_its_subject() -> None:
    for kind in ("order", "order_item"):
        timing = EventTiming.model_validate(
            {"kind": "order_item.changed", "subject": {"kind": kind, "id": "x1"}}
        )
        assert timing.subject == Subject(kind=kind, id="x1")


@pytest.mark.parametrize(
    "event",
    [
        {"kind": "order.changed", "match": {"colour": ["red"]}},
        {"kind": "order.changed", "match": {"status": ["acepted"]}},
        {"kind": "order.changed", "match": {"status": ["printed"]}},
        {"kind": "order.changed", "match": {"status": []}},
        {"kind": "order.changed", "match": {}},
        {"kind": "render.finished", "match": {"status": ["done"]}},
        {"kind": "order_item.changed", "match": {"status": ["accepted"]}},
    ],
)
def test_a_match_on_a_field_or_value_the_event_cannot_have_is_refused(
    event: dict[str, Any],
) -> None:
    with pytest.raises(ValidationError):
        write(event)


def test_a_match_admits_only_the_values_it_lists() -> None:
    timing = EventTiming.model_validate(
        {"kind": "order_item.changed", "match": {"status": ["printed", "failed"]}}
    )
    assert matches(timing, {"status": "printed"})
    assert matches(timing, {"status": "failed"})
    assert not matches(timing, {"status": "queued"})
    assert not matches(timing, {})


def test_no_match_admits_every_event_of_the_kind() -> None:
    timing = EventTiming.model_validate({"kind": "order.changed"})
    assert matches(timing, {"status": "draft"})


PRINTER = "6f1c2a7e-0d4b-4e8a-9a51-3c2f8e1b7d90"


def test_a_blocked_trigger_matches_on_reason_and_printer() -> None:
    """#9889: a block's trigger is narrowed to a registry printer or a template, and may
    match on the block's `reason`."""
    timing = EventTiming.model_validate(
        {
            "kind": "print.blocked",
            "subject": {"kind": "printer", "id": PRINTER.upper()},
            "match": {"reason": ["plate_clear", "spools"]},
        }
    )
    assert timing.subject == Subject(kind="printer", id=PRINTER)
    assert matches(timing, {"reason": "plate_clear"})
    assert not matches(timing, {"reason": "printer_busy"})
    unblocked = EventTiming.model_validate(
        {"kind": "print.unblocked", "subject": {"kind": "template", "id": "box"}}
    )
    assert unblocked.subject == Subject(kind="template", id="box")


@pytest.mark.parametrize(
    "event",
    [
        {"kind": "print.blocked", "subject": {"kind": "printer", "id": "not-a-uuid"}},
        {"kind": "print.blocked", "subject": {"kind": "order", "id": "o1"}},
        {"kind": "print.finished", "subject": {"kind": "printer", "id": PRINTER}},
        {"kind": "print.blocked", "match": {"reason": ["jammed"]}},
        {"kind": "print.unblocked", "match": {"how": ["answered"]}},
        {"kind": "print.finished", "match": {"reason": ["plate_clear"]}},
    ],
)
def test_a_block_trigger_refuses_what_a_block_cannot_be(event: dict[str, Any]) -> None:
    with pytest.raises(ValidationError):
        write(event)


def test_an_unregistered_kind_reads_but_is_not_written() -> None:
    timing = EventTiming.model_validate({"kind": "gone.kind", "match": {"x": ["1"]}})
    assert timing.kind == "gone.kind"
    with pytest.raises(ValidationError, match="unknown event kind"):
        write({"kind": "gone.kind"})
    stored = Trigger.model_validate(
        {
            "id": "t1",
            "name": "n",
            "definition_id": "d1",
            "kind": "event",
            "event": {"kind": "gone.kind"},
            "overlap": "skip",
            "paused": False,
            "created_by": {},
            "created_at": "2026-12-14T00:00:00Z",
        }
    )
    assert stored.event is not None and stored.event.kind == "gone.kind"


def test_a_subject_kind_outside_the_registry_is_a_validation_error() -> None:
    with pytest.raises(ValidationError, match="subject kind"):
        Subject.model_validate({"kind": "nope", "id": "x"})


def test_a_kind_requires_the_match_fact_its_spec_names(monkeypatch: pytest.MonkeyPatch) -> None:
    spec = EventKindSpec(
        "x.y",
        "X",
        None,
        {"template": "slug"},
        {"size": frozenset({"big"})},
        frozenset({"size"}),
    )
    monkeypatch.setattr(models, "event_kinds", lambda: {"x.y": spec})
    with pytest.raises(ValidationError, match="size"):
        write({"kind": "x.y"})
    assert write({"kind": "x.y", "match": {"size": ["big"]}}).event is not None
