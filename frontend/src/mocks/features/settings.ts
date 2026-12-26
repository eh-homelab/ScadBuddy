import { HttpResponse, delay, http } from 'msw'
import type { BambuddyStatus, Settings, StorefrontSliceProfile } from '../../api/types'
import * as fixtures from '../fixtures'
import { state as orders } from './orders/state'
import { profileTypes } from './filament'
import { mockSessionPrincipal } from './auth'
import { forgetMockProjectTarget, forgetMockRemembered, mockRemembered, mockSettings, problem, setMockSettings } from '../handlers'

/**
 * #322 — the Settings page's routes: `GET`/`PUT /settings`, the connection test, what
 * the print dialog remembers, and Bambuddy's read-only status. The settings values and
 * the remembered choices stay in `handlers.ts`, because the send, plate, upload and
 * print routes read them too; this module reads and writes them through its accessors.
 */

const base = '/api/v1'

/** `FilamentSync`'s data types and the directions each takes (`core/settings.py`). */
const FILAMENT_SYNC_KINDS = ['spools', 'weights', 'tags', 'presets', 'suppliers', 'locations'] as const
const SYNC_DIRECTIONS = ['off', 'sb_to_bb', 'bb_to_sb', 'two_way']

const state = {
  bambuddyStatus: structuredClone(fixtures.bambuddyStatus) as BambuddyStatus,
  /** The values the mock process "started" with, for `restart_required`. */
  running: structuredClone(fixtures.settings) as Settings,
}

export function reset(): void {
  state.bambuddyStatus = structuredClone(fixtures.bambuddyStatus)
  state.running = structuredClone(fixtures.settings)
  syncRestored = false
  try {
    sessionStorage.removeItem(SYNC_STORAGE_KEY)
  } catch {
    // Nothing stored.
  }
}

/**
 * #6265 — the saved `filament_sync` is kept in `sessionStorage` too, so a reload shows the
 * directions a test saved, as the server's row would. Each Playwright test has its own
 * context; `reset` clears it.
 */
const SYNC_STORAGE_KEY = 'sb-mock-filament-sync'
let syncRestored = false

function keepFilamentSync(): void {
  try {
    sessionStorage.setItem(SYNC_STORAGE_KEY, JSON.stringify(mockSettings().filament_sync))
  } catch {
    // No storage: the choice lasts as long as the page.
  }
}

/** Puts back the `filament_sync` a reload kept, once per page. */
export function restoreFilamentSync(): void {
  if (syncRestored) return
  syncRestored = true
  try {
    const kept = sessionStorage.getItem(SYNC_STORAGE_KEY)
    if (kept) setMockSettings({ ...mockSettings(), filament_sync: JSON.parse(kept) as Settings['filament_sync'] })
  } catch {
    // No storage, or nothing readable in it: the seeded value stays.
  }
}

/** The settings the mock process runs with, as if it had just restarted. */
export function restartMockBackend(): void {
  state.running = structuredClone(mockSettings())
  setMockSettings({ ...mockSettings(), restart_required: [] })
}

const SECRETS = {
  bambuddy_api_key: 'has_api_key',
  bambuddy_render_api_key: 'has_render_api_key',
  google_fonts_api_key: 'has_google_fonts_api_key',
  store_s3_secret_access_key: 'has_store_s3_secret_access_key',
  git_remote_token: 'has_git_remote_token',
  storefront_turnstile_secret: 'has_storefront_turnstile_secret',
} as const
/** The env-seeded fields a clear can hold; the rest are numbers, switches or a level. */
const NULLABLE = new Set([
  'bambuddy_url',
  'bambuddy_api_key',
  'bambuddy_render_api_key',
  'public_url',
  'default_plate',
  'google_fonts_api_key',
  'temporal_ui_url',
  'grafana_url',
  'trace_url_template',
  'hms_search_url_template',
  'filament_default_cost_per_kg',
  'filament_drying_temp_c',
  'filament_drying_hours',
  'filament_label_base_url',
  'store_s3_endpoint',
  'store_s3_bucket',
  'store_s3_access_key_id',
  'store_s3_secret_access_key',
  'git_remote_url',
  'git_remote_username',
  'git_remote_token',
  // #5283 — the storefront's mail.
  'storefront_mail_host',
  'storefront_mail_user',
  'storefront_mail_sender',
  'storefront_turnstile_site_key',
  'storefront_turnstile_secret',
])
/** #6153 — backend `wire.py` `SUPPORT_MATERIAL`. */
const SUPPORT_MATERIAL = /support|pva|bvoh|hips/i
/** ISO 4217's codes with no minor unit (backend `orders/currency.py` `NO_MINOR_UNIT`). */
const NO_MINOR_UNIT = new Set(['XAG', 'XAU', 'XBA', 'XBB', 'XBC', 'XBD', 'XDR', 'XPD', 'XPT', 'XSU', 'XTS', 'XUA', 'XXX'])
/** #4250 — the price book's decimal strings (`core/settings.py` `decimal_string`). */
const PRICING_DECIMALS = new Set([
  'pricing_machine_rate_per_hour',
  'pricing_setup_fee',
  'pricing_labour_per_item',
  'pricing_markup_percent',
  'rough_estimate_factor',
  // #5326 — job cost.
  'pricing_labour_rate_per_hour',
  'pricing_usd_rate',
  'orders_thin_margin_percent',
  // #5281 — auto tax, below 100.
  'orders_tax_percent',
  // #6133 — the handling fee's percent, 0 to 100, at most two decimals.
  'orders_purchase_fee_percent',
])

/** #5281 — `money.py` `DepositRule`'s checks, or the message of the first one a rule fails. */
function depositRuleProblem(rule: Record<string, unknown>): string | null {
  if (!['has_request', 'total_above', 'first_order'].includes(String(rule.criterion))) return "criterion: Input should be 'has_request', 'total_above' or 'first_order'"
  if ((rule.percent == null) === (rule.amount_minor == null)) return 'Value error, a rule has exactly one of percent and amount_minor'
  if ((rule.above_minor != null) !== (rule.criterion === 'total_above')) return 'Value error, above_minor is set exactly when the criterion is total_above'
  if (rule.percent != null && !(/^\d+(\.\d+)?$/.test(String(rule.percent)) && Number(rule.percent) > 0 && Number(rule.percent) <= 100)) return 'percent: Value error, a percent is above 0 and at most 100'
  if (rule.amount_minor != null && !(Number.isInteger(rule.amount_minor) && (rule.amount_minor as number) >= 1)) return 'amount_minor: Input should be greater than or equal to 1'
  if (rule.above_minor != null && !(Number.isInteger(rule.above_minor) && (rule.above_minor as number) >= 0)) return 'above_minor: Input should be greater than or equal to 0'
  return null
}

/** #5281 — `money.py` `ShippingOption`'s checks. */
function shippingOptionProblem(option: Record<string, unknown>): string | null {
  if (!/^[a-z0-9_-]{1,40}$/.test(String(option.id ?? ''))) return "id: String should match pattern '^[a-z0-9_-]{1,40}$'"
  const label = typeof option.label === 'string' ? [...option.label].length : 0
  if (label < 1 || label > 200) return 'label: String should have 1 to 200 characters'
  if (!(Number.isInteger(option.amount_minor) && (option.amount_minor as number) >= 0)) return 'amount_minor: Input should be greater than or equal to 0'
  if (typeof option.ships !== 'boolean') return 'ships: Input should be a valid boolean'
  return null
}
/** #5283 — the storefront mail's login and TLS mode, checked on the merged result. */
const MAIL_LOGIN_TLS = ['storefront_mail_user', 'storefront_mail_tls']
/** The settings the backend's `StoreNotReadyError` is decided from. */
const STORE_READINESS = [
  'store_backend',
  'library_backend',
  'bambuddy_url',
  'library_folder_id',
  'store_s3_endpoint',
  'store_s3_region',
  'store_s3_bucket',
  'store_s3_prefix',
  'store_s3_access_key_id',
  'store_s3_secret_access_key',
  'store_s3_path_style',
]
const AT_LEAST_ONE = new Set(['render_concurrency', 'check_concurrency', 'library_max_bytes'])
const MORE_THAN_ZERO = new Set([
  'render_timeout',
  'template_activity_max_timeout',
  'job_ttl',
  'media_upload_max_bytes',
  'read_max_objects',
  'read_max_visits',
  'read_max_triangles',
  'read_max_paint_digits',
  'read_max_paint_code_digits',
])

function envName(name: string): string {
  return `SCADBUDDY_${name.toUpperCase()}`
}

function refused(name: string, msg: string) {
  return HttpResponse.json(
    {
      type: 'about:blank',
      title: 'Unprocessable Content',
      status: 422,
      detail: 'the request did not match the expected shape',
      errors: [{ loc: ['body', name], msg }],
    },
    { status: 422, headers: { 'Content-Type': 'application/problem+json' } },
  )
}

/** Mirrors `SettingsStore.save` and `SettingsPatch`'s checks, then the view's bookkeeping. */
function putSettings(body: Record<string, unknown>) {
  const sources = { ...mockSettings().sources }
  const next: Record<string, unknown> = { ...mockSettings() }
  const reset = (body.reset as string[] | undefined) ?? []
  const envSeeded = new Set(Object.keys(fixtures.settingsApplies))
  for (const name of reset) {
    if (!envSeeded.has(name)) return refused('reset', `${name}: not an env-seeded setting, so nothing to reset`)
  }
  for (const [name, sent] of Object.entries(body)) {
    if (name === 'reset') continue
    // #10982 — the API's validator answers a blank HMS search template as no template.
    const value = name === 'hms_search_url_template' && typeof sent === 'string' && !sent.trim() ? null : sent
    if (name === 'orders_deposit_policy' || name === 'storefront_shipping_options') {
      const rows = (value ?? []) as Record<string, unknown>[]
      if (rows.length > 20) return refused(name, 'List should have at most 20 items')
      const check = name === 'orders_deposit_policy' ? depositRuleProblem : shippingOptionProblem
      for (const [i, row] of rows.entries()) {
        const bad = check(row)
        if (bad) return refused(`${name}.${i}`, bad)
      }
      if (name === 'storefront_shipping_options' && new Set(rows.map((o) => o.id)).size < rows.length) return refused(name, 'Value error, shipping option ids are unique')
      // The view answers an empty list for null.
      next[name] = rows
      continue
    }
    // #6153 — `slice_profile.py` keeps each material casefolded.
    if (name === 'storefront_slice_profile' && value) {
      const profile = value as StorefrontSliceProfile
      // As `check_profile`: each type is one not archived.
      const live = new Set(profileTypes().map((type) => type.id))
      const gone = Object.entries(profile.materials ?? {}).find(([, id]) => !live.has(id))
      if (gone) return refused(`${name}.materials.${gone[0].toLowerCase()}`, `no filament type ${gone[1]} for ${gone[0].toLowerCase()}`)
      next[name] = { ...profile, materials: Object.fromEntries(Object.entries(profile.materials ?? {}).map(([m, id]) => [m.toLowerCase(), id])) }
      continue
    }
    if (name === 'storefront_payment_instructions' && typeof value === 'string' && value.length > 2000) return refused(name, 'String should have at most 2000 characters')
    // #8675 — `SettingsPatch`'s bounds: 1 to 3650 days.
    if (name === 'payment_webhook_retention_days' && typeof value === 'number' && (value < 1 || value > 3650))
      return refused(name, value < 1 ? 'Input should be greater than or equal to 1' : 'Input should be less than or equal to 3650')
    // #9391 — `Settings`' bounds: 1 to 16 uploads at once.
    if (name === 'media_uploads_at_once' && typeof value === 'number' && (value < 1 || value > 16))
      return refused(name, value < 1 ? 'Input should be greater than or equal to 1' : 'Input should be less than or equal to 16')
    // #6905 — `SettingsPatch`'s bounds: 1 to 3650 days.
    if (name === 'filament_sync_pass_ttl_days' && typeof value === 'number' && (value < 1 || value > 3650))
      return refused(name, value < 1 ? 'Input should be greater than or equal to 1' : 'Input should be less than or equal to 3650')
    // #9037 — `SettingsPatch`'s bounds: 1 to 1440 minutes.
    if (name === 'filament_label_job_wait_minutes' && typeof value === 'number' && (value < 1 || value > 1440))
      return refused(name, value < 1 ? 'Input should be greater than or equal to 1' : 'Input should be less than or equal to 1440')
    // #8539 — `SettingsPatch`'s bounds: 0 to 3650 days.
    if (name === 'service_credential_retention_days' && typeof value === 'number' && (value < 0 || value > 3650))
      return refused(name, value < 0 ? 'Input should be greater than or equal to 0' : 'Input should be less than or equal to 3650')
    // #9617 — `SettingsPatch`'s bounds: 0 to 3650 days, 0 to 2^50 bytes.
    if (name === 'fleet_uploads_max_age_days' && typeof value === 'number' && (value < 0 || value > 3650))
      return refused(name, value < 0 ? 'Input should be greater than or equal to 0' : 'Input should be less than or equal to 3650')
    if (name === 'fleet_uploads_max_total_bytes' && typeof value === 'number' && (value < 0 || value > 2 ** 50))
      return refused(name, value < 0 ? 'Input should be greater than or equal to 0' : `Input should be less than or equal to ${2 ** 50}`)
    // #7170 — `label_printing.server_url`: http or https, a host, no login, path, query or fragment.
    if (name === 'filament_label_server_url' && typeof value === 'string') {
      const text = value.trim()
      let ok = !/[?#]/.test(text)
      try {
        const parsed = new URL(text)
        ok = ok && (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.hostname !== '' && parsed.username === '' && parsed.password === '' && (parsed.pathname === '' || parsed.pathname === '/') && /^https?:\/\/[^/]/.test(text)
      } catch {
        ok = false
      }
      if (!ok) return refused(name, 'Value error, a label print server is an http or https URL with a host only')
      next[name] = text.replace(/\/+$/, '')
      continue
    }
    // #8612 — stored only, off by default; a null puts the default back.
    // #9063 — the same for fleetd's login capture.
    // #8450 — and for who may forget a fleet machine; #9297 — and who may ask one for a rescan;
    // #11537 — and who may choose its login.
    // #9444 — and the front door's switch, and its list of people (empty by default).
    if (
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
      name === 'fleet_tmux_any_person'
    ) {
      next[name] = value ?? false
      continue
    }
    if (name === 'front_door_people') {
      next[name] = value ?? []
      continue
    }
    // #9412 — stored only, sorted and once each; a null puts back the default (nobody).
    // #9453 — naming `anonymous` stores the caller's own principal, as `api/settings.py`
    // `_person_routes_by_a_person` does (403 `person_only` while signed out); any other
    // value clears it.
    if (name === 'person_routes_also_allow') {
      const also = [...new Set((value as string[] | null) ?? [])].sort()
      const principal = also.includes('anonymous') ? mockSessionPrincipal() : null
      if (also.includes('anonymous') && principal === null) {
        return HttpResponse.json(
          {
            type: 'https://scadbuddy.dev/problems/person_only',
            title: 'Forbidden',
            status: 403,
            detail: 'Sign in yourself to let anonymous callers act as you: an anonymous caller acts as the person who turns this on.',
          },
          { status: 403, headers: { 'Content-Type': 'application/problem+json' } },
        )
      }
      next[name] = also
      next.person_routes_anonymous_as = principal
      continue
    }
    // #9453 — never the client's: a value sent is ignored.
    if (name === 'person_routes_anonymous_as') continue
    if (!envSeeded.has(name)) {
      next[name] =
        name === 'display_unit'
          ? (value ?? 'mm')
          : name === 'asset_fetch_domains'
            ? (value ?? [...fixtures.DEFAULT_ASSET_FETCH_DOMAINS])
            : name === 'filament_shopping_auto_add_empty' ||
              name === 'filament_auto_archive_empty' ||
              name === 'filament_preset_mirror' ||
              name === 'filament_auto_add_unknown_rfid' ||
              name === 'render_mesh_check'
              ? (value ?? true)
              : name === 'render_mesh_check_severity'
                ? (value ?? 'warning')
              : name === 'filament_label_template'
                ? (value ?? { template: 'roll_50x25', width_mm: null, height_mm: null })
                : name === 'filament_label_output'
                  ? (value ?? structuredClone(fixtures.settings.filament_label_output))
                  : name === 'filament_label_server_url' ||
                      name === 'filament_label_job_options'
                    ? (value ?? structuredClone(fixtures.settings[name]))
                    : value
      continue
    }
    if (value === null && !NULLABLE.has(name)) {
      return refused(name, `Value error, ${envName(name)} cannot be cleared; reset it to follow the deployment's value`)
    }
    if (name === 'orders_currency' && !(typeof value === 'string' && /^[A-Z]{3}$/.test(value))) {
      return refused(name, "String should match pattern '^[A-Z]{3}$'")
    }
    // #4250 Ruling 5: ISO 4217 lists no minor unit for these, so nothing is priced in them.
    if (name === 'orders_currency' && NO_MINOR_UNIT.has(String(value))) {
      return refused(name, `Value error, ${envName(name)}: ${String(value)} has no minor unit in ISO 4217, so nothing can be priced in it`)
    }
    if (PRICING_DECIMALS.has(name)) {
      const text = typeof value === 'string' ? value.trim() : ''
      if (!/^\d+(\.\d+)?$/.test(text)) return refused(name, `Value error, ${envName(name)} must be at least 0`)
      if ((name === 'rough_estimate_factor' || name === 'pricing_usd_rate') && Number(text) <= 0) return refused(name, `Value error, ${envName(name)} must be more than 0`)
      if (name === 'orders_tax_percent' && Number(text) >= 100) return refused(name, `Value error, ${envName(name)} must be less than 100`)
      if (name === 'orders_purchase_fee_percent' && (Number(text) > 100 || !/^\d+(\.\d{1,2})?$/.test(text))) {
        return refused(name, `Value error, ${envName(name)} is 0 to 100 with at most two decimals`)
      }
    }
    if (name === 'order_requote_price' && value !== 'absorb' && value !== 'update_charge') {
      return refused(name, "Input should be 'absorb' or 'update_charge'")
    }
    if (name === 'pricing_rounding' && value !== 'to_minor_unit' && value !== 'to_major') {
      return refused(name, "Input should be 'to_minor_unit' or 'to_major'")
    }
    if (name === 'price_book_spool_cost' && value !== 'average' && value !== 'newest') {
      return refused(name, "Input should be 'average' or 'newest'")
    }
    // #5283 — `core/settings.py`'s checks of the storefront's mail.
    if (name === 'storefront_mail_port' && !(Number.isInteger(value) && (value as number) >= 1 && (value as number) <= 65535)) {
      return refused(name, 'Input should be between 1 and 65535')
    }
    if (name === 'storefront_mail_sender' && typeof value === 'string' && !/^[^@\s<>]+@[^@\s<>]+\.[^@\s<>]+$/.test(value.trim())) {
      return refused(name, `Value error, ${envName(name)} is an address, such as shop@example.com`)
    }
    if (name === 'storefront_mail_tls' && value !== 'starttls' && value !== 'implicit' && value !== 'none') {
      return refused(name, "Input should be 'starttls', 'implicit' or 'none'")
    }
    if (name === 'storefront_mail_host' && typeof value === 'string' && (/[\s/@]/.test(value.trim()) || !value.trim())) {
      return refused(name, `Value error, ${envName(name)} is a host name, such as smtp.example.com`)
    }
    // #6262 Task 13, #6265 — `FilamentSync` (each of its six data types takes the four
    // directions) and the bounds of the two filament fields.
    if (name === 'filament_sync') {
      const sync = (value ?? {}) as Record<string, unknown>
      if (FILAMENT_SYNC_KINDS.some((kind) => kind in sync && !SYNC_DIRECTIONS.includes(String(sync[kind])))) {
        return refused(name, "Input should be 'off', 'sb_to_bb', 'bb_to_sb' or 'two_way'")
      }
    }
    // #6625 — `profile_fetch_nozzles`: the resolver's sizes, at least one, each once.
    if (name === 'profile_fetch_nozzles' && value !== null) {
      const list = Array.isArray(value) ? (value as unknown[]) : []
      if (list.length === 0) return refused(name, 'List should have at least 1 item after validation, not 0')
      if (list.some((one) => !['0.2', '0.4', '0.6', '0.8'].includes(String(one)))) return refused(name, "Input should be '0.2', '0.4', '0.6' or '0.8'")
      if (new Set(list).size !== list.length) return refused(name, 'Value error, profile_fetch_nozzles lists each nozzle once')
    }
    if (name === 'filament_low_stock_pct' && typeof value === 'number' && value > 100) {
      return refused(name, 'Input should be less than or equal to 100')
    }
    // #7273 — `core/settings.py`'s `filament_tag_format` Literal.
    if (name === 'filament_tag_format' && value !== 'openspool' && value !== 'opentag3d') {
      return refused(name, "Input should be 'openspool' or 'opentag3d'")
    }
    // #7156 — `core/settings.py`'s bounds of the drying defaults.
    if (name === 'filament_drying_temp_c' && typeof value === 'number' && (value < 1 || value > 150)) {
      return refused(name, value < 1 ? 'Input should be greater than or equal to 1' : 'Input should be less than or equal to 150')
    }
    if (name === 'filament_drying_hours' && typeof value === 'string' && !(Number(value) >= 0.1 && Number(value) <= 999.9)) {
      return refused(name, Number(value) > 999.9 ? 'Input should be less than or equal to 999.9' : 'Input should be greater than or equal to 0.1')
    }
    if (name === 'filament_default_cost_per_kg' && typeof value === 'string' && !/^\d+(\.\d+)?$/.test(value.trim())) {
      return refused(name, 'Input should be greater than or equal to 0')
    }
    if (name === 'filament_label_base_url' && typeof value === 'string' && !/^https:\/\/[^/?#]+$/.test(value)) {
      return refused(name, `Value error, SCADBUDDY_FILAMENT_LABEL_BASE_URL must be an https:// origin with no path, not '${value}'`)
    }
    if ((name === 'temporal_ui_url' || name === 'grafana_url') && typeof value === 'string' && !/^https?:\/\//.test(value)) {
      return refused(name, `Value error, ${envName(name)} must be an http(s) URL, not '${value}'`)
    }
    if (name === 'trace_url_template' && typeof value === 'string') {
      if (!/^https?:\/\//.test(value)) {
        return refused(name, `Value error, ${envName(name)} must be an http(s) URL, not '${value}'`)
      }
      if (!value.includes('{trace_id}')) {
        return refused(name, `Value error, ${envName(name)} must contain {trace_id}, where the trace id goes`)
      }
    }
    // #10939 — `core/settings.py` `_hms_search_url_template_is_http_with_a_code`: an http(s)
    // URL with a host and no whitespace; a place for the code.
    if (name === 'hms_search_url_template' && typeof value === 'string') {
      if (!/^https?:\/\/[^/?#]/i.test(value) || /\s/.test(value)) {
        return refused(name, `Value error, ${envName(name)} must be an http(s) URL, not '${value}'`)
      }
      if (!value.includes('{code}') && !value.includes('{short}')) {
        return refused(name, `Value error, ${envName(name)} must contain {code} or {short}, where the HMS code goes`)
      }
    }
    if (typeof value === 'number') {
      if (AT_LEAST_ONE.has(name) && value < 1) return refused(name, `Value error, ${envName(name)} must be at least 1, not ${value}`)
      if (MORE_THAN_ZERO.has(name) && value <= 0) return refused(name, `Value error, ${envName(name)} must be more than 0, not ${value}`)
      if (value < 0) return refused(name, `Value error, ${envName(name)} must be at least 0, not ${value}`)
    }
    if (name in SECRETS) {
      const has = SECRETS[name as keyof typeof SECRETS]
      next[has] = typeof value === 'string' && value.length > 0
      sources[name] = next[has] ? 'stored' : 'cleared'
      continue
    }
    next[name] = name === 'log_level' && typeof value === 'string' ? value.toUpperCase() : value
    sources[name] = value === null ? 'cleared' : 'stored'
  }
  for (const name of reset) {
    const fromEnv = name in fixtures.settingsDeployment
    const value = fromEnv
      ? fixtures.settingsDeployment[name]
      : (fixtures.settingsDefaults as Record<string, unknown>)[name] ?? null
    if (name in SECRETS) next[SECRETS[name as keyof typeof SECRETS]] = Boolean(value)
    else next[name] = value
    sources[name] = fromEnv ? 'env' : 'default'
  }
  // #7257 — `SettingsStore.save`: the outputs live only in a blob store, and the Bambuddy
  // library holds none, so a save whose merged store is `bambuddy` is refused, as the API
  // does (`OUTPUTS_NEED_A_BLOB_STORE`, reason `outputs-need-a-blob-store`).
  if (STORE_READINESS.some((name) => name in body || reset.includes(name)) && next.store_backend === 'bambuddy') {
    return problem(
      422,
      'Unprocessable Content',
      'the outputs are kept only in the blob store (#7257), and the bambuddy store holds none (spec 6.4): use the s3 store (or local)',
      { reason: 'outputs-need-a-blob-store' },
    )
  }
  // The S3 store's: its endpoint, bucket and both keys.
  if (
    STORE_READINESS.some((name) => name in body || reset.includes(name)) &&
    next.store_backend === 's3' &&
    (!next.store_s3_endpoint || !next.store_s3_bucket || !next.store_s3_access_key_id || !next.has_store_s3_secret_access_key)
  ) {
    return problem(
      422,
      'Unprocessable Content',
      'the S3 store needs its endpoint, bucket, access key id and secret access key saved first',
    )
  }
  // #3827 — `SettingsStore.save`: ScadBuddy's own library needs a content store.
  if (
    STORE_READINESS.some((name) => name in body || reset.includes(name)) &&
    next.library_backend === 'native' &&
    (next.store_backend ?? 'local') === 'local'
  ) {
    return problem(
      422,
      'Unprocessable Content',
      "ScadBuddy's own library keeps its files in the blob store: set store_backend to s3 first",
    )
  }
  // #5283 — `SettingsStore.save`: a login is never sent on a plain connection.
  if (
    MAIL_LOGIN_TLS.some((name) => name in body || reset.includes(name)) &&
    next.storefront_mail_user &&
    next.storefront_mail_tls === 'none'
  ) {
    return problem(
      422,
      'Unprocessable Content',
      'a plain connection (storefront_mail_tls none) is for a relay with no login: clear the user, or use starttls or implicit',
    )
  }
  next.sources = sources
  next.restart_required = Object.entries(fixtures.settingsApplies)
    .filter(([name, applies]) => applies === 'restart' && next[name] !== (state.running as Record<string, unknown>)[name])
    .map(([name]) => name)
  setMockSettings(next as Settings)
  return HttpResponse.json(mockSettings())
}

export const handlers = [
  http.get(`${base}/settings`, () => {
    restoreFilamentSync()
    return HttpResponse.json(mockSettings())
  }),

  http.put(`${base}/settings`, async ({ request }) => {
    restoreFilamentSync()
    const body = (await request.json()) as Record<string, unknown>
    // Stored before the answer comes back, as the server commits before it responds.
    const response = putSettings(body)
    if (response.ok && ('filament_sync' in body || ((body.reset as string[] | undefined) ?? []).includes('filament_sync'))) keepFilamentSync()
    await delay(120)
    return response
  }),

  // #6153, #6574 — the shop slice profile's choices (`api/storefront_slice.py`): the price
  // book's materials, and the filament types whose presets a slot of a material takes.
  http.get(`${base}/storefront/slice-profile/options`, () => {
    const materials = new Map<string, string>()
    for (const f of orders.filaments) if (!f.archived_at && !materials.has(f.material.toLowerCase())) materials.set(f.material.toLowerCase(), f.material)
    return HttpResponse.json({
      materials: [...materials.values()].sort((a, b) => a.localeCompare(b)).map((material) => ({ material, support: SUPPORT_MATERIAL.test(material) })),
      types: profileTypes(),
    })
  }),

  http.post(`${base}/settings/test`, async () => {
    await delay(200)
    if (!mockSettings().bambuddy_url?.startsWith('http')) {
      return problem(409, 'Conflict', 'no Bambuddy URL is configured')
    }
    if (!mockSettings().has_api_key) {
      return HttpResponse.json({
        ok: false,
        detail: "Bambuddy refused the API key when asked to list the printers. The key needs the 'Read Status' scope",
        printers: [],
      })
    }
    return HttpResponse.json({
      ok: true,
      detail: 'Connected. Bambuddy reports 3DP-31B-598.',
      printers: fixtures.targets.printers,
      scopes: [
        { scope: 'Read Status', status: 'ok', required: true, detail: 'Printers, their status, and the print history.' },
        ...(
          [
            ['Manage Library', true, 'Uploading 3MFs to the library, and its folders.'],
            ['Manage Queue', true, 'Queueing prints.'],
            ['Manage Projects', false, 'Sending to a Bambuddy project.'],
            ['Manage Archives', false, 'Attaching photos and timelapses to a print.'],
            ['Manage Inventory', false, "The filament sync's writes to Bambuddy's inventory: spools, tags and K values."],
          ] as const
        ).map(([scope, required, what]) => ({
          scope,
          status: 'unknown',
          required,
          detail: `Not checked: Bambuddy cannot be asked what a key carries without a write, so a missing scope shows up when it is first used. Needed for: ${what}`,
        })),
      ],
    })
  }),

  // Each entry is forgotten through its own route; this lists them and forgets them all.
  http.get(`${base}/settings/remembered`, () => HttpResponse.json(mockRemembered())),

  http.delete(`${base}/settings/remembered`, () => {
    forgetMockRemembered()
    return HttpResponse.json(mockRemembered())
  }),

  http.delete(`${base}/settings/remembered/projects/:projectId`, ({ params }) => {
    forgetMockProjectTarget(String(params.projectId))
    return HttpResponse.json(mockRemembered())
  }),

  http.get(`${base}/settings/bambuddy`, () => {
    if (!mockSettings().bambuddy_url) return problem(409, 'Conflict', 'no Bambuddy URL is configured')
    return HttpResponse.json(state.bambuddyStatus)
  }),
]
