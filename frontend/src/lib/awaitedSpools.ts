import { useCallback, useEffect, useRef, useState } from 'react'
import { ATTENTION_POLL_MS } from '../agent/attention'
import { listAwaitedTrays, listSpools, type AwaitedTray, type Spool } from '../api/filament'
import { spoolCode } from './homeReturns'

/**
 * #8683 — the spools a native print run waits for (`GET /filament/spools?awaited=true`): its
 * plan forces the colour match and no tray of its printer holds the spool yet. The shell reads
 * them as one more "Needs you" source (`needsYou.ts`). Loading the spool into a tray of that
 * printer answers it: the run starts on its own. The run's strip (`LanRunControls`) names the
 * printer and can stop it.
 *
 * #8841 — a run also waits when the tray it chose no longer holds the planned material and colour.
 * No SB spool is named then, so the shell reads those waits too (`GET /filament/awaited-trays`):
 * the printer, the material and colour (`label`), and the AMS side that must hold it.
 */

/** What the list, the toast and the notice call one awaited spool. */
export const awaitedSpoolTitle = (spool: Pick<Spool, 'number'>) => `A print waits for ${spoolCode(spool)} to be loaded`

/** "left" or "right": the AMS side a tray wait names (`AwaitedTray.side`). */
export const sideWord = (side: AwaitedTray['side']) => (side === 'L' ? 'left' : side === 'R' ? 'right' : null)

/** Where the filament of a tray wait goes, as a person reads it: "the left AMS of H2C". */
export function trayWaitPlace(tray: Pick<AwaitedTray, 'side' | 'printer_name'>): string {
  const printer = tray.printer_name ?? 'the printer'
  const side = sideWord(tray.side)
  return side ? `the ${side} AMS of ${printer}` : printer
}

/** What the list, the toast and the notice call one tray wait: "A print waits for PLA red in the left AMS of H2C". */
export const awaitedTrayTitle = (tray: Pick<AwaitedTray, 'label' | 'side' | 'printer_name'>) =>
  `A print waits for ${tray.label || 'a filament'} in ${trayWaitPlace(tray)}`

/**
 * The awaited spools and tray colours: read at once, every `ATTENTION_POLL_MS` (as the home
 * returns are), and when the tab comes back into view. A failed read keeps the last answer. The
 * spools are null until a read answered; the trays are empty until then. When the trays answer
 * and the spools read fails before any spools read answered, the spools are an empty list (#8995):
 * the shell then knows source `awaited` and announces the tray waits. A later spools read does
 * not announce those trays again, because the source is known already.
 */
export function useAwaitedSpools(): { spools: Spool[] | null; trays: AwaitedTray[]; refresh: () => void } {
  const [spools, setSpools] = useState<Spool[] | null>(null)
  // Empty until a read answered: a server without the route (a rollout) lists no tray wait.
  const [trays, setTrays] = useState<AwaitedTray[]>([])
  const inflight = useRef(false)
  const again = useRef(false)
  const live = useRef(true)

  const refresh = useCallback(function read() {
    if (inflight.current) {
      again.current = true
      return
    }
    inflight.current = true
    again.current = false
    const spoolsRead = listSpools({ awaited: true }).then(
      (next): Spool[] | undefined => next,
      () => undefined,
    )
    const traysRead = listAwaitedTrays().then(
      (next): AwaitedTray[] | undefined => next,
      () => undefined,
    )
    // Both answers land in one render: the shell takes source `awaited` as known once `spools`
    // is set, so trays set in a later render would be announced as new.
    void Promise.all([spoolsRead, traysRead]).then(([nextSpools, nextTrays]) => {
      if (!live.current) return
      if (nextSpools !== undefined) setSpools(nextSpools)
      // A failed spools read with trays that answered: no spool is known to wait yet (#8995).
      else if (nextTrays !== undefined) setSpools((last) => last ?? [])
      if (nextTrays !== undefined) setTrays(nextTrays)
    }).finally(() => {
      inflight.current = false
      if (again.current && live.current) read()
    })
  }, [])

  useEffect(() => {
    live.current = true
    refresh()
    const timer = setInterval(refresh, ATTENTION_POLL_MS)
    const onVisible = () => {
      if (document.visibilityState === 'visible') refresh()
    }
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('focus', refresh)
    return () => {
      live.current = false
      clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('focus', refresh)
    }
  }, [refresh])

  return { spools, trays, refresh }
}
