import { useEffect, useRef, useState } from 'react'
import { api, ApiError } from '../../api/client'
import { useSubscription } from '../../lib/realtime'
import { mergeCards, type NowCard } from '../prints/nowCards'

/** How often the printers are read while the page is visible: the fallback when no
 * `printers` signal comes (realtime down, or a printer only Bambuddy knows). */
export const NOW_POLL_MS = 15_000
/** The least time between two reads the `printers` topic starts: a LAN printer's watch
 * announces about once a second while it prints (`printers/watch.py`), and every read asks
 * Bambuddy about each of its printers. */
export const NOW_SIGNAL_MS = 2_000

/** What {@link usePrintersNow} gives: the cards as last read, and the last read's error. */
export interface PrintersNowState {
  /** `null` until the first read answers. */
  cards: NowCard[] | null
  error: string | null
}

/**
 * #977 — what each printer is doing now, whoever started the job: a print ScadBuddy
 * queued, one from Bambuddy's library, or one started on the printer. Read every
 * `NOW_POLL_MS` while the page is visible, and at once when it becomes visible again,
 * and (#3823) on a printer's report or change on the `printers` topic, no sooner than
 * `NOW_SIGNAL_MS` after the last read of any kind. #3745 — one read for the whole
 * History page: the list shows the printers' jobs. With `enabled` false it reads nothing
 * and has no cards (#10314: the print dialog reads only while it is open).
 */
export function usePrintersNow(enabled = true): PrintersNowState {
  const [cards, setCards] = useState<NowCard[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const signalled = useRef<() => void>(() => undefined)
  // A `resync` (the subscription confirmed, or the socket back) is no news here: the
  // poll and the visibility read cover what a dropped socket missed.
  // Only a printer's own events are news here (#4340 review M5).
  useSubscription(enabled ? 'printers' : undefined, (signal) => {
    if (signal !== 'resync' && (signal.kind === 'printer.report' || signal.kind === 'printer.changed')) {
      signalled.current()
    }
  })

  useEffect(() => {
    if (!enabled) {
      // Nothing is read, and what was read is not shown as current when it is enabled again.
      setCards(null)
      setError(null)
      return
    }
    let live = true
    // A timer read and a visibility read can overlap; only the newest one may land.
    let sent = 0
    /** When the last read started, whatever started it: a signal waits `NOW_SIGNAL_MS` from it. */
    let lastRead = -Infinity
    const read = () => {
      if (document.hidden) return
      lastRead = Date.now()
      const mine = ++sent
      const current = () => live && mine === sent
      api
        .getPrintersNow()
        .then((now) => {
          if (!current()) return
          setCards((previous) => mergeCards(previous, now.printers ?? [], Date.now()))
          setError(null)
        })
        .catch((cause: unknown) => {
          if (!current()) return
          const why = cause instanceof ApiError ? cause.detail : 'The printers could not be read.'
          setError(why)
          setCards((previous) => previous && previous.map((card) => ({ ...card, stale: card.stale ?? why })))
        })
    }
    let pending: ReturnType<typeof setTimeout> | undefined
    signalled.current = () => {
      if (pending !== undefined) return
      pending = setTimeout(() => {
        pending = undefined
        read()
      }, Math.max(0, lastRead + NOW_SIGNAL_MS - Date.now()))
    }
    read()
    const timer = setInterval(read, NOW_POLL_MS)
    document.addEventListener('visibilitychange', read)
    return () => {
      live = false
      clearInterval(timer)
      clearTimeout(pending)
      signalled.current = () => undefined
      document.removeEventListener('visibilitychange', read)
    }
  }, [enabled])

  return { cards, error }
}
