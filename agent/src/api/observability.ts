import type { Client } from 'openapi-fetch'
import type { BackendClient } from './backend.js'

// #10737: ScadBuddy's own traces and logs. Go core serves them
// (`tools/go/core/internal/observability`, area `observability`), so `pnpm gen:api`, which
// exports Python's OpenAPI only, has no types for them. These types are written by hand from the
// routes' JSON (tools/go/core/README.md, area `observability`).

export type Attributes = Record<string, unknown>

export interface TraceHit {
  trace_id: string
  root_service?: string
  root_name?: string
  start: string
  duration_ms: number
  spans: { span_id: string; name?: string; start: string; duration_ms: number; attributes: Attributes }[]
  matched: number
}

export interface TraceSearch {
  traces: TraceHit[]
  query: string
  since: string
  until: string
  more: boolean
}

export interface TraceSpan {
  span_id: string
  parent_span_id?: string
  service: string
  name: string
  kind?: string
  start: string
  duration_ms: number
  status?: string
  status_message?: string
  attributes: Attributes
  events?: { name: string; time: string; attributes?: Attributes }[]
}

export interface Trace {
  trace_id: string
  spans: TraceSpan[]
  hidden_spans: number
  cut_spans: number
}

export interface LogSearch {
  lines: { time: string; service: string; level?: string; line: string; trace_id?: string; span_id?: string; pod?: string }[]
  query: string
  since: string
  until: string
  more: boolean
}

export interface Window {
  since?: string
  until?: string
}

export interface TraceQuery extends Window {
  service?: string
  name?: string
  status?: 'error' | 'ok' | 'unset'
  min_duration_ms?: number
  attribute?: string[]
  limit?: number
}

export interface LogQuery extends Window {
  service?: string
  level?: string
  contains?: string
  trace_id?: string
  limit?: number
}

type Problem = { reason?: string; detail?: string; title?: string }

/** A GET's parameters: a search's query, or a read's path. */
type Get<Params, A> = {
  get: {
    parameters: Params & { header?: never; cookie?: never }
    requestBody?: never
    responses: {
      200: { headers: Record<string, unknown>; content: { 'application/json': A } }
      default: { headers: Record<string, unknown>; content: { 'application/problem+json': Problem } }
    }
  }
}

export interface ObservabilityPaths {
  '/api/v1/observability/traces': Get<{ query: TraceQuery; path?: never }, TraceSearch>
  '/api/v1/observability/traces/{trace_id}': Get<{ query?: never; path: { trace_id: string } }, Trace>
  '/api/v1/observability/logs': Get<{ query: LogQuery; path?: never }, LogSearch>
}

/** The backend client typed for these routes: the same client, as `settingsCatalogueClient` is. */
export const observabilityClient = (backend: BackendClient): Client<ObservabilityPaths> =>
  backend as unknown as Client<ObservabilityPaths>
