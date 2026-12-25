import type { FleetCredential, FleetMachine, FleetRotation, FleetSession } from '../../api/fleet'

/** #7994 — the Fleet page's rules, apart from the page so they test alone. */

/** How lately a machine must have reported to take a start: core's `machineOnlineFor`. */
const REPORTED_LATELY_MS = 10 * 60_000

/** Whether a machine reported within `REPORTED_LATELY_MS` of `now`. An older core gives no time: it counts. */
export const reportedLately = (lastSeen: string | undefined, now: number | undefined) =>
  lastSeen === undefined || now === undefined || now - Date.parse(lastSeen) < REPORTED_LATELY_MS

/** A session is live while one of its hosts is not stale (seen within the server's window). */
export const isLive = (session: FleetSession) => session.hosts.some((host) => !host.stale)

const time = (iso: string) => new Date(iso).getTime()

export interface MachineSummary extends FleetMachine {
  /** Sessions with a host on this machine, and how many of those hosts are live. */
  sessions: number
  live: number
}

/** The machines the sessions run on, the most recently seen first. */
export function machinesOf(sessions: readonly FleetSession[]): MachineSummary[] {
  const byId = new Map<string, MachineSummary>()
  for (const session of sessions) {
    for (const host of session.hosts) {
      const known = byId.get(host.machine.id)
      const machine = known && time(known.last_seen) >= time(host.machine.last_seen) ? known : { ...host.machine, sessions: known?.sessions ?? 0, live: known?.live ?? 0 }
      machine.sessions += 1
      if (!host.stale) machine.live += 1
      byId.set(machine.id, machine)
    }
  }
  return [...byId.values()].sort((a, b) => time(b.last_seen) - time(a.last_seen) || a.hostname.localeCompare(b.hostname))
}

/** The sessions on one machine, each with only its host there; all of them for no machine. */
export function onMachine(sessions: readonly FleetSession[], machineId: string | null): FleetSession[] {
  if (!machineId) return [...sessions]
  return sessions.flatMap((session) => {
    const hosts = session.hosts.filter((host) => host.machine.id === machineId)
    return hosts.length ? [{ ...session, hosts }] : []
  })
}

/** "Work …1a2b": the name and last 4 only. A credential that no longer exists says so. */
export function credentialText(credential: FleetCredential | null): string {
  if (!credential) return 'None reported'
  if (credential.name === null && !credential.last4) return 'A removed login'
  const name = credential.name ?? 'Unnamed login'
  return credential.last4 ? `${name} …${credential.last4}` : name
}

/** A short build id: a commit's first 7 characters, or the version as it is. */
export const shortVersion = (version: string) => (/^[0-9a-f]{40}$/.test(version) ? version.slice(0, 7) : version)

/** The session's handle, or its id's first 8 characters. */
export const sessionLabel = (session: Pick<FleetSession, 'session_id' | 'handle'>) => session.handle ?? session.session_id.slice(0, 8)

/**
 * A refresh's first page laid over the rotations on screen: the page's rows replace the
 * same ids, new ones join, and older pages already read stay, newest first.
 */
export function mergeRotations(shown: readonly FleetRotation[], firstPage: readonly FleetRotation[]): FleetRotation[] {
  const fresh = new Set(firstPage.map((rotation) => rotation.id))
  return [...firstPage, ...shown.filter((rotation) => !fresh.has(rotation.id))].sort((a, b) => time(b.rotated_at) - time(a.rotated_at))
}

export const CHECK_LABEL: Record<string, string> = {
  pending: 'Waiting',
  passed: 'Passed',
  failed: 'Failed',
  'no-answer': 'No answer',
  unreachable: 'Unreachable',
}
