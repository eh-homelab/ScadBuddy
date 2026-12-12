import type {
  ChoicesView,
  FilamentPresetOption,
  FilamentSettings,
  NozzleChoice,
  PartSettingsMap,
  PresetRef,
  PrimeTowerChoice,
  PrintChoices,
  PrintRunRequest,
  PrintSequence,
  ProcessOverrides,
  SpoolOption,
  SupportsChoice,
} from '../api/types'
import { apiParts } from './partSettings'
import type { PrintSelection } from './usePrintChoices'

/** Both sides at 0.4 mm, standard flow: the defaults when the server names none. */
export const DEFAULT_NOZZLES: NozzleChoice[] = [
  { size: '0.4', flow: 'standard' },
  { size: '0.4', flow: 'standard' },
]

/**
 * What the dialog opens on with nothing remembered: the chosen printer's defaults, one
 * flow for both sides, High Flow when either side has a High Flow nozzle of the size
 * (#1895, #4272).
 */
export function defaultsOf(choices: ChoicesView): NozzleChoice[] {
  const defaults = choices.default_nozzles ?? []
  return defaults.length > 0 ? defaults : DEFAULT_NOZZLES
}

/** A preset's identity as one string, for a `<select>` value. */
export function refKey(ref: PresetRef): string {
  return `${ref.source}:${ref.id}`
}

/** A ScadBuddy preset's ref (`backend/scadbuddy/slicing/own_presets.py` `PREFIX`). */
function ownRef(id: string | null | undefined): boolean {
  return (id ?? '').startsWith('sb-')
}

/**
 * #10093 — each preset's label by `refKey`: its name, and its ref after the name when another
 * preset of `presets` has the same name, since two ScadBuddy presets may share one.
 */
export function presetLabels(presets: readonly FilamentPresetOption[]): Map<string, string> {
  const counts = new Map<string, number>()
  for (const row of presets) counts.set(row.name, (counts.get(row.name) ?? 0) + 1)
  return new Map(presets.map((row) => [refKey(row.ref), (counts.get(row.name) ?? 0) > 1 ? `${row.name} (${row.ref.id})` : row.name]))
}

/**
 * Whether `spool`'s own preset at `size` is a ScadBuddy preset, as the slicer takes it
 * (`backend/scadbuddy/bambuddy/resolver.py` `resolve`): `null` when the dialog cannot tell
 * without reading it. A Bambuddy-path row names its preset's ref in `slicer_filament`; a
 * native row of an SB spool names a ScadBuddy preset's ref in `slicer_filament_ref`, and a
 * server without that field names only the preset's name, which `presets` (the nozzle size's
 * filament presets the choices list) tells apart.
 */
function spoolPresetOwn(spool: SpoolOption, presets: readonly FilamentPresetOption[], size: string): boolean | null {
  if (ownRef(spool.slicer_filament)) return true
  // No SB spool: the tray's reported preset, never ScadBuddy's own.
  if (spool.sb_number == null) return false
  if (spool.slicer_filament_size && Number(spool.slicer_filament_size) !== Number(size)) return null
  // No preset for the size: the tray's, else Bambu's Generic.
  if (!spool.slicer_filament_name) return false
  if (spool.spool_id > 0 && spool.slicer_filament) return false
  // The server names a ScadBuddy preset by its ref, as two of them may share a name (#10093).
  if (spool.slicer_filament_ref !== undefined) return ownRef(spool.slicer_filament_ref)
  const named = presets.filter((row) => row.name === spool.slicer_filament_name)
  if (named.some((row) => row.ref.source === 'local' && ownRef(row.ref.id))) return true
  return named.length > 0 ? false : null
}

/**
 * #9992 — whether a slot of `plan` slices with a ScadBuddy filament preset, the only kind that
 * sets process values: the slot's chosen preset (`overrides`), else its spool's own. Told from
 * the choices alone, with no request. `true` when one does, `false` when none does, `null`
 * when a slot's preset cannot be told or no slot has a spool.
 */
export function ownPresetChosen(
  plan: readonly { slot_id: number; spool_id?: number | null }[],
  spools: readonly SpoolOption[],
  overrides: Readonly<Record<string, PresetRef>>,
  presets: readonly FilamentPresetOption[],
  size: string,
): boolean | null {
  let told = false
  let unknown = false
  for (const choice of plan) {
    const chosen = overrides[String(choice.slot_id)]
    const spool = spools.find((row) => row.spool_id === choice.spool_id)
    if (!spool) continue
    told = true
    const own = chosen ? chosen.source === 'local' && ownRef(chosen.id) : spoolPresetOwn(spool, presets, size)
    if (own === true) return true
    if (own === null) unknown = true
  }
  return !told || unknown ? null : false
}

/**
 * #9520 — `choices` as the server dumps it: each field left out takes the default of
 * `backend/scadbuddy/bambuddy/resolver.py` `PrintChoices` (`bed_type` is `DEFAULT_BED`) and
 * of `bambuddy/models.py` `NozzleChoice`, and a field those models lack is dropped. A
 * quote records its choices dumped so (`orders/quote.py` `print_setup`), and an item's
 * print compares its own dumped so.
 */
export function dumpedChoices(choices: PrintChoices): Record<string, unknown> {
  return {
    nozzles: (choices.nozzles ?? []).map((nozzle) => ({ size: nozzle.size, flow: nozzle.flow ?? 'standard' })),
    tier: choices.tier === undefined ? 'standard' : choices.tier,
    process_name: choices.process_name ?? null,
    bed_type: choices.bed_type ?? 'Textured PEI Plate',
    filament_overrides: choices.filament_overrides ?? {},
    sides: choices.sides ?? {},
  }
}

/**
 * The run request's `choices` for a selection, or null until the bed type is known:
 * what `POST /print/outputs/{id}/run` sends and the analyzers judge (#284).
 */
export function printChoicesOf(selection: PrintSelection): PrintChoices | null {
  const { nozzles, tier, processName, bedType, overrides, sides } = selection
  return bedType === null
    ? null
    : {
        nozzles,
        tier,
        process_name: processName,
        bed_type: bedType,
        filament_overrides: overrides,
        // Sent only when a side was chosen by hand (#2166), so a request is what it was.
        ...(Object.keys(sides).length > 0 ? { sides } : {}),
      }
}

/**
 * The request fields, beside the plan and the choices, that change what a run slices
 * (#2825): the print sequence, the supports (#1899), the filament profiles left on
 * (#717) and the prime tower (#3628), which the backend folds into the process overrides,
 * and the settings per slot (#5627), which go into the laid-out copy. The check, the background
 * slice and the run all send these, from here, so the slice the dialog reuses is the one
 * the run would make. `partSettings` is what `sentPartSettings` gives: `null` sends none.
 * #2998: any other process setting by key (`processOverrides`, what `sentOverrides`
 * gives), which goes over all of the above. #9179: any filament setting by key, per slot
 * (`filamentSettings`, what `sentFilamentSettings` gives), into each slot's filament file.
 */
export function sliceOverrides(
  printSequence: PrintSequence | null,
  supports: SupportsChoice | null = null,
  filamentProfiles: readonly string[] = [],
  primeTower: PrimeTowerChoice | null = null,
  partSettings: PartSettingsMap | null = null,
  processOverrides: ProcessOverrides | null = null,
  filamentSettings: FilamentSettings | null = null,
): Pick<
  PrintRunRequest,
  | 'print_sequence'
  | 'supports'
  | 'filament_profiles'
  | 'prime_tower'
  | 'part_settings'
  | 'process_overrides'
  | 'filament_settings'
> {
  return {
    ...(printSequence === null ? {} : { print_sequence: printSequence }),
    ...(supports === null ? {} : { supports }),
    ...(filamentProfiles.length === 0 ? {} : { filament_profiles: [...filamentProfiles] }),
    ...(primeTower === null ? {} : { prime_tower: primeTower }),
    ...(partSettings === null ? {} : { part_settings: apiParts(partSettings) }),
    ...(processOverrides === null ? {} : { process_overrides: processOverrides }),
    ...(filamentSettings === null ? {} : { filament_settings: filamentSettings }),
  }
}
