import { ApiError } from '../../../../api/client'
import { addMark, setRow, type Batch, type BatchRow } from '../../../../lib/batchScan'
import type { PropertyValue } from '../../../entities/api'
import { fieldErrorsOf, refusalText } from '../../../entities/definedProperties'
import { spoolFromTag } from '../useSpoolFromTag'
import { rowKind } from './rowText'

/** A new tag this action can make a spool from: its draft names a spool type, and it has a UID to bind. */
export const canMake = (row: BatchRow) => rowKind(row) === 'new_tag' && !!row.result?.draft?.type_id && row.reads.some((one) => one.uid)

/** A new tag whose draft names no spool type: the person picks the type on its New tag card. */
export const needsType = (row: BatchRow) => rowKind(row) === 'new_tag' && !canMake(row)

/** Whether the selection holds a new tag, which an action that needs spools makes first. */
export const hasNewTags = (batch: Batch, keys: string[]) => batch.rows.some((row) => keys.includes(row.key) && rowKind(row) === 'new_tag')

const now = () => new Date().toISOString()

/**
 * #9484 — make a spool from each new tag among `keys` (`canMake`), one at a time: full
 * (`added_full`), with its label weight as grams left, and the tag bound to it. A made row
 * holds the spool and a `spool_made` mark; a refused create marks the row `refused` with the
 * reason, and the rest go on. Row keys do not change, so a caller can put the rows back.
 */
export async function makeSpools(batch: Batch, keys: string[], properties: Record<string, PropertyValue | null>): Promise<Batch> {
  let next = batch
  for (const row of batch.rows) {
    if (!keys.includes(row.key) || !canMake(row)) continue
    const draft = row.result!.draft!
    const read = row.reads.find((one) => one.uid)!
    try {
      const { spool, result, bindError } = await spoolFromTag(read.uid!, read.records ?? [], { ...draft, added_full: true, grams_left: draft.label_weight_g ?? null }, properties)
      next = setRow(next, row.key, { spoolId: spool.id, result: result ?? { ...row.result!, next: 'open_spool', spool }, candidate: row.candidate === 'open' ? 'hidden' : row.candidate })
      next = addMark(next, [row.key], { kind: 'spool_made', text: `Made spool #${spool.number}`, at: now() })
      if (bindError) next = addMark(next, [row.key], { kind: 'refused', text: `The tag was not bound to spool #${spool.number}: ${bindError}`, at: now() })
    } catch (cause) {
      const refused = fieldErrorsOf(cause)
      const text = refused ? refusalText(refused) : cause instanceof ApiError ? cause.detail : 'ScadBuddy could not make the spool.'
      next = addMark(next, [row.key], { kind: 'refused', text, at: now() })
    }
  }
  return next
}

/** Put the rows `done` holds for `keys` into the newest batch, which may have new reads since. */
export function applyRows(current: Batch, done: Batch, keys: string[]): Batch {
  return { ...current, rows: current.rows.map((row) => (keys.includes(row.key) ? (done.rows.find((one) => one.key === row.key) ?? row) : row)) }
}
