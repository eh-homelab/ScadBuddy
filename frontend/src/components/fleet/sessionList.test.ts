import { describe, expect, it } from 'vitest'
import type { FleetSession } from '../../api/fleet'
import type { FleetTmux } from '../../api/fleetTmux'
import { FLEET_SESSIONS, LAPTOP } from '../../mocks/features/fleet'
import { adoptHosts, isLimited, listOrder, matching, placeOf, sessionState, stateCounts, terminalAccess, typeHosts } from './sessionList'

const one = FLEET_SESSIONS[0]!
const session = (id: string, over: Partial<FleetSession['hosts'][number]> = {}): FleetSession => ({ ...one, session_id: id, handle: id, summary: null, hosts: [{ ...one.hosts[0]!, name: null, ...over }] })
const tmux = (over: Partial<FleetTmux> = {}): FleetTmux => ({ spawn: false, send: true, terminal: false, commandable: [LAPTOP.id], machines: [], panes: [], commands: [], remote_control: [], ...over })

describe('the session list', () => {
  it('reads a session’s state from its live hosts, and what waits on the person wins', () => {
    expect(sessionState(session('a', { status: 'waiting' }))).toBe('waiting')
    expect(sessionState(session('a', { status: 'compacting' }))).toBe('live')
    expect(sessionState(session('a', { status: null }))).toBe('live')
    expect(sessionState(session('a', { status: 'waiting', stale: true }))).toBe('stale')
    const two = { ...one, hosts: [{ ...one.hosts[0]!, status: 'busy' }, { ...one.hosts[0]!, status: 'waiting' }] }
    expect(sessionState(two)).toBe('waiting')
    expect(sessionState({ ...two, hosts: [two.hosts[0]!, { ...two.hosts[1]!, stale: true }] })).toBe('busy')
  })

  it('keeps a row’s place while its session only reports again', () => {
    const early = { ...session('b', { status: 'idle', name: 'task 10' }), last_seen: '2026-12-23T07:00:00Z' }
    const late = { ...session('a', { status: 'idle', name: 'Task 9' }), last_seen: '2026-12-23T07:05:00Z' }
    const order = ['a', 'b']
    expect(listOrder([early, late]).map((s) => s.session_id)).toEqual(order)
    expect(listOrder([{ ...early, last_seen: '2026-12-23T07:09:00Z' }, late]).map((s) => s.session_id)).toEqual(order)
  })

  it('counts the states it has, what waits on the person first', () => {
    expect(stateCounts([session('a', { status: 'idle' }), session('b', { status: 'waiting' }), session('c', { status: 'idle' })])).toEqual([
      { state: 'waiting', count: 1 },
      { state: 'idle', count: 2 },
    ])
    expect(stateCounts([session('a', { status: 'idle' })], 'busy')).toEqual([
      { state: 'busy', count: 0 },
      { state: 'idle', count: 1 },
    ])
  })

  it('finds a session by every word, in its name, repository, branch, machine, summary or id', () => {
    const rows = [session('aaaa1111', { name: 'Kafka fix PR', git_branch: 'main' }), session('bbbb2222', { name: 'Deploy', git_branch: 'fix/kafka' })]
    const found = (text: string) => matching(rows, text).map((s) => s.session_id)
    expect(found('KAFKA')).toEqual(['aaaa1111', 'bbbb2222'])
    expect(found('kafka deploy')).toEqual(['bbbb2222'])
    expect(found('aaaa')).toEqual(['aaaa1111'])
    expect(found(LAPTOP.hostname)).toHaveLength(2)
    expect(found('  ')).toHaveLength(2)
  })

  it('names where the work is by its repository, or by its directory', () => {
    expect(placeOf({ git_remote: 'https://github.com/eh-homelab/ScadBuddy.git', worktree_root: '/w/x', cwd: '/w/x/y' })).toBe('ScadBuddy')
    expect(placeOf({ git_remote: null, worktree_root: null, cwd: '/home/elan/' })).toBe('elan')
    expect(placeOf({ cwd: null })).toBeNull()
  })

  it('says a login is limited only until its reset', () => {
    expect(isLimited({ last_reset_at: '2026-12-23T08:00:00Z' }, Date.parse('2026-12-23T07:00:00Z'))).toBe(true)
    expect(isLimited({ last_reset_at: '2026-12-23T08:00:00Z' }, Date.parse('2026-12-23T09:00:00Z'))).toBe(false)
    expect(isLimited({ last_reset_at: null })).toBe(false)
  })

  it('opens a terminal where the person may, and says why not elsewhere', () => {
    const pane = { machine_id: LAPTOP.id, session_id: 'a', pane: '%1' }
    expect(terminalAccess(session('a'), tmux({ panes: [pane] }))).toEqual({ open: true })
    expect(terminalAccess(session('a'), tmux())).toMatchObject({ open: false, short: 'Not in tmux' })
    expect(terminalAccess(session('a'), tmux({ panes: [pane], commandable: [] }))).toMatchObject({ open: false, short: 'Not your machine' })
    expect(terminalAccess(session('a'), tmux({ panes: [pane], send: false }))).toBeUndefined()
    expect(terminalAccess(session('a'), undefined)).toBeUndefined()
    expect(terminalAccess(session('a', { entrypoint: 'sdk-cli' }), tmux())).toMatchObject({ open: false, short: 'No terminal' })
  })

  it('offers "Type" only on a machine that has the session in a pane and that the person may command', () => {
    const pane = { machine_id: LAPTOP.id, session_id: 'a', pane: '%1' }
    const names = (state: FleetTmux | undefined) => typeHosts(session('a'), state).map((host) => host.machine.hostname)
    expect(names(tmux({ panes: [pane] }))).toEqual([LAPTOP.hostname])
    for (const state of [tmux({ panes: [pane], commandable: [] }), tmux({ panes: [pane], send: false }), tmux(), tmux({ panes: [{ ...pane, session_id: 'b' }] }), undefined])
      expect(names(state)).toEqual([])
  })

  it('offers "Open terminal" where fleetd can bring the session into tmux', () => {
    const on = tmux({ spawn: true })
    const pane = { machine_id: LAPTOP.id, session_id: 'a', pane: '%1' }
    const names = (over: Partial<FleetSession['hosts'][number]>, state: FleetTmux | undefined = on) => adoptHosts(session('a', over), state).map((host) => host.machine.hostname)
    expect(names({})).toEqual([LAPTOP.hostname])
    expect(names({ kind: 'bg' })).toEqual([LAPTOP.hostname])
    expect(names({ entrypoint: null })).toEqual([LAPTOP.hostname])
    expect(names({ entrypoint: 'sdk-cli' })).toEqual([])
    expect(names({ stale: true })).toEqual([])
    for (const state of [tmux(), tmux({ spawn: true, send: false }), tmux({ spawn: true, commandable: [] }), tmux({ spawn: true, panes: [pane] })]) expect(names({}, state)).toEqual([])
    expect(adoptHosts(session('a'), undefined)).toEqual([])
  })
})
