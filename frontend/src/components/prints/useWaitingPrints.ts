import { useCallback, useEffect, useRef, useState } from 'react'
import { api, ApiError } from '../../api/client'
import type { WaitingPrint } from '../../api/types'
import { useFollowedRead } from '../../lib/followedRead'

/** The realtime topic every print run's change is published on (`print.run`). */
const TOPICS = ['print-runs']

/**
 * #11777 — ScadBuddy's own prints that wait to start (`GET /print/runs/waiting`), for
 * History's Happening part: read at once and on each print run's change. The read asks
 * neither Bambuddy nor a printer, so it does not wait for "Show Bambuddy's queue". A failed
 * read keeps the last answer and says so in `error`.
 */
export function useWaitingPrints(): { prints: WaitingPrint[]; error: string | null } {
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
  return { prints, error }
}
