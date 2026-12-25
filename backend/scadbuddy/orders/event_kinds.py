"""The event kinds that customers, an order's history and the storefront publish (#11613,
#11615, #11619; `migrations/*_row_events.sql`, `*_shop_events.sql`, `*_access_events.sql`)."""

from __future__ import annotations

from pydantic import BaseModel, ConfigDict

from scadbuddy.core.event_kinds import Area, EventKindSpec, RowFacts, row_event

_SHOP: Area = "Orders and customers"


class CustomerFacts(RowFacts):
    customer_id: str


class ListingFacts(RowFacts):
    listing_id: str
    slug: str | None = None


class StorefrontAccountFacts(RowFacts):
    storefront_account_id: str
    customer_id: str


class OrderLinkFacts(RowFacts):
    order_link_id: str
    order_id: str


class StorefrontMailFacts(RowFacts):
    storefront_mail_id: str
    order_id: str | None = None
    template: str


class MailServerFacts(RowFacts):
    mail_server_id: str


#: What a storefront mail tells the customer (`storefront_mail.template`), less the sign-in
#: code, whose mail raises no event.
MAIL_TEMPLATES = frozenset(
    {"order_link", "revision_ready", "price_ready", "payment_requested", "shipped"}
)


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
    row_event(
        "listing.changed",
        "When a storefront listing changes",
        ListingFacts,
        area=_SHOP,
        about="A listing of the storefront was made, edited, published, taken down or deleted.",
        subjects={"template": "slug"},
    ),
    row_event(
        "listing.published",
        "When a listing is published",
        ListingFacts,
        area=_SHOP,
        about="A listing went live on the storefront.",
        subjects={"template": "slug"},
        actions=("updated",),
    ),
    row_event(
        "listing.unpublished",
        "When a listing is taken down",
        ListingFacts,
        area=_SHOP,
        about="A listing left the storefront: a person took it down, or edited what it sells.",
        subjects={"template": "slug"},
        actions=("updated",),
    ),
    row_event(
        "storefront_account.changed",
        "When a storefront account changes",
        StorefrontAccountFacts,
        area=_SHOP,
        about="A customer's storefront account moved to another customer record. One a customer"
        " makes by signing in is on the bus too, but starts no flow.",
        subjects={"customer": "customer_id"},
    ),
    row_event(
        "order_link.changed",
        "When an order's customer link changes",
        OrderLinkFacts,
        area=_SHOP,
        about="A link that shows a customer their order was made or revoked.",
        subjects={"order": "order_id"},
    ),
    row_event(
        "storefront_mail.sent",
        "When a storefront mail is sent",
        StorefrontMailFacts,
        area=_SHOP,
        about="ScadBuddy mailed a customer about an order.",
        subjects={"order": "order_id"},
        actions=("updated",),
        matchable={"template": MAIL_TEMPLATES},
    ),
    row_event(
        "storefront_mail.failed",
        "When a storefront mail is given up",
        StorefrontMailFacts,
        area=_SHOP,
        about="A mail to a customer could not be sent, and ScadBuddy stopped trying.",
        subjects={"order": "order_id"},
        actions=("updated",),
        matchable={"template": MAIL_TEMPLATES},
    ),
    row_event(
        "mail_server.changed",
        "When the storefront's mail server changes",
        MailServerFacts,
        area=_SHOP,
        about="The mail server that the storefront sends with was set up or removed.",
    ),
]
