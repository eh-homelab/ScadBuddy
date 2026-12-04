import type {
  ChoicesView,
  FilamentSettings,
  NozzleChoice,
  PartSettingsMap,
  PresetRef,
  PrimeTowerChoice,
  PrintChoices,
  PrintRunRequest,
  PrintSequence,
  ProcessOverrides,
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
