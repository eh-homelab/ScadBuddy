from __future__ import annotations

import json
import os
import time
import uuid
import zipfile
from collections.abc import Callable, Container, Coroutine, Iterator
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Protocol

import psycopg
import pytest
import trimesh
from fastapi import FastAPI
from fastapi.testclient import TestClient
from temporalio.client import Client

from scadbuddy import main as main_module
from scadbuddy.activity.component import ACTIVITY
from scadbuddy.activity.index import ActivityIndex, Attribution
from scadbuddy.activity.models import ActivityRow, ActivityStatus
from scadbuddy.analyzers.gather import GEOMETRY_WAIT_END_S
from scadbuddy.api import analyzers as analyzers_api
from scadbuddy.api import printing as printing_api
from scadbuddy.api.deps import STATE_ATTR, AppState
from scadbuddy.bambuddy import print_source
from scadbuddy.bambuddy.filaments3mf import UnreadableFilamentsError
from scadbuddy.core.settings import Settings
from scadbuddy.filament.bb_sync_nudge import FilamentSyncNudger
from scadbuddy.flows.agent_tools import AgentTools, AgentToolsUnavailableError
from scadbuddy.inventory.component import INVENTORY
from scadbuddy.main import create_app
from scadbuddy.render import submit as submit_module
from scadbuddy.render.bambu3mf import PLATE_THUMBNAIL
from scadbuddy.workflows.client import DEPLOYMENT_NAME, LIBRARY_DEPLOYMENT_NAME
from scadbuddy.workflows.commands import COMMAND_ANSWER_DEADLINE
from scadbuddy.workflows.housekeeping import prune_schedule_id_for, schedule_id_for
from scadbuddy.workflows.previews import preview_schedule_id_for
from scadbuddy.workflows.sensor_notify import sensor_notify_schedule_id_for
from scadbuddy.workflows.spool_refresh import spool_schedule_id_for
from tests.conftest import TEST_ANSWER_DEADLINE, write_openscad_3mf
from tests.support.deployment import (
    BUILD_SERVES_MAX_POLL,
    BUILD_SERVES_POLL,
    BUILD_SERVES_TIMEOUT,
    wait_until_build_serves,
)
from tests.support.inventory_core import CostUnavailable
from tests.support.print_batch_workflow import PrintBatchDouble
from tests.support.sb_rows import seed_app_sb_spools
from tests.support.store import content, pool, s3  # noqa: F401
from tests.support.temporal import (
    WorkflowReaper,
    temporal_available,
    temporal_server,
)

FAIL_WIDTH = 999.0
#: What the failing stub says it could not open (#408).
FAILED_WARNING = "OpenSCAD could not open pic.svg"

PNG_BYTES = b"\x89PNG\r\n\x1a\n" + b"fake png body"


def set_fake_env(directory: Path, name: str, value: Any) -> None:
    """Hand the fake binaries in ``directory`` a setting.

    Not an environment variable: the backend gives openscad and openscad-lsp an
    allowlisted environment (#281), so a ``monkeypatch.setenv`` never reaches them.
    """
    target = directory / "fake-env.json"
    current = json.loads(target.read_text(encoding="utf-8")) if target.is_file() else {}
    target.write_text(json.dumps({**current, name: value}), encoding="utf-8")


@pytest.fixture
def slots_from_bambuddy(monkeypatch: pytest.MonkeyPatch) -> None:
    """An output's slots read from Bambuddy, plate by plate, as for a 3MF whose slots
    cannot be read here. A run reads an output's own slots first (#4696); a test that
    sets each plate's slots through Bambuddy's ``filament-requirements`` answer (the
    recording lists two slots, the one-colour test model has one) takes this, so the
    plan judges what that answer says."""

    def unreadable(*args: object, **kwargs: object) -> None:
        raise UnreadableFilamentsError("read from Bambuddy in this test")

    monkeypatch.setattr(print_source, "read_filaments", unreadable)


@pytest.fixture(autouse=True)
def _clean_env(monkeypatch: pytest.MonkeyPatch) -> None:
    """A stray SCADBUDDY_* on the developer's machine must not reach the app."""
    for key in list(os.environ):
        if key.startswith("SCADBUDDY_"):
            monkeypatch.delenv(key)


@pytest.fixture(scope="session")
def temporal_address() -> Iterator[str]:
    """One Temporal for the whole session (a dev server, unless
    SCADBUDDY_TEST_TEMPORAL_ADDRESS names one): every API test renders on it."""
    if not temporal_available():
        pytest.skip("no Temporal: set SCADBUDDY_TEST_TEMPORAL_ADDRESS or put `temporal` on PATH")
    with temporal_server() as address:
        yield address


@pytest.fixture(scope="session")
def workflow_reaper(temporal_address: str) -> Iterator[WorkflowReaper]:
    with WorkflowReaper(temporal_address, "default") as reaper:
        yield reaper


@pytest.fixture(autouse=True)
def _temporal(temporal_address: str) -> None:
    """The API tests skip without a Temporal: the app renders nowhere else (#546)."""


@pytest.fixture(autouse=True)
def _run_geometry_wait(monkeypatch: pytest.MonkeyPatch) -> None:
    """#10341: `POST /analyzers/run` waits for the mesh as long as the fix routes do
    (`GEOMETRY_WAIT_END_S`), not `RUN_GEOMETRY_WAIT_S`. The tests' analysis runs on the
    test's own runner, which took longer than that bound under load, and the geometry
    input then read as still measured. A test of the pending answer sets its own bound
    (`tests/api/test_mesh_analysis.py`)."""
    monkeypatch.setattr(analyzers_api, "RUN_GEOMETRY_WAIT_S", GEOMETRY_WAIT_END_S)


@pytest.fixture(autouse=True)
def _print_answer_deadline(monkeypatch: pytest.MonkeyPatch) -> None:
    """The print route's own answer deadline (`COMMAND_ANSWER_DEADLINE`, and
    `ACCEPT_BUDGET` built on it) waits as long as `start_command`'s test default
    (`tests.conftest.TEST_ANSWER_DEADLINE`): under load its first start answered a 503
    `command-still-accepting`. Only the API tests reach that route (review #1316 4a)."""
    longer = (TEST_ANSWER_DEADLINE - COMMAND_ANSWER_DEADLINE).total_seconds()
    monkeypatch.setattr(printing_api, "COMMAND_ANSWER_DEADLINE", TEST_ANSWER_DEADLINE)
    monkeypatch.setattr(printing_api, "ACCEPT_BUDGET", printing_api.ACCEPT_BUDGET + longer)
    # Under load, a print run's execution outlived the 5 s a reprint waits for it to
    # close, so the reprint joined it and answered the earlier run.
    monkeypatch.setattr(printing_api, "CLOSING_WAIT", printing_api.CLOSING_WAIT + longer)
    # The render submit's bound is built on the same deadline at import: under load a
    # render's first submit answered a 503 `command-still-accepting` past it, and the
    # tests that render an output to send or print failed on it.
    monkeypatch.setattr(submit_module, "SUBMIT_DEADLINE", submit_module.SUBMIT_DEADLINE + longer)


@pytest.fixture
def settings(
    settings: Settings,
    temporal_address: str,
    workflow_reaper: WorkflowReaper,
    fake_openscad: str,
) -> Iterator[Settings]:
    """The app renders on the session's Temporal with its own in-process worker, on a
    task queue of its own: each test has its own data directory and database,
    so a worker is per app, not per session. The fake openscad exports a red 10x10x5
    box, and fails a render with ``width: 999`` (FAIL_WIDTH).

    Afterwards every workflow still open on the queue is terminated: a piece is
    abandoned by the job that started it, and one left running (its worker gone) would
    be joined by the next test to render the same piece, which would wait on it."""
    directory = Path(fake_openscad).parent
    drawn = write_openscad_3mf(
        directory / "drawn.3mf",
        [("Color 1", "#FF000000", trimesh.creation.box(extents=(10, 10, 5)))],
    )
    set_fake_env(directory, "FAKE_3MF", str(drawn))
    queue = f"api-{uuid.uuid4().hex[:12]}"
    yield settings.model_copy(
        update={
            "temporal_address": temporal_address,
            "temporal_namespace": "default",
            "temporal_task_queue_render": queue,
            "temporal_task_queue_bambuddy": f"{queue}-bambuddy",
            "temporal_task_queue_library": f"{queue}-library",
            "temporal_task_queue_projects": f"{queue}-projects",
            "temporal_task_queue_slicer": f"{queue}-slicer",
            # Core's library-run queue (#9479): no Go process runs here, so a batch's
            # Queue all goes to the library queue, where `print_batch_double` serves it.
            "temporal_task_queue_filament_presets": f"{queue}-library",
            "temporal_worker_inprocess": True,
            # No sweep Schedule: its trigger at start would run every sweep once,
            # beside the test's own (#1095 CI). A test of the sweeps sets its interval.
            "asset_sweep_interval": 0,
            # No spool refresh Schedule either: its trigger at start reads Bambuddy's
            # inventory beside the test's own mocked reads (#4180 CI). A test of the
            # refresh sets its interval.
            "spool_overlay_refresh_seconds": 0,
        }
    )
    # Before the runs: a Schedule left behind would start more on a queue nobody serves.
    # The sensor notifications' one too (#9023): it ticks every minute on the minute, so
    # one left by each earlier app would fire at the same second on the session's dev
    # server, and that load can stall a test's app past a check's budget.
    workflow_reaper.delete_schedules(
        schedule_id_for(f"{queue}-library"),
        prune_schedule_id_for(f"{queue}-library"),
        preview_schedule_id_for(f"{queue}-library"),
        spool_schedule_id_for(f"{queue}-library"),
        sensor_notify_schedule_id_for(f"{queue}-bambuddy"),
    )
    workflow_reaper.terminate(queue)
    workflow_reaper.terminate(f"{queue}-bambuddy")
    workflow_reaper.terminate(f"{queue}-library")
    workflow_reaper.terminate(f"{queue}-projects")


class FakeAgentTools:
    """The agent sidecar's flow tools (#2704, `flows/agent_tools.py`) as every api test's
    app reads them: no agent answers on a test's loopback. `tiers` are the enabled tools
    at their tiers now; `down` makes the agent unreachable."""

    def __init__(self) -> None:
        self.tiers: dict[str, str] = {}
        self.down = False
        #: The tools a registered script may name (#6365); None: every name, so a test
        #: that registers a script is not refused for a tool it does not list in `tiers`.
        self.names: set[str] | None = None

    async def tool_tiers(self) -> dict[str, str]:
        if self.down:
            raise AgentToolsUnavailableError("connection refused")
        return dict(self.tiers)

    async def tool_names(self) -> Container[str]:
        if self.down:
            raise AgentToolsUnavailableError("connection refused")
        return _Every() if self.names is None else set(self.names)


class _Every:
    """Holds every name: an agent that has whatever tool a test's script names."""

    def __contains__(self, _name: object) -> bool:
        return True


@pytest.fixture(autouse=True)
def agent_tools(monkeypatch: pytest.MonkeyPatch) -> FakeAgentTools:
    fake = FakeAgentTools()

    async def tool_tiers(_self: AgentTools) -> dict[str, str]:
        return await fake.tool_tiers()

    async def tool_names(_self: AgentTools) -> Container[str]:
        return await fake.tool_names()

    monkeypatch.setattr(AgentTools, "tool_tiers", tool_tiers)
    monkeypatch.setattr(AgentTools, "tool_names", tool_names)
    return fake


@pytest.fixture(autouse=True)
def print_batch_double(monkeypatch: pytest.MonkeyPatch) -> None:
    """#9479: the app's in-process ``library`` worker also runs the stand-in for core's
    workflow ``PrintBatch``, which `settings` sends Queue all to."""
    monkeypatch.setattr(
        main_module, "LIBRARY_WORKFLOWS", (*main_module.LIBRARY_WORKFLOWS, PrintBatchDouble)
    )


@pytest.fixture
def app(settings: Settings) -> FastAPI:
    return create_app(settings)


@pytest.fixture(autouse=True)
def app_payment_sweep_off(monkeypatch: pytest.MonkeyPatch) -> None:
    """#5754: the app's own payment-close sweep does nothing. The prune Schedule runs it
    once at boot (`PRUNE_SWEEPS`, `ensure_workflow_schedule`'s trigger), with the
    sweeps off too, at a time the test does not choose. It claims a due page as the
    test's own `Payments.retry_closes` does, so the test's next call finds the page not
    due, or closed already. Every api test gets this: none relies on the app's own
    close sweep, and a test that drives `retry_closes` itself must not race it. The
    pending captures' sweep (#4959) is off for the same reason."""

    async def off(state: AppState) -> None:
        return None

    monkeypatch.setattr(main_module, "_retry_payment_closes_logged", off)
    monkeypatch.setattr(main_module, "_settle_payment_captures_logged", off)


@pytest.fixture(autouse=True)
def app_run_holds_sweep_off(
    monkeypatch: pytest.MonkeyPatch,
) -> Callable[[AppState], Coroutine[Any, Any, None]]:
    """#7535: the app's own run-holds sweep does nothing. The prune Schedule's boot run
    (as in `app_payment_sweep_off`) runs it near its end, still open while the test runs; on a
    loaded runner it lands after the test inserted its runs: it records a LAN run whose
    sequence is gone as stopped (`end_gone_sequences`) and drops the holds of the runs no
    longer in use (`reap_run_holds`), before the test's own read. The real sweep is
    returned for a test that runs it itself."""
    real = main_module._reap_run_holds_logged

    async def off(state: AppState) -> None:
        return None

    monkeypatch.setattr(main_module, "_reap_run_holds_logged", off)
    return real


@pytest.fixture(autouse=True)
def app_warm_listings_sweep_off(
    monkeypatch: pytest.MonkeyPatch,
) -> Callable[[AppState], Coroutine[Any, Any, None]]:
    """#7737: the app's own warm-listings sweep does nothing. The prune Schedule's boot run
    (as in `app_payment_sweep_off`) runs it at a time the test does not choose; with
    `storefront_warm_prices` on (`test_storefront_warm_prices.py`) it starts a published
    listing's default price run beside the test's own pass (`warm_unpriced`), so that pass
    finds the run started already, or the test's recorded starts hold one more. A test
    runs the sweep itself (`swept`). The real sweep is returned for a test that runs it
    itself (#7771)."""
    real = main_module._warm_listings_logged

    async def off(state: AppState) -> None:
        return None

    monkeypatch.setattr(main_module, "_warm_listings_logged", off)
    return real


@pytest.fixture(autouse=True)
def filament_nudges(monkeypatch: pytest.MonkeyPatch) -> list[bool]:
    """#6265 Task 8: the app's filament sync nudges are recorded (each one's ``full``),
    never sent. A nudge starts a sync workflow whose pass reads Bambuddy beside the test's
    own mocked reads, as the spool refresh's Schedule did (#4180 CI). The nudge itself is
    tested on a fake client (`tests/filament/test_bb_sync_nudge.py`)."""
    nudges: list[bool] = []

    def soon(self: FilamentSyncNudger, *, full: bool = False) -> None:
        nudges.append(full)

    async def nudge(
        self: FilamentSyncNudger, *, full: bool = False, raise_errors: bool = False
    ) -> None:
        return None

    monkeypatch.setattr(FilamentSyncNudger, "nudge_soon", soon)
    monkeypatch.setattr(FilamentSyncNudger, "nudge", nudge)
    return nudges


@pytest.fixture(autouse=True)
def filament_signals(monkeypatch: pytest.MonkeyPatch) -> list[str | None]:
    """R-T10-3: the signal-only nudges a save sends when nothing pushes now, recorded (each
    one's ``url``, ``None`` for the configured Bambuddy) and never sent, as
    `filament_nudges` does."""
    signals: list[str | None] = []

    def soon(self: FilamentSyncNudger, url: str | None = None) -> None:
        signals.append(url)

    monkeypatch.setattr(FilamentSyncNudger, "signal_running_soon", soon)
    return signals


@pytest.fixture(autouse=True)
def _clients_wait_for_the_render_build(
    monkeypatch: pytest.MonkeyPatch, workflow_reaper: WorkflowReaper
) -> None:
    """Every `TestClient` an api test enters (this module's `client`, a module's own,
    one around `create_app`) is handed over once its app's in-process worker's build
    serves the render and library queues: a render started before then waits unrouted, and on a
    loaded host (the dev server's SetCurrentVersion taking 10 s) outlived the submit's
    deadline as a 503. An app with no in-process worker is not waited on."""
    enter = TestClient.__enter__

    def entered(self: TestClient) -> TestClient:
        test_client = enter(self)
        state = getattr(getattr(self.app, "state", None), STATE_ATTR, None)
        # #9301: no Go worker serves the costing here, so a read that asks it is unpriced
        # at once; a test that checks values installs `install_go_rule`, which replaces
        # the core.
        if isinstance(state, AppState):
            inventory_core = state.components.get(INVENTORY).core
            inventory_core._temporal = CostUnavailable(inventory_core._temporal)
        settings = state.settings if isinstance(state, AppState) else None
        if settings is None or not settings.temporal_worker_inprocess:
            return test_client
        build_id = settings.revision
        # The library queue too (#4090): its worker is a version of its own deployment,
        # and a command started before that version routes the queue waits unrouted.
        for queue, deployment in (
            (settings.temporal_task_queue_render, DEPLOYMENT_NAME),
            (settings.temporal_task_queue_library, LIBRARY_DEPLOYMENT_NAME),
        ):
            serving = workflow_reaper.run(
                wait_until_build_serves(
                    _reaper_client(workflow_reaper),
                    queue,
                    build_id,
                    timeout=BUILD_SERVES_TIMEOUT,
                    poll=BUILD_SERVES_POLL,
                    max_poll=BUILD_SERVES_MAX_POLL,
                    deployment_name=deployment,
                ),
                # Past the wait's own bound by its last check's describe.
                timeout=BUILD_SERVES_TIMEOUT + 10,
            )
            if not serving:
                self.__exit__(None, None, None)
                pytest.fail(f"build {build_id!r} never came to serve task queue {queue!r}")
        return test_client

    monkeypatch.setattr(TestClient, "__enter__", entered)


def _reaper_client(reaper: WorkflowReaper) -> Client:
    assert reaper.client is not None, "use the reaper as a context manager"
    return reaper.client


@pytest.fixture
def client(app: FastAPI) -> Iterator[TestClient]:
    with TestClient(app) as test_client:
        yield test_client


@pytest.fixture
def recorded_sb_spools(request: pytest.FixtureRequest) -> None:
    """Bambuddy's recorded spools (``inventory-spools.json``) as SB spools of the same
    numbers, linked to them: the Bambuddy path's picker offers SB spools (#6262 Task 7),
    so a test that plans with the recording's ids needs them. Seeded through the app the
    test already drives (a module's own ``*_client`` before ``client``), never a new one:
    a second app would run a second worker on the same task queues. A test that asks for
    no app fixture seeds nothing. ``@pytest.mark.sb_offset(n)`` numbers them n past their
    Bambuddy ids."""
    # Each named fixture is in the test's closure already, so reading it makes nothing new.
    names = [n for n in request.fixturenames if n.endswith("_client") and not n.startswith("_")]
    names += ["client"] if "client" in request.fixturenames else []
    apps = (request.getfixturevalue(name) for name in names)
    app = next((value for value in apps if isinstance(value, TestClient)), None)
    marker = request.node.get_closest_marker("sb_offset")
    if app is not None:
        seed_app_sb_spools(app, offset=marker.args[0] if marker else 0)


@pytest.fixture
def activity_index(client: TestClient) -> ActivityIndex:
    state: AppState = getattr(client.app.state, STATE_ATTR)  # type: ignore[attr-defined]
    return state.components.get(ACTIVITY).index


class SeedActivity(Protocol):
    def __call__(
        self,
        *,
        id: str,
        principal: str = "browser",
        kind: str = "render",
        status: ActivityStatus = "succeeded",
        **fields: Any,
    ) -> None: ...


@pytest.fixture
def seed_activity(activity_index: ActivityIndex) -> SeedActivity:
    """Write one activity row as a source and its route would: the row, then who
    started it. ``session`` and ``via_tool`` go to the attribution, the rest to the row."""

    def seed(
        *,
        id: str,
        principal: str = "browser",
        kind: str = "render",
        status: ActivityStatus = "succeeded",
        **fields: Any,
    ) -> None:
        session = fields.pop("session", None)
        via_tool = fields.pop("via_tool", None)
        row = ActivityRow(
            id=id,
            kind=kind,
            status=status,
            title=fields.pop("title", f"Seeded {id}"),
            source="test",
            source_id=fields.pop("source_id", id),
            **fields,
        )
        with activity_index.pool.connection() as conn, conn.transaction():
            activity_index.upsert_in(
                conn, row, attribution=Attribution(principal, session, via_tool)
            )

    return seed


#: The agent's tables the backend reads: `ai_operations` and `ai_activity_kinds` as the
#: agent's migrations create them.
AGENT_TABLES = """
CREATE TABLE ai_operations (
  id              text PRIMARY KEY,
  kind            text NOT NULL,
  subject         text NOT NULL,
  operation_key   text NOT NULL,
  status          text NOT NULL CHECK (status IN ('running', 'succeeded', 'failed')),
  request         jsonb NOT NULL,
  result          jsonb,
  error           jsonb,
  workflow_id     text NOT NULL,
  workflow_run_id text NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  finished_at     timestamptz,
  principal       text,
  session         text,
  via_tool        text,
  CHECK ((status = 'running') = (finished_at IS NULL))
);
CREATE TABLE ai_activity_kinds (
  key text PRIMARY KEY, label text NOT NULL, facets jsonb NOT NULL, retired_at timestamptz
);
"""


@dataclass
class AgentTables:
    conninfo: str


@pytest.fixture
def agent_tables(pg_conninfo: str) -> AgentTables:
    with psycopg.connect(pg_conninfo, autocommit=True) as conn:
        conn.execute(AGENT_TABLES.encode())
    return AgentTables(pg_conninfo)


def job_file(client: TestClient, job_id: str, name: str) -> Path:
    """Where a finished job's ``model.3mf`` or ``preview.glb`` is."""
    state: AppState = getattr(client.app.state, STATE_ATTR)  # type: ignore[attr-defined]
    result = state.render.store.read(job_id).result
    assert result is not None, f"job {job_id} has no result"
    return (
        state.paths.root / {"model.3mf": result.model_3mf, "preview.glb": result.preview_glb}[name]
    )


def follow_operation(
    client: TestClient, op: dict[str, Any], timeout: float = 60, poll: float = 0.2
) -> dict[str, Any]:
    """Follow a 202's operation (``GET /operations/{id}``) until it is no longer running,
    or ``timeout`` seconds pass; the last read. One loop for every test that follows
    one (#2827), at the 0.2 s most of them polled at (review #3007)."""
    deadline = time.monotonic() + timeout
    while op["status"] == "running" and time.monotonic() < deadline:
        time.sleep(poll)
        response = client.get(f"/api/v1/operations/{op['id']}")
        assert response.status_code == 200, response.text
        op = response.json()
    return op


def set_plate_image(client: TestClient, job_id: str, cover: bytes | None) -> None:
    """Make ``cover`` the finished job's plate image, or leave it none. A real render
    draws its own, except when the cover step times out (and on a loaded machine it
    may), so a test that needs a known image, or none, sets it before saving."""
    path = job_file(client, job_id, "model.3mf")
    with zipfile.ZipFile(path) as archive:
        kept = [
            (info, archive.read(info))
            for info in archive.infolist()
            if not (info.filename.startswith("Metadata/plate_") and info.filename.endswith(".png"))
        ]
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as archive:
        for info, data in kept:
            archive.writestr(info, data)
        if cover is not None:
            archive.writestr(PLATE_THUMBNAIL, cover)


def read_stored(conninfo: str) -> dict[str, Any]:
    """What the settings store persisted, read straight from its tables rather than
    through the store: ``settings`` rows by name, plus the per-model choices and
    per-printer plates under the names they have on ``StoredSettings``."""
    with psycopg.connect(conninfo) as conn:
        stored: dict[str, Any] = dict(conn.execute("SELECT name, value FROM settings").fetchall())
        stored["model_print_choices"] = dict(
            conn.execute("SELECT model_id, choices FROM model_print_choices").fetchall()
        )
        stored["printer_bed_types"] = {
            str(printer_id): bed_type
            for printer_id, bed_type in conn.execute(
                "SELECT p.bambuddy_printer_id, b.bed_type FROM printer_bed_types AS b"
                " JOIN printers AS p ON p.id = b.printer"
                " WHERE p.bambuddy_printer_id IS NOT NULL"
            ).fetchall()
        }
    return stored


def wait_for_job(client: TestClient, job_id: str, timeout: float = 60) -> dict[str, Any]:
    """The render runs on the app's in-process worker, so poll until it settles."""
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        body: dict[str, Any] = client.get(f"/api/v1/jobs/{job_id}").json()
        if body["status"] in ("done", "failed", "cancelled"):
            return body
        time.sleep(0.05)
    raise AssertionError(f"job {job_id} never finished")
