import { HttpResponse, http } from 'msw'
import { PUSH_SLOW_MS, pushState, type ArchivePush, type EndedSession } from '../../api/fleetArchive'
import { BUILDER, LAPTOP } from './fleet'
import { uploadsOf } from './fleetUploads'

/**
 * #11414 — core's ended sessions and archive mark (`tools/go/core/internal/fleet/files.go`). It
 * starts with two ended sessions not archived and one archived. `endFleetSession(row)` adds one,
 * and the touches read of `fleetSession.ts` then says that session ended there. `runAgain` makes an
 * ended session run again, so core clears its mark and refuses its archive (409 `session-live`).
 * An archive asks for a push of the session's files (#11410) that stays unanswered until
 * `answerPush(session, files, unsent)`; `latePush(session)` dates it past `PUSH_SLOW_MS`. A refresh
 * asks for the same push, of a running session too.
 * A session that has not ended keeps an ask to archive it (`when_ended`, #11802), and
 * `endFleetSession` of it then archives it.
 * `refuseEndedSessions(status)` answers the read 403 `not_a_person`, or 404 as a core without it.
 */

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString()

export const endedSession = (session_id: string, over: Partial<EndedSession> = {}): EndedSession => ({
  session_id,
  machine_id: LAPTOP.id,
  hostname: LAPTOP.hostname,
  name: null,
  summary: null,
  cwd: '/home/elan/repos/eh-homelab/ScadBuddy',
  git_branch: 'main',
  last_seen: ago(180),
  archived_at: null,
  push: null,
  ...over,
})

/** Every mocked ended session's repository, which core searches and does not answer. */
const GIT_REMOTE = 'https://github.com/eh-homelab/ScadBuddy'

const seed = (): EndedSession[] => [
  endedSession('e1a7c0de-1111-4000-8000-000000000001', {
    name: 'label-print',
    summary: 'Printed the large labels; the last plate still waits.',
    git_branch: 'fix/large-labels',
  }),
  endedSession('b0b5ca1e-2222-4000-8000-000000000002', { machine_id: BUILDER.id, hostname: BUILDER.hostname, last_seen: ago(26 * 60) }),
  endedSession('0ddba115-3333-4000-8000-000000000003', { name: 'dns-cleanup', last_seen: ago(4 * 24 * 60), archived_at: ago(60) }),
]

let ended: EndedSession[] = []
let running = new Set<string>()
let refused: 403 | 404 | undefined
/** The pushes a refresh asked for of sessions that have not ended, by session and machine. */
let refreshed: Record<string, ArchivePush> = {}
/** Since when sessions that have not ended wait to be archived, by session and machine. */
let asked: Record<string, string> = {}

export function reset() {
  ended = seed()
  running = new Set()
  refused = undefined
  refreshed = {}
  asked = {}
}
reset()

const find = (session: string, machine: string) => ended.find((row) => row.session_id === session && row.machine_id === machine)

export function endFleetSession(row: EndedSession) {
  const key = `${row.session_id} ${row.machine_id}`
  ended = [asked[key] ? { ...row, archived_at: new Date().toISOString() } : row, ...ended]
  delete asked[key]
}

export function runAgain(session: string) {
  running.add(session)
  ended = ended.map((row) => (row.session_id === session ? { ...row, archived_at: null, push: null } : row))
}

const changePush = (session: string, change: Partial<ArchivePush>) => {
  ended = ended.map((row) => (row.session_id === session && row.push ? { ...row, push: { ...row.push, ...change } } : row))
  refreshed = Object.fromEntries(Object.entries(refreshed).map(([key, push]) => [key, key.startsWith(`${session} `) ? { ...push, ...change } : push]))
}

export const answerPush = (session: string, files: number, unsent: number) => changePush(session, { files, unsent, answered_at: new Date().toISOString() })
export const latePush = (session: string) => changePush(session, { asked_at: new Date(Date.now() - PUSH_SLOW_MS - 1_000).toISOString() })

export function refuseEndedSessions(status: 403 | 404) {
  refused = status
}

export const hasEnded = (session: string, machine: string) => find(session, machine) !== undefined && !running.has(session)
export const archivedAt = (session: string, machine: string) => find(session, machine)?.archived_at ?? null
export const archiveAskedAt = (session: string, machine: string) => asked[`${session} ${machine}`] ?? null
export const pushOf = (session: string, machine: string) => (hasEnded(session, machine) ? find(session, machine)!.push : refreshed[`${session} ${machine}`]) ?? null

const problem = (status: number, detail: string, reason: string) =>
  HttpResponse.json({ status, detail, reason }, { status, headers: { 'Content-Type': 'application/problem+json' } })

export const handlers = [
  http.get('/api/v1/fleet/ended-sessions', ({ request }) => {
    if (refused === 403) return problem(403, 'only a person signed in themselves may do this', 'not_a_person')
    if (refused === 404) return HttpResponse.json({ detail: 'Not Found' }, { status: 404 })
    const query = new URL(request.url).searchParams
    const words = (query.get('q') ?? '').toLowerCase().split(/\s+/).filter(Boolean)
    const both = words.length > 0 && !query.has('archived')
    const archived = query.get('archived') === 'true'
    const limit = Number(query.get('limit') ?? 50)
    const machine = query.get('machine_id')
    const matches = ended
      .filter((row) => !running.has(row.session_id) && (!machine || row.machine_id === machine))
      .filter((row) => {
        const all = [row.session_id, row.name, row.summary, GIT_REMOTE, row.cwd, row.git_branch, row.hostname].filter(Boolean).join('\n').toLowerCase()
        return words.every((word) => all.includes(word))
      })
    const counts = { open: matches.filter((row) => row.archived_at === null).length, archived: matches.filter((row) => row.archived_at !== null).length }
    const rows = matches
      .filter((row) => both || (row.archived_at !== null) === archived)
      .sort((a, b) => (both ? b.last_seen.localeCompare(a.last_seen) : (b.archived_at ?? b.last_seen).localeCompare(a.archived_at ?? a.last_seen)))
    const unsent = ended.filter((row) => row.archived_at && row.push && ['left', 'silent'].includes(pushState(row.push)) && (!machine || row.machine_id === machine)).length
    return HttpResponse.json({ sessions: rows.slice(0, limit).map((row) => ({ ...row, uploads: uploadsOf(row.session_id, row.machine_id) })), more: rows.length > limit, unsent, counts })
  }),

  http.put('/api/v1/fleet/machines/:machineId/sessions/:sessionId/archived', async ({ params, request }) => {
    const { archived, when_ended } = (await request.json()) as { archived: boolean; when_ended?: boolean }
    const session = String(params.sessionId)
    const machine = String(params.machineId)
    const row = find(session, machine)
    if (!hasEnded(session, machine) && (when_ended || !archived)) {
      const key = `${session} ${machine}`
      if (archived) asked[key] ??= new Date().toISOString()
      else delete asked[key]
      return HttpResponse.json({ session_id: session, machine_id: machine, archived: false, archived_at: null, archive_asked_at: archiveAskedAt(session, machine), push: null })
    }
    if (!row) return problem(404, 'no session you may archive has that id on that machine', 'unknown-session')
    if (archived && running.has(session)) return problem(409, 'the session still runs on that machine: end it first', 'session-live')
    const archived_at = archived ? (row.archived_at ?? new Date().toISOString()) : null
    const push = archived ? { asked_at: new Date().toISOString(), answered_at: null, files: null, unsent: null } : null
    ended = ended.map((other) => (other === row ? { ...row, archived_at, push } : other))
    return HttpResponse.json({ session_id: session, machine_id: machine, archived, archived_at, push })
  }),

  http.post('/api/v1/fleet/machines/:machineId/sessions/:sessionId/refresh', ({ params }) => {
    const session = String(params.sessionId)
    const machine = String(params.machineId)
    if (refused === 403) return problem(403, 'only a person signed in themselves may do this', 'not_a_person')
    const push: ArchivePush = { asked_at: new Date().toISOString(), answered_at: null, files: null, unsent: null }
    if (hasEnded(session, machine)) ended = ended.map((row) => (row === find(session, machine) ? { ...row, push } : row))
    else refreshed = { ...refreshed, [`${session} ${machine}`]: push }
    return HttpResponse.json({ session_id: session, machine_id: machine, push })
  }),
]
