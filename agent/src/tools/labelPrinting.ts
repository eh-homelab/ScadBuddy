import type { Client } from 'openapi-fetch'
import { z } from 'zod'
import type { BackendClient } from '../api/backend.js'
import { ok } from './call.js'
import { defineTool, json, ToolError } from './registry.js'

// #9484: print labels on a label printer. The labels file is Python's `POST
// /api/v1/filament/labels`; the queues and the print are Go core's area `label-printing`
// (`tools/go/core/internal/labelprint`), which Python does not serve, so their types are
// written here by hand and the print's route is not in `routes`. The PDF moves from one route to
// the other as bytes, never as text.

/** The most labels one print makes (`backend/scadbuddy/filament/models.py` `MAX_LABELS`). */
const MAX_LABELS = 100
/** The largest PDF core's print route takes (`labelprint.MaxBody`). */
const MAX_PDF_BYTES = 8 << 20

type Problem = { headers: Record<string, unknown>; content: { 'application/problem+json': { reason?: string; detail?: string } } }
type Json<T> = { headers: Record<string, unknown>; content: { 'application/json': T } }

export interface LabelQueue {
  name: string
  info: string
  make_and_model: string
  state: string
  accepting: boolean
  media: string
}

export interface LabelJob {
  queue: string
  job_id: number
  job_state: string
  job_state_reasons: string[]
}

interface LabelPaths {
  '/api/v1/label-printing/queues': {
    get: {
      parameters: { query?: never; header?: never; path?: never; cookie?: never }
      requestBody?: never
      responses: { 200: Json<{ queues: LabelQueue[] }>; default: Problem }
    }
  }
  '/api/v1/label-printing/queues/{queue}/jobs': {
    post: {
      parameters: {
        query?: { media_type?: string; darkness?: string; print_rate?: string }
        header?: never
        path: { queue: string }
        cookie?: never
      }
      requestBody: { content: { 'application/pdf': Uint8Array } }
      responses: { 202: Json<LabelJob>; default: Problem }
    }
  }
}

/** The backend client typed for core's label routes: the same client, base URL and credential. */
const labelClient = (backend: BackendClient): Client<LabelPaths> => backend as unknown as Client<LabelPaths>

/** Core's answer, or a ToolError that names its `reason` (`label_queue_unknown`, `label_too_large`, ...). */
async function labelOk<T>(pending: Promise<{ data?: T; error?: unknown; response: Response }>, what: string): Promise<T> {
  const { data, error, response } = await pending
  if (response.ok) return data as T
  const problem = error as { reason?: unknown; detail?: unknown } | undefined
  const reason = typeof problem?.reason === 'string' ? problem.reason : undefined
  if (response.status === 404 && !reason) throw new ToolError(`${what} failed (HTTP 404): this server does not serve label printing yet (core area label-printing)`, 404)
  throw new ToolError(`${what} failed (HTTP ${response.status}${reason ? `, ${reason}` : ''})`, response.status, typeof problem?.detail === 'string' ? problem.detail : undefined, reason)
}

/** Each id `copies` times in turn: a, a, b, b. */
const repeated = (ids: string[], copies: number) => ids.flatMap((id) => Array.from({ length: copies }, () => id))

export const labelPrintingTools = [
  defineTool({
    name: 'label_queues',
    label: 'List label printers',
    description:
      "The label printer queues of ScadBuddy's print server (CUPS): each one's `name`, `info`, `make_and_model`, `state`, " +
      'whether it is `accepting` jobs and its loaded `media`. label_print takes a `name`.',
    input: z.object({}),
    risk: 'read',
    source: "the label print server's queues",
    routes: [],
    handler: async (_args, { backend }) => json(await labelOk(labelClient(backend).GET('/api/v1/label-printing/queues', {}), 'list the label printers')),
  }),

  defineTool({
    name: 'label_print',
    label: 'Print labels',
    description:
      'Print the labels of spools (`spool_ids`) and items (`item_ids`) on the label printer `queue` (label_queues). The ' +
      'labels are the PDF `POST /filament/labels` makes, with the label `template` and spool label `fields` (else the ' +
      "settings'), each label `copies` times; 1 to 100 labels in all. `media_type` (Saved, Thermal or Direct), `darkness` " +
      '(1 to 30) and `print_rate` (1 to 12) are the printer\'s job options; left out, the printer\'s own. Answers ' +
      '`{job_id, queue, labels}`. Refusals name core\'s reason: `label_queue_unknown`, `label_too_large` (a PDF over 8 MiB), ' +
      '`label_option_invalid`, `label_print_refused`, `label_server_unreachable`. Prints on paper: only what the user says.',
    input: z.object({
      queue: z.string().min(1).describe("A queue's `name` from label_queues"),
      spool_ids: z.array(z.string().uuid()).default([]),
      item_ids: z.array(z.string().uuid()).default([]),
      template: z.string().optional().describe("A label template's id (filament_label_templates); left out, the setting's"),
      fields: z.array(z.string()).optional().describe("The spool label's fields, such as number, material, colour, qr; left out, the setting's"),
      media_type: z.enum(['Saved', 'Thermal', 'Direct']).optional(),
      darkness: z.number().int().min(1).max(30).optional(),
      print_rate: z.number().int().min(1).max(12).optional(),
      copies: z.number().int().min(1).max(MAX_LABELS).default(1),
    }),
    risk: 'outward',
    source: 'the label print server',
    routes: ['POST /api/v1/filament/labels'],
    summarize: ({ queue, spool_ids, item_ids, copies }) => `Print ${(spool_ids.length + item_ids.length) * copies} labels on ${queue}`,
    handler: async ({ queue, spool_ids, item_ids, template, fields, media_type, darkness, print_rate, copies }, { backend }) => {
      const labels = (spool_ids.length + item_ids.length) * copies
      if (labels === 0) throw new ToolError('give spool_ids or item_ids: there is no label to print')
      if (labels > MAX_LABELS) throw new ToolError(`a print makes at most ${MAX_LABELS} labels; this one asks for ${labels}`)
      const body = {
        ...(spool_ids.length > 0 ? { spool_ids: repeated(spool_ids, copies) } : {}),
        ...(item_ids.length > 0 ? { item_ids: repeated(item_ids, copies) } : {}),
        ...(template !== undefined ? { template: { template } } : {}),
        ...(fields !== undefined ? { fields } : {}),
        format: 'pdf',
      }
      const pdf = await ok(
        backend.POST('/api/v1/filament/labels', { body: body as never, parseAs: 'arrayBuffer' }) as Promise<{ data?: ArrayBuffer; error?: unknown; response: Response }>,
        'make the labels',
      )
      const bytes = new Uint8Array(pdf)
      if (bytes.byteLength > MAX_PDF_BYTES) throw new ToolError(`the labels PDF is ${bytes.byteLength} bytes; a label printer takes at most 8 MiB`, 413, undefined, 'label_too_large')
      const query = {
        ...(media_type ? { media_type } : {}),
        ...(darkness !== undefined ? { darkness: String(darkness) } : {}),
        ...(print_rate !== undefined ? { print_rate: String(print_rate) } : {}),
      }
      const job = await labelOk(
        labelClient(backend).POST('/api/v1/label-printing/queues/{queue}/jobs', {
          params: { path: { queue }, query },
          body: bytes,
          bodySerializer: (value: Uint8Array) => value,
          headers: { 'Content-Type': 'application/pdf' },
        }),
        `print the labels on ${queue}`,
      )
      return json({ job_id: job.job_id, queue: job.queue, labels })
    },
  }),
]
