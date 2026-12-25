/**
 * #11414 — the ended sessions of the person's fleet machines and ScadBuddy's archive mark on them:
 * core's `GET /api/v1/fleet/ended-sessions` and
 * `PUT /api/v1/fleet/machines/{machine_id}/sessions/{session_id}/archived`, and the refresh of one
 * session's files, `POST …/sessions/{session_id}/refresh`
 * (`tools/go/core/internal/fleet/files.go`). Python serves none of them, so they are not in
 * `schema.d.ts`. They take the class `person`, as the rescans do. The mark is ScadBuddy's own: it
 * does not archive the session on claude.ai. Every text is the machine's or the session's:
 * render it as text.
 */
import { request } from './client'
import type { SessionUploads } from './fleetUploads'

/**
 * Where the push of a session's files stands on its machine: an archive (#11410) or a refresh asks
 * the machine's fleetd to send what is not sent yet, and `files` and `unsent` are its last answer,
 * null until it gives one.
 */
export interface ArchivePush {
  asked_at: string
  answered_at: string | null
  files: number | null
  unsent: number | null
}

/** How long a push reads as under way (core's `pushSlow`). */
export const PUSH_SLOW_MS = 120_000

export type PushState = 'sent' | 'none' | 'sending' | 'left' | 'silent'

/** `none`: the machine has no file of the session. `left` and `silent`: files are, or may be, only on it. */
export function pushState(push: ArchivePush, now = Date.now()): PushState {
  if (push.unsent === 0) return push.files === 0 ? 'none' : 'sent'
  if (now - Date.parse(push.asked_at) < PUSH_SLOW_MS) return 'sending'
  return push.unsent === null ? 'silent' : 'left'
}

/** The most ended sessions one read gives (core's `endedMax`). */
export const ENDED_MAX = 200

/** An ended session on one machine. One that ended on two machines is two rows, each with its own mark. */
export interface EndedSession {
  session_id: string
  machine_id: string
  hostname: string
  name: string | null
  summary: string | null
  cwd: string | null
  git_branch: string | null
  /** What ran it last: `cli`, or a program such as a Remote Control server. Left out by an older core. */
  entrypoint?: string | null
  last_seen: string
  archived_at: string | null
  /** Null, or left out by an older core, when no push was asked for. */
  push?: ArchivePush | null
  /** How many of its files are only on the machine; left out by an older core. */
  uploads?: SessionUploads | null
}

export interface EndedPage {
  sessions: EndedSession[]
  more: boolean
  /** Archived sessions whose files are still not all sent `PUSH_SLOW_MS` after the archive, in either list's read. */
  unsent?: number
  /** How many of each kind the machine and the text leave, past this page too; left out by an older core. */
  counts?: { open: number; archived: number }
}

/**
 * The archived ones, the latest archived first, or the others, the most recently seen first. With
 * `text`, only the ones whose id, name, summary, repository, directory, branch or machine holds every word
 * of it, and with no `archived` the ones of both kinds, the most recently seen first (#11597).
 */
export function readEndedSessions(options: { archived?: boolean; limit: number; machineId?: string | null; text?: string }, signal?: AbortSignal): Promise<EndedPage> {
  const query = new URLSearchParams({ limit: String(Math.min(options.limit, ENDED_MAX)) })
  if (options.text) query.set('q', options.text)
  if (options.archived !== undefined) query.set('archived', String(options.archived))
  if (options.machineId) query.set('machine_id', options.machineId)
  return request(`/fleet/ended-sessions?${query}`, { signal })
}

export interface ArchiveMark {
  session_id: string
  machine_id: string
  archived: boolean
  archived_at: string | null
  /** Since when a session that still runs waits to be archived at its end (#11802); left out by an older core. */
  archive_asked_at?: string | null
  push?: ArchivePush | null
}

/**
 * Sets or clears the mark. Core refuses to archive a session that still runs (409 `session-live`), but with
 * `whenEnded` it keeps the ask and archives the session once it ends there (#11802). Clearing ends that ask too.
 */
export function setSessionArchived(sessionId: string, machineId: string, archived: boolean, whenEnded = false): Promise<ArchiveMark> {
  return request(`/fleet/machines/${encodeURIComponent(machineId)}/sessions/${encodeURIComponent(sessionId)}/archived`, {
    method: 'PUT',
    body: JSON.stringify(whenEnded ? { archived, when_ended: true } : { archived }),
  })
}

/** Asks the machine to compare the session's files with ScadBuddy's now and to send what is missing. */
export function refreshSession(sessionId: string, machineId: string): Promise<{ session_id: string; machine_id: string; push: ArchivePush | null }> {
  return request(`/fleet/machines/${encodeURIComponent(machineId)}/sessions/${encodeURIComponent(sessionId)}/refresh`, { method: 'POST' })
}
