import { screen, waitFor, within } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { useState } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { AssistantOpenerContext } from '../../../../agent/chat/opener'
import type { Resolved } from '../../../../api/filament'
import { addRead, emptyBatch, type Batch } from '../../../../lib/batchScan'
import { server } from '../../../../mocks/server'
import { renderPage } from '../../../../test/utils'
import { AskAssistant } from './AskAssistant'

const at = '2026-12-02T10:00:00.000Z'
const SPOOL = '0e5a3c1e-1111-4222-8333-944455556666'

function sample(): Batch {
  let batch = emptyBatch()
  batch = addRead(batch, { uid: null, code: 'S-36', at }, null, { kind: 'spool', code: 'S-36', id: SPOOL, name: null, archived: false }, null).batch
  const place: Resolved = { kind: 'location', code: 'L-12', id: 'l12', name: 'Shelf 2', archived: false }
  batch = addRead(batch, { uid: null, code: 'L-12', at }, null, place, null).batch
  return { ...batch, phase: 'review', confirmed: true }
}

function Harness({ start }: { start: Batch }) {
  const [batch, setBatch] = useState(start)
  return (
    <>
      <AskAssistant batch={batch} keys={batch.rows.map((row) => row.key)} onUpdate={(fn) => setBatch(fn)} onDone={() => undefined} />
      <ul aria-label="Rows">
        {batch.rows.map((row) => (
          <li key={row.key}>{row.marks.map((mark) => `[${mark.kind}: ${mark.text}]`).join(' ')}</li>
        ))}
      </ul>
    </>
  )
}

describe('AskAssistant (#9484)', () => {
  it('posts the selected rows, opens the session and marks the rows', async () => {
    const bodies: unknown[] = []
    server.use(
      http.post('/api/v1/ai/scan/batch', async ({ request }) => {
        bodies.push(await request.json())
        return HttpResponse.json({ session_id: 'sess-1' })
      }),
    )
    const openSession = vi.fn()
    renderPage(
      <AssistantOpenerContext.Provider value={{ openSession }}>
        <Harness start={sample()} />
      </AssistantOpenerContext.Provider>,
    )
    await waitFor(() => expect(openSession).toHaveBeenCalledWith('sess-1'))
    expect(bodies).toEqual([
      {
        rows: [
          { code: 'S-36', spool_id: SPOOL, tag_uids: [], summary: 'S-36 Spool #36', tag: null },
          { code: 'L-12', spool_id: null, tag_uids: [], summary: 'L-12 Shelf 2', tag: null },
        ],
      },
    ])
    const rows = within(screen.getByRole('list', { name: 'Rows' })).getAllByRole('listitem')
    await waitFor(() => expect(rows[0]).toHaveTextContent('[assistant: Sent to the assistant]'))
    expect(rows[1]).toHaveTextContent('[assistant: Sent to the assistant]')
  })

  it('says why when the assistant refuses, and offers to try again', async () => {
    server.use(http.post('/api/v1/ai/scan/batch', () => HttpResponse.json({ detail: 'The assistant is not ready yet. Wait a moment, then try again.' }, { status: 503 })))
    const { user } = renderPage(
      <AssistantOpenerContext.Provider value={{ openSession: vi.fn() }}>
        <Harness start={sample()} />
      </AssistantOpenerContext.Provider>,
    )
    expect(await screen.findByRole('alert')).toHaveTextContent('The assistant is not ready yet.')
    expect(screen.getByRole('button', { name: 'Try again' })).toBeEnabled()
    await user.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByRole('alert')).toBeInTheDocument()
  })
})
