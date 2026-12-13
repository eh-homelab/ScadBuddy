import { request } from './client'
import type { PrinterRackUsage } from './types'

/**
 * #10307 — a registry printer's rack usage from its stored LAN report. Go serves the route
 * (`tools/go/core/internal/rackusage`, area `printer-rack-usage`), so `pnpm gen:api`, which
 * exports Python's OpenAPI only, has no type for it. The answer is Python's
 * `PrinterRackUsage` keyed by the registry id, so the type is that one with a string id.
 */
export type RegistryRackUsage = Omit<PrinterRackUsage, 'printer_id'> & { printer_id: string }

export function getRegistryRackUsage(printerId: string): Promise<RegistryRackUsage> {
  return request<RegistryRackUsage>(`/printers/${encodeURIComponent(printerId)}/rack-usage`)
}
