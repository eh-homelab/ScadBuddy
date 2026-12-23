import { randomBytes } from 'node:crypto'
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import {
  DEFAULT_MAX_REQUEST_BODY_SIZE,
  readRequestBody,
  requestBodyTooLargeMessage,
} from '@modelcontextprotocol/sdk/server/requestBody.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import { context, propagation, ROOT_CONTEXT, trace } from '@opentelemetry/api'
import type { Context, Hono } from 'hono'
import type { AuditLog } from '../audit/log.js'
import {
  authenticate,
  type McpAuthSettings,
  mcpAuthResolver,
  mcpTransportProblem,
  oidcContext,
  type OidcRuntime,
} from '../auth/authenticate.js'
import { type OidcProvider, protectedResourceMetadata, RESOURCE_METADATA_PATH } from '../auth/oidc.js'
import type { Principal } from '../auth/principal.js'
import type { TokenStore } from '../auth/tokens.js'
import type { OriginPolicy } from '../http/origins.js'
import { requestFacts, type RemoteAddress } from '../routes/guard.js'
import { installResources } from '../resources/server.js'
import type { ResourceHub } from '../resources/hub.js'
import { createExternalServer, refreshOfferedTools } from '../tools/projections.js'
import type { Tool, ToolServices } from '../tools/registry.js'
import { recordFailure, tracer } from '../telemetry/trace.js'
import { BoundedEventStore } from './eventStore.js'
import { RELAY_IDLE_SECONDS_MAX } from './relayRows.js'
import { DEFAULT_MCP_MAX_SESSIONS_PER_CALLER, MAX_MCP_SESSIONS } from './sessionLimit.js'
import { directoryIdleMs, type McpSessionRelay, type RelayedRequest, sessionHash } from './sessionRelay.js'
import { mountMcpUploads } from './uploads.js'

// `/mcp`: the external projection over the MCP Streamable HTTP transport
// (spec D5, §8.3–§8.4; https://modelcontextprotocol.io/specification/2025-06-18/basic/transports).
// POST carries requests and is answered as SSE when a call streams progress;
// GET opens the server→client stream (resource notifications, #264,
// src/resources/); DELETE
// ends the session. Every request, on every method, passes the same gates in
// this order: HTTPS → Origin → auth mode → principal; only then does the MCP
// SDK's web-standard transport see it. HTTPS and Origin come from the one shared
// allowlist (src/http/origins.ts), the same one the credential routes use.
//
// Session ids are credentials here (see `newSessionId`): nothing in this
// module logs them, and nothing added to it may.

export type McpEndpointDeps = {
  tools: readonly Tool[]
  services: ToolServices
  tokens: TokenStore
  /** Every tool call over /mcp is recorded here (#258, audit/log.ts). */
  audit?: AuditLog | undefined
  /**
   * Read per request, so a Settings change (#255) applies without a restart.
   * If it throws (settings unreadable, database blip), the request is handled
   * fail-closed: `bearer` mode with a token store that verifies nothing.
   */
  authSettings: () => McpAuthSettings | Promise<McpAuthSettings>
  /**
   * `oidc` mode (#262): the JWT verifier with its metadata and JWKS caches.
   * Left out, JWTs are refused and only bearer tokens work in that mode.
   */
  oidc?: OidcProvider | undefined
  /**
   * SCADBUDDY_PUBLIC_URL: the resource URI (`<origin>/mcp`) and the metadata
   * URL are made from it, never from the request's Host.
   */
  publicUrl?: string | undefined
  /**
   * The `scadbuddy://` resources and their subscriptions (#264,
   * src/resources/). Left out, the server offers tools only.
   */
  resources?: ResourceHub | undefined
  /** Open sessions across everyone: a backstop (default `MAX_MCP_SESSIONS`). */
  maxSessions?: number
  /**
   * Open sessions per caller (default `DEFAULT_MCP_MAX_SESSIONS_PER_CALLER`), so
   * one caller cannot take the global allowance from everyone else. A caller is
   * its token; in `disabled` mode, where every session is its own principal, it
   * is the client address. A function is read each time a session opens
   * (main.ts passes mcp/sessionLimit.ts `mcpSessionsPerCaller`).
   */
  maxSessionsPerCaller?: number | (() => number | Promise<number>)
  /** A session with no request for this long is ended (default 1 h). */
  idleSessionMs?: number
  /** How often idle sessions are swept, on a timer of its own (default 1 min). */
  sweepIntervalMs?: number
  /**
   * Sessions across replicas (#2086, mcp/sessionRelay.ts): a request for a
   * session another replica holds is relayed to it, and the session limits
   * count every replica's sessions. Left out, a session is served only by the
   * replica that opened it.
   */
  relay?: McpSessionRelay | undefined
}

type Session = {
  transport: WebStandardStreamableHTTPServerTransport
  server: McpServer
  /** Stops this session's resource notifications. */
  detach: () => void
  principalId: string
  /** What `maxSessionsPerCaller` counts by. */
  callerKey: string
  lastSeen: number
  /** The session id's SHA-256: the relay's name for it. */
  hash: string
}

/**
 * Headers a relayed request does not carry: those of the hop, and the
 * credentials, which would otherwise sit in a Postgres row (sessionRelay.ts).
 * Auth has run on the replica the request reached, which relays the principal;
 * the owner puts the session id back from the session it finds.
 */
const NOT_RELAYED: ReadonlySet<string> = new Set([
  'host',
  'connection',
  'content-length',
  'transfer-encoding',
  'keep-alive',
  'authorization',
  'proxy-authorization',
  'cookie',
  'mcp-session-id',
])

/** What `mountMcp` hands back: the open-session count and a shutdown hook. */
export type McpHandle = { sessions: () => number; close: () => Promise<void> }

function callerKey(principal: Principal): string {
  return principal.kind === 'anonymous' ? `anonymous@${principal.clientIp ?? 'unknown'}` : principal.id
}

/**
 * A new `Mcp-Session-Id`: 256 bits from the OS CSPRNG (`crypto.randomBytes`),
 * base64url so it stays within the visible-ASCII range the transport spec
 * allows. The MCP spec says the id "SHOULD be globally unique and
 * cryptographically secure" (Streamable HTTP, Session Management,
 * https://modelcontextprotocol.io/specification/2025-06-18/basic/transports#session-management),
 * as does the SDK's `sessionIdGenerator` doc. A random UUID has only 122
 * random bits, hence not `randomUUID()`.
 */
export function newSessionId(): string {
  return randomBytes(32).toString('base64url')
}

/**
 * `disabled` mode has no credential, so every caller authenticates as the
 * same `anonymous`. To keep anonymous clients apart, the session id itself is
 * the capability: each anonymous session gets its own principal id,
 * `anonymous:<sessionId>`, and with it its own pending actions and session.
 * Holding the id is what lets a request act in that session, so in
 * `disabled` mode the session id is the ONLY thing separating LAN clients
 * from one another. That follows from the operator's decision to trust the
 * network (spec §8.3); their tier (full access by default) is unchanged.
 */
function sessionPrincipal(principal: Principal, sessionId: string): Principal {
  return principal.kind === 'anonymous' ? { ...principal, id: `anonymous:${sessionId}` } : principal
}

function authInfoFor(principal: Principal): AuthInfo {
  // The token itself is not carried further; tools only need who is calling.
  return { token: '', clientId: principal.id, scopes: [...principal.tiers], extra: { principal } }
}

function jsonRpcError(status: number, code: number, message: string): Response {
  return Response.json({ jsonrpc: '2.0', error: { code, message }, id: null }, { status })
}

// What a client may send an MCP server (the SDK's types.ts). A span name is
// only ever one of these or `unknown`, never caller-chosen text.
const MCP_METHODS: ReadonlySet<string> = new Set([
  'initialize',
  'ping',
  'tools/list',
  'tools/call',
  'resources/list',
  'resources/read',
  'resources/templates/list',
  'resources/subscribe',
  'resources/unsubscribe',
  'prompts/list',
  'prompts/get',
  'completion/complete',
  'logging/setLevel',
  'notifications/initialized',
  'notifications/cancelled',
  'notifications/progress',
  'notifications/roots/list_changed',
])

/** The JSON-RPC method of a parsed POST body, for its span name; `unknown` unless it is a known MCP method. A batch is named after its first method. */
export function mcpMethodOf(body: unknown): string {
  const first: unknown = Array.isArray(body) ? body[0] : body
  const method = typeof first === 'object' && first !== null ? (first as { method?: unknown }).method : undefined
  return typeof method === 'string' && MCP_METHODS.has(method) ? method : 'unknown'
}

/**
 * A POST body, read once and parsed once, under the transport's own bound.
 * The span is named from it and the transport is handed it as `parsedBody`,
 * so nothing is cloned or parsed twice. A body over the bound is answered as
 * the transport would; one that is not JSON goes to the transport as text, so
 * it answers it exactly as before (415 for the wrong type, else 400).
 */
async function readPost(request: Request): Promise<{ parsedBody: unknown } | { request: Request } | Response> {
  const body = await readRequestBody(request, DEFAULT_MAX_REQUEST_BODY_SIZE)
  if (body.tooLarge) return jsonRpcError(413, -32000, requestBodyTooLargeMessage(DEFAULT_MAX_REQUEST_BODY_SIZE))
  try {
    return { parsedBody: JSON.parse(body.text) as unknown }
  } catch {
    return { request: new Request(request.url, { method: 'POST', headers: request.headers, body: body.text }) }
  }
}

type Handle = (request: Request, options: { parsedBody?: unknown }) => Promise<Response>

/**
 * `agent.mcp/<method>` around one POST (spec 2026-10-01 §5.4). Under the HTTP
 * instrumentation's server span in production; where there is none (tests, or
 * an untraced listener), the caller's `traceparent` is continued here. GET is
 * the SSE stream (left untraced, telemetry/setup.ts) and DELETE has no method.
 */
async function traced(request: Request, handle: Handle): Promise<Response> {
  if (request.method !== 'POST') return handle(request, {})
  const active = context.active()
  const parent = trace.getSpan(active)
    ? active
    : propagation.extract(ROOT_CONTEXT, request.headers, {
        keys: (headers) => [...headers.keys()],
        get: (headers, key) => headers.get(key) ?? undefined,
      })
  const span = tracer().startSpan('agent.mcp', {}, parent)
  try {
    // Read for the transport whether or not the span is kept; naming it costs
    // no second read or parse.
    const read = await readPost(request)
    if (read instanceof Response) {
      span.setAttribute('http.response.status_code', read.status)
      span.end()
      return read
    }
    if ('parsedBody' in read) {
      const method = mcpMethodOf(read.parsedBody)
      span.updateName(`agent.mcp/${method}`)
      span.setAttribute('rpc.method', method)
    }
    const response = await context.with(trace.setSpan(parent, span), () =>
      'parsedBody' in read ? handle(request, { parsedBody: read.parsedBody }) : handle(read.request, {}),
    )
    span.setAttribute('http.response.status_code', response.status)
    // An SSE answer is returned before the tool has finished: the span ends
    // when its body does (or is cancelled), so it outlives its children. The
    // body is passed through chunk by chunk, never buffered.
    if (response.body && response.headers.get('content-type')?.includes('text/event-stream')) {
      const reader = response.body.getReader()
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const { done, value } = await reader.read()
            if (done) {
              span.end()
              controller.close()
            } else controller.enqueue(value)
          } catch (err) {
            recordFailure(span, err)
            span.end()
            controller.error(err)
          }
        },
        async cancel(reason) {
          span.end()
          await reader.cancel(reason)
        },
      })
      return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers })
    }
    span.end()
    return response
  } catch (err) {
    recordFailure(span, err)
    span.end()
    throw err
  }
}

/** What /mcp shares with the rest of the app: the origin allowlist and how to read the peer. */
export type McpHttpContext = { origins: OriginPolicy; remoteAddress: RemoteAddress }

export function mountMcp(
  app: Hono,
  deps: McpEndpointDeps,
  http: McpHttpContext,
): McpHandle {
  const sessions = new Map<string, Session>()
  const maxSessions = deps.maxSessions ?? MAX_MCP_SESSIONS
  const perCaller = deps.maxSessionsPerCaller ?? DEFAULT_MCP_MAX_SESSIONS_PER_CALLER
  const idleSessionMs = deps.idleSessionMs ?? 60 * 60_000
  // The relay's CRUD routes take an idle window of at most a week: refused here, never cut short there.
  if (deps.relay && directoryIdleMs(idleSessionMs) / 1000 > RELAY_IDLE_SECONDS_MAX) {
    throw new RangeError(`idleSessionMs is past the MCP relay's ${RELAY_IDLE_SECONDS_MAX} s idle window`)
  }
  // Sweeps on a timer, not only when a session opens, so an abandoned session
  // (dropped without DELETE) is ended promptly even when nobody else connects.
  // unref'd: it never keeps the process alive; `close` stops it.
  const sweeper = setInterval(() => void sweep(performance.now()), deps.sweepIntervalMs ?? 60_000)
  sweeper.unref()

  /** Sessions by `hash`, for the requests other replicas relay here. */
  const byHash = new Map<string, string>()
  /** Sessions served here whose directory row could not be written: `counts` cannot see them (#2213). */
  const unregistered = new Set<string>()
  const relay = deps.relay

  async function end(id: string): Promise<void> {
    const session = sessions.get(id)
    sessions.delete(id)
    unregistered.delete(id)
    if (!session) return
    byHash.delete(session.hash)
    session.detach()
    await Promise.all([session.server.close().catch(() => {}), relay?.remove(session.hash)])
  }

  /** Serves `request` on `session`, which is held here, as `principal`. */
  async function serveHere(session: Session, principal: Principal, request: Request): Promise<Response> {
    // A session belongs to whoever opened it: the same token for bearer
    // callers, the holder of the session id for anonymous ones. Another
    // principal, even a valid one, may not ride on it.
    if (session.principalId !== principal.id) return jsonRpcError(403, -32001, 'Session belongs to another caller')
    session.lastSeen = performance.now()
    void relay?.touch(session.hash)
    await refreshOfferedTools(session.server)
    return traced(request, (req, options) => session.transport.handleRequest(req, { ...options, authInfo: authInfoFor(principal) }))
  }

  // Requests other replicas relay here, for sessions this replica holds. The
  // relaying replica has already passed them through every gate below and
  // worked out the principal; the session's own check still applies.
  relay?.serve({
    run: async (hash, principal, request) => {
      const id = byHash.get(hash)
      const session = id === undefined ? undefined : sessions.get(id)
      if (id === undefined || !session) {
        await relay.remove(hash)
        return jsonRpcError(404, -32001, 'Session not found')
      }
      const headers = new Headers(request.headers)
      headers.set('mcp-session-id', id)
      return serveHere(session, sessionPrincipal(principal, id), new Request(request, { headers }))
    },
  })

  /**
   * `request`, for a session another replica holds, sent there as `principal`
   * (the caller as authenticated, not yet tied to the session); 404 when no
   * replica has it.
   */
  async function relayed(sessionId: string, principal: Principal, request: Request): Promise<Response> {
    if (!relay) return jsonRpcError(404, -32001, 'Session not found')
    let body: string | null = null
    if (request.method === 'POST') {
      const read = await readRequestBody(request, DEFAULT_MAX_REQUEST_BODY_SIZE)
      if (read.tooLarge) return jsonRpcError(413, -32000, requestBodyTooLargeMessage(DEFAULT_MAX_REQUEST_BODY_SIZE))
      body = read.text
    }
    const forwarded: RelayedRequest = {
      method: request.method,
      url: request.url,
      headers: [...request.headers.entries()].filter(([name]) => !NOT_RELAYED.has(name.toLowerCase())),
      body,
    }
    let response: Response | undefined
    try {
      response = await relay.forward(sessionHash(sessionId), principal, forwarded, request.signal)
    } catch (err) {
      if (request.signal.aborted) return new Response(null, { status: 499 })
      console.error(`mcp: relaying a request failed: ${err instanceof Error ? err.message : String(err)}`)
      return jsonRpcError(503, -32000, 'The MCP session could not be reached; try again later')
    }
    return response ?? jsonRpcError(404, -32001, 'Session not found')
  }

  /** Open sessions, across every replica when there is a relay (this replica's alone if it cannot be read). */
  async function openSessions(key: string): Promise<{ total: number; caller: number }> {
    if (relay) {
      try {
        const counted = await relay.counts(key, idleSessionMs)
        // Plus this replica's sessions that have no row, which no replica counts.
        let total = counted.total
        let caller = counted.caller
        for (const id of unregistered) {
          const session = sessions.get(id)
          if (!session) continue
          total += 1
          if (session.callerKey === key) caller += 1
        }
        return { total, caller }
      } catch (err) {
        console.error(`mcp: counting sessions failed, counting this replica's: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    return { total: sessions.size, caller: [...sessions.values()].filter((s) => s.callerKey === key).length }
  }

  async function sweep(now: number): Promise<void> {
    for (const [id, session] of sessions) {
      if (now - session.lastSeen > idleSessionMs) await end(id)
    }
  }

  /** The configured auth, or fail-closed bearer when it cannot be read. */
  const resolveAuth = mcpAuthResolver(deps.authSettings, deps.tokens)

  const oidc: OidcRuntime | undefined = deps.oidc ? { provider: deps.oidc, publicUrl: deps.publicUrl } : undefined

  // RFC 9728 Protected Resource Metadata for /mcp: at the well-known root,
  // which the 401 challenge names, and at the path-inserted form of §3.1
  // (`/.well-known/oauth-protected-resource/mcp`) that clients also probe.
  // Served only while `oidc` mode can run; in `bearer` and `disabled` mode
  // there is no authorization server to name, so both are 404 (#262). The
  // document is public, like the IdP's own metadata.
  const metadata = async (c: Context) => {
    let settings: McpAuthSettings
    try {
      settings = await deps.authSettings()
    } catch {
      return c.json({ error: 'the MCP auth settings cannot be read' }, 503)
    }
    const ctx = oidcContext(settings, oidc)
    if (!ctx || !deps.publicUrl) return c.json({ error: 'OAuth is not enabled for /mcp' }, 404)
    c.header('Cache-Control', 'max-age=300')
    return c.json(protectedResourceMetadata(ctx.config, deps.publicUrl))
  }
  app.get(RESOURCE_METADATA_PATH, metadata)
  app.get(`${RESOURCE_METADATA_PATH}/mcp`, metadata)

  // PUT /mcp/workspace/<path> (#4550, mcp/uploads.ts): a file into the caller's own
  // workspace, behind the same gates and auth as /mcp.
  mountMcpUploads(app, { workspace: deps.services.workspace, audit: deps.audit, resolveAuth, oidc }, http)

  app.all('/mcp', async (c) => {
    const request = c.req.raw
    const facts = requestFacts(c, http.remoteAddress)
    const clientAddress = facts.peer

    const refused = mcpTransportProblem(facts, http.origins, request.url)
    if (refused) return refused
    const { settings, tokens } = await resolveAuth()
    if (!['GET', 'POST', 'DELETE'].includes(request.method)) {
      return new Response(null, { status: 405, headers: { Allow: 'GET, POST, DELETE' } })
    }

    const auth = await authenticate(request, { settings, tokens, clientAddress, oidc })
    if (!auth.ok) return auth.response

    const sessionId = request.headers.get('mcp-session-id')
    if (sessionId !== null) {
      const session = sessions.get(sessionId)
      return session
        ? serveHere(session, sessionPrincipal(auth.principal, sessionId), request)
        : relayed(sessionId, auth.principal, request)
    }

    if (request.method !== 'POST') return jsonRpcError(400, -32000, 'Mcp-Session-Id header is required')
    await sweep(performance.now())
    const key = callerKey(auth.principal)
    const open = await openSessions(key)
    const maxPerCaller = typeof perCaller === 'function' ? await perCaller() : perCaller
    if (open.caller >= maxPerCaller) {
      return jsonRpcError(
        429,
        -32000,
        `This caller already has ${open.caller} open MCP sessions (the limit is ${maxPerCaller}); end one with DELETE /mcp`,
      )
    }
    if (open.total >= maxSessions) return jsonRpcError(503, -32000, 'Too many MCP sessions; try again later')

    // Minted before the transport so the anonymous principal can carry it
    // from the initialize request on.
    const id = newSessionId()
    const principal = sessionPrincipal(auth.principal, id)
    const server = createExternalServer(deps.tools, deps.services, deps.audit)
    const { detach } = deps.resources
      ? installResources(server, { tools: deps.tools, services: deps.services, hub: deps.resources, audit: deps.audit })
      : { detach: () => {} }
    const transport: WebStandardStreamableHTTPServerTransport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: () => id,
      eventStore: new BoundedEventStore(),
      onsessioninitialized: async (sid) => {
        const hash = sessionHash(sid)
        sessions.set(sid, { transport, server, detach, principalId: principal.id, callerKey: key, lastSeen: performance.now(), hash })
        byHash.set(hash, sid)
        // Before the initialize answer leaves: the client's next request may
        // reach another replica, which finds the session by this row.
        await relay?.register(hash, key).catch((err: unknown) => {
          unregistered.add(sid)
          console.error(`mcp: recording a session for other replicas failed; it is served here only: ${err instanceof Error ? err.message : String(err)}`)
        })
      },
      onsessionclosed: (sid) => {
        void end(sid)
      },
    })
    await refreshOfferedTools(server)
    await server.connect(transport)
    const response = await traced(request, (req, options) =>
      transport.handleRequest(req, { ...options, authInfo: authInfoFor(principal) }),
    )
    // Not an initialize request: the transport answered 400 and no session exists.
    if (transport.sessionId === undefined) {
      detach()
      await server.close().catch(() => {})
    }
    return response
  })

  return {
    sessions: () => sessions.size,
    close: async () => {
      clearInterval(sweeper)
      await Promise.all([...sessions.keys()].map(end))
      relay?.close()
    },
  }
}
