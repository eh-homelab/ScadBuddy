"""Purchasing rows for the tests of what Python still reads of them (#6266, #9006 K3).

scadbuddy-core writes the purchasing tables (`suppliers`, `supplier_offers`,
`offer_price_points`, `invoices`, `invoice_lines`). A test that needs rows there seeds them
here with SQL, in the shape Go's writes leave: a confirmed line's spools name it in
`filament_spools.invoice_line_id` and carry its cost per kg. The spool tables are still
Python's, so the spools and types are made through their stores."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from datetime import date, timedelta
from decimal import Decimal
from typing import Any, cast
from uuid import UUID

import psycopg

from scadbuddy.core.problems import ApiError
from scadbuddy.filament.bambuddy_pull import SupplierLinker
from scadbuddy.filament.bb_sync_models import BbLinked
from scadbuddy.filament.catalog import CatalogStore
from scadbuddy.filament.models import Material, SpoolCreate, SpoolTypeCreate
from scadbuddy.filament.spools import FilamentSpoolStore
from scadbuddy.filament.types import SpoolTypeStore
from scadbuddy.inventory.core_client import Done, InventoryCore, NewestPrice
from tests.conftest import PgPool
from tests.support.costing import GoRule

D = Decimal


class Shop:
    """A shop's purchasing rows over one pool: a supplier "Acme", its offers, prices and
    invoices, and the spool stores."""

    def __init__(self, pool: PgPool, currency: str = "USD") -> None:
        self.pool = pool
        self.currency = currency
        self.spools = FilamentSpoolStore(pool)
        self.types = SpoolTypeStore(pool)
        self.supplier_id = self.supplier("Acme")

    def _one(self, sql: str, args: tuple[Any, ...]) -> Any:
        with self.pool.connection() as conn:
            row = conn.execute(sql, args).fetchone()
        assert row is not None
        return row["id"]

    def material(self) -> UUID:
        rows = CatalogStore(self.pool).list("materials")
        return next(r.id for r in rows if isinstance(r, Material) and r.name == "PLA")

    def type_id(self, code: str = "PLA-WHT") -> UUID:
        made = self.types.create(
            SpoolTypeCreate(
                code=code, material_id=self.material(), rgba="#FFFFFF", label_weight_g=1000
            )
        )
        return made.id

    def item_of(self, type_id: UUID) -> UUID:
        return UUID(
            str(
                self._one(
                    "SELECT item_id AS id FROM filament_spool_types WHERE id = %s", (type_id,)
                )
            )
        )

    def supplier(self, name: str, *, archived: bool = False) -> UUID:
        return UUID(
            str(
                self._one(
                    "INSERT INTO suppliers (name, archived_at)"
                    " VALUES (%s, CASE WHEN %s THEN now() END) RETURNING id",
                    (name, archived),
                )
            )
        )

    def archive_supplier(self, supplier_id: UUID) -> None:
        with self.pool.connection() as conn:
            conn.execute("UPDATE suppliers SET archived_at = now() WHERE id = %s", (supplier_id,))

    def offer(
        self,
        type_id: UUID,
        sku: str = "S1",
        *,
        supplier_id: UUID | None = None,
        pack_size: int = 1,
        archived: bool = False,
        url: str | None = None,
    ) -> UUID:
        """An offer of the type's item."""
        return UUID(
            str(
                self._one(
                    "INSERT INTO supplier_offers (supplier_id, item_id, sku, pack_size, url,"
                    " archived_at) VALUES (%s, %s, %s, %s, %s, CASE WHEN %s THEN now() END)"
                    " RETURNING id",
                    (
                        supplier_id or self.supplier_id,
                        self.item_of(type_id),
                        sku,
                        pack_size,
                        url,
                        archived,
                    ),
                )
            )
        )

    def price(
        self,
        offer_id: UUID,
        price: str,
        *,
        currency: str | None = None,
        on_date: date = date(2026, 11, 2),
        line_id: UUID | None = None,
    ) -> UUID:
        """A pack price; one with `line_id` came from that invoice line."""
        return UUID(
            str(
                self._one(
                    "INSERT INTO offer_price_points (offer_id, price, currency, on_date, source,"
                    " invoice_line_id) VALUES (%s, %s, %s, %s, %s, %s) RETURNING id",
                    (
                        offer_id,
                        D(price),
                        currency or self.currency,
                        on_date,
                        "manual" if line_id is None else "invoice",
                        line_id,
                    ),
                )
            )
        )

    def invoice(
        self,
        lines: list[dict[str, Any]],
        *,
        subtotal: str = "40",
        tax: str = "2.80",
        shipping: str = "0",
        total: str = "42.80",
        number: str | None = None,
        currency: str | None = None,
        supplier_id: UUID | None = None,
        confirmed: bool = False,
    ) -> tuple[UUID, list[UUID]]:
        """An invoice and its lines, in order. A line is `{description, quantity,
        unit_price, line_tax?, type_id?}`; its cost is its subtotal plus its tax. Confirmed,
        each line with a type makes `quantity` spools of it at the line's cost per kg (a
        1 kg spool), as Go's confirm leaves them. Answers the invoice and its lines' ids."""
        invoice = UUID(
            str(
                self._one(
                    "INSERT INTO invoices (supplier_id, number, invoice_date, currency, subtotal,"
                    " shipping, tax, total, status, confirmed_at) VALUES (%s, %s, %s, %s, %s,"
                    " %s, %s, %s, %s, CASE WHEN %s THEN now() END) RETURNING id",
                    (
                        supplier_id or self.supplier_id,
                        number,
                        date(2026, 11, 1),
                        currency or self.currency,
                        D(subtotal),
                        D(shipping),
                        D(tax),
                        D(total),
                        "confirmed" if confirmed else "draft",
                        confirmed,
                    ),
                )
            )
        )
        ids = []
        for position, line in enumerate(lines, start=1):
            quantity = int(line["quantity"])
            sub = D(str(line["unit_price"])) * quantity
            line_tax = D(str(line.get("line_tax", "0")))
            type_id = line.get("type_id")
            line_id = UUID(
                str(
                    self._one(
                        "INSERT INTO invoice_lines (invoice_id, position, description, quantity,"
                        " unit_price, line_subtotal, line_tax, line_total, allocated_cost,"
                        " item_id, received_at) VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s,"
                        " %s, CASE WHEN %s THEN DATE '2026-11-01' END) RETURNING id",
                        (
                            invoice,
                            position,
                            line["description"],
                            quantity,
                            D(str(line["unit_price"])),
                            sub,
                            line_tax,
                            sub + line_tax,
                            sub + line_tax,
                            None if type_id is None else self.item_of(type_id),
                            confirmed,
                        ),
                    )
                )
            )
            ids.append(line_id)
            if confirmed and type_id is not None:
                per_kg = ((sub + line_tax) / quantity).quantize(D("0.0001"))
                for _ in range(quantity):
                    self.received(type_id, line_id, per_kg)
        return invoice, ids

    def received(self, type_id: UUID, line_id: UUID, cost_per_kg: Decimal) -> UUID:
        """A spool of the type that the line received at `cost_per_kg`."""
        spool = self.spools.create(
            SpoolCreate(material_id=self.material(), type_id=type_id), actor="test"
        )
        with self.pool.connection() as conn:
            conn.execute(
                "UPDATE filament_spools SET invoice_line_id = %s, cost_per_kg = %s WHERE id = %s",
                (line_id, cost_per_kg, spool.id),
            )
        return spool.id

    def confirmed(self, type_id: UUID) -> tuple[UUID, list[UUID]]:
        """A confirmed invoice of one line of two spools, 40 plus 2.80 tax: each spool
        costs 21.40 per kg. Answers the invoice and its spools."""
        invoice, [line] = self.invoice(
            [{"description": "A00-B01", "quantity": 2, "unit_price": "20", "line_tax": "2.80",
              "type_id": type_id}],
            confirmed=True,
        )  # fmt: skip
        with self.pool.connection() as conn:
            rows = conn.execute(
                "SELECT id FROM filament_spools WHERE invoice_line_id = %s ORDER BY number",
                (line,),
            ).fetchall()
        return invoice, [r["id"] for r in rows]


def supplier(pool: PgPool, name: str, **columns: Any) -> UUID:
    """A supplier row as Go's `SupplierCreate` leaves it, with any other `columns`
    (`website`, `archived_at`, `bb_supplier_id`, ...)."""
    names = ["name", *columns]
    with pool.connection() as conn:
        row = conn.execute(
            f"INSERT INTO suppliers ({', '.join(names)})"
            f" VALUES ({', '.join(['%s'] * len(names))}) RETURNING id",
            (name, *columns.values()),
        ).fetchone()
    assert row is not None
    return UUID(str(row["id"]))


def archive_supplier(pool: PgPool, supplier_id: UUID) -> None:
    with pool.connection() as conn:
        conn.execute(
            "UPDATE suppliers SET archived_at = now(), updated_at = now() WHERE id = %s",
            (supplier_id,),
        )


def offer(pool: PgPool, supplier_id: UUID, type_id: UUID, sku: str, pack_size: int = 1) -> UUID:
    """An offer of the spool type's item."""
    with pool.connection() as conn:
        row = conn.execute(
            "INSERT INTO supplier_offers (supplier_id, item_id, sku, pack_size)"
            " SELECT %s, item_id, %s, %s FROM filament_spool_types WHERE id = %s RETURNING id",
            (supplier_id, sku, pack_size, type_id),
        ).fetchone()
    assert row is not None
    return UUID(str(row["id"]))


def price(pool: PgPool, offer_id: UUID, amount: str, currency: str = "USD") -> UUID:
    """A manual pack price of today."""
    with pool.connection() as conn:
        row = conn.execute(
            "INSERT INTO offer_price_points (offer_id, price, currency, on_date, source)"
            " VALUES (%s, %s, %s, current_date, 'manual') RETURNING id",
            (offer_id, D(amount), currency),
        ).fetchone()
    assert row is not None
    return UUID(str(row["id"]))


def link_bb_supplier(
    pool: PgPool, bb_id: int, name: str, values: Mapping[str, Any]
) -> tuple[UUID, BbLinked] | None:
    """Go's `inventory.SupplierLinkBambuddy` (`store/purchasing.go` `LinkSupplier`) as SQL,
    for the pull's tests: the supplier linked to ``bb_id``, else the unarchived, unlinked one
    of the name in any case, else a new one; ``None`` when another supplier holds the name."""
    with pool.connection() as conn:
        found = conn.execute(
            "SELECT id FROM suppliers WHERE bb_supplier_id = %s", (bb_id,)
        ).fetchone()
        if found is not None:
            return found["id"], "found"
        linked = conn.execute(
            "UPDATE suppliers SET bb_supplier_id = %s WHERE id = (SELECT id FROM suppliers"
            " WHERE upper(name) = upper(%s) AND archived_at IS NULL AND bb_supplier_id IS NULL"
            " ORDER BY id LIMIT 1) RETURNING id",
            (bb_id, name),
        ).fetchone()
        if linked is not None:
            return linked["id"], "linked"
        try:
            made = conn.execute(
                "INSERT INTO suppliers (name, bb_supplier_id, website, customer_number, note)"
                " VALUES (%s, %s, %s, %s, %s) RETURNING id",
                (
                    name,
                    bb_id,
                    values.get("website"),
                    values.get("customer_number"),
                    values.get("note"),
                ),
            ).fetchone()
        except psycopg.errors.UniqueViolation:
            return None
    assert made is not None
    return made["id"], "made"


def sql_linker(pool: PgPool) -> SupplierLinker:
    """`link_bb_supplier` as the pull's `SupplierLinker`."""

    def link(bb_id: int, name: str, values: Mapping[str, Any]) -> tuple[UUID, BbLinked] | None:
        return link_bb_supplier(pool, bb_id, name, values)

    return link


class SqlLinkCore:
    """An `InventoryCore` that answers only `SupplierLinkBambuddy`, by `link_bb_supplier`,
    so `LocalBbPull` links BB's suppliers in a test with no Go, and offers' newest price
    points by `GoRule` (`tests/support/costing.py`)."""

    def __init__(self, pool: PgPool) -> None:
        self.pool = pool
        self.keys: list[str] = []

    async def write(self, name: str, *, key: str, body: Any, **_: Any) -> Done:
        assert name == "SupplierLinkBambuddy", name
        self.keys.append(key)
        hit = link_bb_supplier(self.pool, body["bb_id"], body["name"], body["values"])
        if hit is None:
            raise ApiError(409, "supplier_exists", type_="supplier_exists")
        return Done({"supplier_id": str(hit[0]), "how": hit[1]})

    async def newest_prices(
        self, offer_ids: Sequence[UUID], *, schedule_to_close: timedelta | None = None
    ) -> list[NewestPrice | None]:
        return GoRule(self.pool).points(offer_ids)

    def core(self) -> InventoryCore:
        return cast(InventoryCore, self)


def item_offer(pool: PgPool, supplier_id: UUID, item_id: UUID, sku: str) -> UUID:
    """An offer of any item (a hardware item's, say)."""
    with pool.connection() as conn:
        row = conn.execute(
            "INSERT INTO supplier_offers (supplier_id, item_id, sku) VALUES (%s, %s, %s)"
            " RETURNING id",
            (supplier_id, item_id, sku),
        ).fetchone()
    assert row is not None
    return UUID(str(row["id"]))
