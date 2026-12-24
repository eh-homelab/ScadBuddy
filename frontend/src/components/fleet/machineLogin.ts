import type { MachineLogin, MachineLogins, PoolLogin } from '../../api/fleetMachineLogins'
import { formatLocalTime } from '../../lib/format'

/** The rules of a machine's login on the Fleet page (#11537, #11538, #11548), apart from the page so they test alone. */

/** "Work …1a2b". */
export const loginText = (login: PoolLogin | undefined) =>
  login ? [login.name ?? 'Unnamed login', login.last4 && `…${login.last4}`].filter(Boolean).join(' ') : 'A removed login'

/** The logins the machine's config dirs use now, each once. */
export function loginsInUse(machine: MachineLogin, logins: readonly PoolLogin[]): (PoolLogin | undefined)[] {
  return [...new Set(machine.holds.map((hold) => hold.credential_id))].map((id) => logins.find((login) => login.id === id))
}

/** The hostnames of the other machines that use the login now. */
export const otherUsers = (id: string, machine: MachineLogin, all: readonly MachineLogin[]) =>
  all.filter((other) => other.machine_id !== machine.machine_id && other.holds.some((hold) => hold.credential_id === id)).map((other) => other.hostname)

const until = (iso: string | null) => (iso ? ` until ${formatLocalTime(Date.parse(iso))}` : '')

/** Why the machine cannot be moved to the login now, or null when it can. */
export function whyNot(login: PoolLogin, machine: MachineLogin, all: readonly MachineLogin[]): string | null {
  if (login.only_machine_id && login.only_machine_id !== machine.machine_id) {
    const owner = all.find((other) => other.machine_id === login.only_machine_id)?.hostname
    return owner ? `Only ${owner} uses it: it was captured there` : 'It was captured on another machine, and only that one uses it'
  }
  if (login.state === 'disabled') return 'Disabled in Settings'
  if (login.state === 'cooling_down') return `At its usage limit${until(login.recovers_at)}`
  if (login.state !== 'ready') return 'ScadBuddy cannot read it'
  return null
}

/**
 * The set a machine is locked to, from the login it is on or moves to (`on`) and the others that the
 * person ticked. With no other ticked there is no set, and the machine does not rotate.
 */
export const lockSet = (on: readonly string[], ticked: readonly string[]) => {
  const others = ticked.filter((id) => !on.includes(id))
  return others.length === 0 ? [] : [...on, ...others]
}

export const sameSet = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((id) => b.includes(id))

/** The machine's login that is at its usage limit, and what that means here. */
export function limitNote(machine: MachineLogin, logins: readonly PoolLogin[]): string | null {
  const limited = loginsInUse(machine, logins).find((login) => login?.state === 'cooling_down')
  if (!limited) return null
  const what = `At its usage limit${until(limited.recovers_at)}.`
  if (!machine.locked) return what
  if (machine.lock_to.length === 0) return `${what} This machine is locked, so its sessions wait. Unlock it or choose another login to go on now, or press Continue once the limit resets.`
  return machine.lock_to.some((id) => logins.find((login) => login.id === id)?.state === 'ready')
    ? what
    : `${what} None of the logins this machine is locked to is free, so its sessions wait. Unlock it or add another login to go on now, or press Continue once the limit resets.`
}

const PROBLEM: Record<string, string> = {
  'not-in-pool': 'the login on the machine is not in the pool, and moving would lose it. Turn on “Capture each machine’s Claude login” in Settings, press Check logins, then choose again',
  unusable: 'the login stopped being usable before the machine got to it',
  'no-rotate': 'fleetd runs with --no-rotate there',
  failed: 'fleetd could not change the login. Its log says why',
}

/** Why the last choice did not reach some config dir, or null when it did, or waits. */
export function choiceProblem(machine: MachineLogin, logins: readonly PoolLogin[]): string | null {
  const choice = machine.choice
  if (!choice || choice.pending) return null
  const failed = choice.results.filter((each) => each.result !== 'moved' && each.result !== 'already')
  if (failed.length === 0) return null
  const where = choice.results.length > 1 ? ` in ${failed.map((each) => each.config_dir).join(', ')}` : ''
  return `Did not move to ${loginText(logins.find((login) => login.id === choice.credential_id))}${where}: ${PROBLEM[failed[0]!.result] ?? failed[0]!.result}.`
}

/** The page's state with one machine as core answered it. */
export const withMachine = (shown: MachineLogins, machine: MachineLogin): MachineLogins => ({
  ...shown,
  machines: shown.machines.map((known) => (known.machine_id === machine.machine_id ? machine : known)),
})
