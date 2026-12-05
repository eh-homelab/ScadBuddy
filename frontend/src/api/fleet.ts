/**
 * #7994 — the fleet server's views (`tools/go/fleetchat` `registry.go`
 * `NewSessionsHandler` and `rotations.go` `NewRotationsHandler`) and its chat reads
 * (`chat.go`), and core's continue ({@link continueFleet}). The fleet server is not
 * the API, so `schema.d.ts` has no types for them: the types below follow its JSON. The
 * browser reaches the fleet server's views and reads on its own origin under `/fleet/api/`,
 * and core's continue at {@link CONTINUE_PATH}. The LAN host routes that path
 * to the fleet server (eh-homelab/clusters#4657); any other host serves it only when core has
 * `SCADBUDDY_CORE_FLEET_URL` set (`tools/go/core/fleet_proxy.go`), which forwards it for a
 * caller of the class `person` (a person signed in themselves, or one the setting
 * `person_routes_also_allow` names). Elsewhere the path is
 * absent: a 404 that is not JSON, the page's own HTML, or a redirect to a sign-in page.
 * That is {@link FleetAbsentError}, not a failure. A JSON 404 is the fleet server's own.
 *
 * Every text in these answers (paths, branches, names) is reported by each machine's
 * service: render it as text, never as HTML.
 */
import { request } from './client'

import { REQUEST_HEADER } from '../lib/requestHeader'

/** The most sessions or rotations one read gives (`MaxSessionsPage`, `MaxRotationsPage`). */
export const FLEET_MAX_PAGE = 200

export interface FleetMachine {
  /** A SHA-256 of the machine's `/etc/machine-id` and the user. */
  id: string
  hostname: string
  os: string
  os_user: string
  /** The machine service's (fleetd's) build. */
  service_version: string
  last_seen: string
}

/** A credential by its id, name, kind and last 4 characters; never its secret. */
export interface FleetCredential {
  id: string
  /** Null, with `kind` and `last4` empty, when the credential no longer exists. */
  name: string | null
  kind: string
  last4: string
}

/** Where a session runs on one machine. A null is a fact the machine did not report. */
export interface FleetHost {
  machine: FleetMachine
  pid: number | null
  cwd: string | null
  config_dir: string
  transcript_path: string | null
  worktree_root: string | null
  git_remote: string | null
  git_branch: string | null
  git_head: string | null
  cc_version: string | null
  kind: string | null
  entrypoint: string | null
  name: string | null
  status: string | null
  credential: FleetCredential | null
  last_rate_limit_at: string | null
  last_reset_at: string | null
  last_seen: string
  /** Not seen for more than `StaleAfter` (10 minutes, two of fleetd's full refreshes). */
  stale: boolean
}

/**
 * A session and the machines it still runs on, the most recently seen first. The view
 * leaves out a host whose process has ended, and a session with no such host.
 */
export interface FleetSession {
  session_id: string
  handle: string | null
  /**
   * What the session says it works on (#8613), which it sets itself through fleet chat and
   * its person may edit; null when it has none. Text a session wrote: render it as text.
   */
  summary: string | null
  summary_updated_at: string | null
  last_seen: string
  hosts: FleetHost[]
}

export interface SessionsPage {
  sessions: FleetSession[]
  more: boolean
}

/** One told session's check of a rotation (spec 2026-11-26 §6.7). */
export type RotationResult = 'pending' | 'passed' | 'failed' | 'no-answer' | 'unreachable'

export interface RotationCheck {
  session_id: string
  result: RotationResult | string
  at: string | null
}

export interface FleetRotation {
  id: string
  machine: { id: string; hostname: string }
  config_dir: string | null
  from_credential: FleetCredential | null
  to_credential: FleetCredential | null
  reason: string
  rotated_at: string
  /** When a told session first passed the check. */
  verified_at: string | null
  sessions: RotationCheck[]
}

export interface RotationsPage {
  rotations: FleetRotation[]
  more: boolean
}

/** The path is not served on this host: the fleet is reachable on the LAN host only. */
export class FleetAbsentError extends Error {
  constructor() {
    super('The fleet is not served on this host.')
    this.name = 'FleetAbsentError'
  }
}

/** A fleet server's refusal or failure, with its problem `detail` when it gave one. */
export class FleetReadError extends Error {
  readonly status: number

  constructor(status: number, detail: string) {
    super(detail)
    this.name = 'FleetReadError'
    this.status = status
  }
}

/**
 * A read refused because of who asks (#9430): core's forward answers a caller who is not a
 * person signed in themselves 403 `not_a_person`, and its gate in `enforce` answers a caller
 * signed out 401 `signed_out`. The Fleet page asks the person to sign in.
 */
export class FleetSignInError extends Error {
  readonly reason: string

  constructor(reason: string) {
    super('Sign in to ScadBuddy yourself to see the fleet.')
    this.name = 'FleetSignInError'
    this.reason = reason
  }
}

const SIGN_IN_REASONS: ReadonlySet<string> = new Set(['not_a_person', 'signed_out'])

/** A continue the fleet refused because the target's last continue still runs or was less than a minute ago. */
export class FleetContinueTooSoonError extends Error {
  readonly retryAt: Date

  constructor(retryAt: Date) {
    super("This target's last continue is still running or was less than a minute ago.")
    this.name = 'FleetContinueTooSoonError'
    this.retryAt = retryAt
  }
}

/** A continue whose machine or session the fleet does not know. */
export class FleetUnknownTargetError extends Error {
  constructor(detail: string) {
    super(detail)
    this.name = 'FleetUnknownTargetError'
  }
}

const isJson = (response: Response) => /^application\/(problem\+)?json\b/i.test(response.headers.get('Content-Type') ?? '')

const field = (body: unknown, name: string): string | undefined =>
  typeof body === 'object' && body !== null && name in body && typeof (body as Record<string, unknown>)[name] === 'string' ? ((body as Record<string, unknown>)[name] as string) : undefined

async function readFleet<T>(path: string, signal?: AbortSignal): Promise<T> {
  // `manual`: a front door that sends the browser to a sign-in page answers a redirect,
  // which is the path being absent here, not a page to follow.
  const response = await fetch(`/fleet/api/${path}`, { headers: { Accept: 'application/json', [REQUEST_HEADER]: '1' }, redirect: 'manual', signal })
  // The fleet server's own 404 is JSON (an `after` that names no rotation): a failure with its detail.
  if (response.type === 'opaqueredirect' || ((response.ok || response.status === 404) && !isJson(response))) throw new FleetAbsentError()
  if (!isJson(response)) throw new FleetReadError(response.status, `HTTP ${response.status}`)
  const body: unknown = await response.json()
  const reason = field(body, 'reason')
  if ((response.status === 401 || response.status === 403) && reason !== undefined && SIGN_IN_REASONS.has(reason)) throw new FleetSignInError(reason)
  if (!response.ok) throw new FleetReadError(response.status, field(body, 'detail') ?? `HTTP ${response.status}`)
  return body as T
}

/** `GET /api/sessions?limit=`: the most recently seen sessions first, and whether more wait. */
export const readSessions = (limit: number, signal?: AbortSignal) => readFleet<SessionsPage>(`sessions?limit=${Math.min(Math.max(1, limit), FLEET_MAX_PAGE)}`, signal)

/** `GET /api/rotations`: the newest first, after the rotation `after` (none for the first page). */
export function readRotations(options: { after?: string; limit?: number } = {}, signal?: AbortSignal) {
  const query = new URLSearchParams()
  if (options.limit) query.set('limit', String(options.limit))
  if (options.after) query.set('after', options.after)
  const text = query.toString()
  return readFleet<RotationsPage>(text ? `rotations?${text}` : 'rotations', signal)
}

/** Who a continue tells: every live session, one machine's, or one session. */
export type ContinueTarget = { all: true } | { machine_id: string } | { session_id: string }

/**
 * A continue's options: with `seenSince`, only the sessions last seen at or after it are told;
 * with `text`, the sessions get it in place of the fleet's default message.
 */
export interface ContinueOptions {
  seenSince?: Date
  text?: string
  signal?: AbortSignal
}

/** A started continue: core's workflow that sends it, and how many live sessions it tells. */
export interface ContinueStarted {
  workflow_id: string
  sessions: number
}

/**
 * Core's person route for a continue: core knows who is signed in, so it takes the person's own
 * text and records the continue, with who sent it, in Activity.
 */
export const CONTINUE_PATH = '/api/v1/fleet/continue'

/** The reasons of core's continue 404 (`continue_target.go` `read`): a target it does not know. */
const UNKNOWN_TARGET_REASONS = new Set(['unknown-machine', 'unknown-session'])

/** How long a continue may take to answer before the page gives up: core answers at once (#9633). */
export const CONTINUE_TIMEOUT_MS = 20_000

/** A continue the page stopped waiting for after {@link CONTINUE_TIMEOUT_MS}. */
export class FleetContinueTimeoutError extends Error {
  constructor() {
    super('The fleet did not answer in time. The message may still go out.')
    this.name = 'FleetContinueTimeoutError'
  }
}

/** A continue's JSON 404 with no target reason: Python answered, as core serves no area `fleet`. */
export class FleetContinueUnservedError extends Error {
  constructor() {
    super('This server does not send continues yet (core serves no fleet area).')
    this.name = 'FleetContinueUnservedError'
  }
}

/**
 * Core's `POST /api/v1/fleet/continue` ({@link CONTINUE_PATH}, `tools/go/core/internal/fleet/
 * continue_target.go` `ContinuePublic`): core starts telling the target's live sessions its
 * default continue message (or `text`), records the continue in Activity with the signed-in
 * person, and answers at once with how many it tells; the request carries the target,
 * `seen_since` and `text` only. `sessions` 0 is an answer: no session of the target was live.
 * The refusals are {@link FleetContinueTooSoonError} (once a minute per target),
 * {@link FleetUnknownTargetError} (core's JSON 404 `unknown-machine` or `unknown-session`), and
 * {@link FleetAbsentError} where the host does not route the path, as for the reads, and
 * {@link FleetContinueUnservedError} where core serves no area `fleet` (any other JSON 404); no answer in {@link CONTINUE_TIMEOUT_MS} is a
 * {@link FleetContinueTimeoutError}; anything else is a {@link FleetReadError}.
 */
export async function continueFleet(target: ContinueTarget, { seenSince, text, signal }: ContinueOptions = {}): Promise<ContinueStarted> {
  const timeout = AbortSignal.timeout(CONTINUE_TIMEOUT_MS)
  const response = await fetch(CONTINUE_PATH, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json', [REQUEST_HEADER]: '1' },
    body: JSON.stringify({ ...target, ...(seenSince && { seen_since: seenSince.toISOString() }), ...(text !== undefined && { text }) }),
    redirect: 'manual',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  }).catch((cause: unknown) => {
    if (timeout.aborted && !signal?.aborted) throw new FleetContinueTimeoutError()
    throw cause
  })
  // Core's refusals are JSON; a host without the route answers anything else.
  if (response.type === 'opaqueredirect' || ((response.ok || response.status === 404 || response.status === 405) && !isJson(response))) throw new FleetAbsentError()
  if (!isJson(response)) throw new FleetReadError(response.status, `HTTP ${response.status}`)
  const body: unknown = await response.json()
  if (response.status === 429) {
    const at = Date.parse(field(body, 'retry_at') ?? '')
    const after = Number(response.headers.get('Retry-After'))
    throw new FleetContinueTooSoonError(new Date(Number.isFinite(at) ? at : Date.now() + (Number.isFinite(after) && after > 0 ? after : 60) * 1000))
  }
  if (response.status === 404) {
    // Core's 404 names the target's reason. Any other JSON 404 is Python's: core serves no
    // area `fleet`.
    const reason = field(body, 'reason')
    if (reason === undefined || !UNKNOWN_TARGET_REASONS.has(reason)) throw new FleetContinueUnservedError()
    throw new FleetUnknownTargetError(field(body, 'detail') ?? 'no machine or session has that id')
  }
  if (!response.ok) throw new FleetReadError(response.status, field(body, 'detail') ?? `HTTP ${response.status}`)
  const record = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {}
  return {
    workflow_id: typeof record.workflow_id === 'string' ? record.workflow_id : '',
    sessions: typeof record.sessions === 'number' && Number.isFinite(record.sessions) ? record.sessions : 0,
  }
}

/** The most characters a session's summary holds, after it is trimmed (core's `SummaryMax`). */
export const SUMMARY_MAX = 500

/**
 * Every character Go's `unicode.IsSpace` takes as space, which core's `strings.TrimSpace` trims.
 * JavaScript's `trim()` differs: it also takes U+FEFF, which core keeps, and not U+0085.
 */
const GO_SPACE = '[\\t\\n\\v\\f\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]'
const GO_TRIM = new RegExp(`^${GO_SPACE}+|${GO_SPACE}+$`, 'g')

/** The summary text as core keeps it: trimmed of Go's space (`summary.go` `readSummary`). */
export function trimSummary(text: string): string {
  return text.replace(GO_TRIM, '')
}

/** A session's summary as core answers a write of it. */
export interface SessionSummary {
  session_id: string
  summary: string | null
  summary_updated_at: string | null
}

/**
 * `PUT /api/v1/fleet/sessions/{session_id}/summary` (`tools/go/core/internal/fleet/summary.go`):
 * the person edits the summary of a session they own; an empty text clears it. Core trims it,
 * refuses a control character other than a newline or more than `SUMMARY_MAX` characters
 * (422), and answers 404 for a session that is not the person's. Core serves it on
 * ScadBuddy's own origin, not the fleet server, so it is not in `schema.d.ts`.
 */
export function setSessionSummary(sessionId: string, text: string): Promise<SessionSummary> {
  return request(`/fleet/sessions/${encodeURIComponent(sessionId)}/summary`, { method: 'PUT', body: JSON.stringify({ text }) })
}

/**
 * The fleet page on the LAN sibling of the host the user is on: the second label becomes
 * `internal` (`scadbuddy.sso.nullreference.io` is `scadbuddy.internal.nullreference.io`).
 * Null when the host has no such sibling (it is already `internal`, or has under 3 labels).
 */
export function lanFleetUrl(here: Pick<Location, 'protocol' | 'hostname' | 'port'> = window.location): string | null {
  const labels = here.hostname.split('.')
  if (labels.length < 3 || labels[1] === 'internal' || labels.some((label) => label === '')) return null
  labels[1] = 'internal'
  return `${here.protocol}//${labels.join('.')}${here.port ? `:${here.port}` : ''}/fleet`
}

/**
 * #9465 — fleet chat as a person reads it (`tools/go/fleetchat` `chat.go`): every channel, and
 * a channel's messages paged back by seq. It reads as no agent, so no session's cursor moves.
 * Message text is any session's (or GitHub's): render it as text, never as HTML.
 */
export interface FleetChannel {
  name: string
  /** The members' handles. */
  members: string[]
  /** The newest message's seq and time; null when the channel has none. */
  last_seq: number | null
  last_sent_at: string | null
}

export interface FleetMessage {
  seq: number
  /** A session's handle, or a virtual sender's name (such as `github` or `rotator`). */
  from: string
  channel?: string
  text: string
  sent_at: string
}

/** A page of a channel's messages, the newest first, and whether older ones remain. */
export interface MessagesPage {
  messages: FleetMessage[]
  more: boolean
}

/** How many messages a page asks for. */
export const MESSAGES_PAGE = 50

/** `GET /api/channels`: every channel, the one with the newest message first. */
export const readChannels = (signal?: AbortSignal) => readFleet<{ channels: FleetChannel[] }>('channels', signal)

/** `GET /api/messages?channel=`: the newest page, or the page below `before`. */
export function readChannelMessages(channel: string, options: { before?: number; limit?: number } = {}, signal?: AbortSignal) {
  const query = new URLSearchParams({ channel, limit: String(options.limit ?? MESSAGES_PAGE) })
  if (options.before) query.set('before', String(options.before))
  return readFleet<MessagesPage>(`messages?${query.toString()}`, signal)
}
