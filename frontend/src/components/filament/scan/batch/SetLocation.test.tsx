import { screen, waitFor, within } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { useState } from 'react'
import { describe, expect, it } from 'vitest'
import { addRead, emptyBatch, type Batch } from '../../../../lib/batchScan'
import { L, spoolId } from '../../../../mocks/features/filament/seed'
import { server } from '../../../../mocks/server'
import { renderPage } from '../../../../test/utils'
import { SetLocation } from './SetLocation'

const at = '2026-12-02T10:00:00.000Z'

/** A batch of spools S-1, S-2 and S-3 by their codes, and the place L-3 when `place` is set. */
function spools(place = false): Batch {
  let batch = emptyBatch()
  for (const n of [1, 2, 3]) batch = addRead(batch, { uid: null, code: `S-${n}`, at }, null, { kind: 'spool', code: `S-${n}`, id: spoolId(n), name: null, archived: false }, null).batch
  if (place) batch = addRead(batch, { uid: null, code: 'L-3', at }, null, { kind: 'location', code: 'L-3', id: L.DRY_BOX, name: 'Dry box', archived: false }, null).batch
  return { ...batch, phase: 'review', confirmed: true }
}

function Harness({ start }: { start: Batch }) {
  const [batch, setBatch] = useState(start)
  return (
    <>
      <SetLocation batch={batch} keys={batch.rows.map((row) => row.key)} onUpdate={(fn) => setBatch(fn)} onDone={() => undefined} />
      <ul aria-label="Rows">
        {batch.rows.map((row) => (
          <li key={row.key}>
            {row.key} {row.marks.map((mark) => `[${mark.kind}: ${mark.text}]`).join(' ')}
          </li>
        ))}
      </ul>
    </>
  )
}

describe('SetLocation (#9484)', () => {
  it('offers the place in the selection, moves one spool at a time and goes on past a full box', async () => {
    const moves: { id: string; body: unknown }[] = []
    server.use(
      http.post('/api/v1/filament/spools/:id/move', async ({ params, request }) => {
        moves.push({ id: String(params.id), body: await request.json() })
        if (moves.length === 2)
          return HttpResponse.json(
            { type: 'about:blank', title: 'Conflict', status: 409, detail: 'The dry box holds spool #1 already.', code: 'box_full', occupant_id: spoolId(1) },
            { status: 409, headers: { 'Content-Type': 'application/problem+json' } },
          )
        return HttpResponse.json({ id: params.id, number: 0 })
      }),
    )
    const { user } = renderPage(<Harness start={spools(true)} />)
    await user.click(await screen.findByRole('button', { name: 'Move to L-3 Dry box' }))
    const rows = screen.getByRole('list', { name: 'Rows' })
    await waitFor(() => expect(moves).toHaveLength(3))
    expect(moves.map((one) => one.id)).toEqual([spoolId(1), spoolId(2), spoolId(3)])
    expect(moves.every((one) => (one.body as { if_occupied: string }).if_occupied === 'refuse' && (one.body as { location_id: string }).location_id === L.DRY_BOX)).toBe(true)
    const items = within(rows).getAllByRole('listitem')
    await waitFor(() => expect(items[0]).toHaveTextContent('[moved: Moved to Dry box]'))
    expect(items[1]).toHaveTextContent('[refused: The dry box holds spool #1 already.]')
    expect(items[2]).toHaveTextContent('[moved: Moved to Dry box]')
    expect(items[3]).not.toHaveTextContent('[')
  })

  it('offers the place picker when the selection holds no place', async () => {
    const { user } = renderPage(<Harness start={spools()} />)
    const picker = await screen.findByRole('combobox', { name: 'Place' })
    await user.click(picker)
    await user.click(await screen.findByRole('option', { name: /Shelf A/ }))
    await user.click(screen.getByRole('button', { name: 'Move 3 spools' }))
    await waitFor(() => expect(within(screen.getByRole('list', { name: 'Rows' })).getAllByText(/\[moved: Moved to .*Shelf A\]/)).toHaveLength(3))
  })
})
