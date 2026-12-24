/**
 * #11588 — how many of a fleet session's files are only on its machine. The machine's fleetd counts
 * them after each upload pass and tells core (`tools/go/core/internal/fleet/unsent.go`). Core answers
 * them for the live sessions in `GET /api/v1/fleet/uploads`, on an ended session's row
 * (`fleetArchive.ts`) and on a host of a session's page (`fleetSession.ts`). Python serves none of
 * them, so they are not in `schema.d.ts`.
 */
import { request } from './client'

export interface SessionUploads {
  /** When the machine last told its counts; null when it never did, so nothing is known. */
  counted_at: string | null
  /** The session's files on the machine; null when every one was in ScadBuddy at `counted_at`. */
  files: number | null
  /** How many of them ScadBuddy does not have. */
  unsent: number
  /** How many of the unsent ones the machine does not send: too large, refused, or deleted here by the retention. */
  held: number
}

/** The live sessions' on the person's own machines. */
export function readFleetUploads(signal?: AbortSignal): Promise<{ uploads: { session_id: string; machine_id: string; uploads: SessionUploads }[] }> {
  return request('/fleet/uploads', { signal })
}

/**
 * How old a machine's counts may be and still say what is on it now. fleetd tells core every 5
 * minutes when nothing changed (its `tellAnyway`), later when a long pass or a restart comes between.
 */
export const UPLOADS_OLD_MS = 15 * 60_000

/**
 * `waiting`: files the machine still has to send. `held`: only files it does not send. `sent`: every
 * file is in ScadBuddy. `unknown`: the machine never told, or not lately, and newer files may wait.
 */
export type UploadsState = 'waiting' | 'held' | 'sent' | 'unknown'

/**
 * Where the files stand. `endedAt` is when the session was last seen, for one that ended: it writes
 * nothing more, so counts from after it hold however old they are.
 */
export function uploadsState(uploads: SessionUploads, endedAt?: string, now = Date.now()): UploadsState {
  if (uploads.counted_at === null) return 'unknown'
  // Files left at the last count are still left: only the machine sends them, and it would have told.
  if (uploads.unsent > uploads.held) return 'waiting'
  if (isOld(uploads, now) && !(endedAt && Date.parse(uploads.counted_at) >= Date.parse(endedAt))) return 'unknown'
  return uploads.unsent > 0 ? 'held' : 'sent'
}

export const isOld = (uploads: SessionUploads, now = Date.now()) => uploads.counted_at !== null && now - Date.parse(uploads.counted_at) > UPLOADS_OLD_MS
