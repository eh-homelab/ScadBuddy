"""The table `render_checks` (#10216): one row per model file and analysis version.

Each method that takes ``version`` reads it as the analysis version of this process.
A row of a lower version is from an older analysis (#10442). Until the file's check at
``version`` ends with a verdict (``clean``, ``open`` or ``dismissed``), the file's
newest verdict of an older version stands in for it: its notice is listed and can be
dismissed, and `RenderCheck.older_analysis` marks it. A row of a higher version (a
newer build, during a rollout or after a rollback) is not read."""

from __future__ import annotations

from datetime import datetime, timedelta
from typing import Literal, NamedTuple

from psycopg import Connection
from psycopg.rows import DictRow
from psycopg_pool import ConnectionPool
from pydantic import BaseModel

CheckState = Literal["pending", "clean", "open", "dismissed", "failed"]
CheckSeverity = Literal["error", "warning", "info"]
#: Most severe first.
RANK: tuple[CheckSeverity, ...] = ("error", "warning", "info")
#: The states that are a verdict: a ``pending`` or ``failed`` check has none.
VERDICTS: tuple[CheckState, ...] = ("clean", "open", "dismissed")

_COLUMNS = """c.sha256, o.output_id, o.slug, o.meta->>'name' AS name, c.state, c.severity,
    c.errors, c.warnings, c.suggestions, c.plate, c.detail, c.created_at, c.checked_at,
    c.version <> %(version)s AS older_analysis"""


def _number(alias: str) -> str:
    """The row's version as a number: NULL for a version that is not one."""
    return f"(CASE WHEN {alias}.version ~ '^[0-9]+$' THEN {alias}.version::int END)"


#: The file's rows that this version reads: its own and the older ones.
_READ = f"(c.version = %(version)s OR {_number('c')} < %(number)s)"
#: The file's rows in the order a read takes them: a verdict at this version, then the
#: newest verdict of an older version, then this version's row with no verdict.
_SHOWN = f"""CASE WHEN c.state = ANY(%(verdicts)s) AND c.version = %(version)s THEN 0
                  WHEN c.state = ANY(%(verdicts)s) THEN 1
                  WHEN c.version = %(version)s THEN 2
                  ELSE 3 END, {_number("c")} DESC NULLS LAST"""


def _params(version: str, **more: object) -> dict[str, object]:
    return {"version": version, "number": int(version), "verdicts": list(VERDICTS), **more}


class Finished(NamedTuple):
    """What `RenderCheckStore.finish` recorded."""

    state: CheckState
    #: Whether the notices listed changed: a notice is listed now, or the older
    #: analysis's notice that stood in for this check no longer is.
    listed: bool


def worse(new: Verdict, old: CheckSeverity | None, old_counts: dict[str, int]) -> bool:
    """Whether ``new`` is worse than a verdict whose most severe finding was ``old``:
    its most severe finding is more severe, or as severe and found more times."""
    if new.severity is None:
        return False
    if old is None:
        return True
    if new.severity != old:
        return RANK.index(new.severity) < RANK.index(old)
    return new.count(new.severity) > old_counts[new.severity]


#: A ``failed`` check with one of these details is the file's own and is not begun again.
NOT_RETRIED: tuple[str, ...] = ("too_large",)
_RETRIED = "NOT (c.detail IS NOT NULL AND c.detail = ANY(%s))"
#: A ``failed`` check with one of these details uses up no attempt: the failure is the
#: deployment's (a rollout under way), not the file's. Its retries are counted apart
#: (``mismatch_attempts``) against a ceiling of their own.
NOT_COUNTED: tuple[str, ...] = ("version_mismatch",)
_UNCOUNTED = "(c.detail IS NOT NULL AND c.detail = ANY(%s))"
#: Parameters: :data:`NOT_COUNTED`, the ceiling of those retries, then of the others.
_RETRIES_LEFT = f"""(CASE WHEN {_UNCOUNTED} THEN c.mismatch_attempts < %s
    ELSE c.attempts < %s END)"""


class RenderCheck(BaseModel):
    """The background mesh check of one saved output's model file."""

    #: The sha256 of the model file checked.
    sha256: str
    #: The output asked for; in the list of notices, an output that holds the file.
    output_id: str
    slug: str
    #: The output's own name, when it has one.
    name: str | None = None
    #: ``pending``: the check runs. ``clean``: no open finding at or above the configured
    #: severity. ``open``: a notice waits. ``dismissed``: a person closed the notice.
    #: ``failed``: the check ended with no result (``detail`` says why).
    state: CheckState
    #: The most severe open finding when the check ended.
    severity: CheckSeverity | None = None
    #: The open findings when the check ended, over every plate.
    errors: int = 0
    warnings: int = 0
    suggestions: int = 0
    #: The first plate with a finding that the notice counts.
    plate: int = 1
    detail: str | None = None
    created_at: datetime
    checked_at: datetime | None = None
    #: The check is from an older analysis version: the check at the current one has
    #: not ended with a verdict yet (it runs, waits for its turn, or failed). Its
    #: findings were measured by the older analysis, which is not kept, so a read
    #: answers no report with it.
    older_analysis: bool = False


class Verdict(BaseModel):
    """What a check found, as `RenderCheckStore.finish` records it."""

    state: Literal["clean", "open", "failed"]
    severity: CheckSeverity | None = None
    errors: int = 0
    warnings: int = 0
    suggestions: int = 0
    plate: int = 1
    detail: str | None = None

    def count(self, severity: CheckSeverity) -> int:
        """The findings of ``severity``."""
        return {"error": self.errors, "warning": self.warnings, "info": self.suggestions}[severity]


class RenderCheckStore:
    """Blocking. Every write can be made again: a second `begin` of a file inserts
    nothing, and `finish` and `dismiss` change a row only from the state they expect."""

    def __init__(self, pool: ConnectionPool[Connection[DictRow]]) -> None:
        self._pool = pool

    def _open(self) -> ConnectionPool[Connection[DictRow]]:
        self._pool.open(wait=False)
        return self._pool

    def begin(
        self,
        sha256: str,
        version: str,
        output_id: str,
        *,
        retry_after: timedelta,
        attempts: int,
        mismatch_attempts: int,
    ) -> bool:
        """Record that the file's check runs. A row with no output takes ``output_id``.
        A ``failed`` row that ended more than ``retry_after`` ago, is not
        :data:`NOT_RETRIED` and was begun fewer than ``attempts`` times (one of
        :data:`NOT_COUNTED`: begun again fewer than ``mismatch_attempts`` times) is
        pending again. False when the file's row was neither made nor made pending."""
        with self._open().connection() as conn, conn.transaction():
            made = conn.execute(
                """INSERT INTO render_checks (sha256, version, output_id)
                   VALUES (%s, %s, %s)
                   ON CONFLICT (sha256, version) DO NOTHING RETURNING sha256""",
                [sha256, version, output_id],
            ).fetchone()
            if made is not None:
                return True
            conn.execute(
                """UPDATE render_checks SET output_id = %s
                   WHERE sha256 = %s AND version = %s AND output_id IS NULL""",
                [output_id, sha256, version],
            )
            again = conn.execute(
                f"""UPDATE render_checks c
                    SET state = 'pending', detail = NULL, created_at = now(),
                        checked_at = NULL,
                        attempts = c.attempts + CASE WHEN {_UNCOUNTED} THEN 0 ELSE 1 END,
                        mismatch_attempts = c.mismatch_attempts
                            + CASE WHEN {_UNCOUNTED} THEN 1 ELSE 0 END
                    WHERE c.sha256 = %s AND c.version = %s AND c.state = 'failed'
                      AND {_RETRIES_LEFT}
                      AND c.checked_at < now() - %s AND {_RETRIED}
                    RETURNING c.sha256""",
                [
                    list(NOT_COUNTED),
                    list(NOT_COUNTED),
                    sha256,
                    version,
                    list(NOT_COUNTED),
                    mismatch_attempts,
                    attempts,
                    retry_after,
                    list(NOT_RETRIED),
                ],
            ).fetchone()
        return again is not None

    def _locked(self, conn: Connection[DictRow], sha256: str, version: str) -> list[DictRow]:
        """The file's rows that ``version`` reads, locked, in `_SHOWN` order. `finish`
        and `dismiss` both lock them first, in one order, so each sees what the other
        wrote. They are read again once locked: a locking read that waited sorts by the
        values it read before the wait (the PostgreSQL manual, `SELECT`, "The Locking
        Clause": https://www.postgresql.org/docs/current/sql-select.html#SQL-FOR-UPDATE-SHARE)."""
        params = _params(version, sha256=sha256)
        conn.execute(
            f"""SELECT 1 FROM render_checks c WHERE c.sha256 = %(sha256)s AND {_READ}
                ORDER BY c.version FOR UPDATE""",
            params,
        )
        return conn.execute(
            f"""SELECT c.version, c.state, c.severity, c.errors, c.warnings, c.suggestions
                FROM render_checks c WHERE c.sha256 = %(sha256)s AND {_READ}
                ORDER BY {_SHOWN}""",
            params,
        ).fetchall()

    def finish(self, sha256: str, version: str, verdict: Verdict) -> Finished | None:
        """End the file's pending check with ``verdict``. ``None`` when it is not
        pending (another replica ended it).

        When the newest verdict of an older version was ``dismissed``, an ``open``
        verdict is recorded ``dismissed`` too, unless it is `worse`: a person who closed
        the notice is not asked again about the same file."""
        with self._open().connection() as conn, conn.transaction():
            rows = self._locked(conn, sha256, version)
            mine = next((row for row in rows if row["version"] == version), None)
            if mine is None or mine["state"] != "pending":
                return None
            # With this version's row pending, the first verdict is the older one.
            older = next((row for row in rows if row["state"] in VERDICTS), None)
            state: CheckState = verdict.state
            if (
                state == "open"
                and older is not None
                and older["state"] == "dismissed"
                and not worse(
                    verdict,
                    older["severity"],
                    {
                        "error": older["errors"],
                        "warning": older["warnings"],
                        "info": older["suggestions"],
                    },
                )
            ):
                state = "dismissed"
            conn.execute(
                """UPDATE render_checks
                   SET state = %s, severity = %s, errors = %s, warnings = %s,
                       suggestions = %s, plate = %s, detail = %s, checked_at = now()
                   WHERE sha256 = %s AND version = %s""",
                [
                    state,
                    verdict.severity,
                    verdict.errors,
                    verdict.warnings,
                    verdict.suggestions,
                    verdict.plate,
                    verdict.detail,
                    sha256,
                    version,
                ],
            )
        replaced = older is not None and older["state"] == "open" and state in VERDICTS
        return Finished(state=state, listed=state == "open" or replaced)

    def of_file(self, sha256: str, version: str, output_id: str) -> RenderCheck | None:
        """The file's check, named by ``output_id``, an output that holds the file: the
        verdict at ``version``, else the newest verdict of an older version, else the
        row at ``version`` (pending or failed). An older row with no verdict is never
        read: it has no findings to show, and the sweep checks its file again."""
        with self._open().connection() as conn:
            row = conn.execute(
                f"""SELECT {_COLUMNS} FROM render_checks c
                    JOIN outputs o ON o.output_id = %(output_id)s
                    WHERE c.sha256 = %(sha256)s AND {_READ}
                      AND (c.version = %(version)s OR c.state = ANY(%(verdicts)s))
                    ORDER BY {_SHOWN} LIMIT 1""",
                _params(version, sha256=sha256, output_id=output_id),
            ).fetchone()
        return None if row is None else RenderCheck.model_validate(row)

    def waiting(self, version: str, limit: int) -> list[RenderCheck]:
        """The checks whose notice waits, newest first: each file's row that
        `of_file` answers, when it is ``open``. A row whose output was deleted is left
        out until `adopt` or `begin` gives it another."""
        newer = f"""SELECT 1 FROM render_checks n
                    WHERE n.sha256 = c.sha256 AND n.state = ANY(%(verdicts)s)
                      AND {_number("n")} > {_number("c")}
                      AND {_number("n")} <= %(number)s"""
        with self._open().connection() as conn:
            rows = conn.execute(
                f"""SELECT {_COLUMNS} FROM render_checks c
                    JOIN outputs o ON o.output_id = c.output_id
                    WHERE c.state = 'open'
                      AND (c.version = %(version)s
                           OR ({_number("c")} < %(number)s AND NOT EXISTS ({newer})))
                    ORDER BY c.checked_at DESC, c.sha256 LIMIT %(limit)s""",
                _params(version, limit=limit),
            ).fetchall()
        return [RenderCheck.model_validate(row) for row in rows]

    def dismiss(self, sha256: str, version: str) -> bool:
        """Close the file's notice: the row `of_file` answers, when it is ``open``.
        False when none waits."""
        with self._open().connection() as conn, conn.transaction():
            rows = self._locked(conn, sha256, version)
            if not rows or rows[0]["state"] != "open":
                return False
            conn.execute(
                """UPDATE render_checks SET state = 'dismissed'
                   WHERE sha256 = %s AND version = %s""",
                [sha256, rows[0]["version"]],
            )
        return True

    def adopt(self) -> int:
        """Give each row whose output was deleted the oldest output that holds the same
        model file, when there is one. Answers how many rows took one."""
        holders = """FROM store_blobs b JOIN outputs o ON o.model_blob = b.key
                     WHERE b.sha256 = c.sha256"""
        with self._open().connection() as conn:
            found = conn.execute(
                f"""UPDATE render_checks c
                    SET output_id = (
                        SELECT o.output_id {holders}
                        ORDER BY o.created_at, o.output_id LIMIT 1)
                    WHERE c.output_id IS NULL AND EXISTS (SELECT 1 {holders})
                    RETURNING c.sha256"""
            ).fetchall()
        return len(found)

    def left_pending(
        self, version: str, older_than: timedelta, after: str, limit: int
    ) -> list[tuple[str, str]]:
        """One page, by sha256 after ``after``, of the files whose check at ``version``
        was begun more than ``older_than`` ago and never ended (the process that ran it
        is gone, or Temporal did not answer), each with the output its check names."""
        with self._open().connection() as conn:
            rows = conn.execute(
                """SELECT sha256, output_id FROM render_checks
                   WHERE version = %s AND state = 'pending' AND created_at < now() - %s
                     AND output_id IS NOT NULL AND sha256 > %s
                   ORDER BY sha256 LIMIT %s""",
                [version, older_than, after, limit],
            ).fetchall()
        return [(row["sha256"], row["output_id"]) for row in rows]

    def failed(
        self,
        version: str,
        older_than: timedelta,
        attempts: int,
        mismatch_attempts: int,
        after: str,
        limit: int,
    ) -> list[tuple[str, str]]:
        """One page, by sha256 after ``after``, of the files whose failed check at
        ``version`` `begin` would make pending again, each with the output its check
        names."""
        with self._open().connection() as conn:
            rows = conn.execute(
                f"""SELECT c.sha256, c.output_id FROM render_checks c
                    WHERE c.version = %s AND c.state = 'failed' AND {_RETRIES_LEFT}
                      AND c.checked_at < now() - %s AND {_RETRIED}
                      AND c.output_id IS NOT NULL AND c.sha256 > %s
                    ORDER BY c.sha256 LIMIT %s""",
                [
                    version,
                    list(NOT_COUNTED),
                    mismatch_attempts,
                    attempts,
                    older_than,
                    list(NOT_RETRIED),
                    after,
                    limit,
                ],
            ).fetchall()
        return [(row["sha256"], row["output_id"]) for row in rows]

    def older_only(self, version: str, after: str, limit: int) -> list[tuple[str, str]]:
        """One page, by sha256 after ``after``, of the files checked at an older
        version and not at ``version`` (a deploy raised the analysis version), each
        with an output that holds it: the output the file's newest older row names
        when it still holds the file, else the oldest one. A file no output holds is
        left out.

        A page reads the rows it walks past and ``limit`` files' holders, never every
        older row after ``after`` (#10726): the primary key is walked in sha256 order and
        grouped per file, so the ``LIMIT`` stops the walk. Each file's holders are read
        by a scalar subquery, run per file; an ``EXISTS`` there was planned as one hash
        of every output's holders per page (EXPLAIN ANALYZE on PostgreSQL 18.7, 2026-12-16,
        3,000 files). The index `outputs_model_blob` makes each read an index probe."""
        holders = """FROM store_blobs b JOIN outputs o ON o.model_blob = b.key
                     WHERE b.sha256 = c.sha256"""
        # The newest older row's output: in a group with no row at this version, every
        # row is older.
        named = f"(array_agg(c.output_id ORDER BY {_number('c')} DESC))[1]"
        with self._open().connection() as conn:
            rows = conn.execute(
                f"""SELECT c.sha256,
                           (SELECT o.output_id {holders}
                            ORDER BY o.output_id IS DISTINCT FROM {named},
                                     o.created_at, o.output_id
                            LIMIT 1) AS output_id
                    FROM render_checks c
                    WHERE c.sha256 > %(after)s AND {_READ}
                    GROUP BY c.sha256
                    HAVING NOT bool_or(c.version = %(version)s)
                       AND (SELECT 1 {holders} LIMIT 1) IS NOT NULL
                    ORDER BY c.sha256 LIMIT %(limit)s""",
                _params(version, after=after, limit=limit),
            ).fetchall()
        return [(row["sha256"], row["output_id"]) for row in rows]

    def mismatch_attempts(self, sha256: str, version: str) -> int:
        """How many times the file's check was begun again after a
        :data:`NOT_COUNTED` failure (0 for no row)."""
        with self._open().connection() as conn:
            row = conn.execute(
                "SELECT mismatch_attempts FROM render_checks WHERE sha256 = %s AND version = %s",
                [sha256, version],
            ).fetchone()
        return 0 if row is None else int(row["mismatch_attempts"])

    def missed(
        self, since: timedelta, after: tuple[datetime, str] | None, limit: int
    ) -> list[tuple[datetime, str]]:
        """One page, oldest first, of the outputs saved in the last ``since`` that no
        check names, each with its time: its ``output.created`` was not heard (a
        restart, a dropped LISTEN), its file is another output's, or it has no check to
        make. ``after`` is the last entry of the page before."""
        at, last = after if after is not None else (None, "")
        with self._open().connection() as conn:
            rows = conn.execute(
                """SELECT o.created_at, o.output_id FROM outputs o
                   WHERE o.created_at > now() - %s
                     AND (%s::timestamptz IS NULL
                          OR (o.created_at, o.output_id) > (%s::timestamptz, %s))
                     AND NOT EXISTS (
                         SELECT 1 FROM render_checks c WHERE c.output_id = o.output_id)
                   ORDER BY o.created_at, o.output_id LIMIT %s""",
                [since, at, at, last, limit],
            ).fetchall()
        return [(row["created_at"], row["output_id"]) for row in rows]
