"""The table `render_checks` (#10216): one row per model file and analysis version."""

from __future__ import annotations

from datetime import datetime, timedelta
from typing import Literal

from psycopg import Connection
from psycopg.rows import DictRow
from psycopg_pool import ConnectionPool
from pydantic import BaseModel

CheckState = Literal["pending", "clean", "open", "dismissed", "failed"]
CheckSeverity = Literal["error", "warning", "info"]

_COLUMNS = """c.sha256, o.output_id, o.slug, o.meta->>'name' AS name, c.state, c.severity,
    c.errors, c.warnings, c.suggestions, c.plate, c.detail, c.created_at, c.checked_at"""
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


class Verdict(BaseModel):
    """What a check found, as `RenderCheckStore.finish` records it."""

    state: Literal["clean", "open", "failed"]
    severity: CheckSeverity | None = None
    errors: int = 0
    warnings: int = 0
    suggestions: int = 0
    plate: int = 1
    detail: str | None = None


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

    def finish(self, sha256: str, version: str, verdict: Verdict) -> bool:
        """End the file's pending check with ``verdict``. False when it is not pending
        (another replica ended it)."""
        with self._open().connection() as conn:
            row = conn.execute(
                """UPDATE render_checks
                   SET state = %s, severity = %s, errors = %s, warnings = %s,
                       suggestions = %s, plate = %s, detail = %s, checked_at = now()
                   WHERE sha256 = %s AND version = %s AND state = 'pending'
                   RETURNING sha256""",
                [
                    verdict.state,
                    verdict.severity,
                    verdict.errors,
                    verdict.warnings,
                    verdict.suggestions,
                    verdict.plate,
                    verdict.detail,
                    sha256,
                    version,
                ],
            ).fetchone()
        return row is not None

    def of_file(self, sha256: str, version: str, output_id: str) -> RenderCheck | None:
        """The file's check, named by ``output_id``, an output that holds the file."""
        with self._open().connection() as conn:
            row = conn.execute(
                f"""SELECT {_COLUMNS} FROM render_checks c
                    JOIN outputs o ON o.output_id = %s
                    WHERE c.sha256 = %s AND c.version = %s""",
                [output_id, sha256, version],
            ).fetchone()
        return None if row is None else RenderCheck.model_validate(row)

    def waiting(self, limit: int) -> list[RenderCheck]:
        """The checks whose notice waits, newest first. A row whose output was deleted
        is left out until `adopt` or `begin` gives it another."""
        with self._open().connection() as conn:
            rows = conn.execute(
                f"""SELECT {_COLUMNS} FROM render_checks c
                    JOIN outputs o ON o.output_id = c.output_id
                    WHERE c.state = 'open'
                    ORDER BY c.checked_at DESC, c.sha256 LIMIT %s""",
                [limit],
            ).fetchall()
        return [RenderCheck.model_validate(row) for row in rows]

    def dismiss(self, sha256: str, version: str) -> bool:
        """Close the file's notice. False when none waits."""
        with self._open().connection() as conn:
            row = conn.execute(
                """UPDATE render_checks SET state = 'dismissed'
                   WHERE sha256 = %s AND version = %s AND state = 'open'
                   RETURNING sha256""",
                [sha256, version],
            ).fetchone()
        return row is not None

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

    def left_pending(self, older_than: timedelta, limit: int) -> list[str]:
        """The outputs whose check was begun more than ``older_than`` ago and never
        ended: the process that ran it is gone, or Temporal did not answer."""
        with self._open().connection() as conn:
            rows = conn.execute(
                """SELECT output_id FROM render_checks
                   WHERE state = 'pending' AND created_at < now() - %s
                     AND output_id IS NOT NULL
                   ORDER BY created_at LIMIT %s""",
                [older_than, limit],
            ).fetchall()
        return [row["output_id"] for row in rows]

    def failed(
        self, older_than: timedelta, attempts: int, mismatch_attempts: int, limit: int
    ) -> list[str]:
        """The outputs whose failed check `begin` would make pending again."""
        with self._open().connection() as conn:
            rows = conn.execute(
                f"""SELECT c.output_id FROM render_checks c
                    WHERE c.state = 'failed' AND {_RETRIES_LEFT}
                      AND c.checked_at < now() - %s AND {_RETRIED}
                      AND c.output_id IS NOT NULL
                    ORDER BY c.checked_at LIMIT %s""",
                [
                    list(NOT_COUNTED),
                    mismatch_attempts,
                    attempts,
                    older_than,
                    list(NOT_RETRIED),
                    limit,
                ],
            ).fetchall()
        return [row["output_id"] for row in rows]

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
