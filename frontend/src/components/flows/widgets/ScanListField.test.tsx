import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { HttpResponse, http } from 'msw'
import { useState } from 'react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ScanListRow } from '../../../lib/flowInputs'
import { server } from '../../../mocks/server'
import { installNdefStub, type NdefStub } from '../../../test/ndefStub'
import { ScanListField } from './ScanListField'

/** Each tag's answer, by UID: a Bambu tag of a tray, or a tag no spool holds. */
const TAGS: Record<string, { tray?: string; spool?: number }> = {
  '04:01': { tray: 'TRAY-A' },
  '04:02': { tray: 'TRAY-A' },
  '04:03': { tray: 'TRAY-B' },
  '04:04': {},
  '04:05': { spool: 36 },
}
let reads = 0

function answer(uid: string) {
  const tag = TAGS[uid] ?? {}
  reads += 1
  return {
    tag: { id: `tag-${uid}`, tag_uid: uid, tray_uuid: tag.tray ?? null },
    spool: tag.spool ? { id: `spool-${tag.spool}`, number: tag.spool } : null,
    decoded: null,
    draft: tag.spool ? null : { type_id: 'type-pla', label_weight_g: 1000 },
    resolved: null,
    next: tag.spool ? 'open_spool' : 'bind_or_create',
    bambu: tag.tray ? { tray_uid: tag.tray, detailed_filament_type: 'PLA Basic', color: '#FF0000FF', spool_weight_g: 1000 } : null,
    tag_read_id: `read-${reads}`,
  }
}

function Harness({ initial = [], onSubmit = () => undefined }: { initial?: ScanListRow[]; onSubmit?: (rows: ScanListRow[]) => void }) {
  const [rows, setRows] = useState<ScanListRow[]>(initial)
  return (
    <MemoryRouter>
      <form
        onSubmit={(event) => {
          event.preventDefault()
          onSubmit(rows)
        }}
      >
        <ScanListField value={rows} onChange={setRows} />
      </form>
      <output data-testid="rows">{JSON.stringify(rows)}</output>
    </MemoryRouter>
  )
}

const rowsNow = (): ScanListRow[] => JSON.parse(screen.getByTestId('rows').textContent ?? '[]') as ScanListRow[]
const row = (key: string, n = 1): ScanListRow => ({ key, reads: Array.from({ length: n }, (_, i) => `${key}-r${i}`), code: null, summary: `Row ${key}`, type: null })

describe('ScanListField (#9484)', () => {
  let stub: NdefStub
  beforeEach(() => {
    reads = 0
    stub = installNdefStub()
    server.use(
      http.post('/api/v1/filament/tags/reads', async ({ request }) => {
        const body = (await request.json()) as { uid: string }
        return HttpResponse.json(answer(body.uid))
      }),
    )
  })
  afterEach(() => stub.restore())

  async function start(props: Parameters<typeof Harness>[0] = {}) {
    const user = userEvent.setup()
    render(<Harness {...props} />)
    await user.click(screen.getByRole('button', { name: 'Scan tags' }))
    await screen.findByText('Hold each tag to the phone.')
    return user
  }

  it('adds a row for each read', async () => {
    await start()
    stub.tap({ serialNumber: '04:01', records: [] })
    await waitFor(() => expect(rowsNow()).toHaveLength(1))
    stub.tap({ serialNumber: '04:05', records: [] })
    await waitFor(() => expect(rowsNow()).toHaveLength(2))
    const list = screen.getByRole('list', { name: 'Scanned items' })
    expect(within(list).getByText('S-36 Spool #36')).toBeInTheDocument()
    expect(within(list).getByText('New: PLA Basic, #FF0000FF, 1000 g')).toBeInTheDocument()
    expect(rowsNow()[0]).toEqual({ key: 'TRAY-A', reads: ['read-1'], code: null, summary: 'New: PLA Basic, #FF0000FF, 1000 g', type: 'type-pla' })
    expect(rowsNow()[1]).toMatchObject({ key: 'uid:04:05', code: 'S-36', type: null })
  })

  it('merges a second tag into its row', async () => {
    await start()
    stub.tap({ serialNumber: '04:01', records: [] })
    await waitFor(() => expect(rowsNow()).toHaveLength(1))
    stub.tap({ serialNumber: '04:02', records: [] })
    await waitFor(() => expect(rowsNow()[0]!.reads).toHaveLength(2))
    expect(rowsNow()).toHaveLength(1)
    expect(screen.getByText('2 of 2 tags')).toBeInTheDocument()
  })

  it('merges a second tag into its row across collects', async () => {
    await start({ initial: [{ key: 'TRAY-A', reads: ['old-read'], code: null, summary: 'New: PLA Basic', type: 'type-pla' }] })
    stub.tap({ serialNumber: '04:02', records: [] })
    await waitFor(() => expect(rowsNow()[0]!.reads).toEqual(['old-read', 'read-1']))
    expect(rowsNow()).toHaveLength(1)
  })

  it('refuses a read past the limit', async () => {
    const full = Array.from({ length: 50 }, (_, i) => row(`k${i}`))
    await start({ initial: full })
    stub.tap({ serialNumber: '04:04', records: [] })
    expect(await screen.findByText(/A session holds at most 50 items/)).toBeInTheDocument()
    expect(rowsNow()).toHaveLength(50)
  })

  it('Stop asks to confirm the count', async () => {
    const onSubmit = vi.fn()
    const user = await start({ initial: Array.from({ length: 12 }, (_, i) => row(`k${i}`)), onSubmit })
    await user.click(screen.getByRole('button', { name: 'Stop' }))
    expect(screen.getByText('12 items. Is that right?')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'No, scan more' }))
    expect(onSubmit).not.toHaveBeenCalled()
    expect(screen.queryByText('12 items. Is that right?')).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Stop' }))
    await user.click(screen.getByRole('button', { name: 'Yes, that is right' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    expect(onSubmit.mock.calls[0]![0]).toHaveLength(12)
  })

  it('Undo removes the last read', async () => {
    const user = await start()
    stub.tap({ serialNumber: '04:01', records: [] })
    await waitFor(() => expect(rowsNow()).toHaveLength(1))
    stub.tap({ serialNumber: '04:02', records: [] })
    await waitFor(() => expect(rowsNow()[0]!.reads).toHaveLength(2))
    await user.click(screen.getByRole('button', { name: 'Undo last' }))
    expect(rowsNow()).toEqual([expect.objectContaining({ key: 'TRAY-A', reads: ['read-1'] })])
    await user.click(screen.getByRole('button', { name: 'Undo last' }))
    expect(rowsNow()).toEqual([])
  })

  it('Scan second tag targets the chosen row', async () => {
    const user = await start({
      initial: [
        { key: 'TRAY-A', reads: ['a1'], code: null, summary: 'Spool A', type: null },
        { key: 'TRAY-B', reads: ['b1'], code: null, summary: 'Spool B', type: null },
      ],
    })
    const a = screen.getByRole('listitem', { name: 'Spool A' })
    await user.click(within(a).getByRole('button', { name: 'Scan second tag' }))
    stub.tap({ serialNumber: '04:03', records: [] })
    expect(await screen.findByText('This tag is from another spool.')).toBeInTheDocument()
    expect(rowsNow().map((one) => one.reads)).toEqual([['a1'], ['b1']])
    stub.tap({ serialNumber: '04:02', records: [] })
    await waitFor(() => expect(rowsNow()[0]!.reads).toEqual(['a1', 'read-2']))
  })
})
