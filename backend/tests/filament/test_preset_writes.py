"""#7204 Task B1: copy and edit a ScadBuddy filament preset, as activities on the
``library`` worker. Each writes a new preset or a new version under the presets' lock,
once per idempotency key, and then sends it to Bambuddy (respx) after the commit."""

from __future__ import annotations

import json
import subprocess
import threading
import time
from pathlib import Path
from typing import Any
from unittest.mock import MagicMock

import httpx
import pytest
import respx
from pydantic import ValidationError
from temporalio import activity
from temporalio.converter import default as default_converter
from temporalio.exceptions import ApplicationError

from scadbuddy import main
from scadbuddy.core.gitrepo import GitError
from scadbuddy.filament import preset_history, preset_writes
from scadbuddy.filament.preset_history import (
    PRESET_VERSION_TRAILER,
    WRITE_COMMIT_TIMEOUT,
    PresetHistory,
    commit_pending,
    preset_path,
)
from scadbuddy.filament.preset_mirror import LOCK
from scadbuddy.filament.preset_writes import (
    COMMIT_READ_TIMEOUT,
    COPY_ACTIVITY,
    DELETE_ACTIVITY,
    EDIT_ACTIVITY,
    INVALID_INPUT,
    MAX_EDIT_KEYS,
    MIRROR_AGAIN_ACTIVITY,
    PRESET_WRITE_ACTIVITIES,
    RESTORE_ACTIVITY,
    WRITE_MIRROR_TIMEOUT,
    PresetCopyInput,
    PresetEditInput,
    PresetMirrorInput,
    PresetRestoreInput,
    PresetWritten,
    _edited,
    _parsed,
    copy_preset,
    edit_preset,
    preset_write_activities,
    restore_preset,
)
from scadbuddy.filament.rfid_push import acquire_lock
from scadbuddy.filament.sb_presets import (
    FilamentPresetStore,
    create_on,
    document_bytes,
    keep_document,
)
from scadbuddy.library.settings_store import StoredSettings
from scadbuddy.store.local import LocalBlobStore
from tests.conftest import PgPool
from tests.filament.test_sb_presets import _type

pytestmark = pytest.mark.requires_postgres

BASE = "https://bambuddy.test"
API = f"{BASE}/api/v1"
OFF = StoredSettings()
ON = StoredSettings(bambuddy_url=BASE, bambuddy_api_key="k")


class Writes:
    """The writes over one pool, blob store and settings, and the presets' repository
    when one is given."""

    def __init__(
        self,
        pool: PgPool,
        blobs: LocalBlobStore,
        settings: StoredSettings,
        history: PresetHistory | None = None,
    ) -> None:
        self.pool, self.blobs, self.settings, self.history = pool, blobs, settings, history

    async def copy(
        self, preset_id: int, name: str, key: str = "k1", message: str | None = None
    ) -> PresetWritten:
        body = PresetCopyInput(
            preset_id=preset_id, name=name, message=message, actor="ann", idempotency_key=key
        )
        return await copy_preset(self.pool, self.blobs, self.settings, body, self.history)

    async def edit(self, preset_id: int, key: str = "e1", **fields: Any) -> PresetWritten:
        body = PresetEditInput.model_validate(
            {"preset_id": preset_id, "actor": "ann", "idempotency_key": key} | fields
        )
        return await edit_preset(self.pool, self.blobs, self.settings, body, self.history)

    async def restore(self, preset_id: int, key: str = "r1", **fields: Any) -> PresetWritten:
        body = PresetRestoreInput.model_validate(
            {"preset_id": preset_id, "actor": "ann", "idempotency_key": key} | fields
        )
        return await restore_preset(self.pool, self.blobs, self.settings, body, self.history)


@pytest.fixture
def history(tmp_path: Path) -> PresetHistory:
    made = PresetHistory(tmp_path / "presets", timeout=10.0, coordinator=None)
    made.ensure_repo()
    return made


class _Broken(PresetHistory):
    """A repository whose every version commit fails, as a share gone read-only does."""

    def commit_versions(self, versions: Any, record: Any) -> int:
        raise GitError("the share is read-only")


class _Slow(PresetHistory):
    """A repository whose version commits wait until ``release`` is set, as one whose
    write lock a sweep's batch holds does; then it commits nothing."""

    def __init__(self, root: Path) -> None:
        super().__init__(root, timeout=10.0, coordinator=None)
        self.release = threading.Event()

    def commit_versions(self, versions: Any, record: Any) -> int:
        self.release.wait(10.0)
        return 0


class _Late(PresetHistory):
    """A repository whose version commits take ``delay`` seconds and then succeed."""

    def __init__(self, root: Path, delay: float) -> None:
        super().__init__(root, timeout=10.0, coordinator=None)
        self.delay = delay

    def commit_versions(self, versions: Any, record: Any) -> int:
        time.sleep(self.delay)
        return super().commit_versions(versions, record)


def _commit(pool: PgPool, preset_id: int, version: int) -> str | None:
    with pool.connection() as conn:
        row = conn.execute(
            "SELECT commit FROM filament_preset_versions WHERE preset_id = %s AND version = %s",
            (preset_id, version),
        ).fetchone()
    assert row is not None
    commit: str | None = row["commit"]
    return commit


async def _make(
    pool: PgPool, blobs: LocalBlobStore, doc: dict[str, Any], *, source: str = "manual", **cols: Any
) -> int:
    key, sha256 = await keep_document(blobs, document_bytes(doc))
    with pool.connection() as conn, conn.transaction():
        return create_on(
            conn,
            name=doc["name"],
            source=source,  # type: ignore[arg-type]
            key=key,
            sha256=sha256,
            doc=doc,
            made_by="t",
            **cols,
        )


def _row(pool: PgPool, preset_id: int) -> dict[str, Any]:
    with pool.connection() as conn:
        row = conn.execute(
            "SELECT name, source, version, blob_key, type_id, printer_model, nozzle_diameter,"
            " tdfp_id, bb_preset_id, mirrored_sha256, kind FROM filament_presets WHERE id = %s",
            (preset_id,),
        ).fetchone()
    assert row is not None
    return dict(row)


def _count(pool: PgPool) -> int:
    with pool.connection() as conn:
        row = conn.execute("SELECT count(*) AS n FROM filament_presets").fetchone()
    assert row is not None
    return int(row["n"])


async def _doc(pool: PgPool, blobs: LocalBlobStore, preset_id: int) -> dict[str, Any] | None:
    return await FilamentPresetStore(pool, lambda: blobs).read(_row(pool, preset_id)["blob_key"])


async def _refused(write: Any) -> ApplicationError:
    with pytest.raises(ApplicationError) as caught:
        await write
    assert caught.value.non_retryable is True
    return caught.value


async def test_a_copy_is_a_manual_preset_with_the_source_document_and_the_new_name(
    pg_pool: PgPool, tmp_path: Path
) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    type_id = _type(pg_pool, "PLA-COPY")
    doc = {"name": "Silk @H2C", "filament_type": ["PLA"], "nozzle_temperature": ["220"]}
    source = await _make(
        pg_pool,
        blobs,
        doc,
        source="3dfp",
        type_id=type_id,
        printer_model="H2C",
        nozzle_diameter="0.4",
        tdfp_id=30173,
        bb_preset_id=12,
    )

    made = await Writes(pg_pool, blobs, OFF).copy(source, "  My silk  ")

    assert (made.version, made.changed, made.mirror) == (1, True, "off")
    assert made.preset_id != source
    row = _row(pg_pool, made.preset_id)
    assert (row["name"], row["source"], row["version"]) == ("My silk", "manual", 1)
    assert (row["type_id"], row["printer_model"], row["nozzle_diameter"]) == (type_id, "H2C", "0.4")
    assert (row["tdfp_id"], row["bb_preset_id"], row["mirrored_sha256"]) == (None, None, None)
    assert await _doc(pg_pool, blobs, made.preset_id) == {**doc, "name": "My silk"}
    with pg_pool.connection() as conn:
        held = conn.execute(
            "SELECT holder_id FROM blob_refs WHERE key = %s AND holder_kind = 'filament_preset'",
            (row["blob_key"],),
        ).fetchall()
    assert [h["holder_id"] for h in held] == [f"{made.preset_id}:1"]


async def test_an_edit_sets_and_unsets_keys_as_a_new_version(
    pg_pool: PgPool, tmp_path: Path
) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    made = await _make(pg_pool, blobs, {"name": "Mine", "a": "1", "b": ["2"], "c": "3"})

    done = await Writes(pg_pool, blobs, OFF).edit(
        made, expected_version=1, set={"a": "10", "d": ["4", "5"]}, unset=["c"]
    )

    assert (done.preset_id, done.version, done.changed) == (made, 2, True)
    assert _row(pg_pool, made)["version"] == 2
    assert await _doc(pg_pool, blobs, made) == {
        "name": "Mine",
        "a": "10",
        "b": ["2"],
        "d": ["4", "5"],
    }


async def test_a_rename_alone_is_a_new_version(pg_pool: PgPool, tmp_path: Path) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    made = await _make(pg_pool, blobs, {"name": "Old", "a": "1"})

    done = await Writes(pg_pool, blobs, OFF).edit(made, expected_version=1, name="New")

    assert (done.version, done.changed) == (2, True)
    assert _row(pg_pool, made)["name"] == "New"
    assert await _doc(pg_pool, blobs, made) == {"name": "New", "a": "1"}


async def test_an_edit_that_changes_nothing_writes_no_version(
    pg_pool: PgPool, tmp_path: Path
) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    made = await _make(pg_pool, blobs, {"name": "Same", "a": "1"})

    done = await Writes(pg_pool, blobs, OFF).edit(made, expected_version=1, set={"a": "1"})

    assert (done.version, done.changed) == (1, False)
    assert _row(pg_pool, made)["version"] == 1


async def test_a_stale_edit_is_refused(pg_pool: PgPool, tmp_path: Path) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    made = await _make(pg_pool, blobs, {"name": "Shared", "a": "1"})
    writes = Writes(pg_pool, blobs, OFF)
    await writes.edit(made, "first", expected_version=1, set={"a": "2"})

    error = await _refused(writes.edit(made, "second", expected_version=1, set={"b": "3"}))

    assert error.type == "version_moved"
    assert error.details == (2,)
    assert await _doc(pg_pool, blobs, made) == {"name": "Shared", "a": "2"}


@pytest.mark.parametrize("source", ["3dfp", "bambuddy"])
async def test_only_a_manual_preset_is_edited(pg_pool: PgPool, tmp_path: Path, source: str) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    made = await _make(pg_pool, blobs, {"name": "Not mine"}, source=source)

    error = await _refused(Writes(pg_pool, blobs, OFF).edit(made, expected_version=1, name="X"))

    assert error.type == "not_manual"
    assert _row(pg_pool, made)["version"] == 1


async def test_a_missing_preset_is_refused(pg_pool: PgPool, tmp_path: Path) -> None:
    writes = Writes(pg_pool, LocalBlobStore(tmp_path / "blobs"), OFF)
    assert (await _refused(writes.copy(999_999, "X"))).type == "preset_not_found"
    error = await _refused(writes.edit(999_999, expected_version=1, name="X"))
    assert error.type == "preset_not_found"


async def test_a_lost_document_is_refused(pg_pool: PgPool, tmp_path: Path) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    made = await _make(pg_pool, blobs, {"name": "Lost"})
    with pg_pool.connection() as conn:
        conn.execute(
            "UPDATE filament_presets SET blob_key = 'attachment-' || repeat('0', 64) WHERE id = %s",
            (made,),
        )
    writes = Writes(pg_pool, blobs, OFF)
    assert (await _refused(writes.copy(made, "X"))).type == "document_missing"
    error = await _refused(writes.edit(made, expected_version=1, name="X"))
    assert error.type == "document_missing"


_MANY = {f"k{i}": "1" for i in range(MAX_EDIT_KEYS + 1)}


@pytest.mark.parametrize(
    "fields",
    [
        {"set": {"name": "X"}},
        {"set": {"_scadbuddy": "x"}},
        {"unset": ["_scadbuddy"]},
        {"set": {"printhost_apikey": "s"}},
        {"unset": ["my_token"]},
        {"set": {"bad key": "1"}},
        {"set": {"": "1"}},
        {"set": {"a": "1"}, "unset": ["a"]},
        {"set": _MANY},
        {},
        {"set": {"process_overrides": {"wall_loops": "3"}}},
        {"unset": ["process_overrides"]},
        {"set": {"process_overrides.": "1"}},
        {"set": {"process_overrides.a.b": "1"}},
        {"unset": ["process_overrides.a-b"]},
        {"set": {"process_overrides." + "k" * 111: "1"}},
    ],
    ids=[
        "name",
        "header",
        "unset header",
        "printhost_apikey",
        "my_token",
        "bad key",
        "empty",
        "both",
        "501",
        "empty edit",
        "bare process_overrides",
        "unset bare process_overrides",
        "empty sub-key",
        "dotted sub-key",
        "dashed sub-key",
        "111 sub-key (the whole key is past KEY's 128)",
    ],
)
def test_refused_keys(fields: dict[str, Any]) -> None:
    with pytest.raises(ValidationError):
        PresetEditInput.model_validate(
            {"preset_id": 1, "expected_version": 1, "actor": "ann", "idempotency_key": "k"} | fields
        )


def test_a_process_value_key_is_its_dotted_key_up_to_128_characters() -> None:
    key = "process_overrides." + "k" * 110
    edit = PresetEditInput.model_validate(
        {"preset_id": 1, "expected_version": 1, "actor": "ann", "idempotency_key": "k"}
        | {"set": {key: "1"}, "unset": ["process_overrides.bridge_flow"]}
    )
    assert len(key) == 128
    assert edit.set == {key: "1"}


async def test_an_edit_sets_and_unsets_a_process_value(pg_pool: PgPool, tmp_path: Path) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    made = await _make(pg_pool, blobs, {"name": "Mine", "a": "1"})
    writes = Writes(pg_pool, blobs, OFF)

    await writes.edit(
        made,
        "e1",
        expected_version=1,
        set={"process_overrides.outer_wall_speed": "150", "process_overrides.wall_loops": ["3"]},
    )
    assert await _doc(pg_pool, blobs, made) == {
        "name": "Mine",
        "a": "1",
        "process_overrides": {"outer_wall_speed": "150", "wall_loops": ["3"]},
    }
    await writes.edit(made, "e2", expected_version=2, unset=["process_overrides.wall_loops"])
    assert await _doc(pg_pool, blobs, made) == {
        "name": "Mine",
        "a": "1",
        "process_overrides": {"outer_wall_speed": "150"},
    }

    done = await writes.edit(
        made, "e3", expected_version=3, unset=["process_overrides.outer_wall_speed"]
    )

    assert (done.version, done.changed) == (4, True)
    assert await _doc(pg_pool, blobs, made) == {"name": "Mine", "a": "1"}


@pytest.mark.parametrize(
    "fields",
    [{"set": {"process_overrides.wall_loops": "3"}}, {"unset": ["process_overrides.wall_loops"]}],
    ids=["set", "unset"],
)
async def test_a_process_preset_refuses_process_values(
    pg_pool: PgPool, tmp_path: Path, fields: dict[str, Any]
) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    made = await _make(pg_pool, blobs, {"name": "Draft", "wall_loops": "2"}, kind="process")
    before = blobs.keys()

    error = await _refused(Writes(pg_pool, blobs, OFF).edit(made, expected_version=1, **fields))

    assert error.type == INVALID_INPUT
    assert "process preset" in str(error)
    assert _row(pg_pool, made)["version"] == 1
    assert blobs.keys() == before


def test_a_copy_name_is_one_to_two_hundred_characters() -> None:
    for name in ("", "   ", "x" * 201):
        with pytest.raises(ValidationError):
            PresetCopyInput(preset_id=1, name=name, actor="ann", idempotency_key="k")


async def test_a_repeated_copy_key_makes_one_preset(pg_pool: PgPool, tmp_path: Path) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    source = await _make(pg_pool, blobs, {"name": "Once"})
    writes = Writes(pg_pool, blobs, OFF)
    before = _count(pg_pool)

    first = await writes.copy(source, "Copy", "same")
    again = await writes.copy(source, "Copy", "same")

    assert again.preset_id == first.preset_id
    assert _count(pg_pool) == before + 1


def _preset_json(preset_id: int, name: str) -> dict[str, Any]:
    return {"id": preset_id, "name": name, "preset_type": "filament", "source": "local"}


@respx.mock
async def test_a_copy_and_an_edit_are_sent_to_bambuddy_after_the_commit(
    pg_pool: PgPool, tmp_path: Path
) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    source = await _make(pg_pool, blobs, {"name": "Base", "a": "1"}, source="3dfp")
    respx.get(f"{API}/local-presets/").mock(
        return_value=httpx.Response(200, json={"filament": [], "printer": [], "process": []})
    )
    create = respx.post(f"{API}/local-presets/").mock(
        return_value=httpx.Response(200, json=_preset_json(41, "Sent"))
    )
    put = respx.put(f"{API}/local-presets/41").mock(
        return_value=httpx.Response(200, json=_preset_json(41, "Sent"))
    )
    writes = Writes(pg_pool, blobs, ON)

    made = await writes.copy(source, "Sent")

    assert made.mirror == "sent"
    assert json.loads(create.calls[0].request.content)["setting"] == {"name": "Sent", "a": "1"}
    assert _row(pg_pool, made.preset_id)["bb_preset_id"] == 41

    edited = await writes.edit(made.preset_id, expected_version=1, set={"a": "2"})

    assert edited.mirror == "sent"
    assert put.called
    assert _row(pg_pool, source)["bb_preset_id"] is None


@respx.mock
async def test_a_failed_send_never_fails_the_edit(pg_pool: PgPool, tmp_path: Path) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    made = await _make(pg_pool, blobs, {"name": "Down", "a": "1"})
    respx.get(f"{API}/local-presets/").mock(return_value=httpx.Response(500))
    respx.post(f"{API}/local-presets/").mock(return_value=httpx.Response(500))

    done = await Writes(pg_pool, blobs, ON).edit(made, expected_version=1, set={"a": "2"})

    assert (done.version, done.changed, done.mirror) == (2, True, "failed")


@pytest.mark.requires_git
async def test_an_edit_answers_its_commit(
    pg_pool: PgPool, tmp_path: Path, history: PresetHistory
) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    made = await _make(pg_pool, blobs, {"name": "Tracked", "a": "1"})

    done = await Writes(pg_pool, blobs, OFF, history).edit(made, expected_version=1, set={"a": "2"})

    assert (done.version, done.changed) == (2, True)
    assert done.commit is not None
    assert done.commit == _commit(pg_pool, made, 2)
    assert json.loads(history.read_at(done.commit, preset_path(made))) == {
        "name": "Tracked",
        "a": "2",
    }
    [edit, create] = history.log_for(preset_path(made))
    assert edit.subject == f'Edit sb-{made} "Tracked"'
    assert create.commit == _commit(pg_pool, made, 1)


@pytest.mark.requires_git
async def test_a_copy_commits_version_1(
    pg_pool: PgPool, tmp_path: Path, history: PresetHistory
) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    source = await _make(pg_pool, blobs, {"name": "Base", "a": "1"}, source="3dfp")

    made = await Writes(pg_pool, blobs, OFF, history).copy(source, "Mine")

    assert made.commit is not None
    assert made.commit == _commit(pg_pool, made.preset_id, 1)
    [commit] = history.log_for(preset_path(made.preset_id))
    assert commit.commit == made.commit
    assert commit.subject == f'Create sb-{made.preset_id} "Mine"'
    assert commit.trailers[PRESET_VERSION_TRAILER] == "1"
    assert json.loads(history.read_at(made.commit, preset_path(made.preset_id))) == {
        "name": "Mine",
        "a": "1",
    }


@pytest.mark.requires_git
async def test_an_edit_succeeds_when_git_fails(pg_pool: PgPool, tmp_path: Path) -> None:
    """Git is written after the transaction: its failure is logged, the write stands, and
    a later `commit_pending` gives the version its commit."""
    blobs = LocalBlobStore(tmp_path / "blobs")
    root = tmp_path / "presets"
    broken = _Broken(root, timeout=10.0, coordinator=None)
    broken.ensure_repo()
    made = await _make(pg_pool, blobs, {"name": "Offline", "a": "1"})

    done = await Writes(pg_pool, blobs, OFF, broken).edit(made, expected_version=1, set={"a": "2"})

    assert (done.version, done.changed, done.commit) == (2, True, None)
    assert _commit(pg_pool, made, 2) is None
    healthy = PresetHistory(root, timeout=10.0, coordinator=None)
    assert await commit_pending(healthy, pg_pool, blobs) == 2
    assert _commit(pg_pool, made, 2) is not None


@pytest.mark.requires_git
async def test_an_edit_answers_within_the_git_bound_when_git_is_slow(
    pg_pool: PgPool, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The git step is bounded (`WRITE_COMMIT_TIMEOUT`): a commit that waits past it leaves
    the version to the sweep, and the write answers ``changed`` with no commit."""
    monkeypatch.setattr(preset_history, "WRITE_COMMIT_TIMEOUT", 0.2)
    blobs = LocalBlobStore(tmp_path / "blobs")
    slow = _Slow(tmp_path / "presets")
    slow.ensure_repo()
    made = await _make(pg_pool, blobs, {"name": "Slow", "a": "1"})

    try:
        done = await Writes(pg_pool, blobs, OFF, slow).edit(
            made, expected_version=1, set={"a": "2"}
        )
    finally:
        slow.release.set()

    assert (done.version, done.changed, done.commit) == (2, True, None)


def test_the_git_bound_and_the_mirror_bound_fit_the_go_activity() -> None:
    """Go's copy, edit and restore activities run for `writeMirrorBound` plus `activityMargin`
    (`tools/go/core/internal/filamentpresets/writes.go`), 30 s each: the git step and the
    mirror must both fit in it, with room left for the write itself."""
    assert WRITE_COMMIT_TIMEOUT + COMMIT_READ_TIMEOUT + WRITE_MIRROR_TIMEOUT < 30.0 + 30.0


@pytest.mark.requires_git
async def test_an_edit_answers_no_commit_when_the_read_back_fails(
    pg_pool: PgPool, tmp_path: Path, history: PresetHistory, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The commit's read after the transaction never fails a write that committed."""

    def gone(*args: Any) -> str | None:
        raise OSError("the database is gone")

    monkeypatch.setattr(preset_writes, "_commit_of", gone)
    blobs = LocalBlobStore(tmp_path / "blobs")
    made = await _make(pg_pool, blobs, {"name": "Unread", "a": "1"})

    done = await Writes(pg_pool, blobs, OFF, history).edit(made, expected_version=1, set={"a": "2"})

    assert (done.version, done.changed, done.commit) == (2, True, None)
    assert _commit(pg_pool, made, 2) is not None


@pytest.mark.requires_git
async def test_an_edit_that_changes_nothing_answers_the_current_commit(
    pg_pool: PgPool, tmp_path: Path, history: PresetHistory
) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    made = await _make(pg_pool, blobs, {"name": "Same", "a": "1"})

    done = await Writes(pg_pool, blobs, OFF, history).edit(made, expected_version=1, set={"a": "1"})

    assert (done.version, done.changed) == (1, False)
    assert done.commit is not None
    assert done.commit == _commit(pg_pool, made, 1)


def test_the_library_worker_serves_the_preset_activities(monkeypatch: pytest.MonkeyPatch) -> None:
    made: list[dict[str, Any]] = []

    def kept(*args: Any) -> dict[str, Any]:
        made.append(preset_write_activities(*args))
        return made[-1]

    monkeypatch.setattr(main, "preset_write_activities", kept)

    served = main._library_activities(MagicMock(), MagicMock(), MagicMock(), [])

    assert list(made[0]) == list(PRESET_WRITE_ACTIVITIES)
    assert list(PRESET_WRITE_ACTIVITIES) == [
        COPY_ACTIVITY,
        EDIT_ACTIVITY,
        MIRROR_AGAIN_ACTIVITY,
        RESTORE_ACTIVITY,
        DELETE_ACTIVITY,
    ]
    assert all(fn in served for fn in made[0].values())


def _unused() -> Any:
    raise AssertionError("a refused input reads nothing")


_ACTIVITIES = preset_write_activities(_unused, _unused, _unused, _unused)
_EDIT = {"preset_id": 1, "expected_version": 1, "actor": "ann", "idempotency_key": "k"}
_RESTORE = {
    "preset_id": 1,
    "version": 1,
    "expected_version": 2,
    "actor": "ann",
    "idempotency_key": "k",
}


@pytest.mark.parametrize(
    ("fields", "key"),
    [
        ({"set": {"printhost_apikey": "s"}}, "printhost_apikey"),
        ({"set": {"a": "1"}, "unset": ["a"]}, "a"),
        # Refused before the type check, so the value is never in a failure.
        ({"set": {"printhost_apikey": 12345}}, "printhost_apikey"),
        ({"unset": ["my_token", 7]}, "my_token"),
        ({"set": {"process_overrides.printhost_user": "u"}}, "process_overrides.printhost_user"),
        ({"set": {"process_overrides.post_process": "x"}}, "process_overrides.post_process"),
        ({"unset": ["process_overrides.print_host"]}, "process_overrides.print_host"),
    ],
    ids=[
        "credential",
        "both",
        "credential not a string",
        "unset not all strings",
        "credential process value",
        "host-side process value",
        "unset host-side process value",
    ],
)
async def test_an_edit_activity_refuses_a_refused_key_once(
    fields: dict[str, Any], key: str
) -> None:
    error = await _refused(_ACTIVITIES[EDIT_ACTIVITY](_EDIT | fields))
    assert error.type == "key_refused"
    assert error.details == (key,)


async def test_a_long_refused_key_is_cut_in_the_message_and_details() -> None:
    long_key = "x" * 70 + "_token"
    error = await _refused(_ACTIVITIES[EDIT_ACTIVITY](_EDIT | {"unset": [long_key]}))
    assert error.type == "key_refused"
    assert error.details == ("x" * 64 + "\u2026",)
    assert long_key not in str(error)


@pytest.mark.parametrize(
    ("name", "raw", "loc"),
    [
        (
            COPY_ACTIVITY,
            {"preset_id": "x", "name": "A", "actor": "ann", "idempotency_key": "k"},
            ["preset_id"],
        ),
        (EDIT_ACTIVITY, _EDIT | {"expected_version": 0, "name": "A"}, ["expected_version"]),
        (MIRROR_AGAIN_ACTIVITY, {"preset_id": "x"}, ["preset_id"]),
        (RESTORE_ACTIVITY, _RESTORE | {"version": 0}, ["version"]),
        (RESTORE_ACTIVITY, _RESTORE | {"message": ""}, ["message"]),
        (EDIT_ACTIVITY, _EDIT | {"name": "A", "message": "x" * 2001}, ["message"]),
    ],
    ids=["copy", "edit", "mirror again", "restore", "empty message", "long message"],
)
async def test_an_activity_refuses_a_bad_input_once(
    name: str, raw: dict[str, Any], loc: list[str]
) -> None:
    error = await _refused(_ACTIVITIES[name](raw))
    assert error.type == "invalid_input"
    assert [e["loc"] for e in error.details[0]] == [loc]


#: A value that must never be in an activity failure.
SENTINEL = "sentinel-s3cret-value"


@pytest.mark.parametrize(
    ("name", "raw"),
    [
        (
            COPY_ACTIVITY,
            {"preset_id": SENTINEL, "name": "A", "actor": "ann", "idempotency_key": "k"},
        ),
        (EDIT_ACTIVITY, _EDIT | {"set": {"a": {"nested": SENTINEL}}}),
        (EDIT_ACTIVITY, _EDIT | {"name": SENTINEL * 20}),
        (RESTORE_ACTIVITY, _RESTORE | {"message": SENTINEL * 20}),
    ],
    ids=["copy id", "edit set value", "edit name", "restore message"],
)
async def test_a_refused_input_never_echoes_its_values(name: str, raw: dict[str, Any]) -> None:
    error = await _refused(_ACTIVITIES[name](raw))
    assert error.type == "invalid_input"
    assert SENTINEL not in error.message
    assert SENTINEL not in json.dumps(error.details)


async def test_a_replay_gets_the_first_answer_after_the_document_is_lost(
    pg_pool: PgPool, tmp_path: Path
) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    made = await _make(pg_pool, blobs, {"name": "Gone", "a": "1"})
    writes = Writes(pg_pool, blobs, OFF)
    copied = await writes.copy(made, "Copy", "c1")
    edited = await writes.edit(made, "e1", expected_version=1, set={"a": "2"})
    with pg_pool.connection() as conn:
        conn.execute(
            "UPDATE filament_presets SET blob_key = 'attachment-' || repeat('0', 64) WHERE id = %s",
            (made,),
        )

    assert await writes.copy(made, "Copy", "c1") == copied
    assert await writes.edit(made, "e1", expected_version=1, set={"a": "2"}) == edited


async def test_a_future_version_is_refused_before_a_document_is_kept(
    pg_pool: PgPool, tmp_path: Path
) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    made = await _make(pg_pool, blobs, {"name": "Guess", "a": "1"})
    before = blobs.keys()

    error = await _refused(
        Writes(pg_pool, blobs, OFF).edit(made, expected_version=2, set={"a": "2"})
    )

    assert (error.type, error.details) == ("version_moved", (1,))
    assert blobs.keys() == before


async def test_the_send_again_activity_sends_the_preset(pg_pool: PgPool, tmp_path: Path) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    made = await _make(pg_pool, blobs, {"name": "Again"})
    activities = preset_write_activities(lambda: pg_pool, lambda: blobs, lambda: OFF, lambda: None)

    error = await _refused(activities[MIRROR_AGAIN_ACTIVITY]({"preset_id": made}))

    assert error.type == "not_configured"


@respx.mock
async def test_an_edit_with_an_old_error_while_another_mirror_runs_is_pending(
    pg_pool: PgPool, tmp_path: Path
) -> None:
    """An error from before the edit's send is no failure of it: the lock is held, so the
    send never ran and the edit is pending."""
    blobs = LocalBlobStore(tmp_path / "blobs")
    made = await _make(pg_pool, blobs, {"name": "Waits", "a": "1"})
    with pg_pool.connection() as conn:
        conn.execute(
            "UPDATE filament_presets SET mirror_error = 'Bambuddy: down',"
            " mirror_error_at = now() - interval '1 day' WHERE id = %s",
            (made,),
        )
    conninfo = pg_pool.conninfo
    held = await acquire_lock(conninfo() if callable(conninfo) else str(conninfo), LOCK)
    assert held is not None
    try:
        done = await Writes(pg_pool, blobs, ON).edit(made, expected_version=1, set={"a": "2"})
    finally:
        held.close()

    assert (done.version, done.changed, done.mirror) == (2, True, "pending")


async def test_an_edit_whose_first_run_commits_meanwhile_gets_its_reply(
    pg_pool: PgPool, tmp_path: Path
) -> None:
    """The retry read no stored reply, then the first run committed before its version
    check: the check sees the first run's version, and the retry answers the first reply."""
    blobs = LocalBlobStore(tmp_path / "blobs")
    made = await _make(pg_pool, blobs, {"name": "Twice", "a": "1"})
    body = PresetEditInput(
        preset_id=made, expected_version=1, set={"a": "2"}, actor="ann", idempotency_key="e1"
    )
    first = await edit_preset(pg_pool, blobs, OFF, body)

    again = await _edited(pg_pool, blobs, FilamentPresetStore(pg_pool, lambda: blobs), body)

    assert again == {"preset_id": made, "version": first.version, "changed": True}
    assert _row(pg_pool, made)["version"] == 2


@pytest.mark.parametrize("name", PRESET_WRITE_ACTIVITIES)
async def test_an_activity_refuses_a_payload_that_is_no_object(name: str) -> None:
    """Decoded by Temporal's converter with the activity's own type hints, so a list
    reaches the body and is refused once, never a decode failure that Temporal retries."""
    fn = _ACTIVITIES[name]
    defn = activity._Definition.must_from_callable(fn)
    converter = default_converter().payload_converter
    (raw,) = converter.from_payloads(converter.to_payloads([[1, 2]]), defn.arg_types)

    error = await _refused(fn(raw))

    assert error.type == "invalid_input"


@pytest.mark.parametrize(
    ("name", "model", "valid"),
    [
        (
            COPY_ACTIVITY,
            PresetCopyInput,
            {"preset_id": 3, "name": " Copy ", "actor": "ann", "idempotency_key": "k"},
        ),
        (
            EDIT_ACTIVITY,
            PresetEditInput,
            _EDIT | {"set": {"a": "1", "b": ["2", "3"]}, "unset": ["c"], "name": "New"},
        ),
        (MIRROR_AGAIN_ACTIVITY, PresetMirrorInput, {"preset_id": 3}),
        (RESTORE_ACTIVITY, PresetRestoreInput, _RESTORE | {"message": "Back\n\nWhy"}),
    ],
    ids=["copy", "edit", "mirror again", "restore"],
)
def test_a_valid_object_decodes_and_reaches_the_body_as_the_model(
    name: str, model: type[Any], valid: dict[str, Any]
) -> None:
    """The same decode as the list test, with a valid object: the activity's own type
    hints keep it a dict, and `_parsed` makes the model."""
    defn = activity._Definition.must_from_callable(_ACTIVITIES[name])
    converter = default_converter().payload_converter
    (raw,) = converter.from_payloads(converter.to_payloads([valid]), defn.arg_types)

    parsed = _parsed(model, raw)

    assert isinstance(parsed, model)
    assert parsed.preset_id == valid["preset_id"]
    assert parsed == model.model_validate(valid)
    if "name" in valid:
        assert parsed.name == valid["name"].strip()


async def test_a_new_body_under_an_old_key_is_refused_after_the_first_edit_committed(
    pg_pool: PgPool, tmp_path: Path
) -> None:
    """The M1 path: the retry's version check fails (`version_moved`), the stored reply
    is read once more, and its body differs from the first, so the key is refused."""
    blobs = LocalBlobStore(tmp_path / "blobs")
    made = await _make(pg_pool, blobs, {"name": "Reused", "a": "1"})
    first = PresetEditInput(
        preset_id=made, expected_version=1, set={"a": "2"}, actor="ann", idempotency_key="e1"
    )
    await edit_preset(pg_pool, blobs, OFF, first)
    other = first.model_copy(update={"set": {"a": "3"}})

    error = await _refused(
        _edited(pg_pool, blobs, FilamentPresetStore(pg_pool, lambda: blobs), other)
    )

    assert error.type == "idempotency_key_reused"
    assert _row(pg_pool, made)["version"] == 2


def _version(pool: PgPool, preset_id: int, version: int) -> dict[str, Any] | None:
    with pool.connection() as conn:
        row = conn.execute(
            "SELECT blob_key, sha256, message FROM filament_preset_versions"
            " WHERE preset_id = %s AND version = %s",
            (preset_id, version),
        ).fetchone()
    return None if row is None else dict(row)


def _body_of(history: PresetHistory, commit: str) -> str:
    return subprocess.run(
        ["git", "-C", str(history.root), "log", "-1", "--format=%b", commit],
        check=True,
        capture_output=True,
        text=True,
    ).stdout


@pytest.mark.requires_git
async def test_an_edit_keeps_its_message_as_the_commit_subject(
    pg_pool: PgPool, tmp_path: Path, history: PresetHistory
) -> None:
    """The first line of the writer's message is the commit's subject, the rest its body;
    the version row keeps the whole message."""
    blobs = LocalBlobStore(tmp_path / "blobs")
    made = await _make(pg_pool, blobs, {"name": "Noted", "a": "1"})
    message = "Hotter for the silk spool\n\nIt strung at 220."

    done = await Writes(pg_pool, blobs, OFF, history).edit(
        made, expected_version=1, set={"a": "2"}, message=message
    )

    assert done.commit is not None
    version = _version(pg_pool, made, 2)
    assert version is not None
    assert version["message"] == message
    [edit, _] = history.log_for(preset_path(made))
    assert (edit.commit, edit.subject) == (done.commit, "Hotter for the silk spool")
    assert "It strung at 220." in _body_of(history, done.commit)


@pytest.mark.requires_git
async def test_a_copy_keeps_its_message_as_the_commit_subject(
    pg_pool: PgPool, tmp_path: Path, history: PresetHistory
) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    source = await _make(pg_pool, blobs, {"name": "Base", "a": "1"}, source="3dfp")

    made = await Writes(pg_pool, blobs, OFF, history).copy(
        source, "Mine", message="Start from the 3DFP profile"
    )

    [commit] = history.log_for(preset_path(made.preset_id))
    assert commit.subject == "Start from the 3DFP profile"


@pytest.mark.parametrize(
    "message",
    ["", "x" * 201, "x" * 201 + "\nbody", "x" * 2001, "  \nbody", "a\x00b", "subject\nb\x00dy"],
    ids=[
        "empty",
        "long subject",
        "long subject and a body",
        "too long",
        "blank subject",
        "NUL in the subject",
        "NUL in the body",
    ],
)
def test_a_message_outside_the_rules_is_invalid_input(message: str) -> None:
    writes: list[tuple[type[Any], dict[str, Any]]] = [
        (PresetCopyInput, {"name": "A"}),
        (PresetEditInput, {"expected_version": 1, "name": "A"}),
        (PresetRestoreInput, {"version": 1, "expected_version": 2}),
    ]
    for model, fields in writes:
        raw = {"preset_id": 1, "actor": "ann", "idempotency_key": "k", "message": message}
        with pytest.raises(ApplicationError) as caught:
            _parsed(model, raw | fields)
        assert caught.value.type == "invalid_input"
        assert message not in str(caught.value) or not message
    assert _parsed(PresetEditInput, _EDIT | {"name": "A", "message": "x" * 200 + "\nbody"})


@pytest.mark.parametrize(
    ("model", "fields"),
    [
        (PresetCopyInput, {"name": "a\x00b"}),
        (PresetEditInput, {"expected_version": 1, "name": "a\x00b"}),
        (PresetEditInput, {"expected_version": 1, "set": {"a": "1\x00"}}),
        (PresetEditInput, {"expected_version": 1, "set": {"a": ["1", "\x002"]}}),
    ],
    ids=["copy name", "edit name", "set value", "set list item"],
)
def test_a_nul_in_a_name_or_a_set_value_is_invalid_input(
    model: type[Any], fields: dict[str, Any]
) -> None:
    # #9997: Postgres text cannot hold a NUL, so the write would answer 500 at its insert.
    raw = {"preset_id": 1, "actor": "ann", "idempotency_key": "k"} | fields
    with pytest.raises(ApplicationError) as caught:
        _parsed(model, raw)
    assert caught.value.type == "invalid_input"
    assert "\x00" not in str(caught.value)


@pytest.mark.requires_git
@respx.mock
async def test_a_restore_makes_a_new_version_with_the_old_document(
    pg_pool: PgPool, tmp_path: Path, history: PresetHistory
) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    first = {"name": "Before", "a": "1"}
    made = await _make(pg_pool, blobs, first)
    await Writes(pg_pool, blobs, OFF, history).edit(
        made, "e1", expected_version=1, name="After", set={"a": "2"}
    )
    respx.get(f"{API}/local-presets/").mock(
        return_value=httpx.Response(200, json={"filament": [], "printer": [], "process": []})
    )
    create = respx.post(f"{API}/local-presets/").mock(
        return_value=httpx.Response(200, json=_preset_json(42, "Before"))
    )

    done = await Writes(pg_pool, blobs, ON, history).restore(made, version=1, expected_version=2)

    assert (done.preset_id, done.version, done.changed, done.mirror) == (made, 3, True, "sent")
    assert json.loads(create.calls[0].request.content)["setting"] == first
    row = _row(pg_pool, made)
    assert (row["name"], row["version"]) == ("Before", 3)
    assert await _doc(pg_pool, blobs, made) == first
    old, new = _version(pg_pool, made, 1), _version(pg_pool, made, 3)
    assert old is not None and new is not None
    assert (new["blob_key"], new["sha256"]) == (old["blob_key"], old["sha256"])
    assert new["message"] == f"Restore sb-{made} to version 1"
    with pg_pool.connection() as conn:
        held = conn.execute(
            "SELECT holder_id FROM blob_refs WHERE key = %s AND holder_kind = 'filament_preset'"
            " ORDER BY holder_id",
            (new["blob_key"],),
        ).fetchall()
    assert [h["holder_id"] for h in held] == [f"{made}:1", f"{made}:3"]
    assert done.commit is not None
    assert done.commit == _commit(pg_pool, made, 3)
    [restore, *_] = history.log_for(preset_path(made))
    assert restore.subject == f"Restore sb-{made} to version 1"
    assert json.loads(history.read_at(done.commit, preset_path(made))) == first


async def test_a_restore_keeps_the_writers_message(pg_pool: PgPool, tmp_path: Path) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    made = await _make(pg_pool, blobs, {"name": "Mine", "a": "1"})
    writes = Writes(pg_pool, blobs, OFF)
    await writes.edit(made, expected_version=1, set={"a": "2"})

    await writes.restore(made, version=1, expected_version=2, message="The old temps were right")

    version = _version(pg_pool, made, 3)
    assert version is not None
    assert version["message"] == "The old temps were right"


@pytest.mark.requires_git
async def test_a_restore_of_the_current_document_changes_nothing(
    pg_pool: PgPool, tmp_path: Path, history: PresetHistory
) -> None:
    """Version 3 holds version 1's document again: a restore of version 1 at version 3
    writes no version and no commit."""
    blobs = LocalBlobStore(tmp_path / "blobs")
    made = await _make(pg_pool, blobs, {"name": "Same", "a": "1"})
    writes = Writes(pg_pool, blobs, OFF, history)
    await writes.edit(made, "e1", expected_version=1, set={"a": "2"})
    await writes.edit(made, "e2", expected_version=2, set={"a": "1"})
    commits = history.commit_count()

    done = await writes.restore(made, version=1, expected_version=3)

    assert (done.version, done.changed) == (3, False)
    assert done.commit == _commit(pg_pool, made, 3)
    assert _row(pg_pool, made)["version"] == 3
    assert _version(pg_pool, made, 4) is None
    assert history.commit_count() == commits


async def test_a_restore_of_a_missing_version_is_version_not_found(
    pg_pool: PgPool, tmp_path: Path
) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    made = await _make(pg_pool, blobs, {"name": "Short", "a": "1"})

    error = await _refused(Writes(pg_pool, blobs, OFF).restore(made, version=5, expected_version=1))

    assert error.type == "version_not_found"
    assert _row(pg_pool, made)["version"] == 1


async def test_a_restore_at_an_old_expected_version_is_version_moved(
    pg_pool: PgPool, tmp_path: Path
) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    made = await _make(pg_pool, blobs, {"name": "Moved", "a": "1"})
    writes = Writes(pg_pool, blobs, OFF)
    await writes.edit(made, "e1", expected_version=1, set={"a": "2"})
    await writes.edit(made, "e2", expected_version=2, set={"a": "3"})

    error = await _refused(writes.restore(made, version=1, expected_version=2))

    assert (error.type, error.details) == ("version_moved", (3,))
    assert _row(pg_pool, made)["version"] == 3


@pytest.mark.parametrize("source", ["3dfp", "bambuddy"])
async def test_a_restore_of_a_3dfp_preset_is_not_manual(
    pg_pool: PgPool, tmp_path: Path, source: str
) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    made = await _make(pg_pool, blobs, {"name": "Fetched"}, source=source)

    error = await _refused(Writes(pg_pool, blobs, OFF).restore(made, version=1, expected_version=1))

    assert error.type == "not_manual"


async def test_a_restore_of_a_missing_preset_is_preset_not_found(
    pg_pool: PgPool, tmp_path: Path
) -> None:
    writes = Writes(pg_pool, LocalBlobStore(tmp_path / "blobs"), OFF)
    error = await _refused(writes.restore(999_999, version=1, expected_version=1))
    assert error.type == "preset_not_found"


async def test_a_restore_repeated_with_its_key_answers_the_stored_reply(
    pg_pool: PgPool, tmp_path: Path
) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    made = await _make(pg_pool, blobs, {"name": "Again", "a": "1"})
    writes = Writes(pg_pool, blobs, OFF)
    await writes.edit(made, expected_version=1, set={"a": "2"})

    first = await writes.restore(made, "r1", version=1, expected_version=2)
    again = await writes.restore(made, "r1", version=1, expected_version=2)

    assert first == again
    assert (again.version, again.changed) == (3, True)
    assert _row(pg_pool, made)["version"] == 3
    error = await _refused(writes.restore(made, "r1", version=2, expected_version=3))
    assert error.type == "idempotency_key_reused"


async def test_a_restore_activity_restores(pg_pool: PgPool, tmp_path: Path) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    made = await _make(pg_pool, blobs, {"name": "Run", "a": "1"})
    await Writes(pg_pool, blobs, OFF).edit(made, expected_version=1, set={"a": "2"})
    activities = preset_write_activities(lambda: pg_pool, lambda: blobs, lambda: OFF, lambda: None)

    done = await activities[RESTORE_ACTIVITY](
        {
            "preset_id": made,
            "version": 1,
            "expected_version": 2,
            "actor": "ann",
            "idempotency_key": "r1",
        }
    )

    assert (done.version, done.changed) == (3, True)
    assert await _doc(pg_pool, blobs, made) == {"name": "Run", "a": "1"}


async def test_a_restore_of_the_current_document_of_an_in_sync_preset_sends_nothing(
    pg_pool: PgPool, tmp_path: Path
) -> None:
    """With the mirror on, a restore that writes no version leaves an in-sync preset as
    Bambuddy holds it: nothing is sent, and the reply's mirror is ``sent``."""
    blobs = LocalBlobStore(tmp_path / "blobs")
    source = await _make(pg_pool, blobs, {"name": "Base", "a": "1"}, source="3dfp")
    with respx.mock(assert_all_called=False) as bambuddy:
        bambuddy.get(f"{API}/local-presets/").mock(
            return_value=httpx.Response(200, json={"filament": [], "printer": [], "process": []})
        )
        bambuddy.post(f"{API}/local-presets/").mock(
            return_value=httpx.Response(200, json=_preset_json(41, "Mine"))
        )
        bambuddy.put(f"{API}/local-presets/41").mock(
            return_value=httpx.Response(200, json=_preset_json(41, "Mine"))
        )
        writes = Writes(pg_pool, blobs, ON)
        made = await writes.copy(source, "Mine")
        await writes.edit(made.preset_id, "e1", expected_version=1, set={"a": "2"})
        synced = await writes.edit(made.preset_id, "e2", expected_version=2, set={"a": "1"})
        assert synced.mirror == "sent"
        sent = len(bambuddy.calls)

        done = await writes.restore(made.preset_id, version=1, expected_version=3)

        assert (done.version, done.changed, done.mirror) == (3, False, "sent")
        assert len(bambuddy.calls) == sent


@pytest.mark.requires_git
async def test_a_git_step_that_takes_most_of_the_bound_still_answers_its_commit(
    pg_pool: PgPool, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The commit's read has its own bound (`COMMIT_READ_TIMEOUT`): a git step that takes
    most of `WRITE_COMMIT_TIMEOUT` and succeeds leaves the read its time, and the reply
    carries the sha."""
    monkeypatch.setattr(preset_history, "WRITE_COMMIT_TIMEOUT", 0.5)
    real = preset_writes._commit_of

    def slow_read(*args: Any) -> str | None:
        time.sleep(0.3)
        return real(*args)

    monkeypatch.setattr(preset_writes, "_commit_of", slow_read)
    blobs = LocalBlobStore(tmp_path / "blobs")
    late = _Late(tmp_path / "presets", 0.4)
    late.ensure_repo()
    made = await _make(pg_pool, blobs, {"name": "Late", "a": "1"})

    done = await Writes(pg_pool, blobs, OFF, late).edit(made, expected_version=1, set={"a": "2"})

    assert done.commit is not None
    assert done.commit == _commit(pg_pool, made, 2)


async def test_a_write_answers_no_commit_when_the_read_back_runs_past_its_bound(
    pg_pool: PgPool, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A commit read that waits past `COMMIT_READ_TIMEOUT` answers no commit, and the write
    stands."""
    monkeypatch.setattr(preset_writes, "COMMIT_READ_TIMEOUT", 0.2)
    release = threading.Event()

    def stuck(*args: Any) -> str | None:
        release.wait(10.0)
        return None

    monkeypatch.setattr(preset_writes, "_commit_of", stuck)
    blobs = LocalBlobStore(tmp_path / "blobs")
    made = await _make(pg_pool, blobs, {"name": "Stuck", "a": "1"})

    try:
        done = await Writes(pg_pool, blobs, OFF).edit(made, expected_version=1, set={"a": "2"})
    finally:
        release.set()

    assert (done.version, done.changed, done.commit) == (2, True, None)
    assert _row(pg_pool, made)["version"] == 2


async def test_a_copy_of_a_process_preset_is_a_process_preset(
    pg_pool: PgPool, tmp_path: Path
) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    source = await _make(pg_pool, blobs, {"name": "Draft", "wall_loops": "2"}, kind="process")

    made = await Writes(pg_pool, blobs, OFF).copy(source, "Draft too")

    row = _row(pg_pool, made.preset_id)
    assert (row["kind"], row["source"], row["type_id"], row["bb_preset_id"]) == (
        "process",
        "manual",
        None,
        None,
    )
    assert await _doc(pg_pool, blobs, made.preset_id) == {"name": "Draft too", "wall_loops": "2"}


@pytest.mark.requires_git
async def test_an_edit_of_a_process_preset_sets_any_key(
    pg_pool: PgPool, tmp_path: Path, history: PresetHistory
) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    made = await _make(pg_pool, blobs, {"name": "Draft", "wall_loops": "2"}, kind="process")

    done = await Writes(pg_pool, blobs, OFF, history).edit(
        made, expected_version=1, set={"wall_loops": "3", "bridge_flow": "0.9"}
    )

    assert (done.version, done.changed) == (2, True)
    assert await _doc(pg_pool, blobs, made) == {
        "name": "Draft",
        "wall_loops": "3",
        "bridge_flow": "0.9",
    }
    assert done.commit is not None
    path = preset_path(made, "process")
    assert path == f"process/{made}.json"
    assert json.loads(history.read_at(done.commit, path))["wall_loops"] == "3"
    assert history.log_for(path)[0].commit == done.commit
    assert history.log_for(preset_path(made)) == []


async def test_a_restore_of_a_process_preset_keeps_its_kind(
    pg_pool: PgPool, tmp_path: Path
) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    made = await _make(pg_pool, blobs, {"name": "Draft", "wall_loops": "2"}, kind="process")
    writes = Writes(pg_pool, blobs, OFF)
    await writes.edit(made, expected_version=1, set={"wall_loops": "3"})

    done = await writes.restore(made, version=1, expected_version=2)

    assert (done.version, done.changed) == (3, True)
    assert _row(pg_pool, made)["kind"] == "process"
    assert await _doc(pg_pool, blobs, made) == {"name": "Draft", "wall_loops": "2"}


async def test_a_process_copy_named_as_its_parent_is_invalid_input(
    pg_pool: PgPool, tmp_path: Path
) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    doc = {"name": "Draft (ScadBuddy)", "inherits": "Draft", "wall_loops": "2"}
    source = await _make(pg_pool, blobs, doc, kind="process")
    before = _count(pg_pool)

    error = await _refused(Writes(pg_pool, blobs, OFF).copy(source, "Draft"))

    assert error.type == INVALID_INPUT
    assert "inherits" in str(error)
    assert _count(pg_pool) == before


@pytest.mark.parametrize(
    "fields",
    [{"name": "Draft"}, {"set": {"inherits": "Draft (ScadBuddy)"}}],
    ids=["a rename", "a set of inherits"],
)
async def test_a_process_edit_that_names_it_as_its_parent_is_invalid_input(
    pg_pool: PgPool, tmp_path: Path, fields: dict[str, Any]
) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    doc = {"name": "Draft (ScadBuddy)", "inherits": "Draft", "wall_loops": "2"}
    made = await _make(pg_pool, blobs, doc, kind="process")

    error = await _refused(Writes(pg_pool, blobs, OFF).edit(made, expected_version=1, **fields))

    assert error.type == INVALID_INPUT
    assert _row(pg_pool, made)["version"] == 1


async def test_a_filament_copy_named_as_its_inherits_is_written(
    pg_pool: PgPool, tmp_path: Path
) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    source = await _make(pg_pool, blobs, {"name": "Mine", "inherits": "Base"})

    made = await Writes(pg_pool, blobs, OFF).copy(source, "Base")

    assert made.version == 1


@respx.mock
async def test_a_process_write_answers_mirror_off(pg_pool: PgPool, tmp_path: Path) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    made = await _make(pg_pool, blobs, {"name": "Draft", "wall_loops": "2"}, kind="process")
    listing = respx.get(f"{API}/local-presets/")
    create = respx.post(f"{API}/local-presets/")
    writes = Writes(pg_pool, blobs, ON)

    edited = await writes.edit(made, expected_version=1, set={"wall_loops": "3"})
    copied = await writes.copy(made, "Draft too")

    assert (edited.mirror, copied.mirror) == ("off", "off")
    assert not listing.called and not create.called


# --- #10093: a name names one preset of its kind ------------------------------------


def _rename(pool: PgPool, preset_id: int, name: str) -> None:
    """``preset_id`` named ``name`` as data written before #10093 may be, past the writes'
    check."""
    with pool.connection() as conn:
        conn.execute("UPDATE filament_presets SET name = %s WHERE id = %s", (name, preset_id))


async def test_a_copy_to_a_name_another_preset_has_is_name_taken(
    pg_pool: PgPool, tmp_path: Path
) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    taken = await _make(pg_pool, blobs, {"name": "Inland Blue @H2C"}, source="bambuddy")
    source = await _make(pg_pool, blobs, {"name": "Other @H2C"})

    error = await _refused(Writes(pg_pool, blobs, OFF).copy(source, " Inland Blue @H2C "))

    assert error.type == "name_taken"
    assert error.details == (f"sb-{taken}",)
    assert "Inland Blue" not in str(error)
    assert _count(pg_pool) == 2


async def test_a_copy_to_a_name_only_a_preset_of_the_other_kind_has_is_written(
    pg_pool: PgPool, tmp_path: Path
) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    await _make(pg_pool, blobs, {"name": "Draft"}, kind="process")
    source = await _make(pg_pool, blobs, {"name": "Silk @H2C"})

    made = await Writes(pg_pool, blobs, OFF).copy(source, "Draft")

    assert _row(pg_pool, made.preset_id)["name"] == "Draft"


async def test_an_edit_or_a_restore_to_a_taken_name_is_name_taken(
    pg_pool: PgPool, tmp_path: Path
) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    taken = await _make(pg_pool, blobs, {"name": "Taken"})
    made = await _make(pg_pool, blobs, {"name": "Mine", "a": "1"})
    writes = Writes(pg_pool, blobs, OFF)

    error = await _refused(writes.edit(made, expected_version=1, name="Taken"))
    assert (error.type, error.details) == ("name_taken", (f"sb-{taken}",))

    # Version 1 was named "Mine"; a preset named so since makes the restore of it refused.
    await writes.edit(made, "e2", expected_version=1, name="Renamed")
    _rename(pg_pool, taken, "Mine")
    error = await _refused(writes.restore(made, version=1, expected_version=2))
    assert (error.type, error.details) == ("name_taken", (f"sb-{taken}",))
    assert _row(pg_pool, made)["name"] == "Renamed"


async def test_a_preset_that_already_shares_its_name_is_still_edited(
    pg_pool: PgPool, tmp_path: Path
) -> None:
    """Data written before #10093 is neither renamed nor locked: an edit that keeps the
    shared name is written."""
    blobs = LocalBlobStore(tmp_path / "blobs")
    await _make(pg_pool, blobs, {"name": "Shared"}, source="bambuddy")
    made = await _make(pg_pool, blobs, {"name": "Mine", "a": "1"})
    _rename(pg_pool, made, "Shared")

    done = await Writes(pg_pool, blobs, OFF).edit(made, expected_version=1, set={"a": "2"})

    assert (done.version, done.changed) == (2, True)
    assert _row(pg_pool, made)["name"] == "Shared"
