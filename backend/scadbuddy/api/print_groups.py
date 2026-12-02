"""The prints history grouped into stacks (epic #9561): one row per group of copies, by
same file or by family (`scadbuddy.bambuddy.print_groups`), with the counts of the
group's copies, so a stack's totals do not depend on which page of `GET /prints` is
loaded. A stack's copies are `GET /prints?group=<key>`.

A group is counted from its newest `MAX_COUNTED` copies; one with more says so with
``counted_all: false``. One request reads at most `MAX_GROUP_ARCHIVES` archives over its
groups, so a page can be short and still carry a ``next_cursor``, as `GET /prints` can.
"""

from __future__ import annotations

import asyncio
from collections import Counter
from dataclasses import dataclass, field
from datetime import date
from typing import Annotated

from fastapi import APIRouter, Query, status
from pydantic import BaseModel, ConfigDict

from scadbuddy.api.deps import (
    CatalogueDep,
    OutputsDep,
    PrintLinksDep,
    PrintRunsDep,
    SettingsStoreDep,
    UploadsDep,
)
from scadbuddy.api.print_history import (
    ARCHIVE_WINDOW_ROWS,
    CURSOR_PATTERN,
    MAX_ARCHIVE_WINDOW,
    READ_CONCURRENCY,
    UNFINISHED_STATUSES,
    LibraryFiles,
    OutputRead,
    PrintCover,
    PrintFilters,
    PrintSummary,
    archive_window,
    bounded,
    link_lan_prints,
    matches,
    printer_names,
    read_output,
    summary_of,
)
from scadbuddy.bambuddy.archive_cache import ArchiveCache
from scadbuddy.bambuddy.client import BambuddyClient, client_for
from scadbuddy.bambuddy.component import ArchiveCacheDep
from scadbuddy.bambuddy.linking import link_library_prints, scan_library_by_hash
from scadbuddy.bambuddy.print_groups import GroupBy, GroupingRow, group_key, parse_group_key
from scadbuddy.bambuddy.print_links import LinkedPrint, PrintLinkStore
from scadbuddy.bambuddy.subject import PrintSubject
from scadbuddy.bambuddy.uploads import BambuddyUploadStore
from scadbuddy.core.problems import ApiError
from scadbuddy.library.catalogue import Catalogue, InvalidModelMetaError, ModelNotFoundError
from scadbuddy.library.families import family_roots
from scadbuddy.library.outputs import OutputStore
from scadbuddy.library.slugs import MAX_MODEL_ID_LENGTH, MODEL_ID_PATTERN
from scadbuddy.print_library.component import PrintLibraryDep

router = APIRouter(prefix="/print-groups", tags=["prints"])

DEFAULT_GROUP_LIMIT = 12
MAX_GROUP_LIMIT = 50
#: The newest copies of one group that are read and counted.
MAX_COUNTED = 500
#: The archives one request reads over all its groups.
MAX_GROUP_ARCHIVES = 1500
#: The statuses counted as cancelled.
CANCELLED_STATUSES = frozenset({"cancelled", "aborted"})


class _Response(BaseModel):
    """A field with a default is still sent, so the schema lists it as required, as the
    prints API's responses do."""

    model_config = ConfigDict(json_schema_serialization_defaults_required=True)


class PrintGroupCounts(_Response):
    #: The counted copies and the queued ones.
    total: int
    done: int
    failed: int
    cancelled: int
    printing: int
    queued: int
    #: ``done / (done + failed + cancelled)`` as a percentage; None with none finished.
    success_percent: float | None
    #: The mean ``actual_time_seconds`` of the done copies that report one.
    average_seconds: int | None
    #: The filament of the counted copies.
    filament_grams: float


class PrintGroupPrinter(_Response):
    printer_id: int
    printer_name: str | None
    done: int
    failed: int
    #: Whether a counted copy is printing on it.
    printing: bool


class PrintGroup(_Response):
    key: str
    level: GroupBy
    name: str
    slug: str | None
    output_id: str | None
    library_file_id: int | None
    #: The newest counted copy's.
    cover: PrintCover | None
    #: The group's newest linked archive in the grouping read: it orders the groups, and
    #: the last group's is the next cursor.
    newest_archive_id: int
    counts: PrintGroupCounts
    printers: list[PrintGroupPrinter]
    #: False when the group has more copies than `MAX_COUNTED`: the counts are then of
    #: its newest copies.
    counted_all: bool


class PrintGroupPage(_Response):
    items: list[PrintGroup]
    next_cursor: str | None = None


@dataclass
class _Bucket:
    key: str
    #: The grouping read's rows of the group, newest archive first.
    rows: list[GroupingRow] = field(default_factory=list)

    @property
    def newest(self) -> int:
        return self.rows[0].archive_id


def _buckets(rows: list[GroupingRow], by: GroupBy, roots: dict[str, str]) -> list[_Bucket]:
    """The groups of ``rows``, ordered by their newest archive, newest first."""
    found: dict[str, _Bucket] = {}
    for row in rows:
        key = group_key(row, by, roots)
        found.setdefault(key, _Bucket(key)).rows.append(row)
    return sorted(found.values(), key=lambda bucket: bucket.newest, reverse=True)


@dataclass
class _Request:
    """What counting a group needs, read once per request."""

    client: BambuddyClient
    cache: ArchiveCache
    links: PrintLinkStore
    uploads: BambuddyUploadStore
    outputs: OutputStore
    catalogue: Catalogue
    files: LibraryFiles
    filters: PrintFilters
    by: GroupBy
    names: dict[int, str]
    queued: Counter[str]
    known: dict[str, OutputRead | None] = field(default_factory=dict)


async def _copies(request: _Request, bucket: _Bucket) -> list[LinkedPrint]:
    """The group's newest copies, one past `MAX_COUNTED` when it has more. A library
    group first looks for its reprints made inside Bambuddy, as its ``?group=`` list
    does, so the stack counts what that list lists."""
    key = parse_group_key(bucket.key)
    if key.kind == "library":
        await scan_library_by_hash(request.client, request.uploads, request.links, int(key.id))
    if key.kind == "print":
        linked = await request.links.linked(bucket.newest)
        return [linked] if linked is not None else []
    subjects = [PrintSubject.parse(subject) for subject in sorted({r.subject for r in bucket.rows})]
    return await request.links.page(limit=MAX_COUNTED + 1, subjects=subjects)


async def _output(request: _Request, output_id: str) -> OutputRead | None:
    if output_id not in request.known:
        request.known[output_id] = await asyncio.to_thread(read_output, request.outputs, output_id)
    return request.known[output_id]


async def _root_name(catalogue: Catalogue, root: str) -> str:
    """The family root template's name; its id when it is gone or does not read."""
    try:
        record = await asyncio.to_thread(catalogue.record, root)
    except (ModelNotFoundError, InvalidModelMetaError):
        return root
    return record.name or root


def _counts(summaries: list[PrintSummary], queued: int) -> PrintGroupCounts:
    statuses = Counter(summary.status for summary in summaries)
    done = statuses["completed"]
    failed = statuses["failed"]
    cancelled = sum(statuses[name] for name in CANCELLED_STATUSES)
    finished = done + failed + cancelled
    times = [
        summary.actual_time_seconds
        for summary in summaries
        if summary.status == "completed" and summary.actual_time_seconds is not None
    ]
    return PrintGroupCounts(
        total=len(summaries) + queued,
        done=done,
        failed=failed,
        cancelled=cancelled,
        printing=sum(statuses[name] for name in UNFINISHED_STATUSES),
        queued=queued,
        success_percent=round(100 * done / finished, 1) if finished else None,
        average_seconds=round(sum(times) / len(times)) if times else None,
        filament_grams=sum(summary.filament_used_grams or 0.0 for summary in summaries),
    )


def _printers(summaries: list[PrintSummary], names: dict[int, str]) -> list[PrintGroupPrinter]:
    printers: dict[int, PrintGroupPrinter] = {}
    for summary in summaries:
        if summary.printer_id is None:
            continue
        printer = printers.setdefault(
            summary.printer_id,
            PrintGroupPrinter(
                printer_id=summary.printer_id,
                printer_name=names.get(summary.printer_id),
                done=0,
                failed=0,
                printing=False,
            ),
        )
        if summary.status == "completed":
            printer.done += 1
        elif summary.status == "failed":
            printer.failed += 1
        elif summary.status in UNFINISHED_STATUSES:
            printer.printing = True
    return [printers[printer_id] for printer_id in sorted(printers)]


async def _count(request: _Request, bucket: _Bucket) -> tuple[PrintGroup | None, int]:
    """The group's row, None when none of its copies matches the filters, and how many
    archives were read for it."""
    copies = await _copies(request, bucket)
    counted_all = len(copies) <= MAX_COUNTED
    copies = copies[:MAX_COUNTED]
    date_from, date_to = archive_window(copies)
    await request.cache.prime(
        request.client,
        [link.archive_id for link in copies],
        date_from=date_from,
        date_to=date_to,
        limit=min(ARCHIVE_WINDOW_ROWS * len(copies), MAX_ARCHIVE_WINDOW),
    )
    archives = await bounded(
        [request.cache.archive(request.client, link.archive_id) for link in copies],
        READ_CONCURRENCY,
    )
    await request.files.read([link.library_file_id for link in copies])
    summaries: list[PrintSummary] = []
    for link, archive in zip(copies, archives, strict=True):
        output = None
        if link.output_id is not None:
            output = await _output(request, link.output_id)
            if output is None:
                continue  # The output went between its link and this read; `/prints` skips it.
        summary = summary_of(
            link,
            output.meta if output else None,
            archive,
            None,
            await request.files.name(link.library_file_id),
        )
        if matches(request.filters, summary, link, archive, output):
            summaries.append(summary)
    if not summaries:
        return None, len(copies)
    key = parse_group_key(bucket.key)
    newest = summaries[0]
    if key.kind == "family":
        name = await _root_name(request.catalogue, key.id)
        slug: str | None = key.id
    else:
        name = newest.library_file_name or newest.output_name or bucket.key
        slug = None if key.kind == "library" else newest.slug
    group = PrintGroup(
        key=bucket.key,
        level=request.by,
        name=name,
        slug=slug,
        output_id=key.id if key.kind == "output" else None,
        library_file_id=int(key.id) if key.kind == "library" else None,
        cover=newest.cover,
        newest_archive_id=bucket.newest,
        counts=_counts(summaries, request.queued[bucket.key]),
        printers=_printers(summaries, request.names),
        counted_all=counted_all,
    )
    return group, len(copies)


async def _queued(
    client: BambuddyClient, links: PrintLinkStore, by: GroupBy, roots: dict[str, str]
) -> Counter[str]:
    """The pending queue items ScadBuddy queued, by the group they print into: one queue
    read, matched by `PrintLinkStore.jobs` as the farm's queue marks its items. At file
    level an item of a print imported onto a model has no group, since such a print
    stands alone."""
    items = await client.queue(status="pending")
    if not items:
        return Counter()
    jobs = await links.jobs(queue_items=[item.id for item in items])
    queued: Counter[str] = Counter()
    for job in jobs.queue_items.values():
        row = GroupingRow(
            archive_id=0,
            subject=job.subject,
            output_id=job.output_id,
            slug=job.slug,
            library_file_id=job.library_file_id,
        )
        key = group_key(row, by, roots)
        if not key.startswith("print:"):
            queued[key] += 1
    return queued


@router.get(
    "",
    response_model=PrintGroupPage,
    summary="ScadBuddy's print history, grouped into stacks",
    description=(
        "One row per group of prints: by the same file (`by=file`: one output, or one "
        "library file) or by family (`by=family`: a template and its duplicates, through "
        "`upstream`), ordered by each group's newest print. The filters are those of "
        "`GET /prints` and apply to each copy before it is counted; a group with no "
        "matching copy is left out. Queued copies are counted when no filter is set. "
        f"Each group counts its newest {MAX_COUNTED} copies (`counted_all` is false when "
        f"it has more), and one request reads at most {MAX_GROUP_ARCHIVES} archives, so a "
        "page can be short and still carry a `next_cursor`. A group's copies are "
        "`GET /prints?group=<key>`."
    ),
)
async def list_print_groups(
    links: PrintLinksDep,
    uploads: UploadsDep,
    outputs: OutputsDep,
    store: SettingsStoreDep,
    cache: ArchiveCacheDep,
    print_runs: PrintRunsDep,
    library: PrintLibraryDep,
    catalogue: CatalogueDep,
    by: GroupBy,
    slug: Annotated[
        str | None, Query(pattern=MODEL_ID_PATTERN, max_length=MAX_MODEL_ID_LENGTH)
    ] = None,
    library_file_id: Annotated[int | None, Query(ge=1)] = None,
    print_status: Annotated[str | None, Query(alias="status", max_length=64)] = None,
    printer_id: int | None = None,
    date_from: Annotated[date | None, Query(alias="from")] = None,
    date_to: Annotated[date | None, Query(alias="to")] = None,
    q: Annotated[str | None, Query(max_length=200)] = None,
    limit: Annotated[int, Query(ge=1, le=MAX_GROUP_LIMIT)] = DEFAULT_GROUP_LIMIT,
    cursor: Annotated[str | None, Query(pattern=CURSOR_PATTERN)] = None,
) -> PrintGroupPage:
    if slug is not None and library_file_id is not None:
        raise ApiError(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            "a print is of a template's output or of a library file: filter by one",
        )
    filters = PrintFilters(
        status=print_status, printer_id=printer_id, date_from=date_from, date_to=date_to, q=q
    )
    # As `matches` reads them: an empty ``q`` matches every copy.
    filtered = bool(q) or any(
        value is not None for value in (print_status, printer_id, date_from, date_to)
    )
    subjects: list[PrintSubject] | None = None
    if slug is not None:
        output_ids = await asyncio.to_thread(outputs.ids_for, slug)
        subjects = [PrintSubject.output(output_id) for output_id in output_ids]
        subjects.append(PrintSubject.model(slug))
    elif library_file_id is not None:
        subjects = [PrintSubject.library(library_file_id)]
    async with client_for(store.load()) as client:
        if cursor is None:
            # The links `GET /prints` makes on its first page, so a first page of stacks
            # counts what a first page of copies lists.
            await link_lan_prints(cache, client, uploads, links, print_runs.store)
            if slug is None:
                await link_library_prints(client, links, uploads=uploads)
        rows = await links.grouping_rows(subjects)
        roots = family_roots(await asyncio.to_thread(catalogue.upstreams)) if by == "family" else {}
        buckets = _buckets(rows, by, roots)
        if cursor is not None:
            buckets = [bucket for bucket in buckets if bucket.newest < int(cursor)]
        if not buckets:
            return PrintGroupPage(items=[])
        request = _Request(
            client=client,
            cache=cache,
            links=links,
            uploads=uploads,
            outputs=outputs,
            catalogue=catalogue,
            files=LibraryFiles(cache, client, await library.serving_native()),
            filters=filters,
            by=by,
            names=await printer_names(cache, client),
            # A filtered list of copies shows no queued row either.
            queued=Counter() if filtered else await _queued(client, links, by, roots),
        )
        items: list[PrintGroup] = []
        spent = 0
        for index, bucket in enumerate(buckets):
            window = min(len(bucket.rows), MAX_COUNTED)
            if len(items) == limit or (spent and spent + window > MAX_GROUP_ARCHIVES):
                return PrintGroupPage(items=items, next_cursor=str(buckets[index - 1].newest))
            group, read = await _count(request, bucket)
            spent += read
            if group is not None:
                items.append(group)
        return PrintGroupPage(items=items)
