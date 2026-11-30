import { useCallback, useEffect, useRef, useState } from 'react'
import { api, ApiError } from '../../api/client'
import type { AmsView } from '../../api/types'
import { useSubscription } from '../../lib/realtime'
import { NOW_POLL_MS, NOW_SIGNAL_MS } from '../prints/NowPrinting'

export type AmsRead =
  | { state: 'loading' }
  | { state: 'ready'; view: AmsView }
  | { state: 'no-lan'; detail: string }
  | { state: 'failed'; detail: string }

export interface PrinterAms {
  read: AmsRead
  /** Reads again in the background. */
  refresh: () => void
  /** Shows `view` at once; a read that started before this call does not land. Then reads again. */
  wrote: (view: AmsView) => void
}

/**
 * #8948 — one printer's AMS, from its stored LAN report (`GET /printers/{id}/ams`). It reads on
 * mount, on a `printer.report` or `printer.changed` of this printer (no sooner than
 * `NOW_SIGNAL_MS` after the last read, as `usePrintersNow` does), on a `resync`, when the tab
 * shows again, and every `NOW_POLL_MS` while shown. Each read carries a generation: only the
 * newest read lands, and `wrote` raises it, so an older answer never replaces a write's view.
 */
export function usePrinterAms(printerId: string): PrinterAms {
  const [read, setRead] = useState<AmsRead>({ state: 'loading' })
  const generation = useRef(0)
  const readNow = useRef<() => void>(() => undefined)
  const signalled = useRef<() => void>(() => undefined)

  // A `resync` follows a dropped socket: read at once. Another kind, or another printer's
  // event, is no news here.
  useSubscription('printers', (signal) => {
    if (signal === 'resync') {
      readNow.current()
    } else if (
      (signal.kind === 'printer.report' || signal.kind === 'printer.changed') &&
      signal.data.printer_id === printerId
    ) {
      signalled.current()
    }
  })

  useEffect(() => {
    let live = true
    /** When the last read started, whatever started it: a signal waits `NOW_SIGNAL_MS` from it. */
    let lastRead = -Infinity
    const readOnce = () => {
      if (document.hidden) return
      lastRead = Date.now()
      const mine = ++generation.current
      const current = () => live && mine === generation.current
      api
        .printerAms(printerId)
        .then((view) => {
          if (current()) setRead({ state: 'ready', view })
        })
        .catch((cause: unknown) => {
          if (!current()) return
          if (cause instanceof ApiError) {
            setRead(
              cause.status === 409 && cause.problem.code === 'not_lan_linked'
                ? { state: 'no-lan', detail: cause.detail }
                : { state: 'failed', detail: cause.detail },
            )
          } else {
            setRead({ state: 'failed', detail: "The printer's AMS could not be read." })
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
      generation.current += 1
      clearInterval(timer)
      clearTimeout(pending)
      readNow.current = () => undefined
      signalled.current = () => undefined
      document.removeEventListener('visibilitychange', readOnce)
    }
  }, [printerId])

  const refresh = useCallback(() => readNow.current(), [])
  const wrote = useCallback((view: AmsView) => {
    generation.current += 1
    setRead({ state: 'ready', view })
    readNow.current()
  }, [])

  return { read, refresh, wrote }
}
