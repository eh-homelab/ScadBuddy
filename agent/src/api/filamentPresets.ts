import type { Client } from 'openapi-fetch'
import type { BackendClient } from './backend.js'

// #7204: the filament preset routes. Go serves them (`tools/go/core/internal/filamentpresets`), so
// `pnpm gen:api`, which exports Python's OpenAPI only, has no types for them. These types are
// written by hand from the routes' JSON, as `test-fixtures/filament/preset-wire.json` shows it.

export type PresetSource = '3dfp' | 'bambuddy' | 'manual'
export type PresetMirror = 'sent' | 'pending' | 'failed' | 'bambuddy_owned' | 'none'
/** #9991: a preset's kind; it never changes. A process preset is never mirrored (`mirror` is `none`). */
export type PresetKind = 'filament' | 'process'

/** #9990: a fork's base, as core's `BaseRef` writes it; `version` is the base's current version. */
export interface FilamentPresetBase {
  id: number
  ref: string
  name: string
  version: number
}

/** #9990: a fork of a preset, as its detail's `forks` lists it (core's `ForkRow`). */
export interface FilamentPresetFork {
  id: number
  ref: string
  name: string
  base_version: number
  behind: boolean
}

export interface FilamentPresetRow {
  id: number
  ref: string
  kind: PresetKind
  name: string
  source: PresetSource
  version: number
  type_id: string | null
  printer_model: string | null
  nozzle_diameter: string | null
  filament_type: string | null
  filament_colour: string | null
  compatible_printers: string[]
  sha256: string
  bb_preset_id: number | null
  bb_instance: string | null
  mirror: PresetMirror
  mirror_error: string | null
  mirror_error_at: string | null
  used_by_types: number
  used_by_spools: number
  /** #10123: how many AMS slots' saved presets name the preset's `ref`. */
  used_by_slots: number
  created_at: string
  updated_at: string
  /** #9990: the base a fork pins, and the base's version it pins; both null on a whole preset. */
  base: FilamentPresetBase | null
  base_version: number | null
  /** #9990: the keys a fork sets itself; null on a whole preset. */
  own_keys: string[] | null
  /** #9990: true when the base has a version past the pin. */
  behind: boolean
  /**
   * #9990: the base's changes since the pin, and the changed keys the fork sets itself: empty when it is
   * not behind, null on a whole preset or when they were not read.
   */
  changes: FilamentPresetKeyChange[] | null
  conflicts: string[] | null
  /** #9990: why `changes` could not be read (a document code), else null. */
  changes_error: string | null
}

/** #9991: a Bambu Studio process preset ScadBuddy can copy, as the system list answers it. */
export interface SystemPreset {
  name: string
  compatible_printers: string[]
}

export interface FilamentPresetFromSystem {
  kind: 'process'
  system_name: string
  name: string
  message?: string
}

export interface FilamentPresetVersion {
  version: number
  sha256: string
  made_by: string | null
  made_at: string
  fetch_run_id: string | null
  bb_updated_at: string | null
  /** #9989: the version's commit in the presets repository, null until it is committed. */
  commit: string | null
  /** #9989: the commit message the write stored, or null when its commit uses the default one. */
  message: string | null
  /** #9990: the base and base version this version pinned, both null on a whole version. */
  base_id: number | null
  base_version: number | null
  /** #9990: true when a pull made this version. */
  pulled: boolean
}

export interface FilamentPresetDetail extends FilamentPresetRow {
  versions: FilamentPresetVersion[]
  document: Record<string, unknown> | null
  document_error: string | null
  forks: FilamentPresetFork[]
  /** #10158: how many remembered print choices name the preset as their process, as the delete counts them. */
  used_by_choices: number
  /** #10158: how many quotes of open order items name the preset, as the delete counts them. */
  used_by_quotes: number
}

export interface FilamentPresetKeyChange {
  key: string
  before: unknown
  after: unknown
}

export interface FilamentPresetDiff {
  preset_id: number
  from_version: number
  to_version: number
  changes: FilamentPresetKeyChange[]
}

export interface FilamentPresetEdited {
  changed: boolean
  preset: FilamentPresetDetail | null
}

export interface FilamentPresetMirrorOutcome {
  outcome: string
  preset: FilamentPresetRow
}

export interface FilamentPresetEdit {
  expected_version: number
  name?: string
  set?: Record<string, string | string[]>
  unset?: string[]
  message?: string
}

export interface FilamentPresetRestore {
  version: number
  expected_version: number
  message?: string
}

/** #9990: a fork's pull. `base_version` is the base's version the caller read; `take_base` the conflicts to take from it. */
export interface FilamentPresetPull {
  expected_version: number
  base_version: number
  take_base?: string[]
  message?: string
}

export interface FilamentPresetDetach {
  expected_version: number
  message?: string
}

export interface FilamentPresetRebase {
  base_id: number
  expected_version: number
  message?: string
}

/** #10123: what names a preset, as a `preset_in_use` problem's `used_by` lists it. */
export interface FilamentPresetUsedBy {
  types: { id: string; code: string }[]
  spools: { id: string; number: number }[]
  slots: { printer_id: string; ams_id: number; tray_id: number }[]
  forks: { id: number; ref: string; name: string }[]
  /** Remembered print choices whose `field` (`process_name`) is the ref: a template's (`template`) or a library file's (`library_file_id`). */
  choices: { subject: string; template: string | null; library_file_id: number | null; field: string }[]
  /** Slice quotes an open order item may still print whose setup names the ref in `field` (`process_name` or `filament_overrides`). */
  quotes: { quote_id: string; order_id: string; order_item_id: string; field: string }[]
}

/**
 * #10123: a delete's answer. `bambuddy` is what came of its Bambuddy copy: `deleted`, `gone` (Bambuddy no longer held
 * it), `none` (it had none) or `left` (no Bambuddy is configured, so the copy stays there). `commit` removed its file
 * from the presets repository; null until git has taken it.
 */
export interface FilamentPresetDeleted {
  preset_id: number
  ref: string
  version: number
  bambuddy: 'deleted' | 'gone' | 'none' | 'left'
  commit: string | null
}

type Problem = {
  code?: string
  detail?: string
  title?: string
  current_version?: number
  current_base_version?: number
  key?: string
  used_by?: FilamentPresetUsedBy
}
type Failure = { default: { headers: Record<string, unknown>; content: { 'application/problem+json': Problem } } }

export interface FilamentPresetPaths {
  '/api/v1/filament/presets': {
    get: {
      parameters: { query?: { kind?: PresetKind; source?: PresetSource; type_id?: string }; header?: never; path?: never; cookie?: never }
      requestBody?: never
      responses: { 200: { headers: Record<string, unknown>; content: { 'application/json': FilamentPresetRow[] } } } & Failure
    }
  }
  '/api/v1/filament/presets/system': {
    get: {
      parameters: { query: { kind: 'process' }; header?: never; path?: never; cookie?: never }
      requestBody?: never
      responses: { 200: { headers: Record<string, unknown>; content: { 'application/json': SystemPreset[] } } } & Failure
    }
  }
  '/api/v1/filament/presets/from-system': {
    post: {
      parameters: { query?: never; header: { 'Idempotency-Key': string }; path?: never; cookie?: never }
      requestBody: { content: { 'application/json': FilamentPresetFromSystem } }
      responses: { 201: { headers: Record<string, unknown>; content: { 'application/json': FilamentPresetDetail } } } & Failure
    }
  }
  '/api/v1/filament/presets/{preset_id}': {
    get: {
      parameters: { query?: never; header?: never; path: { preset_id: number }; cookie?: never }
      requestBody?: never
      responses: { 200: { headers: Record<string, unknown>; content: { 'application/json': FilamentPresetDetail } } } & Failure
    }
    patch: {
      parameters: { query?: never; header: { 'Idempotency-Key': string }; path: { preset_id: number }; cookie?: never }
      requestBody: { content: { 'application/json': FilamentPresetEdit } }
      responses: { 200: { headers: Record<string, unknown>; content: { 'application/json': FilamentPresetEdited } } } & Failure
    }
    delete: {
      parameters: {
        query: { expected_version: number }
        header: { 'Idempotency-Key': string }
        path: { preset_id: number }
        cookie?: never
      }
      requestBody?: never
      responses: { 200: { headers: Record<string, unknown>; content: { 'application/json': FilamentPresetDeleted } } } & Failure
    }
  }
  '/api/v1/filament/presets/{preset_id}/copy': {
    post: {
      parameters: { query?: never; header: { 'Idempotency-Key': string }; path: { preset_id: number }; cookie?: never }
      requestBody: { content: { 'application/json': { name: string; message?: string } } }
      responses: { 201: { headers: Record<string, unknown>; content: { 'application/json': FilamentPresetDetail } } } & Failure
    }
  }
  '/api/v1/filament/presets/{preset_id}/restore': {
    post: {
      parameters: { query?: never; header: { 'Idempotency-Key': string }; path: { preset_id: number }; cookie?: never }
      requestBody: { content: { 'application/json': FilamentPresetRestore } }
      responses: { 200: { headers: Record<string, unknown>; content: { 'application/json': FilamentPresetEdited } } } & Failure
    }
  }
  '/api/v1/filament/presets/{preset_id}/fork': {
    post: {
      parameters: { query?: never; header: { 'Idempotency-Key': string }; path: { preset_id: number }; cookie?: never }
      requestBody: { content: { 'application/json': { name: string; type_id?: string; message?: string } } }
      responses: { 201: { headers: Record<string, unknown>; content: { 'application/json': FilamentPresetDetail } } } & Failure
    }
  }
  '/api/v1/filament/presets/{preset_id}/pull': {
    post: {
      parameters: { query?: never; header: { 'Idempotency-Key': string }; path: { preset_id: number }; cookie?: never }
      requestBody: { content: { 'application/json': FilamentPresetPull } }
      responses: { 200: { headers: Record<string, unknown>; content: { 'application/json': FilamentPresetEdited } } } & Failure
    }
  }
  '/api/v1/filament/presets/{preset_id}/detach': {
    post: {
      parameters: { query?: never; header: { 'Idempotency-Key': string }; path: { preset_id: number }; cookie?: never }
      requestBody: { content: { 'application/json': FilamentPresetDetach } }
      responses: { 200: { headers: Record<string, unknown>; content: { 'application/json': FilamentPresetEdited } } } & Failure
    }
  }
  '/api/v1/filament/presets/{preset_id}/rebase': {
    post: {
      parameters: { query?: never; header: { 'Idempotency-Key': string }; path: { preset_id: number }; cookie?: never }
      requestBody: { content: { 'application/json': FilamentPresetRebase } }
      responses: { 200: { headers: Record<string, unknown>; content: { 'application/json': FilamentPresetEdited } } } & Failure
    }
  }
  '/api/v1/filament/presets/{preset_id}/mirror': {
    post: {
      parameters: { query?: never; header?: never; path: { preset_id: number }; cookie?: never }
      requestBody?: never
      responses: { 200: { headers: Record<string, unknown>; content: { 'application/json': FilamentPresetMirrorOutcome } } } & Failure
    }
  }
  '/api/v1/filament/presets/{preset_id}/diff': {
    get: {
      parameters: {
        query?: { from_version?: number; to_version?: number }
        header?: never
        path: { preset_id: number }
        cookie?: never
      }
      requestBody?: never
      responses: { 200: { headers: Record<string, unknown>; content: { 'application/json': FilamentPresetDiff } } } & Failure
    }
  }
}

/**
 * The backend client typed for these routes. It is the same client: same base URL, headers,
 * credential and fetch.
 */
export const filamentPresetClient = (backend: BackendClient): Client<FilamentPresetPaths> =>
  backend as unknown as Client<FilamentPresetPaths>
