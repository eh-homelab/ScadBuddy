import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import type { SavedSlotPreset } from '../../api/types'
import { savedPresetStale } from './savedPresetStale'

/**
 * #10587: `savedPresetStale` against the shared cases, which
 * `backend/tests/printers/test_saved_preset_stale_vectors.py` runs against `saved_preset_stale`
 * too, so the dialog's banner after a configure agrees with the next read of the slots.
 */
const { cases } = JSON.parse(readFileSync(`${import.meta.dirname}/../../../../test-fixtures/printers/saved-preset-stale-vectors.json`, 'utf8')) as {
  cases: { name: string; saved: SavedSlotPreset | null; slot: string | null; stale: boolean }[]
}

describe('savedPresetStale', () => {
  it('matches the vectors', () => {
    expect(cases.length).toBeGreaterThan(0)
    for (const one of cases) expect(savedPresetStale(one.saved, one.slot), one.name).toBe(one.stale)
  })
})
