import { describe, expect, it } from 'vitest'
import { billedOf, blankLine, bodyOfLines, confirmCounts, hasItem, lineErrors, receivedGap, type LineDraft } from './invoiceLines'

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

  // #8778, plan Rulings T2-1 and T2-2: owed units need the units received, which may then be 0; an expense line owes none.
  it('sends owed units with the units received, 0 only beside them, and none for an expense line', () => {
    expect(bodyOfLines([line({ quantity: '3', receivedUnits: '0', owedUnits: '3' })])[0]).toMatchObject({ received_units: '0', owed_units: '3' })
    expect(bodyOfLines([line({ quantity: '3', owedUnits: '0' })])[0]).toMatchObject({ received_units: null, owed_units: null })
    expect(bodyOfLines([line({ kind: 'expense', owedUnits: '2' })])[0]).toMatchObject({ owed_units: null })
    const empty = line({ quantity: '3', owedUnits: '1' })
    expect(lineErrors([empty])[empty.key]).toMatchObject({ receivedUnits: expect.stringContaining('0 for none') })
    const zero = line({ quantity: '3', receivedUnits: '0' })
    expect(lineErrors([zero])[zero.key]).toMatchObject({ receivedUnits: expect.any(String) })
    const bad = line({ owedUnits: 'some' })
    expect(lineErrors([bad])[bad.key]).toMatchObject({ owedUnits: expect.any(String) })
    // A number that is not a count above 0 is not dropped silently: owedOf would send null.
    for (const owedUnits of ['-1', '0']) {
      const notCount = line({ quantity: '3', receivedUnits: '1', owedUnits })
      expect(lineErrors([notCount])[notCount.key]).toMatchObject({ owedUnits: 'Enter the units still to come, a count above 0 such as 2, or leave it empty.' })
    }
  })

  it('leaves owed units out of the short gap', () => {
    expect(receivedGap(line({ quantity: '5', receivedUnits: '2', owedUnits: '2' }))).toEqual({ short: '1' })
    expect(receivedGap(line({ quantity: '5', receivedUnits: '2', owedUnits: '3' }))).toBeNull()
  })

  it('sends a proposed item only while the line names none', () => {
    const proposed = { kind: 'hardware', name: 'Hooks' }
    expect(bodyOfLines([line({ proposedItem: proposed })])[0]!.proposed_item).toEqual(proposed)
    expect(bodyOfLines([line({ proposedItem: proposed, itemId: 'i1' })])[0]!.proposed_item).toBeNull()
  })

  // #9290: a personal line names no item, adopts, owes and makes nothing.
  it('sends a personal line with no item, offer, proposed item, adopted rows or owed units, and counts nothing of it', () => {
    const personal = line({ kind: 'personal', itemId: 'hook', offerId: 'offer', proposedItem: { kind: 'hardware', name: 'Hook' } as LineDraft['proposedItem'], adoptIds: ['lot'], owedUnits: '1' })
    expect(hasItem(line({ kind: 'personal' }))).toBe(true)
    expect(lineErrors([personal])[personal.key]?.owedUnits).toBeUndefined()
    expect(bodyOfLines([personal])[0]).toMatchObject({ kind: 'personal', item_id: null, offer_id: null, proposed_item: null, adopt_ids: [] })
    expect(bodyOfLines([personal])[0]!.owed_units ?? null).toBeNull()
    expect(confirmCounts([personal])).toEqual({ stock: 0, adopted: 0, proposed: 0, prices: 0 })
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
