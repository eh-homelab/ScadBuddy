import { describe, expect, it } from 'vitest'
import { lanFleetUrl } from '../../api/fleet'
import { FLEET_ROTATIONS, FLEET_SESSIONS } from '../../mocks/features/fleet'
import { credentialText, machinesOf, mergeRotations, shortVersion, sortSessions } from './fleetView'

const at = (protocol: string, hostname: string, port = '') => ({ protocol, hostname, port })

describe('lanFleetUrl', () => {
  it('moves the page to the LAN sibling of the host the user is on', () => {
    expect(lanFleetUrl(at('https:', 'scadbuddy.sso.nullreference.io'))).toBe('https://scadbuddy.internal.nullreference.io/fleet')
    expect(lanFleetUrl(at('http:', 'scadbuddy.lan.example.org', '8080'))).toBe('http://scadbuddy.internal.example.org:8080/fleet')
  })

  it('has no link on the LAN host itself or on a host with no sibling', () => {
    expect(lanFleetUrl(at('https:', 'scadbuddy.internal.nullreference.io'))).toBeNull()
    expect(lanFleetUrl(at('http:', 'localhost', '5173'))).toBeNull()
    expect(lanFleetUrl(at('http:', 'example.org'))).toBeNull()
  })
})

describe('the fleet view', () => {
  it('names a login by its name and last 4 only', () => {
    expect(credentialText({ id: 'c1', name: 'Work', kind: 'oauth', last4: '9f2c' })).toBe('Work …9f2c')
    expect(credentialText({ id: 'c1', name: null, kind: 'oauth', last4: '9f2c' })).toBe('Unnamed login …9f2c')
    expect(credentialText({ id: 'gone', name: null, kind: '', last4: '' })).toBe('A removed login')
    expect(credentialText(null)).toBe('None reported')
  })

  it('sorts live sessions first, then by last seen', () => {
    expect(sortSessions(FLEET_SESSIONS).map((s) => s.handle)).toEqual(['3c9bebac', 'c8b24e1d', '9a8b7c6d', null])
  })

  it('counts each machine’s session hosts and the live ones', () => {
    expect(machinesOf(FLEET_SESSIONS).map((m) => [m.hostname, m.sessions, m.live])).toEqual([
      ['newoldboy', 3, 3],
      ['builder-01', 2, 1],
    ])
  })

  it('shortens a commit, and keeps a version as it is', () => {
    expect(shortVersion('ba03e5c9cd73d68894253a8fdccac149a848625d')).toBe('ba03e5c')
    expect(shortVersion('v0.4.2')).toBe('v0.4.2')
  })

  it('lays a refresh’s first page over the rotations already read', () => {
    const [newest, middle, oldest] = FLEET_ROTATIONS
    const changed = { ...middle!, verified_at: newest!.rotated_at }
    const merged = mergeRotations([middle!, oldest!], [newest!, changed])
    expect(merged.map((r) => r.id)).toEqual([newest!.id, middle!.id, oldest!.id])
    expect(merged[1]).toBe(changed)
  })
})
