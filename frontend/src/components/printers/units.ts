import type { AmsUnitView } from '../../api/types'

/** Extruder 0 is the right nozzle, extruder 1 the left (`bambuddy/extruders.py` `RIGHT`, `LEFT`). */
export const SIDE: Record<number, string> = { 0: 'Right', 1: 'Left' }

/** The unit is drying: the report gives minutes left (#9252). */
export function isDrying(unit: AmsUnitView): boolean {
  return unit.dry_minutes_left != null && unit.dry_minutes_left > 0
}
