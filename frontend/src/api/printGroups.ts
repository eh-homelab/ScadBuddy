import type { PrintFilters } from '../lib/printsQuery'
import { ApiError, request } from './client'

/**
 * #9561 — stacks: the history grouped by the same file or by the template's family. Go
 * serves both routes (`tools/go/core/internal/printgroups`, area `print-groups`) from
 * ScadBuddy's own print records, so `pnpm gen:api`, which exports Python's OpenAPI only,
 * has no types for them. These types are written by hand from the routes' JSON. A fact
 * the records lack is null (or a copy's status `unknown`), never read from Bambuddy.
 */

export type PrintGroupBy = 'file' | 'family'

export interface PrintGroupCover {
  kind: string
  url: string
  full_url: string
}

export interface PrintGroupCounts {
  total: number
  done: number
  failed: number
  cancelled: number
  printing: number
  queued: number
  /** Copies whose outcome ScadBuddy's records do not have. */
  unknown: number
  /** done / (done + failed + cancelled), unknown copies left out; null with none finished. */
  success_percent: number | null
  /** The mean of the done copies that report their time; null with none. */
  average_seconds: number | null
  /** The sum over the copies that report grams; null when none does. */
  filament_grams: number | null
}

/** A printer of the stack, by its registry id (`printer`) or its Bambuddy id (`printer_id`). */
export interface PrintGroupPrinter {
  printer: string | null
  printer_id: number | null
  printer_name: string | null
  done: number
  failed: number
  /** It prints a copy now. */
  printing: boolean
}

export interface PrintGroup {
  key: string
  level: PrintGroupBy
  name: string
  slug: string | null
  output_id: string | null
  library_file_id: number | null
  cover: PrintGroupCover | null
  newest_archive_id: number | null
  newest_at: string
  counts: PrintGroupCounts
  printers: PrintGroupPrinter[]
  /** False when the group had more copies than one read counts: the counts are the newest copies'. */
  counted_all: boolean
}

/** A page of stacks; `served` is false when core has no `print-groups` area (a 404). */
export interface PrintGroupPage {
  items: PrintGroup[]
  next_cursor: string | null
  served: boolean
}

export type PrintGroupCopyStatus = 'completed' | 'failed' | 'cancelled' | 'printing' | 'queued' | 'unknown'

/** One copy of a stack. One with an `archive_id` has a print page; one without does not. */
export interface PrintGroupCopy {
  /** Unique over the group's copies in one read (core's `Copy.ID`). */
  id: string
  archive_id: number | null
  run_id: string | null
  subject: string
  output_id: string | null
  slug: string | null
  library_file_id: number | null
  output_name: string | null
  status: PrintGroupCopyStatus
  printer: string | null
  printer_id: number | null
  printer_name: string | null
  started_at: string | null
  ended_at: string | null
  seconds: number | null
  filament_grams: number | null
  cover: PrintGroupCover | null
}

export interface PrintGroupCopyPage {
  items: PrintGroupCopy[]
  next_cursor: string | null
}

export interface PrintGroupPaging {
  cursor?: string | null
  limit?: number
}

function search(filters: PrintFilters, page: PrintGroupPaging, extra: Record<string, string> = {}): string {
  const params = new URLSearchParams(extra)
  for (const [key, value] of Object.entries(filters)) {
    if (value !== undefined && value !== '') params.set(key, String(value))
  }
  if (page.limit !== undefined) params.set('limit', String(page.limit))
  if (page.cursor) params.set('cursor', page.cursor)
  return params.toString()
}

/** The stacks matching `filters`, newest activity first, a page at a time. */
export async function listPrintGroups(
  filters: PrintFilters,
  by: PrintGroupBy,
  page: PrintGroupPaging = {},
): Promise<PrintGroupPage> {
  try {
    const body = await request<Omit<PrintGroupPage, 'served'>>(`/print-groups?${search(filters, page, { by })}`)
    return { ...body, served: true }
  } catch (cause) {
    if (cause instanceof ApiError && cause.status === 404) return { items: [], next_cursor: null, served: false }
    throw cause
  }
}

/** One stack's copies matching `filters`, newest first, a page at a time. */
export function listPrintGroupCopies(
  key: string,
  filters: PrintFilters,
  page: PrintGroupPaging = {},
): Promise<PrintGroupCopyPage> {
  const query = search(filters, page)
  return request<PrintGroupCopyPage>(`/print-groups/${encodeURIComponent(key)}/copies${query ? `?${query}` : ''}`)
}

/** One spool a file's prints used in a slot (core's `SpoolUsed`). */
export interface SlotSpoolUsed {
  sb_spool_id: string
  sb_number: number
  material: string
  colour_name: string | null
  rgba: string | null
  archived: boolean
  /** The LAN starts that booked this spool in the slot. */
  prints: number
  /** The grams of the uses whose end is booked; null with none. */
  used_g: number | null
  last_used_at: string
}

/** A slot's spools, used last first; `total` counts every spool, `spools` the newest. */
export interface SlotSpools {
  slot_id: number
  spools: SlotSpoolUsed[]
  total: number
}

/** The spools a file's prints used, by slot; `served` is false when core has no `print-groups` area. */
export interface SlotSpoolsRead {
  slots: SlotSpools[]
  served: boolean
}

/**
 * #9876 — the spools a file's LAN prints used in each slot, from the filament ledger
 * (`internal/printgroups/slotspools.go`). `key` is a file's group key, `file:library:<n>`
 * or `file:output:<id>`.
 */
export async function listSlotSpools(key: string): Promise<SlotSpoolsRead> {
  try {
    const body = await request<{ slots: SlotSpools[] }>(`/print-groups/${encodeURIComponent(key)}/slot-spools`)
    return { slots: body.slots, served: true }
  } catch (cause) {
    if (cause instanceof ApiError && cause.status === 404) return { slots: [], served: false }
    throw cause
  }
}
