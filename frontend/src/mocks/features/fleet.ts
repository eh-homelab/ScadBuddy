import { HttpResponse, http } from 'msw'
import {
  SUMMARY_MAX,
  trimSummary,
  type FleetChannel,
  type FleetHost,
  type FleetMachine,
  type FleetMessage,
  type FleetRotation,
  type FleetSession,
} from '../../api/fleet'

/**
 * #7994 — the fleet server's `GET /api/sessions` and `GET /api/rotations` (`tools/go/fleetchat`
 * `registry.go`, `rotations.go`), as the LAN host serves them under `/fleet/api/`, and core's
 * `POST /api/v1/fleet/continue` (`continue_target.go` `ContinuePublic`). A continue answers how many of the target's
 * sessions have a host that is not stale, and, when that is not 0, refuses the same target again
 * within `CONTINUE_EVERY_MS` with a 429. Machines `LAPTOP` and `BUILDER`, sessions on one or both of them (one stale),
 * and rotations newest first. `setFleetAbsent()` answers as a host that does not route the path (a plain
 * 404), and `setRotationsAbsent()` as a fleet server that has no rotations route yet.
 *
 * Core's `PUT /api/v1/fleet/sessions/{id}/summary` (#8613, `tools/go/core/internal/fleet/summary.go`)
 * edits a session's summary as core does: trimmed of Go's space (`trimSummary`), an empty text clears it, a control character
 * other than a newline or more than `SUMMARY_MAX` characters is a 422, and a session in
 * `OTHERS_SESSIONS` (another person's) or unknown is a 404.
 *
 * Fleet chat's reads (#9465, `chat.go`): `GET /api/channels` and
 * `GET /api/messages` (`channel`, `before`, `limit`; the newest first). `agent-fleet`
 * holds more than one page, a reference channel holds a post from the virtual sender `github`,
 * and `quiet` holds none. `postChatMessage` adds a message, as a session's send would;
 * `setChatAbsent()` answers as a fleet server with no chat routes yet.
 */

const SESSIONS = '/fleet/api/sessions'
const ROTATIONS = '/fleet/api/rotations'
const CONTINUE = '/api/v1/fleet/continue'
const SUMMARY = '/api/v1/fleet/sessions/:sessionId/summary'
const CHANNELS = '/fleet/api/channels'
const MESSAGES = '/fleet/api/messages'

/** The fleet server takes one continue per target in this window. */
export const CONTINUE_EVERY_MS = 60_000

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString()

export const LAPTOP: FleetMachine = {
  id: '1bbde9660ba29b1e72fd1dbc7041637930b6eadc9b5a76317ddce4ab929a29c9',
  hostname: 'newoldboy',
  os: 'linux/amd64 Ubuntu 24.04.5 LTS',
  os_user: 'elan',
  service_version: 'ba03e5c9cd73d68894253a8fdccac149a848625d',
  last_seen: ago(1),
}

export const BUILDER: FleetMachine = {
  id: '7f3a0c2d9e8b1a6f5c4d3e2b1a0f9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a2f',
  hostname: 'builder-01',
  os: 'linux/arm64 Debian GNU/Linux 12 (bookworm)',
  os_user: 'ci',
  service_version: 'v0.4.2',
  last_seen: ago(3),
}

const host = (machine: FleetMachine, over: Partial<FleetHost>): FleetHost => ({
  machine,
  pid: 49754,
  cwd: '/home/elan/repos/eh-homelab/ScadBuddy',
  config_dir: '/home/elan/.claude',
  transcript_path: null,
  worktree_root: '/home/elan/repos/eh-homelab/ScadBuddy',
  git_remote: 'https://github.com/eh-homelab/ScadBuddy',
  git_branch: 'main',
  git_head: '8ce854ae8d2a3f1b0c9e7d6a5b4c3d2e1f0a9b8c',
  cc_version: '2.1.332',
  kind: 'interactive',
  entrypoint: 'cli',
  name: null,
  status: 'busy',
  credential: { id: 'c1', name: 'Work', kind: 'oauth', last4: '9f2c' },
  last_rate_limit_at: null,
  last_reset_at: null,
  last_seen: ago(1),
  stale: false,
  ...over,
})

export const FLEET_SESSIONS: FleetSession[] = [
  {
    session_id: '3c9bebac-e652-4625-a8da-5b721515d93c',
    handle: '3c9bebac',
    summary: 'Writing the Cilium BGP plan for the primary cluster.\nNext: the UDM peer config.',
    summary_updated_at: ago(4),
    last_seen: ago(1),
    hosts: [host(LAPTOP, { name: 'clusters-ad', git_branch: 'docs/primary-cilium-bgp-plan', cwd: '/home/elan/repos/eh-homelab/clusters', status: 'shell' })],
  },
  {
    session_id: 'c8b24e1d-2d5f-4b20-a63e-32f21dc29980',
    handle: 'c8b24e1d',
    summary: null,
    summary_updated_at: null,
    last_seen: ago(2),
    hosts: [
      host(LAPTOP, { git_branch: 'feat/7994-fleet-page', last_seen: ago(2), last_rate_limit_at: ago(90), last_reset_at: new Date(Date.now() + 2 * 3_600_000).toISOString() }),
      host(BUILDER, { config_dir: '/home/ci/.claude-b', cwd: '/srv/ci/ScadBuddy', credential: { id: 'c2', name: 'Spare', kind: 'oauth', last4: '07ab' }, last_seen: ago(3), pid: 1201 }),
    ],
  },
  {
    session_id: '5d1e9a04-0b7c-4c55-9e1f-2a3b4c5d6e7f',
    handle: null,
    summary: 'Running the nightly e2e stack.',
    summary_updated_at: ago(40),
    last_seen: ago(25),
    hosts: [host(BUILDER, { cwd: null, git_branch: null, cc_version: null, credential: null, last_seen: ago(25), stale: true, pid: null })],
  },
  {
    session_id: '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d',
    handle: '9a8b7c6d',
    summary: null,
    summary_updated_at: null,
    last_seen: ago(5),
    hosts: [host(LAPTOP, { config_dir: '/home/elan/.claude-2', credential: { id: 'gone', name: null, kind: '', last4: '' }, last_seen: ago(5) })],
  },
]

export const FLEET_ROTATIONS: FleetRotation[] = [
  {
    id: '0b3f2a1e-4c5d-4e6f-8a7b-9c0d1e2f3a4b',
    machine: { id: LAPTOP.id, hostname: LAPTOP.hostname },
    config_dir: '/home/elan/.claude',
    from_credential: { id: 'c2', name: 'Spare', kind: 'oauth', last4: '07ab' },
    to_credential: { id: 'c1', name: 'Work', kind: 'oauth', last4: '9f2c' },
    reason: 'rate-limited',
    rotated_at: ago(30),
    verified_at: ago(29),
    sessions: [
      { session_id: 'c8b24e1d-2d5f-4b20-a63e-32f21dc29980', result: 'passed', at: ago(29) },
      { session_id: '3c9bebac-e652-4625-a8da-5b721515d93c', result: 'no-answer', at: null },
    ],
  },
  {
    id: '1c4a3b2f-5d6e-4f7a-9b8c-0d1e2f3a4b5c',
    machine: { id: BUILDER.id, hostname: BUILDER.hostname },
    config_dir: '/home/ci/.claude-b',
    from_credential: { id: 'gone', name: null, kind: '', last4: '' },
    to_credential: { id: 'c2', name: 'Spare', kind: 'oauth', last4: '07ab' },
    reason: 'manual',
    rotated_at: ago(300),
    verified_at: null,
    sessions: [{ session_id: '5d1e9a04-0b7c-4c55-9e1f-2a3b4c5d6e7f', result: 'failed', at: ago(299) }],
  },
  {
    id: '2d5b4c3a-6e7f-4a8b-8c9d-1e2f3a4b5c6d',
    machine: { id: LAPTOP.id, hostname: LAPTOP.hostname },
    config_dir: null,
    from_credential: null,
    to_credential: { id: 'c1', name: 'Work', kind: 'oauth', last4: '9f2c' },
    reason: 'expired',
    rotated_at: ago(2_000),
    verified_at: null,
    sessions: [],
  },
]

/** The chat's channels and members; the messages carry the rest. */
export const CHAT_CHANNELS: { name: string; members: string[] }[] = [
  { name: 'agent-fleet', members: ['3c9bebac', '9a8b7c6d', 'c8b24e1d', 'f00dcafe'] },
  { name: 'eh-homelab/scadbuddy#9465', members: ['c8b24e1d'] },
  { name: 'quiet', members: ['9a8b7c6d'] },
]

/** `agent-fleet`'s messages: more than one page, oldest first, the last minutes ago. */
function chatSeed(): FleetMessage[] {
  const out: FleetMessage[] = []
  const senders = ['3c9bebac', '9a8b7c6d', 'f00dcafe']
  for (let n = 1; n <= 60; n++) {
    out.push({ seq: n, from: senders[n % 3]!, channel: 'agent-fleet', text: `Status ${n}: still on the same task.`, sent_at: ago(200 - n * 3) })
  }
  out.push(
    { seq: 61, from: 'c8b24e1d', channel: 'eh-homelab/scadbuddy#9465', text: 'Starting the Chat view.', sent_at: ago(15) },
    { seq: 62, from: 'github', channel: 'eh-homelab/scadbuddy#9465', text: 'CI failed on eh-homelab/ScadBuddy#9466 (run 77).', sent_at: ago(12) },
    { seq: 63, from: 'c8b24e1d', channel: 'agent-fleet', text: 'Taking eh-homelab/ScadBuddy#9465.\nIt reads <b>channels</b> as text.', sent_at: ago(4) },
    { seq: 64, from: 'c8b24e1d', channel: 'agent-fleet', text: 'Pushed the first commit.', sent_at: ago(3) },
  )
  return out
}

/** Sessions another person owns: core answers their summary write 404, as for an unknown one. */
export const OTHERS_SESSIONS = new Set(['5d1e9a04-0b7c-4c55-9e1f-2a3b4c5d6e7f'])

let sessions: FleetSession[] = FLEET_SESSIONS
let rotations: FleetRotation[] = FLEET_ROTATIONS
let absent = false
let rotationsAbsent = false
let chatAbsent = false
let chat: FleetMessage[] = chatSeed()
/** When each target (`all`, `machine:<id>`, `session:<id>`) was last continued. */
const continuedAt = new Map<string, number>()
/** How many next continues answer 502 before anything is held (`failNextContinue`). */
let failNext = 0

/** The next `times` continues fail with the fleet server's 502, as a core that did not answer. */
export function failNextContinue(times = 1) {
  failNext = times
}

export function setFleetSessions(next: FleetSession[]): void {
  sessions = next
}
export function setFleetRotations(next: FleetRotation[]): void {
  rotations = next
}
export function setFleetAbsent(): void {
  absent = true
}
export function setRotationsAbsent(): void {
  rotationsAbsent = true
}
export function setChatAbsent(): void {
  chatAbsent = true
}
/** Adds a channel message, as a session's send would, and is it. */
export function postChatMessage(channel: string, from: string, text: string): FleetMessage {
  const message: FleetMessage = { seq: (chat.at(-1)?.seq ?? 0) + 1, from, channel, text, sent_at: new Date().toISOString() }
  chat = [...chat, message]
  return message
}

function channelList(): FleetChannel[] {
  return CHAT_CHANNELS.map((channel) => {
    const last = chat.filter((message) => message.channel === channel.name).at(-1)
    return { name: channel.name, members: [...channel.members].sort(), last_seq: last?.seq ?? null, last_sent_at: last?.sent_at ?? null }
  }).sort((a, b) => (b.last_seq ?? -1) - (a.last_seq ?? -1) || a.name.localeCompare(b.name))
}

export function reset(): void {
  sessions = FLEET_SESSIONS
  rotations = FLEET_ROTATIONS
  absent = false
  rotationsAbsent = false
  chatAbsent = false
  chat = chatSeed()
  continuedAt.clear()
  failNext = 0
}

const problem = (status: number, detail: string, reason?: string) =>
  HttpResponse.json({ status, detail, ...(reason !== undefined && { reason }) }, { status, headers: { 'Content-Type': 'application/problem+json' } })
const notFound = () => new HttpResponse('404 page not found\n', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } })

/** A limit as the fleet server takes it: 1 to 200, else a 400; none is its page size, 50. */
function limitOf(url: URL): number | Response {
  const text = url.searchParams.get('limit')
  if (text === null) return 50
  const n = Number(text)
  return Number.isInteger(n) && n >= 1 && n <= 200 ? n : problem(400, 'limit must be a whole number from 1 to 200')
}

const BAD_TARGET = 'the target must be exactly one of all, machine_id or session_id'

/** The continue's target as core's `continue_target.go` `read` checks it, or its refusal. */
async function targetOf(request: Request): Promise<{ key: string; told: (session: FleetSession) => boolean } | Response> {
  let body: unknown
  try {
    body = await request.json()
  } catch {
    return problem(400, 'the body must be one JSON object')
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return problem(400, 'the body must be one JSON object')
  const { seen_since: sinceText, text, ...rest } = body as Record<string, unknown>
  if (text !== undefined && (typeof text !== 'string' || text.trim() === '' || [...text].length > 4000)) return problem(422, BAD_TARGET)
  const since = sinceText === undefined ? undefined : typeof sinceText === 'string' ? Date.parse(sinceText) : NaN
  if (since !== undefined && Number.isNaN(since)) return problem(422, BAD_TARGET)
  const target = targetIn(rest)
  if (target instanceof Response || since === undefined) return target
  return { key: target.key, told: (session) => target.told(session) && Date.parse(session.last_seen) >= since }
}

/** The target alone, without `seen_since`. */
function targetIn(body: Record<string, unknown>): { key: string; told: (session: FleetSession) => boolean } | Response {
  const entries = Object.entries(body)
  if (entries.length !== 1) return problem(422, BAD_TARGET)
  const [name, value] = entries[0]!
  if (name === 'all' && value === true) return { key: 'all', told: () => true }
  if (name === 'machine_id' && typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)) {
    if (!sessions.some((session) => session.hosts.some((h) => h.machine.id === value))) return problem(404, 'no fleet machine has that id', 'unknown-machine')
    return { key: `machine:${value}`, told: (session) => session.hosts.some((h) => h.machine.id === value && !h.stale) }
  }
  if (name === 'session_id' && typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value)) {
    if (!sessions.some((session) => session.session_id === value)) return problem(404, 'no fleet session has that id', 'unknown-session')
    return { key: `session:${value}`, told: (session) => session.session_id === value }
  }
  return problem(422, BAD_TARGET)
}

export const handlers = [
  http.get(SESSIONS, ({ request }) => {
    if (absent) return notFound()
    const url = new URL(request.url)
    if ([...url.searchParams.keys()].some((key) => key !== 'limit')) return problem(400, 'the only query parameter is limit, once')
    const limit = limitOf(url)
    if (limit instanceof Response) return limit
    return HttpResponse.json({ sessions: sessions.slice(0, limit), more: sessions.length > limit }, { headers: { 'Cache-Control': 'no-store' } })
  }),

  http.get(ROTATIONS, ({ request }) => {
    if (absent || rotationsAbsent) return notFound()
    const url = new URL(request.url)
    const limit = limitOf(url)
    if (limit instanceof Response) return limit
    const after = url.searchParams.get('after')
    let start = 0
    if (after) {
      const at = rotations.findIndex((rotation) => rotation.id === after)
      if (at < 0) return problem(404, 'no rotation has that id')
      start = at + 1
    }
    const page = rotations.slice(start, start + limit)
    return HttpResponse.json({ rotations: page, more: rotations.length > start + limit }, { headers: { 'Cache-Control': 'no-store' } })
  }),

  http.get(CHANNELS, ({ request }) => {
    if (absent || chatAbsent) return notFound()
    if (new URL(request.url).search) return problem(400, 'the channels take no query parameter')
    return HttpResponse.json({ channels: channelList() }, { headers: { 'Cache-Control': 'no-store' } })
  }),

  http.get(MESSAGES, ({ request }) => {
    if (absent || chatAbsent) return notFound()
    const url = new URL(request.url)
    const name = url.searchParams.get('channel')
    if (!name) return problem(400, 'give the channel')
    if (!CHAT_CHANNELS.some((channel) => channel.name === name)) return problem(404, 'no channel has that name')
    const limit = limitOf(url)
    if (limit instanceof Response) return limit
    const beforeText = url.searchParams.get('before')
    const before = beforeText === null ? Infinity : Number(beforeText)
    if (!Number.isInteger(before) && before !== Infinity) return problem(400, 'before must be a seq of 1 or more')
    const older = chat.filter((message) => message.channel === name && message.seq < before).reverse()
    return HttpResponse.json({ messages: older.slice(0, limit), more: older.length > limit }, { headers: { 'Cache-Control': 'no-store' } })
  }),

  http.put(SUMMARY, async ({ request, params }) => {
    const id = String(params.sessionId)
    const at = sessions.findIndex((session) => session.session_id === id)
    if (at < 0 || OTHERS_SESSIONS.has(id)) return HttpResponse.json({ status: 404, detail: 'no fleet session of yours has that id', reason: 'unknown-session' }, { status: 404 })
    const body: unknown = await request.json().catch(() => null)
    const raw = typeof body === 'object' && body !== null && 'text' in body ? body.text : undefined
    if (typeof raw !== 'string') return HttpResponse.json({ detail: 'the request did not match the expected shape', errors: [] }, { status: 422 })
    const text = trimSummary(raw)
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/.test(text) || [...text].length > SUMMARY_MAX) {
      return HttpResponse.json({ detail: `a summary is plain text of at most ${SUMMARY_MAX} characters`, errors: [] }, { status: 422 })
    }
    const summary = text === '' ? null : text
    const summary_updated_at = new Date().toISOString()
    sessions = sessions.map((session, index) => (index === at ? { ...session, summary, summary_updated_at } : session))
    return HttpResponse.json({ session_id: id, summary, summary_updated_at })
  }),

  http.post(CONTINUE, async ({ request }) => {
    if (absent) return notFound()
    if (new URL(request.url).search) return problem(400, 'the continue takes no query parameters')
    const target = await targetOf(request)
    if (target instanceof Response) return target
    const last = continuedAt.get(target.key)
    if (last !== undefined && Date.now() - last < CONTINUE_EVERY_MS) {
      const retryAt = last + CONTINUE_EVERY_MS
      return HttpResponse.json(
        { status: 429, detail: "this target's last continue is still running or was less than a minute ago", reason: 'continue-too-soon', retry_at: new Date(retryAt).toISOString() },
        { status: 429, headers: { 'Content-Type': 'application/problem+json', 'Retry-After': String(Math.max(1, Math.ceil((retryAt - Date.now()) / 1000))) } },
      )
    }
    if (failNext > 0) {
      failNext -= 1
      return problem(502, 'the continue could not be sent')
    }
    const told = sessions.filter((session) => session.hosts.some((h) => !h.stale) && target.told(session)).length
    // As core's workflow: only a continue that tells a session holds its target.
    if (told > 0) continuedAt.set(target.key, Date.now())
    return HttpResponse.json({ workflow_id: `fleet-continue-${target.key}`, sessions: told }, { headers: { 'Cache-Control': 'no-store' } })
  }),
]
