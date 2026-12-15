import { describe, expect, it } from 'vitest'
import type { SlotNeed, SpoolOption } from '../../api/types'
import { colourText, spoolsOnHand } from './librarySlots'

const spool = (spool_id: number, values: Partial<SpoolOption>): SpoolOption => ({ spool_id, material: 'PLA', ...values })

describe('the Library sidebar slot (#9876)', () => {
  it('names a colour by word and hex, the hex alone with no word, and no colour', () => {
    expect(colourText({ colour: '#000080', colour_word: 'navy' })).toBe('navy, #000080')
    expect(colourText({ colour: '#abcdef' })).toBe('#ABCDEF')
    expect(colourText({ colour: null })).toBe('No colour')
  })

  it('lists the close matches of a coloured slot in the server order, never a bare tray', () => {
    const slot: SlotNeed = { slot_id: 1, material: 'PLA', colour: '#0047BB', colour_matches: [3, 1, 2] }
    const spools = [
      spool(1, { colour: '#0047BB' }),
      spool(2, { colour: '#0047BB', tray_only: true }),
      spool(3, { colour: '#0048BC' }),
      spool(4, { colour: '#FF0000' }),
      spool(5, { material: 'PETG', colour: '#0047BB' }),
    ]
    expect(spoolsOnHand(slot, spools, null).map((row) => row.spool_id)).toEqual([1, 3])
  })

  it('keeps the close matches from every printer, in the list order, when a printer is chosen (#10637)', () => {
    const slot: SlotNeed = { slot_id: 1, material: 'PLA', colour: '#0047BB', colour_matches: [2, 1, 3] }
    const spools = [
      spool(1, { colour: '#0047BB', loaded: { printer_id: 7, ams_id: 0, tray_id: 0 } }),
      spool(2, { colour: '#0048BC', loaded: { printer_id: 9, ams_id: 0, tray_id: 1 } }),
      spool(3, { colour: '#0047BB' }),
      spool(4, { colour: '#FF0000', loaded: { printer_id: 7, ams_id: 0, tray_id: 2 } }),
    ]
    expect(spoolsOnHand(slot, spools, 7).map((row) => row.spool_id)).toEqual([1, 2, 3])
  })

  it('lists the spools of the material family for a slot with no colour, and none with no material', () => {
    const spools = [spool(1, { material: 'PLA Silk' }), spool(2, { material: 'PETG' })]
    expect(spoolsOnHand({ slot_id: 1, material: 'PLA' }, spools, null).map((row) => row.spool_id)).toEqual([1])
    expect(spoolsOnHand({ slot_id: 1 }, spools, null)).toEqual([])
  })
})
