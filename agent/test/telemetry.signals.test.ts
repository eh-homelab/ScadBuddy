// agent/test/telemetry.signals.test.ts
import { hostname } from 'node:os'
import { Runtime } from '@temporalio/worker'
import { describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_METRIC_EXPORT_INTERVAL_MS,
  metricExportIntervalMs,
  metricsEndpoint,
  SERVICE_NAME,
  metricsHeaders,
  temporalRuntimeOptions,
} from '../src/telemetry/signals.js'

const base = { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://alloy:4318' }

describe('telemetry signals', () => {
  it('sends metrics to the metrics URL as is, else to the base URL plus /v1/metrics', () => {
    expect(metricsEndpoint({})).toBeUndefined()
    expect(metricsEndpoint({ OTEL_EXPORTER_OTLP_ENDPOINT: '  ' })).toBeUndefined()
    expect(metricsEndpoint(base)).toBe('http://alloy:4318/v1/metrics')
    expect(metricsEndpoint({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://alloy:4318/otlp/' })).toBe('http://alloy:4318/otlp/v1/metrics')
    const own = { ...base, OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: ' http://mimir:4318/custom ' }
    expect(metricsEndpoint(own)).toBe('http://mimir:4318/custom')
  })

  it('turns metrics off for OTEL_SDK_DISABLED=true and for OTEL_METRICS_EXPORTER=none', () => {
    expect(metricsEndpoint({ ...base, OTEL_SDK_DISABLED: 'TRUE' })).toBeUndefined()
    expect(metricsEndpoint({ ...base, OTEL_SDK_DISABLED: 'false' })).toBe('http://alloy:4318/v1/metrics')
    const warn = vi.fn()
    for (const value of ['none', ' None ']) {
      expect(metricsEndpoint({ ...base, OTEL_METRICS_EXPORTER: value }, warn)).toBeUndefined()
    }
    expect(warn).not.toHaveBeenCalled()
    for (const value of ['otlp', ' Prometheus , OTLP ', '']) {
      expect(metricsEndpoint({ ...base, OTEL_METRICS_EXPORTER: value }, warn)).toBe('http://alloy:4318/v1/metrics')
    }
    expect(warn).not.toHaveBeenCalled()
  })

  it('warns and turns metrics off for an exporter it does not ship or a value that is not a URL', () => {
    const warn = vi.fn()
    expect(metricsEndpoint({ ...base, OTEL_METRICS_EXPORTER: 'prometheus' }, warn)).toBeUndefined()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0]![0]).toContain('OTEL_METRICS_EXPORTER=prometheus')
    expect(metricsEndpoint({ OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: 'alloy 4318' }, warn)).toBeUndefined()
    expect(warn).toHaveBeenCalledTimes(2)
    expect(warn.mock.calls[1]![0]).toContain('OTEL_EXPORTER_OTLP_METRICS_ENDPOINT')
  })

  it('reads the export interval in milliseconds, default 60 s', () => {
    expect(metricExportIntervalMs({})).toBe(DEFAULT_METRIC_EXPORT_INTERVAL_MS)
    expect(DEFAULT_METRIC_EXPORT_INTERVAL_MS).toBe(60_000)
    expect(metricExportIntervalMs({ OTEL_METRIC_EXPORT_INTERVAL: ' 15000 ' })).toBe(15_000)
    for (const value of ['0', '-5', 'soon', ' ']) {
      expect(metricExportIntervalMs({ OTEL_METRIC_EXPORT_INTERVAL: value })).toBe(DEFAULT_METRIC_EXPORT_INTERVAL_MS)
    }
  })

  it('gives the Temporal runtime no metrics without an endpoint', () => {
    expect(temporalRuntimeOptions({})).toEqual({ shutdownSignals: [] })
    expect(temporalRuntimeOptions({ ...base, OTEL_SDK_DISABLED: 'true' })).toEqual({ shutdownSignals: [] })
  })

  it('passes the metrics headers to the Temporal runtime, which does not read them itself', () => {
    expect(metricsHeaders({ OTEL_EXPORTER_OTLP_HEADERS: 'x-shared=1' })).toEqual({ 'x-shared': '1' })
    expect(
      metricsHeaders({ OTEL_EXPORTER_OTLP_HEADERS: 'x-shared=1', OTEL_EXPORTER_OTLP_METRICS_HEADERS: 'x-scope-orgid=a%20b, x-two=2' }),
    ).toEqual({ 'x-scope-orgid': 'a b', 'x-two': '2' })
    expect(metricsHeaders({ OTEL_EXPORTER_OTLP_HEADERS: 'novalue,=x' })).toEqual({})
    const options = temporalRuntimeOptions({ ...base, OTEL_EXPORTER_OTLP_METRICS_HEADERS: 'authorization=Bearer%20t' })
    expect(options.telemetryOptions?.metrics).toMatchObject({ otel: { headers: { authorization: 'Bearer t' } } })
  })

  it('installs the Temporal runtime with cumulative OTLP/HTTP metrics named as the agent', () => {
    const options = temporalRuntimeOptions({ ...base, OTEL_METRIC_EXPORT_INTERVAL: '30000' })
    expect(options).toEqual({
      shutdownSignals: [],
      telemetryOptions: {
        metrics: {
          globalTags: { 'service.name': SERVICE_NAME, 'service.instance.id': hostname() },
          otel: {
            url: 'http://alloy:4318/v1/metrics',
            http: true,
            metricsExportInterval: 30_000,
            temporality: 'cumulative',
            useSecondsForDurations: true,
          },
        },
      },
    })
    // Core accepts the options: an unreachable collector does not fail the install.
    const install = vi.spyOn(Runtime, 'install')
    const runtime = Runtime.install(options)
    expect(install).toHaveBeenCalledWith(options)
    expect(runtime.options.runtimeOptions.metricsExporter).toMatchObject({
      type: 'otel',
      url: 'http://alloy:4318/v1/metrics',
      protocol: 'http',
      metricPeriodicity: 30_000,
      metricTemporality: 'cumulative',
      useSecondsForDurations: true,
      globalTags: { 'service.name': SERVICE_NAME },
    })
  })
})
