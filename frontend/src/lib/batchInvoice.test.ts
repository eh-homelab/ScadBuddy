import { describe, expect, it } from 'vitest'
import { linesFor, lineBody, splitLine, type NewLine } from './batchInvoice'
import { addDecimals, cmpDecimals, mulDecimal } from './decimal'

const spool = (id: string, typeId: string) => ({ id, typeId, typeName: `Type ${typeId}` })
const items = new Map([
  ['A', 'item-A'],
  ['B', 'item-B'],
  ['C', 'item-C'],
])
const sum = (values: string[]) => values.reduce(addDecimals, '0')

describe('batchInvoice (#9484)', () => {
  it('linesFor makes one line per type, with its spools and item, and no price', () => {
    const lines = linesFor([spool('1', 'A'), spool('2', 'B'), spool('3', 'A')], items)
    expect(lines).toEqual([
      { typeId: 'A', itemId: 'item-A', description: 'Type A', quantity: 2, adoptIds: ['1', '3'], unitPrice: '', lineSubtotal: null, lineTax: null },
      { typeId: 'B', itemId: 'item-B', description: 'Type B', quantity: 1, adoptIds: ['2'], unitPrice: '', lineSubtotal: null, lineTax: null },
    ])
  })

  it('splitLine shares the amount and the tax by spool count, and they sum exactly', () => {
    const lines = linesFor([spool('1', 'A'), spool('2', 'A'), spool('3', 'A'), spool('4', 'A'), spool('5', 'B'), spool('6', 'C'), spool('7', 'C')], items)
    const split = splitLine('33.99', '2.66', lines)
    expect(cmpDecimals(sum(split.map((line) => line.lineSubtotal!)), '33.99')).toBe(0)
    expect(cmpDecimals(sum(split.map((line) => line.lineTax!)), '2.66')).toBe(0)
    // A has 4 of 7 spools: 33.99 × 4 / 7 = 19.422857…, rounded to 4 places.
    expect(split[0]!.lineSubtotal).toBe('19.4229')
    expect(split[1]!.lineSubtotal).toBe('4.8557')
    // The last line takes the remainder.
    expect(split[2]!.lineSubtotal).toBe('9.7114')
    for (const line of split) expect(line.unitPrice).not.toBe('')
  })

  it('splitLine over equal shares that do not divide evenly still sums exactly', () => {
    const lines: NewLine[] = linesFor([spool('1', 'A'), spool('2', 'B'), spool('3', 'C')], items)
    const split = splitLine('10', null, lines)
    expect(split.map((line) => line.lineSubtotal)).toEqual(['3.3333', '3.3333', '3.3334'])
    expect(split.every((line) => line.lineTax === null)).toBe(true)
    expect(cmpDecimals(sum(split.map((line) => line.lineSubtotal!)), '10')).toBe(0)
  })

  it('lineBody sends a stock line that adopts its spools, with its subtotal when the split set one', () => {
    const [line] = splitLine('20', '1.5', linesFor([spool('1', 'A'), spool('2', 'A')], items))
    expect(lineBody(line!)).toEqual({ description: 'Type A', quantity: 2, unit_price: '10.0000', line_subtotal: '20.0000', line_tax: '1.5000', kind: 'stock', item_id: 'item-A', adopt_ids: ['1', '2'] })
    const [typed] = linesFor([spool('1', 'A')], items)
    expect(lineBody({ ...typed!, unitPrice: '21.5' })).toEqual({ description: 'Type A', quantity: 1, unit_price: '21.5', line_subtotal: null, line_tax: null, kind: 'stock', item_id: 'item-A', adopt_ids: ['1'] })
    expect(cmpDecimals(mulDecimal('10.0000', 2), '20')).toBe(0)
  })
})
