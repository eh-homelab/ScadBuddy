import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { checkRead, parseRead, readTexts, type Read } from './scanRead'

/**
 * #8550 — `parseRead` and `checkRead` against the shared vectors, which
 * `backend/tests/tasks/test_scan_read_vectors.py` runs through the server's rule too.
 */
const { cases } = JSON.parse(readFileSync(`${import.meta.dirname}/../../../test-fixtures/flows/scan-read-vectors.json`, 'utf8')) as {
  cases: { text: string; expects: { kinds?: string[]; codes?: string[] }; read: Read | null; accepts?: boolean | null; reason?: string; only?: 'client' | 'server' }[]
}

describe('parseRead and checkRead (#8550)', () => {
  it.each(cases.filter((one) => one.only !== 'server'))('$text with $expects', (one) => {
    const read = parseRead(one.text)
    expect(read).toEqual(one.read)
    if (!read) return
    const check = checkRead(read, one.expects)
    if (one.accepts === true) expect(check).toEqual({ ok: true })
    else if (one.accepts === null) expect(check).toEqual({ ok: 'lookup' })
    else expect(check).toEqual({ ok: false, reason: one.reason })
  })
})

describe('readTexts', () => {
  const hex = (text: string) => Array.from(new TextEncoder().encode(text), (byte) => byte.toString(16).padStart(2, '0')).join('')
  const record = (record_type: string, text: string) => ({ record_type, media_type: null, id: null, encoding: record_type === 'text' ? 'utf-8' : null, lang: null, data_hex: hex(text) })

  it('gives the text of each url and text record, in order', () => {
    expect(readTexts([record('url', 'https://sb.example.com/x/L-4'), record('text', 'S-9'), record('mime', 'x')])).toEqual(['https://sb.example.com/x/L-4', 'S-9'])
  })
})
