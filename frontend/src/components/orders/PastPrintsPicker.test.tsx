import { screen, waitFor, within } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '../../api/client'
import type { ArchiveOutcome } from '../../api/types'
import { resetMockState } from '../../mocks/handlers'
import { server } from '../../mocks/server'
import { addToQueryBox } from '../../test/queryBox'
import { renderPage } from '../../test/utils'
import { PastPrintsPicker } from './PastPrintsPicker'

function Harness({ onPick }: { onPick: (next: ArchiveOutcome | null) => void }) {
  const [picked, setPicked] = useState<ArchiveOutcome | null>(null)
  return (
    <PastPrintsPicker
      open
      picked={picked}
      onPick={(next) => {
        setPicked(next)
        onPick(next)
      }}
    />
  )
}

function render() {
  const onPick = vi.fn()
  const view = renderPage(<Harness onPick={onPick} />)
  return { ...view, onPick }
}

/** The ids of the rows a list shows at its top level. */
function topRows(list: HTMLElement): string[] {
  return [...list.children].map((li) => li.querySelector('[data-testid^="past-"]')?.getAttribute('data-testid') ?? '')
}

const archive = (id: number, fields: Partial<ArchiveOutcome>): ArchiveOutcome =>
  ({ id, print_name: `Print ${id}`, status: 'completed', printer_id: 1, plate_id: 1, created_at: '2026-11-05T10:00:00Z', scadbuddy_print: false, ...fields }) as ArchiveOutcome

// #10950 — the shared past prints picker: attempts grouped, one query box, the name first.
describe('PastPrintsPicker', () => {
  beforeEach(() => resetMockState())
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it("folds a job's archived copy into its print, and picks an older attempt once opened", async () => {
    const { user, onPick } = render()
    const list = await screen.findByRole('list', { name: 'Past prints' })
    await waitFor(() => expect(topRows(list)).toEqual(['past-9105', 'past-9104', 'past-9103', 'past-9102', 'past-9101']))
    // 9107 is Benchy's archived copy with no printer: it is never a row of its own.
    expect(within(list).queryByTestId('past-9107')).toBeNull()
    const toggle = within(list).getByRole('button', { name: '2 attempts of Benchy' })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    await user.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    const older = within(list).getByRole('list', { name: 'Older attempts of Benchy' })
    const copy = within(older).getByTestId('past-9107')
    expect(copy).toHaveTextContent('No printer')
    await user.click(copy)
    expect(onPick).toHaveBeenLastCalledWith(expect.objectContaining({ id: 9107 }))
    expect(copy).toHaveAttribute('aria-pressed', 'true')
    // While an older attempt is picked, the attempts stay shown and the toggle is off.
    expect(toggle).toBeDisabled()
    expect(within(list).getByTestId('past-9107')).toBeInTheDocument()
  })

  it('hides failed and cancelled prints until a status: token asks for them', async () => {
    server.use(
      http.get('/api/v1/farm/archives', () =>
        HttpResponse.json([
          archive(1, { print_name: 'Vase', status: 'failed' }),
          archive(2, { print_name: 'Hook', status: 'cancelled' }),
          archive(3, { print_name: 'Clip' }),
        ]),
      ),
    )
    const { user } = render()
    const list = await screen.findByRole('list', { name: 'Past prints' })
    expect(topRows(list)).toEqual(['past-3'])
    expect(screen.getByText('2 failed or cancelled prints are hidden.')).toBeInTheDocument()
    await addToQueryBox(user, 'Search past prints', 'status:failed ')
    await waitFor(() => expect(topRows(list)).toEqual(['past-1']))
    await user.clear(screen.getByRole('combobox', { name: 'Search past prints' }))
    await user.click(await screen.findByRole('button', { name: 'Show them' }))
    expect(screen.getByRole('combobox', { name: 'Search past prints' })).toHaveValue('status:any')
    await waitFor(() => expect(topRows(list)).toEqual(['past-1', 'past-2', 'past-3']))
  })

  it('keeps a range that ends now open: an archive made after the pick still shows (#11116)', async () => {
    let rows = [archive(1, { print_name: 'Clip', created_at: new Date(Date.now() - 60_000).toISOString() })]
    server.use(http.get('/api/v1/farm/archives', () => HttpResponse.json(rows)))
    const { user } = render()
    const list = await screen.findByRole('list', { name: 'Past prints' })
    expect(topRows(list)).toEqual(['past-1'])
    await user.click(screen.getByRole('button', { name: 'Any time' }))
    await user.click(screen.getByRole('button', { name: 'Last 7 days' }))
    // An archive made a minute after the range was picked, read by the next list read.
    rows = [archive(2, { print_name: 'Hook', created_at: new Date(Date.now() + 60_000).toISOString() }), ...rows]
    await addToQueryBox(user, 'Search past prints', 'printer:1 ')
    await waitFor(() => expect(topRows(list)).toEqual(['past-2', 'past-1']))
  })

  it('cuts a range that ends at the end of today there: a print after it stays out (#11121)', async () => {
    // One local day for the whole test: "Today" reads the clock at the click.
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2026, 11, 21, 12, 0, 0))
    const today = new Date(2026, 11, 21, 0, 0, 1)
    const tomorrow = new Date(2026, 11, 22, 1, 0, 0)
    server.use(
      http.get('/api/v1/farm/archives', () =>
        HttpResponse.json([
          archive(2, { print_name: 'Hook', created_at: tomorrow.toISOString() }),
          archive(1, { print_name: 'Clip', created_at: today.toISOString() }),
        ]),
      ),
    )
    const { user } = render()
    const list = await screen.findByRole('list', { name: 'Past prints' })
    await waitFor(() => expect(topRows(list)).toEqual(['past-2', 'past-1']))
    await user.click(screen.getByRole('button', { name: 'Any time' }))
    await user.click(screen.getByRole('button', { name: 'Today' }))
    await waitFor(() => expect(topRows(list)).toEqual(['past-1']))
  })

  it("sends a printer: token to the route, and matches free text to the name", async () => {
    const listed = vi.spyOn(api, 'listFarmArchives')
    const { user } = render()
    const list = await screen.findByRole('list', { name: 'Past prints' })
    await waitFor(() => expect(topRows(list)).toHaveLength(5))
    // Printer 2 is in no printer listed: its id filters nothing.
    await addToQueryBox(user, 'Search past prints', 'printer:2 ')
    await waitFor(() => expect(topRows(list)).toHaveLength(5))
    expect(listed).toHaveBeenLastCalledWith({}, { limit: 50 })
    await user.click(screen.getByRole('button', { name: 'Clear filters' }))
    await addToQueryBox(user, 'Search past prints', 'printer:1 ')
    await waitFor(() => expect(listed).toHaveBeenLastCalledWith({ printer_id: 1 }, { limit: 50 }))
    await waitFor(() => expect(topRows(list)).not.toContain('past-9105'))
    await user.click(screen.getByRole('button', { name: 'Clear filters' }))
    await waitFor(() => expect(listed).toHaveBeenLastCalledWith({}, { limit: 50 }))
    await addToQueryBox(user, 'Search past prints', 'bracket')
    await waitFor(() => expect(topRows(list)).toEqual(['past-9103']))
  })

  it('names each row by its job first, with the plate and the file name under it', async () => {
    server.use(http.get('/api/v1/farm/archives', () => HttpResponse.json([archive(7, { print_name: 'Reagan-Keychain(2)_Plate 1', plate_id: 1 })])))
    render()
    const row = await screen.findByTestId('past-7')
    const lines = [...row.querySelectorAll('span > span')].map((line) => line.textContent)
    expect(lines[0]).toBe('Reagan Keychain')
    expect(lines[1]).toBe('Plate 1 · Reagan-Keychain(2)_Plate 1')
  })
})
