"""``/api/v1/print/library/…`` — printing a file already in Bambuddy's library (#313).

The same dialog as an output's (``printing.py``): its choices, filament step and run,
over :class:`~scadbuddy.bambuddy.print_source.LibrarySource`, which prints a copy laid
out for the printer as an output's is (#1752) and never changes the file itself; a
sliced file is queued as it is (#2671). The images are proxied so the API key never
reaches the browser.
"""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import logging
import os
from collections.abc import AsyncGenerator, AsyncIterable, AsyncIterator, Sequence
from functools import partial
from typing import Annotated, Any, BinaryIO, Literal

from fastapi import APIRouter, Depends, Path, Query, Request, Response, status
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel, Field

from scadbuddy.activity.component import ACTIVITY, ActivityComponent
from scadbuddy.api.accepted_fixes import Amend, FixesDep
from scadbuddy.api.components import component_dep
from scadbuddy.api.deps import (
    DownloadsDep,
    OutputsDep,
    PathsDep,
    PrintCommands,
    PrintLinksDep,
    PrintProgressDep,
    PrintRunsDep,
    ReadBudgetDep,
    SettingsStoreDep,
    StateDep,
    UploadsDep,
)
from scadbuddy.api.jobs import GLB_MEDIA_TYPE
from scadbuddy.api.media import receive_upload
from scadbuddy.api.models import PAGED_RESPONSES, TOTAL_COUNT_HEADER, PageLimit, page_window
from scadbuddy.api.operations import (
    OPERATION_RESPONSES,
    Claimed,
    IdempotencyKey,
    operation_answer,
    recorded,
    run_operation,
)
from scadbuddy.api.outputs import (
    OutputPlate,
    live_outputs_for_files,
    native_outputs_for_files,
    read_plain_files,
)
from scadbuddy.api.printing import (
    PRINT_RUN_PROBLEMS,
    PrinterQuery,
    accept_run,
    lan_reads,
    names_no_printer,
    native_choices,
    native_filaments,
    newest_run,
    opening_route,
    remembered_printer,
)
from scadbuddy.api.prints import MEDIA_RESPONSES, _proxy
from scadbuddy.bambuddy.catalogue import (
    catalogue_name_key,
    catalogue_refresh_claim,
    kept_catalogue,
)
from scadbuddy.bambuddy.choices import (
    ChoicesView,
    choices_for,
    offering_lan_printers,
    with_lan_printers,
)
from scadbuddy.bambuddy.client import BambuddyClient, BambuddyConfig, client_for, maybe_client
from scadbuddy.bambuddy.errors import LIBRARY_FILES_MISSING_PROBLEM
from scadbuddy.bambuddy.filaments import MAX_PLATES, FilamentOptions, library_choices_key
from scadbuddy.bambuddy.filaments3mf import LocalFilaments
from scadbuddy.bambuddy.library_listing import (
    LibraryEntry,
    LibraryFileEntry,
    LibraryListing,
    LibrarySearch,
    file_entry,
    folder_views,
    list_library,
    lower_hash,
    search_library,
)
from scadbuddy.bambuddy.library_view import (
    NotViewableError,
    library_filaments,
    library_preview,
    library_spool,
)
from scadbuddy.bambuddy.preview import (
    TOOLPATH_HEADERS,
    PreviewStarted,
    SlicePreview,
    read_preview,
    read_toolpath,
)
from scadbuddy.bambuddy.print_run import (
    PROCESS_VALUES_QUERY,
    PrintCheck,
    PrintRunRequest,
    check_for_library,
    dialog_route,
    filament_options_for_library,
    refuse_other_source,
)
from scadbuddy.bambuddy.print_source import LibrarySource
from scadbuddy.bambuddy.progress import PrintProgress, from_failed_run, library_progress, queue_url
from scadbuddy.bambuddy.projects import AttachResult, ProjectAttach
from scadbuddy.bambuddy.runs import PrintRun, failure_of
from scadbuddy.bambuddy.subject import PrintSubject, library_slug
from scadbuddy.bambuddy.uploads import BambuddyUploadStore
from scadbuddy.core.paths import DataPaths
from scadbuddy.core.problems import ApiError
from scadbuddy.core.tracing import span, traced_thread
from scadbuddy.dialog_reads.component import DialogReadsDep
from scadbuddy.dialog_reads.reads import dialog_client, maybe_dialog_client
from scadbuddy.filament.component import FilamentDep
from scadbuddy.filament.unknown_tray_rows import PoolUnknownTrays
from scadbuddy.library.library_file_moves import (
    LibraryCopyResult,
    LibraryMoveResult,
    LibraryRenameRequest,
    LibraryRenameResult,
    LibraryTransferRequest,
)
from scadbuddy.library.library_file_operations import (
    LibraryDeleteResult,
    LibraryFilesRequest,
    LibraryRestoreResult,
)
from scadbuddy.library.library_write_operations import (
    UPLOAD_GONE,
    LibraryEntryUpdated,
    LibraryFileUpdate,
    LibraryFolder,
    LibraryFolderCreate,
    LibraryFolderDeleteResult,
    LibraryFolderUpdate,
)
from scadbuddy.library.outputs import OutputStore
from scadbuddy.library.settings_store import ModelPrintChoices, SettingsStore
from scadbuddy.library_search.component import LibraryIndexDep
from scadbuddy.operations.blob_claims import BlobClaims, HeldBlob
from scadbuddy.operations.claims import ClaimStore, Held
from scadbuddy.operations.component import OperationsDep
from scadbuddy.preview_follow.component import PreviewFollowsDep
from scadbuddy.print_library.component import PrintLibraryDep
from scadbuddy.print_library.native import NativeLibrary
from scadbuddy.print_library.reads import (
    LibraryReads,
    check_folder_served,
    check_served,
    reads_for,
    served_reads,
)
from scadbuddy.printers.component import PrintersDep
from scadbuddy.rack.component import RackUsageDep
from scadbuddy.render.geometry import NoSuchPlateError
from scadbuddy.render.read_budget import ReadBudget
from scadbuddy.slicing.component import SlicingDep
from scadbuddy.slicing.preview import (
    FreshQuery,
    SlicerQuery,
    read_native_preview,
    read_native_toolpath,
)
from scadbuddy.store.content_models import StoreFullError
from scadbuddy.store.download_cache import DownloadCache, Fill, TooLargeError, is_sha256
from scadbuddy.workflows.component import FollowsDep
from scadbuddy.workflows.print_models import SourceSpec

logger = logging.getLogger(__name__)


async def _served_file_id(request: Request, library: PrintLibraryDep) -> None:
    """Every ``/{file_id}`` route's 404 for an id of the library that does not serve
    (#3827), before it reads, records or starts anything, so a route added later cannot
    read the other library's file. The path's own validation answers a non-integer."""
    raw = request.path_params.get("file_id")
    if raw is None:
        return
    try:
        file_id = int(raw)
    except ValueError:
        return
    check_served(file_id, await library.serving_native())


router = APIRouter(prefix="/print/library", tags=["print"], dependencies=[Depends(_served_file_id)])

#: The operations record's subject for a library operation on several files, or none yet.
LIBRARY_FILES_SUBJECT = "library-files"


def library_subject(file_ids: Sequence[int]) -> str:
    """One file's operation names it, ``library:<id>`` as its prints do, so the Activity
    page's Subject filter finds the file (#3856). Several files share one subject."""
    return f"library:{file_ids[0]}" if len(file_ids) == 1 else LIBRARY_FILES_SUBJECT


FileIdPath = Annotated[int, Path(ge=1)]
FolderIdPath = Annotated[int, Path(ge=1)]


@router.get(
    "",
    response_model=LibraryListing,
    summary="Bambuddy's library, one folder at a time",
    responses=PAGED_RESPONSES,
)
async def get_library(
    store: SettingsStoreDep,
    uploads: UploadsDep,
    outputs: OutputsDep,
    library: PrintLibraryDep,
    response: Response,
    folder_id: Annotated[int | None, Query()] = None,
    show_all: Annotated[bool, Query(alias="all")] = False,
    file_id: Annotated[int | None, Query(ge=1)] = None,
    limit: PageLimit = None,
    after: Annotated[
        int | None,
        Query(ge=1, description="Start after this file (the last file of the page before)"),
    ] = None,
) -> LibraryListing:
    """The folder tree and one folder's files (the root's without ``folder_id``).
    Without ``all`` only unsliced 3MFs; with it every file, each flagged ``printable``.
    A file ScadBuddy uploaded names its ``output_id`` (#1864), while that output still
    exists: the upload row outlives a deleted output, and a file whose output is gone is
    any other library file (#2138). ``file_id`` in place of ``folder_id`` lists the
    folder that file is in, which a deep link to a file opens (#2165); a file Bambuddy
    no longer has is its 404. On ``library_backend=native`` it is ScadBuddy's own library,
    and an id outside it, a file's or a folder's, is a 404.

    ``limit`` and ``after`` (a file id) page the folder's files (#2290), and
    ``X-Total-Count`` counts every file the folder lists; the tree comes with every page.
    A link to a file (``file_id``, with or without its ``folder_id``) with a ``limit``
    answers from the top of the folder down to that file at least, so the linked file is
    on its first page."""
    native = await library.serving_native()
    check_folder_served(folder_id, native)
    # A file with its folder named is only where the page stretches to; without, the
    # file's folder is what is listed.
    linked, resolve = file_id, file_id is not None and folder_id is None
    if native is not None:
        if resolve and file_id is not None:
            folder_id = (await native.library_file(file_id)).folder_id
        listing = await list_library(native, folder_id=folder_id, show_all=show_all)
        _page_files(listing, response, linked=linked, after=after, limit=limit)
        await _name_native_outputs(native, outputs, listing.files)
        return listing
    async with client_for(store.load()) as client:
        if resolve and file_id is not None:
            folder_id = (await client.library_file(file_id)).folder_id
        listing = await list_library(client, folder_id=folder_id, show_all=show_all)
    _page_files(listing, response, linked=linked, after=after, limit=limit)
    made = await live_outputs_for_files(uploads, outputs, (entry.id for entry in listing.files))
    for entry in listing.files:
        entry.output_id = made.get(entry.id)
    return listing


def _page_files(
    listing: LibraryListing,
    response: Response,
    *,
    linked: int | None,
    after: int | None,
    limit: int | None,
) -> None:
    """Keep the window of ``listing.files`` that ``after``/``limit`` ask for, the page
    stretched down to a ``linked`` file when it starts at the top."""
    response.headers[TOTAL_COUNT_HEADER] = str(len(listing.files))
    if after is None and limit is None:
        return
    keys = [str(entry.id) for entry in listing.files]
    if after is None and limit is not None and linked is not None and str(linked) in keys:
        limit = max(limit, keys.index(str(linked)) + 1)
    window = page_window(keys, None if after is None else str(after), limit, "file")
    listing.files = listing.files[window]


async def _name_native_outputs(
    native: NativeLibrary, outputs: OutputStore, entries: Sequence[LibraryEntry]
) -> None:
    """Each entry's ``output_id`` from its row (`LibraryEntry` carries none of its own)."""
    rows = await traced_thread(
        "native_library.files_by_ids",
        native.rows.listed_files_by_ids,
        [entry.id for entry in entries],
    )
    made = await native_outputs_for_files(outputs, rows)
    for entry in entries:
        entry.output_id = made.get(entry.id)


#: The most file ids one names lookup reads, and how many it asks Bambuddy at once.
NAMES_MAX = 100
NAMES_AT_ONCE = 8


class LibraryFileName(BaseModel):
    """#2349 — one library file as a row that names it shows it."""

    id: int
    name: str | None = Field(description="Null when Bambuddy no longer has the file")
    folder_id: int | None = None


@router.get(
    "/names",
    response_model=list[LibraryFileName],
    summary="Library files' names, by id",
)
async def get_library_names(
    store: SettingsStoreDep,
    library: PrintLibraryDep,
    ids: Annotated[list[Annotated[int, Field(ge=1)]], Query(min_length=1, max_length=NAMES_MAX)],
) -> list[LibraryFileName]:
    """Each file's name and folder, in the order asked (a repeated id once), read from
    Bambuddy one file at a time, so a page that labels a few ids (Settings > Printing > Remembered
    choices, #2349) need not list the whole library. A file Bambuddy no longer has is
    ``name: null``; any other failure is the route's, and cancels the other reads before
    the client closes. When several files are asked and Bambuddy has none of them, that
    reads as a misrouted base URL rather than every file deleted, so it is a 502: a page
    then shows the ids, never "deleted file" on every row, which invites a wrong Forget.
    On ``library_backend=native`` the names are read from its rows in one query, and no
    502 applies: there is no base URL to have wrong."""
    unique = list(dict.fromkeys(ids))
    native = await library.serving_native()
    if native is not None:
        return [
            LibraryFileName(id=file_id, name=None)
            if file is None
            else LibraryFileName(id=file_id, name=file.name, folder_id=file.folder_id)
            for file_id, file in await native.names(unique)
        ]
    gate = asyncio.Semaphore(NAMES_AT_ONCE)
    async with client_for(store.load()) as client:

        async def one(file_id: int) -> LibraryFileName:
            async with gate:
                try:
                    file = await client.library_file(file_id)
                except ApiError as error:
                    if error.status != status.HTTP_404_NOT_FOUND:
                        raise
                    return LibraryFileName(id=file_id, name=None)
            return LibraryFileName(id=file_id, name=file.filename, folder_id=file.folder_id)

        try:
            async with asyncio.TaskGroup() as group:
                tasks = [group.create_task(one(file_id)) for file_id in unique]
        except BaseExceptionGroup as group_error:
            # The read's own error (the 401 that is a 409, say), not an ExceptionGroup.
            raise group_error.exceptions[0] from None
    names = [task.result() for task in tasks]
    if len(names) > 1 and all(file.name is None for file in names):
        raise ApiError(
            status.HTTP_502_BAD_GATEWAY,
            "Bambuddy has none of these library files; is its URL right?",
            title="Bambuddy has none of these library files",
            type_=LIBRARY_FILES_MISSING_PROBLEM,
        )
    return names


@router.get(
    "/search", response_model=LibrarySearch, summary="Find library files by name, in every folder"
)
async def get_library_search(
    store: SettingsStoreDep,
    index: LibraryIndexDep,
    uploads: UploadsDep,
    outputs: OutputsDep,
    library: PrintLibraryDep,
    q: Annotated[str, Query(max_length=200)],
    show_all: Annotated[bool, Query(alias="all")] = False,
    fresh: bool = False,
    types: Annotated[list[Literal["3mf", "stl"]] | None, Query(max_length=2)] = None,
) -> LibrarySearch:
    """The files whose name, or the path of their folder, holds every word of ``q`` as a substring,
    whatever the case or a separator ``_ - . ( ) [ ]`` (#3630); each names its
    ``folder_path``. Without ``all`` only unsliced 3MFs, as the listing; ``hidden``
    counts the matches only ``all`` lists. With ``types`` (#6710 §9.2: the storefront's
    file picker sends ``types=3mf&types=stl``) only files of those types are listed, and
    ``all`` is ignored. At most 100 files, ``total`` how many matched.

    Bambuddy has no search, so its whole library is read at once and kept in this
    process: answered from it for 30 s, and for 10 minutes after while one read
    replaces it in the background. ``fresh`` waits for a read that started after the
    request did or at most 2 s before it (a kept read that started then counts too), as
    the page asks after its own changes.

    On ``library_backend=native`` every request reads the library's rows, which is cheap,
    and ``fresh`` has nothing to wait for."""
    native = await library.serving_native()
    if native is not None:
        tree, rows = await asyncio.gather(
            native.folders(), native.library_listing(folder_id=None, every_folder=True)
        )
        found = search_library(folder_views(tree), rows, q, show_all=show_all, types=types)
        await _name_native_outputs(native, outputs, found.files)
        return found
    config = BambuddyConfig.from_settings(store.load())
    source = f"{config.base_url}#{hashlib.sha256((config.api_key or '').encode()).hexdigest()}"
    # One config for the key and the client, so the two cannot drift apart.
    snapshot = await index.snapshot(source, partial(BambuddyClient, config), fresh=fresh)
    found = search_library(snapshot.folders, snapshot.files, q, show_all=show_all, types=types)
    made = await live_outputs_for_files(uploads, outputs, (entry.id for entry in found.files))
    for entry in found.files:
        entry.output_id = made.get(entry.id)
    return found


# After `/names` and `/search`: a path parameter declared first would take those words.
@router.get(
    "/{file_id}",
    response_model=LibraryFileEntry,
    summary="One library file, whatever its type, with its folder's path",
)
async def get_library_file_entry(
    file_id: FileIdPath,
    store: SettingsStoreDep,
    uploads: UploadsDep,
    outputs: OutputsDep,
    library: PrintLibraryDep,
) -> LibraryFileEntry:
    """The file as the listing gives it, with ``all`` (a sliced file or an STL too), plus
    ``folder_path``, the names of its folder from the top (#5321): what the Library page's
    details read for a file no listing on screen holds. Read from the file's folder, as a
    ``file_id`` link to the listing is; a file Bambuddy (or, on ``library_backend=native``,
    ScadBuddy's own library) does not have is a 404."""
    native = await library.serving_native()
    if native is not None:
        file = await native.library_file(file_id)
        listing = await list_library(native, folder_id=file.folder_id, show_all=True)
        entry = file_entry(listing, file_id)
        if entry is not None:
            await _name_native_outputs(native, outputs, [entry])
    else:
        async with client_for(store.load()) as client:
            file = await client.library_file(file_id)
            listing = await list_library(client, folder_id=file.folder_id, show_all=True)
        entry = file_entry(listing, file_id)
        if entry is not None:
            made = await live_outputs_for_files(uploads, outputs, [entry.id])
            entry.output_id = made.get(entry.id)
    if entry is None:
        # Moved or deleted between the two reads.
        raise ApiError(status.HTTP_404_NOT_FOUND, f"library file {file_id} is not listed")
    # Bambuddy's listing states no hash; the file's own read does (#7073).
    entry.file_hash = lower_hash(file.file_hash)
    return entry


@router.post(
    "/delete",
    response_model=LibraryDeleteResult,
    summary="Delete library files through Bambuddy, to its trash",
    responses=OPERATION_RESPONSES,
)
async def post_library_delete(
    body: LibraryFilesRequest,
    response: Response,
    ops: OperationsDep,
    idempotency_key: IdempotencyKey = None,
) -> LibraryDeleteResult | JSONResponse:
    """Moves each file to Bambuddy's trash (#2167), one file with ``DELETE``, several with
    Bambuddy's bulk delete. An external file skips the trash and is gone for good
    (``trashed: false``). A file Bambuddy skipped is listed in ``skipped``, never in
    ``deleted``. A file a print waiting in Bambuddy's queue names is a 409, and one
    Bambuddy no longer has a 404, both before anything is deleted."""
    result = await run_operation(
        ops,
        response,
        kind=ops.kinds["library_file_delete"],
        subject=library_subject(body.file_ids),
        request=body,
        idempotency_key=idempotency_key,
    )
    return operation_answer(result, LibraryDeleteResult)


@router.post(
    "/restore",
    response_model=LibraryRestoreResult,
    summary="Restore library files from Bambuddy's trash",
    responses=OPERATION_RESPONSES,
)
async def post_library_restore(
    body: LibraryFilesRequest,
    response: Response,
    ops: OperationsDep,
    idempotency_key: IdempotencyKey = None,
) -> LibraryRestoreResult | JSONResponse:
    """A delete's Undo (#2167): each file back from Bambuddy's trash, under its own id. A
    file not in the trash (external, or emptied from it) is listed in ``skipped``."""
    result = await run_operation(
        ops,
        response,
        kind=ops.kinds["library_file_restore"],
        subject=library_subject(body.file_ids),
        request=body,
        idempotency_key=idempotency_key,
    )
    return operation_answer(result, LibraryRestoreResult)


@router.post(
    "/move",
    response_model=LibraryMoveResult,
    summary="Move library files to another folder through Bambuddy",
    responses=OPERATION_RESPONSES,
)
async def post_library_move(
    body: LibraryTransferRequest,
    response: Response,
    ops: OperationsDep,
    idempotency_key: IdempotencyKey = None,
) -> LibraryMoveResult | JSONResponse:
    """Moves each file into ``folder_id`` or ``folder_path`` (the top level with neither)
    under its own id (#2670), so everything ScadBuddy keys by the id stays with it, and
    its upload rows (#316) follow it to the new folder; moved into the inbox, it stops being
    recorded, so no send or output delete removes it. A file that leaves a project's
    folder names that project in ``left_project``: the project no longer lists it. A file
    Bambuddy skipped is in ``skipped``. A folder or file Bambuddy does not have is a 404,
    and a path two folders share a 409, both before anything moves."""
    result = await run_operation(
        ops,
        response,
        kind=ops.kinds["library_file_move"],
        subject=library_subject(body.file_ids),
        request=body,
        idempotency_key=idempotency_key,
    )
    return operation_answer(result, LibraryMoveResult)


@router.post(
    "/copy",
    response_model=LibraryCopyResult,
    summary="Copy library files into a folder",
    responses=OPERATION_RESPONSES,
)
async def post_library_copy(
    body: LibraryTransferRequest,
    response: Response,
    ops: OperationsDep,
    idempotency_key: IdempotencyKey = None,
) -> LibraryCopyResult | JSONResponse:
    """Copies each file into ``folder_id`` or ``folder_path`` (the top level with neither)
    as a new library file (#2670). Bambuddy has no copy, so each is downloaded and
    uploaded, its notes copied after; a copy of an output's copy is recorded as one more
    copy of that output, unless it is in the inbox. A file too large to copy, gone by then,
    or that Bambuddy failed on is in ``skipped``, with any after a failure; the copies made
    before it are still answered."""
    result = await run_operation(
        ops,
        response,
        kind=ops.kinds["library_file_copy"],
        subject=library_subject(body.file_ids),
        request=body,
        idempotency_key=idempotency_key,
    )
    return operation_answer(result, LibraryCopyResult)


@router.post(
    "/rename",
    response_model=LibraryRenameResult,
    summary="Rename a library file through Bambuddy",
    responses=OPERATION_RESPONSES,
)
async def post_library_rename(
    body: LibraryRenameRequest,
    response: Response,
    ops: OperationsDep,
    idempotency_key: IdempotencyKey = None,
) -> LibraryRenameResult | JSONResponse:
    """Renames the file under its own id (#2670). The new name keeps the file's
    extension (``.3mf``, ``.gcode.3mf``), or the rename is a 422; Bambuddy refuses a name a
    printer's SD card would not take."""
    result = await run_operation(
        ops,
        response,
        kind=ops.kinds["library_file_rename"],
        subject=library_subject([body.file_id]),
        request=body,
        idempotency_key=idempotency_key,
    )
    return operation_answer(result, LibraryRenameResult)


@router.patch(
    "/folders/{folder_id}",
    response_model=LibraryFolder,
    summary="Rename or move a library folder",
    responses=OPERATION_RESPONSES,
)
async def patch_library_folder(
    folder_id: FolderIdPath,
    body: LibraryFolderUpdate,
    response: Response,
    ops: OperationsDep,
    idempotency_key: IdempotencyKey = None,
) -> LibraryFolder | JSONResponse:
    """A partial update through Bambuddy: ``name``, ``parent_id`` (``0`` is the top
    level), or both (#2686)."""
    result = await run_operation(
        ops,
        response,
        kind=ops.kinds["library_folder_update"],
        subject=f"library-folder:{folder_id}",
        request={"folder_id": folder_id, "update": body.model_dump(mode="json", exclude_none=True)},
        idempotency_key=idempotency_key,
    )
    return operation_answer(result, LibraryFolder)


@router.post(
    "/folders/{folder_id}/delete",
    response_model=LibraryFolderDeleteResult,
    summary="Delete a library folder and everything in it",
    responses=OPERATION_RESPONSES,
)
async def post_library_folder_delete(
    folder_id: FolderIdPath,
    response: Response,
    ops: OperationsDep,
    idempotency_key: IdempotencyKey = None,
) -> LibraryFolderDeleteResult | JSONResponse:
    """Deletes the folder's files as ``/delete`` does, then its folders, deepest first
    (#2686). A file a print waiting in Bambuddy's queue names is a 409 before anything
    is deleted, as are files of the folder in Bambuddy's trash; a key without
    ``library:delete_all`` (which sees only its own user's trash) is a 403. A folder
    holding a file Bambuddy skipped, and its ancestors, are kept."""
    result = await run_operation(
        ops,
        response,
        kind=ops.kinds["library_folder_delete"],
        subject=f"library-folder:{folder_id}",
        request={"folder_id": folder_id},
        idempotency_key=idempotency_key,
    )
    return operation_answer(result, LibraryFolderDeleteResult)


@router.post(
    "/folders",
    response_model=LibraryFolder,
    summary="Make a library folder",
    responses=OPERATION_RESPONSES,
)
async def post_library_folder(
    body: LibraryFolderCreate,
    response: Response,
    ops: OperationsDep,
    idempotency_key: IdempotencyKey = None,
) -> LibraryFolder | JSONResponse:
    """A new folder through Bambuddy, at the top level without ``parent_id`` (#2686)."""
    result = await run_operation(
        ops,
        response,
        kind=ops.kinds["library_folder_create"],
        subject=LIBRARY_FILES_SUBJECT,
        request=body,
        idempotency_key=idempotency_key,
    )
    return operation_answer(result, LibraryFolder)


class LibraryFileUploadForm(BaseModel):
    """The multipart body of ``POST /print/library/files`` (schema only)."""

    file: bytes = Field(description="The file; its filename is the library name")
    folder_id: int | None = Field(default=None, description="The folder; absent is the top level")


@router.post(
    "/files",
    response_model=LibraryEntryUpdated,
    summary="Upload a file into a library folder",
    responses=OPERATION_RESPONSES,
    openapi_extra={
        "requestBody": {
            "required": True,
            "content": {
                "multipart/form-data": {
                    "schema": {"$ref": "#/components/schemas/LibraryFileUploadForm"}
                }
            },
        }
    },
)
async def post_library_file(
    request: Request,
    response: Response,
    ops: OperationsDep,
    paths: PathsDep,
    state: StateDep,
    idempotency_key: IdempotencyKey = None,
) -> LibraryEntryUpdated | JSONResponse:
    """Streams the ``file`` part to disk and uploads it through Bambuddy, to the folder
    in ``folder_id`` or the top level; its filename is the library name. The body may be
    as large as the library download cap (#2686)."""
    content = state.store.content
    # The client's upload and the writes (#7245). On a remote store the body is spooled
    # node-local (SCADBUDDY_SPOOL_DIR, #7316) and put in the blob store before the run
    # starts, which reads it there on any replica (#7373). The local store has no blob
    # index, and one replica: the body goes to the data volume and is claimed as a file.
    directory = content.spool if content is not None else paths.cache
    with span("library.receive_upload") as current:
        received = await receive_upload(request, directory, fields={"folder_id": 32})
        current.set_attribute("scadbuddy.bytes", sum(received.sizes.values()))
    try:
        path = received.files.get("file")
        if path is None or received.sizes["file"] == 0:
            raise ApiError(
                status.HTTP_422_UNPROCESSABLE_CONTENT, "send the file as the `file` part"
            )
        filename = received.filenames["file"]
        if not filename or "/" in filename or "\x00" in filename or len(filename) > 255:
            raise ApiError(
                status.HTTP_422_UNPROCESSABLE_CONTENT,
                "the file needs a name of at most 255 characters, without `/`",
            )
        try:
            raw = received.fields.get("folder_id", bytearray()).decode("ascii").strip()
            folder_id = int(raw) if raw else None
        except ValueError:
            raise ApiError(
                status.HTTP_422_UNPROCESSABLE_CONTENT, "`folder_id` is a folder's number"
            ) from None
        if folder_id is not None and folder_id < 1:
            raise ApiError(
                status.HTTP_422_UNPROCESSABLE_CONTENT, "`folder_id` is a folder's number"
            )
        digest = received.hashes["file"].hexdigest()
        body: dict[str, Any] = {"claim": digest, "filename": filename, "folder_id": folder_id}
        if content is not None:
            body["store"] = "blob"
        kind = ops.kinds["library_file_upload"]
        unrecorded = (
            await recorded(
                ops,
                kind=kind,
                subject=LIBRARY_FILES_SUBJECT,
                request=body,
                idempotency_key=idempotency_key,
            )
            is None
        )
        claimed: Claimed
        if content is not None:
            blobs = BlobClaims(content)
            held_blobs: list[HeldBlob] = []
            if unrecorded:
                with span("library.hold_upload"):
                    try:
                        held_blobs.append(
                            await blobs.hold_file(
                                path, digest, received.sizes["file"], name=filename
                            )
                        )
                    except StoreFullError as error:
                        raise ApiError(
                            status.HTTP_507_INSUFFICIENT_STORAGE,
                            f"the blob store has no room for this file: {error}",
                        ) from None
                    except LookupError:
                        # A release or sweep took the row right after the put.
                        raise ApiError(status.HTTP_409_CONFLICT, UPLOAD_GONE) from None
            claimed = Claimed(blobs, held_blobs)
        else:
            claims = ClaimStore(paths.claims)
            held: list[Held] = []
            if unrecorded:
                held.append(await traced_thread("claims.hold_file", claims.hold_file, path, digest))
            claimed = Claimed(claims, held)
        result = await run_operation(
            ops,
            response,
            kind=kind,
            subject=LIBRARY_FILES_SUBJECT,
            request=body,
            idempotency_key=idempotency_key,
            claimed=claimed,
        )
        return operation_answer(result, LibraryEntryUpdated)
    finally:
        received.discard()


@router.patch(
    "/{file_id}",
    response_model=LibraryEntryUpdated,
    summary="Rename or move a library file",
    responses=OPERATION_RESPONSES,
)
async def patch_library_file(
    file_id: FileIdPath,
    body: LibraryFileUpdate,
    response: Response,
    ops: OperationsDep,
    idempotency_key: IdempotencyKey = None,
) -> LibraryEntryUpdated | JSONResponse:
    """A partial update through Bambuddy: ``filename``, ``folder_id`` (``0`` is the top
    level), or both (#2686)."""
    result = await run_operation(
        ops,
        response,
        kind=ops.kinds["library_file_update"],
        subject=library_subject([file_id]),
        request={"file_id": file_id, "update": body.model_dump(mode="json", exclude_none=True)},
        idempotency_key=idempotency_key,
    )
    return operation_answer(result, LibraryEntryUpdated)


@router.get(
    "/{file_id}/plates", response_model=list[OutputPlate], summary="The library file's plates"
)
async def get_library_plates(
    file_id: FileIdPath, store: SettingsStoreDep, library: PrintLibraryDep
) -> list[OutputPlate]:
    """What the dialog offers as ``plate_id``; empty when Bambuddy reads none (an STL,
    or a 3MF with no plate metadata), which prints as plate 1. On ``native`` they are the
    plates read at upload."""
    native = await library.serving_native()
    if native is not None:
        plates = await native.library_plates(file_id)
    else:
        async with client_for(store.load()) as client:
            plates = await client.library_plates(file_id)
    return [
        OutputPlate(index=plate.index, has_thumbnail=plate.has_thumbnail, name=plate.name or None)
        for plate in plates.plates
    ]


class LibraryFileObject(BaseModel):
    """One object of a library file, as Arrange reads it from the 3MF (#1863)."""

    #: What `POST /outputs/arrange` names it by, with `library_file_id`.
    part: str
    name: str
    #: How many build items place it this way up.
    count: int
    #: Its filaments' colours, `#RRGGBB`.
    colours: list[str]
    #: Width, depth and height, mm.
    size: tuple[float, float, float]
    notes: list[str]


class LibraryFileObjects(BaseModel):
    file_id: int
    filename: str
    objects: list[LibraryFileObject]


@router.get(
    "/{file_id}/objects",
    response_model=LibraryFileObjects,
    summary="The objects Arrange reads from a library file",
)
async def get_library_objects(
    file_id: FileIdPath,
    store: SettingsStoreDep,
    state: StateDep,
    budget: ReadBudgetDep,
    library: PrintLibraryDep,
) -> LibraryFileObjects:
    """Each object the file's 3MF places, with its count (#1863): what the Arrange
    dialog lists for a file ScadBuddy did not make. One that cannot be arranged is the
    arrange's own 422 (code `library_file_not_arrangeable`), saying why. The read spends
    the read budgets in effect, each overridable for this request (#2087)."""
    native = await library.serving_native()
    if native is not None:
        found = (await read_plain_files(None, [file_id], state, budget, native))[file_id]
    else:
        async with client_for(store.load()) as client:
            found = (await read_plain_files(client, [file_id], state, budget))[file_id]
    return LibraryFileObjects(
        file_id=file_id,
        filename=found.filename,
        objects=[
            LibraryFileObject(
                part=obj.part,
                name=obj.file,
                count=obj.count,
                colours=obj.colours,
                size=obj.bbox.size,
                notes=obj.notes,
            )
            for obj in found.objects
        ],
    )


@router.get(
    "/{file_id}/preview.glb",
    response_class=Response,
    responses={200: {"content": {GLB_MEDIA_TYPE: {}}}},
    summary="One plate of the library file as a preview mesh",
)
async def get_library_preview(
    file_id: FileIdPath,
    store: SettingsStoreDep,
    paths: PathsDep,
    budget: ReadBudgetDep,
    downloads: DownloadsDep,
    library: PrintLibraryDep,
    plate: Annotated[int, Query(ge=1)] = 1,
) -> Response:
    """Plate ``plate`` of the file, read from the 3MF a print of it slices (#1753), as an
    output's ``preview.glb`` is read from its own: its parts in their colours, where the
    file places them. A file ScadBuddy cannot read a mesh from (sliced, not a 3MF or STL,
    damaged, past a read budget, #2087) is a 422 saying why; a plate it lacks is a 404."""
    native = await library.serving_native()
    try:
        if native is not None:
            data = await library_preview(
                None, paths.cache, file_id, plate, budget, downloads, files=native
            )
        else:
            async with client_for(store.load()) as client:
                data = await library_preview(
                    client,
                    paths.cache,
                    file_id,
                    plate,
                    budget,
                    downloads,
                    files=reads_for(file_id, client, None),
                )
    except NotViewableError as error:
        raise ApiError(status.HTTP_422_UNPROCESSABLE_CONTENT, str(error)) from None
    except NoSuchPlateError as error:
        raise ApiError(status.HTTP_404_NOT_FOUND, str(error)) from None
    return Response(data, media_type=GLB_MEDIA_TYPE)


#: The largest kept file served from the download cache. A hit is checked whole before
#: its first byte is sent (copied into the request's own file, or, with a private cache,
#: hashed in place), so past this a cached file would start later than Bambuddy's stream
#: of it does; it is streamed from Bambuddy instead.
CACHED_COPY_MAX_BYTES = 256 * 1024 * 1024


@router.get(
    "/{file_id}/file",
    response_class=StreamingResponse,
    responses=MEDIA_RESPONSES,
    summary="The library file itself",
)
async def get_library_file(
    file_id: FileIdPath,
    request: Request,
    store: SettingsStoreDep,
    paths: PathsDep,
    downloads: DownloadsDep,
    library: PrintLibraryDep,
) -> Response:
    """The file as Bambuddy's library holds it: what a print of it was made from. Always
    a download: a library file can be any type (an SVG, an HTML page), and served on
    ScadBuddy's origin under the type Bambuddy names it could run script there.

    #2788: a whole-file ask for a file Bambuddy states a hash for is served from the
    shared download cache when it is there, and streamed from Bambuddy while it is
    kept there when it is not, so the first byte never waits on the whole download. A
    ranged ask streams from Bambuddy as before.

    On ``library_backend=native`` the file is read from the blob store whole, ``Range``
    or not (bambuddy-fs reads whole files): ``200`` with its hash as the ``etag`` and
    ``accept-ranges: none``."""
    native = await library.serving_native()
    if native is not None:
        return await _native_download(native, file_id)
    sha: str | None = None
    keep = False
    if request.headers.get("range") is None and downloads is not None:
        sha = await _cacheable_hash(store, downloads, file_id)
        kept_size = None if sha is None else await asyncio.to_thread(downloads.size, sha)
        # One kept but too large to copy before its first byte is not kept again.
        keep = sha is not None and (kept_size is None or kept_size <= CACHED_COPY_MAX_BYTES)
        if sha is not None and kept_size is not None and kept_size <= CACHED_COPY_MAX_BYTES:
            spool = library_spool(paths.cache, downloads)
            copy = await asyncio.to_thread(downloads.read_checked, sha, spool, what="library_file")
            if copy is not None:
                size = await asyncio.to_thread(lambda: os.fstat(copy.fileno()).st_size)
                return StreamingResponse(
                    _read_closing(copy),
                    media_type="application/octet-stream",
                    headers={
                        "content-disposition": "attachment",
                        "x-content-type-options": "nosniff",
                        "content-length": str(size),
                        # The bytes are whole here; a resumed download is a ranged ask,
                        # which Bambuddy answers.
                        "accept-ranges": "bytes",
                        # The hash names these bytes, so it is their validator. A miss
                        # keeps Bambuddy's own instead, on purpose: a resume is a ranged
                        # ask Bambuddy answers, and only its validator can match there,
                        # so a resume of a hit restarts whole rather than risk mixed bytes.
                        "etag": f'"{sha}"',
                    },
                )
    response = await _proxy(
        store,
        request,
        f"/library/files/{file_id}/download",
        operation="library.download",
        what="download the library file",
    )
    response.headers["content-type"] = "application/octet-stream"
    response.headers["content-disposition"] = "attachment"
    # A body Bambuddy encoded is not the bytes the hash names; it is sent, never kept.
    if (
        keep
        and sha is not None
        and downloads is not None
        and response.status_code == 200
        and "content-encoding" not in response.headers
    ):
        assert isinstance(response, StreamingResponse)
        response.body_iterator = _kept_as_sent(downloads, sha, response.body_iterator)
    return response


async def _native_download(native: NativeLibrary, file_id: int) -> Response:
    file = await native.library_file(file_id)
    chunks = native.download_library_file(file_id)
    # The first chunk before the headers: a file whose blob is gone is its 404, not a
    # 200 that breaks off.
    try:
        first = await anext(chunks)
    except StopAsyncIteration:
        first = b""
    except BaseException:
        await chunks.aclose()
        raise

    async def body() -> AsyncIterator[bytes]:
        try:
            yield first
            async for chunk in chunks:
                yield chunk
        finally:
            await chunks.aclose()

    return StreamingResponse(
        body(),
        media_type="application/octet-stream",
        headers={
            "content-disposition": "attachment",
            "x-content-type-options": "nosniff",
            "content-length": str(file.file_size),
            "accept-ranges": "none",
            "etag": f'"{file.file_hash}"',
        },
    )


async def _read_closing(copy: BinaryIO) -> AsyncIterator[bytes]:
    """``copy``'s bytes, closing it however the response ends. It is the request's own
    unnamed copy, so a dropped connection leaves nothing behind, or, with a private
    cache, the kept entry itself, which stays in the cache."""
    try:
        while chunk := await asyncio.to_thread(copy.read, 1 << 20):
            yield chunk
    finally:
        await asyncio.to_thread(copy.close)


async def _cacheable_hash(
    store: SettingsStore, downloads: DownloadCache, file_id: int
) -> str | None:
    """The hash library file ``file_id`` is kept under in the download cache; None for
    one streamed from Bambuddy as before: no hash stated (#2160), larger than the
    cache keeps by its stated size, or a read of the file that failed. That read is only
    for the cache, so its failure is a miss and the download is still tried.

    It is one more call to Bambuddy before every whole-file download, hit or miss; its
    own span says so, and whether it found a hash to keep the file under."""
    with span("library.file_hash", attributes={"scadbuddy.library.file_id": file_id}) as current:
        try:
            async with client_for(store.load()) as client:
                file = await client.library_file(file_id)
        except ApiError:
            logger.info(
                "could not read a library file's hash", extra={"file_id": file_id}, exc_info=True
            )
            current.set_attribute("scadbuddy.cache.cacheable", False)
            return None
        sha = (file.file_hash or "").lower()
        cacheable = is_sha256(sha) and (file.file_size or 0) <= downloads.max_entry_bytes
        current.set_attribute("scadbuddy.cache.cacheable", cacheable)
        return sha if cacheable else None


async def _kept_as_sent(
    downloads: DownloadCache, sha: str, chunks: AsyncIterable[str | bytes | memoryview]
) -> AsyncGenerator[bytes | str | memoryview]:
    """``chunks``, sent as they come, also written into the download cache under
    ``sha``. Kept only when the bytes are that hash and all of them were sent; past
    the cache's limit, out of room or on a failing volume the copy stops and the
    response goes on."""
    try:
        fill_cm = downloads.fill(sha)
        fill: Fill | None = await asyncio.to_thread(fill_cm.__enter__)
    except OSError:
        logger.warning("could not start keeping a library file", extra={"sha256": sha})
        fill = None
    try:
        async for chunk in chunks:
            if fill is not None:
                # Every chunk is written, a memoryview or str too: one left out would
                # leave the fill short of its hash, and nothing would be kept.
                data = chunk.encode() if isinstance(chunk, str) else bytes(chunk)
                try:
                    await asyncio.to_thread(fill.write, data)
                except (TooLargeError, OSError):
                    # Cleared first and closed here, not awaited: a cancel inside an
                    # awaited close left `fill` set, and the `finally` closed it again
                    # while the thread was still in it.
                    fill = None
                    with contextlib.suppress(OSError):
                        fill_cm.__exit__(None, None, None)
            yield chunk
        if fill is not None:
            try:
                await asyncio.to_thread(fill.commit)
            except OSError:
                logger.warning("could not keep a library file", extra={"sha256": sha})
    finally:
        # First, and not awaited: a browser gone is a cancelled scope, where every await
        # raises again and nothing after it runs, which left the partial on disk. A
        # cancel during a `to_thread` write or commit leaves that thread running while
        # this closes and removes the partial under it: its I/O error is discarded with
        # the thread and nothing is kept, which is the outcome wanted.
        if fill is not None:
            with contextlib.suppress(OSError):
                fill_cm.__exit__(None, None, None)
        # The proxied body closes Bambuddy's response when it is closed.
        close = getattr(chunks, "aclose", None)
        if close is not None:
            await close()


async def _native_thumbnail(native: NativeLibrary, file_id: int, plate: int | None) -> Response:
    """Read from the file's 3MF on demand (Ruling 9); one it lacks is a 404."""
    data = await native.thumbnail(file_id, plate)
    if data is None:
        raise ApiError(status.HTTP_404_NOT_FOUND, f"library file {file_id} has no such image")
    return Response(data, media_type="image/png", headers={"x-content-type-options": "nosniff"})


@router.get(
    "/{file_id}/thumbnail",
    response_class=StreamingResponse,
    responses=MEDIA_RESPONSES,
    summary="The library file's thumbnail",
)
async def get_library_thumbnail(
    file_id: FileIdPath, request: Request, store: SettingsStoreDep, library: PrintLibraryDep
) -> Response:
    native = await library.serving_native()
    if native is not None:
        return await _native_thumbnail(native, file_id, None)
    return await _proxy(
        store,
        request,
        f"/library/files/{file_id}/thumbnail",
        operation="library.thumbnail",
        what="show the file's thumbnail",
    )


@router.get(
    "/{file_id}/plates/{index}/thumbnail",
    response_class=StreamingResponse,
    responses=MEDIA_RESPONSES,
    summary="One plate's image of a library file",
)
async def get_library_plate_thumbnail(
    file_id: FileIdPath,
    index: Annotated[int, Path(ge=1)],
    request: Request,
    store: SettingsStoreDep,
    library: PrintLibraryDep,
    cover_if_missing: Annotated[
        bool,
        Query(description="The file's thumbnail when the plate has no image (#7939)"),
    ] = False,
) -> Response:
    """One plate's image. A queue item's picture asks with ``cover_if_missing``: a plate
    with no image then shows the file's thumbnail, never nothing."""
    try:
        native = await library.serving_native()
        if native is not None:
            return await _native_thumbnail(native, file_id, index)
        return await _proxy(
            store,
            request,
            f"/library/files/{file_id}/plate-thumbnail/{index}",
            operation="library.plate_thumbnail",
            what="show the plate image",
        )
    except ApiError as error:
        if not cover_if_missing or error.status != status.HTTP_404_NOT_FOUND:
            raise
    return await get_library_thumbnail(file_id, request, store, library)


async def native_library_source(
    file_id: int,
    native: NativeLibrary | None,
    store: SettingsStore,
    uploads: BambuddyUploadStore,
    paths: DataPaths,
    *,
    budget: ReadBudget,
    downloads: DownloadCache | None,
) -> LibrarySource:
    """File ``file_id`` as a native run's dialog reads it (#3818 tier A, D3): from the
    native library, its slots from the file itself, with no Bambuddy client."""
    files = served_reads(file_id, None, native)
    return await LibrarySource.load(
        None,
        file_id,
        uploads=uploads,
        settings=store.load(),
        filaments=partial(
            library_filaments, None, paths.cache, budget=budget, downloads=downloads, files=files
        ),
        files=files,
        native=native,
    )


async def choices_file(file_id: int, uploads: BambuddyUploadStore, store: SettingsStore) -> int:
    """The library file whose remembered choices file ``file_id`` reads and writes
    (#9094). A per-print copy (`BambuddyUploadStore.library_copied_from`) takes the
    choices of the file it copies: up the chain of copies, the nearest file with choices
    remembered, else the first file that is no copy. Any other file takes its own."""
    seen = {file_id}
    current = file_id
    while await asyncio.to_thread(store.library_choices, current) == ModelPrintChoices():
        source = await uploads.library_copied_from(current)
        if source is None or source in seen:
            break
        seen.add(source)
        current = source
    return current


@router.get(
    "/{file_id}/choices",
    response_model=ChoicesView,
    summary="What the print dialog offers for this library file",
)
async def get_library_choices(
    file_id: FileIdPath,
    store: SettingsStoreDep,
    uploads: UploadsDep,
    rack: RackUsageDep,
    paths: PathsDep,
    budget: ReadBudgetDep,
    downloads: DownloadsDep,
    library: PrintLibraryDep,
    printers: PrintersDep,
    filament: FilamentDep,
    slicing: SlicingDep,
    dialog_reads: DialogReadsDep,
    printer_id: Annotated[int | None, Query()] = None,
    printer: PrinterQuery = None,
) -> ChoicesView:
    """As ``/print/outputs/{id}/choices``; ``model_choices`` is what this file last
    printed with (a per-print copy's are those of the file it copies, `choices_file`),
    so the dialog reopens on it. The file's filament slots are read from
    the file itself, the fetch its preview shares, and from Bambuddy only for a file
    ScadBuddy cannot read them from (#2550). On a printer a run reaches natively
    (``printer``, plan 2026-10-18 D2) nothing is read of Bambuddy, as an output's."""
    settings = store.load()
    remembered = store.library_choices(await choices_file(file_id, uploads, store))
    native = await library.serving_native()
    # The remembered printer opens a native route only: Bambuddy's choices fall back
    # from a remembered printer that is gone themselves (`choices_for`).
    opening, opening_id = remembered_printer(printer, printer_id, remembered)
    route = await opening_route(settings, printers, printer=opening, printer_id=opening_id)
    if route is not None:
        own = await native_library_source(
            file_id, native, store, uploads, paths, budget=budget, downloads=downloads
        )
        native_view = await native_choices(
            own,
            settings,
            route,
            remembered=remembered,
            profiles=slicing.profiles,
            registry=printers,
            inventory=filament.inventory,
            presets=filament.presets,
            rack=rack,
        )
        return await with_lan_printers(native_view, settings, printers)
    async with (
        offering_lan_printers(settings, printers),
        dialog_client(settings, dialog_reads) as client,
    ):
        files = served_reads(file_id, client, native)
        # Loaded alongside the printers and presets (#2504).
        source = LibrarySource.load(
            client,
            file_id,
            uploads=uploads,
            settings=settings,
            filaments=partial(
                library_filaments,
                client,
                paths.cache,
                budget=budget,
                downloads=downloads,
                files=files,
            ),
            files=files,
        )
        view = await choices_for(
            client,
            source,
            settings,
            remembered=remembered,
            printer_id=printer_id,
            cache=paths.cache,
            catalogue_key=catalogue_name_key(store.kek),
            refresh_claim=catalogue_refresh_claim(store.defaults.database_url),
            rack=rack,
            reads=filament.reads,
        )
    return await with_lan_printers(view, settings, printers)


@router.put(
    "/{file_id}/choices",
    response_model=ModelPrintChoices,
    summary="Remember this library file's choices",
)
async def put_library_choices(
    file_id: FileIdPath, body: ModelPrintChoices, store: SettingsStoreDep, uploads: UploadsDep
) -> ModelPrintChoices:
    """Replaces the entry of the file whose choices this file reads (`choices_file`)
    whole; an empty body forgets it. Needs no Bambuddy."""
    chosen = await choices_file(file_id, uploads, store)
    return await asyncio.to_thread(store.set_library_choices, chosen, body)


@router.get(
    "/{file_id}/filaments",
    response_model=FilamentOptions,
    summary="Spools that can print this library file",
)
async def get_library_filaments(
    file_id: FileIdPath,
    store: SettingsStoreDep,
    uploads: UploadsDep,
    paths: PathsDep,
    budget: ReadBudgetDep,
    downloads: DownloadsDep,
    library: PrintLibraryDep,
    printers: PrintersDep,
    filament: FilamentDep,
    printer_id: Annotated[int | None, Query()] = None,
    printer: PrinterQuery = None,
    plate_id: Annotated[int, Query(ge=1)] = 1,
    all_plates: Annotated[bool, Query()] = False,
    plate_ids: Annotated[
        list[Annotated[int, Field(ge=1)]] | None, Query(max_length=MAX_PLATES)
    ] = None,
) -> FilamentOptions:
    """As ``/print/outputs/{id}/filaments``: on a native run (``printer``, D2) the
    printer's trays with the SB spool in each (D1, #6262), and no Bambuddy call."""
    settings = store.load()
    native = await library.serving_native()
    route = await opening_route(settings, printers, printer=printer, printer_id=printer_id)
    if route is not None:
        source = await native_library_source(
            file_id, native, store, uploads, paths, budget=budget, downloads=downloads
        )
        return await native_filaments(
            source,
            route,
            filament.inventory,
            presets=filament.presets,
            plate_id=plate_id,
            all_plates=all_plates,
            plate_ids=plate_ids,
        )
    async with client_for(settings) as client:
        files = served_reads(file_id, client, native)
        return await filament_options_for_library(
            client,
            uploads,
            settings,
            file_id,
            printer_id=printer_id,
            plate_id=plate_id,
            all_plates=all_plates,
            plate_ids=plate_ids,
            filaments=partial(
                library_filaments,
                client,
                paths.cache,
                budget=budget,
                downloads=downloads,
                files=files,
            ),
            files=files,
            reads=filament.reads,
        )


@router.post(
    "/{file_id}/run",
    status_code=status.HTTP_202_ACCEPTED,
    response_model=PrintRun,
    responses={
        status.HTTP_200_OK: {
            "model": PrintRun,
            "description": "A repeat of a run in flight, or one that succeeded (or failed "
            "after it tried to queue) within the last ten minutes: that run, and no new print.",
        },
        **PRINT_RUN_PROBLEMS,
    },
    summary="Slice this library file with the dialog's choices and queue it, in the background",
)
async def post_library_run(
    file_id: FileIdPath,
    body: PrintRunRequest,
    response: Response,
    http: Request,
    runs: PrintRunsDep,
    activity: Annotated[ActivityComponent, component_dep(ACTIVITY)],
    store: SettingsStoreDep,
    paths: PathsDep,
    budget: ReadBudgetDep,
    downloads: DownloadsDep,
    library: PrintLibraryDep,
    fixes: FixesDep,
) -> PrintRun | JSONResponse:
    """As ``/print/outputs/{id}/run`` (202, then follow ``GET /print/runs/{id}``; a
    repeat of the same request is its run, #742; its ``accepted_fixes`` checked and
    applied as there, #284), on the file as it stands in Bambuddy.
    A sliced file is queued as it is, with no slice (#2671), and never refused: one
    sliced for another printer model or a nozzle the printer lacks queues with a
    warning that says so. A file deleted in Bambuddy is its 404, before the 202. The
    run's ``subject`` is ``library:<file id>``, and so is its ``output_id``, which older
    clients read. The file's filament slots go with the run, read from the file as
    ``/choices`` read them (#2550)."""
    return await start_library_run(
        file_id,
        body,
        runs=runs,
        activity=activity,
        store=store,
        paths=paths,
        budget=budget,
        downloads=downloads,
        response=response,
        http=http,
        native=await library.serving_native(),
        amend=fixes.for_library(file_id),
    )


async def start_library_run(
    file_id: int,
    body: PrintRunRequest,
    *,
    runs: PrintCommands,
    activity: ActivityComponent,
    store: SettingsStore,
    paths: DataPaths,
    budget: ReadBudget,
    downloads: DownloadCache | None,
    response: Response | None = None,
    http: Request | None = None,
    native: LibraryReads | None = None,
    amend: Amend | None = None,
) -> PrintRun | JSONResponse:
    """A library file's run, as ``POST /print/library/{file_id}/run`` starts it: the route
    and a batch's Queue all both start one here, so neither depends on the other's
    signature (#2718 review). ``response`` takes the route's status code; a caller with
    no response of its own reads the run's ``status`` instead. Only ``http`` asking for
    ``Prefer: respond-async`` can answer a 202 to follow (#2793); with none, as Queue all
    calls it, the answer is always the run. ``native`` is the native library that serves,
    if one does (#3827), and a file of the library that does not serve is its 404, before
    anything is accepted."""
    refuse_other_source(body.choices_for, library_choices_key(file_id))
    check_served(file_id, native)

    async def prepare(source: SourceSpec) -> SourceSpec:
        filaments = await _run_filaments(store, paths, budget, file_id, downloads, native)
        return source.model_copy(update={"filaments": filaments})

    return await accept_run(
        runs,
        response if response is not None else Response(),
        http=http,
        subject=PrintSubject.library(file_id),
        slug=library_slug(PrintSubject.library(file_id)),
        request=body,
        source=SourceSpec(kind="library", file_id=file_id),
        activity=activity,
        prepare=prepare,
        amend=amend,
    )


async def _run_filaments(
    store: SettingsStore,
    paths: DataPaths,
    budget: ReadBudget,
    file_id: int,
    downloads: DownloadCache | None,
    native: LibraryReads | None = None,
) -> LocalFilaments | None:
    """The slots a run of library file ``file_id`` reads (#2550): from the cache the
    dialog filled, or a download of the file that fills it. Only for a file Bambuddy
    states a hash for: one with none is never cached, so reading it here would download
    it a second time beside the run's own, and the run asks Bambuddy instead, as it
    does for a file this cannot read. Never refuses the run: the run's own reads say
    why a file cannot print."""
    try:
        # The native library reads its own files: no client (AC2).
        async with maybe_client(store.load(), native=native is not None) as client:
            files = served_reads(file_id, client, native)
            file = await files.library_file(file_id)
            if not file.file_hash:
                return None
            return await library_filaments(
                client, paths.cache, file, budget, downloads, files=files
            )
    except ApiError:
        return None


@router.get(
    "/{file_id}/progress",
    response_model=PrintProgress | None,
    summary="How the last print of this library file is going",
)
async def get_library_progress(
    file_id: FileIdPath,
    uploads: UploadsDep,
    links: PrintLinksDep,
    store: SettingsStoreDep,
    observer: PrintProgressDep,
    follows: FollowsDep,
    state: StateDep,
    registry: PrintersDep,
) -> PrintProgress | None:
    """As ``/print/outputs/{id}/progress`` (#1751): the file's newest run, its queue
    items read off Bambuddy until it is ``settled``. ``null`` when ScadBuddy never
    queued the file. A newest run that failed before it queued anything is that failure
    (``route: "run"``). Changes are published on ``print:library:<file id>``."""
    subject = PrintSubject.library(file_id)
    key = subject.run_subject
    latest = await newest_run(state, key)
    failed = failure_of(latest)
    progress: PrintProgress | None = None
    if failed is not None:
        # Nothing was queued, so nothing of Bambuddy's is read (AC2).
        progress = from_failed_run(failed, bambuddy_url=queue_url(store.load()))
    elif (
        progress := await lan_reads(registry, latest, state.print_runs.store.queue_place).read(key)
    ) is None and (sends := await links.last_run(subject)):
        # Only a print Bambuddy queued is read there; a LAN print's is its printer's
        # report, and a file never queued has none: neither builds a client (D3, AC2).
        async with client_for(store.load()) as client:
            progress = await library_progress(client, subject, links, uploads=uploads, sends=sends)
    observer.observe_subject(key, library_slug(subject), progress)
    # As an output's: a print someone is looking at that is still moving is followed.
    if progress is not None and not progress.settled:
        follows.ensure(key)
    return progress


@router.post(
    "/{file_id}/project",
    response_model=AttachResult,
    summary="File this library file's print under its project",
    responses=OPERATION_RESPONSES,
)
async def post_library_attach_project(
    file_id: FileIdPath,
    body: ProjectAttach,
    response: Response,
    ops: OperationsDep,
    idempotency_key: IdempotencyKey = None,
) -> AttachResult | JSONResponse:
    """As ``/print/outputs/{id}/project`` (#1751): the queue entries named, else those
    of the file's newest run, and whatever archives they have produced, filed under the
    project."""
    result = await run_operation(
        ops,
        response,
        kind=ops.kinds["attach_project"],
        subject=PrintSubject.library(file_id).run_subject,
        request={
            "library_file_id": file_id,
            "body": body.model_dump(mode="json", exclude_unset=True),
        },
        idempotency_key=idempotency_key,
    )
    return operation_answer(result, AttachResult)


@router.post(
    "/{file_id}/preview-slice",
    response_model=PreviewStarted,
    summary="Slice the dialog's choices in the background, without queueing",
    responses=OPERATION_RESPONSES,
)
async def post_library_preview_slice(
    file_id: FileIdPath,
    body: PrintRunRequest,
    response: Response,
    ops: OperationsDep,
    idempotency_key: IdempotencyKey = None,
    fresh: FreshQuery = False,
) -> PreviewStarted | JSONResponse:
    """As ``/print/outputs/{id}/preview-slice``, for a file in Bambuddy's library (#2169),
    ``fresh`` included (#4433), and the SB spool in each tray on a native route (#6262)."""
    refuse_other_source(body.choices_for, library_choices_key(file_id))
    result = await run_operation(
        ops,
        response,
        kind=ops.kinds["preview_slice"],
        subject=library_slug(PrintSubject.library(file_id)),
        request={
            "library_file_id": file_id,
            "request": body.model_dump(mode="json"),
            **({"fresh": True} if fresh else {}),
        },
        idempotency_key=idempotency_key,
    )
    return operation_answer(result, PreviewStarted)


@router.get(
    "/{file_id}/preview-slices/{job_id}",
    response_model=SlicePreview,
    summary="How a background slice stands, and what it came to",
)
async def get_library_preview_slice(
    file_id: FileIdPath,
    job_id: int,
    store: SettingsStoreDep,
    uploads: UploadsDep,
    slicing: SlicingDep,
    follows: PreviewFollowsDep,
    slicer: SlicerQuery = "bambuddy",
) -> SlicePreview:
    """As ``/print/outputs/{id}/preview-slices/{job}``, for a file in Bambuddy's library."""
    subject = PrintSubject.library(file_id).run_subject

    async def read() -> SlicePreview:
        if slicer == "native":
            return await read_native_preview(slicing, job_id, subject)
        async with client_for(store.load()) as client:
            return await read_preview(client, uploads, job_id, subject)

    return await follows.read(slicer, job_id, subject, read)


@router.get(
    "/{file_id}/preview-slices/{job_id}/toolpath",
    response_class=Response,
    responses={
        200: {
            "content": {"application/octet-stream": {}},
            "description": "The toolpath, as `scadbuddy.bambuddy.toolpath` encodes it",
        }
    },
    summary="The toolpath of a finished background slice",
)
async def get_library_preview_toolpath(
    file_id: FileIdPath,
    job_id: int,
    store: SettingsStoreDep,
    uploads: UploadsDep,
    slicing: SlicingDep,
    slicer: SlicerQuery = "bambuddy",
) -> Response:
    """As ``/print/outputs/{id}/preview-slices/{job}/toolpath``, for a library file's."""
    if slicer == "native":
        body = await read_native_toolpath(
            slicing, job_id, PrintSubject.library(file_id).run_subject
        )
        return Response(body, media_type="application/octet-stream", headers=TOOLPATH_HEADERS)
    async with client_for(store.load()) as client:
        body = await read_toolpath(
            client, uploads, job_id, PrintSubject.library(file_id).run_subject
        )
    return Response(body, media_type="application/octet-stream", headers=TOOLPATH_HEADERS)


@router.post(
    "/{file_id}/check",
    response_model=PrintCheck,
    summary="What the run would refuse for the dialog's choices, before Print",
)
async def post_library_check(
    file_id: FileIdPath,
    body: PrintRunRequest,
    store: SettingsStoreDep,
    uploads: UploadsDep,
    rack: RackUsageDep,
    paths: PathsDep,
    budget: ReadBudgetDep,
    downloads: DownloadsDep,
    library: PrintLibraryDep,
    printers: PrintersDep,
    slicing: SlicingDep,
    filament: FilamentDep,
    dialog_reads: DialogReadsDep,
    process_values: Annotated[bool, Query(description=PROCESS_VALUES_QUERY)] = False,
) -> PrintCheck:
    """As ``/print/outputs/{id}/check``, on the file as it stands in Bambuddy (#755, #760);
    its slots read from the file itself, as ``/choices`` reads them (#2550), and its
    presets from the dialog's kept catalogue (#4196). A native run's check (D2) builds
    no client (D3)."""
    refuse_other_source(body.choices_for, library_choices_key(file_id))
    settings = store.load()
    native = await library.serving_native()
    route = await dialog_route(
        settings,
        printers.store,
        printers.reports,
        printer=body.printer,
        printer_id=body.printer_id,
        asked=body.path,
    )
    # Naming no printer, the check judges nothing (`check_print`): the file is still
    # read, which the native library does with no client.
    bare = native is not None and names_no_printer(settings, body.printer, body.printer_id)
    # The printer and file reads `choices` made a moment before are used again (#4196).
    async with maybe_dialog_client(
        settings, dialog_reads, native=route is not None or bare
    ) as client:
        files = served_reads(file_id, client, native)
        return await check_for_library(
            client,
            uploads,
            settings,
            file_id,
            body,
            rack=rack,
            filaments=partial(
                library_filaments,
                client,
                paths.cache,
                budget=budget,
                downloads=downloads,
                files=files,
            ),
            files=files,
            native=native,
            printers=printers.store,
            reports=printers.reports,
            catalogue=None
            if client is None
            else kept_catalogue(
                client,
                paths.cache,
                store.kek,
                catalogue_refresh_claim(store.defaults.database_url),
            ),
            profiles=slicing.profiles,
            process_values=process_values,
            sb_trays=filament.inventory,
            sb_presets=filament.presets,
            sb_reads=filament.reads,
            unknown_trays=PoolUnknownTrays(filament.spools.pool),
        )
