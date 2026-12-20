import { screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import type { PrinterNow } from '../../api/types'
import { H2C } from '../../mocks/features/printerAmsSlots'
import { setLanLinked } from '../../mocks/features/printers'
import { PRINTERS_NOW } from '../../mocks/features/printersNow'
import { renderPage } from '../../test/utils'
import { CAMERA_SHOWN_KEY, storeCameraShown } from './cameraShown'
import { PrinterCard } from './PrinterCard'

const live = (patch: Partial<PrinterNow> = {}): PrinterNow => ({
  ...PRINTERS_NOW[0]!,
  id: H2C,
  camera_live: true,
  activity: 'idle' as const,
  ...patch,
})

afterEach(() => window.localStorage.removeItem(CAMERA_SHOWN_KEY))

describe('PrinterCard', () => {
  it('shows the camera, once shown, under the live state and above the slots', async () => {
    setLanLinked(H2C)
    storeCameraShown(true)
    renderPage(<PrinterCard card={{ printer: live(), seenAt: 1, stale: null }} onSlot={() => {}} />)

    const camera = screen.getByTestId('live-player')
    const unit = await screen.findByRole('group', { name: 'AMS-A' })
    expect(camera.compareDocumentPosition(unit) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('starts with the camera hidden behind Show camera (#10975)', async () => {
    setLanLinked(H2C)
    const { user } = renderPage(<PrinterCard card={{ printer: live(), seenAt: 1, stale: null }} onSlot={() => {}} />)

    expect(screen.queryByTestId('live-player')).toBeNull()
    const show = screen.getByRole('button', { name: 'Show camera' })
    expect(show).toHaveAttribute('aria-expanded', 'false')
    await user.click(show)
    expect(screen.getByTestId('live-player')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Hide camera' })).toHaveAttribute('aria-expanded', 'true')
  })

  it('offers no camera for an offline, failed or stale printer', () => {
    storeCameraShown(true)
    const card = (printer: PrinterNow, stale: string | null = null) =>
      renderPage(<PrinterCard card={{ printer, seenAt: 1, stale }} onSlot={() => {}} />)
    for (const shown of [card(live({ activity: 'offline' })), card(live({ error: 'boom' })), card(live(), 'read failed')]) {
      expect(screen.queryByTestId('live-player')).toBeNull()
      expect(screen.queryByRole('button', { name: /camera/ })).toBeNull()
      shown.unmount()
    }
  })

  it('shows the preset on each swatch only with Advanced (#10975)', async () => {
    setLanLinked(H2C)
    const { rerender } = renderPage(<PrinterCard card={{ printer: live(), seenAt: 1, stale: null }} onSlot={() => {}} />)
    const unit = await screen.findByRole('group', { name: 'AMS-A' })
    expect(within(unit).queryAllByTestId('slot-preset')).toHaveLength(0)

    rerender(<PrinterCard card={{ printer: live(), seenAt: 1, stale: null }} onSlot={() => {}} advanced />)
    expect(within(unit).queryAllByTestId('slot-preset').length).toBeGreaterThan(0)
  })
})
