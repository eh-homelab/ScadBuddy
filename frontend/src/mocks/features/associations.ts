import { HttpResponse, http } from 'msw'
import type { Association, AssociationRequest } from '../../api/types'
import { problem } from '../handlers'
import type { PrintLibraryFile } from '../../api/printLibraryFile'
import { prints } from '../fixtures'
import { isNativeFileId } from '../../lib/associations'
import { libraryFiles, mockLibraryFile } from './library'

/**
 * #6395 — library files' associations, kept in memory. A file's listing has its own and
 * those naming it as their target; a model's those naming the model. Nothing is implied
 * here: a test that wants an implied row adds it with `addAssociation`.
 */

const base = '/api/v1'

let rows: Association[] = []
let next = 1
let printLinkServed = true
let printLinkNative = true

export function reset(): void {
  rows = []
  next = 1
  printLinkServed = true
  printLinkNative = true
}

/** #9603 — off: answer `native` false, as core does where `library_backend` is not `native`. */
export function setPrintLibraryNative(on: boolean): void {
  printLinkNative = on
}

/** #9603 — off: answer the print link's routes as a core that does not serve `print-library-file`. */
export function setPrintLibraryFileServed(on: boolean): void {
  printLinkServed = on
}

/** Go core's `PrintLibraryFile`: the `source_of` row of `archive:<id>`, and the print's recorded file. */
function printLink(archiveId: number): PrintLibraryFile {
  // A trashed file's link is hidden, as core hides it.
  const row = rows.find(
    (one) => one.target === `archive:${archiveId}` && one.relation === 'source_of' && mockLibraryFile(one.library_file_id),
  )
  const print = prints.find((one) => one.archive_id === archiveId)
  return {
    archive_id: archiveId,
    library_file: row
      ? {
          id: row.library_file_id,
          name: row.library_file_name,
          association_id: row.id ?? '',
          linked_at: row.created_at ?? '2026-11-15T10:00:00Z',
          linked_by: {
            kind: row.created_by?.kind ?? 'browser',
            principal: row.created_by?.principal ?? null,
            session: row.created_by?.session ?? null,
            run_id: row.created_by?.run_id ?? null,
          },
        }
      : null,
    recorded_library_file_id: print?.library_file_id ?? null,
    recorded_linkable: recordedLinkable(print?.library_file_id ?? null),
    native: printLinkNative,
  }
}

/** Core's `recorded_linkable`: a native file, not in the trash, that is not a print run's copy, while the library is native. */
function recordedLinkable(fileId: number | null): boolean {
  if (!printLinkNative || fileId === null || !isNativeFileId(fileId)) return false
  const file = mockLibraryFile(fileId)
  return file !== undefined && !file.per_print
}

const unserved = () => new HttpResponse(null, { status: 404 })
const printNotFound = () => problem(404, 'Not Found', 'no print has this archive id', { reason: 'print_not_found' })

/** A row as the backend would hold it, for a test to start from. */
export function addAssociation(row: Partial<Association> & Pick<Association, 'library_file_id' | 'target' | 'relation'>): Association {
  const made: Association = {
    id: `00000000-0000-4000-8000-${String(next++).padStart(12, '0')}`,
    library_file_name: libraryFiles.find((file) => file.id === row.library_file_id)?.filename ?? `file-${row.library_file_id}.3mf`,
    target_name: null,
    note: '',
    created_at: '2026-11-15T10:00:00Z',
    created_by: { kind: 'browser', principal: null, session: null, run_id: null },
    implied_by: null,
    ...row,
  }
  rows.push(made)
  return made
}

export const handlers = [
  http.get(`${base}/prints/:archiveId/library-file`, ({ params }) => {
    if (!printLinkServed) return unserved()
    const archiveId = Number(params.archiveId)
    if (!prints.some((one) => one.archive_id === archiveId)) return printNotFound()
    return HttpResponse.json(printLink(archiveId))
  }),
  http.put(`${base}/prints/:archiveId/library-file`, async ({ params, request }) => {
    if (!printLinkServed) return unserved()
    const archiveId = Number(params.archiveId)
    if (!prints.some((one) => one.archive_id === archiveId)) return printNotFound()
    const body = (await request.json()) as { library_file_id?: number | null }
    if (body.library_file_id === undefined) return problem(422, 'Unprocessable Content', 'library_file_id is required')
    const target = `archive:${archiveId}`
    const fileId = body.library_file_id
    if (fileId !== null) {
      if (!mockLibraryFile(fileId)) {
        return problem(422, 'Unprocessable Content', 'no library file has this id', { reason: 'library_file_not_found' })
      }
    }
    rows = rows.filter((row) => !(row.target === target && row.relation === 'source_of' && row.library_file_id !== fileId))
    if (fileId !== null && !rows.some((row) => row.target === target && row.library_file_id === fileId)) {
      addAssociation({ library_file_id: fileId, target, relation: 'source_of' })
    }
    return HttpResponse.json(printLink(archiveId))
  }),
  http.get(`${base}/print/library/:fileId/associations`, ({ params }) => {
    const id = Number(params.fileId)
    return HttpResponse.json({
      associations: rows.filter((row) => row.library_file_id === id || row.target === `library:${id}`),
    })
  }),
  http.get(`${base}/models/:slug/associations`, ({ params }) =>
    HttpResponse.json({ associations: rows.filter((row) => row.target === `model:${String(params.slug)}`) }),
  ),
  http.post(`${base}/print/library/:fileId/associations`, async ({ params, request }) => {
    const id = Number(params.fileId)
    const body = (await request.json()) as AssociationRequest
    if (body.target === `library:${id}`) return problem(422, 'Unprocessable Content', 'a file is not associated with itself')
    const same = rows.find((row) => row.library_file_id === id && row.target === body.target && row.relation === body.relation)
    if (same) {
      same.note = body.note ?? ''
      return HttpResponse.json(same)
    }
    const made = addAssociation({ library_file_id: id, target: body.target, relation: body.relation, note: body.note ?? '' })
    return HttpResponse.json(made, { status: 201 })
  }),
  http.delete(`${base}/print/library/associations/:id`, ({ params }) => {
    const before = rows.length
    rows = rows.filter((row) => row.id !== params.id)
    return rows.length < before ? new HttpResponse(null, { status: 204 }) : problem(404, 'Not Found', `no association ${String(params.id)}`)
  }),
]
