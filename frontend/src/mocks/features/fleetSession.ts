import { HttpResponse, http } from 'msw'
import type { EditAt, SessionEvent, SessionFile, SessionHost, SessionRef, SessionTouch } from '../../api/fleetSession'
import { fleetSessionTopic } from '../../api/fleetSession'
import { emitRealtime } from '../realtime'
import { FLEET_SESSIONS, LAPTOP } from './fleet'
import { archiveAskedAt, archivedAt, hasEnded, pushOf } from './fleetArchive'
import { uploadsOf } from './fleetUploads'

/**
 * #9414 — core's session page reads (`tools/go/core/internal/fleet/session.go`): the events of
 * `FLEET_SESSIONS[1]` (and of its subagent's transcript), its touches, an edited file's changes, and
 * its files. A cursor here is `0:<events read>`, as core's is `<generation>:<byte offset>`: opaque to
 * the page. Every other session is a 404, as another person's is. `appendFleetSessionEvents` adds
 * events and tells the page on `fleet:session:<id>`, as a chunk's commit does, and so do
 * `addFleetSessionEdit` (an edit and its touch count) and `growFleetSessionFile` (a side file's text);
 * `setPendingChunks` answers the touches read as a session whose chunks are still being counted;
 * `notInTmux` answers its host with no tmux pane (#9904).
 */

export const FLEET_SESSION_ID = FLEET_SESSIONS[1]!.session_id
const SUBAGENT = 'subagents/agent-a1b2c3d4.jsonl'

const at = (second: number) => new Date(Date.UTC(2026, 10, 29, 23, 41, second)).toISOString()

/** What core hides in the seed unless a read says `unredacted`. */
export const SEED_KEY = 'example-key-of-the-mock'
const shownTo = (url: URL, text: string | undefined) => (url.searchParams.get('unredacted') === 'true' ? text?.replaceAll('[redacted]', SEED_KEY) : text)

const SEED: SessionEvent[] = [
  { cursor: '', kind: 'person', at: at(0), text: 'Build eh-homelab/ScadBuddy#9414. The key is [redacted].' },
  { cursor: '', kind: 'assistant', at: at(2), text: 'Reading the files.' },
  { cursor: '', kind: 'tool_call', at: at(2), tool_use_id: 'toolu_read', name: 'Read', summary: '/repo/a.go' },
  { cursor: '', kind: 'tool_call', at: at(2), tool_use_id: 'toolu_bash', name: 'Bash', summary: 'cat /repo/b.txt' },
  { cursor: '', kind: 'tool_result', at: at(3), tool_use_id: 'toolu_read', text: 'package a\n' },
  { cursor: '', kind: 'tool_result', at: at(3), tool_use_id: 'toolu_bash', text: 'exit 1', is_error: true },
  {
    cursor: '',
    kind: 'tool_call',
    at: at(4),
    tool_use_id: 'toolu_edit',
    name: 'Edit',
    summary: '/repo/a.go',
    edits: [{ path: '/repo/a.go', tool: 'Edit', old: 'package a\n', new: 'package a\n\nconst x = 1\n' }],
  },
  { cursor: '', kind: 'tool_result', at: at(5), tool_use_id: 'toolu_edit', text: 'The file /repo/a.go has been updated.' },
  { cursor: '', kind: 'tool_call', at: at(6), tool_use_id: 'toolu_agent', name: 'Agent', summary: 'Explore the code' },
  { cursor: '', kind: 'tool_result', at: at(7), tool_use_id: 'toolu_agent', text: 'Async agent launched successfully.', subagent: { agent_id: 'a1b2c3d4', path: SUBAGENT } },
  { cursor: '', kind: 'person', at: at(8), text: 'Also look at the README.', queued: true },
  { cursor: '', kind: 'notice', at: at(9), text: 'The conversation was compacted.' },
]

const SUBAGENT_SEED: SessionEvent[] = [
  { cursor: '', kind: 'person', at: at(7), text: 'Look around.' },
  { cursor: '', kind: 'tool_call', at: at(7), tool_use_id: 'toolu_write', name: 'Write', summary: '/repo/new.go', edits: [{ path: '/repo/new.go', tool: 'Write', old: '', new: 'package newpkg\n' }] },
]

const TOUCHES: SessionTouch[] = [
  { path: '/repo/a.go', tool: 'Read', count: 1, first_at: at(2), last_at: at(2) },
  { path: '/repo/a.go', tool: 'Edit', count: 1, first_at: at(4), last_at: at(4) },
  { path: '/repo/b.txt', tool: 'Bash', count: 1, first_at: at(2), last_at: at(2) },
  { path: '/repo/new.go', tool: 'Write', count: 1, first_at: at(7), last_at: at(7) },
]

const REFS: SessionRef[] = [
  { repo: 'eh-homelab/ScadBuddy', number: 9414, count: 2, first_at: at(0), last_at: at(9) },
  { repo: 'eh-homelab/clusters', number: 4616, count: 1, first_at: at(2), last_at: at(2) },
]

const HOSTS: SessionHost[] = [
  {
    machine_id: LAPTOP.id,
    hostname: LAPTOP.hostname,
    cwd: '/home/elan/repos/eh-homelab/ScadBuddy',
    worktree_root: '/home/elan/repos/eh-homelab/ScadBuddy',
    git_remote: 'https://github.com/eh-homelab/ScadBuddy',
    git_branch: 'feat/9414-fleet-session-page',
    git_head: '8ce854ae8d2a3f1b0c9e7d6a5b4c3d2e1f0a9b8c',
    config_dir: '/home/elan/.claude',
    tmux_pane: '%5',
    credential_id: 'cred-home',
    credential: { id: 'cred-home', name: 'Home Max', kind: 'claude_login', last4: '7d1e' },
    live: true,
    archived_at: null,
    first_seen: at(0),
    last_seen: at(9),
    rotations: [
      {
        id: 'rot-2',
        rotated_at: at(5),
        reason: 'rate_limit',
        from_credential: { id: 'cred-work', name: 'Work Team', kind: 'claude_login', last4: '42ab' },
        to_credential: { id: 'cred-home', name: 'Home Max', kind: 'claude_login', last4: '7d1e' },
        verified_at: at(8),
        check: { session_id: FLEET_SESSION_ID, result: 'passed', at: at(6) },
        remote_control: { session_id: FLEET_SESSION_ID, result: 'sent', at: at(7) },
      },
      {
        id: 'rot-1',
        rotated_at: new Date(Date.UTC(2026, 10, 28, 9, 0, 0)).toISOString(),
        reason: 'permanent',
        from_credential: null,
        to_credential: { id: 'cred-work', name: 'Work Team', kind: 'claude_login', last4: '42ab' },
        verified_at: null,
        check: null,
        remote_control: null,
      },
    ],
    rotations_more: false,
  },
]

const EDITS: Record<string, EditAt[]> = {
  '/repo/a.go': [{ path: '/repo/a.go', tool: 'Edit', old: 'package a\n', new: 'package a\n\nconst x = 1\n', at: at(4), source: 'transcript.jsonl', cursor: '0:7', tool_use_id: 'toolu_edit' }],
  '/repo/new.go': [{ path: '/repo/new.go', tool: 'Write', old: '', new: 'package newpkg\n', at: at(7), source: SUBAGENT, cursor: '0:2', tool_use_id: 'toolu_write' }],
}

const file = (path: string, media_type: string, bytes: number): SessionFile => ({
  path,
  kind: path.endsWith('.jsonl') ? 'transcript' : 'file',
  media_type,
  machine_id: LAPTOP.id,
  generation: 0,
  uploaded_bytes: bytes,
  file_sha256: null,
  updated_at: at(9),
})

const CONTENT: Record<string, string> = {
  'scratchpad/plan.md': '# Plan\n\n1. Read the issue.\n2. Build it.\n',
  'tasks/b1.output': 'ok  github.com/eh-homelab/ScadBuddy/tools/go/core\n',
}

const FILES: SessionFile[] = [
  file('transcript.jsonl', 'application/x-ndjson', 4096),
  file(SUBAGENT, 'application/x-ndjson', 512),
  file('scratchpad/plan.md', 'text/markdown', CONTENT['scratchpad/plan.md']!.length),
  file('tasks/b1.output', 'application/octet-stream', CONTENT['tasks/b1.output']!.length),
  file('uploads/0deb3e38-image.png', 'image/png', 68),
]

let transcripts: Record<string, SessionEvent[]> = {}
let pending = 0
let touches: SessionTouch[] = []
let edits: Record<string, EditAt[]> = {}
let content: Record<string, string> = {}
let files: SessionFile[] = []
let inTmux = true
let hostFacts: Pick<SessionHost, 'kind' | 'entrypoint' | 'status'> = {}

export function reset() {
  transcripts = { 'transcript.jsonl': [...SEED], [SUBAGENT]: [...SUBAGENT_SEED] }
  pending = 0
  touches = [...TOUCHES]
  edits = { ...EDITS }
  content = { ...CONTENT }
  files = [...FILES]
  inTmux = true
  hostFacts = {}
}
reset()

/** What Claude Code says of the session on its machine: its kind, entrypoint and status. */
export function hostSays(facts: Pick<SessionHost, 'kind' | 'entrypoint' | 'status'>) {
  hostFacts = facts
}

/** The touches read answers the session's host with no tmux pane. */
export function notInTmux() {
  inTmux = false
}

const tellPage = (path: string) => emitRealtime('fleet.session_files', [fleetSessionTopic(FLEET_SESSION_ID)], { session_id: FLEET_SESSION_ID, path })

/** Adds an edit of a touched file, counts it in the touches and tells the page, as a chunk's commit does. */
export function addFleetSessionEdit(edit: EditAt) {
  edits[edit.path] = [...(edits[edit.path] ?? []), edit]
  touches = touches.map((touch) => (touch.path === edit.path && touch.tool === edit.tool ? { ...touch, count: touch.count + 1, last_at: edit.at ?? touch.last_at } : touch))
  tellPage(edit.source)
}

/** Writes more of a side file, as the session does to a `tasks/*.output`, and tells the page. */
export function growFleetSessionFile(path: string, more: string) {
  content[path] = (content[path] ?? '') + more
  files = files.map((file) => (file.path === path ? { ...file, uploaded_bytes: content[path]!.length } : file))
  tellPage(path)
}

/** Adds a side file, as an upload does, and tells the page. */
export function addFleetSessionFile(path: string) {
  files = [...files, { ...files.find((file) => file.kind === 'file')!, path }]
  tellPage(path)
}

/** Adds events at the end of the session's transcript and tells the page, as a chunk's commit does. */
export function appendFleetSessionEvents(events: Omit<SessionEvent, 'cursor'>[]) {
  transcripts['transcript.jsonl']!.push(...events.map((event) => ({ ...event, cursor: '' })))
  emitRealtime('fleet.session_files', [fleetSessionTopic(FLEET_SESSION_ID)], { session_id: FLEET_SESSION_ID, path: 'transcript.jsonl' })
}

/** The touches read answers this many chunks still to count. */
export function setPendingChunks(n: number) {
  pending = n
}

const notFound = () => HttpResponse.json({ status: 404, detail: 'no session you may read has that id', reason: 'unknown-session' }, { status: 404, headers: { 'Content-Type': 'application/problem+json' } })

const base = '/api/v1/fleet/sessions/:sessionId'

export const handlers = [
  http.get(`${base}/events`, ({ params, request }) => {
    if (params.sessionId !== FLEET_SESSION_ID) return notFound()
    const url = new URL(request.url)
    const path = url.searchParams.get('path') ?? 'transcript.jsonl'
    const all = transcripts[path]
    if (!all) return HttpResponse.json({ status: 404, detail: 'no file you may read is there', reason: 'unknown-file' }, { status: 404 })
    const limit = Number(url.searchParams.get('limit') ?? 100)
    const before = url.searchParams.get('before')
    if (before) {
      const to = before === 'end' ? all.length : Number(before.split(':')[1])
      const from = Math.max(0, to - limit)
      const page = all.slice(from, to).map((event, i) => ({ ...event, text: shownTo(url, event.text), cursor: `0:${from + i + 1}` }))
      return HttpResponse.json({ session_id: FLEET_SESSION_ID, path, generation: 0, events: page, prev: `0:${from}`, earlier: from > 0, next: `0:${to}`, more: to < all.length, restarted: false, uploaded_bytes: all.length })
    }
    const from = Number((url.searchParams.get('after') ?? '0:0').split(':')[1])
    const page = all.slice(from, from + limit).map((event, i) => ({ ...event, text: shownTo(url, event.text), cursor: `0:${from + i + 1}` }))
    const next = from + page.length
    return HttpResponse.json({ session_id: FLEET_SESSION_ID, path, generation: 0, events: page, next: `0:${next}`, more: next < all.length, restarted: false, uploaded_bytes: all.length })
  }),
  http.get(`${base}/touches`, ({ params }) => {
    if (params.sessionId !== FLEET_SESSION_ID) return notFound()
    const left = pending
    pending = Math.max(0, pending - 1)
    return HttpResponse.json({ session_id: FLEET_SESSION_ID, touches: left > 0 ? touches.slice(0, 1) : touches, more: false, refs: REFS, hosts: HOSTS.map((host) => ({ ...host, ...hostFacts, tmux_pane: inTmux ? host.tmux_pane : null, live: !hasEnded(FLEET_SESSION_ID, host.machine_id), archived_at: archivedAt(FLEET_SESSION_ID, host.machine_id), archive_asked_at: archiveAskedAt(FLEET_SESSION_ID, host.machine_id), push: pushOf(FLEET_SESSION_ID, host.machine_id), uploads: uploadsOf(FLEET_SESSION_ID, host.machine_id) })), pending_chunks: left, claude_session: 'session_01A1b2C3d4', cost_usd: 3.4267 })
  }),
  http.get(`${base}/touches/edits`, ({ params, request }) => {
    if (params.sessionId !== FLEET_SESSION_ID) return notFound()
    const url = new URL(request.url)
    const file = url.searchParams.get('file') ?? ''
    return HttpResponse.json({ session_id: FLEET_SESSION_ID, file, edits: (edits[file] ?? []).map((edit) => ({ ...edit, new: shownTo(url, edit.new) })), complete: true })
  }),
  http.get(`${base}/files/content`, ({ params, request }) => {
    if (params.sessionId !== FLEET_SESSION_ID) return notFound()
    const path = new URL(request.url).searchParams.get('path') ?? ''
    const text = content[path]
    if (text === undefined) return HttpResponse.json({ status: 404, detail: 'no file you may read is there', reason: 'unknown-file' }, { status: 404 })
    return new HttpResponse(text, { headers: { 'Content-Type': 'text/plain', 'Content-Disposition': 'attachment' } })
  }),
  http.get('/api/v1/fleet/sessions', ({ request }) => {
    const session = new URL(request.url).searchParams.get('session_id')
    if (session !== FLEET_SESSION_ID) return HttpResponse.json({ sessions: [], more: false })
    return HttpResponse.json({ sessions: [{ session_id: FLEET_SESSION_ID, files }], more: false })
  }),
]
