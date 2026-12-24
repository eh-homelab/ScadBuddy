import { useCallback, useMemo, type ReactNode } from 'react'
import { useAttention } from '../agent/attention'
import { NeedsYouContext, needsYouItems, notListed, useGrantRequests, useNotifyTasks, type NeedsYou } from '../lib/needsYou'
import { useAwaitedSpools } from '../lib/awaitedSpools'
import { useHomeReturns } from '../lib/homeReturns'
import { useMeshChecks } from '../lib/meshChecks'
import { useLabelConditions } from '../lib/labelConditions'
import { useSpoolOffers } from '../lib/spoolOffers'
import { useUnknownSpools } from '../lib/unknownSpools'
import { useHomeReturnDialog } from '../components/filament/useHomeReturnDialog'
import { useMeshCheckDialog } from '../components/print/useMeshCheckDialog'
import { useUnknownSpoolDialog } from '../components/filament/useUnknownSpoolDialog'

/**
 * #6399 — the shell's "Needs you" read, as `AppShell` builds it, over the msw mocks: the agent's
 * pending input, the flow grant requests, the unknown trays, the home returns (#7167), the offers after a swap (#11554) and the
 * label printers' conditions (#9037), among the rest. For
 * tests of the bell and the Activity section.
 */
export function NeedsYouHarness({ children, openSession = null }: { children: ReactNode; openSession?: NeedsYou['openSession'] }) {
  const attention = useAttention(true)
  const { grants, refresh: refreshGrants } = useGrantRequests()
  const { data: unknown, refresh: refreshUnknown } = useUnknownSpools()
  const { spools: homes, refresh: refreshHomes } = useHomeReturns()
  const { spools: awaited, trays: awaitedTrays, refresh: refreshAwaited } = useAwaitedSpools()
  const { tasks, refresh: refreshTasks } = useNotifyTasks()
  const { checks, refresh: refreshChecks } = useMeshChecks()
  const { conditions: labels, refresh: refreshLabels } = useLabelConditions()
  const { offers, refresh: refreshOffers } = useSpoolOffers()
  const counts = attention.counts
  const refreshAttention = attention.refresh
  const refresh = useCallback(() => {
    refreshAttention()
    refreshGrants()
    refreshUnknown()
    refreshHomes()
    refreshAwaited()
    refreshTasks()
    refreshChecks()
    refreshLabels()
    refreshOffers()
  }, [refreshAttention, refreshGrants, refreshUnknown, refreshHomes, refreshAwaited, refreshTasks, refreshChecks, refreshLabels, refreshOffers])
  // From whichever read has answered, as `AppShell` builds it.
  const items = useMemo(
    () =>
      counts || grants || unknown || homes || awaited || awaitedTrays || tasks || checks || labels || offers
        ? needsYouItems(
            counts?.waiting ?? [],
            grants,
            [],
            unknown?.trays,
            homes ?? [],
            awaited ?? [],
            awaitedTrays ?? [],
            tasks ?? [],
            checks ?? [],
            labels ?? [],
            offers ?? [],
          )
        : null,
    [counts, grants, unknown, homes, awaited, awaitedTrays, tasks, checks, labels, offers],
  )
  const { open: answerSpool, dialog } = useUnknownSpoolDialog(items, refresh)
  const { open: answerHome, openOffer: answerOffer, dialog: homeDialog } = useHomeReturnDialog(refresh)
  const { open: showMeshCheck, dialog: meshDialog } = useMeshCheckDialog(refresh)
  const value = useMemo<NeedsYou>(
    () => ({ items, more: notListed(grants), refresh, openSession, answerSpool, answerHome, answerOffer, showMeshCheck }),
    [items, grants, refresh, openSession, answerSpool, answerHome, answerOffer, showMeshCheck],
  )
  return (
    <NeedsYouContext.Provider value={value}>
      {children}
      {dialog}
      {homeDialog}
      {meshDialog}
    </NeedsYouContext.Provider>
  )
}
