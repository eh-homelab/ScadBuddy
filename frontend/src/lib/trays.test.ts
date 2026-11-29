import { describe, expect, it } from 'vitest'
import { linkKey, spoolIdOf } from './trays'

describe('spoolIdOf (#8765)', () => {
  it('reads the SB spool id out of a link key', () => {
    expect(spoolIdOf(linkKey({ spool_id: 'abc-123' })!)).toBe('abc-123')
  })
})
