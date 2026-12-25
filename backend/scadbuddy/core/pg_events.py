"""The event bus on Postgres (spec §7, §9; #264, #266): ``LISTEN``/``NOTIFY`` for
delivery, and an append-only ``events`` table for ``Last-Event-ID`` replay.

Publishing
----------
Every publish is one transaction that

1. takes `EVENT_LOG_LOCK` (``pg_advisory_xact_lock``),
2. appends the event to ``events``, which numbers it (``seq``), and
3. sends ``pg_notify('scadbuddy_events', encode_event(event))``.

Postgres delivers a NOTIFY only when its transaction commits ("if a NOTIFY is
executed inside a transaction, the notify events are not delivered until and
unless the transaction is committed"), so **no event is heard before its log row is
readable**, and a rolled-back change announces nothing. The lock is held to commit,
so log rows commit in ``seq`` order: a reader that has seen ``seq`` N never later
finds a smaller one appear behind it (a bare identity column would allow that, as
numbers are handed out at insert and transactions commit in any order). Events are
rare and each transaction is short, so serialising them costs nothing noticeable.

**Lock order.** As the lock is held to commit, a transaction that publishes and then
writes a row another publisher writes first can deadlock with it. That holds for any
row, not only activity rows: a source row (``render_jobs``, ``operations``,
``print_runs``) that one transaction writes after publishing while another writes it
before publishing deadlocks the same way. A writer whose row another transaction may
write after publishing takes the lock before that row: :func:`hold_event_log` (the
activity index does, for every activity row).

Three paths lead there:

- :meth:`PgNotifyEventBus.publish_in` writes the event **inside the caller's
  transaction** -- the projection's submit, start and finish
  (`render/projection.py`) -- so the event commits, or is rolled back, with the
  change it describes. It runs in a
  savepoint: a failing log write is logged and never fails the change. The lock is
  then held until the caller commits; see **Lock order** above for the rows written
  after it.
- :meth:`PgNotifyEventBus.publish` is for changes that are not in the database (the
  git-backed catalogue, outputs, settings, fonts). It never blocks and is safe from
  any thread: the event goes into an outbox -- `Outbox`, the same bounded,
  drop-oldest, ``call_soon_threadsafe`` hand-off #321's subscriptions use -- and a
  task on the event loop drains it in short autocommit transactions. Publishes
  before :meth:`~PgNotifyEventBus.start` wait in a bounded buffer.

A worker's event comes to the API over its CRUD route (#5298, plan D7) and goes in
through :meth:`PgNotifyEventBus.publish_once` (`write_event_once`): a transaction of its
own, ``ON CONFLICT (event_id) DO NOTHING``, and a NOTIFY only when the row was inserted,
so the worker may send it again after a lost answer.

- A row event (`scadbuddy_row_event`, migrations/20261224T1906Z_row_events.sql) waits in
  ``event_outbox``, written by a trigger in the transaction that changed the row. Each
  bus's relay moves the waiting events to the log (`scadbuddy_relay_events`) in short
  transactions of its own, when a NOTIFY on `OUTBOX_CHANNEL` says one was left and every
  `RELAY_INTERVAL`. The writer never takes the log's lock, so its row locks cannot
  deadlock with it.

Each event a process publishes is encoded once: the payload whose size was checked is the
one logged and NOTIFYed, carried through the outbox beside its event.

None of them delivers locally. This process hears its own NOTIFY like every other
replica, so each subscriber sees each event exactly once whoever published it.

Payload size. Postgres caps a NOTIFY payload: "in the default configuration it must
be shorter than 8000 bytes" (https://www.postgresql.org/docs/current/sql-notify.html).
Events carry ids only and are a few hundred bytes; an encoded event over
`MAX_PAYLOAD_BYTES` (half that limit) is refused with a logged error and counted
(``scadbuddy_events_dropped_total{reason="oversize"}``) rather than truncated, since
a truncated payload is not an event any listener could decode.

Listening
---------
One `PgListener` connection per process -- the one the render queue already holds
for ``scadbuddy_render_queue`` -- also LISTENs on ``scadbuddy_events``. Each payload
is decoded into an embedded :class:`~.events.InProcessEventBus`, whose
:meth:`subscribe` this bus exposes unchanged.

**Resync.** A NOTIFY sent while that connection was down reached nobody here. When
it comes back after a drop, the bus delivers a ``bus.resync`` event
(:class:`~.events.BusResync`) to every subscription whatever its filter, carrying the
last event id it received before the gap. A subscriber re-reads what it follows, or
replays the log after that id (:meth:`position` then :meth:`replay`). The first
connect sends none: nothing could have been missed by subscribers that did not exist.

The replay log
--------------
``events`` (migrations/20260928T0630Z_events.sql) keeps each published event under a
monotonically increasing ``seq``. :meth:`replay` reads the events after a ``seq``,
oldest first, with a limit, and says whether rows the caller has not seen were
already pruned. A row of a kind this process has no model for comes back as an
:class:`~.events.OpaqueEvent`. Nothing is pruned by default. Rows age out by the
event's own ``retention_seconds``, by kind prefix
(``SCADBUDDY_EVENT_LOG_RETENTION_KINDS``) or by the global age and row count
(``SCADBUDDY_EVENT_LOG_RETENTION_SECONDS``, ``SCADBUDDY_EVENT_LOG_RETENTION_ROWS``; see
`EventLogRetention` for the precedence), every `PRUNE_INTERVAL`, by every replica; the
deletes are idempotent. The own-retention delete reads the partial index
``events_own_retention``; the per-kind and global deletes run only when an operator
configures them, and they range-scan ``events_logged_at``.

Consuming it (a backend WebSocket gateway, #406)
------------------------------------------------
A gateway in this process uses the bus it finds in ``AppState.events`` and these
calls only, all on the event loop:

1. ``subscription = bus.subscribe(kinds=...)`` **first**, so nothing published while
   it catches up is lost. It is an async iterator of events; ``subscription.dropped``
   counts what it lost by falling behind.
2. A reconnecting client's ``Last-Event-ID``: live events carry their
   :attr:`~.events.BaseEvent.id`, not a ``seq``, so send that id as the frame id and
   turn it back into a place with ``after = await bus.position(last_id)``. ``None``
   (unknown or pruned) means resync.
3. ``page = await bus.replay(after, limit=...)`` until a page comes back empty,
   passing the last ``LoggedEvent.seq`` each time. ``page.gap`` means rows were
   pruned past the client's place: resync instead.
4. Then stream the subscription, skipping the ids the replay already sent (they can
   be in both).
5. A ``bus.resync`` event (:class:`~.events.BusResync`), or ``dropped`` growing,
   means this process missed events: replay from ``position(last_event_id)`` or tell
   the client to resync. Close the subscription (``async with`` or ``close()``) when
   the socket goes.

``subscribe`` is the :class:`~.events.EventBus` protocol, so it works on the
in-process bus too; ``position``/``replay``/``bus.resync`` exist only here, where
there is a database. The agent service opens no LISTEN connection and reads no
``events`` row itself: it hears this channel over the API's change stream
(``agent_changes/hub.py``), which taps this bus and replays this log after its
``Last-Event-ID``.

Channels are per database and the log is per schema: two deployments sharing one
database in different schemas would hear each other's events. Give each its own
database.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import threading
from collections import deque
from collections.abc import Callable, Collection, Mapping
from dataclasses import dataclass, field
from typing import Any, Literal, cast, overload

from psycopg import AsyncConnection, Connection
from psycopg.rows import TupleRow
from psycopg_pool import AsyncConnectionPool

from scadbuddy.core.events import (
    DEFAULT_QUEUE_SIZE,
    PG_CHANNEL,
    AnyEvent,
    BusResync,
    Event,
    InProcessEventBus,
    Listener,
    OpaqueListener,
    Subscription,
    decode_event,
    encode_event,
)
from scadbuddy.core.metrics import Metrics
from scadbuddy.core.pg_listener import PgListener
from scadbuddy.core.pg_pool import async_pool

logger = logging.getLogger(__name__)

#: Postgres refuses a NOTIFY payload of 8000 bytes or more (default build). Half of
#: it leaves room for any envelope a later version adds; events are ~200 bytes.
POSTGRES_NOTIFY_LIMIT = 8000
MAX_PAYLOAD_BYTES = POSTGRES_NOTIFY_LIMIT // 2

#: The log table (migrations/20260928T0630Z_events.sql).
EVENTS_TABLE = "events"
#: `pg_advisory_xact_lock` key serialising log appends ("SCADEVNT" in ASCII).
EVENT_LOG_LOCK = 0x5343_4144_4556_4E54

#: Events the outbox holds for the database before its oldest are dropped.
DEFAULT_OUTBOX_SIZE = 1024
#: At most this many outbox events go in one transaction.
WRITE_BATCH = 100
#: How often each replica prunes the log.
PRUNE_INTERVAL = 300.0
#: The channel a waiting row event is announced on (`scadbuddy_leave_event`).
OUTBOX_CHANNEL = "scadbuddy_event_outbox"
#: How often each replica looks for waiting row events without a NOTIFY: one was lost while
#: the listener was down, or a move failed.
RELAY_INTERVAL = 30.0
#: The most events one :meth:`PgNotifyEventBus.replay` returns.
MAX_REPLAY_LIMIT = 1000
#: How long :meth:`PgNotifyEventBus.aclose` waits for the outbox to drain.
CLOSE_TIMEOUT = 5.0

_LOCK_SQL = "SELECT pg_advisory_xact_lock(%s)"
_INSERT_SQL = (
    "INSERT INTO events (event_id, kind, at, payload) VALUES (%s, %s, %s, %s::jsonb) RETURNING seq"
)
_INSERT_ONCE_SQL = (
    "INSERT INTO events (event_id, kind, at, payload) VALUES (%s, %s, %s, %s::jsonb)"
    " ON CONFLICT (event_id) DO NOTHING RETURNING seq"
)
_NOTIFY_SQL = "SELECT pg_notify(%s, %s)"


#: An event and its encoded payload, as the outbox carries them.
Outgoing = tuple[Event, str]


class Outbox[Item]:
    """The publish path's queue: bounded, oldest dropped (and counted) first, fed
    from any thread and drained on ``loop``. #321's `Subscription`, holding each
    event with the payload `publish` encoded, so the writer need not encode it
    again. ``Item`` is what it carries: `Outgoing` here, a posted body on the print
    worker (`crud/print.py` `RemoteEvents`)."""

    def __init__(self, *, maxsize: int, loop: asyncio.AbstractEventLoop) -> None:
        self.maxsize = maxsize
        #: Events lost by the outbox running more than ``maxsize`` behind.
        self.dropped = 0
        self._loop = loop
        self._queue: deque[Item] = deque()
        self._ready = asyncio.Event()
        self._closed = False

    def offer(self, item: Item) -> None:
        """Hand ``item`` over from any thread. Never blocks, never raises."""
        if self._closed:
            return
        try:
            on_loop = asyncio.get_running_loop() is self._loop
        except RuntimeError:
            on_loop = False
        if on_loop:
            self._put(item)
            return
        try:
            self._loop.call_soon_threadsafe(self._put, item)
        except RuntimeError:
            self._closed = True  # the loop is gone: nobody is left to drain

    def _put(self, item: Item) -> None:
        if self._closed:
            return
        if len(self._queue) >= self.maxsize:
            self._queue.popleft()
            self.dropped += 1
        self._queue.append(item)
        self._ready.set()

    def get_nowait(self) -> Item | None:
        return self._queue.popleft() if self._queue else None

    async def get(self) -> Item | None:
        """The next item, or ``None`` once closed and drained."""
        while not self._queue:
            if self._closed:
                return None
            self._ready.clear()
            await self._ready.wait()
        return self._queue.popleft()

    def close(self) -> None:
        """Take nothing more; `get` ends once what is queued is drained."""
        self._closed = True
        self._ready.set()


class EventLogMissingError(RuntimeError):
    """The bus was started on a database the job store has not migrated."""


# A kind equals a prefix or sits under it (`job` covers `job.progress`, not `jobs.x`);
# `left()` and `||` rather than LIKE, as `_` in a kind is a LIKE wildcard. The first form
# takes the prefix as a parameter, the second reads it from `unnest(...) AS p`.
_MATCHES = "(kind = %s::text OR left(kind, length(%s::text) + 1) = %s::text || '.')"
_MATCHES_P = "(kind = p OR left(kind, length(p) + 1) = p || '.')"


@dataclass(frozen=True)
class EventLogRetention:
    """How much of the log to keep. 0 is no limit on that dimension, and the default:
    every event is kept.

    Precedence, per row: the event's own ``retention_seconds`` (in its payload), then the
    longest ``kinds`` prefix that matches its kind (a prefix matches the kind itself and
    its dotted sub-kinds), then ``seconds``. ``rows`` caps only the rows that neither of
    the first two covers. A 0 anywhere on the first two keeps the row forever and still
    covers it.
    """

    seconds: float = 0.0
    rows: int = 0
    kinds: Mapping[str, float] = field(default_factory=dict)


@dataclass(frozen=True)
class LoggedEvent:
    #: The event's place in the log: what a client sends back as ``Last-Event-ID``.
    seq: int
    event: AnyEvent


@dataclass(frozen=True)
class Replay:
    #: The logged events after the requested ``seq``, oldest first.
    events: list[LoggedEvent]
    #: True when some of what followed that ``seq`` has been pruned (or may have
    #: been: a rolled-back publish also skips a number): the caller cannot catch up
    #: from the log alone and should resync.
    gap: bool


def notify_payload(event: Event, metrics: Metrics | None = None) -> str | None:
    """``encode_event(event)``, or ``None`` (logged and counted) when it is over
    `MAX_PAYLOAD_BYTES` and Postgres could not be relied on to carry it."""
    payload = encode_event(event)
    size = len(payload.encode("utf-8"))
    if size > MAX_PAYLOAD_BYTES:
        logger.error(
            "refused to publish an event over the NOTIFY payload cap",
            extra={"kind": event.kind, "bytes": size, "limit": MAX_PAYLOAD_BYTES},
        )
        if metrics is not None:
            metrics.events_dropped.labels("oversize").inc()
        return None
    return payload


def mark_visitor(conn: Connection[Any]) -> None:
    """Say, for the rest of ``conn``'s transaction, that a storefront visitor's request
    writes it: its row events carry ``visitor: true``, so no flow starts on them (#5282)."""
    conn.execute("SELECT set_config('scadbuddy.visitor', '1', true)")


def hold_event_log(conn: Connection[Any]) -> None:
    """Take `EVENT_LOG_LOCK` in ``conn``'s transaction now, ahead of a row write that
    will publish. The lock is held to commit, so a transaction that publishes and then
    writes a row (the render projection: its job event, then the job's activity row)
    holds it while it waits for that row; one that wrote the row first and then
    publishes waits for the lock while holding the row, and Postgres aborts one of the
    two as a deadlock. Taking the lock before such a row keeps one order: the event log
    first, then rows. Taking it again later in the transaction is free.

    It is a Postgres advisory lock whatever the caller's bus is: the activity index
    takes it whenever it has events to publish, so a test or wiring with a non-Postgres
    ``TransactionalEvents`` takes it too, harmlessly."""
    conn.execute(_LOCK_SQL, (EVENT_LOG_LOCK,))


def write_event(conn: Connection[Any], event: Event, payload: str) -> int:
    """Append ``event`` to the log and NOTIFY it, in ``conn``'s transaction.
    Returns its ``seq``. Runs the three steps of the module docstring."""
    conn.execute(_LOCK_SQL, (EVENT_LOG_LOCK,))
    row = conn.execute(_INSERT_SQL, (event.id, event.kind, event.at, payload)).fetchone()
    assert row is not None
    conn.execute(_NOTIFY_SQL, (PG_CHANNEL, payload))
    return int(_first(row))


async def write_event_once(conn: AsyncConnection[Any], event: Event, payload: str) -> int | None:
    """`write_event`, but an event whose id the log holds already (the column is UNIQUE)
    is neither logged nor NOTIFYed again: its ``seq``, or None when it was there. A
    worker's event sent again after a lost answer (#5298, plan D7) is heard once."""
    await conn.execute(_LOCK_SQL, (EVENT_LOG_LOCK,))
    cursor = await conn.execute(_INSERT_ONCE_SQL, (event.id, event.kind, event.at, payload))
    row = await cursor.fetchone()
    if row is None:
        return None
    await conn.execute(_NOTIFY_SQL, (PG_CHANNEL, payload))
    return int(_first(row))


async def _awrite_event(conn: AsyncConnection[Any], event: Event, payload: str) -> int:
    await conn.execute(_LOCK_SQL, (EVENT_LOG_LOCK,))
    cursor = await conn.execute(_INSERT_SQL, (event.id, event.kind, event.at, payload))
    row = await cursor.fetchone()
    assert row is not None
    await conn.execute(_NOTIFY_SQL, (PG_CHANNEL, payload))
    return int(_first(row))


def _first(row: Any) -> Any:
    # Callers' connections may use a tuple or a dict row factory.
    return row["seq"] if isinstance(row, dict) else row[0]


class PgNotifyEventBus:
    """The :class:`~.events.EventBus` on Postgres. See the module docstring."""

    def __init__(
        self,
        conninfo: str,
        *,
        listener: PgListener,
        metrics: Metrics | None = None,
        retention: EventLogRetention | None = None,
        queue_size: int = DEFAULT_QUEUE_SIZE,
        outbox_size: int = DEFAULT_OUTBOX_SIZE,
        connect_timeout: float = 30.0,
        prune_interval: float = PRUNE_INTERVAL,
        relay_interval: float = RELAY_INTERVAL,
    ) -> None:
        self.metrics = metrics if metrics is not None else Metrics()
        self.retention = retention or EventLogRetention()
        self.listener = listener
        self.connect_timeout = connect_timeout
        self.prune_interval = prune_interval
        self.relay_interval = relay_interval
        self.outbox_size = outbox_size
        #: Delivery within this process, fed only by what the listener hears.
        self.local = InProcessEventBus(queue_size=queue_size)
        #: The last event heard before now; what a ``bus.resync`` names.
        self.last_event_id: str | None = None
        #: The last event heard since the listener last (re)connected, or None: every
        #: event after it reaches this process's subscriptions (#1039's ``last``).
        self.live_event_id: str | None = None
        #: Listeners still applying what they heard to in-process state (#1039): while
        #: any is, a read may show less than `last_event_id`, so it carries no cursor.
        self.settling = 0
        self._pool: AsyncConnectionPool[AsyncConnection[TupleRow]] = async_pool(
            conninfo, name="scadbuddy-events", max_size=2
        )
        self._lock = threading.Lock()
        self._early: deque[Outgoing] = deque()
        self._outbox: Outbox[Outgoing] | None = None
        self._outbox_dropped = 0
        self._closed = False
        self._tasks: list[asyncio.Task[None]] = []
        self._drainer: asyncio.Task[None] | None = None
        #: Set on the listener's first connect: what `start` waits for.
        self._listening = asyncio.Event()
        #: Set when row events may wait in ``event_outbox``.
        self._waiting = asyncio.Event()
        #: Told of every payload heard on the channel, as it was heard, with its event when
        #: it decodes and None when not: the agent's change stream (`agent_changes/hub.py`,
        #: #5299 D4). Each runs on the event loop and must not block.
        self.taps: list[Callable[[str, AnyEvent | None], None]] = []
        listener.listen(PG_CHANNEL, on_notify=self._received, on_connect=self._connected)
        listener.listen(OUTBOX_CHANNEL, on_notify=lambda _: self._waiting.set())

    # -- lifecycle ------------------------------------------------------------------

    async def start(self) -> None:
        """Connect and listen, prune the log once, then start draining the outbox and
        pruning on a timer.

        Returns once the listener's ``LISTEN`` is in place (#1745), so whatever this
        process publishes from then on -- the buffered early events included -- is
        heard here too; a NOTIFY committed before it reached nobody in this process.
        Raises `TimeoutError` if that takes longer than ``connect_timeout``.

        The ``events`` table must exist: open the job store (which migrates) first.
        Raises `EventLogMissingError` when it does not, rather than failing later
        in every write. A failed start closes the pool it opened, so the caller's
        `aclose` -- in a ``finally`` a failed start never reaches -- is not needed
        to release it."""
        listening: asyncio.Task[None] | None = None
        try:
            await self._pool.open(wait=True, timeout=self.connect_timeout)
            async with self._pool.connection() as conn:
                cursor = await conn.execute("SELECT to_regclass(%s)", (EVENTS_TABLE,))
                row = await cursor.fetchone()
            if row is None or row[0] is None:
                raise EventLogMissingError(
                    f"the {EVENTS_TABLE!r} table does not exist: open the job store, which "
                    "migrates the database, before starting the event bus"
                )
            listening = asyncio.create_task(self.listener.run())
            await asyncio.wait_for(self._listening.wait(), self.connect_timeout)
        except BaseException:
            if listening is not None:
                listening.cancel()
                await asyncio.gather(listening, return_exceptions=True)
            await self._pool.close()
            raise
        # The first pass is ours, not the timer's: run in a task, it would land whenever
        # the caller next yields, after events the caller has since logged (#1787).
        await self._prune_logged()
        outbox: Outbox[Outgoing] = Outbox(maxsize=self.outbox_size, loop=asyncio.get_running_loop())
        with self._lock:
            self._outbox = outbox
            early, self._early = list(self._early), deque()
        for item in early:
            outbox.offer(item)
        self._drainer = asyncio.create_task(self._drain(outbox))
        self._tasks = [
            listening,
            asyncio.create_task(self._pruner()),
            asyncio.create_task(self._relay()),
        ]

    async def aclose(self) -> None:
        with self._lock:
            self._closed = True
            outbox = self._outbox
        for task in self._tasks:
            task.cancel()
        await asyncio.gather(*self._tasks, return_exceptions=True)
        self._tasks.clear()
        if outbox is not None:
            outbox.close()  # the drainer finishes what is queued, then ends
        if self._drainer is not None:
            try:
                await asyncio.wait_for(self._drainer, CLOSE_TIMEOUT)
            except (TimeoutError, asyncio.CancelledError):
                logger.warning("closed the event bus with events still unwritten")
            self._drainer = None
        await self._pool.close()
        await self.local.aclose()

    # -- EventBus -------------------------------------------------------------------

    def publish(self, event: Event) -> None:
        """Queue ``event`` for the log and NOTIFY. Non-blocking, thread-safe, and
        never raises for a database problem (that is logged and counted).

        Encodes ``event`` once, here: the payload checked against the cap is the
        one the outbox carries to the log and the NOTIFY."""
        payload = notify_payload(event, self.metrics)
        if payload is None:
            return
        with self._lock:
            outbox = self._outbox
            if self._closed:
                logger.warning(
                    "an event was published after the bus closed", extra={"kind": event.kind}
                )
                return
            if outbox is None:
                if len(self._early) >= self.outbox_size:
                    self._early.popleft()
                    self.metrics.events_dropped.labels("outbox_full").inc()
                self._early.append((event, payload))
                return
        outbox.offer((event, payload))

    def publish_in(self, conn: Connection[Any], event: Event) -> None:
        """Log and NOTIFY ``event`` in ``conn``'s open transaction, so it is heard on
        commit and never after a rollback. A savepoint confines a failure to the
        event: it is logged and counted, and the caller's change goes on. (On a
        connection with no transaction open, it opens and commits its own.)

        Synchronous: call it from the worker thread that holds ``conn``."""
        payload = notify_payload(event, self.metrics)
        if payload is None:
            return
        try:
            with conn.transaction():
                write_event(conn, event, payload)
        except Exception:
            logger.exception("could not publish an event", extra={"kind": event.kind})
            self.metrics.events_dropped.labels("error").inc()
            return
        self.metrics.events_published.inc()

    async def publish_once(self, event: Event) -> bool:
        """Log and NOTIFY ``event`` now, in a transaction of its own, unless the log holds
        its id already (`write_event_once`): a worker's event posted to the API (#5298,
        plan D7), which it may send again. True when this call logged it. A database
        error is raised, so the worker's call is answered 5xx and sent again; an event
        over the payload cap is logged and counted, and answers False."""
        payload = notify_payload(event, self.metrics)
        if payload is None:
            return False
        async with self._pool.connection() as conn, conn.transaction():
            seq = await write_event_once(conn, event, payload)
        if seq is None:
            return False
        self.metrics.events_published.inc()
        return True

    def subscribe(
        self, *, kinds: Collection[str] | None = None, maxsize: int | None = None
    ) -> Subscription:
        return self.local.subscribe(kinds=kinds, maxsize=maxsize)

    def settle(self) -> Callable[[], None]:
        """Mark in-process state as behind what was heard until the returned function is
        called: a listener that applies an event asynchronously takes this as it hears it."""
        self.settling += 1
        released = False

        def release() -> None:
            nonlocal released
            if not released:
                released = True
                self.settling -= 1

        return release

    @overload
    def add_listener(
        self, listener: Listener, *, opaque: Literal[False] = False
    ) -> Callable[[], None]: ...
    @overload
    def add_listener(
        self, listener: OpaqueListener, *, opaque: Literal[True]
    ) -> Callable[[], None]: ...
    def add_listener(
        self, listener: Listener | OpaqueListener, *, opaque: bool = False
    ) -> Callable[[], None]:
        """See :meth:`InProcessEventBus.add_listener`: called for each event heard."""
        if opaque:
            # The overloads give an opaque listener the type `OpaqueListener`.
            return self.local.add_listener(cast(OpaqueListener, listener), opaque=True)
        return self.local.add_listener(listener)

    @property
    def subscriber_count(self) -> int:
        return self.local.subscriber_count

    # -- the replay log -------------------------------------------------------------

    async def replay(self, after: int, *, limit: int = 100) -> Replay:
        """The logged events with ``seq`` > ``after``, oldest first, at most
        ``limit`` (1 to `MAX_REPLAY_LIMIT`). Page by passing the last ``seq``."""
        if not 1 <= limit <= MAX_REPLAY_LIMIT:
            raise ValueError(f"limit must be 1 to {MAX_REPLAY_LIMIT}, not {limit}")
        if after < 0:
            raise ValueError(f"after must be at least 0, not {after}")
        async with self._pool.connection() as conn, conn.transaction():
            # One snapshot for both reads, so the gap check and the page agree.
            await conn.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
            cursor = await conn.execute(
                "SELECT coalesce((SELECT min(seq) FROM events),"
                " coalesce(pg_sequence_last_value(pg_get_serial_sequence('events', 'seq')), 0)"
                " + 1)"
            )
            floor_row = await cursor.fetchone()
            cursor = await conn.execute(
                "SELECT seq, payload::text FROM events WHERE seq > %s ORDER BY seq LIMIT %s",
                (after, limit),
            )
            rows = await cursor.fetchall()
        assert floor_row is not None
        events = [LoggedEvent(seq=int(seq), event=decode_event(payload)) for seq, payload in rows]
        return Replay(events=events, gap=after < int(floor_row[0]) - 1)

    async def position(self, event_id: str) -> int | None:
        """The ``seq`` of the event with this :attr:`~.events.BaseEvent.id`, or
        ``None`` when it was never logged or has been pruned. A live consumer sees
        event ids; this turns the last one into a place to :meth:`replay` from."""
        async with self._pool.connection() as conn:
            cursor = await conn.execute("SELECT seq FROM events WHERE event_id = %s", (event_id,))
            row = await cursor.fetchone()
        return None if row is None else int(row[0])

    async def newest(self) -> str | None:
        """The id of the newest logged event, or None while the log is empty: a place to
        :meth:`position` from later."""
        async with self._pool.connection() as conn:
            cursor = await conn.execute("SELECT event_id FROM events ORDER BY seq DESC LIMIT 1")
            row = await cursor.fetchone()
        return None if row is None else str(row[0])

    async def positions(self, event_ids: list[str]) -> dict[str, int]:
        """`position` for several ids in one query; an unknown or pruned one is absent."""
        async with self._pool.connection() as conn:
            cursor = await conn.execute(
                "SELECT event_id, seq FROM events WHERE event_id = ANY(%s)", (event_ids,)
            )
            rows = await cursor.fetchall()
        return {str(event_id): int(seq) for event_id, seq in rows}

    async def prune_log(self) -> int:
        """Apply the retention settings; returns the rows removed.

        One ``DELETE`` per rule class (see `EventLogRetention` for the precedence): an
        event's own retention, each kind prefix (longest first, so a row goes to the
        longest prefix that matches), then the global seconds and rows over the rest.
        The first reads the partial index ``events_own_retention``. The per-kind and
        global deletes run only when an operator configures them, and they range-scan
        ``events_logged_at``.
        """
        retention = self.retention
        prefixes = sorted(retention.kinds, key=len, reverse=True)
        # Only a JSON number counts: any other stored value reads as absent, so one
        # foreign row cannot make the cast raise and stop every prune.
        own = (
            "(CASE WHEN jsonb_typeof(payload->'retention_seconds') = 'number'"
            " THEN payload->>'retention_seconds' END)"
        )
        removed = 0
        async with self._pool.connection() as conn:
            # The predicate of the partial index events_own_retention, word for word, so
            # this DELETE reads that index and not the whole log.
            cursor = await conn.execute(
                "DELETE FROM events WHERE jsonb_typeof(payload->'retention_seconds') = 'number'"
                f" AND ({own})::float8 > 0"
                f" AND logged_at < now() - make_interval(secs => ({own})::float8)"
            )
            removed += max(0, cursor.rowcount)
            for index, prefix in enumerate(prefixes):
                seconds = retention.kinds[prefix]
                if seconds <= 0:
                    continue
                cursor = await conn.execute(
                    f"DELETE FROM events WHERE {own} IS NULL AND {_MATCHES}"
                    f" AND NOT EXISTS (SELECT 1 FROM unnest(%s::text[]) AS p"
                    f" WHERE {_MATCHES_P})"
                    " AND logged_at < now() - make_interval(secs => %s)",
                    (prefix, prefix, prefix, prefixes[:index], seconds),
                )
                removed += max(0, cursor.rowcount)
            uncovered = (
                f"{own} IS NULL AND NOT EXISTS (SELECT 1 FROM unnest(%s::text[]) AS p"
                f" WHERE {_MATCHES_P})"
            )
            if retention.seconds > 0:
                cursor = await conn.execute(
                    f"DELETE FROM events WHERE {uncovered}"
                    " AND logged_at < now() - make_interval(secs => %s)",
                    (prefixes, retention.seconds),
                )
                removed += max(0, cursor.rowcount)
            if retention.rows > 0:
                cursor = await conn.execute(
                    f"DELETE FROM events WHERE {uncovered} AND seq <= ("
                    f" SELECT seq FROM events WHERE {uncovered}"
                    " ORDER BY seq DESC OFFSET %s LIMIT 1)",
                    (prefixes, prefixes, retention.rows),
                )
                removed += max(0, cursor.rowcount)
        if removed:
            self.metrics.event_log_pruned.inc(removed)
        return removed

    # -- internals ------------------------------------------------------------------

    async def _drain(self, outbox: Outbox[Outgoing]) -> None:
        while (item := await outbox.get()) is not None:
            batch = [item]
            while len(batch) < WRITE_BATCH and (more := outbox.get_nowait()) is not None:
                batch.append(more)
            if outbox.dropped != self._outbox_dropped:
                lost, self._outbox_dropped = outbox.dropped - self._outbox_dropped, outbox.dropped
                logger.error("the event outbox overflowed", extra={"dropped": lost})
                self.metrics.events_dropped.labels("outbox_full").inc(lost)
            try:
                await self._write(batch)
            except asyncio.CancelledError:
                raise
            except Exception:
                logger.exception("could not publish events", extra={"count": len(batch)})
                self.metrics.events_dropped.labels("error").inc(len(batch))

    async def _write(self, batch: list[Outgoing]) -> None:
        async with self._pool.connection() as conn, conn.transaction():
            for event, payload in batch:  # encoded, and size-checked, in `publish`
                await _awrite_event(conn, event, payload)
        self.metrics.events_published.inc(len(batch))

    async def relay_events(self) -> int:
        """Move the row events waiting in ``event_outbox`` to the log; how many moved."""
        moved = 0
        while True:
            async with self._pool.connection() as conn:
                cursor = await conn.execute("SELECT scadbuddy_relay_events(%s)", (WRITE_BATCH,))
                row = await cursor.fetchone()
            batch = int(row[0]) if row is not None else 0
            moved += batch
            self.metrics.events_published.inc(batch)
            if batch < WRITE_BATCH:
                return moved

    async def _relay(self) -> None:
        while True:
            self._waiting.clear()
            try:
                await self.relay_events()
            except asyncio.CancelledError:
                raise
            except Exception:
                # The events still wait; the next pass moves them.
                logger.exception("could not move the waiting row events to the log")
            with contextlib.suppress(TimeoutError):
                await asyncio.wait_for(self._waiting.wait(), self.relay_interval)

    async def _pruner(self) -> None:
        while True:
            await asyncio.sleep(self.prune_interval)
            await self._prune_logged()

    async def _prune_logged(self) -> None:
        try:
            await self.prune_log()
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.exception("could not prune the event log")

    def _received(self, payload: str) -> None:
        try:
            event = decode_event(payload)
        except ValueError:
            self._tap(payload, None)
            # Not an event: a payload with a broken envelope, or something else NOTIFYing
            # on the channel. A kind this process has no model for is an `OpaqueEvent`.
            logger.warning("ignored an undecodable event payload", extra={"bytes": len(payload)})
            return
        self._tap(payload, event)
        self.metrics.events_received.inc()
        # Listeners first: one that applies the event later takes `settle` here, before
        # any read can be stamped with it (#1039).
        self.local.deliver(event)
        self.last_event_id = event.id
        self.live_event_id = event.id

    def _tap(self, payload: str, event: AnyEvent | None) -> None:
        for tap in self.taps:
            try:
                tap(payload, event)
            except Exception:
                logger.exception("an event bus tap failed")

    def _connected(self, reconnected: bool) -> None:
        self._listening.set()
        if not reconnected:
            return
        # What was heard before the gap says nothing about what followed it.
        self.live_event_id = None
        logger.warning(
            "the event listener reconnected; subscribers are told to resync",
            extra={"last_event_id": self.last_event_id},
        )
        self.metrics.events_resyncs.inc()
        self.local.publish(BusResync(last_event_id=self.last_event_id))
