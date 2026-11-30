/**
 * #7994 — the fleet server's read-only views (`tools/go/fleetchat` `registry.go`
 * `NewSessionsHandler` and `rotations.go` `NewRotationsHandler`). The fleet server is not
 * the API, so `schema.d.ts` has no types for them: the types below follow its JSON. The
 * browser reaches them on its own origin under `/fleet/api/`, which only the LAN host
 * routes to the fleet server (eh-homelab/clusters#4657). On any other host the path is
 * absent: a 404, the page's own HTML, or a redirect to a sign-in page. That is
 * {@link FleetAbsentError}, not a failure.
 *
 * Every text in these answers (paths, branches, names) is reported by each machine's
 * service: render it as text, never as HTML.
 */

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

const isJson = (response: Response) => /^application\/(problem\+)?json\b/i.test(response.headers.get('Content-Type') ?? '')

async function readFleet<T>(path: string, signal?: AbortSignal): Promise<T> {
  // `manual`: a front door that sends the browser to a sign-in page answers a redirect,
  // which is the path being absent here, not a page to follow.
  const response = await fetch(`/fleet/api/${path}`, { headers: { Accept: 'application/json' }, redirect: 'manual', signal })
  if (response.type === 'opaqueredirect' || response.status === 404 || (response.ok && !isJson(response))) throw new FleetAbsentError()
  if (!isJson(response)) throw new FleetReadError(response.status, `HTTP ${response.status}`)
  const body: unknown = await response.json()
  if (!response.ok) {
    const detail = typeof body === 'object' && body !== null && 'detail' in body && typeof body.detail === 'string' ? body.detail : `HTTP ${response.status}`
    throw new FleetReadError(response.status, detail)
  }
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
