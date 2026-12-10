"""The mesh a print's checks judge when the print repairs it (#10191).

With "Repair the mesh" on (`PrintRunRequest.repair_mesh`), the print slices a repaired
copy of the file (`render/repair.py`). :func:`judge_repaired` then gives the analyzers
that copy: the same repair the print check reports and the send slices
(`bambuddy/print_run.py` `check_repair`), measured as the stored file is
(`render/geometry.py` `analyze_3mf`). `AnalysisContext.mesh` says which mesh the
context holds, and the report carries it as `AnalysisReport.mesh`.

The repaired file's analysis is kept in this process by the repaired bytes' sha256, the
plate and the render's warnings (:data:`_KEPT`); the stored file's analysis
(`OutputStore.geometry`) is never written over.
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
from pathlib import Path
from xml.etree import ElementTree as ET

from scadbuddy.analyzers.context import AnalysisContext
from scadbuddy.bambuddy.client import BambuddyClient
from scadbuddy.bambuddy.print_run import check_repair
from scadbuddy.bambuddy.print_source import PrintSource
from scadbuddy.render.geometry import GeometryAnalysis, NoSuchPlateError, analyze_3mf

#: Why the mesh checks did not run while the file's repair runs.
REPAIR_PENDING = "the mesh repair is still running; the mesh checks read the repaired mesh"
#: Why the mesh checks did not run for a repaired file too large to keep
#: (`render/repair.py` `REPAIRED_LARGEST`): the check has its report and not its bytes.
REPAIR_UNREAD = (
    "the repaired file is too large to keep for the mesh checks; the print repairs the file again"
)

#: The repaired files' analyses this process keeps, newest last.
KEPT_ANALYSES = 16
_Key = tuple[str, int, tuple[str, ...]]
_KEPT: OrderedDict[_Key, GeometryAnalysis] = OrderedDict()
_RUNNING: dict[_Key, threading.Lock] = {}
_LOCK = threading.Lock()


def forget_analyses() -> None:
    """Drop every kept analysis of a repaired file."""
    with _LOCK:
        _KEPT.clear()


def _measured(repaired: bytes, plate: int, warnings: Sequence[str]) -> GeometryAnalysis:
    """The analysis of ``plate`` of the repaired file, measured once per file in this
    process: a second caller waits for the first one's run. Blocking."""
    key: _Key = (hashlib.sha256(repaired).hexdigest(), plate, tuple(warnings))
    with _LOCK:
        running = _RUNNING.setdefault(key, threading.Lock())
    try:
        with running:
            with _LOCK:
                kept = _KEPT.get(key)
                if kept is not None:
                    _KEPT.move_to_end(key)
                    return kept
            analysis = analyze_3mf(io.BytesIO(repaired), warnings=warnings, plate=plate)
            with _LOCK:
                _KEPT[key] = analysis
                while len(_KEPT) > KEPT_ANALYSES:
                    _KEPT.popitem(last=False)
            return analysis
    finally:
        with _LOCK:
            if not running.locked():
                _RUNNING.pop(key, None)


def _as_file(repaired: bytes) -> Path:
    """``repaired`` as a temporary file, for the checks that read the 3MF. Blocking."""
    with tempfile.NamedTemporaryFile(suffix=".3mf", delete=False) as held:
        held.write(repaired)
    return Path(held.name)


async def judge_repaired(
    context: AnalysisContext,
    client: BambuddyClient | None,
    source: PrintSource,
    *,
    warnings: Sequence[str] = (),
    wait: bool = False,
    stack: AsyncExitStack,
) -> None:
    """Make ``context`` judge the mesh the print slices, for a request that repairs it.

    Nothing changes for a request that does not ask for the repair, for a sliced file
    and for one with no bytes: the checks judge the file as found. While the repair
    runs, the context has no geometry and says why (:data:`REPAIR_PENDING`), so no
    finding of the unrepaired mesh is reported as the print's; with ``wait`` (a run's
    accepted fixes) the repair is waited for instead. A repaired file is measured as
    the stored one is, and the checks that read the 3MF read the repaired copy, a
    temporary file that ``stack`` removes. A file the repair left as found is judged by
    its own analysis.
    """
    if context.request.repair_mesh is not True:
        return
    checked = await check_repair(client, source, context.request)
    while wait and checked.pending:
        checked = await check_repair(client, source, context.request)
    if checked.pending:
        context.mesh = "repair_pending"
        context.geometry = None
        context.unavailable.setdefault("geometry", REPAIR_PENDING)
        return
    if checked.report is None:
        return
    if not checked.report.changed:
        context.mesh = "repaired"
        return
    if checked.repaired is None:
        context.mesh = "repair_unread"
        context.geometry = None
        context.unavailable.setdefault("geometry", REPAIR_UNREAD)
        return
    context.mesh = "repaired"
    context.unavailable.pop("geometry", None)
    try:
        context.geometry = await asyncio.to_thread(
            _measured, checked.repaired, context.request.plate_id, warnings
        )
    except NoSuchPlateError as error:
        context.geometry = None
        context.unavailable["geometry"] = str(error)
    except (ValueError, KeyError, zipfile.BadZipFile, ET.ParseError) as error:
        context.geometry = None
        context.unavailable["geometry"] = f"the repaired 3MF cannot be analysed: {error}"
    if context.model_3mf is not None:
        path = await asyncio.to_thread(_as_file, checked.repaired)
        stack.callback(path.unlink, missing_ok=True)
        context.model_3mf = path
