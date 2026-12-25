import { useEffect } from 'react'
import { Link, useNavigate } from 'react-router'
import { Gooey, wasmTransport } from '@wonderforgelabs/gooey-react'
import { printerCardPath } from '../components/printers/printerCardPath'
import { OPEN_PRINTER, PRINTERS_NEWS } from '../gooey/events'
import '../gooey/gooey.css'
import { program } from '../gooey/program'
import { useSubscription } from '../lib/realtime'

const transport = wasmTransport({ surface: 'printers', program })

/**
 * #11784 — what each printer is doing, as ScadBuddy's first Gooey page. The page itself is
 * markup and Go (`tools/go/gooeypages/printers`): it runs in this tab as WebAssembly, reads
 * `GET /print/printers/now` by itself, and `Gooey` draws it. This component gives it the two
 * things it cannot do there: the `printers` topic of the tab's one realtime socket, and the
 * way to a printer's own page.
 */
export function PrinterStatusPage() {
  const navigate = useNavigate()
  useSubscription('printers', (signal) => {
    if (signal !== 'resync' && (signal.kind === 'printer.report' || signal.kind === 'printer.changed')) {
      window.dispatchEvent(new Event(PRINTERS_NEWS))
    }
  })
  useEffect(() => {
    const open = (event: Event) => {
      const { detail } = event as CustomEvent<unknown>
      if (typeof detail === 'string') void navigate(printerCardPath(detail))
    }
    window.addEventListener(OPEN_PRINTER, open)
    return () => window.removeEventListener(OPEN_PRINTER, open)
  }, [navigate])
  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-page px-4 py-6">
        <header className="mb-5 flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
          <div>
            <h1 className="text-lg font-semibold tracking-tight">Printer status</h1>
            <p className="mt-0.5 text-[13px] text-subtle">What each printer is doing now.</p>
          </div>
          <Link to="/printers" className="text-[13px] font-medium text-primary underline-offset-4 hover:underline">
            Cameras and filament
          </Link>
        </header>
        <div className="max-w-2xl">
          <Gooey transport={transport} client="scadbuddy-web" />
        </div>
      </div>
    </div>
  )
}
