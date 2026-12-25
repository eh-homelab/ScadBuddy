import { describe, expect, it } from 'vitest'
import { SLICE_CHECKING, SLICE_READING, SLICE_SOON, sliceErrors, sliceHoldOf } from './sliceHold'

const passed: Parameters<typeof sliceHoldOf>[0] = {
  ready: true,
  noPrinter: false,
  filamentError: null,
  noPlate: false,
  bedChosen: true,
  checkFailed: false,
  checkCurrent: true,
  errors: [],
  settling: false,
}

describe('sliceErrors (#11630)', () => {
  it('leaves out the errors that hold only the start of a print', () => {
    expect(sliceErrors({ errors: ['load S-9', 'no preset'], start_errors: ['load S-9'] })).toEqual(['no preset'])
  })

  it('takes every error as one of the slice where the check names none', () => {
    expect(sliceErrors({ errors: ['no preset'] })).toEqual(['no preset'])
    expect(sliceErrors(null)).toEqual([])
  })
})

describe('sliceHoldOf (#11630)', () => {
  it('holds nothing once the choices passed and settled', () => {
    expect(sliceHoldOf(passed)).toBeNull()
  })

  it.each([
    [{ ready: false }, SLICE_READING],
    [{ ready: false, noPrinter: true }, SLICE_READING],
    [{ checkCurrent: false, errors: ['of the choices before'] }, SLICE_CHECKING],
    [{ settling: true }, SLICE_SOON],
  ])('waits for %o', (change, text) => {
    expect(sliceHoldOf({ ...passed, ...change })).toEqual({ kind: 'wait', text })
  })

  it.each([
    [{ ready: false, filamentError: 'ReadTimeout' }, 'ScadBuddy could not read the filament inventory: ReadTimeout'],
    [{ noPrinter: true }, 'No printer is chosen. Choose a printer to slice for it.'],
    [{ noPlate: true, checkCurrent: false }, 'No plate is chosen. Choose a plate to slice it.'],
    [{ bedChosen: false, checkCurrent: false }, 'No plate type is chosen. Choose one to slice.'],
  ])('is held by %o until the choice is made', (change, text) => {
    expect(sliceHoldOf({ ...passed, ...change })).toEqual({ kind: 'held', text })
  })

  it.each([
    [{ checkFailed: true, checkCurrent: false }, 'The check of your choices did not run, so ScadBuddy cannot slice them yet.'],
    [{ errors: ['Slot 1 has no spool chosen.', 'Slot 2 has no spool chosen.'] }, 'Slot 1 has no spool chosen. Slot 2 has no spool chosen.'],
  ])('is held by %o, which another check can end', (change, text) => {
    expect(sliceHoldOf({ ...passed, ...change })).toEqual({ kind: 'held', text, recheck: true })
  })
})
