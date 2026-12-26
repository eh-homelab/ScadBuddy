"""The print dialog's runs, answered with 202 and followed to the end (#470, #1052).

``POST /print/outputs/{id}/run`` used to upload, slice, wait for every slice and queue
inside the one request, which the proxies in front cut long before that (Envoy's route
timeout is 15 s). Then (#470) it answered 202 and ran the rest as a task in the API
process, which a restart lost. Now each run is a Temporal workflow, ``PrintRun``
(``workflows/printing.py``, spec 2026-10-01 §5): the route starts it with
update-with-start, and its first activity makes the cheap refusals and inserts the run
here. ``GET /print/runs/{id}`` reads the row, so any replica can answer it.

The row is written only by the workflow's activities (:class:`PrintRunStore`), each
write with its ``print.run`` event in the same transaction.

Idempotency
-----------
A run's key is the subject plus the parsed request body (:func:`run_key`), including
the caller's ``request_id``: one per deliberate Print, reused by every retry of it. The
workflow ID is ``print-<key>``, so a repeat while the run is in flight attaches to it.
With a ``request_id`` a repeat answers with the recorded run for as long as the row is
kept (``print_run_retention_seconds``, :meth:`PrintRunStore.find`); without one, #470's
rule holds: for ``REPEAT_WINDOW`` after a success, or after a failure once it had tried
to queue (``may_have_queued``).

Once a run has tried to queue (``enqueue_attempted``, set by :meth:`PrintRunStore.
start_enqueue` before the first ``POST /queue/``) the print may be on Bambuddy's queue
even if the run then failed: that POST timed out, or plate 1 was queued before plate 2
failed. Such a run is ``may_have_queued``.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import threading
import time
from collections.abc import Awaitable, Callable, Iterable, Sequence
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Any, Literal, LiteralString, Protocol

from psycopg import Connection
from psycopg.rows import DictRow
from psycopg.types.json import Jsonb
from psycopg_pool import ConnectionPool
from pydantic import BaseModel, Field, computed_field, model_validator

from scadbuddy.activity.index import ActivityIndex
from scadbuddy.bambuddy.activity import row_of
from scadbuddy.bambuddy.print_run import PrintRunRequest, PrintRunResult
from scadbuddy.bambuddy.progress import PrintProgress, from_failed_run, queue_url
from scadbuddy.bambuddy.subject import PrintSubject
from scadbuddy.core.events import Event, PrintBlocked, PrintRunEvent, PrintUnblocked
from scadbuddy.core.problems import DATABASE_ERRORS
from scadbuddy.crud.client import CrudUnavailableError
from scadbuddy.library.settings_store import StoredSettings
from scadbuddy.operations.kinds import without_bb_ids
from scadbuddy.printers.lan_models import Block, LanStopped
from scadbuddy.store.refs import BlobRefs

logger = logging.getLogger(__name__)

RunStatus = Literal["running", "succeeded", "failed"]

#: How long a succeeded run answers a repeat of its request instead of a new print,
#: for a client that sends no ``request_id``. Long enough for any retry of a request a
#: proxy cut.
REPEAT_WINDOW = timedelta(minutes=10)

#: How long before the window of `PrintRunStore.lan_unnamed` a run may have been made
#: and still have its LAN starts read (#5749): a run of several prints starts each one
#: once the one before it is done, so its starts can come days after it was made. With
#: the 14-day window, a start of a run made more than 28 days ago is not looked for.
LAN_RUN_SPAN = timedelta(days=14)

UNEXPECTED_DETAIL = "ScadBuddy failed unexpectedly while preparing this print; see its logs."

_COLUMNS = (
    "id, output_id, status, created_at, finished_at, result, error,"
    " (status = 'failed' AND enqueue_attempted) AS may_have_queued,"
    " workflow_id, workflow_run_id, printer::text AS printer"
)


def _in_use(table: str) -> str:
    """Whether ``table``'s print run may still read its subject's files
    (`PrintRunStore.running_for`): one still running, or a native run with prints still
    to start (`print_runs_lan_waiting`'s predicate), which it starts from its sliced
    files later (#4541)."""
    return (
        f"({table}.status = 'running' OR ({table}.status = 'succeeded'"
        f" AND {table}.result->'lan_waiting' <> '[]'::jsonb"
        f" AND {table}.result->>'lan_stopped' IS NULL))"
    )


_IN_USE = _in_use("print_runs")

#: A run that waits for its spools (#8683, ``PrintRunResult.lan_awaiting_spools``); a
#: result from before it has no such key, and is not waiting.
_AWAITS_SPOOLS = "COALESCE(result->'lan_awaiting_spools', '[]'::jsonb) <> '[]'::jsonb"
#: A run that waits for an answer about supports (#10167, ``lan_awaiting_supports``).
_AWAITS_SUPPORTS = "COALESCE(result->>'lan_awaiting_supports', 'false') = 'true'"

#: A waiting run's place in the order a person gave its printer's (#11779, ``lan_order``);
#: a run nobody moved comes after every ordered one.
_UNORDERED = "2147483647"
_ORDER = f"COALESCE(lan_order, {_UNORDERED})"

#: The `blob_refs` holder kind of a LAN run's sliced file (#6122); the holder id is the
#: run's id. `hold_run_file` takes it, an ending of the run drops it
#: (`_release_run_files`), and `reap_run_holds` drops what an ending left.
RUN_HOLDER = "print_run"


class PrintRunError(BaseModel):
    """Why a run failed: the problem document the route answered with before #470."""

    #: The problem's ``type``, e.g. ``bambuddy-unavailable`` for a Bambuddy call that
    #: timed out or dropped, as a synchronous answer would have carried it.
    type: str = "about:blank"
    #: The HTTP status that problem carries: 422 for a choice or slot the resolver
    #: refuses, 502 for a slice Bambuddy failed, 504 for one that never finished, and
    #: Bambuddy's own scope-aware 4xx/5xx for a call it refused.
    status: int
    title: str
    #: What to show the user, verbatim.
    detail: str
    #: The problem's extension members, e.g. ``slice_job_id`` for a failed slice.
    extensions: dict[str, Any] = Field(default_factory=dict)


class PrintRun(BaseModel):
    """One ``POST .../run``, as ``GET /print/runs/{id}`` reads it."""

    id: str
    #: What the run prints, as a print subject's key: ``output:<id>`` or
    #: ``library:<file id>`` (#1750).
    subject: str
    #: ``running`` until the print is queued (``succeeded``) or refused (``failed``).
    #: Both are final.
    status: RunStatus
    created_at: datetime
    finished_at: datetime | None = None
    #: What was queued, once ``succeeded``: warnings, queue item ids, the Bambuddy URL.
    result: PrintRunResult | None = None
    #: Why not, once ``failed``.
    error: PrintRunError | None = None
    #: A ``failed`` run that had already tried to queue the print: it may be on
    #: Bambuddy's queue anyway, so check there before printing again. A repeat of the
    #: request answers with this run rather than queueing again, for ``REPEAT_WINDOW``.
    #: ``error.detail`` does not say so itself: clients add that advice from this flag.
    may_have_queued: bool = False
    #: Only on a ``POST .../run`` answered 200: this is an earlier run with the same key,
    #: and the POST started nothing.
    repeated: bool = False
    #: The registry printer the run prints on (#3823), whichever field named it; ``None``
    #: for a run from before the registry, or one whose printer was deleted since.
    printer: str | None = None

    @model_validator(mode="before")
    @classmethod
    def _from_output_id(cls, data: Any) -> Any:
        # A row (its column is still ``output_id``) and a run serialized before #1750
        # (Temporal history, the accept Update) carry the run subject only.
        if isinstance(data, dict) and "subject" not in data and "output_id" in data:
            data = {**data, "subject": PrintSubject.from_run_subject(data["output_id"]).key}
        return data

    @computed_field  # type: ignore[prop-decorator]
    @property
    def output_id(self) -> str:
        """The subject as clients read it before #1750: an output's id, or
        ``library:<file id>``. Kept so they work unchanged; read ``subject``."""
        return PrintSubject.parse(self.subject).run_subject


@dataclass(frozen=True)
class WaitingRow:
    """A run `PrintRunStore.waiting_prints` lists, with the names its row is shown by."""

    run: PrintRun
    #: The output's name or ScadBuddy's own library file's; ``None`` for a file of
    #: Bambuddy's library, or a subject deleted since.
    name: str | None
    #: The output's template; ``None`` for a library file.
    slug: str | None
    printer_name: str | None


LOST_DETAIL = (
    "This print's run ended without recording an outcome, after it had started queueing "
    "it, so ScadBuddy cannot tell whether the print was queued."
)
LOST_UNQUEUED_DETAIL = (
    "This print's run ended without recording an outcome, before it queued anything. "
    "Nothing was queued; print again to retry."
)
#: A run whose execution closed, or is gone, while its row still said ``running``: one
#: terminated or reset in the Temporal UI (review #1061, :func:`reconcile_lost_runs`).
LOST = PrintRunError(status=500, title="Internal Server Error", detail=LOST_DETAIL)
LOST_UNQUEUED = LOST.model_copy(update={"detail": LOST_UNQUEUED_DETAIL})


def run_key(output_id: str, request: PrintRunRequest) -> str:
    """The run subject (``PrintSubject.run_subject``) plus the request as parsed, so key
    order and spacing do not matter.

    ``request_id``, ``print_sequence``, ``rack_position``, ``rack_algorithm``,
    ``filament_profiles``, ``supports`` (#1899), ``prime_tower`` (#3628), ``plate_ids``
    (#3652), ``folder_id`` (#3651), ``printer`` (#3823), ``path`` (#5352), ``part_settings``
    (#5571), ``process_overrides`` (#2998), ``filament_settings`` (#9179),
    ``filament_process_values`` (#9992), ``repair_mesh`` (#10166),
    ``file_settings`` (#11654) and ``choices_for``
    (#10312, which is the subject's own key or the request is refused) are part of it
    when sent; without them the key is what it was before the fields existed.
    ``printer`` counts only without ``printer_id``, which decides when both are sent
    (#4442 I1, M1): the dialog sent it, ignored, before the backend read it, so its keys
    stay as they were across the deploy, and a retry that straddles it joins its run.
    """
    optional = (
        "request_id",
        "print_sequence",
        "rack_position",
        "rack_algorithm",
        "supports",
        "prime_tower",
        "plate_ids",
        "folder_id",
        "printer",
        "path",
        "part_settings",
        "process_overrides",
        "filament_settings",
        "filament_process_values",
        "repair_mesh",
        "file_settings",
        "choices_for",
    )
    exclude = {name for name in optional if getattr(request, name) is None}
    # #2998: what validation dropped never keys a run; the request slices without it.
    exclude.add("dropped_settings")
    if request.printer_id is not None:
        exclude.add("printer")
    # #717: no profiles is the key from before the field existed.
    if not request.filament_profiles:
        exclude.add("filament_profiles")
    # #284: no accepted fixes is the key from before the field existed.
    if not request.accepted_fixes:
        exclude.add("accepted_fixes")
    body = without_bb_ids(request.model_dump(mode="json", exclude=exclude or None))
    canonical = json.dumps(body, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(f"{output_id}\n{canonical}".encode()).hexdigest()


class LanPending(BaseModel):
    """A run subject with LAN starts that no archive names yet (#5724): when the first
    and the last of them started."""

    subject: str
    first: datetime
    last: datetime


class TransactionalEvents(Protocol):
    """Publishes an event inside a caller's transaction (`PgNotifyEventBus`)."""

    def publish_in(self, conn: Connection[Any], event: Event) -> None: ...


class LatestRuns(Protocol):
    """The newest run of a run subject: `PrintRunStore`, or the print worker's
    `crud/print.py` `RemotePrintRunStore` (#5298)."""

    async def latest_for_output(self, output_id: str) -> PrintRun | None: ...


class PrintRuns(LatestRuns, Protocol):
    """What a ``PrintRun``'s activities write: `PrintRunStore` on SQL (the API's own
    worker), `crud/print.py` `RemotePrintRunStore` over the CRUD routes (the print
    worker, #5298)."""

    #: Whether `insert_accepted` prunes past the ``retention`` it is given. False over the
    #: CRUD routes, where the API prunes past its own setting, so no caller reads it.
    uses_retention: bool

    async def insert_accepted(
        self,
        run_id: str,
        *,
        subject: PrintSubject,
        key: str,
        slug: str,
        workflow_id: str,
        workflow_run_id: str,
        retention: timedelta | None,
        printer: str | None = None,
    ) -> PrintRun: ...

    async def start_enqueue(self, run_id: str) -> None: ...

    async def succeed(self, run_id: str, slug: str, result: PrintRunResult) -> PrintRun: ...

    async def update_result(self, run_id: str, slug: str, result: PrintRunResult) -> PrintRun: ...

    async def fail(
        self, run_id: str, slug: str, error: PrintRunError, *, unqueued: bool = False
    ) -> PrintRun: ...


def lan_started_in(
    conn: Connection[DictRow], run_subject: str, subtask_names: list[str]
) -> list[PrintRun]:
    """`PrintRunStore.lan_started` on ``conn``: the API's order reads ask it in their own
    connection (`orders/store.py` `OrderStore.lan_runs`, #8281)."""
    rows = conn.execute(
        f"SELECT {_COLUMNS} FROM print_runs WHERE output_id = %s"
        " AND EXISTS (SELECT 1 FROM"
        " jsonb_array_elements(result->'lan') AS start"
        " WHERE start->>'subtask_name' = ANY(%s))"
        " ORDER BY created_at",
        (run_subject, subtask_names),
    ).fetchall()
    return [PrintRun.model_validate(row) for row in rows]


def _blocks_of(result: Any) -> list[Block]:
    """The blocks a stored result (its ``jsonb``, or ``None``) records."""
    if not isinstance(result, dict):
        return []
    return [Block.model_validate(block) for block in result.get("blocks") or []]


def _keep_ended(value: dict[str, Any], before: list[Block]) -> dict[str, Any]:
    """``value`` (a result's ``jsonb``) with each block that ``before`` records as ended
    kept as ``before`` ended it (#9889): a block never opens again, and its first recorded
    end stands. A clear said through ScadBuddy ends its block at once
    (`PrintRunStore.record_clear_said`), so the sequence's later record of that block, or a
    resend of an older record, changes neither when nor how it ended."""
    ended = {block.block_id: block for block in before if block.ended_at is not None}
    blocks = value.get("blocks")
    if not ended or not isinstance(blocks, list):
        return value
    kept = [
        ended[block["block_id"]].model_dump(mode="json")
        if isinstance(block, dict) and block.get("block_id") in ended
        else block
        for block in blocks
    ]
    return {**value, "blocks": kept}


def block_events(run_id: str, before: list[Block], after: list[Block]) -> list[Event]:
    """What a write of ``after`` over ``before`` announces (#9889): ``print.blocked`` for
    a block new in ``after``, ``print.unblocked`` for one whose ``ended_at`` became set,
    both, in that order, for a block that is new and ended already. The same blocks give
    nothing."""
    was = {block.block_id: block for block in before}
    events: list[Event] = []
    for block in after:
        old = was.get(block.block_id)
        if old is None:
            events.append(PrintBlocked(run_id=run_id, block_id=block.block_id))
        if block.ended_at is not None and (old is None or old.ended_at is None):
            events.append(PrintUnblocked(run_id=run_id, block_id=block.block_id))
    return events


class PrintRunStore:
    """``print_runs`` (migrations ``20260928T1200Z_print_runs``,
    ``*_print_runs_on_temporal``), on the process's pool. Every method runs its queries
    in a worker thread; times are the database's ``now()``.

    Only the ``PrintRun`` workflow's activities write here (spec 2026-10-01 §5.4), and
    every write that changes a row publishes ``print.run`` in the same transaction.
    """

    uses_retention = True

    def __init__(
        self,
        pool: ConnectionPool[Connection[DictRow]],
        *,
        events: TransactionalEvents | None = None,
        repeat_window: timedelta = REPEAT_WINDOW,
        activity: ActivityIndex | None = None,
    ) -> None:
        self._pool = pool
        self.events = events
        self.activity = activity
        self.repeat_window = repeat_window

    async def find(self, key: str, *, has_request_id: bool) -> PrintRun | None:
        """The run a request with ``key`` repeats. With a ``request_id`` that is the key's
        newest run, for as long as ``print_run_retention_seconds`` keeps it: one press is
        one print. Without, one in flight, or one that succeeded or may have queued
        within ``repeat_window`` (#470)."""
        return await asyncio.to_thread(self._find, key, has_request_id)

    async def get(self, run_id: str) -> PrintRun | None:
        return await asyncio.to_thread(self._get, run_id)

    async def block(self, run_id: str, block_id: str) -> Block | None:
        """The block ``block_id`` of run ``run_id`` as its record holds it now (#9889);
        ``None`` for no such run or block."""
        run = await self.get(run_id)
        if run is None or run.result is None:
            return None
        return next((b for b in run.result.blocks if b.block_id == block_id), None)

    async def get_many(self, run_ids: list[str]) -> dict[str, PrintRun]:
        """The runs of ``run_ids`` still kept, by id, in one read (#2718 review)."""
        if not run_ids:
            return {}
        return await asyncio.to_thread(self._get_many, run_ids)

    async def lan_started(self, run_subject: str, subtask_names: list[str]) -> list[PrintRun]:
        """The subject's runs whose result holds a LAN start under one of
        ``subtask_names`` (#5661), whatever their status (#5733), oldest first: a start's
        name names its run, so more than one is a name two runs share."""
        if not subtask_names:
            return []
        return await asyncio.to_thread(self._lan_started, run_subject, subtask_names)

    async def lan_unnamed(
        self, since: datetime, limit: int, *, skip: Sequence[str] = ()
    ) -> list[LanPending]:
        """The run subjects with a LAN start since ``since`` that no archive names yet
        (``lan_print_archives``, #5724), newest start first, at most ``limit``, other than
        ``skip``: what the prints list looks for in Bambuddy's archives
        (`linking.link_lan_starts`). Only the runs made since `LAN_RUN_SPAN` before
        ``since`` are read (#5749), so the other runs' results are never expanded."""
        return await asyncio.to_thread(self._lan_unnamed, since, limit, list(skip))

    async def latest_for_output(self, output_id: str) -> PrintRun | None:
        """The output's newest run, for as long as retention keeps it (#1049): the one
        place a run that failed before it queued anything is recorded."""
        return await asyncio.to_thread(self._latest_for_output, output_id)

    async def lan_waiting(self, printers: list[str]) -> dict[str, PrintRun]:
        """Each of ``printers``' oldest succeeded native run with prints still to start,
        neither all started nor stopped (#4942), by printer, in one read: the Prints page
        card's controls. Oldest, after any a person put first (`order_waiting`, #11779), as
        `queue_place` counts them (#6871): the run told it is
        first in a busy printer's queue is the one whose controls the card shows. A run
        that waits for its spools (#8683, ``lan_awaiting_spools``) comes after every run
        that does not, so it never hides the controls of a run behind it that can print;
        "Needs you" lists the spools it waits for. A run that waits for an answer about
        supports (#10167, ``lan_awaiting_supports``) hides none either (#11924): it comes
        after every run that waits for neither."""
        if not printers:
            return {}
        return await asyncio.to_thread(self._lan_waiting, printers)

    async def queue_place(self, printer: str, run_id: str) -> int:
        """Where ``run_id`` stands on ``printer`` (#6871): 1 plus the printer's succeeded
        native runs with prints still to start, neither all started nor stopped, that come
        before it: those a person ordered (`order_waiting`, #11779), then the older. A run
        that waits for its spools counts too (#8683): it may go back to the busy queue once
        they are loaded. The place is read each time it is shown
        (`printers.progress.live_place`, #8908), because a run that starts, stops or is
        moved changes it."""
        return await asyncio.to_thread(self._queue_place, printer, run_id)

    async def order_waiting(self, printer: str, run_ids: list[str]) -> None:
        """Put ``printer``'s waiting native runs in the order of ``run_ids`` (#11779), and
        announce each run it moved. Its waiting runs not named follow in the order they
        had: those ordered before, then by age. An id that names no waiting run of ``printer``
        is passed over: it started or was stopped meanwhile."""
        await asyncio.to_thread(self._order_waiting, printer, run_ids)

    async def moved_ahead(self, printer: str, run_id: str) -> bool:
        """Whether a person put another waiting run of ``printer`` before ``run_id``
        (#11779, `order_waiting`), and that run waits for no spool and no answer about
        supports. A run that starts its next print with no one asked gives way to it
        (``lan_wait``). Age alone never makes one ahead."""
        return await asyncio.to_thread(self._moved_ahead, printer, run_id)

    async def record_lan_stopped(self, run_id: str, stopped: LanStopped) -> PrintRun | None:
        """Record ``stopped`` on a succeeded native run whose prints still to start no
        sequence will start (its ``PrintLanSequence`` closed without recording its end,
        #4942 review), and announce it as the sequence would have. Every open block of a
        succeeded run ends ``stopped`` (#9889), with prints still to start or not. A run
        with neither prints to start nor an open block, or one that records a stop already
        and has no open block, is left as it is. ``None`` for no such run."""
        return await asyncio.to_thread(self._record_lan_stopped, run_id, stopped)

    async def record_clear_said(self, run_id: str, starts: int) -> PrintRun | None:
        """Record that the plate of a native run waiting for a clear was said clear after
        its ``starts``-th print (#9155, ``lan_clear_said``), and announce it: every read
        then says the next print starts, before the sequence's next record. The same write
        ends the run's open ``plate_clear`` block ``answered`` (#9889), so
        ``print.unblocked`` goes out with it. A run that no
        longer waits for that clear (it started more, stopped, or no longer waits) is left
        as it is. ``None`` for no such run."""
        return await asyncio.to_thread(self._record_clear_said, run_id, starts)

    async def record_supports_said(self, run_id: str) -> PrintRun | None:
        """Record that someone said a native run may print without the supports its slicer
        warned of (#10167), and announce it: every read then shows no wait, before the
        sequence's next record. The same write ends the run's open ``supports`` block
        ``answered``, so ``print.unblocked`` goes out with it. A run that no longer waits
        for that answer (it started, stopped, or no longer waits) is left as it is.
        ``None`` for no such run."""
        return await asyncio.to_thread(self._record_supports_said, run_id)

    async def running_for(self, output_id: str) -> list[PrintRun]:
        """The output's runs that may still read a slice of it, newest first (#4312
        re-review I-a): those still ``running``, and a succeeded native run with prints
        still to start, which it starts from its sliced files later (#4541, #4337)."""
        return (await self.running_for_outputs([output_id]))[output_id]

    async def running_for_outputs(self, output_ids: Iterable[str]) -> dict[str, list[PrintRun]]:
        """:meth:`running_for` for several outputs in one query, not one per output; every
        id is a key (#5403)."""
        return await asyncio.to_thread(self._running_for, list(dict.fromkeys(output_ids)))

    async def lan_waiting_runs(self) -> list[tuple[str, str | None]]:
        """Every succeeded native run with prints still to start, neither all started nor
        stopped, whatever its printer, as its id and its ``PrintRun`` workflow's id: the
        runs whose sequence may have closed without saying so (#4337)."""
        return await asyncio.to_thread(self._lan_waiting_runs)

    async def waiting_prints(self) -> list[WaitingRow]:
        """Every succeeded native run with prints still to start, neither all started nor
        stopped, on whichever printer (#11777): what History lists as waiting. By printer,
        each printer's in the order `queue_place` counts them."""
        return await asyncio.to_thread(self._waiting_prints)

    async def subjects_in_use(self) -> set[str]:
        """Every run subject (``PrintRun.output_id``) one of whose runs `running_for`
        names: what the per-print copies' sweep leaves alone (#4337)."""
        return await asyncio.to_thread(self._subjects_in_use)

    async def failed_before_queueing(self, output_ids: list[str]) -> set[str]:
        """Which of ``output_ids`` have a newest run that failed before it queued
        anything (#1831), in one query: what ``/progress`` reports as the failure."""
        return await asyncio.to_thread(self._failed_before_queueing, output_ids)

    async def insert_accepted(
        self,
        run_id: str,
        *,
        subject: PrintSubject,
        key: str,
        slug: str,
        workflow_id: str,
        workflow_run_id: str,
        retention: timedelta | None,
        printer: str | None = None,
    ) -> PrintRun:
        """Record an accepted run of ``subject``; the execution's row if it has one
        already (a retried activity, §4.2 step 3), announced only when inserted. Prunes
        runs that finished more than ``retention`` ago; ``None`` keeps every one."""
        return await asyncio.to_thread(
            self._insert,
            run_id,
            subject.run_subject,
            key,
            slug,
            workflow_id,
            workflow_run_id,
            retention,
            printer,
        )

    async def start_enqueue(self, run_id: str) -> None:
        """Record that the run is about to queue: from here a failure may have queued."""
        await asyncio.to_thread(self._start_enqueue, run_id)

    async def succeed(self, run_id: str, slug: str, result: PrintRunResult) -> PrintRun:
        return await asyncio.to_thread(
            self._finish, run_id, slug, "succeeded", "result", result.model_dump(mode="json")
        )

    async def update_result(self, run_id: str, slug: str, result: PrintRunResult) -> PrintRun:
        """Rewrite a succeeded run's result: a LAN run's later starts, each made once the
        printer has finished the one before (#4541). Only a ``succeeded`` run changes, and
        only when ``result`` differs from its own: the same result sent again is answered
        unannounced. A block the row records as ended keeps its recorded end (`_keep_ended`,
        #9889)."""
        return await asyncio.to_thread(
            self._update_result, run_id, slug, result.model_dump(mode="json")
        )

    async def fail(
        self, run_id: str, slug: str, error: PrintRunError, *, unqueued: bool = False
    ) -> PrintRun:
        """End the run failed; ``unqueued``, it stopped before any ``POST /queue/``
        although it had called :meth:`start_enqueue`, so it may not have queued."""
        return await asyncio.to_thread(
            self._finish,
            run_id,
            slug,
            "failed",
            "error",
            error.model_dump(mode="json"),
            unqueued,
        )

    async def fail_lost(self, run_id: str) -> PrintRun:
        """End a run its execution will never end: ``LOST`` once it had tried to queue,
        ``LOST_UNQUEUED`` before. A run that has ended is left as it is."""
        return await asyncio.to_thread(self._fail_lost, run_id)

    async def transferable(self, key: str) -> bool:
        """Whether ``key`` is a sliced file of a run in use (#6122): a print-run hold of
        such a run names it, or a completed `native_slices` row of its subject does while
        the run's result marks it a LAN run (``path`` ``native``) with prints still to
        start (#6586). The row is the fallback of a LAN run from before the hold; a
        Bambuddy-queue run, which reads no transfer URL, grants no row. What the print
        worker's read URL asks (`api/crud_print.py` `transfer_url`)."""
        return await asyncio.to_thread(self._transferable, key)

    async def running_executions(self, older_than: timedelta) -> list[tuple[str, str, str]]:
        """``(run id, workflow id, workflow run id)`` of each run still ``running`` that
        was accepted more than ``older_than`` ago."""
        return await asyncio.to_thread(self._running_executions, older_than)

    # The blocking bodies, run in a worker thread by the coroutines above.

    def _announce(
        self,
        conn: Connection[DictRow],
        run: PrintRun,
        slug: str,
        row: DictRow,
        before: list[Block],
    ) -> None:
        """Publish ``print.run`` (and upsert the activity row) for ``run``, after the
        events of its blocks against ``before``, the blocks the row held before this
        write (`block_events`; ``[]`` for a row with no result)."""
        if self.events is not None:
            after = run.result.blocks if run.result is not None else []
            for event in block_events(run.id, before, after):
                self.events.publish_in(conn, event)
        if self.activity is not None:
            self.activity.upsert_in(
                conn, lambda: row_of(run, slug, row["workflow_id"], row["workflow_run_id"])
            )
        if self.events is not None:
            self.events.publish_in(
                conn, PrintRunEvent(output_id=run.output_id, slug=slug, run_id=run.id)
            )

    @staticmethod
    def _locked_blocks(conn: Connection[DictRow], run_id: str) -> list[Block]:
        """The blocks run ``run_id`` holds before a write, read under the row's lock so the
        write's block events compare with what it replaces."""
        old = conn.execute(
            "SELECT result FROM print_runs WHERE id = %s FOR UPDATE", (run_id,)
        ).fetchone()
        return _blocks_of(old["result"]) if old is not None else []

    def _find(self, key: str, has_request_id: bool) -> PrintRun | None:
        if has_request_id:
            query = (
                f"SELECT {_COLUMNS} FROM print_runs WHERE idempotency_key = %s"
                " ORDER BY created_at DESC LIMIT 1"
            )
            args: tuple[Any, ...] = (key,)
        else:
            query = (
                f"SELECT {_COLUMNS} FROM print_runs WHERE idempotency_key = %s"
                " AND (status = 'running'"
                "  OR ((status = 'succeeded' OR (status = 'failed' AND enqueue_attempted))"
                "      AND finished_at >= now() - %s))"
                " ORDER BY created_at DESC LIMIT 1"
            )
            args = (key, self.repeat_window)
        with self._pool.connection() as conn:
            row = conn.execute(query, args).fetchone()
        return PrintRun.model_validate(row) if row else None

    def _lan_started(self, run_subject: str, subtask_names: list[str]) -> list[PrintRun]:
        with self._pool.connection() as conn:
            return lan_started_in(conn, run_subject, subtask_names)

    def _lan_unnamed(self, since: datetime, limit: int, skip: list[str]) -> list[LanPending]:
        with self._pool.connection() as conn:
            rows = conn.execute(
                "SELECT r.output_id AS subject, min(s.at) AS first, max(s.at) AS last"
                " FROM print_runs r CROSS JOIN LATERAL (SELECT e->>'subtask_name' AS name,"
                "  (e->>'started_at')::timestamptz AS at"
                # A result with no start list (a queued run's, or none yet) gives no rows.
                "  FROM jsonb_array_elements(CASE WHEN jsonb_typeof(r.result->'lan') = 'array'"
                "   THEN r.result->'lan' END) AS e) AS s"
                # On the run's own columns, so only these runs' results are expanded.
                " WHERE r.created_at >= %(made)s AND r.output_id <> ALL(%(skip)s)"
                " AND s.at >= %(since)s"
                " AND NOT EXISTS (SELECT 1 FROM lan_print_archives a"
                "  WHERE a.run_id = r.id AND a.subtask_name = s.name)"
                " GROUP BY r.output_id ORDER BY max(s.at) DESC LIMIT %(limit)s",
                {"made": since - LAN_RUN_SPAN, "skip": skip, "since": since, "limit": limit},
            ).fetchall()
        return [LanPending.model_validate(dict(row)) for row in rows]

    def _latest_for_output(self, output_id: str) -> PrintRun | None:
        with self._pool.connection() as conn:
            row = conn.execute(
                f"SELECT {_COLUMNS} FROM print_runs WHERE output_id = %s"
                " ORDER BY created_at DESC LIMIT 1",
                (output_id,),
            ).fetchone()
        return PrintRun.model_validate(row) if row else None

    def _lan_waiting(self, printers: list[str]) -> dict[str, PrintRun]:
        # The predicate is `print_runs_lan_waiting`'s, so the read is that index's. The
        # order is `_queue_place`'s, but a run waiting for its spools comes after the rest
        # (#8683), and one waiting for an answer about supports just before those (#11924).
        with self._pool.connection() as conn:
            rows = conn.execute(
                f"SELECT DISTINCT ON (printer) {_COLUMNS} FROM print_runs"
                " WHERE printer = ANY(%s::uuid[]) AND status = 'succeeded'"
                " AND result->'lan_waiting' <> '[]'::jsonb"
                " AND result->>'lan_stopped' IS NULL"
                f" ORDER BY printer, {_AWAITS_SPOOLS}, {_AWAITS_SUPPORTS},"
                " lan_order NULLS LAST, created_at, id",
                (printers,),
            ).fetchall()
        runs = [PrintRun.model_validate(row) for row in rows]
        return {run.printer: run for run in runs if run.printer is not None}

    def _queue_place(self, printer: str, run_id: str) -> int:
        # The predicate is `_lan_waiting`'s; a run with no row counts all of them.
        with self._pool.connection() as conn:
            row = conn.execute(
                "SELECT count(*) AS ahead FROM print_runs"
                " WHERE printer = %(printer)s::uuid AND status = 'succeeded'"
                " AND result->'lan_waiting' <> '[]'::jsonb"
                " AND result->>'lan_stopped' IS NULL AND id <> %(run)s"
                f" AND ({_ORDER}, created_at) < ("
                f"  COALESCE((SELECT {_ORDER} FROM print_runs WHERE id = %(run)s), {_UNORDERED}),"
                "  COALESCE((SELECT created_at FROM print_runs WHERE id = %(run)s), 'infinity'))",
                {"printer": printer, "run": run_id},
            ).fetchone()
        ahead: int = row["ahead"] if row is not None else 0
        return ahead + 1

    def _order_waiting(self, printer: str, run_ids: list[str]) -> None:
        with self._pool.connection() as conn, conn.transaction():
            # The predicate is `_lan_waiting`'s. Locked in one order, so two orders sent at
            # once wait for each other and never deadlock.
            rows = conn.execute(
                "SELECT id, output_id, slug, lan_order FROM print_runs"
                " WHERE printer = %s::uuid AND status = 'succeeded'"
                " AND result->'lan_waiting' <> '[]'::jsonb"
                " AND result->>'lan_stopped' IS NULL ORDER BY id FOR UPDATE",
                (printer,),
            ).fetchall()
            waiting = {row["id"] for row in rows}
            named = [run_id for run_id in dict.fromkeys(run_ids) if run_id in waiting]
            ordered = sorted(
                (row for row in rows if row["lan_order"] is not None and row["id"] not in named),
                key=lambda row: row["lan_order"],
            )
            places = {
                run_id: place
                for place, run_id in enumerate([*named, *(row["id"] for row in ordered)], start=1)
            }
            for row in rows:
                place = places.get(row["id"])
                if place == row["lan_order"]:
                    continue
                conn.execute(
                    "UPDATE print_runs SET lan_order = %s WHERE id = %s", (place, row["id"])
                )
                if self.events is not None:
                    self.events.publish_in(
                        conn,
                        PrintRunEvent(
                            output_id=row["output_id"], slug=row["slug"] or "", run_id=row["id"]
                        ),
                    )

    def _moved_ahead(self, printer: str, run_id: str) -> bool:
        with self._pool.connection() as conn:
            row = conn.execute(
                "SELECT EXISTS (SELECT 1 FROM print_runs"
                " WHERE printer = %(printer)s::uuid AND status = 'succeeded'"
                " AND result->'lan_waiting' <> '[]'::jsonb"
                " AND result->>'lan_stopped' IS NULL AND id <> %(run)s"
                f" AND NOT ({_AWAITS_SPOOLS})"
                f" AND NOT ({_AWAITS_SUPPORTS})"
                " AND lan_order <"
                f"  COALESCE((SELECT {_ORDER} FROM print_runs WHERE id = %(run)s), {_UNORDERED})"
                ") AS ahead",
                {"printer": printer, "run": run_id},
            ).fetchone()
        return row is not None and bool(row["ahead"])

    def _record_lan_stopped(self, run_id: str, stopped: LanStopped) -> PrintRun | None:
        with self._pool.connection() as conn, conn.transaction():
            row = conn.execute(
                f"SELECT {_COLUMNS}, slug FROM print_runs WHERE id = %s FOR UPDATE", (run_id,)
            ).fetchone()
            if row is None:
                return None
            slug = row.pop("slug") or ""
            run = PrintRun.model_validate(row)
            result = run.result
            if run.status != "succeeded" or result is None:
                return run
            stops = bool(result.lan_waiting) and result.lan_stopped is None
            if not stops and result.open_block() is None:
                return run
            now = conn.execute("SELECT now() AS now").fetchone()
            assert now is not None
            # #9889: no sequence will end the wait, so the stop ends every open block,
            # with prints still to start or not.
            blocks = [
                b.model_copy(update={"ended_at": now["now"], "how": "stopped"})
                if b.ended_at is None
                else b
                for b in result.blocks
            ]
            update: dict[str, Any] = {"blocks": blocks}
            if stops:
                update |= {
                    "lan_stopped": stopped,
                    "lan_awaiting_clear": False,
                    "lan_awaiting_spools": [],
                    "lan_awaiting_supports": False,
                }
            value = result.model_copy(update=update)
            updated = conn.execute(
                f"UPDATE print_runs SET result = %s WHERE id = %s RETURNING {_COLUMNS}",
                (Jsonb(value.model_dump(mode="json")), run_id),
            ).fetchone()
            assert updated is not None  # the row is locked
            if stops:
                _release_run_files(conn, run_id)
            run = PrintRun.model_validate(updated)
            self._announce(conn, run, slug, updated, result.blocks)
            return run

    def _record_clear_said(self, run_id: str, starts: int) -> PrintRun | None:
        with self._pool.connection() as conn, conn.transaction():
            row = conn.execute(
                f"SELECT {_COLUMNS}, slug FROM print_runs WHERE id = %s FOR UPDATE", (run_id,)
            ).fetchone()
            if row is None:
                return None
            slug = row.pop("slug") or ""
            run = PrintRun.model_validate(row)
            result = run.result
            if (
                run.status != "succeeded"
                or result is None
                or not result.lan_awaiting_clear
                or result.lan_stopped is not None
                or len(result.lan) != starts
            ):
                return run
            update: dict[str, Any] = {"lan_awaiting_clear": False, "lan_clear_said": True}
            held = result.open_block()
            if held is not None and held.reason == "plate_clear":
                # #9889: the clear ends its wait in this write, so `print.unblocked` goes
                # out and the wait's tasks close before the sequence's next record.
                now = conn.execute("SELECT now() AS now").fetchone()
                assert now is not None
                ended = held.model_copy(update={"ended_at": now["now"], "how": "answered"})
                update["blocks"] = [ended if b is held else b for b in result.blocks]
            value = result.model_copy(update=update)
            updated = conn.execute(
                f"UPDATE print_runs SET result = %s WHERE id = %s RETURNING {_COLUMNS}",
                (Jsonb(value.model_dump(mode="json")), run_id),
            ).fetchone()
            assert updated is not None  # the row is locked
            run = PrintRun.model_validate(updated)
            self._announce(conn, run, slug, updated, result.blocks)
            return run

    def _record_supports_said(self, run_id: str) -> PrintRun | None:
        with self._pool.connection() as conn, conn.transaction():
            row = conn.execute(
                f"SELECT {_COLUMNS}, slug FROM print_runs WHERE id = %s FOR UPDATE", (run_id,)
            ).fetchone()
            if row is None:
                return None
            slug = row.pop("slug") or ""
            run = PrintRun.model_validate(row)
            result = run.result
            if (
                run.status != "succeeded"
                or result is None
                or not result.lan_awaiting_supports
                or result.lan_stopped is not None
                or result.lan
            ):
                return run
            update: dict[str, Any] = {"lan_awaiting_supports": False}
            held = result.open_block()
            if held is not None and held.reason == "supports":
                now = conn.execute("SELECT now() AS now").fetchone()
                assert now is not None
                ended = held.model_copy(update={"ended_at": now["now"], "how": "answered"})
                update["blocks"] = [ended if b is held else b for b in result.blocks]
            value = result.model_copy(update=update)
            updated = conn.execute(
                f"UPDATE print_runs SET result = %s WHERE id = %s RETURNING {_COLUMNS}",
                (Jsonb(value.model_dump(mode="json")), run_id),
            ).fetchone()
            assert updated is not None  # the row is locked
            run = PrintRun.model_validate(updated)
            self._announce(conn, run, slug, updated, result.blocks)
            return run

    def _running_for(self, output_ids: list[str]) -> dict[str, list[PrintRun]]:
        found: dict[str, list[PrintRun]] = {output_id: [] for output_id in output_ids}
        if not output_ids:
            return found
        with self._pool.connection() as conn:
            rows = conn.execute(
                f"SELECT {_COLUMNS} FROM print_runs WHERE output_id = ANY(%s) AND {_IN_USE}"
                " ORDER BY created_at DESC".encode(),
                (output_ids,),
            ).fetchall()
        for row in rows:
            found[row["output_id"]].append(PrintRun.model_validate(row))
        return found

    def _lan_waiting_runs(self) -> list[tuple[str, str | None]]:
        with self._pool.connection() as conn:
            rows = conn.execute(
                "SELECT id, workflow_id FROM print_runs WHERE status = 'succeeded'"
                " AND result->'lan_waiting' <> '[]'::jsonb"
                " AND result->>'lan_stopped' IS NULL ORDER BY created_at"
            ).fetchall()
        return [(row["id"], row["workflow_id"]) for row in rows]

    def _waiting_prints(self) -> list[WaitingRow]:
        # The run predicate is `print_runs_lan_waiting`'s, as `_lan_waiting`'s is.
        with self._pool.connection() as conn:
            rows = conn.execute(
                f"WITH waiting AS (SELECT {_COLUMNS}, lan_order FROM print_runs"
                " WHERE status = 'succeeded' AND result->'lan_waiting' <> '[]'::jsonb"
                " AND result->>'lan_stopped' IS NULL)"
                " SELECT w.*, p.name AS printer_name, o.slug AS output_slug,"
                " COALESCE(o.meta->>'name', f.name) AS print_name"
                " FROM waiting w"
                " LEFT JOIN printers p ON p.id::text = w.printer"
                " LEFT JOIN outputs o ON o.output_id = w.output_id"
                " LEFT JOIN library_files f ON 'library:' || f.id = w.output_id"
                " ORDER BY p.name NULLS LAST, w.printer,"
                " w.lan_order NULLS LAST, w.created_at, w.id"
            ).fetchall()
        for row in rows:
            del row["lan_order"]
        return [
            WaitingRow(
                printer_name=row.pop("printer_name"),
                slug=row.pop("output_slug"),
                name=row.pop("print_name"),
                run=PrintRun.model_validate(row),
            )
            for row in rows
        ]

    def _subjects_in_use(self) -> set[str]:
        with self._pool.connection() as conn:
            rows = conn.execute(
                f"SELECT DISTINCT output_id FROM print_runs WHERE {_IN_USE}".encode()
            ).fetchall()
        return {row["output_id"] for row in rows}

    def _failed_before_queueing(self, output_ids: list[str]) -> set[str]:
        if not output_ids:
            return set()
        with self._pool.connection() as conn:
            rows = conn.execute(
                "SELECT output_id FROM ("
                " SELECT DISTINCT ON (output_id) output_id, status, enqueue_attempted"
                " FROM print_runs WHERE output_id = ANY(%s)"
                " ORDER BY output_id, created_at DESC"
                ") latest WHERE status = 'failed' AND NOT enqueue_attempted",
                (output_ids,),
            ).fetchall()
        return {row["output_id"] for row in rows}

    def _get(self, run_id: str) -> PrintRun | None:
        with self._pool.connection() as conn:
            row = conn.execute(
                f"SELECT {_COLUMNS} FROM print_runs WHERE id = %s", (run_id,)
            ).fetchone()
        return PrintRun.model_validate(row) if row else None

    def _get_many(self, run_ids: list[str]) -> dict[str, PrintRun]:
        with self._pool.connection() as conn:
            rows = conn.execute(
                f"SELECT {_COLUMNS} FROM print_runs WHERE id = ANY(%s)", (run_ids,)
            ).fetchall()
        runs = [PrintRun.model_validate(row) for row in rows]
        return {run.id: run for run in runs}

    def _insert(
        self,
        run_id: str,
        subject: str,
        key: str,
        slug: str,
        workflow_id: str,
        workflow_run_id: str,
        retention: timedelta | None,
        printer: str | None = None,
    ) -> PrintRun:
        with self._pool.connection() as conn, conn.transaction():
            if retention is not None:
                conn.execute("DELETE FROM print_runs WHERE finished_at < now() - %s", (retention,))
            row = conn.execute(
                "INSERT INTO print_runs"
                " (id, output_id, idempotency_key, status, workflow_id, workflow_run_id, slug,"
                "  printer)"
                " VALUES (%s, %s, %s, 'running', %s, %s, %s,"
                # A row deleted since the check leaves the run unnamed, not refused.
                "  (SELECT id FROM printers WHERE id = %s::uuid))"
                " ON CONFLICT (workflow_id, workflow_run_id) DO NOTHING"
                f" RETURNING {_COLUMNS}",
                (run_id, subject, key, workflow_id, workflow_run_id, slug, printer),
            ).fetchone()
            if row is not None:
                run = PrintRun.model_validate(row)
                self._announce(conn, run, slug, row, [])
                return run
            existing = conn.execute(
                f"SELECT {_COLUMNS} FROM print_runs"
                " WHERE workflow_id = %s AND workflow_run_id = %s",
                (workflow_id, workflow_run_id),
            ).fetchone()
        assert existing is not None  # the conflict was on this pair
        return PrintRun.model_validate(existing)

    def _fail_lost(self, run_id: str) -> PrintRun:
        return self._end_running(
            run_id,
            "error = CASE WHEN enqueue_attempted THEN %s ELSE %s END",
            (Jsonb(LOST.model_dump(mode="json")), Jsonb(LOST_UNQUEUED.model_dump(mode="json"))),
        )

    def _end_running(
        self,
        run_id: str,
        assignments: LiteralString,
        params: tuple[Jsonb, ...],
    ) -> PrintRun:
        """Fail a ``running`` run with ``assignments`` and announce it; any other is
        answered as it is."""
        with self._pool.connection() as conn, conn.transaction():
            before = self._locked_blocks(conn, run_id)
            row = conn.execute(
                f"UPDATE print_runs SET status = 'failed', finished_at = now(), {assignments}"
                " WHERE id = %s AND status = 'running'"
                f" RETURNING {_COLUMNS}, slug",
                (*params, run_id),
            ).fetchone()
            _release_run_files(conn, run_id)
            if row is not None:
                run = PrintRun.model_validate(row)
                self._announce(conn, run, row["slug"] or "", row, before)
                return run
            current = conn.execute(
                f"SELECT {_COLUMNS} FROM print_runs WHERE id = %s", (run_id,)
            ).fetchone()
        if current is None:
            raise LookupError(f"there is no print run {run_id}")
        return PrintRun.model_validate(current)

    def _running_executions(self, older_than: timedelta) -> list[tuple[str, str, str]]:
        with self._pool.connection() as conn:
            rows = conn.execute(
                "SELECT id, workflow_id, workflow_run_id FROM print_runs"
                " WHERE status = 'running' AND workflow_id IS NOT NULL"
                " AND created_at <= now() - %s ORDER BY created_at",
                (older_than,),
            ).fetchall()
        return [(row["id"], row["workflow_id"], row["workflow_run_id"]) for row in rows]

    def _update_result(self, run_id: str, slug: str, value: dict[str, Any]) -> PrintRun:
        # A resend of the same result (a retried activity, its CRUD call sent again,
        # #5298) changes nothing and announces nothing.
        with self._pool.connection() as conn, conn.transaction():
            before = self._locked_blocks(conn, run_id)
            value = _keep_ended(value, before)
            row = conn.execute(
                "UPDATE print_runs SET result = %s WHERE id = %s AND status = 'succeeded'"
                f" AND result IS DISTINCT FROM %s::jsonb RETURNING {_COLUMNS}",
                (Jsonb(value), run_id, Jsonb(value)),
            ).fetchone()
            _release_run_files(conn, run_id)
            if row is not None:
                run = PrintRun.model_validate(row)
                self._announce(conn, run, slug, row, before)
                return run
            current = conn.execute(
                f"SELECT {_COLUMNS} FROM print_runs WHERE id = %s", (run_id,)
            ).fetchone()
        if current is None:
            raise LookupError(f"there is no print run {run_id}")
        return PrintRun.model_validate(current)

    def _transferable(self, key: str) -> bool:
        in_use = _in_use("p")
        with self._pool.connection() as conn:
            row = conn.execute(
                "SELECT EXISTS (SELECT 1 FROM blob_refs r JOIN print_runs p"
                " ON p.id = r.holder_id WHERE r.key = %(key)s AND r.holder_kind = %(holder)s"
                f" AND {in_use})"
                " OR EXISTS (SELECT 1 FROM native_slices s JOIN print_runs p"
                " ON p.output_id = s.subject WHERE s.sliced_blob_key = %(key)s"
                f" AND s.status = 'completed' AND {in_use}"
                # A running run has no result yet, so this keeps every running run out:
                # a LAN run that runs holds its file instead. For a succeeded run it is
                # defence in depth (#6588): no Bambuddy-queue run writes `lan_waiting`.
                " AND p.result->>'path' = 'native') AS ok".encode(),
                {"key": key, "holder": RUN_HOLDER},
            ).fetchone()
        return bool(row and row["ok"])

    def _start_enqueue(self, run_id: str) -> None:
        with self._pool.connection() as conn:
            conn.execute(
                "UPDATE print_runs SET enqueue_attempted = true"
                " WHERE id = %s AND status = 'running'",
                (run_id,),
            )

    def _finish(
        self,
        run_id: str,
        slug: str,
        state: RunStatus,
        column: str,
        value: dict[str, Any],
        unqueued: bool = False,
    ) -> PrintRun:
        # Only a run still `running`: a retried end finds it ended and changes nothing.
        with self._pool.connection() as conn, conn.transaction():
            before = self._locked_blocks(conn, run_id)
            row = conn.execute(
                f"UPDATE print_runs SET status = %s, {column} = %s, finished_at = now(),"
                " enqueue_attempted = enqueue_attempted AND NOT %s"
                f" WHERE id = %s AND status = 'running' RETURNING {_COLUMNS}",
                (state, Jsonb(value), unqueued, run_id),
            ).fetchone()
            _release_run_files(conn, run_id)
            if row is not None:
                run = PrintRun.model_validate(row)
                self._announce(conn, run, slug, row, before)
                return run
            current = conn.execute(
                f"SELECT {_COLUMNS} FROM print_runs WHERE id = %s", (run_id,)
            ).fetchone()
        if current is None:
            raise LookupError(f"there is no print run {run_id}")
        return PrintRun.model_validate(current)


def hold_run_file(pool: ConnectionPool[Connection[DictRow]], run_id: str, key: str) -> bool:
    """Hold ``key``, a LAN run's sliced file, under (`RUN_HOLDER`, ``run_id``) while the
    run is in use (#6122): the print worker's read URL of it then follows the run, not
    the slice's row, which the slice sweep deletes 6 h after it finished. A hold taken
    again gets a fresh ``created_at``. The run's row is share-locked, so an ending that
    commits first leaves no hold, and one that commits after drops it. Whether it holds
    (False: no such run, or it ended). ``pool`` is autocommit."""
    with pool.connection() as conn:
        cursor = conn.execute(
            "INSERT INTO blob_refs (key, holder_kind, holder_id)"
            f" SELECT %s, %s, p.id FROM print_runs p WHERE p.id = %s AND {_in_use('p')}"
            " FOR SHARE"
            " ON CONFLICT (key, holder_kind, holder_id) DO UPDATE SET created_at = now()".encode(),
            (key, RUN_HOLDER, run_id),
        )
        return cursor.rowcount > 0


def _release_run_files(conn: Connection[DictRow], run_id: str) -> None:
    """Drop the run's holds on its sliced files once it is no longer in use, in the
    caller's transaction after it wrote the run's end: a success with no print left to
    start, a failure, or a stop (#6122)."""
    conn.execute(
        "DELETE FROM blob_refs WHERE holder_kind = %s AND holder_id = %s AND NOT EXISTS"
        f" (SELECT 1 FROM print_runs p WHERE p.id = %s AND {_in_use('p')})".encode(),
        (RUN_HOLDER, run_id, run_id),
    )


def reap_run_holds(refs: BlobRefs) -> int:
    """Drop every print-run hold whose run is no longer in use, or gone (#6122): one an
    ending left (a slice attempt that outlived its run's end), and the holds of the runs
    the retention prune deleted. How many went."""
    with refs.pool.connection() as conn:
        cursor = conn.execute(
            "DELETE FROM blob_refs r WHERE r.holder_kind = %s AND NOT EXISTS"
            f" (SELECT 1 FROM print_runs p WHERE p.id = r.holder_id AND {_in_use('p')})".encode(),
            (RUN_HOLDER,),
        )
        return cursor.rowcount


#: The newest run of a run subject (`PrintRunStore.latest_for_output`, or one read already).
LatestRun = Callable[[str], Awaitable["PrintRun | None"]]


def given_run(run: PrintRun | None) -> LatestRun:
    """A `LatestRun` that answers ``run``, read already: a progress route reads the
    subject's newest run once, for its failure and its LAN print alike."""

    async def latest(run_subject: str) -> PrintRun | None:
        return run

    return latest


class RecentRuns:
    """`PrintRunStore.latest_for_output`, kept per subject for ``ttl`` seconds: a follow's
    tick asks for the newest failure and the LAN print (plan 2026-10-16 Task 9) of one
    subject within it, and they share one query. A subject's ``print.run`` event drops
    its kept run (`heard`, an `EventBus` listener), so a tick just after a retry reads
    the new run rather than the one before it (#4541).

    Only a process that hears the events keeps runs: the API. The print worker does not
    LISTEN (#5298, plan D7), so it builds none and reads the newest run through its CRUD
    route on each use."""

    def __init__(
        self,
        runs: PrintRunStore,
        *,
        ttl: float = 2.0,
        clock: Callable[[], float] = time.monotonic,
        capacity: int = 256,
    ) -> None:
        self.runs = runs
        self.ttl = ttl
        self.clock = clock
        self.capacity = capacity
        self._kept: dict[str, tuple[float, PrintRun | None]] = {}
        # `heard` runs on the publishing thread, `latest` on the loop.
        self._lock = threading.Lock()
        #: How many ``print.run`` events were heard, of any subject: a read that spans
        #: one may answer the run before it, so it is not kept. One counter, not one per
        #: subject, so nothing has to be evicted to bound it, and no eviction can make a
        #: read that spanned an event look as if it had not (#4566 review). Another
        #: subject's event costs a read only its keep, and only when it lands inside the
        #: read's query (3.2 ms median, measured for #4596 over 10,000 rows): with two
        #: events per run (its insert and its end), even 50 runs started in one second
        #: drop about 27% of that second's keeps, each one indexed query on the next read.
        self._heard = 0

    async def latest(self, run_subject: str) -> PrintRun | None:
        now = self.clock()
        with self._lock:
            kept = self._kept.get(run_subject)
            if kept is not None and now - kept[0] < self.ttl:
                return kept[1]
            heard = self._heard
        run = await self.runs.latest_for_output(run_subject)
        with self._lock:
            if self._heard != heard:
                return run
            if len(self._kept) >= self.capacity:
                self._kept = {k: v for k, v in self._kept.items() if now - v[0] < self.ttl}
            self._kept[run_subject] = (now, run)
        return run

    def heard(self, event: Event) -> None:
        """Drop the kept run of a ``print.run`` event's subject."""
        if not isinstance(event, PrintRunEvent):
            return
        with self._lock:
            self._kept.pop(event.output_id, None)
            self._heard += 1


async def read_latest(latest: LatestRun, run_subject: str) -> PrintRun | None:
    """The subject's newest run, or ``None`` with a database that does not answer: the
    API's, or (the print worker's, #5298) the API that reads it."""
    try:
        return await latest(run_subject)
    except DATABASE_ERRORS:
        pass
    except CrudUnavailableError:
        pass
    logger.warning("print runs unreadable; progress read without them")
    return None


def failure_of(latest: PrintRun | None) -> str | None:
    """Why ``latest`` failed, when it failed before it queued anything (#1049); else
    ``None``."""
    if latest is None or latest.status != "failed" or latest.may_have_queued:
        return None
    return latest.error.detail if latest.error is not None else None


async def newest_failure(
    runs: LatestRuns, run_subject: str, *, latest: LatestRun | None = None
) -> str | None:
    """Why the newest run of ``run_subject`` (an output's id, or ``library:<file id>``,
    #1751) failed, when it failed before it queued anything (#1049); else ``None``. A
    run that may have queued recorded what it queued, so its print's own progress says
    more. With a database that does not answer, there are no runs to read, and the
    progress is read as it was before. ``latest`` reads the run in place of ``runs``.

    The one rule for what a subject's progress is: the progress routes and the print
    follow both apply it, so the two never publish different progress for it (#1837)."""
    return failure_of(await read_latest(latest or runs.latest_for_output, run_subject))


#: A run subject's newest-run failure, as the progress it shows (``Follower.newest_failed``).
NewestFailed = Callable[[str], Awaitable[PrintProgress | None]]


def newest_failed_from(
    runs: LatestRuns,
    load: Callable[[], StoredSettings],
    *,
    latest: LatestRun | None = None,
) -> NewestFailed:
    """``Follower.newest_failed`` over ``runs`` (or ``latest``, a `RecentRuns`' read):
    the progress the routes show for a run subject whose newest run failed before
    queueing, else None."""

    async def newest_failed(run_subject: str) -> PrintProgress | None:
        detail = await newest_failure(runs, run_subject, latest=latest)
        if detail is None:
            return None
        return from_failed_run(detail, bambuddy_url=queue_url(await asyncio.to_thread(load)))

    return newest_failed
