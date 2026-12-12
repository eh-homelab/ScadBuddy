"""Filament presets' git repository, ``data/filament-presets`` (#9989): each version row of
``filament_preset_versions`` becomes one commit, and the row keeps its sha."""

from __future__ import annotations

import asyncio
import json
import logging
import threading
from contextlib import AbstractContextManager
from datetime import UTC, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast

import pytest
from temporalio.testing import ActivityEnvironment

from scadbuddy import main
from scadbuddy.core.gitrepo import MAX_SUBJECT, GitError, GitTimeoutError, RepoHold
from scadbuddy.filament import preset_history
from scadbuddy.filament.preset_forks import HEADER_KEY, ForkPin
from scadbuddy.filament.preset_history import (
    BACKFILL_LOCK,
    PRESET_TRAILER,
    PRESET_VERSION_TRAILER,
    PULLED_TRAILER,
    PresetHistory,
    backfill_at_start,
    commit_all_pending,
    commit_pending,
    detach_message,
    file_text,
    fork_message,
    preset_path,
    pull_message,
    rebase_message,
)
from scadbuddy.filament.rfid_push import try_lock_on
from scadbuddy.filament.sb_presets import create_on, document_bytes, keep_document, version_on
from scadbuddy.library.repo_lock import PgRepoCoordinator, presets_coordinator
from scadbuddy.slicing.own_presets import PresetKind
from scadbuddy.store.local import LocalBlobStore
from scadbuddy.workflows.housekeeping import PRESET_HISTORY_SWEEP
from tests.conftest import PgPool

pytestmark = [pytest.mark.requires_git, pytest.mark.requires_postgres]

#: Whole seconds: a commit's date keeps no fraction.
T0 = datetime(2026, 12, 1, 9, 0, 0, tzinfo=UTC)


@pytest.fixture
def blobs(tmp_path: Path) -> LocalBlobStore:
    return LocalBlobStore(tmp_path / "blobs")


@pytest.fixture
def history(tmp_path: Path) -> PresetHistory:
    made = PresetHistory(tmp_path / "presets", timeout=10.0, coordinator=None)
    made.ensure_repo()
    return made


def _doc(name: str, low: str = "210", **over: Any) -> dict[str, Any]:
    return {
        "name": name,
        "filament_type": ["PLA"],
        "nozzle_temperature_range_low": [low],
        **over,
    }


async def _create(
    pool: PgPool,
    blobs: LocalBlobStore,
    name: str,
    doc: dict[str, Any],
    at: datetime,
    fork: ForkPin | None = None,
    kind: PresetKind = "filament",
) -> int:
    key, sha256 = await keep_document(blobs, document_bytes(doc))
    with pool.connection() as conn, conn.transaction():
        made = create_on(
            conn,
            name=name,
            source="manual",
            key=key,
            sha256=sha256,
            doc=doc,
            made_by="user:ann",
            fork=fork,
            kind=kind,
        )
        conn.execute(
            "UPDATE filament_preset_versions SET made_at = %s WHERE preset_id = %s", (at, made)
        )
    return made


async def _edit(
    pool: PgPool,
    blobs: LocalBlobStore,
    preset_id: int,
    name: str,
    doc: dict[str, Any],
    at: datetime,
    fork: ForkPin | None = None,
    pulled: bool = False,
) -> int:
    key, sha256 = await keep_document(blobs, document_bytes(doc))
    with pool.connection() as conn, conn.transaction():
        version = version_on(
            conn,
            preset_id,
            name=name,
            key=key,
            sha256=sha256,
            doc=doc,
            made_by="user:ann",
            fork=fork,
            pulled=pulled,
        )
        assert version is not None
        conn.execute(
            "UPDATE filament_preset_versions SET made_at = %s"
            " WHERE preset_id = %s AND version = %s",
            (at, preset_id, version),
        )
    return version


def _versions(pool: PgPool) -> list[dict[str, Any]]:
    with pool.connection() as conn:
        return conn.execute(
            "SELECT preset_id, version, commit FROM filament_preset_versions"
            " ORDER BY preset_id, version"
        ).fetchall()


async def _three(pool: PgPool, blobs: LocalBlobStore) -> tuple[int, int, dict[str, Any]]:
    """sb-<a> at v1 and v2, sb-<b> at v1, made in that order: a v1, b v1, a v2."""
    a = await _create(pool, blobs, "Alpha", _doc("Alpha"), T0)
    b = await _create(pool, blobs, "Beta", _doc("Beta"), T0 + timedelta(minutes=1))
    doc_v2 = _doc("Alpha", low="215")
    await _edit(pool, blobs, a, "Alpha", doc_v2, T0 + timedelta(minutes=2))
    return a, b, doc_v2


async def test_each_version_is_one_commit_with_its_trailers_and_date(
    pg_pool: PgPool, blobs: LocalBlobStore, history: PresetHistory
) -> None:
    a, b, doc_v2 = await _three(pg_pool, blobs)

    assert await commit_pending(history, pg_pool, blobs) == 3

    log = history.log_for(preset_path(a))
    assert [c.trailers[PRESET_VERSION_TRAILER] for c in log] == ["2", "1"]
    assert log[0].trailers[PRESET_TRAILER] == f"sb-{a}"
    assert log[0].trailers["ScadBuddy-Agent-Principal"] == "user:ann"
    assert log[0].author_date == T0 + timedelta(minutes=2)
    assert log[1].author_date == T0
    assert log[0].subject == f'Edit sb-{a} "Alpha"'
    assert log[1].subject == f'Create sb-{a} "Alpha"'
    assert json.loads(history.read_at(log[0].commit, preset_path(a))) == doc_v2
    assert json.loads(history.read_at(log[1].commit, preset_path(a))) == _doc("Alpha")
    assert [c.trailers[PRESET_VERSION_TRAILER] for c in history.log_for(preset_path(b))] == ["1"]
    rows = _versions(pg_pool)
    assert all(row["commit"] for row in rows)
    assert {(row["preset_id"], row["version"]): row["commit"] for row in rows}[(a, 2)] == log[
        0
    ].commit


async def test_the_file_is_the_document_sorted_and_indented(
    pg_pool: PgPool, blobs: LocalBlobStore, history: PresetHistory
) -> None:
    doc = _doc("Gamma é", zeta=["1"], alpha=["2"])
    made = await _create(pg_pool, blobs, "Gamma", doc, T0)

    await commit_pending(history, pg_pool, blobs)

    raw = (history.root / preset_path(made)).read_text(encoding="utf-8")
    assert raw == json.dumps(doc, indent=2, sort_keys=True, ensure_ascii=False) + "\n"


async def test_a_second_run_commits_nothing(
    pg_pool: PgPool, blobs: LocalBlobStore, history: PresetHistory
) -> None:
    await _three(pg_pool, blobs)

    assert await commit_pending(history, pg_pool, blobs) == 3
    assert await commit_pending(history, pg_pool, blobs) == 0
    assert history.commit_count() == 3


async def test_a_commit_whose_row_was_not_updated_is_found_not_made_again(
    pg_pool: PgPool, blobs: LocalBlobStore, history: PresetHistory
) -> None:
    a, _, _ = await _three(pg_pool, blobs)
    await commit_pending(history, pg_pool, blobs)
    original = {(r["preset_id"], r["version"]): r["commit"] for r in _versions(pg_pool)}
    # The crash: the commit landed, and its row's update did not.
    with pg_pool.connection() as conn:
        conn.execute(
            "UPDATE filament_preset_versions SET commit = NULL"
            " WHERE preset_id = %s AND version = 1",
            (a,),
        )

    assert await commit_pending(history, pg_pool, blobs) == 0

    after = {(r["preset_id"], r["version"]): r["commit"] for r in _versions(pg_pool)}
    assert after == original
    assert history.commit_count() == 3


async def test_a_version_number_is_matched_whole(
    pg_pool: PgPool, blobs: LocalBlobStore, history: PresetHistory
) -> None:
    """sb-<n>0's version 10 holds both of sb-<n>'s version 1 trailer lines as text: it is
    not taken for sb-<n>'s version 1."""
    made = await _create(pg_pool, blobs, "One", _doc("One"), T0)
    history.commit(
        "a lookalike",
        allow_empty=True,
        trailers=[f"{PRESET_TRAILER}: sb-{made}0", f"{PRESET_VERSION_TRAILER}: 10"],
    )

    assert await commit_pending(history, pg_pool, blobs) == 1
    (only,) = history.log_for(preset_path(made))
    assert only.trailers[PRESET_TRAILER] == f"sb-{made}"
    assert only.trailers[PRESET_VERSION_TRAILER] == "1"


async def test_two_runs_at_once_commit_each_version_once(
    pg_pool: PgPool,
    pg_conninfo: str,
    blobs: LocalBlobStore,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Run A holds the write lock until run B, which read the same pending rows, waits
    for it: B then finds A's commits and makes none."""
    root = tmp_path / "shared"
    inside, waiting = threading.Event(), threading.Event()
    first = PresetHistory(root, timeout=10.0, coordinator=presets_coordinator(pg_conninfo))
    second = PresetHistory(
        root, timeout=10.0, coordinator=_Announcing(presets_coordinator(pg_conninfo), waiting)
    )
    first.ensure_repo()
    await _three(pg_pool, blobs)
    overlapped: list[bool] = []
    lookup = first._version_commits

    def held(preset_ids: set[int]) -> dict[tuple[str, str], str]:
        inside.set()
        overlapped.append(waiting.wait(10))
        return lookup(preset_ids)

    monkeypatch.setattr(first, "_version_commits", held)

    run_a = asyncio.create_task(commit_pending(first, pg_pool, blobs))
    assert await asyncio.to_thread(inside.wait, 10)
    made_b = await commit_pending(second, pg_pool, blobs)
    made_a = await run_a

    assert overlapped == [True]
    assert (made_a, made_b) == (3, 0)
    assert first.commit_count() == 3
    assert all(row["commit"] for row in _versions(pg_pool))


class _Announcing:
    """A coordinator that says when a writer starts to wait for its lock."""

    def __init__(self, inner: PgRepoCoordinator, waiting: threading.Event) -> None:
        self._inner = inner
        self._waiting = waiting

    def hold(self, timeout: float) -> AbstractContextManager[RepoHold]:
        self._waiting.set()
        return self._inner.hold(timeout)


async def test_a_version_made_earlier_than_the_one_before_it_is_committed_after_it(
    pg_pool: PgPool, blobs: LocalBlobStore, history: PresetHistory
) -> None:
    """Two edits at once: each one's ``made_at`` is its transaction's start, and its
    number is taken later, so v2 can be older than v1. The history stays in version
    order, and the file at HEAD is the newest version's."""
    made = await _create(pg_pool, blobs, "Order", _doc("Order"), T0 + timedelta(minutes=5))
    doc_v2 = _doc("Order", low="220")
    await _edit(pg_pool, blobs, made, "Order", doc_v2, T0)

    assert await commit_pending(history, pg_pool, blobs) == 2

    log = history.log_for(preset_path(made))
    assert [c.trailers[PRESET_VERSION_TRAILER] for c in log] == ["2", "1"]
    assert json.loads(history.read_at("HEAD", preset_path(made))) == doc_v2


async def test_a_limit_never_takes_a_version_without_the_one_before_it(
    pg_pool: PgPool, blobs: LocalBlobStore, history: PresetHistory
) -> None:
    made = await _create(pg_pool, blobs, "Order", _doc("Order"), T0 + timedelta(minutes=5))
    await _edit(pg_pool, blobs, made, "Order", _doc("Order", low="220"), T0)

    assert await commit_pending(history, pg_pool, blobs, limit=1) == 1

    committed = [(r["version"], bool(r["commit"])) for r in _versions(pg_pool)]
    assert committed == [(1, True), (2, False)]


@pytest.mark.parametrize("fault", ["malformed", "missing"])
async def test_a_bad_document_skips_its_preset_and_not_the_rest(
    pg_pool: PgPool, blobs: LocalBlobStore, history: PresetHistory, fault: str
) -> None:
    """A version whose document will not parse, or is gone, is not committed, nor are
    its preset's later versions; the presets behind it are, even past the limit's share
    the bad preset takes."""
    bad = await _create(pg_pool, blobs, "Bad", _doc("Bad"), T0)
    await _edit(pg_pool, blobs, bad, "Bad", _doc("Bad", low="211"), T0 + timedelta(minutes=1))
    await _edit(pg_pool, blobs, bad, "Bad", _doc("Bad", low="212"), T0 + timedelta(minutes=2))
    if fault == "malformed":
        key, _ = await keep_document(blobs, b"{not json")
    else:
        key = "f" * 64
    with pg_pool.connection() as conn:
        conn.execute(
            "UPDATE filament_preset_versions SET blob_key = %s"
            " WHERE preset_id = %s AND version = 1",
            (key, bad),
        )
    good = await _create(pg_pool, blobs, "Good", _doc("Good"), T0 + timedelta(minutes=3))

    assert await commit_pending(history, pg_pool, blobs, limit=2) == 1

    rows = {(r["preset_id"], r["version"]): r["commit"] for r in _versions(pg_pool)}
    assert rows[(good, 1)]
    assert [rows[(bad, v)] for v in (1, 2, 3)] == [None, None, None]
    assert history.log_for(preset_path(bad)) == []


async def test_a_long_name_keeps_its_closing_quote(
    pg_pool: PgPool, blobs: LocalBlobStore, history: PresetHistory
) -> None:
    made = await _create(pg_pool, blobs, 'Long "x" ' + "é" * 190, _doc("Long"), T0)

    await commit_pending(history, pg_pool, blobs)

    (only,) = history.log_for(preset_path(made))
    assert len(only.subject) <= MAX_SUBJECT
    assert only.subject.startswith(f'Create sb-{made} "Long \\"x\\" é')
    assert only.subject.endswith('…"')
    assert json.loads(only.subject.removeprefix(f"Create sb-{made} ")).endswith("…")


async def test_the_default_message_is_one_line(
    pg_pool: PgPool, blobs: LocalBlobStore, history: PresetHistory
) -> None:
    made = await _create(pg_pool, blobs, 'Silk "red"\nline 2 é', _doc("Silk"), T0)

    await commit_pending(history, pg_pool, blobs)

    (only,) = history.log_for(preset_path(made))
    assert only.subject == f'Create sb-{made} "Silk \\"red\\" line 2 é"'
    assert "\n" not in only.subject


async def test_a_stored_message_is_the_subject(
    pg_pool: PgPool, blobs: LocalBlobStore, history: PresetHistory
) -> None:
    made = await _create(pg_pool, blobs, "Delta", _doc("Delta"), T0)
    with pg_pool.connection() as conn:
        conn.execute(
            "UPDATE filament_preset_versions SET message = 'Import from 3DFP' WHERE preset_id = %s",
            (made,),
        )

    await commit_pending(history, pg_pool, blobs)

    assert [c.subject for c in history.log_for(preset_path(made))] == ["Import from 3DFP"]


async def test_a_credential_key_never_reaches_the_file(
    pg_pool: PgPool, blobs: LocalBlobStore, history: PresetHistory
) -> None:
    # Stored as an older build might have kept it: the key in the blob.
    doc = _doc("Host", print_host="x", printhost_apikey="secret-key")
    made = await _create(pg_pool, blobs, "Host", doc, T0)

    await commit_pending(history, pg_pool, blobs)

    (only,) = history.log_for(preset_path(made))
    committed = json.loads(history.read_at(only.commit, preset_path(made)))
    assert committed["print_host"] == "x"
    assert "printhost_apikey" not in committed
    assert b"secret-key" not in (history.root / preset_path(made)).read_bytes()


async def test_a_limit_commits_the_oldest_first(
    pg_pool: PgPool, blobs: LocalBlobStore, history: PresetHistory
) -> None:
    a, b, _ = await _three(pg_pool, blobs)

    assert await commit_pending(history, pg_pool, blobs, limit=2) == 2

    committed = {(r["preset_id"], r["version"]) for r in _versions(pg_pool) if r["commit"]}
    assert committed == {(a, 1), (b, 1)}


async def test_the_backfill_goes_on_past_a_batch_it_only_found(
    pg_pool: PgPool, blobs: LocalBlobStore, history: PresetHistory
) -> None:
    """A batch whose commits are all in the repository already makes none; the backfill
    still goes on, since it recorded them, and commits the version after them."""
    a, _, _ = await _three(pg_pool, blobs)
    await commit_pending(history, pg_pool, blobs)
    with pg_pool.connection() as conn:
        conn.execute("UPDATE filament_preset_versions SET commit = NULL")
    await _edit(pg_pool, blobs, a, "Alpha", _doc("Alpha", low="220"), T0 + timedelta(minutes=3))

    assert await commit_all_pending(history, pg_pool, blobs, limit=1) == 1

    assert all(r["commit"] for r in _versions(pg_pool))
    assert history.commit_count() == 4


async def test_the_backfill_ends_when_only_versions_it_cannot_commit_are_left(
    pg_pool: PgPool, blobs: LocalBlobStore, history: PresetHistory
) -> None:
    bad = await _create(pg_pool, blobs, "Bad", _doc("Bad"), T0)
    with pg_pool.connection() as conn:
        conn.execute(
            "UPDATE filament_preset_versions SET blob_key = %s WHERE preset_id = %s",
            ("f" * 64, bad),
        )
    good = await _create(pg_pool, blobs, "Good", _doc("Good"), T0 + timedelta(minutes=1))

    assert await asyncio.wait_for(commit_all_pending(history, pg_pool, blobs, limit=1), 30) == 1

    rows = {r["preset_id"]: r["commit"] for r in _versions(pg_pool)}
    assert rows[bad] is None
    assert rows[good]


async def test_the_start_backfill_makes_the_repository_and_commits_every_version(
    pg_pool: PgPool, blobs: LocalBlobStore, tmp_path: Path
) -> None:
    fresh = PresetHistory(tmp_path / "fresh", timeout=10.0, coordinator=None)
    await _three(pg_pool, blobs)

    await backfill_at_start(fresh, pg_pool, lambda: blobs)

    assert fresh.available
    assert all(r["commit"] for r in _versions(pg_pool))
    assert fresh.commit_count() == 3


async def test_the_start_backfill_leaves_the_work_to_the_replica_holding_its_lock(
    pg_pool: PgPool, blobs: LocalBlobStore, history: PresetHistory
) -> None:
    await _three(pg_pool, blobs)
    assert isinstance(pg_pool.conninfo, str)
    held = try_lock_on(pg_pool.conninfo, BACKFILL_LOCK)
    assert held is not None
    try:
        await backfill_at_start(history, pg_pool, lambda: blobs)
    finally:
        held.close()

    assert not any(r["commit"] for r in _versions(pg_pool))


class _Broken(PresetHistory):
    def commit_versions(self, versions: Any, record: Any) -> int:
        raise GitError("the share is read-only")


async def test_the_start_backfill_never_raises(
    pg_pool: PgPool, blobs: LocalBlobStore, tmp_path: Path
) -> None:
    await _three(pg_pool, blobs)

    await backfill_at_start(
        _Broken(tmp_path / "broken", timeout=10.0, coordinator=None), pg_pool, lambda: blobs
    )

    assert not any(r["commit"] for r in _versions(pg_pool))


async def test_the_sweep_commits_what_is_pending(
    pg_pool: PgPool, blobs: LocalBlobStore, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The housekeeping activity `PRESET_HISTORY_SWEEP`, as the Schedules run it: it makes
    the repository when the start could not, commits every version left without one, and
    then packs the repository when it needs it (`GitRepo.maintain`)."""
    fresh = PresetHistory(tmp_path / "swept", timeout=10.0, coordinator=None)
    maintained: list[int] = []

    def maintain() -> bool:
        maintained.append(fresh.commit_count())
        return False

    monkeypatch.setattr(fresh, "maintain", maintain)
    await _three(pg_pool, blobs)
    filament = SimpleNamespace(history=fresh)
    state = SimpleNamespace(
        components=SimpleNamespace(get=lambda key: filament),
        settings_store=SimpleNamespace(pool=pg_pool),
        store=SimpleNamespace(blobs=blobs),
    )
    sweeps = {
        fn.__temporal_activity_definition.name: fn  # type: ignore[attr-defined]
        for fn in main._housekeeping_activities(cast(Any, state))
    }

    await ActivityEnvironment().run(sweeps[PRESET_HISTORY_SWEEP])

    assert all(r["commit"] for r in _versions(pg_pool))
    assert fresh.commit_count() == 3
    assert maintained == [3]


async def test_a_batch_holds_the_write_lock_one_chunk_at_a_time(
    pg_pool: PgPool, blobs: LocalBlobStore, history: PresetHistory, monkeypatch: pytest.MonkeyPatch
) -> None:
    """`commit_versions` takes the write lock once per `COMMIT_CHUNK`, so one hold lasts
    for one chunk, never the whole batch."""
    monkeypatch.setattr(preset_history, "COMMIT_CHUNK", 2)
    for n in range(5):
        await _create(pg_pool, blobs, f"P{n}", _doc(f"P{n}"), T0 + timedelta(minutes=n))
    holds: list[None] = []
    real = history.write_lock

    def counted() -> AbstractContextManager[None]:
        holds.append(None)
        return real()

    monkeypatch.setattr(history, "write_lock", counted)

    assert await commit_pending(history, pg_pool, blobs) == 5

    assert len(holds) == 3
    assert all(r["commit"] for r in _versions(pg_pool))
    assert history.commit_count() == 5


async def test_the_sweep_waits_out_a_held_write_lock_with_a_warning(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """Another run holding the write lock past the git timeout is expected: the sweep
    logs a warning with no traceback and leaves the versions to its next run."""

    async def held(*args: Any) -> int:
        raise GitTimeoutError("the write lock is held")

    monkeypatch.setattr(main, "sweep_pending", held)
    filament = SimpleNamespace(history=object())
    state = SimpleNamespace(
        components=SimpleNamespace(get=lambda key: filament),
        settings_store=SimpleNamespace(pool=None),
        store=SimpleNamespace(blobs=None),
    )
    sweeps = {
        fn.__temporal_activity_definition.name: fn  # type: ignore[attr-defined]
        for fn in main._housekeeping_activities(cast(Any, state))
    }

    with caplog.at_level(logging.WARNING, logger="scadbuddy.main"):
        await ActivityEnvironment().run(sweeps[PRESET_HISTORY_SWEEP])

    [record] = [r for r in caplog.records if r.name == "scadbuddy.main"]
    assert record.levelno == logging.WARNING
    assert record.exc_info is None


def _commit_of(pool: PgPool, preset_id: int, version: int) -> str | None:
    with pool.connection() as conn:
        row = conn.execute(
            "SELECT commit FROM filament_preset_versions WHERE preset_id = %s AND version = %s",
            (preset_id, version),
        ).fetchone()
    assert row is not None
    found: str | None = row["commit"]
    return found


def _header(base: int, version: int, commit: str | None) -> dict[str, Any]:
    return {"base": f"sb-{base}", "base_version": version, "base_commit": commit}


async def _fork_of_v2(
    pool: PgPool, blobs: LocalBlobStore, history: PresetHistory
) -> tuple[int, int]:
    """sb-<base> v1 committed and v2 pending, made at T0+5m; sb-<fork> v1 pinned to the
    base's v2, made earlier, at T0+1m, so it comes first in the order."""
    base = await _create(pool, blobs, "Base", _doc("Base", b="1"), T0)
    await commit_pending(history, pool, blobs)
    await _edit(pool, blobs, base, "Base", _doc("Base", b="3"), T0 + timedelta(minutes=5))
    fork = await _create(
        pool,
        blobs,
        "Fork",
        _doc("Fork", b="2"),
        T0 + timedelta(minutes=1),
        ForkPin.of(base, 2, ["b"]),
    )
    return base, fork


async def test_a_fork_version_commits_its_own_keys_and_the_header(
    pg_pool: PgPool, blobs: LocalBlobStore, history: PresetHistory
) -> None:
    base = await _create(pg_pool, blobs, "Base", _doc("Base", a="1", b="1"), T0)
    await commit_pending(history, pg_pool, blobs)
    merged = _doc("Fork", a="1", b="2", printhost_apikey="secret-key")
    fork = await _create(
        pg_pool,
        blobs,
        "Fork",
        merged,
        T0 + timedelta(minutes=1),
        ForkPin.of(base, 1, ["b", "printhost_apikey"]),
    )

    assert await commit_pending(history, pg_pool, blobs) == 1

    (only,) = history.log_for(preset_path(fork))
    raw = history.read_at(only.commit, preset_path(fork)).decode()
    header = _header(base, 1, _commit_of(pg_pool, base, 1))
    expected = {HEADER_KEY: header, "b": "2", "name": "Fork"}
    assert raw == json.dumps(expected, indent=2, sort_keys=True, ensure_ascii=False) + "\n"
    assert _commit_of(pg_pool, fork, 1) == only.commit
    assert PULLED_TRAILER not in only.trailers
    assert "printhost_apikey" not in raw


async def test_a_process_version_commits_under_process(
    pg_pool: PgPool, blobs: LocalBlobStore, history: PresetHistory
) -> None:
    doc = {"name": "Draft 0.2", "layer_height": "0.2", "printhost_apikey": "secret-key"}
    made = await _create(pg_pool, blobs, "Draft 0.2", doc, T0, kind="process")

    assert await commit_pending(history, pg_pool, blobs) == 1

    path = preset_path(made, "process")
    assert path == f"process/{made}.json"
    (only,) = history.log_for(path)
    assert history.log_for(preset_path(made)) == []
    assert history.read_at(only.commit, path).decode() == file_text(json.dumps(doc).encode())
    assert only.trailers[PRESET_TRAILER] == f"sb-{made}"
    assert only.trailers[PRESET_VERSION_TRAILER] == "1"
    assert _commit_of(pg_pool, made, 1) == only.commit


async def test_a_process_fork_version_commits_its_header(
    pg_pool: PgPool, blobs: LocalBlobStore, history: PresetHistory
) -> None:
    base = await _create(
        pg_pool, blobs, "Base", {"name": "Base", "a": "1", "b": "1"}, T0, kind="process"
    )
    await commit_pending(history, pg_pool, blobs)
    fork = await _create(
        pg_pool,
        blobs,
        "Fork",
        {"name": "Fork", "a": "1", "b": "2"},
        T0 + timedelta(minutes=1),
        ForkPin.of(base, 1, ["b"]),
        kind="process",
    )

    assert await commit_pending(history, pg_pool, blobs) == 1

    path = preset_path(fork, "process")
    (only,) = history.log_for(path)
    committed = json.loads(history.read_at(only.commit, path))
    assert committed == {
        HEADER_KEY: _header(base, 1, _commit_of(pg_pool, base, 1)),
        "b": "2",
        "name": "Fork",
    }


async def test_a_fork_version_waits_for_its_base_commit(
    pg_pool: PgPool, blobs: LocalBlobStore, history: PresetHistory
) -> None:
    """The fork comes first in the order and waits for its base version's commit, which
    the same run makes; the run then reads the fork again."""
    base, fork = await _fork_of_v2(pg_pool, blobs, history)

    assert await commit_pending(history, pg_pool, blobs) == 2

    base_v2 = _commit_of(pg_pool, base, 2)
    assert base_v2
    (only,) = history.log_for(preset_path(fork))
    newest_first = [c.commit for c in history.log_for(".")]
    assert newest_first.index(only.commit) < newest_first.index(base_v2)
    committed = json.loads(history.read_at(only.commit, preset_path(fork)))
    assert committed[HEADER_KEY] == _header(base, 2, base_v2)


async def test_a_fork_waits_while_its_base_version_cannot_be_committed(
    pg_pool: PgPool,
    blobs: LocalBlobStore,
    history: PresetHistory,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """The base version's blob is lost: the base is logged at warning, and its fork waits
    with a debug line only."""
    base, fork = await _fork_of_v2(pg_pool, blobs, history)
    with pg_pool.connection() as conn:
        conn.execute(
            "UPDATE filament_preset_versions SET blob_key = %s"
            " WHERE preset_id = %s AND version = 2",
            ("f" * 64, base),
        )

    with caplog.at_level(logging.DEBUG, logger="scadbuddy.filament.preset_history"):
        assert await commit_pending(history, pg_pool, blobs) == 0

    assert _commit_of(pg_pool, fork, 1) is None
    assert history.log_for(preset_path(fork)) == []
    warnings = [r for r in caplog.records if r.levelno >= logging.WARNING]
    assert [getattr(r, "preset_id", None) for r in warnings] == [base]
    assert any(
        getattr(r, "preset_id", None) == fork and r.levelno == logging.DEBUG for r in caplog.records
    )


class _Counting(LocalBlobStore):
    """A blob store that records the keys it is asked to read."""

    def __init__(self, root: Path) -> None:
        super().__init__(root)
        self.reads: list[str] = []

    async def read_file(self, key: str, name: str) -> bytes | None:
        self.reads.append(key)
        return await super().read_file(key, name)


async def test_a_waiting_fork_reads_no_blob(
    pg_pool: PgPool, tmp_path: Path, history: PresetHistory
) -> None:
    store = _Counting(tmp_path / "counted")
    base, _ = await _fork_of_v2(pg_pool, store, history)
    with pg_pool.connection() as conn:
        conn.execute(
            "UPDATE filament_preset_versions SET blob_key = %s"
            " WHERE preset_id = %s AND version = 2",
            ("f" * 64, base),
        )
    store.reads.clear()

    assert await commit_pending(history, pg_pool, store) == 0

    assert store.reads == ["f" * 64]


async def test_a_waiting_fork_never_holds_back_its_base_under_a_limit(
    pg_pool: PgPool, blobs: LocalBlobStore, history: PresetHistory
) -> None:
    """With a limit of one, the waiting fork is the first row read: the run passes it and
    commits its base; the next run commits the fork."""
    base, fork = await _fork_of_v2(pg_pool, blobs, history)

    assert await commit_pending(history, pg_pool, blobs, limit=1) == 1
    assert _commit_of(pg_pool, base, 2)
    assert _commit_of(pg_pool, fork, 1) is None

    assert await commit_pending(history, pg_pool, blobs, limit=1) == 1
    assert _commit_of(pg_pool, fork, 1)


async def test_a_pull_carries_its_trailer(
    pg_pool: PgPool, blobs: LocalBlobStore, history: PresetHistory
) -> None:
    base = await _create(pg_pool, blobs, "Base", _doc("Base", b="1"), T0)
    await _edit(pg_pool, blobs, base, "Base", _doc("Base", b="3"), T0 + timedelta(minutes=1))
    fork = await _create(
        pg_pool,
        blobs,
        "Fork",
        _doc("Fork", b="2"),
        T0 + timedelta(minutes=2),
        ForkPin.of(base, 1, ["b"]),
    )
    await _edit(
        pg_pool,
        blobs,
        fork,
        "Fork",
        _doc("Fork", b="3"),
        T0 + timedelta(minutes=3),
        fork=ForkPin.of(base, 2, []),
        pulled=True,
    )

    await commit_pending(history, pg_pool, blobs)

    log = history.log_for(preset_path(fork))
    assert log[0].trailers[PULLED_TRAILER] == f"sb-{base}@2"
    assert PULLED_TRAILER not in log[1].trailers
    committed = json.loads(history.read_at(log[0].commit, preset_path(fork)))
    header = _header(base, 2, _commit_of(pg_pool, base, 2))
    assert committed == {HEADER_KEY: header, "name": "Fork"}


async def test_a_detached_version_commits_the_whole_document(
    pg_pool: PgPool, blobs: LocalBlobStore, history: PresetHistory
) -> None:
    base = await _create(pg_pool, blobs, "Base", _doc("Base", a="1", b="1"), T0)
    merged = _doc("Fork", a="1", b="2")
    fork = await _create(
        pg_pool, blobs, "Fork", merged, T0 + timedelta(minutes=1), ForkPin.of(base, 1, ["b"])
    )
    await _edit(pg_pool, blobs, fork, "Fork", merged, T0 + timedelta(minutes=2), fork=None)

    assert await commit_pending(history, pg_pool, blobs) == 3

    log = history.log_for(preset_path(fork))
    assert [c.trailers[PRESET_VERSION_TRAILER] for c in log] == ["2", "1"]
    raw = history.read_at(log[0].commit, preset_path(fork)).decode()
    assert raw == json.dumps(merged, indent=2, sort_keys=True, ensure_ascii=False) + "\n"
    assert HEADER_KEY in json.loads(history.read_at(log[1].commit, preset_path(fork)))


def test_the_fork_messages() -> None:
    assert fork_message(1, 4)(2) == "Fork sb-2 from sb-1 version 4"
    assert pull_message(2, 1, 5, 0, 0) == "Pull sb-1 v5 into sb-2"
    assert pull_message(2, 1, 5, 0, 3) == "Pull sb-1 v5 into sb-2, kept 0 of 3 conflicts"
    assert pull_message(2, 1, 5, 2, 3) == "Pull sb-1 v5 into sb-2, kept 2 of 3 conflicts"
    assert detach_message(2, 1) == "Detach sb-2 from sb-1"
    assert rebase_message(2, 1, 6) == "Rebase sb-2 onto sb-1 version 6"
