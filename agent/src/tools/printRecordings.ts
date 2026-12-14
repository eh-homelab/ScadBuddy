import { z } from 'zod'
import { printRecordingClient } from '../api/printRecordings.js'
import { ok } from './call.js'
import { defineTool, json, type Tool, ToolError } from './registry.js'

// #10489: a print recording's video. Go core serves the routes
// (`tools/go/core/internal/printrecordings`); Python does not, so the types are hand-written
// (`api/printRecordings.ts`) and each tool has `routes: []`.

const SOURCE = "ScadBuddy's print recordings"

/** core's reasons the model can act on. */
const REASONS = new Set(['recording_open'])

async function recordingOk<T>(pending: Promise<{ data?: T; error?: unknown; response: Response }>, what: string): Promise<T> {
  const result = await pending
  const status = result.response.status
  const problem = result.error as { reason?: unknown; detail?: unknown } | undefined
  if (status === 404 && typeof problem?.reason !== 'string' && typeof problem?.detail !== 'string') {
    throw new ToolError(`${what} failed (HTTP 404): this server does not serve print recordings yet (core area print-recordings)`, status)
  }
  const reason = typeof problem?.reason === 'string' && REASONS.has(problem.reason) ? problem.reason : undefined
  if (!result.response.ok && reason !== undefined) {
    throw new ToolError(`${what} failed (HTTP ${status}, ${reason})`, status, typeof problem?.detail === 'string' ? problem.detail : undefined, reason)
  }
  return ok(Promise.resolve(result), what)
}

export const printRecordingTools: readonly Tool[] = [
  defineTool({
    name: 'print_video_produce',
    label: "Produce a print recording's video",
    description:
      "Freeze a print recording's video to its bounds (spec 2026-11-23 §6.4a, #10489): by default from " +
      '`camera_print_lead_seconds` before its start to `camera_print_tail_seconds` after its end; `from` and ' +
      '`to` (RFC 3339) cut it by hand, at most 72 hours. It publishes `print.video.produced` once. A recording ' +
      'already produced with the same bounds, or with none given, is answered as it is. It answers the recording ' +
      '(`video_from`, `video_to`, `frozen_at`, `links`, `timelapse_status`). 409 `recording_open`: the print still ' +
      'runs. 404: no such recording. Writes ScadBuddy only.',
    input: z.object({
      recording_id: z.string().uuid(),
      from: z.string().datetime({ offset: true }).optional(),
      to: z.string().datetime({ offset: true }).optional(),
    }),
    risk: 'write',
    source: SOURCE,
    routes: [],
    summarize: ({ recording_id }) => `Produce the video of print recording ${recording_id}`,
    handler: async ({ recording_id, from, to }, { backend }) => {
      const bounds = { ...(from !== undefined ? { from } : {}), ...(to !== undefined ? { to } : {}) }
      return json(
        await recordingOk(
          printRecordingClient(backend).POST('/api/v1/prints/recordings/{recording_id}/video', {
            params: { path: { recording_id } },
            ...(Object.keys(bounds).length > 0 ? { body: bounds } : {}),
          }),
          `produce the video of print recording ${recording_id}`,
        ),
      )
    },
  }),
]
