import { http, HttpResponse } from 'msw'
import { setupServer } from 'msw/node'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { tiersUpTo, type Tier } from '../src/auth/principal.js'
import { ALL_TOOLS } from '../src/tools/index.js'
import type { ToolContext } from '../src/tools/registry.js'
import { BACKEND, firstText, services } from './helpers/mcp.js'

// #8632: fleet_transcripts_search calls Go core's search of the fleet's transcripts.

const server = setupServer()
beforeAll(() => server.listen({ onUnhandledFrame: 'error' }))
afterEach(() => server.resetHandlers())
afterAll(() => server.close())

const URL_ = `${BACKEND}/api/v1/fleet/transcripts/search`
const tool = ALL_TOOLS.find((t) => t.name === 'fleet_transcripts_search')!

const ctx = (max: Tier = 'outward'): ToolContext => ({
  ...services(),
  principal: { id: 'user:https://id.test#me', kind: 'browser', tiers: tiersUpTo(max) },
  progress: async () => {},
  signal: new AbortController().signal,
})

describe('fleet_transcripts_search', () => {
  it('passes the query and its filters, and answers the search as it came', async () => {
    const answer = { matches: [], next: null, waiting_chunks: 3, failed_chunks: 0 }
    let asked: Record<string, string> = {}
    server.use(
      http.get(URL_, ({ request }) => {
        asked = Object.fromEntries(new URL(request.url).searchParams)
        return HttpResponse.json(answer)
      }),
    )
    const got = await tool.execute({ query: ' "exit code 7" files.go ', kind: 'tool_result', limit: 5 }, ctx())
    expect(asked).toEqual({ q: '"exit code 7" files.go', on_behalf_of: 'user:https://id.test#me', kind: 'tool_result', limit: '5' })
    expect(firstText(got)).toEqual(answer)
  })

  it('asks nothing for a caller below the outward tier', async () => {
    await expect(async () => tool.execute({ query: 'x' }, ctx('write'))).rejects.toThrow(/outward tier/)
  })

  it('asks nothing for a caller who is not signed in', async () => {
    const browser = { ...ctx(), principal: { ...ctx().principal, id: 'browser' } }
    await expect(async () => tool.execute({ query: 'x' }, browser)).rejects.toThrow(/sign in/)
  })

  it('asks nothing in an assistant session, whose turn another caller may have written', async () => {
    for (const inSession of [{ gate: 'harness' }, { gate: 'workflow' }, { session: 's1' }] as const) {
      await expect(async () => tool.execute({ query: 'x' }, { ...ctx(), ...inSession })).rejects.toThrow(/assistant session/)
    }
  })

  it('says so when the server has no search', async () => {
    server.use(http.get(URL_, () => HttpResponse.json({ detail: 'Not Found' }, { status: 404 })))
    await expect(async () => tool.execute({ query: 'x' }, ctx())).rejects.toThrow(/does not serve the search/)
  })

  it('names the caller that a person has to allow', async () => {
    server.use(http.get(URL_, () => HttpResponse.json({ reason: 'not_granted' }, { status: 403 })))
    await expect(async () => tool.execute({ query: 'x' }, ctx())).rejects.toThrow(/user:https:\/\/id\.test#me search and read .*search-readers/)
  })
})
