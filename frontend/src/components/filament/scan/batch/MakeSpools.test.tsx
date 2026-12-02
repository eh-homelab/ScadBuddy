import { screen, waitFor, within } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { postTagRead, type SpoolCreate, type TagReadResult } from '../../../../api/filament'
import { addRead, emptyBatch, type Batch, type BatchRead } from '../../../../lib/batchScan'
import { entityMock } from '../../../../mocks/features/entities'
import { T } from '../../../../mocks/features/filament/seed'
import { server } from '../../../../mocks/server'
import { renderPage } from '../../../../test/utils'
import { MakeSpools } from './MakeSpools'

const at = '2026-12-02T10:00:00.000Z'
const hex = (text: string) => Array.from(new TextEncoder().encode(text), (byte) => byte.toString(16).padStart(2, '0')).join('')
const openspool = (weight: number) => [
  { record_type: 'mime', media_type: 'application/json', data_hex: hex(`{"protocol":"openspool","version":"1.0","type":"PLA","color_hex":"FFAABB","weight":"${weight}"}`) },
]

/** A new tag's row, its draft naming `typeId` when given, with `candidates` on the read. */
async function tagRow(batch: Batch, uid: string, weight: number, typeId: string | null, candidates: unknown[] = []): Promise<Batch> {
  const records = openspool(weight)
  const result = await postTagRead({ uid, tag_type: null, records })
  const draft = result.draft ? { ...result.draft, type_id: typeId } : null
  const read: BatchRead = { uid, code: null, at, records }
  return addRead(batch, read, { ...result, draft, candidates } as TagReadResult, null, null).batch
}

function Harness({ start, onDone = vi.fn() }: { start: Batch; onDone?: () => void }) {
  const [batch, setBatch] = useState(start)
  return (
    <>
      <MakeSpools batch={batch} keys={batch.rows.map((row) => row.key)} onUpdate={(fn) => setBatch(fn)} onDone={onDone} />
      <ul aria-label="Rows">
        {batch.rows.map((row) => (
          <li key={row.key}>
            {row.key} {row.spoolId ?? 'no spool'} {row.marks.map((mark) => `[${mark.kind}: ${mark.text}]`).join(' ')}
          </li>
        ))}
      </ul>
    </>
  )
}

/** Each spool create body the page sends. */
function creates() {
  const bodies: SpoolCreate[] = []
  const listener = ({ request }: { request: Request }) => {
    if (request.method === 'POST' && new URL(request.url).pathname === '/api/v1/filament/spools') void request.clone().json().then((body) => bodies.push(body as SpoolCreate))
  }
  server.events.on('request:start', listener)
  return { bodies, off: () => server.events.removeListener('request:start', listener) }
}

afterEach(() => {
  entityMock.schemas.spool = { ...entityMock.schemas.spool!, required: [] }
})

describe('MakeSpools (#9484)', () => {
  it('makes each spool full at its label weight and binds its tag', async () => {
    let batch = await tagRow(emptyBatch(), '04:90:00:00:00:00:01', 1000, T.JADE)
    batch = await tagRow(batch, '04:90:00:00:00:00:02', 750, T.JADE)
    const log = creates()
    try {
      const { user } = renderPage(<Harness start={batch} />)
      await user.click(await screen.findByRole('button', { name: 'Make 2 spools' }))
      const rows = screen.getByRole('list', { name: 'Rows' })
      await waitFor(() => expect(within(rows).getAllByText(/\[spool_made: Made spool #\d+\]/)).toHaveLength(2))
      expect(log.bodies.map((body) => [body.added_full, body.grams_left, body.type_id])).toEqual([
        [true, 1000, T.JADE],
        [true, 750, T.JADE],
      ])
      expect(within(rows).queryByText(/no spool/)).toBeNull()
    } finally {
      log.off()
    }
  })

  it('asks for the required spool properties once, for every spool', async () => {
    entityMock.schemas.spool = { ...entityMock.schemas.spool!, required: ['lot_number'] }
    let batch = await tagRow(emptyBatch(), '04:90:00:00:00:00:03', 1000, T.JADE)
    batch = await tagRow(batch, '04:90:00:00:00:00:04', 1000, T.JADE)
    const log = creates()
    try {
      const { user } = renderPage(<Harness start={batch} />)
      expect(await screen.findAllByLabelText('lot_number')).toHaveLength(1)
      await user.type(screen.getByLabelText('lot_number'), 'L-7')
      await user.click(screen.getByRole('button', { name: 'Make 2 spools' }))
      await waitFor(() => expect(log.bodies).toHaveLength(2))
      expect(log.bodies.map((body) => body.properties)).toEqual([{ lot_number: 'L-7' }, { lot_number: 'L-7' }])
    } finally {
      log.off()
    }
  })

  it('asks first when some tags may be spools you have', async () => {
    let batch = await tagRow(emptyBatch(), '04:90:00:00:00:00:05', 1000, T.JADE, [{ spool_id: 'x', number: 36 }])
    batch = await tagRow(batch, '04:90:00:00:00:00:06', 1000, T.JADE)
    const { user } = renderPage(<Harness start={batch} />)
    expect(await screen.findByText('Make 2 new spools; 1 may be spools you have.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Make 2 spools' })).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Make them anyway' }))
    await waitFor(() => expect(within(screen.getByRole('list', { name: 'Rows' })).getAllByText(/spool_made/)).toHaveLength(2))
  })

  it('offers the New tag card for a tag with no spool type, and keeps a refusal on its row', async () => {
    let batch = await tagRow(emptyBatch(), '04:90:00:00:00:00:07', 1000, null)
    batch = await tagRow(batch, '04:90:00:00:00:00:08', 1000, T.JADE)
    batch = await tagRow(batch, '04:90:00:00:00:00:09', 1000, T.JADE)
    let calls = 0
    server.use(
      http.post('/api/v1/filament/spools', () => {
        calls += 1
        if (calls === 1)
          return HttpResponse.json(
            { type: 'about:blank', title: 'Refused', status: 422, detail: 'the brand is archived' },
            { status: 422, headers: { 'Content-Type': 'application/problem+json' } },
          )
      }),
    )
    const { user } = renderPage(<Harness start={batch} />)
    const untyped = await screen.findByRole('group', { name: /04:90:00:00:00:00:07/ })
    expect(within(untyped).getByText('This tag names no spool type.')).toBeInTheDocument()
    await user.click(within(untyped).getByRole('button', { name: 'Pick the type' }))
    expect(await within(untyped).findByRole('region', { name: 'On the tag' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Make 2 spools' }))
    const rows = screen.getByRole('list', { name: 'Rows' })
    expect(await within(rows).findByText(/\[refused: the brand is archived\]/)).toBeInTheDocument()
    expect(await within(rows).findByText(/\[spool_made: Made spool #\d+\]/)).toBeInTheDocument()
  })
})
