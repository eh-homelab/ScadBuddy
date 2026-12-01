import { describe, expect, it } from 'vitest'
import { billedOf, blankLine, bodyOfLines, confirmCounts, lineErrors, receivedGap, type LineDraft } from './invoiceLines'

const line = (patch: Partial<LineDraft>): LineDraft => ({ ...blankLine(), description: 'Hooks', unitPrice: '5.99', ...patch })

describe('one line model for every item (#9006 K3)', () => {
  it('bills packs times the pack size: the line’s, else the offer’s, else 1', () => {
    expect(billedOf(line({ quantity: '2', packSize: '50' }))).toBe('100')
    expect(billedOf(line({ quantity: '2' }), '25')).toBe('50')
    expect(billedOf(line({ quantity: '3' }))).toBe('3')
    expect(billedOf(line({ quantity: 'x' }))).toBeNull()
  })

  it('says what came free or short against the units billed', () => {
    expect(receivedGap(line({ quantity: '10', receivedUnits: '11' }))).toEqual({ free: '1' })
    expect(receivedGap(line({ quantity: '10', receivedUnits: '9' }))).toEqual({ short: '1' })
    expect(receivedGap(line({ quantity: '10', receivedUnits: '10' }))).toBeNull()
    expect(receivedGap(line({ quantity: '10' }))).toBeNull()
  })

  it('refuses a pack size or units received that is not above 0', () => {
    const row = line({ packSize: '0', receivedUnits: 'lots' })
    expect(lineErrors([row])[row.key]).toMatchObject({ packSize: expect.any(String), receivedUnits: expect.any(String) })
  })

  it('sends the item, offer, kind, pack, units received and adopted rows; an expense line adopts none', () => {
    const [stock, expense] = bodyOfLines([
      line({ quantity: '2', itemId: 'i1', offerId: 'o1', packSize: '50', receivedUnits: '101', adoptIds: ['lot-1'] }),
      line({ kind: 'expense', adoptIds: ['lot-2'] }),
    ])
    expect(stock).toMatchObject({ quantity: 2, item_id: 'i1', offer_id: 'o1', kind: 'stock', pack_size: '50', received_units: '101', adopt_ids: ['lot-1'], proposed_item: null })
    expect(expense).toMatchObject({ kind: 'expense', item_id: null, pack_size: null, received_units: null, adopt_ids: [] })
  })

  it('sends a proposed item only while the line names none', () => {
    const proposed = { kind: 'hardware', name: 'Hooks' }
    expect(bodyOfLines([line({ proposedItem: proposed })])[0]!.proposed_item).toEqual(proposed)
    expect(bodyOfLines([line({ proposedItem: proposed, itemId: 'i1' })])[0]!.proposed_item).toBeNull()
  })

  it('counts what a confirm does: stock lines, adopted rows, new items and price points', () => {
    expect(
      confirmCounts([
        line({ itemId: 'i1', adoptIds: ['a', 'b'] }),
        line({ proposedItem: { kind: 'hardware', name: 'New' } }),
        line({ kind: 'expense', itemId: 'i2' }),
        line({ kind: 'expense' }),
      ]),
    ).toEqual({ stock: 2, adopted: 2, proposed: 1, prices: 3 })
  })
})
