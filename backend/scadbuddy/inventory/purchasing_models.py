"""The public models of purchasing for every item (#9006, K3 layer 5): suppliers, their
offers' price points and price sheets, invoices in the one line model, and line
candidates. scadbuddy-core owns the tables; these are its answers' shapes
(`tools/go/core/internal/inventory/wire/purchasing.go` and `invoices.go`), so a route
validates Go's JSON with them and writes it back unchanged
(`tests/inventory/test_go_answers.py`). A model whose shape is the filament one is that
model (`filament/purchasing_models.py`: `Supplier`, `SupplierCreate`, `SupplierPatch`,
`FileRef`, `Invoice`, `InvoicePatch`, `InvoiceConflict`). The offers are
`inventory/models.py` `Offer` and `OfferPricePoint`.

Money is a `Decimal` written as Go wrote it: an invoice's in four places (`"46.8000"`), a
price plain (`"18"`)."""

from __future__ import annotations

from datetime import date, datetime
from decimal import Decimal
from typing import Annotated, Any, Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, model_validator

from scadbuddy.filament import purchasing_models as pm
from scadbuddy.filament.models import Name, Note, Text
from scadbuddy.inventory.models import Offer, OfferPricePoint

#: A line's kind. `personal` (#9290) is a private purchase on a business receipt: it counts
#: in the invoice's total but not in spend or the metrics, takes no shipping, names no item
#: and makes nothing.
LineKind = Literal["stock", "expense", "asset", "personal"]

# -- suppliers ----------------------------------------------------------------------------


class SupplierList(BaseModel):
    suppliers: list[pm.Supplier]


class KindReceived(BaseModel):
    """What a supplier's confirmed lines received of one kind: units, or the lots' sum."""

    kind_id: str
    qty: Decimal


class InventorySupplierStats(BaseModel):
    """A supplier with a confirmed invoice. The grams are its filament spools': every
    spool its invoices made, the grams left of the unarchived ones and the grams their
    plates used. ``spend`` is the sum of the confirmed lines' ``allocated_cost``."""

    supplier_id: UUID
    supplier_name: str
    spool_count: int
    remaining_g: float
    consumed_g: float
    spend: Decimal
    archived: bool = False
    received: list[KindReceived] = Field(default_factory=list)


class SupplierStatsList(BaseModel):
    stats: list[InventorySupplierStats]


class SupplierLinked(BaseModel):
    """The Bambuddy pull's supplier link (`inventory.SupplierLinkBambuddy`)."""

    supplier_id: UUID
    how: Literal["found", "linked", "made"]


# -- offers and prices --------------------------------------------------------------------


class OfferList(BaseModel):
    offers: list[Offer]
    # The rows the filters select, `after` aside (#11027); null from a scadbuddy-core build
    # that does not count them.
    total: int | None = None


class PriceList(BaseModel):
    prices: list[OfferPricePoint]


class ItemPricePoint(OfferPricePoint):
    """A price point of one of an item's offers, with its supplier and SKU. Points of
    archived offers and suppliers stay, marked."""

    supplier_id: UUID
    supplier_name: str
    sku: str
    supplier_archived: bool = False
    offer_archived: bool = False


class ItemPriceList(BaseModel):
    prices: list[ItemPricePoint]


class InventoryPriceSheetRow(BaseModel):
    """One unarchived offer with its newest and previous price points. ``type_code`` is
    the spool type's code of a filament offer, else null. ``change_pct`` is the change from
    previous to newest in percent, to one place: of the price per kg for a filament offer,
    else of the price per unit; null without two points."""

    offer: Offer
    item_name: str
    type_code: str | None
    type_label: str
    newest: OfferPricePoint | None
    previous: OfferPricePoint | None
    change_pct: Decimal | None


class PriceSheet(BaseModel):
    rows: list[InventoryPriceSheetRow]


# -- invoices -----------------------------------------------------------------------------


class Made(BaseModel):
    """A lot or a unit a line received, with a unit's spool."""

    kind: Literal["lot", "unit"]
    id: UUID
    spool_id: UUID | None


class LineLink(BaseModel):
    """An entity a line is linked to (``entity`` is its ``kind:ref``), its share of the
    line's cost, and the consumer row it wrote."""

    id: UUID
    entity_id: UUID
    entity: str
    share: Decimal | None
    maintenance_event_id: UUID | None
    cost_entry_id: str | None
    created_at: datetime


class InventoryInvoiceLine(BaseModel):
    """A line of the one line model. ``quantity`` counts the packs billed;
    ``billed_units`` is ``quantity * pack_size``; ``received_units`` is what came, null
    for as billed; ``owed_units`` is what is billed and still coming (a back-order, #8778),
    0 for none. ``free_units`` is what came above the billed units, ``short_units`` the
    billed units less what came and what is owed. ``unit_cost`` is ``allocated_cost`` over
    the units received and owed."""

    id: UUID
    created_at: datetime
    updated_at: datetime
    invoice_id: UUID
    position: int
    description: str
    sku: str | None
    #: The variant of a Bambu Lab filament SKU (``A06-R0`` in ``A06-R0-1.75-1000-SPL``),
    #: else null: Go's `invoiceparse.VariantID` (#8774).
    variant_id: str | None
    quantity: int
    unit_price: Decimal
    line_subtotal: Decimal
    line_tax: Decimal
    line_total: Decimal
    allocated_cost: Decimal
    tax_basis: str
    colour_code: str | None
    kind: LineKind
    item_id: UUID | None
    offer_id: UUID | None
    pack_size: Decimal
    received_units: Decimal | None
    owed_units: Decimal = Decimal(0)
    #: The item the line proposes, made only at confirm: its ``kind``, and a filament
    #: one's ``spool_type`` or another's ``name``. As the line stored it.
    proposed_item: dict[str, Any] | None
    adopt_ids: list[UUID]
    received_at: date | None
    billed_units: Decimal
    free_units: Decimal
    short_units: Decimal
    unit_cost: Decimal | None
    made: list[Made]
    links: list[LineLink]


class InventoryInvoice(pm.Invoice):
    lines: list[InventoryInvoiceLine] = Field(default_factory=list)


class InvoiceConfirmed(InventoryInvoice):
    """A confirmed invoice, with the spool types its confirm made (none when it was
    confirmed already), which the API starts a profile fetch for."""

    new_type_ids: list[UUID] = Field(default_factory=list)


#: The confirm's and the amend's values for a $0 line; the filament contract's amend takes
#: it too, so it lives there.
ZeroCostValue = pm.ZeroCostValue


class InvoiceConfirm(BaseModel):
    """A confirm's body: the values of the invoice's $0 lines (`ZeroCostValue`)."""

    model_config = ConfigDict(extra="forbid")

    zero_cost: list[ZeroCostValue] = Field(default_factory=list)


class InvoiceList(BaseModel):
    invoices: list[pm.Invoice]
    # The rows the filters select, `after` aside (#11027); null from a scadbuddy-core build
    # that does not count them.
    total: int | None = None


class ProposedOffer(BaseModel):
    """The offer a confirm makes for a proposed item at the invoice's supplier."""

    model_config = ConfigDict(extra="forbid")

    sku: pm.Sku
    url: pm.Url | None = None
    pack_size: Decimal | None = Field(default=None, gt=0, max_digits=20, decimal_places=6)
    pack_uom: Annotated[str, StringConstraints(min_length=1, max_length=100)] | None = None
    note: Note | None = None


class ProposedItem(BaseModel):
    """An item a line proposes, made only when a person confirms the invoice (ruling 9).
    An item of a kind whose special type is `filament_spool` takes ``spool_type`` (the
    spool type form); any other takes ``name``. scadbuddy-core checks the kind's fields
    (422 `bad_proposed_item`)."""

    model_config = ConfigDict(extra="forbid")

    kind: Annotated[str, StringConstraints(pattern=r"^[a-z][a-z0-9_]{0,39}$")]
    name: Name | None = None
    manufacturer: Text | None = None
    properties: dict[str, Any] | None = None
    spool_type: dict[str, Any] | None = None
    offer: ProposedOffer | None = None


class InvoiceLineInput(BaseModel):
    """A line as a person or the import sends it. ``kind`` is `stock` when absent. A line
    names an ``item_id`` or proposes one, not both. ``pack_size`` is the offer's when
    absent, else 1; ``received_units`` is ``quantity * pack_size`` when absent. Each
    ``adopt_ids`` entry is a lot, a unit or a spool (a candidate's) that no invoice line
    has: the stock the line takes instead of new stock. ``owed_units`` are units billed and
    still coming (#8778); ``received_units`` is 0 only beside them. scadbuddy-core checks the
    rest (422 `bad_input`): a line that owes gives its ``received_units``, is no expense
    or personal line, and receives and owes at most its billed units; a personal line names
    no item, offer or proposed item and adopts nothing."""

    model_config = ConfigDict(extra="forbid")

    description: Annotated[
        str, StringConstraints(strip_whitespace=True, min_length=1, max_length=500)
    ]
    sku: pm.Sku | None = None
    quantity: pm.Quantity
    unit_price: pm.Money
    line_subtotal: pm.Money | None = None
    line_tax: pm.Money | None = None
    colour_code: Text | None = None
    kind: LineKind | None = None
    item_id: UUID | None = None
    offer_id: UUID | None = None
    pack_size: Decimal | None = Field(default=None, gt=0, max_digits=20, decimal_places=6)
    received_units: Decimal | None = Field(default=None, ge=0, max_digits=20, decimal_places=6)
    owed_units: Decimal | None = Field(default=None, ge=0, max_digits=20, decimal_places=6)
    proposed_item: ProposedItem | None = None
    adopt_ids: Annotated[list[UUID], Field(max_length=1_000)] = Field(default_factory=list)
    received_at: date | None = None

    @model_validator(mode="after")
    def _received_zero_needs_owed(self) -> InvoiceLineInput:
        if self.received_units == 0 and not (self.owed_units and self.owed_units > 0):
            raise ValueError("received_units is 0 only when owed_units is above 0")
        return self


class LineKindInput(BaseModel):
    """A confirmed line's new kind (#9290, #9291): an expense line becomes `personal`, or a
    personal line an `expense` again; or an expense line becomes `stock` or `asset`, of the
    ``item_id`` it names, and receives its stock as a confirm would. ``adopt_ids`` are lots,
    units or spools that no invoice line has, which the line takes instead of new stock, and
    ``received_at`` is the day it came, today when absent. Only a stock or an asset change
    takes those three; scadbuddy-core checks the rest (422 `bad_input`)."""

    model_config = ConfigDict(extra="forbid")

    kind: Literal["personal", "expense", "stock", "asset"]
    item_id: UUID | None = None
    adopt_ids: Annotated[list[UUID], Field(max_length=1_000)] = Field(default_factory=list)
    received_at: date | None = None

    @model_validator(mode="after")
    def _item_for_stock_only(self) -> LineKindInput:
        if self.kind in ("stock", "asset"):
            if self.item_id is None:
                raise ValueError(f"a {self.kind} line names its item_id")
        elif self.item_id is not None or self.adopt_ids or self.received_at is not None:
            raise ValueError(
                "only a stock or an asset line takes item_id, adopt_ids or received_at"
            )
        return self


class ReceiveOwedInput(BaseModel):
    """A receive of a line's owed units (#8778): ``units`` came, at most what the line
    owes. Each ``adopt_ids`` entry is a lot, a unit or a spool that no invoice line has,
    which takes the line's unit cost instead of new stock. ``received_at`` is the day they
    came, today when absent; more than a day ahead is 422 `bad_input` (#11018)."""

    model_config = ConfigDict(extra="forbid")

    units: Decimal = Field(gt=0, max_digits=20, decimal_places=6)
    adopt_ids: Annotated[list[UUID], Field(max_length=1_000)] = Field(default_factory=list)
    received_at: date | None = None


class InvoiceInput(BaseModel):
    """A draft: the header and optionally its lines."""

    model_config = ConfigDict(extra="forbid")

    supplier_id: UUID
    number: pm.Sku | None = None
    invoice_date: date
    currency: pm.Currency
    subtotal: pm.Money
    shipping: pm.Money = Decimal(0)
    tax: pm.Money = Decimal(0)
    total: pm.Money
    note: Note | None = None
    import_run_id: Text | None = None
    lines: list[InvoiceLineInput] = Field(default_factory=list)


class InvoiceLines(BaseModel):
    """Every line of a draft, in order."""

    model_config = ConfigDict(extra="forbid")

    lines: list[InvoiceLineInput]


#: An entity as `kind:ref` (`printer:<id>`, `order:<id>`, `unit:<id>`).
EntityRefText = Annotated[
    str, StringConstraints(min_length=3, max_length=300, pattern=r"^[a-z_]{1,40}:.+$")
]


class LineLinkInput(BaseModel):
    """One link of a line: the entity and its share of the line's cost, a weight. Every
    link gives a share, or none does and the cost is shared equally."""

    model_config = ConfigDict(extra="forbid")

    entity: EntityRefText
    share: Decimal | None = Field(default=None, gt=0, max_digits=20, decimal_places=6)


class LineLinksInput(BaseModel):
    """Every link of a line: they replace its links."""

    model_config = ConfigDict(extra="forbid")

    links: Annotated[list[LineLinkInput], Field(max_length=100)]


class LineLinkList(BaseModel):
    links: list[LineLink]


class EntityLine(BaseModel):
    """An invoice line an entity is linked to: the link, the line and its invoice."""

    link_id: UUID
    line_id: UUID
    invoice_id: UUID
    invoice_number: str | None
    invoice_date: date
    invoice_status: pm.InvoiceStatus
    supplier_id: UUID
    currency: str
    position: int
    description: str
    kind: LineKind
    allocated_cost: Decimal
    share: Decimal | None


class EntityLineList(BaseModel):
    lines: list[EntityLine]


class LineInvoice(BaseModel):
    """One line's answer in a batch read: the invoice that holds the line, with its lines,
    or null for a line that no invoice holds."""

    line_id: UUID
    invoice: InventoryInvoice | None


class LineInvoiceList(BaseModel):
    lines: list[LineInvoice]


class InventoryInvoiceAmend(BaseModel):
    """An amend of a confirmed invoice (spec §6.7): the header's full subtotal, tax and
    shipping, the ``total`` (their sum when absent), and the lines to add. Without
    ``respread`` the confirmed lines keep their allocated cost, and only the tax and
    shipping that no line holds are spread, over the new lines; with it every line is
    allocated again."""

    model_config = ConfigDict(extra="forbid")

    subtotal: pm.Money
    tax: pm.Money = Decimal(0)
    shipping: pm.Money = Decimal(0)
    total: pm.Money | None = None
    lines: list[InvoiceLineInput] = Field(default_factory=list)
    respread: bool = False
    zero_cost: list[ZeroCostValue] = Field(default_factory=list)


class InventoryInvoiceAmended(InvoiceConfirmed):
    """The amended invoice, with the spool types its new lines made, each lot, unit and
    spool whose cost a re-spread changed, and each line's allocation before and after."""

    changed: list[pm.CostChange] = Field(default_factory=list)
    allocations: list[pm.Allocation] = Field(default_factory=list)


class ItemMatch(BaseModel):
    """An item a line could be. ``by`` says how it matched; ``offer_id`` is the
    invoice's supplier's offer of it, when it has one."""

    item_id: UUID
    offer_id: UUID | None
    by: Literal["sku", "mpn", "name", "colour"]


class Adoptable(BaseModel):
    """A lot, a unit or a spool a line could take instead of new stock. ``costed``: its
    cost is known. ``invoice_line_id``: the line a spool was costed by, which the confirm
    refuses."""

    unit_id: UUID | None
    lot_id: UUID | None
    item_id: UUID | None
    spool_id: UUID | None
    costed: bool
    archived: bool
    invoice_line_id: UUID | None


class InventoryLineCandidates(BaseModel):
    position: int
    items: list[ItemMatch]
    adopt: list[Adoptable]


class CandidateList(BaseModel):
    candidates: list[InventoryLineCandidates]


#: Go's `routes/invoices.go` `NewLinesMax`.
NEW_LINES_MAX = 200


class NewCandidateLine(BaseModel):
    """A line not saved yet (an amend's new line), as far as its candidates read it."""

    model_config = ConfigDict(extra="forbid")

    description: Annotated[str, StringConstraints(strip_whitespace=True, max_length=500)] = ""
    sku: pm.Sku | None = None
    colour_code: Text | None = None
    item_id: UUID | None = None
    proposed_item: ProposedItem | None = None


class NewLineCandidatesIn(BaseModel):
    """The lines an amend adds, in order: their candidates take the positions the amend
    gives them, after the invoice's last line."""

    model_config = ConfigDict(extra="forbid")

    lines: Annotated[list[NewCandidateLine], Field(max_length=NEW_LINES_MAX)]


# -- the shopping list (plan Task 12) -----------------------------------------------------


class InventoryShoppingItem(BaseModel):
    """A row of the shopping list (`wire.ShoppingItem`): an item (and maybe one of its
    offers) or free text. ``text`` is the row's own words, kept when its item is renamed or
    archived: a filament item's material, another item's name, or what a person typed.
    ``item_name``, ``kind_id`` and ``type_id`` (a filament item's spool type) are read from
    the item."""

    id: UUID
    created_at: datetime
    updated_at: datetime
    item_id: UUID | None
    item_name: str | None
    kind_id: str | None
    type_id: UUID | None
    offer_id: UUID | None
    text: str
    subtype: str | None
    brand: str | None
    colour_name: str | None
    quantity_packs: int
    note: str | None
    status: pm.ShoppingStatus
    purchased_at: datetime | None
    #: The spool whose move into empty added the row (#6868), else ``None``.
    empty_spool_id: UUID | None


ShoppingPacks = Annotated[int, Field(gt=0, le=1000)]


class ShoppingItemInput(BaseModel):
    """A row to add: an ``item_id``, an ``offer_id`` (its item is the row's) or a
    ``text``. Each text field left out is read from the item."""

    model_config = ConfigDict(extra="forbid")

    item_id: UUID | None = None
    offer_id: UUID | None = None
    text: Text | None = None
    subtype: Text | None = None
    brand: Text | None = None
    colour_name: Text | None = None
    quantity_packs: ShoppingPacks = 1
    note: Note | None = None


class ShoppingItemChange(BaseModel):
    """Only the fields sent change: ``status`` (``purchased`` stamps ``purchased_at``,
    ``pending`` clears it), ``quantity_packs``, ``note`` and ``offer_id`` (``null`` clears
    either of the last two)."""

    model_config = ConfigDict(extra="forbid")

    quantity_packs: ShoppingPacks | None = None
    note: Note | None = None
    status: pm.ShoppingStatus | None = None
    offer_id: UUID | None = None


class ShoppingList(BaseModel):
    items: list[InventoryShoppingItem]


class ShoppingCleared(BaseModel):
    removed: int


# -- purchasing metrics and the cost per unit (#9006, K3 layer 7) --------------------------


class InventoryPricePoint(BaseModel):
    """A price point's price per unit of its offer's ``pack_uom``, and per kg for a filament
    item (its spool type's label weight)."""

    on_date: date
    #: When the point was written: the order of points on one day.
    created_at: datetime
    price_per_unit: Decimal
    price_per_kg: Decimal | None
    #: Whether `price_per_unit` is rounded: the quotient has more places, or repeats (#9800).
    price_per_unit_rounded: bool = False
    #: Whether `price_per_kg` is rounded (#9800).
    price_per_kg_rounded: bool = False


class InventoryPriceSeries(BaseModel):
    """One item's price at one supplier, in one currency and one unit: no series mixes
    currencies or units. ``type_id`` and ``type_label`` are a filament item's spool type."""

    item_id: UUID
    item_name: str
    kind_id: str
    type_id: UUID | None
    type_label: str | None
    supplier_id: UUID
    supplier_name: str
    currency: str
    pack_uom: str
    points: list[InventoryPricePoint]


class InventorySpendRow(BaseModel):
    """The confirmed invoices of one supplier, month and currency, never converted."""

    supplier_id: UUID
    supplier_name: str
    month: date
    currency: str
    total: Decimal
    invoices: int


class KindSpendRow(BaseModel):
    """The allocated cost of the confirmed invoices' lines of one supplier, month, currency
    and item kind. ``kind_id`` is ``None`` for a line that names no item."""

    supplier_id: UUID
    supplier_name: str
    month: date
    currency: str
    kind_id: str | None
    total: Decimal
    lines: int


class InventoryPurchasingMetrics(BaseModel):
    prices: list[InventoryPriceSeries]
    spend: list[InventorySpendRow]
    spend_by_kind: list[KindSpendRow]


CostPackSize = Annotated[Decimal, Field(gt=0, lt=10**14, decimal_places=6)]
Uom = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=100)]


class CostPerUnitQuery(BaseModel):
    """What was paid for ``quantity`` packs of ``pack_size`` units of ``uom`` each."""

    model_config = ConfigDict(extra="forbid")

    price: pm.Money
    tax: pm.Money = Decimal(0)
    shipping: pm.Money = Decimal(0)
    quantity: pm.Quantity = 1
    pack_size: CostPackSize
    uom: Uom = "each"


class CostPerUnit(BaseModel):
    """The sums, in ``currency`` (the shop's ``orders_currency``). ``per`` is ``kg`` when
    ``uom`` is ``g``, else ``uom``."""

    currency: str
    price: Decimal
    tax: Decimal
    shipping: Decimal
    quantity: int
    pack_size: Decimal
    uom: str
    per: str
    #: Price, tax and shipping.
    total: Decimal
    #: ``total`` per ``per``: what an invoice line gives its stock.
    cost_per_unit: Decimal
    #: Price and tax per ``per``, shipping out: a price point's basis.
    price_per_unit: Decimal
