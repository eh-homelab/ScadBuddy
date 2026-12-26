import { HttpResponse, http } from 'msw'
import type { ChoiceResult, MachineLogin, PoolLogin } from '../../api/fleetMachineLogins'
import { BUILDER, LAPTOP } from './fleet'

/**
 * #11537, #11538 — core's machine logins (`tools/go/core/internal/secrets/fleet_machine_login.go`).
 * The laptop uses `Work`, the builder `Spare`; `Weekend` is free, `Team` is at its limit, `Old` is
 * disabled and `CI` was captured on the builder. The mock's fleetd never runs a choice: a test calls
 * `ranLoginChoice` for that. `limitLogin(id)` puts a login at its usage limit, and `planLogin(id, plan)`
 * gives one an account type. `refuseMachineLogins()`
 * says that the machines are another person's, and answers a change 403 `login-not-allowed`.
 * `setMachineLoginsAbsent()` answers as a core that does not serve them.
 */

const inTwoHours = () => new Date(Date.now() + 2 * 3_600_000).toISOString()

const login = (id: string, name: string, last4: string, over: Partial<PoolLogin> = {}): PoolLogin => ({
  id,
  name,
  kind: 'claude_login',
  last4,
  email: null,
  subscription_type: null,
  state: 'ready',
  recovers_at: null,
  only_machine_id: null,
  ...over,
})

const machine = (from: { id: string; hostname: string }, holds: MachineLogin['holds']): MachineLogin => ({
  machine_id: from.id,
  hostname: from.hostname,
  allowed: true,
  locked: false,
  lock_to: [],
  locked_at: null,
  choice: null,
  holds,
})

let logins: PoolLogin[] = []
let machines: MachineLogin[] = []
let refuse = false
let absent = false
let changes: { machineId: string; body: unknown }[] = []

export function reset() {
  logins = [
    login('c1', 'Work', '9f2c', { email: 'ada@example.com', subscription_type: 'max' }),
    login('c2', 'Spare', '07ab', { email: 'ada@example.com', subscription_type: 'team' }),
    login('c3', 'Weekend', '51de'),
    login('c4', 'Team', 'b0b0', { state: 'cooling_down', recovers_at: inTwoHours() }),
    login('c5', 'Old', 'dead', { state: 'disabled' }),
    login('c6', 'CI', 'c1c1', { only_machine_id: BUILDER.id }),
  ]
  machines = [
    machine(LAPTOP, [{ config_dir: '/home/elan/.claude', credential_id: 'c1', shared: false }]),
    machine(BUILDER, [{ config_dir: '/home/ci/.claude-b', credential_id: 'c2', shared: false }]),
  ]
  refuse = false
  absent = false
  changes = []
}
reset()

export const machineLoginChanges = () => changes

export function setMachineLoginsAbsent() {
  absent = true
}

export function refuseMachineLogins() {
  refuse = true
  machines = machines.map((known) => ({ ...known, allowed: false }))
}

/** Every login was captured on the builder, so the laptop can use none. */
export function captureLoginsOnBuilder() {
  logins = logins.map((known) => ({ ...known, only_machine_id: BUILDER.id }))
  machines = machines.map((known) => (known.machine_id === LAPTOP.id ? { ...known, holds: [] } : known))
}

export function limitLogin(id: string) {
  logins = logins.map((known) => (known.id === id ? { ...known, state: 'cooling_down', recovers_at: inTwoHours() } : known))
}

/** ScadBuddy read the account type of the login, and no email with it. */
export function planLogin(id: string, plan: string) {
  logins = logins.map((known) => (known.id === id ? { ...known, email: null, subscription_type: plan } : known))
}

/** fleetd ran the machine's waiting choice, with this result in each config dir. */
export function ranLoginChoice(machineId: string, result: ChoiceResult = 'moved') {
  machines = machines.map((known) => {
    if (known.machine_id !== machineId || !known.choice?.pending) return known
    const { choice } = known
    const done = result === 'moved' || result === 'already'
    return {
      ...known,
      holds: done ? known.holds.map((hold) => ({ ...hold, credential_id: choice.credential_id })) : known.holds,
      choice: {
        ...choice,
        done_seq: choice.seq,
        pending: false,
        ran_at: new Date().toISOString(),
        results: known.holds.map((hold) => ({ config_dir: hold.config_dir, result })),
      },
    }
  })
}

const problem = (status: number, detail: string, reason: string) =>
  HttpResponse.json({ status, detail, reason }, { status, headers: { 'Content-Type': 'application/problem+json' } })

export const handlers = [
  http.get('/api/v1/fleet/machine-logins', () => (absent ? HttpResponse.json({ detail: 'Not Found' }, { status: 404 }) : HttpResponse.json({ machines, logins }))),

  http.put('/api/v1/fleet/machines/:machineId/login', async ({ params, request }) => {
    const id = String(params.machineId)
    const body = (await request.json()) as { credential_id?: string; locked?: boolean; lock_to?: string[] }
    changes.push({ machineId: id, body })
    const known = machines.find((each) => each.machine_id === id)
    if (!known) return problem(404, 'no fleet machine has that id', 'unknown-machine')
    if (refuse) return problem(403, 'your token did not register that machine', 'login-not-allowed')
    const chosen = logins.find((each) => each.id === body.credential_id)
    if (body.credential_id !== undefined) {
      if (!chosen) return problem(404, 'no fleet Claude login has that id', 'unknown-credential')
      if (chosen.state === 'disabled') return problem(409, 'that login is disabled', 'login-disabled')
    }
    const locked = body.locked ?? known.locked
    const lockTo = locked ? (body.lock_to ?? known.lock_to) : []
    const onto = chosen?.id ?? (known.choice?.pending ? known.choice.credential_id : undefined)
    if (onto && lockTo.length > 0 && !lockTo.includes(onto)) return problem(409, 'the login chosen for that machine is not one of the logins it is locked to', 'login-outside-lock')
    const next: MachineLogin = {
      ...known,
      ...(locked !== known.locked || body.lock_to ? { locked, lock_to: lockTo, locked_at: new Date().toISOString() } : {}),
      ...(chosen
        ? {
            choice: {
              seq: (known.choice?.seq ?? 0) + 1,
              done_seq: known.choice?.done_seq ?? 0,
              pending: true,
              credential_id: chosen.id,
              chosen_at: new Date().toISOString(),
              ran_at: known.choice?.ran_at ?? null,
              results: known.choice?.results ?? [],
            },
          }
        : {}),
    }
    machines = machines.map((each) => (each.machine_id === id ? next : each))
    return HttpResponse.json(next)
  }),
]
