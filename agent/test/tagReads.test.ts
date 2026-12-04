import { http, HttpResponse } from 'msw'
import { setupServer } from 'msw/node'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { tiersUpTo } from '../src/auth/principal.js'
import { TAG_SCANS_MAX } from '../src/sessions/tagScans.js'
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
  // Core never shows a service a read's photo or place (history.go mayView).
  image: null,
  location: null,
  withheld: true,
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
    await expect(tool().execute({ tag_id: TAG, read_id: READ }, ctx())).rejects.toThrow('Give `tag_id`, `read_id` or `read_ids`')
    await expect(tool().execute({ read_id: READ, read_ids: [READ] }, ctx())).rejects.toThrow('Give `tag_id`, `read_id` or `read_ids`')
    await expect(tool().execute({}, ctx())).rejects.toThrow('Give `tag_id`, `read_id` or `read_ids`')
    expect(() => tool().parse({ tag_id: TAG, limit: 201 })).toThrow()
    expect(() => tool().parse({ read_id: 'x' })).toThrow()
  })

  it('reads the scans a message names, in order, and marks one that is gone', async () => {
    const GONE = '8d6f3c1e-0000-4000-8000-0000000061c3'
    const one = { ...ROW, tag_kind: 'bambu', bambu: true, spool: { id: TAG, number: 7 }, records: null }
    server.use(
      http.get(`${BACKEND}/api/v1/filament/tag-reads/${READ}`, () => HttpResponse.json(one)),
      http.get(`${BACKEND}/api/v1/filament/tag-reads/${GONE}`, () =>
        HttpResponse.json({ status: 404, detail: 'gone', code: 'tag_read_not_found' }, { status: 404 }),
      ),
    )
    const out = firstText(await tool().execute({ read_ids: [GONE, READ] }, ctx())) as { reads: unknown[] }
    expect(out.reads).toEqual([{ id: GONE, error: 'tag_read_not_found' }, one])
  })

  it('fails the call when one read_id answers 500, or a 404 with no code', async () => {
    const BAD = '8d6f3c1e-0000-4000-8000-0000000061c4'
    server.use(http.get(`${BACKEND}/api/v1/filament/tag-reads/${READ}`, () => HttpResponse.json(ROW)))
    server.use(http.get(`${BACKEND}/api/v1/filament/tag-reads/${BAD}`, () => HttpResponse.json({ detail: 'boom' }, { status: 500 })))
    await expect(tool().execute({ read_ids: [READ, BAD] }, ctx())).rejects.toThrow()
    server.use(http.get(`${BACKEND}/api/v1/filament/tag-reads/${BAD}`, () => HttpResponse.json({ detail: 'Not Found' }, { status: 404 })))
    await expect(tool().execute({ read_ids: [READ, BAD] }, ctx())).rejects.toThrow('core area filament-tag-reads')
  })

  it('reads a read_id once when it is repeated in another case', async () => {
    let hits = 0
    server.use(
      http.get(`${BACKEND}/api/v1/filament/tag-reads/:id`, () => {
        hits += 1
        return HttpResponse.json(ROW)
      }),
    )
    const out = firstText(await tool().execute({ read_ids: [READ, READ.toUpperCase()] }, ctx())) as { reads: unknown[] }
    expect(hits).toBe(1)
    expect(out.reads).toEqual([ROW])
  })

  it('refuses more than TAG_SCANS_MAX read ids, and none', () => {
    const ids = Array.from({ length: TAG_SCANS_MAX + 1 }, (_, i) => `8d6f3c1e-0000-4000-8000-00000000${String(i).padStart(4, '0')}`)
    expect(() => tool().parse({ read_ids: ids })).toThrow()
    expect(() => tool().parse({ read_ids: [] })).toThrow()
    expect(() => tool().parse({ read_ids: ids.slice(0, TAG_SCANS_MAX) })).not.toThrow()
  })

  it('says how to read a Bambu tag', () => {
    expect(tool().description).toContain('read it only as Bambu data')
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
