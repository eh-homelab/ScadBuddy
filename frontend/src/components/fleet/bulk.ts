import { FleetContinueTimeoutError, FleetContinueTooSoonError, FleetUnknownTargetError, continueFleet, type FleetSession } from '../../api/fleet'
import { refreshSession, setSessionArchived, type ArchiveMark, type ArchivePush, type EndedSession } from '../../api/fleetArchive'
import { sendFleetText, type FleetTmux, type TmuxCommand } from '../../api/fleetTmux'
import { ApiError } from '../../api/client'
import { isLive } from './fleetView'
import { sessionState, sessionTitle, terminalAccess } from './sessionList'

/**
 * #11536 — the Fleet page's bulk actions, apart from the page so they test alone: which of the ticked
 * sessions each action reaches, by the rules of its button on a row, and why it skips the others.
 */

export type BulkAction = 'refresh' | 'continue' | 'type' | 'archive'

/** A ticked row. `key` is unique over both lists: a session that ended on two machines is two rows. */
export type BulkRow = { key: string; name: string } & ({ running: FleetSession; ended?: undefined } | { ended: EndedSession; running?: undefined })

export const runningRow = (session: FleetSession): BulkRow => ({ key: session.session_id, name: sessionTitle(session), running: session })

export const endedKey = (session: EndedSession) => `${session.session_id} ${session.machine_id}`
/** The keys of ended rows among `keys`; a running row's key is its session's id alone. */
export const endedKeys = (keys: Iterable<string>) => [...keys].filter((key) => key.includes(' '))
/** The ticked ended rows that the picked machine's filter hides: those of any other machine. */
export const endedElsewhere = (keys: Iterable<string>, machineId: string | null) => (machineId ? endedKeys(keys).filter((key) => key.split(' ')[1] !== machineId) : [])
export const endedRow = (session: EndedSession): BulkRow => ({ key: endedKey(session), name: session.name ?? session.session_id.slice(0, 8), ended: session })

/** One request of an action. A session on two machines is refreshed and typed into on each. */
export interface BulkTarget {
  key: string
  /** The session's name, with its machine where the row has more than one. */
  name: string
  sessionId: string
  /** Empty for a continue, which the fleet sends to the session wherever it is live. */
  machineId: string
}

/** Sessions an action did not reach, all for one reason. */
export interface BulkMiss {
  key: string
  name: string
  why: string
}

export interface BulkPlan {
  targets: BulkTarget[]
  skipped: BulkMiss[]
  /** How many sessions `targets` reaches. */
  sessions: number
  /** The names of the reached sessions that wait for an answer: a typed text is that answer. */
  waiting: string[]
}

/** What an action does with one row: the machines it goes to, or why it does not. */
function reach(action: BulkAction, row: BulkRow, tmux: FleetTmux | undefined): { machineId: string; hostname: string }[] | string {
  if (row.ended) {
    const here = [{ machineId: row.ended.machine_id, hostname: row.ended.hostname }]
    if (action === 'refresh') return here
    if (action === 'archive') return row.ended.archived_at === null ? here : 'Already archived'
    return 'Ended'
  }
  const session = row.running
  const hosts = session.hosts.map((host) => ({ machineId: host.machine.id, hostname: host.machine.hostname }))
  switch (action) {
    case 'refresh':
      return hosts
    case 'archive':
      return 'Not ended'
    case 'continue':
      return isLive(session) ? [{ machineId: '', hostname: '' }] : 'Not seen lately'
    case 'type': {
      const terminal = terminalAccess(session, tmux)
      if (!terminal) return tmux ? 'Typing is off in Settings' : 'Terminals not read'
      if (!terminal.open) return terminal.short
      return hosts.filter(({ machineId }) => tmux!.commandable.includes(machineId) && tmux!.panes.some((pane) => pane.session_id === session.session_id && pane.machine_id === machineId))
    }
  }
}

export function planBulk(action: BulkAction, rows: readonly BulkRow[], tmux: FleetTmux | undefined): BulkPlan {
  const plan: BulkPlan = { targets: [], skipped: [], sessions: 0, waiting: [] }
  for (const row of rows) {
    const to = reach(action, row, tmux)
    if (typeof to === 'string') {
      plan.skipped.push({ key: row.key, name: row.name, why: to })
      continue
    }
    plan.sessions += 1
    if (row.running && sessionState(row.running) === 'waiting') plan.waiting.push(row.name)
    const sessionId = (row.running ?? row.ended).session_id
    for (const { machineId, hostname } of to) plan.targets.push({ key: row.key, name: to.length > 1 ? `${row.name} on ${hostname}` : row.name, sessionId, machineId })
  }
  return plan
}

/** The misses by reason, in the order the reasons first came. */
export function byReason(misses: readonly BulkMiss[]): { why: string; names: string[] }[] {
  const groups = new Map<string, string[]>()
  for (const { why, name } of misses) groups.set(why, [...(groups.get(why) ?? []), name])
  return [...groups].map(([why, names]) => ({ why, names }))
}

/** How many requests of one action are under way at once. */
export const BULK_AT_ONCE = 4

function whyOf(cause: unknown): string {
  // The time it can be sent again differs per session, so it is left out: one reason, one line.
  if (cause instanceof FleetContinueTooSoonError) return 'Told less than a minute ago'
  if (cause instanceof FleetContinueTimeoutError) return 'No answer in time, so the message may still go out'
  if (cause instanceof FleetUnknownTargetError) return 'The fleet no longer knows it'
  return cause instanceof Error ? cause.message : String(cause)
}

/** Runs `send` on every target, `BULK_AT_ONCE` at a time. One that fails stops no other; the answer holds those. */
export async function runBulk(targets: readonly BulkTarget[], send: (target: BulkTarget) => Promise<void>, onDone: (done: number) => void): Promise<BulkMiss[]> {
  const failed: BulkMiss[] = []
  let next = 0
  let done = 0
  const work = async () => {
    while (next < targets.length) {
      const target = targets[next++]!
      try {
        await send(target)
      } catch (cause) {
        failed.push({ key: target.key, name: target.name, why: whyOf(cause) })
      }
      onDone(++done)
    }
  }
  await Promise.all(Array.from({ length: Math.min(BULK_AT_ONCE, targets.length) }, work))
  return failed
}

/** What the page shows of the requests that core took. */
export interface BulkAnswers {
  onCommand: (command: TmuxCommand) => void
  /** Each push as it is asked for, so a row says where its files are while the others still go out. */
  onPush: (target: BulkTarget, push: ArchivePush | null) => void
  onMark: (mark: ArchiveMark) => void
}

/** How often, and how many times, a text is tried again while the machine's queue of commands is full. */
export const QUEUE_WAIT_MS = 3_000
export const QUEUE_TRIES = 20

const queueIsFull = (cause: unknown) => cause instanceof ApiError && (cause.problem as { reason?: string }).reason === 'too-many-commands'

/**
 * The request of `action` for one target. Core holds a bounded number of commands for a machine
 * (`tmux.go` `commandsWaitingMax`) until its fleetd takes them, so a text for a full machine waits
 * and is tried again; once a machine stays full, its other texts are tried once each.
 */
export function senderOf(action: BulkAction, text: string | undefined, { onCommand, onPush, onMark }: BulkAnswers): (target: BulkTarget) => Promise<void> {
  const stuck = new Set<string>()
  return async (target) => {
    const { sessionId, machineId } = target
    switch (action) {
      case 'refresh':
        return onPush(target, (await refreshSession(sessionId, machineId)).push)
      case 'archive':
        return onMark(await setSessionArchived(sessionId, machineId, true))
      case 'continue': {
        const { sessions } = await continueFleet({ session_id: sessionId }, { text })
        if (sessions === 0) throw new Error('No longer live')
        return
      }
      case 'type':
        for (let tries = 1; ; tries++) {
          try {
            return onCommand(await sendFleetText(sessionId, machineId, text ?? ''))
          } catch (cause) {
            if (!queueIsFull(cause) || stuck.has(machineId)) throw cause
            if (tries >= QUEUE_TRIES) {
              stuck.add(machineId)
              throw cause
            }
            await new Promise((resolve) => setTimeout(resolve, QUEUE_WAIT_MS))
          }
        }
    }
  }
}
