"""Payloads between the workflows and their activities (spec 2026-09-27 §3.4)."""

from __future__ import annotations

import hashlib
import json
import re
from collections.abc import Mapping
from typing import Any, Literal, Self

from pydantic import BaseModel, ConfigDict, Field, model_validator

from scadbuddy.bambuddy.prime_tower_choice import PrimeTowerChoice
from scadbuddy.library.history import COMMIT_ID_PATTERN
from scadbuddy.library.libraries import ModelLibrary
from scadbuddy.library.slugs import MODEL_ID_PATTERN
from scadbuddy.render.diagnostics import Diagnostic
from scadbuddy.render.job_models import (
    PLATE_WRITER,
    BomEntry,
    Job,
    JobResult,
    JobTableKind,
    ManifestObject,
    OutputRecord,
    PipelineOutput,
    StepInfo,
)
from scadbuddy.render.schema import ParamValue
from scadbuddy.template import Blob as Blob
from scadbuddy.template import Part as Part

#: Each `job_models.PLATE_WRITER` a run may have keyed its pieces with, and the
#: `workflow.patched` id a run started on that writer records (`workflows/ctx.py`
#: `piece_writer`). Keep each entry as it is: a run recorded at that writer replays
#: only while its patch id is here, and `PieceRequest` takes only these writers'
#: keys and writer 0's (a run recorded before the writer was in the key, #9663).
PLATE_WRITER_PATCHES: dict[int, str] = {
    1: "plate-writer-9663",
    2: "plate-writer-10176",
    3: "plate-writer-10745",
}


def piece_key(
    slug: str,
    revision: str | None,
    file: str,
    params: Mapping[str, ParamValue],
    *,
    writer: int = PLATE_WRITER,
) -> str:
    """One openscad invocation (§3.4): the slug is in it because a revision is the
    template's own last commit, which one commit can give to many templates. ``writer``
    is the `job_models.PLATE_WRITER` the piece is written with, so a piece an older
    writer wrote is not reused (#9663); 0 keys a piece as builds before it did, for a
    run recorded before then."""
    key: list[object] = [slug, revision, file, dict(params)]
    if writer:
        key.append(writer)
    raw = json.dumps(key, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def recoloured(colours: list[str], recolour: Mapping[str, str]) -> list[str]:
    """``colours`` (upper-cased) with each one ``recolour`` names swapped for its new
    colour, once each, first seen first: two colours swapped to one are one filament."""
    swap = {k.upper(): v.upper() for k, v in recolour.items()}
    return list(dict.fromkeys(swap.get(c.upper(), c.upper()) for c in colours))


def input_problem(slug: str, revision: str | None) -> str | None:
    """Why a workflow must not render ``slug`` at ``revision``, or None. The API
    validates both already; this is for a run started straight on the (unauthenticated,
    in-cluster) Temporal frontend, whose slug the worker would resolve into a path."""
    if not re.fullmatch(MODEL_ID_PATTERN, slug):
        return f"not a template id: {slug!r}"
    if revision is not None and not re.fullmatch(COMMIT_ID_PATTERN, revision):
        return f"not a revision: {revision!r}"
    return None


class PieceRequest(BaseModel):
    slug: str
    revision: str | None
    file: str = "model.scad"
    params: dict[str, ParamValue] = Field(default_factory=dict)
    #: For a piece with no revision, what stands in for one in its key: the job's own
    #: (`job:<id>`). A live source can change between two jobs, so such a piece is
    #: never shared, neither its blob directory nor its workflow (#642).
    scope: str | None = None
    #: Stored, so the Temporal payload carries it; checked against the other fields,
    #: because it names the child workflow that dedups the piece.
    piece_key: str

    @model_validator(mode="after")
    def _key_matches(self) -> Self:
        problem = input_problem(self.slug, self.revision)
        if problem is not None:
            raise ValueError(problem)
        if self.revision is not None and self.scope is not None:
            raise ValueError("a piece at a revision is shared, so it takes no scope")
        if self.revision is None and self.scope is None:
            raise ValueError("a piece with no revision needs a scope, or jobs would share it")
        version = self.revision if self.revision is not None else self.scope
        # Any recorded writer's key: a run replays with the key it was recorded with.
        expected = {
            piece_key(self.slug, version, self.file, self.params, writer=writer)
            for writer in (0, *PLATE_WRITER_PATCHES)
        }
        if self.piece_key not in expected:
            raise ValueError(f"piece_key {self.piece_key} does not match its request")
        return self


class PrepareResult(BaseModel):
    version: str
    scad: str
    library_path: list[str] = Field(default_factory=list)
    schema_cache: str
    #: The pins `library_path` holds (#169), for the result to record.
    libraries: list[ModelLibrary] = Field(default_factory=list)
    #: The piece's geometry key (`render/geometry_cache.py`): None when its geometry is
    #: never shared (not a mesh model's compiled scene, or no revision).
    geometry_key: str | None = None
    #: The colour of each of its colour classes, in class order.
    colours: list[str] = Field(default_factory=list)


class RenderMainResult(BaseModel):
    plates: int | None = None
    #: The template's `echo(objects = N)` (#956); defaulted, so older histories read.
    objects: int | None = None
    log_tail: list[str] = Field(default_factory=list)
    diagnostics: list[Diagnostic] = Field(default_factory=list)
    diagnostics_dropped: int = 0
    notes: list[str] = Field(default_factory=list)
    missing_files: list[str] = Field(default_factory=list)
    returncode: int = 0
    duration_s: float = 0.0


class PieceResult(BaseModel):
    result: JobResult
    log_tail: list[str] = Field(default_factory=list)


class Failure(BaseModel):
    error: str
    log_tail: list[str] = Field(default_factory=list)
    diagnostics: list[Diagnostic] = Field(default_factory=list)
    diagnostics_dropped: int = 0
    warnings: list[str] = Field(default_factory=list)


class PieceOutcome(BaseModel):
    """What a piece signals to a job that found it already running (§3.6: a child
    start has no id-conflict policy, so only the first job owns the child)."""

    result: PieceResult | None = None
    failure: Failure | None = None
    #: Which piece: one job waits on many (§3.4).
    piece_key: str = ""


class Projection(BaseModel):
    job_id: str
    slug: str
    #: No "pending": the workflow projects only once it runs; the API inserts the
    #: row as pending, and None leaves the row's state as it is.
    state: Literal["running", "done", "failed", "cancelled"] | None = None
    steps: list[StepInfo] | None = None
    result: JobResult | None = None
    log_tail: list[str] = Field(default_factory=list)
    failure: Failure | None = None
    pipeline_version: str = "default"
    #: The piece the result lives in; `project` adds the job's blob ref (Task 4).
    blob_key: str | None = None
    #: Every `ctx.output`, in order (§5.2); ``result`` is the first one's.
    outputs: list[PipelineOutput] = Field(default_factory=list)
    #: Every blob the job reads (pieces and outputs); `project` refs each on done.
    blob_keys: list[str] = Field(default_factory=list)


class PlateSize(BaseModel):
    """The plate a pipeline packs onto (spec §5.2). Task 2's `load_pipeline` reads it
    from the template; the fields are the plan's."""

    key: str
    width: float
    depth: float


class LoadRequest(BaseModel):
    slug: str
    revision: str | None


class LoadedPipeline(BaseModel):
    """What `load_pipeline` returns: recorded in the history, so a replay runs this
    source whatever the template holds by then (§3.4, §8.3)."""

    source: str
    file: str
    api: int
    #: sha256 of ``source``, or "default" (§3.2).
    version: str
    inputs_version: int
    ui_api: int | None = None
    plate: PlateSize


class SlotPlan(BaseModel):
    """The print-flow spec's `FilamentPlan` as a workflow payload: one spool per 1-based
    filament slot. `bambuddy.filaments` imports the client, which must not enter the
    workflow sandbox; `of` is the bridge."""

    slots: dict[int, int] = Field(default_factory=dict)

    @classmethod
    def of(cls, plan: object) -> SlotPlan | None:
        if plan is None or isinstance(plan, SlotPlan):
            return plan
        data = plan.model_dump() if isinstance(plan, BaseModel) else plan
        if not isinstance(data, Mapping):
            raise ValueError(
                "filament_plan must be a FilamentPlan or {slots: [{slot_id, spool_id}]}"
            )
        slots = data.get("slots", [])
        if isinstance(slots, Mapping):
            return cls(slots={int(k): int(v) for k, v in slots.items()})
        return cls(slots={int(s["slot_id"]): int(s["spool_id"]) for s in slots})


class PackItem(BaseModel):
    part: Part
    count: int = Field(default=1, ge=1)
    #: `keep_together` keeps every copy with the same group on one plate.
    group: str | None = None
    #: These copies print in other colours (#3637): each of the part's colours named
    #: here (`#RRGGBB`) prints in the colour it maps to, as a filament slot of its own.
    recolour: dict[str, str] = Field(default_factory=dict)

    def colours(self) -> list[str]:
        """The colours these copies print in, once each, in the part's order."""
        return recoloured(self.part.colours, self.recolour)


class Placed(BaseModel):
    """Where one copy of a piece goes: its box's min corner, relative to the plate's
    content (the writer then centres the plate as it does today)."""

    piece_key: str
    x: float
    y: float
    #: A quarter turn about Z, in degrees (0, 90, 180 or 270); x and y place the
    #: turned box's min corner.
    rot: float = 0.0
    #: The copy's colours swapped, as its `PackItem` says (#3637).
    recolour: dict[str, str] = Field(default_factory=dict)


class LayoutPlate(BaseModel):
    items: list[Placed]


class Layout(BaseModel):
    """What `pack`/`plate_of` yield (§5.2). ``own``: one part alone, on the plates it
    laid out itself, written exactly as it rendered (§5.3)."""

    plates: list[LayoutPlate] = Field(default_factory=list)
    own: str | None = None


class PackRequest(BaseModel):
    items: list[PackItem]
    plate: PlateSize
    goal: str = "fewest_plates"
    filament_plan: SlotPlan | None = None
    #: The filament order slot numbers refer to (`#RRGGBB`); the writer keeps it.
    colours: list[str] = Field(default_factory=list)
    #: False (Arrange): always pack onto plates, even one object with one copy, so the
    #: writer applies `colours`. True keeps phase 4's shortcut for a pipeline's lone part.
    allow_own: bool = True
    #: Arrange's prime tower (#3770): ``enabled`` false reserves no tower on any plate;
    #: omitted reserves one on each plate with more than one colour.
    prime_tower: PrimeTowerChoice | None = None


class OutputRequest(BaseModel):
    job_id: str
    index: int
    slug: str
    layout: Layout
    parts: list[Part]
    name: str | None
    bom: list[BomEntry]
    files: dict[str, str | Blob]
    plate_model: str | None = None
    record: OutputRecord
    #: Arrange's objects keep where they came from; keyed by part.
    provenance: dict[str, ManifestObject] = Field(default_factory=dict)
    #: The filament order to keep (slot N = colours[N-1]); Arrange passes the order the
    #: plan was chosen against. Empty: first appearance, as phase 4 wrote it.
    colours: list[str] = Field(default_factory=list)
    #: Arrange's prime tower (#3770), as `PackRequest` packed for: the writer places
    #: and states it the same way.
    prime_tower: PrimeTowerChoice | None = None


#: `pipeline_version` of an arranged output's record: no template code ran.
ARRANGE_VERSION = "arrange"


class ArrangeInputs(BaseModel):
    """An arrange job's `render_jobs.inputs` (spec §7): objects, goal, plate and plan."""

    items: list[PackItem]
    goal: str = "fewest_plates"
    plate: PlateSize
    #: The printer model the 3MF is laid out for (`plate_for`); None is the default plate.
    plate_model: str | None = None
    filament_plan: SlotPlan | None = None
    colours: list[str] = Field(default_factory=list)
    name: str | None = None
    provenance: dict[str, ManifestObject] = Field(default_factory=dict)
    #: The outputs the objects came from, then each plain library file as `library:<id>`.
    sources: list[str] = Field(default_factory=list)
    #: What the request asked for that the arrange leaves out (a planned spool whose
    #: colour no copy prints in): the job's `warnings` (`api/jobs.py` `_job_status`).
    notes: list[str] = Field(default_factory=list)
    #: The print's prime tower (#3770): ``enabled`` false packs and writes no tower;
    #: omitted (every job queued before it) reserves one per plate with more than one
    #: colour.
    prime_tower: PrimeTowerChoice | None = None


class OutputRef(BaseModel):
    index: int
    name: str | None


class TemplateCall(BaseModel):
    """`ctx.activity(name, …)` (§5.2): JSON arguments, `Blob`/`Part` as their dicts."""

    slug: str
    revision: str | None
    name: str
    args: list[Any] = Field(default_factory=list)
    kwargs: dict[str, Any] = Field(default_factory=dict)
    timeout_s: float
    #: The job that holds (refs) the blob the call emits.
    job_id: str = ""


class MigrateRequest(BaseModel):
    """`migrate(inputs, from_version)` (§8.2) of ``slug`` at ``revision``."""

    slug: str
    revision: str | None
    inputs: dict[str, Any]


class MigrateResult(BaseModel):
    inputs: dict[str, Any]
    from_version: int
    to_version: int


#: `TemplatePipeline`'s first step and its claim count (#1053): local activities, so
#: they never wait behind openscad runs for the worker's activity slots.
ACCEPT_ACTIVITY = "render_accept"
CLAIMS_ACTIVITY = "render_claims"
#: The Update a supersede sends the job's execution.
RELEASE_UPDATE = "release"
#: Why a claim is released: a supersede sends ``superseded``; a withdrawal
#: (`POST /jobs/{id}/withdraw`, `RenderService.withdraw`, #4968) sends ``cancelled``.
ReleaseReason = Literal["superseded", "cancelled"]
#: `render_accept`'s refusal: `render_queue_max` jobs already wait.
QUEUE_FULL = "QueueFull"
#: `accepted`'s rejection by a run that is closing (its last claim released, or its
#: render raised). Rejected, the Update is not in the run's history, so its id is free
#: for the run that starts next (review #1066 (7) 1).
CLOSING = "RenderClosing"
#: `accepted`'s failure when the run's first step failed past its bounded retries (an
#: error no retry fixes): the run
#: completes with no row, and the route answers 500 `render-unstartable` (review #1066
#: (10) 1).
RENDER_UNSTARTABLE = "RenderUnstartable"
#: `render_accept`'s failure while an older build's pending row held the key (review
#: #1066 (11) 2). No longer raised since that build's rows are gone (#1142); still
#: answered as `ACCEPT_TRANSIENT` is, so a history that recorded it replays as it ran.
LEGACY_PENDING = "LegacyPending"
#: `render_accept`'s failure on a state that passes, Postgres out of reach: past the
#: retries the run closes with no row, and `accepted` answers `closing`, so the request
#: is still accepting and is sent again (review #1066 (11)).
ACCEPT_TRANSIENT = "AcceptTransient"
#: `render_accept`'s attempts (`pipelines.ACCEPT_RETRY`); the activity tells its last.
ACCEPT_ATTEMPTS = 3


class RenderStart(BaseModel):
    """`render-<render_key>`'s input (spec 2026-10-01 §4.5): what the route resolved."""

    model_config = ConfigDict(protected_namespaces=())

    slug: str
    params: dict[str, ParamValue] = Field(default_factory=dict)
    inputs: dict[str, Any] = Field(default_factory=dict)
    model_version: str | None = None
    render_key: str
    kind: JobTableKind = "render"
    #: `render_queue_max` when the request was made; 0 is no limit.
    max_pending: int = 0
    search_attributes: bool = False
    #: The first caller's ``traceparent`` (#988), written on the row `render_accept`
    #: inserts: what a coalesced request links to.
    traceparent: str | None = None
    #: The pending job of the slug this request replaces: its slot is not counted
    #: against `max_pending`, so a supersede never needs a free one (review #1066 (9) 3).
    supersedes: str | None = None


class AcceptRender(BaseModel):
    start: RenderStart
    workflow_id: str
    run_id: str


class RenderAnswer(BaseModel):
    """The `accepted` Update's answer: the job, or why there is none."""

    job: Job | None = None
    #: A later request that joined the open execution, with one more claim.
    coalesced: bool = False
    #: How many jobs wait, when the queue was full and nothing was started.
    queue_full: int | None = None
    #: The execution is closing, and starts again. Normally a rejection (`CLOSING`);
    #: an answer only for an Update that waited for the run's first step while a
    #: release sent by hand took its last claim.
    closing: bool = False


class ReleaseAnswer(BaseModel):
    #: The job, cancelled by this release; None while other claims remain.
    cancelled: Job | None = None
