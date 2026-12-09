import { z } from 'zod'
import { filamentPresetClient } from '../api/filamentPresets.js'
import { linkingTools } from './filamentLinks.js'
import { DELETE_TEXT, deletePreset, MESSAGE_RULE, MESSAGE_TEXT, presetMessage, presetOk, withMessage } from './filament.js'
import { defineTool, idempotencyKey, json, ToolError, type Tool, type ToolContext } from './registry.js'

// #9991: ScadBuddy's own process presets. A process preset is a `filament_presets` row of kind
// `process`; the filament preset routes (`tools/go/core/internal/filamentpresets`) serve both kinds
// by id, and the list and the copy of a Bambu preset take the kind. Go serves them, so each tool
// has `routes: []`, as the filament preset tools do.

const SOURCE = "ScadBuddy's own process presets"

const CHOSEN =
  'A ScadBuddy process preset is chosen in a print as `process_name: "sb-<id>"` (its `ref`) and applies ' +
  "only when ScadBuddy slices the print; on Bambuddy's path it is refused. A process preset is not sent to Bambuddy."

const WRITE_END =
  ' A repeat of the same call gets the first answer. Only a person-approved call writes. Writes ScadBuddy. Approved first.'

const COMMON_CODES =
  '422 `invalid_input`, 422 `idempotency_key_reused`, 404 `preset_not_found`, 409 `document_missing`, 503 `writes_not_configured`, and 503 `preset_write_pending` ' +
  '(the write may still run: read the presets before you repeat it). Any other failure is 500.'

const id = z.number().int().positive()
const expected = z.number().int().positive().describe('The `version` you read; a newer one is refused `version_moved`')

/** The preset's detail, read first: a tool for process presets must not touch a filament preset. */
async function processDetail(ctx: ToolContext, preset_id: number, twin: string) {
  const detail = await presetOk(
    filamentPresetClient(ctx.backend).GET('/api/v1/filament/presets/{preset_id}', { params: { path: { preset_id } } }),
    `read process preset ${preset_id}`,
  )
  if (detail.kind !== 'process') {
    throw new ToolError(
      `preset ${preset_id} is a ${detail.kind} preset, not a process preset: use ${twin} for it`,
    )
  }
  return detail
}

const tools: Tool[] = [
  defineTool({
    name: 'process_preset_list',
    label: 'List process presets',
    description:
      "ScadBuddy's own process presets (#9991), by name. A row is one preset, as filament_preset_list shows it: " +
      '`id`, `ref` (`sb-<id>`), `kind` (`process`), `name`, `source` (`manual`), `version`, `compatible_printers`, ' +
      '`mirror` (`none`: a process preset is not sent to Bambuddy), and, on a fork, `base`, `base_version`, ' +
      '`own_keys`, `behind`, `changes` and `conflicts`. The list page is `/filament/presets?kind=process`. ' +
      CHOSEN +
      ' Writes nothing.',
    input: z.object({}),
    risk: 'read',
    source: SOURCE,
    routes: [],
    handler: async (_input, { backend }) =>
      json(
        await presetOk(
          filamentPresetClient(backend).GET('/api/v1/filament/presets', { params: { query: { kind: 'process' } } }),
          'list the process presets',
        ),
      ),
  }),

  defineTool({
    name: 'process_preset_get',
    label: 'Get a process preset',
    description:
      'One process preset (#9991), as filament_preset_get shows a filament preset: its `versions`, its `document` ' +
      '(the settings it sets itself, as text values) and, on a fork, its base and `forks`. A copy of a Bambu preset has ' +
      'a document of `name`, `inherits` (the Bambu preset) and `compatible_printers`; the print dialog shows the ' +
      'values it inherits. A filament preset is refused: read it with filament_preset_get. ' +
      CHOSEN +
      ' 404 `preset_not_found`. Writes nothing.',
    input: z.object({ preset_id: id }),
    risk: 'read',
    source: SOURCE,
    routes: [],
    handler: async ({ preset_id }, ctx) => json(await processDetail(ctx, preset_id, 'filament_preset_get')),
  }),

  defineTool({
    name: 'process_preset_diff',
    label: 'Diff process preset versions',
    description:
      'The settings that differ between two versions of a process preset (#9991): `changes`, each with `key`, ' +
      '`before` and `after`. `to_version` is the current version when left out. `from_version` is the one before ' +
      '`to_version` when left out. A filament preset is refused: diff it with filament_preset_diff. ' +
      '404 `preset_not_found`. 404 `version_not_found`. Writes nothing.',
    input: z.object({
      preset_id: id,
      from_version: z.number().int().positive().optional(),
      to_version: z.number().int().positive().optional(),
    }),
    risk: 'read',
    source: SOURCE,
    routes: [],
    handler: async ({ preset_id, from_version, to_version }, ctx) => {
      await processDetail(ctx, preset_id, 'filament_preset_diff')
      return json(
        await presetOk(
          filamentPresetClient(ctx.backend).GET('/api/v1/filament/presets/{preset_id}/diff', {
            params: { path: { preset_id }, query: { from_version, to_version } },
          }),
          `diff process preset ${preset_id}`,
        ),
      )
    },
  }),

  defineTool({
    name: 'process_preset_system_list',
    label: "List Bambu Studio's process presets",
    description:
      "The Bambu Studio process presets in ScadBuddy's slicer image that process_preset_from_system can copy (#9991): " +
      '`name` and `compatible_printers` each, by name. Problems: 503 `no_system_presets` (this server has no Bambu Studio ' +
      'presets), 503 `writes_not_configured` (core has no Temporal address), and 503 with no such code when the list ' +
      'did not answer in time (try again; the first read after a start can take seconds). Writes nothing.',
    input: z.object({}),
    risk: 'read',
    source: SOURCE,
    routes: [],
    handler: async (_input, { backend }) =>
      json(
        await presetOk(
          filamentPresetClient(backend).GET('/api/v1/filament/presets/system', { params: { query: { kind: 'process' } } }),
          "list Bambu Studio's process presets",
        ),
      ),
  }),

  defineTool({
    name: 'process_preset_from_system',
    label: 'Copy a Bambu process preset',
    description:
      "Copy one of Bambu Studio's process presets (#9991, from process_preset_system_list) as a new `manual` process " +
      "preset named `name` (1 to 200 characters, not the Bambu preset's own name). The copy inherits the Bambu preset: " +
      'its document is `name`, `inherits` and `compatible_printers`, so the slice flattens it over the Bambu values. It ' +
      'answers the new preset at version 1 as process_preset_get does. ' +
      MESSAGE_TEXT +
      ' ' +
      CHOSEN +
      ' Problems, each with a `code`: 404 `system_preset_not_found` (Bambu Studio has no process preset of that name), ' +
      '503 `no_system_presets`, 422 `invalid_input` (the name, the message or the call is not valid), 422 ' +
      '`idempotency_key_reused`, 503 `writes_not_configured`, and 503 `preset_write_pending` (the write may still run: ' +
      'read the presets before you repeat it). Any other failure is 500.' +
      WRITE_END,
    input: z.object({ system_name: z.string().min(1).max(200), name: z.string().min(1).max(200), message: presetMessage }),
    risk: 'outward',
    source: SOURCE,
    routes: [],
    summarize: ({ system_name, name, message }) => `Copy Bambu's "${system_name}" as "${name}"${withMessage(message)}`,
    handler: async (input, ctx) =>
      json(
        await presetOk(
          filamentPresetClient(ctx.backend).POST('/api/v1/filament/presets/from-system', {
            params: { header: { 'Idempotency-Key': idempotencyKey(ctx) } },
            body: { kind: 'process', ...input },
          }),
          `copy Bambu's process preset "${input.system_name}"`,
        ),
      ),
  }),

  defineTool({
    name: 'process_preset_copy',
    label: 'Copy a process preset',
    description:
      'Copy a process preset (#9991) as a new `manual` process preset named `name` (1 to 200 characters), at version ' +
      '1. ' +
      MESSAGE_TEXT +
      ' ' +
      CHOSEN +
      ' Problems, each with a `code`: ' +
      COMMON_CODES +
      WRITE_END,
    input: z.object({ preset_id: id, name: z.string().min(1).max(200), message: presetMessage }),
    risk: 'outward',
    source: SOURCE,
    routes: [],
    summarize: ({ preset_id, name, message }) => `Copy process preset sb-${preset_id} as "${name}"${withMessage(message)}`,
    handler: async ({ preset_id, ...body }, ctx) => {
      await processDetail(ctx, preset_id, 'filament_preset_copy')
      return json(
        await presetOk(
          filamentPresetClient(ctx.backend).POST('/api/v1/filament/presets/{preset_id}/copy', {
            params: { path: { preset_id }, header: { 'Idempotency-Key': idempotencyKey(ctx) } },
            body,
          }),
          `copy process preset ${preset_id}`,
        ),
      )
    },
  }),

  defineTool({
    name: 'process_preset_update',
    label: 'Edit a process preset',
    description:
      'Edit a process preset (#9991) and make a new version of it. The preset is read first: a filament preset is ' +
      'refused, read it with filament_preset_get. `expected_version` is the `version` you read; a newer one is ' +
      'refused 409 `version_moved` with `current_version`, and nothing is written. `name` renames it (1 to 200 ' +
      'characters). `set` gives settings by key (any Bambu Studio key; a value is a string or a list of strings), ' +
      '`unset` lists the keys to remove. A key matches `^[A-Za-z0-9_.-]{1,128}$`; `set` and `unset` hold at most 500 ' +
      'keys together; an edit needs a `name`, a `set` or an `unset`. `name` and credential keys are refused as keys. ' +
      'On a fork, a `set` key becomes one the fork sets itself, and an `unset` of a key it does not set is refused ' +
      '422 `key_inherited`: detach the fork first. ' +
      MESSAGE_TEXT +
      ' The answer is `changed` (false when the edit changes nothing) and the `preset`. ' +
      CHOSEN +
      ' Problems, each with a `code`: 409 `version_moved`, 409 `not_manual`, 422 `key_refused` (with the `key`), 422 `key_inherited`, ' +
      COMMON_CODES +
      WRITE_END,
    input: z.object({
      preset_id: id,
      expected_version: expected,
      name: z.string().min(1).max(200).optional(),
      set: z.record(z.string(), z.union([z.string(), z.array(z.string())])).optional(),
      unset: z.array(z.string()).optional(),
      message: presetMessage,
    }),
    risk: 'outward',
    source: SOURCE,
    routes: [],
    summarize: ({ preset_id, expected_version, message }) =>
      `Edit process preset sb-${preset_id} (from version ${expected_version})${withMessage(message)}`,
    handler: async ({ preset_id, ...body }, ctx) => {
      await processDetail(ctx, preset_id, 'filament_preset_get')
      return json(
        await presetOk(
          filamentPresetClient(ctx.backend).PATCH('/api/v1/filament/presets/{preset_id}', {
            params: { path: { preset_id }, header: { 'Idempotency-Key': idempotencyKey(ctx) } },
            body,
          }),
          `edit process preset ${preset_id}`,
        ),
      )
    },
  }),

  defineTool({
    name: 'process_preset_restore',
    label: 'Restore a process preset version',
    description:
      'Restore an earlier version of a process preset (#9991): its document becomes the next version. `version` is ' +
      'the version to restore, from the `versions` that process_preset_get lists. `expected_version` is the ' +
      '`version` you read; a newer one is refused 409 `version_moved`, and nothing is written. `message` is the commit ' +
      'message of the version it makes ' +
      MESSAGE_RULE +
      '; without one it is `Restore sb-<id> to version <n>`. The answer is `changed` (false when the preset already ' +
      'holds that document) and the `preset`. ' +
      CHOSEN +
      ' Problems, each with a `code`: 409 `version_moved`, 409 `not_manual`, 404 `version_not_found`, 409 `cycle` and 409 ' +
      "`depth_exceeded` (a fork version's pin would make the preset follow itself or make a chain too long), " +
      COMMON_CODES +
      WRITE_END,
    input: z.object({ preset_id: id, version: z.number().int().positive(), expected_version: expected, message: presetMessage }),
    risk: 'outward',
    source: SOURCE,
    routes: [],
    summarize: ({ preset_id, version, expected_version, message }) =>
      `Restore process preset sb-${preset_id} to version ${version} (from version ${expected_version})${withMessage(message)}`,
    handler: async ({ preset_id, ...body }, ctx) => {
      await processDetail(ctx, preset_id, 'filament_preset_restore')
      return json(
        await presetOk(
          filamentPresetClient(ctx.backend).POST('/api/v1/filament/presets/{preset_id}/restore', {
            params: { path: { preset_id }, header: { 'Idempotency-Key': idempotencyKey(ctx) } },
            body,
          }),
          `restore process preset ${preset_id} to version ${body.version}`,
        ),
      )
    },
  }),

  defineTool({
    name: 'process_preset_fork',
    label: 'Fork a process preset',
    description:
      'Fork a process preset (#9991): a new `manual` process preset named `name` (1 to 200 characters) that follows ' +
      "this one, its base, at the base's current version. It sets only its name itself; edit it with " +
      'process_preset_update to set its own values, and pull what the base changes later with process_preset_pull. ' +
      'It answers the fork at version 1. `message` is the commit message of the version it makes ' +
      MESSAGE_RULE +
      '; without one it is `Fork sb-<id> from sb-<base> version <n>`. ' +
      CHOSEN +
      ' Problems, each with a `code`: 409 `depth_exceeded` (the base ends the longest chain of forks allowed), ' +
      COMMON_CODES +
      WRITE_END,
    input: z.object({ preset_id: id, name: z.string().min(1).max(200), message: presetMessage }),
    risk: 'outward',
    source: SOURCE,
    routes: [],
    summarize: ({ preset_id, name, message }) => `Fork process preset sb-${preset_id} as "${name}"${withMessage(message)}`,
    handler: async ({ preset_id, ...body }, ctx) => {
      await processDetail(ctx, preset_id, 'filament_preset_fork')
      return json(
        await presetOk(
          filamentPresetClient(ctx.backend).POST('/api/v1/filament/presets/{preset_id}/fork', {
            params: { path: { preset_id }, header: { 'Idempotency-Key': idempotencyKey(ctx) } },
            body,
          }),
          `fork process preset ${preset_id}`,
        ),
      )
    },
  }),

  defineTool({
    name: 'process_preset_pull',
    label: "Pull a process preset's base",
    description:
      "Pull into a process preset fork (#9991) what its base changed since the pin, and pin the base's current " +
      'version. Read the fork with process_preset_get first: `expected_version` is its `version`, `base_version` its ' +
      '`base.version`, the base version whose `changes` you saw. A conflict (a changed key the fork sets itself) keeps ' +
      "the fork's value unless its key is in `take_base` (at most 500 keys, each one of the fork's `conflicts`). Name a " +
      "key in `take_base` only when the user chose the base's value for it. `message` is the commit message of the " +
      'version it makes ' +
      MESSAGE_RULE +
      '. The answer is `changed` (false when the pin is already at `base_version`) and the `preset`. ' +
      CHOSEN +
      ' Problems, each with a `code`: 409 `not_a_fork`, 409 `not_manual`, 409 `version_moved`, 409 `base_moved` (with ' +
      '`current_base_version`: read the fork again, then pull), 422 `not_a_conflict` (with the `key`), 404 ' +
      '`base_not_found`, ' +
      COMMON_CODES +
      WRITE_END,
    input: z.object({
      preset_id: id,
      expected_version: expected,
      base_version: z.number().int().positive(),
      take_base: z.array(z.string()).max(500).optional(),
      message: presetMessage,
    }),
    risk: 'outward',
    source: SOURCE,
    routes: [],
    summarize: ({ preset_id, expected_version, base_version, take_base, message }) => {
      const taken = take_base?.length ?? 0
      const took =
        taken === 0 ? "keeping the fork's value for every conflict" : `taking the base's value for ${taken === 1 ? '1 key' : `${taken} keys`}`
      return `Pull base version ${base_version} into process preset sb-${preset_id} (from version ${expected_version}), ${took}${withMessage(message)}`
    },
    handler: async ({ preset_id, ...body }, ctx) => {
      await processDetail(ctx, preset_id, 'filament_preset_pull')
      return json(
        await presetOk(
          filamentPresetClient(ctx.backend).POST('/api/v1/filament/presets/{preset_id}/pull', {
            params: { path: { preset_id }, header: { 'Idempotency-Key': idempotencyKey(ctx) } },
            body,
          }),
          `pull into process preset ${preset_id}`,
        ),
      )
    },
  }),

  defineTool({
    name: 'process_preset_detach',
    label: 'Detach a process preset fork',
    description:
      'Detach a process preset fork (#9991) from its base: its next version keeps the same document, as a whole ' +
      'preset that sets every key itself. `expected_version` is the `version` you read; a newer one is refused 409 ' +
      '`version_moved`, and nothing is written. `message` is the commit message of the version it makes ' +
      MESSAGE_RULE +
      '; without one it is `Detach sb-<id> from sb-<base>`. The answer is `changed` and the `preset`. ' +
      CHOSEN +
      ' Problems, each with a `code`: 409 `not_a_fork`, 409 `not_manual`, 409 `version_moved`, ' +
      COMMON_CODES +
      WRITE_END,
    input: z.object({ preset_id: id, expected_version: expected, message: presetMessage }),
    risk: 'outward',
    source: SOURCE,
    routes: [],
    summarize: ({ preset_id, expected_version, message }) =>
      `Detach process preset sb-${preset_id} from its base (from version ${expected_version})${withMessage(message)}`,
    handler: async ({ preset_id, ...body }, ctx) => {
      await processDetail(ctx, preset_id, 'filament_preset_detach')
      return json(
        await presetOk(
          filamentPresetClient(ctx.backend).POST('/api/v1/filament/presets/{preset_id}/detach', {
            params: { path: { preset_id }, header: { 'Idempotency-Key': idempotencyKey(ctx) } },
            body,
          }),
          `detach process preset ${preset_id}`,
        ),
      )
    },
  }),

  defineTool({
    name: 'process_preset_rebase',
    label: 'Re-base a process preset',
    description:
      'Make a process preset follow `base_id` (#9991), a process preset that is whole or a fork, at its current ' +
      'version. The preset then sets itself its name and each key that the base lacks or holds with another value. ' +
      '`expected_version` is the `version` you read; a newer one is refused 409 `version_moved`, and nothing is ' +
      'written. `message` is the commit message of the version it makes ' +
      MESSAGE_RULE +
      '. The answer is `changed` and the `preset`. ' +
      CHOSEN +
      ' Problems, each with a `code`: 409 `kind_mismatch` (the base is a filament preset), 409 `not_manual`, 409 ' +
      '`version_moved`, 409 `cycle`, 409 `depth_exceeded`, 409 `same_base` (pull instead), 404 `base_not_found`, ' +
      COMMON_CODES +
      WRITE_END,
    input: z.object({ preset_id: id, base_id: id, expected_version: expected, message: presetMessage }),
    risk: 'outward',
    source: SOURCE,
    routes: [],
    summarize: ({ preset_id, base_id, expected_version, message }) =>
      `Rebase process preset sb-${preset_id} onto sb-${base_id} (from version ${expected_version})${withMessage(message)}`,
    handler: async ({ preset_id, ...body }, ctx) => {
      await processDetail(ctx, preset_id, 'filament_preset_rebase')
      return json(
        await presetOk(
          filamentPresetClient(ctx.backend).POST('/api/v1/filament/presets/{preset_id}/rebase', {
            params: { path: { preset_id }, header: { 'Idempotency-Key': idempotencyKey(ctx) } },
            body,
          }),
          `re-base process preset ${preset_id} onto ${body.base_id}`,
        ),
      )
    },
  }),

  defineTool({
    name: 'process_preset_delete',
    label: 'Delete a process preset',
    description:
      'Delete a process preset that nothing uses (#10123). The preset is read first: a filament preset is refused, ' +
      'delete it with filament_preset_delete. ' +
      DELETE_TEXT +
      ' A process preset has no Bambuddy copy, so the answer\'s `bambuddy` is `none`. ' +
      CHOSEN +
      ' Problems, each with a ' +
      '`code`: 409 `preset_in_use`, 409 `preset_busy` (a write to a table that names presets held up the delete: try again), 409 `version_moved`, ' +
      COMMON_CODES +
      WRITE_END,
    input: z.object({ preset_id: id, expected_version: expected }),
    risk: 'outward',
    source: SOURCE,
    routes: [],
    summarize: ({ preset_id, expected_version }) => `Delete process preset sb-${preset_id} (at version ${expected_version})`,
    handler: async ({ preset_id, expected_version }, ctx) => {
      await processDetail(ctx, preset_id, 'filament_preset_delete')
      return json(await deletePreset(ctx, preset_id, expected_version, `delete process preset ${preset_id}`))
    },
  }),
]

/** #9991: a process preset's page is the filament preset page, which serves both kinds; each answer carries `ui_path`. */
export const processPresetTools: Tool[] = linkingTools(tools, {
  process_preset_list: 'preset',
  process_preset_get: 'preset',
  process_preset_fork: 'preset',
  process_preset_pull: 'preset',
  process_preset_detach: 'preset',
  process_preset_rebase: 'preset',
})
