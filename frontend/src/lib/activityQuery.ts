import { DEFAULT_RANGE, resolveRange } from './timeRange'

/**
 * The Activity page's filters, kept in the URL
 * (`?kind=&status=&principal=&tool=&subject=&from=&to=&q=&facet.<name>=`) so back/forward and
 * deep links work, as the print history's are (`printsQuery.ts`). `tool` is the API's
 * `via_tool`, and a `facet.<name>` key is a filterable facet of the selected kind.
 */
export type ActivityQuery = {
  kind: string
  status: string
  principal: string
  tool: string
  subject: string
  from: string
  to: string
  q: string
  facets: Record<string, string>
}

export const DEFAULT_ACTIVITY_QUERY: ActivityQuery = {
  kind: '',
  status: '',
  principal: '',
  tool: '',
  subject: '',
  from: DEFAULT_RANGE.from,
  to: DEFAULT_RANGE.to,
  q: '',
  facets: {},
}

const FIXED = ['kind', 'status', 'principal', 'tool', 'subject', 'q'] as const
/** The retired `since` URL values and the range each meant. */
const LEGACY_SINCE: Record<string, string> = { '24h': 'now-24h', '7d': 'now-7d', '30d': 'now-30d' }
const FACET_PREFIX = 'facet.'

export function parseActivityQuery(params: URLSearchParams): ActivityQuery {
  const facets: Record<string, string> = {}
  for (const [key, value] of params) {
    if (key.startsWith(FACET_PREFIX) && key.length > FACET_PREFIX.length && value !== '') {
      facets[key.slice(FACET_PREFIX.length)] = value
    }
  }
  const range = {
    from: params.get('from') ?? LEGACY_SINCE[params.get('since') ?? ''] ?? DEFAULT_RANGE.from,
    to: params.get('to') ?? DEFAULT_RANGE.to,
  }
  // A range that does not resolve (a bad time, or `from` not before `to`) reads as the default.
  const { from, to } = resolveRange(range, new Date()) ? range : DEFAULT_RANGE
  return {
    kind: params.get('kind') ?? '',
    status: params.get('status') ?? '',
    principal: params.get('principal') ?? '',
    tool: params.get('tool') ?? '',
    subject: params.get('subject') ?? '',
    from,
    to,
    q: params.get('q') ?? '',
    facets,
  }
}

/** The query as URL parameters, leaving out every default. */
export function toActivityParams(query: ActivityQuery): URLSearchParams {
  const params = new URLSearchParams()
  for (const key of FIXED) {
    const value = key === 'q' ? query.q.trim() : query[key]
    if (value) params.set(key, value)
  }
  if (query.from !== DEFAULT_RANGE.from) params.set('from', query.from)
  if (query.to !== DEFAULT_RANGE.to) params.set('to', query.to)
  for (const [name, value] of Object.entries(query.facets)) {
    if (value !== '') params.set(`${FACET_PREFIX}${name}`, value)
  }
  return params
}

export function isActivityFiltered(query: ActivityQuery): boolean {
  return toActivityParams(query).size > 0
}

/** `kind` and `status` hold several values comma-joined (neither a kind key nor a status
 * holds a comma); the API takes them as repeated keys. */
export function splitList(value: string): string[] {
  return value.split(',').filter((one) => one !== '')
}

export function joinList(values: string[]): string {
  return values.join(',')
}

/** The range as `since` and `until`: none when it does not resolve, and no `until` when
 * `to` is `now` (an open end, so a clock that runs behind drops no new row). */
export function rangeParams(
  range: { from: string; to: string },
  now: Date = new Date(),
): { since?: string; until?: string } {
  const resolved = resolveRange(range, now)
  if (!resolved) return {}
  return range.to.trim() === 'now' ? { since: resolved.since } : resolved
}

/** The query as `GET /api/v1/activity` parameters (`tool` is `via_tool`; the range is
 * `since` and `until` by `rangeParams`); the client splits `kind` and
 * `status` with `splitList`. */
export function apiParams(query: ActivityQuery, now: Date = new Date()): Record<string, string> {
  const out: Record<string, string> = {}
  if (query.kind) out.kind = query.kind
  if (query.status) out.status = query.status
  if (query.principal) out.principal = query.principal
  if (query.tool) out.via_tool = query.tool
  if (query.subject) out.subject = query.subject
  Object.assign(out, rangeParams(query, now))
  if (query.q.trim()) out.q = query.q.trim()
  for (const [name, value] of Object.entries(query.facets)) {
    if (value !== '') out[`${FACET_PREFIX}${name}`] = value
  }
  return out
}
