import { useEffect } from 'react'
import { useNavigate } from 'react-router'
import { printerCardPath } from '../components/printers/printerCardPath'
import { useSubscription } from '../lib/realtime'
import { useLatest } from '../lib/useLatest'
import { OPEN_PRINTER, PRINTERS_NEWS } from './events'

/** The taps that were gone to: each page of printers there hears each of them, and only the first goes. */
const gone = new WeakSet<Event>()
/** The signals that the program was told of: its open pages all hear the one window event. */
const told = new WeakSet<object>()

/**
 * What the Gooey program cannot do for a page over the printers: hear the `printers` topic of the
 * tab's one realtime socket, and go to a printer's own page. `onOpen` runs as it goes there.
 */
export function usePrinterEvents(onOpen?: () => void) {
  const navigate = useNavigate()
  const left = useLatest(onOpen)
  useSubscription('printers', (signal) => {
    if (signal === 'resync' || (signal.kind !== 'printer.report' && signal.kind !== 'printer.changed')) return
    // The status page and the bell's list each get the signal: a second event would be a second read.
    if (told.has(signal)) return
    told.add(signal)
    window.dispatchEvent(new Event(PRINTERS_NEWS))
  })
  useEffect(() => {
    const open = (event: Event) => {
      const { detail } = event as CustomEvent<unknown>
      if (typeof detail !== 'string') return
      left.current?.()
      // The status page and the bell's list may both be there: one of them goes.
      if (gone.has(event)) return
      gone.add(event)
      void navigate(printerCardPath(detail))
    }
    window.addEventListener(OPEN_PRINTER, open)
    return () => window.removeEventListener(OPEN_PRINTER, open)
  }, [navigate, left])
}
