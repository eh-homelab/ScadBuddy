import { http, HttpResponse } from 'msw'
import { describe, expect, it } from 'vitest'
import { server } from '../mocks/server'
import { continueFleet, readSessions, FleetAbsentError, FleetContinueTooSoonError, FleetReadError, FleetUnknownTargetError } from './fleet'

const PATH = '/fleet/api/continue'
const PROBLEM = { 'Content-Type': 'application/problem+json' }
const problem = (status: number, detail: string, headers: Record<string, string> = {}) =>
  HttpResponse.json({ status, detail }, { status, headers: { ...PROBLEM, ...headers } })
const answer = (resolver: () => Response) => server.use(http.post(PATH, resolver))

describe('continueFleet', () => {
  it('gives the sessions the fleet told', async () => {
    answer(() => HttpResponse.json({ told: [{ session_id: 's1', seq: 4 }] }))
    await expect(continueFleet({ all: true })).resolves.toEqual([{ session_id: 's1', seq: 4 }])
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

  it('takes a JSON 404 as a target the fleet does not know, with its detail', async () => {
    answer(() => problem(404, 'no machine or session has that id'))
    const error = await continueFleet({ session_id: 'gone' }).catch((cause: unknown) => cause)
    expect(error).toBeInstanceOf(FleetUnknownTargetError)
    expect((error as Error).message).toBe('no machine or session has that id')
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
        return HttpResponse.json({ told: [] })
      }),
    )
    await readSessions(5)
    await continueFleet({ all: true })
    expect(seen).toEqual(['1', '1'])
  })
})
