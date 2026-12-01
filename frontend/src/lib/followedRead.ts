import { useEffect, useRef } from 'react'
import { getRealtime, type RealtimeSignal } from './realtime'

/**
 * #9258 — when a "Needs you" source reads again: on a signal of one of its realtime topics, not
 * on a timer.
 *
 * - A signal (an event, or the `'resync'` of a subscription's confirmation or of lost events)
 *   reads after `SIGNAL_DEBOUNCE_MS`; an event also no sooner than `minGapMs` after the last read.
 * - At mount it reads at once, unless the socket is open: then the subscription's confirmation
 *   (`RealtimeClient.willResync`) is the first read.
 * - A hidden tab reads nothing. A signal it hears marks the source stale, and the tab reads
 *   once when it is shown again.
 * - A shown tab reads once more each `FALLBACK_MS` (for a frame the socket missed), and each
 *   `UNAVAILABLE_POLL_MS` while the socket is `unavailable`.
 */

/** How long a burst of signals is merged into one read. */
export const SIGNAL_DEBOUNCE_MS = 500
/** The slow read of a shown tab, for a frame the socket missed. */
export const FALLBACK_MS = 5 * 60_000
/** How often a shown tab reads while the realtime socket is unavailable. */
export const UNAVAILABLE_POLL_MS = 15_000

const shown = () => document.visibilityState !== 'hidden'

export interface FollowedReadOptions {
  /** The least time from one read to the next a signal starts, for a topic that is often busy. */
  minGapMs?: number
}

/**
 * Calls `read` once at mount and then as the module comment says. `read` must not throw, and is
 * called at most once per trigger: it guards its own overlapping reads. `topics` is compared by
 * value.
 */
export function useFollowedRead(read: () => void, topics: readonly string[], options: FollowedReadOptions = {}): void {
  const latest = useRef(read)
  useEffect(() => {
    latest.current = read
  })
  const minGapMs = options.minGapMs ?? 0
  const key = topics.join('\n')

  useEffect(() => {
    const realtime = getRealtime()
    let last = 0
    let stale = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const now = () => Date.now()
    const run = () => {
      clearTimeout(timer)
      timer = undefined
      stale = false
      last = now()
      latest.current()
    }
    const signal = (heard: RealtimeSignal) => {
      if (!shown()) {
        stale = true
        return
      }
      if (timer !== undefined) return
      const gap = heard === 'resync' ? 0 : minGapMs
      timer = setTimeout(run, Math.max(SIGNAL_DEBOUNCE_MS, last + gap - now()))
    }
    if (key !== '' && realtime.willResync) last = now()
    else run()
    const stops = key === '' ? [] : key.split('\n').map((topic) => realtime.subscribe(topic, signal))
    const onVisible = () => {
      if (shown() && (stale || now() - last >= FALLBACK_MS)) run()
    }
    document.addEventListener('visibilitychange', onVisible)
    const tick = setInterval(() => {
      if (!shown()) return
      const due = realtime.status === 'unavailable' ? UNAVAILABLE_POLL_MS : FALLBACK_MS
      if (now() - last >= due) run()
    }, UNAVAILABLE_POLL_MS)
    return () => {
      for (const stop of stops) stop()
      clearTimeout(timer)
      clearInterval(tick)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [key, minGapMs])
}

/**
 * The topic of every printer's change: `printer.report` is published when a report changes what a
 * card shows, its trays among them, and also on each layer of a print.
 */
export const PRINTER_TOPICS = ['printers']
/** The least time between two reads a printer's change starts, since prints change it often. */
export const PRINTER_READ_GAP_MS = 15_000
