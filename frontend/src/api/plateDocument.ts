import { API_BASE, ApiError, request } from './client'

/**
 * #6277 — the plate document of an output or a native library file (spec
 * `docs/superpowers/specs/2026-11-14-web-bambu-studio-design.md` §6.1), from Go core's area
 * `plate-documents` (`tools/go/core/internal/platedocs`, #6275). `pnpm gen:api` exports Python's
 * OpenAPI only, so these types are written by hand from `backend/scadbuddy/render/plate_document.py`
 * `PlateDocument`, which writes the JSON.
 */

/** A blob by its store key, and what its bytes are. */
export interface BlobPointer {
  name: string
  mediaType: string
}

/**
 * A 3MF transform's 12 numbers: the 3x3 matrix's columns, then the translation, in mm
 * (`plate_document.py` `_matrix34`).
 */
export type Matrix34 = number[]

export interface DocPlate {
  id: string
  name: string | null
  /** The plate's index in the file it was read from, as the library lists its plates (#10796); null for a plate the file does not number. */
  index: number | null
  /** The plate's objects in print order. */
  objects: string[]
  settings: Record<string, string>
}

export interface DocObject {
  id: string
  name: string
  /** Where its build item places it, in the project's coordinates. */
  transform: Matrix34
  parts: string[]
  settings: Record<string, string>
  group: string | null
}

export type VolumeType = 'part' | 'negative_volume' | 'modifier' | 'support_blocker' | 'support_enforcer'

export interface DocPart {
  id: string
  name: string
  /** A one-object 3MF (`plateMeshUrl`). */
  mesh: BlobPointer
  volume_type: VolumeType
  /** The 1-based filament slot it prints with. */
  slot: number
  /** Where it sits in its object. */
  transform: Matrix34
  settings: Record<string, string>
  provenance: Record<string, string> | null
}

export interface DocGroup {
  id: string
  name: string | null
  objects: string[]
}

export interface PlateDocument {
  version: 1
  plates: DocPlate[]
  objects: Record<string, DocObject>
  parts: Record<string, DocPart>
  groups: Record<string, DocGroup>
  /** The colour of each filament slot, slot 1 first. */
  filaments: string[]
  process_overrides: Record<string, unknown>
}

/** What a document is read from: the shape of the save route's `source` (spec §4.5). */
export type PlateSource = { output_id: string } | { library_file_id: number }

function documentPath(source: PlateSource): string {
  return 'output_id' in source
    ? `/outputs/${encodeURIComponent(source.output_id)}/plate-document`
    : `/library/files/${source.library_file_id}/plate-document`
}

/**
 * How long one answer that core does not serve the area holds: past it the next read asks
 * again, so a tab left open sees the area once core serves it.
 */
export const UNSERVED_RECHECK_MS = 5 * 60_000

/** When a read on this page last found that core does not serve the area; null when none did. */
let unservedAt: number | null = null

/**
 * True while a read on this page found, within `UNSERVED_RECHECK_MS`, that core does not
 * serve `plate-documents`: hosts then draw their fallback at once.
 */
export function plateDocumentsUnserved(): boolean {
  return unservedAt !== null && Date.now() - unservedAt < UNSERVED_RECHECK_MS
}

export function resetPlateDocumentsUnservedForTests(): void {
  unservedAt = null
}

/**
 * The source's plate document, or null when core does not serve the area (a 404 with no
 * `code`). After one such answer the page answers null at once, without asking, for
 * `UNSERVED_RECHECK_MS`. Every
 * other refusal throws its `ApiError`, whose `problem.code` names it
 * (`document_pending`, `unreadable_3mf`, …).
 */
export async function readPlateDocument(source: PlateSource, signal?: AbortSignal): Promise<PlateDocument | null> {
  if (plateDocumentsUnserved()) return null
  try {
    return await request<PlateDocument>(documentPath(source), { signal })
  } catch (cause) {
    if (cause instanceof ApiError && cause.status === 404 && cause.problem.code === undefined) {
      unservedAt = Date.now()
      return null
    }
    throw cause
  }
}

/** A part's mesh, by the name its pointer gives: core's `GET /plate-meshes/{name}`. */
export function plateMeshUrl(mesh: BlobPointer): string {
  return `${API_BASE}/plate-meshes/${encodeURIComponent(mesh.name)}`
}
