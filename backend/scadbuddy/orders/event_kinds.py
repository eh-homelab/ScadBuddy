"""The event kinds a customer's rows publish (#11613; `migrations/*_row_events.sql`)."""

from __future__ import annotations

from scadbuddy.core.event_kinds import EventKindSpec, RowFacts, row_event


class CustomerFacts(RowFacts):
    customer_id: str


EVENT_KINDS: list[EventKindSpec] = [
    row_event(
        "customer.changed",
        "When a customer changes",
        CustomerFacts,
        area="Orders and customers",
        about="A customer was added, edited (contacts and addresses too), archived or restored.",
        subjects={"customer": "customer_id"},
        actions=("created", "updated", "archived", "restored"),
    ),
]
