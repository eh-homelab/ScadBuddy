/**
 * #11414 — the ended sessions of the person's fleet machines and ScadBuddy's archive mark on them:
 * core's `GET /api/v1/fleet/ended-sessions` and
 * `PUT /api/v1/fleet/machines/{machine_id}/sessions/{session_id}/archived`
 * (`tools/go/core/internal/fleet/files.go`). Python serves neither, so they are not in
 * `schema.d.ts`. They take the class `person`, as the rescans do. The mark is ScadBuddy's own: it
 * does not archive the session on claude.ai. Every text is the machine's or the session's:
 * render it as text.
 */
import { request } from './client'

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
  last_seen: string
  archived_at: string | null
}

export interface EndedPage {
  sessions: EndedSession[]
  more: boolean
}

/** The archived ones, the latest archived first, or the others, the most recently seen first. */
export function readEndedSessions(options: { archived: boolean; limit: number; machineId?: string | null }, signal?: AbortSignal): Promise<EndedPage> {
  const query = new URLSearchParams({ archived: String(options.archived), limit: String(Math.min(options.limit, ENDED_MAX)) })
  if (options.machineId) query.set('machine_id', options.machineId)
  return request(`/fleet/ended-sessions?${query}`, { signal })
}

export interface ArchiveMark {
  session_id: string
  machine_id: string
  archived: boolean
  archived_at: string | null
}

/** Sets or clears the mark. Core refuses to archive a session that still runs (409 `session-live`). */
export function setSessionArchived(sessionId: string, machineId: string, archived: boolean): Promise<ArchiveMark> {
  return request(`/fleet/machines/${encodeURIComponent(machineId)}/sessions/${encodeURIComponent(sessionId)}/archived`, {
    method: 'PUT',
    body: JSON.stringify({ archived }),
  })
}
