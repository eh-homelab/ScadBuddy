import type { Settings } from '../api/types'
import { safeHttpUrl } from './safeUrl'

/** The Filament dashboard's uid (`deploy/grafana/scadbuddy-filament.json`). */
export const FILAMENT_DASHBOARD = 'scadbuddy-filament'

/**
 * #9261 — the Filament dashboard's AMS panels for one unit from `from` to `to`, on the Grafana
 * that Settings names (`grafana_url`). The dashboard's `printer` and `ams` variables take the
 * printer's and the unit's names, as core's AMS gauges label them. Null with no Grafana URL.
 */
export function grafanaAmsUrl(
  settings: Settings | undefined,
  unit: { printer: string; ams: string; from: string; to: string },
): string | null {
  const base = safeHttpUrl(settings?.grafana_url)
  const from = Date.parse(unit.from)
  const to = Date.parse(unit.to)
  if (!base || Number.isNaN(from) || Number.isNaN(to)) return null
  const query = new URLSearchParams({
    from: String(from),
    to: String(to),
    'var-printer': unit.printer,
    'var-ams': unit.ams,
  })
  return `${base.replace(/\/+$/, '')}/d/${FILAMENT_DASHBOARD}?${query}`
}
