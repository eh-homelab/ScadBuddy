"""The activity record's writes and reads (spec 2026-10-09 §3, §5, §6)."""

from __future__ import annotations

import asyncio
import base64
import binascii
import builtins
import json
import logging
import re
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from typing import Any

from psycopg import Connection, errors, sql
from psycopg.rows import DictRow
from psycopg_pool import ConnectionPool

from scadbuddy.activity.models import FINISHED, ActivityRow, ActivityStatus
from scadbuddy.core.authorship import browser_principal, current_author
from scadbuddy.core.events import ActivityEvent
from scadbuddy.core.metrics import Metrics
from scadbuddy.core.pg_events import hold_event_log
from scadbuddy.core.tracing import current_traceparent
from scadbuddy.render.pg_store import TransactionalEvents

logger = logging.getLogger(__name__)

_WRITTEN = (
    "kind",
    "subject",
    "status",
    "title",
    "parent_id",
    "facets",
    "detail",
    "source",
    "source_id",
    "workflow_id",
    "run_id",
    "traceparent",
)
_COLUMNS = (
    "id",
    "kind",
    "principal",
    "session",
    "via_tool",
    "flow_run",
    "subject",
    "status",
    "title",
    "parent_id",
    "facets",
    "detail",
    "source",
    "source_id",
    "workflow_id",
    "run_id",
    "traceparent",
    "created_at",
    "updated_at",
    "finished_at",
)


#: ``ai_operations.status`` (agent ``src/operations/``, its CHECK); anything else raises
#: inside ``upsert_in``'s guard, so it is logged and counted, never lost in a listener task.
_AGENT_STATUS: dict[str, ActivityStatus] = {
    "running": "running",
    "succeeded": "succeeded",
    "failed": "failed",
}


#: Stored-setting defaults (``activity_ttl_seconds``, ``activity_repair_window_seconds``).
ACTIVITY_TTL_DEFAULT = 30 * 86400.0
ACTIVITY_REPAIR_WINDOW_DEFAULT = 86400.0
#: A flow run's own row is this and the run's id (`flows/activity.py` `row_of`). A row whose
#: attribution names a flow run takes that run's row as its `parent_id` (#11115).
FLOW_RUN_PREFIX = "flow_run:"
#: How far inside the TTL the repair window stays (`main.py` `_sweep_activity_logged`).
ACTIVITY_PRUNE_MARGIN = 3600.0
DEFAULT_LIMIT = 50
MAX_LIMIT = 200
#: #5596 — how many subjects one ``list_per_subject`` reads.
MAX_SUBJECTS = 200
#: The window ``facets`` counts over when its caller names none.
FACETS_WINDOW = timedelta(days=7)


@dataclass(frozen=True)
class ActivityFilter:
    """What ``list`` keeps; every field set must match, a tuple matches any member."""

    kinds: tuple[str, ...] = ()
    statuses: tuple[str, ...] = ()
    principal: str | None = None
    session: str | None = None
    via_tool: str | None = None
    subject: str | None = None
    parent: str | None = None
    #: A substring of the title, case-insensitive, or a row's exact source id (#6949 K1:
    #: an inventory operation's id, which `StillWorking` links).
    q: str | None = None
    since: datetime | None = None
    until: datetime | None = None
    #: Facet name to value, each matched as ``facets @> {name: value}``.
    facets: Mapping[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class Count:
    value: str
    count: int


@dataclass(frozen=True)
class Counts:
    principals: list[Count]
    tools: list[Count]
    subjects: list[Count]


def encode_cursor(row: ActivityRow) -> str:
    assert row.created_at is not None  # a read row has its timestamps
    raw = f"{row.created_at.isoformat()}|{row.id}"
    return base64.urlsafe_b64encode(raw.encode()).decode()


def decode_cursor(cursor: str) -> tuple[datetime, str]:
    """The position ``encode_cursor`` wrote; ValueError for anything else."""
    try:
        raw = base64.urlsafe_b64decode(cursor.encode()).decode()
    except (binascii.Error, UnicodeError) as error:
        raise ValueError("not a cursor") from error
    created, sep, activity_id = raw.partition("|")
    if not sep or not activity_id or "\x00" in activity_id:
        raise ValueError("not a cursor")
    at = datetime.fromisoformat(created)
    if at.tzinfo is None:
        raise ValueError("not a cursor")
    return at, activity_id


def _escape_like(text: str) -> str:
    return text.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


#: Placeholders are never read.
_VISIBLE = sql.SQL("source <> ''")

#: One key per subject, as the facet counts it and the filter matches it (#3856). A
#: library file's print run is written ``library-<id>`` (``library_slug``) and its print
#: subject ``library:<id>``; an output's run its bare id (``run_subject``) and its subject
#: ``output:<id>``. Both are read as the ``kind:id`` key; the rows keep what was written.
#: A model slug of exactly 32 hex digits would read as an output: none is made that way.
#: The mapping is written three times: :data:`_SUBJECT_KEY` (SQL), :func:`subject_key`
#: (Python) and ``subjectKey`` in frontend/src/mocks/features/activity.ts (the msw mock).
#: Change all three together; a test pins only the first two against each other.
_LIBRARY_RUN = re.compile(r"library-([0-9]+)")
_OUTPUT_ID = re.compile(r"[0-9a-f]{32}")
# The subject filter compares this expression, so a plain index on ``activity.subject``
# cannot serve it: ``activity_subject_key`` (migration 20261107T0625Z) is an expression
# index on this CASE, with ``created_at DESC, id DESC`` after it. Change both together.
_SUBJECT_KEY = sql.SQL(
    "CASE WHEN subject ~ '^library-[0-9]+$' THEN 'library:' || substr(subject, 9)"
    " WHEN subject ~ '^[0-9a-f]{32}$' THEN 'output:' || subject ELSE subject END"
)


def subject_key(subject: str) -> str:
    """``subject`` as :data:`_SUBJECT_KEY` reads it: the key one subject is counted and
    filtered under, whichever spelling wrote it. The msw mock's ``subjectKey`` copies it
    too (see the note above ``_LIBRARY_RUN``)."""
    if match := _LIBRARY_RUN.fullmatch(subject):
        return f"library:{match[1]}"
    if _OUTPUT_ID.fullmatch(subject):
        return f"output:{subject}"
    return subject


def _where(conditions: list[sql.Composable]) -> sql.Composable:
    return sql.SQL(" AND ").join(conditions)


def _conditions(filters: ActivityFilter) -> tuple[list[sql.Composable], list[Any]]:
    """``filters``' conditions but its ``subject``, and their parameters, in order."""
    where: list[sql.Composable] = [_VISIBLE]
    params: list[Any] = []

    def add(condition: str, *values: Any) -> None:
        where.append(sql.SQL(condition))  # fixed text from this module only
        params.extend(values)

    if filters.kinds:
        add("kind = ANY(%s)", list(filters.kinds))
    if filters.statuses:
        add("status = ANY(%s)", list(filters.statuses))
    for column, value in (
        ("principal", filters.principal),
        ("session", filters.session),
        ("via_tool", filters.via_tool),
        ("parent_id", filters.parent),
    ):
        if value is not None:
            where.append(sql.SQL("{} = %s").format(sql.Identifier(column)))
            params.append(value)
    if filters.q is not None:
        add(
            "(title ILIKE '%%' || %s || '%%' OR source_id = %s)", _escape_like(filters.q), filters.q
        )
    if filters.since is not None:
        add("created_at >= %s", filters.since)
    if filters.until is not None:
        add("created_at < %s", filters.until)
    for name, value in filters.facets.items():
        add("facets @> %s::jsonb", json.dumps({name: value}))
    return where, params


_SELECT = sql.SQL("SELECT {} FROM activity").format(
    sql.SQL(", ").join(map(sql.Identifier, _COLUMNS))
)


@dataclass(frozen=True)
class Attribution:
    principal: str
    session: str | None
    via_tool: str | None
    #: The flow run whose host call made the row (``AgentAuthor.flow_run``, #11073).
    flow_run: str | None = None


@dataclass(frozen=True)
class _RepairSource:
    """A table `ActivityIndex.repair` restores rows from: its activity ids are ``prefix``
    plus ``key``, and a row is in the window by ``created`` or ``finished`` (SQL over the
    source's alias ``r``). ``columns`` is what ``build`` reads."""

    prefix: str
    table: str
    columns: str
    build: Callable[[Any], ActivityRow]
    key: str = "r.id"
    #: Who the restored row names, from the same source row; None leaves it unattributed.
    attribution: Callable[[Any], Attribution] | None = None
    created: str = "r.created_at"
    finished: str = "r.finished_at"


class ActivityIndex:
    def __init__(
        self,
        pool: ConnectionPool[Connection[DictRow]],
        *,
        events: TransactionalEvents | None,
        metrics: Metrics | None = None,
    ) -> None:
        self.pool = pool
        self.events = events
        self.metrics = metrics
        #: By source table, the rows its last repair pass could not build: each is logged
        #: and counted when it first fails, and tried again at every pass. A pass keeps
        #: only the rows it found and could not build, so a row deleted or out of the
        #: window leaves the set.
        self._unbuildable: dict[str, set[str]] = {}

    def upsert_in(
        self,
        conn: Connection[Any],
        row: ActivityRow | Callable[[], ActivityRow],
        *,
        attribution: Attribution | None = None,
        restore: bool = False,
        reopen: bool = False,
    ) -> bool:
        """Write ``row`` in the caller's transaction, under a savepoint: a failure is
        logged and counted, and the caller's own write still commits (Review Focus 4).
        A callable is built inside the guard, so a read or a mapping that raises cannot
        abort the source's write either. ``restore`` is the repair's write: it takes the
        row's ``created_at``/``finished_at`` (the source's, never now()) and touches only
        a placeholder, so a row another writer landed meanwhile is left alone. ``reopen``
        lets an unfinished write move a finished row back, for a source whose own row can
        start again and whose writes are ordered under its row lock (a flow run's Reset).
        True when a row was written."""
        activity_id = row.id if isinstance(row, ActivityRow) else None
        try:
            with conn.transaction():
                if self.events is not None:
                    # The event log's lock before the row, as a transaction that has
                    # already published holds it while it writes this row (#3221). Taken
                    # before knowing whether the write lands: a restore that finds a real
                    # row, or a write the finished-row guard refuses, publishes nothing
                    # but still holds it until the caller commits. Taking it only after a
                    # write that landed would put the row before the lock, the inversion
                    # this exists to prevent.
                    hold_event_log(conn)
                if not isinstance(row, ActivityRow):
                    # Built under that lock, which every publisher waits on: a builder
                    # must stay a short read of its source row, never a slow call.
                    row = row()
                activity_id = row.id
                if row.traceparent is None and not restore:
                    # #9489: the writer's span is in the submit's trace when the source
                    # keeps no trace of its own; a restore runs in the sweep's span.
                    row = row.model_copy(update={"traceparent": current_traceparent()})
                values = row.model_dump(include=set(_WRITTEN))
                values["facets"] = json.dumps(values["facets"])
                values["detail"] = json.dumps(values["detail"])
                finished = row.status in FINISHED
                times = ", created_at, finished_at" if restore else ", finished_at"
                finish_value = (
                    "%(row_finished_at)s" if restore else "CASE WHEN %(finished)s THEN now() END"
                )
                created_value = ", %(row_created_at)s" if restore else ""
                update_times = (
                    ", created_at = EXCLUDED.created_at, finished_at = EXCLUDED.finished_at"
                    if restore
                    else ", finished_at = CASE WHEN %(finished)s"
                    " THEN coalesce(activity.finished_at, now()) END"
                )
                # A late or retried write never reopens a finished row, unless `reopen`.
                guard = (
                    " WHERE activity.source = ''"
                    if restore
                    else ""
                    if reopen
                    else " WHERE activity.finished_at IS NULL OR EXCLUDED.finished_at IS NOT NULL"
                )
                found = conn.execute(
                    sql.SQL(
                        "INSERT INTO activity (id, {cols}"
                        + times
                        + ") VALUES (%(id)s, {vals}"
                        + created_value
                        + ", "
                        + finish_value
                        + ") ON CONFLICT (id) DO UPDATE SET {sets}, updated_at = now()"
                        + update_times
                        + guard
                        + " RETURNING principal"
                    ).format(
                        cols=sql.SQL(", ").join(map(sql.Identifier, _WRITTEN)),
                        vals=sql.SQL(", ").join(sql.Placeholder(c) for c in _WRITTEN),
                        sets=sql.SQL(", ").join(
                            # A row keeps the trace of its first write (#9489): a later
                            # one (an operation's end, on a worker) can be in another. A
                            # write that names no parent keeps the one the attribution
                            # gave (#11115).
                            sql.SQL(
                                "{c} = coalesce(activity.{c}, EXCLUDED.{c})"
                                if c == "traceparent"
                                else "{c} = coalesce(EXCLUDED.{c}, activity.{c})"
                                if c == "parent_id"
                                else "{c} = EXCLUDED.{c}"
                            ).format(c=sql.Identifier(c))
                            for c in _WRITTEN
                        ),
                    ),
                    {
                        **values,
                        "id": row.id,
                        "finished": finished,
                        "row_created_at": row.created_at,
                        "row_finished_at": row.finished_at,
                    },
                ).fetchone()
                if found is None:
                    # A restore found a row that is no longer a placeholder, or a write
                    # would have reopened a finished one.
                    return False
                if attribution is not None:
                    found = conn.execute(
                        "UPDATE activity SET principal = coalesce(principal, %s),"
                        " session = coalesce(session, %s), via_tool = coalesce(via_tool, %s),"
                        " flow_run = coalesce(flow_run, %s),"
                        " parent_id = coalesce(parent_id, %s)"
                        " WHERE id = %s RETURNING principal",
                        (
                            attribution.principal,
                            attribution.session,
                            attribution.via_tool,
                            attribution.flow_run,
                            _run_parent(attribution.flow_run),
                            row.id,
                        ),
                    ).fetchone()
                if self.events is not None:
                    principal = None if found is None else found["principal"]
                    self.events.publish_in(
                        conn, ActivityEvent(activity_id=row.id, principal=principal)
                    )
            return True
        except Exception:
            logger.exception("an activity write failed", extra={"activity_id": activity_id})
            if self.metrics is not None:
                self.metrics.activity_write_failures.inc()
            return False

    async def attribute(
        self,
        activity_id: str,
        *,
        principal: str,
        session: str | None,
        via_tool: str | None,
        flow_run: str | None = None,
    ) -> None:
        await asyncio.to_thread(
            self._attribute, activity_id, principal, session, via_tool, flow_run
        )

    def _attribute(
        self,
        activity_id: str,
        principal: str,
        session: str | None,
        via_tool: str | None,
        flow_run: str | None = None,
    ) -> None:
        with self.pool.connection() as conn, conn.transaction():
            if self.events is not None:
                hold_event_log(conn)  # before the row, as upsert_in does
            # Only a row this fills in is written and announced: a follow that answers
            # again finds it attributed, and fans out no event for it (#3566).
            changed = conn.execute(
                "INSERT INTO activity (id, kind, principal, session, via_tool, flow_run,"
                " parent_id, status, title, source, source_id)"
                " VALUES (%s, '', %s, %s, %s, %s, %s, 'queued', '', '', '')"
                " ON CONFLICT (id) DO UPDATE SET"
                " principal = coalesce(activity.principal, EXCLUDED.principal),"
                " session = coalesce(activity.session, EXCLUDED.session),"
                " via_tool = coalesce(activity.via_tool, EXCLUDED.via_tool),"
                " flow_run = coalesce(activity.flow_run, EXCLUDED.flow_run),"
                " parent_id = coalesce(activity.parent_id, EXCLUDED.parent_id)"
                " WHERE (activity.principal IS NULL AND EXCLUDED.principal IS NOT NULL)"
                " OR (activity.session IS NULL AND EXCLUDED.session IS NOT NULL)"
                " OR (activity.via_tool IS NULL AND EXCLUDED.via_tool IS NOT NULL)"
                " OR (activity.flow_run IS NULL AND EXCLUDED.flow_run IS NOT NULL)"
                " RETURNING id",
                (activity_id, principal, session, via_tool, flow_run, _run_parent(flow_run)),
            ).fetchone()
            if changed is not None and self.events is not None:
                self.events.publish_in(
                    conn, ActivityEvent(activity_id=activity_id, principal=principal)
                )

    async def ingest_agent_operation(self, operation_id: str) -> None:
        """Mirror an ``ai_operations`` row (spec §5) that an agent pod still on SQL wrote
        and announced (``ai_operation.changed``). Rows written through the CRUD routes are
        mirrored in their own transaction (``ingest_agent_operation_in``)."""
        await asyncio.to_thread(self._ingest_agent_operation, operation_id)

    def _ingest_agent_operation(self, operation_id: str, *, restore: bool = False) -> bool:
        with self.pool.connection() as conn, conn.transaction():
            return self.ingest_agent_operation_in(conn, operation_id, restore=restore)

    def ingest_agent_operation_in(
        self, conn: Connection[Any], operation_id: str, *, restore: bool = False
    ) -> bool:
        """Mirror the ``ai_operations`` row in the caller's transaction: the API's own
        table since the agent's operations moved behind its CRUD routes (#5299 step 8,
        ``agent_data/operations.py``). A no-op when the table is not there (an app that
        skips the agent's migrations: a test's, ``tests/conftest.py``)."""
        try:
            with conn.transaction():
                op = conn.execute(
                    "SELECT id, kind, subject, status, request, result, error, principal,"
                    " session, via_tool, workflow_id, workflow_run_id, created_at, finished_at"
                    " FROM ai_operations WHERE id = %s",
                    (operation_id,),
                ).fetchone()
        except (errors.UndefinedTable, errors.UndefinedColumn):
            return False
        if op is None:
            return False
        return self.upsert_in(
            conn,
            lambda: ActivityRow(
                id=f"agent_operation:{op['id']}",
                kind=f"agent.{op['kind']}",
                subject=op["subject"] or "",
                status=_AGENT_STATUS[op["status"]],
                title=(
                    f"{op['kind'].replace('_', ' ').capitalize()} {op['subject'] or ''}"
                ).strip(),
                source="ai_operations",
                source_id=op["id"],
                workflow_id=op["workflow_id"],
                run_id=op["workflow_run_id"],
                created_at=op["created_at"],
                finished_at=op["finished_at"],
                detail={
                    "request": op["request"],
                    "result": op["result"],
                    "error": op["error"],
                },
            ),
            attribution=Attribution(op["principal"] or "browser", op["session"], op["via_tool"]),
            restore=restore,
        )

    async def ingest_inventory_operation(self, operation_id: str) -> None:
        """Mirror an ``inventory_operations`` row that scadbuddy-core wrote and announced
        (``inventory_operation.changed``, #6949 K1, R-K1-22)."""
        await asyncio.to_thread(self._ingest_inventory_operation, operation_id)

    def _ingest_inventory_operation(self, operation_id: str, *, restore: bool = False) -> bool:
        with self.pool.connection() as conn, conn.transaction():
            return self.ingest_inventory_operation_in(conn, operation_id, restore=restore)

    def ingest_inventory_operation_in(
        self, conn: Connection[Any], operation_id: str, *, restore: bool = False
    ) -> bool:
        """Mirror the ``inventory_operations`` row in the caller's transaction: its kind is
        the activity's name (``inventory.Take``), its title the kind's label and the
        subject. Go alone writes the row; this reads it. A no-op for no such row."""
        from scadbuddy.inventory.activity import title

        op = conn.execute(
            "SELECT id, kind, subject, status, workflow_id, attempt, actor, problem,"
            " last_error, traceparent, created_at, finished_at FROM inventory_operations"
            " WHERE id = %s",
            (operation_id,),
        ).fetchone()
        if op is None:
            return False
        actor = op["actor"] or {}
        return self.upsert_in(
            conn,
            lambda: ActivityRow(
                id=f"inventory_operation:{op['id']}",
                kind=op["kind"],
                subject=op["subject"],
                status=_AGENT_STATUS[op["status"]],
                title=title(op["kind"], op["subject"]),
                source="inventory_operations",
                source_id=op["id"],
                workflow_id=op["workflow_id"],
                traceparent=op["traceparent"],
                created_at=op["created_at"],
                finished_at=op["finished_at"],
                detail={
                    "problem": op["problem"],
                    "attempt": op["attempt"],
                    "last_error": op["last_error"],
                },
            ),
            attribution=Attribution(
                actor.get("principal") or actor.get("kind") or "browser",
                actor.get("session"),
                None,
                # The flow run the write was made from (`orders/actor.py` `current_actor`).
                actor.get("run_id"),
            ),
            restore=restore,
        )

    async def prune(self, ttl: float, placeholder_ttl: float) -> int:
        """Delete finished rows older than ``ttl`` seconds and placeholders older than
        ``placeholder_ttl`` (long enough for ``repair`` to fill one, and no longer)."""
        return await asyncio.to_thread(self._prune, ttl, placeholder_ttl)

    def _prune(self, ttl: float, placeholder_ttl: float) -> int:
        with self.pool.connection() as conn:
            return conn.execute(
                "DELETE FROM activity WHERE finished_at < now() - make_interval(secs => %(ttl)s)"
                " OR (source = '' AND created_at < now() - make_interval(secs => %(placeholder)s))",
                {"ttl": ttl, "placeholder": placeholder_ttl},
            ).rowcount

    async def repair(self, window: float) -> int:
        """Restore, from the sources, the rows changed within ``window`` seconds whose
        activity write was lost: no row, or only a placeholder (whose attribution stays)."""
        return await asyncio.to_thread(self._repair, window)

    def _repair(self, window: float) -> int:
        from scadbuddy.bambuddy.activity import row_of as print_row_of
        from scadbuddy.bambuddy.runs import PrintRun
        from scadbuddy.flows.activity import attribution_of
        from scadbuddy.flows.activity import row_of as flow_run_row_of
        from scadbuddy.flows.models import TERMINAL, Run
        from scadbuddy.operations.activity import row_of as operation_row_of
        from scadbuddy.operations.store import Operation
        from scadbuddy.print_watch.activity import lan_row_of
        from scadbuddy.print_watch.activity import row_of as auto_import_row_of
        from scadbuddy.print_watch.lan import LanImport
        from scadbuddy.print_watch.store import AutoImport
        from scadbuddy.render.activity import row_of as render_row_of
        from scadbuddy.render.job_models import Job
        from scadbuddy.render.projection import PROJECTION_COLUMNS

        def timed(row: ActivityRow, found: Mapping[str, Any]) -> ActivityRow:
            row.created_at = found["created_at"]
            row.finished_at = found["finished_at"]
            return row

        terminal = ", ".join(repr(s) for s in sorted(TERMINAL))
        sources: list[_RepairSource] = [
            _RepairSource(
                "render:",
                "render_jobs",
                ", ".join(f"r.{c}" for c in PROJECTION_COLUMNS),
                lambda f: timed(
                    render_row_of(Job.model_validate({c: f[c] for c in PROJECTION_COLUMNS})), f
                ),
            ),
            _RepairSource(
                "operation:",
                "operations",
                "r.id, r.kind, r.subject, r.status, r.result, r.error, r.created_at,"
                " r.finished_at, r.workflow_id, r.workflow_run_id, r.request",
                lambda f: timed(
                    operation_row_of(
                        Operation.model_validate(f),
                        f["workflow_id"],
                        f["workflow_run_id"],
                        f["request"],
                    ),
                    f,
                ),
            ),
            _RepairSource(
                "print_run:",
                "print_runs",
                "r.id, r.output_id, r.status, r.created_at, r.finished_at, r.result, r.error,"
                " (r.status = 'failed' AND r.enqueue_attempted) AS may_have_queued,"
                " r.workflow_id, r.workflow_run_id, r.slug",
                lambda f: timed(
                    print_row_of(
                        PrintRun.model_validate(f),
                        f["slug"] or "",
                        f["workflow_id"],
                        f["workflow_run_id"],
                    ),
                    f,
                ),
            ),
            # #4699: the print watcher's rows. Keyed by archive, with one time (`seen_at`):
            # the watcher writes each row finished, with its activity row.
            _RepairSource(
                "print_auto_import:",
                "print_auto_imports",
                ", ".join(f"r.{c}" for c in AutoImport.model_fields)
                + ", r.seen_at AS created_at, r.seen_at AS finished_at",
                lambda f: timed(auto_import_row_of(AutoImport.model_validate(f)), f),
                key="r.archive_id::text",
                created="r.seen_at",
                finished="r.seen_at",
            ),
            # #4699 phase 4: a LAN-only printer's records, keyed by their own id.
            _RepairSource(
                "print_auto_import:lan:",
                "print_lan_imports",
                ", ".join(
                    "r.printer::text AS printer_id" if c == "printer_id" else f"r.{c}"
                    for c in LanImport.model_fields
                )
                + ", r.seen_at AS created_at, r.seen_at AS finished_at",
                lambda f: timed(lan_row_of(LanImport.model_validate(f)), f),
                key="r.id::text",
                created="r.seen_at",
                finished="r.seen_at",
            ),
            # #11115: a flow run's own row. The run keeps no end time: a finished run's
            # last write is its end. An open run is restored whenever its row is lost,
            # however long it has waited: the prune deletes only finished rows, so a
            # restored open row stays.
            _RepairSource(
                FLOW_RUN_PREFIX,
                "workflow_runs",
                "r.id, r.definition_id, r.version, r.name, r.status, r.result,"
                " r.workflow_id, r.workflow_run_id, r.started_by, r.created_at, r.updated_at,"
                f" CASE WHEN r.status IN ({terminal}) THEN r.updated_at END AS finished_at",
                lambda f: timed(flow_run_row_of(Run.model_validate(f)), f),
                finished=f"CASE WHEN r.status IN ({terminal}) THEN r.updated_at ELSE now() END",
                attribution=lambda f: attribution_of(f["started_by"]),
            ),
        ]
        restored = 0
        for source in sources:
            try:
                restored += self._repair_source(window, source)
            except Exception:
                logger.exception("an activity repair failed", extra={"table": source.table})
                self._count_failure()
        try:
            with self.pool.connection() as conn:
                agent_ids = [
                    r["id"]
                    for r in conn.execute(
                        self._missing("agent_operation:", "ai_operations", "r.id"),
                        {"window": window},
                    ).fetchall()
                ]
        except errors.UndefinedTable:
            agent_ids = []
        except Exception:
            logger.exception("an activity repair failed", extra={"table": "ai_operations"})
            self._count_failure()
            agent_ids = []
        for agent_id in agent_ids:
            try:
                restored += self._ingest_agent_operation(agent_id, restore=True)
            except Exception:
                logger.exception("an activity repair failed", extra={"activity_id": agent_id})
                self._count_failure()
        # #6949 K1 (C13): scadbuddy-core's inventory operations, whose notice the API
        # missed while it was down.
        try:
            with self.pool.connection() as conn:
                inventory_ids = [
                    r["id"]
                    for r in conn.execute(
                        self._missing("inventory_operation:", "inventory_operations", "r.id"),
                        {"window": window},
                    ).fetchall()
                ]
        except Exception:
            logger.exception("an activity repair failed", extra={"table": "inventory_operations"})
            self._count_failure()
            inventory_ids = []
        for inventory_id in inventory_ids:
            try:
                restored += self._ingest_inventory_operation(inventory_id, restore=True)
            except Exception:
                logger.exception("an activity repair failed", extra={"activity_id": inventory_id})
                self._count_failure()
        return restored

    def _count_failure(self) -> None:
        if self.metrics is not None:
            self.metrics.activity_write_failures.inc()

    @staticmethod
    def _missing(
        prefix: str,
        table: str,
        columns: str,
        *,
        key: str = "r.id",
        created: str = "r.created_at",
        finished: str = "r.finished_at",
    ) -> sql.Composed:
        return sql.SQL(
            "SELECT {columns}, {prefix} || {key} AS repair_id"
            " FROM {table} r LEFT JOIN activity a ON a.id = {prefix} || {key}"
            " WHERE (a.id IS NULL OR a.source = '')"
            " AND ({created} >= now() - make_interval(secs => %(window)s)"
            " OR {finished} >= now() - make_interval(secs => %(window)s))"
        ).format(
            columns=sql.SQL(columns),
            table=sql.Identifier(table),
            prefix=sql.Literal(prefix),
            key=sql.SQL(key),
            created=sql.SQL(created),
            finished=sql.SQL(finished),
        )

    def _repair_source(self, window: float, source: _RepairSource) -> int:
        restored = 0
        build = source.build
        with self.pool.connection() as conn:
            found = conn.execute(
                self._missing(
                    source.prefix,
                    source.table,
                    source.columns,
                    key=source.key,
                    created=source.created,
                    finished=source.finished,
                ),
                {"window": window},
            ).fetchall()
            # The pool is autocommit (the projection's), so each row's `upsert_in`
            # commits on its own. Keep it so: a restore takes the event log's lock, which
            # is held to commit, and one transaction over the whole pass would hold every
            # publisher up until its end.
            known = self._unbuildable.get(source.table, set())
            failed: set[str] = set()
            for row in found:
                activity_id = row.pop("repair_id")
                try:
                    built = build(row)
                    attribution = None if source.attribution is None else source.attribution(row)
                except Exception:
                    # An open source row stays in the window, so it fails at every pass.
                    failed.add(activity_id)
                    # A pass that stops early keeps what it knew of the rows it never tried.
                    self._unbuildable[source.table] = known | failed
                    if activity_id not in known:
                        logger.exception(
                            "an activity row could not be built for its repair",
                            extra={"activity_id": activity_id},
                        )
                        self._count_failure()
                    continue
                restored += self.upsert_in(conn, built, attribution=attribution, restore=True)
        self._unbuildable[source.table] = failed
        return restored

    async def get(self, activity_id: str) -> ActivityRow | None:
        return await asyncio.to_thread(self._get, activity_id)

    def _get(self, activity_id: str) -> ActivityRow | None:
        with self.pool.connection() as conn:
            found = conn.execute(
                sql.SQL("{} WHERE id = %s AND source <> ''").format(_SELECT), (activity_id,)
            ).fetchone()
        return None if found is None else ActivityRow.model_validate(found)

    async def list(
        self,
        filters: ActivityFilter,
        *,
        cursor: tuple[datetime, str] | None = None,
        limit: int = DEFAULT_LIMIT,
    ) -> tuple[list[ActivityRow], str | None]:
        """Newest first, and the cursor of the next page (None on the last)."""
        return await asyncio.to_thread(self._list, filters, cursor, limit)

    def _list(
        self,
        filters: ActivityFilter,
        cursor: tuple[datetime, str] | None,
        limit: int,
    ) -> tuple[builtins.list[ActivityRow], str | None]:
        if not 1 <= limit <= MAX_LIMIT:
            raise ValueError(f"limit must be 1 to {MAX_LIMIT}")
        where, params = _conditions(filters)
        if filters.subject is not None:
            # Either spelling finds the rows of both (#3856).
            where.append(sql.SQL("{} = %s").format(_SUBJECT_KEY))
            params.append(subject_key(filters.subject))
        if cursor is not None:
            where.append(sql.SQL("(created_at, id) < (%s, %s)"))
            params.extend(cursor)
        params.append(limit + 1)
        with self.pool.connection() as conn:
            found = conn.execute(
                sql.SQL("{} WHERE {} ORDER BY created_at DESC, id DESC LIMIT %s").format(
                    _SELECT, _where(where)
                ),
                params,
            ).fetchall()
        rows = [ActivityRow.model_validate(r) for r in found[:limit]]
        return rows, encode_cursor(rows[-1]) if len(found) > limit else None

    async def list_per_subject(
        self,
        filters: ActivityFilter,
        subjects: builtins.list[str],
        *,
        limit: int = DEFAULT_LIMIT,
    ) -> tuple[builtins.list[ActivityRow], dict[str, str]]:
        """#5596 — each subject's newest ``limit`` rows that match ``filters`` (its
        ``subject`` is not read), newest first over all, and the cursor of each subject's
        next page, by the subject as given: pass it to ``list`` with that one subject.
        One query: each subject is a keyset read of ``activity_subject_key``."""
        return await asyncio.to_thread(self._list_per_subject, filters, subjects, limit)

    def _list_per_subject(
        self,
        filters: ActivityFilter,
        subjects: builtins.list[str],
        limit: int,
    ) -> tuple[builtins.list[ActivityRow], dict[str, str]]:
        if not 1 <= limit <= MAX_LIMIT:
            raise ValueError(f"limit must be 1 to {MAX_LIMIT}")
        if not 1 <= len(subjects) <= MAX_SUBJECTS:
            raise ValueError(f"subjects must be 1 to {MAX_SUBJECTS}")
        # One read per key, whichever spelling named it; the first spelling names it back.
        given: dict[str, str] = {}
        for subject in subjects:
            given.setdefault(subject_key(subject), subject)
        where, params = _conditions(filters)
        where.append(sql.SQL("{} = s.key").format(_SUBJECT_KEY))
        query = sql.SQL(
            "SELECT s.key AS subject_key_, a.* FROM unnest(%s::text[]) AS s(key)"
            " CROSS JOIN LATERAL ({} WHERE {} ORDER BY created_at DESC, id DESC LIMIT %s) a"
            " ORDER BY a.created_at DESC, a.id DESC"
        ).format(_SELECT, _where(where))
        with self.pool.connection() as conn:
            found = conn.execute(query, [list(given), *params, limit + 1]).fetchall()
        rows: builtins.list[ActivityRow] = []
        counts: dict[str, int] = {}
        last: dict[str, ActivityRow] = {}
        for record in found:
            values = dict(record)
            key = values.pop("subject_key_")
            counts[key] = counts.get(key, 0) + 1
            if counts[key] > limit:
                continue
            row = ActivityRow.model_validate(values)
            rows.append(row)
            last[key] = row
        cursors = {given[key]: encode_cursor(last[key]) for key, n in counts.items() if n > limit}
        return rows, cursors

    async def children(self, activity_id: str) -> builtins.list[ActivityRow]:
        return await asyncio.to_thread(self._children, activity_id)

    def _children(self, activity_id: str) -> builtins.list[ActivityRow]:
        where: builtins.list[sql.Composable] = [_VISIBLE, sql.SQL("parent_id = %s")]
        with self.pool.connection() as conn:
            found = conn.execute(
                sql.SQL("{} WHERE {} ORDER BY created_at, id").format(_SELECT, _where(where)),
                [activity_id],
            ).fetchall()
        return [ActivityRow.model_validate(r) for r in found]

    async def counts(self, *, since: datetime | None, until: datetime | None = None) -> Counts:
        """The principals, tools and subjects present since ``since`` (default the last
        ``FACETS_WINDOW``) and before ``until`` when given, most frequent first."""
        return await asyncio.to_thread(self._counts, since, until)

    def _counts(self, since: datetime | None, until: datetime | None) -> Counts:
        start = since if since is not None else datetime.now(UTC) - FACETS_WINDOW
        clauses: builtins.list[sql.Composable] = [_VISIBLE, sql.SQL("created_at >= %s")]
        params: list[datetime] = [start]
        if until is not None:
            clauses.append(sql.SQL("created_at < %s"))
            params.append(until)
        where = _where(clauses)
        counted: dict[str, list[Count]] = {}
        with self.pool.connection() as conn:
            for column, blank in (("principal", None), ("via_tool", None), ("subject", "")):
                present = sql.SQL("{} IS NOT NULL").format(sql.Identifier(column))
                if blank is not None:
                    present = sql.SQL("{} <> ''").format(sql.Identifier(column))
                # A subject is counted once under its key, whichever spelling wrote it (#3856).
                value: sql.Composable = (
                    _SUBJECT_KEY if column == "subject" else sql.Identifier(column)
                )
                found = conn.execute(
                    sql.SQL(
                        "SELECT {v} AS value, count(*) AS count FROM activity"
                        " WHERE {where} AND {present} GROUP BY 1 ORDER BY count DESC, 1"
                    ).format(v=value, where=where, present=present),
                    params,
                ).fetchall()
                counted[column] = [Count(r["value"], r["count"]) for r in found]
        return Counts(counted["principal"], counted["via_tool"], counted["subject"])


def _run_parent(flow_run: str | None) -> str | None:
    """The activity id of the flow run's own row, the parent of a row it made (#11115)."""
    return None if flow_run is None else f"{FLOW_RUN_PREFIX}{flow_run}"


async def attribute_request(index: ActivityIndex, activity_id: str) -> None:
    """Who started ``activity_id``: the agent author, or the browser user (spec §3), who
    is the signed-in person's principal once there is one (#4975 phase 5, D8).
    Never raises: the start it follows is already accepted, so a failure here is logged
    and counted, not a 500."""
    try:
        await _attribute_request(index, activity_id)
    except Exception:
        logger.exception("an activity attribution failed", extra={"activity_id": activity_id})
        if index.metrics is not None:
            index.metrics.activity_write_failures.inc()


async def _attribute_request(index: ActivityIndex, activity_id: str) -> None:
    author = current_author()
    if author is not None and author.principal is not None:
        await index.attribute(
            activity_id,
            principal=author.principal,
            session=author.session,
            via_tool=author.tool,
            flow_run=author.flow_run,
        )
    else:
        await index.attribute(
            activity_id, principal=browser_principal(), session=None, via_tool=None
        )
