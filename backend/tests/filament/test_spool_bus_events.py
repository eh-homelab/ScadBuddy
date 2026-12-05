"""#9301: a spool ledger row and a spool type's cost change publish bus events, in the
writer's transaction, and the migration seeds the `price_book` subscriber's cursor."""

from __future__ import annotations

from typing import Any
from uuid import UUID

import psycopg
import pytest
from psycopg.rows import dict_row

from scadbuddy.filament.catalog import CatalogStore
from scadbuddy.filament.ledger import record
from scadbuddy.filament.models import Material
from scadbuddy.render.pg_store import MIGRATIONS, migrate
from tests.conftest import PgPool

pg = pytest.mark.requires_postgres

#: How long the log keeps a price book event (#9433, `*_price_book_events_retention.sql`).
RETENTION = 30 * 86400


def _material(pool: PgPool) -> UUID:
    return next(r.id for r in CatalogStore(pool).list("materials") if isinstance(r, Material))


def _spool(pool: PgPool) -> UUID:
    with pool.connection() as conn:
        row = conn.execute(
            "INSERT INTO filament_spools (material_id) VALUES (%s) RETURNING id",
            (_material(pool),),
        ).fetchone()
    assert row is not None
    return UUID(str(row["id"]))


def _type(pool: PgPool, code: str) -> UUID:
    with pool.connection() as conn:
        row = conn.execute(
            "INSERT INTO filament_spool_types (code, material_id, rgba, label_weight_g)"
            " VALUES (%s, %s, '#FF0000FF', 1000) RETURNING id",
            (code, _material(pool)),
        ).fetchone()
    assert row is not None
    return UUID(str(row["id"]))


def _seq(pool: PgPool) -> int:
    with pool.connection() as conn:
        row = conn.execute("SELECT coalesce(max(seq), 0) AS n FROM events").fetchone()
    assert row is not None
    return int(row["n"])


def _after(pool: PgPool, seq: int, kind: str) -> list[dict[str, Any]]:
    with pool.connection() as conn:
        rows = conn.execute(
            "SELECT payload FROM events WHERE seq > %s AND kind = %s ORDER BY seq", (seq, kind)
        ).fetchall()
    return [r["payload"] for r in rows]


@pg
def test_a_ledger_row_publishes_spool_changed(pg_pool: PgPool) -> None:
    spool = _spool(pg_pool)
    before = _seq(pg_pool)
    with pg_pool.connection() as conn:
        event = record(conn, spool, "edited", source="person")
    assert event is not None
    published = _after(pg_pool, before, "spool.changed")
    assert len(published) == 1
    assert published[0]["spool_id"] == str(spool)
    assert published[0]["event_id"] == str(event.id)
    assert published[0]["event_kind"] == "edited"
    assert published[0]["retention_seconds"] == RETENTION


@pg
def test_a_retried_ledger_row_publishes_nothing(pg_pool: PgPool) -> None:
    spool = _spool(pg_pool)
    before = _seq(pg_pool)
    with pg_pool.connection() as conn:
        first = record(conn, spool, "edited", ref_kind="sync", ref_id="x")
        again = record(conn, spool, "edited", ref_kind="sync", ref_id="x")
    assert first is not None
    assert again is None
    assert len(_after(pg_pool, before, "spool.changed")) == 1


@pg
def test_a_type_cost_change_publishes_spool_type_changed(pg_pool: PgPool) -> None:
    type_id = _type(pg_pool, "BUS-COST")
    before = _seq(pg_pool)
    with pg_pool.connection() as conn:
        conn.execute("UPDATE filament_spool_types SET cost_per_kg = 21 WHERE id = %s", (type_id,))
    published = _after(pg_pool, before, "spool_type.changed")
    assert len(published) == 1
    assert published[0]["type_id"] == str(type_id)
    assert published[0]["retention_seconds"] == RETENTION


@pg
@pytest.mark.parametrize("column", ["material_id", "subtype_id", "brand_id", "rgba"])
def test_a_type_identity_change_publishes_spool_type_changed(pg_pool: PgPool, column: str) -> None:
    type_id = _type(pg_pool, f"BUS-{column}")
    with pg_pool.connection() as conn:
        if column == "rgba":
            new: object = "#00FF00FF"
        else:
            table = {
                "material_id": "filament_materials",
                "subtype_id": "filament_subtypes",
                "brand_id": "filament_brands",
            }[column]
            row = conn.execute(
                f"INSERT INTO {table} (name) VALUES (%s) RETURNING id", (f"bus {column}",)
            ).fetchone()
            assert row is not None
            new = row["id"]
    before = _seq(pg_pool)
    with pg_pool.connection() as conn:
        conn.execute(f"UPDATE filament_spool_types SET {column} = %s WHERE id = %s", (new, type_id))
    assert len(_after(pg_pool, before, "spool_type.changed")) == 1


@pg
def test_a_new_type_publishes_spool_type_changed(pg_pool: PgPool) -> None:
    before = _seq(pg_pool)
    type_id = _type(pg_pool, "BUS-NEW")
    published = _after(pg_pool, before, "spool_type.changed")
    assert [p["type_id"] for p in published] == [str(type_id)]


@pg
def test_an_unrelated_type_edit_publishes_nothing(pg_pool: PgPool) -> None:
    type_id = _type(pg_pool, "BUS-NOTE")
    before = _seq(pg_pool)
    with pg_pool.connection() as conn:
        conn.execute("UPDATE filament_spool_types SET note = 'n' WHERE id = %s", (type_id,))
    assert _after(pg_pool, before, "spool_type.changed") == []


@pytest.mark.requires_postgres
@pytest.mark.pg_empty
def test_the_migration_seeds_the_price_book_cursor(pg_conninfo: str) -> None:
    costing = next(i for i, m in enumerate(MIGRATIONS) if m.id.endswith("_costing_bus"))
    with psycopg.connect(pg_conninfo, row_factory=dict_row) as conn:
        migrate(conn, MIGRATIONS[:costing])
        last = conn.execute(
            "INSERT INTO events (event_id, kind, at, payload) VALUES ('e0', 'job.progress',"
            ' now(), \'{"id": "e0", "kind": "job.progress"}\') RETURNING seq'
        ).fetchone()
        assert last is not None
        migrate(conn, MIGRATIONS)
        cursor = conn.execute(
            "SELECT seq FROM event_subscribers WHERE name = 'price_book'"
        ).fetchone()
        # A later migration may publish its own events after this one's.
        newest = conn.execute(
            "SELECT seq, kind, payload FROM events WHERE kind = 'spool_type.changed'"
            " ORDER BY seq DESC"
        ).fetchone()
    assert cursor is not None
    assert cursor["seq"] == last["seq"]
    assert newest is not None
    assert newest["kind"] == "spool_type.changed"
    assert newest["payload"]["type_id"] is None
    assert newest["payload"]["retention_seconds"] == RETENTION
    assert newest["seq"] > cursor["seq"]


@pytest.mark.requires_postgres
@pytest.mark.pg_empty
def test_the_retention_migration_gives_logged_events_a_retention(pg_conninfo: str) -> None:
    """#9433: a price book event logged with ``retention_seconds: 0`` (kept for good) takes
    the finite retention; another kind's 0 stays."""
    retention = next(
        i for i, m in enumerate(MIGRATIONS) if m.id.endswith("_price_book_events_retention")
    )
    with psycopg.connect(pg_conninfo, row_factory=dict_row) as conn:
        migrate(conn, MIGRATIONS[:retention])
        conn.execute(
            "SELECT scadbuddy_publish_event('spool.changed', '{\"retention_seconds\": 0}'),"
            " scadbuddy_publish_event('entity_property.changed', '{\"retention_seconds\": 0}')"
        )
        migrate(conn, MIGRATIONS)
        rows = conn.execute(
            "SELECT DISTINCT ON (kind) kind, payload FROM events"
            " WHERE kind IN ('spool.changed', 'entity_property.changed') ORDER BY kind, seq DESC"
        ).fetchall()
    kept = {r["kind"]: r["payload"]["retention_seconds"] for r in rows}
    assert kept == {"spool.changed": RETENTION, "entity_property.changed": 0}


@pg
@pytest.mark.parametrize(
    "name", ["price_book_spool_cost", "price_book_auto_update", "filament_default_cost_per_kg"]
)
def test_a_price_setting_write_publishes_price_settings_changed(pg_pool: PgPool, name: str) -> None:
    """#9433: a price setting's write, its change and its delete each publish one
    ``price_settings.changed`` in the writer's transaction; a write of the same value and
    another setting publish none."""
    with pg_pool.connection() as conn:
        conn.execute("DELETE FROM settings WHERE name = ANY(%s)", ([name, "mail_from"],))
    before = _seq(pg_pool)
    with pg_pool.connection() as conn:
        conn.execute("INSERT INTO settings (name, value) VALUES (%s, '\"a\"')", (name,))
        conn.execute("UPDATE settings SET value = '\"a\"' WHERE name = %s", (name,))
        conn.execute("UPDATE settings SET value = '\"b\"' WHERE name = %s", (name,))
        conn.execute("DELETE FROM settings WHERE name = %s", (name,))
        conn.execute("INSERT INTO settings (name, value) VALUES ('mail_from', '\"x\"')")
    published = _after(pg_pool, before, "price_settings.changed")
    assert [p["name"] for p in published] == [name, name, name]
    assert {p["retention_seconds"] for p in published} == {RETENTION}


@pytest.mark.requires_postgres
@pytest.mark.pg_empty
def test_the_migration_marks_a_row_no_import_linked_manual(pg_conninfo: str) -> None:
    costing = next(i for i, m in enumerate(MIGRATIONS) if m.id.endswith("_costing_bus"))
    with psycopg.connect(pg_conninfo, row_factory=dict_row) as conn:
        migrate(conn, MIGRATIONS[:costing])
        conn.execute(
            "INSERT INTO filaments (material, colour, cost_per_kg, spool_ids) VALUES"
            " ('PLA', '#FF0000', 20, '{}'), ('PLA', '#00FF00', 20, '{101}')"
        )
        migrate(conn, MIGRATIONS)
        rows = conn.execute("SELECT colour, cost_source FROM filaments ORDER BY colour").fetchall()
    assert [(r["colour"], r["cost_source"]) for r in rows] == [
        ("#00FF00", "import"),
        ("#FF0000", "manual"),
    ]


@pg
def test_cost_source_defaults_to_import(pg_pool: PgPool) -> None:
    with pg_pool.connection() as conn:
        row = conn.execute(
            "INSERT INTO filaments (material, colour, cost_per_kg) VALUES ('PLA', '#FF0000', 20)"
            " RETURNING cost_source"
        ).fetchone()
    assert row is not None
    assert row["cost_source"] == "import"
