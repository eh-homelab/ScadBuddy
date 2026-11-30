import { act, renderHook, waitFor } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { server } from '../mocks/server'
import { mockSettings } from '../mocks/handlers'
import type { Settings } from '../api/types'
import { forgetSpoolPickerChoice, resetSpoolPickerChoiceForTests, useSpoolPickerChoice } from './spoolPickerChoice'

const URL = '/api/v1/settings'

/** A promise a test settles by hand, so no timer decides the order. */
function gate() {
  let open!: () => void
  const opened = new Promise<void>((resolve) => {
    open = resolve
  })
  return { opened, open }
}

/** Answers `GET /settings` with `spool_picker`, once `until` is open; records every PUT body. */
function serve(spoolPicker: Settings['spool_picker'], until?: Promise<void>) {
  const puts: Record<string, unknown>[] = []
  server.use(
    http.get(URL, async () => {
      await until
      return HttpResponse.json({ ...mockSettings(), spool_picker: spoolPicker })
    }),
    http.put(URL, async ({ request }) => {
      const body = (await request.json()) as Record<string, unknown>
      puts.push(body)
      return HttpResponse.json({ ...mockSettings(), ...body })
    }),
  )
  return puts
}

beforeEach(() => resetSpoolPickerChoiceForTests())
afterEach(() => resetSpoolPickerChoiceForTests())

describe('useSpoolPickerChoice (#8704)', () => {
  it('starts on List with no way, and remember on', () => {
    serve(null)
    const { result } = renderHook(() => useSpoolPickerChoice())
    expect(result.current.style).toBe('list')
    expect(result.current.way).toBeNull()
    expect(result.current.remember).toBe(true)
  })

  it('takes the style and way the settings hold', async () => {
    serve({ style: 'tiles', way: 'scan', remember: true })
    const { result } = renderHook(() => useSpoolPickerChoice())
    await waitFor(() => expect(result.current.style).toBe('tiles'))
    expect(result.current.way).toBe('scan')
    expect(result.current.remember).toBe(true)
  })

  it('keeps a choice made before the read answers', async () => {
    const read = gate()
    const puts = serve({ style: 'tiles', way: 'scan', remember: true }, read.opened)
    const { result } = renderHook(() => useSpoolPickerChoice())
    act(() => result.current.setStyle('palette'))
    expect(result.current.style).toBe('palette')
    read.open()
    // The way was not chosen, so the read still fills it; the style stays.
    await waitFor(() => expect(result.current.way).toBe('scan'))
    expect(result.current.style).toBe('palette')
    // The write waits for the read, so it keeps the stored way.
    await waitFor(() => expect(puts).toEqual([{ spool_picker: { style: 'palette', way: 'scan', remember: true } }]))
  })

  it('saves a change, and setRemember(false) writes the off row and stops writes', async () => {
    const puts = serve(null)
    const { result } = renderHook(() => useSpoolPickerChoice())
    act(() => result.current.setStyle('tiles'))
    await waitFor(() => expect(puts).toHaveLength(1))
    expect(puts[0]).toEqual({ spool_picker: { style: 'tiles', way: null, remember: true } })
    act(() => result.current.setRemember(false))
    await waitFor(() => expect(puts).toHaveLength(2))
    expect(puts[1]).toEqual({ spool_picker: { style: 'list', way: null, remember: false } })
    expect(result.current.remember).toBe(false)
    act(() => result.current.setWay('scan'))
    act(() => result.current.setStyle('palette'))
    expect(result.current.way).toBe('scan')
    expect(result.current.style).toBe('palette')
    expect(puts).toHaveLength(2)
    // Turning remember on writes the current value.
    act(() => result.current.setRemember(true))
    await waitFor(() => expect(puts).toHaveLength(3))
    expect(puts[2]).toEqual({ spool_picker: { style: 'palette', way: 'scan', remember: true } })
  })

  it('reads a stored remember-off as off, on List', async () => {
    serve({ style: 'list', way: null, remember: false })
    const { result } = renderHook(() => useSpoolPickerChoice())
    await waitFor(() => expect(result.current.remember).toBe(false))
    expect(result.current.style).toBe('list')
    expect(result.current.way).toBeNull()
  })

  it('never writes after only a read', async () => {
    const puts = serve({ style: 'tiles', way: 'scan', remember: true })
    const { result } = renderHook(() => useSpoolPickerChoice())
    await waitFor(() => expect(result.current.style).toBe('tiles'))
    // Writes run in order, so a write the read started would land before this deliberate one.
    act(() => result.current.setStyle('palette'))
    await waitFor(() => expect(puts).toHaveLength(1))
    expect(puts[0]).toMatchObject({ spool_picker: { style: 'palette' } })
  })

  it('keeps List when the read fails, keeps a choice, and writes nothing', async () => {
    const read = gate()
    let putTried = false
    server.use(
      http.get(URL, async () => {
        await read.opened
        return HttpResponse.json({ title: 'down' }, { status: 500 })
      }),
      http.put(URL, () => {
        putTried = true
        return HttpResponse.json({ title: 'down' }, { status: 500 })
      }),
    )
    const { result } = renderHook(() => useSpoolPickerChoice())
    expect(result.current.style).toBe('list')
    act(() => result.current.setStyle('tiles'))
    read.open()
    await waitFor(() => expect(result.current.loaded).toBe(true))
    // The stored row is unknown, so the choice stays local and nothing is written.
    act(() => result.current.setStyle('palette'))
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(putTried).toBe(false)
    expect(result.current.style).toBe('palette')
  })

  it('keeps the choice local when the write fails', async () => {
    const put = gate()
    server.use(
      http.get(URL, () => HttpResponse.json({ ...mockSettings(), spool_picker: null })),
      http.put(URL, async () => {
        put.open()
        return HttpResponse.json({ title: 'down' }, { status: 500 })
      }),
    )
    const { result } = renderHook(() => useSpoolPickerChoice())
    await waitFor(() => expect(result.current.loaded).toBe(true))
    act(() => result.current.setStyle('tiles'))
    await act(async () => {
      await put.opened
    })
    // The PUT answered 500; the choice stays on screen.
    expect(result.current.style).toBe('tiles')
  })

  it('shares one value and one read between two hooks', async () => {
    let reads = 0
    server.use(
      http.get(URL, () => {
        reads += 1
        return HttpResponse.json({ ...mockSettings(), spool_picker: { style: 'tiles', way: null, remember: true } })
      }),
      http.put(URL, async ({ request }) => HttpResponse.json({ ...mockSettings(), ...((await request.json()) as object) })),
    )
    const a = renderHook(() => useSpoolPickerChoice())
    const b = renderHook(() => useSpoolPickerChoice())
    await waitFor(() => expect(b.result.current.style).toBe('tiles'))
    act(() => a.result.current.setStyle('palette'))
    expect(b.result.current.style).toBe('palette')
    expect(reads).toBe(1)
  })
})

describe('forgetSpoolPickerChoice (#8704)', () => {
  it('puts a loaded picker back on the defaults and writes nothing', async () => {
    const puts = serve({ style: 'tiles', way: 'scan', remember: true })
    const { result } = renderHook(() => useSpoolPickerChoice())
    await waitFor(() => expect(result.current.style).toBe('tiles'))
    act(() => forgetSpoolPickerChoice())
    expect(result.current).toMatchObject({ style: 'list', way: null, remember: true })
    expect(puts).toEqual([])
  })

  it('drops a write still queued when the forget runs', async () => {
    const read = gate()
    const puts = serve(null, read.opened)
    const { result } = renderHook(() => useSpoolPickerChoice())
    act(() => result.current.setStyle('tiles'))
    act(() => forgetSpoolPickerChoice())
    read.open()
    await waitFor(() => expect(result.current.loaded).toBe(true))
    // A later write is sent: the queue still works, and the dropped one is not in it.
    act(() => result.current.setStyle('palette'))
    await waitFor(() => expect(puts).toEqual([{ spool_picker: { style: 'palette', way: null, remember: true } }]))
  })
})
