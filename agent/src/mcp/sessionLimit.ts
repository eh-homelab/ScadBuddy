import type { SettingsReader } from '../auth/authenticate.js'

/**
 * ai_settings key: the most open /mcp sessions one caller may hold (mcp/http.ts
 * `maxSessionsPerCaller`). Settings › Access & security › MCP access › Tokens writes it
 * (routes/mcpSessionLimit.ts). Unset, SCADBUDDY_MCP_MAX_SESSIONS_PER_CALLER applies
 * (config.ts `mcpMaxSessionsPerCaller`), else `DEFAULT_MCP_MAX_SESSIONS_PER_CALLER`.
 */
export const SETTING_MCP_MAX_SESSIONS_PER_CALLER = 'mcp_max_sessions_per_caller'

/** The per-caller limit with neither the setting nor the variable. */
export const DEFAULT_MCP_MAX_SESSIONS_PER_CALLER = 20

/** Open /mcp sessions across every caller (mcp/http.ts `maxSessions`), and so the most a caller's limit may be. */
export const MAX_MCP_SESSIONS = 200

/** A per-caller limit the setting or the variable may hold: an integer from 1 to `MAX_MCP_SESSIONS`. */
export function isSessionsPerCaller(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_MCP_SESSIONS
}

/**
 * The per-caller limit /mcp applies, read when a session opens: the stored
 * `mcp_max_sessions_per_caller` when it is a valid limit, else `fallback` (a
 * stored `null` is unset: routes/mcpSessionLimit.ts writes it for "use the default"). A stored
 * value that is not valid, or a read that throws, gives `fallback` and is logged
 * through `warn` when first seen and again when it changes; the global
 * `maxSessions` still holds either way.
 */
export function mcpSessionsPerCaller(
  settings: SettingsReader | undefined,
  fallback: number,
  warn: (message: string) => void,
): () => Promise<number> {
  let lastWarning = ''
  const say = (warning: string) => {
    if (warning !== lastWarning && warning !== '') warn(warning)
    lastWarning = warning
  }
  return async () => {
    if (!settings) return fallback
    let stored: unknown
    try {
      stored = await settings.get<unknown>(SETTING_MCP_MAX_SESSIONS_PER_CALLER)
    } catch (err) {
      say(
        `ai_settings ${SETTING_MCP_MAX_SESSIONS_PER_CALLER} cannot be read (${err instanceof Error ? err.message : String(err)}); using ${fallback}`,
      )
      return fallback
    }
    if (stored === undefined || stored === null || isSessionsPerCaller(stored)) {
      say('')
      return stored ?? fallback
    }
    say(
      `ai_settings ${SETTING_MCP_MAX_SESSIONS_PER_CALLER} is ${JSON.stringify(stored)}, not an integer from 1 to ${MAX_MCP_SESSIONS}; using ${fallback}`,
    )
    return fallback
  }
}
