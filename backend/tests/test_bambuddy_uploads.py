"""`BambuddyUploadStore` (#455): an output's uploads to Bambuddy's file library, and the
slices Bambuddy made of them, in Postgres."""

from __future__ import annotations

from collections.abc import Iterator
from pathlib import Path

import psycopg
import pytest
from psycopg.types.json import Jsonb

from scadbuddy.bambuddy.uploads import (
    BambuddyUploadStore,
    LibraryCopy,
    SlicedCopy,
)
from scadbuddy.core.paths import DataPaths
from scadbuddy.render.pg_store import MIGRATIONS
from scadbuddy.render.projection import JobProjection

OUTPUT = "a" * 32
OTHER = "b" * 32


@pytest.fixture
def paths(tmp_path: Path) -> DataPaths:
    return DataPaths(tmp_path / "data")


@pytest.fixture
def uploads(pg_conninfo: str, paths: DataPaths) -> Iterator[BambuddyUploadStore]:
    jobs = JobProjection(pg_conninfo, pool_size=2)
    jobs.open()
    try:
        yield BambuddyUploadStore(jobs.pool)
    finally:
        jobs.close()


def copy(file_id: int, folder_id: int | None = 2, target_key: str = "H2D") -> LibraryCopy:
    return LibraryCopy(id=file_id, folder_id=folder_id, target_key=target_key)


@pytest.mark.requires_postgres
def test_the_tables_are_created_on_a_fresh_database_and_reopening_changes_nothing(
    pg_conninfo: str, paths: DataPaths
) -> None:
    for _ in range(2):
        store = JobProjection(pg_conninfo, pool_size=2)
        store.open()
        store.close()
    with psycopg.connect(pg_conninfo) as conn:
        ids = [row[0] for row in conn.execute("SELECT id FROM scadbuddy_migrations ORDER BY id")]
        tables = {
            row[0]
            for row in conn.execute(
                "SELECT table_name FROM information_schema.tables"
                " WHERE table_schema = current_schema()"
            )
        }
    assert ids == [migration.id for migration in MIGRATIONS]
    assert "20260928T0720Z_output_bambuddy_uploads" in ids
    assert {"output_bambuddy_uploads", "output_bambuddy_slices"} <= tables


@pytest.mark.requires_postgres
async def test_uploads_list_in_upload_order_per_output(uploads: BambuddyUploadStore) -> None:
    await uploads.record(OUTPUT, copy(11, folder_id=9))
    await uploads.record(OUTPUT, copy(12, folder_id=None, target_key="A1"))
    await uploads.record(OTHER, copy(13))

    assert await uploads.for_output(OUTPUT) == [copy(11, folder_id=9), copy(12, None, "A1")]
    assert await uploads.for_output(OTHER) == [copy(13)]
    assert await uploads.for_output("c" * 32) == []


@pytest.mark.requires_postgres
async def test_recording_the_same_file_again_replaces_it(uploads: BambuddyUploadStore) -> None:
    await uploads.record(OUTPUT, copy(11, folder_id=2))
    await uploads.record(OUTPUT, copy(11, folder_id=9, target_key="A1"))

    assert await uploads.for_output(OUTPUT) == [copy(11, folder_id=9, target_key="A1")]


@pytest.mark.requires_postgres
async def test_slices_belong_to_their_source_and_record_once(uploads: BambuddyUploadStore) -> None:
    await uploads.record(OUTPUT, copy(11))
    await uploads.record_sliced(OUTPUT, 11, SlicedCopy(id=21, preset_key="1"))
    await uploads.record_sliced(OUTPUT, 11, SlicedCopy(id=21, preset_key="1"))
    await uploads.record_sliced(OUTPUT, 11, SlicedCopy(id=22))

    [only] = await uploads.for_output(OUTPUT)
    assert only.sliced == [SlicedCopy(id=21, preset_key="1"), SlicedCopy(id=22)]


@pytest.mark.requires_postgres
async def test_a_slice_of_a_file_no_longer_recorded_is_dropped(
    uploads: BambuddyUploadStore,
) -> None:
    await uploads.record_sliced(OUTPUT, 11, SlicedCopy(id=21))

    assert await uploads.for_output(OUTPUT) == []


@pytest.mark.requires_postgres
async def test_a_recorded_native_slice_carries_its_slices_warnings(
    uploads: BambuddyUploadStore,
) -> None:
    """#10167: a reprint that queues a native slice reads the warnings its slice row
    recorded, from the newest completed row of its blob, and none for a slice with no row."""
    await uploads.record(OUTPUT, copy(11))
    await uploads.record_sliced(
        OUTPUT, 11, SlicedCopy(id=21, preset_key="1", sliced_blob_key="blob-a")
    )
    await uploads.record_sliced(OUTPUT, 11, SlicedCopy(id=22, preset_key="1"))
    rows = [
        ("old", "completed", ["old warning"], "2026-12-01T00:00:00Z"),
        ("new", "completed", ["Floating regions", "Large overhangs"], "2026-12-02T00:00:00Z"),
        ("failed", "failed", ["not this"], "2026-12-03T00:00:00Z"),
    ]
    with uploads._pool.connection() as conn:
        for workflow, state, warnings, finished in rows:
            conn.execute(
                "INSERT INTO native_slices (workflow_id, subject, library_file_id, plate_id,"
                " preset_key, status, sliced_blob_key, warnings, finished_at)"
                " VALUES (%s, %s, 11, 1, '1', %s, 'blob-a', %s, %s)",
                (workflow, OUTPUT, state, Jsonb(warnings), finished),
            )

    found = await uploads.slices_of(OUTPUT, 11, "1")

    assert {sliced.id: sliced.warnings for sliced in found} == {
        21: ["Floating regions", "Large overhangs"],
        22: None,
    }
    # Left out of a copy's answer, which never reads them.
    [kept] = await uploads.for_output(OUTPUT)
    assert all("warnings" not in sliced.model_dump() for sliced in kept.sliced)


@pytest.mark.requires_postgres
async def test_forgetting_one_slice_keeps_the_copy_and_its_other_slices(
    uploads: BambuddyUploadStore,
) -> None:
    """#2955: a recorded slice Bambuddy no longer has is forgotten by itself."""
    await uploads.record(OUTPUT, copy(11))
    await uploads.record_sliced(OUTPUT, 11, SlicedCopy(id=21, preset_key="1"))
    await uploads.record_sliced(OUTPUT, 11, SlicedCopy(id=22, preset_key="1"))
    await uploads.record("other", copy(11))
    await uploads.record_sliced("other", 11, SlicedCopy(id=21, preset_key="1"))

    await uploads.forget_slice(OUTPUT, 21)

    [kept] = await uploads.for_output(OUTPUT)
    assert kept.sliced == [SlicedCopy(id=22, preset_key="1")]
    [other] = await uploads.for_output("other")
    assert other.sliced == [SlicedCopy(id=21, preset_key="1")]


@pytest.mark.requires_postgres
async def test_a_slice_gone_from_bambuddy_is_forgotten_for_every_subject(
    uploads: BambuddyUploadStore,
) -> None:
    """#3495 review: a library file Bambuddy no longer has can be no subject's slice."""
    await uploads.record(OUTPUT, copy(11))
    await uploads.record_sliced(OUTPUT, 11, SlicedCopy(id=21, preset_key="1"))
    await uploads.record_sliced(OUTPUT, 11, SlicedCopy(id=22, preset_key="1"))
    await uploads.record("other", copy(11))
    await uploads.record_sliced("other", 11, SlicedCopy(id=21, preset_key="1"))

    await uploads.forget_gone_slice(21)

    [kept] = await uploads.for_output(OUTPUT)
    assert kept.sliced == [SlicedCopy(id=22, preset_key="1")]
    [other] = await uploads.for_output("other")
    assert other.sliced == []


@pytest.mark.requires_postgres
async def test_forgetting_a_file_forgets_its_slices(uploads: BambuddyUploadStore) -> None:
    await uploads.record(OUTPUT, copy(11))
    await uploads.record(OUTPUT, copy(12))
    await uploads.record_sliced(OUTPUT, 11, SlicedCopy(id=21))

    await uploads.forget(OUTPUT, 11)
    await uploads.record(OUTPUT, copy(11))

    assert await uploads.for_output(OUTPUT) == [copy(12), copy(11)]


@pytest.mark.requires_postgres
async def test_for_outputs_answers_every_output_in_one_read(uploads: BambuddyUploadStore) -> None:
    await uploads.record(OUTPUT, copy(11))
    await uploads.record_sliced(OUTPUT, 11, SlicedCopy(id=21))
    await uploads.record(OTHER, copy(12))

    listed = await uploads.for_outputs([OUTPUT, OTHER, "c" * 32])

    assert listed == {
        OUTPUT: [copy(11).model_copy(update={"sliced": [SlicedCopy(id=21)]})],
        OTHER: [copy(12)],
        "c" * 32: [],
    }


@pytest.mark.requires_postgres
async def test_deleting_an_output_deletes_only_its_rows(
    uploads: BambuddyUploadStore, pg_conninfo: str
) -> None:
    await uploads.record(OUTPUT, copy(11))
    await uploads.record_sliced(OUTPUT, 11, SlicedCopy(id=21))
    await uploads.record(OTHER, copy(12))

    await uploads.delete_outputs([OUTPUT])

    assert await uploads.for_output(OUTPUT) == []
    assert await uploads.for_output(OTHER) == [copy(12)]
    with psycopg.connect(pg_conninfo) as conn:
        row = conn.execute("SELECT count(*) FROM output_bambuddy_slices").fetchone()
    assert row is not None and row[0] == 0


@pytest.mark.requires_postgres
async def test_delete_outputs_takes_several_at_once(uploads: BambuddyUploadStore) -> None:
    await uploads.record(OUTPUT, copy(11))
    await uploads.record(OTHER, copy(12))
    await uploads.record("c" * 32, copy(13))

    await uploads.delete_outputs([OUTPUT, OTHER])

    assert await uploads.for_outputs([OUTPUT, OTHER, "c" * 32]) == {
        OUTPUT: [],
        OTHER: [],
        "c" * 32: [copy(13)],
    }


@pytest.mark.requires_postgres
async def test_a_library_file_resolves_to_the_output_that_uploaded_it(
    uploads: BambuddyUploadStore,
) -> None:
    """#1864: Arrange reads a generated library file's objects through its output; a
    file two outputs record is the later upload's."""
    await uploads.record(OUTPUT, copy(11))
    await uploads.record(OTHER, copy(12))
    await uploads.record(OUTPUT, copy(12))

    assert await uploads.outputs_for_files([11, 12, 13]) == {11: OUTPUT, 12: OUTPUT}
    assert await uploads.outputs_for_files([]) == {}


@pytest.mark.requires_postgres
async def test_folderless_projects_match_by_name_and_parent_newest_first(
    uploads: BambuddyUploadStore,
) -> None:
    """#2263: a project created here whose folder failed, found again by the create it
    came from — the same name under the same parent, a top-level one included."""
    await uploads.remember_folderless(7, "Fidget", None)
    await uploads.remember_folderless(8, "Fidget", None)
    await uploads.remember_folderless(9, "Fidget", 2)

    assert await uploads.folderless("Fidget", None) == [8, 7]
    assert await uploads.folderless("Fidget", 2) == [9]
    assert await uploads.folderless("Gifts", None) == []

    await uploads.forget_folderless(8)
    await uploads.forget_folderless(8)  # forgetting one not recorded is not an error
    assert await uploads.folderless("Fidget", None) == [7]


@pytest.mark.requires_postgres
async def test_copies_are_found_by_what_they_hold_and_told_apart_when_shared(
    uploads: BambuddyUploadStore,
) -> None:
    """#2476: identical outputs' copies are found by content, and a copy recorded under
    two outputs is shared; re-recording without a key keeps the one it had."""
    await uploads.record("a" * 32, copy(41).model_copy(update={"content_key": "sha256:x"}))
    await uploads.record("b" * 32, copy(42).model_copy(update={"content_key": "sha256:y"}))
    await uploads.record(
        "c" * 32, copy(43, folder_id=3).model_copy(update={"content_key": "sha256:x"})
    )
    found = await uploads.same_content(2, "H2D", "sha256:x")
    assert [(owner, found.id) for owner, found in found] == [("a" * 32, 41)]
    assert await uploads.same_content(2, "H2C", "sha256:x") == []

    await uploads.record("b" * 32, copy(41))
    # Of each output's own copies, those another output has too.
    assert await uploads.shared([41], "a" * 32) == {41}
    assert await uploads.shared([42], "b" * 32) == set()
    [kept] = [c for c in await uploads.for_output("b" * 32) if c.id == 41]
    assert kept.content_key is None
    await uploads.record("a" * 32, copy(41))
    [still] = await uploads.same_content(2, "H2D", "sha256:x")
    assert still[1].content_key == "sha256:x"
