import { ApiError } from '../api/client'
import { bulkArchiveSpools, getSpool } from '../api/filament'
import { problemCode } from '../api/unknownTrays'
import { spoolCode } from './homeReturns'

/**
 * Why the restore of an archived spool failed. A 409 `box_full` (its dry box holds another
 * spool) names that spool and its box when ScadBuddy can read them. Only a plain restore can
 * get it: a restore for a tray leaves the old place.
 */
async function restoreText(cause: unknown): Promise<string> {
  if (problemCode(cause) === 'box_full' && cause instanceof ApiError) {
    const occupant = cause.problem.occupant_id
    const held = typeof occupant === 'string' ? await getSpool(occupant).catch(() => null) : null
    const box = held?.names?.location
    if (held && box) return `ScadBuddy could not restore the spool: ${box} holds ${spoolCode(held)}. Take ${spoolCode(held)} out of ${box}, or pick another spool.`
    return 'ScadBuddy could not restore the spool: its dry box holds another spool. Take that spool out of the box, or pick another spool.'
  }
  if (cause instanceof ApiError && cause.status >= 500) return 'The server could not restore the spool. Try again.'
  if (cause instanceof ApiError) return `ScadBuddy could not restore the spool: ${cause.detail}`
  return 'The server could not be reached. Try again.'
}

/**
 * #8699, #8703: restores one archived spool (`POST /filament/spools/bulk-restore`) before a
 * dialog uses it. Null when the spool is in use again, else the sentence that says why not.
 *
 * #8707: by default the restore is for a tray (the caller links the spool to a tray next), so
 * it sends `unplaced`: the spool leaves its old place, and a full old dry box does not block
 * it. `forTray: false` is a plain restore, back into the old place.
 */
export async function restoreSpool(spoolId: string, { forTray = true }: { forTray?: boolean } = {}): Promise<string | null> {
  try {
    const restored = await bulkArchiveSpools([spoolId], false, { unplaced: forTray })
    if (restored.changed.includes(spoolId) || restored.unchanged.includes(spoolId)) return null
    return 'That spool does not exist now. Choose another spool.'
  } catch (cause) {
    return restoreText(cause)
  }
}
