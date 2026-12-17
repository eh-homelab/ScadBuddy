import { ApiError, request } from './client'

/**
 * #7336 — the native library's ranked search. Go serves it (`tools/go/core/internal/librarysearch`,
 * area `library-search`), so `pnpm gen:api`, which exports Python's OpenAPI only, has no types
 * for it. These types are written by hand from the route's JSON, as the agent's
 * `src/api/librarySearch.ts` does.
 */

export type LibrarySearchType = '3mf' | 'stl' | 'sliced'

export type LibrarySearchField = 'name' | 'model' | 'path' | 'tags'

/**
 * Where one word matched: the field, the folder (`folder_path`) or tag (`model.tags`) index,
 * and the half-open span in code points of that text, so `Array.from(text).slice(start, end)`
 * is the matched part.
 */
export interface LibrarySearchMatch {
  word: string
  field: LibrarySearchField
  index: number
  start: number
  end: number
  kind: 'prefix' | 'substring' | 'fuzzy'
}

export interface LibrarySearchFolder {
  id: number
  name: string
}

export interface LibrarySearchModel {
  slug: string
  name: string | null
  tags: string[]
}

export interface LibrarySearchHit {
  id: number
  name: string
  file_type: string
  sliced: boolean
  folder_id: number | null
  /** The file's folders from the root down. */
  folder_path: LibrarySearchFolder[]
  size: number
  sha256: string
  created_at: string
  updated_at: string
  has_thumbnail: boolean
  output_id: string | null
  per_print: boolean
  trashed: boolean
  print_count: number
  model: LibrarySearchModel | null
  score: number
  matches: LibrarySearchMatch[]
  /** The other live files with the same SHA-256; `copy_ids` lists the lowest of them. */
  copies: number
  copy_ids: number[]
}

export interface LibrarySearchQuery {
  q: string
  types?: LibrarySearchType[]
  folderId?: number
  printed?: boolean
  includeTrash?: boolean
  limit?: number
  cursor?: string
}

/**
 * A page of hits. `served` is false when the ranked search does not serve this deployment: a
 * 404 with no reason (core has no area `library-search`) or 409 `library_not_native` (the
 * library is Bambuddy's); the caller then uses `api.searchLibrary`, Python's name-only search.
 */
export interface LibrarySearchPage {
  query: string
  words: string[]
  items: LibrarySearchHit[]
  next_cursor: string | null
  served: boolean
}

/** Core's reason for a library that is not the native one (`internal/librarysearch` `search`). */
export const LIBRARY_NOT_NATIVE = 'library_not_native'

export function librarySearchPath(query: LibrarySearchQuery): string {
  const params = new URLSearchParams({ q: query.q })
  for (const type of query.types ?? []) params.append('type', type)
  if (query.folderId !== undefined) params.set('folder_id', String(query.folderId))
  if (query.printed !== undefined) params.set('printed', String(query.printed))
  if (query.includeTrash) params.set('include_trash', 'true')
  if (query.limit !== undefined) params.set('limit', String(query.limit))
  if (query.cursor !== undefined) params.set('cursor', query.cursor)
  return `/library/search?${params}`
}

export async function searchLibraryRanked(query: LibrarySearchQuery, signal?: AbortSignal): Promise<LibrarySearchPage> {
  try {
    const page = await request<Omit<LibrarySearchPage, 'served'>>(librarySearchPath(query), { signal })
    return { ...page, served: true }
  } catch (cause) {
    if (cause instanceof ApiError && unserved(cause)) {
      return { query: query.q, words: [], items: [], next_cursor: null, served: false }
    }
    throw cause
  }
}

function unserved(cause: ApiError): boolean {
  const reason = cause.problem.reason
  return (cause.status === 404 && reason === undefined) || (cause.status === 409 && reason === LIBRARY_NOT_NATIVE)
}
