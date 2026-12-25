import { useEffect, useState } from 'react'
import type { FileSettings, PartSettings, PartSettingsMap, PrintCheck, PrintRunRequest, SlotProcessValues } from '../api/types'
import { sourceApi, sourceKey, type PrintSource } from './printSource'
import { ANALYSIS_DEBOUNCE_MS } from './useAnalysis'
import { useAsync } from './useAsync'
import { useDebouncedFor } from './useDebounced'
import { useLatest } from './useLatest'

interface Answer {
  source: string | undefined
  request: string
  /** #5627 — the check asked for the process's part settings. */
  processValues: boolean
  verdict: PrintCheck
}

export interface PrintCheckState {
  /** The newest verdict for this source; it stays on screen while a re-check reads. */
  verdict: PrintCheck | null
  /** Whether `verdict` answers the request as it stands now, not an earlier one. */
  current: boolean
  /** The request as it stands now, serialised once: a key for what was asked, or `null`. */
  request: string | null
  error: Error | undefined
  /** A check is being read, a repeated one of the same choices too (#11630). */
  reading: boolean
  /** Read the verdict again, as after a failed read. */
  reload: () => void
  /**
   * #5627 — a check of this source read the process's part settings for the choices as
   * they stand now. Only the request's own `part_settings` and `process_overrides` may
   * differ: they do not change the process's values or the filament presets' (#9992), a
   * field typed in must stay enabled, and a value typed in "Slicer settings" is compared
   * with the values already read: the filament values are what the slice takes when the
   * request's own `process_overrides` set no key (#10069). A later check that
   * failed does not drop them (#5686); another process's values are never used. It is
   * also true for an answer that asked and got no values (`process_part_settings: null`),
   * so the controls turn on, empty; the next check asks again for that case (#5698).
   */
  processValuesRead: boolean
  /** #5627 — the process's part settings, only while `processValuesRead`; else `null`. */
  processPartSettings: PartSettings | null
  /**
   * #5627, #5626, #9992 — per slot a template or the slot's ScadBuddy filament preset
   * sets, the process's values, the filament's per-part values over them, then the
   * template's (`slot_part_settings`), only while `processValuesRead`; else `null`.
   */
  slotPartSettings: PartSettingsMap | null
  /** #5627 — the keys of `processPartSettings` rounded to fit a control (`process_inexact`). */
  processInexact: readonly string[]
  /**
   * #9992 — each slot's ScadBuddy filament preset and its process values, read with the
   * process's (`filament_process_values`); `null` when the slice takes none or they are not read.
   */
  filamentProcessValues: SlotProcessValues[] | null
  /** #10166 — what "Repair the mesh" changes in the file (`mesh_repair`); `null` when not asked. */
  meshRepair: NonNullable<PrintCheck['mesh_repair']> | null
  /**
   * #10166 — the file's repair is still running (`mesh_repair_pending`): the verdict has no
   * `mesh_repair` and no `prime_tower` yet, and the check is read again by itself.
   */
  meshRepairPending: boolean
  /**
   * #10194 — how long that repair's run had run when the check answered
   * (`mesh_repair_running_s`); `null` when no repair is pending.
   */
  meshRepairRunningSeconds: number | null
  /**
   * #10194 — the prime tower is still judged (`prime_tower_pending`: a large file's layout
   * outlasted the check): the verdict has no `prime_tower` yet, and the check is read again
   * by itself.
   */
  primeTowerPending: boolean
  /**
   * #11654 — what a library file's author changed (`file_settings`): what the print takes
   * and what it leaves out; `null` for a file that changed nothing and for an output.
   */
  fileSettings: FileSettings | null
  /** #9992 — the print-wide values the slice takes of those (`filament_print_wide`), or `null`. */
  filamentPrintWide: NonNullable<PrintCheck['filament_print_wide']> | null
  /** #9992 — the keys of each slot's filament values rounded to fit a control (`slot_inexact`). */
  slotInexact: Readonly<Record<string, readonly string[]>>
  /**
   * #9992 — the slice may apply filament values the check did not read
   * (`filament_values_unknown`: it covers several plates).
   */
  filamentValuesUnknown: boolean
}

/**
 * #10166, #10194 — how long after a check that answers `mesh_repair_pending` or
 * `prime_tower_pending` the next one is read.
 */
export const MESH_REPAIR_POLL_MS = 2_000

/**
 * The request without its `part_settings` and `process_overrides`: what decides the
 * process's values and the filament presets' (#9992).
 */
function processKey(request: string | null): string | null {
  if (request === null) return null
  const { part_settings: _parts, process_overrides: _overrides, ...rest } = JSON.parse(request) as PrintRunRequest
  return JSON.stringify(rest)
}

/**
 * #755, #760 — what the run would refuse for the print the dialog would send, read
 * before Print (`POST …/check`, the run's own pre-upload refusals). The choices
 * settle for as long as the analyzers' do before it is read. `request: null` reads
 * nothing. `processValues` (#5627) asks for the process's part settings too; asking
 * reads again, though the request is the same. They are asked for only until a check
 * has read them for this source and `processKey` (#5686): a settled edit of
 * `part_settings` or `process_overrides` alone does not read the presets again (#9992,
 * #10069).
 * A check that asked and got none (`process_part_settings: null`: the preset could not
 * be read, or the check refused first) does not count, so the next check asks again.
 * A dialog that stops asking
 * (it closed, it has no source, its source takes no settings per part, or its choices
 * are not loaded) drops what was read, so it reads the preset again when it asks again.
 * A check that answers `mesh_repair_pending` (#10166: the file's repair outlasted the
 * check) is read again `MESH_REPAIR_POLL_MS` later, until the repair is there, and so
 * is one that answers `prime_tower_pending` (#10194), until the tower is judged.
 */
export function usePrintCheck(
  source: PrintSource | undefined,
  request: PrintRunRequest | null,
  processValues = false,
): PrintCheckState {
  const latest = useLatest(source)
  const own = sourceKey(source)
  const wanted = request === null ? null : JSON.stringify(request)
  // Only a request that settled for this source (#10312): the last source's is never checked.
  const key = useDebouncedFor(own, wanted, ANALYSIS_DEBOUNCE_MS)
  // The newest answer to a check that asked for the process's values (#5686). Read
  // through a ref, so its arrival does not start another check.
  const [read, setRead] = useState<Answer | null>(null)
  // #5698: no values are asked for while the dialog is closed (its controls are not
  // shown), so what was read is dropped then, and the dialog reads the preset again
  // when it opens again: a preset edited in Bambuddy meanwhile is picked up. The same
  // happens while it is open, when it stops asking because the source takes no settings
  // per part (a sliced file), it has no source, or its choices are not loaded yet
  // (`PrintPicker` `takesParts`); the next check that asks reads the preset once more.
  if (!processValues && read !== null) setRead(null)
  const readNow = useLatest(read)
  const state = useAsync<Answer | null>(async () => {
    const current = latest.current
    if (key === null || !current) return null
    const known = readNow.current
    // Values the check could not read are no values: ask again, as each check did before.
    const has =
      known !== null &&
      known.source === own &&
      known.verdict.process_part_settings != null &&
      processKey(known.request) === processKey(key)
    const asks = processValues && !has
    const verdict = await sourceApi(current).check(JSON.parse(key) as PrintRunRequest, asks)
    return { source: own, request: key, processValues: asks, verdict }
  }, [own, key, processValues])

  // #10166, #10194: the answer on screen says the repair or the tower's judgement still
  // runs, so read the check again.
  const answered = state.data
  const pending =
    !state.error &&
    (answered?.verdict.mesh_repair_pending === true || answered?.verdict.prime_tower_pending === true) &&
    answered.request === key
  const { reload } = state
  useEffect(() => {
    if (!pending) return
    const timer = setTimeout(reload, MESH_REPAIR_POLL_MS)
    return () => clearTimeout(timer)
  }, [pending, answered, reload])

  // Kept across re-checks of the same source, so a change of choice does not blank the
  // verdict while the new one is on its way.
  const [kept, setKept] = useState<Answer | null>(null)
  if (state.data && state.data !== kept) setKept(state.data)
  // Only this source's: a late answer for a source left behind never replaces it.
  if (state.data?.processValues && state.data.source === own && state.data !== read) setRead(state.data)
  const answer = kept?.source === own && wanted !== null ? kept : null
  // Only for the process the choices name now: another nozzle or printer is another process.
  const values =
    read !== null && read.source === own && wanted !== null && processKey(read.request) === processKey(wanted) ? read : null
  const processRead = values !== null

  return {
    verdict: state.error ? null : (answer?.verdict ?? null),
    current: !state.error && answer?.request === wanted,
    request: wanted,
    error: state.error,
    reading: state.loading,
    reload: state.reload,
    processValuesRead: processRead,
    processPartSettings: values?.verdict.process_part_settings ?? null,
    processInexact: values?.verdict.process_inexact ?? [],
    slotPartSettings: (values?.verdict.slot_part_settings as PartSettingsMap | null | undefined) ?? null,
    filamentProcessValues: values?.verdict.filament_process_values ?? null,
    meshRepair: state.error ? null : (answer?.verdict.mesh_repair ?? null),
    meshRepairPending: !state.error && answer?.verdict.mesh_repair_pending === true,
    meshRepairRunningSeconds:
      !state.error && answer?.verdict.mesh_repair_pending === true
        ? (answer.verdict.mesh_repair_running_s ?? null)
        : null,
    primeTowerPending: !state.error && answer?.verdict.prime_tower_pending === true,
    fileSettings: state.error ? null : (answer?.verdict.file_settings ?? null),
    filamentPrintWide: values?.verdict.filament_print_wide ?? null,
    slotInexact: values?.verdict.slot_inexact ?? {},
    filamentValuesUnknown: values?.verdict.filament_values_unknown ?? false,
  }
}
