import type { AmsView } from '../../api/types'

/** Why the slot takes no write now; `null` when it does. */
export function lockReason(view: AmsView): string | null {
  if (!view.connected) return `ScadBuddy has not heard from ${view.name} lately. Slot changes wait until it reports again.`
  if (view.printing) return `${view.name} is printing. Slot changes wait until the print has ended.`
  if (view.ams_busy) return 'The AMS is busy. Slot changes wait until it is idle.'
  return null
}
