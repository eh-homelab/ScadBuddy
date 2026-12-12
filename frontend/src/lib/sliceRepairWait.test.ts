import { describe, expect, it } from 'vitest'
import { sliceWaitsForRepair } from './sliceRepairWait'

describe('sliceWaitsForRepair (#10287)', () => {
  const waiting = { repairs: true, starting: true, checkCurrent: true, repairPending: true }

  it('is true while a slice that repairs starts and the check says the repair still runs', () => {
    expect(sliceWaitsForRepair(waiting)).toBe(true)
  })

  it.each([
    ['the print does not repair the mesh', { repairs: false }],
    ['a slicer has the file: the repair is over', { starting: false }],
    ['the check is of older choices', { checkCurrent: false }],
    ['the repair is there, or the file had nothing to repair', { repairPending: false }],
  ])('is false when %s', (_why, change) => {
    expect(sliceWaitsForRepair({ ...waiting, ...change })).toBe(false)
  })
})
