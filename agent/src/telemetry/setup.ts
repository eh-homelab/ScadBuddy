// agent/src/telemetry/setup.ts
import os from 'node:os'
import { W3CTraceContextPropagator } from '@opentelemetry/core'
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-proto'
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto'
import { HttpInstrumentation } from '@opentelemetry/instrumentation-http'
import { envDetector, type Resource, resourceFromAttributes } from '@opentelemetry/resources'
import { AggregationTemporality, type IMetricReader, type PushMetricExporter, PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics'
import { NodeSDK } from '@opentelemetry/sdk-node'
import { BatchSpanProcessor, NoopSpanProcessor, type SpanExporter, type SpanProcessor } from '@opentelemetry/sdk-trace'
import { setRunning, tracedListener } from './runtime.js'
import { DEFAULT_SAMPLER } from './sampler.js'
import { ScrubbingSpanExporter } from './scrub.js'
import { type Env, exporterNamesOtlp, metricExportIntervalMs, metricsEndpoint, present, SERVICE_NAME, tracingDisabled, warnOnce } from './signals.js'

export { type Env, SERVICE_NAME, tracingDisabled }

// The agent's OpenTelemetry SDK (spec 2026-10-01 §3, §5.4), started by
// src/telemetry.ts before the app loads. Configured by the standard OTEL_*
// variables only:
//   OTEL_EXPORTER_OTLP_ENDPOINT, or the traces-specific
//   OTEL_EXPORTER_OTLP_TRACES_ENDPOINT  neither set (or OTEL_TRACES_EXPORTER=none, or any
//                                value without `otlp`, which also warns once): a
//                                provider with no exporter, so spans are created
//                                (context propagates) and dropped (§3). The exporter
//                                itself resolves the URL and the (TRACES_)HEADERS.
//   OTEL_SDK_DISABLED=true       no SDK at all: src/telemetry.ts never imports this
//                                module, so its packages are not even loaded (main.ts
//                                imports the SDK-free runtime.ts and signals.ts), and the
//                                API's no-op provider stands
//   OTEL_EXPORTER_OTLP_METRICS_ENDPOINT, or OTEL_EXPORTER_OTLP_ENDPOINT plus /v1/metrics
//                                metrics over OTLP/HTTP protobuf, cumulative, every
//                                OTEL_METRIC_EXPORT_INTERVAL ms (signals.ts metricsEndpoint
//                                has the rules, OTEL_METRICS_EXPORTER among them); neither
//                                set: no metric reader
//   OTEL_TRACES_SAMPLER          replaces DEFAULT_SAMPLER (§6)
//   OTEL_RESOURCE_ATTRIBUTES     merged into the resource (envDetector)
// SCADBUDDY_VERSION and SCADBUDDY_REVISION are build provenance stamped into
// the image (Dockerfile `agent` stage), read here for the resource only.
//
// Only incoming HTTP is instrumented. No outgoing node:http/https request is
// touched (`ignoreOutgoingRequestHook`), and the undici instrumentation is not
// installed, so fetch is untouched too: trace context leaves the agent only
// through the backend client's middleware (api/backend.ts, §4). The metric
// readers and log processors are always passed, empty when off, or NodeSDK would
// build exporters for them from the environment by its own rules.

export function agentResource(env: Env = process.env): Resource {
  return resourceFromAttributes({
    'service.name': SERVICE_NAME,
    'service.version': env.SCADBUDDY_VERSION?.trim() || 'dev',
    'service.instance.id': os.hostname(),
    'scadbuddy.revision': env.SCADBUDDY_REVISION?.trim() || 'unknown',
  })
}

/**
 * No endpoint: one NoopSpanProcessor. NodeSDK registers no tracer provider at
 * all for an empty list (sdk-node 0.222.0 `start()`), which would stop
 * propagation; §3 wants spans created and dropped.
 */
export function spanProcessors(
  env: Env = process.env,
  exporter?: SpanExporter,
  warn: (message: string) => void = warnOnce,
): SpanProcessor[] {
  if (!exporterNamesOtlp(env, 'OTEL_TRACES_EXPORTER', warn)) return [new NoopSpanProcessor()]
  if (!present(env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT) && !present(env.OTEL_EXPORTER_OTLP_ENDPOINT)) return [new NoopSpanProcessor()]
  return [new BatchSpanProcessor({ exporter: new ScrubbingSpanExporter(exporter ?? new OTLPTraceExporter()) })]
}

/**
 * With a metrics endpoint (signals.ts metricsEndpoint), one periodic reader over
 * the OTLP/HTTP protobuf exporter, which resolves the URL and the
 * (METRICS_)HEADERS itself. Cumulative whatever
 * OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE says: Prometheus's OTLP
 * receiver refuses delta, as in tools/go/telemetry/setup.go.
 */
export function metricReaders(
  env: Env = process.env,
  exporter?: PushMetricExporter,
  warn: (message: string) => void = warnOnce,
): IMetricReader[] {
  if (!metricsEndpoint(env, warn)) return []
  return [
    new PeriodicExportingMetricReader({
      exporter: exporter ?? new OTLPMetricExporter({ temporalityPreference: AggregationTemporality.CUMULATIVE }),
      exportIntervalMillis: metricExportIntervalMs(env),
    }),
  ]
}

/**
 * Incoming requests left untraced: the kubelet's probe (a trace per probe
 * otherwise), and the two server-sent-event streams, whose spans would last as
 * long as the stream, the failure §4 rejects session-long traces for. The
 * instrumentation runs these under suppressTracing, so nothing below them is
 * traced either.
 */
export function untracedIncoming(method: string | undefined, url: string | undefined): boolean {
  const path = (url ?? '').split('?')[0] ?? ''
  if (path === '/healthz') return true
  return method === 'GET' && (path === '/mcp' || /^\/api\/v1\/ai\/sessions\/[^/]+\/events$/.test(path))
}

export function httpInstrumentation(): HttpInstrumentation {
  return new HttpInstrumentation({
    ignoreOutgoingRequestHook: () => true,
    ignoreIncomingRequestHook: (request) =>
      request.socket?.localPort !== tracedListener() || untracedIncoming(request.method, request.url),
  })
}

let sdk: NodeSDK | undefined

/** Starts the SDK once; undefined when OTEL_SDK_DISABLED=true. runtime.ts shutdownTelemetry stops it. */
export function startTelemetry(env: Env = process.env): NodeSDK | undefined {
  if (sdk || tracingDisabled(env)) return sdk
  sdk = new NodeSDK({
    serviceName: SERVICE_NAME,
    resource: agentResource(env),
    resourceDetectors: [envDetector],
    spanProcessors: spanProcessors(env),
    ...(present(env.OTEL_TRACES_SAMPLER) ? {} : { sampler: DEFAULT_SAMPLER }),
    textMapPropagator: new W3CTraceContextPropagator(),
    instrumentations: [httpInstrumentation()],
    metricReaders: metricReaders(env),
    logRecordProcessors: [],
  })
  sdk.start()
  setRunning(sdk)
  return sdk
}
