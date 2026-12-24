import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { components } from '../api/schema.js'
import { ACCEPTING_MS, command, type CommandHeaders, type FetchResult, isRunning } from './command.js'
import { binary, binaryImage } from './binary.js'
import { ok } from './call.js'
import { slug } from './common.js'
import { NATIVE_ID_BASE } from '../sessions/touched.js'
import { canonicalJson } from '../approvals/service.js'
import { FOLLOW_NAMES, PRINT_OUTPUT_INPUT, printOutputTool, printsOverLan, type PrintOutputArgs } from './print.js'
import { type ApprovalNeeds, blob, defineTool, json, ToolError, type Tool, type ToolContext } from './registry.js'

// Print history (issue #308): ScadBuddy's own prints, each a Bambuddy archive linked
// to the output that printed it. Routes: backend/scadbuddy/api/print_history.py.

const archiveId = z.number().int().min(1).describe("A Bambuddy print archive's id, as list_prints returns it")
/** The route's default page (`api/print_imports.py` `list_auto_imports`). */
const AUTO_IMPORTS_PAGE = 50
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'must be a day, YYYY-MM-DD')

/** A mesh model to make from a print's 3MF (`api/print_imports.py` `NewModel`). */
const newModel = z.object({ name: z.string().min(1).max(200), description: z.string().max(10_000).default('') })

/** What import_print and link_lan_auto_import put a print on: exactly one of these. */
type ImportTarget = { slug?: string; new_model?: z.infer<typeof newModel>; library_file_id?: number }

function requireOneTarget({ slug: model, new_model, library_file_id }: ImportTarget): void {
  if ([model, new_model, library_file_id].filter((t) => t !== undefined).length !== 1) {
    throw new ToolError('give exactly one of slug, new_model and library_file_id')
  }
}

function targetName({ slug: model, new_model, library_file_id }: ImportTarget): string {
  if (model) return `model ${model}`
  return library_file_id !== undefined ? `library file ${library_file_id}` : `a new model "${new_model?.name ?? ''}"`
}

/**
 * Sends the request that links a print to its target. A route that answered at once answers the
 * link, which has `field`. A slow new model answers 202 with the `mesh_model_create` operation,
 * which `command` followed to its end: its result is the model, without `field`. The same request
 * with the same key then reuses that operation's model and links the print
 * (test/printImports.test.ts, "links a new model once its operation is done").
 */
async function linkPrint<T>(
  ctx: ToolContext,
  { print, label, tool, field }: { print: string; label: string; tool: string; field: string },
  post: (headers: CommandHeaders) => Promise<FetchResult<T>>,
): Promise<unknown> {
  // One key for both sends, so the second finds the model the first made.
  const keyed = { ...ctx, callKey: ctx.callKey ?? randomUUID() }
  const first = await command(keyed, label, post)
  if (isRunning(first)) {
    return {
      ...first,
      next:
        `The new model for ${print} is still being made. Follow it with get_operation; once it is done, ` +
        `call ${tool} with the new model's slug.`,
    }
  }
  if (field in (first as object)) return first
  const linked = await command(keyed, label, post)
  if (isRunning(linked) || !(field in (linked as object))) {
    throw new ToolError(`the new model for ${print} was made, but the print was not linked: call ${tool} with its slug`)
  }
  return linked
}

type PrintAgain = components['schemas']['PrintAgain']

/** get_print's `print_again` (#9480), or a refusal that says why there is none. */
async function printAgainOf(ctx: ToolContext, archive_id: number): Promise<PrintAgain> {
  const detail = await ok(
    ctx.backend.GET('/api/v1/prints/{archive_id}', { params: { path: { archive_id } }, signal: ctx.signal }),
    `get print ${archive_id}`,
  )
  if (detail.print_again) return detail.print_again
  throw new ToolError(
    `Print ${archive_id} cannot be printed again: ScadBuddy has no file of it left to print.`,
  )
}

/**
 * print_output's arguments for Print again (#9480): the file and the seed, a null field
 * left out so print_output fills it as the dialog would. A registry printer goes alone:
 * print_output resolves the Bambuddy printer it links, or prints over the LAN. A sliced
 * file prints as it was sliced, so it takes no slicer settings (the backend refuses part
 * settings for one).
 */
function againArgs(archive_id: number, again: PrintAgain): Record<string, unknown> {
  const { seed } = again
  const chosen = seed.choices
  const source =
    again.library_file_id != null
      ? { library_file_id: again.library_file_id }
      : again.output_id != null
        ? { output_id: again.output_id }
        : undefined
  if (source === undefined) throw new ToolError(`Print ${archive_id} names no file to print again.`)
  const set = <T>(key: string, value: T | null | undefined) => (value == null ? {} : { [key]: value })
  // The backend answers every field of a choice, null for one not set; print_output's
  // input leaves such a field out.
  const unset = <T extends object>(value: T | null | undefined) =>
    value == null ? null : Object.fromEntries(Object.entries(value).filter(([, field]) => field !== null))
  return {
    ...source,
    ...(seed.printer != null ? { printer: seed.printer } : set('printer_id', seed.printer_id)),
    copies: seed.copies,
    plate_id: seed.plate_id,
    ...(seed.filament_plan
      ? {
          filament_plan: {
            slots: seed.filament_plan.slots,
            force_colour_match: seed.filament_plan.force_colour_match,
          },
        }
      : {}),
    ...(chosen
      ? {
          nozzles: chosen.nozzles,
          ...(chosen.process_name ? { process_name: chosen.process_name } : set('tier', chosen.tier)),
          bed_type: chosen.bed_type,
          ...(again.sliced ? {} : set('filament_overrides', chosen.filament_overrides)),
          ...(chosen.sides && Object.keys(chosen.sides).length > 0 ? { sides: chosen.sides } : {}),
        }
      : {}),
    ...set('project_id', seed.project_id),
    ...set('folder_id', seed.folder_id),
    ...set('options', unset(seed.options)),
    ...(again.sliced
      ? {}
      : {
          ...set('print_sequence', seed.print_sequence),
          ...set('filament_profiles', seed.filament_profiles),
          ...set('supports', unset(seed.supports)),
          ...set('prime_tower', unset(seed.prime_tower)),
          ...set('part_settings', seed.part_settings),
          ...set('process_overrides', seed.process_overrides),
          ...set('filament_settings', seed.filament_settings),
        }),
  }
}

/**
 * The print_output arguments a print's record resolves to (#9480), as print_output's own
 * approval resolves them (a registry printer's Bambuddy id), and print_output's line for them.
 * A print over the LAN has no Bambuddy project (#9562): the recorded one is left out when
 * the printer prints over the LAN now, so print_output does not refuse it.
 */
async function resolvedRun(
  ctx: ToolContext,
  archive_id: number,
  needs: ApprovalNeeds,
): Promise<{ run: PrintOutputArgs; summary: string }> {
  const args = againArgs(archive_id, await printAgainOf(ctx, archive_id)) as PrintOutputArgs
  if (args.project_id != null && (await printsOverLan(ctx, args))) delete args.project_id
  const { input, summary } = await printOutputTool().prepareApproval(args, ctx, needs)
  return { run: input as PrintOutputArgs, summary }
}

const AGAIN_MOVED =
  "if a person approved this call, the print's record, or the printer it names, changed since. Call print_again " +
  'again to ask for a new approval'

export const printHistoryTools: Tool[] = [
  defineTool({
    name: 'list_prints',
    label: 'List prints',
    description:
      "ScadBuddy's print history, newest first: each print's status, printer, times, filament, cover image and the " +
      'parameters that differ from the template defaults; a Bambuddy library file\'s print names the file ' +
      '(`library_file_name`); a print imported onto a model (import_print, or the print watcher: list_auto_imports) ' +
      'names that model (`slug`), and one imported onto a library file names that file. Each print has a row `id`; ' +
      'a LAN start no Bambuddy archive records can be listed with `archive_id` null and its `run_id` (get_print takes an ' +
      "archive id, so it has no detail there). A LAN-only printer's print the watcher recorded: list_lan_auto_imports. " +
      'Filter by template (`slug`) or by one library file (`library_file_id`, not both), ' +
      'Bambuddy `status` (completed, failed, printing, … or deleted_in_bambuddy), `printer_id`, start day ' +
      '(`from`/`to`, inclusive) and text `q` (output, library file or print name, parameter values). Pass ' +
      '`next_cursor` back as `cursor` for the next page: with a narrow filter a page can be short or empty and ' +
      'still have one, so keep going until it is null.',
    input: z.object({
      slug: slug.optional(),
      library_file_id: z.number().int().min(1).optional(),
      status: z.string().min(1).max(64).optional(),
      printer_id: z.number().int().optional(),
      from: day.optional(),
      to: day.optional(),
      q: z.string().min(1).max(200).optional(),
      limit: z.number().int().min(1).max(100).optional(),
      // An archive id from Python's handler, or Go core's opaque base64url cursor (#10126).
      cursor: z.string().regex(/^[A-Za-z0-9_-]{1,512}$/, 'must be a next_cursor from list_prints').optional(),
    }),
    risk: 'read',
    routes: ['GET /api/v1/prints'],
    handler: async (query, { backend }) =>
      json(await ok(backend.GET('/api/v1/prints', { params: { query } }), 'list prints')),
  }),

  defineTool({
    name: 'get_print',
    label: "Read a print's details",
    description:
      'One print: the output it came from (template, revision, exact parameters; for an imported print, `imported`: ' +
      'the model and the source its 3MF came from), its files, photos, timelapse, ' +
      'outcome (status, failure reason, times, filament, cost), runs, the slicing (printer model, bed, layers, ' +
      'nozzle, temperatures, filament per slot), the slicer settings per filament slot the ScadBuddy run set ' +
      '(`part_settings`, #5627: only the request\'s; pass them to print_output again to print with them. A ' +
      'template\'s own part_print_settings, #5626, are not listed and apply again at the reprint), the process ' +
      'settings the run set (`process_overrides`, #2998: only the request\'s; pass them to print_output again; ' +
      'the template\'s print_settings apply again on their own), the filament settings per slot the run set ' +
      '(`filament_settings`, #9179: pass them to print_output again) and Bambuddy\'s ' +
      'record of it, ' +
      'with every other archive field. ' +
      '`printer_media: true` also lists the ' +
      "recordings on the printer, which asks the printer.",
    input: z.object({ archive_id: archiveId, printer_media: z.boolean().optional() }),
    risk: 'read',
    routes: ['GET /api/v1/prints/{archive_id}'],
    handler: async ({ archive_id, printer_media }, { backend }) =>
      json(
        await ok(
          backend.GET('/api/v1/prints/{archive_id}', {
            params: { path: { archive_id }, query: printer_media === undefined ? {} : { printer_media } },
          }),
          `get print ${archive_id}`,
        ),
      ),
  }),

  // ── outward (#311): the print detail page's "Print again" and "Pull timelapse" ──
  defineTool({
    name: 'print_again',
    label: 'Print an earlier print again',
    description:
      "Print a past print again as a print run, as the print detail page's Print again does (#9480): get_print's " +
      "`print_again` names the file (the print's own sliced file while the library still holds it, else its output " +
      'or library file) and the choices it printed with (`seed`: its printer and plate, one copy, its spools, ' +
      'nozzles, quality, options and slicer settings). A sliced file prints as it was sliced, so the slicer ' +
      "settings are left out for it. It runs like print_output: over the LAN where the printer has a path, else " +
      "through Bambuddy's queue, and answers the run (`follow` over the LAN). A choice the print did not record is " +
      'filled as print_output fills it. Refused when get_print has no `print_again` (a print with no file left to print). ' +
      FOLLOW_NAMES,
    input: z.object({
      archive_id: archiveId,
      run: PRINT_OUTPUT_INPUT.optional().describe(
        "Leave out. The print_output arguments the print's record resolves to: the approval fills them in, a " +
          'person approves them, and they run as approved. Sent, they must be what the record resolves to now.',
      ),
    }),
    risk: 'outward',
    bambuddyScope: ['Read Status', 'Manage Library', 'Manage Queue'],
    routes: [
      'GET /api/v1/prints/{archive_id}',
      'POST /api/v1/print/outputs/{output_id}/run',
      'POST /api/v1/print/library/{file_id}/run',
      'GET /api/v1/print/runs/{run_id}',
      'GET /api/v1/printers/{printer_id}',
    ],
    summarize: ({ archive_id }) => `Print print ${archive_id} again, with the choices it printed with`,
    // A person approves the print_output arguments the record resolves to (`run`), worded
    // as print_output words them, so what runs is what was approved: the session gates
    // resolve the record again as the call runs and refuse it as moved when it differs.
    prepareApproval: async ({ archive_id }, ctx, needs) => {
      const { run, summary } = await resolvedRun(ctx, archive_id, needs)
      return { input: { archive_id, run }, summary: `Print print ${archive_id} again. ${summary}` }
    },
    // No flowBinding: a person's approval of a flow's call binds what the backend resolves
    // (flows/print_binding.py), which does not resolve print_again, so a flow's call is
    // approved by its archive and resolved as it runs. print_output's binding names a
    // registry `printer` the script sent, and print_again's arguments name none.
    movedSinceApproval: AGAIN_MOVED,
    waitsMs: (_, ctx) => ACCEPTING_MS + ctx.renderWaitMs,
    // It runs `run` as approved. The record is read again only to check it: a `run` no gate
    // resolved (a flow's run grant runs a script's arguments as sent) must still be what the
    // record resolves to, or nothing runs.
    handler: async ({ archive_id, run }, ctx) => {
      const { run: now } = await resolvedRun(ctx, archive_id, { summary: false })
      if (run !== undefined && canonicalJson(run) !== canonicalJson(now)) {
        throw new ToolError(`print_again was not run: ${AGAIN_MOVED}.`)
      }
      return printOutputTool().execute(run ?? now, ctx)
    },
  }),

  defineTool({
    name: 'pull_print_timelapse',
    label: "Pull a print's timelapse",
    description:
      "Download a timelapse still on the printer and attach it to the print. `filename` is a `remote_files[].name` " +
      'of kind `timelapse` from get_print with `printer_media: true`. It is fetched over FTP from the printer. ' +
      'Refused when the archive was deleted in Bambuddy.',
    input: z.object({
      archive_id: archiveId,
      filename: z.string().min(1).max(255).regex(/^[^/\\]+$/, 'must be a bare file name from printer_media'),
    }),
    risk: 'outward',
    bambuddyScope: ['Read Status', 'Manage Archives'],
    routes: ['POST /api/v1/prints/{archive_id}/timelapse/pull'],
    summarize: ({ archive_id, filename }) => `Pull timelapse ${filename} from the printer onto print ${archive_id}`,
    handler: async ({ archive_id, filename }, ctx) => {
      const pulled = await command(ctx, `pull timelapse ${filename} onto print ${archive_id}`, (headers) =>
        ctx.backend.POST('/api/v1/prints/{archive_id}/timelapse/pull', {
          params: { path: { archive_id } },
          body: { filename },
          headers,
        }),
      )
      return json(isRunning(pulled) ? pulled : { attached: filename })
    },
  }),

  // ── #4698: import a print ScadBuddy did not start (backend/scadbuddy/api/print_imports.py) ──
  defineTool({
    name: 'get_print_sources',
    label: "Find a print's 3MF to import it",
    description:
      'For a Bambuddy archive ScadBuddy did not start (list_print_archives rows with `scadbuddy_print: false`; one ' +
      'still printing too): every place its 3MF can be, each with its name, size, date and whether it is sliced. ' +
      '`archive` is the sliced file Bambuddy keeps, `archive_source` the slicer project attached to the archive, ' +
      '`library` a Bambuddy library file with the same name (`matched_by: hash` when its bytes are the printed ' +
      'file), `printer` the printer\'s storage. A source that cannot be used says why (`reason`). `printer: true` ' +
      'also reads the printer over FTP, which reaches the printer, so that call waits for a person\'s approval. ' +
      'Also `linked` (what the archive is a print of already), and from the job\'s name `suggested_models` and ' +
      "`suggested_library_files` (files of ScadBuddy's own library, #6394). Show " +
      'the sources to the user and let them choose; then import_print.',
    input: z.object({
      archive_id: archiveId.describe("A Bambuddy archive's id, as list_print_archives returns it"),
      printer: z.boolean().optional(),
    }),
    risk: 'read',
    // Control Printer only for `printer: true`, which reads the printer's storage over FTP.
    bambuddyScope: ['Read Status', 'Control Printer'],
    routes: ['GET /api/v1/print-imports/{archive_id}/sources'],
    summarize: ({ archive_id, printer }) =>
      printer ? `Read the printer's storage for the 3MF of print ${archive_id}` : `List the sources of print ${archive_id}`,
    handler: async ({ archive_id, printer }, { backend }) =>
      json(
        await ok(
          backend.GET('/api/v1/print-imports/{archive_id}/sources', {
            params: { path: { archive_id }, query: printer === undefined ? {} : { printer } },
          }),
          `list the sources of print ${archive_id}`,
        ),
      ),
  }),

  defineTool({
    name: 'list_auto_imports',
    label: 'List the prints the print watcher imported',
    description:
      'The prints the print watcher (#4699) imported, ScadBuddy not having started them, newest archive first: each ' +
      'it linked to a model (`state: linked`, with `matched_by`: an earlier import of the same file, or the job\'s ' +
      'name), and each it put in the Unsorted imports inbox (`state: inbox`, with `reason` and the models the job\'s ' +
      'name suggests), and each a person or the assistant dismissed from it (`state: dismissed`). `state: inbox` is ' +
      'the Unsorted imports list. To link an inbox print, show the user the suggestions, then import_print; to ' +
      'take one out of the inbox, dismiss_auto_import. The prints on printers with no Bambuddy link have no ' +
      'archive and are list_lan_auto_imports\'s. Answers `items`, ' +
      'and `next_cursor` when the page was full: pass it back as `cursor` for the next page.',
    input: z.object({
      state: z.enum(['linked', 'inbox', 'dismissed']).optional(),
      limit: z.number().int().min(1).max(200).optional(),
      cursor: z.string().regex(/^[1-9][0-9]{0,17}$/, 'must be a next_cursor from list_auto_imports').optional(),
    }),
    risk: 'read',
    routes: ['GET /api/v1/print-imports/auto'],
    summarize: ({ state }) => (state === 'inbox' ? 'List the Unsorted imports inbox' : 'List the prints the print watcher imported'),
    handler: async ({ state, limit, cursor }, { backend }) => {
      const size = limit ?? AUTO_IMPORTS_PAGE
      const items = await ok(
        backend.GET('/api/v1/print-imports/auto', {
          params: { query: { ...(state === undefined ? {} : { state }), limit: size, ...(cursor === undefined ? {} : { before: Number(cursor) }) } },
        }),
        'list the prints the print watcher imported',
      )
      // The route pages by the last archive read (`before`); a full page may have more after it.
      const last = items.at(-1)
      return json({ items, ...(items.length === size && last ? { next_cursor: String(last.archive_id) } : {}) })
    },
  }),

  defineTool({
    name: 'dismiss_auto_import',
    label: 'Dismiss a print from Unsorted imports',
    description:
      'Take a print out of the Unsorted imports inbox (list_auto_imports `state: inbox`): its row becomes ' +
      '`dismissed`, and the print watcher never takes the archive again. It reaches no printer and no Bambuddy; ' +
      'import_print can still link the print later. Dismiss only a print the user said is not worth keeping. A ' +
      'print dismissed before gives the same answer; a print linked to a model, an output or a library file is ' +
      'refused (409), and an archive the watcher never took is 404.',
    input: z.object({ archive_id: archiveId.describe("The inbox print's archive id, as list_auto_imports returns it") }),
    risk: 'write',
    routes: ['POST /api/v1/print-imports/auto/{archive_id}/dismiss'],
    summarize: ({ archive_id }) => `Dismiss print ${archive_id} from Unsorted imports`,
    handler: async ({ archive_id }, { backend }) =>
      json(
        await ok(
          backend.POST('/api/v1/print-imports/auto/{archive_id}/dismiss', { params: { path: { archive_id } } }),
          `dismiss print ${archive_id} from Unsorted imports`,
        ),
      ),
  }),

  // ── #6041: the prints the watcher recorded on LAN-only printers (no Bambuddy archive) ──
  defineTool({
    name: 'list_lan_auto_imports',
    label: "List the LAN-only printers' watched prints",
    description:
      'The prints the print watcher (#4699) recorded on printers with no Bambuddy link, newest record first. Such a ' +
      'print has no Bambuddy archive: each record has an `id` of its own, apart from the archive ids of ' +
      'list_auto_imports, and names its printer (`printer_id`, `printer_name`) and job (`subtask_name`). `state` ' +
      'is `linked` (to a model, `slug`, or a library file, `linked_library_file_id`, with `matched_by`: an earlier ' +
      'import of the same file, the job\'s name, or `import`, a link), `inbox` (Unsorted imports, with `reason` and ' +
      'the models the job\'s name suggests) or `dismissed`. `library_file_id` is the printer\'s file the watcher ' +
      'kept, not what the print is linked to. `slug` keeps only the records linked to that model, ' +
      '`linked_library_file_id` those linked to that library file; such a print is not in list_prints. To link an ' +
      'inbox record, show the user what get_lan_print_sources suggests, then link_lan_auto_import (not ' +
      'import_print: there is no archive); ' +
      'to take one out of the inbox, dismiss_lan_auto_import. Answers `items`, and `next_cursor` when the page ' +
      'was full: pass it back as `cursor` for the next page.',
    input: z.object({
      state: z.enum(['linked', 'inbox', 'dismissed']).optional(),
      slug: slug.optional(),
      linked_library_file_id: z.number().int().min(NATIVE_ID_BASE).optional().describe("A file of ScadBuddy's own library"),
      limit: z.number().int().min(1).max(200).optional(),
      cursor: z.string().regex(/^[1-9][0-9]{0,17}$/, 'must be a next_cursor from list_lan_auto_imports').optional(),
    }),
    risk: 'read',
    routes: ['GET /api/v1/print-imports/auto/lan'],
    summarize: ({ state }) =>
      state === 'inbox'
        ? "List the LAN-only printers' Unsorted imports"
        : 'List the prints the print watcher recorded on LAN-only printers',
    handler: async ({ state, slug: model, linked_library_file_id, limit, cursor }, { backend }) => {
      const size = limit ?? AUTO_IMPORTS_PAGE
      const items = await ok(
        backend.GET('/api/v1/print-imports/auto/lan', {
          params: {
            query: {
              ...(state === undefined ? {} : { state }),
              ...(model === undefined ? {} : { slug: model }),
              ...(linked_library_file_id === undefined ? {} : { linked_library_file_id }),
              limit: size,
              ...(cursor === undefined ? {} : { before: Number(cursor) }),
            },
          },
        }),
        'list the prints the print watcher recorded on LAN-only printers',
      )
      // The route pages by the last record read (`before`); a full page may have more after it.
      const last = items.at(-1)
      return json({ items, ...(items.length === size && last?.id ? { next_cursor: String(last.id) } : {}) })
    },
  }),

  defineTool({
    name: 'get_lan_print_sources',
    label: "Find a LAN-only print's link targets",
    description:
      "What a LAN-only printer's print (list_lan_auto_imports) can be linked to with link_lan_auto_import, as " +
      "get_print_sources says of an archive's: the models and the files of ScadBuddy's own library its job's name " +
      'suggests (`suggested_models`, `suggested_library_files`), and `new_model_refusal`, why no new model can be ' +
      'made from its file, or null when one can. `sources` is its one source, the printer file the print watcher ' +
      'kept, or why it kept none (`reason`); then it can be linked to a model or a file, but makes no new model. It reaches no printer and no Bambuddy. 404 ' +
      'for no such record.',
    input: z.object({ id: z.number().int().min(1).describe("The record's id, as list_lan_auto_imports returns it") }),
    risk: 'read',
    routes: ['GET /api/v1/print-imports/auto/lan/{record_id}/sources'],
    summarize: ({ id }) => `Find what LAN print ${id} can be linked to`,
    handler: async ({ id }, { backend }) =>
      json(
        await ok(
          backend.GET('/api/v1/print-imports/auto/lan/{record_id}/sources', { params: { path: { record_id: id } } }),
          `find what LAN print ${id} can be linked to`,
        ),
      ),
  }),

  defineTool({
    name: 'dismiss_lan_auto_import',
    label: "Dismiss a LAN-only printer's unsorted print",
    description:
      "Take a LAN-only printer's print out of the Unsorted imports inbox (list_lan_auto_imports `state: inbox`): " +
      'its record becomes `dismissed`. It reaches no printer and no Bambuddy; link_lan_auto_import can still link ' +
      'it later. Dismiss only a print the user said is not worth keeping. A print dismissed before gives the same ' +
      'answer; a print linked to a model or a library file that is there is refused (409), and no such record is 404.',
    input: z.object({ id: z.number().int().min(1).describe("The record's id, as list_lan_auto_imports returns it") }),
    risk: 'write',
    routes: ['POST /api/v1/print-imports/auto/lan/{record_id}/dismiss'],
    summarize: ({ id }) => `Dismiss LAN print ${id} from Unsorted imports`,
    handler: async ({ id }, { backend }) =>
      json(
        await ok(
          backend.POST('/api/v1/print-imports/auto/lan/{record_id}/dismiss', { params: { path: { record_id: id } } }),
          `dismiss LAN print ${id} from Unsorted imports`,
        ),
      ),
  }),

  defineTool({
    name: 'link_lan_auto_import',
    label: "Link a LAN-only printer's print",
    description:
      "Link a LAN-only printer's print (list_lan_auto_imports) to what the user chose: its record becomes " +
      '`linked`, with `matched_by: import`. Give exactly one target, as for import_print: a model that exists ' +
      "(`slug`), a new mesh model made from the print's 3MF (`new_model: {name}`; refused for a sliced file, which " +
      "has no meshes, or when the print watcher kept no 3MF), or a file of ScadBuddy's own library that is not in the trash and is not a print run's " +
      'per-print copy (`library_file_id`, an id of 1000000000 or more; #11567). get_lan_print_sources suggests ' +
      "models and files by the job's name. Its one source is the printer file the print watcher kept in ScadBuddy's " +
      'own library, so there is none to give, and no printer or Bambuddy is reached. An inbox or a dismissed print ' +
      'can be linked, with or without a kept file; one linked to the same target already gives the same answer. ' +
      'Refused (409) when it is linked to another target that is there; 404 for no such record, model or ' +
      "file. The linked print is not on the model's Prints tab or in the library file's prints (list_prints): it is " +
      'in Activity and list_lan_auto_imports.',
    input: z.object({
      id: z.number().int().min(1).describe("The record's id, as list_lan_auto_imports returns it"),
      slug: slug.optional(),
      new_model: newModel.optional(),
      library_file_id: z
        .number()
        .int()
        .min(NATIVE_ID_BASE)
        .optional()
        .describe("A file of ScadBuddy's own library to link to, in place of a model"),
    }),
    risk: 'write',
    routes: ['POST /api/v1/print-imports/auto/lan/{record_id}/link'],
    summarize: ({ id, ...target }) => `Link LAN print ${id} to ${targetName(target)}`,
    handler: async ({ id, ...body }, ctx) => {
      requireOneTarget(body)
      return json(
        await linkPrint(
          ctx,
          { print: `LAN print ${id}`, label: `link LAN print ${id}`, tool: 'link_lan_auto_import', field: 'subtask_name' },
          (headers) =>
            ctx.backend.POST('/api/v1/print-imports/auto/lan/{record_id}/link', {
              params: { path: { record_id: id } },
              body,
              headers,
            }),
        ),
      )
    },
  }),

  defineTool({
    name: 'import_print',
    label: 'Import a print onto a model or a library file',
    description:
      'Make a Bambuddy archive ScadBuddy did not start a ScadBuddy print of a model or of a library file, so ' +
      'get_print, its photos, timelapse, attachments, workspace_save print_image/print_timelapse and Print again ' +
      "work, and it shows on the model's Prints tab or in the library file's prints. `source` is one " +
      'get_print_sources lists as available, the one the user chose (where the 3MF is read from): ' +
      '`{kind: archive}`, `{kind: archive_source}`, `{kind: library, library_file_id}` or `{kind: printer, path}`. ' +
      'Give exactly one target: a model that exists (`slug`), a new mesh model made from the 3MF ' +
      '(`new_model: {name}`; a sliced file has no meshes, so choose an unsliced one), or a file of ScadBuddy\'s ' +
      'own library that is not in the trash and is not a print run\'s per-print copy, which the route refuses ' +
      '(`library_file_id`, an id of 1000000000 or more; #6394). A `printer` ' +
      "source reads the file over FTP and keeps it in Bambuddy's library inbox, so that call waits for a person's " +
      'approval. Importing the same archive onto the same target again answers the first import; another target ' +
      'is refused, naming the owner.',
    input: z.object({
      archive_id: archiveId.describe("A Bambuddy archive's id, as list_print_archives returns it"),
      source: z.object({
        kind: z.enum(['archive', 'archive_source', 'library', 'printer']),
        library_file_id: z.number().int().min(1).optional(),
        path: z.string().min(1).max(1024).optional(),
      }),
      slug: slug.optional(),
      new_model: newModel.optional(),
      library_file_id: z
        .number()
        .int()
        .min(NATIVE_ID_BASE)
        .optional()
        .describe("A file of ScadBuddy's own library to import onto (#6394), in place of a model"),
    }),
    risk: 'write',
    // Only a `printer` source needs the last two: read over FTP, kept in the library inbox.
    bambuddyScope: ['Read Status', 'Control Printer', 'Manage Library'],
    routes: ['POST /api/v1/print-imports/{archive_id}'],
    summarize: ({ archive_id, source, ...target }) =>
      `Import print ${archive_id} from its ${source.kind} file onto ${targetName(target)}`,
    handler: async ({ archive_id, ...body }, ctx) => {
      requireOneTarget(body)
      return json(
        await linkPrint(
          ctx,
          { print: `print ${archive_id}`, label: `import print ${archive_id}`, tool: 'import_print', field: 'archive_id' },
          (headers) =>
            ctx.backend.POST('/api/v1/print-imports/{archive_id}', { params: { path: { archive_id } }, body, headers }),
        ),
      )
    },
  }),

  // ── read (#1053): a Bambuddy write still running when its tool returned ──
  defineTool({
    name: 'get_operation',
    label: 'Check a Bambuddy write',
    description:
      "Read a Bambuddy write (a send, project filing, a timelapse pull) that was still running when its " +
      'tool returned: its status, and its result or error once it ended.',
    input: z.object({ operation_id: z.string().regex(/^[0-9a-f]{32}$/).describe('The operation id the tool named') }),
    risk: 'read',
    routes: ['GET /api/v1/operations/{operation_id}'],
    handler: async ({ operation_id }, { backend }) =>
      json(
        await ok(
          backend.GET('/api/v1/operations/{operation_id}', { params: { path: { operation_id } } }),
          `get operation ${operation_id}`,
        ),
      ),
  }),
]

// Print media (issue #307): a Bambuddy archive's images, timelapse and files,
// through ScadBuddy's proxy so the API key stays server-side. Routes:
// backend/scadbuddy/api/prints.py.

/** backend/scadbuddy/api/prints.py `PHOTO_NAME`. */
const photoName = z
  .string()
  .regex(/^[A-Za-z0-9_-]+\.(jpg|jpeg|png|webp)$/, 'must be a photo file name from the archive, e.g. finish_<ts>_<hex>.jpg')

export const printMediaTools: Tool[] = [
  defineTool({
    name: 'get_print_image',
    label: "See a print's picture",
    description:
      "A print's image: with `photo` one of its archive photos (the finish photo is named finish_<ts>_<hex>.jpg), " +
      'with `plate` the slicer image of that plate (1-based), otherwise its thumbnail.',
    input: z.object({ archive_id: archiveId, photo: photoName.optional(), plate: z.number().int().min(1).optional() }),
    risk: 'read',
    routes: [
      'GET /api/v1/prints/{archive_id}/photos/{filename}',
      'GET /api/v1/prints/{archive_id}/plates/{index}/thumbnail',
      'GET /api/v1/prints/{archive_id}/thumbnail',
    ],
    handler: async ({ archive_id, photo, plate }, ctx) => {
      if (photo !== undefined && plate !== undefined) throw new ToolError('give a photo or a plate, not both')
      if (photo !== undefined) {
        return binaryImage(
          ctx.backend.GET('/api/v1/prints/{archive_id}/photos/{filename}', {
            params: { path: { archive_id, filename: photo } },
            parseAs: 'stream',
          }),
          `get photo ${photo} of print ${archive_id}`,
          ctx,
          { path: `/api/v1/prints/${archive_id}/photos/${photo}`, name: photo, fallbackType: 'image/jpeg' },
        )
      }
      if (plate !== undefined) {
        return binaryImage(
          ctx.backend.GET('/api/v1/prints/{archive_id}/plates/{index}/thumbnail', {
            params: { path: { archive_id, index: plate } },
            parseAs: 'stream',
          }),
          `get plate ${plate} image of print ${archive_id}`,
          ctx,
          {
            path: `/api/v1/prints/${archive_id}/plates/${plate}/thumbnail`,
            name: `print-${archive_id}-plate-${plate}.png`,
            fallbackType: 'image/png',
          },
        )
      }
      return binaryImage(
        ctx.backend.GET('/api/v1/prints/{archive_id}/thumbnail', { params: { path: { archive_id } }, parseAs: 'stream' }),
        `get thumbnail of print ${archive_id}`,
        ctx,
        { path: `/api/v1/prints/${archive_id}/thumbnail`, name: `print-${archive_id}.png`, fallbackType: 'image/png' },
      )
    },
  }),

  defineTool({
    name: 'get_print_timelapse',
    label: "Get a print's timelapse",
    description:
      "A print's timelapse video. Usually too large to inline, so it comes back as a link to fetch (it supports Range).",
    input: z.object({ archive_id: archiveId }),
    risk: 'read',
    routes: ['GET /api/v1/prints/{archive_id}/timelapse'],
    handler: async ({ archive_id }, ctx) =>
      binary(
        ctx.backend.GET('/api/v1/prints/{archive_id}/timelapse', { params: { path: { archive_id } }, parseAs: 'stream' }),
        `get timelapse of print ${archive_id}`,
        ctx,
        { path: `/api/v1/prints/${archive_id}/timelapse`, name: `print-${archive_id}.mp4`, fallbackType: 'video/mp4' },
        (bytes, mimeType) => blob(`scadbuddy://prints/${archive_id}/timelapse`, bytes, mimeType),
      ),
  }),

  defineTool({
    name: 'download_print_file',
    label: "Download a print's file",
    description:
      "A print's `sliced` file (what the printer ran) or its `source` slicer project 3MF, embedded as a resource; " +
      'when it is too large to inline, a link to fetch it instead.',
    input: z.object({ archive_id: archiveId, file: z.enum(['sliced', 'source']) }),
    risk: 'read',
    routes: ['GET /api/v1/prints/{archive_id}/files/sliced', 'GET /api/v1/prints/{archive_id}/files/source'],
    handler: async ({ archive_id, file }, ctx) =>
      binary(
        file === 'sliced'
          ? ctx.backend.GET('/api/v1/prints/{archive_id}/files/sliced', { params: { path: { archive_id } }, parseAs: 'stream' })
          : ctx.backend.GET('/api/v1/prints/{archive_id}/files/source', { params: { path: { archive_id } }, parseAs: 'stream' }),
        `download the ${file} file of print ${archive_id}`,
        ctx,
        {
          path: `/api/v1/prints/${archive_id}/files/${file}`,
          name: `print-${archive_id}-${file}.3mf`,
          fallbackType: 'model/3mf',
        },
        (bytes, mimeType) => blob(`scadbuddy://prints/${archive_id}/files/${file}`, bytes, mimeType),
      ),
  }),
]
