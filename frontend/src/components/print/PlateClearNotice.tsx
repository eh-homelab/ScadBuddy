import { useEffect, useState } from 'react'
import { api } from '../../api/client'
import type { PrinterNow } from '../../api/types'
import { PlateWarning } from '../prints/PlateWarning'

/**
 * #3632 — the Printers page's "clear the plate" for the printer this dialog prints on,
 * where the next print is started. The printer is its registry row (#9476: a LAN-only
 * one links no Bambuddy printer), else the Bambuddy printer's id. Read once per printer;
 * a read that fails says nothing here, since /printers is where the printers' state is
 * followed.
 */
export function PlateClearNotice({
  registryPrinter,
  printerId,
}: {
  registryPrinter: string | null
  printerId: number | null
}) {
  const key = `${registryPrinter ?? ''}|${printerId ?? ''}`
  // Keyed by the printer it was read for, so a switch never shows the last one's plate.
  const [read, setRead] = useState<{ key: string; printer: PrinterNow | undefined } | null>(null)
  useEffect(() => {
    let live = true
    api
      .getPrintersNow()
      .then((now) => {
        const printer = now.printers?.find((entry) =>
          registryPrinter !== null ? entry.id === registryPrinter : entry.printer_id === printerId,
        )
        if (live) setRead({ key, printer })
      })
      .catch(() => {})
    return () => {
      live = false
    }
  }, [key, registryPrinter, printerId])
  const printer = read?.key === key ? read.printer : undefined
  if (!printer) return null
  return <PlateWarning printer={printer} className="" testId="print-plate-warning" />
}
