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

_COLUMNS = """c.sha256, c.output_id, c.slug, o.meta->>'name' AS name, c.state, c.severity,
    c.errors, c.warnings, c.suggestions, c.plate, c.detail, c.created_at, c.checked_at"""
_FROM = "FROM render_checks c JOIN outputs o ON o.output_id = c.output_id"


class RenderCheck(BaseModel):
    """The background mesh check of one saved output's model file."""

    #: The sha256 of the model file checked.
    sha256: str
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

    def begin(self, sha256: str, version: str, output_id: str, slug: str) -> bool:
        """Record that the file's check runs. False when the file already has a row."""
        with self._open().connection() as conn:
            row = conn.execute(
                """INSERT INTO render_checks (sha256, version, output_id, slug)
                   VALUES (%s, %s, %s, %s)
                   ON CONFLICT (sha256, version) DO NOTHING RETURNING sha256""",
                [sha256, version, output_id, slug],
            ).fetchone()
        return row is not None

    def finish(self, sha256: str, version: str, verdict: Verdict) -> bool:
        """End the file's pending check with ``verdict``. False when it is not pending
        (another replica ended it, or its output was deleted)."""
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

    def of_file(self, sha256: str, version: str) -> RenderCheck | None:
        with self._open().connection() as conn:
            row = conn.execute(
                f"SELECT {_COLUMNS} {_FROM} WHERE c.sha256 = %s AND c.version = %s",
                [sha256, version],
            ).fetchone()
        return None if row is None else RenderCheck.model_validate(row)

    def waiting(self, limit: int) -> list[RenderCheck]:
        """The checks whose notice waits, newest first."""
        with self._open().connection() as conn:
            rows = conn.execute(
                f"""SELECT {_COLUMNS} {_FROM} WHERE c.state = 'open'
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

    def left_pending(self, older_than: timedelta, limit: int) -> list[str]:
        """The outputs whose check was begun more than ``older_than`` ago and never
        ended: the process that ran it is gone, or Temporal did not answer."""
        with self._open().connection() as conn:
            rows = conn.execute(
                """SELECT output_id FROM render_checks
                   WHERE state = 'pending' AND created_at < now() - %s
                   ORDER BY created_at LIMIT %s""",
                [older_than, limit],
            ).fetchall()
        return [row["output_id"] for row in rows]

    def missed(self, since: timedelta, limit: int) -> list[str]:
        """The outputs saved in the last ``since`` that no check names: their
        ``output.created`` was not heard (a restart, a dropped LISTEN)."""
        with self._open().connection() as conn:
            rows = conn.execute(
                """SELECT o.output_id FROM outputs o
                   WHERE o.created_at > now() - %s
                     AND NOT EXISTS (
                         SELECT 1 FROM render_checks c WHERE c.output_id = o.output_id)
                   ORDER BY o.created_at LIMIT %s""",
                [since, limit],
            ).fetchall()
        return [row["output_id"] for row in rows]
