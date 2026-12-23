import { HttpResponse, http } from 'msw'
import type { McpSessionLimit } from '../../api/types'

/**
 * The agent service's `/api/v1/ai/settings/mcp-sessions` (`agent/src/routes/mcpSessionLimit.ts`):
 * the same shape, bounds and status codes. `null` goes back to the default.
 */

const path = '/api/v1/ai/settings/mcp-sessions'
const DEFAULT = 20
const MAX = 200

let stored: number | null = null

export function reset(): void {
  stored = null
}

function view(): McpSessionLimit {
  return { max_sessions_per_caller: stored ?? DEFAULT, default: DEFAULT, max: MAX, stored: stored !== null }
}

const detail = (text: string, status: number) => HttpResponse.json({ detail: text }, { status })

export const handlers = [
  http.get(path, () => HttpResponse.json(view())),

  http.put(path, async ({ request }) => {
    const body = (await request.json()) as Record<string, unknown>
    const extra = Object.keys(body).filter((k) => k !== 'max_sessions_per_caller')
    if (extra.length) return detail(`body: unrecognized key(s) ${extra.join(', ')}`, 400)
    const max = body.max_sessions_per_caller
    if (max !== null && (typeof max !== 'number' || !Number.isInteger(max) || max < 1 || max > MAX)) {
      return detail(`max_sessions_per_caller: must be an integer from 1 to ${MAX}, or null`, 400)
    }
    stored = max
    return HttpResponse.json(view())
  }),
]
