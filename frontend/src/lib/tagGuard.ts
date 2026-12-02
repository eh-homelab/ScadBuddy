/**
 * #8068 — the write guard: what a tag holds that a write would replace. A blank tag, or one that
 * holds exactly the records to write, is never guarded. Otherwise the tag holds OpenPrintTag
 * data, another spool's record, or data in another format, and the person confirms the write
 * first (plan `docs/superpowers/plans/2026-12-02-tag-write-guard.md`).
 */
import type { Resolved, TagReadResult } from '../api/filament'
import { codeLabel } from './resolvedCode'
import { sameRecords, type WireRecord } from './webNfc'

/** The OpenPrintTag record's media type (`tools/go/core/internal/openprinttag` `MediaType`). */
const OPENPRINTTAG = 'application/vnd.openprinttag'

export type TagHolds =
  /** An `application/vnd.openprinttag` record. */
  | { kind: 'openprinttag' }
  /** A spool record that is not the spool written: `spool` names it ("spool #5"), null when no spool holds it. */
  | { kind: 'other_spool'; spool: string | null }
  /** Any other record: `names` is the thing a code in it opens ("Place L-4"), null for none. */
  | { kind: 'other_format'; names: string | null }

/** The thing whose records a write puts on the tag. A write with none (an agent's) owns no record on any tag. */
export interface WriteTarget {
  kind: Resolved['kind']
  id: string
}

/** Whether the tag holds a record other than an empty one, and not exactly the records to write. */
export function holdsData(records: readonly WireRecord[], written: readonly WireRecord[]): boolean {
  return records.some((one) => one.record_type !== 'empty') && !sameRecords(records, written)
}

/** Whether a record is an OpenPrintTag record. */
export const isOpenPrintTag = (record: WireRecord) => record.media_type?.trim().toLowerCase() === OPENPRINTTAG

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
  if (read.decoded) {
    const holder = read.spool
    if (holder && own('spool', holder.id)) return null
    return { kind: 'other_spool', spool: holder ? `spool #${holder.number}` : null }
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
      return holds.spool ? `This tag holds the record of ${holds.spool}.` : 'This tag holds a spool record that no ScadBuddy spool holds.'
    case 'other_format':
      return holds.names ? `This tag holds other data: it opens ${holds.names}.` : 'This tag holds data in another format.'
  }
}
