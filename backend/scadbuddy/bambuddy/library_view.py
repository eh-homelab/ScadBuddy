"""Viewing a library file as an output is viewed (#1749, #1753): its preview GLB and the
mesh analysis the print checks read, both from the 3MF the print path fetches
(:meth:`~scadbuddy.bambuddy.print_source.LibrarySource.fetch_3mf`: the file's bytes, an
STL wrapped in ScadBuddy's own 3MF). Only how that 3MF is obtained differs from an
output's, whose preview and analysis are read from its ``model.3mf``.

Each plate is read where the file places it (:func:`read_plate_parts`). Both are cached
under ``cache/library-views/`` by the file's SHA-256 as Bambuddy states it and the plate,
the :data:`MAX_CACHED` most recently used files kept: the same bytes are the same view, and
a changed file is a new one. A file Bambuddy states no hash for is read each time: those
are files it indexes from an external folder, edited in place there, and neither their
size nor ``updated_at`` follows such an edit, so neither can stand in for the hash (#2160).

Each read spends a :class:`~scadbuddy.render.read_budget.ReadBudget` (#2087). Only a
view is kept, never a refusal, so a larger budget always reads a refused file again.
The budget is the only bound: the file is downloaded whole whatever its size, spooled to
the cache volume rather than held in memory (:func:`spooled_3mf`).

A file that is not small is read in a child process where this process has them
(`render/view_child.py`, #11650), and callers that ask for one view while it is made
share that one read (:func:`_shared`).
"""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import io
import logging
import os
import re
import shutil
import tempfile
import time
from collections.abc import AsyncIterator, Awaitable, Callable, Hashable
from functools import partial
from pathlib import Path
from typing import Any, BinaryIO

from pydantic import ValidationError

from scadbuddy.bambuddy.client import BambuddyClient
from scadbuddy.bambuddy.filaments3mf import (
    FILAMENTS_VERSION,
    LocalFilaments,
    UnreadableFilamentsError,
    read_filaments,
)
from scadbuddy.bambuddy.models import LibraryFile
from scadbuddy.bambuddy.print_source import (
    SLICED_TYPE,
    FetchedBytes,
    LibrarySource,
    ReadOutOfMemoryError,
    SpoolFullError,
    is_sliced,
    printable,
)
from scadbuddy.print_library.reads import LibraryReads, reads_of
from scadbuddy.render.geometry import ANALYSIS_VERSION, GeometryAnalysis, NoSuchPlateError
from scadbuddy.render.objects3mf import UnreadableObjectsError
from scadbuddy.render.read_budget import ReadBudget
from scadbuddy.render.view_child import Kind, SourceGoneError, ViewStoppedError, in_child, view_of
from scadbuddy.store.download_cache import (
    RESERVE_BYTES,
    DownloadCache,
    is_sha256,
    store_bytes,
    touch,
)

logger = logging.getLogger(__name__)

#: A file's filament slots (#2550), kept apart from the views so that neither crowds
#: the other out of its :data:`MAX_CACHED`.
FILAMENTS_DIRNAME = "library-filaments"
FILAMENTS_NAME = f"filaments-v{FILAMENTS_VERSION}.json"

#: Where the views are kept, under the data volume's cache.
CACHE_DIRNAME = "library-views"
#: How many cached files are kept, most recently used first: a preview and an analysis
#: each count.
MAX_CACHED = 64
#: Moves when what a view of the same bytes is changes, so an older one is not served.
#: 2: a painted part is drawn in its painting's colours (#3956).
VIEW_VERSION = 2
_HASH = re.compile(r"[0-9a-f]{64}")


class NotViewableError(Exception):
    """A library file that cannot be viewed, and why."""

    def __init__(self, file: LibraryFile, reason: str) -> None:
        super().__init__(f"{file.filename or f'library file {file.id}'}: {reason}")
        self.reason = reason


#: Where a library file is spooled while it is read, under :func:`library_spool`'s root.
SPOOL_DIRNAME = "library-spool"
#: What a spooled download leaves free on its volume: a file of any size is read, but
#: not by filling the volume that holds the models, outputs and their history. Checked
#: before each 1 MiB chunk, so spools running at once may each go one chunk past it.
SPOOL_RESERVE_BYTES = RESERVE_BYTES


def library_spool(cache: Path, downloads: DownloadCache | None) -> Path:
    """Where a read of a library file spools it: under the spool root the store resolved
    onto ``downloads`` (``SCADBUDDY_SPOOL_DIR``, #7316), else under ``cache``."""
    root = downloads.spool if downloads is not None else None
    return (root or cache) / SPOOL_DIRNAME


def _room(spool: Path) -> Callable[[], bool]:
    def check() -> bool:
        return shutil.disk_usage(spool).free > SPOOL_RESERVE_BYTES

    return check


@contextlib.asynccontextmanager
async def spooled_3mf(
    client: BambuddyClient | None,
    source: LibrarySource,
    cache: Path,
    budget: ReadBudget,
    *,
    downloads: DownloadCache | None = None,
    file_hash: str | None = None,
) -> AsyncIterator[BinaryIO | None]:
    """``source``'s 3MF downloaded whole into an unnamed file under :func:`library_spool`
    (the ``SCADBUDDY_SPOOL_DIR``, #7316, or ``cache``), open at its start; ``None`` for
    an STL that holds no mesh. A library file of any size can be read this way: what the
    read may cost is ``budget``'s to say, not the file's size (an STL past it is
    :class:`~scadbuddy.render.objects3mf.OverBudgetError` before it is wrapped). It
    stops as :class:`SpoolFullError` before the volume's last :data:`SPOOL_RESERVE_BYTES`.

    #2788: a 3MF whose hash Bambuddy states is read from ``downloads`` when another
    read, in any process, downloaded the same bytes; else it is downloaded into it.
    An STL is not kept: what is read is its wrapped 3MF, not the file's bytes."""
    spool = library_spool(cache, downloads)
    if downloads is not None and source.file_type == "3mf" and is_sha256(file_hash):
        # Read from a checked private copy, never a shared entry itself (a private
        # directory's entry is read in place, #7316). A fault in the cache reads as a miss.
        copy = await asyncio.to_thread(
            downloads.read_checked, file_hash, spool, what="library_file"
        )
        if copy is not None:
            with copy:
                yield copy
            return
        await asyncio.to_thread(spool.mkdir, parents=True, exist_ok=True)
        with await asyncio.to_thread(lambda: tempfile.TemporaryFile("w+b", dir=spool)) as out:
            # Downloaded into this read's own file, as without a cache; a copy is kept.
            # Bytes that are not the stated hash (the file changed since) are read all
            # the same, and not kept. Keeping it is best effort: a volume that fails is
            # a later miss, never a failed read.
            await source.write_3mf(client, out, budget, _room(spool))
            try:
                await asyncio.to_thread(downloads.keep_file, file_hash, out)
            except OSError:
                logger.warning(
                    "could not keep a library file", extra={"sha256": file_hash}, exc_info=True
                )
            await asyncio.to_thread(out.seek, 0)
            yield out
        return
    await asyncio.to_thread(spool.mkdir, parents=True, exist_ok=True)
    with await asyncio.to_thread(lambda: tempfile.TemporaryFile("w+b", dir=spool)) as out:
        if not await source.write_3mf(client, out, budget, _room(spool)):
            yield None
            return
        await asyncio.to_thread(out.seek, 0)
        yield out


#: The views being made in this process, by what names each one.
_MAKING: dict[Hashable, asyncio.Task[Any]] = {}
#: Those of them that a caller stopped waiting for: it was told that the view is pending
#: and asks again (:func:`_waited`), so a failure must be there when it does.
_PENDING: set[Hashable] = set()
#: How long a refusal among them (:func:`_refusal`) answers for its file, in seconds, as a
#: failed analysis of an output does (`slicing/mesh_analysis.py` `FAILED_HOLD`): without it
#: each poll would read a file again that has just been refused. A changed file or budget is
#: another view. Any other failure answers one call: the poll that waits for it learns of
#: it, and the call after that reads the file again.
REFUSAL_HOLD_S = 600.0
#: The failures held, with the `time.monotonic` each is held until.
_REFUSED: dict[Hashable, tuple[float, BaseException]] = {}


def _being_made(key: Hashable) -> asyncio.Task[Any] | None:
    """The task that makes ``key`` in this event loop, if one does."""
    making = _MAKING.get(key)
    return None if making is None or making.get_loop() is not asyncio.get_running_loop() else making


def _refusal(error: BaseException) -> bool:
    """Whether ``error`` is the file's own, which the next read of it would come to again:
    not a child that was stopped (on a busy node its clock runs out) or a full volume."""
    return isinstance(
        error, UnreadableObjectsError | NoSuchPlateError | ReadOutOfMemoryError
    ) and not isinstance(error, ViewStoppedError)


def _bare[E: BaseException](error: E) -> E:
    """A copy of ``error`` without the frames it was raised in, which hold the file and its
    callers' requests. Made without its ``__init__``, whose arguments an exception need not
    keep (`NoSuchPlateError`)."""
    bare = type(error).__new__(type(error), *error.args)
    bare.__dict__.update(error.__dict__)
    return bare


def _hold(key: Hashable, error: BaseException) -> None:
    """Keep ``error`` as the answer for ``key`` for at most :data:`REFUSAL_HOLD_S`."""
    now = time.monotonic()
    for old in [each for each, (until, _) in _REFUSED.items() if until <= now]:
        del _REFUSED[old]
    _REFUSED[key] = (now + REFUSAL_HOLD_S, _bare(error))


def _raise_held(key: Hashable) -> None:
    """Raise the failure held for ``key``, if there is one: a refusal as a copy, since the
    one held would keep the frames it is raised through."""
    until, error = _REFUSED.get(key, (0.0, None))
    if error is None or time.monotonic() >= until:
        return
    if _refusal(error):
        raise _bare(error)
    del _REFUSED[key]
    raise error


async def _waited[T](key: Hashable, view: Awaitable[T], wait: float | None) -> T | None:
    """``view``, the answer of the task that makes ``key``, or ``None`` once it was waited
    for ``wait`` seconds. The task runs on then, and what it raises is held."""
    try:
        return await asyncio.wait_for(view, wait)
    except TimeoutError:
        if _being_made(key) is not None:
            _PENDING.add(key)
        return None


async def _shared[T](key: Hashable, make: Callable[[], Awaitable[T]]) -> T:
    """``make()``, run once for every caller that asks for ``key`` while it runs. It is a
    task of its own, so a caller that leaves (its request was closed) ends nobody else's
    wait, nor the work: what it made is cached for the next one. Every caller gets its
    exception too."""
    making = _being_made(key)
    if making is None:

        async def run() -> T:
            return await make()

        making = asyncio.create_task(run())
        _MAKING[key] = making

        def ended(done: asyncio.Task[Any]) -> None:
            pending = False
            if _MAKING.get(key) is done:
                del _MAKING[key]
                pending = key in _PENDING
                _PENDING.discard(key)
            if done.cancelled():
                return
            # Read here, so one whose callers all left is not reported as never read.
            error = done.exception()
            if error is not None and pending:
                _hold(key, error)

        making.add_done_callback(ended)
    made: T = await asyncio.shield(making)
    return made


async def _view(
    kind: Kind, payload: bytes | BinaryIO, plate: int, budget: ReadBudget | None
) -> bytes | GeometryAnalysis:
    """`render/view_child.py` `view_of` off the event loop: in a child for a file that is
    not small, where this process has them, else in a thread. Running out of memory is
    :class:`ReadOutOfMemoryError`, wherever it ran."""
    try:
        children = await asyncio.to_thread(in_child, payload)
        if children is not None:
            try:
                return await asyncio.wrap_future(children.submit(kind, payload, plate, budget))
            except SourceGoneError as error:
                logger.warning("a view child could not open its file: %s", error)
        return await asyncio.to_thread(view_of, kind, payload, plate, budget)
    except MemoryError:
        raise ReadOutOfMemoryError from None


def _held(payload: BinaryIO) -> BinaryIO | None:
    """``payload`` under a descriptor of its own, so it outlives the caller that fetched
    it; ``None`` for one that is no file."""
    try:
        payload.flush()
        return os.fdopen(os.dup(payload.fileno()), "rb")
    except (OSError, ValueError):
        return None


async def _made[T](
    kind: Kind,
    client: BambuddyClient | None,
    cache: Path,
    file: LibraryFile,
    plate: int,
    budget: ReadBudget | None,
    downloads: DownloadCache | None,
    files: LibraryReads | None,
    path: Path | None,
    cached: Callable[[Path], T | None],
    keep: Callable[[bytes | GeometryAnalysis], tuple[T, bytes]],
    wait: float | None = None,
) -> T | None:
    """The ``kind`` view of ``file``'s plate, made and kept at ``path``: ``cached`` reads
    one kept there, and ``keep`` is what a made one answers and what is written. ``None``
    once it was made for ``wait`` seconds and is not ready: it is made on, and what it
    comes to, a refusal too, is there for a later call (:data:`REFUSAL_HOLD_S`). A
    file with no ``path`` is made for its one caller, who waits it out."""
    file_type = (file.file_type or "").lower()
    if file_type == SLICED_TYPE:
        raise NotViewableError(file, "it is sliced already, so ScadBuddy cannot read its mesh")
    if not printable(file_type):
        raise NotViewableError(
            file,
            "ScadBuddy reads only 3MF and STL files, and it is a"
            f" {file_type or 'file of unknown type'}",
        )
    source = LibrarySource(
        file_id=file.id,
        colours=[],
        plates=[],
        filename=file.filename,
        file_type=file_type,
        files=files,
    )
    key = (path, budget)

    async def make(payload: BinaryIO, *, held: bool) -> T:
        with payload if held else contextlib.nullcontext():
            if path is not None:
                # One that was made while this caller fetched the file.
                found = await asyncio.to_thread(cached, path)
                if found is not None:
                    return found
            answer, data = keep(await _view(kind, payload, plate, budget))
            if path is not None:
                await asyncio.to_thread(_store, path, data, MAX_CACHED)
            return answer

    try:
        if path is not None:
            _raise_held(key)
            running = _being_made(key)
            if running is not None:
                return await _waited(key, asyncio.shield(running), wait)
        async with spooled_3mf(
            client,
            source,
            cache,
            budget or ReadBudget(),
            downloads=downloads,
            file_hash=file.file_hash,
        ) as payload:
            if payload is None:
                raise NotViewableError(file, "it holds no mesh ScadBuddy can read")
            slots = _filaments_at(cache, file) if file_type == "3mf" else None
            if slots is not None and not await asyncio.to_thread(slots.exists):
                # The same fetch serves the print dialog's slots (#2550).
                await _keep_filaments(cache, file, payload, budget)
            held = _held(payload) if path is not None else None
            if held is None:
                return await make(payload, held=False)
            if _being_made(key) is not None:
                held.close()
            return await _waited(key, _shared(key, partial(make, held, held=True)), wait)
    except UnreadableObjectsError as error:
        raise NotViewableError(file, str(error)) from None
    except (SpoolFullError, ReadOutOfMemoryError) as error:
        raise NotViewableError(file, str(error)) from None


async def _keep_filaments(
    cache: Path, file: LibraryFile, payload: BinaryIO, budget: ReadBudget | None
) -> LocalFilaments | None:
    """``payload``'s filament slots, cached for ``file`` when it has a hash; ``None``
    when they cannot be read here. Leaves ``payload`` at its start. A sliced file's are
    read with what it was sliced for (#2671)."""
    try:
        local = await asyncio.to_thread(
            partial(read_filaments, sliced=is_sliced(file.file_type)), payload, budget
        )
    except UnreadableFilamentsError as error:
        logger.info(
            "could not read the library file's filament slots; Bambuddy is asked instead",
            extra={"library_file_id": file.id, "reason": str(error)},
        )
        return None
    finally:
        await asyncio.to_thread(payload.seek, 0)
    path = _filaments_at(cache, file)
    if path is not None:
        data = (local.model_dump_json() + "\n").encode("utf-8")
        await asyncio.to_thread(_store, path, data, MAX_CACHED)
    return local


async def library_filaments(
    client: BambuddyClient | None,
    cache: Path,
    file: LibraryFile,
    budget: ReadBudget | None = None,
    downloads: DownloadCache | None = None,
    files: LibraryReads | None = None,
    *,
    fetched: FetchedBytes | None = None,
) -> LocalFilaments | None:
    """The filament slots of library file ``file``, read from the file itself (#2550):
    from the cache when its preview, or an earlier read, fetched the same bytes, else
    from ``fetched``, a download the caller makes anyway (the check's, #4495), else from
    a download of it; a read is cached either way. ``None`` for a file ScadBuddy cannot
    read them from (not a 3MF, unreadable, too large for the volume), which Bambuddy is
    then asked about."""
    file_type = (file.file_type or "").lower()
    if file_type not in ("3mf", SLICED_TYPE):
        return None
    path = _filaments_at(cache, file)
    if path is not None:
        try:
            text = await asyncio.to_thread(path.read_text, encoding="utf-8")
            cached = LocalFilaments.model_validate_json(text)
        except (OSError, ValidationError):
            cached = None
        if cached is not None:
            await asyncio.to_thread(_hit, path)
            return cached
    if fetched is not None and file_type == "3mf":
        try:
            held = await fetched()
            if held is not None:
                if downloads is not None and is_sha256(file.file_hash):
                    # As the spool keeps its download (#2788): a later preview of these
                    # bytes reads them here (#4562 review). Best effort, as there.
                    try:
                        await asyncio.to_thread(downloads.put, file.file_hash, held)
                    except OSError:
                        logger.warning(
                            "could not keep a library file",
                            extra={"sha256": file.file_hash},
                            exc_info=True,
                        )
                return await _keep_filaments(cache, file, io.BytesIO(held), budget)
        except MemoryError:
            # As the spool's below: read from disk instead (#4553 review). The caller's
            # fetch keeps its failure (`PrintPipeline._fetch`), so its own read of the
            # file fails at once too and never downloads it again (#4571 review).
            logger.warning(
                "could not hold the library file to read its filament slots",
                extra={"library_file_id": file.id},
            )
        # Not held (past MAX_DOWNLOAD_BYTES, or out of memory): read from disk.
    source = LibrarySource(
        file_id=file.id,
        colours=[],
        plates=[],
        filename=file.filename,
        file_type=file_type,
        files=files,
    )
    try:
        async with spooled_3mf(
            client,
            source,
            cache,
            budget or ReadBudget(),
            downloads=downloads,
            file_hash=file.file_hash,
        ) as payload:
            if payload is None:
                return None
            return await _keep_filaments(cache, file, payload, budget)
    except (SpoolFullError, MemoryError) as error:
        logger.warning(
            "could not download the library file to read its filament slots",
            extra={"library_file_id": file.id, "error": type(error).__name__},
        )
        return None


def _cached(cache: Path, file: LibraryFile, name: str, dirname: str = CACHE_DIRNAME) -> Path | None:
    digest = (file.file_hash or "").lower()
    if not _HASH.fullmatch(digest):
        return None
    return cache / dirname / f"v{VIEW_VERSION}-{digest}-{name}"


def _filaments_at(cache: Path, file: LibraryFile) -> Path | None:
    return _cached(cache, file, FILAMENTS_NAME, FILAMENTS_DIRNAME)


def _store(path: Path, data: bytes, keep: int) -> None:
    """Write ``path`` aside and rename it in, then drop all but the ``keep`` most recently
    used files (a hit touches its file: :func:`_hit`). The downloads' own pruning
    (#2788), to a count here."""
    store_bytes(path, data, keep=keep)


def _hit(path: Path) -> None:
    """Mark a cached file used, so the prune keeps it (#2160). One pruned meanwhile is
    simply not marked."""
    touch(path)


async def plate_glb(payload: bytes, plate: int, budget: ReadBudget | None = None) -> bytes:
    """Plate ``plate`` of a 3MF as a preview GLB, its parts in their colours (#2169: an
    output's plate in the print dialog's pane, as a library file's is). A plate the file
    lacks is :class:`~scadbuddy.render.geometry.NoSuchPlateError`; running out of memory
    reading it is :class:`ReadOutOfMemoryError`, as a library file's read is (#2767), so
    no caller maps a bare :class:`MemoryError` itself. Callers that ask for the same
    plate of the same bytes at once share one read (#11650)."""
    digest = await asyncio.to_thread(lambda: hashlib.sha256(payload).digest())
    made = await _shared(
        ("glb", digest, plate, budget), partial(_view, "glb", payload, plate, budget)
    )
    assert isinstance(made, bytes)
    return made


async def plate_measured(
    payload: bytes,
    digest: str,
    plate: int,
    budget: ReadBudget | None,
    keep: Callable[[GeometryAnalysis], None],
) -> GeometryAnalysis:
    """Plate ``plate`` of a 3MF whose sha256 is ``digest``, measured as a library file's is
    (:func:`library_geometry`); its failures are :func:`plate_glb`'s. Callers that ask at
    once share one read, whose answer is given to ``keep`` even when they all left. While it
    waits for its child it holds none of the event loop's threads."""

    async def make() -> GeometryAnalysis:
        made = await _view("analysis", payload, plate, budget)
        assert isinstance(made, GeometryAnalysis)
        keep(made)
        return made

    return await _shared(("analysis", digest, plate, budget), make)


def _read_glb(path: Path) -> bytes | None:
    """The preview kept at ``path``, marked used. Blocking."""
    try:
        data = path.read_bytes()
    except FileNotFoundError:
        return None
    _hit(path)
    return data


def _read_analysis(path: Path) -> GeometryAnalysis | None:
    """The analysis of this `ANALYSIS_VERSION` kept at ``path``, marked used. Blocking."""
    try:
        kept = GeometryAnalysis.model_validate_json(path.read_text(encoding="utf-8"))
    except (OSError, ValidationError):
        return None
    if kept.version != ANALYSIS_VERSION:
        return None
    _hit(path)
    return kept


def _keep_glb(made: bytes | GeometryAnalysis) -> tuple[bytes, bytes]:
    assert isinstance(made, bytes)
    return made, made


def _keep_analysis(made: bytes | GeometryAnalysis) -> tuple[GeometryAnalysis, bytes]:
    assert isinstance(made, GeometryAnalysis)
    return made, (made.model_dump_json(indent=2) + "\n").encode("utf-8")


async def library_preview(
    client: BambuddyClient | None,
    cache: Path,
    file_id: int,
    plate: int = 1,
    budget: ReadBudget | None = None,
    downloads: DownloadCache | None = None,
    files: LibraryReads | None = None,
) -> bytes:
    """Plate ``plate`` of library file ``file_id`` as a preview GLB, its parts in their
    colours. A file deleted in Bambuddy is the client's 404; one that cannot be read is
    :class:`NotViewableError`; a plate it lacks is
    :class:`~scadbuddy.render.geometry.NoSuchPlateError`."""
    file = await reads_of(files, client).library_file(file_id)
    path = _cached(cache, file, f"plate-{plate}.glb")
    kept = await asyncio.to_thread(_read_glb, path) if path is not None else None
    if kept is not None:
        return kept
    data = await _made(
        "glb",
        client,
        cache,
        file,
        plate,
        budget,
        downloads,
        files,
        path,
        _read_glb,
        _keep_glb,
    )
    assert data is not None, "a preview is waited for"
    return data


async def library_geometry(
    client: BambuddyClient | None,
    cache: Path,
    file_id: int,
    plate: int = 1,
    budget: ReadBudget | None = None,
    downloads: DownloadCache | None = None,
    files: LibraryReads | None = None,
    *,
    wait: float | None = None,
) -> GeometryAnalysis | None:
    """The mesh analysis of plate ``plate`` of library file ``file_id``, as
    ``OutputStore.geometry_soon`` measures an output's; refused as
    :func:`library_preview`. ``None`` once it was measured for ``wait`` seconds and still
    is: it runs on, and a later call reads it (#11650)."""
    file = await reads_of(files, client).library_file(file_id)
    path = _cached(cache, file, f"plate-{plate}.geometry.json")
    kept = await asyncio.to_thread(_read_analysis, path) if path is not None else None
    if kept is not None:
        return kept
    return await _made(
        "analysis",
        client,
        cache,
        file,
        plate,
        budget,
        downloads,
        files,
        path,
        _read_analysis,
        _keep_analysis,
        wait,
    )
