import { http, HttpResponse } from 'msw'
import { setupServer } from 'msw/node'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { tiersUpTo } from '../src/auth/principal.js'
import { ALL_TOOLS } from '../src/tools/index.js'
import { ToolError, type Tool, type ToolContext } from '../src/tools/registry.js'
import { BACKEND, firstText, services } from './helpers/mcp.js'

// #8778 Task 4: the receive scan tools call Go core's receive-scans routes.

const server = setupServer()
beforeAll(() => server.listen({ onUnhandledFrame: 'error' }))
afterEach(() => server.resetHandlers())
afterAll(() => server.close())

const INVOICE = 'ab770000-0000-4000-8000-000000008778'
const DEVICE = '0b6f3c1e-0000-4000-8000-000000008778'
const SCAN = '1c6f3c1e-0000-4000-8000-000000008778'
const RUN = '2d6f3c1e-0000-4000-8000-000000008778'
const OTHER_RUN = '3e6f3c1e-0000-4000-8000-000000008778'
const ME = 'user:https://id.test#me'

function tool(name: string): Tool {
  const t = ALL_TOOLS.find((x) => x.name === name)
  if (!t) throw new Error(`no tool ${name}`)
  return t
}

function ctx(inFlow = true): ToolContext {
  return {
    ...services(),
    principal: { id: ME, kind: 'browser', tiers: tiersUpTo('outward') },
    progress: async () => {},
    signal: new AbortController().signal,
    ...(inFlow ? { flowTurn: { run_id: RUN, call_id: 'call-1' } } : {}),
  }
}

const START = `${BACKEND}/api/v1/inventory/invoices/${INVOICE}/receive-scans`
const GET = `${BACKEND}/api/v1/inventory/receive-scans/${SCAN}`
const STARTED = { scan_id: SCAN, call_id: 'c1', mode: 'draft', expected: 3 }
const caught = (p: Promise<unknown>) => p.catch((e: unknown) => e) as Promise<ToolError>

describe('receive_scan_start', () => {
  it('takes the run id from the call, never from the input', async () => {
    const bodies: unknown[] = []
    server.use(
      http.post(START, async ({ request }) => {
        bodies.push(await request.json())
        return HttpResponse.json(STARTED, { status: 201 })
      }),
    )
    const t = tool('receive_scan_start')
    expect(t.risk).toBe('write')
    expect(t.routes).toEqual([])
    const answer = firstText(await t.execute({ invoice_id: INVOICE, device_id: DEVICE, timeout_s: 90, run_id: OTHER_RUN }, ctx()))
    expect(answer).toEqual(STARTED)
    expect(bodies).toEqual([{ device_id: DEVICE, run_id: RUN, timeout_s: 90, on_behalf_of: ME }])
  })

  it('refuses outside a flow run', async () => {
    const err = await caught(tool('receive_scan_start').execute({ invoice_id: INVOICE, device_id: DEVICE }, ctx(false)))
    expect(err).toBeInstanceOf(ToolError)
    expect(err.message).toContain('flow run')
  })

  it("names the route's reason", async () => {
    server.use(http.post(START, () => HttpResponse.json({ detail: 'no claim', code: 'not_claimed', reason: 'not_claimed' }, { status: 409 })))
    const err = await caught(tool('receive_scan_start').execute({ invoice_id: INVOICE, device_id: DEVICE }, ctx()))
    expect(err).toBeInstanceOf(ToolError)
    expect(err.message).toContain('(HTTP 409, not_claimed)')
    expect(err.problem).toBe('not_claimed')
  })

  it('says the area is off on a 404 with no reason', async () => {
    server.use(http.post(START, () => HttpResponse.json({ detail: 'Not Found' }, { status: 404 })))
    const err = await caught(tool('receive_scan_start').execute({ invoice_id: INVOICE, device_id: DEVICE }, ctx()))
    expect(err).toBeInstanceOf(ToolError)
    expect(err.message).toContain('receive-scans')
  })
})

describe('receive_scan_get', () => {
  const VIEW = {
    scan: { id: SCAN, invoice_id: INVOICE, mode: 'draft', state: 'scanning', call_outcome: null, call_error: null, repeats: 0, partials: 0, not_bambu: 0 },
    tally: { matched: 1, expected: 3 },
    reads: [],
  }

  it('passes wait_s and answers the view', async () => {
    const seen: URL[] = []
    server.use(
      http.get(GET, ({ request }) => {
        seen.push(new URL(request.url))
        return HttpResponse.json(VIEW)
      }),
    )
    const t = tool('receive_scan_get')
    expect(t.risk).toBe('read')
    expect(t.routes).toEqual([])
    expect(firstText(await t.execute({ scan_id: SCAN, wait_s: 30 }, ctx()))).toEqual(VIEW)
    expect(seen[0]?.searchParams.get('wait_s')).toBe('30')
    expect(seen[0]?.searchParams.get('on_behalf_of')).toBe(ME)
    await t.execute({ scan_id: SCAN }, ctx())
    expect(seen[1]?.searchParams.has('wait_s')).toBe(false)
  })

  it('caps wait_s at 100', () => {
    const t = tool('receive_scan_get')
    expect(() => t.parse({ scan_id: SCAN, wait_s: 100 })).not.toThrow()
    expect(() => t.parse({ scan_id: SCAN, wait_s: 101 })).toThrow()
  })
})
