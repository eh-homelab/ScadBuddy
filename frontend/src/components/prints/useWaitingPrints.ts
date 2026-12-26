import { useCallback, useEffect, useRef, useState } from 'react'
import { api, ApiError } from '../../api/client'
import type { WaitingPrint } from '../../api/types'
import { useFollowedRead } from '../../lib/followedRead'

/** Moves a waiting print among its printer's: -1 starts it earlier, 1 later. */
export type MoveWaiting = (print: WaitingPrint, by: -1 | 1) => Promise<void>

/** The realtime topic every print run's change is published on (`print.run`). */
const TOPICS = ['print-runs']

/**
 * #11777 — ScadBuddy's own prints that wait to start (`GET /print/runs/waiting`), for
 * History's Happening part: read at once and on each print run's change. The read asks
 * neither Bambuddy nor a printer, so it does not wait for "Show Bambuddy's queue". A failed
 * read keeps the last answer and says so in `error`.
 *
 * #11779 — `move` puts a print one place earlier (-1) or later (1) among its printer's, and
 * rejects when the change was not saved.
 */
export function useWaitingPrints(): { prints: WaitingPrint[]; error: string | null; move: MoveWaiting } {
  const [prints, setPrints] = useState<WaitingPrint[]>([])
  const [error, setError] = useState<string | null>(null)
  const live = useRef(true)
  const sent = useRef(0)
  useEffect(() => {
    live.current = true
    return () => {
      live.current = false
    }
  }, [])
  const read = useCallback(() => {
    const mine = ++sent.current
    api.listWaitingPrints().then(
      (next) => {
        if (!live.current || mine !== sent.current) return
        setPrints(next)
        setError(null)
      },
      (cause: unknown) => {
        if (!live.current || mine !== sent.current) return
        setError(cause instanceof ApiError ? cause.detail : 'the read failed')
      },
    )
  }, [])
  useFollowedRead(read, TOPICS)
  const move = useCallback<MoveWaiting>(
    async (print, by) => {
      if (print.printer === null) return
      const ids = prints.filter((one) => one.printer === print.printer).map((one) => one.control.run_id)
      const at = ids.indexOf(print.control.run_id)
      const other = ids[at + by]
      if (at < 0 || other === undefined) return
      ids[at + by] = print.control.run_id
      ids[at] = other
      const next = await api.orderWaitingPrints(print.printer, ids)
      if (!live.current) return
      // A read sent before the change would put the old order back.
      sent.current += 1
      setPrints(next)
      setError(null)
    },
    [prints],
  )
  return { prints, error, move }
}
