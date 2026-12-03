"""The Temporal SDK's own metrics, pushed over OTLP (#3788, #9385).

The SDK's Rust core records workflow-task and activity latencies
(``temporal_workflow_task_execution_latency``, ``temporal_activity_schedule_to_start_latency``
and the rest), but only into a Runtime that is given a metrics exporter, and a client
built without one records nothing. So each worker process that connects for itself
gets one Runtime whose exporter sends them to the OpenTelemetry collector, as the Go
services and the slicer worker send theirs (README "Tracing (#988)").

Only the standard ``OTEL_*`` variables configure it, read as the Go services read them:
``OTEL_EXPORTER_OTLP_METRICS_ENDPOINT`` as is, or else ``OTEL_EXPORTER_OTLP_ENDPOINT``
plus ``/v1/metrics``; ``OTEL_SDK_DISABLED=true`` or an ``OTEL_METRICS_EXPORTER`` that
names no ``otlp`` turns it off; the protocol is ``http/protobuf`` unless
``OTEL_EXPORTER_OTLP_METRICS_PROTOCOL`` (or ``OTEL_EXPORTER_OTLP_PROTOCOL``) says
``grpc``; ``OTEL_EXPORTER_OTLP_METRICS_HEADERS`` (or ``OTEL_EXPORTER_OTLP_HEADERS``)
and ``OTEL_METRIC_EXPORT_INTERVAL`` (milliseconds, default 60 000, at least 1) as the
OpenTelemetry SDKs read them. The core reads ``OTEL_RESOURCE_ATTRIBUTES`` itself;
``service.name`` and ``service.instance.id`` are set here and win over it.

The series are cumulative (Prometheus's OTLP receiver refuses delta) and durations are
seconds. The collector names each series' ``job`` after ``service.name`` and its
``instance`` after ``service.instance.id``; the pod's namespace is on ``target_info``.
"""

from __future__ import annotations

import functools
import logging
import os
import socket
from datetime import timedelta
from typing import Final

from opentelemetry.util.re import parse_env_headers
from temporalio.runtime import (
    OpenTelemetryConfig,
    OpenTelemetryMetricTemporality,
    Runtime,
    TelemetryConfig,
)

logger = logging.getLogger(__name__)

#: ``OTEL_METRIC_EXPORT_INTERVAL``'s default in the OpenTelemetry SDKs, in milliseconds.
DEFAULT_INTERVAL_MS: Final = 60_000


def _env(*names: str) -> str:
    """The first of ``names`` that is set and not blank, trimmed; else empty."""
    for name in names:
        value = os.environ.get(name, "").strip()
        if value:
            return value
    return ""


def metrics_config() -> OpenTelemetryConfig | None:
    """The exporter the ``OTEL_*`` variables ask for, or ``None`` when they turn it off
    or name no endpoint."""
    if os.environ.get("OTEL_SDK_DISABLED", "").strip().lower() == "true":
        return None
    exporters = _env("OTEL_METRICS_EXPORTER")
    if exporters:
        names = {name.strip().lower() for name in exporters.split(",")}
        if "otlp" not in names:
            if names != {"none"}:
                logger.warning(
                    "OTEL_METRICS_EXPORTER=%r names no exporter ScadBuddy ships (only otlp);"
                    " the Temporal SDK's metrics are not exported",
                    exporters,
                )
            return None
    grpc = (
        _env("OTEL_EXPORTER_OTLP_METRICS_PROTOCOL", "OTEL_EXPORTER_OTLP_PROTOCOL").lower() == "grpc"
    )
    url = _env("OTEL_EXPORTER_OTLP_METRICS_ENDPOINT")
    if not url:
        base = _env("OTEL_EXPORTER_OTLP_ENDPOINT")
        if not base:
            return None
        url = base if grpc else base.rstrip("/") + "/v1/metrics"
    interval = _env("OTEL_METRIC_EXPORT_INTERVAL")
    period_ms = int(interval or DEFAULT_INTERVAL_MS)
    if period_ms < 1:
        # The core may refuse a zero or negative period with something other than a ValueError.
        raise ValueError(f"OTEL_METRIC_EXPORT_INTERVAL={interval!r} is not a positive number of ms")
    return OpenTelemetryConfig(
        url=url,
        headers=parse_env_headers(
            _env("OTEL_EXPORTER_OTLP_METRICS_HEADERS", "OTEL_EXPORTER_OTLP_HEADERS"),
            liberal=True,
        ),
        metric_periodicity=timedelta(milliseconds=period_ms),
        metric_temporality=OpenTelemetryMetricTemporality.CUMULATIVE,
        durations_as_seconds=True,
        http=not grpc,
    )


@functools.cache
def sdk_runtime(service_name: str) -> Runtime | None:
    """The process's Runtime, exporting as ``service_name``, or ``None`` when the
    variables export nothing. Built once: one exporter per process."""
    config = metrics_config()
    if config is None:
        return None
    return Runtime(
        telemetry=TelemetryConfig(
            metrics=config,
            global_tags={"service.name": service_name, "service.instance.id": socket.gethostname()},
        )
    )


def worker_runtime(service_name: str) -> Runtime | None:
    """`sdk_runtime` for a process that connects its own client, or none when a variable
    cannot be used, with a warning: the series are optional, the process is not."""
    try:
        return sdk_runtime(service_name)
    except ValueError as err:
        # A malformed endpoint URL or export interval: temporalio 1.37 raises a plain
        # ValueError for the first, int() or `metrics_config` for the second.
        logger.warning("exporting no Temporal SDK metrics: %s", err)
        return None
