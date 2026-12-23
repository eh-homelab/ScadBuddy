import { HttpResponse, http } from 'msw'
import { type LabelCondition, type LabelQueue, ZEBRA_ZPL } from '../../api/labelPrinting'
import { announceNeedsYou } from '../realtime'

/**
 * #7170 — core's label-printing routes (`tools/go/core/internal/labelprint`): the cluster's CUPS
 * server with a 2 x 1 in queue (idle) and a 4 x 6 in queue that waits for its labels (`processing`,
 * `media-needed`, the zebra backend's message, `deploy/cups/README.md`). A job answers 202 for a
 * listed queue, 422 `label_queue_unknown` for another name and 415 `label_not_pdf` for a body that
 * is not a PDF, and 422 `label_option_invalid` for an option outside the PPD's lists.
 *
 * #9037 — `GET /label-printing/conditions` lists the conditions core's poll stored, the oldest
 * first. The list is empty until a test asks for one (`seedLabelCondition`): a condition adds one
 * to every "Needs you" count, which other tests pin.
 */

const BASE = '/api/v1/label-printing/queues'

const seed = (): LabelQueue[] => [
  {
    name: 'S-EDCDU03-2x1',
    info: 'Zebra GK420t, 2 x 1 in labels',
    make_and_model: ZEBRA_ZPL,
    state: 'idle',
    state_reasons: ['none'],
    state_message: '',
    accepting: true,
    media: 'custom_2x1in_2x1in',
    width_mm: 50.8,
    height_mm: 25.4,
  },
  {
    name: 'S-EDCDU03-4x6',
    info: 'Zebra GK420t, 4 x 6 in labels',
    make_and_model: ZEBRA_ZPL,
    state: 'processing',
    state_reasons: ['media-needed'],
    state_message: '1.02 in labels are loaded; this queue prints 6.00 in labels. Load them and calibrate (hold Feed). Waiting.',
    accepting: true,
    media: 'na_index-4x6_4x6in',
    width_mm: 101.6,
    height_mm: 152.4,
  },
]

let queues = seed()
let nextJob = 101
let conditions: LabelCondition[] = []

export function reset() {
  queues = seed()
  nextJob = 101
  conditions = []
}

/** Adds a condition (a paused 2 x 1 in queue unless `over` says otherwise) and announces the list. */
export function seedLabelCondition(over: Partial<LabelCondition> = {}): LabelCondition {
  const condition: LabelCondition = { queue: 'S-EDCDU03-2x1', kind: 'paused', detail: '', since: '2026-12-22T09:00:00.000000Z', ...over }
  conditions = [...conditions, condition].sort((a, b) => Date.parse(a.since) - Date.parse(b.since))
  announceNeedsYou('label_printers')
  return condition
}

/** Takes every condition away, as a poll that finds the queues well, and announces the list. */
export function clearLabelConditions() {
  conditions = []
  announceNeedsYou('label_printers')
}

/** Takes a queue off the mock server, as when CUPS loses it: a job sent to it is `label_queue_unknown`. */
export function removeMockLabelQueue(name: string) {
  queues = queues.filter((queue) => queue.name !== name)
}

const DARKNESS = /^([1-9]|[12][0-9]|30)$/
const PRINT_RATE = /^([1-9]|1[0-2])$/

/** The PPD's lists, as `labelprint/routes.go` `options` reads them: a missing value or the default choice is fine. */
function optionsValid(query: URLSearchParams): boolean {
  const mediaType = query.get('media_type')
  const darkness = query.get('darkness')
  const printRate = query.get('print_rate')
  return (
    (mediaType === null || ['', 'Saved', 'Thermal', 'Direct'].includes(mediaType)) &&
    (darkness === null || darkness === '' || darkness === '-1' || DARKNESS.test(darkness)) &&
    (printRate === null || printRate === '' || printRate === 'Default' || PRINT_RATE.test(printRate))
  )
}

const problem = (status: number, detail: string, reason: string) =>
  HttpResponse.json({ title: detail, status, detail, reason }, { status, headers: { 'Content-Type': 'application/problem+json' } })

export const handlers = [
  http.get(BASE, () => HttpResponse.json({ queues })),
  http.post('/api/v1/label-printing/failures', () => new HttpResponse(null, { status: 204 })),
  http.get('/api/v1/label-printing/conditions', () => HttpResponse.json({ conditions })),
  http.post(`${BASE}/:queue/jobs`, async ({ params, request }) => {
    const body = new Uint8Array(await request.arrayBuffer())
    if (new TextDecoder().decode(body.slice(0, 5)) !== '%PDF-') return problem(415, 'The body is not a PDF.', 'label_not_pdf')
    if (!optionsValid(new URL(request.url).searchParams))
      return problem(
        422,
        'media_type is Saved, Thermal or Direct; darkness is -1 or 1 to 30; print_rate is Default or 1 to 12.',
        'label_option_invalid',
      )
    const queue = queues.find((one) => one.name === params.queue)
    if (!queue) return problem(422, 'The label print server has no such queue.', 'label_queue_unknown')
    return HttpResponse.json({ queue: queue.name, job_id: nextJob++, job_state: 'pending', job_state_reasons: ['none'] }, { status: 202 })
  }),
]
