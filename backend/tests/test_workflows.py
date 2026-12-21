"""TemplatePipeline and RenderPiece against a Temporal dev server, with the openscad
activities replaced by fakes that record their calls."""

from __future__ import annotations

import asyncio
import json
import threading
import uuid
from datetime import UTC, datetime, timedelta
from typing import Any, cast

import pytest
from temporalio import activity, workflow
from temporalio.api.common.v1 import WorkflowExecution
from temporalio.api.enums.v1 import EventType, UpdateWorkflowExecutionLifecycleStage
from temporalio.api.update.v1 import UpdateRef, WaitPolicy
from temporalio.api.workflowservice.v1 import PollWorkflowExecutionUpdateRequest
from temporalio.bridge.proto.workflow_activation import WorkflowActivation
from temporalio.bridge.proto.workflow_completion import WorkflowActivationCompletion
from temporalio.client import (
    Client,
    WorkflowExecutionStatus,
    WorkflowFailureError,
    WorkflowHandle,
    WorkflowUpdateFailedError,
)
from temporalio.exceptions import ApplicationError, CancelledError, FailureError
from temporalio.service import RPCError, RPCStatusCode
from temporalio.worker import (
    UnsandboxedWorkflowRunner,
    Worker,
    WorkflowInstance,
    WorkflowInstanceDetails,
    WorkflowRunner,
)
from temporalio.worker.workflow_sandbox import SandboxedWorkflowRunner

from scadbuddy.render.glb import BoundingBox
from scadbuddy.render.job_models import (
    CANCELLED_ERROR,
    PLATE_WRITER,
    SUPERSEDED_ERROR,
    Job,
    JobResult,
    PartInfo,
    PipelineOutput,
)
from scadbuddy.workflows.models import (
    ACCEPT_ACTIVITY,
    CLAIMS_ACTIVITY,
    CLOSING,
    QUEUE_FULL,
    RELEASE_UPDATE,
    AcceptRender,
    Failure,
    Layout,
    LoadedPipeline,
    LoadRequest,
    OutputRequest,
    PackRequest,
    PieceRequest,
    PieceResult,
    PrepareResult,
    Projection,
    ReleaseAnswer,
    RenderAnswer,
    RenderMainResult,
    piece_key,
)
from scadbuddy.workflows.pipeline_activities import pack_layout
from scadbuddy.workflows.pipelines import RenderPiece, TemplatePipeline, _target_gone
from scadbuddy.workflows.print_models import ACCEPTED_UPDATE
from tests.support.pipelines import FakeWorld, fake_output
from tests.support.renders import start_of, start_render
from tests.support.temporal import single_batch as with_flag_2
from tests.support.temporal import temporal_client

pytestmark = [pytest.mark.requires_temporal, pytest.mark.asyncio]

#: Jobs share a piece only at a revision: a live source is each job's own (#642).
REVISION = "abc1234"


class FakeActivities:
    """Same activity names as `RenderActivities`; records calls; `fail_main` makes the
    main render raise the way openscad does."""

    def __init__(
        self,
        *,
        fail_main: bool = False,
        block_main: asyncio.Event | None = None,
        block_solids: asyncio.Event | None = None,
        queue_full: int | None = None,
        block_cancelled: asyncio.Event | None = None,
        block_claims: asyncio.Event | None = None,
        fail_running: asyncio.Event | None = None,
        fail_solids: bool = False,
        settled_rows: frozenset[str] = frozenset(),
        geometry_key: str | None = None,
        reuse: str = "miss",
    ) -> None:
        self.calls: list[str] = []
        #: What `prepare` answers as the piece's geometry key, and what `reuse_geometry`
        #: then does: "hit", "miss", "fail" or "flaky" (a retryable failure every time).
        self.geometry_key = geometry_key
        self.reuse = reuse
        self.finished_keys: list[str | None] = []
        #: Rows the API settled before the run's first step (#603).
        self.settled_rows = settled_rows
        self.projections: list[Projection] = []
        self.claims: list[int] = []
        self.accepts = 0
        self.queue_full = queue_full
        self.block_cancelled = block_cancelled
        self.block_claims = block_claims
        self.fail_running = fail_running
        self.claiming = 0
        self.fail_main = fail_main
        self.block_main = block_main
        self.block_solids = block_solids
        self.fail_solids = fail_solids

    @activity.defn(name="cached_piece")
    async def cached_piece(self, req: PieceRequest) -> PieceResult | None:
        return None

    @activity.defn(name="prepare")
    async def prepare(self, req: PieceRequest) -> PrepareResult:
        self.calls.append("prepare")
        return PrepareResult(
            version="v1",
            scad=f"models/{req.slug}/model.scad",
            library_path=[],
            schema_cache="cache/x",
            geometry_key=self.geometry_key,
            colours=["#FF0000"] if self.geometry_key else [],
        )

    @activity.defn(name="reuse_geometry")
    async def reuse_geometry(
        self, req: PieceRequest, prepared: PrepareResult
    ) -> RenderMainResult | None:
        self.calls.append("reuse_geometry")
        if self.reuse == "fail":
            raise ApplicationError("the index went away", non_retryable=True)
        if self.reuse == "flaky":
            raise ApplicationError("the source layout is unreadable")
        return RenderMainResult(log_tail=["reused"]) if self.reuse == "hit" else None

    @activity.defn(name="render_main")
    async def render_main(self, req: PieceRequest, prepared: PrepareResult) -> RenderMainResult:
        self.calls.append("render_main")
        if self.block_main is not None:
            await self.block_main.wait()
        if self.fail_main:
            raise ApplicationError(
                "openscad exited with 1",
                Failure(error="openscad exited with 1", log_tail=["ERROR: boom"]),
                type="OpenSCADError",
                non_retryable=True,
            )
        return RenderMainResult(
            plates=1,
            log_tail=["fine"],
            diagnostics=[],
            diagnostics_dropped=0,
            notes=[],
            missing_files=[],
        )

    @activity.defn(name="render_solids")
    async def render_solids(
        self, req: PieceRequest, prepared: PrepareResult, main: RenderMainResult
    ) -> None:
        self.calls.append("render_solids")
        if self.block_solids is not None:
            await self.block_solids.wait()
        if self.fail_solids:
            # What a BadZipFile looks like once its retries are spent (#952).
            raise ApplicationError("File is not a zip file", type="BadZipFile", non_retryable=True)

    @activity.defn(name="finish_piece")
    async def finish_piece(
        self, req: PieceRequest, prepared: PrepareResult, main: RenderMainResult
    ) -> PieceResult:
        self.calls.append("finish_piece")
        self.finished_keys.append(prepared.geometry_key)
        return PieceResult(
            result=JobResult(
                model_3mf=f"blobs/{req.piece_key}/model.3mf",
                preview_glb=f"blobs/{req.piece_key}/preview.glb",
                parts=[PartInfo(name="Color 1", colour="#FF0000", extruder=1, watertight=True)],
                bbox_mm=BoundingBox(min=(0, 0, 0), max=(1, 1, 1), size=(1, 1, 1)),
                plate_writer=PLATE_WRITER,
            ),
            log_tail=main.log_tail,
        )

    @activity.defn(name="project")
    async def project(self, projection: Projection) -> bool:
        self.projections.append(projection)
        if projection.state == "running" and self.fail_running is not None:
            await self.fail_running.wait()
            raise ApplicationError("the database went away", non_retryable=True)
        if projection.state == "cancelled" and self.block_cancelled is not None:
            await self.block_cancelled.wait()
        return projection.job_id not in self.settled_rows

    @activity.defn(name=ACCEPT_ACTIVITY)
    async def render_accept(self, accept: AcceptRender) -> Job:
        """The row, as the real one inserts it; the job id is the workflow id's tail,
        so a test that names its workflow `render-<job id>` knows the job's id."""
        self.accepts += 1
        if self.queue_full is not None:
            raise ApplicationError(
                "the render queue is full", self.queue_full, type=QUEUE_FULL, non_retryable=True
            )
        start = accept.start
        return Job(
            id=accept.workflow_id.removeprefix("render-"),
            slug=start.slug,
            params=start.params,
            inputs=start.inputs,
            model_version=start.model_version,
            created_at=datetime.now(UTC),
        )

    @activity.defn(name=CLAIMS_ACTIVITY)
    async def render_claims(self, job_id: str, claims: int) -> None:
        self.claiming += 1
        if self.block_claims is not None:
            await self.block_claims.wait()
        self.claims.append(claims)

    # The built-in pipeline's own activities (spec §5.3), as `FakeWorld` has them.
    @activity.defn(name="load_pipeline")
    async def load_pipeline(self, req: LoadRequest) -> LoadedPipeline:
        return await FakeWorld().load_pipeline(req)

    @activity.defn(name="pack")
    async def pack(self, req: PackRequest) -> Layout:
        return pack_layout(req)

    @activity.defn(name="write_output")
    async def write_output(self, req: OutputRequest) -> PipelineOutput:
        return fake_output(req)


def _job(revision: str | None = REVISION, **params: int) -> Job:
    return Job(
        id=uuid.uuid4().hex,
        slug="demo",
        params=dict(params),
        inputs={"params": dict(params)},
        model_version=revision,
        created_at=datetime.now(UTC),
    )


def _activities(acts: FakeActivities) -> list[Any]:
    return [
        acts.cached_piece,
        acts.prepare,
        acts.reuse_geometry,
        acts.render_main,
        acts.render_solids,
        acts.finish_piece,
        acts.project,
        acts.load_pipeline,
        acts.pack,
        acts.write_output,
        acts.render_accept,
        acts.render_claims,
    ]


def _worker(
    client: Client,
    queue: str,
    acts: FakeActivities,
    runner: WorkflowRunner | None = None,
    *,
    max_concurrent_activities: int = 100,
) -> Worker:
    worker = Worker(
        client,
        task_queue=queue,
        max_concurrent_activities=max_concurrent_activities,
        workflows=[TemplatePipeline, RenderPiece],
        workflow_runner=runner or SandboxedWorkflowRunner(),
        activities=_activities(acts),
    )
    if runner is not None:
        # A held activation (`_HoldsItsCommand`) is not a deadlock. `debug_mode`
        # would also turn the detector off, but it runs activations on the event
        # loop, which a held one would then block, test and all.
        assert worker._workflow_worker is not None
        worker._workflow_worker._deadlock_timeout_seconds = None
    return worker


class _HoldsItsCommand(WorkflowRunner):
    """The default runner, except that ``workflow_id``'s first activation that issues
    ``command`` (signalling another workflow, by default) hands its completion back to
    the server, command and all, only once ``release`` is set. What the test does
    meanwhile reaches the workflow while that command is in flight (#1590)."""

    def __init__(
        self, workflow_id: str, command: str = "signal_external_workflow_execution"
    ) -> None:
        self.inner = SandboxedWorkflowRunner()
        self.workflow_id = workflow_id
        self.command = command
        self.signalling = threading.Event()
        self.release = threading.Event()

    def prepare_workflow(self, defn: Any) -> None:
        self.inner.prepare_workflow(defn)

    def set_worker_level_failure_exception_types(self, types: Any) -> None:
        self.inner.set_worker_level_failure_exception_types(types)

    def create_instance(self, det: WorkflowInstanceDetails) -> WorkflowInstance:
        instance = self.inner.create_instance(det)
        if det.info.workflow_id != self.workflow_id:
            return instance
        runner = self

        class Held:
            def activate(self, act: WorkflowActivation) -> WorkflowActivationCompletion:
                completion = instance.activate(act)
                commands = completion.successful.commands
                if not runner.signalling.is_set() and any(
                    cast(Any, c).HasField(runner.command) for c in commands
                ):
                    runner.signalling.set()
                    runner.release.wait(30)
                return completion

            def __getattr__(self, name: str) -> Any:
                return getattr(instance, name)

        return cast(WorkflowInstance, Held())


async def _until_admitted(client: Client, workflow_id: str, update_id: str) -> None:
    """Until the server has admitted ``update_id`` on ``workflow_id``: it reaches the
    workflow in its next task, whatever that task also carries."""
    request = PollWorkflowExecutionUpdateRequest(
        namespace=client.namespace,
        update_ref=UpdateRef(
            workflow_execution=WorkflowExecution(workflow_id=workflow_id), update_id=update_id
        ),
        wait_policy=WaitPolicy(
            lifecycle_stage=UpdateWorkflowExecutionLifecycleStage.UPDATE_WORKFLOW_EXECUTION_LIFECYCLE_STAGE_ADMITTED
        ),
    )
    while True:
        try:
            await client.workflow_service.poll_workflow_execution_update(request)
            return
        except RPCError as error:
            if error.status != RPCStatusCode.NOT_FOUND:
                raise
        await asyncio.sleep(0.05)


async def _until_its_signal_is_answered(handle: WorkflowHandle[Any, Any]) -> None:
    """Until ``handle``'s workflow has run a task after its signal to another one
    completed: the signal's `await` has returned, so the job waits on the piece."""
    while True:
        names = [
            e.WhichOneof("attributes")
            async for e in handle.fetch_history_events()
            if e.WhichOneof("attributes") is not None
        ]
        done = "external_workflow_execution_signaled_event_attributes"
        if (
            done in names
            and "workflow_task_completed_event_attributes" in names[names.index(done) :]
        ):
            return
        await asyncio.sleep(0.05)


async def _until_the_piece_is_waited_on(client: Client, width: int) -> None:
    """Until a second job's `wait_for_me` has reached the piece."""
    piece = client.get_workflow_handle(
        f"piece-{piece_key('demo', REVISION, 'model.scad', {'width': width})}"
    )
    while not [
        e
        async for e in piece.fetch_history_events()
        if e.HasField("workflow_execution_signaled_event_attributes")
    ]:
        await asyncio.sleep(0.05)


async def test_a_default_render_runs_the_four_stages_and_projects_done() -> None:
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        acts = FakeActivities()
        async with _worker(client, queue, acts):
            job = _job(width=1)
            await client.execute_workflow(
                TemplatePipeline.run, start_of(job), id=f"render-{job.id}", task_queue=queue
            )
        assert acts.calls == ["prepare", "render_main", "render_solids", "finish_piece"]
        states = [p.state for p in acts.projections if p.state]
        assert states == ["running", "done"]
        assert acts.projections[-1].result is not None
        assert acts.projections[-1].blob_keys == [
            piece_key("demo", REVISION, "model.scad", {"width": 1})
        ]


async def test_a_piece_whose_geometry_is_reused_is_only_recoloured_and_finished() -> None:
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        acts = FakeActivities(geometry_key="g" * 64, reuse="hit")
        async with _worker(client, queue, acts):
            job = _job(width=1)
            await client.execute_workflow(
                TemplatePipeline.run, start_of(job), id=f"render-{job.id}", task_queue=queue
            )
        assert acts.calls == ["prepare", "reuse_geometry", "finish_piece"]
        # A recoloured piece is finished unrecorded: only a rendered one names the geometry.
        assert acts.finished_keys == [None]
        last = acts.projections[-1]
        assert last.state == "done" and last.log_tail == ["reused"]


async def test_a_geometry_miss_or_a_failed_reuse_renders_the_piece() -> None:
    """The reuse is a shortcut: when it fails, the piece is rendered, never failed."""
    for reuse in ("miss", "fail"):
        async with temporal_client() as client:
            queue = f"t-{uuid.uuid4().hex[:8]}"
            acts = FakeActivities(geometry_key="g" * 64, reuse=reuse)
            async with _worker(client, queue, acts):
                job = _job(width=1)
                await client.execute_workflow(
                    TemplatePipeline.run, start_of(job), id=f"render-{job.id}", task_queue=queue
                )
            assert acts.calls == [
                "prepare",
                "reuse_geometry",
                "render_main",
                "render_solids",
                "finish_piece",
            ], reuse
            assert acts.finished_keys == ["g" * 64], reuse
            assert acts.projections[-1].state == "done"


async def test_a_reuse_that_keeps_failing_gives_up_after_its_capped_attempts() -> None:
    """#3449: the reuse is only a shortcut, so a failure that will recur is tried
    `REUSE_RETRY`'s twice, not `RETRY`'s three times with backoff, before the render."""
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        acts = FakeActivities(geometry_key="g" * 64, reuse="flaky")
        async with _worker(client, queue, acts):
            job = _job(width=1)
            await client.execute_workflow(
                TemplatePipeline.run, start_of(job), id=f"render-{job.id}", task_queue=queue
            )
        assert acts.calls == [
            "prepare",
            "reuse_geometry",
            "reuse_geometry",
            "render_main",
            "render_solids",
            "finish_piece",
        ]
        assert acts.projections[-1].state == "done"


async def test_an_openscad_failure_projects_failed_with_the_log_tail() -> None:
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        acts = FakeActivities(fail_main=True)
        async with _worker(client, queue, acts):
            job = _job(width=999)
            await client.execute_workflow(
                TemplatePipeline.run, start_of(job), id=f"render-{job.id}", task_queue=queue
            )
        assert acts.projections[0].state == "running"
        last = acts.projections[-1]
        assert last.state == "failed" and last.failure is not None
        # The built-in pipeline's one piece: its error as it is, no file in front (§5.3).
        assert last.failure.error == "openscad exited with 1"
        assert last.failure.log_tail == ["ERROR: boom"]
        assert acts.calls == ["prepare", "render_main"]


async def test_a_failure_outside_openscad_names_its_stage_and_cause() -> None:
    """#952: not "ChildWorkflowError: Child Workflow execution failed"."""
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        acts = FakeActivities(fail_solids=True)
        async with _worker(client, queue, acts):
            job = _job(width=7)
            await client.execute_workflow(
                TemplatePipeline.run, job, id=f"render-{job.id}", task_queue=queue
            )
        last = acts.projections[-1]
        assert last.state == "failed" and last.failure is not None
        assert last.failure.error == (
            "building the per-colour solids failed: BadZipFile: File is not a zip file"
        )
        assert last.failure.log_tail == []


async def test_identical_pieces_render_once_across_two_jobs() -> None:
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        gate = asyncio.Event()
        acts = FakeActivities(block_solids=gate)
        async with _worker(client, queue, acts):
            a, b = _job(width=2), _job(width=2)
            ha = await client.start_workflow(
                TemplatePipeline.run, start_of(a), id=f"render-{a.id}", task_queue=queue
            )
            hb = await client.start_workflow(
                TemplatePipeline.run, start_of(b), id=f"render-{b.id}", task_queue=queue
            )
            while "render_solids" not in acts.calls:
                await asyncio.sleep(0.05)
            gate.set()
            await asyncio.gather(ha.result(), hb.result())
        assert acts.calls.count("render_main") == 1
        assert [p.state for p in acts.projections if p.state == "done"] == ["done", "done"]


async def test_two_revision_less_jobs_never_share_a_piece() -> None:
    """#642: a live source can change between them, so each renders its own."""
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        acts = FakeActivities()
        async with _worker(client, queue, acts):
            a, b = _job(revision=None, width=6), _job(revision=None, width=6)
            await asyncio.gather(
                client.execute_workflow(
                    TemplatePipeline.run, start_of(a), id=f"render-{a.id}", task_queue=queue
                ),
                client.execute_workflow(
                    TemplatePipeline.run, start_of(b), id=f"render-{b.id}", task_queue=queue
                ),
            )
        assert acts.calls.count("render_main") == 2
        keys = {p.job_id: p.blob_keys for p in acts.projections if p.state == "done"}
        assert keys == {
            job.id: [piece_key("demo", f"job:{job.id}", "model.scad", {"width": 6})]
            for job in (a, b)
        }


async def test_cancelling_one_parent_leaves_a_shared_piece_running() -> None:
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        gate = asyncio.Event()
        acts = FakeActivities(block_solids=gate)
        async with _worker(client, queue, acts):
            a, b = _job(width=3), _job(width=3)
            ha = await client.start_workflow(
                TemplatePipeline.run, start_of(a), id=f"render-{a.id}", task_queue=queue
            )
            while "render_solids" not in acts.calls:
                await asyncio.sleep(0.05)
            # A owns the piece; B only waits on it.
            hb = await client.start_workflow(
                TemplatePipeline.run, start_of(b), id=f"render-{b.id}", task_queue=queue
            )
            await _until_the_piece_is_waited_on(client, 3)
            await ha.cancel()
            with pytest.raises(WorkflowFailureError) as raised:
                await ha.result()
            assert isinstance(raised.value.cause, CancelledError)
            gate.set()
            await hb.result()
        assert acts.calls.count("render_main") == 1
        assert acts.calls.count("finish_piece") == 1
        cancelled = [p for p in acts.projections if p.job_id == a.id and p.state][-1]
        assert cancelled.state == "cancelled"
        # The job's own step says so too, not the "running" it was projected with.
        assert cancelled.steps is not None and cancelled.steps[0].state == "cancelled"
        assert [p.state for p in acts.projections if p.job_id == b.id and p.state][-1] == "done"


async def test_a_piece_cancelled_by_hand_fails_the_job_that_owns_it() -> None:
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        gate = asyncio.Event()
        acts = FakeActivities(block_solids=gate)
        async with _worker(client, queue, acts):
            job = _job(width=21)
            handle = await client.start_workflow(
                TemplatePipeline.run, start_of(job), id=f"render-{job.id}", task_queue=queue
            )
            try:
                while "render_solids" not in acts.calls:
                    await asyncio.sleep(0.05)
                # An operator cancels the piece itself, not the job that owns it.
                piece_id = f"piece-{piece_key('demo', REVISION, 'model.scad', {'width': 21})}"
                await client.get_workflow_handle(piece_id).cancel()
                # The job was not cancelled: it settles and completes, it does not re-raise.
                await asyncio.wait_for(handle.result(), timeout=30)
            finally:
                gate.set()
        states = [p.state for p in acts.projections if p.job_id == job.id and p.state]
        assert states[-1] == "failed"
        assert "cancelled" not in states


async def test_a_job_waiting_on_a_failing_piece_projects_the_failure() -> None:
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        gate = asyncio.Event()
        acts = FakeActivities(fail_main=True, block_main=gate)
        async with _worker(client, queue, acts):
            a, b = _job(width=6), _job(width=6)
            ha = await client.start_workflow(
                TemplatePipeline.run, start_of(a), id=f"render-{a.id}", task_queue=queue
            )
            while "render_main" not in acts.calls:
                await asyncio.sleep(0.05)
            hb = await client.start_workflow(
                TemplatePipeline.run, start_of(b), id=f"render-{b.id}", task_queue=queue
            )
            await _until_the_piece_is_waited_on(client, 6)
            gate.set()
            await asyncio.gather(ha.result(), hb.result())
        assert acts.calls.count("render_main") == 1
        last_b = [p for p in acts.projections if p.job_id == b.id and p.state][-1]
        assert last_b.state == "failed" and last_b.failure is not None
        assert last_b.failure.log_tail == ["ERROR: boom"]


async def test_cancelling_a_job_that_waits_on_another_jobs_piece_leaves_the_piece_running() -> None:
    """The second job only signalled the piece; the piece's signal back to it after
    the cancel fails and must not fail the piece."""
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        gate = asyncio.Event()
        acts = FakeActivities(block_solids=gate)
        async with _worker(client, queue, acts):
            a, b = _job(width=5), _job(width=5)
            ha = await client.start_workflow(
                TemplatePipeline.run, start_of(a), id=f"render-{a.id}", task_queue=queue
            )
            while "render_solids" not in acts.calls:
                await asyncio.sleep(0.05)
            hb = await client.start_workflow(
                TemplatePipeline.run, start_of(b), id=f"render-{b.id}", task_queue=queue
            )
            await _until_the_piece_is_waited_on(client, 5)
            await _until_its_signal_is_answered(hb)
            await hb.cancel()
            with pytest.raises(WorkflowFailureError) as raised:
                await hb.result()
            assert isinstance(raised.value.cause, CancelledError)
            gate.set()
            await ha.result()
        assert acts.calls.count("render_main") == 1
        assert [p.state for p in acts.projections if p.job_id == a.id and p.state][-1] == "done"
        assert [p.state for p in acts.projections if p.job_id == b.id and p.state][
            -1
        ] == "cancelled"


async def test_a_job_cancelled_while_its_signal_to_the_piece_is_in_flight_is_cancelled() -> None:
    """The SDK shields a signal in flight from the workflow's cancellation, and
    (temporalio 1.34) drops a cancel that lands before the signal resolves: the job
    then waited on the piece, and ended with its outcome as if never cancelled
    (#1590). The cancel lands in that window here every time."""
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        gate = asyncio.Event()
        acts = FakeActivities(block_solids=gate)
        a, b = _job(width=6), _job(width=6)
        runner = _HoldsItsCommand(f"render-{b.id}")
        async with _worker(client, queue, acts, runner):
            ha = await client.start_workflow(
                TemplatePipeline.run, a, id=f"render-{a.id}", task_queue=queue
            )
            while "render_solids" not in acts.calls:
                await asyncio.sleep(0.05)
            hb = await client.start_workflow(
                TemplatePipeline.run, b, id=f"render-{b.id}", task_queue=queue
            )
            try:
                assert await asyncio.to_thread(runner.signalling.wait, 30)
                await hb.cancel()  # recorded before the server sees the signal
            finally:
                runner.release.set()
            await _until_the_piece_is_waited_on(client, 6)
            with pytest.raises(WorkflowFailureError) as raised:
                await asyncio.wait_for(hb.result(), timeout=30)
            assert isinstance(raised.value.cause, CancelledError)
            gate.set()
            await ha.result()
        assert [p.state for p in acts.projections if p.job_id == a.id and p.state][-1] == "done"
        assert [p.state for p in acts.projections if p.job_id == b.id and p.state][
            -1
        ] == "cancelled"


async def _events(handle: WorkflowHandle[Any, Any], flag_2: bool) -> list[EventType.ValueType]:
    """The history's event types, once its workflow tasks are seen to have used workflow
    logic flag 2 as asked."""
    history = [e async for e in handle.fetch_history_events()]
    used = {
        flag
        for e in history
        if e.event_type == EventType.EVENT_TYPE_WORKFLOW_TASK_COMPLETED
        for flag in e.workflow_task_completed_event_attributes.sdk_metadata.lang_used_flags
    }
    assert (2 in used) is flag_2
    return [e.event_type for e in history]


def _no_task_failed(events: list[EventType.ValueType]) -> None:
    assert EventType.EVENT_TYPE_WORKFLOW_TASK_FAILED not in events
    assert EventType.EVENT_TYPE_WORKFLOW_TASK_TIMED_OUT not in events


@pytest.mark.parametrize("single_batch", [False, True], ids=["flag-2-off", "flag-2-on"])
async def test_a_job_cancelled_while_it_waits_on_anothers_piece_ends_cancelled(
    single_batch: bool,
) -> None:
    """#7377: the run's cancel reaches the `_piece` task that waits on another job's
    piece (the template awaits it), so the job ends cancelled while the piece still
    renders, with its wait's timer cancelled and no workflow task failed. Both values of
    workflow logic flag 2: a run recorded on temporalio 1.36 has it on."""
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        gate = asyncio.Event()
        acts = FakeActivities(block_solids=gate)
        worker = _worker(client, queue, acts)
        if single_batch:
            with_flag_2(worker)
        async with worker:
            a, b = _job(width=7), _job(width=7)
            ha = await client.start_workflow(
                TemplatePipeline.run, start_of(a), id=f"render-{a.id}", task_queue=queue
            )
            try:
                while "render_solids" not in acts.calls:
                    await asyncio.sleep(0.05)
                hb = await client.start_workflow(
                    TemplatePipeline.run, start_of(b), id=f"render-{b.id}", task_queue=queue
                )
                await _until_the_piece_is_waited_on(client, 7)
                await _until_its_signal_is_answered(hb)
                await hb.cancel()
                with pytest.raises(WorkflowFailureError) as raised:
                    await asyncio.wait_for(hb.result(), timeout=30)
                assert isinstance(raised.value.cause, CancelledError)
                assert not gate.is_set(), "the job ended only once the piece did"
            finally:
                gate.set()
            await ha.result()
        events = await _events(hb, single_batch)
        _no_task_failed(events)
        assert events.count(EventType.EVENT_TYPE_TIMER_STARTED) == 1
        assert events.count(EventType.EVENT_TYPE_TIMER_CANCELED) == 1
        assert events[-1] == EventType.EVENT_TYPE_WORKFLOW_EXECUTION_CANCELED
        assert acts.calls.count("render_main") == 1
        assert [p.state for p in acts.projections if p.job_id == a.id and p.state][-1] == "done"
        assert [p.state for p in acts.projections if p.job_id == b.id and p.state][
            -1
        ] == "cancelled"


@pytest.mark.parametrize("single_batch", [False, True], ids=["flag-2-off", "flag-2-on"])
async def test_a_job_whose_cancel_and_piece_outcome_arrive_together_ends_cancelled(
    single_batch: bool,
) -> None:
    """#7377: the cancel and the piece's `piece_finished` reach the waiting job in one
    workflow task. With workflow logic flag 2 on, `wait_condition` raises the cancel
    though its condition holds; with it off the wait returns and the template goes on
    until the cancel reaches it. The job ends cancelled either way, with no workflow task
    failed. The job's workflow task that starts the wait's timer is held until both have
    reached the server, so they arrive in its next task."""
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        gate = asyncio.Event()
        acts = FakeActivities(block_solids=gate)
        a, b = _job(width=8), _job(width=8)
        runner = _HoldsItsCommand(f"render-{b.id}", command="start_timer")
        worker = _worker(client, queue, acts, runner)
        if single_batch:
            with_flag_2(worker)
        async with worker:
            ha = await client.start_workflow(
                TemplatePipeline.run, start_of(a), id=f"render-{a.id}", task_queue=queue
            )
            try:
                while "render_solids" not in acts.calls:
                    await asyncio.sleep(0.05)
                hb = await client.start_workflow(
                    TemplatePipeline.run, start_of(b), id=f"render-{b.id}", task_queue=queue
                )
                assert await asyncio.to_thread(runner.signalling.wait, 30)
                await hb.cancel()
                gate.set()
                # A's piece told B (its `piece_finished` is on the server) before A ended.
                await asyncio.wait_for(ha.result(), timeout=30)
            finally:
                gate.set()
                runner.release.set()
            with pytest.raises(WorkflowFailureError) as raised:
                await asyncio.wait_for(hb.result(), timeout=30)
            assert isinstance(raised.value.cause, CancelledError)
        events = await _events(hb, single_batch)
        _no_task_failed(events)
        # Both reached B in the one task after the held one.
        held = events.index(EventType.EVENT_TYPE_TIMER_STARTED)
        next_task = events.index(EventType.EVENT_TYPE_WORKFLOW_TASK_STARTED, held)
        between = events[held:next_task]
        assert EventType.EVENT_TYPE_WORKFLOW_EXECUTION_CANCEL_REQUESTED in between
        assert EventType.EVENT_TYPE_WORKFLOW_EXECUTION_SIGNALED in between
        assert events[-1] == EventType.EVENT_TYPE_WORKFLOW_EXECUTION_CANCELED
        assert [p.state for p in acts.projections if p.job_id == a.id and p.state][-1] == "done"
        assert [p.state for p in acts.projections if p.job_id == b.id and p.state][
            -1
        ] == "cancelled"


async def test_a_piece_resumes_from_the_activity_it_was_on() -> None:
    """Worker dies after render_main: a new worker finishes without re-running it."""
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        gate = asyncio.Event()
        first = FakeActivities(block_solids=gate)
        job = _job(width=4)
        handle = None
        async with _worker(client, queue, first):
            handle = await client.start_workflow(
                TemplatePipeline.run, start_of(job), id=f"render-{job.id}", task_queue=queue
            )
            while "render_solids" not in first.calls:
                await asyncio.sleep(0.05)
        # first worker gone mid-solids; a second one picks the activity up
        second = FakeActivities()
        async with _worker(client, queue, second):
            assert handle is not None
            await handle.result()
        assert "render_main" not in second.calls
        assert second.calls == ["render_solids", "finish_piece"]


async def _decided_after_the_write(handle: WorkflowHandle[Any, Any]) -> bool:
    """Whether the run has taken its turn on a `project` write. The write is a local
    activity (#4199): its marker is written by the workflow task that ran it, as that
    task completes."""
    async for event in handle.fetch_history_events():
        if event.HasField("marker_recorded_event_attributes"):
            [meta] = event.marker_recorded_event_attributes.details["data"].payloads
            if json.loads(meta.data).get("activity_type") == "project":
                return True
    return False


async def test_an_unexpected_error_in_the_pipeline_projects_failed_and_closes_the_run() -> None:
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        acts = FakeActivities()
        async with _worker(client, queue, acts):
            job = _job(width=31)
            # Hand-authored inputs (spec §4.3): a `v` that is not a number fails the host,
            # before any template code runs.
            job.inputs = {"params": {"width": 31}, "v": "x"}
            handle = await client.start_workflow(
                TemplatePipeline.run, start_of(job), id=f"render-{job.id}", task_queue=queue
            )
            # Closed, not retried as a workflow task forever with the row at `running`.
            with pytest.raises(WorkflowFailureError):
                await asyncio.wait_for(handle.result(), timeout=30)
        last = [p for p in acts.projections if p.job_id == job.id and p.state][-1]
        assert last.state == "failed"
        assert last.failure is not None and last.failure.error.startswith("ValueError: ")
        assert last.steps is not None and last.steps[0].state == "failed"
        assert acts.calls == []


async def test_params_that_are_not_a_mapping_fail_the_default_pipeline_without_a_location() -> None:
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        acts = FakeActivities()
        async with _worker(client, queue, acts):
            job = _job(width=32)
            # `params` present but not a mapping: the pipeline's own error, so the run
            # completes with the job failed.
            job.inputs = {"params": None}
            await asyncio.wait_for(
                client.execute_workflow(
                    TemplatePipeline.run, job, id=f"render-{job.id}", task_queue=queue
                ),
                timeout=30,
            )
        last = [p for p in acts.projections if p.job_id == job.id and p.state][-1]
        assert last.state == "failed"
        assert last.failure is not None
        assert last.failure.error.startswith("TypeError: ")  # no line in code nobody wrote
        assert last.steps is not None and last.steps[0].state == "failed"
        assert acts.calls == []


async def test_a_job_with_a_slug_the_api_would_refuse_projects_failed_unrendered() -> None:
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        acts = FakeActivities()
        async with _worker(client, queue, acts):
            job = _job(width=1).model_copy(update={"slug": "../../etc"})
            await client.execute_workflow(
                TemplatePipeline.run, start_of(job), id=f"render-{job.id}", task_queue=queue
            )
        assert acts.calls == []
        last = acts.projections[-1]
        assert last.state == "failed" and last.failure is not None
        assert "../../etc" in last.failure.error


@workflow.defn(name="ReturnsAtOnce")
class _ReturnsAtOnce:
    @workflow.run
    async def run(self) -> None:
        return None


@workflow.defn(name="SignalsAnother")
class _SignalsAnother:
    @workflow.run
    async def run(self, target: str) -> bool:
        try:
            await workflow.get_external_workflow_handle(target).signal("anything")
        except FailureError as error:
            return _target_gone(error)
        return False


async def test_signalling_a_closed_or_unknown_workflow_is_recognised_as_gone() -> None:
    """#857: `_target_gone` names an SDK error type; a Temporal bump that renames it
    would turn a waiter's retry on a closed piece into a failed job."""
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        async with Worker(
            client,
            task_queue=queue,
            workflows=[_ReturnsAtOnce, _SignalsAnother],
            workflow_runner=UnsandboxedWorkflowRunner(),
        ):
            closed = f"closed-{uuid.uuid4().hex}"
            await client.execute_workflow(_ReturnsAtOnce.run, id=closed, task_queue=queue)
            for target in (closed, f"never-{uuid.uuid4().hex}"):
                assert await client.execute_workflow(
                    _SignalsAnother.run, target, id=f"signals-{uuid.uuid4().hex}", task_queue=queue
                )


async def test_a_second_accepted_coalesces_with_one_more_claim() -> None:
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        gate = asyncio.Event()
        acts = FakeActivities(block_main=gate)
        async with _worker(client, queue, acts):
            job = _job(width=50)
            wid = f"render-{job.id}"
            first = await start_render(client, queue, start_of(job), id=wid)
            second = await start_render(client, queue, start_of(job), id=wid)
            gate.set()
            await client.get_workflow_handle(wid).result()
        assert first.job is not None and not first.coalesced and first.job.claims == 1
        assert second.job is not None and second.coalesced and second.job.id == first.job.id
        assert second.job.claims == 2
        assert acts.accepts == 1 and acts.claims == [2]


async def test_a_request_coalesced_into_a_render_that_raises_gets_its_job() -> None:
    """The run waits for the coalesced request's `accepted` (in its claims write)
    before it fails, so the request is answered rather than refused as
    still-accepting and re-sent into a new run (review #1066 1.1)."""
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        claims, fail = asyncio.Event(), asyncio.Event()
        acts = FakeActivities(block_claims=claims, fail_running=fail)
        async with _worker(client, queue, acts):
            job = _job(width=uuid.uuid4().int % 10**9)
            wid = f"render-{job.id}"
            await start_render(client, queue, start_of(job), id=wid)
            second = asyncio.create_task(start_render(client, queue, start_of(job), id=wid))
            while not acts.claiming:
                await asyncio.sleep(0.05)
            fail.set()
            handle = client.get_workflow_handle(wid)
            # The `failed` write landed and the run has taken its turn on it.
            while not await _decided_after_the_write(handle):
                await asyncio.sleep(0.05)
            claims.set()
            answer = await asyncio.wait_for(second, timeout=30)
            with pytest.raises(WorkflowFailureError):
                await asyncio.wait_for(handle.result(), timeout=30)
        assert answer.job is not None and answer.coalesced and answer.job.claims == 2


async def test_accepted_after_the_render_raised_is_rejected_as_closing() -> None:
    """A request that reaches the run once its render has failed, while it waits for
    its handlers, is rejected, so it starts a fresh render rather than joining the
    failure (review #1066 (6) 1); rejected, it leaves no trace in the run's history, so
    its id is free for the next run (review #1066 (7) 1)."""
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        claims, fail = asyncio.Event(), asyncio.Event()
        acts = FakeActivities(block_claims=claims, fail_running=fail)
        async with _worker(client, queue, acts):
            job = _job(width=uuid.uuid4().int % 10**9)
            wid = f"render-{job.id}"
            await start_render(client, queue, start_of(job), id=wid)
            # A coalesced request in its claims write holds the failed run open.
            second = asyncio.create_task(start_render(client, queue, start_of(job), id=wid))
            while not acts.claiming:
                await asyncio.sleep(0.05)
            fail.set()
            handle = client.get_workflow_handle(wid)
            while not await _decided_after_the_write(handle):
                await asyncio.sleep(0.05)
            late = uuid.uuid4().hex
            with pytest.raises(WorkflowUpdateFailedError) as rejected:
                await asyncio.wait_for(
                    handle.execute_update(ACCEPTED_UPDATE, id=late, result_type=RenderAnswer),
                    timeout=30,
                )
            claims.set()
            await asyncio.wait_for(second, timeout=30)
            with pytest.raises(WorkflowFailureError):
                await asyncio.wait_for(handle.result(), timeout=30)
            ids = [
                e.workflow_execution_update_accepted_event_attributes.accepted_request.meta.update_id
                async for e in handle.fetch_history_events()
                if e.HasField("workflow_execution_update_accepted_event_attributes")
            ]
        assert isinstance(rejected.value.cause, ApplicationError)
        assert rejected.value.cause.type == CLOSING
        assert late not in ids
        assert acts.claims == [2]


async def test_release_of_one_of_two_claims_keeps_rendering() -> None:
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        gate = asyncio.Event()
        acts = FakeActivities(block_main=gate)
        async with _worker(client, queue, acts):
            job = _job(width=51)
            wid = f"render-{job.id}"
            await start_render(client, queue, start_of(job), id=wid)
            await start_render(client, queue, start_of(job), id=wid)
            handle = client.get_workflow_handle(wid)
            answer = await handle.execute_update(
                RELEASE_UPDATE, "superseded", result_type=ReleaseAnswer
            )
            gate.set()
            await handle.result()
        assert answer.cancelled is None
        assert acts.claims == [2, 1]
        assert [p.state for p in acts.projections if p.state][-1] == "done"


async def test_the_last_release_cancels_and_projects_cancelled_with_its_reason() -> None:
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        gate = asyncio.Event()
        acts = FakeActivities(block_solids=gate)
        async with _worker(client, queue, acts):
            job = _job(width=52)
            wid = f"render-{job.id}"
            await start_render(client, queue, start_of(job), id=wid)
            while "render_solids" not in acts.calls:
                await asyncio.sleep(0.05)
            handle = client.get_workflow_handle(wid)
            answer = await handle.execute_update(
                RELEASE_UPDATE, "superseded", result_type=ReleaseAnswer
            )
            # The run completes: a released job is an outcome, not a failure.
            await asyncio.wait_for(handle.result(), timeout=30)
            piece = client.get_workflow_handle(
                f"piece-{piece_key('demo', REVISION, 'model.scad', {'width': 52})}"
            )
            assert (await piece.describe()).status == WorkflowExecutionStatus.RUNNING
            gate.set()
            await piece.result()
        assert answer.cancelled is not None and answer.cancelled.state == "cancelled"
        last = [p for p in acts.projections if p.state][-1]
        assert last.state == "cancelled"
        assert last.failure is not None and last.failure.error == SUPERSEDED_ERROR


async def test_accepted_after_the_last_release_is_rejected_as_closing() -> None:
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        gate, projecting = asyncio.Event(), asyncio.Event()
        acts = FakeActivities(block_solids=gate, block_cancelled=projecting)
        async with _worker(client, queue, acts):
            job = _job(width=53)
            wid = f"render-{job.id}"
            await start_render(client, queue, start_of(job), id=wid)
            handle = client.get_workflow_handle(wid)
            # The release waits for the cancelled render to project (held here); an
            # `accepted` sent meanwhile reaches the same, closing, execution.
            release = asyncio.create_task(
                handle.execute_update(RELEASE_UPDATE, "cancelled", result_type=ReleaseAnswer)
            )
            while not [p for p in acts.projections if p.state == "cancelled"]:
                await asyncio.sleep(0.01)
            with pytest.raises(WorkflowUpdateFailedError) as rejected:
                await handle.execute_update(ACCEPTED_UPDATE, result_type=RenderAnswer)
            projecting.set()
            await release
            await handle.result()
            gate.set()
        assert isinstance(rejected.value.cause, ApplicationError)
        assert rejected.value.cause.type == CLOSING
        last = [p for p in acts.projections if p.state][-1]
        assert last.failure is not None and last.failure.error == CANCELLED_ERROR


async def test_a_full_queue_answers_queue_full_and_completes_the_execution() -> None:
    """Back-pressure, not a defect: the refused run closes completed, so it never
    counts as a failed workflow (review #1066 3.1)."""
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        acts = FakeActivities(queue_full=3)
        async with _worker(client, queue, acts):
            job = _job(width=54)
            wid = f"render-{job.id}"
            answer = await start_render(client, queue, start_of(job), id=wid)
            handle = client.get_workflow_handle(wid)
            await handle.result()
            described = await handle.describe()
        assert described.status == WorkflowExecutionStatus.COMPLETED
        assert answer.queue_full == 3 and answer.job is None
        assert acts.projections == [] and acts.calls == []


async def test_a_release_projects_cancelled_while_every_activity_slot_is_busy() -> None:
    """The worker's one activity slot holds the piece's openscad run (ABANDONed, so it
    goes on): the cancelled projection must not wait behind it (review I1)."""
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        gate = asyncio.Event()
        acts = FakeActivities(block_solids=gate)
        async with _worker(client, queue, acts, max_concurrent_activities=1):
            job = _job(width=uuid.uuid4().int % 10**9)
            wid = f"render-{job.id}"
            await start_render(client, queue, start_of(job), id=wid)
            while "render_solids" not in acts.calls:
                await asyncio.sleep(0.05)
            handle = client.get_workflow_handle(wid)
            try:
                answer = await asyncio.wait_for(
                    handle.execute_update(RELEASE_UPDATE, "superseded", result_type=ReleaseAnswer),
                    timeout=10,
                )
                await asyncio.wait_for(handle.result(), timeout=10)
            finally:
                gate.set()
        assert answer.cancelled is not None
        assert [p for p in acts.projections if p.state][-1].state == "cancelled"


async def test_a_job_input_from_an_older_build_still_renders() -> None:
    """An old API pod's start (a `Job`, its row already inserted) reaching the new
    build during a rolling deploy (review I2)."""
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        acts = FakeActivities()
        async with _worker(client, queue, acts):
            job = _job(width=uuid.uuid4().int % 10**9)
            await client.execute_workflow(
                TemplatePipeline.run,
                job,
                id=f"render-{job.id}",
                task_queue=queue,
            )
        assert acts.accepts == 0
        last = [p for p in acts.projections if p.state][-1]
        assert last.state == "done" and last.job_id == job.id


async def test_an_older_builds_start_for_a_row_already_cancelled_renders_nothing() -> None:
    """#603: an older build's API commits the row, then starts `render-<job id>`. A
    release on a newer replica in between cancels the row and finds no workflow to
    cancel, so the run starts for a cancelled row: it stops at its first step instead
    of rendering in full."""
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        job = _job(width=uuid.uuid4().int % 10**9)
        acts = FakeActivities(settled_rows=frozenset({job.id}))
        async with _worker(client, queue, acts):
            await client.execute_workflow(
                TemplatePipeline.run,
                job,
                id=f"render-{job.id}",
                task_queue=queue,
            )
        assert acts.calls == []
        assert [p.state for p in acts.projections] == ["running"]


class _HeldLoad(FakeActivities):
    """`load_pipeline` past the first ``free`` calls waits for ``loaded``."""

    def __init__(self, *, free: int, **kwargs: Any) -> None:
        super().__init__(**kwargs)
        self.free = free
        self.loading = asyncio.Event()
        self.loaded = asyncio.Event()

    @activity.defn(name="load_pipeline")
    async def load_pipeline(self, req: LoadRequest) -> LoadedPipeline:
        self.free -= 1
        if self.free < 0:
            self.loading.set()
            await self.loaded.wait()
        return await FakeWorld().load_pipeline(req)


class _HeldRunning(_HeldLoad):
    """The `running` projection waits for ``written``; `load_pipeline` is held too, so
    no activity completes while the release's workflow task runs."""

    def __init__(self, **kwargs: Any) -> None:
        super().__init__(free=0, **kwargs)
        self.writing = asyncio.Event()
        self.written = asyncio.Event()

    @activity.defn(name="project")
    async def project(self, projection: Projection) -> bool:
        if projection.state == "running":
            self.writing.set()
            await self.written.wait()
        return await super().project(projection)


async def test_a_release_right_after_the_start_cancels_the_job() -> None:
    """The release is sent while the job's first projection is being written. That
    write is a local activity (#4199), so Temporal holds the Update until the workflow
    task running it completes; the release then cancels the job, not nothing."""
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        gate = asyncio.Event()
        acts = _HeldRunning(block_main=gate)
        async with _worker(client, queue, acts):
            job = _job(width=uuid.uuid4().int % 10**9)
            wid = f"render-{job.id}"
            await start_render(client, queue, start_of(job), id=wid)
            handle = client.get_workflow_handle(wid)
            try:
                await asyncio.wait_for(acts.writing.wait(), timeout=10)
                release = asyncio.create_task(
                    handle.execute_update(RELEASE_UPDATE, "cancelled", result_type=ReleaseAnswer)
                )
                await asyncio.sleep(0.5)
                acts.written.set()
                answer = await asyncio.wait_for(release, timeout=10)
                await asyncio.wait_for(handle.result(), timeout=10)
            finally:
                acts.written.set()
                acts.loaded.set()
                gate.set()
        assert answer.cancelled is not None
        last = [p for p in acts.projections if p.state][-1]
        assert last.state == "cancelled" and last.failure is not None
        assert last.failure.error == CANCELLED_ERROR


def _workflows_only(client: Client, queue: str, acts: FakeActivities) -> Worker:
    """Workflow tasks and their local activities only: `_activities_only` runs the rest,
    so this one can stop while an activity is held."""
    return Worker(
        client,
        task_queue=queue,
        workflows=[TemplatePipeline, RenderPiece],
        activities=_activities(acts),
        no_remote_activities=True,
    )


def _activities_only(client: Client, queue: str, acts: FakeActivities) -> Worker:
    return Worker(
        client, task_queue=queue, activities=_activities(acts), max_concurrent_activities=100
    )


async def _until_loaded(handle: WorkflowHandle[Any, Any]) -> None:
    """Until ``handle``'s history records its `load_pipeline` complete."""
    while True:
        scheduled = {
            e.event_id
            async for e in handle.fetch_history_events()
            if e.HasField("activity_task_scheduled_event_attributes")
            and e.activity_task_scheduled_event_attributes.activity_type.name == "load_pipeline"
        }
        if [
            e
            async for e in handle.fetch_history_events()
            if e.HasField("activity_task_completed_event_attributes")
            and e.activity_task_completed_event_attributes.scheduled_event_id in scheduled
        ]:
            return
        await asyncio.sleep(0.05)


async def _release_with_its_piece(
    client: Client, queue: str, acts: _HeldLoad, workflow_id: str
) -> ReleaseAnswer:
    """The last release reaching ``workflow_id`` in the same task as its loaded
    pipeline, which goes on to start (or join) its piece in that task, as in CI run
    37598763836: with no workflow worker, the release is admitted and `load_pipeline`
    completes; the next worker's first task carries both. Answered once the job is
    cancelled; the bound only stops a hang."""
    handle = client.get_workflow_handle(workflow_id)
    update_id = uuid.uuid4().hex
    release = asyncio.create_task(
        handle.execute_update(
            RELEASE_UPDATE,
            "superseded",
            id=update_id,
            result_type=ReleaseAnswer,
            rpc_timeout=timedelta(seconds=RELEASE_HANG_BOUND),
        )
    )
    await _until_admitted(client, workflow_id, update_id)
    acts.loaded.set()
    await _until_loaded(handle)
    async with _workflows_only(client, queue, acts):
        answer: ReleaseAnswer = await asyncio.wait_for(release, timeout=RELEASE_HANG_BOUND)
        return answer


#: How long a release may take before the test calls it hung: the job's piece is held
#: for good, so a release that waits on it never answers.
RELEASE_HANG_BOUND = 60.0


async def test_a_release_while_the_jobs_piece_starts_cancels_the_job() -> None:
    """The release lands in the task that starts the job's piece child: temporalio
    shields that start from the cancel, as it does a signal (#1590), so the job went on
    and waited on the piece to its end; it is cancelled, the piece left to run (CI run
    37598763836)."""
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        gate = asyncio.Event()
        acts = _HeldLoad(free=0, block_main=gate)
        job = _job(width=uuid.uuid4().int % 10**9)
        wid = f"render-{job.id}"
        async with _activities_only(client, queue, acts):
            try:
                async with _workflows_only(client, queue, acts):
                    await start_render(client, queue, start_of(job), id=wid)
                    await acts.loading.wait()
                answer = await _release_with_its_piece(client, queue, acts, wid)
                piece_held = not gate.is_set()
            finally:
                gate.set()
        assert answer.cancelled is not None and answer.cancelled.state == "cancelled"
        assert piece_held
        last = [p for p in acts.projections if p.job_id == job.id and p.state][-1]
        assert last.state == "cancelled"


async def test_a_release_while_the_job_joins_anothers_piece_cancels_the_job() -> None:
    """The same for a job whose piece another job already runs: its start is refused
    and it signals `wait_for_me` to join, which #1590's guard checked only for the
    workflow's own cancel."""
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        gate = asyncio.Event()
        acts = _HeldLoad(free=1, block_main=gate)
        width = uuid.uuid4().int % 10**9
        a, b = _job(width=width), _job(width=width)
        wid = f"render-{b.id}"
        async with _activities_only(client, queue, acts):
            try:
                async with _workflows_only(client, queue, acts):
                    await start_render(client, queue, start_of(a), id=f"render-{a.id}")
                    while "render_main" not in acts.calls:
                        await asyncio.sleep(0.05)
                    await start_render(client, queue, start_of(b), id=wid)
                    await acts.loading.wait()
                answer = await _release_with_its_piece(client, queue, acts, wid)
                piece_held = not gate.is_set()
            finally:
                gate.set()
        assert answer.cancelled is not None and answer.cancelled.state == "cancelled"
        assert piece_held
        last = [p for p in acts.projections if p.job_id == b.id and p.state][-1]
        assert last.state == "cancelled"
