import { screen, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { postTagRead, type TagReadResult } from '../../../../api/filament'
import { addRead, emptyBatch, type Batch } from '../../../../lib/batchScan'
import { entityMock } from '../../../../mocks/features/entities'
import { spoolId, T } from '../../../../mocks/features/filament/seed'
import { renderPage } from '../../../../test/utils'
import { AddPhotos } from './AddPhotos'

const at = '2026-12-02T10:00:00.000Z'
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
const photo = (name: string) => new File([new Uint8Array([...PNG, 1, 2, 3, 4])], name, { type: 'image/png' })
const hex = (text: string) => Array.from(new TextEncoder().encode(text), (byte) => byte.toString(16).padStart(2, '0')).join('')

function Harness({ start, onDone }: { start: Batch; onDone: () => void }) {
  const [batch, setBatch] = useState(start)
  return (
    <>
      <AddPhotos batch={batch} keys={batch.rows.map((row) => row.key)} onUpdate={(fn) => setBatch(fn)} onDone={onDone} />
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

beforeEach(() => {
  entityMock.uploads.length = 0
})

describe('AddPhotos (#9484)', () => {
  it('walks the rows one at a time and marks each row with a photo', async () => {
    let batch = emptyBatch()
    for (const n of [1, 2]) batch = addRead(batch, { uid: null, code: `S-${n}`, at }, null, { kind: 'spool', code: `S-${n}`, id: spoolId(n), name: null, archived: false }, null).batch
    const onDone = vi.fn()
    const { user } = renderPage(<Harness start={batch} onDone={onDone} />)
    expect(await screen.findByText('1 of 2: S-1 Spool #1')).toBeInTheDocument()
    expect(screen.queryByLabelText('Filament label')).toBeNull()
    await user.upload(screen.getByLabelText('Spool label'), photo('one.png'))
    const rows = screen.getByRole('list', { name: 'Rows' })
    await waitFor(() => expect(within(rows).getAllByRole('listitem')[0]).toHaveTextContent('[photo: Photo added]'))
    await user.click(screen.getByRole('button', { name: 'Next' }))
    expect(screen.getByText('2 of 2: S-2 Spool #2')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Done' }))
    expect(onDone).toHaveBeenCalled()
    expect(within(rows).getAllByRole('listitem')[1]).not.toHaveTextContent('[photo')
    expect(entityMock.uploads).toEqual([{ entity: `spool:${spoolId(1)}`, filename: 'one.png', role: 'spool_label', caption: '' }])
  })

  it('makes a spool from a new tag first', async () => {
    const uid = '04:91:00:00:00:00:01'
    const records = [{ record_type: 'mime', media_type: 'application/json', data_hex: hex('{"protocol":"openspool","version":"1.0","type":"PLA","color_hex":"FFAABB","weight":"1000"}') }]
    const result = await postTagRead({ uid, tag_type: null, records })
    const batch = addRead(emptyBatch(), { uid, code: null, at, records }, { ...result, draft: { ...result.draft!, type_id: T.JADE } } as TagReadResult, null, null).batch
    const { user } = renderPage(<Harness start={batch} onDone={() => undefined} />)
    await user.click(await screen.findByRole('button', { name: 'Make 1 spool' }))
    await user.click(await screen.findByRole('button', { name: 'Next: photos' }))
    expect(await screen.findByText(/^1 of 1: S-\d+ Spool #\d+$/)).toBeInTheDocument()
  })
})
