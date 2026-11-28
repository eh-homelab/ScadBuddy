import { SpanStatusCode, trace, type Attributes } from '@opentelemetry/api'
import { TRACER_NAME } from './tracerName'
import { frameLines } from './traceScrub'

/**
 * #8684 — a failed chunk load and every error-boundary crash as a span in the browser's
 * traces, so a rollout break can be found in Tempo: span `frontend.chunk_load_failed` or
 * `frontend.error_boundary`, with `scadbuddy.build` (the build's `service.version`),
 * `scadbuddy.chunk` (the failing `/assets/<file>` path, when the error names one) and
 * `scadbuddy.failure_class`. The error's message never leaves the page (the scrub drops
 * it), so the chunk's path is read here, before it does.
 *
 * In the entry chunk, with `@opentelemetry/api` only. A failure before the tracing SDK
 * has loaded, or one the page is about to reload over (the batch would be lost), is kept
 * in sessionStorage and sent by `sendKeptFailures`, which `startTracing` calls: on this
 * page or on the reloaded one. It imports no back-office module (not `traceAction.ts`,
 * which imports the API client): `ErrorBoundary` puts it in the storefront's bundle too.
 */
export const BUILD = import.meta.env.VITE_SCADBUDDY_VERSION || 'dev'

const KEY = 'scadbuddy:frontend-failures'
/** Enough for a reload loop's worth; older ones are dropped first. */
const KEPT_MAX = 10

/**
 * A module the browser could not fetch, as each engine words it, and Vite's preload
 * helper for a lazy chunk's CSS (the same list as `agent/bridge.ts`).
 */
const CHUNK_LOAD = /dynamically imported module|Importing a module script failed|Unable to preload CSS/i
/** A bundle file's path, absolute or not; the query is not kept. */
const ASSET_PATH = /(?:https?:\/\/[^\s/'"]+)?(\/assets\/[^\s?#'")]+)/

/**
 * `traceAction.ts` `failureClass`'s rule, read by shape: an `ApiError` (a `status` and a
 * `problem`) is its problem `type`, or `http-<status>`; any other error its `name`.
 */
function failureClass(error: unknown): string {
  const shaped = (typeof error === 'object' && error !== null ? error : {}) as {
    name?: unknown
    status?: unknown
    problem?: { type?: unknown } | null
  }
  if (typeof shaped.status === 'number' && shaped.problem && typeof shaped.problem === 'object') {
    const type = shaped.problem.type
    return typeof type === 'string' && type && type !== 'about:blank' ? type : `http-${shaped.status}`
  }
  return typeof shaped.name === 'string' && shaped.name ? shaped.name : 'error'
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error ?? '')
}

export function isChunkLoadError(error: unknown): boolean {
  return CHUNK_LOAD.test(messageOf(error))
}

/** The `/assets/<file>` path an error names, or undefined (Safari names none). */
export function chunkPath(error: unknown): string | undefined {
  return ASSET_PATH.exec(messageOf(error))?.[1]
}

type Kept = { name: string; at: number; attributes: Attributes; type: string; stack?: string }

export type FailureName = 'frontend.chunk_load_failed' | 'frontend.error_boundary'

/**
 * Whether the tracing SDK is registered: `tracing.ts` says so by calling
 * `sendKeptFailures`. From then on a failure no span recorded was not sampled, and is
 * dropped rather than kept: kept, it would be tried again on every page load.
 */
let registered = false

/**
 * Record one failure. `keep` keeps it for a later page instead of sending it now: the
 * caller is about to reload.
 */
export function recordFrontendFailure(
  name: FailureName,
  error: unknown,
  attributes: Attributes = {},
  { keep = false }: { keep?: boolean } = {},
): void {
  const all: Attributes = { 'scadbuddy.build': BUILD, 'scadbuddy.failure_class': failureClass(error), ...attributes }
  const chunk = chunkPath(error)
  if (chunk) all['scadbuddy.chunk'] = chunk
  if (!keep && send({ name, at: Date.now(), attributes: all, ...exceptionOf(error) })) return
  store({ name, at: Date.now(), attributes: all, ...exceptionOf(error) })
}

/**
 * Send what an earlier page (or this one, before the SDK loaded) kept. Called once the
 * SDK is registered; what it does not sample is dropped, from here on too.
 */
export function sendKeptFailures(): void {
  registered = true
  const kept = read()
  if (kept.length === 0) return
  const unsent = kept.filter((failure) => !send({ ...failure, attributes: { ...failure.attributes, 'scadbuddy.kept': true } }))
  write(unsent)
}

function exceptionOf(error: unknown): { type: string; stack?: string } {
  const type = failureClass(error)
  // Frames only: the message, which a stack's first lines repeat, never leaves the page.
  return error instanceof Error && error.stack ? { type, stack: frameLines(error.stack) } : { type }
}

/**
 * True when it is done with: a recording span took it, or the registered SDK did not
 * sample it. False while no SDK is registered (not loaded yet, or off), so it is kept.
 */
function send(failure: Kept): boolean {
  const span = trace.getTracer(TRACER_NAME).startSpan(failure.name, {
    attributes: failure.attributes,
    startTime: failure.at,
    root: true,
  })
  if (!span.isRecording()) {
    span.end()
    return registered
  }
  // `ScrubbingSpanExporter` keeps the type and the stack's frames, never the message.
  span.recordException({ name: failure.type, message: '', stack: failure.stack }, failure.at)
  span.setStatus({ code: SpanStatusCode.ERROR })
  span.end(failure.at)
  return true
}

function read(): Kept[] {
  try {
    const parsed: unknown = JSON.parse(sessionStorage.getItem(KEY) || '[]')
    return Array.isArray(parsed) ? (parsed as Kept[]) : []
  } catch {
    return []
  }
}

function write(kept: Kept[]): void {
  try {
    if (kept.length === 0) sessionStorage.removeItem(KEY)
    else sessionStorage.setItem(KEY, JSON.stringify(kept.slice(-KEPT_MAX)))
  } catch {
    // No storage: the failure is not traced. Nothing else depends on it.
  }
}

function store(failure: Kept): void {
  write([...read(), failure])
}
