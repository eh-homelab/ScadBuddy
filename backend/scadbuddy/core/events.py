"""The backend's event bus (spec §7; #264, #266).

Every state change publishes a small typed event: its ``kind`` plus the ids of what
changed, and **never content**. A consumer that wants the new state re-reads it
through the API it already has (an MCP resource, a REST route), so an event can be
dropped, repeated or reordered without anyone acting on a stale copy of the data.

Publishing is fire-and-forget and must never fail the request that caused it: a
route calls :func:`emit`, which logs and carries on whatever the bus does.

Transport
---------
:class:`InProcessEventBus` fans events out to subscribers in this process. Each
subscriber has a bounded queue; a subscriber that falls behind loses its *oldest*
events and the loss is counted (:attr:`Subscription.dropped`), so a slow WebSocket
never holds memory or back-pressures a render worker. Events are ids-only, so a
consumer that sees ``dropped`` grow resyncs by re-reading, which is what #266's
``resync`` answer is for.

On Postgres (#241, #264)
------------------------
With ``SCADBUDDY_DATABASE_URL`` set, ``build_state`` uses
:class:`~scadbuddy.core.pg_events.PgNotifyEventBus` instead, behind the same
:class:`EventBus` protocol; without it, this in-process bus, so the UI works with no
database (#266's "without the database"). The Postgres bus:

- appends each event to the ``events`` log table and sends
  ``pg_notify(PG_CHANNEL, encode_event(event))`` in **one transaction**, so no event
  is heard before its log row is readable, and a job change's event commits (or
  rolls back) with the change itself;
- does **not** deliver locally -- the process hears its own NOTIFY like every other
  replica, so each subscriber sees each event exactly once whichever replica
  published it;
- decodes each payload heard on its process's one LISTEN connection
  (`scadbuddy.core.pg_listener`) with :func:`decode_event`
  into an embedded :class:`InProcessEventBus`, whose
  :meth:`~InProcessEventBus.subscribe` it exposes unchanged;
- delivers :class:`BusResync` (``bus.resync``) to every subscription when that
  connection comes back after a drop, since what was NOTIFYed meanwhile is lost;
- replays the log after a ``seq`` (``Last-Event-ID``, #264's MCP resumability and
  #266's WebSocket), pruned by ``SCADBUDDY_EVENT_LOG_RETENTION_*``.

Payloads are ids only, far under NOTIFY's 8000-byte limit; one over half of it is
refused and logged. The details are in `scadbuddy.core.pg_events`.
"""

from __future__ import annotations

import asyncio
import json
import logging
import threading
import uuid
from collections import deque
from collections.abc import Callable, Collection
from datetime import UTC, datetime
from types import TracebackType
from typing import Annotated, Any, Literal, Protocol, Self, cast, get_args, overload

from pydantic import BaseModel, ConfigDict, Field, TypeAdapter, ValidationError

from scadbuddy.core.metrics import RenderStage

logger = logging.getLogger(__name__)

#: The channel a Postgres backend NOTIFYs and LISTENs on (spec §7).
PG_CHANNEL = "scadbuddy_events"

#: Events a subscriber may fall behind by before its oldest are dropped.
DEFAULT_QUEUE_SIZE = 256


def _event_id() -> str:
    return uuid.uuid4().hex


def _now() -> datetime:
    return datetime.now(UTC)


class BaseEvent(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    id: str = Field(default_factory=_event_id, description="Unique per event")
    at: datetime = Field(default_factory=_now, description="When it was published")


JobKind = Literal[
    "job.pending", "job.running", "job.done", "job.failed", "job.superseded", "job.cancelled"
]


class JobEvent(BaseEvent):
    """A render job changed state; the kind is ``job.<its new state>``.

    ``job.pending`` is published for a new job and again for one requeued after its
    worker was lost; a submit coalesced onto a waiting job publishes nothing, as that
    job did not change. ``job.superseded`` ends a job a newer render replaced (its
    stored state is ``cancelled``), so nobody following it waits on; ``job.cancelled``
    ends one whose last request was let go with no replacement (#607). Expired jobs
    are ``job.failed``."""

    kind: JobKind
    job_id: str
    slug: str


class JobProgress(BaseEvent):
    """A running render started one of its steps (#267): the same steps
    ``scadbuddy_render_stage_seconds`` times (``core/metrics.py`` ``RenderStage``)."""

    kind: Literal["job.progress"] = "job.progress"
    job_id: str
    slug: str
    stage: RenderStage


class ModelEvent(BaseEvent):
    """A template was added, changed (metadata, thumbnail, README, pins, upstream) or
    removed. ``source.changed`` is published beside ``model.updated`` for the source."""

    kind: Literal["model.created", "model.updated", "model.deleted"]
    slug: str


class SourceChanged(BaseEvent):
    kind: Literal["source.changed"] = "source.changed"
    slug: str


class VersionCommitted(BaseEvent):
    """A revision was recorded in the models repository."""

    kind: Literal["version.committed"] = "version.committed"
    slug: str
    commit: str


class UpstreamAvailable(BaseEvent):
    """``slug`` is a duplicate whose upstream just got a revision it can merge."""

    kind: Literal["upstream.available"] = "upstream.available"
    slug: str
    upstream: str
    commit: str


class OutputEvent(BaseEvent):
    """An output was saved or deleted, or (``output.updated``) its re-render was
    attached or marked failed (#1970), or its thumbnail was uploaded (#4822) or drawn
    after the read that asked for it gave up (#4811): re-read ``GET /outputs/{id}``."""

    kind: Literal["output.created", "output.deleted", "output.updated"]
    output_id: str
    slug: str


class PrintEvent(BaseEvent):
    """A print moved on (``print.progress``), or reached a state nothing changes without
    another print (``print.settled``). A library file's print (#1751) is announced as
    its run is: ``output_id`` is ``library:<file id>``, on ``print:library:<file id>``."""

    kind: Literal["print.progress", "print.settled"]
    output_id: str
    slug: str


class PrintRunEvent(BaseEvent):
    """A print run (#470) was accepted or ended: re-read ``GET /print/runs/{run_id}``.
    An output's run is published on its ``print:<output id>`` topic, beside
    ``print.progress``; a library file's run (#742) on ``print:library:<file id>``,
    where ``output_id`` is ``library:<file id>``."""

    kind: Literal["print.run"] = "print.run"
    output_id: str
    slug: str
    run_id: str


class PrintBlocked(BaseEvent):
    """A native run began to wait (#9889): a block new in its result's ``blocks``,
    published in the transaction that wrote it (`bambuddy/runs.py` `PrintRunStore`). Ids
    only: read the block with ``PrintRunStore.block(run_id, block_id)``. Published on
    ``print-runs`` and ``print-run:<run_id>``."""

    kind: Literal["print.blocked"] = "print.blocked"
    run_id: str
    block_id: str


class PrintUnblocked(BaseEvent):
    """A native run's block ended (#9889): its ``ended_at`` became set, in the transaction
    that wrote it. Topics as ``print.blocked``'s."""

    kind: Literal["print.unblocked"] = "print.unblocked"
    run_id: str
    block_id: str


PrintOutcomeKind = Literal["finished", "failed", "cancelled", "unknown"]


class PrintOutcome(BaseEvent):
    """A print settled, recorded once (#2665): ``print_outcomes``' row for the run that
    queued or started it, published in the transaction that wrote it, so it is heard
    once however many replicas or attempts read the print settled. ``output_id`` is the
    run subject, as on ``print.run``; ``printer`` the registry printer, when the run
    named one. Flow triggers fire ``print.finished`` and ``print.failed`` on it."""

    kind: Literal["print.outcome"] = "print.outcome"
    output_id: str
    slug: str
    run_id: str
    outcome: PrintOutcomeKind
    printer: str | None = None


class PrinterEvent(BaseEvent):
    """A registry printer changed (#3823): ``printer.changed`` for a write to its row
    (`api/printers.py`), ``printer.report`` when its LAN report changed in a way a card
    shows (`printers/watch.py`). Re-read ``GET /printers/{printer_id}`` or
    ``/print/printers/now``. Published on ``printers`` and ``printer:<printer id>``."""

    kind: Literal["printer.report", "printer.changed"]
    printer_id: str


class CameraFeedEvent(BaseEvent):
    """A printer's camera feed changed state (camera recording, phase 1): the relay's or the
    recorder's report moved to a new state. Re-read the feed state. Published on
    ``printers`` and ``printer:<printer id>``."""

    kind: Literal["camera.feed"] = "camera.feed"
    printer_id: str


class CameraReconnectEvent(BaseEvent):
    """A person asked to restart a printer's camera pull (camera live view, phase 3). The
    relay restarts that printer's pull. Published on ``printers`` and
    ``printer:<printer id>``."""

    kind: Literal["camera.reconnect"] = "camera.reconnect"
    printer_id: str


class PrintRecordingStarted(BaseEvent):
    """A print recording was opened (#11617): the printer's LAN report showed a job running,
    whoever started it. Published in the report write's transaction (`camera/recordings.py`),
    on the same topics as `PrintRecordingEnded`."""

    kind: Literal["print.recording.started"] = "print.recording.started"
    recording_id: str
    printer_id: str


class PrintRecordingEnded(BaseEvent):
    """A print recording got its end (#7329, spec 2026-11-23 §6.4a): the printer's LAN report
    showed its job end (``end_state`` is that report's ``gcode_state``, ``REPLACED`` when it
    named another job), whoever started the job. Published in the report write's transaction
    (`camera/recordings.py`). The links are the first of each kind found when it ended;
    re-read ``GET /prints/recordings/{recording_id}`` for all. Published on
    ``print-recordings``, ``print-recording:<recording id>``, ``printers`` and
    ``printer:<printer id>``."""

    kind: Literal["print.recording.ended"] = "print.recording.ended"
    recording_id: str
    printer_id: str
    end_state: str
    run_id: str | None = None
    order_attempt_id: str | None = None
    archive_id: str | None = None


class PrintVideoProduced(BaseEvent):
    """A print recording's video was produced (#7329, spec 2026-11-23 §6.4a): core's
    `print_video_produce` (`POST /prints/recordings/{recording_id}/video`,
    `tools/go/core/internal/printrecordings`) froze it to ``[video_from, video_to]`` (RFC 3339
    times). ``segments`` and ``duration_ms`` are the footage in that range, ``gaps`` the
    breaks in it. Published on the same topics as `PrintRecordingEnded`."""

    kind: Literal["print.video.produced"] = "print.video.produced"
    recording_id: str
    printer_id: str
    video_from: str
    video_to: str
    segments: int
    duration_ms: int
    gaps: int


class PrintTimelapseProduced(BaseEvent):
    """A print recording's timelapse was made (#7331, spec 2026-11-23 §6.4a): core's workflow
    `PrintTimelapse` (`tools/go/core/internal/printrecordings/timelapse.go`) kept it as the
    recording's attachment ``attachment_id`` of role ``timelapse``. ``frames`` is one per
    layer change with footage; ``parked`` the frames at the toolhead's park. Published on
    the same topics as `PrintRecordingEnded`."""

    kind: Literal["print.timelapse.produced"] = "print.timelapse.produced"
    recording_id: str
    printer_id: str
    attachment_id: str
    sha256: str
    frames: int
    parked: int


class OperationEvent(BaseEvent):
    """An operation (#1053, spec 2026-10-01 §4.2) was accepted or ended: re-read
    ``GET /operations/{operation_id}``."""

    kind: Literal["operation.changed"] = "operation.changed"
    operation_id: str
    op_kind: str
    subject: str


class FlowRunEvent(BaseEvent):
    """A flow run (#1057, spec 2026-10-01 §7.3) started, moved or ended: re-read
    ``GET /workflow-runs/{run_id}``. Published on ``workflow-runs`` and
    ``workflow-run:<run id>``."""

    kind: Literal["flow_run.changed"] = "flow_run.changed"
    run_id: str
    definition_id: str
    status: str


class FlowChanged(BaseEvent):
    """A flow's definition changed (#265): registered, restored, renamed, archived,
    unarchived or deleted. Re-read ``GET /workflows``. Published on ``flows``."""

    kind: Literal["flow.changed"] = "flow.changed"
    name: str


#: One character of a task's ``place``, which becomes part of a realtime topic: no
#: control character. `tasks.models` and `api.realtime` share it.
TASK_PLACE_CHAR = r"[^\x00-\x1f\x7f-\x9f]"
#: The most characters a task's ``place`` holds.
TASK_PLACE_MAX = 100


class TaskChanged(BaseEvent):
    """A task (a typed question a flow asks a person, #7364) was opened or moved to
    another state: re-read it. ``place`` is where it is shown, if anywhere. An open task
    whose run was forgotten is ``cancelled`` here, and is gone when it is read."""

    kind: Literal["task.changed"] = "task.changed"
    task_id: str
    #: None for an entry the assistant parked on a person (#9275), which has no run.
    run_id: str | None
    #: `ended`: the print block the task was tied to ended (#9889).
    state: Literal["open", "answered", "cancelled", "expired", "ended"]
    place: str | None = None


class PreviewSliceEvent(BaseEvent):
    """The print dialog's background slice moved on (``preview_slice.progress``) or ended
    (``preview_slice.settled``) (#265). Re-read its ``preview-slices/{job_id}`` route.
    Published on ``preview-slice:<slicer>:<job id>`` by `preview_follow.follows`."""

    kind: Literal["preview_slice.progress", "preview_slice.settled"]
    slicer: Literal["bambuddy", "native"]
    job_id: int


class ActivityEvent(BaseEvent):
    """An activity row changed (spec 2026-10-09): re-read ``GET /activity/{id}``."""

    kind: Literal["activity.changed"] = "activity.changed"
    activity_id: str
    principal: str | None = None


class OrderChanged(BaseEvent):
    """An order's row changed (#4249, spec 2026-10-18 §7.1): a status transition, a hold
    or release, or a plain edit; ``status`` is the one it has now. Re-read ``GET
    /orders/{order_id}``. Published on ``orders`` and ``order:<order id>``."""

    kind: Literal["order.changed"] = "order.changed"
    order_id: str
    status: str
    #: A storefront visitor's cart, not yet submitted (#5282): it starts no flow.
    cart: bool = False
    #: The draft sweep deleted this cart (#5282): ``GET /orders/{order_id}`` is 404.
    deleted: bool = False


class OrderBankDepositsChanged(BaseEvent):
    """The deposit sync (#4961) suggested a deposit for the order, or changed or removed a
    deposit recorded on it: re-read ``GET /orders/{order_id}/bank-deposits``. Published on
    ``order:<order id>``."""

    kind: Literal["order.bank_deposits"] = "order.bank_deposits"
    order_id: str


class OrderItemChanged(BaseEvent):
    """A line item changed (#4249, §7.1): its status, or the attempt just recorded or
    accepted (``attempt``, else ``None``). Published where :class:`OrderChanged` is."""

    kind: Literal["order_item.changed"] = "order_item.changed"
    order_id: str
    item_id: str
    status: str
    attempt: int | None = None
    #: As :class:`OrderChanged`'s.
    cart: bool = False


class AuthSessionRevoked(BaseEvent):
    """A signed-in session was revoked (#4975, spec 2026-11-01 §5.2): signed out, revoked
    from the person's list, or every one of theirs (``session_id`` ``None``). Every
    replica's sockets and the agent drop it (§5.4, §5.6); it goes to no topic."""

    kind: Literal["auth.session_revoked"] = "auth.session_revoked"
    principal: str
    #: The hex SHA-256 the row is keyed by, never the cookie.
    session_id: str | None = None


class AgentOperationEvent(BaseEvent):
    """The agent recorded or ended an ``ai_operations`` row over its own SQL; the agent
    publishes it itself (``agent/src/operations/store.ts``). The activity component ingests
    it; it goes to no WebSocket topic. A row written through the CRUD routes (#5299 step 8,
    ``api/crud_agent_tasks.py``) gets its activity row in its own transaction instead."""

    kind: Literal["ai_operation.changed"] = "ai_operation.changed"
    operation_id: str


class InventoryOperationEvent(BaseEvent):
    """scadbuddy-core wrote or ended an ``inventory_operations`` row (#6949 K1, R-K1-22): the
    record of one inventory activity, which Go's worker sends with ``publish.Notify``. The
    activity component ingests it, as ``AgentOperationEvent``; it goes to no WebSocket
    topic."""

    kind: Literal["inventory_operation.changed"] = "inventory_operation.changed"
    operation_id: str


class LibraryChanged(BaseEvent):
    """A library was pinned to, re-pinned on, or removed from a model."""

    kind: Literal["library.changed"] = "library.changed"
    slug: str
    name: str


class LibraryRemoved(BaseEvent):
    """Checkouts of a library were deleted from the volume (#253). No model pinned
    them -- the removal is refused while one does -- so no model changed."""

    kind: Literal["library.removed"] = "library.removed"
    name: str
    commits: list[str]


class FontInstalled(BaseEvent):
    kind: Literal["font.installed"] = "font.installed"
    family: str


class PresetsChanged(BaseEvent):
    """A saved preset of the template was created, changed or deleted (#357)."""

    kind: Literal["presets.changed"] = "presets.changed"
    slug: str


SettingsSection = Literal[
    "connection",
    "print_options",
    "model_choices",
    "printer_bed_type",
    "printer_rack_algorithm",
    "model_project",
    "remembered",
]


class SettingsChanged(BaseEvent):
    kind: Literal["settings.changed"] = "settings.changed"
    section: SettingsSection


class PluginPackagesChanged(BaseEvent):
    """A plugin package's pin or a hosted plugin changed (#7460): a package installed,
    re-pinned, its re-pin discarded, approved, switched on or off, or removed; a hosted
    plugin created, changed, published or deleted. ``name`` is the package's or the hosted
    plugin's (they share names). Re-read the packages and hosted plugins. Published on
    ``plugin-packages``."""

    kind: Literal["plugin_packages.changed"] = "plugin_packages.changed"
    name: str


class AnalyzerDecisionEvent(BaseEvent):
    """A print-analyzer decision (accept, ignore, suppress) was recorded or removed
    (#284). The ids say which rule at which scope; re-read the decisions for the rest."""

    kind: Literal["analyzer.decision"] = "analyzer.decision"
    decision_id: str
    diagnostic_id: str
    scope: str
    scope_key: str
    action: Literal["recorded", "removed"]


#: A "Needs you" list (#9258): the flow grants waiting for a decision (`GET
#: /flow-grant-requests`), the spools whose home dry box waits for an answer (`GET
#: /filament/spools?awaiting_home=true`), the unknown trays (`GET /filament/unknown-trays`),
#: the saved outputs whose background mesh check found something (`GET /render-checks`,
#: #10216), the label queues and printers whose condition needs a person (Go core's
#: `GET /api/v1/label-printing/conditions`, #9037), and the spools that core's event rules
#: offer for a dry box or an unknown tray (Go core's `GET /api/v1/filament/spool-offers`, #11554).
NeedsYouSource = Literal[
    "flow_grants",
    "home_returns",
    "unknown_trays",
    "mesh_checks",
    "label_printers",
    "spool_offers",
]


class NeedsYouChanged(BaseEvent):
    """A "Needs you" list may have changed (#9258): re-read ``source``'s list. Postgres
    triggers publish it (`scadbuddy_publish_event`, migrations ``*_needs_you_*.sql``) in the
    writer's own transaction, so every writer, Python's or Go's, announces it; the API
    publishes ``mesh_checks`` itself after its write (`render_checks/checks.py`).
    Published on ``needs-you:<source>``."""

    kind: Literal["needs_you.changed"] = "needs_you.changed"
    source: NeedsYouSource


SessionBusKind = Literal[
    "session.started",
    "session.owner",
    "session.waiting",
    "session.done",
    "session.message",
]

SessionStatus = Literal["running", "waiting_input", "waiting_approval", "idle", "done", "failed"]


class SessionBusEvent(BaseEvent):
    """An AI agent session changed (#300, AI spec §7: ``session.*`` "from the agent
    side"). The agent service publishes these itself
    (``agent/src/sessions/busEvents.ts``): NOTIFY only, never into ``events``, so
    they are not replayed. Declared here so this process decodes them to this typed
    model instead of an :class:`OpaqueEvent`; they go to no WebSocket topic (``realtime.py``),
    since the UI follows a session over the agent's own socket, which checks who
    may see it. ``seq`` is the session's event-log position, ``replica`` the
    publishing agent process."""

    kind: SessionBusKind
    session_id: str
    seq: int
    status: SessionStatus | None = None
    replica: str | None = None


#: The resync marker's kind. Every subscription receives it, whatever its filter.
RESYNC_KIND = "bus.resync"


class BusResync(BaseEvent):
    """Events may have been missed: re-read whatever you follow.

    Never published by a state change and never sent over NOTIFY: the Postgres bus
    delivers it locally when its LISTEN connection comes back after a drop, since
    whatever was NOTIFYed while it was down reached nobody in this process. It goes
    to every subscription, whatever kinds it filters on. ``last_event_id`` is the
    last event this process received before the gap, or ``None``: a consumer may
    replay the event log after it rather than re-read everything."""

    kind: Literal["bus.resync"] = "bus.resync"
    last_event_id: str | None = None


Event = Annotated[
    JobEvent
    | JobProgress
    | ModelEvent
    | SourceChanged
    | VersionCommitted
    | UpstreamAvailable
    | OutputEvent
    | PrintEvent
    | PrintRunEvent
    | PrintBlocked
    | PrintUnblocked
    | PrintOutcome
    | PrinterEvent
    | CameraFeedEvent
    | CameraReconnectEvent
    | PrintRecordingStarted
    | PrintRecordingEnded
    | PrintVideoProduced
    | PrintTimelapseProduced
    | OperationEvent
    | FlowRunEvent
    | FlowChanged
    | TaskChanged
    | PreviewSliceEvent
    | ActivityEvent
    | OrderChanged
    | OrderItemChanged
    | OrderBankDepositsChanged
    | AgentOperationEvent
    | InventoryOperationEvent
    | AuthSessionRevoked
    | LibraryChanged
    | LibraryRemoved
    | FontInstalled
    | PresetsChanged
    | SettingsChanged
    | PluginPackagesChanged
    | AnalyzerDecisionEvent
    | NeedsYouChanged
    | SessionBusEvent
    | BusResync,
    Field(discriminator="kind"),
]

_EVENT_ADAPTER: TypeAdapter[Event] = TypeAdapter(Event)

EventKind = str

#: Every kind, for validating a subscriber's filter.
EVENT_KINDS: frozenset[str] = frozenset(
    kind
    for model in get_args(get_args(Event)[0])
    for kind in get_args(model.model_fields["kind"].annotation)
)


def encode_event(event: AnyEvent) -> str:
    """The wire form: what a NOTIFY payload or a WebSocket frame carries. An opaque event's
    is the JSON it arrived as."""
    if isinstance(event, OpaqueEvent):
        return json.dumps(event.payload)
    return event.model_dump_json()


#: A kind a service outside this process may publish: a namespace, a dot, a name.
OPAQUE_KIND_PATTERN = r"^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$"


#: At most this many topics, each this long: the realtime socket follows 64 topics (`MAX_TOPICS`
#: there) and refuses a topic over 200 characters.
MAX_OPAQUE_TOPICS = 64
MAX_OPAQUE_TOPIC_LENGTH = 200


class OpaqueEvent(BaseModel):
    """An event of a kind this process has no model for, with a valid envelope.

    The bus carries it and the log keeps it; ``payload`` is the whole JSON object, for a
    consumer that knows the kind. Only :func:`decode_event` makes one: publishing stays
    strict, so each service's publish route keeps its own kind allowlist."""

    model_config = ConfigDict(frozen=True)

    id: str
    at: datetime
    kind: str = Field(pattern=OPAQUE_KIND_PATTERN)
    topics: list[Annotated[str, Field(max_length=MAX_OPAQUE_TOPIC_LENGTH)]] = Field(
        default=[], max_length=MAX_OPAQUE_TOPICS
    )
    #: How long the log keeps the event; ``None`` is the log's own default.
    retention_seconds: float | None = Field(default=None, ge=0)
    payload: dict[str, Any]


AnyEvent = Event | OpaqueEvent


def decode_known_event(payload: str | bytes) -> Event:
    """Only a kind this process models; anything else is ``ValueError``."""
    return _EVENT_ADAPTER.validate_json(payload)


def decode_event(payload: str | bytes) -> AnyEvent:
    """The typed model for a known kind; an :class:`OpaqueEvent` for an unknown kind whose
    envelope is valid; ``ValueError`` for anything else."""
    try:
        return _EVENT_ADAPTER.validate_json(payload)
    except ValidationError as error:
        if not any(detail["type"] == "union_tag_invalid" for detail in error.errors()):
            raise
        raw = json.loads(payload)
    return OpaqueEvent.model_validate({**raw, "payload": raw})


class Subscription:
    """One consumer's view of the bus: a bounded queue, oldest dropped first.

    Bound to the event loop it was created on; the bus delivers to it from any
    thread. Iterate it (``async for event in subscription``) or call :meth:`get`;
    both end once it is closed and drained.
    """

    def __init__(
        self,
        *,
        maxsize: int,
        kinds: Collection[str] | None,
        loop: asyncio.AbstractEventLoop,
        on_close: Callable[[Subscription], None],
    ) -> None:
        if maxsize < 1:
            raise ValueError("a subscription needs room for at least one event")
        unknown = set(kinds or ()) - EVENT_KINDS
        if unknown:
            raise ValueError(f"unknown event kinds: {sorted(unknown)}")
        self.maxsize = maxsize
        self.kinds = frozenset(kinds) if kinds is not None else None
        #: Events this subscriber lost by falling more than ``maxsize`` behind.
        self.dropped = 0
        self._loop = loop
        self._queue: deque[AnyEvent] = deque()
        self._ready = asyncio.Event()
        self._closed = False
        self._on_close = on_close

    @property
    def closed(self) -> bool:
        return self._closed

    def wants(self, event: AnyEvent) -> bool:
        # A resync concerns every kind: a filtered subscriber missed its own too.
        return self.kinds is None or event.kind in self.kinds or event.kind == RESYNC_KIND

    def offer(self, event: AnyEvent) -> None:
        """Hand ``event`` over from any thread. Never blocks, never raises."""
        if self._closed or not self.wants(event):
            return
        try:
            on_loop = asyncio.get_running_loop() is self._loop
        except RuntimeError:
            on_loop = False
        if on_loop:
            self._put(event)
            return
        try:
            self._loop.call_soon_threadsafe(self._put, event)
        except RuntimeError:
            # The subscriber's loop has closed under it: nobody is left to read.
            self._closed = True

    def _put(self, event: AnyEvent) -> None:
        if self._closed:
            return
        if len(self._queue) >= self.maxsize:
            self._queue.popleft()
            self.dropped += 1
        self._queue.append(event)
        self._ready.set()

    def get_nowait(self) -> AnyEvent | None:
        if not self._queue:
            return None
        return self._queue.popleft()

    async def get(self) -> AnyEvent:
        """The next event; ``StopAsyncIteration`` once closed and drained."""
        while not self._queue:
            if self._closed:
                raise StopAsyncIteration
            self._ready.clear()
            await self._ready.wait()
        return self._queue.popleft()

    def __aiter__(self) -> Self:
        return self

    async def __anext__(self) -> AnyEvent:
        return await self.get()

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        self._ready.set()
        self._on_close(self)

    async def __aenter__(self) -> Self:
        return self

    async def __aexit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        traceback: TracebackType | None,
    ) -> None:
        self.close()


class EventBus(Protocol):
    """What publishers and subscribers see, whatever carries the events."""

    def publish(self, event: Event) -> None:
        """Deliver ``event`` to every subscriber. Non-blocking and thread-safe."""
        ...

    def subscribe(
        self, *, kinds: Collection[str] | None = None, maxsize: int | None = None
    ) -> Subscription:
        """A new subscription, on the running event loop. ``kinds`` filters; None is all."""
        ...

    async def aclose(self) -> None:
        """Close every subscription, ending each consumer's iteration."""
        ...

    @overload
    def add_listener(
        self, listener: Listener, *, opaque: Literal[False] = False
    ) -> Callable[[], None]: ...
    @overload
    def add_listener(
        self, listener: OpaqueListener, *, opaque: Literal[True]
    ) -> Callable[[], None]: ...
    def add_listener(
        self, listener: Listener | OpaqueListener, *, opaque: bool = False
    ) -> Callable[[], None]:
        """Call ``listener`` on the publishing thread for every event; returns its remover.
        With ``opaque``, also for each :class:`OpaqueEvent`."""
        ...


Listener = Callable[[Event], None]
#: A listener that also hears each :class:`OpaqueEvent`.
OpaqueListener = Callable[[AnyEvent], None]


class InProcessEventBus:
    """Fan-out within this process. Safe to publish from worker threads, which is
    where the git-backed catalogue writes and the sync routes run."""

    def __init__(self, *, queue_size: int = DEFAULT_QUEUE_SIZE) -> None:
        self.queue_size = queue_size
        self._lock = threading.Lock()
        self._subscriptions: set[Subscription] = set()
        self._listeners: list[Listener] = []
        self._opaque_listeners: list[OpaqueListener] = []

    def publish(self, event: Event) -> None:
        self.deliver(event)

    def deliver(self, event: AnyEvent) -> None:
        """:meth:`publish`, but also for an :class:`OpaqueEvent`, which only the Postgres bus
        hears (from NOTIFY or a replay): publishing stays strict."""
        with self._lock:
            subscriptions = tuple(self._subscriptions)
            listeners = tuple(self._listeners)
            opaque_listeners = tuple(self._opaque_listeners)
        for subscription in subscriptions:
            subscription.offer(event)
        if not isinstance(event, OpaqueEvent):
            # A default listener is a typed tap on the kinds this process models.
            for listener in listeners:
                self._call(listener, event)
        for opaque_listener in opaque_listeners:
            self._call(opaque_listener, event)

    @staticmethod
    def _call[E: AnyEvent](listener: Callable[[E], None], event: E) -> None:
        try:
            listener(event)
        except Exception:
            logger.exception("an event listener failed", extra={"kind": event.kind})

    def subscribe(
        self, *, kinds: Collection[str] | None = None, maxsize: int | None = None
    ) -> Subscription:
        subscription = Subscription(
            maxsize=maxsize or self.queue_size,
            kinds=kinds,
            loop=asyncio.get_running_loop(),
            on_close=self._forget,
        )
        with self._lock:
            self._subscriptions.add(subscription)
        return subscription

    @overload
    def add_listener(
        self, listener: Listener, *, opaque: Literal[False] = False
    ) -> Callable[[], None]: ...
    @overload
    def add_listener(
        self, listener: OpaqueListener, *, opaque: Literal[True]
    ) -> Callable[[], None]: ...
    def add_listener(
        self, listener: Listener | OpaqueListener, *, opaque: bool = False
    ) -> Callable[[], None]:
        """Call ``listener`` synchronously, on the publishing thread, for every event, and
        with ``opaque`` for each :class:`OpaqueEvent` too.

        For in-process taps that must not miss anything -- tests, and the forwarder
        a Postgres backend would add. It must be quick and must not block. Returns
        the function that removes it.
        """
        if opaque:
            # The overloads give an opaque listener the type `OpaqueListener`.
            return self._add(self._opaque_listeners, cast(OpaqueListener, listener))
        return self._add(self._listeners, listener)

    def _add[L](self, listeners: list[L], listener: L) -> Callable[[], None]:
        with self._lock:
            listeners.append(listener)

        def remove() -> None:
            with self._lock:
                if listener in listeners:
                    listeners.remove(listener)

        return remove

    @property
    def subscriber_count(self) -> int:
        with self._lock:
            return len(self._subscriptions)

    def _forget(self, subscription: Subscription) -> None:
        with self._lock:
            self._subscriptions.discard(subscription)

    async def aclose(self) -> None:
        with self._lock:
            subscriptions = tuple(self._subscriptions)
        for subscription in subscriptions:
            subscription.close()


def emit(bus: EventBus | None, event: Event) -> None:
    """Publish ``event``, and never let publishing break the caller.

    The change the event describes has already happened; losing the notification
    is the smaller harm, and consumers can always re-read.
    """
    if bus is None:
        return
    try:
        bus.publish(event)
    except Exception:
        logger.exception("could not publish an event", extra={"kind": event.kind})
