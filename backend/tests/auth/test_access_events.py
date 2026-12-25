"""The events of sign-ins, tokens, devices, settings, payments and flow triggers (#11619,
#11620). They hold ids and names, never a secret, a hash, an address or a value."""

from __future__ import annotations

import json
from typing import Any

import pytest

from scadbuddy.core.event_kinds import RowFacts, event_kinds
from scadbuddy.core.events import decode_event
from scadbuddy.flow_triggers.events import trigger_event
from tests.conftest import PgPool

pg = pytest.mark.requires_postgres

#: Every fact that a kind of this group may carry, beside `action` and `changed`. A new one is
#: added here only when it cannot hold a secret, a person's address or name, or a value.
ALLOWED: dict[str, set[str]] = {
    "auth.signed_in": {"session_kind"},
    "auth.break_glass_code": {"step"},
    "auth.login_changed": {"step"},
    "setting.changed": {"setting_id"},
    "access_token.changed": {"access_token_id", "scope"},
    "service_caller.suspended": {"service_caller_id"},
    "device.changed": {"device_id"},
    "payment_provider.changed": {"payment_provider_id"},
    "bank_link.changed": {"bank_link_id"},
    "mail_server.changed": {"mail_server_id"},
    "storefront_account.changed": {"storefront_account_id", "customer_id"},
    "storefront_mail.sent": {"storefront_mail_id", "order_id", "template"},
    "storefront_mail.failed": {"storefront_mail_id", "order_id", "template"},
    "order_link.changed": {"order_link_id", "order_id"},
    "flow_trigger.changed": {"flow_trigger_id", "definition_id"},
}


@pytest.mark.parametrize("kind", sorted(ALLOWED))
def test_a_kind_carries_only_the_facts_it_may(kind: str) -> None:
    facts = event_kinds()[kind].facts
    assert facts is not None
    assert set(facts.model_fields) - set(RowFacts.model_fields) == ALLOWED[kind]


def test_a_sign_in_or_a_setting_kind_is_in_the_list() -> None:
    area = {k for k, spec in event_kinds().items() if spec.area == "Settings and sign-in"}
    assert sorted(area - set(ALLOWED) - {"price_settings.changed"}) == []


def _run(pool: PgPool, *statements: str) -> list[dict[str, Any]]:
    """The events that the statements, one transaction, raise. None holds a planted secret."""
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
    assert "hidden" not in json.dumps(found) and "example.com" not in json.dumps(found)
    return found


def _facts(payload: dict[str, Any]) -> dict[str, Any] | None:
    found = trigger_event(decode_event(json.dumps(payload)))
    return None if found is None else found.facts


SESSION = (
    "INSERT INTO auth_sessions (id_hash, principal, issuer, subject, name, email, kind,"
    " created_at, last_seen_at, idle_expires_at, absolute_expires_at, client_address)"
    " VALUES (decode('{0}', 'hex'), 'hidden', 'hidden', 'hidden', 'hidden', 'a@example.com',"
    " '{1}', now(), now(), now(), now(), 'hidden')"
)


@pg
def test_a_sign_in_says_how_and_not_who(pg_pool: PgPool) -> None:
    (event,) = _run(pg_pool, SESSION.format("01" * 32, "login"))
    assert _facts(event) == {"kind": "auth.signed_in", "session_kind": "login"}
    assert "01" * 8 not in json.dumps(event), "the row's key is a hash of the token"
    assert _run(pg_pool, SESSION.format("02" * 32, "delegated")) == []
    assert _run(pg_pool, "UPDATE auth_sessions SET last_seen_at = now()") == []


@pg
def test_a_break_glass_code_is_told_when_made_and_when_used(pg_pool: PgPool) -> None:
    (made,) = _run(
        pg_pool,
        "INSERT INTO auth_break_glass_codes (code_hash, created_at, expires_at)"
        " VALUES (decode(repeat('ab', 32), 'hex'), now(), now())",
    )
    (used,) = _run(pg_pool, "UPDATE auth_break_glass_codes SET used_at = now()")
    assert [made["step"], used["step"]] == ["made", "used"]
    assert "abab" not in json.dumps([made, used])


@pg
def test_a_setting_is_named_without_its_value(pg_pool: PgPool) -> None:
    (event,) = _run(pg_pool, "INSERT INTO settings (name, value) VALUES ('x_key', '\"hidden\"')")
    assert (event["setting_id"], event["action"]) == ("x_key", "created")
    assert _run(pg_pool, "UPDATE settings SET updated_at = now() WHERE name = 'x_key'") == []


@pg
def test_a_token_is_told_when_made_and_revoked_but_not_used(pg_pool: PgPool) -> None:
    (made,) = _run(
        pg_pool,
        "INSERT INTO personal_access_tokens (id, principal, name, scope, token_hash, created_at,"
        " expires_at) VALUES ('t1', 'hidden', 'hidden', 'read', decode(repeat('ab', 32), 'hex'),"
        " now(), now())",
    )
    assert (made["access_token_id"], made["scope"]) == ("t1", "read")
    assert _run(pg_pool, "UPDATE personal_access_tokens SET last_used_at = now()") == []
    (revoked,) = _run(pg_pool, "UPDATE personal_access_tokens SET revoked_at = now()")
    assert revoked["changed"] == ["revoked_at"]
    assert "abab" not in json.dumps([made, revoked])


@pg
def test_a_provider_whose_calls_fail_says_so_once(pg_pool: PgPool) -> None:
    (made,) = _run(
        pg_pool,
        "INSERT INTO payment_credentials (id, provider, account_label, settings, secret_sealed,"
        " dek_sealed, kek_id, is_default, connected_at)"
        " VALUES ('p', 'stripe', 'hidden', '{}', 'hidden', 'x', 'k', true, now())",
    )
    assert made["payment_provider_id"] == "stripe"
    fail = (
        "UPDATE payment_credentials SET last_webhook_error = 'signature',"
        " last_webhook_error_at = clock_timestamp()"
    )
    (failing,) = _run(pg_pool, fail)
    assert failing["changed"] == ["last_webhook_error"]
    assert _run(pg_pool, fail) == []


MAIL = (
    "INSERT INTO storefront_mail (to_address, template, context, next_attempt_at)"
    " VALUES ('a@example.com', '{}', '{{\"code\": \"hidden\"}}', now())"
)


@pg
def test_a_mail_given_up_is_told_but_no_sign_in_code(pg_pool: PgPool) -> None:
    give_up = "UPDATE storefront_mail SET failed_at = now(), last_error = 'hidden'"
    assert _run(pg_pool, MAIL.format("sign_in_code"), give_up) == []
    assert _run(pg_pool, "DELETE FROM storefront_mail", MAIL.format("shipped")) == []
    (failed,) = _run(pg_pool, give_up)
    facts = _facts(failed)
    assert facts is not None
    assert (facts["kind"], facts["template"]) == ("storefront_mail.failed", "shipped")


@pg
def test_a_fired_trigger_is_on_the_bus_and_starts_no_flow(pg_pool: PgPool) -> None:
    claim = (
        "INSERT INTO flow_trigger_fires (trigger_id, fire_key, run_id, outcome)"
        " VALUES ('t', 'k', 'r', 'pending')"
    )
    assert _run(pg_pool, claim) == []
    assert _run(pg_pool, "UPDATE flow_trigger_fires SET outcome = 'admitted'") == []
    (fired,) = _run(pg_pool, "UPDATE flow_trigger_fires SET outcome = 'started'")
    assert (fired["flow_trigger_id"], fired["outcome"]) == ("t", "started")
    assert _facts(fired) is None, "or a flow could start itself for ever"
    assert _run(pg_pool, "UPDATE flow_trigger_fires SET outcome = 'started'") == []


@pg
def test_a_listing_says_when_it_goes_live_and_when_it_is_taken_down(pg_pool: PgPool) -> None:
    (made,) = _run(
        pg_pool,
        "INSERT INTO storefront_listings (id, source, slug, commit, title, description, position,"
        " published, params, fixed, colours, media_ids, media, one_material, materials, inputs)"
        " VALUES ('l1', 'template', 'coaster', repeat('a', 40), 'hidden', '', 0, false, '[]', '{}',"
        " '{}', '{}', '[]', false, '{}', '[]')",
    )
    assert (made["kind"], made["slug"]) == ("listing.changed", "coaster")
    live = _run(pg_pool, "UPDATE storefront_listings SET published = true, snapshot = '{}'")
    down = _run(pg_pool, "UPDATE storefront_listings SET published = false, snapshot = NULL")
    assert {e["kind"] for e in live} == {"listing.changed", "listing.published"}
    assert {e["kind"] for e in down} == {"listing.changed", "listing.unpublished"}
    assert _run(pg_pool, "UPDATE storefront_listings SET position = 3") == []
