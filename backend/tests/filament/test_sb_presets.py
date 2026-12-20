"""ScadBuddy's own filament presets (#7176): the store, the ``sb-`` ref's foreign key,
adoption of the bindings that name a Bambuddy local preset, and the refresh of a preset
Bambuddy owns."""

from __future__ import annotations

import asyncio
import contextlib
import itertools
import json
import logging
from collections.abc import AsyncIterator, Collection
from pathlib import Path
from typing import Any
from uuid import UUID

import pytest
from psycopg import errors
from psycopg.types.json import Jsonb

from scadbuddy.bambuddy.models import LocalPresetDetail
from scadbuddy.filament import sb_presets
from scadbuddy.filament.bb_sync_results import reset_links
from scadbuddy.filament.models import TypePreset
from scadbuddy.filament.preset_forks import ForkPin
from scadbuddy.filament.sb_presets import (
    NAME_TRIES,
    UNREAD_INSTANCE,
    Conn,
    FilamentPresetStore,
    NamedDocuments,
    NameTakenError,
    adopt_held,
    bambuddy_refs_on,
    chain_on,
    create_on,
    document_bytes,
    fork_height_on,
    import_presets,
    keep_document,
    named_document,
    refresh_bambuddy,
    version_on,
)
from scadbuddy.filament.types import PresetUnknownError, SpoolTypeStore
from scadbuddy.library.settings_store import StoredSettings
from scadbuddy.slicing.own_presets import PresetKind, sb_id, sb_ref
from scadbuddy.store.local import LocalBlobStore
from tests.conftest import PgPool
from tests.filament.test_bambuddy_pull import _filament
from tests.filament.test_types import _body

pytestmark = pytest.mark.requires_postgres


def _doc(name: str, low: str = "210", **over: Any) -> dict[str, Any]:
    return {
        "name": name,
        "inherits": "",
        "filament_type": ["PLA"],
        "default_filament_colour": ["#FFFFFF"],
        "compatible_printers": ["Bambu Lab H2C 0.4 nozzle"],
        "nozzle_temperature_range_low": [low],
        **over,
    }


def _held(bb_id: int, name: str, stamp: str | None, **over: Any) -> LocalPresetDetail:
    return LocalPresetDetail(
        id=bb_id,
        name=name,
        preset_type="filament",
        source="orcaslicer",
        updated_at=stamp,
        setting=_doc(name, **over),
    )


class MemoryPresets:
    """`sb_presets.PresetSource` in memory: Bambuddy's local presets as a read answers
    them."""

    def __init__(self) -> None:
        self.presets: dict[int, LocalPresetDetail] = {}

    async def keep(self, detail: LocalPresetDetail) -> None:
        self.presets[detail.id] = detail

    async def stamps(self) -> dict[int, str | None]:
        return {bb_id: p.updated_at for bb_id, p in self.presets.items()}

    async def documents(self, ids: Collection[int]) -> dict[int, LocalPresetDetail]:
        return {i: self.presets[i] for i in ids if i in self.presets}


def _bind(pool: PgPool, type_id: UUID, ref: str, nozzle: str = "0.4") -> None:
    SpoolTypeStore(pool).set_presets(
        type_id,
        [
            TypePreset(
                type_id=type_id,
                printer_model="H2C",
                nozzle_diameter=nozzle,
                slicer_filament=ref,
                slicer_filament_name="shown",
            )
        ],
        actor="ann",
    )


def _type(pool: PgPool, code: str) -> UUID:
    return SpoolTypeStore(pool).create(_body(pool, code=code, tdfp_id=30173)).id


def _bindings(pool: PgPool, type_id: UUID) -> list[tuple[str, int | None]]:
    with pool.connection() as conn:
        rows = conn.execute(
            "SELECT slicer_filament, preset_id FROM filament_spool_type_presets"
            " WHERE type_id = %s ORDER BY nozzle_diameter",
            (type_id,),
        ).fetchall()
    return [(row["slicer_filament"], row["preset_id"]) for row in rows]


def test_a_type_or_spool_naming_no_such_preset_is_refused(pg_pool: PgPool) -> None:
    """A 422 on the routes (`api/filament.py` `_TYPE_REFUSED`, `_SPOOL_REFUSED`)."""
    type_id = _type(pg_pool, "PLA-X")
    with pytest.raises(PresetUnknownError):
        _bind(pg_pool, type_id, "sb-404")
    assert _bindings(pg_pool, type_id) == []


def test_refs_read_only_the_sb_form() -> None:
    assert sb_ref(12) == "sb-12"
    assert sb_id("sb-12") == 12
    for other in ("12", "sb-0", "sb-", "sb-01", "SB-1", "GFA00", None, "sb-1x"):
        assert sb_id(other) is None


async def test_a_binding_names_only_a_preset_that_exists(pg_pool: PgPool, tmp_path: Path) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    type_id = _type(pg_pool, "PLA-A")
    with pytest.raises(errors.ForeignKeyViolation), pg_pool.connection() as conn:
        conn.execute(
            "INSERT INTO filament_spool_type_presets (type_id, printer_model,"
            " nozzle_diameter, slicer_filament) VALUES (%s, 'H2C', '0.4', 'sb-77')",
            (type_id,),
        )
    doc = _doc("Made")
    key, sha256 = await keep_document(blobs, document_bytes(doc))
    with pg_pool.connection() as conn, conn.transaction():
        made = create_on(
            conn, name="Made", source="manual", key=key, sha256=sha256, doc=doc, made_by="t"
        )
    _bind(pg_pool, type_id, sb_ref(made))
    assert _bindings(pg_pool, type_id) == [(sb_ref(made), made)]
    store = FilamentPresetStore(pg_pool, lambda: blobs)
    rows = await store.rows()
    assert [(r.id, r.filament_type, r.filament_colour, r.compatible_printers) for r in rows] == [
        (made, "PLA", "#FFFFFF", ["Bambu Lab H2C 0.4 nozzle"])
    ]
    assert await store.documents([made, 999]) == {made: doc}


class _SlowBlobs(LocalBlobStore):
    """A store whose every read waits, counting how many are under way at once."""

    def __init__(self, root: Path) -> None:
        super().__init__(root)
        self.reading = 0
        self.most = 0

    async def read_file(self, key: str, name: str) -> bytes | None:
        self.reading += 1
        self.most = max(self.most, self.reading)
        try:
            await asyncio.sleep(0.01)
            return await super().read_file(key, name)
        finally:
            self.reading -= 1


async def test_documents_are_read_at_once_up_to_the_bound(pg_pool: PgPool, tmp_path: Path) -> None:
    """A catalogue's first build asks for every preset (prod trace
    6b77b64b35685cae2db4bf13074d41da: 123 cold reads one after another, 65 s): the store
    reads them `DOCUMENT_READS` at a time, never one by one, never all at once."""
    blobs = _SlowBlobs(tmp_path / "blobs")
    docs: dict[int, dict[str, Any]] = {}
    for n in range(sb_presets.DOCUMENT_READS * 2 + 1):
        doc = _doc(f"P{n}")
        key, sha256 = await keep_document(blobs, document_bytes(doc))
        with pg_pool.connection() as conn, conn.transaction():
            made = create_on(
                conn, name=f"P{n}", source="manual", key=key, sha256=sha256, doc=doc, made_by="t"
            )
        docs[made] = doc
    store = FilamentPresetStore(pg_pool, lambda: blobs)
    assert await store.documents([*docs, 999]) == docs
    assert blobs.most == sb_presets.DOCUMENT_READS


class _FailingBlobs(LocalBlobStore):
    """A store whose first read fails and whose other reads wait, counting the ones that finish."""

    def __init__(self, root: Path) -> None:
        super().__init__(root)
        self.first = True
        self.finished = 0

    async def read_file(self, key: str, name: str) -> bytes | None:
        if self.first:
            self.first = False
            raise OSError("blob store down")
        await asyncio.sleep(0.2)
        self.finished += 1
        return await super().read_file(key, name)


async def test_a_failed_document_read_cancels_the_other_reads(
    pg_pool: PgPool, tmp_path: Path
) -> None:
    blobs = _FailingBlobs(tmp_path / "blobs")
    ids: list[int] = []
    for n in range(sb_presets.DOCUMENT_READS * 2):
        doc = _doc(f"P{n}")
        key, sha256 = await keep_document(blobs, document_bytes(doc))
        with pg_pool.connection() as conn, conn.transaction():
            ids.append(
                create_on(
                    conn,
                    name=f"P{n}",
                    source="manual",
                    key=key,
                    sha256=sha256,
                    doc=doc,
                    made_by="t",
                )
            )
    store = FilamentPresetStore(pg_pool, lambda: blobs)
    with pytest.raises(OSError, match="blob store down"):
        await store.documents(ids)
    await asyncio.sleep(0.4)
    assert blobs.finished == 0


async def test_a_new_document_is_a_new_version_of_the_same_preset(
    pg_pool: PgPool, tmp_path: Path
) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    first = _doc("P")
    key, sha256 = await keep_document(blobs, document_bytes(first))
    with pg_pool.connection() as conn, conn.transaction():
        made = create_on(
            conn, name="P", source="manual", key=key, sha256=sha256, doc=first, made_by="t"
        )
        assert (
            version_on(
                conn, made, name="P", key=key, sha256=sha256, doc=first, made_by="t", fork=None
            )
            is None
        )
    second = _doc("P", low="205")
    key2, sha2 = await keep_document(blobs, document_bytes(second))
    with pg_pool.connection() as conn, conn.transaction():
        assert (
            version_on(
                conn, made, name="P", key=key2, sha256=sha2, doc=second, made_by="t", fork=None
            )
            == 2
        )
    store = FilamentPresetStore(pg_pool, lambda: blobs)
    got = store.get(made)
    assert got is not None and (got.version, got.sha256) == (2, sha2)
    assert await store.documents([made]) == {made: second}
    with pg_pool.connection() as conn:
        holds = conn.execute(
            "SELECT key, holder_id FROM blob_refs WHERE holder_kind = 'filament_preset'"
            " ORDER BY holder_id"
        ).fetchall()
    # The old version's blob stays held, so it stays readable.
    assert [(h["key"], h["holder_id"]) for h in holds] == [(key, f"{made}:1"), (key2, f"{made}:2")]


async def test_adoption_turns_bambuddy_ids_into_scadbuddy_presets(
    pg_pool: PgPool, tmp_path: Path
) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    held = MemoryPresets()
    fetched_type = _type(pg_pool, "PLA-F")
    person_type = _type(pg_pool, "PLA-P")
    unheld_type = _type(pg_pool, "PLA-U")
    await held.keep(_held(141, "SUNLU Silk @H2C", "2026-11-23T01:00:00"))
    await held.keep(_held(7, "Mine", "2026-11-20T01:00:00"))
    _bind(pg_pool, fetched_type, "141")
    _bind(pg_pool, person_type, "7")
    _bind(pg_pool, unheld_type, "300")
    with pg_pool.connection() as conn:
        run = conn.execute(
            "INSERT INTO filament_profile_fetches (type_id, tdfp_id, files, status)"
            " VALUES (%s, 30173, %s, 'imported') RETURNING id",
            (
                fetched_type,
                Jsonb(
                    {"H2C": {"0.4": {"key": "k", "name": "n", "sha256": "s", "preset_id": "141"}}}
                ),
            ),
        ).fetchone()
    assert run is not None

    assert await adopt_held(pg_pool, blobs, held) == 2
    assert await adopt_held(pg_pool, blobs, held) == 0

    store = FilamentPresetStore(pg_pool, lambda: blobs)
    by_bb = {p.bb_preset_id: p for p in store.all()}
    fetched, person = by_bb[141], by_bb[7]
    assert (fetched.source, fetched.type_id, fetched.printer_model, fetched.nozzle_diameter) == (
        "3dfp",
        fetched_type,
        "H2C",
        "0.4",
    )
    assert (fetched.fetch_run_id, fetched.tdfp_id) == (run["id"], 30173)
    assert (person.source, person.type_id, person.bb_updated_at) == (
        "bambuddy",
        None,
        "2026-11-20T01:00:00",
    )
    # Bambuddy holds the document it came from: the mirror is in step.
    assert fetched.mirrored_sha256 == fetched.sha256
    assert _bindings(pg_pool, fetched_type) == [(sb_ref(fetched.id), fetched.id)]
    assert _bindings(pg_pool, person_type) == [(sb_ref(person.id), person.id)]
    # Not in Bambuddy's answer: left, still Bambuddy's id.
    assert _bindings(pg_pool, unheld_type) == [("300", None)]
    assert (await store.documents([person.id]))[person.id] == _doc("Mine")
    # A binding that names it again later (the pull) is moved to the same preset.
    later = _type(pg_pool, "PLA-L")
    _bind(pg_pool, later, "7")
    assert await adopt_held(pg_pool, blobs, held) == 0
    assert _bindings(pg_pool, later) == [(sb_ref(person.id), person.id)]
    with pg_pool.connection() as conn:
        assert bambuddy_refs_on(conn, [sb_ref(person.id), "GFA00", "sb-999"]) == {
            sb_ref(person.id): "7",
            "sb-999": None,
        }


async def test_one_preset_that_cannot_be_adopted_never_stops_the_rest(
    pg_pool: PgPool, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A Bambuddy local preset whose row ScadBuddy refuses keeps its bindings' Bambuddy
    id; the ids after it are still adopted."""
    blobs = LocalBlobStore(tmp_path / "blobs")
    held = MemoryPresets()
    refused, kept = _type(pg_pool, "PLA-R"), _type(pg_pool, "PLA-K")
    await held.keep(_held(5, "Refused", "2026-11-20T01:00:00"))
    await held.keep(_held(9, "Kept", "2026-11-20T01:00:00"))
    _bind(pg_pool, refused, "5")
    _bind(pg_pool, kept, "9")
    real = sb_presets._adopt_one

    def refusing(pool: Any, detail: LocalPresetDetail, *args: Any) -> bool:
        if detail.id == 5:
            raise errors.CheckViolation("name too long")
        return real(pool, detail, *args)

    monkeypatch.setattr(sb_presets, "_adopt_one", refusing)
    assert await adopt_held(pg_pool, blobs, held) == 1
    assert _bindings(pg_pool, refused) == [("5", None)]
    [(ref, _)] = _bindings(pg_pool, kept)
    assert sb_id(ref) is not None


async def test_a_bambuddy_edit_is_a_new_version_of_its_preset(
    pg_pool: PgPool, tmp_path: Path
) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    held = MemoryPresets()
    type_id = _type(pg_pool, "PLA-B")
    await held.keep(_held(7, "Mine", "2026-11-20T01:00:00"))
    _bind(pg_pool, type_id, "7")
    await adopt_held(pg_pool, blobs, held)
    store = FilamentPresetStore(pg_pool, lambda: blobs)
    (preset,) = store.all()
    assert await refresh_bambuddy(pg_pool, blobs, held) == 0

    await held.keep(_held(7, "Mine", "2026-11-23T02:00:00", low="205"))
    assert await refresh_bambuddy(pg_pool, blobs, held) == 1
    now = store.get(preset.id)
    assert now is not None
    assert (now.version, now.bb_updated_at) == (2, "2026-11-23T02:00:00")
    assert now.mirrored_sha256 == now.sha256
    doc = (await store.documents([preset.id]))[preset.id]
    assert doc["nozzle_temperature_range_low"] == ["205"]
    # A moved stamp with the same document makes no version.
    await held.keep(_held(7, "Mine", "2026-11-23T03:00:00", low="205"))
    assert await refresh_bambuddy(pg_pool, blobs, held) == 0
    again = store.get(preset.id)
    assert again is not None and (again.version, again.bb_updated_at) == (2, "2026-11-23T03:00:00")


async def test_a_preset_with_no_stamp_writes_no_blob_while_unchanged(
    pg_pool: PgPool, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A preset Bambuddy sent with no ``updated_at`` is read at every refresh; its
    unchanged document keeps no new blob, and a changed one is a new version."""
    blobs = LocalBlobStore(tmp_path / "blobs")
    held = MemoryPresets()
    await held.keep(_held(8, "Stampless", None))
    _bind(pg_pool, _type(pg_pool, "PLA-N"), "8")
    await adopt_held(pg_pool, blobs, held)
    store = FilamentPresetStore(pg_pool, lambda: blobs)
    (preset,) = store.all()

    kept: list[bytes] = []
    real = sb_presets.keep_document

    async def counting(store_: Any, body: bytes) -> tuple[str, str]:
        kept.append(body)
        return await real(store_, body)

    monkeypatch.setattr(sb_presets, "keep_document", counting)
    assert await refresh_bambuddy(pg_pool, blobs, held) == 0
    assert kept == []

    await held.keep(_held(8, "Stampless", None, low="200"))
    assert await refresh_bambuddy(pg_pool, blobs, held) == 1
    now = store.get(preset.id)
    assert now is not None and now.version == 2
    assert len(kept) == 1


async def test_another_bambuddys_preset_is_never_refreshed_or_reused(
    pg_pool: PgPool, tmp_path: Path
) -> None:
    """After the Bambuddy URL changes, the configured Bambuddy's id 7 is another preset: the old
    Bambuddy's preset 7 takes no version from it, and a binding naming 7 gets a preset of
    its own."""
    blobs = LocalBlobStore(tmp_path / "blobs")
    held = MemoryPresets()
    doc = _doc("Old seven")
    key, sha256 = await keep_document(blobs, document_bytes(doc))
    with pg_pool.connection() as conn, conn.transaction():
        old = create_on(
            conn,
            name="Old seven",
            source="bambuddy",
            key=key,
            sha256=sha256,
            doc=doc,
            made_by="t",
            bb_preset_id=7,
            bb_instance="0ld0ld0ld0ld",
            bb_updated_at="2026-11-20T01:00:00",
        )
    await held.keep(_held(7, "New seven", "2026-11-23T01:00:00", low="190"))
    assert await refresh_bambuddy(pg_pool, blobs, held, "n3wn3wn3wn3w") == 0
    store = FilamentPresetStore(pg_pool, lambda: blobs)
    before = store.get(old)
    assert before is not None and before.version == 1

    type_id = _type(pg_pool, "PLA-I")
    _bind(pg_pool, type_id, "7")
    assert await adopt_held(pg_pool, blobs, held, "n3wn3wn3wn3w") == 1
    [(ref, _)] = _bindings(pg_pool, type_id)
    made = store.get(sb_id(ref) or 0)
    assert made is not None and made.id != old
    assert (made.name, made.bb_instance) == ("New seven", "n3wn3wn3wn3w")


async def test_an_adopted_id_records_the_links_instance(pg_pool: PgPool, tmp_path: Path) -> None:
    """A preset's Bambuddy id is a link (#7176): when presets are the only links, the
    adoption records their Bambuddy, so a URL change later waits for a reset."""
    blobs = LocalBlobStore(tmp_path / "blobs")
    held = MemoryPresets()
    await held.keep(_held(7, "Mine", "2026-11-20T01:00:00"))
    _bind(pg_pool, _type(pg_pool, "PLA-R"), "7")
    assert await adopt_held(pg_pool, blobs, held, "a1b2c3d4e5f6") == 1
    with pg_pool.connection() as conn:
        state = conn.execute("SELECT instance FROM filament_bb_sync_state").fetchone()
    assert state is not None and state["instance"] == "a1b2c3d4e5f6"


async def test_a_scadbuddy_owned_preset_is_never_read_back(pg_pool: PgPool, tmp_path: Path) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    held = MemoryPresets()
    doc = _doc("Ours")
    key, sha256 = await keep_document(blobs, document_bytes(doc))
    with pg_pool.connection() as conn, conn.transaction():
        made = create_on(
            conn,
            name="Ours",
            source="3dfp",
            key=key,
            sha256=sha256,
            doc=doc,
            made_by="t",
            bb_preset_id=50,
            bb_updated_at="2026-11-20T01:00:00",
        )
    await held.keep(_held(50, "Ours", "2026-11-23T01:00:00", low="190"))
    assert await refresh_bambuddy(pg_pool, blobs, held) == 0
    store = FilamentPresetStore(pg_pool, lambda: blobs)
    assert json.dumps((await store.documents([made]))[made]) == json.dumps(doc)


async def test_own_rows_give_a_bambuddy_id_only_of_the_configured_bambuddy(
    pg_pool: PgPool, tmp_path: Path
) -> None:
    """#7223: two presets hold id 7, one per Bambuddy. The native catalogue maps a
    Bambuddy id to a preset, so a row gives the id only when it is of the configured
    Bambuddy (or of an unrecorded one), whatever the links record."""
    blobs = LocalBlobStore(tmp_path / "blobs")
    for name, instance in (("Old", "0ld0ld0ld0ld"), ("New", "n3wn3wn3wn3w"), ("Bare", None)):
        doc = _doc(name)
        key, sha256 = await keep_document(blobs, document_bytes(doc))
        with pg_pool.connection() as conn, conn.transaction():
            create_on(
                conn,
                name=name,
                source="bambuddy",
                key=key,
                sha256=sha256,
                doc=doc,
                made_by="t",
                bb_preset_id=7,
                bb_instance=instance,
            )

    store = FilamentPresetStore(pg_pool, lambda: blobs, lambda: "n3wn3wn3wn3w")
    # Before a reset (links of the old Bambuddy) and after it (none recorded).
    for recorded in ("0ld0ld0ld0ld", None):
        with pg_pool.connection() as conn:
            conn.execute("UPDATE filament_bb_sync_state SET instance = %s", (recorded,))
        assert {r.name: r.bb_preset_id for r in await store.rows()} == {
            "Old": None,
            "New": 7,
            "Bare": 7,
        }
    unconfigured = FilamentPresetStore(pg_pool, lambda: blobs, lambda: None)
    assert {r.bb_preset_id for r in await unconfigured.rows()} == {7}
    assert {r.bb_preset_id for r in await FilamentPresetStore(pg_pool, lambda: blobs).rows()} == {7}
    # #11080: an unread Bambuddy URL gives no recorded instance's id, only the bare one.
    unread = FilamentPresetStore(pg_pool, lambda: blobs, lambda: UNREAD_INSTANCE)
    assert {r.name: r.bb_preset_id for r in await unread.rows()} == {
        "Old": None,
        "New": None,
        "Bare": 7,
    }


async def test_a_reset_strips_the_old_bambuddys_ids_from_fetch_runs(
    pg_pool: PgPool, tmp_path: Path
) -> None:
    """#7223: an old profile-fetch run's ``preset_id`` names the Bambuddy of its time. A
    reset that deletes the links strips those ids, so the new Bambuddy's id 141 never
    matches the run, and the adopted preset stays a ``bambuddy`` one."""
    blobs = LocalBlobStore(tmp_path / "blobs")
    held = MemoryPresets()
    kind = _type(pg_pool, "PLA-F")
    await held.keep(_held(141, "SUNLU Silk @H2C", "2026-11-23T01:00:00"))
    _bind(pg_pool, kind, "141")
    with pg_pool.connection() as conn:
        conn.execute(
            "INSERT INTO filament_profile_fetches (type_id, tdfp_id, files, status)"
            " VALUES (%s, 30173, %s, 'imported')",
            (
                kind,
                Jsonb(
                    {"H2C": {"0.4": {"key": "k", "name": "n", "sha256": "s", "preset_id": "141"}}}
                ),
            ),
        )
        conn.execute("UPDATE filament_bb_sync_state SET instance = '0ld0ld0ld0ld'")
    reset_links(_filament(pg_pool), "0ld0ld0ld0ld", "n3wn3wn3wn3w", None, expect_kept=False)
    with pg_pool.connection() as conn:
        row = conn.execute("SELECT files FROM filament_profile_fetches").fetchone()
    assert row is not None
    files: Any = row["files"]
    assert files == {"H2C": {"0.4": {"key": "k", "name": "n", "sha256": "s"}}}
    assert await adopt_held(pg_pool, blobs, held, "n3wn3wn3wn3w") == 1
    (made,) = FilamentPresetStore(pg_pool, lambda: blobs).all()
    assert (made.source, made.type_id) == ("bambuddy", None)


async def _made(
    conn: Conn,
    blobs: LocalBlobStore,
    name: str,
    fork: ForkPin | None = None,
    kind: PresetKind = "filament",
) -> tuple[int, str, str]:
    """A new manual preset (a fork of ``fork``'s base with it, of ``kind``); its id, blob
    key and sha256."""
    doc = _doc(name)
    key, sha256 = await keep_document(blobs, document_bytes(doc))
    made = create_on(
        conn,
        name=name,
        source="manual",
        key=key,
        sha256=sha256,
        doc=doc,
        made_by="t",
        fork=fork,
        kind=kind,
    )
    return made, key, sha256


async def _new_version(
    conn: Conn, blobs: LocalBlobStore, preset_id: int, name: str, pulled: bool = False
) -> int | None:
    """A new version of ``preset_id`` with another document, and no pin."""
    doc = _doc(name)
    key, sha256 = await keep_document(blobs, document_bytes(doc))
    return version_on(
        conn,
        preset_id,
        name=name,
        key=key,
        sha256=sha256,
        doc=doc,
        made_by="t",
        fork=None,
        pulled=pulled,
    )


def _pins(conn: Conn, preset_id: int) -> list[tuple[Any, ...]]:
    """The row's pin, then each version's, in version order."""
    row = conn.execute(
        "SELECT base_id, base_version, own_keys FROM filament_presets WHERE id = %s",
        (preset_id,),
    ).fetchone()
    assert row is not None
    versions = conn.execute(
        "SELECT version, base_id, base_version, own_keys, pulled"
        " FROM filament_preset_versions WHERE preset_id = %s ORDER BY version",
        (preset_id,),
    ).fetchall()
    return [tuple(row.values()), *(tuple(v.values()) for v in versions)]


async def test_a_fork_is_made_with_its_pin(pg_pool: PgPool, tmp_path: Path) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    with pg_pool.connection() as conn, conn.transaction():
        base, _, _ = await _made(conn, blobs, "Base")
        fork, _, _ = await _made(conn, blobs, "Fork", ForkPin.of(base, 1, []))
        assert _pins(conn, fork) == [(base, 1, ["name"]), (1, base, 1, ["name"], False)]
        assert _pins(conn, base) == [(None, None, None), (1, None, None, None, False)]
    got = FilamentPresetStore(pg_pool, lambda: blobs).get(fork)
    assert got is not None and (got.base_id, got.base_version, got.own_keys) == (
        base,
        1,
        ["name"],
    )


async def test_a_new_pin_with_the_same_document_is_a_new_version(
    pg_pool: PgPool, tmp_path: Path
) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    with pg_pool.connection() as conn, conn.transaction():
        base, _, _ = await _made(conn, blobs, "Base")
        fork, key, sha256 = await _made(conn, blobs, "Fork", ForkPin.of(base, 1, []))
        doc = _doc("Fork")
        assert (
            version_on(
                conn, fork, name="Fork", key=key, sha256=sha256, doc=doc, made_by="t", fork=None
            )
            == 2
        )
        assert _pins(conn, fork) == [
            (None, None, None),
            (1, base, 1, ["name"], False),
            (2, None, None, None, False),
        ]


async def test_the_same_document_and_pin_is_no_version(pg_pool: PgPool, tmp_path: Path) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    with pg_pool.connection() as conn, conn.transaction():
        base, _, _ = await _made(conn, blobs, "Base")
        pin = ForkPin.of(base, 1, ["nozzle_temperature_range_low"])
        fork, key, sha256 = await _made(conn, blobs, "Fork", pin)
        doc = _doc("Fork")
        assert (
            version_on(
                conn, fork, name="Fork", key=key, sha256=sha256, doc=doc, made_by="t", fork=pin
            )
            is None
        )
        assert _pins(conn, fork)[0] == (base, 1, ["name", "nozzle_temperature_range_low"])
        assert len(_pins(conn, fork)) == 2


@pytest.mark.parametrize(
    ("version", "keys"), [(2, ["name"]), (1, ["name", "nozzle_temperature_range_low"])]
)
async def test_a_changed_pin_alone_is_a_new_version(
    pg_pool: PgPool, tmp_path: Path, version: int, keys: list[str]
) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    with pg_pool.connection() as conn, conn.transaction():
        base, _, _ = await _made(conn, blobs, "Base")
        await _new_version(conn, blobs, base, "Base two")
        fork, key, sha256 = await _made(conn, blobs, "Fork", ForkPin.of(base, 1, []))
        assert (
            version_on(
                conn,
                fork,
                name="Fork",
                key=key,
                sha256=sha256,
                doc=_doc("Fork"),
                made_by="t",
                fork=ForkPin.of(base, version, keys),
            )
            == 2
        )
        assert _pins(conn, fork)[0] == (base, version, keys)


async def test_a_pin_without_name_is_refused(pg_pool: PgPool, tmp_path: Path) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    with pg_pool.connection() as conn, conn.transaction():
        base, _, _ = await _made(conn, blobs, "Base")
    with pytest.raises(errors.CheckViolation), pg_pool.connection() as conn:
        await _made(conn, blobs, "Fork", ForkPin(base, 1, ("nozzle_temperature_range_low",)))


async def test_a_pulled_version_is_a_fork_version(pg_pool: PgPool, tmp_path: Path) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    with pg_pool.connection() as conn, conn.transaction():
        base, _, _ = await _made(conn, blobs, "Base")
    with pytest.raises(errors.CheckViolation), pg_pool.connection() as conn:
        await _new_version(conn, blobs, base, "Base two", pulled=True)


async def test_a_fork_cannot_pin_a_version_its_base_lacks(pg_pool: PgPool, tmp_path: Path) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    with pg_pool.connection() as conn, conn.transaction():
        base, _, _ = await _made(conn, blobs, "Base")
    with pytest.raises(errors.ForeignKeyViolation), pg_pool.connection() as conn:
        await _made(conn, blobs, "Fork", ForkPin.of(base, 9, []))


async def test_a_base_with_forks_cannot_be_deleted(pg_pool: PgPool, tmp_path: Path) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    with pg_pool.connection() as conn, conn.transaction():
        base, _, _ = await _made(conn, blobs, "Base")
        await _made(conn, blobs, "Fork", ForkPin.of(base, 1, []))
    with pytest.raises(errors.ForeignKeyViolation), pg_pool.connection() as conn:
        conn.execute("DELETE FROM filament_presets WHERE id = %s", (base,))


async def test_a_pinned_base_version_cannot_be_deleted(pg_pool: PgPool, tmp_path: Path) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    with pg_pool.connection() as conn, conn.transaction():
        base, _, _ = await _made(conn, blobs, "Base")
        await _made(conn, blobs, "Fork", ForkPin.of(base, 1, []))
    with pytest.raises(errors.ForeignKeyViolation), pg_pool.connection() as conn:
        conn.execute(
            "DELETE FROM filament_preset_versions WHERE preset_id = %s AND version = 1", (base,)
        )


async def test_a_fork_is_manual(pg_pool: PgPool, tmp_path: Path) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    with pg_pool.connection() as conn, conn.transaction():
        base, _, _ = await _made(conn, blobs, "Base")
        fork, _, _ = await _made(conn, blobs, "Fork", ForkPin.of(base, 1, []))
    with pytest.raises(errors.CheckViolation), pg_pool.connection() as conn:
        conn.execute("UPDATE filament_presets SET source = '3dfp' WHERE id = %s", (fork,))


async def test_the_chain_and_the_height(pg_pool: PgPool, tmp_path: Path) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    with pg_pool.connection() as conn, conn.transaction():
        a, _, _ = await _made(conn, blobs, "A")
        b, _, _ = await _made(conn, blobs, "B", ForkPin.of(a, 1, []))
        c, _, _ = await _made(conn, blobs, "C", ForkPin.of(b, 1, []))
        assert chain_on(conn, c) == [c, b, a]
        assert chain_on(conn, a) == [a]
        assert fork_height_on(conn, a) == 2
        assert fork_height_on(conn, b) == 1
        assert fork_height_on(conn, c) == 0


async def test_a_preset_is_a_filament_preset_unless_made_a_process_one(
    pg_pool: PgPool, tmp_path: Path
) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    with pg_pool.connection() as conn, conn.transaction():
        filament, _, _ = await _made(conn, blobs, "F")
        process, _, _ = await _made(conn, blobs, "P", kind="process")
    store = FilamentPresetStore(pg_pool, lambda: blobs)
    assert {p.id: p.kind for p in store.all()} == {filament: "filament", process: "process"}
    assert {r.id: r.kind for r in await store.rows()} == {
        filament: "filament",
        process: "process",
    }


@pytest.mark.parametrize(
    "column, value",
    [("source", "'3dfp'"), ("type_id", "TYPE"), ("bb_preset_id", "7")],
)
async def test_a_process_preset_is_manual_with_no_type_or_bambuddy_id(
    pg_pool: PgPool, tmp_path: Path, column: str, value: str
) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    with pg_pool.connection() as conn, conn.transaction():
        process, _, _ = await _made(conn, blobs, "P", kind="process")
    if value == "TYPE":
        value = f"'{_type(pg_pool, 'PLA-K')}'"
    with pytest.raises(errors.CheckViolation) as caught, pg_pool.connection() as conn:
        conn.execute(f"UPDATE filament_presets SET {column} = {value} WHERE id = %s", (process,))
    assert caught.value.diag.constraint_name == "filament_presets_process_manual"


async def test_a_fork_is_of_its_bases_kind(pg_pool: PgPool, tmp_path: Path) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    with pg_pool.connection() as conn, conn.transaction():
        base, _, _ = await _made(conn, blobs, "Base")
        process_base, _, _ = await _made(conn, blobs, "PBase", kind="process")
    with (
        pytest.raises(errors.ForeignKeyViolation),
        pg_pool.connection() as conn,
        conn.transaction(),
    ):
        await _made(conn, blobs, "PFork", ForkPin.of(base, 1, []), kind="process")
    with pg_pool.connection() as conn, conn.transaction():
        await _made(conn, blobs, "PFork", ForkPin.of(process_base, 1, []), kind="process")


async def test_a_binding_cannot_name_a_process_preset(pg_pool: PgPool, tmp_path: Path) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    with pg_pool.connection() as conn, conn.transaction():
        process, _, _ = await _made(conn, blobs, "P", kind="process")
    type_id = _type(pg_pool, "PLA-Q")
    with pytest.raises(PresetUnknownError):
        _bind(pg_pool, type_id, sb_ref(process))
    assert _bindings(pg_pool, type_id) == []


async def test_documents_read_only_the_kind_asked(pg_pool: PgPool, tmp_path: Path) -> None:
    blobs = LocalBlobStore(tmp_path / "blobs")
    with pg_pool.connection() as conn, conn.transaction():
        filament, _, _ = await _made(conn, blobs, "F")
        process, _, _ = await _made(conn, blobs, "P", kind="process")
    store = FilamentPresetStore(pg_pool, lambda: blobs)
    assert set(await store.documents([filament, process])) == {filament}
    assert set(await store.documents([filament, process], "process")) == {process}


async def test_an_adoption_to_a_taken_name_is_refused(pg_pool: PgPool, tmp_path: Path) -> None:
    """#10093: a Bambuddy local preset named as one of ScadBuddy's own is not adopted; its
    bindings keep Bambuddy's id, and the ids after it are still adopted."""
    blobs = LocalBlobStore(tmp_path / "blobs")
    with pg_pool.connection() as conn, conn.transaction():
        own, _, _ = await _made(conn, blobs, "Inland Blue @H2C")
    held = MemoryPresets()
    taken, kept = _type(pg_pool, "PLA-T"), _type(pg_pool, "PLA-K")
    await held.keep(_held(5, "Inland Blue @H2C", "2026-11-20T01:00:00"))
    await held.keep(_held(9, "Kept", "2026-11-20T01:00:00"))
    _bind(pg_pool, taken, "5")
    _bind(pg_pool, kept, "9")

    assert await adopt_held(pg_pool, blobs, held) == 1

    assert _bindings(pg_pool, taken) == [("5", None)]
    [(ref, _)] = _bindings(pg_pool, kept)
    assert sb_id(ref) not in (None, own)
    names = [p.name for p in FilamentPresetStore(pg_pool, lambda: blobs).all()]
    assert sorted(names) == ["Inland Blue @H2C", "Kept"]


async def test_a_version_cannot_take_a_name_another_preset_has(
    pg_pool: PgPool, tmp_path: Path
) -> None:
    """#10096: `version_on` refuses a new name that another preset of the kind has; a
    process preset's name does not hold a filament preset's."""
    blobs = LocalBlobStore(tmp_path / "blobs")
    with pg_pool.connection() as conn, conn.transaction():
        taken, _, _ = await _made(conn, blobs, "Taken")
        mine, _, _ = await _made(conn, blobs, "Mine")
        with pytest.raises(NameTakenError) as refused:
            await _new_version(conn, blobs, mine, "Taken")
        assert refused.value.holder == taken
        await _made(conn, blobs, "Process name", kind="process")
        assert await _new_version(conn, blobs, mine, "Process name") == 2
    now = FilamentPresetStore(pg_pool, lambda: blobs).get(mine)
    assert now is not None and (now.name, now.version) == ("Process name", 2)


async def _kept_by_bambuddy(
    pg_pool: PgPool, blobs: LocalBlobStore, held: MemoryPresets, *, edited: bool = True
) -> tuple[int, int]:
    """A ``bambuddy`` preset "Mine" (Bambuddy's 7), which Bambuddy then renamed to the name
    of a manual preset made meanwhile, and with ``edited`` also edited; the ids of both.
    Bambuddy's rename is not read yet."""
    await held.keep(_held(7, "Mine", "2026-11-20T01:00:00"))
    _bind(pg_pool, _type(pg_pool, "PLA-B"), "7")
    await adopt_held(pg_pool, blobs, held)
    (preset,) = FilamentPresetStore(pg_pool, lambda: blobs).all()
    with pg_pool.connection() as conn, conn.transaction():
        taken, _, _ = await _made(conn, blobs, "Inland Blue @H2C")
    edit: dict[str, Any] = (
        {"low": "205", "filament_settings_id": ["Inland Blue @H2C"]} if edited else {}
    )
    await held.keep(_held(7, "Inland Blue @H2C", "2026-11-23T02:00:00", **edit))
    return preset.id, taken


async def test_a_bambuddy_rename_to_a_taken_name_keeps_the_presets_name(
    pg_pool: PgPool, tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    """#10096: a Bambuddy refresh never fails on a name. A ``bambuddy`` preset that
    Bambuddy renamed to a name another ScadBuddy preset has keeps its own name, takes the
    rest of Bambuddy's document as its next version, and the refresh warns, naming the
    preset that has the name. #10100: the version's document holds the kept name too, and
    the preset keeps the ``bb_updated_at`` it had, so the next refresh reads it again; one
    that finds the name still taken writes nothing and warns no more."""
    blobs = LocalBlobStore(tmp_path / "blobs")
    held = MemoryPresets()
    preset_id, taken = await _kept_by_bambuddy(pg_pool, blobs, held)
    store = FilamentPresetStore(pg_pool, lambda: blobs)

    with caplog.at_level(logging.WARNING, logger=sb_presets.__name__):
        assert await refresh_bambuddy(pg_pool, blobs, held) == 1
        assert await refresh_bambuddy(pg_pool, blobs, held) == 0

    now = store.get(preset_id)
    assert now is not None
    assert (now.name, now.version, now.bb_updated_at) == ("Mine", 2, "2026-11-20T01:00:00")
    assert now.mirrored_sha256 == now.sha256
    doc = (await store.documents([preset_id]))[preset_id]
    assert doc["nozzle_temperature_range_low"] == ["205"]
    assert (doc["name"], doc["filament_settings_id"]) == ("Mine", ["Mine"])
    [warned] = [r for r in caplog.records if r.levelno == logging.WARNING]
    assert warned.getMessage() == (
        "a Bambuddy preset kept its name: another ScadBuddy preset has its new one"
    )
    assert (vars(warned)["preset"], vars(warned)["holder"]) == (
        sb_ref(preset_id),
        sb_ref(taken),
    )


async def test_a_kept_bambuddy_name_is_taken_once_it_is_free(
    pg_pool: PgPool, tmp_path: Path
) -> None:
    """#10100: a ``bambuddy`` preset that kept its name takes Bambuddy's name at the next
    refresh once no other preset has it, though Bambuddy's document did not change."""
    blobs = LocalBlobStore(tmp_path / "blobs")
    held = MemoryPresets()
    preset_id, taken = await _kept_by_bambuddy(pg_pool, blobs, held)
    assert await refresh_bambuddy(pg_pool, blobs, held) == 1
    with pg_pool.connection() as conn:
        conn.execute("UPDATE filament_presets SET name = 'Other' WHERE id = %s", (taken,))

    assert await refresh_bambuddy(pg_pool, blobs, held) == 1

    store = FilamentPresetStore(pg_pool, lambda: blobs)
    now = store.get(preset_id)
    assert now is not None
    assert (now.name, now.version, now.bb_updated_at) == (
        "Inland Blue @H2C",
        3,
        "2026-11-23T02:00:00",
    )
    doc = (await store.documents([preset_id]))[preset_id]
    assert (doc["name"], doc["filament_settings_id"]) == (
        "Inland Blue @H2C",
        ["Inland Blue @H2C"],
    )
    assert await refresh_bambuddy(pg_pool, blobs, held) == 0


def _count_takes(monkeypatch: pytest.MonkeyPatch) -> list[str]:
    """Each name `sb_presets._take_version` was called with a document kept for, one entry
    per transaction."""
    calls: list[str] = []
    take = sb_presets._take_version

    def counted(
        pool: PgPool, preset_id: int, detail: LocalPresetDetail, named: NamedDocuments
    ) -> bool:
        calls.append(",".join(sorted(named.kept)))
        return take(pool, preset_id, detail, named)

    monkeypatch.setattr(sb_presets, "_take_version", counted)
    return calls


async def test_a_name_freed_after_the_guess_is_kept_and_taken_on_a_second_try(
    pg_pool: PgPool, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#10100: the preset that has Bambuddy's new name gives it up between the read that
    guessed the preset keeps its own name (`likely_name`) and the write. The write's
    transaction decides Bambuddy's name, for which no document was kept
    (`NameMovedError`); the refresh keeps one and writes again, so the version and its
    document both hold Bambuddy's name."""
    blobs = LocalBlobStore(tmp_path / "blobs")
    held = MemoryPresets()
    preset_id, taken = await _kept_by_bambuddy(pg_pool, blobs, held)
    guess = sb_presets.likely_name

    def guess_then_free(pool: PgPool, guessed_id: int, name: str) -> str:
        guessed = guess(pool, guessed_id, name)
        with pool.connection() as conn:
            conn.execute("UPDATE filament_presets SET name = 'Other' WHERE id = %s", (taken,))
        return guessed

    monkeypatch.setattr(sb_presets, "likely_name", guess_then_free)
    takes = _count_takes(monkeypatch)

    assert await refresh_bambuddy(pg_pool, blobs, held) == 1

    assert takes == ["Mine", "Inland Blue @H2C,Mine"]
    store = FilamentPresetStore(pg_pool, lambda: blobs)
    now = store.get(preset_id)
    assert now is not None
    assert (now.name, now.version, now.bb_updated_at) == (
        "Inland Blue @H2C",
        2,
        "2026-11-23T02:00:00",
    )
    doc = (await store.documents([preset_id]))[preset_id]
    assert (doc["name"], doc["filament_settings_id"]) == (
        "Inland Blue @H2C",
        ["Inland Blue @H2C"],
    )


async def test_a_name_that_keeps_moving_skips_that_preset_and_refreshes_the_rest(
    pg_pool: PgPool,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """#10105: a preset renamed after each document is kept, so each transaction decides a
    name with no document (`NameMovedError`), is written `NAME_TRIES` times and then
    skipped with a warning that names it. The refresh goes on: another preset Bambuddy
    edited takes its version, and the import does not fail. The skipped preset keeps its
    ``bb_updated_at``, so the next refresh takes it."""
    blobs = LocalBlobStore(tmp_path / "blobs")
    held = MemoryPresets()
    preset_id, _ = await _kept_by_bambuddy(pg_pool, blobs, held)
    await held.keep(_held(9, "Second", "2026-11-20T01:00:00"))
    _bind(pg_pool, _type(pg_pool, "PLA-S"), "9")
    assert await adopt_held(pg_pool, blobs, held) == 1
    second = next(
        p for p in FilamentPresetStore(pg_pool, lambda: blobs).all() if p.bb_preset_id == 9
    )
    await held.keep(_held(9, "Second", "2026-11-23T03:00:00", low="200"))
    keep = NamedDocuments.keep
    renames = itertools.count(1)

    async def keep_then_rename(self: NamedDocuments, kept_in: Any, *names: str) -> None:
        await keep(self, kept_in, *names)
        if self.wanted == "Inland Blue @H2C":
            with pg_pool.connection() as conn:
                conn.execute(
                    "UPDATE filament_presets SET name = %s WHERE id = %s",
                    (f"Mine {next(renames)}", preset_id),
                )

    monkeypatch.setattr(NamedDocuments, "keep", keep_then_rename)
    takes = _count_takes(monkeypatch)

    with caplog.at_level(logging.WARNING, logger=sb_presets.__name__):
        done = await import_presets(pg_pool, blobs, held)

    assert (done.updated, done.adopted) == (1, 0)
    assert [t for t in takes if t != "Second"] == ["Mine", "Mine,Mine 1", "Mine,Mine 1,Mine 2"]
    assert len(takes) == NAME_TRIES + 1
    store = FilamentPresetStore(pg_pool, lambda: blobs)
    now = store.get(preset_id)
    assert now is not None
    assert (now.name, now.version, now.bb_updated_at) == ("Mine 3", 1, "2026-11-20T01:00:00")
    other = store.get(second.id)
    assert other is not None
    assert (other.version, other.bb_updated_at) == (2, "2026-11-23T03:00:00")
    [warned] = [r for r in caplog.records if r.levelno == logging.WARNING]
    assert warned.getMessage() == "a Bambuddy preset was not refreshed: its name moved at each try"
    assert vars(warned)["preset"] == sb_ref(preset_id)

    monkeypatch.undo()
    assert await refresh_bambuddy(pg_pool, blobs, held) == 1
    now = store.get(preset_id)
    assert now is not None
    assert (now.name, now.version) == ("Mine 3", 2)


def test_a_named_document_renames_its_own_name_fields() -> None:
    """#10100: ``name``, and each ``filament_settings_id`` entry that held the document's
    own name; a string ``filament_settings_id`` too, and no other field."""
    doc = _doc("Old", filament_settings_id=["Old", "Base"], inherits="Old")
    assert named_document(doc, "New") == {
        **doc,
        "name": "New",
        "filament_settings_id": ["New", "Base"],
    }
    assert (
        named_document(_doc("Old", filament_settings_id="Old"), "New")["filament_settings_id"]
        == "New"
    )
    assert "filament_settings_id" not in named_document(_doc("Old"), "New")
    assert doc["name"] == "Old"


async def test_the_start_says_why_each_bambuddy_id_is_left(
    pg_pool: PgPool,
    tmp_path: Path,
    caplog: pytest.LogCaptureFixture,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """#10096: after the start's adoption, an id Bambuddy holds whose name a ScadBuddy
    preset has gets a warning of its own, apart from the ids Bambuddy does not hold."""
    blobs = LocalBlobStore(tmp_path / "blobs")
    with pg_pool.connection() as conn, conn.transaction():
        await _made(conn, blobs, "Inland Blue @H2C")
    held = MemoryPresets()
    await held.keep(_held(5, "Inland Blue @H2C", "2026-11-20T01:00:00"))
    _bind(pg_pool, _type(pg_pool, "PLA-T"), "5")
    _bind(pg_pool, _type(pg_pool, "PLA-U"), "300")

    @contextlib.asynccontextmanager
    async def no_client(settings: StoredSettings) -> AsyncIterator[None]:
        yield None

    monkeypatch.setattr(sb_presets, "client_for", no_client)
    monkeypatch.setattr(sb_presets, "LivePresets", lambda client: held)
    with caplog.at_level(logging.WARNING, logger=sb_presets.__name__):
        await sb_presets.adopt_at_start(
            pg_pool,
            lambda: blobs,
            lambda: StoredSettings(bambuddy_url="http://bambuddy.test"),
            retry_s=0,
        )

    warned = {
        r.getMessage(): getattr(r, "bb_preset_ids", None)
        for r in caplog.records
        if r.levelno == logging.WARNING
    }
    assert warned == {
        "a Bambuddy local preset was not adopted: a ScadBuddy preset has its name": None,
        "bindings still name Bambuddy local presets Bambuddy does not hold;"
        " the native slicer refuses them": [300],
        "bindings still name Bambuddy local presets whose names ScadBuddy presets have;"
        " the native slicer refuses them until one of each pair is renamed": [5],
    }
