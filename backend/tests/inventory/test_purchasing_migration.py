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

from scadbuddy.entities.required import completeness_of_kind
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


def test_two_long_skus_that_cut_alike_both_become_offers(pg_conninfo: str) -> None:
    """Two unarchived products of one supplier and type whose SKUs have the same first 100
    characters: the first by id keeps the cut SKU, and the other gets ` (P-<id start>)`
    inside the 100 characters. `skus_changed` names both."""
    with psycopg.connect(pg_conninfo, row_factory=dict_row, autocommit=True) as conn:
        _before(conn)
        seed = _seed(conn)
        skus = ["A" * 100 + "1", "a" * 100 + "2"]
        ids = [
            _one(
                conn,
                "INSERT INTO filament_supplier_products (supplier_id, type_id, sku)"
                " VALUES (%s, %s, %s) RETURNING id",
                (seed.supplier, seed.red, sku),
            )
            for sku in skus
        ]
        _apply(conn)
        new_skus = {
            r["id"]: r["sku"]
            for r in conn.execute(
                "SELECT id, sku FROM supplier_offers WHERE id = ANY(%s)", (ids,)
            ).fetchall()
        }
        first, second = sorted(ids)
        old = dict(zip(ids, skus, strict=True))
        assert new_skus[first] == old[first][:100]
        assert new_skus[second] == old[second][:87] + f" (P-{str(second)[:8]})"
        assert len(new_skus[second]) == 100
        changed = _report(conn, "skus_changed")
        assert changed["count"] == 2
        assert changed["detail"] == [
            {"offer": str(i), "sku": old[i], "new_sku": new_skus[i]} for i in (first, second)
        ]


# R-K3-11: after the migration, triggers keep every spool type an item and every typed spool
# a unit, in the writer's own transaction, by the back-fill's rules.


def _unit(conn: Conn, spool: UUID) -> dict[str, Any] | None:
    row: dict[str, Any] | None = conn.execute(
        "SELECT u.id, u.item_id, u.cost_minor, u.cost_unknown, u.origin, u.invoice_line_id,"
        " u.status, u.retired_at, u.received_at, s.created_at AS spool_created_at"
        " FROM filament_spools s JOIN stock_units u ON u.id = s.unit_id WHERE s.id = %s",
        (spool,),
    ).fetchone()
    return row


def _moves(conn: Conn, unit: UUID) -> list[dict[str, Any]]:
    return conn.execute(
        "SELECT kind, qty, item_id, unit_cost_minor, amount_minor, cost_unknown FROM stock_moves"
        " WHERE unit_id = %s ORDER BY at, id",
        (unit,),
    ).fetchall()


def test_a_new_type_gets_its_item(pg_conninfo: str) -> None:
    conn, _ = _migrated(pg_conninfo)
    with conn:
        pla: UUID = _one(conn, "SELECT id FROM filament_materials WHERE name = 'PLA'")
        brand: UUID = _one(conn, "SELECT id FROM filament_brands WHERE name = 'K3 Brand'")
        green = _row(
            conn,
            "INSERT INTO filament_spool_types (code, brand_id, material_id, colour_name, rgba,"
            " label_weight_g) VALUES ('PLA-GRN', %s, %s, 'Green', '#00FF00FF', 1000)"
            " RETURNING id, number, item_id",
            (brand, pla),
        )
        assert green["item_id"] == green["id"]
        item = _row(
            conn,
            "SELECT kind_id, name, manufacturer, number, archived_at FROM items WHERE id = %s",
            (green["id"],),
        )
        assert item == {
            "kind_id": "filament",
            "name": "PLA-GRN Green",
            "manufacturer": "K3 Brand",
            "number": green["number"],
            "archived_at": None,
        }
        # A name an unarchived filament item has takes the type's code, as the back-fill does.
        twin = _row(
            conn,
            "INSERT INTO filament_spool_types (code, material_id, rgba, label_weight_g)"
            " VALUES ('PLA-GRN Green', %s, '#00FF00FF', 1000) RETURNING id, number",
            (pla,),
        )
        assert _one(conn, "SELECT name FROM items WHERE id = %s", (twin["id"],)) == (
            f"PLA-GRN Green (T-{twin['number']})"
        )
        assert (
            _one(
                conn,
                "SELECT is_nullable FROM information_schema.columns"
                " WHERE table_name = 'filament_spool_types' AND column_name = 'item_id'",
            )
            == "NO"
        )


def _properties(conn: Conn, item: UUID) -> dict[str, Any]:
    return {
        r["key"]: r["value"]
        for r in conn.execute(
            "SELECT p.key, p.value FROM entity_properties p JOIN entities e ON e.id = p.entity_id"
            " WHERE e.kind = 'item' AND e.ref = %s",
            (str(item),),
        ).fetchall()
    }


def test_a_filament_item_is_complete(pg_conninfo: str) -> None:
    """The special type `filament_spool` needs `rgba` and `diameter_mm` (R-K3-12): the
    back-fill and the type triggers write them from the spool type."""
    conn, seed = _migrated(pg_conninfo)
    with conn:
        assert _properties(conn, seed.red) == {"rgba": "#FF0000FF", "diameter_mm": 1.75}
        pla: UUID = _one(conn, "SELECT id FROM filament_materials WHERE name = 'PLA'")
        made: UUID = _one(
            conn,
            "INSERT INTO filament_spool_types (code, material_id, rgba, diameter_mm,"
            " label_weight_g) VALUES ('PETG-W', %s, '#FFFFFFFF', 2.85, 1000) RETURNING id",
            (pla,),
        )
        assert _properties(conn, made) == {"rgba": "#FFFFFFFF", "diameter_mm": 2.85}
        conn.execute(
            "UPDATE filament_spool_types SET rgba = '#112233FF', diameter_mm = 1.75 WHERE id = %s",
            (made,),
        )
        assert _properties(conn, made) == {"rgba": "#112233FF", "diameter_mm": 1.75}
        found = completeness_of_kind(conn, "item", [str(seed.red), str(made)])
        assert [found[str(i)].missing for i in (seed.red, made)] == [(), ()]
        assert [found[str(i)].invalid for i in (seed.red, made)] == [(), ()]


def test_a_type_with_its_item_gets_no_second_item(pg_conninfo: str) -> None:
    """Go's `filament.receive` makes a proposed type's item first, with the type's id."""
    conn, _ = _migrated(pg_conninfo)
    with conn:
        pla: UUID = _one(conn, "SELECT id FROM filament_materials WHERE name = 'PLA'")
        made = uuid4()
        conn.execute(
            "INSERT INTO items (id, kind_id, name) VALUES (%s, 'filament', 'Go made')", (made,)
        )
        before = _one(conn, "SELECT count(*) FROM items")
        conn.execute(
            "INSERT INTO filament_spool_types (id, item_id, code, material_id, rgba,"
            " label_weight_g) VALUES (%s, %s, 'PLA-GO', %s, '#00FF00FF', 1000)",
            (made, made, pla),
        )
        assert _one(conn, "SELECT count(*) FROM items") == before
        assert _one(conn, "SELECT name FROM items WHERE id = %s", (made,)) == "Go made"


def test_a_type_edit_updates_its_item(pg_conninfo: str) -> None:
    conn, seed = _migrated(pg_conninfo)
    with conn:
        other: UUID = _one(conn, "INSERT INTO filament_brands (name) VALUES ('Other') RETURNING id")
        conn.execute(
            "UPDATE filament_spool_types SET code = 'PLA-CRIMSON', colour_name = 'Crimson',"
            " brand_id = %s WHERE id = %s",
            (other, seed.red),
        )
        assert _row(conn, "SELECT name, manufacturer FROM items WHERE id = %s", (seed.red,)) == {
            "name": "PLA-CRIMSON Crimson",
            "manufacturer": "Other",
        }
        conn.execute(
            "UPDATE filament_spool_types SET archived_at = now() WHERE id = %s", (seed.red,)
        )
        assert _one(conn, "SELECT archived_at FROM items WHERE id = %s", (seed.red,)) is not None
        conn.execute(
            "UPDATE filament_spool_types SET archived_at = NULL, brand_id = NULL WHERE id = %s",
            (seed.red,),
        )
        assert _row(
            conn, "SELECT archived_at, manufacturer FROM items WHERE id = %s", (seed.red,)
        ) == {"archived_at": None, "manufacturer": ""}


def test_a_new_typed_spool_gets_its_unit(pg_conninfo: str) -> None:
    conn, seed = _migrated(pg_conninfo)
    with conn:
        spool: UUID = _one(
            conn,
            "INSERT INTO filament_spools (type_id, cost_per_kg, label_weight_g)"
            " VALUES (%s, 30, 500) RETURNING id",
            (seed.red,),
        )
        unit = _unit(conn, spool)
        assert unit is not None
        # 30 a kg for the spool's own 500 g, in cents.
        assert unit["item_id"] == seed.red
        assert unit["cost_minor"] == Decimal("1500")
        assert not unit["cost_unknown"]
        assert unit["origin"] == "opening"
        assert unit["status"] == "in_stock"
        assert unit["received_at"] == unit["spool_created_at"]
        assert _moves(conn, unit["id"]) == [
            {
                "kind": "receive",
                "qty": Decimal("1"),
                "item_id": seed.red,
                "unit_cost_minor": Decimal("1500"),
                "amount_minor": Decimal("1500"),
                "cost_unknown": False,
            }
        ]
        invoiced: UUID = _one(
            conn,
            "INSERT INTO filament_spools (type_id, invoice_line_id, archived_at)"
            " VALUES (%s, %s, now()) RETURNING id",
            (seed.red, seed.confirmed_line),
        )
        unit = _unit(conn, invoiced)
        assert unit is not None
        assert unit["origin"] == "invoice_line"
        assert unit["invoice_line_id"] == seed.confirmed_line
        assert unit["cost_unknown"]
        assert unit["status"] == "retired"
        assert unit["retired_at"] is not None


def test_a_spool_with_its_unit_gets_no_second_unit(pg_conninfo: str) -> None:
    """Go's `filament.receive` makes the unit first, then the spool that names it."""
    conn, seed = _migrated(pg_conninfo)
    with conn:
        unit: UUID = _one(
            conn,
            "INSERT INTO stock_units (item_id, cost_minor, origin, created_by)"
            " VALUES (%s, 500, 'invoice_line', '{\"kind\": \"provider\"}') RETURNING id",
            (seed.red,),
        )
        before = _one(conn, "SELECT count(*) FROM stock_units")
        spool: UUID = _one(
            conn,
            "INSERT INTO filament_spools (type_id, unit_id) VALUES (%s, %s) RETURNING id",
            (seed.red, unit),
        )
        assert _one(conn, "SELECT unit_id FROM filament_spools WHERE id = %s", (spool,)) == unit
        assert _one(conn, "SELECT count(*) FROM stock_units") == before
        assert _one(conn, "SELECT count(*) FROM stock_moves WHERE unit_id = %s", (unit,)) == 0


def test_typing_a_spool_gives_it_a_unit(pg_conninfo: str) -> None:
    conn, seed = _migrated(pg_conninfo)
    with conn:
        conn.execute(
            "UPDATE filament_spools SET type_id = %s WHERE id = %s", (seed.red, seed.untyped)
        )
        unit = _unit(conn, seed.untyped)
        assert unit is not None
        # The spool's own 10 a kg for its 1000 g.
        assert unit["item_id"] == seed.red
        assert unit["cost_minor"] == Decimal("1000")
        assert [m["kind"] for m in _moves(conn, unit["id"])] == ["receive"]


def test_a_type_change_moves_the_unit(pg_conninfo: str) -> None:
    conn, seed = _migrated(pg_conninfo)
    with conn:
        before = _unit(conn, seed.costed)
        assert before is not None
        conn.execute(
            "UPDATE filament_spools SET type_id = %s WHERE id = %s",
            (seed.blue_archived, seed.costed),
        )
        after = _unit(conn, seed.costed)
        assert after is not None
        assert after["id"] == before["id"]
        assert after["item_id"] == seed.blue_archived
        assert after["cost_minor"] == before["cost_minor"]
        assert [m["item_id"] for m in _moves(conn, after["id"])] == [seed.blue_archived]
        assert _one(conn, "SELECT count(*) FROM stock_units") == 3


def test_an_untyped_spool_has_no_unit(pg_conninfo: str) -> None:
    conn, seed = _migrated(pg_conninfo)
    with conn:
        pla: UUID = _one(conn, "SELECT id FROM filament_materials WHERE name = 'PLA'")
        spool: UUID = _one(
            conn,
            "INSERT INTO filament_spools (material_id, rgba) VALUES (%s, '#FFFFFFFF') RETURNING id",
            (pla,),
        )
        assert _one(conn, "SELECT unit_id FROM filament_spools WHERE id = %s", (spool,)) is None
        unit = _one(conn, "SELECT unit_id FROM filament_spools WHERE id = %s", (seed.uncosted,))
        # A typed spool always has its unit.
        with pytest.raises(psycopg.errors.CheckViolation):
            conn.execute(
                "UPDATE filament_spools SET unit_id = NULL WHERE id = %s", (seed.uncosted,)
            )
        # A spool whose unit holds only its receive move loses the unit with its type.
        conn.execute(
            "UPDATE filament_spools SET type_id = NULL, material_id = %s WHERE id = %s",
            (pla, seed.uncosted),
        )
        assert (
            _one(conn, "SELECT unit_id FROM filament_spools WHERE id = %s", (seed.uncosted,))
            is None
        )
        assert _one(conn, "SELECT count(*) FROM stock_units WHERE id = %s", (unit,)) == 0
        assert _one(conn, "SELECT count(*) FROM stock_moves WHERE unit_id = %s", (unit,)) == 0
        assert (
            _one(conn, "SELECT adopt_ids FROM invoice_lines WHERE id = %s", (seed.draft_line,))
            == []
        )
        # A unit bought on an invoice line keeps its type.
        with pytest.raises(psycopg.Error, match="invoice line") as locked:
            conn.execute(
                "UPDATE filament_spools SET type_id = NULL, material_id = %s WHERE id = %s",
                (pla, seed.costed),
            )
        assert locked.value.sqlstate == "SB409"
        # A deleted spool takes its unit with it.
        archived_unit = _one(
            conn, "SELECT unit_id FROM filament_spools WHERE id = %s", (seed.archived_spool,)
        )
        conn.execute("DELETE FROM filament_spools WHERE id = %s", (seed.archived_spool,))
        assert _one(conn, "SELECT count(*) FROM stock_units WHERE id = %s", (archived_unit,)) == 0


def test_archiving_a_spool_retires_its_unit(pg_conninfo: str) -> None:
    conn, seed = _migrated(pg_conninfo)
    with conn:
        conn.execute(
            "UPDATE filament_spools SET archived_at = '2026-11-20T08:00:00Z' WHERE id = %s",
            (seed.uncosted,),
        )
        unit = _unit(conn, seed.uncosted)
        assert unit is not None
        assert unit["status"] == "retired"
        assert unit["retired_at"].isoformat() == "2026-11-20T08:00:00+00:00"


def test_restoring_a_spool_puts_its_unit_in_stock(pg_conninfo: str) -> None:
    conn, seed = _migrated(pg_conninfo)
    with conn:
        conn.execute(
            "UPDATE filament_spools SET archived_at = NULL WHERE id = %s", (seed.archived_spool,)
        )
        unit = _unit(conn, seed.archived_spool)
        assert unit is not None
        assert unit["status"] == "in_stock"
        assert unit["retired_at"] is None


def test_restoring_a_spool_keeps_a_sold_unit_sold(pg_conninfo: str) -> None:
    """A restore puts back in stock only a unit the archive retired; a unit Go wrote as
    `sold` (or `scrapped`) keeps its status."""
    conn, seed = _migrated(pg_conninfo)
    with conn:
        unit_id = _one(
            conn, "SELECT unit_id FROM filament_spools WHERE id = %s", (seed.archived_spool,)
        )
        conn.execute("UPDATE stock_units SET status = 'sold' WHERE id = %s", (unit_id,))
        conn.execute(
            "UPDATE filament_spools SET archived_at = NULL WHERE id = %s", (seed.archived_spool,)
        )
        unit = _unit(conn, seed.archived_spool)
        assert unit is not None
        assert unit["status"] == "sold"
        assert unit["retired_at"] is not None


def test_costing_an_uncosted_spool_costs_its_unit(pg_conninfo: str) -> None:
    """A unit with no invoice line whose cost is unknown, or came from the label weight
    rule, follows the spool's `cost_per_kg` and `label_weight_g`, and so does its receive
    move (R-K3-11 amended, #9006)."""
    conn, seed = _migrated(pg_conninfo)
    with conn:
        conn.execute("UPDATE filament_spools SET cost_per_kg = 25 WHERE id = %s", (seed.uncosted,))
        unit = _unit(conn, seed.uncosted)
        assert unit is not None
        # 25 a kg for the type's 1000 g, in cents.
        assert (unit["cost_minor"], unit["cost_unknown"]) == (Decimal("2500"), False)
        assert [
            (m["unit_cost_minor"], m["amount_minor"], m["cost_unknown"])
            for m in _moves(conn, unit["id"])
        ] == [(Decimal("2500"), Decimal("2500"), False)]
        conn.execute(
            "UPDATE filament_spools SET label_weight_g = 500 WHERE id = %s", (seed.uncosted,)
        )
        unit = _unit(conn, seed.uncosted)
        assert unit is not None
        assert unit["cost_minor"] == Decimal("1250")
        assert [m["amount_minor"] for m in _moves(conn, unit["id"])] == [Decimal("1250")]
        # A cost that another writer set is not the rule's, so the spool's edit keeps it.
        conn.execute("UPDATE stock_units SET cost_minor = 999 WHERE id = %s", (unit["id"],))
        conn.execute("UPDATE filament_spools SET cost_per_kg = 40 WHERE id = %s", (seed.uncosted,))
        unit = _unit(conn, seed.uncosted)
        assert unit is not None
        assert unit["cost_minor"] == Decimal("999")


def test_a_bought_units_cost_never_changes(pg_conninfo: str) -> None:
    conn, seed = _migrated(pg_conninfo)
    with conn:
        conn.execute(
            "UPDATE filament_spools SET cost_per_kg = 30, label_weight_g = 500 WHERE id = %s",
            (seed.costed,),
        )
        unit = _unit(conn, seed.costed)
        assert unit is not None
        assert (unit["cost_minor"], unit["cost_unknown"]) == (Decimal("2000"), False)
        assert [(m["unit_cost_minor"], m["amount_minor"]) for m in _moves(conn, unit["id"])] == [
            (Decimal("2000"), Decimal("2000"))
        ]


def test_a_brand_rename_renames_the_manufacturer(pg_conninfo: str) -> None:
    conn, seed = _migrated(pg_conninfo)
    with conn:
        conn.execute("UPDATE filament_brands SET name = 'K3 Renamed' WHERE name = 'K3 Brand'")
        assert _one(conn, "SELECT manufacturer FROM items WHERE id = %s", (seed.red,)) == (
            "K3 Renamed"
        )
        blue = _one(conn, "SELECT manufacturer FROM items WHERE id = %s", (seed.blue_archived,))
        assert blue == ""


def test_a_type_with_another_item_id_is_no_clash(pg_conninfo: str) -> None:
    """A writer may give a type an item of another id (Go's `filament.receive`): the
    type's own item is never its name's clash."""
    conn, _ = _migrated(pg_conninfo)
    with conn:
        pla: UUID = _one(conn, "SELECT id FROM filament_materials WHERE name = 'PLA'")
        item = uuid4()
        conn.execute(
            "INSERT INTO items (id, kind_id, name) VALUES (%s, 'filament', 'PLA-GO Go')", (item,)
        )
        made: UUID = _one(
            conn,
            "INSERT INTO filament_spool_types (item_id, code, colour_name, material_id, rgba,"
            " label_weight_g) VALUES (%s, 'PLA-GO', 'Go', %s, '#00FF00FF', 1000) RETURNING id",
            (item, pla),
        )
        assert made != item
        conn.execute("UPDATE filament_spool_types SET rgba = '#00FF11FF' WHERE id = %s", (made,))
        assert _one(conn, "SELECT name FROM items WHERE id = %s", (item,)) == "PLA-GO Go"


def test_a_type_change_recosts_a_label_costed_unit(pg_conninfo: str) -> None:
    conn, seed = _migrated(pg_conninfo)
    with conn:
        spool: UUID = _one(
            conn,
            "INSERT INTO filament_spools (type_id, cost_per_kg) VALUES (%s, 20) RETURNING id",
            (seed.red,),
        )
        unit = _unit(conn, spool)
        assert unit is not None
        assert unit["cost_minor"] == Decimal("2000")
        conn.execute(
            "UPDATE filament_spools SET type_id = %s WHERE id = %s", (seed.blue_archived, spool)
        )
        after = _unit(conn, spool)
        assert after is not None
        # 20 a kg for the new type's 750 g.
        assert (after["id"], after["item_id"], after["cost_minor"]) == (
            unit["id"],
            seed.blue_archived,
            Decimal("1500"),
        )
        assert [(m["item_id"], m["amount_minor"]) for m in _moves(conn, after["id"])] == [
            (seed.blue_archived, Decimal("1500"))
        ]


def test_the_old_shopping_view_names_only_spool_types(pg_conninfo: str) -> None:
    """An old pod reads `type_id` as a spool type's id: a row for an item of another kind
    is not in the view, and a free text row still is."""
    conn, seed = _migrated(pg_conninfo)
    with conn:
        nozzle = uuid4()
        conn.execute(
            "INSERT INTO items (id, kind_id, name) VALUES (%s, 'nozzle', 'Nozzle 0.4')", (nozzle,)
        )
        other: UUID = _one(
            conn,
            "INSERT INTO shopping_items (item_id, material) VALUES (%s, '') RETURNING id",
            (nozzle,),
        )
        free: UUID = _one(
            conn, "INSERT INTO shopping_items (material) VALUES ('PETG') RETURNING id"
        )
        rows = {
            r["id"]: r["type_id"]
            for r in conn.execute("SELECT id, type_id FROM filament_shopping_items").fetchall()
        }
        assert rows == {seed.shopping: seed.red, free: None}
        assert other not in rows
        # An old pod's add still writes through the view.
        added: UUID = _one(
            conn,
            "INSERT INTO filament_shopping_items (type_id, material) VALUES (%s, 'PLA')"
            " RETURNING id",
            (seed.red,),
        )
        assert _one(conn, "SELECT item_id FROM shopping_items WHERE id = %s", (added,)) == seed.red
        # An old pod's clear leaves the other kinds' rows.
        conn.execute("DELETE FROM filament_shopping_items")
        assert _one(conn, "SELECT count(*) FROM shopping_items") == 1
