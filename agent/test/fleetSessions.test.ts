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

// #9454, #11773: the assistant acts on the fleet through Go core's pending actions.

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

const start = (extra: Record<string, unknown> = {}): Record<string, string | null> => ({
  action_id: START,
  tool: 'fleet_session_start',
  state: 'pending_approval',
  expires_at: '2026-12-25T12:10:00Z',
  result: null,
  ...extra,
})
const command = (extra: Record<string, unknown> = {}) => ({
  command_id: START,
  machine_id: MACHINE,
  dir: DIR,
  tmux_session: 'fleet-0a0b0c0d',
  state: 'pending',
  reason: null,
  new_session_id: null,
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

/** Each action, its input, and what core gets beside the tool and the asker. */
const ID = { machine: MACHINE, session_id: SESSION }
const ON = { machine_id: MACHINE, session_id: SESSION }
const DESKTOP = '0-desktop1'
const ACTIONS: [string, Record<string, unknown>, Record<string, unknown>][] = [
  ['fleet_session_start', { machine: MACHINE, dir: DIR }, { machine_id: MACHINE, dir: DIR }],
  ['fleet_session_send', { ...ID, text: PROMPT }, { ...ON, text: PROMPT }],
  ['fleet_session_adopt', { ...ID, stop_work: true }, { ...ON, stop_work: true }],
  ['fleet_session_restart', ID, ON],
  ['fleet_session_copy', ID, ON],
  ['fleet_continue', { all: true, text: PROMPT }, { all: true, text: PROMPT }],
  ['fleet_machine_rescan', { machine: MACHINE }, { machine_id: MACHINE }],
  ['fleet_session_refresh', ID, ON],
  ['fleet_session_archive', { ...ID, archived: false }, { ...ON, archived: false }],
  ['fleet_session_summary', { session_id: SESSION, text: PROMPT }, { session_id: SESSION, text: PROMPT }],
  ['fleet_desktop_look', {}, {}],
  ['fleet_desktop_type', { desktop_id: DESKTOP, text: PROMPT }, { desktop_id: DESKTOP, text: PROMPT }],
  ['fleet_desktop_press', { desktop_id: DESKTOP, keys: 'Control+l' }, { desktop_id: DESKTOP, keys: 'Control+l' }],
  ['fleet_desktop_click', { desktop_id: DESKTOP, x: 0, y: 40, clicks: 2 }, { desktop_id: DESKTOP, x: 0, y: 40, clicks: 2 }],
  ['fleet_shell_open', { machine: MACHINE }, { machine_id: MACHINE }],
  ['fleet_command_run', { machine: MACHINE, dir: DIR, command: PROMPT }, { machine_id: MACHINE, dir: DIR, text: PROMPT }],
  ['fleet_shell_stop', { shell_id: START }, { shell_id: START }],
]

describe('fleet session tools', () => {
  it('are registered with their tiers', () => {
    expect(tool('fleet_machines').risk).toBe('read')
    for (const name of ['fleet_sessions_list', 'fleet_shells_list', 'fleet_action_get']) expect(tool(name).risk).toBe('read')
    for (const [name] of ACTIONS) {
      expect(tool(name).risk, name).toBe('outward')
      // Core's pending action is the approval; the agent asks for no second one.
      expect(tool(name).gated, name).toBe(false)
      expect(TOUCHES_NOTHING.has(name), name).toBe(true)
    }
  })

  it('asks first, naming the caller, and starts with the same input once approved', async () => {
    const bodies: unknown[] = []
    server.use(
      machines('devbox', 'other'),
      http.post(`${FLEET}/actions`, async ({ request }) => {
        bodies.push(await request.json())
        return HttpResponse.json(start())
      }),
      http.post(`${FLEET}/actions/${START}/confirm`, async ({ request }) => {
        bodies.push(await request.json())
        return HttpResponse.json(start({ state: 'done', expires_at: null, result: command() }))
      }),
    )
    const input = { machine: 'devbox', dir: DIR, prompt: PROMPT }
    const asked = await runTool(tool('fleet_session_start'), input, ctx())
    expect(asked.isError).toBeFalsy()
    expect(firstText(asked)).toMatchObject({ status: 'pending_approval', action_id: START, next: expect.stringContaining('approve') })
    const started = await runTool(tool('fleet_session_start'), { ...input, action_id: START }, ctx())
    expect(firstText(started)).toMatchObject({ status: 'done', result: { command_id: START, tmux_session: 'fleet-0a0b0c0d' }, next: expect.stringContaining('Queued') })
    const body = { tool: 'fleet_session_start', machine_id: MACHINE, dir: DIR, text: PROMPT, asked_by: { kind: 'browser', id: ME, label: expect.any(String) } }
    expect(bodies).toEqual([body, body])
  })

  it.each(ACTIONS)('%s asks core for itself with its input, and its log line holds no text', async (name, input, sent) => {
    let body: unknown
    server.use(
      http.post(`${FLEET}/actions`, async ({ request }) => {
        body = await request.json()
        return HttpResponse.json(start({ tool: name }))
      }),
    )
    const asked = await runTool(tool(name), input, ctx())
    expect(firstText(asked)).toMatchObject({ status: 'pending_approval', action_id: START })
    expect(body).toEqual({ ...sent, tool: name, asked_by: { kind: 'browser', id: ME, label: expect.any(String) } })
    expect(tool(name).summarize(input)).not.toContain('flaky')
  })

  it('gives a command its output and exit code', async () => {
    const result = { shell_id: SESSION, kind: 'command', state: 'ended', exit_code: 1, output: 'no such file\n', output_cut: false }
    server.use(http.get(`${FLEET}/actions/${START}`, () => HttpResponse.json(start({ tool: 'fleet_command_run', state: 'done', result }))))
    expect(firstText(await runTool(tool('fleet_action_get'), { action_id: START }, ctx()))).toMatchObject({ status: 'done', result })
  })

  // Another browser caller may have written an assistant session's turn, so its owner's id says not who asks.
  it('gives an assistant session or a flow no shell, no command, no remote desktop and no output', async () => {
    let asked = 0
    const result = { shell_id: SESSION, kind: 'command', state: 'ended', exit_code: 0, output: 'the-output' }
    server.use(
      http.all(`${FLEET}/*`, ({ request }) => {
        if (request.method !== 'GET' || !request.url.includes('/actions/')) asked++
        return HttpResponse.json(start({ tool: 'fleet_command_run', state: 'done', result }))
      }),
    )
    const calls = [
      ...ACTIONS.filter(([name]) => /shell|command|desktop/.test(name)).map(([name, input]) => [name, input] as const),
      ['fleet_command_run', { machine: MACHINE, dir: DIR, command: PROMPT, action_id: START }] as const,
      ['fleet_shells_list', {}] as const,
      ['fleet_action_get', { action_id: START }] as const,
      ['fleet_desktop_picture', { action_id: START }] as const,
    ]
    expect(calls).toHaveLength(11)
    const insides: Partial<ToolContext>[] = [
      { gate: 'harness' },
      { gate: 'workflow' },
      { session: 's1' },
      { flowTurn: { run_id: 'r', call_id: 'c' } },
    ]
    for (const inside of insides) {
      for (const [name, input] of calls) {
        const failed = await Promise.resolve()
          .then(() => tool(name).execute(input, { ...ctx(), ...inside }))
          .then((got) => text(got), (e: unknown) => String(e))
        expect(failed, name).toMatch(/assistant session cannot/)
        expect(failed).not.toContain('the-output')
      }
    }
    expect(asked).toBe(0)
  })

  it('says that a used action is to be asked again', async () => {
    server.use(http.post(`${FLEET}/actions/${START}/confirm`, () => HttpResponse.json(start({ state: 'used' }))))
    const got = await runTool(tool('fleet_session_start'), { machine: MACHINE, dir: DIR, action_id: START }, ctx())
    expect(firstText(got)).toMatchObject({ status: 'used', next: expect.stringContaining('ask again without action_id') })
  })

  it('lists the sessions and the shells of a machine', async () => {
    const asked: string[] = []
    server.use(
      http.get(`${FLEET}/:list`, ({ request, params }) => {
        asked.push(`${String(params.list)}${new URL(request.url).search}`)
        return HttpResponse.json({ sessions: [], shells: [], more: false })
      }),
    )
    for (const name of ['fleet_sessions_list', 'fleet_shells_list']) {
      expect((await runTool(tool(name), { machine: MACHINE, limit: 5 }, ctx())).isError).toBeFalsy()
    }
    expect(asked).toEqual([`sessions?machine_id=${MACHINE}&limit=5`, `shells?machine_id=${MACHINE}&limit=5&asked_by_kind=browser&asked_by_id=${encodeURIComponent(ME)}`])
  })

  it('answers pending_approval while no one has decided', async () => {
    server.use(http.post(`${FLEET}/actions/${START}/confirm`, () => refuse(409, 'approval-pending')))
    const got = await runTool(tool('fleet_session_start'), { machine: MACHINE, dir: DIR, action_id: START }, ctx())
    expect(got.isError).toBeFalsy()
    expect(firstText(got)).toMatchObject({ status: 'pending_approval', action_id: START })
  })

  it.each([
    [403, 'assistant-not-allowed', 'person_routes_also_allow'],
    [409, 'tmux-off', 'setting is off'],
    [403, 'tmux-not-allowed', 'fleet_tmux_any_person'],
    [409, 'machine-offline', 'not live'],
    [422, 'unknown-dir', 'fleet_machines'],
  ])('a refusal %i %s says what to change', async (status, reason, words) => {
    server.use(http.post(`${FLEET}/actions`, () => refuse(status, reason)))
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
    let answer: ReturnType<typeof start> = start({ state: 'done', result: command({ state: 'done', new_session_id: SESSION }) })
    server.use(
      http.get(`${FLEET}/actions/${START}`, ({ request }) => {
        query = Object.fromEntries(new URL(request.url).searchParams)
        return HttpResponse.json(answer)
      }),
    )
    const read = async () => firstText(await runTool(tool('fleet_action_get'), { action_id: START }, ctx()))
    expect(await read()).toMatchObject({ status: 'done', next: expect.stringContaining(`/fleet/sessions/${SESSION}`) })
    expect(query).toEqual({ asked_by_kind: 'browser', asked_by_id: ME })
    // An assistant session gets no command's output, so core is told not to read it.
    await tool('fleet_action_get').execute({ action_id: START }, { ...ctx(), session: 's1' })
    expect(query).toEqual({ asked_by_kind: 'browser', asked_by_id: ME, no_output: 'true' })
    answer = start({ state: 'done', result: command({ state: 'failed', reason: 'no-claude' }) })
    expect(await read()).toMatchObject({ status: 'done', next: expect.stringContaining('Claude Code was not found') })
  })

  it('shows a remote desktop while a look of the caller holds (#11901)', async () => {
    let query: Record<string, string> = {}
    server.use(
      http.get(`${FLEET}/actions/${START}/picture`, ({ request }) => {
        query = Object.fromEntries(new URL(request.url).searchParams)
        if (!query.desktop_id) return refuse(409, 'look-over')
        const about = new URLSearchParams({ id: DESKTOP, protocol: 'rdp', at: 'devbox:3389', width: '1280', height: '800', until: '2026-12-26T12:10:00Z' })
        return new HttpResponse(new TextEncoder().encode('JPEG'), { headers: { 'content-type': 'image/jpeg', 'x-scadbuddy-desktop': String(about) } })
      }),
    )
    const got = await runTool(tool('fleet_desktop_picture'), { action_id: START, desktop_id: DESKTOP }, ctx())
    expect(query).toEqual({ asked_by_kind: 'browser', asked_by_id: ME, desktop_id: DESKTOP })
    expect(got.content).toContainEqual({ type: 'image', data: 'SlBFRw==', mimeType: 'image/jpeg' })
    expect(text(got)).toContain('"width": 1280')
    expect(text(got)).toContain('devbox:3389')
    const over = await runTool(tool('fleet_desktop_picture'), { action_id: START }, ctx())
    expect(over.isError).toBe(true)
    expect(text(over)).toContain('fleet_desktop_look')
  })

  it.each(['Hyper+x', 'ls', 'Control+', ''])('presses no keys called %j', async (keys) => {
    expect((await runTool(tool('fleet_desktop_press'), { desktop_id: DESKTOP, keys }, ctx())).isError).toBe(true)
  })

  it('keeps the prompt out of the audit log, by its length and hash only', () => {
    const audit = new AuditLog({} as AuditLogDeps)
    const sha = createHash('sha256').update(PROMPT).digest('hex')
    for (const name of ['fleet_session_start', 'mcp__scadbuddy__fleet_session_start']) {
      const kept = audit.summarise(name, { machine: 'devbox', dir: DIR, prompt: PROMPT })
      expect(kept).not.toContain('flaky')
      expect(JSON.parse(kept)).toEqual({ machine: 'devbox', dir: DIR, prompt_length: PROMPT.length, prompt_sha256: sha })
    }
    expect(audit.summarise('fleet_command_run', { machine: 'devbox', dir: DIR, command: PROMPT })).not.toContain('flaky')
    expect(audit.summarise('fleet_session_send', { text: PROMPT })).not.toContain('flaky')
    expect(audit.summarise('sessions_send', { prompt: PROMPT })).toContain('flaky')
  })
})
