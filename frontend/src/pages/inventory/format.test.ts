import { describe, expect, it } from 'vitest'
import { statusText } from './format'

describe('statusText (#11281)', () => {
  it('reads a stored label first, then the built-in label, then the id as words', () => {
    const labels = new Map([['returned', 'Returned to supplier']])
    expect(statusText('returned', labels)).toBe('Returned to supplier')
    expect(statusText('in_stock', labels)).toBe('In stock')
    expect(statusText('lent_out', labels)).toBe('Lent out')
    expect(statusText('returned')).toBe('Returned')
  })
})
