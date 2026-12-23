import type { Hono } from 'hono'
import { z } from 'zod'
import { UI_ACTOR } from '../audit/writes.js'
import type { SettingsRepo } from '../credentials.js'
import type { OriginPolicy } from '../http/origins.js'
import {
  DEFAULT_MCP_MAX_SESSIONS_PER_CALLER,
  MAX_MCP_SESSIONS,
  mcpSessionsPerCaller,
  SETTING_MCP_MAX_SESSIONS_PER_CALLER,
} from '../mcp/sessionLimit.js'
import { type RemoteAddress, uiReadProblem, uiRequestProblem } from './guard.js'
import { ready, type RouteModule } from './module.js'

// /api/v1/ai/settings/mcp-sessions: how many open /mcp sessions one caller may
// hold. Stored in `ai_settings` under `mcp_max_sessions_per_caller`, which /mcp
// reads each time a session opens (mcp/sessionLimit.ts `mcpSessionsPerCaller`), so
// a change applies to the next session; open sessions stay open.
//
//   GET  { max_sessions_per_caller, default, max, stored }
//        `max_sessions_per_caller` is what /mcp applies; `default` is what it
//        applies with the setting unset (SCADBUDDY_MCP_MAX_SESSIONS_PER_CALLER, else
//        `DEFAULT_MCP_MAX_SESSIONS_PER_CALLER`); `stored` says whether the setting is set.
//   PUT  body { max_sessions_per_caller: 1..max | null }  (null: use the default)
//
// Guarded and audited like routes/sessionLimits.ts: the write passes guard.ts
// `uiRequestProblem` and is a `settings` audit row as the browser user, with the
// client address (credentials.ts SettingsStore.set). The read passes
// `uiReadProblem`. Error bodies use `{ detail }`.

export type McpSessionLimitRouteDeps = {
  /** Undefined when this process was not given it (tests). */
  settings: SettingsRepo | undefined
  /** What /mcp applies while the setting is unset. */
  fallback: number
  ready: () => Promise<boolean>
  remoteAddress: RemoteAddress
  origins: OriginPolicy
}

export type McpSessionLimitView = {
  max_sessions_per_caller: number
  default: number
  max: number
  stored: boolean
}

export const MCP_SESSIONS_PATH = '/api/v1/ai/settings/mcp-sessions'

const PutBody = z.strictObject({
  max_sessions_per_caller: z.number().int().min(1).max(MAX_MCP_SESSIONS).nullable(),
})

const NOT_CONFIGURED = 'AI features are not set up in this process'
const NOT_READY = "AI unavailable: the API does not serve the agent's CRUD areas yet"
const WHAT = 'the MCP session limit'

export function registerMcpSessionLimitRoutes(app: Hono, deps: McpSessionLimitRouteDeps): void {
  async function repo(): Promise<SettingsRepo | string> {
    if (!deps.settings) return NOT_CONFIGURED
    return (await deps.ready()) ? deps.settings : NOT_READY
  }

  async function view(settings: SettingsRepo): Promise<McpSessionLimitView> {
    const [applied, stored] = await Promise.all([
      mcpSessionsPerCaller(settings, deps.fallback, () => {})(),
      settings.get<unknown>(SETTING_MCP_MAX_SESSIONS_PER_CALLER),
    ])
    return {
      max_sessions_per_caller: applied,
      default: deps.fallback,
      max: MAX_MCP_SESSIONS,
      stored: stored !== undefined && stored !== null,
    }
  }

  app.get(MCP_SESSIONS_PATH, async (c) => {
    const problem = uiReadProblem(c, deps.origins, deps.remoteAddress, WHAT)
    if (problem) return c.json({ detail: problem }, 403)
    const settings = await repo()
    if (typeof settings === 'string') return c.json({ detail: settings }, 503)
    c.header('Cache-Control', 'no-store')
    return c.json(await view(settings))
  })

  app.put(MCP_SESSIONS_PATH, async (c) => {
    const problem = uiRequestProblem(c, deps.origins, deps.remoteAddress, `changes to ${WHAT}`)
    if (problem) return c.json({ detail: problem }, 403)
    const settings = await repo()
    if (typeof settings === 'string') return c.json({ detail: settings }, 503)
    let body: z.infer<typeof PutBody>
    try {
      body = PutBody.parse(await c.req.json())
    } catch (err) {
      const detail =
        err instanceof z.ZodError
          ? err.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ')
          : 'body is not valid JSON'
      return c.json({ detail }, 400)
    }
    await settings.set(SETTING_MCP_MAX_SESSIONS_PER_CALLER, body.max_sessions_per_caller, {
      actor: UI_ACTOR,
      surface: 'http',
      clientIp: deps.remoteAddress(c),
    })
    return c.json(await view(settings))
  })
}

declare module '../app.js' {
  interface AppDeps {
    /**
     * The per-caller /mcp session limit while `mcp_max_sessions_per_caller` is unset
     * (config.ts `mcpMaxSessionsPerCaller`). Left out: `DEFAULT_MCP_MAX_SESSIONS_PER_CALLER`.
     */
    mcpSessionsPerCallerDefault?: number | undefined
  }
}

/** The per-caller /mcp session limit in Settings. */
export const route: RouteModule = {
  register(app, deps) {
    registerMcpSessionLimitRoutes(app, {
      settings: deps.settings,
      fallback: deps.mcpSessionsPerCallerDefault ?? DEFAULT_MCP_MAX_SESSIONS_PER_CALLER,
      ready: ready(deps),
      remoteAddress: deps.remoteAddress,
      origins: deps.origins,
    })
  },
}
