from __future__ import annotations

import asyncio

import pytest
from opentelemetry.sdk.metrics.export import MetricExportResult, MetricsData

from scadbuddy.core import metrics_push
from scadbuddy.core.instruments import Counter, Registry
from scadbuddy.core.metrics_push import push_enabled, pushing


class Sent:
    """An exporter that keeps what it is given."""

    def __init__(self) -> None:
        self.batches: list[MetricsData] = []

    def export(self, data: MetricsData) -> MetricExportResult:
        self.batches.append(data)
        return MetricExportResult.SUCCESS


@pytest.fixture(autouse=True)
def push_on(monkeypatch: pytest.MonkeyPatch) -> None:
    for name in (
        "OTEL_EXPORTER_OTLP_METRICS_ENDPOINT",
        "OTEL_SDK_DISABLED",
        "OTEL_METRICS_EXPORTER",
        "OTEL_METRIC_EXPORT_INTERVAL",
    ):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://127.0.0.1:9")


@pytest.fixture
def sent(monkeypatch: pytest.MonkeyPatch) -> Sent:
    exporter = Sent()
    monkeypatch.setattr(metrics_push, "OTLPMetricExporter", lambda: exporter)
    return exporter


@pytest.mark.parametrize(
    ("name", "value"),
    [
        ("OTEL_EXPORTER_OTLP_ENDPOINT", ""),
        ("OTEL_SDK_DISABLED", "true"),
        ("OTEL_METRICS_EXPORTER", "none"),
    ],
)
async def test_the_variables_turn_the_push_off(
    name: str, value: str, monkeypatch: pytest.MonkeyPatch, sent: Sent
) -> None:
    assert push_enabled()
    monkeypatch.setenv(name, value)
    async with pushing("scadbuddy-api", Registry()):
        await asyncio.sleep(0)
    assert not push_enabled() and sent.batches == []


async def test_the_last_push_has_the_final_counts_as_the_service(sent: Sent) -> None:
    registry = Registry()
    done = Counter("sb_done", "Done.", registry=registry)
    async with pushing("scadbuddy-api", registry):
        done.inc(3)
    (resource,) = sent.batches[-1].resource_metrics
    assert resource.resource.attributes["service.name"] == "scadbuddy-api"
    assert resource.resource.attributes["service.instance.id"]
    (metric,) = resource.scope_metrics[0].metrics
    assert metric.name == "sb_done_total"
    assert [getattr(point, "value", None) for point in metric.data.data_points] == [3]


async def test_a_slow_refresh_never_runs_beside_another(
    monkeypatch: pytest.MonkeyPatch, sent: Sent
) -> None:
    monkeypatch.setenv("OTEL_METRIC_EXPORT_INTERVAL", "1")
    running = most = done = 0
    three = asyncio.Event()

    async def refresh() -> None:
        nonlocal running, most, done
        running += 1
        most = max(most, running)
        await asyncio.sleep(0.02)
        running -= 1
        done += 1
        if done == 2:
            raise RuntimeError("a failed read costs one push")
        if done == 3:
            three.set()

    async with pushing("scadbuddy-api", Registry(), refresh):
        await asyncio.wait_for(three.wait(), 10)
    assert most == 1
    assert len(sent.batches) >= 2  # the first push, and the last one at the end
