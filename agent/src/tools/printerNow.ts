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
 * #10314 — what a print sent to `printer` now does, as the print dialog says it before
 * Print (`frontend/src/components/print/printerNow.ts` `printerNowView`, the same states
 * and the same rule). `native` is whether the run goes over the LAN: there the server's
 * `lan_print` says what a print does (`backend/scadbuddy/bambuddy/printers_now.py`
 * `with_lan_print`); through Bambuddy, Bambuddy's queue holds it. `null` when there is
 * nothing to say: an idle printer, or a state ScadBuddy does not know.
 */
export function printerNowNote(native: boolean, printer: PrinterNow): PrinterNowNote | null {
  const { name, activity } = printer
  const base = {
    activity,
    job_name: printer.job_name ?? null,
    progress: printer.progress ?? null,
    remaining_minutes: printer.remaining_minutes ?? null,
  }
  if (activity === 'printing' || activity === 'paused') {
    const doing = `${name} is ${activity === 'paused' ? 'paused on' : 'printing'} ${job(printer)}${left(printer)}.`
    if (!native) {
      return { ...base, refused: false, note: `${doing} This print goes into Bambuddy's queue and starts after the print that runs now.` }
    }
    if (printer.lan_print === 'refused') {
      return {
        ...base,
        refused: true,
        note:
          `${doing} The printer refuses a new print while this one runs, and "Queue when the printer is busy" ` +
          '(`lan_queue_when_busy`) is off in Settings, so no print was started. Call print_output again when the ' +
          'printer has finished (get_printers_now), or turn the setting on to queue it.',
      }
    }
    if (printer.lan_print === 'queues') {
      return {
        ...base,
        refused: false,
        note:
          `${doing} This print waits in ScadBuddy's queue. It starts when that print has ended and someone says ` +
          'the plate is clear (confirm_plate_clear).',
      }
    }
    return { ...base, refused: false, note: `${doing} ScadBuddy reads the printer again when the print starts.` }
  }
  if (activity === 'offline') {
    return {
      ...base,
      refused: false,
      note: native
        ? `${name} is offline: ScadBuddy has no report from it. The print fails unless the printer answers when the print starts.`
        : `${name} is offline. This print goes into Bambuddy's queue and starts when the printer is back.`,
    }
  }
  if ((activity === 'finished' || activity === 'failed') && native && printer.lan_print === 'queues_for_plate') {
    return {
      ...base,
      refused: false,
      note:
        `${name} holds a ${activity} print. This print waits in ScadBuddy's queue. It starts when someone says the ` +
        'plate is clear (confirm_plate_clear).',
    }
  }
  if (printer.awaiting_plate_clear) {
    return { ...base, refused: false, note: `Clear the plate of ${name} before the next print starts.` }
  }
  return null
}
