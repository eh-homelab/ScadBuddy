import type { SavedSlotPreset } from '../../api/types'

/**
 * As `backend/scadbuddy/printers/ams_slots.py` `saved_preset_stale` (#9921, #10587): the saved
 * preset's filament id (`tray_info_idx`) is not the one the slot reports. A save with no
 * `tray_info_idx` names no filament id, so it is not stale. Both are held to
 * `test-fixtures/printers/saved-preset-stale-vectors.json`.
 */
export function savedPresetStale(saved: SavedSlotPreset | null | undefined, slotPreset: string | null | undefined): boolean {
  if (saved == null || slotPreset == null || saved.tray_info_idx == null) return false
  return saved.tray_info_idx !== slotPreset
}
