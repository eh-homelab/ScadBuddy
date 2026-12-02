import { describe, expect, it } from 'vitest'
import type { Settings } from '../../../api/types'
import { settingDocs } from '../../../mocks/fixtures'
import type { SettingsSection } from '../registry'
import { buildIndex, controlId, keysOf, searchSettings, type SearchEntry } from './index'

const section = (id: string, area: SettingsSection['area'], title: string, extra: Partial<SettingsSection> = {}) =>
  ({ id, area, title, order: 1, Component: () => null, ...extra }) as SettingsSection

const sections = [section('connection', 'general', 'Connection'), section('rendering', 'general', 'Rendering')]
const index = buildIndex(sections, settingDocs, () => false)

describe('searchSettings', () => {
  it('puts render_timeout first for "render timeout"', () => {
    expect(searchSettings(index, 'render timeout')[0]?.key).toBe('render_timeout')
  })

  it('needs every word to match', () => {
    expect(searchSettings(index, 'bambuddy key').some((e) => e.key === 'bambuddy_api_key')).toBe(true)
    expect(searchSettings(index, 'bambuddy zzz')).toEqual([])
  })

  it('ranks a title hit above a help-only hit and a setting above a section', () => {
    const entries: SearchEntry[] = [
      { kind: 'setting', title: 'Other', help: 'about widgets', where: 'A › B', href: '/a' },
      { kind: 'section', title: 'Widgets', where: 'A › B', href: '/b' },
      { kind: 'setting', title: 'Widgets', where: 'A › B', href: '/c' },
    ]
    expect(searchSettings(entries, 'widgets').map((e) => e.href)).toEqual(['/c', '/b', '/a'])
  })

  describe('regex characters and blanks', () => {
    const docs = {
      render_timeout: { title: 'Render timeout', description: 'Seconds to wait (then give up).' },
      public_url: { title: 'Public URL', description: 'Where ScadBuddy is reached.' },
    } as unknown as Settings['docs']
    const own = buildIndex(sections, docs, () => false)

    it('matches "(" as plain text', () => {
      const hits = searchSettings(own, '(')
      const expected = own.filter((e) =>
        [e.title, e.help ?? '', e.key ?? '', e.where].join('\n').toLowerCase().includes('('),
      )
      expect(hits.length).toBeGreaterThan(0)
      expect(hits).toHaveLength(expected.length)
      expect(hits.every((e) => expected.includes(e))).toBe(true)
    })

    it.each(['.*', '   ', ''])('returns nothing for %j', (query) => {
      expect(searchSettings(own, query)).toEqual([])
    })
  })
})

describe('buildIndex', () => {
  it('leaves out hidden sections', () => {
    const shown = buildIndex(sections, settingDocs, (id) => id === 'rendering')
    expect(shown.every((e) => e.sectionId !== 'rendering')).toBe(true)
    expect(shown.some((e) => e.sectionId === 'connection')).toBe(true)
  })

  it('lists a control entry and links a setting to its control', () => {
    const withEntries = [
      section('connection', 'general', 'Connection', {
        entries: [{ title: 'Test connection' }],
        fieldIds: { public_url: 'public-url' },
      }),
    ]
    const built = buildIndex(withEntries, settingDocs, () => false)
    expect(built.find((e) => e.kind === 'control')?.where).toBe('General › Connection')
    const setting = built.find((e) => e.key === 'public_url')
    expect(setting?.href).toBe('/settings/general#connection')
    expect(setting?.sectionId).toBe('connection')
    expect(controlId(withEntries[0]!, 'public_url')).toBe('public-url')
  })
})

describe('keysOf', () => {
  it('holds the hand-laid keys and no duplicates', () => {
    const keys = keysOf({ id: 'connection', keys: ['public_url', 'extra'] })
    expect(keys).toContain('bambuddy_url')
    expect(keys).toContain('public_url')
    expect(keys).toContain('extra')
    expect(keys.filter((k) => k === 'public_url')).toHaveLength(1)
  })
})

describe('controlId', () => {
  it('uses the section mapping or the setting- default', () => {
    expect(controlId({ id: 'x', fieldIds: { a: 'custom' } }, 'a')).toBe('custom')
    expect(controlId({ id: 'x' }, 'b')).toBe('setting-b')
  })
})
