import { createHash } from 'node:crypto'
import { http, HttpResponse } from 'msw'
import { setupServer } from 'msw/node'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { AuditLog, type AuditLogDeps } from '../src/audit/log.js'
import { tiersUpTo } from '../src/auth/principal.js'
import { TOUCHES_NOTHING } from '../src/sessions/touched.js'
import { ALL_TOOLS } from '../src/tools/index.js'
import { runTool, type Tool, type ToolContext } from '../src/tools/registry.js'
import { BACKEND, firstText, services } from './helpers/mcp.js'

// #9454: the assistant starts a session on a fleet machine through Go core's pending action.

const server = setupServer()
beforeAll(() => server.listen({ onUnhandledFrame: 'error' }))
afterEach(() => server.resetHandlers())
afterAll(() => server.close())

const FLEET = `${BACKEND}/api/v1/internal/crud/agent/fleet`
const START = '0b6f3c1e-0000-4000-8000-000000009454'
const SESSION = '1c6f3c1e-0000-4000-8000-000000009454'
const MACHINE = 'a'.repeat(64)
const DIR = '/home/me/repos/box'
const PROMPT = 'fix the flaky test'
const ME = 'user:https://id.test#me'

function tool(name: string): Tool {
  const t = ALL_TOOLS.find((x) => x.name === name)
  if (!t) throw new Error(`no tool ${name}`)
  return t
}

const ctx = (): ToolContext => ({
  ...services(),
  principal: { id: ME, kind: 'browser', tiers: tiersUpTo('outward') },
  progress: async () => {},
  signal: new AbortController().signal,
})

const start = (extra: Record<string, unknown> = {}) => ({
  start_id: START,
  state: 'pending_approval',
  expires_at: '2026-12-25T12:10:00Z',
  command: null,
  session_id: null,
  ...extra,
})
const command = (extra: Record<string, unknown> = {}) => ({
  id: START,
  machine_id: MACHINE,
  dir: DIR,
  tmux_session: 'fleet-0a0b0c0d',
  state: 'pending',
  reason: null,
  ...extra,
})
const machines = (...hostnames: string[]) =>
  http.get(`${FLEET}/machines`, () =>
    HttpResponse.json({
      spawn: true,
      machines: hostnames.map((hostname, i) => ({
        machine_id: String.fromCharCode(97 + i).repeat(64),
        hostname,
        os: 'linux',
        last_seen: '2026-12-25T12:00:00Z',
        live: true,
        dirs: [DIR],
      })),
    }),
  )
const refuse = (status: number, reason: string) =>
  HttpResponse.json({ detail: 'the server says why', reason }, { status })
const text = (result: { content: unknown }) => JSON.stringify(result.content)

describe('fleet session tools', () => {
  it('are registered with their tiers', () => {
    expect(tool('fleet_machines').risk).toBe('read')
    expect(tool('fleet_session_start_get').risk).toBe('read')
    expect(tool('fleet_session_start').risk).toBe('outward')
    // Core's pending action is the approval; the agent asks for no second one.
    expect(tool('fleet_session_start').gated).toBe(false)
    expect(TOUCHES_NOTHING.has('fleet_session_start')).toBe(true)
  })

  it('asks first, naming the caller, and starts with the same input once approved', async () => {
    const bodies: unknown[] = []
    server.use(
      machines('devbox', 'other'),
      http.post(`${FLEET}/session-starts`, async ({ request }) => {
        bodies.push(await request.json())
        return HttpResponse.json(start())
      }),
      http.post(`${FLEET}/session-starts/${START}/confirm`, async ({ request }) => {
        bodies.push(await request.json())
        return HttpResponse.json(start({ state: 'pending', expires_at: null, command: command() }))
      }),
    )
    const input = { machine: 'devbox', dir: DIR, prompt: PROMPT }
    const asked = await runTool(tool('fleet_session_start'), input, ctx())
    expect(asked.isError).toBeFalsy()
    expect(firstText(asked)).toMatchObject({ status: 'pending_approval', start_id: START, next: expect.stringContaining('approve') })
    const started = await runTool(tool('fleet_session_start'), { ...input, start_id: START }, ctx())
    expect(firstText(started)).toMatchObject({ status: 'pending', command_id: START, tmux_session: 'fleet-0a0b0c0d', session_id: null })
    const body = { machine_id: MACHINE, dir: DIR, prompt: PROMPT, asked_by: { kind: 'browser', id: ME, label: expect.any(String) } }
    expect(bodies).toEqual([body, body])
  })

  it('answers pending_approval while no one has decided', async () => {
    server.use(http.post(`${FLEET}/session-starts/${START}/confirm`, () => refuse(409, 'approval-pending')))
    const got = await runTool(tool('fleet_session_start'), { machine: MACHINE, dir: DIR, start_id: START }, ctx())
    expect(got.isError).toBeFalsy()
    expect(firstText(got)).toMatchObject({ status: 'pending_approval', start_id: START })
  })

  it.each([
    [403, 'assistant-not-allowed', 'person_routes_also_allow'],
    [409, 'tmux-off', 'fleet_tmux_spawn'],
    [403, 'tmux-not-allowed', 'fleet_tmux_any_person'],
    [409, 'machine-offline', 'not live'],
    [422, 'unknown-dir', 'fleet_machines'],
  ])('a refusal %i %s says what to change', async (status, reason, words) => {
    server.use(http.post(`${FLEET}/session-starts`, () => refuse(status, reason)))
    const got = await runTool(tool('fleet_session_start'), { machine: MACHINE, dir: DIR }, ctx())
    expect(got.isError).toBe(true)
    expect(text(got)).toContain(reason)
    expect(text(got)).toContain(words)
  })

  it('refuses a hostname that names no machine, or two', async () => {
    server.use(machines('devbox', 'devbox'))
    for (const [machine, words] of [['nowhere', 'no fleet machine'], ['devbox', 'more than one machine']] as const) {
      const got = await runTool(tool('fleet_session_start'), { machine, dir: DIR }, ctx())
      expect(got.isError).toBe(true)
      expect(text(got)).toContain(words)
    }
  })

  it('reads the outcome: the session once reported, or why it failed', async () => {
    let query: Record<string, string> = {}
    let answer = start({ state: 'done', command: command({ state: 'done' }), session_id: SESSION })
    server.use(
      http.get(`${FLEET}/session-starts/${START}`, ({ request }) => {
        query = Object.fromEntries(new URL(request.url).searchParams)
        return HttpResponse.json(answer)
      }),
    )
    const read = async () => firstText(await runTool(tool('fleet_session_start_get'), { start_id: START }, ctx()))
    expect(await read()).toMatchObject({ status: 'done', session_id: SESSION, next: expect.stringContaining(`/fleet/sessions/${SESSION}`) })
    expect(query).toEqual({ asked_by_kind: 'browser', asked_by_id: ME })
    answer = start({ state: 'failed', command: command({ state: 'failed', reason: 'no-claude' }) })
    expect(await read()).toMatchObject({ status: 'failed', reason: 'no-claude', next: expect.stringContaining('Claude Code was not found') })
  })

  it('keeps the prompt out of the audit log, by its length and hash only', () => {
    const audit = new AuditLog({} as AuditLogDeps)
    const sha = createHash('sha256').update(PROMPT).digest('hex')
    for (const name of ['fleet_session_start', 'mcp__scadbuddy__fleet_session_start']) {
      const kept = audit.summarise(name, { machine: 'devbox', dir: DIR, prompt: PROMPT })
      expect(kept).not.toContain('flaky')
      expect(JSON.parse(kept)).toEqual({ machine: 'devbox', dir: DIR, prompt_length: PROMPT.length, prompt_sha256: sha })
    }
    expect(audit.summarise('sessions_send', { prompt: PROMPT })).toContain('flaky')
  })
})
