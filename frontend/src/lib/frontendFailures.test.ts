import { trace } from '@opentelemetry/api'
import { AlwaysOffSampler, InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace'
import { afterEach, describe, expect, it } from 'vitest'
import { BUILD, chunkPath, isChunkLoadError, recordFrontendFailure, sendKeptFailures } from './frontendFailures'

const CHROMIUM = 'Failed to fetch dynamically imported module: https://scadbuddy.example/assets/OrderPage-Cq-4JpkE.js'

function withSdk(): InMemorySpanExporter {
  const exporter = new InMemorySpanExporter()
  trace.setGlobalTracerProvider(new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] }))
  return exporter
}

afterEach(() => {
  trace.disable()
  sessionStorage.clear()
})

describe('chunk errors (#8684)', () => {
  it("reads the failing chunk's path from each engine's message", () => {
    expect(chunkPath(new TypeError(CHROMIUM))).toBe('/assets/OrderPage-Cq-4JpkE.js')
    expect(chunkPath(new TypeError('error loading dynamically imported module: /assets/a-1.js?v=2'))).toBe('/assets/a-1.js')
    expect(chunkPath(new Error('Unable to preload CSS for /assets/OrderPage-x.css'))).toBe('/assets/OrderPage-x.css')
    expect(chunkPath(new TypeError('Importing a module script failed.'))).toBeUndefined()
  })

  it('tells a chunk load from any other error', () => {
    expect(isChunkLoadError(new TypeError(CHROMIUM))).toBe(true)
    expect(isChunkLoadError(new TypeError('Importing a module script failed.'))).toBe(true)
    expect(isChunkLoadError(new TypeError("Cannot read properties of undefined (reading 'x')"))).toBe(false)
  })
})

describe('recordFrontendFailure (#8684)', () => {
  it('sends a span with the build and the chunk, never the message', () => {
    const exporter = withSdk()
    recordFrontendFailure('frontend.chunk_load_failed', new TypeError(CHROMIUM), { 'scadbuddy.recovery': 'reload' })
    const [span] = exporter.getFinishedSpans()
    expect(span?.name).toBe('frontend.chunk_load_failed')
    expect(span?.attributes).toMatchObject({
      'scadbuddy.build': BUILD,
      'scadbuddy.chunk': '/assets/OrderPage-Cq-4JpkE.js',
      'scadbuddy.failure_class': 'TypeError',
      'scadbuddy.recovery': 'reload',
    })
    expect(span?.events[0]?.attributes?.['exception.type']).toBe('TypeError')
    expect(JSON.stringify(span?.events)).not.toContain('Failed to fetch')
    expect(sessionStorage.getItem('scadbuddy:frontend-failures')).toBeNull()
  })

  it('keeps a failure from before the SDK loaded and sends it once it has', () => {
    recordFrontendFailure('frontend.error_boundary', new TypeError(CHROMIUM), { 'scadbuddy.boundary': 'page' })
    const exporter = withSdk()
    sendKeptFailures()
    const [span] = exporter.getFinishedSpans()
    expect(span?.name).toBe('frontend.error_boundary')
    expect(span?.attributes).toMatchObject({ 'scadbuddy.boundary': 'page', 'scadbuddy.kept': true })
    sendKeptFailures()
    expect(exporter.getFinishedSpans()).toHaveLength(1)
  })

  it('keeps a failure the page reloads over, for the reloaded page to send', () => {
    const exporter = withSdk()
    recordFrontendFailure('frontend.chunk_load_failed', new TypeError(CHROMIUM), {}, { keep: true })
    expect(exporter.getFinishedSpans()).toHaveLength(0)
    sendKeptFailures()
    expect(exporter.getFinishedSpans()).toHaveLength(1)
  })

  it('drops a failure the registered SDK does not sample, so no page load tries it again', () => {
    recordFrontendFailure('frontend.error_boundary', new TypeError(CHROMIUM), { 'scadbuddy.boundary': 'page' })
    const exporter = new InMemorySpanExporter()
    trace.setGlobalTracerProvider(
      new TracerProvider({ sampler: new AlwaysOffSampler(), spanProcessors: [new SimpleSpanProcessor({ exporter })] }),
    )
    sendKeptFailures()
    expect(sessionStorage.getItem('scadbuddy:frontend-failures')).toBeNull()
    recordFrontendFailure('frontend.chunk_load_failed', new TypeError(CHROMIUM))
    expect(sessionStorage.getItem('scadbuddy:frontend-failures')).toBeNull()
    expect(exporter.getFinishedSpans()).toHaveLength(0)
  })
})
