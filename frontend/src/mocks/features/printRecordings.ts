import { HttpResponse, http } from 'msw'
import type { Footage, PrintConditions, PrintConditionSeries, PrintRecording } from '../../api/printRecordings'
import { footagePlaylist, hasFootage } from '../footage'
import { emitRealtime } from '../realtime'
import { entityMock, seedEntityAttachment } from './entities'

/**
 * #7329 — Go core's print recordings (`tools/go/core/internal/printrecordings`). The recorded
 * mock printer ("Spare", the one with `camera_live`) has a running print, a finished one that
 * Bambuddy archive 35 is, and an older failed one. Its footage is the last day with a gap. The
 * playlists answer as a core with no Temporal does, 503 `footage_not_configured`: the mocks
 * have no video for the player to play, unless an e2e turns on `../footage.ts`'s. A timelapse (#7331) is made a moment after it is asked
 * for: the recording's `timelapse_status` turns `done`, it gets an attachment of role
 * `timelapse`, and `print.timelapse.produced` is announced.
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

const state: {
  recordings: PrintRecording[]
  deleted: Set<string>
  exports: Map<string, number>
  timelapses: Map<string, number>
  /** A timelapse asked for stays `running` until the test says otherwise. */
  holdTimelapses: boolean
} = {
  recordings: seed(),
  deleted: new Set(),
  exports: new Map(),
  timelapses: new Map(),
  holdTimelapses: false,
}

export function reset(): void {
  state.recordings = seed()
  state.deleted = new Set()
  state.exports = new Map()
  state.timelapses = new Map()
  state.holdTimelapses = false
}

/** How many timelapse runs the page started (#7331). */
export const timelapseRuns = (id: string): number => state.timelapses.get(id) ?? 0

/** Keeps the timelapses asked for `running`, as a long print's would be. */
export function holdTimelapses(hold = true): void {
  state.holdTimelapses = hold
}

/** Ends a recording's timelapse run as the workflow would. */
export function finishTimelapse(id: string, outcome: 'done' | 'failed' = 'done'): void {
  const rec = state.recordings.find((r) => r.id === id)
  if (!rec) return
  rec.timelapse_status = outcome
  if (outcome === 'done') {
    const entity = `print_recording:${id}`
    entityMock.attachments.set(
      entity,
      (entityMock.attachments.get(entity) ?? []).filter((a) => a.role !== 'timelapse'),
    )
    const run = timelapseRuns(id)
    seedEntityAttachment(entity, {
      kind: 'video',
      role: 'timelapse',
      filename: `${rec.printer_name}-${rec.subtask_name}-timelapse.mp4`.replace(/[^A-Za-z0-9._-]+/g, '-'),
      media_type: 'video/mp4',
      size_bytes: 3_400_000 + run,
      sha256: String(run % 10).repeat(64),
      caption: `Timelapse: ${rec.layers} frames, ${rec.layers - 2} at the toolhead's park`,
    })
    announce(rec, 'print.timelapse.produced')
  } else {
    announce(rec, 'print.recording.ended')
  }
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

/**
 * #9261 — a recording's conditions as core answers them: an open recording has its start's
 * heaters and no AMS readings yet; an ended one has both units' readings from two hours before
 * its start (the mock's lead) to its end; the backfilled one has no heaters.
 */
function series(unit: string, from: number, to: number, start: number, value: (i: number) => number): PrintConditionSeries {
  const points = []
  for (let at = from, i = 0; at <= to; at += 15 * 60_000, i++) points.push({ at: iso(at), value: value(i) })
  const atStart = points.filter((p) => Date.parse(p.at) <= start).at(-1)?.value ?? null
  const during = points.filter((p) => Date.parse(p.at) > start).map((p) => p.value)
  const all = atStart === null ? during : [atStart, ...during]
  const mean = all.length ? Math.round((all.reduce((a, b) => a + b, 0) / all.length) * 10) / 10 : null
  return {
    unit,
    at_start: atStart,
    min: all.length ? Math.min(...all) : null,
    max: all.length ? Math.max(...all) : null,
    mean,
    points,
  }
}

export function conditionsOf(rec: PrintRecording): PrintConditions {
  const start = Date.parse(rec.started_at)
  const heaters = rec.source === 'backfill' ? null : { bed: { temp: 55, target: 55 }, chamber: { temp: 31, target: null } }
  const base = {
    recording_id: rec.id,
    started_at: rec.started_at,
    ended_at: rec.ended_at,
    start_heaters: heaters,
    start_drying: heaters && {
      '0': { drying_minutes_left: null, last_drying_at: iso(start - 5 * HOUR) },
      '128': { drying_minutes_left: 40, last_drying_at: rec.started_at },
    },
  }
  if (rec.ended_at === null) return { ...base, end_heaters: null, ams: null, ams_pending: true }
  const end = Date.parse(rec.ended_at)
  const from = start - 2 * HOUR
  return {
    ...base,
    end_heaters: heaters && { bed: { temp: 54, target: 55 }, chamber: { temp: 34, target: null } },
    ams: {
      from: iso(from),
      to: rec.ended_at,
      units: [
        {
          ams_id: 0,
          name: 'AMS-A',
          humidity: series('%', from, end, start, (i) => 18 + (i % 4)),
          temperature: series('°C', from, end, start, (i) => 26 + (i % 3)),
        },
        {
          ams_id: 128,
          name: 'AMS-HT',
          humidity: series('%', from, end, start, (i) => 9 + (i % 2)),
          temperature: null,
        },
      ],
    },
    ams_pending: false,
  }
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
  http.post(`${base}/recordings/:id/timelapse`, async ({ params, request }) => {
    const rec = find(String(params.id))
    if (!rec) return notFound()
    if (rec.ended_at === null) return problem(409, 'Conflict', "The print's video is still being recorded.", 'recording_open')
    if (rec.layers === 0)
      return problem(422, 'Unprocessable Entity', 'This print has no layer changes to make a timelapse of.', 'no_layers')
    const text = await request.text()
    const again = text !== '' && (JSON.parse(text) as { again?: boolean }).again === true
    if (rec.timelapse_status === 'done' && !again) return HttpResponse.json(rec)
    if (rec.timelapse_status !== 'pending' && rec.timelapse_status !== 'running') {
      state.timelapses.set(rec.id, timelapseRuns(rec.id) + 1)
      rec.timelapse_status = 'pending'
      // A timer left by an earlier test ends nothing of this one's.
      const recordings = state.recordings
      if (!state.holdTimelapses) setTimeout(() => state.recordings === recordings && finishTimelapse(rec.id), 30)
    }
    return HttpResponse.json(rec, { status: 202 })
  }),
  http.get(`${base}/recordings/:id/conditions`, ({ params }) => {
    const rec = find(String(params.id))
    return rec ? HttpResponse.json(conditionsOf(rec)) : notFound()
  }),
  http.get(`${base}/recordings/:id/index.m3u8`, ({ params }) => {
    const rec = find(String(params.id))
    if (!rec) return notFound()
    return hasFootage() ? footagePlaylist(rec.started_at) : unsigned()
  }),
  http.get(`${base}/footage/:printer/index.m3u8`, ({ request }) =>
    hasFootage() ? footagePlaylist(new URL(request.url).searchParams.get('from') ?? iso(Date.now() - HOUR)) : unsigned(),
  ),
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
