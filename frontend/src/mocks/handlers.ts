import { HttpResponse, delay, http } from 'msw'
import { RECORDS_ONLY_HEADER } from '../api/client'
import type {
  ArrangeRequest,
  Asset,
  BackfillState,
  AssetUsage,
  RenderAccepted,
  StoreUsage,
  AttachResult,
  ChoicesView,
  BoundingBox,
  CatalogueFont,
  Diagnostic,
  FilamentOptions,
  FontFamily,
  Job,
  ModelProjectPut,
  ModelProjects,
  CatalogueLibrary,
  InvalidLibraryEntry,
  ManifestObject,
  MediaView,
  NeedsBackfillProblem,
  ModelPatch,
  ModelPrintChoices,
  PrintCheck,
  ModelSummary,
  MergePreview,
  ModelVersion,
  Output,
  OutputPlate,
  ParamPreset,
  ParamPresetCreate,
  ParamPresetDuplicate,
  ParamPresetUpdate,
  ParamValue,
  Plate,
  PlateFit,
  PrintDetail,
  TimelapseFrames,
  PrintPage,
  PrintProgress,
  PrintRunRequest,
  PrintRun,
  WaitingPrint,
  PrintRunResult,
  PrintOptions,
  PrintOptionsState,
  PrintOptionsUpdate,
  ProjectChoices,
  ProjectFile,
  ProjectRequest,
  ProjectView,
  FolderView,
  SendResult,
  Settings,
  SourceCheck,
  Upstream,
  UpstreamState,
  UpstreamStatus,
} from '../api/types'
import { editPath, presetPath } from '../lib/deeplink'
import { type CatalogueQuery, DEFAULT_QUERY, MAX_TAG_FILTER_CHARS, MAX_TAG_FILTERS, filterModels, tagCounts } from '../lib/catalogueQuery'
import { foldFamily } from '../lib/fonts'
import { emitRealtime, realtimeHandler } from './realtime'
import { features } from './features'
import { trashFiledMockLibraryFiles } from './features/library'
import { attachmentsOf } from './features/printAttachments'
import { printersState } from './features/printers'
import { unknownTrayRefs } from './features/filament/unknownTrays'
import { mockRackCheck, mockRackPicks } from './features/rack'
import { mockTowerCheck } from './towerCheck'
import { mcpOidcHandlers, resetMcpOidcMock } from './mcpOidc'
import {
  MAX_META_BYTES,
  MAX_META_SIZE,
  MAX_SOURCE_CHARS,
  MAX_THUMBNAIL_BYTES,
  MAX_THUMBNAIL_SIZE,
} from '../lib/modelFolder'
import { resolveOptions } from '../lib/printOptions'
import { keychainGlb } from './glb'
import { footageFile, hasFootage } from './footage'
import { pictureResponse } from './picture'
import { aiPluginHandlers, resetAiPluginMocks } from './aiPlugins'
import { choicesView } from './choices'
import { normalisePresetText } from '../lib/presetName'
import * as fixtures from './fixtures'
import { UI_MODULES } from './templateUi'
import { SLICED_REASON, mockLibraryObjects } from './libraryObjects'

const base = '/api/v1'

/** The largest Bambuddy printer id: the backend's `_BAMBUDDY_ID_MAX`, an `integer` column (#6067). */
const BAMBUDDY_ID_MAX = 2 ** 31 - 1

/** A 1×1 PNG, for the image routes whose pixels no test looks at. */
const PLACEHOLDER_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='
const bytesOf = (base64: string) => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))

/**
 * #5627 — the process's part settings the output check answers: `0.20mm Standard @BBL
 * H2C`'s top shell layers (5, print-flow spec §4's measurement); the rest are examples.
 */
export const MOCK_PROCESS_PARTS: NonNullable<PrintCheck['process_part_settings']> = {
  top_shell_layers: 5,
  bottom_shell_layers: 3,
  wall_loops: 2,
  sparse_infill_density: 15,
  sparse_infill_pattern: 'grid',
  ironing_type: 'no ironing',
}

/**
 * #9992 — the filament values the check answers with the baselines while the switch is
 * on: slot 1's ScadBuddy filament preset sets one print-wide value. The backend answers
 * none on Bambuddy's slicer, which the dialog's switch shows off there.
 */
export const MOCK_FILAMENT_PROCESS_VALUES: NonNullable<PrintCheck['filament_process_values']> = [
  { slot: 1, ref: 'sb-41', name: 'PLA Speedy @H2C', per_part: {}, print_wide: { skirt_loops: '2' } },
]
export const MOCK_FILAMENT_PRINT_WIDE: NonNullable<PrintCheck['filament_print_wide']> = { skirt_loops: '2' }

/**
 * #9992 — the check's filament values, for a check that `asked` for the baselines: none once
 * slot 1 is given another preset than `sb-41`.
 */
export function mockFilamentValues(asked: boolean, body: PrintRunRequest): Partial<PrintCheck> {
  if (!asked || body.filament_process_values === false) return {}
  const slotOne = body.choices?.filament_overrides?.['1']
  if (slotOne && slotOne.id !== MOCK_FILAMENT_PROCESS_VALUES[0]!.ref) return {}
  return { filament_process_values: MOCK_FILAMENT_PROCESS_VALUES, filament_print_wide: MOCK_FILAMENT_PRINT_WIDE }
}

/** #10166 — what the check answers for a request with "Repair the mesh" on. */
export const MOCK_MESH_REPAIR: NonNullable<PrintCheck['mesh_repair']> = {
  changed: true,
  skipped: null,
  summary: '2 loose pieces removed; 0.010 mm trimmed at the bed',
  objects: [],
}

/** `ModelPrintChoices()` on the backend: every field at its default. */
export const NO_MODEL_CHOICES: Required<ModelPrintChoices> = {
  printer_id: null,
  printer: null,
  filament_plan: [],
  nozzles: [],
  tier: null,
  process_name: null,
  print_sequence: null,
  part_settings: null,
  force_colour_match: null,
  process_overrides: null,
  filament_settings: null,
  filament_process_values: null,
  repair_mesh: null,
  file_settings: null,
}

/** The backend's forget rule (`set_model_choices`): the body equals `ModelPrintChoices()`. */
export function isNoModelChoices(choices: ModelPrintChoices): boolean {
  return (
    choices.printer_id == null &&
    !choices.filament_plan?.length &&
    !choices.nozzles?.length &&
    choices.tier == null &&
    choices.process_name == null &&
    choices.print_sequence == null &&
    choices.force_colour_match == null &&
    choices.filament_process_values == null &&
    choices.repair_mesh == null &&
    choices.file_settings == null &&
    !Object.keys(choices.process_overrides ?? {}).length &&
    !Object.keys(choices.filament_settings ?? {}).length
  )
}

/** #1864 — both uploads of the bag clip are copies of the first output (Reagan). */
const INITIAL_LIBRARY_OUTPUTS: [number, string][] = [
  [89, 'a'.repeat(32)],
  [91, 'a'.repeat(32)],
]

const state = {
  models: [...fixtures.models] as ModelSummary[],
  /** A duplicate's copy by its `Idempotency-Key`: a re-send gets the first answer, as from the API. */
  duplicates: new Map<string, ModelSummary>(),
  /** #470 — the print runs `POST /print/outputs/:id/run` answered, by id. */
  printRuns: new Map<string, PrintRun>([[fixtures.printedRun.id, structuredClone(fixtures.printedRun)]]),
  schemas: { ...fixtures.schemas },
  outputs: [...fixtures.outputs] as Output[],
  sources: {
    'name-keychain': fixtures.keychainSource,
    [fixtures.BUILTIN_SLUG]: fixtures.keychainSource,
  } as Record<string, string>,
  /** #179 — README text per model; a model's `has_readme` follows it. */
  readmes: { 'name-keychain': fixtures.keychainReadme } as Record<string, string>,
  /** Per-template presets, shipped (`template-*`) and saved. */
  presets: structuredClone(fixtures.presets) as Record<string, ParamPreset[]>,
  settings: structuredClone(fixtures.settings) as Settings,
  printOptions: structuredClone(fixtures.printOptions) as PrintOptionsState,
  jobs: new Map<string, Job>([[fixtures.renderedJob.id, structuredClone(fixtures.renderedJob)]]),
  /** spec 2026-09-27 §7 — what each arrange job was built from, read when it is saved. */
  arranged: new Map<string, { sources: string[]; manifest: ManifestObject[] }>(),
  /** #902 — finished re-renders a read has seen once: the next read attaches them. */
  backfillsSeen: new Set<string>(),
  /** The last `POST /outputs/arrange` body, for tests to read back. */
  lastArrange: null as ArrangeRequest | null,
  /** #1864 — the output each library file ScadBuddy uploaded is a copy of. */
  libraryOutputs: new Map(INITIAL_LIBRARY_OUTPUTS),
  /**
   * #78 — per-model printer and spools, the store's `model_print_choices`; a library
   * file's (#313) under `library:<file id>`, as the store keeps them since #1754.
   */
  modelChoices: {} as Record<string, ModelPrintChoices>,
  /** #83 — the plate last printed on each printer, the store's `printer_bed_types`. */
  printerBedTypes: {} as Record<string, string>,
  projectTargets: {} as Record<string, { printer_id: number; nozzle_diameter?: string }>,
  projects: [...fixtures.projectViews] as ProjectView[],
  /** #3651 — the library folders of no project the destination picker offers. */
  folders: fixtures.destinationFolders.map((f) => ({ ...f })) as FolderView[],
  /** #1660 — the store's `model_projects`: `<slug>` or `<slug>/<preset id>` -> project. */
  modelProjects: {} as Record<string, { project_id: number; preset_name?: string | null }>,
  fonts: [...fixtures.fonts] as FontFamily[],
  /** #90 — one git history per model, newest first. */
  versions: structuredClone(fixtures.versions) as Record<string, ModelVersion[]>,
  /** #157 — each revision's `model.scad`, so a merge can read its `base`. */
  sourceAt: initialSourceAt(),
  fontCatalogue: fixtures.fontCatalogue.map((f) => ({ ...f })) as CatalogueFont[],
  libraries: structuredClone(fixtures.libraries) as CatalogueLibrary[],
  /** #204 — uploads for `file` parameters, keyed by their SHA-256 id. */
  assets: new Map<string, { meta: Asset; bytes: ArrayBuffer }>(),
  /** #237 — other files a duplicate's merge takes or keeps; none unless a test sets them. */
  mergeFiles: {} as Record<string, MergeFiles>,
  /** #289 — per-template plates of a multi-plate render; none unless a test sets them. */
  plates: {} as Record<string, NonNullable<Job['plates']>>,
  /**
   * The slots each plate of an output uses, by output id then plate number, as the
   * server reads them from the 3MF. Unset, plate N uses slot N.
   */
  plateSlots: {} as Record<string, Record<number, number[]>>,
  /** A template pipeline's outputs on every finished render of a slug; none unless set. */
  jobOutputs: {} as Record<string, NonNullable<Job['outputs']>>,
  renderColors: {} as Record<string, string[]>,
  /** #274 — uploaded media bytes by `<slug>/<file>`; the fixtures' are served by kind. */
  mediaFiles: new Map<string, ArrayBuffer>(),
  /** #311 — archives whose printer timelapse was pulled, by archive id -> file name. */
  pulledTimelapses: new Map<number, string>(),
  /** #722 — each built-in's media overlay, read from its record on its first write. */
  mediaOverlays: new Map<string, MediaOverlay>(),
  catalogueOffline: false,
  sidebarLinkId: 0,
  seq: 0,
  /**
   * Models whose default-render preview is "rendering": the backend makes one in the
   * background for a model created with no thumbnail, so the create answers without
   * it and a later read has it (`landPreviews`).
   */
  pendingPreviews: new Set<string>(),
}

/** Milliseconds a mock render spends pending, then running. */
export const MOCK_JOB_STEP_MS = 15

/**
 * #267 — a mock render moves on by itself, as a real one does, and announces each
 * state over the mock socket (`emitRealtime`), as `render/jobs.py` publishes it.
 * `GET /jobs/:id` only reports.
 */
function runJob(jobId: string): void {
  const announce = (kind: string) => {
    const job = state.jobs.get(jobId)
    if (job) emitRealtime(kind, [`job:${jobId}`], { job_id: jobId, slug: job.slug })
  }
  // Ids restart at every resetMockState, so a timer left by an earlier test checks
  // it is still acting on the job it was started for.
  const started = state.jobs.get(jobId)
  setTimeout(() => {
    const job = state.jobs.get(jobId)
    if (!job || job !== started || job.status !== 'pending') return
    job.status = 'running'
    job.log_tail = ['Compiling design (CSG Tree generation)...']
    announce('job.running')
    emitRealtime('job.progress', [`job:${jobId}`], { job_id: jobId, slug: job.slug, stage: 'render' })
    setTimeout(() => {
      if (state.jobs.get(jobId) !== job || job.status !== 'running') return
      if (String(job.params?.['name'] ?? '').toLowerCase() === fixtures.FAILING_NAME) {
        job.status = 'failed'
        job.error = 'openscad exited with 1'
        job.log_tail = fixtures.OPENSCAD_LOG_TAIL
        announce('job.failed')
        return
      }
      if (String(job.params?.['name'] ?? '').toLowerCase() === fixtures.CANCELLED_NAME) {
        job.status = 'cancelled'
        job.error = fixtures.CANCELLED_ERROR
        job.log_tail = fixtures.CANCELLED_LOG_TAIL
        // Withdrawn with no replacement: `render/projection.py`'s `_settled_kind`
        // announces `job.cancelled`, keeping `job.superseded` for a job a newer render
        // replaced (#607).
        announce('job.cancelled')
        return
      }
      if (String(job.params?.['name'] ?? '').toLowerCase() === fixtures.PICTURELESS_NAME) {
        job.status = 'failed'
        job.error = 'openscad exited with 1'
        job.log_tail = [
          "ERROR: Can't open file '/data/models/name-keychain/pic.svg', import() at line 12",
          'Current top level object is empty.',
        ]
        job.warnings = fixtures.FAILED_JOB_WARNINGS
        announce('job.failed')
        return
      }
      job.status = 'done'
      job.bbox_mm = bboxOf(job.params ?? {})
      job.colors = state.renderColors[job.slug] ?? colorsOf(job.slug, job.params ?? {})
      job.plates = state.plates[job.slug] ?? []
      if (state.jobOutputs[job.slug]) job.outputs = state.jobOutputs[job.slug]
      job.preview_url = `${base}/jobs/${job.id}/preview.glb`
      job.log_tail = ['Geometries in cache: 12', 'Total rendering time: 0:00:00.412']
      const name = String(job.params?.['name'] ?? '').toLowerCase()
      const crowded = name === fixtures.CROWDED_NAME
      job.notes = name === fixtures.NOTED_NAME || crowded ? fixtures.TEMPLATE_NOTES : []
      job.warnings = name === fixtures.WARNED_NAME || crowded ? fixtures.JOB_WARNINGS : []
      job.diagnostics = crowded ? fixtures.CROWDED_DIAGNOSTICS : []
      announce('job.done')
    }, MOCK_JOB_STEP_MS)
  }, MOCK_JOB_STEP_MS)
}

/** Arrange's refusal of outputs saved before it existed (`api/outputs.py`). */
const NEEDS_BACKFILL_PROBLEM = 'https://scadbuddy.dev/problems/needs-backfill'

/**
 * #902 — a read of an output whose re-render has ended: done (from the second read on),
 * it gains the objects the render recorded and drops the marker; failed or cancelled, the marker says why.
 */
function settleBackfill(output: Output): Output {
  const pending = output.backfill
  if (!pending || pending.error) return output
  const job = state.jobs.get(pending.job_id)
  if (!job) {
    output.backfill = { ...pending, error: `the re-render ${pending.job_id} is gone` }
  } else if (job.status === 'done' && !state.backfillsSeen.has(job.id)) {
    // The API attaches on its next reconcile pass, not as the job ends: one read waits,
    // and the attach is announced (#1970).
    state.backfillsSeen.add(job.id)
    const { id, slug } = output
    setTimeout(() => emitRealtime('output.updated', ['outputs', `model:${slug}`], { output_id: id, slug }), 0)
  } else if (job.status === 'done') {
    output.manifest = fixtures.backfilledManifest(output.slug, output.colors ?? [])
    output.backfill = null
  } else if (job.status === 'failed' || job.status === 'cancelled') {
    output.backfill = { ...pending, error: job.error ?? `the re-render was ${job.status}` }
  }
  return output
}

/** Reset every mutable fixture. Call between tests. */
export function resetMockState(): void {
  resetAiPluginMocks()
  resetMcpOidcMock()
  state.models = fixtures.models.map((m) => ({ ...m }))
  state.duplicates.clear()
  state.printRuns = new Map([[fixtures.printedRun.id, structuredClone(fixtures.printedRun)]])
  state.schemas = { ...fixtures.schemas }
  state.outputs = fixtures.outputs.map((o) => ({ ...o }))
  state.sources = {
    'name-keychain': fixtures.keychainSource,
    [fixtures.BUILTIN_SLUG]: fixtures.keychainSource,
  }
  state.readmes = { 'name-keychain': fixtures.keychainReadme }
  state.presets = structuredClone(fixtures.presets)
  state.settings = structuredClone(fixtures.settings)
  state.printOptions = structuredClone(fixtures.printOptions)
  state.jobs.clear()
  state.jobs.set(fixtures.renderedJob.id, structuredClone(fixtures.renderedJob))
  state.arranged.clear()
  state.backfillsSeen.clear()
  state.lastArrange = null
  state.libraryOutputs = new Map(INITIAL_LIBRARY_OUTPUTS)
  state.modelChoices = {}
  state.printerBedTypes = {}
  state.projectTargets = {}
  state.projects = fixtures.projectViews.map((p) => ({ ...p }))
  state.folders = fixtures.destinationFolders.map((f) => ({ ...f }))
  state.modelProjects = {}
  state.fonts = fixtures.fonts.map((f) => ({ ...f }))
  state.versions = structuredClone(fixtures.versions)
  state.sourceAt = initialSourceAt()
  state.fontCatalogue = fixtures.fontCatalogue.map((f) => ({ ...f }))
  state.libraries = structuredClone(fixtures.libraries)
  state.assets.clear()
  state.mergeFiles = {}
  state.plates = {}
  state.plateSlots = {}
  state.jobOutputs = {}
  state.renderColors = {}
  state.mediaFiles.clear()
  state.pulledTimelapses.clear()
  state.mediaOverlays.clear()
  state.catalogueOffline = false
  state.sidebarLinkId = 0
  state.seq = 0
  state.pendingPreviews.clear()
  printsListByCore = true
  printRunPrinters.clear()
  for (const feature of features) feature.reset?.()
}

/**
 * #10142 — who answers `GET /prints`: core (true, the default) ignores
 * `RECORDS_ONLY_HEADER`; Python (false) answers a read with it at `1` 404.
 */
let printsListByCore = true

/** #10876 — the registry printer a print's run names, by archive id (core's `c.printer`). */
const printRunPrinters = new Map<number, string>()

export function setPrintRunPrinter(archiveId: number, registryId: string): void {
  printRunPrinters.set(archiveId, registryId)
}

export function setPrintsListServedByCore(value: boolean): void {
  printsListByCore = value
}

/** As the backend's `PreviewScheduler.request`: queue a default render of `slug`. */
function renderPreviewLater(model: ModelSummary): void {
  if (!model.thumbnail_source) state.pendingPreviews.add(model.slug)
}

/**
 * The pending previews "finish": each model that still has no image of its own and no
 * output to fall back on shows its default-render preview, keyed by a new render id --
 * the precedence `Catalogue.thumbnail_source` applies. Called on every read of a model.
 */
function landPreviews(): void {
  for (const slug of state.pendingPreviews) {
    state.pendingPreviews.delete(slug)
    const model = state.models.find((m) => m.slug === slug)
    if (!model || model.thumbnail_source || state.outputs.some((o) => o.slug === slug)) continue
    state.seq += 1
    Object.assign(model, {
      has_thumbnail: true,
      thumbnail_source: 'preview',
      thumbnail_output_id: null,
      thumbnail_preview_id: state.seq.toString(16).padStart(16, '0'),
    })
  }
}

/** Replaces a template's presets, so a test can start at a state that is slow to build. */
export function setMockPresets(slug: string, presets: ParamPreset[]): void {
  state.presets[slug] = presets
}

type MergeFiles = Pick<MergePreview, 'taken' | 'kept'>

/**
 * #237 — the files besides `model.scad` that merging `slug`'s upstream takes (unchanged
 * here since `base`) or keeps (changed on both sides). The mock tracks no other files,
 * so without this both lists are empty.
 */
export function setMockMergeFiles(slug: string, files: MergeFiles): void {
  state.mergeFiles[slug] = files
}

/**
 * #289 — the plates every finished render of `slug` reports, as a template that asks for
 * more than one plate would (spec §6.4). Unset, a render is one plate: `plates: []`.
 */
export function setMockPlates(slug: string, plates: NonNullable<Job['plates']>): void {
  state.plates[slug] = plates
}

/**
 * The slots each plate of output `outputId` uses, `{plate: [slot, ...]}`, for the
 * filament read (`GET /print/outputs/:id/filaments`). Unset, plate N uses slot N.
 */
export function setMockPlateSlots(outputId: string, slots: Record<number, number[]>): void {
  state.plateSlots[outputId] = slots
}

function slotsOfPlate(outputId: string, plate: number): number[] {
  return state.plateSlots[outputId]?.[plate] ?? [plate]
}

/** Every finished render of `slug` reports these outputs, as a template's pipeline does. */
export function setMockJobOutputs(slug: string, outputs: NonNullable<Job['outputs']>): void {
  state.jobOutputs[slug] = outputs
}

/**
 * #938 — the colours every finished render of `slug` reports, in extruder order, as a
 * template whose geometry leaves a colour parameter unused (or hard-codes one) would.
 * Unset, a render uses every colour parameter, in order.
 */
export function setMockRenderColors(slug: string, colors: string[]): void {
  state.renderColors[slug] = colors
}

/** Makes `GET /fonts/catalogue` fail, which is the air-gapped case the picker falls back for. */
/** #274 — the upload limit in effect (#322: Settings can change it too). */
export function setMockUploadLimit(bytes: number): void {
  state.settings = { ...state.settings, media_upload_max_bytes: bytes }
}

/** #322 — seeds what the print dialog remembers, for the Remembered choices table. */
export function setMockRemembered(remembered: {
  modelChoices?: Record<string, ModelPrintChoices>
  printerBedTypes?: Record<string, string>
  projectTargets?: Record<string, { printer_id: number; nozzle_diameter?: string }>
  modelProjects?: Record<string, { project_id: number; preset_name?: string | null }>
}): void {
  if (remembered.modelProjects) state.modelProjects = structuredClone(remembered.modelProjects)
  if (remembered.modelChoices) state.modelChoices = structuredClone(remembered.modelChoices)
  if (remembered.printerBedTypes) state.printerBedTypes = { ...remembered.printerBedTypes }
  if (remembered.projectTargets) state.projectTargets = structuredClone(remembered.projectTargets)
}

/** #279 — replaces a template's media list, e.g. with a video whose file is gone. */
export function setMockMedia(slug: string, media: MediaView[]): void {
  state.models = state.models.map((m) => (m.slug === slug ? { ...m, media, media_cover: null } : m))
  state.mediaOverlays.delete(slug)
}

/** #217 — entries of a template's model.json `libraries` that are not pins, as hand-edited. */
export function setMockInvalidLibraries(slug: string, entries: InvalidLibraryEntry[]): void {
  state.models = state.models.map((m) =>
    m.slug === slug ? { ...m, invalid_libraries: entries } : m,
  )
}

/** #169 — every model as the mock has it now, for a feature module (`features/`). */
export function mockModels(): readonly ModelSummary[] {
  return state.models
}

/** #1290 — a model's `model.scad` as the mock has it now, for a feature module (`features/`). */
export function mockSource(slug: string): string | undefined {
  return state.sources[slug]
}

/** #3638 — a model made outside the core routes (a mesh model, `features/meshModels.ts`). */
export function addMockModel(model: ModelSummary): void {
  state.models = [model, ...state.models.filter((m) => m.slug !== model.slug)]
  // A model renders like any other, as `POST /models` gives one a schema.
  state.schemas[model.slug] ??= fixtures.keychainSchema
}

/** #169 — puts `model` in place of the one with its slug; answers it as the routes do. */
export function replaceMockModel(model: ModelSummary): ModelSummary {
  state.models = state.models.map((m) => (m.slug === model.slug ? model : m))
  return view(model)
}

/** An output as the mock has it now, for a feature module (`features/`) that answers about one. */
export function mockOutput(id: string): Output | undefined {
  return state.outputs.find((o) => o.id === id)
}

export function setCatalogueOffline(offline: boolean): void {
  state.catalogueOffline = offline
}

/** #1864 — an output of another template, say, for an arrange across templates. */
export function addMockOutput(output: Output): void {
  state.outputs.push(output)
}

/** #1864 — the output a library file is a copy of, or undefined for a file ScadBuddy did not make. */
export function mockLibraryOutput(fileId: number): string | undefined {
  return state.libraryOutputs.get(fileId)
}

/** #3651 — what `features/destinations.ts` decides a default destination from. */
export function mockDestinationState(): {
  projects: readonly ProjectView[]
  outputs: readonly Output[]
  lastProjectId: number | null
  inboxId: number | null
} {
  return {
    projects: state.projects,
    outputs: state.outputs,
    lastProjectId: state.settings.last_project_id ?? null,
    inboxId: state.settings.library_folder_id ?? null,
  }
}

/** #3651 — a print, filing or choice touches its project or folder, for the picker's order. */
function touchDestination(projectId: number | null, folderId: number | null): void {
  const now = new Date().toISOString()
  if (projectId !== null) {
    state.projects = state.projects.map((p) => (p.id === projectId ? { ...p, touched_at: now } : p))
  } else if (folderId !== null) {
    state.folders = state.folders.map((f) => (f.id === folderId ? { ...f, touched_at: now } : f))
  }
}

/** The body of the last `POST /outputs/arrange`, or null when none was sent. */
export function lastArrangeRequest(): ArrangeRequest | null {
  return state.lastArrange
}

function initialSourceAt(): Record<string, string> {
  return {
    [fixtures.versionIds.raised]: fixtures.keychainSource,
    [fixtures.versionIds.synced]: fixtures.keychainSource,
  }
}

/**
 * #179 — one details change: records its revision and replaces the model's record,
 * the way every catalogue change lands as a commit on the real backend.
 */
export function reviseModel(
  slug: string,
  message: string,
  files: ModelVersion['files'],
  change: Partial<ModelSummary>,
): ModelSummary | null {
  const model = state.models.find((m) => m.slug === slug)
  if (!model) return null
  const version = recordVersion(slug, message, files)
  const updated = { ...model, ...change, version: version.commit }
  state.models = state.models.map((m) => (m.slug === slug ? updated : m))
  // As the API serves it: a duplicate's record carries its `upstream_state`.
  return view(updated)
}

/** Adds a revision to the head of a model's history and returns it. */
function recordVersion(
  slug: string,
  message: string,
  files: ModelVersion['files'],
): ModelVersion {
  state.seq += 1
  const sha = state.seq.toString(16).padStart(40, 'e')
  const entry: ModelVersion = {
    commit: sha,
    short: sha.slice(0, 7),
    author: 'ScadBuddy',
    date: new Date().toISOString(),
    message,
    files,
    current: true,
  }
  const existing = (state.versions[slug] ?? []).map((v) => ({ ...v, current: false }))
  state.versions[slug] = [entry, ...existing]
  const source = state.sources[slug]
  if (source !== undefined) state.sourceAt[sha] = source
  return entry
}

/**
 * #157 — `state_of` in `library/upstream.py`: the upstream's current revision is its
 * newest commit, and a duplicate whose `base` is that revision is current.
 */
function upstreamStateOf(model: ModelSummary): UpstreamState | null {
  const upstream = model.upstream
  if (!upstream) return null
  if (!state.models.some((m) => m.slug === upstream.id)) return 'gone'
  const revision = state.versions[upstream.id]?.[0]?.commit
  if (!revision || revision === upstream.base) return 'current'
  return revision === upstream.dismissed ? 'dismissed' : 'update'
}

/** Where an upstream lives in the models repository (`model_path`). */
function upstreamPath(id: string): string {
  return id.startsWith('builtin:') ? `_builtin/${id.slice('builtin:'.length)}` : id
}

/**
 * `_advance_base` in `library/catalogue.py`: a fresh upstream at `revision`, where it
 * lives now, with nothing dismissed. Used by a clean merge and a resolved one alike.
 */
function advanceBase(upstream: Upstream, revision: string): Upstream {
  return { id: upstream.id, path: upstreamPath(upstream.id), base: revision, dismissed: null }
}

/** A record as the API serves it: a duplicate's carries its `upstream_state`. */
function view(model: ModelSummary): ModelSummary {
  const upstreamState = upstreamStateOf(model)
  return upstreamState ? { ...model, upstream_state: upstreamState } : model
}

function eol(text: string): string {
  return text === '' || text.endsWith('\n') ? text : `${text}\n`
}

/**
 * The mock's `git merge-file -p --diff3`: a side that did not change takes the other
 * side, and when both changed the whole file is one conflict. Enough to drive both
 * paths without shipping a real three-way merge.
 */
function planMerge(slug: string, model: ModelSummary): MergePreview {
  const upstream = model.upstream as Upstream
  const ours = state.sources[slug] ?? ''
  const baseSource = (upstream.base && state.sourceAt[upstream.base]) || ''
  const theirs = state.sources[upstream.id] ?? ''
  // `diff_dirs` in `library/history.py`: headed by the upstream's slug, `_builtin/` aside.
  const patch = sourcePatch(upstream.id.replace(/^builtin:/, ''), baseSource, theirs)
  const { taken = [], kept = [] } = state.mergeFiles[slug] ?? {}
  const plan = { ours, base: baseSource, theirs, patch, taken, kept }
  if (ours === baseSource || ours === theirs) return { ...plan, merged: theirs, clean: true }
  if (theirs === baseSource) return { ...plan, merged: ours, clean: true }
  const merged =
    `<<<<<<< ${slug}/model.scad\n${eol(ours)}` +
    `||||||| ${upstream.id} at base\n${eol(baseSource)}` +
    `=======\n${eol(theirs)}>>>>>>> ${upstream.id}/model.scad\n`
  return { ...plan, merged, clean: false }
}

/** `has_conflict_markers` in `library/upstream.py`. */
function hasConflictMarkers(source: string): boolean {
  return /^(<{7}|\|{7}|={7}|>{7})(?: |$)/m.test(source)
}

/**
 * One hunk around whatever changed between two sources: what the version diff route
 * serves for a revision the fixtures carry no recorded patch for.
 */
function sourcePatch(slug: string, before: string, after: string): string {
  if (before === after) return ''
  const a = before.replace(/\n$/, '').split('\n')
  const b = after.replace(/\n$/, '').split('\n')
  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1
  let end = 0
  while (
    end < a.length - start &&
    end < b.length - start &&
    a[a.length - 1 - end] === b[b.length - 1 - end]
  ) {
    end += 1
  }
  const removed = a.slice(start, a.length - end)
  const added = b.slice(start, b.length - end)
  return [
    `diff --git a/${slug}/model.scad b/${slug}/model.scad`,
    `--- a/${slug}/model.scad`,
    `+++ b/${slug}/model.scad`,
    `@@ -${start + 1},${removed.length} +${start + 1},${added.length} @@`,
    ...removed.map((line) => `-${line}`),
    ...added.map((line) => `+${line}`),
    '',
  ].join('\n')
}

/** A duplicate an upstream action applies to, or the problem the backend answers. */
function upstreamAction(slug: string, allowed: UpstreamState[], refusal: string) {
  const model = state.models.find((m) => m.slug === slug)
  if (!model) return problem(404, 'Not Found', `no model named '${slug}'`)
  const upstream = model.upstream
  if (!upstream) {
    return problem(404, 'Not Found', `'${slug}' is not a duplicate, so it has no upstream`)
  }
  const upstreamState = upstreamStateOf(model) as UpstreamState
  if (!allowed.includes(upstreamState)) {
    return problem(409, 'Conflict', `'${slug}' ${refusal}`, { state: upstreamState })
  }
  const revision = state.versions[upstream.id]?.[0]?.commit ?? ''
  return { model, upstream, revision }
}

/** Rewrites a duplicate's `upstream` in `model.json` as one commit. */
function writeUpstream(model: ModelSummary, upstream: Upstream | null, message: string) {
  const version = recordVersion(model.slug, message, [{ status: 'M', path: 'model.json' }])
  const updated = { ...model, upstream, version: version.commit, updated_at: version.date }
  state.models = state.models.map((m) => (m.slug === model.slug ? updated : m))
  return view(updated)
}

/**
 * Job and output ids are 32 hex characters — the routes reject anything else. One
 * counter for every mock, feature modules (`features/`) included, reset by
 * `resetMockState`.
 */
export function nextHexId(): string {
  state.seq += 1
  return state.seq.toString(16).padStart(32, '0')
}

export function nextNumber(): number {
  state.seq += 1
  return 8800 + state.seq
}

/**
 * #316 — the output's library copy in `folderId` (the inbox when null), recording a new
 * one when there is none. The mock has one target, so the folder alone is the key.
 */
function copyIn(output: Output, folderId: number | null): number {
  const folder = folderId ?? state.settings.library_folder_id ?? null
  const existing = (output.library_files ?? []).find((copy) => copy.folder_id === folder)
  if (existing) return existing.id
  const id = nextNumber()
  state.outputs = state.outputs.map((o) =>
    o.id === output.id
      ? {
          ...o,
          library_files: [
            ...(o.library_files ?? []),
            { id, folder_id: folder, target_key: 'Bambu Lab H2C', sliced: [] },
          ],
        }
      : o,
  )
  return id
}

function num(params: Record<string, ParamValue>, key: string, fallback: number): number {
  const value = params[key]
  return typeof value === 'number' ? value : fallback
}

function colorsOf(slug: string, params: Record<string, ParamValue>): string[] {
  const schema = state.schemas[slug]
  if (!schema) return []
  const colors = (schema.parameters ?? [])
    .filter((param) => param.type === 'color')
    .map((param) => String(params[param.name] ?? param.initial))
  return colors.length > 0 ? colors : ['#9AA4B2']
}

/** Cheap stand-in for the real render: geometry that actually tracks the parameters. */
function bboxOf(params: Record<string, ParamValue>): BoundingBox {
  const name = String(params['name'] ?? 'Model')
  const textSize = num(params, 'text_size', 14)
  const padding = num(params, 'padding', 6)
  const thickness = num(params, 'thickness', 5.2)
  const depth = num(params, 'text_depth', 1.6)
  const unitsX = num(params, 'units_x', 0)
  if (unitsX > 0) {
    return fixtures.bbox(
      round(unitsX * 42),
      round(num(params, 'units_y', 1) * 42),
      round(num(params, 'height_units', 3) * 7),
    )
  }
  return fixtures.bbox(
    round(Math.max(name.length, 1) * textSize * 0.62 + padding * 2),
    round(textSize * 1.8 + padding * 2),
    round(thickness + depth),
  )
}

function plateFor(model: string | null): Plate | undefined {
  if (!model) return undefined
  const key = model.toLowerCase()
  return Object.entries(fixtures.plates).find(
    ([code, plate]) =>
      code.toLowerCase() === key || plate.name.toLowerCase() === key || plate.model?.toLowerCase() === key,
  )?.[1]
}

function round(value: number): number {
  return Math.round(value * 10) / 10
}

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

/** `library/assets.py`'s `sniff`: the kind comes from the bytes, never the name. */
function sniffAsset(bytes: ArrayBuffer): Asset['kind'] | undefined {
  const head = new Uint8Array(bytes.slice(0, 4096))
  if (PNG_MAGIC.every((byte, index) => head[index] === byte)) return 'png'
  return new TextDecoder().decode(head).includes('<svg') ? 'svg' : undefined
}

export const ASSET_REFUSAL = 'only SVG, PNG, STL, 3MF and OBJ files can be attached'

/**
 * What `POST /models/{slug}/assets` does with a file, exported so a jsdom test can
 * reach it: jsdom's `File` cannot cross into Node's `fetch` as a multipart body.
 */
export async function storeAsset(file: Blob & { name?: string }): Promise<Asset | undefined> {
  const bytes = await file.arrayBuffer()
  const kind = sniffAsset(bytes)
  if (!kind) return undefined
  const meta: Asset = {
    id: await sha256Hex(bytes),
    name: file.name || `upload.${kind}`,
    kind,
    size: bytes.byteLength,
    width: kind === 'png' ? 96 : null,
    height: kind === 'png' ? 96 : null,
  }
  state.assets.set(meta.id, { meta, bytes })
  return meta
}

async function sha256Hex(bytes: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

/**
 * #322 — what the print dialog remembers, as `GET /settings/remembered` answers it. The
 * route is in `features/settings.ts`; the state is the print routes' own, so it is read here.
 */
export function mockRemembered() {
  const dropEmpty = (options: PrintOptions | undefined) =>
    Object.fromEntries(Object.entries(options ?? {}).filter(([, value]) => value !== null && value !== undefined))
  return {
    model_print_choices: structuredClone(state.modelChoices),
    printer_bed_types: Object.fromEntries(Object.entries(state.printerBedTypes).filter(([id]) => /^\d+$/.test(id))),
    // #4971: every plate, a registry printer's (a non-numeric key) among them.
    printer_plates: Object.entries(state.printerBedTypes).map(([id, bed]) => ({
      printer: /^\d+$/.test(id) ? null : id,
      bambuddy_printer_id: /^\d+$/.test(id) ? Number(id) : null,
      name: null,
      bed_type: bed,
    })),
    // #5167 — every registry printer's name: the per-printer maps are keyed by its id.
    printer_names: Object.fromEntries(printersState().map((row) => [row.id, row.name])),
    print_options: dropEmpty(state.printOptions.global_options),
    printer_print_options: structuredClone(state.printOptions.printers ?? {}),
    model_print_options: structuredClone(state.printOptions.models ?? {}),
    project_print_targets: structuredClone(state.projectTargets),
    model_projects: structuredClone(state.modelProjects),
    // #8704 — the spool picker's choice lives in the settings row; none when it is forgotten.
    spool_picker: structuredClone(state.settings.spool_picker ?? null),
  }
}

/** #1660 — `GET /print/models/{slug}/projects` from the store's `model_projects`. */
function mockModelProjects(slug: string): ModelProjects {
  return {
    projects: Object.entries(state.modelProjects).flatMap(([key, project]): NonNullable<ModelProjects['projects']> => {
      if (key === slug) return [{ preset_id: null, ...project }]
      if (key.startsWith(`${slug}/`)) return [{ preset_id: key.slice(slug.length + 1), ...project }]
      return []
    }),
  }
}

/** #599 — forgets one project's remembered printer and nozzle. */
export function forgetMockProjectTarget(projectId: string): void {
  delete state.projectTargets[projectId]
}

/** #322 — "Forget all": every remembered choice, and none of the settings. */
export function forgetMockRemembered(): void {
  state.modelChoices = {}
  state.printerBedTypes = {}
  state.projectTargets = {}
  state.modelProjects = {}
  state.printOptions.global_options = {}
  state.printOptions.printers = {}
  state.printOptions.models = {}
  state.settings.spool_picker = null
}

/**
 * #313 — what the print dialog remembers for one Bambuddy library file. The routes are in
 * `features/library.ts`; the state is here with the other remembered choices, so "Forget
 * all" (`forgetMockRemembered`) drops it too.
 */
export function mockLibraryChoices(fileId: number): Required<ModelPrintChoices> {
  return { ...NO_MODEL_CHOICES, ...state.modelChoices[`library:${fileId}`] }
}

/** Each printer's remembered plate, by the key the bed-type route keeps it under. */
export function mockPrinterBedTypes(): Record<string, string> {
  return { ...state.printerBedTypes }
}

/**
 * #9520 — remembers a printer's plate as the bed-type route does, for Queue all's start of
 * a batch file (`print_batches.py` `_remember`); a printer the registry lacks keeps none.
 */
export function rememberMockPrinterBedType(asked: string, bedType: string): void {
  const bambuddyId = /^\d+$/.test(asked) ? Number(asked) : null
  const row = printersState().find((printer) =>
    bambuddyId === null ? printer.id === asked : printer.bambuddy_printer_id === bambuddyId,
  )
  if (!row) return
  const linked = row.bambuddy_printer_id ?? null
  state.printerBedTypes[linked === null ? row.id : String(linked)] = bedType
}

/** Remembers one library file's choices; the empty choice forgets them, as the store does. */
export function setMockLibraryChoices(fileId: number, choices: ModelPrintChoices): Required<ModelPrintChoices> {
  if (isNoModelChoices(choices)) delete state.modelChoices[`library:${fileId}`]
  else state.modelChoices[`library:${fileId}`] = { ...NO_MODEL_CHOICES, ...choices }
  return mockLibraryChoices(fileId)
}

/**
 * #322 — the settings the mock holds. Their routes are in `features/settings.ts`; the
 * state stays here because the send, plate and upload routes read it too.
 */
export function mockSettings(): Settings {
  return state.settings
}

export function setMockSettings(settings: Settings): void {
  state.settings = settings
}

/** #742 — a print run the mock accepted, which `GET /print/runs/:id` then answers. */
export function recordMockPrintRun(run: PrintRun): void {
  state.printRuns.set(run.id, run)
}

export function problem(status: number, title: string, detail?: string, extensions: object = {}) {
  return HttpResponse.json(
    { type: 'about:blank', title, status, detail, ...extensions },
    { status, headers: { 'Content-Type': 'application/problem+json' } },
  )
}

/**
 * A body FastAPI refused while parsing it, before any route ran: `_validation_error`
 * in core/problems.py answers every one with the same detail and puts the reason in
 * `errors`, so a caller reads the field's message there, never in `detail`.
 */
export function shapeRefusal(msg: string, loc: string[] = ['body', 'presets']) {
  return problem(422, 'Unprocessable Content', 'the request did not match the expected shape', {
    errors: [{ loc, msg }],
  })
}

/**
 * As `_require_png`, on create and on PUT alike: a model thumbnail is a PNG by its
 * bytes -- not its name or type -- and at most `MAX_THUMBNAIL_BYTES`. The 422 the
 * backend answers, or null when the upload passes.
 */
async function thumbnailRefusal(upload: File) {
  const bytes = new Uint8Array(await upload.arrayBuffer())
  if (bytes.length < PNG_MAGIC.length || PNG_MAGIC.some((byte, i) => bytes[i] !== byte)) {
    return problem(422, 'Unprocessable Content', 'the thumbnail is not a PNG')
  }
  if (bytes.length > MAX_THUMBNAIL_BYTES) {
    return problem(
      422,
      'Unprocessable Content',
      `the thumbnail is too large: ${bytes.length} bytes, ` +
        `and a thumbnail is at most ${MAX_THUMBNAIL_BYTES} bytes (${MAX_THUMBNAIL_SIZE})`,
    )
  }
  return null
}

/**
 * A multipart text field as the backend receives it: FastAPI reads an empty string
 * as the field being absent.
 */
function formText(form: FormData, name: string): string | undefined {
  const value = form.get(name)
  return typeof value === 'string' && value !== '' ? value : undefined
}

/**
 * `_parse_tags`: a JSON array, or a comma-separated list; blank is no tags. A string
 * comes back when the backend would refuse the field, and is its 422 detail.
 */
function parseFormTags(raw: string | undefined): string[] | undefined | string {
  if (raw === undefined) return undefined
  const text = raw.trim()
  // Blank is absent, so the model.json's tags stand; an explicit `[]` still clears.
  if (!text) return undefined
  if (text.startsWith('[')) {
    let decoded: unknown
    try {
      decoded = JSON.parse(text)
    } catch {
      return 'tags is not valid JSON'
    }
    return Array.isArray(decoded) ? decoded.map(String) : 'tags must be a list'
  }
  return text
    .split(',')
    .map((tag) => tag.trim())
    .filter(Boolean)
}

/** The value unless it is blank or only whitespace, which counts as absent. */
function nonBlank(value: string | undefined): string | undefined {
  return value?.trim() ? value : undefined
}

/** `_first_name`: the first candidate that is not blank, stripped; the slug never is. */
function firstName(...candidates: (string | undefined)[]): string {
  for (const candidate of candidates) {
    if (candidate?.trim()) return candidate.trim()
  }
  return ''
}

// ── #274: media, as `library/media.py` and `api/media.py` hold it ────────────

const MiB = 1024 * 1024
/** `MAX_IMAGE_BYTES`: images are committed to the template's history. */
const MAX_MEDIA_IMAGE_BYTES = 10 * MiB
const MEDIA_ACCEPTED = 'a PNG, JPEG or WebP image, or an MP4 or WebM video'
const IMMUTABLE_CACHE_CONTROL = 'private, max-age=31536000, immutable'

interface SniffedMedia {
  kind: MediaView['kind']
  extension: string
  contentType: string
}

/** `sniff_kind`: the type comes from the bytes, never the name. */
function sniffMedia(bytes: Uint8Array): SniffedMedia | undefined {
  const at = (offset: number, magic: number[]) => magic.every((byte, i) => bytes[offset + i] === byte)
  const ascii = (text: string) => [...text].map((c) => c.charCodeAt(0))
  if (at(0, PNG_MAGIC)) return { kind: 'image', extension: 'png', contentType: 'image/png' }
  if (at(0, [0xff, 0xd8, 0xff])) return { kind: 'image', extension: 'jpg', contentType: 'image/jpeg' }
  if (at(0, ascii('RIFF')) && at(8, ascii('WEBP'))) {
    return { kind: 'image', extension: 'webp', contentType: 'image/webp' }
  }
  if (at(4, ascii('ftyp'))) return { kind: 'video', extension: 'mp4', contentType: 'video/mp4' }
  if (at(0, [0x1a, 0x45, 0xdf, 0xa3])) {
    return { kind: 'video', extension: 'webm', contentType: 'video/webm' }
  }
  return undefined
}

function legacyItem(readonly: boolean): MediaView {
  return {
    id: 'thumbnail',
    file: 'thumbnail.png',
    kind: 'image',
    caption: '',
    poster: null,
    missing: false,
    readonly,
    content_type: 'image/png',
    size: 67,
  }
}

/**
 * A model's media: a model with no `media` lists its own thumbnail as the legacy item
 * (a built-in's, as everything it ships, `readonly`).
 */
function mediaOf(model: ModelSummary): MediaView[] {
  const legacy = model.thumbnail_source === 'model' ? [legacyItem(model.origin === 'builtin')] : []
  return model.media ?? legacy
}

/**
 * #722 — a built-in's media as `_media_listing` builds it: what it ships (read-only),
 * then what was added to it, with the chosen cover moved to the front.
 */
interface MediaOverlay {
  shipped: MediaView[]
  added: MediaView[]
  cover: string | null
}

function overlayOf(model: ModelSummary): MediaOverlay {
  const known = state.mediaOverlays.get(model.slug)
  if (known) return known
  const listed = mediaOf(model)
  return {
    shipped: listed.filter((item) => item.readonly),
    added: listed.filter((item) => !item.readonly),
    cover: model.media_cover ?? null,
  }
}

function listOverlay(overlay: MediaOverlay): Pick<ModelSummary, 'media' | 'media_cover'> {
  const listed = [...overlay.shipped, ...overlay.added]
  const chosen = listed.find((item) => item.id === overlay.cover)
  if (!chosen || chosen === listed[0]) return { media: listed, media_cover: null }
  return { media: [chosen, ...listed.filter((item) => item !== chosen)], media_cover: chosen.id }
}

/** A built-in's media write: kept outside its history, so no revision (`_overlay_change`). */
function writeOverlay(model: ModelSummary, overlay: MediaOverlay): ModelSummary {
  state.mediaOverlays.set(model.slug, overlay)
  const listed = listOverlay(overlay)
  const media = listed.media ?? []
  const covered = media.some((item) => !item.missing && (item.kind === 'image' || item.poster))
  const updated: ModelSummary = {
    ...model,
    ...listed,
    // Without a cover of its own, whatever stood in (its preview) still does.
    ...(covered || model.thumbnail_source === 'model' ? coverOf(model.slug, media) : {}),
  }
  state.models = state.models.map((m) => (m.slug === model.slug ? updated : m))
  return updated
}

function shippedItem(slug: string, id: string) {
  return problem(
    403,
    'Error',
    `'${id}' is shipped with the built-in template '${slug}' and is read-only; only the media added to it can change`,
  )
}

/** The first write gives the legacy item an id of its own, as `_edit_media` does. */
function converted(media: MediaView[]): MediaView[] {
  return media.map((item) => {
    if (item.id !== 'thumbnail') return item
    const id = nextMediaId()
    return { ...item, id, file: `${id}.png` }
  })
}

function nextMediaId(): string {
  return nextHexId().slice(-12)
}

/** Where the catalogue thumbnail comes from once the media is `media` (`_cover`). */
function coverOf(slug: string, media: MediaView[]): Partial<ModelSummary> {
  const cover = media.some((item) => !item.missing && (item.kind === 'image' || item.poster))
  if (cover) {
    return {
      has_thumbnail: true,
      thumbnail_source: 'model',
      thumbnail_output_id: null,
      thumbnail_preview_id: null,
    }
  }
  const first = state.outputs
    .filter((o) => o.slug === slug)
    .sort((a, b) => a.created_at.localeCompare(b.created_at))[0]
  return {
    has_thumbnail: first !== undefined,
    thumbnail_source: first ? 'output' : null,
    thumbnail_output_id: first?.id ?? null,
  }
}

type ChangedFiles = NonNullable<ModelVersion['files']>

function writeMedia(
  slug: string,
  message: string,
  files: ChangedFiles,
  media: MediaView[],
): ModelSummary | null {
  return reviseModel(slug, message, [{ status: 'M', path: 'model.json' }, ...files], {
    media,
    ...coverOf(slug, media),
  })
}

/** The model media is read from or written to, or the 404. A built-in takes media too (#722). */
function mediaTarget(slug: string): ModelSummary | Response {
  const model = state.models.find((m) => m.slug === slug)
  return model ?? problem(404, 'Not Found', `no model named '${slug}'`)
}

function noMediaItem(slug: string, id: string) {
  return problem(404, 'Not Found', `'${slug}' has no media item '${id}'`)
}

function mediaBytes(slug: string, file: string, kind: MediaView['kind']): ArrayBuffer {
  const stored = state.mediaFiles.get(`${slug}/${file}`)
  if (stored) return stored
  const base64 = kind === 'video' ? fixtures.MEDIA_MP4_BASE64 : fixtures.MEDIA_PNG_BASE64
  return Uint8Array.from(atob(base64), (c) => c.charCodeAt(0)).buffer
}

/** The `PrintSummary` half of a fixture print: what the list serves. */
function printSummary(print: PrintDetail): PrintPage['items'][number] {
  const { provenance: _p, files: _f, media: _m, outcome: _o, printer_media: _pm, links: _l, ...summary } = print
  return summary
}

/** `api/print_history.py` `_matches`; the print groups mock filters with it too. */
export function printMatches(print: PrintDetail, query: URLSearchParams): boolean {
  const status = query.get('status')
  if (status !== null && print.status !== status) return false
  const printer = query.get('printer_id')
  if (printer !== null && print.printer_id !== Number(printer)) return false
  // Core's registry filter: the printer the print's run names, else the registry row
  // that links the print's Bambuddy printer (`COALESCE(c.printer, pb.id)`).
  const registry = query.get('printer')
  if (registry !== null) {
    const own = printRunPrinters.get(print.archive_id)
    if (own !== undefined) {
      if (own !== registry) return false
    } else {
      const row = printersState().find((entry) => entry.id === registry)
      if (row?.bambuddy_printer_id == null || print.printer_id !== row.bambuddy_printer_id) return false
    }
  }
  const archive = fixtures.printArchives[print.archive_id]
  // The backend's `_day`: when it started, else (for a deleted archive) first seen.
  const day = (print.started_at ?? archive?.first_seen)?.slice(0, 10) ?? null
  const from = query.get('from')
  const to = query.get('to')
  if ((from !== null || to !== null) && day === null) return false
  if (from !== null && day !== null && day < from) return false
  if (to !== null && day !== null && day > to) return false
  const slug = query.get('slug')
  if (slug !== null && print.slug !== slug) return false
  const file = query.get('library_file_id')
  if (file !== null && print.library_file_id !== Number(file)) return false
  const q = query.get('q')?.toLowerCase()
  if (q) {
    const haystack = [
      print.output_name ?? '',
      print.slug ?? '',
      print.library_file_name ?? '',
      archive?.print_name ?? '',
      JSON.stringify(print.provenance?.params ?? {}),
    ]
    if (!haystack.some((text) => text.toLowerCase().includes(q))) return false
  }
  return true
}

/** A multipart file part as `_staged` reads it: absent, or sent empty, is none. */
async function stagedPart(form: FormData, name: string) {
  const part = form.get(name)
  if (part === null || typeof part === 'string' || part.size === 0) return undefined
  const bytes = await part.arrayBuffer()
  return { bytes, size: bytes.byteLength, sniffed: sniffMedia(new Uint8Array(bytes.slice(0, 64))) }
}

/**
 * `require_mine` in `api/models.py`: a built-in is refused before the model is even
 * looked up, with the backend's problem (403 is not in its title table, so "Error").
 */
export function refuseBuiltin(slug: string) {
  return slug.startsWith('builtin:')
    ? problem(403, 'Error', `'${slug}' is a built-in template and is read-only`)
    : undefined
}

/** `library/presets.py`'s limits: the longest name, and the most presets a template keeps. */
export const MAX_PRESET_NAME = 80
export const MAX_PRESETS = 200
/** `library/slugs.py`'s `SLUG_PATTERN` and `MAX_SLUG_LENGTH`: what a template preset's `id` may be. */
export const PRESET_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/
export const MAX_PRESET_ID = 100
/** `library/presets.py`'s bounds on a preset's description and tags. */
export const MAX_PRESET_DESCRIPTION = 2000
export const MAX_PRESET_TAGS = 20
export const MAX_PRESET_TAG = 40

/**
 * `template_preset_keys` in `library/presets.py`: a preset's explicit id, else its name
 * as a slug with `-2`, `-3` on a clash, else `preset-<n>` when the name has no slug
 * characters. An explicit id is never reused by a derived key.
 */
function templatePresetKeys(presets: { id?: string | null; name: string }[]): string[] {
  const taken = new Set(presets.flatMap((preset) => (preset.id ? [preset.id] : [])))
  return presets.map((preset, index) => {
    if (preset.id) return preset.id
    const base = slugify(preset.name) || `preset-${index + 1}`
    let key = base
    for (let suffix = 2; taken.has(key); suffix++) key = `${base}-${suffix}`
    taken.add(key)
    return key
  })
}

/**
 * Why a preset's values are refused, as `require_valid_preset_params` words it, or
 * undefined: an unknown parameter, then each value's type as `build_defines` checks
 * it, then a dropdown value that is not one of its options.
 */
function valueRefusal(slug: string, params: Record<string, ParamValue>) {
  const byName = new Map((state.schemas[slug]?.parameters ?? []).map((p) => [p.name, p]))
  const unknown = Object.keys(params).filter((key) => !byName.has(key))
  if (unknown.length > 0) {
    return problem(422, 'Unprocessable Content', `unknown parameters: ${unknown.join(', ')}`, {
      parameters: unknown,
    })
  }
  // Then each value's type, as `build_defines` checks it, and a dropdown's options, as
  // the preset routes check them.
  for (const [key, value] of Object.entries(params)) {
    const param = byName.get(key)!
    const options = (param.options ?? []).map((option) => option.value)
    const expected =
      param.type === 'boolean'
        ? 'boolean'
        : ['string', 'color', 'font'].includes(param.type) ||
            (param.type === 'select' && options.some((option) => typeof option === 'string'))
          ? 'string'
          : 'number'
    if (typeof value !== expected) {
      return problem(
        422,
        'Unprocessable Content',
        `parameter '${key}' expects a ${expected}, got ${JSON.stringify(value)}`,
      )
    }
    if (options.length > 0 && !options.includes(value)) {
      return problem(
        422,
        'Unprocessable Content',
        `${JSON.stringify(value)} is not one of the options of '${key}'`,
        { parameters: [key] },
      )
    }
  }
  return undefined
}

/**
 * A preset's tags as the server keeps them (#327, `_clean_tags`): trimmed, inner
 * whitespace collapsed, blanks dropped, each kept once ignoring case, in order.
 */
export function cleanTags(tags: readonly string[]): string[] {
  const seen = new Set<string>()
  const cleaned: string[] = []
  for (const raw of tags) {
    const tag = normalisePresetText(raw)
    // Upper then lower is the nearest JS gets to `str.casefold()` (ß with SS).
    const key = tag.toUpperCase().toLowerCase()
    if (tag && !seen.has(key)) {
      seen.add(key)
      cleaned.push(tag)
    }
  }
  return cleaned
}

/**
 * A preset's description and tags past their bounds, refused as FastAPI refuses a
 * body it cannot parse (`shapeRefusal`), or undefined. The description is trimmed and
 * the tags cleaned first, as pydantic does before it checks the bounds.
 */
function detailsRefusal(description: string | null | undefined, tags: string[] | null | undefined) {
  // Lengths in code points, as Python counts them.
  if ([...(description ?? '').trim()].length > MAX_PRESET_DESCRIPTION) {
    return shapeRefusal(`a preset description is at most ${MAX_PRESET_DESCRIPTION} characters`)
  }
  const cleaned = cleanTags(tags ?? [])
  if (cleaned.length > MAX_PRESET_TAGS || cleaned.some((tag) => [...tag].length > MAX_PRESET_TAG)) {
    return shapeRefusal(
      `a preset has at most ${MAX_PRESET_TAGS} tags of at most ${MAX_PRESET_TAG} characters`,
    )
  }
  if (cleaned.some((tag) => tag.includes(','))) {
    return shapeRefusal('a preset tag cannot contain a comma')
  }
  return undefined
}

/** Why a preset save is refused, as the server words it, or undefined. */
function presetRefusal(
  slug: string,
  name: string,
  params: Record<string, ParamValue>,
  own: string | null,
) {
  if (!name) return problem(422, 'Unprocessable Content', 'a preset needs a name')
  if (name.length > MAX_PRESET_NAME) {
    return problem(
      422,
      'Unprocessable Content',
      `a preset name is at most ${MAX_PRESET_NAME} characters`,
    )
  }
  const refused = valueRefusal(slug, params)
  if (refused) return refused
  // After the values, as the server checks them: they are validated in the route,
  // and only then does the store count the presets and compare the names.
  const saved = (state.presets[slug] ?? []).filter((p) => p.origin === 'mine')
  if (own === null && saved.length >= MAX_PRESETS) {
    return problem(409, 'Conflict', `a template keeps at most ${MAX_PRESETS} presets`)
  }
  const clash = (state.presets[slug] ?? []).find(
    (p) => p.id !== own && p.name.toLowerCase() === name.toLowerCase(),
  )
  if (clash) {
    // #357: names the preset that has the name, as it is spelled.
    return problem(409, 'Conflict', `A preset named "${clash.name}" already exists.`, {
      name,
      existing: clash.name,
    })
  }
  return undefined
}

/** #1022 — `api/presets.py` `linked`: the preset's page, absolute under the public URL. */
function linkedPreset(slug: string, preset: ParamPreset): ParamPreset {
  const path = presetPath(slug, preset.id)
  const publicUrl = state.settings.public_url
  return { ...preset, path, url: publicUrl ? `${publicUrl.replace(/\/$/, '')}${path}` : null }
}

/** `api/presets.py`'s words for a preset that is gone, and for one the template ships (#357). */
const PRESET_GONE = 'That preset no longer exists; it may have been deleted elsewhere.'
const PRESET_READ_ONLY =
  'This preset ships with the template and is read-only; duplicate it to change it.'

/** A write to a `template-*` id: read-only when the template has it, else gone (#357). */
function templatePresetRefusal(slug: string, id: string) {
  return (state.presets[slug] ?? []).some((p) => p.id === id)
    ? problem(403, 'Forbidden', PRESET_READ_ONLY, { preset_id: id })
    : problem(404, 'Not Found', PRESET_GONE, { preset_id: id })
}

function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '')
}

function checkOf(source: string): SourceCheck {
  const failure = fixtures.mockParseError(source)
  if (!failure) {
    return {
      ok: true,
      checked: true,
      timed_out: false,
      diagnostics: [],
      log_tail: [],
      // The real check derives the schema in the same run, so it can say how many
      // parameters the source yields; the mock answers with the keychain's.
      parameters: fixtures.keychainSchema.parameters?.length ?? 0,
    }
  }
  const diagnostic: Diagnostic = {
    severity: 'error',
    message: 'Parser error: syntax error',
    line: failure.line,
    file: 'model.scad',
  }
  return {
    ok: false,
    checked: true,
    timed_out: false,
    diagnostics: [diagnostic],
    log_tail: [`ERROR: Parser error: syntax error in file model.scad, line ${failure.line}`],
  }
}

/**
 * #8638 — as the backend's check: OpenSCAD's warning for each `include`/`use` of a
 * catalogue library the model does not pin, with the catalogue's pin as its fix.
 */
function missingLibraries(source: string, pins: { name: string }[]): Diagnostic[] {
  return source.split('\n').flatMap((text, index): Diagnostic[] => {
    const target = /\b(?:include|use)\s*<([^>]+)>/.exec(text)?.[1]?.trim()
    const head = target?.split('/')[0]
    const library = state.libraries.find((entry) => entry.name === head)
    if (!target || !library || pins.some((pin) => pin.name === head)) return []
    return [
      {
        severity: 'warning',
        message: `Can't find include file '${target}'.`,
        line: index + 1,
        file: 'model.scad',
        fix: { kind: 'pin_library', name: library.name, url: library.url, ref: library.ref, source: 'catalogue' },
      },
    ]
  })
}

function refusal(check: SourceCheck) {
  return problem(422, 'Unprocessable Content', 'OpenSCAD could not parse the source', {
    diagnostics: check.diagnostics,
    log_tail: check.log_tail,
  })
}

/**
 * `params` sent beside `inputs` must be the same values, as the backend's
 * `normalize_inputs` holds them; an empty `params` is not a claim about them.
 */
function paramsClash(
  params: Record<string, ParamValue> | null | undefined,
  inputs: Record<string, unknown> | null | undefined,
): boolean {
  if (!params || !inputs || Object.keys(params).length === 0) return false
  const other = (inputs['params'] ?? {}) as Record<string, ParamValue>
  const names = Object.keys(params)
  return names.length !== Object.keys(other).length || names.some((name) => other[name] !== params[name])
}

/** `api/template_ui.py` `UI_MEDIA_TYPES`: the only files under ui/ that are served. */
const UI_MEDIA_TYPES: Record<string, string> = {
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
}

/** Inputs as the backend records them: a given `v` is kept, a missing one is 0. */
function withVersion(inputs: Record<string, unknown>): Record<string, unknown> {
  return { ...inputs, v: inputs['v'] ?? 0 }
}

/** The most `GET /models` answers in one read (`api/models.py` `MAX_PAGE_LIMIT`). */
const MAX_PAGE_LIMIT = 500

/** `GET /models`'s search and filters, as the catalogue's own query (#2290). */
function catalogueFilters(params: URLSearchParams): CatalogueQuery {
  const origin = params.get('origin')
  return {
    ...DEFAULT_QUERY,
    q: params.get('q') ?? '',
    tags: params.getAll('tag'),
    origin: origin === 'builtin' || origin === 'mine' ? origin : 'all',
    sort: params.get('sort') === 'name' ? 'name' : 'updated',
  }
}

/** The 422 `GET /models` and `GET /model-facets` answer for `tag`s `TagFilter` refuses, as sent: too many, empty or too long. */
function tooManyTags(params: URLSearchParams) {
  const tags = params.getAll('tag')
  return tags.length > MAX_TAG_FILTERS || tags.some((tag) => tag === '' || [...tag].length > MAX_TAG_FILTER_CHARS)
    ? HttpResponse.json(
        { detail: `at most ${MAX_TAG_FILTERS} tags, each 1 to ${MAX_TAG_FILTER_CHARS} characters` },
        { status: 422 },
      )
    : undefined
}

export const handlers = [
  realtimeHandler,
  // The agent service's plugin routes (#297), under /api/v1/ai.
  ...aiPluginHandlers,
  // Each feature's own mocks (`features/`), then the agent service's MCP OIDC routes;
  // the rest of this list is the backend.
  ...features.flatMap((feature) => feature.handlers),
  ...mcpOidcHandlers,

  // #2290 — the backend's search, filters, sort and `limit`/`after` window; with none
  // of them, the whole catalogue in its own order, as before.
  http.get(`${base}/models`, ({ request }) => {
    landPreviews()
    const params = new URL(request.url).searchParams
    const refused = tooManyTags(params)
    if (refused) return refused
    const filtered = ['q', 'tag', 'origin', 'sort'].some((name) => params.has(name))
    const listed = state.models.map(view)
    const selected = filtered ? filterModels(listed, catalogueFilters(params)) : listed
    const after = params.get('after')
    const start = after === null ? 0 : selected.findIndex((model) => model.slug === after) + 1
    if (after !== null && start === 0) {
      return HttpResponse.json(
        { detail: `no model '${after}' is listed any more to page after; list again without \`after\`` },
        { status: 409 },
      )
    }
    const limit = params.get('limit')
    if (limit !== null && !(Number(limit) >= 1 && Number(limit) <= MAX_PAGE_LIMIT)) {
      return HttpResponse.json({ detail: `limit must be from 1 to ${MAX_PAGE_LIMIT}` }, { status: 422 })
    }
    const window = selected.slice(start, limit === null ? undefined : start + Number(limit))
    return HttpResponse.json(window, { headers: { 'X-Total-Count': String(selected.length) } })
  }),

  http.get(`${base}/model-facets`, ({ request }) => {
    const params = new URL(request.url).searchParams
    const refused = tooManyTags(params)
    if (refused) return refused
    const query = catalogueFilters(params)
    const listed = state.models.map(view)
    const selected = filterModels(listed, query)
    return HttpResponse.json({
      total: listed.length,
      matched: selected.length,
      tags: tagCounts(selected, query.tags),
    })
  }),

  http.post(`${base}/models`, async ({ request }) => {
    if ((request.headers.get('content-type') ?? '').includes('application/json')) {
      const body = (await request.json()) as {
        name: string
        source: string
        description?: string
        tags?: string[]
        force?: boolean
        libraries?: string[]
      }
      const pastedSlug = slugify(body.name)
      if (!pastedSlug) return problem(422, 'Unprocessable Content', 'that name yields no slug')
      if (state.models.some((m) => m.slug === pastedSlug)) {
        return problem(409, 'Conflict', `a model named '${pastedSlug}' already exists`)
      }
      // #169 — curated names only, each pinned at the catalogue's ref.
      const named = [...new Set(body.libraries ?? [])]
      const unknown = named.filter((name) => !state.libraries.some((entry) => entry.name === name))
      if (unknown.length > 0) {
        return problem(
          422,
          'Unprocessable Content',
          `not in the library catalogue: ${unknown.join(', ')}`,
        )
      }
      const check = checkOf(body.source)
      if (!check.ok && !body.force) return refusal(check)
      const libraries = state.libraries
        .filter((entry) => named.includes(entry.name))
        .map((entry) => {
          state.seq += 1
          const commit = state.seq.toString(16).padStart(40, 'c')
          return { name: entry.name, url: entry.url, ref: entry.ref, commit }
        })
      const pasted: ModelSummary = {
        slug: pastedSlug,
        name: body.name,
        description: body.description ?? '',
        tags: body.tags ?? [],
        libraries,
        updated_at: new Date().toISOString(),
        has_thumbnail: false,
        has_readme: false,
        origin: 'mine',
      }
      state.models = [pasted, ...state.models]
      renderPreviewLater(pasted)
      // A forced save stores source OpenSCAD cannot parse, so no schema is derived —
      // the customizer then opens onto the 422 the real backend answers.
      if (check.ok) state.schemas[pastedSlug] = fixtures.keychainSchema
      state.sources[pastedSlug] = body.source
      await delay(120)
      return HttpResponse.json(pasted, { status: 201 })
    }

    const form = await request.formData()
    const file = form.get('file')
    const part = (name: string) => {
      const value = form.get(name)
      return value !== null && typeof value !== 'string' ? (value as File) : null
    }
    const meta = part('meta')
    const thumbnailPart = part('thumbnail')
    const readmePart = part('readme')
    // As `_read_meta_file`: a model.json that is not JSON, or not an object, is a 422.
    let metaFields: { name?: string; description?: string; tags?: string[] } | null = null
    if (meta) {
      // As `_read_meta_part`: the cap is checked before the part is decoded.
      if (meta.size > MAX_META_BYTES) {
        return problem(
          422,
          'Unprocessable Content',
          `the model.json is too large: ${meta.size} bytes, ` +
            `and a model.json is at most ${MAX_META_BYTES} bytes (${MAX_META_SIZE})`,
        )
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(await meta.text())
      } catch {
        return problem(422, 'Unprocessable Content', 'the model.json is not valid JSON')
      }
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return problem(422, 'Unprocessable Content', 'the model.json is not an object')
      }
      metaFields = parsed as { name?: string; description?: string; tags?: string[] }
    }
    const tagsField = parseFormTags(formText(form, 'tags'))
    if (typeof tagsField === 'string') return problem(422, 'Unprocessable Content', tagsField)
    // Not `instanceof File`: the entry's class differs between the browser worker
    // and the Node interceptor, so it is duck-typed instead.
    const filename = typeof file === 'string' || file === null ? '' : ((file as File).name ?? '')
    if (!filename) {
      return problem(422, 'Missing file', 'Upload a .scad file.')
    }
    if (!filename.endsWith('.scad')) {
      return problem(415, 'Unsupported file type', 'ScadBuddy accepts .scad source files.')
    }
    // As `create_model`: the uploaded source is held to MAX_SOURCE_CHARS, in code points.
    const characters = [...(await (file as File).text())].length
    if (characters > MAX_SOURCE_CHARS) {
      return problem(
        422,
        'Unprocessable Content',
        `the source is too large: ${characters} characters, ` +
          `and this route reads at most ${MAX_SOURCE_CHARS}`,
      )
    }
    const slug = filename
      .replace(/\.scad$/, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/(^-|-$)/g, '')
    if (thumbnailPart) {
      const refused = await thumbnailRefusal(thumbnailPart)
      if (refused) return refused
    }
    // As `create_model` resolves them: the form field, then the model.json, then
    // the default -- and a name is the first that is not blank, stripped.
    const model: ModelSummary = {
      slug,
      name: firstName(formText(form, 'name'), metaFields?.name, slug),
      // Blank is absent, as for the name; a non-blank description is kept as given.
      description: nonBlank(formText(form, 'description')) ?? metaFields?.description ?? '',
      tags: tagsField ?? metaFields?.tags ?? [],
      updated_at: new Date().toISOString(),
      has_thumbnail: thumbnailPart !== null,
      thumbnail_source: thumbnailPart ? 'model' : null,
      has_readme: readmePart !== null,
      origin: 'mine',
    }
    if (readmePart) state.readmes[slug] = await readmePart.text()
    state.models = [model, ...state.models.filter((m) => m.slug !== slug)]
    renderPreviewLater(model)
    state.schemas[slug] = fixtures.keychainSchema
    await delay(150)
    return HttpResponse.json(model, { status: 201 })
  }),

  // Mirrors the backend's resolvers (#153): https only, MakerWorld refused, anything
  // else taken as the file itself and named after it.
  http.post(`${base}/models/import`, async ({ request }) => {
    const body = (await request.json()) as { url: string; name?: string | null }
    await delay(120)
    let url: URL
    try {
      url = new URL(body.url.trim())
    } catch {
      return problem(422, 'Unprocessable Content', `'${body.url}' is not a URL`)
    }
    if (url.protocol !== 'https:') {
      return problem(422, 'Unprocessable Content', 'only https URLs can be imported')
    }
    const host = url.hostname.replace(/\.$/, '')
    if (host === 'makerworld.com' || host.endsWith('.makerworld.com')) {
      return problem(
        422,
        'Unprocessable Content',
        "MakerWorld only serves a model's files to a signed-in account, so ScadBuddy cannot " +
          'fetch them. Download the .scad from the model page and use Upload, or paste a ' +
          'link to the raw file instead.',
      )
    }
    const file = decodeURIComponent(url.pathname.split('/').pop() ?? '').replace(/\.scad$/i, '')
    const name = body.name || file || url.hostname
    const slug = slugify(name)
    if (state.models.some((m) => m.slug === slug)) {
      return problem(409, 'Conflict', `a model named '${slug}' already exists`)
    }
    const imported: ModelSummary = {
      slug,
      name,
      description: '',
      tags: [],
      origin_url: body.url,
      updated_at: new Date().toISOString(),
      has_thumbnail: false,
      has_readme: false,
      origin: 'mine',
    }
    state.models = [imported, ...state.models]
    renderPreviewLater(imported)
    state.schemas[slug] = fixtures.keychainSchema
    state.sources[slug] = 'width = 10;\ncube(width);\n'
    return HttpResponse.json(imported, { status: 201 })
  }),

  // #156 — any template, built-in or mine, copied to a new one of mine that records
  // it as `upstream`, with `base` its current revision (`catalogue.duplicate`).
  http.post(`${base}/models/:slug/duplicate`, async ({ params, request }) => {
    // A re-send after an answer that never arrived (`command`) is answered as the first was.
    const key = request.headers.get('Idempotency-Key')
    const replay = key ? state.duplicates.get(key) : undefined
    if (replay) return HttpResponse.json(view(replay), { status: 201 })
    const id = String(params['slug'])
    const upstream = state.models.find((m) => m.slug === id)
    if (!upstream) return problem(404, 'Not Found', `no model named '${id}'`)
    const body = (await request.json()) as { name: string }
    const slug = slugify(body.name)
    if (!slug) {
      return problem(422, 'Unprocessable Content', `'${body.name}' does not yield a usable slug`)
    }
    if (state.models.some((m) => m.slug === slug)) {
      return problem(409, 'Conflict', `a model named '${slug}' already exists`)
    }
    const base = state.versions[id]?.[0]?.commit ?? null
    const source = state.sources[id]
    if (source !== undefined) state.sources[slug] = source
    const version = recordVersion(slug, `Duplicate ${id} as ${slug}`, [
      { status: 'A', path: 'model.scad' },
    ])
    const copy: ModelSummary = {
      ...upstream,
      slug,
      name: body.name,
      origin: 'mine',
      origin_url: null,
      // #722: a built-in's list as it is shown, what was added to it included, all
      // of it the copy's own.
      media: upstream.media?.map((item) => ({ ...item, readonly: false })),
      media_cover: null,
      // #179: the copy is the upstream's directory, so its thumbnail.png and
      // README.md come too; its outputs, and so any plate fallback, do not -- nor
      // its default-render preview, a derived file the copy gets rendered afresh.
      has_thumbnail: upstream.thumbnail_source === 'model',
      thumbnail_source: upstream.thumbnail_source === 'model' ? 'model' : null,
      thumbnail_output_id: null,
      thumbnail_preview_id: null,
      updated_at: version.date,
      version: version.commit,
      upstream: {
        id,
        path: upstreamPath(id),
        base,
      },
    }
    state.models = [copy, ...state.models]
    if (key) state.duplicates.set(key, copy)
    // #274: `duplicate` copies `media/`, videos (which are not in git) included.
    for (const [key, bytes] of [...state.mediaFiles]) {
      if (key.startsWith(`${id}/`)) state.mediaFiles.set(`${slug}/${key.slice(id.length + 1)}`, bytes)
    }
    renderPreviewLater(copy)
    const schema = state.schemas[id]
    if (schema) state.schemas[slug] = { ...schema, title: body.name }
    // #179: the copy is the upstream's directory, so its README comes too.
    const readme = state.readmes[id]
    if (readme !== undefined) state.readmes[slug] = readme
    // Its shipped presets are in the copied directory; the saved ones are copied.
    const copied = state.presets[id]
    if (copied) {
      state.presets[slug] = copied.map((preset) =>
        preset.origin === 'mine' ? { ...preset, id: nextHexId() } : { ...preset },
      )
    }
    await delay(120)
    return HttpResponse.json(view(copy), { status: 201 })
  }),

  // #157 — a duplicate's upstream, and taking, dismissing or detaching it.
  http.get(`${base}/models/:slug/upstream`, ({ params }) => {
    const slug = String(params['slug'])
    const model = state.models.find((m) => m.slug === slug)
    if (!model) return problem(404, 'Not Found', `no model named '${slug}'`)
    if (!model.upstream) {
      return problem(404, 'Not Found', `'${slug}' is not a duplicate, so it has no upstream`)
    }
    const upstreamState = upstreamStateOf(model) as UpstreamState
    const status: UpstreamStatus = {
      state: upstreamState,
      upstream: model.upstream,
      revision:
        upstreamState === 'gone' ? null : (state.versions[model.upstream.id]?.[0]?.commit ?? null),
      preview:
        upstreamState === 'update' || upstreamState === 'dismissed' ? planMerge(slug, model) : null,
    }
    return HttpResponse.json(status)
  }),

  http.post(`${base}/models/:slug/upstream/merge`, async ({ params }) => {
    const slug = String(params['slug'])
    const refused = refuseBuiltin(slug)
    if (refused) return refused
    const found = upstreamAction(slug, ['update', 'dismissed'], 'has no upstream update to merge')
    if (found instanceof Response) return found
    const { model, upstream, revision } = found
    const plan = planMerge(slug, model)
    if (!plan.clean) {
      return problem(
        409,
        'Conflict',
        `the merge into '${slug}' has 1 conflict(s); resolve them and save with ` +
          `PUT /models/${slug}/source?merge_base=${revision}`,
        { merged: plan.merged, merge_base: revision, conflicts: 1, taken: plan.taken, kept: plan.kept },
      )
    }
    state.sources[slug] = plan.merged
    const version = recordVersion(slug, `Merge ${upstream.id} into ${slug}`, [
      { status: 'M', path: 'model.scad' },
    ])
    const updated: ModelSummary = {
      ...model,
      version: version.commit,
      updated_at: version.date,
      upstream: advanceBase(upstream, revision),
    }
    state.models = state.models.map((m) => (m.slug === slug ? updated : m))
    await delay(120)
    return HttpResponse.json({ model: view(updated), taken: plan.taken, kept: plan.kept })
  }),

  http.post(`${base}/models/:slug/upstream/dismiss`, ({ params }) => {
    const slug = String(params['slug'])
    const refused = refuseBuiltin(slug)
    if (refused) return refused
    const found = upstreamAction(slug, ['update', 'dismissed'], 'has no upstream update to dismiss')
    if (found instanceof Response) return found
    const { model, upstream, revision } = found
    return HttpResponse.json(
      writeUpstream(
        model,
        { ...upstream, dismissed: revision },
        `Dismiss ${upstream.id} update in ${slug}`,
      ),
    )
  }),

  http.post(`${base}/models/:slug/upstream/detach`, ({ params }) => {
    const slug = String(params['slug'])
    const refused = refuseBuiltin(slug)
    if (refused) return refused
    const found = upstreamAction(slug, ['gone'], 'stays linked: its upstream still exists')
    if (found instanceof Response) return found
    const { model, upstream } = found
    return HttpResponse.json(writeUpstream(model, null, `Detach ${slug} from ${upstream.id}`))
  }),

  http.post(`${base}/models/check`, async ({ request }) => {
    const body = (await request.json()) as { source: string; slug?: string | null }
    await delay(80)
    const check = checkOf(body.source)
    const model = body.slug ? state.models.find((m) => m.slug === body.slug) : undefined
    // #8638 — a model's check gives each library file it does not pin the pin that fixes it.
    const missing = model ? missingLibraries(body.source, model.libraries ?? []) : []
    return HttpResponse.json({ ...check, diagnostics: [...missing, ...(check.diagnostics ?? [])] })
  }),

  http.get(`${base}/models/:slug/source`, ({ params }) => {
    const source = state.sources[String(params['slug'])]
    return source === undefined
      ? problem(404, 'Model not found')
      : HttpResponse.text(source, { headers: { 'Content-Type': 'text/plain; charset=utf-8' } })
  }),

  http.put(`${base}/models/:slug/source`, async ({ params, request }) => {
    const slug = String(params['slug'])
    const refused = refuseBuiltin(slug)
    if (refused) return refused
    const model = state.models.find((m) => m.slug === slug)
    if (!model) return problem(404, 'Model not found')
    const body = (await request.json()) as {
      source: string
      force?: boolean
      message?: string | null
      base?: string | null
    }
    // #1054 — `_require_base`: an edit made against a revision the model has moved past.
    if (body.base && model.version && !model.version.startsWith(body.base)) {
      return problem(
        409,
        'Conflict',
        `'${slug}' has moved on: it is at ${model.version.slice(0, 7)}, and this edit was ` +
          `made against ${body.base.slice(0, 7)}. Read the source again and rebuild the edit`,
        { base: body.base, current: model.version },
      )
    }
    // #157 — `merge_base` saves the resolution of a conflicted upstream merge.
    const mergeBase = new URL(request.url).searchParams.get('merge_base')
    if (mergeBase !== null && hasConflictMarkers(body.source)) {
      return problem(
        422,
        'Unprocessable Content',
        'the source still has conflict markers; resolve every conflict first',
      )
    }
    const check = checkOf(body.source)
    if (!check.ok && !body.force) return refusal(check)
    const upstream = model.upstream
    if (mergeBase !== null) {
      if (!upstream) {
        return problem(
          409,
          'Conflict',
          `'${slug}' is not a duplicate, so it has no merge to resolve`,
        )
      }
      if (!(state.versions[upstream.id] ?? []).some((v) => v.commit === mergeBase)) {
        return problem(
          422,
          'Unprocessable Content',
          `${mergeBase} is not a revision of ${upstream.id}`,
        )
      }
    }
    state.sources[slug] = body.source
    if (!check.ok) delete state.schemas[slug]
    const resolved = mergeBase !== null && upstream ? advanceBase(upstream, mergeBase) : null
    const message =
      body.message || (resolved ? `Merge ${resolved.id} into ${slug}` : `Edit ${slug} source`)
    const version = recordVersion(slug, message, [{ status: 'M', path: 'model.scad' }])
    const updated = {
      ...model,
      version: version.commit,
      updated_at: version.date,
      ...(resolved ? { upstream: resolved } : {}),
    }
    state.models = state.models.map((m) => (m.slug === slug ? updated : m))
    await delay(120)
    return HttpResponse.json(view(updated))
  }),

  http.patch(`${base}/models/:slug`, async ({ params, request }) => {
    const slug = String(params['slug'])
    const { presets: defined, ...patch } = (await request.json()) as ModelPatch
    // #326: the template's own presets, replaced whole, checked in the server's order.
    // First the body's shape -- each preset's name and id, then the list's length and
    // uniqueness -- which is FastAPI parsing it into `ModelPatch` before the route runs,
    // so it is refused (422) even for a built-in or a model that is not there -- with
    // the generic detail every `RequestValidationError` gets, the reason in `errors`.
    const cleaned: NonNullable<typeof defined> = []
    if (defined) {
      for (const preset of defined) {
        // The raw length first, as pydantic checks `max_length` before `_clean_name`
        // collapses the whitespace.
        if (preset.name.length > MAX_PRESET_NAME) {
          return shapeRefusal(`a preset name is at most ${MAX_PRESET_NAME} characters`)
        }
        const name = normalisePresetText(preset.name)
        if (!name) return shapeRefusal('a preset needs a name')
        if (
          preset.id !== undefined &&
          preset.id !== null &&
          (!PRESET_ID_PATTERN.test(preset.id) || preset.id.length > MAX_PRESET_ID)
        ) {
          return shapeRefusal(`'${preset.id}' is not a preset id`)
        }
        const details = detailsRefusal(preset.description, preset.tags)
        if (details) return details
        cleaned.push({
          ...preset,
          name,
          description: (preset.description ?? '').trim(),
          tags: cleanTags(preset.tags ?? []),
        })
      }
      if (cleaned.length > MAX_PRESETS) {
        return shapeRefusal(`a template defines at most ${MAX_PRESETS} presets`)
      }
      const names = new Set<string>()
      const ids = new Set<string>()
      for (const preset of cleaned) {
        const folded = preset.name.toLowerCase()
        if (names.has(folded)) {
          return shapeRefusal(`two presets are named '${preset.name}'`)
        }
        names.add(folded)
        if (preset.id) {
          if (ids.has(preset.id)) {
            return shapeRefusal(`two presets have the id '${preset.id}'`)
          }
          ids.add(preset.id)
        }
      }
    }
    // Then the route: a built-in is read-only, and a missing model is a 404, before the
    // values are checked against its schema by `require_valid_preset_params`.
    const refused = refuseBuiltin(slug)
    if (refused) return refused
    if (!state.models.some((m) => m.slug === slug)) return problem(404, 'Model not found')
    if (defined) {
      for (const preset of cleaned) {
        const refused = valueRefusal(slug, preset.params ?? {})
        if (refused) return refused
      }
      // A name is one preset's in the picker: none of the template's is a saved one's.
      const saved = (state.presets[slug] ?? []).filter((preset) => preset.origin === 'mine')
      const clash = cleaned.find((preset) =>
        saved.some((other) => other.name.toLowerCase() === preset.name.toLowerCase()),
      )
      if (clash) {
        return problem(
          409,
          'Conflict',
          `'${slug}' already has a saved preset named '${clash.name}'`,
          { name: clash.name },
        )
      }
      const keys = templatePresetKeys(cleaned)
      const shipped: ParamPreset[] = cleaned.map((preset, index) => ({
        id: `template-${keys[index]}`,
        name: preset.name,
        origin: 'template',
        params: preset.params ?? {},
        description: preset.description ?? '',
        tags: preset.tags ?? [],
      }))
      state.presets[slug] = [...shipped, ...saved]
    }
    const change = Object.fromEntries(
      Object.entries(patch).filter(([, value]) => value !== null && value !== undefined),
    ) as Partial<ModelSummary>
    const updated = reviseModel(slug, `Update ${slug} metadata`, [
      { status: 'M', path: 'model.json' },
    ], change)
    return updated ? HttpResponse.json(updated) : problem(404, 'Model not found')
  }),

  // #274 — a template's images and videos (`api/media.py`).
  http.get(`${base}/models/:slug/media/:id`, ({ params }) => {
    const slug = String(params['slug'])
    const id = String(params['id'])
    const model = mediaTarget(slug)
    if (model instanceof Response) return model
    const item = mediaOf(model).find((entry) => entry.id === id)
    if (!item || item.missing) return noMediaItem(slug, id)
    return HttpResponse.arrayBuffer(mediaBytes(slug, item.file, item.kind), {
      headers: {
        'Content-Type': item.content_type,
        'Cache-Control': item.id === 'thumbnail' ? 'no-cache' : IMMUTABLE_CACHE_CONTROL,
      },
    })
  }),

  http.get(`${base}/models/:slug/media/:id/poster`, ({ params }) => {
    const slug = String(params['slug'])
    const id = String(params['id'])
    const model = mediaTarget(slug)
    if (model instanceof Response) return model
    const item = mediaOf(model).find((entry) => entry.id === id)
    if (!item?.poster) return problem(404, 'Not Found', `'${slug}' has no poster for '${id}'`)
    return HttpResponse.arrayBuffer(mediaBytes(slug, item.poster, 'image'), {
      headers: { 'Content-Type': 'image/png', 'Cache-Control': IMMUTABLE_CACHE_CONTROL },
    })
  }),

  // A model's thumbnail: a picture for every model.
  http.get(`${base}/models/:slug/thumbnail`, () => pictureResponse()),

  // #624 — the strip's small copy: the image, or a video's poster (404 with none).
  http.get(`${base}/models/:slug/media/:id/thumbnail`, ({ params }) => {
    const slug = String(params['slug'])
    const id = String(params['id'])
    const model = mediaTarget(slug)
    if (model instanceof Response) return model
    const item = mediaOf(model).find((entry) => entry.id === id)
    if (!item || item.missing) return noMediaItem(slug, id)
    const file = item.kind === 'video' ? item.poster : item.file
    if (!file) return noMediaItem(slug, id)
    return HttpResponse.arrayBuffer(mediaBytes(slug, file, 'image'), {
      headers: {
        'Content-Type': 'image/webp',
        'Cache-Control': item.id === 'thumbnail' ? 'no-cache' : IMMUTABLE_CACHE_CONTROL,
      },
    })
  }),

  http.post(`${base}/models/:slug/media`, async ({ params, request }) => {
    const slug = String(params['slug'])
    const model = mediaTarget(slug)
    if (model instanceof Response) return model
    const form = await request.formData()
    const upload = await stagedPart(form, 'file')
    if (!upload) return problem(422, 'Unprocessable Content', 'the upload has no `file` part')
    const limit = state.settings.media_upload_max_bytes
    if (upload.size > limit) {
      return problem(
        413,
        'Content Too Large',
        `a media upload is at most ${limit / MiB} MB (SCADBUDDY_MEDIA_UPLOAD_MAX_BYTES), and this one is larger`,
      )
    }
    const poster = await stagedPart(form, 'poster')
    for (const [part, what] of [[upload, 'the upload'], [poster, 'the poster']] as const) {
      if (part && !part.sniffed) {
        return problem(415, 'Unsupported Media Type', `${what} is not ${MEDIA_ACCEPTED}`)
      }
      if (part?.sniffed?.kind === 'image' && part.size > MAX_MEDIA_IMAGE_BYTES) {
        return problem(
          413,
          'Content Too Large',
          'an image is at most 10 MB: images are kept in the template\'s history',
        )
      }
    }
    const kind = upload.sniffed!
    if (poster && kind.kind !== 'video') {
      return problem(422, 'Unprocessable Content', 'only a video takes a poster')
    }
    if (poster && poster.sniffed!.kind !== 'image') {
      return problem(415, 'Unsupported Media Type', 'the poster is not a PNG, JPEG or WebP image')
    }
    const id = nextMediaId()
    const item: MediaView = {
      id,
      file: `${id}.${kind.extension}`,
      kind: kind.kind,
      caption: formText(form, 'caption') ?? '',
      poster: poster ? `${id}-poster.${poster.sniffed!.extension}` : null,
      missing: false,
      readonly: false,
      content_type: kind.contentType,
      size: upload.size,
    }
    state.mediaFiles.set(`${slug}/${item.file}`, upload.bytes)
    if (poster && item.poster) state.mediaFiles.set(`${slug}/${item.poster}`, poster.bytes)
    if (model.origin === 'builtin') {
      const overlay = overlayOf(model)
      const added = writeOverlay(model, { ...overlay, added: [...overlay.added, item] })
      await delay(120)
      return HttpResponse.json(added)
    }
    // Videos are not committed (the models' `.gitignore`); images and posters are.
    const files: ChangedFiles = [
      ...(item.kind === 'image' ? [{ status: 'A', path: `media/${item.file}` }] : []),
      ...(item.poster ? [{ status: 'A', path: `media/${item.poster}` }] : []),
    ]
    const updated = writeMedia(slug, `Add media to ${slug}`, files, [
      ...converted(mediaOf(model)),
      item,
    ])
    await delay(120)
    return updated ? HttpResponse.json(updated) : problem(404, 'Not Found')
  }),

  http.patch(`${base}/models/:slug/media/:id`, async ({ params, request }) => {
    const slug = String(params['slug'])
    const id = String(params['id'])
    const model = mediaTarget(slug)
    if (model instanceof Response) return model
    const { caption } = (await request.json()) as { caption: string }
    if (model.origin === 'builtin') {
      const overlay = overlayOf(model)
      if (overlay.shipped.some((item) => item.id === id)) return shippedItem(slug, id)
      if (!overlay.added.some((item) => item.id === id)) return noMediaItem(slug, id)
      const added = overlay.added.map((item) => (item.id === id ? { ...item, caption } : item))
      return HttpResponse.json(writeOverlay(model, { ...overlay, added }))
    }
    const media = mediaOf(model)
    if (!media.some((item) => item.id === id)) return noMediaItem(slug, id)
    const updated = writeMedia(
      slug,
      `Caption ${slug} media`,
      [],
      converted(media.map((item) => (item.id === id ? { ...item, caption } : item))),
    )
    return HttpResponse.json(updated)
  }),

  http.put(`${base}/models/:slug/media/order`, async ({ params, request }) => {
    const slug = String(params['slug'])
    const model = mediaTarget(slug)
    if (model instanceof Response) return model
    const { ids: named } = (await request.json()) as { ids: string[] }
    // A built-in's shipped items keep their place: their ids are passed over (#722).
    const overlay = model.origin === 'builtin' ? overlayOf(model) : undefined
    const shipped = new Set(overlay?.shipped.map((item) => item.id))
    const ids = named.filter((id) => !shipped.has(id))
    const media = overlay ? overlay.added : mediaOf(model)
    const byId = new Map(media.map((item) => [item.id, item]))
    const permutation =
      ids.length === media.length && new Set(ids).size === ids.length && ids.every((id) => byId.has(id))
    if (!permutation) {
      const what = overlay ? 'added media item' : 'media item'
      return problem(422, 'Unprocessable Content', `the order must name every ${what} exactly once`)
    }
    if (overlay) {
      return HttpResponse.json(
        writeOverlay(model, { ...overlay, added: ids.map((id) => byId.get(id)!) }),
      )
    }
    const updated = writeMedia(
      slug,
      `Reorder ${slug} media`,
      [],
      converted(ids.map((id) => byId.get(id)!)),
    )
    return HttpResponse.json(updated)
  }),

  // #722 — the cover: a template of mine's first item; a built-in's a choice of its own.
  http.put(`${base}/models/:slug/media/cover`, async ({ params, request }) => {
    const slug = String(params['slug'])
    const model = mediaTarget(slug)
    if (model instanceof Response) return model
    const { id } = (await request.json()) as { id: string | null }
    if (model.origin === 'builtin') {
      const overlay = overlayOf(model)
      if (id === null) return HttpResponse.json(writeOverlay(model, { ...overlay, cover: null }))
      const listed = [...overlay.shipped, ...overlay.added]
      if (!listed.some((item) => item.id === id)) return noMediaItem(slug, id)
      const cover = listed[0]?.id === id ? null : id
      return HttpResponse.json(writeOverlay(model, { ...overlay, cover }))
    }
    if (id === null) {
      return problem(
        422,
        'Unprocessable Content',
        "a template's cover is its first item: name the one to move there",
      )
    }
    const media = mediaOf(model)
    const chosen = media.find((item) => item.id === id)
    if (!chosen) return noMediaItem(slug, id)
    if (media[0] === chosen) return HttpResponse.json(view(model))
    const updated = writeMedia(
      slug,
      `Make ${id} the cover of ${slug}`,
      [],
      converted([chosen, ...media.filter((item) => item !== chosen)]),
    )
    return HttpResponse.json(updated)
  }),

  http.delete(`${base}/models/:slug/media/:id`, ({ params }) => {
    const slug = String(params['slug'])
    const id = String(params['id'])
    const model = mediaTarget(slug)
    if (model instanceof Response) return model
    if (model.origin === 'builtin') {
      const overlay = overlayOf(model)
      if (overlay.shipped.some((item) => item.id === id)) return shippedItem(slug, id)
      if (!overlay.added.some((item) => item.id === id)) return noMediaItem(slug, id)
      return HttpResponse.json(
        writeOverlay(model, {
          added: overlay.added.filter((item) => item.id !== id),
          shipped: overlay.shipped,
          cover: overlay.cover === id ? null : overlay.cover,
        }),
      )
    }
    const media = mediaOf(model)
    const gone = media.find((item) => item.id === id)
    if (!gone) return noMediaItem(slug, id)
    const files: ChangedFiles = [
      ...(gone.kind === 'image' ? [{ status: 'D', path: gone.id === 'thumbnail' ? gone.file : `media/${gone.file}` }] : []),
      ...(gone.poster ? [{ status: 'D', path: `media/${gone.poster}` }] : []),
    ]
    const updated = writeMedia(
      slug,
      `Remove media from ${slug}`,
      files,
      converted(media.filter((item) => item.id !== id)),
    )
    return HttpResponse.json(updated)
  }),

  // Multipart with a `file` part, like the output thumbnail PUT.
  http.put(`${base}/models/:slug/thumbnail`, async ({ params, request }) => {
    const slug = String(params['slug'])
    const refused = refuseBuiltin(slug)
    if (refused) return refused
    if (!state.models.some((m) => m.slug === slug)) return problem(404, 'Model not found')
    const upload = (await request.formData()).get('file')
    if (upload === null || typeof upload === 'string') {
      return problem(422, 'Unprocessable Content', 'the upload needs a file part')
    }
    const notPng = await thumbnailRefusal(upload as File)
    if (notPng) return notPng
    const model = state.models.find((m) => m.slug === slug)!
    const had = model.thumbnail_source === 'model'
    // #274: with media, the PNG is the cover: it replaces a first image, or goes in
    // front of a first video, under a new id (`write_thumbnail`).
    const media = mediaOf(model)
    const legacy = media.length === 0 || (media.length === 1 && media[0]!.id === 'thumbnail')
    const id = nextMediaId()
    const cover: MediaView = { ...legacyItem(false), id, file: `${id}.png` }
    const updated = reviseModel(
      slug,
      `Set ${slug} thumbnail`,
      [{ status: had ? 'M' : 'A', path: 'thumbnail.png' }],
      // As `write_thumbnail`: an image of its own drops any default-render preview.
      {
        has_thumbnail: true,
        thumbnail_source: 'model',
        thumbnail_output_id: null,
        media: legacy
          ? [legacyItem(false)]
          : [cover, ...converted(media[0]!.kind === 'image' ? media.slice(1) : media)],
        thumbnail_preview_id: null,
      },
    )
    return updated ? HttpResponse.json(updated) : problem(404, 'Model not found')
  }),

  http.delete(`${base}/models/:slug/thumbnail`, ({ params }) => {
    const slug = String(params['slug'])
    const refused = refuseBuiltin(slug)
    if (refused) return refused
    const model = state.models.find((m) => m.slug === slug)
    if (!model) return problem(404, 'Model not found')
    const media = mediaOf(model)
    if (model.thumbnail_source !== 'model' || media[0]?.kind !== 'image') {
      return problem(404, 'Not Found', `'${slug}' has no thumbnail of its own to remove`)
    }
    // #274: with more media, the next item may be the cover now (`delete_thumbnail`).
    if (media.length > 1) {
      return HttpResponse.json(
        writeMedia(slug, `Remove ${slug} thumbnail`, [], converted(media.slice(1))),
      )
    }
    // The fixtures' generated models fall back to their first output's plate image.
    // Which is the first output: the one whose plate image the backend serves.
    const first = state.outputs
      .filter((o) => o.slug === slug)
      .sort((a, b) => a.created_at.localeCompare(b.created_at))[0]
    const updated = reviseModel(slug, `Remove ${slug} thumbnail`, [
      { status: 'D', path: 'thumbnail.png' },
    ], {
      media: [],
      has_thumbnail: first !== undefined,
      thumbnail_source: first ? 'output' : null,
      thumbnail_output_id: first?.id ?? null,
    })
    return HttpResponse.json(updated)
  }),

  http.get(`${base}/models/:slug/readme`, ({ params }) => {
    const slug = String(params['slug'])
    if (!state.models.some((m) => m.slug === slug)) return problem(404, 'Model not found')
    const readme = state.readmes[slug]
    return readme === undefined
      ? problem(404, 'Not Found', `'${slug}' has no README`)
      : HttpResponse.text(readme, { headers: { 'Content-Type': 'text/markdown; charset=utf-8' } })
  }),

  http.put(`${base}/models/:slug/readme`, async ({ params, request }) => {
    const slug = String(params['slug'])
    const refused = refuseBuiltin(slug)
    if (refused) return refused
    const { content } = (await request.json()) as { content: string }
    const had = state.readmes[slug] !== undefined
    const updated = reviseModel(slug, `Set ${slug} README`, [
      { status: had ? 'M' : 'A', path: 'README.md' },
    ], { has_readme: true })
    if (!updated) return problem(404, 'Model not found')
    state.readmes[slug] = content
    return HttpResponse.json(updated)
  }),

  http.delete(`${base}/models/:slug/readme`, ({ params }) => {
    const slug = String(params['slug'])
    const refused = refuseBuiltin(slug)
    if (refused) return refused
    if (!state.models.some((m) => m.slug === slug)) return problem(404, 'Model not found')
    if (state.readmes[slug] === undefined) {
      return problem(404, 'Not Found', `'${slug}' has no README to remove`)
    }
    delete state.readmes[slug]
    const updated = reviseModel(slug, `Remove ${slug} README`, [
      { status: 'D', path: 'README.md' },
    ], { has_readme: false })
    return HttpResponse.json(updated)
  }),

  // #425 — a template's own UI files, live or pinned, served as `api/template_ui.py` serves them.
  // A pinned revision serves `UI_MODULES['<slug>@<commit>']` when a test gives one, else
  // the live files: the mock keeps no history of ui/, so a test of a pinned UI that must
  // differ from the live one adds its own entry.
  ...['/models/:slug/ui/*', '/models/:slug/versions/:commit/ui/*'].map((route) =>
    http.get(`${base}${route}`, ({ params, request }) => {
      const slug = decodeURIComponent(String(params['slug']))
      const commit = params['commit'] === undefined ? undefined : String(params['commit'])
      // Everything after the route's own `ui/`, so a nested `…/ui/…` path stays whole.
      const match = /^\/api\/v1\/models\/[^/]+\/(?:versions\/[^/]+\/)?ui\/(.+)$/.exec(
        new URL(request.url).pathname,
      )
      const path = decodeURIComponent(match?.[1] ?? '')
      const files = (commit !== undefined ? UI_MODULES[`${slug}@${commit}`] : undefined) ?? UI_MODULES[slug]
      // `_ui_file`'s rules: no empty or dot segment, and only a UI_MEDIA_TYPES extension.
      const type = UI_MEDIA_TYPES[/\.[^./]+$/.exec(path)?.[0].toLowerCase() ?? '']
      const body = path.split('/').some((part) => !part || part.startsWith('.')) ? undefined : files?.[path]
      return body === undefined || type === undefined
        ? problem(404, 'Not Found', `no ui file '${path}'`)
        : new HttpResponse(body, { headers: { 'Content-Type': type } })
    }),
  ),

  http.get(`${base}/models/:slug`, ({ params }) => {
    landPreviews()
    const model = state.models.find((m) => m.slug === params['slug'])
    return model ? HttpResponse.json(view(model)) : problem(404, 'Model not found')
  }),

  http.delete(`${base}/models/:slug`, ({ params, request }) => {
    const refused = refuseBuiltin(String(params['slug']))
    if (refused) return refused
    if (!state.models.some((m) => m.slug === params['slug'])) {
      return problem(404, 'Not Found', `no model named '${String(params['slug'])}'`)
    }
    const slugs = state.models.filter((m) => m.upstream?.id === params['slug']).map((m) => m.slug)
    if (slugs.length && new URL(request.url).searchParams.get('force') !== 'true') {
      return problem(
        409,
        'Conflict',
        `${slugs.length} template(s) are duplicates of '${String(params['slug'])}' and would ` +
          'lose their upstream; delete with ?force=true to go ahead',
        { duplicates: slugs.length, slugs },
      )
    }
    // #5371 — no library file names one of its outputs any more; with
    // `delete_inbox_copies` the copies still filed under the template's folder go to the
    // trash, and one moved out stays (#5422). Bambuddy's inbox is left alone.
    const outputIds = new Set(state.outputs.filter((o) => o.slug === params['slug']).map((o) => o.id))
    const copies = [...state.libraryOutputs].filter(([, outputId]) => outputIds.has(outputId)).map(([fileId]) => fileId)
    if (new URL(request.url).searchParams.get('delete_inbox_copies') === 'true') trashFiledMockLibraryFiles(copies)
    for (const fileId of copies) state.libraryOutputs.delete(fileId)
    state.models = state.models.filter((m) => m.slug !== params['slug'])
    return new HttpResponse(null, { status: 204 })
  }),

  http.get(`${base}/models/:slug/versions`, ({ params }) => {
    const slug = String(params['slug'])
    if (!state.models.some((m) => m.slug === slug)) return problem(404, 'Model not found')
    return HttpResponse.json(state.versions[slug] ?? [])
  }),

  http.get(`${base}/models/:slug/versions/:commit/diff`, ({ params, request }) => {
    const slug = String(params['slug'])
    const commit = String(params['commit'])
    const entries = state.versions[slug] ?? []
    const head = entries.find((v) => v.commit === commit)
    if (!head) return problem(404, 'Revision not found')
    // Entries are newest-first, so "everything between head and base" is the slice
    // from head up to (not including) base. Concatenating their patches is close
    // enough for a mock and keeps the text recognisable in assertions.
    const requested = new URL(request.url).searchParams.get('base')
    const headIndex = entries.findIndex((v) => v.commit === commit)
    const baseIndex = requested ? entries.findIndex((v) => v.commit === requested) : headIndex + 1
    const recorded = entries
      .slice(headIndex, baseIndex < 0 ? headIndex + 1 : baseIndex)
      .map((v) => fixtures.versionPatches[v.commit] ?? '')
      .join('')
    // A revision made in the mock has no recorded patch: diff the sources it kept.
    const parent = requested ?? entries[headIndex + 1]?.commit
    const before = parent === undefined ? undefined : state.sourceAt[parent]
    const after = state.sourceAt[commit]
    const patch =
      recorded ||
      (before !== undefined && after !== undefined ? sourcePatch(slug, before, after) : '')
    return HttpResponse.json({
      slug,
      base: requested ?? (entries[headIndex + 1]?.commit ?? ''),
      head: commit,
      files: head.files,
      patch,
    })
  }),

  http.post(`${base}/models/:slug/versions/:commit/restore`, ({ params }) => {
    const slug = String(params['slug'])
    const refused = refuseBuiltin(slug)
    if (refused) return refused
    const commit = String(params['commit'])
    const entries = state.versions[slug] ?? []
    const target = entries.find((v) => v.commit === commit)
    if (!target) return problem(404, 'Revision not found')
    const created = recordVersion(slug, `Restore ${slug} to ${target.short}`, target.files)
    const model = state.models.find((m) => m.slug === slug)
    if (model) model.version = created.commit
    return HttpResponse.json(created)
  }),

  http.get(`${base}/models/:slug/versions/:commit/schema`, ({ params }) => {
    const slug = String(params['slug'])
    const schema = state.schemas[slug]
    // The revision's own `ui` (the backend reads that revision's model.json); a mock
    // revision declares what the model does now.
    const model = state.models.find((m) => m.slug === slug)
    return schema
      ? HttpResponse.json({
          ...schema,
          ui: model?.ui ?? null,
          ui_error: model?.ui_error ?? null,
          pipeline: fixtures.pipelines[slug]?.declared ?? null,
          pipeline_params: fixtures.pipelines[slug]?.sets ?? [],
        })
      : problem(404, 'Model not found')
  }),

  http.get(`${base}/models/:slug/versions/:commit/source`, ({ params }) => {
    const slug = String(params['slug'])
    if (!state.models.some((m) => m.slug === slug)) return problem(404, 'Model not found')
    return HttpResponse.text(`// ${String(params['commit']).slice(0, 7)}\ncube(10);\n`)
  }),

  http.get(`${base}/models/:slug/schema`, ({ params }) => {
    const slug = String(params['slug'])
    const schema = state.schemas[slug]
    if (schema) return HttpResponse.json(schema)
    return state.models.some((model) => model.slug === slug)
      ? problem(
          422,
          'Unprocessable Content',
          "OpenSCAD could not build a customizer schema from this model's source",
        )
      : problem(404, 'Model not found')
  }),

  // Per-template presets. Values are checked against the schema as a render is.
  http.get(`${base}/models/:slug/presets`, ({ params }) => {
    const slug = String(params['slug'])
    if (!state.models.some((m) => m.slug === slug)) return problem(404, 'Model not found')
    return HttpResponse.json((state.presets[slug] ?? []).map((preset) => linkedPreset(slug, preset)))
  }),

  http.post(`${base}/models/:slug/presets`, async ({ params, request }) => {
    const slug = String(params['slug'])
    const body = (await request.json()) as ParamPresetCreate
    // The details' bounds are the body's shape: refused before the route looks up
    // the model, as FastAPI parses the body first.
    const details = detailsRefusal(body.description, body.tags)
    if (details) return details
    if (!state.models.some((m) => m.slug === slug)) return problem(404, 'Model not found')
    const name = normalisePresetText(body.name)
    if (paramsClash(body.params, body.inputs)) {
      return problem(422, 'Unprocessable Content', 'params and inputs.params disagree; send inputs only')
    }
    const inputs = body.inputs ?? { params: body.params ?? {} }
    const presetParams = (inputs['params'] ?? {}) as Record<string, ParamValue>
    const refused = presetRefusal(slug, name, presetParams, null)
    if (refused) return refused
    const created: ParamPreset = {
      id: nextHexId(),
      name,
      origin: 'mine',
      params: presetParams,
      description: (body.description ?? '').trim(),
      tags: cleanTags(body.tags ?? []),
      inputs: withVersion(inputs),
      updated_at: new Date().toISOString(),
    }
    state.presets[slug] = [...(state.presets[slug] ?? []), created]
    await delay(60)
    return HttpResponse.json(linkedPreset(slug, created), { status: 201 })
  }),

  http.post(`${base}/models/:slug/presets/:id/duplicate`, async ({ params, request }) => {
    const slug = String(params['slug'])
    const id = String(params['id'])
    if (!state.models.some((m) => m.slug === slug)) return problem(404, 'Model not found')
    const source = (state.presets[slug] ?? []).find((p) => p.id === id)
    if (!source) return problem(404, 'Not Found', PRESET_GONE, { preset_id: id })
    const body = (await request.json()) as ParamPresetDuplicate
    const name = normalisePresetText(body.name)
    const refused = presetRefusal(slug, name, source.params, null)
    if (refused) return refused
    // Everything but the name is the original's, its description and tags too.
    const copy: ParamPreset = {
      id: nextHexId(),
      name,
      origin: 'mine',
      params: { ...source.params },
      description: source.description,
      tags: [...source.tags],
      inputs: source.inputs ?? { params: { ...source.params }, v: 0 },
      updated_at: new Date().toISOString(),
    }
    state.presets[slug] = [...(state.presets[slug] ?? []), copy]
    await delay(60)
    return HttpResponse.json(linkedPreset(slug, copy), { status: 201 })
  }),

  http.patch(`${base}/models/:slug/presets/:id`, async ({ params, request }) => {
    const slug = String(params['slug'])
    const id = String(params['id'])
    const body = (await request.json()) as ParamPresetUpdate
    const details = detailsRefusal(body.description, body.tags)
    if (details) return details
    if (id.startsWith('template-')) return templatePresetRefusal(slug, id)
    const existing = (state.presets[slug] ?? []).find((p) => p.id === id)
    if (!existing) return problem(404, 'Not Found', PRESET_GONE, { preset_id: id })
    const name = body.name != null ? normalisePresetText(body.name) : undefined
    if (paramsClash(body.params, body.inputs)) {
      return problem(422, 'Unprocessable Content', 'params and inputs.params disagree; send inputs only')
    }
    // `params` alone keeps the preset's other inputs keys, as the backend's update does.
    const current = existing.inputs ?? { params: existing.params, v: 0 }
    const inputs = body.inputs ?? (body.params ? { ...current, params: body.params } : undefined)
    const presetParams = inputs ? ((inputs['params'] ?? {}) as Record<string, ParamValue>) : undefined
    const refused = presetRefusal(slug, name ?? existing.name, presetParams ?? {}, id)
    if (refused) return refused
    const updated: ParamPreset = {
      ...existing,
      name: name ?? existing.name,
      params: presetParams ?? existing.params,
      // Each detail given replaces the old one; an empty one clears it.
      description:
        body.description === undefined || body.description === null
          ? existing.description
          : body.description.trim(),
      tags: body.tags === undefined || body.tags === null ? existing.tags : cleanTags(body.tags),
      ...(inputs ? { inputs: withVersion(inputs) } : {}),
      updated_at: new Date().toISOString(),
    }
    state.presets[slug] = (state.presets[slug] ?? []).map((p) => (p.id === id ? updated : p))
    await delay(60)
    return HttpResponse.json(linkedPreset(slug, updated))
  }),

  http.delete(`${base}/models/:slug/presets/:id`, ({ params }) => {
    const slug = String(params['slug'])
    const id = String(params['id'])
    if (id.startsWith('template-')) return templatePresetRefusal(slug, id)
    const presets = state.presets[slug] ?? []
    if (!presets.some((p) => p.id === id)) return problem(404, 'Not Found', PRESET_GONE, { preset_id: id })
    state.presets[slug] = presets.filter((p) => p.id !== id)
    return new HttpResponse(null, { status: 204 })
  }),

  http.post(`${base}/models/:slug/render`, async ({ params, request }) => {
    const slug = String(params['slug'])
    const body = (await request.json()) as {
      inputs?: { params?: Record<string, ParamValue> }
      params?: Record<string, ParamValue>
    }
    const renderParams = body.inputs?.params ?? body.params ?? {}
    const schema = state.schemas[slug]
    if (!schema) return problem(404, 'Model not found')

    const known = new Set((schema.parameters ?? []).map((p) => p.name))
    const unknown = Object.keys(renderParams).filter((key) => !known.has(key))
    if (unknown.length > 0) {
      return problem(422, 'Unknown parameter', `Not in the model schema: ${unknown.join(', ')}`)
    }
    // #204 — `file_assets`: empty, the model's default, one of its samples, or an
    // uploaded id; never a path.
    for (const param of schema.parameters ?? []) {
      const value = renderParams[param.name]
      if (param.type !== 'file' || value === undefined || value === '' || value === param.initial) {
        continue
      }
      if (typeof value === 'string' && (param.samples ?? []).includes(value)) continue
      if (typeof value !== 'string' || !state.assets.has(value)) {
        return problem(
          422,
          'Unprocessable Content',
          `parameter '${param.name}' is not an uploaded or sample file: '${String(value)}'`,
        )
      }
    }

    // #1286 — `require_installed_fonts` (api/params.py): a `// font` value the caller
    // chose that names a family not installed is refused, naming both.
    const installedFamilies = new Set(state.fonts.map((font) => foldFamily(font.family)))
    const unfontedParams: string[] = []
    const unfontedFamilies: string[] = []
    for (const param of schema.parameters ?? []) {
      const value = renderParams[param.name]
      if (param.type !== 'font' || typeof value !== 'string' || value === param.initial) continue
      // The template's own options are its business, as on the server.
      if ((param.options ?? []).some((option) => option.value === value)) continue
      const families = (value.split(':style=')[0] ?? '').split(',').map((family) => family.trim()).filter(Boolean)
      const missing = families.filter((family) => !installedFamilies.has(foldFamily(family)))
      if (missing.length === 0) continue
      unfontedParams.push(param.name)
      for (const family of missing) if (!unfontedFamilies.includes(family)) unfontedFamilies.push(family)
    }
    if (unfontedParams.length > 0) {
      return problem(
        422,
        'Unprocessable Content',
        `parameter '${unfontedParams[0]}' names font family '${unfontedFamilies[0]}', which is not installed`,
        { parameters: unfontedParams, families: unfontedFamilies },
      )
    }

    const jobId = nextHexId()
    const inputs = withVersion({ ...(body.inputs ?? {}), params: renderParams })
    state.jobs.set(jobId, {
      id: jobId,
      slug,
      status: 'pending',
      created_at: new Date().toISOString(),
      params: renderParams,
      inputs,
      log_tail: [],
      workflow_id: `render-${jobId}`,
    })
    runJob(jobId)
    // #904 — the caller's own normalised inputs, as `RenderAccepted.inputs` carries them.
    return HttpResponse.json(
      { job_id: jobId, status_url: `${base}/jobs/${jobId}`, inputs } satisfies RenderAccepted,
      { status: 202 },
    )
  }),

  http.post(`${base}/models/:slug/assets`, async ({ params, request }) => {
    const slug = String(params['slug'])
    if (!state.models.some((model) => model.slug === slug)) {
      return problem(404, 'Not Found', `no model named '${slug}'`)
    }
    // Duck-typed, as on `POST /models`: the entry's class differs between the
    // browser worker and the Node interceptor.
    const file = (await request.formData()).get('file')
    if (file === null || typeof file === 'string') {
      return problem(422, 'Unprocessable Content', 'no file part')
    }
    const stored = await storeAsset(file)
    return stored
      ? HttpResponse.json(stored, { status: 201 })
      : problem(422, 'Unprocessable Content', ASSET_REFUSAL)
  }),

  // #296 — the server's defaults for the caps.
  http.get(`${base}/assets/usage`, () => {
    const metas = [...state.assets.values()].map((asset) => asset.meta)
    return HttpResponse.json({
      count: metas.length,
      bytes: metas.reduce((total, meta) => total + meta.size, 0),
      max_count: 10_000,
      max_total_bytes: 1_000_000_000,
    } satisfies AssetUsage)
  }),

  // #426 — the blob store's usage, over every kind.
  http.get(`${base}/store/usage`, () =>
    HttpResponse.json({
      backend: 'local',
      count: 3,
      bytes: 4096,
      max_count: 200000,
      max_total_bytes: 53687091200,
      by_kind: { piece: 4096 },
    } satisfies StoreUsage),
  ),

  http.get(`${base}/models/:slug/assets/:id`, ({ params }) => {
    const asset = state.assets.get(String(params['id']))
    return asset ? HttpResponse.json(asset.meta) : problem(404, 'Not Found', 'no uploaded file')
  }),

  http.get(`${base}/models/:slug/assets/:id/content`, ({ params }) => {
    const asset = state.assets.get(String(params['id']))
    if (!asset) return problem(404, 'Not Found', 'no uploaded file')
    const type = asset.meta.kind === 'svg' ? 'image/svg+xml' : 'image/png'
    return HttpResponse.arrayBuffer(asset.bytes, { headers: { 'Content-Type': type } })
  }),

  // #204 — a sample file the template ships; only a listed name is served.
  http.get(`${base}/models/:slug/samples/:name`, ({ params }) => {
    const sample = fixtures.sampleFiles[String(params['slug'])]?.[String(params['name'])]
    if (!sample) return problem(404, 'Not Found', 'no such sample')
    const bytes =
      sample.type === 'image/png'
        ? Uint8Array.from(atob(sample.body), (char) => char.charCodeAt(0))
        : new TextEncoder().encode(sample.body)
    return HttpResponse.arrayBuffer(bytes.buffer, { headers: { 'Content-Type': sample.type } })
  }),

  // spec 2026-09-27 §7 / §10 — Arrange refuses what the API refuses, then finishes at
  // once. Its plates are what the writer reports: `plates` lists every plate of the
  // new file and is empty when there is one. The mock's packer: more than four copies
  // take a second plate.
  http.post(`${base}/outputs/arrange`, async ({ request }) => {
    const body = (await request.json()) as ArrangeRequest
    state.lastArrange = body
    // #1864 — a library file stands for the output it is a copy of; #1863 — any other is
    // read from its 3MF, and one that cannot be (the sliced file) is refused, every such
    // file named at once.
    const isPlain = (o: ArrangeRequest['objects'][number]) =>
      o.library_file_id != null && !state.libraryOutputs.has(o.library_file_id)
    const refused = [
      ...new Set(
        body.objects.flatMap((o) =>
          isPlain(o) && !mockLibraryObjects(o.library_file_id ?? 0) ? [o.library_file_id ?? 0] : [],
        ),
      ),
    ]
    if (refused.length > 0) {
      return problem(
        422,
        'Unprocessable Content',
        `${refused.length} library file(s) cannot be arranged: ${refused.map((id) => `file ${id}: ${SLICED_REASON}`).join('; ')}`,
        { code: 'library_file_not_arrangeable', library_file_ids: refused },
      )
    }
    const library = body.objects.filter(isPlain)
    const objects = body.objects
      .filter((o) => !isPlain(o))
      .map((o) => ({
        ...o,
        output_id: o.output_id ?? state.libraryOutputs.get(o.library_file_id ?? 0) ?? '',
      }))
    // #902 — every output saved before Arrange, named at once, as the API does.
    const chosen = [...new Set(objects.map((o) => o.output_id))]
    const missing = chosen.find((id) => !state.outputs.some((o) => o.id === id))
    if (missing) return problem(404, 'Not Found', `no output with id '${missing}'`)
    const unrecorded = chosen.filter(
      (id) => (state.outputs.find((o) => o.id === id)?.manifest ?? []).length === 0,
    )
    if (unrecorded.length > 0) {
      return HttpResponse.json(
        {
          type: NEEDS_BACKFILL_PROBLEM,
          title: 'Conflict',
          status: 409,
          detail: `${unrecorded.length} output(s) were saved before Arrange existed, so nothing records their objects; re-render them (POST /outputs/{id}/backfill) to arrange them`,
          instance: null,
          code: 'needs_backfill',
          output_ids: unrecorded,
        } satisfies NeedsBackfillProblem,
        { status: 409, headers: { 'Content-Type': 'application/problem+json' } },
      )
    }
    const manifest: ManifestObject[] = []
    const slugs: string[] = []
    for (const object of objects) {
      const source = state.outputs.find((o) => o.id === object.output_id)
      if (!source) return problem(404, 'Not Found', `no output with id '${object.output_id}'`)
      if (!slugs.includes(source.slug)) slugs.push(source.slug)
      let entries =
        object.part == null
          ? (source.manifest ?? [])
          : (source.manifest ?? []).filter((m) => m.part === object.part)
      if (entries.length === 0) {
        return problem(422, 'Unprocessable Content', `output ${source.id} has no object ${object.part}`)
      }
      // #3637 — a part there twice is chosen by its colours, as the API chooses it.
      if (object.part != null && object.recolour != null) {
        const wanted = JSON.stringify(object.recolour)
        const same = entries.filter((m) => JSON.stringify(m.recolour ?? {}) === wanted)
        entries = (same.length > 0 ? same : entries).slice(0, 1)
      }
      for (const entry of entries) {
        const count = object.count ?? entry.count
        const recolour = object.recolour ?? entry.recolour ?? {}
        if (count > 0) manifest.push({ ...entry, count, recolour, source_output: entry.source_output ?? source.id })
      }
    }
    if (slugs.length === 0 && body.slug == null) {
      return problem(
        422,
        'Unprocessable Content',
        'a result of library files alone is filed under a template: name one in slug',
      )
    }
    // #2284 — with a library file in the mix, any template.
    if (slugs.length > 0 && library.length === 0 && body.slug != null && !slugs.includes(body.slug)) {
      return problem(
        422,
        'Unprocessable Content',
        `the result is filed under one of its objects' templates (${slugs.join(', ')}), not ${body.slug}`,
      )
    }
    const filed = body.slug ?? slugs[0]!
    for (const object of library) {
      const fileId = object.library_file_id ?? 0
      const read = mockLibraryObjects(fileId) ?? []
      const entries = object.part == null ? read : read.filter((m) => m.part === object.part)
      if (entries.length === 0) {
        return problem(422, 'Unprocessable Content', `library file ${fileId} has no object ${object.part}`)
      }
      for (const entry of entries) {
        const count = object.count ?? entry.count
        const [x, y, z] = entry.size
        if (count > 0) {
          manifest.push({
            part: entry.part,
            file: entry.name,
            // #2284 — a library file's objects are no template's, wherever it is filed.
            slug: '',
            revision: null,
            bbox: { min: [0, 0, 0], max: [x, y, z], size: [x, y, z] },
            footprint: [x, y],
            colours: entry.colours,
            count,
            plates: 1,
            library_file_id: fileId,
            recolour: object.recolour ?? {},
          })
        }
      }
    }
    if (manifest.length === 0) {
      return problem(422, 'Unprocessable Content', 'nothing to arrange: every count is 0')
    }
    const first = state.outputs.find((o) => o.id === objects[0]?.output_id)
    const bbox = first ? first.bbox_mm : manifest[0]!.bbox
    if (!bbox) return problem(409, 'Conflict', 'the output has no dimensions')
    // #3637 — each copy in the colours it prints in: a swapped colour is a slot of its own.
    const printed = (m: ManifestObject) => m.colours.map((c) => m.recolour?.[c.toUpperCase()] ?? c)
    const fromFiles = manifest.filter((m) => m.library_file_id != null).flatMap(printed)
    const swapped = manifest
      .filter((m) => m.library_file_id == null && Object.keys(m.recolour ?? {}).length > 0)
      .flatMap(printed)
    const colors = body.colours ?? [...new Set([...(first?.colors ?? []), ...swapped, ...fromFiles])]
    const copies = manifest.reduce((sum, m) => sum + m.count, 0)
    const jobId = nextHexId()
    const job: Job = {
      id: jobId,
      slug: filed,
      status: 'done',
      created_at: new Date().toISOString(),
      finished_at: new Date().toISOString(),
      params: {},
      log_tail: [],
      bbox_mm: bbox,
      colors,
      plates: copies > 4 ? [1, 2].map((index) => ({ index, bbox_mm: bbox, colors })) : [],
    }
    state.jobs.set(jobId, job)
    state.arranged.set(jobId, {
      sources: [...chosen, ...new Set(library.map((o) => `library:${o.library_file_id}`))],
      manifest,
    })
    return HttpResponse.json(job, { status: 202 })
  }),

  http.get(`${base}/jobs/:id`, ({ params }) => {
    const job = state.jobs.get(String(params['id']))
    if (!job) return problem(404, 'Job not found')
    return HttpResponse.json(job)
  }),

  // #4968 — the page's one claim withdrawn: an unsettled job is cancelled.
  http.post(`${base}/jobs/:id/withdraw`, ({ params }) => {
    const id = String(params['id'])
    const job = state.jobs.get(id)
    if (!job) return problem(404, 'Job not found')
    if (job.status === 'pending' || job.status === 'running') {
      job.status = 'cancelled'
      job.error = fixtures.CANCELLED_ERROR
      emitRealtime('job.cancelled', [`job:${id}`], { job_id: id, slug: job.slug })
    }
    return HttpResponse.json(job)
  }),

  http.get(`${base}/jobs/:id/preview.glb`, ({ params }) => {
    const job = state.jobs.get(String(params['id']))
    if (!job || !job.bbox_mm) return problem(404, 'Preview not ready')
    if (String(job.params?.['name'] ?? '').toLowerCase() === fixtures.BROKEN_PREVIEW_NAME) {
      return problem(500, 'Internal Server Error')
    }
    const [x, y, z] = job.bbox_mm.size
    const glb = keychainGlb(job.colors ?? ['#9AA4B2'], { x, y, z })
    return HttpResponse.arrayBuffer(glb.buffer.slice(0) as ArrayBuffer, {
      headers: { 'Content-Type': 'model/gltf-binary' },
    })
  }),

  // A job's preview from a named view: a picture once the job has geometry.
  http.get(`${base}/jobs/:id/views/:view`, ({ params }) => {
    const job = state.jobs.get(String(params['id']))
    if (!job || !job.bbox_mm) return problem(404, 'Preview not ready')
    return pictureResponse()
  }),

  // #1289 — the per-colour breakdown: a placeholder image, with the legend in the
  // route's headers as the backend sends it (a near-square grid, render/thumbnail.py).
  http.get(`${base}/jobs/:id/colours.png`, ({ params }) => {
    const job = state.jobs.get(String(params['id']))
    if (!job || !job.bbox_mm) return problem(404, 'Preview not ready')
    const colours = (job.colors ?? []).map((colour) => colour.toUpperCase())
    if (colours.length === 0) return problem(404, 'The preview has no geometry')
    if (colours.length > 16) return problem(422, `${colours.length} colours is more than a breakdown draws (16)`)
    return HttpResponse.arrayBuffer(bytesOf(PLACEHOLDER_PNG).buffer as ArrayBuffer, {
      headers: {
        'Content-Type': 'image/png',
        'X-ScadBuddy-Colours': colours.join(','),
        'X-ScadBuddy-Colour-Columns': String(Math.ceil(Math.sqrt(colours.length))),
      },
    })
  }),

  http.post(`${base}/models/:slug/outputs`, async ({ params, request }) => {
    const slug = String(params['slug'])
    const body = (await request.json()) as {
      job_id: string
      name?: string | null
      inputs?: Record<string, unknown>
    }
    const job = state.jobs.get(body.job_id)
    if (!job || job.status !== 'done' || !job.bbox_mm) {
      return problem(409, 'Job not finished', 'Wait for the render to finish before generating.')
    }
    // The backend's rule: the inputs saved must be the ones the job rendered.
    const given = (body.inputs?.['params'] ?? {}) as Record<string, ParamValue>
    const rendered = job.params ?? {}
    if (
      body.inputs &&
      (Object.keys(given).length !== Object.keys(rendered).length ||
        Object.entries(given).some(([name, value]) => rendered[name] !== value))
    ) {
      return problem(422, 'Unprocessable Content', `inputs.params are not the parameters job ${job.id} rendered`)
    }
    const output: Output = {
      id: nextHexId(),
      slug,
      name: body.name ?? null,
      job_id: job.id,
      created_at: new Date().toISOString(),
      has_thumbnail: false,
      sent_to_bambuddy: false,
      source: 'back_office',
      params: job.params,
      // The inputs sent with Generate, else the job's own, as the backend records them.
      inputs: withVersion(body.inputs ?? job.inputs ?? { params: job.params }),
      bbox_mm: job.bbox_mm,
      colors: job.colors ?? [],
      parts: [],
      warnings: [],
      // An arranged output keeps its objects and where they came from (§7); a render's
      // output has no manifest in the mock.
      manifest: state.arranged.get(job.id)?.manifest ?? [],
      arranged_from: state.arranged.get(job.id)?.sources ?? [],
      bom: [],
      files: [],
      record: null,
      failed_before_queueing: false,
    }
    state.outputs = [output, ...state.outputs]
    await delay(120)
    return HttpResponse.json(output, { status: 201 })
  }),

  // Inputs migration (spec 2026-09-27 §8.2): a mock template with no `migrate` gives the
  // inputs back as they are, at the version they carry; the dollhouse's adds its house.
  // A template with a pipeline but no `migrate` (#3777) refuses inputs not at its version,
  // as the agent does: 422 with the worker's message.
  http.post(`${base}/models/:slug/inputs/migrate`, async ({ params, request }) => {
    const body = (await request.json()) as { inputs: Record<string, unknown> }
    const v = typeof body.inputs.v === 'number' ? body.inputs.v : 0
    const slug = String(params['slug'])
    const current = state.models.find((m) => m.slug === slug)?.inputs_version ?? 0
    if (fixtures.PIPELINE_WITHOUT_MIGRATE.has(slug) && v !== current) {
      return problem(
        422,
        'Unprocessable Content',
        `inputs at version ${v} cannot be brought up to version ${current}: the template's pipeline defines no migrate`,
      )
    }
    const pipeline = fixtures.pipelines[slug]
    if (pipeline && v < current) {
      return HttpResponse.json({ inputs: { ...pipeline.fresh, ...body.inputs, v: current }, from_version: v, to_version: current })
    }
    return HttpResponse.json({ inputs: body.inputs, from_version: v, to_version: v })
  }),

  // Newest first, paged as the backend pages it (#843, #2290): `limit`, `after` (an
  // output id; 409 once it is no longer listed) and the whole count in `X-Total-Count`.
  http.get(`${base}/models/:slug/outputs`, ({ params, request }) => {
    const listed = state.outputs
      .filter((o) => o.slug === params['slug'])
      .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))
    const query = new URL(request.url).searchParams
    const after = query.get('after')
    const limit = query.get('limit')
    // The backend's `MAX_PAGE_LIMIT`: a larger `limit` is a 422.
    if (limit !== null && Number(limit) > 500) return problem(422, 'Unprocessable Content', 'limit may be at most 500')
    let start = 0
    if (after !== null) {
      start = listed.findIndex((o) => o.id === after) + 1
      if (start === 0) return problem(409, 'Conflict', `no output '${after}' is listed any more to page after; list again without \`after\``)
    }
    const window = listed.slice(start, limit === null ? undefined : start + Number(limit))
    return HttpResponse.json(window.map(settleBackfill), { headers: { 'X-Total-Count': String(listed.length) } })
  }),

  http.get(`${base}/outputs/:id`, ({ params }) => {
    const output = state.outputs.find((o) => o.id === params['id'])
    return output ? HttpResponse.json(settleBackfill(output)) : problem(404, 'Output not found')
  }),

  // #902 — an ordinary render of the output's own params; the output gains its objects
  // when a read finds the job done (the API attaches on the job's event), or records why it failed.
  http.post(`${base}/outputs/:id/backfill`, ({ params }) => {
    const output = state.outputs.find((o) => o.id === params['id'])
    if (!output) return problem(404, 'Output not found')
    if ((output.manifest ?? []).length > 0) {
      return problem(409, 'Conflict', `output ${output.id} already records its objects`, { code: 'already_backfilled' })
    }
    if ((output.arranged_from ?? []).length > 0) {
      return problem(
        422,
        'Unprocessable Content',
        `output ${output.id} was arranged, not rendered: there is nothing to render again`,
      )
    }
    const jobId = nextHexId()
    const job: Job = {
      id: jobId,
      slug: output.slug,
      status: 'pending',
      created_at: new Date().toISOString(),
      params: output.params ?? {},
      log_tail: [],
    }
    state.jobs.set(jobId, job)
    runJob(jobId)
    output.backfill = { job_id: jobId, error: null } satisfies BackfillState
    return HttpResponse.json(job, { status: 202 })
  }),

  http.get(`${base}/outputs/:id/edit`, ({ params }) => {
    const output = state.outputs.find((o) => o.id === params['id'])
    if (!output) return problem(404, 'Output not found')
    return HttpResponse.json({
      output_id: output.id,
      slug: output.slug,
      name: output.name ?? null,
      params: output.params ?? {},
      inputs: output.inputs ?? { params: output.params, v: 0 },
      model_version: output.model_version ?? null,
      source: 'record',
      arranged_from: output.arranged_from ?? [],
    })
  }),

  http.patch(`${base}/outputs/:id`, async ({ params, request }) => {
    const output = state.outputs.find((o) => o.id === params['id'])
    if (!output) return problem(404, 'Output not found')
    const { name } = (await request.json()) as { name?: string | null }
    output.name = name?.trim() || null
    return HttpResponse.json(output)
  }),

  http.delete(`${base}/outputs/:id`, ({ params }) => {
    state.outputs = state.outputs.filter((o) => o.id !== params['id'])
    return new HttpResponse(null, { status: 204 })
  }),

  http.get(`${base}/outputs/:id/model.3mf`, ({ params }) => {
    const output = state.outputs.find((o) => o.id === params['id'])
    if (!output) return problem(404, 'Output not found')
    // A 3MF is a zip; the mock serves a stub so the download path is exercised.
    return HttpResponse.arrayBuffer(new Uint8Array([0x50, 0x4b, 0x03, 0x04]).buffer, {
      headers: {
        'Content-Type': 'model/3mf',
        'Content-Disposition': `attachment; filename="${output.slug}-${output.id}.3mf"`,
      },
    })
  }),

  // #10194: the project for a printer is made as an operation; the mock answers the
  // finished file at once.
  http.post(`${base}/print/outputs/:id/printer-export`, ({ params }) => {
    const output = state.outputs.find((o) => o.id === params['id'])
    if (!output) return problem(404, 'Output not found')
    const sha256 = 'e'.repeat(64)
    return HttpResponse.json({
      name: `${output.slug}-${output.id}-printer.3mf`,
      url: `${base}/print/outputs/${output.id}/printer-exports/${sha256}/printer.3mf`,
      size: 4,
      sha256,
    })
  }),

  // #10164: the project for a printer; the mock serves the same stub under its own name.
  http.get(`${base}/print/outputs/:id/printer-exports/:sha256/printer.3mf`, ({ params }) => {
    const output = state.outputs.find((o) => o.id === params['id'])
    if (!output) return problem(404, 'Output not found')
    return HttpResponse.arrayBuffer(new Uint8Array([0x50, 0x4b, 0x03, 0x04]).buffer, {
      headers: {
        'Content-Type': 'model/3mf',
        'Content-Disposition': `attachment; filename="${output.slug}-${output.id}-printer.3mf"`,
      },
    })
  }),

  http.get(`${base}/outputs/:id/preview.glb`, ({ params }) => {
    const output = state.outputs.find((o) => o.id === params['id'])
    if (!output) return problem(404, 'Output not found')
    const [x, y, z] = output.bbox_mm.size
    const glb = keychainGlb(output.colors ?? ['#9AA4B2'], { x, y, z })
    return HttpResponse.arrayBuffer(glb.buffer.slice(0) as ArrayBuffer, {
      headers: { 'Content-Type': 'model/gltf-binary' },
    })
  }),

  // #308 — the prints API, filtered and paged as `api/print_history.py` does.
  http.get(`${base}/prints`, ({ request }) => {
    if (!printsListByCore && request.headers.get(RECORDS_ONLY_HEADER) === '1') {
      return problem(404, 'Not Found', "this list reads Bambuddy's archives")
    }
    const query = new URL(request.url).searchParams
    const limit = Number(query.get('limit') ?? 50)
    const cursor = query.get('cursor')
    if (!Number.isInteger(limit) || limit < 1 || limit > 100 || (cursor !== null && !/^[1-9][0-9]*$/.test(cursor))) {
      return problem(422, 'Unprocessable Content', 'the request did not match the expected shape')
    }
    if (query.has('slug') && query.has('library_file_id')) {
      return problem(422, 'Unprocessable Content', "a print is of a template's output or of a library file: filter by one")
    }
    const matches = fixtures.prints.filter((print) => printMatches(print, query))
    const after = cursor === null ? matches : matches.filter((print) => print.archive_id < Number(cursor))
    const items = after.slice(0, limit).map(printSummary)
    const last = items.at(-1)
    return HttpResponse.json({
      items,
      next_cursor: after.length > limit && last ? String(last.archive_id) : null,
    } satisfies PrintPage)
  }),

  http.get(`${base}/prints/:archiveId`, ({ params, request }) => {
    const print = fixtures.prints.find((p) => String(p.archive_id) === params['archiveId'])
    if (!print) return problem(404, 'Not Found', `archive ${String(params['archiveId'])} is not a print of any ScadBuddy output`)
    const wantsPrinter = ['1', 'true'].includes(new URL(request.url).searchParams.get('printer_media') ?? '')
    const pulled = state.pulledTimelapses.get(print.archive_id)
    const remote = (fixtures.printerFiles[print.archive_id] ?? []).filter((file) => file.name !== pulled)
    const added = attachmentsOf(print.archive_id)
    const media = added.length > 0 ? { ...print.media, attachments: [...print.media.attachments, ...added] } : print.media
    return HttpResponse.json({
      ...print,
      attachment_count: print.attachment_count + added.length,
      has_timelapse: print.has_timelapse || pulled !== undefined,
      media:
        pulled === undefined
          ? media
          : {
              ...media,
              timelapse: {
                url: `/api/v1/prints/${print.archive_id}/timelapse`,
                poster_url: `/api/v1/prints/${print.archive_id}/timelapse/frames/0`,
                frames_url: `/api/v1/prints/${print.archive_id}/timelapse/frames`,
                // Its own container's extension, as `_video_suffix` gives it (#3107).
                filename: `print-${print.archive_id}-timelapse${/\.[a-z0-9]{1,8}$/i.exec(pulled)?.[0].toLowerCase() ?? '.mp4'}`,
              },
            },
      printer_media:
        wantsPrinter && print.status !== 'deleted_in_bambuddy'
          ? { archive_id: print.archive_id, printer_id: print.printer_id, local_timelapse: null, remote_files: remote, warnings: [] }
          : null,
    } satisfies PrintDetail)
  }),

  // #311 — "Pull timelapse from printer": `timelapse/select`, 404 for a name the printer lacks.
  http.post(`${base}/prints/:archiveId/timelapse/pull`, async ({ params, request }) => {
    const print = fixtures.prints.find((p) => String(p.archive_id) === params['archiveId'])
    if (!print) return problem(404, 'Not Found', `archive ${String(params['archiveId'])} is not a print of any ScadBuddy output`)
    if (print.status === 'deleted_in_bambuddy') {
      return problem(409, 'Conflict', `archive ${print.archive_id} was deleted in Bambuddy, so no timelapse can be attached to it`)
    }
    const { filename } = (await request.json()) as { filename: string }
    if (!(fixtures.printerFiles[print.archive_id] ?? []).some((file) => file.name === filename)) {
      return problem(404, 'Not Found', `Bambuddy has no such resource when asked to attach a timelapse: Timelapse '${filename}' not found on printer`)
    }
    state.pulledTimelapses.set(print.archive_id, filename)
    return new HttpResponse(null, { status: 204 })
  }),

  // #2360 — the timelapse's stills and probe, read after the detail; #2512 — each a JPEG by URL.
  http.get(`${base}/prints/:archiveId/timelapse/frames`, ({ params }) => {
    const id = Number(params['archiveId'])
    const print = fixtures.prints.find((p) => p.archive_id === id)
    if (!print || (print.media.timelapse === null && !state.pulledTimelapses.has(id))) {
      return problem(404, 'Not Found', `print ${String(params['archiveId'])} has no timelapse`)
    }
    return HttpResponse.json(fixtures.timelapseFrames[id] ?? ({ info: null, frames: [] } satisfies TimelapseFrames))
  }),
  http.get(`${base}/prints/:archiveId/timelapse/frames/:index`, ({ params }) => {
    const frames = fixtures.timelapseFrames[Number(params['archiveId'])]?.frames ?? []
    if (Number(params['index']) >= frames.length) return problem(404, 'Not Found', 'the timelapse has no such still')
    return HttpResponse.arrayBuffer(mediaBytes('', '', 'image'), { headers: { 'Content-Type': 'image/png' } })
  }),

  // #307 — the timelapse, with Range as Bambuddy's FileResponse answers it.
  http.get(`${base}/prints/:archiveId/timelapse`, ({ params, request }) => {
    const id = Number(params['archiveId'])
    const print = fixtures.prints.find((p) => p.archive_id === id)
    if (!print || (print.media.timelapse === null && !state.pulledTimelapses.has(id))) {
      return problem(404, 'Not Found', `archive ${String(params['archiveId'])} has no timelapse`)
    }
    if (hasFootage()) return footageFile(request)
    const bytes = new Uint8Array(mediaBytes('', '', 'video'))
    const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.get('Range') ?? '')
    if (!range) {
      return HttpResponse.arrayBuffer(bytes.buffer, {
        headers: { 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes' },
      })
    }
    const start = Number(range[1])
    const end = Math.min(range[2] ? Number(range[2]) : bytes.length - 1, bytes.length - 1)
    if (start >= bytes.length) {
      return new HttpResponse(null, { status: 416, headers: { 'Content-Range': `bytes */${bytes.length}` } })
    }
    return HttpResponse.arrayBuffer(bytes.slice(start, end + 1).buffer, {
      status: 206,
      headers: {
        'Content-Type': 'video/mp4',
        'Accept-Ranges': 'bytes',
        'Content-Range': `bytes ${start}-${end}/${bytes.length}`,
      },
    })
  }),

  // #307 — the sliced file and slicer project Bambuddy kept.
  ...['files/sliced', 'files/source'].map((path) =>
    http.get(`${base}/prints/:archiveId/${path}`, ({ params }) => {
      if (!fixtures.prints.some((p) => String(p.archive_id) === params['archiveId'])) {
        return problem(404, 'Not Found', `archive ${String(params['archiveId'])} is not a print of any ScadBuddy output`)
      }
      return HttpResponse.arrayBuffer(new Uint8Array([0x50, 0x4b, 0x03, 0x04]).buffer, {
        headers: { 'Content-Type': 'application/octet-stream' },
      })
    }),
  ),

  ...['thumbnail', 'photos/:name', 'plates/:index/thumbnail'].map((path) =>
    http.get(`${base}/prints/:archiveId/${path}`, ({ params }) => {
      if (!fixtures.prints.some((p) => String(p.archive_id) === params['archiveId'])) {
        return problem(404, 'Not Found', `archive ${String(params['archiveId'])} is not a print of any ScadBuddy output`)
      }
      return path === 'photos/:name'
        ? HttpResponse.arrayBuffer(mediaBytes('', '', 'image'), { headers: { 'Content-Type': 'image/png' } })
        : pictureResponse()
    }),
  ),

  // #83 — every ScadBuddy render is one plate; a test overrides this for a multi-plate 3MF.
  http.get(`${base}/outputs/:id/plates`, ({ params }) => {
    if (!state.outputs.some((o) => o.id === params['id'])) return problem(404, 'Output not found')
    return HttpResponse.json([{ index: 1, has_thumbnail: true }] satisfies OutputPlate[])
  }),

  // Multipart with a `file` part, at /thumbnail — not a raw PNG body at /thumbnail.png.
  http.put(`${base}/outputs/:id/thumbnail`, async ({ params, request }) => {
    const form = await request.formData()
    if (!form.get('file')) return problem(422, 'Missing file')
    state.outputs = state.outputs.map((o) =>
      // A new file each upload, as the server's `thumbnail_version` (#4841).
      o.id === params['id'] ? { ...o, has_thumbnail: true, thumbnail_version: crypto.randomUUID() } : o,
    )
    return new HttpResponse(null, { status: 204 })
  }),

  http.post(`${base}/outputs/:id/send`, async ({ params }) => {
    const id = String(params['id'])
    const output = state.outputs.find((o) => o.id === id)
    if (!output) return problem(404, 'Output not found')
    if (!state.settings.has_api_key) {
      return problem(409, 'Bambuddy is not connected', 'Add an API key on the settings page.')
    }
    await delay(250)
    // #312: the send bar only uploads; nothing is queued, so no queue or run id is set.
    const known = new Set((output.library_files ?? []).map((copy) => copy.id))
    const libraryFileId = copyIn(output, null)
    const result: SendResult = {
      library_file_id: libraryFileId,
      created: !known.has(libraryFileId),
      filename: `${output.slug}-${output.name ?? output.id}.3mf`,
      bambuddy_url: `${state.settings.bambuddy_url}/library`,
      edit_url: state.settings.public_url
        ? `${state.settings.public_url.replace(/\/$/, '')}${editPath(id)}`
        : null,
    }
    return HttpResponse.json(result)
  }),

  // --- spec 2026-09-27: the spool-first print dialog ------------------------------

  /**
   * One read for the whole dialog. `printer_id` narrows it to that printer; without one
   * the server opens on the model's remembered printer, as it does here.
   */
  http.get(`${base}/print/outputs/:id/choices`, ({ params, request }) => {
    const output = state.outputs.find((o) => o.id === params['id'])
    if (!output) return problem(404, 'Output not found')
    const slug = output.slug
    const remembered = state.modelChoices[slug] ?? NO_MODEL_CHOICES
    const asked = new URL(request.url).searchParams.get('printer_id')
    const printerId =
      asked !== null ? Number(asked) : (remembered.printer_id ?? choicesView.printer_id ?? null)
    const printerName =
      (choicesView.printers ?? []).find((printer) => printer.id === printerId)?.name ?? null
    const bed = state.printerBedTypes[String(printerId)]
    return HttpResponse.json({
      ...choicesView,
      printer_id: printerId,
      ...(bed ? { bed_type: bed } : {}),
      filaments: { ...choicesView.filaments, printer_id: printerId, printer_name: printerName },
      model_choices: remembered,
    } satisfies ChoicesView)
  }),

  /**
   * #5153 — the backend keeps the plate on the registry printer only. A Bambuddy id no
   * registry printer links is 404, and its forget is a no-op 200 that names no printer.
   * A numeric id past `BAMBUDDY_ID_MAX` is 404, forget or not (leading zeros count for
   * nothing, as the backend's `int()`). A registry id the registry does not hold is 404,
   * forget or not. The key here stays
   * the Bambuddy id where the registry printer has one, as the choices read looks it up.
   */
  http.put(`${base}/print/printers/:id/bed-type`, async ({ params, request }) => {
    const asked = String(params['id'])
    const body = (await request.json()) as { bed_type: string | null }
    const bambuddyId = /^\d+$/.test(asked) ? Number(asked) : null
    // As `printer_keys(..., forget=False)`: an id past the backend's integer column is no
    // printer, forget or not (and past 2^53 `Number` would not keep it exact).
    if (bambuddyId !== null && (asked.replace(/^0+/, '').length > 10 || bambuddyId > BAMBUDDY_ID_MAX)) {
      return problem(404, 'Not Found', `no printer ${asked}`)
    }
    const row = printersState().find((printer) =>
      bambuddyId === null ? printer.id === asked : printer.bambuddy_printer_id === bambuddyId,
    )
    if (!row) {
      if (bambuddyId !== null && body.bed_type === null) {
        return HttpResponse.json({ printer_id: bambuddyId, printer: null, bed_type: null })
      }
      return problem(404, 'Not Found', `no printer ${asked}`)
    }
    const linked = row.bambuddy_printer_id ?? null
    const key = linked === null ? row.id : String(linked)
    if (body.bed_type === null) delete state.printerBedTypes[key]
    else state.printerBedTypes[key] = body.bed_type
    return HttpResponse.json({ printer_id: linked, printer: row.id, bed_type: state.printerBedTypes[key] ?? null })
  }),

  http.put(`${base}/print/models/:slug/choices`, async ({ params, request }) => {
    const slug = String(params['slug'])
    const body = (await request.json()) as ModelPrintChoices
    // Forget only an all-default body, as the backend does: a remembered nozzle, tier or
    // process with no printer and no plan is still kept.
    if (isNoModelChoices(body)) delete state.modelChoices[slug]
    else state.modelChoices[slug] = { ...NO_MODEL_CHOICES, ...body }
    return HttpResponse.json(state.modelChoices[slug] ?? NO_MODEL_CHOICES)
  }),

  /**
   * #87 — the aggregation the picker reads. `printer_id` scopes it: the server reports
   * `loaded` against that printer, so without one a spool in the other machine would
   * look local. The recorded estate is in `fixtures.filamentOptions`.
   */
  http.get(`${base}/print/outputs/:id/filaments`, ({ params, request }) => {
    const output = state.outputs.find((o) => o.id === params['id'])
    if (!output) return problem(404, 'Output not found')
    const search = new URL(request.url).searchParams
    const printerId = search.get('printer_id')
    // #78 — no printer, no hardware to read.
    const hardware = printerId === null ? { nozzles: [] } : {}
    // #480 — like the server, each plate uses only some of the slots (`setMockPlateSlots`;
    // unset, plate N uses slot N, so plate 1 has only slot 1), and `all_plates` answers
    // with the union of every plate's slots: an all-plates read differs from a plate-1
    // read. This filters the shared `fixtures.filamentOptions` for every caller, not just
    // the plate-2+/all-plates tests that motivate it — it stays safe only because
    // useFilamentPlan.ts's shortcut for plate 1 alone (or no plate) seeds it from the
    // bulk `choices.filaments` payload instead of ever hitting this route. That
    // assumption is pinned by PrintPicker.test.tsx's "never GETs /filaments for plate 1
    // without all plates" (#525 finding 3) — if it ever removes the shortcut, that test
    // fails here instead of every other test's single-plate fixture silently losing slots.
    const rawPlateId = Number(search.get('plate_id') ?? 1)
    const plateId = Number.isFinite(rawPlateId) ? Math.max(1, rawPlateId) : 1
    const every = fixtures.filamentOptions.slots ?? []
    // #3652 — several plates answer with the union of their own slots.
    const plateIds = search.getAll('plate_ids').map(Number)
    const used = new Set(
      (plateIds.length > 0 ? plateIds : [plateId]).flatMap((plate) =>
        slotsOfPlate(output.id, plate),
      ),
    )
    const slots =
      search.get('all_plates') === 'true' ? every : every.filter((slot) => used.has(slot.slot_id))
    return HttpResponse.json({
      ...fixtures.filamentOptions,
      ...hardware,
      slots,
      suggested: (fixtures.filamentOptions.suggested ?? []).filter((choice) =>
        slots.some((slot) => slot.slot_id === choice.slot_id),
      ),
      // The server recomputes warnings for the slots it answers with, so a warning
      // never names a slot that isn't there; one about no slot in particular stays.
      warnings: (fixtures.filamentOptions.warnings ?? []).filter(
        (warning) =>
          warning.slot_id === null ||
          warning.slot_id === undefined ||
          slots.some((slot) => slot.slot_id === warning.slot_id),
      ),
      library_file_id:
        output.library_files?.[0]?.id ?? fixtures.filamentOptions.library_file_id,
      printer_id: printerId === null ? null : Number(printerId),
    } satisfies FilamentOptions)
  }),

  /**
   * spec 2026-09-27 §4 — the spool-first run. No pipeline: the server resolves every
   * preset from `choices` and the spool plan, then slices and queues. A request without
   * `choices` is the old pipeline shape, which the backend answers with a 422.
   */
  http.post(`${base}/print/outputs/:id/run`, async ({ params, request }) => {
    const output = state.outputs.find((o) => o.id === params['id'])
    if (!output) return problem(404, 'Output not found')
    const body = (await request.json()) as Partial<PrintRunRequest>
    if (!body.choices) return problem(422, 'Unprocessable Content', 'choices: Field required')
    const sizes = new Set(body.choices.nozzles.map((nozzle) => nozzle.size))
    if (sizes.size > 1) {
      return problem(
        422,
        'Unprocessable Content',
        "The two nozzles are different sizes. Bambuddy can't slice mixed nozzle sizes yet.",
      )
    }
    // Resolved as the server does (#124): an omitted `copies` is the remembered quantity,
    // global → the printer the run names → this model, else 1.
    // #5167 — the per-printer options are keyed by the registry id.
    const scopePrinter =
      body.printer ??
      (body.printer_id != null
        ? printersState().find((row) => row.bambuddy_printer_id === body.printer_id)?.id
        : state.printOptions.default_printer) ??
      null
    const copies =
      body.copies ??
      resolveOptions(
        state.printOptions.global_options,
        scopePrinter === null ? undefined : state.printOptions.printers?.[scopePrinter],
        state.printOptions.models?.[output.slug],
      ).quantity ??
      1
    // #79 — the project's own library folder replaces the one from Settings for this
    // send, which is what puts the file on Bambuddy's project page.
    // #3651 — a library folder in place of a project is used as it is, under no project.
    const projectId = body.folder_id != null ? null : (body.project_id ?? state.settings.last_project_id ?? null)
    const folderId =
      body.folder_id ??
      (projectId === null ? null : (state.projects.find((project) => project.id === projectId)?.folder_id ?? null))
    touchDestination(projectId, body.folder_id ?? null)
    const libraryFileId = copyIn(output, folderId)
    const queueItemIds = [nextNumber()]
    state.outputs = state.outputs.map((o) =>
      o.id === output.id
        ? { ...o, queue_item_id: queueItemIds[0] }
        : o,
    )
    await delay(200)
    // High Flow is sliced as High Flow (#484), so a run warns of nothing about it.
    const warnings: PrintRunResult['warnings'] = []
    const result = {
      route: 'slice_queue',
      path: 'bambuddy',
      library_file_id: libraryFileId,
      printer_id: body.printer_id ?? null,
      slice_job_id: nextNumber(),
      sliced_library_file_id: nextNumber(),
      queue_item_ids: queueItemIds,
      copies,
      warnings,
      project_id: projectId,
      folder_id: folderId,
      bambuddy_url: `${state.settings.bambuddy_url}/queue`,
      rack_picks:
        body.rack_algorithm === 'bambuddy' && body.rack_position == null
          ? []
          : mockRackPicks(body.rack_position ?? null, [body.plate_id ?? 1]),
      lan_awaiting_clear: false,
      lan_clear_said: false,
      lan_awaiting_supports: false,
      // #5627 — the settings per slot the copy was laid out with, for the print record.
      part_settings: body.part_settings ?? null,
    } satisfies PrintRunResult
    // #470: the server answers 202 with a run. This one has already finished, so the
    // client reads its result without polling; GET /print/runs/:id answers it too.
    const now = new Date().toISOString()
    const run: PrintRun = {
      id: `run-${nextNumber()}`,
      subject: `output:${output.id}`,
      output_id: output.id,
      status: 'succeeded',
      created_at: now,
      finished_at: now,
      result,
      error: null,
      may_have_queued: false,
      repeated: false,
    }
    state.printRuns.set(run.id, run)
    return HttpResponse.json(run, { status: 202 })
  }),

  // #11777 — the runs with prints still to start, as `api/printing.py` `get_waiting_prints`.
  http.get(`${base}/print/runs/waiting`, () =>
    HttpResponse.json(
      [...state.printRuns.values()].flatMap((run): WaitingPrint[] => {
        const result = run.result
        if (run.status !== 'succeeded' || result?.path !== 'native' || !result.lan_waiting?.length || result.lan_stopped) return []
        const output = state.outputs.find((o) => o.id === run.output_id)
        const file = /^library:(\d+)$/.exec(run.subject)
        return [
          {
            control: {
              run_id: run.id,
              waiting: result.lan_waiting.length,
              awaiting_clear: result.lan_awaiting_clear ?? false,
              queued: result.lan_queued != null,
              queued_for_print: result.lan_queued?.job != null,
              printer_idle: false,
              waiting_for_trays: false,
              awaiting_spools: result.lan_awaiting_spools ?? [],
              awaiting_supports: result.lan_awaiting_supports ?? false,
              clear_said: result.lan_clear_said ?? false,
            },
            name: output?.name ?? null,
            output_id: file ? null : run.output_id,
            library_file_id: file ? Number(file[1]) : null,
            slug: output?.slug ?? null,
            picture: null,
            printer: run.printer ?? null,
            printer_name: null,
            created_at: run.created_at,
          },
        ]
      }),
    ),
  ),

  http.get(`${base}/print/runs/:id`, ({ params }) => {
    const run = state.printRuns.get(String(params['id']))
    return run ? HttpResponse.json(run) : problem(404, 'Not Found', `there is no print run ${params['id']}`)
  }),

  // #4942, #4939 — a native run's prints still to start, as `api/printing.py` answers:
  // 202, and the change recorded as its sequence would record it. A plate-cleared answers
  // the run with the clear recorded (#9155, `lan_clear_said`); a supports-confirmed, the run
  // no longer held for its supports (#10167); a stop, the run as read.
  http.post(`${base}/print/runs/:id/:action`, ({ params }) => {
    const action = String(params['action'])
    if (action !== 'stop' && action !== 'plate-cleared' && action !== 'supports-confirmed') return undefined
    const run = state.printRuns.get(String(params['id']))
    if (!run) return problem(404, 'Not Found', `there is no print run ${params['id']}`)
    const result = run.result
    if (run.status !== 'succeeded' || result?.path !== 'native' || !result.lan_waiting?.length || result.lan_stopped) {
      return problem(409, 'Conflict', 'This run has no prints still to start: it started every one, or they were stopped.')
    }
    if (action === 'plate-cleared' && !result.lan_awaiting_clear) {
      return problem(409, 'Conflict', 'This run is not waiting for the plate to be cleared.')
    }
    if (action === 'supports-confirmed' && !result.lan_awaiting_supports) {
      return problem(409, 'Conflict', 'This run is not waiting to be told it may print without supports.')
    }
    const next =
      action === 'stop'
        ? { ...result, lan_awaiting_clear: false, lan_awaiting_supports: false, lan_stopped: { stage: 'cancelled' as const, message: 'The run was stopped, so the plates still to print were not started.' } }
        : action === 'supports-confirmed'
          ? { ...result, lan_awaiting_supports: false }
          : { ...result, lan_awaiting_clear: false, lan_clear_said: true }
    const recorded = { ...run, result: next }
    state.printRuns.set(run.id, recorded)
    return HttpResponse.json(action === 'stop' ? run : recorded, { status: 202 })
  }),

  /**
   * #755 — the check before Print. The run checks no mounted nozzle (#768), so it
   * refuses nothing here; a test that needs a verdict answers this route itself.
   */
  http.post(`${base}/print/outputs/:id/check`, async ({ params, request }) => {
    if (!state.outputs.some((o) => o.id === params['id'])) return problem(404, 'Output not found')
    // #836 — the mock H2C's rack preview, so the dialog's rack step can be exercised.
    const body = (await request.json()) as PrintRunRequest
    // #5627 — the process's own part settings, which "Settings for this colour" opens on,
    // only for a check that asks for them.
    const asked = new URL(request.url).searchParams.get('process_values') === 'true'
    const rack = mockRackCheck(body.rack_position ?? null)
    // #7143 — the block: a loaded tray no spool is linked to refuses the run.
    const unknownTrays = unknownTrayRefs()
    // Each of these holds the start alone (#11630), so the background slice still runs.
    const errors = [...(rack.errors ?? []), ...unknownTrays.map((tray) => `Printer has an unknown spool in ${tray.slot}: link it on the Filament page first.`)]
    return HttpResponse.json({
      ...rack,
      errors,
      start_errors: errors,
      ...(unknownTrays.length > 0 ? { unknown_trays: unknownTrays } : {}),
      process_part_settings: asked ? MOCK_PROCESS_PARTS : null,
      ...mockFilamentValues(asked, body),
      ...(body.repair_mesh === true ? { mesh_repair: MOCK_MESH_REPAIR } : {}),
      // #6758 — the prime tower judged before the slice.
      prime_tower: mockTowerCheck(body),
    })
  }),

  // --- #79 projects -----------------------------------------------------------------

  http.get(`${base}/print/projects`, () =>
    HttpResponse.json({
      projects: state.projects,
      folders: state.folders,
      last_project_id: state.settings.last_project_id ?? null,
      sort: state.settings.destination_sort ?? 'touched',
    } satisfies ProjectChoices),
  ),


  http.post(`${base}/print/projects`, async ({ request }) => {
    const body = (await request.json()) as ProjectRequest
    const linked =
      body.project_id === undefined || body.project_id === null
        ? undefined
        : state.projects.find((project) => project.id === body.project_id)
    if (body.project_id !== undefined && body.project_id !== null && !linked) {
      return problem(404, 'Not Found', `no project ${body.project_id}`)
    }
    // #930 — the backend's own refusals for a parent it would otherwise drop.
    if (linked && body.parent_id != null) {
      return problem(400, 'Bad Request', 'parent_id applies only to a new project, not a linked one')
    }
    if (!linked && !body.name) {
      return problem(400, 'Bad Request', 'a new project needs a name')
    }
    if (body.parent_id != null && body.folder_id != null) {
      return problem(400, 'Bad Request', 'parent_id cannot be combined with folder_id')
    }
    const base_ = linked ?? {
      id: nextNumber(),
      name: body.name ?? '',
      description: body.description ?? null,
      colour: body.colour ?? null,
      status: 'active',
      parent_id: body.parent_id ?? null,
      archive_count: 0,
      queue_count: 0,
      folder_id: null,
      folder_name: null,
    }
    // Creating a project creates its library folder, and linking one that has none
    // creates it too — a project with no folder lists no files on Bambuddy's own page.
    const saved: ProjectView = {
      ...base_,
      folder_id: base_.folder_id ?? nextNumber(),
      folder_name: base_.folder_name ?? base_.name,
    }
    state.projects = [saved, ...state.projects.filter((project) => project.id !== saved.id)]
    await delay(150)
    return HttpResponse.json(saved)
  }),

  // #1660 — the project each model was last filed into, per preset.
  http.get(`${base}/print/models/:slug/projects`, ({ params }) =>
    HttpResponse.json(mockModelProjects(String(params['slug']))),
  ),

  http.put(`${base}/print/models/:slug/project`, async ({ params, request }) => {
    const slug = String(params['slug'])
    const body = (await request.json()) as ModelProjectPut
    const key = body.preset_id ? `${slug}/${body.preset_id}` : slug
    if (body.project_id === null || body.project_id === undefined) delete state.modelProjects[key]
    else state.modelProjects[key] = { project_id: body.project_id, preset_name: body.preset_name ?? null }
    return HttpResponse.json(mockModelProjects(slug))
  }),

  // #317 — Generate with a project files the editable 3MF in its folder, once per
  // (folder, target): the same project again answers with the file already there.
  http.post(`${base}/outputs/:id/project-file`, async ({ params, request }) => {
    const output = state.outputs.find((o) => o.id === params['id'])
    if (!output) return problem(404, 'Output not found')
    const body = (await request.json()) as { project_id?: number | null; folder_id?: number | null }
    // #3651 — into a library folder of no project, used as it is.
    if (body.folder_id != null) {
      const folder = state.folders.find((f) => f.id === body.folder_id)
      if (!folder) return problem(404, 'Not Found', `no folder ${body.folder_id}`)
      const before = output.library_files?.length ?? 0
      const libraryFileId = copyIn(output, folder.id)
      const after = state.outputs.find((o) => o.id === output.id)?.library_files?.length ?? 0
      touchDestination(null, folder.id)
      await delay(100)
      return HttpResponse.json({
        project_id: null,
        folder_id: folder.id,
        library_file_id: libraryFileId,
        filename: `${output.slug}.3mf`,
        created: after > before,
        bambuddy_url: `${state.settings.bambuddy_url}/files`,
        edit_url: null,
      } satisfies ProjectFile)
    }
    const project = state.projects.find((p) => p.id === body.project_id)
    if (!project) return problem(404, 'Not Found', `no project ${body.project_id}`)
    const folderId = project.folder_id ?? nextNumber()
    state.projects = state.projects.map((p) =>
      p.id === project.id ? { ...p, folder_id: folderId, folder_name: p.folder_name ?? p.name } : p,
    )
    const before = output.library_files?.length ?? 0
    const libraryFileId = copyIn(output, folderId)
    touchDestination(project.id, null)
    const after = state.outputs.find((o) => o.id === output.id)?.library_files?.length ?? 0
    await delay(100)
    return HttpResponse.json({
      project_id: project.id,
      folder_id: folderId,
      library_file_id: libraryFileId,
      filename: `${output.slug}.3mf`,
      created: after > before,
      bambuddy_url: `${state.settings.bambuddy_url}/projects/${project.id}`,
      edit_url: null,
    } satisfies ProjectFile)
  }),

  http.post(`${base}/print/outputs/:id/project`, async ({ params, request }) => {
    const output = state.outputs.find((o) => o.id === params['id'])
    if (!output) return problem(404, 'Output not found')
    const body = (await request.json()) as { project_id?: number | null; queue_item_ids: number[] }
    const projectId = body.project_id ?? state.settings.last_project_id ?? null
    if (projectId === null) {
      return problem(409, 'Conflict', 'this output has no project, so there is nothing to file it under')
    }
    // An archive only exists once a print has finished, so the mock reports none: the
    // caller attaches again later rather than the run pretending it already happened.
    return HttpResponse.json({
      project_id: projectId,
      queue_item_ids: body.queue_item_ids,
      archive_ids: [],
    } satisfies AttachResult)
  }),

  /**
   * #89 — following the print. Which route answers is read off what the output recorded,
   * the way the backend does it, so an output that has never been printed answers `200
   * null` rather than a 404: never printed is an answer, not a missing resource.
   */
  http.get(`${base}/print/outputs/:id/progress`, ({ params }) => {
    const output = state.outputs.find((o) => o.id === params['id'])
    if (!output) return problem(404, 'Output not found')
    if (output.queue_item_id) {
      return HttpResponse.json({
        ...fixtures.queuedSliceProgress,
        queue_item_id: output.queue_item_id,
      } satisfies PrintProgress)
    }
    return HttpResponse.json(null)
  }),

  http.get(`${base}/fonts`, () => HttpResponse.json(state.fonts)),

  http.get(`${base}/fonts/catalogue`, ({ request }) => {
    if (state.catalogueOffline) {
      return problem(503, 'Service Unavailable', 'the Google Fonts catalogue is unavailable')
    }
    const url = new URL(request.url)
    const needle = (url.searchParams.get('q') ?? '').toLowerCase()
    const category = url.searchParams.get('category') ?? ''
    const limit = Number(url.searchParams.get('limit') ?? 60)
    const matched = state.fontCatalogue
      .filter((font) => font.family.toLowerCase().includes(needle))
      .filter((font) => !category || font.category === category)
    if (needle) {
      matched.sort((a, b) => {
        const rank = (family: string) => (family.toLowerCase().startsWith(needle) ? 0 : 1)
        return rank(a.family) - rank(b.family) || (a.popularity ?? 0) - (b.popularity ?? 0)
      })
    }
    return HttpResponse.json({
      source: 'google-fonts-metadata',
      fetched_at: '2026-09-22T12:00:00Z',
      total: matched.length,
      fonts: matched.slice(0, limit),
    })
  }),

  http.post(`${base}/fonts/install`, async ({ request }) => {
    const body = (await request.json()) as { family: string }
    const row = state.fontCatalogue.find((font) => font.family === body.family)
    if (!row) return problem(404, 'Not Found', `'${body.family}' is not in the Google Fonts catalogue`)
    if (row.family === fixtures.UNINSTALLABLE_FONT) {
      return problem(502, 'Bad Gateway', `'${row.family}' could not be downloaded: gstatic said no`)
    }
    await delay(100)
    const styles = (row.variants ?? []).map((variant) =>
      variant.weight === 700 ? 'Bold' : variant.italic ? 'Italic' : 'Regular',
    )
    row.installed = true
    state.fonts = [
      ...state.fonts.filter((font) => font.family !== row.family),
      { family: row.family, styles },
    ]
    return HttpResponse.json({ family: row.family, styles, files: [], licence: 'OFL.txt' })
  }),

  http.get(`${base}/libraries`, () => HttpResponse.json(state.libraries)),

  // #1285 — a model whose includes all resolve; tests that need more override this.
  http.post(`${base}/models/:slug/dependencies`, () =>
    HttpResponse.json({
      includes: [],
      unresolved: 0,
      fonts: [],
      fonts_checked: true,
      missing_checkouts: [],
      truncated: false,
    }),
  ),

  // #93 — pins are per model: PUT clones at `ref` and pins it into this model alone.
  http.put(`${base}/models/:slug/libraries/:name`, async ({ params, request }) => {
    const slug = String(params['slug'])
    const name = String(params['name'])
    const refused = refuseBuiltin(slug)
    if (refused) return refused
    const model = state.models.find((m) => m.slug === slug)
    if (!model) return problem(404, 'Not Found', `no model named '${slug}'`)
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) {
      return problem(422, 'Unprocessable Content', `'${name}' is not a library directory name`)
    }
    const body = (await request.json()) as { url?: string | null; ref?: string | null }
    const known = state.libraries.find((entry) => entry.name === name)
    if (!known && !body.url) {
      return problem(404, 'Not Found', `'${name}' is not in the catalogue; give a url to add it`)
    }
    const url = body.url ?? known?.url ?? ''
    const ref = body.ref ?? known?.ref ?? ''
    if (!ref) return problem(422, 'Unprocessable Content', `give a ref to pin '${name}' at`)
    if (ref === fixtures.MISSING_REF) {
      return problem(502, 'Bad Gateway', `git clone failed: Remote branch ${ref} not found`)
    }
    await delay(100)
    state.seq += 1
    const pin = { name, url, ref, commit: state.seq.toString(16).padStart(40, 'c') }
    const current = model.libraries ?? []
    const libraries = current.some((row) => row.name === name)
      ? current.map((row) => (row.name === name ? pin : row))
      : [...current, pin]
    // As the backend's `pin_library`: the pin takes the place of any entry of that name.
    const invalid = (model.invalid_libraries ?? []).filter((entry) => entry.name !== name)
    const updated = { ...model, libraries, invalid_libraries: invalid }
    state.models = state.models.map((m) => (m.slug === slug ? updated : m))
    return HttpResponse.json(view(updated))
  }),

  http.delete(`${base}/models/:slug/libraries/:name`, async ({ params, request }) => {
    const slug = String(params['slug'])
    const name = String(params['name'])
    const refused = refuseBuiltin(slug)
    if (refused) return refused
    const model = state.models.find((m) => m.slug === slug)
    if (!model) return problem(404, 'Not Found', `no model named '${slug}'`)
    const current = model.libraries ?? []
    const invalid = model.invalid_libraries ?? []
    const at = new URL(request.url).searchParams.get('index')
    if (at !== null) {
      // #217 — that invalid entry alone, as the backend's `unpin_library(index=)`.
      const index = Number(at)
      if (!invalid.some((entry) => entry.index === index && entry.name === name)) {
        return problem(409, 'Conflict', `'${slug}'s entry ${index} is no longer an invalid '${name}'; nothing was removed`)
      }
      await delay(50)
      const updated = {
        ...model,
        invalid_libraries: invalid
          .filter((entry) => entry.index !== index)
          .map((entry) =>
            entry.index !== null && entry.index > index ? { ...entry, index: entry.index - 1 } : entry,
          ),
      }
      state.models = state.models.map((m) => (m.slug === slug ? updated : m))
      return HttpResponse.json(view(updated))
    }
    if (![...current, ...invalid].some((row) => row.name === name)) {
      return problem(404, 'Not Found', `'${slug}' does not declare '${name}'`)
    }
    await delay(50)
    const updated = {
      ...model,
      libraries: current.filter((row) => row.name !== name),
      invalid_libraries: invalid.filter((entry) => entry.name !== name),
    }
    state.models = state.models.map((m) => (m.slug === slug ? updated : m))
    return HttpResponse.json(view(updated))
  }),

  // #81 — the server resolves Bambuddy's code or the profile name, else the default.
  http.get(`${base}/plate`, ({ request }) =>
    HttpResponse.json(
      plateFor(new URL(request.url).searchParams.get('model')) ??
        plateFor(state.settings.default_plate ?? null) ??
        fixtures.defaultPlate,
    ),
  ),

  // The axes only: the real route also runs the send's placement, which a test that
  // needs a prime-tower refusal overrides this handler to answer with.
  http.get(`${base}/plate/fit`, ({ request }) => {
    const search = new URL(request.url).searchParams
    const plate =
      plateFor(search.get('model')) ??
      plateFor(state.settings.default_plate ?? null) ??
      fixtures.defaultPlate
    const { usable } = plate
    const limits = [
      ['X', Number(search.get('x')), usable.max_x - usable.min_x],
      ['Y', Number(search.get('y')), usable.max_y - usable.min_y],
      ['Z', Number(search.get('z')), plate.height],
    ] as const
    return HttpResponse.json({
      plate,
      overshoots: limits
        .filter(([, size, limit]) => size > limit)
        .map(([axis, size, limit]) => ({ axis, size, limit })),
      problem: null,
    } satisfies PlateFit)
  }),

  http.get(`${base}/plates`, () =>
    HttpResponse.json({
      default: plateFor(state.settings.default_plate ?? null) ?? fixtures.defaultPlate,
      plates: Object.values(fixtures.plates),
    }),
  ),

  // Takes no body: the server tests what it has stored.
  // #6106 — the read also names each registry printer's Bambuddy link, as the server's does.
  http.get(`${base}/settings/print-options`, () =>
    HttpResponse.json({
      ...state.printOptions,
      bambuddy_links: Object.fromEntries(
        printersState().flatMap((row) =>
          row.bambuddy_printer_id == null ? [] : [[row.id, row.bambuddy_printer_id]],
        ),
      ),
    }),
  ),

  // Mirrors the server: one scope is replaced wholesale, and an all-unset overlay
  // removes it rather than storing an empty object.
  http.put(`${base}/settings/print-options`, async ({ request }) => {
    const body = (await request.json()) as PrintOptionsUpdate
    const options = body.options as PrintOptions
    const empty = Object.values(options).every((value) => value === null || value === undefined)
    if (body.scope === 'global') {
      state.printOptions.global_options = empty ? {} : options
    } else {
      const map = body.scope === 'printer' ? state.printOptions.printers : state.printOptions.models
      if (!map || !body.key) return problem(422, 'Unprocessable', 'the scope needs a key')
      // #1754: a model's id (`MODEL_ID_PATTERN` in backend/scadbuddy/library/slugs.py, with
      // its MAX_SLUG_LENGTH of 100; keep the two in step), or a library file's `library:<file id>`;
      // a forget goes through for any key, as on the server.
      if (
        body.scope === 'model' &&
        !empty &&
        !/^((builtin:)?[a-z0-9][a-z0-9-]{0,99}|library:[1-9]\d*)$/.test(body.key)
      ) {
        return problem(422, 'Unprocessable', `${body.key} is neither a model nor a library file`)
      }
      // #5167 — a printer's options are kept under its registry id; a Bambuddy id names
      // the row that links it.
      const key =
        body.scope === 'printer' && /^\d+$/.test(body.key)
          ? printersState().find((row) => row.bambuddy_printer_id === Number(body.key))?.id
          : body.key
      if (key === undefined) {
        if (!empty) return problem(404, 'Not Found', `no printer ${body.key}`)
      } else if (empty) delete map[key]
      else map[key] = options
    }
    // Shaped like the real response, which is declared `response_model=PrintOptionsView`
    // and so cannot carry `printer_id` however much the server-side object holds. Reusing
    // the GET's object here would let a component that reads `printer_id` off a PUT
    // result pass in tests and break in the browser.
    const { defaults, global_options, printers, models } = state.printOptions
    return HttpResponse.json({ defaults, global_options, printers, models })
  }),

  http.get(`${base}/settings/targets`, () => {
    if (!state.settings.bambuddy_url) return problem(409, 'Conflict', 'no Bambuddy URL is configured')
    return HttpResponse.json(fixtures.targets)
  }),

  http.post(`${base}/settings/register-sidebar`, async () => {
    await delay(200)
    const created = state.sidebarLinkId === 0
    if (created) state.sidebarLinkId = 3
    return HttpResponse.json({
      id: state.sidebarLinkId,
      name: 'ScadBuddy',
      url: state.settings.public_url ?? '',
      icon: 'shapes',
      open_in_new_tab: false,
      created,
      embed_path: `/external/${state.sidebarLinkId}`,
    })
  }),
]
