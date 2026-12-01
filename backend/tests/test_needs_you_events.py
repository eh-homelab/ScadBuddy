"""#9258: a write that may change a "Needs you" list publishes `needs_you.changed` for that
list, from a trigger at commit, once per transaction, whoever the writer is
(`migrations/*_needs_you_flow_events.sql`, `*_needs_you_filament_events.sql`)."""

from __future__ import annotations

import uuid
from collections.abc import Iterator
from datetime import UTC, datetime, timedelta

import pytest

from scadbuddy.core.events import NeedsYouChanged, decode_event
from scadbuddy.filament import homes
from scadbuddy.filament.locations import LocationStore
from scadbuddy.filament.spools import FilamentSpoolStore
from scadbuddy.filament.unknown_tray_rows import clear_on, note_on
from scadbuddy.flow_triggers.models import ScheduleTiming, Trigger
from scadbuddy.flow_triggers.store import TriggerStore
from scadbuddy.flows.grants import GrantRule, GrantSpec
from scadbuddy.render.projection import JobProjection
from tests.conftest import PgPool
from tests.filament.test_homes import _ask, _place, _spool
from tests.filament.test_unknown_tray_rows import _printer, _seen

pytestmark = pytest.mark.requires_postgres

T0 = datetime(2026, 12, 1, 6, 0, tzinfo=UTC)
BROWSER = {"kind": "browser"}


def _newest(pool: PgPool) -> int:
    with pool.connection() as conn:
        row = conn.execute("SELECT coalesce(max(seq), 0) AS seq FROM events").fetchone()
    assert row is not None
    return int(row["seq"])


def _published(pool: PgPool, after: int) -> list[str]:
    """The sources of the `needs_you.changed` events logged after `after`, decoded as the
    bus decodes them."""
    with pool.connection() as conn:
        rows = conn.execute(
            "SELECT payload::text AS payload FROM events"
            " WHERE kind = 'needs_you.changed' AND seq > %s ORDER BY seq",
            (after,),
        ).fetchall()
    out: list[str] = []
    for row in rows:
        event = decode_event(row["payload"])
        assert isinstance(event, NeedsYouChanged)
        out.append(event.source)
    return out


def test_a_spool_asked_about_its_home_and_its_answer_each_publish(pg_pool: PgPool) -> None:
    box = _place(pg_pool, "Box N", "Dry box", 1)
    spool, other = _spool(pg_pool), _spool(pg_pool)
    LocationStore(pg_pool).move(spool, box, actor="ann")
    before = _newest(pg_pool)
    _ask(pg_pool, spool)
    assert _published(pg_pool, before) == ["home_returns"]
    before = _newest(pg_pool)
    homes.move(
        FilamentSpoolStore(pg_pool),
        other,
        box,
        if_occupied="refuse",
        answers=spool,
        expected_occupant_id=None,
        expected_location_id=None,
        check_location=False,
        actor="ann",
    )
    assert _published(pg_pool, before) == ["home_returns"]


def test_a_spool_write_that_touches_no_home_publishes_nothing(pg_pool: PgPool) -> None:
    spool = _spool(pg_pool)
    before = _newest(pg_pool)
    with pg_pool.connection() as conn:
        conn.execute("UPDATE filament_spools SET grams_left = 5 WHERE id = %s", (spool,))
    assert _published(pg_pool, before) == []


def test_one_transaction_publishes_once_per_list(pg_pool: PgPool) -> None:
    box = _place(pg_pool, "Box O", "Dry box", 1)
    first, second = _spool(pg_pool), _spool(pg_pool)
    for spool in (first, second):
        with pg_pool.connection() as conn:
            conn.execute(
                "UPDATE filament_spools SET home_location_id = %s WHERE id = %s", (box, spool)
            )
    before = _newest(pg_pool)
    with pg_pool.connection() as conn, conn.transaction():
        conn.execute(
            "UPDATE filament_spools SET location_id = NULL, home_asked_at = %s WHERE id = ANY(%s)",
            (T0, [first, second]),
        )
        conn.execute("UPDATE filament_spools SET home_asked_at = %s WHERE id = %s", (T0, first))
    assert _published(pg_pool, before) == ["home_returns"]


def test_a_rolled_back_write_publishes_nothing(pg_pool: PgPool) -> None:
    spool = _spool(pg_pool)
    before = _newest(pg_pool)
    with pg_pool.connection() as conn:
        conn.execute("BEGIN")
        conn.execute("UPDATE filament_spools SET home_asked_at = %s WHERE id = %s", (T0, spool))
        conn.execute("ROLLBACK")
    assert _published(pg_pool, before) == []


def test_an_unknown_tray_publishes_when_noted_changed_or_cleared(pg_pool: PgPool) -> None:
    pid = _printer(pg_pool)
    before = _newest(pg_pool)
    with pg_pool.connection() as conn:
        note_on(conn, pid, _seen(), T0)
    assert _published(pg_pool, before) == ["unknown_trays"]
    # The same report again moves nothing, so it announces nothing.
    before = _newest(pg_pool)
    with pg_pool.connection() as conn:
        note_on(conn, pid, _seen(), T0 + timedelta(seconds=5))
    assert _published(pg_pool, before) == []
    before = _newest(pg_pool)
    with pg_pool.connection() as conn:
        clear_on(conn, pid, 0, 1)
    assert _published(pg_pool, before) == ["unknown_trays"]


@pytest.fixture
def triggers(pg_conninfo: str) -> Iterator[TriggerStore]:
    jobs = JobProjection(pg_conninfo, pool_size=4)
    jobs.open()
    try:
        yield TriggerStore(jobs.pool)
    finally:
        jobs.close()


def _trigger() -> Trigger:
    return Trigger.model_validate(
        {
            "id": str(uuid.uuid4()),
            "name": "swap",
            "definition_id": str(uuid.uuid4()),
            "kind": "schedule",
            "schedule": ScheduleTiming(interval_s=3600),
            "overlap": "skip",
            "paused": False,
            "created_by": BROWSER,
            "created_at": datetime.now(UTC),
        }
    )


async def test_a_standing_grant_request_and_its_decision_each_publish(
    triggers: TriggerStore, pg_pool: PgPool
) -> None:
    trigger = await triggers.insert(_trigger())
    spec = GrantSpec(
        expires_at=datetime.now(UTC) + timedelta(days=1), rules=[GrantRule(fn="arrange")]
    )
    before = _newest(pg_pool)
    assert await triggers.attach_grant(trigger.id, spec, "requested", BROWSER, None)
    assert _published(pg_pool, before) == ["flow_grants"]
    before = _newest(pg_pool)
    assert await triggers.decline_grant(trigger.id)
    assert _published(pg_pool, before) == ["flow_grants"]
