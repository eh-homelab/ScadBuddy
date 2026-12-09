"""#10123: delete a ScadBuddy filament or process preset that nothing uses, as the
``library`` activity ``filament_preset_delete``. The delete is soft: the row and its
versions stay, every list and read leaves it out, and the presets' repository gets a commit
that removes its file. Its Bambuddy copy goes too (respx)."""

from __future__ import annotations

import subprocess
from pathlib import Path
from typing import Any
from uuid import UUID

import httpx
import pytest
import respx
from temporalio.exceptions import ApplicationError

from scadbuddy.filament.preset_history import (
    DELETED_TRAILER,
    PresetHistory,
    commit_all_pending,
    commit_pending,
    preset_path,
)
from scadbuddy.filament.preset_mirror import LOCK, mirror_pending
from scadbuddy.filament.preset_writes import (
    DELETE_ACTIVITY,
    PresetDeleted,
    PresetDeleteInput,
    delete_preset,
    preset_write_activities,
)
from scadbuddy.filament.rfid_push import acquire_lock
from scadbuddy.filament.sb_presets import FilamentPresetStore, adopt_held, refresh_bambuddy
from scadbuddy.filament.types import PresetUnknownError
from scadbuddy.library.settings_store import StoredSettings
from scadbuddy.store.local import LocalBlobStore
from tests.conftest import PgPool
from tests.filament.test_preset_fork_writes import ForkWrites
from tests.filament.test_preset_writes import OFF, ON, _make, _refused
from tests.filament.test_sb_presets import MemoryPresets, _bind, _held, _type

pytestmark = pytest.mark.requires_postgres

API = "https://bambuddy.test/api/v1"


async def _delete(
    pool: PgPool,
    blobs: LocalBlobStore,
    preset_id: int,
    *,
    expected_version: int = 1,
    key: str = "d1",
    settings: StoredSettings = OFF,
    history: PresetHistory | None = None,
) -> PresetDeleted:
    body = PresetDeleteInput(
        preset_id=preset_id, expected_version=expected_version, actor="ann", idempotency_key=key
    )
    return await delete_preset(pool, blobs, settings, body, history)


def _deleted(pool: PgPool, preset_id: int) -> dict[str, Any]:
    with pool.connection() as conn:
        row = conn.execute(
            "SELECT deleted_at, deleted_by, delete_commit, bb_preset_id, version"
            " FROM filament_presets WHERE id = %s",
            (preset_id,),
        ).fetchone()
    assert row is not None
    return dict(row)


def _versions(pool: PgPool, preset_id: int) -> list[int]:
    with pool.connection() as conn:
        rows = conn.execute(
            "SELECT version FROM filament_preset_versions WHERE preset_id = %s ORDER BY version",
            (preset_id,),
        ).fetchall()
    return [row["version"] for row in rows]


@pytest.fixture
def history(tmp_path: Path) -> PresetHistory:
    made = PresetHistory(tmp_path / "presets", timeout=10.0, coordinator=None)
    made.ensure_repo()
    return made


def _git(history: PresetHistory, *args: str) -> str:
    return subprocess.run(
        ["git", "-C", str(history.root), *args], check=True, capture_output=True, text=True
    ).stdout


async def test_a_delete_hides_the_preset_and_keeps_its_versions(
    pg_pool: PgPool, tmp_path: Path
) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    made = await _make(pg_pool, blobs, {"name": "Old", "a": "1"})
    await ForkWrites(pg_pool, blobs, OFF).edit(made, expected_version=1, set={"a": "2"})
    store = FilamentPresetStore(pg_pool, lambda: blobs)

    done = await _delete(pg_pool, blobs, made, expected_version=2)

    assert (done.preset_id, done.version, done.bambuddy) == (made, 2, "none")
    assert store.get(made) is None
    assert made not in [p.id for p in store.all()]
    assert made not in [row.id for row in await store.rows()]
    assert await store.documents([made]) == {}
    row = _deleted(pg_pool, made)
    assert row["deleted_at"] is not None and row["deleted_by"] == "ann"
    assert _versions(pg_pool, made) == [1, 2]


@pytest.mark.parametrize(
    ("source", "kind"),
    [("3dfp", "filament"), ("bambuddy", "filament"), ("manual", "filament"), ("manual", "process")],
)
async def test_any_source_and_kind_is_deleted(
    pg_pool: PgPool, tmp_path: Path, source: str, kind: str
) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    made = await _make(pg_pool, blobs, {"name": f"{source} {kind}"}, source=source, kind=kind)

    await _delete(pg_pool, blobs, made)

    assert FilamentPresetStore(pg_pool, lambda: blobs).get(made) is None


async def test_a_deleted_preset_frees_its_name(pg_pool: PgPool, tmp_path: Path) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    gone = await _make(pg_pool, blobs, {"name": "Twin"})
    other = await _make(pg_pool, blobs, {"name": "Other"})
    await _delete(pg_pool, blobs, gone)

    renamed = await ForkWrites(pg_pool, blobs, OFF).edit(other, expected_version=1, name="Twin")

    assert renamed.changed is True


async def test_a_stale_delete_is_refused(pg_pool: PgPool, tmp_path: Path) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    made = await _make(pg_pool, blobs, {"name": "Moved", "a": "1"})
    await ForkWrites(pg_pool, blobs, OFF).edit(made, expected_version=1, set={"a": "2"})

    error = await _refused(_delete(pg_pool, blobs, made, expected_version=1))

    assert error.type == "version_moved"
    assert error.details == (2,)
    assert _deleted(pg_pool, made)["deleted_at"] is None


async def test_a_missing_or_deleted_preset_is_refused(pg_pool: PgPool, tmp_path: Path) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    made = await _make(pg_pool, blobs, {"name": "Once"})
    await _delete(pg_pool, blobs, made)

    assert (await _refused(_delete(pg_pool, blobs, made, key="d2"))).type == "preset_not_found"
    assert (await _refused(_delete(pg_pool, blobs, 999_999))).type == "preset_not_found"


async def test_a_repeat_of_the_key_gets_the_first_answer(pg_pool: PgPool, tmp_path: Path) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    made = await _make(pg_pool, blobs, {"name": "Again"})

    first = await _delete(pg_pool, blobs, made)
    again = await _delete(pg_pool, blobs, made)

    assert again == first


async def test_writes_refuse_a_deleted_preset(pg_pool: PgPool, tmp_path: Path) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    made = await _make(pg_pool, blobs, {"name": "Gone"})
    await _delete(pg_pool, blobs, made)
    writes = ForkWrites(pg_pool, blobs, OFF)

    assert (await _refused(writes.edit(made, expected_version=1, name="X"))).type == (
        "preset_not_found"
    )
    assert (await _refused(writes.copy(made, "X"))).type == "preset_not_found"
    assert (await _refused(writes.fork(made, "X"))).type == "preset_not_found"


# -- what uses a preset ----------------------------------------------------------------


def _spool_bound(pool: PgPool, type_id: UUID, ref: str) -> UUID:
    with pool.connection() as conn:
        spool = conn.execute(
            "INSERT INTO filament_spools (type_id) VALUES (%s) RETURNING id", (type_id,)
        ).fetchone()
        assert spool is not None
        conn.execute(
            "INSERT INTO filament_spool_presets (spool_id, printer_model, nozzle_diameter,"
            " slicer_filament) VALUES (%s, 'H2C', '0.4', %s)",
            (spool["id"], ref),
        )
    return UUID(str(spool["id"]))


def _slot_bound(pool: PgPool, ref: str) -> UUID:
    with pool.connection() as conn:
        printer = conn.execute(
            "INSERT INTO printers (id, serial, name)"
            " VALUES (gen_random_uuid(), 'SN-10123', 'H2C') RETURNING id"
        ).fetchone()
        assert printer is not None
        conn.execute(
            "INSERT INTO printer_slot_presets (printer_id, ams_id, tray_id, preset_id,"
            " preset_name) VALUES (%s, 0, 2, %s, 'Shown')",
            (printer["id"], ref),
        )
    return UUID(str(printer["id"]))


@pytest.mark.parametrize("use", ["type", "spool", "slot", "fork"])
async def test_a_preset_in_use_is_refused_and_says_what_uses_it(
    pg_pool: PgPool, tmp_path: Path, use: str
) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    made = await _make(pg_pool, blobs, {"name": "Used"})
    ref = f"sb-{made}"
    type_id = _type(pg_pool, "PLA-USED")
    if use == "type":
        _bind(pg_pool, type_id, ref)
        named: Any = [{"id": str(type_id), "code": "PLA-USED"}]
    elif use == "spool":
        spool = _spool_bound(pg_pool, type_id, ref)
        with pg_pool.connection() as conn:
            number = conn.execute(
                "SELECT number FROM filament_spools WHERE id = %s", (spool,)
            ).fetchone()
        assert number is not None
        named = [{"id": str(spool), "number": number["number"]}]
    elif use == "slot":
        printer = _slot_bound(pg_pool, ref)
        named = [{"printer_id": str(printer), "ams_id": 0, "tray_id": 2}]
    else:
        fork = await ForkWrites(pg_pool, blobs, OFF).fork(made, "Mine")
        named = [{"id": fork.preset_id, "ref": f"sb-{fork.preset_id}", "name": "Mine"}]

    error = await _refused(_delete(pg_pool, blobs, made))

    assert error.type == "preset_in_use"
    (used_by,) = error.details
    assert used_by == {"types": [], "spools": [], "slots": [], "forks": []} | {f"{use}s": named}
    assert _deleted(pg_pool, made)["deleted_at"] is None


async def test_a_deleted_fork_does_not_hold_its_base(pg_pool: PgPool, tmp_path: Path) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    base = await _make(pg_pool, blobs, {"name": "Base"})
    fork = await ForkWrites(pg_pool, blobs, OFF).fork(base, "Mine")
    await _delete(pg_pool, blobs, fork.preset_id, key="f")

    await _delete(pg_pool, blobs, base, key="b")

    assert _deleted(pg_pool, base)["deleted_at"] is not None


async def test_no_binding_names_a_deleted_preset(pg_pool: PgPool, tmp_path: Path) -> None:
    """The trigger of migration ``filament_preset_deletes``: the error a missing preset
    gives, which the type and spool routes answer 422."""
    blobs = LocalBlobStore(tmp_path / "blobs")
    made = await _make(pg_pool, blobs, {"name": "Gone"})
    await _delete(pg_pool, blobs, made)
    type_id = _type(pg_pool, "PLA-LATE")

    with pytest.raises(PresetUnknownError):
        _bind(pg_pool, type_id, f"sb-{made}")


# -- the presets' repository -----------------------------------------------------------


async def test_the_delete_commits_the_file_away_and_keeps_its_history(
    pg_pool: PgPool, tmp_path: Path, history: PresetHistory
) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    made = await _make(pg_pool, blobs, {"name": "Kept"})
    await commit_pending(history, pg_pool, blobs)
    path = preset_path(made)
    assert path in _git(history, "ls-files").split()

    done = await _delete(pg_pool, blobs, made, history=history)

    assert done.commit is not None
    assert _deleted(pg_pool, made)["delete_commit"] == done.commit
    assert path not in _git(history, "ls-files").split()
    assert not (history.root / path).exists()
    message = _git(history, "log", "-1", "--format=%B", done.commit)
    assert message.startswith(f"Delete sb-{made} ")
    assert f"{DELETED_TRAILER}: sb-{made}" in message
    # The version's commit is still in the file's history, and the file at it.
    assert len(history.log_for(path)) == 1
    assert b'"Kept"' in history.read_at(history.log_for(path)[0].commit, path)


async def test_a_delete_git_did_not_take_is_committed_by_the_sweep(
    pg_pool: PgPool, tmp_path: Path, history: PresetHistory
) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    made = await _make(pg_pool, blobs, {"name": "Later"})
    with pg_pool.connection() as conn:
        conn.execute(
            "INSERT INTO filament_preset_versions (preset_id, version, blob_key, sha256)"
            " SELECT id, 2, blob_key, sha256 FROM filament_presets WHERE id = %s",
            (made,),
        )
        conn.execute("UPDATE filament_presets SET version = 2 WHERE id = %s", (made,))

    done = await _delete(pg_pool, blobs, made, expected_version=2)
    assert done.commit is None

    await commit_all_pending(history, pg_pool, blobs)
    await commit_all_pending(history, pg_pool, blobs)

    sha = _deleted(pg_pool, made)["delete_commit"]
    assert sha is not None
    # Both versions were committed before the delete, which is the newest commit.
    assert _git(history, "rev-parse", "HEAD").strip() == sha
    with pg_pool.connection() as conn:
        rows = conn.execute(
            "SELECT commit FROM filament_preset_versions WHERE preset_id = %s", (made,)
        ).fetchall()
    assert len(rows) == 2 and all(row["commit"] is not None for row in rows)
    assert preset_path(made) not in _git(history, "ls-files").split()


# -- the Bambuddy copy -----------------------------------------------------------------


@respx.mock
@pytest.mark.parametrize(("answer", "outcome"), [(200, "deleted"), (404, "gone")])
async def test_the_bambuddy_copy_goes_with_the_preset(
    pg_pool: PgPool, tmp_path: Path, answer: int, outcome: str
) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    made = await _make(pg_pool, blobs, {"name": "Copied"}, source="bambuddy", bb_preset_id=11)
    removed = respx.delete(f"{API}/local-presets/11").mock(
        return_value=httpx.Response(answer, json={"success": True} if answer == 200 else {})
    )

    done = await _delete(pg_pool, blobs, made, settings=ON)

    assert removed.call_count == 1
    assert done.bambuddy == outcome
    row = _deleted(pg_pool, made)
    assert row["deleted_at"] is not None and row["bb_preset_id"] is None


@respx.mock
async def test_another_bambuddy_failure_leaves_the_preset(pg_pool: PgPool, tmp_path: Path) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    made = await _make(pg_pool, blobs, {"name": "Kept"}, source="bambuddy", bb_preset_id=11)
    respx.delete(f"{API}/local-presets/11").mock(
        return_value=httpx.Response(403, json={"detail": "Permission denied"})
    )

    error = await _refused(_delete(pg_pool, blobs, made, settings=ON))

    assert error.type == "bambuddy_failed"
    row = _deleted(pg_pool, made)
    assert (row["deleted_at"], row["bb_preset_id"]) == (None, 11)


async def test_with_no_bambuddy_the_copy_is_left_and_never_adopted_again(
    pg_pool: PgPool, tmp_path: Path
) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    made = await _make(pg_pool, blobs, {"name": "Inland Blue"}, source="bambuddy", bb_preset_id=11)
    done = await _delete(pg_pool, blobs, made)
    assert done.bambuddy == "left"
    assert _deleted(pg_pool, made)["bb_preset_id"] == 11
    held = MemoryPresets()
    await held.keep(_held(11, "Inland Blue", "2026-12-09T00:00:00"))
    type_id = _type(pg_pool, "PLA-BB")
    _bind(pg_pool, type_id, "11")

    assert await adopt_held(pg_pool, blobs, held) == 0
    assert await refresh_bambuddy(pg_pool, blobs, held) == 0

    with pg_pool.connection() as conn:
        bound = conn.execute(
            "SELECT slicer_filament FROM filament_spool_type_presets WHERE type_id = %s",
            (type_id,),
        ).fetchone()
        live = conn.execute(
            "SELECT count(*) AS n FROM filament_presets WHERE deleted_at IS NULL"
        ).fetchone()
    assert bound is not None and bound["slicer_filament"] == "11"
    assert live is not None and live["n"] == 0
    assert _versions(pg_pool, made) == [1]


@respx.mock
async def test_the_mirror_never_sends_a_deleted_preset(pg_pool: PgPool, tmp_path: Path) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    made = await _make(pg_pool, blobs, {"name": "Unsent"})
    await _delete(pg_pool, blobs, made)
    sent = respx.route(host="bambuddy.test")

    await mirror_pending(pg_pool, FilamentPresetStore(pg_pool, lambda: blobs), ON, None)

    assert sent.call_count == 0


@respx.mock
async def test_a_delete_waits_for_the_mirror_and_then_refuses(
    pg_pool: PgPool, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A mirror run that sends the preset meanwhile would make its copy again."""
    from scadbuddy.filament import preset_writes

    monkeypatch.setattr(preset_writes, "MIRROR_LOCK_WAIT", 0.2)
    blobs = LocalBlobStore(tmp_path / "blobs")
    made = await _make(pg_pool, blobs, {"name": "Busy"}, source="bambuddy", bb_preset_id=11)
    conninfo = pg_pool.conninfo
    held = await acquire_lock(conninfo() if callable(conninfo) else str(conninfo), LOCK)
    assert held is not None
    try:
        error = await _refused(_delete(pg_pool, blobs, made, settings=ON))
    finally:
        held.close()

    assert error.type == "mirror_busy"
    assert _deleted(pg_pool, made)["deleted_at"] is None


def test_the_delete_is_a_library_activity() -> None:
    def unused() -> Any:
        raise AssertionError("not read")

    assert DELETE_ACTIVITY == "filament_preset_delete"
    assert DELETE_ACTIVITY in preset_write_activities(unused, unused, unused, unused)


async def test_a_bad_input_is_refused_before_anything_is_read() -> None:
    def unused() -> Any:
        raise AssertionError("a refused input reads nothing")

    delete = preset_write_activities(unused, unused, unused, unused)[DELETE_ACTIVITY]
    for raw in ("x", {"preset_id": 1, "actor": "ann", "idempotency_key": "k"}):
        with pytest.raises(ApplicationError) as caught:
            await delete(raw)
        assert caught.value.type == "invalid_input"
