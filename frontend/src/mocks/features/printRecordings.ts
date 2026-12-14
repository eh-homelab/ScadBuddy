import { HttpResponse, http } from 'msw'
import type { Footage, PrintRecording } from '../../api/printRecordings'
import { emitRealtime } from '../realtime'

/**
 * #7329 — Go core's print recordings (`tools/go/core/internal/printrecordings`). The recorded
 * mock printer ("Spare", the one with `camera_live`) has a running print, a finished one that
 * Bambuddy archive 35 is, and an older failed one. Its footage is the last day with a gap. The
 * playlists answer as a core with no Temporal does, 503 `footage_not_configured`: the mocks
 * have no video for the player to play.
 */
export const RECORDED_PRINTER = '00000000-0000-4000-8000-000000000003'
export const RECORDING = {
  RUNNING: '20000000-0000-4000-8000-000000000001',
  ARCHIVED: '20000000-0000-4000-8000-000000000002',
  FAILED: '20000000-0000-4000-8000-000000000003',
} as const

const HOUR = 3600_000

function iso(ms: number): string {
  return new Date(ms).toISOString()
}

function seed(now = Date.now()): PrintRecording[] {
  const base = {
    printer_id: RECORDED_PRINTER,
    printer_name: 'Spare',
    task_id: null,
    source: 'report' as const,
    frozen_at: null,
    video_from: null,
    video_to: null,
    timelapse_status: 'none' as const,
  }
  return [
    {
      ...base,
      id: RECORDING.RUNNING,
      started_at: iso(now - 0.75 * HOUR),
      ended_at: null,
      end_state: null,
      subtask_name: 'Cable clips x12',
      layers: 41,
      links: [],
    },
    {
      ...base,
      id: RECORDING.ARCHIVED,
      started_at: iso(now - 4 * HOUR),
      ended_at: iso(now - 2.5 * HOUR),
      end_state: 'FINISH',
      subtask_name: 'name-keychain-reagan',
      layers: 112,
      links: [
        { kind: 'archive', ref: '35' },
        { kind: 'print_run', ref: 'run-reagan' },
      ],
    },
    {
      ...base,
      id: RECORDING.FAILED,
      started_at: iso(now - 20 * HOUR),
      ended_at: iso(now - 19.5 * HOUR),
      end_state: 'FAILED',
      subtask_name: 'Gridfinity bin 2x3',
      source: 'backfill',
      layers: 0,
      links: [],
    },
  ]
}

const state: { recordings: PrintRecording[]; deleted: Set<string>; exports: Map<string, number> } = {
  recordings: seed(),
  deleted: new Set(),
  exports: new Map(),
}

export function reset(): void {
  state.recordings = seed()
  state.deleted = new Set()
  state.exports = new Map()
}

/** How many times the page asked for the recording's MP4 (#10490). */
export const exportCalls = (id: string): number => state.exports.get(id) ?? 0

const PROBLEM = { 'Content-Type': 'application/problem+json' }

function problem(status: number, title: string, detail: string, reason: string) {
  return HttpResponse.json({ title, status, detail, reason }, { status, headers: PROBLEM })
}

const shown = () => state.recordings.filter((rec) => !state.deleted.has(rec.id))
const find = (id: string) => shown().find((rec) => rec.id === id)
const notFound = () => problem(404, 'Not Found', 'no print recording has this id', 'recording_not_found')
const unsigned = () =>
  problem(
    503,
    'Service Unavailable',
    "This server cannot sign camera footage: core has no Temporal for the recorders' camera queue.",
    'footage_not_configured',
  )

function announce(rec: PrintRecording, kind: string) {
  emitRealtime(kind, ['print-recordings', `print-recording:${rec.id}`, 'printers', `printer:${rec.printer_id}`], {
    recording_id: rec.id,
    printer_id: rec.printer_id,
  })
}

const base = '/api/v1/prints'

export const handlers = [
  http.get(`${base}/recordings`, ({ request }) => {
    const query = new URL(request.url).searchParams
    const printer = query.get('printer_id')
    const link = query.get('link')
    const limit = Number(query.get('limit') ?? 50)
    const offset = Number(query.get('cursor') ?? 0)
    const matches = shown()
      .filter((rec) => !printer || rec.printer_id === printer)
      .filter((rec) => !link || rec.links.some((l) => `${l.kind}:${l.ref}` === link))
      .sort((a, b) => Date.parse(b.started_at) - Date.parse(a.started_at))
    const items = matches.slice(offset, offset + limit)
    const next = offset + limit < matches.length ? String(offset + limit) : null
    return HttpResponse.json({ items, next_cursor: next })
  }),
  http.get(`${base}/recordings/:id`, ({ params }) => {
    const rec = find(String(params.id))
    return rec ? HttpResponse.json(rec) : notFound()
  }),
  http.delete(`${base}/recordings/:id`, ({ params }) => {
    const rec = find(String(params.id))
    if (!rec) return notFound()
    state.deleted.add(rec.id)
    return new HttpResponse(null, { status: 204 })
  }),
  http.post(`${base}/recordings/:id/video`, ({ params }) => {
    const rec = find(String(params.id))
    if (!rec) return notFound()
    if (rec.ended_at === null) return problem(409, 'Conflict', 'The print is still running.', 'recording_open')
    if (rec.frozen_at === null) {
      rec.frozen_at = new Date().toISOString()
      rec.video_from = iso(Date.parse(rec.started_at) - 30_000)
      rec.video_to = iso(Date.parse(rec.ended_at) + 60_000)
      announce(rec, 'print.video.produced')
    }
    return HttpResponse.json(rec)
  }),
  // The MP4 (#10490): the recorders build it on the first ask (202), then sign it.
  http.post(`${base}/recordings/:id/video.mp4`, ({ params }) => {
    const rec = find(String(params.id))
    if (!rec) return notFound()
    if (rec.ended_at === null) return problem(409, 'Conflict', "The print's video is still being recorded.", 'recording_open')
    const calls = (state.exports.get(rec.id) ?? 0) + 1
    state.exports.set(rec.id, calls)
    if (calls === 1) return HttpResponse.json({ status: 'building' }, { status: 202 })
    return HttpResponse.json({
      url: `https://camera.example/exports/${rec.id}.mp4?X-Amz-Signature=mock`,
      expires_at: iso(Date.now() + HOUR),
      bytes: 48_000_000,
      filename: `${rec.printer_name}-print.mp4`,
    })
  }),
  http.get(`${base}/recordings/:id/index.m3u8`, ({ params }) => (find(String(params.id)) ? unsigned() : notFound())),
  http.get(`${base}/footage/:printer/index.m3u8`, () => unsigned()),
  http.get(`${base}/footage/:printer`, ({ params, request }) => {
    const query = new URL(request.url).searchParams
    const to = Date.parse(query.get('to') ?? '') || Date.now()
    const from = Date.parse(query.get('from') ?? '') || to - 24 * HOUR
    const gapFrom = to - 9 * HOUR
    const gapTo = to - 8.5 * HOUR
    const spans = [
      { from: iso(Math.max(from, to - 24 * HOUR)), to: iso(gapFrom) },
      { from: iso(Math.max(from, gapTo)), to: iso(to) },
    ].filter((span) => Date.parse(span.to) > from && Date.parse(span.from) < Date.parse(span.to))
    const footage: Footage = { printer_id: String(params.printer), from: iso(from), to: iso(to), spans }
    return HttpResponse.json(footage)
  }),
]
