import { http, HttpResponse } from 'msw'
import { setupServer } from 'msw/node'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { tiersUpTo } from '../src/auth/principal.js'
import { ALL_TOOLS } from '../src/tools/index.js'
import { ToolError, type Tool, type ToolContext } from '../src/tools/registry.js'
import { BACKEND, firstText, services } from './helpers/mcp.js'

// #10737: trace_search, trace_get and log_search call Go core's area observability.

const server = setupServer()
beforeAll(() => server.listen({ onUnhandledFrame: 'error' }))
afterEach(() => server.resetHandlers())
afterAll(() => server.close())

const ROUTES = `${BACKEND}/api/v1/observability`

function tool(name: string): Tool {
  const t = ALL_TOOLS.find((x) => x.name === name)
  if (!t) throw new Error(`no ${name}`)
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

const SEARCH = { traces: [], query: '{ }', since: '2026-12-21T11:00:00Z', until: '2026-12-21T12:00:00Z', more: false }

describe('observability tools', () => {
  it('are read tools with no Python route', () => {
    for (const name of ['trace_search', 'trace_get', 'log_search']) {
      expect(tool(name).risk).toBe('read')
      expect(tool(name).routes).toEqual([])
    }
  })

  it('trace_search passes each filter, an attribute once per filter, and answers the search as it came', async () => {
    const asked: URLSearchParams[] = []
    server.use(
      http.get(`${ROUTES}/traces`, ({ request }) => {
        asked.push(new URL(request.url).searchParams)
        return HttpResponse.json(SEARCH)
      }),
    )
    const answer = firstText(
      await tool('trace_search').execute(
        {
          service: 'scadbuddy-core',
          name: 'pgxpool.acquire',
          status: 'error',
          min_duration_ms: 250,
          attributes: ['http.response.status_code=503', 'resource.k8s.pod.name=p'],
          since: '30m',
          limit: 5,
        },
        ctx(),
      ),
    )
    expect(answer).toEqual(SEARCH)
    const q = asked[0]!
    expect(q.getAll('attribute')).toEqual(['http.response.status_code=503', 'resource.k8s.pod.name=p'])
    expect(Object.fromEntries([...q].filter(([k]) => k !== 'attribute'))).toEqual({
      service: 'scadbuddy-core',
      name: 'pgxpool.acquire',
      status: 'error',
      min_duration_ms: '250',
      since: '30m',
      limit: '5',
    })
  })

  it('trace_get reads one trace by its id', async () => {
    const trace = { trace_id: '0'.repeat(29) + 'abc', spans: [], hidden_spans: 0, cut_spans: 0 }
    server.use(http.get(`${ROUTES}/traces/abc`, () => HttpResponse.json(trace)))
    expect(firstText(await tool('trace_get').execute({ trace_id: 'abc' }, ctx()))).toEqual(trace)
  })

  it('log_search passes each filter', async () => {
    let asked: URLSearchParams | undefined
    server.use(
      http.get(`${ROUTES}/logs`, ({ request }) => {
        asked = new URL(request.url).searchParams
        return HttpResponse.json({ lines: [], query: '{}', since: '', until: '', more: false })
      }),
    )
    await tool('log_search').execute({ service: 'scadbuddy-api', level: 'error', contains: 'timed out', trace_id: 'd305', limit: 3 }, ctx())
    expect(Object.fromEntries(asked!)).toEqual({ service: 'scadbuddy-api', level: 'error', contains: 'timed out', trace_id: 'd305', limit: '3' })
  })

  it('says the area is off on a 404 with no reason', async () => {
    server.use(http.get(`${ROUTES}/logs`, () => HttpResponse.json({ detail: 'Not Found' }, { status: 404 })))
    const err = (await tool('log_search').execute({}, ctx()).catch((e: unknown) => e)) as ToolError
    expect(err).toBeInstanceOf(ToolError)
    expect(err.message).toContain('core area observability')
  })

  it("names core's own refusal", async () => {
    server.use(
      http.get(`${ROUTES}/traces/abc`, () =>
        HttpResponse.json({ detail: "No trace of ScadBuddy's has this id.", reason: 'trace_not_found' }, { status: 404 }),
      ),
    )
    const err = (await tool('trace_get').execute({ trace_id: 'abc' }, ctx()).catch((e: unknown) => e)) as ToolError
    expect(err).toBeInstanceOf(ToolError)
    expect(err.message).not.toContain('core area observability')
  })

  it('refuses a service outside ScadBuddy and an attribute with no key before any call', async () => {
    await expect(async () => tool('trace_search').execute({ service: 'bambuddy' }, ctx())).rejects.toThrow()
    await expect(async () => tool('trace_search').execute({ attributes: ['=x'] }, ctx())).rejects.toThrow()
    await expect(async () => tool('log_search').execute({ limit: 1001 }, ctx())).rejects.toThrow()
  })
})
