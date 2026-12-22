"""Counters, gauges and histograms on the OpenTelemetry metrics SDK.

A counter or a gauge keeps its own value per label set and is observed when the registry
is collected (an OpenTelemetry observable instrument). That gives two things the SDK's
synchronous instruments do not have: a series exists at zero before its first event, and a
series can be removed. A histogram is the SDK's own, and `Registry.collect` adds the zero
point of a series that has no observation yet. Without a zero, `increase()` over a counter
or a histogram misses the first event after a start.

A `Registry` holds one process's (or one test app's) instruments. `core/metrics_push.py`
sends what `Registry.collect` returns.
"""

from __future__ import annotations

from collections.abc import Callable, Iterable, Mapping, Sequence
from threading import Lock
from time import time_ns
from typing import Final

from opentelemetry.metrics import CallbackOptions, Observation
from opentelemetry.sdk import metrics as sdk
from opentelemetry.sdk.metrics.export import (
    AggregationTemporality,
    HistogramDataPoint,
    InMemoryMetricReader,
    Metric,
)
from opentelemetry.sdk.metrics.export import Histogram as HistogramData
from opentelemetry.sdk.resources import Resource

#: The most label sets one instrument may have. The SDK folds the rest into one
#: ``otel.metric.overflow`` series. Its own default, 2000, is near what one method and
#: route template per series can reach.
MAX_SERIES: Final = 10_000

Labels = tuple[str, ...]


class Registry:
    """A set of instruments that is collected as one."""

    def __init__(self) -> None:
        self._reader = InMemoryMetricReader(
            cardinality_limits={
                sdk.ObservableCounter: MAX_SERIES,
                sdk.ObservableGauge: MAX_SERIES,
                sdk.Histogram: MAX_SERIES,
            }
        )
        # The push sets the resource: it knows the service's name.
        provider = sdk.MeterProvider(
            metric_readers=[self._reader], resource=Resource.get_empty(), shutdown_on_exit=False
        )
        self.meter = provider.get_meter("scadbuddy")
        self._hidden: set[str] = set()
        self._histograms: list[Histogram] = []
        self._started = time_ns()

    def add_histogram(self, histogram: Histogram) -> None:
        """Have `collect` add ``histogram``'s zero points."""
        self._histograms.append(histogram)

    def hide(self, instrument: Instrument) -> None:
        """Leave ``instrument`` out of `collect`. It still counts."""
        self._hidden.add(instrument.name)

    def collect(self) -> list[Metric]:
        """Every instrument's series now. It runs each `ObservedGauge`'s ``read``, which
        may block: call it from a thread."""
        data = self._reader.get_metrics_data()
        found = {
            metric.name: metric
            for resource in (data.resource_metrics if data is not None else ())
            for scope in resource.scope_metrics
            for metric in scope.metrics
        }
        for histogram in self._histograms:
            merged = histogram.with_zeros(found.get(histogram.name), self._started)
            if merged is not None:
                found[histogram.name] = merged
        return [metric for name, metric in found.items() if name not in self._hidden]


#: The registry of a process that declares its instruments beside its code (the camera,
#: intake and profile-fetch processes).
REGISTRY: Final = Registry()


class Instrument:
    """A named series family and the names of its labels."""

    def __init__(self, name: str, labelnames: Sequence[str]) -> None:
        self.name = name
        self.labelnames = tuple(labelnames)

    def _key(self, values: tuple[str, ...], named: Mapping[str, str]) -> Labels:
        if named:
            if values or set(named) != set(self.labelnames):
                raise ValueError(f"{self.name} takes the labels {self.labelnames}")
            return tuple(str(named[name]) for name in self.labelnames)
        if len(values) != len(self.labelnames):
            raise ValueError(f"{self.name} takes the labels {self.labelnames}")
        return tuple(str(value) for value in values)

    def _attributes(self, key: Labels) -> dict[str, str]:
        return dict(zip(self.labelnames, key, strict=True))


class Series:
    """One label set's value."""

    __slots__ = ("_lock", "value")

    def __init__(self) -> None:
        self._lock = Lock()
        self.value = 0.0

    def _add(self, amount: float) -> None:
        with self._lock:
            self.value += amount


class CounterSeries(Series):
    __slots__ = ()

    def inc(self, amount: float = 1) -> None:
        if amount < 0:
            raise ValueError("a counter only goes up")
        self._add(amount)


class GaugeSeries(Series):
    __slots__ = ()

    def set(self, value: float) -> None:
        with self._lock:
            self.value = float(value)

    def inc(self, amount: float = 1) -> None:
        self._add(amount)

    def dec(self, amount: float = 1) -> None:
        self._add(-amount)


class _Kept[S: Series](Instrument):
    """An instrument that keeps its values. With no labels it has its one series from the
    start."""

    def __init__(self, name: str, labelnames: Sequence[str], series: type[S]) -> None:
        super().__init__(name, labelnames)
        self._new = series
        self._lock = Lock()
        self._series: dict[Labels, S] = {}
        if not self.labelnames:
            self.labels()

    def labels(self, *values: str, **named: str) -> S:
        """The series of one label set, made at zero when it is new."""
        key = self._key(values, named)
        with self._lock:
            found = self._series.get(key)
            if found is None:
                found = self._series[key] = self._new()
            return found

    def remove(self, *values: str) -> None:
        """Forget one label set; KeyError when there is none."""
        key = self._key(values, {})
        with self._lock:
            del self._series[key]

    def clear(self) -> None:
        with self._lock:
            self._series.clear()

    def _observe(self, _options: CallbackOptions) -> list[Observation]:
        with self._lock:
            kept = list(self._series.items())
        return [Observation(series.value, self._attributes(key)) for key, series in kept]


class Counter(_Kept[CounterSeries]):
    """A total that only goes up. Its series' name always ends in ``_total``."""

    def __init__(
        self,
        name: str,
        documentation: str,
        labelnames: Sequence[str] = (),
        *,
        registry: Registry = REGISTRY,
    ) -> None:
        super().__init__(name.removesuffix("_total") + "_total", labelnames, CounterSeries)
        registry.meter.create_observable_counter(
            self.name, [self._observe], description=documentation
        )

    def inc(self, amount: float = 1) -> None:
        self.labels().inc(amount)


class Gauge(_Kept[GaugeSeries]):
    """A value that goes up and down."""

    def __init__(
        self,
        name: str,
        documentation: str,
        labelnames: Sequence[str] = (),
        *,
        registry: Registry = REGISTRY,
    ) -> None:
        super().__init__(name, labelnames, GaugeSeries)
        registry.meter.create_observable_gauge(
            self.name, [self._observe], description=documentation
        )

    def set(self, value: float) -> None:
        self.labels().set(value)

    def inc(self, amount: float = 1) -> None:
        self.labels().inc(amount)

    def dec(self, amount: float = 1) -> None:
        self.labels().dec(amount)


class ObservedGauge(Instrument):
    """A gauge whose series are what ``read`` returns, by label values, each time the
    registry is collected. It has no series while ``read`` is None."""

    def __init__(
        self,
        name: str,
        documentation: str,
        labelnames: Sequence[str] = (),
        *,
        read: Callable[[], Mapping[Labels, float]] | None = None,
        registry: Registry = REGISTRY,
    ) -> None:
        super().__init__(name, labelnames)
        self.read = read
        registry.meter.create_observable_gauge(
            self.name, [self._observe], description=documentation
        )

    def _observe(self, _options: CallbackOptions) -> Iterable[Observation]:
        if self.read is None:
            return []
        return [
            Observation(value, self._attributes(self._key(key, {})))
            for key, value in self.read().items()
        ]


class HistogramSeries:
    """One label set of a histogram."""

    __slots__ = ("_attributes", "_record")

    def __init__(
        self, record: Callable[[float, dict[str, str]], None], attributes: dict[str, str]
    ) -> None:
        self._record = record
        self._attributes = attributes

    def observe(self, value: float) -> None:
        self._record(value, self._attributes)


class Histogram(Instrument):
    """Observations counted in ``buckets``, each bound included in its bucket."""

    def __init__(
        self,
        name: str,
        documentation: str,
        labelnames: Sequence[str] = (),
        *,
        buckets: Sequence[float],
        registry: Registry = REGISTRY,
    ) -> None:
        super().__init__(name, labelnames)
        self.documentation = documentation
        self.buckets = tuple(float(bound) for bound in buckets)
        self._lock = Lock()
        self._series: dict[Labels, HistogramSeries] = {}
        self._histogram = registry.meter.create_histogram(
            name,
            description=documentation,
            explicit_bucket_boundaries_advisory=self.buckets,
        )
        registry.add_histogram(self)
        if not self.labelnames:
            self.labels()

    def labels(self, *values: str, **named: str) -> HistogramSeries:
        """The series of one label set. It exists, at zero, from the first call."""
        key = self._key(values, named)
        with self._lock:
            found = self._series.get(key)
            if found is None:
                found = self._series[key] = HistogramSeries(
                    self._histogram.record, self._attributes(key)
                )
            return found

    def observe(self, value: float) -> None:
        self.labels().observe(value)

    def with_zeros(self, observed: Metric | None, started: int) -> Metric | None:
        """What the SDK has of this histogram, and a zero point for each series it has
        none of."""
        points: list[HistogramDataPoint] = []
        if observed is not None:
            points += [p for p in observed.data.data_points if isinstance(p, HistogramDataPoint)]
        seen = {tuple(sorted((p.attributes or {}).items())) for p in points}
        with self._lock:
            known = [self._attributes(key) for key in self._series]
        now = time_ns()
        points += [
            HistogramDataPoint(
                attributes=attributes,
                start_time_unix_nano=started,
                time_unix_nano=now,
                count=0,
                sum=0.0,
                bucket_counts=[0] * (len(self.buckets) + 1),
                explicit_bounds=self.buckets,
                min=0.0,
                max=0.0,
            )
            for attributes in known
            if tuple(sorted(attributes.items())) not in seen
        ]
        if not points:
            return None
        return Metric(
            self.name,
            self.documentation,
            "",
            HistogramData(points, aggregation_temporality=AggregationTemporality.CUMULATIVE),
        )
