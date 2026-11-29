"""Inventory K3 (#9006, layer 2): the purchasing migration. The filament purchasing tables get
their generic names, each spool type an item, each typed spool a unit, and the products and
price points move into the offers. A database is seeded before the file, then the file runs."""

from __future__ import annotations

import json
from dataclasses import dataclass
from decimal import Decimal
from typing import Any
from uuid import UUID, uuid4

import psycopg
import pytest
from psycopg.rows import dict_row

from scadbuddy.render.pg_store import MIGRATIONS, MIGRATIONS_DIR, migrate

pytestmark = [pytest.mark.requires_postgres, pytest.mark.pg_empty]

MIGRATION = next(MIGRATIONS_DIR.glob("*_inventory_purchasing.sql"), None)

Conn = psycopg.Connection[dict[str, Any]]


def _before(conn: Conn) -> None:
    assert MIGRATION is not None, "the K3 purchasing migration is missing"
    before = next(i for i, m in enumerate(MIGRATIONS) if m.id == MIGRATION.stem)
    migrate(conn, MIGRATIONS[:before])


def _apply(conn: Conn) -> None:
    assert MIGRATION is not None
    with conn.transaction():
        conn.execute(MIGRATION.read_text())


def _one(conn: Conn, sql: str, params: tuple[Any, ...] = ()) -> Any:
    row = conn.execute(sql, params).fetchone()
    assert row is not None
    return next(iter(row.values()))


def _row(conn: Conn, sql: str, params: tuple[Any, ...] = ()) -> dict[str, Any]:
    row = conn.execute(sql, params).fetchone()
    assert row is not None
    return row


def _report(conn: Conn, rule: str) -> dict[str, Any]:
    return _row(conn, "SELECT count, detail FROM inventory_k3_report WHERE rule = %s", (rule,))


@dataclass
class Seed:
    red: UUID
    blue_archived: UUID
    supplier: UUID
    red_product: UUID
    blue_product: UUID
    costed: UUID
    uncosted: UUID
    untyped: UUID
    archived_spool: UUID
    invoice: UUID
    confirmed_line: UUID
    draft_line: UUID
    invoice_point: UUID
    manual_point: UUID
    shopping: UUID
    missing_spool: UUID


def _seed(conn: Conn) -> Seed:
    pla: UUID = _one(conn, "SELECT id FROM filament_materials WHERE name = 'PLA'")
    brand: UUID = _one(conn, "INSERT INTO filament_brands (name) VALUES ('K3 Brand') RETURNING id")
    red: UUID = _one(
        conn,
        "INSERT INTO filament_spool_types (code, brand_id, material_id, colour_name, rgba,"
        " label_weight_g, created_at) VALUES ('PLA-RED', %s, %s, 'Red', '#FF0000FF', 1000,"
        " '2026-11-01T00:00:00Z') RETURNING id",
        (brand, pla),
    )
    blue: UUID = _one(
        conn,
        "INSERT INTO filament_spool_types (code, material_id, rgba, label_weight_g, archived_at)"
        " VALUES ('PLA-BLUE', %s, '#0000FFFF', 750, now()) RETURNING id",
        (pla,),
    )
    supplier: UUID = _one(
        conn, "INSERT INTO filament_suppliers (name) VALUES ('Shop') RETURNING id"
    )
    red_product: UUID = _one(
        conn,
        "INSERT INTO filament_supplier_products (supplier_id, type_id, sku, product_url,"
        " pack_size, note) VALUES (%s, %s, 'RED-1', 'https://shop.example/red', 2, 'two pack')"
        " RETURNING id",
        (supplier, red),
    )
    blue_product: UUID = _one(
        conn,
        "INSERT INTO filament_supplier_products (supplier_id, type_id, sku, product_url,"
        " archived_at) VALUES (%s, %s, 'BLUE-1', 'shop.example/blue', now()) RETURNING id",
        (supplier, blue),
    )
    invoice: UUID = _one(
        conn,
        "INSERT INTO filament_invoices (supplier_id, invoice_date, currency, subtotal, total,"
        " status, confirmed_at) VALUES (%s, '2026-11-02', 'USD', 40, 40, 'confirmed', now())"
        " RETURNING id",
        (supplier,),
    )
    confirmed_line: UUID = _one(
        conn,
        "INSERT INTO filament_invoice_lines (invoice_id, position, description, sku, quantity,"
        " unit_price, line_subtotal, line_tax, line_total, allocated_cost, colour_code, type_id,"
        " supplier_product_id) VALUES (%s, 1, 'Red PLA', 'RED-1', 1, 40, 40, 0, 40, 40,"
        " '10100', %s, %s) RETURNING id",
        (invoice, red, red_product),
    )
    costed: UUID = _one(
        conn,
        "INSERT INTO filament_spools (type_id, cost_per_kg, invoice_line_id, created_at)"
        " VALUES (%s, 20, %s, '2026-11-02T10:00:00Z') RETURNING id",
        (red, confirmed_line),
    )
    uncosted: UUID = _one(
        conn, "INSERT INTO filament_spools (type_id) VALUES (%s) RETURNING id", (red,)
    )
    untyped: UUID = _one(
        conn,
        "INSERT INTO filament_spools (material_id, rgba, cost_per_kg, label_weight_g)"
        " VALUES (%s, '#00FF00FF', 10, 1000) RETURNING id",
        (pla,),
    )
    archived_spool: UUID = _one(
        conn,
        "INSERT INTO filament_spools (type_id, cost_per_kg, label_weight_g, archived_at)"
        " VALUES (%s, 18.5, 500, now()) RETURNING id",
        (blue,),
    )
    conn.execute(
        "UPDATE filament_invoice_lines SET update_spool_ids = ARRAY[%s]::uuid[] WHERE id = %s",
        (costed, confirmed_line),
    )
    draft = _one(
        conn,
        "INSERT INTO filament_invoices (supplier_id, invoice_date, currency, subtotal, total)"
        " VALUES (%s, '2026-11-03', 'USD', 30, 30) RETURNING id",
        (supplier,),
    )
    missing_spool = uuid4()
    draft_line: UUID = _one(
        conn,
        "INSERT INTO filament_invoice_lines (invoice_id, position, description, quantity,"
        " unit_price, line_subtotal, line_tax, line_total, allocated_cost, proposed_type,"
        " update_spool_ids) VALUES (%s, 1, 'New PLA', 3, 10, 30, 0, 30, 30, %s::jsonb,"
        " ARRAY[%s, %s, %s]::uuid[]) RETURNING id",
        (
            draft,
            json.dumps({"code": "PLA-NEW", "material_name": "PLA"}),
            missing_spool,
            uncosted,
            untyped,
        ),
    )
    invoice_point: UUID = _one(
        conn,
        "INSERT INTO filament_price_points (product_id, price, currency, on_date, source,"
        " invoice_line_id) VALUES (%s, 40, 'USD', '2026-11-02', 'invoice', %s) RETURNING id",
        (red_product, confirmed_line),
    )
    manual_point: UUID = _one(
        conn,
        "INSERT INTO filament_price_points (product_id, price, currency, on_date, source)"
        " VALUES (%s, 21.5, 'EUR', '2026-11-04', 'manual') RETURNING id",
        (blue_product,),
    )
    shopping: UUID = _one(
        conn,
        "INSERT INTO filament_shopping_items (type_id, material, quantity_spools)"
        " VALUES (%s, 'PLA', 2) RETURNING id",
        (red,),
    )
    return Seed(
        red=red,
        blue_archived=blue,
        supplier=supplier,
        red_product=red_product,
        blue_product=blue_product,
        costed=costed,
        uncosted=uncosted,
        untyped=untyped,
        archived_spool=archived_spool,
        invoice=invoice,
        confirmed_line=confirmed_line,
        draft_line=draft_line,
        invoice_point=invoice_point,
        manual_point=manual_point,
        shopping=shopping,
        missing_spool=missing_spool,
    )


def _migrated(pg_conninfo: str) -> tuple[Conn, Seed]:
    conn = psycopg.connect(pg_conninfo, row_factory=dict_row, autocommit=True)
    _before(conn)
    seed = _seed(conn)
    _apply(conn)
    return conn, seed


def test_every_spool_type_has_its_item(pg_conninfo: str) -> None:
    conn, seed = _migrated(pg_conninfo)
    with conn:
        red = _row(
            conn,
            "SELECT i.id, i.kind_id, i.name, i.manufacturer, i.archived_at, i.number,"
            " t.number AS type_number, i.created_at FROM filament_spool_types t"
            " JOIN items i ON i.id = t.item_id WHERE t.id = %s",
            (seed.red,),
        )
        assert red["id"] == seed.red
        assert red["kind_id"] == "filament"
        assert red["name"] == "PLA-RED Red"
        assert red["manufacturer"] == "K3 Brand"
        assert red["archived_at"] is None
        assert red["number"] == red["type_number"]
        blue = _row(
            conn,
            "SELECT i.name, i.manufacturer, i.archived_at FROM filament_spool_types t"
            " JOIN items i ON i.id = t.item_id WHERE t.id = %s",
            (seed.blue_archived,),
        )
        assert blue["name"] == "PLA-BLUE"
        assert blue["manufacturer"] == ""
        assert blue["archived_at"] is not None
        assert _report(conn, "types_made_items")["count"] == 2


def test_every_spool_has_a_unit_at_its_cost(pg_conninfo: str) -> None:
    conn, seed = _migrated(pg_conninfo)
    with conn:
        costed = _row(
            conn,
            "SELECT u.item_id, u.cost_minor, u.cost_unknown, u.origin, u.invoice_line_id,"
            " u.status, u.received_at FROM filament_spools s JOIN stock_units u ON u.id = s.unit_id"
            " WHERE s.id = %s",
            (seed.costed,),
        )
        # 20 a kg for the type's 1000 g, in cents.
        assert costed["item_id"] == seed.red
        assert costed["cost_minor"] == Decimal("2000")
        assert not costed["cost_unknown"]
        assert costed["origin"] == "invoice_line"
        assert costed["invoice_line_id"] == seed.confirmed_line
        assert costed["status"] == "in_stock"
        assert costed["received_at"].isoformat() == "2026-11-02T10:00:00+00:00"
        move = _row(
            conn,
            "SELECT m.kind, m.qty, m.unit_cost_minor, m.amount_minor, m.item_id FROM stock_moves m"
            " JOIN filament_spools s ON s.unit_id = m.unit_id WHERE s.id = %s",
            (seed.costed,),
        )
        assert move == {
            "kind": "receive",
            "qty": Decimal("1"),
            "unit_cost_minor": Decimal("2000"),
            "amount_minor": Decimal("2000"),
            "item_id": seed.red,
        }
        uncosted = _row(
            conn,
            "SELECT u.cost_minor, u.cost_unknown, u.origin FROM filament_spools s"
            " JOIN stock_units u ON u.id = s.unit_id WHERE s.id = %s",
            (seed.uncosted,),
        )
        assert uncosted == {"cost_minor": Decimal("0"), "cost_unknown": True, "origin": "opening"}
        archived = _row(
            conn,
            "SELECT u.status, u.retired_at, u.cost_minor FROM filament_spools s"
            " JOIN stock_units u ON u.id = s.unit_id WHERE s.id = %s",
            (seed.archived_spool,),
        )
        assert archived["status"] == "retired"
        assert archived["retired_at"] is not None
        # 18.5 a kg for the spool's own 500 g.
        assert archived["cost_minor"] == Decimal("925")
        assert _report(conn, "spools_made_units")["count"] == 3
        no_cost = _report(conn, "spools_with_no_cost")
        assert no_cost["count"] == 1
        assert no_cost["detail"] == [{"spool": str(seed.uncosted)}]


def test_a_product_keeps_its_id_as_an_offer(pg_conninfo: str) -> None:
    conn, seed = _migrated(pg_conninfo)
    with conn:
        offer = _row(
            conn,
            "SELECT supplier_id, item_id, sku, url, pack_size, note, archived_at"
            " FROM supplier_offers WHERE id = %s",
            (seed.red_product,),
        )
        assert offer == {
            "supplier_id": seed.supplier,
            "item_id": seed.red,
            "sku": "RED-1",
            "url": "https://shop.example/red",
            "pack_size": Decimal("2"),
            "note": "two pack",
            "archived_at": None,
        }
        assert _report(conn, "products_made_offers")["count"] == 2
        tables = {
            r["table_name"]: r["table_type"]
            for r in conn.execute(
                "SELECT table_name, table_type FROM information_schema.tables"
                " WHERE table_name IN ('filament_supplier_products', 'filament_price_points')"
            ).fetchall()
        }
        assert tables == {
            "filament_supplier_products": "VIEW",
            "filament_price_points": "VIEW",
        }


def test_a_price_point_keeps_its_line(pg_conninfo: str) -> None:
    conn, seed = _migrated(pg_conninfo)
    with conn:
        point = _row(
            conn,
            "SELECT offer_id, price, currency, on_date::text, source, invoice_line_id"
            " FROM offer_price_points WHERE id = %s",
            (seed.invoice_point,),
        )
        assert point == {
            "offer_id": seed.red_product,
            "price": Decimal("40.0000"),
            "currency": "USD",
            "on_date": "2026-11-02",
            "source": "invoice",
            "invoice_line_id": seed.confirmed_line,
        }
        manual = _row(
            conn,
            "SELECT offer_id, currency, source, invoice_line_id FROM offer_price_points"
            " WHERE id = %s",
            (seed.manual_point,),
        )
        assert manual == {
            "offer_id": seed.blue_product,
            "currency": "EUR",
            "source": "manual",
            "invoice_line_id": None,
        }


def test_a_confirmed_line_names_its_item_and_offer(pg_conninfo: str) -> None:
    conn, seed = _migrated(pg_conninfo)
    with conn:
        line = _row(
            conn,
            "SELECT kind, item_id, offer_id, pack_size, received_units, proposed_item,"
            " colour_code, received_at FROM invoice_lines WHERE id = %s",
            (seed.confirmed_line,),
        )
        assert line == {
            "kind": "stock",
            "item_id": seed.red,
            "offer_id": seed.red_product,
            "pack_size": Decimal("2"),
            "received_units": None,
            "proposed_item": None,
            "colour_code": "10100",
            "received_at": None,
        }
        draft = _row(
            conn,
            "SELECT item_id, offer_id, pack_size, proposed_item FROM invoice_lines WHERE id = %s",
            (seed.draft_line,),
        )
        assert draft == {
            "item_id": None,
            "offer_id": None,
            "pack_size": Decimal("1"),
            "proposed_item": {
                "kind": "filament",
                "spool_type": {"code": "PLA-NEW", "material_name": "PLA"},
            },
        }
        columns = {
            r["column_name"]
            for r in conn.execute(
                "SELECT column_name FROM information_schema.columns"
                " WHERE table_name = 'invoice_lines'"
            ).fetchall()
        }
        assert not columns & {"type_id", "supplier_product_id", "proposed_type", "update_spool_ids"}
        assert _report(conn, "lines_back_filled")["count"] == 2


def test_update_spool_ids_become_adopt_ids(pg_conninfo: str) -> None:
    conn, seed = _migrated(pg_conninfo)
    with conn:
        unit = {
            r["id"]: r["unit_id"]
            for r in conn.execute("SELECT id, unit_id FROM filament_spools").fetchall()
        }
        confirmed = _one(
            conn, "SELECT adopt_ids FROM invoice_lines WHERE id = %s", (seed.confirmed_line,)
        )
        assert confirmed == [unit[seed.costed]]
        draft = _one(conn, "SELECT adopt_ids FROM invoice_lines WHERE id = %s", (seed.draft_line,))
        assert draft == [unit[seed.uncosted]]
        missing = _report(conn, "lines_missing_spools")
        assert missing["count"] == 1
        assert missing["detail"] == [
            {
                "line": str(seed.draft_line),
                "missing": [str(seed.missing_spool)],
                "no_unit": [str(seed.untyped)],
            }
        ]
        # A line adopts at most what it receives.
        with pytest.raises(psycopg.errors.CheckViolation):
            conn.execute(
                "UPDATE invoice_lines SET adopt_ids = ARRAY[%s, %s]::uuid[], pack_size = 1"
                " WHERE id = %s",
                (uuid4(), uuid4(), seed.confirmed_line),
            )


def test_a_bad_product_url_goes_to_the_note_and_the_report(pg_conninfo: str) -> None:
    conn, seed = _migrated(pg_conninfo)
    with conn:
        offer = _row(
            conn,
            "SELECT url, note, item_id, archived_at FROM supplier_offers WHERE id = %s",
            (seed.blue_product,),
        )
        assert offer["url"] is None
        assert offer["note"] == "shop.example/blue"
        assert offer["item_id"] == seed.blue_archived
        assert offer["archived_at"] is not None
        moved = _report(conn, "product_urls_to_note")
        assert moved["count"] == 1
        assert moved["detail"] == [{"offer": str(seed.blue_product), "url": "shop.example/blue"}]


def test_the_old_names_read_through_the_views(pg_conninfo: str) -> None:
    conn, seed = _migrated(pg_conninfo)
    with conn:
        assert _one(
            conn, "SELECT name FROM filament_suppliers WHERE id = %s", (seed.supplier,)
        ) == ("Shop")
        assert _one(
            conn, "SELECT status FROM filament_invoices WHERE id = %s", (seed.invoice,)
        ) == ("confirmed")
        line = _row(
            conn,
            "SELECT type_id, supplier_product_id, update_spool_ids, proposed_type"
            " FROM filament_invoice_lines WHERE id = %s",
            (seed.confirmed_line,),
        )
        assert line == {
            "type_id": seed.red,
            "supplier_product_id": seed.red_product,
            "update_spool_ids": [seed.costed],
            "proposed_type": None,
        }
        draft = _row(
            conn,
            "SELECT proposed_type, update_spool_ids FROM filament_invoice_lines WHERE id = %s",
            (seed.draft_line,),
        )
        assert draft == {
            "proposed_type": {"code": "PLA-NEW", "material_name": "PLA"},
            "update_spool_ids": [seed.uncosted],
        }
        product = _row(
            conn,
            "SELECT type_id, sku, product_url, pack_size FROM filament_supplier_products"
            " WHERE id = %s",
            (seed.red_product,),
        )
        assert product == {
            "type_id": seed.red,
            "sku": "RED-1",
            "product_url": "https://shop.example/red",
            "pack_size": 2,
        }
        point = _row(
            conn,
            "SELECT product_id, invoice_line_id FROM filament_price_points WHERE id = %s",
            (seed.invoice_point,),
        )
        assert point == {"product_id": seed.red_product, "invoice_line_id": seed.confirmed_line}
        shopping = _row(
            conn,
            "SELECT type_id, quantity_spools FROM filament_shopping_items WHERE id = %s",
            (seed.shopping,),
        )
        assert shopping == {"type_id": seed.red, "quantity_spools": 2}
        # The supplier, invoice and shopping views take an old pod's writes.
        made = _one(conn, "INSERT INTO filament_suppliers (name) VALUES ('Other') RETURNING id")
        assert _one(conn, "SELECT name FROM suppliers WHERE id = %s", (made,)) == "Other"
        conn.execute(
            "UPDATE filament_shopping_items SET quantity_spools = 3 WHERE id = %s", (seed.shopping,)
        )
        assert _one(
            conn, "SELECT quantity_packs FROM shopping_items WHERE id = %s", (seed.shopping,)
        ) == (3)
        # The line, product and price point views are read only.
        with pytest.raises(psycopg.errors.ObjectNotInPrerequisiteState):
            conn.execute("DELETE FROM filament_invoice_lines WHERE id = %s", (seed.draft_line,))
        with pytest.raises(psycopg.errors.ObjectNotInPrerequisiteState):
            conn.execute(
                "DELETE FROM filament_supplier_products WHERE id = %s", (seed.red_product,)
            )
        with pytest.raises(psycopg.errors.ObjectNotInPrerequisiteState):
            conn.execute("DELETE FROM filament_price_points WHERE id = %s", (seed.manual_point,))
        shopping_item = _row(
            conn,
            "SELECT item_id, quantity_packs, offer_id FROM shopping_items WHERE id = %s",
            (seed.shopping,),
        )
        assert shopping_item == {"item_id": seed.red, "quantity_packs": 3, "offer_id": None}


def test_the_migration_never_stops(pg_conninfo: str) -> None:
    """A type with no brand, a spool with no type, a product of an archived type (in the
    seed), and two types whose display names are the same."""
    with psycopg.connect(pg_conninfo, row_factory=dict_row, autocommit=True) as conn:
        _before(conn)
        seed = _seed(conn)
        pla: UUID = _one(conn, "SELECT id FROM filament_materials WHERE name = 'PLA'")
        twin: UUID = _one(
            conn,
            "INSERT INTO filament_spool_types (code, material_id, rgba, label_weight_g)"
            " VALUES ('PLA-RED Red', %s, '#FF0000FF', 1000) RETURNING id",
            (pla,),
        )
        long_sku: UUID = _one(
            conn,
            "INSERT INTO filament_supplier_products (supplier_id, type_id, sku)"
            " VALUES (%s, %s, %s) RETURNING id",
            (seed.supplier, twin, "X" * 150),
        )
        _apply(conn)
        number = _one(conn, "SELECT number FROM filament_spool_types WHERE id = %s", (twin,))
        assert _one(conn, "SELECT name FROM items WHERE id = %s", (twin,)) == (
            f"PLA-RED Red (T-{number})"
        )
        assert _report(conn, "item_names_changed")["count"] == 1
        assert _one(conn, "SELECT sku FROM supplier_offers WHERE id = %s", (long_sku,)) == "X" * 100
        assert _report(conn, "skus_changed")["count"] == 1
        assert (
            _one(conn, "SELECT unit_id FROM filament_spools WHERE id = %s", (seed.untyped,)) is None
        )
        untyped = _report(conn, "spools_with_no_type")
        assert untyped["detail"] == [{"spool": str(seed.untyped)}]
