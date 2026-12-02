import { describe, expect, it } from 'vitest'
import type { InvoiceLine } from '../../../api/purchasing'
import type { Offer } from '../../../pages/inventory/api'
import { perKgShown, zeroCostBody, zeroCostHints, zeroLines, type ZeroLine } from './zeroCost'

const TYPE = '00000000-0000-4000-8000-0000000000a1'
const OFFER = '00000000-0000-4000-8000-0000000000b1'

const line = (position: number, total: string, more: Partial<InvoiceLine> = {}) =>
  ({ position, description: `Line ${position}`, line_total: total, item_id: TYPE, proposed_item: null, offer_id: OFFER, pack_size: '1', ...more }) as InvoiceLine

const offer = (price: string | null, packSize = '1') => ({ id: OFFER, item_id: TYPE, pack_size: packSize, latest_price: price === null ? null : { price } }) as unknown as Offer

const free = (more: Partial<ZeroLine> = {}): ZeroLine => ({ position: 2, description: 'Gift', filament: true, typeId: null, labelG: 1000, packSize: '1', offerPrice: null, ...more })

describe('zeroLines (#9301)', () => {
  it("rounds the offer's newest price to the currency's minor unit", () => {
    const [found] = zeroLines([line(1, '0')], [], [offer('13.3333')], null, 2)
    expect(found!.offerPrice).toBe('13.33')
  })

  it('carries the pack size of the offer, else the line', () => {
    expect(zeroLines([line(1, '0')], [], [offer('10', '4')], null, 2)[0]!.packSize).toBe('4')
    expect(zeroLines([line(1, '0', { offer_id: null, pack_size: '3' })], [], [], null, 2)[0]!.packSize).toBe('3')
  })

  it('keeps a line a refused confirm named only while its saved total is still 0', () => {
    const asked = { positions: [1, 2], typeCost: [1, 2] }
    const lines = [line(1, '5.0000'), line(2, '0', { item_id: null })]
    expect(zeroLines(lines, [], [], asked, 2).map((one) => one.position)).toEqual([2])
  })
})

describe('the values of a $0 line (#9301)', () => {
  it("prefills the price per kg with Go's answer for the worth, the pack and the label weight", () => {
    // Go's answer, which the worth over the pack's grams (25) would not give: the field shows Go's.
    const answers = { '100|4|1000': '24.9999' }
    expect(perKgShown(free({ packSize: '4', labelG: 1000 }), { offer: '100' }, undefined, answers)).toBe('24.9999')
    expect(perKgShown(free({ packSize: '2', labelG: 500 }), { offer: '15' }, undefined, answers)).toBe('')
    expect(perKgShown(free({ packSize: '4', labelG: 1000 }), { offer: '100' }, { cost: '15.91', labelG: 1000 }, answers)).toBe('15.91')
  })

  it('sends a 4-place offer price as its prefill, rounded to the currency', () => {
    const [found] = zeroLines([line(2, '0')], [], [offer('13.3333')], null, 2)
    expect(zeroCostHints([found!], {}, {}, 2)).toEqual({})
    expect(zeroCostBody([found!], {}, {}, 2)).toEqual([{ position: 2, offer_value_minor: 1333 }])
  })

  it('says why each field cannot be sent yet', () => {
    const lines = [free({ position: 2 }), free({ position: 3, filament: false })]
    expect(zeroCostHints(lines, { 2: { offer: '1.234', perKg: '' }, 3: { offer: '0' } }, {}, 2)).toEqual({
      2: { offer: 'A worth above 0, with at most 2 decimals.', perKg: 'A price above 0, with at most 4 decimals.' },
      3: { offer: 'A worth above 0, with at most 2 decimals.' },
    })
    expect(zeroCostBody(lines, { 2: { offer: '1.234' } }, {}, 2)).toBeNull()
    // Until Go answers the price per kg of the worth, that field is empty too.
    expect(zeroCostHints([free()], { 2: { offer: '1.5' } }, {}, 0)).toEqual({ 2: { offer: 'A worth above 0, in whole units.', perKg: 'A price above 0, with at most 4 decimals.' } })
    expect(zeroCostHints([free()], { 2: { offer: '1.5' } }, {}, 0, { '1.5|1|1000': '1.5000' })).toEqual({ 2: { offer: 'A worth above 0, in whole units.' } })
  })
})
