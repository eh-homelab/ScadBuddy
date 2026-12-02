import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { HttpResponse, http } from 'msw'
import { useState } from 'react'
import { describe, expect, it, vi } from 'vitest'
import type { Resolved, TagReadResult } from '../../../../api/filament'
import { server } from '../../../../mocks/server'
import { addMark, addRead, emptyBatch, type Batch } from '../../../../lib/batchScan'
import { BatchReview, type BatchAction } from './BatchReview'

const at = '2026-12-02T10:00:00.000Z'
const spool = {
  next: 'open_spool',
  spool: { id: 's36', number: 36, rgba: '#00AA00FF', colour_name: 'Jade', grams_left: 412, names: { material: 'PLA', subtype: 'Basic', location: 'Shelf 2' } },
  tag: null,
  decoded: null,
  draft: null,
} as unknown as TagReadResult
const place: Resolved = { kind: 'location', code: 'L-12', id: 'l12', name: 'Shelf 2', archived: false }
const newTag = (tray: string, candidates: unknown[] = []) =>
  ({
    next: 'bind_or_create',
    spool: null,
    tag: null,
    decoded: null,
    draft: null,
    bambu: { tray_uid: tray, detailed_filament_type: 'PLA Silk', color: '#D4AF37FF', spool_weight_g: 1000 },
    candidates,
  }) as unknown as TagReadResult

function sample(): Batch {
  let batch = emptyBatch()
  batch = addRead(batch, { uid: 'A1', code: null, at }, spool, null, null).batch
  batch = addRead(batch, { uid: null, code: 'L-12', at }, null, place, null).batch
  batch = addRead(batch, { uid: 'B1', code: null, at }, newTag('T7', [{ spool_id: 's9', number: 9 }]), null, null).batch
  batch = addMark(batch, ['T7'], { kind: 'moved', text: 'Moved to Shelf 2', at })
  return { ...batch, phase: 'review' }
}

function Harness({ start, onAction = vi.fn(), onClear = vi.fn() }: { start: Batch; onAction?: (action: BatchAction, keys: string[]) => void; onClear?: () => void }) {
  const [batch, setBatch] = useState(start)
  return (
    <>
      <BatchReview batch={batch} onUpdate={(fn) => setBatch(fn)} onAction={onAction} onClear={onClear} />
      <output data-testid="phase">{batch.phase}</output>
    </>
  )
}

const confirmCount = async () => userEvent.click(screen.getByRole('button', { name: 'Yes' }))

describe('BatchReview (#9484)', () => {
  it('asks for the count first; Scan more goes back to collect', async () => {
    render(<Harness start={sample()} />)
    expect(screen.getByText('3 scanned. Is that the count?')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Scan more' }))
    expect(screen.getByTestId('phase')).toHaveTextContent('collect')
  })

  it("shows each row's details and marks after Yes", async () => {
    render(<Harness start={sample()} />)
    await confirmCount()
    const rows = within(screen.getByRole('list', { name: 'Batch' })).getAllByRole('listitem')
    expect(rows[0]).toHaveTextContent('S-36')
    expect(rows[0]).toHaveTextContent('PLA Basic')
    expect(rows[0]).toHaveTextContent('Jade')
    expect(rows[0]).toHaveTextContent('Shelf 2')
    expect(rows[0]).toHaveTextContent('412 g left')
    expect(rows[1]).toHaveTextContent('L-12')
    expect(rows[1]).toHaveTextContent('Shelf 2')
    expect(rows[2]).toHaveTextContent('PLA Silk')
    expect(rows[2]).toHaveTextContent('#D4AF37FF')
    expect(rows[2]).toHaveTextContent('1000 g')
    expect(rows[2]).toHaveTextContent('Moved to Shelf 2')
  })

  it('binds a tag to its candidate, or hides it', async () => {
    let bound: unknown = null
    server.use(
      http.post('/api/v1/filament/tags/reads', async ({ request }) => {
        bound = await request.json()
        return HttpResponse.json({ ...spool, spool: { id: 's9', number: 9, names: {}, grams_left: 100, rgba: null, colour_name: null } })
      }),
    )
    render(<Harness start={sample()} />)
    await confirmCount()
    const row = () => within(screen.getByRole('list', { name: 'Batch' })).getAllByRole('listitem')[2]!
    expect(row()).toHaveTextContent('May be spool #9')
    await userEvent.click(within(row()).getByRole('button', { name: 'This is #9' }))
    await waitFor(() => expect(row()).toHaveTextContent('S-9'))
    expect(bound).toMatchObject({ uid: 'B1', bind_spool_id: 's9' })
    expect(row()).not.toHaveTextContent('May be spool #9')
  })

  it('hides a candidate with Not this one', async () => {
    render(<Harness start={sample()} />)
    await confirmCount()
    const row = within(screen.getByRole('list', { name: 'Batch' })).getAllByRole('listitem')[2]!
    await userEvent.click(within(row).getByRole('button', { name: 'Not this one' }))
    expect(row).not.toHaveTextContent('May be spool #9')
  })

  it('selects rows and offers the actions that fit the selection', async () => {
    const onAction = vi.fn()
    render(<Harness start={sample()} onAction={onAction} />)
    await confirmCount()
    expect(screen.queryByRole('button', { name: 'Make spools' })).toBeNull()
    await userEvent.click(screen.getByRole('checkbox', { name: /L-12/ }))
    expect(screen.getByText('1 selected')).toBeInTheDocument()
    for (const name of ['Make spools', 'Add to invoice', 'Set location', 'Add photo']) expect(screen.getByRole('button', { name })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Ask the assistant' })).toBeEnabled()
    await userEvent.click(screen.getByRole('checkbox', { name: 'Select all' }))
    expect(screen.getByText('3 selected')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Set location' }))
    expect(onAction).toHaveBeenCalledWith('location', ['uid:A1', 'code:L-12', 'T7'])
  })

  it('asks before it clears the batch', async () => {
    const onClear = vi.fn()
    render(<Harness start={sample()} onClear={onClear} />)
    await confirmCount()
    await userEvent.click(screen.getByRole('button', { name: 'Clear batch' }))
    expect(onClear).not.toHaveBeenCalled()
    await userEvent.click(screen.getByRole('button', { name: 'Yes, clear the batch' }))
    expect(onClear).toHaveBeenCalled()
  })

  it('remembers the confirmed count in the batch', async () => {
    const start = { ...sample(), confirmed: true }
    render(<Harness start={start} />)
    expect(screen.queryByText('3 scanned. Is that the count?')).toBeNull()
    expect(screen.getByRole('list', { name: 'Batch' })).toBeInTheDocument()
  })
})
