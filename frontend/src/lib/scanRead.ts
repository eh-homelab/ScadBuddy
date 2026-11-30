import type { InputField } from './flowInputs'
import { misfit, refusal } from './scanMisfit'
import { decodeText, type WireRecord } from './webNfc'

/**
 * #8550 — what one read (a camera's QR code, a tag's record, a scanner's typing) names, on the
 * device: a spool's or a place's code, folded as `GET /codes/{code}` folds it (`codes/parse.py`
 * `parse_code`: `s36`, `S36` and `S-036` are `S-36`), or the spool id of an old label's
 * `scadbuddy:spool:<uuid>`, which holds no code. The rules' cases are
 * `test-fixtures/flows/scan-read-vectors.json`, which the server's test runs too.
 */
export type Read = { kind: 'spool' | 'location'; code: string } | { kind: 'spool'; id: string }

const KIND: Record<string, 'spool' | 'location'> = { S: 'spool', L: 'location' }
/** `parse_code`'s shape, and PostgreSQL's `integer` maximum. */
const CODE = /^([A-Z])-?([0-9]{1,10})$/
const MAX_NUMBER = 2 ** 31 - 1
/** As the server reads a tag's text (`filament/tag_codes.py` `_SPOOL_TEXT`). */
const SPOOL_TEXT = /^scadbuddy:spool:([0-9a-f-]{36})$/i

/** The code a label's address holds: the last segment after an `x` segment, as `tag_codes.py` `_code_in_url` reads it. */
function codeInUrl(text: string): string | null {
  let url: URL
  try {
    url = new URL(text)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
  const segments = url.pathname.split('/').filter(Boolean)
  if (segments.length < 2 || segments.at(-2) !== 'x') return null
  try {
    return decodeURIComponent(segments.at(-1)!)
  } catch {
    return null
  }
}

/** What `text` names, or null when it is no spool or place read (a type's code, a maker's barcode, any other text). */
export function parseRead(text: string): Read | null {
  const trimmed = text.trim()
  const spool = SPOOL_TEXT.exec(trimmed)
  if (spool) return { kind: 'spool', id: spool[1]!.toLowerCase() }
  const code = /^https?:\/\//i.test(trimmed) ? codeInUrl(trimmed) : trimmed
  const found = code === null ? null : CODE.exec(code.trim().toUpperCase())
  if (!found) return null
  const kind = KIND[found[1]!]
  const number = Number(found[2])
  if (!kind || number < 1 || number > MAX_NUMBER) return null
  return { kind, code: `${found[1]}-${number}` }
}

/**
 * Whether a field that expects `expects` takes the read, decided at once: `ok`, the reason it
 * does not, or `lookup` for an old spool label in a field that names codes but not the spool
 * kind, as only the spool's number can tell. The server stays the authority on the answer: it
 * also refuses a code that names nothing, or an archived row.
 */
export type ReadCheck = { ok: true } | { ok: false; reason: string } | { ok: 'lookup' }

export function checkRead(read: Read, expects: InputField['expects']): ReadCheck {
  if ('code' in read) {
    const why = misfit(read, expects)
    return why ? { ok: false, reason: why } : { ok: true }
  }
  const kinds = expects?.kinds ?? []
  const codes = expects?.codes ?? []
  if ((kinds.length === 0 && codes.length === 0) || kinds.includes('spool')) return { ok: true }
  if (codes.length > 0) return { ok: 'lookup' }
  return { ok: false, reason: refusal('This label', 'spool', expects) }
}

const hexBytes = (hex: string) => Uint8Array.from(hex.match(/../g) ?? [], (pair) => parseInt(pair, 16))

/** The texts a tag's records hold, in order: each URL record's address and each text record's text. */
export function readTexts(records: readonly WireRecord[]): string[] {
  return records.flatMap((record) => {
    if (record.record_type !== 'url' && record.record_type !== 'text') return []
    const bytes = hexBytes(record.data_hex)
    const text = decodeText(bytes, record.record_type === 'text' ? (record.encoding ?? 'utf-8') : 'utf-8')
    return text === null ? [] : [text]
  })
}
