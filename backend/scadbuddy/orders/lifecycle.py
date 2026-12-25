"""The order and item lifecycle (#4249, spec 2026-10-18 §3.5; plan Rulings 1-5, 11, 12,
14).

Every transition is one method: it opens a transaction, takes the order's row lock
(:meth:`OrderStore.lock_order`), checks, writes, derives the order's status from its
items and shipments (:func:`derive`), writes the audit line (``order_events``, in the
same transaction, Ruling 12) and, once committed, tells the bus (``order.changed``,
``order_item.changed``; ids and the new status only, §7.1).

``orders.status`` is never written directly past ``accepted`` (Ruling 5): a writer
sets what a person decided (``accepted``, ``cancelled``, ``closed``, the hold flag) and
the rest follows from the rows. A refusal is a :class:`LifecycleError` with a ``slug``
and the offending ids, with no HTTP shape: ``api/orders.py`` maps each to a 409 (or a
404 for a missing row), and ``orders/`` never imports from ``api/``.

On hold (§7.2 as plan Ruling 14 narrows it): every transition that advances the order
(``accept_order``, ``accept_quote``, ``record_fulfilment``, ``claim_print``,
``update_fulfilment``, ``accept_fulfilment``, ``unfulfil_item``, ``add_shipment``,
``update_shipment``, ``close_order``, an item added after acceptance, #5349, the
charges changed after acceptance, #5351, and an accepted item revised after acceptance,
#5350) is refused with ``order_on_hold``; ``release``,
the cancels, a payment and the plain edits go through, so a person can fix what the hold
was for. The print follow (``follow_print``) records what a printer did, on hold too.
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Callable, Collection, Iterable, Mapping, Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from typing import Annotated, Any, Literal
from urllib.parse import urlsplit
from uuid import UUID, uuid4

from psycopg import errors
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, field_validator

from scadbuddy.core.events import EventBus, OrderChanged, OrderItemChanged, emit
from scadbuddy.core.pg_events import mark_visitor
from scadbuddy.core.secrets import Kek
from scadbuddy.inventory.core_client import unavailable
from scadbuddy.inventory.models import RecostedItem, RecostResult
from scadbuddy.inventory.stock import BadQuantity, estimate_unit_cost
from scadbuddy.orders.models import (
    INVOICE_LINE_SOURCE_PREFIX,
    OPEN_FOR_EDITS,
    PURCHASE_SOURCE_PREFIX,
    REVISION_ROLES,
    SHOWN_IMAGES,
    TAKES_ITEMS,
    Actor,
    AddressInput,
    AddressSnapshot,
    Approval,
    ArchiveCopyMedia,
    Attachment,
    AttachmentKind,
    AttachmentPatch,
    AttachmentRole,
    ChargeInput,
    ColourSlot,
    ContactInput,
    CostEntry,
    CostEntryInput,
    Fulfilment,
    FulfilmentPurpose,
    ItemStatus,
    LibraryFileRef,
    MachineRateBreakdown,
    Money,
    Order,
    OrderItem,
    OrderItemSource,
    OrderStatus,
    Outcome,
    Payment,
    PurchaseRecordInput,
    PurchaseSource,
    PurchaseUpdateInput,
    Quote,
    QuoteLine,
    Reference,
    RequotePrice,
    Revision,
    Shipment,
    ShipmentItem,
    SubmitAddress,
    TimeEntry,
    TimeEntryInput,
)
from scadbuddy.orders.money import (
    NO_RULES,
    OrderRules,
    deposit_for,
    handling_minor,
    skipped_for_currency,
    tax_base,
    tax_minor,
)
from scadbuddy.orders.parts import (
    ItemPart,
    ItemPartRow,
    PartNotFoundError,
    PartStore,
    rule_parts,
)
from scadbuddy.orders.pricing import Plate, Priced, to_minor
from scadbuddy.orders.reference import ResolvedReference
from scadbuddy.orders.revisions import RevisionAnswerInput
from scadbuddy.orders.stock_start import (
    FULFIL_ORDER_ITEM,
    RECOST_LOT,
    StockStarter,
    WorkflowAccepted,
    WorkflowRefused,
)
from scadbuddy.orders.store import (
    LIFECYCLE_CHARGES,
    MAIL_QUEUED,
    UNSET,
    Conn,
    OrderNotFoundError,
    OrderStore,
    QuoteBasis,
    UnsetType,
    fulfilment_subject,
    item_subject,
    order_subject,
    quote_file_keys,
    revision_subject,
)
from scadbuddy.orders.storefront.accounts import (
    account_email,
    attach_order,
    relink_account,
    submitting_customer,
)
from scadbuddy.orders.storefront.addresses import EmailInvalidError, check_address
from scadbuddy.orders.storefront.customers import customer_actor
from scadbuddy.orders.storefront.links import (
    LinkState,
    link_state,
    live_link,
    revoke_order_links,
)
from scadbuddy.orders.storefront.mail import (
    MailEvent,
    OrderMail,
    issue_link,
    order_mail,
    queue_mail,
    storefront_mail_covers,
)
from scadbuddy.orders.totals import balance_due, has_standing_balance, totals_of
from scadbuddy.payments import store as payments
from scadbuddy.payments.models import (
    EventOutcome,
    HostedRequest,
    PaymentRequestKind,
    PaymentRequestView,
    ProviderEvent,
)
from scadbuddy.payments.provider import EventTooEarlyError
from scadbuddy.print_library.ids import is_native_id
from scadbuddy.store.refs import BlobRefs

logger = logging.getLogger(__name__)

#: The states a person's decision has ended (nothing else may move).
ENDED: frozenset[OrderStatus] = frozenset({"closed", "cancelled"})
#: The payment requests a customer's approval can still be captured for (#4959), and so
#: the ones a cancel ends.
CAPTURABLE: frozenset[str] = frozenset({"open", "failed"})
#: The states past a person's acceptance, which `derive` writes.
DERIVED: frozenset[OrderStatus] = frozenset({"accepted", "in_production", "ready", "shipped"})
#: An item nothing more happens to.
SETTLED: frozenset[ItemStatus] = frozenset({"fulfilled", "cancelled"})
#: The item states a fulfilment attempt may be recorded in (phase 1, Ruling 4), and a
#: print started in (§5.4).
FULFILLABLE: frozenset[ItemStatus] = frozenset({"approved", "failed"})
#: The print path's states (§5.4, #4719): its run's attempt is open, and the item follows
#: the run. An attempt is edited and accepted by hand in them too, which is how a print
#: whose end the follow could not read is settled.
PRINTING: frozenset[ItemStatus] = frozenset({"queued", "printing", "printed"})

#: The ``blob_refs`` holder kind of a print attempt's sliced file (§6.1's
#: ``order_item_fulfilment:<id>``); the holder id is the attempt's id. Never released:
#: the file is the attempt's provenance.
FULFILMENT_HOLDER = "order_item_fulfilment"

#: The ``blob_refs`` holder kind of a slice quote's sliced files (#4250 Ruling 3, §3.4's
#: ``order_item_quote:<id>``); the holder id is the quote's id.
QUOTE_HOLDER = "order_item_quote"
#: How long one ``order_item_quote`` run may take (the kind's ``run_timeout``), and so
#: the reaper's grace: a ref younger than this may belong to a run about to insert its
#: row (Ruling 3).
QUOTE_TIMEOUT = timedelta(minutes=30)


#: How long a provider's fee that arrived before its payment is sent back for a retry
#: (#4958); after it, the fee is recorded as ignored.
FEE_RETRY_WINDOW = timedelta(hours=24)


class LifecycleError(Exception):
    """A transition the record refuses: ``slug`` names why (the problem type's last
    segment), ``items``, ``shipments`` and ``sources`` the rows in the way."""

    def __init__(
        self,
        slug: str,
        message: str,
        *,
        items: Sequence[str] = (),
        shipments: Sequence[str] = (),
        sources: Sequence[str] = (),
        not_found: bool = False,
        unprocessable: bool = False,
    ) -> None:
        super().__init__(message)
        self.slug = slug
        self.items = list(items)
        self.shipments = list(shipments)
        #: The request items' sources in the way (#6133: the purchases still pending).
        self.sources = list(sources)
        #: The row the call names is not there: a 404 rather than a 409.
        self.not_found = not_found
        #: The body names something that cannot be (a slot the item lacks, a filament
        #: not in the book): a 422 on the field ``slug`` names, rather than a 409.
        self.unprocessable = unprocessable


class ClaimRefusedError(LifecycleError):
    """A retry's claim, with no run attached, that may no longer start its print
    (``Lifecycle.claim_print``). Nothing is written: whether a print of its request
    already exists decides between attaching it and releasing the claim
    (``orders/printing.py`` ``print_item``)."""

    def __init__(self, claim: Fulfilment, refusal: LifecycleError) -> None:
        super().__init__(refusal.slug, str(refusal), items=refusal.items)
        self.claim = claim


# -- what a person sends (the routes' bodies, Ruling 12: no author, no status) ------------


class ManualQuoteInput(BaseModel):
    """A typed price (§3.4's last amendment, Ruling 1): one `manual` line."""

    model_config = ConfigDict(extra="forbid")

    unit_price_minor: Money = Field(ge=0)
    label: str = Field(default="Quoted by hand", min_length=1, max_length=200)


class FulfilmentInput(BaseModel):
    """An attempt and its outcome, by hand (§6.1, Ruling 3)."""

    model_config = ConfigDict(extra="forbid")

    quantity: int = Field(ge=0)
    outcome: Outcome
    failure_reason: str | None = None
    started_at: datetime | None = None
    finished_at: datetime | None = None
    notes: str = ""
    #: A Bambuddy archive this attempt is (#4251, "Attach to order item" on a print's
    #: page): its facts are copied as a print's are (§8.2). Read when an attempt is
    #: recorded; an edit leaves the attempt's archives as they are.
    archive_id: int | None = Field(default=None, ge=1)


class FulfilLine(BaseModel):
    """One item of a bulk fulfil (#4955, order operations spec 2026-11-07 §4.2): how many
    of it were made."""

    model_config = ConfigDict(extra="forbid")

    item_id: str = Field(min_length=1, max_length=64)
    quantity: int = Field(ge=1)


def _refuse_revision_role(role: AttachmentRole) -> None:
    """A `render` or a `test_print` is a design revision's file (storefront spec §4),
    never an order's, an item's or an attempt's."""
    if role in REVISION_ROLES:
        raise LifecycleError(
            "role",
            f"a {role} file is a design revision's: attach it to the revision",
            unprocessable=True,
        )


def _distinct_lines(items: list[ShipmentItem]) -> list[ShipmentItem]:
    """One line per item: a second line for the same item would hit the shipment
    items' primary key, a 500 where the sender deserves a 422."""
    seen: set[str] = set()
    for line in items:
        if line.order_item_id in seen:
            raise ValueError(f"item {line.order_item_id} is listed twice")
        seen.add(line.order_item_id)
    return items


class ShipmentInput(BaseModel):
    """A shipment (§6.3): what went, how, and to which address (the order's snapshot
    when none is given)."""

    model_config = ConfigDict(extra="forbid")

    carrier: str | None = None
    service: str | None = None
    tracking: str | None = None
    shipped_at: datetime | None = None
    address: AddressSnapshot | None = None
    cost_minor: Money | None = None
    notes: str = ""
    items: list[ShipmentItem] = Field(default_factory=list)

    _lines = field_validator("items")(_distinct_lines)


class ShipmentEdit(BaseModel):
    """`PATCH …/shipments/{shipment}`: only what is sent changes. A field left out
    keeps the shipment's value (``model_fields_set`` tells), so an edit that adds a
    tracking number never clears the carrier or the lines; ``items`` replaces the
    lines whole when sent."""

    model_config = ConfigDict(extra="forbid")

    carrier: str | None = None
    service: str | None = None
    tracking: str | None = None
    shipped_at: datetime | None = None
    address: AddressSnapshot | None = None
    cost_minor: Money | None = None
    notes: str | None = None
    items: list[ShipmentItem] | None = None

    _lines = field_validator("items")(
        lambda items: None if items is None else _distinct_lines(items)
    )


class SubmitInput(BaseModel):
    """A visitor's submit of its cart (#5283, spec §5.5): who it is, where the mail goes,
    the shipping option and, when that ships, the address. ``email`` is one address
    (`check_address`). ``account_id`` comes only from the CRUD side's session lookup
    (`api/crud_storefront.py` `store_account`), never from a body."""

    model_config = ConfigDict(extra="forbid")

    name: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=200)]
    email: str = Field(max_length=254)
    shipping_option_id: str | None = None
    address: SubmitAddress | None = None
    account_id: str | None = None


@dataclass(frozen=True)
class FirmLine:
    """A storefront cart line's firm price at checkout (#6153): the storefront's slice
    price of the line's variant, which the CRUD side read by the variant's key
    (``orders/storefront/line_prices.py``), never from the browser. One unit's lines and
    prices; the quote is for the item's quantity."""

    lines: tuple[QuoteLine, ...]
    unit_cost_minor: Money
    unit_price_minor: Money
    currency: str
    printer: str | None = None
    #: The slice's plates (`Plate` as JSON), which job cost reads; empty when the slice's
    #: seconds or grams are not known, so they read as unknown, never as zero.
    plates: tuple[dict[str, Any], ...] = ()
    #: The machine rate's parts the slice price was priced at (#5774), as its row keeps
    #: them; None for the book's rate, or a row written before it kept them.
    machine_rate_breakdown: MachineRateBreakdown | None = None
    #: The print setup the slice priced with (#9086, ``quote.print_setup``) and its
    #: settings per slot (``part_settings.dumped``), which the quote records as a slice
    #: quote does, so the item's print opens on them. None when not known.
    choices: dict[str, Any] | None = None
    part_settings: dict[str, dict[str, Any]] | None = None


class OrderEdit(BaseModel):
    """`PATCH /orders/{id}`: notes and the due date in any open state; the addresses
    and the typed charges, replaced whole (the auto tax row stays, ``_typed``), while
    `draft` or `quoted`."""

    model_config = ConfigDict(extra="forbid")

    notes: str | None = None
    due_at: datetime | UnsetType | None = UNSET
    shipping_address_id: str | UnsetType | None = UNSET
    billing_address_id: str | UnsetType | None = UNSET
    charges: list[ChargeInput] | None = None


@dataclass(frozen=True)
class LabourRate:
    """``pricing_labour_rate_per_hour`` and the shop's ``orders_currency`` it is in."""

    per_hour: Decimal
    currency: str


@dataclass(frozen=True)
class UsdRate:
    """``pricing_usd_rate`` (one USD in the shop's currency) and the shop's
    ``orders_currency`` it is in (job cost spec §4.4)."""

    per_usd: Decimal
    currency: str

    def factor(self, currency: str) -> Decimal | None:
        """One USD in ``currency``: 1 for USD, the rate for the shop's currency, else
        ``None``, since no stored rate reaches a third currency."""
        if currency == "USD":
            return Decimal(1)
        return self.per_usd if currency == self.currency else None


@dataclass(frozen=True, kw_only=True)
class NewItem:
    """One item to add (`Lifecycle.add_items`): what every kind has."""

    quantity: int
    title: str | None = None
    notes: str = ""
    sku: str | None = None
    #: The Bambuddy archives a past print's item is taken from (#4777); a model or
    #: library file item's only.
    origin_archive_ids: tuple[int, ...] = ()


@dataclass(frozen=True, kw_only=True)
class NewModelItem(NewItem):
    resolved: ResolvedReference
    output_id: str | None = None
    #: The parameter names a storefront listing offered (#5282); None for any other add.
    storefront_offered: tuple[str, ...] | None = None


@dataclass(frozen=True, kw_only=True)
class NewLibraryItem(NewItem):
    file: LibraryFileRef
    #: The slots a storefront line's customer chose (#6710 §10.1), from 0: each with its
    #: colour and its price-book filament. Empty for a back-office add, whose slots come
    #: from its first quote (`library_colours`).
    colours: tuple[ColourSlot, ...] = ()


@dataclass(frozen=True, kw_only=True)
class NewCustomItem(NewItem):
    title: str
    unit_price_minor: int
    requires_printing: bool = False
    #: Whether the price is accepted as it is saved; None is the order's default
    #: (`Lifecycle.price_accepted`).
    accept: bool | None = None


@dataclass(frozen=True, kw_only=True)
class NewRequestItem(NewItem):
    title: str


@dataclass
class _Change:
    """What one transition did, told after commit."""

    order: Order
    items: list[tuple[OrderItem, int | None]] = field(default_factory=list)
    #: The quotes whose sliced-file holder §3.4 releases, dropped once committed.
    released: list[str] = field(default_factory=list)
    #: Released by a cancel or a close: dropped, under the orders' locks, only while that
    #: still holds when the drop runs, so a reopen keeps the holds it took (§3.5 "Undo").
    ended: bool = False


@dataclass
class InTransaction:
    """A transition run in the caller's transaction on ``conn`` (as a savepoint): what it
    changed waits in ``changes`` until the caller's `Lifecycle.tell`, once that
    transaction commits. The storefront's customer writes run so, in one transaction with
    their ``Idempotency-Key``'s ledger row (`crud/idempotency.py` `idempotent_write`)."""

    conn: Conn
    changes: list[_Change] = field(default_factory=list)


def _covered(items: Iterable[OrderItem], shipments: Iterable[Shipment]) -> list[str]:
    """The fulfilled items no shipment covers in full (§6.3)."""
    shipped: dict[str, int] = {}
    for shipment in shipments:
        for line in shipment.items:
            shipped[line.order_item_id] = shipped.get(line.order_item_id, 0) + line.quantity
    return [
        item.id
        for item in items
        if item.status == "fulfilled" and shipped.get(item.id, 0) < item.quantity
    ]


def derive(
    order: Order,
    items: Sequence[OrderItem],
    shipments: Sequence[Shipment],
    attempted: Collection[str] = (),
) -> OrderStatus:
    """The order's status from its rows (§3.5's close rule, Ruling 5). Pure.

    Before `accepted` and once ended, the status is what was written. Past it:
    `ready` when every item is settled and at least one is fulfilled, `shipped` when
    the shipments cover every fulfilled item, `in_production` when any item is
    `queued` or beyond or has a fulfilment attempt (``attempted``: the ids with one)
    and not every item is settled, which is §3.5's "any item past `approved`" (plan
    Ruling 4, widened by the print path, #4719); else `accepted`.
    """
    if order.status not in DERIVED:
        return order.status
    settled = all(item.status in SETTLED for item in items)
    fulfilled = [item for item in items if item.status == "fulfilled"]
    if settled and fulfilled:
        return "ready" if _covered(fulfilled, shipments) else "shipped"
    if any(item.id in attempted or item.status in PRINTING for item in items):
        return "in_production"
    return "accepted"


def _charge_line(charge: ChargeInput) -> dict[str, Any]:
    """A charge as an audit row holds it: its kind, label and signed amount."""
    return {"kind": charge.kind, "label": charge.label, "amount_minor": charge.amount_minor}


#: The longest `purchase` charge label (``ChargeInput.label``).
_LABEL_CHARS = 200


def purchase_label(source: PurchaseSource) -> str:
    """A `purchase` charge's label (#6133, spec 2026-11-13 §10.2): "Bought for your
    project: " and the customer's note, or the link's host without one, cut to 200
    characters."""
    named = " ".join(source.note.split()) or (urlsplit(source.url).hostname or source.url)
    return f"Bought for your project: {named}"[:_LABEL_CHARS]


def item_open(order: Order, quotes: Iterable[Quote]) -> bool:
    """Whether an item's design, quantity and price may still change: while the order is
    `draft` or `quoted`, and past it while the item has no accepted quote, which only an
    item added after acceptance can lack (#5349). An accepted price stays pinned; an item
    revised after acceptance takes a new one through :func:`requote_open` (#5350)."""
    if order.status in OPEN_FOR_EDITS:
        return True
    return order.status in TAKES_ITEMS and not any(quote.accepted for quote in quotes)


#: The kinds that never take a design revision: a custom item names nothing (#4954), a
#: library file item names its file (#5544).
NO_REVISIONS: frozenset[str] = frozenset({"custom", "library_file"})


def has_design(item: OrderItem) -> bool:
    """Whether the item names something to slice and print: a template reference, or a
    library file (#5544)."""
    return item.reference is not None or item.library_file is not None


#: The states an accepted item goes back to `draft` from when it is revised after
#: acceptance (#5350): it waits for a quote of its new design. `queued` and `printing`
#: refuse the revision (`print_in_flight`); a settled item refuses it too.
REQUOTED: frozenset[ItemStatus] = frozenset({"quoted", "approved", "printed", "failed"})


def stale_attempt(
    attempt: Fulfilment, quotes: Iterable[Quote], revisions: Iterable[Revision]
) -> bool:
    """Whether a production attempt printed a revision earlier than the one the accepted
    quote prices: an earlier design (#5350), so it is never accepted
    (`fulfilment_stale`). A test print's attempt, a quote that names no revision and an
    item with no accepted quote say nothing. The order detail marks such an attempt
    ``stale`` by this same rule (#5592).

    The order is the revisions' numbers, never a wall-clock time: a production attempt
    names the item's current revision when it is recorded or claimed, under the order's
    row lock (``OrderStore.insert_fulfilment``). Two ``created_at`` values from two
    transactions are not ordered when the clock steps back between them (#5704). An
    attempt that names no revision was made before the item had one."""
    if attempt.purpose != "production":
        return False
    accepted = next((q for q in quotes if q.accepted), None)
    if accepted is None or accepted.revision_id is None:
        return False
    numbers = {r.id: r.number for r in revisions}
    priced = numbers.get(accepted.revision_id)
    if priced is None:
        return False
    printed = None if attempt.revision_id is None else numbers.get(attempt.revision_id)
    return printed is None or printed < priced


def requote_open(order: Order, item: OrderItem, quotes: Iterable[Quote]) -> bool:
    """Whether the item takes a new design revision, a quote and a quote's acceptance:
    while :func:`item_open`, and past `quoted` while it was revised after acceptance
    (#5350, ``revised_after_acceptance``). Its old accepted quote stands until a quote of
    the new design is accepted. Its quantity stays pinned."""
    if item_open(order, quotes):
        return True
    return order.status in TAKES_ITEMS and item.revised_after_acceptance


def settings_requote_open(
    order: Order, item: OrderItem, quotes: Iterable[Quote], attempts: Iterable[Fulfilment]
) -> bool:
    """Whether an accepted item takes a settings-only re-quote (#9091): a `slice` quote of
    its agreed design with other slicer settings, and that quote's acceptance. Settings are
    no design change, so any kind of item takes one (a library file item too), with no
    revision. It needs an `accepted`, `in_production` or `ready` order, an accepted quote,
    an item that is `approved` or `failed` (so no print of it runs), and no accepted
    production attempt: an accepted attempt's units are goods of the agreed setup, as
    `item_partly_fulfilled` holds for a design (#5592). A recorded attempt that is not
    accepted locks nothing. The accepted quote keeps the order's total until the new one
    is accepted. That acceptance makes the item `approved`, as every accept does
    (`_accept_quote`), so a `failed` item's next print is its first on the new quote."""
    return (
        order.status in TAKES_ITEMS
        and item.status in FULFILLABLE
        and any(quote.accepted for quote in quotes)
        and not any(a.purpose == "production" and a.accepted_at for a in attempts)
    )


def _settle_open(items: Sequence[OrderItem]) -> OrderStatus:
    """`draft` or `quoted` (§3.5): quoted once every item not cancelled is approved."""
    open_items = [item for item in items if item.status != "cancelled"]
    return "quoted" if open_items and all(i.status == "approved" for i in open_items) else "draft"


def _plain(percent: Decimal) -> str:
    """A percent as a label shows it: no trailing zeros, no exponent (7.50 is 7.5)."""
    return format(percent.normalize(), "f")


def _parts_detail(parts: Sequence[ItemPart]) -> list[dict[str, Any]]:
    return [{"item_id": p.item_id, "per_unit": p.per_unit} for p in parts]


def _minor(value: Decimal) -> str:
    """A cost in minor units as an event's detail keeps it: a decimal string, no trailing
    zeros, no exponent."""
    return format(value.normalize(), "f")


#: What a stock workflow does to its items (`FulfilOrderItem`'s ``op``).
StockOp = Literal["fulfil", "accept", "unfulfil"]


@dataclass
class StockStep:
    """`Lifecycle.stock_commit`'s answer: the Go calls to make (``key``, the part's
    ``item_id``, ``qty``, ``order_item_id``) and the attempts it accepted; or the other
    open workflow to wait for; or ``reread``, the quantities changed since they were read."""

    calls: list[dict[str, Any]] = field(default_factory=list)
    attempts: list[str] = field(default_factory=list)
    wait_for: str | None = None
    reread: bool = False
    #: The step committed before (a retry after its commit): ``calls`` are what it found.
    done: bool = False


def lifecycle_problem(error: LifecycleError) -> dict[str, Any]:
    """A refusal as a stock workflow fails with it (R-K1-32): the problem's members, which
    `lifecycle_error` reads back on the route's side."""
    return {
        "code": error.slug,
        "status": 404 if error.not_found else 422 if error.unprocessable else 409,
        "detail": str(error),
        "items": error.items,
        "shipments": error.shipments,
        "sources": error.sources,
        "not_found": error.not_found,
        "unprocessable": error.unprocessable,
    }


def lifecycle_error(problem: Mapping[str, Any]) -> LifecycleError:
    return LifecycleError(
        str(problem.get("code", "")),
        str(problem.get("detail", "")),
        items=problem.get("items") or (),
        shipments=problem.get("shipments") or (),
        sources=problem.get("sources") or (),
        not_found=bool(problem.get("not_found")),
        unprocessable=bool(problem.get("unprocessable")),
    )


def _moved_part(result: Mapping[str, Any], *, taken: bool) -> dict[str, Any]:
    """One part of a `parts.used` (``taken``) or `parts.returned` event, from Go's answer
    to its `Take` or `GiveBack`: the count, the moves' amount (a take's as a cost, so
    above 0) and, for a take, whether some of it is of unknown cost."""
    moves = (result.get("body") or {}).get("moves") or []
    total = sum((Decimal(str(m["amount_minor"])) for m in moves), Decimal(0))
    part: dict[str, Any] = {
        "item_id": result["item_id"],
        "count": int(Decimal(str(result["qty"]))),
        "amount_minor": _minor(-total if taken else total),
    }
    if taken:
        part["cost_unknown"] = any(m.get("cost_unknown") for m in moves)
    return part


#: The most one order item may take of one part: `order_item_parts.used` is an `integer`.
MAX_USED = 2**31 - 1


def check_submitted(order: Order) -> None:
    """``order_not_submitted`` for a storefront draft (#5282, storefront spec §6.3): the
    visitor's cart, which nobody quotes, accepts, holds, cancels or prints. A quote is
    never written or accepted on it, whoever asks; the draft sweep alone removes it."""
    if order.unsubmitted:
        raise LifecycleError("order_not_submitted", f"{order.label} is not yet submitted")


def check_visitors_cart(order: Order, by: Actor) -> None:
    """``order_not_submitted`` when anyone but the visitor sets a cart's shipping option or
    charges (#5281): the back office never acts on a visitor's cart; the storefront sets
    them as the visitor."""
    if order.unsubmitted and by.kind != "visitor":
        raise LifecycleError("order_not_submitted", f"{order.label} is not yet submitted")


def price_accepted(order: Order, accept: bool | None) -> bool:
    """Whether a custom item's typed price is accepted as it is saved: ``accept`` as
    given, and unset the order's default, true on a `back_office` order and false on a
    `storefront` one, whose customer accepts it (#5283, storefront spec §4.5)."""
    return order.source != "storefront" if accept is None else accept


@dataclass(frozen=True)
class StockCall[T]:
    """A stock write's workflow, ready to start (#8795): the checks ran, and only the start
    and the wait are left. ``read`` turns the workflow's answer into the write's own."""

    workflow: str
    id: str
    arg: dict[str, Any]
    read: Callable[[Any], T]
    #: True: a refusal is raised as the `LifecycleError` it was; else as `WorkflowRefused`.
    as_lifecycle: bool = True

    def refusal(self, refused: WorkflowRefused) -> Exception:
        return lifecycle_error(refused.problem) if self.as_lifecycle else refused


@dataclass(frozen=True)
class Ready[T]:
    """A stock write that started no workflow: its answer, committed already (an accept
    that does not fulfil its item)."""

    value: T


class Lifecycle:
    def __init__(
        self,
        store: OrderStore,
        bus: EventBus | None,
        refs: BlobRefs | None = None,
        rules: Callable[[], OrderRules] = lambda: NO_RULES,
        starter: StockStarter | None = None,
    ):
        self.store = store
        self.bus = bus
        #: The slice quotes' holds (#4250 Ruling 3); None where nothing holds a file.
        self.refs = refs
        #: The shop's money rules (#5281: tax, deposits, shipping options), read when a
        #: transition needs them, so a settings change applies to the next one.
        self.rules = rules
        #: An item's parts and the models' rules (#5543): the items it takes when it is
        #: fulfilled.
        self.parts = PartStore(store)
        #: What starts the stock workflows (#6949 K1 Task 16): a fulfil, an accept that
        #: fulfils, an unfulfil and a re-cost move stock through Go's activities in
        #: `workflows/order_stock.py`. Set by ``OrdersComponent``; None answers 503.
        self.starter = starter
        #: The payment providers offered (#4957, ``payments/registry.py``): a default
        #: provider not among them is no provider. Set by ``OrdersComponent``.
        self.offered_providers: frozenset[str] = frozenset()
        #: Whether the running mail config has a host and a sender (#5283), read when a
        #: transition would mail the customer; False queues no order mail. Set by
        #: ``OrdersComponent``.
        self.mail_ready: Callable[[], bool] = lambda: False
        #: Called after a commit that queued mail (`StorefrontMail.kick`).
        self.on_mail: Callable[[], None] = lambda: None
        #: The CRUD service's KEK, which seals an order link's token (#5283); None makes
        #: no link. Set by ``OrdersComponent``.
        self.kek: Kek | None = None

    # -- the frame every transition runs in -------------------------------------------

    def _release(self, quote_ids: Iterable[str]) -> None:
        """Drop the holders §3.4 releases, after the commit that released them (a drop
        before a rollback would lose bytes a quote still names). A drop that fails is
        logged: `reap_quote_holds` drops it within a prune interval."""
        if self.refs is None:
            return
        for quote_id in quote_ids:
            try:
                self.refs.drop_holder(QUOTE_HOLDER, quote_id)
            except Exception:
                logger.exception("could not release a quote's sliced file", extra={"id": quote_id})

    def _hold(self, conn: Conn, quotes: Iterable[Quote]) -> None:
        """Take the holders §3.4 keeps again for quotes that stand once more (a reopened
        item or order), in the reopen's own transaction, so a reopen never commits
        without them; a rollback leaves none. A sliced file the sweep took meanwhile
        stays gone: the hold keeps nothing, and the item needs a new quote."""
        self.store.hold_quote_files(conn, QUOTE_HOLDER, list(quotes))

    def _standing(self, conn: Conn, item_id: str) -> list[Quote]:
        """The quotes §3.4 keeps a file for: the accepted one and the newest unaccepted."""
        quotes = self.store.quotes(item_id, conn=conn)
        accepted = [q for q in quotes if q.accepted]
        pending = [q for q in quotes if not q.accepted]
        newest = max(pending, key=lambda q: (q.created_at, q.id), default=None)
        return accepted + ([newest] if newest is not None else [])

    def _quote_ids(self, conn: Conn, item_ids: Iterable[str]) -> list[str]:
        return [quote.id for item_id in item_ids for quote in self.store.quotes(item_id, conn=conn)]

    def _release_ended(self, quote_ids: Sequence[str]) -> None:
        """A cancel's or a close's release: only the quotes still released when it runs,
        under their orders' locks (`OrderStore.drop_released_holds`), so a reopen that
        took the holds again keeps them. A failure is logged: the reaper drops them."""
        if self.refs is None or not quote_ids:
            return
        try:
            self.store.drop_released_holds(QUOTE_HOLDER, quote_ids)
        except Exception:
            logger.exception("could not release an ended item's quotes; the reaper drops them")

    def _told(self, change: _Change) -> None:
        if MAIL_QUEUED.get():
            MAIL_QUEUED.set(False)
            self.on_mail()
        if change.ended:
            self._release_ended(change.released)
        else:
            self._release(change.released)
        cart = change.order.unsubmitted
        emit(
            self.bus,
            OrderChanged(order_id=change.order.id, status=change.order.status, cart=cart),
        )
        for item, attempt in change.items:
            emit(
                self.bus,
                OrderItemChanged(
                    order_id=change.order.id,
                    item_id=item.id,
                    status=item.status,
                    attempt=attempt,
                    cart=cart,
                ),
            )

    def _tell(self, change: _Change, within: InTransaction | None) -> None:
        """``change`` told now, or kept for the caller's `tell` when ``within`` its
        transaction."""
        if within is None:
            self._told(change)
        else:
            within.changes.append(change)

    def tell(self, within: InTransaction) -> None:
        """Tell the bus what the transitions run ``within`` the caller's transaction
        changed, once that has committed."""
        for change in within.changes:
            self._told(change)
        within.changes.clear()

    def told(self, order: Order, items: Sequence[OrderItem] = ()) -> None:
        """Tell the bus of a transition that ran in the caller's transaction (``conn``),
        once that has committed: ``order`` as the caller read it inside that transaction
        (so a later change, a submit among them, never colours the event), and ``items``."""
        self._told(_Change(order, [(item, None) for item in items]))

    def _lock(self, conn: Conn, order_id: str) -> Order:
        try:
            return self.store.lock_order(conn, order_id)
        except OrderNotFoundError:
            raise LifecycleError(
                "order_not_found", f"no order {order_id}", not_found=True
            ) from None

    def _not_a_cart(self, order_id: str, conn: Conn | None = None) -> None:
        """:func:`check_submitted` before anything is written (``ensure_revision``'s
        repair among them), so a refusal on a cart writes nothing. The caller checks
        again under the order's lock. ``conn`` reads on the caller's connection."""
        found = self.store.order(order_id, conn=conn)
        if found is not None:
            check_submitted(found)

    def _item_of(self, conn: Conn, order: Order, item_id: str) -> OrderItem:
        item = self.store.item(item_id, conn=conn)
        if item is None or item.order_id != order.id:
            raise LifecycleError(
                "item_not_found", f"no item {item_id} of order {order.label}", not_found=True
            )
        return item

    @staticmethod
    def _not_on_hold(order: Order) -> None:
        if order.on_hold:
            raise LifecycleError("order_on_hold", f"order {order.label} is on hold")

    @staticmethod
    def _not_ended(order: Order) -> None:
        if order.status in ENDED:
            raise LifecycleError(f"order_{order.status}", f"order {order.label} is {order.status}")

    @staticmethod
    def _visitors_cart(conn: Conn, order: Order, visitor_id: str | None) -> None:
        """For a visitor's write (#5282): `order_not_found` unless ``order`` is the
        unsubmitted cart of the visitor row ``visitor_id``, so another visitor's cart, or
        one submitted meanwhile, reads as no order. The transaction's row events say that a
        visitor wrote it (`mark_visitor`). None checks nothing."""
        if visitor_id is None:
            return
        if order.storefront_visitor_id != visitor_id or not order.unsubmitted:
            raise LifecycleError("order_not_found", f"no order {order.id}", not_found=True)
        mark_visitor(conn)

    def _mail(self, conn: Conn, order: Order, event: MailEvent, **context: Any) -> None:
        """Queue ``event``'s mail to the customer in the transition's transaction, only
        when ScadBuddy covers it (`storefront_mail_covers`: a live order link and a ready
        mail config, a host and a sender, #5283); otherwise nothing, and it stays #5660's
        plugin's job. The mail goes to the link's address and names the link, whose token it
        carries. Sent after the commit (``on_mail``)."""
        if not storefront_mail_covers(conn, order.id, event, ready=self.mail_ready()):
            return
        link = live_link(conn, order.id)
        assert link is not None
        queue_mail(
            conn,
            event,
            link.sent_to,
            {"order": order.label, "link_id": link.id, **context},
            order.id,
        )

    def _event(self, conn: Conn, order: Order, by: Actor, kind: str, **detail: Any) -> None:
        self.store.insert_event(conn, order.id, by, kind, detail)

    def _rederive(self, conn: Conn, order: Order, by: Actor) -> Order:
        """The status the rows now say, written when it moved, on the audit line."""
        items = self.store.items(order.id, conn=conn)
        if order.status in OPEN_FOR_EDITS:
            status = _settle_open(items)
        elif order.status in DERIVED:
            attempted = {item.id for item in items if self.store.fulfilments(item.id, conn=conn)}
            status = derive(order, items, self.store.shipments(order.id, conn=conn), attempted)
        else:
            return order
        if status == order.status:
            return order
        moved = self.store.set_order_status(conn, order.id, status)
        self._event(conn, order, by, "order.status", from_status=order.status, to=status)
        return moved

    def _retax(self, conn: Conn, order: Order, by: Actor, rules: OrderRules | None = None) -> None:
        """The order's auto tax row (#5281, storefront spec §9) as its rows now say, on an
        order `draft` through `ready`: ``orders_tax_percent`` of the items' subtotal, plus
        the shipping charges with ``orders_tax_shipping``, rounded half up. None at 0
        percent, at an amount of 0, or while a typed `tax` charge stands. A shipped or
        ended order's row stays as it was. Each transition that changes the items, their
        quotes or the charges calls it once, before it rederives (`reopen_item` after,
        since its rederive can leave `shipped`); ``rules`` is the
        transition's one read of them, when it has one. At 0 percent with no auto row
        there is nothing to do. Past acceptance, a total that grew past a deposit that paid
        it whole opens the balance request (``_regate_balance``)."""
        if order.status not in OPEN_FOR_EDITS | TAKES_ITEMS:
            return
        rules = self.rules() if rules is None else rules
        charges = self.store.charges(order.id, conn=conn)
        typed = [charge for charge in charges if not charge.auto]
        if rules.tax_percent > 0 or len(typed) < len(charges):
            amount = 0
            if rules.tax_percent > 0 and not any(charge.kind == "tax" for charge in typed):
                items = totals_of(self.store, conn, order.id).subtotal_minor
                base = tax_base(items, typed, tax_shipping=rules.tax_shipping)
                amount = tax_minor(base, rules.tax_percent)
            self.store.set_auto_tax(
                conn,
                order.id,
                label=f"Tax {_plain(rules.tax_percent)}%",
                amount_minor=amount or None,
            )
        self._regate_balance(conn, order, by)

    # -- orders (§3.2) --------------------------------------------------------------------

    def create_order(
        self,
        customer_id: str,
        by: Actor,
        *,
        currency: str,
        notes: str = "",
        due_at: datetime | None = None,
    ) -> Order:
        """A draft order, pointing at the customer's default addresses (Ruling 11).
        The customer is read under a share lock inside the insert's transaction, so an
        archive running at the same moment either comes first and refuses this order,
        or waits for it."""
        with self.store.transaction() as conn:
            customer = self.store.customer(customer_id, conn=conn, share=True)
            if customer is None:
                raise LifecycleError(
                    "customer_not_found", f"no customer {customer_id}", not_found=True
                )
            if customer.archived_at is not None:
                raise LifecycleError("customer_archived", f"customer {customer_id} is archived")
            shipping = next((a.id for a in customer.addresses if a.default_shipping), None)
            billing = next((a.id for a in customer.addresses if a.default_billing), None)
            order = self.store.insert_order(
                conn,
                customer_id=customer_id,
                currency=currency,
                created_by=by,
                notes=notes,
                due_at=due_at,
                shipping_address_id=shipping,
                billing_address_id=billing,
            )
            self._event(conn, order, by, "order.created")
        self._told(_Change(order))
        return order

    def ensure_draft(self, visitor_id: str, by: Actor, *, currency: str) -> Order:
        """The visitor's storefront cart (#5282), made when it has none, with the
        `order.created` audit row (``source: storefront``). Two calls at once both
        insert; the unique index refuses the later one, which then reads the winner."""
        found = self.store.draft_of(visitor_id)
        if found is not None:
            return found
        try:
            return self._new_draft(visitor_id, by, currency)
        except errors.UniqueViolation:
            winner = self.store.draft_of(visitor_id)
            if winner is not None:
                return winner
        # The sweep took the winner meanwhile: one more insert, and no more.
        return self._new_draft(visitor_id, by, currency)

    def _new_draft(self, visitor_id: str, by: Actor, currency: str) -> Order:
        with self.store.transaction() as conn:
            order = self.store.insert_storefront_draft(
                conn, visitor_id=visitor_id, currency=currency, created_by=by
            )
            self._event(conn, order, by, "order.created", source="storefront")
        self._told(_Change(order))
        return order

    def submit_order(
        self,
        order_id: str,
        body: SubmitInput,
        by: Actor,
        *,
        cart_of: str | None = None,
        conn: Conn | None = None,
        firm: Mapping[str, FirmLine] | None = None,
    ) -> tuple[Order, str]:
        """The visitor's cart submitted as an order (#5283, spec §5.5), in one transaction
        under the order's lock (``conn``'s, as a savepoint, when given; the caller tells
        the bus then): it

        1. without an account, makes a new customer (`_new_customer`) with the name,
           ``body.email`` as its primary contact and the address given as its default
           shipping address, which is the order's. It never links or writes an existing
           customer, whatever its contacts: a typed email proves nothing (spec §5.2; only
           a verified account links a customer, and the shop merges customers by hand).
           With ``body.account_id`` (from the CRUD side's session, never a body) it takes
           the account's customer (`_account_customer`) and makes none, unless the shop
           has archived that customer: then it makes a new one and the account links to it;
        2. takes the year's number (`OrderStore.claim_draft`) and the shop's currency
           (``orders_currency``): a cart holds no amount, so one made before the shop
           changed its currency is submitted in the new one;
        3. sets the shipping option (`_shipping_option`: `shipping_address_required` for
           one that ships with no address), and records a `storefront` quote of each
           line ``firm`` prices (by item id, `_firm_quotes`, #6153), which
        4. recomputes the auto tax;
        5. applies the deposit policy (`_deposit_policy`), unless every line is firm (the
           customer then pays the whole total at once, step 6, #6153). A deposit request
           opened here queues no `payment_requested` mail, since no link exists yet: the
           order link's mail leads to the page that shows it. An anonymous submit's
           customer is new, so a ``first_order`` rule always applies to it, even when
           the email has ordered before; the shop can change the deposit before it
           accepts (§8). Step 2 gave the cart the shop's currency, so no rule is
           skipped for its currency;
        6. stamps ``submitted_at``; when every open item has a firm quote, accepts each
           quote and the order as the customer (`_accepted_by_the_last`), which opens the
           balance request: the customer pays the firm total with no check by the shop
           (#6153). Otherwise the order waits for the shop's check, and nothing is asked
           of the customer but the deposit;
        7. makes the order link and queues its `order_link` mail to ``body.email``
           (`issue_link`, the back office's `send_customer_link` path too);
        8. with an account, attaches the order to it (`attach_order`), so it is in the
           account's "Your orders" even when the cart's visitor never joined the account.

        Everything after step 1 is recorded as the customer (`customer_actor`, with the
        cart's visitor row as the session). The order and the link's token, which is
        returned once and never stored in clear. Refusals: `order_not_found` (404) unless
        the order is a storefront cart of ``cart_of``'s; `order_submitted` once submitted;
        `draft_empty` with no item; 422 `shipping_option_id` with no option when the shop
        lists some, or one it does not list; `shipping_address_required`;
        `EmailInvalidError`; `KekMissingError` with no KEK. With an account, also
        `order_not_found` when the cart's visitor belongs to another account."""
        email = check_address(body.email)
        with self.store.transaction(conn) as tx:
            order = self._lock(tx, order_id)
            if order.source != "storefront" or (
                cart_of is not None and order.storefront_visitor_id != cart_of
            ):
                raise LifecycleError("order_not_found", f"no order {order_id}", not_found=True)
            if not order.unsubmitted:
                raise LifecycleError("order_submitted", f"order {order.label} is submitted")
            if not any(i.status != "cancelled" for i in self.store.items(order.id, conn=tx)):
                raise LifecycleError("draft_empty", f"{order.label} has no item")
            mark_visitor(tx)
            rules = self.rules()
            option_id = body.shipping_option_id
            if option_id is None and rules.shipping_options:
                raise LifecycleError(
                    "shipping_option_id", "shipping_option_id: choose one", unprocessable=True
                )
            if option_id is not None and all(o.id != option_id for o in rules.shipping_options):
                raise LifecycleError(
                    "shipping_option_id",
                    f"shipping_option_id: no shipping option {option_id}",
                    unprocessable=True,
                )
            if body.account_id is None:
                customer_id, address_id = self._new_customer(tx, body, email)
            else:
                customer_id, address_id = self._account_customer(tx, body, order)
            customer = customer_actor(customer_id, order.storefront_visitor_id or "")
            order = self.store.claim_draft(
                tx,
                order.id,
                customer_id=customer_id,
                shipping_address_id=address_id,
                currency=rules.shop_currency,
            )
            self._event(tx, order, customer, "order.customer_set")
            order = self._shipping_option(tx, order, customer, option_id, rules)
            order, quoted = self._firm_quotes(tx, order, customer, firm or {})
            if quoted is None:
                # An order the customer pays at once, in full, asks no deposit (#6153).
                self._deposit_policy(tx, order, customer, rules)
            order = self.store.stamp_submitted(tx, order.id)
            self._event(tx, order, customer, "order.submitted", account_id=body.account_id)
            if quoted is not None:
                # Every line is firm (#6153): the customer's checkout accepts the prices
                # it showed, and the order goes to payment.
                for item, quote in quoted:
                    order, _, _ = self._accept_quote(tx, order, item, quote, customer)
                order = self._accepted_by_the_last(tx, order, customer)
            token = issue_link(tx, self.kek, order.id, order.label, email)
            if body.account_id is not None:
                attach_order(tx, body.account_id, order.id)
            order = self.store.order(order.id, conn=tx) or order
        if conn is None:
            self._told(_Change(order))
        return order, token

    def _firm_quotes(
        self, conn: Conn, order: Order, by: Actor, firm: Mapping[str, FirmLine]
    ) -> tuple[Order, list[tuple[OrderItem, Quote]] | None]:
        """A `storefront` quote of each open model or library file item (#6710) that
        ``firm`` prices in the order's currency (#6153), for the item's quantity and its
        current revision (none for a library file item): the item is `quoted`. The order as
        it then stands, and each item with its quote when every open item has one, else
        None (the shop prices the others by hand). A line
        ``firm`` does not name, a request among them, has no quote."""
        items = [i for i in self.store.items(order.id, conn=conn) if i.status != "cancelled"]
        quoted: list[tuple[OrderItem, Quote]] = []
        for item in items:
            line = firm.get(item.id)
            if (
                line is None
                or item.kind not in ("model", "library_file")
                or line.currency != order.currency
            ):
                continue
            quote = self.store.insert_quote(
                conn,
                item.id,
                source="storefront",
                lines=line.lines,
                unit_cost_minor=line.unit_cost_minor,
                unit_price_minor=line.unit_price_minor,
                quantity=item.quantity,
                created_by=by,
                revision_id=item.current_revision_id,
                printer=line.printer,
                plates=line.plates,
                machine_rate_breakdown=line.machine_rate_breakdown,
                choices=line.choices,
                part_settings=line.part_settings,
            )
            change = self._recorded(conn, order, item, quote, by)
            order = change.order
            quoted.append((item, quote))
        return order, quoted if items and len(quoted) == len(items) else None

    def customer_link(self, order_id: str) -> LinkState:
        """The state of the order's newest customer link (spec §5.2), never its token. A
        plain read: it takes no lock, so the order page's reads never wait behind a write."""
        with self.store.transaction() as conn:
            if self.store.order(order_id, conn=conn) is None:
                raise LifecycleError("order_not_found", f"no order {order_id}", not_found=True)
            return link_state(conn, order_id)

    def order_mail(self, order_id: str) -> list[OrderMail]:
        """The order's customer mail, newest first (spec §5.7). A plain read: it takes no
        lock, and never the body, the context or a link."""
        with self.store.transaction() as conn:
            if self.store.order(order_id, conn=conn) is None:
                raise LifecycleError("order_not_found", f"no order {order_id}", not_found=True)
            return order_mail(conn, order_id)

    def send_customer_link(
        self, order_id: str, by: Actor, to: str | None, *, replace: bool = False
    ) -> LinkState:
        """The shop sends the order a new customer link (spec §5.2 "Order link"), under the
        order's lock: with ``replace``, every live link is revoked; then a new one is mailed
        (`issue_link`) to ``to``, or else to the customer's first email contact that is one
        address (the primary one first; a contact is free text, and a malformed one is
        skipped). A `back_office` order gets one too. Audit row `order.customer_link_sent`.
        Refusals: `order_not_found`; `order_not_submitted` on a cart; 422 `no_customer` for
        an order with no customer (every customer write runs as the order's customer, so a
        link with none could read but never answer); `link_live` while a link is live and
        ``replace`` is false (nothing changes); 422 `no_email` with no ``to`` and no email
        contact that is one address; `EmailInvalidError`; `KekMissingError`."""
        with self.store.transaction() as conn:
            order = self._lock(conn, order_id)
            check_submitted(order)
            if order.customer_id is None:
                raise LifecycleError(
                    "no_customer",
                    "the order has no customer: set one before sending a link",
                    unprocessable=True,
                )
            if not replace and live_link(conn, order.id) is not None:
                raise LifecycleError(
                    "link_live",
                    f"order {order.label} has a live customer link: send again with replace",
                )
            address = to if to is not None else self._customer_email(conn, order)
            if address is None:
                raise LifecycleError(
                    "no_email",
                    "to: the customer has no email contact that is one address",
                    unprocessable=True,
                )
            issue_link(conn, self.kek, order.id, order.label, address)
            state = link_state(conn, order.id)
            self._event(conn, order, by, "order.customer_link_sent", to=state.sent_to)
        self._told(_Change(order))
        return state

    def revoke_customer_links(self, order_id: str, by: Actor) -> LinkState:
        """The shop revokes the order's live customer links, under the order's lock. Audit
        row `order.customer_link_revoked` with how many, when there were any."""
        with self.store.transaction() as conn:
            order = self._lock(conn, order_id)
            count = revoke_order_links(conn, order.id)
            if count:
                self._event(conn, order, by, "order.customer_link_revoked", count=count)
            state = link_state(conn, order.id)
        if count:
            self._told(_Change(order))
        return state

    def _customer_email(self, conn: Conn, order: Order) -> str | None:
        """The customer's first email contact that is one address (`check_address`), the
        primary one first; None when there is none."""
        if order.customer_id is None:
            return None
        customer = self.store.customer(order.customer_id, conn=conn)
        emails = [c for c in (customer.contacts if customer else []) if c.kind == "email"]
        emails.sort(key=lambda c: not c.primary)
        for contact in emails:
            try:
                return check_address(contact.value)
            except EmailInvalidError:
                continue
        return None

    def _new_customer(self, conn: Conn, body: SubmitInput, email: str) -> tuple[str, str | None]:
        """`submit_order`'s step 1 for an anonymous submit: a new customer with the name,
        ``email`` as its primary contact and the given address as its default shipping
        address. Its id, and the address's (None without one)."""
        made = self.store.insert_customer(
            display_name=body.name,
            company=None,
            notes="",
            tags=[],
            contacts=[ContactInput(kind="email", value=email, primary=True)],
            addresses=[] if body.address is None else [body.address.as_input()],
            conn=conn,
        )
        return made.id, made.addresses[0].id if made.addresses else None

    def _account_customer(
        self, conn: Conn, body: SubmitInput, order: Order
    ) -> tuple[str, str | None]:
        """`submit_order`'s step 1 for a signed-in submit: the account's customer
        (`submitting_customer`), its name and contacts left as they are. The given address
        is the customer's equal one (`_same_address`: case, spaces and empty lines aside),
        and then the customer is not touched; with none, it is added, never as a default.
        The account's row is locked first (`submitting_customer`), then the customer's, so
        two submits at once add one row, make one new customer for an archived one, and an
        archive waits for this submit. A customer the shop has archived takes no order, as
        in `create_order`: the submit makes a new customer as an anonymous one does
        (`_new_customer`, with the account's verified email as its contact), and the account
        links to it from then on. Its id, and the address's (None without one).
        `order_not_found` when the cart's visitor belongs to another account."""
        assert body.account_id is not None
        customer_id = submitting_customer(conn, body.account_id, order.storefront_visitor_id)
        if customer_id is None:
            raise LifecycleError("order_not_found", f"no order {order.id}", not_found=True)
        customer = self.store.customer(customer_id, conn=conn, lock=True)
        assert customer is not None
        if customer.archived_at is not None:
            made, address_id = self._new_customer(conn, body, account_email(conn, body.account_id))
            relink_account(conn, body.account_id, made)
            return made, address_id
        if body.address is None:
            return customer_id, None
        given = AddressInput(**body.address.model_dump())
        for kept in customer.addresses:
            if _same_address(kept, given):
                return customer_id, kept.id
        return customer_id, self.store.add_address(conn, customer_id, given).id

    def sweep_drafts(self, before: datetime, *, limit: int = 200) -> list[str]:
        """Delete up to ``limit`` storefront carts idle since ``before`` (#5282: the
        housekeeping sweep, after ``storefront_draft_ttl_days``): the candidates
        (`OrderStore.idle_drafts`), then each in its own transaction (`sweep_draft`). A
        submitted or back office order is never taken. The ids deleted."""
        with self.store.transaction() as conn:
            listed = self.store.idle_drafts(conn, before=before, limit=limit)
        return [order_id for order_id in listed if self.sweep_draft(order_id, before)]

    def sweep_draft(self, order_id: str, before: datetime) -> bool:
        """One cart of the sweep, in one transaction: locked and checked again
        (`OrderStore.claim_idle_draft`), so a cart a visitor touched, changed, wrote to
        or submitted since the listing loses nothing; then its attachments with their
        holds (`OrderStore.delete_attachment`), then the order, whose items cascade.
        Once committed, ``order.changed`` with ``deleted``: an open orders list reads again
        without it, and an open ``order:<id>`` page shows it not found on that frame.
        Whether it was deleted."""
        with self.store.transaction() as conn:
            if not self.store.claim_idle_draft(conn, order_id, before=before):
                return False
            mark_visitor(conn)  # its files' row events are no news: the cart was a visitor's
            for attachment in self.store.attachments(order_id, conn=conn):
                self.store.delete_attachment(conn, attachment.id)
            if not self.store.delete_draft(conn, order_id):
                raise RuntimeError(f"cart {order_id} was claimed but not deleted")
        emit(
            self.bus,
            # Only an unsubmitted cart is claimed, and that is always a `draft`.
            OrderChanged(order_id=order_id, status="draft", cart=True, deleted=True),
        )
        return True

    def edit_order(self, order_id: str, by: Actor, edit: OrderEdit) -> Order:
        """Notes and the due date in any open state; addresses (the order's own
        customer's) and charges while `draft` or `quoted`. A cart's charges are the
        visitor's alone (`order_not_submitted`, ``check_visitors_cart``). The shipping
        address is not cleared while an option that ships stays (`_no_option_ships`)."""
        with self.store.transaction() as conn:
            order = self._lock(conn, order_id)
            if edit.charges is not None:
                check_visitors_cart(order, by)
            self._not_ended(order)
            structural = (
                edit.charges is not None
                or not isinstance(edit.shipping_address_id, UnsetType)
                or not isinstance(edit.billing_address_id, UnsetType)
            )
            if structural and order.status not in OPEN_FOR_EDITS:
                # Past `quoted` the charges change on their own route (#5351).
                route = (
                    f"; change the charges with PUT /orders/{order.id}/charges/after-acceptance"
                    if edit.charges is not None and order.status in TAKES_ITEMS
                    else ""
                )
                raise LifecycleError(
                    "order_not_editable",
                    f"order {order.label} is {order.status}: only its notes and due date"
                    f" may change now{route}",
                )
            for name in ("shipping_address_id", "billing_address_id"):
                wanted = getattr(edit, name)
                if isinstance(wanted, str):
                    found = self.store.address(wanted, conn=conn)
                    if found is None or found[0] != order.customer_id:
                        raise LifecycleError(
                            "address_not_found",
                            f"{name}: no address {wanted} of the order's customer",
                        )
            if edit.shipping_address_id is None:
                self._no_option_ships(conn, order, edit.charges)
            order = self.store.update_order_fields(
                conn,
                order.id,
                notes=UNSET if edit.notes is None else edit.notes,
                due_at=edit.due_at,
                shipping_address_id=edit.shipping_address_id,
                billing_address_id=edit.billing_address_id,
            )
            edited = [
                name
                for name, value in (
                    ("notes", edit.notes),
                    ("due_at", edit.due_at),
                    ("shipping_address_id", edit.shipping_address_id),
                    ("billing_address_id", edit.billing_address_id),
                )
                if value is not None and not isinstance(value, UnsetType)
            ]
            if edited:
                self._event(conn, order, by, "order.edited", fields=edited)
            if edit.charges is not None:
                typed = self._typed(conn, order, edit.charges)
                self.store.replace_charges(conn, order.id, typed)
                self._event(conn, order, by, "charges.replaced", count=len(typed))
                self._retax(conn, order, by)
        self._told(_Change(order))
        return order

    def _no_option_ships(
        self, conn: Conn, order: Order, charges: Sequence[ChargeInput] | None
    ) -> None:
        """Refuses (`shipping_address_required`) clearing the shipping address while a
        shipping option that ships stays on the order (#5281): ``charges`` the edit writes,
        else the order's own. Choose a pickup, or remove the option, first."""
        kept = self.store.charges(order.id, conn=conn) if charges is None else charges
        named = {c.shipping_option_id for c in kept if c.shipping_option_id is not None}
        if not named:
            return
        ships = [o for o in self.rules().shipping_options if o.id in named and o.ships]
        if ships:
            raise LifecycleError(
                "shipping_address_required",
                f"order {order.label} ships by {ships[0].label}: it keeps its shipping address;"
                " choose an option that does not ship, or remove the option, first",
            )

    def _typed(self, conn: Conn, order: Order, charges: Sequence[ChargeInput]) -> list[ChargeInput]:
        """The charges a replace writes: ``charges`` less the auto tax row sent back as it
        was read, marked by ``auto`` or its ``id`` (whatever its amount: a read from
        before the items changed is stale), which the order keeps and ``_retax``
        recomputes. Any other `tax` charge, whatever its label, is typed and replaces the
        auto row. A `purchase` or `handling` charge (#6133) is the lifecycle's own: the
        order keeps its rows and the body's are dropped."""
        auto = next((c for c in self.store.charges(order.id, conn=conn) if c.auto), None)

        def is_auto(charge: ChargeInput) -> bool:
            if charge.kind in LIFECYCLE_CHARGES:
                return True
            if charge.auto:
                return True
            if auto is None:
                return False
            return charge.id == auto.id

        return [charge for charge in charges if not is_auto(charge)]

    def replace_charges_after_acceptance(
        self, order_id: str, by: Actor, charges: Sequence[ChargeInput]
    ) -> Order:
        """The typed charges, replaced whole (the auto tax row stays, ``_typed``), on an
        order past `quoted` (#5351): a fee or a discount that keeps an agreed total when an
        item is added after acceptance. It
        changes what the customer pays, so it is its own route and the agent's `outward`
        tier. Only an `accepted`, `in_production` or `ready` order (`TAKES_ITEMS`) that is
        not on hold takes it: `order_not_accepted` before that (use ``edit_order``),
        `order_not_editable` once `shipped`, `order_closed`/`order_cancelled` after. The
        audit row ``charges.replaced_after_acceptance`` holds the charges before and after,
        written in the same transaction."""
        with self.store.transaction() as conn:
            order = self._lock(conn, order_id)
            self._not_ended(order)
            if order.status in OPEN_FOR_EDITS:
                raise LifecycleError(
                    "order_not_accepted",
                    f"order {order.label} is {order.status}, not accepted: change the charges"
                    f" with PATCH /orders/{order.id}",
                )
            if order.status not in TAKES_ITEMS:
                raise LifecycleError(
                    "order_not_editable",
                    f"order {order.label} is {order.status}: its charges are final once shipped",
                )
            self._not_on_hold(order)
            before = self.store.charges(order.id, conn=conn)
            self.store.replace_charges(conn, order.id, self._typed(conn, order, charges))
            self._retax(conn, order, by)
            after = self.store.charges(order.id, conn=conn)
            self._event(
                conn,
                order,
                by,
                "charges.replaced_after_acceptance",
                order_status=order.status,
                before=[_charge_line(charge) for charge in before],
                after=[_charge_line(charge) for charge in after],
            )
            order = self.store.order(order.id, conn=conn) or order
        self._told(_Change(order))
        return order

    def set_shipping_option(self, order_id: str, by: Actor, option_id: str | None) -> Order:
        """The shipping option (#5281, storefront spec §8) as the order's one `shipping`
        charge: every `shipping` charge replaced by the option's label and price, naming
        it; None removes them. The other charges keep their order. Only while `draft` or
        `quoted`, as ``edit_order``'s charges (`order_not_editable` past it, naming the
        route after acceptance). An id not in ``storefront_shipping_options`` is a 422
        on ``option_id``; an option that ships needs the order's shipping address
        (`shipping_address_required`), a pickup does not. The audit row is
        ``shipping.option_set``. A cart's option is the visitor's alone
        (`order_not_submitted`, ``check_visitors_cart``). An order not in the shop's
        currency (``orders_currency``) takes no option: 409 `shipping_currency_mismatch`
        (no conversion); None still removes."""
        with self.store.transaction() as conn:
            order = self._lock(conn, order_id)
            check_visitors_cart(order, by)
            self._not_ended(order)
            if order.status not in OPEN_FOR_EDITS:
                route = (
                    f"; change the charges with PUT /orders/{order.id}/charges/after-acceptance"
                    if order.status in TAKES_ITEMS
                    else ""
                )
                raise LifecycleError(
                    "order_not_editable",
                    f"order {order.label} is {order.status}: its shipping option is"
                    f" set while draft or quoted{route}",
                )
            order = self._shipping_option(conn, order, by, option_id, self.rules())
        self._told(_Change(order))
        return order

    @staticmethod
    def _shipping_in_currency(order: Order, rules: OrderRules) -> None:
        """409 `shipping_currency_mismatch` when ``order`` is not in the shop's currency:
        the options' amounts are in it, and none is converted."""
        if order.currency != rules.shop_currency:
            raise LifecycleError(
                "shipping_currency_mismatch",
                f"order {order.label} is in {order.currency}, but the shop's shipping options"
                f" are priced in {rules.shop_currency}; they cannot be set on it",
            )

    def _shipping_option(
        self, conn: Conn, order: Order, by: Actor, option_id: str | None, rules: OrderRules
    ) -> Order:
        """`set_shipping_option`'s write on the locked ``order``, with no check of who
        asks or of the state: the order as the write left it. An option is priced in the
        shop's currency and the order may be in another (a back-office order made before
        the shop changed it); there is no conversion, so that is a 409
        `shipping_currency_mismatch` (`_shipping_in_currency`). None removes the shipping
        charges in any currency."""
        charges: list[ChargeInput] = [
            charge
            for charge in self.store.charges(order.id, conn=conn)
            if not charge.auto and charge.kind != "shipping"
        ]
        if option_id is not None:
            self._shipping_in_currency(order, rules)
            option = next((o for o in rules.shipping_options if o.id == option_id), None)
            if option is None:
                raise LifecycleError(
                    "option_id",
                    f"option_id: no shipping option {option_id} (shipping_option_not_found)",
                    unprocessable=True,
                )
            if option.ships and order.shipping_address_id is None:
                raise LifecycleError(
                    "shipping_address_required",
                    f"order {order.label} has no shipping address: {option.label} ships"
                    " it; set the address first, or choose an option that does not ship",
                )
            charges.append(
                ChargeInput(
                    kind="shipping",
                    label=option.label,
                    amount_minor=option.amount_minor,
                    shipping_option_id=option.id,
                )
            )
        self.store.replace_charges(conn, order.id, charges)
        self._event(conn, order, by, "shipping.option_set", option_id=option_id)
        self._retax(conn, order, by, rules)
        order = self._rederive(conn, order, by)
        return self.store.order(order.id, conn=conn) or order

    def add_payment(
        self,
        order_id: str,
        by: Actor,
        *,
        amount_minor: int,
        method: str | None = None,
        reference: str | None = None,
        received_at: datetime | None = None,
        notes: str = "",
        payment_request_id: str | None = None,
        on_insert: Callable[[Conn, Payment], None] | None = None,
    ) -> Payment:
        """Money the shop already received: a record, allowed on hold (Ruling 14). A
        payment that names an open request of this order closes it. Named or not, a
        payment that brings the balance to zero or below closes the open and failed
        ``balance`` requests. A refund (zero or below) closes nothing. It writes no fee
        entry: only a provider's event does. A cart (#5282) takes no money:
        ``order_not_submitted``."""
        with self.store.transaction() as conn:
            order = self._lock(conn, order_id)
            check_submitted(order)
            if order.status == "cancelled":
                raise LifecycleError("order_cancelled", f"order {order.label} is cancelled")
            named = None
            if payment_request_id is not None:
                named = self._open_request(conn, order, payment_request_id)
                if amount_minor < 1:
                    raise LifecycleError(
                        "amount_minor",
                        "a payment that closes a request must be above zero",
                        unprocessable=True,
                    )
            payment = self.store.insert_payment(
                conn,
                order.id,
                amount_minor=amount_minor,
                method=method,
                reference=reference,
                received_at=received_at,
                notes=notes,
                payment_request_id=payment_request_id,
            )
            if on_insert is not None:
                # The caller's own check, in this transaction: a refusal undoes the payment.
                on_insert(conn, payment)
            if named is not None:
                payments.set_request_status(conn, named.id, "paid", payment_id=payment.id)
            if payment.amount_minor > 0:
                self._close_balance(conn, order, payment)
                self._close_deposit(conn, order, payment)
            self._event(
                conn,
                order,
                by,
                "payment.added",
                payment_id=payment.id,
                payment_request_id=payment_request_id,
            )
        self._told(_Change(order))
        return payment

    # -- payment requests (#4957) ---------------------------------------------------------
    # A request asks the customer for money, through a provider's hosted page or by hand.
    # Its amount is fixed once opened. Its link is made after commit (``set_request_link``).

    def _close_balance(self, conn: Conn, order: Order, payment: Payment) -> None:
        """Once the balance is zero or below, ``payment`` closes the open and failed balance
        requests (#4959: a customer can approve a failed one's page again, which would
        charge twice)."""
        if totals_of(self.store, conn, order.id).balance_minor > 0:
            return
        for open_request in payments.requests_for_order(conn, order.id):
            if open_request.kind == "balance" and open_request.status in CAPTURABLE:
                payments.set_request_status(conn, open_request.id, "paid", payment_id=payment.id)

    def _request_of(self, conn: Conn, order: Order, request_id: str) -> PaymentRequestView:
        found = payments.request(conn, request_id)
        if found is None or found.order_id != order.id:
            raise LifecycleError(
                "payment_request_not_found",
                f"no payment request {request_id} of order {order.label}",
                not_found=True,
            )
        return found

    def _cancellable_request(self, conn: Conn, order: Order, request_id: str) -> PaymentRequestView:
        """An open request, or a failed one (#4959: a customer can approve a failed
        PayPal order again, so it is ended too). A pending one is refused: money is on
        its way."""
        found = self._request_of(conn, order, request_id)
        if found.status not in CAPTURABLE:
            raise LifecycleError(
                "payment_request_not_open", f"payment request {request_id} is {found.status}"
            )
        return found

    def _open_request(self, conn: Conn, order: Order, request_id: str) -> PaymentRequestView:
        found = self._request_of(conn, order, request_id)
        if found.status != "open":
            raise LifecycleError(
                "payment_request_not_open", f"payment request {request_id} is {found.status}"
            )
        return found

    def open_payment_request(
        self,
        order_id: str,
        by: Actor,
        *,
        kind: PaymentRequestKind = "balance",
        amount_minor: Money | None = None,
        provider: str | UnsetType | None = UNSET,
    ) -> PaymentRequestView:
        """A request for ``amount_minor`` (the balance now when None), through
        ``provider`` (the default provider when unset and still offered; None collects by
        hand). A named provider that is not connected is refused as 422 ``provider``. A
        cart (#5282) takes no money: ``order_not_submitted``, before any provider. A
        ``balance`` request waits for every purchase to be priced (`purchase_pending`,
        #6133); a ``deposit`` request does not."""
        with self.store.transaction() as conn:
            order = self._lock(conn, order_id)
            check_submitted(order)
            self._not_ended(order)
            if kind == "balance":
                self._no_pending_purchase(conn, order)
            amount = (
                totals_of(self.store, conn, order.id).balance_minor
                if amount_minor is None
                else amount_minor
            )
            if amount <= 0:
                raise LifecycleError("nothing_due", f"order {order.label} has nothing due")
            if isinstance(provider, UnsetType):
                provider = payments.default_provider(conn, self.offered_providers)
            elif provider is not None and not payments.hold_provider(conn, provider):
                raise LifecycleError(
                    "provider",
                    f"no connected payment provider {provider!r}",
                    unprocessable=True,
                )
            opened = payments.insert_request(
                conn,
                order_id=order.id,
                kind=kind,
                provider=provider,
                amount_minor=amount,
                currency=order.currency,
                created_by=by,
            )
            # ``kind`` is ``_event``'s own argument, so the detail goes in whole.
            self.store.insert_event(
                conn,
                order.id,
                by,
                "payment_request.opened",
                {"request_id": opened.id, "kind": kind, "amount_minor": amount},
            )
            self._mail(
                conn, order, "payment_requested", amount_minor=amount, currency=order.currency
            )
        self._told(_Change(order))
        return opened

    def cancel_payment_request(
        self, order_id: str, request_id: str, by: Actor, reason: str | None = None
    ) -> PaymentRequestView:
        """An open or failed request cancelled (a pending one is refused,
        `payment_request_not_open`), with the person's ``reason`` on the audit row when
        given. Cancelling the `balance` request lifts `balance_unpaid` (gap 2), so the
        reason says why the order may ship unpaid."""
        with self.store.transaction() as conn:
            order = self._lock(conn, order_id)
            self._cancellable_request(conn, order, request_id)
            cancelled = payments.set_request_status(conn, request_id, "cancelled")
            why = {} if reason is None else {"reason": reason}
            self._event(conn, order, by, "payment_request.cancelled", request_id=request_id, **why)
        self._told(_Change(order))
        return cancelled

    # -- deposits (#5281, storefront spec §9) ---------------------------------------------
    # A deposit is set while the order is `draft` or `quoted`. Until it is paid or waived,
    # a revision is not sent and a test print is not claimed (`deposit_unpaid`). A deposit
    # request a change cancels is `payment_request.cancelled` on the audit line, as a
    # request's own cancel is; the payments service closes its provider's page after the
    # commit, as it does for an order's cancel (`Payments.run_closing`).

    def _deposit_editable(self, order: Order) -> None:
        check_submitted(order)
        self._not_ended(order)
        if order.status not in OPEN_FOR_EDITS:
            raise LifecycleError(
                "order_not_editable",
                f"order {order.label} is {order.status}: its deposit is set while draft or quoted",
            )

    def _set_deposit(
        self, conn: Conn, order: Order, by: Actor, amount: Money | None, **audit: Any
    ) -> Order | None:
        """Cancels the open and failed deposit requests, sets the deposit, clears its
        waiver, and asks for what of it is not paid yet, on the default provider. A pending
        deposit request refuses it (`payment_in_flight`). The same deposit, not waived, whose
        open request already asks for the rest (or none, with nothing due) and no failed one
        writes nothing and is None, so the caller tells no one."""
        deposits = [
            found
            for found in payments.requests_for_order(conn, order.id)
            if found.kind == "deposit"
        ]
        self._no_payment_in_flight(conn, order, kind="deposit")
        due = 0 if amount is None else amount - totals_of(self.store, conn, order.id).paid_minor
        asking = [found for found in deposits if found.status == "open"]
        failed = [found for found in deposits if found.status == "failed"]
        if (
            amount == order.deposit_minor
            and order.deposit_waived_reason is None
            and not failed
            and [r.amount_minor for r in asking] == ([due] if due > 0 else [])
        ):
            return None
        for found in asking + failed:
            payments.set_request_status(conn, found.id, "cancelled")
            self._event(conn, order, by, "payment_request.cancelled", request_id=found.id)
        updated = self.store.set_deposit_fields(
            conn, order.id, deposit_minor=amount, deposit_waived_reason=None
        )
        self._event(conn, order, by, "deposit.set", amount_minor=amount, **audit)
        if due > 0:
            opened = payments.insert_request(
                conn,
                order_id=order.id,
                kind="deposit",
                provider=payments.default_provider(conn, self.offered_providers),
                amount_minor=due,
                currency=order.currency,
                created_by=by,
            )
            self.store.insert_event(
                conn,
                order.id,
                by,
                "payment_request.opened",
                {"request_id": opened.id, "kind": "deposit", "amount_minor": due},
            )
        return updated

    def set_deposit(self, order_id: str, by: Actor, amount_minor: Money | None) -> Order:
        """The order's deposit, or None for none, while `draft` or `quoted`
        (`order_not_editable` past it; `order_not_submitted` on a cart). It cancels the
        open and failed `deposit` requests and clears a waiver; a deposit above what is
        paid opens a `deposit` request for the rest. A pending `deposit` request refuses it
        (`payment_in_flight`). The same deposit, not waived, with no failed deposit request
        and an open one that already asks for the rest, writes nothing."""
        with self.store.transaction() as conn:
            order = self._lock(conn, order_id)
            self._deposit_editable(order)
            if amount_minor is not None and amount_minor < 1:
                raise LifecycleError("amount_minor", "a deposit is above zero", unprocessable=True)
            updated = self._set_deposit(conn, order, by, amount_minor)
            if updated is None:
                return order
            order = updated
        self._told(_Change(order))
        return order

    def apply_deposit_policy(self, order_id: str, by: Actor) -> Order:
        """``set_deposit`` with the deposit the shop's policy asks of the order now. A rule
        skipped only because the order is not in the shop's currency (a fixed amount or a
        ``total_above`` threshold) is named on the `deposit.set` audit row as ``skipped``
        (its index in the policy). When such rules are all that would apply, nothing is
        written: `deposit_policy_currency` says to set the deposit by hand."""
        with self.store.transaction() as conn:
            order = self._lock(conn, order_id)
            self._deposit_editable(order)
            updated = self._deposit_policy(conn, order, by, self.rules())
            if updated is None:
                return order
            order = updated
        self._told(_Change(order))
        return order

    def _deposit_policy(
        self, conn: Conn, order: Order, by: Actor, rules: OrderRules
    ) -> Order | None:
        """`apply_deposit_policy`'s write on the locked ``order``, with no check of its
        state: as `_set_deposit`, the order or None when nothing was written."""
        items = self.store.items(order.id, conn=conn)
        context: dict[str, Any] = {
            "has_request": any(i.kind == "request" and i.status != "cancelled" for i in items),
            "first_order": order.customer_id is None
            or not self.store.accepted_before(conn, order.customer_id, order.id),
            "currency": order.currency,
            "shop_currency": rules.shop_currency,
        }
        amount = deposit_for(
            rules.deposit_policy,
            total_minor=totals_of(self.store, conn, order.id).total_minor,
            **context,
        )
        skipped = skipped_for_currency(rules.deposit_policy, **context)
        if amount is None and skipped:
            raise LifecycleError(
                "deposit_policy_currency",
                f"order {order.label} is in {order.currency}: the deposit policy's rules"
                f" {skipped} that would apply are in {rules.shop_currency}; set the deposit"
                " by hand",
            )
        audit: dict[str, Any] = {"policy": True}
        if skipped:
            audit["skipped"] = skipped
        return self._set_deposit(conn, order, by, amount, **audit)

    def waive_deposit(self, order_id: str, by: Actor, reason: str) -> Order:
        """ "Proceed without deposit": the work goes on unpaid, for ``reason`` (trimmed,
        1 to 500 characters). The open deposit request stays open. A cart is
        `order_not_submitted`. An order with no deposit has nothing to waive, and the same
        reason again changes nothing: it is returned as it is, nothing written."""
        reason = reason.strip()
        if not 1 <= len(reason) <= 500:
            raise LifecycleError("reason", "a reason is 1 to 500 characters", unprocessable=True)
        with self.store.transaction() as conn:
            order = self._lock(conn, order_id)
            check_submitted(order)
            self._not_ended(order)
            if order.deposit_minor is None or order.deposit_waived_reason == reason:
                return order
            order = self.store.set_deposit_fields(conn, order.id, deposit_waived_reason=reason)
            self._event(conn, order, by, "deposit.waived", reason=reason)
        self._told(_Change(order))
        return order

    def _deposit_paid(self, conn: Conn, order: Order) -> None:
        """Refuses (`deposit_unpaid`) while a deposit is set, not waived, and not paid."""
        if order.deposit_minor is None or order.deposit_waived_reason is not None:
            return
        paid = totals_of(self.store, conn, order.id).paid_minor
        if paid < order.deposit_minor:
            raise LifecycleError(
                "deposit_unpaid",
                f"order {order.label}'s deposit is not paid: {paid} of"
                f" {order.deposit_minor} received; record the payment or proceed without it",
            )

    def _close_deposit(self, conn: Conn, order: Order, payment: Payment) -> None:
        """Once the payments reach the deposit, ``payment`` closes the open and failed
        deposit requests (#4959: a customer can approve a failed one's page again, which
        would charge twice)."""
        if order.deposit_minor is None:
            return
        if totals_of(self.store, conn, order.id).paid_minor < order.deposit_minor:
            return
        for found in payments.requests_for_order(conn, order.id):
            if found.kind == "deposit" and found.status in CAPTURABLE:
                payments.set_request_status(conn, found.id, "paid", payment_id=payment.id)

    # -- the balance (#5281, storefront spec §9) ------------------------------------------
    # An order that asked for money (a deposit, or a payment request not cancelled) is
    # left at acceptance with one open `balance` request for the rest: its other open or
    # failed requests are cancelled, and the payments service closes their pages after the
    # commit (`Payments.run_closing`). While a balance request stands (not `cancelled`), the
    # balance is above zero and no one waived it, the order does not ship, and a shipment
    # edit does not raise a quantity (`balance_unpaid`). A back-office order with no
    # request ships as it always did.

    def _open_balance(
        self, conn: Conn, order: Order, by: Actor, *, reopened: bool = False, always: bool = False
    ) -> None:
        """At acceptance, when the order has a deposit or a payment request that is not
        cancelled (or ``always``: a storefront customer's accept, #6153), leaves one open
        request asking for what is not paid yet. A lone open
        `balance` request that already asks for it is kept. Otherwise every open or failed
        request is cancelled and a `balance` request for the rest opens on the default
        provider. ``reopened``: a cancelled order back past `quoted`, whose cancel ended
        every request, so any request at all says it asked for money."""
        found = payments.requests_for_order(conn, order.id)
        asked = bool(found) if reopened else any(r.status != "cancelled" for r in found)
        if order.deposit_minor is None and not asked and not always:
            return
        due = totals_of(self.store, conn, order.id).balance_minor
        live = [r for r in found if r.status in ("open", "failed")]
        if (
            len(live) == 1
            and live[0].status == "open"
            and live[0].kind == "balance"
            and live[0].amount_minor == due
        ):
            return
        for request in live:
            payments.set_request_status(conn, request.id, "cancelled")
            self._event(conn, order, by, "payment_request.cancelled", request_id=request.id)
        if due <= 0:
            return
        opened = payments.insert_request(
            conn,
            order_id=order.id,
            kind="balance",
            provider=payments.default_provider(conn, self.offered_providers),
            amount_minor=due,
            currency=order.currency,
            created_by=by,
        )
        self.store.insert_event(
            conn,
            order.id,
            by,
            "payment_request.opened",
            {"request_id": opened.id, "kind": "balance", "amount_minor": due},
        )

    def _balance_due(self, conn: Conn, order: Order) -> int:
        """The balance a `balance` request that is not cancelled asks of the order, or 0
        when it has no such request or nothing is due (``totals.balance_due``)."""
        found = payments.requests_for_order(conn, order.id)
        if not has_standing_balance(found):
            return 0
        return balance_due(found, totals_of(self.store, conn, order.id).balance_minor)

    def _regate_balance(self, conn: Conn, order: Order, by: Actor) -> None:
        """Gap 2's case with no balance request yet: an order past acceptance that asked
        for money (a deposit, or a request not cancelled) but opened no balance request,
        because the deposit paid the whole total at accept. Once its balance is above zero
        again, a `balance` request for it opens on the default provider. It cancels no
        request; one the shop cancelled, or one still open, pending or failed, leaves it
        alone."""
        if order.status not in TAKES_ITEMS:
            return
        found = payments.requests_for_order(conn, order.id)
        if any(r.kind == "balance" for r in found) or any(
            r.status in ("open", "pending", "failed") for r in found
        ):
            return
        if order.deposit_minor is None and all(r.status == "cancelled" for r in found):
            return
        due = totals_of(self.store, conn, order.id).balance_minor
        if due <= 0:
            return
        opened = payments.insert_request(
            conn,
            order_id=order.id,
            kind="balance",
            provider=payments.default_provider(conn, self.offered_providers),
            amount_minor=due,
            currency=order.currency,
            created_by=by,
        )
        self.store.insert_event(
            conn,
            order.id,
            by,
            "payment_request.opened",
            {"request_id": opened.id, "kind": "balance", "amount_minor": due},
        )

    def _balance_paid(self, conn: Conn, order: Order) -> None:
        """Refuses (`balance_unpaid`) while the order has a `balance` request not
        cancelled, no one waived the balance, and the balance is above zero. A paid
        request does not free a balance that grew after it."""
        if order.balance_waived_reason is not None:
            return
        balance = self._balance_due(conn, order)
        if balance > 0:
            raise LifecycleError(
                "balance_unpaid",
                f"order {order.label}'s balance is not paid: {balance} due;"
                " record the payment or ship without full payment",
            )

    def waive_balance(self, order_id: str, by: Actor, reason: str) -> Order:
        """ "Ship without full payment": the order ships unpaid, for ``reason`` (trimmed,
        1 to 500 characters), once accepted (`order_not_accepted` before;
        `order_not_submitted` on a cart). The open balance request stays open. The same
        reason again, or nothing to waive (no balance request that is not cancelled, or no
        balance due), writes nothing."""
        reason = reason.strip()
        if not 1 <= len(reason) <= 500:
            raise LifecycleError("reason", "a reason is 1 to 500 characters", unprocessable=True)
        with self.store.transaction() as conn:
            order = self._lock(conn, order_id)
            check_submitted(order)
            self._not_ended(order)
            if order.status not in DERIVED:
                raise LifecycleError(
                    "order_not_accepted", f"order {order.label} is {order.status}, not accepted"
                )
            if order.balance_waived_reason == reason or not self._balance_due(conn, order):
                return order
            order = self.store.set_deposit_fields(conn, order.id, balance_waived_reason=reason)
            self._event(conn, order, by, "balance.waived", reason=reason)
        self._told(_Change(order))
        return order

    def set_request_link(
        self,
        request_id: str,
        *,
        hosted: HostedRequest | None,
        error: str | None,
        pay_token_hash: str | None = None,
    ) -> PaymentRequestView:
        """The provider's answer to a request's link, under the request's order lock: its
        hosted page, or why it failed (the link it had stays). A request no longer open
        (cancelled or expired while the provider answered) keeps no new link, so no one
        pays it; a page made then keeps its reference, marked to close (#5700), so the
        housekeeping sweep closes it if the close after the commit fails. A paid request is
        returned as it is: it needs no link and no error. A reference another request holds
        is kept as ``link_error``, not as the link. No audit row: the link is the
        provider's, not a person's decision."""
        with self.store.transaction() as conn:
            found = payments.request(conn, request_id)
            if found is None:
                raise LifecycleError(
                    "payment_request_not_found", f"no payment request {request_id}", not_found=True
                )
            order = self._lock(conn, found.order_id)
            found = payments.request(conn, request_id) or found
            if found.status == "paid":
                if hosted is None or found.provider_ref is not None:
                    return found
                # Paid by hand while the provider answered: keep the page only to close it.
                return payments.set_request_link(
                    conn,
                    request_id,
                    provider_ref=hosted.provider_ref,
                    hosted_url=None,
                    link_error=None,
                    close_pending=True,
                )
            late_ref: str | None = None
            if found.status != "open":
                if hosted is not None and found.provider_ref is None:
                    late_ref = hosted.provider_ref
                hosted, error = None, f"the payment request is {found.status}"
            try:
                # A savepoint: a refused write leaves the transaction usable.
                with conn.transaction():
                    linked = payments.set_request_link(
                        conn,
                        request_id,
                        provider_ref=(
                            (found.provider_ref or late_ref)
                            if hosted is None
                            else hosted.provider_ref
                        ),
                        hosted_url=found.hosted_url if hosted is None else str(hosted.hosted_url),
                        link_error=error,
                        close_pending=late_ref is not None,
                        # #4960: a new link writes its pay token, or none, so a
                        # link without one ends the old pay page.
                        new_link=hosted is not None,
                        pay_token_hash=pay_token_hash,
                    )
            except errors.UniqueViolation:
                # ``payment_requests_ref``: the provider answered with another request's
                # reference. The request keeps no link, so no one pays the wrong page.
                linked = payments.set_request_link(
                    conn,
                    request_id,
                    provider_ref=found.provider_ref,
                    hosted_url=found.hosted_url,
                    link_error="the provider's reference is held by another payment request",
                )
        self._told(_Change(order))
        return linked

    def record_provider_event(self, provider: str, event: ProviderEvent) -> EventOutcome:
        """A provider's event, in one transaction. The event row is written first, so a
        second delivery waits on the first's unique key and then reads ``replayed``. A
        ``paid`` event is recorded on an ended or held order too: the money arrived."""
        by = Actor(kind="provider", principal=f"payment:{provider}")
        change: _Change | None = None
        with self.store.transaction() as conn:
            row = payments.insert_event(conn, provider, event)
            if row is None:
                return "replayed"
            found = (
                None
                if event.provider_ref is None
                else payments.request_by_ref(conn, provider, event.provider_ref)
            )
            if found is None:
                payments.finish_event(conn, row, outcome="unmatched")
                return "unmatched"
            order = self._lock(conn, found.order_id)
            found = payments.request(conn, found.id) or found
            outcome, payment = self._apply_event(conn, order, found, provider, event, by)
            payments.finish_event(
                conn,
                row,
                outcome=outcome,
                order_id=order.id,
                payment_request_id=found.id,
                payment_id=None if payment is None else payment.id,
            )
            if outcome == "recorded":
                change = _Change(order)
        if change is not None:
            self._told(change)
        return outcome

    def approval_pending(self, request_id: str, event_id: str) -> bool:
        """#4959: whether ``event_id`` is the approval that last moved the request to
        ``pending`` (its audit row names it), so a replay of an older approval captures
        nothing. A row written before the id was kept names none, and counts."""
        with self.store.transaction() as conn:
            moved = self._approvals(conn, request_id)
        return bool(moved) and moved[-1].get("event_id", event_id) == event_id

    def _approvals(self, conn: Conn, request_id: str) -> list[dict[str, Any]]:
        """The detail of each audit row where an approval moved the request to
        ``pending``, oldest first."""
        found = payments.request(conn, request_id)
        if found is None:
            return []
        return [
            e.detail
            for e in self.store.events(found.order_id, conn=conn)
            if e.kind == "payment_request.pending"
            and e.detail.get("request_id") == request_id
            and e.detail.get("approved")
        ]

    def recapture_key(self, provider: str, request_id: str) -> str | None:
        """#4959, the housekeeping sweep: the key to capture a still ``pending`` request
        again with, once its order reads approved with no capture. Checked under the
        order lock, as ``_capture`` checks it: an order that no longer takes money (ended,
        or a storefront cart) is never captured, and its request is marked ``failed`` with
        the reason on its audit row, so the sweep never reads it again. The key is the
        approval that last moved it to ``pending`` (PayPal keys a capture by it), else
        the request's own."""
        by = Actor(kind="provider", principal=f"payment:{provider}")
        with self.store.transaction() as conn:
            found = payments.request(conn, request_id)
            if found is None:
                return None
            order = self._lock(conn, found.order_id)
            found = payments.request(conn, request_id) or found
            if found.status != "pending":
                return None
            if order.status in ENDED or order.unsubmitted:
                payments.set_request_status(conn, found.id, "failed")
                self._event(
                    conn,
                    order,
                    by,
                    "payment_request.failed",
                    request_id=found.id,
                    reason="order_not_taking_money",
                )
                change = _Change(order)
            else:
                moved = self._approvals(conn, request_id)
                event_id = moved[-1].get("event_id") if moved else None
                return event_id if isinstance(event_id, str) else f"request-{found.id}"
        self._told(change)
        return None

    def capture_failed(self, provider: str, request_id: str, *, reason: str | None = None) -> None:
        """#4959: the provider refused or declined the capture after an ``approved``
        event, or the housekeeping sweep gave up reading it (``reason``
        ``capture_unsettled``). A request still ``pending`` goes back to ``failed``, which
        the shop sees; ``reason`` goes on its audit row."""
        by = Actor(kind="provider", principal=f"payment:{provider}")
        with self.store.transaction() as conn:
            found = payments.request(conn, request_id)
            if found is None:
                return
            order = self._lock(conn, found.order_id)
            found = payments.request(conn, request_id) or found
            if found.status != "pending":
                return
            payments.set_request_status(conn, found.id, "failed")
            detail = {} if reason is None else {"reason": reason}
            self._event(conn, order, by, "payment_request.failed", request_id=found.id, **detail)
        self._told(_Change(order))

    def _provider_payment(
        self, conn: Conn, order: Order, found: PaymentRequestView, provider: str
    ) -> Payment | None:
        """The payment this provider already recorded for the request's hosted page: its
        provider, request and reference, money in. Read from the payments themselves, not
        from the request's ``payment_id``: a request paid by hand first points at the cash,
        and the provider's payment recorded on it after is still told again (#5666,
        Square's ``payment.updated``)."""
        return next(
            (
                p
                for p in self.store.payments(order.id, conn=conn)
                if p.provider == provider
                and p.payment_request_id == found.id
                and p.reference == found.provider_ref
                and p.amount_minor > 0
            ),
            None,
        )

    def _apply_event(
        self,
        conn: Conn,
        order: Order,
        found: PaymentRequestView,
        provider: str,
        event: ProviderEvent,
        by: Actor,
    ) -> tuple[EventOutcome, Payment | None]:
        if event.kind == "expired":
            if found.status == "open":
                payments.set_request_status(conn, found.id, "expired")
                self._event(conn, order, by, "payment_request.expired", request_id=found.id)
            return "recorded", None
        if event.kind in ("pending", "failed"):
            # #4958: money on its way, or money that did not come. Neither is a payment.
            # A request already past ``pending`` keeps its status: the provider does not
            # keep event order, so a late ``pending`` must not undo a ``paid``.
            if found.status != "open" and not (
                event.kind == "failed" and found.status == "pending"
            ):
                return "ignored", None
            payments.set_request_status(conn, found.id, event.kind)
            self._event(conn, order, by, f"payment_request.{event.kind}", request_id=found.id)
            return "recorded", None
        if event.kind == "approved":
            # #4959: ScadBuddy decides whether an approval is captured. Only an open or
            # failed request moves to ``pending``; the service calls the provider after
            # this commits, never under the lock. A cancelled or paid request's approval
            # is left uncaptured.
            # An order that no longer takes money (ended, or a cart) is never
            # captured, whatever its request reads.
            if order.status in ENDED or order.unsubmitted or found.status not in CAPTURABLE:
                logger.info(
                    "approval of payment request %s left uncaptured: it is %s, its order %s",
                    found.id,
                    found.status,
                    order.status,
                )
                return "ignored", None
            payments.set_request_status(conn, found.id, "pending")
            payments.mark_capture_pending(conn, found.id)
            self._event(
                conn,
                order,
                by,
                "payment_request.pending",
                request_id=found.id,
                approved=True,
                event_id=event.event_id,
            )
            return "recorded", None
        if event.kind == "fee":
            return self._late_fee(conn, order, found, provider, event, by)
        if event.kind == "refund_failed":
            return self._reverse_refund(conn, order, provider, event, by)
        if event.kind not in ("paid", "refunded"):
            return "ignored", None
        if event.currency != order.currency:
            return "currency_mismatch", None
        if event.kind == "refunded" and event.amount_minor is None:
            # No amount: a guess at a full refund could be wrong, so nothing is written.
            return "ignored", None
        if event.kind == "refunded" and payments.reversed_by_failure(
            conn, provider, event.event_id
        ):
            # #5681: the refund's own failure was told first, so the money never left.
            return "ignored", None
        told = (
            self._provider_payment(conn, order, found, provider) if event.kind == "paid" else None
        )
        if told is not None:
            # A hosted page is paid once: this is the same money told again. A provider
            # that tells the fee only in a later update of the same payment (#5666:
            # Square's ``payment.updated``) adds it now, on that payment, once.
            # #8685: what this telling says of the payment fills its details.
            self.store.add_details(conn, told.id, event.details)
            if event.fee_minor and self._write_fee(
                conn, order, told.id, provider, event.fee_minor, by
            ):
                return "recorded", told
            return "ignored", None
        amount = found.amount_minor if event.amount_minor is None else event.amount_minor
        payment = self.store.insert_payment(
            conn,
            order.id,
            amount_minor=amount if event.kind == "paid" else -amount,
            method=event.method or provider,
            reference=event.provider_ref,
            received_at=None,
            notes="",
            provider=provider,
            payment_request_id=found.id,
            details=event.details,
            request_details=event.kind == "paid",
        )
        self._event(
            conn,
            order,
            by,
            "payment.added",
            payment_id=payment.id,
            payment_request_id=found.id,
            provider=provider,
        )
        if event.kind == "refunded":
            return "recorded", payment
        # A request already paid keeps the payment that paid it first.
        if found.status != "paid":
            payments.set_request_status(conn, found.id, "paid", payment_id=payment.id)
        self._close_balance(conn, order, payment)
        self._close_deposit(conn, order, payment)
        if event.fee_minor:
            # Job cost spec §4.4: the provider's fee, in the payment's own transaction.
            self._write_fee(conn, order, payment.id, provider, event.fee_minor, by)
        return "recorded", payment

    def _reverse_refund(
        self, conn: Conn, order: Order, provider: str, event: ProviderEvent, by: Actor
    ) -> tuple[EventOutcome, Payment | None]:
        """#5681: a refund that failed or was cancelled. When the refund was recorded, a
        positive payment cancels its negative one, with its amount, provider, request and
        reference taken from the refund's own row (in the order's currency), never from the
        event, so the customer's page can pair them. A refund closes no request, so this
        opens or closes none, and the balance follows from the payments sum. A refund not
        told yet (it never succeeded, or its event comes later: the provider does not keep
        order) is kept at once as ``ignored``: no payment, no retry and no order change
        told, since nothing on the order moved. The event's row names the refund
        (``payment_events.reverses``), so the refund told after it writes nothing
        (``_apply_event``). A refund told without money (no amount) is ignored too."""
        if event.reverses is None:
            return "ignored", None
        told, refund_id = payments.told_event(conn, provider, event.reverses)
        if not told:
            return "ignored", None
        refund = next(
            (p for p in self.store.payments(order.id, conn=conn) if p.id == refund_id), None
        )
        if refund is None or refund.amount_minor >= 0:
            return "ignored", None
        payment = self.store.insert_payment(
            conn,
            order.id,
            amount_minor=-refund.amount_minor,
            method=provider,
            reference=refund.reference,
            received_at=None,
            notes="",
            provider=refund.provider,
            payment_request_id=refund.payment_request_id,
        )
        self._event(
            conn,
            order,
            by,
            "payment.added",
            payment_id=payment.id,
            payment_request_id=refund.payment_request_id,
            provider=provider,
        )
        return "recorded", payment

    def _write_fee(
        self, conn: Conn, order: Order, payment_id: str, provider: str, fee_minor: int, by: Actor
    ) -> bool:
        """The provider's fee for ``payment_id`` as a ``payment_fee`` cost entry, and whether
        this call wrote it. The unique ``(order_id, kind, source)`` index keeps it to one
        per payment (``insert_cost_entry`` writes ON CONFLICT DO NOTHING)."""
        fee, written = self.store.insert_cost_entry(
            conn,
            order.id,
            CostEntryInput(
                kind="payment_fee",
                amount_minor=fee_minor,
                source=f"payment:{payment_id}",
                note=f"{provider} fee",
            ),
            created_by=by,
        )
        if written:
            self._event(
                conn,
                order,
                by,
                "cost.added",
                entry_id=fee.id,
                item_id=None,
                entry_kind=fee.kind,
                amount_minor=fee.amount_minor,
            )
        return written

    def _late_fee(
        self,
        conn: Conn,
        order: Order,
        found: PaymentRequestView,
        provider: str,
        event: ProviderEvent,
        by: Actor,
    ) -> tuple[EventOutcome, Payment | None]:
        """#4958: a fee the provider knew only after it told the payment. It goes on the
        payment this provider made for the request (a paid request's own, or one recorded
        on a request paid by hand), under the order's lock taken by the caller, once: a
        payment that already has its fee keeps it. Events come in any order, so a fee
        whose payment is not recorded yet is `EventTooEarlyError`: the transaction rolls
        back, its event row too, and the provider's retry is read again. Only while the
        request is open or pending and the event is younger than `FEE_RETRY_WINDOW`:
        after that the payment is not coming, and the event is recorded as ignored, so
        a poison event is not answered 503 for ever."""
        if not event.fee_minor:
            return "ignored", None
        payment = self._provider_payment(conn, order, found, provider)
        if payment is None:
            young = (
                event.created_at is not None
                and datetime.now(UTC) - event.created_at < FEE_RETRY_WINDOW
            )
            if found.status not in ("open", "pending") or not young:
                return "ignored", None
            raise EventTooEarlyError(
                f"the {provider} payment this fee belongs to is not recorded yet"
            )
        # #8685: the fee's balance transaction fills the payment's details.
        self.store.add_details(conn, payment.id, event.details)
        written = self._write_fee(conn, order, payment.id, provider, event.fee_minor, by)
        return ("recorded" if written else "ignored"), payment

    # -- time and cost entries (job cost spec 2026-11-05 §4.3-4.5, #5326) ---------------
    # A record of what the job took, allowed in every status, ended and on hold included:
    # a fee or a label often arrives after the order moved on. Nothing here moves a status.
    # A visitor's cart is no job yet, and the draft sweep would drop its entries with it:
    # ``order_not_submitted`` (#5282).

    def _entry_item(self, conn: Conn, order: Order, item_id: str | None) -> list[OrderItem]:
        return [] if item_id is None else [self._item_of(conn, order, item_id)]

    def add_time_entry(
        self, order_id: str, body: TimeEntryInput, by: Actor, *, labour_rate: LabourRate
    ) -> tuple[TimeEntry, bool]:
        """Time spent, at the labour rate now (copied, in the order's minor units, under
        the order's lock, so a currency change cannot slip in between), and whether this
        call wrote it: a second write of one ``source`` returns the first entry and writes
        nothing, not even an audit row. ``order_not_submitted`` on a cart."""
        with self.store.transaction() as conn:
            order = self._lock(conn, order_id)
            check_submitted(order)
            items = self._entry_item(conn, order, body.order_item_id)
            rate = (
                to_minor(labour_rate.per_hour, order.currency)
                if order.currency == labour_rate.currency
                else None
            )
            entry, written = self.store.insert_time_entry(
                conn, order.id, body, rate_minor_per_hour=rate, created_by=by
            )
            if not written:
                return entry, False
            self._event(
                conn,
                order,
                by,
                "time.added",
                entry_id=entry.id,
                item_id=entry.order_item_id,
                entry_kind=entry.kind,
                minutes=entry.minutes,
            )
        self._told(_Change(order, [(item, None) for item in items]))
        return entry, True

    def remove_time_entry(self, order_id: str, entry_id: str, by: Actor) -> None:
        with self.store.transaction() as conn:
            order = self._lock(conn, order_id)
            entry = self.store.delete_time_entry(conn, order.id, entry_id)
            if entry is None:
                raise LifecycleError(
                    "time_entry_not_found",
                    f"no time entry {entry_id} of order {order.label}",
                    not_found=True,
                )
            self._event(
                conn,
                order,
                by,
                "time.removed",
                entry_id=entry.id,
                item_id=entry.order_item_id,
                entry_kind=entry.kind,
                minutes=entry.minutes,
            )
            items = self._entry_item(conn, order, entry.order_item_id)
        self._told(_Change(order, [(item, None) for item in items]))

    def add_cost_entry(
        self, order_id: str, body: CostEntryInput, by: Actor
    ) -> tuple[CostEntry, bool]:
        """Money spent, and whether this call wrote it: a second write of one ``source``
        returns the first entry and writes nothing, not even an audit row.
        ``order_not_submitted`` on a cart. A ``purchase:`` source is a recorded
        purchase's alone (`purchase_cost_linked`, #6133): use ``record_purchase``. An
        ``invoice_line:`` source is an invoice line link's alone (`invoice_line_cost_linked`,
        #9006 K3): scadbuddy-core writes it."""
        if body.source is not None and body.source.startswith(PURCHASE_SOURCE_PREFIX):
            raise LifecycleError(
                "purchase_cost_linked",
                "a purchase: cost entry is written only by recording the purchase",
            )
        if body.source is not None and body.source.startswith(INVOICE_LINE_SOURCE_PREFIX):
            raise LifecycleError(
                "invoice_line_cost_linked",
                "an invoice_line: cost entry is written only by linking the invoice line",
            )
        with self.store.transaction() as conn:
            order = self._lock(conn, order_id)
            check_submitted(order)
            items = self._entry_item(conn, order, body.order_item_id)
            entry, written = self.store.insert_cost_entry(conn, order.id, body, created_by=by)
            if not written:
                return entry, False
            self._event(
                conn,
                order,
                by,
                "cost.added",
                entry_id=entry.id,
                item_id=entry.order_item_id,
                entry_kind=entry.kind,
                amount_minor=entry.amount_minor,
            )
        self._told(_Change(order, [(item, None) for item in items]))
        return entry, True

    def add_assistant_cost(
        self,
        order_id: str,
        *,
        session_id: str,
        order_item_id: str | None,
        cost_usd: Decimal,
        usd_rate: UsdRate,
        by: Actor,
    ) -> tuple[CostEntry | None, bool]:
        """The assistant's spend in one session (§4.4, #5330): one ``assistant`` entry,
        source ``ai_session:<id>``, in the order's currency at ``usd_rate`` (converted
        under the order's lock, as a time entry's rate is), its note keeping the USD
        figure. An item that is gone or not the order's puts the entry on the order. A
        second report of the session returns the first entry and writes nothing, whatever
        its amount; a first report under one minor unit writes nothing
        and answers ``None``, so the agent keeps it to report with more spend."""
        with self.store.transaction() as conn:
            order = self._lock(conn, order_id)
            # A visitor's cart is no job yet: nothing is spent on it (storefront spec §6.3).
            check_submitted(order)
            # The item the session revised may be gone by now (a draft item deleted before
            # the report landed): the spend still counts, on the order.
            found = None if order_item_id is None else self.store.item(order_item_id, conn=conn)
            items = [found] if found is not None and found.order_id == order.id else []
            order_item_id = items[0].id if items else None
            factor = usd_rate.factor(order.currency)
            if factor is None:
                raise LifecycleError(
                    "currency_unconvertible",
                    f"{order.label} is in {order.currency}; the USD rate is in {usd_rate.currency}",
                )
            amount = to_minor(cost_usd * factor, order.currency)
            source = f"ai_session:{session_id}"
            if amount < 1:
                return self.store.cost_entry_of_source(conn, order.id, "assistant", source), False
            body = CostEntryInput(
                order_item_id=order_item_id,
                kind="assistant",
                amount_minor=amount,
                note=f"assistant session {session_id}: {cost_usd} USD",
                source=source,
            )
            entry, written = self.store.insert_cost_entry(conn, order.id, body, created_by=by)
            if not written:
                return entry, False
            self._event(
                conn,
                order,
                by,
                "cost.added",
                entry_id=entry.id,
                item_id=entry.order_item_id,
                entry_kind=entry.kind,
                amount_minor=entry.amount_minor,
            )
        self._told(_Change(order, [(item, None) for item in items]))
        return entry, True

    def remove_cost_entry(self, order_id: str, entry_id: str, by: Actor) -> None:
        """An entry removed. A recorded purchase's entry (``purchase:<source>``, #6133) is
        refused (`purchase_cost_linked`): its charge goes with it, through
        ``decline_purchase``. An invoice line link's entry (``invoice_line:<line>``, #9006
        K3) is refused (`invoice_line_cost_linked`): the line's links own it."""
        with self.store.transaction() as conn:
            order = self._lock(conn, order_id)
            entry = self.store.delete_cost_entry(conn, order.id, entry_id)
            if entry is None:
                raise LifecycleError(
                    "cost_entry_not_found",
                    f"no cost entry {entry_id} of order {order.label}",
                    not_found=True,
                )
            if entry.source is not None and entry.source.startswith(PURCHASE_SOURCE_PREFIX):
                # The delete rolls back with the refusal.
                raise LifecycleError(
                    "purchase_cost_linked",
                    f"cost entry {entry_id} is a recorded purchase's: change it or mark the"
                    " purchase not needed instead",
                )
            if entry.source is not None and entry.source.startswith(INVOICE_LINE_SOURCE_PREFIX):
                raise LifecycleError(
                    "invoice_line_cost_linked",
                    f"cost entry {entry_id} is an invoice line's: change the line's links instead",
                )
            self._event(
                conn,
                order,
                by,
                "cost.removed",
                entry_id=entry.id,
                item_id=entry.order_item_id,
                entry_kind=entry.kind,
                amount_minor=entry.amount_minor,
            )
            items = self._entry_item(conn, order, entry.order_item_id)
        self._told(_Change(order, [(item, None) for item in items]))

    # -- purchases (#6133, spec 2026-11-13 §10) -----------------------------------------

    def _purchase_source(self, conn: Conn, order: Order, source_id: str) -> PurchaseSource:
        source = self.store.lock_purchase_source(conn, order.id, source_id)
        if source is None:
            raise LifecycleError(
                "source_not_found",
                f"no purchase link {source_id} of order {order.label}",
                not_found=True,
            )
        return source

    @staticmethod
    def _purchase_open(order: Order) -> None:
        """A purchase changes only while the order is `draft` or `quoted`
        (`purchase_locked`): past acceptance a later price change is its own charge on the
        after-acceptance route (#5351)."""
        if order.status not in OPEN_FOR_EDITS:
            raise LifecycleError(
                "purchase_locked",
                f"order {order.label} is {order.status}: its purchases are fixed; change what"
                f" it charges with PUT /orders/{order.id}/charges/after-acceptance",
            )

    def _purchase_items(
        self, conn: Conn, source: PurchaseSource
    ) -> list[tuple[OrderItem, int | None]]:
        item = self.store.item(source.item_id, conn=conn)
        return [] if item is None else [(item, None)]

    def _rehandle(self, conn: Conn, order: Order, rules: OrderRules) -> None:
        """The order's `handling` charge as its recorded purchases now say
        (`money.handling_minor`); none at 0. An order not in the shop's currency takes the
        percent only: the flat amount is in the shop's currency."""
        charges = self.store.charges(order.id, conn=conn)
        amounts = [charge.amount_minor for charge in charges if charge.kind == "purchase"]
        flat = rules.purchase_fee_flat_minor if order.currency == rules.shop_currency else 0
        amount = handling_minor(amounts, flat_minor=flat, percent=rules.purchase_fee_percent)
        self.store.set_handling(conn, order.id, amount or None)

    def _repriced(self, conn: Conn, order: Order, by: Actor) -> Order:
        """The handling fee and the auto tax recomputed after a purchase changed, on one
        read of the rules."""
        rules = self.rules()
        self._rehandle(conn, order, rules)
        self._retax(conn, order, by, rules)
        return self.store.order(order.id, conn=conn) or order

    def record_purchase(
        self, order_id: str, source_id: str, body: PurchaseRecordInput, by: Actor
    ) -> tuple[PurchaseSource, bool]:
        """What the shop paid for the purchase link ``source_id`` (spec §10.2), in one
        transaction under the order's lock: a cost entry on the link's item (kind
        ``body.cost_kind``, source ``purchase:<source id>``), a `purchase` charge of the
        same amount that names the link, labelled by `purchase_label`, the link `recorded`
        with both ids, the handling fee and the auto tax recomputed, and the audit row
        ``purchase.recorded``. Returns the link, and whether this call wrote it: a second
        record of a recorded link with the same amount and cost kind returns it as it is
        and writes nothing; one that differs is `purchase_recorded` (a change is
        ``update_purchase``). With ``body.invoice_line_id`` (#9006 K3) no cost entry is
        written: the link names the entry the line's link to the order wrote (source
        ``invoice_line:<line id>``), and the charge is ``body.amount_minor`` or that entry's
        amount; scadbuddy-core keeps the link's ``cost_entry_id`` when the line's links
        change. Refusals: `source_not_found` (404), `order_not_submitted` on a cart,
        `order_cancelled`/`order_closed`, `purchase_locked` past `quoted`,
        `purchase_not_pending` for a link marked not needed, `invoice_line_not_linked` when
        the line has no cost entry on the order, and `invoice_line_taken` when another
        purchase names that entry."""
        line_id = None if body.invoice_line_id is None else str(body.invoice_line_id)
        with self.store.transaction() as conn:
            order = self._lock(conn, order_id)
            check_submitted(order)
            self._not_ended(order)
            source = self._purchase_source(conn, order, source_id)
            if source.status == "recorded":
                asked = (
                    body.amount_minor or source.amount_minor,
                    source.cost_kind if line_id else body.cost_kind,
                    line_id,
                )
                if (source.amount_minor, source.cost_kind, source.invoice_line_id) != asked:
                    raise LifecycleError(
                        "purchase_recorded",
                        f"purchase link {source.id} is already recorded at"
                        f" {source.amount_minor} ({source.cost_kind}); change it with"
                        f" PATCH /orders/{order.id}/purchases/{source.id}",
                    )
                return source, False
            self._purchase_open(order)
            if source.status != "pending":
                raise LifecycleError(
                    "purchase_not_pending",
                    f"purchase link {source.id} is marked not needed; nothing is bought for it",
                )
            if line_id is None:
                assert body.amount_minor is not None  # PurchaseRecordInput's check
                entry, _ = self.store.insert_cost_entry(
                    conn,
                    order.id,
                    CostEntryInput(
                        order_item_id=source.item_id,
                        kind=body.cost_kind,
                        amount_minor=body.amount_minor,
                        note=body.note,
                        source=f"{PURCHASE_SOURCE_PREFIX}{source.id}",
                    ),
                    created_by=by,
                )
            else:
                entry = self._line_entry(conn, order, line_id)
            amount = body.amount_minor or entry.amount_minor
            charge = self.store.insert_purchase_charge(
                conn,
                order.id,
                source.id,
                label=purchase_label(source),
                amount_minor=amount,
            )
            self.store.set_purchase(
                conn,
                source.id,
                status="recorded",
                cost_entry_id=entry.id,
                charge_id=charge.id,
                invoice_line_id=line_id,
            )
            order = self._repriced(conn, order, by)
            self._event(
                conn,
                order,
                by,
                "purchase.recorded",
                source_id=source.id,
                item_id=source.item_id,
                amount_minor=amount,
                cost_kind=entry.kind,
                entry_id=entry.id,
                charge_id=charge.id,
                **({} if line_id is None else {"invoice_line_id": line_id}),
            )
            recorded = self._purchase_source(conn, order, source.id)
            items = self._purchase_items(conn, source)
        self._told(_Change(order, items))
        return recorded, True

    def _line_entry(self, conn: Conn, order: Order, line_id: str) -> CostEntry:
        """The cost entry the invoice line's link wrote on the order, which no other
        purchase names."""
        entry = self.store.cost_entry_of_source(
            conn, order.id, "material", f"{INVOICE_LINE_SOURCE_PREFIX}{line_id}"
        )
        if entry is None:
            raise LifecycleError(
                "invoice_line_not_linked",
                f"invoice line {line_id} has no cost entry on order {order.label}: link the"
                f" line to the order or its item first (PUT /inventory/invoice-lines/{line_id}"
                "/links)",
            )
        taken = self.store.purchase_of_entry(conn, entry.id)
        if taken is not None:
            raise LifecycleError(
                "invoice_line_taken",
                f"purchase link {taken} already names invoice line {line_id}'s cost entry",
            )
        return entry

    def update_purchase(
        self, order_id: str, source_id: str, body: PurchaseUpdateInput, by: Actor
    ) -> PurchaseSource:
        """A recorded purchase changed (spec §10.2): its cost entry and its charge
        together (each field given replaces its value; the amount is both), or only the
        charge for a purchase recorded from an invoice line (that entry is the line link's),
        then the handling fee and the auto tax, and the audit row ``purchase.updated`` with
        the amount before. Refusals as ``record_purchase``'s, and `purchase_not_recorded` for a
        link that is not recorded."""
        with self.store.transaction() as conn:
            order = self._lock(conn, order_id)
            check_submitted(order)
            self._not_ended(order)
            source = self._purchase_source(conn, order, source_id)
            self._purchase_open(order)
            if source.status != "recorded":
                raise LifecycleError(
                    "purchase_not_recorded",
                    f"purchase link {source.id} is {source.status}: record it first",
                )
            assert source.charge_id is not None and source.amount_minor is not None
            amount = source.amount_minor if body.amount_minor is None else body.amount_minor
            kind = source.cost_kind if body.cost_kind is None else body.cost_kind
            if source.invoice_line_id is None:
                assert source.cost_entry_id is not None and kind is not None
                entries = self.store.cost_entries(order.id, conn=conn)
                [entry] = [e for e in entries if e.id == source.cost_entry_id]
                self.store.update_cost_entry(
                    conn,
                    entry.id,
                    amount_minor=amount,
                    kind=kind,
                    note=entry.note if body.note is None else body.note,
                )
            else:
                # The entry is the invoice line link's (scadbuddy-core's), or gone with the
                # link: the charge alone changes.
                kind = source.cost_kind
            self.store.set_charge_amount(conn, source.charge_id, amount)
            order = self._repriced(conn, order, by)
            self._event(
                conn,
                order,
                by,
                "purchase.updated",
                source_id=source.id,
                item_id=source.item_id,
                before_minor=source.amount_minor,
                amount_minor=amount,
                cost_kind=kind,
            )
            updated = self._purchase_source(conn, order, source.id)
            items = self._purchase_items(conn, source)
        self._told(_Change(order, items))
        return updated

    def decline_purchase(
        self, order_id: str, source_id: str, shop_note: str, by: Actor
    ) -> PurchaseSource:
        """A purchase link the shop does not buy (spec §10.2): a recorded one loses its
        charge, and its cost entry unless it was recorded from an invoice line (that entry is
        the line link's and stays), the link is `not_needed` with ``shop_note`` (trimmed;
        the customer reads it), the handling fee and the auto tax are recomputed, and the
        audit row is ``purchase.declined``. A link already not needed is returned as it
        is, and nothing is written. Refusals as ``record_purchase``'s."""
        shop_note = shop_note.strip()
        with self.store.transaction() as conn:
            order = self._lock(conn, order_id)
            check_submitted(order)
            self._not_ended(order)
            source = self._purchase_source(conn, order, source_id)
            if source.status == "not_needed":
                return source
            self._purchase_open(order)
            self.store.set_purchase(
                conn,
                source.id,
                status="not_needed",
                cost_entry_id=None,
                charge_id=None,
                shop_note=shop_note,
            )
            if source.charge_id is not None:
                self.store.delete_charge(conn, source.charge_id)
            if source.cost_entry_id is not None and source.invoice_line_id is None:
                self.store.delete_cost_entry(conn, order.id, source.cost_entry_id)
            order = self._repriced(conn, order, by)
            self._event(
                conn,
                order,
                by,
                "purchase.declined",
                source_id=source.id,
                item_id=source.item_id,
                was=source.status,
                amount_minor=source.amount_minor,
            )
            declined = self._purchase_source(conn, order, source.id)
            items = self._purchase_items(conn, source)
        self._told(_Change(order, items))
        return declined

    # -- a customer's own models (#6133 PR 4, spec 2026-11-13 §8.1, §9.3, §11) -----------

    def _item_source(self, conn: Conn, order: Order, source_id: str) -> OrderItemSource:
        source = self.store.lock_item_source(conn, order.id, source_id)
        if source is None:
            raise LifecycleError(
                "source_not_found", f"no source {source_id} of order {order.label}", not_found=True
            )
        return source

    def decline_source(
        self, order_id: str, source_id: str, reason: str, by: Actor
    ) -> OrderItemSource:
        """A print file or link the shop does not take: ``declined`` with ``reason`` (the
        shop's; the customer never reads it), audit row ``source.declined``. A declined
        file's watcher then deletes its staged copy (the caller signals ``declined``). A
        second decline writes nothing. Refusals: 404 ``source_not_found``; 409
        ``source_not_print`` for a thing to buy (``decline_purchase`` takes it),
        ``source_imported`` for one already in the library, ``order_not_submitted`` on a
        cart, ``order_cancelled`` or ``order_closed``."""
        reason = reason.strip()
        with self.store.transaction() as conn:
            order = self._lock(conn, order_id)
            check_submitted(order)
            self._not_ended(order)
            source = self._item_source(conn, order, source_id)
            if source.purpose != "print":
                raise LifecycleError(
                    "source_not_print", f"source {source_id} is a thing to buy, not a model"
                )
            if source.status == "declined":
                return source
            if source.status == "imported":
                raise LifecycleError(
                    "source_imported", f"source {source_id} is in the library already"
                )
            self.store.set_source_status(
                conn, source.id, status="declined", reason=reason or "Declined by the shop."
            )
            self._event(
                conn, order, by, "source.declined", source_id=source.id, item_id=source.item_id
            )
            [declined] = self.store.item_sources(order.id, conn=conn, source_id=source.id)
            item = self.store.item(source.item_id, conn=conn)
        self._told(_Change(order, [] if item is None else [(item, None)]))
        return declined

    def recheck_source(self, order_id: str, source_id: str, by: Actor) -> OrderItemSource:
        """A file whose check ``failed`` (every attempt timed out or crashed) waits for its
        check again: ``checking``, audit row ``source.rechecked``. The caller starts the
        check (`intake.start_checks`). A file already ``checking`` is returned as it is, so
        the caller starts its check again (a running one is joined). Refusals: 404
        ``source_not_found``; 409 ``source_not_failed`` for any other check,
        ``source_not_staged`` once its staged copy is gone, ``order_not_submitted`` on a
        cart (the back office never acts on one), ``order_cancelled`` or ``order_closed``."""
        with self.store.transaction() as conn:
            order = self._lock(conn, order_id)
            check_submitted(order)
            self._not_ended(order)
            source = self._item_source(conn, order, source_id)
            if source.kind != "file" or source.check_status not in ("failed", "checking"):
                raise LifecycleError(
                    "source_not_failed", f"source {source_id} has no failed check to run again"
                )
            if not source.staged:
                raise LifecycleError(
                    "source_not_staged", f"source {source_id} has no staged file to check"
                )
            if source.check_status == "checking":
                return source
            self.store.set_source_checking(conn, source.id)
            self._event(
                conn, order, by, "source.rechecked", source_id=source.id, item_id=source.item_id
            )
            [checking] = self.store.item_sources(order.id, conn=conn, source_id=source.id)
        self._told(_Change(order))
        return checking

    def retry_import(self, order_id: str, source_id: str, by: Actor) -> OrderItemSource:
        """ "Retry import" on a stuck file (`IMPORT_STUCK`): audit row ``source.import_retry``
        only; the caller sends the file's watcher ``retry``, which runs the import again.
        Refusals: 404 ``source_not_found``; 409 ``order_not_submitted`` on a cart, and
        ``import_not_stuck`` unless the source reads stuck and its staged file is still
        there."""
        with self.store.transaction() as conn:
            order = self._lock(conn, order_id)
            check_submitted(order)
            source = self._item_source(conn, order, source_id)
            if not source.import_stuck or not source.staged:
                raise LifecycleError(
                    "import_not_stuck", f"source {source_id} has no stuck import to retry"
                )
            self._event(
                conn, order, by, "source.import_retry", source_id=source.id, item_id=source.item_id
            )
        return source

    def hold(self, order_id: str, by: Actor) -> Order:
        return self._set_hold(order_id, by, True)

    def release(self, order_id: str, by: Actor) -> Order:
        return self._set_hold(order_id, by, False)

    def _set_hold(self, order_id: str, by: Actor, on_hold: bool) -> Order:
        with self.store.transaction() as conn:
            order = self._lock(conn, order_id)
            check_submitted(order)
            self._not_ended(order)
            if order.on_hold != on_hold:
                order = self.store.update_order_fields(conn, order.id, on_hold=on_hold)
                self._event(conn, order, by, "order.hold" if on_hold else "order.release")
        self._told(_Change(order))
        return order

    def accept_order(self, order_id: str, by: Actor) -> Order:
        """§3.5: every item not cancelled has an accepted quote; the addresses are
        copied (Ruling 11); `accepted_at` is stamped."""
        with self.store.transaction() as conn:
            accepted = self._accept_order(conn, self._lock(conn, order_id), by)
        self._told(_Change(accepted))
        return accepted

    def _accept_order(self, conn: Conn, order: Order, by: Actor, *, balance: bool = False) -> Order:
        """`accept_order` in the caller's transaction, under its lock of ``order``.
        ``balance`` opens the balance request even when the order asked for no money
        before (`_open_balance`)."""
        check_submitted(order)
        if order.status not in OPEN_FOR_EDITS:
            raise LifecycleError("order_not_acceptable", f"order {order.label} is {order.status}")
        self._not_on_hold(order)
        self._no_pending_purchase(conn, order)
        self._no_payment_in_flight(conn, order)
        items = self.store.items(order.id, conn=conn)
        open_items = [item for item in items if item.status != "cancelled"]
        if not open_items:
            raise LifecycleError("no_open_items", f"order {order.label} has no open items")
        unquoted = [item.id for item in open_items if item.status != "approved"]
        if unquoted:
            raise LifecycleError(
                "items_not_quoted",
                f"{len(unquoted)} item(s) of order {order.label} have no accepted quote",
                items=unquoted,
            )
        snapshots: dict[str, AddressSnapshot | None] = {}
        for name in ("shipping_address_id", "billing_address_id"):
            address_id = getattr(order, name)
            found = self.store.address(address_id, conn=conn) if address_id else None
            snapshots[name.removesuffix("_id")] = (
                AddressSnapshot.model_validate(found[1].model_dump(exclude={"position"}))
                if found
                else None
            )
        self.store.update_order_fields(
            conn,
            order.id,
            shipping_address=snapshots["shipping_address"],
            billing_address=snapshots["billing_address"],
        )
        accepted = self.store.set_order_status(conn, order.id, "accepted")
        self._event(conn, order, by, "order.status", from_status=order.status, to="accepted")
        self._open_balance(conn, order, by, always=balance)
        return accepted

    def _no_pending_purchase(self, conn: Conn, order: Order) -> None:
        """Refuses (`purchase_pending`, #6133, spec 2026-11-13 §10.4) while a purchase link
        of the order is still ``pending``: the price the customer accepts or pays must
        hold what the shop buys for them. The refusal names the sources and their items."""
        pending = self.store.pending_purchases(conn, order.id)
        if not pending:
            return
        raise LifecycleError(
            "purchase_pending",
            f"order {order.label} has {len(pending)} thing(s) to buy that the shop has not"
            " priced: record or decline each purchase first",
            items=list(dict.fromkeys(item_id for _, item_id in pending)),
            sources=[source_id for source_id, _ in pending],
        )

    def _no_payment_in_flight(self, conn: Conn, order: Order, *, kind: str | None = None) -> None:
        """A pending request (of ``kind``, when given) is money on its way: what would end
        or change what it pays waits until its provider settles it (`payment_in_flight`)."""
        if any(
            r.status == "pending" and (kind is None or r.kind == kind)
            for r in payments.requests_for_order(conn, order.id)
        ):
            raise LifecycleError(
                "payment_in_flight",
                f"order {order.label} has a payment in flight; wait until it settles",
            )

    def cancel_order(
        self,
        order_id: str,
        by: Actor,
        reason: str | None = None,
        *,
        within: InTransaction | None = None,
    ) -> Order:
        """§3.5: from any state before `shipped`; cancels the open items and the open
        and failed payment requests, and keeps every fulfilled one's attempts. Allowed on
        hold (Ruling 14). A pending request is money on its way, so it refuses the cancel
        (`payment_in_flight`, #4959) until its provider settles it. The customer cancels
        only their own order (`order_not_found`), only while nothing is approved
        (storefront spec §5.5, `order_approved`) and only while no payment is recorded on
        it (`order_paid`, a deposit included: the shop refunds by hand, so the customer
        asks the shop)."""
        with self.store.transaction(within.conn if within else None) as conn:
            order = self._lock(conn, order_id)
            check_submitted(order)
            if by.kind == "customer":
                self._accepts(order, by, None, accepting=False)
            if order.status in ("shipped", *ENDED):
                raise LifecycleError(
                    "order_not_cancellable", f"order {order.label} is {order.status}"
                )
            if by.kind == "customer" and self.approved_anything(conn, order):
                raise LifecycleError(
                    "order_approved", f"order {order.label} has something approved"
                )
            if by.kind == "customer" and payments.has_payment(conn, order.id):
                raise LifecycleError("order_paid", f"order {order.label} has a payment")
            self._no_payment_in_flight(conn, order)
            change = _Change(order)
            every = self.store.items(order.id, conn=conn)
            for item in every:
                if item.status not in SETTLED:
                    moved = self.store.update_item(conn, item.id, status="cancelled")
                    change.items.append((moved, None))
            # §3.4: cancelling the order releases every quote's sliced file.
            change.released = self._quote_ids(conn, (item.id for item in every))
            change.ended = True
            # No one pays a cancelled order: its open and failed requests end with it
            # (#4959: a failed one can still be approved again and captured).
            for open_request in payments.requests_for_order(conn, order.id):
                if open_request.status not in CAPTURABLE:
                    continue
                payments.set_request_status(conn, open_request.id, "cancelled")
                self._event(
                    conn, order, by, "payment_request.cancelled", request_id=open_request.id
                )
            cancelled = self.store.set_order_status(conn, order.id, "cancelled")
            self._event(
                conn,
                order,
                by,
                "order.status",
                from_status=order.status,
                to="cancelled",
                items=[item.id for item, _ in change.items],
                reason=reason,
            )
            change.order = cancelled
        self._tell(change, within)
        return cancelled

    def approved_anything(self, conn: Conn, order: Order) -> bool:
        """Whether anything of ``order`` is approved: the order is past `quoted`, an item
        is past `quoted`, or a design was accepted. The customer cancels only before
        (storefront spec §5.5)."""
        if order.status not in OPEN_FOR_EDITS:
            return True
        for item in self.store.items(order.id, conn=conn):
            if item.status not in ("draft", "quoted", "cancelled"):
                return True
            if any(r.answer == "accepted" for r in self.store.revisions(item.id, conn=conn)):
                return True
        return False

    def close_order(self, order_id: str, by: Actor) -> Order:
        """§3.5's close rule: refused, naming every item not fulfilled or cancelled and
        every fulfilled item no shipment covers, unless the rows say `shipped`."""
        with self.store.transaction() as conn:
            order = self._lock(conn, order_id)
            self._not_ended(order)
            self._not_on_hold(order)
            items = self.store.items(order.id, conn=conn)
            shipments = self.store.shipments(order.id, conn=conn)
            unsettled = [item.id for item in items if item.status not in SETTLED]
            unshipped = _covered(items, shipments)
            fulfilled = any(item.status == "fulfilled" for item in items)
            if order.status not in DERIVED or unsettled or unshipped or not fulfilled:
                raise LifecycleError(
                    "order_not_closable",
                    f"order {order.label} cannot close: {len(unsettled)} item(s) still open,"
                    f" {len(unshipped)} fulfilled item(s) not shipped"
                    + ("" if fulfilled else ", nothing fulfilled"),
                    items=[*unsettled, *unshipped],
                )
            closed = self.store.set_order_status(conn, order.id, "closed")
            self._event(conn, order, by, "order.status", from_status=order.status, to="closed")
            # §3.4: closing the order releases every quote's sliced file.
            released = self._quote_ids(conn, (item.id for item in items))
        self._told(_Change(closed, released=released, ended=True))
        return closed

    def _reopened_status(self, conn: Conn, item: OrderItem) -> tuple[ItemStatus, bool]:
        """What a cancelled item comes back as, from its quotes and attempts: `approved`
        with an accepted quote (`failed` when its latest attempt failed), `quoted` with
        a quote not accepted, else `draft`; and whether it has an accepted quote."""
        quotes = self.store.quotes(item.id, conn=conn)
        accepted = any(quote.accepted for quote in quotes)
        if accepted and item.revised_after_acceptance:
            # #5350: priced at its kept quote, but its new design waits for its own.
            new = any(q.revision_id == item.current_revision_id for q in quotes if not q.accepted)
            return ("quoted" if new else "draft"), True
        attempts = self.store.fulfilments(item.id, conn=conn)
        latest = max(attempts, key=lambda a: a.attempt, default=None)
        if accepted:
            failed = latest is not None and latest.outcome == "failed"
            return ("failed" if failed else "approved"), True
        return ("quoted" if quotes else "draft"), False

    def _last_cancel(self, conn: Conn, order: Order) -> tuple[OrderStatus, list[str]]:
        """The status the order was cancelled from and the items that cancel took with
        it, from its audit row; an order cancelled before that row carried them goes
        back to `accepted` when it had been accepted, else `draft`, with no items."""
        for event in reversed(self.store.events(order.id, conn=conn)):
            if event.kind == "order.status" and event.detail.get("to") == "cancelled":
                before = event.detail.get("from_status")
                items = event.detail.get("items")
                if isinstance(before, str) and before in OPEN_FOR_EDITS | DERIVED:
                    ids = items if isinstance(items, list) else []
                    status: OrderStatus = before
                    return status, [each for each in ids if isinstance(each, str)]
                reason = "its cancel's audit row names no status it was cancelled from"
                break
        else:
            reason = "it has no cancel audit row"
        fallback: OrderStatus = "accepted" if order.accepted_at is not None else "draft"
        # #4725: so an order that reopened with none of its items back can be explained.
        logger.warning("order %s reopens as %s with no items: %s", order.label, fallback, reason)
        return fallback, []

    def reopen_order(self, order_id: str, by: Actor) -> Order:
        """Undo a close or a cancel.

        A closed order takes the status its rows give it again (`shipped`, as it
        closed, unless a row changed since). A cancelled one goes back to the status it
        was cancelled from, and the items that cancel took with it come back as
        `reopen_item` brings one back (an item with no accepted quote too, as `draft` or
        `quoted`: an order cancelled from `accepted`, `in_production` or `ready` takes
        such an item, #5349); then its status follows from its rows. Either way `closed_at`
        and `cancelled_at` are cleared and the quotes' sliced files are held again. A
        cancelled order back in `accepted`, `in_production` or `ready` that had asked for
        money (a deposit, or any request: its cancel ended them all) gets one open `balance`
        request for what is not paid (#5281, ``_open_balance``), even when the shop had
        cancelled the balance request before; the route links it after the commit."""
        with self.store.transaction() as conn:
            order = self._lock(conn, order_id)
            if order.status not in ENDED:
                raise LifecycleError(
                    "order_not_ended",
                    f"order {order.label} is {order.status}: only a closed or cancelled"
                    " order reopens",
                )
            restored: list[tuple[OrderItem, int | None]] = []
            if order.status == "closed":
                base: OrderStatus = "accepted"
            else:
                base, cancelled_items = self._last_cancel(conn, order)
                taken: list[tuple[OrderItem, ItemStatus, bool]] = []
                for item_id in cancelled_items:
                    item = self.store.item(item_id, conn=conn)
                    if item is None or item.order_id != order.id or item.status != "cancelled":
                        continue
                    status, priced = self._reopened_status(conn, item)
                    taken.append((item, status, priced))
                others_open = any(
                    item.status != "cancelled" for item in self.store.items(order.id, conn=conn)
                )
                if base in DERIVED and not others_open and not any(p for _, _, p in taken):
                    # Nothing would come back priced: an accepted order with no open item
                    # is one `accept_order` refuses, so it reopens open for edits instead,
                    # with every item the cancel took.
                    base = "draft"
                for item, status, priced in taken:
                    # Past `quoted` an unpriced item comes back where the order takes one
                    # (`TAKES_ITEMS`, #5349); a cancel is refused once shipped, so every
                    # base here takes one.
                    if not priced and base not in OPEN_FOR_EDITS | TAKES_ITEMS:
                        continue
                    restored.append((self.store.update_item(conn, item.id, status=status), None))
            # The status its rows give it now, written once, on one audit row.
            items = self.store.items(order.id, conn=conn)
            if base in OPEN_FOR_EDITS:
                target = _settle_open(items)
            else:
                attempted = {
                    item.id for item in items if self.store.fulfilments(item.id, conn=conn)
                }
                target = derive(
                    order.model_copy(update={"status": "accepted"}),
                    items,
                    self.store.shipments(order.id, conn=conn),
                    attempted,
                )
            reopened = self.store.reopen_order_row(conn, order.id, target)
            self._retax(conn, reopened, by)
            if order.status == "cancelled" and target in TAKES_ITEMS:
                # The cancel ended the balance request: the gate comes back with the order.
                self._open_balance(conn, reopened, by, reopened=True)
            self._event(
                conn,
                order,
                by,
                "order.status",
                from_status=order.status,
                to=target,
                reopened=True,
                items=[item.id for item, _ in restored],
            )
            self._hold(
                conn,
                (
                    quote
                    for item in items
                    if item.status != "cancelled"
                    for quote in self._standing(conn, item.id)
                ),
            )
        self._told(_Change(reopened, restored))
        return reopened

    def reopen_item(self, order_id: str, item_id: str, by: Actor) -> OrderItem:
        """Undo a cancel: the item takes the state its quotes and attempts give it
        (`_reopened_status`), and its quotes' sliced files are held again. Refused once
        the order ended (reopen the order instead). An item with no accepted quote comes
        back as `draft` or `quoted` while the order takes a new item (`draft`, `quoted`,
        and `TAKES_ITEMS`, #5349), on hold too, as every reopen; on a `shipped` order it
        is refused (`item_not_priced`), since a shipped order takes no unpriced item."""
        with self.store.transaction() as conn:
            order = self._lock(conn, order_id)
            self._not_ended(order)
            item = self._item_of(conn, order, item_id)
            if item.status != "cancelled":
                raise LifecycleError(
                    "item_not_cancelled",
                    f"item {item_id} is {item.status}: only a cancelled item reopens",
                    items=[item.id],
                )
            status, priced = self._reopened_status(conn, item)
            if not priced and order.status not in OPEN_FOR_EDITS | TAKES_ITEMS:
                raise LifecycleError(
                    "item_not_priced",
                    f"item {item_id} has no accepted quote, and order {order.label} is"
                    f" {order.status}: a shipped order takes back a priced item only",
                    items=[item.id],
                )
            item = self.store.update_item(conn, item.id, status=status)
            self._event(conn, order, by, "item.reopened", item_id=item.id, to=status)
            # After the rederive: an item reopened on a `shipped` order moves it back to
            # one `_retax` writes for, which the locked row is not.
            order = self._rederive(conn, order, by)
            self._retax(conn, order, by)
            self._hold(conn, self._standing(conn, item.id))
        self._told(_Change(order, [(item, None)]))
        return item

    # -- items (§3.3) ---------------------------------------------------------------------

    def _open_for_items(self, order: Order, what: str) -> None:
        if order.status not in OPEN_FOR_EDITS:
            raise LifecycleError(
                "item_locked",
                f"order {order.label} is {order.status}: {what} is pinned once accepted",
            )

    def _open_for_item(self, conn: Conn, order: Order, item: OrderItem, what: str) -> None:
        """As :meth:`_open_for_items`, but an item with no accepted quote on an order
        past `quoted` stays open (:func:`item_open`, #5349)."""
        if not item_open(order, self.store.quotes(item.id, conn=conn)):
            raise LifecycleError(
                "item_locked",
                f"order {order.label} is {order.status}: {what} is pinned once accepted",
                items=[item.id],
            )

    def _open_for_requote(self, conn: Conn, order: Order, item: OrderItem, what: str) -> None:
        """As :meth:`_open_for_item`, but an item revised after acceptance stays open for
        its design and price (:func:`requote_open`, #5350). The refusal names the route
        that revises an accepted item."""
        if not requote_open(order, item, self.store.quotes(item.id, conn=conn)):
            route = (
                f"; revise it with POST /orders/{order.id}/items/{item.id}"
                "/revisions/after-acceptance"
                if order.status in TAKES_ITEMS and item.kind not in NO_REVISIONS
                else ""
            )
            raise LifecycleError(
                "item_locked",
                f"order {order.label} is {order.status}: {what} is pinned once accepted{route}",
                items=[item.id],
            )

    def _open_for_slice_quote(self, conn: Conn, order: Order, item: OrderItem) -> bool:
        """As :meth:`_open_for_requote` for a `slice` quote and its acceptance, but an
        accepted item also takes a settings-only re-quote (:func:`settings_requote_open`,
        #9091). Whether it is one."""
        quotes = self.store.quotes(item.id, conn=conn)
        if not requote_open(order, item, quotes) and settings_requote_open(
            order, item, quotes, self.store.fulfilments(item.id, conn=conn)
        ):
            return True
        self._open_for_requote(conn, order, item, "an item's price")
        return False

    def _takes_item(self, order: Order, after_acceptance: bool) -> None:
        """The checks before an item is added. A plain add needs a `draft` or `quoted`
        order. An add after acceptance (#5349) needs an `accepted`, `in_production` or
        `ready` order that is not on hold: it changes what the customer gets."""
        self._not_ended(order)
        if not after_acceptance:
            if order.status in TAKES_ITEMS:
                raise LifecycleError(
                    "item_locked",
                    f"order {order.label} is {order.status}: the list of items is pinned once"
                    f" accepted; add an item with POST /orders/{order.id}/items/after-acceptance",
                )
            self._open_for_items(order, "the list of items")
            return
        if order.status in OPEN_FOR_EDITS:
            raise LifecycleError(
                "order_not_accepted",
                f"order {order.label} is {order.status}, not accepted: add the item with"
                f" POST /orders/{order.id}/items",
            )
        if order.status not in TAKES_ITEMS:
            raise LifecycleError(
                "item_locked",
                f"order {order.label} is {order.status}: it takes no new item once shipped",
            )
        self._not_on_hold(order)

    def _added(
        self,
        conn: Conn,
        order: Order,
        item: OrderItem,
        by: Actor,
        after_acceptance: bool,
        **detail: Any,
    ) -> None:
        """The add's audit row. After acceptance it is ``item.added_after_acceptance``,
        naming the item and the status the order had (#5349). A past print's item names
        the archives it was taken from (#4777)."""
        if item.origin_archive_ids:
            detail["origin_archive_ids"] = item.origin_archive_ids
        if after_acceptance:
            self._event(
                conn,
                order,
                by,
                "item.added_after_acceptance",
                item_id=item.id,
                title=item.title,
                quantity=item.quantity,
                order_status=order.status,
                **detail,
            )
        else:
            self._event(conn, order, by, "item.added", item_id=item.id, **detail)

    def _revise(
        self,
        conn: Conn,
        order: Order,
        item: OrderItem,
        by: Actor,
        *,
        reference: Reference,
        colours: Sequence[ColourSlot],
        note: str = "",
        output_id: str | UnsetType | None = UNSET,
        amend: bool = False,
        repair: bool = False,
        after_acceptance: bool = False,
    ) -> tuple[OrderItem, Revision]:
        """The item's next design revision, and the item's design a copy of it (spec
        2026-11-02 §4.1): the one caller of `OrderStore.set_design`. The newest revision,
        when it is sent and unanswered, is `superseded`. An unset ``output_id`` keeps the
        item's while the reference stays, and clears it when the reference moves: the
        output no longer matches what the item says. Every quote goes stale (§4.3), so
        a `quoted` or `approved` item is `draft` again. The caller checks the item may
        change and rederives the order.

        With ``amend`` the current revision takes ``colours`` in place (the colours'
        fill: an item made by hand given the slots its first render made, which changes
        no design a customer saw): no new revision, nothing superseded, the quotes and
        the status kept, the audit row `revision.amended`.

        With ``repair`` (`_ensure_revision`) the new revision is the design the item
        already has: a sent, unanswered one is superseded, but the quotes and the
        status are kept, and the audit row is `revision.repaired`.

        With ``after_acceptance``, or on an item already revised after acceptance, while
        the order takes items (#5350), the accepted quote stays accepted: the price the
        customer agreed stands until a quote of the new revision is accepted. The item is
        marked ``revised_after_acceptance``, a `REQUOTED` one is `draft` again (so it is
        not printed or fulfilled at the old quote), and the audit row is
        `revision.added_after_acceptance`, naming the quote kept."""
        if isinstance(output_id, UnsetType):
            output_id = item.output_id if item.reference == reference else None
        if amend:
            assert item.current_revision_id is not None
            revision = self.store.amend_revision_colours(conn, item.current_revision_id, colours)
            item = self.store.set_design(conn, item.id, revision, output_id=output_id)
            self._event(
                conn, order, by, "revision.amended", item_id=item.id, revision_id=revision.id
            )
            return item, revision
        newest = next(reversed(self.store.revisions(item.id, conn=conn)), None)
        superseded = None
        if newest is not None and newest.sent_at is not None and newest.answer is None:
            self.store.stamp_revision(
                conn, newest.id, answer="superseded", answered_at=datetime.now(UTC), answered_by=by
            )
            superseded = newest.id
        revision = self.store.insert_revision(
            conn, item.id, reference=reference, colours=colours, note=note, created_by=by
        )
        requote = (
            not repair
            and order.status in TAKES_ITEMS
            and (after_acceptance or item.revised_after_acceptance)
        )
        kept = None
        if requote:
            kept = next((q.id for q in self.store.quotes(item.id, conn=conn) if q.accepted), None)
        item = self.store.set_design(conn, item.id, revision, output_id=output_id)
        detail: dict[str, Any] = {}
        if requote:
            item = self.store.update_item(
                conn,
                item.id,
                revised_after_acceptance=True,
                status="draft" if item.status in REQUOTED else UNSET,
            )
            detail = {"order_status": order.status, "accepted_quote_id": kept}
        elif not repair:
            self.store.unaccept_quotes(conn, item.id)
            if item.status in ("quoted", "approved"):
                item = self.store.update_item(conn, item.id, status="draft")
        kind = "revision.repaired" if repair else "revision.added"
        self._event(
            conn,
            order,
            by,
            "revision.added_after_acceptance" if requote else kind,
            item_id=item.id,
            revision_id=revision.id,
            number=revision.number,
            superseded=superseded,
            **detail,
        )
        return item, revision

    def _ensure_revision(self, conn: Conn, order: Order, item: OrderItem, by: Actor) -> OrderItem:
        """The rollout's repair (spec 2026-11-02 §4.1): an item with a design whose copy
        is not its current revision's, because a build before revisions wrote it (no
        current revision) or edited it (a reference or colours its revision lacks), gets
        its next revision made from the copy (`_revise` with ``repair``). Anything else,
        and an item of an ended order or a settled item (whose record stays as it was), is
        returned as it is, writing nothing."""
        if item.kind == "custom" or item.reference is None:
            return item
        if order.status in ENDED or item.status in SETTLED:
            return item
        if item.current_revision_id is not None:
            current = self.store.revision(item.current_revision_id, conn=conn)
            if (
                current is not None
                and current.reference == item.reference
                and current.colours == item.colours
            ):
                return item
        item, _ = self._revise(
            conn,
            order,
            item,
            by,
            reference=item.reference,
            colours=list(item.colours),
            repair=True,
        )
        return item

    def ensure_revision(
        self, order_id: str, item_id: str, by: Actor, *, within: InTransaction | None = None
    ) -> OrderItem:
        """`_ensure_revision` in a transaction of its own, so the repair stands when the
        call that needed it is refused (a send naming the revision it superseded). Every
        path that reads the item's current revision runs it first. ``within`` runs it in
        the caller's transaction instead, so it takes no second connection; a refusal
        then rolls the repair back with the rest, and the next call repairs again."""
        with self.store.transaction(within.conn if within else None) as conn:
            order = self._lock(conn, order_id)
            before = self._item_of(conn, order, item_id)
            item = self._ensure_revision(conn, order, before, by)
        if item is not before:
            self._tell(_Change(order, [(item, None)]), within)
        return item

    def add_revision(
        self,
        order_id: str,
        item_id: str,
        by: Actor,
        resolved: ResolvedReference | None = None,
        *,
        output_id: str | UnsetType | None = UNSET,
        filaments: Mapping[int, str | None] | None = None,
        note: str = "",
        after_acceptance: bool = False,
        reuse_current: bool = False,
        from_output: str | None = None,
    ) -> Revision:
        """A new design for the item while its order is open (§4.3). Without
        ``resolved`` it repeats the current revision's reference and colours: a revision
        for new photos or a new note. ``filaments`` repins its slots as `update_item`'s
        does. A custom item has no design (`item_custom`); a request has none until its
        first revision names one (`item_has_no_design`). Past `quoted` an item with an
        accepted quote takes one only while it was revised after acceptance
        (:func:`requote_open`).

        With ``after_acceptance`` (#5350) the item is an accepted one, on an `accepted`,
        `in_production` or `ready` order not on hold: `order_not_accepted` before that,
        `item_locked` once shipped, `item_not_priced` for an item with no accepted quote
        (use the plain route), `print_in_flight` while a print of it runs,
        `item_partly_fulfilled` once an attempt of it is accepted (#5592). Its accepted
        quote stays accepted until a quote of the new revision is (`_revise`).

        With ``reuse_current`` (#4673, a slice's new design) an item whose current
        revision's reference already has ``resolved``'s commit and inputs, read under
        the order's lock after the cart's refusal (:func:`check_submitted`), gets no
        revision: that revision is returned, and nothing is written (no audit row, no
        event), so two sends that both read the old design make one. Otherwise it
        decides ``after_acceptance`` itself from the same locked rows (an accepted quote
        on a `TAKES_ITEMS` order, not yet revised after acceptance), whatever is passed.

        With ``from_output`` (#6276, a plate edit saved for the item) the item must still
        print that output, read under the order's lock: `item_output_moved` otherwise. An
        item that already prints ``output_id`` gets no revision: its current one is
        returned and nothing is written, so an edit sent again adds one revision."""
        self.ensure_revision(order_id, item_id, by)
        with self.store.transaction() as conn:
            order = self._lock(conn, order_id)
            self._not_ended(order)
            item = self._item_of(conn, order, item_id)
            self._has_designs(item)
            if from_output is not None:
                current_of = (
                    self.store.revision(item.current_revision_id, conn=conn)
                    if item.current_revision_id is not None
                    else None
                )
                if current_of is not None and item.output_id == output_id:
                    return current_of
                if item.output_id != from_output:
                    raise LifecycleError(
                        "item_output_moved",
                        f"item {item_id} prints output {item.output_id}, not {from_output}",
                        items=[item.id],
                    )
            if reuse_current and resolved is not None and item.current_revision_id is not None:
                check_submitted(order)
                current = self.store.revision(item.current_revision_id, conn=conn)
                if current is not None and (current.reference.commit, current.reference.inputs) == (
                    resolved.reference.commit,
                    resolved.reference.inputs,
                ):
                    return current
                # Which path, decided from the rows under this lock, so two slices of
                # different designs racing take the after-acceptance path once.
                after_acceptance = (
                    order.status in TAKES_ITEMS
                    and any(quote.accepted for quote in self.store.quotes(item.id, conn=conn))
                    and not item.revised_after_acceptance
                )
            self._revisable(conn, order, item, after_acceptance=after_acceptance)
            if resolved is not None:
                reference, colours = resolved.reference, list(resolved.colours)
            elif item.reference is not None:
                reference, colours = item.reference, list(item.colours)
            else:
                raise LifecycleError("item_has_no_design", f"item {item_id} has no design yet")
            if filaments is not None:
                colours = self._with_filaments(conn, colours, filaments)
            item, revision = self._revise(
                conn,
                order,
                item,
                by,
                reference=reference,
                colours=colours,
                note=note,
                output_id=output_id,
                after_acceptance=after_acceptance,
            )
            self._retax(conn, order, by)
            order = self._rederive(conn, order, by)
        self._told(_Change(order, [(item, None)]))
        return revision

    def check_revision(
        self, order_id: str, item_id: str, *, output_id: str, from_output: str
    ) -> None:
        """The refusals of `add_revision` with ``from_output``, read with no lock and
        nothing written. A plate edit (#6276) runs it before it saves its output, so a
        revision the order refuses leaves no output behind (#10859); `add_revision` checks
        again under the order's lock. An item that already prints ``output_id`` passes:
        the edit was sent again."""
        with self.store.transaction() as conn:
            order = self.store.order(order_id, conn=conn)
            if order is None:
                raise LifecycleError("order_not_found", f"no order {order_id}", not_found=True)
            self._not_ended(order)
            item = self._item_of(conn, order, item_id)
            self._has_designs(item)
            if item.output_id == output_id:
                return
            if item.output_id != from_output:
                raise LifecycleError(
                    "item_output_moved",
                    f"item {item_id} prints output {item.output_id}, not {from_output}",
                    items=[item.id],
                )
            self._revisable(conn, order, item, after_acceptance=False)
            if item.reference is None:
                raise LifecycleError("item_has_no_design", f"item {item_id} has no design yet")

    @staticmethod
    def _has_designs(item: OrderItem) -> None:
        """`item_custom` and `item_library_file`: the kinds of item with no design
        revisions."""
        if item.kind == "custom":
            raise LifecycleError("item_custom", f"item {item.id} is a custom item")
        if item.kind == "library_file":
            raise LifecycleError(
                "item_library_file",
                f"item {item.id} prints a library file: it has no design revisions;"
                " add a new item to order something else",
                items=[item.id],
            )

    def _revisable(
        self, conn: Conn, order: Order, item: OrderItem, *, after_acceptance: bool
    ) -> None:
        """`item_not_open` for a settled item, then the checks of the path the revision
        takes: after acceptance (#5350), or the plain one (:meth:`_open_for_requote`)."""
        if item.status in SETTLED:
            raise LifecycleError(
                "item_not_open", f"item {item.id} is {item.status}", items=[item.id]
            )
        if after_acceptance:
            self._revisable_after_acceptance(conn, order, item)
        else:
            self._open_for_requote(conn, order, item, "an item's design")

    def _revisable_after_acceptance(self, conn: Conn, order: Order, item: OrderItem) -> None:
        """The checks before an accepted item is revised after acceptance (#5350), past
        the item's own (not custom, not settled)."""
        if order.status in OPEN_FOR_EDITS:
            raise LifecycleError(
                "order_not_accepted",
                f"order {order.label} is {order.status}, not accepted: revise the item with"
                f" POST /orders/{order.id}/items/{item.id}/revisions",
                items=[item.id],
            )
        if order.status not in TAKES_ITEMS:
            raise LifecycleError(
                "item_locked",
                f"order {order.label} is {order.status}: its items' designs are final once shipped",
                items=[item.id],
            )
        self._not_on_hold(order)
        if not any(quote.accepted for quote in self.store.quotes(item.id, conn=conn)):
            raise LifecycleError(
                "item_not_priced",
                f"item {item.id} has no accepted quote: revise it with"
                f" POST /orders/{order.id}/items/{item.id}/revisions",
                items=[item.id],
            )
        accepted = [f for f in self.store.fulfilments(item.id, conn=conn) if f.accepted_at]
        if accepted:
            # #5592: the accepted units are real goods of the agreed design. A new design
            # would count them as made of it, or leave them uncounted; neither is true.
            # This refusal is permanent and `print_in_flight` is transient, so it answers
            # first: a caller that waits for the print to end is not refused after (#5598).
            made = sum(f.quantity for f in accepted)
            raise LifecycleError(
                "item_partly_fulfilled",
                f"item {item.id} has accepted attempts ({made} of {item.quantity} made of the"
                " agreed design): cancel the item and add one with the new design",
                items=[item.id],
            )
        if item.status in ("queued", "printing"):
            raise LifecycleError(
                "print_in_flight",
                f"item {item.id} is {item.status}: settle its print first",
                items=[item.id],
            )
        self._none_in_flight(conn, item)

    def add_item(
        self,
        order_id: str,
        by: Actor,
        resolved: ResolvedReference,
        *,
        output_id: str | None,
        quantity: int,
        title: str | None = None,
        notes: str = "",
        sku: str | None = None,
        after_acceptance: bool = False,
    ) -> OrderItem:
        """A model item. With ``after_acceptance`` (#5349) the order must be past
        `quoted` (:meth:`_takes_item`); the item starts `draft` with no quote either way,
        and the order's accepted prices and charges stay as they are."""
        entry = NewModelItem(
            resolved=resolved,
            output_id=output_id,
            quantity=quantity,
            title=title,
            notes=notes,
            sku=sku,
        )
        [item] = self.add_items(order_id, by, [entry], after_acceptance=after_acceptance)
        return item

    def add_request_item(
        self,
        order_id: str,
        by: Actor,
        *,
        title: str,
        quantity: int,
        notes: str = "",
        sku: str | None = None,
        after_acceptance: bool = False,
    ) -> OrderItem:
        """A request: what a customer wants made, before any design exists. It has no
        reference, and is approved design first; its first revision (`add_revision`
        with a resolved reference) gives it one. ``after_acceptance`` as `add_item`'s."""
        entry = NewRequestItem(title=title, quantity=quantity, notes=notes, sku=sku)
        [item] = self.add_items(order_id, by, [entry], after_acceptance=after_acceptance)
        return item

    def add_library_item(
        self,
        order_id: str,
        by: Actor,
        file: LibraryFileRef,
        *,
        quantity: int,
        title: str | None = None,
        notes: str = "",
        sku: str | None = None,
        after_acceptance: bool = False,
        origin_archive_ids: tuple[int, ...] = (),
    ) -> OrderItem:
        """A library file item (#5544): the file's id, name and library, with no template
        commit and no inputs. It starts `draft`, unpriced, approved with its quote (it has
        no design to approve first), and takes a slice quote of the file or a manual one.
        The caller has read the file from the library that serves. ``after_acceptance``
        as `add_item`'s; ``origin_archive_ids`` as `NewItem`'s."""
        entry = NewLibraryItem(
            file=file,
            quantity=quantity,
            title=title,
            notes=notes,
            sku=sku,
            origin_archive_ids=origin_archive_ids,
        )
        [item] = self.add_items(order_id, by, [entry], after_acceptance=after_acceptance)
        return item

    def add_custom_item(
        self,
        order_id: str,
        by: Actor,
        *,
        title: str,
        quantity: int,
        unit_price_minor: int,
        notes: str = "",
        sku: str | None = None,
        requires_printing: bool = False,
        accept: bool | None = None,
        after_acceptance: bool = False,
    ) -> OrderItem:
        """A custom item (#4954): a title, a quantity and a typed price, with no template
        behind it. Its price is a `manual` quote. With ``accept`` (the browser's) it is
        accepted as it is saved, so the item is `approved` at once, and a hold refuses it
        (accepting a quote advances the order). Without (the agent's, whose `write` tier
        accepts nothing) the item is `quoted`, for `accept_quote` to pin. With
        ``after_acceptance`` (#5349) the price is never accepted as it is saved: the item
        is `quoted`, and ``accept`` is refused (422). Unset, ``accept`` is the order's
        default (:func:`price_accepted`, #5283)."""
        entry = NewCustomItem(
            title=title,
            quantity=quantity,
            unit_price_minor=unit_price_minor,
            notes=notes,
            sku=sku,
            requires_printing=requires_printing,
            accept=accept,
        )
        [item] = self.add_items(order_id, by, [entry], after_acceptance=after_acceptance)
        return item

    def add_items(
        self,
        order_id: str,
        by: Actor,
        entries: Sequence[NewItem],
        *,
        after_acceptance: bool = False,
        cart_of: str | None = None,
        conn: Conn | None = None,
    ) -> list[OrderItem]:
        """Each entry added as its single add adds it, in order, in one transaction (#4777,
        order operations spec §3.1): a refusal of any adds none. ``after_acceptance`` as
        `add_item`'s, for every entry. ``cart_of`` and ``conn`` as `delete_item`'s."""
        for entry in entries:
            if isinstance(entry, NewCustomItem) and after_acceptance and entry.accept is True:
                raise LifecycleError(
                    "accept",
                    "accept: an item added after acceptance needs its quote accepted on its own",
                    unprocessable=True,
                )
        with self.store.transaction(conn) as tx:
            order = self._lock(tx, order_id)
            self._visitors_cart(tx, order, cart_of)
            self._takes_item(order, after_acceptance)
            if any(
                isinstance(entry, NewCustomItem) and price_accepted(order, entry.accept)
                for entry in entries
            ):
                self._not_on_hold(order)
            items = [self._insert_new(tx, order, by, entry, after_acceptance) for entry in entries]
            # Once for the whole add, not once per item.
            self._retax(tx, order, by)
            order = self._rederive(tx, order, by)
        if conn is None:
            self._told(_Change(order, [(item, None) for item in items]))
        return items

    def duplicate_item(
        self, order_id: str, item_id: str, by: Actor, *, after_acceptance: bool = False
    ) -> OrderItem:
        """#4955 (order operations spec 2026-11-07 §4.2): a new item of the order with the
        item's kind, current design (reference, colours and output, or library file), past
        print archives, quantity, title, notes and SKU, added as `add_items` adds one
        (``after_acceptance`` as its). No quote is copied: it is priced again. A custom
        item's price is its own field (#4954), so the copy takes its unit price (the
        accepted quote's, else the newest), accepted unless added after acceptance. A
        library file item's slots come from its first quote, as the original's did. The
        copy uses the parts the original uses per unit, set by hand or by its model's rule.
        Refused on a visitor's cart (``order_not_submitted``, #5282). The audit line says
        ``item.duplicated`` after the add's own row."""
        with self.store.transaction() as conn:
            order = self._lock(conn, order_id)
            check_submitted(order)
            self._takes_item(order, after_acceptance)
            item = self._item_of(conn, order, item_id)
            common: dict[str, Any] = {
                "quantity": item.quantity,
                "notes": item.notes,
                "sku": item.sku,
            }
            entry: NewItem
            if item.kind == "custom":
                quotes = self.store.quotes(item.id, conn=conn)
                priced = next((q for q in quotes if q.accepted), None) or max(
                    quotes, key=lambda q: q.created_at, default=None
                )
                entry = NewCustomItem(
                    title=item.title,
                    unit_price_minor=priced.unit_price_minor if priced else 0,
                    requires_printing=item.requires_printing,
                    accept=False if after_acceptance else None,
                    **common,
                )
                if price_accepted(order, entry.accept):
                    self._not_on_hold(order)
            elif item.kind == "request":
                entry = NewRequestItem(title=item.title, **common)
            elif item.library_file is not None:
                entry = NewLibraryItem(
                    file=item.library_file,
                    title=item.title,
                    origin_archive_ids=tuple(item.origin_archive_ids),
                    **common,
                )
            else:
                assert item.reference is not None
                entry = NewModelItem(
                    resolved=ResolvedReference(item.reference, list(item.colours)),
                    output_id=item.output_id,
                    title=item.title,
                    origin_archive_ids=tuple(item.origin_archive_ids),
                    **common,
                )
            copy = self._insert_new(conn, order, by, entry, after_acceptance)
            parts = [
                ItemPart(item_id=row.item_id, per_unit=row.per_unit)
                for row in self.parts.item_parts([item.id], conn=conn)[item.id]
            ]
            given = [
                ItemPart(item_id=row.item_id, per_unit=row.per_unit)
                for row in self.parts.item_parts([copy.id], conn=conn)[copy.id]
            ]
            if parts != given:
                # The original's parts, which a hand edit may have changed from the rule's.
                self.parts.set_item_parts(conn, copy.id, parts)
                self._event(
                    conn, order, by, "item.parts_set", item_id=copy.id, parts=_parts_detail(parts)
                )
            self._event(conn, order, by, "item.duplicated", item_id=copy.id, from_item_id=item.id)
            self._retax(conn, order, by)
            order = self._rederive(conn, order, by)
        self._told(_Change(order, [(copy, None)]))
        return copy

    def _insert_new(
        self, conn: Conn, order: Order, by: Actor, entry: NewItem, after_acceptance: bool
    ) -> OrderItem:
        """One entry's rows and audit, inside `add_items`' transaction."""
        if isinstance(entry, NewModelItem):
            return self._insert_model(conn, order, by, entry, after_acceptance)
        if isinstance(entry, NewLibraryItem):
            item = self.store.insert_library_item(
                conn,
                order.id,
                file=entry.file,
                quantity=entry.quantity,
                title=entry.title,
                notes=entry.notes,
                sku=entry.sku,
                origin_archive_ids=entry.origin_archive_ids,
                colours=entry.colours,
            )
            self._added(
                conn,
                order,
                item,
                by,
                after_acceptance,
                item_kind="library_file",
                library_file_id=entry.file.id,
            )
            return item
        if isinstance(entry, NewCustomItem):
            item = self.store.insert_custom_item(
                conn,
                order.id,
                title=entry.title,
                quantity=entry.quantity,
                notes=entry.notes,
                sku=entry.sku,
                requires_printing=entry.requires_printing,
            )
            self._added(conn, order, item, by, after_acceptance, item_kind="custom")
            return self._custom_price(
                conn, order, item, entry.unit_price_minor, by, accept=entry.accept
            )
        assert isinstance(entry, NewRequestItem)
        item = self.store.insert_item(
            conn,
            order.id,
            kind="request",
            reference=None,
            colours=[],
            output_id=None,
            quantity=entry.quantity,
            title=entry.title,
            notes=entry.notes,
            sku=entry.sku,
            approval="design_first",
        )
        self._added(conn, order, item, by, after_acceptance, item_kind="request")
        return item

    def _insert_model(
        self, conn: Conn, order: Order, by: Actor, entry: NewModelItem, after_acceptance: bool
    ) -> OrderItem:
        resolved = entry.resolved
        item = self.store.insert_item(
            conn,
            order.id,
            reference=resolved.reference,
            colours=resolved.colours,
            output_id=entry.output_id,
            quantity=entry.quantity,
            title=entry.title,
            notes=entry.notes,
            sku=entry.sku,
            origin_archive_ids=entry.origin_archive_ids,
            storefront_offered=entry.storefront_offered,
        )
        self._added(conn, order, item, by, after_acceptance)
        item, _ = self._revise(
            conn,
            order,
            item,
            by,
            reference=resolved.reference,
            colours=resolved.colours,
            output_id=entry.output_id,
        )
        rule = self.parts.rule(resolved.reference.slug, conn=conn)
        given = rule_parts(rule.lines, resolved.colours)
        if given:
            self.parts.set_item_parts(conn, item.id, given)
            self._event(
                conn,
                order,
                by,
                "item.parts_set",
                item_id=item.id,
                parts=_parts_detail(given),
                from_rule=True,
            )
        return item

    @staticmethod
    def _customer_accepts_price(order: Order, by: Actor, accept: bool | None) -> None:
        """An explicit ``accept`` on a storefront order is the customer's to give
        (`customer_accepts`, storefront spec §4.5)."""
        if accept and order.source == "storefront" and by.kind != "customer":
            raise LifecycleError(
                "customer_accepts",
                f"the customer accepts a price on storefront order {order.label};"
                " the shop accepts only with Accept for the customer",
            )

    def _custom_price(
        self,
        conn: Conn,
        order: Order,
        item: OrderItem,
        unit_price_minor: int,
        by: Actor,
        *,
        accept: bool | None,
    ) -> OrderItem:
        """A custom item's typed price as a `manual` quote at its quantity now, on the
        audit line: accepted and the item `approved`, or else the item `quoted`. Never
        on a cart (#5282): a quote is never written there. ``accept`` None is the
        order's default (:func:`price_accepted`); on a storefront order only the
        customer accepts it (`customer_accepts`, storefront spec §4.5)."""
        check_submitted(order)
        self._customer_accepts_price(order, by, accept)
        accept = price_accepted(order, accept)
        line = QuoteLine(
            kind="manual",
            label="Custom item",
            quantity=1,
            unit_minor=unit_price_minor,
            amount_minor=unit_price_minor,
        )
        quote = self.store.insert_quote(
            conn,
            item.id,
            source="manual",
            lines=[line],
            unit_cost_minor=unit_price_minor,
            unit_price_minor=unit_price_minor,
            quantity=item.quantity,
            created_by=by,
        )
        if not accept:
            self._event(conn, order, by, "quote.recorded", item_id=item.id, quote_id=quote.id)
            self._mail(conn, order, "price_ready", item=item.title)
            return self.store.update_item(conn, item.id, status="quoted")
        self.store.accept_quote(conn, item.id, quote.id)
        self._event(conn, order, by, "quote.accepted", item_id=item.id, quote_id=quote.id)
        return self.store.update_item(conn, item.id, status="approved")

    def update_item(
        self,
        order_id: str,
        item_id: str,
        by: Actor,
        *,
        reference: ResolvedReference | None = None,
        output_id: str | UnsetType | None = UNSET,
        quantity: int | None = None,
        title: str | None = None,
        notes: str | None = None,
        filaments: Mapping[int, str | None] | None = None,
        colours: Sequence[ColourSlot] | None = None,
        unit_price_minor: int | None = None,
        sku: str | UnsetType | None = UNSET,
        requires_printing: bool | None = None,
        accept: bool | None = None,
        approval: Approval | None = None,
        expected_revision_id: str | None = None,
    ) -> OrderItem:
        """The reference (replaced whole), the quantity and the slots' filaments while
        `draft` or `quoted`, or past that while the item has no accepted quote
        (:func:`item_open`, #5349), each dropping the accepted quote (Ruling 1; #4250 Ruling 6:
        §5.2's "changing the colours makes the next quote a new row"); title, notes and
        ``approval`` in any open state. A design change (a different reference or a
        slot's filament) is the item's next revision (spec 2026-11-02 §4.1, `_revise`);
        the item's own reference sent again changes nothing and makes none. A reference
        changed without an ``output_id`` clears the item's: the output it pointed at no
        longer matches what the item says.

        ``filaments`` (``{slot: filament_id | None}``) repins only when it changes a
        slot: the same filaments sent again write nothing and drop nothing. A slot the
        item lacks, or a filament not in the book or archived, is refused (422).
        ``colours`` gives an item made by hand, which has none, the slots its first
        render made (the quote's run, #4250); it repins nothing, as it changes no slot
        the item had, and amends the current revision rather than making one.

        A custom item (#4954) takes ``unit_price_minor`` and ``requires_printing``, which
        a model item refuses (422). A new quantity or price on it is priced at once: a
        new `manual` quote at the price sent, else at the price it has (its accepted
        quote's, or its newest's). With ``accept`` that quote is accepted and the item
        stays `approved` (refused on hold, as an accepted quote is); without (the
        agent's) the item is `quoted`. On a storefront order an explicit ``accept`` is
        `customer_accepts`, with or without a price. A ``reference`` given to it makes it
        a model item, on the normal flow: its quote is dropped as any reference change
        drops one. A custom item takes no ``approval`` (422): it has no design to approve.

        With ``expected_revision_id`` (the quote's run) it writes nothing once the item's
        current revision is another (`revision_not_newest`): the caller's work was of a
        design since replaced."""
        with self.store.transaction() as conn:
            order = self._lock(conn, order_id)
            self._not_ended(order)
            # Refused with or without a price: without one it would change nothing.
            self._customer_accepts_price(order, by, accept)
            explicit = accept is True
            accept = price_accepted(order, accept)
            item = self._item_of(conn, order, item_id)
            if item.status in SETTLED:
                raise LifecycleError("item_not_open", f"item {item_id} is {item.status}")
            if (
                expected_revision_id is not None
                and item.current_revision_id != expected_revision_id
            ):
                raise LifecycleError(
                    "revision_not_newest",
                    f"item {item_id} has a newer revision than the one rendered",
                    items=[item.id],
                )
            library = item.kind == "library_file"
            if library and reference is not None:
                raise LifecycleError(
                    "reference",
                    "reference: a library file item prints its file; add a new item to order"
                    " a template",
                    unprocessable=True,
                )
            if library and approval == "design_first":
                raise LifecycleError(
                    "approval",
                    "approval: a library file item has no design to approve first",
                    unprocessable=True,
                )
            custom = item.kind == "custom" and reference is None
            for name, value in (
                ("unit_price_minor", unit_price_minor),
                ("requires_printing", requires_printing),
            ):
                if value is not None and not custom:
                    raise LifecycleError(
                        name, f"{name}: only a custom item takes one", unprocessable=True
                    )
            if approval is not None and custom:
                raise LifecycleError(
                    "approval", "approval: a custom item has no design", unprocessable=True
                )
            price = None
            if custom:
                quotes = self.store.quotes(item.id, conn=conn)
                accepted = next((q for q in quotes if q.accepted), None)
                newest = accepted or max(quotes, key=lambda q: (q.created_at, q.id), default=None)
                current = None if newest is None else newest.unit_price_minor
                wanted = current if unit_price_minor is None else unit_price_minor
                if quantity == item.quantity:
                    quantity = None
                # A price sent to be accepted when none is: the same amount, accepted now.
                unpinned = accept and accepted is None and unit_price_minor is not None
                if wanted is not None and (quantity is not None or wanted != current or unpinned):
                    price = wanted
            base = list(reference.colours if reference is not None else item.colours)
            slots = base if base or colours is None else list(colours)
            if filaments is not None:
                slots = self._with_filaments(conn, slots, filaments)
            # Only a slot the item had can change; one the fill brings had no filament.
            before = {slot.slot: slot.filament_id for slot in base}
            refiled = any(
                slot.slot in before and before[slot.slot] != slot.filament_id for slot in slots
            )
            # The colours' fill: an item with no slots given its first render's.
            filled = not base and bool(slots)
            designed = reference.reference if reference is not None else item.reference
            amend = (
                filled
                and item.kind != "custom"
                and designed == item.reference
                and item.current_revision_id is not None
            )
            changed = reference is not None and (
                item.kind == "custom"
                or reference.reference != item.reference
                or slots != item.colours
            )
            revised = not amend and (changed or refiled or filled)
            # A library file item (#5544) has no revisions: its slots are written on it.
            recolour = library and (refiled or filled)
            if library:
                amend, revised = False, refiled
            design = not library and (revised or amend)
            repins = revised or quantity is not None or price is not None
            if repins and (quantity is not None or price is not None):
                self._open_for_item(
                    conn, order, item, "an item's reference, quantity and filaments"
                )
            elif repins:
                # A design change alone: an item revised after acceptance takes it (#5350).
                self._open_for_requote(conn, order, item, "an item's reference and filaments")
            if price is not None:
                check_submitted(order)
            if price is not None and accept:
                self._not_on_hold(order)
            if design and designed is None:
                raise LifecycleError(
                    "colours", f"item {item_id} has no design to colour", unprocessable=True
                )
            fields: dict[str, Any] = {}
            if not design and not isinstance(output_id, UnsetType):
                fields["output_id"] = output_id
            if quantity is not None:
                fields["quantity"] = quantity
            if title is not None:
                fields["title"] = title
            if notes is not None:
                fields["notes"] = notes
            if not isinstance(sku, UnsetType) and sku != item.sku:
                fields["sku"] = sku
            if requires_printing is not None and requires_printing != item.requires_printing:
                fields["requires_printing"] = requires_printing
            if approval is not None and approval != item.approval:
                fields["approval"] = approval
            if not fields and price is None and not design and not recolour:
                # Nothing changes (the item's own filaments sent again): nothing written.
                return item
            if design:
                assert designed is not None
                item, _ = self._revise(
                    conn,
                    order,
                    item,
                    by,
                    reference=designed,
                    colours=slots,
                    output_id=output_id,
                    amend=amend,
                )
            if recolour:
                item = self.store.set_library_colours(conn, item.id, slots)
            if repins and (library or not revised):
                # A revision drops the quotes itself; a quantity or price change here, and
                # any repin of a library file item, which has no revisions.
                self.store.unaccept_quotes(conn, item.id)
                fields["status"] = "draft"
            if fields:
                item = self.store.update_item(conn, item.id, **fields)
            if price is not None:
                item = self._custom_price(
                    conn, order, item, price, by, accept=True if explicit else accept
                )
            self._event(conn, order, by, "item.updated", item_id=item.id, repinned=repins)
            self._retax(conn, order, by)
            order = self._rederive(conn, order, by)
        self._told(_Change(order, [(item, None)]))
        return item

    def _with_filaments(
        self, conn: Conn, slots: list[ColourSlot], filaments: Mapping[int, str | None]
    ) -> list[ColourSlot]:
        """``slots`` with ``filaments`` applied, each named record one of the book's."""
        known = {slot.slot for slot in slots}
        unknown = sorted(set(filaments) - known)
        if unknown:
            raise LifecycleError(
                "filaments",
                f"the item has no colour slot {', '.join(map(str, unknown))}",
                unprocessable=True,
            )
        for slot, filament_id in filaments.items():
            if filament_id is None:
                continue
            record = self.store.filament(filament_id, conn=conn)
            if record is None:
                raise LifecycleError(
                    "filaments",
                    f"slot {slot}: no filament {filament_id} in the price book",
                    unprocessable=True,
                )
            if record.archived_at is not None:
                raise LifecycleError(
                    "filaments",
                    f"slot {slot}: filament {filament_id} is archived",
                    unprocessable=True,
                )
        return [
            slot.model_copy(update={"filament_id": filaments[slot.slot]})
            if slot.slot in filaments
            else slot
            for slot in slots
        ]

    def delete_item(
        self,
        order_id: str,
        item_id: str,
        by: Actor,
        *,
        cart_of: str | None = None,
        conn: Conn | None = None,
    ) -> None:
        """Only a `draft` item with no print attempt, a test print's too, deletes
        (Ruling 6, 10); else `item_not_draft`, and the caller decides whether to cancel
        it.

        With ``cart_of`` (a visitor's row id, #5282) the order must be that visitor's
        unsubmitted cart, checked under the order's lock; any other is `order_not_found`.
        With ``conn`` the delete runs in the caller's transaction, and the caller tells the
        bus (`told`) once that commits."""
        tell = conn is None
        with self.store.transaction(conn) as conn:
            order = self._lock(conn, order_id)
            self._visitors_cart(conn, order, cart_of)
            item = self._item_of(conn, order, item_id)
            if self.store.fulfilments(item.id, conn=conn, purpose=None):
                # A test print's attempt and the sliced file it holds (storefront spec
                # §4.4) stay with the record: an item printed once is cancelled.
                raise LifecycleError(
                    "item_not_draft",
                    f"item {item_id} has print attempts: cancel it instead"
                    f" (POST /orders/{order_id}/items/{item_id}/cancel)",
                    items=[item.id],
                )
            if self.store.item_has_entries(conn, item.id):
                # Logged time and costs are the job's record (#5326): never dropped with
                # the item, and its delete has no audit row for them.
                raise LifecycleError(
                    "item_has_entries",
                    f"item {item_id} has time or cost entries: remove them or cancel it"
                    f" (POST /orders/{order_id}/items/{item_id}/cancel); a recorded"
                    " purchase's cost entry goes only with its decline"
                    f" (POST /orders/{order_id}/purchases/<source id>/decline)",
                    items=[item.id],
                )
            # Its files go with it, each on the audit line, and with them their holds
            # on the blobs: nothing could show or remove an item's file once the item
            # is gone. A refusal below rolls this back.
            subjects = [item_subject(item.id)] + [
                revision_subject(r.id) for r in self.store.revisions(item.id, conn=conn)
            ]
            for subject in subjects:
                for attachment in self.store.subject_attachments(subject, conn=conn):
                    self.store.delete_attachment(conn, attachment.id)
                    self._event(
                        conn,
                        order,
                        by,
                        "attachment.removed",
                        attachment_id=attachment.id,
                        item_id=item.id,
                        filename=attachment.filename,
                        sha256=attachment.sha256,
                        was_delivered=item.delivered_attachment_id == attachment.id,
                    )
            if not self.store.delete_draft_item(conn, item.id):
                raise LifecycleError(
                    "item_not_draft",
                    f"item {item_id} is {item.status}: cancel it instead"
                    f" (POST /orders/{order_id}/items/{item_id}/cancel)",
                    items=[item.id],
                )
            self._event(conn, order, by, "item.deleted", item_id=item.id)
            self._retax(conn, order, by)
            order = self._rederive(conn, order, by)
        if tell:
            self._told(_Change(order))

    def cancel_item(self, order_id: str, item_id: str, by: Actor) -> OrderItem:
        """From any open state (§3.5); allowed on hold (Ruling 14)."""
        with self.store.transaction() as conn:
            order = self._lock(conn, order_id)
            self._not_ended(order)
            item = self._item_of(conn, order, item_id)
            if item.status in SETTLED:
                raise LifecycleError("item_not_open", f"item {item_id} is {item.status}")
            item = self.store.update_item(conn, item.id, status="cancelled")
            self._event(conn, order, by, "item.cancelled", item_id=item.id)
            self._retax(conn, order, by)
            order = self._rederive(conn, order, by)
            # §3.4: cancelling the item releases every quote's sliced file.
            released = self._quote_ids(conn, [item.id])
        self._told(_Change(order, [(item, None)], released, ended=True))
        return item

    # -- quotes (§3.4) --------------------------------------------------------------------

    def record_manual_quote(
        self, order_id: str, item_id: str, body: ManualQuoteInput, by: Actor
    ) -> Quote:
        """A typed price (Ruling 1): one `manual` line, cost = price, quantity the
        item's now; the item is `quoted` (unless already approved on another quote). A
        custom item's price is its own field (#4954): ``item_custom``."""
        self._not_a_cart(order_id)
        self.ensure_revision(order_id, item_id, by)
        with self.store.transaction() as conn:
            order = self._lock(conn, order_id)
            check_submitted(order)
            self._not_ended(order)
            item = self._item_of(conn, order, item_id)
            self._open_for_requote(conn, order, item, "an item's price")
            if item.status in SETTLED:
                raise LifecycleError("item_not_open", f"item {item_id} is {item.status}")
            if item.kind == "custom":
                raise LifecycleError(
                    "item_custom",
                    f"item {item_id} is a custom item: its price is its own field"
                    " (PATCH the item's unit_price_minor)",
                    items=[item.id],
                )
            if not has_design(item):
                raise LifecycleError(
                    "item_has_no_design", f"item {item_id} has no design yet", items=[item.id]
                )
            line = QuoteLine(
                kind="manual",
                label=body.label,
                quantity=1,
                unit_minor=body.unit_price_minor,
                amount_minor=body.unit_price_minor,
            )
            quote = self.store.insert_quote(
                conn,
                item.id,
                source="manual",
                lines=[line],
                unit_cost_minor=body.unit_price_minor,
                unit_price_minor=body.unit_price_minor,
                quantity=item.quantity,
                created_by=by,
                revision_id=item.current_revision_id,
            )
            change = self._recorded(conn, order, item, quote, by)
        self._told(change)
        return quote

    def record_archive_quote(
        self, order_id: str, item_id: str, priced: Priced, plates: Sequence[Plate], by: Actor
    ) -> Quote:
        """An `archive` quote (#4777, order operations spec §3.2): ``plates`` read from a
        past print's archives, priced at the book in force, with no sliced file. As a
        manual quote: the order open for the item's price, the item not settled, not
        custom, with a design; it names the item's current revision. Never on a cart
        (#5282, ``order_not_submitted``)."""
        self._not_a_cart(order_id)
        self.ensure_revision(order_id, item_id, by)
        with self.store.transaction() as conn:
            order = self._lock(conn, order_id)
            check_submitted(order)
            self._not_ended(order)
            item = self._item_of(conn, order, item_id)
            self._open_for_requote(conn, order, item, "an item's price")
            if item.status in SETTLED:
                raise LifecycleError("item_not_open", f"item {item_id} is {item.status}")
            if item.kind == "custom":
                raise LifecycleError(
                    "item_custom",
                    f"item {item_id} is a custom item: its price is its own field",
                    items=[item.id],
                )
            if not has_design(item):
                raise LifecycleError(
                    "item_has_no_design", f"item {item_id} has no design yet", items=[item.id]
                )
            quote = self.store.insert_quote(
                conn,
                item.id,
                source="archive",
                lines=priced.lines,
                unit_cost_minor=priced.unit_cost_minor,
                unit_price_minor=priced.unit_price_minor,
                quantity=item.quantity,
                created_by=by,
                plates=[plate.model_dump(mode="json") for plate in plates],
                revision_id=item.current_revision_id,
            )
            change = self._recorded(conn, order, item, quote, by)
        self._told(change)
        return quote

    def _recorded(
        self,
        conn: Conn,
        order: Order,
        item: OrderItem,
        quote: Quote,
        by: Actor,
        *,
        mail: bool = True,
    ) -> _Change:
        """What recording ``quote`` does past its row: the item `quoted` from `draft`,
        the audit row, the customer's `price_ready` mail unless ``mail`` is false, the
        order rederived, and §3.4's release of the item's older unaccepted quotes' sliced
        files (the newest unaccepted one is this)."""
        changed: list[tuple[OrderItem, int | None]] = []
        if item.status == "draft":
            item = self.store.update_item(conn, item.id, status="quoted")
            changed.append((item, None))
        self._event(conn, order, by, "quote.recorded", item_id=item.id, quote_id=quote.id)
        if mail:
            self._mail(conn, order, "price_ready", item=item.title)
        self._retax(conn, order, by)
        order = self._rederive(conn, order, by)
        released = [
            other.id
            for other in self.store.quotes(item.id, conn=conn)
            if not other.accepted and other.id != quote.id
        ]
        return _Change(order, changed, released)

    def record_slice_quote(
        self,
        order_id: str,
        item_id: str,
        priced: Priced,
        plates: Sequence[Plate],
        *,
        sliced_sha256: str,
        sliced_blob_key: str,
        by: Actor,
        revision_id: str | None,
        quote_id: str | None = None,
        part_settings: dict[str, dict[str, Any]] | None = None,
        printer: str | None = None,
        machine_rate_breakdown: MachineRateBreakdown | None = None,
        choices: dict[str, Any] | None = None,
        filament_plan: dict[str, Any] | None = None,
    ) -> Quote:
        """A `slice` quote (#4250, §5.2 step 5) as the ``order_item_quote`` run priced
        it, with the plates it read and the sliced file it read them from, under the id
        its ref was taken with (``quote_id``, Ruling 3). As a manual quote: the order
        open for items, the item not settled, allowed on hold (it advances nothing). It names
        the revision the run sliced; one since superseded is `revision_not_newest`.
        A ``quote_id`` already recorded (by an earlier attempt of the same operation,
        #5353) is answered with, under the order's lock, and nothing is written but the
        drop of this holder's holds on keys the recorded quote does not name (#5415: a
        re-slice that gave other bytes). The holder is shared by every attempt, so those
        holds may be a sibling attempt's that still runs; that attempt's own record is
        answered with this quote too, so it never needs them (#5448). The quote's holds
        are taken again in its own transaction, so a row never commits without them,
        whatever another attempt dropped before it. A library file item's quote (#5544)
        names no revision (``revision_id`` None): the item has none. Never on a cart
        (#5282, ``order_not_submitted``). ``choices`` and ``filament_plan`` are the print
        setup it sliced with (#4673, ``quote.print_setup``), recorded with it. An accepted
        item of any kind also takes one while :func:`settings_requote_open` holds (#9091):
        the agreed price stands until a person accepts the new quote."""
        self._not_a_cart(order_id)
        self.ensure_revision(order_id, item_id, by)
        with self.store.transaction() as conn:
            order = self._lock(conn, order_id)
            check_submitted(order)
            if quote_id is not None:
                recorded = self.store.quote(quote_id, conn=conn)
                if recorded is not None and recorded.order_item_id == item_id:
                    self.store.drop_holds(
                        conn, QUOTE_HOLDER, quote_id, keep=quote_file_keys(recorded)
                    )
                    return recorded
            self._not_ended(order)
            item = self._item_of(conn, order, item_id)
            settings = self._open_for_slice_quote(conn, order, item)
            if item.status in SETTLED:
                raise LifecycleError("item_not_open", f"item {item_id} is {item.status}")
            if revision_id != item.current_revision_id:
                raise LifecycleError(
                    "revision_not_newest",
                    f"item {item_id} has a newer revision than the one sliced",
                    items=[item.id],
                )
            agreed = next((q.id for q in self.store.quotes(item.id, conn=conn) if q.accepted), None)
            basis = QuoteBasis(
                requotes_quote_id=agreed if settings else None,
                library_file_id=item.library_file.id if item.library_file else None,
            )
            quote = self.store.insert_quote(
                conn,
                item.id,
                source="slice",
                lines=priced.lines,
                unit_cost_minor=priced.unit_cost_minor,
                unit_price_minor=priced.unit_price_minor,
                quantity=item.quantity,
                created_by=by,
                plates=[plate.model_dump(mode="json") for plate in plates],
                sliced_sha256=sliced_sha256,
                sliced_blob_key=sliced_blob_key,
                quote_id=quote_id,
                revision_id=revision_id,
                part_settings=part_settings,
                printer=printer,
                machine_rate_breakdown=machine_rate_breakdown,
                choices=choices,
                filament_plan=filament_plan,
                basis=basis,
            )
            self._hold(conn, [quote])
            # A settings re-quote is the shop's to accept (`_settings_requote`), so the
            # customer gets no price to accept.
            change = self._recorded(conn, order, item, quote, by, mail=not settings)
        self._told(change)
        return quote

    def drop_unrecorded_quote_holds(self, order_id: str, quote_id: str) -> bool:
        """A failed quote run's holds (Ruling 3), unless its quote was recorded (#5353:
        another attempt of the same operation may have recorded it): then only those on
        keys the quote does not name (#5415). Under the order's lock, which
        :meth:`record_slice_quote` takes too, so a drop never lands between that
        record's check and its commit. Whether it dropped them all."""
        with self.store.transaction() as conn:
            self._lock(conn, order_id)
            recorded = self.store.quote(quote_id, conn=conn)
            if recorded is not None:
                self.store.drop_holds(conn, QUOTE_HOLDER, quote_id, keep=quote_file_keys(recorded))
                return False
            self.store.drop_holds(conn, QUOTE_HOLDER, quote_id)
        return True

    def accept_quote(
        self,
        order_id: str,
        item_id: str,
        quote_id: str,
        by: Actor,
        *,
        within: InTransaction | None = None,
        price: RequotePrice | None = None,
    ) -> OrderItem:
        """Pins the quote (§3.4): the item is `approved`, the order `quoted` once every
        item not cancelled is. A quote of an earlier revision is `quote_stale`, and on a
        `design_first` item the quote's revision must be accepted first
        (`revision_not_accepted`); a custom item has neither. Never on a cart (#5282,
        ``order_not_submitted``). On a storefront order only the customer accepts
        (`customer_accepts`, storefront spec §6.1), and the accept that leaves every open
        item `approved` accepts the order (§6.2). A settings re-quote (#9091,
        :func:`settings_requote_open`) is accepted in place of the item's agreed quote
        while no print of the item is in flight (`print_in_flight`), by the shop only and
        only as :meth:`_settings_requote` allows. ``price`` is such a quote's price policy
        (#9090, :meth:`_price_requote`): None charges its own price, as `update_charge`
        does, and records no policy; on any other quote it is `price_not_requote`.
        ``within`` runs it in the caller's transaction."""
        return self._accept_quote_of(
            order_id, item_id, quote_id, by, for_customer=None, within=within, price=price
        )

    def _accept_quote_of(
        self,
        order_id: str,
        item_id: str,
        quote_id: str,
        by: Actor,
        *,
        for_customer: str | None,
        within: InTransaction | None = None,
        price: RequotePrice | None = None,
    ) -> OrderItem:
        """`accept_quote`, or with ``for_customer`` (a reason) the shop's accept of it for
        a storefront customer (`accept_for_customer`)."""
        outer = within.conn if within else None
        self._not_a_cart(order_id, outer)
        # A settings re-quote is the shop's to accept on any order (`_settings_requote`),
        # so the storefront's rule that only the customer accepts is not asked of it.
        basis = self.store.quote_basis(quote_id, conn=outer)
        requote = basis is not None and basis.requotes_quote_id is not None
        self._customers_accept(order_id, by, for_customer, accepting=not requote, conn=outer)
        self.ensure_revision(order_id, item_id, by, within=within)
        with self.store.transaction(within.conn if within else None) as conn:
            order = self._lock(conn, order_id)
            check_submitted(order)
            self._accepts(order, by, for_customer, accepting=not requote)
            self._not_ended(order)
            item = self._item_of(conn, order, item_id)
            quote = self.store.quote(quote_id, conn=conn)
            settings_requote = False
            if quote is not None and quote.order_item_id == item.id and quote.source == "slice":
                settings = self._open_for_slice_quote(conn, order, item)
                if settings or requote:
                    self._settings_requote(conn, order, item, quote, basis, by, for_customer)
                    # #9091: a settings re-quote is not accepted while a print of the item runs.
                    self._none_in_flight(conn, item)
                    settings_requote = True
            else:
                self._open_for_requote(conn, order, item, "an item's price")
            self._not_on_hold(order)
            if quote is None or quote.order_item_id != item.id:
                raise LifecycleError(
                    "quote_not_found", f"no quote {quote_id} of item {item_id}", not_found=True
                )
            if price is not None and not settings_requote:
                raise LifecycleError(
                    "price_not_requote",
                    f"quote {quote.id} is no settings re-quote of an accepted item: it takes no"
                    " price policy",
                    items=[item.id],
                )
            agreed = self._agreed(conn, item)
            order, item, released = self._accept_quote(conn, order, item, quote, by)
            if price is not None:
                order = self._price_requote(conn, order, item, quote, agreed, price, by)
            self._for_customer(conn, order, by, item, "quote", quote.id, for_customer)
            order = self._accepted_by_the_last(conn, order, by)
        self._tell(_Change(order, [(item, None)], released), within)
        return item

    def _agreed(self, conn: Conn, item: OrderItem) -> Quote | None:
        """The item's accepted quote, read in ``conn``."""
        return next((q for q in self.store.quotes(item.id, conn=conn) if q.accepted), None)

    def _price_requote(
        self,
        conn: Conn,
        order: Order,
        item: OrderItem,
        quote: Quote,
        agreed: Quote | None,
        price: RequotePrice,
        by: Actor,
    ) -> Order:
        """A settings re-quote just accepted, priced by ``price`` (#9090): `absorb` keeps
        ``agreed``'s price on it (``OrderStore.price_requote``), so the order's totals,
        its balance and the customer's view stand while job cost reads the new quote's
        cost; `update_charge` charges its own price, which the accept already put in the
        totals. Either way the order is taxed and derived again and the audit line holds
        `quote.requote_priced` with both totals. The customer is told nothing here."""
        priced = self.store.price_requote(conn, quote.id, price, agreed)
        self._event(
            conn,
            order,
            by,
            "quote.requote_priced",
            item_id=item.id,
            quote_id=quote.id,
            agreed_quote_id=None if agreed is None else agreed.id,
            policy=price,
            agreed_total_minor=None if agreed is None else agreed.total_minor,
            quoted_total_minor=quote.total_minor,
            charged_total_minor=priced.total_minor,
            absorbed_minor=priced.absorbed_minor,
        )
        self._retax(conn, order, by)
        return self._rederive(conn, order, by)

    def check_settings_requote(
        self, order_id: str, item_id: str, quote_id: str, by: Actor
    ) -> Quote:
        """Whether ``quote_id`` is a settings re-quote (#9091) the shop may accept now, from
        the rows with no lock and nothing written, for a check before a 202 (the one-step
        print of #9090). The quote the item already accepted passes as it is. Refused as
        :meth:`accept_quote` refuses it: `quote_not_found`, `order_on_hold`, `quote_stale`,
        `requote_shop_accepts`, `item_locked` and the rest; and `print_in_flight` while a
        print of the item is in flight, as the run's claim would refuse it."""
        with self.store.transaction() as conn:
            order = self.store.order(order_id, conn=conn)
            if order is None:
                raise LifecycleError("order_not_found", f"no order {order_id}", not_found=True)
            check_submitted(order)
            self._not_ended(order)
            item = self._item_of(conn, order, item_id)
            quote = self.store.quote(quote_id, conn=conn)
            if quote is None or quote.order_item_id != item.id:
                raise LifecycleError(
                    "quote_not_found", f"no quote {quote_id} of item {item_id}", not_found=True
                )
            self._none_in_flight(conn, item)
            if quote.accepted:
                return quote
            if quote.source != "slice":
                raise LifecycleError(
                    "price_not_requote",
                    f"quote {quote.id} is a {quote.source} quote, no settings re-quote",
                    items=[item.id],
                )
            basis = self.store.quote_basis(quote_id, conn=conn)
            self._open_for_slice_quote(conn, order, item)
            self._settings_requote(conn, order, item, quote, basis, by, None)
            self._not_on_hold(order)
            return quote

    def accept_requote_to_print(
        self, order_id: str, item_id: str, quote_id: str, by: Actor, price: RequotePrice
    ) -> OrderItem:
        """The accept of the one-step print of #9090: :meth:`accept_quote` with ``price``,
        or nothing when ``quote_id`` is the item's accepted quote already (a retry of the
        print's run after its accept committed, or a quote accepted since the check)."""
        quote = self.store.quote(quote_id)
        if quote is not None and quote.accepted and quote.order_item_id == item_id:
            item = self.store.item(item_id)
            assert item is not None
            return item
        return self.accept_quote(order_id, item_id, quote_id, by, price=price)

    def _settings_requote(
        self,
        conn: Conn,
        order: Order,
        item: OrderItem,
        quote: Quote,
        basis: QuoteBasis | None,
        by: Actor,
        for_customer: str | None,
    ) -> None:
        """The checks of a settings re-quote's acceptance (#9091), for a slice quote of an
        item that takes one (:func:`settings_requote_open`) or a quote recorded as one.
        Only the shop accepts it: a customer's accept is `quote_not_found` (their page
        never shows it), and the shop's accept for the customer `requote_shop_accepts`.
        It must be recorded as a re-quote of the item's accepted quote, still the item's
        current revision or library file and while a re-quote is open (`quote_stale`)."""
        if by.kind == "customer":
            raise LifecycleError(
                "quote_not_found", f"no quote {quote.id} of item {item.id}", not_found=True
            )
        if for_customer is not None:
            raise LifecycleError(
                "requote_shop_accepts",
                f"quote {quote.id} re-prices accepted item {item.id} with other slicer"
                " settings: the shop accepts it as the shop, never for the customer",
                items=[item.id],
            )
        if by.kind not in ("browser", "agent"):
            raise LifecycleError(
                "requote_shop_accepts",
                f"only the shop accepts quote {quote.id}, a re-price of accepted item {item.id}",
                items=[item.id],
            )
        quotes = self.store.quotes(item.id, conn=conn)
        agreed = next((q.id for q in quotes if q.accepted), None)
        library_file_id = item.library_file.id if item.library_file else None
        stale = (
            basis is None
            or basis.requotes_quote_id is None
            or basis.requotes_quote_id != agreed
            or quote.revision_id != item.current_revision_id
            or basis.library_file_id != library_file_id
            or requote_open(order, item, quotes)
            or not settings_requote_open(
                order, item, quotes, self.store.fulfilments(item.id, conn=conn)
            )
        )
        if stale:
            raise LifecycleError(
                "quote_stale",
                f"quote {quote.id} is not a re-quote of item {item.id}'s agreed price, its"
                " current design and its file: quote the item again",
                items=[item.id],
            )

    # -- the storefront's accepts (storefront spec §6.1, §6.2) ----------------------------

    @staticmethod
    def _accepts(
        order: Order, by: Actor, for_customer: str | None, *, accepting: bool = True
    ) -> None:
        """On a storefront order a revision or a quote is accepted by the customer, or by
        the shop's staff (a `browser` actor) "for the customer" with a reason
        (`customer_accepts`); "for the customer" is for a storefront order only
        (`order_not_storefront`). A customer acts on their own order only: another
        order is `order_not_found`, so its existence never leaks. ``accepting`` false
        (an answer that asks for changes) checks only the customer's order."""
        if by.kind == "customer" and (
            order.customer_id is None or by.principal != f"customer:{order.customer_id}"
        ):
            raise LifecycleError("order_not_found", f"no order {order.id}", not_found=True)
        if not accepting:
            return
        if for_customer is not None:
            if by.kind != "browser":
                raise LifecycleError(
                    "customer_accepts",
                    "only the shop's staff accept for the customer, from the order page",
                )
            if order.source != "storefront":
                raise LifecycleError(
                    "order_not_storefront",
                    f"{order.label} is not a storefront order: accept it as the shop",
                )
        elif order.source == "storefront" and by.kind != "customer":
            raise LifecycleError(
                "customer_accepts",
                f"the customer accepts on storefront order {order.label};"
                " the shop accepts only with Accept for the customer",
            )

    def _customers_accept(
        self,
        order_id: str,
        by: Actor,
        for_customer: str | None,
        *,
        accepting: bool = True,
        conn: Conn | None = None,
    ) -> None:
        """:meth:`_accepts` before anything is written (``ensure_revision``'s repair among
        them); the caller checks again under the order's lock. ``conn`` reads on the
        caller's connection."""
        found = self.store.order(order_id, conn=conn)
        if found is not None:
            self._accepts(found, by, for_customer, accepting=accepting)

    def _for_customer(
        self,
        conn: Conn,
        order: Order,
        by: Actor,
        item: OrderItem,
        what: str,
        target_id: str,
        reason: str | None,
    ) -> None:
        """The audit row of the shop's accept for the customer, with its reason."""
        if reason is not None:
            self._event(
                conn,
                order,
                by,
                "item.accepted_for_customer",
                item_id=item.id,
                what=what,
                target_id=target_id,
                reason=reason,
            )

    def _accepted_by_the_last(self, conn: Conn, order: Order, by: Actor) -> Order:
        """§6.2, decision 11: on a storefront order the accept that leaves every open item
        `approved` accepts the order, in its transaction and as ``by``, and opens its
        balance request even with no deposit (#6153); any other order
        waits for the shop's `accept_order`. When `accept_order` refuses (a payment in
        flight, a hold), the accept still commits: the order accept is skipped, in a
        savepoint, and the audit row ``order.accept_skipped`` names the refusal."""
        if order.source != "storefront" or order.status not in OPEN_FOR_EDITS:
            return order
        items = [i for i in self.store.items(order.id, conn=conn) if i.status != "cancelled"]
        if not items or any(i.status != "approved" for i in items):
            return order
        try:
            with self.store.transaction(conn):
                # The customer pays the rest once the order is accepted (decision 11,
                # #6153): its balance request opens with no deposit asked before.
                return self._accept_order(conn, order, by, balance=True)
        except LifecycleError as refusal:
            # The item's accept stands (a pending capture can last days); the shop
            # accepts the order once what refused it is gone.
            self._event(
                conn, order, by, "order.accept_skipped", slug=refusal.slug, reason=str(refusal)
            )
            return order

    def accept_for_customer(
        self,
        order_id: str,
        item_id: str,
        what: Literal["revision", "quote"],
        target_id: str,
        reason: str,
        by: Actor,
    ) -> OrderItem:
        """The shop's "Accept for the customer" on a storefront order (storefront spec
        §6.1): the newest sent revision ``target_id`` (an `accepted` answer) or the quote
        ``target_id``, as the customer's own accept would, for ``reason`` (trimmed, 1 to
        500 characters), which the audit row ``item.accepted_for_customer`` keeps. A
        `back_office` order is `order_not_storefront`: the shop accepts it as itself."""
        reason = reason.strip()
        if not 1 <= len(reason) <= 500:
            raise LifecycleError("reason", "a reason is 1 to 500 characters", unprocessable=True)
        if what == "quote":
            return self._accept_quote_of(order_id, item_id, target_id, by, for_customer=reason)
        _, item = self._answer_revision(
            order_id,
            item_id,
            target_id,
            RevisionAnswerInput(answer="accepted"),
            by,
            for_customer=reason,
        )
        return item

    def _accept_quote(
        self, conn: Conn, order: Order, item: OrderItem, quote: Quote, by: Actor
    ) -> tuple[Order, OrderItem, list[str]]:
        """Accepting ``quote`` once the caller has checked the order and the item: the
        refusals, the row, the audit line, the order rederived and §3.4's release of
        every other quote's sliced file. A purchase still pending refuses it
        (`purchase_pending`, #6133)."""
        if item.status in SETTLED:
            raise LifecycleError("item_not_open", f"item {item.id} is {item.status}")
        self._no_pending_purchase(conn, order)
        if quote.quantity != item.quantity:
            raise LifecycleError(
                "quote_stale",
                f"quote {quote.id} priced {quote.quantity}, the item is now {item.quantity}",
            )
        if item.kind not in NO_REVISIONS:
            if quote.revision_id is not None and quote.revision_id != item.current_revision_id:
                raise LifecycleError(
                    "quote_stale", f"quote {quote.id} prices an earlier revision of the design"
                )
            if item.approval == "design_first":
                revision_id = quote.revision_id or item.current_revision_id
                revision = (
                    None if revision_id is None else self.store.revision(revision_id, conn=conn)
                )
                if revision is None or revision.answer != "accepted":
                    raise LifecycleError(
                        "revision_not_accepted",
                        f"the customer has not accepted the design of item {item.id}",
                    )
        self.store.accept_quote(conn, item.id, quote.id)
        # #5350: the new price replaces the one kept since a revision after acceptance.
        item = self.store.update_item(
            conn, item.id, status="approved", revised_after_acceptance=False
        )
        self._event(conn, order, by, "quote.accepted", item_id=item.id, quote_id=quote.id)
        self._retax(conn, order, by)
        order = self._rederive(conn, order, by)
        released = [other for other in self._quote_ids(conn, [item.id]) if other != quote.id]
        return order, item, released

    # -- revisions sent and answered (storefront spec §4.3) -------------------------------

    def _newest(self, conn: Conn, item: OrderItem, revision_id: str) -> Revision:
        """The item's revision ``revision_id``, which must be its newest: a customer
        sees and answers only the latest design."""
        revisions = self.store.revisions(item.id, conn=conn)
        found = next((r for r in revisions if r.id == revision_id), None)
        if found is None:
            raise LifecycleError(
                "revision_not_found",
                f"no revision {revision_id} of item {item.id}",
                not_found=True,
            )
        if revisions[-1].id != found.id:
            raise LifecycleError(
                "revision_not_newest",
                f"revision {found.number} of item {item.id} is not its newest",
            )
        return found

    def _quote_of(self, conn: Conn, item: OrderItem, revision: Revision) -> Quote | None:
        """The newest quote that names ``revision``."""
        named = [q for q in self.store.quotes(item.id, conn=conn) if q.revision_id == revision.id]
        return named[-1] if named else None

    def send_revision(self, order_id: str, item_id: str, revision_id: str, by: Actor) -> Revision:
        """Sends the item's newest revision to the customer: it needs a file on its
        subject (`revision_empty`) and, on a `together` item, a quote that names it
        (`revision_not_quoted`). Sent and unanswered already returns it, writing nothing."""
        self.ensure_revision(order_id, item_id, by)
        with self.store.transaction() as conn:
            order = self._lock(conn, order_id)
            self._not_ended(order)
            item = self._item_of(conn, order, item_id)
            if item.status in SETTLED:
                raise LifecycleError("item_not_open", f"item {item_id} is {item.status}")
            revision = self._newest(conn, item, revision_id)
            if revision.answer is not None:
                raise LifecycleError(
                    "revision_answered", f"revision {revision.number} is {revision.answer}"
                )
            if revision.sent_at is not None:
                return revision
            self._deposit_paid(conn, order)
            if not self.store.subject_attachments(revision_subject(revision.id), conn=conn):
                raise LifecycleError(
                    "revision_empty", f"revision {revision.number} has no file to send"
                )
            if item.approval == "together" and self._quote_of(conn, item, revision) is None:
                raise LifecycleError(
                    "revision_not_quoted",
                    f"revision {revision.number} has no quote: this item is approved together",
                )
            revision = self.store.stamp_revision(conn, revision.id, sent_at=datetime.now(UTC))
            self._event(conn, order, by, "revision.sent", item_id=item.id, revision_id=revision.id)
            self._mail(conn, order, "revision_ready", item=item.title, revision=revision.number)
        self._told(_Change(order, [(item, None)]))
        return revision

    def answer_revision(
        self,
        order_id: str,
        item_id: str,
        revision_id: str,
        body: RevisionAnswerInput,
        by: Actor,
        *,
        within: InTransaction | None = None,
    ) -> Revision:
        """The customer's answer to the newest sent revision. On a `together` item an
        `accepted` also accepts the newest quote that names it, in the same transaction.
        On a storefront order only the customer accepts (`customer_accepts`, storefront
        spec §6.1; the shop may record their `changes_requested`), and the accept that
        leaves every open item `approved` accepts the order (§6.2). ``within`` runs it in
        the caller's transaction."""
        revision, _ = self._answer_revision(
            order_id, item_id, revision_id, body, by, for_customer=None, within=within
        )
        return revision

    def _answer_revision(
        self,
        order_id: str,
        item_id: str,
        revision_id: str,
        body: RevisionAnswerInput,
        by: Actor,
        *,
        for_customer: str | None,
        within: InTransaction | None = None,
    ) -> tuple[Revision, OrderItem]:
        """`answer_revision`, or with ``for_customer`` (a reason) the shop's accept of it
        for a storefront customer (`accept_for_customer`)."""
        if body.answer == "changes_requested" and not body.note.strip():
            raise LifecycleError("note", "note: say what should change", unprocessable=True)
        accepting = body.answer == "accepted"
        outer = within.conn if within else None
        self._customers_accept(order_id, by, for_customer, accepting=accepting, conn=outer)
        self.ensure_revision(order_id, item_id, by, within=within)
        released: list[str] = []
        with self.store.transaction(within.conn if within else None) as conn:
            order = self._lock(conn, order_id)
            self._accepts(order, by, for_customer, accepting=accepting)
            self._not_ended(order)
            item = self._item_of(conn, order, item_id)
            if item.status in SETTLED:
                raise LifecycleError("item_not_open", f"item {item_id} is {item.status}")
            revision = self._newest(conn, item, revision_id)
            if revision.answer is not None:
                raise LifecycleError(
                    "revision_answered", f"revision {revision.number} is {revision.answer}"
                )
            if revision.sent_at is None:
                raise LifecycleError(
                    "revision_not_sent", f"revision {revision.number} was not sent"
                )
            quote = None
            if body.answer == "accepted" and item.approval == "together":
                quote = self._quote_of(conn, item, revision)
                if quote is None:
                    raise LifecycleError(
                        "revision_not_quoted",
                        f"revision {revision.number} has no quote: this item is approved together",
                    )
                self._open_for_requote(conn, order, item, "an item's price")
                self._not_on_hold(order)
            revision = self.store.stamp_revision(
                conn,
                revision.id,
                answer=body.answer,
                answer_note=body.note,
                answered_at=datetime.now(UTC),
                answered_by=by,
            )
            self._event(
                conn,
                order,
                by,
                "revision.answered",
                item_id=item.id,
                revision_id=revision.id,
                answer=body.answer,
                note=body.note,
            )
            if quote is not None:
                order, item, released = self._accept_quote(conn, order, item, quote, by)
            self._for_customer(conn, order, by, item, "revision", revision.id, for_customer)
            if quote is not None:
                order = self._accepted_by_the_last(conn, order, by)
        self._tell(_Change(order, [(item, None)], released), within)
        return revision, item

    # -- fulfilment (§6.1 by hand) ---------------------------------------------------------

    def _in_production(self, conn: Conn, order_id: str, item_id: str) -> tuple[Order, OrderItem]:
        """The order accepted and not on hold, and the item one of its own."""
        order = self._lock(conn, order_id)
        self._producing(order)
        return order, self._item_of(conn, order, item_id)

    def _producing(self, order: Order) -> None:
        """The order accepted, not ended and not on hold."""
        self._not_ended(order)
        if order.status not in DERIVED:
            raise LifecycleError(
                "order_not_accepted", f"order {order.label} is {order.status}, not accepted"
            )
        self._not_on_hold(order)

    def _fulfillable(self, conn: Conn, order_id: str, item_id: str) -> tuple[Order, OrderItem]:
        order, item = self._in_production(conn, order_id, item_id)
        if item.status not in FULFILLABLE:
            raise LifecycleError(
                "item_not_open" if item.status in SETTLED else "item_not_approved",
                f"item {item_id} is {item.status}",
            )
        return order, item

    @staticmethod
    def _after_attempt(outcome: Outcome) -> ItemStatus:
        return "failed" if outcome == "failed" else "approved"

    @staticmethod
    def _after(latest: Fulfilment, current: ItemStatus) -> ItemStatus:
        """The status the item's latest attempt gives it: `failed` when it failed; for a
        print's attempt (§5.4) `printed` once it made something, else the print state the
        item is in (`queued` if it is in none); for one by hand `approved`. A claim whose
        run is not attached yet is a print's: it keeps the item in its print state, so a
        second print stays refused."""
        if latest.outcome == "failed":
            return "failed"
        if latest.print_run_id is None and latest.print_request_id is None:
            return "approved"
        if latest.outcome in ("succeeded", "partial"):
            return "printed"
        return current if current in PRINTING else "queued"

    def record_fulfilment(
        self, order_id: str, item_id: str, body: FulfilmentInput, by: Actor
    ) -> Fulfilment:
        """The item's next attempt. A `failed` outcome fails the item; a new attempt on a
        failed item first returns it to `approved` (Ruling 4)."""
        with self.store.transaction() as conn:
            order, item = self._fulfillable(conn, order_id, item_id)
            if item.status == "failed":
                # Ruling 4: the new attempt first returns the item to `approved`; the
                # bus hears the attempt's own status once, below.
                item = self.store.update_item(conn, item.id, status="approved")
            if body.archive_id is not None and self.store.archive_claimed(conn, body.archive_id):
                # An archive is one print: another attempt's (this order's or any
                # other's) is never copied into this one (#5268 security review).
                raise LifecycleError(
                    "archive_claimed",
                    f"Bambuddy archive {body.archive_id} is already another attempt's print",
                )
            item, attempt = self._insert_attempt(conn, order, item, body, by)
            changed: list[tuple[OrderItem, int | None]] = [(item, attempt.attempt)]
            order = self._rederive(conn, order, by)
        self._told(_Change(order, changed))
        return attempt

    def _insert_attempt(
        self, conn: Conn, order: Order, item: OrderItem, body: FulfilmentInput, by: Actor
    ) -> tuple[OrderItem, Fulfilment]:
        """The attempt's row, the item's status after it and the audit row."""
        attempt = self.store.insert_fulfilment(
            conn,
            item.id,
            quantity=body.quantity,
            outcome=body.outcome,
            created_by=by,
            failure_reason=body.failure_reason,
            started_at=body.started_at,
            finished_at=body.finished_at,
            notes=body.notes,
            archive_ids=[] if body.archive_id is None else [body.archive_id],
        )
        status = self._after_attempt(body.outcome)
        if status != item.status:
            item = self.store.update_item(conn, item.id, status=status)
        self._event(
            conn,
            order,
            by,
            "fulfilment.recorded",
            item_id=item.id,
            fulfilment_id=attempt.id,
            attempt=attempt.attempt,
            outcome=attempt.outcome,
        )
        return item, attempt

    def fulfil_items(
        self,
        order_id: str,
        lines: Sequence[FulfilLine],
        by: Actor,
        *,
        request_key: str | None = None,
    ) -> list[Fulfilment] | WorkflowAccepted:
        """#4955 (order operations spec 2026-11-07 §4.2): each line's item made by hand,
        ``quantity`` of it, in one transaction: an attempt `succeeded`, recorded and
        accepted as `record_fulfilment` and `accept_fulfilment` do one by one. An item is
        `fulfilled` once its accepted attempts reach its quantity. A refusal of any line
        writes nothing: an order not accepted or on hold, an item named twice (422
        ``items``), and an item not `approved` or `failed` (``item_not_open`` for a settled
        one, else ``item_not_approved``: a printed item's print attempt is accepted on its
        own). The attempts, in the lines' order.

        Since #6949 K1 Task 16 it is one `FulfilOrderItem` workflow (`stock_commit`, Go's
        `Take` of each fulfilled item's parts, `stock_record`), whose id is
        ``order:<order_id>:fulfil:<request_key>`` (the request's ``Idempotency-Key``, else
        a new one): the call records new attempts each time, so the item keys would answer
        a second real batch with the first one's result. The checks run here first, with
        no lock, so a person's mistake is a 4xx and nothing starts; the workflow's first
        step runs them again under the lock. `WorkflowAccepted` when it takes longer than
        the wait. It waits in the caller's thread; a route uses `stock` with
        `fulfil_items_call`, which waits on the event loop (#8795)."""
        return self._stock_now(self.fulfil_items_call(order_id, lines, by, request_key=request_key))

    def fulfil_items_call(
        self,
        order_id: str,
        lines: Sequence[FulfilLine],
        by: Actor,
        *,
        request_key: str | None = None,
    ) -> StockCall[list[Fulfilment]]:
        """`fulfil_items` up to its start: the checks with no lock, and its workflow."""
        ids = [line.item_id for line in lines]
        if not ids or len(set(ids)) != len(ids):
            raise LifecycleError(
                "items", "name each item once, and at least one", unprocessable=True
            )
        workflow_id = f"order:{order_id}:fulfil:{request_key or uuid4()}"
        wire = [{"item_id": line.item_id, "quantity": line.quantity} for line in lines]
        with self.store.transaction() as conn:
            order = self._read_order(conn, order_id)
            items = [self._item_of(conn, order, item_id) for item_id in ids]
            if not all(self._settling(item, workflow_id) for item in items):
                self._checked(conn, order, "fulfil", wire)
            for line, item in zip(wire, items, strict=True):
                line["key"] = self._parts_key(conn, order.id, item.id)
        return self._fulfil_call(
            workflow_id,
            {"order_id": order_id, "op": "fulfil", "lines": wire},
            by,
            lambda answer: [Fulfilment.model_validate(a) for a in answer],
        )

    def _attempt_of(
        self,
        conn: Conn,
        item: OrderItem,
        fulfilment_id: str,
        purpose: FulfilmentPurpose | None = "production",
    ) -> Fulfilment:
        """The item's attempt ``fulfilment_id`` of ``purpose`` (None, either): a test
        print's attempt is no production attempt, so it is not found there."""
        attempt = self.store.fulfilment(fulfilment_id, conn=conn)
        if (
            attempt is None
            or attempt.order_item_id != item.id
            or (purpose is not None and attempt.purpose != purpose)
        ):
            raise LifecycleError(
                "fulfilment_not_found",
                f"no attempt {fulfilment_id} of item {item.id}",
                not_found=True,
            )
        return attempt

    def _before_priced_design(self, conn: Conn, item: OrderItem, attempt: Fulfilment) -> bool:
        """Whether the attempt printed a revision earlier than the one the accepted quote
        prices: an earlier design (#5350). The rule is :func:`stale_attempt`."""
        return stale_attempt(
            attempt,
            self.store.quotes(item.id, conn=conn),
            self.store.revisions(item.id, conn=conn),
        )

    def update_fulfilment(
        self, order_id: str, item_id: str, fulfilment_id: str, body: FulfilmentInput, by: Actor
    ) -> Fulfilment:
        """An attempt not yet accepted, re-read whole; the item follows the outcome of
        its latest attempt between `failed` and `approved`. A test print's attempt
        (storefront spec §4.4) is settled on an order not yet accepted too, and for an
        item in any state, and never moves the item."""
        with self.store.transaction() as conn:
            order = self._lock(conn, order_id)
            found = self.store.fulfilment(fulfilment_id, conn=conn)
            test = found is not None and found.purpose == "test"
            if test:
                self._not_ended(order)
                self._not_on_hold(order)
            else:
                self._producing(order)
            item = self._item_of(conn, order, item_id)
            attempt = self._attempt_of(conn, item, fulfilment_id, purpose=None)
            if attempt.accepted_at is not None:
                raise LifecycleError(
                    "fulfilment_accepted", f"attempt {attempt.attempt} is accepted"
                )
            if not test and item.status not in FULFILLABLE | PRINTING:
                raise LifecycleError("item_not_open", f"item {item_id} is {item.status}")
            if (
                attempt.print_request_id is not None
                and attempt.print_run_id is None
                and self.store.print_starting(item.id, conn=conn)
            ):
                raise LifecycleError(
                    "print_starting",
                    f"attempt {attempt.attempt}'s print is still starting",
                    items=[item.id],
                )
            attempt = self.store.update_fulfilment(
                conn,
                attempt.id,
                quantity=body.quantity,
                outcome=body.outcome,
                failure_reason=body.failure_reason,
                started_at=body.started_at,
                finished_at=body.finished_at,
                notes=body.notes,
            )
            changed: list[tuple[OrderItem, int | None]] = []
            if not test:
                latest = self.store.fulfilments(item.id, conn=conn)[-1]
                status = self._after(latest, item.status)
                if status != item.status:
                    item = self.store.update_item(conn, item.id, status=status)
            changed.append((item, attempt.attempt))
            self._event(
                conn,
                order,
                by,
                "fulfilment.updated",
                item_id=item.id,
                fulfilment_id=attempt.id,
                attempt=attempt.attempt,
                outcome=attempt.outcome,
            )
            order = self._rederive(conn, order, by)
        self._told(_Change(order, changed))
        return attempt

    def accept_fulfilment(
        self, order_id: str, item_id: str, fulfilment_id: str, by: Actor
    ) -> Fulfilment | WorkflowAccepted:
        """§6.1: the attempt's quantity counts as made; the item is `fulfilled` once its
        accepted attempts reach its quantity. An attempt that printed a revision earlier than
        the accepted quote's printed an earlier design (an item revised after acceptance,
        #5350): it is refused (`fulfilment_stale`).

        An accept that fulfils the item moves its parts out of stock, so it is a
        `FulfilOrderItem` workflow (#6949 K1 Task 16) with the item key
        ``order_item:<item_id>:parts:<n>`` (`_parts_key`): the same accept sent again while
        it runs attaches to it, and `WorkflowAccepted` answers one that takes longer than
        the wait. An accept that does not fulfil the item (fewer made than ordered) moves no
        stock and commits here; if, under the lock, it would fulfil after all, it refuses
        ``order_item_changed`` and writes nothing. It waits in the caller's thread; a
        route uses `stock` with `accept_fulfilment_call` (#8795)."""
        return self._stock_now(self.accept_fulfilment_call(order_id, item_id, fulfilment_id, by))

    def accept_fulfilment_call(
        self, order_id: str, item_id: str, fulfilment_id: str, by: Actor
    ) -> StockCall[Fulfilment] | Ready[Fulfilment]:
        """`accept_fulfilment` up to its start: the workflow of an accept that fulfils,
        else the attempt this call accepted and committed."""
        line = {"item_id": item_id, "fulfilment_id": fulfilment_id}
        with self.store.transaction() as conn:
            order = self._read_order(conn, order_id)
            item = self._item_of(conn, order, item_id)
            line["key"] = self._parts_key(conn, order.id, item.id)
            settling = self._settling(item, line["key"])
            fulfils = settling or self._fulfils(
                conn, "accept", self._checked(conn, order, "accept", [line])[0]
            )
        if fulfils:
            return self._fulfil_call(
                line["key"],
                {"order_id": order_id, "op": "accept", "lines": [line]},
                by,
                lambda answer: Fulfilment.model_validate(answer[0]),
            )
        with self.store.transaction() as conn:
            order = self._lock(conn, order_id)
            checked = self._checked(conn, order, "accept", [line])[0]
            if self._fulfils(conn, "accept", checked):
                raise LifecycleError(
                    "order_item_changed",
                    f"item {item_id} changed meanwhile: this accept now fulfils it; send it again",
                    items=[item_id],
                )
            item, attempt = checked[0], checked[1]
            assert attempt is not None
            item, attempt = self._accept_attempt(conn, order, item, attempt, by)
            changed: list[tuple[OrderItem, int | None]] = [(item, attempt.attempt)]
            order = self._rederive(conn, order, by)
        self._told(_Change(order, changed))
        return Ready(attempt)

    def _accept_attempt(
        self,
        conn: Conn,
        order: Order,
        item: OrderItem,
        attempt: Fulfilment,
        by: Actor,
        **mark: Any,
    ) -> tuple[OrderItem, Fulfilment]:
        """The attempt accepted, the item `fulfilled` once its accepted attempts reach its
        quantity, and the audit row, which carries ``mark`` (a stock workflow's id and the
        item's stock calls, `stock_commit`). Its parts leave stock in the workflow's next
        step, never here."""
        attempt = self.store.accept_fulfilment(conn, attempt.id, datetime.now(UTC))
        made = self._made(conn, item)
        if made >= item.quantity:
            item = self.store.update_item(conn, item.id, status="fulfilled")
        elif item.status == "printed":
            # Some are still to make: the next print is for the rest (§5.4 `copies`).
            item = self.store.update_item(conn, item.id, status="approved")
        self._event(
            conn,
            order,
            by,
            "fulfilment.accepted",
            item_id=item.id,
            fulfilment_id=attempt.id,
            attempt=attempt.attempt,
            made=made,
            **mark,
        )
        return item, attempt

    def unfulfil_item(
        self, order_id: str, item_id: str, by: Actor, *, allowed: bool = True
    ) -> OrderItem | WorkflowAccepted:
        """Undo a fulfilment (#4952, §3.5 "Undo"): the item's latest accepted attempt
        is marked not accepted (the row stays), and the item takes the status its
        latest attempt gives it (`approved`, or `failed`). Refused for an item not
        `fulfilled` and for one a shipment carries (take it off the shipment first),
        and with ``allowed`` false (``orders_allow_unfulfil`` off, #4953) before
        anything is read.

        Its parts come back to stock, so it is a `FulfilOrderItem` workflow (#6949 K1
        Task 16) with the item key ``order_item:<item_id>:parts:<n>:return``. While the
        item's fulfil still settles, the workflow waits for it, and nobody retries by
        hand. `WorkflowAccepted` when it takes longer than the wait. It waits in the
        caller's thread; a route uses `stock` with `unfulfil_item_call` (#8795)."""
        return self._stock_now(self.unfulfil_item_call(order_id, item_id, by, allowed=allowed))

    def unfulfil_item_call(
        self, order_id: str, item_id: str, by: Actor, *, allowed: bool = True
    ) -> StockCall[OrderItem]:
        """`unfulfil_item` up to its start: the checks with no lock, and its workflow."""
        if not allowed:
            raise LifecycleError(
                "unfulfil_disabled",
                "unfulfilling a line item is turned off in Settings (orders_allow_unfulfil)",
            )
        line = {"item_id": item_id}
        with self.store.transaction() as conn:
            order = self._read_order(conn, order_id)
            item = self._item_of(conn, order, item_id)
            line["key"] = self._parts_key(conn, order.id, item.id, unfulfil=True)
            if not self._settling(item, line["key"]):
                self._checked(conn, order, "unfulfil", [line])
        return self._fulfil_call(
            line["key"],
            {"order_id": order_id, "op": "unfulfil", "lines": [line]},
            by,
            OrderItem.model_validate,
        )

    # -- parts (job cost spec §11, #5543; inventory lots, #7067) ---------------------------
    # An item's parts leave stock when it becomes `fulfilled` and come back when it is
    # unfulfilled, through the stock workflow below (Go's `Take` and `GiveBack`, #6949 K1
    # Task 16). Stock never refuses: it can go below zero. A failed attempt uses nothing.
    # No cost entry is written: job cost reads the moves.

    def set_item_parts(
        self, order_id: str, item_id: str, parts: Sequence[ItemPart], by: Actor
    ) -> list[ItemPartRow]:
        """The parts one unit of the item uses, replaced whole. Refused once the order is
        ended, and for a fulfilled item, whose parts are already out of stock (unfulfil it
        first), so an unfulfil gives back what was taken."""
        with self.store.transaction() as conn:
            order = self._lock(conn, order_id)
            self._not_ended(order)
            item = self._item_of(conn, order, item_id)
            if item.status == "fulfilled":
                raise LifecycleError(
                    "item_parts_used",
                    f"item {item_id} is fulfilled: its parts are out of stock; unfulfil it"
                    " to change them",
                    items=[item.id],
                )
            try:
                self.parts.set_item_parts(conn, item.id, parts)
            except PartNotFoundError as error:
                raise LifecycleError("part_not_found", str(error)) from None
            self._event(
                conn, order, by, "item.parts_set", item_id=item.id, parts=_parts_detail(parts)
            )
            rows = self.parts.item_parts([item.id], conn=conn)[item.id]
        self._told(_Change(order, [(item, None)]))
        return rows

    def _made(self, conn: Conn, item: OrderItem) -> int:
        """How many of the item its accepted attempts made."""
        return sum(
            f.quantity
            for f in self.store.fulfilments(item.id, conn=conn)
            if f.accepted_at is not None
        )

    def parts_unit_cost(
        self, order_item_id: str, currency: str, shop_currency: str
    ) -> tuple[Decimal, bool]:
        """One unit of the order item's parts at what a FIFO take of its quantity would
        cost now (the plan's Ruling 10, `inventory/stock.py` `estimate_unit_cost`), in the shop's
        currency, and whether some of it is of unknown cost: the known share is kept and
        the flag says the rest is missing (R-P2-29). In any other currency stock costs do
        not apply: the parts are `(0, True)` when the item has any, as job cost reads them
        (R-P2-33). An item with no parts, or one that does not exist, is `(0, False)`.
        ``bad_quantity`` (unprocessable) when the take is past what a move's amount holds
        (R-P2-16)."""
        item = self.store.item(order_item_id)
        if item is None:
            return Decimal(0), False
        rows = self.parts.item_parts([item.id])[item.id]
        if currency != shop_currency:
            return Decimal(0), bool(rows)
        total = Decimal(0)
        unknown = False
        with self.store.transaction() as conn:
            for row in rows:
                count = row.per_unit * item.quantity
                try:
                    cost, some_unknown = estimate_unit_cost(conn, UUID(row.item_id), Decimal(count))
                except BadQuantity:
                    raise LifecycleError(
                        "bad_quantity",
                        f"item {item.id} uses {count} of part {row.item_id}: more than one"
                        " stock move holds at its cost",
                        unprocessable=True,
                    ) from None
                total += cost * row.per_unit
                unknown = unknown or some_unknown
        return total, unknown

    def recost_lot(
        self, lot_id: UUID, by: Actor, *, request_key: str | None = None
    ) -> RecostResult | WorkflowAccepted:
        """ "Re-cost past uses" (spec §6.6): every past `use`, `return` and `adjust` of the
        lot takes its cost now, and each order whose items' parts cost changed gets one
        `item.parts_recosted` event with each item's before and after. Since #6949 K1 Task
        16 it is the `RecostLot` workflow, id ``lot:<lot_id>:recost:<request_key>``: the
        orders the lot's moves name (Go's read), Go's `Recost`, then the events
        (`recost_record`). Nothing is committed before Go answers. Go's refusal raises
        `WorkflowRefused` with Go's problem; `WorkflowAccepted` when it takes longer than
        the wait. It waits in the caller's thread; a route uses `stock` with
        `recost_lot_call` (#8795)."""
        return self._stock_now(self.recost_lot_call(lot_id, by, request_key=request_key))

    def recost_lot_call(
        self, lot_id: UUID, by: Actor, *, request_key: str | None = None
    ) -> StockCall[RecostResult]:
        """`recost_lot`'s workflow, ready to start. Its refusal stays `WorkflowRefused`."""
        return StockCall(
            RECOST_LOT,
            f"lot:{lot_id}:recost:{request_key or uuid4()}",
            {"lot_id": str(lot_id), "actor": by.model_dump(mode="json")},
            RecostResult.model_validate,
            as_lifecycle=False,
        )

    # -- the stock workflows' steps (#6949 K1 Task 16, design §6.1a) -----------------------
    # A fulfil, an accept that fulfils and an unfulfil are `FulfilOrderItem`
    # (`workflows/order_stock.py`): `stock_commit` (the order change, under the order's
    # lock), Go's `Take` or `GiveBack` of each part, then `stock_record` (Go's answers on
    # the order). The route runs `_checked` first with no lock, so a person's mistake is a
    # 4xx at once and nothing starts. The item's `parts_workflow_id` names the open
    # workflow, so a fulfil and an unfulfil of one item never overlap.

    def _starter(self) -> StockStarter:
        if self.starter is None:
            raise unavailable("ScadBuddy's background service is not set up here.")
        return self.starter

    @staticmethod
    def _fulfil_call[T](
        workflow_id: str, arg: dict[str, Any], by: Actor, read: Callable[[Any], T]
    ) -> StockCall[T]:
        """``FulfilOrderItem`` ``workflow_id``, ready to start. Its refusal is raised as the
        `LifecycleError` it was."""
        return StockCall(
            FULFIL_ORDER_ITEM, workflow_id, {**arg, "actor": by.model_dump(mode="json")}, read
        )

    def _stock_now[T](self, prepared: StockCall[T] | Ready[T]) -> T | WorkflowAccepted:
        """``prepared`` started and waited for in this thread: the write's answer, or
        `WorkflowAccepted`. A `Ready` is the answer as it is."""
        if isinstance(prepared, Ready):
            return prepared.value
        try:
            done = self._starter().start_and_wait(prepared.workflow, prepared.arg, id=prepared.id)
        except WorkflowRefused as refused:
            raise prepared.refusal(refused) from None
        return done if isinstance(done, WorkflowAccepted) else prepared.read(done.body)

    async def stock[T](
        self, prepare: Callable[[], StockCall[T] | Ready[T]]
    ) -> T | WorkflowAccepted:
        """A route's stock write (#8795): ``prepare`` (a ``*_call`` method) runs in a worker
        thread, then the start and the wait for its workflow run on the event loop, so the
        write holds no worker thread while it waits. The answers are `_stock_now`'s."""
        prepared = await asyncio.to_thread(prepare)
        if isinstance(prepared, Ready):
            return prepared.value
        try:
            done = await self._starter().astart_and_wait(
                prepared.workflow, prepared.arg, id=prepared.id
            )
        except WorkflowRefused as refused:
            raise prepared.refusal(refused) from None
        return done if isinstance(done, WorkflowAccepted) else prepared.read(done.body)

    def _read_order(self, conn: Conn, order_id: str) -> Order:
        """The order as it is, with no lock: the route's pre-check (R-K1-30)."""
        order = self.store.order(order_id, conn=conn)
        if order is None:
            raise LifecycleError("order_not_found", f"no order {order_id}", not_found=True)
        return order

    @staticmethod
    def _settling(item: OrderItem, workflow_id: str) -> bool:
        """Whether ``workflow_id`` is the item's open stock workflow: a request sent again
        while it runs attaches to it, past the checks its first step already passed."""
        return item.parts_settling is not None and item.parts_settling.workflow_id == workflow_id

    def _parts_key(self, conn: Conn, order_id: str, item_id: str, *, unfulfil: bool = False) -> str:
        """The item key of a change that moves the item's stock once per fulfilment cycle
        (R-K1-31, C9): ``order_item:<item_id>:parts:<n>`` for a fulfil, with ``:return`` for
        an unfulfil, where ``n`` is 1 plus the item's `parts.returned` events. Each
        unfulfil records exactly one, so each finished cycle moves ``n``.

        An unfulfil that committed and has not recorded yet (the item's
        `parts_workflow_id` names an ``:return`` run) has ended its cycle: the item is
        `approved` again. So a fulfil's key counts it too, and a fulfil or an accept sent
        meanwhile is the next cycle's, never the ended one's (PR #8323). Its run waits for
        the unfulfil, and then its key is the one its commit computes. An unfulfil's own
        key does not count it, so a resend of that unfulfil attaches to its run."""
        # One snapshot (`parts_cycle`): two reads could straddle the unfulfil's record and
        # see neither its event nor its hold.
        returned, returning = self.store.parts_cycle(conn, order_id, item_id)
        n = 1 + returned + (1 if returning and not unfulfil else 0)
        return f"order_item:{item_id}:parts:{n}" + (":return" if unfulfil else "")

    def _checked(
        self, conn: Conn, order: Order, op: StockOp, lines: Sequence[Mapping[str, Any]]
    ) -> list[tuple[OrderItem, Fulfilment | None, Mapping[str, Any]]]:
        """Every check `fulfil_items`, `accept_fulfilment` and `unfulfil_item` made before
        Task 16, in their order, on ``order`` as the caller read it (locked in
        `stock_commit`, not in the route's pre-check). Each line's item, the attempt an
        accept names, and the line."""
        if op == "fulfil":
            check_submitted(order)
            self._producing(order)
            items = [self._item_of(conn, order, line["item_id"]) for line in lines]
            for item in items:
                if item.status not in FULFILLABLE:
                    raise LifecycleError(
                        "item_not_open" if item.status in SETTLED else "item_not_approved",
                        f"item {item.id} is {item.status}",
                        items=[item.id],
                    )
            return [(item, None, line) for item, line in zip(items, lines, strict=True)]
        self._producing(order)
        [line] = lines
        item = self._item_of(conn, order, line["item_id"])
        if op == "accept":
            attempt = self._attempt_of(conn, item, line["fulfilment_id"])
            if attempt.accepted_at is not None:
                raise LifecycleError(
                    "fulfilment_accepted", f"attempt {attempt.attempt} is already accepted"
                )
            if item.status not in FULFILLABLE | {"printed"}:
                raise LifecycleError("item_not_open", f"item {item.id} is {item.status}")
            if attempt.outcome == "failed":
                raise LifecycleError(
                    "fulfilment_failed", f"attempt {attempt.attempt} failed; nothing was made"
                )
            if self._before_priced_design(conn, item, attempt):
                raise LifecycleError(
                    "fulfilment_stale",
                    f"attempt {attempt.attempt} printed an earlier design than the accepted"
                    " quote's",
                    items=[item.id],
                )
            return [(item, attempt, line)]
        if item.status != "fulfilled":
            raise LifecycleError(
                "item_not_fulfilled",
                f"item {item.id} is {item.status}: only a fulfilled item unfulfils",
                items=[item.id],
            )
        carrying = [
            shipment.id
            for shipment in self.store.shipments(order.id, conn=conn)
            if any(s.order_item_id == item.id for s in shipment.items)
        ]
        if carrying:
            raise LifecycleError(
                "order_item_shipped",
                f"item {item.id} is on a shipment: take it off the shipment first",
                items=[item.id],
                shipments=carrying,
            )
        return [(item, None, line)]

    def _fulfils(
        self,
        conn: Conn,
        op: StockOp,
        checked: tuple[OrderItem, Fulfilment | None, Mapping[str, Any]],
    ) -> bool:
        """Whether a fulfil or an accept of the line makes the item `fulfilled`."""
        item, attempt, line = checked
        made = self._made(conn, item)
        if op == "fulfil":
            return made + int(line["quantity"]) >= item.quantity
        if op == "accept":
            assert attempt is not None
            return made + attempt.quantity >= item.quantity
        return False

    def _stock_calls(
        self,
        conn: Conn,
        op: StockOp,
        checked: Sequence[tuple[OrderItem, Fulfilment | None, Mapping[str, Any]]],
    ) -> list[dict[str, Any]]:
        """The Go calls the change makes, in part `item_id` order: for each item a fulfil
        or an accept fulfils, a `Take` of each part not taken yet (its count times the
        item's quantity); for an unfulfil, a `GiveBack` of each part taken. Each key is the
        line's item key plus ``:<part item_id>``. ``bad_quantity`` for a count past what
        `order_item_parts.used` holds (R-P2-16)."""
        calls: list[dict[str, Any]] = []
        for one in checked:
            item, _, line = one
            if op != "unfulfil" and not self._fulfils(conn, op, one):
                continue
            for row in self.parts.item_parts([item.id], conn=conn)[item.id]:
                if op == "unfulfil":
                    if row.used == 0:
                        continue
                    count = row.used
                else:
                    if row.used != 0:
                        continue
                    count = row.per_unit * item.quantity
                    if count > MAX_USED:
                        raise LifecycleError(
                            "bad_quantity",
                            f"item {item.id} uses {count} of part {row.item_id}: more than one"
                            " stock move holds at its cost",
                            items=[item.id],
                        )
                calls.append(
                    {
                        "key": f"{line['key']}:{row.item_id}",
                        "item_id": row.item_id,
                        "qty": str(count),
                        "order_item_id": item.id,
                    }
                )
        return sorted(calls, key=lambda c: (c["item_id"], c["order_item_id"]))

    def stock_plan(
        self, workflow_id: str, op: StockOp, order_id: str, lines: Sequence[Mapping[str, Any]]
    ) -> StockStep:
        """`stock_commit` with nothing written: what it would do now. The step reads Go's
        estimate of each take with no lock held, then commits with what it read."""
        return self._stock_step(workflow_id, op, order_id, lines, None, None)

    def stock_commit(
        self,
        workflow_id: str,
        op: StockOp,
        order_id: str,
        lines: Sequence[Mapping[str, Any]],
        by: Actor,
        read: Sequence[Mapping[str, Any]],
    ) -> StockStep:
        """`FulfilOrderItem`'s first step: under the order's lock, every check and write
        `fulfil_items`, `accept_fulfilment` or `unfulfil_item` made before Task 16, in the
        same order (the attempt rows, `_accept_attempt`, `_rederive`, the audit rows), with
        `order_item_parts.used` set (or cleared for an unfulfil) and each item's
        `parts_workflow_id` set to ``workflow_id``. ``read`` is the calls whose quantities
        the step read Go's estimate for; when they changed meanwhile it writes nothing and
        answers ``reread``. ``order_item_changed`` when an item's key is not the one under
        the lock. When an item's open workflow is another one, it writes nothing and
        answers ``wait_for``. A second run for ``workflow_id`` finds its audit rows
        (``detail.workflow``) and answers what it answered the first time."""
        return self._stock_step(workflow_id, op, order_id, lines, by, read)

    def _stock_step(
        self,
        workflow_id: str,
        op: StockOp,
        order_id: str,
        lines: Sequence[Mapping[str, Any]],
        by: Actor | None,
        read: Sequence[Mapping[str, Any]] | None,
    ) -> StockStep:
        attempts: list[Fulfilment] = []
        changed: list[tuple[OrderItem, int | None]] = []
        with self.store.transaction() as conn:
            order = self._lock(conn, order_id)
            done = self.store.workflow_commit(conn, order.id, workflow_id)
            if done is not None:
                return StockStep(calls=done[0], attempts=done[1], done=True)
            items = [self._item_of(conn, order, line["item_id"]) for line in lines]
            for item in items:
                if (
                    item.parts_settling is not None
                    and item.parts_settling.workflow_id != workflow_id
                ):
                    return StockStep(wait_for=item.parts_settling.workflow_id)
            for item, line in zip(items, lines, strict=True):
                if (
                    self._parts_key(conn, order.id, item.id, unfulfil=op == "unfulfil")
                    != line["key"]
                ):
                    raise LifecycleError(
                        "order_item_changed",
                        f"item {item.id} was unfulfilled and fulfilled again meanwhile",
                        items=[item.id],
                    )
            checked = self._checked(conn, order, op, lines)
            calls = self._stock_calls(conn, op, checked)
            if by is None:
                return StockStep(calls=calls)
            if op != "unfulfil" and [(c["key"], c["qty"]) for c in calls] != [
                (c["key"], c["qty"]) for c in (read or [])
            ]:
                return StockStep(calls=calls, reread=True)
            for item, attempt, line in checked:
                mark = {
                    "workflow": workflow_id,
                    "stock": [c for c in calls if c["order_item_id"] == item.id],
                }
                if op == "unfulfil":
                    item, attempt = self._unfulfil_locked(conn, order, item, by, mark)
                else:
                    if op == "fulfil":
                        if item.status == "failed":
                            # Ruling 4, as `record_fulfilment`.
                            item = self.store.update_item(conn, item.id, status="approved")
                        body = FulfilmentInput(quantity=line["quantity"], outcome="succeeded")
                        item, attempt = self._insert_attempt(conn, order, item, body, by)
                    assert attempt is not None
                    item, attempt = self._accept_attempt(conn, order, item, attempt, by, **mark)
                    attempts.append(attempt)
                changed.append((item, attempt.attempt))
            for call in calls:
                used = 0 if op == "unfulfil" else int(call["qty"])
                self.parts.set_used(conn, call["order_item_id"], call["item_id"], used)
            self.store.set_parts_workflow(conn, [item.id for item in items], workflow_id)
            order = self._rederive(conn, order, by)
        self._told(_Change(order, changed))
        return StockStep(calls=calls, attempts=[a.id for a in attempts])

    def _unfulfil_locked(
        self, conn: Conn, order: Order, item: OrderItem, by: Actor, mark: dict[str, Any]
    ) -> tuple[OrderItem, Fulfilment]:
        """`unfulfil_item`'s writes: the latest accepted attempt marked not accepted, the
        item's status from its latest attempt, and the audit row with ``mark``."""
        attempts = self.store.fulfilments(item.id, conn=conn)
        # The accept that made it fulfilled: the latest one.
        _, _, accepted = max(
            (a.accepted_at, a.attempt, a) for a in attempts if a.accepted_at is not None
        )
        attempt = self.store.unaccept_fulfilment(conn, accepted.id)
        status = self._after(attempts[-1], item.status)
        item = self.store.update_item(conn, item.id, status=status)
        self._event(
            conn,
            order,
            by,
            "item.unfulfilled",
            item_id=item.id,
            fulfilment_id=attempt.id,
            attempt=attempt.attempt,
            to=status,
            **mark,
        )
        return item, attempt

    def stock_takeover(self, order_id: str, workflow_id: str) -> dict[str, Any] | None:
        """The input of a new run of ``workflow_id`` when it committed and then closed
        without its record (terminated, timed out, or past retention, #6949 K1 Task 16 fix
        round 1): its items still name it. The input comes from its rows, so it needs no
        history: the items that name it, the op its id gives (``:return`` is an unfulfil),
        and who started it. The new run's first step finds its own commit and answers its
        calls, then Go's steps and the record run. None when no item names it (it recorded,
        or never committed)."""
        with self.store.transaction() as conn:
            order = self._lock(conn, order_id)
            item_ids, actor = self.store.workflow_holds(conn, order.id, workflow_id)
            if not item_ids or actor is None:
                return None
            unfulfil = workflow_id.endswith(":return")
            return {
                "order_id": order.id,
                "op": "unfulfil" if unfulfil else "fulfil",
                "lines": [
                    {
                        "item_id": item_id,
                        "key": self._parts_key(conn, order.id, item_id, unfulfil=unfulfil),
                    }
                    for item_id in item_ids
                ],
                "actor": actor,
            }

    def stock_record(
        self,
        workflow_id: str,
        op: StockOp,
        order_id: str,
        item_ids: Sequence[str],
        attempts: Sequence[str],
        results: Sequence[Mapping[str, Any]],
        by: Actor,
    ) -> Any:
        """`FulfilOrderItem`'s last step: under the order's lock, Go's answers on the order:
        `parts.used` with the takes' moves (or `parts.returned` with the give-backs'; an
        unfulfil writes exactly one, with empty ``parts`` when nothing came back),
        `parts.stock_refused` for each refusal, and each item's `parts_workflow_id` back to
        NULL; then `order_item.changed`. A second run finds no item that names
        ``workflow_id`` and writes nothing. The workflow's answer: the attempts, or the
        unfulfilled item."""
        changed: list[tuple[OrderItem, int | None]] = []
        with self.store.transaction() as conn:
            order = self._lock(conn, order_id)
            items = [self._item_of(conn, order, item_id) for item_id in item_ids]
            pending = [item for item in items if self._settling(item, workflow_id)]
            currency = self.rules().shop_currency
            for item in pending:
                answered = [r for r in results if r["order_item_id"] == item.id]
                moved = [r for r in answered if int(r["status"]) < 400]
                if op == "unfulfil":
                    self._event(
                        conn,
                        order,
                        by,
                        "parts.returned",
                        item_id=item.id,
                        currency=currency,
                        parts=[_moved_part(r, taken=False) for r in moved],
                        workflow=workflow_id,
                    )
                elif moved:
                    self._event(
                        conn,
                        order,
                        by,
                        "parts.used",
                        item_id=item.id,
                        currency=currency,
                        parts=[_moved_part(r, taken=True) for r in moved],
                        workflow=workflow_id,
                    )
                for refused in (r for r in answered if int(r["status"]) >= 400):
                    self._event(
                        conn,
                        order,
                        by,
                        "parts.stock_refused",
                        item_id=item.id,
                        part_item_id=refused["item_id"],
                        key=refused["key"],
                        status=int(refused["status"]),
                        problem=refused["body"],
                        workflow=workflow_id,
                    )
            if pending:
                self.store.set_parts_workflow(conn, [item.id for item in pending], None)
                changed = [(self._item_of(conn, order, item.id), None) for item in pending]
            if op == "unfulfil":
                answer: Any = self._item_of(conn, order, item_ids[0]).model_dump(mode="json")
            else:
                answer = [
                    self._attempt_of(conn, item, a, purpose=None).model_dump(mode="json")
                    for a, item in zip(attempts, items, strict=False)
                ]
        for item, _ in changed:
            # The item only: the order's status did not move.
            emit(
                self.bus,
                OrderItemChanged(
                    order_id=order.id, item_id=item.id, status=item.status, cart=order.unsubmitted
                ),
            )
        return answer

    def recost_record(
        self, workflow_id: str, lot_id: str, result: RecostResult, by: Actor
    ) -> RecostResult:
        """`RecostLot`'s last step: under the named orders' locks, in id order, one
        `item.parts_recosted` event per order whose items' parts cost changed, with each
        item's before and after. An order gone meanwhile is skipped. A second run finds
        its events (``detail.workflow``) and writes nothing."""
        by_order: dict[str, list[RecostedItem]] = {}
        for changed in result.orders:
            if changed.order_id is not None:
                by_order.setdefault(changed.order_id, []).append(changed)
        changes: list[_Change] = []
        wire = result.model_dump(mode="json")
        with self.store.transaction() as conn:
            if self.store.workflow_wrote(conn, sorted(by_order), workflow_id):
                return result
            for order_id, items in sorted(by_order.items()):
                try:
                    order = self.store.lock_order(conn, order_id)
                except OrderNotFoundError:
                    continue
                self._event(
                    conn,
                    order,
                    by,
                    "item.parts_recosted",
                    lot_id=lot_id,
                    item_id=str(result.item_id),
                    # The same decimal strings as the route's `RecostResult` (R-P2-13).
                    unit_cost_minor=wire["unit_cost_minor"],
                    before_unit_costs_minor=wire["before_unit_costs_minor"],
                    currency=self.rules().shop_currency,
                    items=[i.model_dump(mode="json", exclude={"order_id"}) for i in items],
                    workflow=workflow_id,
                )
                changes.append(_Change(order))
        for change in changes:
            self._told(change)
        return result

    # -- the print path (§5.4, #4719) -----------------------------------------------------

    def claim_print(
        self,
        order_id: str,
        item_id: str,
        by: Actor,
        *,
        request_id: str,
        sliced_sha256: str | None,
        sliced_blob_key: str | None,
        project_id: int | None = None,
        revision_id: str | None = None,
    ) -> Fulfilment:
        """Claim the item for one print before it starts (§5.4, #4719): under the order's
        lock, its next attempt, made nothing yet (``quantity`` 0, outcome `unknown`, no
        run yet), keyed by the run's ``request_id``, ``copies`` the quantity its attempts
        have still to make, the quote's sliced file held by
        ``(order_item_fulfilment, <id>)``, and the item `queued` (from `failed` too).
        Only then does the print start, so of two prints of one item (two tabs, the
        browser and the agent) one claims and the other is refused here, before anything
        prints. A claim this ``request_id`` made already (a retried or re-sent
        operation) is that claim, and nothing is written, once its run is attached;
        before that, only while it may still print (the order not ended or on hold, the
        item still `queued`, the attempt still open), else ``ClaimRefusedError``, writing
        nothing. A ``request_id`` another item claimed, or claimed for a print of another
        purpose or revision, is ``print_request_conflict``. One print of an item is in
        flight at a time, of either purpose (``print_in_flight``). Refused as a
        hand-recorded attempt is: the order accepted, not ended, not on hold, the item
        `approved` or `failed`; and ``item_made`` when its attempts made its quantity. A
        new claim records ``project_id``, the Bambuddy project its run is keyed with
        (#5263), which a retry keys it with again.

        With ``revision_id`` it is a test print of that revision (storefront spec §4.4):
        an attempt of purpose `test` naming it, of one copy, that counts for nothing and
        never moves the item. It is refused only when the order ended or is on hold, the
        item is settled (``item_not_open``), has no design (``item_custom``,
        ``item_has_no_design``) or ``revision_id`` is not its current design
        (``revision_not_found``, ``revision_not_newest``): the item prints the output of
        its current design, whatever its status, on an order accepted or not. Never on a
        cart (#5282, ``order_not_submitted``)."""
        with self.store.transaction() as conn:
            order = self._lock(conn, order_id)
            check_submitted(order)
            existing = self.store.print_claim(request_id, conn=conn)
            if existing is not None:
                purpose = "production" if revision_id is None else "test"
                if (
                    existing.order_item_id != item_id
                    or existing.purpose != purpose
                    # A production claim names the item's current revision (#5704), and the
                    # request names none, so only a test print's revision is compared. A
                    # production claim's revision cannot move while its print may still
                    # start: no revision is added while a print of the item is in flight
                    # (`print_in_flight`). Once the print has ended, a retry gets back the
                    # run's claim with the revision it printed, which is the right answer.
                    or (purpose == "test" and existing.revision_id != revision_id)
                ):
                    # One key on `/print` and on a revision's `/test-print` is two
                    # requests: neither answers with the other's attempt.
                    raise LifecycleError(
                        "print_request_conflict",
                        f"request {request_id} is another item's or another kind of print",
                        items=[item_id],
                    )
                if existing.print_run_id is not None:
                    return existing
                # A claim whose start may not have run: it starts only if it still may.
                item = self._item_of(conn, order, item_id)
                refusal = self._claim_refusal(order, item, existing)
                if refusal is None:
                    return existing
                raise ClaimRefusedError(existing, refusal)
        if revision_id is not None:
            return self._claim_test_print(
                order_id,
                item_id,
                by,
                revision_id,
                request_id=request_id,
                sliced_sha256=sliced_sha256,
                sliced_blob_key=sliced_blob_key,
                project_id=project_id,
            )
        with self.store.transaction() as conn:
            order = self._lock(conn, order_id)
            self._producing(order)
            item = self._item_of(conn, order, item_id)
            if item.status not in FULFILLABLE:
                raise LifecycleError(
                    "item_not_open" if item.status in SETTLED else "item_not_approved",
                    f"item {item_id} is {item.status}",
                    items=[item.id],
                )
            self._none_in_flight(conn, item)
            attempts = self.store.fulfilments(item.id, conn=conn)
            copies = item.quantity - sum(
                a.quantity for a in attempts if a.outcome in ("succeeded", "partial")
            )
            if copies < 1:
                raise LifecycleError(
                    "item_made",
                    f"item {item_id}'s attempts made its {item.quantity} already: accept them",
                    items=[item.id],
                )
            attempt = self.store.insert_fulfilment(
                conn,
                item.id,
                quantity=0,
                outcome="unknown",
                created_by=by,
                started_at=datetime.now(UTC),
                print_request_id=request_id,
                copies=copies,
                sliced_sha256=sliced_sha256,
                sliced_blob_key=sliced_blob_key,
            )
            self.store.set_claim_project(conn, attempt.id, project_id)
            if sliced_blob_key is not None:
                self.store.hold_attempt_file(conn, FULFILMENT_HOLDER, sliced_blob_key, attempt.id)
            item = self.store.update_item(conn, item.id, status="queued")
            self._event(
                conn,
                order,
                by,
                "print.claimed",
                item_id=item.id,
                fulfilment_id=attempt.id,
                attempt=attempt.attempt,
                copies=copies,
                purpose=attempt.purpose,
            )
            order = self._rederive(conn, order, by)
        self._told(_Change(order, [(item, attempt.attempt)]))
        return attempt

    def _test_printable(
        self, conn: Conn, order: Order, item_id: str, revision_id: str
    ) -> OrderItem:
        """`claim_print`'s refusals of a test print of ``revision_id``."""
        self._not_ended(order)
        self._not_on_hold(order)
        item = self._item_of(conn, order, item_id)
        if item.status in SETTLED:
            raise LifecycleError(
                "item_not_open", f"item {item_id} is {item.status}", items=[item.id]
            )
        if item.kind == "custom":
            raise LifecycleError("item_custom", f"item {item_id} is a custom item")
        if item.kind == "library_file":
            raise LifecycleError(
                "item_library_file",
                f"item {item_id} prints a library file: it has no revision to test print",
            )
        if item.reference is None:
            raise LifecycleError("item_has_no_design", f"item {item_id} has no design yet")
        self._newest(conn, item, revision_id)
        self._none_in_flight(conn, item)
        return item

    def _none_in_flight(self, conn: Conn, item: OrderItem) -> None:
        """One print of an item at a time, of either purpose: every print of an item is
        a print of its output, and a print's outcome is recorded against its subject's
        newest run only (``bambuddy/outcomes.py``), so a second print in flight would
        take the first one's outcome."""
        open_attempt = self.store.print_in_flight(item.id, conn=conn)
        if open_attempt is not None:
            raise LifecycleError(
                "print_in_flight",
                f"item {item.id}'s attempt {open_attempt.attempt} ({open_attempt.purpose}) is"
                " still printing: settle it first",
                items=[item.id],
            )

    def _claim_test_print(
        self,
        order_id: str,
        item_id: str,
        by: Actor,
        revision_id: str,
        *,
        request_id: str,
        sliced_sha256: str | None,
        sliced_blob_key: str | None,
        project_id: int | None,
    ) -> Fulfilment:
        """`claim_print`'s new claim of a test print: the attempt and its file's hold,
        the item left as it is."""
        self.ensure_revision(order_id, item_id, by)
        with self.store.transaction() as conn:
            order = self._lock(conn, order_id)
            item = self._test_printable(conn, order, item_id, revision_id)
            self._deposit_paid(conn, order)
            attempt = self.store.insert_fulfilment(
                conn,
                item.id,
                quantity=0,
                outcome="unknown",
                created_by=by,
                started_at=datetime.now(UTC),
                print_request_id=request_id,
                copies=1,
                sliced_sha256=sliced_sha256,
                sliced_blob_key=sliced_blob_key,
                purpose="test",
                revision_id=revision_id,
            )
            self.store.set_claim_project(conn, attempt.id, project_id)
            if sliced_blob_key is not None:
                self.store.hold_attempt_file(conn, FULFILMENT_HOLDER, sliced_blob_key, attempt.id)
            self._event(
                conn,
                order,
                by,
                "print.claimed",
                item_id=item.id,
                fulfilment_id=attempt.id,
                attempt=attempt.attempt,
                copies=1,
                purpose="test",
                revision_id=revision_id,
            )
        self._told(_Change(order, [(item, attempt.attempt)]))
        return attempt

    def record_archive_facts(
        self,
        attempt: Fulfilment,
        archive_ids: Sequence[int],
        *,
        started_at: datetime | None,
        finished_at: datetime | None,
        actual_seconds: int | None,
        actual_grams: float | None,
    ) -> Fulfilment:
        """What the attempt's archives say (§8.2, ``OrderStore.set_archive_facts``), under
        the order's lock as every writer of an item is, and told as `order_item.changed`
        when it changed the attempt (#5263). Allowed on any order: it records a print.
        Nothing is written when another attempt names one of the archives (#5273)."""
        item = self.store.item(attempt.order_item_id)
        if item is None:
            return attempt
        with self.store.transaction() as conn:
            order = self._lock(conn, item.order_id)
            if self.store.archives_named_elsewhere(conn, attempt.id, archive_ids):
                # Named by hand since its run's archives were read (#5273): they are
                # read again, without it, when the attempt's archives are next shown.
                return attempt
            written = self.store.set_archive_facts(
                attempt.id,
                archive_ids,
                started_at=started_at,
                finished_at=finished_at,
                actual_seconds=actual_seconds,
                actual_grams=actual_grams,
                conn=conn,
            )
            item = self.store.item(item.id, conn=conn) or item
        if written is None:
            return attempt
        if written != attempt:
            self._told(_Change(order, [(item, written.attempt)]))
        return written

    def move_library_file(
        self, order_id: str, item_id: str, by: Actor, from_id: int, to_id: int, filename: str
    ) -> OrderItem:
        """A storefront item's held copy put back into the library as file ``to_id``,
        named ``filename`` there (#6710 §10.2): the item names it from now on, and the
        audit line names both ids
        (`item.library_file_restored`). An item that no longer names ``from_id`` (a retry
        of the same claim moved it already) is answered as it is, nothing written. Allowed
        on hold and on an ended order: it changes where the bytes are read, not what is
        printed."""
        library = "native" if is_native_id(to_id) else "bambuddy"
        with self.store.transaction() as conn:
            order = self._lock(conn, order_id)
            item = self.store.item(item_id, conn=conn)
            if item is None or item.order_id != order.id or item.library_file is None:
                raise LifecycleError(
                    "item_not_found", f"no library file item {item_id}", not_found=True
                )
            moved = self.store.move_library_file(conn, item_id, from_id, to_id, filename, library)
            if moved is None:
                return item
            self._event(
                conn,
                order,
                by,
                "item.library_file_restored",
                item_id=item_id,
                from_library_file_id=from_id,
                library_file_id=to_id,
                sha256=item.library_file.sha256,
            )
        self._told(_Change(order, [(moved, None)]))
        return moved

    def attach_print(self, claim: Fulfilment, run_id: str, printer: str | None) -> Fulfilment:
        """The run a claim's print started (`print.started` on the audit line); again
        with the same run, nothing is written. Allowed on hold and on an ended order: the
        print is the printer's now, and the record must name it."""
        if claim.print_run_id == run_id:
            return claim
        owner = self.store.item(claim.order_item_id)
        assert owner is not None
        with self.store.transaction() as conn:
            order = self._lock(conn, owner.order_id)
            attempt = self.store.attach_print_run(conn, claim.id, run_id, printer)
            if attempt is None:
                raise LifecycleError(
                    "print_request_conflict",
                    f"attempt {claim.attempt} is gone or is another run's",
                    items=[owner.id],
                )
            self._event(
                conn,
                order,
                attempt.created_by,
                "print.started",
                item_id=owner.id,
                fulfilment_id=attempt.id,
                attempt=attempt.attempt,
                print_run_id=run_id,
                copies=attempt.copies,
            )
        return attempt

    def release_print(self, claim: Fulfilment, reason: str) -> None:
        """A claim whose print was refused before it started: the attempt and its hold
        go, the item takes back the status its other attempts give it (`approved`, or
        `failed` after a failed one), and the audit line says why. Only a claim with no
        run yet and still open (a person's settled attempt stays), and the item only
        while it is still the `queued` the claim made it."""
        owner = self.store.item(claim.order_item_id)
        if owner is None:
            return
        with self.store.transaction() as conn:
            order = self._lock(conn, owner.order_id)
            row = self.store.fulfilment(claim.id, conn=conn)
            if row is None or row.print_run_id is not None:
                return
            if row.outcome != "unknown" or row.finished_at is not None:
                # A person settled it: their record, not a claim, and it stays.
                return
            changed = self._release_claim(conn, order, row, reason)
            order = self._rederive(conn, order, row.created_by)
        self._told(_Change(order, changed))

    def _claim_refusal(
        self, order: Order, item: OrderItem, claim: Fulfilment
    ) -> LifecycleError | None:
        """Why a claim with no run may no longer start its print: the order ended or on
        hold since, the item moved off the `queued` the claim made it (a cancel), or the
        attempt settled by hand. A test print's claim made the item nothing: it may no
        longer print once the item settled or its revision is no longer the item's."""
        try:
            self._not_ended(order)
            self._not_on_hold(order)
        except LifecycleError as error:
            return error
        if claim.purpose == "test":
            if item.status in SETTLED:
                return LifecycleError(
                    "item_not_open", f"item {item.id} is {item.status}", items=[item.id]
                )
            if claim.revision_id != item.current_revision_id:
                return LifecycleError(
                    "revision_not_newest",
                    f"the revision attempt {claim.attempt} prints is not item {item.id}'s newest",
                    items=[item.id],
                )
        elif item.status != "queued":
            return LifecycleError(
                "item_not_open" if item.status in SETTLED else "item_not_approved",
                f"item {item.id} is {item.status}",
                items=[item.id],
            )
        if claim.outcome != "unknown" or claim.finished_at is not None:
            return LifecycleError(
                "item_not_approved",
                f"attempt {claim.attempt} is settled: {claim.outcome}",
                items=[item.id],
            )
        return None

    def _release_claim(
        self, conn: Conn, order: Order, row: Fulfilment, reason: str
    ) -> list[tuple[OrderItem, int | None]]:
        """A claim with no run released in ``conn``: its row and hold, the item back to
        what its other attempts give it while it is still `queued` (a test print's claim
        queued it not, and leaves it), `print.refused`."""
        self.store.release_print_claim(conn, FULFILMENT_HOLDER, row.id)
        item = self.store.item(row.order_item_id, conn=conn)
        assert item is not None
        changed: list[tuple[OrderItem, int | None]] = []
        if row.purpose == "test":
            changed.append((item, None))
        elif item.status == "queued":
            rest = self.store.fulfilments(item.id, conn=conn)
            back: ItemStatus = "failed" if rest and rest[-1].outcome == "failed" else "approved"
            item = self.store.update_item(conn, item.id, status=back)
            changed.append((item, None))
        self._event(
            conn,
            order,
            row.created_by,
            "print.refused",
            item_id=item.id,
            fulfilment_id=row.id,
            reason=reason,
        )
        return changed

    def follow_print(self, run_id: str, *, progressed: bool = False) -> Fulfilment | None:
        """The item follows its print (§5.4), from what the print path recorded of the
        run (``OrderStore.print_state``), so a repeat, a late event or a reconcile
        writes the same: the print's outcome (``print_outcomes``) settles the attempt,
        `succeeded` with ``copies`` made and the item `printed`, or `failed` (a failed
        or cancelled print) with the item `failed`; one whose end the follow could not
        read (`unknown`) gets its end and stays for a person to settle (``PATCH``). With
        no outcome, a run that failed fails the attempt with its refusal, and the order's
        projects are asked of Bambuddy again by the next ensure (#5276); one that
        succeeded and whose print moved (``progressed``, a ``print.progress``) makes a
        `queued` item `printing`, when the run is still its output's newest (a later dialog
        print's progress is that print's). Only an attempt still open (outcome `unknown`, no end)
        moves, so a person's edit stands; the item moves only while it is in a print
        state, so a cancel stands. Allowed on hold: it records what the printer did.
        Its audit rows are written as the person who started the print. A test print's
        attempt (storefront spec §4.4) settles the same way, and the item never follows
        it. The attempt as it now is, or None when nothing moved."""
        attempt = self.store.print_attempt(run_id)
        if attempt is None or attempt.outcome != "unknown" or attempt.finished_at is not None:
            return None
        status, detail, outcome = self.store.print_state(run_id)
        now = datetime.now(UTC)
        settle: tuple[Outcome, int, str | None, ItemStatus | None] | None = None
        run_failed = False
        if outcome == "finished":
            settle = ("succeeded", attempt.copies or 0, None, "printed")
        elif outcome in ("failed", "cancelled"):
            settle = ("failed", 0, f"the print was {outcome}", "failed")
        elif outcome == "unknown":
            settle = ("unknown", 0, "the print ended, but how could not be read", None)
        elif status == "failed":
            settle = ("failed", 0, detail or "the print run failed", "failed")
            # Only a run that failed before it printed (#5276): a print Bambuddy started
            # and reported failed (an outcome) was filed under a project that stood.
            run_failed = True
        elif attempt.purpose == "test" or not (
            status == "succeeded" and progressed and self.store.runs_newest(run_id)
        ):
            # A test print's progress moves no item: it is in no print state for it.
            # A print of the same output the dialog queued since is that run's, whose
            # progress is not this attempt's (`bambuddy/outcomes.py` reads the same way).
            return None
        owner = self.store.item(attempt.order_item_id)
        if owner is None:
            return None
        with self.store.transaction() as conn:
            # Read again under the order's lock: another replica may have moved it.
            order = self._lock(conn, owner.order_id)
            row = self.store.print_attempt(run_id, conn=conn)
            item = self.store.item(row.order_item_id, conn=conn) if row is not None else None
            if row is None or item is None or row.outcome != "unknown" or row.finished_at:
                return None
            by = row.created_by
            changed: list[tuple[OrderItem, int | None]] = []
            if settle is None:
                if item.status != "queued":
                    return None
                item = self.store.update_item(conn, item.id, status="printing")
                self._event(
                    conn, order, by, "print.printing", item_id=item.id, fulfilment_id=row.id
                )
                changed.append((item, row.attempt))
            else:
                result, made, reason, item_status = settle
                row = self.store.update_fulfilment(
                    conn,
                    row.id,
                    quantity=made,
                    outcome=result,
                    failure_reason=reason,
                    finished_at=now,
                )
                if run_failed:
                    # Its project may be one just deleted in Bambuddy (#5276): the
                    # retry asks for the order's projects again, not taking them to stand.
                    self.store.forget_projects_seen(order.id, conn=conn)
                # A test print's attempt settles alone: the item never follows it.
                if item_status is not None and item.status in PRINTING and row.purpose != "test":
                    item = self.store.update_item(conn, item.id, status=item_status)
                changed.append((item, row.attempt))
                self._event(
                    conn,
                    order,
                    by,
                    "print.settled",
                    item_id=item.id,
                    fulfilment_id=row.id,
                    attempt=row.attempt,
                    outcome=result,
                    purpose=row.purpose,
                )
            order = self._rederive(conn, order, by)
        self._told(_Change(order, changed))
        return row

    # -- shipments (§6.3) -----------------------------------------------------------------

    def _shippable(
        self,
        conn: Conn,
        order: Order,
        lines: Sequence[ShipmentItem],
        *,
        replacing: str | None = None,
    ) -> None:
        """The lines name the order's own fulfilled items, and with the order's other
        shipments (``replacing`` names the one these lines replace) cover no item past
        its quantity."""
        items = {item.id: item for item in self.store.items(order.id, conn=conn)}
        wrong = [line.order_item_id for line in lines if line.order_item_id not in items]
        if wrong:
            raise LifecycleError(
                "item_not_found", f"not items of order {order.label}", items=wrong, not_found=True
            )
        unmade = [
            line.order_item_id for line in lines if items[line.order_item_id].status != "fulfilled"
        ]
        if unmade:
            raise LifecycleError(
                "items_not_fulfilled", "a shipment carries fulfilled items only", items=unmade
            )
        shipped: dict[str, int] = {}
        for shipment in self.store.shipments(order.id, conn=conn):
            if shipment.id == replacing:
                continue
            for line in shipment.items:
                shipped[line.order_item_id] = shipped.get(line.order_item_id, 0) + line.quantity
        over = [
            line.order_item_id
            for line in lines
            if shipped.get(line.order_item_id, 0) + line.quantity
            > items[line.order_item_id].quantity
        ]
        if over:
            raise LifecycleError(
                "shipment_over_quantity",
                "the shipments would cover more than the item's quantity",
                items=over,
            )

    def add_shipment(self, order_id: str, body: ShipmentInput, by: Actor) -> Shipment:
        with self.store.transaction() as conn:
            order = self._lock(conn, order_id)
            self._not_ended(order)
            if order.status not in DERIVED:
                raise LifecycleError(
                    "order_not_accepted", f"order {order.label} is {order.status}, not accepted"
                )
            self._not_on_hold(order)
            self._balance_paid(conn, order)
            self._shippable(conn, order, body.items)
            shipment = self.store.insert_shipment(
                conn,
                order.id,
                carrier=body.carrier,
                service=body.service,
                tracking=body.tracking,
                shipped_at=body.shipped_at,
                address=body.address or order.shipping_address,
                cost_minor=body.cost_minor,
                notes=body.notes,
                items=[(line.order_item_id, line.quantity) for line in body.items],
            )
            self._event(conn, order, by, "shipment.added", shipment_id=shipment.id)
            self._mail(conn, order, "shipped", carrier=shipment.carrier, tracking=shipment.tracking)
            order = self._rederive(conn, order, by)
        self._told(_Change(order))
        return shipment

    def update_shipment(
        self, order_id: str, shipment_id: str, edit: ShipmentEdit, by: Actor
    ) -> Shipment:
        """Only what ``edit`` carries changes (its ``model_fields_set``); the rest of
        the shipment, its lines included, stays as it is."""
        with self.store.transaction() as conn:
            order = self._lock(conn, order_id)
            self._not_ended(order)
            self._not_on_hold(order)
            shipment = self.store.shipment(shipment_id, conn=conn)
            if shipment is None or shipment.order_id != order.id:
                raise LifecycleError(
                    "shipment_not_found",
                    f"no shipment {shipment_id} of order {order.label}",
                    shipments=[shipment_id],
                    not_found=True,
                )
            sent = edit.model_fields_set
            if edit.items is not None:
                self._shippable(conn, order, edit.items, replacing=shipment.id)
                before = {line.order_item_id: line.quantity for line in shipment.items}
                if any(line.quantity > before.get(line.order_item_id, 0) for line in edit.items):
                    self._balance_paid(conn, order)

            def given(name: str) -> Any:
                return getattr(edit, name) if name in sent else UNSET

            shipment = self.store.update_shipment(
                conn,
                shipment.id,
                carrier=given("carrier"),
                service=given("service"),
                tracking=given("tracking"),
                shipped_at=given("shipped_at"),
                address=edit.address if edit.address is not None else UNSET,
                cost_minor=given("cost_minor"),
                notes=UNSET if edit.notes is None else edit.notes,
                items=UNSET
                if edit.items is None
                else [(line.order_item_id, line.quantity) for line in edit.items],
            )
            self._event(conn, order, by, "shipment.updated", shipment_id=shipment.id)
            order = self._rederive(conn, order, by)
        self._told(_Change(order))
        return shipment

    # -- attachments (§6.2, #4251) ---------------------------------------------------------
    #
    # Records, not steps: a file may be added, captioned or removed in any state, on hold
    # or after the order ended (a photo of the delivered object comes after close), and
    # nothing here moves a status. A removal is the one thing a person may delete
    # besides a draft item (Ruling 6), on the audit line.

    def _attachment_of(self, conn: Conn, order: Order, attachment_id: str) -> Attachment:
        found = self.store.attachment(attachment_id, conn=conn)
        if found is None or found[0].order_id != order.id:
            raise LifecycleError(
                "attachment_not_found",
                f"no attachment {attachment_id} of order {order.label}",
                not_found=True,
            )
        return found[0]

    def _subject_item(self, change: _Change, conn: Conn, attachment: Attachment) -> None:
        if attachment.item_id is not None:
            item = self.store.item(attachment.item_id, conn=conn)
            if item is not None:
                change.items.append((item, None))

    def add_attachment(
        self,
        order_id: str,
        item_id: str | None,
        by: Actor,
        *,
        attachment_id: str,
        kind: AttachmentKind,
        role: AttachmentRole,
        filename: str,
        media_type: str,
        size_bytes: int,
        sha256: str,
        blob_key: str,
        caption: str,
        fulfilment_id: str | None = None,
        revision_id: str | None = None,
        cart_of: str | None = None,
        conn: Conn | None = None,
        archive_id: int | None = None,
        archive_media: ArchiveCopyMedia | None = None,
        source: str | None = None,
    ) -> Attachment:
        """The row of a file already kept as ``blob_key``, on the order, one of its
        items, or with ``fulfilment_id`` one of that item's attempts (#4251); the store
        holds the blob for it in the same transaction. With ``revision_id`` it is on
        that revision of the item (storefront spec §4): a render, or beside a
        ``fulfilment_id`` the photo of that revision's test print. ``cart_of`` and
        ``conn`` as `delete_item`'s. ``archive_id`` and ``archive_media`` name the
        Bambuddy archive copy it is (#7232); a second copy of one archive file raises
        `ArchiveCopyExistsError` and writes nothing. ``source`` goes on the audit line
        (``archive`` for a copy, spec 2026-11-05 §4.5). An ``attachment_id`` the order
        has already is that row as it is, so a retried run that made the same id writes
        nothing a second time (#8471)."""
        if revision_id is None:
            _refuse_revision_role(role)
        tell = conn is None
        with self.store.transaction(conn) as conn:
            order = self._lock(conn, order_id)
            self._visitors_cart(conn, order, cart_of)
            item = None if item_id is None else self._item_of(conn, order, item_id)
            if revision_id is not None:
                found = self.store.revision(revision_id, conn=conn)
                if item is None or found is None or found.item_id != item.id:
                    raise LifecycleError(
                        "revision_not_found",
                        f"no revision {revision_id} of that item",
                        not_found=True,
                    )
                subject = revision_subject(found.id)
            if fulfilment_id is not None:
                attempt = self.store.fulfilment(fulfilment_id, conn=conn)
                if (
                    item is None
                    or attempt is None
                    or attempt.order_item_id != item.id
                    or (
                        revision_id is not None
                        and (attempt.purpose != "test" or attempt.revision_id != revision_id)
                    )
                ):
                    raise LifecycleError(
                        "fulfilment_not_found",
                        f"no attempt {fulfilment_id} of that item",
                        not_found=True,
                    )
                if revision_id is None:
                    subject = fulfilment_subject(attempt.id)
            elif revision_id is None:
                subject = order_subject(order.id) if item is None else item_subject(item.id)
            kept = self.store.attachment(attachment_id, conn=conn)
            if kept is not None and kept[0].order_id == order.id:
                # Another attempt of the same operation, whose id this is (#8471): the
                # row an earlier attempt committed, with no second hold or audit line.
                # The change is told again below: the earlier attempt may have failed
                # before it told it, and a second telling only refreshes a view.
                attachment = kept[0]
            else:
                attachment = self.store.insert_attachment(
                    conn,
                    subject_item_id=None
                    if fulfilment_id is None and revision_id is None
                    else item_id,
                    fulfilment_id=fulfilment_id if revision_id is not None else None,
                    attachment_id=attachment_id,
                    order_id=order.id,
                    subject=subject,
                    kind=kind,
                    role=role,
                    filename=filename,
                    media_type=media_type,
                    size_bytes=size_bytes,
                    sha256=sha256,
                    blob_key=blob_key,
                    caption=caption,
                    created_by=by,
                    archive_id=archive_id,
                    archive_media=archive_media,
                )
                self._event(
                    conn,
                    order,
                    by,
                    "attachment.added",
                    attachment_id=attachment.id,
                    item_id=attachment.item_id,
                    fulfilment_id=attachment.fulfilment_id,
                    revision_id=attachment.revision_id,
                    role=attachment.role,
                    source=source,
                )
            change = _Change(order)
            self._subject_item(change, conn, attachment)
        if tell:
            self._told(change)
        return attachment

    def edit_attachment(
        self, order_id: str, attachment_id: str, patch: AttachmentPatch, by: Actor
    ) -> Attachment:
        """The caption and the role; a field left out stays. Each change is on the audit
        line. An image marked delivered keeps its mark whatever its role becomes. A
        file of a revision sent to the customer, or answered, keeps both
        (`revision_sent`), as `remove_attachment`."""
        with self.store.transaction() as conn:
            order = self._lock(conn, order_id)
            before = self._attachment_of(conn, order, attachment_id)
            if (patch.role not in (None, before.role)) or (
                patch.caption not in (None, before.caption)
            ):
                self._refuse_sent_revision(conn, before)
            if patch.role not in (None, before.role):
                if before.revision_id is None:
                    _refuse_revision_role(patch.role)
                elif patch.role == "test_print":
                    # A test print's photo may join the model's photos (`attachment_to_model`),
                    # so it only ever arrives by upload: no re-role, from a render or through
                    # another role, makes one.
                    raise LifecycleError(
                        "role",
                        "only an upload is the photo of a test print: upload that photo",
                        unprocessable=True,
                    )
            attachment = self.store.update_attachment(
                conn,
                before.id,
                caption=UNSET if patch.caption is None else patch.caption,
                role=UNSET if patch.role is None else patch.role,
            )
            if attachment.role != before.role:
                self._event(
                    conn,
                    order,
                    by,
                    "attachment.role",
                    attachment_id=attachment.id,
                    from_role=before.role,
                    to=attachment.role,
                )
            if attachment.caption != before.caption:
                self._event(
                    conn,
                    order,
                    by,
                    "attachment.caption",
                    attachment_id=attachment.id,
                    from_caption=before.caption,
                    to=attachment.caption,
                )
            change = _Change(order)
            self._subject_item(change, conn, attachment)
        self._told(change)
        return attachment

    def _refuse_sent_revision(self, conn: Conn, attachment: Attachment) -> None:
        if attachment.revision_id is None:
            return
        revision = self.store.revision(attachment.revision_id, conn=conn)
        if revision is not None and (revision.sent_at is not None or revision.answer is not None):
            raise LifecycleError(
                "revision_sent",
                f"revision {revision.number} was sent to the customer: its files"
                " are the record of what they saw",
            )

    def remove_attachment(self, order_id: str, attachment_id: str, by: Actor) -> None:
        """A mis-upload (Ruling 6): the row goes, and with it its hold on the file and
        the item's delivered mark when it was this one. A file of a revision sent to the
        customer, or answered, stays (`revision_sent`): it is the record of what they
        saw."""
        with self.store.transaction() as conn:
            order = self._lock(conn, order_id)
            attachment = self._attachment_of(conn, order, attachment_id)
            self._refuse_sent_revision(conn, attachment)
            item = (
                None
                if attachment.item_id is None
                else self.store.item(attachment.item_id, conn=conn)
            )
            delivered = item is not None and item.delivered_attachment_id == attachment.id
            self.store.delete_attachment(conn, attachment.id)
            self._event(
                conn,
                order,
                by,
                "attachment.removed",
                attachment_id=attachment.id,
                item_id=attachment.item_id,
                filename=attachment.filename,
                sha256=attachment.sha256,
                was_delivered=delivered,
            )
            change = _Change(order)
            self._subject_item(change, conn, attachment)
        self._told(change)

    def set_delivered(
        self, order_id: str, item_id: str, attachment_id: str | None, by: Actor
    ) -> OrderItem:
        """Mark one of the item's own image attachments (or of its attempts), one a
        browser draws, as what was actually delivered, or with None clear the mark."""
        with self.store.transaction() as conn:
            order = self._lock(conn, order_id)
            item = self._item_of(conn, order, item_id)
            if attachment_id is not None:
                found = self.store.attachment(attachment_id, conn=conn)
                # The item's own image, or one of its attempts' (#4251).
                if found is None or found[0].item_id != item.id:
                    raise LifecycleError(
                        "attachment_id",
                        f"attachment {attachment_id} is not attached to this item",
                        unprocessable=True,
                    )
                if found[0].revision_id is not None:
                    # A revision's file shows a design, not what was delivered.
                    raise LifecycleError(
                        "attachment_id",
                        f"attachment {attachment_id} is a revision's file, not the delivered"
                        " object",
                        unprocessable=True,
                    )
                if found[0].kind != "image" or found[0].media_type not in SHOWN_IMAGES:
                    raise LifecycleError(
                        "attachment_id",
                        f"attachment {attachment_id} is not an image a browser shows"
                        " (PNG, JPEG, WebP, GIF or AVIF), so it cannot stand as the item's"
                        " picture",
                        unprocessable=True,
                    )
            if item.delivered_attachment_id != attachment_id:
                item = self.store.set_delivered(conn, item.id, attachment_id)
                self._event(
                    conn,
                    order,
                    by,
                    "item.delivered",
                    item_id=item.id,
                    attachment_id=attachment_id,
                )
        self._told(_Change(order, [(item, None)]))
        return item


def reap_quote_holds(refs: BlobRefs, store: OrderStore, *, grace: timedelta = QUOTE_TIMEOUT) -> int:
    """#4250 Ruling 3's reaper, the ``housekeeping_reap_quote_holds`` sweep: drop every
    ``order_item_quote`` holder §3.4 says should be gone, older than ``grace``. One
    whose quote has no row (a run that crashed between its ref and its row), and one
    whose quote is unaccepted and not its item's newest, or whose item is cancelled, or
    whose order is closed or cancelled (a release lost between a commit and its drop).
    The grace is every row's, so a quote recorded a moment ago is never caught between
    its ref and its row. How many holders went; the blob sweep frees the bytes."""
    return refs.drop_unlisted(QUOTE_HOLDER, store.standing_quote_ids(), older_than=grace)


def _fold(value: str | None) -> str:
    """A field as `_same_address` compares it: spaces collapsed, case folded."""
    return " ".join((value or "").split()).casefold()


def _same_address(a: AddressInput, b: AddressInput) -> bool:
    """Whether two addresses are one place for one recipient: every field the visitor
    gives equal once case and spaces are folded and empty lines dropped. The label and the
    default flags are the shop's and are not compared."""
    fields = ("recipient", "locality", "region", "postal_code", "country", "phone")
    lines = [[_fold(line) for line in x.lines if _fold(line)] for x in (a, b)]
    return lines[0] == lines[1] and all(
        _fold(getattr(a, name)) == _fold(getattr(b, name)) for name in fields
    )
