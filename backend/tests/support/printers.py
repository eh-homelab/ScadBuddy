"""Registry printers for tests that remember something per printer (#5153)."""

from __future__ import annotations

from uuid import UUID

import psycopg
from fastapi.testclient import TestClient

from scadbuddy.api.deps import STATE_ATTR
from scadbuddy.orders.models import Actor
from scadbuddy.printers.component import PRINTERS, Printers
from tests.conftest import PgPool

#: Who a test's printer merge is by (#6949: a merge names its actor).
MERGED_BY = Actor(kind="browser")


def bambuddy_printer(conninfo: str, bambuddy_id: int) -> str:
    """The registry printer that links Bambuddy printer ``bambuddy_id``, made when the
    registry holds none: its id. A plate is remembered on a registry printer only."""
    with psycopg.connect(conninfo) as conn:
        row = conn.execute(
            "INSERT INTO printers (id, serial, name, bambuddy_printer_id)"
            " VALUES (gen_random_uuid(), %s, %s, %s)"
            " ON CONFLICT (bambuddy_printer_id) DO UPDATE SET name = printers.name"
            " RETURNING id::text",
            (f"TEST{bambuddy_id:011d}", f"Printer {bambuddy_id}", bambuddy_id),
        ).fetchone()
    assert row is not None
    return str(row[0])


def linked_printer(client: TestClient, bambuddy_id: int, *, model: str | None = None) -> str:
    """The app's registry printer that links Bambuddy printer ``bambuddy_id``, made as a
    print run makes it (`PrinterStore.ensure_bambuddy`): its id."""
    registry: Printers = getattr(client.app.state, STATE_ATTR).components.get(PRINTERS)  # type: ignore[attr-defined]
    row = registry.store.ensure_bambuddy(
        bambuddy_id, serial=None, name=f"Printer {bambuddy_id}", model=model, by=MERGED_BY
    )
    return row.id


def printer_stock_unit(pool: PgPool, printer_id: str) -> UUID:
    """A stock unit that is the printer, written as Go writes it."""
    with pool.connection() as conn:
        item = conn.execute(
            "INSERT INTO items (kind_id, name) VALUES ('printer', 'H2C') RETURNING id"
        ).fetchone()
        assert item is not None
        unit = conn.execute(
            "INSERT INTO stock_units (item_id, printer_id, cost_minor, origin, created_by)"
            " VALUES (%s, %s, 0, 'manual', '{}') RETURNING id",
            (item["id"], printer_id),
        ).fetchone()
    assert unit is not None
    return UUID(str(unit["id"]))
