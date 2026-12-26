"""RenderService: submit as update-with-start (#1053), supersede as the `release`
Update, over a dev server and a real projection, with the openscad activities faked."""

from __future__ import annotations

import asyncio
import logging
import math
import threading
import time
import uuid
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager, suppress
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from functools import partial
from typing import Any, Literal, NoReturn
from unittest import mock

import httpx
import psycopg
import pytest
from opentelemetry import trace
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter
from temporalio import activity
from temporalio.api.enums.v1 import EventType, IndexedValueType
from temporalio.api.operatorservice.v1 import AddSearchAttributesRequest
from temporalio.client import (
    Client,
    WorkflowExecutionStatus,
    WorkflowFailureError,
    WorkflowHandle,
    WorkflowHistory,
    WorkflowUpdateFailedError,
)
from temporalio.exceptions import ApplicationError, TimeoutType
from temporalio.exceptions import TimeoutError as TemporalTimeoutError
from temporalio.service import RPCError, RPCStatusCode
from temporalio.worker import Replayer, Worker

from scadbuddy.auth.service_credentials import ServiceAuth
from scadbuddy.core.config import load_config
from scadbuddy.core.metrics import Metrics
from scadbuddy.core.paths import DataPaths
from scadbuddy.core.pg_events import PgNotifyEventBus
from scadbuddy.core.pg_listener import PgListener
from scadbuddy.core.problems import ApiError
from scadbuddy.core.tracing import use_traceparent
from scadbuddy.crud import render as crud_render_module
from scadbuddy.crud.client import CrudSyncClient, CrudUnavailableError
from scadbuddy.crud.guard import CRUD_HEADERS
from scadbuddy.crud.render import ACCEPT_BUDGET, RemoteJobProjection
from scadbuddy.library.assets import AssetStore
from scadbuddy.render import submit as submit_module
from scadbuddy.render.job_models import (
    CANCELLED_ERROR,
    SUPERSEDED_ERROR,
    Job,
    JobNotFoundError,
    JobState,
    QueueFullError,
    now,
    render_key,
)
from scadbuddy.render.jobs import INITIAL_RENDER_ESTIMATE, SnapshotUnavailableError
from scadbuddy.render.projection import (
    CLOSED_ERROR,
    JobProjection,
    run_closed,
    workflow_id_for,
    workflow_id_for_key,
)
from scadbuddy.render.schema import ParamValue
from scadbuddy.render.submit import MAX_WORKFLOW_INPUT_BYTES, RPC_TIMEOUT, RenderService
from scadbuddy.store import BlobRefs
from scadbuddy.store.local import LocalBlobStore
from scadbuddy.workflows import commands as commands_module
from scadbuddy.workflows.activities import RenderActivities, WorkerDeps
from scadbuddy.workflows.commands import (
    CommandClosedError,
    CommandClosingError,
    CommandResendError,
    CommandStillAcceptingError,
    TemporalBusyError,
    TemporalRefusedError,
    TemporalUnavailableError,
    execution_gone,
    temporal_failure,
)
from scadbuddy.workflows.models import (
    ACCEPT_ACTIVITY,
    ACCEPT_TRANSIENT,
    CLAIMS_ACTIVITY,
    RELEASE_UPDATE,
    RENDER_UNSTARTABLE,
    AcceptRender,
    LoadedPipeline,
    LoadRequest,
    MigrateRequest,
    MigrateResult,
    Projection,
    ReleaseAnswer,
    RenderAnswer,
)
from scadbuddy.workflows.pipelines import (
    ACCEPT_RETRY,
    KIND,
    MIGRATE_EXECUTION_TIMEOUT,
    PREVIEW_TRANSFER,
    SHORT,
    STATUS,
    SUBJECT,
    RenderPiece,
    RenderPreview,
    TemplatePipeline,
)
from tests.crud.crud_support import FixedToken, served_render_jobs
from tests.support.metrics import sample_value
from tests.support.pipelines import FakeWorld
from tests.support.renders import legacy_row, namespace_not_found
from tests.support.temporal import single_batch as with_flag_2
from tests.support.temporal import temporal_client
from tests.support.waits import until
from tests.test_template_pipeline import NEVER_YIELDS
from tests.test_workflows import FakeActivities, _worker

pytestmark = [pytest.mark.requires_postgres, pytest.mark.requires_temporal]

SLUG = "demo"
#: How long a submit that should return at once may take before the test calls it hung.
SUBMIT_HANG_BOUND = 120


class ProjectingActivities(FakeActivities):
    """The fakes, but the row's writes are the real activities': `render_accept`,
    `render_claims` and `project`. ``hold_running`` keeps a job pending (its `running`
    projection waits for it). That write is a local activity (#4199), so it also holds
    every Update to the run, a joining request's included, until the SDK heartbeats
    the workflow task; ``hold_load`` keeps a job open without that (its
    `load_pipeline` waits)."""

    def __init__(
        self,
        deps: WorkerDeps,
        *,
        hold_running: asyncio.Event | None = None,
        hold_load: asyncio.Event | None = None,
        **kwargs: Any,
    ) -> None:
        super().__init__(**kwargs)
        self._real = RenderActivities(deps)
        self.hold_running = hold_running
        self.hold_load = hold_load

    @activity.defn(name="load_pipeline")
    async def load_pipeline(self, req: LoadRequest) -> LoadedPipeline:
        if self.hold_load is not None:
            await self.hold_load.wait()
        return await super().load_pipeline(req)

    @activity.defn(name=ACCEPT_ACTIVITY)
    async def render_accept(self, accept: AcceptRender) -> Job:
        self.accepts += 1
        return await self._real.render_accept(accept)

    @activity.defn(name=CLAIMS_ACTIVITY)
    async def render_claims(self, job_id: str, claims: int) -> None:
        self.claims.append(claims)
        await self._real.render_claims(job_id, claims)

    @activity.defn(name="project")
    async def project(self, projection: Projection) -> bool:
        if projection.state == "running" and self.hold_running is not None:
            await self.hold_running.wait()
        await super().project(projection)
        return await self._real.project(projection)


#: The labels of a render submit's series (#2294).
RENDER = {"kind": "render"}


def _sample(metrics: Metrics, name: str, labels: dict[str, str] | None = None) -> float:
    return sample_value(metrics.registry, name, labels) or 0.0


def _settle_failed(metrics: Metrics, settle_pass: str) -> float:
    sample = "scadbuddy_render_settle_failed_total"
    return sample_value(metrics.registry, sample, {"pass": settle_pass}) or 0.0


def _settle_errors(metrics: Metrics, settle_pass: str) -> float:
    sample = "scadbuddy_render_settle_errors_total"
    return sample_value(metrics.registry, sample, {"pass": settle_pass}) or 0.0


def _failed_jobs(metrics: Metrics) -> float:
    sample = "scadbuddy_render_jobs_finished_total"
    return sample_value(metrics.registry, sample, {"kind": "render", "outcome": "failed"}) or 0.0


def _w() -> int:
    """A width no other test renders: every test shares the session's Temporal, where
    `render-<render_key>` names one execution."""
    return uuid.uuid4().int % 10**9


#: How long `_settled` and `_until` wait before they call it stuck: a hang guard, not a
#: budget. A job that cannot settle (a release lost, say) is stuck at any bound; one
#: that can gets there once its writes land, however slow the host, and a test that
#: is its worker's first also waits out that worker's Temporal dev server starting.
WAIT_HANG_BOUND = 120.0


@pytest.fixture
def patient_release(monkeypatch: pytest.MonkeyPatch) -> None:
    """A test whose property needs the supersede's release to land gives it Temporal's
    time. The production bounds (`RPC_TIMEOUT` 5 s, `RELEASE_BOUND`, `SUBMIT_DEADLINE`)
    keep a submit under Envoy's 15 s, and a release past them is only a warning: an
    Update a loaded dev server had not admitted within 5 s was lost, so the old job never
    settled (CI run 37598763836). The tests of those bounds set their own."""
    monkeypatch.setattr(submit_module, "RPC_TIMEOUT", timedelta(seconds=60))
    monkeypatch.setattr(submit_module, "RELEASE_BOUND", 62.0)
    monkeypatch.setattr(submit_module, "SUBMIT_DEADLINE", 120.0)


async def _settled(projection: JobProjection, job_id: str, timeout: float = WAIT_HANG_BOUND) -> Job:
    async with asyncio.timeout(timeout):
        while True:
            job = await asyncio.to_thread(projection.read, job_id)
            if job.state in ("done", "failed", "cancelled"):
                return job
            await asyncio.sleep(0.05)


async def _pruned_until_settled(
    service: RenderService, projection: JobProjection, job_id: str
) -> Job:
    """Runs the prune until it settles the row (#8813): one pass skips a run that
    Visibility still lists as open after its terminate, and no later pass comes by
    itself. `WAIT_HANG_BOUND` is the hang guard."""
    async with asyncio.timeout(WAIT_HANG_BOUND):
        while True:
            await service.prune()
            job = await asyncio.to_thread(projection.read, job_id)
            if job.state in ("done", "failed", "cancelled"):
                return job
            await asyncio.sleep(0.2)


async def _until(acts: FakeActivities, call: str) -> None:
    await until(lambda: call in acts.calls, WAIT_HANG_BOUND, interval=0.05)


@pytest.fixture
async def projection(pg_conninfo: str) -> AsyncIterator[JobProjection]:
    bus = PgNotifyEventBus(pg_conninfo, listener=PgListener(pg_conninfo))
    store = JobProjection(pg_conninfo, pool_size=4, events=bus)
    await asyncio.to_thread(store.open)
    try:
        yield store
    finally:
        await asyncio.to_thread(store.close)


class _Clock:
    """The CRUD client's clock: the real one, moved on by `end_budget`."""

    def __init__(self) -> None:
        self.offset = 0.0

    def __call__(self) -> float:
        return time.monotonic() + self.offset

    def end_budget(self) -> None:
        """Spend the current call's retry budget, so the try in flight is its last.

        Every CRUD call through `deps` shares this clock: a call that is retrying at the
        same time loses its budget too. Use it only where no other call overlaps."""
        self.offset += 3600


@pytest.fixture
def clock() -> _Clock:
    return _Clock()


#: The try and outage bound of `deps` (#10697). The test's render CRUD server runs on a
#: thread that shares the GIL with the test: on a loaded runner one accept took past the
#: client's default try timeout, the activity ran again, and the test counted two
#: accepts. The accept names its own try (`crud/render.py` `ACCEPT_TIMEOUT`), so it takes
#: this bound too. A try that waits this long for its answer, and the budget in which a
#: later one may start (`ACCEPT_BUDGET`), end within the accept activity's
#: `pipelines.SHORT` (`test_a_patient_accept_ends_within_its_activity`).
PATIENT_BOUND = 50.0


def test_a_patient_accept_ends_within_its_activity() -> None:
    """Past that, Temporal runs the accept again, and a test counts two."""
    assert SHORT.total_seconds() > PATIENT_BOUND + ACCEPT_BUDGET


@asynccontextmanager
async def _worker_deps(
    projection: JobProjection, paths: DataPaths, clock: _Clock, **bounds: float
) -> AsyncIterator[WorkerDeps]:
    """The render worker's: its job rows through the API's CRUD routes on ``projection``
    (#5298), with the client's ``bounds``."""
    config = replace(load_config({}), data_dir=paths.root)
    async with served_render_jobs(projection, clock=clock, **bounds) as jobs:
        yield WorkerDeps(
            config=config,
            paths=paths,
            assets=AssetStore(paths.assets),
            blobs=LocalBlobStore(paths.blobs),
            refs=BlobRefs(projection.pool),
            projection=jobs,
        )


@pytest.fixture
async def deps(
    projection: JobProjection, paths: DataPaths, clock: _Clock
) -> AsyncIterator[WorkerDeps]:
    """The render worker's, with a try and an outage bound a loaded runner does not reach
    (`PATIENT_BOUND`)."""
    bounds = {
        "timeout": PATIENT_BOUND,
        "unavailable_budget": PATIENT_BOUND,
        "accept_bound": PATIENT_BOUND,
    }
    async with _worker_deps(projection, paths, clock, **bounds) as made:
        yield made


@pytest.fixture
async def prompt_deps(
    projection: JobProjection, paths: DataPaths, clock: _Clock
) -> AsyncIterator[WorkerDeps]:
    """The render worker's, on the client's default try timeout, giving up on an outage
    after a second: for the tests of a slow, unreachable or broken accept route."""
    async with _worker_deps(projection, paths, clock, unavailable_budget=1.0) as made:
        yield made


ServiceFactory = Callable[..., RenderService]


@pytest.fixture
def make_service(projection: JobProjection, deps: WorkerDeps) -> ServiceFactory:
    def make(client: Client, task_queue: str, **kwargs: Any) -> RenderService:
        config = kwargs.pop("config", deps.config)
        return RenderService(
            projection=projection,
            client=client,
            task_queue=task_queue,
            config=config,
            paths=deps.paths,
            metrics=Metrics(),
            **kwargs,
        )

    return make


async def test_a_submit_runs_as_render_of_its_key(
    make_service: ServiceFactory, deps: WorkerDeps, projection: JobProjection
) -> None:
    width = _w()
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        service = make_service(client, queue)
        async with _worker(client, queue, ProjectingActivities(deps)):
            job = await service.submit(SLUG, {"width": width})
            assert job.inputs == {"params": {"width": width}, "v": 0}
            key = render_key(SLUG, {"width": width}, None)
            await asyncio.wait_for(
                client.get_workflow_handle(workflow_id_for_key(key)).result(), timeout=30
            )
        await service.aclose()
        done = await asyncio.to_thread(projection.read, job.id)

    assert done.state == "done", done.error
    assert done.result is not None
    assert done.workflow_id == workflow_id_for_key(key) and done.workflow_run_id
    assert _sample(service.metrics, "scadbuddy_render_jobs_submitted_total", RENDER) == 1


async def test_an_identical_submit_joins_the_running_job_with_a_claim(
    make_service: ServiceFactory, deps: WorkerDeps, projection: JobProjection
) -> None:
    width = _w()
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        service = make_service(client, queue)
        gate = asyncio.Event()
        acts = ProjectingActivities(deps, block_main=gate)
        async with _worker(client, queue, acts):
            first = await service.submit(SLUG, {"width": width})
            await _until(acts, "render_main")
            # Running, not only pending: the open execution answers it (§4.5).
            second = await service.submit(SLUG, {"width": width})
            claims = (await asyncio.to_thread(projection.read, first.id)).claims
            gate.set()
            await _settled(projection, first.id)
        await service.aclose()

    assert second.id == first.id
    assert second.claims == 2 and claims == 2
    assert acts.accepts == 1
    assert _sample(service.metrics, "scadbuddy_render_jobs_coalesced_total", RENDER) == 1


async def test_a_submit_that_coalesces_keeps_the_first_submitters_inputs(
    make_service: ServiceFactory, deps: WorkerDeps, projection: JobProjection
) -> None:
    """The render is keyed on `params`, so a second submit with other UI state joins the
    open job, and the row keeps the inputs of the submission that made it (the route
    answers each caller with its own)."""
    width = _w()
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        service = make_service(client, queue)
        gate = asyncio.Event()
        acts = ProjectingActivities(deps, block_main=gate)
        lid = {"params": {"width": width}, "ui": {"tab": "lid"}, "v": 0}
        base = {"params": {"width": width}, "ui": {"tab": "base"}, "v": 0}
        async with _worker(client, queue, acts):
            first = await service.submit(SLUG, {"width": width}, inputs=lid)
            second = await service.submit(SLUG, {"width": width}, inputs=base)
            gate.set()
            await _settled(projection, first.id)
        await service.aclose()

    assert second.id == first.id
    assert (await asyncio.to_thread(projection.read, first.id)).inputs == lid


async def test_superseding_releases_the_old_execution_after_the_new_one_starts(
    make_service: ServiceFactory,
    deps: WorkerDeps,
    projection: JobProjection,
    patient_release: None,
) -> None:
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        service = make_service(client, queue)
        gate = asyncio.Event()
        acts = ProjectingActivities(deps, block_solids=gate)
        async with _worker(client, queue, acts):
            first = await service.submit(SLUG, {"width": _w()})
            await _until(acts, "render_solids")
            second = await service.submit(SLUG, {"width": _w()}, supersedes=first.id)
            # The release answers once the cancelled job is projected.
            cancelled = await asyncio.to_thread(projection.read, first.id)
            assert first.workflow_id is not None
            old = client.get_workflow_handle(first.workflow_id, run_id=first.workflow_run_id)
            await asyncio.wait_for(old.result(), timeout=30)
            gate.set()
            done = await _settled(projection, second.id)
        closed = (await old.describe()).status
        await service.aclose()

    assert cancelled.state == "cancelled" and cancelled.error == SUPERSEDED_ERROR
    assert closed == WorkflowExecutionStatus.COMPLETED
    assert done.state == "done", done.error
    assert _sample(service.metrics, "scadbuddy_render_jobs_submitted_total", RENDER) == 2


async def test_a_resent_supersede_releases_the_old_job_once(
    make_service: ServiceFactory,
    deps: WorkerDeps,
    projection: JobProjection,
    patient_release: None,
) -> None:
    """A submit re-sent with its key after a lost answer is the same request: the job it
    supersedes loses one claim, not two (review #1066 finding 1)."""
    width = _w()
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        service = make_service(client, queue)
        gate = asyncio.Event()
        async with _worker(client, queue, ProjectingActivities(deps, block_main=gate)):
            old = await service.submit(SLUG, {"width": width})
            assert (await service.submit(SLUG, {"width": width})).id == old.id
            request, params = uuid.uuid4().hex, {"width": _w()}
            first = await service.submit(SLUG, params, supersedes=old.id, request_id=request)
            again = await service.submit(SLUG, params, supersedes=old.id, request_id=request)
            kept = await asyncio.to_thread(projection.read, old.id)
            gate.set()
            await _settled(projection, old.id)
            await _settled(projection, first.id)
        await service.aclose()

    assert again.id == first.id
    assert kept.state in ("pending", "running") and kept.claims == 1


async def test_withdrawing_the_last_claim_cancels_the_render(
    make_service: ServiceFactory,
    deps: WorkerDeps,
    projection: JobProjection,
    patient_release: None,
) -> None:
    """#4968: a withdrawal sends `release` with `cancelled`; with no claim left the
    job is cancelled and its execution ends."""
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        service = make_service(client, queue)
        gate = asyncio.Event()
        async with _worker(client, queue, ProjectingActivities(deps, block_main=gate)):
            job = await service.submit(SLUG, {"width": _w()})
            # At once: the release may meet a workflow task that fails as an event lands
            # (`UnhandledCommand`), which Temporal answers `WorkflowNotReady`.
            withdrawn = await service.withdraw(job.id, request_id=uuid.uuid4().hex)
            assert job.workflow_id is not None
            handle = client.get_workflow_handle(job.workflow_id, run_id=job.workflow_run_id)
            await asyncio.wait_for(handle.result(), timeout=30)
            closed = (await handle.describe()).status
            gate.set()
        await service.aclose()

    assert (withdrawn.state, withdrawn.error, withdrawn.claims) == (
        "cancelled",
        CANCELLED_ERROR,
        0,
    )
    stored = await asyncio.to_thread(projection.read, job.id)
    assert (stored.state, stored.error) == ("cancelled", CANCELLED_ERROR)
    assert closed == WorkflowExecutionStatus.COMPLETED
    sample = {"kind": "render", "outcome": "cancelled"}
    assert _sample(service.metrics, "scadbuddy_render_jobs_finished_total", sample) == 1


async def test_withdrawing_one_of_two_claims_keeps_the_render(
    make_service: ServiceFactory,
    deps: WorkerDeps,
    projection: JobProjection,
    patient_release: None,
) -> None:
    """Another caller still waits on the job: the withdrawal takes one claim, and a
    re-send with the same key takes none more."""
    width = _w()
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        service = make_service(client, queue)
        gate = asyncio.Event()
        async with _worker(client, queue, ProjectingActivities(deps, block_main=gate)):
            job = await service.submit(SLUG, {"width": width})
            assert (await service.submit(SLUG, {"width": width})).id == job.id
            request = uuid.uuid4().hex
            kept = await service.withdraw(job.id, request_id=request)
            again = await service.withdraw(job.id, request_id=request)
            gate.set()
            done = await _settled(projection, job.id)
        await service.aclose()

    assert kept.state in ("pending", "running") and kept.claims == 1
    assert again.claims == 1
    assert done.state == "done", done.error


async def test_withdrawing_a_settled_job_answers_it_unchanged(
    make_service: ServiceFactory, deps: WorkerDeps, projection: JobProjection
) -> None:
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        service = make_service(client, queue)
        async with _worker(client, queue, ProjectingActivities(deps)):
            job = await service.submit(SLUG, {"width": _w()})
            done = await _settled(projection, job.id)
            assert job.workflow_id is not None
            handle = client.get_workflow_handle(job.workflow_id, run_id=job.workflow_run_id)
            await asyncio.wait_for(handle.result(), timeout=30)
            answer = await service.withdraw(job.id, request_id=uuid.uuid4().hex)
        await service.aclose()

    assert done.state == answer.state == "done"


async def test_a_release_blocked_in_the_workflow_does_not_hold_the_submit(
    make_service: ServiceFactory,
    deps: WorkerDeps,
    projection: JobProjection,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A release whose Update never answers -- a server that keeps answering polls
    with no outcome -- does not hold the submit: past `RELEASE_BOUND` it answers with
    the new job while the release still waits (review #1066 (8) 1), not only when the
    whole submit's deadline runs out, which is made too long to count here. Without
    the bound it would wait for good: no clock in the assertions, so a loaded host
    cannot fail it."""
    monkeypatch.setattr(submit_module, "RELEASE_BOUND", 1.0, raising=False)
    monkeypatch.setattr(submit_module, "SUBMIT_DEADLINE", 3600.0)
    waiting, abandoned = asyncio.Event(), asyncio.Event()
    execute_update = WorkflowHandle.execute_update

    async def unanswered(self: WorkflowHandle[Any, Any], update: Any, *args: Any, **kw: Any) -> Any:
        if update != RELEASE_UPDATE:
            return await execute_update(self, update, *args, **kw)
        waiting.set()
        try:
            await asyncio.Event().wait()
        except asyncio.CancelledError:
            abandoned.set()
            raise
        raise AssertionError("unreachable")

    # Only the release goes through `execute_update`: a submit's own start and join are
    # update-with-start (`_accepted`), which this does not touch.
    monkeypatch.setattr(WorkflowHandle, "execute_update", unanswered)
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        service = make_service(client, queue)
        gate = asyncio.Event()
        acts = ProjectingActivities(deps, block_main=gate)
        async with _worker(client, queue, acts):
            old = await service.submit(SLUG, {"width": _w()})
            # Only a hang stops here, however slow the host.
            async with asyncio.timeout(SUBMIT_HANG_BOUND):
                new = await service.submit(
                    SLUG, {"width": _w()}, supersedes=old.id, request_id=uuid.uuid4().hex
                )
            gave_up = abandoned.is_set()
            gate.set()
            await _settled(projection, old.id)
            await _settled(projection, new.id)
        await service.aclose()

    assert new.id != old.id
    # It answered once it gave up on the release, still waiting on its Update.
    assert waiting.is_set() and gave_up


def _classified(error: RPCError, id: str) -> NoReturn:
    """Raise ``error`` as `start_command` does: classified, the RPC error its cause."""
    failure = temporal_failure(error, id)
    assert failure is not None
    raise failure from error


def _aborted(id: str) -> NoReturn:
    """Raise as `start_command` does for an Update its closing execution aborted."""
    raise CommandClosingError(id) from RPCError(
        "workflow update was aborted by closing workflow", RPCStatusCode.NOT_FOUND, b""
    )


class _Described:
    """A client whose `describe` finds the execution, or answers NOT_FOUND."""

    def __init__(self, *, exists: bool) -> None:
        self.exists = exists

    def get_workflow_handle(self, *_: object, **__: object) -> _Described:
        return self

    async def describe(self, **__: object) -> None:
        if not self.exists:
            raise RPCError("workflow not found", RPCStatusCode.NOT_FOUND, b"")


@pytest.mark.parametrize(
    ("exists", "raised", "counted"),
    [
        (True, CommandStillAcceptingError, "scadbuddy_render_accept_pending_total"),
        (False, TemporalUnavailableError, "scadbuddy_render_store_errors_total"),
    ],
)
async def test_a_submit_is_answered_within_one_bound(
    make_service: ServiceFactory,
    monkeypatch: pytest.MonkeyPatch,
    exists: bool,
    raised: type[Exception],
    counted: str,
) -> None:
    """One deadline covers every Temporal call a submit makes (review #1066 (8) 1).
    Past it the request is still accepting when its execution exists, and Temporal
    unavailable when it cannot say: a client that never connected queued nothing."""

    async def hanging(*_: object, **__: Any) -> RenderAnswer:
        await asyncio.Event().wait()
        raise AssertionError("never answered")

    monkeypatch.setattr(submit_module, "start_command", hanging)
    monkeypatch.setattr(submit_module, "SUBMIT_DEADLINE", 0.5)
    service = make_service(_Described(exists=exists), f"t-{uuid.uuid4().hex[:8]}")
    async with asyncio.timeout(30):
        with pytest.raises(raised):
            await service.submit(SLUG, {"width": _w()})
    await service.aclose()

    assert (
        sample_value(
            service.metrics.registry,
            counted,
            {"operation": "start_workflow"} if not exists else {"kind": "render"},
        )
        == 1
    )


@pytest.mark.parametrize("code", [RPCStatusCode.DEADLINE_EXCEEDED, RPCStatusCode.CANCELLED])
@pytest.mark.parametrize(
    ("exists", "raised"),
    [(True, CommandStillAcceptingError), (False, TemporalUnavailableError)],
)
async def test_a_start_that_grpc_ended_is_answered_as_a_late_one(
    make_service: ServiceFactory,
    monkeypatch: pytest.MonkeyPatch,
    code: RPCStatusCode,
    exists: bool,
    raised: type[Exception],
) -> None:
    """gRPC ending the call says nothing of the start, which may have reached Temporal:
    still accepting when the execution exists, never "nothing was done" (review #1066
    (8) 2)."""

    async def ended(*_: object, **kwargs: Any) -> RenderAnswer:
        _classified(RPCError("ended", code, b""), kwargs["id"])

    monkeypatch.setattr(submit_module, "start_command", ended)
    service = make_service(_Described(exists=exists), "unused")
    with pytest.raises(raised) as error:
        await service.submit(SLUG, {"width": _w()})
    await service.aclose()

    assert isinstance(error.value.__cause__, RPCError)


async def test_superseding_the_same_render_answers_it_without_a_claim(
    make_service: ServiceFactory,
    deps: WorkerDeps,
    projection: JobProjection,
    patient_release: None,
) -> None:
    width = _w()
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        service = make_service(client, queue)
        gate = asyncio.Event()
        acts = ProjectingActivities(deps, block_main=gate)
        async with _worker(client, queue, acts):
            first = await service.submit(SLUG, {"width": width})
            again = await service.submit(SLUG, {"width": width}, supersedes=first.id)
            gate.set()
            await _settled(projection, first.id)
        await service.aclose()

    assert again.id == first.id
    assert acts.claims == []
    assert (await asyncio.to_thread(projection.read, first.id)).state == "done"


async def test_superseding_a_finished_job_still_submits(
    make_service: ServiceFactory,
    deps: WorkerDeps,
    projection: JobProjection,
    patient_release: None,
) -> None:
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        service = make_service(client, queue)
        async with _worker(client, queue, ProjectingActivities(deps)):
            first = await service.submit(SLUG, {"width": _w()})
            await _settled(projection, first.id)
            second = await service.submit(SLUG, {"width": _w()}, supersedes=first.id)
            done = await _settled(projection, second.id)
        await service.aclose()

    assert done.state == "done", done.error
    assert (await asyncio.to_thread(projection.read, first.id)).state == "done"


class _BrokenAccept(ProjectingActivities):
    """`render_accept` fails every attempt, as a SQL error the code does not expect."""

    @activity.defn(name=ACCEPT_ACTIVITY)
    async def render_accept(self, accept: AcceptRender) -> Job:
        self.accepts += 1
        raise RuntimeError("relation render_jobs has no column x")


async def test_an_accept_that_keeps_failing_is_answered_unstartable_within_the_deadline(
    make_service: ServiceFactory, deps: WorkerDeps
) -> None:
    """The first step's retries are bounded: past them the run completes and its
    Update answers the refusal, so the request gets an answer rather than looping on
    `command-still-accepting` with no row (review #1066 (10) 1)."""
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        service = make_service(client, queue)
        acts = _BrokenAccept(deps)
        params: dict[str, ParamValue] = {"width": _w()}
        async with _worker(client, queue, acts):
            began = time.monotonic()
            with pytest.raises(WorkflowUpdateFailedError) as refused:
                await service.submit(SLUG, params)
            took = time.monotonic() - began
            handle = client.get_workflow_handle(workflow_id_for_key(render_key(SLUG, params, None)))
            await asyncio.wait_for(handle.result(), timeout=30)
            described = await handle.describe()
        await service.aclose()

    assert took < submit_module.SUBMIT_DEADLINE
    assert described.status == WorkflowExecutionStatus.COMPLETED
    cause = refused.value.cause
    assert isinstance(cause, ApplicationError) and cause.type == RENDER_UNSTARTABLE
    assert acts.accepts == ACCEPT_RETRY.maximum_attempts


async def test_a_refused_submit_supersedes_nothing(
    make_service: ServiceFactory,
    deps: WorkerDeps,
    projection: JobProjection,
    spans: InMemorySpanExporter,
) -> None:
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        service = make_service(client, queue, config=replace(deps.config, render_queue_max=1))
        hold = asyncio.Event()
        acts = ProjectingActivities(deps, hold_running=hold)
        async with _worker(client, queue, acts):
            first = await service.submit(SLUG, {"width": _w()})
            # Another job waits, so the queue is full without the one superseded.
            _legacy(projection)
            with pytest.raises(QueueFullError) as refused:
                await service.submit(SLUG, {"width": _w()}, supersedes=first.id)
            waiting = await asyncio.to_thread(projection.read, first.id)
            hold.set()
            await _settled(projection, first.id)
        await service.aclose()

    # No render has finished yet: the initial estimate (#603).
    assert refused.value.depth == 1
    assert refused.value.retry_after == math.ceil(INITIAL_RENDER_ESTIMATE)
    assert waiting.state == "pending" and waiting.claims == 1
    assert _sample(service.metrics, "scadbuddy_render_jobs_rejected_total", RENDER) == 1
    # #1245: a full queue is the client's answer (429), not a failed span.
    _assert_refused_span(spans, "QueueFullError")


async def test_a_supersede_never_needs_a_slot_held_by_the_job_it_replaces(
    make_service: ServiceFactory,
    deps: WorkerDeps,
    projection: JobProjection,
    patient_release: None,
) -> None:
    """With the queue full of the caller's own stale preview, the request replacing it
    is accepted, and that preview is superseded (review #1066 (9) 3)."""
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        service = make_service(client, queue, config=replace(deps.config, render_queue_max=1))
        gate = asyncio.Event()
        acts = ProjectingActivities(deps, block_main=gate)
        async with _worker(client, queue, acts, max_concurrent_activities=1):
            # A running job holds the worker's one activity slot, so the next one's
            # `running` write waits for it, and that job stays pending.
            busy = await service.submit(SLUG, {"width": _w()})
            await _until(acts, "render_main")
            first = await service.submit(SLUG, {"width": _w()})
            second = await service.submit(SLUG, {"width": _w()}, supersedes=first.id)
            dropped = await _settled(projection, first.id)
            gate.set()
            done = await _settled(projection, second.id)
            await _settled(projection, busy.id)
        await service.aclose()

    assert (dropped.state, dropped.error) == ("cancelled", SUPERSEDED_ERROR)
    assert done.state == "done", done.error
    assert _sample(service.metrics, "scadbuddy_render_jobs_rejected_total", RENDER) == 0


async def test_a_request_answered_closing_and_resent_after_the_close_gets_a_fresh_job(
    make_service: ServiceFactory,
    deps: WorkerDeps,
    projection: JobProjection,
    monkeypatch: pytest.MonkeyPatch,
    patient_release: None,
) -> None:
    """A slider dragged from A to B and back: A's request reaches A's run while B's
    supersede is releasing it, and is answered still-accepting. Sent again with its key
    once the run has closed, it starts a fresh render of A, rather than being answered
    from the closed run (review #1066 (7) 1)."""
    monkeypatch.setattr(submit_module, "CLOSING_WAIT", 0.5)
    a = {"width": _w()}
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        service = make_service(client, queue)
        gate, projecting = asyncio.Event(), asyncio.Event()
        acts = ProjectingActivities(deps, block_main=gate, block_cancelled=projecting)
        async with _worker(client, queue, acts):
            first = await service.submit(SLUG, a, request_id=uuid.uuid4().hex)
            await _until(acts, "render_main")
            superseding = asyncio.create_task(
                service.submit(
                    SLUG, {"width": _w()}, supersedes=first.id, request_id=uuid.uuid4().hex
                )
            )
            # The release waits for the cancelled job to project (held here).
            async with asyncio.timeout(30):
                while not [
                    p for p in acts.projections if p.state == "cancelled" and p.job_id == first.id
                ]:
                    await asyncio.sleep(0.01)
            request = uuid.uuid4().hex
            with pytest.raises(CommandStillAcceptingError):
                await service.submit(SLUG, a, request_id=request)
            projecting.set()
            second = await asyncio.wait_for(superseding, timeout=30)
            assert first.workflow_id is not None
            await asyncio.wait_for(
                client.get_workflow_handle(
                    first.workflow_id, run_id=first.workflow_run_id
                ).result(),
                timeout=30,
            )
            again = await service.submit(SLUG, a, request_id=request)
            gate.set()
            await _settled(projection, again.id)
            await _settled(projection, second.id)
        await service.aclose()

    assert again.id != first.id and again.workflow_run_id != first.workflow_run_id
    assert (await asyncio.to_thread(projection.read, first.id)).state == "cancelled"


async def test_an_update_aborted_by_a_closing_execution_starts_again(
    make_service: ServiceFactory, monkeypatch: pytest.MonkeyPatch
) -> None:
    job = Job(id=uuid.uuid4().hex, slug=SLUG, created_at=now())
    calls: list[str] = []

    async def answering(*_: object, **kwargs: Any) -> RenderAnswer:
        calls.append(str(kwargs["id"]))
        if len(calls) == 1:
            _aborted(kwargs["id"])
        return RenderAnswer(job=job)

    monkeypatch.setattr(submit_module, "start_command", answering)
    async with temporal_client() as client:
        service = make_service(client, f"t-{uuid.uuid4().hex[:8]}")
        submitted = await service.submit(SLUG, {"width": _w()})
        await service.aclose()

    assert submitted.id == job.id and len(calls) == 2


async def test_an_update_aborted_twice_by_closing_executions_is_still_accepting(
    make_service: ServiceFactory, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Losing the closing race on both attempts is the other outcome of the same race
    as a `CLOSING` rejection: 503 still-accepting, never a configuration error (review
    #1066 (11) 1)."""
    monkeypatch.setattr(submit_module, "CLOSING_WAIT", 0.1)
    calls: list[str] = []

    async def aborting(*_: object, **kwargs: Any) -> RenderAnswer:
        calls.append(str(kwargs["id"]))
        _aborted(kwargs["id"])

    monkeypatch.setattr(submit_module, "start_command", aborting)
    async with temporal_client() as client:
        service = make_service(client, f"t-{uuid.uuid4().hex[:8]}")
        with pytest.raises(CommandStillAcceptingError):
            await service.submit(SLUG, {"width": _w()})
        await service.aclose()

    assert len(calls) == 2
    assert _sample(service.metrics, "scadbuddy_render_accept_pending_total", RENDER) == 1


class FakePreview:
    """`render_preview_png` by name, holding every call until released."""

    def __init__(self) -> None:
        self.calls = 0
        self.revisions: list[str | None] = []
        self.priorities: list[int | None] = []
        self.release = asyncio.Event()

    @activity.defn(name="render_preview_png")
    async def render_preview_png(self, slug: str, revision: str | None = None) -> bytes:
        self.calls += 1
        self.revisions.append(revision)
        self.priorities.append(activity.info().priority.priority_key)
        await self.release.wait()
        return PNG + slug.encode()


PNG = b"\x89PNG\r\n\x1a\n"


async def test_a_preview_renders_on_the_worker_and_one_slug_runs_once(
    make_service: ServiceFactory, deps: WorkerDeps
) -> None:
    registered = {
        getattr(fn, "__temporal_activity_definition").name for fn in RenderActivities(deps).all()
    }
    assert "render_preview_png" in registered

    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        service = make_service(client, queue)
        fake = FakePreview()
        async with Worker(
            client,
            task_queue=queue,
            workflows=[RenderPreview],
            activities=[fake.render_preview_png],
        ):
            both = asyncio.gather(
                service.render_preview(SLUG, 30.0), service.render_preview(SLUG, 30.0)
            )
            async with asyncio.timeout(30):
                while fake.calls == 0:
                    await asyncio.sleep(0.05)
            await asyncio.sleep(0.2)
            fake.release.set()
            pngs = await both
        await service.aclose()

    assert list(pngs) == [PNG + SLUG.encode()] * 2
    assert fake.calls == 1
    # #603 (M5): previews share the render queue, so a boot-time pass of them must not
    # hold user renders back. They run at a lower priority than a render's default.
    assert fake.priorities == [submit_module.PREVIEW_PRIORITY]
    assert submit_module.PREVIEW_PRIORITY > 3  # Temporal's default; higher numbers wait


async def test_a_local_preview_after_a_source_edit_does_not_join_the_older_run(
    make_service: ServiceFactory, paths: DataPaths
) -> None:
    """#903: on the local store the run's id names the source key, so a preview asked
    for after an edit starts its own run rather than taking the pre-edit image."""
    paths.model_dir(SLUG).mkdir(parents=True, exist_ok=True)
    paths.model_source(SLUG).write_text("cube(1);", encoding="utf-8")
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        service = make_service(client, queue)
        fake = FakePreview()
        async with Worker(
            client,
            task_queue=queue,
            workflows=[RenderPreview],
            activities=[fake.render_preview_png],
        ):
            before = asyncio.create_task(service.render_preview(SLUG, 30.0))
            try:
                async with asyncio.timeout(30):
                    while fake.calls == 0:
                        await asyncio.sleep(0.05)
                paths.model_source(SLUG).write_text("cube(2);", encoding="utf-8")
                after = asyncio.create_task(service.render_preview(SLUG, 30.0))
                with suppress(TimeoutError):
                    async with asyncio.timeout(5):
                        while fake.calls < 2:
                            await asyncio.sleep(0.05)
                calls = fake.calls
            finally:
                fake.release.set()
            await asyncio.gather(before, after)
        await service.aclose()

    assert calls == 2


class _Pinning:
    """`SnapshotStore.pin` as the API's: the slug's last commit, stored."""

    def __init__(self) -> None:
        self.pinned: list[tuple[str, str | None]] = []
        self.background: list[bool] = []

    async def pin(self, slug: str, revision: str | None, *, background: bool = False) -> str | None:
        self.pinned.append((slug, revision))
        self.background.append(background)
        return "b" * 40


async def test_a_preview_on_the_bambuddy_store_pins_the_last_commit_for_the_worker(
    make_service: ServiceFactory,
) -> None:
    """Final review C1: the worker renders the snapshot of the revision the API pinned,
    not a live source it does not have."""
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        service = make_service(client, queue)
        pinning = _Pinning()
        service.snapshots = pinning  # type: ignore[assignment]
        fake = FakePreview()
        fake.release.set()
        async with Worker(
            client,
            task_queue=queue,
            workflows=[RenderPreview],
            activities=[fake.render_preview_png],
        ):
            png = await service.render_preview(SLUG, 30.0)
        await service.aclose()

    assert png == PNG + SLUG.encode()
    assert pinning.pinned == [(SLUG, None)]
    # The preview pass's store stays off the interactive renders' bound (#1773).
    assert pinning.background == [True]
    assert fake.revisions == ["b" * 40]


class _SlowPin(_Pinning):
    """`SnapshotStore.pin` that takes ``seconds`` to store the snapshot."""

    def __init__(self, seconds: float) -> None:
        super().__init__()
        self.seconds = seconds

    async def pin(self, slug: str, revision: str | None, *, background: bool = False) -> str | None:
        await asyncio.sleep(self.seconds)
        return await super().pin(slug, revision, background=background)


async def test_a_previews_pin_counts_against_its_timeout(make_service: ServiceFactory) -> None:
    """#1430: the timeout counts from the start, the pin included. A pin that spent all
    of it starts no run (the scheduler tries again later), rather than waiting the
    whole timeout again on top."""
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        service = make_service(client, queue)
        service.snapshots = _SlowPin(0.3)  # type: ignore[assignment]
        # The bambuddy store adds `PREVIEW_TRANSFER`; this leaves 0.2 s in all.
        with pytest.raises(TimeoutError, match="whole preview timeout"):
            await service.render_preview(SLUG, 0.2 - PREVIEW_TRANSFER.total_seconds())
        with pytest.raises(RPCError):
            await client.get_workflow_handle(f"preview-{SLUG}-{'b' * 12}").describe()
        await service.aclose()


class _Revisions(_Pinning):
    """`SnapshotStore.pin` whose last commit moves: each call answers the next revision."""

    def __init__(self, *revisions: str) -> None:
        super().__init__()
        self.revisions = list(revisions)

    async def pin(self, slug: str, revision: str | None, *, background: bool = False) -> str | None:
        self.pinned.append((slug, revision))
        return self.revisions.pop(0)


async def test_a_preview_joins_only_a_run_of_the_same_revision(
    make_service: ServiceFactory,
) -> None:
    """#674 gate: a preview for a newer commit must not join a run still rendering an
    older one, or the scheduler stores the old image under the new source's key. Two
    calls at one revision still share one run."""
    old, new = "a" * 40, "c" * 40
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        service = make_service(client, queue)
        service.snapshots = _Revisions(old, new, new)  # type: ignore[assignment]
        fake = FakePreview()
        async with Worker(
            client,
            task_queue=queue,
            workflows=[RenderPreview],
            activities=[fake.render_preview_png],
        ):
            first = asyncio.create_task(service.render_preview(SLUG, 30.0))
            async with asyncio.timeout(30):
                while fake.calls == 0:
                    await asyncio.sleep(0.05)
            later = asyncio.gather(
                service.render_preview(SLUG, 30.0), service.render_preview(SLUG, 30.0)
            )
            async with asyncio.timeout(30):
                while fake.calls < 2:
                    await asyncio.sleep(0.05)
            await asyncio.sleep(0.2)
            fake.release.set()
            await first
            await later
            ids = {
                (await client.get_workflow_handle(f"preview-{SLUG}-{revision[:12]}").describe()).id
                for revision in (old, new)
            }
        await service.aclose()

    assert fake.calls == 2
    assert fake.revisions == [old, new]
    assert len(ids) == 2


class _NoCommit(_Pinning):
    """`SnapshotStore.pin` with no history, or a template with no commit yet."""

    async def pin(self, slug: str, revision: str | None, *, background: bool = False) -> str | None:
        self.pinned.append((slug, revision))
        return None


async def test_a_render_on_the_bambuddy_store_with_no_commit_to_pin_is_refused(
    make_service: ServiceFactory, projection: JobProjection
) -> None:
    """As for a preview: refused at submit, before a row or a workflow exists."""
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        service = make_service(client, queue)
        service.snapshots = _NoCommit()  # type: ignore[assignment]
        with pytest.raises(SnapshotUnavailableError, match=SLUG):
            await service.submit(SLUG, {"size": 1})
        await service.aclose()

    # No row, so no workflow: `submit` starts one only for the row it recorded.
    assert await asyncio.to_thread(projection.list_jobs) == []


async def test_a_preview_on_the_bambuddy_store_with_no_commit_to_pin_is_refused(
    make_service: ServiceFactory,
) -> None:
    """The worker has no live source to fall back to: a clear error, and no run."""
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        service = make_service(client, queue)
        service.snapshots = _NoCommit()  # type: ignore[assignment]
        fake = FakePreview()
        fake.release.set()
        async with Worker(
            client,
            task_queue=queue,
            workflows=[RenderPreview],
            activities=[fake.render_preview_png],
        ):
            with pytest.raises(SnapshotUnavailableError, match=SLUG):
                await service.render_preview(SLUG, 30.0)
        await service.aclose()

    assert fake.calls == 0


async def test_a_preview_past_its_timeout_stops_waiting_and_leaves_the_shared_run(
    make_service: ServiceFactory,
) -> None:
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        service = make_service(client, queue)
        fake = FakePreview()
        handle = client.get_workflow_handle(f"preview-{SLUG}")
        async with Worker(
            client,
            task_queue=queue,
            workflows=[RenderPreview],
            activities=[fake.render_preview_png],
        ):
            try:
                began = time.monotonic()
                with pytest.raises(TimeoutError):
                    await service.render_preview(SLUG, 0.5)
                waited = time.monotonic() - began
                # The caller gave up; the run it shared bounds itself (its memo'd
                # `preview_timeout`) and is still rendering for anyone who joins it.
                await asyncio.sleep(1.0)
                still = (await handle.describe()).status
                later = asyncio.create_task(service.render_preview(SLUG, 30.0))
                await asyncio.sleep(0.2)
                fake.release.set()
                png = await later
            finally:
                fake.release.set()
                with suppress(RPCError):
                    await handle.cancel()
        await service.aclose()

    assert waited < 5.0
    assert still == WorkflowExecutionStatus.RUNNING
    assert png == PNG + SLUG.encode()
    assert fake.calls == 1


class _Handle:
    """`get_workflow_handle`'s result, with `cancel` recorded or refused."""

    def __init__(self, workflow_id: str, cancelled: list[str], error: Exception | None) -> None:
        self.workflow_id, self.cancelled, self.error = workflow_id, cancelled, error

    async def cancel(self, **_: object) -> None:
        self.cancelled.append(self.workflow_id)
        if self.error is not None:
            raise self.error


def _spy_cancel(
    monkeypatch: pytest.MonkeyPatch, client: Client, error: Exception | None = None
) -> list[str]:
    cancelled: list[str] = []
    monkeypatch.setattr(
        client,
        "get_workflow_handle",
        lambda workflow_id, **_: _Handle(workflow_id, cancelled, error),
    )
    return cancelled


def _legacy(projection: JobProjection, kind: Literal["render", "arrange"] = "render") -> Job:
    """A pending row an older release inserted: its workflow `render-<id>`."""
    params: dict[str, ParamValue] = {"width": _w()}
    job = Job(id=uuid.uuid4().hex, slug=SLUG, params=params, created_at=now(), kind=kind)
    return legacy_row(projection, job)


async def test_deleting_its_model_cancels_a_legacy_row_whatever_claims_it_holds(
    make_service: ServiceFactory,
    projection: JobProjection,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """#2387: a delete does not wait out a legacy row other presses still claim."""
    old = _legacy(projection)
    with projection.pool.connection() as conn:
        conn.execute("UPDATE render_jobs SET claims = 3 WHERE id = %s", (old.id,))
    async with temporal_client() as client:
        service = make_service(client, f"t-{uuid.uuid4().hex[:8]}")
        cancelled = _spy_cancel(monkeypatch, client)
        await service.cancel_renders_of(SLUG)
        await service.aclose()

    assert cancelled == [workflow_id_for(old.id)]
    dropped = await asyncio.to_thread(projection.read, old.id)
    assert dropped.state == "cancelled"
    assert not await asyncio.to_thread(projection.has_unfinished, SLUG)


def test_an_arrange_the_api_settles_is_counted_as_arrange(
    make_service: ServiceFactory, projection: JobProjection
) -> None:
    """#2294, #2889: a superseded or failed arrange that the API side settles
    (``RenderService._settled``) counts under ``kind="arrange"``; the render series
    stay where they were."""
    service = make_service(None, "unused")
    arrange = _legacy(projection, kind="arrange")

    for outcome in ("superseded", "failed"):
        service._settled(arrange, outcome)

    sample = partial(sample_value, service.metrics.registry)
    for outcome in ("superseded", "failed"):
        labels = {"kind": "arrange", "outcome": outcome}
        assert sample("scadbuddy_render_jobs_finished_total", labels) == 1
        assert sample("scadbuddy_render_job_latency_seconds_count", labels) == 1
        rendered = {"kind": "render", "outcome": outcome}
        # Registered at zero by Metrics, so == 0 also catches a series never registered.
        assert sample("scadbuddy_render_jobs_finished_total", rendered) == 0
        assert sample("scadbuddy_render_job_latency_seconds_count", rendered) == 0


async def test_superseding_an_arrange_through_submit_counts_it_as_arrange(
    make_service: ServiceFactory,
    deps: WorkerDeps,
    projection: JobProjection,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """#3464: the public supersede path hands ``_settled`` the arrange row itself, so
    its supersede counts under ``kind="arrange"``, not as a render."""
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        service = make_service(client, queue)
        arrange = _legacy(projection, kind="arrange")
        _spy_cancel(monkeypatch, client)
        async with _worker(client, queue, ProjectingActivities(deps)):
            await service.submit(SLUG, {"width": _w()}, supersedes=arrange.id)
        await service.aclose()

    # The supersede itself, so the counts cannot pass by some other route to _settled.
    dropped = await asyncio.to_thread(projection.read, arrange.id)
    assert dropped is not None
    assert dropped.state == "cancelled" and dropped.error == SUPERSEDED_ERROR
    sample = partial(sample_value, service.metrics.registry)
    superseded = {"kind": "arrange", "outcome": "superseded"}
    assert sample("scadbuddy_render_jobs_finished_total", superseded) == 1
    assert sample("scadbuddy_render_job_latency_seconds_count", superseded) == 1
    as_render = {"kind": "render", "outcome": "superseded"}
    assert sample("scadbuddy_render_jobs_finished_total", as_render) == 0
    assert sample("scadbuddy_render_job_latency_seconds_count", as_render) == 0


async def test_an_arrange_the_reconciler_fails_is_counted_as_arrange(
    make_service: ServiceFactory, projection: JobProjection
) -> None:
    """#3464, #3487 review: the reconciler's fail path (``settle_closed``) hands
    ``_settled`` the arrange row itself, so its failure counts under
    ``kind="arrange"``, not as a render."""
    async with temporal_client() as client:
        service = make_service(client, f"t-{uuid.uuid4().hex[:8]}")
        orphan = _legacy(projection, kind="arrange")
        with psycopg.connect(projection.conninfo) as conn:
            conn.execute(
                "UPDATE render_jobs SET workflow_run_id = %s WHERE id = %s",
                (uuid.uuid4().hex, orphan.id),
            )
        _aged(projection, orphan.id)
        failed = await service.settle_closed()
        await service.aclose()

    assert failed == [orphan.id]
    stored = await asyncio.to_thread(projection.read, orphan.id)
    assert (stored.state, stored.error) == ("failed", CLOSED_ERROR)
    sample = partial(sample_value, service.metrics.registry)
    as_arrange = {"kind": "arrange", "outcome": "failed"}
    assert sample("scadbuddy_render_jobs_finished_total", as_arrange) == 1
    assert sample("scadbuddy_render_job_latency_seconds_count", as_arrange) == 1
    as_render = {"kind": "render", "outcome": "failed"}
    assert sample("scadbuddy_render_jobs_finished_total", as_render) == 0
    assert sample("scadbuddy_render_job_latency_seconds_count", as_render) == 0


async def test_superseding_a_legacy_row_cancels_its_workflow_the_old_way(
    make_service: ServiceFactory,
    deps: WorkerDeps,
    projection: JobProjection,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        service = make_service(client, queue)
        old = _legacy(projection)
        cancelled = _spy_cancel(monkeypatch, client)
        async with _worker(client, queue, ProjectingActivities(deps)):
            second = await service.submit(SLUG, {"width": _w()}, supersedes=old.id)
        await service.aclose()

    assert second.id != old.id
    assert cancelled == [workflow_id_for(old.id)]
    dropped = await asyncio.to_thread(projection.read, old.id)
    assert dropped.state == "cancelled" and dropped.error == SUPERSEDED_ERROR


SUBMIT_LOGGER = "scadbuddy.render.submit"
FOREIGN_LOGGER = "psycopg.pool"


def _foreign_warning() -> None:
    """Another logger's warning first, as psycopg.pool's was in #4943's CI run."""
    logging.getLogger(FOREIGN_LOGGER).warning("error connecting in %r: %s", "pool", "refused")


def _saw_foreign_warning(caplog: pytest.LogCaptureFixture) -> bool:
    """The foreign warning reached caplog, so the test still reproduces #4943."""
    return any(r.name == FOREIGN_LOGGER for r in caplog.records)


def _submit_warnings(caplog: pytest.LogCaptureFixture) -> list[logging.LogRecord]:
    """The submit logger's warnings only: caplog's handler hears every logger (#4943)."""
    return [r for r in caplog.records if r.name == SUBMIT_LOGGER and r.levelno == logging.WARNING]


async def test_a_legacy_cancel_that_fails_is_a_warning_and_the_supersede_still_succeeds(
    make_service: ServiceFactory,
    deps: WorkerDeps,
    projection: JobProjection,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        service = make_service(client, queue)
        old = _legacy(projection)
        _spy_cancel(monkeypatch, client, RPCError("unavailable", RPCStatusCode.UNAVAILABLE, b""))
        async with _worker(client, queue, ProjectingActivities(deps)):
            with caplog.at_level(logging.WARNING, logger=SUBMIT_LOGGER):
                _foreign_warning()
                second = await service.submit(SLUG, {"width": _w()}, supersedes=old.id)
        await service.aclose()

    assert second.id != old.id
    assert (await asyncio.to_thread(projection.read, old.id)).state == "cancelled"
    warned = _submit_warnings(caplog)
    assert _saw_foreign_warning(caplog)
    assert warned and getattr(warned[0], "job_id", None) == old.id
    assert (
        sample_value(
            service.metrics.registry,
            "scadbuddy_render_store_errors_total",
            {"operation": "cancel_workflow"},
        )
        == 1
    )


async def test_a_legacy_cancel_that_fails_with_anything_else_never_fails_the_supersede(
    make_service: ServiceFactory,
    deps: WorkerDeps,
    projection: JobProjection,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        service = make_service(client, queue)
        old = _legacy(projection)
        _spy_cancel(monkeypatch, client, ValueError("not an RPC error"))
        async with _worker(client, queue, ProjectingActivities(deps)):
            with caplog.at_level(logging.WARNING, logger=SUBMIT_LOGGER):
                _foreign_warning()
                await service.submit(SLUG, {"width": _w()}, supersedes=old.id)
        await service.aclose()

    assert (await asyncio.to_thread(projection.read, old.id)).state == "cancelled"
    warned = _submit_warnings(caplog)
    assert _saw_foreign_warning(caplog)
    assert warned and getattr(warned[0], "error_type", None) == "ValueError"


async def test_a_legacy_cancel_of_a_workflow_that_never_started_is_not_an_error(
    make_service: ServiceFactory,
    deps: WorkerDeps,
    projection: JobProjection,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        service = make_service(client, queue)
        old = _legacy(projection)
        _spy_cancel(monkeypatch, client, RPCError("not found", RPCStatusCode.NOT_FOUND, b""))
        async with _worker(client, queue, ProjectingActivities(deps)):
            await service.submit(SLUG, {"width": _w()}, supersedes=old.id)
        await service.aclose()

    assert not sample_value(
        service.metrics.registry,
        "scadbuddy_render_store_errors_total",
        {"operation": "cancel_workflow"},
    )


async def _register_search_attributes(client: Client) -> None:
    """§4.2's keywords, as the cluster's operator registers them."""
    request = AddSearchAttributesRequest(
        namespace=client.namespace,
        search_attributes={
            key.name: IndexedValueType.INDEXED_VALUE_TYPE_KEYWORD for key in (KIND, SUBJECT, STATUS)
        },
    )
    with suppress(RPCError):  # registered already, on a shared server
        await client.operator_service.add_search_attributes(request)


class _HeldDone(ProjectingActivities):
    """The `done` projection waits for ``release`` once it has written the row."""

    def __init__(self, deps: WorkerDeps, *, release: asyncio.Event, **kwargs: Any):
        super().__init__(deps, **kwargs)
        self.release = release

    @activity.defn(name="project")
    async def project(self, projection: Projection) -> bool:
        open_row = await super().project(projection)
        if projection.state == "done":
            await self.release.wait()
        return open_row


async def test_a_release_after_the_render_finished_cancels_nothing(
    make_service: ServiceFactory, deps: WorkerDeps, projection: JobProjection
) -> None:
    """The last release reaching a job whose `done` is written (in flight, or already
    back) cancels nothing and says so (review #1066 2.3)."""
    async with temporal_client() as client:
        await _register_search_attributes(client)
        queue = f"t-{uuid.uuid4().hex[:8]}"
        service = make_service(client, queue, search_attributes=True)
        held = asyncio.Event()
        async with _worker(client, queue, _HeldDone(deps, release=held)):
            job = await service.submit(SLUG, {"width": _w()})
            done = await _settled(projection, job.id)
            assert job.workflow_id is not None
            handle = client.get_workflow_handle(job.workflow_id, run_id=job.workflow_run_id)
            last = asyncio.create_task(
                handle.execute_update(RELEASE_UPDATE, "cancelled", result_type=ReleaseAnswer)
            )
            await asyncio.sleep(1)
            held.set()
            try:
                answer: ReleaseAnswer | None = await asyncio.wait_for(last, timeout=30)
            except RPCError as error:
                # `done` is a local activity (#4199): the run can complete in the
                # workflow task that holds it, before the Update is delivered, and
                # Temporal then aborts the Update as NOT_FOUND, which `_release` reads
                # as nothing to release.
                assert execution_gone(error), error
                answer = None
            await asyncio.wait_for(handle.result(), timeout=30)
            described = await handle.describe()
        await service.aclose()

    assert done.state == "done"
    assert answer is None or answer.cancelled is None
    # Visibility says what the row says (review #1066 (9) 2).
    assert described.typed_search_attributes.get(STATUS) == "settled"
    assert (await asyncio.to_thread(projection.read, job.id)).state == "done"


async def test_a_resent_request_is_one_claim_so_a_supersede_still_cancels(
    make_service: ServiceFactory,
    deps: WorkerDeps,
    projection: JobProjection,
    monkeypatch: pytest.MonkeyPatch,
    patient_release: None,
) -> None:
    """A request answered `command-still-accepting` and sent again with its key joins
    its own claim, not a second one, so the supersede that follows cancels the render
    (review #1066 2.1)."""
    defaults = commands_module.start_command.__kwdefaults__
    assert defaults is not None
    deadline = defaults["deadline"]
    monkeypatch.setitem(defaults, "deadline", timedelta(seconds=1))
    width = _w()
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        service = make_service(client, queue)
        accepting, gate = asyncio.Event(), asyncio.Event()
        acts = _SlowAccept(deps, accepting=accepting, block_main=gate)
        async with _worker(client, queue, acts):
            request = uuid.uuid4().hex
            with pytest.raises(CommandStillAcceptingError):
                await service.submit(SLUG, {"width": width}, request_id=request)
            # Only that submit is meant to outlive its deadline: on a loaded machine a
            # fresh start's accept can take over the 1 s, and the supersede below must
            # not be answered still-accepting.
            defaults["deadline"] = deadline
            accepting.set()
            first = await service.submit(SLUG, {"width": width}, request_id=request)
            again = await service.submit(SLUG, {"width": width}, request_id=request)
            second = await service.submit(SLUG, {"width": _w()}, supersedes=first.id)
            dropped = await _settled(projection, first.id)
            gate.set()
            await _settled(projection, second.id)
        await service.aclose()

    assert again.id == first.id and first.claims == again.claims == 1
    assert acts.claims == []
    assert (dropped.state, dropped.error) == ("cancelled", SUPERSEDED_ERROR)


async def test_a_request_resent_after_its_render_closed_is_answered_with_its_job(
    make_service: ServiceFactory, deps: WorkerDeps, projection: JobProjection
) -> None:
    """The key is the `accepted` Update's id. Sent again once ``render-<key>`` has
    closed, update-with-start answers it with the closed run's outcome rather than a
    new run: the same job, not a second one (review #1066 (6) 2)."""
    width = _w()
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        service = make_service(client, queue)
        acts = ProjectingActivities(deps)
        async with _worker(client, queue, acts):
            request = uuid.uuid4().hex
            first = await service.submit(SLUG, {"width": width}, request_id=request)
            await _settled(projection, first.id)
            assert first.workflow_id is not None
            await asyncio.wait_for(
                client.get_workflow_handle(first.workflow_id).result(), timeout=30
            )
            again = await service.submit(SLUG, {"width": width}, request_id=request)
        await service.aclose()

    assert (again.id, again.workflow_run_id) == (first.id, first.workflow_run_id)
    assert acts.accepts == 1


def _drop_refs(projection: JobProjection, job_id: str) -> None:
    """What the prune takes with a row: its job's `blob_refs`, so a sweep may take them."""
    with psycopg.connect(projection.conninfo) as conn:
        conn.execute(
            "DELETE FROM blob_refs WHERE holder_kind = 'job' AND holder_id = %s", (job_id,)
        )


def _finished_ago(projection: JobProjection, job_id: str, ago: timedelta) -> None:
    with psycopg.connect(projection.conninfo) as conn:
        conn.execute("UPDATE render_jobs SET finished_at = now() - %s WHERE id = %s", (ago, job_id))


async def test_a_submit_after_its_render_finished_is_answered_with_that_job(
    make_service: ServiceFactory, deps: WorkerDeps, projection: JobProjection
) -> None:
    """#4870: update-with-start joins only an open run, so a render that has finished
    would run its pipeline again. A done job of the same key whose result is still held
    answers at once: no new row, no new run."""
    width = _w()
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        service = make_service(client, queue)
        acts = ProjectingActivities(deps)
        async with _worker(client, queue, acts):
            first = await service.submit(SLUG, {"width": width})
            await _settled(projection, first.id)
            assert first.workflow_id is not None
            handle = client.get_workflow_handle(first.workflow_id)
            await asyncio.wait_for(handle.result(), timeout=30)
            again = await service.submit(
                SLUG, {"width": width}, request_id=uuid.uuid4().hex, reuse_finished=True
            )
            described = await handle.describe()
        await service.aclose()

    assert again.id == first.id and again.state == "done" and again.result is not None
    assert described.run_id == first.workflow_run_id
    assert acts.accepts == 1
    assert _sample(service.metrics, "scadbuddy_render_jobs_coalesced_total", RENDER) == 1


async def test_a_submit_that_does_not_ask_for_reuse_starts_a_run(
    make_service: ServiceFactory, deps: WorkerDeps, projection: JobProjection
) -> None:
    """Reuse is the caller's to ask for: one whose work follows the run (an output's
    backfill attaches on the settling event of the job it recorded) gets a new run and
    a new job, even with a finished, held job of the key."""
    width = _w()
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        service = make_service(client, queue)
        acts = ProjectingActivities(deps)
        async with _worker(client, queue, acts):
            first = await service.submit(SLUG, {"width": width})
            await _settled(projection, first.id)
            assert first.workflow_id is not None
            await asyncio.wait_for(
                client.get_workflow_handle(first.workflow_id).result(), timeout=30
            )
            again = await service.submit(SLUG, {"width": width})
            done = await _settled(projection, again.id)
        await service.aclose()

    assert again.id != first.id and done.state == "done", done.error
    assert again.workflow_run_id != first.workflow_run_id
    assert acts.accepts == 2


async def test_a_finished_job_whose_result_is_no_longer_held_renders_again(
    make_service: ServiceFactory, deps: WorkerDeps, projection: JobProjection
) -> None:
    """A done row whose blobs a sweep may take (its refs gone) is never answered."""
    width = _w()
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        service = make_service(client, queue)
        acts = ProjectingActivities(deps)
        async with _worker(client, queue, acts):
            first = await service.submit(SLUG, {"width": width})
            await _settled(projection, first.id)
            await asyncio.to_thread(_drop_refs, projection, first.id)
            again = await service.submit(SLUG, {"width": width}, reuse_finished=True)
            done = await _settled(projection, again.id)
        await service.aclose()

    assert again.id != first.id and done.state == "done", done.error
    assert acts.accepts == 2


async def test_a_finished_job_an_older_writer_wrote_renders_again(
    make_service: ServiceFactory, deps: WorkerDeps, projection: JobProjection
) -> None:
    """#9663: a done job whose 3MF an older `PLATE_WRITER` wrote (a result stored before
    the field: a template plate written as one object) is never answered."""
    width = _w()
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        service = make_service(client, queue)
        acts = ProjectingActivities(deps)
        async with _worker(client, queue, acts):
            first = await service.submit(SLUG, {"width": width})
            await _settled(projection, first.id)
            with psycopg.connect(projection.conninfo) as conn:
                conn.execute(
                    "UPDATE render_jobs SET result = result - 'plate_writer' WHERE id = %s",
                    (first.id,),
                )
            again = await service.submit(SLUG, {"width": width}, reuse_finished=True)
            done = await _settled(projection, again.id)
            reused = await service.submit(SLUG, {"width": width}, reuse_finished=True)
        await service.aclose()

    assert again.id != first.id and done.state == "done", done.error
    assert acts.accepts == 2
    # The newer job answers the key from then on.
    assert reused.id == again.id


async def test_a_failed_job_is_never_reused(
    make_service: ServiceFactory, deps: WorkerDeps, projection: JobProjection
) -> None:
    width = _w()
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        service = make_service(client, queue)
        async with _worker(client, queue, ProjectingActivities(deps, fail_main=True)):
            first = await service.submit(SLUG, {"width": width})
            assert (await _settled(projection, first.id)).state == "failed"
            again = await service.submit(SLUG, {"width": width}, reuse_finished=True)
            await _settled(projection, again.id)
        await service.aclose()

    assert again.id != first.id


async def test_a_reused_job_is_kept_by_the_prune_for_another_ttl(
    make_service: ServiceFactory, deps: WorkerDeps, projection: JobProjection
) -> None:
    """A reuse resets the row's age in the transaction that checks its refs: the prune,
    which deletes the row and its refs together, either took it first (and the submit
    renders) or keeps it (and its blobs) for another `job_ttl`."""
    width = _w()
    config = replace(deps.config, job_ttl=86400.0)
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        service = make_service(client, queue, config=config)
        async with _worker(client, queue, ProjectingActivities(deps)):
            first = await service.submit(SLUG, {"width": width})
            await _settled(projection, first.id)
            await asyncio.to_thread(_finished_ago, projection, first.id, timedelta(days=2))
            again = await service.submit(SLUG, {"width": width}, reuse_finished=True)
            await service.prune()
        await service.aclose()

    assert again.id == first.id
    kept = await asyncio.to_thread(projection.read, first.id)
    # Its own times are the render's: the reuse moves none of them.
    assert kept.state == "done" and kept.finished_at == again.finished_at
    with psycopg.connect(projection.conninfo) as conn:
        held = conn.execute(
            "SELECT count(*) FROM blob_refs WHERE holder_kind = 'job' AND holder_id = %s",
            (first.id,),
        ).fetchone()
    assert held is not None and held[0] > 0


async def test_a_job_ttl_of_0_keeps_a_settled_render_forever(
    make_service: ServiceFactory, deps: WorkerDeps, projection: JobProjection
) -> None:
    """#6236: with ``job_ttl`` 0 the prune removes no settled job and no blob ref of one,
    however old."""
    config = replace(deps.config, job_ttl=0.0)
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        service = make_service(client, queue, config=config)
        async with _worker(client, queue, ProjectingActivities(deps)):
            first = await service.submit(SLUG, {"width": _w()})
            await _settled(projection, first.id)
            await asyncio.to_thread(_finished_ago, projection, first.id, timedelta(days=400))
            await service.prune()
        await service.aclose()

    kept = await asyncio.to_thread(projection.read, first.id)
    assert kept.state == "done"
    with psycopg.connect(projection.conninfo) as conn:
        held = conn.execute(
            "SELECT count(*) FROM blob_refs WHERE holder_kind = 'job' AND holder_id = %s",
            (first.id,),
        ).fetchone()
    assert held is not None and held[0] > 0


async def test_a_reuse_still_releases_the_render_it_supersedes(
    make_service: ServiceFactory,
    deps: WorkerDeps,
    projection: JobProjection,
    patient_release: None,
) -> None:
    """A slider moved back to a value already rendered: the job it replaces is released,
    and the answer is the finished job."""
    a = {"width": _w()}
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        service = make_service(client, queue)
        gate = asyncio.Event()
        gate.set()
        acts = ProjectingActivities(deps, block_main=gate)
        async with _worker(client, queue, acts):
            first = await service.submit(SLUG, a)
            await _settled(projection, first.id)
            gate.clear()
            moved = await service.submit(SLUG, {"width": _w()})
            back = await service.submit(
                SLUG, a, supersedes=moved.id, request_id=uuid.uuid4().hex, reuse_finished=True
            )
            dropped = await _settled(projection, moved.id)
            gate.set()
        await service.aclose()

    assert back.id == first.id and back.state == "done"
    assert (dropped.state, dropped.error) == ("cancelled", SUPERSEDED_ERROR)


class _SlowAccept(ProjectingActivities):
    """`render_accept` waits for ``accepting``: an Update that outlives its deadline."""

    def __init__(self, deps: WorkerDeps, *, accepting: asyncio.Event, **kwargs: Any):
        super().__init__(deps, **kwargs)
        self.accepting = accepting

    @activity.defn(name=ACCEPT_ACTIVITY)
    async def render_accept(self, accept: AcceptRender) -> Job:
        await self.accepting.wait()
        return await super().render_accept(accept)


def _aged(projection: JobProjection, *job_ids: str) -> None:
    """Older than `VISIBILITY_GRACE`: past any lag of the listing of open runs."""
    with psycopg.connect(projection.conninfo) as conn:
        conn.execute(
            "UPDATE render_jobs SET created_at = now() - interval '1 hour' WHERE id = ANY(%s)",
            (list(job_ids),),
        )


@pytest.mark.parametrize(("fail_main", "state"), [(False, "done"), (True, "failed")])
async def test_an_older_builds_start_renders_its_row_on_this_worker(
    deps: WorkerDeps, projection: JobProjection, fail_main: bool, state: str
) -> None:
    """During a rolling deploy an older API inserts its row and starts `render-<job id>`
    with the `Job` itself: this build's worker decodes it (`RenderStart | Job`), settles
    the row and completes the run (review #1066 (9) 1)."""
    job = _legacy(projection)
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        async with _worker(client, queue, ProjectingActivities(deps, fail_main=fail_main)):
            handle = await client.start_workflow(
                "TemplatePipeline",
                job.model_dump(mode="json"),
                id=workflow_id_for(job.id),
                task_queue=queue,
            )
            await asyncio.wait_for(handle.result(), timeout=60)
            described = await handle.describe()

    stored = await asyncio.to_thread(projection.read, job.id)
    assert stored.state == state, stored.error
    assert described.status == WorkflowExecutionStatus.COMPLETED


async def _still_accepting(
    make_service: ServiceFactory, deps: WorkerDeps, acts: ProjectingActivities | None = None
) -> int:
    """Submits once on ``deps`` and expects the request still accepting; how many accepts
    the worker made (through ``acts``, the plain projecting fakes by default)."""
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        service = make_service(client, queue)
        acts = ProjectingActivities(deps) if acts is None else acts
        async with _worker(client, queue, acts):
            with pytest.raises(CommandStillAcceptingError):
                await service.submit(SLUG, {"width": _w()}, request_id=uuid.uuid4().hex)
        await service.aclose()
    return acts.accepts


def _answering(deps: WorkerDeps, answer: httpx.Response) -> tuple[WorkerDeps, CrudSyncClient]:
    """``deps`` on an API that answers every request with ``answer``."""
    crud = CrudSyncClient(
        "http://api",
        "render",
        ServiceAuth(FixedToken()),
        transport=httpx.MockTransport(lambda _: answer),
        backoff=0.01,
    )
    return replace(deps, projection=RemoteJobProjection(crud)), crud


@pytest.mark.parametrize(
    "answer",
    [
        # The route missing, as on an old API pod: the API out of reach.
        httpx.Response(404),
        # The worker's credential refused, as inside the exchange's hold-off.
        httpx.Response(401, json={"reason": "no_credential"}, headers=CRUD_HEADERS),
    ],
    ids=["route-missing", "credential-refused"],
)
async def test_a_state_that_passes_at_the_accept_is_still_accepting_not_a_500(
    make_service: ServiceFactory, deps: WorkerDeps, answer: httpx.Response
) -> None:
    """Past the accept's retries it is transient: the request is still accepting, not a
    500 render-unstartable that tells clients not to send it again (review #1066 (11))."""
    passing, crud = _answering(deps, answer)
    try:
        accepts = await _still_accepting(make_service, passing)
    finally:
        crud.close()
    assert accepts >= ACCEPT_RETRY.maximum_attempts


async def test_a_database_outage_at_the_accept_route_is_still_accepting_not_a_500(
    make_service: ServiceFactory,
    prompt_deps: WorkerDeps,
    projection: JobProjection,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Postgres out of reach at the API is the route's 503 `database-unavailable`, a
    state that passes (review #1066 (11))."""

    def unreachable(*_: object, **__: object) -> Job:
        raise psycopg.OperationalError("connection refused")

    monkeypatch.setattr(projection, "accept", unreachable)
    assert await _still_accepting(make_service, prompt_deps) >= ACCEPT_RETRY.maximum_attempts


#: How long a held accept or a waiting retry waits at most: a guard so that a broken
#: test fails instead of hanging. No outcome depends on it.
HOLD_GUARD = 60.0


class SlowAccepts:
    """The API's accept answers past the worker's wait its first ``slow`` times, then at
    once; each still writes, before it waits. A slow call answers only after a worker
    attempt fails later than the call arrived (or at `finish`), so no slow call can
    answer the attempt in flight, however late its request reaches the handler: each
    such attempt ends in a read timeout on any runner (#6547). `ACCEPT_TIMEOUT`, and with
    it `ACCEPT_BUDGET`, are scaled down: no try follows a timed-out one in the same call.
    ``slow`` is a float so that `math.inf` can mean that every call is slow."""

    def __init__(self, projection: JobProjection, monkeypatch: pytest.MonkeyPatch, slow: float):
        monkeypatch.setattr(crud_render_module, "ACCEPT_TIMEOUT", 0.5)
        monkeypatch.setattr(crud_render_module, "ACCEPT_BUDGET", 0.25)
        self._accept = projection.accept
        self._slow = slow
        self._calls = 0
        self._failures = 0
        self._finished = False
        self._changed = threading.Condition()
        #: Set once the first call has written its row.
        self.written = threading.Event()
        monkeypatch.setattr(projection, "accept", self._slowly)

    def _slowly(self, *args: Any, **kwargs: Any) -> Job:
        with self._changed:
            self._calls += 1
            slow = self._calls <= self._slow
            seen = self._failures
        job = self._accept(*args, **kwargs)
        self.written.set()
        if slow:
            with self._changed:
                self._changed.wait_for(
                    lambda: self._failures > seen or self._finished, timeout=HOLD_GUARD
                )
        return job

    def failed(self) -> None:
        """A worker attempt failed: the calls held before it answer."""
        with self._changed:
            self._failures += 1
            self._changed.notify_all()

    def finish(self) -> None:
        """Every held call answers."""
        with self._changed:
            self._finished = True
            self._changed.notify_all()


class SlowAcceptActivities(ProjectingActivities):
    """The projecting fakes over `SlowAccepts`: each accept attempt's error, in order. A
    retry waits for the first call's write, so it finds that row (and no slow call it
    held can answer it). A retry that finds no write records an AssertionError that
    says so."""

    def __init__(self, deps: WorkerDeps, slow: SlowAccepts) -> None:
        super().__init__(deps)
        self.slow = slow
        self.errors: list[BaseException] = []

    @activity.defn(name=ACCEPT_ACTIVITY)
    async def render_accept(self, accept: AcceptRender) -> Job:
        try:
            if activity.info().attempt > 1:
                assert await asyncio.to_thread(self.slow.written.wait, HOLD_GUARD), (
                    "a retry started, but no accept call has written its row"
                )
            return await super().render_accept(accept)
        except BaseException as error:
            self.errors.append(error)
            self.slow.failed()
            raise


def _read_timeout(error: BaseException) -> bool:
    """Whether ``error`` is the CRUD client's transport failure for a read timeout."""
    return (
        isinstance(error, CrudUnavailableError)
        and error.failure == "transport"
        and "ReadTimeout" in str(error)
    )


async def test_an_api_slow_on_every_accept_is_still_accepting_not_a_500(
    make_service: ServiceFactory,
    prompt_deps: WorkerDeps,
    projection: JobProjection,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A read timeout fails the first attempts but passes on the last: a persistently
    slow API is a state that passes (`pipelines.ACCEPT_RETRY`)."""
    slow = SlowAccepts(projection, monkeypatch, slow=math.inf)
    acts = SlowAcceptActivities(prompt_deps, slow)
    try:
        accepts = await _still_accepting(make_service, prompt_deps, acts)
    finally:
        slow.finish()
    assert accepts == ACCEPT_RETRY.maximum_attempts
    *retried, last = acts.errors
    assert len(retried) == ACCEPT_RETRY.maximum_attempts - 1
    assert all(_read_timeout(error) for error in retried), retried
    # The last attempt's read timeout passes: still accepting, never render-unstartable.
    assert isinstance(last, ApplicationError) and last.type == ACCEPT_TRANSIENT, last
    assert last.__cause__ is not None and _read_timeout(last.__cause__), last.__cause__


async def test_a_slow_first_accept_is_retried_in_the_same_run(
    make_service: ServiceFactory,
    prompt_deps: WorkerDeps,
    projection: JobProjection,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The retry finds the row the slow attempt committed, by its workflow ids."""
    slow = SlowAccepts(projection, monkeypatch, slow=1)
    acts = SlowAcceptActivities(prompt_deps, slow)
    try:
        async with temporal_client() as client:
            queue = f"t-{uuid.uuid4().hex[:8]}"
            service = make_service(client, queue)
            async with _worker(client, queue, acts):
                job = await service.submit(SLUG, {"width": _w()})
                await _settled(projection, job.id)
            await service.aclose()
    finally:
        slow.finish()

    assert acts.accepts == 2
    assert len(acts.errors) == 1 and _read_timeout(acts.errors[0]), acts.errors
    with projection.pool.connection() as conn:
        rows = conn.execute(
            "SELECT id, workflow_run_id FROM render_jobs WHERE workflow_id = %s",
            (job.workflow_id,),
        ).fetchall()
    assert [(r["id"], r["workflow_run_id"]) for r in rows] == [(job.id, job.workflow_run_id)]


async def test_a_500_from_the_accept_route_is_answered_unstartable(
    make_service: ServiceFactory,
    prompt_deps: WorkerDeps,
    projection: JobProjection,
    clock: _Clock,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """An error the API's accept does not expect is a failure no retry fixes, as it was
    over SQL: past the accept's retries the request is answered render-unstartable. The
    route's answer ends the client's budget, so each attempt is one try: a retry inside
    the budget that a loaded runner stalls past `ACCEPT_TIMEOUT` would hold the workflow
    task past its timeout and outlive `SUBMIT_DEADLINE` (#7561, as #7525)."""

    def broken(*_: object, **__: object) -> Job:
        clock.end_budget()
        raise psycopg.errors.UndefinedColumn("column x does not exist")

    monkeypatch.setattr(projection, "accept", broken)
    params: dict[str, ParamValue] = {"width": _w()}
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        service = make_service(client, queue)
        acts = ProjectingActivities(prompt_deps)
        async with _worker(client, queue, acts):
            began = time.monotonic()
            with pytest.raises(WorkflowUpdateFailedError) as refused:
                await service.submit(SLUG, params)
            took = time.monotonic() - began
        await service.aclose()

    assert took < submit_module.SUBMIT_DEADLINE
    cause = refused.value.cause
    assert isinstance(cause, ApplicationError) and cause.type == RENDER_UNSTARTABLE
    assert acts.accepts == ACCEPT_RETRY.maximum_attempts


async def test_rows_nothing_will_settle_are_failed_without_a_restart(
    make_service: ServiceFactory, deps: WorkerDeps, projection: JobProjection
) -> None:
    """The housekeeping prune also fails a row whose execution closed without settling
    it (terminated by hand) (review #1066 1.2). A row whose execution runs is left
    alone."""
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        service = make_service(client, queue)
        await service.start()
        held = asyncio.Event()
        try:
            async with _worker(client, queue, ProjectingActivities(deps, hold_running=held)):
                job = await service.submit(SLUG, {"width": _w()})
                await service.prune()
                running = await asyncio.to_thread(projection.read, job.id)
                assert job.workflow_id is not None
                await client.get_workflow_handle(
                    job.workflow_id, run_id=job.workflow_run_id
                ).terminate()
                # Past the grace a run's listing in Visibility may trail its start by.
                _aged(projection, job.id)
                closed = await _pruned_until_settled(service, projection, job.id)
                held.set()
        finally:
            await service.aclose()

    assert running.state == "pending"
    assert (closed.state, closed.error) == ("failed", CLOSED_ERROR)


async def test_a_settle_pass_asks_only_about_rows_whose_run_is_not_open(
    make_service: ServiceFactory,
    deps: WorkerDeps,
    projection: JobProjection,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """One Visibility listing of the open runs, then a describe only for a row whose run
    it does not list: an open run's row costs no call of its own (review #1066 (9) 4)."""
    described: list[str] = []

    async def spy(client: Client, job: Job, **kwargs: Any) -> bool:
        described.append(job.id)
        return await run_closed(client, job, **kwargs)

    monkeypatch.setattr(submit_module, "run_closed", spy)
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        service = make_service(client, queue)
        held = asyncio.Event()
        async with _worker(client, queue, ProjectingActivities(deps, hold_running=held)):
            job = await service.submit(SLUG, {"width": _w()})
            _aged(projection, job.id)
            assert job.workflow_id is not None
            handle = client.get_workflow_handle(job.workflow_id, run_id=job.workflow_run_id)
            # Until Visibility lists the run: it may trail the start.
            async with asyncio.timeout(30):
                while not [
                    execution
                    async for execution in client.list_workflows(
                        f"WorkflowId = '{job.workflow_id}' AND ExecutionStatus = 'Running'"
                    )
                ]:
                    await asyncio.sleep(0.1)
            open_pass = await service.settle_closed()
            asked = list(described)
            await handle.terminate()
            async with asyncio.timeout(30):
                while not await service.settle_closed():
                    await asyncio.sleep(0.1)
            held.set()
        await service.aclose()

    assert open_pass == [] and asked == []
    assert described[-1] == job.id
    stored = await asyncio.to_thread(projection.read, job.id)
    assert (stored.state, stored.error) == ("failed", CLOSED_ERROR)
    assert _settle_failed(service.metrics, "closed") == 1
    assert _failed_jobs(service.metrics) == 1


class _SlowFirstClaim(ProjectingActivities):
    """The projection of the second claim lands after the third's, unless they are
    serialised."""

    @activity.defn(name=CLAIMS_ACTIVITY)
    async def render_claims(self, job_id: str, claims: int) -> None:
        if claims == 2:
            await asyncio.sleep(1)
        await super().render_claims(job_id, claims)


async def test_concurrent_claims_project_the_workflows_count(
    make_service: ServiceFactory, deps: WorkerDeps, projection: JobProjection
) -> None:
    """Two requests joining at once: the row ends at the workflow's count, never at the
    one a slower projection carried (review #1066 2.1)."""
    params: dict[str, ParamValue] = {"width": _w()}
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        service = make_service(client, queue)
        held = asyncio.Event()
        acts = _SlowFirstClaim(deps, hold_load=held)
        async with _worker(client, queue, acts):
            job = await service.submit(SLUG, params)
            await asyncio.gather(service.submit(SLUG, params), service.submit(SLUG, params))
            async with asyncio.timeout(10):
                while len(acts.claims) < 2:
                    await asyncio.sleep(0.05)
            await asyncio.sleep(1.5)
            claimed = await asyncio.to_thread(projection.read, job.id)
            held.set()
            await _settled(projection, job.id)
        await service.aclose()

    assert claimed.claims == 3


class _HeldFailed(ProjectingActivities):
    """The `failed` projection never finishes (until cancelled)."""

    @activity.defn(name="project")
    async def project(self, projection: Projection) -> bool:
        if projection.state == "failed":
            await asyncio.Event().wait()
        return await super().project(projection)


async def test_a_release_while_an_input_problems_failure_waits_to_be_written_cancels_it(
    make_service: ServiceFactory, deps: WorkerDeps, projection: JobProjection
) -> None:
    """The last release landing while the `failed` projection of an input problem is
    still being written still leaves the row terminal (review #1066 2.2). The write is
    a local activity (#4199) that never finishes here: the release reaches the run at
    the SDK's heartbeat of the workflow task holding it, and cancels it."""
    acts = _HeldFailed(deps)
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        service = make_service(client, queue)
        async with Worker(
            client,
            task_queue=queue,
            workflows=[TemplatePipeline],
            activities=[acts.project, acts.render_accept, acts.render_claims],
            no_remote_activities=True,
        ):
            job = await service.submit("Not A Slug", {"width": _w()})
            assert job.workflow_id is not None
            handle = client.get_workflow_handle(job.workflow_id, run_id=job.workflow_run_id)
            answer = await asyncio.wait_for(
                handle.execute_update(RELEASE_UPDATE, "superseded", result_type=ReleaseAnswer),
                timeout=30,
            )
            await asyncio.wait_for(handle.result(), timeout=30)
        await service.aclose()

    stored = await asyncio.to_thread(projection.read, job.id)
    assert (stored.state, stored.error) == ("cancelled", SUPERSEDED_ERROR)
    assert answer.cancelled is not None and answer.cancelled.id == job.id


class _HeldLoad(ProjectingActivities):
    """`load_pipeline` waits for ``loaded``, after setting ``loading``."""

    def __init__(self, deps: WorkerDeps, **kwargs: Any) -> None:
        super().__init__(deps, **kwargs)
        self.loading, self.loaded = asyncio.Event(), asyncio.Event()

    @activity.defn(name="load_pipeline")
    async def load_pipeline(self, req: LoadRequest) -> LoadedPipeline:
        self.loading.set()
        await self.loaded.wait()
        return await super().load_pipeline(req)


def _release_with_load_answer(history: WorkflowHistory) -> tuple[bool, list[str]]:
    """Whether the workflow task that took the release also took the load's answer, and
    the ids of the children the run started."""
    completed = 0  # the WorkflowTaskCompleted the events that follow it came from
    answer_waiting = False  # an activity answered, and no workflow task took it yet
    accepted: set[int] = set()
    load_answered: set[int] = set()
    children: list[str] = []
    for event in history.events:
        if event.event_type == EventType.EVENT_TYPE_WORKFLOW_TASK_COMPLETED:
            if answer_waiting:
                load_answered.add(event.event_id)
                answer_waiting = False
            completed = event.event_id
        elif event.event_type == EventType.EVENT_TYPE_ACTIVITY_TASK_COMPLETED:
            answer_waiting = True
        elif event.event_type == EventType.EVENT_TYPE_WORKFLOW_EXECUTION_UPDATE_ACCEPTED:
            accepted.add(completed)
        elif event.event_type == EventType.EVENT_TYPE_START_CHILD_WORKFLOW_EXECUTION_INITIATED:
            children.append(
                event.start_child_workflow_execution_initiated_event_attributes.workflow_id
            )
    return bool(accepted & load_answered), children


@pytest.mark.parametrize("single_batch", [False, True], ids=["flag-2-off", "flag-2-on"])
async def test_a_release_that_lands_with_the_load_answer_cancels_before_the_piece(
    make_service: ServiceFactory, deps: WorkerDeps, projection: JobProjection, single_batch: bool
) -> None:
    """#1832: the release and `load_pipeline`'s answer in one workflow task. Before
    temporalio 1.36 the release's handler ran first and cancelled the render task while
    it still waited on the load, so the answer won, the task went on to start the piece
    child, and the cancel was dropped while that start was in flight (ABANDON). With
    workflow logic flag 2 on (1.36's default, and every history recorded on 1.36) every
    job of the task is applied before any task runs
    (https://github.com/temporalio/sdk-python/releases/tag/1.36.0), so the cancel lands
    on the load already answered. With it off (1.37's default for a new run,
    https://github.com/temporalio/sdk-python/pull/2121) the handler runs first again, and
    the render's step looks at the release once the load has answered
    (`RELEASED_STEP_PATCH`, #8318). In both orders the render is released and no piece
    starts, and the recorded history replays. The
    release after a start in flight is still handled (`_raise_if_released`).

    Made deterministic by taking the workflow worker away while `load_pipeline`
    answers and the release is sent, so the next worker's first task carries both."""
    gate = asyncio.Event()  # the piece's main render: never answers in this test
    acts = _HeldLoad(deps, block_main=gate)

    def workflows() -> Worker:
        # Not sticky: the next worker gets the task at once, not after a sticky timeout.
        # The local activities run on the worker that runs the workflow.
        worker = Worker(
            client,
            task_queue=queue,
            workflows=[TemplatePipeline, RenderPiece],
            activities=[acts.render_accept, acts.render_claims, acts.project],
            no_remote_activities=True,
            max_cached_workflows=0,
        )
        if single_batch:
            with_flag_2(worker)
        return worker

    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        service = make_service(client, queue)
        activities = Worker(
            client,
            task_queue=queue,
            activities=[
                acts.cached_piece,
                acts.prepare,
                acts.render_main,
                acts.render_solids,
                acts.finish_piece,
                acts.project,
                acts.load_pipeline,
                acts.pack,
                acts.write_output,
                acts.render_accept,
                acts.render_claims,
            ],
        )
        async with activities:
            async with workflows():
                job = await service.submit(SLUG, {"width": _w()})
                await asyncio.wait_for(acts.loading.wait(), timeout=30)
            assert job.workflow_id is not None
            handle = client.get_workflow_handle(job.workflow_id, run_id=job.workflow_run_id)
            acts.loaded.set()  # its completion waits for a workflow worker
            release = asyncio.create_task(
                handle.execute_update(RELEASE_UPDATE, "superseded", result_type=ReleaseAnswer)
            )
            await asyncio.sleep(1)  # admitted, with the completion, before anyone polls
            async with workflows():
                # About 10 s even when it works: the stopped worker's poll is still open
                # on the server, which hands it that task, so the task is only given to
                # this worker once its 10 s timeout passes.
                answer = await asyncio.wait_for(release, timeout=30)
            history = await handle.fetch_history()
            raced, children = _release_with_load_answer(history)
            # The ABANDONed piece and its held `render_main` would stay open on the dev
            # server after this test (#2126).
            for child in children:
                with suppress(RPCError):  # it may have closed on its own
                    await client.get_workflow_handle(child).terminate()
            gate.set()
            await Replayer(
                workflows=[TemplatePipeline, RenderPiece], data_converter=client.data_converter
            ).replay_workflow(history)
        await service.aclose()

    # Only the race leaves this behind: the release and the load's answer taken by one
    # workflow task. Taken apart (a slow server), the release lands on its own and the
    # ordinary path passes the test, which then proves nothing (#2126).
    assert raced, "the release and the load's answer were not in one workflow task"
    assert children == [], "the render task went on to start the piece after the release"
    assert answer.cancelled is not None and answer.cancelled.id == job.id
    stored = await asyncio.to_thread(projection.read, job.id)
    assert (stored.state, stored.error) == ("cancelled", SUPERSEDED_ERROR)


async def test_a_missing_namespace_is_not_taken_for_a_closing_execution(
    make_service: ServiceFactory, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Its NOT_FOUND is a configuration error, raised at once, never waited on and sent
    again (review #1066 3.1)."""
    calls: list[str] = []

    async def refusing(*_: object, **kwargs: Any) -> RenderAnswer:
        calls.append(str(kwargs["id"]))
        _classified(namespace_not_found(), kwargs["id"])

    monkeypatch.setattr(submit_module, "start_command", refusing)
    async with temporal_client() as client:
        service = make_service(client, f"t-{uuid.uuid4().hex[:8]}")
        with pytest.raises(TemporalBusyError):
            await service.submit(SLUG, {"width": _w()})
        await service.aclose()

    assert len(calls) == 1


class _Refusing:
    """A client whose every Update and cancel raises ``error``."""

    def __init__(self, error: RPCError) -> None:
        self.error = error

    def get_workflow_handle(self, *_: object, **__: object) -> _Refusing:
        return self

    async def execute_update(self, *_: object, **__: object) -> None:
        raise self.error


async def test_a_release_to_a_missing_namespace_is_not_taken_for_a_closed_run(
    make_service: ServiceFactory,
) -> None:
    """Its NOT_FOUND is configuration: the release fails (a warning in the supersede),
    never "closed, nothing to release" (review #1066 (7) 2)."""
    service = make_service(_Refusing(namespace_not_found()), "unused")
    job = Job(
        id=uuid.uuid4().hex,
        slug=SLUG,
        created_at=now(),
        workflow_id="render-x",
        workflow_run_id="run-1",
    )
    with pytest.raises(TemporalUnavailableError):
        await service._release(job, None)
    await service.aclose()


# ── inputs Temporal can never take (final review I2) ────────────────────────────


def _assert_refused_span(spans: InMemorySpanExporter, refusal: str) -> None:
    refused = [
        s
        for s in spans.get_finished_spans()
        if s.name == "render.submit"
        and (s.attributes or {}).get("scadbuddy.failure_class") == refusal
    ]
    assert refused
    assert {s.status.status_code for s in refused} == {trace.StatusCode.UNSET}


async def test_a_submit_too_large_for_a_workflow_input_is_a_413_and_no_row(
    make_service: ServiceFactory, projection: JobProjection, spans: InMemorySpanExporter
) -> None:
    async with temporal_client() as client:
        service = make_service(client, f"t-{uuid.uuid4().hex[:8]}")
        with pytest.raises(ApiError) as refused:
            await service.submit(SLUG, {"text": "x" * MAX_WORKFLOW_INPUT_BYTES})
        await service.aclose()

    assert refused.value.status == 413
    assert await asyncio.to_thread(projection.list_jobs) == []
    _assert_refused_span(spans, "http-413")


async def test_settled_jobs_past_their_ttl_are_pruned(
    projection: JobProjection, deps: WorkerDeps
) -> None:
    """The housekeeping Schedule's prune (#1054) calls this every interval."""
    old = _accepted(projection, finished_ago=timedelta(days=2))
    old.state, old.finished_at = "done", now() - timedelta(days=2)
    assert projection.finish(old)
    fresh = _accepted(projection, finished_ago=timedelta(0))
    fresh.state, fresh.finished_at = "done", now()
    assert projection.finish(fresh)

    async with temporal_client() as client:
        service = RenderService(
            projection=projection,
            client=client,
            task_queue=f"t-{uuid.uuid4().hex[:8]}",
            config=replace(deps.config, job_ttl=86400.0),
            paths=deps.paths,
            metrics=Metrics(),
        )
        await service.prune()

    with pytest.raises(JobNotFoundError):
        await asyncio.to_thread(projection.read, old.id)
    assert (await asyncio.to_thread(projection.read, fresh.id)).state == "done"


async def test_a_prune_that_fails_still_settles_the_rows_nothing_will_settle(
    projection: JobProjection, deps: WorkerDeps, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Review #1095b 1: a prune whose delete fails (a Postgres error, a read-only
    volume) still fails the rows whose run closed, then fails its activity."""
    orphan = _accepted(projection, finished_ago=timedelta(0))  # its run never existed
    # Past the grace a run's listing in Visibility may trail its start by.
    _aged(projection, orphan.id)

    def failing(ttl: float, **_: object) -> list[str]:
        raise OSError("read-only file system")

    monkeypatch.setattr(projection, "prune", failing)
    async with temporal_client() as client:
        service = RenderService(
            projection=projection,
            client=client,
            task_queue=f"t-{uuid.uuid4().hex[:8]}",
            config=deps.config,
            paths=deps.paths,
            metrics=Metrics(),
        )
        with pytest.raises(OSError, match="read-only"):
            await service.prune()

    settled = await asyncio.to_thread(projection.read, orphan.id)
    assert (settled.state, settled.error) == ("failed", CLOSED_ERROR)


def _accepted(projection: JobProjection, *, finished_ago: timedelta) -> Job:
    params: dict[str, ParamValue] = {"width": _w()}
    job = Job(
        id=uuid.uuid4().hex,
        slug=SLUG,
        params=params,
        inputs={"params": params},
        created_at=now() - finished_ago,
    )
    key = render_key(SLUG, params, None)
    return projection.accept(
        job, key, workflow_id=workflow_id_for_key(key), run_id=uuid.uuid4().hex
    )


class _PinnedSnapshots:
    """The bambuddy store's `SnapshotStore.pin`, recorded: every job names a revision."""

    def __init__(self, revision: str) -> None:
        self.revision = revision
        self.asked: list[tuple[str, str | None]] = []

    async def pin(self, slug: str, revision: str | None) -> str | None:
        self.asked.append((slug, revision))
        return self.revision


async def test_with_a_snapshot_store_a_submit_names_the_pinned_revision(
    make_service: ServiceFactory, deps: WorkerDeps, projection: JobProjection
) -> None:
    revision = uuid.uuid4().hex + uuid.uuid4().hex[:8]
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        service = make_service(client, queue)
        pinned = _PinnedSnapshots(revision)
        service.snapshots = pinned  # type: ignore[assignment]
        hold = asyncio.Event()
        async with _worker(client, queue, ProjectingActivities(deps, hold_running=hold)):
            job = await service.submit(SLUG, {"width": _w()})
            stored = await asyncio.to_thread(projection.read, job.id)
            hold.set()
        await service.aclose()
    assert pinned.asked == [(SLUG, None)]
    assert job.model_version == revision
    assert stored.model_version == revision


async def test_a_coalesced_submit_links_to_the_render_it_joined(
    make_service: ServiceFactory,
    deps: WorkerDeps,
    projection: JobProjection,
    spans: InMemorySpanExporter,
) -> None:
    width = _w()
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        service = make_service(client, queue)
        hold = asyncio.Event()
        async with _worker(client, queue, ProjectingActivities(deps, hold_load=hold)):
            # Held open, so the second joins the first's execution.
            first = await service.submit(SLUG, {"width": width})
            second = await service.submit(SLUG, {"width": width})
            hold.set()
            await _settled(projection, first.id)
        await service.aclose()
    assert second.id == first.id
    submits = [s for s in spans.get_finished_spans() if s.name == "render.submit"]
    assert len(submits) == 2
    opened, joined = submits
    assert (joined.attributes or {})["scadbuddy.coalesced"] is True
    assert (opened.attributes or {})["scadbuddy.coalesced"] is False
    assert [link.context.span_id for link in joined.links] == [opened.context.span_id]


async def test_with_no_valid_span_rows_carry_no_traceparent(
    make_service: ServiceFactory,
    deps: WorkerDeps,
    projection: JobProjection,
    spans: InMemorySpanExporter,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Review 2 of #1064: no stub of current_traceparent. Spec §4: the column is NULL
    # when the sampler dropped the first request (a `traceparent: ...-00` parent) or the
    # SDK is off (its no-op tracer gives no valid context). Outside any span the submit
    # span is a sampled root of its own, so that row does carry one: the control that
    # shows the two NULLs are not NULL by accident.
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        service = make_service(client, queue)
        async with _worker(client, queue, ProjectingActivities(deps)):
            with use_traceparent("00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-00"):
                unsampled = await service.submit(SLUG, {"width": _w()})
            with monkeypatch.context() as off:
                off.setattr(trace, "get_tracer", lambda *_args, **_kwargs: trace.NoOpTracer())
                disabled = await service.submit(SLUG, {"width": _w()})
            root = await service.submit(SLUG, {"width": _w()})
            for job in (unsampled, disabled, root):
                await _settled(projection, job.id)
        await service.aclose()
    assert (await asyncio.to_thread(projection.read, unsampled.id)).traceparent is None
    assert (await asyncio.to_thread(projection.read, disabled.id)).traceparent is None
    stored = (await asyncio.to_thread(projection.read, root.id)).traceparent
    (submit_span,) = [
        s
        for s in spans.get_finished_spans()
        if s.name == "render.submit" and (s.attributes or {}).get("scadbuddy.job_id") == root.id
    ]
    assert submit_span.parent is None
    assert stored is not None
    assert stored.split("-")[1] == f"{submit_span.context.trace_id:032x}"


def _unsettled_and_stale(projection: JobProjection) -> None:
    """An aged row of a ``render-<render_key>`` run: the pass asks Temporal about it."""
    unsettled = _legacy(projection)
    with psycopg.connect(projection.conninfo) as conn:
        conn.execute(
            "UPDATE render_jobs SET workflow_run_id = %s WHERE id = %s",
            (uuid.uuid4().hex, unsettled.id),
        )
    _aged(projection, unsettled.id)


async def test_start_does_not_wait_for_the_settle_pass_while_temporal_is_unreachable(
    make_service: ServiceFactory, projection: JobProjection
) -> None:
    """The lazy client's first connect retries for minutes: the boot pass runs in the
    background, so the lifespan finishes at once (review #1066 1.1, 6.1)."""
    # Here, not at the top: the workflow sandbox re-imports this module.
    from scadbuddy.workflows.client import connect_lazily

    _unsettled_and_stale(projection)
    service = make_service(connect_lazily("127.0.0.1:1", "default"), "unused")
    began = time.monotonic()
    try:
        async with asyncio.timeout(10):
            await service.start()
    finally:
        await service.aclose()
    assert time.monotonic() - began < 10


async def test_a_settle_pass_while_temporal_is_unreachable_is_bounded(
    make_service: ServiceFactory, projection: JobProjection
) -> None:
    """Each describe is bounded, and the pass stops at the first that Temporal does not
    answer: the rows wait for the next pass (review #1066 1.1)."""
    from scadbuddy.workflows.client import connect_lazily

    _unsettled_and_stale(projection)
    service = make_service(connect_lazily("127.0.0.1:1", "default"), "unused")
    began = time.monotonic()
    async with asyncio.timeout(60):
        await service.settle()
    assert time.monotonic() - began < 30
    assert all(job.state == "pending" for job in await asyncio.to_thread(projection.list_jobs))
    assert _settle_errors(service.metrics, "closed") == 1


@pytest.mark.parametrize(
    "refusal",
    [
        TemporalUnavailableError("render-x"),
        TemporalRefusedError("render-x"),
    ],
)
async def test_a_render_start_that_fails_counts_as_a_start_workflow_error(
    make_service: ServiceFactory, monkeypatch: pytest.MonkeyPatch, refusal: Exception
) -> None:
    """Every refused start is counted, not only logged (review #1066 4.1)."""

    async def refusing(*_: object, **__: Any) -> RenderAnswer:
        raise refusal

    monkeypatch.setattr(submit_module, "start_command", refusing)
    async with temporal_client() as client:
        service = make_service(client, f"t-{uuid.uuid4().hex[:8]}")
        with pytest.raises(type(refusal)):
            await service.submit(SLUG, {"width": _w()})
        await service.aclose()

    errors = sample_value(
        service.metrics.registry,
        "scadbuddy_render_store_errors_total",
        {"operation": "start_workflow"},
    )
    assert errors == 1


@pytest.mark.parametrize(
    "pending", [CommandStillAcceptingError("render-x"), CommandClosedError("render-x")]
)
async def test_a_start_still_accepting_counts_as_pending_not_as_an_error(
    make_service: ServiceFactory, monkeypatch: pytest.MonkeyPatch, pending: Exception
) -> None:
    """The client sends the same request again: nothing failed, so the start_workflow
    errors stay an alert on Temporal itself (review #1066 (5) 3.1)."""

    async def accepting(*_: object, **__: Any) -> RenderAnswer:
        raise pending

    monkeypatch.setattr(submit_module, "start_command", accepting)
    async with temporal_client() as client:
        service = make_service(client, f"t-{uuid.uuid4().hex[:8]}")
        with pytest.raises(type(pending)):
            await service.submit(SLUG, {"width": _w()})
        await service.aclose()

    sample = partial(sample_value, service.metrics.registry)
    assert sample("scadbuddy_render_store_errors_total", {"operation": "start_workflow"}) == 0
    assert sample("scadbuddy_render_accept_pending_total", RENDER) == 1


class _ProjectingWorld(FakeWorld):
    """FakeWorld, but `project` writes the row, as `ProjectingActivities` does: without
    it the row never leaves `pending` and `settle_closed` never sees it."""

    def __init__(self, source: str, deps: WorkerDeps) -> None:
        super().__init__(source)
        self._real = RenderActivities(deps)

    @activity.defn(name="project")
    async def project(self, projection: Projection) -> bool:
        await super().project(projection)
        return await self._real.project(projection)

    @activity.defn(name=ACCEPT_ACTIVITY)
    async def render_accept(self, accept: AcceptRender) -> Job:
        return await self._real.render_accept(accept)

    @activity.defn(name=CLAIMS_ACTIVITY)
    async def render_claims(self, job_id: str, claims: int) -> None:
        await self._real.render_claims(job_id, claims)

    def activities(self) -> list[Callable[..., Any]]:
        return [*super().activities(), self.render_accept, self.render_claims]


@pytest.mark.usefixtures("sdk_deadlock_bound")
async def test_a_timed_out_pipeline_is_failed_by_the_settle_pass(
    make_service: ServiceFactory,
    deps: WorkerDeps,
    projection: JobProjection,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A pipeline that never yields times out (`pipeline_timeout`), and the pass that
    fails rows whose run closed without settling them fails its row."""
    monkeypatch.setattr(submit_module, "VISIBILITY_GRACE", timedelta(0))
    world = _ProjectingWorld(NEVER_YIELDS, deps)
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        service = make_service(
            client, queue, config=replace(deps.config, template_activity_max_timeout=2.0)
        )
        assert service.config.pipeline_timeout == 8.0
        async with Worker(
            client,
            task_queue=queue,
            workflows=[TemplatePipeline, RenderPiece],
            activities=world.activities(),
        ):
            job = await service.submit(
                "demo", {}, model_version=None, supersedes=None, inputs={"params": {}, "v": 0}
            )
            async with asyncio.timeout(60):
                while (await asyncio.to_thread(projection.read, job.id)).state not in (
                    "done",
                    "failed",
                ):
                    await service.settle_closed()
                    await asyncio.sleep(1)
    stored = await asyncio.to_thread(projection.read, job.id)
    assert stored.state == "failed"
    # The settle pass's message; the only other way to fail is the pipeline's own
    # raise, should a machine ever finish the loop inside 8 s (N3).
    assert stored.error == CLOSED_ERROR or (stored.error or "").startswith("pipeline/pipeline.py:")


class _MigrationClient:
    """A client whose `execute_workflow` records its calls and answers or raises."""

    def __init__(self, outcome: BaseException | None = None) -> None:
        self.outcome = outcome
        self.calls: list[dict[str, Any]] = []

    async def execute_workflow(self, _run: object, req: MigrateRequest, **kwargs: Any) -> Any:
        self.calls.append({"req": req, **kwargs})
        if self.outcome is not None:
            raise self.outcome
        return MigrateResult(inputs=req.inputs, from_version=0, to_version=0)


class _RecordingSnapshots:
    def __init__(self) -> None:
        self.pinned: list[tuple[str, str | None]] = []

    async def pin(self, slug: str, revision: str | None) -> str:
        self.pinned.append((slug, revision))
        return revision or "f" * 40


@pytest.mark.parametrize("version", ["a" * 40, None])
async def test_a_migration_on_the_bambuddy_store_pins_its_revision(
    make_service: ServiceFactory, version: str | None
) -> None:
    client = _MigrationClient()
    service = make_service(client, "q")
    snapshots = _RecordingSnapshots()
    service.snapshots = snapshots  # type: ignore[assignment]
    try:
        await service.migrate_inputs(SLUG, {"params": {}, "v": 0}, version=version)
    finally:
        await service.aclose()
    assert snapshots.pinned == [(SLUG, version)]
    assert client.calls[0]["req"].revision == (version or "f" * 40)
    assert client.calls[0]["rpc_timeout"] == RPC_TIMEOUT
    assert client.calls[0]["execution_timeout"] == MIGRATE_EXECUTION_TIMEOUT


async def test_inputs_too_large_to_migrate_are_refused_before_any_workflow(
    make_service: ServiceFactory,
) -> None:
    client = _MigrationClient()
    service = make_service(client, "q")
    # On the bambuddy store: refused before a snapshot is uploaded for it.
    snapshots = _RecordingSnapshots()
    service.snapshots = snapshots  # type: ignore[assignment]
    try:
        with pytest.raises(ApiError) as raised:
            await service.migrate_inputs(
                SLUG, {"blob": "x" * (MAX_WORKFLOW_INPUT_BYTES + 1)}, version=None
            )
    finally:
        await service.aclose()
    assert raised.value.status == 413
    assert client.calls == []
    assert snapshots.pinned == []


@pytest.mark.parametrize(
    ("outcome", "status", "message"),
    [
        (
            RPCError("connection refused", RPCStatusCode.UNAVAILABLE, b""),
            503,
            "the render service is unavailable",
        ),
        (
            WorkflowFailureError(
                cause=TemporalTimeoutError(
                    "timed out", type=TimeoutType.START_TO_CLOSE, last_heartbeat_details=[]
                )
            ),
            504,
            "migrating the inputs timed out",
        ),
    ],
)
async def test_a_migration_the_service_cannot_finish_is_a_server_error(
    make_service: ServiceFactory, outcome: BaseException, status: int, message: str
) -> None:
    service = make_service(_MigrationClient(outcome), "q")
    try:
        with pytest.raises(ApiError) as raised:
            await service.migrate_inputs(SLUG, {"params": {}, "v": 0}, version=None)
    finally:
        await service.aclose()
    assert raised.value.status == status
    assert message in str(raised.value.detail)


async def test_retry_after_is_how_long_renders_take_now(
    make_service: ServiceFactory, projection: JobProjection, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#603: a full queue's `Retry-After` follows the recent renders' median, rounded up,
    and falls back to the initial estimate until one has finished."""
    async with temporal_client() as client:
        service = make_service(client, f"t-{uuid.uuid4().hex[:8]}")
        monkeypatch.setattr(projection, "recent_render_seconds", lambda: None)
        assert await service.retry_after() == math.ceil(INITIAL_RENDER_ESTIMATE)
        monkeypatch.setattr(projection, "recent_render_seconds", lambda: 42.2)
        assert await service.retry_after() == 43
        monkeypatch.setattr(projection, "recent_render_seconds", lambda: 0.2)
        assert await service.retry_after() == 1
        await service.aclose()


# --- #2340: a submit answered before its Update is followed to its job ---------------


@pytest.fixture
def short_follow(monkeypatch: pytest.MonkeyPatch) -> None:
    """One follow waits a second, not `FOLLOW_WAIT`, so a test sees it still waiting."""
    monkeypatch.setattr(commands_module, "FOLLOW_WAIT", timedelta(seconds=1))


async def _follow_until_answered(
    service: RenderService, workflow_id: str, request_id: str, *, supersedes: str | None
) -> Job:
    """Follow the Update again while it is still accepting, as the browser's `command()`
    does after each 202 (#6007). With `short_follow`, one follow waits a second, and a
    worker that has just started can take longer than that to run the first task on a
    slow runner. Each follow names the same Update, so it makes no second claim."""
    async with asyncio.timeout(60):
        while True:
            try:
                return await service.follow(workflow_id, request_id, supersedes=supersedes)
            except CommandStillAcceptingError:
                continue


async def test_a_submit_no_worker_has_picked_up_is_followed_to_its_job(
    make_service: ServiceFactory, deps: WorkerDeps, projection: JobProjection, short_follow: None
) -> None:
    """Spec 2026-10-13 §5: past `accept_within` the submit is still accepting; the same
    Update, followed by its id, answers the job once a worker runs the first task, and
    no second claim or request is made."""
    width = _w()
    request_id = uuid.uuid4().hex
    key = render_key(SLUG, {"width": width}, None)
    async with temporal_client() as client:
        queue = f"t-{uuid.uuid4().hex[:8]}"
        service = make_service(client, queue)
        with pytest.raises(CommandStillAcceptingError) as accepting:
            await service.submit(
                SLUG,
                {"width": width},
                request_id=request_id,
                accept_within=timedelta(seconds=1),
            )
        workflow_id = str(accepting.value.args[0])
        assert workflow_id == workflow_id_for_key(key)
        with pytest.raises(CommandStillAcceptingError):
            await service.follow(workflow_id, request_id, supersedes=None)

        async with _worker(client, queue, ProjectingActivities(deps)):
            job = await _follow_until_answered(service, workflow_id, request_id, supersedes=None)
            await _settled(projection, job.id)
        await service.aclose()

    assert job.slug == SLUG and job.claims == 1
    assert _sample(service.metrics, "scadbuddy_render_jobs_submitted_total", RENDER) == 1
    # Once, by the submit's 202: a follow still waiting is the same request (review #2805).
    assert _sample(service.metrics, "scadbuddy_render_accept_pending_total", RENDER) == 1


async def test_following_an_update_temporal_does_not_know_is_a_resend(
    make_service: ServiceFactory,
) -> None:
    async with temporal_client() as client:
        service = make_service(client, f"t-{uuid.uuid4().hex[:8]}")
        with pytest.raises(CommandResendError):
            await service.follow(f"render-{uuid.uuid4().hex}", "never-sent", supersedes=None)
        await service.aclose()


async def test_a_followed_submit_releases_the_render_it_supersedes(
    make_service: ServiceFactory, deps: WorkerDeps, projection: JobProjection, short_follow: None
) -> None:
    """The supersede ran in the submit after its Update answered; answered 202, the
    submit leaves it to the follow, which makes it once the new job exists."""
    async with temporal_client() as client:
        running_queue = f"t-{uuid.uuid4().hex[:8]}"
        later_queue = f"t-{uuid.uuid4().hex[:8]}"
        first_service = make_service(client, running_queue)
        later_service = make_service(client, later_queue)
        gate = asyncio.Event()
        acts = ProjectingActivities(deps, block_main=gate)
        request_id = uuid.uuid4().hex
        async with _worker(client, running_queue, acts):
            old = await first_service.submit(SLUG, {"width": _w()}, request_id=uuid.uuid4().hex)
            await _until(acts, "render_main")
            with pytest.raises(CommandStillAcceptingError) as accepting:
                await later_service.submit(
                    SLUG,
                    {"width": _w()},
                    supersedes=old.id,
                    request_id=request_id,
                    accept_within=timedelta(seconds=1),
                )
            # Not released before the new job exists.
            assert (await asyncio.to_thread(projection.read, old.id)).state == "running"
            async with _worker(client, later_queue, ProjectingActivities(deps)):
                new = await _follow_until_answered(
                    later_service, str(accepting.value.args[0]), request_id, supersedes=old.id
                )
                released = await _settled(projection, old.id)
                await _settled(projection, new.id)
            gate.set()
        await first_service.aclose()
        await later_service.aclose()

    assert new.id != old.id
    assert released.state == "cancelled"


@pytest.mark.parametrize(
    ("slug", "state", "same_job", "released"),
    [
        (SLUG, "running", False, True),
        ("another-template", "running", False, False),
        (SLUG, "done", False, False),
        (SLUG, "running", True, False),
    ],
)
async def test_a_follow_supersedes_only_what_the_post_would(
    make_service: ServiceFactory,
    monkeypatch: pytest.MonkeyPatch,
    slug: str,
    state: JobState,
    same_job: bool,
    released: bool,
) -> None:
    """Review of #2782: the follow URL's `supersedes` is the client's to send, so the
    follow checks it as the POST does (`_superseded`): the answered job's template,
    still open, and not the answered job. Anything else is left alone."""
    answered = Job(id="n" * 32, slug=SLUG, created_at=datetime.now(UTC), inputs={})
    old = Job(
        id=answered.id if same_job else "o" * 32,
        slug=slug,
        created_at=datetime.now(UTC),
        inputs={},
        state=state,
        workflow_id="render-old",
    )

    async def answer(*args: Any, **kwargs: Any) -> RenderAnswer:
        return RenderAnswer(job=answered)

    monkeypatch.setattr(submit_module, "follow_update", answer)
    async with temporal_client() as client:
        service = make_service(client, "unused")
        monkeypatch.setattr(service.store, "read", lambda job_id: old)
        supersede = mock.AsyncMock()
        monkeypatch.setattr(service, "_supersede", supersede)
        job = await service.follow("render-new", "k", supersedes=old.id)
        await service.aclose()

    assert job.id == answered.id
    assert supersede.await_count == (1 if released else 0)


async def test_a_follow_waits_its_whole_window_and_its_release_takes_what_is_left(
    make_service: ServiceFactory, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#3041, #3575: a superseding follow waits the whole `FOLLOW_WAIT` on its Update,
    not a slice of it, and the release after it gets only what is left of one
    `SUBMIT_DEADLINE`, below Envoy's 15 s: a release still going then is a warning, and
    the new render is answered."""
    waits: list[timedelta | None] = []
    answered = Job(id="n" * 32, slug=SLUG, created_at=datetime.now(UTC), inputs={})
    old = Job(
        id="o" * 32, slug=SLUG, created_at=datetime.now(UTC), inputs={}, workflow_id="render-old"
    )

    async def answer(*args: Any, wait: timedelta | None = None, **kwargs: Any) -> RenderAnswer:
        waits.append(wait)
        return RenderAnswer(job=answered)

    async def hangs(*args: Any) -> None:
        await asyncio.sleep(30)

    assert submit_module.SUBMIT_DEADLINE < 15
    monkeypatch.setattr(submit_module, "follow_update", answer)
    monkeypatch.setattr(submit_module, "SUBMIT_DEADLINE", 0.3)
    async with temporal_client() as client:
        service = make_service(client, "unused")
        monkeypatch.setattr(service.store, "read", lambda job_id: old)
        monkeypatch.setattr(service, "_supersede", hangs)
        began = asyncio.get_running_loop().time()
        assert await service.follow("render-new", "k", supersedes=old.id) == answered
        took = asyncio.get_running_loop().time() - began
        await service.aclose()

    assert waits == [None]  # the whole FOLLOW_WAIT, as a follow with nothing to release
    assert took < 5


async def test_a_follow_that_finds_the_queue_full_is_not_counted(
    make_service: ServiceFactory, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#3575: a queue-full answer names no job, so the follow cannot tell a render's from
    an Arrange's; it answers 429 and counts nothing under either kind."""

    async def full(*args: Any, **kwargs: Any) -> RenderAnswer:
        return RenderAnswer(queue_full=7)

    monkeypatch.setattr(submit_module, "follow_update", full)
    async with temporal_client() as client:
        service = make_service(client, "unused")
        with pytest.raises(QueueFullError):
            await service.follow("render-x", "k", supersedes=None)
        sample = partial(sample_value, service.metrics.registry)
        rejected = [
            sample("scadbuddy_render_jobs_rejected_total", {"kind": k})
            for k in ("render", "arrange")
        ]
        await service.aclose()

    assert rejected == [0, 0]


async def test_a_follow_of_an_arrange_is_not_answered_as_a_render(
    make_service: ServiceFactory, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Review #2805: an Arrange shares the `render-` prefix but answers `JobStatus`, and
    never answers a 202 to follow; the render follow does not answer it as a render."""
    arranged = Job(id="n" * 32, slug=SLUG, created_at=datetime.now(UTC), inputs={}, kind="arrange")

    async def answer(*args: Any, **kwargs: Any) -> RenderAnswer:
        return RenderAnswer(job=arranged)

    monkeypatch.setattr(submit_module, "follow_update", answer)
    async with temporal_client() as client:
        service = make_service(client, "unused")
        with pytest.raises(ApiError) as refused:
            await service.follow("render-arr", "k", supersedes=None)
        await service.aclose()

    assert refused.value.status == 404
