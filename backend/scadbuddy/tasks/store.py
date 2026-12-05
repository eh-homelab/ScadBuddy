"""``tasks`` (#7364): the typed questions flows ask, each state change with its
``task.changed`` event in the same transaction."""

from __future__ import annotations

from collections.abc import Collection, Sequence
from typing import Any, Literal

from psycopg import Connection
from psycopg.rows import DictRow
from psycopg.types.json import Json, Jsonb
from psycopg_pool import ConnectionPool

from scadbuddy.bambuddy.runs import TransactionalEvents
from scadbuddy.codes.parse import Code, format_code
from scadbuddy.codes.resolve import PREFIXES
from scadbuddy.core.events import TaskChanged
from scadbuddy.flows.models import TERMINAL
from scadbuddy.tasks.answer_check import attach_matches, scan_and_file_problems
from scadbuddy.tasks.models import (
    AnswerProblem,
    Task,
    TaskOpen,
    TaskQuestion,
    TaskState,
    TaskStill,
)
from scadbuddy.tasks.widgets import camera_printers, expects_entries

_QUESTION = (
    "id, run_id, source, source_id, title, schema, context, place, ui, expires_at, assignee,"
    " block_id, notify, still_printer_id, still_name, still_media_type,"
    " state, ended_reason, created_at, updated_at"
)
_COLUMNS = f"{_QUESTION}, answer, answered_by"
_STILL_SELECT = (
    "still_printer_id,"
    " CASE WHEN state = 'open' AND still_name IS NULL AND still_printer_id IS NOT NULL"
    " THEN (SELECT cs.name FROM camera_stills cs WHERE cs.printer_id = tasks.still_printer_id)"
    " ELSE still_name END AS still_name,"
    " CASE WHEN state = 'open' AND still_name IS NULL AND still_printer_id IS NOT NULL"
    " THEN (SELECT cs.media_type FROM camera_stills cs"
    " WHERE cs.printer_id = tasks.still_printer_id)"
    " ELSE still_media_type END AS still_media_type"
)
_SELECT_QUESTION = (
    "id, run_id, source, source_id, title, schema, context, place, ui, expires_at, assignee,"
    f" block_id, notify, {_STILL_SELECT}, state, ended_reason, created_at, updated_at"
)
_SELECT_COLUMNS = f"{_SELECT_QUESTION}, answer, answered_by"


def _row_to_model[T: TaskQuestion](cls: type[T], row: DictRow) -> T:
    pid = row.get("still_printer_id")
    name = row.get("still_name")
    media_type = row.get("still_media_type")
    still = (
        TaskStill(printer_id=str(pid), name=name, mediaType=media_type)
        if pid is not None and name is not None and media_type is not None
        else None
    )
    return cls.model_validate({**row, "still": still})


_MOVED = "id, run_id, state, place"


def _code_entries(code: Code | None) -> list[str] | None:
    """What a task's ``expects`` holds for a scan of ``code``: its kind (a prefix no kind
    has gives none) and the code itself."""
    if code is None:
        return None
    lookup = PREFIXES.get(code.prefix)
    kind = [f"kind:{lookup.kind}"] if lookup else []
    return [*kind, f"code:{format_code(code.prefix, code.number)}"]


class TaskNotOpenError(Exception):
    """The task is not open, so it takes no answer; ``state`` is what it is."""

    def __init__(self, state: TaskState) -> None:
        super().__init__(f"the task is {state}")
        self.state = state


class RunNotFoundError(Exception):
    """The task's run does not exist."""


class RunEndedError(Exception):
    """The task's run has ended, so it opens no task."""


class BlockEndedError(Exception):
    """The print block the task names has ended, or its run or the block is gone, so it
    opens no task (#9889)."""


def _block_ended_in(conn: Connection[DictRow], block_id: str) -> bool:
    """Whether the block ``block_id`` (`<print run id>:<n>`) has ended, or its run or the
    block is gone. The run's row is read ``FOR SHARE``, so a write that ends the block
    meanwhile waits for the caller's transaction, and its ``print.unblocked`` comes after
    the caller's commit."""
    run_id = block_id.rpartition(":")[0]
    row = conn.execute(
        "SELECT result FROM print_runs WHERE id = %s FOR SHARE", (run_id,)
    ).fetchone()
    result = row["result"] if row is not None else None
    blocks = result.get("blocks") if isinstance(result, dict) else None
    for block in blocks if isinstance(blocks, list) else []:
        if isinstance(block, dict) and block.get("block_id") == block_id:
            return block.get("ended_at") is not None
    return True


class UnknownPrinterError(ValueError):
    """A `camera` block of the task's context names a printer that is not in the registry,
    so no task is opened (#9889)."""


def _check_camera_printers(conn: Connection[DictRow], context: list[dict[str, Any]]) -> str | None:
    named = camera_printers(context)
    if not named:
        return None
    known = {
        row["id"]
        for row in conn.execute(
            "SELECT id::text AS id FROM printers WHERE id::text = ANY(%s)", (named,)
        ).fetchall()
    }
    for printer in named:
        if printer not in known:
            raise UnknownPrinterError(
                f"context camera: no printer has the id {printer}; use an id from list_printers"
            )
    return named[0]


class RunBehindError(Exception):
    """The row of an open run does not know the caller's execution yet: a Reset made in
    Temporal, which the sweep has not followed. The same write again is taken once it has.
    If the run ends first, it changes nothing and returns the row as it stands."""


class TaskStore:
    def __init__(
        self,
        pool: ConnectionPool[Connection[DictRow]],
        *,
        events: TransactionalEvents | None = None,
    ) -> None:
        self._pool = pool
        self.events = events

    def open(self, task: TaskOpen, *, workflow_run_id: str | None = None) -> Task:
        """Insert the task. The same id again returns the row as it is, whatever the run's
        state. A new task needs a run that has not ended: the run's row is read ``FOR
        SHARE`` in the transaction, so a run that ends meanwhile waits for the insert (and
        cancels the task), or ends first and refuses it. An execution ``workflow_run_id``
        that a Reset replaced opens none: its run goes on without it. A task that names a
        block opens only while the block is open: its run's row is read ``FOR SHARE`` in
        the transaction, as the flow run's is (`_block_ended_in`). Raises
        `RunNotFoundError`, `RunEndedError`, `BlockEndedError` and, for a `camera` block of a
        printer that is not in the registry, `UnknownPrinterError`."""
        with self._pool.connection() as conn, conn.transaction():
            row = conn.execute(f"SELECT {_COLUMNS} FROM tasks WHERE id = %s", (task.id,)).fetchone()
            if row is None:
                run = conn.execute(
                    "SELECT status, coalesce(%s = ANY(superseded_run_ids), false) AS replaced"
                    " FROM workflow_runs WHERE id = %s FOR SHARE",
                    (workflow_run_id, task.run_id),
                ).fetchone()
                if run is None:
                    raise RunNotFoundError(task.run_id)
                if run["replaced"] or run["status"] in TERMINAL:
                    # An earlier attempt may have committed while this one waited.
                    held = conn.execute(
                        f"SELECT {_COLUMNS} FROM tasks WHERE id = %s", (task.id,)
                    ).fetchone()
                    if held is None:
                        raise RunEndedError(task.run_id)
                    return _row_to_model(Task, held)
                if task.block_id is not None and _block_ended_in(conn, task.block_id):
                    raise BlockEndedError(task.block_id)
                still_printer_id = _check_camera_printers(conn, task.context)
                still_name: str | None = None
                still_media_type: str | None = None
                if still_printer_id is not None:
                    still_row = conn.execute(
                        "SELECT name, media_type FROM camera_stills WHERE printer_id = %s",
                        (still_printer_id,),
                    ).fetchone()
                    if still_row is not None:
                        still_name = still_row["name"]
                        still_media_type = still_row["media_type"]
                row = conn.execute(
                    "INSERT INTO tasks (id, run_id, title, schema, context, place, ui, expires_at,"
                    " assignee, expects, block_id, notify,"
                    " still_printer_id, still_name, still_media_type)"
                    " VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)"
                    " ON CONFLICT (id) DO NOTHING"
                    f" RETURNING {_COLUMNS}",
                    (
                        task.id,
                        task.run_id,
                        task.title,
                        Json(task.schema_),
                        Jsonb(task.context),
                        task.place,
                        task.ui,
                        task.expires_at,
                        task.assignee,
                        expects_entries(task.schema_),
                        task.block_id,
                        task.notify,
                        still_printer_id,
                        still_name,
                        still_media_type,
                    ),
                ).fetchone()
                if row is None:
                    row = conn.execute(
                        f"SELECT {_COLUMNS} FROM tasks WHERE id = %s", (task.id,)
                    ).fetchone()
                else:
                    self._announce(conn, row)
        assert row is not None
        return _row_to_model(Task, row)

    def get(self, task_id: str) -> Task | None:
        with self._pool.connection() as conn:
            row = conn.execute(
                f"SELECT {_SELECT_COLUMNS} FROM tasks WHERE id = %s", (task_id,)
            ).fetchone()
        return _row_to_model(Task, row) if row else None

    def of_run(self, run_id: str, ids: Collection[str]) -> dict[str, TaskQuestion]:
        """The run's tasks among ``ids``, by id, without their answers."""
        if not ids:
            return {}
        with self._pool.connection() as conn:
            rows = conn.execute(
                f"SELECT {_SELECT_QUESTION} FROM tasks WHERE run_id = %s AND id = ANY(%s::text[])",
                (run_id, [*ids]),
            ).fetchall()
        return {row["id"]: _row_to_model(TaskQuestion, row) for row in rows}

    def answer_problems(
        self, task_id: str, schema: dict[str, Any], answer: dict[str, Any]
    ) -> list[AnswerProblem]:
        """What the answer's scan and photo fields name wrongly (`answer_check.py`)."""
        with self._pool.connection() as conn:
            return scan_and_file_problems(conn, task_id, schema, answer)

    def attaches_here(self, task_id: str, ref: str, code: str | None) -> bool:
        """#9003 — whether the task is open and a photo or file field of it attaches its
        upload to ``ref`` (``code``: the code core resolved for a field's `attach_to`)."""
        with self._pool.connection() as conn:
            row = conn.execute(
                "SELECT schema FROM tasks WHERE id = %s AND state = 'open'", (task_id,)
            ).fetchone()
            return row is not None and attach_matches(conn, row["schema"], ref, code)

    def list(
        self,
        *,
        state: TaskState | None = "open",
        places: tuple[str, ...] | None = None,
        code: Code | None = None,
        assignee: str | None = None,
        limit: int = 100,
        flows_only: bool = False,
        notify: bool | None = None,
    ) -> list[TaskQuestion]:
        """Tasks without their answers, oldest first. ``places``: the tasks at any of them.
        ``code`` is a parsed code: only open tasks that expect its kind or the code itself.
        ``flows_only`` leaves out the assistant's entries (`source` `pending_input`).
        ``notify``: only the notices (True) or only the other tasks (False)."""
        with self._pool.connection() as conn:
            rows = conn.execute(
                f"SELECT {_SELECT_QUESTION} FROM tasks"
                " WHERE (%(state)s::text IS NULL OR state = %(state)s)"
                " AND (%(places)s::text[] IS NULL OR place = ANY(%(places)s))"
                " AND (%(assignee)s::text IS NULL OR assignee = %(assignee)s)"
                " AND (%(code)s::text[] IS NULL OR (state = 'open' AND expects && %(code)s))"
                " AND (NOT %(flows_only)s OR source = 'flow')"
                " AND (%(notify)s::boolean IS NULL OR notify = %(notify)s)"
                " ORDER BY created_at, id LIMIT %(limit)s",
                {
                    "state": state,
                    "places": None if places is None else list(places),
                    "assignee": assignee,
                    "code": _code_entries(code),
                    "limit": limit,
                    "flows_only": flows_only,
                    "notify": notify,
                },
            ).fetchall()
        return [_row_to_model(TaskQuestion, row) for row in rows]

    def mark_answered(
        self,
        task_id: str,
        answer: dict[str, Any],
        by: str | None,
        workflow_run_id: str,
        *,
        final: bool = False,
    ) -> Task:
        """Record the answer the run's execution ``workflow_run_id`` took. An open task, and
        one its run's end cancelled or its block's end ended before this mark, is answered:
        the answer reached the run first. The same answer again
        changes nothing but a missing ``by``, which it fills in. A task with another answer
        and an expired one raise `TaskNotOpenError`. A missing task raises `KeyError`.

        A Reset undoes an answer, so when the run is at another execution nothing changes
        and the row is returned as it stands. The run's row is locked before the task's, as
        `open` and `FlowStore._reset_run` do: a Reset under way commits first, and a later
        one waits.

        ``final`` is the run's own mark, of the answer its script gets. It replaces another
        answer and who gave it, and leaves an expired task as it stands. From an execution
        that the row of an open run does not know yet, it raises `RunBehindError`. From one
        that the row of an ended run does not know, it changes nothing and the row is
        returned as it stands: the sweep follows no run that ended, so a refusal might never
        end. (A Reset through ScadBuddy whose commit was lost is the exception: its retry
        moves such a row, #7413.)"""
        with self._pool.connection() as conn, conn.transaction():
            run = self._run_of(conn, task_id, workflow_run_id)
            row = conn.execute(
                f"SELECT {_COLUMNS}, answer = %s::jsonb AS same FROM tasks"
                " WHERE id = %s FOR UPDATE",
                (Jsonb(answer), task_id),
            ).fetchone()
            if run is None or row is None:
                raise KeyError(task_id)
            if not run["current"]:
                if final and run["behind"]:
                    raise RunBehindError(task_id)
                return _row_to_model(Task, row)
            state, same = row["state"], row["state"] == "answered" and row["same"]
            if state == "expired" and final:
                return _row_to_model(Task, row)
            if state == "expired" or (state == "answered" and not same and not final):
                raise TaskNotOpenError(state)
            if not same or (row["answered_by"] is None and by is not None):
                row = conn.execute(
                    "UPDATE tasks SET state = 'answered', answer = %s, answered_by = %s,"
                    f" ended_reason = NULL, updated_at = now() WHERE id = %s RETURNING {_COLUMNS}",
                    (Jsonb(answer), by, task_id),
                ).fetchone()
                assert row is not None
                if state != "answered":
                    self._announce(conn, row)
        return _row_to_model(Task, row)

    def answer_pending(self, task_id: str, answer: dict[str, Any], by: str, responder: str) -> Task:
        """Record a person's answer to an open `pending_input` task (#9275), for the agent to
        give to the entry through its one respond path (core's area `pending-tasks`). The same
        answer again by the same responder returns the row as it stands. Another answer, or a
        task that is not open, raises `TaskNotOpenError`; a missing task, or one of a flow,
        raises `KeyError`."""
        with self._pool.connection() as conn, conn.transaction():
            row = conn.execute(
                f"SELECT {_COLUMNS}, responder, answer = %s::jsonb AS same FROM tasks"
                " WHERE id = %s AND source = 'pending_input' FOR UPDATE",
                (Jsonb(answer), task_id),
            ).fetchone()
            if row is None:
                raise KeyError(task_id)
            if row["state"] == "answered" and row["same"] and row["responder"] == responder:
                return _row_to_model(Task, row)
            if row["state"] != "open":
                raise TaskNotOpenError(row["state"])
            row = conn.execute(
                "UPDATE tasks SET state = 'answered', answer = %s, answered_by = %s,"
                " responder = %s, updated_at = now() WHERE id = %s"
                f" RETURNING {_COLUMNS}",
                (Jsonb(answer), by, responder, task_id),
            ).fetchone()
            assert row is not None
            self._announce(conn, row)
        return _row_to_model(Task, row)

    def close_or_current(
        self,
        task_id: str,
        state: Literal["expired", "cancelled"],
        *,
        workflow_run_id: str | None = None,
    ) -> Task | None:
        """End an open task. One that was not open is returned as it stands; ``None`` for a
        missing task.

        With ``workflow_run_id`` it is that execution's own close of a question it took no
        answer to, so it replaces an answer, or the `ended` of a block's end, too. The
        executions are as `mark_answered`'s with ``final``, and so is the order of the
        locks."""
        with self._pool.connection() as conn, conn.transaction():
            closes: tuple[TaskState, ...] = ("open",)
            if workflow_run_id is not None:
                run = self._run_of(conn, task_id, workflow_run_id)
                if run is None:
                    return None
                if run["behind"]:
                    raise RunBehindError(task_id)
                closes = ("open", "answered", "ended") if run["current"] else ()
            row = conn.execute(
                f"SELECT {_COLUMNS} FROM tasks WHERE id = %s FOR UPDATE", (task_id,)
            ).fetchone()
            if row is not None and row["state"] in closes:
                row = conn.execute(
                    "UPDATE tasks SET state = %s, answer = NULL, answered_by = NULL,"
                    " ended_reason = NULL,"
                    f" updated_at = now() WHERE id = %s RETURNING {_COLUMNS}",
                    (state, task_id),
                ).fetchone()
                assert row is not None
                self._announce(conn, row)
        return _row_to_model(Task, row) if row else None

    #: A task its block's end still has to finish (#9889): open, or ended while its run
    #: still runs, whose call may not be resolved yet.
    _TO_END = (
        "t.block_id IS NOT NULL AND (t.state = 'open'"
        " OR (t.state = 'ended' AND NOT r.status = ANY(%(ended)s)))"
    )

    def block_tasks(self, block_id: str) -> Sequence[tuple[str, str, TaskState]]:
        """The tasks tied to the print block ``block_id`` (#9889) that its end still has to
        finish: each open one, and each ended one whose run has not ended. Each is
        ``(task id, its run's workflow id, state)``, oldest first."""
        with self._pool.connection() as conn:
            rows = conn.execute(
                "SELECT t.id, r.workflow_id, t.state FROM tasks t"
                " JOIN workflow_runs r ON r.id = t.run_id"
                f" WHERE t.block_id = %(block)s AND {self._TO_END}"
                " ORDER BY t.created_at, t.id",
                {"block": block_id, "ended": sorted(TERMINAL)},
            ).fetchall()
        return [(row["id"], row["workflow_id"], row["state"]) for row in rows]

    def blocks_to_end(self) -> Sequence[str]:
        """The print blocks of the tasks `block_tasks` would give (#9889)."""
        with self._pool.connection() as conn:
            rows = conn.execute(
                "SELECT DISTINCT t.block_id FROM tasks t JOIN workflow_runs r ON r.id = t.run_id"
                f" WHERE {self._TO_END} ORDER BY t.block_id",
                {"ended": sorted(TERMINAL)},
            ).fetchall()
        return [row["block_id"] for row in rows]

    def mark_ended(self, task_id: str, reason: str) -> Task | None:
        """End an open task whose print block ended (#9889), with ``reason`` for its card.
        A task that is not open is returned as it stands; ``None`` for a missing task."""
        with self._pool.connection() as conn, conn.transaction():
            row = conn.execute(
                "UPDATE tasks SET state = 'ended', ended_reason = %s, updated_at = now()"
                f" WHERE id = %s AND state = 'open' RETURNING {_COLUMNS}",
                (reason, task_id),
            ).fetchone()
            if row is not None:
                self._announce(conn, row)
            else:
                row = conn.execute(
                    f"SELECT {_COLUMNS} FROM tasks WHERE id = %s", (task_id,)
                ).fetchone()
        return _row_to_model(Task, row) if row else None

    def reopen_in(self, conn: Connection[DictRow], run_id: str, task_id: str) -> None:
        """Open the run's task again, with no answer, if it is not open: the run waits for
        it. In the caller's transaction, with the caller's order as `match_waiting_in`."""
        with conn.transaction():
            row = conn.execute(
                "UPDATE tasks SET state = 'open', answer = NULL, answered_by = NULL,"
                " ended_reason = NULL, updated_at = now()"
                " WHERE id = %s AND run_id = %s AND state <> 'open'"
                f" RETURNING {_MOVED}",
                (task_id, run_id),
            ).fetchone()
            if row is not None:
                self._announce(conn, row)

    def cancel_for_run_in(self, conn: Connection[DictRow], run_id: str) -> int:
        """Cancel every open task of the run, in the caller's transaction. Call this
        before the caller publishes its own event. Publishing takes the event log's
        advisory lock, and this takes row locks. `mark_answered` takes them in the other
        order, so after a publish the two deadlock."""
        with conn.transaction():
            rows = conn.execute(
                "UPDATE tasks SET state = 'cancelled', updated_at = now()"
                f" WHERE run_id = %s AND state = 'open' RETURNING {_MOVED}",
                (run_id,),
            ).fetchall()
            for row in rows:
                self._announce(conn, row)
            return len(rows)

    def delete_for_run_in(self, conn: Connection[DictRow], run_id: str) -> Sequence[DictRow]:
        """Delete the run's tasks with the run, in the caller's transaction. The ones that
        were open, for `announce_cancelled_in` once the caller has taken its row locks."""
        rows = conn.execute(
            f"DELETE FROM tasks WHERE run_id = %s RETURNING {_MOVED}", (run_id,)
        ).fetchall()
        return [row for row in rows if row["state"] == "open"]

    def announce_cancelled_in(self, conn: Connection[DictRow], rows: Sequence[DictRow]) -> None:
        for row in rows:
            self._announce(conn, {**row, "state": "cancelled"})

    def match_waiting_in(
        self,
        conn: Connection[DictRow],
        run_id: str,
        waiting_ids: Collection[str],
        done_ids: Collection[str],
    ) -> int:
        """Make the run's tasks match a run that was reset, in the caller's transaction.
        An open task in neither set is cancelled. A task in ``waiting_ids`` that is not
        open opens again, with no answer. A task in ``done_ids`` stays as it is, and so
        does any other task that is not open. Returns how many rows changed. Call this
        before the caller publishes its own event. Publishing takes the event log's
        advisory lock, and this takes row locks. `mark_answered` takes them in the other
        order, so after a publish the two deadlock."""
        waiting, done = list(waiting_ids), list(done_ids)
        with conn.transaction():
            cancelled = conn.execute(
                "UPDATE tasks SET state = 'cancelled', updated_at = now()"
                " WHERE run_id = %s AND state = 'open'"
                " AND id <> ALL(%s::text[]) AND id <> ALL(%s::text[])"
                f" RETURNING {_MOVED}",
                (run_id, waiting, done),
            ).fetchall()
            reopened = conn.execute(
                "UPDATE tasks SET state = 'open', answer = NULL, answered_by = NULL,"
                " ended_reason = NULL, updated_at = now() WHERE run_id = %s AND state <> 'open'"
                " AND id = ANY(%s::text[]) AND id <> ALL(%s::text[])"
                f" RETURNING {_MOVED}",
                (run_id, waiting, done),
            ).fetchall()
            for row in (*cancelled, *reopened):
                self._announce(conn, row)
            return len(cancelled) + len(reopened)

    def _run_of(
        self, conn: Connection[DictRow], task_id: str, workflow_run_id: str
    ) -> DictRow | None:
        """The task's run, locked ``FOR SHARE``: whether ``workflow_run_id`` is its current
        execution, and whether the row is behind: the run is open, and the execution is not
        one that a Reset replaced either. A Reset under way holds the row, so this reads it
        as that Reset left it."""
        return conn.execute(
            "SELECT workflow_run_id = %(id)s AS current,"
            " workflow_run_id <> %(id)s AND NOT %(id)s = ANY(superseded_run_ids)"
            " AND NOT status = ANY(%(ended)s) AS behind FROM workflow_runs"
            " WHERE id = (SELECT run_id FROM tasks WHERE id = %(task)s) FOR SHARE",
            {"id": workflow_run_id, "task": task_id, "ended": sorted(TERMINAL)},
        ).fetchone()

    def _announce(self, conn: Connection[DictRow], row: DictRow) -> None:
        if self.events is not None:
            self.events.publish_in(
                conn,
                TaskChanged(
                    task_id=row["id"], run_id=row["run_id"], state=row["state"], place=row["place"]
                ),
            )
