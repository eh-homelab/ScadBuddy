import type { Client } from 'openapi-fetch'
import type { BackendClient } from './backend.js'

// #8778: the receive-scan routes. Go core serves them (`tools/go/core/internal/receiving`, area
// `receive-scans`), so `pnpm gen:api`, which exports Python's OpenAPI only, has no types for
// them. These types are written by hand from the routes' JSON (tools/go/core/README.md,
// "Receive scans").

export interface ReceiveScanStarted {
  scan_id: string
  call_id: string
  mode: 'draft' | 'owed'
  expected: number
}

export interface ReceiveScanHolder {
  spool_id: string
  item_id: string | null
  costed: boolean
  archived: boolean
  received: boolean
}

export interface ReceiveScanRead {
  id: string
  seq: number
  at: string
  tray_uid: string
  tag_uid: string
  tag_id: string | null
  variant_id: string | null
  colour: string | null
  lines: number[]
  choice: number | null
  holder: ReceiveScanHolder | null
}

/** `GET /api/v1/inventory/receive-scans/{scan_id}`: the view, answered as it came. */
export interface ReceiveScanView {
  scan: {
    id: string
    invoice_id: string
    mode: 'draft' | 'owed'
    state: 'scanning' | 'ended' | 'failed'
    call_outcome: string | null
    call_error: string | null
    created_at: string
    ended_at: string | null
    repeats: number
    partials: number
    not_bambu: number
  }
  tally: { matched: number; expected: number }
  reads: ReceiveScanRead[]
}

/** Core's problem body: `code` names every refusal of the area, `reason` the devices store's. */
export type ReceiveScanProblem = { code?: string; reason?: string; detail?: string; title?: string; scan_id?: string }

type Json<T> = { headers: Record<string, unknown>; content: { 'application/json': T } }
type Problem = { headers: Record<string, unknown>; content: { 'application/problem+json': ReceiveScanProblem } }

export interface ReceiveScanPaths {
  '/api/v1/inventory/invoices/{invoice_id}/receive-scans': {
    post: {
      parameters: { query?: never; header?: never; path: { invoice_id: string }; cookie?: never }
      requestBody: {
        content: { 'application/json': { device_id: string; run_id: string; timeout_s?: number; on_behalf_of: string } }
      }
      responses: { 201: Json<ReceiveScanStarted>; default: Problem }
    }
  }
  '/api/v1/inventory/receive-scans/{scan_id}': {
    get: {
      parameters: { query: { on_behalf_of: string; wait_s?: number }; header?: never; path: { scan_id: string }; cookie?: never }
      requestBody?: never
      responses: { 200: Json<ReceiveScanView>; default: Problem }
    }
  }
}

/** The backend client typed for these routes: the same client, as `deviceClient` is. */
export const receiveScanClient = (backend: BackendClient): Client<ReceiveScanPaths> => backend as unknown as Client<ReceiveScanPaths>
