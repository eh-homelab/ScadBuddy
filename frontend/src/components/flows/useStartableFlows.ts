import { readStartableFlows } from '../../lib/flowsForSubject'
import { useAsync } from '../../lib/useAsync'

/**
 * #9833 — every flow with its inputs schema (`readStartableFlows`), for `FlowsForScan`'s offer.
 * Callers within a short while share one read (#9846).
 */
export function useStartableFlows() {
  return useAsync(readStartableFlows, [])
}
