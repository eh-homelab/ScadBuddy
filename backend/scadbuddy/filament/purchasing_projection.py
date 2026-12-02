"""The filament purchasing routes' contract over scadbuddy-core's answers (#9006, K3 layer
5). `/api/v1/filament/*` purchasing keeps its pydantic models (`purchasing_models.py`) for
one release, so each route maps Go's generic answer to them and its body to Go's input:

- an offer of a filament item is a supplier product: ``type_id`` is the item's spool type
  (an item's id is its type's id, the K3 migration's step 2), ``product_url`` its ``url``,
  ``newest_price`` its ``latest_price``; a price point's ``product_id`` is its ``offer_id``;
- a line's ``type_id`` is its item's spool type, if it has one, ``supplier_product_id``
  its ``offer_id``, ``proposed_type`` the ``spool_type`` of a filament ``proposed_item``,
  ``update_spool_ids`` the spools of its ``adopt_ids`` and ``spool_ids`` the spools it made;
- money is written in the columns' four places (``"18.0000"``), as Python wrote it.

The spool reads here (which spool a unit is, which item is a spool type) are of the spool
tables, which Python still owns until K4."""

from __future__ import annotations

from collections.abc import Iterable, Mapping
from decimal import ROUND_HALF_UP, Decimal
from typing import Any
from uuid import UUID

from psycopg import Connection
from psycopg.rows import DictRow
from psycopg_pool import ConnectionPool

from scadbuddy.filament import metrics_models as mm
from scadbuddy.filament import models as m
from scadbuddy.filament import purchasing_models as pm

Conn = Connection[DictRow]
_FOUR = Decimal("0.0001")
#: The line fields a filament line and a generic line share by name.
_SAME = (
    "description",
    "sku",
    "quantity",
    "unit_price",
    "line_subtotal",
    "line_tax",
    "colour_code",
)


def four(value: Any) -> Decimal:
    """A money value in the columns' four places, half up."""
    return Decimal(str(value)).quantize(_FOUR, rounding=ROUND_HALF_UP)


def _four_or_none(value: Any) -> Decimal | None:
    return None if value is None else four(value)


# -- what Go answers, as the filament models ----------------------------------------------


def price(point: Mapping[str, Any]) -> pm.PricePoint:
    """Go's `PricePoint`. A point is never updated, so its ``updated_at`` is its
    ``created_at``."""
    return pm.PricePoint(
        id=point["id"],
        created_at=point["created_at"],
        updated_at=point["created_at"],
        product_id=point["offer_id"],
        price=four(point["price"]),
        currency=point["currency"],
        on_date=point["on_date"],
        source=point["source"],
        invoice_line_id=point["invoice_line_id"],
        invoice_id=point.get("invoice_id"),
        price_per_kg=_four_or_none(point.get("price_per_kg")),
    )


def type_price(point: Mapping[str, Any]) -> pm.TypePricePoint:
    """Go's `ItemPricePoint`."""
    return pm.TypePricePoint.model_validate(
        price(point).model_dump()
        | {
            "supplier_id": point["supplier_id"],
            "supplier_name": point["supplier_name"],
            "sku": point["sku"],
            "supplier_archived": point["supplier_archived"],
            "product_archived": point["offer_archived"],
        }
    )


def is_product(offer: Mapping[str, Any]) -> bool:
    """A filament offer: its item is a spool type's."""
    return offer.get("type_id") is not None


def product(offer: Mapping[str, Any]) -> pm.SupplierProduct:
    """Go's `Offer` of a filament item. A pack of spools is whole (the old column was an
    integer; the migration copied it), so its size is written as one."""
    latest = offer.get("latest_price")
    return pm.SupplierProduct(
        id=offer["id"],
        created_at=offer["created_at"],
        updated_at=offer["updated_at"],
        supplier_id=offer["supplier_id"],
        type_id=offer["type_id"],
        sku=offer["sku"],
        product_url=offer["url"],
        pack_size=int(Decimal(str(offer["pack_size"]))),
        note=offer["note"],
        archived_at=offer["archived_at"],
        newest_price=None if latest is None else price(latest),
    )


def stats(row: Mapping[str, Any]) -> pm.SupplierStats:
    """Go's `SupplierStats` without its ``received``."""
    return pm.SupplierStats(
        supplier_id=row["supplier_id"],
        supplier_name=row["supplier_name"],
        spool_count=row["spool_count"],
        remaining_g=row["remaining_g"],
        consumed_g=row["consumed_g"],
        spend=four(row["spend"]),
        archived=row["archived"],
    )


def sheet_row(row: Mapping[str, Any]) -> pm.PriceSheetRow:
    """Go's `PriceSheetRow` of a filament offer (``type_code`` set)."""
    newest, previous = row.get("newest"), row.get("previous")
    return pm.PriceSheetRow(
        product=product(row["offer"]),
        type_code=row["type_code"],
        type_label=row["type_label"],
        newest=None if newest is None else price(newest),
        previous=None if previous is None else price(previous),
        change_pct=None if row["change_pct"] is None else Decimal(str(row["change_pct"])),
    )


def spools_of(conn: Conn, ids: Iterable[UUID | str]) -> dict[UUID, UUID]:
    """The spool each id names: a spool's own id, or the id of the unit it is."""
    wanted = list({UUID(str(i)) for i in ids})
    if not wanted:
        return {}
    found: dict[UUID, UUID] = {}
    for row in conn.execute(
        "SELECT id, unit_id FROM filament_spools WHERE id = ANY(%s) OR unit_id = ANY(%s)",
        (wanted, wanted),
    ).fetchall():
        found[row["id"]] = row["id"]
        if row["unit_id"] is not None:
            found[row["unit_id"]] = row["id"]
    return found


def spool_types(conn: Conn, item_ids: Iterable[UUID | str | None]) -> dict[UUID, UUID]:
    """The spool type of each item of ``item_ids`` that is a spool type's."""
    wanted = list({UUID(str(i)) for i in item_ids if i is not None})
    if not wanted:
        return {}
    return {
        row["item_id"]: row["id"]
        for row in conn.execute(
            "SELECT id, item_id FROM filament_spool_types WHERE item_id = ANY(%s)", (wanted,)
        ).fetchall()
    }


class Spools:
    """What the line projections read of the spool tables, in one connection."""

    def __init__(self, pool: ConnectionPool[Conn]) -> None:
        self._pool = pool

    def details(self, details: Iterable[Mapping[str, Any]]) -> list[pm.InvoiceDetail]:
        details = list(details)
        lines = [line for d in details for line in d.get("lines", [])]
        with self._pool.connection() as conn:
            spools = spools_of(conn, (a for line in lines for a in line["adopt_ids"]))
            types = spool_types(conn, (line["item_id"] for line in lines))
        return [invoice(d, spools, types) for d in details]

    def detail(self, detail: Mapping[str, Any]) -> pm.InvoiceDetail:
        [one] = self.details([detail])
        return one


def line(
    row: Mapping[str, Any], spools: Mapping[UUID, UUID], types: Mapping[UUID, UUID]
) -> pm.InvoiceLine:
    """Go's `InvoiceLine` as the filament line."""
    item = None if row["item_id"] is None else UUID(str(row["item_id"]))
    proposed = row.get("proposed_item") or {}
    spool_type = proposed.get("spool_type") if proposed.get("kind") == "filament" else None
    return pm.InvoiceLine(
        id=row["id"],
        created_at=row["created_at"],
        updated_at=row["updated_at"],
        invoice_id=row["invoice_id"],
        position=row["position"],
        **{name: row[name] for name in _SAME},
        line_total=row["line_total"],
        allocated_cost=row["allocated_cost"],
        tax_basis=row["tax_basis"],
        type_id=None if item is None else types.get(item),
        supplier_product_id=row["offer_id"],
        proposed_type=None if spool_type is None else m.SpoolTypeCreate.model_validate(spool_type),
        update_spool_ids=[spools[UUID(str(a))] for a in row["adopt_ids"] if UUID(str(a)) in spools],
        unit_cost=row.get("unit_cost"),
        spool_ids=[made["spool_id"] for made in row.get("made", []) if made.get("spool_id")],
    )


def invoice(
    detail: Mapping[str, Any], spools: Mapping[UUID, UUID], types: Mapping[UUID, UUID]
) -> pm.InvoiceDetail:
    """Go's `InvoiceDetail` as the filament invoice."""
    header = {k: v for k, v in detail.items() if k != "lines"}
    return pm.InvoiceDetail.model_validate(
        header | {"lines": [line(row, spools, types) for row in detail.get("lines", [])]}
    )


def candidates(found: Mapping[str, Any], spools: Mapping[UUID, m.Spool]) -> list[pm.LineCandidates]:
    """Go's candidates as the filament ones: per line, the spools it may adopt, by
    whether their cost is known (Go's ``costed``), in Go's order. An adoptable lot or unit
    that is not a spool is left out: a filament line names spools."""
    out: list[pm.LineCandidates] = []
    for entry in found["candidates"]:
        uncosted: list[pm.SpoolBrief] = []
        costed: list[pm.SpoolBrief] = []
        for adopt in entry["adopt"]:
            spool = None if adopt["spool_id"] is None else spools.get(UUID(adopt["spool_id"]))
            if spool is None:
                continue
            brief = pm.SpoolBrief(
                id=spool.id,
                number=spool.number,
                type_id=spool.type_id,
                colour_name=spool.effective.colour_name,
                rgba=spool.effective.rgba,
                cost_per_kg=spool.effective.cost_per_kg,
                grams_left=spool.grams_left,
                invoice_line_id=spool.invoice_line_id,
                archived=spool.archived_at is not None,
            )
            (costed if adopt["costed"] else uncosted).append(brief)
        out.append(pm.LineCandidates(position=entry["position"], uncosted=uncosted, costed=costed))
    return out


# -- what a filament body is, as Go's input -----------------------------------------------


def line_input(body: pm.InvoiceLineIn) -> dict[str, Any]:
    """A filament line as Go's `InvoiceLineInput`: the fields the request set."""
    sent = body.model_dump(mode="json", exclude_unset=True)
    out = {name: sent[name] for name in _SAME if name in sent}
    if "type_id" in sent:
        out["item_id"] = sent["type_id"]
    if "supplier_product_id" in sent:
        out["offer_id"] = sent["supplier_product_id"]
    if body.proposed_type is not None:
        # A type with no Bambu filament id is sent without the key, so a Go build that
        # does not take it yet still takes the type.
        unset = {"bambu_fila_id"} if body.proposed_type.bambu_fila_id is None else set()
        out["proposed_item"] = {
            "kind": "filament",
            "spool_type": body.proposed_type.model_dump(mode="json", exclude=unset),
        }
    if "update_spool_ids" in sent:
        out["adopt_ids"] = sent["update_spool_ids"]
    return out


def invoice_input(body: pm.InvoiceCreate) -> dict[str, Any]:
    """A filament draft as Go's `InvoiceInput`."""
    sent = body.model_dump(mode="json", exclude_unset=True)
    sent.pop("lines", None)
    return sent | {"lines": [line_input(one) for one in body.lines]}


def offer_input(supplier_id: UUID, body: pm.ProductCreate) -> dict[str, Any]:
    """A supplier product as Go's `OfferInput`: the type's item, its URL and pack."""
    sent = body.model_dump(mode="json", exclude_unset=True)
    out: dict[str, Any] = {
        "supplier_id": str(supplier_id),
        "item_id": sent["type_id"],
        "sku": sent["sku"],
        "pack_size": str(body.pack_size),
    }
    if "product_url" in sent:
        out["url"] = sent["product_url"]
    if "note" in sent:
        out["note"] = sent["note"]
    return out


def is_filament_row(row: Mapping[str, Any]) -> bool:
    """A shopping row the filament list shows: free text, or a spool type's item."""
    return row["item_id"] is None or row["type_id"] is not None


def shopping_item(row: Mapping[str, Any]) -> pm.ShoppingItem:
    """Go's `ShoppingItem` as the filament row: ``type_id`` its item's spool type,
    ``material`` its ``text``, ``quantity_spools`` its ``quantity_packs``."""
    return pm.ShoppingItem(
        id=row["id"],
        created_at=row["created_at"],
        updated_at=row["updated_at"],
        type_id=row["type_id"],
        material=row["text"],
        subtype=row["subtype"],
        brand=row["brand"],
        colour_name=row["colour_name"],
        quantity_spools=row["quantity_packs"],
        note=row["note"],
        status=row["status"],
        purchased_at=row["purchased_at"],
        empty_spool_id=row["empty_spool_id"],
    )


def shopping_input(body: pm.ShoppingItemCreate) -> dict[str, Any]:
    """A filament row as Go's `ShoppingInput`: a type's item is the type's id."""
    sent = body.model_dump(mode="json", exclude_unset=True)
    out: dict[str, Any] = {"quantity_packs": body.quantity_spools}
    if body.type_id is not None:
        out["item_id"] = str(body.type_id)
    if "material" in sent:
        out["text"] = sent["material"]
    for name in ("subtype", "brand", "colour_name", "note"):
        if name in sent:
            out[name] = sent[name]
    return out


def shopping_patch(body: pm.ShoppingItemPatch) -> dict[str, Any]:
    """A filament row's patch as Go's `ShoppingPatch`."""
    sent = body.model_dump(mode="json", exclude_unset=True)
    if "quantity_spools" in sent:
        sent["quantity_packs"] = sent.pop("quantity_spools")
    return sent


def purchasing_metrics(body: Mapping[str, Any]) -> mm.PurchasingMetrics:
    """Go's `PurchasingMetrics` as the filament one: the series of filament items only, one
    per spool type, supplier and currency (an offer's ``pack_uom`` does not split it), with
    each point's price per kg, by type code, supplier name and currency, in the order Go's
    points were written (``on_date``, then ``created_at``); and the spend."""
    series: dict[tuple[str, str, str], mm.PriceSeries] = {}
    points: dict[tuple[str, str, str], list[Mapping[str, Any]]] = {}
    for found in body["prices"]:
        if found["type_id"] is None:
            continue
        key = (found["type_id"], found["supplier_id"], found["currency"])
        series.setdefault(
            key,
            mm.PriceSeries(
                type_id=found["type_id"],
                type_label=found["type_label"],
                supplier_id=found["supplier_id"],
                supplier_name=found["supplier_name"],
                currency=found["currency"],
                points=[],
            ),
        )
        points.setdefault(key, []).extend(found["points"])
    for key, kept in series.items():
        kept.points = [
            mm.PricePerKg(on_date=p["on_date"], price_per_kg=p["price_per_kg"])
            for p in sorted(points[key], key=lambda p: (p["on_date"], p["created_at"]))
        ]
    return mm.PurchasingMetrics(
        prices=sorted(
            series.values(),
            key=lambda s: (s.type_label.upper(), s.supplier_name.upper(), s.currency),
        ),
        spend=[mm.SpendRow.model_validate(row) for row in body["spend"]],
    )


def plain(value: object) -> str:
    """A query value as Go's `plainDecimal` reads it: a decimal with no exponent
    (``Decimal("1E+2")`` is ``"100"``)."""
    return format(value, "f") if isinstance(value, Decimal) else str(value)


def cost_query(query: pm.CostQuery, currency: str) -> dict[str, str]:
    """A filament cost query as Go's `/cost-per-unit` query: a spool is a pack of
    ``net_weight_g`` grams, so the cost is per kg."""
    return {
        "price": plain(query.price),
        "tax": plain(query.tax),
        "shipping": plain(query.shipping),
        "quantity": plain(query.quantity),
        "pack_size": plain(query.net_weight_g),
        "uom": "g",
        "currency": currency,
    }


def cost_calculation(body: Mapping[str, Any]) -> pm.CostCalculation:
    """Go's `CostPerUnit` for ``uom=g`` as the filament `CostCalculation`."""
    return pm.CostCalculation(
        currency=body["currency"],
        price=body["price"],
        tax=body["tax"],
        shipping=body["shipping"],
        quantity=body["quantity"],
        net_weight_g=int(Decimal(body["pack_size"])),
        total=body["total"],
        cost_per_kg=body["cost_per_unit"],
        price_per_kg=body["price_per_unit"],
    )


def offer_patch(body: pm.ProductPatch) -> dict[str, Any]:
    """A product patch as Go's `OfferPatch`, without ``archived`` and ``type_id``."""
    sent = body.model_dump(mode="json", exclude_unset=True)
    out: dict[str, Any] = {}
    if "sku" in sent:
        out["sku"] = sent["sku"]
    if "product_url" in sent:
        out["url"] = sent["product_url"]
    if "pack_size" in sent:
        out["pack_size"] = str(sent["pack_size"])
    if "note" in sent:
        out["note"] = sent["note"]
    return out
