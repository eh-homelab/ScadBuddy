"""The event kind registry (#10449, spec 2026-12-14 §3.1): each feature's ``EVENT_KINDS``
from its ``scadbuddy/<feature>/event_kinds.py``. A kind names its label, the subjects a
flow trigger may be narrowed to, the facts a trigger's ``match`` may test and the facts
a kind must be matched on. Nothing is listed by hand.

#9516's Activity projector may add fields to ``EventKindSpec``.
"""

from __future__ import annotations

import functools
import re
import uuid
from collections.abc import Callable, Iterable, Mapping
from dataclasses import dataclass, field
from itertools import chain
from typing import Any

from pydantic import BaseModel

from scadbuddy.core.components import feature_exports

EVENT_KINDS_MODULE = "event_kinds"
EVENT_KINDS_ATTR = "EVENT_KINDS"

#: A template slug.
SLUG = r"^[a-z0-9][a-z0-9-]{0,62}$"
#: An order's or a line item's id (text uuids), which a template slug also fits.
ID = r"^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$"


def _slug(value: str) -> str:
    if not re.match(SLUG, value):
        raise ValueError(f"not a template slug: {value!r}")
    return value


def _id(label: str) -> Callable[[str], str]:
    def check(value: str) -> str:
        if not re.match(ID, value):
            raise ValueError(f"not {label}: {value!r}")
        return value

    return check


def _uuid(label: str) -> Callable[[str], str]:
    def check(value: str) -> str:
        try:
            # The registries' ids are lower-case uuids.
            return str(uuid.UUID(value))
        except ValueError:
            raise ValueError(f"not {label}: {value!r}") from None

    return check


#: Each subject kind to the check of its id, which returns the id as stored.
SUBJECT_KINDS: Mapping[str, Callable[[str], str]] = {
    "template": _slug,
    "order": _id("an order id"),
    "order_item": _id("an order item id"),
    "printer": _uuid("a printer id"),
    "spool": _uuid("a spool id"),
    "spool_type": _uuid("a spool type id"),
    "location": _uuid("a location id"),
}


class EventKindError(ValueError):
    pass


@dataclass(frozen=True)
class EventKindSpec:
    """One event kind. ``subjects`` maps each subject kind to the name of the fact that
    holds its id; ``matchable`` maps a fact to the values a ``match`` may list for it."""

    kind: str
    label: str
    facts: type[BaseModel] | None
    subjects: Mapping[str, str] = field(default_factory=dict)
    matchable: Mapping[str, frozenset[str]] = field(default_factory=dict)
    requires_match: frozenset[str] = frozenset()


def check_kinds(specs: Iterable[EventKindSpec]) -> dict[str, EventKindSpec]:
    """The specs by kind. Raises ``EventKindError`` for a repeated kind, an unknown
    subject kind, a ``requires_match`` fact that is not matchable, or a subject fact the
    ``facts`` model lacks."""
    found: dict[str, EventKindSpec] = {}
    for spec in specs:
        if spec.kind in found:
            raise EventKindError(f"two event kinds are registered as {spec.kind!r}")
        if unknown := sorted(set(spec.subjects) - set(SUBJECT_KINDS)):
            raise EventKindError(f"{spec.kind}: no subject kind {', '.join(unknown)}")
        if outside := sorted(spec.requires_match - set(spec.matchable)):
            raise EventKindError(f"{spec.kind}: {', '.join(outside)} required but not matchable")
        if spec.facts is not None:
            missing = sorted(
                {*spec.subjects.values(), *spec.matchable} - set(spec.facts.model_fields)
            )
            if missing:
                raise EventKindError(f"{spec.kind}: facts has no field {', '.join(missing)}")
        found[spec.kind] = spec
    return found


@functools.cache
def event_kinds() -> Mapping[str, EventKindSpec]:
    return check_kinds(chain(*feature_exports(EVENT_KINDS_MODULE, EVENT_KINDS_ATTR)))


def catalog() -> list[dict[str, Any]]:
    """Each kind as a plain dict, sorted by kind."""
    return [
        {
            "kind": spec.kind,
            "label": spec.label,
            "subjects": list(spec.subjects),
            "matchable": {name: sorted(values) for name, values in spec.matchable.items()},
            "requires_match": sorted(spec.requires_match),
        }
        for spec in sorted(event_kinds().values(), key=lambda s: s.kind)
    ]
