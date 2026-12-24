"""Service credentials (#4975 phase 4, spec 2026-11-01 §7.1, §7.2): issue and rotation,
verification by hash, the sealed hand-off through each caller's view, revocation, and
the gate's bearer lookup."""

from __future__ import annotations

import os
import threading
import time
from collections.abc import Callable
from datetime import UTC, datetime, timedelta

import psycopg
import pytest

from scadbuddy.auth.gate import AuthGate, caller_of
from scadbuddy.auth.models import ANONYMOUS, Service
from scadbuddy.auth.service_credentials import (
    LIFETIME,
    REREAD_MIN_SECONDS,
    ROTATE_BEFORE,
    SCOPES,
    TOUCH_TIMEOUT_MS,
    InProcessProvider,
    ServiceCredentialStore,
    TokenReader,
    _insert,
    aad,
)
from scadbuddy.core.secrets import Kek
from scadbuddy.render.pg_store import MIGRATIONS_DIR
from tests.conftest import PgPool

pytestmark = pytest.mark.requires_postgres

KEK = Kek("k1", os.urandom(32))


@pytest.fixture
def store(pg_pool: PgPool) -> ServiceCredentialStore:
    return ServiceCredentialStore(pg_pool)


def _token(pg_conninfo: str, caller: str = "agent", kek: Kek = KEK) -> str:
    token = TokenReader(caller, pg_conninfo, kek).token()  # type: ignore[arg-type]
    assert token is not None
    return token


def test_rotation_issues_one_per_caller_and_again_only_when_due(
    store: ServiceCredentialStore,
) -> None:
    now = datetime.now(UTC)
    assert len(store.rotate_due(KEK, now=now)) == 1
    assert store.rotate_due(KEK, now=now + LIFETIME - ROTATE_BEFORE - timedelta(hours=1)) == []
    assert len(store.rotate_due(KEK, now=now + LIFETIME - ROTATE_BEFORE + timedelta(hours=1))) == 1
    # A new KEK: the callers could not open the old ones, so new ones at once.
    assert len(store.rotate_due(Kek("k2", os.urandom(32)), now=now)) == 1
    assert {c.caller for c in store.list()} == {"agent"}


def test_new_scopes_mint_at_once_and_an_invalidated_reader_takes_them(
    store: ServiceCredentialStore, pg_conninfo: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#5298: a release that changes a caller's scopes mints it a credential with them at
    the API's start, not when the old one is due; the old one stays live for the old pods
    of the roll, and a reader refused with the old one reads the new one."""
    now = datetime.now(UTC)
    with monkeypatch.context() as patched:
        patched.setitem(SCOPES, "agent", frozenset({"api"}))
        store.rotate_due(KEK, now=now)
    clock = [0.0]
    reader = TokenReader("agent", pg_conninfo, KEK, clock=lambda: clock[0])
    old = reader.token()
    assert old is not None
    assert store.resolve(old) == Service("agent", frozenset({"api"}))

    # Minted at the same instant, so it expires with the old one: the later-created wins.
    (minted,) = store.rotate_due(KEK, now=now)
    assert [c.caller for c in store.list() if c.id == minted] == ["agent"]
    assert store.rotate_due(KEK, now=now) == []
    assert store.resolve(old) == Service("agent", frozenset({"api"}))

    reader.invalidate(old)
    clock[0] = REREAD_MIN_SECONDS - 0.1
    assert reader.token() == old
    clock[0] = REREAD_MIN_SECONDS
    new = reader.token()
    assert new is not None and new != old
    assert store.resolve(new) == Service("agent", SCOPES["agent"])


def test_a_caller_reads_its_token_and_the_api_verifies_it(
    store: ServiceCredentialStore, pg_conninfo: str, pg_pool: PgPool
) -> None:
    store.rotate_due(KEK)
    token = _token(pg_conninfo, "agent")
    assert token.startswith("sbsvc_")
    assert store.resolve(token) == Service("agent", SCOPES["agent"])
    # Stored as its hash; the sealed copy opens only under its own row's AAD.
    with pg_pool.connection() as conn:
        rows = conn.execute("SELECT * FROM service_credentials").fetchall()
    assert all(token not in {str(v) for v in row.values()} for row in rows)
    assert aad("x", "print", ["b", "a"]) == "service_credentials|x|print|a,b"
    assert store.resolve(token.replace("sbsvc_", "sbsvc_0", 1)[:-1]) is None
    assert TokenReader("agent", pg_conninfo, None).token() is None


def test_revoked_or_expired_is_refused(store: ServiceCredentialStore, pg_conninfo: str) -> None:
    store.rotate_due(KEK)
    token = _token(pg_conninfo)
    assert store.resolve(token, now=datetime.now(UTC) + LIFETIME + timedelta(seconds=1)) is None
    (agent,) = [c for c in store.list() if c.caller == "agent"]
    assert store.revoke(agent.id) == "agent"
    assert store.resolve(token) is None
    assert store.revoke(agent.id) is None
    assert not [c for c in store.list() if c.caller == "agent" and c.revoked_at is None]


def _after(
    start: threading.Barrier, run: Callable[[], object], errors: list[BaseException]
) -> None:
    """Runs ``run`` once both threads are ready; records what it raised, which a thread
    would otherwise only print."""
    try:
        start.wait()
        run()
    except BaseException as error:
        errors.append(error)


def test_a_revoke_and_the_rotation_replace_once(store: ServiceCredentialStore) -> None:
    """#5393: the prune Schedule's rotation and a revoke's replacement, at once, leave
    one live credential, not one each."""
    store.rotate_due(KEK)
    for _ in range(20):
        for credential in store.list():
            if credential.caller == "agent":
                store.revoke(credential.id)
        start = threading.Barrier(2)
        errors: list[BaseException] = []
        threads = [
            threading.Thread(target=_after, args=(start, lambda: store.rotate_due(KEK), errors)),
            threading.Thread(
                target=_after,
                args=(start, lambda: store.replace_if_none(KEK, "agent"), errors),
            ),
        ]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        assert errors == []
        live = [c for c in store.list() if c.caller == "agent" and c.revoked_at is None]
        assert len(live) == 1


def test_last_used_is_recorded(store: ServiceCredentialStore, pg_conninfo: str) -> None:
    store.rotate_due(KEK)
    store.resolve(_token(pg_conninfo, "agent"))
    (agent,) = [c for c in store.list() if c.caller == "agent"]
    assert agent.last_used_at is not None


def test_a_credential_being_touched_resolves_at_once(
    store: ServiceCredentialStore, pg_conninfo: str
) -> None:
    """#10433: the last-use write never waits for the row: a lookup that queued behind other
    requests' writes ran out of time and its route answered 401."""
    store.rotate_due(KEK)
    token = _token(pg_conninfo, "agent")
    (agent,) = [c for c in store.list() if c.caller == "agent"]
    with psycopg.connect(pg_conninfo) as other:
        other.execute("SELECT 1 FROM service_credentials WHERE id = %s FOR UPDATE", (agent.id,))
        started = time.monotonic()
        service = store.resolve(token)
        took = time.monotonic() - started
        assert service is not None and service.caller == "agent"
        assert took < 1.0, took
        other.rollback()
    (agent,) = [c for c in store.list() if c.caller == "agent"]
    assert agent.last_used_at is None
    store.resolve(token)
    (agent,) = [c for c in store.list() if c.caller == "agent"]
    assert agent.last_used_at is not None


def test_a_last_use_write_that_cannot_finish_gives_up(
    store: ServiceCredentialStore, pg_conninfo: str, caplog: pytest.LogCaptureFixture
) -> None:
    """A table lock `SKIP LOCKED` cannot skip (SHARE lets the lookup's SELECT through and
    stops its UPDATE): the write gives up after `TOUCH_TIMEOUT_MS` and the credential still
    passes. The lock is released after `held` seconds, so a write with no bound fails the
    timing assertion instead of hanging the test."""
    store.rotate_due(KEK)
    token = _token(pg_conninfo, "agent")
    held = 5.0
    with psycopg.connect(pg_conninfo) as other:
        other.execute("LOCK TABLE service_credentials IN SHARE MODE")
        release = threading.Timer(held, other.rollback)
        release.start()
        try:
            started = time.monotonic()
            service = store.resolve(token)
            took = time.monotonic() - started
        finally:
            release.cancel()
            other.rollback()
    assert service is not None and service.caller == "agent"
    assert TOUCH_TIMEOUT_MS / 1000 <= took < held - 1, took
    assert "a service credential's last use was not written" in caplog.text
    (agent,) = [c for c in store.list() if c.caller == "agent"]
    assert agent.last_used_at is None


async def test_the_gate_resolves_a_bearer_credential(
    store: ServiceCredentialStore, pg_conninfo: str
) -> None:
    store.rotate_due(KEK)
    token = _token(pg_conninfo, "agent")
    seen = []

    async def app(scope: dict[str, object], receive: object, send: object) -> None:
        seen.append(caller_of(scope))

    gate = AuthGate(app, sessions=lambda: None, credentials=lambda: store)  # type: ignore[arg-type,return-value]
    for header in (f"Bearer {token}", "Bearer sbsvc_0000000000000000." + "a" * 43):
        scope = {"type": "http", "headers": [(b"authorization", header.encode())]}
        await gate(scope, None, None)  # type: ignore[arg-type]
    assert seen == [Service("agent", SCOPES["agent"]), ANONYMOUS]


def test_a_retired_callers_sealed_credential_is_revoked_and_never_minted(
    store: ServiceCredentialStore, pg_pool: PgPool
) -> None:
    """#5298: the projects worker exchanges its credential and reads no view, so a sealed
    `projects` credential is a live secret nothing needs: the API revokes it at start and
    mints none; its exchanged ones still work."""
    with pg_pool.connection() as conn:
        _insert(conn, KEK, "projects", datetime.now(UTC))
    assert store.revoke_retired_legacy() == 1
    assert store.revoke_retired_legacy() == 0
    store.rotate_due(KEK)
    assert [c for c in store.list() if c.caller == "projects" and c.revoked_at is None] == []
    assert store.replace_if_none(KEK, "projects") is None
    issued = store.issue("projects", "inprocess", rate_limited=False)
    assert store.resolve(issued.token) == Service(
        "projects", SCOPES["projects"], credential_id=issued.credential_id
    )


def test_the_api_mints_an_inventory_credential_in_process(store: ServiceCredentialStore) -> None:
    token = InProcessProvider("inventory", lambda: store).token()
    assert token is not None
    service = store.resolve(token)
    assert service == Service("inventory", frozenset({"crud.inventory"}))


def test_ended_credentials_are_kept_as_the_retention_says(store: ServiceCredentialStore) -> None:
    """#8539: ``None`` keeps the defaults (a day for an exchanged one), ``0`` keeps every
    one, and a number of days applies to both kinds."""
    now = datetime.now(UTC)
    store.issue("render", "k8s", pod_name="p", pod_uid="u", rate_limited=False, now=now)
    store.rotate_due(KEK, now=now)
    # The exchanged one ended 15 minutes after it was made; the sealed one lives 30 days.
    two_days = now + timedelta(days=2)
    assert store.delete_ended(0, now=two_days + LIFETIME) == 0
    assert {c.caller for c in store.list()} == {"render", "agent"}
    assert store.delete_ended(3, now=two_days) == 0
    assert store.delete_ended(None, now=two_days) == 1
    assert {c.caller for c in store.list()} == {"agent"}
    assert store.delete_ended(3, now=now + LIFETIME + timedelta(days=2)) == 0
    assert store.delete_ended(3, now=now + LIFETIME + timedelta(days=4)) == 1
    assert store.list() == []


def test_only_a_service_account_proves_the_fleet_rotator(store: ServiceCredentialStore) -> None:
    """#8367: core takes a `fleet-rotator` credential for the in-cluster worker's, so the
    table refuses one for a bootstrap secret, also from a replica of an older version."""
    worker = store.issue("fleet-rotator", "k8s", pod_name="worker-1", pod_uid="uid-1")
    assert store.resolve(worker.token) == Service("fleet-rotator", SCOPES["fleet-rotator"])
    with pytest.raises(psycopg.errors.CheckViolation):
        store.issue("fleet-rotator", "bootstrap")


def test_the_migration_revokes_a_live_machine_proof(
    store: ServiceCredentialStore, pg_pool: PgPool
) -> None:
    migration = MIGRATIONS_DIR / "20261224T1520Z_retire_machine_proofs.sql"
    # The database has the migration already: without its CHECK it is as one before it.
    with pg_pool.connection() as conn:
        conn.execute(
            "ALTER TABLE service_credentials DROP CONSTRAINT service_credentials_no_rotator_secret"
        )
    machine = store.issue("fleet-rotator", "bootstrap")
    # Refused also before the migration has run.
    assert store.resolve(machine.token) is None
    worker = store.issue("fleet-rotator", "k8s", pod_name="worker-1", pod_uid="uid-1")
    render = store.issue("render", "bootstrap")
    with pg_pool.connection() as conn:
        conn.execute(migration.read_text())
    live = {row.id for row in store.list() if row.revoked_at is None}
    assert live == {worker.credential_id, render.credential_id}
    assert store.resolve(machine.token) is None
