import { Hono } from 'hono'
import type { UpgradeWebSocket } from 'hono/ws'
import { aiStatus, type AiStatus, type CredentialState } from './aiStatus.js'
import type { AgentData } from './api/dataHealth.js'
import type { AccessStore } from './access/store.js'
import type { AuditRepo } from './audit/log.js'
import type { Attachments } from './attachments/store.js'
import { auditWrites, RefusalCoalescer } from './audit/writes.js'
import type { CredentialRepo, SettingsRepo } from './credentials.js'
import type { Resolver } from './http/egress.js'
import { forwardLastEvent } from './http/lastEvent.js'
import type { OriginPolicy } from './http/origins.js'
import { type McpEndpointDeps, type McpHandle, mountMcp } from './mcp/http.js'
import type { RemoteAddress } from './routes/guard.js'
import { ROUTES } from './routes/index.js'
import { ready as areasReady } from './routes/module.js'
import type { TemporalHealth } from './temporal/worker.js'
import type { TabHub } from './bridge/hub.js'
import type { SessionManager } from './sessions/manager.js'
import { type BrowserSessions, personSessions } from './auth/browserSession.js'
import type { AuthMode } from './config.js'

// The HTTP surface. Hono per spec §4.5: web-standard Request/Response and
// direct streaming. /healthz, /readyz and /mcp (when `mcp` is given; #251, mcp/http.ts) are
// here; every other route group is a file in routes/ that exports `route`
// (routes/module.ts), registered below without an edit to this file: among them
// /api/v1/ai/status (routes/status.ts) and the session routes and the assistant's
// chat socket (#300, #256, routes/sessions.ts, routes/chat.ts).
//
// Every response carries `X-ScadBuddy-Service: agent`, so a request through
// the ingress shows which container answered it (spec §4.2: the agent's paths
// must win over the backend's /api/v1/*; docs/ai/operating.md has the check).

export type Probe = () => Promise<boolean>

/**
 * What the app is built from. Only what `/healthz`, `/mcp` and several route groups
 * share is declared here; a dependency only one route group needs is declared in that
 * group's file, by augmenting this interface (routes/module.ts).
 */
export interface AppDeps {
  /** The agent's data, which is the API's (#5299 step 12; api/dataHealth.ts). */
  database: AgentData
  backend: Probe
  credentials: CredentialRepo
  remoteAddress: RemoteAddress
  /** The tool-access store (#2171), shared by the plugins, plugin packages and capabilities routes. */
  access?: AccessStore | undefined
  /** `ai_settings` (credentials.ts SettingsStore), shared by the settings routes (session limits #790, routes/sessionLimits.ts, ...), which answer 503 without it. */
  settings?: SettingsRepo | undefined
  /** Which origins may write (SCADBUDDY_PUBLIC_URL, SCADBUDDY_AGENT_TRUSTED_PROXIES; src/http/origins.ts). */
  origins: OriginPolicy
  /** Gateway host resolver for the SSRF check; the system resolver when omitted. */
  resolveHost?: Resolver
  /** Upper bound on each step of /healthz that asks the API (the credential list, its key). */
  healthTimeoutMs?: number
  /**
   * The external MCP endpoint (src/mcp/http.ts). Left out, there is no /mcp
   * route. It uses the same `origins` policy and `remoteAddress` as the
   * credential routes, so there is one allowlist (src/http/origins.ts).
   */
  mcp?: McpEndpointDeps | undefined
  /**
   * Sessions (#300); the session routes and the chat socket answer 503 without it.
   * Shared by routes/sessions.ts, routes/chat.ts and routes/status.ts.
   */
  sessions?: SessionManager | undefined
  /**
   * The runtime's WebSocket upgrade; without it there is no chat socket (and status
   * says so). Shared by routes/chat.ts and routes/status.ts.
   */
  upgradeWebSocket?: UpgradeWebSocket | undefined
  /**
   * The audit log (#258, audit/log.ts): GET /api/v1/ai/audit reads it (503
   * without it; routes/audit.ts), and credential, MCP token and plugin writes
   * are recorded in it (the middleware in `createApp`). Here because several
   * route groups use it.
   */
  audit?: AuditRepo | undefined
  /**
   * The tabs of the browser bridge (#254, bridge/hub.ts): their socket
   * (routes/bridge.ts), and the chat socket's `tab.bind`. Left out, there is
   * no bridge socket, and the browser_* tools answer "no browser attached".
   */
  tabs?: TabHub | undefined
  /** The agent-tools worker's state (#1055, temporal/worker.ts); left out without SCADBUDDY_TEMPORAL_ADDRESS. */
  temporal?: (() => TemporalHealth) | undefined
  /**
   * The panel's image uploads (#1941, attachments/store.ts): POST
   * /api/v1/ai/attachments stores them (routes/attachments.ts) and the chat
   * socket resolves the ids a message names (routes/chat.ts). Undefined
   * exactly when `sessions` is.
   */
  attachments?: Attachments | undefined
  /**
   * The signed-in sessions (#4975 phase 5, auth/browserSession.ts), read from the backend's
   * `auth_sessions_agent`; without it every request is the anonymous browser user.
   */
  browserSessions?: BrowserSessions | undefined
  /** SCADBUDDY_AUTH_MODE (config.ts); `off` when left out. */
  authMode?: AuthMode | undefined
}

/** Which credential requests are writes, by method (audit/writes.ts). */
function credentialVerb(method: string, path: string): string | undefined {
  const base = '/api/v1/ai/credentials'
  if (path === base) return method === 'PUT' ? 'save' : method === 'DELETE' ? 'delete' : undefined
  if (path === `${base}/entries`) return method === 'POST' ? 'create' : undefined
  if (path === `${base}/order`) return method === 'PUT' ? 'reorder' : undefined
  if (/^\/api\/v1\/ai\/credentials\/entries\/[^/]+\/reset$/.test(path)) return method === 'POST' ? 'reset' : undefined
  if (/^\/api\/v1\/ai\/credentials\/entries\/[^/]+\/name$/.test(path)) return method === 'PUT' ? 'rename' : undefined
  if (/^\/api\/v1\/ai\/credentials\/entries\/[^/]+$/.test(path)) {
    return method === 'PUT' ? 'save' : method === 'DELETE' ? 'delete' : undefined
  }
  return undefined
}

/** MCP token mint and revoke (routes/mcpTokens.ts). */
function tokenVerb(method: string, path: string): string | undefined {
  if (method === 'POST' && path === '/api/v1/ai/mcp-tokens') return 'mint'
  if (method === 'DELETE' && path.startsWith('/api/v1/ai/mcp-tokens/')) return 'revoke'
  return undefined
}

/** A raise of one session's budget (routes/sessions.ts); no other session route is recorded here. */
function budgetVerb(method: string, path: string): string | undefined {
  return method === 'POST' && /^\/api\/v1\/ai\/sessions\/[^/]+\/budget$/.test(path) ? 'session_budget_usd' : undefined
}

/** A fork of a session, or a rename or done (#792); successful ones are recorded by the manager (sessions/manager.ts fork, sessions/edits.ts). */
function sessionWriteVerb(method: string, path: string): string | undefined {
  if (method === 'POST' && /^\/api\/v1\/ai\/sessions\/[^/]+\/fork$/.test(path)) return 'session_fork'
  if (method === 'PATCH' && /^\/api\/v1\/ai\/sessions\/[^/]+$/.test(path)) return 'session_update'
  return undefined
}

/** Which notification channel requests are writes; test sends are not. */
function notifyVerb(method: string, path: string): string | undefined {
  if (path.endsWith('/test')) return undefined
  if (method === 'POST') return 'notify_channel_create'
  if (method === 'PUT') return 'notify_channel_update'
  if (method === 'DELETE') return 'notify_channel_delete'
  return undefined
}

/** Which plugin requests are writes; connection tests are not. */
function pluginVerb(method: string, path: string): string | undefined {
  if (path.endsWith('/test')) return undefined
  // An OAuth sign-in's start and sign-out (#780) are not the plugin's create or delete.
  if (method === 'POST' && path.endsWith('/oauth/start')) return 'sign_in'
  if (method === 'DELETE' && path.endsWith('/oauth')) return 'sign_out'
  const one = path.startsWith('/api/v1/ai/plugins/')
  if (method === 'POST' && !one) return 'create'
  if (method === 'PATCH' && one) return 'update'
  if (method === 'DELETE' && one) return 'delete'
  return undefined
}

export type { AiStatus } from './aiStatus.js'

/**
 * #8647 — the reads that answer with the API's realtime cursor (`http/lastEvent.ts`): those a page
 * judges with `readAgain` at a subscription's confirmation. In each one's answer, what a bus event
 * announces comes only from backend calls made while it serves the request; the rest is code that
 * changes only on a deploy, or state of this pod that no event announces (the capabilities
 * tree's load check, `plugins/packages/install.ts` `packageLoadCheck`, keyed by the pins it reads
 * each time). A read that holds in memory what an event announces stays out: the cursor would
 * vouch for it.
 */
export const CURSOR_ROUTES: readonly string[] = ['/api/v1/ai/plugin-packages', '/api/v1/ai/capabilities']

/** The response header naming the service (see the module comment). */
export const SERVICE_HEADER = 'X-ScadBuddy-Service'

export type Health = {
  status: 'ok'
  ai: AiStatus
  /** Whether the API lists and answers the agent's CRUD areas, where its data is. */
  database: 'ok' | 'unreachable'
  backend: 'ok' | 'unreachable'
  credential: CredentialState
  temporal: TemporalHealth | 'not configured'
}

/** The app, plus `close()` for graceful shutdown: it ends every open `/mcp` session and its sweep, and every session event stream. */
export type AgentApp = Hono & { close: () => Promise<void> }

export function createApp(deps: AppDeps): AgentApp {
  const app = new Hono()
  let mcp: McpHandle | undefined

  app.use('*', async (c, next) => {
    await next()
    try {
      c.res.headers.set(SERVICE_HEADER, 'agent')
    } catch {
      // An immutable response (a WebSocket upgrade's): it goes without.
    }
  })

  // Liveness: always 200 while the process serves HTTP. An unreachable API is
  // REPORTED, not failed on, so an API restart does not restart the container.
  app.get('/healthz', async (c) => {
    const [dataOk, ready, backendOk] = await Promise.all([deps.database.ping(), deps.database.ready(), deps.backend()])
    const { ai, credential } = await aiStatus(deps, dataOk, ready)
    const body: Health = {
      status: 'ok',
      ai,
      database: dataOk ? 'ok' : 'unreachable',
      backend: backendOk ? 'ok' : 'unreachable',
      credential,
      temporal: deps.temporal ? deps.temporal() : 'not configured',
    }
    return c.json(body)
  })

  // For the container's startup probe (#11797): 200 once the data routes answer, so a new pod takes
  // no traffic before that. It asks the API nothing. Like those routes, it does not wait for the
  // input-hash key, which an API with no KEK never releases.
  app.get('/readyz', async (c) =>
    (await areasReady(deps)()) ? c.json({ ready: true }) : c.json({ ready: false, reason: "the API does not serve the agent's CRUD areas yet" }, 503),
  )

  // Credential, MCP token and plugin writes, refused attempts included, go in the
  // audit log (#258). App-wide, like the service header, and mounted before the
  // route groups so it runs around them.
  if (deps.audit) {
    const audit = deps.audit
    // Refusals need no authentication, so they are coalesced per peer and
    // action rather than written one row per request (audit/writes.ts).
    const refusals = new RefusalCoalescer(audit)
    const writes = { audit, remoteAddress: deps.remoteAddress, refusals }
    // `/*` matches the bare path too (Hono), so this covers both sets of routes.
    app.use('/api/v1/ai/credentials/*', auditWrites({ ...writes, kind: 'credential', verb: credentialVerb }))
    // Refused or failed token writes; successful ones are recorded by the
    // token store itself (audit/writes.ts auditedTokenStore), with the token's id.
    app.use('/api/v1/ai/mcp-tokens/*', auditWrites({ ...writes, kind: 'token', verb: tokenVerb, failuresOnly: true }))
    // Hono's `/*` also matches the bare prefix, so this covers POST /api/v1/ai/plugins too.
    app.use('/api/v1/ai/plugins/*', auditWrites({ ...writes, kind: 'plugin', verb: pluginVerb }))
    // The notification channels (#815, routes/notifyChannels.ts); a test send is not a write.
    app.use('/api/v1/ai/notify/*', auditWrites({ ...writes, kind: 'settings', verb: notifyVerb }))
    // Refused or failed raises of a session's budget (#790); a raise that
    // lands is recorded by the manager (sessions/manager.ts raiseBudget).
    app.use('/api/v1/ai/sessions/*', auditWrites({ ...writes, kind: 'settings', verb: budgetVerb, failuresOnly: true }))
    // Refused or failed forks, renames and dones (#792).
    app.use('/api/v1/ai/sessions/*', auditWrites({ ...writes, kind: 'resource', verb: sessionWriteVerb, failuresOnly: true }))
  }

  // Who each `/api/v1/ai/*` request is from (#4975 phase 5, auth/browserSession.ts): the
  // signed-in person whose session cookie it carries, else the anonymous browser user.
  // Before the route groups, so every one of them reads it through `browserUser(c)`.
  app.use('/api/v1/ai/*', personSessions(deps.browserSessions, deps.authMode ?? 'off'))
  // After the session lookup, so only the route's own reads count toward its cursor.
  app.on('GET', [...CURSOR_ROUTES], forwardLastEvent())

  const shutdown = new AbortController()
  for (const { route } of ROUTES) route.register(app, deps, shutdown.signal)

  if (deps.mcp) {
    const database = deps.database
    // /mcp serves only once the API lists every CRUD area the agent wants (api/crudAreas.ts),
    // so its stores never meet an API pod older than their routes.
    // `/mcp/*` matches the bare path too (Hono), so it covers the uploads (mcp/uploads.ts).
    app.use('/mcp/*', async (c, next) => {
      if (!(await database.ready())) {
        return c.json({ error: "AI unavailable: the API does not serve the agent's CRUD areas yet, or has not released the input-hash key" }, 503)
      }
      await next()
    })
    mcp = mountMcp(app, deps.mcp, { origins: deps.origins, remoteAddress: deps.remoteAddress })
  }

  return Object.assign(app, {
    close: async () => {
      shutdown.abort()
      await mcp?.close()
    },
  })
}
