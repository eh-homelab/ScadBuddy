"""The events of the assistant and the fleet (#11621), from the rows that each writer writes.
None holds a prompt, an answer, a tool's input, a login or what a session was sent."""

from __future__ import annotations

import json
from collections.abc import Iterator
from typing import Any

import psycopg
import pytest

from scadbuddy.core.events import decode_event
from scadbuddy.flow_triggers.events import trigger_event
from scadbuddy.render.agent_migrations import migrate_agent
from tests.conftest import PgPool

pytestmark = pytest.mark.requires_postgres

CHAT = "00000000-0000-4000-8000-00000000000a"
MACHINE = "ab" * 32
MACHINE_ROW = {"id": f"'{MACHINE}'", "token_id": "'0123456789abcdef'"}


@pytest.fixture
def pool(pg_pool: PgPool, pg_conninfo: str) -> Iterator[PgPool]:
    with psycopg.connect(pg_conninfo, autocommit=True) as conn:
        migrate_agent(conn)
    yield pg_pool


def _run(pool: PgPool, *statements: str) -> list[dict[str, Any]]:
    """The events that the statements, one transaction, raise. None holds planted text."""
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
    found = [r["payload"] for r in rows]
    assert "hidden" not in json.dumps(found)
    return found


def _facts(payload: dict[str, Any]) -> dict[str, Any]:
    found = trigger_event(decode_event(json.dumps(payload)))
    assert found is not None
    return found.facts


def _needed(pool: PgPool, table: str, given: dict[str, str]) -> str:
    """An INSERT of ``given`` (SQL values), with a filler for each other column that needs one."""
    fill = {
        "uuid": "gen_random_uuid()",
        "text": "'hidden'",
        "jsonb": "'{}'",
        "timestamp with time zone": "now()",
        "bytea": "'hidden'",
        "boolean": "false",
        "ARRAY": "'{}'",
    }
    with pool.connection() as conn:
        rows = conn.execute(
            "SELECT column_name, data_type FROM information_schema.columns WHERE table_name = %s"
            " AND is_nullable = 'NO' AND column_default IS NULL AND is_identity = 'NO'",
            (table,),
        ).fetchall()
    values = {row["column_name"]: fill.get(row["data_type"], "1") for row in rows} | given
    return f"INSERT INTO {table} ({', '.join(values)}) VALUES ({', '.join(values.values())})"


def test_a_chat_is_told_when_it_waits_and_when_its_turn_ends(pool: PgPool) -> None:
    chat = {"id": f"'{CHAT}'", "status": "'running'", "origin": "'chat'"}
    assert _run(pool, _needed(pool, "ai_sessions", chat)) == []
    (waits,) = _run(pool, "UPDATE ai_sessions SET status = 'waiting_input'")
    assert _run(pool, "UPDATE ai_sessions SET status = 'running', title = 'hidden'") == []
    (ended,) = _run(pool, "UPDATE ai_sessions SET status = 'idle'")
    assert _run(pool, "UPDATE ai_sessions SET turns = turns + 1") == []
    assert [(_facts(e)["kind"], _facts(e)["status"]) for e in (waits, ended)] == [
        ("chat.waiting", "waiting_input"),
        ("chat.settled", "idle"),
    ]
    assert _facts(waits)["chat_id"] == CHAT


def test_a_login_tells_its_state_but_no_refresh_or_lease(pool: PgPool) -> None:
    login = {"id": "'c1'", "kind": "'claude_login'", "status": "'active'", "scope": "'fleet'"}
    (made,) = _run(pool, _needed(pool, "ai_credentials", login))
    assert (made["ai_credential_id"], made["state"]) == ("c1", "active")
    refresh = (
        "UPDATE ai_credentials SET secret_sealed = 'x', dek_sealed = 'x', epoch = epoch + 1,"
        " last_used_at = now(), lease_epoch = lease_epoch + 1"
    )
    assert _run(pool, refresh) == []
    (limited,) = _run(
        pool, "UPDATE ai_credentials SET status = 'cooling_down', cooldown_until = now()"
    )
    assert _facts(limited)["state"] == "cooling_down"


def test_a_setting_a_token_and_a_channel_are_named_without_their_secrets(pool: PgPool) -> None:
    (setting,) = _run(pool, _needed(pool, "ai_settings", {"key": "'k'", "value": "'\"hidden\"'"}))
    assert setting["ai_setting_id"] == "k"
    (token,) = _run(
        pool, _needed(pool, "ai_mcp_tokens", {"tier": "'read'", "token_hash": "repeat('ab', 32)"})
    )
    assert _facts(token)["tier"] == "read"
    (channel,) = _run(pool, _needed(pool, "ai_notify_channels", {"kind": "'ntfy'"}))
    assert _facts(channel)["channel_kind"] == "ntfy"
    (failing,) = _run(pool, "UPDATE ai_notify_channels SET last_error = 'hidden'")
    assert failing["changed"] == ["last_error"]
    assert _run(pool, "UPDATE ai_notify_channels SET last_sent_at = now()") == []


def test_a_fleet_session_is_told_when_it_starts_and_ends_and_not_at_each_heartbeat(
    pool: PgPool,
) -> None:
    machine = _needed(pool, "fleet_machines", MACHINE_ROW)
    host = {"session_id": f"'{CHAT}'", "machine_id": f"'{MACHINE}'", "live": "true"}
    host |= {"pid": "1", "proc_start": "'1'", "cwd": "'hidden'"}
    _run(pool, _needed(pool, "fleet_session_owners", {"session_id": f"'{CHAT}'"}))
    joined, started = _run(pool, machine, _needed(pool, "fleet_session_hosts", host))
    assert (joined["kind"], joined["fleet_machine_id"]) == ("fleet_machine.changed", MACHINE)
    assert (started["kind"], started["fleet_session_id"]) == ("fleet_session.started", CHAT)
    beat = "UPDATE fleet_session_hosts SET last_seen = now(), status = 'busy', cwd = 'hidden'"
    assert _run(pool, beat, "UPDATE fleet_machines SET last_seen = now()") == []
    (ended,) = _run(pool, "UPDATE fleet_session_hosts SET live = false")
    (again,) = _run(pool, "UPDATE fleet_session_hosts SET live = true")
    assert [_facts(e)["kind"] for e in (ended, again)] == [
        "fleet_session.ended",
        "fleet_session.started",
    ]
    (archived,) = _run(pool, "UPDATE fleet_session_hosts SET archived_at = now()")
    (back,) = _run(pool, "UPDATE fleet_session_hosts SET archived_at = NULL")
    assert [_facts(e)["action"] for e in (archived, back)] == ["archived", "restored"]


def test_a_command_is_told_without_its_text_and_a_screen_read_is_not(pool: PgPool) -> None:
    command = {"kind": "'send'", "session_id": f"'{CHAT}'", "state": "'pending'"}
    machine = _needed(pool, "fleet_machines", MACHINE_ROW)
    _run(pool, machine)
    command["machine_id"] = f"'{MACHINE}'"
    (sent,) = _run(pool, _needed(pool, "fleet_machine_commands", {**command, "text": "'hidden'"}))
    facts = _facts(sent)
    assert (facts["command_kind"], facts["state"], facts["session_id"]) == ("send", "pending", CHAT)
    read = {**command, "kind": "'capture'"}
    assert _run(pool, _needed(pool, "fleet_machine_commands", read)) == []
