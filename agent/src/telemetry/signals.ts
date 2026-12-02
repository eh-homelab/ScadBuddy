// agent/src/telemetry/signals.ts
import os from 'node:os'
import { posix } from 'node:path'
import type { RuntimeOptions } from '@temporalio/worker'

// Which OTLP signals are on, read from the standard OTEL_* variables, with no
// OpenTelemetry SDK import: main.ts imports this for the Temporal runtime's
// metrics (temporalRuntimeOptions), and setup.ts for the SDK's traces and
// metrics. The rules are the Go services' (tools/go/telemetry/setup.go
// `Endpoint`):
//   OTEL_SDK_DISABLED=true             every signal off
//   OTEL_TRACES_EXPORTER,              unset or a comma list that names otlp: on;
//   OTEL_METRICS_EXPORTER              none: off; any other value: off, with a warning
//   OTEL_EXPORTER_OTLP_METRICS_ENDPOINT the metrics URL as is; else
//   OTEL_EXPORTER_OTLP_ENDPOINT        its base URL plus /v1/metrics; neither: metrics off
//   OTEL_METRIC_EXPORT_INTERVAL        milliseconds between metric exports, default 60000

export const SERVICE_NAME = 'scadbuddy-agent'

export const DEFAULT_METRIC_EXPORT_INTERVAL_MS = 60_000

export type Env = Readonly<Record<string, string | undefined>>

const warned = new Set<string>()

/** setup.ts and main.ts both read the rules: each warning is logged once per process. */
export function warnOnce(message: string): void {
  if (warned.has(message)) return
  warned.add(message)
  console.warn(message)
}

export function present(value: string | undefined): boolean {
  return value !== undefined && value.trim() !== ''
}

export function tracingDisabled(env: Env = process.env): boolean {
  return env.OTEL_SDK_DISABLED?.trim().toLowerCase() === 'true'
}

/** Whether a signal's exporter variable (OTEL_TRACES_EXPORTER, OTEL_METRICS_EXPORTER) leaves OTLP on. */
export function exporterNamesOtlp(env: Env, variable: string, warn: (message: string) => void = warnOnce): boolean {
  const named = env[variable]?.trim() ?? ''
  if (named === '') return true
  const names = named.split(',').map((name) => name.trim().toLowerCase())
  if (names.includes('otlp')) return true
  if (named.toLowerCase() !== 'none') warn(`${variable}=${named} is not an exporter the agent ships; that signal is off`)
  return false
}

function parsedUrl(value: string): URL | undefined {
  try {
    return new URL(value)
  } catch {
    return undefined
  }
}

/**
 * The OTLP/HTTP metrics URL, or undefined when metrics are off. A value that is
 * not a URL turns metrics off with a warning; it never stops the agent.
 */
export function metricsEndpoint(env: Env = process.env, warn: (message: string) => void = warnOnce): string | undefined {
  if (tracingDisabled(env) || !exporterNamesOtlp(env, 'OTEL_METRICS_EXPORTER', warn)) return undefined
  const own = env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT?.trim() ?? ''
  const base = env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim() ?? ''
  if (own === '' && base === '') return undefined
  const url = parsedUrl(own !== '' ? own : base)
  if (!url) {
    warn(`${own !== '' ? 'OTEL_EXPORTER_OTLP_METRICS_ENDPOINT' : 'OTEL_EXPORTER_OTLP_ENDPOINT'} is not a URL; metrics are off`)
    return undefined
  }
  if (own === '') url.pathname = posix.join('/', url.pathname, '/v1/metrics')
  return url.toString()
}

/** OTEL_METRIC_EXPORT_INTERVAL in milliseconds; unset, or not a positive number, gives the default. */
export function metricExportIntervalMs(env: Env = process.env): number {
  const raw = env.OTEL_METRIC_EXPORT_INTERVAL?.trim() ?? ''
  const value = raw === '' ? Number.NaN : Number(raw)
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_METRIC_EXPORT_INTERVAL_MS
}

/**
 * The Temporal runtime's options (main.ts `Runtime.install`). With metrics on,
 * the SDK's own metrics (worker polls, task latencies, slots) go to the same
 * OTLP/HTTP URL, cumulative (Prometheus's OTLP receiver refuses delta), with
 * durations in seconds. Core puts its global tags on the metrics' resource
 * (@temporalio/core-bridge 1.27.0 sdk-core `telemetry/otel.rs`
 * `default_resource`), so `service.name` and `service.instance.id` match the
 * resource setup.ts gives the agent's own signals.
 */
export function temporalRuntimeOptions(env: Env = process.env, warn: (message: string) => void = warnOnce): RuntimeOptions {
  const url = metricsEndpoint(env, warn)
  if (!url) return { shutdownSignals: [] }
  return {
    shutdownSignals: [],
    telemetryOptions: {
      metrics: {
        globalTags: { 'service.name': SERVICE_NAME, 'service.instance.id': os.hostname() },
        otel: {
          url,
          http: true,
          metricsExportInterval: metricExportIntervalMs(env),
          temporality: 'cumulative',
          useSecondsForDurations: true,
        },
      },
    },
  }
}
