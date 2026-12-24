import { act, screen, waitFor } from '@testing-library/react'
import { http } from 'msw'
import { beforeEach, describe, expect, it, vi } from 'vitest'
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

  it("drops an offer's spool that is still read when the person opens another tray (#11554)", async () => {
    const offered = seedUnknownTray()
    const plain = { ...offered, id: '00000000-0000-4000-8000-0000000077aa', slot: 'AMS-B slot 4' }
    const offer = seedSlotOffer(11, offered)
    let answer = () => {}
    const held = new Promise<void>((resolve) => (answer = resolve))
    let reads = 0
    server.use(
      http.get(`/api/v1/filament/spools/${offer.spool.id}`, async () => {
        reads += 1
        await held
      }),
    )
    const items = needsYouItems([], null, [], [offered, plain], [], [], [], [], [], [], [offer])
    const { user } = renderPage(
      <Two items={items} trays={[offered, plain]} />,
    )
    await user.click(screen.getByRole('button', { name: `open ${offered.slot}` }))
    await waitFor(() => expect(reads).toBe(1))
    await user.click(screen.getByRole('button', { name: `open ${plain.slot}` }))
    const dialog = await screen.findByRole('dialog')
    answer()
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(dialog).toHaveTextContent(plain.slot)
    expect(dialog).not.toHaveTextContent('S-11 came out of')
  })
})
