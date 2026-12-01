import type { AmsUnitView, AmsView } from '../../api/types'

/** Why the slot takes no write now; `null` when it does. */
export function lockReason(view: AmsView): string | null {
  if (!view.connected) return `ScadBuddy has not heard from ${view.name} lately. Slot changes wait until it reports again.`
  if (view.printing) return `${view.name} is printing. Slot changes wait until the print has ended.`
  if (view.ams_busy) return 'The AMS is busy. Slot changes wait until it is idle.'
  return null
}

/**
 * Why the unit's slots take no setting or reset now: the unit is drying (#9278). The text is the
 * API's 409 `unit_drying` (`backend/scadbuddy/printers/ams_slots.py` `drying`); `null` when the
 * unit is not drying.
 */
export function dryingReason(unit: AmsUnitView): string | null {
  const left = unit.dry_minutes_left
  if (!left || left <= 0) return null
  return `${unit.unit} is drying (${left} min left). Set the slot when drying ends, or stop the drying first.`
}
