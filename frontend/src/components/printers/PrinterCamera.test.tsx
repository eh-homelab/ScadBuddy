import { screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import type { PrinterNow } from '../../api/types'
import { PRINTERS_NOW } from '../../mocks/features/printersNow'
import { renderPage } from '../../test/utils'
import type { NowCard } from '../prints/nowCards'
import { canShowCamera, PrinterCamera } from './PrinterCamera'

const printer = (patch: Partial<PrinterNow>): PrinterNow => ({ ...(PRINTERS_NOW[0] as PrinterNow), ...patch })
const card = (patch: Partial<PrinterNow>, stale: string | null = null): NowCard => ({
  printer: printer(patch),
  seenAt: 1,
  stale,
})

describe('PrinterCamera', () => {
  it('exports the camera for a printer with the live view and the MJPEG image for one without', () => {
    const live = printer({ camera_live: true, name: 'Spare' })
    const { unmount } = renderPage(<PrinterCamera printer={live} />)
    expect(screen.getByTestId('live-player')).toBeInTheDocument()
    unmount()

    renderPage(<PrinterCamera printer={printer({ camera_live: false, printer_id: 1, name: 'Bench' })} />)
    expect(screen.getByAltText('Live camera of Bench')).toBeInTheDocument()
  })

  it('canShowCamera is false for an offline, failed or stale printer', () => {
    expect(canShowCamera(card({ camera_live: true, activity: 'idle' }))).toBe(true)
    expect(canShowCamera(card({ camera_live: true, activity: 'offline' }))).toBe(false)
    expect(canShowCamera(card({ camera_live: true, activity: 'idle', error: 'boom' }))).toBe(false)
    expect(canShowCamera(card({ camera_live: true, activity: 'idle' }, 'read failed'))).toBe(false)
    expect(canShowCamera(card({ camera_live: false, printer_id: null, activity: 'idle' }))).toBe(false)
  })
})
