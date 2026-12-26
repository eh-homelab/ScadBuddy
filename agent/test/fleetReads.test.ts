import { readFileSync } from 'node:fs'
import { http, HttpResponse } from 'msw'
import { setupServer } from 'msw/node'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { inputHash } from '../src/approvals/service.js'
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
const ctx = (max: Tier = 'outward'): ToolContext => ({
  ...services(),
  principal: { id: ME, kind: 'bearer', tiers: tiersUpTo(max) },
  progress: async () => {},
  signal: new AbortController().signal,
})
type ApprovedRead = { tool: string; args: Record<string, unknown>; request: string; hash: string }
const APPROVED = JSON.parse(readFileSync(`${import.meta.dirname}/../../test-fixtures/fleet/approved-reads.json`, 'utf8')) as {
  asker: string
  hash_key_hex: string
  cases: ApprovedRead[]
}
const ME = APPROVED.asker
const READS = APPROVED.cases.filter((read) => read.tool !== 'fleet_action_get')
/** A request without its approval, whatever the order of its parameters. */
const parts = (url: URL) => ({ path: url.pathname, query: Object.fromEntries([...url.searchParams].filter(([key]) => key !== 'approval')) })
const tool = (name: string) => ALL_TOOLS.find((t) => t.name === name)!

describe('the reads of a fleet session', () => {
  it('are each here', () => {
    expect([...new Set(READS.map((read) => read.tool))].sort()).toEqual(fleetReadTools.map((t) => t.name).sort())
  })

  it.each(READS)('$tool names its caller and passes its input: $request', async ({ tool: name, args, request: want }) => {
    let asked = ''
    server.use(
      http.get(`${FLEET}/*`, ({ request }) => {
        asked = request.url
        return HttpResponse.json({ ok: 1 })
      }),
    )
    expect(firstText(await tool(name).execute(args, ctx()))).toEqual({ ok: 1 })
    expect(parts(new URL(asked))).toEqual(parts(new URL(`${FLEET}${want}`)))
  })

  it.each(READS)('$tool asks nothing for an assistant session, a lower tier or a caller who is not signed in: $request', async ({ tool: name, args }) => {
    const refused: [Partial<ToolContext>, RegExp][] = [
      [{ gate: 'harness' }, /assistant session/],
      [{ gate: 'workflow' }, /assistant session/],
      [{ session: 's1' }, /assistant session/],
      [{ principal: ctx('write').principal }, /outward tier/],
      [{ principal: { ...ctx().principal, id: 'browser' } }, /sign in/],
    ]
    for (const [inside, why] of refused) {
      await expect(async () => tool(name).execute(args, { ...ctx(), ...inside })).rejects.toThrow(why)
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
  it.each(APPROVED.cases)('$tool shows credentials only once a person approved the call: $request', async ({ tool: name, args, request: want, hash }) => {
    const asks: URL[] = []
    server.use(
      http.get(`${FLEET}/*`, ({ request }) => {
        asks.push(new URL(request.url))
        return HttpResponse.json({ ok: 1 })
      }),
    )
    const shown = { ...args, unredacted: true }
    expect(pinnedOutward(name, shown) && needsPersonsApproval(`mcp__scadbuddy__${name}`, shown)).toBe(true)
    expect(pinnedOutward(name, { ...args, unredacted: 'yes' })).toBe(true)
    expect(pinnedOutward(name, args) || pinnedOutward(name, { ...args, unredacted: false })).toBe(false)
    expect(UNREDACTABLE.has(name)).toBe(true)
    const approvalId = '1c6f3c1e-0000-4000-8000-000000011837'
    for (const not of [{ approvalId }, { approvalId, approvedByPerson: false }, { approvedByPerson: true }]) {
      await expect(async () => tool(name).execute(shown, { ...ctx(), ...not })).rejects.toThrow(/person's own approval/)
    }
    expect(asks).toEqual([])
    await tool(name).execute(shown, { ...ctx(), approvedByPerson: true, approvalId })
    expect(asks[0]!.searchParams.get('approval')).toBe(approvalId)
    // #11978: core makes the hash of the approved input again from the request. Its test takes the same request and hash.
    expect(parts(asks[0]!)).toEqual(parts(new URL(`${FLEET}${want}`)))
    expect(inputHash(Buffer.from(APPROVED.hash_key_hex, 'hex'), name, tool(name).parse(shown))).toBe(hash)
  })

  it('are each held to core with every argument they take', () => {
    for (const name of UNREDACTABLE) {
      const given = APPROVED.cases.filter((read) => read.tool === name).flatMap((read) => Object.keys(read.args))
      expect([...new Set([...given, 'unredacted'])].sort(), name).toEqual(Object.keys(tool(name).shape).sort())
    }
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
