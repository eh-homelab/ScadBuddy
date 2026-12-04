import { screen, waitFor, within } from '@testing-library/react'
import { delay, http, HttpResponse } from 'msw'
import { describe, expect, it } from 'vitest'
import { claimNfcJob, listPendingNfcJobs, postNfcJobResult } from '../../api/filament'
import { server } from '../../mocks/server'
import { spoolId, TAG } from '../../mocks/features/filament/seed'
import { addToQueryBox } from '../../test/queryBox'
import { renderPage } from '../../test/utils'
import { TagsTab } from './TagsTab'

const table = () => screen.findByRole('table', { name: 'Tags' })
const rowOf = async (tag: string) => {
  const found = within(await table()).getAllByRole('row').find((row) => row.dataset.tag === tag)
  if (!found) throw new Error(`no row for tag ${tag}`)
  return found
}

describe('the Tags tab', () => {
  it('lists a rebound tag on its new spool, with its kind, since and override flag', async () => {
    renderPage(<TagsTab />)
    await table()
    const moved = await rowOf(TAG.MOVED)
    expect(within(moved).getByRole('link', { name: '#3' })).toHaveAttribute('href', `/filament/spools/${spoolId(3)}`)
    expect(within(moved).getByText('OpenSpool (NTAG)')).toBeInTheDocument()
    expect(within(moved).getByText('Yes')).toBeInTheDocument()
    expect(within(await rowOf(TAG.BLACK)).getByText('No')).toBeInTheDocument()
  })

  it('searches by tag UID or tray UUID, as a reader prints it, and by spool number (#7151)', async () => {
    const { user } = renderPage(<TagsTab />, { route: '/filament/tags?q=04:A1:B2' })
    const shown = async () =>
      within(await table())
        .getAllByRole('row')
        .flatMap((row) => (row.dataset.tag ? [row.dataset.tag] : []))
    await waitFor(async () => expect(await shown()).toEqual([TAG.MOVED]))
    const box = screen.getByRole('combobox', { name: 'Search tags' })
    expect(box).toHaveValue('04:A1:B2')
    for (const [query, expected] of [
      ['7f3e1c0a', [TAG.BLACK]],
      ['04ffee', [TAG.LOOSE]],
      ['#4', [TAG.BLACK]],
    ] as const) {
      await user.clear(box)
      await user.type(box, query)
      await waitFor(async () => expect(await shown(), query).toEqual(expected))
    }
  })

  it('opens a tag history: where the tag has been, newest first', async () => {
    const { user } = renderPage(<TagsTab />)
    await table()
    await user.click(within(await rowOf(TAG.MOVED)).getByRole('button', { name: /History/ }))
    const history = await screen.findByRole('region', { name: 'Tag history' })
    const items = await within(history).findAllByRole('listitem')
    expect(items).toHaveLength(2)
    expect(within(items[0]!).getByRole('link', { name: '#3' })).toBeInTheDocument()
    expect(within(items[1]!).getByRole('link', { name: '#19' })).toBeInTheDocument()
    expect(items[1]).toHaveTextContent('spool empty')
    // A tag with no stored dump offers none.
    expect(within(history).queryByRole('button', { name: 'Show raw dump' })).toBeNull()
  })

  it("shows a Bambu tag's raw dump as hex, block by block, in its sectors (#8271)", async () => {
    const { user } = renderPage(<TagsTab />)
    await table()
    await user.click(within(await rowOf(TAG.BLACK)).getByRole('button', { name: /History/ }))
    const history = await screen.findByRole('region', { name: 'Tag history' })
    const show = within(history).getByRole('button', { name: 'Show raw dump' })
    expect(show).toHaveAttribute('aria-expanded', 'false')
    await user.click(show)
    const dump = await within(history).findByRole('table', { name: 'Raw dump of A1B2C3D4' })
    expect(within(history).getByText(/48 of 48 data blocks/)).toBeInTheDocument()
    const block = (index: number) => dump.querySelector(`tr[data-block="${index}"]`) as HTMLElement
    // Block 0: the UID first, then the maker's bytes.
    expect(block(0)).toHaveTextContent('A1 B2 C3 D4 88 04 00 C8')
    // Block 4 opens sector 1: the detailed type, as text beside its hex.
    expect(block(4)).toHaveTextContent('50 4C 41 20 42 61 73 69')
    expect(block(4)).toHaveTextContent('PLA Basic')
    expect(block(4).querySelector('td')).toHaveTextContent('1')
    expect(block(3)).toHaveTextContent('Sector keys. Never stored.')
    expect(dump.querySelectorAll('tbody tr')).toHaveLength(64)
    await user.click(within(history).getByRole('button', { name: 'Hide raw dump' }))
    expect(within(history).getByRole('button', { name: 'Show raw dump' })).toHaveAttribute('aria-expanded', 'false')
  })

  it('says why a raw dump could not be loaded (#8271)', async () => {
    server.use(
      http.get('/api/v1/filament/tags/:id/dump', () =>
        HttpResponse.json(
          { type: 'about:blank', title: 'Not Found', status: 404, detail: 'the tag has no raw dump: no complete read of it was stored', code: 'no_dump' },
          { status: 404, headers: { 'Content-Type': 'application/problem+json' } },
        ),
      ),
    )
    const { user } = renderPage(<TagsTab />)
    await table()
    await user.click(within(await rowOf(TAG.BLACK)).getByRole('button', { name: /History/ }))
    const history = await screen.findByRole('region', { name: 'Tag history' })
    await user.click(within(history).getByRole('button', { name: 'Show raw dump' }))
    expect(await within(history).findByRole('alert')).toHaveTextContent('The raw dump could not be loaded: the tag has no raw dump: no complete read of it was stored.')
  })

  it('shows a tag on no spool only as unbound, and filters by kind', async () => {
    const { user } = renderPage(<TagsTab />)
    await table()
    expect(within(await rowOf(TAG.LOOSE)).getByText('Not on a spool')).toBeInTheDocument()
    await addToQueryBox(user, 'Search tags', 'show:')
    await user.click(await screen.findByRole('option', { name: /^On a spool/ }))
    expect(within(await table()).queryByText('Not on a spool')).toBeNull()
    await addToQueryBox(user, 'Search tags', 'kind:')
    await user.click(await screen.findByRole('option', { name: /^Bambu Lab \(RFID\)/ }))
    const rows = within(await table()).getAllByRole('row').filter((row) => row.dataset.tag)
    expect(rows.map((row) => row.dataset.tag)).toEqual([TAG.BLACK])
  })

  it('still lists the tags when the spool numbers cannot be read, linking the spool by its number from the tag', async () => {
    server.use(http.get('/api/v1/filament/spools', () => HttpResponse.json({ detail: 'down' }, { status: 500 })))
    renderPage(<TagsTab />)
    await table()
    expect(within(await rowOf(TAG.MOVED)).getByRole('link', { name: '#3' })).toHaveAttribute('href', `/filament/spools/${spoolId(3)}`)
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('moves focus to the history when it opens', async () => {
    const { user } = renderPage(<TagsTab />)
    await table()
    await user.click(within(await rowOf(TAG.MOVED)).getByRole('button', { name: /History/ }))
    const history = await screen.findByRole('region', { name: 'Tag history' })
    await waitFor(() => expect(history).toHaveFocus())
  })

  it('shows the history of the tag clicked last, even when an earlier answer comes later', async () => {
    server.use(
      http.get(`/api/v1/filament/tags/${TAG.MOVED}`, async () => {
        await delay(300)
        return HttpResponse.json({ id: TAG.MOVED, kind: 'ntag_openspool', tag_uid: 'SLOW', tray_uuid: null, raw_blob: null, note: null, created_at: '2026-11-01T10:00:00Z', binding: null, spool_number: null, history: [] })
      }),
    )
    const { user } = renderPage(<TagsTab />)
    await table()
    await user.click(within(await rowOf(TAG.MOVED)).getByRole('button', { name: /History/ }))
    await user.click(within(await rowOf(TAG.BLACK)).getByRole('button', { name: /History/ }))
    expect(await screen.findByRole('heading', { name: /History of A1B2C3D4/ })).toBeInTheDocument()
    await delay(500)
    expect(screen.queryByRole('heading', { name: /SLOW/ })).toBeNull()
    expect(screen.getByRole('heading', { name: /History of A1B2C3D4/ })).toBeInTheDocument()
  })

  it('does not reopen a history that answers after Close', async () => {
    server.use(
      http.get(`/api/v1/filament/tags/${TAG.MOVED}`, async () => {
        await delay(200)
        return HttpResponse.json({ id: TAG.MOVED, kind: 'ntag_openspool', tag_uid: 'SLOW', tray_uuid: null, raw_blob: null, note: null, created_at: '2026-11-01T10:00:00Z', binding: null, spool_number: null, history: [] })
      }),
    )
    const { user } = renderPage(<TagsTab />)
    await table()
    await user.click(within(await rowOf(TAG.BLACK)).getByRole('button', { name: /History/ }))
    await screen.findByRole('region', { name: 'Tag history' })
    await user.click(within(await rowOf(TAG.MOVED)).getByRole('button', { name: /History/ }))
    await user.click(screen.getByRole('button', { name: 'Close' }))
    await delay(400)
    expect(screen.queryByRole('region', { name: 'Tag history' })).toBeNull()
  })

  it("shows a tag's chip as the app read it, and a Bambu tag as MIFARE Classic (#8366)", async () => {
    renderPage(<TagsTab />)
    await table()
    expect(within(await rowOf(TAG.MOVED)).getByLabelText(/Chip of/)).toHaveTextContent('NTAG215 · 496 bytes')
    expect(within(await rowOf(TAG.BLACK)).getByText('MIFARE Classic')).toBeInTheDocument()
    expect(within(await rowOf(TAG.BLACK)).queryByRole('button', { name: /Read the chip/ })).toBeNull()
    expect(within(await rowOf(TAG.LOOSE)).getByText('Not read yet')).toBeInTheDocument()
  })

  it('"Read chip" queues a read job, and shows the chip once the phone has read the tag (#8366)', async () => {
    const { user } = renderPage(<TagsTab />)
    await table()
    await user.click(within(await rowOf(TAG.LOOSE)).getByRole('button', { name: /Read the chip/ }))
    expect(await within(await rowOf(TAG.LOOSE)).findByRole('status')).toHaveTextContent('Open Scan on the phone')
    const [job] = await listPendingNfcJobs()
    expect(job).toMatchObject({ kind: 'read', records: null })
    // The phone's Scan page arms it and posts what the ScadBuddy app read.
    await claimNfcJob(job!.id)
    await postNfcJobResult(job!.id, { uid: '04FFEE0011223344', records: [], chip: 'NTAG213', max_ndef_bytes: 137, writable: true })
    await waitFor(async () => expect(within(await rowOf(TAG.LOOSE)).getByLabelText(/Chip of/)).toHaveTextContent('NTAG213 · 137 bytes'), { timeout: 5000 })
  })

  it('"Stop" cancels the read job, and a read with no chip says how to get one (#8366)', async () => {
    const { user } = renderPage(<TagsTab />)
    await table()
    await user.click(within(await rowOf(TAG.LOOSE)).getByRole('button', { name: /Read the chip/ }))
    await user.click(await within(await rowOf(TAG.LOOSE)).findByRole('button', { name: 'Stop' }))
    expect(within(await rowOf(TAG.LOOSE)).getByText('Stopped. Nothing was read.')).toBeInTheDocument()
    await waitFor(async () => expect(await listPendingNfcJobs()).toEqual([]))
    await user.click(within(await rowOf(TAG.LOOSE)).getByRole('button', { name: /Read the chip/ }))
    const [job] = await listPendingNfcJobs()
    await claimNfcJob(job!.id)
    await postNfcJobResult(job!.id, { uid: '04FFEE0011223344', records: [] })
    expect(await within(await rowOf(TAG.LOOSE)).findByText(/The phone read no chip/, {}, { timeout: 5000 })).toBeInTheDocument()
  })

  it('says why the tags could not be read', async () => {
    server.use(http.get('/api/v1/filament/tags', () => HttpResponse.json({ detail: 'down' }, { status: 500 })))
    renderPage(<TagsTab />)
    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument())
  })
})
