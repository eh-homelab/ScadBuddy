import { screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { H2C } from '../../mocks/features/printerAmsSlots'
import { setLanLinked } from '../../mocks/features/printers'
import { PRINTERS_NOW } from '../../mocks/features/printersNow'
import { renderPage } from '../../test/utils'
import { PrinterCard } from './PrinterCard'

describe('PrinterCard', () => {
  it('shows the live state above the slots', async () => {
    setLanLinked(H2C)
    const printer = { ...PRINTERS_NOW[0]!, id: H2C, camera_live: true, activity: 'idle' as const }
    renderPage(<PrinterCard card={{ printer, seenAt: 1, stale: null }} onSlot={() => {}} />)

    const camera = screen.getByTestId('live-player')
    const unit = await screen.findByRole('group', { name: 'AMS-A' })
    expect(camera.compareDocumentPosition(unit) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })
})
