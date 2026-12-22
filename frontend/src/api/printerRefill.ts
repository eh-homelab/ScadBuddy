import { ApiError, printerCommand, type PrinterCommandOptions, request } from './client'

/**
 * #9452 — a printer's AMS auto-refill groups, decoded from its stored LAN report. Go core serves
 * the route (`tools/go/core/internal/printerrefill`, area `printer-refill`), so `pnpm gen:api`,
 * which exports Python's OpenAPI only, has no type for it. These types are written by hand from
 * the route's JSON (`tools/go/core/README.md`, "Printer auto-refill groups").
 */
export interface RefillSlot {
  ams_id: number
  slot_id: number
  created: 'auto' | 'manual' | null
  material: string | null
  colour: string | null
  tray_info_idx: string | null
}

export interface RefillGroup {
  extruder: number | null
  tag: string | null
  filament_id: string | null
  colours: string[]
  colour_type: 'gradient' | 'multi' | 'single' | null
  nozzle: { diameter: number | null; flow: string | null } | null
  slots: RefillSlot[]
}

export interface PrinterRefill {
  printer_id: string
  seen_at: string | null
  format: 'fila_backup' | 'refill_info' | null
  enabled: boolean | null
  editable: boolean | null
  /** Whether the stored report shows auto-refill; null with no report. The switch needs true. */
  supported: boolean | null
  groups: RefillGroup[]
}

/** The switch's answer, Python's `LanCommandOutcome`: `confirmed` false when it may have reached the printer. */
export interface RefillSwitched {
  replies: { confirmed: boolean; reply: unknown; received_at: string | null }[]
}

/** The printer's groups, or `null` when core does not serve the area (a 404 with no `reason`). */
export async function getPrinterRefill(printerId: string, signal?: AbortSignal): Promise<PrinterRefill | null> {
  try {
    return await request<PrinterRefill>(`/printers/${encodeURIComponent(printerId)}/refill`, { signal })
  } catch (cause) {
    if (cause instanceof ApiError && cause.status === 404 && cause.problem.reason === undefined) return null
    throw cause
  }
}

/**
 * How long after the switch's answer the card reads the printer's report again. The printer sends
 * no reply to the command, and Bambu Studio keeps its own state for `HOLD_TIME_3SEC` after a send
 * before it believes the report again (`src/slic3r/GUI/DeviceManager.cpp` at 9d78c04, cfg bit 18),
 * so a read at once can still show the old state. Tests set it to 0.
 */
export const refillReread = { ms: 4000 }

/**
 * Turns the printer's auto-refill on or off over the LAN link (core's `PUT …/refill`), under the
 * press's key, following a 202 at Python's command read (`printerCommand`).
 */
export function setPrinterRefill(printerId: string, enabled: boolean, options?: PrinterCommandOptions): Promise<RefillSwitched> {
  return printerCommand<RefillSwitched>(
    printerId,
    `/printers/${encodeURIComponent(printerId)}/refill`,
    { method: 'PUT', body: JSON.stringify({ enabled }) },
    options,
  )
}
