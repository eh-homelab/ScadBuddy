"""The background mesh check of each saved output (#10216): `RenderChecks`.

When an output is saved the API hears ``output.created`` (:func:`listen_for_outputs`)
and checks the output's model file off every request:

- The measuring is the Standalone Activity `workflows/mesh_check.py`
  `MESH_CHECK_ACTIVITY` on the render worker, one run per file and analysis version,
  which reads the file through a transfer URL (`slicing/transfer.py`). With no content
  store (``store_backend`` local) there is no render worker to read it, and the API
  measures the file itself, as the print dialog's first read did before.
- Each plate's analysis is kept where the print dialog reads it
  (`OutputStore.keep_geometry`, the ``output_derived`` rows of `OutputStore.geometry`),
  so `POST /analyzers/run` and the print check do not measure the file again.
- The mesh rules that need no print choices (:data:`MESH_RULES`) judge each plate, with
  the analyzer decisions applied. The verdict is one row of `render_checks` per file
  (`store.py`), and an ``open`` one is announced as ``needs_you.changed`` of
  ``mesh_checks``: the notice.

Every step can be made again. A second check of a file inserts no row and sends no
notice; a check that a restart or a Temporal error left ``pending`` is run again by the
sweep, which joins the file's run or reads its result."""

from __future__ import annotations

import asyncio
import contextlib
import logging
import zipfile
from collections.abc import Callable, Coroutine, Iterable, Sequence
from datetime import UTC, datetime, timedelta
from functools import partial
from typing import Any

from temporalio.client import ActivityExecutionStatus, ActivityFailureError, Client
from temporalio.common import ActivityIDConflictPolicy, ActivityIDReusePolicy
from temporalio.exceptions import ActivityAlreadyStartedError
from temporalio.service import RPCError, RPCStatusCode

from scadbuddy.analyzers import builtin
from scadbuddy.analyzers.context import AnalysisContext, AnalysisRequest
from scadbuddy.analyzers.decisions import DecisionStore
from scadbuddy.analyzers.model import Analyzer
from scadbuddy.analyzers.runner import AnalysisReport, Detail, build_report
from scadbuddy.core.events import (
    BusResync,
    Event,
    EventBus,
    NeedsYouChanged,
    OutputEvent,
    emit,
)
from scadbuddy.library.outputs import (
    OutputBytesLostError,
    OutputMeta,
    OutputNotFoundError,
    OutputStore,
)
from scadbuddy.library.settings_store import (
    RENDER_MESH_CHECK,
    RENDER_MESH_CHECK_SEVERITY,
    SettingsStore,
)
from scadbuddy.render.geometry import ANALYSIS_VERSION, GeometryAnalysis, NoSuchPlateError
from scadbuddy.render_checks.store import (
    NOT_COUNTED,
    RANK,
    CheckSeverity,
    RenderCheck,
    RenderCheckStore,
    Verdict,
)
from scadbuddy.slicing.transfer import Transfers
from scadbuddy.store.content_models import BlobMissingError
from scadbuddy.workflows.mesh_check import (
    HEARTBEAT_TIMEOUT,
    MESH_CHECK_ACTIVITY,
    RETRY,
    SCHEDULE_TO_CLOSE,
    START_TO_CLOSE,
    MeshCheckInput,
    MeshCheckOutput,
    mesh_check_id,
)
from scadbuddy.workflows.mesh_repair import mesh_repair_queue

logger = logging.getLogger(__name__)

#: The mesh rules that need the file's geometry and no print choice: non-manifold
#: parts, colour split fallbacks, a part off the bed, a start in mid-air and pieces too
#: small to print. SB1003 (weak joints) is left out: it reads the model's scene.
MESH_RULES: frozenset[str] = frozenset({"SB1001", "SB1002", "SB1004", "SB1005", "SB1006"})
#: The `render_checks` version. After a deploy raises it, the sweep checks again each
#: file that has a check of an older version only (`RenderCheckStore.older_only`); until
#: that check ends with a verdict, the file's newest verdict of an older version is read
#: in its place (`render_checks/store.py`).
VERSION = str(ANALYSIS_VERSION)
#: A check left pending longer than this has no process behind it (the activity itself
#: may still run: the sweep joins it).
LEFT_PENDING = timedelta(minutes=5)
#: How far back the sweep looks for a saved output whose event was not heard.
MISSED_SINCE = timedelta(hours=1)
SWEEP_LIMIT = 50
#: A check that failed is begun again (by the sweep, which the housekeeping runs every
#: `workflows/housekeeping.py` `PRUNE_INTERVAL`, or when its file is saved again) once
#: this long has passed, until it was begun this many times.
RETRY_FAILED_AFTER = timedelta(minutes=10)
FAILED_ATTEMPTS = 3
#: How many of a sweep's checks run at a time.
SWEEP_CONCURRENCY = 4
#: The ``detail`` of a check whose worker answered at another analysis version. It
#: does not use up :data:`FAILED_ATTEMPTS` (`render_checks/store.py` `NOT_COUNTED`): a
#: slow rollout leaves no file unchecked.
VERSION_MISMATCH = NOT_COUNTED[0]
#: How many times a :data:`VERSION_MISMATCH` check is begun again: a day of
#: :data:`RETRY_FAILED_AFTER`, far longer than a rollout. A worker that stays on another
#: version past it leaves the check failed, and the last one logs an error (#10256).
MISMATCH_ATTEMPTS = 144


class WorkerVersionError(Exception):
    """The render worker measured the file at another `ANALYSIS_VERSION` than this
    process's: the two roll out apart."""


#: The waits before a check that raised (Temporal or the database did not answer) is
#: tried again in this process.
RETRY_DELAYS: tuple[float, ...] = (5.0, 30.0, 120.0)
#: The most notices one list read answers.
LIST_LIMIT = 100


def mesh_analyzers() -> Sequence[Analyzer]:
    """:data:`MESH_RULES` of the bundled set, read at call time."""
    return [rule for rule in builtin.BUILTIN if rule.id in MESH_RULES]


def _verdict(reports: Sequence[AnalysisReport], least: CheckSeverity) -> Verdict:
    """What ``reports`` (one per plate, in plate order) come to: ``open`` when a plate
    has an open finding at ``least`` severity or above."""
    errors = sum(report.summary.errors for report in reports)
    warnings = sum(report.summary.warnings for report in reports)
    suggestions = sum(report.summary.suggestions for report in reports)
    counts = {"error": errors, "warning": warnings, "info": suggestions}
    counted = RANK[: RANK.index(least) + 1]
    severity = next((rank for rank in RANK if counts[rank]), None)
    plate = 1
    for index, report in enumerate(reports, start=1):
        summary = report.summary
        per_plate = {
            "error": summary.errors,
            "warning": summary.warnings,
            "info": summary.suggestions,
        }
        if any(per_plate[rank] for rank in counted):
            plate = index
            break
    return Verdict(
        state="open" if any(counts[rank] for rank in counted) else "clean",
        severity=severity,
        errors=errors,
        warnings=warnings,
        suggestions=suggestions,
        plate=plate,
    )


class RenderChecks:
    def __init__(
        self,
        store: RenderCheckStore,
        outputs: OutputStore,
        decisions: Callable[[], DecisionStore],
        settings: SettingsStore,
        events: EventBus,
        *,
        transfers: Callable[[], Transfers | None],
        temporal: Callable[[], Client],
        render_queue: str,
    ) -> None:
        self.store = store
        self._outputs = outputs
        self._decisions = decisions
        self._settings = settings
        self._events = events
        #: Answers ``None`` with no content store: the API measures the file itself.
        self._transfers = transfers
        self._temporal = temporal
        self._queue = mesh_repair_queue(render_queue)
        #: The sweep `sweep_soon` runs in this process, and whether it was asked for
        #: again while it ran.
        self._sweeping: asyncio.Task[None] | None = None
        self._again = False
        self._stopped = False

    # -- measuring ---------------------------------------------------------------

    def _cached(self, output_id: str) -> list[GeometryAnalysis] | None:
        """Every plate's kept analysis, or ``None`` when one is missing. Blocking."""
        first = self._outputs.cached_geometry(output_id, 1)
        if first is None:
            return None
        found = [first]
        for plate in range(2, first.plates + 1):
            more = self._outputs.cached_geometry(output_id, plate)
            if more is None:
                return None
            found.append(more)
        return found

    async def _on_worker(
        self, transfers: Transfers, key: str, sha256: str, warnings: list[str]
    ) -> MeshCheckOutput:
        """The result of the file's run on the render worker: a run that still runs is
        joined, one that ended well at this process's analysis version is read, and
        otherwise one is started (a run that a worker of another build answered is made
        again)."""
        run_id = mesh_check_id(sha256, ANALYSIS_VERSION)
        client = self._temporal()
        handle = client.get_activity_handle(run_id, result_type=MeshCheckOutput)
        try:
            described = await handle.describe()
        except RPCError as error:
            if error.status is not RPCStatusCode.NOT_FOUND:
                raise
        else:
            if described.status in (
                ActivityExecutionStatus.RUNNING,
                ActivityExecutionStatus.PAUSED,
                ActivityExecutionStatus.COMPLETED,
            ):
                output: MeshCheckOutput = await handle.result()
                completed = described.status is ActivityExecutionStatus.COMPLETED
                if not completed or output.version == ANALYSIS_VERSION:
                    return output
        try:
            handle = await client.start_activity(
                MESH_CHECK_ACTIVITY,
                MeshCheckInput(source=await transfers.mint_get(key), warnings=warnings),
                id=run_id,
                task_queue=self._queue,
                result_type=MeshCheckOutput,
                schedule_to_close_timeout=SCHEDULE_TO_CLOSE,
                start_to_close_timeout=START_TO_CLOSE,
                heartbeat_timeout=HEARTBEAT_TIMEOUT,
                retry_policy=RETRY,
                id_conflict_policy=ActivityIDConflictPolicy.USE_EXISTING,
                # A run that failed, or whose record Temporal dropped, is made again.
                id_reuse_policy=ActivityIDReusePolicy.ALLOW_DUPLICATE,
                summary=f"check the mesh of {sha256[:12]}",
            )
        except ActivityAlreadyStartedError:
            handle = client.get_activity_handle(run_id, result_type=MeshCheckOutput)
        started: MeshCheckOutput = await handle.result()
        return started

    async def _measured(self, meta: OutputMeta, sha256: str) -> list[GeometryAnalysis] | None:
        """Every plate's analysis of the output's model, kept for the print dialog.
        ``None`` when the analyses are too large to carry (`MeshCheckOutput.too_large`):
        nothing is kept, and the dialog measures the file itself. Raises
        `WorkerVersionError` when the worker answered at another analysis version."""
        cached = await asyncio.to_thread(self._cached, meta.id)
        if cached is not None:
            return cached
        transfers = self._transfers()
        if transfers is None:
            first = await self._outputs.geometry(meta.id, 1)
            return [
                first,
                *[
                    await self._outputs.geometry(meta.id, plate)
                    for plate in range(2, first.plates + 1)
                ],
            ]
        key = await asyncio.to_thread(self._outputs.model_key, meta.id)
        if key is None:
            raise FileNotFoundError(f"output {meta.id} has no model file")
        output = await self._on_worker(transfers, key, sha256, list(meta.warnings))
        if output.version != ANALYSIS_VERSION:
            raise WorkerVersionError(f"the worker measured at version {output.version}")
        if output.too_large:
            return None
        analyses = [GeometryAnalysis.model_validate(each) for each in output.plates]
        for analysis in analyses:
            await asyncio.to_thread(self._outputs.keep_geometry, meta.id, analysis, sha256)
        return analyses

    # -- judging -----------------------------------------------------------------

    def _report(
        self, meta: OutputMeta, analysis: GeometryAnalysis, detail: Detail
    ) -> AnalysisReport:
        """The mesh rules' report of one plate, with the decisions applied. Blocking."""
        context = AnalysisContext(
            slug=meta.slug,
            params=self._outputs.params(meta.id),
            request=AnalysisRequest(plate_id=analysis.plate),
            output=meta,
            geometry=analysis,
        )
        decisions = self._decisions().list(scopes=context.scopes())
        return build_report(context, decisions, detail=detail, analyzers=mesh_analyzers())

    # -- the check ---------------------------------------------------------------

    async def check(self, output_id: str) -> None:
        """Check the output's model file, once per file. Never raises: a failure is
        logged, and recorded when it is the file's own."""
        for delay in (*RETRY_DELAYS, None):
            try:
                await self._check(output_id)
            except asyncio.CancelledError:
                raise
            except Exception:
                # The row stays pending: after the last try the sweep runs the check again.
                logger.exception("could not check an output's mesh", extra={"output": output_id})
                if delay is None:
                    return
                await asyncio.sleep(delay)
            else:
                return

    async def _check(self, output_id: str) -> None:
        if not await asyncio.to_thread(self._settings.get, RENDER_MESH_CHECK):
            return
        try:
            meta = await asyncio.to_thread(self._outputs.get, output_id)
        except OutputNotFoundError:
            return
        sha256 = await asyncio.to_thread(self._outputs.model_sha, output_id)
        if sha256 is None:
            return
        await asyncio.to_thread(
            partial(
                self.store.begin,
                sha256,
                VERSION,
                output_id,
                retry_after=RETRY_FAILED_AFTER,
                attempts=FAILED_ATTEMPTS,
                mismatch_attempts=MISMATCH_ATTEMPTS,
            )
        )
        # A row that is already ended stays as it is (`finish` changes a pending row
        # only). The file is measured all the same when this output has no kept
        # analysis: the print dialog reads it from there.
        try:
            analyses = await self._measured(meta, sha256)
        except WorkerVersionError as mismatch:
            # Begun again later (`RETRY_FAILED_AFTER`), when the rollout has ended, at most
            # `MISMATCH_ATTEMPTS` times. Each one is logged: a worker that stays on another
            # version shows as this line repeating, and then as the error below, which only
            # the check that ended the row at the ceiling logs: a later check of the same
            # file (a second output of it) ends nothing.
            logger.warning(
                "a mesh check waits for a render worker at analysis version %s: %s",
                ANALYSIS_VERSION,
                mismatch,
                extra={"output": output_id},
            )
            ended = await self._end(sha256, Verdict(state="failed", detail=VERSION_MISMATCH))
            tried = await asyncio.to_thread(self.store.mismatch_attempts, sha256, VERSION)
            if ended and tried >= MISMATCH_ATTEMPTS:
                logger.error(
                    "a mesh check is not begun again: no render worker answered at "
                    "analysis version %s in %d tries",
                    ANALYSIS_VERSION,
                    tried + 1,
                    extra={"output": output_id},
                )
            return
        except ActivityFailureError as failed:
            await self._end(sha256, Verdict(state="failed", detail=_cause(failed)))
            return
        except (
            FileNotFoundError,
            OutputBytesLostError,
            BlobMissingError,
            NoSuchPlateError,
            ValueError,
            zipfile.BadZipFile,
        ) as error:
            await self._end(sha256, Verdict(state="failed", detail=type(error).__name__))
            return
        if analyses is None:
            await self._end(sha256, Verdict(state="failed", detail="too_large"))
            return
        reports = [
            await asyncio.to_thread(self._report, meta, analysis, "simple") for analysis in analyses
        ]
        least = await asyncio.to_thread(self._settings.get, RENDER_MESH_CHECK_SEVERITY)
        await self._end(sha256, _verdict(reports, least))

    async def _end(self, sha256: str, verdict: Verdict) -> bool:
        """Whether this write ended the check (`finish` changes a pending row only)."""
        ended = await asyncio.to_thread(self.store.finish, sha256, VERSION, verdict)
        # Only the write that ended the check announces it, and only when the notices
        # listed changed: one notice per file.
        if ended is not None and ended.listed:
            emit(self._events, NeedsYouChanged(source="mesh_checks"))
        return ended is not None

    async def adopt(self) -> None:
        """Give each check whose output was deleted another output of the same file
        (`RenderCheckStore.adopt`), and say so when a notice has one again."""
        if await asyncio.to_thread(self.store.adopt):
            emit(self._events, NeedsYouChanged(source="mesh_checks"))

    async def _check_all(self, output_ids: Iterable[str]) -> None:
        """`check` each output, :data:`SWEEP_CONCURRENCY` at a time: one check that
        waits out its retries does not hold the others."""
        slots = asyncio.Semaphore(SWEEP_CONCURRENCY)

        async def one(output_id: str) -> None:
            async with slots:
                await self.check(output_id)

        await asyncio.gather(*(one(output_id) for output_id in output_ids))

    async def sweep(self) -> None:
        """Check every output saved lately (:data:`MISSED_SINCE`) that no check names,
        run again each check left pending (:data:`LEFT_PENDING`) and each failed one
        that may be begun again (:data:`RETRY_FAILED_AFTER`), then check again each file
        checked at an older analysis version only. The cheap passes come first: after a
        bump the last one may take long. Nothing while the check is off. Each replica
        sweeps: a check begun twice inserts one row and joins one run."""
        if not await asyncio.to_thread(self._settings.get, RENDER_MESH_CHECK):
            return
        await self.adopt()
        # Page by page: an output with no check to make (no model file, or a file
        # another output names) stays in the pages and must not hide a later one.
        after: tuple[datetime, str] | None = None
        while True:
            page = await asyncio.to_thread(self.store.missed, MISSED_SINCE, after, SWEEP_LIMIT)
            await self._check_all(output_id for _, output_id in page)
            if len(page) < SWEEP_LIMIT:
                break
            after = page[-1]
        # The files' passes page by sha256: a file whose check stays as it was (it raised
        # before it began, or another replica holds it) stays in the pages and must not
        # hide a later one, and a file is checked once per pass.
        await self._each_page(
            partial(self.store.left_pending, VERSION, LEFT_PENDING),
            partial(
                self.store.failed,
                VERSION,
                RETRY_FAILED_AFTER,
                FAILED_ATTEMPTS,
                MISMATCH_ATTEMPTS,
            ),
        )
        older = await self._each_page(partial(self.store.older_only, VERSION))
        # The count is of the files the pass listed, not of the checks it began: a file
        # that stays checked at an older version only (its check raises before it
        # begins) is counted again on every tick.
        if older:
            logger.info(
                "the mesh checks' sweep listed %d file(s) checked at an older analysis "
                "version only",
                older,
                extra={"files": older, "analysis_version": VERSION},
            )

    async def _each_page(self, *passes: Callable[[str, int], list[tuple[str, str]]]) -> int:
        """Check the outputs of every page of each pass in turn, :data:`SWEEP_LIMIT` files
        a page; how many files the pages listed."""
        listed = 0
        for read in passes:
            last = ""
            while True:
                page = await asyncio.to_thread(read, last, SWEEP_LIMIT)
                listed += len(page)
                await self._check_all(output_id for _, output_id in page)
                if len(page) < SWEEP_LIMIT:
                    break
                last = page[-1][0]
        return listed

    def sweep_soon(self) -> None:
        """Run `sweep` in this process, off the caller: at the start, on each
        ``bus.resync`` and on each housekeeping tick (`main._sweep_mesh_checks`). While
        one runs, the next runs once it ends, so what a caller asks for is swept and a
        process runs one sweep at a time. Nothing once `stop_sweeping` has run. Call it on
        the event loop."""
        if self._stopped:
            return
        if self._sweeping is not None and not self._sweeping.done():
            self._again = True
            return
        self._sweeping = asyncio.get_running_loop().create_task(self._sweeps())

    async def _sweeps(self) -> None:
        while True:
            self._again = False
            try:
                await self.sweep()
            except asyncio.CancelledError:
                raise
            except Exception:
                logger.exception("could not sweep the mesh checks")
            if not self._again:
                return

    async def stop_sweeping(self) -> None:
        """Cancel the sweep `sweep_soon` runs, and start none after it (the process is
        stopping: a housekeeping tick can still land before the library worker stops). Its
        checks stay pending, and the sweep of the next start runs them again."""
        self._stopped = True
        running, self._sweeping = self._sweeping, None
        if running is not None:
            running.cancel()
            await asyncio.gather(running, return_exceptions=True)

    # -- reads -------------------------------------------------------------------

    async def of_output(self, output_id: str) -> RenderCheck | None:
        """The check of the output's model file, named by this output (or, until the
        check at this analysis version ends with a verdict, its newest verdict of an
        older one: `RenderCheck.older_analysis`); ``None`` when it has none. An output
        saved less than :data:`LEFT_PENDING` ago whose check has no row yet reads as
        ``pending`` while the check is on: its ``output.created`` is still on its way to
        `listen_for_outputs`. Raises `OutputNotFoundError`."""
        meta = await asyncio.to_thread(self._outputs.get, output_id)
        sha256 = await asyncio.to_thread(self._outputs.model_sha, output_id)
        if sha256 is None:
            return None
        found = await asyncio.to_thread(self.store.of_file, sha256, VERSION, output_id)
        if found is not None or datetime.now(UTC) - meta.created_at >= LEFT_PENDING:
            return found
        if not await asyncio.to_thread(self._settings.get, RENDER_MESH_CHECK):
            return None
        return RenderCheck(
            sha256=sha256,
            output_id=meta.id,
            slug=meta.slug,
            name=meta.name,
            state="pending",
            created_at=meta.created_at,
        )

    async def report(
        self, output_id: str, plate: int, detail: Detail = "simple"
    ) -> AnalysisReport | None:
        """The mesh rules' report of one plate as it is now (the decisions read now),
        from the kept analysis; ``None`` when that plate has none kept. Raises
        `OutputNotFoundError`."""
        meta = await asyncio.to_thread(self._outputs.get, output_id)
        analysis = await asyncio.to_thread(self._outputs.cached_geometry, output_id, plate)
        if analysis is None:
            return None
        return await asyncio.to_thread(self._report, meta, analysis, detail)

    async def dismiss(self, output_id: str) -> bool:
        """Close the notice of the output's model file, the one `of_output` reads (an
        older analysis's included). False when none waits. Raises
        `OutputNotFoundError`."""
        await asyncio.to_thread(self._outputs.get, output_id)
        sha256 = await asyncio.to_thread(self._outputs.model_sha, output_id)
        if sha256 is None:
            return False
        closed = await asyncio.to_thread(self.store.dismiss, sha256, VERSION)
        if closed:
            emit(self._events, NeedsYouChanged(source="mesh_checks"))
        return closed


def _cause(failed: ActivityFailureError) -> str:
    cause = failed.__cause__
    return type(cause).__name__ if cause is not None else "ActivityFailureError"


def listen_for_outputs(
    events: EventBus, checks: RenderChecks
) -> Callable[[], Coroutine[Any, Any, None]]:
    """Check each output whose ``output.created`` is heard, off the listener's thread,
    after one sweep, and sweep again on each ``bus.resync`` (`RenderChecks.sweep_soon`).
    Every replica hears the event; each joins the file's one run. Returns the remover,
    which stops hearing events and cancels the checks and the sweep in flight (the sweep
    of the next start runs them)."""
    loop = asyncio.get_running_loop()
    pending: set[asyncio.Task[None]] = set()
    stopped = False

    def sweep() -> None:
        if not stopped:
            checks.sweep_soon()

    async def adopt() -> None:
        try:
            await checks.adopt()
        except Exception:
            logger.exception("could not give a mesh check another output")

    def schedule(work: Coroutine[Any, Any, None]) -> None:
        if stopped:
            work.close()
            return
        task = loop.create_task(work)
        pending.add(task)
        task.add_done_callback(pending.discard)

    def on_event(event: Event) -> None:
        if isinstance(event, OutputEvent) and event.kind == "output.created":
            output_id = event.output_id
            with contextlib.suppress(RuntimeError):
                loop.call_soon_threadsafe(lambda: schedule(checks.check(output_id)))
        elif isinstance(event, OutputEvent) and event.kind == "output.deleted":
            # A check that named the deleted output takes another output of its file.
            with contextlib.suppress(RuntimeError):
                loop.call_soon_threadsafe(lambda: schedule(adopt()))
        elif isinstance(event, BusResync):
            # Events were lost: an output saved meanwhile is found by its row.
            with contextlib.suppress(RuntimeError):
                loop.call_soon_threadsafe(sweep)

    remove_listener = events.add_listener(on_event)
    sweep()

    async def remove() -> None:
        nonlocal stopped
        stopped = True
        remove_listener()
        for task in list(pending):
            task.cancel()
        await asyncio.gather(*pending, checks.stop_sweeping(), return_exceptions=True)

    return remove
