"""Filament presets' own git repository, ``data/presets`` (#9989, spec
2026-12-06-preset-forks-design.md "Repository").

Postgres stays the record of a preset's versions (``filament_preset_versions``); this
repository is their history. Each version is one commit of ``filament/<id>.json``, named by
the stable ``sb-<id>`` and never by name, holding the version's document without its
credential keys (`core/credentials.py`), sorted and indented. A version commit carries
the trailers ``ScadBuddy-Preset: sb-<id>`` and ``ScadBuddy-Preset-Version: <n>``, and
``ScadBuddy-Agent-Principal: <made_by>`` when ``made_by`` is one printable token; its date
is the version's ``made_at``.

Git is written after a write's transaction commits, never inside it. :func:`commit_pending`
commits every version row whose ``commit`` is NULL, oldest first, and stores each sha on
its row. A version whose commit landed but whose row was not updated (a crash between
the two) is found by its trailers and recorded, never committed again; the lookup and the
commits share the write lock, so runs on two replicas at once commit each version once.
"""

from __future__ import annotations

import asyncio
import json
import logging
import re
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import Final

from psycopg import Connection
from psycopg.rows import DictRow
from psycopg_pool import ConnectionPool

from scadbuddy.core.authorship import MAX_PRINCIPAL, PRINCIPAL_TRAILER, authored_as
from scadbuddy.core.credentials import strip_credentials
from scadbuddy.core.gitrepo import (
    _FIELD,
    _RECORD,
    DEFAULT_TIMEOUT,
    GIT,
    LOCK_NAME,
    GitError,
    GitRepo,
    RepoCoordinator,
    _is_control,
)
from scadbuddy.orders.attachments import read_blob
from scadbuddy.slicing.own_presets import sb_ref
from scadbuddy.store import BlobStore

logger = logging.getLogger(__name__)

Conn = Connection[DictRow]

PRESET_TRAILER: Final = "ScadBuddy-Preset"
PRESET_VERSION_TRAILER: Final = "ScadBuddy-Preset-Version"
#: How many version documents :func:`commit_pending` reads from the blob store at once.
BLOB_READS: Final = 8
#: A ``made_by`` that is one printable token, as `core/authorship.py` checks a principal.
_PRINCIPAL = re.compile(rf"[\x21-\x7e]{{1,{MAX_PRINCIPAL}}}")
_GITIGNORE = f"# Written by ScadBuddy.\n{LOCK_NAME}\n"
_TRAILERS = (PRESET_TRAILER, PRESET_VERSION_TRAILER, PRINCIPAL_TRAILER)
_FORMAT = "--format=format:%x1e%H%x1f%aI%x1f%s" + "".join(
    f"%x1f%(trailers:key={key},valueonly,separator=%x2c)" for key in _TRAILERS
)


def preset_path(preset_id: int) -> str:
    """A filament preset's file in the repository."""
    return f"filament/{preset_id}.json"


def file_text(document: bytes) -> str:
    """A stored document as the repository keeps it: without credential keys, sorted,
    indented by two, one newline at the end."""
    stripped = strip_credentials(json.loads(document))
    return json.dumps(stripped, indent=2, sort_keys=True, ensure_ascii=False) + "\n"


def default_message(preset_id: int, version: int, name: str, message: str | None) -> str:
    """A version's commit message: the writer's own, else what the write did, the name
    quoted as JSON with its control characters made spaces, so it stays one line."""
    if message is not None and message.strip():
        return message
    flat = "".join(" " if _is_control(character) else character for character in name)
    verb = "Create" if version == 1 else "Edit"
    return f"{verb} {sb_ref(preset_id)} {json.dumps(flat, ensure_ascii=False)}"


@dataclass(frozen=True)
class PresetCommit:
    """One version's commit, as ``git log`` gives it."""

    commit: str
    author_date: datetime
    subject: str
    #: The trailers of `_TRAILERS` the commit carries, by key.
    trailers: dict[str, str]


@dataclass(frozen=True)
class PendingVersion:
    """A version row with no commit yet, with the file it commits."""

    preset_id: int
    version: int
    made_at: datetime
    made_by: str | None
    message: str
    text: str


class PresetHistory(GitRepo):
    """The git repository under ``data/presets``."""

    label = "preset history"

    def __init__(
        self,
        root: Path,
        *,
        git: str = GIT,
        timeout: float = DEFAULT_TIMEOUT,
        coordinator: RepoCoordinator | None = None,
    ) -> None:
        super().__init__(root, git=git, timeout=timeout, coordinator=coordinator)

    def _gitignore_body(self) -> str:
        return _GITIGNORE

    # ── writing ───────────────────────────────────────────────────────────────

    def commit_versions(
        self, versions: Sequence[PendingVersion], record: Callable[[PendingVersion, str], None]
    ) -> int:
        """Each of ``versions``, in order, as one commit, unless a commit with its two
        trailers is there already; then ``record(version, sha)``. All under the write
        lock, so a run on another replica waits and then finds these commits. How many
        commits it made. The request's agent author is not taken: the row's ``made_by``
        names who made the version."""
        made = 0
        with authored_as(None), self.write_lock():
            known = self._version_commits()
            for pending in versions:
                key = (sb_ref(pending.preset_id), str(pending.version))
                sha = known.get(key)
                if sha is None:
                    sha = self._commit_version_locked(pending)
                    known[key] = sha
                    made += 1
                record(pending, sha)
        return made

    def _commit_version_locked(self, pending: PendingVersion) -> str:
        path = preset_path(pending.preset_id)
        target = self.root / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(pending.text, encoding="utf-8")
        trailers = [
            f"{PRESET_TRAILER}: {sb_ref(pending.preset_id)}",
            f"{PRESET_VERSION_TRAILER}: {pending.version}",
        ]
        if pending.made_by is not None and _PRINCIPAL.fullmatch(pending.made_by):
            trailers.append(f"{PRINCIPAL_TRAILER}: {pending.made_by}")
        sha = self._commit_locked(
            pending.message, path, trailers=trailers, allow_empty=True, date=pending.made_at
        )
        if sha is None:  # pragma: no cover - an allowed-empty commit always lands
            raise GitError(f"no commit for {sb_ref(pending.preset_id)} v{pending.version}")
        return sha

    # ── reading ───────────────────────────────────────────────────────────────

    def _commits(self, *args: str) -> list[PresetCommit]:
        """The version commits ``git log`` lists with ``args``, newest first. A commit
        whose message only quotes a trailer line is left out: both trailers must be its
        own."""
        found: list[PresetCommit] = []
        output = self._out("log", _FORMAT, "--fixed-strings", "--all-match", *args)
        for record in output.split(_RECORD):
            if not record.strip():
                continue
            sha, date, subject, *values = record.split(_FIELD)
            trailers = {key: value.strip() for key, value in zip(_TRAILERS, values, strict=True)}
            if trailers[PRESET_TRAILER] and trailers[PRESET_VERSION_TRAILER]:
                found.append(
                    PresetCommit(
                        commit=sha.strip(),
                        author_date=datetime.fromisoformat(date),
                        subject=subject,
                        trailers={key: value for key, value in trailers.items() if value},
                    )
                )
        return found

    def _version_commits(self) -> dict[tuple[str, str], str]:
        """Every version commit on any ref, by its preset and version trailers."""
        known: dict[tuple[str, str], str] = {}
        for commit in self._commits("--all", f"--grep={PRESET_VERSION_TRAILER}: "):
            key = (commit.trailers[PRESET_TRAILER], commit.trailers[PRESET_VERSION_TRAILER])
            known.setdefault(key, commit.commit)
        return known

    def log_for(self, path: str) -> list[PresetCommit]:
        """The version commits that changed ``path``, newest first."""
        if self.head() is None:
            return []
        return self._commits(f"--grep={PRESET_VERSION_TRAILER}: ", "--", path)

    def read_at(self, commit: str, path: str) -> bytes:
        """``path``'s bytes at ``commit``."""
        return self.show(commit, path)

    def commit_count(self) -> int:
        """How many version commits the repository holds, on any ref."""
        return len(self._commits("--all", f"--grep={PRESET_VERSION_TRAILER}: "))


def _pending_rows(pool: ConnectionPool[Conn], limit: int) -> list[DictRow]:
    with pool.connection() as conn:
        return conn.execute(
            "SELECT v.preset_id, v.version, v.blob_key, v.made_by, v.made_at, v.message,"
            " p.name FROM filament_preset_versions v"
            " JOIN filament_presets p ON p.id = v.preset_id"
            " WHERE v.commit IS NULL ORDER BY v.made_at, v.preset_id, v.version LIMIT %s",
            (limit,),
        ).fetchall()


def _recorder(pool: ConnectionPool[Conn]) -> Callable[[PendingVersion, str], None]:
    def record(pending: PendingVersion, sha: str) -> None:
        with pool.connection() as conn:
            conn.execute(
                "UPDATE filament_preset_versions SET commit = %s"
                " WHERE preset_id = %s AND version = %s AND commit IS NULL",
                (sha, pending.preset_id, pending.version),
            )

    return record


async def commit_pending(
    history: PresetHistory, pool: ConnectionPool[Conn], blobs: BlobStore, *, limit: int = 500
) -> int:
    """Commit up to ``limit`` version rows that have no commit yet, oldest first, and
    store each one's sha on its row; how many commits it made. A version whose commit
    is already in the repository is recorded, not committed again. A version whose blob
    the store does not hold is left for a later run, and logged."""
    rows = await asyncio.to_thread(_pending_rows, pool, limit)
    if not rows:
        return 0
    bound = asyncio.Semaphore(BLOB_READS)

    async def read(key: str) -> bytes | None:
        async with bound:
            return await read_blob(blobs, key)

    bodies = await asyncio.gather(*(read(row["blob_key"]) for row in rows))
    pending: list[PendingVersion] = []
    for row, body in zip(rows, bodies, strict=True):
        if body is None:
            logger.warning(
                "a filament preset version's document is missing; it is not committed",
                extra={"preset_id": row["preset_id"], "version": row["version"]},
            )
            continue
        pending.append(
            PendingVersion(
                preset_id=row["preset_id"],
                version=row["version"],
                made_at=row["made_at"],
                made_by=row["made_by"],
                message=default_message(
                    row["preset_id"], row["version"], row["name"], row["message"]
                ),
                text=file_text(body),
            )
        )
    if not pending:
        return 0
    return await asyncio.to_thread(history.commit_versions, pending, _recorder(pool))
