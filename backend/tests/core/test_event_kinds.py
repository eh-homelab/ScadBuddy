"""The event kind registry (#10449): what each feature declares and what the checker refuses."""

from __future__ import annotations

from collections.abc import Mapping

import pytest
from pydantic import BaseModel

from scadbuddy.core.event_kinds import (
    SUBJECT_KINDS,
    EventKindError,
    EventKindSpec,
    catalog,
    check_kinds,
    event_kinds,
)


def test_the_existing_kinds_are_registered() -> None:
    kinds = event_kinds()
    template = {"template"}
    expected_subjects = {
        "render.finished": template,
        "model.changed": template,
        "print.finished": template,
        "print.failed": template,
        "order.changed": {"order"},
        "order_item.changed": {"order", "order_item"},
        "print.blocked": {"printer", "template"},
        "print.unblocked": {"printer", "template"},
    }
    assert set(expected_subjects) <= set(kinds)
    for kind, subjects in expected_subjects.items():
        assert set(kinds[kind].subjects) == subjects
    for kind in ("render.finished", "model.changed", "print.finished", "print.failed"):
        assert dict(kinds[kind].matchable) == {}
    assert set(kinds["order.changed"].matchable) == {"status"}
    assert set(kinds["order_item.changed"].matchable) == {"status"}
    assert set(kinds["print.blocked"].matchable) == {"reason"}
    assert kinds["print.blocked"].matchable == kinds["print.unblocked"].matchable
    assert kinds["order.changed"].subjects["order"] == "order_id"
    assert kinds["order_item.changed"].subjects["order_item"] == "item_id"
    assert kinds["print.blocked"].subjects["printer"] == "printer"
    assert kinds["print.finished"].subjects["template"] == "slug"


class _Facts(BaseModel):
    slug: str


def _spec(
    kind: str = "x.y",
    *,
    facts: type[BaseModel] | None = None,
    subjects: Mapping[str, str] | None = None,
    matchable: Mapping[str, frozenset[str]] | None = None,
    requires_match: frozenset[str] = frozenset(),
) -> EventKindSpec:
    return EventKindSpec(kind, "X", facts, subjects or {}, matchable or {}, requires_match)


def test_a_duplicate_kind_raises() -> None:
    with pytest.raises(EventKindError):
        check_kinds([_spec(), _spec()])


def test_an_unknown_subject_kind_raises() -> None:
    with pytest.raises(EventKindError):
        check_kinds([_spec(subjects={"nonsense": "slug"})])


def test_requires_match_outside_matchable_raises() -> None:
    with pytest.raises(EventKindError):
        check_kinds([_spec(requires_match=frozenset({"status"}))])


def test_a_subject_fact_missing_from_facts_raises() -> None:
    with pytest.raises(EventKindError):
        check_kinds([_spec(facts=_Facts, subjects={"order": "order_id"})])
    assert "x.y" in check_kinds([_spec(facts=_Facts, subjects={"template": "slug"})])


def test_uuid_subjects_are_lower_case() -> None:
    raw = "0A1B2C3D-0000-4000-8000-00000000ABCD"
    for kind in ("printer", "spool", "spool_type", "location"):
        assert SUBJECT_KINDS[kind](raw) == raw.lower()
        with pytest.raises(ValueError):
            SUBJECT_KINDS[kind]("not-a-uuid")


def test_catalog_shape() -> None:
    entry = next(e for e in catalog() if e["kind"] == "order_item.changed")
    assert entry["subjects"] == ["order", "order_item"]
    assert entry["matchable"]["status"] == sorted(entry["matchable"]["status"])
    assert entry["requires_match"] == []
    assert [e["kind"] for e in catalog()] == sorted(e["kind"] for e in catalog())
