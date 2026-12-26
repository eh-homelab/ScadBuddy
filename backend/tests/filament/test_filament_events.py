"""The events of what surrounds the spool ledger (#11616), from the rows that each writer
writes: places, the filament lists, types, presets, sensors, tags, syncs and labels."""

from __future__ import annotations

import json
from typing import Any

import pytest

from scadbuddy.core.events import decode_event
from scadbuddy.flow_triggers.events import trigger_event
from tests.conftest import PgPool

pytestmark = pytest.mark.requires_postgres

ONE = "00000000-0000-4000-8000-000000000001"
TWO = "00000000-0000-4000-8000-000000000002"
TYPE = "00000000-0000-4000-8000-000000000003"
PRINTER = "00000000-0000-4000-8000-000000000004"


def _run(pool: PgPool, *statements: str) -> list[dict[str, Any]]:
    """The events that the statements, one transaction, raise. None holds a planted secret."""
    with pool.connection() as conn:
        conn.execute("SELECT scadbuddy_relay_events(100000)")
        row = conn.execute("SELECT coalesce(max(seq), 0) AS n FROM events").fetchone()
        assert row is not None
        with conn.transaction():
            for statement in statements:
                conn.execute(statement.encode())
        conn.execute("SELECT scadbuddy_relay_events(100000)")
        rows = conn.execute(
            "SELECT payload FROM events WHERE seq > %s ORDER BY seq", (row["n"],)
        ).fetchall()
    found = [r["payload"] for r in rows]
    assert "secret" not in json.dumps(found)
    return found


def _facts(payload: dict[str, Any]) -> dict[str, Any]:
    found = trigger_event(decode_event(json.dumps(payload)))
    assert found is not None, "a flow can start on it"
    return found.facts


PLACE = (
    "INSERT INTO filament_locations (id, name, kind_id)"
    f" SELECT '{ONE}', 'secret shelf', id FROM filament_location_kinds ORDER BY name LIMIT 1"
)
SPOOL_TYPE = (
    "INSERT INTO filament_spool_types (id, code, material_id, rgba, label_weight_g)"
    f" SELECT '{TYPE}', 'T-1', id, '#000000FF', 1000 FROM filament_materials ORDER BY name LIMIT 1"
)


def test_a_place_is_told_and_its_sync_columns_are_not(pg_pool: PgPool) -> None:
    (made,) = _run(pg_pool, PLACE)
    assert (_facts(made)["spool_location_id"], made["action"]) == (ONE, "created")
    assert _run(pg_pool, "UPDATE filament_locations SET bb_seen = '{}', bb_seen_at = now()") == []
    (gone,) = _run(pg_pool, f"UPDATE filament_locations SET archived_at = now() WHERE id = '{ONE}'")
    assert gone["action"] == "archived"


@pytest.mark.parametrize(
    ("table", "name"),
    [
        ("brands", "brand"),
        ("categories", "category"),
        ("effects", "effect"),
        ("insert_materials", "insert_material"),
        ("location_kinds", "location_kind"),
        ("materials", "material"),
        ("subtypes", "subtype"),
    ],
)
def test_a_filament_list_says_which_one_changed(pg_pool: PgPool, table: str, name: str) -> None:
    (made,) = _run(pg_pool, f"INSERT INTO filament_{table} (id, name) VALUES ('{ONE}', 'secret')")
    facts = _facts(made)
    assert (facts["kind"], facts["list"]) == ("filament_catalog.changed", name)
    assert facts["filament_catalog_id"] == ONE
    where = f"WHERE id = '{ONE}'"
    assert _run(pg_pool, f"UPDATE filament_{table} SET sort_order = 9 {where}") == []
    (gone,) = _run(pg_pool, f"UPDATE filament_{table} SET archived_at = now() {where}")
    assert (gone["action"], gone["list"]) == ("archived", name)


def test_an_empty_spools_weight_is_told_and_its_sync_columns_are_not(pg_pool: PgPool) -> None:
    (made,) = _run(
        pg_pool,
        "INSERT INTO filament_insert_types (id, name, empty_weight_g)"
        f" VALUES ('{ONE}', 'secret', 1)",
    )
    assert _facts(made)["list"] == "insert_type"
    where = f"WHERE id = '{ONE}'"
    assert _run(pg_pool, f"UPDATE filament_insert_types SET bb_catalog_id = 1 {where}") == []


def test_a_persons_colour_is_told_and_a_syncs_are_not(pg_pool: PgPool) -> None:
    colour = (
        "INSERT INTO filament_colours (id, name, rgba, source, synced_at)"
        " VALUES ('{0}', 'secret {0}', '#000000FF', {1}, {2})"
    )
    (made,) = _run(pg_pool, colour.format(ONE, "NULL", "NULL"))
    assert _facts(made)["list"] == "colour"
    assert _run(pg_pool, colour.format(TWO, "'bambu'", "now()")) == []
    where = f"WHERE id = '{TWO}'"
    assert _run(pg_pool, f"UPDATE filament_colours SET rgba = '#FFFFFFFF' {where}") == []
    # A person's edit makes the row theirs.
    (edited,) = _run(
        pg_pool, f"UPDATE filament_colours SET name = 'secret too', synced_at = NULL {where}"
    )
    assert edited["changed"] == ["name"]


def test_a_colour_sync_tells_its_start_and_its_end(pg_pool: PgPool) -> None:
    (start,) = _run(pg_pool, "INSERT INTO filament_colour_syncs (source) VALUES ('bambu')")
    assert _run(pg_pool, "UPDATE filament_colour_syncs SET pages_read = 3, added = 90") == []
    (end,) = _run(
        pg_pool,
        "UPDATE filament_colour_syncs SET state = 'failed', error = 'secret', finished_at = now()",
    )
    assert [_facts(e)["state"] for e in (start, end)] == ["running", "failed"]


def test_a_types_cost_and_the_rest_of_it_are_two_kinds(pg_pool: PgPool) -> None:
    def run(*statements: str) -> list[dict[str, Any]]:
        # A type's item and its properties raise their own.
        return [e for e in _run(pg_pool, *statements) if e["kind"].startswith("spool_type.")]

    assert [e["kind"] for e in run(SPOOL_TYPE)] == ["spool_type.changed"]
    cost = "UPDATE filament_spool_types SET cost_per_kg = 20"
    assert [e["kind"] for e in run(cost)] == ["spool_type.changed"]
    # What the price book's import and the sync write starts no import and no flow.
    synced = "UPDATE filament_spool_types SET bb_seen = '{}', bb_filament_id = 4"
    assert run(synced) == []
    (edited,) = run("UPDATE filament_spool_types SET note = 'secret'")
    assert _facts(edited)["spool_type_id"] == TYPE
    assert (edited["kind"], edited["changed"]) == ("spool_type.edited", ["note"])
    presets = (
        "INSERT INTO filament_spool_type_presets (type_id, printer_model, nozzle_diameter,"
        f" slicer_filament) VALUES ('{TYPE}', 'H2C', '{{}}', 'secret')"
    )
    (part,) = run(
        presets.format("0.4"),
        presets.format("0.6"),
        "UPDATE filament_spool_types SET archived_at = now()",
    )
    assert (part["action"], part["changed"]) == ("archived", ["archived_at", "presets"])


def test_a_preset_is_told_but_not_its_copy_in_bambuddy(pg_pool: PgPool) -> None:
    (made,) = _run(
        pg_pool,
        "INSERT INTO filament_presets (name, source, blob_key, sha256)"
        " VALUES ('secret', 'manual', 'secret-key', repeat('a', 64))",
    )
    assert _facts(made)["filament_preset_id"] > 0
    copied = "UPDATE filament_presets SET bb_preset_id = 4, mirrored_sha256 = sha256"
    assert _run(pg_pool, copied) == []
    fail = (
        "UPDATE filament_presets SET mirror_error = 'secret', mirror_error_at = clock_timestamp()"
    )
    (failing,) = _run(pg_pool, fail)
    assert failing["changed"] == ["mirror_error"]
    assert _run(pg_pool, fail) == []
    (gone,) = _run(pg_pool, "UPDATE filament_presets SET deleted_at = now(), deleted_by = 'secret'")
    assert gone["action"] == "deleted"


def test_a_profile_fetch_tells_how_it_ended(pg_pool: PgPool) -> None:
    _run(pg_pool, SPOOL_TYPE)
    (start,) = _run(
        pg_pool,
        "INSERT INTO filament_profile_fetches (type_id, tdfp_id, started_by)"
        f" VALUES ('{TYPE}', 1, 'secret')",
    )
    assert _run(pg_pool, "UPDATE filament_profile_fetches SET k_values = 3") == []
    (end,) = _run(pg_pool, "UPDATE filament_profile_fetches SET status = 'partial'")
    assert [_facts(e)["status"] for e in (start, end)] == ["running", "partial"]
    assert end["type_id"] == TYPE


def test_a_sensors_alert_is_told_and_its_readings_are_not(pg_pool: PgPool) -> None:
    _run(pg_pool, PLACE)
    (made,) = _run(
        pg_pool,
        "INSERT INTO filament_location_sensors (location_id, source, kind, entity_id, name)"
        f" VALUES ('{ONE}', 'home_assistant', 'humidity', 'sensor.secret', 'secret')",
    )
    assert _facts(made)["kind"] == "location_sensor.changed"
    read = "UPDATE filament_location_sensors SET last_value = {}, last_at = clock_timestamp()"
    assert _run(pg_pool, read.format(12)) == []
    (opened,) = _run(pg_pool, read.format(60) + ", alert_open = true")
    assert _run(pg_pool, read.format(61)) == []
    (closed,) = _run(pg_pool, read.format(12) + ", alert_open = false")
    kinds = [_facts(e)["kind"] for e in (opened, closed)]
    assert kinds == ["location_sensor.alert_started", "location_sensor.alert_ended"]
    assert (opened["location_id"], opened["sensor_kind"]) == (ONE, "humidity")


def test_a_new_tag_is_one_event_and_carries_no_uid(pg_pool: PgPool) -> None:
    (made,) = _run(
        pg_pool,
        "INSERT INTO filament_tags (id, kind, tag_uid)"
        f" VALUES ('{ONE}', 'ntag_openspool', '04AABBCC')",
        "INSERT INTO filament_tag_uids (uid, tag_id, source)"
        f" VALUES ('04AABBCC', '{ONE}', 'phone') ON CONFLICT DO NOTHING",
    )
    assert (_facts(made)["filament_tag_id"], made["action"]) == (ONE, "created")
    assert "04AABBCC" not in json.dumps(made)
    seen = "UPDATE filament_tags SET last_seen_at = now(), last_seen_source = 'ams'"
    assert _run(pg_pool, seen) == []
    (read,) = _run(
        pg_pool,
        "INSERT INTO filament_tag_reads (tag_id, source, uid, location_lat, location_lon,"
        " location_at)"
        f" VALUES ('{ONE}', 'phone', '04AABBCC', 26.4, -80.1, now())",
    )
    facts = _facts(read)
    assert (facts["kind"], facts["filament_tag_id"], facts["source"]) == (
        "filament_tag.read",
        ONE,
        "phone",
    )
    assert "04AABBCC" not in json.dumps(read) and "26.4" not in json.dumps(read)


def test_a_tag_job_tells_each_state(pg_pool: PgPool) -> None:
    (asked,) = _run(
        pg_pool,
        "INSERT INTO filament_nfc_jobs (kind, records, created_by, expires_at)"
        " VALUES ('write', '[{\"text\": \"secret\"}]', 'secret', now() + interval '1 hour')",
    )
    (done,) = _run(pg_pool, "UPDATE filament_nfc_jobs SET state = 'done', result = '{}'")
    assert [(_facts(e)["job_kind"], e["state"]) for e in (asked, done)] == [
        ("write", "pending"),
        ("write", "done"),
    ]


def test_the_sync_tells_when_it_begins_to_fail_and_when_it_works_again(pg_pool: PgPool) -> None:
    def sync(error: str = "NULL", failed: int = 0, skipped: str = "NULL") -> list[str | None]:
        return [
            _facts(e)["outcome"]
            for e in _run(
                pg_pool,
                "INSERT INTO filament_bb_sync_passes (id, trigger, started_at, ended_at, error,"
                " failed, skipped) VALUES (gen_random_uuid(), 'schedule', clock_timestamp(),"
                " clock_timestamp(),"
                f" {error}, {failed}, {skipped})",
            )
        ]

    assert sync() == []
    assert sync(error="'secret'") == ["failing"]
    assert sync(failed=2) == []
    assert sync(skipped="'no_bambuddy'") == []
    assert sync(error="'secret'") == []
    assert sync() == ["working"]
    assert sync() == []


def test_the_tag_override_says_what_it_is_now(pg_pool: PgPool) -> None:
    row = "INSERT INTO filament_rfid_state (override_mode) VALUES (false) ON CONFLICT DO NOTHING"
    _run(pg_pool, row)
    state = "UPDATE filament_rfid_state SET override_mode = {}, blocked = {}"
    found = [
        [_facts(e)["state"] for e in _run(pg_pool, state.format(*to))]
        for to in (("true", "false"), ("true", "true"), ("true", "true"), ("false", "true"))
    ]
    assert found == [["on"], ["blocked"], [], ["off"]]
    assert _run(pg_pool, "UPDATE filament_rfid_state SET saved_auto_add = true") == []


def test_a_label_sheet_and_a_price_are_told(pg_pool: PgPool) -> None:
    (sheet,) = _run(
        pg_pool,
        "INSERT INTO label_sheets (name, name_key, page, width_mm, height_mm, cols, rows, top_mm,"
        " left_mm, col_gap_mm, row_gap_mm)"
        " VALUES ('secret', 'secret', 'letter', 50, 25, 2, 4, 5, 5, 0, 0)",
    )
    assert _facts(sheet)["kind"] == "label_sheet.changed"
    (price,) = _run(
        pg_pool,
        "INSERT INTO filaments (material, colour, cost_per_kg) VALUES ('PLA', '#000000', 20)",
    )
    assert _facts(price)["filament_price_id"]
    assert _run(pg_pool, "UPDATE filaments SET spool_ids = '{4}'") == []
    (dearer,) = _run(pg_pool, "UPDATE filaments SET cost_per_kg = 25")
    assert dearer["changed"] == ["cost_per_kg"]
