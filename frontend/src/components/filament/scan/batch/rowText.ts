import { count, type Batch, type BatchRow } from '../../../../lib/batchScan'
import type { BambuTag } from '../BambuFields'

/** What a new tag holds of its spool: material, colour and label weight, from the Bambu fields, else the decoded record. */
export function tagSpool(row: BatchRow): { material: string | null; colour: string | null; weight: number | null } {
  const bambu = (row.result?.bambu ?? null) as BambuTag | null
  const decoded = row.result?.decoded ?? null
  return {
    material: bambu?.detailed_filament_type || bambu?.filament_type || [decoded?.material, decoded?.subtype].filter(Boolean).join(' ') || null,
    colour: bambu?.color || decoded?.rgba || null,
    weight: bambu?.spool_weight_g || decoded?.label_weight_g || row.result?.draft?.label_weight_g || null,
  }
}

export type RowKind = 'spool' | 'new_tag' | 'place' | 'code' | 'failed' | 'none'

/** What the row is: a known spool, a tag no spool holds, a place, another code, a failed read, or a tag with no serial number. */
export function rowKind(row: BatchRow): RowKind {
  if (row.spoolId) return 'spool'
  if (row.error && !row.result && !row.resolved) return 'failed'
  const resolved = row.resolved ?? row.result?.resolved ?? null
  if (resolved) return resolved.kind === 'location' ? 'place' : 'code'
  if (row.result?.next === 'bind_or_create') return 'new_tag'
  if (row.result?.next === 'none') return 'none'
  return row.reads.some((one) => one.code) ? 'code' : 'none'
}

/** The code the row is known by: `S-36`, `L-12`, or the scanned text. */
export function rowCode(row: BatchRow): string | null {
  const spool = row.result?.spool
  if (spool) return `S-${spool.number}`
  const resolved = row.resolved ?? row.result?.resolved ?? null
  if (resolved) return resolved.code
  return row.reads.find((one) => one.code)?.code ?? null
}

/** The row's one-line label: "S-36 Spool #36", "L-12 Shelf 2", "New: PLA Basic, #FFFFFFFF, 1000 g". */
export function rowLabel(row: BatchRow): string {
  const kind = rowKind(row)
  const resolved = row.resolved ?? row.result?.resolved ?? null
  if (kind === 'spool') {
    const number = row.result?.spool?.number ?? (resolved?.kind === 'spool' ? resolved.code.replace(/^S-/, '') : null)
    return `${rowCode(row) ?? ''} Spool #${number ?? '?'}`.trim()
  }
  if (kind === 'place' || kind === 'code') {
    if (resolved) return `${resolved.code} ${resolved.name ?? ''}`.trim()
    return rowCode(row) ?? 'A code'
  }
  if (kind === 'new_tag') {
    const { material, colour, weight } = tagSpool(row)
    const parts = [material, colour, weight ? `${weight} g` : null].filter(Boolean)
    return parts.length > 0 ? `New: ${parts.join(', ')}` : 'New tag'
  }
  if (kind === 'failed') return row.reads.at(-1)?.uid ? `Tag ${row.reads.at(-1)!.uid}` : rowCode(row) ?? 'A read'
  return 'A tag with no serial number'
}

/** Whether the row is a spool, or a tag that can become one. */
export const isSpoolLike = (row: BatchRow) => rowKind(row) === 'spool' || rowKind(row) === 'new_tag'

export const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

/** "6 spools from 8 taps": rows, named spools when each row is a spool or a new tag. */
export function countText(batch: Batch): string {
  const spools = batch.rows.every((row) => rowKind(row) === 'spool' || rowKind(row) === 'new_tag')
  return `${spools ? plural(count(batch), 'spool', 'spools') : plural(count(batch), 'item', 'items')} from ${plural(batch.taps, 'tap', 'taps')}`
}
