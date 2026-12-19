"""The render job as the API and the projection see it, and what a submit answers."""

from __future__ import annotations

import hashlib
import json
from collections.abc import Mapping
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, PrivateAttr

from scadbuddy.library.libraries import ModelLibrary
from scadbuddy.render.diagnostics import Diagnostic
from scadbuddy.render.glb import BoundingBox
from scadbuddy.render.schema import ParamValue

JobState = Literal["pending", "running", "done", "failed", "cancelled"]
JobTableKind = Literal["render", "arrange"]
StepState = Literal["pending", "running", "done", "failed", "cancelled"]

#: How this build writes a result's 3MF. Raise it when a cached result's file would be
#: wrong on this build: a piece's key takes it (`workflows/models.py` `piece_key`) and a
#: finished job of an older one is not reused (`JobProjection.reuse_done`). Raising it
#: also adds its own patch id to `workflows/models.py` `PLATE_WRITER_PATCHES` and keeps
#: the older entries, so a run recorded at an older writer replays with that writer's
#: piece key (`tests/test_workflow_models.py` fails when this has no entry there). 1: a
#: template plate is written as its objects (#6245, #9663). 2: solids of one colour that
#: touch along an edge get their own vertices (`render/solids.py` `apart_where_touching`,
#: #10176). 3: a colour whose own solid render fails is written as the whole model less
#: the other colours' solids, not the open split mesh (`render/solids.py`
#: `whole_less_others`, #10745).
PLATE_WRITER = 3


class StepInfo(BaseModel):
    """One row of `render_jobs.steps`: what `ctx.progress` writes (spec §3.2)."""

    name: str
    state: StepState = "pending"
    done: int | None = None
    total: int | None = None


class PartInfo(BaseModel):
    name: str
    colour: str
    extruder: int
    watertight: bool


class PlateInfo(BaseModel):
    """One plate of a multi-plate render (spec §6.4): what the customizer checks
    against the printer, plate by plate."""

    #: 1-based, the ``plate_id`` a print of it queues.
    index: int
    bbox_mm: BoundingBox
    #: The filament colours this plate uses, in extruder order.
    colors: list[str]


class JobResult(BaseModel):
    model_3mf: str
    preview_glb: str
    #: The model's sources as this render read them. Taken here rather than when the
    #: output is saved: Generate persists a render that already happened, and the
    #: files on the PVC can be edited in between.
    #: Empty only on a job written before this field existed — job files outlive a
    #: deploy on the PVC and the queue validates every one at startup, so a required
    #: field here would turn an upgrade into a crash loop rather than one bad job.
    source_version: str = ""
    parts: list[PartInfo]
    bbox_mm: BoundingBox
    colors: list[str] = Field(default_factory=list)
    warnings: list[str] = Field(default_factory=list)
    #: The main render's ERROR/WARNING lines, parsed (#252). The per-colour solid
    #: passes re-run the same source and would only repeat them.
    diagnostics: list[Diagnostic] = Field(default_factory=list)
    #: Diagnostics past the cap that ``diagnostics`` leaves out; 0 when it is all.
    diagnostics_dropped: int = 0
    #: The template's own `NOTE:`/`WARNING:` echoes (#285): what it changed from the
    #: parameters it was given, say a size capped to fit the plate. Defaulted, like
    #: `source_version`, so a result stored before the field existed still loads.
    notes: list[str] = Field(default_factory=list)
    #: Every plate of a template that asks for more than one (spec §6.4). Empty for
    #: the ordinary one-plate render, whose plate is ``bbox_mm`` and ``colors``.
    plates: list[PlateInfo] = Field(default_factory=list)
    #: The library pins this render read (#169): the name, ref and exact commit of each
    #: checkout on its OPENSCADPATH. Empty for a model with none, and on a result
    #: stored before the field existed.
    libraries: list[ModelLibrary] = Field(default_factory=list)
    #: The `PLATE_WRITER` that wrote ``model_3mf``; 0 on a result stored before the field.
    plate_writer: int = 0


class BomEntry(BaseModel):
    """One line of an output's bill of materials (spec §5.2): structured, shown as a table."""

    piece: str
    label: str
    count: int = Field(ge=1)
    #: 1-based plates the piece is on, when the pipeline says.
    plates: list[int] = Field(default_factory=list)
    #: The piece's `piece_key` (a PartRef).
    part: str | None = None


class OutputRecord(BaseModel):
    """What reproduces an output (§8.4)."""

    revision: str | None
    ui_api: int | None
    pipeline_api: int
    pipeline_version: str
    inputs_v: int
    #: `SCADBUDDY_REVISION` of the worker image that wrote it.
    image_revision: str = ""
    openscad_version: str = ""
    plate_key: str
    #: The store refs (piece keys) of every Part it was built from.
    parts: list[str]
    #: Which of its job's outputs it is (`ctx.output`'s index), recorded when an output is
    #: saved: two outputs of one job built from the same Parts differ only in it
    #: (#1007). None in a job's own record, and in outputs saved before it was recorded.
    output_index: int | None = None


#: An extra output file's name: plain, no path, no leading dot.
FILE_NAME_PATTERN = r"^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$"


class ManifestObject(BaseModel):
    """One object of an output (spec 2026-09-27 §7): what Arrange lays out again.

    ``part`` is the Part's store key (its `piece_key`), held by the output's
    `blob_refs` so it outlives the job that rendered it.
    """

    part: str
    file: str
    slug: str
    revision: str | None
    bbox: BoundingBox
    #: Width and depth on the plate, mm: the rectangle the packer places.
    footprint: tuple[float, float]
    #: The part's colours, `#RRGGBB`, in its own slot order.
    colours: list[str]
    #: Each colour's material (`filament_type`), where the source states one: a library
    #: file's project settings do, a render does not. An arranged 3MF states them, so a
    #: slicer does not guess one for a slot (a PLA keychain offered ABS).
    materials: dict[str, str] = Field(default_factory=dict)
    #: Copies of this object in this output's layout.
    count: int = Field(ge=1)
    #: More than one: the part lays out its own plates (base spec §6.4) and is only
    #: ever written alone.
    plates: int = 1
    #: The BOM entry naming this Part, when the pipeline wrote one.
    bom_piece: str | None = None
    #: The output an arranged object came from.
    source_output: str | None = None
    #: The Bambuddy library file an arranged object was read from (#1863).
    library_file_id: int | None = None
    notes: list[str] = Field(default_factory=list)
    #: These copies print in other colours (#3637): each of `colours` named here prints
    #: in the colour it maps to. Another entry may place the same `part` in its own.
    recolour: dict[str, str] = Field(default_factory=dict)


class PipelineOutput(BaseModel):
    """One `ctx.output` (§5.2): Generate saves each as an output."""

    name: str | None
    result: JobResult
    bom: list[BomEntry] = Field(default_factory=list)
    #: Extra files, by name, under ``files/`` in the blob ``files_key``.
    files: list[str] = Field(default_factory=list)
    #: The blob holding ``files/`` (always `output_key(job_id, index)`); None without files.
    files_key: str | None = None
    #: The blobs this output reads; the job holds a ref on each.
    blob_keys: list[str]
    record: OutputRecord
    #: The output's objects, each once with its count (§7): what Arrange reads.
    manifest: list[ManifestObject] = Field(default_factory=list)


class Job(BaseModel):
    # `model_version` is the name #90 asks for on the wire; without this pydantic
    # warns that it collides with its own `model_` namespace.
    model_config = ConfigDict(protected_namespaces=())

    id: str
    slug: str
    params: dict[str, ParamValue] = Field(default_factory=dict)
    # The models-repository commit this render read. Carried onto the output it
    # produces, so an output can always name the revision it came from (#80/#90).
    model_version: str | None = None
    state: JobState = "pending"
    created_at: datetime
    started_at: datetime | None = None
    finished_at: datetime | None = None
    log_tail: list[str] = Field(default_factory=list)
    error: str | None = None
    #: What OpenSCAD reported, parsed (#252): the result's on success, the failed
    #: run's on failure -- a parser error is exactly when a client needs them.
    #: Stored where the job record lives: the job file, or `render_jobs` columns.
    diagnostics: list[Diagnostic] = Field(default_factory=list)
    diagnostics_dropped: int = 0
    #: ScadBuddy's own warnings (#408): the result's on success, and on failure the
    #: ones the failed run can still give (`failed_render_warnings`), which have no
    #: result to live on. Stored beside `diagnostics`, for the same reason.
    warnings: list[str] = Field(default_factory=list)
    result: JobResult | None = None
    #: Which workflow `render-<id>` runs (spec §3.4): a render, or (phase 5) an arrange.
    kind: JobTableKind = "render"
    #: The first caller's ``traceparent`` (spec 2026-10-01 §4): what a coalesced
    #: request links to. None before
    #: tracing, when the sampler dropped the request, or with the SDK disabled.
    traceparent: str | None = None
    #: Template-owned inputs (spec §4.3). For a params-only template, `{"params": …}`;
    #: `params` is read back from them.
    inputs: dict[str, Any] = Field(default_factory=dict)
    #: sha256 of the pipeline source `load_pipeline` recorded, or "default" (§3.2).
    pipeline_version: str = "default"
    steps: list[StepInfo] = Field(default_factory=list)
    outputs: list[PipelineOutput] = Field(default_factory=list)
    workflow_id: str | None = None
    #: The execution that inserted the row (#1053); None on a row the API inserted
    #: before renders moved to update-with-start, whose workflow is `render-<id>`.
    workflow_run_id: str | None = None
    #: Submitters still waiting on this job (coalesced identical requests).
    claims: int = 1
    #: Which try this is, as the store that handed the job to a worker numbered it.
    #: Not on the wire: it is how `finish` tells the attempt that still holds a job
    #: from one whose lease was reaped and retried.
    _attempt: int = PrivateAttr(default=0)

    @property
    def attempt(self) -> int:
        return self._attempt

    def claimed(self, attempt: int) -> Job:
        self._attempt = attempt
        return self


def now() -> datetime:
    return datetime.now(UTC)


SUPERSEDED_ERROR = "superseded by a newer render"
CANCELLED_ERROR = "cancelled: every request for it was withdrawn"


class QueueFullError(Exception):
    """``max_pending`` jobs are already waiting (SCADBUDDY_RENDER_QUEUE_MAX). Raised
    before anything changes: a refused submit supersedes nothing and queues nothing.
    `RenderService` fills in ``retry_after``."""

    def __init__(self, depth: int, retry_after: int = 1) -> None:
        super().__init__(
            f"the render queue is full ({depth} jobs waiting for a worker); "
            f"try again in {retry_after} s"
        )
        self.depth = depth
        self.retry_after = retry_after


class JobNotFoundError(LookupError):
    def __init__(self, job_id: str) -> None:
        super().__init__(f"no job with id {job_id!r}")
        self.job_id = job_id


def render_key(slug: str, params: Mapping[str, ParamValue], model_version: str | None) -> str:
    """What makes two render requests the same render: the model, the revision the
    submit resolved (`None` when there is no repository) and the parameters."""
    raw = json.dumps([slug, model_version, dict(params)], sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


@dataclass(frozen=True)
class Submitted:
    """How the projection answered a submit."""

    job: Job
    #: Answered with a job already waiting, rather than a new one.
    coalesced: bool = False
    #: The job this submit replaced and dropped, if it did.
    superseded: Job | None = None


@dataclass(frozen=True)
class QueueCounts:
    pending: int = 0
    running: int = 0
    #: When the longest-waiting pending job was submitted; `None` with none waiting.
    oldest_pending: datetime | None = None
