import { HttpResponse, http } from 'msw'
import type { CameraFeed, PrinterCamera } from '../../api/types'
import { emitRealtime } from '../realtime'
import { printersNowState } from './printersNow'

/**
 * #7330 — a printer's recorded camera and its live view. A card with `camera_live` is
 * recorded, with both feeds receiving. The mocks have no live edge: the WHEP offer is
 * refused as the edge's 502, so the player falls back to LL-HLS at once, as on a network
 * where WebRTC's UDP is blocked. The HLS routes answer as MediaMTX v1.21.4 does through
 * the proxy (`backend/tests/api/test_camera_live.py`): `index.m3u8` with no cookie is a
 * 302 to `index.m3u8?cookieCheck=1`, which names its media playlist relative to itself
 * with the session in the `session` query key. The media playlist is live and has no
 * segment yet: hls.js
 * gives up on it, the player asks again each second, and moves on to MJPEG when its
 * `HLS_WAIT_MS` wait (`LivePlayer.tsx`) ends (#10736). The MJPEG route answers as Go core's
 * `internal/cameralive` does when the edge's transcoder shows no frame (504
 * `camera-live-no-frame`), so the player asks again each second and says "Camera unavailable"
 * when its `MJPEG_WAIT_MS` wait ends. A reconnect plays the relay's restart: the relay feed reports
 * `stopped`, then `pulling` again, each with a `camera.feed` event, as `Relay.restart` does.
 * #9925: a recorded printer's still (core's `still.go`) is taken at once and drawn as an SVG
 * of a build plate; an unrecorded printer has no footage, so a still of it is 409
 * `no_footage`. Each still's name is a made-up blob key.
 * #11644: with {@link CAMERA_FRAMES_KEY} set, both MJPEG routes answer one frame, the still's
 * drawing: enough for an `<img>` to show a picture that can go full screen and zoom.
 */
/** `localStorage` key an e2e sets to `1` for cameras that show a frame. */
export const CAMERA_FRAMES_KEY = 'sb-mock-camera-frames'

const PROBLEMS = 'https://scadbuddy.dev/problems/'

const RECEIVING: CameraFeed[] = [
  { part: 'relay', state: 'pulling', detail: null, updated_at: '2026-11-25T12:00:00Z' },
  { part: 'recorder', state: 'pulling', detail: null, updated_at: '2026-11-25T12:00:00Z' },
]

type MockStill = { name: string; mediaType: string; taken_at: string }

const state: {
  feeds: Map<string, CameraFeed[]>
  reconnects: string[]
  generation: number
  stills: Map<string, MockStill>
  taken: number
} = {
  feeds: new Map(),
  reconnects: [],
  generation: 0,
  stills: new Map(),
  taken: 0,
}

const STILL_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360" viewBox="0 0 640 360">' +
  '<rect width="640" height="360" fill="#2b2f33"/><rect x="120" y="210" width="400" height="90" fill="#5a6168"/>' +
  '<rect x="280" y="150" width="80" height="60" fill="#d9a441"/></svg>'

function frames(): boolean {
  try {
    return localStorage.getItem(CAMERA_FRAMES_KEY) === '1'
  } catch {
    return false
  }
}

const frame = () => new HttpResponse(STILL_SVG, { headers: { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-store' } })

function problem(status: number, title: string, detail: string, reason: string) {
  return HttpResponse.json({ title, status, detail, reason }, { status })
}

/** #10852 — the printer's newest still, for the task still's mock (`tasks.ts`). */
export function mockStillOf(printerId: string): MockStill | undefined {
  return state.stills.get(printerId)
}

/** The mock's signed URL of a still: core signs one (`internal/stillurl`); the mock does not check it. */
export function mockSignedStillUrl(printerId: string, name: string): string {
  return `/api/v1/printers/${encodeURIComponent(printerId)}/camera/stills/${encodeURIComponent(name)}/signed?expires=0&signature=mock`
}

export function reset(): void {
  state.feeds = new Map()
  state.reconnects = []
  state.stills = new Map()
  state.taken = 0
  // A restart still under way from the last test does not report into the next one.
  state.generation += 1
}

/** When the mocked relay reports `stopped`, then `pulling`, after a reconnect. */
const MOCK_RESTART_MS = { stopped: 200, pulling: 1500 }

function reportRelay(printerId: string, feedState: CameraFeed['state'], generation: number): void {
  if (generation !== state.generation) return
  const others = (state.feeds.get(printerId) ?? RECEIVING).filter((feed) => feed.part !== 'relay')
  const relay: CameraFeed = { part: 'relay', state: feedState, detail: null, updated_at: new Date().toISOString() }
  state.feeds.set(printerId, [relay, ...others])
  emitRealtime('camera.feed', ['printers', `printer:${printerId}`], { printer_id: printerId })
}

/** Replace a printer's feed states, for a test. */
export function setCameraFeeds(printerId: string, feeds: CameraFeed[]): void {
  state.feeds.set(printerId, feeds)
}

/** The printers a reconnect was asked for, in order. */
export function cameraReconnects(): string[] {
  return [...state.reconnects]
}

function recorded(printerId: string): boolean {
  return printersNowState().some((card) => card.id === printerId && card.camera_live)
}

function notRecorded(printerId: string) {
  return HttpResponse.json(
    {
      type: `${PROBLEMS}camera-not-recorded`,
      title: 'Conflict',
      status: 409,
      detail: `printer ${printerId} is not recorded`,
    },
    { status: 409 },
  )
}

/** The session the mocked edge names in its relative URIs. */
export const MOCK_HLS_SESSION = 'mock-session'

/** The multivariant playlist, after the cookie check. */
const INDEX = [
  '#EXTM3U',
  '#EXT-X-VERSION:9',
  '#EXT-X-INDEPENDENT-SEGMENTS',
  '',
  '#EXT-X-STREAM-INF:BANDWIDTH=1200000,CODECS="avc1.64001f",RESOLUTION=1280x720,FRAME-RATE=30.000',
  `video1_stream.m3u8?session=${MOCK_HLS_SESSION}`,
  '',
].join('\n')

/** A live LL-HLS media playlist before its first segment. */
const PLAYLIST = [
  '#EXTM3U',
  '#EXT-X-VERSION:9',
  '#EXT-X-TARGETDURATION:1',
  '#EXT-X-SERVER-CONTROL:CAN-BLOCK-RELOAD=YES,PART-HOLD-BACK=0.6',
  '#EXT-X-PART-INF:PART-TARGET=0.2',
  '#EXT-X-MEDIA-SEQUENCE:0',
  '',
].join('\n')

export const handlers = [
  http.get('/api/v1/printers/:id/camera', ({ params }) => {
    const id = String(params.id)
    const live = recorded(id)
    return HttpResponse.json({
      recorded: live,
      live,
      feeds: live ? (state.feeds.get(id) ?? RECEIVING) : [],
    } satisfies PrinterCamera)
  }),
  http.get('/api/v1/printers/:id/camera/still', ({ params }) => {
    const still = state.stills.get(String(params.id))
    return still ? HttpResponse.json(still) : problem(404, 'Not Found', 'This printer has no camera still yet.', 'no_still')
  }),
  http.post('/api/v1/printers/:id/camera/still', ({ params }) => {
    const id = String(params.id)
    if (!recorded(id)) {
      return problem(409, 'Conflict', "The printer's camera has no recent footage: ScadBuddy is not recording it now.", 'no_footage')
    }
    state.taken += 1
    const still = {
      name: `camera_still-${state.taken.toString(16).padStart(64, '0')}`,
      mediaType: 'image/jpeg',
      taken_at: new Date().toISOString(),
    }
    state.stills.set(id, still)
    return HttpResponse.json(still)
  }),
  http.get('/api/v1/printers/:id/camera/stills/:name', ({ params }) => {
    const still = state.stills.get(String(params.id))
    if (still?.name !== String(params.name)) return problem(404, 'Not Found', 'This printer has no such still.', 'still_not_found')
    return new HttpResponse(STILL_SVG, { headers: { 'Content-Type': 'image/svg+xml' } })
  }),
  http.get('/api/v1/printers/:id/camera/stills/:name/signed', ({ params }) => {
    const still = state.stills.get(String(params.id))
    if (still?.name !== String(params.name)) return problem(404, 'Not Found', 'This printer has no such still.', 'still_not_found')
    return new HttpResponse(STILL_SVG, { headers: { 'Content-Type': 'image/svg+xml' } })
  }),
  http.post('/api/v1/printers/:id/camera/reconnect', ({ params }) => {
    const id = String(params.id)
    if (!recorded(id)) return notRecorded(id)
    state.reconnects.push(id)
    const generation = state.generation
    emitRealtime('camera.reconnect', ['printers', `printer:${id}`], { printer_id: id })
    setTimeout(() => reportRelay(id, 'stopped', generation), MOCK_RESTART_MS.stopped)
    setTimeout(() => reportRelay(id, 'pulling', generation), MOCK_RESTART_MS.pulling)
    return HttpResponse.json({ printer_id: id }, { status: 202 })
  }),
  http.post('/api/v1/camera/live/:id/whep', () =>
    HttpResponse.json(
      {
        type: `${PROBLEMS}camera-edge-unreachable`,
        title: 'Bad Gateway',
        status: 502,
        detail: 'The live camera edge did not answer.',
      },
      { status: 502 },
    ),
  ),
  http.delete('/api/v1/camera/live/:id/whep/:session', () => new HttpResponse(null, { status: 200 })),
  http.get('/api/v1/camera/live/:id/mjpeg', ({ params }) => {
    const id = String(params.id)
    if (!recorded(id)) return notRecorded(id)
    if (frames()) return frame()
    return HttpResponse.json(
      {
        type: `${PROBLEMS}camera-live-no-frame`,
        title: 'Gateway Timeout',
        status: 504,
        detail: 'No frame came from the camera.',
      },
      { status: 504, headers: { 'Cache-Control': 'no-store' } },
    )
  }),
  // Bambuddy's stream: refused unless there are frames, so the page shows its snapshot.
  http.get('/api/v1/print/printers/:id/camera/stream', () =>
    frames() ? frame() : problem(502, 'Bad Gateway', 'Bambuddy has no camera stream.', 'camera_unavailable'),
  ),
  http.get('/api/v1/camera/live/:id/hls/:name', ({ params, request }) => {
    const query = new URL(request.url).searchParams
    const headers = { 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store' }
    if (params.name === 'index.m3u8') {
      if (query.get('cookieCheck') !== '1') {
        return new HttpResponse(null, { status: 302, headers: { Location: 'index.m3u8?cookieCheck=1' } })
      }
      return new HttpResponse(INDEX, { headers })
    }
    if (params.name === 'video1_stream.m3u8' && query.get('session') === MOCK_HLS_SESSION) {
      return new HttpResponse(PLAYLIST, { headers })
    }
    return new HttpResponse(null, { status: 404 })
  }),
]
