"""#9990: fork, pull, detach and re-base a ScadBuddy filament preset, and the existing
writes (edit, restore, copy) on a fork. A fork's version blob is its merged document: the
base's document at the pin under the fork's own keys."""

from __future__ import annotations

from pathlib import Path
from typing import Any
from unittest.mock import MagicMock
from uuid import UUID, uuid4

import pytest
import respx

from scadbuddy import main
from scadbuddy.filament.preset_fork_writes import (
    DETACH_ACTIVITY,
    FORK_ACTIVITIES,
    FORK_ACTIVITY,
    PULL_ACTIVITY,
    REBASE_ACTIVITY,
    PresetDetachInput,
    PresetForkInput,
    PresetPullInput,
    PresetRebaseInput,
    detach_preset,
    fork_preset,
    preset_fork_activities,
    pull_preset,
    rebase_preset,
)
from scadbuddy.filament.preset_forks import ForkPin
from scadbuddy.filament.preset_writes import (
    EDIT_ACTIVITY,
    MAX_EDIT_KEYS,
    _ledger_key,
    preset_write_activities,
)
from scadbuddy.filament.sb_presets import version_on
from scadbuddy.library.settings_store import StoredSettings
from scadbuddy.store.local import LocalBlobStore
from tests.conftest import PgPool
from tests.filament.test_preset_writes import API, OFF, ON, Writes, _count, _doc, _make, _refused
from tests.filament.test_sb_presets import _type

pytestmark = pytest.mark.requires_postgres


class ForkWrites(Writes):
    """The writes of `Writes`, and the fork."""

    async def fork(
        self,
        preset_id: int,
        name: str,
        key: str = "f1",
        message: str | None = None,
        type_id: UUID | None = None,
    ) -> Any:
        body = PresetForkInput(
            preset_id=preset_id,
            name=name,
            type_id=type_id,
            message=message,
            actor="ann",
            idempotency_key=key,
        )
        return await fork_preset(self.pool, self.blobs, self.settings, body, self.history)

    async def pull(self, preset_id: int, key: str = "p1", **fields: Any) -> Any:
        body = PresetPullInput.model_validate(
            {"preset_id": preset_id, "actor": "ann", "idempotency_key": key} | fields
        )
        return await pull_preset(self.pool, self.blobs, self.settings, body, self.history)

    async def detach(self, preset_id: int, key: str = "d1", **fields: Any) -> Any:
        body = PresetDetachInput.model_validate(
            {"preset_id": preset_id, "actor": "ann", "idempotency_key": key} | fields
        )
        return await detach_preset(self.pool, self.blobs, self.settings, body, self.history)

    async def rebase(self, preset_id: int, key: str = "b1", **fields: Any) -> Any:
        body = PresetRebaseInput.model_validate(
            {"preset_id": preset_id, "actor": "ann", "idempotency_key": key} | fields
        )
        return await rebase_preset(self.pool, self.blobs, self.settings, body, self.history)


def _writes(pool: PgPool, tmp_path: Path, settings: StoredSettings = OFF) -> ForkWrites:
    return ForkWrites(pool, LocalBlobStore(tmp_path / "blobs"), settings)


def _pin_row(pool: PgPool, preset_id: int) -> dict[str, Any]:
    with pool.connection() as conn:
        row = conn.execute(
            "SELECT name, source, version, sha256, blob_key, base_id, base_version, own_keys,"
            " type_id, printer_model, nozzle_diameter FROM filament_presets WHERE id = %s",
            (preset_id,),
        ).fetchone()
    assert row is not None
    return dict(row)


def _version_row(pool: PgPool, preset_id: int, version: int) -> dict[str, Any] | None:
    with pool.connection() as conn:
        row = conn.execute(
            "SELECT sha256, blob_key, base_id, base_version, own_keys, message, pulled"
            " FROM filament_preset_versions WHERE preset_id = %s AND version = %s",
            (preset_id, version),
        ).fetchone()
    return None if row is None else dict(row)


async def _repin(pool: PgPool, blobs: LocalBlobStore, preset_id: int, fork: ForkPin | None) -> int:
    """The preset's current document as its next version with ``fork``'s pin, written
    straight to the store."""
    row = _pin_row(pool, preset_id)
    doc = await _doc(pool, blobs, preset_id)
    assert doc is not None
    with pool.connection() as conn, conn.transaction():
        version = version_on(
            conn,
            preset_id,
            name=row["name"],
            key=row["blob_key"],
            sha256=row["sha256"],
            doc=doc,
            made_by="t",
            fork=fork,
        )
    assert version is not None
    return version


def _unused() -> Any:
    raise AssertionError("a refused input and a listing read nothing")


@pytest.mark.parametrize("source", ["3dfp", "bambuddy", "manual"])
async def test_a_fork_of_any_source_is_allowed(
    pg_pool: PgPool, tmp_path: Path, source: str
) -> None:
    writes = _writes(pg_pool, tmp_path)
    base = await _make(pg_pool, writes.blobs, {"name": "Base", "a": "1"}, source=source)

    made = await writes.fork(base, "Fork")

    row = _pin_row(pg_pool, made.preset_id)
    assert (row["source"], row["base_id"], row["base_version"]) == ("manual", base, 1)


async def test_a_fork_is_a_manual_preset_of_the_base_document_and_its_name(
    pg_pool: PgPool, tmp_path: Path
) -> None:
    writes = _writes(pg_pool, tmp_path)
    type_id = _type(pg_pool, "PLA-FORK")
    doc = {"name": "Silk @H2C", "filament_type": ["PLA"], "nozzle_temperature": ["220"]}
    base = await _make(
        pg_pool,
        writes.blobs,
        doc,
        source="3dfp",
        type_id=type_id,
        printer_model="H2C",
        nozzle_diameter="0.4",
        tdfp_id=30174,
    )

    made = await writes.fork(base, "  My silk  ")

    assert (made.version, made.changed, made.mirror) == (1, True, "off")
    assert made.preset_id != base
    row = _pin_row(pg_pool, made.preset_id)
    assert (row["name"], row["source"], row["version"]) == ("My silk", "manual", 1)
    assert (row["base_id"], row["base_version"], row["own_keys"]) == (base, 1, ["name"])
    assert (row["type_id"], row["printer_model"], row["nozzle_diameter"]) == (type_id, "H2C", "0.4")
    assert await _doc(pg_pool, writes.blobs, made.preset_id) == {**doc, "name": "My silk"}
    first = _version_row(pg_pool, made.preset_id, 1)
    assert first is not None
    assert (first["base_id"], first["base_version"], first["own_keys"]) == (base, 1, ["name"])
    assert first["message"] == f"Fork sb-{made.preset_id} from sb-{base} version 1"


async def test_a_fork_takes_the_given_type_else_the_bases(pg_pool: PgPool, tmp_path: Path) -> None:
    writes = _writes(pg_pool, tmp_path)
    base_type = _type(pg_pool, "PLA-BASE")
    own_type = _type(pg_pool, "PLA-RED")
    base = await _make(pg_pool, writes.blobs, {"name": "Base"}, type_id=base_type)

    given = await writes.fork(base, "Red", "t1", type_id=own_type)
    kept = await writes.fork(base, "Plain", "t2")

    assert _pin_row(pg_pool, given.preset_id)["type_id"] == own_type
    assert _pin_row(pg_pool, kept.preset_id)["type_id"] == base_type


async def test_a_fork_of_an_unknown_type_is_type_not_found(pg_pool: PgPool, tmp_path: Path) -> None:
    writes = _writes(pg_pool, tmp_path)
    base = await _make(pg_pool, writes.blobs, {"name": "Base"})
    before = _count(pg_pool)

    error = await _refused(writes.fork(base, "Red", type_id=uuid4()))

    assert error.type == "type_not_found"
    assert _count(pg_pool) == before


async def test_a_fork_keeps_the_writers_message(pg_pool: PgPool, tmp_path: Path) -> None:
    writes = _writes(pg_pool, tmp_path)
    base = await _make(pg_pool, writes.blobs, {"name": "Base"})

    made = await writes.fork(base, "Fork", message="For the hot nozzle")

    first = _version_row(pg_pool, made.preset_id, 1)
    assert first is not None
    assert first["message"] == "For the hot nozzle"


async def test_a_repeated_fork_key_makes_one_fork(pg_pool: PgPool, tmp_path: Path) -> None:
    writes = _writes(pg_pool, tmp_path)
    base = await _make(pg_pool, writes.blobs, {"name": "Once"})
    before = _count(pg_pool)

    first = await writes.fork(base, "Fork", "same")
    again = await writes.fork(base, "Fork", "same")

    assert again.preset_id == first.preset_id
    assert _count(pg_pool) == before + 1


async def test_a_fork_of_a_missing_preset_is_preset_not_found(
    pg_pool: PgPool, tmp_path: Path
) -> None:
    error = await _refused(_writes(pg_pool, tmp_path).fork(999_999, "Fork"))
    assert error.type == "preset_not_found"


async def test_a_fifth_level_is_depth_exceeded(pg_pool: PgPool, tmp_path: Path) -> None:
    writes = _writes(pg_pool, tmp_path)
    level = await _make(pg_pool, writes.blobs, {"name": "Root"})
    for depth in range(2, 5):
        level = (await writes.fork(level, f"Level {depth}", f"l{depth}")).preset_id
    before = _count(pg_pool)

    error = await _refused(writes.fork(level, "Level 5", "l5"))

    assert error.type == "depth_exceeded"
    assert _count(pg_pool) == before


async def test_an_edit_of_a_fork_changes_its_own_keys_over_the_pinned_base(
    pg_pool: PgPool, tmp_path: Path
) -> None:
    writes = _writes(pg_pool, tmp_path)
    base = await _make(pg_pool, writes.blobs, {"name": "Base", "a": "1", "b": "1"})
    fork = (await writes.fork(base, "Fork")).preset_id
    await writes.edit(base, "base", expected_version=1, set={"a": "2"})

    done = await writes.edit(fork, "fork", expected_version=1, set={"b": "9"})

    assert (done.version, done.changed) == (2, True)
    assert await _doc(pg_pool, writes.blobs, fork) == {"name": "Fork", "a": "1", "b": "9"}
    row = _pin_row(pg_pool, fork)
    assert (row["base_id"], row["base_version"], row["own_keys"]) == (base, 1, ["b", "name"])
    second = _version_row(pg_pool, fork, 2)
    assert second is not None
    assert (second["base_version"], second["own_keys"]) == (1, ["b", "name"])


async def test_unsetting_an_own_key_takes_the_base_value_back(
    pg_pool: PgPool, tmp_path: Path
) -> None:
    writes = _writes(pg_pool, tmp_path)
    base = await _make(pg_pool, writes.blobs, {"name": "Base", "a": "1", "b": "1"})
    fork = (await writes.fork(base, "Fork")).preset_id
    await writes.edit(fork, "e1", expected_version=1, set={"b": "9"})

    done = await writes.edit(fork, "e2", expected_version=2, unset=["b"])

    assert (done.version, done.changed) == (3, True)
    assert await _doc(pg_pool, writes.blobs, fork) == {"name": "Fork", "a": "1", "b": "1"}
    assert _pin_row(pg_pool, fork)["own_keys"] == ["name"]


async def test_an_edit_of_a_fork_owns_each_process_value_it_sets(
    pg_pool: PgPool, tmp_path: Path
) -> None:
    """A fork owns a process value by its dotted key, never the whole map: the base's
    other values still read through, and an unset takes the base's value back."""
    writes = _writes(pg_pool, tmp_path)
    values = {"outer_wall_speed": "200", "bridge_flow": "1"}
    base = await _make(pg_pool, writes.blobs, {"name": "Base", "process_overrides": values})
    fork = (await writes.fork(base, "Fork")).preset_id

    await writes.edit(
        fork, "e1", expected_version=1, set={"process_overrides.outer_wall_speed": "150"}
    )
    await writes.edit(fork, "e2", expected_version=2, name="Fork 2")
    await writes.edit(fork, "e3", expected_version=3, name="Fork 3")

    assert await _doc(pg_pool, writes.blobs, fork) == {
        "name": "Fork 3",
        "process_overrides": {"outer_wall_speed": "150", "bridge_flow": "1"},
    }
    assert _pin_row(pg_pool, fork)["own_keys"] == ["name", "process_overrides.outer_wall_speed"]

    done = await writes.edit(
        fork, "e4", expected_version=4, set={"process_overrides.wall_loops": "3"}
    )

    assert (done.version, done.changed) == (5, True)
    assert await _doc(pg_pool, writes.blobs, fork) == {
        "name": "Fork 3",
        "process_overrides": {"outer_wall_speed": "150", "bridge_flow": "1", "wall_loops": "3"},
    }
    owned = ["name", "process_overrides.outer_wall_speed", "process_overrides.wall_loops"]
    assert _pin_row(pg_pool, fork)["own_keys"] == owned
    fifth = _version_row(pg_pool, fork, 5)
    assert fifth is not None and fifth["own_keys"] == owned

    await writes.edit(fork, "e5", expected_version=5, unset=["process_overrides.outer_wall_speed"])

    assert await _doc(pg_pool, writes.blobs, fork) == {
        "name": "Fork 3",
        "process_overrides": {"outer_wall_speed": "200", "bridge_flow": "1", "wall_loops": "3"},
    }
    assert _pin_row(pg_pool, fork)["own_keys"] == ["name", "process_overrides.wall_loops"]
    error = await _refused(
        writes.edit(fork, "e6", expected_version=6, unset=["process_overrides.bridge_flow"])
    )
    assert error.type == "key_inherited"


async def test_unsetting_an_inherited_key_is_key_inherited(pg_pool: PgPool, tmp_path: Path) -> None:
    writes = _writes(pg_pool, tmp_path)
    base = await _make(pg_pool, writes.blobs, {"name": "Base", "a": "1"})
    fork = (await writes.fork(base, "Fork")).preset_id
    before = writes.blobs.keys()

    error = await _refused(writes.edit(fork, expected_version=1, unset=["a"]))

    assert (error.type, error.details) == ("key_inherited", ("a",))
    assert _pin_row(pg_pool, fork)["version"] == 1
    assert writes.blobs.keys() == before


@pytest.mark.parametrize("fields", [{"set": {"_scadbuddy": "x"}}, {"unset": ["_scadbuddy"]}])
async def test_the_header_key_is_refused(
    pg_pool: PgPool, tmp_path: Path, fields: dict[str, Any]
) -> None:
    writes = _writes(pg_pool, tmp_path)
    base = await _make(pg_pool, writes.blobs, {"name": "Base"})
    fork = (await writes.fork(base, "Fork")).preset_id

    edit = preset_write_activities(lambda: pg_pool, lambda: writes.blobs, lambda: OFF, _unused)[
        EDIT_ACTIVITY
    ]
    for preset_id in (base, fork):
        error = await _refused(
            edit(
                {"preset_id": preset_id, "expected_version": 1, "actor": "ann"}
                | {"idempotency_key": "k"}
                | fields
            )
        )
        assert (error.type, error.details) == ("key_refused", ("_scadbuddy",))


async def test_a_base_edit_leaves_its_forks_alone(pg_pool: PgPool, tmp_path: Path) -> None:
    writes = _writes(pg_pool, tmp_path)
    base = await _make(pg_pool, writes.blobs, {"name": "Base", "a": "1"})
    fork = (await writes.fork(base, "Fork")).preset_id
    before = _pin_row(pg_pool, fork)
    doc = await _doc(pg_pool, writes.blobs, fork)

    await writes.edit(base, expected_version=1, set={"a": "2"})

    after = _pin_row(pg_pool, fork)
    assert (after["version"], after["sha256"]) == (before["version"], before["sha256"])
    assert (after["base_version"], after["own_keys"]) == (1, ["name"])
    assert await _doc(pg_pool, writes.blobs, fork) == doc


async def test_a_copy_of_a_fork_is_a_whole_preset(pg_pool: PgPool, tmp_path: Path) -> None:
    writes = _writes(pg_pool, tmp_path)
    base = await _make(pg_pool, writes.blobs, {"name": "Base", "a": "1", "b": "1"})
    fork = (await writes.fork(base, "Fork")).preset_id
    await writes.edit(fork, expected_version=1, set={"b": "9"})

    made = await writes.copy(fork, "Copy")

    row = _pin_row(pg_pool, made.preset_id)
    assert (row["source"], row["base_id"], row["base_version"], row["own_keys"]) == (
        "manual",
        None,
        None,
        None,
    )
    assert await _doc(pg_pool, writes.blobs, made.preset_id) == {
        "name": "Copy",
        "a": "1",
        "b": "9",
    }


async def test_a_restore_of_a_fork_version_restores_its_pin(
    pg_pool: PgPool, tmp_path: Path
) -> None:
    writes = _writes(pg_pool, tmp_path)
    base = await _make(pg_pool, writes.blobs, {"name": "Base", "a": "1", "b": "1"})
    fork = (await writes.fork(base, "Fork")).preset_id
    await writes.edit(fork, "e1", expected_version=1, set={"b": "9"})
    assert await _repin(pg_pool, writes.blobs, fork, None) == 3

    done = await writes.restore(fork, "r1", version=2, expected_version=3)

    assert (done.version, done.changed) == (4, True)
    row = _pin_row(pg_pool, fork)
    assert (row["base_id"], row["base_version"], row["own_keys"]) == (base, 1, ["b", "name"])
    assert await _doc(pg_pool, writes.blobs, fork) == {"name": "Fork", "a": "1", "b": "9"}
    restored = _version_row(pg_pool, fork, 4)
    assert restored is not None
    assert (restored["base_id"], restored["base_version"]) == (base, 1)

    # A restore of a whole version on a fork detaches it.
    again = await writes.restore(fork, "r2", version=3, expected_version=4)

    assert (again.version, again.changed) == (5, True)
    row = _pin_row(pg_pool, fork)
    assert (row["base_id"], row["base_version"], row["own_keys"]) == (None, None, None)


async def test_a_restore_that_would_close_a_cycle_is_refused(
    pg_pool: PgPool, tmp_path: Path
) -> None:
    """A was a fork of B; A was detached; B was made a fork of A. A restore of A's old
    version would pin A to B again, and B follows A."""
    writes = _writes(pg_pool, tmp_path)
    b = await _make(pg_pool, writes.blobs, {"name": "B", "a": "1"})
    a = (await writes.fork(b, "A")).preset_id
    detached = await _repin(pg_pool, writes.blobs, a, None)
    await _repin(pg_pool, writes.blobs, b, ForkPin.of(a, detached, []))
    before = _pin_row(pg_pool, a)

    error = await _refused(writes.restore(a, version=1, expected_version=detached))

    assert error.type == "cycle"
    assert _pin_row(pg_pool, a) == before


async def test_a_restore_past_the_depth_cap_is_refused(pg_pool: PgPool, tmp_path: Path) -> None:
    """X was a fork at the chain's last allowed level; detached, it took a fork of its
    own. A restore of its old version would make that fork a fifth level."""
    writes = _writes(pg_pool, tmp_path)
    level = await _make(pg_pool, writes.blobs, {"name": "Root"})
    for depth in range(2, 4):
        level = (await writes.fork(level, f"Level {depth}", f"l{depth}")).preset_id
    x = (await writes.fork(level, "X", "x")).preset_id
    detached = await _repin(pg_pool, writes.blobs, x, None)
    await writes.fork(x, "Below X", "below")
    before = _pin_row(pg_pool, x)

    error = await _refused(writes.restore(x, version=1, expected_version=detached))

    assert error.type == "depth_exceeded"
    assert _pin_row(pg_pool, x) == before


async def _behind(writes: ForkWrites) -> tuple[int, int]:
    """A base at version 2 (``{a: 2, b: 2}``) and its fork at version 2, pinned to the
    base's version 1 (``{a: 1, b: 1}``) and owning ``b: 9``."""
    base = await _make(writes.pool, writes.blobs, {"name": "Base", "a": "1", "b": "1"})
    fork = (await writes.fork(base, "Fork", "behind-fork")).preset_id
    await writes.edit(fork, "behind-own", expected_version=1, set={"b": "9"})
    await writes.edit(base, "behind-base", expected_version=1, set={"a": "2", "b": "2"})
    return base, fork


async def test_a_pull_takes_what_the_fork_does_not_set(pg_pool: PgPool, tmp_path: Path) -> None:
    writes = _writes(pg_pool, tmp_path)
    base, fork = await _behind(writes)

    done = await writes.pull(fork, expected_version=2, base_version=2)

    assert (done.version, done.changed) == (3, True)
    assert await _doc(pg_pool, writes.blobs, fork) == {"name": "Fork", "a": "2", "b": "9"}
    row = _pin_row(pg_pool, fork)
    assert (row["base_id"], row["base_version"], row["own_keys"]) == (base, 2, ["b", "name"])
    pulled = _version_row(pg_pool, fork, 3)
    assert pulled is not None
    assert (pulled["base_version"], pulled["own_keys"], pulled["pulled"]) == (
        2,
        ["b", "name"],
        True,
    )
    assert pulled["message"] == f"Pull sb-{base} v2 into sb-{fork}, kept 1 of 1 conflicts"


async def test_a_pull_takes_the_base_for_a_key_it_names(pg_pool: PgPool, tmp_path: Path) -> None:
    writes = _writes(pg_pool, tmp_path)
    base, fork = await _behind(writes)

    done = await writes.pull(fork, expected_version=2, base_version=2, take_base=["b"])

    assert (done.version, done.changed) == (3, True)
    assert await _doc(pg_pool, writes.blobs, fork) == {"name": "Fork", "a": "2", "b": "2"}
    row = _pin_row(pg_pool, fork)
    assert (row["base_version"], row["own_keys"]) == (2, ["name"])
    pulled = _version_row(pg_pool, fork, 3)
    assert pulled is not None
    assert pulled["message"] == f"Pull sb-{base} v2 into sb-{fork}, kept 0 of 1 conflicts"


async def test_a_pull_keeps_the_writers_message(pg_pool: PgPool, tmp_path: Path) -> None:
    writes = _writes(pg_pool, tmp_path)
    _, fork = await _behind(writes)

    await writes.pull(fork, expected_version=2, base_version=2, message="Take the new a")

    pulled = _version_row(pg_pool, fork, 3)
    assert pulled is not None
    assert pulled["message"] == "Take the new a"


async def test_a_pull_after_the_base_moved_is_base_moved(pg_pool: PgPool, tmp_path: Path) -> None:
    writes = _writes(pg_pool, tmp_path)
    base, fork = await _behind(writes)
    await writes.edit(base, "again", expected_version=2, set={"a": "3"})
    before = writes.blobs.keys()

    error = await _refused(writes.pull(fork, expected_version=2, base_version=2))

    assert (error.type, error.details) == ("base_moved", (3,))
    assert _pin_row(pg_pool, fork)["version"] == 2
    assert _version_row(pg_pool, fork, 3) is None
    assert writes.blobs.keys() == before


async def test_a_pull_of_a_version_the_base_never_had_is_base_moved(
    pg_pool: PgPool, tmp_path: Path
) -> None:
    writes = _writes(pg_pool, tmp_path)
    _, fork = await _behind(writes)

    error = await _refused(writes.pull(fork, expected_version=2, base_version=7))

    assert (error.type, error.details) == ("base_moved", (2,))
    assert _pin_row(pg_pool, fork)["version"] == 2


@pytest.mark.parametrize("key", ["a", "zz"])
async def test_a_pull_of_a_key_that_is_not_a_conflict_is_refused(
    pg_pool: PgPool, tmp_path: Path, key: str
) -> None:
    writes = _writes(pg_pool, tmp_path)
    _, fork = await _behind(writes)
    before = writes.blobs.keys()

    error = await _refused(writes.pull(fork, expected_version=2, base_version=2, take_base=[key]))

    assert (error.type, error.details) == ("not_a_conflict", (key,))
    assert _pin_row(pg_pool, fork)["version"] == 2
    assert writes.blobs.keys() == before


@pytest.mark.parametrize(
    "take_base", [["b", "b"], ["bad key"], [f"k{n}" for n in range(MAX_EDIT_KEYS + 1)]]
)
async def test_a_pull_with_bad_take_base_keys_is_invalid_input(take_base: list[str]) -> None:
    pull = preset_fork_activities(_unused, _unused, _unused, _unused)[PULL_ACTIVITY]

    error = await _refused(
        pull(
            {"preset_id": 1, "expected_version": 1, "base_version": 1, "take_base": take_base}
            | {"actor": "ann", "idempotency_key": "k"}
        )
    )

    assert error.type == "invalid_input"
    assert "bad key" not in str(error)


def test_a_pull_left_without_take_base_keys_as_one_without_it() -> None:
    """``take_base`` left out or empty stays out of the ledger's body, as ``message`` does."""
    left_out = PresetPullInput(
        preset_id=1, expected_version=1, base_version=1, actor="ann", idempotency_key="k"
    )
    empty = left_out.model_copy(update={"take_base": []})
    named = left_out.model_copy(update={"take_base": ["b"]})

    assert _ledger_key(left_out) == _ledger_key(empty)
    assert "take_base" not in _ledger_key(left_out)[1]
    assert _ledger_key(named)[1]["take_base"] == ["b"]


async def test_a_pull_when_not_behind_changes_nothing(pg_pool: PgPool, tmp_path: Path) -> None:
    writes = _writes(pg_pool, tmp_path)
    base = await _make(pg_pool, writes.blobs, {"name": "Base", "a": "1"})
    fork = (await writes.fork(base, "Fork")).preset_id
    before = _pin_row(pg_pool, fork)

    done = await writes.pull(fork, expected_version=1, base_version=1)

    assert (done.version, done.changed) == (1, False)
    assert _pin_row(pg_pool, fork) == before
    assert _version_row(pg_pool, fork, 2) is None


async def test_a_pull_of_a_whole_preset_is_not_a_fork(pg_pool: PgPool, tmp_path: Path) -> None:
    writes = _writes(pg_pool, tmp_path)
    whole = await _make(pg_pool, writes.blobs, {"name": "Whole", "a": "1"})

    error = await _refused(writes.pull(whole, expected_version=1, base_version=1))

    assert error.type == "not_a_fork"
    assert _pin_row(pg_pool, whole)["version"] == 1


async def _run(
    writes: ForkWrites, write: str, preset_id: int, key: str, other: int, **fields: Any
) -> Any:
    """``write`` of ``preset_id`` (a fork from `_behind`): a pull of the base's version 2,
    a detach, or a re-base onto ``other``."""
    if write == "pull":
        return await writes.pull(preset_id, key, base_version=2, **fields)
    if write == "detach":
        return await writes.detach(preset_id, key, **fields)
    return await writes.rebase(preset_id, key, base_id=other, **fields)


@pytest.mark.parametrize("write", ["pull", "detach", "rebase"])
async def test_a_stale_write_is_version_moved(pg_pool: PgPool, tmp_path: Path, write: str) -> None:
    writes = _writes(pg_pool, tmp_path)
    _, fork = await _behind(writes)
    other = await _make(pg_pool, writes.blobs, {"name": "Other", "a": "5"})
    await writes.edit(fork, "later", expected_version=2, set={"c": "5"})
    before = (_pin_row(pg_pool, fork), writes.blobs.keys())

    error = await _refused(_run(writes, write, fork, "stale", other, expected_version=2))

    assert (error.type, error.details) == ("version_moved", (3,))
    assert (_pin_row(pg_pool, fork), writes.blobs.keys()) == before


@pytest.mark.parametrize("write", ["pull", "detach", "rebase"])
async def test_a_repeated_key_answers_the_stored_reply(
    pg_pool: PgPool, tmp_path: Path, write: str
) -> None:
    writes = _writes(pg_pool, tmp_path)
    _, fork = await _behind(writes)
    other = await _make(pg_pool, writes.blobs, {"name": "Other", "a": "5"})

    first = await _run(writes, write, fork, "same", other, expected_version=2)
    assert (first.version, first.changed) == (3, True)
    await writes.edit(fork, "later", expected_version=3, set={"c": "5"})
    before = _pin_row(pg_pool, fork)

    again = await _run(writes, write, fork, "same", other, expected_version=2)

    assert again == first
    assert before["version"] == 4
    assert _pin_row(pg_pool, fork) == before


async def test_a_detach_keeps_the_document_and_drops_the_pin(
    pg_pool: PgPool, tmp_path: Path
) -> None:
    writes = _writes(pg_pool, tmp_path)
    base, fork = await _behind(writes)
    below = (await writes.fork(fork, "Below", "below")).preset_id
    before = _pin_row(pg_pool, fork)
    doc = await _doc(pg_pool, writes.blobs, fork)

    done = await writes.detach(fork, expected_version=2)

    assert (done.version, done.changed) == (3, True)
    row = _pin_row(pg_pool, fork)
    assert (row["sha256"], row["blob_key"]) == (before["sha256"], before["blob_key"])
    assert (row["base_id"], row["base_version"], row["own_keys"]) == (None, None, None)
    assert await _doc(pg_pool, writes.blobs, fork) == doc
    detached = _version_row(pg_pool, fork, 3)
    assert detached is not None
    assert (detached["sha256"], detached["base_id"]) == (before["sha256"], None)
    assert detached["message"] == f"Detach sb-{fork} from sb-{base}"
    kept = _pin_row(pg_pool, below)
    assert (kept["base_id"], kept["base_version"], kept["own_keys"]) == (fork, 2, ["name"])

    error = await _refused(writes.detach(fork, "again", expected_version=3))
    assert error.type == "not_a_fork"


async def test_a_detach_retry_that_races_its_first_run_gets_the_first_reply(
    pg_pool: PgPool, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The retry's own ledger read ran before the first run committed, so it reaches the
    write: the preset is no longer a fork, and the answer is the first run's."""
    writes = _writes(pg_pool, tmp_path)
    _, fork = await _behind(writes)
    first = await writes.detach(fork, "same", expected_version=2)
    monkeypatch.setattr("scadbuddy.filament.preset_fork_writes._replayed", lambda *_: None)

    again = await writes.detach(fork, "same", expected_version=2)

    assert again == first
    assert again.version == 3


async def test_a_rebase_owns_only_what_differs(pg_pool: PgPool, tmp_path: Path) -> None:
    writes = _writes(pg_pool, tmp_path)
    preset = await _make(pg_pool, writes.blobs, {"name": "Mine", "a": "1", "b": "2", "c": "3"})
    base = await _make(pg_pool, writes.blobs, {"name": "Base", "a": "1", "b": "9", "d": "4"})

    done = await writes.rebase(preset, base_id=base, expected_version=1)

    assert (done.version, done.changed) == (2, True)
    assert await _doc(pg_pool, writes.blobs, preset) == {
        "name": "Mine",
        "a": "1",
        "b": "2",
        "c": "3",
        "d": "4",
    }
    row = _pin_row(pg_pool, preset)
    assert (row["base_id"], row["base_version"], row["own_keys"]) == (base, 1, ["b", "c", "name"])
    rebased = _version_row(pg_pool, preset, 2)
    assert rebased is not None
    assert (rebased["pulled"], rebased["message"]) == (
        False,
        f"Rebase sb-{preset} onto sb-{base} version 1",
    )


async def test_a_rebase_owns_each_process_value_that_differs(
    pg_pool: PgPool, tmp_path: Path
) -> None:
    writes = _writes(pg_pool, tmp_path)
    mine = {"name": "Mine", "process_overrides": {"outer_wall_speed": "150", "bridge_flow": "1"}}
    preset = await _make(pg_pool, writes.blobs, mine)
    theirs = {"name": "Base", "process_overrides": {"outer_wall_speed": "200", "bridge_flow": "1"}}
    base = await _make(pg_pool, writes.blobs, theirs)

    await writes.rebase(preset, base_id=base, expected_version=1)

    assert await _doc(pg_pool, writes.blobs, preset) == mine
    owned = ["name", "process_overrides.outer_wall_speed"]
    assert _pin_row(pg_pool, preset)["own_keys"] == owned
    rebased = _version_row(pg_pool, preset, 2)
    assert rebased is not None and rebased["own_keys"] == owned


async def test_a_rebase_onto_itself_or_its_fork_is_cycle(pg_pool: PgPool, tmp_path: Path) -> None:
    writes = _writes(pg_pool, tmp_path)
    preset = await _make(pg_pool, writes.blobs, {"name": "Mine", "a": "1"})
    fork = (await writes.fork(preset, "Fork")).preset_id
    # A key only the fork has, so a re-base onto it would keep a new document.
    await writes.edit(fork, "fork-own", expected_version=1, set={"z": "9"})
    before = (_pin_row(pg_pool, preset), writes.blobs.keys())

    for onto in (preset, fork):
        error = await _refused(
            writes.rebase(preset, f"onto-{onto}", base_id=onto, expected_version=1)
        )
        assert error.type == "cycle"

    assert (_pin_row(pg_pool, preset), writes.blobs.keys()) == before


async def test_a_rebase_past_the_depth_cap_is_refused(pg_pool: PgPool, tmp_path: Path) -> None:
    writes = _writes(pg_pool, tmp_path)
    level = await _make(pg_pool, writes.blobs, {"name": "Root", "a": "1"})
    for depth in range(2, 5):
        level = (await writes.fork(level, f"Level {depth}", f"l{depth}")).preset_id
    preset = await _make(pg_pool, writes.blobs, {"name": "Mine"})
    before = (_pin_row(pg_pool, preset), writes.blobs.keys())

    error = await _refused(writes.rebase(preset, base_id=level, expected_version=1))

    assert error.type == "depth_exceeded"
    assert (_pin_row(pg_pool, preset), writes.blobs.keys()) == before


async def test_a_rebase_onto_its_own_base_is_same_base(pg_pool: PgPool, tmp_path: Path) -> None:
    writes = _writes(pg_pool, tmp_path)
    base, fork = await _behind(writes)
    # A key only the base has, so a re-base onto it would keep a new document.
    await writes.edit(base, "base-own", expected_version=2, set={"d": "4"})
    before = writes.blobs.keys()

    error = await _refused(writes.rebase(fork, base_id=base, expected_version=2))

    assert error.type == "same_base"
    assert _pin_row(pg_pool, fork)["version"] == 2
    assert writes.blobs.keys() == before


@pytest.mark.parametrize("source", ["3dfp", "bambuddy"])
async def test_a_rebase_of_a_3dfp_preset_is_not_manual(
    pg_pool: PgPool, tmp_path: Path, source: str
) -> None:
    writes = _writes(pg_pool, tmp_path)
    preset = await _make(pg_pool, writes.blobs, {"name": "Fetched"}, source=source)
    base = await _make(pg_pool, writes.blobs, {"name": "Base"})

    error = await _refused(writes.rebase(preset, base_id=base, expected_version=1))

    assert error.type == "not_manual"
    assert _pin_row(pg_pool, preset)["base_id"] is None


async def test_a_rebase_onto_a_missing_preset_is_base_not_found(
    pg_pool: PgPool, tmp_path: Path
) -> None:
    writes = _writes(pg_pool, tmp_path)
    preset = await _make(pg_pool, writes.blobs, {"name": "Mine"})

    error = await _refused(writes.rebase(preset, base_id=999_999, expected_version=1))

    assert error.type == "base_not_found"
    assert _pin_row(pg_pool, preset)["version"] == 1


def test_the_fork_activities_are_registered(monkeypatch: pytest.MonkeyPatch) -> None:
    assert list(preset_fork_activities(_unused, _unused, _unused, _unused)) == list(FORK_ACTIVITIES)
    assert FORK_ACTIVITIES == (FORK_ACTIVITY, PULL_ACTIVITY, DETACH_ACTIVITY, REBASE_ACTIVITY)
    made: list[dict[str, Any]] = []

    def kept(*args: Any) -> dict[str, Any]:
        made.append(preset_fork_activities(*args))
        return made[-1]

    monkeypatch.setattr(main, "preset_fork_activities", kept)

    served = main._library_activities(MagicMock(), MagicMock(), MagicMock(), [])

    assert all(fn in served for fn in made[0].values())


async def test_the_fork_activity_forks(pg_pool: PgPool, tmp_path: Path) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    base = await _make(pg_pool, blobs, {"name": "Base"})
    activities = preset_fork_activities(lambda: pg_pool, lambda: blobs, lambda: OFF, lambda: None)

    done = await activities[FORK_ACTIVITY](
        {"preset_id": base, "name": "Fork", "actor": "ann", "idempotency_key": "k"}
    )

    assert (done.version, done.changed) == (1, True)
    assert _pin_row(pg_pool, done.preset_id)["base_id"] == base


async def test_the_pull_detach_and_rebase_activities_write(pg_pool: PgPool, tmp_path: Path) -> None:
    writes = _writes(pg_pool, tmp_path)
    _, fork = await _behind(writes)
    other = await _make(pg_pool, writes.blobs, {"name": "Other"})
    activities = preset_fork_activities(
        lambda: pg_pool, lambda: writes.blobs, lambda: OFF, lambda: None
    )
    keyed = {"preset_id": fork, "actor": "ann"}

    pulled = await activities[PULL_ACTIVITY](
        keyed | {"idempotency_key": "p", "expected_version": 2, "base_version": 2}
    )
    detached = await activities[DETACH_ACTIVITY](
        keyed | {"idempotency_key": "d", "expected_version": 3}
    )
    rebased = await activities[REBASE_ACTIVITY](
        keyed | {"idempotency_key": "b", "expected_version": 4, "base_id": other}
    )

    assert [done.version for done in (pulled, detached, rebased)] == [3, 4, 5]
    assert _pin_row(pg_pool, fork)["base_id"] == other


async def test_a_fork_of_a_process_preset_is_a_process_preset(
    pg_pool: PgPool, tmp_path: Path
) -> None:
    writes = _writes(pg_pool, tmp_path)
    base = await _make(pg_pool, writes.blobs, {"name": "Draft", "a": "1"}, kind="process")

    made = await writes.fork(base, "Draft fork")

    row = _pin_row(pg_pool, made.preset_id)
    assert (row["source"], row["base_id"], row["base_version"], row["type_id"]) == (
        "manual",
        base,
        1,
        None,
    )
    with pg_pool.connection() as conn:
        kind = conn.execute(
            "SELECT kind FROM filament_presets WHERE id = %s", (made.preset_id,)
        ).fetchone()
    assert kind is not None and kind["kind"] == "process"
    assert made.mirror == "off"


async def test_a_process_fork_named_as_its_parent_is_invalid_input(
    pg_pool: PgPool, tmp_path: Path
) -> None:
    writes = _writes(pg_pool, tmp_path)
    doc = {"name": "Draft (ScadBuddy)", "inherits": "Draft"}
    base = await _make(pg_pool, writes.blobs, doc, kind="process")
    before = _count(pg_pool)

    error = await _refused(writes.fork(base, "Draft"))

    assert error.type == "invalid_input"
    assert _count(pg_pool) == before


async def test_a_fork_of_a_process_preset_names_no_type(pg_pool: PgPool, tmp_path: Path) -> None:
    writes = _writes(pg_pool, tmp_path)
    base = await _make(pg_pool, writes.blobs, {"name": "Draft"}, kind="process")
    before = (_count(pg_pool), writes.blobs.keys())

    error = await _refused(writes.fork(base, "Typed", type_id=_type(pg_pool, "PLA-P")))

    assert error.type == "invalid_input"
    assert (_count(pg_pool), writes.blobs.keys()) == before


async def test_a_pull_of_a_process_fork_takes_the_base_changes(
    pg_pool: PgPool, tmp_path: Path
) -> None:
    writes = _writes(pg_pool, tmp_path)
    base = await _make(
        pg_pool, writes.blobs, {"name": "Base", "a": "1", "b": "1", "c": "1"}, kind="process"
    )
    fork = (await writes.fork(base, "Fork", "pf")).preset_id
    await writes.edit(fork, "pe", expected_version=1, set={"b": "9"})
    await writes.edit(base, "pb", expected_version=1, set={"a": "2", "b": "2"})

    done = await writes.pull(fork, expected_version=2, base_version=2)

    assert (done.version, done.changed) == (3, True)
    assert await _doc(pg_pool, writes.blobs, fork) == {
        "name": "Fork",
        "a": "2",
        "b": "9",
        "c": "1",
    }
    row = _pin_row(pg_pool, fork)
    assert (row["base_id"], row["base_version"], row["own_keys"]) == (base, 2, ["b", "name"])


@respx.mock
async def test_every_process_write_answers_mirror_off(pg_pool: PgPool, tmp_path: Path) -> None:
    writes = _writes(pg_pool, tmp_path, ON)
    listing = respx.get(f"{API}/local-presets/")
    create = respx.post(f"{API}/local-presets/")
    base = await _make(pg_pool, writes.blobs, {"name": "Base", "a": "1"}, kind="process")
    other = await _make(pg_pool, writes.blobs, {"name": "Other", "a": "2"}, kind="process")
    pulled_fork = (await writes.fork(base, "Pulled", "f1")).preset_id
    detached_fork = (await writes.fork(base, "Detached", "f2")).preset_id
    rebased_fork = (await writes.fork(base, "Rebased", "f3")).preset_id
    edited = await writes.edit(base, "e1", expected_version=1, set={"a": "3"})
    restored_fork = (await writes.fork(base, "Restored", "f4")).preset_id
    await writes.edit(restored_fork, "e2", expected_version=1, set={"a": "4"})

    answers = [
        await writes.pull(pulled_fork, expected_version=1, base_version=edited.version),
        await writes.detach(detached_fork, expected_version=1),
        await writes.rebase(rebased_fork, base_id=other, expected_version=1),
        await writes.restore(restored_fork, version=1, expected_version=2),
    ]

    assert [answer.mirror for answer in answers] == ["off"] * 4
    assert not listing.called and not create.called


async def test_a_rebase_onto_another_kind_is_kind_mismatch(pg_pool: PgPool, tmp_path: Path) -> None:
    writes = _writes(pg_pool, tmp_path)
    filament = await _make(pg_pool, writes.blobs, {"name": "Filament", "a": "1"})
    process = await _make(pg_pool, writes.blobs, {"name": "Process", "a": "2"}, kind="process")
    before = (_pin_row(pg_pool, filament), _pin_row(pg_pool, process), writes.blobs.keys())

    onto_process = await _refused(
        writes.rebase(filament, "to-process", base_id=process, expected_version=1)
    )
    onto_filament = await _refused(
        writes.rebase(process, "to-filament", base_id=filament, expected_version=1)
    )

    assert (onto_process.type, onto_filament.type) == ("kind_mismatch", "kind_mismatch")
    assert onto_process.message == (
        f"filament preset {filament} is a filament preset and sb-{process} a process one"
    )
    assert onto_filament.message == (
        f"filament preset {process} is a process preset and sb-{filament} a filament one"
    )
    assert (_pin_row(pg_pool, filament), _pin_row(pg_pool, process), writes.blobs.keys()) == before


async def test_a_fork_to_a_taken_name_is_name_taken(pg_pool: PgPool, tmp_path: Path) -> None:
    """#10093: a fork named as its base, or as any other preset of its kind, is refused."""
    writes = _writes(pg_pool, tmp_path)
    base = await _make(pg_pool, writes.blobs, {"name": "Base", "a": "1"})

    error = await _refused(writes.fork(base, "Base"))

    assert (error.type, error.details) == ("name_taken", (f"sb-{base}",))
    assert _count(pg_pool) == 1
