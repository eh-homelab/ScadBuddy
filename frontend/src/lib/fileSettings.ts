import type { FileSettings, FileSettingsLeftOut, ProcessOverrides, SlotNeed } from '../api/types'
import type { SettingValue } from './processOverrides'

/** #11654 — a setting the file's author changed that this print does not take, in a list of settings. */
export interface LeftOutSetting {
  key: string
  value: SettingValue
  /** Why, as a sentence. */
  note: string
  /** Whether the print may set it by hand: its value then goes out as the print's own. */
  usable: boolean
}

/**
 * #11654 — what a library file's author changed, as one list of settings shows it
 * (`SlicerSettingsEditor`): the values the print takes, and the ones it leaves out.
 */
export interface FileChanges {
  settings: Record<string, SettingValue>
  leftOut: readonly LeftOutSetting[]
}

/** What the file was made for: "a Bambu Lab A1 mini", or "another printer" when it does not say. */
function madeFor(file: FileSettings): string {
  return file.printer_model ? `a ${file.printer_model}` : 'another printer'
}

/** Why a setting is left out (`file_settings.py` `Reason`), as a sentence for its row. */
export function leftOutNote(entry: FileSettingsLeftOut, file: FileSettings): string {
  switch (entry.reason) {
    case 'printer':
      return entry.scope === 'printer'
        ? 'It is a setting of the printer the file was made for. Yours is kept.'
        : `Not used: the file set it for ${madeFor(file)}.`
    case 'nozzle':
      return `Not used: the file set it for a ${file.nozzle ?? 'different'} mm nozzle.`
    case 'material':
      return 'Not used: the file set it for another material than this spool.'
    case 'gcode':
      return entry.scope === 'printer'
        ? "Not used: a file's G-code can move and heat the printer in any way. Your printer's own is kept."
        : "Not used unless you choose it: a file's G-code can move and heat the printer in any way."
    case 'slicer':
      return "Not used: Bambuddy's slicer takes no filament settings."
    case 'host':
      return 'Never used: it runs a script on the computer that slices.'
  }
}

function leftOut(file: FileSettings, chosen: (entry: FileSettingsLeftOut) => boolean): LeftOutSetting[] {
  return (file.left_out ?? []).filter(chosen).map((entry) => ({
    key: entry.key,
    value: entry.value,
    note: leftOutNote(entry, file),
    usable: entry.reason !== 'host' && entry.reason !== 'slicer',
  }))
}

/** The whole print's settings: what "Any setting, by key" shows. `null` when the print takes none. */
export function processChanges(file: FileSettings | null): FileChanges | null {
  if (!file?.applied) return null
  return { settings: file.process ?? {}, leftOut: leftOut(file, (entry) => entry.scope === 'process') }
}

/** Each filament slot's settings, by slot id: what "Filament settings, by key" shows. */
export function filamentChanges(file: FileSettings | null, slots: readonly SlotNeed[]): Record<string, FileChanges> {
  if (!file?.applied) return {}
  return Object.fromEntries(
    slots.map((slot) => [
      String(slot.slot_id),
      {
        settings: file.filaments?.[String(slot.slot_id)] ?? {},
        leftOut: leftOut(file, (entry) => entry.scope === 'filament' && entry.slot === slot.slot_id),
      },
    ]),
  )
}

/**
 * One colour's settings: the whole print's ones that also apply per part, and the ones the
 * file sets on that colour's own parts, which it prints with whether the switch is on or not.
 */
export function partChanges(file: FileSettings | null, slotId: number): FileChanges | null {
  if (!file) return null
  const print = file.applied ? (file.process ?? {}) : {}
  const perPart = new Set(file.per_part ?? [])
  const settings: ProcessOverrides = {
    ...Object.fromEntries(Object.entries(print).filter(([key]) => perPart.has(key))),
    ...(file.parts?.[String(slotId)]?.settings ?? {}),
  }
  return { settings, leftOut: [] }
}

/** Whether the file's author changed anything the switch decides on. */
export function changedAny(file: FileSettings | null): file is FileSettings {
  return file !== null && takenCount(file) + (file.left_out ?? []).length > 0
}

/** How many settings the print takes, or would take with the switch on. */
export function takenCount(file: FileSettings): number {
  return (
    Object.keys(file.process ?? {}).length +
    Object.values(file.filaments ?? {}).reduce((sum, settings) => sum + Object.keys(settings).length, 0)
  )
}
