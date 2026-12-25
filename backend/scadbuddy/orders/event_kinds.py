"""The event kinds a customer's rows and an order's history publish (#11613, #11615;
`migrations/*_row_events.sql`, `*_shop_events.sql`)."""

from __future__ import annotations

from pydantic import BaseModel, ConfigDict

from scadbuddy.core.event_kinds import EventKindSpec, RowFacts, row_event


class CustomerFacts(RowFacts):
    customer_id: str


class OrderEventFacts(BaseModel):
    model_config = ConfigDict(extra="ignore", frozen=True)

    order_id: str
    #: The line of the order's history (`order_events`), which holds the rest.
    event_id: int
    event_kind: str
    item_id: str | None = None


#: The lines of an order's history that a flow can start on. The others are edits and steps
#: that one of these tells better; they are on the bus too.
ORDER_HISTORY_STARTS: frozenset[str] = frozenset(
    {
        "attachment.added",
        "cost.added",
        "deposit.waived",
        "fulfilment.accepted",
        "fulfilment.recorded",
        "item.added",
        "item.cancelled",
        "item.delivered",
        "message.failed",
        "message.sent",
        "order.created",
        "order.hold",
        "order.release",
        "order.submitted",
        "parts.stock_refused",
        "parts.used",
        "payment.added",
        "payment_request.expired",
        "payment_request.failed",
        "payment_request.opened",
        "print.refused",
        "print.settled",
        "print.started",
        "purchase.recorded",
        "quote.accepted",
        "quote.recorded",
        "revision.answered",
        "revision.sent",
        "shipment.added",
        "source.declined",
        "time.added",
    }
)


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
    EventKindSpec(
        "order.event",
        "When something happens to an order",
        OrderEventFacts,
        {"order": "order_id", "order_item": "item_id"},
        {"event_kind": ORDER_HISTORY_STARTS},
        frozenset({"event_kind"}),
        area="Orders and customers",
        about="An order's history got a line, such as a payment, a shipment, a message or a quote.",
    ),
]
