"""The Temporal SDK's own metrics, pushed over OTLP (#3788, #9385)."""

from __future__ import annotations

import asyncio
import logging
import socket
import threading
import uuid
from datetime import timedelta
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from typing import cast

import pytest
from opentelemetry.proto.collector.metrics.v1.metrics_service_pb2 import (
    ExportMetricsServiceRequest,
)
from temporalio import workflow
from temporalio.client import Client
from temporalio.contrib.pydantic import pydantic_data_converter
from temporalio.runtime import OpenTelemetryMetricTemporality, Runtime
from temporalio.worker import Worker

from scadbuddy import worker as worker_module
from scadbuddy.core.settings import Settings
from scadbuddy.workflows import sdk_metrics
from scadbuddy.workflows.sdk_metrics import metrics_config, sdk_runtime
from tests.conftest import UNUSED_DATABASE_URL, UNUSED_TEMPORAL_ADDRESS
from tests.support.temporal import temporal_client

OTEL_VARIABLES = (
    "OTEL_SDK_DISABLED",
    "OTEL_METRICS_EXPORTER",
    "OTEL_EXPORTER_OTLP_ENDPOINT",
    "OTEL_EXPORTER_OTLP_METRICS_ENDPOINT",
    "OTEL_EXPORTER_OTLP_PROTOCOL",
    "OTEL_EXPORTER_OTLP_METRICS_PROTOCOL",
    "OTEL_EXPORTER_OTLP_HEADERS",
    "OTEL_EXPORTER_OTLP_METRICS_HEADERS",
    "OTEL_METRIC_EXPORT_INTERVAL",
)


@pytest.fixture(autouse=True)
def _no_otel(monkeypatch: pytest.MonkeyPatch) -> None:
    for name in OTEL_VARIABLES:
        monkeypatch.delenv(name, raising=False)


class _Collector:
    """An OTLP/HTTP metrics receiver on loopback that keeps every export it is sent."""

    def __init__(self) -> None:
        self.exports: list[ExportMetricsServiceRequest] = []
        self.paths: list[str] = []
        collector = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                body = self.rfile.read(int(self.headers["Content-Length"]))
                request = ExportMetricsServiceRequest()
                request.ParseFromString(body)
                collector.paths.append(self.path)
                collector.exports.append(request)
                self.send_response(200)
                self.send_header("Content-Type", "application/x-protobuf")
                self.end_headers()

            def log_message(self, *_: object) -> None:
                pass

        self.server = HTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.server.server_address[1]

    def resources(self, service: str) -> list[dict[str, str]]:
        """The resources sent as ``service``: one collector serves the session."""
        found = (
            {a.key: a.value.string_value for a in rm.resource.attributes}
            for export in self.exports
            for rm in export.resource_metrics
        )
        return [r for r in found if r.get("service.name") == service]

    def units(self, service: str) -> dict[str, str]:
        return {
            metric.name: metric.unit
            for export in self.exports
            for rm in export.resource_metrics
            if any(
                a.key == "service.name" and a.value.string_value == service
                for a in rm.resource.attributes
            )
            for sm in rm.scope_metrics
            for metric in sm.metrics
        }


# One for the session, never stopped: the Runtime it receives from is cached for the
# process and exports until the process exits, so the collector answers until then too.
@pytest.fixture(scope="session")
def collector() -> _Collector:
    received = _Collector()
    threading.Thread(target=received.server.serve_forever, daemon=True).start()
    return received


@workflow.defn(sandboxed=False)
class _Echo:
    @workflow.run
    async def run(self, text: str) -> str:
        return text


@pytest.mark.requires_temporal
async def test_a_client_on_the_sdk_runtime_pushes_workflow_task_latency(
    collector: _Collector, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("OTEL_EXPORTER_OTLP_ENDPOINT", f"http://127.0.0.1:{collector.port}")
    monkeypatch.setenv("OTEL_METRIC_EXPORT_INTERVAL", "200")
    monkeypatch.setenv("OTEL_RESOURCE_ATTRIBUTES", "deployment.environment=test")
    # A service name of its own, since the Runtime is built once per name.
    service = f"scadbuddy-test-{uuid.uuid4().hex[:8]}"
    runtime = sdk_runtime(service)
    assert runtime is not None
    async with temporal_client() as plain:
        client = await Client.connect(
            plain.service_client.config.target_host,
            namespace=plain.namespace,
            data_converter=pydantic_data_converter,
            runtime=runtime,
        )
        queue = f"t-{uuid.uuid4().hex[:8]}"
        async with Worker(client, task_queue=queue, workflows=[_Echo]):
            result = await client.execute_workflow(
                _Echo.run,
                "hi",
                id=f"echo-{uuid.uuid4().hex}",
                task_queue=queue,
                execution_timeout=timedelta(seconds=30),
            )
        assert result == "hi"
        for _ in range(50):
            if "temporal_workflow_task_execution_latency" in collector.units(service):
                break
            await asyncio.sleep(0.1)
    assert set(collector.paths) == {"/v1/metrics"}
    # The series #3788 found missing, in seconds, so the collector names them `_seconds`.
    units = collector.units(service)
    assert units["temporal_workflow_task_execution_latency"] == "s"
    assert units["temporal_workflow_task_schedule_to_start_latency"] == "s"
    resource = collector.resources(service)[-1]
    assert resource["service.name"] == service
    assert resource["service.instance.id"] == socket.gethostname()
    assert resource["deployment.environment"] == "test"


def test_no_endpoint_exports_nothing() -> None:
    assert metrics_config() is None
    assert sdk_runtime(f"scadbuddy-test-{uuid.uuid4().hex[:8]}") is None


def test_the_base_endpoint_gets_the_metrics_path_over_http(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://collector:4318/")
    config = metrics_config()
    assert config is not None
    assert config.url == "http://collector:4318/v1/metrics"
    assert config.http
    assert config.metric_temporality is OpenTelemetryMetricTemporality.CUMULATIVE
    assert config.durations_as_seconds
    assert config.metric_periodicity == timedelta(seconds=60)
    assert config.headers == {}


def test_the_metrics_endpoint_is_used_as_is(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://base:4318")
    monkeypatch.setenv("OTEL_EXPORTER_OTLP_METRICS_ENDPOINT", "http://metrics:9000/otlp")
    config = metrics_config()
    assert config is not None
    assert config.url == "http://metrics:9000/otlp"


def test_grpc_takes_the_base_endpoint_as_is(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://collector:4317")
    monkeypatch.setenv("OTEL_EXPORTER_OTLP_PROTOCOL", "grpc")
    config = metrics_config()
    assert config is not None
    assert config.url == "http://collector:4317"
    assert not config.http


def test_the_metrics_protocol_and_headers_win_over_the_shared_ones(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://collector:4318")
    monkeypatch.setenv("OTEL_EXPORTER_OTLP_PROTOCOL", "grpc")
    monkeypatch.setenv("OTEL_EXPORTER_OTLP_METRICS_PROTOCOL", "http/protobuf")
    monkeypatch.setenv("OTEL_EXPORTER_OTLP_HEADERS", "x-shared=1")
    monkeypatch.setenv("OTEL_EXPORTER_OTLP_METRICS_HEADERS", "x-scope-orgid=a%20b,x-two=2")
    monkeypatch.setenv("OTEL_METRIC_EXPORT_INTERVAL", "15000")
    config = metrics_config()
    assert config is not None
    assert config.http
    assert config.url == "http://collector:4318/v1/metrics"
    assert config.headers == {"x-scope-orgid": "a b", "x-two": "2"}
    assert config.metric_periodicity == timedelta(seconds=15)


@pytest.mark.parametrize(
    ("name", "value"),
    [
        ("OTEL_SDK_DISABLED", "true"),
        ("OTEL_METRICS_EXPORTER", "none"),
        ("OTEL_METRICS_EXPORTER", "prometheus"),
    ],
)
def test_the_variables_turn_it_off(name: str, value: str, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://collector:4318")
    monkeypatch.setenv(name, value)
    assert metrics_config() is None


def test_an_exporter_list_that_names_otlp_exports(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://collector:4318")
    monkeypatch.setenv("OTEL_METRICS_EXPORTER", "console, OTLP")
    assert metrics_config() is not None


@pytest.mark.parametrize(
    ("name", "value"),
    [
        ("OTEL_EXPORTER_OTLP_METRICS_ENDPOINT", "not a url"),
        ("OTEL_METRIC_EXPORT_INTERVAL", "soon"),
        ("OTEL_METRIC_EXPORT_INTERVAL", "-5"),
        ("OTEL_METRIC_EXPORT_INTERVAL", "0"),
    ],
)
def test_an_unusable_variable_leaves_the_worker_without_sdk_metrics(
    name: str, value: str, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    monkeypatch.setenv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://collector:4318")
    monkeypatch.setenv(name, value)
    with caplog.at_level(logging.WARNING, logger=sdk_metrics.__name__):
        assert sdk_metrics.worker_runtime(f"scadbuddy-test-{uuid.uuid4().hex[:8]}") is None
    assert "exporting no Temporal SDK metrics" in caplog.text


async def test_a_worker_exports_only_from_a_client_it_connected(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    settings = Settings(
        data_dir=tmp_path,
        database_url=UNUSED_DATABASE_URL,
        temporal_address=UNUSED_TEMPORAL_ADDRESS,
    )
    runtimes: list[object] = []
    own = cast(Client, "own")
    built = cast(Runtime, "runtime")
    named: list[str] = []

    async def fake_connect(address: str, namespace: str, *, runtime: object = None) -> Client:
        runtimes.append(runtime)
        return own

    def fake_runtime(service_name: str) -> Runtime:
        named.append(service_name)
        return built

    monkeypatch.setattr(worker_module, "connect", fake_connect)
    monkeypatch.setattr(sdk_metrics, "sdk_runtime", fake_runtime)
    service = "scadbuddy-render"

    handed = cast(Client, "handed")
    assert await worker_module._own_client(settings, handed, service) is handed
    assert runtimes == []
    assert await worker_module._own_client(settings, None, service) is own
    assert runtimes == [built]
    assert named == [service]


@pytest.mark.parametrize("value", ["-5", "0"])
def test_an_interval_below_one_millisecond_is_refused(
    value: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#9475: a zero or negative period would reach the core, which may not raise a ValueError."""
    monkeypatch.setenv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://collector:4318")
    monkeypatch.setenv("OTEL_METRIC_EXPORT_INTERVAL", value)
    with pytest.raises(ValueError, match=f"OTEL_METRIC_EXPORT_INTERVAL={value!r}"):
        metrics_config()
