import { act, renderHook, waitFor } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { api } from '../../api/client'
import { emitRealtime } from '../../mocks/realtime'
import { H2C, amsFor } from '../../mocks/features/printerAmsSlots'
import { setLanLinked } from '../../mocks/features/printers'
import { server } from '../../mocks/server'
import { NOW_SIGNAL_MS } from '../prints/NowPrinting'
import { usePrinterAms } from './usePrinterAms'

const GARAGE = '00000000-0000-4000-8000-0000000000aa'
const AMS_PATH = (id: string) => `/api/v1/printers/${id}/ams`

afterEach(() => {
  vi.useRealTimers()
})

describe('usePrinterAms (#8948)', () => {
  it('reads the AMS of the printer it names', async () => {
    setLanLinked(H2C)
    const { result } = renderHook(() => usePrinterAms(H2C))
    expect(result.current.read.state).toBe('loading')

    await waitFor(() => expect(result.current.read.state).toBe('ready'))
    const read = result.current.read
    if (read.state !== 'ready') throw new Error('not ready')
    expect(read.view.printer_id).toBe(H2C)
    expect(read.view.units).toEqual(amsFor(H2C).units)
  })

  it('says no-lan for a printer with no LAN link', async () => {
    const { result } = renderHook(() => usePrinterAms(GARAGE))

    await waitFor(() => expect(result.current.read.state).toBe('no-lan'))
    const read = result.current.read
    if (read.state !== 'no-lan') throw new Error('not no-lan')
    expect(read.detail).toContain('is not linked over the LAN')
  })

  it('reads again on a report of its own printer only', async () => {
    setLanLinked(H2C)
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let reads = 0
    server.events.on('request:start', ({ request }) => {
      if (new URL(request.url).pathname === AMS_PATH(H2C)) reads += 1
    })
    const { result } = renderHook(() => usePrinterAms(H2C))
    await waitFor(() => expect(result.current.read.state).toBe('ready'))
    // Subscribed: a report of this printer reads, after the throttle from the first read.
    await waitFor(async () => {
      emitRealtime('printer.report', ['printers'], { printer_id: H2C })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(NOW_SIGNAL_MS)
      })
      expect(reads).toBeGreaterThan(1)
    })

    const before = reads
    act(() => emitRealtime('printer.report', ['printers'], { printer_id: GARAGE }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(NOW_SIGNAL_MS * 2)
    })
    expect(reads).toBe(before)

    act(() => emitRealtime('printer.changed', ['printers'], { printer_id: H2C }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(NOW_SIGNAL_MS * 2)
    })
    await waitFor(() => expect(reads).toBe(before + 1))
  })

  it('a read that started before a write answered does not land', async () => {
    setLanLinked(H2C)
    const stale = await api.printerAms(H2C)
    const configured = { ...stale, name: 'configured' }
    const later = { ...stale, name: 'read after the write' }
    let releaseOld!: () => void
    let releaseNew!: () => void
    const old = new Promise<void>((resolve) => (releaseOld = resolve))
    const next = new Promise<void>((resolve) => (releaseNew = resolve))
    let calls = 0
    const seen: string[] = []
    const { result } = renderHook(() => {
      const ams = usePrinterAms(H2C)
      if (ams.read.state === 'ready') seen.push(ams.read.view.name)
      return ams
    })
    await waitFor(() => expect(result.current.read.state).toBe('ready'))
    server.use(
      http.get(AMS_PATH(H2C), async () => {
        calls += 1
        if (calls === 1) {
          await old
          return HttpResponse.json({ ...stale, name: 'stale' })
        }
        await next
        return HttpResponse.json(later)
      }),
    )
    const nameOf = () => (result.current.read.state === 'ready' ? result.current.read.view.name : null)

    act(() => result.current.refresh())
    await waitFor(() => expect(calls).toBe(1))
    act(() => result.current.wrote(configured))
    expect(nameOf()).toBe('configured')
    await waitFor(() => expect(calls).toBe(2))

    // The old answer comes first; the write's own read answers after it.
    releaseOld()
    releaseNew()
    await waitFor(() => expect(nameOf()).toBe('read after the write'))
    expect(seen).not.toContain('stale')
  })
})
