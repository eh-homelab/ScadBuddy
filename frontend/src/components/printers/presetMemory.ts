import { ApiError } from '../../api/client'
import { readSpoolPresets, setSpoolPresets, type PresetInput } from '../../api/filament'
import type { SlotPresetChoice } from '../../api/types'

/** A spool preset's key: the printer model and the nozzle diameter. */
export interface PresetKey {
  printer_model: string
  nozzle_diameter: string
}

const sameKey = (a: PresetKey, b: PresetKey) =>
  a.printer_model === b.printer_model && Number(a.nozzle_diameter) === Number(b.nozzle_diameter)

/** How many read-and-write rounds `rememberSpoolPreset` makes before it gives up. */
export const REMEMBER_ATTEMPTS = 3

/**
 * #8948, #6219 — stores `choice` as the spool's own preset for `key`. It reads the spool's
 * presets and keeps its own rows (`overridden`); a row of its type is not sent, so the type
 * still gives it. The chosen row takes the place of the own row of the same key, or comes
 * last. The whole list goes back through `setSpoolPresets`, which replaces the spool's own rows,
 * with `If-Match` of the read (#9225): when another edit came between, the server answers 412
 * and this reads and writes again, at most `REMEMBER_ATTEMPTS` times.
 */
export async function rememberSpoolPreset(
  spoolId: string,
  key: PresetKey,
  choice: Pick<SlotPresetChoice, 'slicer_filament' | 'name'>,
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await rememberOnce(spoolId, key, choice)
      return
    } catch (error) {
      if (!(error instanceof ApiError && error.status === 412) || attempt >= REMEMBER_ATTEMPTS) throw error
    }
  }
}

async function rememberOnce(spoolId: string, key: PresetKey, choice: Pick<SlotPresetChoice, 'slicer_filament' | 'name'>): Promise<void> {
  const { rows, version } = await readSpoolPresets(spoolId)
  const chosen: PresetInput = {
    printer_model: key.printer_model,
    nozzle_diameter: key.nozzle_diameter,
    slicer_filament: choice.slicer_filament,
    slicer_filament_name: choice.name,
  }
  let placed = false
  const own: PresetInput[] = rows
    .filter((row) => row.overridden)
    .map((row) => {
      if (sameKey(row, key)) {
        placed = true
        return chosen
      }
      return {
        printer_model: row.printer_model,
        nozzle_diameter: row.nozzle_diameter,
        slicer_filament: row.slicer_filament,
        slicer_filament_name: row.slicer_filament_name,
      }
    })
  await setSpoolPresets(spoolId, placed ? own : [...own, chosen], version)
}
