import { act, screen, waitFor } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { getSpool, moveSpool } from '../../api/filament'
import { getToasts } from '../../lib/toast'
import { L, spoolId } from '../../mocks/features/filament/seed'
import { seedSlotOffer } from '../../mocks/features/filament/spoolOffers'
import { seedUnknownTray } from '../../mocks/features/filament/unknownTrays'
import { resetMockState } from '../../mocks/handlers'
import { server } from '../../mocks/server'
import { needsYouItems, type NeedsYouItem } from '../../lib/needsYou'
import { renderPage } from '../../test/utils'
import { useUnknownSpoolDialog } from './useUnknownSpoolDialog'

function Host({ items, refresh, tray }: { items: readonly NeedsYouItem[] | null; refresh: () => void; tray: ReturnType<typeof seedUnknownTray> }) {
  const { open, dialog } = useUnknownSpoolDialog(items, refresh)
  return (
    <>
      <button onClick={() => open(tray)}>open</button>
      {dialog}
    </>
  )
}

function Two({ items, trays }: { items: readonly NeedsYouItem[]; trays: ReturnType<typeof seedUnknownTray>[] }) {
  const { open, dialog } = useUnknownSpoolDialog(items, () => {})
  return (
    <>
      {trays.map((tray) => (
        <button key={tray.id} onClick={() => open(tray)}>
          open {tray.slot}
        </button>
      ))}
      {dialog}
    </>
  )
}

/** An offer of a spool for `tray` whose read waits for `answer`, and then gives `reply` when there is one. */
function heldOffer(tray: ReturnType<typeof seedUnknownTray>, number = 11, reply?: () => Response) {
  const offer = seedSlotOffer(number, tray)
  let answer = () => {}
  const held = new Promise<void>((resolve) => (answer = resolve))
  const prices: (string | null)[] = []
  server.use(
    http.get(`/api/v1/filament/spools/${offer.spool.id}`, async ({ request }) => {
      prices.push(new URL(request.url).searchParams.get('prices'))
      await held
      return reply?.()
    }),
  )
  /**
   * The dialog shows no price, and the server can take seconds to give them (#11793). Called from the
   * test's body: a failure inside the handler would only be a 500 to the dialog.
   */
  const expectNoPrices = () => {
    expect(prices).not.toHaveLength(0)
    expect(prices.filter((asked) => asked !== 'false')).toEqual([])
  }
  return { offer, reads: () => prices.length, expectNoPrices, answer: () => answer() }
}

describe('useUnknownSpoolDialog (#7143)', () => {
  beforeEach(() => resetMockState())

  it('reads the shell list again on open, and is not gone before the shell has held the tray', async () => {
    const tray = seedUnknownTray()
    const refresh = vi.fn()
    // The shell's last poll is older than the row: its items lack the tray.
    const { user, rerender } = renderPage(<Host items={[]} refresh={refresh} tray={tray} />)
    await user.click(screen.getByRole('button', { name: 'open' }))
    await screen.findByRole('dialog')
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(screen.queryByText(/not waiting any more/)).toBeNull()
    // The poll then holds the tray; a later poll without it says it is gone.
    rerender(<Host items={needsYouItems([], null, [], [tray])} refresh={refresh} tray={tray} />)
    await act(async () => {})
    expect(screen.queryByText(/not waiting any more/)).toBeNull()
    rerender(<Host items={[]} refresh={refresh} tray={tray} />)
    expect(await screen.findByText(/not waiting any more/)).toBeInTheDocument()
  })
  it('does not say the tray is gone while its own link runs, and says so once a link failed (#11789)', async () => {
    const tray = seedUnknownTray()
    let answer = () => {}
    const held = new Promise<void>((resolve) => (answer = resolve))
    const sent = vi.fn()
    server.use(
      http.post('/api/v1/filament/unknown-trays/:id/resolve', async () => {
        sent()
        await held
        return HttpResponse.json({ status: 503, code: 'resolve_pending', detail: 'The link did not answer in time.' }, { status: 503 })
      }),
    )
    const refresh = vi.fn()
    const { user, rerender } = renderPage(<Host items={needsYouItems([], null, [], [tray])} refresh={refresh} tray={tray} />)
    await user.click(screen.getByRole('button', { name: 'open' }))
    await user.click(await screen.findByRole('radio', { name: /^S-9\b/ }))
    await user.type(screen.getByLabelText('Weight on the scale (g)'), '1180')
    await user.click(screen.getByRole('button', { name: 'Link spool' }))
    await waitFor(() => expect(sent).toHaveBeenCalledTimes(1))
    // The link is committed before its answer: the shell reads a list without the tray.
    rerender(<Host items={[]} refresh={refresh} tray={tray} />)
    await act(async () => {})
    expect(screen.queryByText(/not waiting any more/)).toBeNull()
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()
    answer()
    expect(await screen.findByText(/not waiting any more/)).toBeInTheDocument()
  })

  it('does not say the tray is gone while its own dismiss runs, and says so once it failed (#11810)', async () => {
    const tray = seedUnknownTray()
    let answer = () => {}
    const held = new Promise<void>((resolve) => (answer = resolve))
    const sent = vi.fn()
    server.use(
      http.post('/api/v1/filament/unknown-trays/:id/dismiss', async () => {
        sent()
        await held
        return HttpResponse.json({ status: 503, code: 'busy', detail: 'The dismiss did not answer in time.' }, { status: 503 })
      }),
    )
    const refresh = vi.fn()
    const { user, rerender } = renderPage(<Host items={needsYouItems([], null, [], [tray])} refresh={refresh} tray={tray} />)
    await user.click(screen.getByRole('button', { name: 'open' }))
    await user.click(await screen.findByRole('button', { name: 'Dismiss' }))
    await waitFor(() => expect(sent).toHaveBeenCalledTimes(1))
    rerender(<Host items={[]} refresh={refresh} tray={tray} />)
    await act(async () => {})
    expect(screen.queryByText(/not waiting any more/)).toBeNull()
    answer()
    expect(await screen.findByText(/not waiting any more/)).toBeInTheDocument()
  })

  it('offers to undo a link: the spool is back in its place (#11547)', async () => {
    const tray = seedUnknownTray()
    const place = L.SHELF_A
    await moveSpool(spoolId(9), place)
    const named = { ...tray, candidates: tray.candidates.map((one) => (one.spool_id === spoolId(9) ? { ...one, place_id: place } : one)) }
    const { user } = renderPage(<Host items={null} refresh={vi.fn()} tray={named} />)
    await user.click(screen.getByRole('button', { name: 'open' }))
    await user.click(await screen.findByRole('radio', { name: /^S-9\b/ }))
    await user.type(screen.getByLabelText('Weight on the scale (g)'), '1180')
    await user.click(screen.getByRole('button', { name: 'Link spool' }))
    await waitFor(() => expect(getToasts().at(-1)?.title).toBe('Linked S-9 to AMS-A slot 2'))
    expect((await getSpool(spoolId(9))).location_id).not.toBe(place)
    getToasts().at(-1)!.actions![0]!.onClick!()
    await waitFor(async () => expect((await getSpool(spoolId(9))).location_id).toBe(place))
  })

  it('opens on the click while the offered spool is still read, then fills it in (#11792)', async () => {
    const tray = seedUnknownTray()
    const { offer, reads, expectNoPrices, answer } = heldOffer(tray)
    const { user } = renderPage(<Host items={needsYouItems([], null, [], [tray], [], [], [], [], [], [], [offer])} refresh={vi.fn()} tray={tray} />)
    await user.click(screen.getByRole('button', { name: 'open' }))
    const suggested = await screen.findByRole('radio', { name: /^S-11 Loading…/ })
    expect(suggested).toBeChecked()
    expect(reads()).toBe(1)
    expect(screen.getByRole('button', { name: 'Link spool' })).toBeDisabled()
    answer()
    await waitFor(() => expect(screen.getByRole('status', { name: 'What happens' })).toHaveTextContent('S-11'))
    expect(screen.getByRole('radio', { name: /^S-11\b/ })).toBeChecked()
    expect(screen.queryByText('Loading…')).toBeNull()
    expectNoPrices()
  })

  it('keeps the spool the person picked while the offered one was read (#11792)', async () => {
    const tray = seedUnknownTray()
    const { offer, expectNoPrices, answer } = heldOffer(tray)
    const { user } = renderPage(<Host items={needsYouItems([], null, [], [tray], [], [], [], [], [], [], [offer])} refresh={vi.fn()} tray={tray} />)
    await user.click(screen.getByRole('button', { name: 'open' }))
    await user.click(await screen.findByRole('radio', { name: /^S-9\b/ }))
    answer()
    await waitFor(() => expect(screen.queryByText('Loading…')).toBeNull())
    expect(screen.getByRole('radio', { name: /^S-9\b/ })).toBeChecked()
    expect(screen.getByRole('status', { name: 'What happens' })).toHaveTextContent('S-9')
    expectNoPrices()
  })

  it('keeps the spool the person named by its code while the offered one was read (#11826)', async () => {
    const tray = seedUnknownTray()
    const { offer, reads, expectNoPrices, answer } = heldOffer(tray)
    const { user } = renderPage(<Host items={needsYouItems([], null, [], [tray], [], [], [], [], [], [], [offer])} refresh={vi.fn()} tray={tray} />)
    await user.click(screen.getByRole('button', { name: 'open' }))
    await waitFor(() => expect(reads()).toBe(1))
    expectNoPrices()
    await user.click(await screen.findByRole('radio', { name: 'Scan a label, barcode or tag' }))
    await user.type(screen.getByLabelText('Spool code'), 'S-9{Enter}')
    await waitFor(() => expect(screen.getByRole('status', { name: 'What happens' })).toHaveTextContent('S-9'))
    expect(screen.getByRole('radio', { name: /^S-11 Loading…/ })).not.toBeChecked()
    answer()
    await waitFor(() => expect(screen.queryByText('Loading…')).toBeNull())
    // A late read that took the choice back would fill it in after one more read, of the empty weights.
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)))
    expect(screen.getByRole('status', { name: 'What happens' })).toHaveTextContent('S-9')
    expect(screen.getByRole('radio', { name: /^S-11\b/ })).not.toBeChecked()
  })

  it('is as for any tray once the offered spool could not be read: it is a candidate that is not picked (#11792)', async () => {
    const tray = seedUnknownTray()
    const { offer, expectNoPrices, answer } = heldOffer(tray, 9, () => HttpResponse.json({ detail: 'boom' }, { status: 500 }))
    const { user } = renderPage(<Host items={needsYouItems([], null, [], [tray], [], [], [], [], [], [], [offer])} refresh={vi.fn()} tray={tray} />)
    await user.click(screen.getByRole('button', { name: 'open' }))
    expect(await screen.findByRole('radio', { name: /^S-9 Loading…/ })).toBeChecked()
    answer()
    await waitFor(() => expect(screen.queryByText('Loading…')).toBeNull())
    expectNoPrices()
    const candidate = screen.getByRole('radio', { name: /^S-9\b/ })
    expect(candidate).not.toBeChecked()
    await user.click(candidate)
    expect(screen.getByRole('status', { name: 'What happens' })).toHaveTextContent('S-9')
  })

  it("drops an offer's spool that is still read when the person opens another tray (#11554)", async () => {
    const offered = seedUnknownTray()
    const plain = { ...offered, id: '00000000-0000-4000-8000-0000000077aa', slot: 'AMS-B slot 4' }
    const { offer, reads, expectNoPrices, answer } = heldOffer(offered)
    const items = needsYouItems([], null, [], [offered, plain], [], [], [], [], [], [], [offer])
    const { user } = renderPage(
      <Two items={items} trays={[offered, plain]} />,
    )
    await user.click(screen.getByRole('button', { name: `open ${offered.slot}` }))
    await waitFor(() => expect(reads()).toBe(1))
    expectNoPrices()
    await user.click(await screen.findByRole('button', { name: 'Cancel' }))
    await user.click(screen.getByRole('button', { name: `open ${plain.slot}` }))
    const dialog = await screen.findByRole('dialog')
    answer()
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(dialog).toHaveTextContent(plain.slot)
    expect(dialog).not.toHaveTextContent('S-11 came out of')
  })
})
