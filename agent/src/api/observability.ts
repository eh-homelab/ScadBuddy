import type { Client } from 'openapi-fetch'
import type { BackendClient } from './backend.js'

// #10737: ScadBuddy's own traces, logs and metrics. Go core serves them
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

export interface MetricInfo {
  name: string
  type?: string
  help?: string
  unit?: string
}

export interface MetricList extends Window {
  metrics: MetricInfo[]
  more: boolean
}

export interface Metric extends MetricInfo {
  labels: { name: string; values: string[]; more: boolean }[]
  series: number
  sampled: boolean
  since: string
  until: string
}

export interface MetricSeries {
  labels: Record<string, string>
  last: number | null
  min: number | null
  max: number | null
  avg: number | null
  points?: [number, number | null][]
}

export interface MetricQueryAnswer {
  query: string
  instant: boolean
  since: string
  until: string
  step_seconds?: number
  series: MetricSeries[]
  cut_series: number
}

export interface MetricListQuery extends Window {
  prefix?: string
  service?: string
  limit?: number
}

export interface MetricQuery extends Window {
  service?: string
  label?: string[]
  fn?: 'rate' | 'increase' | 'delta' | 'avg_over_time' | 'max_over_time' | 'min_over_time' | 'quantile'
  quantile?: number
  range?: string
  agg?: 'sum' | 'avg' | 'max' | 'min' | 'count'
  by?: string[]
  instant?: boolean
  step?: string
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
  '/api/v1/observability/metrics': Get<{ query: MetricListQuery; path?: never }, MetricList>
  '/api/v1/observability/metrics/{name}': Get<{ query: { service?: string } & Window; path: { name: string } }, Metric>
  '/api/v1/observability/metrics/{name}/query': Get<{ query: MetricQuery; path: { name: string } }, MetricQueryAnswer>
}

/** The backend client typed for these routes: the same client, as `settingsCatalogueClient` is. */
export const observabilityClient = (backend: BackendClient): Client<ObservabilityPaths> =>
  backend as unknown as Client<ObservabilityPaths>
