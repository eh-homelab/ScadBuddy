"""The events of files, links and scans (#11618), from the rows that each writer writes."""

from __future__ import annotations

import json
from typing import Any

import pytest

from scadbuddy.core.events import decode_event
from scadbuddy.flow_triggers.events import trigger_event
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


FOLDER = "INSERT INTO library_folders (id, name) OVERRIDING SYSTEM VALUE VALUES (1, 'Parts')"
FILE = (
    "INSERT INTO library_files (id, folder_id, name, size, sha256, blob_key, media_type, plates,"
    " has_thumbnail, filed, created_at, updated_at, print_subject)"
    " VALUES ({0}, NULL, 'secret name.3mf', 1, 'a', 'b{0}', 'c', '[]', false, false,"
    " now(), now(), {1})"
)


def test_a_batch_of_moved_files_is_an_event_a_file(pg_pool: PgPool) -> None:
    _folder, one, _two = _run(pg_pool, FOLDER, FILE.format(1, "NULL"), FILE.format(2, "NULL"))
    facts = _facts(one)
    assert (facts["library_file_id"], facts["action"]) == (1, "created")
    assert "secret name" not in json.dumps(one)
    moved = _run(pg_pool, "UPDATE library_files SET folder_id = 1, updated_at = now()")
    assert [(e["library_file_id"], e["library_folder_id"], e["changed"]) for e in moved] == [
        (1, 1, ["folder_id"]),
        (2, 1, ["folder_id"]),
    ]


def test_a_file_in_the_trash_is_deleted_once(pg_pool: PgPool) -> None:
    _run(pg_pool, FILE.format(1, "NULL"))
    (gone,) = _run(pg_pool, "UPDATE library_files SET deleted_at = now()")
    (back,) = _run(pg_pool, "UPDATE library_files SET deleted_at = NULL")
    assert [_facts(e)["action"] for e in (gone, back)] == ["deleted", "restored"]
    _run(pg_pool, "UPDATE library_files SET deleted_at = now()")
    assert _run(pg_pool, "DELETE FROM library_files") == []


def test_a_print_runs_own_copy_is_told_once_a_person_keeps_it(pg_pool: PgPool) -> None:
    assert _run(pg_pool, FILE.format(1, "'output:o1'")) == []
    assert _run(pg_pool, "UPDATE library_files SET deleted_at = now()") == []
    (kept,) = _run(pg_pool, "UPDATE library_files SET deleted_at = NULL, print_subject = NULL")
    assert _facts(kept)["action"] == "restored"


def test_a_copy_tells_its_start_and_its_end_and_no_reason(pg_pool: PgPool) -> None:
    (start,) = _run(
        pg_pool,
        "INSERT INTO library_copies (id, direction, request, status)"
        """ VALUES ('c1', 'in', '{"path": "secret"}', 'running')""",
    )
    assert (_facts(start)["direction"], _facts(start)["status"]) == ("in", "running")
    # Its run, and when it began, tell nothing.
    assert _run(pg_pool, "UPDATE library_copies SET run_id = 'r', started_at = now()") == []
    (end,) = _run(
        pg_pool,
        "UPDATE library_copies SET status = 'failed', error = 'secret', finished_at = now()",
    )
    assert _facts(end)["status"] == "failed"
    assert "secret" not in json.dumps([start, end])


def test_a_link_that_only_moves_in_the_list_tells_nothing(pg_pool: PgPool) -> None:
    entity = "00000000-0000-4000-8000-000000000001"
    (made,) = _run(
        pg_pool,
        f"INSERT INTO entities (id, kind, ref) VALUES ('{entity}', 'order', 'o1')",
        "INSERT INTO entity_links (entity_id, url, kind, created_by)"
        f" VALUES ('{entity}', 'https://secret.example', 'other', '{{}}')",
    )
    assert (made["kind"], made["entity_id"]) == ("link.changed", entity)
    assert "secret" not in json.dumps(made)
    assert _run(pg_pool, "UPDATE entity_links SET position = 3") == []
    (edited,) = _run(pg_pool, "UPDATE entity_links SET title = 'secret'")
    assert edited["changed"] == ["title"]


def test_a_scan_carries_no_code_and_no_place(pg_pool: PgPool) -> None:
    (scan,) = _run(
        pg_pool,
        "INSERT INTO code_scans (source, image_key, media_type, codes, lat, lon)"
        " VALUES ('app', 'k', 'image/jpeg', '[{\"text\": \"SPOOL-9\"}]', 26.4, -80.1)",
    )
    assert _facts(scan)["source"] == "app"
    assert not {"26.4", "SPOOL-9"} & set(json.dumps(scan).replace('"', " ").split())
    assert _run(pg_pool, "UPDATE code_scans SET codes = '[]'") == []


def test_a_push_tells_when_it_lands_and_when_it_begins_to_fail(pg_pool: PgPool) -> None:
    push = (
        "INSERT INTO git_remote_pushes (repository, url, attempted_at)"
        " VALUES ('models', 'https://user:key@git.example/m', now())"
    )
    (first,) = _run(pg_pool, push)
    assert _facts(first)["git_push_id"] == "models"
    assert "git.example" not in json.dumps(first)
    fail = "UPDATE git_remote_pushes SET error = 'refused by user:key', attempted_at = now()"
    (failed,) = _run(pg_pool, fail)
    assert failed["changed"] == ["error"]
    assert "refused" not in json.dumps(failed)
    assert _run(pg_pool, fail) == [], "it still fails the same way"


def test_a_folder_tells_its_move_and_its_rename_without_its_name(pg_pool: PgPool) -> None:
    folder = "INSERT INTO library_folders (id, name) VALUES ({}, 'secret')"
    made, _ = _run(pg_pool, folder.format(1), folder.format(2))
    assert (_facts(made)["library_folder_id"], _facts(made)["action"]) == (1, "created")
    (moved,) = _run(pg_pool, "UPDATE library_folders SET parent_id = 2 WHERE id = 1")
    assert (moved["parent_id"], moved["changed"]) == (2, ["parent_id"])
    (named,) = _run(pg_pool, "UPDATE library_folders SET name = 'secret 2' WHERE id = 1")
    assert named["changed"] == ["name"]
    assert _run(pg_pool, "UPDATE library_folders SET name = name") == []
    (gone,) = _run(pg_pool, "DELETE FROM library_folders WHERE id = 1")
    assert _facts(gone)["action"] == "deleted"
    assert "secret" not in json.dumps([made, moved, named, gone])


def test_a_file_that_is_linked_tells_to_what_and_not_the_note(pg_pool: PgPool) -> None:
    _run(pg_pool, FILE.format(1, "NULL"))
    (made,) = _run(
        pg_pool,
        "INSERT INTO library_file_associations (library_file_id, target, relation, created_by)"
        " VALUES (1, 'model:coaster', 'source_of', '{}')",
    )
    facts = _facts(made)
    assert facts["kind"] == "library_file.linked"
    assert (facts["library_file_id"], facts["target"], facts["relation"], facts["action"]) == (
        1,
        "model:coaster",
        "source_of",
        "created",
    )
    (noted,) = _run(pg_pool, "UPDATE library_file_associations SET note = 'secret'")
    assert noted["changed"] == ["note"]
    assert "secret" not in json.dumps(noted)
    (gone,) = _run(pg_pool, "DELETE FROM library_file_associations")
    assert _facts(gone)["action"] == "deleted"


def test_an_asset_that_is_only_used_tells_nothing(pg_pool: PgPool) -> None:
    (made,) = _run(
        pg_pool,
        "INSERT INTO assets (id, name, kind, size, created_at, last_used_at)"
        " VALUES (repeat('a', 64), 'secret', 'svg', 1, now(), now())",
    )
    assert (_facts(made)["asset_id"], _facts(made)["asset_kind"]) == ("a" * 64, "svg")
    assert _run(pg_pool, "UPDATE assets SET last_used_at = clock_timestamp()") == []
    (named,) = _run(pg_pool, "UPDATE assets SET name = 'secret 2'")
    assert named["changed"] == ["name"]
    (gone,) = _run(pg_pool, "DELETE FROM assets")
    assert _facts(gone)["action"] == "deleted"
    assert "secret" not in json.dumps([made, named, gone])


def test_a_models_parts_tell_a_new_list_and_not_who_saved_it(pg_pool: PgPool) -> None:
    (made,) = _run(
        pg_pool,
        "INSERT INTO model_part_rules (slug, lines, updated_by)"
        """ VALUES ('coaster', '[]', '{"name": "secret"}')""",
    )
    assert (_facts(made)["slug"], _facts(made)["action"]) == ("coaster", "created")
    save = """UPDATE model_part_rules SET updated_by = '{"name": "secret 2"}', updated_at = now()"""
    assert _run(pg_pool, save) == [], "the same list saved again"
    (listed,) = _run(pg_pool, save + """, lines = '[{"part_id": "secret"}]'""")
    assert listed["changed"] == ["lines"]
    assert "secret" not in json.dumps([made, listed])
