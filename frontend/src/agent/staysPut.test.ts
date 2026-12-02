import { beforeEach, describe, expect, it, vi } from 'vitest'

// #5021: `resolveLocation` knows the sections only once the Settings chunk has evaluated the
// registry. A hash-only move must not count as staying put before that, or an agent
// `navigate` to another page's section would answer at once, with the page still suspended.
describe('staysPut', () => {
  beforeEach(() => vi.resetModules())

  it('does not answer a Settings section hash before the registry has loaded', async () => {
    const { staysPut } = await import('./global')
    expect(staysPut('/settings/bambuddy/connection#mcp-connect', '/settings/bambuddy/connection')).toBe(false)
  })

  it('answers once the registry knows the section is on the page it is on', async () => {
    const { staysPut } = await import('./global')
    const { registerSections } = await import('../pages/settings/areas')
    registerSections([
      { id: 'mcp-connect', group: 'access', page: 'mcp' },
      { id: 'connection', group: 'bambuddy', page: 'connection' },
    ])
    expect(staysPut('/settings/bambuddy/connection#connection', '/settings/bambuddy/connection')).toBe(true)
    expect(staysPut('/settings/bambuddy/connection#mcp-connect', '/settings/bambuddy/connection')).toBe(false)
  })

  it('does not answer an old anchor that Settings rewrites, even on the page it is on', async () => {
    const { staysPut } = await import('./global')
    const { registerSections } = await import('../pages/settings/areas')
    registerSections([{ id: 'mcp-auth-mode', group: 'access', page: 'mcp' }])
    expect(staysPut('/settings/access/mcp#assistant-mcp', '/settings/access/mcp')).toBe(false)
  })

  it('stays put outside Settings whatever the registry holds', async () => {
    const { staysPut } = await import('./global')
    expect(staysPut('/library#top', '/library')).toBe(true)
    // Only `/settings` and the paths under it are Settings, not a path that merely starts so.
    expect(staysPut('/settingsx#a', '/settingsx')).toBe(true)
  })
})
