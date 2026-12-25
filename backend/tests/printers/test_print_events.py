"""The events of prints and of a printer's upkeep (#11617), from the rows that each writer
writes."""

from __future__ import annotations

import json
from typing import Any

import pytest

from scadbuddy.core.events import decode_event
from scadbuddy.flow_triggers.events import trigger_event
from scadbuddy.orders.storefront.slice_price import subject_of
from scadbuddy.printers.models import PrinterCreate
from scadbuddy.printers.store import PrinterStore
from tests.conftest import PgPool

pytestmark = pytest.mark.requires_postgres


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


def _facts(payload: dict[str, Any]) -> dict[str, Any]:
    found = trigger_event(decode_event(json.dumps(payload)))
    assert found is not None
    return found.facts


def test_a_print_put_in_the_queue_is_told_once(pg_pool: PgPool) -> None:
    (sent,) = _run(
        pg_pool,
        "INSERT INTO print_sends (queue_item_id, subject, run_id) VALUES (7, 'output:o1', 'r1')",
    )
    facts = _facts(sent)
    assert (facts["print_send_id"], facts["subject"], facts["run_id"]) == (7, "output:o1", "r1")
    assert _run(pg_pool, "UPDATE print_sends SET gone = true") == []


def test_a_batch_and_its_files_are_one_event(pg_pool: PgPool) -> None:
    (made,) = _run(
        pg_pool,
        "INSERT INTO print_batches (id) VALUES ('b1')",
        "INSERT INTO print_batch_items (batch_id, position, library_file_id, filename, sliced)"
        " VALUES ('b1', 0, 1, 'a.3mf', true), ('b1', 1, 2, 'b.3mf', true)",
    )
    facts = _facts(made)
    assert (facts["print_batch_id"], facts["action"], facts["status"]) == ("b1", "created", "open")
    (queued,) = _run(pg_pool, "UPDATE print_batches SET status = 'queued', updated_at = now()")
    assert _facts(queued)["status"] == "queued"
    quiet = "UPDATE print_batches SET queue_claims = queue_claims + 1, step = step + 1"
    assert _run(pg_pool, quiet) == []


def test_a_found_print_says_where_it_stands(pg_pool: PgPool) -> None:
    (inbox,) = _run(
        pg_pool, "INSERT INTO print_auto_imports (archive_id, state) VALUES (4, 'inbox')"
    )
    facts = _facts(inbox)
    assert (facts["auto_import_id"], facts["state"], facts["slug"]) == (4, "inbox", None)
    assert _run(pg_pool, "UPDATE print_auto_imports SET seen_at = now()") == []
    (gone,) = _run(pg_pool, "UPDATE print_auto_imports SET state = 'dismissed'")
    assert _facts(gone)["state"] == "dismissed"


def test_an_attachments_bookkeeping_is_no_news(pg_pool: PgPool) -> None:
    (added,) = _run(
        pg_pool,
        "INSERT INTO print_attachments (archive_id, kind, library_file_id, filename, size_bytes)"
        " VALUES (4, 'photo', 1, 'a.jpg', 10)",
    )
    assert _facts(added)["attachment_kind"] == "photo"
    assert _run(pg_pool, "UPDATE print_attachments SET run_id = 3, run_settled = true") == []


SLICE = (
    "INSERT INTO native_slices (workflow_id, subject, library_file_id, plate_id, preset_key)"
    " VALUES ('w', '{}', 1, 1, 'k')"
)


def test_a_slice_tells_its_start_and_its_end(pg_pool: PgPool) -> None:
    (started,) = _run(pg_pool, SLICE.format("library:1"))
    assert _facts(started)["status"] == "running"
    assert _run(pg_pool, "UPDATE native_slices SET started_at = now(), warnings = '[1]'") == []
    (ended,) = _run(pg_pool, "UPDATE native_slices SET status = 'completed', finished_at = now()")
    assert _facts(ended)["status"] == "completed"
    assert _run(pg_pool, "DELETE FROM native_slices") == [], "the sweep is no news"


def test_a_storefront_prices_slice_is_not_told(pg_pool: PgPool) -> None:
    """A visitor's request starts it, and a visitor never starts the owner's flows (#5282)."""
    assert _run(pg_pool, SLICE.format(subject_of("abc"))) == []
    assert _run(pg_pool, "UPDATE native_slices SET status = 'completed'") == []


def test_a_printers_upkeep_names_the_printer(
    printers_with_kek: PrinterStore, pg_pool: PgPool
) -> None:
    pid = printers_with_kek.create(PrinterCreate(serial="01P00A000000001", name="H2C")).id
    (done,) = _run(
        pg_pool,
        "INSERT INTO printer_maintenance_events (id, printer, task, performed_at, origin, source,"
        " created_by, consumables) VALUES (gen_random_uuid(), "
        f"'{pid}', 'Clean rods', '2026-01-02T00:00:00Z', 'bambuddy', 's', 'x', 12.34)",
    )
    facts = _facts(done)
    assert (facts["printer_id"], facts["task"], facts["origin"]) == (pid, "Clean rods", "bambuddy")
    assert facts["performed_at"].startswith("2026-01-02")
    assert "12.34" not in json.dumps(done)
    (costs,) = _run(
        pg_pool,
        "INSERT INTO printer_wear_parts (printer, position, name, cost, life_hours, priced_by)"
        f" VALUES ('{pid}', 0, 'Nozzle', 1, 100, 'actual'), ('{pid}', 1, 'Belt', 1, 100, 'actual')",
        "INSERT INTO printer_maintenance_costs (printer, task, minutes, consumables, priced_by)"
        f" VALUES ('{pid}', 'Clean rods', 5, 1, 'actual')",
    )
    facts = _facts(costs)
    assert (facts["action"], facts["changed"]) == ("updated", ["maintenance", "wear_parts"])
    assert _run(pg_pool, "UPDATE printer_maintenance_costs SET interval_read_at = now()") == []
    (rate,) = _run(
        pg_pool,
        "INSERT INTO printer_cost_profiles (printer, purchase_price, watts, kwh_price)"
        f" VALUES ('{pid}', 1, 1, 1)",
    )
    assert _facts(rate)["changed"] == ["machine_rate"]


def test_a_replaced_part_and_a_printers_setup_name_the_printer(
    printers_with_kek: PrinterStore, pg_pool: PgPool
) -> None:
    pid = printers_with_kek.create(PrinterCreate(serial="01P00A000000001", name="H2C")).id
    (part,) = _run(
        pg_pool,
        "INSERT INTO printer_wear_replacements (id, printer, part, replaced_at, cost, source,"
        f" created_by) VALUES (gen_random_uuid(), '{pid}', 'Nozzle', '2026-01-02', 1, 's', 'x')",
    )
    facts = _facts(part)
    assert (facts["printer_id"], facts["part"], facts["action"]) == (pid, "Nozzle", "created")
    (setup,) = _run(
        pg_pool,
        "INSERT INTO printer_slot_presets (printer_id, ams_id, tray_id, preset_id, preset_name)"
        f" VALUES ('{pid}', 0, 0, 'GFA00', 'PLA')",
        "INSERT INTO printer_kprofile_notes (printer_id, note_key, note)"
        f" VALUES ('{pid}', 'k', 'a private note')",
    )
    assert _facts(setup)["changed"] == ["k_profile_notes", "slot_presets"]
    assert "a private note" not in json.dumps(setup)


def test_a_print_found_on_a_printer_and_an_import_say_what_they_are(
    printers_with_kek: PrinterStore, pg_pool: PgPool
) -> None:
    pid = printers_with_kek.create(PrinterCreate(serial="01P00A000000001", name="H2C")).id
    (found,) = _run(
        pg_pool,
        "INSERT INTO print_lan_imports (printer, printer_key, subtask_name, started_at, state)"
        f" VALUES ('{pid}', '{pid}', 'Cube', now(), 'inbox')",
    )
    facts = _facts(found)
    assert (facts["printer_id"], facts["state"], facts["slug"]) == (pid, "inbox", None)
    insert = (
        "INSERT INTO print_imports (archive_id, subject, slug, source, filename, created_model)"
        " VALUES (4, 'model:{0}', '{0}', 'archive', 'a.3mf', false) ON CONFLICT (archive_id)"
        " DO UPDATE SET subject = EXCLUDED.subject, slug = EXCLUDED.slug"
    )
    (first,), (again,) = _run(pg_pool, insert.format("cube")), _run(pg_pool, insert.format("cone"))
    assert [(_facts(e)["action"], _facts(e)["slug"]) for e in (first, again)] == [
        ("created", "cube"),
        ("updated", "cone"),
    ]
