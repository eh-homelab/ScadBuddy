import type { FleetHost, FleetSession } from '../../api/fleet'
import type { EndedSession } from '../../api/fleetArchive'
import type { FleetTmux } from '../../api/fleetTmux'
import { githubRepo } from './session/sessionView'
import { isLive, sessionLabel } from './fleetView'
import type { EndedScope } from './useEndedSessions'

/** The Fleet page's session list: what a row says and in which order, apart from the page so it tests alone. */

/**
 * What a session is doing, from the `status` Claude Code writes for it: `waiting` (a permission or a
 * question is open), `busy` (a turn runs), `shell` (no turn runs, a background command still does) and
 * `idle` (its prompt is free). `live` is a session that reports none of these, and `stale` one no
 * machine has seen for a while, whatever its last status was.
 */
export type SessionState = 'waiting' | 'busy' | 'shell' | 'idle' | 'live' | 'stale'

/** The states in the list's order: what waits on the person first. */
export const SESSION_STATES: readonly SessionState[] = ['waiting', 'busy', 'shell', 'live', 'idle', 'stale']

export const STATE_LABEL: Record<SessionState, string> = {
  waiting: 'Needs you',
  busy: 'Working',
  shell: 'Background command',
  live: 'Live',
  idle: 'Idle',
  stale: 'Not seen lately',
}

/** What the list can be narrowed to (`?state=`): the running sessions, one of their states, or the ended ones, archived or not (#11662). */
export type ListFilter = 'running' | SessionState | 'ended' | 'archived'

export const FILTER_LABEL: Record<ListFilter, string> = { running: 'Running', ...STATE_LABEL, ended: 'Ended', archived: 'Archived' }

export const LIST_FILTERS = Object.keys(FILTER_LABEL) as ListFilter[]

/** The running state a filter picks, or null when it picks none. */
export const pickedState = (filter: ListFilter | null): SessionState | null => SESSION_STATES.find((state) => state === filter) ?? null

const REPORTED: ReadonlySet<string> = new Set(['waiting', 'busy', 'shell', 'idle'])

/** The session's state: the first in the list's order that one of its live hosts reports. */
export function sessionState(session: FleetSession): SessionState {
  if (!isLive(session)) return 'stale'
  const states = session.hosts.filter((host) => !host.stale).map((host) => (host.status && REPORTED.has(host.status) ? (host.status as SessionState) : 'live'))
  return SESSION_STATES.find((state) => states.includes(state)) ?? 'live'
}

/** The name the session has on one of its machines, or null. */
export const sessionName = (session: FleetSession): string | null => session.hosts.find((host) => host.name)?.name ?? null

/** What a row is called: its name, or its handle when it has none. */
export const sessionTitle = (session: FleetSession): string => sessionName(session) ?? sessionLabel(session)

/** Where the work is, short: the GitHub repository's name, or the last part of the directory. */
export function placeOf(host: { git_remote?: string | null; worktree_root?: string | null; cwd: string | null }): string | null {
  const repo = githubRepo(host.git_remote ?? null)
  if (repo) return repo.slice(repo.indexOf('/') + 1)
  return (host.worktree_root ?? host.cwd)?.split('/').filter(Boolean).at(-1) ?? null
}

const time = (iso: string) => new Date(iso).getTime()

/** Whether the host's login has met a limit that is not reset yet. */
export const isLimited = (host: Pick<FleetSession['hosts'][number], 'last_reset_at'>, now = Date.now()) => host.last_reset_at !== null && time(host.last_reset_at) > now

/**
 * By state, then by title, so a row keeps its place while its session only reports again. The ones not
 * seen lately go by when they were last seen.
 */
export function listOrder(sessions: readonly FleetSession[]): FleetSession[] {
  const keyed = sessions.map((session) => ({ session, state: sessionState(session), title: sessionTitle(session) }))
  keyed.sort(
    (a, b) =>
      SESSION_STATES.indexOf(a.state) - SESSION_STATES.indexOf(b.state) ||
      (a.state === 'stale' ? time(b.session.last_seen) - time(a.session.last_seen) : 0) ||
      a.title.localeCompare(b.title, undefined, { numeric: true, sensitivity: 'base' }) ||
      a.session.session_id.localeCompare(b.session.session_id),
  )
  return keyed.map((row) => row.session)
}

const holds = (facts: readonly (string | null | undefined)[], words: readonly string[]) => {
  const all = facts.filter(Boolean).join('\n').toLowerCase()
  return words.every((word) => all.includes(word))
}
const wordsOf = (text: string) => text.toLowerCase().split(/\s+/).filter(Boolean)

/** The sessions whose name, id, summary, repository, directory, branch or machine holds every word of `text`. */
export function matching(sessions: readonly FleetSession[], text: string): FleetSession[] {
  const words = wordsOf(text)
  return sessions.filter((session) =>
    holds([session.session_id, session.handle, session.summary, ...session.hosts.flatMap((host) => [host.name, host.git_remote, host.cwd, host.git_branch, host.machine.hostname])], words),
  )
}

/**
 * Of the ended sessions already read, the ones of the scope and the machine picked that hold every word of `text`: what the page
 * shows until core answers. Core searches the repository too.
 */
export function matchingEnded(sessions: readonly EndedSession[], text: string, scope: EndedScope, machineId: string | null): EndedSession[] {
  const words = wordsOf(text)
  return sessions.filter(
    (session) =>
      (scope === 'both' || (session.archived_at !== null) === (scope === 'archived')) &&
      (machineId === null || session.machine_id === machineId) &&
      holds([session.session_id, session.name, session.summary, session.cwd, session.git_branch, session.hostname], words),
  )
}

/** The states the sessions are in, in the list's order, each with how many. The picked one stays, with 0, when no session is in it. */
export function stateCounts(sessions: readonly FleetSession[], picked: SessionState | null = null): { state: SessionState; count: number }[] {
  const counts = new Map<SessionState, number>(picked ? [[picked, 0]] : [])
  for (const session of sessions) {
    const state = sessionState(session)
    counts.set(state, (counts.get(state) ?? 0) + 1)
  }
  return SESSION_STATES.flatMap((state) => (counts.has(state) ? [{ state, count: counts.get(state)! }] : []))
}

export type TerminalAccess = { open: true } | { open: false; short: string; why: string }

/**
 * Whether the person can open the session's terminal, or why not, by the session page's rules
 * (`SessionTerminal`). Undefined while core's tmux state is not read, and while typing into sessions is
 * off for the whole fleet, which the list says once instead of on each row.
 */
export function terminalAccess(session: FleetSession, tmux: FleetTmux | undefined): TerminalAccess | undefined {
  if (!tmux?.send) return undefined
  const machines = new Set(session.hosts.map((host) => host.machine.id))
  const panes = tmux.panes.filter((pane) => pane.session_id === session.session_id && machines.has(pane.machine_id))
  if (panes.length === 0 && session.hosts.every(isPiped))
    return { open: false, short: 'No terminal', why: PIPED_WHY }
  if (panes.length === 0) return { open: false, short: 'Not in tmux', why: 'It has no terminal to show: it does not run in a tmux pane.' }
  if (!panes.some((pane) => tmux.commandable.includes(pane.machine_id)))
    return { open: false, short: 'Not your machine', why: 'Only the person whose token registered the machine may open its terminals.' }
  return { open: true }
}

/** The machines where "Type" reaches the session: it is in a tmux pane there, the person may command the machine, and typing is on. */
export function typeHosts(session: FleetSession, tmux: FleetTmux | undefined): FleetHost[] {
  if (!tmux?.send) return []
  return session.hosts.filter(
    (host) => tmux.commandable.includes(host.machine.id) && tmux.panes.some((pane) => pane.session_id === session.session_id && pane.machine_id === host.machine.id),
  )
}

/** Whether the person may ask the machine to open a session in tmux: an adopt's or a restart's settings are on, and they may command it. */
export const mayReopen = (tmux: FleetTmux | undefined, machineId: string) => !!tmux?.send && tmux.spawn && tmux.commandable.includes(machineId)

/** Why a piped session has no terminal, on the list and on the session's page. */
export const PIPED_WHY =
  'A program such as Remote Control runs it, so it has no terminal of its own.'

/** Whether a program runs the session through pipes (`sdk-cli`, `sdk-py`): its entrypoint is not Claude Code's own command line. */
export const isPiped = (host: { entrypoint?: string | null }) => !!host.entrypoint && host.entrypoint !== 'cli'

/** The machines where "Open a copy" is the way in (#11599): a program runs the session there, and the person may command the machine. */
export const copyHosts = (session: FleetSession, tmux: FleetTmux | undefined): FleetHost[] =>
  session.hosts.filter((host) => !host.stale && isPiped(host) && mayReopen(tmux, host.machine.id))

/**
 * The machines where "Open terminal" can bring the session into tmux (core's `adoptable`): it is live there in
 * no pane and not piped, the person may command the machine, and both settings an adopt needs are on.
 */
export function adoptHosts(session: FleetSession, tmux: FleetTmux | undefined): FleetHost[] {
  return session.hosts.filter(
    (host) =>
      !host.stale &&
      !isPiped(host) &&
      mayReopen(tmux, host.machine.id) &&
      !tmux?.panes.some((pane) => pane.session_id === session.session_id && pane.machine_id === host.machine.id),
  )
}
