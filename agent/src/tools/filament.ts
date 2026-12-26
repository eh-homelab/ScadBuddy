import { createHash } from 'node:crypto'
import { z } from 'zod'
import { filamentPresetClient, type FilamentPresetUsedBy } from '../api/filamentPresets.js'
import type { components } from '../api/schema.js'
import { labelDraftClient } from '../api/labelDrafts.js'
import { tagReadClient } from '../api/tagReads.js'
import { TAG_SCANS_MAX } from '../sessions/tagScans.js'
import { unknownTrayClient } from '../api/unknownTrays.js'
import { ok } from './call.js'
import { command } from './command.js'
import { catalogRowRef, PROPERTY_RULES, propertyChanges, propertySet, savedProperties, setPropertiesAfter } from './entities.js'
import { linkingTools, type LinkKind } from './filamentLinks.js'
import {
  catalogNames,
  kindPropertyTexts,
  matchesSearch,
  orElse,
  parseSearch,
  type PropertyText,
  SEARCH_ROUTES,
  spoolSearchDoc,
  spoolTags,
  spoolTrays,
  typeSearchDoc,
  typeSkus,
} from './filamentSearch.js'
import { defineTool, idempotencyKey, json, ToolError, type Tool, type ToolContext } from './registry.js'
import { rawUploadInit, workspaceFile, workspacePathInput, workspaceShaInput } from './workspaceUploads.js'

// ScadBuddy's own filament inventory (#6261, epic #6260): the catalogs a spool type or a
// spool picks from, the spool types, and the spools with their tags and ledger. Write
// tier: nothing leaves ScadBuddy at the call, except a tag change's push, which the
// `filament_sync.tags` setting gates. The RFID tools that write Bambuddy itself (the override
// mode and the reconcile) are `outward`, gated as the virtual-printer tools are (printers.ts),
// because they change Bambuddy's settings or an AMS slot. A tag is written through the phone
// page's NFC jobs (nfc.ts, #7273). Routes: backend/scadbuddy/api/filament.py.

const SOURCE = "ScadBuddy's own filament inventory"

/** #8366: what a tag answer says of its chip, and the probe that tells it when it is unknown. */
const CHIP_FIELDS =
  'Each tag has `chip` (NTAG213, NTAG215, NTAG216, MF0UL11 or MF0UL21),`max_ndef_bytes` (the largest NDEF message it takes), ' +
  '`writable` and `chip_read_at`, as the ScadBuddy app last read them; all null when no app read told them (a ' +
  "Chrome Web NFC read, an older app, a Bambu tag). To learn them, call nfc_probe: the user's phone reads the tag."

/**
 * #7204: the preset routes are Go's. Until core serves the area `filament-presets`, the path goes on to
 * Python, which answers a 404 with no `code`; a real answer of Go's has one (`preset_not_found`).
 */
export async function presetOk<T>(pending: Promise<{ data?: T; error?: unknown; response: Response }>, what: string): Promise<T> {
  const result = await pending
  const status = result.response.status
  const problem = result.error as
    | {
        code?: unknown
        current_version?: unknown
        current_base_version?: unknown
        key?: unknown
        detail?: unknown
        used_by?: unknown
      }
    | undefined
  const code = problem?.code
  if (status === 404 && typeof code !== 'string') {
    throw new ToolError('the presets routes are not on yet on this server (core area filament-presets)')
  }
  if (!result.response.ok && typeof code === 'string') {
    // As entities.ts does: the code is the ToolError's `problem` and is in the summary. The detail is the backend's text, so it is untrusted.
    const extra =
      code === 'version_moved'
        ? ` The preset has a newer version than \`expected_version\`; nothing was written.${
            typeof problem?.current_version === 'number' ? ` Its current version is ${problem.current_version}.` : ''
          } Read it again, then repeat the edit.`
        : code === 'base_moved'
          ? ` The base has a newer version than \`base_version\`; nothing was written.${
              typeof problem?.current_base_version === 'number'
                ? ` The base's current version is ${problem.current_base_version}.`
                : ''
            } Read the fork again, then repeat the pull.`
          : KEYED_CODES.has(code) && typeof problem?.key === 'string'
            ? ` The key is ${JSON.stringify(problem.key)}.`
            : code === 'preset_in_use'
              ? ` Nothing was deleted. It is used by: ${usedByText(problem?.used_by)}.`
              : ''
    throw new ToolError(
      `${what} failed (HTTP ${status}, ${code}).${extra}`,
      status,
      typeof problem?.detail === 'string' ? problem.detail : undefined,
      code,
    )
  }
  return ok(Promise.resolve(result), what)
}

/** #10123: the DELETE of a preset by id at `expected_version`, with the call's key. */
export const deletePreset = (ctx: ToolContext, preset_id: number, expected_version: number, what: string) =>
  presetOk(
    filamentPresetClient(ctx.backend).DELETE('/api/v1/filament/presets/{preset_id}', {
      params: { path: { preset_id }, query: { expected_version }, header: { 'Idempotency-Key': idempotencyKey(ctx) } },
    }),
    what,
  )

/** #10123: what a `preset_in_use` problem's `used_by` names, as one line. The names are the backend's, so untrusted. */
function usedByText(used: unknown): string {
  const by = (used ?? {}) as Partial<FilamentPresetUsedBy>
  const parts = [
    ...(by.types ?? []).map((t) => `type ${t.code}`),
    ...(by.spools ?? []).map((s) => `spool #${s.number}`),
    ...(by.slots ?? []).map((s) => `slot ${s.ams_id}/${s.tray_id} of printer ${s.printer_id}`),
    ...(by.forks ?? []).map((f) => `fork ${f.ref}`),
    ...(by.choices ?? []).map((c) =>
      c.library_file_id != null
        ? `remembered print choices of library file ${c.library_file_id} (${c.field})`
        : `remembered print choices of template ${c.template ?? c.subject} (${c.field})`,
    ),
    ...(by.quotes ?? []).map((q) => `quote ${q.quote_id} of order item ${q.order_item_id} (order ${q.order_id}, ${q.field})`),
  ]
  return parts.length > 0 ? parts.join(', ') : 'something the answer does not name'
}

/** #10123: the delete's description, shared by the filament and process tools. */
export const DELETE_TEXT =
  '`expected_version` is the `version` you read; a newer one is refused 409 `version_moved` with `current_version`, ' +
  'and nothing is deleted. The delete is refused 409 `preset_in_use` while a spool type, a spool, an AMS slot, ' +
  'a fork, a remembered print choice (a template\'s or a library file\'s `process_name` is the preset\'s `ref`) or ' +
  'the setup of a slice quote that an open order item may still print names the preset; the problem\'s `used_by` ' +
  'lists them (`types`, `spools`, `slots`, `forks`, `choices`, `quotes`): change those first (remember another ' +
  'process with remember_model_print_choices, or quote the item again with order_item_quote). A deleted preset ' +
  'leaves every list and read, its versions and its history stay, and the presets ' +
  'repository gets a commit that removes its file (`commit`, null until git has taken it).'

/** #9991: the preset, read first: a filament preset tool must not write a process preset. */
async function filamentDetail(ctx: ToolContext, preset_id: number, twin: string) {
  const detail = await presetOk(
    filamentPresetClient(ctx.backend).GET('/api/v1/filament/presets/{preset_id}', { params: { path: { preset_id } } }),
    `read filament preset ${preset_id}`,
  )
  if (detail.kind === 'process') {
    throw new ToolError(`preset ${preset_id} is a process preset, not a filament preset: use ${twin} for it`)
  }
  return detail
}

/** #9990: the preset problems that carry the refused `key`. */
const KEYED_CODES = new Set(['key_refused', 'key_inherited', 'not_a_conflict'])

/** Python's whitespace for `str.strip()`, as core's `pythonSpace` spells it: Unicode White_Space, and U+001C to U+001F. */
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

/** A commit message's subject: the text before the first "\n", less one "\r" (`preset_history.py` `split_message`). */
const subjectOf = (message: string) => message.split('\n', 1)[0]!.replace(/\r$/, '')

/**
 * #9989: a preset write's commit message, as core's `withMessage` checks it
 * (`tools/go/core/internal/filamentpresets/writes.go`): 1 to 2000 characters, counted as code
 * points as Go counts runes, with no NUL; its first line (`subjectOf`) is the commit subject, not
 * blank as Python's `str.strip` sees it (`isPythonSpace`) and at most 200 characters.
 */
export const presetMessage = z
  .string()
  .refine((s) => [...s].length >= 1 && [...s].length <= 2000, 'a message is 1 to 2000 characters')
  .refine((s) => !s.includes('\0'), 'the message holds a NUL character')
  .refine((s) => ![...subjectOf(s)].every((c) => isPythonSpace(c.codePointAt(0)!)), 'the first line, its subject, is blank')
  .refine((s) => [...subjectOf(s)].length <= 200, 'the first line, its subject, is over 200 characters')
  .optional()
  .describe(
    'The commit message of the new version: its first line is the subject (at most 200 characters, not blank), ' +
      'the rest its body; 2000 characters in all, with no NUL',
  )

export const MESSAGE_RULE = '(1 to 2000 characters with no NUL; its first line, the subject, not blank and at most 200 characters)'

export const MESSAGE_TEXT =
  `\`message\` is the commit message of the version it makes ${MESSAGE_RULE}; without one the commit says what the write did.`

/** How much of a message's subject a write's summary shows. */
const SUMMARY_SUBJECT_MAX = 80

/** ` with message "<subject>"` for a write's summary, the subject cut to `SUMMARY_SUBJECT_MAX` characters; empty with no message. */
export const withMessage = (message: string | undefined) => {
  if (message === undefined) return ''
  const subject = [...subjectOf(message)]
  const shown = subject.length > SUMMARY_SUBJECT_MAX ? `${subject.slice(0, SUMMARY_SUBJECT_MAX).join('')}…` : subject.join('')
  return ` with message "${shown}"`
}

/** The Go resolve route's problem codes (`tools/go/core/internal/unknowntrays/resolve.go`), #8489. */
const RESOLVE_CODES = new Set([
  'tray_changed',
  'code_unknown',
  'spool_archived',
  'no_ams_kind',
  'spool_missing',
  'tag_clash',
  'invalid_input',
  'no_empty_weight',
  'reading_below_empty',
  'resolve_pending',
  'writes_not_configured',
])

/**
 * #8489: the resolve's answer, or a ToolError whose summary names the route's code, so the model can
 * tell `tray_changed` from `tag_clash`. Only a code of `RESOLVE_CODES` is named; the detail stays untrusted.
 */
async function resolveOk<T>(pending: Promise<{ data?: T; error?: unknown; response: Response }>, what: string): Promise<T> {
  const result = await pending
  const status = result.response.status
  const problem = result.error as { code?: unknown; detail?: unknown } | undefined
  const code = typeof problem?.code === 'string' && RESOLVE_CODES.has(problem.code) ? problem.code : undefined
  if (status === 404 && typeof problem?.code !== 'string') {
    throw new ToolError(`${what} failed (HTTP 404): this server does not serve the unknown-spool area yet (core area unknown-trays)`, status)
  }
  if (!result.response.ok && code !== undefined) {
    const extra = code === 'resolve_pending' ? ' It may still finish: read filament_unknown_trays before you send it again.' : ''
    throw new ToolError(`${what} failed (HTTP ${status}, ${code}).${extra}`, status, typeof problem?.detail === 'string' ? problem.detail : undefined, code)
  }
  return ok(Promise.resolve(result), what)
}

/** The scan routes' problem reasons (`tools/go/core/internal/scan`), #8069. */
const SCAN_REASONS = new Set([
  'image_not_found',
  'image_not_supported',
  'not_configured',
  'scan_busy',
  'store_unavailable',
  'store_object_mismatch',
])

/**
 * #8069: a scan route's answer, or a ToolError whose summary names the route's reason. A 404 with
 * no reason is Python's: this server's core does not serve the route yet.
 */
async function scanOk<T>(pending: Promise<{ data?: T; error?: unknown; response: Response }>, what: string): Promise<T> {
  const result = await pending
  const status = result.response.status
  const problem = result.error as { reason?: unknown; detail?: unknown } | undefined
  if (status === 404 && typeof problem?.reason !== 'string') {
    throw new ToolError(`${what} failed (HTTP 404): this server does not serve the label draft yet (core area scan)`, status)
  }
  const reason = typeof problem?.reason === 'string' && SCAN_REASONS.has(problem.reason) ? problem.reason : undefined
  if (!result.response.ok && reason !== undefined) {
    throw new ToolError(`${what} failed (HTTP ${status}, ${reason}).`, status, typeof problem?.detail === 'string' ? problem.detail : undefined, reason)
  }
  return ok(Promise.resolve(result), what)
}

/** The read history's problem codes (`tools/go/core/internal/tagreads/history.go`), #8271. */
const TAG_READ_CODES = new Set(['tag_not_found', 'tag_read_not_found', 'store_not_configured'])

/**
 * #8271: a read history route's answer, or a ToolError whose summary names the route's code. A 404
 * with no code is Python's: this server's core does not serve the read history yet.
 */
async function tagReadOk<T>(pending: Promise<{ data?: T; error?: unknown; response: Response }>, what: string): Promise<T> {
  const result = await pending
  const status = result.response.status
  const problem = result.error as { code?: unknown; detail?: unknown } | undefined
  if (status === 404 && typeof problem?.code !== 'string') {
    throw new ToolError(`${what} failed (HTTP 404): this server does not serve the read history yet (core area filament-tag-reads)`, status)
  }
  const code = typeof problem?.code === 'string' && TAG_READ_CODES.has(problem.code) ? problem.code : undefined
  if (!result.response.ok && code !== undefined) {
    throw new ToolError(`${what} failed (HTTP ${status}, ${code}).`, status, typeof problem?.detail === 'string' ? problem.detail : undefined, code)
  }
  return ok(Promise.resolve(result), what)
}

type SpoolCreate = components['schemas']['SpoolCreate-Input']
type SpoolDraft = components['schemas']['SpoolDraft']
type SpoolBulkCreate = components['schemas']['SpoolBulkCreate']
type SpoolBulkUpdate = components['schemas']['SpoolBulkUpdate']

type CsvRow = components['schemas']['CsvRow']

/** The spools CSV's own columns (`filament/csv_import.py` `COLUMNS`, the `CsvRow` schema's keys). */
const CSV_COLUMNS = [
  'number',
  'type',
  'material',
  'subtype',
  'brand',
  'category',
  'effect',
  'colour_name',
  'rgba',
  'extra_colours',
  'diameter_mm',
  'density_g_cm3',
  'nozzle_temp_min',
  'nozzle_temp_max',
  'bed_temp_min',
  'bed_temp_max',
  'label_weight_g',
  'insert_type',
  'low_stock_pct',
  'cost_per_kg',
  'weight_locked',
  'location',
  'note',
] as const satisfies readonly (keyof CsvRow)[]
// Every column of the schema is named above: a new `CsvRow` field fails the typecheck here.
const CSV_COLUMNS_COMPLETE: Exclude<keyof CsvRow, (typeof CSV_COLUMNS)[number]> extends never ? true : never = true
void CSV_COLUMNS_COMPLETE

const kind = z
  .enum([
    'materials',
    'subtypes',
    'brands',
    'categories',
    'effects',
    'insert-materials',
    'insert-types',
    'colours',
    'location-kinds',
  ])
  .describe('Which catalog')

/** #6706 — the catalogs whose rows have aliases (backend `filament/catalog.py` `NameTable`). */
const aliasedKind = z.enum(['materials', 'subtypes', 'brands', 'categories', 'effects']).describe('Which catalog')

const EVENT_KINDS = [
  'created',
  'loaded',
  'unloaded',
  'moved',
  'print_started',
  'print_ended',
  'weighed',
  'ams_reading',
  'dried',
  'edited',
  'tag_bound',
  'tag_unbound',
  'archived',
  'restored',
  'synced_from_bb',
  'consumed_reset',
  'non_print_waste',
] as const

/** A calendar day, as the metrics routes' `date` query takes it. */
const DATE = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((v) => {
    const d = new Date(`${v}T00:00:00Z`)
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v
  }, 'Not a real calendar date')
  .describe('A date, YYYY-MM-DD')

/** The events `filament_spool_history` returns: the route sends them newest first. */
const HISTORY_EVENTS = 50

/** #6894: the Filament page's text search (`filamentSearch.ts`). */
const searchQuery = z
  .string()
  .max(200)
  .optional()
  .describe(
    'Text search, as the Filament page searches: every word must match some field, in any case. `#87` is spool 87 ' +
      'only; `87` is spool 87 or any field holding 87; a hex matches with or without `#` (`#FF6A13`, `ff6a13`).',
  )

const csvRows = z
  .array(z.record(z.string(), z.string().nullable()))
  .min(1)
  .max(5000)
  .describe('One object per CSV row, column name to cell text')

/** #8228: the catalog names a type add takes instead of their ids. */
const NAME_FIELDS = ['brand_name', 'material_name', 'subtype_name'] as const

const tools: Tool[] = [
  defineTool({
    name: 'filament_catalog_list',
    label: 'List a filament catalog',
    description:
      "One of ScadBuddy's filament catalogs, in sort order: materials (print and drying defaults, handling " +
      'flags), subtypes, brands, categories, effects, insert-materials, insert-types, colours (a maker\'s named ' +
      'colours, `#RRGGBBAA`) or location-kinds. Archived rows only with `include_archived`. A material, ' +
      'subtype, brand, category or effect has `aliases`: its other names (filament_catalog_set_aliases). The ' +
      "colours catalog holds thousands of rows once synced (filament_colour_sync): pass `q` (every word must match a " +
      "row's name, maker, `material_name` or `#RRGGBBAA`, e.g. `bambu jade white`) rather than listing it whole. A " +
      'colour with `source` came from a sync; one with `source` and a null `synced_at` was edited by a person since (syncs leave it as it is).',
    input: z.object({
      kind,
      include_archived: z.boolean().default(false),
      q: z.string().max(200).optional().describe('Text search: every word must match some text of the row, in any case'),
    }),
    risk: 'read',
    source: SOURCE,
    routes: ['GET /api/v1/filament/catalog/{kind}'],
    handler: async ({ kind, include_archived, q }, { backend }) =>
      json(
        await ok(
          backend.GET('/api/v1/filament/catalog/{kind}', {
            params: { path: { kind }, query: { include_archived, q } },
          }),
          `list the ${kind} catalog`,
        ),
      ),
  }),

  defineTool({
    name: 'filament_catalog_upsert',
    label: 'Add or edit a filament catalog row',
    description:
      'Add a row to a filament catalog (no `row_id`), or edit one: only the `fields` given change, and `null` ' +
      'clears a nullable one. Every row has `name` and `sort_order`; the other fields depend on the kind ' +
      '(see filament_catalog_list). `archived: true` takes a row off the lists, `false` puts it back. In the ' +
      'materials, subtypes, brands, categories and effects catalogs a name is matched by its key (letters and ' +
      'digits, any case: `dual-color` is `Dual Color`) against every name and alias, archived rows included (a ' +
      "subtype's within its material); the 409 names the row that holds it. In the other catalogs an archived " +
      'row frees its name and a 409 means another unarchived row has it. ' +
      '`properties` (#7026) are saved with the row in the same request and the answer carries them; a refused ' +
      'value or a required key left empty (#7703) writes nothing. An edit with only `properties` leaves the row ' +
      'itself untouched and is not checked for completeness. A location kind that becomes dry storage ' +
      '(`dry_storage: true`) while a place of it with capacity 1 holds two spools is a 422 `box_has_many` and ' +
      'changes nothing. ' +
      `${PROPERTY_RULES} Only what the user says. Writes ScadBuddy only.`,
    input: z.object({
      kind,
      row_id: z.string().uuid().optional().describe("A row's `id` from filament_catalog_list; omit to add"),
      fields: z.record(z.string(), z.unknown()).default({}).describe('The row fields to set'),
      archived: z.boolean().optional(),
      properties: propertySet.optional().describe("The row's properties, saved with it; `null` removes a key"),
    }),
    risk: 'write',
    source: SOURCE,
    routes: [
      'POST /api/v1/filament/catalog/{kind}',
      'PATCH /api/v1/filament/catalog/{kind}/{row_id}',
      'GET /api/v1/filament/catalog/{kind}',
      'GET /api/v1/entities/{ref}/properties',
      'PATCH /api/v1/entities/{ref}/properties',
    ],
    summarize: ({ kind, row_id, fields, properties }) =>
      (row_id ? `Edit ${kind} row ${row_id}` : `Add to ${kind} ${String(fields['name'] ?? '')}`.trim()) + propertyChanges(properties),
    handler: async ({ kind, row_id, fields, archived, properties }, { backend }) => {
      const body = properties === undefined ? fields : { ...fields, properties }
      let row: { id: string }
      if (row_id === undefined) {
        if (archived !== undefined) throw new ToolError('archived needs a row_id')
        row = await ok(backend.POST('/api/v1/filament/catalog/{kind}', { params: { path: { kind } }, body }), `add to the ${kind} catalog`)
      } else if (properties !== undefined && archived === undefined && Object.keys(fields).length === 0) {
        // Properties only: the property patch, which leaves the row and its `updated_at` alone. The row is
        // read back from its catalog (no route reads one row), so the answer has the same shape as an edit's (#8215).
        const saved = await setPropertiesAfter(backend, catalogRowRef(kind, row_id), properties)
        // The properties are written by now: a failed read says so, so the model does not write them again.
        const rows = await ok(
          backend.GET('/api/v1/filament/catalog/{kind}', { params: { path: { kind }, query: { include_archived: true } } }),
          `read the ${kind} catalog (the properties of row ${row_id} were saved)`,
        )
        const found = rows.find((one) => one.id === row_id)
        if (found === undefined) throw new ToolError(`${kind} row ${row_id} is not in its catalog (its properties were saved)`, 404)
        return json({ ...found, properties: saved })
      } else {
        row = await ok(
          backend.PATCH('/api/v1/filament/catalog/{kind}/{row_id}', {
            params: { path: { kind, row_id } },
            body: archived === undefined ? body : { ...body, archived },
          }),
          `edit ${kind} row ${row_id}`,
        )
      }
      if (properties === undefined) return json(row)
      return json({ ...row, properties: await savedProperties(backend, catalogRowRef(kind, row.id), `${kind} row ${row.id}`) })
    },
  }),

  defineTool({
    name: 'filament_catalog_resolve',
    label: 'Find a filament catalog row by name',
    description:
      'The material, subtype, brand, category or effect that a name resolves to, as the Bambuddy and CSV ' +
      "imports resolve it: by key (letters and digits, any case) against every name and alias, archived rows " +
      "too. A subtype is `material_id`'s own, else one for every material. A 404 means no row has that name.",
    input: z.object({
      kind: aliasedKind,
      name: z.string().min(1),
      material_id: z.string().uuid().optional().describe("For a subtype: the material's `id`"),
    }),
    risk: 'read',
    source: SOURCE,
    routes: ['GET /api/v1/filament/catalog/{kind}/resolve'],
    handler: async ({ kind, name, material_id }, { backend }) =>
      json(
        await ok(
          backend.GET('/api/v1/filament/catalog/{kind}/resolve', {
            params: { path: { kind }, query: { name, material_id } },
          }),
          `find ${name} in the ${kind} catalog`,
        ),
      ),
  }),

  defineTool({
    name: 'filament_catalog_set_aliases',
    label: 'Set the aliases of a filament catalog row',
    description:
      "Replace a material's, subtype's, brand's, category's or effect's aliases (its other names, which the " +
      'imports and the price book resolve to it) with `aliases`, the whole list; `[]` removes them all. Each ' +
      "alias's key (letters and digits, any case) must be free in the catalog: a 409 names the row that holds " +
      'it, and nothing changes. Only what the user says. Writes ScadBuddy only.',
    input: z.object({
      kind: aliasedKind,
      row_id: z.string().uuid().describe("A row's `id` from filament_catalog_list"),
      aliases: z.array(z.string().trim().min(1).max(128)).max(64),
    }),
    risk: 'write',
    source: SOURCE,
    routes: ['PUT /api/v1/filament/catalog/{kind}/{row_id}/aliases'],
    summarize: ({ kind, row_id, aliases }) => `Set ${kind} row ${row_id} aliases: ${aliases.join(', ') || 'none'}`,
    handler: async ({ kind, row_id, aliases }, { backend }) =>
      json(
        await ok(
          backend.PUT('/api/v1/filament/catalog/{kind}/{row_id}/aliases', {
            params: { path: { kind, row_id } },
            body: { aliases },
          }),
          `set the aliases of ${kind} row ${row_id}`,
        ),
      ),
  }),

  defineTool({
    name: 'filament_colour_sync',
    label: 'Fill the colour catalog',
    description:
      "Fill ScadBuddy's colour catalog from a public source (#6907). `filamentcolors`: every swatch of " +
      'filamentcolors.xyz (maker, name, material, hex; a translucent swatch gets alpha `80`), skipped when the site has ' +
      "no new swatch since the last run unless `force`. `bambu`: Bambu Studio's colour codes as Bambu Lab's colours, " +
      'exact RGBA (`80` for a translucent one). A colour is added, or updated by its maker, name and material; a row ' +
      'a person made or edited, or another source wrote, is left as it is (`kept`), and nothing is deleted. Answers the run: `state` `done`, ' +
      '`unchanged` or `failed` (`error` says why, e.g. the site did not answer; what it wrote stays) with its counts. ' +
      'A filamentcolors run reads about 23 pages: an answer with `status: running` is still running; follow it with ' +
      'get_operation, or read its progress with filament_colour_sync_status. 409 while a run of that source runs. ' +
      'Only when the user asks. Reads the source only and writes ScadBuddy only.',
    input: z.object({
      source: z.enum(['filamentcolors', 'bambu']).describe('Which source to read'),
      force: z.boolean().default(false).describe('filamentcolors only: read every page even when the site has no new swatch'),
    }),
    risk: 'write',
    source: SOURCE,
    routes: ['POST /api/v1/filament/colour-syncs'],
    keyed: true,
    summarize: ({ source }) => `Fill the colour catalog from ${source === 'bambu' ? "Bambu's colour codes" : 'filamentcolors.xyz'}`,
    handler: async ({ source, force }, ctx) =>
      json(
        await command(ctx, `sync the colour catalog from ${source}`, (headers) =>
          ctx.backend.POST('/api/v1/filament/colour-syncs', { body: { source, force }, headers }),
        ),
      ),
  }),

  defineTool({
    name: 'filament_colour_sync_status',
    label: "Read the colour catalog's syncs",
    description:
      'The newest run of each colour sync (filament_colour_sync): `state` `running` (with `pages_read` of `pages_total` ' +
      'and the counts so far), `done`, `unchanged` or `failed` with `error`. A source never run is absent.',
    input: z.object({}),
    risk: 'read',
    source: SOURCE,
    routes: ['GET /api/v1/filament/colour-syncs'],
    handler: async (_, { backend }) =>
      json(await ok(backend.GET('/api/v1/filament/colour-syncs'), "read the colour catalog's syncs")),
  }),

  defineTool({
    name: 'filament_type_list',
    label: 'List spool types',
    description:
      'The spool types, by code. A type is a product: what a maker sells under one code (brand, material, ' +
      'subtype, colour `#RRGGBBAA`, label weight, print values a spool inherits, `cost_per_kg`, `filament_id` of ' +
      'the price book row of its identity, `null` until the price book has one). Archived types only with `include_archived`. `q` keeps the types whose code, brand, ' +
      'material, subtype, colour name, hex, supplier SKU or a property value (a GTIN, an MPN) match it. ' +
      'A `key:value` token (such as `gtin:06975337041234`) also matches a property of that key whose whole value equals it; ' +
      'two values of 8 to 14 digits are equal when they are equal padded to 14 digits.',
    input: z.object({ include_archived: z.boolean().default(false), q: searchQuery }),
    risk: 'read',
    source: SOURCE,
    routes: ['GET /api/v1/filament/types', 'GET /api/v1/filament/catalog/{kind}', ...SEARCH_ROUTES],
    handler: async ({ include_archived, q }, { backend }) => {
      const types = await ok(
        backend.GET('/api/v1/filament/types', { params: { query: { include_archived } } }),
        'list the spool types',
      )
      const tokens = parseSearch(q)
      if (!tokens.length) return json(types)
      const [names, skus, properties] = await Promise.all([
        catalogNames(backend),
        orElse(typeSkus(backend), new Map<string, string[]>()),
        orElse(kindPropertyTexts(backend, 'spool_type'), new Map<string, PropertyText[]>()),
      ])
      return json(
        types.filter((type) => matchesSearch(typeSearchDoc(type, names, skus.get(type.id), { properties: properties.get(type.id) }), tokens)),
      )
    },
  }),

  defineTool({
    name: 'filament_type_get',
    label: 'Read a spool type',
    description: "One spool type (archived too) with its slicer presets and pressure-advance (K) values.",
    input: z.object({ type_id: z.string().uuid().describe("A type's `id` from filament_type_list") }),
    risk: 'read',
    source: SOURCE,
    routes: ['GET /api/v1/filament/types/{type_id}'],
    handler: async ({ type_id }, { backend }) =>
      json(
        await ok(
          backend.GET('/api/v1/filament/types/{type_id}', { params: { path: { type_id } } }),
          `read spool type ${type_id}`,
        ),
      ),
  }),

  defineTool({
    name: 'filament_type_upsert',
    label: 'Add or edit a spool type',
    description:
      'Add a spool type (no `type_id`), or edit one: only the `fields` given change, and `null` clears a ' +
      'nullable one. A new type needs `code`, `material_id` (or `material_name`), `rgba` (`#RRGGBB` or `#RRGGBBAA`) and ' +
      '`label_weight_g`; ids come from filament_catalog_list. On an add only, `brand_name`, `material_name` and ' +
      '`subtype_name` (#8228) are the other way to give `brand_id`, `material_id` and `subtype_id` (one or the other, ' +
      'not both): the catalog row of that name or alias, else a new row added unchecked with the type (a subtype of ' +
      "the type's material), which a refused type does not add. An effect is never added. " +
      'A type writes no price book row: a save that sets its cost or identity names the row of its material, ' +
      'subtype, brand, colour and alpha in `filament_id` (`null` for none), and the price book import adds and ' +
      "prices a priced type's row, with its stops and effect. " +
      '`lead_time_days` and `safety_margin_days` (days, `null` clears) set the type\'s own reorder timing. ' +
      '`archived: true` takes a type off the lists and frees its code. `tdfp_id` (a positive integer below 2^31, `null` ' +
      "clears it) is the type's filament id on 3dfilamentprofiles.com, which filament_type_fetch_profiles " +
      "fetches its slicer presets by. `drying_temp_c` (whole °C) and `drying_hours` (a decimal) are the type's " +
      "drying values, the default of a drying of its spools (filament_spool_add_event). 409 when an unarchived type has the " +
      'code; 422 when a minimum temperature is above its maximum. ' +
      '`properties` (#7026) are saved with the type in the same request and the answer carries them; a refused ' +
      'value or a required key left empty (#7703) writes nothing. An edit with only `properties` leaves the type ' +
      'itself untouched and is not checked for completeness. ' +
      `${PROPERTY_RULES} Only what the user says. Writes ScadBuddy only.`,
    input: z.object({
      type_id: z.string().uuid().optional().describe("A type's `id`; omit to add"),
      fields: z
        .object({
          tdfp_id: z
            .number()
            .int()
            .min(1)
            .max(2147483647)
            .nullable()
            .optional()
            .describe("The type's filament id on 3dfilamentprofiles.com: a positive integer below 2^31, null clears it"),
          drying_temp_c: z
            .number()
            .int()
            .min(0)
            .max(1000)
            .nullable()
            .optional()
            .describe('The drying temperature in °C a drying of its spools defaults to; null clears it'),
          drying_hours: z
            .string()
            .nullable()
            .optional()
            .describe('The drying time in hours a drying of its spools defaults to, a decimal such as `8`; null clears it'),
          brand_name: z.string().min(1).max(128).optional().describe('Add only: the brand by name instead of `brand_id`; a missing one is added'),
          material_name: z.string().min(1).max(128).optional().describe('Add only: the material by name instead of `material_id`; a missing one is added'),
          subtype_name: z
            .string()
            .min(1)
            .max(128)
            .optional()
            .describe("Add only: the subtype by name instead of `subtype_id`, under the type's material; a missing one is added"),
        })
        .catchall(z.unknown())
        .default({})
        .describe('The type fields to set'),
      archived: z.boolean().optional(),
      properties: propertySet.optional().describe("The type's properties, saved with it; `null` removes a key"),
    }),
    risk: 'write',
    source: SOURCE,
    routes: [
      'POST /api/v1/filament/types',
      'PATCH /api/v1/filament/types/{type_id}',
      'PATCH /api/v1/entities/{ref}/properties',
      'GET /api/v1/entities/{ref}/properties',
      'GET /api/v1/filament/types/{type_id}',
    ],
    summarize: ({ type_id, fields, properties }) =>
      (type_id ? `Edit spool type ${type_id}` : `Add spool type ${String(fields['code'] ?? '')}`.trim()) + propertyChanges(properties),
    handler: async ({ type_id, fields, archived, properties }, { backend }) => {
      let row
      if (type_id === undefined) {
        if (archived !== undefined) throw new ToolError('archived needs a type_id')
        row = await ok(backend.POST('/api/v1/filament/types', { body: { ...fields, properties } as never }), 'add a spool type')
      } else if (NAME_FIELDS.some((name) => (fields as Record<string, unknown>)[name] !== undefined)) {
        throw new ToolError(`${NAME_FIELDS.join(', ')} are for an add only; edit a type with ids`)
      } else if (properties !== undefined && archived === undefined && Object.keys(fields).length === 0) {
        // Properties only: no row PATCH, which would move the type's `updated_at` and so its sync time.
        const set = await setPropertiesAfter(backend, `spool_type:${type_id}`, properties)
        row = await ok(backend.GET('/api/v1/filament/types/{type_id}', { params: { path: { type_id } } }), `the properties were set, but reading spool type ${type_id}`)
        return json({ ...row, properties: set })
      } else {
        row = await ok(
          backend.PATCH('/api/v1/filament/types/{type_id}', {
            params: { path: { type_id } },
            body: { ...fields, archived, properties },
          }),
          `edit spool type ${type_id}`,
        )
      }
      if (properties === undefined) return json(row)
      return json({ ...row, properties: await savedProperties(backend, `spool_type:${row.id}`, `spool type ${row.id}`) })
    },
  }),

  defineTool({
    name: 'filament_type_proposals',
    label: 'Propose spool types for spools that need one',
    description:
      'The spool types ScadBuddy proposes for the unarchived spools with no type (spec §8.1), grouped by brand, ' +
      'material, subtype, RGBA, label weight and the `material_number` of their last Bambuddy reading. Each group ' +
      'has a proposed `code`, its catalog names, `colour_name`, its `spool_ids`, `numbers` and `count`, and ' +
      '`type_id` when a type matches it now (confirming uses that type). `ungrouped` lists the spools that lack a ' +
      'material, an RGBA or a label weight, with what each lacks. Show the groups to the user before ' +
      'filament_type_proposals_confirm. Writes nothing.',
    input: z.object({}),
    risk: 'read',
    source: SOURCE,
    routes: ['GET /api/v1/filament/type-proposals'],
    handler: async (_input, { backend }) =>
      json(await ok(backend.GET('/api/v1/filament/type-proposals'), 'list the type proposals')),
  }),

  defineTool({
    name: 'filament_type_proposals_confirm',
    label: 'Make proposed spool types',
    description:
      "Make the spool types of the groups given (from filament_type_proposals: each group's key fields and " +
      "`spool_ids` as listed, and a `code`: the proposed one or the user's) and type their spools, in one " +
      'transaction. A type that matches a group now is used instead of a new one. Each spool that is still ' +
      "unarchived, untyped and of the group gets the type and loses each own value equal to the type's; any other " +
      'is listed in `skipped` with its reason. Per group, `made` says it made the type and `new` that this call ' +
      'made it: `new` without `made` means the group joined the type an earlier group just made, so its own ' +
      '`code` was not used; tell the user. 409 when a type already has one of the codes (nothing is written). ' +
      'Call it only after the user says yes to these groups and names. Writes ScadBuddy only.',
    input: z.object({
      groups: z
        .array(
          z.object({
            brand_id: z.string().uuid().nullable().optional(),
            material_id: z.string().uuid(),
            subtype_id: z.string().uuid().nullable().optional(),
            rgba: z.string().describe('`#RRGGBBAA`, as the proposal lists it'),
            label_weight_g: z.number().int().positive().max(100_000),
            material_number: z.string().max(128).nullable().optional(),
            code: z.string().min(1).max(128).describe("The new type's code: the proposed one, or the user's"),
            spool_ids: z.array(z.string().uuid()).min(1).max(5000),
          }),
        )
        .min(1)
        .max(500),
    }),
    risk: 'write',
    source: SOURCE,
    routes: ['POST /api/v1/filament/type-proposals/confirm'],
    summarize: ({ groups }) => {
      const spools = groups.reduce((sum, group) => sum + group.spool_ids.length, 0)
      return `Make ${groups.length} spool type${groups.length === 1 ? '' : 's'} for ${spools} spool${spools === 1 ? '' : 's'}`
    },
    handler: async ({ groups }, { backend }) =>
      json(
        await ok(
          backend.POST('/api/v1/filament/type-proposals/confirm', { body: { groups } }),
          'make the proposed spool types',
        ),
      ),
  }),

  defineTool({
    name: 'filament_type_set_presets',
    label: "Set a spool type's slicer presets",
    description:
      "Replace a spool type's slicer filament presets with `presets` (the whole list; an empty list clears " +
      'them): one per printer model and nozzle diameter. Only what the user says. Writes ScadBuddy only.',
    input: z.object({
      type_id: z.string().uuid(),
      presets: z.array(
        z.object({
          printer_model: z.string().describe('A printer model, e.g. `H2C`'),
          nozzle_diameter: z.string().describe('e.g. `0.4`'),
          slicer_filament: z.string().describe("The slicer's filament id, e.g. `GFA00`, or a ScadBuddy preset as `sb-<id>`"),
          slicer_filament_name: z.string().optional(),
        }),
      ),
    }),
    risk: 'write',
    source: SOURCE,
    routes: ['PUT /api/v1/filament/types/{type_id}/presets'],
    summarize: ({ type_id, presets }) => `Set ${presets.length} slicer preset(s) on spool type ${type_id}`,
    handler: async ({ type_id, presets }, { backend }) =>
      json(
        await ok(
          backend.PUT('/api/v1/filament/types/{type_id}/presets', {
            params: { path: { type_id } },
            body: presets,
          }),
          `set the presets of spool type ${type_id}`,
        ),
      ),
  }),

  defineTool({
    name: 'filament_type_fetch_profiles',
    label: "Fetch a spool type's 3DFP presets",
    description:
      "Start a fetch of a spool type's slicer presets from 3dfilamentprofiles.com by its `tdfp_id`: " +
      "ScadBuddy's profile-fetch worker exports one Bambu Studio preset per printer model ScadBuddy's printers " +
      'have and per nozzle in the `profile_fetch_nozzles` setting; ScadBuddy keeps each as its own preset (a ' +
      "changed one as a new version of the same preset) and makes them the type's presets for those keys as " +
      '`sb-<id>` (its other presets stay), copies them to Bambuddy\'s local presets while the setting ' +
      "`filament_preset_mirror` is on, and reads K values " +
      'where a printer has an exact match, never over a K value a person, the fill or a printer calibration set. Answers at once with the run (`run.id`, `run.status` `running`) and ' +
      '`joined`: true when a fetch of the type was already running, which it joins instead of starting another. ' +
      'Follow it with filament_type_profile_fetch. 422 `no_tdfp_id` when the type has no `tdfp_id` ' +
      '(set it with filament_type_upsert), 422 `no_printer_models` when no printer has a model, 503 when the ' +
      'fetch could not be started. Writes ScadBuddy, and Bambuddy\'s local presets through the copy. Approved first.',
    input: z.object({ type_id: z.string().uuid().describe("A type's `id` from filament_type_list") }),
    risk: 'outward',
    source: SOURCE,
    routes: ['POST /api/v1/filament/types/{type_id}/profile-fetch'],
    summarize: ({ type_id }) => `Fetch the 3DFP presets of spool type ${type_id}`,
    handler: async ({ type_id }, { backend }) =>
      json(
        await ok(
          backend.POST('/api/v1/filament/types/{type_id}/profile-fetch', { params: { path: { type_id } } }),
          `start the 3DFP preset fetch of spool type ${type_id}`,
        ),
      ),
  }),

  defineTool({
    name: 'filament_type_profile_fetch',
    label: "Read a spool type's 3DFP preset fetch",
    description:
      "A spool type's last preset fetch from 3dfilamentprofiles.com (`run`, null when it never had one): its " +
      '`status` (`running`, `imported`, `partial`, `failed`), the keys it could not set (`missing`, each with ' +
      'its reason), its notes, K values set and `error`. `gaps` lists each printer model and nozzle a fetch ' +
      'would export now that the type has no preset for, with the reason its last fetch gave. A run no ' +
      'profile-fetch worker serves is ended `failed` on this read, and its workflow cancelled, so this read ' +
      'can write. Writes ScadBuddy only.',
    input: z.object({ type_id: z.string().uuid().describe("A type's `id` from filament_type_list") }),
    risk: 'write',
    source: SOURCE,
    routes: ['GET /api/v1/filament/types/{type_id}/profile-fetch'],
    handler: async ({ type_id }, { backend }) =>
      json(
        await ok(
          backend.GET('/api/v1/filament/types/{type_id}/profile-fetch', { params: { path: { type_id } } }),
          `read the 3DFP preset fetch of spool type ${type_id}`,
        ),
      ),
  }),

  // #7025: 3DFP search and create run on the profile-fetch worker, the one process with the
  // site's browser and login (backend `filament/tdfp.py`).
  defineTool({
    name: 'filament_tdfp_search',
    label: 'Search 3dfilamentprofiles.com',
    description:
      "Find a filament's 3dfilamentprofiles.com (3DFP) id, for a spool type's `tdfp_id`. ScadBuddy's profile-fetch " +
      "worker searches the site's filament list and answers its first page: each candidate's `tdfp_id`, `brand`, " +
      '`material`, `material_type`, colour `name`, `hexes` and `nominal_weight_g` (from a "(250g)" suffix on the ' +
      "name; null when it has none). The site filters only by text, sent as the brand, the material type and the " +
      'colour (`query`); the `material` ranks the candidates (its matches first, then the type\'s) and filters ' +
      'nothing, so check each candidate\'s brand, material and type before you take its id. The site misses some ' +
      'brands: no candidate is not proof that 3DFP lacks the filament. Use it in place of a web search for 3DFP ' +
      'ids. 503 `no_worker` or `not_started` when the worker is not running or is busy with other searches (try ' +
      'again later), 502 when the site failed. Reads only.',
    input: z.object({
      brand: z.string().min(1).max(200).describe('The brand as 3DFP files it, e.g. `SUNLU`'),
      material: z.string().min(1).max(200).optional().describe('e.g. `PLA+/Pro`'),
      material_type: z.string().min(1).max(200).optional().describe('e.g. `Silk`, `Basic`, `Matte`'),
      colour: z.string().min(1).max(200).optional().describe('The colour name, e.g. `Bronze`'),
    }),
    risk: 'read',
    source: SOURCE,
    routes: ['POST /api/v1/filament/tdfp/search'],
    handler: async (body, { backend }) =>
      json(await ok(backend.POST('/api/v1/filament/tdfp/search', { body }), 'search 3dfilamentprofiles.com')),
  }),

  defineTool({
    name: 'filament_tdfp_create',
    label: 'Add a filament to 3dfilamentprofiles.com',
    description:
      'Add a filament that 3dfilamentprofiles.com (3DFP) lacks, through its add form, on the profile-fetch ' +
      'worker. Search with filament_tdfp_search first: create only when no candidate is the filament. The form ' +
      'gets `brand`, `material` and `material_type` (each must be an entry the form offers, else 422 ' +
      '`option_missing`; a combination with no site defaults is refused, 422 `no_defaults`), the colour name, ' +
      '`hexes` (1 to 4), `nominal_weight_g`, and the identifiers `mpn`, `gtin`, `asin`, `manufacturer_url`, ' +
      '`empty_spool_weight_g` and `td` where the form has a field for them (`sent`, `not_sent`; ScadBuddy stores ' +
      'none of them). Before it saves, it reads the form\'s duplicate list: one there of the same brand, material ' +
      'and type with a close name or colour stops it with `create.status` `duplicate`, the list and why ' +
      '(`likely`), and nothing is saved; show them to the user, and only when the user says those are other ' +
      'filaments, call again with their ids in `not_duplicates`. Else it answers `created` with the new ' +
      "`tdfp_id`, which becomes `type_id`'s `tdfp_id` when you send one (409 `type_has_tdfp_id` when that type " +
      'already has one). Tried once: 502 `not_created` means it may exist, so search again before another create. ' +
      'Writes 3dfilamentprofiles.com, a shared public database, and the type. Approved first.',
    input: z.object({
      brand: z.string().min(1).max(200),
      material: z.string().min(1).max(200),
      material_type: z.string().min(1).max(200),
      colour: z.string().min(1).max(200).describe('The colour name, e.g. `Bronze`'),
      hexes: z
        .array(z.string().regex(/^#[0-9A-Fa-f]{6}$/))
        .min(1)
        .max(4)
        .describe('One `#RRGGBB` per colour of the filament, the first the main one'),
      nominal_weight_g: z.number().int().positive().max(100000).optional().describe('The net filament weight'),
      mpn: z.string().min(1).max(200).optional().describe("The maker's part number (SKU)"),
      gtin: z.string().regex(/^[0-9]{8,14}$/).optional().describe('The UPC or EAN barcode'),
      asin: z.string().regex(/^[A-Z0-9]{10}$/).optional(),
      manufacturer_url: z.string().url().max(1000).optional().describe("The maker's product page"),
      empty_spool_weight_g: z.number().int().positive().max(10000).optional(),
      td: z.number().positive().max(100).optional().describe('HueForge transmission distance'),
      not_duplicates: z
        .array(z.number().int().positive())
        .max(25)
        .optional()
        .describe('3DFP ids from a `duplicate` answer that the user said are other filaments'),
      type_id: z.string().uuid().optional().describe('The spool type whose `tdfp_id` the new id becomes'),
    }),
    risk: 'outward',
    source: SOURCE,
    routes: ['POST /api/v1/filament/tdfp/filaments'],
    summarize: ({ brand, material, material_type, colour }) =>
      `Add ${brand} ${material} ${material_type} ${colour} to 3dfilamentprofiles.com`,
    handler: async (body, ctx) =>
      json(
        await ok(
          ctx.backend.POST('/api/v1/filament/tdfp/filaments', {
            body,
            // One key per call: a re-send after a lost answer gets the first create's outcome.
            headers: { 'Idempotency-Key': idempotencyKey(ctx) },
          }),
          'add the filament to 3dfilamentprofiles.com',
        ),
      ),
  }),

  defineTool({
    name: 'filament_type_set_k_values',
    label: "Set a spool type's pressure-advance values",
    description:
      "Replace a spool type's pressure-advance (K) values with `k_values` (the whole list; an empty list clears " +
      'them): one per printer, extruder and nozzle diameter. Only what the user says. Writes ScadBuddy only.',
    input: z.object({
      type_id: z.string().uuid(),
      k_values: z.array(
        z.object({
          printer_id: z.string().uuid(),
          extruder: z.number().int().min(0),
          nozzle_diameter: z.string().describe('e.g. `0.4`'),
          k_value: z.string().describe('A decimal, e.g. `0.02`'),
          nozzle_type: z.string().optional(),
          name: z.string().optional(),
          cali_idx: z.number().int().optional(),
          setting_id: z.string().optional(),
        }),
      ),
    }),
    risk: 'write',
    source: SOURCE,
    routes: ['PUT /api/v1/filament/types/{type_id}/k-values'],
    summarize: ({ type_id, k_values }) => `Set ${k_values.length} K value(s) on spool type ${type_id}`,
    handler: async ({ type_id, k_values }, { backend }) =>
      json(
        await ok(
          backend.PUT('/api/v1/filament/types/{type_id}/k-values', {
            params: { path: { type_id } },
            body: k_values,
          }),
          `set the K values of spool type ${type_id}`,
        ),
      ),
  }),

  defineTool({
    name: 'filament_type_fill_from_profile',
    label: 'Fill spool types from their slicer profiles',
    description:
      "Fill a spool type's empty print values from its slicer filament profile (#6714): with `type_id` one type, " +
      'without it every unarchived type. The profile is the type preset for the H2C 0.4 mm nozzle, else any 0.4 mm ' +
      'one, else the first: `sb-<id>` is a ScadBuddy preset, any other a Bambu Studio preset; a numeric Bambuddy ' +
      'local preset id is not read (import it first with filament_bambuddy_presets_import). It fills only ' +
      'empty fields (nozzle and bed temperature ranges from the H2C plates, density, drying temperature and hours ' +
      "from the AMS HT's idle drying values, above an AMS 2 Pro's 65 °C for some; a drying value the type's subtype or " +
      "material already sets is left empty, and only a refresh offers it; the diameter is never empty), never the cost (`cost_hint` is only a " +
      'hint). A type with no K values takes those of its linked Bambuddy spools; then each printer linked over the LAN of a ' +
      "preset's model gives its K calibrations for the preset's nozzle (read over ScadBuddy's LAN link), and one whose `filament_id` is the preset's " +
      '`slicer_filament` fills that printer, extruder and nozzle when the type has no K value there, or replaces an ' +
      'earlier printer calibration there that differs (a K value a person, the fill or the 3DFP fetch set, its `source`, ' +
      'is never overwritten; `k_reason` says what was not imported). Each result names the fields `filled`, the ' +
      '`source` preset, and a `reason` when the profile could not be read. `refresh: true` answers the profile values that differ from the type (`filled`, with `previous`) ' +
      'and writes nothing. With `type_id`, `apply` writes the fields a refresh showed over the type (only after the ' +
      'user confirms them), and `k_values: true` the K values it showed, sent back as `shown_k_values`. 409 when the ' +
      'profile no longer gives an applied value, or Bambuddy now gives other K values. Reads Bambuddy (GET only), writes ScadBuddy only.',
    input: z.object({
      type_id: z.string().uuid().optional().describe("A type's `id`; omit for every type"),
      refresh: z.boolean().default(false).describe('Answer the differences and write nothing'),
      apply: z
        .partialRecord(
          z.enum(['nozzle_temp_min', 'nozzle_temp_max', 'bed_temp_min', 'bed_temp_max', 'density_g_cm3', 'diameter_mm', 'drying_temp_c', 'drying_hours']),
          z.union([z.number(), z.string()]),
        )
        .optional()
        .describe('The confirmed fields and values a refresh showed, to write over the type'),
      k_values: z.boolean().optional().describe('With `apply`: also write the K values the refresh showed'),
      shown_k_values: z
        .array(
          z.object({
            printer_id: z.string().uuid(),
            extruder: z.number().int().min(0),
            nozzle_diameter: z.string(),
            k_value: z.string().describe('A decimal, e.g. `0.02`'),
            nozzle_type: z.string().nullable().optional(),
            name: z.string().nullable().optional(),
            cali_idx: z.number().int().nullable().optional(),
            setting_id: z.string().nullable().optional(),
          }),
        )
        .optional()
        .describe("With `k_values: true`: the refresh's `k_values` (`type_id` and `source` are dropped: the server sets the source); `[]` when it showed none"),
    }).refine((o) => o.k_values !== true || o.shown_k_values !== undefined, {
      message: "k_values needs shown_k_values: the refresh's K values ([] for none)",
    }),
    risk: 'write',
    source: SOURCE,
    routes: ['POST /api/v1/filament/types/fill-from-profile', 'POST /api/v1/filament/types/{type_id}/fill-from-profile'],
    summarize: ({ type_id, refresh, apply }) =>
      `${refresh ? 'Compare' : apply ? 'Apply profile values to' : 'Fill'} ${type_id ? `spool type ${type_id}` : 'every spool type'} from the slicer profile`,
    handler: async ({ type_id, refresh, apply, k_values, shown_k_values }, { backend }) => {
      if (type_id === undefined) {
        if (apply !== undefined || k_values !== undefined || shown_k_values !== undefined) throw new ToolError('apply and k_values need a type_id')
        return json(
          await ok(backend.POST('/api/v1/filament/types/fill-from-profile', { body: { refresh } }), 'fill the spool types from their profiles'),
        )
      }
      return json(
        await ok(
          backend.POST('/api/v1/filament/types/{type_id}/fill-from-profile', {
            params: { path: { type_id } },
            body: {
              refresh,
              ...(apply !== undefined ? { apply } : {}),
              ...(k_values !== undefined ? { k_values } : {}),
              ...(shown_k_values !== undefined ? { shown_k_values } : {}),
            },
          }),
          `fill spool type ${type_id} from its profile`,
        ),
      )
    },
  }),

  defineTool({
    name: 'filament_awaited_trays',
    label: 'List tray colours prints wait for',
    description:
      'The tray colours a native print run waits for (#8841), the oldest wait first: its plan forces the colour ' +
      'match, and the tray chosen for a slot no longer holds the material and colour planned, so no SB spool is ' +
      'named (the SB spools a run waits for are listed by filament_spool_list `awaited: true`). Each names the run ' +
      '(`run_id`), its printer (`printer_id`, `printer_name`), the slot, the material and colour (`label`, such as ' +
      '"PLA red"), the nozzle side whose AMS must hold it (`side`, `L` or `R`) and `since`. Loading that filament ' +
      'into a tray of the printer starts the run. A wait whose trays could not be read is not listed.',
    input: z.object({}),
    risk: 'read',
    source: SOURCE,
    routes: ['GET /api/v1/filament/awaited-trays'],
    handler: async (_input, { backend }) =>
      json(await ok(backend.GET('/api/v1/filament/awaited-trays'), 'list the tray colours prints wait for')),
  }),

  defineTool({
    name: 'filament_spool_list',
    label: 'List filament spools',
    description:
      "ScadBuddy's spools (one physical reel each) by number, each with its `effective` values (its own " +
      "override, else its type's), the fields it `overridden`, the `names` behind its ids, `low_stock`, and " +
      '`grams_left` from its ledger. ' +
      '`needs_type: true` lists only spools with no type yet, `false` only typed ones. Archived spools only ' +
      'with `include_archived`. `awaiting_home: true` lists only the spools that came out of a tray and are asked ' +
      'which spool goes into their home dry box (`home_location_id`, asked at `home_asked_at`); ask the user to ' +
      'identify the spool, then answer with filament_spool_move `answers`. `awaited: true` lists only the spools a ' +
      'native print run waits for (#8683), each with `awaited_since` and the runs that wait (`awaited_by`); loading one into a tray of that printer starts ' +
      'the run (filament_awaited_trays lists the tray colours a run waits for). `q` keeps the spools whose number, brand, material, subtype, colour name, hex, ' +
      "place, tray, type code, type's supplier SKU, one of the spool's or its type's property values (a lot, a GTIN) or open tag's UID or " +
      'tray UUID (from 4 hex digits; `:` and `-` are left out, so `04:A1:B2` finds tag `04A1B2…`) match it. ' +
      'A `key:value` token (such as `gtin:06975337041234`) also matches a property of that key whose whole value equals it; ' +
      'two values of 8 to 14 digits are equal when they are equal padded to 14 digits.',
    input: z.object({
      include_archived: z.boolean().default(false),
      needs_type: z.boolean().optional(),
      awaiting_home: z.boolean().optional(),
      awaited: z.boolean().optional(),
      q: searchQuery,
    }),
    risk: 'read',
    source: SOURCE,
    routes: [
      'GET /api/v1/filament/spools',
      'GET /api/v1/filament/types',
      'GET /api/v1/filament/inventory',
      'GET /api/v1/filament/tags',
      ...SEARCH_ROUTES,
    ],
    handler: async ({ include_archived, needs_type, awaiting_home, awaited, q }, { backend }) => {
      const spools = await ok(
        backend.GET('/api/v1/filament/spools', { params: { query: { include_archived, needs_type, awaiting_home, awaited } } }),
        'list the spools',
      )
      const tokens = parseSearch(q)
      if (!tokens.length) return json(spools)
      // The type codes, SKUs, trays, tags and properties only add to the search: one that cannot be read leaves its field out.
      const [types, skus, trays, tags, properties, typeProperties] = await Promise.all([
        orElse(
          ok(backend.GET('/api/v1/filament/types', { params: { query: { include_archived: true } } }), 'list the spool types'),
          [],
        ),
        orElse(typeSkus(backend), new Map<string, string[]>()),
        orElse(spoolTrays(backend), new Map<string, string>()),
        orElse(spoolTags(backend), new Map<string, string[]>()),
        orElse(kindPropertyTexts(backend, 'spool'), new Map<string, PropertyText[]>()),
        orElse(kindPropertyTexts(backend, 'spool_type'), new Map<string, PropertyText[]>()),
      ])
      const codes = new Map(types.map((type) => [type.id, type.code]))
      return json(
        spools.filter((spool) =>
          matchesSearch(
            spoolSearchDoc(spool, {
              typeCode: spool.type_id ? codes.get(spool.type_id) : null,
              skus: spool.type_id ? skus.get(spool.type_id) : undefined,
              tray: trays.get(spool.id),
              tags: tags.get(spool.id),
              properties: properties.get(spool.id),
              typeProperties: spool.type_id ? typeProperties.get(spool.type_id) : undefined,
            }),
            tokens,
          ),
        ),
      )
    },
  }),

  defineTool({
    name: 'filament_spool_get',
    label: 'Read a spool',
    description:
      'One spool (archived too) with its effective values, `names` (brand, material, subtype, category, effect, ' +
      'insert type and place as text), `low_stock`, and: the `tag` bound now, the `last_tag` it had before with ' +
      '`held_by` (the number of the spool that holds that tag now), its effective `presets` and `k_values`, the ' +
      '`basis` of `grams_left` (the anchor reading and the deltas taken off it), and `in_use` (it has printed, so ' +
      'it can be archived but not deleted), the `invoice` it was bought on (number, date, supplier, line and ' +
      '`unit_cost`; `null` if none), `type_suppliers` (the unarchived products of its type from unarchived suppliers, each with its ' +
      "newest price, price per kg and that price's `currency`; `prices_unknown` is true when the cost service did not " +
      'answer and those prices are `null`), and `drying_defaults`: the `temp_c` and `hours` a drying records when it leaves them out ' +
      "(filament_spool_add_event), each from the spool's own `drying_temp_c`/`drying_hours`, else its type's, else its " +
      "subtype's, else its material's, else the Settings default (`filament_drying_temp_c`, `filament_drying_hours`), " +
      'with `temp_from` and `hours_from` naming the level (`spool`, `type`, `subtype`, `material`, `setting`; `null` when ' +
      'none sets it).',
    input: z.object({ spool_id: z.string().uuid().describe("A spool's `id` from filament_spool_list") }),
    risk: 'read',
    source: SOURCE,
    routes: ['GET /api/v1/filament/spools/{spool_id}'],
    handler: async ({ spool_id }, { backend }) =>
      json(
        await ok(
          backend.GET('/api/v1/filament/spools/{spool_id}', { params: { path: { spool_id } } }),
          `read spool ${spool_id}`,
        ),
      ),
  }),

  defineTool({
    name: 'filament_spool_upsert',
    label: 'Add or edit a spool',
    description:
      'Add a spool (no `spool_id`), or edit one: only the `fields` given change, and `null` on an override ' +
      "clears it so the spool takes its type's value again. `drying_temp_c` (whole °C) and `drying_hours` (a decimal " +
      "string) override its type's drying values, which a drying that leaves them out records. A new spool needs a `type_id` (filament_type_list) " +
      'or, while it needs a type, a `material_id`; `grams_left` is its first reading. Each edit is one `edited` ' +
      'ledger event. To record a weighing use filament_spool_add_event; to archive use filament_spool_archive. ' +
      'When adding, `quantity` (1 to 100) makes that many identical spools in one request, each with its own number, ' +
      "and `copy_of` (a spool's `id`) starts from that spool: its type, own overrides, note, own presets and K " +
      'values and its place unless that is a tray or a dry box, never its number, tag, tray, weight, weight lock or `added_full`; `fields` ' +
      'then change the copy. `continued_from` (#7684, with `copy_of` the same archived, respooled spool and `grams_left` its final filament) links the two: the new ' +
      "spool's `created` event keeps `continued_from` and the source's `archived` event `continued_as`; 422 `continued_from_not_archived` otherwise, " +
      '`continued_from_taken` for a source a spool already continues (#7909). ' +
      'Either answers the list of spools made, and a resend of the same call makes none twice; ' +
      'a resend of a copy reads the source again, and when the source changed in between it makes a new set from it. ' +
      'A place that is a dry box (capacity 1) holding another spool is a 409 `box_full` naming it (`occupant_id`), and so is ' +
      'a restore (`archived: false`) into a box another spool holds; nothing is written. ' +
      '422 when an effective minimum temperature is above its maximum or the spool would have neither type nor ' +
      'material. `properties` (#7026) are saved with the spool, or with each spool made, in the same request and the ' +
      'answer carries them; a refused value or a required key left empty (#7703) writes nothing. A copy does not ' +
      "take its source's properties. An edit with only `properties` leaves the spool itself untouched and is not " +
      'checked for ' +
      `completeness. ${PROPERTY_RULES} Only what the user says. Writes ScadBuddy only.`,
    input: z.object({
      spool_id: z.string().uuid().optional().describe("A spool's `id`; omit to add"),
      fields: z.record(z.string(), z.unknown()).default({}).describe('The spool fields to set'),
      quantity: z.number().int().min(1).max(100).optional().describe('When adding: how many identical spools to make'),
      copy_of: z.string().uuid().optional().describe("When adding: the `id` of a spool to copy"),
      continued_from: z.string().uuid().optional().describe('When adding one spool: the `id` of the archived (respooled) spool whose filament it continues'),
      properties: propertySet.optional().describe("The spool's properties, saved with it; `null` removes a key"),
    }),
    risk: 'write',
    source: SOURCE,
    routes: [
      'POST /api/v1/filament/spools',
      'PATCH /api/v1/filament/spools/{spool_id}',
      'POST /api/v1/filament/spools/bulk',
      'GET /api/v1/filament/spools/{spool_id}/copy',
      'PATCH /api/v1/entities/{ref}/properties',
      'GET /api/v1/entities/{ref}/properties',
      'GET /api/v1/filament/spools/{spool_id}',
    ],
    summarize: ({ spool_id, quantity, copy_of, properties }) =>
      (spool_id
        ? `Edit spool ${spool_id}`
        : `Add ${quantity && quantity > 1 ? `${quantity} spools` : 'a spool'}${copy_of ? ` copied from ${copy_of}` : ''}`) +
      propertyChanges(properties),
    handler: async ({ spool_id, fields, quantity, copy_of, continued_from, properties }, ctx) => {
      const { backend } = ctx
      if (spool_id !== undefined && (quantity !== undefined || copy_of !== undefined || continued_from !== undefined)) {
        throw new ToolError('`quantity`, `copy_of` and `continued_from` are for adding a spool; leave out `spool_id`')
      }
      if (spool_id !== undefined && properties !== undefined && Object.keys(fields).length === 0) {
        // Properties only: no row PATCH, as for a type (an empty one could still move the row's sync time).
        const set = await setPropertiesAfter(backend, `spool:${spool_id}`, properties)
        const row = await ok(backend.GET('/api/v1/filament/spools/{spool_id}', { params: { path: { spool_id } } }), `the properties were set, but reading spool ${spool_id}`)
        return json({ ...row, properties: set })
      }
      const sent = properties === undefined ? fields : { ...fields, properties }
      const withProperties = async (row: { id: string }, lead = `spool ${row.id}`) =>
        properties === undefined ? row : { ...row, properties: await savedProperties(backend, `spool:${row.id}`, lead) }
      if (spool_id === undefined && quantity === undefined && copy_of === undefined && continued_from === undefined) {
        return json(await withProperties(await ok(backend.POST('/api/v1/filament/spools', { body: sent as SpoolCreate }), 'add a spool')))
      }
      if (spool_id === undefined) {
        const draft: SpoolDraft = copy_of
          ? await ok(
              backend.GET('/api/v1/filament/spools/{spool_id}/copy', { params: { path: { spool_id: copy_of } } }),
              `copy spool ${copy_of}`,
            )
          : { spool: {} as SpoolDraft['spool'] }
        // One key per call: a resend after a lost answer makes no second set of spools. A
        // resend reads the copy again, so its key names that draft too (R-7150-8): a changed
        // source is a new request, never a 422 for a key sent with another body.
        // The draft carries `copy_of` (the copy route answers it), so a copied migrated preset row stays so (R-7150-13).
        const body = { ...draft, spool: { ...draft.spool, ...sent }, quantity: quantity ?? 1, ...(continued_from ? { continued_from } : {}) } as SpoolBulkCreate
        const key = copy_of
          ? createHash('sha256').update(`${idempotencyKey(ctx)}\x1f${JSON.stringify(draft)}`).digest('hex')
          : idempotencyKey(ctx)
        const rows = await ok(
          backend.POST('/api/v1/filament/spools/bulk', {
            body,
            headers: { 'Idempotency-Key': key },
          }),
          'add the spools',
        )
        if (properties === undefined) return json(rows)
        const made = `all ${rows.length} spools (${rows.map((r) => r.id).join(', ')}) were saved; spool`
        const out = []
        for (const row of rows) out.push(await withProperties(row, `${made} ${row.id}`))
        return json(out)
      }
      return json(
        await withProperties(
          await ok(
            backend.PATCH('/api/v1/filament/spools/{spool_id}', {
              params: { path: { spool_id } },
              body: sent,
            }),
            `edit spool ${spool_id}`,
          ),
        ),
      )
    },
  }),

  defineTool({
    name: 'filament_spool_set_presets',
    label: "Set a spool's own slicer presets",
    description:
      "Replace a spool's own slicer filament presets with `presets` (the whole list): one per printer model " +
      "and nozzle diameter. A spool's row for a key overrides its type's; an empty list resets the spool to " +
      "its type's presets. The answer is the effective set (`overridden` marks the spool's own). Only what " +
      'the user says. Writes ScadBuddy only.',
    input: z.object({
      spool_id: z.string().uuid(),
      presets: z.array(
        z.object({
          printer_model: z.string().describe('A printer model, e.g. `H2C`'),
          nozzle_diameter: z.string().describe('e.g. `0.4`'),
          slicer_filament: z.string().describe("The slicer's filament id, e.g. `GFA00`, or a ScadBuddy preset as `sb-<id>`"),
          slicer_filament_name: z.string().optional(),
        }),
      ),
    }),
    risk: 'write',
    source: SOURCE,
    routes: ['PUT /api/v1/filament/spools/{spool_id}/presets'],
    summarize: ({ spool_id, presets }) => `Set ${presets.length} own slicer preset(s) on spool ${spool_id}`,
    handler: async ({ spool_id, presets }, { backend }) =>
      json(
        await ok(
          backend.PUT('/api/v1/filament/spools/{spool_id}/presets', {
            params: { path: { spool_id } },
            body: presets,
          }),
          `set the presets of spool ${spool_id}`,
        ),
      ),
  }),

  defineTool({
    name: 'filament_spool_set_k_values',
    label: "Set a spool's own pressure-advance values",
    description:
      "Replace a spool's own pressure-advance (K) values with `k_values` (the whole list): one per printer, " +
      "extruder and nozzle diameter. A spool's row for a key overrides its type's; an empty list resets the " +
      "spool to its type's values. The answer is the effective set (`overridden` marks the spool's own). " +
      'Only what the user says. Writes ScadBuddy only.',
    input: z.object({
      spool_id: z.string().uuid(),
      k_values: z.array(
        z.object({
          printer_id: z.string().uuid(),
          extruder: z.number().int().min(0),
          nozzle_diameter: z.string().describe('e.g. `0.4`'),
          k_value: z.string().describe('A decimal, e.g. `0.02`'),
          nozzle_type: z.string().optional(),
          name: z.string().optional(),
          cali_idx: z.number().int().optional(),
          setting_id: z.string().optional(),
        }),
      ),
    }),
    risk: 'write',
    source: SOURCE,
    routes: ['PUT /api/v1/filament/spools/{spool_id}/k-values'],
    summarize: ({ spool_id, k_values }) => `Set ${k_values.length} own K value(s) on spool ${spool_id}`,
    handler: async ({ spool_id, k_values }, { backend }) =>
      json(
        await ok(
          backend.PUT('/api/v1/filament/spools/{spool_id}/k-values', {
            params: { path: { spool_id } },
            body: k_values,
          }),
          `set the K values of spool ${spool_id}`,
        ),
      ),
  }),

  defineTool({
    name: 'filament_spool_archive',
    label: 'Archive or restore a spool',
    description:
      '`archived: true` takes a spool off the lists (an empty or retired reel); `false` puts it back. A spool ' +
      'that has printed cannot be deleted, only archived. An archive takes `reason` (`finished`, `respooled`, ' +
      '`damaged` or `other`; ask when the user did not say) and the final weighing (#7684): `final_reading_g`, the ' +
      'scale reading with the spool, from which its empty weight is taken as filament_spool_add_event takes it, or ' +
      '`final_grams`, the filament left, or both. The weighing is booked just before the `archived` event, whose ' +
      '`data` keeps the closing: `reason`, `started_g`, `started_from`, `ledger_consumed_g`, `final_filament_g`, ' +
      '`scale_consumed_g`, `drift_g` (negative: the scale found less than the ledger expected) and `non_print_waste_g`. ' +
      'The grams left after the weighing, unless the reason is `respooled`, are booked as a `non_print_waste` event just ' +
      'before the `archived` one: the spool then has 0 g left, and `closing.non_print_waste_g` (filament_spool_get on the ' +
      'archived spool, filament_spool_closing before) says how many. 422 ' +
      '`no_empty_weight` or `reading_below_empty` archives nothing; a restore takes no reason or reading. ' +
      'A restore of a spool whose place is a dry box that another spool holds is a 409 `box_full` naming that spool ' +
      '(`occupant_id`) and restores nothing; tell the user. ' +
      '`archived: false` with `undo: true` takes an archive back when the user says it was a mistake: the spool has the ' +
      'grams it had, and its waste, its tag and the shopping item it added are as before the archive (the item stays when the spool is still empty). It works only while ' +
      'nothing else is booked on the spool (409 `undo_stale`); a plain restore keeps 0 g. ' +
      'Only what the user says. Writes ScadBuddy; with tag sync on (filament_sync.tags), ' +
      "the archived spool's tag is then cleared in Bambuddy.",
    input: z.object({
      spool_id: z.string().uuid(),
      archived: z.boolean().default(true),
      reason: z.enum(['finished', 'respooled', 'damaged', 'other']).optional().describe('Why it is archived'),
      final_reading_g: z.number().min(0).max(1_000_000).optional().describe('The scale reading with the spool, at the end'),
      final_grams: z.number().min(0).max(1_000_000).optional().describe('The filament left at the end'),
      undo: z.boolean().optional().describe('With `archived: false`: take the archive back with all it booked'),
    }),
    risk: 'write',
    source: SOURCE,
    routes: ['POST /api/v1/filament/spools/{spool_id}/archive'],
    summarize: ({ spool_id, archived, reason }) => `${archived ? 'Archive' : 'Restore'} spool ${spool_id}${reason ? ` (${reason})` : ''}`,
    handler: async ({ spool_id, archived, reason, final_reading_g, final_grams, undo }, { backend }) =>
      json(
        await ok(
          backend.POST('/api/v1/filament/spools/{spool_id}/archive', {
            params: { path: { spool_id } },
            body: {
              archived,
              ...(reason !== undefined ? { reason } : {}),
              ...(final_reading_g !== undefined ? { final_reading_g } : {}),
              ...(final_grams !== undefined ? { final_grams } : {}),
              ...(undo !== undefined ? { undo } : {}),
            },
          }),
          `archive spool ${spool_id}`,
        ),
      ),
  }),

  defineTool({
    name: 'filament_spool_closing',
    label: "Preview a spool's closing before it is archived",
    description:
      "Reads only (#7684). What filament_spool_archive would record as the `archived` event's `closing` with these " +
      'inputs: `reason`, and the final weighing as `final_reading_g` (the scale reading with the spool; `final_filament_g` ' +
      'is null with no empty weight known or a reading under it, which the archive refuses) or `final_grams` (the filament ' +
      "left; with both, the net). With neither the closing is on the ledger's grams left and has no scale side. " +
      '`notices` says what disagrees with the reason: `filament_left` for a finished spool with more than the setting ' +
      '`filament_weighing_finished_left_g` on it, `not_finished_but_empty` for another reason at or under it, and what ' +
      'filament_spool_archive would refuse: `no_empty_weight` for a reading with no empty weight known (send `final_grams` ' +
      'instead), `reading_below_empty` for a reading under it, `reading_below_grams` for a reading under the `final_grams` ' +
      'sent with it (#7909); tell the user before archiving. 404 for no such spool.',
    input: z.object({
      spool_id: z.string().uuid().describe("A spool's `id` from filament_spool_list"),
      reason: z.enum(['finished', 'respooled', 'damaged', 'other']).optional().describe('Why it would be archived'),
      final_reading_g: z.number().min(0).max(1_000_000).optional().describe('The scale reading with the spool, at the end'),
      final_grams: z.number().min(0).max(1_000_000).optional().describe('The filament left at the end'),
    }),
    risk: 'read',
    source: SOURCE,
    routes: ['GET /api/v1/filament/spools/{spool_id}/closing'],
    handler: async ({ spool_id, reason, final_reading_g, final_grams }, { backend }) =>
      json(
        await ok(
          backend.GET('/api/v1/filament/spools/{spool_id}/closing', {
            params: {
              path: { spool_id },
              query: {
                ...(reason !== undefined ? { reason } : {}),
                ...(final_reading_g !== undefined ? { final_reading_g } : {}),
                ...(final_grams !== undefined ? { final_grams } : {}),
              },
            },
          }),
          `preview the closing of spool ${spool_id}`,
        ),
      ),
  }),

  defineTool({
    name: 'filament_spool_delete',
    label: 'Delete a spool',
    description:
      'Delete a spool that never printed (one added by mistake), with its ledger and tag bindings. 409 when its ' +
      'ledger holds a print, Bambuddy links it, or it is being created in Bambuddy (an open create, failed or ' +
      'unanswered ones included; the next pull would make it again): use filament_spool_archive instead. Only when the user asks. Writes ScadBuddy only.',
    input: z.object({ spool_id: z.string().uuid() }),
    risk: 'write',
    source: SOURCE,
    routes: ['DELETE /api/v1/filament/spools/{spool_id}'],
    summarize: ({ spool_id }) => `Delete spool ${spool_id}`,
    handler: async ({ spool_id }, { backend }) => {
      await ok(
        backend.DELETE('/api/v1/filament/spools/{spool_id}', { params: { path: { spool_id } } }),
        `delete spool ${spool_id}`,
      )
      return json({ deleted: spool_id })
    },
  }),

  defineTool({
    name: 'filament_spool_bind_tag',
    label: 'Put a tag on a spool',
    description:
      'Bind an RFID or NFC tag to a spool, by its `tag_uid`, its `tray_uuid`, or both (as a tray reports them). ' +
      'A tag not seen before is made with `kind`. A tag on another spool moves to this one, and a tag this ' +
      "spool had comes off; both spools' ledgers record it. Only what the user says. Writes ScadBuddy; with " +
      'tag sync set to push (`sb_to_bb` or `two_way`) it also tells Bambuddy, for up to 2.5 s, and otherwise the refresh does.',
    input: z.object({
      spool_id: z.string().uuid(),
      tag_uid: z.string().optional(),
      tray_uuid: z.string().optional(),
      kind: z.enum(['bambu_mifare', 'ntag_openspool', 'ntag_opentag', 'other']).default('other'),
      override: z
        .boolean()
        .default(false)
        .describe(
          'true keeps a Bambu tag (a `tray_uuid`, kind `bambu_mifare`; 422 for any other) on a spool of another ' +
            "filament and locks the spool's weight; the AMS slot is then configured for that spool, whatever the override " +
            'mode says. Moving a tag to this spool needs no flag: send false',
        ),
    }),
    risk: 'write',
    source: SOURCE,
    routes: ['POST /api/v1/filament/spools/{spool_id}/tags'],
    summarize: ({ spool_id, tag_uid, tray_uuid }) => `Put tag ${tag_uid ?? tray_uuid ?? ''} on spool ${spool_id}`,
    handler: async ({ spool_id, tag_uid, tray_uuid, kind, override }, { backend }) => {
      if (tag_uid === undefined && tray_uuid === undefined) throw new ToolError('give a tag_uid or a tray_uuid')
      return json(
        await ok(
          backend.POST('/api/v1/filament/spools/{spool_id}/tags', {
            params: { path: { spool_id } },
            body: { tag_uid, tray_uuid, kind, override },
          }),
          `bind a tag to spool ${spool_id}`,
        ),
      )
    },
  }),

  defineTool({
    name: 'filament_tag_unbind',
    label: 'Take a tag off its spool',
    description:
      "Take a tag off the spool it is bound to; the spool's ledger records it. `tag_id` is a binding's " +
      '`tag_id`. 404 when the tag is on no spool. Only what the user says. Writes ScadBuddy and queues the clear for ' +
      'Bambuddy. With tag sync set to push (`sb_to_bb` or `two_way`) it also tells Bambuddy, for up to 2.5 s, and otherwise the refresh does.',
    input: z.object({ tag_id: z.string().uuid() }),
    risk: 'write',
    source: SOURCE,
    routes: ['DELETE /api/v1/filament/tags/{tag_id}/binding'],
    summarize: ({ tag_id }) => `Take tag ${tag_id} off its spool`,
    handler: async ({ tag_id }, { backend }) =>
      json(
        await ok(
          backend.DELETE('/api/v1/filament/tags/{tag_id}/binding', { params: { path: { tag_id } } }),
          `unbind tag ${tag_id}`,
        ),
      ),
  }),

  defineTool({
    name: 'filament_spool_events',
    label: "Read a spool's ledger",
    description:
      'Every event of a spool, oldest first: readings (scale, person, AMS, Bambuddy) in `grams_after`, print ' +
      'use in `delta_g`, edits, tags, drying. `grams_left` is the newest reading less the later use.',
    input: z.object({ spool_id: z.string().uuid() }),
    risk: 'read',
    source: SOURCE,
    routes: ['GET /api/v1/filament/spools/{spool_id}/events'],
    handler: async ({ spool_id }, { backend }) =>
      json(
        await ok(
          backend.GET('/api/v1/filament/spools/{spool_id}/events', { params: { path: { spool_id } } }),
          `read the ledger of spool ${spool_id}`,
        ),
      ),
  }),

  defineTool({
    name: 'filament_tag_list',
    label: 'List spool tags',
    description:
      "ScadBuddy's spool tags (RFID or NFC), oldest first, each with its open `binding` and the `spool_number` " +
      'it is on. A tag on no spool only with `include_unbound`. ' +
      CHIP_FIELDS,
    input: z.object({ include_unbound: z.boolean().default(false) }),
    risk: 'read',
    source: SOURCE,
    routes: ['GET /api/v1/filament/tags'],
    handler: async ({ include_unbound }, { backend }) =>
      json(
        await ok(
          backend.GET('/api/v1/filament/tags', { params: { query: { include_unbound } } }),
          'list the tags',
        ),
      ),
  }),

  defineTool({
    name: 'filament_tag_get',
    label: 'Read a spool tag',
    description: 'One tag with its open binding and every binding it has had, newest first. 404 for none. ' + CHIP_FIELDS,
    input: z.object({ tag_id: z.string().uuid().describe("A tag's `id` from filament_tag_list") }),
    risk: 'read',
    source: SOURCE,
    routes: ['GET /api/v1/filament/tags/{tag_id}'],
    handler: async ({ tag_id }, { backend }) =>
      json(
        await ok(
          backend.GET('/api/v1/filament/tags/{tag_id}', { params: { path: { tag_id } } }),
          `read tag ${tag_id}`,
        ),
      ),
  }),

  defineTool({
    name: 'filament_tag_backups',
    label: 'List a spool tag’s backups',
    description:
      'List what a tag held before each write, newest first: its UID, its NDEF records (record type, media type, ' +
      'data as hex), why it was written (`spool_write`, `agent_write`, `restore`, `place_write`: a place’s tag, written by the swap page, `clear`: the phone wrote the tag empty), who wrote it and when. ' +
      'A page holds up to `limit` backups (default 50, at most 200); pass the last `id` as `before` for the next page. Reads ScadBuddy only.',
    input: z.object({
      tag_id: z.string().uuid().describe("A tag's `id` from filament_tag_list"),
      limit: z.number().int().min(1).max(200).default(50),
      before: z.string().uuid().optional().describe('A backup id: return the backups older than it'),
    }),
    risk: 'read',
    source: 'NDEF records read from a physical tag, which anyone holding the tag could have written',
    routes: ['GET /api/v1/filament/tags/{tag_id}/backups'],
    handler: async ({ tag_id, limit, before }, { backend }) =>
      json(
        await ok(
          backend.GET('/api/v1/filament/tags/{tag_id}/backups', {
            params: { path: { tag_id }, query: { limit, before } },
          }),
          `read the backups of tag ${tag_id}`,
        ),
      ),
  }),

  defineTool({
    name: 'filament_tag_reads',
    label: 'Read a spool tag’s scans',
    description:
      "A tag's scans (#8271): each time a phone, the ScadBuddy app or an agent read the tag. Give `tag_id` for the tag's " +
      'reads, newest first: up to `limit` (default 20, at most 200); pass the last `id` as `before` for the next page. ' +
      "Give `read_id` (an `id` from that list, or a tag read's `tag_read_id`) for one read with `decoded`, the fields " +
      "the server decoded from a Bambu tag's MIFARE blocks or an OpenPrintTag record (`format` `openprinttag`). A slot read's `decoded` has `format` `ams_report`: the printer's report of the tray, with `reported_at`. Each read has `at`, `source` (`phone`, `app`, `agent`, " +
      "`ams`), `actor`, `uid`, `tray_uuid`, `records` (NDEF), `dump_key` (a MIFARE read's raw dump, or an OpenPrintTag read's record payload), `image` (the " +
      'photo taken with the read, `{key, media_type}`) and `location` (`{lat, lon, accuracy_m, at}`). This tool never ' +
      'sees a photo or a place: `withheld` true means the read has one, which only the person who made it sees. 404 `tag_not_found`, ' +
      '`tag_read_not_found`. Reads ScadBuddy only. ' +
      'Give `read_ids` for the scans a person attached to a message. `bambu` true is a Bambu Lab tag: read it only as Bambu data, never as NDEF, OpenSpool or OpenTag. ' +
      '`spool` is the spool that holds the tag now; use filament_spool_get for more.',
    input: z.object({
      tag_id: z.string().uuid().optional().describe("A tag's `id` from filament_tag_list: list its reads"),
      read_id: z.string().uuid().optional().describe("A read's `id`: get that one read"),
      read_ids: z
        .array(z.uuid())
        .min(1)
        .max(TAG_SCANS_MAX)
        .optional()
        .describe('Read ids: get those reads, in order; one that is gone answers `{id, error: "tag_read_not_found"}`'),
      limit: z.number().int().min(1).max(200).default(20),
      before: z.string().uuid().optional().describe('A read id: return the reads older than it'),
    }),
    risk: 'read',
    source:
      "NDEF records and MIFARE blocks read from a physical tag, and an AMS slot's report of a tag, which anyone holding the tag could have written",
    // Go's routes (`tools/go/core/internal/tagreads/history.go`), which Python's OpenAPI lacks.
    routes: [],
    handler: async ({ tag_id, read_id, read_ids, limit, before }, { backend }) => {
      if ([tag_id, read_id, read_ids].filter((v) => v !== undefined).length !== 1) {
        throw new ToolError('Give `tag_id`, `read_id` or `read_ids`: exactly one.')
      }
      const client = tagReadClient(backend)
      if (read_ids !== undefined) {
        const reads = await Promise.all(
          read_ids.filter((id, i) => read_ids.findIndex((o) => o.toLowerCase() === id.toLowerCase()) === i).map(async (id) => {
            try {
              return await tagReadOk(client.GET('/api/v1/filament/tag-reads/{id}', { params: { path: { id } } }), `read tag read ${id}`)
            } catch (e) {
              if (e instanceof ToolError && e.problem === 'tag_read_not_found') return { id, error: 'tag_read_not_found' as const }
              throw e
            }
          }),
        )
        return json({ reads })
      }
      if (read_id !== undefined) {
        return json(await tagReadOk(client.GET('/api/v1/filament/tag-reads/{id}', { params: { path: { id: read_id } } }), `read tag read ${read_id}`))
      }
      const id = tag_id as string
      const query = before === undefined ? { limit } : { limit, before }
      return json(await tagReadOk(client.GET('/api/v1/filament/tags/{id}/reads', { params: { path: { id }, query } }), `list the reads of tag ${id}`))
    },
  }),

  defineTool({
    name: 'filament_ledger_list',
    label: 'Read the filament ledger',
    description:
      "Every spool's events, newest first, each with its `spool_number`. Filter by `spool_id`, `kind`, `source`, " +
      '`since` (an ISO time with its offset, included) and `until` (the same, excluded). A page holds up to `limit` events (at most 500); when ' +
      '`next_cursor` is set, pass it back as `cursor` for the next page.',
    input: z.object({
      spool_id: z.string().uuid().optional(),
      kind: z.enum(EVENT_KINDS).optional().describe('An event kind'),
      source: z.enum(['ams_remain', 'scale', 'print_estimate', 'print_actual', 'person', 'bb']).optional(),
      since: z.string().optional(),
      until: z.string().optional(),
      cursor: z.string().optional(),
      limit: z.number().int().min(1).max(500).default(100),
    }),
    risk: 'read',
    source: SOURCE,
    routes: ['GET /api/v1/filament/events'],
    handler: async (query, { backend }) =>
      json(
        await ok(
          backend.GET('/api/v1/filament/events', {
            params: { query },
          }),
          'read the ledger',
        ),
      ),
  }),

  defineTool({
    name: 'filament_summary',
    label: 'Summarise the filament inventory',
    description:
      "The unarchived spools in total: their number, grams left, the value of those grams at " +
      "Go's cost (the spool's own cost per kg above 0, else its type's, else the default cost per kg); `null` when none has a cost, or when `value_unknown` is true (the cost service did not answer; never estimate one). " +
      'The summary also gives the stock by material, how many sit in an AMS tray, how many are ' +
      'low on stock, and how many still need a type.',
    input: z.object({}),
    risk: 'read',
    source: SOURCE,
    routes: ['GET /api/v1/filament/summary'],
    handler: async (_input, { backend }) =>
      json(await ok(backend.GET('/api/v1/filament/summary'), 'summarise the inventory')),
  }),

  defineTool({
    name: 'filament_spool_history',
    label: "Read a spool's history and metrics",
    description:
      "A spool's timeline and metrics: the newest 50 ledger `events` (newest first, with `actor`, `order_id` " +
      'and `archive_id`), its `metrics` (use, waste, `non_print_waste_g` (grams thrown away off the printer, apart from `wasted_g`), cost used, value left, burn rate, empty day, days since ' +
      'opened and last use, hours outside dry storage, AMS error; the metres its lengthed prints extruded, `used_m`, ' +
      'the density they imply, `implied_density_g_cm3`, against the type\'s `density_g_cm3`, and `density_mismatch` ' +
      'when they are more than 5% apart, a note to check the type or the label, never a booking), `type_ams_error`, `currency` and ' +
      '`window_days`. `truncated` is true when older events exist. filament_spool_events lists every event, oldest first, so the ' +
      'older events are at the start of its list. ' +
      'The grams-left `series` is left out. 404 for no such spool.',
    input: z.object({ spool_id: z.string().uuid().describe("A spool's `id` from filament_spool_list") }),
    risk: 'read',
    source: SOURCE,
    routes: ['GET /api/v1/filament/spools/{spool_id}/history'],
    handler: async ({ spool_id }, { backend }) => {
      const { series: _series, events, ...rest } = await ok(
        backend.GET('/api/v1/filament/spools/{spool_id}/history', { params: { path: { spool_id } } }),
        `read the history of spool ${spool_id}`,
      )
      return json({ ...rest, events: events.slice(0, HISTORY_EVENTS), truncated: events.length > HISTORY_EVENTS })
    },
  }),

  defineTool({
    name: 'filament_forecast',
    label: 'Forecast when spools and types run out',
    description:
      "Each unarchived spool's burn rate (grams per day over the last `window_days`) and the day it runs " +
      "out, and each spool type's stock, burn, days of stock, empty day and reorder day (its lead time and " +
      'safety margin taken off the empty day). `reorder_now` is true when the reorder day is today or past. ' +
      'A spool or type with no use in the window has no burn, empty day or reorder day.',
    input: z.object({}),
    risk: 'read',
    source: SOURCE,
    routes: ['GET /api/v1/filament/forecast'],
    handler: async (_input, { backend }) =>
      json(await ok(backend.GET('/api/v1/filament/forecast'), 'read the filament forecast')),
  }),

  defineTool({
    name: 'filament_metrics',
    label: 'Read stock, consumption and waste',
    description:
      "The unarchived spools' stock (spools, grams left, value at Go's cost, `null` with `value_unknown` true: never estimate one) by `dimension`, the grams used and wasted " +
      '(`wasted_g`: failed and cancelled plates) per `bucket` and dimension, and the waste by material, type and ' +
      'printer. Filament thrown away off the printer (an archive, a box replacement) is apart: `non_print_waste_g` ' +
      'is its total and `non_print_waste` its rows by material and type. It is in no `used_g` or `wasted_g`. ' +
      '`since` and `until` are ' +
      'dates (`YYYY-MM-DD`), both included; default the 180 days before today. 422 when `since` is after ' +
      '`until` or the range is over 1096 days.',
    input: z.object({
      dimension: z.enum(['material', 'brand', 'type', 'supplier', 'location']).optional().describe('Default material'),
      bucket: z.enum(['week', 'month']).optional().describe('Default month'),
      since: DATE.optional(),
      until: DATE.optional(),
    }),
    risk: 'read',
    source: SOURCE,
    routes: ['GET /api/v1/filament/metrics'],
    handler: async ({ dimension, bucket, since, until }, { backend }) =>
      json(
        await ok(
          backend.GET('/api/v1/filament/metrics', { params: { query: { dimension, bucket, since, until } } }),
          'read the filament metrics',
        ),
      ),
  }),

  defineTool({
    name: 'filament_material_number_stats',
    label: 'Read stock and use by material number',
    description:
      "Per material number (a spool type's `code`, which Bambuddy calls `material_number`, case folded; " +
      '`key` null for untyped spools): every type of that code with `archived`, the unarchived spools, their ' +
      "grams left and value at Go's cost (the spool's own cost per kg above 0, else its type's, else the default cost per kg) (in `currency`, the shop's; `null` when none has a cost, or when `value_unknown` is true: never estimate one), and `used_g` and `wasted_g`, the plates' " +
      'grams from `since` to `until` counted as `filament_metrics` counts consumption. `since` and `until` ' +
      'are dates (`YYYY-MM-DD`), both included; default the 180 days before today. 422 when `since` is ' +
      'after `until` or the range is over 1096 days.',
    input: z.object({ since: DATE.optional(), until: DATE.optional() }),
    risk: 'read',
    source: SOURCE,
    routes: ['GET /api/v1/filament/metrics/material-numbers'],
    handler: async ({ since, until }, { backend }) =>
      json(
        await ok(
          backend.GET('/api/v1/filament/metrics/material-numbers', { params: { query: { since, until } } }),
          'read the material number stats',
        ),
      ),
  }),

  defineTool({
    name: 'filament_rfid_status',
    label: 'Read the RFID override mode',
    description:
      "Whether the RFID override mode is on, whether the setting `filament_auto_add_unknown_rfid` is on (off holds " +
      "Bambuddy's auto-add off too), and where Bambuddy's auto-add of unknown RFID spools stands: " +
      '`applied` (the mode or the setting holds it, and Bambuddy\'s value is false), `pending` (a write has not landed or Bambuddy is down; ' +
      '`detail` names the error), `blocked` (Bambuddy refused the write because its auth is on) or `off`. ' +
      'Reads Bambuddy; writes nothing.',
    input: z.object({}),
    risk: 'read',
    source: SOURCE,
    routes: ['GET /api/v1/filament/rfid/status'],
    handler: async (_input, { backend }) =>
      json(await ok(backend.GET('/api/v1/filament/rfid/status'), 'read the RFID override mode')),
  }),

  defineTool({
    name: 'filament_rfid_override_mode',
    label: 'Turn the RFID override mode on or off',
    description:
      "Only what the user says; this turns Bambuddy's auto-add of unknown RFID spools off while on (it writes " +
      "Bambuddy's settings, whatever `filament_sync.tags` says; approved first). The value " +
      'Bambuddy had is saved first and put back when the mode turns off. Answers the status: `blocked` when ' +
      "Bambuddy's auth is on (it refuses the change; the mode stays as asked), `pending` when Bambuddy cannot " +
      'be reached (the spool refresh retries).',
    input: z.object({ enabled: z.boolean().describe('true turns the mode on, false turns it off') }),
    risk: 'outward',
    source: SOURCE,
    routes: ['PUT /api/v1/filament/rfid/override-mode'],
    summarize: ({ enabled }) => `Turn the RFID override mode ${enabled ? 'on' : 'off'}`,
    handler: async ({ enabled }, { backend }) =>
      json(
        await ok(
          backend.PUT('/api/v1/filament/rfid/override-mode', { body: { enabled } }),
          'change the RFID override mode',
        ),
      ),
  }),

  defineTool({
    name: 'filament_rfid_reconcile',
    label: 'Reconcile RFID with Bambuddy now',
    description:
      "Run once what the spool refresh runs, in three steps: bring Bambuddy's auto-add of unknown RFID spools to " +
      'the override mode; push the queued tag changes (only with tag sync set to push (`sb_to_bb` or `two_way`)); then configure ' +
      "the AMS slot of each override tag over ScadBuddy's own LAN link (a printer-control write; Bambuddy is not " +
      'called for it). Each step fails alone. Answers the mode status, the tag push counts (`tags`) and the slot ' +
      'counts (`slots`: configured, unconfirmed (sent, not acknowledged in time), waiting (printer printing or AMS busy, ' +
      'or out of time; set on a later pass), unchanged, no_preset, no_temps, invalid_temps (minimum above maximum), ' +
      'no_nozzle, unsupported_unit, failed; null when another reconcile holds the slots). ' +
      'Writes Bambuddy and the printers to match ScadBuddy, and ScadBuddy (the queue, the saved auto-add value, the ' +
      'slot rows). Approved first.',
    input: z.object({}),
    risk: 'outward',
    source: SOURCE,
    routes: ['POST /api/v1/filament/rfid/reconcile'],
    summarize: () => 'Reconcile RFID with Bambuddy',
    handler: async (_input, { backend }) =>
      json(await ok(backend.POST('/api/v1/filament/rfid/reconcile'), 'reconcile RFID with Bambuddy')),
  }),

  defineTool({
    name: 'filament_sync_status',
    label: 'Read the Bambuddy sync status',
    description:
      'How the ScadBuddy-to-Bambuddy filament sync stands. `directions` is the stored `filament_sync`: `off`, ' +
      '`sb_to_bb`, `bb_to_sb` or `two_way` for each of `spools`, `weights`, `tags`, `presets`, `suppliers` and ' +
      '`locations`; the sync writes Bambuddy only for a type set to `sb_to_bb` or `two_way`, never for `tags` (the ' +
      "spool refresh's tag drain sends those). `instance` is the Bambuddy the links belong to; `instance_changed` " +
      'is true when that is not the configured Bambuddy, and the sync is then stopped until ' +
      'filament_sync_reset_links resets the links. `last_pass_at` is when the ' +
      "last pass ended, `last_pass_started_at` when it started, `last_error` its error (null when it worked), `last_ok_at` the last pass with no error (a skipped " +
      "one too), `counts` the last pass's (`written`, `failed`, `deferred`, `conflicts`, `unmapped_k`). `errors` " +
      'lists each item whose last write to Bambuddy failed, or was held back (`name_taken`: another Bambuddy row ' +
      "has its name, so it was never sent), with `kind`, its ScadBuddy `sb_id`, its `label` (a spool's `#N`, a " +
      "spool type's code, any other row's name; null when the item is gone), `error`, `attempts` and `at`, " +
      'newest first: this is why a spool is not in Bambuddy. `skipped` says why no pass runs now: ' +
      '`no_bambuddy` or `nothing_pushes` (no data type but `tags` is set to push); else null. Reads ScadBuddy only.',
    input: z.object({}),
    risk: 'read',
    source: SOURCE,
    routes: ['GET /api/v1/filament/sync/status'],
    handler: async (_input, { backend }) =>
      json(await ok(backend.GET('/api/v1/filament/sync/status'), 'read the Bambuddy sync status')),
  }),

  defineTool({
    name: 'filament_sync_passes',
    label: 'Read the Bambuddy sync history',
    description:
      "The ScadBuddy-to-Bambuddy filament sync's passes, newest first, failed ones too (filament_sync_status " +
      'holds only the last). Each has its `id`, the Bambuddy `instance`, its `trigger` (`timer`, `change`: a ' +
      'write\'s nudge, `full`: a full pass asked for such as Sync now, `more`: the pass before it left writes; ' +
      'null when unknown), `started_at`, `ended_at`, the counts `written`, `failed`, `deferred`, `conflicts` and ' +
      '`unmapped_k`, `skipped` (`no_bambuddy` or `nothing_pushes`), `instance_changed` and `error` (a label, null ' +
      "when it worked; `crud_unavailable:<failure>` or `crud_refused:<status>` when ScadBuddy's own API failed " +
      'during the pass, `internal` for any other failure outside Bambuddy). A page holds up to `limit` passes (at most 200); when `next_cursor` is set, pass it back ' +
      'as `cursor` for the next page. Passes older than the setting `filament_sync_pass_ttl_days` (30 by default) ' +
      'are gone. Reads ScadBuddy only.',
    input: z.object({
      cursor: z.string().optional(),
      limit: z.number().int().min(1).max(200).default(20),
    }),
    risk: 'read',
    source: SOURCE,
    routes: ['GET /api/v1/filament/sync/passes'],
    handler: async (query, { backend }) =>
      json(
        await ok(backend.GET('/api/v1/filament/sync/passes', { params: { query } }), 'read the Bambuddy sync history'),
      ),
  }),

  defineTool({
    name: 'filament_sync_run',
    label: 'Sync with Bambuddy now',
    description:
      'Ask for a full ScadBuddy-to-Bambuddy sync pass now. It runs in the background on the print worker: it reads ' +
      'Bambuddy, then writes it only for the data types `filament_sync` sets to push (`sb_to_bb` or `two_way`), ' +
      "never `tags` (the spool refresh's tag drain sends those); " +
      'see filament_sync_status for the directions. Answers `{started: true}` once the pass is asked for; read ' +
      'filament_sync_status afterwards for how it went. 409 `no_bambuddy` with no Bambuddy configured, ' +
      '`nothing_pushes` when no data type but `tags` is set to push. 503 when the pass could not be asked for (the settings ' +
      'read or the workflow service failed, or took over 5 s; `detail` ends in an error label, `internal` for a ' +
      'failure outside Bambuddy): nothing started, so try again later. Writes Bambuddy to ' +
      'match ScadBuddy, and ScadBuddy (the links and the sync status). Approved first.',
    input: z.object({}),
    risk: 'outward',
    source: SOURCE,
    routes: ['POST /api/v1/filament/sync/run'],
    summarize: () => 'Sync the filament data with Bambuddy now',
    handler: async (_input, { backend }) =>
      json(await ok(backend.POST('/api/v1/filament/sync/run'), 'sync with Bambuddy')),
  }),

  defineTool({
    name: 'filament_sync_reset_links',
    label: 'Reset the Bambuddy links',
    description:
      'After the Bambuddy URL changed, the links (Bambuddy ids) belong to the old Bambuddy and the sync is stopped: ' +
      'filament_sync_status says `instance_changed: true`, and the pull is stopped too. Call it first with ' +
      "`expect_kept: true`: it reads the configured Bambuddy's spools, and when that Bambuddy holds every linked " +
      'spool as ScadBuddy last saw it (the same Bambuddy at a new address), nothing is deleted: every link now ' +
      'belongs to it, and the answer has `kept: true` and zero counts. When no spool is linked, ScadBuddy\'s filament ' +
      "presets prove it the same way (it then also reads Bambuddy's local presets: each linked preset id there, none " +
      "older than Bambuddy's `updated_at` as ScadBuddy last took it: the mirror's last write, or for a preset " +
      'imported from Bambuddy, its last import, #7343). When it cannot prove that (Bambuddy could ' +
      'not be read, or it is another Bambuddy, or every linked spool (with no spool linked, every linked filament preset) ScadBuddy could compare (a time on both sides) was edited in Bambuddy since ScadBuddy last saw it so ' +
      'none matches what ScadBuddy saw and the proof has nothing to stand on), it answers 409 `proof_changed` and ' +
      'deletes nothing; tell the user which case it is if you know (the dry run `GET /filament/sync/reset-links` ' +
      'has `changed_since_pull`). Only then, ' +
      'and only after the user agreed to the delete below, call it again with `expect_kept: false` (the default), ' +
      'which reads no Bambuddy and deletes, in one transaction, every spool link, the ' +
      'supplier, location, insert type and spool type links (their Bambuddy ids, hashes and seen copies), the colour ' +
      "links, the old Bambuddy's ids of ScadBuddy's filament presets (the mirror then creates each one on the new " +
      'Bambuddy; when that is the same Bambuddy at a new address, it then holds every preset twice, so tell the user), the open ' +
      'create intents, the error rows, the Bambuddy spools the pull ignores and the recorded instance; then the full ' +
      'pass links the configured Bambuddy afresh. No ScadBuddy spool, type, supplier or location ' +
      'is deleted. After a delete (`kept: false`) a spool is linked again only to the Bambuddy spool that holds its RFID tag; other ' +
      'spools are created on the side the sync sends them to, so tell the user an untagged spool can end up twice. ' +
      'Either way it asks for a full pass. ' +
      '`confirm_instance` must be the instance the links belong to: filament_sync_status `instance`. Answers the ' +
      'instance, `kept` and the counts deleted (`deleted`: `spools`, `suppliers`, `locations`, `insert_types`, ' +
      '`filaments`, `colours`, `presets`, `intents`, `errors`, `ignored`). 409 `confirm_mismatch` when `confirm_instance` is not the ' +
      "links' instance, `same_instance` when they belong to the configured Bambuddy, `nothing_to_reset` when no " +
      'instance is recorded, `proof_changed` as above; each deletes nothing. Approved first.',
    input: z.object({
      confirm_instance: z
        .string()
        .min(1)
        .max(64)
        .describe('The instance the links belong to, as filament_sync_status `instance` gives it'),
      expect_kept: z
        .boolean()
        .default(false)
        .describe(
          'true: keep the links only while the configured Bambuddy is proven the same one, else 409 ' +
            '`proof_changed` with nothing deleted; false: delete the links without reading Bambuddy',
        ),
    }),
    risk: 'outward',
    source: SOURCE,
    routes: ['POST /api/v1/filament/sync/reset-links'],
    summarize: ({ confirm_instance, expect_kept }) =>
      expect_kept
        ? `Keep the Bambuddy links of instance ${confirm_instance} if the configured Bambuddy is the same one`
        : `Delete the Bambuddy links of instance ${confirm_instance}`,
    handler: async ({ confirm_instance, expect_kept }, { backend }) =>
      json(
        await ok(
          backend.POST('/api/v1/filament/sync/reset-links', { body: { confirm_instance, expect_kept } }),
          'reset the Bambuddy links',
        ),
      ),
  }),

  defineTool({
    name: 'filament_spool_add_event',
    label: 'Record a weighing, drying or counter reset',
    description:
      'Record on a spool a weighing (`kind: weighed`, `grams` = the filament left, without the empty spool; ' +
      '`grams_left` starts again from it) or a drying (`kind: dried`, `temp_c`, `hours`). A drying that leaves ' +
      "out `temp_c` or `hours` records the spool's `drying_defaults` (filament_spool_get: its own drying values, else its " +
      "type's, else its subtype's, else its material's, else the Settings default); `null` records none. " +
      "`kind: consumed_reset` (no grams, temp_c or hours) starts the spool's used counter (`consumed_g`) again from 0 g; the " +
      'grams left stay. Only what the user says. Writes ScadBuddy only; a reset reaches Bambuddy at the next sync when weights ' +
      'sync to it. `reading_g` (a weighing only, instead of `grams`) is the scale reading with the spool: the filament ' +
      "is the reading less the spool's empty weight, and the answer carries `insert_weight` (#7280). The event keeps the " +
      'breakdown in its `data` (#7682): `reading_g`, `empty_g`, `empty_source`, `empty_basis`, `empty_name`, `expected_g` (what the ' +
      'ledger expected just before it) and `drift_g` (the filament less what was expected; negative means the scale found less ' +
      'than the prints accounted for). With `reading_g`, the ' +
      'tool first reads the offer. There is an offer when the spool is new and unused, the reading is above its label ' +
      'weight, and the derived weight (reading less label weight) is at most the label weight. `insert_weight.offer` says ' +
      "what the insert's empty weight would become (`derived_g`, `new_empty_weight_g`, `current_empty_weight_g`, " +
      '`current_basis`, `sample_count`). When there is an offer and `accept_insert_weight` is left out, the tool books ' +
      'nothing (`event: null`): tell the person the numbers and that makers overfill by about 10-30 g, so the estimate is ' +
      "slightly heavy, and, when `current_basis` is `person` and `placeholder` is false, that the weight a person set " +
      'is replaced; then call again with the same `reading_g` and `accept_insert_weight` true or false. With `true`, ' +
      "also pass `new_empty_weight_g`: that first answer's `insert_weight.offer.new_empty_weight_g`, the weight the " +
      'person approved. ' +
      '`checked_by_default` is advice only: pass `true` only when the user says to take it. `true` changes the insert in ' +
      'ScadBuddy only and runs before the weighing, so the weighing uses the new empty weight; `false` books with the ' +
      'current empty weight. With no offer, the weighing is booked at once, and `true` is refused with nothing booked. ' +
      'When the mean moved after the person saw the offer (another spool of the insert was accepted or deleted), a ' +
      '`true` is refused (`insert_weight_changed`) with nothing booked: call again without `accept_insert_weight` and ' +
      'tell the person the new numbers. A spool weighed into a mean of several readings can end a few grams off its label weight, ' +
      'so it gets no later offer (`not_full`). ' +
      "With `empty: true` (#7300) the spool's filament is used up and the reading is its empty spool and insert: the " +
      "offer's `kind` is `empty_spool`, its `derived_g` the reading, and accepting makes the insert's weight the mean of " +
      "its empty spools' readings, basis `weighed_empty`. It needs no label weight and no unused spool; a reading above " +
      'the label weight, or above 1000 g, is `derived_too_heavy`, which the tool refuses with nothing booked: the spool ' +
      'still holds filament. An archived spool may be weighed empty. The weighing books 0 g of filament, with no reading, ' +
      'whether the offer is taken or not. Pass `empty` only when the user says the spool is empty. An empty ' +
      "spool's weighing is the better number, so its offer is checked by default over a derived weight. " +
      'A new spool read under its label weight (#7683): the check answers `reason: below_label` with `shortfall_g`, ' +
      '`resolutions` (`tared`: the scale was tared on the empty spool, the filament is the reading; `short`: the spool ' +
      'holds less than its label, the filament is the reading less the empty weight and the spool stops being added ' +
      "full; `label_wrong`: the same filament, and the spool's own label weight becomes it, `new_label_weight_g`), " +
      'each with its `filament_g`, and `default`. With no `resolution` the tool books nothing (`event: null`, ' +
      '`below_label`): tell the person the shortfall and the readings offered with their numbers, then call again with ' +
      'the same `reading_g` and the `resolution` the person chose. Pass `resolution` only when the user chose it; a ' +
      'resolution the check does not offer is refused (422 `no_below_label`) with nothing booked.',
    input: z.object({
      spool_id: z.string().uuid(),
      kind: z.enum(['weighed', 'dried', 'consumed_reset']),
      source: z.enum(['person', 'scale']).default('person'),
      grams: z.number().min(0).optional(),
      reading_g: z.number().positive().max(100000).optional().describe('Scale reading with the spool, in grams (weighed only)'),
      accept_insert_weight: z.boolean().optional().describe("After an offer: true takes its empty weight for the insert, false declines it (needs reading_g)"),
      empty: z
        .boolean()
        .optional()
        .describe("The spool's filament is used up: reading_g is its empty spool and insert (needs reading_g; only when the user says so)"),
      new_empty_weight_g: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("With accept_insert_weight true: the offer's new_empty_weight_g from the first call, the weight the person approved"),
      resolution: z
        .enum(['tared', 'short', 'label_wrong'])
        .optional()
        .describe("After a `below_label` answer: how the reading under the label is read, the person's choice (needs reading_g, no grams)"),
      temp_c: z.number().int().min(0).nullable().optional().describe("Left out: the spool's drying default"),
      hours: z.string().nullable().optional().describe("A decimal, e.g. `8`; left out: the spool's drying default"),
      note: z.string().optional(),
    }),
    risk: 'write',
    source: SOURCE,
    routes: [
      'POST /api/v1/filament/spools/{spool_id}/events',
      'GET /api/v1/filament/spools/{spool_id}/insert-weight-offer',
      'POST /api/v1/filament/spools/{spool_id}/insert-weight',
    ],
    summarize: ({ spool_id, kind, grams, reading_g, accept_insert_weight, resolution, empty }) =>
      kind === 'weighed'
        ? reading_g !== undefined
          ? accept_insert_weight === undefined && resolution === undefined
            ? // #7451-2: with an offer, or a reading under the label, this call books nothing; otherwise it books the weighing.
              `Check, or record, a reading of ${reading_g} g on spool ${spool_id}`
            : `Record a reading of ${reading_g} g on ${empty ? 'empty ' : ''}spool ${spool_id}${accept_insert_weight ? ' and take its insert weight' : ''}${resolution ? ` (${resolution})` : ''}`
          : `Record ${grams ?? '?'} g on spool ${spool_id}`
        : kind === 'consumed_reset'
          ? `Reset the used counter of spool ${spool_id}`
          : `Record a drying of spool ${spool_id}`,
    handler: async ({ spool_id, reading_g, accept_insert_weight, new_empty_weight_g, resolution, empty, ...body }, { backend }) => {
      const path = { spool_id }
      // #7450-2: an accept names the weight the person approved, so a mean that moved after the offer is refused.
      if (accept_insert_weight && new_empty_weight_g === undefined) {
        throw new ToolError("accept_insert_weight true needs new_empty_weight_g: the first call's offer.new_empty_weight_g")
      }
      if (!accept_insert_weight && new_empty_weight_g !== undefined) throw new ToolError('new_empty_weight_g is only for accept_insert_weight true')
      if (reading_g === undefined) {
        if (accept_insert_weight) throw new ToolError('accept_insert_weight needs reading_g')
        if (resolution) throw new ToolError('resolution needs reading_g')
        if (empty) throw new ToolError('empty needs reading_g')
        return json(
          await ok(
            backend.POST('/api/v1/filament/spools/{spool_id}/events', { params: { path }, body }),
            `record on spool ${spool_id}`,
          ),
        )
      }
      if (body.kind !== 'weighed') throw new ToolError('reading_g is for a weighing (kind: weighed)')
      if (body.grams !== undefined) throw new ToolError('give reading_g or grams, not both')
      if (resolution) {
        if (accept_insert_weight) throw new ToolError('a resolution and accept_insert_weight never meet on one reading')
        if (empty) throw new ToolError('a resolution is for a new spool, not an empty one')
        const event = await ok(
          backend.POST('/api/v1/filament/spools/{spool_id}/events', {
            params: { path },
            body: { ...body, reading_g, resolution },
          }),
          `record on spool ${spool_id}`,
        )
        return json({ event, filament_g: event.grams_after, insert_weight: null, insert_weight_accepted: null })
      }
      const check = await ok(
        backend.GET('/api/v1/filament/spools/{spool_id}/insert-weight-offer', {
          params: { path, query: empty ? { reading_g, empty } : { reading_g } },
        }),
        `check the insert weight of spool ${spool_id}`,
      )
      if (empty && check.reason === 'derived_too_heavy') {
        throw new ToolError(
          'the reading is too heavy for an empty spool (derived_too_heavy): it still holds filament; nothing was booked',
        )
      }
      if (check.reason === 'below_label') {
        return json({
          event: null,
          filament_g: null,
          below_label: check,
          next:
            'Nothing was booked. Tell the person the shortfall and the readings offered with their numbers, then ' +
            'call again with the same reading_g and the resolution the person chose.',
        })
      }
      if (check.offer && accept_insert_weight === undefined) {
        return json({
          event: null,
          filament_g: null,
          insert_weight: check,
          insert_weight_accepted: null,
          next:
            'Nothing was booked. Tell the person the offer, then call again with the same reading_g and ' +
            'accept_insert_weight true or false.',
        })
      }
      let filament_g = check.filament_g
      let accepted: components['schemas']['InsertWeightAccepted'] | null = null
      if (accept_insert_weight) {
        if (!check.offer) throw new ToolError(`no insert weight offer: ${check.reason ?? 'none'}; nothing was booked`)
        accepted = await ok(
          backend.POST('/api/v1/filament/spools/{spool_id}/insert-weight', {
            params: { path },
            // #7450-2: a mean that moved after the person saw the offer is a 409 `insert_weight_changed`.
            body: { reading_g, new_empty_weight_g: new_empty_weight_g!, ...(empty ? { empty } : {}) },
          }),
          `take the insert weight of spool ${spool_id}`,
        )
        filament_g = accepted.filament_g
      }
      // #7300: the reading of an empty spool leaves no filament; it goes to the insert weight only, never to the event.
      if (empty) filament_g = 0
      if (filament_g === null) throw new ToolError('no empty weight known for this spool; pass grams')
      const event = await ok(
        backend.POST('/api/v1/filament/spools/{spool_id}/events', {
          params: { path },
          body: empty ? { ...body, grams: 0 } : { ...body, reading_g, grams: filament_g },
        }),
        accepted
          ? `record on spool ${spool_id} (the insert's empty weight was already set; a retry with the same reading is safe)`
          : `record on spool ${spool_id}`,
      )
      return json({ event, filament_g, insert_weight: check, insert_weight_accepted: accepted })
    },
  }),

  defineTool({
    name: 'filament_spools_reset_consumed',
    label: 'Reset the used counter of spools',
    description:
      'Start the used counter (`consumed_g`) of 1 to 500 spools again from 0 g, as Bambuddy\'s "reset consumed" does (#7149). ' +
      'The grams left, the lifetime use and the cost stay. Answers `reset` (how many) and `not_found` (ids with no spool). ' +
      'Writes ScadBuddy; a linked spool has its Bambuddy counter reset at the next sync when weights sync to Bambuddy.',
    input: z.object({ spool_ids: z.array(z.string().uuid()).min(1).max(500) }),
    risk: 'write',
    source: SOURCE,
    routes: ['POST /api/v1/filament/spools/reset-consumed'],
    summarize: ({ spool_ids }) => `Reset the used counter of ${spool_ids.length} ${spool_ids.length === 1 ? 'spool' : 'spools'}`,
    handler: async (body, { backend }) =>
      json(await ok(backend.POST('/api/v1/filament/spools/reset-consumed', { body }), 'reset the used counters')),
  }),

  defineTool({
    name: 'filament_spools_bulk_update',
    label: 'Edit several spools at once',
    description:
      'Set the same `patch` on 1 to 500 spools in one request (#7151): any field filament_spool_upsert edits but ' +
      '`archived` (use filament_spools_bulk_archive). `null` on an override clears it. All or none: when one spool ' +
      'refuses the patch, nothing changes and the error names that spool by its number. Each changed spool gets its ' +
      'own `edited` ledger event; a resend changes nothing more. Answers `changed`, `unchanged` (already had the values) and `not_found` (ids with no spool). ' +
      'Only what the user says. Writes ScadBuddy only.',
    input: z.object({
      spool_ids: z.array(z.string().uuid()).min(1).max(500),
      patch: z.record(z.string(), z.unknown()).describe('The spool fields to set on each spool'),
    }),
    risk: 'write',
    source: SOURCE,
    routes: ['POST /api/v1/filament/spools/bulk-update'],
    summarize: ({ spool_ids, patch }) =>
      `Set ${Object.keys(patch).join(', ') || 'nothing'} on ${spool_ids.length} ${spool_ids.length === 1 ? 'spool' : 'spools'}`,
    handler: async ({ spool_ids, patch }, { backend }) =>
      json(
        await ok(
          backend.POST('/api/v1/filament/spools/bulk-update', { body: { spool_ids, patch } as SpoolBulkUpdate }),
          'edit the spools',
        ),
      ),
  }),

  defineTool({
    name: 'filament_spools_bulk_archive',
    label: 'Archive or restore several spools',
    description:
      '`archived: true` takes 1 to 500 spools off the lists in one request; `false` puts them back (#7151). Each spool ' +
      'changed gets its own ledger event, and an archived one loses its open tag binding, as filament_spool_archive does. ' +
      'Answers `changed`, `unchanged` (already so) and `not_found` (ids with no spool). A restore of a spool whose place ' +
      'is a dry box that another spool holds is a 409 `box_full` naming it (`occupant_id`), and none is changed; tell the ' +
      'user. `unplaced: true` (restore only, #8707) is for spools you link to a tray next (link_tray_spool): each spool ' +
      'restored leaves its old place first, so a full dry box refuses none; its home stays. Only what the user says. Writes ' +
      "ScadBuddy; with tag sync on (filament_sync.tags), an archived spool's tag is then cleared in Bambuddy.",
    input: z.object({
      spool_ids: z.array(z.string().uuid()).min(1).max(500),
      archived: z.boolean().default(true),
      unplaced: z.boolean().default(false),
    }),
    risk: 'write',
    source: SOURCE,
    routes: ['POST /api/v1/filament/spools/bulk-archive', 'POST /api/v1/filament/spools/bulk-restore'],
    summarize: ({ spool_ids, archived }) =>
      `${archived ? 'Archive' : 'Restore'} ${spool_ids.length} ${spool_ids.length === 1 ? 'spool' : 'spools'}`,
    handler: async ({ spool_ids, archived, unplaced }, { backend }) =>
      json(
        await ok(
          archived
            ? backend.POST('/api/v1/filament/spools/bulk-archive', { body: { spool_ids } })
            : backend.POST('/api/v1/filament/spools/bulk-restore', { body: { spool_ids, ...(unplaced ? { unplaced } : {}) } }),
          `${archived ? 'archive' : 'restore'} the spools`,
        ),
      ),
  }),

  defineTool({
    name: 'filament_location_list',
    label: 'List filament locations',
    description:
      'The places spools sit in (room, shelf, bin, dry box, AMS tray), nested under their parents, each level by ' +
      'sort order then name. Each has `spool_count` (unarchived spools in it) and `children`. Archived places only ' +
      'with `include_archived`.',
    input: z.object({ include_archived: z.boolean().default(false) }),
    risk: 'read',
    source: SOURCE,
    routes: ['GET /api/v1/filament/locations'],
    handler: async ({ include_archived }, { backend }) =>
      json(
        await ok(
          backend.GET('/api/v1/filament/locations', { params: { query: { include_archived } } }),
          'list the filament locations',
        ),
      ),
  }),

  defineTool({
    name: 'filament_code_resolve',
    label: 'Resolve a label code',
    description:
      'What a typed label code names: `L-12` is a place, `S-142` a spool, `T-4` a spool type, `I-9` an item, `K-3` an item kind, `U-2` an inventory unit (the unit of a spool answers the `S-` code of that spool). Any case, with or without the dash. ' +
      'Returns the kind, the id, the name and `archived`; an archived thing still resolves. 404 `code_unknown` ' +
      'for a code that names nothing.',
    input: z.object({ code: z.string().min(1).describe('A label code, such as `L-12` or `s142`') }),
    risk: 'read',
    source: SOURCE,
    routes: ['GET /api/v1/codes/{code}'],
    handler: async ({ code }, { backend }) =>
      json(await ok(backend.GET('/api/v1/codes/{code}', { params: { path: { code } } }), `resolve code ${code}`)),
  }),

  defineTool({
    name: 'filament_label_draft',
    label: 'Draft a spool from its label',
    description:
      "Make a spool draft from a photo of a spool's label (#8069). Read the label in the photo yourself, and give what it " +
      'says: `brand`, `material`, `variant` (Basic, Matte, Silk), `colour_name`, `rgba` (a hex the label prints), ' +
      "`weight_g` (the filament's net weight), `diameter_mm` and the temperatures. Leave out what the label does not say; " +
      'do not guess. To read a QR code or a barcode on the label, give the photo as `workspace_path` with its ' +
      '`workspace_sha256`: ScadBuddy decodes it and keeps the photo as a scan. A photo sent in the chat is not in your ' +
      "workspace: ask the person to add it in the panel's Files, or give the text of a code you can read as `codes`. " +
      "A code's JSON (OpenSpool's, for example) takes the place of the text you read; a URL is answered as it is and is " +
      'not opened. ScadBuddy matches each name to the filament catalog with a fuzzy match, and finds a spool type by its ' +
      'colour. The answer: `draft` (the spool, as `fields` of filament_spool_upsert; null when no material matched), ' +
      "`matches` (each name's row, its `score` from 0 to 1, and `others` to choose from), `existing` (the spool that a " +
      'ScadBuddy code on the label names: it is in the inventory already), `codes`, `unmatched` (names no row matched) ' +
      'and `scan_id`. When `matches.type` is not `exact` and lists `others`, the label fits those spool types too: ' +
      'show them with the draft and ask which one it is. A second call with the same photo within five minutes of the first answers the same `scan_id`. ' +
      'This tool never makes a spool. Show the draft to the person and ask them to confirm it ' +
      '(AskUserQuestion when you have it). Make the spool with filament_spool_upsert only after they say yes, with any ' +
      'change they ask for. Writes ScadBuddy only: a photo is kept as a scan.',
    input: z.object({
      brand: z.string().trim().min(1).max(128).optional().describe('The maker, as the label prints it'),
      material: z.string().trim().min(1).max(128).optional().describe('e.g. "PLA", "PETG-CF", "PLA Basic"'),
      variant: z.string().trim().min(1).max(128).optional().describe('The subtype: "Basic", "Matte", "Silk"'),
      colour_name: z.string().trim().min(1).max(128).optional(),
      rgba: z.string().trim().min(1).max(32).optional().describe('A hex colour the label prints, "#RRGGBB"'),
      weight_g: z.number().positive().max(100_000).optional().describe("The filament's net weight in grams"),
      diameter_mm: z.number().positive().max(100).optional(),
      nozzle_temp_min: z.number().min(0).max(1000).optional(),
      nozzle_temp_max: z.number().min(0).max(1000).optional(),
      bed_temp_min: z.number().min(0).max(1000).optional(),
      bed_temp_max: z.number().min(0).max(1000).optional(),
      drying_temp_c: z.number().min(0).max(1000).optional(),
      drying_hours: z.number().min(0).max(1000).optional(),
      codes: z.array(z.string().min(1).max(4096)).max(16).optional().describe('The text of codes on the label, read elsewhere'),
      workspace_path: workspacePathInput.optional().describe("The label's photo in your workspace, for its codes"),
      workspace_sha256: workspaceShaInput.optional(),
    }),
    risk: 'write',
    source: SOURCE,
    // Go's routes (`POST /api/v1/scan/images`, `POST /api/v1/scan/label-drafts`), which Python's OpenAPI lacks.
    routes: [],
    summarize: ({ brand, material, colour_name, workspace_path }) =>
      `Draft a spool from its label: ${[brand, material, colour_name].filter(Boolean).join(' ') || 'its codes'}` +
      (workspace_path ? ` (photo ${workspace_path})` : ''),
    handler: async ({ codes, workspace_path, workspace_sha256, ...label }, ctx) => {
      if ((workspace_path === undefined) !== (workspace_sha256 === undefined)) {
        throw new ToolError('`workspace_path` and `workspace_sha256` go together: give both, or neither')
      }
      const client = labelDraftClient(ctx.backend)
      let key: string | undefined
      if (workspace_path !== undefined && workspace_sha256 !== undefined) {
        const info = await workspaceFile(ctx, { path: workspace_path, sha256: workspace_sha256 }, 'filament_label_draft')
        const stored = await scanOk(client.POST('/api/v1/scan/images', { body: {}, ...rawUploadInit(ctx, info) }), `send the photo ${info.path}`)
        key = stored.key
      }
      const body = { label, ...(codes === undefined ? {} : { codes }), ...(key === undefined ? {} : { key }) }
      return json(await scanOk(client.POST('/api/v1/scan/label-drafts', { body }), 'draft a spool from its label'))
    },
  }),

  defineTool({
    name: 'filament_location_get',
    label: 'Get a filament location',
    description:
      'One place with its code, its path, its children and its spools. 404 for no such place. ' +
      '`location_id` is a place `id` from filament_location_list.',
    input: z.object({ location_id: z.string().uuid() }),
    risk: 'read',
    source: SOURCE,
    routes: ['GET /api/v1/filament/locations/{location_id}'],
    handler: async ({ location_id }, { backend }) =>
      json(
        await ok(
          backend.GET('/api/v1/filament/locations/{location_id}', { params: { path: { location_id } } }),
          `get location ${location_id}`,
        ),
      ),
  }),

  defineTool({
    name: 'filament_printer_labels',
    label: 'List printer label codes',
    description:
      "The label of each printer's own place, each AMS unit with its slots, and the external holder, each with its " +
      '`code`, `name` and `depth` (0 printer, 1 unit or external holder, 2 slot), and the `base_url` a QR opens. ' +
      '`printer_ids` limits it; omit for every printer. It may create the printer\'s own place and the place of each ' +
      'AMS unit, slot and external holder the printer\'s latest report lists. That is derived data: capture makes ' +
      'the same places (the printer\'s own once it has an AMS unit or holder place, a slot\'s when a spool loads there), so this ' +
      'tool is `read` tier. `no_report` names the printers with no report that lists a unit or a holder: their ' +
      'empty slots get labels only once a spool has been loaded. 409 `no_printer_kind` when no location kind is ' +
      'marked as a printer.',
    input: z.object({ printer_ids: z.array(z.string().uuid()).optional() }),
    risk: 'read',
    source: SOURCE,
    routes: ['POST /api/v1/filament/printer-labels'],
    handler: async ({ printer_ids }, { backend }) =>
      json(
        await ok(
          backend.POST('/api/v1/filament/printer-labels', { body: { printer_ids: printer_ids ?? null } }),
          'list the printer labels',
        ),
      ),
  }),

  defineTool({
    name: 'filament_unknown_trays',
    label: 'List unknown trays',
    description:
      'The loaded trays that no spool is linked to (#7143). A row is one tray: its `id`, printer, `slot`, place, ' +
      '`material`, `colour_rgba`, `remain_pct` and `seen_at`. `candidates` are the spools that may be in it, ranked ' +
      'by ScadBuddy: spools with no place first, then the same material, then the nearest colour. Each has its ' +
      '`empty_weight_g`, the empty spool that a `reading_g` is taken off (null when ScadBuddy knows none). ' +
      '`made_from_tags` lists the spools that capture made from RFID tags in the last 24 hours. ScadBuddy refuses a ' +
      'print to a printer that has a row here (422 `unknown_spool_loaded`). To fix a row, ask the user which spool is ' +
      "in the tray, then call filament_unknown_tray_resolve with this row's `seen_at` as it is. An empty `material` " +
      '(`material_reported` false) means that the printer reported no material: the tray is loaded, but nobody ' +
      'set its type on the printer (#8661).',
    input: z.object({}),
    risk: 'read',
    source: SOURCE,
    routes: [],
    handler: async (_input, { backend }) => {
      const listed = await ok(unknownTrayClient(backend).GET('/api/v1/filament/unknown-trays'), 'list the unknown trays')
      return json({ ...listed, trays: listed.trays.map((tray) => ({ ...tray, material_reported: Boolean(tray.material) })) })
    },
  }),

  defineTool({
    name: 'filament_unknown_tray_resolve',
    label: 'Link a spool to an unknown tray',
    description:
      'Link a spool to an unknown tray (#7143). Give `tray_id` (filament_unknown_trays `id`), exactly one of ' +
      "`spool_id` and `code` (a label code such as `S-12`), exactly one of `reading_g` (the scale's reading of the " +
      'whole spool, as it goes into the AMS: the server takes off the spool\'s empty weight, its insert\'s, else its ' +
      "type's) and `net_weight_g` (the filament left, when the user gives that number), each more than 0 and at most " +
      "100000, and `seen_at` (the row's `seen_at`, as listed, never changed). Send `reading_g` for a weighing. It answers " +
      '`{id, number, code, location_id, configure}`. After the link, ScadBuddy sends the slot the spool\'s preset, ' +
      'material, colour and temperatures over the LAN; `configure.outcome` is `sent`, `unconfirmed` (the printer did ' +
      'not confirm it), `pending`, or `skipped` with a `code` and a `detail`: the spool is linked, but the slot is ' +
      'not set up, so tell the user why. 409 `tray_changed`: the tray changed after the list; read the list again. ' +
      '404 `code_unknown`: no spool has that code. 409 `spool_archived`. 409 `no_ams_kind`: no location kind is ' +
      'marked AMS. 404 `spool_missing`: the spool was archived or deleted while it linked. 409 `tag_clash`: the tag ' +
      'on the tray is on another spool. 422 `no_empty_weight`: the spool has no empty weight to take off the reading; ' +
      'ask the user whether the number is the filament left (send it as `net_weight_g`) or to set the empty weight ' +
      "first (filament_spool_upsert with an `insert_type_id`). 422 `reading_below_empty`: the reading is under the " +
      "spool's empty weight; ask the user to weigh the whole spool. 422 `invalid_input`: the body is not valid. " +
      '503 `resolve_pending`: the link ' +
      'did not answer in time and may still finish; read the list before you send it again. 503 ' +
      '`writes_not_configured`: this server has no Temporal for the link. A 404 with no `code`: the server does not ' +
      'serve the unknown-spool area yet. Use only what the user says: never pick a candidate yourself. It ' +
      'sends commands to the printer, so a person approves it first.',
    input: z.object({
      tray_id: z.string().uuid(),
      spool_id: z.string().uuid().optional(),
      code: z.string().min(1).optional(),
      reading_g: z.number().positive().max(100000).optional(),
      net_weight_g: z.number().positive().max(100000).optional(),
      seen_at: z.string().min(1),
    }),
    risk: 'outward',
    source: SOURCE,
    routes: [],
    summarize: ({ tray_id, spool_id, code }) => `Link spool ${code ?? spool_id} to unknown tray ${tray_id}`,
    handler: async ({ tray_id, spool_id, code, reading_g, net_weight_g, seen_at }, { backend }) => {
      if ((spool_id === undefined) === (code === undefined)) throw new ToolError('give exactly one of spool_id and code')
      if ((reading_g === undefined) === (net_weight_g === undefined)) throw new ToolError('give exactly one of reading_g and net_weight_g')
      const spool = spool_id !== undefined ? { spool_id } : { code: code as string }
      const weight = reading_g !== undefined ? { reading_g } : { net_weight_g: net_weight_g as number }
      const body = { ...spool, ...weight, seen_at }
      return json(
        await resolveOk(
          unknownTrayClient(backend).POST('/api/v1/filament/unknown-trays/{tray_id}/resolve', {
            params: { path: { tray_id } },
            body,
          }),
          `link a spool to unknown tray ${tray_id}`,
        ),
      )
    },
  }),

  defineTool({
    name: 'filament_label_templates',
    label: 'List label templates',
    description:
      'The label sizes the Labels page offers (#7157): each template\'s `id`, `name`, `width_mm`, `height_mm` and, ' +
      'for a sheet of labels, its `sheet` (page, columns, rows, margins and gaps); `custom`, the bounds of a custom ' +
      'size; `saved`, the sheets that filament_label_sheet_upsert saved (`id`, `name`, `layout`). With none chosen ' +
      'the labels are `roll_50x25`. The chosen one is the setting `filament_label_template` (get_settings). A ' +
      'saved sheet is chosen as `{template: "saved", sheet_id}`.',
    input: z.object({}),
    risk: 'read',
    source: SOURCE,
    routes: ['GET /api/v1/filament/label-templates'],
    handler: async (_input, { backend }) =>
      json(await ok(backend.GET('/api/v1/filament/label-templates'), 'list the label templates')),
  }),

  defineTool({
    name: 'filament_label_sheet_upsert',
    label: 'Save a label sheet',
    description:
      'Save a label sheet (#7216): a named grid of labels on an A4 or Letter page. Without `sheet_id` it adds a ' +
      'sheet. With one (from filament_label_templates `saved`) it replaces that whole sheet. `name` is 1 to 100 ' +
      'characters after the spaces at its ends are removed, and two names may not differ only by case. `layout` has `page` (`a4` or `letter`), `width_mm` ' +
      '(40 to 190), `height_mm` (25 to 190), `cols` (1 to 20), `rows` (1 to 40), `top_mm` and `left_mm` (the page ' +
      'margins, 0 to 190) and `col_gap_mm` and `row_gap_mm` (0 to 190, default 0). 422 when the grid does not fit ' +
      'its page. 409 `label_sheet_name_taken` when the name is in use. 409 `too_many_label_sheets` when 100 sheets ' +
      'are saved. 404 for an unknown `sheet_id`. Only what the user says. Writes ScadBuddy only.',
    input: z.object({
      sheet_id: z.string().uuid().optional().describe('A saved sheet `id`; omit to add'),
      name: z
        .string()
        .transform((v) => v.trim().normalize('NFC'))
        .pipe(z.string().min(1).max(100)),
      layout: z.object({
        page: z.enum(['a4', 'letter']),
        width_mm: z.number().min(40).max(190),
        height_mm: z.number().min(25).max(190),
        cols: z.number().int().min(1).max(20),
        rows: z.number().int().min(1).max(40),
        top_mm: z.number().min(0).max(190),
        left_mm: z.number().min(0).max(190),
        col_gap_mm: z.number().min(0).max(190).optional(),
        row_gap_mm: z.number().min(0).max(190).optional(),
      }),
    }),
    risk: 'write',
    source: SOURCE,
    routes: ['POST /api/v1/filament/label-sheets', 'PUT /api/v1/filament/label-sheets/{sheet_id}'],
    summarize: ({ name }) => `Save label sheet ${name}`,
    handler: async ({ sheet_id, name, layout }, { backend }) => {
      const body = { name, layout: { ...layout, col_gap_mm: layout.col_gap_mm ?? 0, row_gap_mm: layout.row_gap_mm ?? 0 } }
      if (sheet_id === undefined)
        return json(await ok(backend.POST('/api/v1/filament/label-sheets', { body }), 'add a label sheet'))
      return json(
        await ok(
          backend.PUT('/api/v1/filament/label-sheets/{sheet_id}', { params: { path: { sheet_id } }, body }),
          `save label sheet ${sheet_id}`,
        ),
      )
    },
  }),

  defineTool({
    name: 'filament_label_sheet_delete',
    label: 'Delete a label sheet',
    description:
      'Delete a saved label sheet by its `id` (filament_label_templates `saved`). 404 for an unknown id. A label ' +
      'choice that still names the deleted sheet makes the next label print answer 409 `label_sheet_gone`; choose ' +
      'another template then. Only when the user asks. Writes ScadBuddy only.',
    input: z.object({ sheet_id: z.string().uuid() }),
    risk: 'write',
    source: SOURCE,
    routes: ['DELETE /api/v1/filament/label-sheets/{sheet_id}'],
    summarize: ({ sheet_id }) => `Delete label sheet ${sheet_id}`,
    handler: async ({ sheet_id }, { backend }) => {
      await ok(
        backend.DELETE('/api/v1/filament/label-sheets/{sheet_id}', { params: { path: { sheet_id } } }),
        `delete label sheet ${sheet_id}`,
      )
      return json({ deleted: sheet_id })
    },
  }),

  defineTool({
    name: 'filament_location_upsert',
    label: 'Add or edit a filament location',
    description:
      'Add a place (no `location_id`), or edit one: only the `fields` given change, and `null` clears a nullable ' +
      'one. A place needs a `name` and a `kind_id` (filament_catalog_list kind `location-kinds`); `parent_id` puts ' +
      'it under another place. `archived: true` takes a place off the tree and frees its name, `false` puts it back. ' +
      '409 when the name is taken under that parent, or the parent would make the place its own ancestor. A change ' +
      'that makes the place a dry box (capacity 1 and a dry-storage kind) while it holds two spools is a 422 ' +
      '`box_has_many`. Only what ' +
      'the user says. Writes ScadBuddy only.',
    input: z.object({
      location_id: z.string().uuid().optional().describe("A place's `id` from filament_location_list; omit to add"),
      fields: z.record(z.string(), z.unknown()).default({}).describe('The place fields to set'),
      archived: z.boolean().optional(),
    }),
    risk: 'write',
    source: SOURCE,
    routes: ['POST /api/v1/filament/locations', 'PATCH /api/v1/filament/locations/{location_id}'],
    summarize: ({ location_id, fields }) =>
      location_id ? `Edit location ${location_id}` : `Add location ${String(fields['name'] ?? '')}`.trim(),
    handler: async ({ location_id, fields, archived }, { backend }) => {
      if (location_id === undefined) {
        if (archived !== undefined) throw new ToolError('archived needs a location_id')
        return json(await ok(backend.POST('/api/v1/filament/locations', { body: fields as never }), 'add a location'))
      }
      return json(
        await ok(
          backend.PATCH('/api/v1/filament/locations/{location_id}', {
            params: { path: { location_id } },
            body: archived === undefined ? fields : { ...fields, archived },
          }),
          `edit location ${location_id}`,
        ),
      )
    },
  }),

  defineTool({
    name: 'filament_spool_move',
    label: 'Move a spool',
    description:
      'Put a spool in a place (`location_id` from filament_location_list); `null` takes it out of every place. ' +
      "The spool's ledger records the move as `{from, to}`. A spool already there is left as it is. 422 for a place " +
      'that does not exist or is archived. A dry box (a dry-storage place of capacity 1) holds one spool: a box that ' +
      'holds another one is a 409 `box_full` naming that spool (`occupant_id`); tell the user, and do not move that ' +
      'spool unasked. `spool_id` must be the spool the user identified (a tag scan, a spool code such as `S-12`, or a ' +
      'spool they named), never a guess: not even the spool that came out of the tray. When a box holds another spool, ' +
      'ask the user what happened to that one before you move anything: it may be in an AMS slot with no spool linked ' +
      '(filament_unknown_trays), in another place, still in the box, or empty. Move it where the user says, or to ' +
      '`null` when they do not know, and then move the identified spool in. `if_occupied: "replace"` is only for a ' +
      "box's spool that the user says is empty or gone: it archives that spool at 0 g and books its " +
      'grams left as non-print waste, then moves; tell the user that first. `answers` is the unloaded spool whose ' +
      'home-return prompt this answers (filament_spool_list `awaiting_home: true`): its prompt clears, and it keeps no ' +
      'place unless it is `spool_id`; a 422 `not_its_home` when its home is not `location_id`. When the user says that ' +
      'the box stays empty, send the unloaded spool as both `spool_id` and `answers`, with `location_id` `null`. A replace must send ' +
      "`expected_occupant_id`: the occupant you read from the box (filament_location_get's `spools`, or the 409's " +
      '`occupant_id`) and told the user about, never a guess. A box that holds another spool by then is a 409 ' +
      '`box_full` naming it, and nothing is archived. To undo an answer, move each spool back and send the unloaded ' +
      'spool as `reopens`: its prompt opens again. Only what the user says. Writes ScadBuddy only.',
    input: z
      .object({
        spool_id: z.string().uuid(),
        location_id: z.string().uuid().nullable(),
        if_occupied: z.enum(['refuse', 'replace']).optional(),
        answers: z.string().uuid().optional(),
        expected_occupant_id: z.string().uuid().optional(),
        reopens: z.string().uuid().optional(),
      })
      .refine((o) => o.if_occupied !== 'replace' || o.expected_occupant_id !== undefined, {
        message: "a replace must name the box's spool it expects in expected_occupant_id",
        path: ['expected_occupant_id'],
      }),
    risk: 'write',
    source: SOURCE,
    routes: ['POST /api/v1/filament/spools/{spool_id}/move'],
    summarize: ({ spool_id, location_id, if_occupied }) =>
      !location_id
        ? `Take spool ${spool_id} out of its place`
        : if_occupied === 'replace'
          ? `Move spool ${spool_id} to ${location_id}, archiving the spool there`
          : `Move spool ${spool_id} to ${location_id}`,
    handler: async ({ spool_id, location_id, if_occupied, answers, expected_occupant_id, reopens }, { backend }) =>
      json(
        await ok(
          backend.POST('/api/v1/filament/spools/{spool_id}/move', {
            params: { path: { spool_id } },
            body: {
              location_id,
              ...(if_occupied === undefined ? {} : { if_occupied }),
              ...(answers === undefined ? {} : { answers }),
              ...(expected_occupant_id === undefined ? {} : { expected_occupant_id }),
              ...(reopens === undefined ? {} : { reopens }),
            },
          }),
          `move spool ${spool_id}`,
        ),
      ),
  }),

  defineTool({
    name: 'filament_spool_import_preview',
    label: 'Preview a spools CSV import',
    description:
      'What filament_spool_import would do with these CSV rows, and nothing written: create, update or error ' +
      'per line, with `[before, after]` changes. Same rows and cell rules as filament_spool_import.',
    input: z.object({ rows: csvRows }),
    risk: 'read',
    source: SOURCE,
    routes: ['POST /api/v1/filament/spools/import'],
    summarize: ({ rows }) => `Preview a spools import of ${rows.length} rows`,
    handler: async ({ rows }, ctx) =>
      json(
        await ok(
          ctx.backend.POST('/api/v1/filament/spools/import', { body: { rows, dry_run: true } }),
          'preview the spools import',
        ),
      ),
  }),

  defineTool({
    name: 'filament_spool_import',
    label: 'Import spools from CSV rows',
    description:
      'Make or change spools from rows of a spools CSV (cells as text, under the export\'s column names: ' +
      `${CSV_COLUMNS.join(', ')}). A row with a \`number\` changes that spool where a cell differs; an empty cell ` +
      'changes nothing. A row with no `number` makes a spool (it needs a `type` code or a `material`). Material, ' +
      'subtype, brand, category and effect names resolve by key against every name and alias (`dual-color` is ' +
      '`Dual Color`) and are added to their catalog when missing; `insert_type`, `type` ' +
      'and `location` must exist (a location is a move). Derived columns (grams_left, last_used_at, ...) are ' +
      'ignored. It previews first and writes only when no line is an error, all rows at once; to see the ' +
      'preview alone, use filament_spool_import_preview. Only what the user says. Writes ScadBuddy only.',
    input: z.object({ rows: csvRows }),
    risk: 'write',
    source: SOURCE,
    routes: ['POST /api/v1/filament/spools/import'],
    summarize: ({ rows }) => `Import ${rows.length} spool rows`,
    handler: async ({ rows }, ctx) => {
      const preview = await ok(
        ctx.backend.POST('/api/v1/filament/spools/import', { body: { rows, dry_run: true } }),
        'preview the spools import',
      )
      const errors = preview.rows.filter((r) => r.action === 'error')
      if (errors.length > 0) {
        throw new ToolError(
          `Nothing was imported: ${errors.map((r) => `line ${r.line}: ${r.error ?? ''}`).join('; ')}`,
        )
      }
      // One key per call: a re-send after a lost answer gets the first result and writes nothing.
      const headers = { 'Idempotency-Key': idempotencyKey(ctx) }
      return json(
        await ok(
          ctx.backend.POST('/api/v1/filament/spools/import', {
            body: { rows, dry_run: false },
            headers,
          }),
          'import the spools',
        ),
      )
    },
  }),

  defineTool({
    name: 'filament_bambuddy_import',
    label: "Import Bambuddy's spools",
    description:
      "Pull Bambuddy's spools, archived ones too, into ScadBuddy's own inventory once (the spool refresh Schedule also " +
      'does this). A linked spool takes what Bambuddy changed since the last pull, unless ScadBuddy changed that ' +
      'field later. A Bambuddy spool whose tag or record a ScadBuddy spool already holds is linked. Any other ' +
      'becomes a new spool, typed by `material_number`, else by brand, material, subtype, colour and label weight, ' +
      'else left needing a type. An archived ScadBuddy spool is never restored or changed (listed as `archived`). ' +
      'A Bambuddy spool Bambuddy archived before any pull linked it becomes an archived spool with its usage, counted ' +
      'in `created` and `archived_created`. When the usage rows cannot be read, such a spool is not made yet ' +
      '(`archived_deferred`, with its Bambuddy id); a later pull makes it. ' +
      'Returns the counts and ids created, linked, updated, still needing a type and archived, and the Bambuddy ' +
      'rows it could not read (`invalid`) or pull (`failed_bb_ids`). Also: `rfid_duplicates` (Bambuddy spools made ' +
      'for a tag a linked spool holds, left alone), `catalog_failed` and `catalog_skipped` (Bambuddy\'s spool ' +
      'catalog), `names_skipped` (catalog names with no letter or digit, left out), and `usage_booked` and ' +
      '`usage_unlinked` (Bambuddy usage rows booked, and the rows of an unlinked spool later than the last ' +
      "read an earlier pull booked whole; a failed body's rows are counted again). " +
      '409 when no Bambuddy is configured, or when the Bambuddy URL changed during the import (import again). ' +
      '503 `import_unfinished` when the print worker did not finish in time: it may still be running, so check the spools before ' +
      'importing again. 502 when ScadBuddy refused what the worker read (importing again gets the same answer). ' +
      "ScadBuddy's print worker reads Bambuddy; this writes ScadBuddy only.",
    input: z.object({}),
    risk: 'write',
    source: SOURCE,
    routes: ['POST /api/v1/filament/bambuddy/import'],
    summarize: () => "Import Bambuddy's spools",
    handler: async (_input, { backend }) =>
      json(await ok(backend.POST('/api/v1/filament/bambuddy/import'), "import Bambuddy's spools")),
  }),

  defineTool({
    name: 'filament_bambuddy_presets_import',
    label: "Import Bambuddy's presets",
    description:
      "Bring Bambuddy's filament local presets into ScadBuddy's own presets once, whatever `filament_sync.presets` " +
      "says (the spool refresh Schedule's pull does this only while it is `bb_to_sb` or `two_way`). ScadBuddy reads " +
      "Bambuddy's list of local presets, then each preset it needs. A preset ScadBuddy took from Bambuddy earlier " +
      "(`source` `bambuddy`) that Bambuddy edited since takes Bambuddy's document as a new version. Every spool or type " +
      'preset that still names a Bambuddy local preset id names a ScadBuddy preset (`sb-<id>`) instead: the one already ' +
      "made for that id, else a new one made from Bambuddy's document. Answers `{adopted, updated, unresolved}`: how many " +
      'presets it made, how many took a new version, and how many Bambuddy ids bindings still name, for any cause (for ' +
      'example, Bambuddy no longer holds them, or they are not filament presets; those spools and types need a ScadBuddy preset). 409 when no Bambuddy is configured, and 409 `instance_changed` while ' +
      'the links belong to another Bambuddy (filament_sync_reset_links first). Writes ScadBuddy only, never Bambuddy.',
    input: z.object({}),
    risk: 'write',
    source: SOURCE,
    routes: ['POST /api/v1/filament/presets/bambuddy-import'],
    summarize: () => "Import Bambuddy's filament presets",
    handler: async (_input, { backend }) =>
      json(await ok(backend.POST('/api/v1/filament/presets/bambuddy-import'), "import Bambuddy's presets")),
  }),

  defineTool({
    name: 'filament_preset_list',
    label: 'List filament presets',
    description:
      "ScadBuddy's own filament presets (#7204). A row is one preset: `id`, `ref` (`sb-<id>`), `name`, `source`, " +
      '`version`, `type_id`, `printer_model`, `nozzle_diameter`, `filament_type`, `mirror`, and how many types and ' +
      'spools use it. `source` says where the preset came from: `3dfp` (fetched from 3dfilamentprofiles.com), ' +
      '`bambuddy` (taken from Bambuddy) or `manual` (made in ScadBuddy). Only a `manual` preset can be edited. ' +
      '`mirror` is the state of its copy in Bambuddy: `sent`, `pending`, `failed` or `bambuddy_owned`. ' +
      'A fork (#9990) also has `base` (the preset it follows, at the base\'s current version), ' +
      '`base_version` (the base\'s version it pins), `own_keys`, `behind`, `changes`, `conflicts` and ' +
      '`changes_error`, as filament_preset_get describes them; on a whole preset `base` is null and `behind` false. ' +
      '`source` and `type_id` limit the list. The order is by name. The tools filament_preset_copy, ' +
      'filament_preset_update, filament_preset_restore, filament_preset_fork, filament_preset_pull, ' +
      'filament_preset_detach, filament_preset_rebase and filament_preset_mirror write them. Writes nothing.',
    input: z.object({
      source: z.enum(['3dfp', 'bambuddy', 'manual']).optional(),
      type_id: z.string().uuid().transform((s) => s.toLowerCase()).optional(),
    }),
    risk: 'read',
    source: SOURCE,
    routes: [],
    handler: async ({ source, type_id }, { backend }) =>
      json(
        await presetOk(
          filamentPresetClient(backend).GET('/api/v1/filament/presets', { params: { query: { source, type_id } } }),
          'list the filament presets',
        ),
      ),
  }),

  defineTool({
    name: 'filament_preset_get',
    label: 'Get a filament preset',
    description:
      'One filament preset (#7204), as filament_preset_list shows it, with its `versions` and its `document`: the ' +
      'slicer settings of the current version, as text values. Credentials are never in it. `document` is null when ' +
      'it cannot be read, and `document_error` says why. Each of the `versions` (newest first) has `version`, ' +
      '`sha256`, `made_by`, `made_at`, `commit` (the sha of its commit in the presets repository, null until it is ' +
      'committed) and `message` (the message it was written with; null when it has none, and its commit then says ' +
      'what the write did), and its pin: `base_id` and `base_version` (the base and base version a fork ' +
      'version followed, both null on a whole version) and `pulled` (true when a pull made it). Only a `manual` ' +
      'preset can be edited. ' +
      'A fork (#9990) is a `manual` preset that follows another one, its base: its document is the base\'s at ' +
      'the pinned version, with the keys it sets itself on top. `base` is the base (`id`, `ref`, `name` and ' +
      '`version`, the base\'s current version), `base_version` the base\'s version it pins, and `own_keys` the ' +
      'keys it sets itself (`name` among them). `behind` is true when the base has versions after the pin; ' +
      '`changes` are then the base\'s changes since the pin (each `key`, `before` and `after`), and ' +
      '`conflicts` the changed keys the fork sets itself. `changes` and `conflicts` are empty when it is not ' +
      'behind, and null on a whole preset or when they could not be read (`changes_error` then says why). ' +
      'filament_preset_pull moves the pin to the base\'s current version: pass `base.version` as its ' +
      '`base_version`. A conflict keeps the fork\'s value unless the pull names its key in `take_base`. ' +
      '`base`, `base_version` and `own_keys` are null on a whole preset. `forks` lists the presets that ' +
      'follow this one, each with `id`, `ref`, `name`, `base_version` and `behind`. The history is the ' +
      '`versions`; filament_preset_diff compares any two of them. The tools filament_preset_copy, ' +
      'filament_preset_update, filament_preset_restore, filament_preset_fork, filament_preset_pull, ' +
      'filament_preset_detach, filament_preset_rebase and filament_preset_mirror write them. ' +
      '404 `preset_not_found`. Writes nothing.',
    input: z.object({ preset_id: z.number().int().positive() }),
    risk: 'read',
    source: SOURCE,
    routes: [],
    handler: async ({ preset_id }, { backend }) =>
      json(
        await presetOk(
          filamentPresetClient(backend).GET('/api/v1/filament/presets/{preset_id}', { params: { path: { preset_id } } }),
          `read filament preset ${preset_id}`,
        ),
      ),
  }),

  defineTool({
    name: 'filament_preset_diff',
    label: 'Diff filament preset versions',
    description:
      'The settings that differ between two versions of a filament preset (#7204): `changes`, each with `key`, ' +
      '`before` and `after`. `to_version` is the current version when left out. `from_version` is the one before `to_version` when left out. ' +
      '404 `preset_not_found`. 404 `version_not_found`. Writes nothing.',
    input: z.object({
      preset_id: z.number().int().positive(),
      from_version: z.number().int().positive().optional(),
      to_version: z.number().int().positive().optional(),
    }),
    risk: 'read',
    source: SOURCE,
    routes: [],
    handler: async ({ preset_id, from_version, to_version }, { backend }) =>
      json(
        await presetOk(
          filamentPresetClient(backend).GET('/api/v1/filament/presets/{preset_id}/diff', {
            params: { path: { preset_id }, query: { from_version, to_version } },
          }),
          `diff filament preset ${preset_id}`,
        ),
      ),
  }),

  defineTool({
    name: 'filament_preset_copy',
    label: 'Copy a filament preset',
    description:
      'Copy a filament preset (#7204) as a new `manual` preset named `name` (1 to 200 characters). It is a ' +
      'new preset at version 1 and answers it as filament_preset_get does. While the setting ' +
      '`filament_preset_mirror` is on, it also writes the copy to Bambuddy through the mirror; the `mirror` field ' +
      'says how that went, and filament_preset_mirror sends it again. ' +
      MESSAGE_TEXT +
      ' A repeat of the same call gets the first ' +
      'answer. Problems, each with a `code`: 422 `invalid_input` (the name, the message or the call is not valid), 422 ' +
      '`idempotency_key_reused`, 404 `preset_not_found`, 409 `document_missing` (the store lost the preset ' +
      'document), 503 `writes_not_configured`, and 503 `preset_write_pending` (the write may still run: read the ' +
      'presets before you repeat it). Any other failure is 500. Writes ScadBuddy, and Bambuddy through the mirror. Approved first. A process preset is refused: write it with process_preset_copy.',
    input: z.object({ preset_id: z.number().int().positive(), name: z.string().min(1).max(200), message: presetMessage }),
    risk: 'outward',
    source: SOURCE,
    routes: [],
    summarize: ({ preset_id, name, message }) => `Copy filament preset ${preset_id} as "${name}"${withMessage(message)}`,
    handler: async ({ preset_id, ...body }, ctx) => {
      await filamentDetail(ctx, preset_id, 'process_preset_copy')
      return json(
        await presetOk(
          filamentPresetClient(ctx.backend).POST('/api/v1/filament/presets/{preset_id}/copy', {
            params: { path: { preset_id }, header: { 'Idempotency-Key': idempotencyKey(ctx) } },
            body,
          }),
          `copy filament preset ${preset_id}`,
        ),
      )
    },
  }),

  defineTool({
    name: 'filament_preset_update',
    label: 'Edit a filament preset',
    description:
      'Edit a filament preset (#7204) and make a new version of it. Only a `manual` preset can be updated; copy ' +
      'any other one first with filament_preset_copy. `expected_version` is the `version` you read; a newer one ' +
      'is refused 409 `version_moved` with `current_version`, and nothing is written. `name` renames it (1 to ' +
      '200 characters). `set` gives settings by key; a value is a string or a list of strings. `unset` lists the ' +
      'keys to remove. A process value (a Bambu Studio process key, applied per part, #9992) is the key ' +
      '`process_overrides.<key>`, for example `process_overrides.outer_wall_speed`; a bare `process_overrides` is ' +
      'refused 422 `key_refused`. A key matches `^[A-Za-z0-9_.-]{1,128}$`. `set` and `unset` hold at most 500 keys together. ' +
      'An edit needs a `name`, a `set` or an `unset`. `name` and credential keys are refused as keys. ' +
      'On a fork, a `set` key becomes one the fork sets itself, and an `unset` of such a key gives it the ' +
      "base's value again; an `unset` of a key the fork does not set is refused 422 `key_inherited` (with the " +
      '`key`): detach the fork first to remove it. ' +
      MESSAGE_TEXT +
      ' The ' +
      'answer is `changed` (false when the edit changes nothing, so no version is made) and the `preset`. While ' +
      'the setting `filament_preset_mirror` is on, it also writes the new version to Bambuddy through the mirror; ' +
      'filament_preset_mirror sends it again. Problems, each with a `code`: 409 `not_manual` (the preset is not ' +
      'manual: copy it first), 409 `version_moved`, 422 `key_refused` (with the `key`), 422 `key_inherited`, 422 `invalid_input`, 422 ' +
      '`idempotency_key_reused`, 404 `preset_not_found`, 409 `document_missing`, 503 `writes_not_configured`, and ' +
      '503 `preset_write_pending` (the write may still run: read the preset before you repeat it). Any other ' +
      'failure is 500. Writes ScadBuddy, and Bambuddy through the mirror. Approved first. A process preset is refused: write it with process_preset_update.',
    input: z.object({
      preset_id: z.number().int().positive(),
      expected_version: z.number().int().positive(),
      name: z.string().min(1).max(200).optional(),
      set: z.record(z.string(), z.union([z.string(), z.array(z.string())])).optional(),
      unset: z.array(z.string()).optional(),
      message: presetMessage,
    }),
    risk: 'outward',
    source: SOURCE,
    routes: [],
    summarize: ({ preset_id, expected_version, message }) =>
      `Edit filament preset ${preset_id} (from version ${expected_version})${withMessage(message)}`,
    handler: async ({ preset_id, ...body }, ctx) => {
      await filamentDetail(ctx, preset_id, 'process_preset_update')
      return json(
        await presetOk(
          filamentPresetClient(ctx.backend).PATCH('/api/v1/filament/presets/{preset_id}', {
            params: { path: { preset_id }, header: { 'Idempotency-Key': idempotencyKey(ctx) } },
            body,
          }),
          `edit filament preset ${preset_id}`,
        ),
      )
    },
  }),

  defineTool({
    name: 'filament_preset_restore',
    label: 'Restore a filament preset version',
    description:
      'Restore an earlier version of a filament preset (#9989): its document becomes the preset\'s next version, ' +
      'and its name the preset\'s when it has one. Only a `manual` preset can be restored; copy any other one ' +
      'first with filament_preset_copy. `version` is the version to restore, from the `versions` that ' +
      'filament_preset_get lists. `expected_version` is the `version` you read; a newer one is refused 409 ' +
      '`version_moved` with `current_version`, and nothing is written. ' +
      '`message` is the commit message of the version it makes ' + MESSAGE_RULE + '; without one it is `Restore sb-<id> to version <n>`. The answer is `changed` (false when the preset already holds that document, so no version is made) and ' +
      'the `preset`. While the setting `filament_preset_mirror` is on, it also writes the new version to ' +
      'Bambuddy through the mirror; filament_preset_mirror sends it again. A repeat of the same call gets the ' +
      'first answer. Problems, each with a `code`: 409 `not_manual` (the preset is not manual: copy it first), ' +
      '409 `version_moved`, 404 `version_not_found` (the preset has no such version), 404 `preset_not_found`, ' +
      '409 `cycle` and 409 `depth_exceeded` (the version\'s pin would make the preset follow itself, or make a ' +
      'chain of forks too long: restoring a fork version restores its pin too, and a whole version detaches it), ' +
      '409 `document_missing` (the store lost that version\'s document), 422 `invalid_input`, 422 ' +
      '`idempotency_key_reused`, 503 `writes_not_configured`, and 503 `preset_write_pending` (the write may ' +
      'still run: read the preset before you repeat it). Any other failure is 500. Writes ScadBuddy, and ' +
      'Bambuddy through the mirror. Approved first. A process preset is refused: write it with process_preset_restore.',
    input: z.object({
      preset_id: z.number().int().positive(),
      version: z.number().int().positive(),
      expected_version: z.number().int().positive(),
      message: presetMessage,
    }),
    risk: 'outward',
    source: SOURCE,
    routes: [],
    summarize: ({ preset_id, version, expected_version, message }) =>
      `Restore filament preset ${preset_id} to version ${version} (from version ${expected_version})${withMessage(message)}`,
    handler: async ({ preset_id, ...body }, ctx) => {
      await filamentDetail(ctx, preset_id, 'process_preset_restore')
      return json(
        await presetOk(
          filamentPresetClient(ctx.backend).POST('/api/v1/filament/presets/{preset_id}/restore', {
            params: { path: { preset_id }, header: { 'Idempotency-Key': idempotencyKey(ctx) } },
            body,
          }),
          `restore filament preset ${preset_id} to version ${body.version}`,
        ),
      )
    },
  }),

  defineTool({
    name: 'filament_preset_fork',
    label: 'Fork a filament preset',
    description:
      'Fork a filament preset (#9990): a new `manual` preset named `name` (1 to 200 characters) that follows ' +
      "this one, its base, at the base's current version. The base may be of any source. The fork sets only " +
      "its name itself, and takes the base's printer model and nozzle, and its spool type unless you give " +
      "`type_id` (a type's `id` from filament_type_list); edit it with " +
      'filament_preset_update to set its own values, and pull what the base changes later with ' +
      'filament_preset_pull. It answers the fork at version 1 as filament_preset_get does. While the setting ' +
      '`filament_preset_mirror` is on, it also writes the fork to Bambuddy through the mirror; ' +
      'filament_preset_mirror sends it again. ' +
      '`message` is the commit message of the version it makes ' + MESSAGE_RULE + '; without one it is ' +
      '`Fork sb-<id> from sb-<base> version <n>`. A repeat of the same call gets the first answer. Problems, ' +
      'each with a `code`: 404 `preset_not_found` (no such base), 404 `type_not_found` (no such type), 409 ' +
      "`depth_exceeded` (the base is at the end of the longest chain of forks allowed), 409 `document_missing` (the store lost the base's " +
      'document), 422 `invalid_input` (the name, the message or the call is not valid), 422 ' +
      '`idempotency_key_reused`, 503 `writes_not_configured`, and 503 `preset_write_pending` (the write may ' +
      'still run: read the presets before you repeat it). Any other failure is 500. Writes ScadBuddy, and ' +
      'Bambuddy through the mirror. Approved first. A process preset is refused: write it with process_preset_fork.',
    input: z.object({
      preset_id: z.number().int().positive(),
      name: z.string().min(1).max(200),
      type_id: z.string().uuid().optional().describe("The fork's spool type: a type's `id`; omit to keep the base's"),
      message: presetMessage,
    }),
    risk: 'outward',
    source: SOURCE,
    routes: [],
    summarize: ({ preset_id, name, message }) => `Fork sb-${preset_id} as "${name}"${withMessage(message)}`,
    handler: async ({ preset_id, ...body }, ctx) => {
      await filamentDetail(ctx, preset_id, 'process_preset_fork')
      return json(
        await presetOk(
          filamentPresetClient(ctx.backend).POST('/api/v1/filament/presets/{preset_id}/fork', {
            params: { path: { preset_id }, header: { 'Idempotency-Key': idempotencyKey(ctx) } },
            body,
          }),
          `fork filament preset ${preset_id}`,
        ),
      )
    },
  }),

  defineTool({
    name: 'filament_preset_pull',
    label: "Pull a filament preset's base",
    description:
      "Pull into a fork (#9990) what its base changed since the pin, and pin the base's current version. Read " +
      'the fork with filament_preset_get first: `expected_version` is its `version`, and `base_version` is its ' +
      '`base.version`, the base version whose `changes` you saw. The fork takes each change of a key it does ' +
      "not set itself. A conflict, a changed key the fork sets itself, keeps the fork's value unless its key " +
      "is in `take_base` (at most 500 keys, each one of the fork's `conflicts`): the fork then takes the " +
      "base's value and no longer sets that key itself. Leave `take_base` out to keep every value of the fork. " +
      "Name a key in `take_base` only when the user chose the base's value for it. " +
      '`message` is the commit message of the version it makes ' + MESSAGE_RULE + '; without one the commit names the base ' +
      "version and how many conflicts kept the fork's value. The answer is `changed` (false when the pin is " +
      'already at `base_version`, so no version is made) and the `preset`. While the setting ' +
      '`filament_preset_mirror` is on, it also writes the new version to Bambuddy through the mirror; ' +
      'filament_preset_mirror sends it again. A repeat of the same call gets the first answer. Problems, each ' +
      'with a `code`: 409 `not_a_fork` (the preset follows no base), 409 `not_manual`, 409 `version_moved` ' +
      '(with `current_version`), 409 `base_moved` (the base has a version past `base_version`, named in ' +
      '`current_base_version`: read the fork again, show the user the new changes, then pull), 422 ' +
      '`not_a_conflict` (a `take_base` key is not a conflict, with the `key`), 404 `base_not_found`, 404 ' +
      '`preset_not_found`, 409 `document_missing`, 422 `invalid_input`, 422 `idempotency_key_reused`, 503 ' +
      '`writes_not_configured`, and 503 `preset_write_pending` (the write may still run: read the preset ' +
      'before you repeat it). Any other failure is 500. Writes ScadBuddy, and Bambuddy through the mirror. ' +
      'Approved first. A process preset is refused: write it with process_preset_pull.',
    input: z.object({
      preset_id: z.number().int().positive(),
      expected_version: z.number().int().positive(),
      base_version: z.number().int().positive(),
      take_base: z.array(z.string()).max(500).optional(),
      message: presetMessage,
    }),
    risk: 'outward',
    source: SOURCE,
    routes: [],
    summarize: ({ preset_id, expected_version, base_version, take_base, message }) => {
      const taken = take_base?.length ?? 0
      const took = taken === 0 ? "keeping the fork's value for every conflict" : `taking the base's value for ${taken === 1 ? '1 key' : `${taken} keys`}`
      return (
        `Pull base version ${base_version} into sb-${preset_id} (from version ${expected_version}), ` +
        `${took}${withMessage(message)}`
      )
    },
    handler: async ({ preset_id, ...body }, ctx) => {
      await filamentDetail(ctx, preset_id, 'process_preset_pull')
      return json(
        await presetOk(
          filamentPresetClient(ctx.backend).POST('/api/v1/filament/presets/{preset_id}/pull', {
            params: { path: { preset_id }, header: { 'Idempotency-Key': idempotencyKey(ctx) } },
            body,
          }),
          `pull into filament preset ${preset_id}`,
        ),
      )
    },
  }),

  defineTool({
    name: 'filament_preset_detach',
    label: 'Detach a filament preset fork',
    description:
      'Detach a fork from its base (#9990): its next version keeps the same document, as a whole preset that ' +
      'follows no base and sets every key itself. Its own forks keep following it. `expected_version` is the ' +
      '`version` you read; a newer one is refused 409 `version_moved` with `current_version`, and nothing is ' +
      'written. `message` is the commit message of the version it makes ' + MESSAGE_RULE + '; without one it is ' +
      '`Detach sb-<id> from sb-<base>`. The answer is `changed` and the `preset`. While the setting ' +
      '`filament_preset_mirror` is on, it also writes the new version to Bambuddy through the mirror; ' +
      'filament_preset_mirror sends it again. A repeat of the same call gets the first answer. Problems, each ' +
      'with a `code`: 409 `not_a_fork` (the preset follows no base), 409 `not_manual`, 409 `version_moved`, ' +
      '404 `preset_not_found`, 409 `document_missing`, 422 `invalid_input`, 422 `idempotency_key_reused`, 503 ' +
      '`writes_not_configured`, and 503 `preset_write_pending` (the write may still run: read the preset ' +
      'before you repeat it). Any other failure is 500. Writes ScadBuddy, and Bambuddy through the mirror. ' +
      'Approved first. A process preset is refused: write it with process_preset_detach.',
    input: z.object({
      preset_id: z.number().int().positive(),
      expected_version: z.number().int().positive(),
      message: presetMessage,
    }),
    risk: 'outward',
    source: SOURCE,
    routes: [],
    summarize: ({ preset_id, expected_version, message }) =>
      `Detach sb-${preset_id} from its base (from version ${expected_version})${withMessage(message)}`,
    handler: async ({ preset_id, ...body }, ctx) => {
      await filamentDetail(ctx, preset_id, 'process_preset_detach')
      return json(
        await presetOk(
          filamentPresetClient(ctx.backend).POST('/api/v1/filament/presets/{preset_id}/detach', {
            params: { path: { preset_id }, header: { 'Idempotency-Key': idempotencyKey(ctx) } },
            body,
          }),
          `detach filament preset ${preset_id}`,
        ),
      )
    },
  }),

  defineTool({
    name: 'filament_preset_rebase',
    label: 'Re-base a filament preset',
    description:
      "Make a `manual` preset follow `base_id` (#9990), a whole preset or a fork, at that base's current " +
      'version. The preset then sets itself its name and each key of its document that the base lacks or ' +
      'holds with another value; the keys only the base has join its document. Its next version shows the ' +
      'result. `expected_version` is the `version` you read; a newer one is refused 409 `version_moved` with ' +
      '`current_version`, and nothing is written. `message` is the commit message of the version it makes ' + MESSAGE_RULE + '; ' +
      'without one it is `Rebase sb-<id> onto sb-<base> version <n>`. The answer is `changed` and the ' +
      '`preset`. While the setting `filament_preset_mirror` is on, it also writes the new version to Bambuddy ' +
      'through the mirror; filament_preset_mirror sends it again. A repeat of the same call gets the first ' +
      'answer. Problems, each with a `code`: 409 `not_manual` (copy it first), 409 `version_moved`, 409 ' +
      '`cycle` (the base is the preset or follows it), 409 `depth_exceeded` (the chain of forks would be ' +
      'longer than allowed), 409 `same_base` (it follows that base already: pull instead), 404 ' +
      '`base_not_found`, 404 `preset_not_found`, 409 `document_missing`, 422 `invalid_input`, 422 ' +
      '`idempotency_key_reused`, 503 `writes_not_configured`, and 503 `preset_write_pending` (the write may ' +
      'still run: read the preset before you repeat it). Any other failure is 500. Writes ScadBuddy, and ' +
      'Bambuddy through the mirror. Approved first. A process preset is refused: write it with process_preset_rebase.',
    input: z.object({
      preset_id: z.number().int().positive(),
      base_id: z.number().int().positive(),
      expected_version: z.number().int().positive(),
      message: presetMessage,
    }),
    risk: 'outward',
    source: SOURCE,
    routes: [],
    summarize: ({ preset_id, base_id, expected_version, message }) =>
      `Rebase sb-${preset_id} onto sb-${base_id} (from version ${expected_version})${withMessage(message)}`,
    handler: async ({ preset_id, ...body }, ctx) => {
      await filamentDetail(ctx, preset_id, 'process_preset_rebase')
      return json(
        await presetOk(
          filamentPresetClient(ctx.backend).POST('/api/v1/filament/presets/{preset_id}/rebase', {
            params: { path: { preset_id }, header: { 'Idempotency-Key': idempotencyKey(ctx) } },
            body,
          }),
          `re-base filament preset ${preset_id} onto ${body.base_id}`,
        ),
      )
    },
  }),

  defineTool({
    name: 'filament_preset_mirror',
    label: 'Send a filament preset to Bambuddy again',
    description:
      'Send a filament preset (#7204) to Bambuddy again, when its `mirror` is `pending` or `failed`. The answer ' +
      'is `outcome` and the `preset` row. `outcome` is `sent` (Bambuddy took it), `failed` (the send ran and ' +
      "failed; the preset's `mirror_error` says why), `busy` (another send of this preset runs: read the preset " +
      'again later), `in_sync` (nothing to send: Bambuddy has it already) or `pending` (the send did not finish ' +
      'in time and may still run). Unlike the other preset writes, it does not change the preset. Problems, ' +
      'each with a `code`: 409 `mirror_off` (the setting `filament_preset_mirror` is off), 409 `not_configured` ' +
      '(no Bambuddy is set), 409 `instance_changed` (the Bambuddy URL changed: reset the links first), 409 ' +
      '`not_mirrored` (a `bambuddy` preset is Bambuddy\'s own), 404 `preset_not_found`, 503 ' +
      '`writes_not_configured`, and 503 `preset_write_pending`. Any other failure is 500. Writes Bambuddy through the mirror. Approved first.',
    input: z.object({ preset_id: z.number().int().positive() }),
    risk: 'outward',
    source: SOURCE,
    routes: [],
    summarize: ({ preset_id }) => `Send filament preset ${preset_id} to Bambuddy again`,
    handler: async ({ preset_id }, { backend }) =>
      json(
        await presetOk(
          filamentPresetClient(backend).POST('/api/v1/filament/presets/{preset_id}/mirror', { params: { path: { preset_id } } }),
          `send filament preset ${preset_id} again`,
        ),
      ),
  }),

  defineTool({
    name: 'filament_preset_delete',
    label: 'Delete a filament preset',
    description:
      'Delete a filament preset that nothing uses (#10123), of any `source`. ' +
      DELETE_TEXT +
      ' When the preset has a Bambuddy copy (`bb_preset_id`) and Bambuddy is configured, the copy is deleted too. ' +
      'The answer is `preset_id`, `ref`, `version` (the version it was at), `commit` and `bambuddy`: `deleted`, ' +
      '`gone` (Bambuddy no longer held it), `none` (it had no copy) or `left` (no Bambuddy is configured, so the ' +
      'copy stays there and no Bambuddy preset import brings it back). A repeat of the same call gets the first ' +
      'answer. Problems, each with a `code`: 409 `preset_in_use`, 409 `version_moved`, 502 `bambuddy_failed` ' +
      '(Bambuddy refused or did not answer the delete of its copy; nothing was deleted), 409 `mirror_busy` (the ' +
      'mirror was sending presets: try again), 409 `preset_busy` (a write to a table that names presets held up ' +
      'the delete: try again), 409 `instance_changed` (the Bambuddy URL changed: reset the links ' +
      'first), 404 `preset_not_found`, 422 `invalid_input`, 422 `idempotency_key_reused`, 503 ' +
      '`writes_not_configured`, and 503 `preset_write_pending` (the delete may still run: read the preset before ' +
      'you repeat it). Any other failure is 500. Writes ScadBuddy and Bambuddy. Approved first. A process preset ' +
      'is refused: delete it with process_preset_delete.',
    input: z.object({ preset_id: z.number().int().positive(), expected_version: z.number().int().positive() }),
    risk: 'outward',
    source: SOURCE,
    routes: [],
    summarize: ({ preset_id, expected_version }) => `Delete filament preset ${preset_id} (at version ${expected_version})`,
    handler: async ({ preset_id, expected_version }, ctx) => {
      await filamentDetail(ctx, preset_id, 'process_preset_delete')
      return json(await deletePreset(ctx, preset_id, expected_version, `delete filament preset ${preset_id}`))
    },
  }),

  defineTool({
    name: 'filament_sync_ams_weights',
    label: 'Sync spool weights from the AMS',
    description:
      "Book the AMS's remaining percent of each spool in a tray now as its grams left. It skips locked spools, " +
      'every spool of a printer that is printing, and printers with no fresh report. Only RFID trays carry a remain ' +
      '%, so other trays are counted as `no_remain`. Returns the counts (`booked`, `locked`, `printing`, ' +
      '`no_remain`, `stale`), the `spools` booked, and `stale_printers`: each printer whose spools are in `stale`, ' +
      'with its `id` and `name` (`null` when the printer is gone). Name those printers to the user. Writes ScadBuddy only.',
    input: z.object({}),
    risk: 'write',
    source: SOURCE,
    routes: ['POST /api/v1/filament/spools/sync-ams-weights'],
    summarize: () => 'Sync spool weights from the AMS',
    handler: async (_input, { backend }) =>
      json(await ok(backend.POST('/api/v1/filament/spools/sync-ams-weights'), 'sync the AMS weights')),
  }),

  defineTool({
    name: 'filament_sensors_list',
    label: 'List location sensors',
    description:
      'The humidity and temperature sensors of the places, by name, or of one place with `location_id`. Each has ' +
      'its last value and time, `reachable`, `alerting` (the value is outside its alert band) and `last_notification` ' +
      '(the newest notification it queued when it started or stopped alerting with `notify` on: `kind`, `state`, ' +
      '`channel`, `sent_at`, and `error` when Bambuddy did not deliver it; null for none).',
    input: z.object({ location_id: z.string().uuid().optional().describe("A place's `id` from filament_location_list") }),
    risk: 'read',
    source: SOURCE,
    routes: ['GET /api/v1/filament/sensors'],
    handler: async ({ location_id }, { backend }) =>
      json(
        await ok(
          backend.GET('/api/v1/filament/sensors', { params: { query: { location_id } } }),
          'list the location sensors',
        ),
      ),
  }),

  defineTool({
    name: 'filament_sensor_readings',
    label: "Read a sensor's history",
    description:
      "A sensor's stored readings (`at`, `value`), oldest first, from `since` (default the last 24 hours). With " +
      'more than `limit` readings (default 500, at most 5000), it gives the newest ones.',
    input: z.object({
      sensor_id: z.string().uuid(),
      since: z.string().datetime({ offset: true }).optional().describe('An ISO time with a zone'),
      limit: z.number().int().min(1).max(5000).optional(),
    }),
    risk: 'read',
    source: SOURCE,
    routes: ['GET /api/v1/filament/sensors/{sensor_id}/readings'],
    handler: async ({ sensor_id, since, limit }, { backend }) =>
      json(
        await ok(
          backend.GET('/api/v1/filament/sensors/{sensor_id}/readings', {
            params: { path: { sensor_id }, query: { since, limit } },
          }),
          `read the readings of sensor ${sensor_id}`,
        ),
      ),
  }),

  defineTool({
    name: 'filament_sensor_save',
    label: 'Add or edit a location sensor',
    description:
      'Add a Home Assistant sensor to a place (no `sensor_id`): `fields` needs `location_id`, `source: ' +
      "home_assistant`, `kind` (`humidity` or `temperature`), `entity_id` (from filament_ha_entities) and `name`. " +
      'Or edit one: only the `fields` given change (`location_id`, `name`, `unit`, `alert_below`, `alert_above`, ' +
      '`notify`), and `null` clears a nullable one. An AMS sensor cannot be made by hand: ScadBuddy makes it from ' +
      'the printer report. With `notify` on, ScadBuddy sends one notification through Bambuddy\'s notification ' +
      'channels when the sensor starts alerting and one when it stops (after 10 minutes back inside its band), ' +
      'within about a minute; turning `notify` off stops what is not sent yet. Only what the user says. Writes ' +
      'ScadBuddy only.',
    input: z.object({
      sensor_id: z.string().uuid().optional().describe("A sensor's `id` from filament_sensors_list; omit to add"),
      fields: z.record(z.string(), z.unknown()).default({}).describe('The sensor fields to set'),
    }),
    risk: 'write',
    source: SOURCE,
    routes: ['POST /api/v1/filament/sensors', 'PATCH /api/v1/filament/sensors/{sensor_id}'],
    summarize: ({ sensor_id, fields }) =>
      sensor_id ? `Edit sensor ${sensor_id}` : `Add sensor ${String(fields['name'] ?? '')}`.trim(),
    handler: async ({ sensor_id, fields }, { backend }) => {
      if (sensor_id === undefined) {
        return json(await ok(backend.POST('/api/v1/filament/sensors', { body: fields as never }), 'add a sensor'))
      }
      return json(
        await ok(
          backend.PATCH('/api/v1/filament/sensors/{sensor_id}', {
            params: { path: { sensor_id } },
            body: fields as never,
          }),
          `edit sensor ${sensor_id}`,
        ),
      )
    },
  }),

  defineTool({
    name: 'filament_sensor_archive',
    label: 'Archive a location sensor',
    description:
      'Take a sensor off the lists. Its readings are kept. 404 when the sensor is missing or already archived. ' +
      'Only what the user says. Writes ScadBuddy only.',
    input: z.object({ sensor_id: z.string().uuid() }),
    risk: 'write',
    source: SOURCE,
    routes: ['POST /api/v1/filament/sensors/{sensor_id}/archive'],
    summarize: ({ sensor_id }) => `Archive sensor ${sensor_id}`,
    handler: async ({ sensor_id }, { backend }) => {
      await ok(
        backend.POST('/api/v1/filament/sensors/{sensor_id}/archive', { params: { path: { sensor_id } } }),
        `archive sensor ${sensor_id}`,
      )
      return json({ archived: sensor_id })
    },
  }),

  defineTool({
    name: 'filament_ha_entities',
    label: 'List Home Assistant entities',
    description:
      'The Home Assistant entities Bambuddy can read, with their states, for choosing a sensor `entity_id`; ' +
      '`search` narrows them. 409 when no Bambuddy is configured. Reads Bambuddy, writes nothing.',
    input: z.object({ search: z.string().optional() }),
    risk: 'read',
    source: SOURCE,
    routes: ['GET /api/v1/filament/sensors/entities'],
    handler: async ({ search }, { backend }) =>
      json(
        await ok(
          backend.GET('/api/v1/filament/sensors/entities', { params: { query: { search } } }),
          'list the Home Assistant entities',
        ),
      ),
  }),
]

const catalogRow = (args: Record<string, unknown>): LinkKind => `catalog:${String(args.kind)}`

/** #6869: each answer's entities carry their `ui_path` (`filamentLinks.ts`); these tools answer one kind of entity, or a list of it. */
const linked: Tool[] = linkingTools(tools, {
  filament_catalog_list: catalogRow,
  filament_catalog_upsert: catalogRow,
  filament_catalog_resolve: catalogRow,
  filament_catalog_set_aliases: catalogRow,
  filament_type_list: 'type',
  filament_type_get: 'type',
  filament_type_upsert: 'type',
  filament_spool_list: 'spool',
  filament_spool_get: 'spool',
  filament_spool_upsert: 'spool',
  filament_spool_archive: 'spool',
  filament_spool_move: 'spool',
  filament_unknown_tray_resolve: 'spool',
  filament_location_list: 'location',
  filament_location_get: 'location',
  filament_location_upsert: 'location',
  filament_preset_list: 'preset',
  filament_preset_get: 'preset',
  filament_preset_fork: 'preset',
  filament_preset_pull: 'preset',
  filament_preset_detach: 'preset',
  filament_preset_rebase: 'preset',
})

export const filamentTools: Tool[] = linked
