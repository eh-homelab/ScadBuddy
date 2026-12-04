import { act, renderHook, waitFor } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { api } from '../../api/client'
import { emitRealtime } from '../../mocks/realtime'
import { H2C, amsFor, setMockAms } from '../../mocks/features/printerAmsSlots'
import { setLanLinked } from '../../mocks/features/printers'
import { getRealtime } from '../../lib/realtime'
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

  it('reads again on a report of its own printer only, no sooner than the throttle', async () => {
    setLanLinked(H2C)
    // A read calls the client at once, whatever the faked clock does to the request.
    const reading = vi.spyOn(api, 'printerAms')
    const reads = () => reading.mock.calls.length
    const { result } = renderHook(() => usePrinterAms(H2C))
    // The socket needs real time: wait for the first read and the subscription's confirmation.
    // The probe joins after the hook, so it hears an event after the hook has.
    let confirmed = false
    let heard: (() => void) | undefined
    const unsubscribe = getRealtime().subscribe('printers', (signal) => {
      if (signal === 'resync') confirmed = true
      else heard?.()
    })
    /** Pushes an event and waits, in real time, until the socket has delivered it. */
    const emit = async (kind: string, printer: string) => {
      const delivered = new Promise<void>((resolve) => (heard = resolve))
      emitRealtime(kind, ['printers'], { printer_id: printer })
      await delivered
    }
    await waitFor(() => expect(result.current.read.state).toBe('ready'))
    await waitFor(() => expect(confirmed).toBe(true))
    expect(reads()).toBe(1)

    // From here the clock is faked and stands still.
    vi.useFakeTimers()
    const advance = (ms: number) =>
      act(async () => {
        await vi.advanceTimersByTimeAsync(ms)
      })
    /** Lets the faked clock's pending promises run, with no time passing. */
    const settle = async () => {
      for (let i = 0; i < 20; i++) await advance(0)
    }

    // Another printer's report is no news.
    await emit('printer.report', GARAGE)
    await advance(NOW_SIGNAL_MS)
    expect(reads()).toBe(1)

    // The first read started at least NOW_SIGNAL_MS ago, so the throttle has no known start.
    // A fresh read starts it at the faked clock's time.
    act(() => result.current.refresh())
    await settle()
    expect(reads()).toBe(2)
    await emit('printer.changed', H2C)
    await advance(NOW_SIGNAL_MS - 1)
    expect(reads()).toBe(2)
    await advance(1)
    expect(reads()).toBe(3)
    unsubscribe()
    reading.mockRestore()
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

  it('builds a write on the newest view that landed (#9507)', async () => {
    setLanLinked(H2C)
    const { result } = renderHook(() => usePrinterAms(H2C))
    await waitFor(() => expect(result.current.read.state).toBe('ready'))
    const base = await api.printerAms(H2C)
    server.use(http.get(AMS_PATH(H2C), () => HttpResponse.json({ ...base, name: 'read during the write' })))
    act(() => result.current.refresh())
    await waitFor(() => expect(result.current.read.state === 'ready' && result.current.read.view.name).toBe('read during the write'))

    let builtOn: string | undefined
    act(() =>
      result.current.wrote((latest) => {
        builtOn = latest?.name
        return { ...base, ...latest, name: 'configured' }
      }),
    )
    expect(builtOn).toBe('read during the write')
    expect(result.current.read.state === 'ready' && result.current.read.view.name).toBe('configured')
  })

  it('lands an older read that answers first, then the newer one', async () => {
    setLanLinked(H2C)
    const base = await api.printerAms(H2C)
    const { result } = renderHook(() => usePrinterAms(H2C))
    await waitFor(() => expect(result.current.read.state).toBe('ready'))
    const gates: (() => void)[] = []
    const waits = [0, 1].map(() => new Promise<void>((resolve) => gates.push(resolve)))
    let calls = 0
    server.use(
      http.get(AMS_PATH(H2C), async () => {
        const mine = calls++
        await waits[mine]
        return HttpResponse.json({ ...base, name: `read ${mine + 1}` })
      }),
    )
    const nameOf = () => (result.current.read.state === 'ready' ? result.current.read.view.name : null)

    act(() => result.current.refresh())
    act(() => result.current.refresh())
    await waitFor(() => expect(calls).toBe(2))
    gates[0]!()
    await waitFor(() => expect(nameOf()).toBe('read 1'))
    gates[1]!()
    await waitFor(() => expect(nameOf()).toBe('read 2'))
  })

  it('keeps the last good view with a failed read', async () => {
    setLanLinked(H2C)
    const { result } = renderHook(() => usePrinterAms(H2C))
    await waitFor(() => expect(result.current.read.state).toBe('ready'))
    server.use(http.get(AMS_PATH(H2C), () => HttpResponse.json({ title: 'down', status: 500, detail: 'the store is down' }, { status: 500 })))

    act(() => result.current.refresh())
    await waitFor(() => expect(result.current.read.state).toBe('failed'))
    const read = result.current.read
    if (read.state !== 'failed') throw new Error('not failed')
    expect(read.detail).toBe('the store is down')
    expect(read.view?.printer_id).toBe(H2C)
  })

  it('shows loading, not another printer\'s slots, when it is given another printer', async () => {
    setLanLinked(H2C)
    const { result, rerender } = renderHook(({ id }) => usePrinterAms(id), { initialProps: { id: H2C } })
    await waitFor(() => expect(result.current.read.state).toBe('ready'))

    rerender({ id: GARAGE })
    expect(result.current.read.state).toBe('loading')
    await waitFor(() => expect(result.current.read.state).toBe('no-lan'))
  })

  it('lists the choices that fit the slot\'s nozzle', async () => {
    setLanLinked(H2C)
    const names = async () => (await api.slotPresetChoices(H2C, 0, 0, {})).choices.map((c) => c.name)
    expect(await names()).not.toContain('Bambu PLA Basic 0.2 @BBL H2C')
    const [unit] = amsFor(H2C).units
    setMockAms(H2C, { units: [{ ...unit!, slots: unit!.slots.map((s) => ({ ...s, nozzle_diameter: '0.2' })) }] })
    expect(await names()).toContain('Bambu PLA Basic 0.2 @BBL H2C')
  })
})
