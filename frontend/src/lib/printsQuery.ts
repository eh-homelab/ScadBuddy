import { resolveTime } from './timeRange'

/**
 * #310 — the print history's filters and view, kept in the URL
 * (`?slug=&status=&printer=&from=&to=&q=&file=&view=cards|list&group=file|family`, plan §2.7) so
 * back/forward and deep links work, as the catalogue's are (#276). On a template's Prints
 * tab the template comes from the route, and `slug` in the URL is ignored. `file` is one
 * Bambuddy library file's prints (#1755); a template leaves it out, since a print is of
 * one or the other.
 */
export type PrintsView = 'cards' | 'list'

/** #9561 — how Happened is stacked: not at all, by the same file, or by the template's family. */
export type PrintsGroupBy = 'none' | 'file' | 'family'

export type PrintsQuery = {
  slug: string
  status: string
  /** A Bambuddy printer id, as text; '' is every printer. */
  printer: string
  /** The time range picker's times (#9487: `now-7d`, a day `YYYY-MM-DD` as older links
   * have it, or a time); '' is open. The API takes the local days they fall on, inclusive. */
  from: string
  to: string
  q: string
  /** A Bambuddy library file id, as text; '' is every print. */
  file: string
  view: PrintsView
  /** The URL's `group`; none is left out of it. */
  group: PrintsGroupBy
}

export const DEFAULT_PRINTS_QUERY: PrintsQuery = {
  slug: '',
  status: '',
  printer: '',
  from: '',
  to: '',
  q: '',
  file: '',
  view: 'cards',
  group: 'none',
}

/** At most 15 digits: every such id is a safe integer, so `Number()` keeps it exact.
 * A printer's id and a library file's id are read this way. */
export const PRINTS_ID = /^[1-9]\d{0,14}$/

/** A side of the range that resolves, else open. */
function time(value: string | null, edge: 'from' | 'to'): string {
  return value !== null && resolveTime(value, new Date(), edge) ? value : ''
}

const pad = (n: number) => String(n).padStart(2, '0')

/** The local day `value` resolves to, as the API's `YYYY-MM-DD`; '' when it does not resolve. */
function localDay(value: string, edge: 'from' | 'to', now: Date): string {
  const at = resolveTime(value, now, edge)
  return at ? `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}` : ''
}

export function parsePrintsQuery(params: URLSearchParams): PrintsQuery {
  const printer = params.get('printer') ?? ''
  const file = params.get('file') ?? ''
  const view = params.get('view')
  const group = params.get('group')
  return {
    slug: params.get('slug') ?? '',
    status: params.get('status') ?? '',
    printer: PRINTS_ID.test(printer) ? printer : '',
    from: time(params.get('from'), 'from'),
    to: time(params.get('to'), 'to'),
    q: params.get('q') ?? '',
    file: PRINTS_ID.test(file) ? file : '',
    view: view === 'list' || view === 'cards' ? view : DEFAULT_PRINTS_QUERY.view,
    group: group === 'file' || group === 'family' ? group : 'none',
  }
}

/** The query as URL parameters, leaving out every default. */
export function toPrintsParams(query: PrintsQuery): URLSearchParams {
  const params = new URLSearchParams()
  if (query.slug) params.set('slug', query.slug)
  if (query.status) params.set('status', query.status)
  if (query.printer) params.set('printer', query.printer)
  if (query.from) params.set('from', query.from)
  if (query.to) params.set('to', query.to)
  if (query.q.trim()) params.set('q', query.q)
  if (query.file) params.set('file', query.file)
  if (query.view !== DEFAULT_PRINTS_QUERY.view) params.set('view', query.view)
  if (query.group !== 'none') params.set('group', query.group)
  return params
}

/** `query` with no filter, keeping its view and its group. */
export function clearPrintFilters(query: PrintsQuery): PrintsQuery {
  return { ...DEFAULT_PRINTS_QUERY, view: query.view, group: query.group }
}

export function isFiltered(query: PrintsQuery): boolean {
  return toPrintsParams({ ...query, view: DEFAULT_PRINTS_QUERY.view, group: 'none' }).size > 0
}

/** The filters of `GET /api/v1/prints`; `fixedSlug` is a template's Prints tab. */
export interface PrintFilters {
  slug?: string
  status?: string
  printer_id?: number
  /** A registry printer's id: core's list only (`prints-list`). */
  printer?: string
  from?: string
  to?: string
  q?: string
  library_file_id?: number
}

export function apiFilters(query: PrintsQuery, fixedSlug?: string, now: Date = new Date()): PrintFilters {
  const filters: PrintFilters = {}
  const slug = fixedSlug ?? query.slug
  if (slug) filters.slug = slug
  if (query.status) filters.status = query.status
  if (query.printer) filters.printer_id = Number(query.printer)
  const from = query.from && localDay(query.from, 'from', now)
  const to = query.to && localDay(query.to, 'to', now)
  if (from) filters.from = from
  if (to) filters.to = to
  if (query.q.trim()) filters.q = query.q.trim()
  if (query.file && !slug) filters.library_file_id = Number(query.file)
  return filters
}

/**
 * The view this browser last chose, used when the URL names none. Storage that throws
 * (private mode, blocked site data, Bambuddy's sandboxed iframe) keeps the choice in
 * memory for this page only, as the catalogue's view does (#278).
 */
export const PRINTS_VIEW_KEY = 'scadbuddy.prints.view'

let fallback: PrintsView | null = null

export function readStoredPrintsView(): PrintsView | null {
  if (fallback) return fallback
  try {
    const value = window.localStorage.getItem(PRINTS_VIEW_KEY)
    return value === 'cards' || value === 'list' ? value : null
  } catch {
    return null
  }
}

export function storePrintsView(view: PrintsView): void {
  try {
    window.localStorage.setItem(PRINTS_VIEW_KEY, view)
    fallback = null
  } catch {
    fallback = view
  }
}

/** For tests: forget the in-memory choice. */
export function resetStoredPrintsView(): void {
  fallback = null
}

/** #9561 — the group this browser last chose, kept as the view is. */
export const PRINTS_GROUP_KEY = 'scadbuddy.prints.group'

let groupFallback: PrintsGroupBy | null = null

export function readStoredPrintsGroup(): PrintsGroupBy | null {
  if (groupFallback) return groupFallback
  try {
    const value = window.localStorage.getItem(PRINTS_GROUP_KEY)
    return value === 'none' || value === 'file' || value === 'family' ? value : null
  } catch {
    return null
  }
}

export function storePrintsGroup(group: PrintsGroupBy): void {
  try {
    window.localStorage.setItem(PRINTS_GROUP_KEY, group)
    groupFallback = null
  } catch {
    groupFallback = group
  }
}

/** For tests: forget the in-memory choice. */
export function resetStoredPrintsGroup(): void {
  groupFallback = null
}
