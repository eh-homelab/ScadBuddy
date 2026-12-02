import type { Resolved, TagReadResult } from '../api/filament'
import type { WireRecord } from './webNfc'

/**
 * #9484 — the scan page's batch (spec `docs/superpowers/specs/2026-12-02-batch-scan-design.md`):
 * a list of rows, one for each spool, place or code read. A Bambu spool has two tags with one
 * tray UUID, so its row is keyed by the tray UUID and holds one read for each tag. The batch
 * is kept in `localStorage`, so a reload or a WebView restart keeps it.
 */

/**
 * One tap or scan: the tag's UID, or the code a camera or a label gave. `at` is an ISO time.
 * `records` are the tag's records, which a Retry posts again.
 */
export type BatchRead = { uid: string | null; code: string | null; at: string; records?: WireRecord[] }

export type BatchMarkKind = 'spool_made' | 'invoiced' | 'moved' | 'photo' | 'assistant' | 'refused'
/** What an action did to a row, such as "Moved to Shelf 2". */
export type BatchMark = { kind: BatchMarkKind; text: string; at: string }

export type BatchRow = {
  key: string
  reads: BatchRead[]
  result: TagReadResult | null
  resolved: Resolved | null
  /** Why the read failed; the row offers Retry. */
  error: string | null
  spoolId: string | null
  /** The best-ranked spool a new tag may belong to: shown, accepted or hidden. */
  candidate: 'open' | 'accepted' | 'hidden' | null
  marks: BatchMark[]
}

/**
 * `rows` are oldest first. `armedSecondTag` is the key of the row whose second tag the next read
 * must be. `confirmed` is set once the person said the count is right.
 */
export type Batch = { rows: BatchRow[]; phase: 'collect' | 'review'; taps: number; armedSecondTag: string | null; confirmed?: boolean }

export const BATCH_KEY = 'scadbuddy.scan.batch'
export const OTHER_SPOOL = 'This tag is from another spool.'

export const emptyBatch = (): Batch => ({ rows: [], phase: 'collect', taps: 0, armedSecondTag: null })

/** The row's key: the tray UUID of a Bambu spool, else the tag's UID, else the code. */
export function rowKeyOf(result: TagReadResult | null, uid: string | null, code: string | null): string {
  const tray = result?.tag?.tray_uuid ?? trayOf(result)
  if (tray) return tray
  if (uid) return `uid:${uid}`
  return `code:${code ?? ''}`
}

function trayOf(result: TagReadResult | null): string | null {
  const tray = result?.bambu?.tray_uid
  return typeof tray === 'string' && tray ? tray : null
}

/** The spool a read names: the spool that holds the tag, or the spool a code names. */
const spoolOf = (result: TagReadResult | null, resolved: Resolved | null): string | null =>
  result?.spool?.id ?? (resolved?.kind === 'spool' ? resolved.id : null)

/** A new tag's ranked candidates are shown until the person accepts or hides the best one. */
const hasCandidates = (result: TagReadResult | null) => {
  const list = (result as { candidates?: unknown } | null)?.candidates
  return !result?.spool && Array.isArray(list) && list.length > 0
}

const sameRead = (one: BatchRead, other: BatchRead) => (one.uid ? one.uid === other.uid : !other.uid && one.code === other.code)

/**
 * Put one read's answer in the batch without counting a tap: a Retry, or the work of `addRead`.
 * The answer goes to the row with the same key, and to a row that holds this read already
 * (a failed read whose answer now names a tray); those rows become one row with the new key.
 */
export function answerRead(batch: Batch, read: BatchRead, result: TagReadResult | null, resolved: Resolved | null, error: string | null): Batch {
  const key = rowKeyOf(result, read.uid, read.code)
  const matches = batch.rows.filter((row) => row.key === key || row.reads.some((one) => sameRead(one, read)))
  if (matches.length === 0) {
    const row: BatchRow = { key, reads: [read], result, resolved, error, spoolId: spoolOf(result, resolved), candidate: hasCandidates(result) ? 'open' : null, marks: [] }
    return { ...batch, rows: [...batch.rows, row] }
  }
  const first = matches[0]!
  const reads = matches.flatMap((row) => row.reads)
  if (!reads.some((one) => sameRead(one, read))) reads.push(read)
  const unique = reads.filter((one, index) => reads.findIndex((other) => sameRead(one, other)) === index)
  const merged: BatchRow = {
    ...first,
    key,
    reads: unique,
    // A failed read keeps the answer the row had; a good read is the newer answer.
    result: error ? first.result : result ?? first.result,
    resolved: error ? first.resolved : resolved ?? first.resolved,
    error: error && !first.result && !first.resolved ? error : null,
    spoolId: spoolOf(result, resolved) ?? matches.find((row) => row.spoolId)?.spoolId ?? null,
    candidate: first.candidate ?? (hasCandidates(result) ? 'open' : null),
    marks: matches.flatMap((row) => row.marks),
  }
  const dropped = new Set(matches.slice(1))
  return { ...batch, rows: batch.rows.filter((row) => !dropped.has(row)).map((row) => (row === first ? merged : row)) }
}

/**
 * One tap's answer: a new row, or the row of the same spool or code. With a second tag armed,
 * a read of another spool is refused and changes nothing; a read of that spool disarms.
 */
export function addRead(batch: Batch, read: BatchRead, result: TagReadResult | null, resolved: Resolved | null, error: string | null): { batch: Batch; refused: string | null } {
  const armed = batch.armedSecondTag
  if (armed && rowKeyOf(result, read.uid, read.code) !== armed) return { batch, refused: OTHER_SPOOL }
  const next = answerRead({ ...batch, taps: batch.taps + 1 }, read, result, resolved, error)
  return { batch: armed ? { ...next, armedSecondTag: null } : next, refused: null }
}

export const undoLast = (batch: Batch): Batch => ({ ...batch, rows: batch.rows.slice(0, -1) })

export const count = (batch: Batch): number => batch.rows.length

export const tagsRead = (row: BatchRow): number => new Set(row.reads.map((one) => one.uid).filter(Boolean)).size

export const isBambu = (row: BatchRow): boolean => row.result?.tag?.kind === 'bambu_mifare' || trayOf(row.result) !== null

export const setRow = (batch: Batch, key: string, change: Partial<BatchRow>): Batch => ({
  ...batch,
  rows: batch.rows.map((row) => (row.key === key ? { ...row, ...change } : row)),
})

export const addMark = (batch: Batch, keys: string[], mark: BatchMark): Batch => ({
  ...batch,
  rows: batch.rows.map((row) => (keys.includes(row.key) ? { ...row, marks: [...row.marks, mark] } : row)),
})

/** The kept batch, or null when there is none or it cannot be read. */
export function loadBatch(): Batch | null {
  try {
    const text = localStorage.getItem(BATCH_KEY)
    if (!text) return null
    const value = JSON.parse(text) as Partial<Batch> | null
    if (!value || !Array.isArray(value.rows) || (value.phase !== 'collect' && value.phase !== 'review') || typeof value.taps !== 'number') return null
    return { rows: value.rows, phase: value.phase, taps: value.taps, armedSecondTag: value.armedSecondTag ?? null, ...(value.confirmed ? { confirmed: true } : {}) }
  } catch {
    return null
  }
}

/** Keep the batch; null clears it. A blocked storage keeps the batch for this page only. */
export function saveBatch(batch: Batch | null): void {
  try {
    if (batch) localStorage.setItem(BATCH_KEY, JSON.stringify(batch))
    else localStorage.removeItem(BATCH_KEY)
  } catch {
    // A blocked storage keeps the batch for this page only.
  }
}
