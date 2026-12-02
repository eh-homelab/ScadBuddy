import { http, HttpResponse } from 'msw'
import { setupServer } from 'msw/node'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { tiersUpTo } from '../src/auth/principal.js'
import { ALL_TOOLS } from '../src/tools/index.js'
import { runTool, type Tool, type ToolContext } from '../src/tools/registry.js'
import { BACKEND, firstText, services } from './helpers/mcp.js'

// #9484: the label printer tools, over Python's labels file and core's label-printing routes.

const server = setupServer()
beforeAll(() => server.listen({ onUnhandledFrame: 'error' }))
afterEach(() => server.resetHandlers())
afterAll(() => server.close())

const SPOOL = '0b6f3c1e-0000-4000-8000-000000009484'
const ITEM = '1c6f3c1e-0000-4000-8000-000000009484'
const PDF = new TextEncoder().encode('%PDF-1.7 labels')

function tool(name: string): Tool {
  const t = ALL_TOOLS.find((x) => x.name === name)
  if (!t) throw new Error(`no tool ${name}`)
  return t
}

function ctx(): ToolContext {
  return {
    ...services(),
    principal: { id: 'user:https://id.test#me', kind: 'browser', tiers: tiersUpTo('outward') },
    progress: async () => {},
    signal: new AbortController().signal,
    // A flow run's activity: its own approval has passed.
    gate: 'workflow',
  }
}

describe('label printing tools (#9484)', () => {
  it('label_print is outward and label_queues is not', () => {
    expect(tool('label_print').risk).toBe('outward')
    expect(tool('label_queues').risk).toBe('read')
  })

  it('label_queues lists the queues', async () => {
    const queues = [{ name: 'zebra', info: 'Zebra', accepting: true }]
    server.use(http.get(`${BACKEND}/api/v1/label-printing/queues`, () => HttpResponse.json({ queues })))
    expect(firstText(await runTool(tool('label_queues'), {}, ctx()))).toEqual({ queues })
  })

  it('label_print sends the PDF it got to the queue, with the print options', async () => {
    let asked: unknown = null
    let printed: { query: string; type: string | null; bytes: Uint8Array } | null = null
    server.use(
      http.post(`${BACKEND}/api/v1/filament/labels`, async ({ request }) => {
        asked = await request.json()
        return new HttpResponse(PDF, { headers: { 'Content-Type': 'application/pdf' } })
      }),
      http.post(`${BACKEND}/api/v1/label-printing/queues/zebra/jobs`, async ({ request }) => {
        printed = { query: new URL(request.url).search, type: request.headers.get('content-type'), bytes: new Uint8Array(await request.arrayBuffer()) }
        return HttpResponse.json({ queue: 'zebra', job_id: 7, job_state: 'pending', job_state_reasons: [] }, { status: 202 })
      }),
    )
    const out = await runTool(tool('label_print'), { queue: 'zebra', spool_ids: [SPOOL], item_ids: [ITEM], copies: 2, darkness: 20, media_type: 'Thermal' }, ctx())
    expect(out.isError).toBeFalsy()
    expect(firstText(out)).toEqual({ job_id: 7, queue: 'zebra', labels: 4 })
    expect(asked).toEqual({ spool_ids: [SPOOL, SPOOL], item_ids: [ITEM, ITEM], format: 'pdf' })
    expect(printed!.type).toBe('application/pdf')
    expect(new TextDecoder().decode(printed!.bytes)).toBe('%PDF-1.7 labels')
    expect(new URLSearchParams(printed!.query).get('darkness')).toBe('20')
    expect(new URLSearchParams(printed!.query).get('media_type')).toBe('Thermal')
  })

  it('refuses with no ids or more than 100 labels', async () => {
    const none = await runTool(tool('label_print'), { queue: 'zebra' }, ctx())
    expect(none.isError).toBe(true)
    const many = await runTool(tool('label_print'), { queue: 'zebra', spool_ids: [SPOOL], copies: 101 }, ctx())
    expect(many.isError).toBe(true)
    const ids = Array.from({ length: 51 }, () => SPOOL)
    const doubled = await runTool(tool('label_print'), { queue: 'zebra', spool_ids: ids, copies: 2 }, ctx())
    expect(doubled.isError).toBe(true)
    expect(JSON.stringify(doubled.content)).toContain('100')
  })

  it("a PDF over 8 MiB fails with the route's reason", async () => {
    server.use(
      http.post(`${BACKEND}/api/v1/filament/labels`, () => new HttpResponse(PDF, { headers: { 'Content-Type': 'application/pdf' } })),
      http.post(`${BACKEND}/api/v1/label-printing/queues/zebra/jobs`, () =>
        HttpResponse.json({ title: 'Payload Too Large', status: 413, detail: 'A label PDF is at most 8 MiB.', reason: 'label_too_large' }, { status: 413, headers: { 'Content-Type': 'application/problem+json' } }),
      ),
    )
    const out = await runTool(tool('label_print'), { queue: 'zebra', spool_ids: [SPOOL] }, ctx())
    expect(out.isError).toBe(true)
    expect(JSON.stringify(out.content)).toContain('label_too_large')
    expect(JSON.stringify(out.content)).toContain('A label PDF is at most 8 MiB.')
  })
})
