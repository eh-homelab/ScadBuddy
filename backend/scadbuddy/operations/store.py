"""``operations`` (#1053, spec 2026-10-01 §4.2 "Our record"): one row per execution of
an ``Operation`` workflow, written only by its activities, each write with its
``operation.changed`` event in the same transaction."""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta
from typing import TYPE_CHECKING, Any, Literal

from psycopg import Connection
from psycopg.rows import DictRow
from psycopg.types.json import Jsonb
from psycopg_pool import ConnectionPool
from pydantic import BaseModel

from scadbuddy.activity.index import ActivityIndex, Attribution
from scadbuddy.bambuddy.runs import PrintRunError, TransactionalEvents
from scadbuddy.core.events import OperationEvent
from scadbuddy.operations.activity import row_of

if TYPE_CHECKING:
    from scadbuddy.core.metrics import Metrics
    from scadbuddy.workflows.operation_models import OperationAuthor

OperationStatus = Literal["running", "succeeded", "failed"]

_COLUMNS = (
    "id, kind, subject, status, result, error, created_at, finished_at,"
    " workflow_id, workflow_run_id"
)


class Operation(BaseModel):
    """One command, as ``GET /operations/{id}`` reads it."""

    id: str
    #: The kind, e.g. ``reprint``.
    kind: str
    #: What it acted on: an output id, ``archive:<id>``, ``project``, ``sidebar``.
    subject: str
    #: ``running`` until the effect finished (``succeeded``) or failed. Both are final.
    status: OperationStatus
    #: The route's answer body, once ``succeeded``.
    result: dict[str, Any] | None = None
    #: The problem the route answers with, once ``failed``.
    error: PrintRunError | None = None
    created_at: datetime
    finished_at: datetime | None = None


class OperationAccepted(Operation):
    """A route's 202: the operation to follow, and whether this request started it."""

    #: An earlier command with the same key, so this request ran nothing.
    repeated: bool = False


class OperationStore:
    def __init__(
        self,
        pool: ConnectionPool[Connection[DictRow]],
        *,
        events: TransactionalEvents | None = None,
        activity: ActivityIndex | None = None,
        metrics: Metrics | None = None,
    ) -> None:
        self._pool = pool
        self.events = events
        self.activity = activity
        #: Where each record that ends is counted and timed (#2295), and the API's 202s.
        self.metrics = metrics

    @property
    def pool(self) -> ConnectionPool[Connection[DictRow]]:
        return self._pool

    async def find(self, operation_key: str) -> Operation | None:
        """The key's newest operation, whatever its status: one key is one effect."""
        return await asyncio.to_thread(self._find, operation_key)

    async def get(self, op_id: str) -> Operation | None:
        return await asyncio.to_thread(self._get, op_id)

    async def keyed(self, kind: str, subject: str, idempotency_key: str) -> bool:
        """Whether an operation of ``kind`` on ``subject`` that the client sent with
        ``idempotency_key`` is on record, whatever its body (review #1126 1.3)."""
        return await asyncio.to_thread(self._keyed, kind, subject, idempotency_key)

    async def keyed_operation(
        self,
        kind: str,
        subject: str,
        idempotency_key: str,
        *,
        sent: dict[str, Any] | None = None,
    ) -> Operation | None:
        """The newest operation of ``kind`` on ``subject`` that the client sent with
        ``idempotency_key``, whatever its body (#5979: what a changed retry's first send
        did), or with ``sent``, only one whose request contains it (#6984)."""
        return await asyncio.to_thread(self._keyed_operation, kind, subject, idempotency_key, sent)

    async def named_by_running(self, names: list[str]) -> set[str]:
        """Those of ``names`` that the request of an operation still running contains
        (a claim's name, #1054)."""
        return await asyncio.to_thread(self._named_by_running, names)

    def subjects_of(self, kind: str) -> list[str]:
        """The subject of every operation of ``kind`` on record, oldest first: the
        tests' read (#4004), never a route's. Blocking, unlike the reads above."""
        with self._pool.connection() as conn:
            rows = conn.execute(
                "SELECT subject FROM operations WHERE kind = %s ORDER BY created_at", (kind,)
            ).fetchall()
        return [row["subject"] for row in rows]

    async def insert(
        self,
        op_id: str,
        *,
        kind: str,
        subject: str,
        operation_key: str,
        request: dict[str, Any],
        workflow_id: str,
        workflow_run_id: str,
        retention: timedelta | None,
        idempotency_key: str | None = None,
        author: OperationAuthor | None = None,
        person: str | None = None,
    ) -> Operation:
        """Record an accepted operation; the execution's row if it has one already (a
        retried activity), announced only when inserted. Prunes operations that finished
        more than ``retention`` ago; ``None`` keeps every one. ``person`` is the signed-in
        person a request no agent authored came from (#4975 phase 5), else the browser."""
        return await asyncio.to_thread(
            self._insert,
            op_id,
            kind,
            subject,
            operation_key,
            request,
            workflow_id,
            workflow_run_id,
            retention,
            idempotency_key,
            author,
            person,
        )

    async def finish(
        self,
        op_id: str,
        *,
        result: dict[str, Any] | None = None,
        error: PrintRunError | None = None,
    ) -> Operation:
        """End a running operation; a retried end finds it ended and changes nothing."""
        return await asyncio.to_thread(self._finish, op_id, result, error)

    async def running_executions(self, older_than: timedelta) -> list[tuple[str, str, str, str]]:
        """``(operation id, workflow id, workflow run id, kind)`` of each operation still
        ``running`` that was accepted more than ``older_than`` ago."""
        return await asyncio.to_thread(self._running_executions, older_than)

    def _announce(
        self,
        conn: Connection[DictRow],
        op: Operation,
        row: DictRow,
        attribution: Attribution | None = None,
    ) -> None:
        if self.activity is not None:
            self.activity.upsert_in(
                conn,
                lambda: row_of(op, row["workflow_id"], row["workflow_run_id"], row["request"]),
                attribution=attribution,
            )
        if self.events is not None:
            self.events.publish_in(
                conn, OperationEvent(operation_id=op.id, op_kind=op.kind, subject=op.subject)
            )

    def _find(self, operation_key: str) -> Operation | None:
        with self._pool.connection() as conn:
            row = conn.execute(
                f"SELECT {_COLUMNS} FROM operations WHERE operation_key = %s"
                " ORDER BY created_at DESC LIMIT 1",
                (operation_key,),
            ).fetchone()
        return Operation.model_validate(row) if row else None

    def _get(self, op_id: str) -> Operation | None:
        with self._pool.connection() as conn:
            row = conn.execute(
                f"SELECT {_COLUMNS} FROM operations WHERE id = %s", (op_id,)
            ).fetchone()
        return Operation.model_validate(row) if row else None

    def _keyed(self, kind: str, subject: str, idempotency_key: str) -> bool:
        with self._pool.connection() as conn:
            row = conn.execute(
                "SELECT 1 FROM operations"
                " WHERE idempotency_key = %s AND kind = %s AND subject = %s LIMIT 1",
                (idempotency_key, kind, subject),
            ).fetchone()
        return row is not None

    def _keyed_operation(
        self, kind: str, subject: str, idempotency_key: str, sent: dict[str, Any] | None
    ) -> Operation | None:
        # SQL NULL when unfiltered: Jsonb(None) would be the JSON null, which nothing holds.
        contains = None if sent is None else Jsonb(sent)
        with self._pool.connection() as conn:
            row = conn.execute(
                f"SELECT {_COLUMNS} FROM operations"
                " WHERE idempotency_key = %s AND kind = %s AND subject = %s"
                " AND (%s::jsonb IS NULL OR request @> %s::jsonb)"
                " ORDER BY created_at DESC LIMIT 1",
                (idempotency_key, kind, subject, contains, contains),
            ).fetchone()
        return Operation.model_validate(row) if row else None

    def _named_by_running(self, names: list[str]) -> set[str]:
        with self._pool.connection() as conn:
            rows = conn.execute(
                "SELECT name FROM unnest(%s::text[]) AS name WHERE EXISTS ("
                " SELECT 1 FROM operations"
                " WHERE status = 'running' AND strpos(request::text, name) > 0)",
                (names,),
            ).fetchall()
        return {row["name"] for row in rows}

    def _insert(
        self,
        op_id: str,
        kind: str,
        subject: str,
        operation_key: str,
        request: dict[str, Any],
        workflow_id: str,
        workflow_run_id: str,
        retention: timedelta | None,
        idempotency_key: str | None,
        author: OperationAuthor | None,
        person: str | None = None,
    ) -> Operation:
        with self._pool.connection() as conn, conn.transaction():
            if retention is not None:
                conn.execute("DELETE FROM operations WHERE finished_at < now() - %s", (retention,))
            row = conn.execute(
                "INSERT INTO operations (id, kind, subject, operation_key, status, request,"
                " workflow_id, workflow_run_id, idempotency_key)"
                " VALUES (%s, %s, %s, %s, 'running', %s, %s, %s, %s)"
                " ON CONFLICT (workflow_id, workflow_run_id) DO NOTHING"
                f" RETURNING {_COLUMNS}, request",
                (
                    op_id,
                    kind,
                    subject,
                    operation_key,
                    Jsonb(request),
                    workflow_id,
                    workflow_run_id,
                    idempotency_key,
                ),
            ).fetchone()
            if row is not None:
                op = Operation.model_validate(row)
                # A session with no principal is not the browser: it is left unattributed.
                attribution = (
                    Attribution(person or "browser", None, None)
                    if author is None
                    else Attribution(author.principal, author.session, author.tool, author.flow_run)
                    if author.principal is not None
                    else None
                )
                self._announce(conn, op, row, attribution)
                return op
            existing = conn.execute(
                f"SELECT {_COLUMNS} FROM operations"
                " WHERE workflow_id = %s AND workflow_run_id = %s",
                (workflow_id, workflow_run_id),
            ).fetchone()
        assert existing is not None  # the conflict was on this pair
        return Operation.model_validate(existing)

    def _finish(
        self, op_id: str, result: dict[str, Any] | None, error: PrintRunError | None
    ) -> Operation:
        status: OperationStatus = "failed" if error is not None else "succeeded"
        with self._pool.connection() as conn, conn.transaction():
            row = conn.execute(
                "UPDATE operations SET status = %s, result = %s, error = %s, finished_at = now()"
                f" WHERE id = %s AND status = 'running' RETURNING {_COLUMNS}, request",
                (
                    status,
                    Jsonb(result) if error is None else None,
                    Jsonb(error.model_dump(mode="json")) if error is not None else None,
                    op_id,
                ),
            ).fetchone()
            ended = None
            current = None
            if row is not None:
                ended = Operation.model_validate(row)
                self._announce(conn, ended, row)
            else:
                current = conn.execute(
                    f"SELECT {_COLUMNS} FROM operations WHERE id = %s", (op_id,)
                ).fetchone()
        if ended is not None:
            # Once committed, and only by the write that ended it: a retried finish, or
            # the lost sweep's after it, finds it ended and counts nothing (#2295).
            self._count(ended)
            return ended
        if current is None:
            raise LookupError(f"there is no operation {op_id}")
        return Operation.model_validate(current)

    def _count(self, op: Operation) -> None:
        if self.metrics is None or op.finished_at is None or op.status == "running":
            return
        took = max(0.0, (op.finished_at - op.created_at).total_seconds())
        self.metrics.operations_finished.labels(op.kind, op.status).inc()
        self.metrics.operation_duration.labels(op.kind, op.status).observe(took)

    def _running_executions(self, older_than: timedelta) -> list[tuple[str, str, str, str]]:
        with self._pool.connection() as conn:
            rows = conn.execute(
                "SELECT id, workflow_id, workflow_run_id, kind FROM operations"
                " WHERE status = 'running' AND created_at <= now() - %s ORDER BY created_at",
                (older_than,),
            ).fetchall()
        return [
            (row["id"], row["workflow_id"], row["workflow_run_id"], row["kind"]) for row in rows
        ]
