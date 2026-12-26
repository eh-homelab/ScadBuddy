import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { z } from 'zod'
import { ACCEPTING_MS, command, reattach, reattachFollowing, RESPOND_ASYNC } from './command.js'
import { binaryImage } from './binary.js'
import type { BackendClient } from '../api/backend.js'
import { librarySearchClient, rankedUnserved } from '../api/librarySearch.js'
import { printLibraryFileClient } from '../api/printLibraryFile.js'
import type { components } from '../api/schema.js'
import { ok } from './call.js'
import { outputId, slug } from './common.js'
import { type ApprovalNeeds, defineTool, idempotencyKey, json, type Tool, type ToolContext, ToolError, toolErrorText } from './registry.js'
import { backendPage, page, PAGED, pageInput, totalCount } from './pagination.js'
import { printerNowNote, type PrinterNowNote } from './printerNow.js'
import { uploadInit, uploadName, withSent, workspaceFile, workspacePathInput, workspaceShaInput } from './workspaceUploads.js'
import { errorName } from '../telemetry/scrub.js'

// Bambuddy (issue #251, spec D8): ScadBuddy's own tools over its backend's
// Bambuddy client, so the API key stays server-side and the backend's
// scope-aware errors (backend/scadbuddy/bambuddy/errors.py) reach the agent
// unchanged. Routes: backend/scadbuddy/api/printing.py and outputs.py, and
// library_print.py for a file already in Bambuddy's library (#1756).
//
// - Print flow, outward: anything that uploads to, creates in, or queues on
//   Bambuddy goes through the approval gate (spec §8.2).
// - The print flow is spool-first (#335, docs/superpowers/specs/
//   2026-09-27-spool-first-print-design.md): spools, nozzles, quality and plate
//   are chosen, and the backend's resolver derives Bambu's printer, process and
//   filament presets from them. There are no pipelines, presets or eligibility
//   tools any more: their routes went with the pipeline picker (that spec §7,
//   "Removed from the dialog"). send_to_bambuddy only uploads to the library
//   (#312).
// - Farm context, read: printers and live status (get_print_targets in
//   settings.ts), the print dialog's choices (get_print_choices), spools with
//   per-slot remaining grams (get_print_filaments), print progress, and a
//   printer's current camera frame (get_printer_camera, #796), and its recorded
//   camera's feed state (get_printer_camera_state, #7330). The queue, the
//   print archive, aggregate stats and the whole spool inventory are farm.ts
//   (#1912).
// - Printer control (pause/stop/lights/motion/G-code) is out of scope.

const nullable = <T extends z.ZodType>(schema: T) => schema.nullable().optional()

/** The plate-clear route's `code` for a wait that has ended (backend `api/printing.py` `BLOCK_ENDED`). */
const BLOCK_ENDED = 'block_ended'

/** Print run ids are 32 lowercase hex digits (`run_id` in backend/openapi.json). */
const runId = z
  .string()
  .regex(/^[0-9a-f]{32}$/, 'must be a print run id: 32 lowercase hex digits, as print_output returns it')
  .describe('Print run id, as print_output returns it')

type PrintRun = Awaited<ReturnType<typeof getRun>>

export { RUN_REATTEMPTS } from './command.js'

// What a print is of (#1749, #1756): an output, or a file already in Bambuddy's library.
// A library-file print is an ordinary print; only the 3MF it slices comes from elsewhere,
// so every print tool takes either, and only the route differs.

export const libraryFileId = z
  .number()
  .int()
  .min(1)
  .describe("A Bambuddy library file's `id` (list_library), in place of output_id")

/** The two sources a print tool takes, exactly one of them per call. */
export const sourceShape = { output_id: outputId.optional(), library_file_id: libraryFileId.optional() }

/**
 * #6395 — the backend's `print_library/associations.py` `RELATIONS`, which is the one list;
 * `test/libraryAssociations.test.ts` fails when this copy differs from the API's spec.
 */
export const ASSOCIATION_RELATIONS = ['output_of', 'variant_of', 'source_of', 'related_to'] as const

export const ONE_SOURCE = 'name one source: output_id or library_file_id'

/** A print tool's input: `shape` plus its source, refused at parse time unless it names exactly one. */
export function withSource<S extends z.ZodRawShape>(shape: S) {
  return z
    .object({ ...sourceShape, ...shape })
    .refine(
      (o) => {
        // `o` is generic over `shape`; only the two source fields matter here.
        const { output_id, library_file_id } = o as { output_id?: unknown; library_file_id?: unknown }
        return (output_id === undefined) !== (library_file_id === undefined)
      },
      { message: ONE_SOURCE },
    )
}

export type Source = { kind: 'output'; id: string } | { kind: 'library'; id: number }

export function sourceOf(args: { output_id?: string | undefined; library_file_id?: number | undefined }): Source {
  if (args.library_file_id !== undefined) return { kind: 'library', id: args.library_file_id }
  if (args.output_id !== undefined) return { kind: 'output', id: args.output_id }
  throw new ToolError(ONE_SOURCE)
}

/** How a source is named in an approval line, a title or an error. */
export function sourceName(args: { output_id?: string | undefined; library_file_id?: number | undefined }): string {
  return args.library_file_id !== undefined ? `library file ${args.library_file_id}` : `output ${args.output_id ?? ''}`
}

/** #1899 — a print's supports, as its approval line names them. */
function supportsPhrase(
  supports: { enabled: boolean; type?: string; threshold_angle?: number; on_build_plate_only?: boolean } | undefined,
): string {
  if (supports === undefined) return ''
  if (!supports.enabled) return ', without supports'
  return (
    (supports.type === undefined ? ', with supports' : `, with ${supports.type} supports`) +
    `${supports.threshold_angle === undefined ? '' : ` at ${supports.threshold_angle}°`}` +
    `${supports.on_build_plate_only === true ? ' on the build plate only' : supports.on_build_plate_only === false ? ', from the model too' : ''}`
  )
}

function towerPhrase(tower: { enabled: boolean; no_sparse_layers?: boolean } | undefined): string {
  if (tower === undefined) return ''
  if (!tower.enabled) return ', without a prime tower'
  return (
    ', with a prime tower' +
    (tower.no_sparse_layers === true ? ' (no sparse layers)' : tower.no_sparse_layers === false ? ' (sparse layers too)' : '')
  )
}

/**
 * #4673 — the supports, prime tower and print sequence a quote or an item's print names, in its
 * line; #2998: and its process overrides.
 */
export function setupPhrase(args: {
  supports?: { enabled: boolean; type?: string; threshold_angle?: number; on_build_plate_only?: boolean } | undefined
  prime_tower?: { enabled: boolean; no_sparse_layers?: boolean } | undefined
  print_sequence?: string | undefined
  process_overrides?: Record<string, unknown> | undefined
  filament_settings?: Record<string, Record<string, unknown>> | undefined
  filament_process_values?: boolean | undefined
  repair_mesh?: boolean | undefined
  file_settings?: boolean | undefined
}): string {
  return (
    supportsPhrase(args.supports) +
    towerPhrase(args.prime_tower) +
    (args.print_sequence === undefined ? '' : `, printed ${args.print_sequence}`) +
    processOverridesPhrase(args.process_overrides) +
    filamentSettingsPhrase(args.filament_settings) +
    (args.filament_process_values === false ? ', without the filament process values' : '') +
    (args.repair_mesh === true ? ', with the mesh repaired first' : '') +
    (args.file_settings === false ? ", without the file's own settings" : '')
  )
}

/** The folder a library move or copy names, in its approval line (#2670). */
function folderName(folderId: number | undefined, folderPath: string | undefined): string {
  if (folderId !== undefined) return `library folder ${folderId}`
  if (folderPath?.replaceAll('/', '').trim()) return `library folder ${JSON.stringify(folderPath)}`
  return "the library's top level"
}

type PrinterQuery = { printer_id?: number | undefined; printer?: string | undefined }
type FilamentQuery = PrinterQuery & { plate_id?: number | undefined; all_plates?: boolean | undefined }

/**
 * A registry printer's `id` (list_printers, get_printers_now), as every dialog read and the
 * run take it (#3823): on a row a run reaches over the LAN (#4646) the reads are the
 * native path's, its trays for spools, and ask Bambuddy nothing.
 */
const registryPrinter = z.string().uuid()

function getChoices(ctx: ToolContext, source: Source, query: PrinterQuery) {
  return source.kind === 'library'
    ? ok(
        ctx.backend.GET('/api/v1/print/library/{file_id}/choices', { params: { path: { file_id: source.id }, query } }),
        `get print choices for library file ${source.id}`,
      )
    : ok(
        ctx.backend.GET('/api/v1/print/outputs/{output_id}/choices', { params: { path: { output_id: source.id }, query } }),
        `get print choices for ${source.id}`,
      )
}

/**
 * #4660 — whether a linked registry row prints over the LAN, as the backend decides it
 * (`lan_printers` in the choices, the server's `hot_path_native`), never the tool's guess.
 */
async function linkedNative(ctx: ToolContext, source: Source, printer: string, printerId: number | undefined): Promise<boolean> {
  const view = await getChoices(ctx, source, { printer_id: printerId, printer })
  return view.lan_printers?.includes(printer) ?? false
}

/** The source's plates: for an output its 3MF's, for a library file what Bambuddy reads from it. */
export function getPlates(ctx: Pick<ToolContext, 'backend'>, source: Source) {
  return source.kind === 'library'
    ? ok(
        ctx.backend.GET('/api/v1/print/library/{file_id}/plates', { params: { path: { file_id: source.id } } }),
        `get plates of library file ${source.id}`,
      )
    : ok(
        ctx.backend.GET('/api/v1/outputs/{output_id}/plates', { params: { path: { output_id: source.id } } }),
        `get plates of ${source.id}`,
      )
}

function getFilaments(ctx: ToolContext, source: Source, query: FilamentQuery) {
  return source.kind === 'library'
    ? ok(
        ctx.backend.GET('/api/v1/print/library/{file_id}/filaments', { params: { path: { file_id: source.id }, query } }),
        `get filaments for library file ${source.id}`,
      )
    : ok(
        ctx.backend.GET('/api/v1/print/outputs/{output_id}/filaments', { params: { path: { output_id: source.id }, query } }),
        `get filaments for ${source.id}`,
      )
}

async function getRun(ctx: ToolContext, id: string) {
  return ok(
    ctx.backend.GET('/api/v1/print/runs/{run_id}', { params: { path: { run_id: id } }, signal: ctx.signal }),
    `get print run ${id}`,
  )
}

/**
 * `POST .../run` answers 202 and slices in the background (#470): follow the
 * run until it ends or `renderWaitMs` passes, as render_model follows a render.
 * A read that stays unanswered names the run, so it is followed, not printed again.
 */
async function waitForRun(ctx: ToolContext, run: PrintRun): Promise<PrintRun> {
  const deadline = performance.now() + ctx.renderWaitMs
  for (let step = 1; run.status === 'running' && performance.now() < deadline; step++) {
    await ctx.progress(step, undefined, 'print run: slicing and queueing')
    await sleep(ctx.pollIntervalMs, undefined, { signal: ctx.signal })
    const id = run.id
    try {
      run = await reattach(
        ctx,
        () => ctx.backend.GET('/api/v1/print/runs/{run_id}', { params: { path: { run_id: id } }, signal: ctx.signal }),
        `get print run ${id}`,
      )
    } catch (caught) {
      if (ctx.signal.aborted) throw caught
      const reason = caught instanceof Error ? caught.message : String(caught)
      throw new ToolError(
        `print run ${id} was started, but reading it failed: ${reason}. ` +
          'Follow it with get_print_run; calling print_output again would be a second print.',
      )
    }
  }
  return run
}

/** #4660 — what a `follow` handle's names are, said where a tool returns one. */
export const FOLLOW_NAMES =
  "A `follow` handle's `subtask_names` are the names the printer started the plates under, as its screen " +
  'shows them, for telling the plates apart: they are not an input of get_print_progress, which takes only ' +
  'the `output_id` or `library_file_id`, and filter nothing.'

/**
 * #4646 — a run that printed over the LAN (`result.path` `native`) queued nothing on
 * Bambuddy: its result carries no queue item ids or Bambuddy URL, and the print is
 * followed by its subject's progress, which reads the LAN report (`FollowPrint`), the
 * plates by the `subtask_name` each started under. A Bambuddy run is returned as it is.
 */
export function followed(run: PrintRun) {
  const result = run.result
  if (run.status !== 'succeeded' || result?.path !== 'native') return run
  const { queue_item_ids: _queued, bambuddy_url: _url, ...rest } = result
  // `output_id` is the run's subject as clients read it: an output's id, or `library:<file id>`.
  const library = run.output_id.startsWith('library:')
  return {
    ...run,
    result: rest,
    path: 'native' as const,
    follow: {
      tool: 'get_print_progress',
      ...(library ? { library_file_id: Number(run.output_id.slice('library:'.length)) } : { output_id: run.output_id }),
      subtask_names: (rest.lan ?? []).map((plate) => plate.subtask_name),
    },
  }
}

/** #10166: what the analyzers found over a print, as print_output answers it. */
type PrintAnalysis = {
  headline: string
  findings: { key: string; severity: string; title: string; message: string; status: string; fixes: string[] }[]
  skipped: { id: string; title: string; missing: string[] }[]
  /** #10191: which mesh the mesh checks judged; `repaired` for a print that repairs it. */
  mesh: string
  /** #10218: why the repair the print asks for did not run on the file; set with `mesh: not_repaired`. */
  mesh_skipped?: string
  /** #10218: what `mesh: not_repaired` means for the findings, in words. */
  mesh_note?: string
}

/**
 * #10218: said with `mesh: not_repaired`, by the report's `mesh_skipped` (backend
 * `render/repair.py` `FileSkip`). The findings are then the file's as found. A repair
 * that could not run (`unavailable`) has no note: it starts no print (#10219).
 */
export const MESH_NOT_REPAIRED_NOTES: Record<string, string> = {
  layout: 'The mesh was not repaired, because ScadBuddy did not lay out this file. The mesh checks judged the mesh as found.',
  too_large: 'The mesh was not repaired, because the file is too large. The mesh checks judged the mesh as found.',
  unreadable: 'The mesh was not repaired, because the repair cannot read the file. The mesh checks judged the mesh as found.',
}
export const MESH_NOT_REPAIRED_NOTE = 'The mesh was not repaired. The mesh checks judged the mesh as found.'

/** The request fields the analyzers judge a print by (backend `api/accepted_fixes.py` `analysis_request`). */
type AnalysedRun = Pick<
  components['schemas']['AnalysisRequest'],
  | 'printer_id'
  | 'printer'
  | 'filament_plan'
  | 'choices'
  | 'plate_id'
  | 'all_plates'
  | 'copies'
  | 'options'
  | 'path'
  | 'prime_tower'
  | 'print_sequence'
  | 'supports'
  | 'process_overrides'
  | 'repair_mesh'
  | 'file_settings'
>

/**
 * #10166: the analyzers over the print as it will run, before anything is sliced. An
 * open error-severity finding refuses the print: a person decides it first, by an
 * accepted fix or an `ignore` decision, as the print dialog records its decisions. A
 * failed read of the analyzers fails the call, so no print starts unchecked.
 *
 * #10191: a print that repairs the mesh is judged on the repaired mesh, as the print
 * dialog judges it. While the repair runs the report holds no mesh finding
 * (`mesh: repair_pending`), so it is read again, at most `REPAIR_CHECKS` times; a
 * repair that outlasts them refuses the print, which the mesh checks did not judge.
 *
 * #10194: the run answers before a large file's mesh is measured (`geometry_pending`,
 * the mesh checks in `skipped`). It is read again the same way, and a measurement
 * that outlasts the reads refuses the print.
 *
 * #10293: the run answers before a multi-plate file is laid out for plate fit
 * (`plate_fit_pending`, plate fit in `skipped`). It is read again the same way, and a
 * layout that outlasts the reads refuses the print.
 *
 * #10219: a repair that could not run (`mesh: not_repaired`, `mesh_skipped:
 * unavailable`) refuses the print too: its slice would end with the backend's
 * `mesh_repair_failed` problem.
 */
async function analysePrint(ctx: ToolContext, source: Source, name: string, request: AnalysedRun): Promise<PrintAnalysis> {
  const read = () =>
    ok(
      ctx.backend.POST('/api/v1/analyzers/run', {
        signal: ctx.signal,
        body: {
          target: source.kind === 'library' ? { library_file_id: source.id } : { output_id: source.id },
          request,
          detail: 'simple',
        },
      }),
      `run the analyzers before printing ${name}`,
    )
  const waiting = (r: { mesh?: string; geometry_pending?: boolean; plate_fit_pending?: boolean }) =>
    r.mesh === 'repair_pending' || r.geometry_pending === true || r.plate_fit_pending === true
  let report = await read()
  for (let reads = 1; waiting(report) && reads < REPAIR_CHECKS; reads += 1) report = await read()
  if (report.mesh === 'repair_pending') {
    throw new ToolError(
      `print ${name} was not started: the mesh repair of this file is still running, so the mesh checks did not ` +
        'judge the repaired mesh. Call print_output again in a minute. Nothing was sliced or sent.',
    )
  }
  if (report.geometry_pending === true) {
    throw new ToolError(
      `print ${name} was not started: the mesh of this file is still being measured, so the mesh checks did not ` +
        'run. Call print_output again in a minute. Nothing was sliced or sent.',
    )
  }
  if (report.plate_fit_pending === true) {
    // #10293: plate fit is an error-level check, so a print it did not judge does not start.
    throw new ToolError(
      `print ${name} was not started: the file is still laid out for the printer, so plate fit did not run. ` +
        'Call print_output again in a minute. Nothing was sliced or sent.',
    )
  }
  if (report.mesh === 'not_repaired' && report.mesh_skipped === 'unavailable') {
    // #10219: the print would end on the same repair at its slice, after a longer wait.
    throw new ToolError(
      `print ${name} was not started: the mesh repair could not run, and a print with \`repair_mesh\` on cannot start ` +
        'without it. Call print_output again in a minute, or with `repair_mesh` false to print the file as it is ' +
        '(the mesh checks then judge the mesh as found). Nothing was sliced or sent.',
    )
  }
  const findings = report.diagnostics.map((row) => ({
    key: row.key,
    severity: row.severity,
    title: row.title,
    message: row.message,
    status: row.status ?? 'open',
    fixes: (row.fixes ?? []).map((fix) => fix.id),
  }))
  const blocking = findings.filter((row) => row.severity === 'error' && row.status === 'open')
  if (blocking.length > 0) {
    // The narrowest scope a decision about this print is stored at.
    const scope = report.scopes.at(-1)
    throw new ToolError(
      `print ${name} was not started: the analyzers report ${blocking.length} error finding${blocking.length === 1 ? '' : 's'} ` +
        `that no decision covers: ${blocking.map((row) => `${row.key} (${row.message})`).join('; ')}. ` +
        'Show them to the user. To print anyway after the user agrees, record an `ignore` decision for each with ' +
        `record_analyzer_decision${scope ? ` (scope ${JSON.stringify({ kind: scope.kind, key: scope.key })} is this print's)` : ''}, ` +
        'or accept one of its fixes (preview_analyzer_fix, apply_analyzer_fix): the stored decision clears the finding. ' +
        "Name an accepted fix's decision in `accepted_fixes` so that the print applies its change. Then call " +
        'print_output again. Nothing was sliced or sent.',
    )
  }
  return {
    headline: report.summary.headline,
    findings,
    skipped: (report.skipped ?? []).map((row) => ({ id: row.id, title: row.title, missing: row.missing.map((input) => input.name) })),
    mesh: report.mesh ?? 'as_found',
    ...(report.mesh === 'not_repaired'
      ? {
          ...(report.mesh_skipped ? { mesh_skipped: report.mesh_skipped } : {}),
          mesh_note: MESH_NOT_REPAIRED_NOTES[report.mesh_skipped ?? ''] ?? MESH_NOT_REPAIRED_NOTE,
        }
      : {}),
  }
}

/**
 * #10295 — what a run that failed after it had tried to send says. Bambuddy is an optional
 * integration: its queue is named only for a print that went through it.
 */
export const MAY_HAVE_SENT_NOTE =
  'The print may still have been sent: before printing again, check the printer and get_print_progress, and ' +
  "Bambuddy's queue when the print went through Bambuddy."

/** A failed run is the tool's error, in the backend's own words; a running one says how to follow it. */
function runOutcome(
  run: PrintRun,
  ctx: ToolContext,
  tower?: TowerAnswer,
  processNote?: string,
  analysis?: PrintAnalysis,
  printerNow?: PrinterNowNote,
) {
  const extra = {
    ...(printerNow === undefined ? {} : { printer_now: printerNow }),
    ...(tower === undefined ? {} : { prime_tower: tower }),
    ...(processNote === undefined ? {} : { process_note: processNote }),
    ...(analysis === undefined ? {} : { analysis }),
  }
  if (run.status === 'failed') {
    const error = run.error
    // #6758: a slice the prime tower failed names the way to move it first.
    const conflict = tower === undefined && conflictWarned(error)
    const failed =
      `print ${run.output_id} failed${error ? ` (HTTP ${error.status}): ${error.detail}` : ''}` +
      (conflict ? '. Call print_output again with move_prime_tower: true to move the prime tower to a free spot first.' : '')
    if (!run.may_have_queued) throw new ToolError(failed)
    // Failed after it had tried to send: the print may have gone out anyway, and another
    // print_output call is a new print (its own request_id), so check first. A failed run
    // does not say which route it took, so the note names both places to look (#10295).
    // The answer is the run itself, so the session records it (#1017, sessions/touched.ts).
    const note = MAY_HAVE_SENT_NOTE
    ctx.report?.({ detail: `${failed}. ${note}` })
    return { ...json({ ...run, ...extra, note }), isError: true }
  }
  if (run.status === 'running') return json({ ...run, ...extra, note: 'still slicing; poll get_print_run with this id' })
  return json({ ...followed(run), ...extra })
}

/**
 * #10314 — what the printer a print goes to does now (`printerNowNote`), read from the
 * route behind get_printers_now. A printer that would refuse the print now is a
 * `ToolError`, so no print is started, as the dialog holds Print. A read that fails says
 * nothing: the run reads the printer itself. A printer the route does not list (one of
 * Bambuddy's virtual printers) has no note.
 */
async function printerState(
  ctx: ToolContext,
  who: { printer: string | undefined; printerId: number | null | undefined },
  native: boolean,
): Promise<PrinterNowNote | undefined> {
  if (who.printer === undefined && who.printerId == null) return undefined
  let printers
  try {
    const now = await ok(ctx.backend.GET('/api/v1/print/printers/now', { signal: ctx.signal }), 'read what the printer is doing')
    printers = now.printers ?? []
  } catch (cause) {
    if (ctx.signal?.aborted) throw cause
    return undefined
  }
  const card = printers.find((entry) => (who.printer !== undefined ? entry.id === who.printer : entry.printer_id === who.printerId))
  const note = card ? printerNowNote(native, card) : null
  if (note === null) return undefined
  if (note.refused) throw new ToolError(note.note)
  return note
}

/** Whether a failed run's error carries the slicer's `object-conflict` warning (#6734). */
function conflictWarned(error: PrintRun['error']): boolean {
  const warnings = (error as { extensions?: { warnings?: { kind?: string }[] } } | null | undefined)?.extensions?.warnings
  return (warnings ?? []).some((warning) => warning.kind === 'object-conflict')
}

/** #6758: what print_output's `move_prime_tower` found, and whether it moved the tower. */
interface TowerAnswer {
  conflicts: unknown[]
  moved: boolean
  /** Why the tower stays where it conflicts: no free spot fits it. */
  note?: string
}

/** #6758: the answer's note when a tower conflicts and no free spot fits it. */
const NO_FREE_SPOT_NOTE =
  'No free spot on the plate fits the prime tower, so the tower stays where the slicer will likely refuse it ' +
  '("Object conflicts were detected"). Re-arrange the output with room for the tower (arrange with this ' +
  'prime_tower), turn off "No sparse layers", or move the objects, then print again.'

/**
 * #10166, #10194: how many times `moveTower` reads the check while it answers
 * `mesh_repair_pending` or `prime_tower_pending`. Each read waits in the backend for the repair
 * (`print_run.py` `CHECK_REPAIR_WAIT_S`) or the tower's judgement (`CHECK_TOWER_WAIT_S`), so no
 * pause is added here.
 */
export const REPAIR_CHECKS = 60

/** #10166: the answer's note when the file's mesh repair outlasted every check. */
const REPAIR_PENDING_NOTE =
  'The mesh repair of this file is still running, so the prime tower was not checked or moved. ' +
  'The print repairs the file itself. To have the tower checked first, call print_output again in a minute.'

/** #10194: the answer's note when the tower's judgement outlasted every check. */
const TOWER_PENDING_NOTE =
  'ScadBuddy is still checking where the prime tower stands in this file, so the tower was not moved. ' +
  'The print goes on. To have the tower checked first, call print_output again in a minute.'

/**
 * #6758: the print dialog's check before the slice (`POST …/check`) for `body`, and, when a
 * prime tower conflicts and the check finds a free spot, its fix written into
 * `body.process_overrides` (`wipe_tower_x`/`_y`, over the caller's), as the dialog's "Move the
 * prime tower" writes it. The run then takes it. A check that says the file's mesh repair
 * still runs (#10166), or that the tower is still judged (#10194), has no verdict of the
 * tower, so it is read again, at most `REPAIR_CHECKS` times.
 */
async function moveTower(
  ctx: ToolContext,
  source: ReturnType<typeof sourceOf>,
  body: { process_overrides?: Record<string, unknown> } & Record<string, unknown>,
): Promise<TowerAnswer> {
  const read = () =>
    ok(
      source.kind === 'library'
        ? ctx.backend.POST('/api/v1/print/library/{file_id}/check', {
            params: { path: { file_id: source.id } },
            signal: ctx.signal,
            body: body as never,
          })
        : ctx.backend.POST('/api/v1/print/outputs/{output_id}/check', {
            params: { path: { output_id: source.id } },
            signal: ctx.signal,
            body: body as never,
          }),
      'check the prime tower',
    )
  let verdict = await read()
  const pending = () => verdict.mesh_repair_pending === true || verdict.prime_tower_pending === true
  for (let reads = 1; pending() && reads < REPAIR_CHECKS; reads += 1) verdict = await read()
  if (verdict.mesh_repair_pending) return { conflicts: [], moved: false, note: REPAIR_PENDING_NOTE }
  if (verdict.prime_tower_pending) return { conflicts: [], moved: false, note: TOWER_PENDING_NOTE }
  const check = verdict.prime_tower
  const fix = check?.fix ?? null
  if (fix !== null) body.process_overrides = { ...(body.process_overrides ?? {}), ...fix }
  const conflicts = check?.conflicts ?? []
  if (fix === null && conflicts.length > 0) return { conflicts, moved: false, note: NO_FREE_SPOT_NOTE }
  return { conflicts, moved: fix !== null }
}
const calibration = z.enum(['off', 'on', 'auto'])

/** `PrintOptions` in backend/openapi.json: sparse, and the backend refuses unknown fields. */
export const printOptionFields = z
  .object({
    auto_off_after: nullable(z.boolean()),
    bed_levelling: nullable(calibration),
    flow_cali: nullable(calibration),
    insert_at_top: nullable(z.boolean()),
    layer_inspect: nullable(z.boolean()),
    manual_start: nullable(z.boolean()),
    nozzle_offset_cali: nullable(calibration),
    preheat_chamber_target_override: nullable(z.number().int().min(0).max(65)),
    preheat_override: nullable(z.enum(['inherit', 'on', 'off'])),
    project_id: nullable(z.number().int()),
    quantity: nullable(z.number().int().min(1).max(1000)),
    timelapse: nullable(z.boolean()),
    use_ams: nullable(z.boolean()),
    vibration_cali: nullable(z.boolean()),
  })
  .strict()
export const printOptions = printOptionFields.default({})

/**
 * `PrintRunRequest.path` (#5352): how the print reaches its printer, over the printer row's own
 * choice. Omitted is the backend's own choice (`run_route`).
 */
export const printPath = z
  .enum(['bambuddy', 'native'])
  .optional()
  .describe(
    "How the print reaches its printer. Omit for the backend's choice (the stored backends and the printer's " +
      "row). 'bambuddy' queues it through Bambuddy's queue even where it would go over the LAN: it files " +
      'under a Bambuddy project and takes every `options` field, the calibrations (bed_levelling, flow_cali, ' +
      "nozzle_offset_cali, vibration_cali) and timelapse among them; the printer must link a Bambuddy printer. " +
      "'native' asks for the LAN and is refused when the run would not go over it. The LAN start sends all four " +
      'calibrations too: each from `options`, else the remembered choice, else the default (bed_levelling, ' +
      "flow_cali and nozzle_offset_cali 'auto', vibration_cali on).",
  )

/**
 * #2998 — one Bambu Studio setting's value: a string, a number or a boolean (sent as Bambu's
 * "1"/"0"), or a list of them for a per-extruder option. No key or value is refused before
 * the slice: the slicer judges it (`backend/scadbuddy/bambuddy/process_overrides.py`).
 */
const settingScalar = z.union([z.string(), z.number(), z.boolean()])
export const settingValue = z.union([settingScalar, z.array(settingScalar)])

/**
 * `PrintRunRequest.part_settings` (#5571): Bambu Studio process settings for the parts of one
 * filament slot, written into the laid-out 3MF as per-part overrides. Only a key Bambu Studio
 * takes per part (#10024): the backend refuses any other (422), and `get_process_values` answers
 * the keys as `part_keys`, so this schema holds no copy of them. No value or range check (#2998).
 */
const SLOT_KEY = /^[1-9][0-9]*$/
export const partSettings = z
  .object({})
  // `catchall`, not `z.record`, as `params` in common.ts says, so the key is checked here.
  .catchall(z.object({}).catchall(settingValue))
  // A slot id from 1, as the backend's `SlotId` (1-64).
  .refine((slots) => Object.keys(slots).every((slot) => SLOT_KEY.test(slot) && Number(slot) <= 64), {
    message: 'part_settings is keyed by slot id, a whole number from 1 to 64 (as filament_plan numbers slots)',
  })
  .optional()
  .describe(
    'Slicer settings for the parts of one filament slot (#5571), keyed by slot id (from 1, as `filament_plan`), ' +
      'e.g. {"2": {"top_shell_layers": 8}} for 8 top layers on slot 2\'s parts only. Only a key Bambu Studio takes ' +
      "per part is accepted (#10024: get_process_values' `part_keys`); any other is refused (422), so set it for the " +
      'whole print in process_overrides. Host-side keys (post_process, print_host*) are dropped (#2998). E.g. ' +
      'top_shell_layers, wall_loops, sparse_infill_density (a number ' +
      "is a percent), sparse_infill_pattern, ironing_type; the slicer judges each value. Each omitted " +
      "setting is the process's. An output and a library file take them; a library file's slot is the filament its " +
      "author gave the part, and a setting replaces the part's own value for that key. A slot no printed part of the " +
      'file is made in (one only painted on faces among them) is refused (422). A painted part takes the settings of ' +
      'the slot it is made in, not of its painted faces. A sliced file, a file that prints as it is (another ' +
      "slicer's, past the size caps, or with no 3MF to lay out), or one whose parts' settings file " +
      '(Metadata/model_settings.config) cannot be read or written takes none (422).',
  )

/**
 * #2998 — `PrintRunRequest.process_overrides`: any Bambu Studio process setting for the whole
 * print, `{key: value}`. Also a slice quote's, an item print's and a remembered choice's.
 */
export const processOverrides = z
  .object({})
  // `catchall`, not `z.record`: see `params` in common.ts.
  .catchall(settingValue)
  .refine((settings) => Object.keys(settings).every((key) => key.length > 0), {
    message: 'process_overrides keys are Bambu Studio process keys, never empty',
  })
  .optional()
  .describe(
    'Any Bambu Studio process settings for this print (#2998), as {key: value}, e.g. ' +
      '{"skirt_loops": 0, "enable_prime_tower": false, "wall_loops": 3}. Every key is accepted, with no ' +
      'allowlist; a boolean is sent as Bambu\'s "1"/"0", a list sets each extruder variant. The slicer judges ' +
      'each key and value: a key the process preset has no value for is a warning (process-override-unchecked), ' +
      "and a slice the slicer refuses over one comes back as a 422 naming the key. These win over the template's " +
      'defaults and over prime_tower, supports and print_sequence. Only the settings that act on the machine ' +
      'that slices are dropped, with a host-setting-dropped warning: post_process, filename_format, ' +
      "bed_custom_texture, bed_custom_model and the print host's (print_host*, printhost_*, host_type); " +
      "custom G-code (*_gcode) goes. get_process_values lists the resolved process's keys and the value each " +
      'prints with.',
  )

/**
 * #9179 — `PrintRunRequest.filament_settings`: any Bambu Studio filament setting per filament
 * slot, `{slot_id: {key: value}}`, written into that slot's filament file. Also a slice
 * quote's, an item print's and a remembered choice's.
 */
export const filamentSettings = z
  .object({})
  // `catchall`, not `z.record`: see `params` in common.ts.
  .catchall(
    z
      .object({})
      .catchall(settingValue)
      .refine((settings) => Object.keys(settings).every((key) => key.length > 0), {
        message: 'filament_settings keys are Bambu Studio filament keys, never empty',
      }),
  )
  // A slot id from 1, as the backend's (1-64).
  .refine((slots) => Object.keys(slots).every((slot) => SLOT_KEY.test(slot) && Number(slot) <= 64), {
    message: 'filament_settings is keyed by slot id, a whole number from 1 to 64 (as filament_plan numbers slots)',
  })
  .optional()
  .describe(
    'Any Bambu Studio filament settings for this print (#9179), by filament slot id (from 1, as `filament_plan`), ' +
      'as {"<slot_id>": {key: value}}, e.g. {"1": {"cooling_slowdown_logic": 1, "nozzle_temperature": 230}}. ' +
      "Written into that slot's filament file, over its preset and over a filament profile's settings, so a key " +
      'set here wins. Every key is accepted, with no allowlist; a boolean is sent as "1"/"0", a list sets each ' +
      'extruder variant, and the slicer judges each key and value. Only the native slicer takes them: with ' +
      "Bambuddy's slicer the print is refused (422). The host-side keys (post_process, print_host*) are dropped, " +
      'with a host-setting-dropped warning.',
  )

/** `filament_settings`' phrase in an approval line. */
export function filamentSettingsPhrase(settings: Record<string, Record<string, unknown>> | undefined): string {
  const slots = Object.entries(settings ?? {}).filter(([, values]) => Object.keys(values).length > 0)
  if (slots.length === 0) return ''
  return (
    ', with filament settings ' +
    slots
      .map(
        ([slot, values]) =>
          `slot ${slot} ${Object.entries(values)
            .map(([key, value]) => `${key}=${JSON.stringify(value)}`)
            .join(', ')}`,
      )
      .join('; ')
  )
}

/** `process_overrides`' phrase in an approval line. */
export function processOverridesPhrase(settings: Record<string, unknown> | undefined): string {
  const entries = Object.entries(settings ?? {})
  if (entries.length === 0) return ''
  return `, with slicer settings ${entries.map(([key, value]) => `${key}=${JSON.stringify(value)}`).join(', ')}`
}

/** `part_settings`' phrase in an approval line. */
export function partSettingsPhrase(settings: Record<string, Record<string, unknown>> | undefined): string {
  const slots = Object.entries(settings ?? {}).filter(([, values]) => Object.keys(values).length > 0)
  if (slots.length === 0) return ''
  return (
    ', with ' +
    slots
      .map(
        ([slot, values]) =>
          `slot ${slot}'s parts at ${Object.entries(values)
            .map(([key, value]) => `${key} ${String(value)}`)
            .join(', ')}`,
      )
      .join('; ')
  )
}

export const slotChoice = z.object({ slot_id: z.number().int(), spool_id: z.number().int() })
/** A plan's `ids` (#6262 Task 7): its positive spool ids are ScadBuddy spool numbers, as get_print_filaments lists them. */
export const sbPlanIds = z
  .literal('sb')
  .default('sb')
  .describe('What the spool ids name: ScadBuddy spool numbers (get_print_filaments), always "sb"')
export const presetRef = z.object({
  source: z.enum(['orca_cloud', 'cloud', 'local', 'standard']),
  id: z.string().min(1),
})
/** `NozzleChoice`: one extruder's nozzle. One size for the job (spool-first spec §2 step 3). */
const nozzleChoice = z.object({
  size: z.enum(['0.2', '0.4', '0.6', '0.8']),
  flow: z.enum(['standard', 'high_flow']).default('standard'),
})
export const nozzles = z.array(nozzleChoice).min(1).max(2)
export const tier = z.enum(['fine', 'standard', 'draft'])

type NozzleChoice = z.infer<typeof nozzleChoice>
type SlotChoice = z.infer<typeof slotChoice>

/** 0.4 mm standard on both sides, when the choices name no defaults (frontend `DEFAULT_NOZZLES`). */
const DEFAULT_NOZZLES: NozzleChoice[] = [
  { size: '0.4', flow: 'standard' },
  { size: '0.4', flow: 'standard' },
]

/**
 * The model's remembered spool per slot where that spool still fits the slot's
 * colour (`colour_matches`, #933), else the backend's suggestion:
 * frontend/src/lib/filaments.ts `seedPlan`, so an agent's print starts from
 * what the dialog would show.
 */
function seedPlan(
  options: { slots?: { slot_id: number; colour_matches?: number[] }[]; suggested?: SlotChoice[] },
  remembered: SlotChoice[],
): SlotChoice[] {
  return (options.slots ?? []).flatMap((slot) => {
    const fits = new Set(slot.colour_matches ?? [])
    const kept = remembered.find((choice) => choice.slot_id === slot.slot_id && fits.has(choice.spool_id))
    const choice = kept ?? options.suggested?.find((entry) => entry.slot_id === slot.slot_id)
    return choice ? [{ slot_id: choice.slot_id, spool_id: choice.spool_id }] : []
  })
}

/** #907, #1899, #3628 — the print sequence, supports and prime tower a print takes; also a slice quote's (#4673). */
export const printSequence = z
  .enum(['by layer', 'by object'])
  .optional()
  .describe("'by object' finishes each object before the next starts; omit for the template's own")

export const supportsChoice = z
  .object({
    enabled: z
      .boolean()
      .describe('false prints with no supports, and the other fields are then not sent; true adds them over the template'),
    type: z.enum(['tree', 'normal']).optional().describe("'tree' or 'normal'; omit for the template's, else tree"),
    threshold_angle: z
      .number()
      .int()
      .min(0)
      .max(90)
      .optional()
      .describe('Degrees from vertical; omit for the template\'s, else the preset\'s'),
    on_build_plate_only: z.boolean().optional().describe("Omit for the template's, else the preset's"),
  })
  .optional()
  .describe(
    'Support structures for this print (#1899), over what the template declares. Omit to keep the ' +
      "template's. A setting the slicer's preset cannot take is left out with a warning on the result; never a refusal.",
  )

export const primeTowerChoice = z
  .object({
    enabled: z.boolean().describe('false prints with no prime (purge) tower; true prints one when the plate changes filament'),
    no_sparse_layers: z
      .boolean()
      .optional()
      .describe(
        "With the tower on, print it only on layers that change filament (Bambu Studio's wipe_tower_no_sparse_layers); omit for the template's, else off",
      ),
  })
  .optional()
  .describe(
    "The prime tower for this print (#3628), over what the template declares. Omit to keep the template's, " +
      'else the process (on whenever a plate uses more than one filament).',
  )

/** #9992: "Apply filament process values", the switch the dialog, the quote and the remembered choice share. */
export const filamentProcessValues = z
  .boolean()
  .describe(
    "Whether a filament preset's process values (its `process_overrides.<key>` settings) reach the slice, per part and " +
      'per slot (#9992). Off, none does. Only the native slicer applies them. Omit for the default, on',
  )

/** #10166: "Repair the mesh", the switch the dialog, the quote and the remembered choice share. */
export const repairMesh = z
  .boolean()
  .describe(
    'Whether the mesh is repaired before the slice (#10166): each part closed, loose specks and small floating ' +
      'starts removed, and what dips below the bed trimmed. It changes the geometry that prints, never the stored ' +
      'file. Omit for the default, off',
  )

/** #11654: "Use the file's settings", the switch the dialog, the quote and the remembered choice share. */
export const fileSettings = z
  .boolean()
  .describe(
    "Whether a library file prints with the slicer settings its author changed (#11654): the print's, and each " +
      "filament's where the spool is of the file's material. Speeds need the file's printer, layer heights and line widths " +
      "its nozzle size, and the file's G-code and printer settings are never taken. Off, the presets alone. An output has " +
      'none. Omit for the default, on',
  )

export const PRINT_OUTPUT_INPUT = withSource({
  printer_id: z.number().int().optional(),
  printer: registryPrinter
    .optional()
    .describe(
      "A registry printer's `id` (list_printers, get_printers_now), in place of `printer_id`: the run prints " +
        'on the Bambuddy printer it links and records the printer by this id. A row that links no Bambuddy ' +
        'printer prints over the LAN (#4646); send no `printer_id` beside it.',
    ),
  copies: z.number().int().min(1).max(1000).optional(),
  plate_id: z.number().int().min(1).default(1),
  all_plates: z.boolean().default(false),
  filament_plan: z
    .object({
      slots: z.array(slotChoice),
      force_colour_match: z
        .boolean()
        .optional()
        .describe(
          "Bambuddy's queue waits for a tray of each slot's colour before it starts (#6218); a native run " +
            'queues on the printer until a tray on the nozzle\'s side holds each chosen spool, and off it is refused when one is in no such tray (#8683). Omitted, it is ' +
            "what the model or file remembers (get_print_choices `model_choices.force_colour_match`) when the call " +
            'leaves another choice to the dialog, else true',
        ),
    })
    .optional(),
  nozzles: nozzles.optional().describe('One size for the job; a second entry is the other extruder'),
  tier: tier.optional(),
  process_name: z.string().max(200).optional().describe('A Bambu process by name or a ScadBuddy process preset as `sb-<id>` (process_preset_list; applied only when ScadBuddy slices, refused `no-process` when Bambuddy slices), in place of `tier`'),
  bed_type: z.string().max(64).optional(),
  // `catchall`, not `z.record`: see `params` in common.ts.
  filament_overrides: z
    .object({})
    .catchall(presetRef)
    .optional()
    .describe('A filament preset per slot id, in place of the spool\'s own'),
  // `catchall`, not `z.record`: see `params` in common.ts.
  sides: z
    .object({})
    .catchall(z.enum(['L', 'R']))
    .optional()
    .describe(
      'Advanced (#2166): the nozzle side, "L" or "R", a slot id prints on, in place of the side ScadBuddy ' +
        'plans for it. A slot not named is planned.',
    ),
  project_id: nullable(z.number().int()).describe('Omit for the default project; null for "No project"'),
  folder_id: z.number().int().optional().describe('A library folder of no project, in place of a project'),
  options: printOptions,
  path: printPath,
  print_sequence: printSequence,
  filament_profiles: z
    .array(z.string().max(64))
    .max(8)
    .optional()
    .describe(
      'Filament profiles to apply, by id (get_filament_profiles), e.g. silk-pla for a silk PLA spool. ' +
        "Never applied unless named here. One that cannot apply to this print is skipped, never refused: " +
        "the run's warnings say so (profile-not-applied) and it prints with the preset as it is.",
    ),
  supports: supportsChoice,
  prime_tower: primeTowerChoice,
  part_settings: partSettings,
  process_overrides: processOverrides,
  filament_settings: filamentSettings,
  filament_process_values: filamentProcessValues
    .optional()
    .describe(
      "Whether a filament preset's process values apply to this print (#9992). Omitted, it is what the model or file " +
        'remembers (get_print_choices `model_choices.filament_process_values`) when the call leaves another choice to the ' +
        'dialog, else on. Sent only when off.',
    ),
  repair_mesh: repairMesh
    .optional()
    .describe(
      'Whether the mesh is repaired before the slice (#10166): each part closed, loose specks and small floating ' +
        'starts removed, what dips below the bed trimmed. Omitted, it is what the model or file remembers ' +
        '(get_print_choices `model_choices.repair_mesh`) when the call leaves another choice to the dialog, else off. ' +
        'Sent only when on. A sliced file takes none. On, the analyzers before the print judge the repaired mesh ' +
        '(#10191; `analysis.mesh` is `repaired`). When the repair did not run on the file, `analysis.mesh` is ' +
        '`not_repaired`, `analysis.mesh_skipped` is the reason and the findings are of the mesh as found (#10218). ' +
        'A repair that could not run (`unavailable`) starts no print (#10219): call again in a minute, or with ' +
        '`repair_mesh` false. A run or an operation that ends on a failed repair says so in its error ' +
        '(`reason: mesh_repair_failed`), with the repair\'s own reason.',
    ),
  file_settings: fileSettings
    .optional()
    .describe(
      "Whether a library file prints with the slicer settings its author changed (#11654), under this call's own " +
        '`process_overrides` and `filament_settings`. Omitted, it is what the file remembers (get_print_choices ' +
        '`model_choices.file_settings`) when the call leaves another choice to the dialog, else on. Sent only when off. ' +
        "To take one the print leaves out (made for another printer, nozzle or material, or G-code), name it in " +
        '`process_overrides` or `filament_settings`.',
    ),
  move_prime_tower: z
    .boolean()
    .optional()
    .describe(
      '#6758: check the prime tower before the slice, as the print dialog does, and move a tower the slicer ' +
        'would refuse ("Object conflicts were detected": on the objects, inside the "No sparse layers" keep-out, ' +
        "or out of an extruder's reach) to the free spot the check finds. The move is sent as `process_overrides` " +
        "`wipe_tower_x`/`wipe_tower_y` (one value per plate), over any you set. The answer's `prime_tower` says " +
        'what the check found and whether the tower moved, with a `note` when no free spot fits the tower. ' +
        'Omit to print the tower where the file puts it.',
    ),
  accepted_fixes: z
    .array(z.string().regex(/^[0-9a-f]{32}$/))
    .max(32)
    .optional()
    .describe(
      'Accepted analyzer fixes this print applies (#284), by the `decision_id` of run_analyzers\' ' +
        '`accepted_changes` (the id apply_analyzer_fix answered). The backend checks each again against this ' +
        "print first: one no longer accepted for it, or whose diff changed, refuses the print (409 " +
        '`analyzer-fix-stale`); the rest go over its options and plate type. Omit to apply none.',
    ),
})
export type PrintOutputArgs = z.infer<typeof PRINT_OUTPUT_INPUT>

/** #4646 — a print over the LAN is filed in a native library folder, never a Bambuddy project. */
function refuseProject(name: string, args: PrintOutputArgs): void {
  if (args.project_id === undefined || args.project_id === null) return
  throw new ToolError(
    `${name} prints over the LAN, so the print has no Bambuddy project: omit project_id. ` +
      "folder_id may name one of ScadBuddy's own library folders (list_print_projects with native: true).",
  )
}

/**
 * #9562 — whether print_output's arguments print over the LAN, as its approval decides it:
 * a registry row that links no Bambuddy printer, or a linked one the choices name in
 * `lan_printers`, unless the call asks for Bambuddy's queue.
 */
export async function printsOverLan(ctx: ToolContext, args: PrintOutputArgs): Promise<boolean> {
  if (args.printer === undefined) return false
  const row = await ok(
    ctx.backend.GET('/api/v1/printers/{printer_id}', { params: { path: { printer_id: args.printer } }, signal: ctx.signal }),
    'read the printer',
  )
  if (row.bambuddy_printer_id == null) return true
  if (args.path === 'bambuddy') return false
  return linkedNative(ctx, sourceOf(args), args.printer, row.bambuddy_printer_id)
}

/**
 * The Bambuddy printer a print_output call prints on, and its name, resolved as the backend
 * resolves it (#4442). A registry `printer` must still link the `printer_id` sent beside it,
 * or the call is refused: the backend would print on `printer_id`'s printer instead. A row
 * that links no Bambuddy printer is `lan` (#4646): it prints over the LAN with `printer_id`
 * null, as the dialog prints it, so a `printer_id` or a project beside it is refused.
 */
async function printerOf(
  args: PrintOutputArgs,
  backend: BackendClient,
  signal: AbortSignal,
  needs: ApprovalNeeds = { summary: true },
): Promise<{ printerId?: number; name?: string; lan?: true }> {
  if (args.printer !== undefined) {
    const row = await ok(
      backend.GET('/api/v1/printers/{printer_id}', { params: { path: { printer_id: args.printer } }, signal }),
      'read the printer',
    )
    if (row.bambuddy_printer_id == null) {
      if (args.printer_id !== undefined) {
        throw new ToolError(
          `${row.name} links no Bambuddy printer, so it is not printer_id ${args.printer_id}: it prints over ` +
            'the LAN. Send only `printer`.',
        )
      }
      if (args.path === 'bambuddy') {
        throw new ToolError(
          `${row.name} links no Bambuddy printer, so it cannot print through Bambuddy's queue: omit path, or ` +
            'link it to Bambuddy in Settings > Printers.',
        )
      }
      refuseProject(row.name, args)
      return { name: row.name, lan: true }
    }
    if (args.printer_id !== undefined && args.printer_id !== row.bambuddy_printer_id) {
      throw new ToolError(
        `${row.name} is Bambuddy printer ${row.bambuddy_printer_id}, not printer_id ${args.printer_id}. ` +
          'Send only one of them, or the pair list_printers shows now.',
      )
    }
    return { printerId: row.bambuddy_printer_id, name: row.name }
  }
  if (args.printer_id === undefined) return {}
  // Only for the approval's line (#4442 review: not read when only the input is wanted): a
  // printer the registry does not name yet is said by its id.
  if (!needs.summary) return { printerId: args.printer_id }
  const { data } = await backend.GET('/api/v1/printers', { signal }).catch(() => ({ data: undefined }))
  return { printerId: args.printer_id, name: data?.find((row) => row.bambuddy_printer_id === args.printer_id)?.name }
}

/** print_output's approval line; `printerName` is the name of the printer that prints, when read. */
function printSummary(args: PrintOutputArgs, printerName?: string, lan = false): string {
  const { printer_id, printer, copies, plate_id, all_plates, nozzles, tier, process_name } = args
  const defaulted =
    nozzles === undefined ||
    (tier === undefined && process_name === undefined) ||
    args.filament_plan === undefined ||
    args.bed_type === undefined
  return (
    `Print ${sourceName(args)}: ${copies ?? 1} cop${(copies ?? 1) === 1 ? 'y' : 'ies'} of ${
      all_plates ? 'every plate' : `plate ${plate_id}`
    }` +
    `${nozzles?.[0] ? ` with a ${nozzles[0].size} mm nozzle` : ''}` +
    `${process_name ? `, process "${process_name}"` : tier ? `, ${tier} quality` : ''}` +
    `${printerName !== undefined ? ` on printer ${JSON.stringify(printerName)}` : printer_id !== undefined ? ` on printer ${printer_id}` : printer !== undefined ? ` on printer ${printer}` : ''}` +
    `${lan ? ' over the LAN' : args.path === 'bambuddy' ? " through Bambuddy's queue" : ''}` +
    `${args.filament_profiles?.length ? `, with the ${args.filament_profiles.join(', ')} profile` : ''}` +
    `${supportsPhrase(args.supports)}` +
    `${towerPhrase(args.prime_tower)}` +
    `${partSettingsPhrase(args.part_settings)}` +
    `${processOverridesPhrase(args.process_overrides)}` +
    `${filamentSettingsPhrase(args.filament_settings)}` +
    `${args.filament_process_values === false ? ', without the filament process values' : ''}` +
    `${args.repair_mesh === true ? ', with the mesh repaired first' : ''}` +
    `${args.file_settings === false ? ", without the file's own settings" : ''}` +
    `${args.move_prime_tower ? ', moving the prime tower to a free spot when the slicer would refuse it' : ''}` +
    `${args.accepted_fixes?.length ? `, applying ${args.accepted_fixes.length} accepted analyzer fix${args.accepted_fixes.length === 1 ? '' : 'es'} (${args.accepted_fixes.join(', ')})` : ''}` +
    `${defaulted ? ' (other choices as the print dialog opens)' : ''}`
  )
}

/** print_output, which print_again runs on a past print's file and choices (#9480). */
export function printOutputTool(): Tool {
  const tool = printTools.find((entry) => entry.name === 'print_output')
  if (tool === undefined) throw new Error('print_output is not registered')
  return tool
}

export const printTools: Tool[] = [
  // ── read: farm context and planning ─────────────────────────────────────
  defineTool({
    name: 'get_print_choices',
    label: 'Read what the print dialog offers',
    description:
      'Everything the print dialog offers for an output, or a Bambuddy library file (`library_file_id`), in ' +
      'one read: printers (and the one chosen), the installed nozzles, quality tiers and Bambu processes per ' +
      'nozzle size, filament presets per size, plate types with the one last printed on, the filament step ' +
      "(as get_print_filaments), the model's (or the file's) remembered choices (`filament_process_values` among them, #9992: " +
      'null or true is on; `repair_mesh`, #10166: null or false is off; `file_settings`, #11654: null or true is on), and its plates by index and ' +
      'name (what each holds; `null` when nothing names it; empty, with `plates_error` saying why, when ' +
      'they cannot be read: then report that rather than assume plate 1), which ' +
      'print_output takes as `plate_id`. `own_process_presets` lists, per nozzle size, the ScadBuddy process ' +
      'presets that fit it (each chosen as `process_name: "sb-<id>"`), and `own_process_presets_applied` is true only ' +
      'when ScadBuddy slices the print: where it is false, a ScadBuddy process is not applied. What ' +
      'print_output fills omitted choices from.',
    input: withSource({
      printer_id: z.number().int().optional(),
      printer: registryPrinter
        .optional()
        .describe(
          "A registry printer's `id` (list_printers), the one way to name a printer only the LAN reaches: " +
            'on a printer a run reaches over the LAN (`lan_printers` lists them) the filament step is its ' +
            'loaded trays, each a negative `spool_id` print_output takes in `filament_plan`.',
        ),
    }),
    risk: 'read',
    source:
      'Bambuddy data (printer, project, spool and archive names) that anyone with access to Bambuddy can write',
    // Printers, status and archives (Read Status); slicer presets and the 3MF's
    // filament requirements (Manage Library). backend/scadbuddy/bambuddy/choices.py.
    bambuddyScope: ['Read Status', 'Manage Library'],
    routes: [
      'GET /api/v1/print/outputs/{output_id}/choices',
      'GET /api/v1/print/library/{file_id}/choices',
      'GET /api/v1/outputs/{output_id}/plates',
      'GET /api/v1/print/library/{file_id}/plates',
    ],
    handler: async (args, ctx) => {
      const source = sourceOf(args)
      // #986 — a plate by what it holds, so the agent can say "the lid", not "plate 2". The plates
      // are extra: an unreadable list is empty, as in the dialog, and never fails the choices. But
      // it says why (#2107): "no plates" and "a missing Bambuddy scope" are not the same answer.
      let platesError: string | undefined
      const [choices, plates] = await Promise.all([
        getChoices(ctx, source, { printer_id: args.printer_id, printer: args.printer }),
        getPlates(ctx, source).catch((err: unknown) => {
          platesError = err instanceof ToolError ? toolErrorText(err, 'get_print_choices') : String(err)
          // #1814: the error's name and status, never its message, which can quote a connection string (telemetry/scrub.ts).
          console.warn(`get_print_choices: the plates could not be read (${errorName(err)})`)
          return []
        }),
      ])
      return json({
        ...choices,
        plates: plates.map(({ index, name }) => ({ index, name: name || null })),
        ...(platesError === undefined ? {} : { plates_error: platesError }),
      })
    },
  }),

  defineTool({
    name: 'get_process_values',
    label: "Read a print's slicer settings",
    description:
      'Every value of the Bambu Studio process preset these print choices resolve to (#2998): each key and the ' +
      'value it prints with when nothing overrides it, flattened over the preset\'s inherits chain. These are ' +
      "the keys print_output's `process_overrides` (and order_item_quote, remember_model_print_choices) " +
      'most often set, but any other Bambu Studio key is accepted too: the slicer judges it. `part_keys` lists the ' +
      'only keys `part_settings` takes, the ones Bambu Studio takes per part (#10024). `resolved: false` ' +
      'with a `reason` when the values could not be read. Each key\'s label, section, range and help: ' +
      'search_slicer_settings.',
    input: z.object({
      nozzles: nozzles.optional().describe('As print_output takes them; omit for 0.4 mm standard'),
      tier: tier.optional().describe("Omit for 'standard'"),
      process_name: z.string().max(200).optional().describe('A Bambu process by name or a ScadBuddy process preset as `sb-<id>` (process_preset_list; applied only when ScadBuddy slices, refused `no-process` when Bambuddy slices), in place of `tier`'),
      printer_model: z.string().max(64).optional().describe("The printer's model, get_print_choices' `printer_model`; omit for the H2C"),
    }),
    risk: 'read',
    source: "Bambu Studio's process presets, from Bambuddy or the image's profiles",
    bambuddyScope: ['Manage Library'],
    routes: ['POST /api/v1/print/process-values'],
    handler: async ({ nozzles: chosen, tier: chosenTier, process_name, printer_model }, { backend }) =>
      json(
        await ok(
          backend.POST('/api/v1/print/process-values', {
            body: {
              choices: {
                nozzles: chosen ?? DEFAULT_NOZZLES,
                tier: process_name === undefined ? (chosenTier ?? 'standard') : null,
                process_name: process_name ?? null,
              },
              ...(printer_model === undefined ? {} : { printer_model }),
            } as never,
          }),
          'read the process preset values',
        ),
      ),
  }),

  defineTool({
    name: 'get_print_filaments',
    label: "Read the print dialog's filaments",
    description:
      "ScadBuddy's spools, each by its number (`spool_id`, what `filament_plan` names), joined to the tray it " +
      "is loaded in (a printer's report, else Bambuddy's assignment of its linked spool) and, with `printer_id`, the " +
      'remaining grams per slot and the mounted nozzles — plus what this output\'s (or library file\'s) plate ' +
      '(or, with `all_plates`, every plate) needs and a suggested spool per slot.',
    input: withSource({
      printer_id: z.number().int().optional(),
      printer: registryPrinter
        .optional()
        .describe(
          "A registry printer's `id` (list_printers): on a printer a run reaches over the LAN the spools are " +
            "its loaded trays, each a negative `spool_id`, with the ScadBuddy spool it holds (`sb_spool_id`, `sb_number`).",
        ),
      plate_id: z.number().int().min(1).optional(),
      all_plates: z.boolean().optional(),
    }),
    risk: 'read',
    source:
      'Bambuddy data (printer, project, spool and archive names) that anyone with access to Bambuddy can write',
    bambuddyScope: ['Read Status', 'Manage Library'],
    routes: ['GET /api/v1/print/outputs/{output_id}/filaments', 'GET /api/v1/print/library/{file_id}/filaments'],
    handler: async ({ printer_id, printer, plate_id, all_plates, ...source }, ctx) =>
      json(await getFilaments(ctx, sourceOf(source), { printer_id, printer, plate_id, all_plates })),
  }),

  defineTool({
    name: 'get_filament_profiles',
    label: 'List filament profiles',
    description:
      'Filament profiles (#717): named process changes the print dialog suggests for a spool, e.g. Silk PLA\'s ' +
      'slower outer wall. Each lists which spools it is for (`match`: the material, and a word in the spool\'s ' +
      'subtype or slicer preset), the process settings it changes, each with its cited sources, the filament ' +
      'settings it sets in the matching slots\' filament presets (`filament_settings`, e.g. Silk\'s 235 °C ' +
      'nozzle; applied by the native slicer only, and on Bambuddy\'s the run warns profile-not-applied), and ' +
      'advice it cannot apply (`notes`). Apply one with print_output\'s `filament_profiles`, only when the ' +
      'user wants it.',
    input: z.object({}),
    risk: 'read',
    source: 'ScadBuddy\'s built-in profiles, quoting the pages they cite',
    routes: ['GET /api/v1/print/filament-profiles'],
    handler: async (_, { backend }) =>
      json(await ok(backend.GET('/api/v1/print/filament-profiles'), 'list the filament profiles')),
  }),

  defineTool({
    name: 'get_print_progress',
    label: "Check a print's progress",
    description:
      'How the last print of an output, or of a Bambuddy library file (`library_file_id`), is going, per copy; ' +
      'null when it was never printed. Poll until `settled` is true. A run over the LAN with prints still to ' +
      'start names them in `lan_run` (`run_id`, `waiting`, and `awaiting_clear` while it waits for the plate ' +
      'to be cleared, `awaiting_supports` while it waits to be told it may print without the supports its slicer ' +
      'asked for): stop_print_run stops them, confirm_plate_clear starts the next, confirm_print_without_supports ' +
      'lets a run held for its supports start.',
    input: withSource({}),
    risk: 'read',
    source:
      'Bambuddy data (printer, project, spool and archive names) that anyone with access to Bambuddy can write',
    bambuddyScope: ['Read Status', 'Manage Queue'],
    routes: ['GET /api/v1/print/outputs/{output_id}/progress', 'GET /api/v1/print/library/{file_id}/progress'],
    handler: async (args, { backend }) => {
      const source = sourceOf(args)
      return json(
        source.kind === 'library'
          ? await ok(
              backend.GET('/api/v1/print/library/{file_id}/progress', { params: { path: { file_id: source.id } } }),
              `get print progress of library file ${source.id}`,
            )
          : await ok(
              backend.GET('/api/v1/print/outputs/{output_id}/progress', { params: { path: { output_id: source.id } } }),
              `get print progress of ${source.id}`,
            ),
      )
    },
  }),

  defineTool({
    name: 'get_printer_camera',
    label: "See a printer's camera",
    description:
      "A printer's current camera frame as a JPEG: what is on the bed now, including prints ScadBuddy did " +
      'not start. printer_id is a Bambuddy printer id, as get_print_targets lists them.',
    input: z.object({ printer_id: z.number().int().nonnegative() }),
    risk: 'read',
    source: "a printer's camera: whatever is in view, including anything written on it",
    bambuddyScope: ['Read Status'],
    routes: ['GET /api/v1/print/printers/{printer_id}/camera'],
    handler: async ({ printer_id }, ctx) =>
      binaryImage(
        ctx.backend.GET('/api/v1/print/printers/{printer_id}/camera', {
          params: { path: { printer_id } },
          parseAs: 'stream',
        }),
        `capture the camera of printer ${printer_id}`,
        ctx,
        { path: `/api/v1/print/printers/${printer_id}/camera`, name: `printer-${printer_id}-camera.jpg`, fallbackType: 'image/jpeg' },
      ),
  }),

  // Camera live view, phase 3 (#7330; routes backend/scadbuddy/api/camera.py): the recorded
  // camera's feed state, and a restart of its relay pull. The pull reads the printer's camera
  // only; a restart sends nothing to the printer and changes no setting, so it is `write`.
  defineTool({
    name: 'get_printer_camera_state',
    label: "Check a printer's camera feed",
    description:
      "Whether ScadBuddy records a printer's camera and how its feed is: `recorded` (a LAN link, an RTSPS " +
      'camera and recording on), `live` (a live view is on offer) and `feeds`, one per part (`relay`, ' +
      '`recorder`) with `state` (`pulling`, `retrying`, `stalled`, `stopped`), `detail` and `updated_at`. ' +
      'printer_id is a registry printer id (the `id` list_printers or get_printers_now lists). 404 for an ' +
      'unknown printer.',
    input: z.object({ printer_id: z.string().uuid().describe("A registry printer's id (the `id` list_printers or get_printers_now lists)") }),
    risk: 'read',
    source: "ScadBuddy's camera relay and recorder, with error text from the printer's camera stream",
    routes: ['GET /api/v1/printers/{printer_id}/camera'],
    handler: async ({ printer_id }, { backend }) =>
      json(
        await ok(
          backend.GET('/api/v1/printers/{printer_id}/camera', { params: { path: { printer_id } } }),
          `get the camera feed state of printer ${printer_id}`,
        ),
      ),
  }),

  defineTool({
    name: 'reconnect_printer_camera',
    label: "Reconnect a printer's camera",
    description:
      "Restarts ScadBuddy's pull of a recorded printer's camera, as the Printers page's camera Reconnect does: for a " +
      'feed get_printer_camera_state shows `retrying` or `stalled`. Answers 202 with `printer_id`; the ' +
      'relay restarts the pull, so live viewers and the recording may drop for a few seconds. 409 ' +
      '`camera-not-recorded` when the printer is not recorded. printer_id is a registry printer id (the `id` ' +
      'list_printers or get_printers_now lists). Only when the user asks.',
    input: z.object({ printer_id: z.string().uuid().describe("A registry printer's id (the `id` list_printers or get_printers_now lists)") }),
    risk: 'write',
    source: "ScadBuddy's camera relay",
    routes: ['POST /api/v1/printers/{printer_id}/camera/reconnect'],
    summarize: ({ printer_id }) => `Reconnect the camera of printer ${printer_id}`,
    handler: async ({ printer_id }, { backend }) =>
      json(
        await ok(
          backend.POST('/api/v1/printers/{printer_id}/camera/reconnect', { params: { path: { printer_id } } }),
          `reconnect the camera of printer ${printer_id}`,
        ),
      ),
  }),

  defineTool({
    name: 'get_print_run',
    label: 'Check a print run',
    description:
      'A print run print_output started: `running` while it slices and queues, then `succeeded` with its ' +
      '`result` (warnings, queue item ids, the Bambuddy URL) or `failed` with the `error` that stopped it. ' +
      'A run that printed over the LAN (`path: "native"`) has no queue item ids: its `follow` names the ' +
      'get_print_progress call that follows it. ' +
      "Tell the person each `result.warnings` entry of kind `slicer` (the slicer's own text for a plate, such as floating regions or large overhangs, also for a plate that queued an earlier slice): it may mean a failed print. " +
      'A LAN run whose slice said an object needs supports starts nothing and waits (`result.lan_awaiting_supports`): ask the person, ' +
      'then confirm_print_without_supports, or stop_print_run and print again with supports on. ' +
      FOLLOW_NAMES,
    input: z.object({ run_id: runId }),
    risk: 'read',
    routes: ['GET /api/v1/print/runs/{run_id}'],
    handler: async ({ run_id }, ctx) => json(followed(await getRun(ctx, run_id))),
  }),

  defineTool({
    name: 'list_waiting_prints',
    label: 'List the prints waiting to start',
    description:
      'Every print over the LAN that ScadBuddy has still to start, by printer, each in the order order_waiting_prints set, then the oldest first (one that waits for a spool holds up none behind it): its ' +
      'name, its printer, and `control`, which says what it waits for (`awaiting_spools`, `queued` on a busy ' +
      'printer, `awaiting_clear`, `awaiting_supports`), how many prints wait (`waiting`) and the `run_id` that ' +
      "stop_print_run and the confirm tools take. Bambuddy's own queue is list_print_queue." +
      PAGED,
    input: z.object({ ...pageInput }),
    risk: 'read',
    routes: ['GET /api/v1/print/runs/waiting'],
    handler: async (args, { backend }) => {
      const prints = await ok(backend.GET('/api/v1/print/runs/waiting'), 'list the prints waiting to start')
      return json(page(prints, args, (print) => print.control.run_id, 'list_waiting_prints'))
    },
  }),

  defineTool({
    name: 'order_waiting_prints',
    label: 'Order the prints waiting on a printer',
    description:
      "Sets the order one printer's waiting prints over the LAN start in (list_waiting_prints). Name every " +
      '`run_id` that waits on it, the first to start first: those left out follow in the order they had. It starts nothing: a print ' +
      'still waits for its spool, a clear plate or an answer about supports, and one that waits for a spool ' +
      'holds up none behind it. Answers every waiting print in the new order.',
    input: z.object({ printer: z.uuid().describe("The printer's id, `printer` in list_waiting_prints."), run_ids: z.array(runId).min(1).max(500) }),
    risk: 'outward',
    routes: ['PUT /api/v1/print/runs/waiting/order'],
    summarize: ({ run_ids }) => `Change the order ${run_ids.length} waiting print${run_ids.length === 1 ? '' : 's'} start in`,
    handler: async (body, { backend }) =>
      json(await ok(backend.PUT('/api/v1/print/runs/waiting/order', { body }), 'order the waiting prints')),
  }),

  // #4942, #4939: a native run's prints still to start. get_print_progress names them
  // (`lan_run`), as the dialog's panel and the Printers page's selected printer do.
  defineTool({
    name: 'stop_print_run',
    label: 'Stop the rest of a LAN print run',
    description:
      'Stops the prints a run over the LAN (`path: "native"`) has not started yet: a run of several plates or ' +
      "copies starts each once the printer has ended the one before (`lan_waiting`), and a run queued on a busy " +
      'printer (`lan_queued`, even of one print) has started none yet. The print on the printer ' +
      'carries on; one being started as the stop arrives still starts. The run then records why the rest never ' +
      'start (`lan_stopped`). get_print_progress names a run that has prints still to start (`lan_run`). 409 when ' +
      'it has none left to stop.',
    input: z.object({ run_id: runId }),
    risk: 'outward',
    routes: ['POST /api/v1/print/runs/{run_id}/stop'],
    summarize: ({ run_id }) => `Stop the prints print run ${run_id} has not started yet`,
    handler: async ({ run_id }, { backend }) =>
      json(
        followed(
          await ok(
            backend.POST('/api/v1/print/runs/{run_id}/stop', { params: { path: { run_id } } }),
            `stop the rest of print run ${run_id}`,
          ),
        ),
      ),
  }),

  defineTool({
    name: 'confirm_plate_clear',
    label: 'Confirm the plate is clear',
    description:
      'Tells a run over the LAN that the printer\'s plate is clear, so it starts its next print. With "Wait for ' +
      'a cleared plate" on in Settings, such a run of several prints waits after each until someone says so ' +
      '(`lan_awaiting_clear`, and get_print_progress `lan_run.awaiting_clear`). A run queued on a busy printer ' +
      '(`lan_queued`, even of one print) waits so before its first print, whatever the setting says. Only call it once the user has ' +
      'said the plate is clear: the next print starts on whatever is on the bed. 409 when the run is not waiting, or while the printer prints.',
    input: z.object({
      run_id: runId,
      block_id: z
        .string()
        .optional()
        .describe('The wait this clears, from the run\'s blocks (`block_id`). Name it, so a clear for a wait that ended is refused (409 `block_ended`) and starts nothing.'),
    }),
    risk: 'outward',
    routes: ['POST /api/v1/print/runs/{run_id}/plate-cleared'],
    summarize: ({ run_id }) => `Say the plate is clear, so print run ${run_id} starts its next print`,
    handler: async ({ run_id, block_id }, { backend }) => {
      const what = `confirm the plate is clear for print run ${run_id}`
      const answer = await backend.POST('/api/v1/print/runs/{run_id}/plate-cleared', {
        params: { path: { run_id } },
        ...(block_id === undefined ? {} : { body: { block_id } }),
      })
      if (answer.response.status === 409 && (answer.error as { code?: unknown } | undefined)?.code === BLOCK_ENDED) {
        // Written `(HTTP 409, block_ended)`, so a flow's script can tell a wait that ended
        // (the built-in plate-clear flow ends quietly on it) from any other refusal.
        throw new ToolError(`${what} failed (HTTP 409, ${BLOCK_ENDED}): that wait has ended, so nothing was sent`, 409, undefined, BLOCK_ENDED)
      }
      return json(followed(await ok(Promise.resolve(answer), what)))
    },
  }),

  defineTool({
    name: 'confirm_print_without_supports',
    label: 'Let a print start without supports',
    description:
      'Tells a run over the LAN that it may print without the supports its slicer asked for. A run whose slice ' +
      'warned that an object needs supports (its `warnings`, kind `slicer`, ending "enable support generation") ' +
      'sends nothing to the printer and waits (`lan_awaiting_supports`, and get_print_progress ' +
      '`lan_run.awaiting_supports`). After this call it reads the printer and its trays as a run does, then starts. ' +
      'Only call it once the user has said the print may go without supports: a print that needs them can fail. To ' +
      'print with supports, stop the run (stop_print_run) and print again with supports on. 409 when the run is not waiting for this.',
    input: z.object({
      run_id: runId,
      block_id: z
        .string()
        .optional()
        .describe("The wait this answers, from the run's blocks (`block_id`, reason `supports`). Name it, so an answer for a wait that ended is refused (409 `block_ended`) and starts nothing."),
    }),
    risk: 'outward',
    routes: ['POST /api/v1/print/runs/{run_id}/supports-confirmed'],
    summarize: ({ run_id }) => `Let print run ${run_id} print without the supports its slicer asked for`,
    handler: async ({ run_id, block_id }, { backend }) => {
      const what = `let print run ${run_id} print without supports`
      const answer = await backend.POST('/api/v1/print/runs/{run_id}/supports-confirmed', {
        params: { path: { run_id } },
        ...(block_id === undefined ? {} : { body: { block_id } }),
      })
      if (answer.response.status === 409 && (answer.error as { code?: unknown } | undefined)?.code === BLOCK_ENDED) {
        throw new ToolError(`${what} failed (HTTP 409, ${BLOCK_ENDED}): that wait has ended, so nothing was sent`, 409, undefined, BLOCK_ENDED)
      }
      return json(followed(await ok(Promise.resolve(answer), what)))
    },
  }),

  defineTool({
    name: 'list_print_projects',
    label: 'List print projects',
    description:
      "Bambuddy's projects, to file prints under, and the default project (`last_project_id`), which only " +
      'the user changes, in Settings; also `folders`, the library folders of no project a print or ' +
      'file_output_in_project_folder may go to instead (`folder_id`), each with its `path`; and `sort`, how ' +
      'the picker orders them. get_default_print_project says where some content goes by default. With ' +
      "`native`, the destinations of a print over the LAN: ScadBuddy's own library folders, no projects, and " +
      'Bambuddy is not asked. Without `native`, every `folder_id` here (a project\'s or a folder\'s) is a Bambuddy library folder, ' +
      "not one of ScadBuddy's own: on library_backend native, list_library refuses it (404)." +
      PAGED,
    input: z.object({ native: z.boolean().optional(), ...pageInput }),
    risk: 'read',
    source:
      'Bambuddy data (printer, project, spool and archive names) that anyone with access to Bambuddy can write',
    bambuddyScope: ['Manage Projects'],
    routes: ['GET /api/v1/print/projects'],
    handler: async (args, { backend }) => {
      const { last_project_id, projects, folders, sort } = await ok(
        backend.GET('/api/v1/print/projects', { params: { query: { native: args.native } } }),
        'list projects',
      )
      const { items, ...rest } = page(projects ?? [], args, (p) => String(p.id), 'list_print_projects')
      return json({ last_project_id, sort, projects: items, folders: folders ?? [], ...rest })
    },
  }),

  defineTool({
    name: 'get_default_print_project',
    label: 'Read the default print project',
    description:
      'Where a print (or Arrange, or Generate) of some outputs and library files is filed by default: the one ' +
      'project they are all in already (`reason: "content"`), else the Settings default (`"settings"`), else ' +
      'none (`"none"`). Pass it to print_output as `project_id` to file ' +
      'the print as the print dialog would.',
    input: z.object({
      output_ids: z.array(outputId).max(100).optional(),
      library_file_ids: z.array(libraryFileId).max(100).optional(),
    }),
    risk: 'read',
    source:
      'Bambuddy data (printer, project, spool and archive names) that anyone with access to Bambuddy can write',
    bambuddyScope: ['Manage Projects', 'Manage Library'],
    routes: ['GET /api/v1/print/projects/default'],
    handler: async ({ output_ids, library_file_ids }, { backend }) =>
      json(
        await ok(
          backend.GET('/api/v1/print/projects/default', {
            params: { query: { output_id: output_ids, library_file_id: library_file_ids } },
          }),
          'read the default project',
        ),
      ),
  }),

  defineTool({
    name: 'list_library',
    label: 'Browse the Bambuddy library',
    description:
      "The print library, one folder at a time: the folder tree, and the files of `folder_id` (the top level " +
      'without it). Without `all` only unsliced 3MFs, the files print_output takes as `library_file_id`; with ' +
      'it every file, each flagged `printable`. A file ScadBuddy uploaded names its `output_id`. On ' +
      "library_backend native this is ScadBuddy's own library; `source: 'bambuddy'` then browses Bambuddy's instead " +
      '(the source of a bb_to_sb copy_library_files), every file type, unpaged.' +
      PAGED,
    input: z.object({
      folder_id: z.number().int().optional(),
      all: z.boolean().optional(),
      source: z
        .enum(['bambuddy'])
        .optional()
        .describe("Browse Bambuddy's library itself while ScadBuddy's own serves the page (library_backend native): the source side of a bb_to_sb copy_library_files. Every file type, unpaged."),
      ...pageInput,
    }),
    risk: 'read',
    source: 'Bambuddy data (folder and file names) that anyone with access to Bambuddy can write',
    bambuddyScope: ['Manage Library'],
    routes: ['GET /api/v1/print/library', 'GET /api/v1/print/bambuddy-library'],
    // The backend pages the folder's files (#2290), so only this page's files are read
    // for the outputs they came from (#5291 review); the tree comes with every page.
    handler: async (args, { backend }) => {
      if (args.source === 'bambuddy') {
        return json(
          await ok(
            backend.GET('/api/v1/print/bambuddy-library', { params: { query: { folder_id: args.folder_id } } }),
            "list Bambuddy's library",
          ),
        )
      }
      let listing = {}
      const { items, ...rest } = await backendPage(
        args,
        (file: { id: number }) => String(file.id),
        'list_library',
        async ({ limit, after }) => {
          const pending = backend.GET('/api/v1/print/library', {
            params: {
              query: { folder_id: args.folder_id, all: args.all, limit, ...(after === undefined ? {} : { after: Number(after) }) },
            },
          })
          const { files, ...rest } = await ok(pending, 'list the library')
          listing = rest
          return { items: files ?? [], total: totalCount((await pending).response) }
        },
      )
      return json({ ...listing, files: items, ...rest })
    },
  }),

  // #3630 — a file found by name, without walking the folders one at a time; #7336 — ranked where
  // core serves the ranked search.
  defineTool({
    name: 'search_library',
    label: 'Search the library',
    description:
      'Find files in the print library in every folder at once. Where the ranked search is served, the search is ' +
      'ranked (`ranked: true`): each word of `query` must match the file\'s name, a folder of its path, its model\'s name ' +
      'or a model tag, as a word start, inside a word or, from 3 letters, close to a word (a typo); the best ' +
      'match comes first. Each hit has `matches` (the field and the span each word matched), `folder_path`, ' +
      '`print_count`, `model` and `copies` (other files with the same bytes, `copy_ids`). Filters: `types` ' +
      '(`3mf`, `stl`, `sliced`; none is every type), `folder_id` (that folder and its subfolders), `printed`, ' +
      '`include_trash`; `limit` (20, at most 100) and `cursor` (the previous answer\'s `next_cursor`, with the ' +
      'same query and filters) page it. A library with no ranked search (Bambuddy\'s, or one where the ranked ' +
      "search is not served) is searched by name only (`ranked: false`): each word must appear in the file's name " +
      'or folder path; without `all` only unsliced 3MFs (`hidden` counts the other matches), at most 100 files, ' +
      '`total` says how many matched; that library is read whole and kept for 30 s, so pass `fresh: true` after ' +
      'changing it. There `types`, `folder_id`, `printed`, `include_trash` and `cursor` are refused: search again ' +
      'without them.',
    input: z.object({
      query: z.string().min(1).max(200),
      all: z.boolean().optional(),
      fresh: z.boolean().optional(),
      types: z.array(z.enum(['3mf', 'stl', 'sliced'])).max(3).optional(),
      folder_id: z.number().int().positive().optional(),
      printed: z.boolean().optional(),
      include_trash: z.boolean().optional(),
      limit: z.number().int().min(1).max(100).optional(),
      cursor: z.string().min(1).max(512).optional(),
    }),
    risk: 'read',
    source: 'Library data (folder, file, model and tag names) that anyone with access to the library or Bambuddy can write',
    bambuddyScope: ['Manage Library'],
    routes: ['GET /api/v1/print/library/search'],
    handler: async ({ query, all, fresh, types, folder_id, printed, include_trash, limit, cursor }, { backend }) => {
      const ranked = await librarySearchClient(backend).GET('/api/v1/library/search', {
        params: { query: { q: query, type: types, folder_id, printed, include_trash, limit, cursor } },
      })
      if (ranked.response.ok) return json({ ranked: true, ...ranked.data })
      if (!rankedUnserved(ranked.response.status, ranked.error)) {
        await ok(Promise.resolve(ranked), 'search the library') // throws: the answer is not ok
      }
      if (cursor !== undefined) {
        throw new ToolError('This library has no ranked search, so `cursor` does not apply: search again without it.')
      }
      const ranking = Object.entries({ types, folder_id, printed, include_trash })
        .filter(([, v]) => v !== undefined)
        .map(([k]) => `\`${k}\``)
      if (ranking.length > 0) {
        throw new ToolError(
          `This library has no ranked search, so ${ranking.join(', ')} ${ranking.length === 1 ? 'does' : 'do'} not ` +
            'apply: search again without them, by name only.',
        )
      }
      const named = await ok(
        backend.GET('/api/v1/print/library/search', { params: { query: { q: query, all, fresh } } }),
        'search the library',
      )
      return json({ ranked: false, ...named })
    },
  }),

  // #5321 — one file by id, whatever its type, with where it is.
  defineTool({
    name: 'get_library_file',
    label: 'Read a library file',
    description:
      "One file of the print library by id, as list_library gives it with `all` (a sliced file or an STL " +
      "too), plus `folder_path`, its folder's names from the top. `output_id` names the ScadBuddy output " +
      'it was made from, if any. An id the library does not have is an error.',
    input: z.object({ file_id: libraryFileId }),
    risk: 'read',
    source: 'Bambuddy data (folder and file names) that anyone with access to Bambuddy can write',
    bambuddyScope: ['Manage Library'],
    routes: ['GET /api/v1/print/library/{file_id}'],
    handler: async ({ file_id }, { backend }) =>
      json(
        await ok(
          backend.GET('/api/v1/print/library/{file_id}', { params: { path: { file_id } } }),
          'read the library file',
        ),
      ),
  }),

  // #2167 — Bambuddy's library writes: a delete to its trash, and the restore that undoes it.
  defineTool({
    name: 'delete_library_files',
    label: 'Delete Bambuddy library files',
    description:
      "Delete files from Bambuddy's library (ids from list_library), moving them to Bambuddy's trash. A file " +
      'linked from an external folder (`is_external`) is removed for good. Bambuddy may skip a file its API ' +
      "key's user did not add: those are listed in `skipped`, not deleted. A file a print waiting in " +
      "Bambuddy's queue names is refused. restore_library_files undoes a delete.",
    input: z.object({ file_ids: z.array(libraryFileId).min(1).max(500) }),
    risk: 'outward',
    bambuddyScope: ['Manage Library'],
    routes: ['POST /api/v1/print/library/delete'],
    summarize: ({ file_ids }) =>
      `Delete ${file_ids.length === 1 ? `library file ${file_ids[0]}` : `${file_ids.length} library files`} to Bambuddy's trash`,
    handler: async ({ file_ids }, ctx) =>
      json(
        await command(ctx, 'delete library files', (headers) =>
          ctx.backend.POST('/api/v1/print/library/delete', { body: { file_ids }, headers }),
        ),
      ),
  }),

  defineTool({
    name: 'restore_library_files',
    label: 'Restore Bambuddy library files',
    description:
      "Restore deleted files from Bambuddy's trash, under their own ids: a delete_library_files undone. A file " +
      'not in the trash (an external one, or one emptied from it) is listed in `skipped`.',
    input: z.object({ file_ids: z.array(libraryFileId).min(1).max(500) }),
    risk: 'outward',
    bambuddyScope: ['Manage Library'],
    routes: ['POST /api/v1/print/library/restore'],
    summarize: ({ file_ids }) =>
      `Restore ${file_ids.length === 1 ? `library file ${file_ids[0]}` : `${file_ids.length} library files`} from Bambuddy's trash`,
    handler: async ({ file_ids }, ctx) =>
      json(
        await command(ctx, 'restore library files', (headers) =>
          ctx.backend.POST('/api/v1/print/library/restore', { body: { file_ids }, headers }),
        ),
      ),
  }),

  // #2686: the writes the Bambuddy filesystem mount makes.
  defineTool({
    name: 'upload_library_file',
    label: 'Upload a file to the Bambuddy library',
    description:
      "Upload a file from your workspace into Bambuddy's library, at the top level or in `folder_id`. Give " +
      '`workspace_path` with its `workspace_sha256`; save a file there first with workspace_save, http_request ' +
      '`save_to_workspace` or workspace_write. The library name is `filename`, by default the workspace file\'s own ' +
      'name. Returns the file\'s id, name and folder.',
    input: z.object({
      folder_id: z.number().int().positive().optional().describe('A folder id from list_library; omitted is the top level'),
      filename: z.string().min(1).optional().describe('e.g. "cube.3mf"'),
      workspace_path: workspacePathInput,
      workspace_sha256: workspaceShaInput,
    }),
    risk: 'outward',
    bambuddyScope: ['Manage Library'],
    routes: ['POST /api/v1/print/library/files'],
    summarize: ({ filename, workspace_path, folder_id }) =>
      `Upload ${filename ?? workspace_path} to Bambuddy's library folder ${folder_id ?? 'top level'}`,
    handler: async ({ folder_id, filename, workspace_path, workspace_sha256 }, ctx) => {
      const info = await workspaceFile(ctx, { path: workspace_path, sha256: workspace_sha256 }, 'upload_library_file')
      const name = filename ?? uploadName(info.path)
      const answer = await command(ctx, `upload ${name}`, (headers) =>
        ctx.backend.POST('/api/v1/print/library/files', {
          body: { file: name, folder_id: folder_id ?? null },
          ...uploadInit(
            ctx,
            info,
            { name: 'file', filename: name, type: 'application/octet-stream' },
            headers,
            folder_id === undefined ? {} : { folder_id: String(folder_id) },
          ),
        }),
      )
      return json(withSent(answer, info))
    },
  }),

  defineTool({
    name: 'update_library_file',
    label: 'Rename or move a Bambuddy library file',
    description:
      "Rename a file in Bambuddy's library or move it to another folder (ids from list_library). Give " +
      '`filename`, `folder_id` or both; `folder_id` 0 moves it to the top level.',
    input: z.object({
      file_id: libraryFileId,
      filename: z.string().min(1).optional(),
      folder_id: z.number().int().min(0).optional().describe('0 is the top level'),
    }),
    risk: 'outward',
    bambuddyScope: ['Manage Library'],
    routes: ['PATCH /api/v1/print/library/{file_id}'],
    summarize: ({ file_id }) => `Rename/move library file ${file_id}`,
    handler: async ({ file_id, filename, folder_id }, ctx) =>
      json(
        await command(ctx, `update library file ${file_id}`, (headers) =>
          ctx.backend.PATCH('/api/v1/print/library/{file_id}', {
            params: { path: { file_id } },
            body: { filename, folder_id },
            headers,
          }),
        ),
      ),
  }),

  defineTool({
    name: 'create_library_folder',
    label: 'Create a Bambuddy library folder',
    description: "Make a folder in Bambuddy's library, at the top level or inside `parent_id`.",
    input: z.object({
      name: z.string().min(1),
      parent_id: z.number().int().positive().optional().describe('A folder id from list_library; omitted is the top level'),
    }),
    risk: 'outward',
    bambuddyScope: ['Manage Library'],
    routes: ['POST /api/v1/print/library/folders'],
    summarize: ({ name }) => `Create library folder ${name}`,
    handler: async ({ name, parent_id }, ctx) =>
      json(
        await command(ctx, `create library folder ${name}`, (headers) =>
          ctx.backend.POST('/api/v1/print/library/folders', { body: { name, parent_id }, headers }),
        ),
      ),
  }),

  defineTool({
    name: 'update_library_folder',
    label: 'Rename or move a Bambuddy library folder',
    description:
      "Rename a folder in Bambuddy's library or move it under another folder. Give `name`, `parent_id` or both; " +
      '`parent_id` 0 moves it to the top level.',
    input: z.object({
      folder_id: z.number().int().positive(),
      name: z.string().min(1).optional(),
      parent_id: z.number().int().min(0).optional().describe('0 is the top level'),
    }),
    risk: 'outward',
    bambuddyScope: ['Manage Library'],
    routes: ['PATCH /api/v1/print/library/folders/{folder_id}'],
    summarize: ({ folder_id }) => `Rename/move library folder ${folder_id}`,
    handler: async ({ folder_id, name, parent_id }, ctx) =>
      json(
        await command(ctx, `update library folder ${folder_id}`, (headers) =>
          ctx.backend.PATCH('/api/v1/print/library/folders/{folder_id}', {
            params: { path: { folder_id } },
            body: { name, parent_id },
            headers,
          }),
        ),
      ),
  }),

  defineTool({
    name: 'delete_library_folder',
    label: 'Delete a Bambuddy library folder',
    description:
      "Delete a folder from Bambuddy's library along with its files and subfolders. Managed files go to " +
      "Bambuddy's trash (restore_library_files undoes that); a file linked from an external folder " +
      '(`is_external`) is deleted for good. Answers 409, before anything is deleted, if a print waiting in ' +
      "Bambuddy's queue names a file or Bambuddy's trash holds one of the folder's files, and 403 unless " +
      "the API key's user holds `library:delete_all` (without it the key cannot see other users' trash). " +
      'A file that could not be deleted is listed in `skipped`, and its ' +
      'folder and that folder\'s parents stay.',
    input: z.object({ folder_id: z.number().int().positive() }),
    risk: 'outward',
    bambuddyScope: ['Manage Library'],
    routes: ['POST /api/v1/print/library/folders/{folder_id}/delete'],
    summarize: ({ folder_id }) => `Delete library folder ${folder_id} and everything in it`,
    handler: async ({ folder_id }, ctx) =>
      json(
        await command(ctx, `delete library folder ${folder_id}`, (headers) =>
          ctx.backend.POST('/api/v1/print/library/folders/{folder_id}/delete', {
            params: { path: { folder_id } },
            headers,
          }),
        ),
      ),
  }),

  // #2670 — reorganising the library: a move and a rename keep each file's id; a copy is a new file.
  defineTool({
    name: 'move_library_file',
    label: 'Move Bambuddy library files',
    description:
      "Move files in Bambuddy's library (ids from list_library) into a folder: `folder_id`, or `folder_path` " +
      "(folder names from the top, joined by '/'), or neither for the top level. Each keeps its id, so its " +
      'print history, slices and remembered print choices stay with it. A file that leaves a project\'s folder ' +
      'names that project in `left_project`: the project no longer lists it, so say so. Bambuddy may skip a ' +
      "file its API key's user did not add: those are listed in `skipped`, not moved. A file moved into the " +
      "inbox (Settings' library folder) stops being tracked as an output's copy, so ScadBuddy never deletes it; " +
      'the next send uploads a fresh copy.',
    input: z.object({
      file_ids: z.array(libraryFileId).min(1).max(500),
      folder_id: z.number().int().positive().optional().describe('The folder to move into (list_library)'),
      folder_path: z.string().max(1024).optional().describe("The folder by path, e.g. 'Projects/Lamp', in place of folder_id"),
    }),
    risk: 'outward',
    bambuddyScope: ['Manage Library'],
    routes: ['POST /api/v1/print/library/move'],
    summarize: ({ file_ids, folder_id, folder_path }) =>
      `Move ${file_ids.length === 1 ? `library file ${file_ids[0]}` : `${file_ids.length} library files`} to ${folderName(folder_id, folder_path)}`,
    handler: async ({ file_ids, folder_id, folder_path }, ctx) =>
      json(
        await command(ctx, 'move library files', (headers) =>
          ctx.backend.POST('/api/v1/print/library/move', { body: { file_ids, folder_id, folder_path }, headers }),
        ),
      ),
  }),

  defineTool({
    name: 'copy_library_file',
    label: 'Copy Bambuddy library files',
    description:
      "Copy files in Bambuddy's library (ids from list_library) into a folder: `folder_id`, or `folder_path` " +
      "(folder names from the top, joined by '/'), or neither for the top level. Each copy is a new file with " +
      'its own id (`copied[].id`), the same name, bytes and notes. A file too large to copy, or one Bambuddy ' +
      'failed on (and any after it), is listed in `skipped`; the copies made before it are still in `copied`.',
    input: z.object({
      file_ids: z.array(libraryFileId).min(1).max(500),
      folder_id: z.number().int().positive().optional().describe('The folder to copy into (list_library)'),
      folder_path: z.string().max(1024).optional().describe("The folder by path, e.g. 'Projects/Lamp', in place of folder_id"),
    }),
    risk: 'outward',
    bambuddyScope: ['Manage Library'],
    routes: ['POST /api/v1/print/library/copy'],
    summarize: ({ file_ids, folder_id, folder_path }) =>
      `Copy ${file_ids.length === 1 ? `library file ${file_ids[0]}` : `${file_ids.length} library files`} to ${folderName(folder_id, folder_path)}`,
    handler: async ({ file_ids, folder_id, folder_path }, ctx) =>
      json(
        await command(ctx, 'copy library files', (headers) =>
          ctx.backend.POST('/api/v1/print/library/copy', { body: { file_ids, folder_id, folder_path }, headers }),
        ),
      ),
  }),

  defineTool({
    name: 'rename_library_file',
    label: 'Rename a Bambuddy library file',
    description:
      "Rename a file in Bambuddy's library (an id from list_library), keeping its id. The new name keeps the " +
      "file's extension ('.3mf', or '.gcode.3mf' for a sliced file); Bambuddy refuses a name a printer's SD card " +
      'would not take.',
    input: z.object({ file_id: libraryFileId, filename: z.string().min(1).max(255) }),
    risk: 'outward',
    bambuddyScope: ['Manage Library'],
    routes: ['POST /api/v1/print/library/rename'],
    summarize: ({ file_id, filename }) => `Rename library file ${file_id} to ${JSON.stringify(filename)}`,
    handler: async ({ file_id, filename }, ctx) =>
      json(
        await command(ctx, 'rename a library file', (headers) =>
          ctx.backend.POST('/api/v1/print/library/rename', { body: { file_id, filename }, headers }),
        ),
      ),
  }),

  // #6395 — a native library file's associations with a model or another file. ScadBuddy's
  // own records, re-settable: `write`, as remember_model_print_choices is.
  defineTool({
    name: 'associate_library_file',
    label: 'Associate a library file',
    description:
      "Record how a file in ScadBuddy's own library relates to a model or to another library file, said from the " +
      "file's side: the file is an `output_of` the target (a fixed or scaled copy of a model's print), a `variant_of` " +
      'it (a PETG-supports copy of another file), the `source_of` it, or `related_to` it (instructions for a model). ' +
      '`target` is `model:<slug>` (the model must exist) or `library:<file id>` (a live file of the native library). ' +
      'The same file, target and relation again keeps the association and replaces its note. To associate any other ' +
      '3MF, upload it with upload_library_file first. Only on library_backend=native.',
    input: z.object({
      file_id: libraryFileId.describe("A native library file's `id` (list_library)"),
      target: z
        .string()
        .regex(/^(model:(builtin:)?[a-z0-9][a-z0-9-]*|library:[1-9][0-9]*)$/, 'must be model:<slug> or library:<file id>')
        .max(200)
        .describe('`model:<slug>` or `library:<file id>`'),
      relation: z.enum(ASSOCIATION_RELATIONS),
      note: z.string().max(500).optional(),
    }),
    risk: 'write',
    routes: ['POST /api/v1/print/library/{file_id}/associations'],
    summarize: ({ file_id, target, relation }) => `Associate library file ${file_id}: ${relation} ${target}`,
    handler: async ({ file_id, target, relation, note }, { backend }) =>
      json(
        await ok(
          backend.POST('/api/v1/print/library/{file_id}/associations', {
            params: { path: { file_id } },
            body: { target, relation, note: note ?? '' },
          }),
          `associate library file ${file_id}`,
        ),
      ),
  }),

  defineTool({
    name: 'list_associations',
    label: 'List associations',
    description:
      "What a native library file (`file_id`) or a model (`slug`) is associated with. A file's list has its own " +
      'associations and those of other files naming it as their target; a model\'s has the files naming it. Each ' +
      "`relation` is said from `library_file_id`'s side (that file is an `output_of` the `target`). An implied one " +
      "(`id` null, `implied_by` set) is read live and cannot be removed: a model made from the file (its mesh source) " +
      "lists the file as `source_of` it, and a copy of a model's output as `output_of` it. Empty on Bambuddy's library." +
      PAGED,
    input: z
      .object({
        file_id: libraryFileId.optional().describe("A native library file's `id` (list_library)"),
        slug: slug.optional(),
        ...pageInput,
      })
      .refine((o) => (o.file_id === undefined) !== (o.slug === undefined), { message: 'name one: file_id or slug' }),
    risk: 'read',
    source: 'library file names, model names and notes that anyone with access to ScadBuddy can write',
    routes: ['GET /api/v1/print/library/{file_id}/associations', 'GET /api/v1/models/{slug}/associations'],
    handler: async (args, { backend }) => {
      const { file_id, slug: model } = args
      let found
      if (file_id !== undefined) {
        found = await ok(
          backend.GET('/api/v1/print/library/{file_id}/associations', { params: { path: { file_id } } }),
          `list library file ${file_id}'s associations`,
        )
      } else if (model !== undefined) {
        found = await ok(
          backend.GET('/api/v1/models/{slug}/associations', { params: { path: { slug: model } } }),
          `list model ${model}'s associations`,
        )
      } else {
        throw new ToolError('name one: file_id or slug')
      }
      // An implied one has no id: what it is read from, its file and its target name it.
      const { items, ...rest } = page(
        found.associations,
        args,
        (a) => a.id ?? `${a.implied_by}:${a.library_file_id}:${a.target}:${a.relation}`,
        'list_associations',
      )
      return json({ associations: items, ...rest })
    },
  }),

  defineTool({
    name: 'remove_association',
    label: 'Remove an association',
    description:
      "Remove a stored association of a native library file, by the `id` list_associations gives it. An implied one " +
      '(`id` null) cannot be removed. associate_library_file adds it again.',
    input: z.object({ association_id: z.string().uuid().describe('An association `id` from list_associations') }),
    risk: 'write',
    routes: ['DELETE /api/v1/print/library/associations/{association_id}'],
    summarize: ({ association_id }) => `Remove association ${association_id}`,
    handler: async ({ association_id }, { backend }) => {
      await ok(
        backend.DELETE('/api/v1/print/library/associations/{association_id}', {
          params: { path: { association_id } },
        }),
        `remove association ${association_id}`,
      )
      return json({ removed: association_id })
    },
  }),

  // #9603 — a print's source library file: an association of that file (the file is the
  // `source_of` the print), re-settable, so `write` as associate_library_file is.
  defineTool({
    name: 'set_print_library_file',
    label: "Set a print's library file",
    description:
      "Link a print (`archive_id`, from list_prints or get_print) to the file of ScadBuddy's own library it was " +
      'printed from, or remove the link with `library_file_id` null. Use it when the print\'s own record names no ' +
      'file or the wrong one, as for an imported print. Another file replaces the link; the same file again changes ' +
      "nothing. The print's own record is unchanged: `recorded_library_file_id` in the answer is the file it names. " +
      "The link is also one of the file's associations (list_associations: `source_of` `archive:<archive id>`). " +
      '404 `print_not_found`: no print of that archive. 422 `library_file_not_found`: no live native file of that id. ' +
      '422 `library_file_per_print`: the file is the copy one print run laid out. 409 `library_not_native`: ' +
      'library_backend is not native. A 404 with no reason: the server does not serve this route yet.',
    input: z.object({
      archive_id: z.number().int().min(1).describe("The print's `archive_id`"),
      library_file_id: z
        .number()
        .int()
        .min(1_000_000_000)
        .nullable()
        .describe("A native library file's `id` (list_library, search_library), or null to remove the link"),
    }),
    risk: 'write',
    routes: [],
    summarize: ({ archive_id, library_file_id }) =>
      library_file_id === null
        ? `Remove print ${archive_id}'s library file link`
        : `Link print ${archive_id} to library file ${library_file_id}`,
    handler: async ({ archive_id, library_file_id }, { backend }) =>
      json(
        await ok(
          printLibraryFileClient(backend).PUT('/api/v1/prints/{archive_id}/library-file', {
            params: { path: { archive_id } },
            body: { library_file_id },
          }),
          `set print ${archive_id}'s library file`,
        ),
      ),
  }),

  // ── write: preferences the print dialog remembers (ScadBuddy-local, re-settable) ──
  defineTool({
    name: 'remember_model_print_choices',
    label: "Remember a model's print choices",
    description:
      "Remember what a model's (or a Bambuddy library file's, `library_file_id`) print dialog opens on next " +
      'time: the printer, per-slot spools, nozzles, the quality tier or named process, the print sequence, and ' +
      'the slicer settings per filament slot (`part_settings`, #5627), whether the print waits for ' +
      'each slot\'s colour (`force_colour_match`, #6218, #8683; nothing remembered is on), and any Bambu Studio ' +
      'process settings (`process_overrides`, #2998: every key accepted, the slicer judges it) and filament settings per ' +
      'slot (`filament_settings`, #9179), and whether the filament presets\' process values apply (`filament_process_values`, #9992; nothing remembered is on), and whether the mesh is repaired before the slice (`repair_mesh`, #10166; nothing remembered is off), and whether a library file prints with its author\'s own settings (`file_settings`, #11654; nothing remembered is on). Replaces the entry whole: an omitted ' +
      'part is forgotten, and passing nothing forgets them all (get_print_choices shows the current ' +
      '`model_choices`). Settings per slot are kept per model or library file only, never by set_print_options: ' +
      "a slot number names one file's colour.",
    input: z
      .object({
        slug: slug.optional(),
        library_file_id: libraryFileId.optional(),
        printer_id: z.number().int().nullable().optional(),
        printer: z
          .string()
          .max(64)
          .nullable()
          .optional()
          .describe('A registry printer id (list_printers); with none, printer_id is kept as the registry printer that links it'),
        filament_plan: z.array(slotChoice).optional().describe('Only spools moved off the suggestion'),
        nozzles: z.array(nozzleChoice).max(2).optional(),
        tier: tier.nullable().optional(),
        process_name: z.string().max(200).nullable().optional().describe('An Advanced-mode Bambu process by name or a ScadBuddy process preset as `sb-<id>` (process_preset_list; applied only when ScadBuddy slices, refused `no-process` when Bambuddy slices), in place of a tier'),
        print_sequence: z
          .enum(['by layer', 'by object'])
          .nullable()
          .optional()
          .describe("An Advanced-mode print sequence (#4970); omit for the template's own"),
        part_settings: partSettings,
        force_colour_match: z
          .boolean()
          .nullable()
          .optional()
          .describe("Whether the print waits for a tray of each slot's colour: Bambuddy's queue, or on a native run its own queue on the printer (#6218, #8683); omit or null for the default, on"),
        process_overrides: processOverrides.describe(
          'Any Bambu Studio process settings the dialog opens on (#2998), as {key: value}: every key but the host-side ones is accepted, ' +
            "with no allowlist, and the slicer judges it when the print slices; they win over the template's defaults " +
            'and over the prime tower, supports and print sequence. Omit to forget them.',
        ),
        filament_settings: filamentSettings.describe(
          'Any Bambu Studio filament settings per slot the dialog opens on (#9179), as {"<slot_id>": {key: value}}: ' +
            "every key but the host-side ones is accepted, and the slicer judges it. They win over a filament profile's. " +
            'Omit to forget them.',
        ),
        filament_process_values: filamentProcessValues
          .nullable()
          .optional()
          .describe("Whether a filament preset's process values apply (#9992); omit or null for the default, on"),
        repair_mesh: repairMesh
          .nullable()
          .optional()
          .describe('Whether the mesh is repaired before the slice (#10166); omit or null for the default, off'),
        file_settings: fileSettings
          .nullable()
          .optional()
          .describe("Whether a library file prints with the settings its author changed (#11654); omit or null for the default, on"),
      })
      .refine((o) => (o.slug === undefined) !== (o.library_file_id === undefined), {
        message: 'name one: slug or library_file_id',
      }),
    risk: 'write',
    routes: ['PUT /api/v1/print/models/{slug}/choices', 'PUT /api/v1/print/library/{file_id}/choices'],
    handler: async (
      {
        slug,
        library_file_id,
        printer_id,
        printer,
        filament_plan,
        nozzles,
        tier,
        process_name,
        print_sequence,
        part_settings,
        force_colour_match,
        process_overrides,
        filament_settings,
        filament_process_values,
        repair_mesh,
        file_settings,
      },
      { backend },
    ) => {
      const body = {
        printer_id: printer_id ?? null,
        printer: printer ?? null,
        filament_plan: filament_plan ?? [],
        nozzles: nozzles ?? [],
        tier: tier ?? null,
        process_name: process_name ?? null,
        print_sequence: print_sequence ?? null,
        part_settings: part_settings ?? null,
        force_colour_match: force_colour_match ?? null,
        process_overrides: process_overrides ?? null,
        filament_settings: filament_settings ?? null,
        filament_process_values: filament_process_values ?? null,
        repair_mesh: repair_mesh ?? null,
        file_settings: file_settings ?? null,
      }
      if (library_file_id !== undefined) {
        return json(
          await ok(
            backend.PUT('/api/v1/print/library/{file_id}/choices', { params: { path: { file_id: library_file_id } }, body }),
            `remember choices for library file ${library_file_id}`,
          ),
        )
      }
      if (slug === undefined) throw new ToolError('name one: slug or library_file_id')
      return json(
        await ok(
          backend.PUT('/api/v1/print/models/{slug}/choices', { params: { path: { slug } }, body }),
          `remember choices for ${slug}`,
        ),
      )
    },
  }),

  defineTool({
    name: 'remember_printer_bed_type',
    label: "Remember a printer's bed type",
    description:
      'Remember which build plate type is on a printer (null to forget it). The printer is its Bambuddy ' +
      'printer id or its registry printer id (a LAN-only printer has only the latter). The plate is kept ' +
      'on the registry printer only (#5153): a Bambuddy id that no registry printer links is 404 (forgetting ' +
      'its plate is a no-op), so link it to a registry printer first, and do not retry the same call.',
    input: z.object({
      printer_id: z.union([z.number().int(), z.string().max(64)]),
      bed_type: z.string().max(64).nullable(),
    }),
    risk: 'write',
    routes: ['PUT /api/v1/print/printers/{printer_id}/bed-type'],
    handler: async ({ printer_id, bed_type }, { backend }) =>
      json(
        await ok(
          backend.PUT('/api/v1/print/printers/{printer_id}/bed-type', {
            params: { path: { printer_id: String(printer_id) } },
            body: { bed_type },
          }),
          `remember bed type of printer ${printer_id}`,
        ),
      ),
  }),

  // #4969: the print dialog's Advanced rack algorithm, a per-printer starting choice
  // like the plate (rack spec §4). print_output takes it for every print on that printer.
  defineTool({
    name: 'remember_printer_rack_algorithm',
    label: "Remember a printer's rack algorithm",
    description:
      "Remember how a printer's nozzle rack is ranked when a print leaves the hotend to ScadBuddy (#836): " +
      '`least_used` (the default), `oldest_first`, `newest_first`, or `bambuddy` (the printer picks; no ' +
      'nozzle mapping is sent). null forgets it. Every later print on that printer, the dialog\'s and ' +
      "print_output's, ranks by it. Answers the algorithm now in force. The printer is its Bambuddy " +
      'printer id or its registry printer id (a LAN-only printer has only the latter).',
    input: z.object({
      printer_id: z.union([z.number().int(), z.string().max(64)]),
      algorithm: z.enum(['least_used', 'oldest_first', 'newest_first', 'bambuddy']).nullable(),
    }),
    risk: 'write',
    routes: ['PUT /api/v1/print/printers/{printer_id}/rack-algorithm'],
    // No `version` (#1216): an unordered save, which leaves the dialog's ordering alone.
    handler: async ({ printer_id, algorithm }, { backend }) =>
      json(
        await ok(
          backend.PUT('/api/v1/print/printers/{printer_id}/rack-algorithm', {
            params: { path: { printer_id: String(printer_id) } },
            body: { algorithm },
          }),
          `remember rack algorithm of printer ${printer_id}`,
        ),
      ),
  }),

  // ── outward: everything that uploads to, creates in or queues on Bambuddy ──
  defineTool({
    name: 'send_to_bambuddy',
    label: 'Send to Bambuddy',
    description:
      "Upload an output's 3MF to Bambuddy's library folder. Nothing is sliced or queued: printing is " +
      'print_output.',
    // Strict, so an older client still asking for `mode: 'queue'` or `copies` is refused
    // rather than silently given a library upload (the HTTP route 422s the same, #312).
    input: z.object({ output_id: outputId }).strict(),
    risk: 'outward',
    bambuddyScope: ['Manage Library'],
    routes: ['POST /api/v1/outputs/{output_id}/send'],
    title: ({ output_id }) => `Send output ${output_id} to Bambuddy`,
    summarize: ({ output_id }) => `Send output ${output_id} to Bambuddy's library`,
    handler: async ({ output_id }, ctx) =>
      json(
        await command(ctx, `send ${output_id}`, (headers) =>
          ctx.backend.POST('/api/v1/outputs/{output_id}/send', {
            params: { path: { output_id } },
            body: { mode: 'library' },
            headers,
          }),
        ),
      ),
  }),

  defineTool({
    name: 'print_output',
    label: 'Print an output',
    description:
      'Print an output, or a file already in Bambuddy\'s library (`library_file_id`, from list_library): the ' +
      'same print, only the 3MF it slices comes from the library. Spool-first: slice with presets the backend ' +
      'derives from the chosen spools, nozzles, quality and plate, then queue it on one printer, behind one ' +
      'approval. Any choice left out is filled ' +
      "the way the print dialog opens: the chosen printer, the model's (or file's) remembered nozzles, tier or " +
      "process and spools (else 0.4 mm with one flow for both sides, High Flow when either side has a High Flow " +
      "nozzle of that size and Standard otherwise, the Standard tier and the suggested spools), and the printer's " +
      'preselected plate type. A remembered ScadBuddy process preset (`sb-<id>`) that this print cannot apply falls ' +
      'back to the remembered tier, and `process_note` in the answer says so. A choice the backend cannot resolve (mixed nozzle sizes, a slot with no ' +
      'spool or preset) is refused before anything is sliced. `project_id` files the print under a Bambuddy ' +
      'project: omit it for the default project (`last_project_id`), or pass null for "No project". ' +
      '`folder_id` (from list_print_projects\' `folders`) puts the 3MF in a library folder of no project ' +
      'instead; it cannot be sent with a `project_id`. ' +
      '`printer` names a registry printer by its id (list_printers) in place of `printer_id`. ' +
      'On a printer a run reaches over the LAN (a row that links no Bambuddy printer, or one ' +
      "get_print_choices lists in `lan_printers` for that `printer`) the print goes to the printer with no " +
      'Bambuddy call, as the print dialog sends it: spools are its loaded trays, by the negative `spool_id`s ' +
      'get_print_filaments gives them, there is no project (a `project_id` is refused; `folder_id` names one ' +
      "of ScadBuddy's own folders, list_print_projects with `native`) and no queue item; the calibrations and " +
      'timelapse in `options` still go to the printer. `path: "bambuddy"` queues such a print through Bambuddy ' +
      'instead, with a project. ' +
      "A Bambuddy virtual printer (#9494; get_print_choices lists the ones it may name in `virtual_printers`, " +
      'each with a `reason` when it cannot take a print) is a `printer` too, by its registry id: the print is ' +
      'sliced for the printer it forwards to, from that printer\'s trays, and handed to Bambuddy over the LAN, ' +
      "which queues, archives or holds it for review by the virtual printer's `mode`. The result's " +
      '`handed_over` names each copy handed over, and there is no progress to follow. ' +
      'The run slices and queues in the background: this waits for it and answers with the run and its ' +
      '`result` (warnings, queue item ids; over the LAN, `path: "native"` and a `follow` handle instead), or ' +
      'hands back the still-running run to poll with get_print_run. Then follow the print with ' +
      'get_print_progress. ' +
      "Tell the person each `result.warnings` entry of kind `slicer` (the slicer's own text for a plate, such as floating regions or large overhangs, also for a plate that queued an earlier slice): it may mean a failed print. " +
      'Before anything is sliced the print analyzers judge the print (as run_analyzers does), and `analysis` in ' +
      'the answer lists what they found. An open error finding refuses the print: after the user agrees, ' +
      'ignore it with record_analyzer_decision or accept one of its fixes and name it in `accepted_fixes`, ' +
      'then call again. ' +
      "A `printer` that links a Bambuddy printer is checked against the print's choices (as get_print_choices " +
      'reads them) before the approval and again before the run, to learn whether it prints over the LAN: ' +
      'if that read fails, the call fails with it and nothing is approved or sent. ' +
      'Before the print is sent the printer is read as get_printers_now reads it, and `printer_now` in the answer ' +
      'says what it does when it is not idle (its job, progress and minutes left) and what this print does ' +
      "meanwhile: over the LAN it waits in ScadBuddy's queue until that print has ended and someone says the plate " +
      'is clear (confirm_plate_clear), or, with the setting `lan_queue_when_busy` off, the printer would refuse it ' +
      "and no print is started; through Bambuddy it waits in Bambuddy's queue. " +
      FOLLOW_NAMES,
    input: PRINT_OUTPUT_INPUT,
    risk: 'outward',
    bambuddyScope: ['Read Status', 'Manage Library', 'Manage Queue'],
    routes: [
      'POST /api/v1/print/outputs/{output_id}/run',
      'POST /api/v1/print/library/{file_id}/run',
      'POST /api/v1/print/outputs/{output_id}/check',
      'POST /api/v1/print/library/{file_id}/check',
      'POST /api/v1/analyzers/run',
      'GET /api/v1/print/runs/{run_id}',
      'GET /api/v1/printers/{printer_id}',
      'GET /api/v1/print/printers/now',
    ],
    title: (args) => `Print ${sourceName(args)}${args.copies && args.copies > 1 ? ` × ${args.copies}` : ''}`,
    summarize: (args) => printSummary(args),
    // #4442: the approval names the printer that prints, and approves the pair it is: a
    // registry `printer` is sent with the `printer_id` it links, so confirm_action runs
    // exactly what the person saw.
    // A row only the LAN reaches (#4646) is approved as sent: it links no printer_id to add.
    // A linked row the backend prints natively (#4660) is approved as a print over the LAN,
    // and a project its run would refuse is refused before anyone approves it. So every
    // linked row's line reads the choices, with or without a project_id: the "over the
    // LAN" wording needs them too. Only for the line: the run reads the choices again, so
    // an input-only call skips the read. A failed read fails the approval, as a failed
    // printer read does: a line worded for Bambuddy's path could approve a print that then
    // goes over the LAN. The run's own read decides: if the settings change between the
    // two reads, a project the line approved can still be refused when the run starts.
    prepareApproval: async (args, ctx, needs) => {
      const { printerId, name, lan } = await printerOf(args, ctx.backend, ctx.signal, needs)
      // #5352: a print asked through Bambuddy's queue never goes over the LAN.
      const native =
        lan === true ||
        (args.path !== 'bambuddy' &&
          needs.summary &&
          args.printer !== undefined &&
          (await linkedNative(ctx, sourceOf(args), args.printer, printerId)))
      if (native && !lan) refuseProject(name ?? `printer ${args.printer}`, args)
      const input = args.printer === undefined || lan ? args : { ...args, printer_id: printerId }
      return { input, summary: printSummary(input, name, native) }
    },
    // #4445: a flow's call that names only `printer` binds the printer_id the row links, or
    // null for a row only the LAN reaches, so a re-link since the approval never matches.
    // As backend flows/print_binding.py binds a person's approval.
    flowBinding: (args, resolved) =>
      args.printer === undefined || args.printer_id !== undefined ? {} : { printer_id: resolved.printer_id ?? null },
    // Its own wait for the print run, after the backend has accepted it.
    waitsMs: (_, ctx) => ACCEPTING_MS + ctx.renderWaitMs,
    handler: async (args, ctx) => {
      const { backend } = ctx
      const source = sourceOf(args)
      let { printer_id: printerId, nozzles: chosenNozzles, bed_type: bedType } = args
      // #3823 — a registry printer prints on the Bambuddy printer it links; both go to the
      // backend. A pair the registry no longer links is refused here (#4442 security
      // review), so the backend never falls back to a printer nobody approved. A row that
      // links none prints over the LAN with `printer_id` null (#4646), as the dialog sends it.
      let lanOnly = false
      let printerName: string | undefined
      if (args.printer !== undefined) {
        const resolved = await printerOf(args, backend, ctx.signal)
        printerId = resolved.printerId
        printerName = resolved.name
        lanOnly = resolved.lan === true
      }
      // Whether the run goes over the LAN: always for a LAN-only row, else as the choices
      // say (`lan_printers`, the server's `hot_path_native`), never the tool's own guess.
      let native = lanOnly
      let slots = args.filament_plan?.slots
      // #6218: what the model or file remembers, else on.
      let forceColourMatch = args.filament_plan?.force_colour_match
      // #9992: on unless named off in the call or remembered off.
      let processValues = args.filament_process_values
      // #10166: off unless named on in the call or remembered on.
      let repair = args.repair_mesh
      // #11654: on unless named off in the call or remembered off.
      let ownSettings = args.file_settings
      let chosenTier: z.infer<typeof tier> | null | undefined = args.tier
      let processName: string | null | undefined = args.process_name
      // Why a remembered process was dropped, for the answer.
      let processNote: string | undefined
      if (processName !== undefined) chosenTier = null
      // Fill what was left out the way the dialog does (frontend PrintPicker
      // `seedDialog`, spool-first spec §7), from the one read the dialog opens
      // on: GET /print/{outputs|library}/{id}/choices. /run takes no defaults of its own
      // for nozzles, spools or plate, so an omitted choice must be made here. A linked row
      // reads them even with every choice supplied: only they say whether it prints over
      // the LAN (#4660), and so whether a project is refused here rather than by /run.
      if (
        (args.printer !== undefined && !lanOnly) ||
        (printerId === undefined && !lanOnly) ||
        chosenNozzles === undefined ||
        bedType === undefined ||
        slots === undefined ||
        (chosenTier === undefined && processName === undefined)
      ) {
        const view = await getChoices(ctx, source, { printer_id: printerId, printer: args.printer })
        // #5352: asked through Bambuddy's queue, it never goes over the LAN.
        if (args.path !== 'bambuddy' && args.printer !== undefined && view.lan_printers?.includes(args.printer))
          native = true
        // A LAN-only row's view names no Bambuddy printer, and the run must send none.
        if (!lanOnly) printerId ??= view.printer_id ?? undefined
        bedType ??= view.bed_type
        const last = view.model_choices
        forceColourMatch ??= last?.force_colour_match ?? true
        processValues ??= last?.filament_process_values ?? true
        repair ??= last?.repair_mesh ?? false
        ownSettings ??= last?.file_settings ?? true
        const remembered = last?.nozzles ?? []
        // With nothing remembered, the printer's defaults: one flow for both sides, High
        // Flow when either side has a High Flow nozzle of the size (#1895, #4272). A
        // remembered pair comes back with one flow too.
        const defaults = view.default_nozzles ?? []
        if (chosenNozzles === undefined)
          chosenNozzles = remembered.length > 0 ? remembered : defaults.length > 0 ? defaults : DEFAULT_NOZZLES
        if (chosenTier === undefined && processName === undefined) {
          // A remembered process belongs to the remembered nozzle size.
          processName = remembered.length > 0 && args.nozzles === undefined ? (last?.process_name ?? null) : null
          // A remembered ScadBuddy process preset this print cannot apply (Bambuddy slices,
          // or the size no longer offers it) falls back to the tier, as the dialog's
          // QualityStep `stale` does: a remembered process is never required.
          const size = chosenNozzles[0]?.size
          if (
            processName?.startsWith('sb-') &&
            !(size !== undefined && view.own_process_presets?.[size]?.some((option) => option.ref === processName))
          ) {
            const fallback = last?.tier ?? 'standard'
            processNote = `The remembered process preset ${processName} does not apply to this print, so it prints at ${fallback} quality.`
            processName = null
          }
          // #11654: with neither remembered, a library file prints on the process it was saved with.
          if (processName === null && processNote === undefined && last?.tier == null && args.nozzles === undefined)
            processName = view.opening_choices?.process_name ?? null
          chosenTier = processName ? null : (last?.tier ?? 'standard')
        }
        if (slots === undefined) {
          // The choices read carries plate 1's filament step; any other plate,
          // or all of them, is read for itself (PrintPicker does the same).
          const filaments =
            args.plate_id === 1 && !args.all_plates
              ? view.filaments
              : await getFilaments(
                  ctx,
                  source,
                  args.all_plates
                    ? { printer_id: printerId, printer: args.printer, all_plates: true }
                    : { printer_id: printerId, printer: args.printer, plate_id: args.plate_id },
                )
          slots = seedPlan(filaments, last?.filament_plan ?? [])
        }
      }
      // A linked row the choices say prints natively refuses a project as a LAN-only row does.
      if (native && !lanOnly) refuseProject(printerName ?? `printer ${args.printer ?? printerId}`, args)
      // #10314: what the printer does now, as the print dialog says it before Print. A
      // printer that would refuse the print now gets none.
      const printerNow = await printerState(ctx, { printer: args.printer, printerId }, native)
      // One per call (#470): a call is a deliberate print, so the same choices again are
      // a new one rather than the last call's run. Every re-send below reuses it, so a
      // POST whose answer was lost re-attaches to its run instead of printing twice. A call
      // with a callKey (a harness tool use, a released turn's decided call) keys it on that,
      // so the same call run again (a re-placed continuation) re-attaches too (spec §7).
      const requestId = ctx.callKey ? idempotencyKey(ctx) : randomUUID()
      const body = {
        printer_id: printerId ?? null,
        ...(args.printer === undefined ? {} : { printer: args.printer }),
        copies: args.copies ?? null,
        plate_id: args.plate_id,
        all_plates: args.all_plates,
        filament_plan: { slots, force_colour_match: forceColourMatch ?? true, ids: 'sb' as const },
        choices: {
          nozzles: chosenNozzles,
          tier: chosenTier ?? null,
          process_name: processName ?? null,
          bed_type: bedType,
          filament_overrides: args.filament_overrides ?? {},
          ...(args.sides === undefined ? {} : { sides: args.sides }),
        },
        // Omitted stays omitted (the remembered project); null is "No project" (#317). Over
        // the LAN there is no project to name (#4646, plan 2026-10-18 D6), so none is sent.
        ...(args.project_id === undefined || native ? {} : { project_id: args.project_id }),
        // #3651 — a library folder in place of a project; the backend refuses both.
        ...(args.folder_id === undefined ? {} : { folder_id: args.folder_id }),
        options: args.options,
        ...(args.path === undefined ? {} : { path: args.path }),
        // The same for a library file as for an output (#907, #1756).
        ...(args.print_sequence === undefined ? {} : { print_sequence: args.print_sequence }),
        ...(args.filament_profiles?.length ? { filament_profiles: args.filament_profiles } : {}),
        ...(args.supports === undefined
          ? {}
          : {
              // Only what was asked for: a field left out keeps the template's (#2835 review).
              // With supports off, only that: the backend applies nothing else (#3179).
              supports: !args.supports.enabled
                ? { enabled: false }
                : {
                    enabled: true,
                    ...(args.supports.type === undefined ? {} : { type: args.supports.type }),
                    ...(args.supports.threshold_angle === undefined
                      ? {}
                      : { threshold_angle: args.supports.threshold_angle }),
                    ...(args.supports.on_build_plate_only === undefined
                      ? {}
                      : { on_build_plate_only: args.supports.on_build_plate_only }),
                  },
            }),
        // As given: the backend drops No sparse layers with the tower off (#3648 review).
        ...(args.prime_tower === undefined ? {} : { prime_tower: args.prime_tower }),
        ...(args.part_settings === undefined ? {} : { part_settings: args.part_settings }),
        // #2998: any process setting, as given; the backend keeps it in Bambu's shape.
        ...(args.process_overrides === undefined ? {} : { process_overrides: args.process_overrides }),
        // #9179: any filament setting per slot, as given.
        ...(args.filament_settings === undefined ? {} : { filament_settings: args.filament_settings }),
        // #9992: sent only when off; the backend's default is on.
        ...(processValues === false ? { filament_process_values: false } : {}),
        // #10166: sent only when on; the backend's default is off.
        ...(repair === true ? { repair_mesh: true } : {}),
        // #11654: sent only when off; the backend's default is on.
        ...(ownSettings === false ? { file_settings: false } : {}),
        ...(args.accepted_fixes?.length ? { accepted_fixes: args.accepted_fixes } : {}),
        request_id: requestId,
      }
      // #10166: the analyzers judge the print the run will make, before the slice.
      const analysis = await analysePrint(ctx, source, sourceName(args), {
        printer_id: body.printer_id,
        ...(args.printer === undefined ? {} : { printer: args.printer }),
        filament_plan: body.filament_plan,
        choices: body.choices,
        plate_id: body.plate_id,
        all_plates: body.all_plates,
        copies: body.copies,
        options: body.options,
        ...(args.path === undefined ? {} : { path: args.path }),
        ...(args.prime_tower === undefined ? {} : { prime_tower: args.prime_tower }),
        ...(args.print_sequence === undefined ? {} : { print_sequence: args.print_sequence }),
        ...(body.supports === undefined ? {} : { supports: body.supports }),
        ...(args.process_overrides === undefined ? {} : { process_overrides: args.process_overrides }),
        // #10191: the mesh checks judge the repaired mesh when the run repairs it.
        ...(repair === true ? { repair_mesh: true } : {}),
        // A library file's own supports count while its settings are used.
        ...(ownSettings === false ? { file_settings: false } : {}),
      })
      // #6758: the dialog's check before the slice, and its fix for the prime tower.
      const tower = args.move_prime_tower ? await moveTower(ctx, source, body) : undefined
      // A run no worker has picked up yet is a 202 followed to the run, not a 503
      // re-sent (#2795): each re-send of a print is a chance to print twice.
      const started = await reattachFollowing(
        ctx,
        () =>
          // Only the preference, not `CommandHeaders`: a run keys on the body's
          // `request_id`, never an `Idempotency-Key` (#3086).
          source.kind === 'library'
            ? backend.POST('/api/v1/print/library/{file_id}/run', {
                params: { path: { file_id: source.id } },
                headers: RESPOND_ASYNC,
                signal: ctx.signal,
                body,
              })
            : backend.POST('/api/v1/print/outputs/{output_id}/run', {
                params: { path: { output_id: source.id } },
                headers: RESPOND_ASYNC,
                signal: ctx.signal,
                body,
              }),
        `print ${sourceName(args)}`,
        ` The print may still have started (request ${requestId}): it has no run id yet for get_print_run. ` +
          `get_print_progress for this ${source.kind === 'library' ? 'library file' : 'output'} is safe to repeat and ` +
          "shows the print once it starts; check it and Bambuddy's queue before printing again, as calling " +
          'print_output again would be a second print.',
      )
      return runOutcome(await waitForRun(ctx, started), ctx, tower, processNote, analysis, printerNow)
    },
  }),

  defineTool({
    name: 'create_print_project',
    label: 'Create a Bambuddy print project',
    description:
      'Create a Bambuddy project (with its library folder), or link an existing one by `project_id`. ' +
      '`parent_id` nests a new project under an existing one, and its folder under the parent\'s folder; ' +
      'it applies only to a new project, and sent with `project_id` or `folder_id` it is refused (400), never ignored. ' +
      "A project's `folder_id` is a Bambuddy library folder, never one of ScadBuddy's own library folders: on library_backend native, " +
      'list_library refuses it (404); pass it as import_makerworld_model\'s `bambuddy_folder_id`, not its `folder_id`.',
    input: z.object({
      name: z.string().optional(),
      description: z.string().optional(),
      colour: z.string().optional(),
      tags: z.string().optional(),
      url: z.string().optional(),
      folder_id: z.number().int().optional(),
      project_id: z.number().int().optional(),
      parent_id: z.number().int().optional(),
    }),
    risk: 'outward',
    bambuddyScope: ['Manage Projects', 'Manage Library'],
    routes: ['POST /api/v1/print/projects'],
    keyed: true,
    summarize: ({ name, project_id }) =>
      project_id !== undefined ? `Link Bambuddy project ${project_id}` : `Create the Bambuddy project "${name ?? ''}"`,
    handler: async (args, ctx) =>
      json(
        await command(ctx, 'create project', (headers) =>
          ctx.backend.POST('/api/v1/print/projects', {
            headers,
            body: {
              name: args.name ?? null,
              description: args.description ?? null,
              colour: args.colour ?? null,
              tags: args.tags ?? null,
              url: args.url ?? null,
              folder_id: args.folder_id ?? null,
              project_id: args.project_id ?? null,
              parent_id: args.parent_id ?? null,
            },
          }),
        ),
      ),
  }),

  defineTool({
    name: 'file_output_in_project_folder',
    label: 'File an output in a project folder',
    description:
      "Upload an output's editable 3MF into a Bambuddy project's library folder, as Generate does with a " +
      'project chosen, or into a library folder of no project (`folder_id`, from list_print_projects\' ' +
      '`folders`) in its place: name one. Idempotent: the same destination again reuses the file already ' +
      'there (`created: false`), and a later print on the same printer reuses it too. On ScadBuddy\'s own ' +
      'library (`library_backend` native) a `folder_id` is one of its folders and the file is filed there with ' +
      'no Bambuddy: the answer\'s `bambuddy_url` is null, so offer no Bambuddy link; the file is in ScadBuddy\'s Library.',
    input: z
      .object({ output_id: outputId, project_id: z.number().int().optional(), folder_id: z.number().int().optional() })
      .refine((o) => (o.project_id === undefined) !== (o.folder_id === undefined), {
        message: 'name one: project_id or folder_id',
      }),
    risk: 'outward',
    bambuddyScope: ['Manage Library', 'Manage Projects'],
    routes: ['POST /api/v1/outputs/{output_id}/project-file'],
    summarize: ({ output_id, project_id, folder_id }) =>
      project_id !== undefined
        ? `Upload output ${output_id}'s 3MF into Bambuddy project ${project_id}'s folder`
        : `Upload output ${output_id}'s 3MF into Bambuddy library folder ${folder_id ?? ''}`,
    handler: async ({ output_id, project_id, folder_id }, ctx) =>
      json(
        await command(
          ctx,
          project_id !== undefined ? `file ${output_id} in project ${project_id}` : `file ${output_id} in folder ${folder_id ?? ''}`,
          (headers) =>
            ctx.backend.POST('/api/v1/outputs/{output_id}/project-file', {
              params: { path: { output_id } },
              body: project_id !== undefined ? { project_id } : { folder_id },
              headers,
            }),
        ),
      ),
  }),

  defineTool({
    name: 'file_output_under_project',
    label: 'File an output under a project',
    description:
      "File an output's, or a Bambuddy library file's (`library_file_id`), queue entries (and any finished " +
      "prints' archives) under a Bambuddy project: the entries named, else those of its newest print.",
    input: withSource({
      project_id: z.number().int().optional(),
      queue_item_ids: z.array(z.number().int()).default([]),
    }),
    risk: 'outward',
    bambuddyScope: ['Manage Projects'],
    routes: ['POST /api/v1/print/outputs/{output_id}/project', 'POST /api/v1/print/library/{file_id}/project'],
    summarize: (args) =>
      `File ${sourceName(args)}'s prints under Bambuddy project ${args.project_id ?? '(its own)'}`,
    handler: async ({ project_id, queue_item_ids, ...rest }, ctx) => {
      const source = sourceOf(rest)
      const body = { ...(project_id === undefined ? {} : { project_id }), queue_item_ids }
      return json(
        await command(ctx, `file ${sourceName(rest)} under a project`, (headers) =>
          source.kind === 'library'
            ? ctx.backend.POST('/api/v1/print/library/{file_id}/project', {
                params: { path: { file_id: source.id } },
                body,
                headers,
              })
            : ctx.backend.POST('/api/v1/print/outputs/{output_id}/project', {
                params: { path: { output_id: source.id } },
                body,
                headers,
              }),
        ),
      )
    },
  }),

]
