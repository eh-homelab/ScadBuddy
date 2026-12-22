"""#9258: a write that may change a "Needs you" list publishes `needs_you.changed` for that
list, from a trigger at commit, once per transaction, whoever the writer is
(`migrations/*_needs_you_*.sql`)."""

from __future__ import annotations

import uuid
from collections.abc import Iterator
from datetime import UTC, datetime, timedelta

import pytest

from scadbuddy.core.events import NeedsYouChanged, decode_event
from scadbuddy.filament import homes, ledger
from scadbuddy.filament.locations import LocationStore
from scadbuddy.filament.spools import FilamentSpoolStore
from scadbuddy.filament.unknown_tray_rows import clear_on, note_on
from scadbuddy.flow_triggers.models import ScheduleTiming, Trigger
from scadbuddy.flow_triggers.store import TriggerStore
from scadbuddy.flows.grants import GrantRule, GrantSpec
from scadbuddy.flows.store import FlowStore
from scadbuddy.render.projection import JobProjection
from tests.conftest import PgPool
from tests.filament.test_homes import _ask, _place, _spool
from tests.filament.test_unknown_tray_rows import _printer, _seen
from tests.flows.test_grant_store import run_row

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


def test_a_printer_rename_publishes_while_an_unknown_tray_names_it(pg_pool: PgPool) -> None:
    pid = _printer(pg_pool)
    other = _printer(pg_pool, serial="01P00A000000002", name="X1C")
    with pg_pool.connection() as conn:
        note_on(conn, pid, _seen(), T0)
    before = _newest(pg_pool)
    with pg_pool.connection() as conn:
        conn.execute("UPDATE printers SET name = 'H2C two' WHERE id = %s", (pid,))
    assert _published(pg_pool, before) == ["unknown_trays"]
    # A printer that no unknown tray names publishes nothing.
    before = _newest(pg_pool)
    with pg_pool.connection() as conn:
        conn.execute("UPDATE printers SET name = 'X1C two' WHERE id = %s", (other,))
    assert _published(pg_pool, before) == []


def test_a_tray_place_rename_publishes_while_its_tray_is_unknown(pg_pool: PgPool) -> None:
    pid = _printer(pg_pool)
    places = LocationStore(pg_pool)
    unknown = places.ensure_ams(pid, 0, 1, label="AMS-A slot 1")
    known = places.ensure_ams(pid, 0, 2, label="AMS-A slot 2")
    with pg_pool.connection() as conn:
        note_on(conn, pid, _seen(1), T0)
    before = _newest(pg_pool)
    with pg_pool.connection() as conn:
        conn.execute(
            "UPDATE filament_locations SET name = 'Left slot 1' WHERE id = %s", (unknown.id,)
        )
    assert _published(pg_pool, before) == ["unknown_trays"]
    # A tray place with no unknown tray and no spool publishes nothing.
    before = _newest(pg_pool)
    with pg_pool.connection() as conn:
        conn.execute(
            "UPDATE filament_locations SET name = 'Left slot 2' WHERE id = %s", (known.id,)
        )
    assert _published(pg_pool, before) == []


def test_a_new_or_archived_spool_publishes_while_an_unknown_tray_waits(pg_pool: PgPool) -> None:
    # With no unknown tray, a new spool is no candidate for one.
    before = _newest(pg_pool)
    _spool(pg_pool)
    assert _published(pg_pool, before) == []
    pid = _printer(pg_pool)
    with pg_pool.connection() as conn:
        note_on(conn, pid, _seen(), T0)
    before = _newest(pg_pool)
    spool = _spool(pg_pool)
    assert _published(pg_pool, before) == ["unknown_trays"]
    before = _newest(pg_pool)
    with pg_pool.connection() as conn:
        conn.execute("UPDATE filament_spools SET archived_at = %s WHERE id = %s", (T0, spool))
    assert _published(pg_pool, before) == ["unknown_trays"]


def test_a_spool_move_publishes_while_an_unknown_tray_waits(pg_pool: PgPool) -> None:
    box = _place(pg_pool, "Box S", "Dry box", 2)
    spool = _spool(pg_pool)
    # With no unknown tray, a move changes no list.
    before = _newest(pg_pool)
    with pg_pool.connection() as conn:
        conn.execute("UPDATE filament_spools SET location_id = %s WHERE id = %s", (box, spool))
    assert _published(pg_pool, before) == []
    pid = _printer(pg_pool)
    with pg_pool.connection() as conn:
        note_on(conn, pid, _seen(), T0)
    before = _newest(pg_pool)
    with pg_pool.connection() as conn:
        conn.execute("UPDATE filament_spools SET location_id = NULL WHERE id = %s", (spool,))
    assert _published(pg_pool, before) == ["unknown_trays"]
    # A write that keeps the place publishes nothing.
    before = _newest(pg_pool)
    with pg_pool.connection() as conn:
        conn.execute("UPDATE filament_spools SET location_id = NULL WHERE id = %s", (spool,))
    assert _published(pg_pool, before) == []


def test_a_tray_place_made_for_an_unknown_tray_publishes(pg_pool: PgPool) -> None:
    pid = _printer(pg_pool)
    places = LocationStore(pg_pool)
    with pg_pool.connection() as conn:
        note_on(conn, pid, _seen(1), T0)
    before = _newest(pg_pool)
    places.ensure_ams(pid, 0, 1, label="AMS-A slot 1")
    assert _published(pg_pool, before) == ["unknown_trays"]
    # The place of a tray that is not unknown publishes nothing.
    before = _newest(pg_pool)
    places.ensure_ams(pid, 0, 2, label="AMS-A slot 2")
    assert _published(pg_pool, before) == []


def test_an_ams_unit_place_or_an_archived_tray_place_publishes_nothing(pg_pool: PgPool) -> None:
    """#9418: an AMS unit place and an archived tray place publish nothing. The unit place
    has no tray, so the function's join (`u.tray_id = NEW.tray_id`) keeps it out as well as
    the trigger's WHEN; only the archived half pins a WHEN condition (`archived_at IS NULL`)."""
    pid = _printer(pg_pool)
    places = LocationStore(pg_pool)
    with pg_pool.connection() as conn:
        note_on(conn, pid, _seen(1), T0)
    # The unit place of the unknown tray's AMS has no tray.
    before = _newest(pg_pool)
    with pg_pool.connection() as conn:
        LocationStore.ensure_ams_unit_on(conn, pid, 0)
    assert _published(pg_pool, before) == []
    # An archived place of the unknown tray, copied from a known tray's place.
    known = places.ensure_ams(pid, 0, 2, label="AMS-A slot 2")
    before = _newest(pg_pool)
    with pg_pool.connection() as conn:
        conn.execute(
            "INSERT INTO filament_locations"
            " (name, kind_id, parent_id, printer_id, ams_id, tray_id, archived_at)"
            " SELECT name || ' old', kind_id, parent_id, printer_id, ams_id, 1, now()"
            " FROM filament_locations WHERE id = %s",
            (known.id,),
        )
    assert _published(pg_pool, before) == []


def test_a_candidates_place_rename_publishes_while_an_unknown_tray_waits(
    pg_pool: PgPool,
) -> None:
    box = _place(pg_pool, "Box T", "Dry box", 2)
    spool = _spool(pg_pool)
    with pg_pool.connection() as conn:
        conn.execute("UPDATE filament_spools SET location_id = %s WHERE id = %s", (box, spool))
    # With no unknown tray, the rename changes no list.
    before = _newest(pg_pool)
    with pg_pool.connection() as conn:
        conn.execute("UPDATE filament_locations SET name = 'Box T2' WHERE id = %s", (box,))
    assert _published(pg_pool, before) == []
    pid = _printer(pg_pool)
    with pg_pool.connection() as conn:
        note_on(conn, pid, _seen(), T0)
    before = _newest(pg_pool)
    with pg_pool.connection() as conn:
        conn.execute("UPDATE filament_locations SET name = 'Box T3' WHERE id = %s", (box,))
    assert _published(pg_pool, before) == ["unknown_trays"]


def test_a_printer_rename_publishes_while_a_fresh_tag_made_spool_names_it(
    pg_pool: PgPool,
) -> None:
    fresh_printer = _printer(pg_pool)
    stale_printer = _printer(pg_pool, serial="01P00A000000002", name="X1C")
    fresh, stale = _spool(pg_pool), _spool(pg_pool)
    with pg_pool.connection() as conn:
        ledger.record(
            conn,
            fresh,
            "created",
            actor="capture",
            printer=fresh_printer,
            data={"by": "rfid_capture"},
        )
        ledger.record(
            conn,
            stale,
            "created",
            actor="capture",
            printer=stale_printer,
            at=datetime.now(UTC) - timedelta(hours=25),
            data={"by": "rfid_capture"},
        )
    before = _newest(pg_pool)
    with pg_pool.connection() as conn:
        conn.execute("UPDATE printers SET name = 'H2C two' WHERE id = %s", (fresh_printer,))
    assert _published(pg_pool, before) == ["unknown_trays"]
    # A spool made from a tag before the window names no printer in the list.
    before = _newest(pg_pool)
    with pg_pool.connection() as conn:
        conn.execute("UPDATE printers SET name = 'X1C two' WHERE id = %s", (stale_printer,))
    assert _published(pg_pool, before) == []


def _asked_in(pool: PgPool, name: str) -> tuple[uuid.UUID, uuid.UUID]:
    """A dry box and a spool asked about its return there."""
    box = _place(pool, name, "Dry box", 1)
    spool = _spool(pool)
    with pool.connection() as conn:
        conn.execute("UPDATE filament_spools SET home_location_id = %s WHERE id = %s", (box, spool))
    _ask(pool, spool)
    return box, spool


def test_a_waiting_spools_home_that_changes_publishes(pg_pool: PgPool) -> None:
    box, _ = _asked_in(pg_pool, "Box P")
    before = _newest(pg_pool)
    with pg_pool.connection() as conn:
        conn.execute("UPDATE filament_locations SET capacity = 2 WHERE id = %s", (box,))
    assert _published(pg_pool, before) == ["home_returns"]
    # A home no spool waits for publishes nothing.
    other = _place(pg_pool, "Box Q", "Dry box", 1)
    before = _newest(pg_pool)
    with pg_pool.connection() as conn:
        conn.execute("UPDATE filament_locations SET capacity = 2 WHERE id = %s", (other,))
    assert _published(pg_pool, before) == []


def test_a_waiting_spools_home_kind_that_stops_being_dry_storage_publishes(
    pg_pool: PgPool,
) -> None:
    box, _ = _asked_in(pg_pool, "Box R")
    before = _newest(pg_pool)
    with pg_pool.connection() as conn:
        conn.execute(
            "UPDATE filament_location_kinds SET dry_storage = NOT dry_storage"
            " WHERE id = (SELECT kind_id FROM filament_locations WHERE id = %s)",
            (box,),
        )
    assert _published(pg_pool, before) == ["home_returns"]


def test_a_spool_made_from_a_tag_publishes_when_made_and_archived(pg_pool: PgPool) -> None:
    spool = _spool(pg_pool)
    before = _newest(pg_pool)
    with pg_pool.connection() as conn:
        ledger.record(conn, spool, "created", actor="capture", data={"by": "rfid_capture"})
    assert _published(pg_pool, before) == ["unknown_trays"]
    before = _newest(pg_pool)
    with pg_pool.connection() as conn:
        conn.execute("UPDATE filament_spools SET archived_at = %s WHERE id = %s", (T0, spool))
    assert _published(pg_pool, before) == ["unknown_trays"]
    # A spool a person made publishes nothing on its archive.
    other = _spool(pg_pool)
    before = _newest(pg_pool)
    with pg_pool.connection() as conn:
        conn.execute("UPDATE filament_spools SET archived_at = %s WHERE id = %s", (T0, other))
    assert _published(pg_pool, before) == []


@pytest.fixture
def jobs(pg_conninfo: str) -> Iterator[JobProjection]:
    projection = JobProjection(pg_conninfo, pool_size=4)
    projection.open()
    try:
        yield projection
    finally:
        projection.close()


@pytest.fixture
def triggers(jobs: JobProjection) -> TriggerStore:
    return TriggerStore(jobs.pool)


async def test_a_run_with_a_requested_grant_that_ends_publishes(
    jobs: JobProjection, pg_pool: PgPool
) -> None:
    flows = FlowStore(jobs.pool)
    run_id = await run_row(flows)
    spec = GrantSpec(
        expires_at=datetime.now(UTC) + timedelta(days=1), rules=[GrantRule(fn="arrange")]
    )
    before = _newest(pg_pool)
    await flows.insert_grant(run_id, spec, status="requested", requested_by=BROWSER)
    assert _published(pg_pool, before) == ["flow_grants"]
    before = _newest(pg_pool)
    with pg_pool.connection() as conn:
        conn.execute("UPDATE workflow_runs SET status = 'terminated' WHERE id = %s", (run_id,))
    assert _published(pg_pool, before) == ["flow_grants"]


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
    # The listed trigger changes: its row is shown as it is now.
    before = _newest(pg_pool)
    assert await triggers.set_paused(trigger.id, True, BROWSER, "hold")
    assert _published(pg_pool, before) == ["flow_grants"]
    before = _newest(pg_pool)
    assert await triggers.decline_grant(trigger.id)
    assert _published(pg_pool, before) == ["flow_grants"]


async def test_a_trigger_write_that_changes_nothing_listed_publishes_nothing(
    triggers: TriggerStore, pg_pool: PgPool
) -> None:
    trigger = await triggers.insert(_trigger())
    spec = GrantSpec(
        expires_at=datetime.now(UTC) + timedelta(days=1), rules=[GrantRule(fn="arrange")]
    )
    assert await triggers.attach_grant(trigger.id, spec, "requested", BROWSER, None)
    before = _newest(pg_pool)
    with pg_pool.connection() as conn:
        conn.execute(
            "UPDATE flow_triggers SET live_since = now(), updated_at = now(),"
            " updated_by = %s::jsonb WHERE id = %s",
            ('{"kind": "system"}', trigger.id),
        )
        conn.execute("UPDATE flow_triggers SET paused = paused WHERE id = %s", (trigger.id,))
    assert _published(pg_pool, before) == []
    # A change the list shows still publishes.
    before = _newest(pg_pool)
    with pg_pool.connection() as conn:
        conn.execute("UPDATE flow_triggers SET notice = 'newer flow' WHERE id = %s", (trigger.id,))
    assert _published(pg_pool, before) == ["flow_grants"]
    # So do a pause, a resume, another flow, and new timing.
    for change in (
        "paused = true, paused_at = now()",
        "paused = false, paused_at = NULL",
        "definition_id = 'another-flow'",
        """schedule = '{"interval_s": 7200}'::jsonb""",
        "approval_timeout_s = 600",
    ):
        before = _newest(pg_pool)
        with pg_pool.connection() as conn:
            conn.execute(f"UPDATE flow_triggers SET {change} WHERE id = %s", (trigger.id,))
        assert _published(pg_pool, before) == ["flow_grants"], change


def test_a_label_condition_publishes_when_it_comes_changes_or_goes(pg_pool: PgPool) -> None:
    """#9037: Go core's poll replaces the label conditions; a poll that only moves
    `updated_at` publishes nothing."""
    key = ("default", "Zebra", "paused")
    steps = [
        (
            "INSERT INTO label_print_conditions (server, queue, kind, since, updated_at)"
            " VALUES (%s, %s, %s, %s, %s)",
            (*key, T0, T0),
            ["label_printers"],
        ),
        (
            "UPDATE label_print_conditions SET updated_at = %s"
            " WHERE server = %s AND queue = %s AND kind = %s",
            (T0 + timedelta(minutes=1), *key),
            [],
        ),
        (
            "UPDATE label_print_conditions SET detail = 'Out of labels'"
            " WHERE server = %s AND queue = %s AND kind = %s",
            key,
            ["label_printers"],
        ),
        (
            "DELETE FROM label_print_conditions WHERE server = %s AND queue = %s AND kind = %s",
            key,
            ["label_printers"],
        ),
    ]
    for sql, args, want in steps:
        before = _newest(pg_pool)
        with pg_pool.connection() as conn:
            conn.execute(sql, args)
        assert _published(pg_pool, before) == want, sql
