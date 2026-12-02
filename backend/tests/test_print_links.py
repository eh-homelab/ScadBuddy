"""`PrintLinkStore` (#306): which Bambuddy archives an output's prints produced."""

from __future__ import annotations

from collections.abc import Iterator
from datetime import timedelta

import psycopg
import pytest
from psycopg.types.json import Jsonb

from scadbuddy.bambuddy.print_links import (
    ImportTargetGoneError,
    LanArchiveLink,
    PrintImport,
    PrintLink,
    PrintLinkStore,
    PrintReprint,
    PrintSend,
    forget_library_imports,
)
from scadbuddy.bambuddy.subject import PrintSubject
from scadbuddy.bambuddy.uploads import BambuddyUploadStore, LibraryCopy, SlicedCopy
from scadbuddy.render.projection import JobProjection

OUTPUT = "a" * 32
OTHER = "b" * 32
OUT = PrintSubject.output(OUTPUT)
OTH = PrintSubject.output(OTHER)
LIBRARY = PrintSubject.library(89)

pytestmark = pytest.mark.requires_postgres


@pytest.fixture
def jobs(pg_conninfo: str) -> Iterator[JobProjection]:
    store = JobProjection(pg_conninfo, pool_size=2)
    store.open()
    try:
        yield store
    finally:
        store.close()


@pytest.fixture
def links(jobs: JobProjection) -> PrintLinkStore:
    return PrintLinkStore(jobs.pool)


def link(archive_id: int, **fields: object) -> PrintLink:
    return PrintLink(archive_id=archive_id, matched_by="queue_item", **fields)  # type: ignore[arg-type]


def test_the_table_is_created_on_a_fresh_database(jobs: JobProjection, pg_conninfo: str) -> None:
    with psycopg.connect(pg_conninfo) as conn:
        columns = {
            row[0]
            for row in conn.execute(
                "SELECT column_name FROM information_schema.columns"
                " WHERE table_schema = current_schema() AND table_name = 'print_links'"
            )
        }
    assert {"subject", "archive_id", "queue_item_id", "matched_by", "first_seen"} <= columns


async def test_links_list_in_the_order_they_were_seen(links: PrintLinkStore) -> None:
    await links.record(OUT, link(18, queue_item_id=34, plate_id=1, printer_id=1))
    await links.record(OUT, link(32, queue_item_id=90))
    await links.record(OTH, link(40))

    assert [row.archive_id for row in await links.for_subject(OUT)] == [18, 32]
    [first, _] = await links.for_subject(OUT)
    assert (first.queue_item_id, first.plate_id, first.printer_id) == (34, 1, 1)
    assert first.first_seen is not None


async def test_recording_the_same_archive_again_keeps_the_first_sighting(
    links: PrintLinkStore,
) -> None:
    await links.record(OUT, link(16, queue_item_id=27))
    first = (await links.for_subject(OUT))[0].first_seen
    await links.record(OUT, link(16, queue_item_id=31))

    [only] = await links.for_subject(OUT)
    assert (only.queue_item_id, only.first_seen) == (27, first)


async def test_an_archive_is_looked_up_by_id(links: PrintLinkStore) -> None:
    await links.record(OUT, link(18))

    assert await links.output_for(18) == OUTPUT
    assert await links.output_for(99) is None


async def test_the_queue_items_already_linked(links: PrintLinkStore) -> None:
    await links.record(OUT, link(18, queue_item_id=34))
    await links.record(OUT, PrintLink(archive_id=19, matched_by="content_hash"))

    assert await links.linked_queue_items(OUT) == {34}


async def test_deleting_outputs_deletes_their_links(links: PrintLinkStore) -> None:
    await links.record(OUT, link(18))
    await links.record(OTH, link(40))

    await links.delete_outputs([OUTPUT])

    assert await links.for_subject(OUT) == []
    assert await links.output_for(40) == OTHER


async def test_a_slice_keeps_the_hash_of_its_file(jobs: JobProjection) -> None:
    uploads = BambuddyUploadStore(jobs.pool)
    await uploads.record(OUTPUT, LibraryCopy(id=11, folder_id=2, target_key="H2C"))
    await uploads.record_sliced(OUTPUT, 11, SlicedCopy(id=21))

    await uploads.record_slice_hash(OUTPUT, 21, "f0744d1e")

    [copy] = await uploads.for_output(OUTPUT)
    assert copy.sliced == [SlicedCopy(id=21, file_hash="f0744d1e")]


async def test_a_page_has_one_row_per_archive_newest_first(links: PrintLinkStore) -> None:
    # #308: the prints list is driven by this table, keyed by archive.
    await links.record(OUT, link(18, printer_id=1))
    await links.record(OUT, link(32))
    await links.record(OTH, link(40))
    # A second output reaching the same archive: the first one to see it keeps it.
    await links.record(OTH, link(18))

    page = await links.page(limit=10)

    assert [(row.archive_id, row.output_id) for row in page] == [
        (40, OTHER),
        (32, OUTPUT),
        (18, OUTPUT),
    ]
    assert page[2].printer_id == 1


async def test_a_page_continues_below_a_cursor_and_is_bounded(links: PrintLinkStore) -> None:
    for archive_id in (10, 11, 12, 13):
        await links.record(OUT, link(archive_id))

    assert [row.archive_id for row in await links.page(limit=2)] == [13, 12]
    assert [row.archive_id for row in await links.page(before=12, limit=2)] == [11, 10]
    assert await links.page(before=10, limit=2) == []


async def test_a_page_can_be_limited_to_some_outputs(links: PrintLinkStore) -> None:
    await links.record(OUT, link(18))
    await links.record(OTH, link(40))

    assert [row.archive_id for row in await links.page(limit=10, subjects=[OUT])] == [18]
    assert await links.page(limit=10, subjects=[]) == []


async def test_one_archive_is_found_with_its_output(links: PrintLinkStore) -> None:
    await links.record(OUT, link(18, plate_id=2))

    found = await links.linked(18)

    assert found is not None
    assert (found.output_id, found.archive_id, found.plate_id) == (OUTPUT, 18, 2)
    assert await links.linked(99) is None


async def test_a_filtered_page_keeps_each_archive_with_the_output_that_saw_it_first(
    links: PrintLinkStore,
) -> None:
    # #609 review: the owner is chosen before the output filter, as `linked` does, so
    # a filter never hands an archive to a later output.
    await links.record(OUT, link(35))
    await links.record(OTH, link(35))
    await links.record(OTH, link(36))

    assert [row.archive_id for row in await links.page(limit=10, subjects=[OTH])] == [36]
    [owned] = await links.page(limit=10, subjects=[OUT])
    assert (owned.archive_id, owned.output_id) == (35, OUTPUT)
    found = await links.linked(35)
    assert found is not None and found.output_id == OUTPUT


async def test_every_lookup_agrees_on_the_owner_when_two_links_tie(
    links: PrintLinkStore, jobs: JobProjection
) -> None:
    # #609 review: `output_for`, `linked` and `page` break a first_seen tie the same
    # way (the lower output id), so the proxy and the prints API name one owner.
    await links.record(OTH, link(35))
    await links.record(OUT, link(35))
    with jobs.pool.connection() as conn:
        conn.execute(
            "UPDATE print_links SET first_seen = '2026-09-28T10:00:00Z' WHERE archive_id = 35"
        )

    assert await links.output_for(35) == OUTPUT
    found = await links.linked(35)
    assert found is not None and found.output_id == OUTPUT
    [row] = await links.page(limit=10)
    assert row.output_id == OUTPUT


def test_the_owner_lookup_has_an_index_in_its_order(jobs: JobProjection, pg_conninfo: str) -> None:
    # #609 review: the page's DISTINCT ON walks (archive_id DESC, imports last (#4698,
    # #6394: a library file's import too),
    # outputs first, first_seen, subject); an index in that order spares it a sort of the
    # whole table.
    with psycopg.connect(pg_conninfo) as conn:
        definitions = [
            row[0]
            for row in conn.execute(
                "SELECT indexdef FROM pg_indexes WHERE schemaname = current_schema()"
                " AND tablename = 'print_links'"
            )
        ]
    owner = (
        "(archive_id DESC, ((matched_by = 'import'::text)), ((subject ~~ 'library:%'::text)),"
        " first_seen, subject)"
    )
    assert any(owner in d for d in definitions), definitions


async def test_a_library_file_and_an_output_share_one_link_shape(links: PrintLinkStore) -> None:
    # #1750: one subject-keyed table; an archive both name is the output's.
    await links.record(LIBRARY, link(18, queue_item_id=51))
    await links.record(OUT, link(18, queue_item_id=34))
    await links.record(LIBRARY, link(19, queue_item_id=52))

    found = await links.linked(18)
    assert found is not None
    assert (found.subject, found.output_id, found.library_file_id) == (OUT.key, OUTPUT, None)
    library = await links.linked(19)
    assert library is not None
    assert (library.subject, library.output_id, library.library_file_id) == (LIBRARY.key, None, 89)
    assert [row.archive_id for row in await links.for_subject(LIBRARY)] == [18, 19]
    # A filter by outputs leaves every library file's out.
    assert [row.archive_id for row in await links.page(limit=10, subjects=[OUT])] == [18]
    # #1755 (H4): and one by the library file leaves the outputs' out, the archive both
    # name included: it is the output's.
    assert [row.archive_id for row in await links.page(limit=10, subjects=[LIBRARY])] == [19]


async def test_sends_are_recorded_per_subject_once_per_queue_item(links: PrintLinkStore) -> None:
    # #1750: what each run queued, for either kind of print.
    await links.record_sends(
        OUT,
        [
            PrintSend(queue_item_id=51, plate_id=1, printer_id=2, project_id=7, slice_job_id=9),
            PrintSend(queue_item_id=52, plate_id=2, printer_id=2, slice_job_id=10),
        ],
    )
    await links.record_sends(LIBRARY, [PrintSend(queue_item_id=60, plate_id=1, printer_id=2)])
    # A retried record changes nothing: the first one is kept.
    await links.record_sends(OUT, [PrintSend(queue_item_id=51, plate_id=3)])

    sent = await links.sends_for(OUT)
    assert [(s.queue_item_id, s.plate_id, s.project_id, s.slice_job_id) for s in sent] == [
        (51, 1, 7, 9),
        (52, 2, None, 10),
    ]
    assert all(s.first_seen is not None for s in sent)
    assert [s.queue_item_id for s in await links.sends_for(LIBRARY)] == [60]


async def test_a_reprint_marks_its_item_and_is_no_send(links: PrintLinkStore) -> None:
    """#3741 review: ScadBuddy's reprint of an archive marks its queue item, with the
    archive it reprints. It is not a send: not pending for the library linking pass, not
    a subject's run, and it goes with its subject."""
    await links.record_sends(LIBRARY, [PrintSend(queue_item_id=51, plate_id=1, printer_id=2)])
    await links.link_library(51, 40, "cube.3mf")
    await links.record_reprint(LIBRARY, PrintReprint(queue_item_id=70, archive_id=40))
    await links.record_reprint(OUT, PrintReprint(queue_item_id=71, archive_id=18))

    assert await links.pending_library(10, max_age=timedelta(days=180)) == []
    assert [s.queue_item_id for s in await links.last_run(LIBRARY)] == [51]
    assert await links.sends_for(OUT) == []
    matches = await links.jobs(queue_items=[70, 71])
    assert (matches.queue_items[70].library_file_id, matches.queue_items[70].archive_id) == (
        89,
        40,
    )
    assert (matches.queue_items[71].output_id, matches.queue_items[71].run_id) == (OUTPUT, None)

    await links.delete_outputs([OUTPUT])
    assert 71 not in (await links.jobs(queue_items=[71])).queue_items


async def test_a_send_names_its_item_before_a_reprint_or_a_link(links: PrintLinkStore) -> None:
    """#3741 review: `jobs` reads an item's records in a fixed order, the send first, so
    an item with more than one record always names the send's run."""
    await links.record_reprint(OTH, PrintReprint(queue_item_id=80, archive_id=18))
    await links.record(LIBRARY, link(19, queue_item_id=80))
    await links.record_sends(OUT, [PrintSend(queue_item_id=80, run_id="r1")])

    job = (await links.jobs(queue_items=[80])).queue_items[80]

    assert (job.subject, job.run_id) == (OUT.key, "r1")


async def test_print_links_name_slug_from_outputs(
    links: PrintLinkStore, jobs: JobProjection
) -> None:
    """#7257: a send, a reprint and a link of an output name its slug from its
    ``outputs`` row (release B dropped ``output_index``)."""
    with jobs.pool.connection() as conn:
        conn.execute(
            "INSERT INTO outputs (output_id, slug, meta, created_at)"
            " VALUES (%s, 'sign', '{}', clock_timestamp())",
            (OUTPUT,),
        )
    await links.record_sends(OUT, [PrintSend(queue_item_id=95, plate_id=1)])
    await links.record_reprint(OUT, PrintReprint(queue_item_id=96, archive_id=18))
    await links.record(OUT, link(97, queue_item_id=97))
    matches = (await links.jobs(queue_items=[95, 96, 97])).queue_items
    assert [matches[item].slug for item in (95, 96, 97)] == ["sign", "sign", "sign"]


async def test_lan_jobs_name_slug_from_outputs(links: PrintLinkStore, jobs: JobProjection) -> None:
    """#7257 (A3 review M4): a run's LAN start names its output's slug from its
    ``outputs`` row (release B dropped ``output_index``), before the run's own slug."""
    printer = "00000000-0000-4000-8000-000000007257"
    with jobs.pool.connection() as conn:
        conn.execute(
            "INSERT INTO printers (id, serial, name) VALUES (%s, 'SN7257', 'P')", (printer,)
        )
        conn.execute(
            "INSERT INTO outputs (output_id, slug, meta, created_at)"
            " VALUES (%s, 'sign', '{}', clock_timestamp())",
            (OUTPUT,),
        )
        conn.execute(
            "INSERT INTO print_runs (id, output_id, idempotency_key, status, result, printer,"
            " slug) VALUES ('r7257', %s, 'k7257', 'running', %s, %s, 'old-slug')",
            (OUTPUT, Jsonb({"lan": [{"subtask_name": "scadbuddy-r7257-p1"}]}), printer),
        )
    matches = (await links.jobs(lan_starts=[(printer, "scadbuddy-r7257-p1")])).lan_starts
    job = matches[(printer, "scadbuddy-r7257-p1")]
    assert (job.run_id, job.output_id, job.slug) == ("r7257", OUTPUT, "sign")


def _lan_runs(jobs: JobProjection, printer: str, runs: dict[str, object]) -> None:
    """Runs on ``printer``, each with one LAN start named ``scadbuddy-<run>-p1`` whose
    recorded plate is ``runs[run]``."""
    with jobs.pool.connection() as conn:
        conn.execute(
            "INSERT INTO printers (id, serial, name) VALUES (%s, %s, 'P')", (printer, printer)
        )
        for run, plate in runs.items():
            start = {"subtask_name": f"scadbuddy-{run}-p1", "plate_id": plate}
            conn.execute(
                "INSERT INTO print_runs (id, output_id, idempotency_key, status, result, printer,"
                " slug) VALUES (%s, %s, %s, 'running', %s, %s, 'sign')",
                (run, OUTPUT, f"k-{run}", Jsonb({"lan": [start]}), printer),
            )


async def test_a_reprint_names_the_plate_its_archive_was_linked_with(
    links: PrintLinkStore,
) -> None:
    """#8079: a reprint records no plate, so its item names the plate of the archive it
    reprints, from that archive's link."""
    await links.record(OUT, link(18, queue_item_id=60, plate_id=2))
    await links.record_reprint(OUT, PrintReprint(queue_item_id=61, archive_id=18))

    job = (await links.jobs(queue_items=[61])).queue_items[61]

    assert (job.archive_id, job.plate) == (18, 2)


@pytest.mark.parametrize("recorded", [None, 0])
async def test_a_lan_start_with_no_plate_names_its_archives(
    links: PrintLinkStore, jobs: JobProjection, recorded: int | None
) -> None:
    """#8079: a LAN start that recorded no plate (a start from before #4541) names the
    plate its archive link recorded. #8112: so does one that recorded plate 0, which is
    no plate (plates start at 1)."""
    printer = "00000000-0000-4000-8000-000000008079"
    _lan_runs(jobs, printer, {"r8079": recorded})
    await links.record_lan_start(
        LanArchiveLink(archive_id=42, run_id="r8079", subtask_name="scadbuddy-r8079-p1", plate_id=2)
    )

    job = (await links.jobs(lan_starts=[(printer, "scadbuddy-r8079-p1")])).lan_starts[
        (printer, "scadbuddy-r8079-p1")
    ]

    assert (job.archive_id, job.plate) == (42, 2)


async def test_a_lan_start_with_a_bad_plate_costs_only_its_own(
    links: PrintLinkStore, jobs: JobProjection
) -> None:
    """#8078: a recorded plate that is not a whole number counts as none; it does not
    fail the read, so every other LAN start keeps its job and plate. #8083: plates start
    at 1, so a plate of 0 or below counts as none too."""
    printer = "00000000-0000-4000-8000-000000008078"
    runs: dict[str, object] = {"good": 2, "frac": 2.0, "huge": 10**12, "zero": 0, "neg": -1}
    _lan_runs(jobs, printer, runs)
    names = [(printer, f"scadbuddy-{run}-p1") for run in runs]

    starts = (await links.jobs(lan_starts=names)).lan_starts

    assert [starts[name].plate for name in names] == [2, None, None, None, None]


async def test_a_library_send_is_pending_until_its_archive_is_linked(
    links: PrintLinkStore,
) -> None:
    await links.record_sends(LIBRARY, [PrintSend(queue_item_id=51, plate_id=1, printer_id=2)])
    await links.record_sends(OUT, [PrintSend(queue_item_id=52)])

    [pending] = await links.pending_library(10, max_age=timedelta(days=30))
    assert (pending.queue_item_id, pending.library_file_id) == (51, 89)

    await links.link_library(51, 40, "cube.3mf")
    # A second archive for the item is not taken: the first is kept.
    await links.link_library(51, 41, "cube.3mf")

    assert await links.pending_library(10, max_age=timedelta(days=30)) == []
    found = await links.linked(40)
    assert found is not None
    assert (found.library_file_id, found.queue_item_id, found.plate_id, found.name) == (
        89,
        51,
        1,
        "cube.3mf",
    )
    assert await links.linked(41) is None


async def test_a_lan_start_s_archive_keeps_its_first_record(links: PrintLinkStore) -> None:
    """#5661: one start per archive; a second record changes nothing."""
    first = LanArchiveLink(archive_id=40, run_id="r1", subtask_name="scadbuddy-r1-p1", plate_id=1)
    assert await links.record_lan_start(first)
    assert not await links.record_lan_start(first.model_copy(update={"run_id": "r2"}))
    assert await links.record_lan_start(first), "the archive's own start, recorded before"

    assert await links.lan_start(40) == first
    assert await links.lan_start(41) is None


async def test_a_lan_start_keeps_its_first_archive(links: PrintLinkStore) -> None:
    """#8306: one archive per start. A second archive of the start's file (a reprint
    from the printer's own storage) gets no record, so no attempt sums both prints. Only
    the unique index of #8312 refuses it, through `record_lan_start_in`'s untargeted
    ``ON CONFLICT DO NOTHING`` (#8331)."""
    first = LanArchiveLink(archive_id=40, run_id="r1", subtask_name="scadbuddy-r1-p1", plate_id=1)
    assert await links.record_lan_start(first)

    assert not await links.record_lan_start(first.model_copy(update={"archive_id": 41}))

    assert await links.lan_start(41) is None
    assert await links.lan_start(40) == first


def test_the_database_refuses_a_second_archive_for_one_start(jobs: JobProjection) -> None:
    """#8312: the unique index holds one archive per start, so two records at the same
    moment cannot both pass `record_lan_start_in`'s check."""
    insert = (
        "INSERT INTO lan_print_archives (archive_id, run_id, subtask_name, plate_id)"
        " VALUES (%s, 'r1', 'scadbuddy-r1-p1', 1)"
    )
    with jobs.pool.connection() as conn:
        conn.execute(insert, (40,))
    with pytest.raises(psycopg.errors.UniqueViolation), jobs.pool.connection() as conn:
        conn.execute(insert, (41,))


async def test_deleting_outputs_deletes_the_lan_starts_no_link_names(
    links: PrintLinkStore,
) -> None:
    await links.record(OUT, PrintLink(archive_id=40, matched_by="content_hash"))
    await links.record(OUT, PrintLink(archive_id=41, matched_by="content_hash"))
    await links.record(OTH, PrintLink(archive_id=41, matched_by="content_hash"))
    for archive_id in (40, 41):
        await links.record_lan_start(
            LanArchiveLink(archive_id=archive_id, run_id="r1", subtask_name=f"s{archive_id}")
        )

    await links.delete_outputs([OUTPUT])

    assert await links.lan_start(40) is None
    assert await links.lan_start(41) is not None, "another output still prints it"


async def test_deleting_outputs_deletes_their_sends(links: PrintLinkStore) -> None:
    await links.record_sends(OUT, [PrintSend(queue_item_id=51)])
    await links.record_sends(LIBRARY, [PrintSend(queue_item_id=60)])

    await links.delete_outputs([OUTPUT])

    assert await links.sends_for(OUT) == []
    assert len(await links.sends_for(LIBRARY)) == 1


# --- #4698: a print imported onto a model ------------------------------------------

TROPHY = PrintSubject.model("basketball-trophy")


def imported(
    archive_id: int, slug: str | None = "basketball-trophy", **fields: object
) -> PrintImport:
    return PrintImport.model_validate(
        {
            "archive_id": archive_id,
            "slug": slug,
            "source": "archive",
            "filename": "basketball_trophy_elan.gcode.3mf",
            "size": 1234,
            "sha256": "ab" * 32,
            **fields,
        }
    )


async def test_an_import_links_the_archive_to_its_model(links: PrintLinkStore) -> None:
    owner = await links.record_import(imported(193), printer_id=1, plate_id=1)

    assert owner is None
    linked = await links.linked(193)
    assert linked is not None
    assert (linked.subject, linked.matched_by, linked.printer_id) == (TROPHY.key, "import", 1)
    assert (linked.output_id, linked.library_file_id, linked.slug) == (
        None,
        None,
        "basketball-trophy",
    )
    record = await links.import_of(193)
    assert record is not None
    assert (record.slug, record.source, record.size) == ("basketball-trophy", "archive", 1234)
    assert record.imported_at is not None
    [page_row] = await links.page(limit=10, subjects=[TROPHY])
    assert page_row.archive_id == 193


async def test_an_import_of_a_linked_archive_writes_nothing_and_names_the_owner(
    links: PrintLinkStore,
) -> None:
    await links.record(OUT, link(193))

    owner = await links.record_import(imported(193))

    assert owner is not None and owner.subject == OUT.key
    assert await links.import_of(193) is None
    assert await links.for_subject(TROPHY) == []


async def test_a_second_import_names_the_first(links: PrintLinkStore) -> None:
    await links.record_import(imported(193))

    owner = await links.record_import(imported(193, slug="other-model"))

    assert owner is not None and owner.subject == TROPHY.key
    record = await links.import_of(193)
    assert record is not None and record.slug == "basketball-trophy"


async def test_a_run_s_link_wins_over_an_import_made_before_it(links: PrintLinkStore) -> None:
    await links.record_import(imported(193))
    await links.record(OUT, link(193))

    owner = await links.linked(193)
    assert owner is not None and owner.subject == OUT.key
    [row] = await links.page(limit=10)
    assert (row.archive_id, row.output_id) == (193, OUTPUT)
    assert await links.output_for(193) == OUTPUT


async def test_the_linked_archives_among_some_ids(links: PrintLinkStore) -> None:
    await links.record(OUT, link(18))
    await links.record_import(imported(193))

    assert await links.linked_among([18, 19, 193]) == {18, 193}
    assert await links.linked_among([]) == set()


async def test_forgetting_a_model_forgets_its_imports(links: PrintLinkStore) -> None:
    await links.record_import(imported(193))
    await links.record_reprint(TROPHY, PrintReprint(queue_item_id=90, archive_id=193))
    await links.record(OUT, link(18))

    await links.delete_models(["basketball-trophy"])

    assert await links.linked(193) is None
    assert await links.import_of(193) is None
    assert 90 not in (await links.jobs(queue_items=[90])).queue_items
    assert await links.output_for(18) == OUTPUT


# --- #6394: an import onto a native library file ----------------------------------------

NATIVE_FILE = PrintSubject.library(1_000_000_042)


def add_file(jobs: JobProjection, file_id: int, *, print_subject: str | None = None) -> None:
    with jobs.pool.connection() as conn:
        conn.execute(
            "INSERT INTO library_files (id, name, size, sha256, blob_key, media_type,"
            " print_subject) VALUES (%s, 'cube.3mf', 1, 'ab', %s, 'model/3mf', %s)",
            (file_id, f"library/{file_id}", print_subject),
        )


@pytest.fixture
def stands(jobs: JobProjection) -> None:
    """`NATIVE_FILE` is a live native file that no run owns."""
    add_file(jobs, 1_000_000_042)


def onto_file(archive_id: int, **fields: object) -> PrintImport:
    return imported(archive_id, slug=None, subject=NATIVE_FILE.key, **fields)


async def test_an_import_onto_a_library_file_links_it_to_that_file(
    links: PrintLinkStore, stands: None
) -> None:
    owner = await links.record_import(onto_file(193), printer_id=1, plate_id=2)

    assert owner is None
    linked = await links.linked(193)
    assert linked is not None
    assert (linked.subject, linked.matched_by, linked.slug) == (NATIVE_FILE.key, "import", None)
    assert linked.library_file_id == 1_000_000_042
    record = await links.import_of(193)
    assert record is not None
    assert (record.subject, record.slug, record.source) == (NATIVE_FILE.key, None, "archive")
    [row] = await links.page(limit=10, subjects=[NATIVE_FILE])
    assert row.archive_id == 193


def test_an_import_names_its_model_or_its_file() -> None:
    assert imported(1).subject == TROPHY.key
    with pytest.raises(ValueError, match="model or a library file"):
        imported(1, slug=None)
    with pytest.raises(ValueError, match="not the import's target"):
        imported(1, subject=NATIVE_FILE.key)
    with pytest.raises(ValueError, match="not the import's target"):
        imported(1, slug=None, subject=OUT.key)


async def test_a_run_s_link_outranks_an_import_onto_a_library_file(
    links: PrintLinkStore, stands: None
) -> None:
    # An import's link is its archive's owner last, whatever its subject: a library
    # file's import never outranks ScadBuddy's own print of another library file.
    await links.record_import(onto_file(193))
    await links.record(LIBRARY, link(193, queue_item_id=51))

    owner = await links.linked(193)
    assert owner is not None and owner.subject == LIBRARY.key
    assert [row.archive_id for row in await links.page(limit=10, subjects=[NATIVE_FILE])] == []


async def test_a_send_of_the_same_file_takes_over_the_import_s_link(
    links: PrintLinkStore, stands: None
) -> None:
    # The file's own send names the archive after the import linked it: the link becomes
    # the send's, so the send is not read again and the print is ScadBuddy's own.
    await links.record_import(onto_file(193))
    await links.record_sends(NATIVE_FILE, [PrintSend(queue_item_id=51, plate_id=1, printer_id=2)])

    await links.link_library(51, 193, "cube.3mf")

    assert await links.pending_library(10, max_age=timedelta(days=30)) == []
    owner = await links.linked(193)
    assert owner is not None
    assert (owner.matched_by, owner.queue_item_id, owner.name) == ("queue_item", 51, "cube.3mf")
    # The import is forgotten: a repeat import names the send as the owner.
    assert await links.import_of(193) is None


async def test_a_hash_match_of_the_same_file_takes_over_the_import_s_link(
    links: PrintLinkStore, stands: None
) -> None:
    await links.record_import(onto_file(193))

    await links.record(NATIVE_FILE, PrintLink(archive_id=193, matched_by="content_hash"))

    owner = await links.linked(193)
    assert owner is not None and owner.matched_by == "content_hash"
    # The send's link names no file: the import's filename is not kept as its name.
    assert owner.name is None
    assert await links.import_of(193) is None


async def test_an_import_link_is_never_a_pending_library_send(
    links: PrintLinkStore, stands: None
) -> None:
    await links.record_import(onto_file(193))

    assert await links.pending_library(10, max_age=timedelta(days=30)) == []
    assert (await links.jobs(queue_items=[193])).queue_items == {}


async def test_forgetting_a_library_file_s_imports_keeps_its_own_prints(
    links: PrintLinkStore, jobs: JobProjection, stands: None
) -> None:
    await links.record_import(onto_file(193))
    await links.record(NATIVE_FILE, link(18, queue_item_id=51))

    with jobs.pool.connection() as conn, conn.transaction():
        forget_library_imports(conn, [1_000_000_042])

    assert await links.linked(193) is None
    assert await links.import_of(193) is None
    owner = await links.linked(18)
    assert owner is not None and owner.subject == NATIVE_FILE.key


async def test_an_import_onto_a_file_that_does_not_stand_writes_nothing(
    links: PrintLinkStore, jobs: JobProjection
) -> None:
    """#6394 review: `import_in` checks the target again in the import's transaction."""
    add_file(jobs, 1_000_000_043, print_subject="output:abc")
    copy = imported(193, slug=None, subject="library:1000000043")

    with pytest.raises(ImportTargetGoneError, match="per-print copy"):
        await links.record_import(copy)
    with pytest.raises(ImportTargetGoneError, match="deleted or replaced"):
        await links.record_import(onto_file(194))

    assert await links.linked(193) is None and await links.linked(194) is None
    assert await links.import_of(193) is None


async def test_grouping_rows_name_each_owner_once_with_its_outputs_slug(
    links: PrintLinkStore, jobs: JobProjection
) -> None:
    with jobs.pool.connection() as conn:
        conn.execute(
            "INSERT INTO outputs (output_id, slug, meta, created_at)"
            " VALUES (%s, 'sign', '{}', clock_timestamp())",
            (OUTPUT,),
        )
    await links.record(OUT, link(41))
    await links.record(OTH, link(41))
    await links.record(LIBRARY, link(42))
    await links.record(PrintSubject.model("vase"), link(43))
    rows = await links.grouping_rows(None)
    assert [(r.archive_id, r.output_id, r.slug, r.library_file_id) for r in rows] == [
        (43, None, "vase", None),
        (42, None, None, 89),
        (41, OUTPUT, "sign", None),
    ]
    assert rows[2].subject == OUT.key
    only = await links.grouping_rows([LIBRARY])
    assert [r.archive_id for r in only] == [42]
    assert await links.grouping_rows([]) == []
