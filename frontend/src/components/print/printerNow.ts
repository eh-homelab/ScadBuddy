import type { PrinterNow } from '../../api/types'
import type { PrintRoute } from '../../lib/printRoute'
import { usePrintersNow } from '../printers/usePrintersNow'

/** What the dialog says of the chosen printer's state, and whether it holds Print. */
export interface PrinterNowView {
  /** `warn` for a print that fails or is refused now; `info` for one that waits its turn. */
  tone: 'info' | 'warn'
  /** What the printer does now: "H2C is printing “Bracket”." */
  title: string
  /** What Print does while it does that. */
  says: string
  /** Print is held: a print sent now is refused by the printer. */
  holds: boolean
  /** The printer runs a job: its progress is shown. */
  working: boolean
}

/** A job's name as the sentence takes it; none says "a print". */
function job(printer: PrinterNow): string {
  return printer.job_name ? `“${printer.job_name}”` : 'a print'
}

/**
 * #10314 — what the dialog says of the printer the print goes to, by the route the print
 * takes and by what a print sent now does there. Over the LAN that is the server's own
 * answer (`PrinterNow.lan_print`, `backend/scadbuddy/bambuddy/printers_now.py`
 * `with_lan_print`): the run waits in ScadBuddy's queue (#6871), or the printer refuses
 * it when "Queue when the printer is busy" is off. Through Bambuddy, Bambuddy's queue
 * holds it. `null` when there is nothing to say: an idle printer, a state ScadBuddy
 * does not know, a route not known yet (#10288), or a plate that only needs clearing
 * (`PlateWarning` says that).
 */
export function printerNowView(route: PrintRoute | null, printer: PrinterNow | undefined): PrinterNowView | null {
  if (!printer || route === null) return null
  const { name, activity } = printer
  if (activity === 'printing' || activity === 'paused') {
    const title = activity === 'paused' ? `${name} is paused on ${job(printer)}.` : `${name} is printing ${job(printer)}.`
    if (route === 'bambuddy') {
      return { tone: 'info', title, says: "Print adds this print to Bambuddy's queue. It starts after the print that runs now.", holds: false, working: true }
    }
    if (printer.lan_print === 'refused') {
      return {
        tone: 'warn',
        title,
        says: 'The printer refuses a new print while this one runs, and “Queue when the printer is busy” is off in Settings. Print is held until the printer has finished.',
        holds: true,
        working: true,
      }
    }
    if (printer.lan_print === 'queues') {
      return {
        tone: 'info',
        title,
        says: "Print puts this print in ScadBuddy's queue. It starts when that print has ended and someone says the plate is clear.",
        holds: false,
        working: true,
      }
    }
    // The server did not say what a print does now: only the state is said.
    return { tone: 'info', title, says: 'ScadBuddy reads the printer again when the print starts.', holds: false, working: true }
  }
  if (activity === 'offline') {
    const title = `${name} is offline.`
    return route === 'bambuddy'
      ? { tone: 'info', title, says: "Print adds this print to Bambuddy's queue. It starts when the printer is back.", holds: false, working: false }
      : {
          tone: 'warn',
          title,
          says: 'ScadBuddy has no report from it. A print sent now fails unless the printer answers when the print starts.',
          holds: false,
          working: false,
        }
  }
  if ((activity === 'finished' || activity === 'failed') && route === 'native' && printer.lan_print === 'queues_for_plate') {
    return {
      tone: 'info',
      title: `${name} holds a ${activity} print.`,
      says: "Print puts this print in ScadBuddy's queue. It starts when someone says the plate is clear.",
      holds: false,
      working: false,
    }
  }
  return null
}

/**
 * The printer the dialog prints on, as the Printers page reads it (`usePrintersNow`:
 * `GET /print/printers/now`, read again on the realtime `printers` topic and on a
 * timer). The printer is its registry row (#9476: a LAN-only one links no Bambuddy
 * printer), else the Bambuddy printer's id. `undefined` while `enabled` is false, until
 * the first read answers, and for a printer the read does not list.
 */
export function usePrinterNow(enabled: boolean, registryPrinter: string | null, printerId: number | null): PrinterNow | undefined {
  const { cards } = usePrintersNow(enabled)
  if (!enabled || cards === null) return undefined
  if (registryPrinter === null && printerId === null) return undefined
  return cards.find((card) => (registryPrinter !== null ? card.printer.id === registryPrinter : card.printer.printer_id === printerId))
    ?.printer
}
