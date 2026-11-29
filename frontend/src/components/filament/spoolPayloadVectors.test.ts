import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { spoolPayload } from './labelSheet'

/**
 * #8648: `spoolPayload` against the shared vectors, which `backend/tests/filament/test_spool_payload_vectors.py`
 * runs against `labels.py` `spool_payload` too, so the browser's label sheet and the labels file write the same QR payload.
 */
type Case = { name: string; base: string | null; id: string; number: number; payload: string }
const { cases } = JSON.parse(readFileSync(`${import.meta.dirname}/../../../../test-fixtures/filament/spool-payload-vectors.json`, 'utf8')) as { cases: Case[] }

describe('the spool payload vectors (#8648)', () => {
  it.each(cases)('$name', ({ base, id, number, payload }) => {
    expect(spoolPayload(base, { id, number })).toBe(payload)
  })
})
