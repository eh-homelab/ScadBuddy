import { context, propagation, SpanKind, trace } from '@opentelemetry/api'
import { W3CTraceContextPropagator } from '@opentelemetry/core'
import { registerInstrumentations } from '@opentelemetry/instrumentation'
import { DocumentLoadInstrumentation } from '@opentelemetry/instrumentation-document-load'
import { FetchInstrumentation } from '@opentelemetry/instrumentation-fetch'
import { resourceFromAttributes } from '@opentelemetry/resources'
import {
  BatchSpanProcessor,
  ParentBasedSampler,
  SamplingDecision,
  StackContextManager,
  TracerProvider,
  type Sampler,
  type SpanLimits,
} from '@opentelemetry/sdk-trace'
import { sendKeptFailures } from './frontendFailures'
import { RELAY_PATH, RelayExporter } from './relayExporter'
import { TRACER_NAME } from './traceAction'
import { ScrubbingSpanExporter } from './traceScrub'

/** The relay's per-span caps (tracing spec 2026-10-01 §5.2), as the SDK's limits. */
export const SPAN_LIMITS: SpanLimits = {
  attributeCountLimit: 64,
  attributeValueLengthLimit: 1024,
  eventCountLimit: 16,
  attributePerEventCountLimit: 16,
  linkCountLimit: 8,
  attributePerLinkCountLimit: 16,
}
/** §5.3: with `RelayExporter`'s 48 KiB requests, keeps a flush under the keepalive cap. */
export const MAX_EXPORT_BATCH_SIZE = 64

/**
 * The polls (#2187): reads on a timer or a follow, outside any action, that would each be
 * a trace of their own. The attention badge (`agent/attention.ts` `ATTENTION_PATH`,
 * `RUNNING_PATH`), the assistant's availability (`agent/chat/availability.ts`
 * `AI_STATUS_PATH`), a print's progress (`printSource.ts` `readPrintProgress`), and the
 * client's 1 s follows: a print run (`followPrintRun`), an operation (`followOperation`,
 * the backend's and the agent's), a render job's fallback poll (`api.getJob`) and Arrange's
 * backfill follow of an output (`arrange.ts`, `followUntil('outputs', …)` → `api.getOutput`,
 * every 500 ms while the realtime socket is unavailable). A one-off read of those same paths
 * outside an action (an output page's load) is dropped with them. Only a `GET` is a poll: a
 * write to one of these paths is sampled. Literal paths, not those modules' constants:
 * importing them would pull them into this lazy chunk.
 */
function isPoll(method: unknown, url: URL): boolean {
  if (method !== 'GET') return false
  const path = url.pathname
  return (
    path === '/api/v1/ai/pending-input' ||
    path === '/api/v1/ai/status' ||
    (path === '/api/v1/ai/sessions' && url.searchParams.get('status') === 'running') ||
    /^\/api\/v1\/print\/(outputs|library)\/[^/]+\/progress$/.test(path) ||
    /^\/api\/v1\/(print\/runs|operations|ai\/operations|jobs|outputs)\/[^/]+$/.test(path)
  )
}

/**
 * Spec §6's root rule for the page (#2187): a `fetch` outside any action is traced, so a
 * page's or dialog's loads reach Tempo, except a poll's or another origin's. Those are
 * dropped; a poll's `traceparent` still goes, unsampled, so the backend drops its trace too.
 */
const noParentlessPolls: Sampler = {
  shouldSample: (_context, _traceId, _name, kind, attributes) => {
    if (kind !== SpanKind.CLIENT) return { decision: SamplingDecision.RECORD_AND_SAMPLED }
    // instrumentation-fetch sets `url.full` (stable semconv) at span start; were it renamed,
    // every parentless fetch would fall to NOT_RECORD, which the tests would catch.
    const full = attributes['url.full']
    let keep = false
    if (typeof full === 'string') {
      try {
        const url = new URL(full, location.href)
        // `http.request.method` is set at span start too, normalised to upper case.
        keep = url.origin === location.origin && !isPoll(attributes['http.request.method'], url)
      } catch {
        // Not a URL: dropped.
      }
    }
    return { decision: keep ? SamplingDecision.RECORD_AND_SAMPLED : SamplingDecision.NOT_RECORD }
  },
  toString: () => 'NoParentlessPolls',
}

let stop: (() => Promise<void>) | null = null

/**
 * The page's tracing (§5.3), loaded lazily by `main.tsx` after the first paint:
 * a `TracerProvider`, sampling as §6 says, whose `BatchSpanProcessor` exports through
 * `ScrubbingSpanExporter` → `RelayExporter`; W3C trace context only, no baggage (§4);
 * fetch instrumentation that injects `traceparent` only into same-origin requests
 * (never Bambuddy or Google Fonts), and document-load instrumentation. Calling it
 * again does nothing. When the relay answers `X-ScadBuddy-Tracing: off` it undoes itself, so no `traceparent` is sent any more. Spans are flushed when the page is hidden. Returns the function that undoes it, for tests.
 */
export function startTracing(): () => Promise<void> {
  if (stop) return stop
  // The relay's off is the backend's only, but the page's `traceparent` would make every
  // downstream span the child of one nobody exports: so off undoes the tracing itself.
  const exporter = new RelayExporter(() => void undo())
  const provider = new TracerProvider({
    resource: resourceFromAttributes({
      'service.name': TRACER_NAME,
      'service.version': import.meta.env.VITE_SCADBUDDY_VERSION || 'dev',
    }),
    sampler: new ParentBasedSampler({ root: noParentlessPolls }),
    spanLimits: SPAN_LIMITS,
    spanProcessors: [
      new BatchSpanProcessor({
        exporter: new ScrubbingSpanExporter(exporter),
        maxExportBatchSize: MAX_EXPORT_BATCH_SIZE,
      }),
    ],
  })
  // SDK 3 dropped `WebTracerProvider.register`: install the context manager, propagator
  // and provider as it did.
  context.setGlobalContextManager(new StackContextManager().enable())
  propagation.setGlobalPropagator(new W3CTraceContextPropagator())
  trace.setGlobalTracerProvider(provider)
  // #8684: the failures from before the SDK loaded, or from the page this one reloaded.
  sendKeptFailures()
  const unload = registerInstrumentations({
    tracerProvider: provider,
    instrumentations: [
      new FetchInstrumentation({
        // Empty: same-origin only. The instrumentation always allows the page's own origin.
        propagateTraceHeaderCorsUrls: [],
        ignoreUrls: [`${location.origin}${RELAY_PATH}`],
      }),
      new DocumentLoadInstrumentation(),
    ],
  })
  // The SDK installs no listeners of its own; `keepalive` lets this flush outlive the page.
  const flush = () => void provider.forceFlush().catch(() => undefined)
  const onVisibility = () => {
    if (document.visibilityState === 'hidden') flush()
  }
  document.addEventListener('visibilitychange', onVisibility)
  window.addEventListener('pagehide', flush)
  async function undo() {
    document.removeEventListener('visibilitychange', onVisibility)
    window.removeEventListener('pagehide', flush)
    unload()
    await provider.shutdown()
    trace.disable()
    context.disable()
    propagation.disable()
    stop = null
  }
  stop = undo
  return undo
}
