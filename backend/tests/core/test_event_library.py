"""The event library (#11613): it describes every kind on the bus, and every table is
announced by one, waits for one, or says why it needs none."""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

import psycopg
import pytest

from scadbuddy.core.event_kinds import RowFacts, event_kinds
from scadbuddy.core.event_library import BUS_KINDS, library, typed_facts
from scadbuddy.core.events import EVENT_KINDS
from scadbuddy.render.agent_migrations import migrate_agent
from tests.conftest import PgPool
from tests.core.event_coverage import GAPS, RAISED, SILENT

pg = pytest.mark.requires_postgres
VECTORS = Path(__file__).parents[1] / "fixtures" / "event-stream-vectors.json"
ENTRIES = {entry["kind"]: entry for entry in library()}


def test_every_typed_kind_is_in_the_library() -> None:
    assert sorted(EVENT_KINDS - set(ENTRIES)) == []


def test_a_kind_is_described_once() -> None:
    assert sorted(set(BUS_KINDS) & set(event_kinds())) == []


@pytest.mark.parametrize("kind", sorted(ENTRIES))
def test_an_entry_says_what_happened(kind: str) -> None:
    entry = ENTRIES[kind]
    assert entry["label"][0].isupper()
    assert entry["about"].endswith(".")
    assert entry["facts"], f"{kind} names no fact"
    assert set(entry["starts"]) <= set(event_kinds())


def test_a_typed_kind_lists_no_facts_of_its_own() -> None:
    """Its model's fields are its facts, so a list here could only fall behind."""
    typed = typed_facts()
    assert [k for k, info in BUS_KINDS.items() if k in typed and info.facts] == []


def test_the_vectors_hold_the_library() -> None:
    """Go's `internal/bus` library test reads them. Write them again with
    ``UPDATE_EVENT_STREAM_VECTORS=1`` (`tests/test_event_stream_vectors.py`)."""
    assert json.loads(VECTORS.read_text())["library"] == sorted(ENTRIES)


def _listed() -> list[str]:
    each = [text.split() for text in (*GAPS.values(), *SILENT.values())]
    return [*RAISED, *(table for tables in each for table in tables)]


def test_a_table_is_listed_once() -> None:
    listed = _listed()
    assert sorted({table for table in listed if listed.count(table) > 1}) == []


def test_a_raised_table_names_kinds_of_the_library() -> None:
    assert sorted({k for kinds in RAISED.values() for k in kinds} - set(ENTRIES)) == []


@pytest.fixture
def every_table(pg_pool: PgPool, pg_conninfo: str) -> set[str]:
    with psycopg.connect(pg_conninfo, autocommit=True) as conn:
        migrate_agent(conn)
    with pg_pool.connection() as conn:
        rows = conn.execute(
            "SELECT tablename FROM pg_tables WHERE schemaname = 'public'"
        ).fetchall()
    return {row["tablename"] for row in rows}


@pg
def test_every_table_is_listed(every_table: set[str]) -> None:
    listed = set(_listed())
    assert sorted(every_table - listed) == [], "list each in tests/core/event_coverage.py"
    assert sorted(listed - every_table) == [], "these tables are gone"


@pg
def test_the_kinds_postgres_publishes_are_in_the_library(pg_pool: PgPool) -> None:
    with pg_pool.connection() as conn:
        rows = conn.execute(
            "SELECT prosrc FROM pg_proc WHERE pronamespace = 'public'::regnamespace"
        ).fetchall()
    found = {
        kind
        for row in rows
        for kind in re.findall(r"scadbuddy_(?:publish|leave)_event\('([^']+)'", row["prosrc"])
    }
    assert "spool.changed" in found
    assert sorted(found - set(ENTRIES)) == []


def _row_triggers(pool: PgPool) -> list[dict[str, Any]]:
    with pool.connection() as conn:
        return conn.execute(
            "SELECT c.relname AS table, t.tgname AS name, t.tgdeferrable AND t.tginitdeferred"
            " AS deferred, string_to_array(encode(t.tgargs, 'escape'), '\\000') AS args,"
            " (SELECT array_agg(a.attname::text) FROM pg_attribute a WHERE a.attrelid = c.oid"
            "  AND a.attnum > 0 AND NOT a.attisdropped) AS columns"
            " FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid"
            " JOIN pg_proc p ON p.oid = t.tgfoid WHERE p.proname = 'scadbuddy_row_event'"
        ).fetchall()


@pg
def test_a_row_event_fits_its_kind(pg_pool: PgPool) -> None:
    """Each trigger's kind is registered with the facts it sends (a part may leave out those
    with a default), from columns its table has, names its own row's id, is deferred, and is
    what the table is listed under."""
    triggers = _row_triggers(pg_pool)
    assert triggers
    for trigger in triggers:
        args: list[str] = [*trigger["args"], ""]
        kind, facts, quiet = args[:3]
        where = f"{trigger['name']} on {trigger['table']}"
        sent = json.loads(facts)
        spec = event_kinds()[kind]
        assert spec.facts is not None and issubclass(spec.facts, RowFacts), where
        facts_of = spec.facts.model_fields
        own = set(facts_of) - set(RowFacts.model_fields)
        required = {name for name, field in facts_of.items() if field.is_required()}
        assert required - {"action"} <= set(sent) <= own, where
        assert len(args) > 4 or set(sent) == own, where
        assert f"{kind.split('.')[0]}_id" in sent, where
        assert {*sent.values(), *filter(None, quiet.split(","))} <= set(trigger["columns"]), where
        assert trigger["deferred"], where
        assert kind in RAISED[trigger["table"]], where
