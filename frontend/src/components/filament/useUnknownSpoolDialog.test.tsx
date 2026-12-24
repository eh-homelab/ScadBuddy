import { act, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { getSpool, moveSpool } from '../../api/filament'
import { getToasts } from '../../lib/toast'
import { L, spoolId } from '../../mocks/features/filament/seed'
import { seedUnknownTray } from '../../mocks/features/filament/unknownTrays'
import { resetMockState } from '../../mocks/handlers'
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
})
