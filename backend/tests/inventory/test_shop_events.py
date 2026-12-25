"""The shop's events (#11615): an order's history, purchasing and stock, from the rows that
each writer writes."""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

import pytest

import scadbuddy
from scadbuddy.core.events import decode_event
from scadbuddy.flow_triggers.events import trigger_event
from scadbuddy.inventory.event_kinds import MOVE_KINDS, UNIT_STATUSES
from scadbuddy.orders.event_kinds import ORDER_HISTORY_STARTS
from tests.conftest import PgPool

pg = pytest.mark.requires_postgres

#: Made with an f-string: `message.<status>`, `payment_request.<kind>`.
BUILT = {"message.sent", "message.failed"}


def test_the_history_lines_a_flow_starts_on_are_ones_orders_write() -> None:
    source = "\n".join(
        path.read_text()
        for path in (Path(scadbuddy.__file__).parent / "orders").rglob("*.py")
        if path.name != "event_kinds.py"
    )
    written = set(re.findall(r'"([a-z_]+\.[a-z_]+)"', source))
    assert sorted(ORDER_HISTORY_STARTS - written - BUILT) == []


def test_core_still_writes_the_history_lines_a_flow_starts_on() -> None:
    """The Go core writes some of them, under the same names."""
    core = Path(__file__).parents[3] / "tools" / "go" / "core"
    written: set[str] = set()
    for path in core.rglob("*.go"):
        if not path.name.endswith("_test.go"):
            for insert in path.read_text().split("INSERT INTO order_events")[1:]:
                written.update(re.findall(r"'([a-z_]+\.[a-z_]+)'", insert[:300]))
    assert "cost.added" in written & ORDER_HISTORY_STARTS


def _run(pool: PgPool, *statements: str) -> list[dict[str, Any]]:
    """The events that the statements, one transaction, raise."""
    with pool.connection() as conn:
        conn.execute("SELECT scadbuddy_relay_events(1000)")
        row = conn.execute("SELECT coalesce(max(seq), 0) AS n FROM events").fetchone()
        assert row is not None
        with conn.transaction():
            for statement in statements:
                conn.execute(statement.encode())
        conn.execute("SELECT scadbuddy_relay_events(1000)")
        rows = conn.execute(
            "SELECT payload FROM events WHERE seq > %s ORDER BY seq", (row["n"],)
        ).fetchall()
    return [r["payload"] for r in rows]


def _facts(payload: dict[str, Any]) -> dict[str, Any] | None:
    found = trigger_event(decode_event(json.dumps(payload)))
    return None if found is None else found.facts


@pg
def test_the_move_kinds_and_statuses_are_the_ones_scadbuddy_makes(pg_pool: PgPool) -> None:
    with pg_pool.connection() as conn:
        kinds = conn.execute("SELECT id FROM stock_move_kinds WHERE builtin").fetchall()
        statuses = conn.execute("SELECT id FROM stock_unit_statuses WHERE builtin").fetchall()
    assert {row["id"] for row in kinds} == MOVE_KINDS
    assert {row["id"] for row in statuses} == UNIT_STATUSES


CUSTOMER = "INSERT INTO customers (id, display_name) VALUES ('c1', 'Ada')"
ORDER = (
    "INSERT INTO orders (id, number, status, currency, source, created_by, customer_id,"
    " submitted_at)"
    " SELECT '{0}', CASE WHEN {2} IS NOT NULL THEN '{0}' END, 'draft', 'USD', '{1}', '{{}}', {2},"
    " CASE WHEN {2} IS NOT NULL THEN now() END"
)
LINE = (
    "INSERT INTO order_events (order_id, by, kind, detail) VALUES ('{}', '{{}}', '{}',"
    ' \'{{"item_id": "i1", "amount_minor": 1250}}\')'
)


@pg
def test_a_line_of_an_orders_history_is_an_event(pg_pool: PgPool) -> None:
    _customer_event, event = _run(
        pg_pool,
        CUSTOMER,
        ORDER.format("o1", "back_office", "'c1'"),
        LINE.format("o1", "payment.added"),
    )
    facts = _facts(event)
    assert facts is not None
    assert (facts["order_id"], facts["event_kind"], facts["item_id"]) == (
        "o1",
        "payment.added",
        "i1",
    )
    assert "1250" not in json.dumps(event)
    (edit,) = _run(pg_pool, LINE.format("o1", "attachment.caption"))
    assert _facts(edit) is None, "an edit is on the bus, but no flow starts on it"


@pg
def test_a_visitors_cart_starts_no_flow_until_it_is_submitted(pg_pool: PgPool) -> None:
    (cart,) = _run(
        pg_pool, ORDER.format("o1", "storefront", "NULL"), LINE.format("o1", "item.added")
    )
    assert cart["visitor"] is True
    assert _facts(cart) is None
    submitted = _run(
        pg_pool,
        CUSTOMER,
        LINE.format("o1", "order.submitted"),
        "UPDATE orders SET submitted_at = now(), number = 'o1', customer_id = 'c1'",
    )
    assert [e["kind"] for e in submitted] == ["customer.changed", "order.event"]
    assert _facts(submitted[1]) is not None


SUPPLIER = "INSERT INTO suppliers (id, name) VALUES ('00000000-0000-4000-8000-000000000001', 'S')"
INVOICE = (
    "INSERT INTO invoices (id, supplier_id, currency, status, invoice_date, subtotal, total) VALUES"
    " ('00000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-000000000001', 'USD',"
    " 'draft', '2026-12-24', 1, 1)"
)


@pg
def test_an_invoice_says_confirmed_once(pg_pool: PgPool) -> None:
    supplier, made = _run(pg_pool, SUPPLIER, INVOICE)
    assert (supplier["kind"], supplier["action"]) == ("supplier.changed", "created")
    assert (made["kind"], made["status"]) == ("invoice.changed", "draft")
    (confirmed,) = _run(pg_pool, "UPDATE invoices SET status = 'confirmed', confirmed_at = now()")
    (noted,) = _run(pg_pool, "UPDATE invoices SET note = 'paid by card'")
    assert (confirmed["status"], noted["status"]) == ("confirmed", None)
    assert _run(pg_pool, "UPDATE suppliers SET bb_seen_at = now()") == [], "a sync is no news"


ITEM = (
    "INSERT INTO items (id, kind_id, name)"
    " VALUES ('00000000-0000-4000-8000-000000000003', 'consumable', 'Glue')"
)
LOT = (
    "INSERT INTO stock_lots (id, item_id, received_qty, on_hand, unit_cost_minor, origin,"
    " created_by) VALUES ('00000000-0000-4000-8000-000000000004',"
    " '00000000-0000-4000-8000-000000000003', 5, 5, 10, 'adjustment', '{}')"
)
MOVE = (
    "INSERT INTO stock_moves (item_id, lot_id, kind, qty, unit_cost_minor, amount_minor, actor)"
    " SELECT item_id, id, 'use', -1, 10, -10, '{}' FROM stock_lots"
)


@pg
def test_a_stock_move_is_told_when_it_is_recorded(pg_pool: PgPool) -> None:
    _run(pg_pool, ITEM, LOT)
    (move,) = _run(pg_pool, MOVE)
    facts = _facts(move)
    assert facts is not None
    assert (facts["move_kind"], facts["action"]) == ("use", "created")
    assert str(facts["item_id"]).endswith("0003")
    assert _run(pg_pool, "UPDATE stock_moves SET reason = 'x'") == [], "a correction is no move"


@pg
def test_a_shopping_item_says_purchased_once(pg_pool: PgPool) -> None:
    (added,) = _run(pg_pool, "INSERT INTO shopping_items (material) VALUES ('PLA')")
    (bought,) = _run(pg_pool, "UPDATE shopping_items SET status = 'purchased'")
    (noted,) = _run(pg_pool, "UPDATE shopping_items SET note = 'x'")
    assert [e["status"] for e in (added, bought, noted)] == ["pending", "purchased", None]


S1 = "00000000-0000-4000-8000-000000000001"
OFFER = (
    "INSERT INTO supplier_offers (id, supplier_id, item_id, sku) VALUES"
    f" ('00000000-0000-4000-8000-000000000005', '{S1}',"
    " '00000000-0000-4000-8000-000000000003', 'G1')"
)
PRICE = (
    "INSERT INTO offer_price_points (offer_id, price, currency, on_date, source)"
    " VALUES ('00000000-0000-4000-8000-000000000005', 9.87, 'USD', '2026-12-24', 'manual')"
)
INVOICE_LINE = (
    "INSERT INTO invoice_lines (invoice_id, position, description, quantity, unit_price,"
    " line_subtotal, line_tax, line_total, allocated_cost)"
    " VALUES ('00000000-0000-4000-8000-000000000002', 0, 'Glue', 1, 1, 1, 0, 1, 1)"
)


def _narrowed(payload: dict[str, Any]) -> dict[str, str]:
    """What a trigger on the event may be narrowed to (`TriggerStore.event_triggers`)."""
    found = trigger_event(decode_event(json.dumps(payload)))
    assert found is not None
    return found.subjects


@pg
def test_a_part_alone_names_its_owners_supplier(pg_pool: PgPool) -> None:
    """So a trigger narrowed to the supplier fires on a new price or a new invoice line."""
    _run(pg_pool, SUPPLIER, ITEM, INVOICE, OFFER)
    (price,) = _run(pg_pool, PRICE)
    assert price["changed"] == ["prices"]
    assert _narrowed(price) == {"supplier": S1, "item": "00000000-0000-4000-8000-000000000003"}
    assert "9.87" not in json.dumps(price)
    (line,) = _run(pg_pool, INVOICE_LINE)
    assert line["changed"] == ["lines"]
    assert _narrowed(line)["supplier"] == S1


@pg
def test_an_offer_and_its_price_are_one_event(pg_pool: PgPool) -> None:
    _run(pg_pool, SUPPLIER, ITEM)
    (made,) = _run(pg_pool, OFFER, PRICE)
    assert (made["action"], made["changed"], made["supplier_id"]) == ("created", [], S1)
    (edited,) = _run(pg_pool, "UPDATE supplier_offers SET note = 'x'", PRICE.replace("24'", "25'"))
    assert (edited["action"], edited["changed"]) == ("updated", ["note", "prices"])


@pg
def test_a_receiving_scan_names_the_invoices_supplier_and_not_each_read(pg_pool: PgPool) -> None:
    device = (
        "INSERT INTO devices (owner, name, model, app_version, capabilities)"
        " VALUES ('x', 'x', 'x', '1', '{}')"
    )
    _run(pg_pool, SUPPLIER, INVOICE, device)
    (scan,) = _run(
        pg_pool,
        "INSERT INTO receive_scans (invoice_id, mode, device_id, started_by, caller_kind)"
        " SELECT i.id, 'draft', d.id, 'x', 'person' FROM invoices i, devices d",
    )
    assert (scan["changed"], _narrowed(scan)["supplier"]) == (["receiving"], S1)
    assert _run(pg_pool, "UPDATE receive_scans SET repeats = repeats + 1") == []


@pg
def test_a_deleted_offers_prices_leave_one_event(pg_pool: PgPool) -> None:
    _run(pg_pool, SUPPLIER, ITEM, OFFER, PRICE)
    (gone,) = _run(pg_pool, "DELETE FROM offer_price_points", "DELETE FROM supplier_offers")
    assert (gone["action"], gone["supplier_id"]) == ("deleted", S1)


@pg
def test_an_ended_relation_says_so(pg_pool: PgPool) -> None:
    _run(
        pg_pool,
        "INSERT INTO entities (kind, ref) VALUES ('item', 'a'), ('item', 'b')",
        "INSERT INTO relations (type_id, from_entity, to_entity, created_by)"
        " SELECT (SELECT min(id) FROM relation_types), a.id, b.id, '{}' FROM entities a, entities b"
        " WHERE a.ref = 'a' AND b.ref = 'b'",
    )
    ended, changed = _run(pg_pool, "UPDATE relations SET ended_at = now()")
    assert (changed["kind"], changed["changed"]) == ("relation.changed", ["ended_at"])
    assert (ended["kind"], ended["relation_id"]) == ("relation.ended", changed["relation_id"])
    again = _run(pg_pool, "UPDATE relations SET attrs = '{\"x\": 1}'")
    assert [e["kind"] for e in again] == ["relation.changed"]
