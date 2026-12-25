"""The event kinds the costing tables publish (#10450, spec 2026-12-14 §3.3). Payloads are
ids only: a flow reads the spool, the type or the setting with its tools."""

from __future__ import annotations

from typing import get_args
from uuid import UUID

from pydantic import BaseModel, ConfigDict

from scadbuddy.core.event_kinds import EventKindSpec
from scadbuddy.filament.models import EventKind

#: The settings `settings_price_publish` (migration `20261205T1145Z_price_book_events_retention`)
#: publishes `price_settings.changed` for.
PRICE_SETTING_NAMES: frozenset[str] = frozenset(
    {
        "price_book_spool_cost",
        "price_book_auto_update",
        "filament_default_cost_per_kg",
        "orders_currency",
    }
)

#: `ams_reading` is booked each time a tray's percent changes while a printer runs, so a
#: trigger may not name it.
_MATCHABLE_LEDGER_KINDS = frozenset(get_args(EventKind)) - {"ams_reading"}


class SpoolChangedFacts(BaseModel):
    model_config = ConfigDict(extra="ignore", frozen=True)

    spool_id: UUID
    event_id: UUID
    event_kind: EventKind


class SpoolTypeChangedFacts(BaseModel):
    model_config = ConfigDict(extra="ignore", frozen=True)

    type_id: UUID | None


class PriceSettingsChangedFacts(BaseModel):
    model_config = ConfigDict(extra="ignore", frozen=True)

    name: str


EVENT_KINDS: list[EventKindSpec] = [
    EventKindSpec(
        "spool.changed",
        "When a spool's record changes",
        SpoolChangedFacts,
        {"spool": "spool_id"},
        {"event_kind": _MATCHABLE_LEDGER_KINDS},
        frozenset({"event_kind"}),
        area="Spools and filament",
        about="A spool's history got an entry: made, loaded, moved, weighed, used or archived.",
    ),
    EventKindSpec(
        "spool_type.changed",
        "When a spool type changes",
        SpoolTypeChangedFacts,
        {"spool_type": "type_id"},
        area="Spools and filament",
        about="A spool type was made, or its cost, material, brand or colour changed.",
    ),
    EventKindSpec(
        "price_settings.changed",
        "When a price setting changes",
        PriceSettingsChangedFacts,
        {},
        {"name": PRICE_SETTING_NAMES},
        area="Settings and sign-in",
        about="A setting that the price book reads changed.",
    ),
]
