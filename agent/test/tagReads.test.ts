import { http, HttpResponse } from 'msw'
import { setupServer } from 'msw/node'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { tiersUpTo } from '../src/auth/principal.js'
import { ALL_TOOLS } from '../src/tools/index.js'
import type { Tool, ToolContext } from '../src/tools/registry.js'
import { BACKEND, firstText, services } from './helpers/mcp.js'

// #8271: filament_tag_reads, a tag's read history (Go's area filament-tag-reads).

const server = setupServer()
beforeAll(() => server.listen({ onUnhandledFrame: 'error' }))
afterEach(() => server.resetHandlers())
afterAll(() => server.close())

const TAG = '8d6f3c1e-0000-4000-8000-0000000061a1'
const READ = '8d6f3c1e-0000-4000-8000-0000000061b2'
const ROW = {
  id: READ,
  tag_id: TAG,
  at: '2026-12-02T10:00:00Z',
  source: 'phone',
  actor: 'ann',
  uid: '04AABBCCDDEEFF',
  tray_uuid: null,
  tag_type: null,
  records: [],
  dump_key: null,
  image: { key: `scan_image-${'a'.repeat(64)}`, media_type: 'image/jpeg' },
  location: { lat: 51.5, lon: -0.12, accuracy_m: 8, at: '2026-12-02T10:00:00Z' },
  withheld: false,
  device_read_id: null,
  printer_id: null,
  ams_id: null,
  tray_id: null,
  job_id: null,
}

function tool(): Tool {
  const t = ALL_TOOLS.find((x) => x.name === 'filament_tag_reads')
  if (!t) throw new Error('no tool filament_tag_reads')
  return t
}

function ctx(): ToolContext {
  return {
    ...services(),
    principal: { id: 'test', kind: 'browser', tiers: tiersUpTo('read') },
    progress: async () => {},
    signal: new AbortController().signal,
  }
}

describe('filament_tag_reads', () => {
  it('is read tier and never gated', () => {
    expect(tool().risk).toBe('read')
    expect(tool().gated).toBe(false)
  })

  it("lists a tag's reads, newest first, a page at a time", async () => {
    const queries: string[] = []
    server.use(
      http.get(`${BACKEND}/api/v1/filament/tags/${TAG}/reads`, ({ request }) => {
        queries.push(new URL(request.url).search)
        return HttpResponse.json({ reads: [ROW] })
      }),
    )
    expect(firstText(await tool().execute({ tag_id: TAG }, ctx()))).toEqual({ reads: [ROW] })
    await tool().execute({ tag_id: TAG, limit: 5, before: READ }, ctx())
    expect(queries).toEqual(['?limit=20', `?limit=5&before=${READ}`])
  })

  it('gets one read with its decoded fields', async () => {
    const one = { ...ROW, decoded: { material_id: 'GFA17' } }
    server.use(http.get(`${BACKEND}/api/v1/filament/tag-reads/${READ}`, () => HttpResponse.json(one)))
    expect(firstText(await tool().execute({ read_id: READ }, ctx()))).toEqual(one)
  })

  it('takes a tag or a read, not both and not neither', async () => {
    await expect(tool().execute({ tag_id: TAG, read_id: READ }, ctx())).rejects.toThrow('not both')
    await expect(tool().execute({}, ctx())).rejects.toThrow('not neither')
    expect(() => tool().parse({ tag_id: TAG, limit: 201 })).toThrow()
    expect(() => tool().parse({ read_id: 'x' })).toThrow()
  })

  it("names core's code, and a server whose core does not serve the history", async () => {
    server.use(
      http.get(`${BACKEND}/api/v1/filament/tag-reads/${READ}`, () =>
        HttpResponse.json({ status: 404, detail: `no tag read ${READ}`, code: 'tag_read_not_found' }, { status: 404 }),
      ),
    )
    await expect(tool().execute({ read_id: READ }, ctx())).rejects.toMatchObject({ status: 404, problem: 'tag_read_not_found' })

    server.use(http.get(`${BACKEND}/api/v1/filament/tags/${TAG}/reads`, () => HttpResponse.json({ detail: 'Not Found' }, { status: 404 })))
    await expect(tool().execute({ tag_id: TAG }, ctx())).rejects.toThrow('core area filament-tag-reads')
  })
})
