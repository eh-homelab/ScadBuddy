import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import type { Risk } from '../tools/registry.js'
import { crudRead, wellFormed } from '../api/crudRead.js'
import { RECORD_WAIT_MS, waitAtMost } from '../db/bounded.js'
import { unwrapUntrusted } from '../safety/untrusted.js'
import { sessionPath } from './rows.js'

// What a session touched (#931): every resource a session's tool calls
// created, changed or deleted, one `ai_session_resources` row each
// (backend/scadbuddy/migrations_agent/20261001T1824Z_session_resources.sql).
//
// Derived inline, per tool call, from the call's parsed input and its result
// (tools/registry.ts runToolWithOutcome, for any call that carries a
// session), by the per-tool extractors in
// EXTRACTORS below. Only calls that succeeded are recorded, plus the failed
// calls of the few tools whose error still names what they made
// (RECORDED_WHEN_FAILED); a refused or denied call changed nothing. A `write` or `outward` tool with no
// extractor is recorded as one `unclassified` row naming the tool, so a gap
// shows in the list instead of the call vanishing from it; a `read` tool with
// no extractor records nothing.
//
// Recording never fails the call: a row that cannot be written is reported
// through `onError` and the call's result goes back unchanged, as the audit
// log does (audit/log.ts). Nor does it hold the call up: past RECORD_WAIT_MS
// the call goes on and the late write is reported (db/bounded.ts, #1076).

export const RESOURCE_TYPES = [
  'model',
  'revision',
  'preset',
  'asset',
  'render_job',
  'output',
  'print_run',
  'print',
  // Third-party libraries by name: a model's pin (with its model) or the shared checkout (without).
  'library',
  'font',
  // Stored settings and remembered choices, by what they are for (`print_options:<scope>[:<key>]`,
  // `print_choices:<slug>`, `print_choices:library:<file id>`, `bed_type:<printer>`, `rack_algorithm:<printer>`), and a
  // registry printer (`printer:<uuid>`, #3823).
  'setting',
  // Bambuddy's own: a project, a library file, a print archive (its id, not a queue item).
  'project',
  'bambuddy_file',
  'print_archive',
  // A file in ScadBuddy's own print library (`library_backend=native`, #4507).
  'library_file',
  'unclassified',
] as const
export type ResourceType = (typeof RESOURCE_TYPES)[number]

/** The kinds a session list can be filtered by (#931's reverse lookup): every kind with an id. */
export const LOOKUP_TYPES = [
  'model',
  'revision',
  'preset',
  'asset',
  'render_job',
  'output',
  'print_run',
  'print',
  'library',
  'font',
  'setting',
  'project',
  'bambuddy_file',
  'print_archive',
  'library_file',
] as const satisfies readonly Exclude<ResourceType, 'unclassified'>[]
export type LookupType = (typeof LOOKUP_TYPES)[number]
// Every kind but `unclassified` is in LOOKUP_TYPES: a kind added to RESOURCE_TYPES alone fails typecheck here.
const LOOKUP_COMPLETE: [Exclude<ResourceType, 'unclassified' | LookupType>] extends [never] ? true : never = true
void LOOKUP_COMPLETE

/**
 * A resource to find the sessions of. A `model` matches every row of that
 * model (`model_slug`: the model itself, its revisions, presets, assets,
 * renders and outputs); any other kind matches its own id.
 */
export type ResourceRef = { type: LookupType; id: string }

export const RESOURCE_ACTIONS = ['created', 'modified', 'deleted'] as const
export type ResourceAction = (typeof RESOURCE_ACTIONS)[number]

/**
 * One resource one call touched. `model` is the model it belongs to (its own
 * slug for a model), so a session's revisions can be grouped by model and a
 * model's sessions found. `after` is the version it became, where it has one
 * (a revision's or model's commit, a render's model version, the last project).
 *
 * `before` (column `before_id`) is what the resource came from, and what that
 * is depends on its type (#1076):
 *
 * | type            | tools                                         | `before` is                          |
 * |-----------------|-----------------------------------------------|--------------------------------------|
 * | `revision`      | every revision tool, library pins             | the model's previous commit (#1071)  |
 * | `model`         | duplicate_model, create_from_template         | the model or template copied         |
 * | `preset`        | duplicate_preset                              | the preset copied                    |
 * | `library`       | remove_library_checkout                       | the commit the checkout was at       |
 * | `print_run`     | print_output                                  | the output printed                   |
 * | `print`         | print_output, file_output_under_project       | the output printed or filed          |
 * | `print_run`, `print` | print_again                              | the print archive printed again      |
 * | `bambuddy_file` | send_to_bambuddy, file_output_in_project_folder, browser_generate | the output it holds |
 * | `library_file`  | file_output_in_project_folder, browser_generate (a native folder) | the output it holds |
 * | `project`, `print_archive` | file_output_under_project          | the output filed                     |
 *
 * Every other row leaves it null.
 *
 * Every library file touch is `library_file` for a native id (`NATIVE_ID_BASE` and up), else `bambuddy_file`.
 */
export type Touch = {
  type: ResourceType
  /** The resource's id; null only for `unclassified`. */
  id: string | null
  action: ResourceAction
  model?: string | null
  before?: string | null
  after?: string | null
}

export type Extractor = (input: Record<string, unknown>, result: unknown) => Touch[]

function str(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null
}

/** What a print tool printed (#1756): its output, or `library:<file id>`, the run's own subject. */
function printed(input: Record<string, unknown>): string | null {
  const file = bambuddyId(input.library_file_id)
  return file ? `library:${file}` : str(input.output_id)
}

/** The run a print started and the queue items it answers, each with `before`. */
function printRun(result: unknown, before: string | null): Touch[] {
  const run = str(field(result, 'id'))
  const items = field(field(result, 'result'), 'queue_item_ids')
  return [
    ...(run ? [{ type: 'print_run' as const, id: run, action: 'created' as const, before }] : []),
    ...(Array.isArray(items) ? items : [])
      .filter((item): item is number | string => typeof item === 'number' || typeof item === 'string')
      .map((item) => ({ type: 'print' as const, id: String(item), action: 'created' as const, before })),
  ]
}

/** A print run a call changed, by the `run_id` it named. */
function runTouched(input: Record<string, unknown>): Touch[] {
  const run = str(input.run_id)
  return run ? [{ type: 'print_run', id: run, action: 'modified' }] : []
}

function field(value: unknown, key: string): unknown {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined
}

/**
 * A call that made a revision of `slug`: the ModelRecord it answers names the
 * new commit, and its parent in the model's own history as `previous_version`
 * (#1071). Against a backend that predates that field, `before` is the parent
 * only where the call names it (`base`, which apply_patch requires and
 * update_source takes), else null. With no new commit in the answer the model
 * is recorded as changed, never its slug as a revision id.
 *
 * A call that names its `base` was refused (409) unless the model was at it, so
 * the commit it made is `base`'s child. The record is read after the write and
 * can already name another writer's commit (#2158), so a `previous_version` that
 * is not `base` (or `base` spelled out: it may be a short id) loses to `base`.
 */
function revision(input: Record<string, unknown>, result: unknown): Touch[] {
  const slug = str(field(result, 'slug')) ?? str(input.slug)
  const after = str(field(result, 'version'))
  if (!slug) return []
  if (!after) return [{ type: 'model', id: slug, action: 'modified', model: slug }]
  const previous = str(field(result, 'previous_version'))
  const base = str(input.base)
  const before = base !== null && !previous?.startsWith(base) ? base : previous
  return [{ type: 'revision', id: after, action: 'created', model: slug, before, after }]
}

/**
 * A file tool's write (tools/files.ts, #813): its answer names the new commit as
 * `revision` and its parent as `previous`, not a ModelRecord. `unchanged` committed
 * nothing. A write still running past the follow window names no revision yet, so the
 * model is recorded as changed, as `revision` records it.
 */
function fileWrite(input: Record<string, unknown>, result: unknown): Touch[] {
  if (field(result, 'status') === 'unchanged') return []
  const slug = str(field(result, 'slug')) ?? str(input.slug)
  const after = str(field(result, 'revision'))
  if (!slug) return []
  if (!after) return [{ type: 'model', id: slug, action: 'modified', model: slug }]
  return [{ type: 'revision', id: after, action: 'created', model: slug, before: str(field(result, 'previous')), after }]
}

/** A model the call made: the ModelRecord's slug and version. */
function modelCreated(result: unknown, from?: string | null): Touch[] {
  const slug = str(field(result, 'slug'))
  if (!slug) return []
  return [{ type: 'model', id: slug, action: 'created', model: slug, before: from ?? null, after: str(field(result, 'version')) }]
}

function output(result: unknown, slug: string | null): Touch[] {
  const id = str(field(result, 'id'))
  return id ? [{ type: 'output', id, action: 'created', model: str(field(result, 'slug')) ?? slug }] : []
}

/** A Bambuddy id (a number or a string) as a resource id. */
function bambuddyId(value: unknown): string | null {
  return typeof value === 'number' ? String(value) : str(value)
}

/** Bambuddy ids from a list of them. */
function ids(value: unknown): string[] {
  return (Array.isArray(value) ? value : []).flatMap((v) => {
    const id = bambuddyId(v)
    return id ? [id] : []
  })
}

/**
 * ScadBuddy's own library ids start here (backend `print_library/ids.py` `NATIVE_ID_BASE`);
 * Bambuddy's are far below it.
 * `test/touched.test.ts` reads the Python file and fails when the two differ.
 */
export const NATIVE_ID_BASE = 1_000_000_000

/**
 * A library file's kind by its id: ScadBuddy's own library's (#4507) or Bambuddy's.
 * Rows recorded before #4507 keep `bambuddy_file` for native ids; nothing rewrites them.
 */
function libraryFileType(id: string): 'library_file' | 'bambuddy_file' {
  return Number(id) >= NATIVE_ID_BASE ? 'library_file' : 'bambuddy_file'
}

/** Each library file a list of them names by `id` (a skipped one is in another list, untouched). */
function libraryFiles(files: unknown, action: ResourceAction): Touch[] {
  return (Array.isArray(files) ? files : []).flatMap((file) => {
    const id = bambuddyId(field(file, 'id'))
    return id ? [{ type: libraryFileType(id), id, action }] : []
  })
}

/** A library file holding an output, Bambuddy's or ScadBuddy's own (#4507): new only when the answer says it was made. */
function bambuddyFile(result: unknown, output: string | null): Touch[] {
  const id = bambuddyId(field(result, 'library_file_id'))
  if (!id) return []
  return [{ type: libraryFileType(id), id, action: field(result, 'created') === true ? 'created' : 'modified', before: output }]
}

/** A ProjectFile: the library file, and the project it was filed in. */
function projectFile(result: unknown, output: string | null, project: string | null): Touch[] {
  const id = bambuddyId(field(result, 'project_id')) ?? project
  return [...bambuddyFile(result, output), ...(id ? [{ type: 'project' as const, id, action: 'modified' as const }] : [])]
}

/** A library pin: the model's new revision, and the library by name. */
function libraryPin(action: ResourceAction | ((result: unknown) => ResourceAction)): Extractor {
  return (input, result) => {
    const name = str(input.name)
    const model = str(field(result, 'slug')) ?? str(input.slug)
    const done = typeof action === 'function' ? action(result) : action
    return [...revision(input, result), ...(name ? [{ type: 'library' as const, id: name, action: done, model }] : [])]
  }
}

/**
 * A pin replaces one of the same name (#1307): new only when the answer says the model did
 * not pin it before (tools/libraries.ts `pinAnswer`), else a change, as `bambuddyFile` does.
 */
const pinned = libraryPin((result) => (field(result, 'pinned_before') === false ? 'created' : 'modified'))

/** A registry printer's setting id (`printer:<uuid>`), or null without one. */
function registryPrinter(id: unknown): string | null {
  const printer = str(id)
  return printer ? `printer:${printer}` : null
}

/** A Bambuddy virtual printer, by its Bambuddy id (#4747). */
function virtualPrinter(id: unknown): string | null {
  const vp = bambuddyId(id)
  return vp ? `bambuddy_virtual_printer:${vp}` : null
}

/** A stored setting, by what it is for. */
function setting(id: string | null, extra: Partial<Touch> = {}): Touch[] {
  return id ? [{ type: 'setting', id, action: 'modified', ...extra }] : []
}

/** Tool name → extractor. A name that is not a registered tool fails test/touched.test.ts. */
export const EXTRACTORS: Readonly<Record<string, Extractor>> = {
  // Flows (#1057) touch no kind of resource here: a session's runs are found by
  // list_flow_runs' `session`, and a run's own steps say what it did.
  register_flow: () => [],
  restore_flow_version: () => [],
  start_flow_run: () => [],
  reset_flow_run: () => [],
  archive_flow: () => [],
  unarchive_flow: () => [],
  delete_flow: () => [],
  update_flow_details: () => [],
  // A run's grant (#2481) is the run's: its page shows who revoked it, and when.
  revoke_flow_grant: () => [],
  // A flow's triggers (#2484) are the flow's: its page lists them, with who made each.
  create_flow_trigger: () => [],
  update_flow_trigger: () => [],
  pause_flow_trigger: () => [],
  resume_flow_trigger: () => [],
  delete_flow_trigger: () => [],
  attach_flow_trigger_grant: () => [],
  revoke_flow_trigger_grant: () => [],
  // A starting session's answer to its run's call (#2482) is recorded on the call's hops.
  escalation_respond: () => [],
  // An answer to a flow's question (#7471) is the run's: its decision names the session.
  answer_flow_question: () => [],
  // Orders (#4249) are their own record: an order's page carries its audit line, one row
  // per status change, quote, attempt, shipment and payment, with who made each.
  customer_upsert: () => [],
  order_create: () => [],
  order_update: () => [],
  order_item_add: () => [],
  order_item_add_after_acceptance: () => [],
  order_charges_update_after_acceptance: () => [],
  order_item_update: () => [],
  order_item_revision_add: () => [],
  order_item_revision_add_after_acceptance: () => [],
  order_item_revision_send: () => [],
  order_item_quote: () => [],
  order_item_accept_quote: () => [],
  order_accept: () => [],
  order_item_print: () => [],
  order_attempt_archives: () => [],
  order_attempt_copy: () => [],
  order_item_fulfil: () => [],
  order_item_unfulfil: () => [],
  order_item_duplicate: () => [],
  order_fulfil: () => [],
  order_time_add: () => [],
  order_cost_add: () => [],
  // Purchases (#6133): the order's audit line records them.
  order_purchase_record: () => [],
  order_purchase_update: () => [],
  order_purchase_decline: () => [],
  // A customer's models (#6133 PR 4): the order's audit line records them.
  order_item_source_decline: () => [],
  order_item_source_check_again: () => [],
  order_item_source_retry_import: () => [],
  // Parts (#5543): the order's audit line records them.
  order_item_parts_set: () => [],
  // The inventory (#7067): kinds, items, lots and units are records of their own, on
  // the Inventory pages; every stock change is a move in the item's own stock line, and a
  // re-cost writes an event to each order it changes.
  inventory_kind_upsert: () => [],
  inventory_item_upsert: () => [],
  inventory_item_archive: () => [],
  inventory_item_change_kind: () => [],
  inventory_lot_receive: () => [],
  inventory_lot_update: () => [],
  inventory_lot_recost: () => [],
  inventory_lot_break_down: () => [],
  inventory_unit_receive: () => [],
  inventory_term_receive: () => [],
  inventory_unit_update: () => [],
  inventory_unit_status: () => [],
  inventory_move_use: () => [],
  inventory_move_count: () => [],
  inventory_move_kind_upsert: () => [],
  inventory_move_record: () => [],
  order_ship: () => [],
  order_close: () => [],
  order_cancel: () => [],
  order_reopen: () => [],
  order_request_payment: () => [],
  // A customer message (#5660): the order's messages and its audit line record it.
  order_notify_customer_send: () => [],
  // Deposits, the waivers and the shipping option (#5281): the order's audit line records them.
  order_deposit_set: () => [],
  order_deposit_waive: () => [],
  order_balance_waive: () => [],
  order_shipping_option_set: () => [],
  // The customer link (#5283): the order's audit line records a send and a revoke.
  order_customer_link_send: () => [],
  order_customer_link_revoke: () => [],
  order_attach: () => [],
  order_attachment_update: () => [],
  order_attachment_delete: () => [],
  // An entity's files and links (#6950) are records of their own, shown on the entity's page.
  entity_attachment_add: () => [],
  entity_attachment_update: () => [],
  entity_attachment_delete: () => [],
  entity_link_add: () => [],
  entity_link_update: () => [],
  entity_link_delete: () => [],
  // An entity's properties and a kind's property schema (#7026) are records of their own; the
  // properties show on the entity's page.
  entity_property_set: () => [],
  entity_property_schema_set: () => [],
  // A storefront listing (#6131) is a record of its own, on the Storefront page; the draft's
  // answer links it there.
  storefront_listing_draft: () => [],
  storefront_listing_publish: () => [],
  // A hosted plugin (#6938) is a record of its own, in Settings › Tools & plugins › Hosted
  // plugins; its package's pin is reviewed there too.
  hosted_plugin_create: () => [],
  hosted_plugin_update: () => [],
  hosted_plugin_file_write: () => [],
  hosted_plugin_file_delete: () => [],
  hosted_plugin_publish: () => [],
  // The price book (#4250) is a record of its own, edited on the Filament page's Types tab.
  price_book_set: () => [],
  price_book_import_spools: () => [],
  price_book_fill_densities: () => [],
  // A printer's machine rate (#4625) is a record of its own, edited on the Settings page.
  machine_rate_set: () => [],
  // Its events (#5774) are part of the same record.
  machine_rate_event_add: () => [],
  machine_rate_event_update: () => [],
  // Analyzer decisions (#4966) are a print's checks, not a resource: the print dialog's
  // analyzer panel and list_analyzer_decisions show them, and an apply sends nothing.
  apply_analyzer_fix: () => [],
  record_analyzer_decision: () => [],
  remove_analyzer_decision: () => [],
  // A mesh check's notice (#10216) is the Needs-you list's, not a resource.
  dismiss_mesh_check: () => [],
  // Models.
  create_model: (_input, result) => modelCreated(result),
  import_model: (_input, result) => modelCreated(result),
  create_from_template: (input, result) => modelCreated(result, input.from === 'blank' ? null : str(input.from)),
  duplicate_model: (input, result) => modelCreated(result, str(input.slug)),
  create_model_from_mesh: (_input, result) => modelCreated(result),
  // Scene edits and eject are revisions of the model.
  edit_scene: revision,
  eject_scene: revision,
  update_model_details: (input, result) => {
    const slug = str(input.slug)
    if (!slug) return []
    return [{ type: 'model', id: slug, action: 'modified', model: slug, after: str(field(result, 'version')) }]
  },
  delete_model: (input) => {
    const slug = str(input.slug)
    return slug ? [{ type: 'model', id: slug, action: 'deleted', model: slug }] : []
  },
  // Revisions: each answers the ModelRecord at its new commit.
  update_source: revision,
  apply_patch: revision,
  write_source_file: revision,
  delete_source_file: revision,
  edit_file: fileWrite,
  multi_edit: fileWrite,
  write_file: fileWrite,
  // `commit` is the revision restored FROM, not the new commit's parent, so it is not `before`.
  restore_version: revision,
  // A merge is a revision (its answer wraps the ModelRecord); dismiss and detach change the model.
  update_from_upstream: (input, result) => {
    if (input.action === 'merge') return revision(input, field(result, 'model'))
    const slug = str(field(result, 'slug')) ?? str(input.slug)
    return slug ? [{ type: 'model', id: slug, action: 'modified', model: slug, after: str(field(result, 'version')) }] : []
  },
  set_readme: revision,
  delete_readme: revision,
  set_model_thumbnail: revision,
  delete_model_thumbnail: revision,
  add_model_media: revision,
  // Its answer wraps the ModelRecord with the stored `path` (#5475).
  add_readme_image: (input, result) => revision(input, field(result, 'model')),
  // Presets.
  save_preset: (input, result) => {
    const id = str(field(result, 'id'))
    return id ? [{ type: 'preset', id, action: 'created', model: str(input.slug) }] : []
  },
  update_preset: (input) => {
    const id = str(input.preset_id)
    return id ? [{ type: 'preset', id, action: 'modified', model: str(input.slug) }] : []
  },
  duplicate_preset: (input, result) => {
    const id = str(field(result, 'id'))
    return id ? [{ type: 'preset', id, action: 'created', model: str(input.slug), before: str(input.preset_id) }] : []
  },
  delete_preset: (input) => {
    const id = str(input.preset_id)
    return id ? [{ type: 'preset', id, action: 'deleted', model: str(input.slug) }] : []
  },
  // Assets.
  fetch_asset: (input, result) => {
    const id = str(field(result, 'id'))
    return id ? [{ type: 'asset', id, action: 'created', model: str(input.slug) }] : []
  },
  upload_asset: (input, result) => {
    const id = str(field(result, 'id'))
    return id ? [{ type: 'asset', id, action: 'created', model: str(input.slug) }] : []
  },
  // Renders and outputs.
  render_model: (input, result) => {
    const slug = str(input.slug)
    const job = str(field(result, 'job_id'))
    return [
      ...(job ? [{ type: 'render_job' as const, id: job, action: 'created' as const, model: slug, after: str(field(result, 'model_version')) }] : []),
      ...output(field(result, 'output'), slug),
    ]
  },
  // #4968: the caller's claim is gone whether or not the job was cancelled by it.
  withdraw_render: (input) => {
    const job = str(input.job_id)
    return job ? [{ type: 'render_job', id: job, action: 'modified', model: null }] : []
  },
  save_output: (input, result) => output(result, str(input.slug)),
  // #1864: nothing is recorded until the arrange is saved; a still-running one is not.
  arrange: (_input, result) => output(field(result, 'output'), str(field(result, 'slug'))),
  set_output_thumbnail: (input) => {
    const id = str(input.output_id)
    return id ? [{ type: 'output', id, action: 'modified', model: null }] : []
  },
  rename_output: (input, result) => {
    const id = str(input.output_id)
    return id ? [{ type: 'output', id, action: 'modified', model: str(field(result, 'slug')) }] : []
  },
  // The answer names the output's model (#1071), read before it was deleted.
  delete_output: (input, result) => {
    const id = str(input.output_id)
    return id ? [{ type: 'output', id, action: 'deleted', model: str(field(result, 'slug')) }] : []
  },
  // Prints. `print` is always a Bambuddy queue item id, whichever tool queued it;
  // `print_run` is ScadBuddy's own run (backend bambuddy/runs.py PrintRun.id).
  print_output: (input, result) => printRun(result, printed(input)),
  // #4942, #4939: the run a stop or a cleared plate acts on; what it starts or stops
  // later is the run's own.
  stop_print_run: runTouched,
  confirm_plate_clear: runTouched,
  confirm_print_without_supports: runTouched,
  // #11779: each run whose place it sets.
  order_waiting_prints: (input) =>
    (Array.isArray(input.run_ids) ? input.run_ids : []).flatMap((run) => {
      const id = str(run)
      return id ? [{ type: 'print_run', id, action: 'modified' }] : []
    }),
  // Libraries and fonts.
  pin_library: pinned,
  pin_library_from_url: pinned,
  repin_library: libraryPin('modified'),
  repin_library_from_pinned_url: libraryPin('modified'),
  unpin_library: libraryPin('deleted'),
  remove_library_checkout: (input) => {
    const name = str(input.name)
    return name ? [{ type: 'library', id: name, action: 'deleted', model: null, before: str(input.commit) }] : []
  },
  // "Asked to install": an installed family is answered again without a download
  // (backend library/fonts.py `install`), and the answer does not say which happened.
  install_font: (input, result) => {
    const family = str(field(result, 'family')) ?? str(input.family)
    return family ? [{ type: 'font', id: family, action: 'created' }] : []
  },
  // Settings and remembered choices.
  set_print_options: (input) => {
    const scope = str(input.scope)
    const key = str(input.key)
    if (!scope || (scope !== 'global' && !key)) return []
    return setting(scope === 'global' ? 'print_options:global' : `print_options:${scope}:${key}`, {
      // A library file's own scope (`library:<file id>`, #1754) names no model.
      model: scope === 'model' && !key?.startsWith('library:') ? key : null,
    })
  },
  // The blob store's backend migration: one row per pair, whatever the run later copies.
  store_migrate: (input) => {
    const source = str(input.source)
    const target = str(input.target)
    return source && target ? setting(`store_migration:${source}:${target}`) : []
  },
  // #5355: a copy between the libraries is one job row; what it copies lands later, server-side.
  copy_library_files: (_input, result) => {
    const id = str(field(result, 'copy_id'))
    return id ? setting(`library_copy:${id}`) : []
  },
  // #6119: each library file a MakerWorld import made. Bambuddy's file only when Bambuddy
  // downloaded it (`bambuddy_was_existing` false); on native, ScadBuddy's file only when the copy
  // stored new bytes (`copied`). Nothing while it still runs (no ids yet).
  import_makerworld_model: (_input, result) => {
    const made: string[] = []
    const native = field(result, 'library') === 'native' && field(result, 'copied') === true ? bambuddyId(field(result, 'library_file_id')) : null
    if (native) made.push(native)
    const bambuddy = field(result, 'bambuddy_was_existing') === false ? bambuddyId(field(result, 'bambuddy_library_file_id')) : null
    if (bambuddy) made.push(bambuddy)
    return made.map((id) => ({ type: libraryFileType(id), id, action: 'created' as const }))
  },
  // #2167: only the files Bambuddy deleted or restored; a skipped one was not touched.
  delete_library_files: (_input, result) => libraryFiles(field(result, 'deleted'), 'deleted'),
  restore_library_files: (_input, result) =>
    ids(field(result, 'restored')).map((id) => ({ type: libraryFileType(id), id, action: 'created' as const })),
  // #2686: an upload makes a file, an update changes one. A folder delete records the files it
  // deleted (as delete_library_files does); the folders themselves are no recorded resource.
  upload_library_file: (_input, result) => {
    const id = bambuddyId(field(result, 'id'))
    return id ? [{ type: libraryFileType(id), id, action: 'created' }] : []
  },
  update_library_file: (input, result) => {
    const id = bambuddyId(field(result, 'id')) ?? bambuddyId(input.file_id)
    return id ? [{ type: libraryFileType(id), id, action: 'modified' }] : []
  },
  delete_library_folder: (_input, result) => libraryFiles(field(result, 'deleted'), 'deleted'),
  // #2670: a move or rename changes the file under its id; a copy creates a new one.
  move_library_file: (_input, result) => libraryFiles(field(result, 'moved'), 'modified'),
  copy_library_file: (_input, result) => libraryFiles(field(result, 'copied'), 'created'),
  rename_library_file: (_input, result) => libraryFiles([result], 'modified'),
  remember_model_print_choices: (input) => {
    const slug = str(input.slug)
    const file = bambuddyId(input.library_file_id)
    if (file) return setting(`print_choices:library:${file}`, { model: null })
    return setting(slug ? `print_choices:${slug}` : null, { model: slug })
  },
  // The printer registry (#3823): a row is configuration, recorded by its id, never its serial.
  create_printer: (_input, result) => setting(registryPrinter(field(result, 'id')), { action: 'created' }),
  update_printer: (input) => setting(registryPrinter(input.printer)),
  link_printer_bambuddy: (input) => setting(registryPrinter(input.printer)),
  unlink_printer_bambuddy: (input) => setting(registryPrinter(input.printer)),
  unlink_printer_lan: (input) => setting(registryPrinter(input.printer)),
  delete_printer: (input) => setting(registryPrinter(input.printer), { action: 'deleted' }),
  // #4439, #4747: every row the sync made or changed; a dry run touched nothing. #4798: the
  // backend's `changed` covers an `already_linked` row whose name, view or target moved, and a
  // LAN link moved to Bambuddy's new address (`relinked`) is a change in any case. A VP whose
  // target is missing (`target_missing`) keeps its own action, so it is recorded as any other.
  sync_printers_from_bambuddy: (_input, result) => {
    const entries = field(result, 'entries')
    if (field(result, 'dry_run') !== false || !Array.isArray(entries)) return []
    return entries.flatMap((entry) => {
      const action = field(entry, 'action')
      const lan = field(entry, 'lan')
      const wrote =
        field(entry, 'changed') === true ||
        action === 'created' ||
        action === 'linked' ||
        lan === 'linked' ||
        lan === 'relinked'
      return wrote
        ? setting(registryPrinter(field(entry, 'printer_id')), { action: action === 'created' ? 'created' : 'modified' })
        : []
    })
  },
  // #4747: a Bambuddy virtual printer, by its Bambuddy id (the registry row follows it).
  create_virtual_printer: (_input, result) =>
    setting(virtualPrinter(field(result, 'id')), { action: 'created' }),
  update_virtual_printer: (input) => setting(virtualPrinter(input.vp_id)),
  delete_virtual_printer: (input) => setting(virtualPrinter(input.vp_id), { action: 'deleted' }),
  remember_printer_bed_type: (input) => {
    const printer = bambuddyId(input.printer_id)
    return setting(printer ? `bed_type:${printer}` : null)
  },
  remember_printer_rack_algorithm: (input) => {
    const printer = bambuddyId(input.printer_id)
    return setting(printer ? `rack_algorithm:${printer}` : null)
  },
  // Bambuddy projects and library files.
  create_print_project: (input, result) => {
    const id = bambuddyId(field(result, 'id'))
    return id ? [{ type: 'project', id, action: input.project_id == null ? 'created' : 'modified' }] : []
  },
  // Bambuddy reuses a copy it already holds (`created` false), so only `created: true` is new.
  send_to_bambuddy: (input, result) => bambuddyFile(result, str(input.output_id)),
  file_output_in_project_folder: (input, result) =>
    projectFile(result, str(input.output_id), bambuddyId(input.project_id)),
  // The project, and the queue items and archives filed under it.
  file_output_under_project: (input, result) => {
    const project = bambuddyId(field(result, 'project_id')) ?? bambuddyId(input.project_id)
    const before = printed(input)
    return [
      ...(project ? [{ type: 'project' as const, id: project, action: 'modified' as const, before }] : []),
      ...ids(field(result, 'queue_item_ids')).map((id) => ({ type: 'print' as const, id, action: 'modified' as const, before })),
      ...ids(field(result, 'archive_ids')).map((id) => ({ type: 'print_archive' as const, id, action: 'modified' as const, before })),
    ]
  },
  // #4698: the archive becomes a print of the model; a new model is created with it. #6394: or
  // of a native library file, which gets the print.
  import_print: (input, result) => {
    const archive = bambuddyId(input.archive_id)
    const file = bambuddyId(field(result, 'library_file_id'))
    const touched: Touch[] = [
      ...(archive ? [{ type: 'print_archive' as const, id: archive, action: 'modified' as const }] : []),
      ...(file ? [{ type: libraryFileType(file), id: file, action: 'modified' as const }] : []),
    ]
    // A repeat (200, `made_now: false`) answers the stored `created_model`: only the import's own request made it.
    return field(result, 'created_model') === true && field(result, 'made_now') !== false
      ? [...touched, ...modelCreated(result)]
      : touched
  },
  // #4699: the inbox print's row is dismissed; the archive itself is unchanged in Bambuddy.
  dismiss_auto_import: (input) => {
    const archive = bambuddyId(input.archive_id)
    return archive ? [{ type: 'print_archive', id: archive, action: 'modified' }] : []
  },
  // #6041: a LAN-only printer's print record is no resource of a kind the list keeps (it has no
  // archive); a dismiss changes only that record.
  dismiss_lan_auto_import: () => [],
  // #6041: the model gets the print (it is in Activity under the model, not on its Prints tab).
  // #11567: or a file of ScadBuddy's own library does, or a new model is made with it.
  link_lan_auto_import: (input, result) => {
    if (input.new_model !== undefined) return field(result, 'state') === 'linked' ? modelCreated(result) : []
    const file = bambuddyId(input.library_file_id)
    if (file) return [{ type: libraryFileType(file), id: file, action: 'modified' }]
    const slug = str(input.slug)
    return slug ? [{ type: 'model', id: slug, action: 'modified', model: slug }] : []
  },
  // A print recording (#10489, #7331) is no resource kind here: its own page shows its video and timelapse.
  print_video_produce: () => [],
  print_timelapse_make: () => [],
  pull_print_timelapse: (input) => {
    const archive = bambuddyId(input.archive_id)
    return archive ? [{ type: 'print_archive', id: archive, action: 'modified' }] : []
  },
  // The user's tab: Generate saves an output (frontend ActionBar's `generate` answers it).
  // With a project remembered, it also files the 3MF there (`filed`, a ProjectFile).
  browser_generate: (_input, result) => {
    const out = field(result, 'output')
    const id = str(field(out, 'id'))
    if (!id) return []
    const filed = field(result, 'filed')
    return [
      { type: 'output', id, action: 'created', model: str(field(out, 'slug')) },
      ...(filed ? projectFile(filed, id, null) : []),
    ]
  },
  // #9480: a print run, as print_output's; `before` is the archive printed again.
  print_again: (input, result) => printRun(result, input.archive_id == null ? null : String(input.archive_id)),
}

/** A tool result's JSON (the first text block, out of its untrusted-data envelope); undefined when it is not JSON. */
export function resultJson(result: CallToolResult): unknown {
  const block = result.content.find((b) => b.type === 'text')
  if (!block || block.type !== 'text') return undefined
  try {
    return JSON.parse(unwrapUntrusted(block.text)) as unknown
  } catch {
    return undefined
  }
}

/**
 * Write tools that change no resource of the kinds recorded here: session
 * control (it changes ScadBuddy's own session state, which the session list
 * already shows), pairing a browser tab, confirm_action itself (the call
 * it ran is recorded as that tool), and the browser tools that change only the
 * open page. Not `unclassified`: there is nothing to
 * classify. A name that is not a registered tool fails test/touched.test.ts.
 */
export const TOUCHES_NOTHING: ReadonlySet<string> = new Set([
  'sessions_start',
  'sessions_send',
  'sessions_queue_remove',
  'sessions_queue_edit',
  'sessions_fork',
  'sessions_interrupt',
  'sessions_handoff',
  'sessions_accept_handoff',
  'sessions_cancel_handoff',
  'sessions_approve',
  'sessions_deny',
  'browser_pair',
  // #4975 phase 6: a one-time sign-in link; a delegated session is no recorded resource kind.
  'browser_sign_in_link',
  'confirm_action',
  // #2686: a library folder is no recorded resource kind.
  'create_library_folder',
  'update_library_folder',
  // #6395: nor is a library file's association (the file and the model are unchanged).
  'associate_library_file',
  'remove_association',
  // #9603: a print's library file link is one such association.
  'set_print_library_file',
  // #3818, #6262: a tray's spool link is no recorded resource kind either (it moves the
  // SB spool to the tray's place, a `moved` ledger event; nothing else changes).
  'link_tray_spool',
  'unlink_tray_spool',
  // #7150: a spool made from a tray is an SB spool, which is no recorded kind either.
  'create_tray_spool',
  // #8069: a label draft writes only a scan of its photo, which is no recorded kind either.
  'filament_label_draft',
  // #7153, #7276: an AMS slot's commands reach the printer over the LAN link; a slot's saved
  // preset is ScadBuddy's own row, and a unit's label names the unit's place: no recorded
  // resource kind.
  'printer_slot_configure',
  'printer_slot_reset',
  'printer_slot_refresh',
  'printer_slot_load',
  'printer_slot_unload',
  'printer_slot_preset_set',
  'printer_slot_preset_clear',
  'printer_ams_label_set',
  'printer_ams_label_clear',
  // #9452: auto-refill is a setting on the printer, sent over the LAN link: no recorded
  // resource kind.
  'printer_refill_set',
  // #7162: a printer's K-profiles live on the printer, and their notes are ScadBuddy's own
  // rows: no recorded resource kind. The reads (printer_kprofiles_get,
  // printer_kprofile_notes_get, printer_command_get) touch nothing by their tier.
  'printer_kprofile_set',
  'printer_kprofile_batch_set',
  'printer_kprofile_delete',
  'printer_kprofile_note_set',
  'printer_kprofile_note_delete',
  // #7330: a camera reconnect restarts ScadBuddy's pull; a camera is no recorded resource kind.
  'reconnect_printer_camera',
  // The filament inventory (#6261: catalogs, types, spools, tags, the ledger, locations)
  // is no recorded resource kind either; each spool's ledger is its own history.
  'filament_catalog_upsert',
  'filament_catalog_set_aliases',
  // #6907: a colour sync writes catalog rows only.
  'filament_colour_sync',
  'filament_type_upsert',
  // #6701: the proposed types a person confirmed, and their spools' `edited` events.
  'filament_type_proposals_confirm',
  'filament_type_set_presets',
  'filament_type_set_k_values',
  'filament_type_fill_from_profile',
  // #6625: a 3DFP preset fetch sets the type's presets and K values (and imports Bambuddy
  // local presets, no recorded kind either); its run is the type's, read with
  // filament_type_profile_fetch.
  'filament_type_fetch_profiles',
  // R-PR2: reading the fetch can end a stale run `failed` and cancel its workflow; the run
  // is still the type's, no recorded kind.
  'filament_type_profile_fetch',
  // #7025: a 3DFP create adds a filament on 3dfilamentprofiles.com and sets a type's
  // `tdfp_id`; neither is a recorded kind.
  'filament_tdfp_create',
  // #7204: a filament preset is no recorded resource kind.
  'filament_preset_copy',
  'filament_preset_update',
  'filament_preset_restore',
  'filament_preset_fork',
  'filament_preset_pull',
  'filament_preset_detach',
  'filament_preset_rebase',
  'filament_preset_mirror',
  // #10123: a delete marks the preset deleted; a preset is no recorded resource kind.
  'filament_preset_delete',
  // #9991: a process preset is no recorded resource kind either.
  'process_preset_from_system',
  'process_preset_copy',
  'process_preset_update',
  'process_preset_restore',
  'process_preset_fork',
  'process_preset_pull',
  'process_preset_detach',
  'process_preset_rebase',
  'process_preset_delete',
  'filament_spool_upsert',
  'filament_spool_set_presets',
  'filament_spool_set_k_values',
  'filament_spool_archive',
  'filament_spool_delete',
  'filament_spool_bind_tag',
  'filament_tag_unbind',
  'filament_spool_add_event',
  // #7149: a used-counter reset is a ledger event of each spool.
  'filament_spools_reset_consumed',
  // #7151: a bulk edit, archive or restore writes each spool and its `edited` or `archived`
  // event; a spool is no recorded kind.
  'filament_spools_bulk_update',
  'filament_spools_bulk_archive',
  'filament_location_upsert',
  'filament_spool_move',
  // #7143: linking a spool to a tray is no recorded resource kind.
  'filament_unknown_tray_resolve',
  'filament_bambuddy_import',
  // #7244: the presets import makes ScadBuddy presets and renames bindings, no recorded kind.
  'filament_bambuddy_presets_import',
  'filament_sync_ams_weights',
  'filament_sensor_save',
  'filament_sensor_archive',
  'filament_spool_import',
  // #7216: a saved label sheet is no recorded resource kind.
  'filament_label_sheet_upsert',
  'filament_label_sheet_delete',
  // #6264: the RFID override mode and its reconcile touch the filament inventory, and
  // neither is a recorded resource kind.
  'filament_rfid_override_mode',
  'filament_rfid_reconcile',
  // #6265: "Sync now" writes Bambuddy and the sync's links and status, no recorded kind.
  'filament_sync_run',
  // #6773: the links' reset deletes (or, #6845, keeps) the sync's links and asks for a pass, no recorded kind.
  'filament_sync_reset_links',
  // #7273: a tag and an NFC job are no recorded resource kind.
  'nfc_read',
  'nfc_probe',
  'nfc_write',
  // #8244: a device call is no recorded resource kind.
  'device_call',
  'device_call_confirm',
  // #9454, #11773: a fleet machine, session or shell is no recorded resource kind.
  'fleet_session_start',
  'fleet_session_send',
  'fleet_session_adopt',
  'fleet_session_restart',
  'fleet_session_copy',
  'fleet_continue',
  'fleet_machine_rescan',
  'fleet_session_refresh',
  'fleet_session_archive',
  'fleet_session_summary',
  // #11901: nor is a person's remote desktop.
  'fleet_desktop_look',
  'fleet_desktop_type',
  'fleet_desktop_press',
  'fleet_desktop_click',
  'fleet_shell_open',
  'fleet_command_run',
  'fleet_shell_stop',
  // #9006 K3: the purchasing tools for every item (suppliers, offers, price points, invoices,
  // the shopping list) are no recorded resource kind either; what a confirm or an amend makes
  // is in each lot's, unit's and spool's own record, and a line link's consumer rows in the
  // printer's or order's.
  'supplier_upsert',
  'offer_upsert',
  'price_add',
  'price_delete',
  'invoice_upsert',
  'invoice_delete',
  'invoice_confirm',
  'invoice_amend',
  'invoice_line_links_set',
  // #9290: a line's kind is the invoice's own row, no recorded resource kind; the lots, units
  // and spools a line made stock receives or adopts (#9291) are each in their own record.
  'invoice_line_kind_set',
  // #8774: an import claim writes the invoice's `import_run_id` only.
  'invoice_import_claim',
  // #8778: a receive of owed units makes lots, units and spools, each in its own record; a
  // receive scan is no recorded resource kind.
  'invoice_receive_owed',
  'receive_scan_start',
  'shopping_add',
  'shopping_update',
  'shopping_remove',
  // A re-pin's dry run (#1914): the pin and the history stay as they were. The candidate's
  // checkout is a cache on the volume, swept at boot when nothing pins it.
  'check_library_candidate',
  'check_library_candidate_from_pinned_url',
  // The session's own workspace (#2329): its files are the session's, listed by
  // workspace_list (and the panel's Files tab), not ScadBuddy resources it touched.
  'workspace_write',
  'workspace_edit',
  'workspace_delete',
  // The user's tab: these change only what the open page shows or holds unsaved (a
  // parameter, the editor, a Settings field, a dialog a human then confirms). What is
  // saved is saved by a tool that records it. browser_click and browser_fill are not
  // here: they can press anything, Save included, so they stay `unclassified`.
  'browser_navigate',
  'browser_open_model',
  'browser_set_param',
  'browser_set_params',
  'browser_reset_param',
  'browser_select_plate',
  'browser_open_print_dialog',
  'browser_replace_range',
  'browser_set_field',
  'browser_set_gooey_value',
  'browser_change_gooey_page',
  'browser_reset_gooey_page',
])

/**
 * Tools whose error result still names what they made, so a failed call is
 * recorded too: a render_model whose render failed, or whose save_output did,
 * created its job all the same, and its error result is the job's summary. A
 * print_output or print_again whose run failed after it tried to queue (`may_have_queued`)
 * answers the run, so the session shows a print may have gone out (#1017); any
 * other failed run answers plain text and records nothing.
 */
export const RECORDED_WHEN_FAILED: ReadonlySet<string> = new Set(['render_model', 'print_output', 'print_again'])

/**
 * What a call touched: its extractor's rows, one `unclassified` row for a
 * write with none, else nothing. A failed call (`ok` false) touched nothing
 * unless its tool is in RECORDED_WHEN_FAILED.
 */
export function touchesOf(
  tool: { name: string; risk: Risk },
  input: Record<string, unknown>,
  result: CallToolResult,
  ok = true,
): Touch[] {
  if (!ok && !RECORDED_WHEN_FAILED.has(tool.name)) return []
  if (TOUCHES_NOTHING.has(tool.name)) return []
  const extract = EXTRACTORS[tool.name]
  if (extract) return extract(input, resultJson(result))
  return tool.risk === 'read' ? [] : [{ type: 'unclassified', id: null, action: 'modified' }]
}

export type TouchedCall = {
  sessionId: string
  tool: { name: string; risk: Risk }
  input: Record<string, unknown>
  result: CallToolResult
  /** False for a call that ran and failed (outcome `error`); refused and denied calls are never reported. */
  ok?: boolean
}

/**
 * Where runToolWithOutcome reports a session's calls that ran (ToolServices.touched): the
 * successful ones, and the failed ones with `ok` false, which record nothing unless
 * their tool is in RECORDED_WHEN_FAILED. Never throws.
 */
export interface TouchedSink {
  record(call: TouchedCall): Promise<void>
}

export type TouchedRecord = {
  type: ResourceType
  id: string | null
  action: ResourceAction
  model: string | null
  before: string | null
  after: string | null
  tool: string
  at: string
}

type Row = {
  resource_type: ResourceType
  resource_id: string | null
  action: ResourceAction
  model_slug: string | null
  before_id: string | null
  after_id: string | null
  tool: string
  at: Date
}

/**
 * The most rows one call records; past it, the rest are dropped and one
 * `unclassified` row says so. A print of every plate is one queue item per
 * plate; a real call stays far below this.
 */
export const MAX_TOUCHES_PER_CALL = 100

/** The longest id stored; longer ones are cut (they come from a tool result). */
export const ID_MAX = 300

/** The first `max` UTF-16 units of `value`, cut between code points: never half a surrogate pair. */
export function cutBetweenCodePoints(value: string, max: number): string {
  if (value.length <= max) return value
  const kept = value.slice(0, max)
  const last = kept.charCodeAt(kept.length - 1)
  return last >= 0xd800 && last <= 0xdbff ? kept.slice(0, -1) : kept
}

/** At most ID_MAX UTF-16 units, cut between code points: never half a surrogate pair. */
function bounded(value: string | null | undefined): string | null {
  return value == null ? null : cutBetweenCodePoints(value, ID_MAX)
}

/** A call's rows as `ai_session_resources` stores them (`SessionResources`). */
export type ResourceRow = {
  tool: string
  resource_type: ResourceType
  resource_id: string | null
  action: ResourceAction
  model_slug: string | null
  before_id: string | null
  after_id: string | null
}

/**
 * Where `SessionResources` keeps the rows (#5299 step 9, part a): `CrudResourceRows`, the API's
 * routes (area `session-resources`, backend api/crud_agent_sessions.py).
 */
export interface ResourceRows {
  /** One call's rows, at most MAX_TOUCHES_PER_CALL; throws for a session that is gone. */
  insert(sessionId: string, rows: ResourceRow[]): Promise<void>
  /** Everything the session touched, oldest first. */
  list(sessionId: string): Promise<TouchedRecord[]>
}

type WireTouched = Omit<Row, 'at'> & { at: string }

/** `ResourceRows` over the API's CRUD routes (area `session-resources`). */
export class CrudResourceRows implements ResourceRows {
  readonly #base: string
  readonly #fetch: typeof fetch

  constructor(baseUrl: string, options: { fetch?: typeof fetch } = {}) {
    this.#base = baseUrl
    this.#fetch = options.fetch ?? globalThis.fetch
  }

  async insert(sessionId: string, rows: ResourceRow[]): Promise<void> {
    const path = sessionPath(sessionId)
    if (path === undefined) throw new Error(`session ${JSON.stringify(sessionId)} is not a session id`)
    const { recorded } = await crudRead<{ recorded: boolean }>(this.#fetch, this.#base, `the resources of session ${sessionId}`, `${path}/resources`, {
      method: 'POST',
      body: wellFormed({ rows }),
    })
    if (!recorded) throw new Error(`session ${sessionId} is gone`)
  }

  async list(sessionId: string): Promise<TouchedRecord[]> {
    // No session has an id that is no UUID.
    const path = sessionPath(sessionId)
    if (path === undefined) return []
    const { resources } = await crudRead<{ resources: WireTouched[] }>(this.#fetch, this.#base, `the resources of session ${sessionId}`, `${path}/resources`)
    return resources.map((r) => ({
      type: r.resource_type,
      id: r.resource_id,
      action: r.action,
      model: r.model_slug,
      before: r.before_id,
      after: r.after_id,
      tool: r.tool,
      at: r.at,
    }))
  }
}

export class SessionResources implements TouchedSink {
  private readonly rows: ResourceRows
  private readonly onError: ((err: unknown) => void) | undefined
  private readonly waitMs: number

  /** `waitMs`: how long `record` waits for its rows before it lets the call go on (db/bounded.ts). */
  constructor(rows: ResourceRows, onError?: (err: unknown) => void, options: { waitMs?: number } = {}) {
    this.rows = rows
    this.onError = onError
    this.waitMs = options.waitMs ?? RECORD_WAIT_MS
  }

  /** Writes the call's rows, waiting for them at most `waitMs` (#1076); never throws. */
  async record(call: TouchedCall): Promise<void> {
    await waitAtMost(this.insert(call), this.waitMs, "the session's resource rows", (err) => this.onError?.(err))
  }

  private async insert(call: TouchedCall): Promise<void> {
    try {
      const touches = touchesOf(call.tool, call.input, call.result, call.ok ?? true)
      if (touches.length === 0) return
      const kept =
        touches.length > MAX_TOUCHES_PER_CALL
          ? [...touches.slice(0, MAX_TOUCHES_PER_CALL - 1), { type: 'unclassified' as const, id: null, action: 'modified' as const }]
          : touches
      await this.rows.insert(
        call.sessionId,
        kept.map((t) => ({
          tool: call.tool.name,
          resource_type: t.type,
          resource_id: bounded(t.id),
          action: t.action,
          model_slug: bounded(t.model),
          before_id: bounded(t.before),
          after_id: bounded(t.after),
        })),
      )
    } catch (err) {
      this.onError?.(err)
    }
  }

  /** Everything the session touched, oldest first. */
  list(sessionId: string): Promise<TouchedRecord[]> {
    return this.rows.list(sessionId)
  }
}
