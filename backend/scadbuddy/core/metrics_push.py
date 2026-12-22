"""A process's metrics (`core/instruments.py`), pushed over OTLP/HTTP.

Only the standard ``OTEL_*`` variables configure it. The exporter reads
``OTEL_EXPORTER_OTLP_METRICS_ENDPOINT``, or ``OTEL_EXPORTER_OTLP_ENDPOINT`` plus
``/v1/metrics``, and their headers, certificates and timeout. With no endpoint, with
``OTEL_SDK_DISABLED=true``, or with an ``OTEL_METRICS_EXPORTER`` that does not name
``otlp``, nothing is pushed. ``OTEL_METRIC_EXPORT_INTERVAL`` is in milliseconds.

``service.name`` is the process's, as on its traces, and ``service.instance.id`` is the
host name (the pod). The collector names each series' ``job`` and ``instance`` after them.

One task refreshes and pushes in turn (`pushing`), so a slow read delays the next push and
never runs beside another.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import os
import socket
from collections.abc import AsyncIterator, Awaitable, Callable
from typing import Final

from opentelemetry.exporter.otlp.proto.http.metric_exporter import OTLPMetricExporter
from opentelemetry.sdk.metrics.export import (
    MetricExportResult,
    MetricsData,
    ResourceMetrics,
    ScopeMetrics,
)
from opentelemetry.sdk.resources import Resource
from opentelemetry.sdk.util.instrumentation import InstrumentationScope

from scadbuddy.core.instruments import Registry

logger = logging.getLogger(__name__)

#: ``OTEL_METRIC_EXPORT_INTERVAL``'s default in the OpenTelemetry SDKs, in milliseconds.
DEFAULT_INTERVAL_MS: Final = 60_000
#: How long the last push of a stopping process may take, in seconds.
LAST_PUSH_TIMEOUT: Final = 5.0

#: What a push runs first, to bring gauges that are read on demand up to date.
Refresh = Callable[[], Awaitable[None]]


def _env(name: str) -> str:
    return os.environ.get(name, "").strip()


def push_enabled() -> bool:
    """Whether the ``OTEL_*`` variables ask for a push (the module docstring)."""
    if _env("OTEL_SDK_DISABLED").lower() == "true":
        return False
    exporters = _env("OTEL_METRICS_EXPORTER")
    if exporters and "otlp" not in {name.strip().lower() for name in exporters.split(",")}:
        return False
    return bool(_env("OTEL_EXPORTER_OTLP_METRICS_ENDPOINT") or _env("OTEL_EXPORTER_OTLP_ENDPOINT"))


def _interval() -> float:
    value = _env("OTEL_METRIC_EXPORT_INTERVAL")
    try:
        millis = int(value or DEFAULT_INTERVAL_MS)
    except ValueError:
        millis = 0
    if millis < 1:
        logger.warning(
            "OTEL_METRIC_EXPORT_INTERVAL=%r is not a positive number of ms; pushing every %d ms",
            value,
            DEFAULT_INTERVAL_MS,
        )
        millis = DEFAULT_INTERVAL_MS
    return millis / 1000


class MetricsPush:
    """One registry's pushes, as ``service_name``."""

    def __init__(self, service_name: str, registry: Registry) -> None:
        self.registry = registry
        self.exporter = OTLPMetricExporter()
        # Resource.create merges OTEL_RESOURCE_ATTRIBUTES; the attributes given here win.
        self.resource = Resource.create(
            {"service.name": service_name, "service.instance.id": socket.gethostname()}
        )

    def push(self) -> None:
        """Collect and send once; blocking. The exporter logs why a send failed."""
        scope = ScopeMetrics(InstrumentationScope("scadbuddy"), self.registry.collect(), "")
        data = MetricsData([ResourceMetrics(self.resource, [scope], "")])
        if self.exporter.export(data) is not MetricExportResult.SUCCESS:
            logger.warning("the metrics were not pushed; the next push sends their totals")


async def _push_forever(push: MetricsPush, refresh: Refresh | None, every: float) -> None:
    while True:
        try:
            if refresh is not None:
                await refresh()
            await asyncio.to_thread(push.push)
        except Exception:
            logger.exception("could not push the metrics")
        await asyncio.sleep(every)


@contextlib.asynccontextmanager
async def pushing(
    service_name: str, registry: Registry, refresh: Refresh | None = None
) -> AsyncIterator[None]:
    """Push ``registry`` every interval while the block runs, and once more as it ends;
    nothing when the push is off (`push_enabled`)."""
    if not push_enabled():
        yield
        return
    push = MetricsPush(service_name, registry)
    task = asyncio.create_task(_push_forever(push, refresh, _interval()), name="metrics push")
    try:
        yield
    finally:
        task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await task
        # The counts since the last push, without a refresh: the stores may be busy closing.
        with contextlib.suppress(Exception):
            await asyncio.wait_for(asyncio.to_thread(push.push), LAST_PUSH_TIMEOUT)
