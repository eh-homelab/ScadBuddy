import type { RackAlgorithm, RackOption } from '../../api/types'
import type { PrintRoute } from '../../lib/printRoute'

/** #836 — the four ways to rank the rack (spec 2026-10-01 §4). */
export const ALGORITHM_LABELS: Record<RackAlgorithm, string> = {
  least_used: 'Least used',
  oldest_first: 'Oldest first',
  newest_first: 'Newest first',
  bambuddy: 'Let Bambuddy pick',
}

/**
 * #10313 — a ranking's name by the route the print takes (`PrintPicker` `route`). The
 * `bambuddy` ranking leaves the pick to whoever sends the print: Bambuddy on its route, the
 * printer over the LAN. Only a print known to take Bambuddy's route names Bambuddy.
 */
export function algorithmLabel(algorithm: RackAlgorithm, route: PrintRoute | null): string {
  if (algorithm !== 'bambuddy' || route === 'bambuddy') return ALGORITHM_LABELS[algorithm]
  return route === 'native' ? 'Let the printer pick' : 'Decide when the print is sent'
}

export const flowLabel = (flow: RackOption['flow']) => (flow === 'high_flow' ? 'High Flow' : 'Standard')
