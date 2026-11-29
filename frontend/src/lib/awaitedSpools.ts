import { useCallback, useEffect, useRef, useState } from 'react'
import { ATTENTION_POLL_MS } from '../agent/attention'
import { listSpools, type Spool } from '../api/filament'
import { spoolCode } from './homeReturns'

/**
 * #8683 — the spools a native print run waits for (`GET /filament/spools?awaited=true`): its
 * plan forces the colour match and no tray of its printer holds the spool yet. The shell reads
 * them as one more "Needs you" source (`needsYou.ts`). Loading the spool into a tray of that
 * printer answers it: the run starts on its own. The run's strip (`LanRunControls`) names the
 * printer and can stop it.
 */

/** What the list, the toast and the notice call one awaited spool. */
export const awaitedSpoolTitle = (spool: Pick<Spool, 'number'>) => `A print waits for ${spoolCode(spool)} to be loaded`

/**
 * The awaited spools: read at once, every `ATTENTION_POLL_MS` (as the home returns are), and
 * when the tab comes back into view. A failed read keeps the last answer; null until one answered.
 */
export function useAwaitedSpools(): { spools: Spool[] | null; refresh: () => void } {
  const [spools, setSpools] = useState<Spool[] | null>(null)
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
    listSpools({ awaited: true })
      .then(
        (next) => {
          if (live.current) setSpools(next)
        },
        () => {},
      )
      .finally(() => {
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

  return { spools, refresh }
}
