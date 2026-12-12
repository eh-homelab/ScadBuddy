"""A native run's laid-out per-print copy in ScadBuddy's own library (#3818 tier A Task 4,
plan 2026-10-18-hot-path-without-bambuddy; spec 2026-10-16 §5.4).

What `send.ensure_uploaded` does for Bambuddy, against `NativeCopies`: the 3MF laid out
for the printer (`send._laid_out_for`, unchanged) goes into the native library as a file
of its own (``filed=False``, no ``output_id``: a print's copy, never the output's filed
one, `filing.py`), recorded in `output_bambuddy_uploads` under the run subject. Its id is
native (`ids.NATIVE_ID_BASE` and up), which is how every reader of that table keeps to
one library (`BambuddyUploadStore.for_output`'s ``native``).

Reuse is by (subject, folder, `Target.key`) only: none of Bambuddy's project rules
(Generate's uncoloured file, `send._reusable`) apply to a native folder. A recorded copy
is reused while its row is live and still in the folder: a native id is never handed to
another file (an identity column, LIB Ruling 1) and a file's bytes are never rewritten
in place (`NativeLibraryStore` has no update of ``sha256``), so the row is the check
Bambuddy's ``file_hash`` comparison is there. Nothing here deletes: the copy carries
its run's subject (``print_subject``), and its lifetime is the housekeeping sweep's
(`sweep.sweep_print_copies`, #4337): a superseded copy, and one nothing records once its
output or model is gone, go to the trash there. A recorded copy whose bytes are not the
layout this build gives is never reused (#9565) but stays recorded: the copy this build
lays out beside it is used later, so the sweep trashes the other as a superseded copy,
with the guards a superseded copy gets for a slice that still reads it (#9738). A copy a
person moved is theirs (`release_moved`).
"""

from __future__ import annotations

import asyncio
import hashlib
import io
import logging
from datetime import UTC, datetime
from typing import TYPE_CHECKING

import psycopg
from fastapi import status

from scadbuddy.bambuddy.models import LibraryFile
from scadbuddy.bambuddy.send import (
    Printable,
    Target,
    _copy_lock,
    _hinted,
    _laid_out_for,
    laid_out_for,
    versioned,
)
from scadbuddy.bambuddy.uploads import BambuddyUploadStore, LibraryCopy
from scadbuddy.core.problems import ApiError
from scadbuddy.core.tracing import span
from scadbuddy.crud.client import CrudRefusedError, CrudUnavailableError
from scadbuddy.print_library.ids import is_native_id
from scadbuddy.print_library.native import NativeLibrary
from scadbuddy.print_library.reads import LibraryListingSource, LibraryReads, NativeCopies
from scadbuddy.store.bambuddy import folder_name

if TYPE_CHECKING:
    # A cycle at run time: `bambuddy.runs` reaches this module through `print_source`.
    from scadbuddy.bambuddy.runs import PrintRunStore

logger = logging.getLogger(__name__)

#: Prefixes a native copy's lock key, so it never shares one with a Bambuddy folder's.
NATIVE_LOCK = "native:"


async def left_unrecorded(
    native: NativeCopies,
    uploads: BambuddyUploadStore,
    folder_id: int | None,
    filename: str,
    size: int,
    digest: str,
    *,
    since: datetime | None,
    besides: int | None = None,
) -> LibraryFile | None:
    """The file an earlier attempt uploaded into ``folder_id`` and died before recording
    (`send._left_unrecorded`'s rule, #1145, on the native library). Only a per-print file
    (`NativeCopies.per_print_files`: no output named, not filed) is a candidate, never the
    output's filed copy or a person's copy of it, which can share the name and the bytes
    (#4312 review M2), and only one a run marked (``print_subject``, #4337, case 5), never
    a person's own upload. Named ``filename``,
    of ``size`` bytes hashing to ``digest`` (a sha256), that no subject records as a
    copy or a slice, and not ``besides`` (the file the upload is made from). Only one
    created since ``since``, when the run's first attempt was scheduled (#4312 re-review
    N-a): a person's own file of that name and bytes is older than the run, and is
    theirs. With no ``since`` none is taken. Newest first; ``None`` when there is none."""
    if since is None:
        return None
    # The listing's times are aware UTC (`BambuddyModel`, #8654).
    after = since.astimezone(UTC)
    name = filename.casefold()
    rows = [
        row
        for row in await native.per_print_files(folder_id)
        if row.id != besides
        and is_native_id(row.id)
        and row.file_size == size
        and row.filename.casefold() == name
        and row.created_at is not None
        and row.created_at >= after
    ]
    if not rows:
        return None
    taken = await uploads.recorded_files([row.id for row in rows])
    for row in sorted(rows, key=lambda row: row.id, reverse=True):
        if row.id in taken:
            continue
        try:
            found = await native.library_file(row.id)
        except ApiError:
            continue
        if found.file_hash == digest:
            logger.info(
                "an earlier attempt's native upload was never recorded; taking it",
                extra={"library_file_id": found.id},
            )
            return found
    return None


async def _still_there(
    native: LibraryReads, uploads: BambuddyUploadStore, key: str, copy: LibraryCopy
) -> LibraryFile | None:
    """The recorded native ``copy``'s row when it is live where it was recorded. A 404 (trashed,
    purged) is forgotten; a copy a person moved is recorded where it is now, and is not
    this folder's any more. Any other failure raises: the native library is ScadBuddy's
    own, and an upload past an unreadable row would only hide the error."""
    try:
        found = await native.library_file(copy.id)
    except ApiError as error:
        if error.status != status.HTTP_404_NOT_FOUND:
            raise
        await uploads.forget(key, copy.id)
        return None
    if found.folder_id != copy.folder_id:
        # Moved by a person: theirs now, as Bambuddy's inbox copy is once moved
        # (`forget_files`, #2670), so never reused, superseded or trashed (#4312 re-review
        # I-a).
        await uploads.forget_files([copy.id])
        return None
    return found


async def _touch(uploads: BambuddyUploadStore, key: str, copy_id: int) -> None:
    """The copy this subject used last is the one its folder keeps (#4337). Best
    effort: the print goes on without it, and the sweep then judges by the upload's time
    (an API out of reach, or one that refuses the touch, leaves no ``used_at``)."""
    try:
        await uploads.touch(key, copy_id)
    except (psycopg.Error, CrudUnavailableError, CrudRefusedError):
        logger.warning("could not record a native copy's reuse", extra={"library_file_id": copy_id})


async def ensure_native_copy(
    native: NativeCopies,
    uploads: BambuddyUploadStore,
    printable: Printable,
    *,
    target: Target,
    folder_id: int | None,
    source_id: int | None = None,
    attempt_since: datetime | None = None,
) -> int:
    """The native library file a native run slices and prints: a recorded copy in
    ``folder_id`` (``None``, the top level) whose bytes are ``printable`` laid out for
    ``target`` now, else a new one uploaded and recorded. Held under the copy's lock (in
    this process, then across replicas), as `send.ensure_uploaded` is, so two runs of one
    subject upload one copy. ``source_id`` is the native library file the 3MF came from,
    never taken for an earlier attempt's copy. ``attempt_since`` is when the run's first
    attempt was scheduled (`left_unrecorded`'s ``since``); without it no earlier upload is
    taken."""
    target_key = versioned(_hinted(target.key, len(printable.colours)), printable.version)
    lock = (f"{NATIVE_LOCK}{printable.key}", folder_id)
    async with _copy_lock(lock), uploads.copy_lock(f"{lock[0]}:{folder_id}") as lease:
        with span("upload.fetch", attributes={"scadbuddy.subject": printable.key}):
            fetched = await printable.fetch()
        with span("upload.layout", attributes={"scadbuddy.subject": printable.key}):
            payload = await laid_out_for(fetched, target, _laid_out_for)
        digest = hashlib.sha256(payload).hexdigest()
        for copy in await uploads.for_output(printable.key, native=True):
            if copy.folder_id != folder_id or copy.target_key != target_key:
                continue
            found = await _still_there(native, uploads, printable.key, copy)
            # The target key stays the same when the layout code or the read budget
            # changes what a layout gives, so a copy is reused only for the same bytes.
            # Another build's layout is never reused here. Its record stays, so an older
            # build's slice still reading it keeps it: the sweep trashes it as superseded
            # (#9738).
            if found is not None and found.file_hash == digest:
                await _touch(uploads, printable.key, copy.id)
                return copy.id
        earlier = await left_unrecorded(
            native,
            uploads,
            folder_id,
            printable.inbox_name,
            len(payload),
            digest,
            since=attempt_since,
            besides=source_id,
        )
        uploaded = (
            earlier.id
            if earlier is not None
            else (
                await native.upload(
                    printable.inbox_name,
                    io.BytesIO(payload),
                    folder_id,
                    print_subject=printable.key,
                )
            ).id
        )
        await uploads.record(
            printable.key,
            LibraryCopy(id=uploaded, folder_id=folder_id, target_key=target_key),
            lease,
        )
    return uploaded


#: D6: what a native run answers a request naming a project (422, at ``print_check``).
NATIVE_PROJECT_REFUSAL = (
    "A project is Bambuddy's: a print on the native path is filed in ScadBuddy's library."
    " Pick a folder, or print through Bambuddy."
)


async def require_native_folder(native: LibraryListingSource, folder_id: int) -> None:
    """The 422 for a folder the native library does not have: a Bambuddy-range id, or a
    native one that is gone (D6, as `projects.require_destination_folder` refuses one the
    picker would not offer). Every live native folder is a destination: the native
    library has no projects, inbox or external folders to leave out."""
    known = is_native_id(folder_id) and any(
        f.id == folder_id for top in await native.folders() for f in top.walk()
    )
    if not known:
        raise ApiError(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            f"folder {folder_id} is not a folder of ScadBuddy's library a print can be"
            " filed in: pick one from GET /api/v1/print/projects?native=true",
        )


async def native_destination(
    native: NativeCopies, *, folder_id: int | None, title: str | None
) -> int | None:
    """Where a native run files its copy (D6): ``folder_id`` when the request names one
    (checked), else the output's ``<Template title>/`` folder the filing uses
    (`filing.file_output`, `folder_name`), found or made under its advisory lock, else
    the top level (``None``) for a library file, which has no template."""
    if folder_id is not None:
        await require_native_folder(native, folder_id)
        return folder_id
    if title is None:
        return None
    return (await native.template_folder(folder_name(title))).id


async def trash_copies(
    native: NativeLibrary, uploads: BambuddyUploadStore, key: str, *, keep_slices: bool = False
) -> list[int]:
    """Trash ``key``'s native per-print copies still in the folder they were recorded in,
    with the slices recorded on them, before an output delete forgets their rows (#4312
    review I1): they name no output (Ruling 6), so those rows are all that leads to them.
    A copy a person moved is theirs (re-review I-a, as `trash_filed` and Bambuddy's inbox
    delete leave one): its record is forgotten and the file kept, with its slices.
    ``keep_slices`` keeps every slice, for a run that may still read one. A file already
    gone is passed over. The ids trashed."""
    ids: list[int] = []
    for copy in await uploads.for_output(key, native=True):
        row = await asyncio.to_thread(native.rows.file, copy.id)
        if row is None:
            continue
        if row.folder_id != copy.folder_id:
            await release_moved(native, uploads, [copy.id])
            continue
        ids.append(copy.id)
        if not keep_slices:
            ids.extend(s.id for s in copy.sliced)
    return [f.id for f in await native.trash(ids)] if ids else []


async def open_runs_on_copies(
    uploads: BambuddyUploadStore, runs: PrintRunStore, output_id: str
) -> list[str]:
    """The output's print runs still open when it has native per-print copies, which
    `trash_copies` would trash with their slices (#4312 re-review I-a): a delete that
    trashes them refuses while one is open, and keeps the slices for one opened since."""
    return (await open_runs_on_outputs_copies(uploads, runs, [output_id]))[output_id]


async def open_runs_on_outputs_copies(
    uploads: BambuddyUploadStore, runs: PrintRunStore, output_ids: list[str]
) -> dict[str, list[str]]:
    """:func:`open_runs_on_copies` for several outputs, each id a key: one read of their
    copies and one of their runs, not two per output (#5403)."""
    copies = await uploads.for_outputs(output_ids, native=True)
    with_copies = [output_id for output_id in output_ids if copies[output_id]]
    running = await runs.running_for_outputs(with_copies) if with_copies else {}
    return {output_id: [run.id for run in running.get(output_id, [])] for output_id in output_ids}


async def release_moved(
    native: NativeLibrary, uploads: BambuddyUploadStore, ids: list[int]
) -> None:
    """Files a person moved are theirs (#4337, case 4; #4312 re-review I-a), as Bambuddy's
    inbox copy once moved is (`send` `forget_files`, #2670): a per-print copy among them
    with the slices recorded on it, which stay where they were. No sweep trashes them, no
    run reuses or supersedes them: their marks are cleared, with their slices', then their
    records forgotten, which a slice's mark is found by. A move clears a moved file's own
    mark (`NativeLibraryStore.update_file`); this also clears its slices'."""
    if not ids:
        return
    slices = await uploads.slices_on(ids)
    await asyncio.to_thread(native.rows.release, [*ids, *slices])
    await uploads.forget_files(ids)
