"""What a registry (`scadbuddy.core.instruments`) would push, read back by a test."""

from __future__ import annotations

from collections.abc import Iterator, Mapping
from typing import Any

from fastapi.testclient import TestClient
from opentelemetry.sdk.metrics.export import Histogram, HistogramDataPoint

from scadbuddy.api.deps import STATE_ATTR, AppState
from scadbuddy.api.metrics import refresh_metrics
from scadbuddy.core.instruments import Registry

Sample = tuple[str, dict[str, str], float]


def _of_histogram(name: str, point: HistogramDataPoint, labels: dict[str, str]) -> Iterator[Sample]:
    below = 0
    bounds = [*(str(float(bound)) for bound in point.explicit_bounds), "+Inf"]
    for bound, count in zip(bounds, point.bucket_counts, strict=True):
        below += count
        yield f"{name}_bucket", {**labels, "le": bound}, float(below)
    yield f"{name}_sum", labels, float(point.sum)
    yield f"{name}_count", labels, float(point.count)


def samples(registry: Registry) -> Iterator[Sample]:
    """Every series now as Prometheus names it: name, labels and value."""
    for metric in registry.collect():
        for point in metric.data.data_points:
            labels = {key: str(value) for key, value in (point.attributes or {}).items()}
            if isinstance(metric.data, Histogram):
                assert isinstance(point, HistogramDataPoint)
                yield from _of_histogram(metric.name, point, labels)
            else:
                assert not isinstance(point, HistogramDataPoint)
                yield metric.name, labels, float(getattr(point, "value"))  # noqa: B009


def sample_value(
    registry: Registry, name: str, labels: Mapping[str, str] | None = None
) -> float | None:
    """One series' value, or None when the registry has no such series."""
    wanted = dict(labels or {})
    return next((v for n, found, v in samples(registry) if n == name and found == wanted), None)


def exposition(registry: Registry) -> str:
    """Every series in Prometheus's text form, one to a line, its labels sorted."""
    lines = []
    for name, labels, value in samples(registry):
        inside = ",".join(f'{key}="{labels[key]}"' for key in sorted(labels))
        lines.append(f"{name}{{{inside}}} {value}" if inside else f"{name} {value}")
    return "\n".join(lines) + "\n"


def pushed(client: TestClient) -> str:
    """What the app of ``client`` (started) would push now, gauges refreshed."""
    app: Any = client.app
    state: AppState = getattr(app.state, STATE_ATTR)
    assert client.portal is not None
    client.portal.call(refresh_metrics, state)
    return exposition(state.metrics.registry)
