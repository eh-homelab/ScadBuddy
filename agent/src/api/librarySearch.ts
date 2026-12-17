import type { Client } from 'openapi-fetch'
import type { BackendClient } from './backend.js'

// #7336: the native library's ranked search. Go serves it (`tools/go/core/internal/librarysearch`),
// so `pnpm gen:api`, which exports Python's OpenAPI only, has no types for it. These types are
// written by hand from the route's JSON, as `frontend/src/api/librarySearch.ts` does.

export type LibrarySearchType = '3mf' | 'stl' | 'sliced'

/** Where one word matched: the field, the folder or tag index, and the span in code points. */
export interface LibrarySearchMatch {
  word: string
  field: 'name' | 'model' | 'path' | 'tags'
  index: number
  start: number
  end: number
  kind: 'prefix' | 'substring' | 'fuzzy'
}

export interface LibrarySearchHit {
  id: number
  name: string
  file_type: string
  sliced: boolean
  folder_id: number | null
  folder_path: { id: number; name: string }[]
  size: number
  sha256: string
  created_at: string
  updated_at: string
  has_thumbnail: boolean
  output_id: string | null
  per_print: boolean
  trashed: boolean
  print_count: number
  model: { slug: string; name: string | null; tags: string[] } | null
  score: number
  matches: LibrarySearchMatch[]
  copies: number
  copy_ids: number[]
}

export interface LibrarySearchResult {
  query: string
  words: string[]
  items: LibrarySearchHit[]
  next_cursor: string | null
}

export interface LibrarySearchQuery {
  q: string
  type?: LibrarySearchType[]
  folder_id?: number
  printed?: boolean
  include_trash?: boolean
  limit?: number
  cursor?: string
}

type Problem = { reason?: string; detail?: string; title?: string }

export interface LibrarySearchPaths {
  '/api/v1/library/search': {
    get: {
      parameters: { query: LibrarySearchQuery; header?: never; path?: never; cookie?: never }
      requestBody?: never
      responses: {
        200: { headers: Record<string, unknown>; content: { 'application/json': LibrarySearchResult } }
        default: { headers: Record<string, unknown>; content: { 'application/problem+json': Problem } }
      }
    }
  }
}

/** The backend client typed for this route: the same client, as `unknownTrayClient` is. */
export const librarySearchClient = (backend: BackendClient): Client<LibrarySearchPaths> =>
  backend as unknown as Client<LibrarySearchPaths>

/**
 * Whether an answer means the ranked search does not serve this deployment, so the caller uses
 * Python's name-only search: a 404 with no `reason` (core does not serve area `library-search`)
 * or the 409 `library_not_native` (the library is Bambuddy's).
 */
export function rankedUnserved(status: number, error: unknown): boolean {
  const reason = typeof error === 'object' && error !== null ? (error as Problem).reason : undefined
  return (status === 404 && reason === undefined) || (status === 409 && reason === 'library_not_native')
}
