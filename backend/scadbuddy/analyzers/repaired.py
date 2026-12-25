"""The mesh a print's checks judge when the print repairs it (#10191).

With "Repair the mesh" on (`PrintRunRequest.repair_mesh`), the print slices a repaired
copy of the file (`render/repair.py`). :func:`judge_repaired` then gives the analyzers
that copy: the same repair the print check reports and the send slices
(`bambuddy/print_run.py` `check_repair`), measured as the stored file is: an output's
by `render/geometry.py` `analyze_3mf`, a library file's by its own reader within the
request's read budget (`render/view_child.py` `plate_analysis`, #2087).
`AnalysisContext.mesh` says which mesh the context holds, and the report carries it as
`AnalysisReport.mesh`.

The repaired file's analysis is kept in this process by the repaired bytes' sha256, the
plate and how it was measured (:data:`_KEPT`); the stored file's analysis
(`OutputStore.geometry`, the library file's cached one) is never written over.
"""

from __future__ import annotations

import asyncio
import hashlib
import io
import tempfile
import threading
import zipfile
from collections import OrderedDict
from collections.abc import Sequence
from contextlib import AsyncExitStack
from dataclasses import dataclass
from pathlib import Path
from xml.etree import ElementTree as ET

from scadbuddy.analyzers.context import AnalysisContext
from scadbuddy.analyzers.gather import GEOMETRY_PENDING, GEOMETRY_WAIT_END_S
from scadbuddy.bambuddy.client import BambuddyClient
from scadbuddy.bambuddy.print_run import check_repair
from scadbuddy.bambuddy.print_source import PrintSource
from scadbuddy.render.analyser import MeshAnalysisTooLargeError
from scadbuddy.render.analyser import analyser as mesh_analyser
from scadbuddy.render.geometry import GeometryAnalysis, NoSuchPlateError, analyze_3mf
from scadbuddy.render.read_budget import ReadBudget
from scadbuddy.render.view_child import view_blocking

#: Why the mesh checks did not run while the file's repair runs.
REPAIR_PENDING = "the mesh repair is still running; the mesh checks read the repaired mesh"
#: Why no check read the mesh of a repaired file too large to keep
#: (`render/repair.py` `REPAIRED_LARGEST`): the check has its report and not its bytes.
REPAIR_UNREAD = (
    "the repaired file is too large to keep for the checks; the print repairs the file again"
)


@dataclass(frozen=True)
class LibraryRead:
    """How a library file's repaired copy is measured: by the reader of the stored file
    (`bambuddy/library_view.py` `library_geometry`), within ``budget`` (#2087)."""

    budget: ReadBudget | None = None


#: The repaired files' analyses this process keeps, newest last.
KEPT_ANALYSES = 16
_Key = tuple[str, int, tuple[str, ...], LibraryRead | None]
_KEPT: OrderedDict[_Key, GeometryAnalysis] = OrderedDict()
_RUNNING: dict[_Key, threading.Lock] = {}
_LOCK = threading.Lock()


def forget_analyses() -> None:
    """Drop every kept analysis of a repaired file."""
    with _LOCK:
        _KEPT.clear()


def _measure(
    repaired: bytes, plate: int, warnings: Sequence[str], library: LibraryRead | None
) -> GeometryAnalysis:
    if library is None:
        return analyze_3mf(io.BytesIO(repaired), warnings=warnings, plate=plate)
    made = view_blocking("analysis", repaired, plate, library.budget)
    assert isinstance(made, GeometryAnalysis)
    return made


def _measured(
    repaired: bytes, plate: int, warnings: Sequence[str], library: LibraryRead | None
) -> GeometryAnalysis:
    """The analysis of ``plate`` of the repaired file, measured once per file in this
    process: a second caller waits for the first one's run. An output's copy is read
    as the output is; a library file's (``library``) as the library file is. Blocking."""
    key: _Key = (hashlib.sha256(repaired).hexdigest(), plate, tuple(warnings), library)
    with _LOCK:
        running = _RUNNING.setdefault(key, threading.Lock())
    try:
        with running:
            with _LOCK:
                kept = _KEPT.get(key)
                if kept is not None:
                    _KEPT.move_to_end(key)
                    return kept
            analysis = _measure(repaired, plate, warnings, library)
            with _LOCK:
                _KEPT[key] = analysis
                while len(_KEPT) > KEPT_ANALYSES:
                    _KEPT.popitem(last=False)
            return analysis
    finally:
        with _LOCK:
            if not running.locked():
                _RUNNING.pop(key, None)


async def _analysed(
    repaired: bytes,
    plate: int,
    warnings: Sequence[str],
    library: LibraryRead | None,
    wait: float | None,
) -> GeometryAnalysis | None:
    """The analysis of ``plate`` of the repaired file; ``None`` while this process's
    analyser (`render/analyser.py`) still measures it. With no analyser, and for a
    library file's copy, it is measured in this process (:func:`_measured`)."""
    remote = None if library is not None else mesh_analyser()
    if remote is None:
        return await asyncio.to_thread(_measured, repaired, plate, warnings, library)
    key: _Key = (
        await asyncio.to_thread(lambda: hashlib.sha256(repaired).hexdigest()),
        plate,
        tuple(warnings),
        library,
    )
    with _LOCK:
        kept = _KEPT.get(key)
        if kept is not None:
            _KEPT.move_to_end(key)
            return kept
    try:
        analysis = await remote.of_bytes(
            repaired, plate, warnings, wait=GEOMETRY_WAIT_END_S if wait is None else wait
        )
    except MeshAnalysisTooLargeError:
        return await asyncio.to_thread(_measured, repaired, plate, warnings, library)
    if analysis is not None:
        with _LOCK:
            _KEPT[key] = analysis
            while len(_KEPT) > KEPT_ANALYSES:
                _KEPT.popitem(last=False)
    return analysis


def _as_file(repaired: bytes) -> Path:
    """``repaired`` as a temporary file, for the checks that read the 3MF. Blocking."""
    with tempfile.NamedTemporaryFile(suffix=".3mf", delete=False) as held:
        held.write(repaired)
    return Path(held.name)


def _as_found_dropped(context: AnalysisContext) -> None:
    """The stored file's own analysis no longer counts for ``context``: whether it is
    still measured says nothing of the mesh the print slices."""
    context.geometry_pending = False
    if context.unavailable.get("geometry") == GEOMETRY_PENDING:
        del context.unavailable["geometry"]


async def judge_repaired(
    context: AnalysisContext,
    client: BambuddyClient | None,
    source: PrintSource,
    *,
    warnings: Sequence[str] = (),
    library: LibraryRead | None = None,
    wait: bool = False,
    geometry_wait: float | None = None,
    stack: AsyncExitStack,
) -> None:
    """Make ``context`` judge the mesh the print slices, for a request that repairs it.

    Nothing changes for a request that does not ask for the repair, for a sliced file
    and for one with no bytes: the checks judge the file as found. While the repair
    runs, the context has no geometry and says why (:data:`REPAIR_PENDING`), so no
    finding of the unrepaired mesh is reported as the print's; with ``wait`` (a run's
    accepted fixes) the repair is waited for instead. A repaired file is measured as
    the stored one is (``library`` for a library file's), and the checks that read the
    3MF read the repaired copy, a temporary file that ``stack`` removes. A file in
    which the repair found nothing to change is judged by its own analysis, as
    ``repaired``. A file the repair did not run on (`RepairReport.skipped`: not
    ScadBuddy's layout, too large, unreadable, or a repair that could not be run) is
    judged as found, as ``not_repaired`` with the reason in ``context.mesh_skipped``
    (#10218). A repaired file too large to
    keep (:data:`REPAIR_UNREAD`) leaves the context no mesh at all: no geometry, and no
    3MF, so the check that reads the output's 3MF (plate fit) is skipped with the
    reason too.

    An output's repaired copy is measured where this process has its meshes analysed
    (#10194, `render/analyser.py`), waited for at most ``geometry_wait`` seconds
    (``None``: at most `gather.py` `GEOMETRY_WAIT_END_S`); past that the context is
    `geometry_pending`. A library file's copy is measured as the stored file is
    (`render/view_child.py` `view_blocking`).
    """
    if context.request.repair_mesh is not True:
        return
    checked = await check_repair(client, source, context.request)
    while wait and checked.pending:
        checked = await check_repair(client, source, context.request)
    if checked.pending:
        _as_found_dropped(context)
        context.mesh = "repair_pending"
        context.geometry = None
        context.unavailable.setdefault("geometry", REPAIR_PENDING)
        return
    if checked.report is None:
        return
    if checked.report.skipped is not None:
        # The repair did not run on this file: the checks judge it as found, and the
        # report says so with the reason, never that it judged a repaired mesh.
        context.mesh = "not_repaired"
        context.mesh_skipped = checked.report.skipped
        return
    if not checked.report.changed:
        context.mesh = "repaired"
        return
    if checked.repaired is None:
        _as_found_dropped(context)
        context.mesh = "repair_unread"
        context.geometry = None
        context.unavailable.setdefault("geometry", REPAIR_UNREAD)
        if context.model_3mf is not None:
            context.model_3mf = None
            context.unavailable.setdefault("output", REPAIR_UNREAD)
        return
    context.mesh = "repaired"
    _as_found_dropped(context)
    context.unavailable.pop("geometry", None)
    try:
        context.geometry = await _analysed(
            checked.repaired, context.request.plate_id, warnings, library, geometry_wait
        )
        context.geometry_pending = context.geometry is None
        if context.geometry is None:
            context.unavailable["geometry"] = GEOMETRY_PENDING
    except NoSuchPlateError as error:
        context.geometry = None
        context.unavailable["geometry"] = str(error)
    except (ValueError, KeyError, MemoryError, zipfile.BadZipFile, ET.ParseError) as error:
        context.geometry = None
        context.unavailable["geometry"] = f"the repaired 3MF cannot be analysed: {error}"
    if context.model_3mf is not None:
        path = await asyncio.to_thread(_as_file, checked.repaired)
        stack.callback(path.unlink, missing_ok=True)
        context.model_3mf = path
