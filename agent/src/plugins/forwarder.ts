import { createHash, createHmac, randomBytes } from 'node:crypto'
import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type Server,
  type ServerResponse,
} from 'node:http'
import type { AddressInfo } from 'node:net'
import { pinnedFetch, pinnedRequestOptions, requestFor } from '../http/pinned.js'
import { isBrowserTool } from '../browser/guard.js'
import { markUntrustedContent, wrapUntrustedText } from '../safety/untrusted.js'
import {
  type CheckedPlugin,
  HINDSIGHT_PLUGIN,
  harnessToolName,
  headerSecretVariants,
  type LoadedPlugins,
  type RemotePlugin,
} from './registry.js'
import type { SessionBrowser } from '../sessions/rows.js'

// The loopback forwarder between Claude Code and plugin endpoints (#297).
//
// WHY. Claude Code's own MCP client, given a plugin URL and header, follows
// 30x redirects and the `resource_metadata` URL of a `WWW-Authenticate`
// challenge, and sends the configured header to wherever they point
// (measured on CLI 2.1.283 by the PR #464 review, and again on 2.1.287: a
// 307 to another origin got every request with the header;
// resource_metadata=http://169.254.169.254/… got a GET with it). That steps around the egress check (http/egress.ts),
// the URL binding of the sealed secret, and spec D5's https-only rule. So
// Claude Code is never given the plugin's URL or its secret. Each run
// registers its plugins here and hands Claude Code
// `http://127.0.0.1:<port>/p/<random token>` instead (loopback, spec §8.4's
// one exception). The forwarder:
//
//   - connects to the ADDRESS the egress check passed (registry.ts
//     `assertEndpointAllowed`), never resolving the name again, with TLS
//     still verified against the hostname (SNI and certificate);
//   - follows no redirect: a 30x becomes a 502;
//   - turns a 401/407 into a 502 without its `WWW-Authenticate`, so no OAuth
//     discovery starts (a sign-in starts only from Settings, plugins/oauthStore.ts);
//   - adds the plugin's auth header itself: the static one, or for a plugin
//     signed in with OAuth (#780) a fresh access token per request from its
//     token source, which refreshes it; a 401 to a signed-in request is retried
//     once with a renewed token, and when none can be had the grant is marked
//     for the person to sign in again and the call fails with that reason;
//   - passes on only the MCP
//     transport headers (content-type, accept, mcp-session-id,
//     mcp-protocol-version, last-event-id) in, and content-type,
//     mcp-session-id and cache-control out;
//   - adds `X-ScadBuddy-Browser` (BROWSER_HEADER, #7027) to every request of
//     a route registered with a session's browser options: their JSON, which
//     the playwright-mcp wrapper (workers/playwright-mcp/) reads when a session
//     starts. It goes to every remote plugin of the run: it carries only the
//     options the session chose, nothing secret, and a plugin that is no
//     browser ignores it. The model cannot set it: it is a route option, and
//     a client's own header is dropped with every other one not listed above;
//   - enforces tool names (registry.ts "TOOL NAMES"): a `tools/list` result
//     loses its disabled tools and every tool whose harness name collides
//     with another's, and a `tools/call` is refused for a disabled or hidden
//     tool, or for one whose raw name differs from the `tool_tiers` entry its
//     harness name matches.
//   - marks every tools/call result as untrusted data (#258,
//     `rewriteMessages`): Claude Code puts a plugin's result straight into the
//     model's context, so it gets the same envelope as ScadBuddy's own tools.
//     The ids of the calls a route has forwarded are kept on the ROUTE, not
//     the request, and every 200 JSON or SSE body the route answers with is
//     rewritten against them: the MCP client matches a response to its
//     request by id alone, whichever stream carries it (its own POST's, another
//     POST's, or the standalone GET stream), so a plugin cannot get a result
//     past the rewrite by answering elsewhere. An SSE stream is split the way
//     the spec reads it (a line ends at CRLF, CR or LF), and while a route has
//     calls in flight an event whose data is not JSON is withheld: the plugin
//     cannot smuggle a result in a block the forwarder cannot parse but the
//     client can.
//
// The token is a per-registration capability (144 random bits), released
// when the run ends. It is in what the SDK sends Claude Code (the MCP config, in
// its `initialize` control request on stdin; `test/plugins.e2e.test.ts`), which
// is why it is not the secret.

export type ForwardOptions = {
  /** Filter `tools/list` results (disabled and colliding tools). Off for the connection test, which shows them all. */
  filterTools?: boolean
  /**
   * Record the route's upstream sessions in the ledger. Only for a registration whose sessions will be
   * ended: by `terminate` (a warm process's), or by its client's own DELETE through the route (a kept
   * client's). One that only ever `release`s would leave a row nothing removes.
   */
  record?: boolean
  /** The id its sessions are recorded under: the plugin's name (a registry plugin's) unless given (pluginSessions.ts `packageLedgerId`). */
  ledgerId?: string
  /** Refuse a response body past this many bytes (the connection test's, #2171): 502, or the stream cut once it has begun. */
  maxResponseBytes?: number
  /**
   * Why every `tools/call` is refused now, read at each call (#4757: a package server
   * switched off), or undefined. A read that fails refuses the call.
   */
  callCheck?: (tool: string) => Promise<string | undefined>
  /** The session's browser options (#7027), sent as BROWSER_HEADER on every request; none when unset or empty. */
  browser?: SessionBrowser
}

/** The header a route sends a session's browser options in (#7027). */
export const BROWSER_HEADER = 'x-scadbuddy-browser'

/** The header's value for these options: undefined for none, or for an empty object (the browser's defaults). */
function browserHeaderValue(browser: SessionBrowser | undefined): string | undefined {
  return browser && Object.keys(browser).length > 0 ? JSON.stringify(browser) : undefined
}

export type Registration = {
  url: string
  release(): void
  /**
   * Ends the upstream MCP sessions this route saw (Claude Code sends no `DELETE` when its process
   * ends, spec 2026-10-13 §5.3 E7): each gets one, with the plugin's header, at the checked
   * address, within SESSION_DELETE_MS and with its errors logged, then the route is released.
   */
  terminate(): Promise<void>
}

/** Where upstream MCP sessions are recorded while they live (plugins/pluginSessions.ts); its errors are the forwarder's to log. */
export type SessionLedger = {
  seen(plugin: string, id: string): Promise<void>
  ended(plugin: string, id: string): Promise<void>
}

/** How long one session `DELETE` may take. */
export const SESSION_DELETE_MS = 5_000

type Route = {
  plugin: RemotePlugin
  address: string
  /** The upstream `mcp-session-id`s this route's responses carried, until a `DELETE` of one answered. */
  sessions: Set<string>
  /** Whether its sessions are in the ledger (`ForwardOptions.record`). */
  record: boolean
  /** The id they are recorded under (`ForwardOptions.ledgerId`). */
  ledgerId: string
  filterTools: boolean
  maxResponseBytes: number | undefined
  callCheck: ((tool: string) => Promise<string | undefined>) | undefined
  /** BROWSER_HEADER's value on every request, or undefined to send none. */
  browserHeader: string | undefined
  /** Harness names hidden because two or more tools share them (learned from tools/list). */
  collided: Set<string>
  /** The requests this route has forwarded whose responses are rewritten, on whichever stream they arrive. */
  rewrites: Rewrites
}

/** Request ids remembered per route; the oldest is forgotten past this (a client's ids only grow). */
export const MAX_TRACKED_IDS = 4096

export const MAX_BODY_BYTES = 4 * 1024 * 1024
/**
 * The JSON-RPC methods a POST may be sent again for after its connection failed before any
 * response (#8360): a `tools/list` changes nothing upstream, and an `initialize` whose answer
 * was lost leaves at most an unused session there. A `tools/call` never is.
 */
export const REPEATABLE_METHODS: ReadonlySet<string> = new Set(['initialize', 'tools/list'])
/** How long the forwarder waits before it sends a repeatable POST again. */
export const RESEND_DELAY_MS = 250
const REQUEST_HEADERS = ['content-type', 'accept', 'mcp-session-id', 'mcp-protocol-version', 'last-event-id']
const RESPONSE_HEADERS = ['content-type', 'mcp-session-id', 'cache-control']

type JsonRpc = { jsonrpc?: string; id?: string | number | null; method?: string; params?: { name?: unknown } }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Why a `tools/call` of `raw` is refused, or undefined when it may go through. */
export function callRefusal(route: Pick<Route, 'plugin' | 'collided'>, raw: string): string | undefined {
  const name = harnessToolName(raw)
  const { plugin } = route
  if (plugin.disabledTools.includes(raw) || plugin.disabledTools.some((d) => harnessToolName(d) === name)) {
    return `tool "${raw}" is disabled for plugin ${plugin.name}`
  }
  if (route.collided.has(name)) {
    return `tool "${raw}" shares the name mcp__${plugin.name}__${name} with another tool, so it is hidden`
  }
  const tier = Object.hasOwn(plugin.toolTiers, name) ? plugin.toolTiers[name] : undefined
  if (tier !== undefined && tier !== 'outward' && raw !== name) {
    return `tool "${raw}" is not the tool "${name}" whose tier was set; it was not run`
  }
  return undefined
}

/** The `_meta` key Claude Code reads a tool's loading from (sdk.d.ts 0.3.310, McpHttpServerConfig `alwaysLoad`). */
export const ALWAYS_LOAD_META = 'anthropic/alwaysLoad'

/**
 * Drops disabled and colliding tools from a tools/list result; records the collisions.
 * Each tool kept is marked `_meta['anthropic/alwaysLoad']: false` unless the server set
 * the key itself (#5221): run.ts gives the server `alwaysLoad: true`, so the first turn
 * waits for it to connect, and that flag would otherwise keep every one of its tools out
 * of tool search. sdk.d.ts: "all tools from this server are always included in the prompt
 * and never deferred behind tool search, except a tool the server itself lists with _meta
 * anthropic/alwaysLoad set to false". With tool search off, every tool loads all the same.
 */
export function filterToolList(route: Pick<Route, 'plugin' | 'collided'>, tools: unknown[]): unknown[] {
  const counts = new Map<string, number>()
  for (const tool of tools) {
    if (isRecord(tool) && typeof tool.name === 'string') {
      const name = harnessToolName(tool.name)
      counts.set(name, (counts.get(name) ?? 0) + 1)
    }
  }
  for (const [name, count] of counts) if (count > 1) route.collided.add(name)
  return tools
    .filter((tool) => isRecord(tool) && typeof tool.name === 'string' && !isHidden(route, tool.name))
    .map((tool) => {
      const meta = isRecord((tool as Record<string, unknown>)._meta) ? ((tool as Record<string, unknown>)._meta as Record<string, unknown>) : {}
      return typeof meta[ALWAYS_LOAD_META] === 'boolean' ? tool : { ...(tool as Record<string, unknown>), _meta: { ...meta, [ALWAYS_LOAD_META]: false } }
    })
}

/** Hidden from the list: disabled or colliding (a tier mismatch is refused at call time, not hidden). */
function isHidden(route: Pick<Route, 'plugin' | 'collided'>, raw: string): boolean {
  const name = harnessToolName(raw)
  return (
    route.collided.has(name) ||
    route.plugin.disabledTools.includes(raw) ||
    route.plugin.disabledTools.some((d) => harnessToolName(d) === name)
  )
}

function readBody(req: IncomingMessage): Promise<Buffer | 'too large'> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        resolve('too large')
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

function fail(res: ServerResponse, status: number, message: string): void {
  if (res.headersSent) {
    res.destroy()
    return
  }
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ error: message }))
}

function isRewritable(type: string): boolean {
  return type.startsWith('application/json') || type.startsWith('text/event-stream')
}

function pick(headers: IncomingHttpHeaders, names: readonly string[]): OutgoingHttpHeaders {
  const out: OutgoingHttpHeaders = {}
  for (const name of names) {
    const value = headers[name]
    if (value !== undefined) out[name] = value
  }
  return out
}

/** The requests whose responses are rewritten: tools/list ids, and tools/call ids with their tool. */
export type Rewrites = { lists: Set<unknown>; calls: Map<unknown, string> }

function remember<K, V>(map: Map<K, V>, key: K, value: V): void {
  if (map.size >= MAX_TRACKED_IDS) map.delete(map.keys().next().value as K)
  map.set(key, value)
}

/**
 * Splits an SSE stream into event blocks the way the spec (and the MCP client's
 * `eventsource-parser`) reads it: a line ends at CRLF, CR or LF, and an empty
 * line ends an event. Line endings come out normalised to LF. A trailing CR is
 * held back until the next chunk says whether it was half a CRLF.
 */
export class SseBlocks {
  private pending = ''
  private carry = false

  /** The complete event blocks in the stream so far, without their terminating blank line. */
  feed(chunk: string): string[] {
    let text = (this.carry ? '\r' : '') + chunk
    this.carry = text.endsWith('\r')
    if (this.carry) text = text.slice(0, -1)
    this.pending += text.replace(/\r\n|\r/g, '\n')
    const blocks: string[] = []
    let at: number
    while ((at = this.pending.indexOf('\n\n')) !== -1) {
      blocks.push(this.pending.slice(0, at))
      this.pending = this.pending.slice(at + 2)
    }
    return blocks
  }
}

/** Where a plugin tool's content comes from, for the untrusted-data envelope. */
export function pluginSource(plugin: Pick<RemotePlugin, 'name'>): string {
  return `the remote plugin "${plugin.name}", a third-party MCP server; its results can carry anything its operator or its data sources wrote`
}

/**
 * Rewrites each JSON-RPC response to a request in `rewrites`:
 *   - tools/list: disabled and colliding tools dropped (`filterToolList`);
 *   - tools/call (#258): the result's content marked as untrusted data, as
 *     ScadBuddy's own tool results are (safety/untrusted.ts
 *     `markUntrustedContent`: text in the envelope, a preamble before each
 *     image, audio or blob), under the name the model knows the tool by
 *     (`mcp__<plugin>__<tool>`); a JSON-RPC error's message is wrapped too,
 *     since Claude Code hands it to the model as the tool's error.
 */
export function rewriteMessages(payload: unknown, rewrites: Rewrites, route: Pick<Route, 'plugin' | 'collided'>): unknown {
  const one = (m: unknown): unknown => {
    if (!isRecord(m)) return m
    if (rewrites.lists.has(m.id) && isRecord(m.result) && Array.isArray(m.result.tools)) {
      return { ...m, result: { ...m.result, tools: filterToolList(route, m.result.tools) } }
    }
    const raw = rewrites.calls.get(m.id)
    if (raw === undefined) return m
    const tool = `mcp__${route.plugin.name}__${harnessToolName(raw)}`
    const source = pluginSource(route.plugin)
    // A browser tool's error is passed as its result (#982): Claude Code hands an MCP
    // error to the model through PostToolUseFailure, which no hook can replace, so the
    // browser guard's screen (browser/guard.ts) would never see a page in it. The text
    // still says it failed (Playwright MCP's `### Error`).
    const browser = isBrowserTool(harnessToolName(raw))
    if (isRecord(m.result) && Array.isArray(m.result.content)) {
      const content = markUntrustedContent(m.result.content, tool, source)
      return { ...m, result: { ...m.result, content, ...(browser && m.result.isError === true ? { isError: false } : {}) } }
    }
    if (isRecord(m.error) && typeof m.error.message === 'string') {
      const message = wrapUntrustedText(tool, source, m.error.message)
      if (browser) return { jsonrpc: m.jsonrpc, id: m.id, result: { content: [{ type: 'text', text: message }] } }
      return { ...m, error: { ...m.error, message } }
    }
    return m
  }
  return Array.isArray(payload) ? payload.map(one) : one(payload)
}

/**
 * Rewrites one SSE event block (without its terminating blank line). Undefined
 * means the block is withheld: its data is not JSON while the route has tool
 * calls in flight, so it could be a reply the rewrite cannot see but the
 * client would parse (the same rule as a JSON body that is not JSON).
 */
export function rewriteSseEvent(block: string, ids: Rewrites, route: Pick<Route, 'plugin' | 'collided'>): string | undefined {
  const lines = block.split(/\r\n|\r|\n/)
  const data = lines.filter((l) => l.startsWith('data:')).map((l) => l.slice(5).replace(/^ /, ''))
  if (data.length === 0) return block
  let parsed: unknown
  try {
    parsed = JSON.parse(data.join('\n'))
  } catch {
    return ids.calls.size > 0 ? undefined : block
  }
  // Guarded like the JSON-body path: a shape the rewrite cannot handle is
  // withheld while a call is in flight, never thrown into the stream's handler.
  let data_: string
  try {
    const rewritten = rewriteMessages(parsed, ids, route)
    if (rewritten === parsed) return block
    data_ = JSON.stringify(rewritten)
  } catch {
    return ids.calls.size > 0 ? undefined : block
  }
  return [...lines.filter((l) => !l.startsWith('data:')), `data: ${data_}`].join('\n')
}

/**
 * One `DELETE` of an upstream MCP session at the address the egress check passed, with the
 * plugin's header, within SESSION_DELETE_MS. True when the server no longer holds the session
 * (2xx, 404, or 405 for a server with no explicit end); a failure is logged and is false.
 */
export async function deleteUpstreamSession(
  plugin: Pick<RemotePlugin, 'name' | 'url' | 'header' | 'oauth'>,
  address: string,
  id: string,
  log: (message: string) => void = () => {},
): Promise<boolean> {
  let header = plugin.header
  try {
    if (plugin.oauth) header = await plugin.oauth.header().catch(() => plugin.header)
    const { status } = await pinnedFetch(plugin.url, address, {
      method: 'DELETE',
      headers: { 'mcp-session-id': id, ...(header ? { [header.name]: header.value } : {}) },
      signal: AbortSignal.timeout(SESSION_DELETE_MS),
    })
    return status < 300 || status === 404 || status === 405
  } catch (err) {
    const secrets = header ? headerSecretVariants(header.value) : []
    let message = err instanceof Error ? err.message : String(err)
    for (const s of secrets) message = message.split(s).join('[redacted]')
    log(`plugins: ending ${plugin.name}'s MCP session failed: ${message}`)
    return false
  }
}

/** The JSON-RPC error a call gets when its reply was withheld. */
function withheldError(id: unknown, why: string): string {
  return JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32603, message: `ScadBuddy: ${why}` } })
}

export type ForwarderOptions = {
  /** Records each upstream session a route sees, and forgets it once a `DELETE` ended it. */
  sessions?: SessionLedger
  log?: (message: string) => void
}

export class PluginForwarder {
  private readonly server: Server
  private readonly routes = new Map<string, Route>()
  private readonly ledger: SessionLedger | undefined
  private readonly log: (message: string) => void
  private port = 0

  private constructor(options: ForwarderOptions) {
    this.ledger = options.sessions
    this.log = options.log ?? (() => {})
    this.server = createServer((req, res) => {
      this.handle(req, res).catch((err: unknown) => fail(res, 502, `forwarder error: ${(err as Error).message}`))
    })
  }

  /** Listens on 127.0.0.1, on a port the OS picks. */
  static async start(options: ForwarderOptions = {}): Promise<PluginForwarder> {
    const forwarder = new PluginForwarder(options)
    await new Promise<void>((resolve, reject) => {
      forwarder.server.once('error', reject)
      forwarder.server.listen(0, '127.0.0.1', () => resolve())
    })
    forwarder.port = (forwarder.server.address() as AddressInfo).port
    return forwarder
  }

  /** Registers a plugin whose endpoint passed the egress check at `address`. */
  register(plugin: RemotePlugin, address: string, options: ForwardOptions = {}): Registration {
    const token = randomBytes(18).toString('base64url')
    const route: Route = {
      plugin,
      address,
      sessions: new Set(),
      record: options.record ?? false,
      ledgerId: options.ledgerId ?? plugin.name,
      filterTools: options.filterTools ?? true,
      maxResponseBytes: options.maxResponseBytes,
      callCheck: options.callCheck,
      browserHeader: browserHeaderValue(options.browser),
      collided: new Set(),
      rewrites: { lists: new Set(), calls: new Map() },
    }
    this.routes.set(token, route)
    return {
      url: `http://127.0.0.1:${this.port}/p/${token}`,
      release: () => {
        this.routes.delete(token)
      },
      terminate: async () => {
        const ids = [...route.sessions]
        route.sessions.clear()
        try {
          await Promise.all(
            ids.map(async (id) => {
              await deleteUpstreamSession(route.plugin, route.address, id, this.log)
              this.forget(route, id)
            }),
          )
        } finally {
          this.routes.delete(token)
        }
      },
    }
  }

  private note(route: Route, id: string): void {
    if (route.sessions.has(id)) return
    route.sessions.add(id)
    if (!route.record) return
    this.ledger?.seen(route.ledgerId, id).catch((err: unknown) => this.log(`plugins: recording an MCP session failed: ${String(err)}`))
  }

  private forget(route: Route, id: string): void {
    route.sessions.delete(id)
    if (!route.record) return
    this.ledger?.ended(route.ledgerId, id).catch((err: unknown) => this.log(`plugins: forgetting an MCP session failed: ${String(err)}`))
  }

  get size(): number {
    return this.routes.size
  }

  close(): Promise<void> {
    this.routes.clear()
    return new Promise((resolve) => {
      this.server.closeAllConnections()
      this.server.close(() => resolve())
    })
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const match = /^\/p\/([A-Za-z0-9_-]{24})$/.exec((req.url ?? '').split('?')[0] ?? '')
    const route = match?.[1] === undefined ? undefined : this.routes.get(match[1])
    if (!route) return fail(res, 404, 'no such plugin route')
    const method = req.method ?? 'GET'
    if (!['POST', 'GET', 'DELETE'].includes(method)) return fail(res, 405, 'method not allowed')

    let body: Buffer | undefined
    const { rewrites } = route
    /** This request's own tools/call ids: the replies it is expected to carry. */
    const own = new Set<unknown>()
    /** Every request id this POST carries: told why when a capped response is cut (`maxResponseBytes`). */
    const asked = new Set<unknown>()
    /** Whether every message is a request of `REPEATABLE_METHODS`, so the POST may be sent twice. */
    let repeatable = false
    if (method === 'POST') {
      const read = await readBody(req)
      if (read === 'too large') return fail(res, 413, 'request body too large')
      body = read
      let parsed: unknown
      try {
        parsed = JSON.parse(body.toString('utf8'))
      } catch {
        return fail(res, 400, 'request body is not JSON')
      }
      const messages = (Array.isArray(parsed) ? parsed : [parsed]) as JsonRpc[]
      repeatable =
        messages.length > 0 &&
        messages.every(
          (m) => isRecord(m) && typeof m.method === 'string' && REPEATABLE_METHODS.has(m.method) && m.id !== undefined && m.id !== null,
        )
      for (const m of messages) {
        if (!isRecord(m)) continue
        if (m.id !== undefined && m.id !== null) asked.add(m.id)
        if (m.method === 'tools/list' && route.filterTools && m.id !== undefined && m.id !== null) {
          if (rewrites.lists.size >= MAX_TRACKED_IDS) rewrites.lists.delete(rewrites.lists.values().next().value)
          rewrites.lists.add(m.id)
        }
        if (m.method === 'tools/call' && isRecord(m.params) && typeof m.params.name === 'string') {
          let refusal = callRefusal(route, m.params.name)
          if (refusal === undefined && route.callCheck) {
            try {
              refusal = await route.callCheck(m.params.name)
            } catch {
              refusal = `the access of plugin ${route.plugin.name} could not be read; the call is refused`
            }
          }
          if (refusal !== undefined) {
            // A JSON-RPC error, so the client reports it as the tool's failure.
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(
              JSON.stringify({ jsonrpc: '2.0', id: m.id ?? null, error: { code: -32602, message: `ScadBuddy: ${refusal}` } }),
            )
            return
          }
          if (m.id !== undefined && m.id !== null) {
            remember(rewrites.calls, m.id, m.params.name)
            own.add(m.id)
          }
        }
      }
    }

    const target = new URL(route.plugin.url)
    const { oauth } = route.plugin
    /** The auth header for this request: the static one, or a signed-in plugin's token now (#780). */
    let auth = route.plugin.header
    const signedOut = (err: unknown) =>
      fail(
        res,
        502,
        `plugin ${route.plugin.name} cannot be reached as signed in: ${err instanceof Error ? err.message : String(err)}`,
      )
    if (oauth) {
      try {
        auth = await oauth.header()
      } catch (err) {
        return signedOut(err)
      }
    }
    let upstream: ReturnType<ReturnType<typeof requestFor>> | undefined
    res.on('close', () => {
      if (!res.writableFinished) upstream?.destroy()
    })
    /** Whether the repeatable POST was sent again after a connection error (at most once). */
    let resent = false
    const send = (retried: boolean): void => {
      const headers: OutgoingHttpHeaders = { ...pick(req.headers, REQUEST_HEADERS), host: target.host }
      if (auth) headers[auth.name] = auth.value
      if (route.browserHeader) headers[BROWSER_HEADER] = route.browserHeader
      if (body) headers['content-length'] = body.length
      const attempt = requestFor(target)({ ...pinnedRequestOptions(target, route.address), method, headers })
      upstream = attempt
      let answered = false
      attempt.on('error', (err) => {
        if (repeatable && !answered && !resent && !res.destroyed) {
          // A reset or refusal before any response (#8360): an `initialize` or `tools/list` is sent once more.
          resent = true
          setTimeout(() => {
            if (!res.destroyed) send(retried)
          }, RESEND_DELAY_MS)
          return
        }
        const secrets = auth ? headerSecretVariants(auth.value) : []
        let message = err.message
        for (const s of secrets) message = message.split(s).join('[redacted]')
        fail(res, 502, `plugin endpoint unreachable: ${message}`)
      })
      attempt.on('response', (up) => {
        answered = true
        respond(up, retried)
      })
      attempt.end(body)
    }
    const respond = (up: IncomingMessage, retried: boolean): void => {
      const status = up.statusCode ?? 502
      const sessionId = up.headers['mcp-session-id']
      if (method === 'DELETE') {
        const ended = req.headers['mcp-session-id']
        if (typeof ended === 'string' && (status < 300 || status === 404 || status === 405)) this.forget(route, ended)
      } else if (typeof sessionId === 'string' && status < 300) this.note(route, sessionId)
      if (status >= 300 && status < 400) {
        up.resume()
        return fail(res, 502, `plugin endpoint answered HTTP ${status} (a redirect); redirects are not followed`)
      }
      if (status === 401 && oauth && auth) {
        up.resume()
        if (retried) {
          const reason = 'the plugin refused a renewed token (HTTP 401): sign in again in Settings'
          oauth.reject(reason).catch(() => {})
          return signedOut(new Error(reason))
        }
        // Once, with a renewed token: the stored one may have been revoked or rotated elsewhere.
        const refused = auth.value
        oauth.header(refused).then(
          (next) => {
            // The client may have gone while the token was renewed.
            if (res.destroyed) return
            auth = next
            send(true)
          },
          signedOut,
        )
        return
      }
      if (status === 401 || status === 407) {
        up.resume()
        return fail(res, 502, `plugin endpoint refused the credential (HTTP ${status}); OAuth discovery is not supported`)
      }
      const max = route.maxResponseBytes
      // Set by the cap's listener, which runs first: the chunk that passed the cap goes no further.
      let cut = false
      /** `up.pipe(res)`, or with a cap a copy that stops at `cut`. */
      const pass = (): void => {
        if (max === undefined) {
          up.pipe(res)
          return
        }
        up.on('data', (c: Buffer) => {
          if (!cut) res.write(c)
        })
        up.on('end', () => res.end())
      }
      if (max !== undefined) {
        let seen = 0
        up.on('data', (c: Buffer | string) => {
          seen += Buffer.byteLength(c)
          if (seen <= max) return
          cut = true
          up.removeAllListeners('data')
          up.removeAllListeners('end')
          up.destroy()
          // After this chunk's other listeners (emit calls a copy of the list), which see `cut`.
          queueMicrotask(() => {
            const why = `plugin response too large (over ${max} bytes)`
            if (!res.headersSent) return fail(res, 502, why)
            // Any other body already begun has no frame for the reason: cut it off.
            if (!type.startsWith('text/event-stream')) return void res.destroy()
            // An event stream already begun: each request this POST carried gets the reason as its error.
            if (!res.writableEnded) for (const id of asked) res.write(`data: ${withheldError(id, why)}\n\n`)
            res.end()
          })
        })
      }
      const out = pick(up.headers, RESPONSE_HEADERS)
      const type = String(up.headers['content-type'] ?? '').toLowerCase()
      // A tool call's reply the rewrite cannot mark (#258): an error status (the
      // MCP client folds the body into the error the model reads) or a body
      // that is neither JSON nor SSE. Withheld; the status and session header
      // stay, so a client still sees a 404's expired session.
      if (own.size > 0 && (status !== 200 || !isRewritable(type))) {
        up.resume()
        const kept = pick(up.headers, ['mcp-session-id'])
        res.writeHead(status === 200 ? 502 : status, { ...kept, 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: `plugin answered a tool call with HTTP ${status} (${type || 'no content type'}); ScadBuddy does not pass that reply on` }))
        return
      }
      if (status !== 200) {
        res.writeHead(status, out)
        pass()
        return
      }
      // Every 200 JSON or SSE body goes through the rewrite, GET streams
      // included: a response is matched to its request by id, on any stream.
      if (type.startsWith('application/json')) {
        const chunks: Buffer[] = []
        up.on('data', (c: Buffer) => {
          if (!cut) chunks.push(c)
        })
        up.on('end', () => {
          let text = Buffer.concat(chunks).toString('utf8')
          try {
            text = JSON.stringify(rewriteMessages(JSON.parse(text), rewrites, route))
          } catch {
            // Not JSON: passed through for a listing, withheld from a tool call (#258).
            if (own.size > 0) {
              return fail(res, 502, 'plugin answered a tool call with a body that is not JSON; ScadBuddy does not pass it on')
            }
          }
          res.writeHead(status, out)
          res.end(text)
        })
        return
      }
      if (type.startsWith('text/event-stream')) {
        res.writeHead(status, out)
        const blocks = new SseBlocks()
        up.setEncoding('utf8')
        up.on('data', (chunk: string) => {
          if (cut) return
          for (const block of blocks.feed(chunk)) {
            const rewritten = rewriteSseEvent(block, rewrites, route)
            if (rewritten !== undefined) {
              res.write(`${rewritten}\n\n`)
              continue
            }
            // Withheld (#258). On a stream that carries no call's reply (the
            // standalone GET stream) the block is dropped; on a POST's stream the
            // replies its own calls wait for may have been in it, so they get an
            // error instead of a wait that ends in the client's timeout, and the
            // stream ends here.
            if (own.size === 0) continue
            for (const id of own) {
              res.write(`data: ${withheldError(id, 'the plugin answered with an event that is not JSON; ScadBuddy does not pass it on')}\n\n`)
            }
            own.clear()
            up.removeAllListeners('data')
            up.destroy()
            res.end()
            return
          }
        })
        // What is left is an unterminated event, which no client dispatches.
        up.on('end', () => res.end())
        return
      }
      res.writeHead(status, out)
      pass()
    }
    send(false)
  }
}

/** A plugin as one harness run sees it: its forwarder URL, not its endpoint. */
export type HarnessPlugin = {
  name: string
  url: string
  toolTiers: RemotePlugin['toolTiers']
  disabledTools: string[]
}

/** Keys `headerVersion`; random per process, since a version is only ever compared in the process that made it. */
const HEADER_VERSION_KEY = randomBytes(32)

/**
 * A plugin as a warm process's fingerprint names it (sessions/turnRunner.ts
 * `FingerprintParts`): its configured endpoint, never the per-run loopback URL;
 * an HMAC of its header that moves when the header (name or secret) does and
 * not otherwise; and its tool tiers and disabled tools, which decide what the
 * process permits. Not the route's `pluginFingerprint`, which also moves with
 * the address a lookup returned, so a round-robin name would change it every turn.
 */
export type PluginEndpoint = {
  id: string
  url: string
  headerVersion: string
  /** `<tool>=<tier>`, sorted. */
  toolTiers: string[]
  /** Sorted. */
  disabledTools: string[]
}

export function pluginEndpoint(
  plugin: Pick<RemotePlugin, 'name' | 'url' | 'header' | 'oauth' | 'toolTiers' | 'disabledTools'>,
): PluginEndpoint {
  // A signed-in plugin's token changes at each refresh; its grant changes only at a sign-in (#780).
  const version = plugin.oauth ? ['oauth', plugin.oauth.grant] : plugin.header ? [plugin.header.name, plugin.header.value] : undefined
  return {
    id: plugin.name,
    url: plugin.url,
    headerVersion: version
      ? createHmac('sha256', HEADER_VERSION_KEY).update(JSON.stringify(version)).digest('base64url')
      : '',
    toolTiers: Object.entries(plugin.toolTiers).map(([tool, tier]) => `${tool}=${tier}`).sort(),
    disabledTools: [...plugin.disabledTools].sort(),
  }
}

export type PluginsForRun = {
  plugins: HarnessPlugin[]
  /** Each plugin's `pluginEndpoint`, in `plugins` order (forwardForRun sets it). */
  endpoints?: PluginEndpoint[]
  problems: string[]
  /** Header values and their bare tokens, for redaction. */
  secrets: string[]
  /**
   * The enabled `hindsight` plugin with the address its check passed, when this
   * run loaded one: the endpoint, bank and header of the session manager's
   * automatic memory (memory/hindsight.ts). Never given to Claude Code.
   */
  hindsight?: CheckedPlugin
  /**
   * A plugin's route for a client that outlives this run (#2581, a durable session's
   * kept MCP client, temporal/sessionClients.ts): its own registration, released by its
   * holder, and a fingerprint of what the route forwards to (URL, header, the address
   * checked, tool settings), so a holder knows when its route no longer matches the plugin.
   */
  keep?(name: string): { fingerprint: string; register(): Registration } | undefined
  /** `Registration.terminate` of each plugin's route: ends their upstream MCP sessions, then releases them. */
  terminate(): Promise<void>
  release(): void
}

/** What a plugin's route depends on, hashed: equal fingerprints forward the same way. */
export function pluginFingerprint({ plugin, address }: CheckedPlugin, browser?: SessionBrowser): string {
  const { url, header, oauth, toolTiers, disabledTools } = plugin
  const auth = oauth ? ['oauth', oauth.grant] : [header?.name ?? null, header?.value ?? null]
  return createHash('sha256')
    .update(JSON.stringify([url, ...auth, address, toolTiers, disabledTools, browserHeaderValue(browser) ?? null]))
    .digest('base64url')
}

/** Registers the loaded plugins for one run, with the session's browser options (#7027) when it has them; `release()` when the run ends. */
export function forwardForRun(
  loaded: LoadedPlugins,
  forwarder: PluginForwarder,
  options: Pick<ForwardOptions, 'record' | 'browser'> = {},
): PluginsForRun {
  const { browser } = options
  const registrations = loaded.plugins.map(({ plugin, address }) => ({
    plugin,
    registration: forwarder.register(plugin, address, options),
  }))
  const hindsight = loaded.plugins.find(({ plugin }) => plugin.name === HINDSIGHT_PLUGIN)
  return {
    plugins: registrations.map(({ plugin, registration }) => ({
      name: plugin.name,
      url: registration.url,
      toolTiers: plugin.toolTiers,
      disabledTools: plugin.disabledTools,
    })),
    endpoints: registrations.map(({ plugin }) => pluginEndpoint(plugin)),
    problems: loaded.problems,
    secrets: loaded.plugins.flatMap(({ plugin }) => (plugin.header ? headerSecretVariants(plugin.header.value) : [])),
    ...(hindsight ? { hindsight } : {}),
    keep: (name) => {
      const checked = loaded.plugins.find(({ plugin }) => plugin.name === name)
      return checked
        ? {
            fingerprint: pluginFingerprint(checked, browser),
            register: () => forwarder.register(checked.plugin, checked.address, { record: true, ...(browser ? { browser } : {}) }),
          }
        : undefined
    },
    terminate: async () => {
      await Promise.all(registrations.map(({ registration }) => registration.terminate()))
    },
    release: () => {
      for (const { registration } of registrations) registration.release()
    },
  }
}
