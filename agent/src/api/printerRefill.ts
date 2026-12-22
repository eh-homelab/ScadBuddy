import type { Client } from 'openapi-fetch'
import type { BackendClient } from './backend.js'

// #9452: a printer's AMS auto-refill groups. Go core serves the route
// (`tools/go/core/internal/printerrefill`, area `printer-refill`), so `pnpm gen:api`, which
// exports Python's OpenAPI only, has no types for it. These types are written by hand from the
// route's JSON (tools/go/core/README.md, "Printer auto-refill groups").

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

type Problem = { reason?: string; detail?: string; title?: string }

export interface PrinterRefillPaths {
  '/api/v1/printers/{printer_id}/refill': {
    get: {
      parameters: { query?: never; header?: never; path: { printer_id: string }; cookie?: never }
      requestBody?: never
      responses: {
        200: { headers: Record<string, unknown>; content: { 'application/json': PrinterRefill } }
        default: { headers: Record<string, unknown>; content: { 'application/problem+json': Problem } }
      }
    }
  }
}

/** The backend client typed for this route: the same client, as `settingsCatalogueClient` is. */
export const printerRefillClient = (backend: BackendClient): Client<PrinterRefillPaths> =>
  backend as unknown as Client<PrinterRefillPaths>
