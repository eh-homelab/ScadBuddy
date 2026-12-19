import { z } from 'zod'
import type { components } from '../api/schema.js'
import { ok } from './call.js'
import { command } from './command.js'
import { outputId } from './common.js'
import { defineTool, json, type Tool, type ToolContext, ToolError } from './registry.js'
import { page, PAGED, pageInput } from './pagination.js'

// The background mesh check of a saved output (#10216): its state and findings, the
// notices that wait, and a notice's dismissal. Routes: backend/scadbuddy/api/render_checks.py.

type Check = components['schemas']['RenderCheck']
type Finding = { id: string; key: string; title: string; severity: string; status?: string; message: string }
/** `RenderCheckView`, as far as a summary reads it. */
type View = { enabled: boolean; plate: number; check?: Check | null; report?: { diagnostics: Finding[] } | null }

const PENDING = 'the mesh check still runs; read get_output again for its findings'
const OLDER =
  'these counts are from an older analysis version, whose findings are not kept; the mesh is checked again, so read get_output again for its findings'
const NOT_CHECKED = 'no mesh check of this output is recorded; run_analyzers checks it'
const OFF = 'the background mesh check is off (setting render_mesh_check); run_analyzers checks an output'

/** What a tool result says of an output's mesh check: its state, counts and findings. */
export function meshCheckSummary(view: View) {
  const { check, report } = view
  if (!check) return { state: view.enabled ? 'none' : 'off', note: view.enabled ? NOT_CHECKED : OFF }
  return {
    state: check.state,
    ...(check.state === 'pending' ? { note: PENDING } : {}),
    ...(check.older_analysis ? { older_analysis: true, note: OLDER } : {}),
    severity: check.severity ?? null,
    errors: check.errors,
    warnings: check.warnings,
    suggestions: check.suggestions,
    detail: check.detail ?? null,
    checked_at: check.checked_at ?? null,
    plate: view.plate,
    findings: (report?.diagnostics ?? []).map((row) => ({
      id: row.id,
      key: row.key,
      title: row.title,
      severity: row.severity,
      status: row.status,
      message: row.message,
    })),
  }
}

/**
 * An output's mesh check for a tool that answers something else first (get_output,
 * render_model): a failed read is said in the answer and does not fail the tool.
 */
export async function meshCheckOf(ctx: Pick<ToolContext, 'backend' | 'signal'>, output_id: string) {
  try {
    const view = await ok(
      ctx.backend.GET('/api/v1/render-checks/{output_id}', {
        params: { path: { output_id }, query: { detail: 'advanced' } },
        signal: ctx.signal,
      }),
      `read the mesh check of ${output_id}`,
    )
    return meshCheckSummary(view)
  } catch (err) {
    // The tool's own answer is already in hand: only an interrupted call ends it here.
    if (ctx.signal?.aborted) throw err
    const why = err instanceof ToolError ? err.message : 'the backend did not answer'
    return { state: 'unread', note: `the mesh check could not be read: ${why}` }
  }
}

export const meshCheckTools: Tool[] = [
  defineTool({
    name: 'list_mesh_checks',
    label: 'List the mesh checks that found something',
    description:
      "The background mesh checks whose notice waits for the user: each saved output whose mesh has a finding at or above the notice level " +
      '(holes, loose pieces, a part off the bed, a place that starts in mid-air, pieces too small to print), with its counts. ' +
      'get_output returns one output\'s findings.' +
      PAGED,
    input: z.object({ ...pageInput }),
    risk: 'read',
    source: "the names of the user's models and outputs",
    routes: ['GET /api/v1/render-checks'],
    handler: async (args, { backend }) => {
      const { checks } = await ok(backend.GET('/api/v1/render-checks'), 'list the mesh checks')
      return json(page(checks, args, (row) => row.sha256, 'list_mesh_checks'))
    },
  }),

  defineTool({
    name: 'dismiss_mesh_check',
    label: "Dismiss an output's mesh check notice",
    description:
      "Close the notice of an output's background mesh check, once the user has seen its findings (`dismissed` is false when none waited). The findings stay: " +
      'get_output and run_analyzers still return them. To stop a finding from being reported, use record_analyzer_decision.',
    input: z.object({ output_id: outputId }),
    risk: 'write',
    routes: ['POST /api/v1/render-checks/{output_id}/dismiss'],
    title: () => 'Dismiss the mesh check notice',
    handler: async ({ output_id }, ctx) => {
      const answer = await command(ctx, `dismiss the mesh check of ${output_id}`, (headers) =>
        ctx.backend.POST('/api/v1/render-checks/{output_id}/dismiss', { params: { path: { output_id } }, headers }),
      )
      // `dismissed` is false when no notice waited.
      return json({ output_id, ...answer })
    },
  }),
]
