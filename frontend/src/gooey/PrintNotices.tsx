import { useMemo } from 'react'
import { Gooey, wasmTransport } from '@wonderforgelabs/gooey-react'
import './gooey.css'
import { program } from './program'
import { usePrinterEvents } from './usePrinterEvents'

/**
 * #11910 — what each printer has to say to a person who does not look at it: a print that runs, one
 * that stopped or finished, a plate to clear. Which printers, and the words, are Go
 * (`tools/go/gooeypages/printers/notice.go`), which core runs too for the phone's notifications.
 * It draws nothing when no printer has anything to say.
 */
export function PrintNotices({ onLeave }: { onLeave: () => void }) {
  const transport = useMemo(() => wasmTransport({ surface: 'print-notices', program }), [])
  usePrinterEvents(onLeave)
  return (
    <div className="print-notices max-h-[min(20rem,50dvh)] overflow-y-auto px-2 py-1">
      <Gooey transport={transport} client="scadbuddy-web" />
    </div>
  )
}
