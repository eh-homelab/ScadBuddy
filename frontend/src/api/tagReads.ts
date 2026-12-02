import { request } from './client'

/**
 * #7905 — one tag read, and an AMS slot's tag recorded as a read. These routes are core's (Go,
 * `tools/go/core/internal/tagreads`, `history.go` `oneTagRead` and `slot.go`), so the OpenAPI
 * spec and `schema.d.ts` do not have them: the shapes are written here, as the Go package
 * answers them.
 */

/** Where a read was made. */
export interface TagReadPlace {
  lat: number
  lon: number
  accuracy_m: number | null
  at: string
}

/** A read's photo, as a pointer: never its bytes in JSON (#2479). */
export interface TagReadImage {
  key: string
  media_type: string
}

/**
 * What an AMS slot's read decodes to (`slot.go` `slotDecoded`): the tray's fields the report
 * gave, each of the right JSON type, beside the format, the decoder version, when the printer
 * reported the tray and whether its tag is a Bambu tag.
 */
export interface AmsReportDecoded {
  format: 'ams_report'
  decoder_version: 1
  reported_at: string
  bambu: boolean
  tray_info_idx?: string
  tray_type?: string
  tray_sub_brands?: string
  tray_color?: string
  tray_weight?: string
  tray_diameter?: string
  nozzle_temp_min?: string
  nozzle_temp_max?: string
  tag_uid?: string
  tray_uuid?: string
  remain?: number
}

/**
 * One read, as `GET /filament/tag-reads/{id}` answers it. `image` and `location` show only to
 * the read's own actor; for any other caller both are null, and `withheld` is true when the read
 * has either. A Bambu read's `records` is null.
 */
export interface TagReadView {
  id: string
  tag_id: string
  at: string
  /** `phone`, `app` or `agent` for a tag read, `ams` for an AMS slot's. */
  source: string
  actor: string | null
  uid: string | null
  tray_uuid: string | null
  tag_type: string | null
  records: unknown[] | null
  dump_key: string | null
  /** An AMS slot's read has `AmsReportDecoded`; a tag read has its decoder's fields, or none. */
  decoded?: AmsReportDecoded | Record<string, unknown> | null
  image: TagReadImage | null
  location: TagReadPlace | null
  withheld: boolean
  device_read_id: string | null
  printer_id: string | null
  ams_id: number | null
  tray_id: number | null
  job_id: string | null
  tag_kind: string
  bambu: boolean
  /** The spool that holds the read's tag now, or null. */
  spool: { id: string; number: number } | null
}

/** Whether a read's `decoded` is an AMS slot's report. */
export const isAmsReport = (d: TagReadView['decoded']): d is AmsReportDecoded => d?.format === 'ams_report'

/** One read. 404 `tag_read_not_found`. */
export const getTagRead = (id: string) => request<TagReadView>(`/filament/tag-reads/${encodeURIComponent(id)}`)

/**
 * Records the tag an AMS slot reports, from the printer's latest report, as a read (201). Core's
 * refusals, in its order: 422 `slot_invalid`, 409 `no_report`, 404 `slot_not_found`, 409
 * `no_tag`, 404 `tag_not_found`.
 */
export const recordSlotRead = (body: { printer_id: string; ams_id: number; tray_id: number }) =>
  request<TagReadView>('/filament/tags/reads/slot', { method: 'POST', body: JSON.stringify(body) })
