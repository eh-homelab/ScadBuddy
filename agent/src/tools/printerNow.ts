import type { components } from '../api/schema.js'

type PrinterNow = components['schemas']['PrinterNow']

/** What print_output says of the printer a print goes to (#10314). */
export interface PrinterNowNote {
  activity: PrinterNow['activity']
  job_name: string | null
  /** Percent, 0-100. */
  progress: number | null
  remaining_minutes: number | null
  /** What the printer does now and what the print does meanwhile, in the print dialog's words. */
  note: string
  /** The printer would refuse the print now, so print_output starts none. */
  refused: boolean
}

/**
 * What there is to say of a printer before a print, by the route the print takes. The
 * print dialog holds the same rule (`frontend/src/components/print/printerNow.ts`
 * `printerNowKind`), and `test-fixtures/print/printer-now-vectors.json` holds both to it.
 * `PrinterNowKind`, `printerNowKind` and `printerNowHolds` are copies of the dialog's:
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
 * `backend/scadbuddy/bambuddy/printers_now.py` `with_lan_print`); through Bambuddy,
 * Bambuddy's queue holds the print. `plate` and `plate_unknown` are a plate that waits to
 * be cleared, or that ScadBuddy could not read, when nothing else is said. `null` is
 * nothing to say: an idle printer with a clear plate, or a state ScadBuddy does not know.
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
  // Not known: `null` from the server; a card with no flag reads as clear.
  return printer.awaiting_plate_clear === null ? 'plate_unknown' : null
}

/** Whether a print sent now is held: the printer would refuse it. */
export function printerNowHolds(kind: PrinterNowKind | null): boolean {
  return kind === 'lan_refused'
}

function job(printer: PrinterNow): string {
  return printer.job_name ? `"${printer.job_name}"` : 'a print'
}

function left(printer: PrinterNow): string {
  const parts = [
    printer.progress == null ? null : `${Math.round(printer.progress)} % done`,
    printer.remaining_minutes == null || printer.remaining_minutes <= 0 ? null : `${printer.remaining_minutes} min left`,
  ].filter((part) => part !== null)
  return parts.length ? ` (${parts.join(', ')})` : ''
}

/**
 * #10314 — what a print sent to `printer` now does (`printerNowKind`), in words, as the
 * print dialog says it before Print. `native` is whether the run goes over the LAN.
 * `null` when there is nothing to say.
 */
export function printerNowNote(native: boolean, printer: PrinterNow): PrinterNowNote | null {
  const kind = printerNowKind(native, printer)
  if (kind === null) return null
  const { name, activity } = printer
  /** What a printer that prints or is paused does: only the kinds of such a printer say it. */
  const doing = () => `${name} is ${activity === 'paused' ? 'paused on' : 'printing'} ${job(printer)}${left(printer)}.`
  const notes: Record<PrinterNowKind, () => string> = {
    bambuddy_queues: () => `${doing()} This print goes into Bambuddy's queue and starts after the print that runs now.`,
    lan_refused: () =>
      `${doing()} The printer refuses a new print while this one runs, and "Queue when the printer is busy" ` +
      '(`lan_queue_when_busy`) is off in Settings, so no print was started. Call print_output again when the ' +
      'printer has finished (get_printers_now), or turn the setting on to queue it.',
    lan_queues: () =>
      `${doing()} This print waits in ScadBuddy's queue. It starts when that print has ended and someone says ` +
      'the plate is clear (confirm_plate_clear).',
    lan_state_only: () => `${doing()} ScadBuddy reads the printer again when the print starts.`,
    lan_offline: () => `${name} is offline: ScadBuddy has no report from it. The print fails unless the printer answers when the print starts.`,
    bambuddy_offline: () => `${name} is offline. This print goes into Bambuddy's queue and starts when the printer is back.`,
    lan_queues_for_plate: () =>
      `${name} holds a ${activity} print. This print waits in ScadBuddy's queue. It starts when someone says the ` +
      'plate is clear (confirm_plate_clear).',
    plate: () => `Clear the plate of ${name} before the next print starts.`,
    plate_unknown: () => `ScadBuddy could not tell whether the plate of ${name} is clear. Check it before the next print starts.`,
  }
  return {
    activity,
    job_name: printer.job_name ?? null,
    progress: printer.progress ?? null,
    remaining_minutes: printer.remaining_minutes ?? null,
    refused: printerNowHolds(kind),
    note: notes[kind](),
  }
}
