import { http, HttpResponse } from 'msw'
import { setupServer } from 'msw/node'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { tiersUpTo } from '../src/auth/principal.js'
import { ALL_TOOLS } from '../src/tools/index.js'
import { ToolError, type Tool, type ToolContext } from '../src/tools/registry.js'
import { BACKEND, firstText, services } from './helpers/mcp.js'

// #6273: search_slicer_settings calls Go core's settings catalogue.

const server = setupServer()
beforeAll(() => server.listen({ onUnhandledFrame: 'error' }))
afterEach(() => server.resetHandlers())
afterAll(() => server.close())

const ROUTE = `${BACKEND}/api/v1/print/settings-catalogue`

function tool(): Tool {
  const t = ALL_TOOLS.find((x) => x.name === 'search_slicer_settings')
  if (!t) throw new Error('no search_slicer_settings')
  return t
}

function ctx(): ToolContext {
  return {
    ...services(),
    principal: { id: 'user:https://id.test#me', kind: 'browser', tiers: tiersUpTo('read') },
    progress: async () => {},
    signal: new AbortController().signal,
  }
}

const PRINT_SEQUENCE = {
  key: 'print_sequence',
  label: 'Print sequence',
  tooltip: 'Print sequence, layer by layer or object by object',
  type: 'enum',
  unit: null,
  min: null,
  max: null,
  enum_values: ['by layer', 'by object'],
  enum_labels: ['By layer', 'By object'],
  mode: 'simple',
  page: 'Others',
  group: 'Special mode',
  order: 259,
  wiki: 'sequent-print',
  scope: 'print',
}
const ANSWER = { version: '02.09.02.62', source: 'https://github.com/bambulab/BambuStudio/tree/v02.09.02.62', total: 1, items: [PRINT_SEQUENCE] }

describe('search_slicer_settings', () => {
  it('is a read tool with no Python route', () => {
    expect(tool().risk).toBe('read')
    expect(tool().routes).toEqual([])
  })

  it('passes the query, section, scope and limit, and answers the catalogue as it came', async () => {
    const asked: URLSearchParams[] = []
    server.use(
      http.get(ROUTE, ({ request }) => {
        asked.push(new URL(request.url).searchParams)
        return HttpResponse.json(ANSWER)
      }),
    )
    const answer = firstText(await tool().execute({ query: 'print sequence', section: 'Others', scope: 'process', limit: 5 }, ctx()))
    expect(answer).toEqual(ANSWER)
    expect(Object.fromEntries(asked[0]!)).toEqual({ q: 'print sequence', section: 'Others', scope: 'process', limit: '5' })
  })

  it('asks for 20 settings when no limit is given', async () => {
    let limit: string | null = null
    server.use(
      http.get(ROUTE, ({ request }) => {
        limit = new URL(request.url).searchParams.get('limit')
        return HttpResponse.json({ ...ANSWER, items: [] })
      }),
    )
    await tool().execute({}, ctx())
    expect(limit).toBe('20')
  })

  it('says the area is off on a 404 with no reason', async () => {
    server.use(http.get(ROUTE, () => HttpResponse.json({ detail: 'Not Found' }, { status: 404 })))
    const err = (await tool().execute({ query: 'wall' }, ctx()).catch((e: unknown) => e)) as ToolError
    expect(err).toBeInstanceOf(ToolError)
    expect(err.message).toContain('core area settings-catalogue')
  })

  it("names the route's refusal", async () => {
    server.use(
      http.get(ROUTE, () =>
        HttpResponse.json({ detail: 'the request did not match the expected shape', errors: [{ loc: ['query', 'q'], msg: 'q is at most 200 characters' }] }, { status: 422 }),
      ),
    )
    await expect(tool().execute({ query: 'wall' }, ctx())).rejects.toBeInstanceOf(ToolError)
  })

  it('refuses a limit over its cap before any call', async () => {
    await expect(async () => tool().execute({ limit: 101 }, ctx())).rejects.toThrow()
  })
})
