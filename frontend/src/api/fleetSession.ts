/**
 * #9414 — one fleet session as its page reads it: core's `GET /api/v1/fleet/sessions/{id}/events`,
 * `…/touches`, `…/touches/edits`, and the session's files (`GET /api/v1/fleet/sessions?session_id=`,
 * `…/files/content`), all in `tools/go/core/internal/fleet` (`session.go`, `files.go`). Python serves
 * none of them, so they are not in `schema.d.ts`: the types follow core's JSON. The readers are
 * the session's person (signed in, or a `transcripts` token) and a service they granted; another
 * person's session is a 404. Every text is the session's and its tools': render it as text, never
 * as HTML. Core redacts credential shapes from events and edits, unless `unredacted` asks for them as they are (#11815),
 * and never from a file's bytes.
 */
import type { ArchivePush } from './fleetArchive'
import { API_BASE, request, requestRaw } from './client'
import type { FleetCredential } from './fleet'
import type { SessionUploads } from './fleetUploads'
import type { RemoteControlResult } from './fleetTmux'

/** The topic of a session's new transcript and file bytes (core `fleet.SessionTopicPrefix`). */
export const fleetSessionTopic = (sessionId: string) => `fleet:session:${sessionId}`

export type SessionEventKind = 'person' | 'assistant' | 'tool_call' | 'tool_result' | 'notice'

/** One change an editing call asked for, from its input: a Write's `old` is empty. */
export interface SessionEdit {
  path: string
  tool: string
  old: string
  new: string
  truncated?: boolean
}

export interface SessionEvent {
  /** The position after the event's line: the next page's `after`. */
  cursor: string
  kind: SessionEventKind
  uuid?: string
  at: string | null
  text?: string
  truncated?: boolean
  queued?: boolean
  tool_use_id?: string
  name?: string
  summary?: string
  edits?: SessionEdit[]
  is_error?: boolean
  /** The subagent this call started; its transcript reads with `path`. */
  subagent?: { agent_id: string; path: string }
}

export interface EventsPage {
  session_id: string
  path: string
  generation: number
  events: SessionEvent[]
  next: string
  more: boolean
  /** Of a page read back: the next one's `before`, and whether older events are left. */
  prev?: string
  earlier?: boolean
  restarted: boolean
  uploaded_bytes: number
}

/** A page of a transcript's events after `after` (none: from the start), or the last ones before `before` (`end`: the newest). */
export function readSessionEvents(sessionId: string, options: { after?: string; before?: string; path?: string; limit?: number; unredacted?: boolean } = {}, signal?: AbortSignal): Promise<EventsPage> {
  const query = new URLSearchParams()
  if (options.path) query.set('path', options.path)
  if (options.after) query.set('after', options.after)
  if (options.before) query.set('before', options.before)
  if (options.limit) query.set('limit', String(options.limit))
  if (options.unredacted) query.set('unredacted', 'true')
  const text = query.toString()
  return request(`/fleet/sessions/${encodeURIComponent(sessionId)}/events${text ? `?${text}` : ''}`, { signal })
}

export interface SessionTouch {
  path: string
  tool: 'Read' | 'Edit' | 'Write' | 'MultiEdit' | 'NotebookEdit' | 'Bash'
  count: number
  first_at: string
  last_at: string
}

export interface SessionRef {
  repo: string
  number: number
  count: number
  first_at: string
  last_at: string
}

/** This session's result of a rotation's continue check (core `fleet.CloseStale`). */
export interface SessionCheck {
  session_id: string
  result: 'pending' | 'passed' | 'failed' | 'no-answer' | 'unreachable'
  at: string | null
}

/** A rotation of the host's config dir. A login is null for none, a removed one or an agent-only one. */
export interface SessionRotation {
  id: string
  rotated_at: string
  reason: string
  from_credential: FleetCredential | null
  to_credential: FleetCredential | null
  verified_at: string | null
  /** Null when the rotation did not tell this session. */
  check: SessionCheck | null
  /** What fleetd did with `/remote-control` for this session after the rotation; null when it named none. */
  remote_control: RemoteControlResult | null
}

export interface SessionHost {
  machine_id: string
  hostname: string
  cwd: string | null
  worktree_root: string | null
  git_remote: string | null
  git_branch: string | null
  git_head: string | null
  config_dir: string
  /** The tmux pane fleetd saw the session in; null when none. */
  tmux_pane: string | null
  /** What Claude Code says of the session, as `FleetHost`'s; left out by an older core. */
  kind?: string | null
  entrypoint?: string | null
  status?: string | null
  credential_id: string | null
  /** The login by its non-secret columns; null for none, a removed one or an agent-only one. */
  credential: FleetCredential | null
  live: boolean
  /** ScadBuddy's archive mark on this machine's row (#11414); null when not archived. */
  archived_at: string | null
  /** Since when the session, which still runs there, waits to be archived at its end (#11802); null, or left out by an older core, when it does not. */
  archive_asked_at?: string | null
  /** The push of the archived session's files (#11410); null, or left out by an older core, when none was asked for. */
  push?: ArchivePush | null
  /** How many of the session's files are only on the machine; left out by an older core. */
  uploads?: SessionUploads | null
  first_seen: string
  last_seen: string
  /** The latest rotations of `config_dir` on this machine, the latest first. */
  rotations: SessionRotation[]
  /** Older rotations wait past the ones listed. */
  rotations_more: boolean
}

export interface TouchesPage {
  session_id: string
  touches: SessionTouch[]
  more: boolean
  refs: SessionRef[]
  hosts: SessionHost[]
  /** Chunks the index has not counted yet: read again while this is not 0. */
  pending_chunks: number
  /** #11881 — the session on claude.ai (`session_…`), when it had Remote Control. An older core sends neither this nor the cost. */
  claude_session?: string | null
  /** What Claude Code counted when its process last ended, in US dollars at API prices. */
  cost_usd?: number | null
}

export function readSessionTouches(sessionId: string, signal?: AbortSignal): Promise<TouchesPage> {
  return request(`/fleet/sessions/${encodeURIComponent(sessionId)}/touches`, { signal })
}

export interface EditAt extends SessionEdit {
  at: string | null
  source: string
  cursor: string
  tool_use_id: string
}

export interface EditsPage {
  session_id: string
  file: string
  edits: EditAt[]
  /** False when core stopped reading early. */
  complete: boolean
}

export function readSessionEdits(sessionId: string, file: string, unredacted: boolean, signal?: AbortSignal): Promise<EditsPage> {
  return request(`/fleet/sessions/${encodeURIComponent(sessionId)}/touches/edits?file=${encodeURIComponent(file)}${unredacted ? '&unredacted=true' : ''}`, { signal })
}

export interface SessionFile {
  path: string
  kind: 'transcript' | 'file'
  media_type: string
  machine_id: string
  generation: number
  uploaded_bytes: number
  file_sha256: string | null
  updated_at: string
}

/** The session's files, transcripts and side files alike; none when core holds none. */
export async function readSessionFiles(sessionId: string, signal?: AbortSignal): Promise<SessionFile[]> {
  const page = await request<{ sessions: { session_id: string; files: SessionFile[] }[] }>(`/fleet/sessions?session_id=${encodeURIComponent(sessionId)}`, { signal })
  return page.sessions.find((s) => s.session_id === sessionId)?.files ?? []
}

/** The address of a file's bytes, served as an inert attachment. */
export const sessionFileUrl = (sessionId: string, path: string) => `${API_BASE}/fleet/sessions/${encodeURIComponent(sessionId)}/files/content?path=${encodeURIComponent(path)}`

/** The most bytes of a file the page shows as text. */
export const TEXT_SHOWN_MAX = 512 * 1024

/**
 * A text file's text, at most `TEXT_SHOWN_MAX` bytes of it, and whether it was cut. The body is
 * read as a stream and cancelled once past the cap, so the rest of a large file is not downloaded.
 */
export async function readSessionFileText(sessionId: string, path: string, signal?: AbortSignal): Promise<{ text: string; cut: boolean }> {
  const response = await requestRaw(`/fleet/sessions/${encodeURIComponent(sessionId)}/files/content?path=${encodeURIComponent(path)}`, { signal })
  const chunks: Uint8Array[] = []
  let size = 0
  const reader = response.body?.getReader()
  while (reader && size <= TEXT_SHOWN_MAX) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
    size += value.length
  }
  const cut = size > TEXT_SHOWN_MAX
  if (cut) await reader?.cancel()
  const bytes = new Uint8Array(size)
  let at = 0
  for (const chunk of chunks) {
    bytes.set(chunk, at)
    at += chunk.length
  }
  return { text: new TextDecoder().decode(bytes.subarray(0, TEXT_SHOWN_MAX)), cut }
}
