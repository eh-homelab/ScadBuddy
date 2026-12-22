from __future__ import annotations

import fcntl
import functools
import importlib.util
import inspect
import json
import os
import shutil
import socket
import struct
import subprocess
import sys
import threading
import time
import uuid
import zipfile
import zlib
from collections.abc import Callable, Iterator, Mapping
from datetime import timedelta
from ipaddress import ip_address
from pathlib import Path
from typing import Any

import numpy as np
import psycopg
import pytest
import trimesh
from opentelemetry import trace
from opentelemetry.sdk.trace import ReadableSpan, TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter
from opentelemetry.trace import SpanKind
from psycopg import Connection, sql
from psycopg.conninfo import conninfo_to_dict, make_conninfo
from psycopg.rows import DictRow, dict_row
from psycopg.types.json import Jsonb
from psycopg_pool import ConnectionPool
from temporalio.worker import _workflow as temporal_workflow_worker

from scadbuddy import main as scadbuddy_main
from scadbuddy.api.deps import AppState
from scadbuddy.api.jobs import forget_unreadable_notes_logs
from scadbuddy.bambuddy.catalogue import forget_catalogues
from scadbuddy.bambuddy.print_run import forget_out_of_memory_logs, forget_tower_checks
from scadbuddy.bambuddy.tower_check import forget_laid_out
from scadbuddy.core import settings as settings_module
from scadbuddy.core.config import Config, load_config
from scadbuddy.core.paths import DataPaths
from scadbuddy.core.settings import Settings
from scadbuddy.core.trace_scrub import ScrubbingSpanExporter
from scadbuddy.core.tracing import DEFAULT_SAMPLER, adopt_provider
from scadbuddy.inventory.pricer import forget_go_down
from scadbuddy.library import url_import
from scadbuddy.library.assets import AssetStore
from scadbuddy.library.history import GIT, git_env
from scadbuddy.render import confinement
from scadbuddy.render.job_models import Job, JobResult, now
from scadbuddy.render.jobs import render_job
from scadbuddy.render.objects3mf import forget_plate_boxes
from scadbuddy.render.pg_store import migrate
from scadbuddy.render.schema import ParamValue
from scadbuddy.workflows.commands import start_command
from tests.support import shared_routes
from tests.support.rack_guard import foreign_rack_errors
from tests.support.temporal import (
    TEST_TEMPORAL_ADDRESS_ENV,
    TEST_TEMPORAL_DEV_SERVER_ENV,
    temporal_available,
)

shared_routes.install()

FIXTURES = Path(__file__).parent / "fixtures"
GOLDEN = Path(__file__).parent / "golden"

#: Every span any test makes, after the same scrub production uses (spec §6).
_SPANS = InMemorySpanExporter()
_provider = adopt_provider(TracerProvider(sampler=DEFAULT_SAMPLER))
_provider.add_span_processor(SimpleSpanProcessor(ScrubbingSpanExporter(_SPANS)))
trace.set_tracer_provider(_provider)


#: Every app a test starts binds its CRUD listener to a free port (#5298): on the fixed
#: default, two xdist workers' apps (or a developer's own API) would collide.
settings_module.DEFAULT_CRUD_PORT = 0

#: The SDK fails a workflow task whose activation runs past 2 s as a deadlock
#: (`temporalio.worker._workflow`, `_deadlock_timeout_seconds`). On a CI runner starved by
#: a shard's other xdist workers, a plain activation paused that long and failed a test
#: (#7443). Every test worker gets this larger bound: a pause passes, a real deadlock still
#: fails the task. Not `debug_mode`, which also turns the bound off entirely.
TEST_DEADLOCK_SECONDS = 30
#: The SDK's own bound, for a test that needs the detector to fire as it does in production.
SDK_DEADLOCK_SECONDS = 2

_sdk_workflow_worker_init = temporal_workflow_worker._WorkflowWorker.__init__
# The patch leans on a private class and attribute: a temporalio release that renames
# either fails the session here, not every Worker or, worse, no test at all.
assert "_deadlock_timeout_seconds = None if self._debug_mode else 2" in inspect.getsource(
    _sdk_workflow_worker_init
), "temporalio's deadlock bound moved: re-check tests/conftest.py's patch (#7443)"


@functools.wraps(_sdk_workflow_worker_init)
def _patient_workflow_worker_init(self: Any, *args: Any, **kwargs: Any) -> None:
    _sdk_workflow_worker_init(self, *args, **kwargs)
    if self._deadlock_timeout_seconds is not None:
        self._deadlock_timeout_seconds = TEST_DEADLOCK_SECONDS


temporal_workflow_worker._WorkflowWorker.__init__ = _patient_workflow_worker_init  # type: ignore[method-assign]


@pytest.fixture
def sdk_deadlock_bound(monkeypatch: pytest.MonkeyPatch) -> None:
    """Every worker the test builds keeps the SDK's 2 s bound, its own or one a helper
    builds (`verify_pipeline.verify`): a test whose activation never yields needs the
    detector to fire as in production. With the session's 30 s, the worker's shutdown
    waited for the stuck activation until the detector fired (#7522). The bound is read
    when a worker is built, so a worker built in a fixture that pytest sets up before
    this one keeps the 30 s bound: build it in the test, or in a fixture that takes this
    one (#7539)."""
    monkeypatch.setitem(globals(), "TEST_DEADLOCK_SECONDS", SDK_DEADLOCK_SECONDS)


@pytest.fixture(autouse=True)
def _agent_migrations(request: pytest.FixtureRequest, monkeypatch: pytest.MonkeyPatch) -> None:
    """The API applies the agent's migrations at start (#5299 D6), about a second per
    schema. Most tests' apps read no `ai_*` table, and the ones that do make the few they
    read by hand, so a test's app skips them unless the test is marked `agent_migrations`
    (`tests/api/test_agent_migrations_at_start.py`)."""
    if request.node.get_closest_marker("agent_migrations") is None:
        monkeypatch.setattr(scadbuddy_main, "_migrate_agent_at_start", lambda state: None)


@pytest.fixture(autouse=True)
def app_template_copy_off(request: pytest.FixtureRequest, monkeypatch: pytest.MonkeyPatch) -> None:
    """#7317: the app's background start copy of the templates' files to rows does
    nothing, unless the test is marked `template_copy`. It walks every template and
    writes their rows at a time the test does not choose, beside the writes the test
    makes itself, and holds the per-database copy lock that a test calling
    `copy_templates` takes too. The first copy (`main._first_template_copy`) still runs,
    before the app serves, as the database has no finished run: the lists read only rows
    (phase 3). A test that writes template files by hand after its app started calls
    `tests/support/template_rows.py` `sync_template_rows`."""
    if request.node.get_closest_marker("template_copy") is not None:
        return

    async def off(state: AppState, *, stop: threading.Event) -> None:
        return None

    monkeypatch.setattr(scadbuddy_main, "_copy_templates_logged", off)


@pytest.fixture(autouse=True)
def _clear_spans() -> Iterator[None]:
    """Every test's spans go after it, whether it read them or not: the exporter lives
    for the whole session and would otherwise hold every span every test made."""
    yield
    _SPANS.clear()


@pytest.fixture(autouse=True)
def _forget_catalogues() -> Iterator[None]:
    """The dialog keeps what it parsed of Bambuddy's preset catalogue in process
    (#2361, #2978); each test mocks its own, so none outlives the test that read it."""
    forget_catalogues()
    yield
    forget_catalogues()


@pytest.fixture(autouse=True)
def _forget_laid_out() -> Iterator[None]:
    """The tower check keeps laid-out files by payload digest and printer (#6796); a
    test's stubbed layout must not answer another test's check of the same bytes (#6833).
    The plates' boxes are kept by payload digest too (`objects3mf.plate_boxes`)."""
    forget_laid_out()
    forget_plate_boxes()
    forget_tower_checks()
    yield
    forget_laid_out()
    forget_plate_boxes()
    forget_tower_checks()


@pytest.fixture(autouse=True)
def _forget_out_of_memory_logs() -> Iterator[None]:
    """A check's out-of-memory traceback is logged once per interval per subject
    (#4632); each test starts with none logged."""
    forget_out_of_memory_logs()
    yield
    forget_out_of_memory_logs()


@pytest.fixture(autouse=True)
def _forget_go_down() -> Iterator[None]:
    """Every `Pricer` of the process remembers Go out of reach for a while
    (`inventory/pricer.py` ``GO_DOWN_MEMO``); one test's Go out of reach must not keep
    another's from asking Go."""
    forget_go_down()
    yield
    forget_go_down()


@pytest.fixture(autouse=True)
def _forget_unreadable_notes_logs() -> Iterator[None]:
    """An arrange row's unreadable notes are logged once per job per process (#4709);
    each test starts with none logged, so no test inherits another's record."""
    forget_unreadable_notes_logs()
    yield
    forget_unreadable_notes_logs()


@pytest.fixture
def spans() -> InMemorySpanExporter:
    return _SPANS


@pytest.fixture
def health_socket() -> Iterator[socket.socket]:
    """A socket bound to a free port, for a worker's health server to serve on (#3807).
    Held from picking the port to serving it: a port picked, let go and bound again
    later can be taken by anything else on the runner in between."""
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        yield sock


def wait_for_span(
    spans: InMemorySpanExporter, predicate: Callable[[ReadableSpan], bool], timeout: float = 30
) -> ReadableSpan:
    """Spans end on the worker's own tasks after the job settles: poll, bounded."""
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        for finished in spans.get_finished_spans():
            if predicate(finished):
                return finished
        time.sleep(0.05)
    raise AssertionError("no matching span was recorded")


def http_server_span(span: ReadableSpan) -> bool:
    """An HTTP request's server span. Temporal's ``TracingInterceptor`` makes its
    RunWorkflow/RunActivity spans SERVER too, and the housekeeping Schedules (#1054)
    run activities while an app is up, so a SERVER kind alone may be either."""
    scope = span.instrumentation_scope
    return span.kind == SpanKind.SERVER and not (
        scope is not None and scope.name.startswith("temporalio")
    )


def load_fixture_param(stem: str) -> dict[str, Any]:
    data: dict[str, Any] = json.loads((FIXTURES / f"{stem}.param").read_text(encoding="utf-8"))
    return data


def load_fixture_source(stem: str) -> str:
    return (FIXTURES / f"{stem}.scad").read_text(encoding="utf-8")


def openscad_binary() -> str | None:
    return shutil.which(load_config().openscad)


def fixtures_missing() -> str | None:
    from tests.support.fixtures import fixtures_missing as missing

    return missing()


def openscad_lsp_binary() -> str | None:
    return shutil.which(load_config().openscad_lsp)


def git_binary() -> str | None:
    """`git` is baked into every image stage, so this skip is dead where CI runs
    the suite -- it is a developer convenience, not a supported configuration."""
    return shutil.which(GIT)


def make_library_upstream(root: Path, versions: dict[str, str]) -> tuple[str, dict[str, str]]:
    """A bare repository standing in for a library's upstream (#93): one commit and
    one tag per entry of ``versions`` (tag -> the ``std.scad`` at that tag).

    Returns its ``file://`` URL and each tag's commit. Local, so the library tests
    exercise the real ``git clone`` without ever touching the network.
    """
    work = root / "upstream-work"
    bare = root / "upstream.git"
    env = git_env()

    def git(*args: str, cwd: Path = work) -> str:
        return subprocess.run(
            [GIT, *args], cwd=cwd, env=env, capture_output=True, text=True, check=True
        ).stdout.strip()

    work.mkdir(parents=True)
    git("init", "--initial-branch=main", ".")
    commits: dict[str, str] = {}
    for tag, source in versions.items():
        (work / "std.scad").write_text(source, encoding="utf-8")
        git("add", "-A")
        git("commit", "-m", f"release {tag}")
        git("tag", tag)
        commits[tag] = git("rev-parse", "HEAD")
    git("clone", "--bare", str(work), str(bare), cwd=root)
    return f"file://{bare}", commits


def installed_font_families() -> str:
    """`fc-list` output, lowercased. Empty when fontconfig is absent — which reads as
    "the family is missing", the safe answer: a missing face is substituted silently."""
    if shutil.which("fc-list") is None:
        return ""
    return subprocess.run(["fc-list"], capture_output=True, text=True, check=False).stdout.lower()


@pytest.fixture(autouse=True)
def _skip_without_openscad(request: pytest.FixtureRequest) -> None:
    if request.node.get_closest_marker("requires_openscad") and openscad_binary() is None:
        pytest.skip("openscad is not on PATH")


#: A real printer for the LAN client's live tests (#3823); unset, they skip.
PRINTER_ENV = (
    "SCADBUDDY_TEST_PRINTER_HOST",
    "SCADBUDDY_TEST_PRINTER_SERIAL",
    "SCADBUDDY_TEST_PRINTER_ACCESS_CODE",
)
# Read at import, as the database URL is: the API tests scrub SCADBUDDY_* variables.
_PRINTER = {name: os.environ.get(name) or None for name in PRINTER_ENV}


def printer_env() -> dict[str, str] | None:
    """``host``, ``serial`` and ``access_code`` of the test printer, or None."""
    if any(value is None for value in _PRINTER.values()):
        return None
    host, serial, code = (_PRINTER[name] or "" for name in PRINTER_ENV)
    return {"host": host, "serial": serial, "access_code": code}


@pytest.fixture(autouse=True)
def _skip_without_printer(request: pytest.FixtureRequest) -> None:
    if request.node.get_closest_marker("requires_printer") and printer_env() is None:
        pytest.skip(f"no test printer: set {', '.join(PRINTER_ENV)}")


@pytest.fixture(autouse=True)
def _skip_without_fixtures(request: pytest.FixtureRequest) -> None:
    if not request.node.get_closest_marker("requires_fixtures"):
        return
    missing = fixtures_missing()
    if missing is None:
        return
    if os.environ.get("SCADBUDDY_TEST_FIXTURES"):
        pytest.fail(f"SCADBUDDY_TEST_FIXTURES is set, but {missing}")
    pytest.skip(missing)


@pytest.fixture(autouse=True)
def _sandbox_only_real_openscad(
    request: pytest.FixtureRequest, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The fake openscads are scripts reading and writing the test's own files, which
    the sandbox (#994) rightly refuses them; a test of the real binary keeps it."""
    if not request.node.get_closest_marker("requires_openscad"):
        monkeypatch.setattr(confinement, "landlock_abi", lambda: 0)


@pytest.fixture(autouse=True)
def _skip_without_openscad_lsp(request: pytest.FixtureRequest) -> None:
    if request.node.get_closest_marker("requires_openscad_lsp") and openscad_lsp_binary() is None:
        pytest.skip("openscad-lsp is not on PATH")


#: Set to ``1`` to make a `requires_chromium` test fail, not skip, when Playwright's
#: Chromium is missing (#6625: the profile-fetch image's run must not skip silently).
#: Read at import, as the database URL is.
TEST_CHROMIUM_REQUIRED_ENV = "SCADBUDDY_TEST_CHROMIUM_REQUIRED"
_CHROMIUM_REQUIRED = os.environ.get(TEST_CHROMIUM_REQUIRED_ENV) == "1"


@functools.cache
def chromium_missing() -> str | None:
    """Why Playwright's Chromium cannot run here, or None. Asked in a child process,
    because Playwright's sync API refuses to start inside a running event loop."""
    if importlib.util.find_spec("playwright") is None:
        return "Playwright for Python is not installed (uv sync --group profile-fetch)"
    probe = subprocess.run(
        [
            sys.executable,
            "-c",
            "from playwright.sync_api import sync_playwright\n"
            "with sync_playwright() as p:\n"
            "    print(p.chromium.executable_path)",
        ],
        capture_output=True,
        text=True,
        timeout=120,
        check=False,
    )
    path = probe.stdout.strip()
    if probe.returncode != 0 or not path or not Path(path).is_file():
        return "Playwright's Chromium is not installed (uv run playwright install chromium)"
    return None


@pytest.fixture(autouse=True)
def _skip_without_chromium(request: pytest.FixtureRequest) -> None:
    if not request.node.get_closest_marker("requires_chromium"):
        return
    missing = chromium_missing()
    if missing is None:
        return
    if _CHROMIUM_REQUIRED:
        pytest.fail(f"{TEST_CHROMIUM_REQUIRED_ENV}=1, but {missing}")
    pytest.skip(missing)


#: A Postgres the tests may create and drop schemas in. Unset, `requires_postgres`
#: tests skip; CI sets it to a service container.
TEST_DATABASE_URL_ENV = "SCADBUDDY_TEST_DATABASE_URL"


# Read once, at import: the API tests scrub every SCADBUDDY_* variable from the
# environment so none leaks into their Settings.
_POSTGRES_URL = os.environ.get(TEST_DATABASE_URL_ENV) or None


def postgres_url() -> str | None:
    return _POSTGRES_URL


@pytest.fixture(autouse=True)
def _skip_without_postgres(request: pytest.FixtureRequest) -> None:
    if request.node.get_closest_marker("requires_postgres") and postgres_url() is None:
        pytest.skip(f"{TEST_DATABASE_URL_ENV} is not set")


#: Where the image puts Bambu Studio's BBL profiles; read once, at import, as the
#: Postgres URL is, since the API tests scrub every SCADBUDDY_* variable.
SLICER_PROFILES_DIR = Path(
    os.environ.get("SCADBUDDY_SLICER_PROFILES_DIR") or "/opt/slicer-profiles"
)


@pytest.fixture(autouse=True)
def _skip_without_slicer_profiles(request: pytest.FixtureRequest) -> None:
    if (
        request.node.get_closest_marker("requires_slicer_profiles")
        and not (SLICER_PROFILES_DIR / "BBL.json").is_file()
    ):
        pytest.skip(
            f"no Bambu Studio profiles: {SLICER_PROFILES_DIR / 'BBL.json'} is missing"
            " (set SCADBUDDY_SLICER_PROFILES_DIR; the app and test images ship them)"
        )


@pytest.fixture(autouse=True)
def _inline_stock_workflows(
    request: pytest.FixtureRequest, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#6949 K1 Task 16: an app under test runs the orders' stock workflows in line
    (`tests/support/order_stock.py`), with phase 2's stock writes standing for Go, so a
    test that fulfils an item needs no Temporal. A test marked `real_stock_workflows`
    (`tests/workflows/test_order_stock.py`) keeps the app's Temporal starter."""
    if request.node.get_closest_marker("real_stock_workflows"):
        return
    from scadbuddy.orders import stock_start
    from tests.support.order_stock import inline_starter

    monkeypatch.setattr(stock_start, "make_starter", inline_starter)


@pytest.fixture(autouse=True)
def _skip_without_temporal(request: pytest.FixtureRequest) -> None:
    if request.node.get_closest_marker("requires_temporal") and not temporal_available():
        pytest.skip(
            f"no Temporal: set {TEST_TEMPORAL_ADDRESS_ENV} (a running server) or"
            f" {TEST_TEMPORAL_DEV_SERVER_ENV} (a temporal CLI), or put `temporal` on PATH"
        )


#: The answer deadline `start_command` takes when its caller names none: a route's
#: inline window and its accept bound. Production's 10 s is a promise about latency
#: that a loaded machine breaks (a 202, or a 503 `command-still-accepting`, where the
#: test asserts the final answer), so tests wait this long instead. A test of the
#: deadline itself names one, or sets this default back. The print route names its own,
#: which `tests/api/conftest.py` sets (review #1316 4a).
TEST_ANSWER_DEADLINE = timedelta(seconds=60)


@pytest.fixture(autouse=True)
def _answer_deadline(monkeypatch: pytest.MonkeyPatch) -> None:
    defaults = start_command.__kwdefaults__
    assert defaults is not None
    monkeypatch.setitem(defaults, "deadline", TEST_ANSWER_DEADLINE)


#: For a `Settings` whose app never starts: the database URL is required (#401), but
#: nothing is dialled until the lifespan opens the stores.
UNUSED_DATABASE_URL = "postgresql://unused.invalid/scadbuddy"

#: The same for the Temporal address (#546). Nothing listens on port 1, and the API's
#: client is lazy, so an app built with it boots and its renders wait, unstarted.
UNUSED_TEMPORAL_ADDRESS = "127.0.0.1:1"


@pytest.fixture(scope="session")
def _pg_database_url() -> Iterator[str | None]:
    """The database this process's tests make their own databases from: the test database
    itself, or under pytest-xdist one of its own per worker, dropped afterwards. It and
    every database named after it (`_pg_template`, `pg_conninfo`) left by a killed run
    are dropped first."""
    url = postgres_url()
    worker = os.environ.get("PYTEST_XDIST_WORKER")
    if url is None or worker is None:
        yield url
        return
    database = f"{conninfo_to_dict(url).get('dbname') or 'postgres'}_{worker}"
    with psycopg.connect(url, autocommit=True) as conn:
        left = conn.execute(
            "SELECT datname FROM pg_database WHERE datname = %s OR starts_with(datname, %s)",
            (database, f"{database}_"),
        ).fetchall()
        for (name,) in left:
            _drop_database(conn, name)
        conn.execute(sql.SQL("CREATE DATABASE {}").format(sql.Identifier(database)))
    try:
        yield make_conninfo(url, dbname=database)
    finally:
        with psycopg.connect(url, autocommit=True) as conn:
            _drop_database(conn, database)


def _drop_database(conn: Connection[Any], name: str) -> None:
    conn.execute(sql.SQL("DROP DATABASE IF EXISTS {} WITH (FORCE)").format(sql.Identifier(name)))


def _named_after(url: str) -> str:
    """A new database's name, from the one ``url`` names."""
    return f"{conninfo_to_dict(url).get('dbname') or 'postgres'}_{uuid.uuid4().hex[:12]}"


@pytest.fixture(scope="session")
def _pg_template(_pg_database_url: str | None) -> Iterator[str | None]:
    """The database `pg_conninfo` clones: the backend's migrations applied, and the agent's
    not, as a test's app skips them (`_agent_migrations`)."""
    url = _pg_database_url
    if url is None:
        yield None
        return
    name = _named_after(url)
    with psycopg.connect(url, autocommit=True) as conn:
        conn.execute(sql.SQL("CREATE DATABASE {}").format(sql.Identifier(name)))
    try:
        with psycopg.connect(make_conninfo(url, dbname=name), autocommit=True) as conn:
            migrate(conn)
            # The migrations publish history events (#6949: the property history's
            # back-fill, the item kinds' schemas). A test starts with the log as it was
            # before them: empty, from seq 1, behind the history subscriber's cursor.
            conn.execute("TRUNCATE events RESTART IDENTITY")
        yield name
    finally:
        with psycopg.connect(url, autocommit=True) as conn:
            _drop_database(conn, name)


@pytest.fixture
def pg_conninfo(
    request: pytest.FixtureRequest, _pg_database_url: str | None, _pg_template: str | None
) -> Iterator[str]:
    """A throwaway database on the test Postgres, dropped afterwards: a clone of the
    migrated `_pg_template`, or empty for a test marked `pg_empty`. Its own database, as
    advisory locks (`migrate`'s fixed MIGRATION_LOCK among them) and LISTEN/NOTIFY
    channels (the event bus's `scadbuddy_events`) are per DATABASE.

    Skips the test without a Postgres: every test that starts the app needs it, since the
    settings live in Postgres (#401).
    """
    url = _pg_database_url
    if url is None or _pg_template is None:
        pytest.skip(f"{TEST_DATABASE_URL_ENV} is not set")
    name = _named_after(url)
    empty = request.node.get_closest_marker("pg_empty") is not None
    create = sql.SQL("CREATE DATABASE {} TEMPLATE {}").format(
        sql.Identifier(name), sql.Identifier("template1" if empty else _pg_template)
    )
    with psycopg.connect(url, autocommit=True) as conn:
        conn.execute(create)
    try:
        yield make_conninfo(url, dbname=name)
    finally:
        with psycopg.connect(url, autocommit=True) as conn:
            _drop_database(conn, name)


PgPool = ConnectionPool[Connection[DictRow]]


def open_pg_pool(conninfo: str, *, size: int = 4) -> PgPool:
    """A migrated pool on ``conninfo``, shaped as the render queue's (autocommit, dict
    rows): what the stores that keep no pool of their own are given."""
    pool: PgPool = ConnectionPool(
        conninfo,
        min_size=1,
        max_size=size,
        open=False,
        connection_class=Connection[DictRow],
        kwargs={"autocommit": True, "row_factory": dict_row},
    )
    pool.open(wait=True, timeout=30)
    with pool.connection() as conn:
        migrate(conn)
    return pool


@pytest.fixture
def pg_pool(pg_conninfo: str) -> Iterator[PgPool]:
    """`open_pg_pool` on the test's throwaway database, closed afterwards."""
    pool = open_pg_pool(pg_conninfo)
    try:
        yield pool
    finally:
        pool.close()


HistoryRows = Callable[..., None]

_PROPERTY_HISTORY = ("event_seq", "entity_id", "kind", "ref", "key", "op", "old", "new", "source")
_SCHEMA_HISTORY = ("event_seq", "owner", "old", "new")


def _history_rows(conn: Connection[Any], *rows: Mapping[str, Any]) -> None:
    """Insert history rows as the history subscriber (scadbuddy-core, Go) writes them: a
    row with an ``owner`` into `entity_property_schema_history`, any other into
    `entity_property_history`. ``at`` is now and ``actor`` the browser unless given; the
    JSON columns take Python values."""
    for row in rows:
        schema = "owner" in row
        columns = _SCHEMA_HISTORY if schema else _PROPERTY_HISTORY
        values = [
            Jsonb(row.get(c)) if c in ("old", "new") and row.get(c) is not None else row.get(c)
            for c in columns
        ]
        table = "entity_property_schema_history" if schema else "entity_property_history"
        conn.execute(
            sql.SQL("INSERT INTO {} ({}, at, actor) VALUES ({}, coalesce(%s, now()), %s)").format(
                sql.Identifier(table),
                sql.SQL(", ").join(map(sql.Identifier, columns)),
                sql.SQL(", ").join(sql.Placeholder() * len(columns)),
            ),
            (*values, row.get("at"), Jsonb(row.get("actor", {"kind": "browser"}))),
        )


@pytest.fixture
def history_rows() -> HistoryRows:
    """`_history_rows`: Python does not run the Go history subscriber, so a test of a
    history read writes its rows."""
    return _history_rows


MODEL_SLUG = "demo"

# A stand-in for the real binary: enough to answer --version and to export a .param,
# so the routes that shell out are exercised where no openscad is installed.
FAKE_OPENSCAD = """#!/usr/bin/env python3
import json
import os
import pathlib
import shutil
import sys
import time

args = sys.argv[1:]
# Test settings sit beside the binary: the backend passes openscad no FAKE_* variable.
sidecar = pathlib.Path(sys.argv[0]).with_name("fake-env.json")
settings = json.loads(sidecar.read_text(encoding="utf-8")) if sidecar.is_file() else {}

# Lets a test count how many times openscad was actually run.
log = settings.get("FAKE_OPENSCAD_LOG")
if log:
    with open(log, "a", encoding="utf-8") as handle:
        handle.write(" ".join(args) + "\\n")
# And what OPENSCADPATH it was given (#93).
path_log = settings.get("FAKE_OPENSCAD_PATH_LOG")
if path_log:
    with open(path_log, "a", encoding="utf-8") as handle:
        handle.write(os.environ.get("OPENSCADPATH", "") + "\\n")
if "--version" in args:
    print("OpenSCAD version 2099.01.01", file=sys.stderr)  # the real one uses stderr too
    raise SystemExit(0)

out = None
for index, arg in enumerate(args):
    if arg == "-o" and index + 1 < len(args):
        out = args[index + 1]

source = pathlib.Path(args[-1])
text = source.read_text(encoding="utf-8", errors="replace") if source.is_file() else ""
if "%%NOBOSL2%%" in text:
    # The warning OpenSCAD prints for an include no pin covers, before the rest (#8638).
    print(
        "WARNING: Can't find include file 'BOSL2/std.scad'. in file model.scad, line 1",
        file=sys.stderr,
    )

if "%%FAIL%%" in text:
    print("ERROR: Parser error: syntax error", file=sys.stderr)
    raise SystemExit(1)

if "%%BADPARAM%%" in text and out is not None and out.endswith(".param"):
    # Exit 0, and an export with a parameter that has no name.
    pathlib.Path(out).write_text(json.dumps({"parameters": [{"type": "number"}]}))
    raise SystemExit(0)

if "%%RANGED%%" in text and out is not None and out.endswith(".param"):
    # A customizer range and a select, as `// [1:100]` and `// [a, b]` export (#432).
    pathlib.Path(out).write_text(
        json.dumps(
            {
                "parameters": [
                    {"name": "width", "type": "number", "initial": 10, "group": "Main",
                     "min": 1, "max": 100, "step": 1},
                    {"name": "shape", "type": "string", "initial": "round", "group": "Main",
                     "options": [{"name": "Round", "value": "round"},
                                 {"name": "Square", "value": "square"}]},
                ],
            }
        )
    )
    raise SystemExit(0)

if "%%LISTING%%" in text and out is not None and out.endswith(".param"):
    # A storefront listing's template (#5282): a ranged width, a free height (its
    # default read from the source's `height = N;`), a `// color` parameter (typed by
    # the source scan), a select, and a hidden colour `trim` when the source sets one.
    height = next(
        (float(line.split("=")[1].strip(" ;")) for line in text.splitlines()
         if line.startswith("height =")),
        5,
    )
    parameters = [
        {"name": "width", "type": "number", "initial": 50, "group": "Main",
         "min": 10, "max": 100, "step": 1},
        {"name": "height", "type": "number", "initial": int(height), "group": "Main"},
        {"name": "colour", "type": "string", "initial": "#FF0000", "group": "Main"},
        {"name": "shape", "type": "string", "initial": "round", "group": "Main",
         "options": [{"name": "Round", "value": "round"},
                     {"name": "Square", "value": "square"}]},
    ]
    if "%%TWO_COLOURS%%" in text:
        # A second colour a customer picks (#6152, #6258: one material per print).
        parameters.append(
            {"name": "trim", "type": "string", "initial": "#FF0000", "group": "Main"}
        )
    elif "trim =" in text:
        parameters.append(
            {"name": "trim", "type": "string", "initial": "#00FF00", "group": "Hidden"}
        )
    pathlib.Path(out).write_text(json.dumps({"title": "Listing", "parameters": parameters}))
    raise SystemExit(0)

if out is not None and out.endswith(".3mf"):
    # The API tests' render (tests/api/conftest.py): `width=999` fails as a template
    # that could not open its picture does; anything else prints FAKE_STDERR and
    # exports the 3MF named FAKE_3MF, if any.
    if any(arg.startswith("width=999") for arg in args):
        print("WARNING: The file 'pic.svg' couldn't be opened", file=sys.stderr)
        print("ERROR: something broke", file=sys.stderr)
        raise SystemExit(1)
    fail_while = settings.get("FAKE_FAIL_WHILE")
    if (
        fail_while
        and pathlib.Path(fail_while["file"]).exists()
        and any(fail_while["arg"] in arg for arg in args)
    ):
        # A render of the arg that fails while the file is there (#6299 review).
        print("ERROR: something broke", file=sys.stderr)
        raise SystemExit(1)
    for line in settings.get("FAKE_STDERR", []):
        print(line, file=sys.stderr)
    hold = settings.get("FAKE_HOLD")
    if hold:
        # A render that runs until the test lets it go (or 60 s pass).
        pathlib.Path(hold["started"]).touch()
        for _ in range(1200):
            if pathlib.Path(hold["release"]).exists():
                break
            time.sleep(0.05)
    picked = settings.get("FAKE_3MF_IF")
    if picked and any(picked["arg"] in arg for arg in args):
        # Another 3MF for a render of that arg (#6922).
        shutil.copyfile(picked["file"], out)
    elif "FAKE_3MF" in settings:
        shutil.copyfile(settings["FAKE_3MF"], out)
    raise SystemExit(0)

if out is not None and out.endswith(".param"):
    pathlib.Path(out).write_text(
        json.dumps(
            {
                "title": "Fake",
                "parameters": [
                    {"name": "width", "type": "number", "initial": 10, "group": "Main"},
                    {"name": "label", "type": "string", "initial": "hi", "group": "Main"},
                ],
            }
        )
    )
raise SystemExit(0)
"""


@pytest.fixture
def fake_openscad(tmp_path: Path) -> str:
    binary = tmp_path / "fake-openscad"
    binary.write_text(FAKE_OPENSCAD, encoding="utf-8")
    binary.chmod(0o755)
    return str(binary)


@pytest.fixture
def data_dir(tmp_path: Path) -> Path:
    return tmp_path / "data"


@pytest.fixture
def seed_dir(tmp_path: Path) -> Path:
    directory = tmp_path / "seed"
    directory.mkdir()
    return directory


@pytest.fixture
def settings(data_dir: Path, seed_dir: Path, fake_openscad: str, pg_conninfo: str) -> Settings:
    """The app's settings, on a throwaway Postgres database: it will not start without one."""
    return Settings(
        openscad=fake_openscad,
        data_dir=data_dir,
        seed_models_dir=seed_dir,
        frontend_dir=Path("/nonexistent"),
        database_url=pg_conninfo,
        temporal_address=UNUSED_TEMPORAL_ADDRESS,
        # Off, so no test renders a preview behind its back; `test_previews`
        # turns them on with a stub render.
        preview_renders=False,
        # Off, so no test's flow list holds a flow it did not register;
        # `tests/flows/test_order_fulfilment_flow.py` registers it itself.
        orders_builtin_flow=False,
        # Off for the same reason; `tests/flows/test_invoice_import_flow.py` registers it.
        invoice_import_flow=False,
        # Off for the same reason; `tests/flows/test_invoice_backfill_flow.py` registers it.
        invoice_backfill_flow=False,
        # Off for the same reason; `tests/flows/test_plate_clear_flow.py` registers it.
        plate_clear_flow=False,
        camera_builtin_flows=False,
        # Off, so no publish renders and slices behind a test's back;
        # `tests/api/test_storefront_warm_prices.py` turns it on (#6922).
        storefront_warm_prices=False,
    )


@pytest.fixture
def paths(data_dir: Path) -> DataPaths:
    data = DataPaths(data_dir)
    data.ensure()
    return data


@pytest.fixture
def model(paths: DataPaths) -> str:
    paths.model_dir(MODEL_SLUG).mkdir(parents=True, exist_ok=True)
    paths.model_source(MODEL_SLUG).write_text('width = 10;\nlabel = "hi";\n', encoding="utf-8")
    paths.model_meta(MODEL_SLUG).write_text(
        json.dumps({"name": "Demo", "description": "a demo", "tags": ["test"]}) + "\n",
        encoding="utf-8",
    )
    return MODEL_SLUG


@pytest.fixture(autouse=True)
def _no_image_library_seed(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    """Inside the test image, /app/libraries holds the baked-in BOSL2; an app a test
    starts must not copy it into every temporary data directory. A test of the
    seed passes ``seed_libraries_dir`` explicitly."""
    monkeypatch.setattr(settings_module, "CONTAINER_SEED_LIBRARIES_DIR", tmp_path / "no-seed")


@pytest.fixture(autouse=True)
def _skip_without_git(request: pytest.FixtureRequest) -> None:
    if request.node.get_closest_marker("requires_git") and git_binary() is None:
        pytest.skip("git is not on PATH")


def write_openscad_3mf(
    path: Path,
    parts: list[tuple[str, str, Any]],
    *,
    default_colour: str = "#F9D72C00",
) -> Path:
    """Write a 3MF shaped like OpenSCAD's Manifold export: one object, basematerials,
    per-triangle material index, index 0 reserved for an unused Default."""
    bases = [f'<base name="Default" displaycolor="{default_colour}" />']
    vertices: list[str] = []
    triangles: list[str] = []
    offset = 0
    for index, (name, colour, mesh) in enumerate(parts, start=1):
        bases.append(f'<base name="{name}" displaycolor="{colour}" />')
        for vertex in mesh.vertices:
            vertices.append(f'<vertex x="{vertex[0]:f}" y="{vertex[1]:f}" z="{vertex[2]:f}" />')
        for face in mesh.faces:
            triangles.append(
                f'<triangle v1="{face[0] + offset}" v2="{face[1] + offset}" '
                f'v3="{face[2] + offset}" pid="1" p1="{index}" />'
            )
        offset += len(mesh.vertices)
    model = (
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<model xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" '
        'unit="millimeter" xml:lang="en-US">\n'
        "<resources>\n"
        '<basematerials id="1">' + "".join(bases) + "</basematerials>\n"
        '<object id="2" name="OpenSCAD Model" type="model" pid="1" pindex="0"><mesh>'
        "<vertices>" + "".join(vertices) + "</vertices>"
        "<triangles>" + "".join(triangles) + "</triangles>"
        "</mesh></object>\n"
        "</resources>\n"
        '<build><item objectid="2" /></build>\n'
        "</model>\n"
    )
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("3D/3dmodel.model", model)
    return path


#: Writes a `.param`, copies the 3MF named in `fake-env.json` to every `.3mf` output,
#: and exits 1 on a source containing `%%FAIL%%`.
FAKE_3MF_OPENSCAD = """#!/usr/bin/env python3
import json
import pathlib
import shutil
import sys

args = sys.argv[1:]
settings = json.loads(pathlib.Path(sys.argv[0]).with_name("fake-env.json").read_text())
out = args[args.index("-o") + 1] if "-o" in args else None
source = pathlib.Path(args[-1])
if "%%FAIL%%" in source.read_text(encoding="utf-8"):
    print("ERROR: Parser error: syntax error", file=sys.stderr)
    raise SystemExit(1)
if out is not None and out.endswith(".param"):
    pathlib.Path(out).write_text(
        json.dumps({"parameters": [{"name": "width", "type": "number", "initial": 10}]})
    )
elif out is not None and out.endswith(".3mf"):
    shutil.copyfile(settings["FAKE_3MF"], out)
"""


def fake_3mf_openscad(directory: Path) -> str:
    """A fake openscad in ``directory`` whose every 3MF export is one blue box."""
    binary = directory / "fake-openscad"
    directory.mkdir(parents=True)
    binary.write_text(FAKE_3MF_OPENSCAD, encoding="utf-8")
    binary.chmod(0o755)
    model = write_openscad_3mf(
        directory / "drawn.3mf",
        [("Color 1", "#0047BB00", trimesh.creation.box(extents=(10, 10, 2)))],
    )
    (directory / "fake-env.json").write_text(json.dumps({"FAKE_3MF": str(model)}))
    return str(binary)


def read_png(data: bytes) -> np.ndarray:
    """Decode an 8-bit RGBA PNG to an HxWx4 array.

    Only what `scadbuddy.render.thumbnail.encode_png` emits: colour type 6, bit
    depth 8, no interlacing, filter type 0 on every row. Anything else raises, so
    a reader that silently coped with a malformed image cannot make a test pass.
    """
    if data[:8] != b"\x89PNG\r\n\x1a\n":
        raise ValueError("not a PNG")
    chunks: dict[bytes, bytes] = {}
    idat = b""
    offset = 8
    while offset < len(data):
        (length,) = struct.unpack(">I", data[offset : offset + 4])
        kind = data[offset + 4 : offset + 8]
        payload = data[offset + 8 : offset + 8 + length]
        (checksum,) = struct.unpack(">I", data[offset + 8 + length : offset + 12 + length])
        if zlib.crc32(kind + payload) != checksum:
            raise ValueError(f"bad CRC on {kind!r}")
        if kind == b"IDAT":
            idat += payload
        else:
            chunks[kind] = payload
        offset += 12 + length
    width, height, depth, colour, compression, filtering, interlace = struct.unpack(
        ">IIBBBBB", chunks[b"IHDR"]
    )
    if (depth, colour, compression, filtering, interlace) != (8, 6, 0, 0, 0):
        raise ValueError("expected an uninterlaced 8-bit RGBA PNG")
    stride = width * 4
    raw = zlib.decompress(idat)
    if len(raw) != height * (stride + 1):
        raise ValueError("truncated image data")
    rows = np.frombuffer(raw, dtype=np.uint8).reshape(height, stride + 1)
    if rows[:, 0].any():
        raise ValueError("expected filter type 0 on every row")
    return rows[:, 1:].reshape(height, width, 4)


async def render_once(
    paths: DataPaths, slug: str, params: Mapping[str, ParamValue]
) -> tuple[Job, JobResult]:
    """Render ``slug`` through the production pipeline (`render_job`: the stages the
    worker's activities run, in one process) with the configured `openscad`."""
    job = Job(id=uuid.uuid4().hex, slug=slug, params=dict(params), created_at=now())
    config = Config(openscad=load_config().openscad, data_dir=paths.root)
    result, log_tail = await render_job(
        job, config=config, paths=paths, assets=AssetStore(paths.assets)
    )
    job.state, job.result, job.log_tail = "done", result, log_tail
    return job, result


#: Any globally routable address; nothing ever connects to it.
PUBLIC_ADDRESS = "93.184.215.14"


@pytest.fixture
def fake_dns(monkeypatch: pytest.MonkeyPatch) -> dict[str, list[str]]:
    """Name resolution for the URL import, without the network.

    An address literal resolves to itself, as `getaddrinfo` does; any other name to
    `PUBLIC_ADDRESS` unless the test maps it to something else in the returned dict.
    """
    answers: dict[str, list[str]] = {}

    async def resolve(host: str, port: int) -> list[str]:
        try:
            return [str(ip_address(host))]
        except ValueError:
            return answers.get(host, [PUBLIC_ADDRESS])

    monkeypatch.setattr(url_import, "resolve_host", resolve)
    return answers


@pytest.fixture(autouse=True)
def rack_pick_swallows_only_expected_errors(
    request: pytest.FixtureRequest, caplog: pytest.LogCaptureFixture
) -> Iterator[None]:
    """A rack fallback (the pick, the /check preview, the usage read, or the store's
    seen, picks and settle writes and reads, #1112) swallows every exception by spec, so
    this is where a programming error (TypeError, KeyError...) surfaces. A test that
    needs another type on purpose opts out with ``@pytest.mark.rack_injects_errors``,
    which turns the guard off for every fallback in that test: when an expected type
    (``ApiError``, ``psycopg.OperationalError``) proves the same point, inject that."""
    yield
    if request.node.get_closest_marker("rack_injects_errors"):
        return
    foreign = foreign_rack_errors(caplog.get_records("call"))
    assert not foreign, f"a rack fallback swallowed a programming error: {foreign}"


@pytest.fixture
def one_whole_read_at_a_time(tmp_path_factory: pytest.TempPathFactory) -> Iterator[None]:
    """Holds a lock that every xdist worker of this run shares, for a test that reads
    every MakerWorld fixture whole, so no two of them hold a large file at once (#6978).
    Opening the largest files as a scene peaked at 5.0 to 6.7 GB each (GNU time's max
    RSS, 2026-11-23); only the backend shards that held two such reads lost their
    hosted runner (16 GB) mid-run. The workers' base temp directories share their
    parent (pytest-xdist's own pattern for that:
    https://pytest-xdist.readthedocs.io/en/stable/how-to.html#making-session-scoped-fixtures-execute-only-once).
    Without xdist the lock sits in the user's pytest root, so concurrent sessions of
    one user queue on it too; that only makes them wait."""
    lock = tmp_path_factory.getbasetemp().parent / "makerworld-whole-read.lock"
    with lock.open("a") as handle:
        fcntl.flock(handle, fcntl.LOCK_EX)
        yield


@pytest.fixture
def waits_before_8062(monkeypatch: pytest.MonkeyPatch) -> None:
    """A new run's `wait_for_human` takes the path of a call from before #8062: the text
    callback, with no task. Prod reaches that path only in a replay, so a live test of the
    text answer (`flow_answer`, `POST /workflow-runs/{id}/answer`) takes this fixture. The
    in-process worker shares `temporalio.workflow` with the test: the sandbox passes
    `temporalio` through."""
    from temporalio import workflow

    from scadbuddy.workflows.flow_tools import HUMAN_PROMPT_PATCH

    patched = workflow.patched

    def before(patch_id: str) -> bool:
        return not patch_id.startswith(f"{HUMAN_PROMPT_PATCH}:") and patched(patch_id)

    monkeypatch.setattr(workflow, "patched", before)
