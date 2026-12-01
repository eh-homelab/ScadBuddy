import { describe, expect, it } from 'vitest'
import app from '../../App.tsx?raw'
import { FILAMENT_TABS, type FilamentTab } from './tabs'

/** A tab whose page is in the Filament section; the others link out to `/inventory`. */
const inFilament = (one: FilamentTab) => one.path.startsWith('/filament/')

describe('the Filament tab routes in App.tsx', () => {
  it('are one literal path per available tab, with that tab', () => {
    const routes = [...app.matchAll(/<Route path="(filament\/[a-z-]+)" element=\{<FilamentPage tab="([a-z-]+)" \/>\} \/>/g)].map((match) => [`/${match[1]}`, match[2]])
    const available = FILAMENT_TABS.filter((tab) => tab.available && inFilament(tab)).map((tab) => [tab.path, tab.id])
    expect(routes).toEqual(available)
  })
})

describe('the Filament tabs', () => {
  it('link the purchasing tabs out to the pages for every item (#9006 K3)', () => {
    const out = Object.fromEntries(FILAMENT_TABS.filter((tab) => !inFilament(tab)).map((tab) => [tab.id, tab.path]))
    expect(out).toEqual({ suppliers: '/inventory/suppliers', invoices: '/inventory/invoices', 'shopping-list': '/inventory/shopping-list' })
  })

  it('puts Presets after Types (#7204)', () => {
    const ids = FILAMENT_TABS.filter((tab) => tab.available).map((tab) => tab.id)
    expect(ids.indexOf('presets')).toBe(ids.indexOf('types') + 1)
  })

  it('make Metrics available (#6269), between Catalog and Shopping list', () => {
    const available = FILAMENT_TABS.filter((tab) => tab.available).map((tab) => tab.id)
    expect(available).toContain('metrics')
    expect(available.slice(available.indexOf('catalog'), available.indexOf('catalog') + 3)).toEqual(['catalog', 'metrics', 'shopping-list'])
  })
})
