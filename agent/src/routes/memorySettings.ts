import type { Hono } from 'hono'
import { z } from 'zod'
import { UI_ACTOR } from '../audit/writes.js'
import type { OriginPolicy } from '../http/origins.js'
import {
  DEFAULT_RECALL_MAX_QUERY_CHARS,
  MAX_RECALL_MAX_QUERY_CHARS,
  recallEnabled,
  recallMaxQueryChars,
  SETTING_RECALL_ENABLED,
  SETTING_RECALL_MAX_QUERY_CHARS,
} from '../memory/hindsight.js'
import { type RemoteAddress, uiReadProblem, uiRequestProblem } from './guard.js'
import type { SettingsRepo } from '../credentials.js'
import { ready, type RouteModule } from './module.js'

// /api/v1/ai/settings/memory: the automatic Hindsight recall (memory/hindsight.ts), two
// `ai_settings` keys that every turn reads (sessions/turnRunner.ts `memoryHooks`), so a
// change applies to the next turn:
//
//   - `memory_recall_enabled` (#11559): whether memories are recalled and added to a message
//     at all. On until it is turned off; off leaves the retain and the plugin's tools alone.
//   - `memory_recall_max_query_chars`: the longest recall query, in characters
//     (`capRecallQuery`). The Claude Code Hindsight plugin's `recallMaxQueryChars`, with its
//     default (800) and its `0` for no cut.
//
//   GET /api/v1/ai/settings/memory   { recall_enabled, recall_max_query_chars, default, max }  (defaults when unset)
//   PUT /api/v1/ai/settings/memory   body { recall_enabled?: boolean, recall_max_query_chars?:
//                                      0..MAX, an integer }, at least one
//
// The bank's own limit is in tokens (Hindsight's HINDSIGHT_API_RECALL_MAX_QUERY_TOKENS,
// default 500); a query it still refuses is retried once, shorter. Guarded and audited
// like the other AI settings routes. Error bodies use `{ detail }`.

export const MEMORY_SETTINGS_PATH = '/api/v1/ai/settings/memory'

export type MemorySettingsRouteDeps = {
  /** Undefined when this process was not given it (tests). */
  settings: SettingsRepo | undefined
  /** True once the API serves the agent's CRUD areas; the routes answer 503 until then. */
  ready: () => Promise<boolean>
  remoteAddress: RemoteAddress
  origins: OriginPolicy
}

export type MemorySettingsView = { recall_enabled: boolean; recall_max_query_chars: number; default: number; max: number }

const PutBody = z
  .strictObject({
    recall_enabled: z.boolean().optional(),
    recall_max_query_chars: z.number().int().min(0).max(MAX_RECALL_MAX_QUERY_CHARS).optional(),
  })
  .refine(
    (b) => b.recall_enabled !== undefined || b.recall_max_query_chars !== undefined,
    'give recall_enabled or recall_max_query_chars',
  )

const NOT_CONFIGURED = 'AI features are not set up in this process'
const NOT_READY = "AI unavailable: the API does not serve the agent's CRUD areas yet"
const WHAT = 'assistant memory settings'

async function stored(settings: SettingsRepo): Promise<MemorySettingsView> {
  const [enabled, chars] = await Promise.all([
    settings.get<unknown>(SETTING_RECALL_ENABLED),
    settings.get<unknown>(SETTING_RECALL_MAX_QUERY_CHARS),
  ])
  return {
    recall_enabled: recallEnabled(enabled),
    recall_max_query_chars: recallMaxQueryChars(chars),
    default: DEFAULT_RECALL_MAX_QUERY_CHARS,
    max: MAX_RECALL_MAX_QUERY_CHARS,
  }
}

export function registerMemorySettingsRoutes(app: Hono, deps: MemorySettingsRouteDeps): void {
  async function repo(): Promise<SettingsRepo | string> {
    if (!deps.settings) return NOT_CONFIGURED
    return (await deps.ready()) ? deps.settings : NOT_READY
  }

  app.get(MEMORY_SETTINGS_PATH, async (c) => {
    const problem = uiReadProblem(c, deps.origins, deps.remoteAddress, WHAT)
    if (problem) return c.json({ detail: problem }, 403)
    const settings = await repo()
    if (typeof settings === 'string') return c.json({ detail: settings }, 503)
    return c.json(await stored(settings))
  })

  app.put(MEMORY_SETTINGS_PATH, async (c) => {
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
    const by = { actor: UI_ACTOR, surface: 'http' as const, clientIp: deps.remoteAddress(c) }
    // Two independent settings, so two writes: when the second fails the first stays saved.
    if (body.recall_enabled !== undefined) await settings.set(SETTING_RECALL_ENABLED, body.recall_enabled, by)
    if (body.recall_max_query_chars !== undefined) await settings.set(SETTING_RECALL_MAX_QUERY_CHARS, body.recall_max_query_chars, by)
    return c.json(await stored(settings))
  })
}

/** The automatic memory's recall switch and query cap. `deps.settings` is declared in app.ts. */
export const route: RouteModule = {
  register(app, deps) {
    registerMemorySettingsRoutes(app, {
      settings: deps.settings,
      ready: ready(deps),
      remoteAddress: deps.remoteAddress,
      origins: deps.origins,
    })
  },
}
