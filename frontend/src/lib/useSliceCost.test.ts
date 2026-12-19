import { describe, expect, it } from 'vitest'
import type { SlicePreview } from '../api/types'
import { sliceUses } from './useSliceCost'

const estimate = (slots: SlicePreview['slots']): SlicePreview =>
  ({ job_id: 1, status: 'completed', slicer: 'bambuddy', print_time_seconds: 60, filament_used_g: 9, slots }) as SlicePreview

describe('sliceUses (#10757)', () => {
  it('prices each slot with grams at the SB spool its plan names, and counts a tray or no choice apart', () => {
    const got = sliceUses(
      estimate([
        { slot_id: 1, grams: 4.25 },
        { slot_id: 2, grams: 3 },
        { slot_id: 3, grams: 1 },
        { slot_id: 4, grams: null },
        { slot_id: 5, grams: 0 },
      ]),
      [
        { slot_id: 1, spool_id: 12 },
        { slot_id: 2, spool_id: -3 },
        { slot_id: 4, spool_id: 14 },
        { slot_id: 5, spool_id: 15 },
      ],
    )
    expect(got).toEqual({ uses: [{ spool: 12, grams: '4.250' }], unplanned: 2 })
  })

  it('has no uses without an estimate', () => {
    expect(sliceUses(null, [{ slot_id: 1, spool_id: 12 }])).toEqual({ uses: [], unplanned: 0 })
  })
})
