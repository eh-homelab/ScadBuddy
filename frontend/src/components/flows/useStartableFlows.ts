import { readStartableFlows } from '../../lib/flowsForSubject'
import { useAsync } from '../../lib/useAsync'

/**
 * #9833 — every flow with its inputs schema (`readStartableFlows`), for `FlowsForScan`'s offer.
 * Callers within a short while share one read (#9846). #9850: each new `code` reads again, so a
 * card or page that stays mounted for the next scan sees a flow changed since.
 */
export function useStartableFlows(code: string) {
  return useAsync(readStartableFlows, [code])
}
