import type { Client } from 'openapi-fetch'
import type { BackendClient } from './backend.js'

// #8632: keyword search over the fleet's transcripts. Go core serves it
// (`tools/go/core/internal/fleet/search.go`, area `fleet-files`), so `pnpm gen:api`, which
// exports Python's OpenAPI only, has no types for it. These are written by hand from the route's
// JSON (tools/go/core/README.md).

export const TEXT_KINDS = ['person', 'assistant', 'tool_call', 'tool_result'] as const

export interface TranscriptMatch {
  session_id: string
  name: string | null
  hostname: string | null
  cwd: string | null
  path: string
  uuid: string | null
  cursor: string
  at: string
  kind: (typeof TEXT_KINDS)[number]
  tool: string | null
  snippet: string
}

export interface TranscriptSearch {
  matches: TranscriptMatch[]
  next: string | null
  waiting_chunks: number
  failed_chunks: number
}

export interface TranscriptSearchQuery {
  q: string
  /** The principal that asks: core searches only for a person who let it. */
  on_behalf_of: string
  session_id?: string
  machine_id?: string
  kind?: (typeof TEXT_KINDS)[number]
  since?: string
  until?: string
  after?: string
  limit?: number
}

type Problem = { reason?: string; detail?: string }

export interface FleetSearchPaths {
  '/api/v1/fleet/transcripts/search': {
    get: {
      parameters: { query: TranscriptSearchQuery; header?: never; path?: never; cookie?: never }
      requestBody?: never
      responses: {
        200: { headers: Record<string, unknown>; content: { 'application/json': TranscriptSearch } }
        default: { headers: Record<string, unknown>; content: { 'application/problem+json': Problem } }
      }
    }
  }
}

/** The backend client typed for this route: the same client, as `observabilityClient` is. */
export const fleetSearchClient = (backend: BackendClient): Client<FleetSearchPaths> =>
  backend as unknown as Client<FleetSearchPaths>
