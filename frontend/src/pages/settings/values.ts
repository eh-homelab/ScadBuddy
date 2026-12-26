import type { Settings } from '../../api/types'
import { answerersOrder } from '../../lib/flows'
import { RUNTIME_FIELDS, serverValue, type FieldName, type FieldSpec, type SectionId } from './fields'

/** #296 — `used` of `limit`, where a limit of 0 means none. */
export function ofLimit(used: string, limit: number, format: (n: number) => string): string {
  return limit > 0 ? `${used} of ${format(limit)}` : `${used} (no limit)`
}

export const SECRETS = [
  'bambuddy_api_key',
  'bambuddy_render_api_key',
  'google_fonts_api_key',
  'store_s3_secret_access_key',
  'git_remote_token',
  'storefront_turnstile_secret',
] as const
export type Secret = (typeof SECRETS)[number]

export function isSecret(name: FieldName): name is Secret {
  return (SECRETS as readonly string[]).includes(name)
}

/** The flag each secret is reported under. */
const SECRET_FLAGS: Record<Secret, keyof Settings> = {
  bambuddy_api_key: 'has_api_key',
  bambuddy_render_api_key: 'has_render_api_key',
  google_fonts_api_key: 'has_google_fonts_api_key',
  store_s3_secret_access_key: 'has_store_s3_secret_access_key',
  git_remote_token: 'has_git_remote_token',
  storefront_turnstile_secret: 'has_storefront_turnstile_secret',
}

/**
 * #4803 — a copy of `settings` with `names` (their values, secret flags and sources) taken
 * from `from`. Always a new object, so a seed queued with it is applied even when nothing moved.
 */
export function patchFields(settings: Settings, from: Settings, names: readonly FieldName[]): Settings {
  const out: Record<string, unknown> = { ...settings }
  const sources = { ...settings.sources }
  for (const name of names) {
    const key = isSecret(name) ? SECRET_FLAGS[name] : name
    out[key] = (from as Record<string, unknown>)[key]
    const source = from.sources?.[name]
    if (source === undefined) delete sources[name]
    else sources[name] = source
  }
  out.sources = sources
  return out as Settings
}

const ID_FIELDS: readonly FieldName[] = ['library_folder_id', 'last_project_id']

/** The fields each section saves. The runtime ones come from `RUNTIME_FIELDS`. */
export const HAND_LAID: Partial<Record<SectionId, readonly FieldName[]>> = {
  connection: ['bambuddy_url', 'bambuddy_web_urls', 'bambuddy_api_key', 'bambuddy_render_api_key'],
  // #8709 — and the address a paired phone tries away from home (stored only, a person's).
  'server-address': ['public_url', 'device_away_url'],
  // #10216 — and the background mesh check of each saved output (stored only).
  printing: [
    'default_printer',
    'print_run_retention_seconds',
    'operation_retention_seconds',
    'render_mesh_check',
    'render_mesh_check_severity',
  ],
  // #4699 — the print watcher's settings; only a person saves them (403 `person_only`).
  // #6041 — and the LAN-only printers it leaves alone, by registry id.
  'print-watcher': [
    'print_auto_import',
    'print_auto_import_sources',
    'print_auto_import_skip_printers',
    'print_auto_import_skip_lan_printers',
  ],
  // #7471 — who besides a person answers a flow's question; only a person saves it.
  // #8574 — and whether paired phones answer their owner's questions; only a person saves it.
  'flow-answerers': ['flow_answerers', 'device_task_answers'],
  // #426 — the blob store beside the inbox folder it needs.
  projects: [
    'library_folder_id',
    'last_project_id',
    'destination_sort',
    'store_backend',
    'library_backend',
    // Plan 2026-10-16 Task 14: who slices, beside where print files are kept.
    'slicer_backend',
    // The S3 store's, under the Blob store choice.
    'store_s3_endpoint',
    'store_s3_region',
    'store_s3_bucket',
    'store_s3_prefix',
    'store_s3_access_key_id',
    'store_s3_secret_access_key',
    'store_s3_path_style',
  ],
  preview: ['display_unit', 'default_plate'],
  // #8539 — and how long an ended service credential is kept (stored only).
  administration: [
    'activity_follow',
    'activity_ttl_seconds',
    'activity_repair_window_seconds',
    'service_credential_retention_days',
    // #8612 — whether fleetd uploads session files (stored only, off by default).
    'fleet_session_files_upload',
    // #9617 — how long and how many bytes of those uploads are kept (stored only).
    'fleet_uploads_max_age_days',
    'fleet_uploads_max_total_bytes',
    // #9063 — whether fleetd captures a machine's Claude login (stored only, off by default).
    'fleet_capture_logins',
    // #8450 — whether every person may forget any fleet machine (stored only, off by default).
    'fleet_forget_any_machine',
    // #9297 — whether every person may ask any fleet machine for a rescan (stored only, off by default).
    'fleet_rescan_any_machine',
    // #11537 — whether every person may choose and lock any fleet machine's login (stored only, off by default).
    'fleet_login_any_machine',
    // #9444 — Pomerium's signed identity as a person signed in (stored only, off by default).
    'front_door_identity',
    'front_door_issuer',
    'front_door_audience',
    'front_door_jwks_url',
    'front_door_people',
    // #9412 — who besides a person signed in themselves passes core's fleet person routes (none by default).
    'person_routes_also_allow',
    // #9413 — fleetd's tmux: /remote-control after a rotation, start and type (stored only, off by default).
    'fleet_remote_control_after_rotation',
    'fleet_tmux_spawn',
    'fleet_tmux_send',
    'fleet_tmux_terminal',
    // #11495 — a recorded shell on a machine.
    'fleet_tmux_shell',
    // #11898 — remote desktops over RDP and VNC.
    'fleet_desktops',
    'fleet_tmux_any_person',
  ],
  // #959 — where the agent's `fetch_asset` (and `POST /models/{slug}/assets/fetch`) may fetch from.
  uploads: ['asset_fetch_domains'],
  // #6265 — which way each kind of filament data moves between ScadBuddy and Bambuddy.
  // #6905 — and how long the sync's pass history is kept (stored only), beside that history.
  // #7176 — and whether ScadBuddy's filament presets are copied to Bambuddy (stored only).
  // #7156 — and whether ScadBuddy holds Bambuddy's auto-add of unknown RFID spools off (stored only).
  'bambuddy-sync': ['filament_sync', 'filament_preset_mirror', 'filament_sync_pass_ttl_days', 'filament_auto_add_unknown_rfid'],
  // #6625 — the nozzles a 3DFP preset fetch exports.
  // #6868 — and whether an empty spool adds its type to the shopping list (stored only).
  // #7170 — and the CUPS server the Labels page prints to (stored only, a person's session saves it).
  // #9437 — and whether a scale reading that leaves a spool finished archives it (stored only).
  // #9037 — and how long a label job waits before Needs you shows it (stored only).
  filament: [
    'profile_fetch_nozzles',
    'filament_shopping_auto_add_empty',
    'filament_auto_archive_empty',
    'filament_label_server_url',
    'filament_label_job_wait_minutes',
  ],
}

/** #7156 — the drying defaults' bounds (`core/settings.py`): empty offers none. */
export const DRYING = { tempMin: 1, tempMax: 150, hoursMin: 0.1, hoursMax: 999.9 }

/** #9037 — `filament_label_job_wait_minutes` (`settings_store.py`): empty is Go core's default, 10 minutes. */
export const LABEL_JOB_WAIT = { min: 1, max: 1440, default: 10 }

/** #6905 — `filament_sync_pass_ttl_days`: empty is the default, 30 days. */
export const SYNC_PASS_TTL = { min: 1, max: 3650, default: 30 }

/** #6265 — the six data types `filament_sync` gives a direction, in the form's order. */
export const SYNC_KINDS = ['spools', 'weights', 'tags', 'suppliers', 'locations', 'presets'] as const
export type SyncKind = (typeof SYNC_KINDS)[number]
export type FilamentSync = NonNullable<Settings['filament_sync']>
export type SyncDirection = FilamentSync[SyncKind]
const DIRECTIONS: readonly string[] = ['off', 'sb_to_bb', 'bb_to_sb', 'two_way'] satisfies SyncDirection[]

/** The form's value of `filament_sync`, the six directions joined by `|` in `SYNC_KINDS` order, as an object. */
export function syncParts(raw: string): FilamentSync {
  const parts = raw.split('|')
  return Object.fromEntries(
    SYNC_KINDS.map((kind, i) => [kind, DIRECTIONS.includes(parts[i] ?? '') ? parts[i] : 'off']),
  ) as FilamentSync
}

/** `syncParts`'s inverse: the form's value of a stored `filament_sync`. A type it does not name is `off`. */
export function syncValue(sync: Partial<FilamentSync> | null | undefined): string {
  return SYNC_KINDS.map((kind) => sync?.[kind] ?? 'off').join('|')
}

export const SPECS: Record<string, FieldSpec> = Object.fromEntries(RUNTIME_FIELDS.map((spec) => [spec.name, spec]))

/** #9591 — env-seeded fields a component saves on its own, outside the section forms. */
const OWN_EDITOR: readonly string[] = [
  // Shop → Pricing, `components/settings/StorefrontMaterials.tsx` (#6258).
  'storefront_materials',
  // The Storefront page's design-requests switch, `pages/StorefrontPage.tsx`.
  'storefront_requests_enabled',
]

/**
 * An env-seeded field this page has no control for yet is still shown and editable, in
 * Diagnostics, so no setting the server takes is out of reach (#322).
 */
export function extraSpecs(settings: Settings | undefined): FieldSpec[] {
  const known = new Set<string>([...Object.values(HAND_LAID).flat(), ...Object.keys(SPECS), ...OWN_EDITOR])
  return Object.keys(settings?.sources ?? {})
    .filter((name) => !known.has(name))
    .map((name) => {
      const current = (settings as Record<string, unknown>)[name]
      return {
        name: name as FieldName,
        section: 'diagnostics' as const,
        kind:
          typeof current === 'boolean'
            ? ('bool' as const)
            : typeof current === 'number'
              ? ('count' as const)
              : typeof current === 'object' && current !== null
                ? ('json' as const)
                : ('text' as const),
      }
    })
}

export function fieldsOf(section: SectionId, settings: Settings | undefined): FieldName[] {
  return [
    ...(HAND_LAID[section] ?? []),
    ...[...RUNTIME_FIELDS, ...extraSpecs(settings)]
      .filter((spec) => spec.section === section)
      .map((spec) => spec.name),
  ]
}

/** A day, in the seconds the retentions are stored in (#1052, #1053). */
export const DAY_SECONDS = 86400
/** The settings shown in days and stored in seconds; empty keeps every row. */
export const RETENTIONS: readonly FieldName[] = ['print_run_retention_seconds', 'operation_retention_seconds']

/**
 * The stored activity settings (not env-seeded, so no badge or reset): empty is `null`,
 * the default, shown as the placeholder. The bounds are the backend's
 * (`settings_store.py`), checked here so a bad value is not a 422.
 */
/** The longest retention the API takes, ten years (`settings_store.RETENTION_MAX_SECONDS`). */
export const RETENTION_MAX_DAYS = 3650
export const ACTIVITY_TTL = { min: 86400, max: RETENTION_MAX_DAYS * 86400, default: 2_592_000 }
export const ACTIVITY_REPAIR = { min: 600, max: 7 * 86400, default: 86400 }
/** #8539 — `service_credential_retention_days`: 0 keeps every one; empty is the defaults. */
export const CREDENTIAL_RETENTION = { min: 0, max: 3650 }
/** #9617 — the fleet uploads' retention (`settings_store.py`): 0 and empty, the default, are no limit. */
export const FLEET_UPLOAD_AGE = { min: 0, max: 3650 }
export const FLEET_UPLOAD_BYTES = { min: 0, max: 2 ** 50 }
/** `activity_follow` empty is the default (`["browser"]`); this word follows nobody (`[]`). */
export const FOLLOW_NOBODY = 'none'
/**
 * #959 — `asset_fetch_domains` is shown resolved, a domain a line: empty saves `null`
 * (the server's defaults, shown again once saved) and this word saves `[]`, fetching from
 * nowhere. The server normalises each domain and names one it refuses.
 */
export const FETCH_NOWHERE = 'none'

/**
 * #4699 — where the print watcher may take a print's 3MF from, in the watcher's fixed
 * order. The form holds the allowed ones joined by commas, in this order.
 */
export const AUTO_IMPORT_SOURCES = ['archive', 'archive_source', 'library', 'printer'] as const
export type AutoImportSource = (typeof AUTO_IMPORT_SOURCES)[number]

/** The form's value for a list of sources: in `AUTO_IMPORT_SOURCES` order, comma-joined. */
export function sourcesValue(sources: readonly string[]): string {
  return AUTO_IMPORT_SOURCES.filter((source) => sources.includes(source)).join(',')
}

/** #6625 — the nozzle diameters a 3DFP preset fetch may export (`bambuddy/models.py` `NozzleSize`). */
export const FETCH_NOZZLES = ['0.2', '0.4', '0.6', '0.8'] as const
export type FetchNozzle = (typeof FETCH_NOZZLES)[number]

/** The form's value for a list of nozzles: in `FETCH_NOZZLES` order, comma-joined. */
export function nozzlesValue(nozzles: readonly string[]): string {
  return FETCH_NOZZLES.filter((nozzle) => nozzles.includes(nozzle)).join(',')
}

/** The form's value for a list of printer ids: ascending, comma-joined. */
export function printerIdsValue(ids: readonly number[]): string {
  return [...new Set(ids)].sort((a, b) => a - b).join(',')
}

/** #7471 — `flow_answerers` as the form holds it: `starter`, `sessions`, then the tokens, once each. */
export function answerersValue(rules: readonly string[]): string {
  return answerersOrder(rules).join(',')
}

/** #9412 — `person_routes_also_allow` as the form holds it: sorted, once each, comma-joined. */
export function personAlsoValue(entries: readonly string[]): string {
  return [...new Set(entries)].sort().join(',')
}

/** #6041 — the form's value for a list of registry printer ids (uuids): sorted, comma-joined. */
export function registryIdsValue(ids: readonly string[]): string {
  return [...new Set(ids)].sort().join(',')
}

export function baseline(settings: Settings, name: FieldName): string {
  if (name === 'filament_sync') return syncValue(settings.filament_sync)
  if (name === 'print_auto_import') return settings.print_auto_import ? 'true' : 'false'
  // #6868 — on until the settings say otherwise, as the backend's default.
  if (name === 'filament_shopping_auto_add_empty') return settings.filament_shopping_auto_add_empty === false ? 'false' : 'true'
  if (name === 'filament_auto_archive_empty') return settings.filament_auto_archive_empty === false ? 'false' : 'true'
  if (name === 'filament_preset_mirror') return settings.filament_preset_mirror === false ? 'false' : 'true'
  // #10216 — on, from warnings, until the settings say otherwise, as the backend's defaults.
  if (name === 'render_mesh_check') return settings.render_mesh_check === false ? 'false' : 'true'
  if (name === 'render_mesh_check_severity') return settings.render_mesh_check_severity ?? 'warning'
  // #8612 — off until the settings say otherwise, as the backend's default.
  if (name === 'fleet_session_files_upload') return settings.fleet_session_files_upload === true ? 'true' : 'false'
  if (name === 'fleet_capture_logins') return settings.fleet_capture_logins === true ? 'true' : 'false'
  if (name === 'fleet_forget_any_machine') return settings.fleet_forget_any_machine === true ? 'true' : 'false'
  if (name === 'fleet_rescan_any_machine') return settings.fleet_rescan_any_machine === true ? 'true' : 'false'
  if (name === 'fleet_login_any_machine') return settings.fleet_login_any_machine === true ? 'true' : 'false'
  if (name === 'fleet_remote_control_after_rotation') return settings.fleet_remote_control_after_rotation === true ? 'true' : 'false'
  if (name === 'fleet_tmux_spawn') return settings.fleet_tmux_spawn === true ? 'true' : 'false'
  if (name === 'fleet_tmux_send') return settings.fleet_tmux_send === true ? 'true' : 'false'
  if (name === 'fleet_tmux_terminal') return settings.fleet_tmux_terminal === true ? 'true' : 'false'
  if (name === 'fleet_tmux_shell') return settings.fleet_tmux_shell === true ? 'true' : 'false'
  if (name === 'fleet_desktops') return settings.fleet_desktops === true ? 'true' : 'false'
  if (name === 'fleet_tmux_any_person') return settings.fleet_tmux_any_person === true ? 'true' : 'false'
  // #7156 — on until the settings say otherwise, as the backend's default.
  if (name === 'filament_auto_add_unknown_rfid') return settings.filament_auto_add_unknown_rfid === false ? 'false' : 'true'
  if (name === 'flow_answerers') return answerersValue(settings.flow_answerers ?? [])
  if (name === 'person_routes_also_allow') return personAlsoValue(settings.person_routes_also_allow ?? [])
  // #8574 — on until the settings say otherwise, as the backend's default.
  if (name === 'device_task_answers') return settings.device_task_answers === false ? 'false' : 'true'
  if (name === 'print_auto_import_sources') return sourcesValue(settings.print_auto_import_sources ?? [])
  if (name === 'print_auto_import_skip_printers') return printerIdsValue(settings.print_auto_import_skip_printers ?? [])
  if (name === 'print_auto_import_skip_lan_printers')
    return registryIdsValue(settings.print_auto_import_skip_lan_printers ?? [])
  if (name === 'profile_fetch_nozzles') return nozzlesValue(settings.profile_fetch_nozzles ?? FETCH_NOZZLES)
  if (name === 'display_unit') return settings.display_unit ?? 'mm'
  if (name === 'destination_sort') return settings.destination_sort ?? 'touched'
  if (name === 'activity_follow') {
    const follow = settings.activity_follow
    return follow == null ? '' : follow.length === 0 ? FOLLOW_NOBODY : follow.join(', ')
  }
  // #9444 — one person a line; empty lets nobody in.
  if (name === 'front_door_people') return (settings.front_door_people ?? []).join('\n')
  if (name === 'asset_fetch_domains') {
    const domains = settings.asset_fetch_domains ?? []
    return domains.length === 0 ? FETCH_NOWHERE : domains.join('\n')
  }
  if (name === 'event_log_retention_kinds') return kindsValue(settings.event_log_retention_kinds ?? {})
  if (RETENTIONS.includes(name)) {
    const seconds = settings[name as 'print_run_retention_seconds' | 'operation_retention_seconds']
    return seconds == null ? '' : String(seconds / DAY_SECONDS)
  }
  return serverValue(settings, name)
}

export type Problem = { problem: string }

/** The form value for `name`, as `PUT /settings` takes it, or a problem to show. */
export function toPatchValue(name: FieldName, raw: string, settings: Settings): unknown {
  if (ID_FIELDS.includes(name)) return raw === '' ? null : Number(raw)
  // #9591 — a row per kind prefix and its seconds; none keeps no kind apart.
  if (name === 'event_log_retention_kinds') return retentionKinds(raw)
  if (
    name === 'display_unit' ||
    name === 'destination_sort' ||
    name === 'library_backend' ||
    name === 'slicer_backend' ||
    name === 'render_mesh_check_severity'
  )
    return raw
  if (
    name === 'store_s3_path_style' ||
    name === 'print_auto_import' ||
    name === 'filament_shopping_auto_add_empty' ||
    name === 'filament_auto_archive_empty' ||
    name === 'filament_preset_mirror' ||
    name === 'filament_auto_add_unknown_rfid' ||
    name === 'render_mesh_check' ||
    name === 'fleet_session_files_upload' ||
    name === 'fleet_capture_logins' ||
    name === 'fleet_forget_any_machine' ||
    name === 'fleet_rescan_any_machine' ||
    name === 'fleet_login_any_machine' ||
    name === 'front_door_identity' ||
    name === 'fleet_remote_control_after_rotation' ||
    name === 'fleet_tmux_spawn' ||
    name === 'fleet_tmux_send' ||
    name === 'fleet_tmux_terminal' ||
    name === 'fleet_tmux_shell' ||
    name === 'fleet_desktops' ||
    name === 'fleet_tmux_any_person' ||
    name === 'device_task_answers'
  )
    return raw === 'true'
  // #7156 — a whole °C and a decimal of hours, each in its bounds; empty offers none.
  if (name === 'filament_drying_temp_c') {
    if (raw.trim() === '') return null
    const temp = Number(raw)
    if (!Number.isInteger(temp) || temp < DRYING.tempMin || temp > DRYING.tempMax) {
      return { problem: `Enter ${DRYING.tempMin} to ${DRYING.tempMax} °C, or leave it empty to offer none.` } satisfies Problem
    }
    return temp
  }
  if (name === 'filament_drying_hours') {
    const text = raw.trim()
    if (text === '') return null
    const hours = Number(text)
    if (!/^\d+(\.\d+)?$/.test(text) || hours < DRYING.hoursMin || hours > DRYING.hoursMax) {
      return { problem: `Enter ${DRYING.hoursMin} to ${DRYING.hoursMax} hours, or leave it empty to offer none.` } satisfies Problem
    }
    return text
  }
  // #6265 — one direction per data type: the form's six-part string, split.
  if (name === 'filament_sync') return syncParts(raw)
  // #7471 — an empty list is people only.
  if (name === 'flow_answerers') return raw === '' ? [] : raw.split(',')
  // #9412 — an empty list is a person signed in themselves only.
  if (name === 'person_routes_also_allow') return raw === '' ? [] : raw.split(',')
  // #4699 — an empty list allows no source (each print goes to Unsorted imports) or skips no printer.
  if (name === 'print_auto_import_sources') return raw === '' ? [] : raw.split(',')
  if (name === 'print_auto_import_skip_printers') return raw === '' ? [] : raw.split(',').map(Number)
  if (name === 'print_auto_import_skip_lan_printers') return raw === '' ? [] : raw.split(',')
  // #6625 — a fetch with no nozzle would export nothing, so the API needs one.
  if (name === 'profile_fetch_nozzles') {
    return raw === '' ? ({ problem: 'Choose at least one nozzle.' } satisfies Problem) : raw.split(',')
  }
  if (RETENTIONS.includes(name)) {
    // Empty keeps every row; a number of days prunes the older ones.
    if (raw.trim() === '') return null
    const days = Number(raw)
    if (!Number.isFinite(days) || days < 1 || days > RETENTION_MAX_DAYS) {
      return { problem: `Enter 1 to ${RETENTION_MAX_DAYS} days, or leave it empty to keep every one.` } satisfies Problem
    }
    return days * DAY_SECONDS
  }
  if (name === 'activity_follow') {
    const items = raw.split(',').map((one) => one.trim()).filter((one) => one !== '')
    if (items.length === 0) return null
    if (items.length === 1 && items[0] === FOLLOW_NOBODY) return []
    return items
  }
  // #9444 — one person a line (`email` or `email=principal`); none lets nobody in.
  if (name === 'front_door_people') return raw.split('\n').map((one) => one.trim()).filter((one) => one !== '')
  if (name === 'asset_fetch_domains') {
    const items = [...new Set(raw.split(/[\s,]+/).filter((one) => one !== ''))]
    if (items.length === 0) return null
    if (items.length === 1 && items[0] === FETCH_NOWHERE) return []
    return items
  }
  if (name === 'filament_label_job_wait_minutes') {
    if (raw.trim() === '') return null
    const minutes = Number(raw)
    if (!Number.isInteger(minutes) || minutes < LABEL_JOB_WAIT.min || minutes > LABEL_JOB_WAIT.max) {
      return { problem: `Enter ${LABEL_JOB_WAIT.min} to ${LABEL_JOB_WAIT.max} minutes, or leave it empty for ${LABEL_JOB_WAIT.default}.` } satisfies Problem
    }
    return minutes
  }
  if (name === 'filament_sync_pass_ttl_days') {
    if (raw.trim() === '') return null
    const days = Number(raw)
    if (!Number.isInteger(days) || days < SYNC_PASS_TTL.min || days > SYNC_PASS_TTL.max) {
      return { problem: `Enter ${SYNC_PASS_TTL.min} to ${SYNC_PASS_TTL.max} days, or leave it empty for ${SYNC_PASS_TTL.default}.` } satisfies Problem
    }
    return days
  }
  if (name === 'fleet_uploads_max_age_days' || name === 'fleet_uploads_max_total_bytes') {
    if (raw.trim() === '') return null
    const n = Number(raw)
    const age = name === 'fleet_uploads_max_age_days'
    const { max } = age ? FLEET_UPLOAD_AGE : FLEET_UPLOAD_BYTES
    if (!Number.isSafeInteger(n) || n < 0 || n > max) {
      return {
        problem: age
          ? `Enter 1 to ${max} days, or leave it empty to keep them at any age.`
          : `Enter a number of bytes up to ${max}, or leave it empty for no limit.`,
      } satisfies Problem
    }
    return n
  }
  if (name === 'service_credential_retention_days') {
    if (raw.trim() === '') return null
    const days = Number(raw)
    if (!Number.isInteger(days) || days < CREDENTIAL_RETENTION.min || days > CREDENTIAL_RETENTION.max) {
      return {
        problem: `Enter 1 to ${CREDENTIAL_RETENTION.max} days, 0 to keep every one, or leave it empty for the default.`,
      } satisfies Problem
    }
    return days
  }
  if (name === 'activity_ttl_seconds' || name === 'activity_repair_window_seconds') {
    if (raw.trim() === '') return null
    const seconds = Number(raw)
    const { min, max } = name === 'activity_ttl_seconds' ? ACTIVITY_TTL : ACTIVITY_REPAIR
    if (!Number.isFinite(seconds)) return { problem: 'Enter a number of seconds, or leave it empty for the default.' } satisfies Problem
    if (seconds < min || seconds > max) {
      return { problem: `Enter ${min} to ${max} seconds.` } satisfies Problem
    }
    return seconds
  }
  // #7333 — empty keeps all footage, which beats the deployment's value until it is reset.
  if (name === 'camera_footage_retention_seconds' || name === 'camera_print_video_retention_seconds') {
    if (raw.trim() === '') return null
    const seconds = Number(raw)
    if (!Number.isInteger(seconds) || seconds < DAY_SECONDS || seconds > RETENTION_MAX_DAYS * DAY_SECONDS) {
      return { problem: `Enter at least ${DAY_SECONDS} seconds (a day), or leave it empty to keep all footage.` } satisfies Problem
    }
    return seconds
  }
  const kind = SPECS[name]?.kind ?? extraSpecs(settings).find((spec) => spec.name === name)?.kind
  if (kind === 'bool') return raw === 'true'
  if (kind === 'json') {
    if (raw.trim() === '') return null
    try {
      return JSON.parse(raw) as unknown
    } catch {
      return { problem: 'Enter valid JSON.' } satisfies Problem
    }
  }
  if (kind === 'seconds' || kind === 'count' || kind === 'bytes') {
    if (raw.trim() === '') return { problem: 'Enter a value, or reset it to the deployment value.' } satisfies Problem
    const number = Number(raw)
    if (!Number.isFinite(number)) return { problem: 'Enter a number.' } satisfies Problem
    // #2348 — none of them takes a negative, and a count is whole; the API checks each
    // field's own bounds too and names the field it refuses.
    if (number < 0) return { problem: 'Enter 0 or more.' } satisfies Problem
    if (kind === 'count' && !Number.isInteger(number)) return { problem: 'Enter a whole number.' } satisfies Problem
    return number
  }
  // Text: empty clears it, which beats the deployment's value until it is reset.
  return raw === '' ? null : raw
}

/** The backend's `core/settings.py` `KIND_PREFIX`: dotted lowercase segments. */
const KIND_PREFIX = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$/

/** One row of `event_log_retention_kinds`'s editor: a kind prefix and its seconds, as typed. */
export type KindRow = { prefix: string; seconds: string }

/** #9626 — the form's value of `event_log_retention_kinds`: a `prefix=seconds` line per row, sorted. */
export function kindsValue(kinds: Record<string, number>): string {
  return Object.keys(kinds)
    .sort()
    .map((prefix) => `${prefix}=${kinds[prefix]}`)
    .join('\n')
}

/**
 * `kindsValue`'s lines as rows; a line with no `=` is a prefix with no seconds yet. Split at
 * the last `=`: seconds never hold one, so a prefix typed with one stays whole and the check
 * says it is not a kind (#9668).
 */
export function kindRows(raw: string): KindRow[] {
  return raw
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => {
      const at = line.lastIndexOf('=')
      return at < 0 ? { prefix: line, seconds: '' } : { prefix: line.slice(0, at), seconds: line.slice(at + 1) }
    })
}

/** The rows as the form holds them; a row with neither part is left out. */
export function rowsValue(rows: readonly KindRow[]): string {
  return rows
    .filter((row) => row.prefix.trim() !== '' || row.seconds.trim() !== '')
    .map((row) => `${row.prefix.trim()}=${row.seconds.trim()}`)
    .join('\n')
}

/** `event_log_retention_kinds` from the form's rows: each prefix once, each 0 or more seconds. */
function retentionKinds(raw: string): Record<string, number> | Problem {
  const kinds: Record<string, number> = {}
  for (const { prefix, seconds } of kindRows(raw)) {
    if (!KIND_PREFIX.test(prefix)) {
      return { problem: `"${prefix}" is not a kind: use lowercase words joined by dots, such as job.progress.` }
    }
    if (prefix in kinds) return { problem: `${prefix} is listed twice.` }
    const number = Number(seconds)
    if (seconds === '' || !Number.isFinite(number) || number < 0) {
      return { problem: `Enter 0 or more seconds for ${prefix}.` }
    }
    kinds[prefix] = number
  }
  return kinds
}

export function isProblem(value: unknown): value is Problem {
  return typeof value === 'object' && value !== null && 'problem' in value
}


export type StoreChoice = {
  backend: 'local' | 's3'
  s3Ready: boolean
}

/**
 * #426 — the Blob store choice shows, sends and compares the local store until the S3
 * store is ready. The Bambuddy library is no choice: outputs live only in a blob store
 * that holds them, and the server refuses `store_backend=bambuddy` (#7257, reason
 * `outputs-need-a-blob-store`), so a stored or chosen `bambuddy` reads as local here.
 */
export function storeChoice(settings: Settings, value: (name: FieldName) => string): StoreChoice {
  // The S3 store needs its SAVED endpoint, bucket and both keys, as the server does.
  const savedS3 = (name: FieldName) => baseline(settings, name) !== ''
  const s3Ready =
    savedS3('store_s3_endpoint') &&
    savedS3('store_s3_bucket') &&
    savedS3('store_s3_access_key_id') &&
    Boolean(settings.has_store_s3_secret_access_key)
  const backend = value('store_backend') === 's3' && s3Ready ? 's3' : 'local'
  return { backend, s3Ready }
}
