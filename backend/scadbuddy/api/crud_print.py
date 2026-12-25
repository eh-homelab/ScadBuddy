"""The print worker's CRUD routes (#5298): the settings it prints with, for
`crud/print.py` `RemoteSettingsStore`; its print runs (inventory Q10-Q13), for
`RemotePrintRunStore`; how each print ended (Q14), for `RemoteOutcomes`; the records of
its operation kinds (Q9, `crud/operations.py`); and the events it publishes outside a
transaction (Q5), for `RemoteEvents`.

The settings answer holds secrets in plaintext, released only to ``crud.print`` (plan D8):
the Bambuddy key (`PRINT_SECRETS`). Every
other sealed field is null (`print_projection`). The CRUD router answers
``Cache-Control: no-store``, and each answer is logged with the secrets it released and
the credential it released them to, never their values: at INFO the first time per
credential in this process (of the last `RELEASED_KEPT`), then at DEBUG, since the worker
reads them on every use.

Every run write is natural (plan D5). An insert sent again finds the execution's row by
its workflow ids and answers it. A start-enqueue sets its flag again. A succeed, fail,
fail-lost or lan-stopped sent again finds the row ended (or stopped) and answers it as it
is, so only the write that changed it announces it. A result rewrite sent again finds
the same result there and answers the row, unannounced. Each write runs
the API's `PrintRunStore`, so its ``print.run`` event and activity row commit with it
(D7). The insert prunes past the API's own ``print_run_retention_seconds``. An outcome's
record is natural on its run (``ON CONFLICT (run_id) DO NOTHING``), and its
``print.outcome`` commits with it.

The archives a subject's prints produced, the queue items a run queued and an output's
last print (Q20, Q21, #5298 Task 28) are `bambuddy/print_links.py` `PrintLinkStore`'s
and `library/output_prints.py` `OutputPrintStore`'s, for `RemotePrintLinks` and
`RemoteOutputPrints` (area ``links``: ``…/links``, ``…/sends``, ``…/last-prints``). Each
write is natural: a link, a send and a library file's link are ``ON CONFLICT DO
NOTHING`` on their keys, a gone item sets a flag, and a last print is set by the
output's key, so a resend after a lost answer leaves what one send left.

A LAN-only printer's job the print watcher read (#4699 phase 4, `print_watch/lan.py`) is
recorded here (`POST /lan-imports`, area ``lan-imports``): the API matches a model and
writes the record and its activity row (`print_watch/lan_store.py` `StoreLanRecorder`).
Natural on the job (the printer, its ``subtask_name`` and start): a record sent again
answers the first.

A printer row a run's first check needs (`bambuddy/print_run.py` `_ensure_row`) is made
or merged here (`POST /printers/ensure-bambuddy`, area ``printer-ensure``, #5298 Task
29's route, taken early by #4625): a merge rewrites every table `printers/store.py`
`PRINTER_REFERENCES` names, and those writes are the API's, never the worker's role's.
Natural: decided under the registry's lock (``pg_advisory_xact_lock`` on
``scadbuddy:printers``), so a call sent again finds the row and writes nothing.

The rest of the registry and the reports (Q22-Q26, area ``printers``, #5298 Task 29) are
`PrinterStore`'s and `PrinterReportStore`'s, for `RemotePrinterStore` and
`RemoteReports`: the reads, a printer's access code, a virtual printer's sync after a
write, and the watch's reports. The access code is answered in plaintext to
``crud.print`` only (plan D8), opened here under the API's KEK, and its answer is logged
with the printer and the credential, never the code. A virtual printer's row and the
listed marks answer what that write changed, and a report's ``put`` the print that write
showed ended, so each takes an ``Idempotency-Key``: a resend answers the first write's
answer. A ``touch`` never moves ``seen_at`` back, so it is natural.

The uploads and slices (Q15, Q17) are `bambuddy/uploads.py` `BambuddyUploadStore`'s, for
`RemoteUploadStore`. Each write but one is natural: a record is ``ON CONFLICT`` on the
key the caller names, a touch, a hash and a forget set or delete by key. A slice start is
a plain insert, so it takes an ``Idempotency-Key`` and runs with its ledger row
(`crud/idempotency.py`): a resend after a lost answer records one start.

The print dialog's background slices (Q16), the projects' printers, the projects
created without their folder yet and the destinations' last touches (Q18) are the same
store's. A background slice's record is a plain insert and its claim answers whether the
sweep took it first, so both take an ``Idempotency-Key``: a resend after a lost answer
records one slice, and a claim it won answers true again, though the slice was retired
since. Every other write sets or deletes by key.

The copy lease (#5298 Task 27, `bambuddy/copy_leases.py`) is the copy lock the worker
holds while it finds, uploads and records a library copy: ``POST /copy-leases/{key}``
takes it for ``token`` (waiting on the API up to ``wait_s``, at most 25 s) or answers 409
``busy``, ``PUT`` renews it or answers 409 ``lease-lost``, and ``DELETE`` releases it.
Each is natural on the token. An upload's record that names a lease is written only
while that lease holds, else 409 ``lease-lost``.

The rack hotends' usage (Q27, area ``rack``, #5298 Task 30) is `rack/usage.py`
`RackUsageStore`'s, for `RemoteRackUsage`: ``…/rack/seen`` (natural, an upsert by
serial), the reads ``…/rack/usage`` (a ``POST``, so the hotends' serials stay out of the
URL), ``…/rack/picked`` and ``…/rack/recorded-archives``, and the writes ``…/rack/picks``,
``…/rack/prints``, ``…/rack/lan-picks``, ``…/rack/settle-lan`` and
``…/rack/settle-lan-ended``. Each of those answers the rows it wrote, which a resend
would not repeat, so each takes an ``Idempotency-Key`` and runs with its ledger row in
one transaction. A LAN start's picks delete the earlier pick's rows and insert the new
ones: that is one route, one transaction here (plan D6), never several calls.

ScadBuddy's own filament and process presets (area ``own-presets``, #7176, #9991) are
`filament/sb_presets.py` `FilamentPresetStore`'s reads, for `RemoteFilamentPresets`:
``…/own-presets`` and ``…/own-presets/documents``.

A native slice's start (Q30, area ``spools``, #5298 Task 31) is `NativeSliceStore`'s, for
`RemoteNativeSlices`: ``…/native-slices/start`` (under the lock on its workflow id, whole
in one transaction here, plan D6; natural). The kept copy of Bambuddy's local presets went
in #7244, and its two reads, ``…/held-presets`` and ``…/held-presets/documents``, with its
table in #7275. The spool
overlay's routes (``…/spools/overlay``, ``…/spools/records``,
``…/spools/refreshes/{provider}/failed``) went with the overlay in #6262 Task 12, and the
shelf's and the uses routes in Task 11: a print worker from before Task 6 that calls one
gets 404, and none from Task 6 on calls them.

A native run's SB spools and what its LAN starts use of them (area ``filament``, #6262 Task
6) are `filament/inventory.py`'s and `filament/print_uses.py`'s, for `RemoteFilamentTrays`
and `RemotePrintUses`: ``…/filament/trays`` (the SB spool in each tray a printer reports,
a ``POST`` read so the trays' RFID keys stay out of the URL), ``…/filament/presets`` (the
held spools' presets by number, a read), ``…/filament/rows`` and ``…/filament/bb-to-sb``
(the Bambuddy path's SB spools with their trays, and the SB number of each Bambuddy spool
id an older plan names; reads, Task 7), and ``…/filament/print-uses`` and
``…/filament/print-uses/settle`` (a start's estimates, and a run's settle under its
spools' row locks). Each write runs whole in one transaction with its ledger row, once
per ``Idempotency-Key``: each answers what it booked, which a resend would not repeat.

The sensors' alert notifications (area ``sensor-notify``, #6646) are
``…/filament/sensor-notifications/claim`` (the queued rows marked ``sending``, once per
``Idempotency-Key``, after the rows no claim sends are ended) and ``…/{id}/end`` (natural),
`filament/sensors.py` `claim_on` and `end_on`: the print worker sends them to Bambuddy,
so the API makes no Bambuddy call for them.

A LAN print's sliced 3MF is read through a URL minted here (``POST /transfer-urls``, area
``transfer-urls``, #5298 Task 32), for the print worker's `bambuddy/output_reader.py`
`RemoteBlobs`: the worker holds no key to sign one. Only a key the content index holds,
live, as a slicer's output gets one: kind ``slice`` (`SLICE_KIND`) with the mark
`Transfers.finish_put` gives the slicer's ``sliced_3mf`` (`SLICED_OUTPUT_META`). Any
other key (unknown, gone, of another kind such as a ``workspace`` file, or a slicer's
input of kind ``slice``: the laid-out copy and the preset files) is 403
``transfer-refused``. The inputs are left out as defence in depth: the preset files are
written with every print-host credential key stripped (`core/credentials.py`
`strip_credentials`), and an input is no file the print worker prints. The key must also
be a sliced file of a run in use (`bambuddy/runs.py` `PrintRunStore.transferable`,
#6122): a running run, or a LAN run with prints still to start. Its hold names the key
(`RUN_HOLDER` in `blob_refs`, which `slice_run` takes for a LAN run and the run's end
drops), or a completed `native_slices` row of its subject does while the run's result
marks it a LAN run with prints still to start (#6586). The hold follows the run, not the
row: the slice sweep deletes a row 6 h after it finished, but a LAN run of several
plates or copies reads each file again when it starts the next one, up to days later.
So the print dialog's slice and an order quote's get no URL unless a LAN run of their
subject holds them or has prints still to start (the dialog's slice and a run's share a
row, Ruling C2). The URL is the internal blob route's (`slicing/transfer.py`
`Transfers.internal_get`, good for `READ_TTL`), signed under the API's KEK, on every
backend: the token reads that one key. A backend that fails the key's read (an S3 error
other than a missing object, a Bambuddy that does not answer) is 503
``store_unavailable``, logged by the error's type only; the CRUD client retries it as it
retries any 5xx but ``not_configured``. A read that mints, so natural: it takes no
``Idempotency-Key``. Its answer carries a bearer token (``no-store``, as every CRUD
answer): never logged.

The print worker holds no KEK (#5298 Task 33), so the API answers the two questions its
key once did (area ``access-codes``): ``GET /access-codes`` says whether this API can
open an access code at all (the LAN path's gate, `bambuddy/print_run.py`
`_registry_path`), and ``POST /access-codes/virtual-printer`` opens a virtual printer's
sealed code (`bambuddy/virtual_printers.py` `access_code_request`, which the API sealed
when it recorded the request) for the worker's run to send to Bambuddy. The seal's key is
derived from the KEK for that use alone, so the route opens no other secret. The answer
is the code in plaintext to ``crud.print`` only (``no-store``), and the log names the
credential, never the code. With no KEK it is 503 ``not_configured``; a value that does
not open is 409 ``access-code-unreadable``. Both are reads, so natural.

An event the worker posts is logged once by its id, and NOTIFYed only when logged
(`PgNotifyEventBus.publish_once`). The worker may post only the kinds it publishes
outside a transaction (`EVENT_KINDS`); any other is a 403, so it cannot announce what
only the API writes.
"""

from __future__ import annotations

import asyncio
import dataclasses
import json
import logging
import re
from collections import OrderedDict
from collections.abc import Awaitable, Callable
from datetime import datetime, timedelta
from typing import Annotated, Any
from uuid import UUID

import psycopg
from fastapi import Depends, Query, Request, status
from fastapi.responses import JSONResponse
from psycopg import Connection
from psycopg.rows import DictRow
from psycopg_pool import ConnectionPool
from pydantic import BaseModel, Field

from scadbuddy.api.deps import (
    EventsDep,
    OutputsDep,
    PrintLinksDep,
    PrintRunsDep,
    RunIdPath,
    SettingsStoreDep,
    StateDep,
    UploadsDep,
)
from scadbuddy.api.disconnect import until_disconnect
from scadbuddy.api.limits import MAX_TEXT_BODY_BYTES, RouteLimit
from scadbuddy.auth.gate import caller_of
from scadbuddy.auth.models import Service
from scadbuddy.bambuddy.copy_leases import (
    COPY_LEASE_TTL,
    MAX_TTL,
    MAX_WAIT,
    CopyLease,
    CopyLeases,
    LeaseLostError,
)
from scadbuddy.bambuddy.models import SpoolAssignment
from scadbuddy.bambuddy.outcomes import PrintOutcomeStore
from scadbuddy.bambuddy.print_links import LinkedPrint, PrintLink, PrintSend
from scadbuddy.bambuddy.print_run import PrintRunResult
from scadbuddy.bambuddy.progress import PrintProgress
from scadbuddy.bambuddy.runs import PrintRun, PrintRunError
from scadbuddy.bambuddy.stages import Stage
from scadbuddy.bambuddy.subject import PrintSubject
from scadbuddy.bambuddy.uploads import (
    BambuddyUploadStore,
    DestinationKind,
    LibraryCopy,
    PreviewSlice,
    ProjectTarget,
    SlicedCopy,
)
from scadbuddy.core.cancel import CancelToken
from scadbuddy.core.credentials import strip_credentials
from scadbuddy.core.events import PrintOutcome, decode_known_event, emit
from scadbuddy.core.pg_events import PgNotifyEventBus
from scadbuddy.core.problems import ApiError
from scadbuddy.core.secrets import SealError
from scadbuddy.core.settings import FilamentSync
from scadbuddy.core.tracing import traced_transaction
from scadbuddy.crud.guard import crud_router
from scadbuddy.crud.idempotency import (
    MaybeIdempotencyKey,
    Replay,
    idempotent,
    idempotent_write,
    record,
    required_key,
)
from scadbuddy.crud.operations import operations_router
from scadbuddy.crud.print import (
    ACCESS_CODE_UNREADABLE,
    BASE,
    NO_ACCESS_CODE,
    NO_SUCH_PRINTER,
    OWN_PRESET_DOCUMENTS_MAX,
    SERIAL_TAKEN,
    SLICE_SUBJECT,
)
from scadbuddy.crud.wire import NOT_CONFIGURED
from scadbuddy.filament import models as m
from scadbuddy.filament import print_uses, sensors
from scadbuddy.filament.bb_pull_apply import LocalBbPull
from scadbuddy.filament.bb_pull_models import (
    INSTANCE_CHANGED,
    ColoursApplied,
    ColoursBody,
    HaBody,
    PullApplied,
    PullBody,
    PullInstanceChangedError,
    TraysBody,
    TraysReconciled,
    UsageBody,
    UsageBooked,
)
from scadbuddy.filament.bb_sync_models import (
    SYNC_BUSY,
    PlanRequest,
    ResultsReport,
    ResultsRequest,
    SyncPassResult,
    SyncPlan,
    without_empty_unconfirmed,
)
from scadbuddy.filament.bb_sync_plan import SyncBusyError
from scadbuddy.filament.bb_sync_results import LocalFilamentSync
from scadbuddy.filament.component import FilamentDep
from scadbuddy.filament.models import EffectivePreset, FilamentInventorySpool, TrayView
from scadbuddy.filament.print_uses import SlotUse
from scadbuddy.inventory.component import InventoryDep
from scadbuddy.library.output_prints import OutputPrintStore
from scadbuddy.library.outputs import LanPlateSend, PlateSend
from scadbuddy.library.settings_store import (
    PRINT_RUN_RETENTION_SECONDS,
    PRINT_SECRETS,
    PrintSettings,
    print_projection,
)
from scadbuddy.print_watch.component import AutoImportsDep
from scadbuddy.print_watch.lan import LanCapture, LanImport
from scadbuddy.print_watch.lan_store import StoreLanRecorder
from scadbuddy.printers.component import PrintersDep
from scadbuddy.printers.lan_models import LanStopped
from scadbuddy.printers.models import BambuddyView, PrinterRow
from scadbuddy.printers.reports import PrinterReportStore
from scadbuddy.printers.store import (
    BAMBUDDY_ACTOR,
    KekMissingError,
    NoAccessCodeError,
    PrinterNotFoundError,
    SerialTakenError,
    VirtualOutcome,
    printer_uuid,
)
from scadbuddy.rack.component import RackUsageDep
from scadbuddy.rack.usage import PickedHotend, RackUsageStore
from scadbuddy.slicing.component import SlicingDep
from scadbuddy.slicing.mesh_repair import MeshRepairs, MeshRepairStatus
from scadbuddy.slicing.models import TransferUrl
from scadbuddy.slicing.own_presets import PresetKind
from scadbuddy.slicing.store import NativeSlice, SliceSubjectError
from scadbuddy.slicing.transfer import (
    READ_TTL,
    SLICE_KIND,
    SLICED_OUTPUT_META,
    STORE_UNAVAILABLE,
    TRANSFER_REFUSED,
    PendingPut,
    TransferRecordError,
    TransferUnavailableError,
)
from scadbuddy.spools.models import SeenTray
from scadbuddy.store.content_models import content_index_key

logger = logging.getLogger(__name__)

#: For ``main.py``'s `BodySizeGate` (#6861): the Bambuddy pull's five routes (#6907), whatever the
#: content type. The gate counts only a type in its table, and FastAPI reads a body with
#: no Content-Type as JSON, so without this a header left out would skip the cap.
PULL_ROUTE_LIMIT = RouteLimit(
    "POST",
    re.compile(rf"^{re.escape(BASE)}/filament/pull(?:/usage|/ha-states|/trays|/colours)?$"),
    MAX_TEXT_BODY_BYTES,
    "a Bambuddy pull",
    "fixed, api/limits.py MAX_TEXT_BODY_BYTES",
)

router = crud_router("print")
# The `Operation` records of the Bambuddy kinds the worker runs (Q9).
router.routes.extend(operations_router("print").routes)

#: A run the request names that is not kept.
NO_SUCH_RUN = "no-such-run"
#: An event of a kind the print worker does not publish.
EVENT_KIND_REFUSED = "event-kind-refused"
#: The kinds the print worker publishes outside a transaction (inventory Q5):
#: `bambuddy/progress.py` `ProgressObserver` and `bambuddy/follow.py` (``print.progress``,
#: ``print.settled``), `printers/watch.py` (``printer.report``) and `printers/store.py`
#: (``printer.changed``).
EVENT_KINDS = frozenset({"print.progress", "print.settled", "printer.report", "printer.changed"})

#: How many credentials `_released_to` keeps. A credential lives 15 minutes and one print
#: worker holds one at a time, so this is many hours of them; one dropped from it is
#: logged at INFO again, once.
RELEASED_KEPT = 256
#: The credentials this process has released the settings to lately, logged at INFO,
#: newest last. Bounded: a long-lived API would otherwise keep every id it ever saw.
_released_to: OrderedDict[str | None, None] = OrderedDict()


def _first_release(credential_id: str | None) -> bool:
    """Whether ``credential_id`` is not among the last `RELEASED_KEPT`; it is kept now."""
    first = credential_id not in _released_to
    _released_to[credential_id] = None
    _released_to.move_to_end(credential_id)
    while len(_released_to) > RELEASED_KEPT:
        _released_to.popitem(last=False)
    return first


def released(current: PrintSettings) -> list[str]:
    """The names of the secrets in ``current``, for the log."""
    return sorted(name for name in PRINT_SECRETS if getattr(current, name) is not None)


@router.get("/settings", name="crud_print_settings")
async def print_settings(request: Request, state: StateDep) -> PrintSettings:
    snapshot = await asyncio.to_thread(state.settings_store.snapshot)
    current = print_projection(snapshot)
    # The guard admitted only a print `Service`.
    principal = caller_of(request.scope)
    assert isinstance(principal, Service)
    # The worker reads them on every use: INFO once per credential in this process.
    first = _first_release(principal.credential_id)
    logger.log(
        logging.INFO if first else logging.DEBUG,
        "released the print settings to service credential %s, secrets: %s",
        principal.credential_id,
        ", ".join(released(current)) or "none",
    )
    return current


class RunInsert(BaseModel):
    run_id: str
    #: The run subject (`PrintSubject.run_subject`).
    subject: str
    key: str
    slug: str
    workflow_id: str
    workflow_run_id: str
    printer: str | None = None


class RunResult(BaseModel):
    slug: str
    result: PrintRunResult


class RunFailure(BaseModel):
    slug: str
    error: PrintRunError
    unqueued: bool = False


class OutcomeWrite(BaseModel):
    #: The run subject.
    subject: str
    slug: str
    progress: PrintProgress
    #: One run's outcome (`PrintOutcomeStore.record_run`); none, the subject's newest.
    run_id: str | None = None


class Recorded(BaseModel):
    #: The event this write published; none when it was recorded already, or the read
    #: is not its run's print.
    outcome: PrintOutcome | None


class EventPost(BaseModel):
    event: dict[str, Any]


class Logged(BaseModel):
    #: False when the log held the event already: a resend.
    logged: bool


def _no_such_run(run_id: str) -> ApiError:
    return ApiError(status.HTTP_404_NOT_FOUND, f"No print run {run_id}.", reason=NO_SUCH_RUN)


def _outcomes(runs: PrintRunsDep) -> PrintOutcomeStore:
    if runs.outcomes is None:
        raise ApiError(status.HTTP_503_SERVICE_UNAVAILABLE, "Print outcomes are not kept here.")
    return runs.outcomes


@router.post("/runs", name="crud_print_insert_run")
async def insert_run(body: RunInsert, runs: PrintRunsDep, settings: SettingsStoreDep) -> PrintRun:
    seconds = await asyncio.to_thread(settings.get, PRINT_RUN_RETENTION_SECONDS)
    return await runs.store.insert_accepted(
        body.run_id,
        subject=PrintSubject.from_run_subject(body.subject),
        key=body.key,
        slug=body.slug,
        workflow_id=body.workflow_id,
        workflow_run_id=body.workflow_run_id,
        retention=timedelta(seconds=seconds) if seconds is not None else None,
        printer=body.printer,
    )


# The fixed paths come before `/runs/{run_id}`, which would take them for a run id.
@router.get("/runs", name="crud_print_get_runs")
async def get_runs(
    runs: PrintRunsDep, ids: Annotated[list[str], Query(default_factory=list)]
) -> dict[str, PrintRun]:
    return await runs.store.get_many(ids)


@router.get("/runs/latest", name="crud_print_latest_run")
async def latest_run(output_id: str, runs: PrintRunsDep) -> PrintRun | None:
    return await runs.store.latest_for_output(output_id)


@router.get("/runs/find", name="crud_print_find_run")
async def find_run(key: str, has_request_id: bool, runs: PrintRunsDep) -> PrintRun | None:
    return await runs.store.find(key, has_request_id=has_request_id)


@router.get("/runs/lan-waiting", name="crud_print_lan_waiting")
async def lan_waiting(
    runs: PrintRunsDep, printers: Annotated[list[str], Query(default_factory=list)]
) -> dict[str, PrintRun]:
    # Registry ids, as `PrintRunStore.lan_waiting` takes them; one that is no UUID would
    # fail its cast to ``uuid[]`` as a 500.
    for printer in printers:
        try:
            UUID(printer)
        except ValueError:
            raise ApiError(
                status.HTTP_422_UNPROCESSABLE_CONTENT, f"Not a printer id: {printer!r}."
            ) from None
    return await runs.store.lan_waiting(printers)


@router.get("/runs/{run_id}/queue-place", name="crud_print_queue_place")
async def queue_place(run_id: RunIdPath, runs: PrintRunsDep, printer: str) -> int:
    """#6871: a run queued on a busy printer's place, as `PrintRunStore.queue_place`."""
    try:
        UUID(printer)
    except ValueError:
        raise ApiError(
            status.HTTP_422_UNPROCESSABLE_CONTENT, f"Not a printer id: {printer!r}."
        ) from None
    return await runs.store.queue_place(printer, run_id)


@router.get("/runs/{run_id}/moved-ahead", name="crud_print_moved_ahead")
async def moved_ahead(run_id: RunIdPath, runs: PrintRunsDep, printer: UUID) -> bool:
    """#11779: whether a run gives way to one put before it, as `PrintRunStore.moved_ahead`."""
    return await runs.store.moved_ahead(str(printer), run_id)


@router.get("/runs/running", name="crud_print_running_runs")
async def running_runs(
    runs: PrintRunsDep, output_id: Annotated[list[str], Query(default_factory=list)]
) -> dict[str, list[PrintRun]]:
    return await runs.store.running_for_outputs(output_id)


@router.get("/runs/{run_id}", name="crud_print_get_run")
async def get_run(run_id: str, runs: PrintRunsDep) -> PrintRun:
    run = await runs.store.get(run_id)
    if run is None:
        raise _no_such_run(run_id)
    return run


@router.post(
    "/runs/{run_id}/start-enqueue",
    name="crud_print_start_enqueue",
    status_code=status.HTTP_204_NO_CONTENT,
)
async def start_enqueue(run_id: str, runs: PrintRunsDep) -> None:
    await runs.store.start_enqueue(run_id)


@router.post("/runs/{run_id}/succeed", name="crud_print_succeed_run")
async def succeed_run(run_id: str, body: RunResult, runs: PrintRunsDep) -> PrintRun:
    try:
        return await runs.store.succeed(run_id, body.slug, body.result)
    except LookupError:
        raise _no_such_run(run_id) from None


@router.post("/runs/{run_id}/result", name="crud_print_update_result")
async def update_result(run_id: str, body: RunResult, runs: PrintRunsDep) -> PrintRun:
    try:
        return await runs.store.update_result(run_id, body.slug, body.result)
    except LookupError:
        raise _no_such_run(run_id) from None


@router.post("/runs/{run_id}/fail", name="crud_print_fail_run")
async def fail_run(run_id: str, body: RunFailure, runs: PrintRunsDep) -> PrintRun:
    try:
        return await runs.store.fail(run_id, body.slug, body.error, unqueued=body.unqueued)
    except LookupError:
        raise _no_such_run(run_id) from None


@router.post("/runs/{run_id}/fail-lost", name="crud_print_fail_lost_run")
async def fail_lost_run(run_id: str, runs: PrintRunsDep) -> PrintRun:
    try:
        return await runs.store.fail_lost(run_id)
    except LookupError:
        raise _no_such_run(run_id) from None


@router.post("/runs/{run_id}/lan-stopped", name="crud_print_lan_stopped")
async def lan_stopped(run_id: str, body: LanStopped, runs: PrintRunsDep) -> PrintRun:
    run = await runs.store.record_lan_stopped(run_id, body)
    if run is None:
        raise _no_such_run(run_id)
    return run


@router.post("/outcomes", name="crud_print_record_outcome")
async def record_outcome(body: OutcomeWrite, runs: PrintRunsDep) -> Recorded:
    outcomes = _outcomes(runs)
    if body.run_id is None:
        return Recorded(outcome=await outcomes.record(body.subject, body.slug, body.progress))
    run = await runs.store.get(body.run_id)
    if run is None or run.output_id != body.subject:
        raise _no_such_run(body.run_id)
    return Recorded(outcome=await outcomes.record_run(run, body.slug, body.progress))


@router.get("/outcomes/older-open", name="crud_print_older_open_runs")
async def older_open(subject: str, runs: PrintRunsDep) -> list[PrintRun]:
    return await _outcomes(runs).older_open(subject)


# -- links, sends and an output's last print (Q20, Q21) ----------------------------


def _subject(key: str) -> PrintSubject:
    try:
        return PrintSubject.parse(key)
    except ValueError as error:
        raise ApiError(status.HTTP_422_UNPROCESSABLE_ENTITY, str(error)) from error


class LinkWrite(BaseModel):
    """`PrintLinkStore.record`'s arguments."""

    subject: str
    link: PrintLink


class SendsWrite(BaseModel):
    """`PrintLinkStore.record_sends`'s arguments."""

    subject: str
    sends: list[PrintSend]


class LibraryLink(BaseModel):
    """`PrintLinkStore.link_library`'s arguments but the queue item."""

    archive_id: int
    name: str | None = None


class LastPrintWrite(BaseModel):
    """`OutputPrintStore.record`'s arguments but the output."""

    queue_item_id: int | None = None
    slice_job_id: int | None = None
    project_id: int | None = None
    plates: list[PlateSend] = Field(default_factory=list)


class LanLastPrintWrite(BaseModel):
    """`OutputPrintStore.record_lan`'s arguments but the output."""

    run_id: str
    printer: str | None = None
    plates: list[LanPlateSend] = Field(default_factory=list)


class LanProgressWrite(BaseModel):
    """`OutputPrintStore.record_lan_progress`'s arguments but the output."""

    run_id: str
    stage: Stage
    settled: bool


@router.post("/links", name="crud_print_record_link", status_code=status.HTTP_204_NO_CONTENT)
async def record_link(body: LinkWrite, links: PrintLinksDep) -> None:
    """Natural: a second sighting of the archive keeps the first link."""
    await links.record(_subject(body.subject), body.link)


@router.get("/links", name="crud_print_links_for")
async def links_for(subject: str, links: PrintLinksDep) -> list[PrintLink]:
    return await links.for_subject(_subject(subject))


@router.get("/links/{archive_id}", name="crud_print_linked")
async def linked(archive_id: int, links: PrintLinksDep) -> LinkedPrint | None:
    return await links.linked(archive_id)


@router.post("/sends", name="crud_print_record_sends", status_code=status.HTTP_204_NO_CONTENT)
async def record_sends(body: SendsWrite, links: PrintLinksDep) -> None:
    """Natural: a queue item recorded again keeps its first record."""
    await links.record_sends(_subject(body.subject), body.sends)


@router.get("/sends", name="crud_print_sends_for")
async def sends_for(
    subject: str, links: PrintLinksDep, run_id: str | None = None
) -> list[PrintSend]:
    """The subject's sends in the order recorded; only ``run_id``'s when given."""
    if run_id is None:
        return await links.sends_for(_subject(subject))
    return await links.run_sends(_subject(subject), run_id)


@router.post(
    "/sends/{queue_item_id}/library-link",
    name="crud_print_link_library",
    status_code=status.HTTP_204_NO_CONTENT,
)
async def link_library(queue_item_id: int, body: LibraryLink, links: PrintLinksDep) -> None:
    """Natural: the first archive the item reported is kept."""
    await links.link_library(queue_item_id, body.archive_id, body.name)


@router.post(
    "/sends/{queue_item_id}/library-gone",
    name="crud_print_library_gone",
    status_code=status.HTTP_204_NO_CONTENT,
)
async def library_gone(queue_item_id: int, links: PrintLinksDep) -> None:
    """Natural: it sets a flag."""
    await links.library_gone(queue_item_id)


def _last_prints(outputs: OutputsDep) -> OutputPrintStore:
    """The API's own `OutputStore.prints` (`api/deps.py`)."""
    if outputs.prints is None:
        raise ApiError(status.HTTP_503_SERVICE_UNAVAILABLE, "this API keeps no last prints")
    return outputs.prints


LastPrintsDep = Annotated[OutputPrintStore, Depends(_last_prints)]


@router.put(
    "/last-prints/{output_id}",
    name="crud_print_record_last_print",
    status_code=status.HTTP_204_NO_CONTENT,
)
async def record_last_print(output_id: str, body: LastPrintWrite, prints: LastPrintsDep) -> None:
    """Natural: set by the output's key, so a resend leaves what one send left."""
    await asyncio.to_thread(
        prints.record,
        output_id,
        queue_item_id=body.queue_item_id,
        slice_job_id=body.slice_job_id,
        project_id=body.project_id,
        plates=body.plates,
    )


@router.put(
    "/last-prints/{output_id}/lan",
    name="crud_print_record_lan_last_print",
    status_code=status.HTTP_204_NO_CONTENT,
)
async def record_lan_last_print(
    output_id: str, body: LanLastPrintWrite, prints: LastPrintsDep
) -> None:
    """Natural: recorded again for the same run it keeps the stage written since."""
    await asyncio.to_thread(
        prints.record_lan,
        output_id,
        run_id=body.run_id,
        printer=body.printer,
        plates=body.plates,
    )


@router.put(
    "/last-prints/{output_id}/lan-progress",
    name="crud_print_record_lan_progress",
    status_code=status.HTTP_204_NO_CONTENT,
)
async def record_lan_progress(
    output_id: str, body: LanProgressWrite, prints: LastPrintsDep
) -> None:
    """Natural: it sets the run's stage and whether it settled."""
    await asyncio.to_thread(
        prints.record_lan_progress,
        output_id,
        body.run_id,
        stage=body.stage,
        settled=body.settled,
    )


class EnsureBambuddy(BaseModel):
    """`PrinterStore.ensure_bambuddy_written`'s arguments."""

    bambuddy_printer_id: int
    serial: str | None = None
    name: str
    model: str | None = None
    listed: list[int] | None = None


class EnsuredPrinter(BaseModel):
    row: PrinterRow
    written: bool


@router.post("/printers/ensure-bambuddy", name="crud_print_ensure_bambuddy")
async def ensure_bambuddy(body: EnsureBambuddy, printers: PrintersDep) -> EnsuredPrinter:
    """A merge it makes waits for its `MergePrinter` with no cap of its own (#6949 K1 Task
    16): the print worker's CRUD client bounds each request and sends it again with the
    same `Idempotency-Key`, and the same inputs give the same workflow id, so its retry
    attaches to the running merge."""
    # Its reads and transaction run in a worker thread; the wait for a merge, on the event
    # loop (#8795).
    row, written = await printers.store.aensure_bambuddy_written(
        body.bambuddy_printer_id,
        serial=body.serial,
        name=body.name,
        model=body.model,
        listed=None if body.listed is None else frozenset(body.listed),
        # The merge copies a Bambuddy listing: `bambuddy`, as an in-process merge
        # names it (`print_run._ensure_row`), wherever the worker runs (#8190).
        by=BAMBUDDY_ACTOR,
        wait=None,
    )
    return EnsuredPrinter(row=row, written=written)


@router.post("/lan-imports", name="crud_print_record_lan_import")
async def record_lan_import(
    body: LanCapture, state: StateDep, auto_imports: AutoImportsDep
) -> LanImport:
    """A LAN-only printer's job, as the print worker read it (#4699 phase 4): matched to a
    model, or put in the inbox, and recorded with its activity row. Natural on the job
    (the printer, ``subtask_name`` and ``started_at``): sent again, it answers the record
    as it is and writes nothing."""
    if printer_uuid(body.job.printer_id) is None:
        raise ApiError(status.HTTP_422_UNPROCESSABLE_CONTENT, f"no printer {body.job.printer_id}")
    recorder = StoreLanRecorder(auto_imports.lan, state.catalogue.slugs, state.catalogue.exists)
    return await recorder.record(body)


# -- the registry's reads, the access code, the virtual printers' sync and the reports
# (Q22-Q26, area ``printers``) -----------------------------------------------------------


class AccessCode(BaseModel):
    code: str


class VirtualWrite(BaseModel):
    """`PrinterStore.upsert_virtual`'s arguments but the VP's id, which the path names."""

    serial: str | None = None
    name: str
    model: str | None = None
    mode: str
    forwards_to: str | None = None
    view: BambuddyView
    may_adopt: bool = True


class VirtualSynced(BaseModel):
    row: PrinterRow
    outcome: VirtualOutcome
    changed: bool


class Listed(BaseModel):
    listed: list[int]


class ListedChanged(BaseModel):
    #: The rows whose ``bambuddy_active`` this write changed.
    changed: list[str]


class ReportWrite(BaseModel):
    report: dict[str, Any]
    seen_at: datetime


class EndedPrint(BaseModel):
    """`printers/reports.py` `PrintEnd`."""

    subtask_name: str
    timed: bool


class ReportWritten(BaseModel):
    #: The print this write showed ended, if any; a resend answers the first write's.
    ended: EndedPrint | None
    #: The print this write showed start (`printers/reports.py` `started_print`), for
    #: the print watcher's LAN nudge (#4699 phase 3); a resend answers the first write's.
    started: str | None = None


class Seen(BaseModel):
    seen_at: datetime


class SeenReport(BaseModel):
    report: dict[str, Any]
    seen_at: datetime


VIRTUAL_ROUTE = "PUT /printers/virtual/{vp_id}"
LISTED_ROUTE = "POST /printers/virtual-listed"
REPORT_ROUTE = "PUT /reports/{printer_id}"


@router.get("/printers", name="crud_print_printers")
async def list_printers(printers: PrintersDep) -> list[PrinterRow]:
    return await asyncio.to_thread(printers.store.list)


@router.get("/printers/by-serial", name="crud_print_printer_by_serial")
async def printer_by_serial(serial: str, printers: PrintersDep) -> PrinterRow | None:
    return await asyncio.to_thread(printers.store.by_serial, serial)


@router.get(
    "/printers/by-bambuddy-id/{bambuddy_printer_id}", name="crud_print_printer_by_bambuddy_id"
)
async def printer_by_bambuddy_id(
    bambuddy_printer_id: int, printers: PrintersDep
) -> PrinterRow | None:
    return await asyncio.to_thread(printers.store.by_bambuddy_id, bambuddy_printer_id)


@router.get("/printers/{printer_id}", name="crud_print_printer")
async def get_printer(printer_id: str, printers: PrintersDep) -> PrinterRow | None:
    return await asyncio.to_thread(printers.store.get, printer_id)


@router.get("/printers/{printer_id}/access-code", name="crud_print_access_code")
async def access_code(printer_id: str, request: Request, printers: PrintersDep) -> AccessCode:
    """The printer's LAN access code in plaintext, to ``crud.print`` only (plan D8): the
    watch and a LAN start dial the printer with it. The answer is ``no-store`` (the
    CRUD router's headers), and the log names the printer and the credential, never the
    code."""
    principal = caller_of(request.scope)
    assert isinstance(principal, Service)
    try:
        code = await asyncio.to_thread(printers.store.open_access_code, printer_id)
    except PrinterNotFoundError:
        raise ApiError(
            status.HTTP_404_NOT_FOUND, "There is no such printer.", reason=NO_SUCH_PRINTER
        ) from None
    except NoAccessCodeError:
        raise ApiError(
            status.HTTP_404_NOT_FOUND,
            "This printer has no LAN access code.",
            reason=NO_ACCESS_CODE,
        ) from None
    except KekMissingError:
        raise ApiError(
            status.HTTP_503_SERVICE_UNAVAILABLE,
            "The API has no SCADBUDDY_SECRET_KEY_FILE, so it cannot open an access code.",
            reason=NOT_CONFIGURED,
        ) from None
    except SealError:
        raise ApiError(
            status.HTTP_409_CONFLICT,
            "This printer's access code was sealed under another key; link it again.",
            reason=ACCESS_CODE_UNREADABLE,
        ) from None
    logger.info(
        "released printer %s's access code to service credential %s",
        printer_id,
        principal.credential_id,
    )
    return AccessCode(code=code)


@router.put("/printers/virtual/{vp_id}", name="crud_print_upsert_virtual")
async def upsert_virtual(
    vp_id: int,
    body: VirtualWrite,
    printers: PrintersDep,
    idempotency_key: MaybeIdempotencyKey = None,
) -> VirtualSynced:
    """A virtual printer's row, under the registry's lock. Once per ``Idempotency-Key``:
    a resend answers what the first write did, not ``already_linked``."""
    key = required_key(idempotency_key)
    store = printers.store

    def write(conn: Connection[DictRow]) -> dict[str, Any]:
        row, outcome, changed = store.upsert_virtual_in(
            conn,
            vp_id,
            serial=body.serial,
            name=body.name,
            model=body.model,
            mode=body.mode,
            forwards_to=body.forwards_to,
            view=body.view,
            may_adopt=body.may_adopt,
        )
        return {"row": row.model_dump(mode="json"), "outcome": outcome, "changed": changed}

    try:
        answer = await asyncio.to_thread(
            _once_on,
            store.pool,
            key,
            VIRTUAL_ROUTE,
            {"vp_id": vp_id, **body.model_dump(mode="json")},
            write,
        )
    except SerialTakenError as error:
        raise ApiError(
            status.HTTP_409_CONFLICT,
            "Another printer row holds this virtual printer's serial.",
            reason=SERIAL_TAKEN,
            existing_id=error.existing_id,
        ) from None
    return VirtualSynced.model_validate(answer)


@router.post("/printers/virtual-listed", name="crud_print_mark_virtual_listed")
async def mark_virtual_listed(
    body: Listed, printers: PrintersDep, idempotency_key: MaybeIdempotencyKey = None
) -> ListedChanged:
    """Which virtual printers Bambuddy lists now. Once per ``Idempotency-Key``: a resend
    answers the rows the first write changed."""
    key = required_key(idempotency_key)
    store = printers.store
    answer = await asyncio.to_thread(
        _once_on,
        store.pool,
        key,
        LISTED_ROUTE,
        body.model_dump(mode="json"),
        lambda conn: {"changed": list(store.mark_virtual_listed_in(conn, body.listed))},
    )
    return ListedChanged.model_validate(answer)


@router.get("/reports", name="crud_print_reports")
async def all_reports(printers: PrintersDep) -> dict[str, SeenReport]:
    seen = await asyncio.to_thread(printers.reports.all)
    return {
        printer_id: SeenReport(report=report, seen_at=seen_at)
        for printer_id, (report, seen_at) in seen.items()
    }


@router.get("/reports/{printer_id}", name="crud_print_report")
async def get_report(printer_id: str, printers: PrintersDep) -> SeenReport | None:
    seen = await asyncio.to_thread(printers.reports.get, printer_id)
    return None if seen is None else SeenReport(report=seen[0], seen_at=seen[1])


@router.put("/reports/{printer_id}", name="crud_print_put_report")
async def put_report(
    printer_id: str,
    body: ReportWrite,
    printers: PrintersDep,
    idempotency_key: MaybeIdempotencyKey = None,
) -> ReportWritten:
    """The watch's write. Only the write that shows a print ended answers that end, and
    only the one that shows a print start answers that start, so such a write is once
    per ``Idempotency-Key``: a resend after a lost answer answers the same end and start.

    Only a write that answers an end or a start keeps a ledger row (#5298 final review
    M2): the watch puts about once a `watch.py` `write_every` (1 s) while a printer
    reports, so a row per write was tens of thousands a day per printer. A plain write
    sent again needs none: the row then holds that report at that ``seen_at``, or one with
    the same `read_view` at an earlier ``seen_at`` (a write that showed nothing new was
    skipped), and ``seen_at`` never moves back, so the resend ends and starts nothing,
    the same answer as the first send's; one older than the row is `stale` and answers
    nothing too.

    The ledger row stays for a write that ends or starts a print (#7389): that write moves
    ``running_subtask``, so the same body sent again without it would end and start
    nothing, and the watch would lose the end (the rack settle) or the start (the nudge).
    A report that shows nothing new (`printers/reports.py` `read_view`) writes nothing,
    and its transaction commits no row; the commit is a span (`traced_transaction`)."""
    key = required_key(idempotency_key)
    reports = printers.reports
    request = {"printer_id": printer_id, **body.model_dump(mode="json")}

    def run() -> dict[str, Any]:
        with reports.pool.connection() as conn, traced_transaction(conn):
            stored = idempotent(conn, "print", key, REPORT_ROUTE, request)
            if stored is not None:
                answer: dict[str, Any] = stored.body
                return answer
            advance = PrinterReportStore.advance_in(conn, printer_id, body.report, body.seen_at)
            ended = advance.ended
            answer = {
                "ended": None if ended is None else dataclasses.asdict(ended),
                "started": advance.started,
            }
            if ended is not None or advance.started is not None:
                record(conn, "print", key, REPORT_ROUTE, request, Replay(200, answer))
            return answer

    return ReportWritten.model_validate(await asyncio.to_thread(run))


@router.post(
    "/reports/{printer_id}/touch",
    name="crud_print_touch_report",
    status_code=status.HTTP_204_NO_CONTENT,
)
async def touch_report(printer_id: str, body: Seen, printers: PrintersDep) -> None:
    """Natural: ``seen_at`` never moves back."""
    await asyncio.to_thread(printers.reports.touch, printer_id, body.seen_at)


@router.post("/events", name="crud_print_publish_event")
async def publish_event(body: EventPost, events: EventsDep) -> Logged:
    kind = body.event.get("kind")
    # Not a string (a list, an object) is no kind: refused, never hashed.
    if not isinstance(kind, str) or kind not in EVENT_KINDS:
        raise ApiError(
            status.HTTP_403_FORBIDDEN,
            f"The print worker does not publish {kind!r} events.",
            reason=EVENT_KIND_REFUSED,
        )
    try:
        event = decode_known_event(json.dumps(body.event))
    except ValueError as error:
        raise ApiError(
            status.HTTP_422_UNPROCESSABLE_CONTENT, f"Not a {kind} event: {error}"
        ) from None
    if isinstance(events, PgNotifyEventBus):
        return Logged(logged=await events.publish_once(event))
    # A test's in-process bus keeps no log to find a resend in.
    emit(events, event)
    return Logged(logged=True)


# -- uploads and slices (inventory Q15, Q17) ----------------------------------------


class CopyWrite(BaseModel):
    output_id: str
    upload: LibraryCopy
    #: The copy lease it was uploaded under: written only while that holds.
    lease: CopyLease | None = None


class CopyKey(BaseModel):
    output_id: str
    library_file_id: int


class FileIds(BaseModel):
    ids: list[int]


class HeldCopy(BaseModel):
    """A copy that holds the content asked for, and the output it is recorded under."""

    output_id: str
    upload: LibraryCopy


class SentBetween(BaseModel):
    first_upload: datetime
    last_slice: datetime


class SliceWrite(BaseModel):
    output_id: str
    library_file_id: int
    sliced: SlicedCopy


class SliceHash(BaseModel):
    output_id: str
    file_hash: str


class SliceStart(BaseModel):
    library_file_id: int
    job_id: int | None = None


SLICE_START_ROUTE = "POST /slice-starts"


@router.get("/uploads", name="crud_print_uploads")
async def uploads_for(
    uploads: UploadsDep,
    output_id: Annotated[list[str], Query(default_factory=list)],
    native: bool = False,
) -> dict[str, list[LibraryCopy]]:
    return await uploads.for_outputs(output_id, native=native)


@router.post("/uploads", name="crud_print_record_upload", status_code=status.HTTP_204_NO_CONTENT)
async def record_upload(body: CopyWrite, uploads: UploadsDep) -> None:
    try:
        await uploads.record(body.output_id, body.upload, body.lease)
    except LeaseLostError as error:
        raise _lease_lost() from error


#: A lease another holder keeps for all of the wait, and one its token no longer holds.
LEASE_BUSY = "busy"
LEASE_LOST = "lease-lost"


def _lease_lost() -> ApiError:
    return ApiError(
        status.HTTP_409_CONFLICT, "The copy lease is not held by this token.", reason=LEASE_LOST
    )


class LeaseAsk(BaseModel):
    token: UUID
    ttl_s: float = Field(gt=0, le=MAX_TTL)
    wait_s: float = Field(default=0, ge=0, le=MAX_WAIT)


class LeaseRenew(BaseModel):
    token: UUID
    ttl_s: float = Field(default=COPY_LEASE_TTL, gt=0, le=MAX_TTL)


class LeaseHeld(BaseModel):
    token: UUID
    expires_at: datetime


@router.post("/copy-leases/{key:path}", name="crud_print_acquire_copy_lease")
async def acquire_copy_lease(key: str, body: LeaseAsk, uploads: UploadsDep) -> LeaseHeld:
    expires = await CopyLeases(uploads.pool).acquire(key, str(body.token), body.ttl_s, body.wait_s)
    if expires is None:
        raise ApiError(
            status.HTTP_409_CONFLICT, "Another holder keeps the copy lease.", reason=LEASE_BUSY
        )
    return LeaseHeld(token=body.token, expires_at=expires)


@router.put("/copy-leases/{key:path}", name="crud_print_renew_copy_lease")
async def renew_copy_lease(key: str, body: LeaseRenew, uploads: UploadsDep) -> LeaseHeld:
    expires = await CopyLeases(uploads.pool).renew(key, str(body.token), body.ttl_s)
    if expires is None:
        raise _lease_lost()
    return LeaseHeld(token=body.token, expires_at=expires)


@router.delete(
    "/copy-leases/{key:path}",
    name="crud_print_release_copy_lease",
    status_code=status.HTTP_204_NO_CONTENT,
)
async def release_copy_lease(key: str, token: UUID, uploads: UploadsDep) -> None:
    await CopyLeases(uploads.pool).release(key, str(token))


@router.get("/uploads/same-content", name="crud_print_same_content")
async def same_content(
    uploads: UploadsDep, target_key: str, content_key: str, folder_id: int | None = None
) -> list[HeldCopy]:
    found = await uploads.same_content(folder_id, target_key, content_key)
    return [HeldCopy(output_id=output_id, upload=copy) for output_id, copy in found]


@router.get("/uploads/shared", name="crud_print_shared_uploads")
async def shared_uploads(
    uploads: UploadsDep, output_id: str, id: Annotated[list[int], Query(default_factory=list)]
) -> list[int]:
    return sorted(await uploads.shared(id, output_id))


@router.get("/uploads/recorded", name="crud_print_recorded_uploads")
async def recorded_uploads(
    uploads: UploadsDep, id: Annotated[list[int], Query(default_factory=list)]
) -> list[int]:
    return sorted(await uploads.recorded(id))


@router.get("/uploads/recorded-files", name="crud_print_recorded_files")
async def recorded_files(
    uploads: UploadsDep, id: Annotated[list[int], Query(default_factory=list)]
) -> list[int]:
    return sorted(await uploads.recorded_files(id))


@router.get("/uploads/sent-between", name="crud_print_sent_between")
async def sent_between(output_id: str, uploads: UploadsDep) -> SentBetween | None:
    window = await uploads.sent_between(output_id)
    return None if window is None else SentBetween(first_upload=window[0], last_slice=window[1])


@router.post(
    "/uploads/touch", name="crud_print_touch_upload", status_code=status.HTTP_204_NO_CONTENT
)
async def touch_upload(body: CopyKey, uploads: UploadsDep) -> None:
    await uploads.touch(body.output_id, body.library_file_id)


@router.post(
    "/uploads/forget", name="crud_print_forget_upload", status_code=status.HTTP_204_NO_CONTENT
)
async def forget_upload(body: CopyKey, uploads: UploadsDep) -> None:
    await uploads.forget(body.output_id, body.library_file_id)


@router.post(
    "/uploads/forget-files",
    name="crud_print_forget_upload_files",
    status_code=status.HTTP_204_NO_CONTENT,
)
async def forget_upload_files(body: FileIds, uploads: UploadsDep) -> None:
    await uploads.forget_files(body.ids)


@router.post("/slices", name="crud_print_record_slice", status_code=status.HTTP_204_NO_CONTENT)
async def record_slice(body: SliceWrite, uploads: UploadsDep) -> None:
    await uploads.record_sliced(body.output_id, body.library_file_id, body.sliced)


@router.get("/slices", name="crud_print_slices_of")
async def slices_of(
    output_id: str, library_file_id: int, preset_key: str, uploads: UploadsDep
) -> list[SlicedCopy]:
    return await uploads.slices_of(output_id, library_file_id, preset_key)


@router.post(
    "/slices/{sliced_id}/forget",
    name="crud_print_forget_slice",
    status_code=status.HTTP_204_NO_CONTENT,
)
async def forget_slice(sliced_id: int, output_id: str, uploads: UploadsDep) -> None:
    """One subject's slice in ``sliced_id``."""
    await uploads.forget_slice(output_id, sliced_id)


@router.post(
    "/slices/{sliced_id}/gone",
    name="crud_print_forget_gone_slice",
    status_code=status.HTTP_204_NO_CONTENT,
)
async def forget_gone_slice(sliced_id: int, uploads: UploadsDep) -> None:
    """Every subject's slice in ``sliced_id``: Bambuddy no longer has the file."""
    await uploads.forget_gone_slice(sliced_id)


@router.put(
    "/slices/{sliced_id}/hash",
    name="crud_print_record_slice_hash",
    status_code=status.HTTP_204_NO_CONTENT,
)
async def record_slice_hash(sliced_id: int, body: SliceHash, uploads: UploadsDep) -> None:
    await uploads.record_slice_hash(body.output_id, sliced_id, body.file_hash)


def _once(
    uploads: BambuddyUploadStore,
    key: str,
    route: str,
    body: dict[str, Any],
    write: Callable[[Connection[DictRow]], Any],
) -> Any:
    """``write``'s JSON answer, once per Idempotency-Key ``key``: the write and its
    ledger row in one transaction (plan D5)."""
    return _once_on(uploads.pool, key, route, body, write)


def _once_on(
    pool: ConnectionPool[Connection[DictRow]],
    key: str,
    route: str,
    body: dict[str, Any],
    write: Callable[[Connection[DictRow]], Any],
) -> Any:
    """`_once` on ``pool``."""
    with pool.connection() as conn:
        return idempotent_write(
            conn, "print", key, route, body, lambda: Replay(200, write(conn))
        ).body


@router.post(
    "/slice-starts", name="crud_print_record_slice_start", status_code=status.HTTP_204_NO_CONTENT
)
async def record_slice_start(
    body: SliceStart, uploads: UploadsDep, idempotency_key: MaybeIdempotencyKey = None
) -> None:
    """A plain insert: once per ``Idempotency-Key``, so a resend records one start."""
    key = required_key(idempotency_key)
    await asyncio.to_thread(
        _once,
        uploads,
        key,
        SLICE_START_ROUTE,
        body.model_dump(mode="json"),
        lambda conn: BambuddyUploadStore.record_slice_start_in(
            conn, body.library_file_id, body.job_id
        ),
    )


# -- background slices, project targets, folderless projects, touches (Q16, Q18) ----


class PreviewSliced(BaseModel):
    sliced_file_id: int
    name: str | None = None


class Claimed(BaseModel):
    #: False when the sweep took the slice first.
    claimed: bool


class Folderless(BaseModel):
    name: str
    parent_id: int | None = None


class Touch(BaseModel):
    kind: DestinationKind
    target_id: int


PREVIEW_ROUTE = "POST /previews"
CLAIM_ROUTE = "POST /previews/{row_id}/claim"


@router.post("/previews", name="crud_print_record_preview", status_code=status.HTTP_204_NO_CONTENT)
async def record_preview(
    body: PreviewSlice, uploads: UploadsDep, idempotency_key: MaybeIdempotencyKey = None
) -> None:
    """A plain insert: once per ``Idempotency-Key``, so a resend records one slice."""
    key = required_key(idempotency_key)
    await asyncio.to_thread(
        _once,
        uploads,
        key,
        PREVIEW_ROUTE,
        body.model_dump(mode="json"),
        lambda conn: BambuddyUploadStore.record_preview_in(conn, body),
    )


@router.get("/previews", name="crud_print_previews_for")
async def previews_for(
    library_file_id: int, preset_key: str, uploads: UploadsDep
) -> list[PreviewSlice]:
    return await uploads.previews_for(library_file_id, preset_key)


@router.get("/previews/find", name="crud_print_find_preview")
async def find_preview(job_id: int, subject: str, uploads: UploadsDep) -> PreviewSlice | None:
    return await uploads.preview(job_id, subject)


@router.put(
    "/previews/{row_id}/sliced",
    name="crud_print_preview_sliced",
    status_code=status.HTTP_204_NO_CONTENT,
)
async def preview_sliced(row_id: int, body: PreviewSliced, uploads: UploadsDep) -> None:
    await uploads.preview_sliced(row_id, body.sliced_file_id, body.name)


@router.post(
    "/previews/{row_id}/retire",
    name="crud_print_retire_preview",
    status_code=status.HTTP_204_NO_CONTENT,
)
async def retire_preview(row_id: int, uploads: UploadsDep) -> None:
    await uploads.retire_preview(row_id)


@router.post("/previews/{row_id}/claim", name="crud_print_claim_preview")
async def claim_preview(
    row_id: int, uploads: UploadsDep, idempotency_key: MaybeIdempotencyKey = None
) -> Claimed:
    """Once per ``Idempotency-Key``: a claim won answers true to its resend, though the
    slice was retired since, so the run queues the file it holds."""
    key = required_key(idempotency_key)
    answer = await asyncio.to_thread(
        _once,
        uploads,
        key,
        CLAIM_ROUTE,
        {"row_id": row_id},
        lambda conn: {"claimed": BambuddyUploadStore.claim_preview_in(conn, row_id)},
    )
    return Claimed.model_validate(answer)


@router.get("/project-targets/{project_id}", name="crud_print_project_target")
async def project_target(project_id: int, uploads: UploadsDep) -> ProjectTarget | None:
    return await uploads.project_target(project_id)


@router.put(
    "/project-targets/{project_id}",
    name="crud_print_remember_project_target",
    status_code=status.HTTP_204_NO_CONTENT,
)
async def remember_project_target(
    project_id: int, body: ProjectTarget, uploads: UploadsDep
) -> None:
    await uploads.remember_project_target(project_id, body)


@router.get("/folderless", name="crud_print_folderless")
async def folderless(name: str, uploads: UploadsDep, parent_id: int | None = None) -> list[int]:
    return await uploads.folderless(name, parent_id)


@router.put(
    "/folderless/{project_id}",
    name="crud_print_remember_folderless",
    status_code=status.HTTP_204_NO_CONTENT,
)
async def remember_folderless(project_id: int, body: Folderless, uploads: UploadsDep) -> None:
    await uploads.remember_folderless(project_id, body.name, body.parent_id)


@router.delete(
    "/folderless/{project_id}",
    name="crud_print_forget_folderless",
    status_code=status.HTTP_204_NO_CONTENT,
)
async def forget_folderless(project_id: int, uploads: UploadsDep) -> None:
    await uploads.forget_folderless(project_id)


@router.post(
    "/destination-touches",
    name="crud_print_touch_destination",
    status_code=status.HTTP_204_NO_CONTENT,
)
async def touch_destination(body: Touch, uploads: UploadsDep) -> None:
    await uploads.touch_destination(body.kind, body.target_id)


# -- the rack hotends' usage (Q27, area ``rack``, #5298 Task 30) -------------------------


#: The most serials one rack call takes. A rack holds six hotends (`rack/rank.py`
#: `POSITIONS`, positions 1-6) and the callers send one rack's at a time; 64 is far above
#: that, and bounds the ``IN`` list a buggy caller could send.
RACK_SERIALS_MAX = 64
#: The longest serial taken: a hotend's serial is a short code.
RACK_SERIAL_CHARS = 128
RackSerial = Annotated[str, Field(max_length=RACK_SERIAL_CHARS)]


class RackSeen(BaseModel):
    #: The registry printer (#5167); none for a printer the registry does not hold.
    printer: UUID | None = None
    serials: list[RackSerial] = Field(max_length=RACK_SERIALS_MAX)


class RackSerials(BaseModel):
    serials: list[RackSerial] = Field(max_length=RACK_SERIALS_MAX)


class RackUsageRow(BaseModel):
    """`rack/rank.py` `Usage`."""

    prints: int
    print_seconds: int
    grams: float
    first_seen_at: datetime | None
    pending: int
    last_used_at: datetime | None


class RackPicks(BaseModel):
    queue_item_id: int
    printer: UUID | None = None
    picks: list[PickedHotend]
    copies: int = 1


class RackPrints(BaseModel):
    archive_id: int
    queue_item_id: int
    settled_at: datetime
    print_seconds: int | None = None
    grams: float | None = None


class RackLanPicks(BaseModel):
    run_id: str
    subtask_name: str
    printer: UUID | None = None
    #: A start with no attributable pick saves none (`save_lan_picks`), so none is sent.
    picks: list[PickedHotend] = Field(min_length=1)


class RackSettleLan(BaseModel):
    run_id: str
    subtask_name: str | None = None
    timed: bool = True


class RackSettleLanEnded(BaseModel):
    printer: UUID
    subtask_name: str
    ended_at: datetime
    timed: bool = True


class RackWritten(BaseModel):
    #: The rows the write wrote; a resend under its key answers the first write's.
    written: int


RACK_PICKS_ROUTE = "POST /rack/picks"
RACK_PRINTS_ROUTE = "POST /rack/prints"
RACK_LAN_PICKS_ROUTE = "POST /rack/lan-picks"
RACK_SETTLE_LAN_ROUTE = "POST /rack/settle-lan"
RACK_SETTLE_LAN_ENDED_ROUTE = "POST /rack/settle-lan-ended"


async def _rack_once(
    rack: RackUsageStore,
    key: str | None,
    route: str,
    body: BaseModel,
    write: Callable[[Connection[DictRow]], int],
) -> RackWritten:
    """``write`` once per ``Idempotency-Key``, with its ledger row in its transaction on
    the rack store's pool (plan D5): a resend answers the rows the first write wrote."""
    required = required_key(key)

    def once() -> Any:
        return _once_on(
            rack.pool,
            required,
            route,
            body.model_dump(mode="json"),
            lambda conn: {"written": write(conn)},
        )

    return RackWritten.model_validate(await asyncio.to_thread(once))


@router.post("/rack/seen", name="crud_print_rack_seen", status_code=status.HTTP_204_NO_CONTENT)
async def rack_seen(body: RackSeen, rack: RackUsageDep) -> None:
    """Natural: an upsert by serial, which never moves ``first_seen_at``."""
    printer = None if body.printer is None else str(body.printer)
    await rack.seen(printer, body.serials)


@router.post("/rack/usage", name="crud_print_rack_usage")
async def rack_usage(body: RackSerials, rack: RackUsageDep) -> dict[str, RackUsageRow]:
    """A read, sent as a ``POST`` so the serials stay out of the URL (spec §7)."""
    usage = await rack.usage(body.serials)
    return {
        serial: RackUsageRow.model_validate(dataclasses.asdict(used))
        for serial, used in usage.items()
    }


@router.get("/rack/picked", name="crud_print_rack_picked")
async def rack_picked(
    rack: RackUsageDep, id: Annotated[list[int], Query(default_factory=list)]
) -> list[int]:
    return sorted(await rack.picked_items(id))


@router.get("/rack/recorded-archives", name="crud_print_rack_recorded_archives")
async def rack_recorded_archives(
    rack: RackUsageDep, id: Annotated[list[int], Query(default_factory=list)]
) -> list[int]:
    return sorted(await rack.recorded_archives(id))


@router.post("/rack/picks", name="crud_print_rack_picks")
async def rack_picks(
    body: RackPicks, rack: RackUsageDep, idempotency_key: MaybeIdempotencyKey = None
) -> RackWritten:
    """A Bambuddy queue item's picks and their spools, in one transaction. ``ON CONFLICT
    DO NOTHING`` keeps the state, but the answer counts the rows written, so once per
    ``Idempotency-Key``."""
    printer = None if body.printer is None else str(body.printer)
    return await _rack_once(
        rack,
        idempotency_key,
        RACK_PICKS_ROUTE,
        body,
        lambda conn: RackUsageStore.record_picks_in(
            conn, body.queue_item_id, printer, body.picks, body.copies
        ),
    )


@router.post("/rack/prints", name="crud_print_rack_prints")
async def rack_prints(
    body: RackPrints, rack: RackUsageDep, idempotency_key: MaybeIdempotencyKey = None
) -> RackWritten:
    """A settled archive's print rows: once per ``Idempotency-Key``, as `rack_picks`."""
    return await _rack_once(
        rack,
        idempotency_key,
        RACK_PRINTS_ROUTE,
        body,
        lambda conn: RackUsageStore.record_prints_in(
            conn,
            body.archive_id,
            body.queue_item_id,
            body.settled_at,
            body.print_seconds,
            body.grams,
        ),
    )


@router.post("/rack/lan-picks", name="crud_print_rack_lan_picks")
async def rack_lan_picks(
    body: RackLanPicks, rack: RackUsageDep, idempotency_key: MaybeIdempotencyKey = None
) -> RackWritten:
    """A LAN start's picks: the earlier pick's rows deleted and the new ones inserted in
    one transaction on the API, with the ledger row (plans D5, D6). Once per
    ``Idempotency-Key``: a resend after a lost answer neither moves ``picked_at`` nor
    writes again."""
    printer = None if body.printer is None else str(body.printer)
    return await _rack_once(
        rack,
        idempotency_key,
        RACK_LAN_PICKS_ROUTE,
        body,
        lambda conn: RackUsageStore.record_lan_picks_in(
            conn, body.run_id, body.subtask_name, printer, body.picks
        ),
    )


@router.post("/rack/settle-lan", name="crud_print_rack_settle_lan")
async def rack_settle_lan(
    body: RackSettleLan, rack: RackUsageDep, idempotency_key: MaybeIdempotencyKey = None
) -> RackWritten:
    """A LAN run's open picks settled, as `RackUsageStore.settle_lan`: once per
    ``Idempotency-Key``."""
    return await _rack_once(
        rack,
        idempotency_key,
        RACK_SETTLE_LAN_ROUTE,
        body,
        lambda conn: RackUsageStore.settle_lan_in(conn, body.run_id, body.subtask_name, body.timed),
    )


@router.post("/rack/settle-lan-ended", name="crud_print_rack_settle_lan_ended")
async def rack_settle_lan_ended(
    body: RackSettleLanEnded, rack: RackUsageDep, idempotency_key: MaybeIdempotencyKey = None
) -> RackWritten:
    """A LAN start's open picks settled as its printer's report ends it, as
    `RackUsageStore.settle_lan_ended`: once per ``Idempotency-Key``."""
    return await _rack_once(
        rack,
        idempotency_key,
        RACK_SETTLE_LAN_ENDED_ROUTE,
        body,
        lambda conn: RackUsageStore.settle_lan_ended_in(
            conn, str(body.printer), body.subtask_name, body.ended_at, body.timed
        ),
    )


# -- held presets and native slices (Q30, area ``spools``); a native run's SB spools ------


class SettleUses(BaseModel):
    run_id: str
    stages: list[str]


#: The most trays one read names: an H2C's four AMS units of four trays, its HT units
#: and its external spools fit many times over.
MAX_TRAYS = 64
#: The most SB spool numbers one presets read names: one per tray it read.
MAX_NUMBERS = MAX_TRAYS
#: The most Bambuddy assignments one rows read sends: a tray each, over every printer
#: Bambuddy has (#6262 Task 7).
MAX_ASSIGNMENTS = 1024
#: The most Bambuddy spool ids one ``bb-to-sb`` read names: one per slot of a plan.
MAX_BB_IDS = 256


class TraysAsk(BaseModel):
    printer_id: UUID
    seen: list[SeenTray] = Field(max_length=MAX_TRAYS)


class PresetsAsk(BaseModel):
    numbers: list[int] = Field(max_length=MAX_NUMBERS)


class RowsAsk(BaseModel):
    bb_assignments: list[SpoolAssignment] = Field(default_factory=list, max_length=MAX_ASSIGNMENTS)


class BbIdsAsk(BaseModel):
    ids: list[int] = Field(max_length=MAX_BB_IDS)


class PrintUsesBody(BaseModel):
    run_id: str = Field(min_length=1, max_length=200)
    subtask: str = Field(min_length=1, max_length=200)
    uses: list[SlotUse] = Field(max_length=MAX_TRAYS)


class PrintUsesRecorded(BaseModel):
    #: The events this call booked; a resend under its key answers the first's.
    recorded: int


class PrintUsesSettled(BaseModel):
    #: Whether this settle booked any use; a resend under its key answers the first's.
    settled: bool


class FilamentPresetRow(BaseModel):
    """One of ScadBuddy's own filament or process presets as a native run's catalogue
    reads it (`slicing/own_presets.py` `OwnRow`, #7176, #9991)."""

    id: int
    name: str
    sha256: str
    filament_type: str | None = None
    filament_colour: str | None = None
    compatible_printers: list[str] = Field(default_factory=list)
    bb_preset_id: int | None = None
    kind: PresetKind = "filament"


class SliceStartAsk(BaseModel):
    workflow_id: str = Field(min_length=1, max_length=200)
    subject: str = Field(min_length=1)
    library_file_id: int
    plate_id: int
    preset_key: str = Field(min_length=1)
    fresh: bool = False


PRINT_USES_ROUTE = "POST /filament/print-uses"
SETTLE_PRINT_USES_ROUTE = "POST /filament/print-uses/settle"


@router.post(
    "/filament/trays",
    name="crud_print_filament_trays",
    summary="The SB spool in each tray a printer reports",
    description=(
        "The SB spool each of `seen` (the printer's trays, from its stored report) holds,"
        " as the API's own inventory reads them (#6262). The trays only: `shelf` is"
        " always empty: a native plan reads the SB spools no tray holds through"
        " `…/filament/rows` (#8683). A read, sent as a `POST` so the trays' RFID keys"
        " stay out of the URL."
    ),
)
async def filament_trays(body: TraysAsk, filament: FilamentDep) -> TrayView:
    """Natural: a read."""
    view = await asyncio.to_thread(filament.inventory.trays, body.printer_id, body.seen)
    return TrayView(trays=view.trays, shelf=[])


@router.post(
    "/filament/presets",
    name="crud_print_filament_presets",
    summary="SB spools' effective presets, by number",
    description=(
        "Each SB spool's effective slicer presets (its own over its type's), by its"
        " number; a number no spool has is left out (#6262 F1). A read."
    ),
)
async def filament_presets(
    body: PresetsAsk, filament: FilamentDep
) -> dict[int, list[EffectivePreset]]:
    """Natural: a read."""
    return await filament.presets.presets(body.numbers)


@router.post(
    "/filament/rows",
    name="crud_print_filament_rows",
    summary="Every SB spool, its tray and its Bambuddy spool",
    description=(
        "Every unarchived SB spool by number, the tray it is in and the Bambuddy spool it"
        " is linked to: the Bambuddy path's print picker (#6262 Task 7). A spool's tray is"
        " the one a registry printer's latest report holds it in, else the one"
        " `bb_assignments` (Bambuddy's `GET /inventory/assignments`) puts its linked"
        " Bambuddy spool in. A read, sent as a `POST` for its body."
    ),
)
async def filament_rows(body: RowsAsk, filament: FilamentDep) -> list[FilamentInventorySpool]:
    """Natural: a read."""
    return await asyncio.to_thread(filament.inventory.rows, bb_assignments=body.bb_assignments)


@router.post(
    "/filament/bb-to-sb",
    name="crud_print_filament_bb_to_sb",
    summary="The SB spool number of each Bambuddy spool id",
    description=(
        "The SB spool number each of `ids` (Bambuddy spool ids, as a plan from before #6262"
        " Task 7 names them) is linked to through `filament_bb_links`; an unlinked id is"
        " left out. A read."
    ),
)
async def filament_bb_to_sb(body: BbIdsAsk, filament: FilamentDep) -> dict[int, int]:
    """Natural: a read."""
    return await asyncio.to_thread(filament.inventory.bb_to_sb, body.ids)


@router.post(
    "/filament/print-uses",
    name="crud_print_filament_print_uses",
    summary="Book what a LAN start uses of SB spools",
    description=(
        "A `print_started` estimate per slot at the plate's start (#6262), in one"
        " transaction with its ledger row: once per `Idempotency-Key`, so a resend answers"
        " the count the first booked."
    ),
)
async def record_print_uses(
    body: PrintUsesBody, settings: SettingsStoreDep, idempotency_key: MaybeIdempotencyKey = None
) -> PrintUsesRecorded:
    key = required_key(idempotency_key)

    def write(conn: Connection[DictRow]) -> dict[str, Any]:
        recorded = print_uses.record_uses_in(conn, body.run_id, body.subtask, body.uses)
        return {"recorded": recorded}

    answer = await asyncio.to_thread(
        _once_on,
        settings.pool,
        key,
        PRINT_USES_ROUTE,
        body.model_dump(mode="json"),
        write,
    )
    return PrintUsesRecorded.model_validate(answer)


@router.post(
    "/filament/print-uses/settle",
    name="crud_print_filament_print_uses_settle",
    summary="Settle what a LAN run used of SB spools",
    description=(
        "Each of the run's estimates replaced by its `print_ended` (#6262): its sliced"
        " grams for a start that ended `done`, else 0. Under the spools' row locks, whole,"
        " in one transaction with its ledger row: once per `Idempotency-Key`."
    ),
)
async def settle_print_uses(
    body: SettleUses, settings: SettingsStoreDep, idempotency_key: MaybeIdempotencyKey = None
) -> PrintUsesSettled:
    key = required_key(idempotency_key)

    def write(conn: Connection[DictRow]) -> dict[str, Any]:
        return {"settled": print_uses.settle_uses_in(conn, body.run_id, body.stages)}

    answer = await asyncio.to_thread(
        _once_on,
        settings.pool,
        key,
        SETTLE_PRINT_USES_ROUTE,
        body.model_dump(mode="json"),
        write,
    )
    return PrintUsesSettled.model_validate(answer)


def _sync(
    filament: FilamentDep, settings: SettingsStoreDep, inventory: InventoryDep
) -> LocalFilamentSync:
    return LocalFilamentSync(filament, settings, inventory.core)


SyncDep = Annotated[LocalFilamentSync, Depends(_sync)]


@router.get(
    "/filament/sync/directions",
    name="crud_print_filament_sync_directions",
    summary="Which way each kind of filament data moves",
    description=(
        "The stored `filament_sync` (#6265 R-T8-2): a pass reads it before Bambuddy, and"
        " skips the pass when no data type pushes."
    ),
)
async def filament_sync_directions(sync: SyncDep) -> FilamentSync:
    return await sync.directions()


@router.post(
    "/filament/sync/plan",
    name="crud_print_filament_sync_plan",
    summary="The writes SB wants Bambuddy to take next",
    description=(
        "What SB wants Bambuddy to hold, from the `snapshot` the print worker read of it,"
        " at most `limit` writes (#6265): a pass's rounds together stay within 200. The"
        " route reads `filament_sync` and the timer's interval itself. A kept create"
        " records its intent in this call, so a plan sent again plans the same create"
        " from that intent. A snapshot of another Bambuddy than the configured one plans"
        " nothing and answers `instance_changed` (#6773). `unconfirmed` is left out when"
        " it is empty (#6688). A caller that goes away rolls the plan back unless it had"
        " already reached its commit; a plan sent again is safe either way. A call while"
        " another plan or results call of the instance runs is 503 `sync_busy` (#6902)."
    ),
    response_model=SyncPlan,
)
async def filament_sync_plan(body: PlanRequest, sync: SyncDep, request: Request) -> JSONResponse:
    """Natural: a plan sent again finds the intent it recorded. With nothing unconfirmed
    the key is left out, so a print worker from before it takes the plan (R-6688-11).
    Single-flight and cancelled with its caller (#6902): `_sync_call`."""
    planned = await _sync_call(
        request, lambda token: sync.plan(body.snapshot, body.limit, cancel=token)
    )
    return JSONResponse(without_empty_unconfirmed(planned))


@router.post(
    "/filament/sync/results",
    name="crud_print_filament_sync_results",
    summary="Record what Bambuddy answered to a plan's writes",
    description=(
        "Records the answers to `writes` (#6265): each is checked against SB's links, and"
        " a result whose write names no SB item, or another Bambuddy row, is ignored. A"
        ' list `PUT`\'s answer is `{"k_profiles": rows}` or `{"suppliers": rows}`. Answers'
        " the counts of items linked, updated, failed and unlinked. Results for another"
        " Bambuddy than the configured one are all ignored (#6773). The round is one"
        " transaction: a caller that goes away rolls it back whole unless it had already"
        " reached its commit; results sent again are safe either way. A call while"
        " another plan or results call of the instance runs is 503 `sync_busy` (#6902)."
    ),
)
async def filament_sync_results(
    body: ResultsRequest, sync: SyncDep, request: Request
) -> ResultsReport:
    """Natural: a result sent again finds its item linked or recorded and is ignored, and a
    refusal sent again with the plan's `pass_id` adds no attempt (R-T6-5). Single-flight
    and cancelled with its caller (#6902): `_sync_call`."""
    return await _sync_call(
        request,
        lambda token: sync.results(
            body.instance, body.writes, body.results, body.pass_id, body.unconfirmed, token
        ),
    )


async def _sync_call[T](request: Request, work: Callable[[CancelToken], Awaitable[T]]) -> T:
    """A plan or results call (#6902): its work stops and rolls back when the print worker
    goes away (`until_disconnect`) before the work reached its commit, and a call while
    another of the instance runs is 503 `SYNC_BUSY`, which the worker's client tries again
    after a backoff, so a retry never runs beside a call that has not ended yet."""
    try:
        return await until_disconnect(request, work)
    except SyncBusyError as busy:
        raise ApiError(status.HTTP_503_SERVICE_UNAVAILABLE, str(busy), reason=SYNC_BUSY) from None


@router.post(
    "/filament/sync/pass",
    name="crud_print_filament_sync_pass",
    summary="Record what one sync pass did",
    status_code=status.HTTP_204_NO_CONTENT,
    description=(
        "Writes the sync's state row (#6265): the pass's time and counts, its error, and"
        " the time of the last clean pass only when `error` is null; and the pass's history"
        " row (#6905), the history row only for an `instance_changed` pass."
    ),
)
async def filament_sync_pass(body: SyncPassResult, sync: SyncDep) -> None:
    """Natural: the state row is set, and the history row is keyed by ``pass_id``, so a
    second send of one pass adds nothing."""
    await sync.record_pass(body)


def _pull(
    filament: FilamentDep, settings: SettingsStoreDep, inventory: InventoryDep
) -> LocalBbPull:
    return LocalBbPull(filament, settings.load, inventory=inventory.core)


PullDep = Annotated[LocalBbPull, Depends(_pull)]


async def _for_configured[T](write: Awaitable[T]) -> T:
    try:
        return await write
    except PullInstanceChangedError:
        raise ApiError(
            status.HTTP_409_CONFLICT,
            "the body was read from another Bambuddy than the configured one, or the"
            " Bambuddy links belong to another one",
            reason=INSTANCE_CHANGED,
        ) from None


@router.post(
    "/filament/pull",
    name="crud_print_filament_pull",
    summary="Pull what the print worker read of Bambuddy into SB",
    description=(
        "The Bambuddy pull's SB side (#6772): the spools, usage rows, suppliers, locations"
        " and spool catalog the print worker read, pulled into SB's tables as the spool"
        " refresh pulled them (`filament/bambuddy_pull.py`); the API calls no Bambuddy."
        " Answers the pull's report and the date from which the worker reads Bambuddy's"
        " archives for the usage rows not booked yet. 409 `instance_changed` for a read of"
        " another Bambuddy than the configured one, or while the links belong to another"
        " Bambuddy (#6845)."
    ),
)
async def filament_pull(body: PullBody, sync: PullDep, request: Request) -> PullApplied:
    """Natural: a pull of the same rows changes nothing the first did not. It stops when
    the print worker goes away (#6902, `until_disconnect`)."""
    return await _for_configured(
        until_disconnect(request, lambda token: sync.apply(body, cancel=token))
    )


@router.post(
    "/filament/pull/usage",
    name="crud_print_filament_pull_usage",
    summary="Book Bambuddy's usage rows the print worker read",
    description=(
        "BB's usage rows booked on linked spools, matched to the archives the worker read"
        " (#6772, `filament/bambuddy_usage.py`). 409 `instance_changed` as the pull's."
    ),
)
async def filament_pull_usage(body: UsageBody, sync: PullDep, request: Request) -> UsageBooked:
    """Natural: a row's ``bb_usage`` event names it, so it is booked once. It rolls back
    when the print worker goes away before the booking reached its commit (#6902,
    `until_disconnect`)."""
    return await _for_configured(
        until_disconnect(request, lambda token: sync.book_usage(body, cancel=token))
    )


@router.post(
    "/filament/pull/ha-states",
    name="crud_print_filament_pull_ha_states",
    summary="Record Bambuddy's Home Assistant states as sensor readings",
    status_code=status.HTTP_204_NO_CONTENT,
    description=(
        "Each state a reading of the Home Assistant sensor naming its entity (#6268, #6772);"
        " `states` null (the read failed) marks every such sensor unreachable. 409"
        " `instance_changed` for a read of another Bambuddy than the configured one; the"
        " links' instance does not stop it, as sensors are not spool data (#6845)."
    ),
)
async def filament_pull_ha_states(body: HaBody, sync: PullDep) -> None:
    """Natural: a reading of the same value within 15 minutes is not stored again."""
    await _for_configured(sync.ha_states(body))


@router.post(
    "/filament/pull/trays",
    name="crud_print_filament_pull_trays",
    summary="Set the untagged trays right by Bambuddy's assignments",
    description=(
        "Each untagged tray whose placed spool disagrees with the printer's report takes"
        " the spool Bambuddy assigns it, when that one agrees (#6713, #6772). Answers how"
        " many trays moved. 409 `instance_changed` as the pull's."
    ),
)
async def filament_pull_trays(body: TraysBody, sync: PullDep) -> TraysReconciled:
    """Natural: a tray already set right is left alone."""
    return TraysReconciled(moved=await _for_configured(sync.reconcile_trays(body)))


@router.post(
    "/filament/pull/colours",
    name="crud_print_filament_pull_colours",
    summary="Fill the colour catalog from Bambuddy's",
    description=(
        "Bambuddy's colour catalog (`GET /inventory/colors`) the worker read, written into"
        " SB's (#6907, `filament/colour_catalog.py`): each entry linked by its Bambuddy id,"
        " else matched by maker, name and material; a row a person made or edited is left"
        " as it is. 409 `instance_changed` as the pull's."
    ),
)
async def filament_pull_colours(body: ColoursBody, sync: PullDep) -> ColoursApplied:
    """Natural: the same entries write nothing the first did not."""
    return await _for_configured(sync.colours(body))


# -- a sensor's alert notifications (area ``sensor-notify``, #6646) ----------------------

CLAIM_NOTIFICATIONS_ROUTE = "POST /filament/sensor-notifications/claim"


@router.post(
    "/filament/sensor-notifications/claim",
    name="crud_print_sensor_notifications_claim",
    summary="Claim the sensor notifications to send",
    description=(
        "Up to `limit` (at most 20) queued sensor notifications marked `sending`, oldest"
        " reading first, each with its title and message (#6646). First it ends the rows"
        " no claim sends: `sending` for over 10 minutes (`interrupted`), a sensor's whose"
        " `notify` is off or that or its place is archived (`cancelled`), and each but the"
        " newest of a sensor (`superseded`). Once per `Idempotency-Key`: a claim sent again"
        " answers the rows it claimed."
    ),
)
async def claim_sensor_notifications(
    body: m.NotificationClaim,
    settings: SettingsStoreDep,
    idempotency_key: MaybeIdempotencyKey = None,
) -> list[m.ClaimedNotification]:
    key = required_key(idempotency_key)

    def write(conn: Connection[DictRow]) -> list[dict[str, Any]]:
        return [row.model_dump(mode="json") for row in sensors.claim_on(conn, body.limit)]

    answer = await asyncio.to_thread(
        _once_on,
        settings.pool,
        key,
        CLAIM_NOTIFICATIONS_ROUTE,
        body.model_dump(mode="json"),
        write,
    )
    return [m.ClaimedNotification.model_validate(row) for row in answer]


@router.post(
    "/filament/sensor-notifications/{notification_id}/end",
    name="crud_print_sensor_notification_end",
    summary="Record how a sensor notification's send ended",
    status_code=status.HTTP_204_NO_CONTENT,
    description=(
        "A claimed notification ended `sent` (`channels`, how many Bambuddy channels took"
        " it), `failed` (`error`, a fixed code of the send) or handed back (`requeue`: the"
        " pass never tried it, so it is `queued` again). A row no longer `sending` is left"
        " as it is."
    ),
)
async def end_sensor_notification(
    notification_id: UUID, body: m.NotificationEnd, settings: SettingsStoreDep
) -> None:
    """Natural: an end sent again finds the row ended and changes nothing."""

    def write() -> None:
        with settings.pool.connection() as conn, conn.transaction():
            sensors.end_on(conn, notification_id, body)

    await asyncio.to_thread(write)


@router.get("/own-presets", name="crud_print_own_presets")
async def own_filament_presets(slicing: SlicingDep) -> list[FilamentPresetRow]:
    """ScadBuddy's own filament and process presets, without their documents (area
    ``own-presets``, #7176, #9991)."""
    return [FilamentPresetRow(**vars(row)) for row in await slicing.own.rows()]


@router.get("/own-presets/documents", name="crud_print_own_preset_documents")
async def filament_preset_documents(
    slicing: SlicingDep,
    id: Annotated[list[int], Query(default_factory=list, max_length=OWN_PRESET_DOCUMENTS_MAX)],
    kind: PresetKind = "filament",
) -> dict[int, dict[str, Any]]:
    """The current documents of ScadBuddy's ``kind`` presets ``id`` (#9991), each without
    print-host credential keys (`core/credentials.py` `strip_credentials`, applied as the
    store reads them); an id with no preset of ``kind`` is left out."""
    documents = await slicing.own.documents(id, kind)
    return {found: strip_credentials(doc) for found, doc in documents.items()}


@router.post("/native-slices/start", name="crud_print_start_native_slice")
async def start_native_slice(body: SliceStartAsk, slicing: SlicingDep) -> NativeSlice:
    """Run whole here, under the lock on the workflow id (plan D6). Natural on that id: a
    start sent again answers the key's newest running or completed row. A copy another
    subject's row holds is 409 ``slice-subject``."""
    try:
        return await slicing.store.start(
            workflow_id=body.workflow_id,
            subject=body.subject,
            library_file_id=body.library_file_id,
            plate_id=body.plate_id,
            preset_key=body.preset_key,
            fresh=body.fresh,
        )
    except SliceSubjectError as error:
        raise ApiError(status.HTTP_409_CONFLICT, str(error), reason=SLICE_SUBJECT) from None


class TransferUrlAsk(BaseModel):
    key: str


@router.post("/transfer-urls", name="crud_print_transfer_url")
async def transfer_url(
    body: TransferUrlAsk, slicing: SlicingDep, runs: PrintRunsDep
) -> TransferUrl:
    """A read URL of ``key``, only if the content index holds it live as a slicer's
    output (see the module docstring), under the content-addressed key of its own bytes
    (`content_index_key`, #6179): a mark or kind on any other key mints nothing. And only
    if it is a sliced file of a run in use (`PrintRunStore.transferable`, #6122). Without a
    content store, an internal URL or a KEK on the API it is 503 ``not_configured``, which
    the worker does not retry."""
    try:
        transfers = slicing.transfers()
    except RuntimeError as error:  # no content store
        raise ApiError(
            status.HTTP_503_SERVICE_UNAVAILABLE, str(error), reason=NOT_CONFIGURED
        ) from None
    try:
        stat = await transfers.content.stat(body.key)
    except psycopg.Error:
        raise  # the CRUD guard's: a passing one is 503 ``database-unavailable``
    except Exception as error:
        # The backend's own text may name the bucket or the object: kept out.
        logger.warning("the content store did not read a transfer key: %s", type(error).__name__)
        raise ApiError(
            status.HTTP_503_SERVICE_UNAVAILABLE,
            "The blob store did not answer. Try again.",
            reason=STORE_UNAVAILABLE,
        ) from None
    if (
        stat is None
        or stat.ref.kind != SLICE_KIND
        or body.key != content_index_key(SLICE_KIND, stat.ref.sha256)
        or any(stat.meta.get(k) != v for k, v in SLICED_OUTPUT_META.items())
        or not await runs.store.transferable(body.key)
    ):
        raise ApiError(status.HTTP_403_FORBIDDEN, "transfer refused", reason=TRANSFER_REFUSED)
    try:
        return transfers.internal_get(body.key, READ_TTL)
    except TransferUnavailableError as error:
        raise ApiError(
            status.HTTP_503_SERVICE_UNAVAILABLE, str(error), reason=NOT_CONFIGURED
        ) from None


# -- whether the API opens access codes, and a virtual printer's sealed one (area
# ``access-codes``, #5298 Task 33) ------------------------------------------------------


#: Bounds on a sealed virtual printer's code: an 8-character code sealed is far shorter,
#: and a context is `seal_context`'s, whose create form carries an Idempotency-Key.
VP_SEALED_MAX = 1024
VP_CONTEXT_PATTERN = r"^vp-access-code:(vp:\d+|new:.+)$"
VP_CONTEXT_MAX = 512


class AccessCodes(BaseModel):
    #: Whether this API pod holds the KEK, so it can open an access code.
    opens: bool


class SealedVirtualCode(BaseModel):
    """A virtual printer's sealed access code (`bambuddy/virtual_printers.py`
    `access_code_request`) and the context its seal is bound to (`seal_context`)."""

    sealed: str = Field(max_length=VP_SEALED_MAX)
    context: str = Field(pattern=VP_CONTEXT_PATTERN, max_length=VP_CONTEXT_MAX)


@router.get("/access-codes", name="crud_print_access_codes")
async def access_codes(printers: PrintersDep) -> AccessCodes:
    """Whether this API can open an access code: the LAN path's gate on the print
    worker (`bambuddy/print_run.py` `_registry_path`), which holds no KEK."""
    return AccessCodes(opens=printers.store.opens_access_codes())


@router.post("/access-codes/virtual-printer", name="crud_print_open_virtual_code")
async def open_virtual_code(
    body: SealedVirtualCode, request: Request, printers: PrintersDep
) -> AccessCode:
    """A virtual printer's access code in plaintext, to ``crud.print`` only: the print
    worker's run sends it to Bambuddy. The API sealed it when it recorded the request,
    under a key derived for this use alone, so this route opens no other secret. The
    answer is ``no-store`` (the CRUD router's headers), and the log names the credential,
    never the code."""
    principal = caller_of(request.scope)
    assert isinstance(principal, Service)
    try:
        code = printers.store.open_virtual_access_code(body.sealed, body.context)
    except KekMissingError:
        raise ApiError(
            status.HTTP_503_SERVICE_UNAVAILABLE,
            "The API has no SCADBUDDY_SECRET_KEY_FILE, so it cannot open an access code.",
            reason=NOT_CONFIGURED,
        ) from None
    except (SealError, ValueError):
        raise ApiError(
            status.HTTP_409_CONFLICT,
            "This access code was sealed under another key; send it again as a new request.",
            reason=ACCESS_CODE_UNREADABLE,
        ) from None
    logger.info(
        "released a virtual printer's access code to service credential %s",
        principal.credential_id,
    )
    return AccessCode(code=code)


#: The longest a status read waits for a running repair, seconds.
MESH_REPAIR_MAX_WAIT_S = 20.0
_SHA256 = re.compile(r"^[0-9a-f]{64}$")


class MeshRepairSource(BaseModel):
    """The file the print worker wrote to a mesh repair's upload URL."""

    pending_key: str = Field(min_length=1, max_length=200)
    size: int = Field(ge=1)


def _mesh_repairs(slicing: SlicingDep, sha256: str) -> MeshRepairs:
    if not _SHA256.fullmatch(sha256):
        raise ApiError(status.HTTP_404_NOT_FOUND, "no such file")
    try:
        repairs = slicing.mesh_repairs()
        # As `Slicing.repairer`: no internal URL or no KEK is ``not_configured`` too.
        slicing.transfers().require_internal()
        return repairs
    except RuntimeError as error:  # no content store, internal URL or KEK
        raise ApiError(
            status.HTTP_503_SERVICE_UNAVAILABLE, str(error), reason=NOT_CONFIGURED
        ) from None


@router.get("/mesh-repairs/{sha256}", name="crud_print_mesh_repair")
async def mesh_repair_status(
    sha256: str,
    slicing: SlicingDep,
    wait: Annotated[float, Query(ge=0, le=MESH_REPAIR_MAX_WAIT_S)] = 0.0,
) -> MeshRepairStatus:
    """Where the mesh repair of the file with ``sha256`` is (area ``mesh-repairs``,
    #10190, `slicing/mesh_repair.py` `MeshRepairs.status`): ``missing`` when the API
    does not hold the file, else the repair is started or joined, and the answer is
    ``running`` or, with the report, ``done``. It waits up to ``wait`` seconds for a
    running repair. A read that starts work another read joins, so natural. A run that
    ended without a result is the state ``failed`` (200) for `MeshRepairs`'
    `FAILED_HOLD` or `TRANSIENT_HOLD`, so the client's retries of a 5xx start no run;
    Temporal not answering is 503 ``mesh_repair_failed``. Without a content store, an
    internal URL or a KEK it
    is 503 ``not_configured``, which the worker does not retry."""
    return await _mesh_repairs(slicing, sha256).status(sha256, wait=wait)


@router.post("/mesh-repairs/{sha256}/upload", name="crud_print_mesh_repair_upload")
async def mesh_repair_upload(sha256: str, slicing: SlicingDep) -> PendingPut:
    """Where the worker writes the file to repair: a PUT URL of the internal blob route
    (`api/internal_blobs.py`, which streams the body to the store under its own size
    limit, `PUT_ROUTE_LIMIT`), and the pending key the worker names in its PUT of
    ``…/mesh-repairs/{sha256}``. So no route of this module reads the file. A URL that
    is never written to stores nothing, so natural."""
    return _mesh_repairs(slicing, sha256).upload()


@router.put("/mesh-repairs/{sha256}", name="crud_print_mesh_repair_source")
async def mesh_repair_source(
    sha256: str, body: MeshRepairSource, slicing: SlicingDep
) -> MeshRepairStatus:
    """Take the file the worker wrote to its upload URL as the file to repair, and start
    its repair. What was written must be ``size`` bytes whose sha256 is the path's (422
    otherwise, as for a pending key nothing was written to), so a second send names the
    same object and joins the same run."""
    repairs = _mesh_repairs(slicing, sha256)
    try:
        await repairs.commit(sha256, body.pending_key, body.size)
    except TransferRecordError:
        raise ApiError(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            "the file written is not the file the path names",
        ) from None
    return await repairs.status(sha256)


@router.get("/mesh-repairs/{sha256}/file", name="crud_print_mesh_repair_file")
async def mesh_repair_file(sha256: str, slicing: SlicingDep) -> TransferUrl:
    """A read URL of the repaired file recorded for the file with ``sha256``
    (`MeshRepairs.read_url`); 404 with no record (the worker asks for the status again,
    which runs the repair again)."""
    url = await _mesh_repairs(slicing, sha256).read_url(sha256)
    if url is None:
        raise ApiError(status.HTTP_404_NOT_FOUND, "no repair of this file is kept")
    return url
