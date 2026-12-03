"""The native library's housekeeping sweeps.

`sweep_library` (plan 2026-10-17-native-print-library, Task 6): trash past its retention
is purged, and a `library` blob no row names is removed. The generic blob sweep never
touches the `library` kind, so this is the only collector of an orphan, except an
upload's blob (`library-upload-<sha256>`), which the claims sweep collects
(`operations/blob_claims.py` `sweep_upload_blobs`, #7373).

`sweep_print_copies` (#4337, #3818 tier A Task 14): the lifetime of what a native run
puts in the library, its laid-out per-print copies and their slices (``print_subject``).
They are ScadBuddy's own working files, as Bambuddy's inbox copies are on the Bambuddy
path, and they follow the inbox's rules:

* A folder holds the copy a subject used last (case 3), whatever printer and nozzle
  the others were laid out for. Bambuddy's inbox holds one copy per output: a new upload
  supersedes the output's others there, whatever they were laid out for
  (`send.upload_copy`). So one output printed in turn on two printers into one folder
  lays its copy out, and slices it, again each time, as the inbox does. A native folder
  has no projects (plan 2026-10-18 D6), so the project folder's rule (a copy printed
  from is that project's record, #316) has nothing to keep. An older copy goes with its
  slices.
* A copy or slice nothing records goes (cases 1 and 2): its output was deleted without
  its copies (the History page lists only Bambuddy's copies, so a native output's delete
  never asks), or with its model, whose delete touches no file, or its layout is not the
  one a later run's build gives (`copies.ensure_native_copy` forgets it). Bambuddy keeps such a
  copy as an ordinary file in its inbox, which a person can see and clear there; a native
  copy has nothing else that ever would. `COPY_ORPHAN_GRACE` covers a run between its
  upload and its record.
* A copy a person moved, restored or copied is theirs (case 4): it carries no subject, so
  nothing here trashes it. A recorded copy found unmarked but live, or out of its folder,
  is released with its slices (`copies.release_moved`): a move the routes did not release,
  or one whose release never ran. A person's own file of the same name and bytes never
  carries one either (case 5).
  A copy found unmarked in its own folder is logged as a warning (#5156): a restore, or
  a copy an earlier build's print worker uploaded unmarked during a rollout, which the
  next run then lays out again and nothing ever sweeps.
* A subject a run still uses (`PrintRunStore.subjects_in_use`) is left alone.
* A pass reads `SUBJECT_PAGE` subjects at a time (#5156): every read is bounded by a
  page, never by the library.

"Goes" is the trash: the row, and with it the blob (`live_file_keys`), stays for
`LIBRARY_TRASH_TTL`, restorable, until `sweep_library` purges it.
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable, Callable
from datetime import datetime, timedelta

from pydantic import BaseModel

from scadbuddy.bambuddy.uploads import BambuddyUploadStore, LibraryCopy
from scadbuddy.operations.blob_claims import UPLOAD_KEY_PREFIX
from scadbuddy.print_library.copies import NATIVE_LOCK, release_moved
from scadbuddy.print_library.native import NativeLibrary

logger = logging.getLogger(__name__)

#: How long a trashed file stays restorable.
LIBRARY_TRASH_TTL = timedelta(days=30)
#: How long a blob no row names is left alone: an upload stores the blob before it
#: inserts the row.
ORPHAN_GRACE = timedelta(hours=1)
LIBRARY_KIND = "library"


class LibrarySweep(BaseModel):
    purged: int
    orphans: int


async def sweep_library(
    native: NativeLibrary,
    *,
    now: datetime,
    trash_ttl: timedelta = LIBRARY_TRASH_TTL,
    grace: timedelta = ORPHAN_GRACE,
) -> LibrarySweep:
    cutoff = now - trash_ttl
    purged = 0
    for row in await asyncio.to_thread(native.rows.trashed_before, cutoff):
        # Conditional: a file restored since the list is kept.
        if await native.purge(row.id, cutoff):
            purged += 1
    # The rows are read before the index, so a blob stored after this snapshot is young.
    live = await asyncio.to_thread(native.rows.live_file_keys)
    stale = now - grace
    orphans = 0
    for stat in await asyncio.to_thread(
        native.content.index.stats, [LIBRARY_KIND], backend=native.content.name
    ):
        # An upload's blob is a claim, kept for a run that may not have read it yet: the
        # claims sweep collects it (`operations/blob_claims.py`, #7373).
        if stat.key in live or stat.touched_at > stale or stat.key.startswith(UPLOAD_KEY_PREFIX):
            continue
        if await native.content.delete_if_stale(stat.key, stale):
            orphans += 1
    return LibrarySweep(purged=purged, orphans=orphans)


#: How old a per-print file nothing records must be before it goes: a run records its
#: copy and its slice moments after it uploads them, and its subject is in use until it
#: ends, so this only spares a run the sweep could not see.
COPY_ORPHAN_GRACE = timedelta(days=1)


#: How long a superseded copy stays after its last use, for a slice about to start on it
#: (`ensure_native_copy` returns before the slice's row is written): an order's quote
#: gives up after `orders.lifecycle.QUOTE_TIMEOUT`, as long.
COPY_REUSE_GRACE = timedelta(minutes=30)


#: How many subjects one page of `sweep_print_copies` reads (#5156).
SUBJECT_PAGE = 200


class CopySweep(BaseModel):
    #: Files trashed as a folder's older copies of a subject, with their slices.
    superseded: int
    #: Files trashed that nothing records.
    orphans: int
    #: Recorded copies released to the person (moved or restored), each with its slices.
    released: int
    #: Of ``released``, those found unmarked in their own folder (#5156): restored, or
    #: uploaded unmarked by an earlier build, which then stays in the folder for good.
    released_in_place: int = 0


async def sweep_print_copies(
    native: NativeLibrary,
    uploads: BambuddyUploadStore,
    subjects_in_use: Callable[[], Awaitable[set[str]]],
    slicing: Callable[[list[int]], Awaitable[set[int]]],
    *,
    now: datetime,
    grace: timedelta = COPY_ORPHAN_GRACE,
    reuse_grace: timedelta = COPY_REUSE_GRACE,
    page: int = SUBJECT_PAGE,
) -> CopySweep:
    """Trash the per-print copies and slices nothing keeps (module docstring), ``page``
    subjects at a time, in the subjects' order (#5156). A subject's files are all in one
    page, so each page is judged as a whole pass would judge it (`_sweep_subjects`)."""
    total = CopySweep(superseded=0, orphans=0, released=0)
    after: str | None = None
    while True:
        subjects = await asyncio.to_thread(native.rows.print_subjects, after, page)
        if not subjects:
            break
        done = await _sweep_subjects(
            native,
            uploads,
            subjects,
            subjects_in_use,
            slicing,
            now=now,
            grace=grace,
            reuse_grace=reuse_grace,
        )
        total = CopySweep(
            superseded=total.superseded + done.superseded,
            orphans=total.orphans + done.orphans,
            released=total.released + done.released,
            released_in_place=total.released_in_place + done.released_in_place,
        )
        if len(subjects) < page:
            break
        after = subjects[-1]
    if total.superseded or total.orphans or total.released:
        logger.info("swept the native per-print copies", extra=total.model_dump())
    return total


async def _sweep_subjects(
    native: NativeLibrary,
    uploads: BambuddyUploadStore,
    page: list[str],
    subjects_in_use: Callable[[], Awaitable[set[str]]],
    slicing: Callable[[list[int]], Awaitable[set[int]]],
    *,
    now: datetime,
    grace: timedelta,
    reuse_grace: timedelta,
) -> CopySweep:
    """One page of `sweep_print_copies`: the files ``page``'s subjects mark. The marked
    files are read before the subjects in use, so a run that started before the read is
    seen; the subjects in use are read again before anything is trashed, and a subject a
    run took up in between keeps all its files. A folder's superseded copies are trashed
    under the copy's lock `ensure_native_copy` holds, after one more read of the subjects
    in use and of the order of use: a run, a dialog's slice or a quote that reuses one
    either went first, and its subject is then in use or the copy no longer older than
    the one kept, or finds it trashed and lays out another. A file uploaded after the
    first read waits for the next pass, and only files still marked are trashed (a
    person's move or restore wins). A superseded copy a slice still reads (``slicing``,
    the running native slices' files) or last used within ``reuse_grace`` is kept too:
    the dialog's background slice and an order's quote slice one with no run (#5189)."""
    files = {f.id: f for f in await asyncio.to_thread(native.rows.per_print, page)}
    busy = await subjects_in_use()
    recorded = await uploads.recorded_files(list(files))
    subjects = sorted({f.print_subject for f in files.values() if f.print_subject} - busy)
    copies = await uploads.for_outputs(subjects, native=True)
    by_use = await uploads.copies_by_use(subjects)
    # The recorded copies not among this page's marked files: unmarked, theirs if live
    # (moved, restored), else gone; or still marked: by a subject on another page, or by
    # this page's subject and uploaded after the first read (a dialog or quote slice's
    # copy, #5189).
    unmarked = [c.id for found in copies.values() for c in found if c.id not in files]
    live = {f.id: f for f in await asyncio.to_thread(native.rows.files_by_ids, unmarked)}
    there = await asyncio.to_thread(native.rows.existing, unmarked)
    superseded: dict[tuple[str, int | None], list[LibraryCopy]] = {}
    #: Each folder's copy kept, the newest by the first read's order of use.
    kept: dict[tuple[str, int | None], LibraryCopy] = {}
    gone: list[tuple[str, int]] = []
    released: list[int] = []
    in_place = 0
    for subject in subjects:
        recorded_copies = {c.id: c for c in copies[subject]}
        for copy_id in by_use[subject]:  # least recently used first
            copy = recorded_copies.get(copy_id)
            if copy is None:
                continue
            row = files.get(copy.id)
            found = live.get(copy.id)
            if row is None and found is not None and found.print_subject is not None:
                # Still marked, so never released: marked by a subject on another page
                # (#5156), which judges it, as the guard below does within a page; or by
                # this subject, uploaded after the first read (a dialog or quote slice's
                # copy, #5189), which the next pass judges.
                continue
            if row is None and copy.id not in live:
                # Trashed, which a restore may undo; or purged, and then its slices have
                # nothing left to keep them: its record goes, and they are orphans.
                if copy.id not in there:
                    gone.append((subject, copy.id))
                continue
            if row is None or row.folder_id != copy.folder_id:
                # A person's: moved (outside the routes, or a move whose release never
                # ran) or restored. Theirs, with its slices.
                released.append(copy.id)
                if row is None and found is not None and found.folder_id == copy.folder_id:
                    # Unmarked where it was recorded: restored, or uploaded unmarked by
                    # an earlier build's print worker. Released, the latter stays in the
                    # folder for good beside the next run's copy (#5156).
                    in_place += 1
                    logger.warning(
                        "released a recorded native copy found unmarked in its folder",
                        extra={"subject": subject, "library_file_id": copy.id},
                    )
                continue
            if row.print_subject != subject:
                # Recorded under a subject other than its mark's. A native copy is
                # recorded only under the subject that uploaded and marked it
                # (`ensure_native_copy`; #2476's shared copies are the Bambuddy inbox's,
                # `send.ensure_uploaded`), so this is a guard: the mark's subject judges
                # it. The backfill (`20261101T1528Z_library_files_print_subject`, step 1)
                # marks the oldest record's subject for the same reason: the first record
                # is the upload, and a run marks its own upload. `outputs_for_files`
                # takes the later record for another question, Arrange's (#5157).
                continue
            older = kept.get((subject, copy.folder_id))
            kept[(subject, copy.folder_id)] = copy
            if older is not None:
                superseded.setdefault((subject, copy.folder_id), []).append(older)
    await release_moved(native, uploads, released)
    for subject, copy_id in gone:
        await uploads.forget(subject, copy_id)
    cutoff = now - grace
    orphans: dict[str, list[int]] = {}
    for f in files.values():
        if (
            f.print_subject is not None
            and f.print_subject not in busy
            and f.id not in recorded
            and f.created_at < cutoff
        ):
            orphans.setdefault(f.print_subject, []).append(f.id)
    # A run that started since the first read: its subject keeps everything.
    busy = await subjects_in_use()
    lost = [i for subject, ids in orphans.items() if subject not in busy for i in ids]
    orphaned = len(await native.trash(lost, per_print=True)) if lost else 0
    trashed = 0
    for (subject, folder_id), stale in superseded.items():
        if subject in busy:
            continue
        async with uploads.copy_lock(f"{NATIVE_LOCK}{subject}:{folder_id}"):
            if subject in await subjects_in_use():
                continue
            # A copy reused since the first read is not superseded (#5189): the dialog's
            # background slice and an order's quote reuse one with no run, so their
            # subject is never in use. `ensure_native_copy` stamps a reuse under this
            # lock, so the order read here holds until the trash.
            order = (await uploads.copies_by_use([subject]))[subject]
            newest = kept[(subject, folder_id)].id
            if newest not in order:
                continue
            used_before = set(order[: order.index(newest)])
            stale = [c for c in stale if c.id in used_before]
            ids = [c.id for c in stale]
            reading = await slicing(ids) | await uploads.used_since(subject, ids, now - reuse_grace)
            stale = [c for c in stale if c.id not in reading]
            if not stale:
                continue
            ids = [i for c in stale for i in (c.id, *(s.id for s in c.sliced if s.id in files))]
            went = {f.id for f in await native.trash(ids, per_print=True)}
            # After the trash, as a Bambuddy copy is forgotten once its delete came back.
            for copy in stale:
                if copy.id in went:
                    await uploads.forget(subject, copy.id)
            trashed += len(went)
    return CopySweep(
        superseded=trashed, orphans=orphaned, released=len(released), released_in_place=in_place
    )
