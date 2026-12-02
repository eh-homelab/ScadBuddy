// agent/test/telemetry.setup.test.ts
import { hostname } from 'node:os'
import { BatchSpanProcessor, InMemorySpanExporter, NoopSpanProcessor } from '@opentelemetry/sdk-trace'
import { AggregationTemporality, InMemoryMetricExporter, InstrumentType, PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics'
import { describe, expect, it, vi } from 'vitest'
import {
  agentResource,
  httpInstrumentation,
  metricReaders,
  SERVICE_NAME,
  spanProcessors,
  tracingDisabled,
  untracedIncoming,
} from '../src/telemetry/setup.js'
import { traceListener } from '../src/telemetry/runtime.js'

describe('telemetry setup', () => {
  it('reads metrics periodically with an endpoint, cumulative; none without one', async () => {
    expect(metricReaders({})).toEqual([])
    expect(metricReaders({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://alloy:4318', OTEL_METRICS_EXPORTER: 'none' })).toEqual([])
    expect(metricReaders({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://alloy:4318', OTEL_SDK_DISABLED: 'true' })).toEqual([])
    const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE)
    const readers = metricReaders({ OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: 'http://alloy:4318/v1/metrics' }, exporter)
    expect(readers).toHaveLength(1)
    expect(readers[0]).toBeInstanceOf(PeriodicExportingMetricReader)
    await readers[0]!.shutdown()
    // Cumulative whatever the temporality preference says: Prometheus's OTLP receiver refuses delta.
    vi.stubEnv('OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE', 'delta')
    try {
      const own = metricReaders({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://alloy:4318' })
      expect(own[0]).toBeInstanceOf(PeriodicExportingMetricReader)
      expect(own[0]!.selectAggregationTemporality(InstrumentType.COUNTER)).toBe(AggregationTemporality.CUMULATIVE)
      await own[0]!.shutdown()
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('names the service, its build and its host', () => {
    const resource = agentResource({ SCADBUDDY_VERSION: 'sha-abc1234', SCADBUDDY_REVISION: 'a'.repeat(40) })
    expect(resource.attributes).toEqual({
      'service.name': SERVICE_NAME,
      'service.version': 'sha-abc1234',
      'service.instance.id': hostname(),
      'scadbuddy.revision': 'a'.repeat(40),
    })
    expect(agentResource({}).attributes).toMatchObject({ 'service.version': 'dev', 'scadbuddy.revision': 'unknown' })
  })

  it('without an endpoint, creates spans and drops them; with one, batches through the scrub', async () => {
    const none = spanProcessors({})
    expect(none).toHaveLength(1)
    expect(none[0]).toBeInstanceOf(NoopSpanProcessor)
    expect(spanProcessors({ OTEL_EXPORTER_OTLP_ENDPOINT: '  ' })[0]).toBeInstanceOf(NoopSpanProcessor)
    const batched = spanProcessors({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://alloy:4318' }, new InMemorySpanExporter())
    expect(batched[0]).toBeInstanceOf(BatchSpanProcessor)
    await batched[0]!.shutdown()
  })

  it('exports for the traces-specific endpoint alone, unless OTEL_TRACES_EXPORTER=none', async () => {
    const traces = { OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'http://alloy:4318/custom/path' }
    const batched = spanProcessors(traces, new InMemorySpanExporter())
    expect(batched[0]).toBeInstanceOf(BatchSpanProcessor)
    await batched[0]!.shutdown()
    expect(spanProcessors({ OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: ' ' })[0]).toBeInstanceOf(NoopSpanProcessor)
    for (const value of ['none', 'NONE', ' None ']) {
      expect(spanProcessors({ ...traces, OTEL_TRACES_EXPORTER: value })[0]).toBeInstanceOf(NoopSpanProcessor)
      expect(
        spanProcessors({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://alloy:4318', OTEL_TRACES_EXPORTER: value })[0],
      ).toBeInstanceOf(NoopSpanProcessor)
    }
    const otlp = spanProcessors({ ...traces, OTEL_TRACES_EXPORTER: 'otlp' }, new InMemorySpanExporter())
    expect(otlp[0]).toBeInstanceOf(BatchSpanProcessor)
    await otlp[0]!.shutdown()
  })

  it('turns off with one warning for an exporter it does not ship; a list containing otlp exports', async () => {
    const endpoint = { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://alloy:4318' }
    const warn = vi.fn()
    expect(spanProcessors({ ...endpoint, OTEL_TRACES_EXPORTER: ' Console ' }, undefined, warn)[0]).toBeInstanceOf(NoopSpanProcessor)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0]![0]).toContain('Console')
    const quiet = vi.fn()
    spanProcessors({ ...endpoint, OTEL_TRACES_EXPORTER: 'none' }, undefined, quiet)
    expect(quiet).not.toHaveBeenCalled()
    for (const value of ['otlp,console', ' Console , OTLP ', '', '  ']) {
      const processors = spanProcessors({ ...endpoint, OTEL_TRACES_EXPORTER: value }, new InMemorySpanExporter(), quiet)
      expect(processors[0]).toBeInstanceOf(BatchSpanProcessor)
      await processors[0]!.shutdown()
    }
    expect(quiet).not.toHaveBeenCalled()
  })

  it('is disabled only by OTEL_SDK_DISABLED=true', () => {
    expect(tracingDisabled({ OTEL_SDK_DISABLED: 'true' })).toBe(true)
    expect(tracingDisabled({ OTEL_SDK_DISABLED: 'TRUE' })).toBe(true)
    expect(tracingDisabled({ OTEL_SDK_DISABLED: 'false' })).toBe(false)
    expect(tracingDisabled({})).toBe(false)
  })

  it('leaves probes and long-lived streams untraced', () => {
    expect(untracedIncoming('GET', '/healthz')).toBe(true)
    expect(untracedIncoming('GET', '/healthz?x=1')).toBe(true)
    expect(untracedIncoming('GET', '/mcp')).toBe(true)
    expect(untracedIncoming('POST', '/mcp')).toBe(false)
    expect(untracedIncoming('GET', '/api/v1/ai/sessions/0d6c6a3e-0000-4000-8000-000000000000/events?after=3')).toBe(true)
    expect(untracedIncoming('GET', '/api/v1/ai/sessions/0d6c6a3e-0000-4000-8000-000000000000')).toBe(false)
    expect(untracedIncoming('POST', '/api/v1/ai/approvals/x/approve')).toBe(false)
  })

  it('instruments incoming requests only', () => {
    const instrumentation = httpInstrumentation()
    try {
      const config = instrumentation.getConfig()
      expect(config.ignoreOutgoingRequestHook?.({})).toBe(true)
      traceListener(8081)
      const on = (localPort: number, method: string, url: string) =>
        config.ignoreIncomingRequestHook?.({ method, url, socket: { localPort } } as never)
      expect(on(8081, 'GET', '/healthz')).toBe(true)
      expect(on(8081, 'POST', '/mcp')).toBe(false)
      // Any other listener: the plugin forwarder's loopback server.
      expect(on(40123, 'POST', '/p/token')).toBe(true)
      expect(on(40123, 'POST', '/mcp')).toBe(true)
      expect(config.headersToSpanAttributes).toBeUndefined()
    } finally {
      instrumentation.disable()
    }
  })
})
