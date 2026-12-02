//! The Temporal SDK's own metrics (`temporal_*`: polls, task latencies, slots, request
//! counts) on the worker's meter provider, so they leave through the one OTLP metric
//! exporter with the worker's resource.
//!
//! Core asks its runtime for a `CoreMeter` (`temporalio_common::telemetry::metrics`). Its
//! own OpenTelemetry one, `CoreOtelMeter`, can only be built with its own exporter and
//! provider (`temporalio_common::telemetry::build_otlp_metric_exporter`), so [`SdkMeter`]
//! makes the same instruments on a [`Meter`] of ours. Durations are recorded as `f64`
//! seconds with unit `s`, as `CoreOtelMeter` does with `use_seconds_for_durations`, and
//! [`temporal_histograms`] gives each histogram core's default bounds in seconds
//! (`default_buckets_for`).

use std::sync::Arc;
use std::time::Duration;

use opentelemetry::KeyValue;
use opentelemetry::metrics::{Meter, MeterProvider as _};
use opentelemetry_sdk::metrics::{
    Aggregation, Instrument, InstrumentKind, SdkMeterProvider, Stream,
};
use temporalio_common::telemetry::TelemetryOptions;
use temporalio_common::telemetry::metrics::{
    CoreMeter, Counter, Gauge, GaugeF64, Histogram, HistogramDuration, HistogramDurationBase,
    HistogramF64, HistogramF64Base, MetricAttributable, MetricAttributes, MetricParameters,
    NewAttributes, UpDownCounter, default_buckets_for,
};

/// The prefix core puts on each of its metric names (`TelemetryOptions` `metric_prefix`'s
/// default, `temporalio_common::telemetry::METRIC_PREFIX`).
const PREFIX: &str = temporalio_common::telemetry::METRIC_PREFIX;

/// The Temporal runtime's telemetry: core's metrics on `meters` when metrics are
/// exported, else none, as `TelemetryOptions::default()` has.
pub(crate) fn telemetry_options(meters: Option<&SdkMeterProvider>) -> TelemetryOptions {
    TelemetryOptions::builder()
        .maybe_metrics(meters.map(|p| Arc::new(SdkMeter::new(p)) as Arc<dyn CoreMeter>))
        .build()
}

/// A view that gives each `temporal_` histogram core's default bounds, in seconds; other
/// instruments keep the SDK's defaults.
pub(crate) fn temporal_histograms(instrument: &Instrument) -> Option<Stream> {
    if instrument.kind() != InstrumentKind::Histogram {
        return None;
    }
    let name = instrument.name().strip_prefix(PREFIX)?;
    Stream::builder()
        .with_aggregation(Aggregation::ExplicitBucketHistogram {
            boundaries: default_buckets_for(name, true).to_vec(),
            record_min_max: true,
        })
        .build()
        .ok()
}

/// Core's instruments on one meter of the worker's provider.
#[derive(Debug)]
struct SdkMeter {
    meter: Meter,
}

impl SdkMeter {
    fn new(provider: &SdkMeterProvider) -> Self {
        Self {
            meter: provider.meter("temporal-core-sdk"),
        }
    }

    fn histogram_u64(&self, params: MetricParameters) -> opentelemetry::metrics::Histogram<u64> {
        self.meter
            .u64_histogram(params.name)
            .with_unit(params.unit)
            .with_description(params.description)
            .build()
    }

    fn histogram_seconds(
        &self,
        params: MetricParameters,
    ) -> opentelemetry::metrics::Histogram<f64> {
        self.meter
            .f64_histogram(params.name)
            .with_unit(params.unit)
            .with_description(params.description)
            .build()
    }
}

fn key_values(attribs: NewAttributes) -> impl Iterator<Item = KeyValue> {
    attribs.attributes.into_iter().map(KeyValue::from)
}

impl CoreMeter for SdkMeter {
    fn new_attributes(&self, attribs: NewAttributes) -> MetricAttributes {
        MetricAttributes::OTel {
            kvs: Arc::new(key_values(attribs).collect()),
        }
    }

    fn extend_attributes(
        &self,
        existing: MetricAttributes,
        attribs: NewAttributes,
    ) -> MetricAttributes {
        match existing {
            MetricAttributes::OTel { mut kvs } => {
                Arc::make_mut(&mut kvs).extend(key_values(attribs));
                MetricAttributes::OTel { kvs }
            }
            // Attributes another meter made; only this meter's reach its instruments.
            _ => self.new_attributes(attribs),
        }
    }

    fn counter(&self, params: MetricParameters) -> Counter {
        Counter::new(Arc::new(
            self.meter
                .u64_counter(params.name)
                .with_unit(params.unit)
                .with_description(params.description)
                .build(),
        ))
    }

    fn histogram(&self, params: MetricParameters) -> Histogram {
        Histogram::new(Arc::new(self.histogram_u64(params)))
    }

    fn histogram_f64(&self, params: MetricParameters) -> HistogramF64 {
        HistogramF64::new(Arc::new(self.histogram_seconds(params)))
    }

    fn histogram_duration(&self, mut params: MetricParameters) -> HistogramDuration {
        params.unit = "s".into();
        HistogramDuration::new(Arc::new(Seconds(self.histogram_seconds(params))))
    }

    fn gauge(&self, params: MetricParameters) -> Gauge {
        Gauge::new(Arc::new(
            self.meter
                .u64_gauge(params.name)
                .with_unit(params.unit)
                .with_description(params.description)
                .build(),
        ))
    }

    fn gauge_f64(&self, params: MetricParameters) -> GaugeF64 {
        GaugeF64::new(Arc::new(
            self.meter
                .f64_gauge(params.name)
                .with_unit(params.unit)
                .with_description(params.description)
                .build(),
        ))
    }

    fn up_down_counter(&self, params: MetricParameters) -> UpDownCounter {
        UpDownCounter::new(Arc::new(
            self.meter
                .i64_up_down_counter(params.name)
                .with_unit(params.unit)
                .with_description(params.description)
                .build(),
        ))
    }
}

/// A duration histogram that records seconds.
struct Seconds(opentelemetry::metrics::Histogram<f64>);

struct BoundSeconds(Box<dyn HistogramF64Base>);

impl HistogramDurationBase for BoundSeconds {
    fn records(&self, value: Duration) {
        self.0.records(value.as_secs_f64());
    }
}

impl MetricAttributable<Box<dyn HistogramDurationBase>> for Seconds {
    fn with_attributes(
        &self,
        attributes: &MetricAttributes,
    ) -> Result<Box<dyn HistogramDurationBase>, Box<dyn std::error::Error>> {
        Ok(Box::new(BoundSeconds(self.0.with_attributes(attributes)?)))
    }
}

#[cfg(test)]
mod tests {
    use opentelemetry_sdk::metrics::InMemoryMetricExporter;
    use opentelemetry_sdk::metrics::data::{AggregatedMetrics, MetricData};
    use temporalio_common::telemetry::metrics::MetricKeyValue;
    use temporalio_common::telemetry::telemetry_init;

    use super::*;

    #[test]
    fn no_meter_provider_gives_core_no_metrics() {
        assert!(telemetry_options(None).metrics.is_none());
    }

    /// Core's meter on our provider: its names carry `temporal_`, a duration is seconds in
    /// core's bounds for it, and a counter keeps its labels.
    #[test]
    fn core_records_temporal_metrics_on_the_worker_provider_in_seconds() {
        let exporter = InMemoryMetricExporter::default();
        let provider = SdkMeterProvider::builder()
            .with_periodic_exporter(exporter.clone())
            .with_view(temporal_histograms)
            .build();
        let options = telemetry_options(Some(&provider));
        assert!(options.metrics.is_some());
        assert_eq!(options.metric_prefix, PREFIX);

        let meter = telemetry_init(options)
            .unwrap()
            .get_temporal_metric_meter()
            .expect("a temporal meter");
        let attrs = meter.new_attributes(NewAttributes::new(vec![MetricKeyValue::new(
            "task_queue",
            "slicer",
        )]));
        meter
            .histogram_duration("activity_execution_latency".into())
            .record(Duration::from_millis(250), &attrs);
        meter.counter("activity_poll_no_task".into()).add(2, &attrs);

        provider.force_flush().unwrap();
        let exported = exporter.get_finished_metrics().unwrap();
        let metrics: Vec<_> = exported
            .iter()
            .flat_map(|rm| rm.scope_metrics())
            .flat_map(|sm| sm.metrics())
            .collect();
        let latency = metrics
            .iter()
            .find(|m| m.name() == "temporal_activity_execution_latency")
            .expect("the latency histogram");
        assert_eq!(latency.unit(), "s");
        let AggregatedMetrics::F64(MetricData::Histogram(histogram)) = latency.data() else {
            panic!("not an f64 histogram: {:?}", latency.data());
        };
        let point = histogram.data_points().next().expect("a data point");
        assert!((point.sum() - 0.25).abs() < 1e-9, "sum {}", point.sum());
        assert_eq!(
            point.bounds().collect::<Vec<_>>(),
            default_buckets_for("activity_execution_latency", true)
        );

        let polls = metrics
            .iter()
            .find(|m| m.name() == "temporal_activity_poll_no_task")
            .expect("the poll counter");
        let AggregatedMetrics::U64(MetricData::Sum(sum)) = polls.data() else {
            panic!("not a u64 sum: {:?}", polls.data());
        };
        let point = sum.data_points().next().expect("a data point");
        assert_eq!(point.value(), 2);
        assert!(
            point
                .attributes()
                .any(|kv| kv.key.as_str() == "task_queue" && kv.value.as_str() == "slicer"),
            "{:?}",
            point.attributes().collect::<Vec<_>>()
        );
    }
}
