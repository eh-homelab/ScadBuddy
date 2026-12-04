import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import { AccessStore, CrudAccessRows } from '../src/access/store.js'
import { createApp } from '../src/app.js'
import { createBackendClient } from '../src/api/backend.js'
import { crudRead } from '../src/api/crudRead.js'
import { type CredentialSource, serviceCredentialMiddleware, withServiceCredential } from '../src/api/serviceCredential.js'
import { CURSOR_HEADER, forwardLastEvent } from '../src/http/lastEvent.js'
import { originPolicy } from '../src/http/origins.js'
import { CrudPackageStore } from '../src/plugins/packages/store.js'
import { CAPABILITIES_PATH } from '../src/routes/capabilities.js'
import { MemoryCredentials } from './support/memoryCredentials.js'

// #8647: an opted-in agent route answers with the API's realtime cursor only when every backend
// call it made while serving the request answered with one, and all with the same id.

const BASE = 'http://backend:8080'
const fixed: CredentialSource = { current: async () => 'sbsvc_test', invalidate: () => undefined }

/** A backend whose answers carry, in turn, each of `cursors` (null: no header), then `last`. */
function backend(cursors: (string | null)[], body: (url: string) => unknown = () => ({})) {
  let n = 0
  const inner: typeof fetch = async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const cursor = cursors[Math.min(n, cursors.length - 1)] ?? null
    n += 1
    const headers: Record<string, string> = { 'content-type': 'application/json', 'x-scadbuddy-crud': '1' }
    if (cursor !== null) headers[CURSOR_HEADER] = cursor
    return new Response(JSON.stringify(body(url)), { headers })
  }
  return withServiceCredential(inner, fixed, BASE)
}

/** An app with an opted-in route and one that is not, each making `reads` backend calls at once. */
function rig(fetchImpl: typeof fetch, reads: number) {
  const app = new Hono()
  app.on('GET', '/opted', forwardLastEvent())
  const read = async () => {
    await Promise.all(Array.from({ length: reads }, () => fetchImpl(`${BASE}/api/v1/internal/crud/agent/x`)))
    return new Response('{}', { headers: { 'content-type': 'application/json' } })
  }
  app.get('/opted', read)
  app.get('/other', read)
  return app
}

describe("the API's cursor on an opted-in route (#8647)", () => {
  it('forwards the cursor of its one backend read', async () => {
    const res = await rig(backend(['ev-7']), 1).request('/opted')
    expect(res.headers.get(CURSOR_HEADER)).toBe('ev-7')
  })

  it('forwards the cursor when every read answered with the same one', async () => {
    const res = await rig(backend(['ev-7', 'ev-7']), 2).request('/opted')
    expect(res.headers.get(CURSOR_HEADER)).toBe('ev-7')
  })

  it('sends none when two reads answered with different cursors', async () => {
    const res = await rig(backend(['ev-7', 'ev-9']), 2).request('/opted')
    expect(res.headers.get(CURSOR_HEADER)).toBeNull()
  })

  it('sends none when one read answered with no cursor', async () => {
    const res = await rig(backend(['ev-7', null]), 2).request('/opted')
    expect(res.headers.get(CURSOR_HEADER)).toBeNull()
  })

  it('sends none when it made no backend read', async () => {
    const res = await rig(backend(['ev-7']), 0).request('/opted')
    expect(res.headers.get(CURSOR_HEADER)).toBeNull()
  })

  it('sends none when a read never answered', async () => {
    const dropped = withServiceCredential(() => Promise.reject(new TypeError('fetch failed')), fixed, BASE)
    const app = new Hono()
    app.on('GET', '/opted', forwardLastEvent())
    app.get('/opted', async (c) => {
      await Promise.all([backend(['ev-7'])(`${BASE}/a`), dropped(`${BASE}/b`).catch(() => undefined)])
      return c.json({})
    })
    expect((await app.request('/opted')).headers.get(CURSOR_HEADER)).toBeNull()
  })

  it('sends none when a read answered only on its retry after a dropped connection', async () => {
    // The first try drops (`crudRead.ts` TRANSIENT_KINDS) and is never answered; the retry is.
    let tries = 0
    const inner: typeof fetch = async () => {
      tries += 1
      if (tries === 1) throw new TypeError('fetch failed', { cause: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }) })
      return new Response('{"ok":true}', { headers: { 'content-type': 'application/json', 'x-scadbuddy-crud': '1', [CURSOR_HEADER]: 'ev-7' } })
    }
    const fetchImpl = withServiceCredential(inner, fixed, BASE)
    const app = new Hono()
    app.on('GET', '/opted', forwardLastEvent())
    app.get('/opted', async (c) => c.json(await crudRead<{ ok: boolean }>(fetchImpl, BASE, 'test read', '/x')))
    const res = await app.request('/opted')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true })
    expect(tries).toBe(2)
    expect(res.headers.get(CURSOR_HEADER)).toBeNull()
  })

  it('counts a read through the backend client as well', async () => {
    const answers: typeof fetch = async () =>
      new Response('{"status":"ok"}', { headers: { 'content-type': 'application/json', [CURSOR_HEADER]: 'ev-3' } })
    const client = createBackendClient(BASE, answers, serviceCredentialMiddleware(fixed))
    const app = new Hono()
    app.on('GET', '/opted', forwardLastEvent())
    app.get('/opted', async (c) => {
      await Promise.all([client.GET('/healthz' as never), backend(['ev-4'])(`${BASE}/a`)])
      return c.json({})
    })
    // Two different cursors: the client's read was counted.
    expect((await app.request('/opted')).headers.get(CURSOR_HEADER)).toBeNull()
  })

  it('never sets it on a route that is not opted in', async () => {
    const res = await rig(backend(['ev-7']), 1).request('/other')
    expect(res.headers.get(CURSOR_HEADER)).toBeNull()
  })
})

describe('the routes Settings › Tools & plugins confirms (#8647)', () => {
  const UI = { host: 'scadbuddy.example', origin: 'https://scadbuddy.example', 'x-forwarded-proto': 'https' }

  function agent(cursors: (string | null)[]) {
    const fetchImpl = backend(cursors, (url) => (url.endsWith('/plugin-packages') ? { packages: [] } : { rows: [] }))
    const target = { baseUrl: BASE, fetch: fetchImpl }
    return createApp({
      access: new AccessStore(new CrudAccessRows(target)),
      pluginPackages: new CrudPackageStore(target),
      database: { ping: () => Promise.resolve(true), ready: () => Promise.resolve(true) },
      backend: () => Promise.resolve(true),
      credentials: new MemoryCredentials(),
      testConnection: () => Promise.resolve({ ok: true, detail: '', duration_ms: 0, model: null }),
      remoteAddress: () => '10.0.0.7',
      origins: originPolicy('https://scadbuddy.example', '10.0.0.0/8'),
    })
  }

  it.each(['/api/v1/ai/plugin-packages', CAPABILITIES_PATH])('%s forwards the cursor its reads answered with', async (path) => {
    const res = await agent(['ev-12']).request(path, { headers: UI })
    expect(res.status).toBe(200)
    expect(res.headers.get(CURSOR_HEADER)).toBe('ev-12')
  })

  it.each(['/api/v1/ai/plugin-packages', CAPABILITIES_PATH])('%s sends none when its reads disagree', async (path) => {
    const res = await agent(['ev-12', 'ev-13']).request(path, { headers: UI })
    expect(res.status).toBe(200)
    expect(res.headers.get(CURSOR_HEADER)).toBeNull()
  })
})
