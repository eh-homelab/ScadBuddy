import { describe, expect, it } from 'vitest'
import { inputFields } from './flowInputs'
import { autoSends } from './scanAutoSend'

const SCAN = { type: 'string', 'x-sb-widget': 'scan', title: 'Spool' }

describe('autoSends (#8787, #10698)', () => {
  it('sends a matched scan that fills every required field', () => {
    const fields = inputFields({ type: 'object', properties: { spool: SCAN }, required: ['spool'] })
    expect(autoSends(fields, { spool: 'S-36' }, fields[0]!)).toBe(true)
  })

  it('never sends beside a confirm, picked or not: its button is the Send', () => {
    const confirm = { type: 'boolean', 'x-sb-widget': 'confirm', title: 'Plate is clear' }
    const fields = inputFields({ type: 'object', properties: { spool: SCAN, done: confirm }, required: ['spool', 'done'] })
    const scan = fields.find((field) => field.name === 'spool')!
    expect(autoSends(fields, { spool: 'S-36', done: '' }, scan)).toBe(false)
    expect(autoSends(fields, { spool: 'S-36', done: true }, scan)).toBe(false)
  })

  it('waits for every other required field (#10707)', () => {
    const fields = inputFields({
      type: 'object',
      properties: { spool: SCAN, note: { type: 'string', title: 'Note' } },
      required: ['spool', 'note'],
    })
    const scan = fields.find((field) => field.name === 'spool')!
    expect(autoSends(fields, { spool: 'S-36', note: '' }, scan)).toBe(false)
    expect(autoSends(fields, { spool: 'S-36', note: 'top shelf' }, scan)).toBe(true)
  })

  it('does not send a field that opts out', () => {
    const fields = inputFields({ type: 'object', properties: { spool: { ...SCAN, 'x-sb-autosubmit': false } } })
    expect(autoSends(fields, { spool: 'S-36' }, fields[0]!)).toBe(false)
  })
})
