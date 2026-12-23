import { PAGE_MM } from '../components/filament/labelSheet'
import { ApiError, newRequestId, request, requestRaw } from './client'
import { labelsFile, type LabelsRequest, type LabelTemplateChoice, type LabelTemplates } from './filament'

/**
 * #7170 — the label-printing routes. Go serves them (`tools/go/core/internal/labelprint`), so
 * `pnpm gen:api`, which exports Python's OpenAPI only, has no types for them. These types are
 * written by hand from the routes' JSON (`tools/go/core/README.md`, "Label printing (#7170)").
 */

/** A CUPS queue as core lists it. The size comes from the queue's `media`, or is null. */
export interface LabelQueue {
  name: string
  info: string
  make_and_model: string
  /** Empty when CUPS gives no printer-state. */
  state: 'idle' | 'processing' | 'stopped' | ''
  state_reasons: string[]
  /** CUPS's message for the queue, such as the zebra backend's "1.02 in labels are loaded; …". */
  state_message: string
  accepting: boolean
  media: string
  width_mm: number | null
  height_mm: number | null
}

/** A Zebra ZPL queue's job options. `Saved`, -1 and `Default` keep the printer's own setting. */
export interface LabelJobOptions {
  media_type: 'Saved' | 'Thermal' | 'Direct'
  darkness: number
  print_rate: string
}

/** A job CUPS accepted (202): not yet printed. */
export interface LabelJob {
  queue: string
  job_id: number
  job_state: string
  job_state_reasons: string[]
}

/** The `make_and_model` of a queue that takes the Zebra ZPL options. */
export const ZEBRA_ZPL = 'Zebra ZPL Label Printer'

/** The options that send no attribute. */
export const DEFAULT_JOB_OPTIONS: LabelJobOptions = { media_type: 'Saved', darkness: -1, print_rate: 'Default' }

const BASE = '/label-printing/queues'

/** #9037 — a condition of a label queue or its printer that a person must act on. */
export type LabelConditionKind =
  | 'queue_stopped'
  | 'queue_not_accepting'
  | 'paused'
  | 'media_empty'
  | 'media_needed'
  | 'cover_open'
  | 'door_open'
  | 'printer_error'
  | 'job_waiting'

/**
 * One open condition, as core's poll last read it from CUPS. `detail` is CUPS's message for a
 * stopped queue, the reasons of a `printer_error`, the job id of a `job_waiting`, else empty.
 * `since` is when it began: a waiting job's creation, else the first poll that saw it.
 */
export interface LabelCondition {
  queue: string
  kind: LabelConditionKind
  detail: string
  since: string
}

/**
 * The open conditions, the oldest first (`GET /label-printing/conditions`). A 404 is none: the
 * area is not served.
 */
export async function labelConditions(): Promise<LabelCondition[]> {
  try {
    return (await request<{ conditions: LabelCondition[] }>('/label-printing/conditions')).conditions
  } catch (cause) {
    if (cause instanceof ApiError && cause.status === 404) return []
    throw cause
  }
}

export async function labelQueues(): Promise<LabelQueue[]> {
  return (await request<{ queues: LabelQueue[] }>(BASE)).queues
}

/** One try to print labels, for the record of a failure: its id, its label count and the time of each step that ran. */
interface LabelAttempt {
  id: string
  labels: number
  steps: { step: 'render' | 'print_request'; ms: number }[]
}

/** The attempt as headers core reads for its record of a failure (`labelprint/failures.go` `attemptOf`). */
const attemptHeaders = (attempt: LabelAttempt): Record<string, string> => ({
  'X-ScadBuddy-Label-Attempt': attempt.id,
  'X-ScadBuddy-Label-Count': String(attempt.labels),
  'X-ScadBuddy-Label-Render-Ms': String(attempt.steps[0]?.ms ?? ''),
})

/**
 * Sends the PDF to the queue as the body. A default option is left out of the query. `attempt` goes
 * in headers and changes nothing of the print.
 */
export function printLabels(queue: string, pdf: Blob, options: LabelJobOptions, attempt?: LabelAttempt): Promise<LabelJob> {
  const query = new URLSearchParams()
  if (options.media_type !== DEFAULT_JOB_OPTIONS.media_type) query.set('media_type', options.media_type)
  if (options.darkness !== DEFAULT_JOB_OPTIONS.darkness) query.set('darkness', String(options.darkness))
  if (options.print_rate !== DEFAULT_JOB_OPTIONS.print_rate) query.set('print_rate', options.print_rate)
  const search = query.size > 0 ? `?${query}` : ''
  return request<LabelJob>(`${BASE}/${encodeURIComponent(queue)}/jobs${search}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/pdf', ...(attempt && attemptHeaders(attempt)) },
    body: pdf,
  })
}

/** A queue's name as people read it: its printer-info, else its CUPS name. */
export const queueName = (queue: LabelQueue) => queue.info || queue.name

/** How many labels a request names. */
const labelCount = (body: LabelsRequest): number =>
  [body.spool_ids, body.location_ids, body.type_ids, body.item_ids, body.kind_ids, body.unit_ids].reduce((sum, ids) => sum + (ids?.length ?? 0), 0)

/**
 * Tells core that a print failed, as this browser saw it: core cannot see a PDF that did not build,
 * or a proxy that gave up. Nothing waits for it, and a report that fails is dropped.
 */
function reportFailure(queue: string, attempt: LabelAttempt, cause: unknown): void {
  const error = (cause instanceof Error ? cause.message : String(cause)).slice(0, 300)
  requestRaw('/label-printing/failures', {
    method: 'POST',
    keepalive: true,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ attempt: attempt.id, queue, labels: attempt.labels, steps: attempt.steps, error }),
  }).catch(() => {})
}

/**
 * The labels of `body` as a PDF, sent to `queue`: with `options` when it is a Zebra ZPL queue,
 * else with none. The Labels page's "Print to label printer" and a task's Print label (#10360)
 * both send this way. A failure is reported with the time of each step (`reportFailure`).
 */
export async function sendLabels(queue: LabelQueue, body: LabelsRequest, options: LabelJobOptions): Promise<LabelJob> {
  const attempt: LabelAttempt = { id: newRequestId(), labels: labelCount(body), steps: [] }
  const timed = async <T>(step: LabelAttempt['steps'][number]['step'], run: () => Promise<T>): Promise<T> => {
    const began = performance.now()
    try {
      return await run()
    } finally {
      attempt.steps.push({ step, ms: Math.round(performance.now() - began) })
    }
  }
  try {
    const pdf = await timed('render', () => labelsFile({ ...body, format: 'pdf' }))
    return await timed('print_request', () =>
      printLabels(queue.name, pdf, queue.make_and_model === ZEBRA_ZPL ? options : DEFAULT_JOB_OPTIONS, attempt),
    )
  } catch (cause) {
    reportFailure(queue.name, attempt, cause)
    throw cause
  }
}

/** The route's `reason` for a refusal (`label_queue_unknown`, `label_server_unreachable` …), or null. */
export function labelProblem(cause: unknown): string | null {
  if (!(cause instanceof ApiError)) return null
  const reason = cause.problem.reason
  return typeof reason === 'string' ? reason : null
}

type Page = { widthMm: number; heightMm: number }

const pageOf = (page: keyof typeof PAGE_MM): Page => ({ widthMm: PAGE_MM[page][0], heightMm: PAGE_MM[page][1] })

/**
 * R7 — the PDF's page: the label for `roll` with a one-label template, else the sheet's page.
 * Null while the templates are not read, and for a saved sheet the list does not have.
 */
export function pageSizeOf(choice: LabelTemplateChoice, layout: 'roll' | 'sheet', templates: LabelTemplates | null): Page | null {
  if (!templates) return null
  if (choice.template === 'saved') {
    const sheet = templates.saved.find((one) => one.id === choice.sheet_id)
    return sheet ? pageOf(sheet.layout.page) : null
  }
  if (choice.template === 'custom') {
    if (choice.width_mm == null || choice.height_mm == null) return null
    return layout === 'roll' ? { widthMm: choice.width_mm, heightMm: choice.height_mm } : pageOf('letter')
  }
  const found = templates.templates.find((one) => one.id === choice.template)
  if (!found) return null
  if (found.sheet) return pageOf(found.sheet.page)
  return layout === 'roll' ? { widthMm: found.width_mm, heightMm: found.height_mm } : pageOf('letter')
}

/** How far a queue's size may be from the page, each way, in mm. */
const FIT_MM = 1

/** R7 — the queue reports a size, and it is the page's within 1 mm each way, in the same orientation. */
export function fits(queue: LabelQueue, page: Page | null): boolean {
  if (!page || queue.width_mm == null || queue.height_mm == null) return false
  return Math.abs(queue.width_mm - page.widthMm) <= FIT_MM && Math.abs(queue.height_mm - page.heightMm) <= FIT_MM
}
