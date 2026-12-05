import { http, HttpResponse } from 'msw'
import { describe, expect, it, vi } from 'vitest'
import { server } from '../mocks/server'
import {
  CONTINUE_TIMEOUT_MS,
  continueFleet,
  readSessions,
  trimSummary,
  FleetAbsentError,
  FleetContinueTimeoutError,
  FleetContinueUnservedError,
  FleetContinueTooSoonError,
  FleetReadError,
  FleetSignInError,
  FleetUnknownTargetError,
} from './fleet'

const PATH = '/api/v1/fleet/continue'
const PROBLEM = { 'Content-Type': 'application/problem+json' }
const problem = (status: number, detail: string, headers: Record<string, string> = {}) =>
  HttpResponse.json({ status, detail }, { status, headers: { ...PROBLEM, ...headers } })
const answer = (resolver: () => Response) => server.use(http.post(PATH, resolver))

describe('continueFleet', () => {
  it('gives the started send and how many sessions it tells', async () => {
    answer(() => HttpResponse.json({ workflow_id: 'fleet-continue-all', sessions: 4 }))
    await expect(continueFleet({ all: true })).resolves.toEqual({ workflow_id: 'fleet-continue-all', sessions: 4 })
  })

  it('stops waiting after CONTINUE_TIMEOUT_MS with a timeout error', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => {
      const controller = new AbortController()
      setTimeout(() => controller.abort(new DOMException('timed out', 'TimeoutError')), ms)
      return controller.signal
    })
    try {
      server.use(http.post(PATH, () => new Promise<Response>(() => {})))
      const result = continueFleet({ all: true }).catch((cause: unknown) => cause)
      await vi.advanceTimersByTimeAsync(CONTINUE_TIMEOUT_MS)
      expect(await result).toBeInstanceOf(FleetContinueTimeoutError)
    } finally {
      timeout.mockRestore()
      vi.useRealTimers()
    }
  })

  it('takes a 429 retry_at as the time it can be sent again', async () => {
    const at = '2030-01-02T03:04:05.000Z'
    answer(() => HttpResponse.json({ status: 429, detail: 'too soon', retry_at: at }, { status: 429, headers: { ...PROBLEM, 'Retry-After': '5' } }))
    const error = await continueFleet({ all: true }).catch((cause: unknown) => cause)
    expect(error).toBeInstanceOf(FleetContinueTooSoonError)
    expect((error as FleetContinueTooSoonError).retryAt.toISOString()).toBe(at)
  })

  it('falls back to Retry-After when a 429 has no retry_at', async () => {
    answer(() => problem(429, 'too soon', { 'Retry-After': '30' }))
    const before = Date.now()
    const error = await continueFleet({ all: true }).catch((cause: unknown) => cause)
    expect(error).toBeInstanceOf(FleetContinueTooSoonError)
    const wait = (error as FleetContinueTooSoonError).retryAt.getTime() - before
    expect(wait).toBeGreaterThanOrEqual(30_000)
    expect(wait).toBeLessThan(40_000)
  })

  it.each(['unknown-machine', 'unknown-session'])('takes core\'s 404 %s as a target the fleet does not know, with its detail', async (reason) => {
    answer(() => HttpResponse.json({ status: 404, detail: 'no fleet session has that id', reason }, { status: 404, headers: PROBLEM }))
    const error = await continueFleet({ session_id: 'gone' }).catch((cause: unknown) => cause)
    expect(error).toBeInstanceOf(FleetUnknownTargetError)
    expect((error as Error).message).toBe('no fleet session has that id')
  })

  it('takes a JSON 404 with no target reason (Python, when core serves no fleet area) as a continue this server does not send', async () => {
    answer(() => HttpResponse.json({ detail: 'Not Found' }, { status: 404 }))
    await expect(continueFleet({ all: true })).rejects.toBeInstanceOf(FleetContinueUnservedError)
  })

  it.each([404, 405])('takes a non-JSON %i as the fleet being absent', async (status) => {
    answer(() => new HttpResponse('<html>not here</html>', { status, headers: { 'Content-Type': 'text/html' } }))
    await expect(continueFleet({ all: true })).rejects.toBeInstanceOf(FleetAbsentError)
  })

  it('takes a 2xx non-JSON answer as the fleet being absent', async () => {
    answer(() => new HttpResponse('<html>app</html>', { status: 200, headers: { 'Content-Type': 'text/html' } }))
    await expect(continueFleet({ all: true })).rejects.toBeInstanceOf(FleetAbsentError)
  })

  it.each([
    [503, 'this fleet cannot send continue messages'],
    [502, 'the continue could not be sent'],
  ])('gives a JSON %i as a read error with its detail', async (status, detail) => {
    answer(() => problem(status, detail))
    const error = await continueFleet({ all: true }).catch((cause: unknown) => cause)
    expect(error).toBeInstanceOf(FleetReadError)
    expect((error as FleetReadError).status).toBe(status)
    expect((error as Error).message).toBe(detail)
  })

  it('gives a non-JSON failure as a read error with its status', async () => {
    answer(() => new HttpResponse('bad gateway', { status: 502, headers: { 'Content-Type': 'text/plain' } }))
    const error = await continueFleet({ all: true }).catch((cause: unknown) => cause)
    expect(error).toBeInstanceOf(FleetReadError)
    expect((error as FleetReadError).status).toBe(502)
    expect((error as Error).message).toBe('HTTP 502')
  })

  it('passes a network failure on as a rejection, not as an answer', async () => {
    answer(() => HttpResponse.error())
    await expect(continueFleet({ all: true })).rejects.toBeInstanceOf(TypeError)
  })
})

describe('seen since', () => {
  it('goes in the body as an ISO time beside the target, and not without one; so does a text', async () => {
    const bodies: unknown[] = []
    server.use(
      http.post(PATH, async ({ request }) => {
        bodies.push(await request.json())
        return HttpResponse.json({ workflow_id: 'fleet-continue-all', sessions: 0 })
      }),
    )
    await continueFleet({ all: true }, { seenSince: new Date('2026-12-01T10:00:00Z') })
    await continueFleet({ machine_id: 'ab'.repeat(32) })
    await continueFleet({ all: true }, { text: 'Go on.' })
    expect(bodies).toEqual([{ all: true, seen_since: '2026-12-01T10:00:00.000Z' }, { machine_id: 'ab'.repeat(32) }, { all: true, text: 'Go on.' }])
  })
})

describe('the request header', () => {
  // Core's forward (`tools/go/core/fleet_proxy.go`) refuses a request without it.
  it('goes with every read and every continue', async () => {
    const seen: (string | null)[] = []
    server.use(
      http.get('/fleet/api/sessions', ({ request }) => {
        seen.push(request.headers.get('X-ScadBuddy-Request'))
        return HttpResponse.json({ sessions: [], more: false })
      }),
      http.post(PATH, ({ request }) => {
        seen.push(request.headers.get('X-ScadBuddy-Request'))
        return HttpResponse.json({ workflow_id: 'fleet-continue-all', sessions: 0 })
      }),
    )
    await readSessions(5)
    await continueFleet({ all: true })
    expect(seen).toEqual(['1', '1'])
  })
})

describe('a read refused because of who asks (#9430)', () => {
  const refuse = (status: number, reason: string) =>
    server.use(http.get('/fleet/api/sessions', () => HttpResponse.json({ status, detail: 'refused', reason }, { status, headers: PROBLEM })))

  it('is a sign-in error for core’s problem+json 403 not_a_person and the gate’s 401 signed_out', async () => {
    for (const [status, reason] of [
      [403, 'not_a_person'],
      [401, 'signed_out'],
    ] as const) {
      refuse(status, reason)
      const error = await readSessions(5).catch((cause: unknown) => cause)
      expect(error).toBeInstanceOf(FleetSignInError)
      expect((error as FleetSignInError).reason).toBe(reason)
    }
  })

  it('stays a read error with its detail for any other 403', async () => {
    refuse(403, 'no_request_header')
    const error = await readSessions(5).catch((cause: unknown) => cause)
    expect(error).toBeInstanceOf(FleetReadError)
    expect((error as FleetReadError).message).toBe('refused')
  })
})

describe('trimSummary', () => {
  it('trims exactly what Go’s strings.TrimSpace trims', () => {
    const goSpace = '\t\n\v\f\r \u0085\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000'
    expect(trimSummary(`${goSpace}a b${goSpace}`)).toBe('a b')
    // No space to Go: U+FEFF (JavaScript's trim() takes it), U+001C to U+001F (Python's strip() takes them), U+200B.
    for (const kept of ['\ufeff', '\u001c', '\u001f', '\u200b']) expect(trimSummary(`${kept}a${kept}`)).toBe(`${kept}a${kept}`)
    expect(trimSummary(' \u0085 ')).toBe('')
  })
})
