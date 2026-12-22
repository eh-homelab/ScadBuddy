import { ApiError, request } from './client'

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
  groups: RefillGroup[]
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
