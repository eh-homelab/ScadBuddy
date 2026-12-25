"""`scadbuddy_row_event` (#11613): a row's change leaves an event in the writer's transaction,
and the relay moves it to the log."""

from __future__ import annotations

import json
from typing import Any

import pytest

from scadbuddy.core.events import OpaqueEvent, decode_event
from scadbuddy.core.pg_events import hold_event_log
from scadbuddy.flow_triggers.events import trigger_event
from tests.conftest import PgPool

pytestmark = pytest.mark.requires_postgres


def _seq(pool: PgPool) -> int:
    with pool.connection() as conn:
        conn.execute("SELECT scadbuddy_relay_events(1000)")
        row = conn.execute("SELECT coalesce(max(seq), 0) AS n FROM events").fetchone()
    assert row is not None
    return int(row["n"])


def _after(pool: PgPool, seq: int) -> list[dict[str, Any]]:
    with pool.connection() as conn:
        conn.execute("SELECT scadbuddy_relay_events(1000)")
        rows = conn.execute(
            "SELECT payload FROM events WHERE seq > %s ORDER BY seq", (seq,)
        ).fetchall()
    return [r["payload"] for r in rows]


def _said(payloads: list[dict[str, Any]]) -> list[tuple[str, str, list[str]]]:
    return [(p["customer_id"], p["action"], p["changed"]) for p in payloads]


def _customer(pool: PgPool, customer_id: str) -> None:
    with pool.connection() as conn:
        conn.execute("INSERT INTO customers (id, display_name) VALUES (%s, 'Ada')", (customer_id,))


CONTACT = (
    "INSERT INTO customer_contacts (customer_id, kind, value, position)"
    " VALUES (%s, 'phone', %s, %s)"
)


def test_a_new_row_is_one_event_with_its_parts(pg_pool: PgPool) -> None:
    before = _seq(pg_pool)
    with pg_pool.connection() as conn, conn.transaction():
        conn.execute("INSERT INTO customers (id, display_name) VALUES ('c1', 'Ada')")
        conn.execute(CONTACT, ("c1", "1", 0))
        conn.execute("UPDATE customers SET updated_at = now() + interval '1 s' WHERE id = 'c1'")
    (event,) = _after(pg_pool, before)
    assert event["kind"] == "customer.changed"
    assert _said([event]) == [("c1", "created", [])]
    assert event["retention_seconds"] == 30 * 86400


def test_a_rolled_back_change_raises_nothing(pg_pool: PgPool) -> None:
    before = _seq(pg_pool)
    with pg_pool.connection() as conn, conn.transaction(force_rollback=True):
        conn.execute("INSERT INTO customers (id, display_name) VALUES ('c1', 'Ada')")
    assert _after(pg_pool, before) == []


def test_an_update_names_its_columns_and_no_value(pg_pool: PgPool) -> None:
    _customer(pg_pool, "c1")
    before = _seq(pg_pool)
    with pg_pool.connection() as conn:
        conn.execute("UPDATE customers SET notes = 'call after six', company = 'X'")
        conn.execute("UPDATE customers SET notes = notes, updated_at = now()")
        conn.execute("UPDATE customers SET archived_at = now()")
        conn.execute("UPDATE customers SET archived_at = NULL")
        conn.execute("DELETE FROM customers")
    events = _after(pg_pool, before)
    assert _said(events) == [
        ("c1", "updated", ["company", "notes"]),
        ("c1", "archived", ["archived_at"]),
        ("c1", "restored", ["archived_at"]),
        ("c1", "deleted", []),
    ]
    assert "call after six" not in str(events)


def test_a_part_tells_of_its_row_once_in_a_transaction(pg_pool: PgPool) -> None:
    _customer(pg_pool, "c1")
    _customer(pg_pool, "c2")
    before = _seq(pg_pool)
    with pg_pool.connection() as conn, conn.transaction():
        for position in range(3):
            conn.execute(CONTACT, ("c1", str(position), position))
        conn.execute(CONTACT, ("c2", "9", 0))
    assert _said(_after(pg_pool, before)) == [
        ("c1", "updated", ["contacts"]),
        ("c2", "updated", ["contacts"]),
    ]
    before = _seq(pg_pool)
    with pg_pool.connection() as conn:
        conn.execute("DELETE FROM customers WHERE id = 'c1'")
    assert _said(_after(pg_pool, before)) == [("c1", "deleted", [])]


def test_a_row_and_its_parts_are_one_event_in_any_order(pg_pool: PgPool) -> None:
    """A merge takes the customer's contacts and addresses, then archives it."""
    _customer(pg_pool, "c1")
    with pg_pool.connection() as conn:
        conn.execute(CONTACT, ("c1", "1", 0))
    before = _seq(pg_pool)
    with pg_pool.connection() as conn, conn.transaction():
        conn.execute("DELETE FROM customer_contacts")
        conn.execute(
            "INSERT INTO customer_addresses (customer_id, recipient, position)"
            " VALUES ('c1', 'Ada', 0)"
        )
        conn.execute("UPDATE customers SET notes = 'merged'")
        conn.execute("UPDATE customers SET archived_at = now()")
    assert _said(_after(pg_pool, before)) == [
        ("c1", "archived", ["addresses", "archived_at", "contacts", "notes"])
    ]
    before = _seq(pg_pool)
    with pg_pool.connection() as conn, conn.transaction():
        conn.execute("UPDATE customers SET archived_at = NULL")
        conn.execute("UPDATE customers SET archived_at = now()")
    assert [action for _, action, _ in _said(_after(pg_pool, before))] == ["restored", "archived"]
    with pg_pool.connection() as conn, conn.transaction():
        conn.execute(CONTACT, ("c1", "2", 0))
        conn.execute("DELETE FROM customers")
    assert _said(_after(pg_pool, before))[2:] == [("c1", "deleted", [])]


def test_a_status_is_told_when_the_row_gets_it(pg_pool: PgPool) -> None:
    with pg_pool.connection() as conn:
        conn.execute(
            "CREATE TABLE things (id text PRIMARY KEY, status text, note text);"
            "CREATE CONSTRAINT TRIGGER things_event AFTER INSERT OR UPDATE OR DELETE ON things"
            " DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION scadbuddy_row_event("
            '\'thing.changed\', \'{"thing_id": "id", "status": "status"}\', \'note\')'
        )
        before = _seq(pg_pool)
        conn.execute("INSERT INTO things VALUES ('t1', 'draft', '')")
        conn.execute("UPDATE things SET status = 'confirmed', note = 'x'")
        conn.execute("UPDATE things SET note = 'y'")
        conn.execute("UPDATE things SET id = 't2'")
        conn.execute("DELETE FROM things")
    said = [(p["action"], p["status"], p["changed"]) for p in _after(pg_pool, before)]
    assert said == [
        ("created", "draft", []),
        ("updated", "confirmed", ["status"]),
        ("updated", None, ["id"]),
        ("deleted", None, []),
    ]
    before = _seq(pg_pool)
    with pg_pool.connection() as conn, conn.transaction():
        conn.execute("INSERT INTO things VALUES ('t3', 'draft', '')")
        conn.execute("UPDATE things SET status = 'confirmed'")
        conn.execute("UPDATE things SET id = id, note = 'z'")
    (event,) = _after(pg_pool, before)
    assert (event["action"], event["status"], event["changed"]) == ("created", "confirmed", [])


def test_a_writer_never_waits_for_the_log(pg_pool: PgPool) -> None:
    """One transaction holds the log's lock and then writes a row that another holds. The
    other commits, as its event waits outside the log, so neither waits for the other."""
    _customer(pg_pool, "c1")
    before = _seq(pg_pool)
    update = "UPDATE customers SET notes = %s WHERE id = 'c1'"
    with (
        pg_pool.connection() as rows_first,
        pg_pool.connection() as log_first,
        log_first.transaction(),
    ):
        hold_event_log(log_first)
        with rows_first.transaction():
            rows_first.execute("SET LOCAL lock_timeout = '2s'")
            rows_first.execute(update, ("one",))
        log_first.execute(update, ("two",))
    assert _said(_after(pg_pool, before)) == [("c1", "updated", ["notes"])] * 2


def test_the_relay_moves_the_oldest_first_and_keeps_their_times(pg_pool: PgPool) -> None:
    before = _seq(pg_pool)
    for customer_id in ("c1", "c2", "c3"):
        _customer(pg_pool, customer_id)
    with pg_pool.connection() as conn:
        left = conn.execute("SELECT to_jsonb(at) AS at FROM event_outbox ORDER BY id").fetchall()
        moved = conn.execute("SELECT scadbuddy_relay_events(2) AS n").fetchone()
        waiting = conn.execute("SELECT fields FROM event_outbox").fetchall()
    assert moved == {"n": 2}
    assert [row["fields"]["customer_id"] for row in waiting] == ["c3"]
    events = _after(pg_pool, before)
    assert [event["customer_id"] for event in events] == ["c1", "c2", "c3"]
    assert [event["at"] for event in events] == [row["at"] for row in left]


def test_a_flow_can_start_on_it_but_not_on_a_visitors_write(pg_pool: PgPool) -> None:
    before = _seq(pg_pool)
    _customer(pg_pool, "c1")
    with pg_pool.connection() as conn, conn.transaction():
        conn.execute("SELECT set_config('scadbuddy.visitor', '1', true)")
        conn.execute("INSERT INTO customers (id, display_name) VALUES ('c2', 'Bo')")
    _customer(pg_pool, "c3")
    mine, visitors, next_one = _after(pg_pool, before)
    found = trigger_event(_decoded(mine))
    assert found is not None
    assert found.subjects == {"customer": "c1"}
    assert found.facts["action"] == "created"
    assert visitors["visitor"] is True
    assert trigger_event(_decoded(visitors)) is None
    assert "visitor" not in next_one, "the mark ends with its transaction"


def _decoded(payload: dict[str, Any]) -> OpaqueEvent:
    event = decode_event(json.dumps(payload))
    assert isinstance(event, OpaqueEvent)
    return event
