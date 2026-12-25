import type { PrintCheck } from '../api/types'

/** Why the choices on screen are not being sliced (#11630). */
export interface SliceHold {
  /** `wait`: a slice follows by itself. `held`: something has to change first. */
  kind: 'wait' | 'held'
  text: string
  /** Reading the check again can end it: a spool loaded meanwhile, a check that failed. */
  recheck?: true
}

/**
 * The check's errors that stop the background slice as well as the print (#11630): all but
 * `start_errors` (`backend/scadbuddy/bambuddy/print_run.py` `StartOnly`), such as a spool
 * that has to be loaded first.
 */
export function sliceErrors(verdict: Pick<PrintCheck, 'errors' | 'start_errors'> | null | undefined): string[] {
  const startOnly = verdict?.start_errors ?? []
  return (verdict?.errors ?? []).filter((error) => !startOnly.includes(error))
}

export const SLICE_READING = 'Reading the print choices…'
export const SLICE_CHECKING = 'Checking your choices…'
export const SLICE_SOON = 'Slicing starts in a moment…'

/** What holds the background slice, in the order the dialog settles it; `null` when nothing does. */
export function sliceHoldOf(state: {
  /** The dialog's choices are read, for the printer chosen. */
  ready: boolean
  /** No printer is chosen, and the server opened on none (#11708). */
  noPrinter: boolean
  /** The filament inventory's own error. */
  filamentError: string | null
  noPlate: boolean
  /** A plate type is chosen: without one there is nothing to ask. */
  bedChosen: boolean
  checkFailed: boolean
  /** The check on screen answers the choices on screen. */
  checkCurrent: boolean
  errors: readonly string[]
  /** The choices passed the check and have not settled yet (`usePreviewSlice` `settling`). */
  settling: boolean
}): SliceHold | null {
  if (state.filamentError !== null)
    return { kind: 'held', text: `ScadBuddy could not read the filament inventory: ${state.filamentError}` }
  if (!state.ready) return { kind: 'wait', text: SLICE_READING }
  if (state.noPrinter) return { kind: 'held', text: 'No printer is chosen. Choose a printer to slice for it.' }
  if (state.noPlate) return { kind: 'held', text: 'No plate is chosen. Choose a plate to slice it.' }
  if (!state.bedChosen) return { kind: 'held', text: 'No plate type is chosen. Choose one to slice.' }
  if (state.checkFailed)
    return { kind: 'held', text: 'The check of your choices did not run, so ScadBuddy cannot slice them yet.', recheck: true }
  if (!state.checkCurrent) return { kind: 'wait', text: SLICE_CHECKING }
  if (state.errors.length > 0) return { kind: 'held', text: state.errors.join(' '), recheck: true }
  return state.settling ? { kind: 'wait', text: SLICE_SOON } : null
}
