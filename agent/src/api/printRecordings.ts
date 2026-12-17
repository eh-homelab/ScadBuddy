import type { Client } from 'openapi-fetch'
import type { BackendClient } from './backend.js'

// #10489, #7331: the print recording routes. Go serves them (`tools/go/core/internal/printrecordings`), so
// `pnpm gen:api`, which exports Python's OpenAPI only, has no types for them. These types are
// written by hand from the routes' JSON.

export interface RecordingLink {
  kind: 'print_run' | 'order_attempt' | 'archive'
  ref: string
}

/** core `printrecordings.Recording`. */
export interface PrintRecording {
  id: string
  printer_id: string
  printer_name: string
  started_at: string
  ended_at: string | null
  end_state: string | null
  subtask_name: string
  task_id: string | null
  source: string
  frozen_at: string | null
  video_from: string | null
  video_to: string | null
  timelapse_status: string
  layers: number
  links: RecordingLink[]
}

/** core `printrecordings.VideoAsk`: each bound left out is the recording's default. */
export interface VideoAsk {
  from?: string
  to?: string
}

/** core `printrecordings.timelapseAsk` (#7331): `again` makes a made timelapse again. */
export interface TimelapseAsk {
  again?: boolean
}

type Problem = { reason?: string; detail?: string; title?: string }

export interface PrintRecordingPaths {
  '/api/v1/prints/recordings/{recording_id}': {
    get: {
      parameters: { query?: never; header?: never; path: { recording_id: string }; cookie?: never }
      responses: {
        200: { headers: Record<string, unknown>; content: { 'application/json': PrintRecording } }
        default: { headers: Record<string, unknown>; content: { 'application/problem+json': Problem } }
      }
    }
  }
  '/api/v1/prints/recordings/{recording_id}/timelapse': {
    post: {
      parameters: { query?: never; header?: never; path: { recording_id: string }; cookie?: never }
      requestBody?: { content: { 'application/json': TimelapseAsk } }
      responses: {
        200: { headers: Record<string, unknown>; content: { 'application/json': PrintRecording } }
        202: { headers: Record<string, unknown>; content: { 'application/json': PrintRecording } }
        default: { headers: Record<string, unknown>; content: { 'application/problem+json': Problem } }
      }
    }
  }
  '/api/v1/prints/recordings/{recording_id}/video': {
    post: {
      parameters: { query?: never; header?: never; path: { recording_id: string }; cookie?: never }
      requestBody?: { content: { 'application/json': VideoAsk } }
      responses: {
        200: { headers: Record<string, unknown>; content: { 'application/json': PrintRecording } }
        default: { headers: Record<string, unknown>; content: { 'application/problem+json': Problem } }
      }
    }
  }
}

/** The backend client typed for these routes: the same client, so its headers and credential stay. */
export const printRecordingClient = (backend: BackendClient): Client<PrintRecordingPaths> =>
  backend as unknown as Client<PrintRecordingPaths>
