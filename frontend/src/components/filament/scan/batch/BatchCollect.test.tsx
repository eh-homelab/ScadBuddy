import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import type { Resolved, TagReadResult } from '../../../../api/filament'
import { addRead, emptyBatch, type Batch } from '../../../../lib/batchScan'
import { BatchCollect } from './BatchCollect'

const at = '2026-12-02T10:00:00.000Z'
const spool = { next: 'open_spool', spool: { id: 's36', number: 36, names: {} }, tag: null, decoded: null, draft: null } as unknown as TagReadResult
const place: Resolved = { kind: 'location', code: 'L-12', id: 'l12', name: 'Shelf 2', archived: false }
const newTag = (tray: string) =>
  ({ next: 'bind_or_create', spool: null, tag: null, decoded: null, draft: null, bambu: { tray_uid: tray, detailed_filament_type: 'PLA Basic', color: '#FFFFFFFF', spool_weight_g: 1000 } }) as unknown as TagReadResult

function sample(): Batch {
  let batch = emptyBatch()
  batch = addRead(batch, { uid: 'A1', code: null, at }, spool, null, null).batch
  batch = addRead(batch, { uid: null, code: 'L-12', at }, null, place, null).batch
  batch = addRead(batch, { uid: 'B1', code: null, at }, newTag('T7'), null, null).batch
  return batch
}

const props = (batch: Batch) => ({ batch, refused: null, onUndo: vi.fn(), onStop: vi.fn(), onArm: vi.fn(), onRetry: vi.fn() })

describe('BatchCollect (#9484)', () => {
  it('lists each row newest first with its label', () => {
    render(<BatchCollect {...props(sample())} />)
    const rows = within(screen.getByRole('list', { name: 'Scanned items' })).getAllByRole('listitem')
    expect(rows).toHaveLength(3)
    expect(rows[0]).toHaveTextContent('New: PLA Basic, #FFFFFFFF, 1000 g')
    expect(rows[1]).toHaveTextContent('L-12 Shelf 2')
    expect(rows[2]).toHaveTextContent('S-36 Spool #36')
    expect(screen.getByText('3 items from 3 taps')).toBeInTheDocument()
  })

  it('says how many tags of a Bambu spool were read and arms the second', async () => {
    const p = props(sample())
    render(<BatchCollect {...p} />)
    const bambu = screen.getAllByRole('listitem')[0]!
    expect(within(bambu).getByText('1 of 2 tags')).toBeInTheDocument()
    await userEvent.click(within(bambu).getByRole('button', { name: 'Scan second tag' }))
    expect(p.onArm).toHaveBeenCalledWith('T7')
  })

  it('counts spools when every row is a spool', () => {
    let batch = addRead(emptyBatch(), { uid: 'B1', code: null, at }, newTag('T7'), null, null).batch
    batch = addRead(batch, { uid: 'B2', code: null, at }, newTag('T7'), null, null).batch
    render(<BatchCollect {...props(batch)} />)
    expect(screen.getByText('1 spool from 2 taps')).toBeInTheDocument()
    expect(screen.getByText('2 of 2 tags')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Scan second tag' })).toBeNull()
  })

  it('shows a refused read under the armed row', () => {
    const batch = { ...sample(), armedSecondTag: 'T7' }
    render(<BatchCollect {...props(batch)} refused="This tag is from another spool." />)
    const bambu = screen.getAllByRole('listitem')[0]!
    expect(within(bambu).getByText('Hold the second tag of this spool to the phone.')).toBeInTheDocument()
    expect(within(bambu).getByRole('alert')).toHaveTextContent('This tag is from another spool.')
  })

  it('offers Retry on a failed read, Undo last and Stop', async () => {
    const batch = addRead(sample(), { uid: 'C1', code: null, at }, null, null, 'No network').batch
    const p = props(batch)
    render(<BatchCollect {...p} />)
    const failed = screen.getAllByRole('listitem')[0]!
    expect(failed).toHaveTextContent('No network')
    await userEvent.click(within(failed).getByRole('button', { name: 'Retry' }))
    expect(p.onRetry).toHaveBeenCalledWith('uid:C1')
    await userEvent.click(screen.getByRole('button', { name: 'Undo last' }))
    expect(p.onUndo).toHaveBeenCalled()
    await userEvent.click(screen.getByRole('button', { name: 'Stop' }))
    expect(p.onStop).toHaveBeenCalled()
  })
})
