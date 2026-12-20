"""Batch print (#2672): one stepped print dialog over several library files.

The batch, each file's choices and the step in view live in Postgres
(:mod:`scadbuddy.batches.store`), so a reload mid-batch resumes where it was left.
Queue all runs as scadbuddy-core's workflow ``PrintBatch`` (#9479,
:mod:`scadbuddy.batches.queue`), which starts each chosen file's ordinary library run
(``start_library_run``, as ``POST /print/library/{file_id}/run`` does) in turn through
this module's steps, so every refusal and every queue rule is the single-file print's,
and records what happened to each.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
from dataclasses import dataclass
from datetime import timedelta
from typing import Annotated

from fastapi import APIRouter, Path, Response, status
from pydantic import BaseModel, Field
from temporalio.service import RPCError

from scadbuddy.activity.component import ActivityComponent
from scadbuddy.api.accepted_fixes import Amend, Fixes
from scadbuddy.api.deps import PrintCommands, PrintRunsDep, StateDep
from scadbuddy.api.library_print import choices_file, start_library_run
from scadbuddy.api.operations import MAY_HAVE_STARTED, temporal_unavailable
from scadbuddy.api.printing import printer_keys
from scadbuddy.bambuddy.print_run import DISAGREEING_PRINTER_PROBLEM
from scadbuddy.bambuddy.runs import PrintRun, PrintRunStore
from scadbuddy.bambuddy.uploads import BambuddyUploadStore
from scadbuddy.batches.component import PrintBatchesDep
from scadbuddy.batches.queue import queue_state, queueing, start_queue
from scadbuddy.batches.store import (
    BatchChoice,
    BatchItem,
    BatchOutcome,
    NewBatchFile,
    PrintBatch,
    PrintBatchStore,
)
from scadbuddy.core.paths import DataPaths
from scadbuddy.core.problems import ApiError
from scadbuddy.library.settings_store import SettingsStore
from scadbuddy.print_library.component import PrintLibrary
from scadbuddy.print_library.reads import LibraryReads
from scadbuddy.printers.component import Printers
from scadbuddy.render.read_budget import ReadBudget
from scadbuddy.store.download_cache import DownloadCache

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/print/batches", tags=["print"])

#: Most files one batch takes: each is a step a person walks through.
MAX_BATCH_FILES = 50

BatchIdPath = Annotated[str, Path(min_length=1, max_length=64)]
PositionPath = Annotated[int, Path(ge=0)]


class NewBatch(BaseModel):
    files: list[NewBatchFile] = Field(min_length=1, max_length=MAX_BATCH_FILES)


class BatchStep(BaseModel):
    step: int = Field(ge=0)


async def _batch(store: PrintBatchStore, batch_id: str, *, touch: bool = False) -> PrintBatch:
    batch = await store.get(batch_id, touch=touch)
    if batch is None:
        raise ApiError(status.HTTP_404_NOT_FOUND, "There is no such batch print.")
    return batch


def _item(batch: PrintBatch, position: int) -> BatchItem:
    for item in batch.items:
        if item.position == position:
            return item
    raise ApiError(status.HTTP_404_NOT_FOUND, "The batch print has no such file.")


def _settled(batch: PrintBatch) -> bool:
    """Whether Queue all has nothing left to do: every file kept has a started run."""
    return all(
        item.outcome is not None and item.outcome.status == "started"
        for item in batch.items
        if not (item.skipped or item.removed)
    )


CHANGE_REFUSED = "This file's print has started, or may have, so its choices cannot change."


def _changeable(item: BatchItem) -> None:
    """A started run is Bambuddy's now, and a pending one may be: changing its choices
    would send another request and could print the file twice."""
    if item.outcome is not None and item.outcome.status in ("started", "pending"):
        raise ApiError(status.HTTP_409_CONFLICT, CHANGE_REFUSED)


async def _read_runs(
    batches: PrintBatchStore, runs: PrintRunStore, batch: PrintBatch
) -> PrintBatch:
    """A started file whose run then failed (a slice or an upload, after the 202) is
    ``failed``: it can be edited and sent again, as a new run (#2718 review). A run that
    failed after it tried to queue (``may_have_queued``) stays started, as it may be on
    Bambuddy's queue, and sending it again could print it twice."""
    started = {
        item.position: item.outcome.run_id
        for item in batch.items
        if item.outcome is not None
        and item.outcome.status == "started"
        and item.outcome.run_id is not None
    }
    # One read for every started run, not one each (#2718 review).
    read = await runs.get_many(list(started.values()))
    changed = False
    for item in batch.items:
        outcome = item.outcome
        if item.position not in started or outcome is None:
            continue
        run = read.get(started[item.position])
        if run is None or run.status != "failed" or run.may_have_queued:
            continue
        failed = BatchOutcome(
            status="failed",
            run_id=outcome.run_id,
            detail=run.error.detail if run.error is not None else None,
            attempt=outcome.attempt,
        )
        # The batch may be queued already (every run had its 202): open it again, so
        # the file can be edited and sent again (#2718 review).
        changed |= await batches.record_outcome(
            batch.id, item.position, failed, if_unchanged=item, reopen=True
        )
    return await _batch(batches, batch.id) if changed else batch


def _step(batch: PrintBatch, step: int, *, removing: int | None = None) -> None:
    """A step the dialog can show: a kept file's, or the review's (the file count). A
    removed file's step is not on the strip, so it is refused (#2718 review), and so is
    the step of the file this write removes."""
    if step == len(batch.items):
        return
    item = next((i for i in batch.items if i.position == step), None)
    if item is None or item.removed or step == removing:
        raise ApiError(status.HTTP_422_UNPROCESSABLE_CONTENT, "The batch print has no such step.")


def _open(batch: PrintBatch) -> None:
    if batch.status != "open":
        raise ApiError(
            status.HTTP_409_CONFLICT, "This batch print is queued already, so it cannot change."
        )


@router.post(
    "",
    response_model=PrintBatch,
    status_code=status.HTTP_201_CREATED,
    summary="Start a batch print of library files",
)
async def post_batch(body: NewBatch, batches: PrintBatchesDep) -> PrintBatch:
    """A batch over ``files``, in that order, opened on the first file's step."""
    ids = [file.library_file_id for file in body.files]
    if len(set(ids)) != len(ids):
        raise ApiError(status.HTTP_422_UNPROCESSABLE_CONTENT, "A file is in the batch twice.")
    return await batches.create(body.files)


@router.get(
    "",
    response_model=list[PrintBatch],
    summary="Batch prints kept with a file still being checked",
)
async def get_pending_batches(batches: PrintBatchesDep) -> list[PrintBatch]:
    """Every open batch with a ``pending`` file, newest first. One closed while a file
    was still being checked is kept, so its Queue all follows that run rather than a new
    batch queueing the file twice; the Library offers these again (#2718 review)."""
    return await batches.with_pending()


@router.get("/{batch_id}", response_model=PrintBatch, summary="A batch print, to resume it")
async def get_batch(
    batch_id: BatchIdPath, batches: PrintBatchesDep, runs: PrintRunsDep
) -> PrintBatch:
    # An unknown id is a 404 before Temporal is asked (#10943).
    await _batch(batches, batch_id)
    # The workflow's state before the batch: a workflow that has closed has committed its
    # last write, so the batch read after it shows what Queue all did. The batch read
    # first could be from before that write, answered as ended (#10929).
    state = await queue_state(runs.client, batch_id)
    # A read keeps the batch from the prune, as a change does (#2718 review).
    batch = await _read_runs(batches, runs.store, await _batch(batches, batch_id, touch=True))
    return batch.model_copy(update={"queueing": queueing(state)})


@router.put("/{batch_id}/step", response_model=PrintBatch, summary="The step a batch print shows")
async def put_batch_step(
    batch_id: BatchIdPath, body: BatchStep, batches: PrintBatchesDep
) -> PrintBatch:
    """The step in view: a file's position, or the file count for the review. A queued
    batch's step no longer moves, as its files no longer change."""
    batch = await _batch(batches, batch_id)
    _open(batch)
    _step(batch, body.step)
    updated = await batches.set_step(batch_id, body.step)
    if updated is None:
        # Queued (or gone) since it was read: its step holds, as `_open` says (#3798).
        _open(await _batch(batches, batch_id))
        raise ApiError(status.HTTP_409_CONFLICT, "This batch print changed; open it again.")
    return updated


@router.put(
    "/{batch_id}/items/{position}",
    response_model=PrintBatch,
    summary="One file's choices in a batch print",
)
async def put_batch_item(
    batch_id: BatchIdPath,
    position: PositionPath,
    body: BatchChoice,
    batches: PrintBatchesDep,
    runs: PrintRunsDep,
) -> PrintBatch:
    """What the file's step chose (the run request it would send), or that it is skipped
    or removed, and with ``step`` the step to show next, in the same write. Nothing is
    checked or queued here: Queue all runs each file's own print."""
    batch = await _read_runs(batches, runs.store, await _batch(batches, batch_id))
    _open(batch)
    _changeable(_item(batch, position))
    if body.step is not None:
        _step(batch, body.step, removing=position if body.removed else None)
    updated = await batches.choose(batch_id, position, body)
    if updated is None:
        # Queue all marked it pending, or started it, since the read above.
        raise ApiError(status.HTTP_409_CONFLICT, CHANGE_REFUSED)
    return updated


@router.post(
    "/{batch_id}/queue",
    response_model=PrintBatch,
    status_code=status.HTTP_202_ACCEPTED,
    responses={
        status.HTTP_200_OK: {
            "model": PrintBatch,
            "description": "Every file kept has a started run already: the batch, queued, "
            "and no workflow started.",
        }
    },
    summary="Queue every chosen file of a batch print",
)
async def post_batch_queue(
    batch_id: BatchIdPath,
    response: Response,
    batches: PrintBatchesDep,
    runs: PrintRunsDep,
    state: StateDep,
) -> PrintBatch:
    """Starts Queue all as core's workflow ``PrintBatch`` (#9479), ``print-batch-<batch
    id>``, and answers 202 with the batch once it has started, ``queueing`` true. Read
    ``GET /print/batches/{id}`` until ``queueing`` is false. The workflow starts each
    kept file's library run, in order, and records what happened to each: the run it
    started (follow it at ``GET /print/runs/{id}``), the refusal, or that it has no
    choices yet. Skipped and removed files are left out. One file's refusal never stops
    the rest, and it goes on when this request, the tab or the API ends.

    Sent again while the workflow runs, it joins that run, so nothing is queued twice.
    Sent after the run ended, a file whose run started is left as it is, and one whose
    choices are unchanged re-attaches to its run (``batch_request_id``).

    The batch stays open, so it can be sent again and its refused files edited, until
    every file kept has a started run; a run that fails after that opens it again. A
    batch whose kept files have all started answers 200, queued, with no workflow. A
    batch with every file skipped or removed has nothing to queue (422)."""
    batch = await _read_runs(batches, runs.store, await _batch(batches, batch_id))
    if all(item.skipped or item.removed for item in batch.items):
        raise ApiError(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            "Every file is skipped or removed, so there is nothing to queue.",
        )
    if _settled(batch):
        # Queued only if no failed run has reopened it since that read (#2718 review).
        await batches.mark_queued(batch_id)
        response.status_code = status.HTTP_200_OK
        return await _batch(batches, batch_id)
    settings = state.settings
    # Claimed, and committed, before Temporal is called: a delete that read the batch
    # before this claim refuses, and the claim waits for a delete that locked the row
    # first, then finds no batch if it deleted it, so nothing starts (#9737). No pool
    # connection waits on Temporal (#9754).
    claim = await batches.claim_queue(batch_id, QUEUE_UNSURE)
    if claim is None:
        raise ApiError(status.HTTP_404_NOT_FOUND, "There is no such batch print.")
    try:
        await start_queue(
            runs.client,
            batch_id,
            queue=settings.temporal_task_queue_filament_presets,
            library_queue=settings.temporal_task_queue_library,
        )
    except (RPCError, RuntimeError, TimeoutError, ConnectionError):
        # The claim stays unanswered: Temporal may still take this start, so a delete
        # refuses until `QUEUE_UNSURE` has passed, even when a later claim's start is
        # answered (#9754).
        raise temporal_unavailable(
            "a batch print's Queue all",
            "ScadBuddy's background service did not answer, so Queue all did not start."
            " Queue all again.",
            may_have_started=None,
        ) from None
    except BaseException:
        # A cancelled request, or an error no case above names: the start may have
        # reached Temporal, so the claim stays unanswered too, and the log says why a
        # delete answers `batch-queue-starting` meanwhile.
        logger.warning(
            "batch %s: Queue all's start ended unanswered; the batch is kept for %s",
            batch_id,
            QUEUE_UNSURE,
            exc_info=True,
        )
        raise
    try:
        await batches.settle_queue(batch_id, claim)
    except Exception:
        # Temporal took the start, so Queue all runs. The claim stays unanswered, so a
        # delete refuses until `QUEUE_UNSURE` has passed, and after that while Temporal
        # says the workflow runs (`queue_state`). The batch is the one read before the
        # claim: the database has just failed a write (#9924).
        logger.warning(
            "batch %s: Queue all started, but its claim %s was not settled; a delete"
            " refuses the batch for %s",
            batch_id,
            claim,
            QUEUE_UNSURE,
            exc_info=True,
        )
        return batch.model_copy(update={"queueing": True})
    started = await _batch(batches, batch_id)
    return started.model_copy(update={"queueing": True})


#: How long a Queue all start that was not answered may still be taken by Temporal: a
#: delete refuses the batch until then (#9754). A margin over `CALL_TIMEOUT_S`, the
#: start's own bound, not a measured figure.
QUEUE_UNSURE = timedelta(minutes=2)


@dataclass(frozen=True)
class QueueDeps:
    """What Queue all's steps read (#9479): the API's own stores and services, as the
    single print's route takes them, built by ``api/print_batch_activities.py``."""

    batches: PrintBatchStore
    runs: PrintCommands
    activity: ActivityComponent
    store: SettingsStore
    paths: DataPaths
    budget: ReadBudget
    downloads: DownloadCache | None
    library: PrintLibrary
    fixes: Fixes
    #: #9520: where a started file's remembered choices and its printer's plate are kept.
    uploads: BambuddyUploadStore
    printers: Printers


async def plan_queue(deps: QueueDeps, batch_id: str) -> list[int]:
    """The positions Queue all sends, in order: every kept file with no started run. A
    run that failed after its 202 is read first (``_read_runs``), so its file is sent
    again as a new run. Empty for a batch that is gone."""
    batch = await deps.batches.get(batch_id)
    if batch is None:
        return []
    batch = await _read_runs(deps.batches, deps.runs.store, batch)
    return [
        item.position
        for item in batch.items
        if not (item.skipped or item.removed)
        and not (item.outcome is not None and item.outcome.status == "started")
    ]


async def queue_file(deps: QueueDeps, batch_id: str, position: int) -> str | None:
    """One file's step: its library run started and recorded, its refusal, or that it has
    no choices yet. The file's outcome status, or None when there was nothing to do (the
    batch or the file is gone, left out, or changed since it was read).

    Tried again after a failure, it sends the same ``request_id``: a file marked pending
    keeps its attempt, so the try re-attaches to a run the first one started."""
    batch = await deps.batches.get(batch_id)
    item = None if batch is None else next((i for i in batch.items if i.position == position), None)
    if item is None or item.skipped or item.removed:
        return None
    if item.outcome is not None and item.outcome.status == "started":
        return item.outcome.status
    if item.request is None:
        await deps.batches.record_outcome(batch_id, position, UNCHOSEN, if_unchanged=item)
        return UNCHOSEN.status
    attempt = _attempt(item)
    # Pending while it is sent, so a PUT of its choices cannot land under the send: the
    # choices sent are the ones recorded (#2718 review).
    sending = BatchOutcome(status="pending", attempt=attempt)
    if not await deps.batches.record_outcome(batch_id, position, sending, if_unchanged=item):
        return None  # its choices changed since the read: the next Queue all sends them
    outcome = await _queue_one(
        batch_id,
        item,
        attempt,
        deps.runs,
        deps.activity,
        deps.store,
        deps.paths,
        deps.budget,
        deps.downloads,
        await deps.library.serving_native(),
        # The step's accepted analyzer fixes, checked and applied as a single print's.
        amend=deps.fixes.for_library(item.library_file_id),
    )
    if outcome.status == "started":
        # Before the record: a try after a failed record re-attaches to the run and
        # remembers again, which writes the same values.
        await _remember(deps, batch_id, item)
    await deps.batches.record_outcome(batch_id, position, outcome)
    return outcome.status


async def _remember(deps: QueueDeps, batch_id: str, item: BatchItem) -> None:
    """#9520 — what a print remembers once it has started, for a file Queue all started:
    the choices its step saved (``BatchItem.remember``, the dialog's ``PUT
    /print/library/{file_id}/choices`` body) and its printer's plate (``PUT
    /print/printers/{id}/bed-type``). Each is written only over a value remembered before
    the step's choices were saved (``chosen_at``), and is dated ``chosen_at``: a print of
    the file, or on the printer, made since keeps its own, and a printer keeps the plate of
    the batch step saved last (#9762). Best effort, as the dialog's saves are: a failure is
    logged, and the file's run stands."""
    try:
        chosen_at = await deps.batches.chosen_at(batch_id, item.position)
        if item.remember is not None:
            chosen = await choices_file(item.library_file_id, deps.uploads, deps.store)
            # A removed printer leaves every remembered choice (#6106), so a step saved
            # before the removal keeps its other choices only (#9924). The write checks
            # the registry itself (`held_printer`, #9940), so a removal at any moment
            # before it commits leaves no printer.
            await asyncio.to_thread(
                deps.store.set_library_choices,
                chosen,
                item.remember,
                older_than=chosen_at,
                held_printer=True,
            )
        request = item.request
        if request is None or not request.choices.bed_type:
            return
        named = request.printer or (None if request.printer_id is None else str(request.printer_id))
        if named is None:
            return
        keys = await asyncio.to_thread(printer_keys, deps.printers.store, named, forget=False)
        if keys.printer is not None:
            await asyncio.to_thread(
                deps.store.set_printer_bed_type,
                keys.printer,
                request.choices.bed_type,
                older_than=chosen_at,
            )
    except Exception:
        logger.exception("batch file %s: remembering its choices failed", item.position)


async def finish_queue(deps: QueueDeps, batch_id: str) -> bool:
    """Queued once every kept file has a started run; open otherwise, so a refused file can
    be edited and sent again."""
    batch = await deps.batches.get(batch_id)
    if batch is None or not _settled(batch):
        return False
    return await deps.batches.mark_queued(batch_id)


UNCHOSEN = BatchOutcome(status="unchosen", detail="No choices were made for this file.")


def _attempt(item: BatchItem) -> int:
    """A failed run's file is sent as a new run, never re-attached to the failed one."""
    if item.outcome is None:
        return 0
    return item.outcome.attempt + (item.outcome.status == "failed")


async def _queue_one(
    batch_id: str,
    item: BatchItem,
    attempt: int,
    runs: PrintCommands,
    activity: ActivityComponent,
    store: SettingsStore,
    paths: DataPaths,
    budget: ReadBudget,
    downloads: DownloadCache | None,
    native: LibraryReads | None = None,
    *,
    amend: Amend | None = None,
) -> BatchOutcome:
    if item.request is None:
        return UNCHOSEN
    request_id = batch_request_id(batch_id, item, attempt)
    request = item.request.model_copy(update={"request_id": request_id})
    try:
        run = await start_library_run(
            item.library_file_id,
            request,
            runs=runs,
            activity=activity,
            store=store,
            paths=paths,
            budget=budget,
            downloads=downloads,
            native=native,
            amend=amend,
        )
    except ApiError as error:
        # Not a refusal: ScadBuddy still checking (503) or Temporal down, when the run
        # may have started. The same request_id sent again follows that run.
        if error.status == status.HTTP_503_SERVICE_UNAVAILABLE or error.extensions.get(
            MAY_HAVE_STARTED
        ):
            return BatchOutcome(status="pending", detail=error.detail, attempt=attempt)
        return BatchOutcome(status="refused", detail=_of_step(error, item), attempt=attempt)
    except Exception:
        # Not an answer at all: the run may have started, so the file is pending, and
        # the same request_id sent again follows it. The rest of the batch still goes
        # out, and the next Queue all retries this one (#2718 review).
        logger.exception("batch %s file %s: starting its run failed", batch_id, item.position)
        prior = item.outcome
        if prior is not None and prior.status == "pending" and prior.detail == NOT_STARTED:
            # The same request failed this way twice: a fault, not an outage, so it would
            # stay pending for good, and a pending file can be neither edited, skipped
            # nor removed, nor its batch cancelled. Refused, it can (#2718 review).
            return BatchOutcome(status="refused", detail=NOT_STARTED_AGAIN, attempt=attempt)
        return BatchOutcome(status="pending", detail=NOT_STARTED, attempt=attempt)
    if not isinstance(run, PrintRun):
        # Started with no `http`, so never the 202 to follow (#2793). Were it one, the
        # run's id is not known here: a fault to show as one, never an outage (#3886).
        logger.error(
            "batch %s file %s: its start answered a follow, not a run", batch_id, item.position
        )
        return BatchOutcome(status="refused", detail=NOT_A_RUN, attempt=attempt)
    return BatchOutcome(status="started", run_id=run.id, attempt=attempt)


def _of_step(error: ApiError, item: BatchItem) -> str:
    """A refusal as this file's row says it: a stored step whose printer has been
    unlinked or re-linked since it was chosen names the step to pick it again in (#4551),
    told by its problem type.

    A refusal answered before #4577 carried no such type (`about:blank`), so a run
    refused then and followed again now reads as its own detail, ending "Pick the
    printer again." without naming the step (#4590). That is kept on purpose: telling
    it by the wording would also rephrase any other refusal that ends the same way
    (`test_only_a_disagreeing_printer_names_the_step`), and the row still says what to
    do."""
    reason = error.extensions.get("reason")
    if error.type == DISAGREEING_PRINTER_PROBLEM and isinstance(reason, str):
        return f"{reason} Edit {item.filename} and pick its printer again."
    return error.detail


NOT_STARTED = "ScadBuddy could not start this file's print. Queue all again to retry."
# Refused, so the row can be acted on, but a print may be queued (#3932 review): an
# edit gives the next Queue all a new request, which starts a second one. Neither text
# names Bambuddy's queue (#10295): the row does not say which route its print took, and
# a LAN print is on the printer and in ScadBuddy's own queue.
NOT_A_RUN = (
    "ScadBuddy started this file's print but could not read which run it is. Check"
    " the printer and its print queue first: if the print is there, remove this file"
    " rather than edit or queue it again, or a second print starts."
)
NOT_STARTED_AGAIN = (
    "ScadBuddy could not start this file's print, twice. Check the printer and its print"
    " queue, then edit, skip or remove the file."
)


def batch_request_id(batch_id: str, item: BatchItem, attempt: int = 0) -> str:
    """One press per file and choice: the same choices sent again are the same run
    (#742), while changed choices after a refusal, or any send after a failed run, are a
    new one."""
    if item.request is None:
        raise ValueError(f"batch file {item.position} has no choices to send")
    chosen = item.request.model_dump(mode="json", exclude={"request_id"}, exclude_unset=True)
    digest = hashlib.sha256(json.dumps(chosen, sort_keys=True).encode()).hexdigest()[:16]
    retry = f":{attempt}" if attempt else ""
    return f"batch:{batch_id}:{item.position}:{digest}{retry}"


QUEUE_RUNNING_PROBLEM = "https://scadbuddy.dev/problems/batch-queue-running"
QUEUE_UNKNOWN_PROBLEM = "https://scadbuddy.dev/problems/batch-queue-unknown"
QUEUE_STARTING_PROBLEM = "https://scadbuddy.dev/problems/batch-queue-starting"
QUEUE_STARTING = (
    "Queue all is starting on this batch print, or its start was not answered and may"
    " still begin, so the batch is kept. Try again in a few minutes."
)


@router.delete("/{batch_id}", status_code=status.HTTP_204_NO_CONTENT, summary="Drop a batch print")
async def delete_batch(batch_id: BatchIdPath, batches: PrintBatchesDep, runs: PrintRunsDep) -> None:
    """Forgets the batch. Nothing it queued is touched: that is Bambuddy's queue. One
    with a file still being checked is kept, 409: it is what follows that file's run, so
    a new batch does not send it again (#3798). One whose Queue all runs is kept too,
    409, and so is one whose Queue all Temporal cannot describe: the workflow would find
    the batch gone and send none of its remaining files (#9573). So is one Queue all
    claimed after the delete read the batch, or whose Queue all start was not answered
    within `QUEUE_UNSURE`, as Temporal may still take it (#9737, #9754)."""
    claim = await batches.queue_claim(batch_id)
    if claim is None:
        raise ApiError(status.HTTP_404_NOT_FOUND, "There is no such batch print.")
    if claim.unsure:
        raise ApiError(status.HTTP_409_CONFLICT, QUEUE_STARTING, type_=QUEUE_STARTING_PROBLEM)
    # Read with no pool connection held (#9754): the delete below goes ahead only while
    # no Queue all has claimed the batch since `claim` was read.
    state = await queue_state(runs.client, batch_id)
    if state is True:
        raise ApiError(
            status.HTTP_409_CONFLICT,
            "Queue all is still sending this batch print's files, so the batch is"
            " kept. Delete it once Queue all has ended.",
            type_=QUEUE_RUNNING_PROBLEM,
        )
    if state is None:
        raise ApiError(
            status.HTTP_409_CONFLICT,
            "ScadBuddy's background service did not answer, so it cannot tell whether"
            " Queue all is still sending this batch print's files. The batch is kept;"
            " try again later.",
            type_=QUEUE_UNKNOWN_PROBLEM,
        )
    deleted = await batches.delete(batch_id, claims=claim.claims)
    if deleted == "missing":
        raise ApiError(status.HTTP_404_NOT_FOUND, "There is no such batch print.")
    if deleted == "starting":
        raise ApiError(status.HTTP_409_CONFLICT, QUEUE_STARTING, type_=QUEUE_STARTING_PROBLEM)
    if deleted == "pending":
        raise ApiError(
            status.HTTP_409_CONFLICT,
            "A file in this batch print is still being checked, so the batch is kept to"
            " follow it. Resume it from the Library.",
        )
