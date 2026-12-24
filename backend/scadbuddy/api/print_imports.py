"""Import print (#4698): adopt a Bambuddy archive ScadBuddy did not start, and link it
to a model, or (#6394) to a native library file.

``GET /print-imports/{archive_id}/sources`` lists every place the print's 3MF can be
(`bambuddy/print_import.py`), with why one cannot be used, and suggests models and
native library files by the job's name. ``POST /print-imports/{archive_id}`` imports it
from the source the person chose, onto a model that exists, onto a new mesh model made
from that 3MF, or onto a file of ScadBuddy's own library that stands. The link is a
``print_links`` row with the subject ``model:<slug>`` or ``library:<file id>``
(`PrintLinkStore.record_import`), so every print route then takes the archive, as it
takes a print ScadBuddy started.

ScadBuddy links its own prints lazily, so both routes first run the link passes for the
one archive (`linking.link_archive`): a print ScadBuddy made is linked to its run then,
and is never offered or taken as an import. A run's link found later still owns the
print (`print_links._OWNER_ORDER` puts an import last).

The printer is reached only when the request asks: ``printer=true`` on the sources, or a
``printer`` source on the import. These are a person's own calls from the page; the
assistant's tools pin both to a person's approval (`agent/src/tools/pinnedOutward.ts`).

A print on a printer with no Bambuddy link has no archive (#4699 phase 4). Its routes are
under ``/print-imports/auto/lan``, and its link takes the same targets (#11567); its one
source is the file the print watcher kept.
"""

from __future__ import annotations

import asyncio
import hashlib
import io
import zipfile
from collections.abc import AsyncIterator
from contextlib import aclosing, asynccontextmanager
from typing import Annotated, Any, Self

from fastapi import APIRouter, Path, Query, Response, status
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field, model_validator

from scadbuddy.api.deps import CatalogueDep, PrintLinksDep, SettingsStoreDep, UploadsDep
from scadbuddy.api.mesh_models import (
    MAX_DESCRIPTION_CHARS,
    MAX_NAME_CHARS,
    create_from_read,
    key_sent_before,
    made_before,
    print_file_origin,
)
from scadbuddy.api.models import _slug_from_name, require_model_exists
from scadbuddy.api.operations import (
    KEY_REQUIRED_DETAIL,
    KEY_REQUIRED_PROBLEM,
    OPERATION_RESPONSES,
    IdempotencyKey,
)
from scadbuddy.api.prints import ArchiveIdPath
from scadbuddy.bambuddy.client import BambuddyClient, client_for
from scadbuddy.bambuddy.linking import link_archive
from scadbuddy.bambuddy.models import ArchiveDetail
from scadbuddy.bambuddy.print_import import (
    SLICED_SUFFIX,
    FoundSource,
    ModelSuggestion,
    SourceChoice,
    SourceFile,
    archive_detail,
    chosen,
    find_sources,
    forget_copy,
    keep_printer_file,
    read_source,
    suggested_files,
    suggested_slugs,
)
from scadbuddy.bambuddy.print_links import (
    IMPORT_LOCK_WAIT_S,
    NOT_STANDING,
    PER_PRINT_COPY,
    ImportBusyError,
    ImportTargetGoneError,
    LinkedPrint,
    PrintImport,
    PrintLinkStore,
)
from scadbuddy.bambuddy.print_source import MAX_DOWNLOAD_BYTES
from scadbuddy.bambuddy.subject import PrintSubject
from scadbuddy.core.problems import ApiError
from scadbuddy.library.catalogue import Catalogue
from scadbuddy.library.slugs import MAX_MODEL_ID_LENGTH, MODEL_ID_PATTERN
from scadbuddy.operations.component import OperationsDep
from scadbuddy.operations.store import Operation
from scadbuddy.print_library.component import PrintLibrary, PrintLibraryDep
from scadbuddy.print_library.ids import NATIVE_ID_BASE, is_native_id
from scadbuddy.print_library.store import NativeFile
from scadbuddy.print_watch.component import AutoImportsDep
from scadbuddy.print_watch.lan import INBOX_FOLDER
from scadbuddy.print_watch.lan_store import (
    FILE_GONE,
    MODEL_GONE,
    LanImportLinkedError,
    LanPrintRecord,
)
from scadbuddy.print_watch.store import (
    AutoImport,
    AutoImportLinkedError,
    AutoImportState,
    AutoImportStore,
)

router = APIRouter(prefix="/print-imports", tags=["prints"])

#: The 404 of an import onto a library file that is gone (#7335): its `replacement` is the
#: live file with the same bytes, or null.
LIBRARY_FILE_GONE_PROBLEM = "https://scadbuddy.dev/problems/print-imports/library-file-gone"


class PrintOwner(BaseModel):
    """What a linked archive is a print of already."""

    subject: str
    slug: str | None = None
    output_id: str | None = None
    library_file_id: int | None = None


class LibraryFileSuggestion(BaseModel):
    """A native library file the job's name suggests (#6394)."""

    id: int
    filename: str
    folder_id: int | None


class PrintSources(BaseModel):
    archive_id: int
    #: The job's name in Bambuddy, and its file's.
    print_name: str | None
    filename: str | None
    #: Bambuddy's status: a print still ``printing`` can be imported too.
    status: str | None
    printer_id: int | None
    #: What the archive is a print of already, when a link names it; an import then
    #: answers only for the same model or library file.
    linked: PrintOwner | None
    #: What its import read, when it was imported.
    imported: PrintImport | None
    sources: list[FoundSource]
    #: Models the job's name suggests; only a suggestion.
    suggested_models: list[ModelSuggestion]
    #: Files of ScadBuddy's own library the job's name suggests (#6394); only a
    #: suggestion, and empty when that library does not serve.
    suggested_library_files: list[LibraryFileSuggestion]


class NewModel(BaseModel):
    name: str = Field(min_length=1, max_length=MAX_NAME_CHARS)
    description: str = Field(default="", max_length=MAX_DESCRIPTION_CHARS)


class ImportTarget(BaseModel):
    #: What the print is imported onto, exactly one of: ``slug``, a model that exists;
    #: ``new_model``, a mesh model made from the source's 3MF; or ``library_file_id``
    #: (#6394), a file of ScadBuddy's own library that stands.
    slug: str | None = Field(default=None, pattern=MODEL_ID_PATTERN, max_length=MAX_MODEL_ID_LENGTH)
    new_model: NewModel | None = None
    library_file_id: int | None = Field(
        default=None,
        ge=NATIVE_ID_BASE,
        description="A file of ScadBuddy's own library (native ids start at 1000000000)",
    )

    @model_validator(mode="after")
    def _one_target(self) -> Self:
        named = [self.slug, self.new_model, self.library_file_id]
        if sum(target is not None for target in named) != 1:
            raise ValueError("name exactly one of slug, new_model and library_file_id")
        return self


class ImportRequest(ImportTarget):
    source: SourceChoice


class ImportedPrint(BaseModel):
    archive_id: int
    #: What the print is linked to: ``model:<slug>`` or ``library:<file id>`` (#6394).
    subject: str
    #: The model it is linked to; None for a library file.
    slug: str | None
    #: The library file it is linked to (#6394); None for a model. ``imported`` says
    #: where its 3MF was read from.
    library_file_id: int | None
    #: The print's record: ``GET /prints/{archive_id}``.
    print_url: str
    #: Whether the import made the model (``new_model``); a repeat answers the same.
    created_model: bool
    #: Whether this request made the import (201), not a repeat answering it (200).
    made_now: bool
    imported: PrintImport


def _owner(link: LinkedPrint) -> PrintOwner:
    return PrintOwner(
        subject=link.subject,
        slug=link.slug,
        output_id=link.output_id,
        library_file_id=link.library_file_id,
    )


async def _file_suggestions(library: PrintLibrary, job: str | None) -> list[LibraryFileSuggestion]:
    """The native library's files the name of a job suggests (#6394), by the same match as
    the models (`suggested_slugs`, on each file's name without its extensions)."""
    native = await library.serving_native()
    if native is None:
        return []
    rows = await asyncio.to_thread(native.rows.files, None, every_folder=True)
    folders = await asyncio.to_thread(native.rows.folders)
    # The print watcher names the files it keeps for their jobs, so its copy of this very
    # print would come before the file the print is of (#11567).
    kept = {f.id for f in folders if f.parent_id is None and f.name == INBOX_FOLDER}
    while inside := {f.id for f in folders if f.parent_id in kept and f.id not in kept}:
        kept |= inside
    # A run's per-print copies and slices are ScadBuddy's working files, never offered.
    files = {row.id: row for row in rows if row.print_subject is None and row.folder_id not in kept}
    found = suggested_files([(row.id, row.name) for row in files.values()], job)
    return [
        LibraryFileSuggestion(id=i, filename=files[i].name, folder_id=files[i].folder_id)
        for i in found
    ]


def _suggestions(catalogue: Catalogue, job: str | None) -> list[ModelSuggestion]:
    slugs = suggested_slugs(catalogue.slugs(), job)
    if not slugs:
        return []
    records = {model.slug: model for model in catalogue.list_summaries(slugs)}
    return [
        ModelSuggestion(slug=slug, name=records[slug].name) for slug in slugs if slug in records
    ]


@router.get(
    "/{archive_id}/sources",
    response_model=PrintSources,
    summary="Where an archive's 3MF can be, to import the print",
    description=(
        "Every place the print's 3MF can be (#4698): the archive's sliced file, the "
        "archive's slicer project, Bambuddy library files with its name (each says "
        "whether its hash is the printed file's), and the printer's storage. A place "
        "that cannot be used says why (`reason`) and never hides the others; when only "
        "one can be used it is `preselected`. The printer is read only with "
        "`printer=true`, over FTP, and the key needs Control Printer. 404 when Bambuddy "
        "has no such archive."
    ),
)
async def get_sources(
    archive_id: ArchiveIdPath,
    links: PrintLinksDep,
    uploads: UploadsDep,
    store: SettingsStoreDep,
    catalogue: CatalogueDep,
    library: PrintLibraryDep,
    printer: Annotated[
        bool, Query(description="Also read the printer's storage (it reaches the printer)")
    ] = False,
) -> PrintSources:
    async with client_for(store.load()) as client:
        archive = await archive_detail(client, archive_id)
        await link_archive(client, uploads, links, archive)
        linked = await links.linked(archive_id)
        sources = await find_sources(client, archive, printer=printer)
    job = archive.print_name or archive.filename
    return PrintSources(
        archive_id=archive_id,
        print_name=archive.print_name,
        filename=archive.filename,
        status=archive.status,
        printer_id=archive.printer_id,
        linked=_owner(linked) if linked is not None else None,
        # A run's link found after an import owns the print; the import is then no answer.
        imported=(
            await links.import_of(archive_id)
            if linked is not None and linked.matched_by == "import"
            else None
        ),
        sources=sources,
        suggested_models=await asyncio.to_thread(_suggestions, catalogue, job),
        suggested_library_files=await _file_suggestions(library, job),
    )


async def _answer(
    links: PrintLinksDep,
    response: Response,
    target: PrintSubject,
    archive_id: int,
    *,
    new: bool,
) -> ImportedPrint:
    """201 for the import this request made, 200 for one made before; either way
    ``created_model`` is what the import recorded, so a repeat answers the same."""
    record = await links.import_of(archive_id)
    assert record is not None  # Written with the link it answers for.
    response.status_code = status.HTTP_201_CREATED if new else status.HTTP_200_OK
    return ImportedPrint(
        archive_id=archive_id,
        subject=target.key,
        slug=target.slug,
        library_file_id=target.file_id,
        print_url=f"/api/v1/prints/{archive_id}",
        created_model=record.created_model,
        made_now=new,
        imported=record,
    )


def _refused(archive_id: int, owner: LinkedPrint, *, made: str | None = None) -> ApiError:
    of = (
        f"model {owner.slug!r}"
        if owner.slug is not None
        else f"output {owner.output_id}"
        if owner.output_id is not None
        else f"library file {owner.library_file_id}"
    )
    return ApiError(
        status.HTTP_409_CONFLICT,
        f"archive {archive_id} is a print of {of} already"
        + (
            f"; the model {made!r} was made from its 3MF and stays, linked to no print"
            if made is not None
            else ""
        ),
        owner=_owner(owner).model_dump(),
    )


async def _imported_onto(links: PrintLinkStore, owner: LinkedPrint, target: PrintSubject) -> bool:
    """Whether ``owner``, the archive's link, is an import onto ``target`` already: the
    same import again answers what it made (#6394: onto a library file too, whose own
    send may have taken the import's link over since)."""
    if owner.subject != target.key:
        return False
    record = await links.import_of(owner.archive_id)
    return record is not None and record.subject == target.key


async def _require_native_file(library: PrintLibrary, file_id: int) -> LibraryFileSuggestion:
    """The file; the 404 unless ``file_id`` is a file of ScadBuddy's own library that
    stands (#6394): a trashed file, or any file while that library does not serve, is
    not one. A run's per-print copy (``print_subject``) is a 422: the sweep trashes it,
    and its purge would forget the import with the print's attachments (#6394 review).
    `import_in` checks both again in the import's transaction."""
    native = await library.serving_native()
    found = (
        await asyncio.to_thread(native.rows.file, file_id)
        if native is not None and is_native_id(file_id)
        else None
    )
    if found is None:
        error = ImportTargetGoneError(file_id, NOT_STANDING)
        raise _target_refused(error, await _replacement(library, file_id))
    if found.print_subject is not None:
        raise _target_refused(ImportTargetGoneError(file_id, PER_PRINT_COPY))
    return LibraryFileSuggestion(id=found.id, filename=found.name, folder_id=found.folder_id)


async def _replacement(library: PrintLibrary, file_id: int) -> LibraryFileSuggestion | None:
    """The live file a trashed one's bytes were added again as (#7335), the same name
    first, then the newest; never a run's per-print copy. None for a file purged or never
    here, whose bytes nothing tells."""
    native = await library.serving_native()
    if native is None or not is_native_id(file_id):
        return None
    gone = await asyncio.to_thread(native.rows.file, file_id, trashed=True)
    if gone is None:
        return None
    live = [
        row
        for row in await asyncio.to_thread(native.rows.files_by_sha256, [gone.sha256])
        if row.print_subject is None
    ]
    if not live:
        return None
    best = max(live, key=lambda row: (row.name == gone.name, row.id))
    return LibraryFileSuggestion(id=best.id, filename=best.name, folder_id=best.folder_id)


def _target_refused(
    error: ImportTargetGoneError, replacement: LibraryFileSuggestion | None = None
) -> ApiError:
    """A library target `require_import_target` refused: 422 for a per-print copy, which
    stands but is never a target, 404 for a file that does not stand, with the live file
    that took its place (#7335), if one did."""
    if error.reason == PER_PRINT_COPY:
        return ApiError(status.HTTP_422_UNPROCESSABLE_CONTENT, str(error), file_id=error.file_id)
    return ApiError(
        status.HTTP_404_NOT_FOUND,
        str(error),
        type_=LIBRARY_FILE_GONE_PROBLEM,
        file_id=error.file_id,
        replacement=replacement.model_dump() if replacement is not None else None,
    )


@asynccontextmanager
async def _one_import(links: PrintLinkStore, archive_id: int) -> AsyncIterator[None]:
    """`PrintLinkStore.import_lock`, its wait past `IMPORT_LOCK_WAIT_S` a 409 to send
    again."""
    try:
        async with links.import_lock(archive_id):
            yield
    except ImportBusyError:
        raise ApiError(
            status.HTTP_409_CONFLICT,
            f"another import of archive {archive_id} is still running: send the same"
            " request again shortly",
            headers={"Retry-After": str(int(IMPORT_LOCK_WAIT_S))},
        ) from None


@router.get(
    "/library-files/{file_id}",
    response_model=LibraryFileSuggestion,
    summary="Whether a library file may still be an import's target",
    description=(
        "The file of ScadBuddy's own library if an import may target it (#7335): the import's "
        "own refusals otherwise, so a dialog can notice a deleted or replaced file before the "
        "import. A file that does not stand, or any file while that library does not serve, "
        "is a 404 `library-file-gone` whose `replacement` is the live file with the same "
        "bytes, or null. A run's per-print copy is a 422."
    ),
)
async def get_library_target(file_id: int, library: PrintLibraryDep) -> LibraryFileSuggestion:
    return await _require_native_file(library, file_id)


@router.get(
    "/auto",
    response_model=list[AutoImport],
    summary="The prints the print watcher imported",
    description=(
        "What the print watcher (#4699) took, newest archive first: each print it linked "
        "to a model (`linked`, with `matched_by`: an earlier import of the same file, or "
        "the job's name), and each it put in the inbox, Unsorted imports (`inbox`, with "
        "`reason` and the models the job's name suggests). An inbox print that a link "
        "names since (a person imported it, or ScadBuddy found it was its own print) is "
        "left out. A linked print whose model was deleted since is in the inbox, with "
        "that as its `reason`. A print dismissed from the inbox is `dismissed` (`POST "
        "/print-imports/auto/{archive_id}/dismiss`). Page with `before`, the last "
        "`archive_id` read."
    ),
)
async def list_auto_imports(
    store: AutoImportsDep,
    state: Annotated[AutoImportState | None, Query(description="Only this state")] = None,
    limit: Annotated[int, Query(ge=1, le=200)] = 50,
    before: Annotated[int | None, Query(ge=1)] = None,
) -> list[AutoImport]:
    return await store.page(state=state, limit=limit, before=before)


@router.post(
    "/auto/{archive_id}/dismiss",
    response_model=AutoImport,
    summary="Dismiss a print from Unsorted imports",
    description=(
        "Takes an inbox print (#4699) out of Unsorted imports: its row becomes "
        "`dismissed`, and the print watcher never takes the archive again. It reaches no "
        "printer and no Bambuddy, and the print can still be linked with Import print "
        "(`POST /print-imports/{archive_id}`). A print dismissed before gives the same "
        "answer. 404 when the watcher never took the archive; 409 when a link names the "
        "archive (the print is a model's, an output's or a library file's, not in the "
        "inbox)."
    ),
)
async def dismiss_auto_import(archive_id: ArchiveIdPath, store: AutoImportsDep) -> AutoImport:
    try:
        row = await store.dismiss(archive_id)
    except AutoImportLinkedError as error:
        raise ApiError(status.HTTP_409_CONFLICT, str(error), subject=error.subject) from None
    if row is None:
        raise ApiError(
            status.HTTP_404_NOT_FOUND, f"the print watcher has no print for archive {archive_id}"
        )
    return row


LanImportIdPath = Annotated[int, Path(ge=1, description="The LAN print record's id")]


class LanPrintSources(BaseModel):
    """What a LAN-only printer's print can be linked to (#11567): what `PrintSources` says
    of an archive's."""

    #: The print, as `GET /print-imports/auto/lan` lists it.
    record: LanPrintRecord
    #: Its one source: the library file the watcher kept, or why it kept none.
    sources: list[FoundSource]
    #: Why no new model can be made from the kept file; None when one can.
    new_model_refusal: str | None
    #: Models the job's name suggests; only a suggestion.
    suggested_models: list[ModelSuggestion]
    #: Files of ScadBuddy's own library the job's name suggests, without the watcher's own
    #: copies; only a suggestion, and empty when that library does not serve.
    suggested_library_files: list[LibraryFileSuggestion]


@router.get(
    "/auto/lan",
    response_model=list[LanPrintRecord],
    summary="The prints the print watcher recorded on LAN-only printers",
    description=(
        "What the print watcher (#4699) recorded on printers with no Bambuddy link, "
        "newest record first. Such a print has no Bambuddy archive, so each record has an "
        "`id` of its own, apart from the archive ids of `GET /print-imports/auto`. Each "
        "names its printer (`printer_id`, `printer_name`) and job (`subtask_name`): "
        "linked to a model (`linked`, with `matched_by`: an earlier import of the same "
        "file, the job's name, or `import`, a person's or the assistant's link), in the "
        "inbox, Unsorted imports (`inbox`, with `reason` and the models the job's name "
        "suggests), or `dismissed`. A person's link can also be to a file of ScadBuddy's "
        "own library, `linked_library_file_id` (`library_file_id` is the printer's file "
        "the watcher kept). A linked record whose model or library file was deleted since "
        "is in the inbox, with that as its `reason`. `slug` keeps only the records linked "
        "to that model, `linked_library_file_id` those linked to that file. Page with "
        "`before`, the last `id` read."
    ),
)
async def list_lan_auto_imports(
    store: AutoImportsDep,
    catalogue: CatalogueDep,
    state: Annotated[AutoImportState | None, Query(description="Only this state")] = None,
    slug: Annotated[
        str | None,
        Query(
            pattern=MODEL_ID_PATTERN,
            max_length=MAX_MODEL_ID_LENGTH,
            description="Only the records linked to this model",
        ),
    ] = None,
    linked_library_file_id: Annotated[
        int | None,
        Query(ge=NATIVE_ID_BASE, description="Only the records linked to this library file"),
    ] = None,
    limit: Annotated[int, Query(ge=1, le=200)] = 50,
    before: Annotated[int | None, Query(ge=1)] = None,
) -> list[LanPrintRecord]:
    slugs = await asyncio.to_thread(catalogue.slugs)
    return await store.lan.page(
        state=state,
        limit=limit,
        before=before,
        slugs=slugs,
        slug=slug,
        file_id=linked_library_file_id,
    )


def _no_lan_print(record_id: int) -> ApiError:
    return ApiError(status.HTTP_404_NOT_FOUND, f"the print watcher has no LAN print {record_id}")


def _lan_linked(error: LanImportLinkedError, *, made: str | None = None) -> ApiError:
    return ApiError(
        status.HTTP_409_CONFLICT,
        str(error)
        + (
            f"; the model {made!r} was made from its 3MF and stays, linked to no print"
            if made is not None
            else ""
        ),
        slug=error.subject.slug,
        library_file_id=error.subject.file_id,
    )


#: Why a print has no source when its record no longer says.
NO_KEPT_FILE = "the print watcher kept no file for this print"


def _kept_source(record: LanPrintRecord) -> FoundSource:
    if record.source is None:
        # A record whose target went says that as its reason, which is not why the watcher
        # kept no file; a dismissed one may give none.
        why = None if record.reason in (MODEL_GONE, FILE_GONE) else record.reason
        return FoundSource(kind="printer", available=False, reason=why or NO_KEPT_FILE)
    return FoundSource(
        kind="library",
        name=record.filename,
        size=record.size,
        available=True,
        sliced=(record.filename or "").lower().endswith(SLICED_SUFFIX),
        sha256=record.sha256,
        library_file_id=record.library_file_id,
        path=record.printer_path,
        preselected=True,
    )


async def _kept_file(library: PrintLibrary, record: LanPrintRecord) -> NativeFile | None:
    """The file the watcher kept, while it stands in ScadBuddy's own library."""
    native = await library.serving_native()
    if native is None or record.library_file_id is None:
        return None
    return await asyncio.to_thread(native.rows.file, record.library_file_id)


async def _new_model_refusal(library: PrintLibrary, record: LanPrintRecord) -> ApiError | None:
    """Why no mesh model can be made from a record's kept file; None when one can."""
    source = _kept_source(record)
    if not source.available:
        return ApiError(
            status.HTTP_409_CONFLICT,
            "a new model is made from the print's 3MF, and the print watcher kept none: link"
            " the print to a model that exists or to a library file",
        )
    if source.sliced:
        return ApiError(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            f"{source.name} is a sliced file, which has no meshes to open as a model: link"
            " the print to a model that exists or to a library file",
        )
    if await _kept_file(library, record) is None:
        return _kept_file_gone(source.name)
    return None


def _kept_file_gone(name: str | None) -> ApiError:
    return ApiError(
        status.HTTP_409_CONFLICT,
        f"{name}, the file the print watcher kept, was deleted from ScadBuddy's library:"
        " link the print to a model that exists or to a library file",
    )


@router.get(
    "/auto/lan/{record_id}/sources",
    response_model=LanPrintSources,
    summary="What a LAN-only printer's print can be linked to",
    description=(
        "What `GET /print-imports/{archive_id}/sources` says of an archive's print, for a "
        "LAN-only printer's (#11567). Its one source is the printer file the watcher kept "
        "in ScadBuddy's own library, or why it kept none (`reason`); the models and library "
        "files the job's name suggests come with it. `new_model_refusal` says why no new "
        "model can be made from the kept file, when none can: a sliced file has no meshes, "
        "or no file was kept. "
        "It reaches no printer and no Bambuddy. 404 when there is no such record."
    ),
)
async def get_lan_sources(
    record_id: LanImportIdPath,
    store: AutoImportsDep,
    catalogue: CatalogueDep,
    library: PrintLibraryDep,
) -> LanPrintSources:
    record = await store.lan.one(record_id, catalogue.exists)
    if record is None:
        raise _no_lan_print(record_id)
    refusal = await _new_model_refusal(library, record)
    return LanPrintSources(
        record=record,
        sources=[_kept_source(record)],
        new_model_refusal=refusal.detail if refusal is not None else None,
        suggested_models=await asyncio.to_thread(_suggestions, catalogue, record.subtask_name),
        suggested_library_files=await _file_suggestions(library, record.subtask_name),
    )


@router.post(
    "/auto/lan/{record_id}/dismiss",
    response_model=LanPrintRecord,
    summary="Dismiss a LAN-only printer's print from Unsorted imports",
    description=(
        "Takes a LAN-only printer's inbox print (#4699) out of Unsorted imports: its "
        "record becomes `dismissed`. It reaches no printer, and the print can still be "
        "linked (`POST /print-imports/auto/lan/{record_id}/link`). A print dismissed "
        "before gives the same answer. 404 when there is no such record; 409 when the "
        "record is linked to a model or a library file that is there."
    ),
)
async def dismiss_lan_auto_import(
    record_id: LanImportIdPath, store: AutoImportsDep, catalogue: CatalogueDep
) -> LanPrintRecord:
    try:
        row = await store.lan.dismiss(record_id, catalogue.exists)
    except LanImportLinkedError as error:
        raise _lan_linked(error) from None
    if row is None:
        raise _no_lan_print(record_id)
    return row


async def _lan_new_model(
    record_id: int,
    new_model: NewModel,
    response: Response,
    store: AutoImportStore,
    catalogue: Catalogue,
    ops: OperationsDep,
    library: PrintLibrary,
    idempotency_key: str,
) -> str | JSONResponse:
    """Make the mesh model of a LAN-only printer's print from its kept file, as an archive's
    import does; its slug, or the 202 while it is still being made."""
    record = await store.lan.one(record_id, catalogue.exists)
    if record is None:
        raise _no_lan_print(record_id)
    origin = {"lan_import_id": record_id}
    # A resend after a lost answer links the model its first send made, while it exists.
    first = await made_before(
        ops,
        response,
        idempotency_key,
        name=new_model.name,
        description=new_model.description,
        origin=origin,
    )
    if first is not None and catalogue.exists(first.slug):
        return first.slug
    # Refused before a model is made; `LanImportStore.link` checks again.
    if record.slug is not None:
        raise _lan_linked(LanImportLinkedError(record_id, PrintSubject.model(record.slug)))
    if record.linked_library_file_id is not None:
        owner = PrintSubject.library(record.linked_library_file_id)
        raise _lan_linked(LanImportLinkedError(record_id, owner))
    refusal = await _new_model_refusal(library, record)
    if refusal is not None:
        raise refusal
    native = await library.serving_native()
    assert native is not None and record.library_file_id is not None  # `_new_model_refusal`
    name = record.filename or f"lan-print-{record_id}.3mf"
    data = bytearray()
    try:
        async with aclosing(native.download_library_file(record.library_file_id)) as chunks:
            async for chunk in chunks:
                data += chunk
                if len(data) > MAX_DOWNLOAD_BYTES:
                    raise ApiError(
                        status.HTTP_413_CONTENT_TOO_LARGE,
                        f"the file is larger than {MAX_DOWNLOAD_BYTES} bytes",
                    )
    except ApiError as error:
        if error.status != status.HTTP_404_NOT_FOUND:
            raise
        # Trashed since `_new_model_refusal` looked.
        raise _kept_file_gone(name) from None
    if not zipfile.is_zipfile(io.BytesIO(data)):
        raise ApiError(status.HTTP_422_UNPROCESSABLE_CONTENT, f"{name} is not a 3MF")
    read = SourceFile(name=name, data=bytes(data), sha256=hashlib.sha256(data).hexdigest())
    return await _new_model(ops, response, catalogue, idempotency_key, new_model, read, origin)


@router.post(
    "/auto/lan/{record_id}/link",
    response_model=LanPrintRecord,
    responses={**OPERATION_RESPONSES},
    summary="Link a LAN-only printer's print to a model or a library file",
    description=(
        "Links a LAN-only printer's print (#4699) to exactly one target, as Import print "
        "links an archive (#11567): `slug`, a model that exists; `new_model`, a mesh model "
        "made from the kept 3MF (422 for a sliced file, which has no meshes; it needs an "
        "`Idempotency-Key`, 428 without one, and answers 202 while the model is still being "
        "made: send the same request again); or `library_file_id`, a file of ScadBuddy's "
        "own library that stands (404 `library-file-gone` for a trashed or missing file, "
        "naming the live file with the same bytes; 422 for a run's per-print copy). Its "
        "record becomes `linked`, with `matched_by` `import`. Such a print has no Bambuddy "
        "archive: its one source is the printer file the watcher kept in ScadBuddy's own "
        "library, so there is no `source` to choose, and no printer is reached. An inbox or "
        "a dismissed print can be linked, and so can one the watcher kept no 3MF for "
        "(#11637), to a model that exists or a library file; one linked to the same target "
        "already gives the same answer. 404 when there is no such record or no such model; "
        "409 for a `new_model` when the watcher kept no 3MF to make it from, or when the "
        "print is linked to another target that is there."
    ),
)
async def link_lan_auto_import(
    record_id: LanImportIdPath,
    body: ImportTarget,
    response: Response,
    store: AutoImportsDep,
    catalogue: CatalogueDep,
    ops: OperationsDep,
    library: PrintLibraryDep,
    idempotency_key: IdempotencyKey = None,
) -> LanPrintRecord | JSONResponse:
    made: str | None = None
    if body.slug is not None:
        await asyncio.to_thread(require_model_exists, catalogue, body.slug)
        target = PrintSubject.model(body.slug)
    elif body.library_file_id is not None:
        await _require_native_file(library, body.library_file_id)
        target = PrintSubject.library(body.library_file_id)
    else:
        assert body.new_model is not None
        if idempotency_key is None:
            raise ApiError(
                status.HTTP_428_PRECONDITION_REQUIRED,
                KEY_REQUIRED_DETAIL,
                type_=KEY_REQUIRED_PROBLEM,
            )
        new = await _lan_new_model(
            record_id, body.new_model, response, store, catalogue, ops, library, idempotency_key
        )
        if isinstance(new, JSONResponse):
            return new
        made = new
        target = PrintSubject.model(made)
    try:
        row = await store.lan.link(record_id, target, catalogue.exists)
    except LanImportLinkedError as error:
        raise _lan_linked(error, made=made) from None
    except ImportTargetGoneError as error:
        # A per-print copy stands: it has no replacement to look for.
        replacement = (
            None if error.reason == PER_PRINT_COPY else await _replacement(library, error.file_id)
        )
        raise _target_refused(error, replacement) from None
    if row is None:
        raise _no_lan_print(record_id)
    # Making the model may have answered 201; the link itself is a 200.
    response.status_code = status.HTTP_200_OK
    return row


@router.post(
    "/{archive_id}",
    response_model=ImportedPrint,
    status_code=status.HTTP_201_CREATED,
    responses={
        200: {"model": ImportedPrint, "description": "Imported onto this model already"},
        **OPERATION_RESPONSES,
    },
    summary="Import a print ScadBuddy did not start, onto a model or a library file",
    description=(
        "Links the archive to exactly one target (#4698): `slug`, a model that exists; "
        "`new_model`, a mesh model made from the source's 3MF (a sliced file has no "
        "meshes, so that is a 422; it needs an `Idempotency-Key`, 428 without one, and "
        "answers 202 while the model is still being made: send the same request again; once "
        "that model is made, the resend links it without reading the source again, except "
        "a printer file, which is read to keep it); "
        "or `library_file_id` (#6394), a file of ScadBuddy's own library that stands "
        "(404 for a trashed or missing file, or while that library does not serve; a "
        "file purged from the trash forgets its imports; a restore keeps them). "
        "`source` must be one `GET …/sources` lists as available (422 when it is not "
        "listed, 409 when it cannot be used now, or while another import of the archive "
        "runs past 30 s: send it again). For the archive's and the library's "
        "files ScadBuddy records which file and its hash, and copies nothing; a printer "
        "file is read over FTP and kept as a Bambuddy library file in the inbox folder "
        "(one there with its name and SHA-256 already is used again), "
        "as the printer overwrites its cache. The same archive onto the same target again "
        "is 200 with the import made then; onto another target, or an archive "
        "ScadBuddy printed, is 409, naming the owner. A print still printing can be "
        "imported: its status comes from Bambuddy on each read."
    ),
)
async def import_print(
    archive_id: ArchiveIdPath,
    body: ImportRequest,
    response: Response,
    links: PrintLinksDep,
    uploads: UploadsDep,
    store: SettingsStoreDep,
    catalogue: CatalogueDep,
    ops: OperationsDep,
    auto_imports: AutoImportsDep,
    library: PrintLibraryDep,
    idempotency_key: IdempotencyKey = None,
) -> ImportedPrint | JSONResponse:
    if body.new_model is not None and idempotency_key is None:
        raise ApiError(
            status.HTTP_428_PRECONDITION_REQUIRED, KEY_REQUIRED_DETAIL, type_=KEY_REQUIRED_PROBLEM
        )
    if body.slug is not None:
        target = PrintSubject.model(body.slug)
    elif body.library_file_id is not None:
        target = PrintSubject.library(body.library_file_id)
    else:
        assert body.new_model is not None
        target = PrintSubject.model(_slug_from_name(body.new_model.name))
    settings = store.load()
    # One import of an archive at a time, from the owner check to the record: two at once
    # never both make a model or keep a printer file (#4698 review).
    async with _one_import(links, archive_id), client_for(settings) as client:
        archive = await archive_detail(client, archive_id)
        # A print ScadBuddy made is linked to its run here, if no read linked it yet.
        await link_archive(client, uploads, links, archive)
        owner = await links.linked(archive_id)
        if owner is not None:
            # Nothing is read again: the same import answers what it made.
            if await _imported_onto(links, owner, target):
                return await _answer(links, response, target, archive_id, new=False)
            raise _refused(archive_id, owner)
        if body.slug is not None:
            require_model_exists(catalogue, body.slug)
        if body.library_file_id is not None:
            await _require_native_file(library, body.library_file_id)
        sources = await find_sources(client, archive, printer=body.source.kind == "printer")
        source = chosen(sources, body.source)
        if body.new_model is not None and source.sliced:
            raise ApiError(
                status.HTTP_422_UNPROCESSABLE_CONTENT,
                f"{source.name} is a sliced file, which has no meshes to open as a model:"
                " choose the archive's slicer project or a library 3MF, or link the print"
                " to a model that exists",
            )
        if source.kind == "printer" and settings.library_folder_id is None:
            raise ApiError(
                status.HTTP_409_CONFLICT,
                "a printer file is kept in Bambuddy's library inbox folder:"
                " choose that folder in Settings first",
            )
        made: str | None = None
        origin = print_file_origin(archive_id, body.source)
        if body.new_model is not None and source.kind != "printer":
            assert idempotency_key is not None
            # #6969: a resend after a lost answer links the model its first send made,
            # while it exists, and reads the source no more. A printer file is read again
            # all the same, to keep it, so other bytes there are named (`_source_changed`).
            first = await made_before(
                ops,
                response,
                idempotency_key,
                name=body.new_model.name,
                description=body.new_model.description,
                origin=origin,
            )
            if first is not None and catalogue.exists(first.slug):
                made = first.slug
        read: SourceFile | None = None
        if (body.new_model is not None and made is None) or source.kind == "printer":
            read = await read_source(client, archive, source)
        created = False
        if body.new_model is not None:
            if made is None:
                assert read is not None
                new = await _new_model(
                    ops,
                    response,
                    catalogue,
                    idempotency_key,
                    body.new_model,
                    read,
                    origin,
                )
                if isinstance(new, JSONResponse):
                    return new
                made = new
            target, created = PrintSubject.model(made), True
        library_file_id = source.library_file_id
        kept: int | None = None
        if source.kind == "printer":
            assert read is not None and settings.library_folder_id is not None
            library_file_id, uploaded = await keep_printer_file(
                client, read, settings.library_folder_id
            )
            kept = library_file_id if uploaded else None
        record = PrintImport(
            archive_id=archive_id,
            subject=target.key,
            slug=target.slug,
            source=source.kind,
            library_file_id=library_file_id,
            printer_id=archive.printer_id if source.kind == "printer" else None,
            printer_path=source.path,
            filename=read.name if read is not None else source.name or f"print-{archive_id}.3mf",
            size=len(read.data) if read is not None else source.size,
            sha256=read.sha256 if read is not None else source.sha256,
            content_hash=archive.content_hash,
            created_model=created,
        )
        try:
            owner = await _record(links, auto_imports, client, record, archive, kept)
        except ImportTargetGoneError as error:
            # A per-print copy stands: it has no replacement to look for.
            replacement = (
                None
                if error.reason == PER_PRINT_COPY
                else await _replacement(library, error.file_id)
            )
            raise _target_refused(error, replacement) from None
    if owner is not None:
        # Only a run's link can come between the check above and the record (imports of
        # one archive wait on `import_lock`), and a run's print is its own.
        if await _imported_onto(links, owner, target):
            return await _answer(links, response, target, archive_id, new=False)
        raise _refused(archive_id, owner, made=target.slug if created else None)
    return await _answer(links, response, target, archive_id, new=True)


async def _record(
    links: PrintLinkStore,
    auto_imports: AutoImportStore,
    client: BambuddyClient,
    record: PrintImport,
    archive: ArchiveDetail,
    kept: int | None,
) -> LinkedPrint | None:
    """`record_import`; a library copy this request uploaded (``kept``) that no import
    names after it is deleted, refused or failed alike. The print watcher's activity row
    of the archive, if it has one, is rewritten in the link's transaction (#6029)."""
    try:
        owner = await links.record_import(
            record,
            printer_id=archive.printer_id,
            plate_id=archive.plate_id,
            also=lambda conn: auto_imports.imported_in(conn, record),
        )
    except BaseException:
        if kept is not None:
            await forget_copy(client, kept)
        raise
    if owner is not None and kept is not None:
        await forget_copy(client, kept)
    return owner


def _source_changed(name: str, slug: str, first: Operation, made: bool, same_file: bool) -> str:
    """The 409 of a new-model request under a key on record for another body (#5979,
    #6984): what that send's operation (``first``) did, and whether its model is there
    now. Its model is offered only when that request named this print file (#7019): a
    key first sent for another body may have made it from another print's file."""
    why = key_sent_before(name, same_file)
    again = "send the request with a new Idempotency-Key"
    if first.status == "running":
        if same_file:
            return (
                f"{why}, and the model {slug!r} that request started is still being made, as"
                f" its record says (operation {first.id}, `GET /api/v1/operations/{first.id}`):"
                " once it is done, import the print onto it with `slug`; if it never"
                f" finishes, {again} to make the model from the file as it is now"
            )
        return (
            f"{why}; the model {slug!r} that request started is still being made, as its"
            f" record says (operation {first.id}, `GET /api/v1/operations/{first.id}`);"
            f" {again} and another model name"
        )
    if first.status == "failed":
        return f"{why}; that request made no model: its operation {first.id} failed; {again}"
    if made and same_file:
        return (
            f"{why}, so it is no longer the file the model {slug!r} was made from: that model"
            f" stays; import the print onto it with `slug`, or {again} and another model name"
        )
    if made:
        return (
            f"{why}; that request made the model {slug!r}, which stays; {again} and another"
            " model name"
        )
    return f"{why}; that request made the model {slug!r}, which was deleted since; {again}"


async def _new_model(
    ops: OperationsDep,
    response: Response,
    catalogue: Catalogue,
    idempotency_key: str | None,
    new_model: NewModel,
    read: SourceFile,
    origin: dict[str, Any],
) -> str | JSONResponse:
    """Make the mesh model from the bytes read (`create_from_read`); its slug, or the 202
    while it is still being made."""
    made = await create_from_read(
        ops,
        response,
        catalogue,
        idempotency_key,
        name=new_model.name,
        description=new_model.description,
        read=read,
        origin=origin,
        # A retry reads its source again, and a printer overwrites its files: a model the
        # first read made is no longer this file's, so it is named, never linked.
        changed=lambda first, made, same_file: _source_changed(
            read.name, _slug_from_name(new_model.name), first, made, same_file
        ),
    )
    if isinstance(made, JSONResponse):
        return made
    return made.slug
