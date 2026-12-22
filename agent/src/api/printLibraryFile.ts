import type { Client } from 'openapi-fetch'
import type { BackendClient } from './backend.js'

// #9603: a print's library file link. Go serves it (`tools/go/core/internal/printgroups`
// `libraryfile.go`, area `print-library-file`), so `pnpm gen:api`, which exports Python's
// OpenAPI only, has no types for it. These types are written by hand from the route's JSON,
// as `frontend/src/api/printLibraryFile.ts` does.

export interface PrintLinkedFile {
  id: number
  name: string
  association_id: string
  linked_at: string
  linked_by: { kind: string; principal: string | null; session: string | null; run_id: string | null }
}

export interface PrintLibraryFile {
  archive_id: number
  /** The file a person linked; null when none is linked, or the file is in the trash. */
  library_file: PrintLinkedFile | null
  /** The library file the print's own record names; null for a print of an output or a model. */
  recorded_library_file_id: number | null
  /**
   * Whether a PUT may link the recorded file: native, not in the trash, not a print run's copy,
   * while the library is native.
   */
  recorded_linkable: boolean
  /** Whether the library is ScadBuddy's own: only then does a PUT link a file. */
  native: boolean
}

type Problem = { reason?: string; detail?: string; title?: string }

export interface PrintLibraryFilePaths {
  '/api/v1/prints/{archive_id}/library-file': {
    put: {
      parameters: { query?: never; header?: never; path: { archive_id: number }; cookie?: never }
      requestBody: { content: { 'application/json': { library_file_id: number | null } } }
      responses: {
        200: { headers: Record<string, unknown>; content: { 'application/json': PrintLibraryFile } }
        default: { headers: Record<string, unknown>; content: { 'application/problem+json': Problem } }
      }
    }
  }
}

/**
 * The backend client typed for this route. It is the same client: same base URL, headers,
 * credential and fetch (`authored` wraps its methods, so a wrapped client keeps its headers).
 */
export const printLibraryFileClient = (backend: BackendClient): Client<PrintLibraryFilePaths> =>
  backend as unknown as Client<PrintLibraryFilePaths>
