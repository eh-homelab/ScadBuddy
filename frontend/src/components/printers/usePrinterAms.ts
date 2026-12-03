import { useCallback, useEffect, useRef, useState } from 'react'
import { api, ApiError } from '../../api/client'
import type { AmsView } from '../../api/types'
import { useSubscription } from '../../lib/realtime'
import { NOW_POLL_MS, NOW_SIGNAL_MS } from '../prints/NowPrinting'

export type AmsRead =
  | { state: 'loading' }
  | { state: 'ready'; view: AmsView }
  | { state: 'no-lan'; detail: string }
  /** `view` is the last good read, if any: a card keeps its swatches beside the alert. */
  | { state: 'failed'; detail: string; view?: AmsView }

/** A write's view, or how to build it on the newest view the hook holds (none before a read landed). */
export type WrittenView = AmsView | ((latest: AmsView | undefined) => AmsView)

export interface PrinterAms {
  read: AmsRead
  /** Reads again in the background. */
  refresh: () => void
  /** Shows the written view at once; a read that started before this call does not land. Then reads again. */
  wrote: (written: WrittenView) => void
}

/**
 * #8948 — one printer's AMS, from its stored LAN report (`GET /printers/{id}/ams`). It reads on
 * mount, on a `printer.report` or `printer.changed` of this printer (no sooner than
 * `NOW_SIGNAL_MS` after the last read, as `usePrintersNow` does), when the tab shows again,
 * and every `NOW_POLL_MS` while shown. Reads are numbered. An answer is dropped when its read
 * is older than the last write or older than the last read that landed, so an older answer
 * never replaces a write's view, and a slow read still lands when no newer one has.
 * It answers `loading` while its state belongs to another printer.
 */
export function usePrinterAms(printerId: string): PrinterAms {
  const [held, setHeld] = useState<{ id: string; read: AmsRead }>({ id: printerId, read: { state: 'loading' } })
  /** The number of the newest read started. */
  const issued = useRef(0)
  /** Reads numbered up to this started before the last write. */
  const written = useRef(0)
  /** The number of the newest read that landed. */
  const landed = useRef(0)
  const lastView = useRef<AmsView | undefined>(undefined)
  const readNow = useRef<() => void>(() => undefined)
  const signalled = useRef<() => void>(() => undefined)

  // A `resync` (the subscription confirmed, or the socket back) is no news here: the poll and
  // the visibility read cover what a dropped socket missed. Another kind, or another printer's
  // event, is no news either.
  useSubscription('printers', (signal) => {
    if (
      signal !== 'resync' &&
      (signal.kind === 'printer.report' || signal.kind === 'printer.changed') &&
      signal.data.printer_id === printerId
    ) {
      signalled.current()
    }
  })

  useEffect(() => {
    let live = true
    lastView.current = undefined
    /** When the last read started, whatever started it: a signal waits `NOW_SIGNAL_MS` from it. */
    let lastRead = -Infinity
    const readOnce = () => {
      if (document.hidden) return
      lastRead = Date.now()
      const mine = ++issued.current
      /** Lands the answer unless an older read than a write, or than a read that landed. */
      const land = (next: AmsRead) => {
        if (!live || mine <= written.current || mine < landed.current) return
        landed.current = mine
        if (next.state === 'ready') lastView.current = next.view
        setHeld({ id: printerId, read: next })
      }
      api
        .printerAms(printerId)
        .then((view) => land({ state: 'ready', view }))
        .catch((cause: unknown) => {
          if (cause instanceof ApiError) {
            land(
              cause.status === 409 && cause.problem.code === 'not_lan_linked'
                ? { state: 'no-lan', detail: cause.detail }
                : { state: 'failed', detail: cause.detail, view: lastView.current },
            )
          } else {
            land({ state: 'failed', detail: "The printer's AMS could not be read.", view: lastView.current })
          }
        })
    }
    let pending: ReturnType<typeof setTimeout> | undefined
    readNow.current = readOnce
    signalled.current = () => {
      if (pending !== undefined) return
      pending = setTimeout(
        () => {
          pending = undefined
          readOnce()
        },
        Math.max(0, lastRead + NOW_SIGNAL_MS - Date.now()),
      )
    }
    readOnce()
    const timer = setInterval(readOnce, NOW_POLL_MS)
    document.addEventListener('visibilitychange', readOnce)
    return () => {
      live = false
      clearInterval(timer)
      clearTimeout(pending)
      readNow.current = () => undefined
      signalled.current = () => undefined
      document.removeEventListener('visibilitychange', readOnce)
    }
  }, [printerId])

  const refresh = useCallback(() => readNow.current(), [])
  const wrote = useCallback((next: WrittenView) => {
    const view = typeof next === 'function' ? next(lastView.current) : next
    written.current = issued.current
    lastView.current = view
    setHeld({ id: printerId, read: { state: 'ready', view } })
    readNow.current()
  }, [printerId])

  const read: AmsRead = held.id === printerId ? held.read : { state: 'loading' }
  return { read, refresh, wrote }
}
