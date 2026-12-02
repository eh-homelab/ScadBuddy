import { describe, expect, it } from 'vitest'
import {
  GROUPS,
  isGroupId,
  OLD_AREA_PAGE,
  PAGES,
  pageHref,
  pagesOf,
  resolveLocation,
  settingsTarget,
  type SectionRef,
} from './areas'

const sections: readonly SectionRef[] = [
  { id: 'printers', group: 'printers', page: 'printers' },
  { id: 'connection', group: 'bambuddy', page: 'connection' },
  { id: 'packages', group: 'tools', page: 'packages' },
  { id: 'model', group: 'assistant', page: 'status' },
  { id: 'assistant-credentials', group: 'assistant', page: 'status' },
  { id: 'audit-log', group: 'access', page: 'audit-log' },
]

describe('groups and pages', () => {
  it('lists the groups in the order of the spec table', () => {
    expect(GROUPS.map((g) => g.title)).toEqual([
      'Printers',
      'Printing',
      'Bambuddy',
      'Filament',
      'Shop',
      'Library',
      'Assistant',
      'Tools & plugins',
      'Access & security',
      'System',
    ])
    expect(isGroupId('shop')).toBe(true)
    expect(isGroupId('general')).toBe(false)
    expect(isGroupId(undefined)).toBe(false)
  })

  it('gives each group its pages in order, and each page an id unique in its group', () => {
    expect(pagesOf('shop').map((p) => p.title)).toEqual(['Orders', 'Pricing', 'Storefront', 'Payments', 'Customer mail'])
    for (const { id } of GROUPS) {
      const ids = pagesOf(id).map((p) => p.id)
      expect(ids.length, id).toBeGreaterThan(0)
      expect(new Set(ids).size, id).toBe(ids.length)
    }
  })

  it('marks the pages the agent serves', () => {
    // Status & model holds the credential form that sets the service up, so it is never hidden.
    expect(PAGES.filter((p) => p.servedByAgent).map((p) => `${p.group}/${p.id}`)).toEqual([
      'assistant/sessions',
      'assistant/memory',
      'tools/builtin',
      'tools/packages',
      'tools/hosted',
      'tools/remote',
      'access/mcp',
      'access/audit-log',
    ])
  })

  it('makes a page address, with a section', () => {
    expect(pageHref({ group: 'shop', page: 'payments' })).toBe('/settings/shop/payments')
    expect(pageHref({ group: 'shop', page: 'payments' }, 'payments')).toBe('/settings/shop/payments#payments')
  })
})

describe('resolveLocation', () => {
  it('opens a page by its address', () => {
    expect(resolveLocation('/settings/shop/payments', '', sections)).toEqual({ group: 'shop', page: 'payments', hash: '' })
  })

  it("opens a group's first page for the group alone or a page it lacks", () => {
    expect(resolveLocation('/settings/printing', '', sections)).toEqual({ group: 'printing', page: 'defaults', hash: '' })
    expect(resolveLocation('/settings/shop', '', sections)).toEqual({ group: 'shop', page: 'orders', hash: '' })
    expect(resolveLocation('/settings/shop/bogus', '', sections)).toEqual({ group: 'shop', page: 'orders', hash: '' })
  })

  it("skips a group's hidden pages for the group alone", () => {
    const hidden = (page: { servedByAgent: boolean }) => page.servedByAgent
    expect(resolveLocation('/settings/assistant', '', sections, hidden)).toEqual({ group: 'assistant', page: 'status', hash: '' })
    const statusHidden = (page: { group: string; id: string }) => page.group === 'assistant' && page.id !== 'flow-answerers'
    expect(resolveLocation('/settings/assistant', '', sections, statusHidden)).toEqual({
      group: 'assistant',
      page: 'flow-answerers',
      hash: '',
    })
    // A group with every page hidden opens its first; a named page opens even when hidden.
    expect(resolveLocation('/settings/tools', '', sections, hidden)).toEqual({ group: 'tools', page: 'builtin', hash: '' })
    expect(resolveLocation('/settings/access/mcp', '', sections, hidden)).toEqual({ group: 'access', page: 'mcp', hash: '' })
  })

  it('opens Printers for /settings and an address it does not know', () => {
    expect(resolveLocation('/settings', '', sections)).toEqual({ group: 'printers', page: 'printers', hash: '' })
    expect(resolveLocation('/settings/', '', sections)).toEqual({ group: 'printers', page: 'printers', hash: '' })
    expect(resolveLocation('/settings/bogus', '', sections)).toEqual({ group: 'printers', page: 'printers', hash: '' })
  })

  it('opens the page that holds the section a hash names, whatever the path', () => {
    expect(resolveLocation('/settings/general', '#connection', sections)).toEqual({
      group: 'bambuddy',
      page: 'connection',
      hash: '#connection',
    })
    expect(resolveLocation('/settings/anything', '#printers', sections)).toEqual({
      group: 'printers',
      page: 'printers',
      hash: '#printers',
    })
  })

  it('keeps a hash no section holds, on the page the path names', () => {
    expect(resolveLocation('/settings/tools', '#nope', sections)).toEqual({ group: 'tools', page: 'builtin', hash: '#nope' })
  })

  it('sends each old area address to its fixed page', () => {
    expect(OLD_AREA_PAGE).toEqual({
      general: { group: 'bambuddy', page: 'connection' },
      mcp: { group: 'access', page: 'mcp' },
      audits: { group: 'access', page: 'audit-log' },
    })
    for (const [area, { group, page }] of Object.entries(OLD_AREA_PAGE)) {
      expect(resolveLocation(`/settings/${area}`, '', sections), area).toEqual({ group, page, hash: '' })
    }
  })

  it("opens an old area that is a group now at that group's first page", () => {
    // The old Printing area held Printers, Filament, Orders and Pricing; its address now opens Print defaults.
    expect(resolveLocation('/settings/printing', '', sections)).toEqual({ group: 'printing', page: 'defaults', hash: '' })
    expect(resolveLocation('/settings/library', '', sections)).toEqual({ group: 'library', page: 'projects', hash: '' })
    expect(resolveLocation('/settings/assistant', '', sections)).toEqual({ group: 'assistant', page: 'status', hash: '' })
    expect(resolveLocation('/settings/tools', '', sections)).toEqual({ group: 'tools', page: 'builtin', hash: '' })
    expect(resolveLocation('/settings/system', '', sections)).toEqual({ group: 'system', page: 'server-address', hash: '' })
  })
})

describe('settingsTarget', () => {
  it('maps an old anchor to the page of its new section', () => {
    expect(settingsTarget('#assistant-plugins', sections)).toEqual({ group: 'tools', page: 'packages', hash: '#packages' })
    expect(settingsTarget('#assistant-audit', sections)).toEqual({ group: 'access', page: 'audit-log', hash: '#audit-log' })
  })

  it('knows nothing of an id no page holds, or a malformed escape (#2113)', () => {
    expect(settingsTarget('#nope', sections)).toBeNull()
    expect(settingsTarget('#%E0%A4%A', sections)).toBeNull()
  })
})
