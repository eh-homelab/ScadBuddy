import { z } from 'zod'
import { observabilityClient } from '../api/observability.js'
import type { BackendClient } from '../api/backend.js'
import { ok } from './call.js'
import { defineTool, json, ToolError } from './registry.js'

// #10737: ScadBuddy's own traces, logs and metrics, read only. Go core serves the routes
// (`tools/go/core/internal/observability`); Python does not, so the types are hand-written
// (`api/observability.ts`) and the tools have `routes: []`. Core builds every query from the
// filters and keeps it to ScadBuddy's services, and redacts secrets before it answers.

/** core `observability.TextMax`. */
const TEXT_MAX = 200
/** core `observability.TraceLimitMax` and `LogLimitMax`. */
export const TRACE_LIMIT_MAX = 100
export const LOG_LIMIT_MAX = 1000
/** core `observability.MetricLimitMax`, `SeriesLimitMax`, `MatchersMax` and `ByMax`. */
export const METRIC_LIMIT_MAX = 500
export const SERIES_LIMIT_MAX = 100
const MATCHERS_MAX = 10
const BY_MAX = 10
/** core `observability.AttributesMax`. */
const ATTRIBUTES_MAX = 10

const service = z
  .string()
  .regex(/^scadbuddy[A-Za-z0-9._-]{0,80}$/)
  .optional()
  .describe('One ScadBuddy service, such as scadbuddy-core, scadbuddy-api, scadbuddy-agent, scadbuddy-print or scadbuddy-web')
const since = z
  .string()
  .max(40)
  .optional()
  .describe('Start: an RFC 3339 time, or a duration before `until` such as 30m or 6h (1h by default; the window is at most 24h)')
const until = z.string().max(40).optional().describe('End: an RFC 3339 time (now by default)')

/** Runs a read and names the area when core does not serve it (a 404 with no reason). */
async function read<T>(
  what: string,
  answer: Promise<{ data?: T; error?: unknown; response: Response }>,
): Promise<T> {
  const { response, error } = await answer
  const reason = typeof error === 'object' && error !== null ? (error as { reason?: unknown }).reason : undefined
  if (response.status === 404 && reason === undefined) {
    throw new ToolError(`${what} failed (HTTP 404): this server does not serve traces, logs and metrics (core area observability)`, 404)
  }
  return ok(answer, what)
}

const client = (backend: BackendClient) => observabilityClient(backend)

const metricName = z
  .string()
  .regex(/^[A-Za-z_:][A-Za-z0-9_:]{0,199}$/)
  .describe("A metric name as metric_list answers it, such as 'http_server_request_duration_count'")
const label = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,99}$/)

export const observabilityTools = [
  defineTool({
    name: 'trace_search',
    label: 'Search traces',
    description:
      "Searches ScadBuddy's own traces (Tempo) by filters: `service`, the span `name` exactly, `status` (`error`, `ok`, " +
      '`unset`), `min_duration_ms`, and `attributes`, each `key=value` (a key may start with `span.` or `resource.`; ' +
      'without one it matches either), all of which must match one span. Answers each trace with its id, root span, ' +
      'start, duration and the spans that matched (at most 10 a trace), with `query`, the TraceQL core ran, and ' +
      '`more` when there may be more traces. Only ScadBuddy services are searched; secrets in values are ' +
      '`[redacted]`. Read one trace whole with trace_get, and its logs with log_search `trace_id`.',
    input: z.object({
      service,
      name: z.string().max(TEXT_MAX).optional().describe("A span's name exactly, such as 'GET /api/v1/prints' or 'pgxpool.acquire'"),
      status: z.enum(['error', 'ok', 'unset']).optional(),
      min_duration_ms: z.number().int().min(0).max(86_400_000).optional(),
      attributes: z
        .array(z.string().max(TEXT_MAX + 101).regex(/^(?:(?:span|resource)\.)?[A-Za-z_][A-Za-z0-9_.-]{0,99}=/))
        .max(ATTRIBUTES_MAX)
        .optional()
        .describe("Filters such as 'http.response.status_code=503' or 'resource.k8s.pod.name=scadbuddy-7c2mb'"),
      since,
      until,
      limit: z.number().int().min(1).max(TRACE_LIMIT_MAX).optional().describe(`At most this many traces (20 by default)`),
    }),
    risk: 'read',
    source: "ScadBuddy's traces, from the cluster's Tempo",
    routes: [],
    handler: async ({ service, name, status, min_duration_ms, attributes, since, until, limit }, { backend }) =>
      json(
        await read(
          'search traces',
          client(backend).GET('/api/v1/observability/traces', {
            params: { query: { service, name, status, min_duration_ms, attribute: attributes, since, until, limit } },
          }),
        ),
      ),
  }),
  defineTool({
    name: 'trace_get',
    label: 'Read a trace',
    description:
      "One of ScadBuddy's traces by its id (hex, from trace_search, log_search or a span's `trace_id`): every span " +
      'of a ScadBuddy service, by start, with its parent, service, name, kind, duration, status and status message, ' +
      'attributes and events (an exception is an event). `hidden_spans` counts the spans of other services, which are ' +
      'not answered, and `cut_spans` the latest spans past 500. Secrets in values are `[redacted]`. A 404 ' +
      '`trace_not_found` is no trace of ScadBuddy with this id (it may be older than the store keeps).',
    input: z.object({
      trace_id: z.string().regex(/^[0-9a-fA-F]{1,32}$/).describe('The trace id, up to 32 hex digits'),
    }),
    risk: 'read',
    source: "ScadBuddy's traces, from the cluster's Tempo",
    routes: [],
    handler: async ({ trace_id }, { backend }) =>
      json(
        await read(
          'read the trace',
          client(backend).GET('/api/v1/observability/traces/{trace_id}', { params: { path: { trace_id } } }),
        ),
      ),
  }),
  defineTool({
    name: 'log_search',
    label: 'Search logs',
    description:
      "Searches ScadBuddy's own logs (Loki), newest first: `service`, `level` (trace, debug, info, warn, error, " +
      'critical), `contains` (text the line holds, case-sensitive) and `trace_id` (the lines a traced request ' +
      'wrote, where the service logs through OpenTelemetry). Each line has its time, service, level, text, pod and, ' +
      'when known, `trace_id` and `span_id` for trace_get. `query` is the LogQL core ran, and `more` says there ' +
      'may be older lines. Only ScadBuddy services are searched; secrets and email addresses are redacted.',
    input: z.object({
      service,
      level: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'critical']).optional(),
      contains: z.string().min(1).max(TEXT_MAX).optional(),
      trace_id: z.string().regex(/^[0-9a-fA-F]{1,32}$/).optional(),
      since,
      until,
      limit: z.number().int().min(1).max(LOG_LIMIT_MAX).optional().describe('At most this many lines (100 by default)'),
    }),
    risk: 'read',
    source: "ScadBuddy's logs, from the cluster's Loki",
    routes: [],
    handler: async ({ service, level, contains, trace_id, since, until, limit }, { backend }) =>
      json(
        await read(
          'search logs',
          client(backend).GET('/api/v1/observability/logs', {
            params: { query: { service, level, contains, trace_id, since, until, limit } },
          }),
        ),
      ),
  }),
  defineTool({
    name: 'metric_list',
    label: 'List metrics',
    description:
      "Lists ScadBuddy's own metrics (the cluster's Prometheus API) that have series in the window: each name with " +
      'its type (counter, gauge, histogram), help and unit; `prefix` starts the name, `more` says there are more. ' +
      'With `name`, reads that one metric instead: its labels and the values seen of each (at most 20 a label, ' +
      '`more` past them), which metric_query filters and groups by. A histogram has `_bucket`, `_count` and ' +
      '`_sum` series. Only ScadBuddy services are read; secrets in label values are `[redacted]`.',
    input: z.object({
      name: metricName.optional(),
      prefix: z.string().regex(/^[A-Za-z_:][A-Za-z0-9_:]{0,199}$/).optional().describe("The start of the names, such as 'scadbuddy_'"),
      service,
      since,
      until,
      limit: z.number().int().min(1).max(METRIC_LIMIT_MAX).optional().describe('At most this many names (100 by default)'),
    }),
    risk: 'read',
    source: "ScadBuddy's metrics, from the cluster's Prometheus API",
    routes: [],
    handler: async ({ name, prefix, service, since, until, limit }, { backend }) => {
      if (name !== undefined) {
        return json(
          await read(
            'read the metric',
            client(backend).GET('/api/v1/observability/metrics/{name}', {
              params: { path: { name }, query: { service, since, until } },
            }),
          ),
        )
      }
      return json(
        await read(
          'list metrics',
          client(backend).GET('/api/v1/observability/metrics', { params: { query: { prefix, service, since, until, limit } } }),
        ),
      )
    },
  }),
  defineTool({
    name: 'metric_query',
    label: 'Query a metric',
    description:
      "Reads one of ScadBuddy's metrics by filters; core builds the PromQL and answers it as `query`. `labels` " +
      "filter series, each `key=value`, `key!=value`, `key=~regex` or `key!~regex` (judged on each value with " +
      'its secrets redacted, as metric_list shows them, but whole). `fn` applies over `range` (5m by default, at most 1h): `rate` or `increase` for a ' +
      'counter, `avg_over_time`, `max_over_time`, `min_over_time` or `delta` for a gauge, and `quantile` (with ' +
      "`quantile` 0 to 1) for a histogram's `_bucket` metric, such as p95 latency. `agg` (sum, avg, max, min, count) " +
      'joins the series, grouped `by` labels. By default it answers each series over the window, points at most ' +
      '120 a series (`step_seconds`; a value that is not finite is null); `instant` answers the value at `until` ' +
      'only. Each series has `last`, `min`, `max` and `avg`; the largest come first, and `cut_series` counts those ' +
      'past `limit`. Only ScadBuddy services are read; secrets in label values are `[redacted]`.',
    input: z.object({
      name: metricName,
      service,
      labels: z
        .array(z.string().max(TEXT_MAX + 103).regex(/^[A-Za-z_][A-Za-z0-9_]{0,99}(=~|!~|!=|=)/))
        .max(MATCHERS_MAX)
        .optional()
        .describe("Filters such as 'http_response_status_code=~5..' or 'http_route=/api/v1/prints'"),
      fn: z.enum(['rate', 'increase', 'delta', 'avg_over_time', 'max_over_time', 'min_over_time', 'quantile']).optional(),
      quantile: z.number().min(0).max(1).optional(),
      range: z.string().max(10).optional().describe("The window of fn, such as '5m' (1s to 1h)"),
      agg: z.enum(['sum', 'avg', 'max', 'min', 'count']).optional(),
      by: z.array(label).max(BY_MAX).optional().describe('Labels agg groups by (a quantile groups by them too)'),
      instant: z.boolean().optional(),
      step: z.string().max(10).optional().describe("The time between points, such as '1m'; core makes it longer when the window needs more than 120"),
      since,
      until,
      limit: z.number().int().min(1).max(SERIES_LIMIT_MAX).optional().describe('At most this many series (20 by default)'),
    }),
    risk: 'read',
    source: "ScadBuddy's metrics, from the cluster's Prometheus API",
    routes: [],
    handler: async ({ name, labels, ...query }, { backend }) =>
      json(
        await read(
          'query the metric',
          client(backend).GET('/api/v1/observability/metrics/{name}/query', {
            params: { path: { name }, query: { ...query, label: labels } },
          }),
        ),
      ),
  }),
]
