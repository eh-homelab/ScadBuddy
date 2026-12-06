"""Filament presets' git repository, ``data/presets`` (#9989): each version row of
``filament_preset_versions`` becomes one commit, and the row keeps its sha."""

from __future__ import annotations

import asyncio
import json
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest

from scadbuddy.filament.preset_history import (
    PRESET_TRAILER,
    PRESET_VERSION_TRAILER,
    PresetHistory,
    commit_pending,
    preset_path,
)
from scadbuddy.filament.sb_presets import create_on, document_bytes, keep_document, version_on
from scadbuddy.library.repo_lock import presets_coordinator
from scadbuddy.store.local import LocalBlobStore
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
    pool: PgPool, blobs: LocalBlobStore, name: str, doc: dict[str, Any], at: datetime
) -> int:
    key, sha256 = await keep_document(blobs, document_bytes(doc))
    with pool.connection() as conn, conn.transaction():
        made = create_on(
            conn, name=name, source="manual", key=key, sha256=sha256, doc=doc, made_by="user:ann"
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
) -> int:
    key, sha256 = await keep_document(blobs, document_bytes(doc))
    with pool.connection() as conn, conn.transaction():
        version = version_on(
            conn, preset_id, name=name, key=key, sha256=sha256, doc=doc, made_by="user:ann"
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
    pg_pool: PgPool, pg_conninfo: str, blobs: LocalBlobStore, tmp_path: Path
) -> None:
    root = tmp_path / "shared"
    first = PresetHistory(root, timeout=10.0, coordinator=presets_coordinator(pg_conninfo))
    second = PresetHistory(root, timeout=10.0, coordinator=presets_coordinator(pg_conninfo))
    first.ensure_repo()
    await _three(pg_pool, blobs)

    made = await asyncio.gather(
        commit_pending(first, pg_pool, blobs), commit_pending(second, pg_pool, blobs)
    )

    assert sorted(made) == [0, 3]
    assert first.commit_count() == 3
    assert all(row["commit"] for row in _versions(pg_pool))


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
