"""#9991: the list of Bambu's system process presets and the copy of one into ScadBuddy."""

from __future__ import annotations

import json
import shutil
from pathlib import Path
from typing import Any, Literal

import httpx
import pytest
import respx

from scadbuddy.filament.preset_writes import INVALID_INPUT, _ledger_key
from scadbuddy.filament.process_presets import (
    FROM_SYSTEM_ACTIVITY,
    FROM_SYSTEM_ROUTE,
    NO_SYSTEM_PRESETS,
    PROCESS_ACTIVITIES,
    SYSTEM_LIST_ACTIVITY,
    SYSTEM_PRESET_NOT_FOUND,
    PresetFromSystemInput,
    SystemPreset,
    from_system,
    process_preset_activities,
    system_presets,
)
from scadbuddy.filament.sb_presets import FilamentPresetStore
from scadbuddy.slicing.profiles import Kind, Profiles
from scadbuddy.store.local import LocalBlobStore
from tests.conftest import PgPool
from tests.filament.test_preset_writes import API, OFF, ON, _count, _refused
from tests.slicing.conftest import PROFILES

SYSTEM = "0.20mm Standard @BBL H2C"


def _tree() -> Profiles:
    return Profiles(PROFILES)


def _input(name: str = "Mine", system: str = SYSTEM, key: str = "k1") -> PresetFromSystemInput:
    return PresetFromSystemInput(
        kind="process", system_name=system, name=name, actor="ann", idempotency_key=key
    )


async def _copy(
    pool: PgPool,
    blobs: LocalBlobStore,
    profiles: Profiles | None,
    name: str = "Mine",
    system: str = SYSTEM,
    key: str = "k1",
) -> Any:
    return await from_system(pool, blobs, OFF, profiles, _input(name, system, key))


def _unused() -> Any:
    raise AssertionError("nothing is read")


def test_the_system_list_is_the_trees_process_presets() -> None:
    listed = system_presets(_tree())

    names = [p.name for p in listed]
    assert names == sorted(names)
    assert SystemPreset(name=SYSTEM, compatible_printers=["Bambu Lab H2C 0.4 nozzle"]) in listed
    assert "fdm_process_root" not in names


def test_the_system_list_flattens_no_filament_preset(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # A copy of the tree under a root of its own, so no catalogue built by another test
    # answers it.
    root = tmp_path / "profiles"
    shutil.copytree(PROFILES, root)
    read: list[str] = []
    documents = Profiles.documents

    def counted(self: Profiles, kind: Kind) -> dict[str, dict[str, Any]]:
        read.append(kind)
        return documents(self, kind)

    monkeypatch.setattr(Profiles, "documents", counted)

    listed = system_presets(Profiles(root))

    assert "filament" not in read
    assert listed == system_presets(_tree())


def test_the_process_activities_are_registered() -> None:
    served = process_preset_activities(_unused, _unused, _unused, _unused, _unused)

    assert list(served) == list(PROCESS_ACTIVITIES)
    assert PROCESS_ACTIVITIES == (SYSTEM_LIST_ACTIVITY, FROM_SYSTEM_ACTIVITY)


def test_a_copy_keys_on_a_zero_preset_id() -> None:
    assert _ledger_key(_input(key="k"))[0] == "ann\x1fk\x1f0"
    assert FROM_SYSTEM_ROUTE == "POST /filament/presets/from-system"


@pytest.mark.requires_postgres
async def test_without_a_tree_it_is_no_system_presets(pg_pool: PgPool, tmp_path: Path) -> None:
    activities = process_preset_activities(_unused, _unused, _unused, _unused, lambda: None)

    listed = await _refused(activities[SYSTEM_LIST_ACTIVITY]({"kind": "process"}))
    made = await _refused(from_system(pg_pool, LocalBlobStore(tmp_path), OFF, None, _input()))

    assert listed.type == NO_SYSTEM_PRESETS
    assert made.type == NO_SYSTEM_PRESETS


@pytest.mark.requires_postgres
async def test_a_copy_of_a_system_preset_inherits_it(pg_pool: PgPool, tmp_path: Path) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    profiles = _tree()

    written = await _copy(pg_pool, blobs, profiles)

    assert written.version == 1 and written.changed is True and written.mirror == "off"
    with pg_pool.connection() as conn:
        row = conn.execute(
            "SELECT kind, source, blob_key FROM filament_presets WHERE id = %s",
            (written.preset_id,),
        ).fetchone()
        version = conn.execute(
            "SELECT message FROM filament_preset_versions WHERE preset_id = %s",
            (written.preset_id,),
        ).fetchone()
    assert row is not None and version is not None
    assert (row["kind"], row["source"]) == ("process", "manual")
    assert await FilamentPresetStore(pg_pool, lambda: blobs).read(row["blob_key"]) == {
        "name": "Mine",
        "inherits": SYSTEM,
        "compatible_printers": ["Bambu Lab H2C 0.4 nozzle"],
    }
    assert version["message"] == f'Copy "{SYSTEM}" from Bambu Studio {profiles.version}'


@pytest.mark.requires_postgres
async def test_a_repeated_key_makes_one_copy(pg_pool: PgPool, tmp_path: Path) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    before = _count(pg_pool)

    first = await _copy(pg_pool, blobs, _tree())
    again = await _copy(pg_pool, blobs, _tree())

    assert again.preset_id == first.preset_id
    assert _count(pg_pool) == before + 1


@pytest.mark.requires_postgres
async def test_a_replayed_key_answers_its_first_reply_when_the_tree_has_dropped_the_name(
    pg_pool: PgPool, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    first = await _copy(pg_pool, blobs, _tree())
    before = _count(pg_pool)
    monkeypatch.setattr("scadbuddy.filament.process_presets.system_presets", lambda _: [])

    again = await _copy(pg_pool, blobs, _tree())

    assert again.preset_id == first.preset_id
    assert _count(pg_pool) == before


@pytest.mark.requires_postgres
async def test_an_unknown_system_preset_is_system_preset_not_found(
    pg_pool: PgPool, tmp_path: Path
) -> None:
    blobs = LocalBlobStore(tmp_path / "b")

    error = await _refused(_copy(pg_pool, blobs, _tree(), system="No such preset"))

    assert error.type == SYSTEM_PRESET_NOT_FOUND


@pytest.mark.requires_postgres
async def test_a_copy_named_like_its_parent_is_invalid_input(
    pg_pool: PgPool, tmp_path: Path
) -> None:
    error = await _refused(_copy(pg_pool, LocalBlobStore(tmp_path / "b"), _tree(), name=SYSTEM))

    assert error.type == INVALID_INPUT


FILAMENT_SYSTEM = "Bambu PLA Basic @BBL H2C"


@pytest.mark.requires_postgres
@respx.mock
async def test_from_system_copies_a_filament_preset(pg_pool: PgPool, tmp_path: Path) -> None:
    """Ruling 16 of #9992: a copy of a Bambu system filament preset is a ``filament``
    preset over it, and is mirrored as any manual preset."""
    blobs = LocalBlobStore(tmp_path / "blobs")
    respx.get(f"{API}/local-presets/").mock(
        return_value=httpx.Response(200, json={"filament": [], "printer": [], "process": []})
    )
    create = respx.post(f"{API}/local-presets/").mock(
        return_value=httpx.Response(
            200, json={"id": 41, "name": "My PLA", "preset_type": "filament", "source": "local"}
        )
    )
    body = PresetFromSystemInput(
        kind="filament",
        system_name=FILAMENT_SYSTEM,
        name="My PLA",
        actor="ann",
        idempotency_key="f1",
    )

    written = await from_system(pg_pool, blobs, ON, _tree(), body)

    assert (written.version, written.changed, written.mirror) == (1, True, "sent")
    with pg_pool.connection() as conn:
        row = conn.execute(
            "SELECT kind, source, blob_key, bb_preset_id FROM filament_presets WHERE id = %s",
            (written.preset_id,),
        ).fetchone()
    assert row is not None
    assert (row["kind"], row["source"], row["bb_preset_id"]) == ("filament", "manual", 41)
    doc = {
        "name": "My PLA",
        "inherits": FILAMENT_SYSTEM,
        "compatible_printers": ["Bambu Lab H2C 0.4 nozzle"],
    }
    assert await FilamentPresetStore(pg_pool, lambda: blobs).read(row["blob_key"]) == doc
    assert json.loads(create.calls[0].request.content)["setting"] == doc


@pytest.mark.requires_postgres
@pytest.mark.parametrize(
    ("kind", "system"),
    [("filament", "Bambu PLA Basic @base"), ("filament", SYSTEM), ("process", FILAMENT_SYSTEM)],
    ids=["not instantiable", "a process preset", "a filament preset"],
)
async def test_from_system_takes_a_system_preset_of_its_own_kind(
    pg_pool: PgPool, tmp_path: Path, kind: Literal["filament", "process"], system: str
) -> None:
    body = PresetFromSystemInput(
        kind=kind, system_name=system, name="Mine", actor="ann", idempotency_key="k"
    )

    error = await _refused(from_system(pg_pool, LocalBlobStore(tmp_path / "b"), OFF, _tree(), body))

    assert error.type == SYSTEM_PRESET_NOT_FOUND


async def test_a_copy_to_a_taken_name_is_name_taken(pg_pool: PgPool, tmp_path: Path) -> None:
    """#10093: a name names one preset of its kind."""
    blobs = LocalBlobStore(tmp_path / "blobs")
    first = await _copy(pg_pool, blobs, _tree(), name="Mine", key="k1")

    error = await _refused(_copy(pg_pool, blobs, _tree(), name="Mine", key="k2"))

    assert (error.type, error.details) == ("name_taken", (f"sb-{first.preset_id}",))
    assert _count(pg_pool) == 1
