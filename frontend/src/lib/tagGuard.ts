/**
 * #8068 — the write guard: what a tag holds that a write would replace. A tag that holds exactly
 * the records to write is never guarded. A tag that holds OpenPrintTag data, another spool's
 * record, or data in another format needs the person's confirmation first (plan
 * `docs/superpowers/plans/2026-12-02-tag-write-guard.md`). A tag that reads as blank needs it
 * only when the ScadBuddy app found other data in its raw memory (#9566, `blankCheck`).
 */
import type { Resolved, TagReadResult } from '../api/filament'
import { codeLabel } from './resolvedCode'
import { decodeText, sameRecords, type Reading, type WireRecord } from './webNfc'

/** The OpenPrintTag record's media type (`tools/go/core/internal/openprinttag` `MediaType`). */
const OPENPRINTTAG = 'application/vnd.openprinttag'

export type TagHolds =
  /** An `application/vnd.openprinttag` record. */
  | { kind: 'openprinttag' }
  /** A spool record that is not the spool written: `spool` names it ("spool #5", "spool S-5"), null when the page cannot name it. */
  | { kind: 'other_spool'; spool: string | null }
  /** A decoded spool record (OpenSpool, OpenTag3D) on a tag that no ScadBuddy spool holds. */
  | { kind: 'unbound_spool' }
  /** Any other record: `names` is the thing a code in it opens ("Place L-4"), null for none. */
  | { kind: 'other_format'; names: string | null }
  /**
   * #9566: no record but empty ones, and the ScadBuddy app found other data in the tag's raw
   * memory, outside an NDEF message (`TagInfo.raw_memory` `data`). The backup does not keep it.
   */
  | { kind: 'raw_data' }

/** The thing whose records a write puts on the tag. A write with none (an agent's) owns no record on any tag. */
export interface WriteTarget {
  kind: Resolved['kind']
  id: string
}

/** Whether the tag holds a record other than an empty one, and not exactly the records to write. */
export function holdsData(records: readonly WireRecord[], written: readonly WireRecord[]): boolean {
  return records.some((one) => one.record_type !== 'empty') && !sameRecords(records, written)
}

/**
 * #9566 — what a write can know of a tag that reads as blank (no record but empty ones), whose
 * raw memory can hold another app's data outside an NDEF message. `raw_data`: the ScadBuddy app
 * read the raw memory and found such data, so the guard asks. `unchecked`: the reader could not
 * read the raw memory (Web NFC never can), so the page says it cannot check, and the write goes
 * on. Null when the tag holds records (`tagHolds` decides), holds the records to write, or the
 * app found the memory blank.
 */
export function blankCheck(now: Reading, written: readonly WireRecord[]): 'raw_data' | 'unchecked' | null {
  if (now.records.some((one) => one.record_type !== 'empty') || sameRecords(now.records, written)) return null
  const raw = now.tag?.raw_memory
  if (raw === 'data') return 'raw_data'
  return raw === 'blank' || raw === 'ndef' ? null : 'unchecked'
}

/** Whether the backup keeps what the write would replace: it holds the tag's NDEF records only. */
export const backupKeeps = (holds: TagHolds) => holds.kind !== 'raw_data'

/** Whether a record is an OpenPrintTag record. */
export const isOpenPrintTag = (record: WireRecord) => record.media_type?.trim().toLowerCase() === OPENPRINTTAG

/** The noun of each code prefix, as `resolvedCode.ts` `codeLabel` names the thing. */
const PREFIX_NOUN: Record<string, string> = { L: 'Place', S: 'Spool', T: 'Type', I: 'Item', K: 'Kind', U: 'Unit' }

/** A typed code, as `backend/scadbuddy/codes/parse.py` `parse_code` reads it: any case, the dash optional. */
function parseCode(text: string): { prefix: string; number: number } | null {
  const found = /^([A-Z])-?([0-9]{1,10})$/.exec(text.trim().toUpperCase())
  if (!found) return null
  const number = Number(found[2])
  return number >= 1 && number <= 2 ** 31 - 1 ? { prefix: found[1]!, number } : null
}

const TEXT_ENCODINGS = new Set(['utf-8', 'utf-16', 'utf-16le', 'utf-16be'])
const SPOOL_TEXT = /^scadbuddy:spool:([0-9a-f-]{36})$/i

const textOf = (record: WireRecord, encoding: string) => decodeText(new Uint8Array(record.data_hex.match(/../g)?.map((pair) => parseInt(pair, 16)) ?? []), encoding)

/**
 * The typed code, or the spool id of a `scadbuddy:spool:<id>` text, that the first record naming
 * one carries, as `backend/scadbuddy/filament/tag_codes.py` `code_in` reads it: a `url` record
 * whose path ends `x/<code>`, or a `text` record that holds a code or a spool id.
 */
export function codeIn(records: readonly WireRecord[]): { prefix: string; number: number } | { spoolId: string } | null {
  for (const record of records) {
    if (record.record_type === 'url') {
      const href = textOf(record, 'utf-8')
      if (href === null) continue
      let path: string
      try {
        path = new URL(href, 'https://tag.invalid').pathname
      } catch {
        continue
      }
      const segments = path.split('/').filter(Boolean)
      const code = segments.length >= 2 && segments.at(-2) === 'x' ? parseCode(decodeURIComponent(segments.at(-1)!)) : null
      if (code) return code
    } else if (record.record_type === 'text') {
      const encoding = (record.encoding ?? 'utf-8').toLowerCase()
      // Web NFC's encodings of a text record; `tag_codes.py` `decode_text` skips any other.
      if (!TEXT_ENCODINGS.has(encoding)) continue
      const value = textOf(record, encoding)?.replace(/^\uFEFF/, '').trim()
      if (!value) continue
      const code = parseCode(value)
      if (code) return code
      const spool = SPOOL_TEXT.exec(value)
      if (spool) return { spoolId: spool[1]!.toLowerCase() }
    }
  }
  return null
}

/**
 * What the write would replace, or null when nothing needs a confirmation. `read` is the
 * server's answer for the tag as it is (`POST /filament/tags/reads`, `tap: false`): the spool
 * that holds it, its decoded spool record and the code its records name.
 */
export function tagHolds(records: readonly WireRecord[], written: readonly WireRecord[], read: TagReadResult | null, target?: WriteTarget): TagHolds | null {
  if (!holdsData(records, written)) return null
  if (records.some(isOpenPrintTag) || read?.openprinttag) return { kind: 'openprinttag' }
  if (!read) return { kind: 'other_format', names: null }
  const own = (kind: Resolved['kind'], id: string) => target?.kind === kind && target.id === id
  const holder = read.spool
  if (read.decoded) {
    if (holder && own('spool', holder.id)) return null
    return holder ? { kind: 'other_spool', spool: `spool #${holder.number}` } : { kind: 'unbound_spool' }
  }
  // The server resolves no code on a tag a spool holds (`tags.py` `resolved`), so the page reads
  // the code from the records: the spool's own code on its own tag is its own record.
  const code = holder ? codeIn(records) : null
  if (holder && code) {
    if ('spoolId' in code) {
      if (own('spool', code.spoolId)) return null
      return { kind: 'other_spool', spool: code.spoolId === holder.id ? `spool #${holder.number}` : null }
    }
    if (code.prefix === 'S') {
      if (code.number !== holder.number) return { kind: 'other_spool', spool: `spool S-${code.number}` }
      return own('spool', holder.id) ? null : { kind: 'other_spool', spool: `spool #${holder.number}` }
    }
    const noun = PREFIX_NOUN[code.prefix]
    return { kind: 'other_format', names: `${noun ? `${noun} ` : ''}${code.prefix}-${code.number}` }
  }
  const named = read.resolved
  if (named) {
    if (own(named.kind, String(named.id))) return null
    if (named.kind === 'spool') return { kind: 'other_spool', spool: `spool ${named.code}` }
    return { kind: 'other_format', names: codeLabel(named) }
  }
  return { kind: 'other_format', names: null }
}

/** An open question: what the tag holds, and the answer to give. */
export interface OverwriteAsk {
  holds: TagHolds
  answer: (yes: boolean) => void
}

/**
 * Shows the question through `show` and resolves with the person's answer, or with no once
 * `signal` aborts first. `show(null)` takes the question away.
 */
export function askOverwrite(holds: TagHolds, signal: AbortSignal, show: (ask: OverwriteAsk | null) => void): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve(false)
    const done = (yes: boolean) => {
      signal.removeEventListener('abort', stop)
      show(null)
      resolve(yes)
    }
    const stop = () => done(false)
    signal.addEventListener('abort', stop, { once: true })
    show({ holds, answer: done })
  })
}

/** The sentence the question and a refusal start with. */
export function holdsText(holds: TagHolds): string {
  switch (holds.kind) {
    case 'openprinttag':
      return 'This tag holds OpenPrintTag data.'
    case 'other_spool':
      return holds.spool ? `This tag holds the record of ${holds.spool}.` : 'This tag holds the record of another spool.'
    case 'unbound_spool':
      return 'This tag holds a spool record that no ScadBuddy spool holds.'
    case 'other_format':
      return holds.names ? `This tag holds other data: it opens ${holds.names}.` : 'This tag holds data in another format.'
    case 'raw_data':
      return "This tag holds data outside an NDEF message, maybe another app's."
  }
}
