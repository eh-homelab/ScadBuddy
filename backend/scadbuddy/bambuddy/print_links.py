"""Which Bambuddy archives a print produced (#306, epic #305), and what each run
queued (#1750).

An archive is Bambuddy's record of one print: its outcome, photos and timelapse. It is
created when the print is dispatched, and the queue item it came from gets its id
(``queue_item.archive_id``; verified live on 1.2.5.6, see the print-history plan §1).
ScadBuddy stores only the link, never the archive: Bambuddy stays the source of truth.

Each row of ``print_sends`` and ``print_links`` is keyed by the print's subject
(`subject.PrintSubject`): an output, or a Bambuddy library file (#976). The two kinds
share both tables (#1750).

- ``print_sends``: each queue item a run queued, written by its source's ``record()``
  as each plate is queued (`print_source.record_sends`).
- ``print_reprints``: each queue item ScadBuddy's reprint of an archive queued
  (`operations.py` ``reprint_run``, #3741), with the archive it reprints. It is not a
  send: no run queued it, and that archive is linked already, so the library linking
  pass, a subject's last run and an order's archives never read it. Only `jobs` does.
- ``print_links``: each archive a subject's print produced. Two ways a link is found
  (``matched_by``): ``queue_item``, the queue item ScadBuddy created reports
  ``archive_id``; ``content_hash``, once the item is gone, an archive whose
  ``content_hash`` equals a sliced file of the subject's
  (`linking.link_subject_by_hash`, a library file's since #1755), or of a LAN start,
  which has no queue item (`linking.link_lan_starts`, #5724). A library file's
  sends are linked once their item names an archive (`linking.link_library_prints`).
  An archive two subjects name is the output's.

``print_sends`` and ``print_links`` are created by ``*_print_subjects.sql``, from
``output_bambuddy_prints`` and ``library_bambuddy_prints``, which
``*_drop_legacy_print_links.sql`` (#1772) drops.

``print_imports`` holds what each import read (#4698): an archive ScadBuddy did not
start, that a person linked to a model, or (#6394) to a native library file. Its
``print_links`` row has the subject ``model:<slug>`` or ``library:<file id>`` (the
import's ``subject``) and ``matched_by`` ``import``, and both rows are written in one
transaction (`PrintLinkStore.record_import`), only while no link names the archive. An
import's link owns its archive last, whatever its subject (`_OWNER_ORDER`), and a link of
ScadBuddy's own print of the same library file takes its row over (`_TAKE_OVER_IMPORT`).
A purged library file forgets its imports (`forget_library_imports`); a file only in the
trash keeps them, so a restore loses nothing.

``lan_print_archives`` holds the LAN start each archive became (#5661). It is keyed by
the archive, has no subject column, and is created by
``20261108T1604Z_lan_print_archives.sql``. The API writes it as it reads a link found by
hash whose file the start uploaded: on the print's first read
(`print_history._run_by_file`, rule `lan_files.start_by_file`), or as the prints list
links the print (`print_history._link_lan_prints`, #5724), which looks only for the
starts no row here names. An order attempt's archive read writes it too, for a print that
nobody opened (`orders/archives.py` `link_lan_archives`, #8281). The list's scan and the
orders read match all the archives of one read together (`lan_files.starts_by_files`,
#8316): two archives of one read that name one start record neither. One archive per
start: a start that another archive became already gets no second row
(`record_lan_start_in`, held by the unique index of #8312).
A LAN start has no queue item, so no send names it.

`PrintLinkStore.jobs` reads these records, with ``print_runs``' LAN starts, to mark the
queue items and printer jobs ScadBuddy queued or started (#3741, `ScadBuddyJob`). An order
attempt finds its LAN run's archives through them (`OrderStore.run_archives`, #8124).
"""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator, Callable, Iterable, Sequence
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from typing import Any, Literal, Protocol, Self

from psycopg import AsyncConnection, Connection
from psycopg.errors import LockNotAvailable
from psycopg.rows import DictRow
from psycopg_pool import ConnectionPool
from pydantic import BaseModel, ConfigDict, model_validator

from scadbuddy.bambuddy.print_groups import GroupingRow
from scadbuddy.bambuddy.subject import PrintSubject

MatchedBy = Literal["queue_item", "content_hash", "import"]

#: Where an imported print's 3MF was read from (#4698, `bambuddy/print_import.py`).
ImportSource = Literal["archive", "archive_source", "library", "printer"]

#: The first key of ``pg_advisory_xact_lock(int, int)`` that serialises the imports of
#: one archive ("SBPI").
IMPORT_LOCK_CLASS = 0x5342_5049
#: The class of `PrintLinkStore.import_lock`'s session lock, one per archive.
IMPORT_SESSION_LOCK_CLASS = 0x5342_5053
#: How long an import waits for another import of the same archive before it is refused
#: (`ImportBusyError`), so requests never pile up behind a slow FTP read or new model.
IMPORT_LOCK_WAIT_S = 30.0


class ImportBusyError(Exception):
    """Another import of the archive held `PrintLinkStore.import_lock` past
    `IMPORT_LOCK_WAIT_S`."""


class PrintLink(BaseModel):
    archive_id: int
    matched_by: MatchedBy
    queue_item_id: int | None = None
    plate_id: int | None = None
    printer_id: int | None = None
    #: When ScadBuddy first saw the link; set by the database.
    first_seen: datetime | None = None


class LinkedPrint(PrintLink):
    """A link with what it is a print of: one print of the prints API (#308). Its
    ``subject`` key, and that subject as the API names it: an output (``output_id``) or
    a Bambuddy library file (``library_file_id``, #976)."""

    subject: str
    output_id: str | None = None
    library_file_id: int | None = None
    #: A library file's name as its queue item reported it; None for an output's.
    name: str | None = None
    #: The model an imported print is linked to (#4698); None for an output's or a
    #: library file's print.
    slug: str | None = None


class PrintImport(BaseModel):
    """What an import read (#4698): what it linked the print to, the source the person
    chose, and the file."""

    # `subject` is always set once validated, so a response always has it.
    model_config = ConfigDict(json_schema_serialization_defaults_required=True)

    archive_id: int
    #: What the print was imported onto, its link's subject (#6394): ``model:<slug>``, or
    #: ``library:<file id>`` for a native library file. Made from ``slug`` when not given.
    subject: str = ""
    #: The model it was imported onto; None for an import onto a library file.
    slug: str | None = None
    source: ImportSource
    #: The library file chosen, or the library copy a printer file was kept as.
    library_file_id: int | None = None
    printer_id: int | None = None
    printer_path: str | None = None
    filename: str
    size: int | None = None
    sha256: str | None = None
    #: The printed file's SHA-256: the archive's ``content_hash``, whatever the source
    #: (#4699: a slicer project's ``sha256`` is not the printed file's).
    content_hash: str | None = None
    #: Whether the import made its model (``new_model``), so a repeat answers the same.
    created_model: bool = False
    #: Set by the database.
    imported_at: datetime | None = None

    @model_validator(mode="after")
    def _target(self) -> Self:
        if not self.subject:
            if self.slug is None:
                raise ValueError("an import names a model or a library file")
            self.subject = PrintSubject.model(self.slug).key
        target = PrintSubject.parse(self.subject)
        if target.kind == "output" or target.slug != self.slug:
            raise ValueError(f"{self.subject!r} is not the import's target")
        return self


class PrintSend(BaseModel):
    """One queue item a run queued (#1750), whatever it printed."""

    queue_item_id: int
    plate_id: int | None = None
    printer_id: int | None = None
    project_id: int | None = None
    slice_job_id: int | None = None
    #: The print run that queued it (#1751); None for a send recorded before.
    run_id: str | None = None
    #: When it was recorded; set by the database.
    first_seen: datetime | None = None


class LanArchiveLink(BaseModel):
    """The LAN start an archive became (#5661): the run that started it, the name it
    started under (`LanStarted.subtask_name`) and its plate."""

    archive_id: int
    run_id: str
    subtask_name: str
    plate_id: int | None = None


def record_lan_start_in(conn: Connection[DictRow], link: LanArchiveLink) -> bool:
    """`PrintLinkStore.record_lan_start` on ``conn``: the order attempt's archive read
    records it in its own connection (`orders/store.py` `OrderStore.record_lan_start`,
    #8281). One start per archive and one archive per start: the first record is kept.
    A start that another archive became already gets no second archive (#8306): a failed
    LAN print printed again from the printer's own storage makes a second archive of the
    same file, and an order attempt then adds the grams and seconds of both prints. The
    table's unique index on the start (#8312) holds this for two records at the same
    moment too, so a conflict on either key writes nothing. True when the archive's
    record is this start, written now or before."""
    conn.execute(
        "INSERT INTO lan_print_archives (archive_id, run_id, subtask_name, plate_id)"
        " VALUES (%(archive)s, %(run)s, %(start)s, %(plate)s)"
        " ON CONFLICT DO NOTHING",
        {
            "archive": link.archive_id,
            "run": link.run_id,
            "start": link.subtask_name,
            "plate": link.plate_id,
        },
    )
    row = conn.execute(
        "SELECT 1 FROM lan_print_archives"
        " WHERE archive_id = %s AND run_id = %s AND subtask_name = %s",
        (link.archive_id, link.run_id, link.subtask_name),
    ).fetchone()
    return row is not None


class PrintReprint(BaseModel):
    """A queue item ScadBuddy's reprint of an archive queued (#3741)."""

    queue_item_id: int
    #: The archive it reprints, which is linked to the subject.
    archive_id: int


class ReprintRecorder(Protocol):
    """Where the queue item ScadBuddy's reprint queued is recorded: `PrintLinkStore` in
    the API, `crud.print.RemoteReprints` in the print worker, which reaches no SQL for
    it (#3741, #5295)."""

    async def record_reprint(self, subject: PrintSubject, reprint: PrintReprint) -> None: ...


#: How a job was found to be ScadBuddy's (#3741): a record of its queue item (the send a
#: run recorded, the reprint ScadBuddy recorded, or a link that names the item), or the
#: ``subtask_name`` a run's LAN start recorded on that printer.
JobMatchedBy = Literal["queue_item", "lan_start"]


class ScadBuddyJob(BaseModel):
    """A queue item or printer job that ScadBuddy queued or started (#3741): what the
    Prints page's "Queued from ScadBuddy" badge marks. It is found only by a record of
    that job itself (`PrintLinkStore.jobs`): its queue item's send, reprint or link, or,
    for a printer job with no Bambuddy queue item, a run's LAN start on that printer. An
    archive ScadBuddy linked is not enough, since Bambuddy's own reprint of it prints the
    same archive. So a job queued from Bambuddy has none. A job started on the printer
    itself has none, unless it has the name of a run's LAN start on that printer whose
    end the run has not recorded."""

    #: The print subject's key: ``output:<id>`` or ``library:<file id>``.
    subject: str
    output_id: str | None = None
    library_file_id: int | None = None
    #: The output's template, when ScadBuddy knows it, or the model an imported print is
    #: linked to (#4698, its reprint); ``None`` for a library file.
    slug: str | None = None
    #: The print run that queued or started it. ``None`` for ScadBuddy's reprint of an
    #: archive (an operation, not a run), and for an item only a link names (a send from
    #: before ``print_sends`` recorded runs, #1751).
    run_id: str | None = None
    #: The archive ScadBuddy linked to this item or start (its print is
    #: ``/prints/{archive_id}``); ``None`` until one is linked.
    archive_id: int | None = None
    matched_by: JobMatchedBy
    #: The plate it prints (#8031): what its send, its LAN start or the archive it
    #: reprints recorded; ``None`` when none did, which pictures as plate 1.
    plate: int | None = None
    #: The sliced file a LAN start printed (#8618), in the library that serves
    #: (`api/library_print.py`): what the start recorded, else, for a start of the run's
    #: first plate, the run's own (`PrintRunResult.sliced_library_file_id`, that plate's).
    #: ``None`` for a queue item, whose sliced file is Bambuddy's queue item's own
    #: (`pictures.queue_item_picture`), and for a start that names none.
    sliced_library_file_id: int | None = None


@dataclass(frozen=True)
class JobMatches:
    """`PrintLinkStore.jobs`'s answer: each key that matched, and the job it is."""

    queue_items: dict[int, ScadBuddyJob] = field(default_factory=dict)
    #: By ``(registry printer id, subtask_name)``.
    lan_starts: dict[tuple[str, str], ScadBuddyJob] = field(default_factory=dict)


def _output_id_of(column: str) -> str:
    """SQL for the output id a subject column names, or NULL for a library file's."""
    return f"CASE WHEN {column} LIKE 'output:%%' THEN substr({column}, 8) END"


def _job(row: dict[str, Any], subject: PrintSubject, matched_by: JobMatchedBy) -> ScadBuddyJob:
    return ScadBuddyJob(
        subject=subject.key,
        output_id=subject.output_id,
        library_file_id=subject.file_id,
        slug=row["slug"] if subject.output_id is not None else subject.slug,
        run_id=row["run_id"],
        archive_id=row["archive_id"],
        matched_by=matched_by,
        plate=row["plate_id"],
        sliced_library_file_id=row.get("sliced_library_file_id"),
    )


#: The queue items a send recorded, each with the archive linked by that item; those a
#: reprint recorded, each with the archive it reprints; then those only a link names by
#: the item (a send from before ``print_sends``, #1750). Each row has its kind's
#: ``rank``, and the rows come ordered by item and rank, so an item with records of
#: more than one kind is named by the first: the send, then the reprint, then the link.
_QUEUE_JOBS = (
    "SELECT * FROM ("
    "SELECT 0 AS rank, s.queue_item_id, s.subject, s.run_id,"
    " COALESCE(o.slug, r.slug) AS slug,"
    " (SELECT l.archive_id FROM print_links l WHERE l.queue_item_id = s.queue_item_id"
    "  AND l.subject = s.subject ORDER BY l.first_seen LIMIT 1) AS archive_id,"
    " s.plate_id"
    " FROM print_sends s"
    " LEFT JOIN print_runs r ON r.id = s.run_id"
    f" LEFT JOIN outputs o ON o.output_id = {_output_id_of('s.subject')}"
    " WHERE s.queue_item_id = ANY(%(ids)s)"
    " UNION ALL"
    " SELECT 1 AS rank, p.queue_item_id, p.subject, NULL::text AS run_id, o.slug,"
    " p.archive_id,"
    " (SELECT l.plate_id FROM print_links l WHERE l.archive_id = p.archive_id"
    "  AND l.subject = p.subject ORDER BY l.first_seen LIMIT 1) AS plate_id"
    " FROM print_reprints p"
    f" LEFT JOIN outputs o ON o.output_id = {_output_id_of('p.subject')}"
    " WHERE p.queue_item_id = ANY(%(ids)s)"
    " UNION ALL"
    " SELECT * FROM (SELECT DISTINCT ON (l.queue_item_id) 2 AS rank, l.queue_item_id,"
    " l.subject, NULL::text AS run_id, o.slug, l.archive_id, l.plate_id"
    " FROM print_links l"
    f" LEFT JOIN outputs o ON o.output_id = {_output_id_of('l.subject')}"
    " WHERE l.queue_item_id = ANY(%(ids)s) AND NOT EXISTS"
    "  (SELECT 1 FROM print_sends s WHERE s.queue_item_id = l.queue_item_id)"
    " ORDER BY l.queue_item_id, (l.subject LIKE 'library:%%'), l.first_seen, l.subject)"
    " AS legacy"
    ") AS jobs ORDER BY queue_item_id, rank"
)


def _whole_id(document: str) -> str:
    """SQL for the ``sliced_library_file_id`` of the JSON ``document``, or NULL unless it
    is a whole number from 1 that fits a bigint: one odd value fails no card."""
    field = f"{document}->'sliced_library_file_id'"
    text = f"{document}->>'sliced_library_file_id'"
    return (
        f"CASE WHEN jsonb_typeof({field}) = 'number' AND {text} ~ '^[1-9][0-9]{{0,17}}$'"
        f" THEN ({text})::bigint END"
    )


#: The runs on these printers whose result records a LAN start under one of these
#: names that the run has not seen end (`LanStarted.ended`), with the archive that
#: start became when one is recorded, and the plate the start recorded
#: (`LanStarted.plate_id`), else the plate its archive link recorded. A recorded plate
#: that is not a whole number from 1 with at most nine digits counts as none, so one bad
#: entry cannot fail the query for every card (#8078), and plate 0, which is no plate
#: (plates start at 1), falls back to the archive's (#8083). The sliced file (#8618) is
#: the one the start recorded (`LanStarted.sliced_library_file_id`), else, for a start
#: from before it of the plate the run's first start printed (that start, or a copy of
#: it), the run's own, which is its first plate's (`PrintRunResult`); a start of
#: another plate names none. An id that is not a whole number from 1 counts as none.
_LAN_JOBS = (
    "SELECT r.id AS run_id, r.output_id AS run_subject, r.printer::text AS printer,"
    " e.name, COALESCE(o.slug, r.slug) AS slug, a.archive_id,"
    " COALESCE(e.plate_id, a.plate_id) AS plate_id,"
    " COALESCE(e.sliced, CASE WHEN e.raw_plate IS NOT DISTINCT FROM r.result->'lan'->0->'plate_id'"
    f" THEN {_whole_id('r.result')} END) AS sliced_library_file_id"
    " FROM print_runs r CROSS JOIN LATERAL (SELECT x->>'subtask_name' AS name,"
    "  CASE WHEN jsonb_typeof(x->'plate_id') = 'number'"
    "   AND x->>'plate_id' ~ '^[1-9][0-9]{0,8}$' THEN (x->>'plate_id')::int END"
    f"  AS plate_id, x->'plate_id' AS raw_plate, {_whole_id('x')} AS sliced"
    "  FROM jsonb_array_elements(CASE WHEN jsonb_typeof(r.result->'lan') = 'array'"
    "   THEN r.result->'lan' END) AS x WHERE x->>'ended' IS NULL) AS e"
    " LEFT JOIN lan_print_archives a ON a.run_id = r.id AND a.subtask_name = e.name"
    " LEFT JOIN outputs o ON o.output_id ="
    "  CASE WHEN r.output_id LIKE 'library:%%' THEN NULL ELSE r.output_id END"
    " WHERE r.printer = ANY(%(printers)s::uuid[]) AND e.name = ANY(%(names)s)"
)


class PendingLibraryPrint(BaseModel):
    """A library file's queue item whose archive is not known yet (#976)."""

    queue_item_id: int
    library_file_id: int


#: A subject that is a library file's; every other is an output's.
_LIBRARY = "subject LIKE 'library:%%'"

#: An import's link (#4698), onto a model or (#6394) a library file.
_IMPORT = "matched_by = 'import'"

#: Which of an archive's links owns it: an output's before a library file's, both before
#: an import's, whatever its subject (#4698 review: ScadBuddy links its own prints lazily,
#: so a run's link can come after an import and must still own the print; #6394: a
#: library file's import too), then the first seen, the lower subject on a tie. Every
#: lookup of an owner orders by this, so the proxy's gate, the list and the detail can
#: never name different owners (#609 review). The ``print_links_owner`` index is in this
#: order.
_OWNER_ORDER = f"({_IMPORT}), ({_LIBRARY}), first_seen, subject, queue_item_id"

#: A link of ScadBuddy's own print of a library file whose archive a person imported onto
#: that file first (#6394) takes the import's row over: the row's key is the same, and the
#: print is ScadBuddy's own, so it keeps nothing of the import (its ``name`` is the send's,
#: and its ``print_imports`` row goes, `_take_over`). Any other link already there is kept
#: as it is.
_TAKE_OVER_IMPORT = (
    " ON CONFLICT (subject, archive_id) DO UPDATE SET matched_by = EXCLUDED.matched_by,"
    " queue_item_id = EXCLUDED.queue_item_id,"
    " plate_id = COALESCE(EXCLUDED.plate_id, print_links.plate_id),"
    " printer_id = COALESCE(EXCLUDED.printer_id, print_links.printer_id),"
    " name = EXCLUDED.name"
    " WHERE print_links.matched_by = 'import'"
    # `xmax` is non-zero on the row an upsert updated, zero on one it inserted.
    " RETURNING subject, archive_id, xmax <> 0 AS took_over"
)


def _take_over(conn: Connection[DictRow], insert: str, params: Any) -> None:
    """Run a link's ``insert`` (ending in `_TAKE_OVER_IMPORT`) and forget the import of
    each archive whose import link it took over (#6394 review): a repeat import then
    names ScadBuddy's own print as the owner, never answers the import."""
    with conn.transaction():
        rows = conn.execute(insert, params).fetchall()
        for row in rows:
            if row["took_over"]:
                conn.execute(
                    "DELETE FROM print_imports WHERE archive_id = %s AND subject = %s",
                    (row["archive_id"], row["subject"]),
                )


class ImportTargetGoneError(LookupError):
    """The library file an import names is not a file it can link to (#6394): trashed,
    gone, or a run's per-print copy, which its sweep trashes and whose purge would forget
    the import."""

    def __init__(self, file_id: int, reason: str) -> None:
        super().__init__(f"library file {file_id} {reason}")
        self.file_id = file_id
        self.reason = reason


#: Why a native file cannot be an import's target (`require_import_target`).
PER_PRINT_COPY = (
    "is a per-print copy a print run made, which ScadBuddy's sweep trashes: import onto"
    " the file it was copied from"
)
NOT_STANDING = "was deleted or replaced in ScadBuddy's library: choose the file again"


def require_import_target(conn: Connection[DictRow], file_id: int) -> None:
    """Raise `ImportTargetGoneError` unless ``file_id`` is a live native file that no run
    owns (#6394), read on the caller's connection. ``FOR SHARE`` holds the row until the
    caller's transaction ends, so a trash (which locks it ``FOR UPDATE``) cannot come
    between the check and the import's rows."""
    row = conn.execute(
        "SELECT print_subject FROM library_files WHERE id = %s AND deleted_at IS NULL FOR SHARE",
        (file_id,),
    ).fetchone()
    if row is None:
        raise ImportTargetGoneError(file_id, NOT_STANDING)
    if row["print_subject"] is not None:
        raise ImportTargetGoneError(file_id, PER_PRINT_COPY)


#: One row per archive: its owner, by `_OWNER_ORDER` after ``archive_id``.
_LINKED = "SELECT DISTINCT ON (archive_id) * FROM print_links"

#: A library file's send whose archive is not linked yet.
_UNLINKED = (
    f"{_LIBRARY} AND NOT gone AND NOT EXISTS"
    " (SELECT 1 FROM print_links l WHERE l.queue_item_id = print_sends.queue_item_id"
    "  AND l.subject = print_sends.subject)"
)


#: For sends recorded before their run was (#1073, #1751), how long before the newest
#: one an older one still counts as the same run: such sends are told apart from an
#: earlier run's only by when they were recorded.
LEGACY_RUN_WINDOW = timedelta(hours=24)


def _last_run(sends: list[PrintSend]) -> list[PrintSend]:
    """``sends`` (in the order recorded) of the newest one's run; a newest send with no
    ``run_id`` has those within `LEGACY_RUN_WINDOW` of it that have none either."""
    if not sends:
        return []
    newest = sends[-1]
    if newest.run_id is not None:
        return [send for send in sends if send.run_id == newest.run_id]
    legacy = [send for send in sends if send.run_id is None]
    if newest.first_seen is None:
        return legacy
    return [
        send
        for send in legacy
        if send.first_seen is None or newest.first_seen - send.first_seen <= LEGACY_RUN_WINDOW
    ]


def _linked_print(row: dict[str, Any]) -> LinkedPrint:
    subject = PrintSubject.parse(row["subject"])
    return LinkedPrint.model_validate(
        {
            **row,
            "output_id": subject.output_id,
            "library_file_id": subject.file_id,
            "slug": subject.slug,
        }
    )


def owner_in(conn: Connection[DictRow], archive_id: int) -> LinkedPrint | None:
    """``archive_id``'s owner by `_OWNER_ORDER`, read on the caller's connection."""
    row = conn.execute(
        f"{_LINKED} WHERE archive_id = %s ORDER BY archive_id, {_OWNER_ORDER}",
        (archive_id,),
    ).fetchone()
    return _linked_print(dict(row)) if row is not None else None


def import_in(
    conn: Connection[DictRow],
    record: PrintImport,
    *,
    printer_id: int | None,
    plate_id: int | None,
) -> LinkedPrint | None:
    """`PrintLinkStore.record_import` in the caller's transaction (the automatic import,
    #4699, writes its own row in the same one): None once both rows are written, else
    the link that owns the archive already, and nothing is written. It takes the
    archive's import lock until that transaction ends. An import onto a library file
    checks again here that the file can be its target (`require_import_target`): the
    route's check came before the source was read, which can take long."""
    conn.execute(
        "SELECT pg_advisory_xact_lock(%s, %s)",
        (IMPORT_LOCK_CLASS, record.archive_id % (2**31)),
    )
    owner = owner_in(conn, record.archive_id)
    if owner is not None:
        return owner
    file_id = PrintSubject.parse(record.subject).file_id
    if file_id is not None:
        require_import_target(conn, file_id)
    # A row left by a link forgotten since (a model deleted while its copy of
    # this row stayed) is replaced.
    conn.execute(
        "INSERT INTO print_imports (archive_id, subject, slug, source, library_file_id,"
        " printer_id, printer_path, filename, size, sha256, created_model, content_hash)"
        " VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)"
        " ON CONFLICT (archive_id) DO UPDATE SET subject = EXCLUDED.subject,"
        " slug = EXCLUDED.slug,"
        " source = EXCLUDED.source, library_file_id = EXCLUDED.library_file_id,"
        " printer_id = EXCLUDED.printer_id, printer_path = EXCLUDED.printer_path,"
        " filename = EXCLUDED.filename, size = EXCLUDED.size,"
        " sha256 = EXCLUDED.sha256, created_model = EXCLUDED.created_model,"
        " content_hash = EXCLUDED.content_hash,"
        " imported_at = now()",
        (
            record.archive_id,
            record.subject,
            record.slug,
            record.source,
            record.library_file_id,
            record.printer_id,
            record.printer_path,
            record.filename,
            record.size,
            record.sha256,
            record.created_model,
            record.content_hash,
        ),
    )
    conn.execute(
        "INSERT INTO print_links"
        " (subject, archive_id, matched_by, plate_id, printer_id, name)"
        " VALUES (%s, %s, 'import', %s, %s, %s)",
        (record.subject, record.archive_id, plate_id, printer_id, record.filename),
    )
    return None


def _forget_unlinked(conn: Connection[DictRow], archive_ids: Iterable[int]) -> None:
    """Delete what ScadBuddy kept of each of ``archive_ids`` that no link names any more:
    its attachments (#3047), its LAN start and its import."""
    ids = sorted(set(archive_ids))
    if not ids:
        return
    for table in ("print_attachments", "lan_print_archives", "print_imports"):
        conn.execute(
            f"DELETE FROM {table} AS a WHERE a.archive_id = ANY(%s) AND NOT"
            " EXISTS (SELECT 1 FROM print_links l WHERE l.archive_id = a.archive_id)",
            (ids,),
        )


def forget_library_imports(conn: Connection[DictRow], file_ids: Iterable[int]) -> None:
    """Forget the imports onto these library files (#6394), in the caller's transaction:
    the native library's purge calls it (`NativeLibraryStore.purge_trashed`; never its
    trash, which a restore undoes), as a model's delete forgets the imports onto
    that model (`PrintLinkStore.delete_models`). ScadBuddy's own prints of the files
    stay linked."""
    keys = [PrintSubject.library(file_id).key for file_id in file_ids]
    if not keys:
        return
    unlinked = conn.execute(
        f"DELETE FROM print_links WHERE subject = ANY(%s) AND {_IMPORT} RETURNING archive_id",
        (keys,),
    ).fetchall()
    _forget_unlinked(conn, (row["archive_id"] for row in unlinked))


class PrintLinkStore:
    """``print_links`` and ``print_sends``, on the process's pool (the render queue's).

    Every public method is a coroutine that runs its query in a worker thread, like
    `BambuddyUploadStore`: the progress read records links on every poll.
    """

    def __init__(self, pool: ConnectionPool[Connection[DictRow]]) -> None:
        self._pool = pool

    async def record(self, subject: PrintSubject, link: PrintLink) -> None:
        """Record a link. A second sighting of the same archive changes nothing: the
        first queue item and time it was seen with are the ones kept."""
        await asyncio.to_thread(self._record, subject, link)

    async def for_subject(self, subject: PrintSubject) -> list[PrintLink]:
        """The subject's links, in the order they were first seen."""
        return await asyncio.to_thread(self._for_subject, subject)

    async def output_for(self, archive_id: int) -> str | None:
        """The output that printed ``archive_id``, or ``None`` if none of ScadBuddy's did."""
        linked = await self.linked(archive_id)
        return linked.output_id if linked is not None else None

    async def linked(self, archive_id: int) -> LinkedPrint | None:
        """``archive_id``'s link, with the subject that printed it, or ``None`` if
        ScadBuddy printed neither."""
        return await asyncio.to_thread(self._linked, archive_id)

    async def known(self, archive_id: int) -> bool:
        """Whether a ScadBuddy record names ``archive_id``: a link (:meth:`linked`), or an
        order attempt that claims it (``order_item_fulfilments.archive_ids``, #4251: a
        print queued in Bambuddy by hand and named on an order item). The media proxy's
        gate (#305 plan §2.3); an archive only the print watcher's inbox lists is not
        known."""
        return await asyncio.to_thread(self._known, archive_id)

    async def page(
        self,
        *,
        limit: int,
        before: int | None = None,
        subjects: Sequence[PrintSubject] | None = None,
    ) -> list[LinkedPrint]:
        """Up to ``limit`` linked archives below ``before``, newest archive first, each
        once; only those ``subjects`` own when it is given (a template's outputs, or
        one library file, #1755). Bambuddy numbers archives as it creates them, so a
        higher id is a later print."""
        return await asyncio.to_thread(self._page, limit, before, subjects)

    async def grouping_rows(self, subjects: Sequence[PrintSubject] | None) -> list[GroupingRow]:
        """Every linked archive's owner, newest archive first, with what it is a print of;
        only those ``subjects`` own when it is given."""
        return await asyncio.to_thread(self._grouping_rows, subjects)

    async def linked_queue_items(self, subject: PrintSubject) -> set[int]:
        """The queue items whose archive is already recorded, so a poll can skip them."""
        return {
            link.queue_item_id
            for link in await self.for_subject(subject)
            if link.queue_item_id is not None
        }

    async def record_import(
        self,
        record: PrintImport,
        *,
        printer_id: int | None = None,
        plate_id: int | None = None,
        also: Callable[[Connection[DictRow]], None] | None = None,
    ) -> LinkedPrint | None:
        """Link ``record.archive_id`` to its model (#4698) or its library file (#6394),
        with ``record``: None once
        both rows are written. When a link names the archive already, nothing is written
        and that link (its owner) is returned. Imports of one archive are serialised, so
        two at once cannot both win. ``also`` runs in the same transaction once both rows
        are written (#6029: the print watcher's activity row)."""
        return await asyncio.to_thread(self._record_import, record, printer_id, plate_id, also)

    @asynccontextmanager
    async def import_lock(self, archive_id: int) -> AsyncIterator[None]:
        """Held, across every replica, while one request imports ``archive_id`` (#4698
        review): from its owner check through the model it makes and the printer file it
        keeps to `record_import`, so two imports of one archive never both make a model or
        a library copy. A session lock on a connection of its own, as
        `BambuddyUploadStore.copy_lock` took one before its copy lease (#5298 Task 27):
        the section spans Bambuddy calls and an
        operation, longer than a pooled connection should be held. Its key differs from
        `record_import`'s transaction lock, which runs inside it on another connection.
        Waiting longer than `IMPORT_LOCK_WAIT_S` raises `ImportBusyError`."""
        pool = self._pool
        conninfo = pool.conninfo if isinstance(pool.conninfo, str) else pool.conninfo()
        conn = await AsyncConnection.connect(conninfo, autocommit=True)
        try:
            # `lock_timeout` bounds an advisory lock's wait too.
            await conn.execute(
                "SELECT set_config('lock_timeout', %s, false)",
                (f"{int(IMPORT_LOCK_WAIT_S * 1000)}ms",),
            )
            try:
                await conn.execute(
                    "SELECT pg_advisory_lock(%s, %s)",
                    (IMPORT_SESSION_LOCK_CLASS, archive_id % (2**31)),
                )
            except LockNotAvailable as e:
                raise ImportBusyError(archive_id) from e
            yield
        finally:
            await conn.close()

    async def import_of(self, archive_id: int) -> PrintImport | None:
        """What the import of ``archive_id`` read, or None when it was not imported."""
        return await asyncio.to_thread(self._import_of, archive_id)

    async def linked_among(self, archive_ids: Sequence[int]) -> set[int]:
        """Which of ``archive_ids`` any link names (#4698: the unlinked archives)."""
        if not archive_ids:
            return set()
        return await asyncio.to_thread(self._linked_among, sorted(set(archive_ids)))

    async def delete_models(self, slugs: Iterable[str]) -> None:
        """Forget the imports onto deleted models (#4698), as `delete_outputs` forgets
        their outputs' prints."""
        keys = [PrintSubject.model(slug).key for slug in slugs]
        await asyncio.to_thread(self._delete_subjects, keys)

    async def delete_outputs(self, output_ids: Iterable[str]) -> None:
        """Forget deleted outputs' links and sends, and the attachments of each print no
        link names any more (#3047): ScadBuddy no longer shows that print. Bambuddy's
        archives, their photos and the ``Media/`` copies are not touched."""
        keys = [PrintSubject.output(output_id).key for output_id in output_ids]
        await asyncio.to_thread(self._delete_subjects, keys)

    async def record_sends(self, subject: PrintSubject, sends: Sequence[PrintSend]) -> None:
        """Record the queue items a run queued for ``subject`` (#1750). Recording one
        twice changes nothing: the first record is kept."""
        await asyncio.to_thread(self._record_sends, subject, list(sends))

    async def record_reprint(self, subject: PrintSubject, reprint: PrintReprint) -> None:
        """Record the queue item ScadBuddy's reprint of an archive of ``subject`` queued
        (#3741). Recording it twice changes nothing: the first record is kept."""
        await asyncio.to_thread(self._record_reprint, subject, reprint)

    async def sends_for(self, subject: PrintSubject) -> list[PrintSend]:
        """The subject's sends, in the order they were recorded."""
        return await asyncio.to_thread(self._sends_for, subject)

    async def send(self, queue_item_id: int) -> PrintSend | None:
        """The send that queued ``queue_item_id`` (#5627), or ``None`` for an item no send
        recorded."""
        return await asyncio.to_thread(self._send, queue_item_id)

    async def last_run(self, subject: PrintSubject) -> list[PrintSend]:
        """The sends of the subject's newest run (#1751), as an output's last print is
        its own run's plates: an earlier run, settled or not, is not among them."""
        return _last_run(await self.sends_for(subject))

    async def run_sends(self, subject: PrintSubject, run_id: str) -> list[PrintSend]:
        """The sends of one run of the subject (#5613), in the order recorded: an older
        run the follow settles on its own."""
        return await asyncio.to_thread(self._sends_for, subject, run_id)

    async def lan_start(self, archive_id: int) -> LanArchiveLink | None:
        """The LAN start ``archive_id`` became (#5661), or ``None`` when none is recorded."""
        return await asyncio.to_thread(self._lan_start, archive_id)

    async def record_lan_start(self, link: LanArchiveLink) -> bool:
        """Record the LAN start an archive became (`record_lan_start_in`): the first
        record of the archive and of the start is kept. False when the archive's record
        is not this start."""
        return await asyncio.to_thread(self._record_lan_start, link)

    async def jobs(
        self,
        *,
        queue_items: Sequence[int] = (),
        lan_starts: Sequence[tuple[str, str]] = (),
    ) -> JobMatches:
        """Which of these jobs ScadBuddy queued or started (#3741), in at most two
        queries on one connection, one per kind of key given: ``queue_items`` by the
        send or reprint recorded for the item (or a link that names the item), ``lan_starts``
        (registry printer id, ``subtask_name``) by a run on that printer whose result
        records that start and not its end. A LAN start name two runs share matches
        neither: no match is ever a guess."""
        return await asyncio.to_thread(
            self._jobs, sorted(set(queue_items)), sorted(set(lan_starts))
        )

    async def pending_library(self, limit: int, *, max_age: timedelta) -> list[PendingLibraryPrint]:
        """The library files' queue items whose archive is not known yet and that are
        not gone, newest first, at most ``limit``. An item recorded more than
        ``max_age`` ago is marked gone first, so it is not returned again (#1703)."""
        return await asyncio.to_thread(self._pending_library, limit, max_age)

    async def link_library(self, queue_item_id: int, archive_id: int, name: str | None) -> None:
        """The archive a library file's queue item reported. The first one is kept."""
        await asyncio.to_thread(self._link_library, queue_item_id, archive_id, name)

    async def library_gone(self, queue_item_id: int) -> None:
        """Bambuddy dropped or settled the item before it named an archive: stop
        reading it."""
        await asyncio.to_thread(self._library_gone, queue_item_id)

    def _record(self, subject: PrintSubject, link: PrintLink) -> None:
        with self._pool.connection() as conn:
            _take_over(
                conn,
                "INSERT INTO print_links"
                " (subject, archive_id, queue_item_id, plate_id, printer_id, matched_by)"
                " VALUES (%s, %s, %s, %s, %s, %s)" + _TAKE_OVER_IMPORT,
                (
                    subject.key,
                    link.archive_id,
                    link.queue_item_id,
                    link.plate_id,
                    link.printer_id,
                    link.matched_by,
                ),
            )

    def _for_subject(self, subject: PrintSubject) -> list[PrintLink]:
        with self._pool.connection() as conn:
            rows = conn.execute(
                "SELECT archive_id, matched_by, queue_item_id, plate_id, printer_id, first_seen"
                " FROM print_links WHERE subject = %s"
                " ORDER BY first_seen, archive_id",
                (subject.key,),
            ).fetchall()
        return [PrintLink.model_validate(dict(row)) for row in rows]

    def _linked(self, archive_id: int) -> LinkedPrint | None:
        # Nothing here makes an archive unique to one output: two outputs whose sliced
        # files hash the same can both match it by hash, and the earliest link then owns
        # it for the proxy. `OutputStore.save` stamps the output id into each source
        # 3MF (`render/provenance.py`), so the same parameters rendered twice differ at
        # the source; whether the sliced file keeps that stamp is the #306 spike's to
        # confirm. If it does not, one output's prints can show under another's id.
        with self._pool.connection() as conn:
            row = conn.execute(
                f"{_LINKED} WHERE archive_id = %s ORDER BY archive_id, {_OWNER_ORDER}",
                (archive_id,),
            ).fetchone()
        return _linked_print(dict(row)) if row is not None else None

    def _page(
        self, limit: int, before: int | None, only: Sequence[PrintSubject] | None
    ) -> list[LinkedPrint]:
        subjects = [subject.key for subject in only] if only is not None else None
        with self._pool.connection() as conn:
            rows = conn.execute(
                # Each archive's owner is chosen over all its rows first, as `_linked`
                # does, and only then kept or dropped by subject: filtering first would
                # hand an archive to whichever filtered output saw it (#609 review).
                f"SELECT * FROM ({_LINKED}"
                " WHERE (%(before)s::bigint IS NULL OR archive_id < %(before)s)"
                f" ORDER BY archive_id DESC, {_OWNER_ORDER}) AS owners"
                " WHERE (%(subjects)s::text[] IS NULL OR subject = ANY(%(subjects)s))"
                " ORDER BY archive_id DESC LIMIT %(limit)s",
                {"before": before, "subjects": subjects, "limit": limit},
            ).fetchall()
        return [_linked_print(dict(row)) for row in rows]

    def _grouping_rows(self, only: Sequence[PrintSubject] | None) -> list[GroupingRow]:
        subjects = [subject.key for subject in only] if only is not None else None
        with self._pool.connection() as conn:
            rows = conn.execute(
                # Owners are chosen over all rows first, as `_page` does.
                "SELECT owners.archive_id, owners.subject, owners.output_id,"
                " COALESCE(outputs.slug,"
                "  CASE WHEN owners.subject LIKE 'model:%%' THEN substr(owners.subject, 7) END)"
                "  AS slug,"
                " CASE WHEN owners.subject ~ '^library:[0-9]+$'"
                "  THEN substr(owners.subject, 9)::bigint END AS library_file_id"
                f" FROM (SELECT *, {_output_id_of('subject')} AS output_id FROM ({_LINKED}"
                f" ORDER BY archive_id DESC, {_OWNER_ORDER}) AS picked) AS owners"
                " LEFT JOIN outputs USING (output_id)"
                " WHERE (%(subjects)s::text[] IS NULL OR owners.subject = ANY(%(subjects)s))"
                " ORDER BY owners.archive_id DESC",
                {"subjects": subjects},
            ).fetchall()
        return [GroupingRow(**dict(row)) for row in rows]

    def _delete_subjects(self, keys: list[str]) -> None:
        with self._pool.connection() as conn, conn.transaction():
            unlinked = conn.execute(
                "DELETE FROM print_links WHERE subject = ANY(%s) RETURNING archive_id", (keys,)
            ).fetchall()
            conn.execute("DELETE FROM print_sends WHERE subject = ANY(%s)", (keys,))
            conn.execute("DELETE FROM print_reprints WHERE subject = ANY(%s)", (keys,))
            _forget_unlinked(conn, (row["archive_id"] for row in unlinked))

    def _record_import(
        self,
        record: PrintImport,
        printer_id: int | None,
        plate_id: int | None,
        also: Callable[[Connection[DictRow]], None] | None,
    ) -> LinkedPrint | None:
        with self._pool.connection() as conn, conn.transaction():
            owner = import_in(conn, record, printer_id=printer_id, plate_id=plate_id)
            if owner is None and also is not None:
                also(conn)
            return owner

    def _import_of(self, archive_id: int) -> PrintImport | None:
        with self._pool.connection() as conn:
            row = conn.execute(
                "SELECT archive_id, subject, slug, source, library_file_id, printer_id,"
                " printer_path,"
                " filename, size, sha256, created_model, content_hash, imported_at"
                " FROM print_imports WHERE archive_id = %s",
                (archive_id,),
            ).fetchone()
        return None if row is None else PrintImport.model_validate(dict(row))

    def _known(self, archive_id: int) -> bool:
        with self._pool.connection() as conn:
            row = conn.execute(
                "SELECT EXISTS (SELECT 1 FROM print_links WHERE archive_id = %(a)s)"
                " OR EXISTS (SELECT 1 FROM order_item_fulfilments WHERE %(a)s = ANY(archive_ids))"
                " AS known",
                {"a": archive_id},
            ).fetchone()
        return bool(row and row["known"])

    def _linked_among(self, archive_ids: list[int]) -> set[int]:
        with self._pool.connection() as conn:
            rows = conn.execute(
                "SELECT DISTINCT archive_id FROM print_links WHERE archive_id = ANY(%s)",
                (archive_ids,),
            ).fetchall()
        return {row["archive_id"] for row in rows}

    def _record_sends(self, subject: PrintSubject, sends: list[PrintSend]) -> None:
        if not sends:
            return
        with self._pool.connection() as conn, conn.cursor() as cursor:
            cursor.executemany(
                "INSERT INTO print_sends"
                " (queue_item_id, subject, plate_id, printer_id, project_id, slice_job_id,"
                " run_id) VALUES (%s, %s, %s, %s, %s, %s, %s)"
                " ON CONFLICT (queue_item_id) DO NOTHING",
                [
                    (
                        send.queue_item_id,
                        subject.key,
                        send.plate_id,
                        send.printer_id,
                        send.project_id,
                        send.slice_job_id,
                        send.run_id,
                    )
                    for send in sends
                ],
            )

    def _record_reprint(self, subject: PrintSubject, reprint: PrintReprint) -> None:
        with self._pool.connection() as conn:
            conn.execute(
                "INSERT INTO print_reprints (queue_item_id, subject, archive_id)"
                " VALUES (%s, %s, %s) ON CONFLICT (queue_item_id) DO NOTHING",
                (reprint.queue_item_id, subject.key, reprint.archive_id),
            )

    def _sends_for(self, subject: PrintSubject, run_id: str | None = None) -> list[PrintSend]:
        with self._pool.connection() as conn:
            rows = conn.execute(
                "SELECT queue_item_id, plate_id, printer_id, project_id, slice_job_id,"
                " run_id, first_seen FROM print_sends WHERE subject = %s"
                " AND (%s::text IS NULL OR run_id = %s)"
                " ORDER BY first_seen, queue_item_id",
                (subject.key, run_id, run_id),
            ).fetchall()
        return [PrintSend.model_validate(dict(row)) for row in rows]

    def _send(self, queue_item_id: int) -> PrintSend | None:
        with self._pool.connection() as conn:
            row = conn.execute(
                "SELECT queue_item_id, plate_id, printer_id, project_id, slice_job_id,"
                " run_id, first_seen FROM print_sends WHERE queue_item_id = %s",
                (queue_item_id,),
            ).fetchone()
        return None if row is None else PrintSend.model_validate(dict(row))

    def _lan_start(self, archive_id: int) -> LanArchiveLink | None:
        with self._pool.connection() as conn:
            row = conn.execute(
                "SELECT archive_id, run_id, subtask_name, plate_id FROM lan_print_archives"
                " WHERE archive_id = %s",
                (archive_id,),
            ).fetchone()
        return None if row is None else LanArchiveLink.model_validate(dict(row))

    def _record_lan_start(self, link: LanArchiveLink) -> bool:
        with self._pool.connection() as conn:
            return record_lan_start_in(conn, link)

    def _jobs(self, queue_items: list[int], lan_starts: list[tuple[str, str]]) -> JobMatches:
        matches = JobMatches()
        if not (queue_items or lan_starts):
            return matches
        with self._pool.connection() as conn:
            if queue_items:
                for row in conn.execute(_QUEUE_JOBS, {"ids": queue_items}).fetchall():
                    # The rows come by rank, so the first record of the item is kept.
                    matches.queue_items.setdefault(
                        row["queue_item_id"],
                        _job(dict(row), PrintSubject.parse(row["subject"]), "queue_item"),
                    )
            if lan_starts:
                wanted = set(lan_starts)
                found: dict[tuple[str, str], list[ScadBuddyJob]] = {}
                rows = conn.execute(
                    _LAN_JOBS,
                    {
                        "printers": sorted({printer for printer, _ in wanted}),
                        "names": sorted({name for _, name in wanted}),
                    },
                ).fetchall()
                for row in rows:
                    key = (row["printer"], row["name"])
                    if key not in wanted:
                        continue
                    subject = PrintSubject.from_run_subject(row["run_subject"])
                    found.setdefault(key, []).append(_job(dict(row), subject, "lan_start"))
                for key, jobs in found.items():
                    if len({job.run_id for job in jobs}) == 1:
                        matches.lan_starts[key] = jobs[0]
        return matches

    def _pending_library(self, limit: int, max_age: timedelta) -> list[PendingLibraryPrint]:
        with self._pool.connection() as conn:
            conn.execute(
                f"UPDATE print_sends SET gone = true WHERE {_UNLINKED} AND first_seen < now() - %s",
                (max_age,),
            )
            rows = conn.execute(
                f"SELECT queue_item_id, subject FROM print_sends WHERE {_UNLINKED}"
                " ORDER BY first_seen DESC LIMIT %s",
                (limit,),
            ).fetchall()
        pending = []
        for row in rows:
            file_id = PrintSubject.parse(row["subject"]).file_id
            assert file_id is not None  # `_UNLINKED` reads library files' sends only
            pending.append(
                PendingLibraryPrint(queue_item_id=row["queue_item_id"], library_file_id=file_id)
            )
        return pending

    def _link_library(self, queue_item_id: int, archive_id: int, name: str | None) -> None:
        with self._pool.connection() as conn:
            _take_over(
                conn,
                "INSERT INTO print_links"
                " (subject, archive_id, matched_by, queue_item_id, plate_id, printer_id, name)"
                " SELECT subject, %s, 'queue_item', queue_item_id, plate_id, printer_id, %s"
                f" FROM print_sends WHERE queue_item_id = %s AND {_UNLINKED}" + _TAKE_OVER_IMPORT,
                (archive_id, name, queue_item_id),
            )

    def _library_gone(self, queue_item_id: int) -> None:
        with self._pool.connection() as conn:
            conn.execute(
                f"UPDATE print_sends SET gone = true WHERE queue_item_id = %s AND {_UNLINKED}",
                (queue_item_id,),
            )
