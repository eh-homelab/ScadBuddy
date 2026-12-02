import type { Client } from 'openapi-fetch'
import type { BackendClient } from './backend.js'

// #8271: a tag's read history. Go serves both routes (area `filament-tag-reads`,
// `tools/go/core/internal/tagreads/history.go`), so `pnpm gen:api`, which exports Python's
// OpenAPI only, has no types for them. These types are written by hand from the routes' JSON,
// as `labelDrafts.ts` does.

/** One read of a tag, a `filament_tag_reads` row. */
export interface TagRead {
  id: string
  tag_id: string
  at: string
  /** `phone` (Web NFC), `app` (the ScadBuddy app), `agent` or `ams`. */
  source: string
  actor: string | null
  uid: string | null
  tray_uuid: string | null
  tag_type: string | null
  /** An NDEF read's records; null for a MIFARE read. */
  records: unknown[] | null
  /** A MIFARE read's raw dump, a `tag_dump` blob's key. */
  dump_key: string | null
  /** The decoder's fields of a MIFARE read; only one read (`GET /tag-reads/{id}`) has them. */
  decoded?: Record<string, unknown> | null
  /** The photo taken with the read, as a blob pointer, never its bytes. */
  image: { key: string; media_type: string } | null
  location: { lat: number; lon: number; accuracy_m: number | null; at: string } | null
  /** The read has a photo or a place that only the person who made it sees. */
  withheld: boolean
  device_read_id: string | null
  printer_id: string | null
  ams_id: number | null
  tray_id: number | null
  job_id: string | null
  /** `GET /tag-reads/{id}` only: what the decoder took the tag for (`bambu`, `openspool`, ...). */
  tag_kind?: string
  /** `GET /tag-reads/{id}` only: a Bambu Lab tag, to read only as Bambu data. */
  bambu?: boolean
  /** `GET /tag-reads/{id}` only: the spool that holds the tag now, or null. */
  spool?: { id: string; number: number } | null
}

type Problem = { code?: string; detail?: string; title?: string }
type Answers<T> = {
  200: { headers: Record<string, unknown>; content: { 'application/json': T } }
  default: { headers: Record<string, unknown>; content: { 'application/problem+json': Problem } }
}

export interface TagReadPaths {
  '/api/v1/filament/tags/{id}/reads': {
    get: {
      parameters: { query?: { limit?: number; before?: string }; header?: never; path: { id: string }; cookie?: never }
      requestBody?: never
      responses: Answers<{ reads: TagRead[] }>
    }
  }
  '/api/v1/filament/tag-reads/{id}': {
    get: {
      parameters: { query?: never; header?: never; path: { id: string }; cookie?: never }
      requestBody?: never
      responses: Answers<TagRead>
    }
  }
}

/** The backend client typed for these routes: the same client, as `labelDraftClient` is. */
export const tagReadClient = (backend: BackendClient): Client<TagReadPaths> => backend as unknown as Client<TagReadPaths>
