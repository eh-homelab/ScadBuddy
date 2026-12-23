import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import type { AuditContext } from '../src/audit/log.js'
import { UI_ACTOR } from '../src/audit/writes.js'
import type { SettingsRepo } from '../src/credentials.js'
import { originPolicy } from '../src/http/origins.js'
import { mcpSessionsPerCaller, SETTING_MCP_MAX_SESSIONS_PER_CALLER } from '../src/mcp/sessionLimit.js'
import { MCP_SESSIONS_PATH, registerMcpSessionLimitRoutes } from '../src/routes/mcpSessionLimit.js'

// /api/v1/ai/settings/mcp-sessions: the open /mcp sessions one caller may hold,
// which /mcp reads each time a session opens.

const URL_ = `https://scadbuddy.example${MCP_SESSIONS_PATH}`
const UI = { host: 'scadbuddy.example', origin: 'https://scadbuddy.example', 'x-forwarded-proto': 'https' }
const READ = { host: UI.host, 'x-forwarded-proto': 'https' }

function setup(options: { ready?: boolean; settings?: boolean; fallback?: number } = {}) {
  const values = new Map<string, unknown>()
  const contexts: AuditContext[] = []
  const repo: SettingsRepo = {
    get: <T>(key: string) => Promise.resolve(values.get(key) as T),
    set: (key, value, context) => {
      values.set(key, value)
      contexts.push(context)
      return Promise.resolve()
    },
  }
  const app = new Hono()
  registerMcpSessionLimitRoutes(app, {
    settings: options.settings === false ? undefined : repo,
    fallback: options.fallback ?? 100,
    ready: () => Promise.resolve(options.ready ?? true),
    remoteAddress: () => '10.0.0.7',
    origins: originPolicy('https://scadbuddy.example', '10.0.0.0/8'),
  })
  return { app, values, contexts, repo }
}

const put = (app: Hono, body: unknown, headers: Record<string, string> = UI) =>
  app.request(URL_, { method: 'PUT', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body) })

const get = async (app: Hono) => (await app.request(URL_, { headers: READ })).json()

describe('the MCP session limit setting', () => {
  it('reads the default until set, then what was stored, and null goes back to the default', async () => {
    const { app, values } = setup()
    expect(await get(app)).toEqual({ max_sessions_per_caller: 100, default: 100, max: 200, stored: false })
    const res = await put(app, { max_sessions_per_caller: 150 })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ max_sessions_per_caller: 150, default: 100, max: 200, stored: true })
    expect(values.get(SETTING_MCP_MAX_SESSIONS_PER_CALLER)).toBe(150)
    expect(await (await put(app, { max_sessions_per_caller: null })).json()).toEqual({
      max_sessions_per_caller: 100,
      default: 100,
      max: 200,
      stored: false,
    })
  })

  it('is what /mcp reads as a session opens, with no restart', async () => {
    const { app, repo } = setup()
    const perCaller = mcpSessionsPerCaller(repo, 100, () => {})
    expect(await perCaller()).toBe(100)
    await put(app, { max_sessions_per_caller: 3 })
    expect(await perCaller()).toBe(3)
  })

  it('audits the write as the browser user', async () => {
    const { app, contexts } = setup()
    expect((await put(app, { max_sessions_per_caller: 50 })).status).toBe(200)
    expect(contexts).toEqual([{ actor: UI_ACTOR, surface: 'http', clientIp: '10.0.0.7' }])
  })

  it.each([
    ['0', { max_sessions_per_caller: 0 }],
    ['past the global limit', { max_sessions_per_caller: 201 }],
    ['a fraction', { max_sessions_per_caller: 1.5 }],
    ['a string', { max_sessions_per_caller: '50' }],
    ['an unknown field', { max_sessions_per_caller: 50, extra: 1 }],
  ])('refuses %s with 400', async (_label, body) => {
    const { app, values } = setup()
    expect((await put(app, body)).status).toBe(400)
    expect(values.size).toBe(0)
  })

  it('refuses a write from another origin', async () => {
    const { app, values } = setup()
    expect((await put(app, { max_sessions_per_caller: 50 }, { ...UI, origin: 'https://evil.example' })).status).toBe(403)
    expect(values.size).toBe(0)
  })

  it('answers 503 without the database', async () => {
    const { app } = setup({ settings: false })
    expect((await app.request(URL_, { headers: READ })).status).toBe(503)
  })
})

describe('mcpSessionsPerCaller', () => {
  it('uses the fallback for a stored value that is not a limit, or a read that throws, and warns once', async () => {
    const warnings: string[] = []
    let stored: unknown = 'lots'
    let fail = false
    const perCaller = mcpSessionsPerCaller(
      { get: <T>() => (fail ? Promise.reject(new Error('down')) : Promise.resolve(stored as T)) },
      20,
      (w) => warnings.push(w),
    )
    expect(await perCaller()).toBe(20)
    expect(await perCaller()).toBe(20)
    expect(warnings).toHaveLength(1)
    stored = 7
    expect(await perCaller()).toBe(7)
    fail = true
    expect(await perCaller()).toBe(20)
    expect(warnings).toHaveLength(2)
    expect(warnings[1]).toContain('cannot be read')
  })
})
