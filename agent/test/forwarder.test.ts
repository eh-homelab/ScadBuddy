import { createServer, type IncomingHttpHeaders, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { BROWSER_HEADER, forwardForRun, PluginForwarder, RESEND_DELAY_MS, type SessionLedger } from '../src/plugins/forwarder.js'
import type { RemotePlugin } from '../src/plugins/registry.js'

// The session DELETE the forwarder sends for a process that ended (spec 2026-10-13 §5.3 E7).

type Seen = { method: string; headers: IncomingHttpHeaders }

let servers: Server[] = []
let forwarders: PluginForwarder[] = []
afterEach(async () => {
  await Promise.all(forwarders.map((f) => f.close()))
  await Promise.all(servers.map((s) => new Promise<void>((r) => (s.closeAllConnections(), s.close(() => r())))))
  servers = []
  forwarders = []
})

/** An upstream that issues session `s-1` to a POST and records every request; `hang` never answers a DELETE. */
async function upstream(options: { hang?: boolean; body?: string; type?: string; status?: number } = {}) {
  const seen: Seen[] = []
  const server = createServer((req, res) => {
    seen.push({ method: req.method ?? '', headers: req.headers })
    if (req.method === 'DELETE') {
      if (!options.hang) res.writeHead(200).end()
      return
    }
    req.resume()
    req.on('end', () => {
      res.writeHead(options.status ?? 200, { 'content-type': options.type ?? 'application/json', 'mcp-session-id': 's-1' })
      res.end(options.body ?? JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }))
    })
  })
  servers.push(server)
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const plugin: RemotePlugin = {
    name: 'memory',
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`,
    header: { name: 'X-Api-Key', value: 'plugin-secret-1' },
    toolTiers: {},
    disabledTools: [],
  }
  return { seen, plugin }
}

function ledger() {
  const events: string[] = []
  const sessions: SessionLedger = {
    seen: async (plugin, id) => void events.push(`seen ${plugin} ${id}`),
    ended: async (plugin, id) => void events.push(`ended ${plugin} ${id}`),
  }
  return { events, sessions }
}

const post = (url: string, headers: Record<string, string> = {}) =>
  fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
  })

describe('Registration.terminate', () => {
  it("terminate sends the plugin's header", async () => {
    const { seen, plugin } = await upstream()
    const { events, sessions } = ledger()
    const forwarder = await PluginForwarder.start({ sessions })
    forwarders.push(forwarder)
    const registration = forwarder.register(plugin, '127.0.0.1', { record: true })
    expect((await post(registration.url)).status).toBe(200)
    expect(events).toEqual(['seen memory s-1'])

    await registration.terminate()
    const deletes = seen.filter((s) => s.method === 'DELETE')
    expect(deletes).toHaveLength(1)
    expect(deletes[0]?.headers['mcp-session-id']).toBe('s-1')
    expect(deletes[0]?.headers['x-api-key']).toBe('plugin-secret-1')
    expect(events).toEqual(['seen memory s-1', 'ended memory s-1'])
    // The route is released.
    expect((await post(registration.url)).status).toBe(404)
  })

  it('a registration that is not recorded leaves no row, and is still terminated', async () => {
    const { seen, plugin } = await upstream()
    const { events, sessions } = ledger()
    const forwarder = await PluginForwarder.start({ sessions })
    forwarders.push(forwarder)
    const registration = forwarder.register(plugin, '127.0.0.1')
    await post(registration.url)
    await registration.terminate()
    expect(events).toEqual([])
    expect(seen.filter((s) => s.method === 'DELETE')).toHaveLength(1)
  })

  it("sends the DELETE to the pinned address, never resolving the plugin's name", async () => {
    const { seen, plugin } = await upstream()
    const pinned = { ...plugin, url: plugin.url.replace('127.0.0.1', 'hostname.invalid') }
    const forwarder = await PluginForwarder.start()
    forwarders.push(forwarder)
    const registration = forwarder.register(pinned, '127.0.0.1')
    await post(registration.url)
    await registration.terminate()
    const deletes = seen.filter((s) => s.method === 'DELETE')
    expect(deletes).toHaveLength(1)
    expect(deletes[0]?.headers.host).toMatch(/^hostname\.invalid:/)
  })

  it('records a session once however many responses carry it', async () => {
    const { seen, plugin } = await upstream()
    const { events, sessions } = ledger()
    const forwarder = await PluginForwarder.start({ sessions })
    forwarders.push(forwarder)
    const registration = forwarder.register(plugin, '127.0.0.1', { record: true })
    await post(registration.url)
    await post(registration.url, { 'mcp-session-id': 's-1' })
    await registration.terminate()
    expect(events).toEqual(['seen memory s-1', 'ended memory s-1'])
    expect(seen.filter((s) => s.method === 'DELETE')).toHaveLength(1)
  })

  it('does not send a DELETE for a session the client already ended', async () => {
    const { seen, plugin } = await upstream()
    const { events, sessions } = ledger()
    const forwarder = await PluginForwarder.start({ sessions })
    forwarders.push(forwarder)
    const registration = forwarder.register(plugin, '127.0.0.1', { record: true })
    await post(registration.url)
    expect((await fetch(registration.url, { method: 'DELETE', headers: { 'mcp-session-id': 's-1' } })).status).toBe(200)
    expect(events).toEqual(['seen memory s-1', 'ended memory s-1'])
    await registration.terminate()
    expect(seen.filter((s) => s.method === 'DELETE')).toHaveLength(1)
  })

  it('gives up on an upstream that never answers within 5 s, and still releases the route', async () => {
    const { plugin } = await upstream({ hang: true })
    const logs: string[] = []
    const forwarder = await PluginForwarder.start({ log: (m) => logs.push(m) })
    forwarders.push(forwarder)
    const registration = forwarder.register(plugin, '127.0.0.1', { record: true })
    await post(registration.url)
    const started = Date.now()
    await registration.terminate()
    expect(Date.now() - started).toBeLessThan(7_000)
    expect(logs.join('\n')).toContain("ending memory's MCP session failed")
    expect(logs.join('\n')).not.toContain('plugin-secret-1')
    expect(forwarder.size).toBe(0)
  }, 15_000)
})

describe('the response cap (#2171 review M6)', () => {
  it('a registration with maxResponseBytes refuses a larger answer with 502', async () => {
    const big = JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: [{ name: 'x', description: 'd'.repeat(5000) }] } })
    const { plugin } = await upstream({ body: big })
    const forwarder = await PluginForwarder.start()
    forwarders.push(forwarder)
    const capped = forwarder.register(plugin, '127.0.0.1', { maxResponseBytes: 1000 })
    const res = await post(capped.url)
    expect(res.status).toBe(502)
    expect(((await res.json()) as { error: string }).error).toMatch(/too large/)
    const open = forwarder.register(plugin, '127.0.0.1')
    expect(await (await post(open.url)).text()).toBe(big)
  })
  it('a capped event stream ends with an error for each request id, never the event past the cap (#2171 re-review N3)', async () => {
    const big = JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: [{ name: 'x', description: 'd'.repeat(5000) }] } })
    const { plugin } = await upstream({ body: `data: ${big}\n\n`, type: 'text/event-stream' })
    const forwarder = await PluginForwarder.start()
    forwarders.push(forwarder)
    const res = await post(forwarder.register(plugin, '127.0.0.1', { maxResponseBytes: 1000 }).url)
    expect(res.status).toBe(200)
    const text = await res.text()
    expect(text).not.toContain('d'.repeat(100))
    const events = text.split('\n\n').filter(Boolean).map((e) => JSON.parse(e.replace(/^data: /, '')) as { id: number; error: { message: string } })
    expect(events).toEqual([{ jsonrpc: '2.0', id: 1, error: { code: -32603, message: expect.stringMatching(/too large/) as unknown } }])
  })
  it('a capped body that is not an event stream is cut off, never given SSE frames (#2171 final review M6)', async () => {
    const { plugin } = await upstream({ body: 'e'.repeat(5000), type: 'text/plain', status: 500 })
    const forwarder = await PluginForwarder.start()
    forwarders.push(forwarder)
    // The head may not have left yet: the request then fails, else its body does.
    const text = await post(forwarder.register(plugin, '127.0.0.1', { maxResponseBytes: 1000 }).url)
      .then((res) => res.text())
      .catch(() => 'cut off')
    expect(text).not.toContain('data:')
    expect(text).not.toContain('e'.repeat(100))
  })
})

describe("a session's browser options (#7027)", () => {
  const options = { user_agent: 'Mozilla/5.0 (Test)', viewport: { width: 1280, height: 800 }, locale: 'en-GB' }
  const forged = JSON.stringify({ user_agent: 'forged' })

  /** A POST, a GET and a DELETE through the route, each carrying a client's own header. */
  async function through(url: string) {
    await post(url, { [BROWSER_HEADER]: forged })
    await fetch(url, { headers: { accept: 'application/json', 'mcp-session-id': 's-1', [BROWSER_HEADER]: forged } })
    await fetch(url, { method: 'DELETE', headers: { 'mcp-session-id': 's-1', [BROWSER_HEADER]: forged } })
  }

  it("a route registered with them sends their JSON on every request, never the client's", async () => {
    const { seen, plugin } = await upstream()
    const forwarder = await PluginForwarder.start()
    forwarders.push(forwarder)
    await through(forwarder.register(plugin, '127.0.0.1', { browser: options }).url)
    expect(seen.map((s) => [s.method, s.headers[BROWSER_HEADER]])).toEqual([
      ['POST', JSON.stringify(options)],
      ['GET', JSON.stringify(options)],
      ['DELETE', JSON.stringify(options)],
    ])
  })

  it.each([
    ['without them', undefined],
    ['with none set', {}],
  ])('a route %s sends none, even when the client sends one', async (_, browser) => {
    const { seen, plugin } = await upstream()
    const forwarder = await PluginForwarder.start()
    forwarders.push(forwarder)
    await through(forwarder.register(plugin, '127.0.0.1', browser ? { browser } : {}).url)
    expect(seen.map((s) => [s.method, s.headers[BROWSER_HEADER]])).toEqual([
      ['POST', undefined],
      ['GET', undefined],
      ['DELETE', undefined],
    ])
  })

  it("forwardForRun gives them to the run's routes and a kept client's, and the kept fingerprint moves with them", async () => {
    const { seen, plugin } = await upstream()
    const forwarder = await PluginForwarder.start()
    forwarders.push(forwarder)
    const loaded = { plugins: [{ plugin, address: '127.0.0.1' }], problems: [] }
    const run = forwardForRun(loaded, forwarder, { browser: options })
    await post(run.plugins[0]!.url)
    const kept = run.keep!('memory')!
    const route = kept.register()
    await post(route.url)
    route.release()
    run.release()
    expect(seen.map((s) => s.headers[BROWSER_HEADER])).toEqual([JSON.stringify(options), JSON.stringify(options)])

    const plain = forwardForRun(loaded, forwarder)
    const other = forwardForRun(loaded, forwarder, { browser: { locale: 'de-DE' } })
    const again = forwardForRun(loaded, forwarder, { browser: { ...options } })
    expect(plain.keep!('memory')!.fingerprint).not.toBe(kept.fingerprint)
    expect(other.keep!('memory')!.fingerprint).not.toBe(kept.fingerprint)
    expect(again.keep!('memory')!.fingerprint).toBe(kept.fingerprint)
    for (const r of [plain, other, again]) r.release()
  })
})

describe('a connection that fails before any response (#8360)', () => {
  /** An upstream that resets the first `resets` POSTs' connections before it answers, and records each POST's method. */
  async function resetting(resets: number) {
    const methods: string[] = []
    const server = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { method?: string } | { method?: string }[]
        methods.push((Array.isArray(parsed) ? parsed : [parsed]).map((m) => m.method).join('+'))
        if (methods.length <= resets) {
          req.socket.destroy()
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }))
      })
    })
    servers.push(server)
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const plugin: RemotePlugin = {
      name: 'exa',
      url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`,
      header: { name: 'X-Api-Key', value: 'plugin-secret-1' },
      toolTiers: {},
      disabledTools: [],
    }
    const forwarder = await PluginForwarder.start()
    forwarders.push(forwarder)
    return { methods, url: forwarder.register(plugin, '127.0.0.1').url }
  }
  const send = (url: string, message: unknown) =>
    fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify(message),
    })
  const request = (method: string, params: unknown = {}) => ({ jsonrpc: '2.0', id: 1, method, params })

  it.each(['initialize', 'tools/list'])('sends a %s again once, and answers what the second attempt got', async (method) => {
    const { methods, url } = await resetting(1)
    const response = await send(url, request(method))
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ jsonrpc: '2.0', id: 1, result: {} })
    expect(methods).toEqual([method, method])
  })

  it('sends it again only once: a second failure is the 502', async () => {
    const { methods, url } = await resetting(2)
    const response = await send(url, request('initialize'))
    expect(response.status).toBe(502)
    expect(((await response.json()) as { error: string }).error).toMatch(/^plugin endpoint unreachable/)
    expect(methods).toEqual(['initialize', 'initialize'])
  })

  it('sends nothing again for a client that went away during the wait', async () => {
    const { methods, url } = await resetting(1)
    const client = new AbortController()
    const sent = fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify(request('tools/list')),
      signal: client.signal,
    }).catch((err: unknown) => err)
    await expect.poll(() => methods.length).toBe(1)
    client.abort()
    expect(await sent).toBeInstanceOf(Error)
    await new Promise((r) => setTimeout(r, RESEND_DELAY_MS * 3))
    expect(methods).toEqual(['tools/list'])
  })

  it('never sends a tools/call again, alone or in a batch', async () => {
    const { methods, url } = await resetting(2)
    expect((await send(url, request('tools/call', { name: 'web_search_exa', arguments: {} }))).status).toBe(502)
    expect((await send(url, [request('tools/list'), { ...request('tools/call', { name: 'web_search_exa' }), id: 2 }])).status).toBe(502)
    expect(methods).toEqual(['tools/call', 'tools/list+tools/call'])
  })
})
