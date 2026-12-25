import { ApiError, request } from './client'
import type { TrayAssigned } from './types'

/**
 * #7143 — the unknown-spool routes. Go serves them (`tools/go/core/internal/unknowntrays`), so
 * `pnpm gen:api`, which exports Python's OpenAPI only, has no types for them (plan G12). These
 * types are written by hand from the routes' JSON.
 */

/** A spool that may be in the tray, ranked by the server: unplaced first, then material and colour. */
export interface UnknownSpoolCandidate {
  spool_id: string
  number: number
  /** The code a label shows, `S-<number>`. */
  code: string
  material: string | null
  colour_name: string | null
  rgba: string | null
  label_weight_g: number | null
  grams_left: number | null
  place_id: string | null
  place_name: string | null
  colour_distance: number | null
  /** The spool's effective empty weight (its insert's, else its type's insert's); null when none is known (#8760). */
  empty_weight_g: number | null
}

/** A loaded tray that no spool is linked to. */
export interface UnknownSpoolTray {
  id: string
  printer_id: string
  printer_name: string
  ams_id: number
  tray_id: number
  /** "AMS-A slot 2". */
  slot: string
  place_id: string | null
  place_name: string | null
  place_code: string | null
  material: string | null
  colour_rgba: string | null
  remain_pct: number | null
  first_seen_at: string
  /**
   * When the report last changed this row, as the server wrote it (microseconds). Send it back
   * as it is: never parse it into a `Date`, which keeps milliseconds only (a false `tray_changed`).
   */
  seen_at: string
  /**
   * #8758: the AMS read the tray's tag: the report gave a tag (its `tag_uid` or `tray_uuid`) and a
   * material (#8818). A tray without offers "Read the tag again". An older core leaves it out, read
   * as no tag.
   */
  tag_read?: boolean
  candidates: UnknownSpoolCandidate[]
}

/** A spool ScadBuddy made from an RFID tag the AMS read. */
export interface TagMadeSpool {
  spool_id: string
  number: number
  code: string
  printer_name: string
  slot: string
  made_at: string
}

export interface UnknownSpoolTrays {
  trays: UnknownSpoolTray[]
  made_from_tags: TagMadeSpool[]
}

/** The list as `listUnknownTrays` gives it: `served` is false when the server has no unknown-spool area (a 404). */
export interface UnknownSpoolList extends UnknownSpoolTrays {
  served: boolean
}

/**
 * The resolve body: one spool by id or by its code, one weight, and the tray's `seen_at` as listed.
 * The weight is the scale's reading of the whole spool (`reading_g`, #8760), from which the server
 * takes the spool's empty weight, or the filament left (`net_weight_g`).
 */
export type UnknownSpoolResolve = ({ spool_id: string } | { code: string }) & ({ reading_g: number } | { net_weight_g: number }) & { seen_at: string }

/** The spool the tray now holds, the tray's place (G6), and what its configure came to. */
export interface UnknownTrayResolved {
  id: string
  number: number
  code: string
  location_id: string | null
  /** What the slot's configure from the spool came to (#11774). */
  configure?: TrayAssigned['configure'] | null
}

const PATH = '/filament/unknown-trays'

/** The `code` a failed call's problem carries (`tray_changed`, `code_unknown`, `tray_gone` …), or null. */
export function problemCode(cause: unknown): string | null {
  if (!(cause instanceof ApiError)) return null
  const code = (cause.problem as unknown as { code?: unknown }).code
  return typeof code === 'string' ? code : null
}

/**
 * A 404 is an empty list with `served: false`: Go has not been switched on for the area (plan G4).
 * A caller that must say "no unknown trays" tells that apart from an empty list the server gave.
 */
export async function listUnknownTrays(): Promise<UnknownSpoolList> {
  try {
    return { ...(await request<UnknownSpoolTrays>(PATH)), served: true }
  } catch (cause) {
    if (cause instanceof ApiError && cause.status === 404) return { trays: [], made_from_tags: [], served: false }
    throw cause
  }
}

/** A 404 with no problem `code`: the server has no such route (the unknown-spool area is not switched on). */
export const routeMissing = (cause: unknown): boolean => cause instanceof ApiError && cause.status === 404 && problemCode(cause) === null

export const resolveUnknownTray = (id: string, body: UnknownSpoolResolve): Promise<UnknownTrayResolved> =>
  request<UnknownTrayResolved>(`${PATH}/${encodeURIComponent(id)}/resolve`, { method: 'POST', body: JSON.stringify(body) })

export const dismissUnknownTray = (id: string): Promise<void> =>
  request<void>(`${PATH}/${encodeURIComponent(id)}/dismiss`, { method: 'POST' })
