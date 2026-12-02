import type { Client } from 'openapi-fetch'
import type { BackendClient } from './backend.js'

// #8069: a spool draft from a photo of its label. Go serves both routes (area `scan`,
// `tools/go/core/internal/scan/label.go` and `scan.go`), so `pnpm gen:api`, which exports
// Python's OpenAPI only, has no types for them. These types are written by hand from the
// routes' JSON, as `unknownTrays.ts` does.

/** What a spool's label says. Each field is left out when the label does not say. */
export interface LabelText {
  brand?: string
  material?: string
  variant?: string
  colour_name?: string
  rgba?: string
  weight_g?: number
  diameter_mm?: number
  nozzle_temp_min?: number
  nozzle_temp_max?: number
  bed_temp_min?: number
  bed_temp_max?: number
  drying_temp_c?: number
  drying_hours?: number
}

export interface LabelDraftRequest {
  label?: LabelText
  codes?: string[]
  /** A `scan_image` blob's key, from `POST /api/v1/scan/images`. */
  key?: string
}

export interface StoredScanImage {
  key: string
  media_type: string
  sha256: string
  size: number
}

/** The answer: a draft in SpoolCreate's shape (or null), how each text matched, and the codes. */
export interface LabelDraftAnswer {
  draft: Record<string, unknown> | null
  existing: { kind: string; id: string; code: string; name: string | null; archived: boolean } | null
  label: Record<string, unknown>
  matches: Record<string, unknown>
  codes: { format: string | null; text: string; kind: string; resolved: unknown; fields?: Record<string, unknown> }[]
  unmatched: string[]
  scan_id: string | null
  image_error: string | null
}

type Problem = { reason?: string; detail?: string; title?: string }

export interface LabelDraftPaths {
  '/api/v1/scan/images': {
    post: {
      parameters: { query?: never; header?: never; path?: never; cookie?: never }
      requestBody: { content: { 'application/octet-stream': unknown } }
      responses: {
        200: { headers: Record<string, unknown>; content: { 'application/json': StoredScanImage } }
        default: { headers: Record<string, unknown>; content: { 'application/problem+json': Problem } }
      }
    }
  }
  '/api/v1/scan/label-drafts': {
    post: {
      parameters: { query?: never; header?: never; path?: never; cookie?: never }
      requestBody: { content: { 'application/json': LabelDraftRequest } }
      responses: {
        200: { headers: Record<string, unknown>; content: { 'application/json': LabelDraftAnswer } }
        default: { headers: Record<string, unknown>; content: { 'application/problem+json': Problem } }
      }
    }
  }
}

/** The backend client typed for these routes: the same client, as `unknownTrayClient` is. */
export const labelDraftClient = (backend: BackendClient): Client<LabelDraftPaths> => backend as unknown as Client<LabelDraftPaths>
