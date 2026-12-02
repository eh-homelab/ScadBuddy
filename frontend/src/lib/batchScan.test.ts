import { afterEach, describe, expect, it } from 'vitest'
import type { TagReadResult } from '../api/filament'
import { addMark, addRead, answerRead, BATCH_KEY, count, emptyBatch, isBambu, loadBatch, rowKeyOf, saveBatch, setRow, tagsRead, undoLast, type Batch, type BatchRead } from './batchScan'

const at = '2026-12-02T10:00:00.000Z'
const read = (uid: string | null, code: string | null = null): BatchRead => ({ uid, code, at })
/** A new Bambu tag of the tray `tray`. */
const bambu = (tray: string): TagReadResult =>
  ({ next: 'bind_or_create', spool: null, decoded: null, draft: null, tag: null, bambu: { tray_uid: tray } }) as TagReadResult
/** A known tag of the tray `tray`. */
const known = (tray: string): TagReadResult =>
  ({ next: 'open_spool', spool: null, decoded: null, draft: null, bambu: null, tag: { tray_uuid: tray } }) as unknown as TagReadResult

afterEach(() => localStorage.clear())

describe('batchScan', () => {
  it('two tags of one spool make one row', () => {
    let batch = emptyBatch()
    batch = addRead(batch, read('AA'), known('T1'), null, null).batch
    batch = addRead(batch, read('BB'), known('T1'), null, null).batch
    expect(count(batch)).toBe(1)
    expect(tagsRead(batch.rows[0]!)).toBe(2)
    expect(batch.taps).toBe(2)
    expect(batch.rows[0]!.key).toBe('T1')
  })

  it('a Bambu tag is keyed by its tray UID when no tag row exists', () => {
    expect(rowKeyOf(bambu('T9'), 'AA', null)).toBe('T9')
    const batch = addRead(emptyBatch(), read('AA'), bambu('T9'), null, null).batch
    expect(isBambu(batch.rows[0]!)).toBe(true)
  })

  it('a retry answers its row and counts no tap', () => {
    let batch = addRead(emptyBatch(), read('AA'), null, null, 'No network').batch
    batch = answerRead(batch, read('AA'), known('T1'), null, null)
    expect(count(batch)).toBe(1)
    expect(batch.rows[0]).toMatchObject({ key: 'T1', error: null })
    expect(batch.taps).toBe(1)
  })

  it('the same tag twice adds no read', () => {
    let batch = emptyBatch()
    batch = addRead(batch, read('AA'), null, null, null).batch
    batch = addRead(batch, read('AA'), null, null, null).batch
    expect(count(batch)).toBe(1)
    expect(batch.rows[0]!.reads).toHaveLength(1)
    expect(batch.taps).toBe(2)
  })

  it('a code row is keyed by its code', () => {
    expect(rowKeyOf(null, null, 'L-12')).toBe('code:L-12')
    expect(rowKeyOf(null, 'AA', null)).toBe('uid:AA')
  })

  it('an armed second tag refuses another spool', () => {
    let batch = addRead(emptyBatch(), read('AA'), known('A'), null, null).batch
    batch = { ...batch, armedSecondTag: 'A' }
    const out = addRead(batch, read('CC'), known('B'), null, null)
    expect(out.refused).toBe('This tag is from another spool.')
    expect(out.batch.rows).toEqual(batch.rows)
    expect(out.batch.armedSecondTag).toBe('A')
  })

  it('an armed second tag takes its own spool and disarms', () => {
    let batch = addRead(emptyBatch(), read('AA'), known('A'), null, null).batch
    batch = { ...batch, armedSecondTag: 'A' }
    const out = addRead(batch, read('BB'), known('A'), null, null)
    expect(out.refused).toBeNull()
    expect(out.batch.armedSecondTag).toBeNull()
    expect(tagsRead(out.batch.rows[0]!)).toBe(2)
  })

  it('a failed read is a row with its error', () => {
    const batch = addRead(emptyBatch(), read('AA'), null, null, 'No network').batch
    expect(batch.rows[0]).toMatchObject({ key: 'uid:AA', error: 'No network', result: null })
  })

  it('an answer for a pending or failed row takes that row and its new key', () => {
    let batch = addRead(emptyBatch(), read('AA'), null, null, 'No network').batch
    batch = addRead(batch, read('AA'), known('X'), null, null).batch
    expect(count(batch)).toBe(1)
    expect(batch.rows[0]).toMatchObject({ key: 'X', error: null })
    batch = addRead(emptyBatch(), read(null, 'L-12'), null, null, 'No network').batch
    batch = addRead(batch, read(null, 'L-12'), null, { kind: 'location', code: 'L-12', id: 'l1', name: 'Shelf 2', archived: false }, null).batch
    expect(count(batch)).toBe(1)
    expect(batch.rows[0]).toMatchObject({ error: null, resolved: { name: 'Shelf 2' } })
  })

  it('undoLast removes the newest row', () => {
    let batch = addRead(emptyBatch(), read(null, 'S-1'), null, null, null).batch
    batch = addRead(batch, read(null, 'S-2'), null, null, null).batch
    expect(undoLast(batch).rows.map((row) => row.key)).toEqual(['code:S-1'])
  })

  it('setRow and addMark change only the named rows', () => {
    let batch = addRead(emptyBatch(), read(null, 'S-1'), null, null, null).batch
    batch = addRead(batch, read(null, 'S-2'), null, null, null).batch
    batch = setRow(batch, 'code:S-1', { spoolId: 's1' })
    batch = addMark(batch, ['code:S-2'], { kind: 'moved', text: 'Moved to Shelf 2', at })
    expect(batch.rows[0]).toMatchObject({ spoolId: 's1', marks: [] })
    expect(batch.rows[1]!.marks).toEqual([{ kind: 'moved', text: 'Moved to Shelf 2', at }])
  })

  it('save and load round trip', () => {
    let batch: Batch = addRead(emptyBatch(), read(null, 'S-1'), null, null, null).batch
    batch = addMark({ ...batch, phase: 'review' }, ['code:S-1'], { kind: 'photo', text: 'Photo added', at })
    saveBatch(batch)
    expect(loadBatch()).toEqual(batch)
    saveBatch(null)
    expect(loadBatch()).toBeNull()
  })

  it('loadBatch answers null for unreadable JSON', () => {
    localStorage.setItem(BATCH_KEY, '{not json')
    expect(loadBatch()).toBeNull()
    localStorage.setItem(BATCH_KEY, '{"rows": 3}')
    expect(loadBatch()).toBeNull()
  })
})
