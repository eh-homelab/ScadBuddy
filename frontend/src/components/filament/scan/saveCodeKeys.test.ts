import { describe, expect, it } from 'vitest'
import { choiceFor, holds, keyChoices, keyLabel, textKeys, valueWith } from './saveCodeKeys'

// #8470: the keys a scanned code can be added as, and the value each key takes.

const spoolSchema = { type: 'object', properties: { lot_number: { type: 'string' }, weight: { type: 'number' }, tags: { type: ['array', 'null'], items: { type: 'string' } } } }
const typeSchema = { type: 'object', properties: { mpn: { type: 'string' }, gtin: { type: 'array', items: { type: 'string' } }, td: { type: 'number' } } }

describe('keyLabel', () => {
  it('names a key in words, with its acronyms in capitals', () => {
    expect(keyLabel('lot_number')).toBe('Lot number')
    expect(keyLabel('gtin')).toBe('GTIN')
    expect(keyLabel('supplier_sku')).toBe('Supplier SKU')
  })
})

describe('keyChoices', () => {
  it("offers the spool's text and list keys, then gtin and mpn as the type types them", () => {
    expect(textKeys(spoolSchema)).toEqual([
      { key: 'lot_number', list: false },
      { key: 'tags', list: true },
    ])
    expect(keyChoices(spoolSchema, typeSchema)).toEqual([
      { key: 'lot_number', list: false },
      { key: 'tags', list: true },
      { key: 'gtin', list: true },
      { key: 'mpn', list: false },
    ])
  })

  it('keeps a key the spool schema types as the spool types it, and types a new key as text', () => {
    const choices = keyChoices({ properties: { gtin: { type: 'string' } } }, typeSchema)
    expect(choices).toEqual([
      { key: 'gtin', list: false },
      { key: 'mpn', list: false },
    ])
    expect(choiceFor('batch', choices)).toEqual({ key: 'batch', list: false })
  })
})

describe('valueWith', () => {
  it('makes a text key the code', () => {
    expect(valueWith('OLD-1', 'NEW-2', false)).toBe('NEW-2')
  })

  it('adds the code to a list once, and a GTIN equals its GTIN-14 form', () => {
    expect(valueWith(undefined, '6975337041234', true)).toEqual(['6975337041234'])
    expect(valueWith(['06975337041234'], '6975337041234', true)).toEqual(['06975337041234'])
    expect(valueWith('A-1', 'B-2', true)).toEqual(['A-1', 'B-2'])
  })
})

describe('holds', () => {
  it('is true for the same code in any case, in a text or a list', () => {
    expect(holds('01560625z', '01560625Z')).toBe(true)
    expect(holds(['x', '06975337041234'], '6975337041234')).toBe(true)
    expect(holds('0156062', '01560625Z')).toBe(false)
    expect(holds(25000, '25000')).toBe(false)
  })
})
