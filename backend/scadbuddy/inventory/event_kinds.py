"""The event kinds that purchasing and stock publish (#11615; `migrations/*_shop_events.sql`).
Payloads are ids and statuses only: a flow reads the rest with its tools."""

from __future__ import annotations

from typing import Literal
from uuid import UUID

from scadbuddy.core.event_kinds import Area, EventKindSpec, RowFacts, row_event

_AREA: Area = "Stock and purchasing"
_SUPPLIER = {"supplier": "supplier_id"}
_ITEM = {"item": "item_id"}

#: `invoices` and `shopping_items` statuses, as their CHECKs list them.
INVOICE_STATUSES = frozenset({"draft", "confirmed"})
SHOPPING_STATUSES = frozenset({"pending", "purchased"})
#: The statuses of a stock unit that ScadBuddy makes (`stock_unit_statuses.builtin`).
UNIT_STATUSES = frozenset(
    {"in_stock", "in_service", "retired", "scrapped", "sold", "ended", "returned"}
)
#: The stock move kinds that ScadBuddy makes (`stock_move_kinds.builtin`). One a person adds is
#: on the bus as well, but no trigger can match on it.
MOVE_KINDS = frozenset(
    {
        "receive",
        "use",
        "return",
        "adjust",
        "produce",
        "transfer",
        "sell",
        "retire",
        "scrap",
        "break_down",
        "returned",
        "replaced",
    }
)


class SupplierFacts(RowFacts):
    supplier_id: UUID


class SupplierOfferFacts(RowFacts):
    supplier_offer_id: UUID
    supplier_id: UUID | None = None
    item_id: UUID | None = None


class InvoiceFacts(RowFacts):
    invoice_id: UUID
    supplier_id: UUID | None = None
    status: Literal["draft", "confirmed"] | None = None


class InvoiceLineLinkFacts(RowFacts):
    invoice_line_id: UUID
    entity_id: UUID


class ItemFacts(RowFacts):
    item_id: UUID
    item_kind_id: str


class ItemKindFacts(RowFacts):
    item_kind_id: str


class StockMoveFacts(RowFacts):
    stock_move_id: UUID
    item_id: UUID
    move_kind: str
    lot_id: UUID | None
    unit_id: UUID | None
    order_id: str | None


class StockUnitFacts(RowFacts):
    stock_unit_id: UUID
    item_id: UUID
    status: str | None


class StockMoveKindFacts(RowFacts):
    stock_move_kind_id: str


class RelationFacts(RowFacts):
    relation_id: UUID
    relation_type_id: str
    from_entity: UUID
    to_entity: UUID


class RelationTypeFacts(RowFacts):
    relation_type_id: str


class ShoppingItemFacts(RowFacts):
    shopping_item_id: UUID
    item_id: UUID | None
    status: Literal["pending", "purchased"] | None


EVENT_KINDS: list[EventKindSpec] = [
    row_event(
        "supplier.changed",
        "When a supplier changes",
        SupplierFacts,
        area=_AREA,
        about="A supplier was added, edited, archived or restored.",
        subjects=_SUPPLIER,
        actions=("created", "updated", "archived", "restored"),
    ),
    row_event(
        "supplier_offer.changed",
        "When a supplier's offer changes",
        SupplierOfferFacts,
        area=_AREA,
        about="What a supplier sells an item for, or its link or pack size, changed.",
        subjects={**_SUPPLIER, **_ITEM},
        actions=("created", "updated", "archived", "restored", "deleted"),
    ),
    row_event(
        "invoice.changed",
        "When an invoice changes",
        InvoiceFacts,
        area=_AREA,
        about="A supplier's invoice was added, edited, confirmed or deleted, or its goods scanned.",
        subjects={"invoice": "invoice_id", **_SUPPLIER},
        matchable={"status": INVOICE_STATUSES},
    ),
    row_event(
        "invoice_line.linked",
        "When an invoice line is linked",
        InvoiceLineLinkFacts,
        area=_AREA,
        about="A line of an invoice was tied to what it was bought for, or no longer is.",
    ),
    row_event(
        "item.changed",
        "When an item changes",
        ItemFacts,
        area=_AREA,
        about="An item of the inventory was added, edited, archived or restored.",
        subjects=_ITEM,
        actions=("created", "updated", "archived", "restored", "deleted"),
    ),
    row_event(
        "item_kind.changed",
        "When a kind of item changes",
        ItemKindFacts,
        area=_AREA,
        about="A kind of item was added, or how its items are counted or tracked changed.",
        actions=("created", "updated", "archived", "restored", "deleted"),
    ),
    row_event(
        "stock_move.recorded",
        "When stock moves",
        StockMoveFacts,
        area=_AREA,
        about="Stock was received, used, counted, moved, sold, scrapped or returned.",
        subjects={**_ITEM, "order": "order_id"},
        actions=("created",),
        matchable={"move_kind": MOVE_KINDS},
    ),
    row_event(
        "stock_unit.changed",
        "When a unit in stock changes",
        StockUnitFacts,
        area=_AREA,
        about="One numbered unit, such as a tool, was added, moved, put to use or retired.",
        subjects=_ITEM,
        matchable={"status": UNIT_STATUSES},
    ),
    row_event(
        "stock_move_kind.changed",
        "When a kind of stock move changes",
        StockMoveKindFacts,
        area=_AREA,
        about="A way that stock can move was added, edited, archived or restored.",
        actions=("created", "updated", "archived", "restored", "deleted"),
    ),
    row_event(
        "shopping_item.changed",
        "When the shopping list changes",
        ShoppingItemFacts,
        area=_AREA,
        about="Something was put on the shopping list, bought or taken off it.",
        subjects=_ITEM,
        matchable={"status": SHOPPING_STATUSES},
    ),
    row_event(
        "relation.changed",
        "When two things are related",
        RelationFacts,
        area="Files and links",
        about="A relation between two things was made, edited or ended.",
    ),
    row_event(
        "relation.ended",
        "When two things are no longer related",
        RelationFacts,
        area="Files and links",
        about="A relation between two things got its end. `relation.changed` tells of it too.",
        actions=("updated",),
    ),
    row_event(
        "relation_type.changed",
        "When a type of relation changes",
        RelationTypeFacts,
        area="Files and links",
        about="A type of relation between things was added or edited.",
    ),
]
