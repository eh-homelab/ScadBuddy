import { HttpResponse, http } from 'msw'
import {
  charCount,
  isBlank,
  MAX_FORK_DEPTH,
  MESSAGE_MAX,
  subjectOf,
  SUBJECT_MAX,
  type PresetDeleted,
  type PresetDetach,
  type PresetDetail,
  type PresetDiff,
  type PresetEdit,
  type PresetFromSystem,
  type PresetKeyChange,
  type PresetKind,
  type PresetPull,
  type PresetRebase,
  type PresetRestore,
  type PresetRow,
  type PresetSource,
  type PresetVersion,
  type SystemPreset,
} from '../../../api/filamentPresets'
import { hasMockType } from './index'
import { T } from './seed'

/**
 * #7204 — the preset routes (`tools/go/core/internal/filamentpresets`): the list, a preset and the
 * diff of two of its versions. Seeded with a `3dfp` preset (sent), a `bambuddy` one, a `manual`
 * one with two versions whose mirror failed (its first not committed yet, its second with a
 * message), and a `manual` one whose first version has no document (`LOST_PRESET`).
 * `presetsOff()` is the server before the area is switched on: a bare 404, with no `code`, on
 * every path (plan N5). The writes (copy, edit, restore, send again) answer as `writes.go` does:
 * 428 with no `Idempotency-Key`, 409 `version_moved` and `not_manual`, 409 `name_taken` with
 * `preset_ref` for a copy, an edit, a restore or a fork that would give a name another preset of
 * the kind has (#10093, `nameTaken`), and 503
 * `writes_not_configured` after `writesOff()`. The checks run in Go's order: the key (428) first,
 * then the body (R7: 422 `key_refused` and `invalid_input`, and a commit message as `withMessage`
 * checks it), then the preset (404), `not_manual` and `version_moved`; a restore then answers 404
 * `version_not_found` and 409 `document_missing` as `_restore_once` does. `writePending()` answers
 * 503 `preset_write_pending`, and `mirrorShows()` answers a send again with a refusal (409
 * `mirror_off`, `not_configured`, `instance_changed`) or an outcome (`busy`, `pending`, `failed`).
 * One key with one body answers the first result again. A body that is not a JSON object is 422
 * `invalid_input`, and `keyReused()` answers each keyed write 422
 * `idempotency_key_reused`, as the activity does for one key sent with another body.
 * Key sets are tested against `test-fixtures/filament/preset-wire.json`.
 *
 * #9990 — forks: `FORK_BASE` (a `3dfp` preset at version 2) is the base of `BEHIND_FORK`, pinned
 * at its version 1 (behind, with a conflict on the colour it sets), and of `EVEN_FORK`, pinned at
 * version 2. A preset's pin is its current version's. The fork, pull, detach and re-base writes
 * merge and compare as `backend/scadbuddy/filament/preset_forks.py` does (`clean`, `merge`,
 * `fork_changes`, `conflicts`, `pulled`, `rebased_own`), refuse as `preset_fork_writes.py`
 * does, and an edit or a restore of a fork keeps or restores its pin as `preset_writes.py` does.
 *
 * #9991 — process presets: each row has a `kind`, and the list answers one kind (`filament` when
 * `?kind=` is left out). `PROCESS_PRESET` is a copy of a Bambu process and `PROCESS_FORK` a fork
 * of it. A process preset is never sent (`mirror` `none`; a send again is 409 `not_mirrored`), a
 * fork of it has no type, and a re-base across kinds is 409 `kind_mismatch`. `SYSTEM_PRESETS` is
 * the image's Bambu processes, which `GET …/system?kind=process` answers, and `POST …/from-system`
 * copies one as `systemcopy.go` and `process_presets.py` do; `noSystemPresets()` is an image with
 * no profile tree (503 `no_system_presets`). `DROPPED_PROCESS` inherits a Bambu process the tree
 * lacks, so `POST /print/process-values` (`mocks/features/processValues.ts`) lists it as dropped (#10020).
 *
 * #9992 — a filament preset's process values: `PROCESS_VALUES` holds a `process_overrides` map and
 * `PROCESS_VALUES_FORK` owns one of its values by the dotted key `process_overrides.<key>`.
 */

const BASE = '/api/v1/filament/presets'

/** The preset whose version 1 has no document: its diff is 409 `document_missing`. */
export const LOST_PRESET = 4
/** A `3dfp` preset at version 2, the base of `BEHIND_FORK` and `EVEN_FORK`. */
export const FORK_BASE = 6
/** A fork of `FORK_BASE` pinned at its version 1, which sets its own colour: behind, with that colour a conflict. */
export const BEHIND_FORK = 7
/** A fork of `FORK_BASE` pinned at its current version. */
export const EVEN_FORK = 8
/** A process preset over the Bambu process `0.20mm Standard @BBL H2C`. */
export const PROCESS_PRESET = 9
/** A fork of `PROCESS_PRESET` pinned at its current version. */
export const PROCESS_FORK = 10
/** A manual filament preset whose document holds process values (`process_overrides`, #9992). */
export const PROCESS_VALUES = 11
/** A fork of `PROCESS_VALUES` pinned at its current version, which sets its own `outer_wall_speed`. */
export const PROCESS_VALUES_FORK = 12
/** A process preset over a Bambu process the tree lacks, which the native slicer does not offer (#10020). */
export const DROPPED_PROCESS = 13
/** Why the native slicer drops `DROPPED_PROCESS`, as `POST /print/process-values` lists it. */
export const DROPPED_PROCESS_REASON = 'preset Retired 0.20mm Standard inherits 0.20mm Standard @BBL X1E: no such preset'

/** The Bambu Studio version the mock's profile tree is, as a copy's default message names it. */
const BAMBU_STUDIO_VERSION = '02.05.00.66'

const h2c = (...sizes: string[]) => sizes.map((size) => `Bambu Lab H2C ${size} nozzle`)

/** The image's Bambu process presets, in the tree's order. */
export const SYSTEM_PRESETS: SystemPreset[] = [
  { name: '0.08mm High Quality @BBL H2C', compatible_printers: h2c('0.4') },
  { name: '0.10mm Standard @BBL H2C 0.2 nozzle', compatible_printers: h2c('0.2') },
  { name: '0.12mm Fine @BBL H2C', compatible_printers: h2c('0.4') },
  { name: '0.16mm Optimal @BBL H2C', compatible_printers: h2c('0.4') },
  { name: '0.20mm Standard @BBL H2C', compatible_printers: h2c('0.4') },
  { name: '0.20mm Strength @BBL H2C', compatible_printers: h2c('0.4') },
  { name: '0.20mm Standard @BBL X1C', compatible_printers: ['Bambu Lab X1 Carbon 0.4 nozzle', 'Bambu Lab X1 0.4 nozzle', 'Bambu Lab P1S 0.4 nozzle'] },
  { name: '0.24mm Draft @BBL H2C', compatible_printers: h2c('0.4') },
  { name: '0.28mm Extra Draft @BBL H2C', compatible_printers: h2c('0.4', '0.6') },
  { name: '0.30mm Standard @BBL H2C 0.6 nozzle', compatible_printers: h2c('0.6') },
  { name: '0.40mm Standard @BBL H2C 0.8 nozzle', compatible_printers: h2c('0.8') },
]

type Doc = Record<string, unknown>
/** The fork fields of a row, which the mock works out at each read (`viewOf`). */
type ForkFields = 'base' | 'base_version' | 'own_keys' | 'behind' | 'changes' | 'conflicts' | 'changes_error'
type StoredRow = Omit<PresetRow, ForkFields>
interface StoredVersion {
  version: PresetVersion
  document: Doc | null
  /** The keys a fork version sets itself; a fork version stored with none owns only `name`. */
  own_keys?: string[]
}
interface Seeded {
  row: StoredRow
  versions: StoredVersion[]
  /** #10158 — the remembered print choices and open order quotes that name the preset (none when left out). */
  uses?: { choices: number; quotes: number }
}
interface Pin {
  base_id: number
  base_version: number
  own_keys: string[]
}

const SHA = (n: number) => String(n).padStart(64, 'a')
/** A commit's 40 hex digits for a version made in the mock. */
const COMMIT = (n: number) => String(n).padStart(40, 'c')

function seeded(): Seeded[] {
  const row = (id: number, source: PresetSource, over: Partial<StoredRow>): StoredRow => ({
    id,
    ref: `sb-${id}`,
    kind: 'filament',
    name: `Preset ${id}`,
    source,
    version: 1,
    type_id: null,
    printer_model: 'H2C',
    nozzle_diameter: '0.4',
    filament_type: 'PLA',
    filament_colour: null,
    compatible_printers: ['Bambu Lab H2C 0.4 nozzle'],
    sha256: SHA(id),
    bb_preset_id: null,
    bb_instance: null,
    mirror: 'sent',
    mirror_error: null,
    mirror_error_at: null,
    used_by_types: 0,
    used_by_spools: 0,
    used_by_slots: 0,
    created_at: '2026-11-26T10:00:00Z',
    updated_at: '2026-11-26T12:30:00.123456Z',
    ...over,
  })
  const version = (n: number, made_by: string | null, sha: string, commit: string | null = sha.slice(-40), message: string | null = null): PresetVersion => ({
    version: n,
    sha256: sha,
    made_by,
    made_at: '2026-11-26T12:30:00.123456Z',
    fetch_run_id: null,
    bb_updated_at: null,
    commit,
    message,
    base_id: null,
    base_version: null,
    pulled: false,
  })
  const forkVersion = (n: number, sha: string, baseVersion: number, message: string, baseId = FORK_BASE): PresetVersion => ({
    ...version(n, 'fork', sha, sha.slice(-40), message),
    base_id: baseId,
    base_version: baseVersion,
  })
  /** A process row: `manual`, with no type, Bambuddy id, filament fields or mirror. */
  const processRow = (id: number, name: string): StoredRow =>
    row(id, 'manual', { kind: 'process', name, printer_model: null, nozzle_diameter: null, filament_type: null, mirror: 'none', created_at: '2026-12-06T13:00:00Z', updated_at: '2026-12-06T13:00:00Z' })
  const standard = { inherits: '0.20mm Standard @BBL H2C', compatible_printers: h2c('0.4') }
  const matte = (nozzle: string, colour: string) => ({ name: 'Bambu PLA Matte @H2C 0.4', nozzle_temperature: [nozzle], filament_colour: [colour] })
  return [
    {
      row: row(1, '3dfp', {
        name: 'Bambu PLA Basic @H2C 0.4',
        type_id: T.JADE,
        filament_colour: '#FFFFFF',
        bb_preset_id: 41,
        bb_instance: 'bambuddy.example',
        used_by_types: 1,
        used_by_spools: 2,
      }),
      versions: [{ version: version(1, 'profile_fetch', SHA(1)), document: { name: 'Bambu PLA Basic @H2C 0.4', nozzle_temperature: ['220'] } }],
    },
    {
      row: row(2, 'bambuddy', { name: 'Bambuddy PETG HF', filament_type: 'PETG', bb_preset_id: 12, bb_instance: 'bambuddy.example', mirror: 'bambuddy_owned' }),
      versions: [{ version: version(1, 'bambuddy_pull', SHA(2)), document: { name: 'Bambuddy PETG HF', nozzle_temperature: ['250'] } }],
    },
    {
      row: row(3, 'manual', {
        name: 'My PLA, slower',
        version: 2,
        sha256: SHA(32),
        mirror: 'failed',
        mirror_error: 'Bambuddy did not answer. The next pull sends it again.',
        mirror_error_at: '2026-11-26T12:31:00.000000Z',
      }),
      versions: [
        { version: version(1, 'copy', SHA(31), null), document: { name: 'My PLA, slower', nozzle_temperature: ['215'], filament_max_volumetric_speed: ['12'] } },
        {
          version: version(2, 'edit', SHA(32), '3b18e5120c4d9f7a6e1b0c2d3e4f5a6b7c8d9e0f', 'Slower for the 0.2 nozzle\n\nIt strung at the old speed.'),
          document: { name: 'My PLA, slower', nozzle_temperature: ['220'], filament_max_volumetric_speed: ['10'] },
        },
      ],
    },
    {
      row: row(LOST_PRESET, 'manual', { name: 'My PETG, lost', filament_type: 'PETG', version: 2, sha256: SHA(42), mirror: 'pending' }),
      versions: [
        { version: version(1, 'copy', SHA(41)), document: null },
        { version: version(2, 'edit', SHA(42)), document: { name: 'My PETG, lost', nozzle_temperature: ['245'] } },
      ],
    },
    {
      row: row(5, '3dfp', { name: 'Zed PETG HF @H2C 0.4', filament_type: 'PETG', type_id: T.ORANGE, filament_colour: '#FF6A13' }),
      versions: [{ version: version(1, 'profile_fetch', SHA(5)), document: { name: 'Zed PETG HF @H2C 0.4', nozzle_temperature: ['250'] } }],
    },
    {
      row: row(FORK_BASE, '3dfp', { name: 'Bambu PLA Matte @H2C 0.4', type_id: T.JADE, filament_colour: '#F5F5F5', version: 2, sha256: SHA(62) }),
      versions: [
        { version: version(1, 'profile_fetch', SHA(61)), document: matte('220', '#FFFFFF') },
        { version: version(2, 'profile_fetch', SHA(62)), document: matte('225', '#F5F5F5') },
      ],
    },
    {
      // Named apart from its base, so the list's order by name would not put it under the base.
      row: row(BEHIND_FORK, 'manual', { name: 'Signal Red PLA Matte', type_id: T.JADE, filament_colour: '#C12E1F' }),
      versions: [
        {
          version: forkVersion(1, SHA(BEHIND_FORK), 1, `Fork sb-${BEHIND_FORK} from sb-${FORK_BASE} version 1`),
          document: { name: 'Signal Red PLA Matte', nozzle_temperature: ['220'], filament_colour: ['#C12E1F'] },
          own_keys: ['filament_colour', 'name'],
        },
      ],
    },
    {
      row: row(EVEN_FORK, 'manual', { name: 'Arctic Blue PLA Matte', type_id: T.JADE, filament_colour: '#3A7BD5', mirror: 'pending' }),
      versions: [
        {
          version: forkVersion(1, SHA(EVEN_FORK), 2, `Fork sb-${EVEN_FORK} from sb-${FORK_BASE} version 2`),
          document: { name: 'Arctic Blue PLA Matte', nozzle_temperature: ['225'], filament_colour: ['#3A7BD5'] },
          own_keys: ['filament_colour', 'name'],
        },
      ],
    },
    {
      row: processRow(PROCESS_PRESET, 'Draft 0.20mm Standard @H2C'),
      uses: { choices: 1, quotes: 1 },
      versions: [
        {
          version: version(1, 'api', SHA(PROCESS_PRESET), COMMIT(PROCESS_PRESET * 100 + 1), `Copy "0.20mm Standard @BBL H2C" from Bambu Studio ${BAMBU_STUDIO_VERSION}`),
          document: { name: 'Draft 0.20mm Standard @H2C', ...standard },
        },
      ],
    },
    {
      row: processRow(PROCESS_FORK, 'Draft, four walls'),
      versions: [
        {
          version: forkVersion(1, SHA(PROCESS_FORK), 1, `Fork sb-${PROCESS_FORK} from sb-${PROCESS_PRESET} version 1`, PROCESS_PRESET),
          document: { name: 'Draft, four walls', ...standard, wall_loops: '4' },
          own_keys: ['name', 'wall_loops'],
        },
      ],
    },
    {
      row: row(PROCESS_VALUES, 'manual', { name: 'Quiet PLA walls' }),
      versions: [
        {
          version: version(1, 'copy', SHA(PROCESS_VALUES)),
          document: { name: 'Quiet PLA walls', nozzle_temperature: ['220'], process_overrides: { bridge_flow: '0.9', outer_wall_speed: '120' } },
        },
      ],
    },
    {
      row: row(PROCESS_VALUES_FORK, 'manual', { name: 'Quiet PLA walls, slower' }),
      versions: [
        {
          version: forkVersion(1, SHA(PROCESS_VALUES_FORK), 1, `Fork sb-${PROCESS_VALUES_FORK} from sb-${PROCESS_VALUES} version 1`, PROCESS_VALUES),
          document: { name: 'Quiet PLA walls, slower', nozzle_temperature: ['220'], process_overrides: { bridge_flow: '0.9', outer_wall_speed: '80' } },
          own_keys: ['name', 'process_overrides.outer_wall_speed'],
        },
      ],
    },
    {
      row: processRow(DROPPED_PROCESS, 'Retired 0.20mm Standard'),
      versions: [
        {
          version: version(1, 'api', SHA(DROPPED_PROCESS)),
          document: { name: 'Retired 0.20mm Standard', inherits: '0.20mm Standard @BBL X1E', compatible_printers: h2c('0.4') },
        },
      ],
    },
  ]
}

type MirrorForced = 'mirror_off' | 'not_configured' | 'instance_changed' | 'busy' | 'pending' | 'failed'

let presets = seeded()
let off = false
let noWrites = false
let pendingWrites = false
let reusedKeys = false
let mirrorForced: MirrorForced | null = null
let noTree = false
let answered = new Map<string, unknown>()

/** The server before the presets area is switched on: a bare 404 with no `code` on every preset path. */
export function presetsOff(on = true) {
  off = on
}

/** The server with the area on but no writes (no Temporal): 503 `writes_not_configured` on each write. */
export function writesOff(on = true) {
  noWrites = on
}

/** The server whose write does not finish in time: 503 `preset_write_pending` on each write. */
export function writePending(on = true) {
  pendingWrites = on
}

/** The ledger that holds each key with another body: 422 `idempotency_key_reused` on each keyed write. */
export function keyReused(on = true) {
  reusedKeys = on
}

/** What a send again answers: a refusal or an outcome of the mirror. `null` is the plain answer. */
export function mirrorShows(forced: MirrorForced | null) {
  mirrorForced = forced
}

/** The image with no Bambu Studio profile tree: 503 `no_system_presets` on the list and on a copy. */
export function noSystemPresets(on = true) {
  noTree = on
}

export function reset() {
  presets = seeded()
  noTree = false
  off = false
  noWrites = false
  pendingWrites = false
  reusedKeys = false
  mirrorForced = null
  answered = new Map()
}

const problem = (status: number, code: string, detail: string, extra: Record<string, unknown> = {}) =>
  HttpResponse.json({ type: 'about:blank', title: detail, status, detail, code, ...extra }, { status, headers: { 'Content-Type': 'application/problem+json' } })

const KEY_REQUIRED = 'https://scadbuddy.dev/problems/crud/idempotency-key-required'
const keyRequired = () =>
  HttpResponse.json(
    { type: KEY_REQUIRED, title: 'Precondition Required', status: 428, detail: 'This write needs an Idempotency-Key header. Nothing was done.' },
    { status: 428, headers: { 'Content-Type': 'application/problem+json' } },
  )

const bare404 = () => new HttpResponse(null, { status: 404 })

const find = (raw: number | string | readonly string[] | undefined) => presets.find((one) => String(one.row.id) === String(raw))

const versionOf = (one: Seeded, version: number) => one.versions.find((v) => v.version.version === version)
const currentOf = (one: Seeded) => versionOf(one, one.row.version)

/** The pin of a stored version, or null for a whole preset's version. */
function pinOfVersion(stored: StoredVersion | undefined): Pin | null {
  const { base_id, base_version } = stored?.version ?? {}
  if (base_id == null || base_version == null) return null
  return { base_id, base_version, own_keys: stored!.own_keys ?? [NAME] }
}

/** A preset's pin: its current version's. */
const pinOf = (one: Seeded) => pinOfVersion(currentOf(one))

const NAME = 'name'
const HEADER_KEY = '_scadbuddy'

/** `strip_credentials`: the value less every credential key, in nested objects and in lists too. */
const stripped = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(stripped)
  if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).filter(([key]) => !isCredential(key)).map(([key, one]) => [key, stripped(one)]))
  return value
}
/** `clean`: the document less its credential keys, at any depth, and the fork header. */
const clean = (doc: Doc): Doc => Object.fromEntries(Object.entries(stripped(doc) as Doc).filter(([key]) => key !== HEADER_KEY))
const PROCESS_OVERRIDES = 'process_overrides'
const PROCESS_PREFIX = `${PROCESS_OVERRIDES}.`
const isMap = (value: unknown): value is Doc => value !== null && typeof value === 'object' && !Array.isArray(value)
/** `flat`: each member of the document's `process_overrides` map as a key of its own, `process_overrides.<key>`, in the map's place. */
function flat(doc: Doc): Doc {
  const out: Doc = {}
  for (const [key, value] of Object.entries(doc)) {
    if (key === PROCESS_OVERRIDES && isMap(value)) for (const [sub, one] of Object.entries(value)) out[PROCESS_PREFIX + sub] = one
    else out[key] = value
  }
  return out
}
/** `nested`: `flat` undone, each dotted key back in one `process_overrides` map, last; no map when there is no dotted key. */
function nested(doc: Doc): Doc {
  const out: Doc = {}
  const values: Doc = {}
  for (const [key, value] of Object.entries(doc)) {
    if (key.startsWith(PROCESS_PREFIX)) values[key.slice(PROCESS_PREFIX.length)] = value
    else out[key] = value
  }
  // A non-map `process_overrides` beside dotted keys is replaced; the slice refuses a non-map one.
  if (Object.keys(values).length) out[PROCESS_OVERRIDES] = values
  return out
}
/** `merge`: cleaned after `nested`, so a dotted credential key is stripped in its map too. */
const merge = (base: Doc, own: Doc): Doc => clean(nested({ ...flat(base), ...flat(own) }))
const ownOf = (merged: Doc, keys: string[]): Doc => nested(Object.fromEntries(Object.entries(flat(merged)).filter(([key]) => keys.includes(key))))
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
const sortedKeys = (keys: Iterable<string>) => [...new Set(keys)].sort()

/** `fork_changes`: the keys of `flat` that differ between the base at the pin and now, less `name`. */
function forkChanges(atPin: Doc, now: Doc): PresetKeyChange[] {
  const a = flat(clean(atPin))
  const b = flat(clean(now))
  return sortedKeys([...Object.keys(a), ...Object.keys(b)])
    .filter((key) => key !== NAME && !same(a[key] ?? null, b[key] ?? null))
    .map((key) => ({ key, before: a[key] ?? null, after: b[key] ?? null }))
}

const conflictsOf = (changes: PresetKeyChange[], own: string[]) => changes.map((change) => change.key).filter((key) => own.includes(key))

/** `rebased_own`: `name` and each key of `flat` the base lacks or holds with another value. */
const rebasedOwn = (doc: Doc, base: Doc): Doc => {
  const b = flat(clean(base))
  return nested(Object.fromEntries(Object.entries(flat(clean(doc))).filter(([key, value]) => key === NAME || !(key in b) || !same(b[key], value))))
}

/** `pulled`: the fork's own keys, less `take_base`, over the base now; and the new own keys (keys of `flat`). */
function pulledOf(now: Doc, own: Doc, takeBase: string[]): { document: Doc; ownKeys: string[] } {
  const kept = Object.fromEntries(Object.entries(flat(clean(own))).filter(([key]) => key === NAME || !takeBase.includes(key)))
  return { document: merge(now, kept), ownKeys: sortedKeys([...Object.keys(kept), NAME]) }
}

/** The pure fork rules, which `presets.test.ts` holds to the vectors that `preset_forks.py`, Go and these share. */
export const FORK_RULES = { flat, merge, forkChanges, conflictsOf, rebasedOwn, pulledOf }

/** `chain_on`: the preset and its bases, nearest first. */
function chainOf(id: number): number[] {
  const chain: number[] = []
  for (let at: Seeded | undefined = find(id); at && !chain.includes(at.row.id); at = find(pinOf(at)?.base_id)) chain.push(at.row.id)
  return chain
}

const forksOf = (id: number) => presets.filter((one) => pinOf(one)?.base_id === id)

/** `fork_height_on`: how many fork levels hang below the preset. */
const heightOf = (id: number, seen: number[] = []): number =>
  seen.includes(id) ? 0 : Math.max(0, ...forksOf(id).map((fork) => 1 + heightOf(fork.row.id, [...seen, id])))

const byName = (a: { name: string; id: number }, b: { name: string; id: number }) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.id - b.id

/** The row as Go's `withForkState` answers it: the base at its current version, behind, and the changes and conflicts of a behind fork. */
function viewOf(one: Seeded): PresetRow {
  const pin = pinOf(one)
  const base = pin && find(pin.base_id)
  if (!pin || !base) return { ...one.row, base: null, base_version: null, own_keys: null, behind: false, changes: null, conflicts: null, changes_error: null }
  const behind = base.row.version > pin.base_version
  const atPin = versionOf(base, pin.base_version)?.document
  const now = currentOf(base)?.document
  const read = !behind || (atPin && now)
  const changes = !behind ? [] : read ? forkChanges(atPin!, now!) : null
  return {
    ...one.row,
    base: { id: base.row.id, ref: base.row.ref, name: base.row.name, version: base.row.version },
    base_version: pin.base_version,
    own_keys: pin.own_keys,
    behind,
    changes,
    conflicts: changes && conflictsOf(changes, pin.own_keys),
    changes_error: read ? null : 'document_missing',
  }
}

const detailOf = (one: Seeded): PresetDetail => {
  const current = currentOf(one)
  return {
    ...viewOf(one),
    versions: [...one.versions].reverse().map((v) => v.version),
    document: current?.document ?? null,
    document_error: current?.document ? null : 'document_missing',
    forks: forksOf(one.row.id)
      .map(viewOf)
      .sort(byName)
      .map((fork) => ({ id: fork.id, ref: fork.ref, name: fork.name, base_version: fork.base_version!, behind: fork.behind })),
    used_by_choices: one.uses?.choices ?? 0,
    used_by_quotes: one.uses?.quotes ?? 0,
  }
}

function diffOf(one: Seeded, from: number, to: number): PresetDiff | Response {
  const a = one.versions.find((v) => v.version.version === from)
  const b = one.versions.find((v) => v.version.version === to)
  if (!a || !b) return problem(404, 'version_not_found', 'no such version')
  if (!a.document || !b.document) return problem(409, 'document_missing', 'the document of a version is not in the store')
  const keys = [...new Set([...Object.keys(a.document), ...Object.keys(b.document)])].sort()
  const changes: PresetKeyChange[] = keys
    .filter((key) => JSON.stringify(a.document![key]) !== JSON.stringify(b.document![key]))
    .map((key) => ({ key, before: a.document![key] ?? null, after: b.document![key] ?? null }))
  return { preset_id: one.row.id, from_version: from, to_version: to, changes }
}

const NOW = '2026-11-27T09:00:00.000000Z'

const KEY_PATTERN = /^[A-Za-z0-9_.-]{1,128}$/
const MAX_EDIT_KEYS = 500
const CREDENTIAL_KEYS = new Set(['printhost_apikey', 'printhost_password', 'printhost_user'])
const CREDENTIAL_PARTS = ['apikey', 'password', 'secret', 'token']
/** `processKeyAllowed` of Go: never the bare map, and a process value's sub-key is `[A-Za-z0-9_]{1,110}` and no credential; 110 is `KEY_PATTERN`'s 128 less `process_overrides.`. */
const PROCESS_SUB_KEY = /^[A-Za-z0-9_]{1,110}$/
const processKeyAllowed = (key: string) =>
  key !== PROCESS_OVERRIDES && (!key.startsWith(PROCESS_PREFIX) || (PROCESS_SUB_KEY.test(key.slice(PROCESS_PREFIX.length)) && !isCredential(key.slice(PROCESS_PREFIX.length))))
/** `IsCredential` of Go: U+0130 is spelled as Python lowers it (an "i" and a combining dot above) before the lowercase. */
const isCredential = (key: string) => {
  const lowered = key.replaceAll('\u0130', 'i\u0307').toLowerCase()
  return CREDENTIAL_KEYS.has(lowered) || CREDENTIAL_PARTS.some((part) => lowered.includes(part))
}
const shown = (key: string) => (Array.from(key).length <= 64 ? key : `${Array.from(key).slice(0, 64).join('')}…`)

const keyRefused = (key: string, detail = `the key ${shown(key)} cannot be set or unset`) => problem(422, 'key_refused', detail, { key: shown(key) })
const invalid = (detail: string) => problem(422, 'invalid_input', detail)

/** `presetID` of Go: a positive integer in its plain spelling that fits an int64. */
const presetIdOf = (raw: string | readonly string[] | undefined) =>
  typeof raw === 'string' && /^[1-9][0-9]*$/.test(raw) && BigInt(raw) <= 9223372036854775807n

const MAX_KEY_CHARS = 200

/** What every write checks first, in the order of `begin` in Go: the area, the path id, the writes and (keyed) the key. */
function begin(request: Request, id: string | readonly string[] | undefined, keyed: boolean): Response | { key: string } {
  if (off) return bare404()
  if (!presetIdOf(id)) return problem(404, 'preset_not_found', 'no such preset')
  if (noWrites) return problem(503, 'writes_not_configured', 'Preset writes are not set up on this server.')
  const key = request.headers.get('Idempotency-Key')
  if (!keyed) return { key: key ?? '' }
  if (key === null) return keyRequired()
  const chars = Array.from(key).length
  if (chars < 1 || chars > MAX_KEY_CHARS) return invalid(`the Idempotency-Key is 1 to ${MAX_KEY_CHARS} characters`)
  return { key }
}

/** The body as `begin` in Go reads it: a JSON object, else 422 `invalid_input`. */
async function bodyOf<T>(request: Request): Promise<T | Response> {
  let body: unknown
  try {
    body = JSON.parse(await request.text())
  } catch {
    body = undefined
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return invalid('the body is not a JSON object')
  return body as T
}

/** The write that started and did not finish: it is checked after the body and before the activity. */
const pendingAnswer = () => (pendingWrites ? problem(503, 'preset_write_pending', 'The write has not finished yet.') : null)

const KEY_REUSED = 'https://scadbuddy.dev/problems/crud/idempotency-key-reused'
/** The activity's ledger answers first (P17), before it reads the preset. */
const reusedAnswer = () =>
  reusedKeys ? problem(422, 'idempotency_key_reused', 'This Idempotency-Key was used for another request.', { type: KEY_REUSED }) : null

/** `nameOf`: a string of 1 to 200 characters once stripped. */
function nameRefusal(name: unknown, required: boolean): Response | null {
  if (name === undefined || name === null) return required ? invalid('name: the field is required') : null
  if (typeof name !== 'string') return invalid('name: not a string')
  const length = Array.from(name.trim()).length
  return length < 1 || length > 200 ? invalid('name: 1 to 200 characters') : null
}

/** The body of an edit as `editFields` checks it (R7), in its order. */
function editRefusal(body: PresetEdit): Response | null {
  const set = body.set as unknown
  const unset = body.unset as unknown
  const setKeys = set && typeof set === 'object' && !Array.isArray(set) ? Object.keys(set) : []
  const unsetKeys = Array.isArray(unset) ? unset.filter((item): item is string => typeof item === 'string') : []
  for (const field of [...setKeys, ...unsetKeys]) {
    if (!KEY_PATTERN.test(field) || field === NAME || field === HEADER_KEY || isCredential(field) || !processKeyAllowed(field)) return keyRefused(field)
  }
  if (!Number.isInteger(body.expected_version) || body.expected_version < 1) return invalid('expected_version: the field is required, as an integer')
  const nameProblem = nameRefusal(body.name, false)
  if (nameProblem) return nameProblem
  if (body.set !== undefined) {
    if (!set || typeof set !== 'object' || Array.isArray(set)) return invalid('set: not an object')
    for (const [field, value] of Object.entries(set)) {
      const ok = typeof value === 'string' || (Array.isArray(value) && value.every((item) => typeof item === 'string'))
      if (!ok) return invalid(`set.${shown(field)}: not a string or a list of strings`)
    }
  }
  if (body.unset !== undefined) {
    if (!Array.isArray(unset)) return invalid('unset: not a list')
    if (unset.some((item) => typeof item !== 'string')) return invalid('unset: not a list of strings')
  }
  if (setKeys.length + unsetKeys.length > MAX_EDIT_KEYS) return invalid(`an edit sets and unsets at most ${MAX_EDIT_KEYS} keys`)
  const both = unsetKeys.filter((field) => setKeys.includes(field)).sort()
  if (both.length > 0) return keyRefused(both[0]!, `the key ${shown(both[0]!)} is both set and unset`)
  if (body.name === undefined && setKeys.length === 0 && unsetKeys.length === 0) return invalid('an edit needs a name, a key to set or a key to unset')
  return null
}

/** `withMessage`: a missing or null message is left out; else a string of 1 to 2000 characters, with no NUL, whose subject is not blank and at most 200. */
function messageRefusal(body: { message?: unknown }): Response | null {
  const message = body.message
  if (message === undefined || message === null) return null
  if (typeof message !== 'string') return invalid('message: not a string')
  const length = charCount(message)
  if (length < 1 || length > MESSAGE_MAX) return invalid(`message: 1 to ${MESSAGE_MAX} characters`)
  if (message.includes('\0')) return invalid('message: holds a NUL character')
  const subject = subjectOf(message)
  if (isBlank(subject)) return invalid('message: the first line, its subject, is blank')
  if (charCount(subject) > SUBJECT_MAX) return invalid(`message: the first line, its subject, is over ${SUBJECT_MAX} characters`)
  return null
}

/** `positiveField`: a JSON integer above 0. */
function positiveRefusal(value: unknown, name: string): Response | null {
  if (typeof value !== 'number') return invalid(`${name}: the field is required, as an integer`)
  return Number.isInteger(value) && value >= 1 ? null : invalid(`${name}: an integer above 0`)
}

/** A written preset's mirror state: sent for a filament preset, none for a process preset. */
const mirrorAfter = (kind: PresetKind) => (kind === 'process' ? 'none' : 'sent')

function addVersion(one: Seeded, document: Doc, madeBy: string, message: string | null, pin: Pin | null, made: { sha?: string; pulled?: boolean } = {}) {
  const version = one.row.version + 1
  const sha256 = made.sha ?? SHA(one.row.id * 100 + version)
  one.versions.push({
    version: {
      version,
      sha256,
      made_by: madeBy,
      made_at: NOW,
      fetch_run_id: null,
      bb_updated_at: null,
      commit: COMMIT(one.row.id * 100 + version),
      message,
      base_id: pin?.base_id ?? null,
      base_version: pin?.base_version ?? null,
      pulled: made.pulled ?? false,
    },
    document,
    own_keys: pin?.own_keys,
  })
  one.row = { ...one.row, version, sha256, updated_at: NOW, mirror: mirrorAfter(one.row.kind), mirror_error: null, mirror_error_at: null }
}

/** A refusal, as `problem` takes it. */
type Refused = { refused: [status: number, code: string, detail: string, extra?: Record<string, unknown>] }
type Outcome = { changed: boolean } | Refused
const refuse = (status: number, code: string, detail: string, extra: Record<string, unknown> = {}): Refused => ({ refused: [status, code, detail, extra] })
const versionMoved = (one: Seeded) => refuse(409, 'version_moved', 'another edit came first', { current_version: one.row.version })
const notAFork = (one: Seeded) => refuse(409, 'not_a_fork', `filament preset ${one.row.id} is not a fork`)
const lost = (id: number) => refuse(409, 'document_missing', `the document of filament preset ${id} is lost`)
const tooDeep = () => refuse(409, 'depth_exceeded', `a chain of forks holds at most ${MAX_FORK_DEPTH} filament presets`)

/** `name_free_on` (#10093): 409 `name_taken` when another preset of `kind` than `but` has `name`, the oldest named in `preset_ref`. */
function nameTaken(name: string, kind: PresetKind, but?: number): Refused | null {
  const holder = presets.filter((p) => p.row.kind === kind && p.row.name === name && p.row.id !== but).sort((a, b) => a.row.id - b.row.id)[0]
  return holder ? refuse(409, 'name_taken', `Another ${kind} preset, ${holder.row.ref}, has this name: choose another name.`, { preset_ref: holder.row.ref }) : null
}

/** `_renamed_free`: a new name for `one` that no other preset of its kind has; a name it already shares is kept. */
const renameRefusal = (one: Seeded, name: string): Refused | null => (name === one.row.name ? null : nameTaken(name, one.row.kind, one.row.id))

/** `_editable`: a manual preset still at the version the writer saw. */
const notEditable = (one: Seeded, expected: number): Refused | null =>
  one.row.source !== 'manual' ? refuse(409, 'not_manual', 'only a manual preset can be changed') : expected !== one.row.version ? versionMoved(one) : null

/** `check_chain_on`: a pin of the preset to `baseId` that closes no cycle and makes no chain past `MAX_FORK_DEPTH`. */
function chainRefusal(id: number, baseId: number): Refused | null {
  const chain = chainOf(baseId)
  if (chain.includes(id)) return refuse(409, 'cycle', `filament preset ${id} is a base of filament preset ${baseId}`)
  return chain.length + 1 + heightOf(id) > MAX_FORK_DEPTH ? tooDeep() : null
}

/** `_restore_once`: the old version's document (and its sha256) and pin as the next version, the row named as that document is. */
function applyRestore(one: Seeded, body: PresetRestore): Outcome {
  const old = versionOf(one, body.version)
  if (!old) return refuse(404, 'version_not_found', `filament preset ${one.row.id} has no version ${body.version}`)
  if (!old.document) return refuse(409, 'document_missing', `the document of filament preset ${one.row.id} version ${body.version} is lost`)
  const pin = pinOfVersion(old)
  const named = old.document.name
  const name = typeof named === 'string' && named.trim() ? named : one.row.name
  const taken = renameRefusal(one, name)
  if (taken) return taken
  if (same(old.document, currentOf(one)?.document ?? null) && same(pin, pinOf(one))) return { changed: false }
  const chained = pin && chainRefusal(one.row.id, pin.base_id)
  if (chained) return chained
  addVersion(one, { ...old.document }, 'restore', body.message ?? `Restore ${one.row.ref} to version ${body.version}`, pin, { sha: old.version.sha256 })
  one.row = { ...one.row, name }
  return { changed: true }
}

/** `_edit_once`: a whole preset's document edited, or a fork's own keys edited over its base at the pin (an inherited key cannot be unset). */
function applyEdit(one: Seeded, body: PresetEdit): Outcome {
  // `_no_process_values`: a process value is a filament preset's (#9992).
  const named = [...Object.keys(body.set ?? {}), ...(body.unset ?? [])].find((key) => key.startsWith(PROCESS_PREFIX))
  if (one.row.kind === 'process' && named !== undefined) return refuse(422, 'invalid_input', `a process preset holds no filament process value such as ${shown(named)}`)
  const current = currentOf(one)?.document ?? {}
  const pin = pinOf(one)
  const name = body.name?.trim() ?? one.row.name
  let document: Doc
  let next: Pin | null = null
  if (pin) {
    const inherited = (body.unset ?? []).find((key) => !pin.own_keys.includes(key))
    if (inherited !== undefined) return refuse(422, 'key_inherited', `the key ${shown(inherited)} comes from the base`, { key: shown(inherited) })
    const atPin = versionOf(find(pin.base_id)!, pin.base_version)?.document
    if (!atPin) return lost(pin.base_id)
    // Flat, so the pin owns each process value by its dotted key.
    const own = flat(ownOf(current, pin.own_keys))
    for (const key of body.unset ?? []) delete own[key]
    Object.assign(own, body.set ?? {}, { [NAME]: name })
    document = merge(atPin, own)
    next = { ...pin, own_keys: sortedKeys([...Object.keys(own), NAME]) }
  } else {
    const kept = flat(current)
    if (body.name !== undefined) kept.name = name
    for (const [key, value] of Object.entries(body.set ?? {})) kept[key] = value
    for (const key of body.unset ?? []) delete kept[key]
    document = nested(kept)
  }
  const taken = renameRefusal(one, name)
  if (taken) return taken
  if (same(document, current) && name === one.row.name && same(next, pin)) return { changed: false }
  addVersion(one, document, 'edit', body.message ?? null, next)
  one.row = { ...one.row, name }
  return { changed: true }
}

/** `_forked`: a manual preset that follows the base at its current version and owns only its name. */
function applyFork(base: Seeded, name: string, message: string | undefined, typeId: string | undefined): Seeded | Refused {
  const doc = currentOf(base)?.document
  if (!doc) return lost(base.row.id)
  if (chainOf(base.row.id).length + 1 > MAX_FORK_DEPTH) return tooDeep()
  if (typeId !== undefined && base.row.kind === 'process') {
    return refuse(422, 'invalid_input', `filament preset ${base.row.id} is a process preset: a fork of it has no type`)
  }
  if (typeId !== undefined && !hasMockType(typeId)) return refuse(404, 'type_not_found', `no spool type ${typeId}`)
  const taken = nameTaken(name, base.row.kind)
  if (taken) return taken
  const id = Math.max(...presets.map((p) => p.row.id)) + 1
  const fork: Seeded = {
    row: { ...base.row, id, ref: `sb-${id}`, name, type_id: typeId ?? base.row.type_id, source: 'manual', version: 1, sha256: SHA(id), bb_preset_id: null, bb_instance: null, mirror: mirrorAfter(base.row.kind), mirror_error: null, mirror_error_at: null, used_by_types: 0, used_by_spools: 0, used_by_slots: 0, created_at: NOW, updated_at: NOW },
    versions: [
      {
        version: {
          version: 1,
          sha256: SHA(id),
          made_by: 'fork',
          made_at: NOW,
          fetch_run_id: null,
          bb_updated_at: null,
          commit: COMMIT(id * 100 + 1),
          message: message ?? `Fork sb-${id} from ${base.row.ref} version ${base.row.version}`,
          base_id: base.row.id,
          base_version: base.row.version,
          pulled: false,
        },
        document: merge(doc, { [NAME]: name }),
        own_keys: [NAME],
      },
    ],
  }
  presets.push(fork)
  return fork
}

/** `_pull_once`: the fork's own keys, less `take_base`, over the base's version `base_version`, pinned to it. */
function applyPull(one: Seeded, body: PresetPull): Outcome {
  const pin = pinOf(one)
  if (!pin) return notAFork(one)
  const editable = notEditable(one, body.expected_version)
  if (editable) return editable
  const base = find(pin.base_id)
  if (!base) return refuse(404, 'base_not_found', `no filament preset ${pin.base_id}`)
  if (base.row.version !== body.base_version) {
    return refuse(409, 'base_moved', `filament preset ${base.row.id}, the base, is at version ${base.row.version} now`, { current_base_version: base.row.version })
  }
  const atPin = versionOf(base, pin.base_version)?.document
  const now = versionOf(base, body.base_version)?.document
  if (!atPin || !now) return lost(base.row.id)
  const conflicting = conflictsOf(forkChanges(atPin, now), pin.own_keys)
  const takeBase = body.take_base ?? []
  const notOne = takeBase.find((key) => !conflicting.includes(key))
  if (notOne !== undefined) return refuse(422, 'not_a_conflict', `${shown(notOne)} is not a conflict of filament preset ${one.row.id}`, { key: shown(notOne) })
  if (body.base_version === pin.base_version) return { changed: false }
  const { document: pulledDocument, ownKeys } = pulledOf(now, ownOf(currentOf(one)?.document ?? {}, pin.own_keys), takeBase)
  const keptConflicts = conflicting.length - takeBase.length
  const message = body.message ?? `Pull ${base.row.ref} v${body.base_version} into ${one.row.ref}${conflicting.length ? `, kept ${keptConflicts} of ${conflicting.length} conflicts` : ''}`
  addVersion(one, pulledDocument, 'pull', message, { base_id: base.row.id, base_version: body.base_version, own_keys: ownKeys }, { pulled: true })
  return { changed: true }
}

/** `_detach_once`: the fork's document, and its sha256, as a whole preset's next version. */
function applyDetach(one: Seeded, body: PresetDetach): Outcome {
  const pin = pinOf(one)
  if (!pin) return notAFork(one)
  const editable = notEditable(one, body.expected_version)
  if (editable) return editable
  const current = currentOf(one)!
  addVersion(one, { ...(current.document ?? {}) }, 'detach', body.message ?? `Detach ${one.row.ref} from sb-${pin.base_id}`, null, { sha: current.version.sha256 })
  return { changed: true }
}

/** `_rebase_once`: the preset owns its name and each key the base lacks or holds with another value, over the base now. */
function applyRebase(one: Seeded, body: PresetRebase): Outcome {
  const editable = notEditable(one, body.expected_version)
  if (editable) return editable
  if (body.base_id === one.row.id) return refuse(409, 'cycle', `filament preset ${one.row.id} cannot be its own base`)
  const base = find(body.base_id)
  if (!base) return refuse(404, 'base_not_found', `no filament preset ${body.base_id}`)
  if (base.row.kind !== one.row.kind) {
    return refuse(409, 'kind_mismatch', `filament preset ${one.row.id} is a ${one.row.kind} preset and ${base.row.ref} a ${base.row.kind} one`)
  }
  if (pinOf(one)?.base_id === base.row.id) return refuse(409, 'same_base', `filament preset ${one.row.id} is a fork of filament preset ${base.row.id}: pull it instead`)
  const chained = chainRefusal(one.row.id, base.row.id)
  if (chained) return chained
  const baseDoc = currentOf(base)?.document
  if (!baseDoc) return lost(base.row.id)
  const own = { ...rebasedOwn(currentOf(one)?.document ?? {}, baseDoc), [NAME]: one.row.name }
  const pin = { base_id: base.row.id, base_version: base.row.version, own_keys: sortedKeys([...Object.keys(flat(own)), NAME]) }
  addVersion(one, merge(baseDoc, own), 'rebase', body.message ?? `Rebase ${one.row.ref} onto ${base.row.ref} version ${base.row.version}`, pin)
  return { changed: true }
}

/**
 * `take_base` as Go's `forkwrites.go` `takeBase` checks it, in its order: left out, null or empty,
 * else a list of at most `MAX_EDIT_KEYS` items, each a preset key, none twice.
 */
function takeBaseRefusal(takeBase: unknown): Response | null {
  if (takeBase === undefined || takeBase === null) return null
  if (!Array.isArray(takeBase)) return invalid('take_base: not a list')
  if (takeBase.length === 0) return null
  if (takeBase.length > MAX_EDIT_KEYS) return invalid(`take_base: at most ${MAX_EDIT_KEYS} keys`)
  const seen = new Set<string>()
  for (const item of takeBase as unknown[]) {
    if (typeof item !== 'string') return invalid('take_base: not a list of strings')
    if (!KEY_PATTERN.test(item)) return invalid(`take_base: ${shown(item)} is not a key`)
    if (seen.has(item)) return invalid(`take_base: ${shown(item)} is named twice`)
    seen.add(item)
  }
  return null
}

/**
 * A keyed write's checks before its activity, in Go's order: `begin`, the body, the write that did not
 * finish, the ledger, then the preset. Answers the refusal, or the body, the preset and the key.
 */
async function keyedWrite<B>(request: Request, id: string | readonly string[] | undefined, check: (body: B) => Response | null): Promise<Response | { body: B; one: Seeded; key: string }> {
  const began = begin(request, id, true)
  if (began instanceof Response) return began
  const body = await bodyOf<B>(request)
  if (body instanceof Response) return body
  const refusal = check(body) ?? messageRefusal(body as { message?: unknown }) ?? pendingAnswer() ?? reusedAnswer()
  if (refusal) return refusal
  const one = find(id)
  return one ? { body, one, key: began.key } : problem(404, 'preset_not_found', 'no such preset')
}

/** An `Edited` answer, or the refusal. */
const editedAnswer = (one: Seeded, result: Outcome) => ('refused' in result ? problem(...result.refused) : HttpResponse.json({ changed: result.changed, preset: detailOf(one) }))

/** Once for each key and body: a second send of both answers the first result. */
function once<T>(op: string, id: number, key: string, body: unknown, make: () => T): T {
  const at = `${op}:${id}:${key}:${JSON.stringify(body)}`
  if (!answered.has(at)) answered.set(at, make())
  return answered.get(at) as T
}

/** `systemcopy.go` `fromSystem`: the body's checks in Go's order. */
function fromSystemRefusal(body: Partial<Record<keyof PresetFromSystem, unknown>>): Response | null {
  if (body.kind !== 'filament' && body.kind !== 'process') return invalid('kind is filament or process')
  const systemName = body.system_name
  if (typeof systemName !== 'string') return invalid('system_name: the field is required, as a string')
  const length = charCount(systemName)
  if (length < 1 || length > 200) return invalid('system_name: 1 to 200 characters')
  const named = nameRefusal(body.name, true)
  if (named) return named
  if ((body.name as string).trim() === systemName) return invalid("the name is the system preset's own name")
  return messageRefusal(body)
}

/** `process_presets.py` `_copied`: a new `manual` process preset over the system preset, `{name, inherits, compatible_printers}`. */
function madeFromSystem(system: SystemPreset, name: string, message: string | undefined): Seeded {
  const id = Math.max(...presets.map((p) => p.row.id)) + 1
  const made: Seeded = {
    row: {
      id,
      ref: `sb-${id}`,
      kind: 'process',
      name,
      source: 'manual',
      version: 1,
      type_id: null,
      printer_model: null,
      nozzle_diameter: null,
      filament_type: null,
      filament_colour: null,
      compatible_printers: [...system.compatible_printers],
      sha256: SHA(id),
      bb_preset_id: null,
      bb_instance: null,
      mirror: 'none',
      mirror_error: null,
      mirror_error_at: null,
      used_by_types: 0,
      used_by_spools: 0,
      used_by_slots: 0,
      created_at: NOW,
      updated_at: NOW,
    },
    versions: [
      {
        version: {
          version: 1,
          sha256: SHA(id),
          made_by: 'api',
          made_at: NOW,
          fetch_run_id: null,
          bb_updated_at: null,
          commit: COMMIT(id * 100 + 1),
          message: message ?? `Copy ${JSON.stringify(system.name)} from Bambu Studio ${BAMBU_STUDIO_VERSION}`,
          base_id: null,
          base_version: null,
          pulled: false,
        },
        document: { name, inherits: system.name, compatible_printers: [...system.compatible_printers] },
      },
    ],
  }
  presets.push(made)
  return made
}

const noTreeAnswer = () => problem(503, 'no_system_presets', 'This server has no Bambu Studio presets to copy from.')

export const handlers = [
  // Before the `/:id` routes, which would take `system` and `from-system` for an id.
  http.get(`${BASE}/system`, ({ request }) => {
    if (off) return bare404()
    if (noWrites) return problem(503, 'writes_not_configured', 'Preset writes are not set up on this server.')
    if (new URL(request.url).searchParams.get('kind') !== 'process') return invalid('kind is process')
    return noTree ? noTreeAnswer() : HttpResponse.json(SYSTEM_PRESETS)
  }),
  http.post(`${BASE}/from-system`, async ({ request }) => {
    if (off) return bare404()
    if (noWrites) return problem(503, 'writes_not_configured', 'Preset writes are not set up on this server.')
    const key = request.headers.get('Idempotency-Key')
    if (key === null) return keyRequired()
    const chars = Array.from(key).length
    if (chars < 1 || chars > MAX_KEY_CHARS) return invalid(`the Idempotency-Key is 1 to ${MAX_KEY_CHARS} characters`)
    const body = await bodyOf<Partial<Record<keyof PresetFromSystem, unknown>>>(request)
    if (body instanceof Response) return body
    // Go checks only the body; the activity gives pending, reused and no tree. Their order here
    // (pending and reused before no tree) is the mock's choice.
    const refusal = fromSystemRefusal(body) ?? pendingAnswer() ?? reusedAnswer()
    if (refusal) return refusal
    if (noTree) return noTreeAnswer()
    // The mock holds process system presets only, so a filament copy finds none.
    const system = body.kind === 'process' ? SYSTEM_PRESETS.find((one) => one.name === body.system_name) : undefined
    if (!system) return problem(404, 'system_preset_not_found', 'Bambu Studio has no process preset of that name.')
    const made = once('from-system', 0, key, body, () => madeFromSystem(system, (body.name as string).trim(), body.message as string | undefined))
    return HttpResponse.json(detailOf(made), { status: 201 })
  }),
  http.post(`${BASE}/:id/copy`, async ({ request, params }) => {
    const began = begin(request, params.id, true)
    if (began instanceof Response) return began
    const body = await bodyOf<{ name?: string; message?: string }>(request)
    if (body instanceof Response) return body
    const refusal = nameRefusal(body.name, true) ?? messageRefusal(body)
    if (refusal) return refusal
    const name = (body.name as string).trim()
    const late = pendingAnswer() ?? reusedAnswer()
    if (late) return late
    const one = find(params.id)
    if (!one) return problem(404, 'preset_not_found', 'no such preset')
    const made = once('copy', one.row.id, began.key, body, (): Seeded | Refused => {
      const taken = nameTaken(name, one.row.kind)
      if (taken) return taken
      const id = Math.max(...presets.map((p) => p.row.id)) + 1
      const current = one.versions.find((v) => v.version.version === one.row.version)
      const document: Doc = { ...(current?.document ?? {}), name }
      const copy: Seeded = {
        row: { ...one.row, id, ref: `sb-${id}`, name, source: 'manual', version: 1, sha256: SHA(id), bb_preset_id: null, bb_instance: null, mirror: mirrorAfter(one.row.kind), mirror_error: null, mirror_error_at: null, used_by_types: 0, used_by_spools: 0, used_by_slots: 0, created_at: NOW, updated_at: NOW },
        versions: [
          {
            version: { version: 1, sha256: SHA(id), made_by: 'copy', made_at: NOW, fetch_run_id: null, bb_updated_at: null, commit: COMMIT(id * 100 + 1), message: body.message ?? null, base_id: null, base_version: null, pulled: false },
            document,
          },
        ],
      }
      presets.push(copy)
      return copy
    })
    return 'refused' in made ? problem(...made.refused) : HttpResponse.json(detailOf(made), { status: 201 })
  }),
  http.patch(`${BASE}/:id`, async ({ request, params }) => {
    const began = begin(request, params.id, true)
    if (began instanceof Response) return began
    const body = await bodyOf<PresetEdit>(request)
    if (body instanceof Response) return body
    const refusal = editRefusal(body) ?? messageRefusal(body)
    if (refusal) return refusal
    const late = pendingAnswer() ?? reusedAnswer()
    if (late) return late
    const one = find(params.id)
    if (!one) return problem(404, 'preset_not_found', 'no such preset')
    if (one.row.source !== 'manual') return problem(409, 'not_manual', 'only a manual preset can be edited')
    const result = once('edit', one.row.id, began.key, body, () => (body.expected_version !== one.row.version ? versionMoved(one) : applyEdit(one, body)))
    return editedAnswer(one, result)
  }),
  http.post(`${BASE}/:id/restore`, async ({ request, params }) => {
    const began = begin(request, params.id, true)
    if (began instanceof Response) return began
    const body = await bodyOf<PresetRestore>(request)
    if (body instanceof Response) return body
    const refusal = positiveRefusal(body.version, 'version') ?? positiveRefusal(body.expected_version, 'expected_version') ?? messageRefusal(body)
    if (refusal) return refusal
    const late = pendingAnswer() ?? reusedAnswer()
    if (late) return late
    const one = find(params.id)
    if (!one) return problem(404, 'preset_not_found', 'no such preset')
    if (one.row.source !== 'manual') return problem(409, 'not_manual', 'only a manual preset can be restored')
    const result = once('restore', one.row.id, began.key, body, () => (body.expected_version !== one.row.version ? versionMoved(one) : applyRestore(one, body)))
    return editedAnswer(one, result)
  }),
  http.post(`${BASE}/:id/fork`, async ({ request, params }) => {
    const write = await keyedWrite<{ name?: string; type_id?: string; message?: string }>(request, params.id, (body) => nameRefusal(body.name, true))
    if (write instanceof Response) return write
    const { body, one, key } = write
    const made = once('fork', one.row.id, key, body, () => applyFork(one, (body.name as string).trim(), body.message, body.type_id))
    return 'refused' in made ? problem(...made.refused) : HttpResponse.json(detailOf(made), { status: 201 })
  }),
  http.post(`${BASE}/:id/pull`, async ({ request, params }) => {
    const write = await keyedWrite<PresetPull>(request, params.id, (body) => positiveRefusal(body.expected_version, 'expected_version') ?? positiveRefusal(body.base_version, 'base_version') ?? takeBaseRefusal(body.take_base))
    if (write instanceof Response) return write
    const { one, key } = write
    // Go's `takeBase` reads an empty list as left out, so both are one write under a key.
    const { take_base: takeBase, ...rest } = write.body
    const body: PresetPull = takeBase && takeBase.length > 0 ? { ...rest, take_base: takeBase } : rest
    return editedAnswer(one, once('pull', one.row.id, key, body, () => applyPull(one, body)))
  }),
  http.post(`${BASE}/:id/detach`, async ({ request, params }) => {
    const write = await keyedWrite<PresetDetach>(request, params.id, (body) => positiveRefusal(body.expected_version, 'expected_version'))
    if (write instanceof Response) return write
    const { body, one, key } = write
    return editedAnswer(one, once('detach', one.row.id, key, body, () => applyDetach(one, body)))
  }),
  http.post(`${BASE}/:id/rebase`, async ({ request, params }) => {
    const write = await keyedWrite<PresetRebase>(request, params.id, (body) => positiveRefusal(body.base_id, 'base_id') ?? positiveRefusal(body.expected_version, 'expected_version'))
    if (write instanceof Response) return write
    const { body, one, key } = write
    return editedAnswer(one, once('rebase', one.row.id, key, body, () => applyRebase(one, body)))
  }),
  // #10123: core's delete, as `delete` in Go's writes.go and the activity check it: the key,
  // the query's version, then the preset, its version and what uses it.
  http.delete(`${BASE}/:id`, ({ request, params }) => {
    const began = begin(request, params.id, true)
    if (began instanceof Response) return began
    const expected = new URL(request.url).searchParams.get('expected_version') ?? ''
    if (!/^[1-9][0-9]*$/.test(expected)) return invalid('expected_version: the query\'s version, an integer above 0')
    const late = pendingAnswer() ?? reusedAnswer()
    if (late) return late
    const at = `delete:${String(params.id)}:${began.key}:${expected}`
    if (answered.has(at)) return HttpResponse.json(answered.get(at) as PresetDeleted)
    const one = find(params.id)
    if (!one) return problem(404, 'preset_not_found', 'no such preset')
    if (Number(expected) !== one.row.version) return problem(...versionMoved(one).refused)
    const forks = forksOf(one.row.id)
    const choices = one.uses?.choices ?? 0
    const quotes = one.uses?.quotes ?? 0
    if (one.row.used_by_types > 0 || one.row.used_by_spools > 0 || one.row.used_by_slots > 0 || forks.length > 0 || choices > 0 || quotes > 0) {
      const used_by = {
        types: Array.from({ length: one.row.used_by_types }, (_, i) => ({ id: one.row.type_id ?? `type-${i}`, code: `TYPE-${i + 1}` })),
        spools: Array.from({ length: one.row.used_by_spools }, (_, i) => ({ id: `spool-${i}`, number: i + 1 })),
        slots: Array.from({ length: one.row.used_by_slots }, (_, i) => ({ printer_id: 'printer-1', ams_id: 0, tray_id: i })),
        forks: forks.map((fork) => ({ id: fork.row.id, ref: fork.row.ref, name: fork.row.name })),
        choices: Array.from({ length: choices }, (_, i) => ({ subject: `template-${i + 1}`, template: `template-${i + 1}`, library_file_id: null, field: 'process_name' })),
        quotes: Array.from({ length: quotes }, (_, i) => ({ quote_id: `quote-${i + 1}`, order_id: 'order-1', order_item_id: `item-${i + 1}`, field: 'process_name' })),
      }
      return problem(409, 'preset_in_use', `filament preset ${one.row.id} is in use`, { used_by })
    }
    presets = presets.filter((p) => p !== one)
    const deleted: PresetDeleted = { preset_id: one.row.id, ref: one.row.ref, version: one.row.version, bambuddy: one.row.bb_preset_id === null ? 'none' : 'deleted', commit: COMMIT(one.row.id * 100 + 99) }
    answered.set(at, deleted)
    return HttpResponse.json(deleted)
  }),
  http.post(`${BASE}/:id/mirror`, ({ request, params }) => {
    const began = begin(request, params.id, false)
    if (began instanceof Response) return began
    const late = pendingAnswer()
    if (late) return late
    const one = find(params.id)
    if (!one) return problem(404, 'preset_not_found', 'no such preset')
    if (one.row.source === 'bambuddy') return problem(409, 'not_mirrored', 'Bambuddy owns this preset')
    if (one.row.kind === 'process') return problem(409, 'not_mirrored', `filament preset ${one.row.id} is a process preset: it is not sent to Bambuddy`)
    if (mirrorForced === 'mirror_off') return problem(409, 'mirror_off', 'the filament preset mirror is off')
    if (mirrorForced === 'not_configured') return problem(409, 'not_configured', 'no Bambuddy is configured')
    if (mirrorForced === 'instance_changed') return problem(409, 'instance_changed', 'the Bambuddy URL changed: reset the links before a send')
    if (mirrorForced === 'failed') {
      one.row = { ...one.row, mirror: 'failed', mirror_error: 'Bambuddy did not answer. The next pull sends it again.', mirror_error_at: NOW }
      return HttpResponse.json({ outcome: 'failed', preset: viewOf(one) })
    }
    if (mirrorForced === 'busy' || mirrorForced === 'pending') return HttpResponse.json({ outcome: mirrorForced, preset: viewOf(one) })
    if (one.row.mirror === 'sent') return HttpResponse.json({ outcome: 'in_sync', preset: viewOf(one) })
    one.row = { ...one.row, mirror: 'sent', mirror_error: null, mirror_error_at: null }
    return HttpResponse.json({ outcome: 'sent', preset: viewOf(one) })
  }),
  http.get(BASE, ({ request }) => {
    if (off) return bare404()
    const url = new URL(request.url)
    const source = url.searchParams.get('source')
    const typeId = url.searchParams.get('type_id')
    const kind = url.searchParams.get('kind') ?? 'filament'
    if (kind !== 'filament' && kind !== 'process') return HttpResponse.json({ detail: [{ loc: ['query', 'kind'], msg: 'kind is one of filament and process' }] }, { status: 422 })
    return HttpResponse.json(
      presets
        .map(viewOf)
        .filter((row) => row.kind === kind && (!source || row.source === source) && (!typeId || row.type_id === typeId))
        .sort(byName),
    )
  }),
  http.get(`${BASE}/:id`, ({ params }) => {
    if (off) return bare404()
    const one = find(params.id)
    return one ? HttpResponse.json(detailOf(one)) : problem(404, 'preset_not_found', 'no such preset')
  }),
  http.get(`${BASE}/:id/diff`, ({ params, request }) => {
    if (off) return bare404()
    const one = find(params.id)
    if (!one) return problem(404, 'preset_not_found', 'no such preset')
    const url = new URL(request.url)
    const to = Number(url.searchParams.get('to_version') ?? one.row.version)
    const from = Number(url.searchParams.get('from_version') ?? Math.max(1, to - 1))
    const diff = diffOf(one, from, to)
    return diff instanceof Response ? diff : HttpResponse.json(diff)
  }),
]
