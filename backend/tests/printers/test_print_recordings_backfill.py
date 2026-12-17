"""The print recordings' backfill (#7329, `20261214T0901Z_print_recordings_backfill.sql`):
the prints before the report write kept them, from the records ScadBuddy has, run again
here on seeded rows."""

from __future__ import annotations

import json
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest

from scadbuddy.printers.models import PrinterCreate
from scadbuddy.printers.store import PrinterStore
from tests.conftest import PgPool

pytestmark = pytest.mark.requires_postgres

BACKFILL = (
    Path(__file__).resolve().parents[2]
    / "scadbuddy"
    / "migrations"
    / "20261214T0901Z_print_recordings_backfill.sql"
).read_text()

T0 = datetime(2026, 12, 1, 12, tzinfo=UTC)


def _at(minutes: float) -> datetime:
    return T0 + timedelta(minutes=minutes)


def _segment(conn: Any, printer: str, at: datetime) -> None:
    conn.execute(
        "INSERT INTO camera_segments (printer_id, started_at, duration_ms, object_key, bytes,"
        " init_bytes, init_sha256, recorder) VALUES (%s, %s, 4000, %s, 10, 5, 'x', 'r')",
        (printer, at, f"camera/{printer}/{at.isoformat()}.mp4"),
    )


def _run(conn: Any, run_id: str, printer: str, lan: list[dict[str, Any]]) -> None:
    conn.execute(
        "INSERT INTO print_runs (id, output_id, idempotency_key, status, result, printer)"
        " VALUES (%s, 'out', %s, 'succeeded', %s, %s)",
        (run_id, run_id, json.dumps({"lan": lan}), printer),
    )


def _rows(pg_pool: PgPool, printer: str) -> list[dict[str, Any]]:
    with pg_pool.connection() as conn:
        return conn.execute(
            "SELECT r.started_at, r.ended_at, r.end_state, r.subtask_name, r.source,"
            " COALESCE((SELECT array_agg(k.kind || ':' || k.ref ORDER BY k.kind, k.ref)"
            " FROM print_recording_links k WHERE k.recording_id = r.id), '{}') AS links"
            " FROM print_recordings r WHERE r.printer_id = %s ORDER BY r.started_at",
            (printer,),
        ).fetchall()


def test_the_backfill_makes_one_recording_per_print(
    printers_with_kek: PrinterStore, pg_pool: PgPool
) -> None:
    h2c = printers_with_kek.create(PrinterCreate(serial="01P00A00000031B", name="H2C")).id
    unrecorded = printers_with_kek.create(PrinterCreate(serial="01P00A00000032X", name="H3C")).id
    run_a, run_b = "a" * 32, "b" * 32
    with pg_pool.connection() as conn:
        _segment(conn, h2c, _at(0))
        # Too old: it ended two days before the first segment.
        _run(
            conn,
            "c" * 32,
            h2c,
            [
                {
                    "subtask_name": "old",
                    "started_at": _at(-3000).isoformat(),
                    "ended_at": _at(-2900).isoformat(),
                }
            ],
        )
        # A LAN print timed by its own end, with an order attempt and an archive.
        _run(
            conn,
            run_a,
            h2c,
            [
                {
                    "subtask_name": "sb-a",
                    "started_at": _at(10).isoformat(),
                    "ended_at": _at(70).isoformat(),
                }
            ],
        )
        conn.execute(
            "INSERT INTO lan_print_archives (archive_id, run_id, subtask_name)"
            " VALUES (5, %s, 'sb-a')",
            (run_a,),
        )
        # The rack's settle of the same print: no second recording.
        conn.execute(
            "INSERT INTO rack_nozzle_prints (group_id, serial, settled_at, print_seconds,"
            " lan_run_id, lan_subtask) VALUES (0, 'sn', %s, 3600, %s, 'sb-a')",
            (_at(71), run_a),
        )
        # A job started elsewhere, which the watcher recorded: no end, so the next start.
        conn.execute(
            "INSERT INTO print_lan_imports (printer, printer_key, subtask_name, started_at,"
            " state, reason) VALUES (%s, %s, 'Cube', %s, 'inbox', 'x')",
            (h2c, h2c, _at(100)),
        )
        # The printer's last print, still running: it stays open.
        _run(conn, run_b, h2c, [{"subtask_name": "sb-b", "started_at": _at(200).isoformat()}])
        conn.execute(
            "INSERT INTO printer_reports (printer_id, report, seen_at, running_subtask)"
            " VALUES (%s, '{}', now(), 'sb-b')",
            (h2c,),
        )
        # A printer with no footage gets nothing.
        _run(conn, "d" * 32, unrecorded, [{"subtask_name": "x", "started_at": _at(10).isoformat()}])
        conn.execute(BACKFILL)
    rows = _rows(pg_pool, h2c)
    assert [(r["started_at"], r["ended_at"], r["end_state"], r["subtask_name"]) for r in rows] == [
        (_at(10), _at(70), "BACKFILLED", "sb-a"),
        (_at(100), _at(200), "UNKNOWN", "Cube"),
        (_at(200), None, None, "sb-b"),
    ]
    assert {r["source"] for r in rows} == {"backfill"}
    assert rows[0]["links"] == ["archive:5", f"print_run:{run_a}"]
    assert rows[2]["links"] == [f"print_run:{run_b}"]
    assert _rows(pg_pool, unrecorded) == []

    # Run again: nothing more.
    with pg_pool.connection() as conn:
        conn.execute(BACKFILL)
    assert len(_rows(pg_pool, h2c)) == 3


def test_an_end_no_record_holds_is_at_most_a_day_later(
    printers_with_kek: PrinterStore, pg_pool: PgPool
) -> None:
    h2c = printers_with_kek.create(PrinterCreate(serial="01P00A00000031B", name="H2C")).id
    with pg_pool.connection() as conn:
        _segment(conn, h2c, _at(0))
        conn.execute(
            "INSERT INTO print_lan_imports (printer, printer_key, subtask_name, started_at,"
            " state, reason) VALUES (%s, %s, 'Cube', %s, 'inbox', 'x')",
            (h2c, h2c, _at(10)),
        )
        conn.execute(BACKFILL)
    [row] = _rows(pg_pool, h2c)
    assert (row["ended_at"], row["end_state"]) == (_at(10) + timedelta(hours=24), "UNKNOWN")
