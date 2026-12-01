import { useCallback, useEffect, useRef, useState } from 'react'
import { listSpools, type Spool } from '../api/filament'
import { needsYouTopic, useFollowedRead } from './followedRead'

/**
 * #7167 — the spools that came out of a tray and whose home dry box waits for the person to say
 * which spool goes in (`GET /filament/spools?awaiting_home=true`). The shell reads them as one
 * more "Needs you" source (`needsYou.ts`); `components/filament/HomeReturnDialog.tsx` answers one.
 * The person always names the spool: nothing is chosen for them, the unloaded spool included.
 */

export const spoolCode = (spool: Pick<Spool, 'number'>) => `S-${spool.number}`

/** What the list, the toast and the notice call one waiting spool. */
export const homeReturnTitle = (spool: Pick<Spool, 'number'>) => `${spoolCode(spool)} came out of its tray. Which spool goes into its dry box?`

const TOPICS = [needsYouTopic('home_returns')]

/**
 * The waiting spools: read at once and on each `needs_you.changed` of the list, which
 * database triggers publish for the writes that change it (a 5 min read covers the rest) (`useFollowedRead`, #9258). A
 * failed read keeps the last answer; null until one answered.
 */
export function useHomeReturns(): { spools: Spool[] | null; refresh: () => void } {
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
    listSpools({ awaitingHome: true })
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
    return () => {
      live.current = false
    }
  }, [])
  useFollowedRead(refresh, TOPICS)

  return { spools, refresh }
}
