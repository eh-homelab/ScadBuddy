import { HttpResponse, http } from 'msw'
import type {
  PrintGroup,
  PrintGroupBy,
  PrintGroupCopy,
  PrintGroupCopyPage,
  PrintGroupCopyStatus,
  PrintGroupPrinter,
  SlotSpools,
} from '../../api/printGroups'
import type { PrintDetail } from '../../api/types'
import { models, outputs, printArchives, prints } from '../fixtures'
import { printMatches, problem } from '../handlers'
import { spoolId } from './filament/seed'
import { currentPrintQueue } from './printQueue'

/**
 * #9561 — stacks, as Go's `internal/printgroups` answers them, over the mock prints and
 * the pending queue items a ScadBuddy run queued (a queued copy with no archive yet). The
 * mocks model no `upstream` chain: a template's family is its own slug.
 */

/** Whether core serves area `print-groups`; off, both routes are 404 with no body. */
let served = true

export function setPrintGroupsServed(value: boolean): void {
  served = value
}

export function reset(): void {
  served = true
}

const DEFAULT_LIMIT = 12
const MAX_LIMIT = 50
const KEY = /^(file:output:[^:]+|file:library:[1-9]\d*|print:[1-9]\d*|family:library:[1-9]\d*|family:[^:]+)$/

/** The Bambuddy status as a copy's status; a deleted archive's outcome is unknown. */
function copyStatus(status: string): PrintGroupCopyStatus {
  if (status === 'completed' || status === 'failed') return status
  if (status === 'cancelled' || status === 'aborted') return 'cancelled'
  if (status === 'printing' || status === 'running' || status === 'paused') return 'printing'
  return 'unknown'
}

function thumbnail(outputId: string | null) {
  if (outputId === null) return null
  const url = `/api/v1/outputs/${outputId}/thumbnail`
  return { kind: 'thumbnail', url, full_url: url }
}

function fromPrint(print: PrintDetail): PrintGroupCopy {
  return {
    id: `archive:${print.archive_id}`,
    archive_id: print.archive_id,
    run_id: null,
    subject: print.output_id ? `output:${print.output_id}` : `library:${print.library_file_id}`,
    output_id: print.output_id,
    slug: print.slug,
    library_file_id: print.library_file_id,
    output_name: print.output_name,
    status: copyStatus(print.status),
    printer: null,
    printer_id: print.printer_id,
    printer_name: print.printer_name,
    started_at: print.started_at ?? printArchives[print.archive_id]?.first_seen ?? null,
    ended_at: print.completed_at,
    seconds: print.actual_time_seconds,
    filament_grams: print.filament_used_grams,
    cover: thumbnail(print.output_id),
  }
}

/** The pending queue items a ScadBuddy run queued, of an output the mocks know or a library file. */
function queuedCopies(): PrintGroupCopy[] {
  return currentPrintQueue().flatMap((item) => {
    const sb = item.scadbuddy
    if (item.status !== 'pending' || !sb) return []
    const output = outputs.find((o) => o.id === sb.output_id)
    if (!output && sb.library_file_id == null) return []
    return [
      {
        id: `send:${item.id}`,
        archive_id: null,
        run_id: sb.run_id ?? null,
        subject: sb.subject,
        output_id: output?.id ?? null,
        slug: output?.slug ?? null,
        library_file_id: sb.library_file_id ?? null,
        output_name: output?.name ?? item.library_file_name ?? null,
        status: 'queued',
        printer: null,
        printer_id: item.printer_id ?? null,
        printer_name: item.printer_name ?? null,
        started_at: item.created_at ?? null,
        ended_at: null,
        seconds: null,
        filament_grams: null,
        cover: thumbnail(output?.id ?? null),
      } satisfies PrintGroupCopy,
    ]
  })
}

function keyOf(copy: PrintGroupCopy, by: PrintGroupBy): string {
  if (by === 'family') {
    if (copy.slug) return `family:${copy.slug}`
    if (copy.library_file_id !== null) return `family:library:${copy.library_file_id}`
  } else {
    if (copy.output_id) return `file:output:${copy.output_id}`
    if (copy.library_file_id !== null) return `file:library:${copy.library_file_id}`
  }
  return `print:${copy.archive_id}`
}

/** The filters that hide queued copies, as a filtered flat list shows no queued row. */
const NARROWING = ['status', 'printer_id', 'printer', 'from', 'to', 'q']

/** Every copy matching the query, newest first. */
function copies(query: URLSearchParams): PrintGroupCopy[] {
  const archived = prints.filter((print) => printMatches(print, query)).map(fromPrint)
  const queued = NARROWING.some((key) => query.has(key))
    ? []
    : queuedCopies().filter(
        (copy) =>
          (!query.has('slug') || copy.slug === query.get('slug')) &&
          (!query.has('library_file_id') || copy.library_file_id === Number(query.get('library_file_id'))),
      )
  return [...queued, ...archived].sort((a, b) => (b.started_at ?? '').localeCompare(a.started_at ?? ''))
}

function group(key: string, by: PrintGroupBy, members: PrintGroupCopy[]): PrintGroup {
  const newest = members[0]!
  const count = (status: PrintGroupCopyStatus) => members.filter((copy) => copy.status === status).length
  const [done, failed, cancelled] = [count('completed'), count('failed'), count('cancelled')]
  const timed = members.filter((copy) => copy.status === 'completed' && copy.seconds !== null)
  const weighed = members.filter((copy) => copy.filament_grams !== null)
  const printers = new Map<string, PrintGroupPrinter>()
  for (const copy of members) {
    if (copy.printer === null && copy.printer_id === null) continue
    const id = copy.printer ?? String(copy.printer_id)
    const row = printers.get(id) ?? {
      printer: copy.printer,
      printer_id: copy.printer_id,
      printer_name: copy.printer_name,
      done: 0,
      failed: 0,
      printing: false,
    }
    if (copy.status === 'completed') row.done++
    if (copy.status === 'failed') row.failed++
    if (copy.status === 'printing') row.printing = true
    printers.set(id, row)
  }
  const family = by === 'family' && newest.slug !== null
  return {
    key,
    level: by,
    name: family
      ? (models.find((m) => m.slug === newest.slug)?.name ?? newest.slug!)
      : (newest.output_name ?? `Print ${newest.archive_id}`),
    slug: newest.slug,
    output_id: by === 'file' ? newest.output_id : null,
    library_file_id: newest.library_file_id,
    cover: newest.cover,
    newest_archive_id: members.find((copy) => copy.archive_id !== null)?.archive_id ?? null,
    newest_at: newest.started_at ?? '',
    counts: {
      total: members.length,
      done,
      failed,
      cancelled,
      printing: count('printing'),
      queued: count('queued'),
      unknown: count('unknown'),
      success_percent: done + failed + cancelled > 0 ? (done / (done + failed + cancelled)) * 100 : null,
      average_seconds:
        timed.length > 0 ? Math.round(timed.reduce((sum, copy) => sum + copy.seconds!, 0) / timed.length) : null,
      filament_grams: weighed.length > 0 ? weighed.reduce((sum, copy) => sum + copy.filament_grams!, 0) : null,
    },
    printers: [...printers.values()],
    counted_all: true,
  }
}

/** The shared checks of both routes, or the problem to answer. */
function refusal(query: URLSearchParams): Response | null {
  if (!served) return new HttpResponse(null, { status: 404 })
  const limit = Number(query.get('limit') ?? DEFAULT_LIMIT)
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
    return problem(422, 'Unprocessable Content', 'limit must be between 1 and 50')
  }
  if (query.has('slug') && query.has('library_file_id')) {
    return problem(422, 'Unprocessable Content', "a print is of a template's output or of a library file: filter by one")
  }
  return null
}

/** A page of `items` after the opaque `cursor` (the index past the last item sent). */
function paged<T>(items: T[], query: URLSearchParams): { items: T[]; next_cursor: string | null } | Response {
  const limit = Number(query.get('limit') ?? DEFAULT_LIMIT)
  const cursor = query.get('cursor')
  let start = 0
  if (cursor !== null) {
    const decoded = /^c[1-9]\d*$/.test(cursor) ? Number(cursor.slice(1)) : NaN
    if (Number.isNaN(decoded)) return problem(422, 'Unprocessable Content', 'cursor is not one this route gave')
    start = decoded
  }
  const end = start + limit
  return { items: items.slice(start, end), next_cursor: end < items.length ? `c${end}` : null }
}

/** #9876 — the spools a library file's prints used, by slot; file 89's slot 1 only. */
const SLOT_SPOOLS: Record<string, SlotSpools[]> = {
  'file:library:89': [
    {
      slot_id: 1,
      total: 1,
      spools: [
        {
          sb_spool_id: spoolId(4),
          sb_number: 4,
          material: 'PLA',
          colour_name: 'Black',
          rgba: '#000000FF',
          archived: false,
          prints: 2,
          used_g: 24.5,
          last_used_at: '2026-11-14T21:30:00Z',
        },
      ],
    },
  ],
}

export const handlers = [
  http.get('/api/v1/print-groups/:key/slot-spools', ({ params }) => {
    if (!served) return new HttpResponse(null, { status: 404 })
    const key = String(params['key'])
    if (!/^file:(output:[^:]+|library:[1-9]\d*)$/.test(key)) {
      return problem(422, 'Unprocessable Content', "not a file's key: file:output:<id> or file:library:<n>")
    }
    return HttpResponse.json({ slots: SLOT_SPOOLS[key] ?? [] })
  }),

  http.get('/api/v1/print-groups', ({ request }) => {
    const query = new URL(request.url).searchParams
    const refused = refusal(query)
    if (refused) return refused
    const by = query.get('by')
    if (by !== 'file' && by !== 'family') return problem(422, 'Unprocessable Content', 'by must be file or family')
    const buckets = new Map<string, PrintGroupCopy[]>()
    for (const copy of copies(query)) {
      const key = keyOf(copy, by)
      buckets.set(key, [...(buckets.get(key) ?? []), copy])
    }
    const page = paged(
      [...buckets].map(([key, members]) => group(key, by, members)),
      query,
    )
    return page instanceof Response ? page : HttpResponse.json(page)
  }),

  http.get('/api/v1/print-groups/:key/copies', ({ params, request }) => {
    const query = new URL(request.url).searchParams
    const refused = refusal(query)
    if (refused) return refused
    const key = String(params['key'])
    if (!KEY.test(key)) return problem(422, 'Unprocessable Content', `'${key}' is not a group key`)
    const by: PrintGroupBy = key.startsWith('family:') ? 'family' : 'file'
    const page = paged(
      copies(query).filter((copy) => keyOf(copy, by) === key),
      query,
    )
    return page instanceof Response ? page : HttpResponse.json(page satisfies PrintGroupCopyPage)
  }),
]
