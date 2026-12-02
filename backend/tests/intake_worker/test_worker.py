"""The intake worker's process (#6133, spec 2026-11-13 §7): it refuses a database secret or
the KEK, needs one proof, and imports no database code."""

from __future__ import annotations

import asyncio
import logging
import subprocess
import sys
from pathlib import Path

import pytest
from pydantic import ValidationError
from temporalio.client import Client
from temporalio.contrib.opentelemetry import TracingInterceptor

from scadbuddy.intake_worker import __main__ as entry
from scadbuddy.intake_worker import worker
from scadbuddy.intake_worker.__main__ import main
from scadbuddy.intake_worker.settings import FORBIDDEN_ENV, IntakeSettings
from scadbuddy.intake_worker.worker import _healthz

BACKEND = Path(__file__).resolve().parents[2]


@pytest.fixture
def worker_env(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> Path:
    for name in FORBIDDEN_ENV:
        monkeypatch.delenv(name, raising=False)
    proof = tmp_path / "token"
    proof.write_text("t")
    monkeypatch.setenv("SCADBUDDY_API_INTERNAL_URL", "http://scadbuddy:8080")
    monkeypatch.setenv("SCADBUDDY_TEMPORAL_ADDRESS", "temporal:7233")
    monkeypatch.setenv("SCADBUDDY_SERVICE_TOKEN_FILE", str(proof))
    monkeypatch.delenv("SCADBUDDY_SERVICE_BOOTSTRAP_FILE", raising=False)
    monkeypatch.setenv("SCADBUDDY_INTAKE_SANDBOX", "true")
    monkeypatch.setenv("SCADBUDDY_INTAKE_SANDBOX_URL", "http://scadbuddy-intake-sandbox:8090")
    rpc = tmp_path / "rpc-token"
    rpc.write_text(RPC_TOKEN + "\n")
    monkeypatch.setenv("SCADBUDDY_INTAKE_SANDBOX_TOKEN_FILE", str(rpc))
    return proof


RPC_TOKEN = "Zk3q" * 10


def test_the_settings_read_the_rpc_token(worker_env: Path) -> None:
    settings = IntakeSettings()  # type: ignore[call-arg]
    assert settings.sandbox_token == RPC_TOKEN


@pytest.mark.parametrize("token", [None, "missing", "", "\n", "x" * 31, "é" * 40])
def test_the_sandbox_needs_a_token_of_32_bytes(
    worker_env: Path, monkeypatch: pytest.MonkeyPatch, tmp_path: Path, token: str | None
) -> None:
    if token is None:
        monkeypatch.delenv("SCADBUDDY_INTAKE_SANDBOX_TOKEN_FILE")
    elif token == "missing":
        monkeypatch.setenv("SCADBUDDY_INTAKE_SANDBOX_TOKEN_FILE", str(tmp_path / "nowhere"))
    else:
        (tmp_path / "bad").write_text(token)
        monkeypatch.setenv("SCADBUDDY_INTAKE_SANDBOX_TOKEN_FILE", str(tmp_path / "bad"))
    with pytest.raises(ValidationError, match="SANDBOX_TOKEN_FILE"):
        IntakeSettings()  # type: ignore[call-arg]


def test_local_mode_needs_no_rpc_token(worker_env: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("SCADBUDDY_INTAKE_SANDBOX", "unsafe-local")
    monkeypatch.delenv("SCADBUDDY_INTAKE_SANDBOX_TOKEN_FILE")
    assert IntakeSettings().sandbox_token is None  # type: ignore[call-arg]


@pytest.mark.parametrize("name", FORBIDDEN_ENV)
def test_a_database_secret_or_the_key_refuses_the_start(
    worker_env: Path, monkeypatch: pytest.MonkeyPatch, name: str
) -> None:
    monkeypatch.setenv(name, "x")
    assert main([]) == 2


def test_the_settings_read_the_queue_and_need_one_proof(
    worker_env: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    settings = IntakeSettings()  # type: ignore[call-arg]
    assert settings.temporal_task_queue_customer_files == "customer-files"
    monkeypatch.setenv("SCADBUDDY_SERVICE_BOOTSTRAP_FILE", str(worker_env))
    with pytest.raises(ValidationError, match="exactly one"):
        IntakeSettings()  # type: ignore[call-arg]


@pytest.mark.parametrize("value", [None, "false", "", "yes"])
def test_the_settings_need_the_sandbox_named(
    worker_env: Path, monkeypatch: pytest.MonkeyPatch, value: str | None
) -> None:
    """No default: a missing or unknown value refuses the start, so production never
    falls back to parsing in the worker's container."""
    if value is None:
        monkeypatch.delenv("SCADBUDDY_INTAKE_SANDBOX")
    else:
        monkeypatch.setenv("SCADBUDDY_INTAKE_SANDBOX", value)
    with pytest.raises(ValidationError, match="intake_sandbox"):
        IntakeSettings()  # type: ignore[call-arg]
    monkeypatch.setenv("SCADBUDDY_INTAKE_SANDBOX", "unsafe-local")
    assert IntakeSettings().intake_sandbox == "unsafe-local"  # type: ignore[call-arg]


@pytest.mark.parametrize(
    "url",
    [
        None,
        "",
        "https://scadbuddy-intake-sandbox:8090",
        "ftp://scadbuddy-intake-sandbox",
        "scadbuddy-intake-sandbox:8090",
        "http://",
        "http://user:pw@scadbuddy-intake-sandbox:8090",
        "http://scadbuddy-intake-sandbox:8090/check?x=1",
    ],
)
def test_the_sandbox_needs_an_http_url(
    worker_env: Path, monkeypatch: pytest.MonkeyPatch, url: str | None
) -> None:
    if url is None:
        monkeypatch.delenv("SCADBUDDY_INTAKE_SANDBOX_URL")
    else:
        monkeypatch.setenv("SCADBUDDY_INTAKE_SANDBOX_URL", url)
    with pytest.raises(ValidationError, match="SANDBOX_URL"):
        IntakeSettings()  # type: ignore[call-arg]


def test_the_sandbox_url_is_read_without_its_last_slash(
    worker_env: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("SCADBUDDY_INTAKE_SANDBOX_URL", "http://scadbuddy-intake-sandbox:8090/")
    settings = IntakeSettings()  # type: ignore[call-arg]
    assert settings.intake_sandbox_url == "http://scadbuddy-intake-sandbox:8090"


def test_the_worker_imports_nothing_that_touches_the_database() -> None:
    """The worker process; a file is parsed only in its child (`child.py`)."""
    out = subprocess.run(
        [
            sys.executable,
            "-I",
            "-c",
            "import scadbuddy.intake_worker.__main__, sys;"
            " forbidden = {'psycopg', 'psycopg_pool', 'scadbuddy.orders', 'scadbuddy.render',"
            " 'scadbuddy.store', 'scadbuddy.library', 'scadbuddy.main'};"
            " print(sorted({'.'.join(m.split('.')[:2]) for m in sys.modules} & forbidden))",
        ],
        capture_output=True,
        text=True,
        check=True,
        cwd=BACKEND,
    )
    assert out.stdout.strip() == "[]"


def test_main_traces_as_the_deployment(worker_env: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Its Deployment's name, and no Postgres driver instrumented: it has no database."""
    traced: list[tuple[str, dict[str, object]]] = []
    started: list[IntakeSettings] = []

    async def running(settings: IntakeSettings) -> None:
        started.append(settings)

    monkeypatch.setenv("SCADBUDDY_VERSION", "1.2.3")
    monkeypatch.setenv("SCADBUDDY_REVISION", "abc123")
    monkeypatch.setattr(entry, "forbid_dumping", lambda: None)
    monkeypatch.setattr(entry, "configure_logging", lambda *args: None)
    monkeypatch.setattr(
        entry, "configure_tracing", lambda name, **kwargs: traced.append((name, kwargs))
    )
    monkeypatch.setattr(entry, "_main", running)
    assert main([]) == 0
    assert len(started) == 1
    assert traced == [
        (
            "scadbuddy-intake",
            {"version": "1.2.3", "revision": "abc123", "instrument_database": False},
        )
    ]


def test_main_logs_no_request_url(worker_env: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """httpx logs each request's whole URL at INFO, a presigned URL's signature with it: the
    worker keeps that logger at WARNING."""

    async def running(settings: IntakeSettings) -> None:
        pass

    monkeypatch.setattr(entry, "forbid_dumping", lambda: None)
    monkeypatch.setattr(entry, "configure_tracing", lambda name, **kwargs: None)
    monkeypatch.setattr(entry, "_main", running)
    root, requests = logging.getLogger(), logging.getLogger("httpx")
    levels = (root.level, list(root.handlers), requests.level)
    try:
        assert main([]) == 0
        assert not requests.isEnabledFor(logging.INFO)
    finally:
        root.setLevel(levels[0])
        root.handlers = levels[1]
        requests.setLevel(levels[2])


class ReachedTemporalError(Exception):
    """The worker went on to connect to Temporal."""


def test_the_worker_connects_on_the_sdk_metrics_runtime(
    worker_env: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Its own client exports the Temporal SDK's metrics as the Deployment (#9464), and
    traces through the client's interceptor."""
    built = object()
    named: list[str] = []
    connected: list[dict[str, object]] = []

    def runtime(service_name: str) -> object:
        named.append(service_name)
        return built

    async def served(*args: object) -> bool:
        return True

    async def connect(*args: object, **kwargs: object) -> None:
        connected.append(kwargs)
        raise ReachedTemporalError

    monkeypatch.setattr(worker, "worker_runtime", runtime)
    monkeypatch.setattr(worker, "wait_for_areas", served)
    monkeypatch.setattr(Client, "connect", connect)
    with pytest.raises(ReachedTemporalError):
        asyncio.run(worker.run(IntakeSettings(), health_port=None))  # type: ignore[call-arg]
    assert named == ["scadbuddy-intake"]
    [kwargs] = connected
    assert kwargs["runtime"] is built
    interceptors = kwargs["interceptors"]
    assert isinstance(interceptors, list)
    assert [type(each) for each in interceptors] == [TracingInterceptor]


def test_healthz_answers_200() -> None:
    assert _get(b"/healthz").startswith(b"HTTP/1.1 200 OK")


def test_metrics_count_the_failed_sandbox_calls() -> None:
    answer = _get(b"/metrics")
    assert answer.startswith(b"HTTP/1.1 200 OK")
    assert b'scadbuddy_intake_sandbox_failed_total{reason="unreachable"}' in answer


def _get(path: bytes) -> bytes:
    async def probe() -> bytes:
        server = await asyncio.start_server(_healthz, "127.0.0.1", 0)
        port = server.sockets[0].getsockname()[1]
        try:
            reader, writer = await asyncio.open_connection("127.0.0.1", port)
            writer.write(b"GET " + path + b" HTTP/1.1\r\n\r\n")
            await writer.drain()
            answer = await reader.read()
            writer.close()
            return answer
        finally:
            server.close()

    return asyncio.run(probe())
