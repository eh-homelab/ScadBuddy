"""The Postgres event bus (spec §7; #264, #266): NOTIFY delivery across replicas,
the payload cap, resync after a dropped listener, the replay log and its pruning,
job events through it, and the bus a database URL selects."""

from __future__ import annotations

import asyncio
import json
import logging
import threading
from collections.abc import AsyncIterator, Awaitable, Callable
from pathlib import Path

import psycopg
import pytest
import pytest_asyncio

from scadbuddy.api import deps as deps_module
from scadbuddy.api.deps import build_state
from scadbuddy.core import pg_events
from scadbuddy.core.events import (
    PG_CHANNEL,
    AnyEvent,
    BusResync,
    Event,
    JobEvent,
    ModelEvent,
    OpaqueEvent,
    Subscription,
    decode_event,
    encode_event,
)
from scadbuddy.core.metrics import Metrics
from scadbuddy.core.pg_events import (
    MAX_PAYLOAD_BYTES,
    POSTGRES_NOTIFY_LIMIT,
    EventLogMissingError,
    EventLogRetention,
    PgNotifyEventBus,
)
from scadbuddy.core.pg_listener import PgListener
from scadbuddy.core.settings import Settings
from scadbuddy.render.jobs import JobResult
from scadbuddy.render.pg_store import migrate
from scadbuddy.render.projection import JobProjection
from tests.conftest import UNUSED_DATABASE_URL, UNUSED_TEMPORAL_ADDRESS
from tests.support.metrics import sample_value
from tests.support.recent_runs import assert_hears, record_recent_runs
from tests.support.waits import until

#: Well inside this, or it is not "at once".
PROMPTLY = 5.0
#: Long enough for a NOTIFY that was going to arrive to have arrived.
QUIET = 0.5


def _model(slug: str) -> ModelEvent:
    return ModelEvent(kind="model.updated", slug=slug)


def _sample(metrics: Metrics, name: str, **labels: str) -> float:
    value = sample_value(metrics.registry, name, labels)
    return 0.0 if value is None else value


async def _until(predicate: Callable[[], bool], timeout: float = PROMPTLY) -> None:
    await until(predicate, timeout, what="timed out")


async def _next(subscription: Subscription, timeout: float = PROMPTLY) -> AnyEvent:
    return await asyncio.wait_for(subscription.get(), timeout)


async def _quiet(subscription: Subscription) -> list[AnyEvent]:
    """What else arrives within `QUIET`."""
    await asyncio.sleep(QUIET)
    seen: list[AnyEvent] = []
    while (event := subscription.get_nowait()) is not None:
        seen.append(event)
    return seen


def _migrated(conninfo: str) -> str:
    with psycopg.connect(conninfo, autocommit=True) as conn:
        migrate(conn)
    return conninfo


BusFactory = Callable[..., Awaitable[PgNotifyEventBus]]


@pytest_asyncio.fixture
async def make_bus(pg_conninfo: str) -> AsyncIterator[BusFactory]:
    """Started buses on one migrated schema: each its own "replica"."""
    _migrated(pg_conninfo)
    buses: list[PgNotifyEventBus] = []

    async def make(retention: EventLogRetention | None = None) -> PgNotifyEventBus:
        listener = PgListener(pg_conninfo, check_interval=1.0, backoff=0.05, max_backoff=0.2)
        bus = PgNotifyEventBus(pg_conninfo, listener=listener, retention=retention)
        await bus.start()  # returns once it listens
        buses.append(bus)
        return bus

    yield make
    for bus in buses:
        await bus.aclose()


def _slugs(events: list[AnyEvent]) -> list[str]:
    return [event.slug for event in events if isinstance(event, ModelEvent)]


# --- delivery ------------------------------------------------------------------------


@pytest.mark.requires_postgres
async def test_each_replica_hears_each_event_exactly_once(
    make_bus: BusFactory,
) -> None:
    a, b = await make_bus(), await make_bus()
    on_a, on_b = a.subscribe(), b.subscribe()

    a.publish(_model("from-a"))
    b.publish(_model("from-b"))
    # Not delivered locally: only what comes back over NOTIFY is.
    assert on_a.get_nowait() is None

    for subscription in (on_a, on_b):
        heard = [await _next(subscription), await _next(subscription)]
        heard += await _quiet(subscription)
        assert sorted(_slugs(heard)) == ["from-a", "from-b"]
    assert _sample(a.metrics, "scadbuddy_events_published_total") == 1
    assert _sample(a.metrics, "scadbuddy_events_received_total") == 2


@pytest.mark.requires_postgres
async def test_a_row_event_is_heard_once_from_any_replica(
    make_bus: BusFactory, pg_conninfo: str
) -> None:
    """Every replica's relay is told of the waiting event; one moves it."""
    insert = "INSERT INTO customers (id, display_name) VALUES (%s, 'Ada')"
    async with await psycopg.AsyncConnection.connect(pg_conninfo, autocommit=True) as conn:
        await conn.execute(insert, ("before",))
        a, b = await make_bus(), await make_bus()
        on_a, on_b = a.subscribe(), b.subscribe()
        await conn.execute(insert, ("after",))
        for subscription in (on_a, on_b):
            heard = [await _next(subscription)]
            heard += await _quiet(subscription)
            assert [e.payload["customer_id"] for e in heard if isinstance(e, OpaqueEvent)][-1:] == [
                "after"
            ]
        cursor = await conn.execute("SELECT count(*) FROM events WHERE kind = 'customer.changed'")
        assert await cursor.fetchone() == (2,)


@pytest.mark.requires_postgres
async def test_publishing_from_a_worker_thread_never_blocks_the_caller(
    make_bus: BusFactory,
) -> None:
    bus = await make_bus()
    subscription = bus.subscribe()

    await asyncio.to_thread(bus.publish, _model("threaded"))

    assert _slugs([await _next(subscription)]) == ["threaded"]


@pytest.mark.requires_postgres
async def test_events_published_before_start_are_sent_on_start(pg_conninfo: str) -> None:
    _migrated(pg_conninfo)
    listener = PgListener(pg_conninfo, check_interval=1.0)
    early = PgNotifyEventBus(pg_conninfo, listener=listener)
    early.publish(_model("early"))  # the lifespan's built-in sync commits before start
    hears = PgNotifyEventBus(pg_conninfo, listener=PgListener(pg_conninfo, check_interval=1.0))
    await hears.start()
    try:
        await _until(lambda: hears.listener.backend_pid is not None)
        subscription = hears.subscribe()
        await early.start()
        assert _slugs([await _next(subscription)]) == ["early"]
    finally:
        await early.aclose()
        await hears.aclose()


class _SlowListener(PgListener):
    """A LISTEN that takes ``delay`` seconds to be in place, as a loaded host's did."""

    def __init__(self, conninfo: str, delay: float) -> None:
        super().__init__(conninfo)
        self.delay = delay

    async def _listen(self) -> None:
        await asyncio.sleep(self.delay)
        await super()._listen()


@pytest.mark.requires_postgres
async def test_start_returns_once_the_bus_listens(pg_conninfo: str) -> None:
    """#1745 with a LISTEN that is slow to be in place, as a loaded host's was: `start`
    still returns only once it is, and the first event published is heard."""
    listener = _SlowListener(_migrated(pg_conninfo), delay=1.0)
    bus = PgNotifyEventBus(pg_conninfo, listener=listener)
    try:
        await bus.start()
        assert listener.backend_pid is not None
        subscription = bus.subscribe()
        event = _model("first")
        bus.publish(event)
        assert (await _next(subscription)).id == event.id
    finally:
        await bus.aclose()


@pytest.mark.requires_postgres
async def test_a_bus_hears_what_it_publishes_as_soon_as_it_has_started(
    pg_conninfo: str,
) -> None:
    # #1745: `start` returned before the listener's LISTEN, so an event published
    # straight after it (an app's first request) could commit its NOTIFY to nobody.
    _migrated(pg_conninfo)
    listener = PgListener(pg_conninfo, check_interval=1.0)
    bus = PgNotifyEventBus(pg_conninfo, listener=listener)
    subscription = bus.subscribe()
    await bus.start()
    try:
        assert listener.backend_pid is not None
        bus.publish(_model("first"))
        assert _slugs([await _next(subscription)]) == ["first"]
    finally:
        await bus.aclose()


@pytest.mark.pg_empty
@pytest.mark.requires_postgres
async def test_starting_before_the_store_migrated_says_so(pg_conninfo: str) -> None:
    """The ordering the lifespan relies on, asserted: an unmigrated database is a
    clear error at start, not `relation "events" does not exist` in every write."""
    bus = PgNotifyEventBus(pg_conninfo, listener=PgListener(pg_conninfo))

    with pytest.raises(EventLogMissingError, match="open the job store"):
        await bus.start()

    assert bus._pool.closed  # a failed start released what it opened
    await bus.aclose()  # and closing after it is still safe


@pytest.mark.requires_postgres
async def test_each_event_is_encoded_once_whichever_path_publishes_it(
    make_bus: BusFactory, pg_conninfo: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The payload `publish` size-checks is the one the outbox writes: no second
    serialisation in the drain, as `publish_in` never had one."""
    bus = await make_bus()
    subscription = bus.subscribe()
    encoded: list[str] = []

    def counting(event: Event) -> str:
        encoded.append(event.id)
        return encode_event(event)

    monkeypatch.setattr(pg_events, "encode_event", counting)
    published = [_model(f"m{n}") for n in range(3)]
    for event in published:
        bus.publish(event)
    in_transaction = _model("in-transaction")
    with psycopg.connect(pg_conninfo) as conn, conn.transaction():
        bus.publish_in(conn, in_transaction)

    heard = [await _next(subscription) for _ in range(4)]
    assert sorted(_slugs(heard)) == ["in-transaction", "m0", "m1", "m2"]
    assert sorted(encoded) == sorted(event.id for event in [*published, in_transaction])
    # And what was logged is that payload, byte for byte decodable.
    replay = await bus.replay(0)
    assert {logged.event.id for logged in replay.events} == set(encoded)


# --- the payload cap -----------------------------------------------------------------


def test_the_cap_is_well_under_postgres_notify_limit() -> None:
    assert MAX_PAYLOAD_BYTES <= POSTGRES_NOTIFY_LIMIT // 2
    # Ids only: a realistic event is a small fraction of the cap.
    assert len(encode_event(_model("a" * 100)).encode()) < MAX_PAYLOAD_BYTES // 5


@pytest.mark.requires_postgres
async def test_an_oversize_event_is_refused_logged_and_counted(
    make_bus: BusFactory, pg_conninfo: str, caplog: pytest.LogCaptureFixture
) -> None:
    bus = await make_bus()
    subscription = bus.subscribe()
    huge = _model("x" * (MAX_PAYLOAD_BYTES + 1))

    with caplog.at_level(logging.ERROR):
        bus.publish(huge)
        with psycopg.connect(pg_conninfo) as conn:
            bus.publish_in(conn, huge)
    bus.publish(_model("small"))  # the bus goes on

    assert _slugs([await _next(subscription)]) == ["small"]
    assert await _quiet(subscription) == []
    assert "refused to publish an event over the NOTIFY payload cap" in caplog.text
    assert _sample(bus.metrics, "scadbuddy_events_dropped_total", reason="oversize") == 2
    assert await bus.position(huge.id) is None


# --- transactions: heard on commit, readable when heard, in log order -----------------


@pytest.mark.requires_postgres
async def test_an_event_is_readable_in_the_log_when_it_is_heard(
    make_bus: BusFactory,
) -> None:
    bus = await make_bus()
    subscription = bus.subscribe()
    positions: list[int] = []
    ids: list[str] = []

    for n in range(5):
        bus.publish(_model(f"m{n}"))
    for _ in range(5):
        event = await _next(subscription)
        # Asked the moment it is heard: the NOTIFY left on the log row's commit.
        seq = await bus.position(event.id)
        assert seq is not None
        positions.append(seq)
        ids.append(event.id)

    assert positions == sorted(positions)
    # #1039: the same places in one query, an unknown id left out.
    assert await bus.positions([*ids, "0" * 32]) == dict(zip(ids, positions, strict=True))


@pytest.mark.requires_postgres
async def test_an_event_in_a_transaction_is_heard_on_commit_never_on_rollback(
    make_bus: BusFactory, pg_conninfo: str
) -> None:
    bus = await make_bus()
    subscription = bus.subscribe()
    kept, dropped = _model("kept"), _model("rolled-back")

    with psycopg.connect(pg_conninfo) as conn, conn.transaction():
        bus.publish_in(conn, dropped)
        raise psycopg.Rollback
    with psycopg.connect(pg_conninfo) as conn, conn.transaction():
        bus.publish_in(conn, kept)
        assert await _quiet(subscription) == []  # not yet committed

    assert _slugs([await _next(subscription)]) == ["kept"]
    assert await bus.position(dropped.id) is None
    assert await bus.position(kept.id) is not None


@pytest.mark.requires_postgres
async def test_log_order_is_commit_order(make_bus: BusFactory, pg_conninfo: str) -> None:
    """The log lock is held to commit: a publish that starts while another's
    transaction is open waits for it, so no reader of `seq` N can later find a
    smaller one appear."""
    bus = await make_bus()
    subscription = bus.subscribe()
    first, second = _model("first"), _model("second")
    second_done = threading.Event()

    def publish_second() -> None:
        with psycopg.connect(pg_conninfo) as conn, conn.transaction():
            bus.publish_in(conn, second)
        second_done.set()

    with psycopg.connect(pg_conninfo) as conn, conn.transaction():
        bus.publish_in(conn, first)
        worker = threading.Thread(target=publish_second)
        worker.start()
        await asyncio.sleep(QUIET)
        assert not second_done.is_set()  # waiting on the lock
    await asyncio.to_thread(worker.join, PROMPTLY)

    heard = [await _next(subscription), await _next(subscription)]
    assert _slugs(heard) == ["first", "second"]
    first_seq, second_seq = await bus.position(first.id), await bus.position(second.id)
    assert first_seq is not None and second_seq is not None and first_seq < second_seq


# --- resync after a dropped listener ------------------------------------------------


@pytest.mark.requires_postgres
async def test_a_dropped_listener_resyncs_its_subscribers_and_events_keep_flowing(
    make_bus: BusFactory, pg_conninfo: str
) -> None:
    bus = await make_bus()
    publisher = await make_bus()
    # A filtered subscriber still gets the marker: it may have missed its own kind.
    subscription = bus.subscribe(kinds={"model.updated"})
    before = _model("before")
    publisher.publish(before)
    assert _slugs([await _next(subscription)]) == ["before"]

    dropped = bus.listener.backend_pid
    with psycopg.connect(pg_conninfo, autocommit=True) as admin:
        admin.execute("SELECT pg_terminate_backend(%s)", (dropped,))

    marker = await _next(subscription)
    assert isinstance(marker, BusResync)
    assert marker.kind == "bus.resync"
    assert marker.last_event_id == before.id
    # #1039: what was heard before the gap no longer vouches for what followed it.
    assert bus.last_event_id == before.id and bus.live_event_id is None
    assert bus.listener.backend_pid not in (None, dropped)
    assert _sample(bus.metrics, "scadbuddy_events_resyncs_total") == 1
    # The first connect sent none, and the publisher's own listener saw no gap.
    assert _sample(publisher.metrics, "scadbuddy_events_resyncs_total") == 0

    after = _model("after")
    publisher.publish(after)
    assert _slugs([await _next(subscription)]) == ["after"]
    assert bus.live_event_id == after.id
    # What the marker names is where to replay from.
    seq = await bus.position(before.id)
    assert seq is not None
    replay = await bus.replay(seq)
    assert _slugs([logged.event for logged in replay.events]) == ["after"]


# --- the replay log -------------------------------------------------------------------


@pytest.mark.requires_postgres
async def test_the_log_replays_after_a_seq_in_pages(make_bus: BusFactory) -> None:
    bus = await make_bus()
    subscription = bus.subscribe()
    for n in range(5):
        bus.publish(_model(f"m{n}"))
    for _ in range(5):
        await _next(subscription)

    page = await bus.replay(0, limit=2)
    assert _slugs([logged.event for logged in page.events]) == ["m0", "m1"]
    assert not page.gap
    rest = await bus.replay(page.events[-1].seq, limit=100)
    assert _slugs([logged.event for logged in rest.events]) == ["m2", "m3", "m4"]
    assert [logged.seq for logged in rest.events] == sorted(logged.seq for logged in rest.events)
    assert (await bus.replay(rest.events[-1].seq)).events == []
    with pytest.raises(ValueError, match="limit"):
        await bus.replay(0, limit=0)


@pytest.mark.requires_postgres
async def test_replay_returns_opaque(make_bus: BusFactory, pg_conninfo: str) -> None:
    bus = await make_bus()
    payload = (
        '{"id":"o1","at":"2026-11-25T00:00:00Z","kind":"fleet.message",'
        '"topics":["fleet:agent:a"],"seq":1}'
    )
    with psycopg.connect(pg_conninfo, autocommit=True) as conn:
        conn.execute(
            "INSERT INTO events (event_id, kind, at, payload) VALUES (%s, %s, %s, %s::jsonb)",
            ("o1", "fleet.message", "2026-11-25T00:00:00Z", payload),
        )
    bus.publish(_model("m0"))
    page = await bus.replay(0)
    opaque = [logged.event for logged in page.events if isinstance(logged.event, OpaqueEvent)]
    assert [event.kind for event in opaque] == ["fleet.message"]
    assert opaque[0].payload["seq"] == 1


@pytest.mark.requires_postgres
async def test_a_started_bus_has_already_pruned_once(
    make_bus: BusFactory, pg_conninfo: str
) -> None:
    """#1787: the first pass belongs to `start`, not to a background task that runs
    whenever the caller next yields, which could be after the caller's own events
    were logged, so a prune of its own then found them already gone."""
    writer = await make_bus()
    subscription = writer.subscribe()
    for n in range(5):
        writer.publish(_model(f"m{n}"))
    for _ in range(5):
        await _next(subscription)

    await make_bus(retention=EventLogRetention(seconds=3600, rows=3))

    with psycopg.connect(pg_conninfo) as conn:
        row = conn.execute("SELECT count(*) FROM events").fetchone()
    assert row is not None and row[0] == 3


@pytest.mark.requires_postgres
async def test_pruning_keeps_the_newest_rows_and_drops_old_ones(
    make_bus: BusFactory, pg_conninfo: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The bus's own pruner prunes once when it starts (#1787): under load that first
    prune came after the events below were logged and pruned them itself, so the
    test's prune had nothing left to remove. Here it is held until they are heard,
    and the totals are what is checked, whichever prune removed the rows."""
    heard = asyncio.Event()
    pruner = PgNotifyEventBus._pruner

    async def late_pruner(self: PgNotifyEventBus) -> None:
        await heard.wait()
        await pruner(self)

    monkeypatch.setattr(PgNotifyEventBus, "_pruner", late_pruner)
    bus = await make_bus(retention=EventLogRetention(seconds=3600, rows=3))
    subscription = bus.subscribe()
    for n in range(5):
        bus.publish(_model(f"m{n}"))
    for _ in range(5):
        await _next(subscription)
    heard.set()

    def pruned() -> float:
        return _sample(bus.metrics, "scadbuddy_event_log_pruned_total")

    await bus.prune_log()  # by rows
    await _until(lambda: pruned() >= 2)
    assert pruned() == 2
    replay = await bus.replay(0)
    assert _slugs([logged.event for logged in replay.events]) == ["m2", "m3", "m4"]
    assert replay.gap  # m0 and m1 are gone: a client resuming from 0 must resync
    assert not (await bus.replay(replay.events[0].seq - 1)).gap

    with psycopg.connect(pg_conninfo) as conn:
        conn.execute(
            "UPDATE events SET logged_at = now() - interval '2 hours' WHERE seq = %s",
            (replay.events[0].seq,),
        )
    await bus.prune_log()  # by age
    await _until(lambda: pruned() >= 3)
    assert pruned() == 3
    assert _slugs([logged.event for logged in (await bus.replay(0)).events]) == ["m3", "m4"]


@pytest.mark.requires_postgres
async def test_prune_log_returns_the_rows_it_removed(
    make_bus: BusFactory, monkeypatch: pytest.MonkeyPatch
) -> None:
    """With no pruner of the bus's own (#1787), each `prune_log` is the only one: what
    it returns is what it removed, and what the metric counts."""

    async def no_pruner(self: PgNotifyEventBus) -> None:
        return None

    monkeypatch.setattr(PgNotifyEventBus, "_pruner", no_pruner)
    bus = await make_bus(retention=EventLogRetention(seconds=3600, rows=3))
    subscription = bus.subscribe()
    for n in range(5):
        bus.publish(_model(f"m{n}"))
    for _ in range(5):
        await _next(subscription)

    assert await bus.prune_log() == 2
    assert await bus.prune_log() == 0
    assert _sample(bus.metrics, "scadbuddy_event_log_pruned_total") == 2


@pytest.mark.requires_postgres
async def test_an_emptied_log_still_knows_what_was_pruned(
    make_bus: BusFactory, pg_conninfo: str
) -> None:
    bus = await make_bus()
    subscription = bus.subscribe()
    bus.publish(_model("gone"))
    await _next(subscription)
    with psycopg.connect(pg_conninfo) as conn:
        conn.execute("DELETE FROM events")

    assert (await bus.replay(0)).gap


def _log_rows(conninfo: str, rows: list[tuple[str, float, float | None]]) -> None:
    """Rows of the log: (kind, age in seconds, own ``retention_seconds``). The ids are
    ``r0``, ``r1``, ... in order."""
    with psycopg.connect(conninfo, autocommit=True) as conn:
        for n, (kind, age, own) in enumerate(rows):
            payload: dict[str, object] = {
                "id": f"r{n}",
                "at": "2026-11-25T00:00:00Z",
                "kind": kind,
                "topics": [],
            }
            if own is not None:
                payload["retention_seconds"] = own
            conn.execute(
                "INSERT INTO events (event_id, kind, at, logged_at, payload)"
                " VALUES (%s, %s, now(), now() - make_interval(secs => %s), %s::jsonb)",
                (f"r{n}", kind, age, json.dumps(payload)),
            )


def _kept(conninfo: str) -> list[str]:
    with psycopg.connect(conninfo) as conn:
        return [row[0] for row in conn.execute("SELECT event_id FROM events ORDER BY seq")]


DAY = 86400.0


@pytest.mark.requires_postgres
async def test_default_keeps_everything(make_bus: BusFactory, pg_conninfo: str) -> None:
    assert EventLogRetention() == EventLogRetention(seconds=0, rows=0, kinds={})
    bus = await make_bus(retention=EventLogRetention())
    _log_rows(pg_conninfo, [("fleet.message", 2 * DAY, None), ("job.progress", 400 * DAY, None)])
    assert await bus.prune_log() == 0
    assert _kept(pg_conninfo) == ["r0", "r1"]


@pytest.mark.requires_postgres
async def test_global_seconds(make_bus: BusFactory, pg_conninfo: str) -> None:
    bus = await make_bus(retention=EventLogRetention(seconds=3600))
    _log_rows(pg_conninfo, [("fleet.message", 7200, None), ("fleet.message", 60, None)])
    assert await bus.prune_log() == 1
    assert _kept(pg_conninfo) == ["r1"]


@pytest.mark.requires_postgres
async def test_kind_prefix_longest_wins(make_bus: BusFactory, pg_conninfo: str) -> None:
    kinds = {"job": 60, "job.progress": 10}
    bus = await make_bus(retention=EventLogRetention(kinds=kinds))
    _log_rows(
        pg_conninfo,
        [
            ("job.progress", 20, None),  # over 10 s: pruned
            ("job.progress", 5, None),  # under 10 s: kept
            ("job.done", 20, None),  # `job`'s 60 s: kept
            ("job.done", 120, None),  # over 60 s: pruned
            ("jobs.x", 120, None),  # `job` does not cover `jobs.x`: kept forever
            ("job", 120, None),  # the prefix itself: pruned
            ("job.progress_x", 20, None),  # not under `job.progress`: `job`'s 60 s, kept
        ],
    )
    assert await bus.prune_log() == 3
    assert _kept(pg_conninfo) == ["r1", "r2", "r4", "r6"]


@pytest.mark.requires_postgres
async def test_event_own_retention_wins(make_bus: BusFactory, pg_conninfo: str) -> None:
    bus = await make_bus(retention=EventLogRetention(seconds=3600, kinds={"job": 3600}))
    _log_rows(
        pg_conninfo,
        [
            ("job.done", 2 * 3600, 0),  # own 0 beats the 1 h rule: forever
            ("fleet.message", 2 * 3600, 0),  # own 0 beats the global 1 h: forever
            ("fleet.message", 20, 10),  # own 10 s: pruned after 20 s
            ("fleet.message", 5, 10),  # own 10 s, not yet
            ("job.done", 20, 10),  # own 10 s beats the 1 h rule
            ("job.done", 2 * 3600, None),  # no own value: the 1 h rule prunes it
        ],
    )
    assert await bus.prune_log() == 3
    assert _kept(pg_conninfo) == ["r0", "r1", "r3"]


@pytest.mark.requires_postgres
async def test_rows_cap_only_uncovered(make_bus: BusFactory, pg_conninfo: str) -> None:
    bus = await make_bus(retention=EventLogRetention(rows=1, kinds={"job": 0}))
    _log_rows(
        pg_conninfo,
        [
            ("job.a", 50, None),  # covered by a 0 rule: forever
            ("fleet.a", 40, None),
            ("fleet.b", 30, 0),  # own 0: forever
            ("fleet.c", 20, None),
            ("fleet.d", 10, None),
        ],
    )
    assert await bus.prune_log() == 2
    assert _kept(pg_conninfo) == ["r0", "r2", "r4"]


@pytest.mark.requires_postgres
async def test_a_not_yet_due_own_retention_survives_the_rows_cap(
    make_bus: BusFactory, pg_conninfo: str
) -> None:
    bus = await make_bus(retention=EventLogRetention(rows=1))
    _log_rows(
        pg_conninfo,
        [
            ("fleet.a", 50, 3600),  # own 1 h, not due: covered, kept
            ("fleet.b", 40, None),
            ("fleet.c", 30, None),
        ],
    )
    assert await bus.prune_log() == 1
    assert _kept(pg_conninfo) == ["r0", "r2"]


@pytest.mark.requires_postgres
async def test_a_kind_zero_is_excluded_from_the_global_seconds(
    make_bus: BusFactory, pg_conninfo: str
) -> None:
    bus = await make_bus(retention=EventLogRetention(seconds=60, kinds={"job": 0}))
    _log_rows(pg_conninfo, [("job.a", 7200, None), ("fleet.a", 7200, None)])
    assert await bus.prune_log() == 1
    assert _kept(pg_conninfo) == ["r0"]


@pytest.mark.requires_postgres
async def test_a_non_numeric_own_retention_reads_as_absent(
    make_bus: BusFactory, pg_conninfo: str
) -> None:
    bus = await make_bus(retention=EventLogRetention(seconds=60))
    _log_rows(
        pg_conninfo,
        [("fleet.a", 7200, None), ("fleet.b", 7200, None), ("fleet.c", 7200, None)],
    )
    with psycopg.connect(pg_conninfo, autocommit=True) as conn:
        conn.execute(
            'UPDATE events SET payload = payload || \'{"retention_seconds": "soon"}\'::jsonb'
            " WHERE event_id = 'r0'"
        )
        conn.execute(
            "UPDATE events SET payload = payload || '{\"retention_seconds\": null}'::jsonb"
            " WHERE event_id = 'r1'"
        )
    assert await bus.prune_log() == 3
    assert _kept(pg_conninfo) == []


def test_a_negative_own_retention_is_a_broken_envelope() -> None:
    with pytest.raises(ValueError):
        decode_event(
            '{"id":"o","at":"2026-11-25T00:00:00Z","kind":"fleet.message","retention_seconds":-1}'
        )


@pytest.mark.parametrize(
    ("kinds", "message"),
    [
        ({"job": -1}, "must be at least 0"),
        ({"Job": 5}, "is not a kind prefix"),
        ({"job.": 5}, "is not a kind prefix"),
        ({"": 5}, "is not a kind prefix"),
        ({"job%": 5}, "is not a kind prefix"),
    ],
)
def test_kinds_setting_validation(kinds: dict[str, float], message: str) -> None:
    with pytest.raises(ValueError, match=message):
        Settings.model_validate({"event_log_retention_kinds": kinds})


def test_kinds_setting_defaults_and_reads_the_environment(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    defaults = Settings(database_url=UNUSED_DATABASE_URL, temporal_address=UNUSED_TEMPORAL_ADDRESS)
    assert defaults.event_log_retention_kinds == {}
    assert defaults.event_log_retention_seconds == 0
    assert defaults.event_log_retention_rows == 0
    monkeypatch.setenv("SCADBUDDY_EVENT_LOG_RETENTION_KINDS", '{"job.progress": 30, "fleet": 0}')
    settings = Settings(database_url=UNUSED_DATABASE_URL, temporal_address=UNUSED_TEMPORAL_ADDRESS)
    assert settings.event_log_retention_kinds == {"job.progress": 30, "fleet": 0}


def _result() -> JobResult:
    return JobResult.model_validate(
        {
            "model_3mf": "a",
            "preview_glb": "b",
            "parts": [],
            "bbox_mm": {"min": [0, 0, 0], "max": [1, 1, 1], "size": [1, 1, 1]},
        }
    )


def _jobs(events: list[AnyEvent]) -> list[tuple[str, str]]:
    return [(e.kind, e.job_id) for e in events if isinstance(e, JobEvent)]


# --- selection -----------------------------------------------------------------------


@pytest.mark.requires_postgres
def test_a_database_url_selects_the_postgres_bus_on_the_projection_s_listener(
    tmp_path: Path, pg_conninfo: str
) -> None:
    # Nothing to close: `build_state` connects to nothing (every pool is opened by the
    # lifespan, which this does not run), and `AppState` has no teardown of its own.
    state = build_state(
        Settings(
            data_dir=tmp_path,
            database_url=pg_conninfo,
            temporal_address=UNUSED_TEMPORAL_ADDRESS,
            event_log_retention_seconds=60,
            event_log_retention_rows=10,
        )
    )
    assert isinstance(state.events, PgNotifyEventBus)
    projection = state.projection
    assert isinstance(projection, JobProjection)
    assert state.render.store is projection
    assert projection.events is state.events
    assert state.events.listener is projection.pg_listener
    assert state.events.retention == EventLogRetention(seconds=60, rows=10)
    assert PG_CHANNEL in projection.pg_listener.channels


@pytest.mark.requires_postgres
async def test_a_print_run_through_the_apps_bus_drops_the_follows_kept_run(
    tmp_path: Path, pg_conninfo: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#4541: a subject's print.run drops the follow's kept newest run."""
    built = record_recent_runs(monkeypatch, deps_module)
    state = build_state(
        Settings(
            data_dir=tmp_path, database_url=pg_conninfo, temporal_address=UNUSED_TEMPORAL_ADDRESS
        )
    )
    [recent] = built
    events = state.events
    assert isinstance(events, PgNotifyEventBus)
    _migrated(pg_conninfo)
    # The bus is all this opens (`build_state` connects to nothing), so closing it is
    # the whole teardown.
    await events.start()
    try:
        await assert_hears(recent, events)
    finally:
        await events.aclose()


@pytest.mark.parametrize("field", ["event_log_retention_seconds", "event_log_retention_rows"])
def test_retention_settings_are_validated_by_name(field: str) -> None:
    with pytest.raises(ValueError, match=f"SCADBUDDY_{field.upper()} must be at least 0"):
        Settings.model_validate({field: -1})


def test_retention_settings_come_from_the_environment(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("SCADBUDDY_EVENT_LOG_RETENTION_SECONDS", "120")
    monkeypatch.setenv("SCADBUDDY_EVENT_LOG_RETENTION_ROWS", "0")
    settings = Settings(database_url=UNUSED_DATABASE_URL, temporal_address=UNUSED_TEMPORAL_ADDRESS)
    assert settings.event_log_retention_seconds == 120
    assert settings.event_log_retention_rows == 0


@pytest.mark.requires_postgres
async def test_a_listener_runs_before_its_event_becomes_the_cursor(make_bus: BusFactory) -> None:
    """#1039: a listener that applies an event later takes `settle` before a read could
    be stamped with that event."""
    bus = await make_bus()
    subscription = bus.subscribe()
    seen: list[tuple[str | None, int]] = []
    releases: list[Callable[[], None]] = []

    def listener(event: Event) -> None:
        seen.append((bus.last_event_id, bus.settling))
        releases.append(bus.settle())

    bus.add_listener(listener)
    event = _model("held")
    bus.publish(event)
    await _next(subscription)
    assert seen == [(None, 0)]
    assert bus.last_event_id == event.id and bus.settling == 1
    releases[0]()
    releases[0]()  # releasing twice counts once
    assert bus.settling == 0


#: The history kinds' payloads as Go publishes them (tools/go/core/internal/bus in_test.go
#: writes them; #6949, design §4.8).
HISTORY_GOLDEN = Path(__file__).parents[2] / "tools/go/core/internal/bus/testdata/history"
HISTORY_KINDS = (
    "entity_property.changed",
    "entity_property_schema.changed",
    "finder_definition.changed",
    "handler_config.changed",
    "handler_value.changed",
)


def _history_payloads() -> list[dict[str, object]]:
    return [
        json.loads((HISTORY_GOLDEN / f"{kind}.json").read_text(encoding="utf-8"))
        for kind in HISTORY_KINDS
    ]


def _log_payload(conninfo: str, payload: dict[str, object], age: float) -> int:
    with psycopg.connect(conninfo, autocommit=True) as conn:
        row = conn.execute(
            "INSERT INTO events (event_id, kind, at, logged_at, payload)"
            " VALUES (%s, %s, now(), now() - make_interval(secs => %s), %s::jsonb)"
            " RETURNING seq",
            (payload["id"], payload["kind"], age, json.dumps(payload)),
        ).fetchone()
    assert row is not None
    return int(row[0])


@pytest.mark.requires_postgres
async def test_history_events_decode_as_opaque(make_bus: BusFactory, pg_conninfo: str) -> None:
    bus = await make_bus()
    payloads = _history_payloads()
    for payload in payloads:
        event = decode_event(json.dumps(payload))
        assert isinstance(event, OpaqueEvent)
        assert event.kind == payload["kind"]
        assert event.retention_seconds == 0
    with psycopg.connect(pg_conninfo) as conn:
        mark = conn.execute("SELECT coalesce(max(seq), 0) FROM events").fetchone()
    assert mark is not None
    seqs = [_log_payload(pg_conninfo, payload, 0) for payload in payloads]
    page = await bus.replay(mark[0])
    replayed = [(logged.seq, logged.event) for logged in page.events]
    assert [seq for seq, _ in replayed] == seqs
    assert all(isinstance(event, OpaqueEvent) for _, event in replayed)
    assert [event.kind for _, event in replayed] == list(HISTORY_KINDS)


@pytest.mark.requires_postgres
async def test_history_events_survive_every_prune(make_bus: BusFactory, pg_conninfo: str) -> None:
    retention = EventLogRetention(
        seconds=1, rows=1, kinds={"entity_property": 1, "handler_config": 1}
    )
    bus = await make_bus(retention=retention)
    for payload in _history_payloads():
        _log_payload(pg_conninfo, payload, 30 * DAY)
    _log_rows(
        pg_conninfo,
        [("entity_property.other", 30 * DAY, None), ("job.progress", 30 * DAY, None)],
    )
    await bus.prune_log()
    with psycopg.connect(pg_conninfo) as conn:
        kept = [row[0] for row in conn.execute("SELECT kind FROM events ORDER BY seq")]
    assert "entity_property.other" not in kept
    assert "job.progress" not in kept
    for kind in HISTORY_KINDS:
        assert kind in kept
