"""Filament presets' own git repository, ``data/filament-presets`` (#9989, spec
2026-12-06-preset-forks-design.md "Repository").

Postgres stays the record of a preset's versions (``filament_preset_versions``); this
repository is their history. Each version is one commit of ``<kind>/<id>.json``
(``filament`` or ``process``), named by the stable ``sb-<id>`` and never by name, holding
the version's document without its credential keys (`core/credentials.py`), sorted and
indented. A fork version's file holds only its own keys and the header naming its base,
version and the base version's commit (`preset_forks.fork_file`, #9990); it waits until
that base version has a commit. A version commit carries the trailers
``ScadBuddy-Preset: sb-<id>`` and ``ScadBuddy-Preset-Version: <n>``,
``ScadBuddy-Agent-Principal: <made_by>`` when ``made_by`` is one printable token, and
``ScadBuddy-Preset-Pulled: sb-<base>@<n>`` on a version a pull wrote; its date is the
version's ``made_at``.

Git is written after a write's transaction commits, never inside it. :func:`commit_pending`
commits every version row whose ``commit`` is NULL, oldest first and each preset's in
version order, and stores each sha on its row. A version whose commit landed but whose
row was not updated (a crash between the two) is found by its trailers and recorded,
never committed again; each chunk's lookup and its commits share the write lock, so runs
on two replicas at once commit each version once.

A deleted preset (#10123) gets one more commit, which removes its file and carries the
trailer ``ScadBuddy-Preset-Deleted: sb-<id>``: :func:`commit_deletes`, once every version
of the preset has its commit, its sha stored as the row's ``delete_commit``. A delete found
in the repository by its trailer is recorded, never committed again.

Each write path runs :func:`commit_written` after its transaction
(`preset_writes.py`'s copy, edit, restore and delete, `preset_fork_writes.py`'s fork, pull,
detach and re-base, `profile_fetch.import_run`, and `sb_presets.py`'s `refresh_bambuddy` and
`adopt_held`); a failure there is logged and never fails the write.
The API's start runs :func:`backfill_at_start` (`slicing/component.py`), and the
housekeeping sweep ``PRESET_HISTORY_SWEEP`` runs :func:`sweep_pending`
(`workflows/housekeeping.py`), so a version a write left without its commit gets it; the
sweep then packs the repository (`GitRepo.maintain`).
"""

from __future__ import annotations

import asyncio
import json
import logging
import re
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import Any, Final

from psycopg import Connection
from psycopg.rows import DictRow
from psycopg_pool import ConnectionPool

from scadbuddy.core.authorship import MAX_PRINCIPAL, PRINCIPAL_TRAILER, authored_as
from scadbuddy.core.credentials import strip_credentials
from scadbuddy.core.gitrepo import (
    DEFAULT_TIMEOUT,
    FIELD_SEPARATOR,
    GIT,
    LOCK_NAME,
    MAX_SUBJECT,
    RECORD_SEPARATOR,
    GitError,
    GitRepo,
    GitUnavailableError,
    RepoCoordinator,
    is_control,
)
from scadbuddy.filament.preset_forks import ForkPin, fork_file
from scadbuddy.filament.rfid_push import acquire_lock
from scadbuddy.orders.attachments import read_blob
from scadbuddy.slicing.own_presets import PresetKind, sb_ref
from scadbuddy.store import BlobStore

logger = logging.getLogger(__name__)

Conn = Connection[DictRow]

PRESET_TRAILER: Final = "ScadBuddy-Preset"
PRESET_VERSION_TRAILER: Final = "ScadBuddy-Preset-Version"
#: On a version a pull wrote: the base and its version pulled, ``sb-<base>@<n>``.
PULLED_TRAILER: Final = "ScadBuddy-Preset-Pulled"
#: On the commit that removed a deleted preset's file (#10123): ``sb-<id>``. It carries no
#: version trailers, so no version lookup or file log takes it for a version.
DELETED_TRAILER: Final = "ScadBuddy-Preset-Deleted"
#: How many version documents :func:`commit_pending` reads from the blob store at once.
BLOB_READS: Final = 8
#: How many versions :meth:`PresetHistory.commit_versions` commits under one hold of the
#: write lock: a chunk bounds how long one hold lasts. A write that finds the repository busy
#: waits up to `WRITE_COMMIT_TIMEOUT`, then answers `commit: None` and leaves its commit to
#: the sweep.
COMMIT_CHUNK: Final = 25
#: A ``made_by`` that is one printable token, as `core/authorship.py` checks a principal.
_PRINCIPAL = re.compile(rf"[\x21-\x7e]{{1,{MAX_PRINCIPAL}}}")
_GITIGNORE = f"# Written by ScadBuddy.\n{LOCK_NAME}\n"
#: The session advisory lock one replica holds while it runs :func:`backfill_at_start`.
BACKFILL_LOCK: Final = "scadbuddy:filament:preset_backfill"
#: How long a write waits for its git step (:func:`commit_written`), and how many pending
#: versions that step takes. With the copy's and the edit's mirror bound
#: (`preset_writes.WRITE_MIRROR_TIMEOUT`) it stays under Go's activity timeout for them,
#: `writeMirrorBound` plus `activityMargin` (`tools/go/core/internal/filamentpresets/writes.go`).
WRITE_COMMIT_TIMEOUT: Final = 10.0
WRITE_COMMIT_LIMIT: Final = 20
#: Where an import's versions came from, in their commit messages (:func:`import_message`).
FROM_3DFP: Final = "3DFP"
FROM_BAMBUDDY: Final = "Bambuddy"
_TRAILERS = (PRESET_TRAILER, PRESET_VERSION_TRAILER, PRINCIPAL_TRAILER, PULLED_TRAILER)
_FORMAT = "--format=format:%x1e%H%x1f%aI%x1f%s" + "".join(
    f"%x1f%(trailers:key={key},valueonly,separator=%x2c)" for key in _TRAILERS
)


def preset_path(preset_id: int, kind: PresetKind = "filament") -> str:
    """A preset's file in the repository: ``<kind>/<id>.json``."""
    return f"{kind}/{preset_id}.json"


def file_text(document: bytes) -> str:
    """A stored document as the repository keeps it: without credential keys, sorted,
    indented by two, one newline at the end. ``ValueError`` for bytes that are not a JSON
    object."""
    return _dumped(_stripped_document(document))


def fork_text(document: bytes, pin: ForkPin, base_commit: str) -> str:
    """A fork version's stored document as the repository keeps it: its own keys and the
    header naming its base (`preset_forks.fork_file`), dumped as `file_text` dumps a
    document. ``ValueError`` for bytes that are not a JSON object."""
    return _dumped(fork_file(_stripped_document(document), pin, base_commit))


def _stripped_document(document: bytes) -> dict[str, Any]:
    found = json.loads(document)
    if not isinstance(found, dict):
        raise ValueError("the document is not a JSON object")
    return strip_credentials(found)


def _dumped(document: Mapping[str, Any]) -> str:
    return json.dumps(document, indent=2, sort_keys=True, ensure_ascii=False) + "\n"


def default_message(preset_id: int, version: int, name: str, message: str | None) -> str:
    """A version's commit message: the writer's own, else what the write did, the name
    quoted as JSON (`_quoted`), so it stays one subject line."""
    if message is not None and message.strip():
        return message
    prefix = f"{'Create' if version == 1 else 'Edit'} {sb_ref(preset_id)} "
    return prefix + _quoted(name, MAX_SUBJECT - len(prefix))


def import_message(origin: str) -> Callable[[int], str]:
    """The message of a version an import wrote, from the preset's id:
    ``Import sb-<id> from <origin>``. `sb_presets.create_on` learns the id only from its
    insert, so it takes this and calls it with the new id."""
    return lambda preset_id: f"Import {sb_ref(preset_id)} from {origin}"


def from_system_message(system_name: str, version: str) -> Callable[[int], str]:
    """The message of a copy of a Bambu system preset's first version, from the new
    preset's id: ``Copy "<system name>" from Bambu Studio <version>``, the name quoted as
    JSON and cut short to keep the subject within `MAX_SUBJECT` (`_quoted`)."""
    prefix, suffix = "Copy ", f" from Bambu Studio {version}"
    room = MAX_SUBJECT - len(prefix) - len(suffix)
    message = prefix + _quoted(system_name, room) + suffix
    return lambda _preset_id: message


def delete_message(preset_id: int, name: str) -> str:
    """The message of the commit that removed a deleted preset's file:
    ``Delete sb-<id> "<name>"``, the name quoted as `default_message` quotes it."""
    prefix = f"Delete {sb_ref(preset_id)} "
    return prefix + _quoted(name, MAX_SUBJECT - len(prefix))


def restore_message(preset_id: int, version: int) -> str:
    """The message of a version a restore wrote: ``Restore sb-<id> to version <n>``."""
    return f"Restore {sb_ref(preset_id)} to version {version}"


def fork_message(base_id: int, base_version: int) -> Callable[[int], str]:
    """The message of a fork's first version, from the fork's id:
    ``Fork sb-<id> from sb-<base> version <n>``; `sb_presets.create_on` calls it with the
    new id."""
    return lambda preset_id: (
        f"Fork {sb_ref(preset_id)} from {sb_ref(base_id)} version {base_version}"
    )


def pull_message(preset_id: int, base_id: int, base_version: int, kept: int, conflicts: int) -> str:
    """The message of a version a pull wrote: ``Pull sb-<base> v<n> into sb-<id>``, and
    ``, kept <k> of <c> conflicts`` when the pull had conflicts."""
    message = f"Pull {sb_ref(base_id)} v{base_version} into {sb_ref(preset_id)}"
    if conflicts:
        message += f", kept {kept} of {conflicts} conflicts"
    return message


def detach_message(preset_id: int, base_id: int) -> str:
    """The message of a version a detach wrote: ``Detach sb-<id> from sb-<base>``."""
    return f"Detach {sb_ref(preset_id)} from {sb_ref(base_id)}"


def rebase_message(preset_id: int, base_id: int, base_version: int) -> str:
    """The message of a version a rebase wrote:
    ``Rebase sb-<id> onto sb-<base> version <n>``."""
    return f"Rebase {sb_ref(preset_id)} onto {sb_ref(base_id)} version {base_version}"


def split_message(message: str) -> tuple[str, str | None]:
    """``message``'s first line, its commit subject, and the rest, its body (None when
    there is none)."""
    subject, _, body = message.partition("\n")
    return subject.removesuffix("\r"), body or None


def _quoted(name: str, room: int) -> str:
    """``name`` as JSON in at most ``room`` characters, on one line: control characters
    and runs of blanks one space, as `subject_line` makes them. A name too long is cut
    short with an ellipsis inside the quotes, so the commit subject keeps both quotes."""
    flat = " ".join("".join(" " if is_control(c) else c for c in name).split())
    quoted = json.dumps(flat, ensure_ascii=False)
    while len(quoted) > room and flat:
        flat = flat[:-1].rstrip()
        quoted = json.dumps(flat + "…", ensure_ascii=False)
    return quoted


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
    #: ``sb-<base>@<n>`` on a version a pull wrote, its `PULLED_TRAILER`; else None.
    pulled_from: str | None = None
    kind: PresetKind = "filament"


@dataclass(frozen=True)
class PendingDelete:
    """A deleted preset whose file's removal has no commit yet (#10123)."""

    preset_id: int
    kind: PresetKind
    name: str
    deleted_at: datetime
    deleted_by: str | None


class PresetHistory(GitRepo):
    """The git repository under ``data/filament-presets``."""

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
        trailers is there already; then ``record(version, sha)``. It takes the write lock
        once per `COMMIT_CHUNK` versions, which bounds how long one hold lasts, and looks up
        that chunk's presets' commits under it, so a run on another replica waits and then
        finds these commits. A write that finds the repository busy waits up to
        `WRITE_COMMIT_TIMEOUT`, then answers `commit: None` and leaves its commit to the
        sweep. How many commits it made. The request's
        agent author is not taken: the row's ``made_by`` names who made the version."""
        made = 0
        with authored_as(None):
            for start in range(0, len(versions), COMMIT_CHUNK):
                chunk = versions[start : start + COMMIT_CHUNK]
                with self.write_lock():
                    known = self._version_commits({p.preset_id for p in chunk})
                    for pending in chunk:
                        key = (sb_ref(pending.preset_id), str(pending.version))
                        sha = known.get(key)
                        if sha is None:
                            sha = self._commit_version_locked(pending)
                            known[key] = sha
                            made += 1
                        record(pending, sha)
        return made

    def _commit_version_locked(self, pending: PendingVersion) -> str:
        path = preset_path(pending.preset_id, pending.kind)
        target = self.root / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(pending.text, encoding="utf-8")
        trailers = [
            f"{PRESET_TRAILER}: {sb_ref(pending.preset_id)}",
            f"{PRESET_VERSION_TRAILER}: {pending.version}",
        ]
        if pending.made_by is not None and _PRINCIPAL.fullmatch(pending.made_by):
            trailers.append(f"{PRINCIPAL_TRAILER}: {pending.made_by}")
        if pending.pulled_from is not None:
            trailers.append(f"{PULLED_TRAILER}: {pending.pulled_from}")
        subject, body = split_message(pending.message)
        sha = self._commit_locked(
            subject,
            path,
            trailers=trailers,
            allow_empty=True,
            date=pending.made_at,
            body=body,
        )
        if sha is None:  # pragma: no cover - an allowed-empty commit always lands
            raise GitError(f"no commit for {sb_ref(pending.preset_id)} v{pending.version}")
        return sha

    def commit_deletes(
        self, deletes: Sequence[PendingDelete], record: Callable[[PendingDelete, str], None]
    ) -> int:
        """Each of ``deletes`` as one commit that removes the preset's file, unless a commit
        with its `DELETED_TRAILER` is there already; then ``record(delete, sha)``. Under the
        write lock, as `commit_versions` is; how many commits it made."""
        made = 0
        with authored_as(None), self.write_lock():
            known = self._delete_commits({d.preset_id for d in deletes})
            for pending in deletes:
                sha = known.get(sb_ref(pending.preset_id))
                if sha is None:
                    sha = self._commit_delete_locked(pending)
                    made += 1
                record(pending, sha)
        return made

    def _commit_delete_locked(self, pending: PendingDelete) -> str:
        path = preset_path(pending.preset_id, pending.kind)
        (self.root / path).unlink(missing_ok=True)
        trailers = [f"{DELETED_TRAILER}: {sb_ref(pending.preset_id)}"]
        if pending.deleted_by is not None and _PRINCIPAL.fullmatch(pending.deleted_by):
            trailers.append(f"{PRINCIPAL_TRAILER}: {pending.deleted_by}")
        sha = self._commit_locked(
            delete_message(pending.preset_id, pending.name),
            path,
            trailers=trailers,
            allow_empty=True,
            date=pending.deleted_at,
        )
        if sha is None:  # pragma: no cover - an allowed-empty commit always lands
            raise GitError(f"no delete commit for {sb_ref(pending.preset_id)}")
        return sha

    def _delete_commits(self, preset_ids: set[int]) -> dict[str, str]:
        """The delete commits of ``preset_ids`` on any ref, by their `DELETED_TRAILER`."""
        refs = {sb_ref(preset_id) for preset_id in preset_ids}
        greps = [f"--grep={DELETED_TRAILER}: {ref}" for ref in sorted(refs)]
        trailer = f"%(trailers:key={DELETED_TRAILER},valueonly,separator=%x2c)"
        output = self._out(
            "log", f"--format=format:%x1e%H%x1f{trailer}", "--fixed-strings", "--all", *greps
        )
        known: dict[str, str] = {}
        for entry in output.split(RECORD_SEPARATOR):
            if not entry.strip():
                continue
            sha, value = entry.split(FIELD_SEPARATOR)
            if value.strip() in refs:
                known.setdefault(value.strip(), sha.strip())
        return known

    # ── reading ───────────────────────────────────────────────────────────────

    def _commits(self, *args: str, all_match: bool = True) -> list[PresetCommit]:
        """The version commits ``git log`` lists with ``args``, newest first; its
        ``--grep`` patterns must all match, or any one with ``all_match`` false. A commit
        whose message only quotes a trailer line is left out: both trailers must be its
        own."""
        found: list[PresetCommit] = []
        matching = ("--all-match",) if all_match else ()
        output = self._out("log", _FORMAT, "--fixed-strings", *matching, *args)
        for record in output.split(RECORD_SEPARATOR):
            if not record.strip():
                continue
            sha, date, subject, *values = record.split(FIELD_SEPARATOR)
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

    def _version_commits(self, preset_ids: set[int]) -> dict[tuple[str, str], str]:
        """The version commits of ``preset_ids`` on any ref, by their preset and version
        trailers. ``git log`` lists only the commits whose message names one of those
        presets; a path limit would miss a version whose file did not change."""
        refs = {sb_ref(preset_id) for preset_id in preset_ids}
        greps = [f"--grep={PRESET_TRAILER}: {ref}" for ref in sorted(refs)]
        known: dict[tuple[str, str], str] = {}
        for commit in self._commits("--all", *greps, all_match=False):
            if commit.trailers[PRESET_TRAILER] not in refs:
                continue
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


def _pending_rows(pool: ConnectionPool[Conn], limit: int, skipped: list[int]) -> list[DictRow]:
    """Up to ``limit`` version rows with no commit, of presets not in ``skipped``, oldest
    first and each preset's in version order. A version is due at the newest ``made_at``
    of its preset's pending versions up to it: ``made_at`` is the transaction's start and
    the number is taken later, so v(n+1) can be older than v(n). So a limit never takes
    a version without the ones before it. A fork version comes with its pin and its base
    version's commit, ``base_commit`` (NULL while that version has none)."""
    with pool.connection() as conn:
        return conn.execute(
            "SELECT preset_id, version, blob_key, made_by, made_at, message, name, kind, base_id,"
            " base_version, own_keys, pulled, base_commit FROM ("
            " SELECT v.preset_id, v.version, v.blob_key, v.made_by, v.made_at, v.message,"
            " p.name, p.kind, v.base_id, v.base_version, v.own_keys, v.pulled,"
            " b.commit AS base_commit,"
            " max(v.made_at) OVER (PARTITION BY v.preset_id ORDER BY v.version"
            " ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS due"
            " FROM filament_preset_versions v JOIN filament_presets p ON p.id = v.preset_id"
            " LEFT JOIN filament_preset_versions b"
            " ON b.preset_id = v.base_id AND b.version = v.base_version"
            " WHERE v.commit IS NULL AND v.preset_id <> ALL(%s)"
            ") pending ORDER BY due, preset_id, version LIMIT %s",
            (skipped, limit),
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


async def _prepared(
    rows: list[DictRow], blobs: BlobStore
) -> tuple[list[PendingVersion], set[int], set[int]]:
    """The rows with their files, in order; the presets left out from a version whose
    document is missing or will not parse, with each later version of them; and the
    presets left out from a fork version whose base version has no commit yet, with each
    later version of them. A fork version's file is its own keys under the header naming
    its base (`fork_text`); a version with no pin commits the whole document."""
    bound = asyncio.Semaphore(BLOB_READS)

    async def read(row: DictRow, reads: bool) -> bytes | None:
        if not reads:
            return None
        async with bound:
            return await read_blob(blobs, row["blob_key"])

    # The row where each preset's fork begins to wait; it and the rows after it need
    # no document.
    stops: dict[int, int] = {}
    for index, row in enumerate(rows):
        if row["base_id"] is not None and row["base_commit"] is None:
            stops.setdefault(row["preset_id"], index)
    bodies = await asyncio.gather(
        *(
            read(row, index < stops.get(row["preset_id"], index + 1))
            for index, row in enumerate(rows)
        )
    )
    pending: list[PendingVersion] = []
    bad: set[int] = set()
    waiting: set[int] = set()
    for index, (row, body) in enumerate(zip(rows, bodies, strict=True)):
        preset_id: int = row["preset_id"]
        if preset_id in bad or preset_id in waiting:
            continue
        base_id: int | None = row["base_id"]
        if stops.get(preset_id) == index:
            logger.debug(
                "a filament preset fork version waits for its base version's commit",
                extra={
                    "preset_id": preset_id,
                    "version": row["version"],
                    "base_id": base_id,
                    "base_version": row["base_version"],
                },
            )
            waiting.add(preset_id)
            continue
        try:
            if body is None:
                raise ValueError("the blob store holds no document")
            if base_id is None:
                text = file_text(body)
            else:
                pin = ForkPin(base_id, row["base_version"], tuple(row["own_keys"]))
                text = fork_text(body, pin, row["base_commit"])
        except ValueError as error:
            logger.warning(
                "a filament preset version's document cannot be committed; its preset waits",
                extra={"preset_id": preset_id, "version": row["version"], "error": str(error)},
            )
            bad.add(preset_id)
            continue
        pending.append(
            PendingVersion(
                preset_id=preset_id,
                version=row["version"],
                made_at=row["made_at"],
                made_by=row["made_by"],
                message=default_message(preset_id, row["version"], row["name"], row["message"]),
                text=text,
                kind=row["kind"],
                pulled_from=(
                    f"{sb_ref(base_id)}@{row['base_version']}"
                    if base_id is not None and row["pulled"]
                    else None
                ),
            )
        )
    return pending, bad, waiting


async def commit_pending(
    history: PresetHistory, pool: ConnectionPool[Conn], blobs: BlobStore, *, limit: int = 500
) -> int:
    """Commit up to ``limit`` version rows that have no commit yet, oldest first and each
    preset's in version order, and store each one's sha on its row; how many commits it
    made. A version whose commit is already in the repository is recorded, not committed
    again. A version whose document is missing or will not parse is logged and left with
    its preset's later versions, and the rows are read again without that preset, so it
    never holds back the others.

    A fork version whose base version has no commit yet waits with its preset's later
    versions. After a round that recorded commits, the waiting presets are read again,
    since that round may have committed their bases; after a round that recorded none,
    they are left out of the reads, as a bad preset is, until a round records commits
    again, so they never hold back the rest of the limit. Then it commits the deleted
    presets' removals (`commit_deletes`), which it counts too."""
    bad: set[int] = set()
    stuck: set[int] = set()
    made = 0
    room = limit
    while room > 0:
        asked = room
        rows = await asyncio.to_thread(_pending_rows, pool, asked, sorted(bad | stuck))
        pending, bad_now, waiting = await _prepared(rows, blobs)
        bad |= bad_now
        if pending:
            made += await asyncio.to_thread(history.commit_versions, pending, _recorder(pool))
            room -= len(pending)
            if waiting or stuck:
                stuck = set()
                continue
        else:
            stuck |= waiting
        if not (bad_now or waiting) or len(rows) < asked:
            break
    return made + await commit_deletes(history, pool, limit=limit)


def _pending_deletes(pool: ConnectionPool[Conn], limit: int) -> list[PendingDelete]:
    """Up to ``limit`` deleted presets whose file's removal has no commit, oldest delete
    first, each only once every version of it has its commit: a version committed after
    the removal would bring the file back."""
    with pool.connection() as conn:
        rows = conn.execute(
            "SELECT id, kind, name, deleted_at, deleted_by FROM filament_presets p"
            " WHERE deleted_at IS NOT NULL AND delete_commit IS NULL"
            " AND NOT EXISTS (SELECT 1 FROM filament_preset_versions v"
            " WHERE v.preset_id = p.id AND v.commit IS NULL)"
            " ORDER BY deleted_at, id LIMIT %s",
            (limit,),
        ).fetchall()
    return [
        PendingDelete(
            preset_id=row["id"],
            kind=row["kind"],
            name=row["name"],
            deleted_at=row["deleted_at"],
            deleted_by=row["deleted_by"],
        )
        for row in rows
    ]


def _delete_recorder(pool: ConnectionPool[Conn]) -> Callable[[PendingDelete, str], None]:
    def record(pending: PendingDelete, sha: str) -> None:
        with pool.connection() as conn:
            conn.execute(
                "UPDATE filament_presets SET delete_commit = %s"
                " WHERE id = %s AND delete_commit IS NULL",
                (sha, pending.preset_id),
            )

    return record


async def commit_deletes(
    history: PresetHistory, pool: ConnectionPool[Conn], *, limit: int = 500
) -> int:
    """Commit the removal of up to ``limit`` deleted presets' files (`_pending_deletes`)
    and store each sha as its row's ``delete_commit``; how many commits it made."""
    pending = await asyncio.to_thread(_pending_deletes, pool, limit)
    if not pending:
        return 0
    return await asyncio.to_thread(history.commit_deletes, pending, _delete_recorder(pool))


def pending_count(pool: ConnectionPool[Conn]) -> int:
    """How many version rows have no commit yet."""
    with pool.connection() as conn:
        row = conn.execute(
            "SELECT count(*) AS n FROM filament_preset_versions WHERE commit IS NULL"
        ).fetchone()
    return 0 if row is None else int(row["n"])


async def commit_all_pending(
    history: PresetHistory, pool: ConnectionPool[Conn], blobs: BlobStore, *, limit: int = 500
) -> int:
    """`commit_pending` in batches of ``limit`` while rows with no commit remain and the
    last batch left fewer of them; how many commits it made. A batch that only found its
    commits in the repository makes none and still counts, since it recorded them; one
    that records nothing (only versions whose documents are lost, and forks waiting on
    them, are left, or writes added rows as fast) ends it, and the sweep tries again.
    Then it commits the deleted presets' removals (`commit_deletes`)."""
    made = 0
    left = await asyncio.to_thread(pending_count, pool)
    while left:
        made += await commit_pending(history, pool, blobs, limit=limit)
        now = await asyncio.to_thread(pending_count, pool)
        if now >= left:
            break
        left = now
    return made + await commit_deletes(history, pool, limit=limit)


def ready(history: PresetHistory) -> bool:
    """Whether the repository can be written, made first when it is not one yet
    (`GitRepo.ensure_repo`, which logs why it could not)."""
    if not history.available:
        history.ensure_repo()
    return history.available


async def commit_written(
    history: PresetHistory | None, pool: ConnectionPool[Conn], blobs: BlobStore
) -> None:
    """`commit_pending` after a write's transaction committed, at most
    `WRITE_COMMIT_LIMIT` versions and for at most `WRITE_COMMIT_TIMEOUT`. Nothing with no
    repository or one not made yet (the start makes it). A failure or the bound running
    out is logged and never fails the write: the version keeps a NULL ``commit``, and the
    sweep commits it.

    The bound stops the wait, not a git call already running in its thread: that one
    goes on under the write lock, and `commit_versions` skips a version whose commit is
    there and records a sha only on a row whose ``commit`` is still NULL, so a sweep
    after it neither commits a version twice nor overwrites a recorded sha."""
    if history is None or not history.available:
        return
    try:
        await asyncio.wait_for(
            commit_pending(history, pool, blobs, limit=WRITE_COMMIT_LIMIT), WRITE_COMMIT_TIMEOUT
        )
    except TimeoutError:
        logger.warning(
            "committing filament preset versions to git ran past the write's bound;"
            " the sweep commits them"
        )
    except Exception as error:
        logger.warning(
            "could not commit filament preset versions to git; the sweep tries again",
            extra={"error": type(error).__name__, "detail": str(error)},
        )


async def backfill_at_start(
    history: PresetHistory, pool: ConnectionPool[Conn], blobs: Callable[[], BlobStore]
) -> None:
    """The API's start step (`slicing/component.py`): the repository made (`ready`), then
    every version with no commit committed (`commit_all_pending`): at the first start
    with the repository, every stored version. One replica does the commits: it takes the
    session try-lock `BACKFILL_LOCK`, and a replica that finds it held leaves them to the
    holder and the sweep. Never raises."""
    held = None
    try:
        if not await asyncio.to_thread(ready, history):
            return
        conninfo = pool.conninfo if isinstance(pool.conninfo, str) else pool.conninfo()
        held = await acquire_lock(conninfo, BACKFILL_LOCK)
        if held is None:
            logger.info("another replica commits the filament preset versions")
            return
        made = await commit_all_pending(history, pool, blobs())
        logger.info("committed the filament preset versions git lacked", extra={"made": made})
    except Exception as error:
        logger.warning(
            "could not commit the filament preset versions at start; the sweep tries again",
            extra={"error": type(error).__name__, "detail": str(error)},
        )
    finally:
        if held is not None:
            await asyncio.to_thread(held.close)


async def sweep_pending(
    history: PresetHistory, pool: ConnectionPool[Conn], blobs: BlobStore
) -> int:
    """The housekeeping sweep ``PRESET_HISTORY_SWEEP``: the repository made when the
    start could not (`ready`), then every version with no commit committed
    (`commit_all_pending`), then the repository packed when its loose objects or packs
    piled up (`GitRepo.maintain`); how many commits it made. ``GitUnavailableError`` when
    the repository cannot be made, so the sweep's activity fails and shows it."""
    if not await asyncio.to_thread(ready, history):
        raise GitUnavailableError(f"the {history.label} repository is unavailable")
    made = await commit_all_pending(history, pool, blobs)
    await asyncio.to_thread(history.maintain)
    return made
