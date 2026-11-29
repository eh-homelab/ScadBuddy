"""The migration that adds the relations indexes where an early copy of the K1 migration
left them out (#8256, #8845): on a database with no ``relations_from``, it makes the index;
on one that has both, it changes nothing."""

from __future__ import annotations

from typing import Any

import psycopg
import pytest

from scadbuddy.render.pg_store import MIGRATIONS, migrate

MIGRATION_ID = "20261129T0732Z_relations_indexes"
INDEXES = ("relations_from", "relations_to")


def _before() -> int:
    return next(i for i, m in enumerate(MIGRATIONS) if m.id == MIGRATION_ID)


def _indexes(conn: psycopg.Connection[Any]) -> set[str]:
    found = conn.execute(
        "SELECT indexname FROM pg_indexes WHERE tablename = 'relations'"
    ).fetchall()
    return {str(row[0]) for row in found}


@pytest.mark.pg_empty
def test_a_database_with_no_relations_from_gets_it(pg_conninfo: str) -> None:
    with psycopg.connect(pg_conninfo, autocommit=True) as conn:
        migrate(conn, MIGRATIONS[: _before()])
        # What an early copy of 20261126T0218Z_inventory_class.sql left: no relations_from.
        conn.execute("DROP INDEX relations_from")
        assert "relations_from" not in _indexes(conn)

        assert MIGRATION_ID in migrate(conn)

        assert set(INDEXES) <= _indexes(conn)


@pytest.mark.pg_empty
def test_a_database_with_both_indexes_keeps_them(pg_conninfo: str) -> None:
    with psycopg.connect(pg_conninfo, autocommit=True) as conn:
        migrate(conn, MIGRATIONS[: _before()])
        before = conn.execute(
            "SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'relations'"
            " ORDER BY indexname"
        ).fetchall()

        assert MIGRATION_ID in migrate(conn)

        after = conn.execute(
            "SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'relations'"
            " ORDER BY indexname"
        ).fetchall()
        assert after == before
