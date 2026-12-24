import { HttpResponse, http } from 'msw'

/**
 * The automatic Hindsight recall: on or off, and its query's cap in characters (`ai_settings`
 * `memory_recall_enabled` and `memory_recall_max_query_chars`), served by the agent service
 * (agent/src/routes/memorySettings.ts).
 */

const DEFAULT = 800
const MAX = 100_000

const state = { enabled: true, chars: DEFAULT }

export function reset(): void {
  state.enabled = true
  state.chars = DEFAULT
}

const view = () => ({ recall_enabled: state.enabled, recall_max_query_chars: state.chars, default: DEFAULT, max: MAX })

export const handlers = [
  http.get('/api/v1/ai/settings/memory', () => HttpResponse.json(view())),
  http.put('/api/v1/ai/settings/memory', async ({ request }) => {
    const body = (await request.json()) as { recall_enabled?: unknown; recall_max_query_chars?: unknown }
    const { recall_enabled: enabled = state.enabled, recall_max_query_chars: chars = state.chars } = body
    if (body.recall_enabled === undefined && body.recall_max_query_chars === undefined) {
      return HttpResponse.json({ detail: 'body: give recall_enabled or recall_max_query_chars' }, { status: 400 })
    }
    if (typeof enabled !== 'boolean') {
      return HttpResponse.json({ detail: 'recall_enabled: true or false' }, { status: 400 })
    }
    if (typeof chars !== 'number' || !Number.isInteger(chars) || chars < 0 || chars > MAX) {
      return HttpResponse.json({ detail: `recall_max_query_chars: an integer from 0 to ${MAX}` }, { status: 400 })
    }
    state.enabled = enabled
    state.chars = chars
    return HttpResponse.json(view())
  }),
]
