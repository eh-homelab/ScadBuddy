import { HttpResponse, http } from 'msw'
import type { Activity, ActivityFacets } from '../../api/types'
import { CURSOR_HEADER } from '../../lib/readCursor'
import { printedRun, renderedJob } from '../fixtures'

/**
 * The activity list, its facets and one row (backend/scadbuddy/api/activity.py), over an
 * in-memory list. Like the backend, an unknown query parameter is 400 and the list is
 * newest first.
 */

const LIST_PARAMS = new Set([
  'kind', 'status', 'principal', 'session', 'via_tool', 'subject', 'since', 'until',
  'parent', 'q', 'cursor', 'limit', 'advanced',
])
const ADVANCED_FIELDS = ['workflow_id', 'run_id', 'traceparent', 'source'] as const
const ADVANCED_DETAIL = new Set(['request', 'result', 'error'])

/**
 * backend/scadbuddy/activity/index.py's ``subject_key`` (and its SQL twin ``_SUBJECT_KEY``):
 * one subject's key under either spelling. Change it with those two.
 */
function subjectKey(subject: string): string {
  const library = /^library-(\d+)$/.exec(subject)
  if (library) return `library:${library[1]}`
  return /^[0-9a-f]{32}$/.test(subject) ? `output:${subject}` : subject
}

function row(id: string, fields: Partial<Activity> & Pick<Activity, 'kind' | 'status' | 'title'>): Activity {
  return {
    id,
    principal: 'browser',
    session: null,
    via_tool: null,
    subject: '',
    parent_id: null,
    detail: {},
    created_at: '2026-10-09T10:00:00Z',
    updated_at: '2026-10-09T10:00:00Z',
    finished_at: null,
    ...fields,
  }
}

function defaultRows(): Activity[] {
  return [
    row('render:r1', {
      kind: 'render',
      status: 'running',
      title: 'Render box',
      subject: 'box',
      facets: { slug: 'box' },
      created_at: '2026-10-09T10:02:00Z',
      updated_at: '2026-10-09T10:02:00Z',
    }),
    row('operation:o1', {
      kind: 'operation.model_import',
      status: 'failed',
      title: 'Import a model',
      principal: 'token:t1',
      via_tool: 'import_model',
      detail: { error: 'boom', summary: 'could not fetch' },
      workflow_id: 'op-model_import-1',
      run_id: 'run-1',
      created_at: '2026-10-09T10:01:00Z',
      updated_at: '2026-10-09T10:01:30Z',
      finished_at: '2026-10-09T10:01:30Z',
    }),
    row('agent:a1', {
      kind: 'agent.plugin_package_install',
      status: 'succeeded',
      title: 'Install a plugin package',
      created_at: '2026-10-09T10:00:00Z',
      updated_at: '2026-10-09T10:00:20Z',
      finished_at: '2026-10-09T10:00:20Z',
    }),
    // Operations on an output, a library file and a print archive, a week older than the
    // rest like the print rows, so the page tests' counts hold.
    row('operation:send-1', {
      kind: 'operation.send',
      status: 'succeeded',
      title: 'Send an output to Bambuddy',
      principal: 'token:t1',
      subject: 'a'.repeat(32),
      created_at: '2026-10-02T07:00:00Z',
      updated_at: '2026-10-02T07:00:05Z',
      finished_at: '2026-10-02T07:00:05Z',
    }),
    row('operation:library_print-1', {
      kind: 'operation.library_print',
      status: 'succeeded',
      title: 'Print a library file',
      principal: 'token:t1',
      subject: 'library:140',
      created_at: '2026-10-02T06:00:00Z',
      updated_at: '2026-10-02T06:00:05Z',
      finished_at: '2026-10-02T06:00:05Z',
    }),
    row('operation:reprint-1', {
      kind: 'operation.reprint',
      status: 'succeeded',
      title: 'Reprint an archive',
      principal: 'token:t1',
      subject: 'archive:35',
      created_at: '2026-10-02T05:00:00Z',
      updated_at: '2026-10-02T05:00:05Z',
      finished_at: '2026-10-02T05:00:05Z',
    }),
    // A finished render with its job in the job mocks, so its detail shows the preview.
    row(`render:${renderedJob.id}`, {
      kind: 'render',
      status: 'succeeded',
      title: `Render ${renderedJob.slug}`,
      subject: renderedJob.slug,
      source: 'render_jobs',
      source_id: renderedJob.id,
      facets: { slug: renderedJob.slug, model_version: renderedJob.model_version },
      workflow_id: renderedJob.workflow_id,
      created_at: renderedJob.created_at,
      updated_at: renderedJob.finished_at ?? renderedJob.created_at,
      finished_at: renderedJob.finished_at ?? null,
    }),
    // A print of output `a…a` with its run in the print mocks, so its detail shows the
    // sliced plate, the settings and how it was made. It and the import below are a week
    // older than the rest, outside the page tests' default range (`ActivityPage.test.tsx`
    // `NOW`), so those tests' counts hold.
    row(`print_run:${printedRun.id}`, {
      kind: 'print_run',
      status: 'succeeded',
      title: 'Print name-keychain',
      subject: printedRun.subject,
      source: 'print_runs',
      source_id: printedRun.id,
      facets: { subject: printedRun.subject, may_have_queued: false, printer: printedRun.printer },
      created_at: printedRun.created_at,
      updated_at: printedRun.finished_at ?? printedRun.created_at,
      finished_at: printedRun.finished_at ?? null,
    }),
    // Archive 35 (a print of `a…a` in the print mocks), which the watcher linked to its model.
    row('print_auto_import:35', {
      kind: 'print_auto_import',
      status: 'succeeded',
      title: 'Imported print Reagan onto name-keychain',
      principal: null,
      subject: 'model:name-keychain',
      source: 'print_auto_imports',
      source_id: '35',
      facets: { state: 'linked', source: 'archive', matched_by: 'job_name' },
      detail: { archive_id: 35, bambuddy_printer_id: 1, filename: 'name-keychain-reagan.3mf', reason: null, suggested: [] },
      created_at: '2026-10-02T08:00:00Z',
      updated_at: '2026-10-02T08:00:00Z',
      finished_at: '2026-10-02T08:00:00Z',
    }),
  ]
}

function defaultFacets(): ActivityFacets {
  return {
    kinds: [
      { key: 'render', label: 'Render', facets: [{ name: 'slug', type: 'keyword', label: 'Template', filterable: true }] },
      { key: 'operation.model_import', label: 'Import a model', facets: [] },
      {
        key: 'print_run',
        label: 'Print',
        facets: [
          { name: 'subject', type: 'keyword', label: 'Subject', filterable: true },
          // The backend fills a printer facet's options from the printer registry.
          { name: 'printer', type: 'keyword', label: 'Printer', filterable: true, options: [{ value: printedRun.printer!, label: 'H2C' }] },
        ],
      },
      { key: 'agent.plugin_package_install', label: 'Install a plugin package', facets: [] },
      // A kind the client has no code for.
      { key: 'operation.font_install', label: 'Install a font', facets: [] },
    ],
    statuses: ['queued', 'running', 'succeeded', 'failed', 'cancelled'],
    principals: [
      { value: 'browser', count: 2 },
      { value: 'token:t1', count: 1 },
    ],
    tools: [{ value: 'import_model', count: 1 }],
    subjects: [{ value: 'box', count: 1, label: 'Box' }],
    subject_name_chars: 40,
  }
}

let rows = defaultRows()
let facets = defaultFacets()
/** #1039 — the event the list's answers say the server had heard; none by default. */
let listCursor: string | undefined

export function seedActivity(next: Activity[]): void {
  rows = next
}

export function setActivityFacets(next: ActivityFacets): void {
  facets = next
}

export function setActivityListCursor(next: string | undefined): void {
  listCursor = next
}

export function reset(): void {
  rows = defaultRows()
  facets = defaultFacets()
  listCursor = undefined
}

const PROBLEM = 'https://scadbuddy.dev/problems/'
const TITLES: Record<number, string> = { 400: 'Bad Request', 404: 'Not Found', 422: 'Unprocessable Content' }

/** An RFC 9457 problem, as the backend answers every error. */
function problem(request: Request, status: number, detail: string, type = 'about:blank') {
  return HttpResponse.json(
    { type, title: TITLES[status] ?? 'Error', status, detail, instance: new URL(request.url).pathname },
    { status, headers: { 'Content-Type': 'application/problem+json' } },
  )
}

const unknownParameter = (request: Request, name: string) =>
  problem(request, 400, `unknown query parameter '${name}'`, `${PROBLEM}unknown-parameter`)

function encodeCursor(item: Activity): string {
  return btoa(`${item.created_at ?? ''}|${item.id}`).replaceAll('+', '-').replaceAll('/', '_')
}

/** The (created_at, id) a cursor names, or null for anything `encodeCursor` did not write. */
function decodeCursor(cursor: string): [string, string] | null {
  try {
    const raw = atob(cursor.replaceAll('-', '+').replaceAll('_', '/'))
    const [created, sep, id] = [raw.slice(0, raw.indexOf('|')), raw.includes('|'), raw.slice(raw.indexOf('|') + 1)]
    return sep && id && Number.isFinite(Date.parse(created)) && /(Z|[+-]\d\d:\d\d)$/.test(created) ? [created, id] : null
  } catch {
    return null
  }
}

const STATUSES = new Set(['queued', 'running', 'succeeded', 'failed', 'cancelled'])
const validTime = (value: string) => Number.isFinite(Date.parse(value))

function shape(item: Activity, advanced: boolean): Activity {
  if (advanced) return item
  const out: Record<string, unknown> = { ...item }
  for (const key of ADVANCED_FIELDS) delete out[key]
  out.detail = Object.fromEntries(Object.entries(item.detail).filter(([k]) => !ADVANCED_DETAIL.has(k)))
  return out as unknown as Activity
}

export const handlers = [
  http.get('/api/v1/activity/facets', ({ request }) => {
    const url = new URL(request.url)
    for (const name of url.searchParams.keys()) if (name !== 'since' && name !== 'until') return unknownParameter(request, name)
    return HttpResponse.json(facets)
  }),
  http.get('/api/v1/activity/:id', ({ request, params }) => {
    const url = new URL(request.url)
    for (const name of url.searchParams.keys()) if (name !== 'advanced') return unknownParameter(request, name)
    const advanced = ['1', 'true'].includes(url.searchParams.get('advanced') ?? '')
    const found = rows.find((r) => r.id === params.id)
    if (!found) return problem(request, 404, `no activity '${String(params.id)}'`)
    return HttpResponse.json({
      row: shape(found, advanced),
      children: rows.filter((r) => r.parent_id === found.id).map((r) => shape(r, advanced)),
      links: [],
      detail: shape(found, advanced).detail,
    })
  }),
  http.get('/api/v1/activity', ({ request }) => {
    const sp = new URL(request.url).searchParams
    const kinds = sp.getAll('kind')
    const facetFilters: [string, string][] = []
    for (const [name, value] of sp) {
      if (LIST_PARAMS.has(name)) continue
      if (!name.startsWith('facet.')) return unknownParameter(request, name)
      const facet = name.slice('facet.'.length)
      const declared = facets.kinds
        .filter((k) => kinds.includes(k.key))
        .flatMap((k) => k.facets)
        .some((f) => f.name === facet && f.filterable)
      if (!declared) {
        return problem(
          request,
          400,
          `no selected kind declares a filterable facet '${facet}'`,
          `${PROBLEM}unknown-parameter`,
        )
      }
      facetFilters.push([facet, value])
    }
    const statuses = sp.getAll('status')
    if (statuses.some((s) => !STATUSES.has(s))) return problem(request, 422, 'status is not a status')
    const limitText = sp.get('limit') ?? '50'
    const limit = Number(limitText)
    if (!/^\d+$/.test(limitText) || limit < 1 || limit > 200) {
      return problem(request, 422, 'limit must be an integer from 1 to 200')
    }
    for (const name of ['since', 'until']) {
      const value = sp.get(name)
      if (value !== null && !validTime(value)) return problem(request, 422, `${name} is not a datetime`)
    }
    // #5596 — `subject` repeated: each subject's newest `limit` rows, at most 200 subjects.
    const subjects = sp.getAll('subject')
    if (subjects.length > 200) return problem(request, 422, 'at most 200 subjects', `${PROBLEM}bad-parameter-value`)
    const cursorText = sp.get('cursor')
    if (subjects.length > 1 && cursorText !== null) {
      return problem(request, 400, 'a cursor pages one subject: send it with that subject alone', `${PROBLEM}bad-cursor`)
    }
    const cursor = cursorText === null ? null : decodeCursor(cursorText)
    if (cursorText !== null && cursor === null) {
      return problem(request, 400, 'cursor is not a next_cursor', `${PROBLEM}bad-cursor`)
    }
    const q = (sp.get('q') ?? '').toLowerCase()
    const since = sp.get('since')
    const until = sp.get('until')
    const at = (r: Activity) => Date.parse(r.created_at ?? '')
    const filtered = rows
      .filter((r) => kinds.length === 0 || kinds.includes(r.kind))
      .filter((r) => statuses.length === 0 || statuses.includes(r.status))
      .filter((r) => !sp.has('principal') || r.principal === sp.get('principal'))
      .filter((r) => !sp.has('session') || r.session === sp.get('session'))
      .filter((r) => !sp.has('via_tool') || r.via_tool === sp.get('via_tool'))
      .filter((r) => subjects.length === 0 || subjects.some((s) => subjectKey(s) === subjectKey(r.subject)))
      .filter((r) => !sp.has('parent') || r.parent_id === sp.get('parent'))
      .filter((r) => !since || at(r) >= Date.parse(since))
      .filter((r) => !until || at(r) <= Date.parse(until))
      // #6949 K1: or the row's exact source id, as the backend's `q` matches it.
      .filter((r) => !q || `${r.title} ${r.subject}`.toLowerCase().includes(q) || r.source_id === sp.get('q')?.trim())
      .filter((r) => facetFilters.every(([name, value]) => String(r.facets?.[name]) === value))
      .sort((a, b) => at(b) - at(a) || b.id.localeCompare(a.id))
    // Keyset: everything after the cursor's (created_at, id), newest first.
    const after = cursor
      ? filtered.filter((r) => at(r) < Date.parse(cursor[0]) || (at(r) === Date.parse(cursor[0]) && r.id < cursor[1]))
      : filtered
    const advanced = ['1', 'true'].includes(sp.get('advanced') ?? '')
    if (subjects.length > 1) {
      // By key, the first spelling sent names it back (`index.py` `list_per_subject`).
      const given = new Map<string, string>()
      for (const s of subjects) if (!given.has(subjectKey(s))) given.set(subjectKey(s), s)
      const kept: Activity[] = []
      const subjectCursors: Record<string, string> = {}
      for (const [key, sent] of given) {
        const mine = filtered.filter((r) => subjectKey(r.subject) === key)
        kept.push(...mine.slice(0, limit))
        if (mine.length > limit) subjectCursors[sent] = encodeCursor(mine[limit - 1]!)
      }
      kept.sort((a, b) => at(b) - at(a) || b.id.localeCompare(a.id))
      return HttpResponse.json({ items: kept.map((r) => shape(r, advanced)), next_cursor: null, subject_cursors: subjectCursors })
    }
    const page = after.slice(0, limit)
    return HttpResponse.json(
      {
        items: page.map((r) => shape(r, advanced)),
        next_cursor: after.length > limit ? encodeCursor(page[page.length - 1]!) : null,
      },
      listCursor === undefined ? undefined : { headers: { [CURSOR_HEADER]: listCursor } },
    )
  }),
]
