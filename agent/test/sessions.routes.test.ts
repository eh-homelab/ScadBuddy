import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type AppDeps, createApp } from '../src/app.js'
import type { Database } from './support/database.js'
import { originPolicy } from '../src/http/origins.js'
import { JSON_BODY_MAX } from '../src/routes/guard.js'
import { MESSAGE_MAX } from '../src/sessions/clientProtocol.js'
import { TAG_SCANS_MAX } from '../src/sessions/tagScans.js'
import type { SessionManager } from '../src/sessions/manager.js'
import { expectPanelAccepts } from './support/frontendProtocol.js'
import { MemoryCredentials } from './support/memoryCredentials.js'
import { TEST_DATABASE_URL, TEST_DATABASE_URL_ENV, throwawayDatabase } from './support/postgres.js'
import { agentA, agentB, browser, type FakeTurn, manager, scriptedRunner, tempPaths } from './support/sessions.js'
import { AGENT_SESSIONS_SKIP, agentSessions, withoutTemporal } from './support/agentSessions.js'
import { CrudReadError } from '../src/api/crudRead.js'
import type { NewSessionRow } from '../src/sessions/rows.js'
import { PgSessionRows } from './support/sql/sessionRows.js'

// /api/v1/ai/sessions (routes/sessions.ts) over a scripted runner: the routes'
// own behaviour (guard, status codes, the SSE replay). The real SDK path is
// test/chat.e2e.test.ts.

const skip = TEST_DATABASE_URL ? undefined : `${TEST_DATABASE_URL_ENV} is not set`

/** The UI through the TLS ingress (routes/guard.ts). */
const UI = { host: 'scadbuddy.example', origin: 'https://scadbuddy.example', 'x-forwarded-proto': 'https' }
const UI_READ = { host: 'scadbuddy.example', 'x-forwarded-proto': 'https', 'sec-fetch-site': 'same-origin' }
const JSON_UI = { ...UI, 'content-type': 'application/json' }
/** A tag read's id (#7905). */
const SCAN = '7d1c2b3a-4e5f-4a6b-8c7d-0e1f2a3b4c5d'

describe.skipIf((skip !== undefined) || AGENT_SESSIONS_SKIP !== '')(`session routes${skip ? ` (skipped: ${skip})` : ''}${AGENT_SESSIONS_SKIP}`, () => {
  agentSessions()
  let db: Database
  let drop: () => Promise<void>
  let m: SessionManager
  let next: FakeTurn
  let app: ReturnType<typeof createApp>

  beforeEach(async () => {
    ;({ db, drop } = await throwawayDatabase())
    expect(await db.ready()).toBe(true)
    next = { reply: 'hello there' }
    const { runner } = scriptedRunner(() => next)
    m = manager({ sql: db.sql, paths: await tempPaths(), run: runner })
    app = createApp(deps())
  })
  afterEach(async () => {
    m.abortAll()
    await drop()
  })

  function deps(overrides: Partial<AppDeps> = {}): AppDeps {
    return {
      database: { ping: () => Promise.resolve(true), ready: () => Promise.resolve(true) },
      backend: () => Promise.resolve(true),
      credentials: new MemoryCredentials(),
      testConnection: () => Promise.resolve({ ok: true, detail: 'ok', duration_ms: 0, model: 'm' }),
      remoteAddress: () => '10.0.0.7',
      origins: originPolicy('https://scadbuddy.example', '10.0.0.0/8'),
      approvals: m.approvals,
      sessions: m,
      ...overrides,
    }
  }

  async function waitIdle(id: string): Promise<void> {
    for (let i = 0; i < 200; i++) {
      const s = await m.get(id, browser)
      if (!s.turnActive && s.status !== 'running') return
      await new Promise((r) => setTimeout(r, 25))
    }
    throw new Error('the turn did not finish')
  }

  it('starts a session with a first turn, lists and reads it, and sends another turn', async () => {
    const res = await app.request('/api/v1/ai/sessions', {
      method: 'POST',
      headers: JSON_UI,
      body: JSON.stringify({ prompt: 'make it bigger' }),
    })
    expect(res.status).toBe(201)
    expect(res.headers.get('x-scadbuddy-service')).toBe('agent')
    const started = (await res.json()) as { session: { id: string; title: string; origin: string }; turn_id: string }
    expect(started.session).toMatchObject({ title: 'make it bigger', origin: 'chat', owner: { kind: 'browser' } })
    expect(started.turn_id).toEqual(expect.any(String))
    const id = started.session.id
    await waitIdle(id)

    const list = (await (await app.request('/api/v1/ai/sessions', { headers: UI_READ })).json()) as { sessions: { id: string }[] }
    expect(list.sessions.map((s) => s.id)).toEqual([id])
    const one = await app.request(`/api/v1/ai/sessions/${id}`, { headers: UI_READ })
    expect(await one.json()).toMatchObject({ id, status: 'idle', turns: 1, running: false })

    const sent = await app.request(`/api/v1/ai/sessions/${id}/messages`, {
      method: 'POST',
      headers: JSON_UI,
      body: JSON.stringify({ text: 'and again' }),
    })
    expect(sent.status).toBe(202)
    await waitIdle(id)
    expect((await m.get(id, browser)).turns).toBe(2)
  })

  it("drops an earlier client's mode, whatever its value, and logs nothing (#7323)", async () => {
    const start = (body: unknown) =>
      app.request('/api/v1/ai/sessions', { method: 'POST', headers: JSON_UI, body: JSON.stringify(body) })
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      for (const mode of [undefined, 'classic', 'durable', 'fast', null]) {
        const res = await start({ title: 'a', ...(mode === undefined ? {} : { mode }) })
        expect(res.status).toBe(201)
        const body = (await res.json()) as { session: Record<string, unknown> }
        expect(body.session).not.toHaveProperty('mode')
        expect(body).not.toHaveProperty('mode_fallback')
      }
      expect(log.mock.calls.filter(([line]) => String(line).includes('session mode'))).toEqual([])
    } finally {
      log.mockRestore()
    }
    // Without Temporal, a new session is refused, whatever mode it names (spec 2026-10-13 §10.1).
    withoutTemporal(m)
    expect((await start({ title: 'e', mode: 'classic' })).status).toBe(503)
  })

  it("keeps a new session's browser options, shows them, and a fork keeps its parent's (#7027)", async () => {
    const BROWSER = { user_agent: 'Mozilla/5.0 Test', viewport: { width: 1280, height: 800 }, locale: 'en-GB' }
    const start = (body: unknown) =>
      app.request('/api/v1/ai/sessions', { method: 'POST', headers: JSON_UI, body: JSON.stringify(body) })
    const res = await start({ title: 'a', browser: BROWSER })
    expect(res.status).toBe(201)
    const { session } = (await res.json()) as { session: { id: string; browser: unknown } }
    expect(session.browser).toEqual(BROWSER)
    const one = (await (await app.request(`/api/v1/ai/sessions/${session.id}`, { headers: UI_READ })).json()) as { browser: unknown }
    expect(one.browser).toEqual(BROWSER)
    const plain = (await (await start({ title: 'b' })).json()) as { session: { browser: unknown } }
    expect(plain.session.browser).toBeNull()
    // The shape is checked here; the bounds are the API's.
    expect((await start({ title: 'c', browser: { colour: 'red' } })).status).toBe(400)
    expect((await start({ title: 'c', browser: { viewport: { width: '1280', height: 800 } } })).status).toBe(400)
    // The scripted runner writes no SDK transcript; the fork needs one.
    await m.store.append({ projectKey: 'p', sessionId: session.id }, [{ type: 'user', uuid: 'u1', message: {} }])
    const forked = await app.request(`/api/v1/ai/sessions/${session.id}/fork`, { method: 'POST', headers: JSON_UI, body: '{}' })
    expect(forked.status).toBe(201)
    expect(((await forked.json()) as { session: { browser: unknown } }).session.browser).toEqual(BROWSER)
  })

  it('answers 422 for browser options the API refused, naming the field (#7027)', async () => {
    m.abortAll()
    const { runner } = scriptedRunner(() => next)
    class Refusing extends PgSessionRows {
      override async insert(row: NewSessionRow) {
        if (row.browser) {
          throw new CrudReadError('the agent CRUD route a new session (HTTP 422)', 422, true, {
            detail: 'the request did not match the expected shape',
            errors: [
              { field: 'body.browser.viewport.width', msg: 'Input should be greater than or equal to 320' },
              { field: 'body.title', msg: 'not a browser field' },
            ],
          })
        }
        return super.insert(row)
      }
    }
    m = manager({ sql: db.sql, paths: await tempPaths(), run: runner, rows: new Refusing(db.sql) })
    app = createApp(deps())
    await expect(m.start(browser, { origin: 'chat', browser: { user_agent: 'x' } })).rejects.toMatchObject({
      code: 'invalid_browser',
      status: 422,
      message: 'the browser options were refused: browser.viewport.width: Input should be greater than or equal to 320',
    })
    const res = await app.request('/api/v1/ai/sessions', {
      method: 'POST',
      headers: JSON_UI,
      body: JSON.stringify({ title: 'a', browser: { user_agent: 'x' } }),
    })
    expect(res.status).toBe(422)
    expect(((await res.json()) as { detail: string }).detail).toBe(
      'the browser options were refused: browser.viewport.width: Input should be greater than or equal to 320',
    )
    expect(await m.list(browser)).toHaveLength(0)
  })

  it('streams the event log as SSE from ?after= / Last-Event-ID', async () => {
    const { session, turn } = await m.start(browser, { origin: 'chat', prompt: 'hi' })
    await turn!.done
    const controller = new AbortController()
    const res = await app.request(`/api/v1/ai/sessions/${session.id}/events?after=2`, {
      headers: UI_READ,
      signal: controller.signal,
    })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toMatch(/^text\/event-stream/)
    expect(res.headers.get('x-accel-buffering')).toBe('no')
    const reader = res.body!.getReader()
    let text = ''
    // seq 8, the closing session.status, is the last event the turn wrote.
    while (!/^id: 8$/m.test(text)) {
      const { value, done } = await reader.read()
      if (done) break
      text += new TextDecoder().decode(value)
    }
    controller.abort()
    await reader.cancel().catch(() => {})
    const events = text
      .split('\n\n')
      .filter((block) => block.includes('data:'))
      .map((block) => ({
        id: /^id: ?(\d+)$/m.exec(block)?.[1],
        data: JSON.parse(/^data: ?(.*)$/m.exec(block)![1]!) as { type: string },
      }))
    // seq 1 and 2 (session.started, idle) are skipped; the turn follows from 3.
    expect(events[0]).toMatchObject({ id: '3', data: { type: 'user.turn' } })
    expect(events.map((e) => e.data.type)).toContain('assistant.text.delta')
    await expectPanelAccepts(events.map((e) => e.data))

    // Last-Event-ID resumes after the given seq: nothing yet past 7 but the closing status.
    const resume = new AbortController()
    const lastId = await app.request(`/api/v1/ai/sessions/${session.id}/events`, {
      headers: { ...UI_READ, 'last-event-id': '7' },
      signal: resume.signal,
    })
    const first = new TextDecoder().decode((await lastId.body!.getReader().read()).value)
    resume.abort()
    expect(first).toMatch(/^data: .*"status":"idle".*\nid: 8\n\n$/s)

    // An EventSource reconnects to the same URL, ?after= and all, adding
    // Last-Event-ID: that one wins, so nothing already received is replayed.
    const reconnect = new AbortController()
    const both = await app.request(`/api/v1/ai/sessions/${session.id}/events?after=2`, {
      headers: { ...UI_READ, 'last-event-id': '7' },
      signal: reconnect.signal,
    })
    const resumed = new TextDecoder().decode((await both.body!.getReader().read()).value)
    reconnect.abort()
    expect(resumed).toMatch(/^data: .*"status":"idle".*\nid: 8\n\n$/s)
  })

  it("ends an open event stream on the app's close(), so shutdown does not wait on it", async () => {
    const { session, turn } = await m.start(browser, { origin: 'chat', prompt: 'hi' })
    await turn!.done
    const res = await app.request(`/api/v1/ai/sessions/${session.id}/events`, { headers: UI_READ })
    const reader = res.body!.getReader()
    let text = ''
    while (!/^id: 8$/m.test(text)) {
      const { value, done } = await reader.read()
      if (done) throw new Error('the stream ended before the replay')
      text += new TextDecoder().decode(value)
    }
    await app.close()
    for (;;) {
      const { done } = await reader.read()
      if (done) break
    }
  })

  it('refuses a resume point that is not a seq with 400, rather than replaying from the start', async () => {
    const { session } = await m.start(browser, { origin: 'chat', title: 'x' })
    for (const after of ['abc', '-1', '1.5', '']) {
      const res = await app.request(`/api/v1/ai/sessions/${session.id}/events?after=${after}`, { headers: UI_READ })
      expect(res.status, `after=${after}`).toBe(400)
      expect(await res.json()).toEqual({ detail: 'after must be a non-negative integer' })
    }
    // Last-Event-ID is read first, so a bad one is refused even beside a good ?after=.
    const header = await app.request(`/api/v1/ai/sessions/${session.id}/events?after=2`, {
      headers: { ...UI_READ, 'last-event-id': 'seven' },
    })
    expect(header.status).toBe(400)
    expect(await header.json()).toEqual({ detail: 'Last-Event-ID must be a non-negative integer' })
  })

  it("limits new sessions per owner across the routes and the manager (the chat socket's path), with 429", async () => {
    m.abortAll()
    const { runner } = scriptedRunner(() => next)
    m = manager({ sql: db.sql, paths: await tempPaths(), run: runner, newSessions: { max: 3, windowMs: 60_000 } })
    app = createApp(deps())
    const post = () =>
      app.request('/api/v1/ai/sessions', { method: 'POST', headers: JSON_UI, body: JSON.stringify({ title: 't' }) })
    expect((await post()).status).toBe(201)
    expect((await post()).status).toBe(201)
    // What ChatConnection calls for a new chat: counted against the same owner.
    await m.start(browser, { origin: 'chat' })
    const refused = await post()
    expect(refused.status).toBe(429)
    expect(((await refused.json()) as { detail: string }).detail).toMatch(/too many new sessions/)
    await expect(m.start(browser, { origin: 'chat' })).rejects.toMatchObject({ code: 'rate_limited' })
    expect(await m.list(browser)).toHaveLength(3)
    // Another owner has its own window.
    await expect(m.start(agentA, { origin: 'chat' })).resolves.toMatchObject({ session: { id: expect.any(String) } })
  })

  it('counts concurrent new sessions against each other', async () => {
    m.abortAll()
    const { runner } = scriptedRunner(() => next)
    m = manager({ sql: db.sql, paths: await tempPaths(), run: runner, newSessions: { max: 2, windowMs: 60_000 } })
    const results = await Promise.allSettled(Array.from({ length: 6 }, () => m.start(browser, { origin: 'chat' })))
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(2)
    expect(await m.list(browser)).toHaveLength(2)
  })

  it('counts a fork as a new session (PR #715 review)', async () => {
    m.abortAll()
    const { runner } = scriptedRunner(() => next)
    m = manager({ sql: db.sql, paths: await tempPaths(), run: runner, newSessions: { max: 2, windowMs: 60_000 } })
    const { session } = await m.start(browser, { origin: 'chat' })
    // The scripted runner writes no SDK transcript; the fork needs one.
    await m.store.append({ projectKey: 'p', sessionId: session.id }, [{ type: 'user', uuid: 'u1', message: {} }])
    await m.fork(session.id, browser)
    await expect(m.fork(session.id, browser)).rejects.toMatchObject({ code: 'rate_limited' })
    expect(await m.list(browser)).toHaveLength(2)
  })

  it('refuses writes without the UI origin, reads from another site, and unknown sessions', async () => {
    const bare = await app.request('/api/v1/ai/sessions', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } })
    expect(bare.status).toBe(403)
    const cross = await app.request('/api/v1/ai/sessions', { headers: { ...UI_READ, 'sec-fetch-site': 'cross-site' } })
    expect(cross.status).toBe(403)
    const form = await app.request('/api/v1/ai/sessions', { method: 'POST', headers: { ...UI, 'content-type': 'text/plain' }, body: '{"prompt":"x"}' })
    expect(form.status).toBe(415)
    // The same for a message: only JSON is read.
    const { session } = await m.start(browser, { origin: 'chat', title: 'x' })
    for (const type of ['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=b']) {
      const res = await app.request(`/api/v1/ai/sessions/${session.id}/messages`, {
        method: 'POST',
        headers: { ...UI, 'content-type': type },
        body: '{"text":"hi"}',
      })
      expect(res.status, type).toBe(415)
    }
    const none = await app.request(`/api/v1/ai/sessions/${session.id}/messages`, {
      method: 'POST',
      headers: UI,
      body: '{"text":"hi"}',
    })
    expect(none.status).toBe(415)
    expect((await m.get(session.id, browser)).turns).toBe(0)
    const unknown = await app.request('/api/v1/ai/sessions/00000000-0000-4000-8000-000000000000', { headers: UI_READ })
    expect(unknown.status).toBe(404)
    const junk = await app.request('/api/v1/ai/sessions/not-a-uuid/events', { headers: UI_READ })
    expect(junk.status).toBe(404)
    const badStatus = await app.request('/api/v1/ai/sessions?status=bogus', { headers: UI_READ })
    expect(badStatus.status).toBe(400)
  })

  it('accepts a full-length message in any script, even with every character JSON-escaped', async () => {
    const { session, turn } = await m.start(browser, { origin: 'chat', prompt: 'hi' })
    await turn!.done
    // 32 000 CJK characters: 96 000 bytes as UTF-8, 192 000 as \uXXXX escapes.
    const text = '漢'.repeat(MESSAGE_MAX)
    const raw = await app.request(`/api/v1/ai/sessions/${session.id}/messages`, {
      method: 'POST',
      headers: JSON_UI,
      body: JSON.stringify({ text }),
    })
    expect(raw.status).toBe(202)
    await waitIdle(session.id)
    const escaped = `{"text":"${'\\u6f22'.repeat(MESSAGE_MAX)}"}`
    expect(escaped.length).toBeLessThanOrEqual(JSON_BODY_MAX)
    const res = await app.request(`/api/v1/ai/sessions/${session.id}/messages`, {
      method: 'POST',
      headers: { ...JSON_UI, 'content-length': String(escaped.length) },
      body: escaped,
    })
    expect(res.status).toBe(202)
    await waitIdle(session.id)
    // One character more is the schema's 400, not the byte cap's 413.
    const over = await app.request(`/api/v1/ai/sessions/${session.id}/messages`, {
      method: 'POST',
      headers: JSON_UI,
      body: JSON.stringify({ text: '漢'.repeat(MESSAGE_MAX + 1) }),
    })
    expect(over.status).toBe(400)
  })

  it('refuses a list limit that is not an integer from 1 to 500, as it does a bad status', async () => {
    for (const limit of ['0', '-1', 'abc', '1.5', '501', '']) {
      const res = await app.request(`/api/v1/ai/sessions?limit=${limit}`, { headers: UI_READ })
      expect(res.status, `limit=${limit}`).toBe(400)
      expect(await res.json()).toEqual({ detail: 'limit must be an integer from 1 to 500' })
    }
    await m.start(browser, { origin: 'chat', title: 'a' })
    await m.start(browser, { origin: 'chat', title: 'b' })
    const one = (await (await app.request('/api/v1/ai/sessions?limit=1', { headers: UI_READ })).json()) as { sessions: unknown[] }
    expect(one.sessions).toHaveLength(1)
  })

  it('queues a send while a turn runs (#6386): read, edit and remove it before it starts; a Stop ends only the running turn', async () => {
    next = { hang: true }
    const res = await app.request('/api/v1/ai/sessions', { method: 'POST', headers: JSON_UI, body: JSON.stringify({ prompt: 'wait' }) })
    const { session } = (await res.json()) as { session: { id: string } }
    const base = `/api/v1/ai/sessions/${session.id}`
    const send = (text: string) => app.request(`${base}/messages`, { method: 'POST', headers: JSON_UI, body: JSON.stringify({ text }) })
    const first = await send('first')
    expect(first.status).toBe(202)
    const firstBody = (await first.json()) as { turn_id: string; queued: boolean; position: number }
    expect(firstBody).toEqual({ turn_id: expect.any(String), queued: true, position: 1 })
    const second = (await (await send('second')).json()) as { turn_id: string; position: number }
    expect(second.position).toBe(2)
    const texts = async () => ((await (await app.request(`${base}/queue`, { headers: UI_READ })).json()) as { queue: { text: string }[] }).queue.map((q) => q.text)
    await expect.poll(texts, { timeout: 20_000 }).toEqual(['first', 'second'])
    // GET of the session lists it too.
    expect(((await (await app.request(base, { headers: UI_READ })).json()) as { queue: unknown[] }).queue).toHaveLength(2)
    const edit = await app.request(`${base}/queue/${second.turn_id}`, { method: 'PATCH', headers: JSON_UI, body: JSON.stringify({ text: 'second, edited' }) })
    expect(edit.status).toBe(200)
    expect(((await edit.json()) as { queue: { text: string }[] }).queue.map((q) => q.text)).toEqual(['first', 'second, edited'])
    expect((await app.request(`${base}/queue/${second.turn_id}`, { method: 'PATCH', headers: JSON_UI, body: JSON.stringify({ text: '' }) })).status).toBe(400)
    // A write from another site is refused, as every session write is.
    expect((await app.request(`${base}/queue/${firstBody.turn_id}`, { method: 'DELETE', headers: UI_READ })).status).toBe(403)
    const removed = await app.request(`${base}/queue/${firstBody.turn_id}`, { method: 'DELETE', headers: UI })
    expect(((await removed.json()) as { queue: { text: string }[] }).queue.map((q) => q.text)).toEqual(['second, edited'])
    const again = await app.request(`${base}/queue/${firstBody.turn_id}`, { method: 'DELETE', headers: UI })
    expect(again.status).toBe(409)
    // The Stop ends the running turn; the queued one starts after it.
    next = { reply: 'done' }
    const stop = await app.request(`${base}/interrupt`, { method: 'POST', headers: UI })
    expect(await stop.json()).toEqual({ interrupted: true })
    await expect
      .poll(async () => (await m.events.read(session.id, 0, 1000)).flatMap(({ event: e }) => (e.type === 'user.turn' ? [e.text] : [])), { timeout: 20_000 })
      .toEqual(['wait', 'second, edited'])
    await waitIdle(session.id)
    await expect.poll(texts, { timeout: 20_000 }).toEqual([])
    // Two turns on the Temporal test server, with a continue-as-new between them.
  }, 90_000)

  it("passes a message's tag scans to its turn, each read id once (#7905)", async () => {
    const { session } = await m.start(browser, { origin: 'chat', title: 'scans' })
    await waitIdle(session.id)
    const sent = await app.request(`/api/v1/ai/sessions/${session.id}/messages`, {
      method: 'POST',
      headers: JSON_UI,
      body: JSON.stringify({ text: 'what is this spool?', tagScans: [{ kind: 'tag_read', id: SCAN.toUpperCase() }, { kind: 'tag_read', id: SCAN }] }),
    })
    expect(sent.status).toBe(202)
    await waitIdle(session.id)
    const turns = (await m.events.read(session.id, 0, 1000)).flatMap(({ event: e }) => (e.type === 'user.turn' ? [e] : []))
    expect(turns.at(-1)).toMatchObject({ text: 'what is this spool?', tagScans: [{ kind: 'tag_read', id: SCAN }] })
  })

  it('takes over a session another principal controls', async () => {
    const { session } = await m.start(agentA, { origin: 'mcp', title: 'theirs' })
    const res = await app.request(`/api/v1/ai/sessions/${session.id}/handoff`, { method: 'POST', headers: UI })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ owner: { kind: 'browser', id: 'browser' } })
  })

  it("withdraws a session's handoff offer, which the panel's snapshot showed (#1284)", async () => {
    const { session } = await m.start(browser, { origin: 'chat', title: 'mine' })
    await waitIdle(session.id)
    await m.handoff(session.id, browser, agentA)
    const listed = (await m.snapshot(browser)) as { sessions: { sessionId: string; offer: unknown }[] }
    expect(listed.sessions.find((s) => s.sessionId === session.id)?.offer).toMatchObject({
      to: { kind: 'bearer', id: 'token:a' },
      until: expect.any(String),
    })

    const cancel = () => app.request(`/api/v1/ai/sessions/${session.id}/handoff`, { method: 'DELETE', headers: UI })
    const res = await cancel()
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ cancelled: true, session: { id: session.id, offer: null } })
    expect((await m.get(session.id, browser)).offer).toBeNull()
    // Nothing left to withdraw.
    expect(await (await cancel()).json()).toMatchObject({ cancelled: false })
  })

  it("refuses to withdraw an offer on a session the browser user does not own (#1284)", async () => {
    const { session } = await m.start(agentA, { origin: 'mcp', title: 'theirs' })
    await waitIdle(session.id)
    await m.handoff(session.id, agentA, agentB)
    const res = await app.request(`/api/v1/ai/sessions/${session.id}/handoff`, { method: 'DELETE', headers: UI })
    expect(res.status).toBe(403)
    // The offer stands.
    expect((await m.get(session.id, agentA)).offer).toMatchObject({ to: { kind: 'bearer', id: 'token:b' } })
  })

  it('answers 503 without sessions (no database)', async () => {
    const off = createApp(deps({ sessions: undefined }))
    expect((await off.request('/api/v1/ai/sessions', { headers: UI_READ })).status).toBe(503)
  })
})

// The send route's body over a fake manager, so it runs with no database (#7905).
describe('POST /api/v1/ai/sessions/:id/messages with tagScans', () => {
  const ID = '0e5a3c1e-1111-4222-8333-944455556666'
  function app(seen: unknown[]) {
    const sessions = {
      send: async (_id: string, _owner: unknown, _text: string, options: Record<string, unknown>) => {
        seen.push(options)
        return { turnId: 't1' }
      },
    }
    return createApp({
      database: { ping: () => Promise.resolve(true), ready: () => Promise.resolve(true) },
      backend: () => Promise.resolve(true),
      credentials: new MemoryCredentials(),
      testConnection: () => Promise.resolve({ ok: true, detail: 'ok', duration_ms: 0, model: 'm' }),
      remoteAddress: () => '10.0.0.7',
      origins: originPolicy('https://scadbuddy.example', '10.0.0.0/8'),
      sessions: sessions as unknown as SessionManager,
    })
  }
  const post = (a: ReturnType<typeof app>, body: unknown) =>
    a.request(`/api/v1/ai/sessions/${ID}/messages`, { method: 'POST', headers: JSON_UI, body: JSON.stringify(body) })

  it('sends each read id once, lower-cased, and none without tagScans', async () => {
    const seen: unknown[] = []
    const a = app(seen)
    const scans = [{ kind: 'tag_read', id: SCAN.toUpperCase() }, { kind: 'tag_read', id: SCAN }]
    expect((await post(a, { text: 'hi', tagScans: scans })).status).toBe(202)
    expect((await post(a, { text: 'hi' })).status).toBe(202)
    expect(seen).toEqual([{ tagScans: [{ kind: 'tag_read', id: SCAN }], queue: true }, { queue: true }])
  })

  it('refuses more than TAG_SCANS_MAX scans, an empty list, another kind or an id that is not a UUID, with 400', async () => {
    const seen: unknown[] = []
    const a = app(seen)
    const many = Array.from({ length: TAG_SCANS_MAX + 1 }, (_, i) => ({ kind: 'tag_read', id: `0e5a3c1e-1111-4222-8333-${String(i).padStart(12, '0')}` }))
    for (const tagScans of [many, [], [{ kind: 'image', id: SCAN }], [{ kind: 'tag_read', id: 'not-a-uuid' }]]) {
      expect((await post(a, { text: 'hi', tagScans })).status, JSON.stringify(tagScans).slice(0, 80)).toBe(400)
    }
    expect(seen).toEqual([])
  })
})

// The start route's body over a fake manager, so it runs with no database (#7905).
describe('POST /api/v1/ai/sessions with tagScans', () => {
  const ID = '0e5a3c1e-1111-4222-8333-944455556666'
  function app(seen: unknown[]) {
    const sessions = {
      start: async (owner: unknown, options: Record<string, unknown>) => {
        seen.push(options)
        const session = {
          id: ID,
          title: null,
          origin: 'chat',
          owner,
          offer: null,
          status: 'idle',
          parentId: null,
          browser: null,
          turns: 0,
          costUsd: 0,
          budgetUsd: 1,
          turnActive: false,
          createdAt: '2026-12-02T00:00:00.000Z',
          updatedAt: '2026-12-02T00:00:00.000Z',
          archivedAt: null,
        }
        return options['prompt'] ? { session, turn: { turnId: 't1' } } : { session }
      },
    }
    return createApp({
      database: { ping: () => Promise.resolve(true), ready: () => Promise.resolve(true) },
      backend: () => Promise.resolve(true),
      credentials: new MemoryCredentials(),
      testConnection: () => Promise.resolve({ ok: true, detail: 'ok', duration_ms: 0, model: 'm' }),
      remoteAddress: () => '10.0.0.7',
      origins: originPolicy('https://scadbuddy.example', '10.0.0.0/8'),
      sessions: sessions as unknown as SessionManager,
    })
  }
  const post = (a: ReturnType<typeof app>, body: unknown) =>
    a.request('/api/v1/ai/sessions', { method: 'POST', headers: JSON_UI, body: JSON.stringify(body) })

  it('starts the first turn with each read id once, lower-cased, and none without tagScans', async () => {
    const seen: unknown[] = []
    const a = app(seen)
    const scans = [{ kind: 'tag_read', id: SCAN.toUpperCase() }, { kind: 'tag_read', id: SCAN }]
    const started = await post(a, { prompt: 'what is this spool?', tagScans: scans })
    expect(started.status).toBe(201)
    expect(await started.json()).toMatchObject({ session: { id: ID }, turn_id: 't1' })
    expect((await post(a, { prompt: 'hi' })).status).toBe(201)
    expect(seen).toEqual([
      { origin: 'chat', prompt: 'what is this spool?', tagScans: [{ kind: 'tag_read', id: SCAN }] },
      { origin: 'chat', prompt: 'hi' },
    ])
  })

  it('refuses tag scans with no prompt, and a list that is not refs, with 400', async () => {
    const seen: unknown[] = []
    const a = app(seen)
    const refused = await post(a, { tagScans: [{ kind: 'tag_read', id: SCAN }] })
    expect(refused.status).toBe(400)
    expect(await refused.json()).toEqual({ detail: 'tag scans are sent with a prompt: give the prompt too' })
    expect((await post(a, { prompt: 'hi', tagScans: [{ kind: 'tag_read', id: 'not-a-uuid' }] })).status).toBe(400)
    // A prompt of spaces only sends no turn, so it would drop the scans: refused the same.
    expect((await post(a, { prompt: '   ', tagScans: [{ kind: 'tag_read', id: SCAN }] })).status).toBe(400)
    expect(seen).toEqual([])
  })
})
