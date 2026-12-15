"""Deleting files from Bambuddy's library, and putting them back (#2167).

Every delete goes through Bambuddy's API (``DELETE /library/files/{id}`` for one file,
``POST /library/bulk-delete`` for several), which moves a file to Bambuddy's trash. An
external file skips the trash and cannot be restored. Undo is
``POST /library/trash/{id}/restore``. ScadBuddy never touches Bambuddy's storage.

What a delete leaves alone, and why:

* An output's library copy may be deleted: the next send reads a recorded copy before
  reusing it and uploads a fresh one when the copy is gone (``send._still_there``).
  The record stays, so an Undo brings the copy back into use.
* The print choices and progress remembered under ``library:<id>`` stay too. Undo
  restores the same id, so they are still right once the file is back.
* A file that a print waiting in Bambuddy's queue names is refused. Bambuddy would
  fail that print at the printer once the file is in the trash. A print already
  running works from the printer's own copy, and a ScadBuddy print of a library file
  queues a laid-out copy (#1752), so neither of those blocks the delete.

Both kinds run once: a bulk delete repeated after a crash would count the files
already trashed as skipped, and a repeated restore would answer 404.

On ``library_backend=native`` (plan 2026-10-17-native-print-library, Rulings 2, 6 and 15)
the same kinds trash and restore ScadBuddy's own rows instead, chosen when they run: every
file goes to the trash (``trashed: true``), and no Bambuddy queue is read, since none
names a native id.
"""

from __future__ import annotations

import asyncio
from typing import TYPE_CHECKING, Any

from fastapi import status
from pydantic import BaseModel, Field

from scadbuddy.bambuddy.client import BambuddyClient, client_for
from scadbuddy.bambuddy.stages import stage_of
from scadbuddy.core.problems import ApiError
from scadbuddy.operations.kinds import FinalApiError, OperationKind, waiting_on_bambuddy
from scadbuddy.print_library.component import PRINT_LIBRARY

if TYPE_CHECKING:
    from scadbuddy.core.components import Components, Core
    from scadbuddy.print_library.native import NativeLibrary

#: The most files one request deletes or restores; the page's selection is far smaller.
MAX_FILES = 500
#: How many file reads a delete's check has in flight at once.
READ_CONCURRENCY = 8
#: Where to look when a run may have done its work before failing.
WHERE = "Bambuddy's library and its trash"


class LibraryFilesRequest(BaseModel):
    """The library files to delete or restore, by Bambuddy id."""

    file_ids: list[int] = Field(min_length=1, max_length=MAX_FILES)


class DeletedLibraryFile(BaseModel):
    id: int
    filename: str
    #: False for an external file: Bambuddy dropped it for good, so it cannot be restored.
    trashed: bool


class SkippedLibraryFile(BaseModel):
    id: int
    filename: str | None = None
    #: Why it was not deleted or restored, in a sentence.
    reason: str


class LibraryDeleteResult(BaseModel):
    """The files Bambuddy deleted, and the ones it skipped (never counted as deleted)."""

    deleted: list[DeletedLibraryFile]
    skipped: list[SkippedLibraryFile]


class LibraryRestoreResult(BaseModel):
    restored: list[int]
    skipped: list[SkippedLibraryFile]


#: Why Bambuddy's bulk delete skips a file: its key's user did not add it.
NOT_OWNED = "Bambuddy deletes only files its API key's user added"
#: A native restore's skip: the file is live, or was never a native file.
NOT_IN_TRASH = "it is not in the trash"
#: A native file trashed or purged between a check and its run.
GONE = "it is no longer in the library"


#: The key of a write's check result that names the library the check read (#10661).
CHECKED_LIBRARY = "library"
LIBRARY_SWITCHED = (
    "the library in use changed while this ran, so it was not done, in either library. "
    "Look in the library in use, and do it again if it is not there"
)


def library_name(native: NativeLibrary | None) -> str:
    return "bambuddy" if native is None else "native"


def same_library(checked: dict[str, Any], native: NativeLibrary | None) -> None:
    """Refuses with `FinalApiError` 409 a run on another library than its check read
    (#10661): an attempt after a switch would not see what an earlier one made in the
    other library, and could make the file in both. A check result with no
    `CHECKED_LIBRARY` (an older build's) is not refused."""
    read = checked.get(CHECKED_LIBRARY)
    if read is not None and read != library_name(native):
        raise FinalApiError(status.HTTP_409_CONFLICT, LIBRARY_SWITCHED)


def _unique(ids: list[int]) -> list[int]:
    return list(dict.fromkeys(ids))


async def read_files(client: BambuddyClient, ids: list[int]) -> list[dict[str, Any]]:
    """Each file's name and whether it is external; a file Bambuddy no longer has is
    the 404 naming it."""
    gate = asyncio.Semaphore(READ_CONCURRENCY)

    async def one(file_id: int) -> dict[str, Any]:
        async with gate:
            try:
                found = await client.library_file(file_id)
            except ApiError as error:
                if error.status == status.HTTP_404_NOT_FOUND:
                    raise ApiError(
                        status.HTTP_404_NOT_FOUND,
                        f"library file {file_id} is no longer in Bambuddy's library",
                        file_id=file_id,
                    ) from None
                raise
        return {"id": found.id, "filename": found.filename, "external": found.is_external}

    return list(await asyncio.gather(*(one(file_id) for file_id in ids)))


async def refuse_queued(client: BambuddyClient, files: list[dict[str, Any]]) -> None:
    """A file a waiting print names would fail that print at the printer."""
    names: dict[int, str] = {entry["id"]: entry["filename"] for entry in files}
    waiting = sorted(
        {
            item.library_file_id
            for item in await client.queue(status="pending")
            if item.library_file_id is not None
            and item.library_file_id in names
            and stage_of(item.status) == "queued"
        }
    )
    if waiting:
        listed = ", ".join(names[file_id] for file_id in waiting)
        raise ApiError(
            status.HTTP_409_CONFLICT,
            f"{listed} {'is' if len(waiting) == 1 else 'are'} waiting to print in Bambuddy's "
            "queue. Remove the print from the queue, or let it print, then delete.",
            file_ids=waiting,
        )


async def still_listed(client: BambuddyClient, file_id: int) -> bool:
    try:
        await client.library_file(file_id)
    except ApiError as error:
        if error.status == status.HTTP_404_NOT_FOUND:
            return False
        raise
    return True


async def delete_files(client: BambuddyClient, files: list[dict[str, Any]]) -> LibraryDeleteResult:
    """Deletes the files ``read_files`` read: one with ``DELETE``, several with the bulk
    delete, a file Bambuddy skipped reported in ``skipped``."""
    result = LibraryDeleteResult(deleted=[], skipped=[])
    if len(files) == 1:
        [only] = files
        try:
            trashed = await client.delete_library_file(only["id"])
        except ApiError as error:
            # A file its key's user did not add is Bambuddy's 403 here, as is a
            # key without the scope. The bulk delete skips the first and still
            # refuses the second, which tells them apart.
            if error.extensions.get("bambuddy_status") != status.HTTP_403_FORBIDDEN:
                raise
        else:
            result.deleted.append(
                DeletedLibraryFile(
                    id=only["id"],
                    filename=only["filename"],
                    trashed=trashed and not only["external"],
                )
            )
            return result
    count = await client.bulk_delete_library_files([entry["id"] for entry in files])
    # Bambuddy says only how many; any it skipped is still listed.
    listed = (
        await asyncio.gather(*(still_listed(client, entry["id"]) for entry in files))
        if count < len(files)
        else [False] * len(files)
    )
    for entry, kept in zip(files, listed, strict=True):
        if kept:
            result.skipped.append(
                SkippedLibraryFile(id=entry["id"], filename=entry["filename"], reason=NOT_OWNED)
            )
        else:
            result.deleted.append(
                DeletedLibraryFile(
                    id=entry["id"], filename=entry["filename"], trashed=not entry["external"]
                )
            )
    return result


async def read_native_files(native: NativeLibrary, ids: list[int]) -> list[dict[str, Any]]:
    """`read_files` on the native library: one it does not have is the 404 naming it."""
    found = await native.names(ids)
    for file_id, row in found:
        if row is None:
            raise ApiError(
                status.HTTP_404_NOT_FOUND,
                f"library file {file_id} is not in the library",
                file_id=file_id,
            )
    return [
        {"id": row.id, "filename": row.name, "external": False}
        for _, row in found
        if row is not None
    ]


async def trash_native(native: NativeLibrary, files: list[dict[str, Any]]) -> LibraryDeleteResult:
    """`delete_files` on the native library: each file to the trash; one gone since its
    check is skipped."""
    trashed = {row.id: row for row in await native.trash([entry["id"] for entry in files])}
    result = LibraryDeleteResult(deleted=[], skipped=[])
    for entry in files:
        row = trashed.get(entry["id"])
        if row is None:
            result.skipped.append(
                SkippedLibraryFile(id=entry["id"], filename=entry["filename"], reason=GONE)
            )
        else:
            result.deleted.append(DeletedLibraryFile(id=row.id, filename=row.name, trashed=True))
    return result


def library_file_kinds(state: Core, components: Components) -> list[OperationKind]:
    """The delete and the restore, bound to this process's settings store (read at each
    call, so a test's replaced store is the one used) and print library, whose backend
    each check and run reads when it runs."""
    library = components.get(PRINT_LIBRARY)

    async def delete_check(request: dict[str, Any]) -> dict[str, Any]:
        ids = _unique(LibraryFilesRequest.model_validate(request).file_ids)
        native = await library.serving_native()
        if native is not None:
            return {"files": await read_native_files(native, ids)}
        settings = await asyncio.to_thread(state.settings_store.load)
        async with waiting_on_bambuddy(), client_for(settings) as client:
            files = await read_files(client, ids)
            await refuse_queued(client, files)
        return {"files": files}

    async def delete_run(request: dict[str, Any], checked: dict[str, Any]) -> dict[str, Any]:
        native = await library.serving_native()
        if native is not None:
            return (await trash_native(native, checked["files"])).model_dump(mode="json")
        async with client_for(await asyncio.to_thread(state.settings_store.load)) as client:
            result = await delete_files(client, checked["files"])
        return result.model_dump(mode="json")

    async def restore_check(request: dict[str, Any]) -> dict[str, Any]:
        LibraryFilesRequest.model_validate(request)
        return {}

    async def restore_run(request: dict[str, Any], checked: dict[str, Any]) -> dict[str, Any]:
        result = LibraryRestoreResult(restored=[], skipped=[])
        native = await library.serving_native()
        if native is not None:
            ids = _unique(LibraryFilesRequest.model_validate(request).file_ids)
            result.restored = await native.restore(ids)
            back = set(result.restored)
            result.skipped = [
                SkippedLibraryFile(id=file_id, reason=NOT_IN_TRASH)
                for file_id in ids
                if file_id not in back
            ]
            return result.model_dump(mode="json")
        async with client_for(await asyncio.to_thread(state.settings_store.load)) as client:
            for file_id in _unique(LibraryFilesRequest.model_validate(request).file_ids):
                try:
                    await client.restore_library_file(file_id)
                except ApiError as error:
                    if error.status != status.HTTP_404_NOT_FOUND:
                        raise
                    result.skipped.append(
                        SkippedLibraryFile(
                            id=file_id,
                            reason="it is not in Bambuddy's trash: an external file, or one "
                            "already emptied from the trash",
                        )
                    )
                else:
                    result.restored.append(file_id)
        return result.model_dump(mode="json")

    return [
        OperationKind(
            "library_file_delete", delete_check, delete_run, queue="library", where=WHERE
        ),
        OperationKind(
            "library_file_restore", restore_check, restore_run, queue="library", where=WHERE
        ),
    ]
