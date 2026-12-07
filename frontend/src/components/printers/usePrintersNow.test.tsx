import { act, screen, waitFor } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PrinterNow } from '../../api/types'
import { PRINTERS_NOW, setPrintersNow } from '../../mocks/features/printersNow'
import { emitRealtime } from '../../mocks/realtime'
import { server } from '../../mocks/server'
import { renderPage } from '../../test/utils'
import { mergeCards } from '../prints/nowCards'
import { NOW_POLL_MS, NOW_SIGNAL_MS, usePrintersNow } from './usePrintersNow'

/** The cards' names, and what the read says about each, and the error: all the hook gives. */
function Probe() {
  const { cards, error } = usePrintersNow()
  return (
    <>
      {error && <p data-testid="now-error">{error}</p>}
      <ul>
        {cards?.map((card) => (
          <li key={card.printer.id} data-testid={`card-${card.printer.printer_id ?? card.printer.id}`}>
            {card.printer.name} {card.printer.activity} {card.printer.progress}%
            {card.stale && <span data-testid={`stale-${card.printer.printer_id}`}>{card.stale}</span>}
            {card.printer.awaiting_plate_clear && <span data-testid={`plate-${card.printer.printer_id}`}>plate</span>}
          </li>
        ))}
      </ul>
    </>
  )
}

afterEach(() => {
  vi.useRealTimers()
})

describe('usePrintersNow', () => {
  it('follows the printers as they change', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    renderPage(<Probe />)
    const card = await screen.findByTestId('card-2')
    expect(card).toHaveTextContent('66%')

    setPrintersNow(PRINTERS_NOW.map((printer) => (printer.printer_id === 2 ? { ...printer, progress: 80 } : printer)))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(NOW_POLL_MS)
    })
    expect(await screen.findByText(/80%/)).toBeInTheDocument()
  })

  it('says a failed read rather than showing nothing', async () => {
    server.use(
      http.get('/api/v1/print/printers/now', () =>
        HttpResponse.json({ detail: 'could not reach Bambuddy' }, { status: 502 }),
      ),
    )
    renderPage(<Probe />)
    expect(await screen.findByTestId('now-error')).toHaveTextContent('could not reach Bambuddy')
  })

  it('keeps the newest read when an older one answers last (#2750 review)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let release = () => {}
    let reads = 0
    server.use(
      http.get('/api/v1/print/printers/now', async () => {
        reads += 1
        const stale = reads === 2
        const printers = PRINTERS_NOW.map((printer) =>
          printer.printer_id === 2 ? { ...printer, progress: stale ? 70 : reads === 1 ? 66 : 90 } : printer,
        )
        // The timer's read hangs until the visibility read has answered.
        if (stale) await new Promise<void>((resolve) => (release = resolve))
        return HttpResponse.json({ printers })
      }),
    )
    renderPage(<Probe />)
    expect(await screen.findByText(/66%/)).toBeInTheDocument()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(NOW_POLL_MS)
    })
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    expect(await screen.findByText(/90%/)).toBeInTheDocument()
    await act(async () => {
      release()
      await vi.advanceTimersByTimeAsync(50)
    })
    expect(screen.getByTestId('card-2')).toHaveTextContent('90%')
    expect(screen.queryByText(/70%/)).toBeNull()
  })

  it('reads the printers again when one changes, without waiting for the poll (#3823)', async () => {
    renderPage(<Probe />)
    const card = await screen.findByTestId('card-2')
    expect(card).toHaveTextContent('66%')

    setPrintersNow(PRINTERS_NOW.map((printer) => (printer.printer_id === 2 ? { ...printer, progress: 80 } : printer)))
    await waitFor(() => {
      emitRealtime('printer.report', ['printers', `printer:${PRINTERS_NOW[1]!.id}`], {})
      expect(screen.getByText(/80%/)).toBeInTheDocument()
    })
  })

  it('counts every read toward the signal throttle, and hears only printer events (#4340 review M5)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let reads = 0
    server.events.on('request:start', ({ request }) => {
      if (new URL(request.url).pathname === '/api/v1/print/printers/now') reads += 1
    })
    renderPage(<Probe />)
    await screen.findByTestId('card-2')
    // Subscribed: a report reads (after the throttle from the first read).
    await waitFor(async () => {
      emitRealtime('printer.report', ['printers', `printer:${PRINTERS_NOW[1]!.id}`], {})
      await act(async () => {
        await vi.advanceTimersByTimeAsync(NOW_SIGNAL_MS)
      })
      expect(reads).toBeGreaterThan(1)
    })
    // A visibility read, then a report straight after it: the report waits out the throttle.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(NOW_SIGNAL_MS)
    })
    const before = reads
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await waitFor(() => expect(reads).toBe(before + 1))
    const afterVisibility = reads
    act(() => emitRealtime('printer.report', ['printers', `printer:${PRINTERS_NOW[1]!.id}`], {}))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(NOW_SIGNAL_MS / 2)
    })
    expect(reads).toBe(afterVisibility)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(NOW_SIGNAL_MS)
    })
    await waitFor(() => expect(reads).toBe(afterVisibility + 1))
    // Another kind on the topic is not news.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(NOW_SIGNAL_MS)
    })
    act(() => emitRealtime('printer.other', ['printers'], {}))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(NOW_SIGNAL_MS * 2)
    })
    expect(reads).toBe(afterVisibility + 1)
  })

  it('keeps the last card through an empty read, a failed status read and a failed request', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const poll = async () => {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(NOW_POLL_MS)
      })
    }
    const finished = PRINTERS_NOW.map((printer) =>
      printer.printer_id === 3
        ? { ...printer, activity: 'finished' as const, state: 'FINISH', awaiting_plate_clear: true }
        : printer,
    )
    setPrintersNow(finished)
    renderPage(<Probe />)
    expect(await screen.findByTestId('plate-3')).toBeInTheDocument()

    setPrintersNow([])
    await poll()
    expect(await screen.findByTestId('stale-3')).toHaveTextContent('did not list this printer')
    expect(screen.getByTestId('card-3')).toHaveTextContent('finished')
    expect(screen.getByTestId('plate-3')).toBeInTheDocument()

    setPrintersNow(
      finished.map((printer) =>
        printer.printer_id === 3
          ? { ...printer, activity: 'unknown' as const, awaiting_plate_clear: null, error: 'Bambuddy timed out' }
          : printer,
      ),
    )
    await poll()
    await waitFor(() => expect(screen.getByTestId('stale-3')).toHaveTextContent('Bambuddy timed out'))
    expect(screen.getByTestId('card-3')).toHaveTextContent('finished')
    expect(screen.getByTestId('plate-3')).toBeInTheDocument()

    server.use(
      http.get('/api/v1/print/printers/now', () => HttpResponse.json({ detail: 'no Bambuddy' }, { status: 502 })),
    )
    await poll()
    expect(await screen.findByTestId('now-error')).toHaveTextContent('no Bambuddy')
    expect(screen.getByTestId('plate-3')).toBeInTheDocument()

    server.resetHandlers()
    setPrintersNow(PRINTERS_NOW)
    await poll()
    await waitFor(() => expect(screen.queryByTestId('stale-3')).toBeNull())
    expect(screen.queryByTestId('plate-3')).toBeNull()
  })

  it('replaces a failed card with the next one when there is no good one to keep', () => {
    const failed: PrinterNow = { ...(PRINTERS_NOW[0] as PrinterNow), activity: 'unknown', error: 'boom' }
    const first = mergeCards(null, [failed], 1)
    expect(first).toEqual([{ printer: failed, seenAt: 1, stale: null }])
    const again = { ...failed, error: 'boom again' }
    expect(mergeCards(first, [again], 2)).toEqual([{ printer: again, seenAt: 2, stale: null }])
  })
})
