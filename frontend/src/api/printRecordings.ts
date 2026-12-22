import { API_BASE, ApiError, request, requestWithStatus } from './client'

/**
 * #7329 — print recordings: each job a printer's LAN report showed, whoever started it, and
 * its camera video. Go serves the routes (`tools/go/core/internal/printrecordings`, area
 * `print-recordings`), so `pnpm gen:api`, which exports Python's OpenAPI only, has no type
 * for them; these are the Go types' JSON.
 */
export type PrintRecordingLink = { kind: 'print_run' | 'order_attempt' | 'archive'; ref: string }

export type PrintRecording = {
  id: string
  printer_id: string
  printer_name: string
  started_at: string
  /** Null while the printer runs the job. */
  ended_at: string | null
  /** The report's state that ended it (`FINISH`, `FAILED`, `IDLE`), or `REPLACED`, `MERGED`, `BACKFILLED`, `UNKNOWN`. */
  end_state: string | null
  subtask_name: string
  task_id: string | null
  source: 'report' | 'backfill'
  /** Set once the video's bounds are frozen (`produceVideo`). */
  frozen_at: string | null
  video_from: string | null
  video_to: string | null
  timelapse_status: 'none' | 'pending' | 'running' | 'done' | 'failed'
  layers: number
  links: PrintRecordingLink[]
}

export type PrintRecordingPage = { items: PrintRecording[]; next_cursor: string | null }

/** A stretch of a printer's footage with no gap. */
export type FootageSpan = { from: string; to: string }
export type Footage = { printer_id: string; from: string; to: string; spans: FootageSpan[] }

/** The longest range the rewind plays (`printrecordings.MaxRewind`). */
export const MAX_REWIND_MS = 6 * 3600_000

const seg = encodeURIComponent

export type RecordingFilter = {
  printerId?: string
  /** The recordings linked to one print run, order attempt or Bambuddy archive. */
  link?: PrintRecordingLink
  limit?: number
  cursor?: string | null
}

export function listRecordings(filter: RecordingFilter = {}): Promise<PrintRecordingPage> {
  const query = new URLSearchParams()
  if (filter.printerId) query.set('printer_id', filter.printerId)
  if (filter.link) query.set('link', `${filter.link.kind}:${filter.link.ref}`)
  if (filter.limit) query.set('limit', String(filter.limit))
  if (filter.cursor) query.set('cursor', filter.cursor)
  const text = query.toString()
  return request<PrintRecordingPage>(`/prints/recordings${text ? `?${text}` : ''}`)
}

export function getRecording(id: string): Promise<PrintRecording> {
  return request<PrintRecording>(`/prints/recordings/${seg(id)}`)
}

/** Deletes the recording: its footage is then kept only as long as unused footage is. */
export function deleteRecording(id: string): Promise<void> {
  return request<void>(`/prints/recordings/${seg(id)}`, { method: 'DELETE' })
}

/** Freezes the video's bounds: by default the print with its lead and tail. */
export function produceVideo(id: string, bounds: { from?: string; to?: string } = {}): Promise<PrintRecording> {
  return request<PrintRecording>(`/prints/recordings/${seg(id)}/video`, {
    method: 'POST',
    body: JSON.stringify(bounds),
  })
}

/** The video file's download: a presigned GET served as an attachment. */
export type VideoDownload = { url: string; expires_at: string; bytes: number; filename: string }

/** The pause between two asks while the recorders make the file (a test shortens it). */
export const exportFollow = { intervalMs: 3000, maxWaitMs: 3 * 3600_000 }

/**
 * #10490 — the video as one MP4. The recorders copy its segments into one file once
 * (`POST …/video.mp4`, `tools/go/core/internal/printrecordings/export.go`); each ask waits
 * on the server, then answers 202 while the file is made, so this asks again until it is.
 */
export async function videoDownload(
  id: string,
  { signal, now = Date.now }: { signal?: AbortSignal; now?: () => number } = {},
): Promise<VideoDownload> {
  const until = now() + exportFollow.maxWaitMs
  for (;;) {
    const answer = await requestWithStatus<VideoDownload | { status: 'building' }>(
      `/prints/recordings/${seg(id)}/video.mp4`,
      { method: 'POST', signal },
    )
    if (answer.status !== 202) return answer.body as VideoDownload
    if (now() > until) throw new Error('The video file took too long to make. Try again.')
    await pause(exportFollow.intervalMs, signal)
  }
}

/** The pause between two reads of a timelapse being made (a test shortens it). */
export const timelapseFollow = { intervalMs: 5000 }

/**
 * #7331 — makes the recording's timelapse: one frame per layer change, at the toolhead's park
 * where the footage shows one (`POST …/timelapse`, core's workflow `PrintTimelapse`). It
 * answers the recording, with `timelapse_status` `pending` once a run starts, or as it is when
 * its timelapse is made and `again` is false. The file becomes the recording's attachment of
 * role `timelapse` (`print_recording:<id>`).
 */
export function makeTimelapse(id: string, again = false): Promise<PrintRecording> {
  return request<PrintRecording>(`/prints/recordings/${seg(id)}/timelapse`, {
    method: 'POST',
    body: JSON.stringify(again ? { again: true } : {}),
  })
}

/** A wait that an abort ends at once, with the signal's reason. */
function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted()
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', stop)
      resolve()
    }, ms)
    const stop = () => {
      clearTimeout(timer)
      reject(signal?.reason)
    }
    signal?.addEventListener('abort', stop, { once: true })
  })
}

export function getFootage(printerId: string, from: Date, to: Date): Promise<Footage> {
  const query = new URLSearchParams({ from: from.toISOString(), to: to.toISOString() })
  return request<Footage>(`/prints/footage/${seg(printerId)}?${query}`)
}

/** The recording's HLS playlist, for the player. */
export function recordingPlaylistUrl(id: string): string {
  return `${API_BASE}/prints/recordings/${seg(id)}/index.m3u8`
}

/** The printer's footage from `from`, to `to` or on to now (an open playlist that grows). */
export function footagePlaylistUrl(printerId: string, from: Date, to?: Date): string {
  const query = new URLSearchParams({ from: from.toISOString() })
  if (to) query.set('to', to.toISOString())
  return `${API_BASE}/prints/footage/${seg(printerId)}/index.m3u8?${query}`
}

/**
 * The recorded footage from `from`: on to now while that is within the rewind's cap (a
 * playlist that grows), else the cap's length.
 */
export function rewindUrl(printerId: string, from: Date, now = Date.now()): { src: string; open: boolean } {
  const open = now - from.getTime() < MAX_REWIND_MS
  return {
    src: footagePlaylistUrl(printerId, from, open ? undefined : new Date(from.getTime() + MAX_REWIND_MS)),
    open,
  }
}

/**
 * #9925 — a printer's camera still: one JPEG of ScadBuddy's own footage, which the recorders
 * make from the printer's newest segment and core keeps as a blob
 * (`tools/go/core/internal/printrecordings/still.go`). Named by its blob, never its bytes.
 */
export type CameraStill = { name: string; mediaType: string; taken_at: string }

/** The printer's newest still, or null when it has none. */
export async function latestStill(printerId: string): Promise<CameraStill | null> {
  try {
    return await request<CameraStill>(`/printers/${seg(printerId)}/camera/still`)
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null
    throw error
  }
}

/**
 * Asks for a still of the printer's newest footage: the still once made, `making` while the
 * recorders still make it, or `no_footage` when ScadBuddy is not recording the printer now.
 */
export async function takeStill(
  printerId: string,
): Promise<{ still: CameraStill } | { status: 'making' } | { status: 'no_footage' }> {
  try {
    const answer = await requestWithStatus<CameraStill>(`/printers/${seg(printerId)}/camera/still`, { method: 'POST' })
    return answer.status === 202 ? { status: 'making' } : { still: answer.body }
  } catch (error) {
    if (error instanceof ApiError && error.status === 409) return { status: 'no_footage' }
    throw error
  }
}

/**
 * #10852 — a task's camera still: the still its push carries (core's `still.go` `taskStill`),
 * with `url`, the still's signed URL, which loads it with no session (absent when core holds
 * no KEK).
 */
export type TaskStill = CameraStill & { printer_id: string; url?: string }

/** The task's camera still, or null while it has none (no camera block, or none made yet). */
export async function taskStill(taskId: string): Promise<TaskStill | null> {
  try {
    return await request<TaskStill>(`/tasks/${seg(taskId)}/camera-still`)
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null
    throw error
  }
}

/** The still's bytes, for an <img>. */
export function stillUrl(printerId: string, name: string): string {
  return `${API_BASE}/printers/${seg(printerId)}/camera/stills/${seg(name)}`
}

/** How a page waits for a still the recorders still make: a read each interval, so many times (a test shortens it). */
export const stillFollow = { intervalMs: 3000, reads: 10 }

/**
 * #9261 — a print's conditions (`tools/go/core/internal/printrecordings/conditions.go`): the
 * bed and chamber at the print's start and end, and each AMS unit's humidity and temperature
 * from a lead before the start to the end.
 */
export type PrintHeater = { temp: number | null; target: number | null }

/** An AMS unit's drying at a print's start: the minutes left while it dried, and when a report last showed it drying. */
export type PrintDrying = { drying_minutes_left: number | null; last_drying_at: string | null }

export type PrintConditionPoint = { at: string; value: number }

/** One AMS unit's humidity or temperature: `at_start`, then min, max and mean over the print. */
export type PrintConditionSeries = {
  unit: string
  at_start: number | null
  min: number | null
  max: number | null
  mean: number | null
  points: PrintConditionPoint[]
}

export type PrintConditionUnit = {
  ams_id: number
  name: string
  humidity: PrintConditionSeries | null
  temperature: PrintConditionSeries | null
}

export type PrintConditions = {
  recording_id: string
  started_at: string
  ended_at: string | null
  /** By heater name (`bed`, `chamber`); null when the report gave none. */
  start_heaters: Record<string, PrintHeater> | null
  end_heaters: Record<string, PrintHeater> | null
  /** By AMS id as text; a unit that neither dried nor had dried is left out. Null with no report at the start. */
  start_drying: Record<string, PrintDrying> | null
  /** Null until core kept the AMS readings; `ams_pending` says it will. */
  ams: { from: string; to: string; units: PrintConditionUnit[] } | null
  ams_pending: boolean
}

/** The recording's conditions, or null when core does not serve them or the recording is gone. */
export async function printConditions(recordingId: string): Promise<PrintConditions | null> {
  try {
    return await request<PrintConditions>(`/prints/recordings/${seg(recordingId)}/conditions`)
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null
    throw error
  }
}
