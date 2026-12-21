"""Job costs over the K3 purchasing migration (#9006, K3 layer 5): an order's costs read the
same before and after `20261129T2151Z_inventory_purchasing.sql`. The fixture's price book
takes its cost per kg from an invoiced spool (the price book's import, #6266), and its
order prints a sliced quote and a manual one priced at that price book."""

from __future__ import annotations

from typing import Any

import psycopg
import pytest
from psycopg.rows import DictRow, dict_row
from psycopg.types.json import Jsonb
from psycopg_pool import ConnectionPool

from scadbuddy.filament.inventory import FilamentInventory
from scadbuddy.orders.costs import order_costs
from scadbuddy.orders.integrations import NOT_LINKED
from scadbuddy.orders.models import ColourSlot
from scadbuddy.orders.spool_import import import_spools, spool_groups
from scadbuddy.orders.store import OrderStore
from scadbuddy.store.refs import BlobRefs
from tests.conftest import PgPool
from tests.inventory.test_purchasing_migration import _apply, _before, _one
from tests.orders.test_costs import USD, attempt, sliced_order
from tests.orders.test_lifecycle import Shop
from tests.support.costing import newest_answers

pytestmark = [pytest.mark.requires_postgres, pytest.mark.pg_empty]


def _invoiced_spool(conn: psycopg.Connection[dict[str, Any]]) -> None:
    """A confirmed invoice of the old schema whose one spool costs 21.40 a kilogram."""
    pla = _one(conn, "SELECT id FROM filament_materials WHERE name = 'PLA'")
    kind = _one(
        conn,
        "INSERT INTO filament_spool_types (code, material_id, rgba, label_weight_g)"
        " VALUES ('PLA-JOB', %s, '#FF0000FF', 1000) RETURNING id",
        (pla,),
    )
    supplier = _one(conn, "INSERT INTO filament_suppliers (name) VALUES ('Shop') RETURNING id")
    invoice = _one(
        conn,
        "INSERT INTO filament_invoices (supplier_id, invoice_date, currency, subtotal, tax,"
        " total, status, confirmed_at) VALUES (%s, '2026-11-02', 'USD', 20, 1.40, 21.40,"
        " 'confirmed', now()) RETURNING id",
        (supplier,),
    )
    line = _one(
        conn,
        "INSERT INTO filament_invoice_lines (invoice_id, position, description, quantity,"
        " unit_price, line_subtotal, line_tax, line_total, allocated_cost, type_id)"
        " VALUES (%s, 1, 'PLA red', 1, 20, 20, 1.40, 21.40, 21.40, %s) RETURNING id",
        (invoice, kind),
    )
    conn.execute(
        "INSERT INTO filament_spools (type_id, cost_per_kg, invoice_line_id) VALUES (%s, 21.4, %s)",
        (kind, line),
    )


def _unmigrated_pool(conninfo: str) -> PgPool:
    """`tests.conftest.open_pg_pool` without its `migrate`, so the database stays before
    the K3 file until the test applies it."""
    pool: PgPool = ConnectionPool(
        conninfo,
        min_size=1,
        max_size=4,
        open=False,
        connection_class=psycopg.Connection[DictRow],
        kwargs={"autocommit": True, "row_factory": dict_row},
    )
    pool.open(wait=True, timeout=30)
    return pool


def _figures(costs: Any) -> list[tuple[Any, ...]]:
    """Per item, per attempt: the filament, machine and total minor units; then the
    order's totals."""
    rows: list[tuple[Any, ...]] = []
    for item in costs.items:
        for at in item.attempts:
            rows.append((item.item_id, at.filament_minor, at.machine_minor, at.cost_minor))
    rows.append(("order", costs.actual_filament_minor, costs.prints_minor, costs.cost_minor))
    return rows


async def test_job_costs_are_the_same_after_the_migration(pg_conninfo: str) -> None:
    conn = psycopg.connect(pg_conninfo, row_factory=dict_row, autocommit=True)
    _before(conn)
    # The orders code reads `filaments.cost_source`, a later file's column
    # (`20261201T1514Z_costing_bus.sql`) that no K3 table depends on.
    conn.execute(
        "ALTER TABLE filaments ADD COLUMN cost_source text NOT NULL DEFAULT 'import'"
        " CHECK (cost_source IN ('import', 'manual'))"
    )
    # And `customers.merged_into` (`20261204T0609Z_customers_merged_into.sql`), read with
    # every customer row.
    conn.execute("ALTER TABLE customers ADD COLUMN merged_into text REFERENCES customers (id)")
    # And every quote's write and accept names `20261204T0646Z_order_quote_requote_link.sql`'s
    # columns (#9091) and `20261221T0723Z_order_quote_requote_price.sql`'s (#9090).
    conn.execute(
        "ALTER TABLE order_item_quotes ADD COLUMN requotes_quote_id text,"
        " ADD COLUMN library_file_id bigint,"
        " ADD COLUMN price_policy text CHECK (price_policy IN ('absorb', 'update_charge')),"
        " ADD COLUMN absorbed_minor bigint"
    )
    _invoiced_spool(conn)
    pool = _unmigrated_pool(pg_conninfo)
    try:
        rows = OrderStore(pool)
        shop = Shop(rows, BlobRefs(pool))
        groups = spool_groups(FilamentInventory(pool).rows())
        [imported] = import_spools(rows, groups, newest_answers(groups)).rows
        assert imported.action == "created" and imported.filament_id is not None
        record = rows.filament(imported.filament_id)
        assert record is not None

        order, item = sliced_order(shop, quantity=2)
        attempt(shop, order, item, "succeeded", 2, 20.0, 81)
        manual_order, manual = shop.accepted(quantity=1)
        slots = [ColourSlot(slot=0, colour="#ff0000", filament_id=record.id)]
        with pool.connection() as c:
            c.execute(
                "UPDATE order_items SET colours = %s WHERE id = %s",
                (Jsonb([s.model_dump() for s in slots]), manual.id),
            )
        attempt(shop, manual_order, manual, "succeeded", 1, 12.0, 82)

        before = [await order_costs(rows, NOT_LINKED, o.id, USD) for o in (order, manual_order)]
        _apply(conn)
        after = [await order_costs(rows, NOT_LINKED, o.id, USD) for o in (order, manual_order)]
    finally:
        pool.close()
        conn.close()

    assert [_figures(c) for c in after] == [_figures(c) for c in before]
    # 12 g at the invoiced 21.40 a kilogram: 26 cents (25.68, rounded).
    assert after[1] is not None
    (manual_attempt,) = after[1].items[0].attempts
    assert manual_attempt.filament_minor == 26
