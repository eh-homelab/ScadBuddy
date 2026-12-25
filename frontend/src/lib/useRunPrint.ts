import type { Attributes } from '@opentelemetry/api'
import { useEffect, useRef, useState } from 'react'
import { api, ApiError, mayHaveRun, newRequestId } from '../api/client'
import type {
  ChoicesView,
  FilamentSettings,
  FilamentWarning,
  ModelPrintChoices,
  PartSettingsMap,
  PrintOptions,
  PrintRunRequest,
  RegistryRunRequest,
  PrintRunResult,
  PrintSequence,
  PrimeTowerChoice,
  ProcessOverrides,
  SupportsChoice,
  RackAlgorithm,
  SlotChoice,
  Problem,
} from '../api/types'
import { type PlateChoice, plateFields, plateKey } from './plateChoice'
import { apiParts, samePartSettings } from './partSettings'
import { rememberedOverrides, sameFilamentSettings, sameOverrides } from './processOverrides'
import { printChoicesOf, sliceOverrides } from './printChoices'
import { sourceApi, sourceKey, type PrintSource } from './printSource'
import { traceAction } from './traceAction'
import type { PrintSelection } from './usePrintChoices'

const NO_WARNINGS: FilamentWarning[] = []

/**
 * #6737 — the `warnings` extension of a failed run's problem (`problems.object_conflict`):
 * the warnings that say in plain words why the run failed. Only an entry with a kind and a
 * message is kept.
 */
export function problemWarnings(problem: Problem): FilamentWarning[] {
  const { warnings } = problem
  if (!Array.isArray(warnings)) return NO_WARNINGS
  return warnings.filter(
    (warning): warning is FilamentWarning =>
      typeof warning === 'object' &&
      warning !== null &&
      typeof (warning as FilamentWarning).kind === 'string' &&
      typeof (warning as FilamentWarning).message === 'string',
  )
}

interface RunInput {
  /** #313 — an output or a library file. */
  source: PrintSource | undefined
  choices: ChoicesView | null
  printerId: number | null
  /** #3823 — the registry printer that links `printerId`, when the registry has one. */
  registryPrinter?: string | null
  selection: PrintSelection
  plan: SlotChoice[]
  /** Whether `plan` differs from the suggestion, so it is worth remembering (#78). */
  planChanged: boolean
  /** #6218 — Bambuddy's queue waits for each slot's colour; remembered with the spools. */
  forceColourMatch?: boolean
  /**
   * #9992 — the "Apply filament process values" switch: sent as `false` only when off, and
   * remembered as `false` only when off. `null` when this print cannot choose (a sliced
   * file, or Bambuddy's slicer): nothing is sent, and what is remembered stays.
   */
  filamentProcessValues?: boolean | null
  /**
   * #10166 — the "Repair the mesh" switch: sent as `true` only when on, and remembered as
   * `true` only when on. `null` for a sliced file: nothing is sent, and what is remembered
   * stays.
   */
  repairMesh?: boolean | null
  /**
   * #11654 — the "Use the file's settings" switch: sent as `false` only when off, and
   * remembered as `false` only when off. `null` when this print has none to use (an output,
   * a sliced file): nothing is sent, and what is remembered stays.
   */
  fileSettings?: boolean | null
  /**
   * #11654 — the process the dialog opened on because the file was saved with it, still as
   * it opened: it is remembered as no choice, so the file opens on it again.
   */
  fileProcess?: string | null
  /** `null` leaves the quantity to the remembered options (#124). */
  copies: number | null
  /**
   * #79 — the Bambuddy project this print is filed under; `null` is "No project".
   * `undefined` while the project list is unknown leaves the field out, so the server
   * applies the default project (`last_project_id`) rather than an explicit "No project" (#1045).
   */
  projectId: number | null | undefined
  /** #3651 — a library folder of no project chosen instead of a project; `projectId` is then left out. */
  folderId?: number | null
  /** #88 — this print's overrides, all but `quantity`, which is `copies`. */
  options: PrintOptions
  /** #1862 — this print's sequence; `null` leaves it to the template and the process. */
  printSequence: PrintSequence | null
  /** #1899 — this print's supports; `null` (or absent) leaves them to the template and the process. */
  supports?: SupportsChoice | null
  /** #3628 — this print's prime tower; `null` (or absent) leaves it to the template and the process. */
  primeTower?: PrimeTowerChoice | null
  /** #717 — the filament profiles left on, by id. */
  filamentProfiles?: string[]
  /** #5627 — the settings per slot, as `sentPartSettings` gives them; `null` sends none. */
  partSettings?: PartSettingsMap | null
  /** #2998 — any process settings by key, as `sentOverrides` gives them; `null` sends none. */
  processOverrides?: ProcessOverrides | null
  /** #9179 — any filament settings by key per slot, as `sentFilamentSettings` gives them; `null` sends none. */
  filamentSettings?: FilamentSettings | null
  /** #836 — a hand-picked rack position, or `null` for Automatic. */
  rackPosition: number | null
  /** #836 — the rack algorithm chosen in this dialog; `null` uses the printer's remembered one. */
  rackAlgorithm: RackAlgorithm | null
  /**
   * #284 — the accepted analyzer fixes this print applies, by decision id, as the panel's
   * report names them (`accepted_changes[].decision_id`). The run checks each again and
   * refuses a stale one (409 `analyzer-fix-stale`).
   */
  acceptedFixes?: readonly string[]
  onRan: (result: PrintRunResult) => void
}

/**
 * Spec 2026-10-01 §6: what is printed, on which printer, and which plate. Every print
 * says which kind of source it was (#1231), ScadBuddy's own word; a library file's id is
 * Bambuddy's, which §6 never records, so only an output names its source.
 */
function printAttributes(source: PrintSource, body: PrintRunRequest): Attributes {
  return {
    'scadbuddy.print_source': source.kind,
    ...(source.kind === 'output' ? { 'scadbuddy.output_id': source.output.id } : {}),
    ...(typeof body.printer_id === 'number' ? { 'scadbuddy.printer_id': body.printer_id } : {}),
    'scadbuddy.plate_id': body.plate_id,
    'scadbuddy.all_plates': body.all_plates,
  }
}

const NONE: string[] = []

/**
 * The run request the dialog's choices make, without a press's `request_id`: what Print
 * sends, and what a batch print's step keeps for Queue all to send (#2672).
 */
export function printRunBody({
  printerId,
  registryPrinter = null,
  plan,
  forceColourMatch = true,
  filamentProcessValues = null,
  repairMesh = null,
  fileSettings = null,
  printChoices,
  copies,
  plate,
  projectId,
  folderId = null,
  options,
  printSequence,
  supports = null,
  primeTower = null,
  filamentProfiles = [],
  partSettings = null,
  processOverrides = null,
  filamentSettings = null,
  rackPosition,
  rackAlgorithm,
}: {
  printerId: number | null
  /** #3823 — sent as `printer`, beside `printer_id`, so a backend of either age reads it. */
  registryPrinter?: string | null
  plan: SlotChoice[]
  /** #6218 — sent as the plan's `force_colour_match`; on unless switched off. */
  forceColourMatch?: boolean
  /** #9992 — sent as `filament_process_values: false` only when `false`. */
  filamentProcessValues?: boolean | null
  /** #10166 — sent as `repair_mesh: true` only when `true`. */
  repairMesh?: boolean | null
  /** #11654 — sent as `file_settings: false` only when `false`. */
  fileSettings?: boolean | null
  printChoices: NonNullable<ReturnType<typeof printChoicesOf>>
  copies: number | null
  plate: PlateChoice
  projectId: number | null | undefined
  folderId?: number | null
  options: PrintOptions
  printSequence: PrintSequence | null
  supports?: SupportsChoice | null
  primeTower?: PrimeTowerChoice | null
  filamentProfiles?: readonly string[]
  partSettings?: PartSettingsMap | null
  processOverrides?: ProcessOverrides | null
  filamentSettings?: FilamentSettings | null
  rackPosition: number | null
  rackAlgorithm: RackAlgorithm | null
}): RegistryRunRequest {
  return {
    ...(registryPrinter ? { printer: registryPrinter } : {}),
    printer_id: printerId,
    filament_plan: { slots: plan, force_colour_match: forceColourMatch, ids: 'sb' },
    choices: printChoices,
    ...(copies === null ? {} : { copies }),
    ...plateFields(plate),
    ...(folderId !== null ? { folder_id: folderId } : projectId === undefined ? {} : { project_id: projectId }),
    options,
    ...sliceOverrides(printSequence, supports, filamentProfiles, primeTower, partSettings, processOverrides, filamentSettings),
    ...(filamentProcessValues === false ? { filament_process_values: false } : {}),
    ...(repairMesh === true ? { repair_mesh: true } : {}),
    ...(fileSettings === false ? { file_settings: false } : {}),
    rack_position: rackPosition,
    rack_algorithm: rackAlgorithm,
  }
}

/**
 * The print dialog's one write, the source's run (`POST /print/outputs/{id}/run` or
 * `POST /print/library/{file_id}/run`, #313). A 422 is the resolver
 * refusing a combination; its `detail` is `runError`, and `refused` keeps Print disabled
 * until one of the choices changes. A run whose answer never arrived is `unanswered`
 * instead (#470). `reset` clears the run for the dialog's next open.
 */
export function useRunPrint({
  source,
  choices,
  printerId,
  registryPrinter = null,
  selection,
  plan,
  planChanged,
  forceColourMatch = true,
  filamentProcessValues = null,
  repairMesh = null,
  fileSettings = null,
  fileProcess = null,
  copies,
  projectId,
  folderId = null,
  options,
  printSequence,
  supports = null,
  primeTower = null,
  filamentProfiles = NONE,
  partSettings = null,
  processOverrides = null,
  filamentSettings = null,
  rackPosition,
  rackAlgorithm,
  acceptedFixes = NONE,
  onRan,
}: RunInput) {
  const { nozzles, tier, processName, bedType, overrides, plate } = selection
  const platesKey = plateKey(plate)
  // By value: the caller builds a new array each render.
  const profilesKey = filamentProfiles.join(',')
  const supportsKey = JSON.stringify(supports)
  const towerKey = JSON.stringify(primeTower)
  const partsKey = JSON.stringify(partSettings)
  const overridesKey = JSON.stringify(processOverrides)
  const filamentKey = JSON.stringify(filamentSettings)
  const fixesKey = acceptedFixes.join(',')
  const [running, setRunning] = useState(false)
  /** A refused run, shown above Print. */
  const [runError, setRunError] = useState<string | null>(null)
  /** #6737 — the warnings a refused run's problem carries, such as the plate-named `object-conflict`. */
  const [runWarnings, setRunWarnings] = useState<FilamentWarning[]>(NO_WARNINGS)
  /** Only a 422 — these choices cannot resolve — keeps Print disabled until one changes. */
  const [refused, setRefused] = useState(false)
  const [result, setResult] = useState<PrintRunResult | null>(null)
  /**
   * #470 — a run whose answer never arrived (a proxy's timeout, a dropped connection),
   * or one that failed after it had tried to queue (`may_have_queued`): Bambuddy may
   * have queued it anyway, so the dialog says so instead of offering Print again.
   * Closing the dialog is the way back to it.
   */
  const [unanswered, setUnanswered] = useState<string | null>(null)
  /** Which `run()` may still update the dialog: bumped by each run. */
  const runAttempt = useRef(0)
  /** Stops following the current run: the dialog unmounted, or was reset. */
  const following = useRef<AbortController | null>(null)

  useEffect(() => () => following.current?.abort(), [])

  // A refused run was refused for *these* choices; any change is worth another try.
  useEffect(() => {
    setRunError(null)
    setRunWarnings(NO_WARNINGS)
    setRefused(false)
  }, [
    nozzles,
    tier,
    processName,
    bedType,
    plan,
    forceColourMatch,
    filamentProcessValues,
    fileSettings,
    overrides,
    printerId,
    platesKey,
    printSequence,
    supportsKey,
    towerKey,
    partsKey,
    overridesKey,
    filamentKey,
    profilesKey,
    rackPosition,
    rackAlgorithm,
    projectId,
    folderId,
    fixesKey,
  ])

  /**
   * #78 / spec §7 — what this model reopens on next time: the printer, the nozzles,
   * tier and process, the print sequence (#4970), the settings per slot (#5627), whether
   * the queue waits for each slot's colour (#6218), whether the filament presets' process
   * values apply (#9992), the process settings (#2998) but the
   * tower place (#6796), and the spools where they differ from the suggestion
   * (re-sending the suggestion is not a choice). Best effort, and only once the print has
   * started.
   */
  function rememberChoices() {
    const body = rememberedChoices()
    if (body && source)
      void sourceApi(source)
        .remember(body)
        .catch(() => undefined)
  }

  /**
   * #9520 — what `rememberChoices` saves, of the choices as they are now; null when they
   * are what is remembered already. A batch step stores it with the file
   * (`BatchChoice.remember`), and Queue all saves it once the file's print has started.
   */
  function rememberedChoices(): ModelPrintChoices | null {
    const last = choices?.model_choices
    // #6796: the tower place fits this file only; the next print starts from its own.
    const remembered = rememberedOverrides(processOverrides)
    // #9992: nothing remembered reads as on, so only "off" is written; a print that cannot
    // choose keeps what is remembered.
    const valuesOn = (filamentProcessValues ?? last?.filament_process_values) !== false
    // #10166: nothing remembered reads as off, so only "on" is written.
    const repairOn = (repairMesh ?? last?.repair_mesh) === true
    // #11654: nothing remembered reads as on, so only "off" is written.
    const fileOn = (fileSettings ?? last?.file_settings) !== false
    const next = {
      printer_id: printerId,
      // #5167 — the server keeps the registry printer only; with none named it keeps the
      // registry printer that links `printer_id`.
      printer: registryPrinter,
      filament_plan: planChanged ? plan : [],
      nozzles,
      tier,
      process_name: processName === fileProcess ? null : processName,
      print_sequence: printSequence,
      force_colour_match: forceColourMatch,
    }
    const before = {
      printer_id: last?.printer_id ?? null,
      printer: last?.printer ?? null,
      filament_plan: last?.filament_plan ?? [],
      nozzles: last?.nozzles ?? [],
      tier: last?.tier ?? null,
      process_name: last?.process_name ?? null,
      print_sequence: last?.print_sequence ?? null,
      // Nothing remembered reads as on (#6218), so the default alone writes nothing.
      force_colour_match: last?.force_colour_match ?? true,
    }
    // #5627: the settings per slot compared by what they set, not by key order.
    if (
      JSON.stringify(next) === JSON.stringify(before) &&
      samePartSettings(partSettings, last?.part_settings) &&
      sameOverrides(remembered, last?.process_overrides) &&
      sameFilamentSettings(filamentSettings, last?.filament_settings) &&
      valuesOn === (last?.filament_process_values !== false) &&
      repairOn === (last?.repair_mesh === true) &&
      fileOn === (last?.file_settings !== false)
    )
      return null
    if (!source) return null
    return {
      ...next,
      part_settings: apiParts(partSettings),
      process_overrides: remembered,
      // #9179: the filament settings per slot, kept per model or file as the slots are.
      filament_settings: filamentSettings,
      ...(valuesOn ? {} : { filament_process_values: false }),
      ...(repairOn ? { repair_mesh: true } : {}),
      ...(fileOn ? {} : { file_settings: false }),
    }
  }

  /**
   * #83 — the plate this printer now has on it, the fallback when it has no archives. The
   * registry id names it (#4971, #5167); a Bambuddy id the server resolves to it.
   */
  function rememberBedType() {
    const printer = registryPrinter ?? printerId
    if (printer === null || bedType === null) return
    void api.putPrinterBedType(printer, bedType).catch(() => undefined)
  }

  async function run() {
    const printChoices = printChoicesOf(selection)
    if (!source || !choices || !printChoices) return
    const attempt = ++runAttempt.current
    following.current?.abort()
    const controller = new AbortController()
    following.current = controller
    setRunning(true)
    setRunError(null)
    setRunWarnings(NO_WARNINGS)
    setRefused(false)
    try {
      const body: RegistryRunRequest = {
        ...printRunBody({
          printerId,
          registryPrinter,
          plan,
          forceColourMatch,
          filamentProcessValues,
          repairMesh,
          fileSettings,
          printChoices,
          copies,
          plate,
          projectId,
          folderId,
          options,
          printSequence,
          supports,
          primeTower,
          filamentProfiles,
          partSettings,
          processOverrides,
          filamentSettings,
          rackPosition,
          rackAlgorithm,
        }),
        // #10312: the source the choices were made for; the route refuses another's.
        choices_for: sourceKey(source),
        // Not in `printRunBody`: the run and a batch step add them (#284, #9479).
        ...(acceptedFixes.length > 0 ? { accepted_fixes: [...acceptedFixes] } : {}),
        // One per press: the same choices printed again are a new print, while
        // runPrint's own retries of this press re-attach to its run (#470).
        request_id: newRequestId(),
      }
      // The run's POST, retries included, is the action's child; the polls are not (traceAction).
      const ran = await traceAction('print', printAttributes(source, body), (within) =>
        sourceApi(source).run(body, controller.signal, within),
      )
      if (attempt !== runAttempt.current) return
      setResult(ran)
      onRan(ran)
      rememberChoices()
      rememberBedType()
    } catch (cause) {
      if (attempt !== runAttempt.current || controller.signal.aborted) return
      if (mayHaveRun(cause)) {
        setUnanswered((cause as ApiError).detail)
        return
      }
      setRunError(cause instanceof ApiError ? cause.detail : 'The print could not be started.')
      setRunWarnings(cause instanceof ApiError ? problemWarnings(cause.problem) : NO_WARNINGS)
      // Anything else (a refusal, nothing upstream took it) is worth retrying as it stands.
      setRefused(cause instanceof ApiError && cause.status === 422)
    } finally {
      if (attempt === runAttempt.current) setRunning(false)
    }
  }

  function reset() {
    following.current?.abort()
    setRunError(null)
    setRunWarnings(NO_WARNINGS)
    setRefused(false)
    setResult(null)
    setUnanswered(null)
  }

  // #9476, #9520: a batch step stores what it remembers (`rememberedChoices`) with its
  // file, and an item's print remembers the bed type.
  return { run, running, runError, runWarnings, refused, result, unanswered, reset, rememberedChoices, rememberBedType }
}
