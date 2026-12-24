import { describe, expect, it } from 'vitest'
import type { MachineLogin, PoolLogin } from '../../api/fleetMachineLogins'
import { choiceProblem, limitNote, lockSet, loginsInUse, loginText, otherUsers, sameSet, whyNot } from './machineLogin'

const login = (id: string, over: Partial<PoolLogin> = {}): PoolLogin => ({
  id,
  name: `Login ${id}`,
  kind: 'claude_login',
  last4: `000${id}`,
  subscription_type: null,
  state: 'ready',
  recovers_at: null,
  only_machine_id: null,
  ...over,
})
const machine = (id: string, uses: string[], over: Partial<MachineLogin> = {}): MachineLogin => ({
  machine_id: id,
  hostname: `host-${id}`,
  allowed: true,
  locked: false,
  lock_to: [],
  locked_at: null,
  choice: null,
  holds: uses.map((credential, i) => ({ config_dir: `/home/a/.claude${i || ''}`, credential_id: credential, shared: false })),
  ...over,
})
const chose = (results: [string, string][]): MachineLogin['choice'] => ({
  seq: 1,
  done_seq: 1,
  pending: false,
  credential_id: '1',
  chosen_at: '2026-12-24T12:00:00Z',
  ran_at: '2026-12-24T12:01:00Z',
  results: results.map(([config_dir, result]) => ({ config_dir, result })),
})

describe('a machine’s login', () => {
  it('names a login by its name and last 4, and one that is gone', () => {
    expect(loginText(login('1'))).toBe('Login 1 …0001')
    expect(loginText(login('1', { name: null, last4: '' }))).toBe('Unnamed login')
    expect(loginText(undefined)).toBe('A removed login')
    expect(loginsInUse(machine('a', ['1', '1', 'gone']), [login('1')])).toEqual([login('1'), undefined])
  })

  it('names the other machines on a login', () => {
    const a = machine('a', ['1'])
    expect(otherUsers('1', a, [a, machine('b', ['2', '1']), machine('c', ['2'])])).toEqual(['host-b'])
  })

  it('says why a login cannot be chosen', () => {
    const a = machine('a', [])
    const all = [a, machine('b', [])]
    expect(whyNot(login('1'), a, all)).toBeNull()
    expect(whyNot(login('1', { only_machine_id: 'a' }), a, all)).toBeNull()
    expect(whyNot(login('1', { only_machine_id: 'b' }), a, all)).toMatch(/^Only host-b uses it/)
    expect(whyNot(login('1', { only_machine_id: 'z' }), a, all)).toMatch(/another machine/)
    expect(whyNot(login('1', { state: 'disabled' }), a, all)).toBe('Disabled in Settings')
    expect(whyNot(login('1', { state: 'cooling_down' }), a, all)).toBe('At its usage limit')
    expect(whyNot(login('1', { state: 'sealed' }), a, all)).toBe('ScadBuddy cannot read it')
  })

  it('says what a limit means for a locked machine', () => {
    const limited = [login('1', { state: 'cooling_down' })]
    expect(limitNote(machine('a', ['1']), [login('1')])).toBeNull()
    expect(limitNote(machine('a', ['1']), limited)).toBe('At its usage limit.')
    expect(limitNote(machine('a', ['1'], { locked: true }), limited)).toMatch(/locked, so its sessions wait/)
    // Locked to a set: it moves on while one of the set is free.
    const set = machine('a', ['1'], { locked: true, lock_to: ['1', '2'] })
    expect(limitNote(set, [...limited, login('2')])).toBe('At its usage limit.')
    expect(limitNote(set, [...limited, login('2', { state: 'disabled' }), login('3')])).toMatch(/None of the logins this machine is locked to is free/)
    expect(limitNote(set, limited)).toMatch(/None of the logins/)
  })

  it('locks to a set only when another login than its own is ticked', () => {
    expect(lockSet(['1'], [])).toEqual([])
    expect(lockSet(['1'], ['1'])).toEqual([])
    expect(lockSet(['1'], ['1', '3'])).toEqual(['1', '3'])
    expect(lockSet(['1', '2'], ['3'])).toEqual(['1', '2', '3'])
    expect([sameSet(['1', '2'], ['2', '1']), sameSet(['1'], ['1', '2']), sameSet(['1'], ['2'])]).toEqual([true, false, false])
  })

  it('says why a choice did not reach a config dir', () => {
    const with1 = (results: [string, string][]) => choiceProblem(machine('a', ['1'], { choice: chose(results) }), [login('1')])
    expect(with1([['/x', 'moved'], ['/y', 'already']])).toBeNull()
    expect(with1([['/x', 'unusable']])).toMatch(/^Did not move to Login 1 …0001: the login stopped being usable/)
    expect(with1([['/x', 'moved'], ['/y', 'no-rotate']])).toMatch(/^Did not move to Login 1 …0001 in \/y: fleetd runs with --no-rotate/)
    expect(choiceProblem(machine('a', []), [])).toBeNull()
  })
})
