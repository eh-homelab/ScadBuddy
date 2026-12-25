import { useCallback, useEffect, useRef, useState } from 'react'
import { listAwaitedTrays, listSpools, type AwaitedTray, type Spool } from '../api/filament'
import { useFollowedRead } from './followedRead'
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

/** #11778 — the print that waits, as a notice starts: "“Name tag” on Garage", or "A print" with no name known. */
function waitingPrint(name: string | null | undefined, printer?: string | null): string {
  return `${name ? `“${name}”` : 'A print'}${printer ? ` on ${printer}` : ''}`
}

/**
 * What the list, the toast and the notice call one awaited spool: "“Name tag” on Garage waits
 * for S-7 to be loaded". The first run to wait is named, and the others are counted.
 */
export function awaitedSpoolTitle(spool: Pick<Spool, 'number' | 'awaited_by'>): string {
  const [first, ...others] = spool.awaited_by ?? []
  const who = waitingPrint(first?.print_name, first?.printer_name)
  const more = others.length === 0 ? '' : ` and ${others.length} more ${others.length === 1 ? 'print' : 'prints'}`
  return `${who}${more} ${others.length === 0 ? 'waits' : 'wait'} for ${spoolCode(spool)} to be loaded`
}

/** "left" or "right": the AMS side a tray wait names (`AwaitedTray.side`). */
export const sideWord = (side: AwaitedTray['side']) => (side === 'L' ? 'left' : side === 'R' ? 'right' : null)

/** Where the filament of a tray wait goes, as a person reads it: "the left AMS of H2C". */
export function trayWaitPlace(tray: Pick<AwaitedTray, 'side' | 'printer_name'>): string {
  const printer = tray.printer_name ?? 'the printer'
  const side = sideWord(tray.side)
  return side ? `the ${side} AMS of ${printer}` : printer
}

/** What the list, the toast and the notice call one tray wait: "“Name tag” waits for PLA red in the left AMS of H2C". */
export const awaitedTrayTitle = (tray: Pick<AwaitedTray, 'label' | 'side' | 'printer_name' | 'print_name'>) =>
  `${waitingPrint(tray.print_name)} waits for ${tray.label || 'a filament'} in ${trayWaitPlace(tray)}`

/**
 * The realtime topic every print run's change is published on: a run's wait starts and ends
 * with a write of its row (`print.run`).
 */
const PRINT_RUNS_TOPICS = ['print-runs']

/**
 * The awaited spools and tray colours: read at once and on each print run's change
 * (`useFollowedRead`, #9258). A failed read keeps the last answer. Each
 * list is null until its own read answered: the shell takes the spools as source `awaited` and
 * the trays as source `awaited-trays` (#8995), and each source is known once its own read
 * answered. So the tray waits toast while the spools read fails, and a spools read that answers
 * later does not announce a spool that already waited.
 */
export function useAwaitedSpools(): { spools: Spool[] | null; trays: AwaitedTray[] | null; refresh: () => void } {
  const [spools, setSpools] = useState<Spool[] | null>(null)
  // Null until a read answered: a server without the route (a rollout) lists no tray wait.
  const [trays, setTrays] = useState<AwaitedTray[] | null>(null)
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
    // Both answers land in one render. Each sets only its own list: a failed read sets nothing.
    void Promise.all([spoolsRead, traysRead]).then(([nextSpools, nextTrays]) => {
      if (!live.current) return
      if (nextSpools !== undefined) setSpools(nextSpools)
      if (nextTrays !== undefined) setTrays(nextTrays)
    }).finally(() => {
      inflight.current = false
      if (again.current && live.current) read()
    })
  }, [])

  useEffect(() => {
    live.current = true
    return () => {
      live.current = false
    }
  }, [])
  useFollowedRead(refresh, PRINT_RUNS_TOPICS)

  return { spools, trays, refresh }
}
