import { ApiError, request } from './client'

/**
 * #9603 — a print's library file link. Go serves it (`tools/go/core/internal/printgroups`
 * `libraryfile.go`, area `print-library-file`), so `pnpm gen:api`, which exports Python's
 * OpenAPI only, has no types for it. These types are written by hand from the route's JSON.
 */

/** The file a person linked the print to, and who linked it. */
export interface PrintLinkedFile {
  id: number
  name: string
  /** The link is this association of the file: the file is the `source_of` `archive:<archive id>`. */
  association_id: string
  linked_at: string
  linked_by: { kind: string; principal: string | null; session: string | null; run_id: string | null }
}

export interface PrintLibraryFile {
  archive_id: number
  /** Null when no file is linked, or the linked file is in the trash. */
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

const path = (archiveId: number): string => `/prints/${archiveId}/library-file`

/** A 404 with no problem `reason`: the server has no such route (core does not serve the area). */
function unserved(cause: unknown): boolean {
  return cause instanceof ApiError && cause.status === 404 && cause.problem.reason === undefined
}

/** The print's link; null when the server does not serve the area. */
export async function getPrintLibraryFile(archiveId: number): Promise<PrintLibraryFile | null> {
  try {
    return await request<PrintLibraryFile>(path(archiveId))
  } catch (cause) {
    if (unserved(cause)) return null
    throw cause
  }
}

/** Links the print to the file, in place of any file linked before; null removes the link. */
export const setPrintLibraryFile = (archiveId: number, libraryFileId: number | null): Promise<PrintLibraryFile> =>
  request<PrintLibraryFile>(path(archiveId), { method: 'PUT', body: JSON.stringify({ library_file_id: libraryFileId }) })
