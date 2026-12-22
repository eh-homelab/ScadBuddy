from __future__ import annotations

import pytest

from scadbuddy.core.instruments import Counter, Gauge, Histogram, ObservedGauge, Registry
from tests.support.metrics import exposition, sample_value


def test_a_counter_starts_at_zero_and_ends_in_total() -> None:
    registry = Registry()
    done = Counter("sb_done", "Done.", ["kind"], registry=registry)
    done.labels("render")
    Counter("sb_all_total", "All.", registry=registry)
    assert exposition(registry) == 'sb_done_total{kind="render"} 0.0\nsb_all_total 0.0\n'
    done.labels(kind="render").inc(2)
    assert sample_value(registry, "sb_done_total", {"kind": "render"}) == 2
    with pytest.raises(ValueError, match="only goes up"):
        done.labels("render").inc(-1)


def test_a_removed_series_is_sent_no_more() -> None:
    registry = Registry()
    depth = Gauge("sb_depth", "Depth.", ["printer"], registry=registry)
    depth.labels("a").set(1)
    depth.labels("b").set(2)
    assert exposition(registry).count("sb_depth") == 2
    depth.remove("a")
    assert exposition(registry) == 'sb_depth{printer="b"} 2.0\n'
    with pytest.raises(KeyError):
        depth.remove("a")
    depth.clear()
    assert "sb_depth" not in exposition(registry)


def test_a_histogram_has_a_zero_point_until_its_first_observation() -> None:
    registry = Registry()
    seconds = Histogram("sb_seconds", "Seconds.", ["kind"], buckets=(1, 5), registry=registry)
    seconds.labels("a")
    seconds.labels("b")
    assert sample_value(registry, "sb_seconds_count", {"kind": "a"}) == 0
    for value in (0.5, 1, 3, 60):
        seconds.labels("a").observe(value)
    for le, count in (("1.0", 2), ("5.0", 3), ("+Inf", 4)):
        assert sample_value(registry, "sb_seconds_bucket", {"kind": "a", "le": le}) == count
    assert sample_value(registry, "sb_seconds_sum", {"kind": "a"}) == 64.5
    assert exposition(registry).count('sb_seconds_count{kind="b"} 0.0') == 1


def test_an_observed_gauge_is_read_at_each_collect() -> None:
    registry = Registry()
    gauge = ObservedGauge("sb_viewers", "Viewers.", ["printer"], registry=registry)
    assert exposition(registry).strip() == ""
    gauge.read = lambda: {("a",): 2}
    assert exposition(registry) == 'sb_viewers{printer="a"} 2.0\n'


def test_more_series_than_the_sdks_default_limit_stay_apart() -> None:
    registry = Registry()
    done = Counter("sb_done", "Done.", ["route"], registry=registry)
    seconds = Histogram("sb_seconds", "Seconds.", ["route"], buckets=(1,), registry=registry)
    for route in range(3000):
        done.labels(str(route)).inc()
        seconds.labels(str(route)).observe(1)
    text = exposition(registry)
    assert text.count("sb_done_total{") == text.count("sb_seconds_count{") == 3000
    assert "overflow" not in text
