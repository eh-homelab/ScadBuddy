import { act, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { RECORDED_PRINTER, RECORDING } from '../../mocks/features/printRecordings'
import { emitRealtime } from '../../mocks/realtime'
import { server } from '../../mocks/server'
import { renderPage } from '../../test/utils'
import { http, HttpResponse } from 'msw'
import { PrinterRecordings } from './PrinterRecordings'

describe('PrinterRecordings (#7329)', () => {
  it("lists the printer's prints newest first, each linking to its page", async () => {
    renderPage(<PrinterRecordings printerId={RECORDED_PRINTER} />)
    const list = await screen.findByRole('list')
    const links = within(list).getAllByRole('link')
    expect(links.map((link) => link.textContent)).toEqual([
      expect.stringContaining('Cable clips x12'),
      expect.stringContaining('name-keychain-reagan'),
      expect.stringContaining('Gridfinity bin 2x3'),
    ])
    expect(links[0]).toHaveTextContent('Printing')
    expect(links[1]).toHaveAttribute('href', `/recordings/${RECORDING.ARCHIVED}`)
    expect(links[2]).toHaveTextContent('Failed')
  })

  it('reads again when a recording ends', async () => {
    let reads = 0
    server.use(
      http.get('/api/v1/prints/recordings', () => {
        reads += 1
        return HttpResponse.json({ items: [], next_cursor: null })
      }),
    )
    renderPage(<PrinterRecordings printerId={RECORDED_PRINTER} />)
    expect(await screen.findByText('No print has been recorded on this printer yet.')).toBeInTheDocument()
    // The subscription's first resync may read once more; wait until the reads settle.
    await act(() => new Promise((resolve) => setTimeout(resolve, 100)))
    const before = reads
    act(() => {
      emitRealtime('print.recording.ended', [`printer:${RECORDED_PRINTER}`], { recording_id: RECORDING.RUNNING })
    })
    await waitFor(() => expect(reads).toBe(before + 1))
  })
})
