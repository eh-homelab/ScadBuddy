"""`NativeLibrary` over the rows and the content store, and `PRINT_LIBRARY` (plan
2026-10-17-native-print-library, Task 3)."""

from __future__ import annotations

import hashlib
import os
import zipfile
from collections.abc import Iterator
from datetime import UTC, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast

import psycopg
import pytest
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter

from scadbuddy.bambuddy.client import BambuddyClient
from scadbuddy.bambuddy.models import Folder, LibraryListRow
from scadbuddy.core.components import Components, Core
from scadbuddy.core.problems import ApiError
from scadbuddy.core.settings import Settings
from scadbuddy.operations.blob_claims import upload_key
from scadbuddy.print_library.component import COMPONENT, PRINT_LIBRARY, PrintLibrary
from scadbuddy.print_library.native import PART_BYTES, NativeLibrary
from scadbuddy.print_library.reads import LibraryListingSource, LibraryReads
from scadbuddy.print_library.store import NativeFile, NativeListedFile, Unset
from scadbuddy.rows.component import COMPONENT as ROWS_COMPONENT
from scadbuddy.store.content import BlobScope, ContentStore, RangedBackend
from tests.conftest import UNUSED_DATABASE_URL, UNUSED_TEMPORAL_ADDRESS
from tests.print_library.conftest import upload
from tests.support.store import overwrite_object

pytestmark = pytest.mark.requires_postgres

# mypy checks these: Bambuddy's client is both read surfaces, as the native library is.
_reads: type[LibraryReads] = BambuddyClient
_listing: type[LibraryListingSource] = BambuddyClient
_native_reads: type[LibraryReads] = NativeLibrary
_native_listing: type[LibraryListingSource] = NativeLibrary


class UploadSpy:
    def __init__(self) -> None:
        self.uploads = 0


@pytest.fixture
def spy_backend(content: ContentStore, monkeypatch: pytest.MonkeyPatch) -> UploadSpy:
    spy = UploadSpy()
    upload = content.backend.upload

    async def counted(*args: Any, **kwargs: Any) -> str:
        spy.uploads += 1
        return await upload(*args, **kwargs)

    monkeypatch.setattr(content.backend, "upload", counted)
    return spy


async def downloaded(native: NativeLibrary, file_id: int) -> bytes:
    return b"".join([c async for c in native.download_library_file(file_id)])


def utcnow() -> datetime:
    return datetime.now(UTC)


async def test_upload_lists_downloads_and_reads_plates(
    native: NativeLibrary, three_mf: Path
) -> None:
    with three_mf.open("rb") as data:
        f = await native.upload("bracket.3mf", data, None)
    rows = await native.library_listing(folder_id=None)
    assert [(r.id, r.filename, r.file_type) for r in rows] == [(f.id, "bracket.3mf", "3mf")]
    assert await downloaded(native, f.id) == three_mf.read_bytes()
    plates = await native.library_plates(f.id)
    assert plates.file_id == f.id and plates.plates[0].index == 1
    assert plates.plates[0].has_thumbnail and f.has_thumbnail


async def test_a_file_that_is_not_a_3mf_has_no_plates(
    native: NativeLibrary, tmp_path: Path
) -> None:
    stl = tmp_path / "part.stl"
    stl.write_bytes(b"solid x\nendsolid x\n")
    f = await upload(native, stl)
    assert f.plates == [] and not f.has_thumbnail and f.file_type == "stl"
    assert await downloaded(native, f.id) == stl.read_bytes()


async def test_a_broken_3mf_uploads_with_no_plates(native: NativeLibrary, tmp_path: Path) -> None:
    bad = tmp_path / "bad.3mf"
    bad.write_bytes(b"not a zip")
    f = await upload(native, bad)
    assert f.plates == [] and await downloaded(native, f.id) == b"not a zip"


async def test_an_upload_into_a_missing_folder_is_404(
    native: NativeLibrary, three_mf: Path, spy_backend: UploadSpy
) -> None:
    with pytest.raises(ApiError) as e:
        await upload(native, three_mf, folder_id=1_999_999_999)
    assert e.value.status == 404 and spy_backend.uploads == 0


async def test_purging_one_of_two_identical_files_keeps_the_other(
    native: NativeLibrary, three_mf: Path
) -> None:
    a = await upload(native, three_mf)
    b = await upload(native, three_mf)
    native.rows.trash([a.id])
    assert await native.purge(a.id, utcnow() + timedelta(seconds=1))
    assert await downloaded(native, b.id) == three_mf.read_bytes()
    assert await native.content.stat(a.blob_key) is None


async def test_a_purge_of_a_restored_file_does_nothing(
    native: NativeLibrary, three_mf: Path
) -> None:
    a = await upload(native, three_mf)
    native.rows.trash([a.id])
    native.rows.restore([a.id])
    assert not await native.purge(a.id, utcnow() + timedelta(seconds=1))
    assert await downloaded(native, a.id) == three_mf.read_bytes()


async def test_copy_moves_no_bytes(
    native: NativeLibrary, three_mf: Path, spy_backend: UploadSpy
) -> None:
    a = await upload(native, three_mf)
    folder = native.rows.create_folder("Copies", None)
    uploads = spy_backend.uploads
    c = await native.copy(a.id, folder.id)
    assert c.id != a.id and spy_backend.uploads == uploads
    assert (c.name, c.folder_id, c.sha256, c.filed) == (a.name, folder.id, a.sha256, False)
    native.rows.trash([a.id])
    await native.purge(a.id, utcnow() + timedelta(seconds=1))
    assert await downloaded(native, c.id) == three_mf.read_bytes()


async def test_an_upload_made_by_an_operation_is_made_once(
    native: NativeLibrary, three_mf: Path, spy_backend: UploadSpy
) -> None:
    """#8734: a later attempt of one operation answers the file the earlier one made, and
    stores no second copy of the bytes."""
    with three_mf.open("rb") as data:
        first = await native.upload(three_mf.name, data, None, made_by="op-upload")
    uploads = spy_backend.uploads
    native.rows.trash([first.id])
    with three_mf.open("rb") as data:
        again = await native.upload(three_mf.name, data, None, made_by="op-upload")
    assert again.id == first.id and spy_backend.uploads == uploads
    with three_mf.open("rb") as data:
        other = await native.upload(three_mf.name, data, None, made_by="op-other")
    assert other.id != first.id


async def test_a_copy_made_by_an_operation_is_made_once(
    native: NativeLibrary, three_mf: Path
) -> None:
    a = await upload(native, three_mf)
    first = await native.copy(a.id, None, made_by="op-copy")
    again = await native.copy(a.id, None, made_by="op-copy")
    assert again.id == first.id
    assert sorted(f.id for f in native.rows.files(None)) == sorted([a.id, first.id])


async def test_an_attempt_that_loses_the_insert_answers_the_winners_file(
    native: NativeLibrary, three_mf: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#8734: an attempt that timed out and ran on inserts first; the next attempt, which
    read no file before it, answers that one and leaves no blob of its own."""
    winner = await upload(native, three_mf)
    with native.rows._pool.connection() as conn:
        conn.execute("UPDATE library_files SET made_by = 'op-race' WHERE id = %s", (winner.id,))
    reads = iter([None])
    made_by = native.rows.made_by
    monkeypatch.setattr(native.rows, "made_by", lambda key: next(reads, made_by(key)))
    tried: list[NativeFile] = []
    insert = native.rows.insert_file

    def inserted(row: NativeFile, made_by: str | None = None) -> NativeFile:
        tried.append(row)
        return insert(row, made_by)

    monkeypatch.setattr(native.rows, "insert_file", inserted)
    with three_mf.open("rb") as data:
        answer = await native.upload(three_mf.name, data, None, made_by="op-race")
    assert answer.id == winner.id
    [lost] = tried
    assert await native.content.stat(lost.blob_key) is None
    assert [f.id for f in native.rows.files(None)] == [winner.id]


async def test_an_adopt_that_loses_the_insert_answers_the_winners_file(
    native: NativeLibrary, three_mf: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#10661: an adopt that loses the insert to an earlier attempt answers the winner's
    file, drops the index row it linked, and leaves the uploaded object, which the
    winner's file and the upload's own row still name, readable."""
    payload = three_mf.read_bytes()
    digest = hashlib.sha256(payload).hexdigest()
    with three_mf.open("rb") as data:
        ref = await native.content.put(
            "library", data, name=three_mf.name, scope=BlobScope(), key=upload_key(digest)
        )
    winner = await native.adopt(three_mf.name, ref, None, made_by="op-race")
    reads = iter([None])
    made_by = native.rows.made_by
    monkeypatch.setattr(native.rows, "made_by", lambda key: next(reads, made_by(key)))
    tried: list[NativeFile] = []
    insert = native.rows.insert_file

    def inserted(row: NativeFile, made_by: str | None = None) -> NativeFile:
        tried.append(row)
        return insert(row, made_by)

    monkeypatch.setattr(native.rows, "insert_file", inserted)
    answer = await native.adopt(three_mf.name, ref, None, made_by="op-race")
    assert answer.id == winner.id
    [lost] = tried
    assert lost.blob_key != winner.blob_key
    assert await native.content.stat(lost.blob_key) is None
    assert [f.id for f in native.rows.files(None)] == [winner.id]
    assert await downloaded(native, winner.id) == payload
    assert await native.content.stat(upload_key(digest)) is not None


async def test_a_bambuddy_range_id_is_404(native: NativeLibrary) -> None:
    with pytest.raises(ApiError) as e:
        await native.library_file(42)
    assert e.value.status == 404


async def test_a_trashed_file_is_404(native: NativeLibrary, three_mf: Path) -> None:
    f = await upload(native, three_mf)
    native.rows.trash([f.id])
    with pytest.raises(ApiError) as e:
        await native.library_file(f.id)
    assert e.value.status == 404
    with pytest.raises(ApiError):
        await downloaded(native, f.id)


async def test_folders_nest_like_bambuddys(native: NativeLibrary, three_mf: Path) -> None:
    top = native.rows.create_folder("A", None)
    child = native.rows.create_folder("B", top.id)
    await upload(native, three_mf, folder_id=child.id)
    [a] = await native.folders()
    assert a.name == "A" and [c.name for c in a.children] == ["B"] and a.project_id is None
    assert a.file_count == 0 and a.children[0].file_count == 1
    assert a.children[0].parent_id == top.id


async def test_listing_one_folder_and_every_folder(native: NativeLibrary, three_mf: Path) -> None:
    folder = native.rows.create_folder("A", None)
    top = await upload(native, three_mf)
    inner = await upload(native, three_mf, folder_id=folder.id)
    assert [r.id for r in await native.library_listing(folder_id=folder.id)] == [inner.id]
    every = await native.library_listing(folder_id=None, every_folder=True)
    assert [r.id for r in every] == [top.id, inner.id]
    assert all(r.print_count == 0 and not r.is_external for r in every)


async def test_a_listing_by_filename_holds_only_that_name(
    native: NativeLibrary, three_mf: Path
) -> None:
    """#6045: the print watcher's keep lists only the files of one name."""
    folder = native.rows.create_folder("A", None)
    named = await upload(native, three_mf, folder_id=folder.id)
    with three_mf.open("rb") as data:
        await native.upload("other.3mf", data, folder.id)
    listed = await native.library_listing(folder_id=folder.id, filename=three_mf.name)
    assert [r.id for r in listed] == [named.id]
    assert await native.library_listing(folder_id=folder.id, filename="none.3mf") == []


async def _a_library(native: NativeLibrary, three_mf: Path) -> list[NativeFile]:
    """Nested folders, files at the top and in folders, a renamed file (a later
    ``updated_at``), a per-print file and a trashed one."""
    top = native.rows.create_folder("A", None)
    child = native.rows.create_folder("B", top.id)
    native.rows.create_folder("Empty", None)
    made = [
        await upload(native, three_mf),
        await upload(native, three_mf, folder_id=top.id),
        await upload(native, three_mf, folder_id=child.id),
        await upload(native, three_mf, folder_id=child.id),
    ]
    native.rows.update_file(made[2].id, name="renamed.3mf", folder_id=Unset, filed=None)
    with three_mf.open("rb") as data:
        await native.upload("run.3mf", data, child.id, print_subject="job-1")
    trashed = await upload(native, three_mf, folder_id=top.id)
    native.rows.trash([trashed.id])
    return native.rows.files(None, every_folder=True)


def _flat(folders: list[Folder]) -> list[Folder]:
    return [x for f in folders for x in (f, *_flat(f.children))]


async def test_folders_count_and_date_each_folder_as_its_live_files_do(
    native: NativeLibrary, three_mf: Path
) -> None:
    """#7346: the counts and newest times are the ones the full rows give."""
    live = await _a_library(native, three_mf)
    shaped = {f.id: f for f in _flat(await native.folders())}
    assert [f.name for f in await native.folders()] == ["A", "Empty"]
    for folder in native.rows.folders():
        in_it = [f for f in live if f.folder_id == folder.id]
        newest = max((f.updated_at for f in in_it), default=None)
        assert (shaped[folder.id].file_count, shaped[folder.id].latest_activity_at) == (
            len(in_it),
            newest.astimezone(UTC) if newest else None,
        )
    assert {f.name: f.file_count for f in shaped.values()} == {"A": 1, "B": 3, "Empty": 0}
    counted = native.rows.folder_files()
    assert counted[None].count == 1 and sum(c.count for c in counted.values()) == len(live)


async def test_folders_load_no_file_rows(
    native: NativeLibrary, three_mf: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#7346: one GROUP BY, not every live file read and validated."""
    await _a_library(native, three_mf)

    def forbidden(*args: Any, **kwargs: Any) -> Any:
        raise AssertionError("folders() loaded file rows")

    monkeypatch.setattr(native.rows, "files", forbidden)
    monkeypatch.setattr(native.rows, "listed_files", forbidden)
    monkeypatch.setattr(NativeFile, "model_validate", forbidden)
    monkeypatch.setattr(NativeListedFile, "model_validate", forbidden)
    assert {f.name: f.file_count for f in _flat(await native.folders())} == {
        "A": 1,
        "B": 3,
        "Empty": 0,
    }


async def test_the_listing_is_what_the_full_rows_give(
    native: NativeLibrary, three_mf: Path
) -> None:
    """#7346: the light rows list each file as its full row did."""
    live = await _a_library(native, three_mf)
    expected = [
        LibraryListRow(
            id=f.id,
            filename=f.name,
            file_type=f.file_type,
            folder_id=f.folder_id,
            file_size=f.size,
            thumbnail_path="native" if f.has_thumbnail else None,
            print_count=0,
            created_at=f.created_at.astimezone(UTC).replace(tzinfo=None),
            is_external=False,
            per_print=f.print_subject is not None,
            file_hash=f.sha256,
        )
        for f in live
    ]
    assert await native.library_listing(folder_id=None, every_folder=True) == expected
    child = live[2].folder_id
    assert await native.library_listing(folder_id=child) == [
        r for r in expected if r.folder_id == child
    ]
    assert await native.library_listing(folder_id=None) == [
        r for r in expected if r.folder_id is None
    ]
    assert any(r.per_print for r in expected)


async def test_the_listing_reads_no_plates(
    native: NativeLibrary, three_mf: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#7346: the listing's rows are light rows, selected without the plates jsonb."""
    await _a_library(native, three_mf)
    rows = native.rows.listed_files(None, every_folder=True)
    assert rows and all(not hasattr(r, "plates") for r in rows)
    assert "plates" not in NativeListedFile.model_fields

    def forbidden(*args: Any, **kwargs: Any) -> Any:
        raise AssertionError("the listing loaded a full row")

    monkeypatch.setattr(NativeFile, "model_validate", forbidden)
    assert len(await native.library_listing(folder_id=None, every_folder=True)) == len(rows)


async def test_a_file_reads_as_bambuddys_model(native: NativeLibrary, three_mf: Path) -> None:
    f = await upload(native, three_mf)
    got = await native.library_file(f.id)
    assert (got.file_hash, got.file_size, got.file_type, got.folder_id) == (
        f.sha256,
        f.size,
        "3mf",
        None,
    )
    assert not got.is_external and got.thumbnail_path is not None
    [row] = await native.library_listing(folder_id=None)
    assert row.thumbnail_path is not None


async def test_filament_requirements_are_empty(native: NativeLibrary, three_mf: Path) -> None:
    f = await upload(native, three_mf)
    got = await native.filament_requirements(f.id, plate_id=1)
    assert got.filaments == []


async def test_thumbnails_come_from_the_file(native: NativeLibrary, three_mf: Path) -> None:
    f = await upload(native, three_mf)
    with zipfile.ZipFile(three_mf) as archive:
        plate_1 = archive.read("Metadata/plate_1.png")
    assert await native.thumbnail(f.id, 1) == plate_1
    assert await native.thumbnail(f.id, None) is not None
    assert await native.thumbnail(f.id, 7) is None


def _large_3mf(path: Path, entries: dict[str, bytes]) -> Path:
    """A 3MF whose mesh, which does not compress, is most of the file."""
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("3D/3dmodel.model", os.urandom(8 << 20))
        for name, data in entries.items():
            z.writestr(name, data)
        z.writestr("3D/Objects/object_1.model", os.urandom(8 << 20))
    return path


async def test_a_thumbnail_reads_only_its_part_of_the_file(
    native: NativeLibrary,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    spans: InMemorySpanExporter,
) -> None:
    """#11471: the whole 3MF was copied to read one image, up to 34 s on prod."""
    cover, plate_2 = os.urandom(20_000), os.urandom(2 * PART_BYTES)
    f = await upload(
        native,
        _large_3mf(
            tmp_path / "large.3mf",
            {"Metadata/thumbnail.png": cover, "Metadata/plate_2.png": plate_2},
        ),
    )
    backend = native.content.backend
    assert isinstance(backend, RangedBackend)
    ranged = backend.download_range
    read: list[int] = []

    async def counted(backend_id: str, start: int, length: int) -> bytes:
        read.append(length)
        return await ranged(backend_id, start, length)

    monkeypatch.setattr(backend, "download_range", counted)
    monkeypatch.setattr(backend, "download", lambda *a: pytest.fail("read the whole file"))
    assert await native.thumbnail(f.id, None) == cover
    assert sum(read) <= 2 * PART_BYTES
    (thumbnail,) = [s for s in spans.get_finished_spans() if s.name == "native_library.thumbnail"]
    assert (thumbnail.attributes or {})["scadbuddy.bytes_read"] == sum(read)
    read.clear()
    assert await native.thumbnail(f.id, 2) == plate_2
    assert sum(read) < 5 * PART_BYTES
    read.clear()
    assert await native.thumbnail(f.id, 7) is None
    assert sum(read) == PART_BYTES


async def test_a_stored_file_shorter_than_its_row_has_no_thumbnail(
    native: NativeLibrary, three_mf: Path, caplog: pytest.LogCaptureFixture
) -> None:
    """#11480: its parts are read at the size its row holds."""
    f = await upload(native, three_mf)
    stat = await native.content.stat(f.blob_key)
    assert stat is not None
    await overwrite_object(native.content, stat.ref.backend_id, b"")
    assert await native.thumbnail(f.id, None) is None
    assert "could not read a library file's thumbnail" in caplog.text


async def test_names_answer_none_for_unknown_ids(native: NativeLibrary, three_mf: Path) -> None:
    f = await upload(native, three_mf)
    got = await native.names([f.id, 42, f.id + 1000])
    assert [(i, n.name if n else None) for i, n in got] == [
        (f.id, "bracket.3mf"),
        (42, None),
        (f.id + 1000, None),
    ]


class FakeSettingsStore:
    def __init__(self, backend: str) -> None:
        self.backend = backend
        self.loads = 0

    def load(self) -> Any:
        self.loads += 1
        return SimpleNamespace(library_backend=self.backend)


def _core(settings_store: FakeSettingsStore, database_url: str, **more: Any) -> Core:
    settings = Settings(database_url=database_url, temporal_address=UNUSED_TEMPORAL_ADDRESS)
    return cast(Core, SimpleNamespace(settings=settings, settings_store=settings_store, **more))


@pytest.fixture
def core_without_pools() -> Iterator[tuple[Core, FakeSettingsStore]]:
    """No settings pool open and no `store` attribute, as at `build_all`."""
    store = FakeSettingsStore("bambuddy")
    yield _core(store, UNUSED_DATABASE_URL), store


def test_building_the_component_reads_nothing(
    core_without_pools: tuple[Core, FakeSettingsStore],
) -> None:
    core, settings_store = core_without_pools
    lib = COMPONENT.build(core, Components(core, [ROWS_COMPONENT]))
    assert isinstance(lib, PrintLibrary) and settings_store.loads == 0
    assert lib.backend == "bambuddy" and lib.backend == "bambuddy"
    assert settings_store.loads == 1
    with pytest.raises(RuntimeError):
        _ = lib.native


async def test_the_component_builds_the_native_library_once(
    pg_conninfo: str, content: ContentStore, three_mf: Path
) -> None:
    core = _core(FakeSettingsStore("native"), pg_conninfo, store=SimpleNamespace(content=content))
    components = Components(core, [ROWS_COMPONENT, COMPONENT])
    lib = components.get(PRINT_LIBRARY)
    async with components.running():
        assert lib.native is lib.native and lib.native.content is content
        f = await upload(lib.native, three_mf)
        assert (await lib.native.library_file(f.id)).id == f.id


def _rewritten(src: Path, out: Path, name: str, data: bytes) -> Path:
    """``src`` with entry ``name`` replaced by ``data``, deflated (a small bomb)."""
    with zipfile.ZipFile(src) as a, zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as b:
        for info in a.infolist():
            if info.filename != name:
                b.writestr(info, a.read(info.filename))
        b.writestr(name, data)
    return out


async def test_a_settings_bomb_is_not_inflated(
    native: NativeLibrary, three_mf: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    bomb = _rewritten(
        three_mf, tmp_path / "bomb.3mf", "Metadata/model_settings.config", b" " * (32 << 20)
    )
    read = zipfile.ZipFile.read
    monkeypatch.setattr(
        zipfile.ZipFile, "read", lambda *a, **k: pytest.fail("inflated") or read(*a, **k)
    )
    f = await upload(native, bomb)
    assert f.plates == [] and not f.has_thumbnail


async def test_an_oversized_cover_is_no_thumbnail(
    native: NativeLibrary, three_mf: Path, tmp_path: Path
) -> None:
    big = _rewritten(three_mf, tmp_path / "big.3mf", "Metadata/plate_1.png", b"\0" * (32 << 20))
    f = await upload(native, big)
    assert f.has_thumbnail and await native.thumbnail(f.id, 1) is None


async def test_a_3mf_with_only_a_cover_lists_with_a_thumbnail(
    native: NativeLibrary, tmp_path: Path
) -> None:
    cover = b"\x89PNG cover"
    plain = tmp_path / "plain.3mf"
    with zipfile.ZipFile(plain, "w") as z:
        z.writestr("3D/3dmodel.model", "<model/>")
        z.writestr("Metadata/thumbnail.png", cover)
    f = await upload(native, plain)
    assert f.plates == [] and f.has_thumbnail
    [row] = await native.library_listing(folder_id=None)
    assert row.thumbnail_path is not None
    assert await native.thumbnail(f.id, None) == cover


async def test_a_cover_past_the_cap_is_no_thumbnail(native: NativeLibrary, tmp_path: Path) -> None:
    plain = tmp_path / "big-cover.3mf"
    with zipfile.ZipFile(plain, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("3D/3dmodel.model", "<model/>")
        z.writestr("Metadata/thumbnail.png", b"\0" * (9 << 20))
    f = await upload(native, plain)
    assert not f.has_thumbnail and await native.thumbnail(f.id, None) is None


@pytest.mark.parametrize("copying", [False, True])
async def test_a_failed_insert_leaves_no_library_blob(
    native: NativeLibrary, three_mf: Path, monkeypatch: pytest.MonkeyPatch, copying: bool
) -> None:
    # A `library` blob is never swept, so one the row never named would stay for good.
    source = await upload(native, three_mf) if copying else None
    tried: list[NativeFile] = []

    def broken(row: NativeFile, made_by: str | None = None) -> NativeFile:
        tried.append(row)
        raise psycopg.OperationalError("the connection dropped")

    monkeypatch.setattr(native.rows, "insert_file", broken)
    with pytest.raises(psycopg.OperationalError):
        if source is not None:
            await native.copy(source.id, None)
        else:
            await upload(native, three_mf)
    [row] = tried
    assert await native.content.stat(row.blob_key) is None
    if source is not None:
        assert await downloaded(native, source.id) == three_mf.read_bytes()
