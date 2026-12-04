import { readStartableFlows, type StartableFlow } from '../../lib/flowsForSubject'
import { useAsync } from '../../lib/useAsync'

const none = (): Promise<StartableFlow[]> => Promise.resolve([])

/**
 * #9833 — every flow with its inputs schema (`readStartableFlows`), for `FlowsForScan`'s offer.
 * With `read` false it reads nothing: the caller already holds the offer.
 */
export function useStartableFlows(read = true) {
  return useAsync(read ? readStartableFlows : none, [read])
}
