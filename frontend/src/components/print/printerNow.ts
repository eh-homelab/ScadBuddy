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

/**
 * What there is to say of a printer before a print, by the route the print takes. The
 * agent's `print_output` holds the same rule (`agent/src/tools/printerNow.ts`
 * `printerNowKind`), and `test-fixtures/print/printer-now-vectors.json` holds both to it.
 * `PrinterNowKind`, `printerNowKind` and `printerNowHolds` are copies of the agent's:
 * change both files together, and add the case to the vectors.
 */
export type PrinterNowKind =
  | 'lan_queues'
  | 'lan_refused'
  | 'lan_state_only'
  | 'bambuddy_queues'
  | 'lan_offline'
  | 'bambuddy_offline'
  | 'lan_queues_for_plate'
  | 'plate'
  | 'plate_unknown'

/** The fields of a card that the rule reads. */
export type PrinterNowFacts = Pick<PrinterNow, 'activity' | 'lan_print' | 'awaiting_plate_clear'>

/**
 * #10314 — which thing to say of `printer` for a print that goes over the LAN (`native`)
 * or through Bambuddy. Over the LAN it is the server's own answer (`PrinterNow.lan_print`,
 * `backend/scadbuddy/bambuddy/printers_now.py` `with_lan_print`): the run waits in
 * ScadBuddy's queue (#6871), or the printer refuses it when "Queue when the printer is
 * busy" is off. Through Bambuddy, Bambuddy's queue holds it. `plate` and `plate_unknown`
 * are a plate that waits to be cleared, or that ScadBuddy could not read (#3632), when
 * nothing else is said. `null` is nothing to say: an idle printer with a clear plate, or
 * a state ScadBuddy does not know.
 */
export function printerNowKind(native: boolean, printer: PrinterNowFacts): PrinterNowKind | null {
  const { activity } = printer
  if (activity === 'printing' || activity === 'paused') {
    if (!native) return 'bambuddy_queues'
    if (printer.lan_print === 'refused') return 'lan_refused'
    return printer.lan_print === 'queues' ? 'lan_queues' : 'lan_state_only'
  }
  if (activity === 'offline') return native ? 'lan_offline' : 'bambuddy_offline'
  if ((activity === 'finished' || activity === 'failed') && native && printer.lan_print === 'queues_for_plate') {
    return 'lan_queues_for_plate'
  }
  if (printer.awaiting_plate_clear === true) return 'plate'
  // Not known (#3632): `null` from the server; a card with no flag reads as clear.
  return printer.awaiting_plate_clear === null ? 'plate_unknown' : null
}

/** Whether a print sent now is held: the printer would refuse it. */
export function printerNowHolds(kind: PrinterNowKind | null): boolean {
  return kind === 'lan_refused'
}

/** A job's name as the sentence takes it; none says "a print". */
function job(printer: PrinterNow): string {
  return printer.job_name ? `“${printer.job_name}”` : 'a print'
}

const SAYS: Record<Exclude<PrinterNowKind, 'plate' | 'plate_unknown'>, { tone: PrinterNowView['tone']; says: string }> = {
  lan_queues: {
    tone: 'info',
    says: "Print puts this print in ScadBuddy's queue. It starts when that print has ended and someone says the plate is clear.",
  },
  lan_refused: {
    tone: 'warn',
    says: 'The printer refuses a new print while this one runs, and “Queue when the printer is busy” is off in Settings. Print is held until the printer has finished.',
  },
  // The server did not say what a print does now: only the state is said.
  lan_state_only: { tone: 'info', says: 'ScadBuddy reads the printer again when the print starts.' },
  bambuddy_queues: { tone: 'info', says: "Print adds this print to Bambuddy's queue. It starts after the print that runs now." },
  lan_offline: {
    tone: 'warn',
    says: 'ScadBuddy has no report from it. A print sent now fails unless the printer answers when the print starts.',
  },
  bambuddy_offline: { tone: 'info', says: "Print adds this print to Bambuddy's queue. It starts when the printer is back." },
  lan_queues_for_plate: {
    tone: 'info',
    says: "Print puts this print in ScadBuddy's queue. It starts when someone says the plate is clear.",
  },
}

/**
 * #10314 — what the dialog says of the printer the print goes to (`printerNowKind`), in
 * words. `null` when there is nothing to say, when the route is not known yet (#10288),
 * and for a plate that only needs clearing or checking: `PlateWarning` says that.
 */
export function printerNowView(route: PrintRoute | null, printer: PrinterNow | undefined): PrinterNowView | null {
  if (!printer || route === null) return null
  const kind = printerNowKind(route === 'native', printer)
  if (kind === null || kind === 'plate' || kind === 'plate_unknown') return null
  const { name, activity } = printer
  const working = activity === 'printing' || activity === 'paused'
  const title = working
    ? activity === 'paused'
      ? `${name} is paused on ${job(printer)}.`
      : `${name} is printing ${job(printer)}.`
    : activity === 'offline'
      ? `${name} is offline.`
      : `${name} holds a ${activity} print.`
  return { ...SAYS[kind], title, holds: printerNowHolds(kind), working }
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
