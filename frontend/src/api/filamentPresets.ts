import { ApiError, request } from './client'

/**
 * #7204 — the filament preset routes. Go serves them (`tools/go/core/internal/filamentpresets`),
 * so `pnpm gen:api`, which exports Python's OpenAPI only, has no types for them (plan N8). These
 * types are written by hand from the routes' JSON, as `test-fixtures/filament/preset-wire.json`
 * shows it; `agent/src/api/filamentPresets.ts` holds the same shapes.
 */

/** #9991 — a filament preset, or a process preset of ScadBuddy's own (a `manual` one, never sent to Bambuddy). */
export type PresetKind = 'filament' | 'process'
export type PresetSource = '3dfp' | 'bambuddy' | 'manual'
/** `none`: a process preset, which is never sent to Bambuddy. */
export type PresetMirror = 'sent' | 'pending' | 'failed' | 'bambuddy_owned' | 'none'

export interface PresetRow {
  id: number
  /** `sb-<id>`. */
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
  /** #10123 — how many AMS slots' saved presets name the preset's `ref`. */
  used_by_slots: number
  created_at: string
  updated_at: string
  /** The preset a fork follows, at the base's current version; null for a whole preset. */
  base: PresetBaseRef | null
  /** The base's version the fork is pinned to. */
  base_version: number | null
  /** The keys the fork sets itself (always `name`); null for a whole preset. */
  own_keys: string[] | null
  /** The base has a newer version than the pin. */
  behind: boolean
  /** The keys that differ between the base at the pin and now: empty when not behind, null for a whole preset or when the base's documents were not read. */
  changes: PresetKeyChange[] | null
  /** The changed keys the fork sets itself: null or empty where `changes` is. */
  conflicts: string[] | null
  /** Why `changes` is null on a behind fork: the document code of the base's read. */
  changes_error: string | null
}

export interface PresetBaseRef {
  id: number
  ref: string
  name: string
  /** The base's current version. */
  version: number
}

/** A fork of a preset, as the base's detail lists it, by name. */
export interface PresetForkRow {
  id: number
  ref: string
  name: string
  base_version: number
  behind: boolean
}

export interface PresetVersion {
  version: number
  sha256: string
  made_by: string | null
  made_at: string
  fetch_run_id: string | null
  bb_updated_at: string | null
  /** The version's commit in `data/filament-presets` (40 hex), or null until git has committed it. */
  commit: string | null
  /** The commit message the write stored, or null when it stored none and the commit took the default one. */
  message: string | null
  /** The base and its version this version was pinned to, or null for a whole preset's version. */
  base_id: number | null
  base_version: number | null
  /** A pull wrote this version. */
  pulled: boolean
}

export interface PresetDetail extends PresetRow {
  versions: PresetVersion[]
  document: Record<string, unknown> | null
  document_error: string | null
  forks: PresetForkRow[]
  /** #10158 — how many remembered print choices name the preset as their process, as the delete counts them. */
  used_by_choices: number
  /** #10158 — how many quotes of open order items name the preset, as the delete counts them. */
  used_by_quotes: number
}

export interface PresetKeyChange {
  key: string
  before: unknown
  after: unknown
}

export interface PresetDiff {
  preset_id: number
  from_version: number
  to_version: number
  changes: PresetKeyChange[]
}

/** The list as `listPresets` gives it: `served` is false when the server has no presets area (a bare 404, plan N5). */
export interface PresetList {
  rows: PresetRow[]
  served: boolean
}

const PATH = '/filament/presets'

/** The `code` a failed call's problem carries (`preset_not_found`, `document_missing` …), or null. */
export function problemCode(cause: unknown): string | null {
  if (!(cause instanceof ApiError)) return null
  const code = (cause.problem as unknown as { code?: unknown }).code
  return typeof code === 'string' ? code : null
}

/** A 404 with no problem `code`: the server has no such route (the presets area is not switched on). */
export const routeMissing = (cause: unknown): boolean => cause instanceof ApiError && cause.status === 404 && problemCode(cause) === null

/** The presets of `kind`; the server answers filament presets when it is left out. */
export async function listPresets(query: { kind?: PresetKind; source?: PresetSource; typeId?: string } = {}): Promise<PresetList> {
  const params = new URLSearchParams()
  if (query.kind) params.set('kind', query.kind)
  if (query.source) params.set('source', query.source)
  if (query.typeId) params.set('type_id', query.typeId)
  const text = params.toString()
  try {
    return { rows: await request<PresetRow[]>(text ? `${PATH}?${text}` : PATH), served: true }
  } catch (cause) {
    if (routeMissing(cause)) return { rows: [], served: false }
    throw cause
  }
}

export const getPreset = (id: number): Promise<PresetDetail> => request<PresetDetail>(`${PATH}/${id}`)

export function diffPreset(id: number, from?: number, to?: number): Promise<PresetDiff> {
  const params = new URLSearchParams()
  if (from !== undefined) params.set('from_version', String(from))
  if (to !== undefined) params.set('to_version', String(to))
  const text = params.toString()
  return request<PresetDiff>(`${PATH}/${id}/diff${text ? `?${text}` : ''}`)
}

/** The body of an edit: `set` takes a text or a list of texts for each key, `unset` the keys to remove. */
export interface PresetEdit {
  expected_version: number
  name?: string
  set?: Record<string, string | string[]>
  unset?: string[]
  /** The commit message: 1 to 2000 characters, its first line (the subject) not blank and at most 200. */
  message?: string
}

/** The bounds of a commit message, as Go's `withMessage` and `preset_writes.py` `CommitMessage` check it. */
export const MESSAGE_MAX = 2000
export const SUBJECT_MAX = 200

/** Python's whitespace for `str.strip()`, as Go's `pythonSpace` spells it: Unicode White_Space, and U+001C to U+001F. */
const isPythonSpace = (cp: number) =>
  (cp >= 0x09 && cp <= 0x0d) ||
  (cp >= 0x1c && cp <= 0x20) ||
  cp === 0x85 ||
  cp === 0xa0 ||
  cp === 0x1680 ||
  (cp >= 0x2000 && cp <= 0x200a) ||
  cp === 0x2028 ||
  cp === 0x2029 ||
  cp === 0x202f ||
  cp === 0x205f ||
  cp === 0x3000

/** A commit message's subject: the text before the first line break, less one `\r` (`preset_history.py` `split_message`). */
export const subjectOf = (message: string) => message.split('\n', 1)[0]!.replace(/\r$/, '')

/** Whether a text is only Python's whitespace (so a subject made of it is blank). */
export const isBlank = (text: string) => Array.from(text).every((char) => isPythonSpace(char.codePointAt(0)!))

/** The length in code points, as Go and Python count characters. */
export const charCount = (text: string) => Array.from(text).length

/** The body of a restore: the old `version` becomes the next one when the preset is still at `expected_version`. */
export interface PresetRestore {
  version: number
  expected_version: number
  message?: string
}

/** The answer of an edit and of a restore. */
export interface PresetEdited {
  changed: boolean
  preset: PresetDetail
}

export type MirrorOutcome = 'sent' | 'failed' | 'busy' | 'in_sync' | 'pending'

export interface MirrorAgainResult {
  outcome: MirrorOutcome
  preset: PresetRow
}

/**
 * The writes. Each one but "Send again" needs an `Idempotency-Key`: one for each opened form, sent again
 * unchanged after a 503 `preset_write_pending`. A copy answers 201 with the new preset.
 */
export const copyPreset = (id: number, name: string, key: string, message?: string): Promise<PresetDetail> =>
  request<PresetDetail>(`${PATH}/${id}/copy`, { method: 'POST', body: JSON.stringify(message === undefined ? { name } : { name, message }), headers: { 'Idempotency-Key': key } })

/** An edit of a manual preset: a new version when something changed (`changed`), else the same one. */
export const editPreset = (id: number, body: PresetEdit, key: string): Promise<PresetEdited> =>
  request<PresetEdited>(`${PATH}/${id}`, { method: 'PATCH', body: JSON.stringify(body), headers: { 'Idempotency-Key': key } })

/** A restore of a manual preset's old version as its next version, keyed as an edit is. `changed` is false when that version's document is the current one. */
export const restorePreset = (id: number, body: PresetRestore, key: string): Promise<PresetEdited> =>
  request<PresetEdited>(`${PATH}/${id}/restore`, { method: 'POST', body: JSON.stringify(body), headers: { 'Idempotency-Key': key } })

/**
 * A pull of the base's version `base_version` (the one the person saw) into a fork at `expected_version`.
 * Each conflict keeps the fork's value unless `take_base` names it. The server reads an empty `take_base` as left out.
 */
export interface PresetPull {
  expected_version: number
  base_version: number
  take_base?: string[]
  message?: string
}

/** A detach: the fork's document as a whole preset, with no base. */
export interface PresetDetach {
  expected_version: number
  message?: string
}

/** A re-base of a manual preset onto `base_id`: it keeps the keys that differ from that base. */
export interface PresetRebase {
  base_id: number
  expected_version: number
  message?: string
}

/** The most stored presets a chain of forks holds, the whole preset at its root included (`preset_forks.py` `MAX_DEPTH`). */
export const MAX_FORK_DEPTH = 4

const keyedPost = <T>(path: string, body: unknown, key: string) =>
  request<T>(`${PATH}${path}`, { method: 'POST', body: JSON.stringify(body), headers: { 'Idempotency-Key': key } })

/**
 * A new manual preset that follows the preset `id` and sets only its name. Answers 201 with the fork, as a copy does.
 * The fork has the spool type `typeId` when given, else the base's.
 */
export const forkPreset = (id: number, name: string, key: string, message?: string, typeId?: string): Promise<PresetDetail> =>
  keyedPost<PresetDetail>(`/${id}/fork`, { name, ...(typeId === undefined ? {} : { type_id: typeId }), ...(message === undefined ? {} : { message }) }, key)

export const pullPreset = (id: number, body: PresetPull, key: string): Promise<PresetEdited> => keyedPost<PresetEdited>(`/${id}/pull`, body, key)

export const detachPreset = (id: number, body: PresetDetach, key: string): Promise<PresetEdited> => keyedPost<PresetEdited>(`/${id}/detach`, body, key)

export const rebasePreset = (id: number, body: PresetRebase, key: string): Promise<PresetEdited> => keyedPost<PresetEdited>(`/${id}/rebase`, body, key)

/** A Bambu Studio process preset of the image's profile tree, and the printers it names. */
export interface SystemPreset {
  name: string
  compatible_printers: string[]
}

/** Bambu Studio's process presets. The server reads its profile tree for them, which can take seconds. */
export const listSystemPresets = (kind: 'process'): Promise<SystemPreset[]> => request<SystemPreset[]>(`${PATH}/system?kind=${kind}`)

/** The body of a copy of a Bambu process: a `manual` process preset that inherits `system_name`, named other than it. */
export interface PresetFromSystem {
  kind: 'process'
  system_name: string
  name: string
  message?: string
}

/** A copy of a Bambu process, keyed as every write is; answers 201 with the new preset. */
export const presetFromSystem = (body: PresetFromSystem, key: string): Promise<PresetDetail> => keyedPost<PresetDetail>('/from-system', body, key)

/** "Send again" needs no key: the server joins a send that is open. */
export const mirrorPreset = (id: number): Promise<MirrorAgainResult> => request<MirrorAgainResult>(`${PATH}/${id}/mirror`, { method: 'POST' })

/** #10123 — what names a preset, as a `preset_in_use` problem's `used_by` lists it. */
export interface PresetUsedBy {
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
 * #10123 — a delete's answer: the version it was at, what came of its Bambuddy copy (`deleted`,
 * `gone` when Bambuddy no longer held it, `none`, or `left` when no Bambuddy is set up) and the
 * commit that removed its file from the presets repository, null until git has taken it.
 */
export interface PresetDeleted {
  preset_id: number
  ref: string
  version: number
  bambuddy: 'deleted' | 'gone' | 'none' | 'left'
  commit: string | null
}

/** A delete of a preset nothing uses, at the version the person saw, keyed as the other writes are. */
export const deletePreset = (id: number, expectedVersion: number, key: string): Promise<PresetDeleted> =>
  request<PresetDeleted>(`${PATH}/${id}?expected_version=${expectedVersion}`, { method: 'DELETE', headers: { 'Idempotency-Key': key } })
