import { describe, expect, it } from 'vitest'
import type { Settings } from '../api/types'
import { grafanaAmsUrl } from './grafanaLink'

const unit = { printer: '3DP-31B-598', ams: 'AMS A', from: '2026-12-01T10:00:00Z', to: '2026-12-02T12:00:00Z' }
const settings = (grafana_url: string | null) => ({ grafana_url }) as Settings

describe('grafanaAmsUrl (#9261)', () => {
  it("opens the Filament dashboard on the print's window, for its printer and unit", () => {
    const url = new URL(grafanaAmsUrl(settings('https://grafana.lan/'), unit)!)
    expect(url.origin + url.pathname).toBe('https://grafana.lan/d/scadbuddy-filament')
    expect(url.searchParams.get('from')).toBe(String(Date.parse(unit.from)))
    expect(url.searchParams.get('to')).toBe(String(Date.parse(unit.to)))
    expect(url.searchParams.get('var-printer')).toBe('3DP-31B-598')
    expect(url.searchParams.get('var-ams')).toBe('AMS A')
  })

  it('keeps a path Grafana is served under', () => {
    expect(grafanaAmsUrl(settings('https://lan.example/grafana'), unit)).toMatch(/^https:\/\/lan\.example\/grafana\/d\/scadbuddy-filament\?/)
  })

  it('gives no link without an http(s) Grafana URL', () => {
    expect(grafanaAmsUrl(settings(null), unit)).toBeNull()
    expect(grafanaAmsUrl(settings('javascript:alert(1)'), unit)).toBeNull()
    expect(grafanaAmsUrl(undefined, unit)).toBeNull()
  })
})
