import { z } from 'zod'
import { printRecordingClient } from '../api/printRecordings.js'
import { ok } from './call.js'
import { defineTool, json, type Tool, ToolError } from './registry.js'

// #10489: a print recording's video; #7331: its timelapse. Go core serves the routes
// (`tools/go/core/internal/printrecordings`); Python does not, so the types are hand-written
// (`api/printRecordings.ts`) and each tool has `routes: []`.

const SOURCE = "ScadBuddy's print recordings"

/** core's reasons the model can act on. */
const REASONS = new Set(['recording_open', 'no_layers', 'timelapse_not_configured', 'timelapse_not_started'])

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
  defineTool({
    name: 'print_timelapse_make',
    label: "Make a print recording's timelapse",
    description:
      "Make a print recording's timelapse (spec 2026-11-23 §6.4a, #7331): one frame per layer change, at the " +
      "toolhead's park where the footage shows one, at `camera_timelapse_fps`. It starts core's workflow, or joins " +
      'the one that runs, and answers the recording with `timelapse_status` `pending` (HTTP 202); a timelapse ' +
      'already `done` is answered as it is unless `again` is true. Read `get_print_recording` until ' +
      '`timelapse_status` is `done` or `failed`. The file becomes the recording\'s attachment of role `timelapse` ' +
      'and each linked order attempt\'s, and `print.timelapse.produced` is published. 409 `recording_open`, ' +
      '422 `no_layers`. Writes ScadBuddy only.',
    input: z.object({ recording_id: z.string().uuid(), again: z.boolean().optional() }),
    risk: 'write',
    source: SOURCE,
    routes: [],
    summarize: ({ recording_id, again }) =>
      `${again === true ? 'Make again' : 'Make'} the timelapse of print recording ${recording_id}`,
    handler: async ({ recording_id, again }, { backend }) =>
      json(
        await recordingOk(
          printRecordingClient(backend).POST('/api/v1/prints/recordings/{recording_id}/timelapse', {
            params: { path: { recording_id } },
            ...(again === true ? { body: { again: true } } : {}),
          }),
          `make the timelapse of print recording ${recording_id}`,
        ),
      ),
  }),
  defineTool({
    name: 'get_print_recording',
    label: 'Read a print recording',
    description:
      'One print recording (#7329): its printer, start and end, its produced video\'s bounds, its ' +
      '`timelapse_status` (`none`, `pending`, `running`, `done`, `failed`), its layer changes and its links ' +
      '(print run, order attempt, Bambuddy archive). 404: no such recording.',
    input: z.object({ recording_id: z.string().uuid() }),
    risk: 'read',
    source: SOURCE,
    routes: [],
    summarize: ({ recording_id }) => `Read print recording ${recording_id}`,
    handler: async ({ recording_id }, { backend }) =>
      json(
        await recordingOk(
          printRecordingClient(backend).GET('/api/v1/prints/recordings/{recording_id}', {
            params: { path: { recording_id } },
          }),
          `read print recording ${recording_id}`,
        ),
      ),
  }),
]
