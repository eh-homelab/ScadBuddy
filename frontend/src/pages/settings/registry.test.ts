import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { TOOLS } from '../../agent/catalog'
import {
  foldIdsOf,
  isGroupId,
  LEGACY_ANCHORS,
  loadSections,
  MAX_SECTIONS_PER_PAGE,
  OLD_AREA_PAGE,
  PAGES,
  resolveLocation,
  SECTION_REGISTRY,
  settingsTarget,
} from './registry'

const Component = () => null
const mod = (id: string, group: string, page: string, order: number) => ({ id, group, page, title: id, order, Component })

const sections = loadSections({
  './sections/packages.tsx': mod('packages', 'tools', 'packages', 20),
  './sections/model.tsx': mod('model', 'assistant', 'status', 20),
  './sections/fonts.tsx': mod('fonts', 'library', 'fonts', 30),
  './sections/connection.tsx': mod('connection', 'bambuddy', 'connection', 10),
})

describe('registry', () => {
  it('names the file that forgets an export', () => {
    expect(() =>
      loadSections({ './sections/x.tsx': { id: 'x', group: 'bambuddy', page: 'connection', title: 'X', order: 1 } }),
    ).toThrow('settings section ./sections/x.tsx must export id, group, page, title, order and Component')
  })

  it('refuses a group or a page it does not know', () => {
    expect(() => loadSections({ './sections/x.tsx': mod('x', 'nowhere', 'connection', 1) })).toThrow(
      'settings section ./sections/x.tsx must export id, group, page, title, order and Component',
    )
    expect(() => loadSections({ './sections/x.tsx': mod('x', 'bambuddy', 'nowhere', 1) })).toThrow(
      'settings section ./sections/x.tsx names page bambuddy/nowhere, which PAGES does not hold',
    )
  })

  it('refuses two sections with one id', () => {
    expect(() =>
      loadSections({
        './sections/a.tsx': mod('fonts', 'library', 'fonts', 1),
        './sections/b.tsx': mod('fonts', 'tools', 'packages', 2),
      }),
    ).toThrow('duplicate settings section id "fonts"')
  })

  it('copies keys, entries and fieldIds and refuses a non-array keys or entries', () => {
    const [loaded] = loadSections({
      './sections/x.tsx': { ...mod('x', 'library', 'fonts', 1), keys: ['a'], entries: [{ title: 'T' }], fieldIds: { a: 'b' } },
    })
    expect(loaded).toMatchObject({ keys: ['a'], entries: [{ title: 'T' }], fieldIds: { a: 'b' } })
    expect(() => loadSections({ './sections/x.tsx': { ...mod('x', 'library', 'fonts', 1), keys: 'a' } })).toThrow('keys')
    expect(() => loadSections({ './sections/x.tsx': { ...mod('x', 'library', 'fonts', 1), entries: {} } })).toThrow('entries')
  })

  it('orders by group, then page, then order', () => {
    expect(sections.map((s) => s.id)).toEqual(['connection', 'fonts', 'model', 'packages'])
  })

  it('opens the page that holds a section', () => {
    expect(settingsTarget('#fonts', sections)).toEqual({ group: 'library', page: 'fonts', hash: '#fonts' })
  })

  it('folds every section it holds', () => {
    expect(foldIdsOf(sections)).toEqual(['connection', 'fonts', 'model', 'packages'])
  })

  it('holds the page map, each page with one to MAX_SECTIONS_PER_PAGE sections', () => {
    const map = PAGES.map((p) => [
      `${p.group}/${p.id}`,
      SECTION_REGISTRY.filter((s) => s.group === p.group && s.page === p.id).map((s) => s.id),
    ] as const)
    expect(map).toEqual([
      ['printers/printers', ['printers']],
      ['printers/hotend-usage', ['hotend-usage']],
      ['printing/defaults', ['printing']],
      ['printing/print-watcher', ['print-watcher']],
      ['printing/remembered', ['remembered']],
      ['bambuddy/connection', ['connection']],
      ['bambuddy/filament-sync', ['bambuddy-sync']],
      ['bambuddy/imports', ['bambuddy-imports']],
      ['filament/filament', ['filament']],
      ['shop/orders', ['orders']],
      ['shop/pricing', ['storefront-pricing']],
      ['shop/storefront', ['storefront']],
      ['shop/payments', ['payments']],
      ['shop/customer-mail', ['storefront-mail']],
      ['library/projects', ['projects']],
      ['library/uploads', ['uploads']],
      ['library/fonts', ['fonts']],
      ['library/libraries', ['libraries']],
      ['library/rendering', ['rendering', 'preview']],
      ['library/history', ['git-remote']],
      ['assistant/status', ['assistant-credentials', 'model']],
      ['assistant/sessions', ['session-limits', 'session-runtime', 'render-limits', 'images', 'workspace']],
      ['assistant/memory', ['memory', 'notifications']],
      ['assistant/flow-answerers', ['flow-answerers']],
      ['tools/builtin', ['builtin']],
      ['tools/packages', ['packages']],
      ['tools/hosted', ['hosted-plugins']],
      ['tools/remote', ['remote']],
      ['access/sign-in', ['sign-in']],
      ['access/tokens', ['access-tokens']],
      ['access/sessions', ['signed-in-sessions']],
      ['access/service-credentials', ['service-credentials']],
      ['access/mcp', ['mcp-auth-mode', 'mcp-access-tokens', 'mcp-oidc', 'mcp-connect', 'mcp-plugin-feed']],
      ['access/audit-log', ['audit-log']],
      ['system/server-address', ['server-address']],
      ['system/diagnostics', ['diagnostics']],
      ['system/administration', ['administration', 'live-updates']],
      ['system/about', ['about']],
    ])
  })

  it('gives every page one to MAX_SECTIONS_PER_PAGE sections, and every section a page', () => {
    for (const p of PAGES) {
      const count = SECTION_REGISTRY.filter((s) => s.group === p.group && s.page === p.id).length
      expect(count, `${p.group}/${p.id} has a section`).toBeGreaterThan(0)
      expect(count, `${p.group}/${p.id} holds too many sections`).toBeLessThanOrEqual(MAX_SECTIONS_PER_PAGE)
    }
    for (const s of SECTION_REGISTRY) {
      expect(PAGES.some((p) => p.group === s.group && p.id === s.page), s.id).toBe(true)
    }
  })

  it('resolves the old spool anchors to Filament', () => {
    for (const anchor of ['#native-spools', '#inventory']) {
      expect(resolveLocation('/settings', anchor)).toEqual({ group: 'filament', page: 'filament', hash: '#filament' })
    }
    expect(SECTION_REGISTRY.map((s) => s.title)).not.toContain('Spool inventory')
    expect(SECTION_REGISTRY.map((s) => s.title)).not.toContain("ScadBuddy's spools")
  })

  it('sends every old anchor to a section that exists on its page', () => {
    for (const [anchor, { group, page, section }] of Object.entries(LEGACY_ANCHORS)) {
      const found = SECTION_REGISTRY.find((s) => s.id === section)
      expect(found && `${found.group}/${found.page}`, anchor).toBe(`${group}/${page}`)
      expect(settingsTarget(`#${anchor}`)).toEqual({ group, page, hash: `#${section}` })
    }
  })
})

/** The first path segment of each `/settings/<segment>` address `text` names. */
const settingsSegments = (text: string) => [...text.matchAll(/"\/settings\/([a-z-]+)/g)].map((m) => m[1]!)
const opensAPage = (segment: string) => isGroupId(segment) || Object.hasOwn(OLD_AREA_PAGE, segment)

describe('the navigate tool', () => {
  it("names only Settings addresses that open a page, in the navigate tool's description", () => {
    const named = settingsSegments(TOOLS.navigate.description)
    expect(named.length).toBeGreaterThan(0)
    for (const segment of named) expect(opensAPage(segment), segment).toBe(true)
  })

  it("names only Settings addresses that open a page, in the agent's navigate description (agent/src/tools/browser.ts)", () => {
    const source = readFileSync(resolve(process.cwd(), '../agent/src/tools/browser.ts'), 'utf8')
    // Only the navigate entry: other tools' examples name Settings addresses too.
    const start = source.indexOf("tool: 'navigate'")
    expect(start).toBeGreaterThan(-1)
    const next = source.indexOf("tool: '", start + 1)
    const named = settingsSegments(source.slice(start, next === -1 ? undefined : next))
    expect(named.length).toBeGreaterThan(0)
    for (const segment of named) expect(opensAPage(segment), segment).toBe(true)
  })
})
