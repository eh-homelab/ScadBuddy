import { describe, expect, it } from 'vitest'
import type { TagReadResult } from '../api/filament'
import { askOverwrite, backupKeeps, blankCheck, holdsData, holdsText, tagHolds, type OverwriteAsk } from './tagGuard'
import type { Reading, WireRecord } from './webNfc'

const SPOOL = '00000000-0000-4000-8000-000000000003'
const OTHER = '00000000-0000-4000-8000-000000000005'
const PLACE = '00000000-0000-4000-8000-0000000000a4'

const json: WireRecord = { record_type: 'mime', media_type: 'application/json', data_hex: '7b7d' }
const sent: WireRecord[] = [{ record_type: 'mime', media_type: 'application/json', data_hex: '7b2270726f746f636f6c223a226f70656e73706f6f6c227d' }]
const opt: WireRecord = { record_type: 'mime', media_type: 'Application/Vnd.OpenPrintTag ', data_hex: 'a100' }
const empty: WireRecord = { record_type: 'empty', data_hex: '' }
const url: WireRecord = { record_type: 'url', media_type: null, data_hex: '68747470733a2f2f6578616d706c652e636f6d' }
const hexOf = (value: string) => Array.from(new TextEncoder().encode(value), (b) => b.toString(16).padStart(2, '0')).join('')
const text = (value: string): WireRecord => ({ record_type: 'text', encoding: 'utf-8', lang: 'en', data_hex: hexOf(value) })
const url3: WireRecord = { record_type: 'url', data_hex: hexOf('https://sb.example/x/S-3?from=label') }
const url5: WireRecord = { record_type: 'url', data_hex: hexOf('https://sb.example/x/s5') }

/** A read's answer with only the fields the guard reads. */
const read = (fields: Partial<TagReadResult>): TagReadResult =>
  ({ tag: null, spool: null, decoded: null, draft: null, resolved: null, next: 'bind_or_create', ...fields }) as TagReadResult
const holder = (id: string, number: number) => ({ id, number }) as TagReadResult['spool']
const decoded = { format: 'openspool', version: '1.0' } as TagReadResult['decoded']

describe('holdsData (#8068)', () => {
  it('is false for a blank tag and for a tag that holds the records to write', () => {
    expect(holdsData([], sent)).toBe(false)
    expect(holdsData([empty], sent)).toBe(false)
    expect(holdsData([empty, empty], sent)).toBe(false)
    expect(holdsData(sent, sent)).toBe(false)
  })

  it('is true for any other record', () => {
    expect(holdsData([json], sent)).toBe(true)
    expect(holdsData([empty, url], sent)).toBe(true)
  })
})

describe('tagHolds (#8068)', () => {
  it('guards nothing on a blank tag, even one a binding ties to another spool', () => {
    expect(tagHolds([], sent, read({ spool: holder(OTHER, 5) }), { kind: 'spool', id: SPOOL })).toBeNull()
  })

  it('names OpenPrintTag data whatever spool holds the tag', () => {
    expect(tagHolds([opt], sent, null)).toEqual({ kind: 'openprinttag' })
    expect(tagHolds([opt], sent, read({ spool: holder(SPOOL, 3), decoded }), { kind: 'spool', id: SPOOL })).toEqual({ kind: 'openprinttag' })
    expect(tagHolds([json], sent, read({ openprinttag: { format: 'openprinttag' } }), { kind: 'spool', id: SPOOL })).toEqual({ kind: 'openprinttag' })
  })

  it("lets a spool's own record be written again", () => {
    expect(tagHolds([json], sent, read({ spool: holder(SPOOL, 3), decoded, next: 'open_spool' }), { kind: 'spool', id: SPOOL })).toBeNull()
  })

  it("names another spool's record by the spool that holds the tag", () => {
    expect(tagHolds([json], sent, read({ spool: holder(OTHER, 5), decoded, next: 'open_spool' }), { kind: 'spool', id: SPOOL })).toEqual({ kind: 'other_spool', spool: 'spool #5' })
  })

  it('counts a spool record that no spool holds as another spool’s', () => {
    expect(tagHolds([json], sent, read({ decoded }), { kind: 'spool', id: SPOOL })).toEqual({ kind: 'unbound_spool' })
  })

  it('guards every spool record for a write with no target, as an agent’s', () => {
    expect(tagHolds([json], sent, read({ spool: holder(SPOOL, 3), decoded }))).toEqual({ kind: 'other_spool', spool: 'spool #3' })
  })

  it('names a code the records resolve to, unless it is the thing written', () => {
    const place = read({ next: 'open_code', resolved: { kind: 'location', id: PLACE, code: 'L-4', name: 'Shelf', archived: false } })
    expect(tagHolds([url], sent, place, { kind: 'location', id: PLACE })).toBeNull()
    expect(tagHolds([url], sent, place, { kind: 'spool', id: SPOOL })).toEqual({ kind: 'other_format', names: 'Place L-4' })
    const spool = read({ next: 'open_code', resolved: { kind: 'spool', id: OTHER, code: 'S-5', name: null, archived: false } })
    expect(tagHolds([url], sent, spool, { kind: 'spool', id: SPOOL })).toEqual({ kind: 'other_spool', spool: 'spool S-5' })
    expect(tagHolds([url], sent, spool, { kind: 'spool', id: OTHER })).toBeNull()
  })

  it('reads the code in the records of a tag a spool holds, where the server resolves none', () => {
    // The server resolves a code only on a tag no spool holds (`tags.py`): here spool #3 holds it.
    const bound = read({ spool: holder(SPOOL, 3), next: 'open_spool' })
    expect(tagHolds([text(`scadbuddy:spool:${OTHER}`)], sent, bound, { kind: 'spool', id: SPOOL })).toEqual({ kind: 'other_spool', spool: null })
    expect(tagHolds([url5], sent, bound, { kind: 'spool', id: SPOOL })).toEqual({ kind: 'other_spool', spool: 'spool S-5' })
    expect(tagHolds([text('U-3')], sent, bound, { kind: 'spool', id: SPOOL })).toEqual({ kind: 'other_format', names: 'Unit U-3' })
    expect(tagHolds([text('L-4')], sent, bound, { kind: 'spool', id: SPOOL })).toEqual({ kind: 'other_format', names: 'Place L-4' })
    // The spool's own record on its own tag needs no question.
    expect(tagHolds([text(`scadbuddy:spool:${SPOOL}`)], sent, bound, { kind: 'spool', id: SPOOL })).toBeNull()
    expect(tagHolds([url3], sent, bound, { kind: 'spool', id: SPOOL })).toBeNull()
    // Another spool's tag that names its own spool is that spool's record.
    expect(tagHolds([url3], sent, bound, { kind: 'spool', id: OTHER })).toEqual({ kind: 'other_spool', spool: 'spool #3' })
    expect(tagHolds([text(`scadbuddy:spool:${SPOOL}`)], sent, bound, { kind: 'spool', id: OTHER })).toEqual({ kind: 'other_spool', spool: 'spool #3' })
  })

  it('counts any other record as another format, the tag’s own spool included', () => {
    expect(tagHolds([url], sent, read({}), { kind: 'spool', id: SPOOL })).toEqual({ kind: 'other_format', names: null })
    expect(tagHolds([url], sent, read({ spool: holder(SPOOL, 3), next: 'open_spool' }), { kind: 'spool', id: SPOOL })).toEqual({ kind: 'other_format', names: null })
  })

  it('asks before it writes over a record with no code on the tag of the spool written (#9585)', () => {
    // The binding is the spool's, but the record is not: no code and no spool record that ScadBuddy
    // reads as the spool's own. The write replaces it, so the person is asked, as for any other data.
    const own = read({ spool: holder(SPOOL, 3), next: 'open_spool' })
    for (const record of [text('Shelf B3, bin 2'), json]) {
      const holds = tagHolds([record], sent, own, { kind: 'spool', id: SPOOL })
      expect(holds).toEqual({ kind: 'other_format', names: null })
      expect(holdsText(holds!)).toBe('This tag holds data in another format.')
    }
  })
})

describe('askOverwrite (#8068)', () => {
  it("answers the person's choice and takes the question away", async () => {
    const shown: (OverwriteAsk | null)[] = []
    const answer = askOverwrite({ kind: 'openprinttag' }, new AbortController().signal, (ask) => shown.push(ask))
    shown[0]!.answer(true)
    expect(await answer).toBe(true)
    expect(shown.at(-1)).toBeNull()
  })

  it('answers no when the run stops first', async () => {
    const stop = new AbortController()
    const shown: (OverwriteAsk | null)[] = []
    const answer = askOverwrite({ kind: 'openprinttag' }, stop.signal, (ask) => shown.push(ask))
    stop.abort()
    expect(await answer).toBe(false)
    expect(shown.at(-1)).toBeNull()
  })
})

describe('holdsText (#8068)', () => {
  it('says what the tag holds in one sentence', () => {
    expect(holdsText({ kind: 'openprinttag' })).toBe('This tag holds OpenPrintTag data.')
    expect(holdsText({ kind: 'other_spool', spool: 'spool #5' })).toBe('This tag holds the record of spool #5.')
    expect(holdsText({ kind: 'other_spool', spool: null })).toBe('This tag holds the record of another spool.')
    expect(holdsText({ kind: 'unbound_spool' })).toBe('This tag holds a spool record that no ScadBuddy spool holds.')
    expect(holdsText({ kind: 'other_format', names: 'Place L-4' })).toBe('This tag holds other data: it opens Place L-4.')
    expect(holdsText({ kind: 'other_format', names: null })).toBe('This tag holds data in another format.')
  })
})

describe('blankCheck (#9566)', () => {
  const reading = (records: WireRecord[], tag?: Reading['tag']): Reading => ({ uid: '04:a1', records, ...(tag ? { tag } : {}) })

  it('cannot check a tag that reads as blank in a browser, which cannot read raw memory', () => {
    expect(blankCheck(reading([]), sent)).toBe('unchecked')
    expect(blankCheck(reading([empty]), sent)).toBe('unchecked')
    // The app could not read the tag's raw memory (another chip, or the read failed).
    expect(blankCheck(reading([], { tech: 'ndef_formatable', raw_memory: null }), sent)).toBe('unchecked')
  })

  it('names data the app found outside an NDEF message', () => {
    expect(blankCheck(reading([], { tech: 'ndef_formatable', raw_memory: 'data' }), sent)).toBe('raw_data')
  })

  it('has nothing to say when the app found the memory blank, or the tag holds records', () => {
    expect(blankCheck(reading([], { raw_memory: 'blank' }), sent)).toBeNull()
    expect(blankCheck(reading([empty], { raw_memory: 'ndef' }), sent)).toBeNull()
    // Records are the write guard's (tagHolds), whatever the raw memory holds.
    expect(blankCheck(reading([json]), sent)).toBeNull()
    expect(blankCheck(reading([json], { raw_memory: 'data' }), sent)).toBeNull()
    expect(blankCheck(reading([empty]), [empty])).toBeNull()
  })

  it('says the backup does not keep data outside an NDEF message', () => {
    expect(holdsText({ kind: 'raw_data' })).toBe("This tag holds data outside an NDEF message, maybe another app's.")
    expect(backupKeeps({ kind: 'raw_data' })).toBe(false)
    expect(backupKeeps({ kind: 'openprinttag' })).toBe(true)
  })
})
