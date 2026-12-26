import { http, HttpResponse } from 'msw'
import { setupServer } from 'msw/node'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { tiersUpTo, type Tier } from '../src/auth/principal.js'
import { needsPersonsApproval, pinnedOutward, UNREDACTABLE } from '../src/tools/pinnedOutward.js'
import { fleetReadTools } from '../src/tools/fleetReads.js'
import { ALL_TOOLS } from '../src/tools/index.js'
import type { OutwardActions } from '../src/tools/pending.js'
import type { ToolContext } from '../src/tools/registry.js'
import { BACKEND, firstText, services } from './helpers/mcp.js'

// #11773: the reads of a fleet session name their caller, and take no assistant session.

const server = setupServer()
beforeAll(() => server.listen({ onUnhandledFrame: 'error' }))
afterEach(() => server.resetHandlers())
afterAll(() => server.close())

const FLEET = `${BACKEND}/api/v1/internal/crud/agent/fleet`
const SESSION = '1c6f3c1e-0000-4000-8000-000000011773'
const ME = 'token:42'
const ctx = (max: Tier = 'outward'): ToolContext => ({
  ...services(),
  principal: { id: ME, kind: 'bearer', tiers: tiersUpTo(max) },
  progress: async () => {},
  signal: new AbortController().signal,
})
const READS: [string, Record<string, unknown>, string][] = [
  ['fleet_ended_sessions', { archived: true }, '/ended-sessions?archived=true&limit=20'],
  ['fleet_session_events', { session_id: SESSION, before: 'end' }, `/sessions/${SESSION}/events?before=end&limit=20`],
  ['fleet_session_touches', { session_id: SESSION }, `/sessions/${SESSION}/touches?`],
  ['fleet_session_edits', { session_id: SESSION, file: 'a.go' }, `/sessions/${SESSION}/edits?file=a.go`],
  ['fleet_session_files', { session_id: SESSION }, `/sessions/${SESSION}/files?`],
  ['fleet_session_file_read', { session_id: SESSION, path: 'uploads/a.txt', offset: 5 }, `/sessions/${SESSION}/file?path=uploads%2Fa.txt&offset=5`],
  ['fleet_session_chats', { session_id: SESSION }, `/sessions/${SESSION}/chats?`],
  ['fleet_session_chat', { session_id: SESSION, direct: true }, `/sessions/${SESSION}/chat?direct=true&limit=20`],
]
const tool = (name: string) => ALL_TOOLS.find((t) => t.name === name)!

describe('the reads of a fleet session', () => {
  it('are each here', () => {
    expect(READS.map(([name]) => name).sort()).toEqual(fleetReadTools.map((t) => t.name).sort())
  })

  it.each(READS)('%s names its caller and passes its input', async (name, input, path) => {
    let asked = ''
    server.use(
      http.get(`${FLEET}/*`, ({ request }) => {
        asked = request.url
        return HttpResponse.json({ ok: 1 })
      }),
    )
    expect(firstText(await tool(name).execute(input, ctx()))).toEqual({ ok: 1 })
    const [want, got] = [new URL(`${FLEET}${path}`), new URL(asked)]
    expect(got.pathname).toBe(want.pathname)
    expect(Object.fromEntries(got.searchParams)).toEqual({ ...Object.fromEntries(want.searchParams), on_behalf_of: ME })
  })

  it.each(READS)('%s asks nothing for an assistant session, a lower tier or a caller who is not signed in', async (name, input) => {
    const refused: [Partial<ToolContext>, RegExp][] = [
      [{ gate: 'harness' }, /assistant session/],
      [{ gate: 'workflow' }, /assistant session/],
      [{ session: 's1' }, /assistant session/],
      [{ principal: ctx('write').principal }, /outward tier/],
      [{ principal: { ...ctx().principal, id: 'browser' } }, /sign in/],
    ]
    for (const [inside, why] of refused) {
      await expect(async () => tool(name).execute(input, { ...ctx(), ...inside })).rejects.toThrow(why)
    }
  })

  it('filter by no word', () => {
    for (const t of fleetReadTools) expect(Object.keys(t.shape), t.name).not.toContain('q')
  })

  it('says which caller a person has to allow', async () => {
    server.use(http.get(`${FLEET}/*`, () => HttpResponse.json({ reason: 'not_granted' }, { status: 403 })))
    await expect(async () => tool('fleet_session_files').execute({ session_id: SESSION }, ctx())).rejects.toThrow(/token:42 search and read .*search-readers/)
  })

  // #11815: `unredacted` makes the call outward by its input, so a person approves it.
  const ACTION: (typeof READS)[number] = ['fleet_action_get', { action_id: SESSION }, `/actions/${SESSION}`]
  it.each([...READS, ACTION])('%s shows credentials only once a person approved the call', async (name, input) => {
    const asks: URL[] = []
    server.use(
      http.get(`${FLEET}/*`, ({ request }) => {
        asks.push(new URL(request.url))
        return HttpResponse.json({ ok: 1 })
      }),
    )
    const shown = { ...input, unredacted: true }
    expect(pinnedOutward(name, shown) && needsPersonsApproval(`mcp__scadbuddy__${name}`, shown)).toBe(true)
    expect(pinnedOutward(name, { ...input, unredacted: 'yes' })).toBe(true)
    expect(pinnedOutward(name, input) || pinnedOutward(name, { ...input, unredacted: false })).toBe(false)
    expect(UNREDACTABLE.has(name)).toBe(true)
    const approvalId = '1c6f3c1e-0000-4000-8000-000000011837'
    for (const not of [{ approvalId }, { approvalId, approvedByPerson: false }, { approvedByPerson: true }]) {
      await expect(async () => tool(name).execute(shown, { ...ctx(), ...not })).rejects.toThrow(/person's own approval/)
    }
    expect(asks).toEqual([])
    await tool(name).execute(shown, { ...ctx(), approvedByPerson: true, approvalId })
    expect([asks[0]!.searchParams.get('approval'), asks[0]!.searchParams.has('unredacted')]).toEqual([approvalId, false])
    // #11978: core makes the approved input again from the request, so all of it is there, under its own names.
    const { session_id, action_id, ...rest } = tool(name).parse(input)
    const sent = [...asks[0]!.searchParams].filter(([key]) => !['approval', 'on_behalf_of', 'asked_by_kind', 'asked_by_id'].includes(key))
    expect(Object.fromEntries(sent)).toEqual(Object.fromEntries(Object.entries(rest).map(([key, value]) => [key, String(value)])))
    expect(asks[0]!.pathname).toContain(String(session_id ?? action_id ?? '/ended-sessions'))
  })

  // #11837: core checks who gave that approval, so confirm_action hands on its id.
  it('sends core the approval that confirm_action used up', async () => {
    const id = '1c6f3c1e-0000-4000-8000-000000011837'
    let asked = ''
    server.use(
      http.get(`${FLEET}/*`, ({ request }) => {
        asked = request.url
        return HttpResponse.json({ ok: 1 })
      }),
    )
    const args = { session_id: SESSION, unredacted: true }
    const action = { id, tool: 'fleet_session_files', summary: 's', expiresAt: new Date(Date.now() + 60_000) }
    const pending: OutwardActions = {
      prepare: async () => action,
      list: async () => [action],
      find: async () => action,
      claim: async () => ({ status: 'approved', action, byPerson: true }),
    }
    const answer = await tool('confirm_action').execute({ pending_action_id: id, arguments: args }, { ...ctx(), pending, lookup: tool })
    expect(answer.isError).toBeFalsy()
    expect(new URL(asked).searchParams.get('approval')).toBe(id)
  })

  it('names in the pin each tool that takes `unredacted`', () => {
    expect(ALL_TOOLS.filter((t) => 'unredacted' in t.shape).map((t) => t.name).sort()).toEqual([...UNREDACTABLE].sort())
  })
})
